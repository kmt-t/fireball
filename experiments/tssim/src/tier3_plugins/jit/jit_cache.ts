import { JIT_DISPATCH_SLOTS, jitSlotCapacity } from "../../tier1_core/types.ts";
import { BitSet, BitView } from "../../tier1_core/containers.ts";
import { encodeU32Leb128 } from "../../tier2_runtime/wasm/leb128.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, encodeSection, encodeString } from "./wasm32_emitter.ts";

/**
 * JIT code cache & non-evicted common code region (FB_CONF_JIT_CACHE_SIZE = 8192):
 * - CommonCodeRegion: 73-slot funcref `traceTable` (0..71 traces, 72 EXIT_SLOT stub),
 *   `runtimeApiTable` sized by RUNTIME_API_SLOTS (wasm32 trampolines forwarding `(slot, packed_rec) -> i32`
 *   to one borrowed host dispatcher — traces embed ONLY table slot indices),
 *   branchless `return_call_indirect` (0x13) tail-call dispatcher, and shared globals.
 * - ThreeBankCodeCache (ZERO Map/Set): 3 rotating banks (Active/Warm/Oldest),
 *   headPc-sorted bank arrays + total index, 2-bit card table + dirty bitmap aging
 *   ({AgingExecutedCardsOnly}), Oldest execute-only ({JIT_OldestExecuteOnly}), Int8Array intrusive
 *   inbound reverse index ({GOTCHA-JITR-03}), and Uint16Array LIFO compile queue.
 */
export const JIT_CARD_SHIFT = 2; // FB_CONF_JIT_CARD_SHIFT = 2 (4-byte cards)
export const MAX_RESIDENT_SLOTS = JIT_DISPATCH_SLOTS; // FB_CONF_JIT_NUM_BUFFERS (3) * FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY (24)
export const EXIT_SLOT = MAX_RESIDENT_SLOTS; // 72: dedicated exit_stub slot
export const TRACE_TABLE_SIZE = MAX_RESIDENT_SLOTS + 1;

export const API_SLOT_UNREACHABLE = 0;
export const API_SLOT_GLOBAL_GET = 1;
export const API_SLOT_GLOBAL_SET = 2;
export const API_SLOT_DIV_S = 3;
export const API_SLOT_DIV_U = 4;
export const API_SLOT_REM_S = 5;
export const API_SLOT_REM_U = 6;
export const API_SLOT_POPCNT = 7;
export const API_SLOT_MEMORY_GROW = 8;
export const API_SLOT_BACKEDGE = 9;
export const API_SLOT_MEM_LOAD = 10;
export const API_SLOT_MEM_STORE = 11;
export const API_SLOT_NUMERIC_TRAP = 12;
export const API_SLOT_BULK_MEMORY = 13;
export const API_SLOT_FMA = 14;
export const RUNTIME_API_SLOTS = 15;

export const POOL_I32_CAP = 8;
export const POOL_I64_CAP = 4;
export const POOL_F32_CAP = 4;
export const POOL_F64_CAP = 4;
export const MAX_SPILL_WORDS = 16;

export const CARD_UNEXECUTED = 0;
export const CARD_EXECUTED = 1;
export const CARD_HOT = 2;
export const CARD_COMPILED = 3;
export type CardState = 0 | 1 | 2 | 3;

export type BankRole = "active" | "warm" | "oldest";

export type RuntimeApiDispatchFn = (apiSlot: number, packedRecord: number) => number;

export interface CommonCodeRegionOptions {
  readonly maxCodeBytes?: number;
  readonly apiDispatch?: RuntimeApiDispatchFn;
}

export interface MappedLocalGlobal {
  readonly importName: string;
  readonly valType: ValType;
  readonly global: WebAssembly.Global;
}

export interface CachedTraceEntry {
  readonly slotId: number;
  readonly headPc: number;
  readonly successorPc: number | null;
  readonly bankIndex: number;
  readonly codeBytes: number;
  readonly stackWords: number;
  chainWords: number;
  chainBodyCount: number;
  readonly frameDepth: number;
  chainTargetSlot: number | null;
  altChainTargetSlot: number | null;
}

export interface TraceHeaderMeta {
  readonly stackWords?: number;
  readonly frameDepth?: number;
}

interface CacheBank {
  role: BankRole;
  usedBytes: number;
  readonly capacityBytes: number;
  readonly entries: CachedTraceEntry[];
}

