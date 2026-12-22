import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder } from "./wasm32_emitter.ts";

/**
 * Non-evicted wasm32 Common Code Region (FB_CONF_JIT_COMMON_CODE_SIZE = 2048,
 * mirrors lir/x64/common.S in jit_abi.md §3-4 and jit_runtime.md §3.1):
 * - Fixed 73-slot funcref `traceTable` (0..71: resident traces, 72: EXIT_SLOT stub).
 * - Fixed 8-slot `runtimeApiTable` (borrowed Runtime API slots; traces hold indices only).
 * - Per-slot mutable `i32` `chainTargetGlobals[0..71]` initialized to EXIT_SLOT (72).
 * - Branchless wasm32 tail-call dispatch (`return_call_indirect`, opcode 0x13):
 *   - NO `loop` trampoline, NO `if (next >= 0)` check, NO `hops < max_hops` check,
 *     NO product `exec_counts` counter on the hot path.
 *   - Unlinked traces tail-call directly into `exit_stub` (slot 72), which records
 *     `last_slot` ONCE at exit and returns to the Interpreter.
 * - Optional instrumentation globals (`dynCounterGlobal`, `chainHopsGlobal`) are
 *   imported ONLY by instrumented builds (never referenced by plain traces).
 */
export const MAX_RESIDENT_SLOTS = 72; // FB_CONF_JIT_NUM_BUFFERS (3) * FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY (24)
export const EXIT_SLOT = MAX_RESIDENT_SLOTS; // 72: dedicated exit_stub slot
export const TRACE_TABLE_SIZE = MAX_RESIDENT_SLOTS + 1; // 73 slots total
export const RUNTIME_API_SLOTS = 8;

export const POOL_I32_CAP = 8;
export const POOL_I64_CAP = 4;
export const POOL_F32_CAP = 4;
export const POOL_F64_CAP = 4;

export interface CommonCodeRegionOptions {
  readonly maxCodeBytes?: number;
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

function encodeU32(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function encodeStr(s: string): number[] {
  const utf8 = new TextEncoder().encode(s);
  return [...encodeU32(utf8.length), ...utf8];
}

function encodeSec(id: number, payload: number[]): number[] {
  return [id, ...encodeU32(payload.length), ...payload];
}

/**
 * Emit branchless common code binary:
 *   Type 0: () -> ()       (uniform trace & exit_stub signature)
 *   Type 1: (i32) -> ()    (trace_entry signature)
 *   Imports:
 *     env.tbl : funcref table (73 slots: 0..71 traces, 72 exit_stub)
 *     env.api : funcref table (8 slots: borrowed Runtime API table)
 *   Exports:
 *     "trace_entry" -> func 0
 *     "exit_stub"   -> func 1
 */
function emitCommonDispatcherBinary(): Uint8Array {
  const typeSec = encodeSec(1, [
    2,
    0x60, 0, 0,
    0x60, 1, VALTYPE_I32, 0,
  ]);
  const importSec = encodeSec(2, [
    2,
    ...encodeStr("env"), ...encodeStr("tbl"), 0x01, 0x70, 0x01, ...encodeU32(TRACE_TABLE_SIZE), ...encodeU32(TRACE_TABLE_SIZE),
    ...encodeStr("env"), ...encodeStr("api"), 0x01, 0x70, 0x01, ...encodeU32(RUNTIME_API_SLOTS), ...encodeU32(RUNTIME_API_SLOTS),
  ]);
  const funcSec = encodeSec(3, [2, 1, 0]);
  const exportSec = encodeSec(7, [
    2,
    ...encodeStr("trace_entry"), 0x00, 0,
    ...encodeStr("exit_stub"), 0x00, 1,
  ]);
  // func 0: trace_entry(slot: i32) -> tail-call traceTable[slot]()
  const entryBody = new CodeBuilder()
    .localGet(0)
    .op(0x13).raw([0x00, 0x00]) // return_call_indirect type=0 table=0
    .op(OP.END);
  // func 1: exit_stub() -> return immediately to Interpreter boundary
  const exitBody = [OP.END];

  const fn0 = [0, ...entryBody.bytes];
  const fn1 = [0, ...exitBody];
  const codeSec = encodeSec(10, [
    2,
    ...encodeU32(fn0.length), ...fn0,
    ...encodeU32(fn1.length), ...fn1,
  ]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...exportSec,
    ...codeSec,
  ]);
}

export interface MappedLocalGlobal {
  readonly importName: string;
  readonly valType: ValType;
  readonly global: WebAssembly.Global;
}

export class CommonCodeRegion {
  readonly codeBytes: number;
  readonly traceTable: WebAssembly.Table;
  readonly runtimeApiTable: WebAssembly.Table;
  readonly lastSlotGlobal: WebAssembly.Global;
  readonly dynCounterGlobal: WebAssembly.Global;
  readonly chainHopsGlobal: WebAssembly.Global;
  private readonly chainTargetGlobals: WebAssembly.Global[];
  private readonly entryFn: (slot: number) => void;
  private readonly i32Globals: WebAssembly.Global[];
  private readonly i64Globals: WebAssembly.Global[];
  private readonly f32Globals: WebAssembly.Global[];
  private readonly f64Globals: WebAssembly.Global[];

  constructor(options: CommonCodeRegionOptions = {}) {
    const maxCodeBytes = options.maxCodeBytes ?? 2048;
    const bin = emitCommonDispatcherBinary();
    if (bin.byteLength > maxCodeBytes) {
      throw new Error(`Common code region (${bin.byteLength}B) exceeds budget (${maxCodeBytes}B)`);
    }
    this.codeBytes = bin.byteLength;
    this.traceTable = new WebAssembly.Table({
      element: "anyfunc",
      initial: TRACE_TABLE_SIZE,
      maximum: TRACE_TABLE_SIZE,
    });
    this.runtimeApiTable = new WebAssembly.Table({
      element: "anyfunc",
      initial: RUNTIME_API_SLOTS,
      maximum: RUNTIME_API_SLOTS,
    });
    this.lastSlotGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    // Used ONLY by instrumented builds (plain traces never import or touch these)
    this.dynCounterGlobal = new WebAssembly.Global({ value: "i64", mutable: true }, 0n);
    this.chainHopsGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
    this.chainTargetGlobals = Array.from(
      { length: MAX_RESIDENT_SLOTS },
      () => new WebAssembly.Global({ value: "i32", mutable: true }, EXIT_SLOT),
    );
    this.i32Globals = Array.from({ length: POOL_I32_CAP }, () => new WebAssembly.Global({ value: "i32", mutable: true }, 0));
    this.i64Globals = Array.from({ length: POOL_I64_CAP }, () => new WebAssembly.Global({ value: "i64", mutable: true }, 0n));
    this.f32Globals = Array.from({ length: POOL_F32_CAP }, () => new WebAssembly.Global({ value: "f32", mutable: true }, 0));
    this.f64Globals = Array.from({ length: POOL_F64_CAP }, () => new WebAssembly.Global({ value: "f64", mutable: true }, 0));

    const owned = new Uint8Array(bin.byteLength);
    owned.set(bin);
    const mod = new WebAssembly.Module(owned);
    const inst = new WebAssembly.Instance(mod, {
      env: {
        tbl: this.traceTable,
        api: this.runtimeApiTable,
      },
    });
    const entry = inst.exports.trace_entry;
    const exitStub = inst.exports.exit_stub;
    if (typeof entry !== "function" || typeof exitStub !== "function") {
      throw new Error("Common code region missing trace_entry or exit_stub export");
    }
    this.traceTable.set(EXIT_SLOT, exitStub);
    this.entryFn = entry as (slot: number) => void;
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
      const global = this.globalsForType(vt)[slot]!;
      out.push({
        importName: `${globalPrefixForType(vt)}${slot}`,
        valType: vt,
        global,
      });
    }
    return out;
  }

  getChainTargetGlobal(slotId: number): WebAssembly.Global {
    return this.chainTargetGlobals[slotId]!;
  }

  registerSlot(slotId: number, fn: Function): void {
    this.traceTable.set(slotId, fn);
    this.chainTargetGlobals[slotId]!.value = EXIT_SLOT;
  }

  clearSlot(slotId: number): void {
    this.traceTable.set(slotId, null);
    this.chainTargetGlobals[slotId]!.value = EXIT_SLOT;
  }

  setChainTarget(srcSlot: number, targetSlot: number): void {
    this.chainTargetGlobals[srcSlot]!.value = targetSlot;
  }

  getChainTarget(srcSlot: number): number {
    return Number(this.chainTargetGlobals[srcSlot]!.value);
  }

  get lastExitSlot(): number {
    return Number(this.lastSlotGlobal.value);
  }

  /** Branchless entry: tail-calls straight through resident traces until exit_stub(lastSlot). */
  enterTrace(startSlot: number): number {
    this.entryFn(startSlot);
    return Number(this.lastSlotGlobal.value);
  }
}