export interface CacheStats {
  rotations: number;
  evictions: number;
  unlinkedChains: number;
  agingDecays: number;
  rejectedOldestChains: number;
}

export interface CacheHooks {
  readonly onEvict?: (victim: CachedTraceEntry) => void;
  readonly onLink?: (srcSlot: number, targetSlot: number) => void;
  readonly onUnlink?: (srcSlot: number, targetSlot: number) => void;
  readonly onAltLink?: (srcSlot: number, targetSlot: number) => void;
  readonly onAltUnlink?: (srcSlot: number, targetSlot: number) => void;
}

function poolCapForType(vt: ValType): number {
  switch (vt) {
    case VALTYPE_I32: return POOL_I32_CAP;
    case VALTYPE_I64: return POOL_I64_CAP;
    case VALTYPE_F32: return POOL_F32_CAP;
    case VALTYPE_F64: return POOL_F64_CAP;
  }
}

function globalPrefixForType(vt: ValType): string {
  switch (vt) {
    case VALTYPE_I32: return "g_i32_";
    case VALTYPE_I64: return "g_i64_";
    case VALTYPE_F32: return "g_f32_";
    case VALTYPE_F64: return "g_f64_";
  }
}

function emitCommonDispatcherBinary(): Uint8Array {
  // Type 0: () -> ()            (traces & exit_stub)
  // Type 1: (i32) -> ()         (trace_entry)
  // Type 2: (i32) -> i32        (runtimeApiTable[slot](packed_rec) -> bool)
  // Type 3: (i32, i32) -> i32   (host.api_dispatch(slot, packed_rec) -> bool)
  const typeSec = encodeSection(1, [
    4,
    0x60, 0, 0,
    0x60, 1, VALTYPE_I32, 0,
    0x60, 1, VALTYPE_I32, 1, VALTYPE_I32,
    0x60, 2, VALTYPE_I32, VALTYPE_I32, 1, VALTYPE_I32,
  ]);
  // Imports: env.tbl, env.api, host.dispatch (func 0)
  const importSec = encodeSection(2, [
    3,
    ...encodeString("env"), ...encodeString("tbl"), 0x01, 0x70, 0x01, ...encodeU32Leb128(TRACE_TABLE_SIZE), ...encodeU32Leb128(TRACE_TABLE_SIZE),
    ...encodeString("env"), ...encodeString("api"), 0x01, 0x70, 0x01, ...encodeU32Leb128(RUNTIME_API_SLOTS), ...encodeU32Leb128(RUNTIME_API_SLOTS),
    ...encodeString("host"), ...encodeString("dispatch"), 0x00, 3,
  ]);
  // Defined functions:
  //   func 1: trace_entry (type 1)
  //   func 2: exit_stub (type 0)
  //   func 3..12: api_0..api_9 (type 2)
  const funcTypeList: number[] = [1, 0];
  for (let i = 0; i < RUNTIME_API_SLOTS; i += 1) funcTypeList.push(2);
  const funcSec = encodeSection(3, [funcTypeList.length, ...funcTypeList]);

  const exports: number[][] = [
    [...encodeString("trace_entry"), 0x00, 1],
    [...encodeString("exit_stub"), 0x00, 2],
  ];
  for (let i = 0; i < RUNTIME_API_SLOTS; i += 1) {
    exports.push([...encodeString(`api_${i}`), 0x00, 3 + i]);
  }
  const exportSec = encodeSection(7, [exports.length, ...exports.flat()]);

  const bodies: number[][] = [];
  const entryBody = [0, ...new CodeBuilder().localGet(0).op(0x13).raw([0x00, 0x00]).op(OP.END).bytes];
  bodies.push([...encodeU32Leb128(entryBody.length), ...entryBody]);
  const exitBody = [0, OP.END];
  bodies.push([...encodeU32Leb128(exitBody.length), ...exitBody]);
  for (let i = 0; i < RUNTIME_API_SLOTS; i += 1) {
    const stub = [0, ...new CodeBuilder().i32Const(i).localGet(0).call(0).op(OP.END).bytes];
    bodies.push([...encodeU32Leb128(stub.length), ...stub]);
  }
  const codeSec = encodeSection(10, [bodies.length, ...bodies.flat()]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...importSec, ...funcSec, ...exportSec, ...codeSec]);
}

export class CommonCodeRegion {
  readonly codeBytes: number;
  readonly traceTable: WebAssembly.Table;
  readonly runtimeApiTable: WebAssembly.Table;
  readonly lastSlotGlobal: WebAssembly.Global;
  readonly lastBranchGlobal: WebAssembly.Global;
  readonly apiArg0I32: WebAssembly.Global;
  readonly apiArg1I32: WebAssembly.Global;
  readonly apiResI32: WebAssembly.Global;
  readonly apiArg0I64: WebAssembly.Global;
  readonly apiResI64: WebAssembly.Global;
  readonly dynCounterGlobal: WebAssembly.Global;
  readonly chainHopsGlobal: WebAssembly.Global;
  private readonly chainTargetGlobals: WebAssembly.Global[];
  private readonly altChainTargetGlobals: WebAssembly.Global[];
  private readonly entryFn: (slot: number) => void;
  private readonly i32Globals: WebAssembly.Global[];
  private readonly i64Globals: WebAssembly.Global[];
  private readonly f32Globals: WebAssembly.Global[];
  private readonly f64Globals: WebAssembly.Global[];
  private readonly spillGlobals: WebAssembly.Global[];
  private apiDispatcher: RuntimeApiDispatchFn;

  constructor(options: CommonCodeRegionOptions = {}) {
    const maxCodeBytes = options.maxCodeBytes ?? 2048;
    this.apiDispatcher = options.apiDispatch ?? (() => 0);
    const bin = emitCommonDispatcherBinary();
    if (bin.byteLength > maxCodeBytes) {
      throw new Error(`Common code region (${bin.byteLength}B) exceeds budget (${maxCodeBytes}B)`);
    }
    this.codeBytes = bin.byteLength;
    this.traceTable = new WebAssembly.Table({ element: "anyfunc", initial: TRACE_TABLE_SIZE, maximum: TRACE_TABLE_SIZE });
    this.runtimeApiTable = new WebAssembly.Table({ element: "anyfunc", initial: RUNTIME_API_SLOTS, maximum: RUNTIME_API_SLOTS });
    this.lastSlotGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.lastBranchGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.apiArg0I32 = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.apiArg1I32 = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.apiResI32 = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.apiArg0I64 = new WebAssembly.Global({ value: "i64", mutable: true }, 0n);
    this.apiResI64 = new WebAssembly.Global({ value: "i64", mutable: true }, 0n);
    this.dynCounterGlobal = new WebAssembly.Global({ value: "i64", mutable: true }, 0n);
    this.chainHopsGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.chainTargetGlobals = Array.from({ length: MAX_RESIDENT_SLOTS }, () => new WebAssembly.Global({ value: "i32", mutable: true }, EXIT_SLOT));
    this.altChainTargetGlobals = Array.from({ length: MAX_RESIDENT_SLOTS }, () => new WebAssembly.Global({ value: "i32", mutable: true }, EXIT_SLOT));
    this.i32Globals = Array.from({ length: POOL_I32_CAP }, () => new WebAssembly.Global({ value: "i32", mutable: true }, 0));
    this.i64Globals = Array.from({ length: POOL_I64_CAP }, () => new WebAssembly.Global({ value: "i64", mutable: true }, 0n));
    this.f32Globals = Array.from({ length: POOL_F32_CAP }, () => new WebAssembly.Global({ value: "i32", mutable: true }, 0));
    this.f64Globals = Array.from({ length: POOL_F64_CAP }, () => new WebAssembly.Global({ value: "i64", mutable: true }, 0n));
    this.spillGlobals = Array.from({ length: MAX_SPILL_WORDS }, () => new WebAssembly.Global({ value: "i32", mutable: true }, 0));

    const owned = new Uint8Array(bin.byteLength);
    owned.set(bin);
    const mod = new WebAssembly.Module(owned);
    const inst = new WebAssembly.Instance(mod, {
      env: { tbl: this.traceTable, api: this.runtimeApiTable },
      host: { dispatch: (slot: number, packedRec: number): number => this.apiDispatcher(slot, packedRec) },
    });
    const entry = inst.exports.trace_entry;
    const exitStub = inst.exports.exit_stub;
    if (typeof entry !== "function" || typeof exitStub !== "function") {
      throw new Error("Common code region missing trace_entry or exit_stub export");
    }
    this.traceTable.set(EXIT_SLOT, exitStub);
    for (let i = 0; i < RUNTIME_API_SLOTS; i += 1) {
      const apiFn = inst.exports[`api_${i}`];
      if (typeof apiFn !== "function") {
        throw new Error(`Common code region missing api_${i} export`);
      }
      this.runtimeApiTable.set(i, apiFn);
    }
    this.entryFn = entry as (slot: number) => void;
  }

  setApiDispatcher(fn: RuntimeApiDispatchFn): void {
    this.apiDispatcher = fn;
  }

  private globalsForType(vt: ValType): WebAssembly.Global[] {
    switch (vt) {
      case VALTYPE_I32: return this.i32Globals;
      case VALTYPE_I64: return this.i64Globals;
      case VALTYPE_F32: return this.f32Globals;
      case VALTYPE_F64: return this.f64Globals;
    }
  }

  mapLocals(localTypes: readonly ValType[]): MappedLocalGlobal[] | null {
    let i32Idx = 0;
    let i64Idx = 0;
    let f32Idx = 0;
    let f64Idx = 0;
    const out: MappedLocalGlobal[] = [];
    for (const vt of localTypes) {
      let slot = 0;
      if (vt === VALTYPE_I32) { slot = i32Idx; i32Idx += 1; }
      else if (vt === VALTYPE_I64) { slot = i64Idx; i64Idx += 1; }
      else if (vt === VALTYPE_F32) { slot = f32Idx; f32Idx += 1; }
      else { slot = f64Idx; f64Idx += 1; }
      if (slot >= poolCapForType(vt)) return null;
      out.push({ importName: `${globalPrefixForType(vt)}${slot}`, valType: vt, global: this.globalsForType(vt)[slot]! });
    }
    return out;
  }

  getChainTargetGlobal(slotId: number): WebAssembly.Global {
    return this.chainTargetGlobals[slotId]!;
  }

  getAltChainTargetGlobal(slotId: number): WebAssembly.Global {
    return this.altChainTargetGlobals[slotId]!;
  }

  getSpillGlobal(wordIndex: number): WebAssembly.Global {
    return this.spillGlobals[wordIndex]!;
  }

  registerSlot(slotId: number, fn: Function): void {
    this.traceTable.set(slotId, fn);
    this.chainTargetGlobals[slotId]!.value = EXIT_SLOT;
    this.altChainTargetGlobals[slotId]!.value = EXIT_SLOT;
  }

  clearSlot(slotId: number): void {
    this.traceTable.set(slotId, null);
    this.chainTargetGlobals[slotId]!.value = EXIT_SLOT;
    this.altChainTargetGlobals[slotId]!.value = EXIT_SLOT;
  }

  setChainTarget(srcSlot: number, targetSlot: number): void {
    this.chainTargetGlobals[srcSlot]!.value = targetSlot;
  }

  getChainTarget(srcSlot: number): number {
    return Number(this.chainTargetGlobals[srcSlot]!.value);
  }

  setAltChainTarget(srcSlot: number, targetSlot: number): void {
    this.altChainTargetGlobals[srcSlot]!.value = targetSlot;
  }

  getAltChainTarget(srcSlot: number): number {
    return Number(this.altChainTargetGlobals[srcSlot]!.value);
  }

  get lastExitSlot(): number {
    return Number(this.lastSlotGlobal.value);
  }

  get lastBranchTaken(): boolean {
    return Number(this.lastBranchGlobal.value) !== 0;
  }

  enterTrace(startSlot: number): number {
    this.lastBranchGlobal.value = 0;
    this.entryFn(startSlot);
    return Number(this.lastSlotGlobal.value);
  }
}

export class ThreeBankCodeCache {
  private readonly banks: CacheBank[];
  private readonly entriesBySlot: (CachedTraceEntry | undefined)[];
  private readonly allSortedSlots: Uint8Array;
  private residentCountValue = 0;
  private readonly inboundBuckets: Int8Array;
  private readonly inboundTargetOf: Int8Array;
  private readonly inboundNext: Int8Array;
  private readonly altInboundBuckets: Int8Array;
  private readonly altInboundTargetOf: Int8Array;
  private readonly altInboundNext: Int8Array;
  private readonly compileQueue: Uint16Array;
  private compileQueueLen = 0;
  private readonly freeSlots: number[] = [];
  private readonly cards: BitView; // 2-bit packed card marking table (4 cards / byte, system_containers.md)
  private readonly cardCount: number;
  private readonly dirtyBitmap: BitSet;
  private readonly hooks: CacheHooks;
  private activeBankIdx = 0;
  private warmBankIdx = 1;
  private oldestBankIdx = 2;
  private readonly agingStepUnits: number;
  private readonly agingStepScanBytes: number;
  readonly numBuffers: number;
  readonly bankEntryCapacity: number;
  readonly maxInboundChainsPerBank: number;
  private agingCursor = 0;
  private nextFreshSlot = 0;
  readonly stats: CacheStats = { rotations: 0, evictions: 0, unlinkedChains: 0, agingDecays: 0, rejectedOldestChains: 0 };

  constructor(
    bankCapacityBytes: number,
    codeByteLength: number,
    hooks: CacheHooks = {},
    inboundBucketCount = 64,
    compileQueueCapacity = MAX_RESIDENT_SLOTS,
    agingStepUnits = 2,
    agingStepScanBytes = 8,
    numBuffers = 3,
    bankEntryCapacity = 24,
    maxInboundChainsPerBank = 32,
  ) {
    const slotCap = jitSlotCapacity(numBuffers, bankEntryCapacity);
    this.agingStepUnits = agingStepUnits;
    this.agingStepScanBytes = agingStepScanBytes;
    this.numBuffers = numBuffers;
    this.bankEntryCapacity = bankEntryCapacity;
    this.maxInboundChainsPerBank = maxInboundChainsPerBank;
    this.banks = Array.from({ length: numBuffers }, (_v, idx) => ({
      role: (idx === 0 ? "active" : idx === 1 ? "warm" : "oldest") as BankRole,
      usedBytes: 0,
      capacityBytes: bankCapacityBytes,
      entries: [],
    }));
    this.allSortedSlots = new Uint8Array(slotCap);
    this.inboundTargetOf = new Int8Array(slotCap);
    this.inboundNext = new Int8Array(slotCap);
    this.altInboundTargetOf = new Int8Array(slotCap);
    this.altInboundNext = new Int8Array(slotCap);
    this.entriesBySlot = new Array<CachedTraceEntry | undefined>(slotCap).fill(undefined);
    this.inboundBuckets = new Int8Array(inboundBucketCount).fill(-1);
    this.inboundTargetOf.fill(-1);
    this.inboundNext.fill(-1);
    this.altInboundBuckets = new Int8Array(inboundBucketCount).fill(-1);
    this.altInboundTargetOf.fill(-1);
    this.altInboundNext.fill(-1);
    this.compileQueue = new Uint16Array(compileQueueCapacity);
    this.cardCount = Math.max(1, Math.ceil(Math.max(1, codeByteLength) / (1 << JIT_CARD_SHIFT)));
    this.cards = new BitView(new Uint8Array(Math.ceil(this.cardCount / 4)), 2, 0, this.cardCount);
    this.dirtyBitmap = new BitSet(this.cardCount);
    this.hooks = hooks;
  }

  get residentCount(): number {
    return this.residentCountValue;
  }

  private bucketFor(targetSlot: number): number {
    return targetSlot % this.inboundBuckets.length;
  }

  // No eviction during compilation. A full table implies every bank is full.
  peekNextSlot(): number {
    if (this.freeSlots.length) return this.freeSlots.at(-1)!;
    if (this.nextFreshSlot < this.entriesBySlot.length) return this.nextFreshSlot;
    return this.banks[this.oldestBankIdx]!.entries.at(-1)!.slotId;
  }

  private lowerBoundAll(headPc: number): number {
    let lo = 0;
    let hi = this.residentCountValue;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entriesBySlot[this.allSortedSlots[mid]!]!.headPc < headPc) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private lowerBoundBank(entries: readonly CachedTraceEntry[], headPc: number): number {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (entries[mid]!.headPc < headPc) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private insertSortedAll(slotId: number, headPc: number): void {
    const pos = this.lowerBoundAll(headPc);
    this.allSortedSlots.copyWithin(pos + 1, pos, this.residentCountValue);
    this.allSortedSlots[pos] = slotId;
    this.residentCountValue += 1;
  }

  private removeSortedAll(slotId: number, headPc: number): void {
    let idx = this.lowerBoundAll(headPc);
    while (idx < this.residentCountValue && this.entriesBySlot[this.allSortedSlots[idx]!]!.headPc === headPc) {
      if (this.allSortedSlots[idx] === slotId) {
        this.allSortedSlots.copyWithin(idx, idx + 1, this.residentCountValue);
        this.residentCountValue -= 1;
        return;
      }
      idx += 1;
    }
  }

  private removeInboundNodeFrom(
    buckets: Int8Array,
    targetOf: Int8Array,
    nextArr: Int8Array,
    srcSlot: number,
    targetSlot: number,
  ): void {
    const b = this.bucketFor(targetSlot);
    let prev = -1;
    let cur = buckets[b]!;
    while (cur !== -1) {
      if (cur === srcSlot) {
        const next = nextArr[cur]!;
        if (prev === -1) buckets[b] = next;
        else nextArr[prev] = next;
        nextArr[cur] = -1;
        targetOf[cur] = -1;
        return;
      }
      prev = cur;
      cur = nextArr[cur]!;
    }
  }

  getCardState(pc: number): CardState {
    const card = pc >>> JIT_CARD_SHIFT;
    return (card < this.cardCount ? this.cards.at(card) : 0) as CardState;
  }

  markExecuted(pc: number): void {
    const card = pc >>> JIT_CARD_SHIFT;
    if (card >= this.cardCount) return;
    if (this.cards.at(card) === CARD_UNEXECUTED) {
      this.cards.put(card, CARD_EXECUTED);
      this.dirtyBitmap.set(card, true);
    }
  }

  get isCompileQueueFull(): boolean {
    return this.compileQueueLen >= this.compileQueue.length;
  }

  enqueueHot(pc: number, payload: number = pc): boolean {
    const card = pc >>> JIT_CARD_SHIFT;
    if (card >= this.cardCount) return false;
    const state = this.cards.at(card);
    if (state === CARD_COMPILED || state === CARD_HOT) return false;
    if (this.compileQueueLen >= this.compileQueue.length) return false;
    this.cards.put(card, CARD_HOT);
    this.compileQueue[this.compileQueueLen] = payload >>> 0;
    this.compileQueueLen += 1;
    return true;
  }

  popCompileRequest(): number | undefined {
    if (this.compileQueueLen === 0) return undefined;
    this.compileQueueLen -= 1;
    return this.compileQueue[this.compileQueueLen];
  }

  getEntryByPc(pc: number): CachedTraceEntry | undefined {
    let lo = 0;
    let hi = this.residentCountValue - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const entry = this.entriesBySlot[this.allSortedSlots[mid]!]!;
      if (entry.headPc === pc) return entry;
      if (entry.headPc < pc) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  getEntryBySlot(slotId: number): CachedTraceEntry | undefined {
    if (slotId < 0 || slotId >= this.entriesBySlot.length) return undefined;
    return this.entriesBySlot[slotId];
  }

  forEachResident(fn: (entry: CachedTraceEntry) => void): void {
    for (let i = 0; i < this.residentCountValue; i += 1) {
      const entry = this.entriesBySlot[this.allSortedSlots[i]!];
      if (entry) fn(entry);
    }
  }

  insert(headPc: number, successorPc: number | null, codeBytes: number, header?: TraceHeaderMeta): CachedTraceEntry {
    const active = this.banks[this.activeBankIdx]!;
    if (!Number.isSafeInteger(codeBytes) || codeBytes < 0 || codeBytes > active.capacityBytes) {
      throw new RangeError("trace exceeds JIT bank capacity");
    }
    // Consume an existing slot before rotation can change the free-list head.
    let slotId = this.freeSlots.pop();
    if (slotId === undefined && this.nextFreshSlot < this.entriesBySlot.length) {
      slotId = this.nextFreshSlot++;
    }
    if (active.entries.length >= this.bankEntryCapacity || codeBytes > active.capacityBytes - active.usedBytes) {
      this.rotateAndEvictOldest();
    }
    // At saturation rotation pushed Oldest in PC order, last victim first to reuse.
    slotId ??= this.freeSlots.pop();
    if (slotId === undefined) throw new Error("JIT descriptor invariant");
    const bankIndex = this.activeBankIdx;
    const targetBank = this.banks[bankIndex]!;
    const stackWords = header?.stackWords ?? 0;
    const frameDepth = header?.frameDepth ?? 0;
    const entry: CachedTraceEntry = {
      slotId,
      headPc,
      successorPc,
      bankIndex,
      codeBytes,
      stackWords,
      chainWords: stackWords,
      chainBodyCount: 1,
      frameDepth,
      chainTargetSlot: null,
      altChainTargetSlot: null,
    };
    const insertPos = this.lowerBoundBank(targetBank.entries, headPc);
    targetBank.entries.splice(insertPos, 0, entry);
    targetBank.usedBytes += codeBytes;
    this.entriesBySlot[slotId] = entry;
    this.insertSortedAll(slotId, headPc);
    const card = headPc >>> JIT_CARD_SHIFT;
    if (card < this.cardCount) this.cards.put(card, CARD_COMPILED);
    return entry;
  }

  private countBankInbound(bankIndex: number): number {
    let n = 0;
    for (let s = 0; s < this.entriesBySlot.length; s += 1) {
      const target = this.inboundTargetOf[s]!;
      if (target >= 0 && this.entriesBySlot[target]?.bankIndex === bankIndex) n += 1;
    }
    return n;
  }

  linkChain(srcSlot: number, targetSlot: number): boolean {
    const src = this.getEntryBySlot(srcSlot);
    const dst = this.getEntryBySlot(targetSlot);
    if (!src || !dst) return false;
    if (this.banks[dst.bankIndex]?.role === "oldest") {
      this.stats.rejectedOldestChains += 1;
      return false;
    }
    if (this.countBankInbound(dst.bankIndex) >= this.maxInboundChainsPerBank) return false;
    if (src.chainTargetSlot === targetSlot) return true;
    if (src.chainTargetSlot !== null) {
      const oldTarget = src.chainTargetSlot;
      this.removeInboundNodeFrom(this.inboundBuckets, this.inboundTargetOf, this.inboundNext, srcSlot, oldTarget);
      this.hooks.onUnlink?.(srcSlot, oldTarget);
    }
    src.chainTargetSlot = targetSlot;
    src.chainWords = Math.max(src.stackWords, dst.chainWords);
    src.chainBodyCount = Math.min(255, 1 + dst.chainBodyCount);
    const b = this.bucketFor(targetSlot);
    this.inboundTargetOf[srcSlot] = targetSlot;
    this.inboundNext[srcSlot] = this.inboundBuckets[b]!;
    this.inboundBuckets[b] = srcSlot;
    this.hooks.onLink?.(srcSlot, targetSlot);
    return true;
  }

  linkAltChain(srcSlot: number, targetSlot: number): boolean {
    const src = this.getEntryBySlot(srcSlot);
    const dst = this.getEntryBySlot(targetSlot);
    if (!src || !dst) return false;
    if (this.banks[dst.bankIndex]?.role === "oldest") {
      this.stats.rejectedOldestChains += 1;
      return false;
    }
    if (src.altChainTargetSlot === targetSlot) return true;
    if (src.altChainTargetSlot !== null) {
      const oldTarget = src.altChainTargetSlot;
      this.removeInboundNodeFrom(this.altInboundBuckets, this.altInboundTargetOf, this.altInboundNext, srcSlot, oldTarget);
      this.hooks.onAltUnlink?.(srcSlot, oldTarget);
    }
    src.altChainTargetSlot = targetSlot;
    const b = this.bucketFor(targetSlot);
    this.altInboundTargetOf[srcSlot] = targetSlot;
    this.altInboundNext[srcSlot] = this.altInboundBuckets[b]!;
    this.altInboundBuckets[b] = srcSlot;
    this.hooks.onAltLink?.(srcSlot, targetSlot);
    return true;
  }

  rotateAndEvictOldest(): CachedTraceEntry[] {
    const oldest = this.banks[this.oldestBankIdx]!;
    const evicted: CachedTraceEntry[] = [];
    for (const victim of oldest.entries) {
      const b = this.bucketFor(victim.slotId);
      let prev = -1;
      let cur = this.inboundBuckets[b]!;
      while (cur !== -1) {
        const next = this.inboundNext[cur]!;
        if (this.inboundTargetOf[cur] === victim.slotId) {
          if (prev === -1) this.inboundBuckets[b] = next;
          else this.inboundNext[prev] = next;
          this.inboundNext[cur] = -1;
          this.inboundTargetOf[cur] = -1;
          const src = this.entriesBySlot[cur];
          if (src && src.chainTargetSlot === victim.slotId) {
            src.chainTargetSlot = null;
            this.stats.unlinkedChains += 1;
            this.hooks.onUnlink?.(cur, victim.slotId);
          }
        } else {
          prev = cur;
        }
        cur = next;
      }
      if (victim.chainTargetSlot !== null) {
        const outTarget = victim.chainTargetSlot;
        this.removeInboundNodeFrom(this.inboundBuckets, this.inboundTargetOf, this.inboundNext, victim.slotId, outTarget);
        victim.chainTargetSlot = null;
        this.hooks.onUnlink?.(victim.slotId, outTarget);
      }
      // Unlink alt (taken-branch) inbound links targeting victim
      let aprev = -1;
      let acur = this.altInboundBuckets[b]!;
      while (acur !== -1) {
        const anext = this.altInboundNext[acur]!;
        if (this.altInboundTargetOf[acur] === victim.slotId) {
          if (aprev === -1) this.altInboundBuckets[b] = anext;
          else this.altInboundNext[aprev] = anext;
          this.altInboundNext[acur] = -1;
          this.altInboundTargetOf[acur] = -1;
          const src = this.entriesBySlot[acur];
          if (src && src.altChainTargetSlot === victim.slotId) {
            src.altChainTargetSlot = null;
            this.stats.unlinkedChains += 1;
            this.hooks.onAltUnlink?.(acur, victim.slotId);
          }
        } else {
          aprev = acur;
        }
        acur = anext;
      }
      if (victim.altChainTargetSlot !== null) {
        const outAlt = victim.altChainTargetSlot;
        this.removeInboundNodeFrom(this.altInboundBuckets, this.altInboundTargetOf, this.altInboundNext, victim.slotId, outAlt);
        victim.altChainTargetSlot = null;
        this.hooks.onAltUnlink?.(victim.slotId, outAlt);
      }
      this.removeSortedAll(victim.slotId, victim.headPc);
      this.entriesBySlot[victim.slotId] = undefined;
      this.freeSlots.push(victim.slotId);
      const card = victim.headPc >>> JIT_CARD_SHIFT;
      if (card < this.cardCount && this.cards.at(card) === CARD_COMPILED) this.cards.put(card, CARD_UNEXECUTED);
      this.stats.evictions += 1;
      evicted.push(victim);
      this.hooks.onEvict?.(victim);
    }
    oldest.entries.length = 0;
    oldest.usedBytes = 0;
    const prevOldest = this.oldestBankIdx;
    this.oldestBankIdx = this.warmBankIdx;
    this.warmBankIdx = this.activeBankIdx;
    this.activeBankIdx = prevOldest;
    this.banks[this.activeBankIdx]!.role = "active";
    this.banks[this.warmBankIdx]!.role = "warm";
    this.banks[this.oldestBankIdx]!.role = "oldest";
    this.stats.rotations += 1;
    this.agingSweepStep();
    return evicted;
  }

  // system_config.md: FB_CONF_JIT_AGING_STEP_UNITS, FB_CONF_JIT_AGING_STEP_SCAN_BYTES
  agingSweepStep(maxUnits = this.agingStepUnits, maxScanBytes = this.agingStepScanBytes): void {
    let units = 0;
    const maxCards = Math.min(this.cardCount, maxScanBytes * 8);
    for (let scanned = 0; scanned < maxCards && units < maxUnits; scanned += 1) {
      const card = (this.agingCursor + scanned) % this.cardCount;
      if (!this.dirtyBitmap.get(card)) continue;
      this.dirtyBitmap.set(card, false);
      if (this.cards.at(card) === CARD_EXECUTED) {
        this.cards.put(card, CARD_UNEXECUTED);
        this.stats.agingDecays += 1;
      }
      units += 1;
    }
    this.agingCursor = (this.agingCursor + maxCards) % this.cardCount;
  }

  hasDanglingChain(): boolean {
    for (let i = 0; i < this.residentCountValue; i += 1) {
      const entry = this.entriesBySlot[this.allSortedSlots[i]!];
      if (!entry) continue;
      if (entry.chainTargetSlot !== null && !this.getEntryBySlot(entry.chainTargetSlot)) return true;
      if (entry.altChainTargetSlot !== null && !this.getEntryBySlot(entry.altChainTargetSlot)) return true;
    }
    return false;
  }
}
