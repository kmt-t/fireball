import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor, encodeI32Leb128, encodeI64Leb128, encodeU32Leb128 } from "../../tier2_runtime/wasm/leb128.ts";
import { getFuncType, valTypeWords, type BasicBlock, type WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, skipImmediate, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import {
  API_SLOT_BACKEDGE,
  API_SLOT_DIV_S,
  API_SLOT_DIV_U,
  API_SLOT_GLOBAL_GET,
  API_SLOT_GLOBAL_SET,
  API_SLOT_MEMORY_GROW,
  API_SLOT_POPCNT,
  API_SLOT_REM_S,
  API_SLOT_REM_U,
  API_SLOT_UNREACHABLE,
  EXIT_SLOT,
  MAX_SPILL_WORDS,
  RUNTIME_API_SLOTS,
  TRACE_TABLE_SIZE,
  type CommonCodeRegion,
  type MappedLocalGlobal,
} from "./jit_cache.ts";
import { CodeBuilder, encodeSection, encodeString } from "./wasm32_emitter.ts";

/**
 * Stencil-based wasm32 JIT compiler (jit_compiler.md §3.3, jit_abi.md §5):
 * - Immutable operation stencil catalog (`WASM32_STENCILS`) + Runtime API stencil
 *   (`RUNTIME_API_STENCIL`) embedding only table slot index and record index.
 * - Fixed-capacity streaming `TraceBuilder` (`FB_CONF_JIT_MAX_BODY_BYTES = 1536`,
 *   `MAX_COMPILE_POOL_BYTES = 64`).
 * - Every non-direct valid opcode supported inside a self-contained loop (`unreachable`,
 *   `global.get/set` for all 4 types i32/i64/f32/f64, `div/rem`, `popcnt`, `memory.grow`,
 *   `backedge`) lowers to `RUNTIME_API_STENCIL` with `bool` continue/abort contract
 *   (`0` -> sync locals & `EXIT_SLOT`). Mid-trace `call`/`call_indirect`/`return` are
 *   rejected cleanly so the Interpreter handles them with zero operand-stack corruption.
 * - 1-pass RPN lazy evaluation emits directly through `TraceBuilder`.
 */
export const MAX_COMPILE_POOL_BYTES = 64;
export const MAX_API_RECORDS_PER_TRACE = 16;

export interface ApiRecord {
  readonly slot: number;
  readonly sourceIp: number;
  readonly imm: number;
}

export type StencilPatchKind = "none" | "u32_leb" | "i32_leb" | "i64_leb" | "f32_raw" | "f64_raw" | "api_slot";

export interface StencilView {
  readonly bytes: Uint8Array;
  readonly patchKind: StencilPatchKind;
  readonly patchOffset: number;
}

function fixedStencil(op: number): StencilView {
  return { bytes: new Uint8Array([op]), patchKind: "none", patchOffset: 0 };
}

function patchedStencil(op: number, patchKind: StencilPatchKind): StencilView {
  return { bytes: new Uint8Array([op]), patchKind, patchOffset: 1 };
}

/**
 * Runtime API stencil: calls `env.api[slot](packed_rec) -> i32`,
 * aborting straight to `EXIT_SLOT` on `0` (`false`).
 */
export const RUNTIME_API_STENCIL: StencilView = {
  bytes: new Uint8Array([OP.I32_CONST, 0x00, OP.CALL_INDIRECT, 0x01, 0x01]),
  patchKind: "api_slot",
  patchOffset: 1,
};

/** Immutable opcode -> wasm32 stencil catalog ({JIT_AssemblyStencilCodegen}). */
export const WASM32_STENCILS: readonly (StencilView | null)[] = (() => {
  const table = new Array<StencilView | null>(256).fill(null);
  table[OP.DROP] = fixedStencil(OP.DROP);
  table[OP.SELECT] = fixedStencil(OP.SELECT);
  table[OP.LOCAL_GET] = patchedStencil(OP.LOCAL_GET, "u32_leb");
  table[OP.LOCAL_SET] = patchedStencil(OP.LOCAL_SET, "u32_leb");
  table[OP.LOCAL_TEE] = patchedStencil(OP.LOCAL_TEE, "u32_leb");
  table[OP.GLOBAL_GET] = patchedStencil(OP.GLOBAL_GET, "u32_leb");
  table[OP.GLOBAL_SET] = patchedStencil(OP.GLOBAL_SET, "u32_leb");
  table[OP.I32_CONST] = patchedStencil(OP.I32_CONST, "i32_leb");
  table[OP.I64_CONST] = patchedStencil(OP.I64_CONST, "i64_leb");
  table[OP.F32_CONST] = patchedStencil(OP.F32_CONST, "f32_raw");
  table[OP.F64_CONST] = patchedStencil(OP.F64_CONST, "f64_raw");
  for (let op = OP.I32_EQZ; op <= OP.I32_ROTR; op += 1) table[op] = fixedStencil(op);
  for (let op = OP.I64_EQZ; op <= OP.F64_GE; op += 1) table[op] = fixedStencil(op);
  for (let op = OP.I64_ADD; op <= OP.I64_SHR_U; op += 1) table[op] = fixedStencil(op);
  for (let op = OP.F32_ADD; op <= OP.F32_DIV; op += 1) table[op] = fixedStencil(op);
  for (let op = OP.F64_ADD; op <= OP.F64_DIV; op += 1) table[op] = fixedStencil(op);
  for (let op = OP.I32_WRAP_I64; op <= OP.F64_PROMOTE_F32; op += 1) table[op] = fixedStencil(op);
  return table;
})();

/** Map non-direct valid opcodes to their `commonCode.runtimeApiTable` slot. */
export function runtimeApiSlot(opcode: number): number | null {
  switch (opcode) {
    case OP.UNREACHABLE: return API_SLOT_UNREACHABLE;
    case OP.GLOBAL_GET: return API_SLOT_GLOBAL_GET;
    case OP.GLOBAL_SET: return API_SLOT_GLOBAL_SET;
    case OP.I32_DIV_S: return API_SLOT_DIV_S;
    case OP.I32_DIV_U: return API_SLOT_DIV_U;
    case OP.I32_REM_S: return API_SLOT_REM_S;
    case OP.I32_REM_U: return API_SLOT_REM_U;
    case OP.I32_POPCNT: return API_SLOT_POPCNT;
    case OP.MEMORY_GROW: return API_SLOT_MEMORY_GROW;
    default: return null;
  }
}

interface GlobalLayout {
  readonly slotId: number;
  readonly localCount: number;
  readonly nextSlotIdx: number;
  readonly lastSlotIdx: number;
  readonly apiArg0Idx: number;
  readonly apiArg1Idx: number;
  readonly apiResIdx: number;
  readonly apiArg0I64Idx: number;
  readonly apiResI64Idx: number;
  readonly apiArg0F32Idx: number;
  readonly apiResF32Idx: number;
  readonly apiArg0F64Idx: number;
  readonly apiResF64Idx: number;
  readonly dynCounterIdx: number;
  readonly hopsIdx: number;
}

function makeGlobalLayout(slotId: number, localCount: number, includeInstrumentation: boolean): GlobalLayout {
  const nextSlotIdx = localCount;
  const lastSlotIdx = localCount + 1;
  const dynCounterIdx = localCount + 2;
  const hopsIdx = localCount + 3;
  const apiBase = localCount + 2 + (includeInstrumentation ? 2 : 0);
  return {
    slotId,
    localCount,
    nextSlotIdx,
    lastSlotIdx,
    apiArg0Idx: apiBase,
    apiArg1Idx: apiBase + 1,
    apiResIdx: apiBase + 2,
    apiArg0I64Idx: apiBase + 3,
    apiResI64Idx: apiBase + 4,
    apiArg0F32Idx: apiBase + 5,
    apiResF32Idx: apiBase + 6,
    apiArg0F64Idx: apiBase + 7,
    apiResF64Idx: apiBase + 8,
    dynCounterIdx,
    hopsIdx,
  };
}

function typedApiGlobalsFor(layout: GlobalLayout, vt: ValType): { readonly arg0Idx: number; readonly resIdx: number } {
  switch (vt) {
    case VALTYPE_I64: return { arg0Idx: layout.apiArg0I64Idx, resIdx: layout.apiResI64Idx };
    case VALTYPE_F32: return { arg0Idx: layout.apiArg0F32Idx, resIdx: layout.apiResF32Idx };
    case VALTYPE_F64: return { arg0Idx: layout.apiArg0F64Idx, resIdx: layout.apiResF64Idx };
    default: return { arg0Idx: layout.apiArg0Idx, resIdx: layout.apiResIdx };
  }
}

/** Fixed-capacity streaming stencil builder (mirrors `trace_builder`). */
export class TraceBuilder {
  private readonly body: Uint8Array;
  private bodyLen = 0;
  private readonly pool = new Uint8Array(MAX_COMPILE_POOL_BYTES);
  private poolLen = 0;
  readonly apiRecords: ApiRecord[] = [];
  overflowed = false;
  usesRuntimeApi = false;
  usesWideGlobals = false;
  usesMemory = false;

  constructor(maxBodyBytes: number) {
    this.body = new Uint8Array(maxBodyBytes);
  }

  get bodyLength(): number {
    return this.bodyLen;
  }

  bodyBytes(): Uint8Array {
    return this.body.subarray(0, this.bodyLen);
  }

  emitBytes(data: ArrayLike<number>): boolean {
    if (this.bodyLen + data.length > this.body.byteLength) {
      this.overflowed = true;
      return false;
    }
    for (let i = 0; i < data.length; i += 1) {
      this.body[this.bodyLen] = data[i]! & 0xff;
      this.bodyLen += 1;
    }
    return true;
  }

  emitStencil(stencil: StencilView): boolean {
    return this.emitBytes(stencil.bytes);
  }

  emitPatchedU32(stencil: StencilView, value: number): boolean {
    return this.emitStencil(stencil) && this.emitBytes(encodeU32Leb128(value));
  }

  emitPatchedI32(stencil: StencilView, value: number): boolean {
    return this.emitStencil(stencil) && this.emitBytes(encodeI32Leb128(value));
  }

  emitPatchedI64(stencil: StencilView, value: bigint): boolean {
    return this.emitStencil(stencil) && this.emitBytes(encodeI64Leb128(value));
  }

  emitPatchedF32Bits(stencil: StencilView, bits: number): boolean {
    const tmp = new ArrayBuffer(4);
    new DataView(tmp).setUint32(0, bits >>> 0, true);
    return this.emitStencil(stencil) && this.emitBytes(new Uint8Array(tmp));
  }

  emitPatchedF64Bits(stencil: StencilView, bits: bigint): boolean {
    const tmp = new ArrayBuffer(8);
    new DataView(tmp).setBigUint64(0, BigInt.asUintN(64, bits), true);
    return this.emitStencil(stencil) && this.emitBytes(new Uint8Array(tmp));
  }

  private pushLocalSync(layout: GlobalLayout, toGlobals: boolean): boolean {
    const op = toGlobals ? OP.GLOBAL_SET : OP.GLOBAL_GET;
    const localOp = toGlobals ? OP.LOCAL_GET : OP.LOCAL_SET;
    for (let i = 0; i < layout.localCount; i += 1) {
      if (toGlobals) {
        if (!this.emitPatchedU32(WASM32_STENCILS[localOp]!, i)) return false;
        if (!this.emitPatchedU32(WASM32_STENCILS[op]!, i)) return false;
      } else {
        if (!this.emitPatchedU32(WASM32_STENCILS[op]!, i)) return false;
        if (!this.emitPatchedU32(WASM32_STENCILS[localOp]!, i)) return false;
      }
    }
    return true;
  }

  /**
   * Emit a Runtime API stencil call checking the `bool` return (`0` -> abort to `EXIT_SLOT`).
   * Embeds only table slot index + packed `(slotId << 8) | recordIdx`.
   */
  emitRuntimeApiCall(
    layout: GlobalLayout,
    apiSlot: number,
    sourceIp: number,
    imm: number,
    hasResult: boolean,
    argCount: 0 | 1 | 2,
    valType: ValType = VALTYPE_I32,
  ): boolean {
    if (this.poolLen + 4 > this.pool.byteLength || this.apiRecords.length >= MAX_API_RECORDS_PER_TRACE) {
      this.overflowed = true;
      return false;
    }
    const recIdx = this.apiRecords.length;
    this.apiRecords.push({ slot: apiSlot, sourceIp, imm });
    this.pool[this.poolLen] = apiSlot & 0xff;
    this.pool[this.poolLen + 1] = sourceIp & 0xff;
    this.pool[this.poolLen + 2] = (sourceIp >>> 8) & 0xff;
    this.pool[this.poolLen + 3] = imm & 0xff;
    this.poolLen += 4;
    this.usesRuntimeApi = true;
    if (valType !== VALTYPE_I32) this.usesWideGlobals = true;
    const gSlots = typedApiGlobalsFor(layout, valType);

    // Move operand args into shared API arg globals (reverse pop order: top = arg1 for binops)
    if (argCount === 2) {
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg1Idx)) return false;
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0Idx)) return false;
    } else if (argCount === 1) {
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, gSlots.arg0Idx)) return false;
    }

    // Invoke env.api[apiSlot](packedRec). None of the 10 loop-safe APIs read/mutate locals,
    // so sync locals to shared globals ONLY inside the abort branch (0 -> EXIT_SLOT).
    const packedRec = ((layout.slotId & 0xff) << 8) | (recIdx & 0xff);
    if (!this.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, packedRec)) return false;
    const callStencil = new Uint8Array(RUNTIME_API_STENCIL.bytes);
    callStencil[RUNTIME_API_STENCIL.patchOffset] = apiSlot & 0xff;
    if (!this.emitBytes(callStencil)) return false;

    if (!this.emitBytes([OP.I32_EQZ, OP.IF, 0x40])) return false;
    if (!this.pushLocalSync(layout, true)) return false;
    const abortTail = new CodeBuilder()
      .i32Const(layout.slotId)
      .globalSet(layout.lastSlotIdx)
      .i32Const(EXIT_SLOT)
      .op(0x13).raw([0x00, 0x00]) // return_call_indirect EXIT_SLOT
      .end();
    if (!this.emitBytes(abortTail.bytes)) return false;
    if (hasResult) {
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, gSlots.resIdx)) return false;
    }
    return true;
  }
}

export type TraceExitKind = 0 | 2 | 3; // 0: normal, 2: terminator_pending, 3: 2-exit branch

export interface CompiledTrace {
  readonly kind: "loop" | "block";
  readonly exitKind: TraceExitKind;
  readonly blockIndex: number;
  readonly loopPc: number; // entry headPc (for loops and basic blocks)
  readonly endPc: number;
  readonly exitPc: number;
  readonly exitRel: number;
  readonly exitBlockIndex: number;
  readonly takenPc: number;
  readonly takenRel: number;
  readonly takenBlockIndex: number;
  readonly pendingPc: number;
  readonly pendingRel: number;
  readonly pendingBlockIndex: number;
  readonly funcIndex: number;
  readonly localTypes: readonly ValType[];
  readonly mappedLocals: readonly MappedLocalGlobal[];
  readonly apiRecords: readonly ApiRecord[];
  readonly usesMemory: boolean;
  readonly usesRuntimeApi: boolean;
  readonly usesWideGlobals: boolean;
  readonly spillWordCount: number;
  readonly staticInstructions: number;
  readonly bodyBytes: number;
  readonly codeBytes: number;
  readonly instrumentedBytes: number | null;
  readonly rpnStats: RpnStats;
  readonly module: WebAssembly.Module;
  readonly instrumentedModule: WebAssembly.Module | null;
}

export type CompileError =
  | "missing_loop_target"
  | "unsupported_opcode"
  | "escaping_branch"
  | "trace_too_large"
  | "body_too_large"
  | "local_pool_exhausted"
  | "wasm_compile_failed";

const DIRECT_OR_API_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  const direct = [
    OP.UNREACHABLE, OP.NOP, OP.BLOCK, OP.LOOP, OP.IF, OP.ELSE, OP.END,
    OP.BR, OP.BR_IF, OP.DROP, OP.SELECT, OP.LOCAL_GET, OP.LOCAL_SET,
    OP.LOCAL_TEE, OP.GLOBAL_GET, OP.GLOBAL_SET, OP.MEMORY_SIZE, OP.MEMORY_GROW, OP.PREFIX_FC,
  ];
  for (const op of direct) t[op] = 1;
  for (let op = OP.I32_LOAD; op <= OP.F64_PROMOTE_F32; op += 1) t[op] = 1;
  return t;
})();

function isDirectOrApiOpcode(opcode: number): boolean {
  return DIRECT_OR_API_MASK[opcode] === 1;
}

function apiSignatureForOpcode(
  opcode: number,
  globalType: ValType = VALTYPE_I32,
): { readonly argCount: 0 | 1 | 2; readonly hasResult: boolean; readonly popCount: number; readonly pushType: ValType | null } {
  switch (opcode) {
    case OP.GLOBAL_GET: return { argCount: 0, hasResult: true, popCount: 0, pushType: globalType };
    case OP.GLOBAL_SET: return { argCount: 1, hasResult: false, popCount: 1, pushType: null };
    case OP.I32_DIV_S:
    case OP.I32_DIV_U:
    case OP.I32_REM_S:
    case OP.I32_REM_U: return { argCount: 2, hasResult: true, popCount: 2, pushType: VALTYPE_I32 };
    case OP.I32_POPCNT:
    case OP.MEMORY_GROW: return { argCount: 1, hasResult: true, popCount: 1, pushType: VALTYPE_I32 };
    default: return { argCount: 0, hasResult: false, popCount: 0, pushType: null };
  }
}

const I32_FOLD_TABLE: Readonly<Record<number, (a: number, b: number) => number>> = {
  [OP.I32_ADD]: (a, b) => (a + b) | 0,
  [OP.I32_SUB]: (a, b) => (a - b) | 0,
  [OP.I32_MUL]: (a, b) => Math.imul(a, b),
  [OP.I32_AND]: (a, b) => a & b,
  [OP.I32_OR]: (a, b) => a | b,
  [OP.I32_XOR]: (a, b) => a ^ b,
  [OP.I32_SHL]: (a, b) => a << (b & 31),
  [OP.I32_SHR_S]: (a, b) => a >> (b & 31),
  [OP.I32_SHR_U]: (a, b) => (a >>> (b & 31)) | 0,
  [OP.I32_ROTL]: (a, b) => { const s = b & 31; return (((a >>> 0) << s) | ((a >>> 0) >>> ((32 - s) & 31))) | 0; },
  [OP.I32_ROTR]: (a, b) => { const s = b & 31; return (((a >>> 0) >>> s) | ((a >>> 0) << ((32 - s) & 31))) | 0; },
  [OP.I32_EQ]: (a, b) => (a === b ? 1 : 0),
  [OP.I32_NE]: (a, b) => (a !== b ? 1 : 0),
  [OP.I32_LT_S]: (a, b) => (a < b ? 1 : 0),
  [OP.I32_LT_U]: (a, b) => ((a >>> 0) < (b >>> 0) ? 1 : 0),
  [OP.I32_GT_S]: (a, b) => (a > b ? 1 : 0),
  [OP.I32_GT_U]: (a, b) => ((a >>> 0) > (b >>> 0) ? 1 : 0),
  [OP.I32_LE_S]: (a, b) => (a <= b ? 1 : 0),
  [OP.I32_LE_U]: (a, b) => ((a >>> 0) <= (b >>> 0) ? 1 : 0),
  [OP.I32_GE_S]: (a, b) => (a >= b ? 1 : 0),
  [OP.I32_GE_U]: (a, b) => ((a >>> 0) >= (b >>> 0) ? 1 : 0),
};

function foldI32Binop(opcode: number, a: number, b: number): number | null {
  const fn = I32_FOLD_TABLE[opcode];
  return fn ? fn(a, b) : null;
}

function isI32BinopOrCmp(opcode: number): boolean {
  return (
    (opcode >= OP.I32_EQ && opcode <= OP.I32_GE_U) ||
    (opcode >= OP.I32_ADD && opcode <= OP.I32_ROTR && opcode !== OP.I32_DIV_S && opcode !== OP.I32_DIV_U && opcode !== OP.I32_REM_S && opcode !== OP.I32_REM_U)
  );
}

function isI32RightIdentity(opcode: number, imm: number): boolean {
  return (
    ((opcode === OP.I32_ADD || opcode === OP.I32_SUB || opcode === OP.I32_OR || opcode === OP.I32_XOR) && imm === 0) ||
    (opcode === OP.I32_MUL && imm === 1) ||
    (opcode === OP.I32_AND && imm === -1) ||
    ((opcode === OP.I32_SHL || opcode === OP.I32_SHR_S || opcode === OP.I32_SHR_U || opcode === OP.I32_ROTL || opcode === OP.I32_ROTR) && (imm & 31) === 0)
  );
}

function isI32LeftIdentity(opcode: number, imm: number): boolean {
  return (
    ((opcode === OP.I32_ADD || opcode === OP.I32_OR || opcode === OP.I32_XOR) && imm === 0) ||
    (opcode === OP.I32_MUL && imm === 1) ||
    (opcode === OP.I32_AND && imm === -1)
  );
}

const RPN_STACK_CAP = 24;

type RpnSlot =
  | { readonly kind: "i32_imm"; readonly value: number }
  | { readonly kind: "i64_imm"; readonly value: bigint }
  | { readonly kind: "f32_imm"; readonly value: number } // raw IEEE-754 u32 bits (preserves sNaN!)
  | { readonly kind: "f64_imm"; readonly value: bigint } // raw IEEE-754 u64 bits (preserves sNaN!)
  | { readonly kind: "local"; readonly localIdx: number; readonly valType: ValType }
  | { readonly kind: "materialized"; readonly valType: ValType };

export interface RpnStats {
  foldedConstants: number;
  simplifiedIdentities: number;
  eliminatedDrops: number;
  eliminatedCopies: number;
  spilledLocals: number;
  emittedStaticInsns: number;
}

function isPureSlot(slot: RpnSlot): boolean {
  return slot.kind !== "materialized";
}

function slotValType(slot: RpnSlot): ValType {
  switch (slot.kind) {
    case "i32_imm": return VALTYPE_I32;
    case "i64_imm": return VALTYPE_I64;
    case "f32_imm": return VALTYPE_F32;
    case "f64_imm": return VALTYPE_F64;
    case "local":
    case "materialized":
      return slot.valType;
  }
}

class RpnCodegen {
  readonly builder: TraceBuilder;
  readonly extraLocalTypes: ValType[] = [];
  readonly stats: RpnStats = { foldedConstants: 0, simplifiedIdentities: 0, eliminatedDrops: 0, eliminatedCopies: 0, spilledLocals: 0, emittedStaticInsns: 0 };
  private readonly stack: RpnSlot[] = [];
  private readonly localTypes: readonly ValType[];
  private readonly layout: GlobalLayout;
  private readonly instrument: boolean;
  private pendingInsns = 0;

  constructor(maxBodyBytes: number, localTypes: readonly ValType[], layout: GlobalLayout, instrument: boolean) {
    this.builder = new TraceBuilder(maxBodyBytes);
    this.localTypes = localTypes;
    this.layout = layout;
    this.instrument = instrument;
  }

  private emitInsn(): void {
    this.stats.emittedStaticInsns += 1;
    this.pendingInsns += 1;
  }

  flushCounter(): void {
    if (this.instrument && this.pendingInsns > 0) {
      this.builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, this.layout.dynCounterIdx);
      this.builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, BigInt(this.pendingInsns));
      this.builder.emitStencil(WASM32_STENCILS[OP.I64_ADD]!);
      this.builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, this.layout.dynCounterIdx);
      this.pendingInsns = 0;
    }
  }

  private allocTempLocal(valType: ValType): number {
    const idx = this.localTypes.length + this.extraLocalTypes.length;
    this.extraLocalTypes.push(valType);
    return idx;
  }

  private materializeSlot(slot: RpnSlot): void {
    switch (slot.kind) {
      case "i32_imm": this.builder.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, slot.value); this.emitInsn(); break;
      case "i64_imm": this.builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, slot.value); this.emitInsn(); break;
      case "f32_imm": this.builder.emitPatchedF32Bits(WASM32_STENCILS[OP.F32_CONST]!, slot.value); this.emitInsn(); break;
      case "f64_imm": this.builder.emitPatchedF64Bits(WASM32_STENCILS[OP.F64_CONST]!, slot.value); this.emitInsn(); break;
      case "local": this.builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, slot.localIdx); this.emitInsn(); break;
      case "materialized": break;
    }
  }

  flush(): void {
    for (let i = 0; i < this.stack.length; i += 1) {
      const s = this.stack[i]!;
      if (s.kind !== "materialized") {
        this.materializeSlot(s);
        this.stack[i] = { kind: "materialized", valType: slotValType(s) };
      }
    }
  }

  pushSlot(slot: RpnSlot): void {
    if (this.stack.length >= RPN_STACK_CAP) this.flush();
    this.stack.push(slot);
  }

  tryDrop(): boolean {
    const top = this.stack.pop();
    if (!top) return false;
    if (isPureSlot(top)) { this.stats.eliminatedDrops += 1; return true; }
    this.builder.emitStencil(WASM32_STENCILS[OP.DROP]!);
    this.emitInsn();
    return true;
  }

  spillLocalReads(localIdx: number): void {
    if (!this.stack.some((s) => s.kind === "local" && s.localIdx === localIdx)) return;
    if (this.stack.some((s) => s.kind === "materialized")) {
      const tmp = this.allocTempLocal(this.localTypes[localIdx] ?? VALTYPE_I32);
      this.builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, localIdx);
      this.builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, tmp);
      this.emitInsn();
      this.emitInsn();
      for (let i = 0; i < this.stack.length; i += 1) {
        const s = this.stack[i]!;
        if (s.kind === "local" && s.localIdx === localIdx) {
          this.stack[i] = { kind: "local", localIdx: tmp, valType: s.valType };
          this.stats.spilledLocals += 1;
        }
      }
    } else {
      for (const s of this.stack) {
        if (s.kind === "local" && s.localIdx === localIdx) this.stats.spilledLocals += 1;
      }
      this.flush();
    }
  }

  emitLocalSet(localIdx: number, isTee: boolean): void {
    const top = this.stack.pop();
    const stencil = WASM32_STENCILS[isTee ? OP.LOCAL_TEE : OP.LOCAL_SET]!;
    if (!top) {
      this.builder.emitPatchedU32(stencil, localIdx);
      this.emitInsn();
      return;
    }
    if (!isTee && top.kind === "local" && top.localIdx === localIdx) {
      this.stats.eliminatedCopies += 1;
      return;
    }
    this.spillLocalReads(localIdx);
    if (top.kind !== "materialized") {
      this.flush();
      this.materializeSlot(top);
    }
    this.builder.emitPatchedU32(stencil, localIdx);
    this.emitInsn();
    if (isTee) this.stack.push({ kind: "materialized", valType: slotValType(top) });
  }

  emitI32Eqz(): void {
    const top = this.stack[this.stack.length - 1];
    if (top && top.kind === "i32_imm") {
      this.stack.pop();
      this.stack.push({ kind: "i32_imm", value: top.value === 0 ? 1 : 0 });
      this.stats.foldedConstants += 1;
      return;
    }
    this.flush();
    this.builder.emitStencil(WASM32_STENCILS[OP.I32_EQZ]!);
    this.emitInsn();
    if (this.stack.length > 0) this.stack[this.stack.length - 1] = { kind: "materialized", valType: VALTYPE_I32 };
  }

  private tryFoldSameLocal(opcode: number, lhs: RpnSlot, rhs: RpnSlot): "zero" | "keep_lhs" | "none" {
    if (lhs.kind !== "local" || rhs.kind !== "local" || lhs.localIdx !== rhs.localIdx) return "none";
    if (opcode === OP.I32_SUB || opcode === OP.I32_XOR) return "zero";
    return opcode === OP.I32_AND || opcode === OP.I32_OR ? "keep_lhs" : "none";
  }

  private isZeroAbsorb(opcode: number, a: RpnSlot, b: RpnSlot): boolean {
    return (opcode === OP.I32_MUL || opcode === OP.I32_AND) && isPureSlot(a) && b.kind === "i32_imm" && b.value === 0;
  }

  private tryFoldI32Pair(opcode: number, lhs: RpnSlot, rhs: RpnSlot): "fold" | "keep_lhs" | "keep_rhs" | "zero" | "none" {
    if (lhs.kind === "i32_imm" && rhs.kind === "i32_imm") return foldI32Binop(opcode, lhs.value, rhs.value) !== null ? "fold" : "none";
    if (rhs.kind === "i32_imm" && isI32RightIdentity(opcode, rhs.value)) return "keep_lhs";
    if (lhs.kind === "i32_imm" && isI32LeftIdentity(opcode, lhs.value)) return "keep_rhs";
    if (this.isZeroAbsorb(opcode, lhs, rhs) || this.isZeroAbsorb(opcode, rhs, lhs)) return "zero";
    return this.tryFoldSameLocal(opcode, lhs, rhs);
  }

  emitI32BinopOrCmp(opcode: number): void {
    if (this.stack.length >= 2) {
      const rhs = this.stack[this.stack.length - 1]!;
      const lhs = this.stack[this.stack.length - 2]!;
      const action = this.tryFoldI32Pair(opcode, lhs, rhs);
      if (action === "fold") {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: foldI32Binop(opcode, (lhs as { value: number }).value, (rhs as { value: number }).value)! });
        this.stats.foldedConstants += 1;
        return;
      }
      if (action === "zero") {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: 0 });
        this.stats.foldedConstants += 1;
        return;
      }
      if (action === "keep_lhs" || action === "keep_rhs") {
        this.stack.splice(this.stack.length - (action === "keep_lhs" ? 1 : 2), 1);
        this.stats.simplifiedIdentities += 1;
        return;
      }
    }
    this.flush();
    const stencil = WASM32_STENCILS[opcode];
    if (stencil) this.builder.emitStencil(stencil);
    this.emitInsn();
    if (this.stack.length >= 2) {
      this.stack.pop();
      this.stack[this.stack.length - 1] = { kind: "materialized", valType: VALTYPE_I32 };
    }
  }

  emitApiOp(opcode: number, sourceIp: number, imm: number, valType: ValType = VALTYPE_I32): void {
    const apiSlot = runtimeApiSlot(opcode)!;
    const sig = apiSignatureForOpcode(opcode, valType);
    this.flush();
    this.flushCounter();
    this.builder.emitRuntimeApiCall(this.layout, apiSlot, sourceIp, imm, sig.hasResult, sig.argCount, valType);
    this.emitInsn();
    for (let i = 0; i < sig.popCount && this.stack.length > 0; i += 1) this.stack.pop();
    if (sig.pushType !== null) this.stack.push({ kind: "materialized", valType: sig.pushType });
  }

  emitStencilOrRawWithStack(opcode: number, rawBytes: Uint8Array, popCount: number, pushType: ValType | null): void {
    this.flush();
    const stencil = WASM32_STENCILS[opcode];
    if (stencil && stencil.patchKind === "none") this.builder.emitStencil(stencil);
    else this.builder.emitBytes(rawBytes);
    this.emitInsn();
    for (let i = 0; i < popCount && this.stack.length > 0; i += 1) this.stack.pop();
    if (pushType !== null) this.stack.push({ kind: "materialized", valType: pushType });
  }

  emitBackedgeBranch(opcode: number, target: number, sourceIp: number, isLoopTarget: boolean): void {
    this.flush();
    this.emitInsn();
    this.flushCounter();
    if (!isLoopTarget) {
      this.builder.emitPatchedU32(fixedStencil(opcode), target);
      return;
    }
    if (opcode === OP.BR) {
      this.builder.emitRuntimeApiCall(this.layout, API_SLOT_BACKEDGE, sourceIp, target, false, 0);
      this.builder.emitPatchedU32(fixedStencil(OP.BR), target);
    } else {
      // Only invoke API_SLOT_BACKEDGE when br_if condition is taken (untaken_branch_does_not_count_as_backedge).
      this.builder.emitBytes([OP.IF, 0x40]);
      this.builder.emitRuntimeApiCall(this.layout, API_SLOT_BACKEDGE, sourceIp, target, false, 0);
      this.builder.emitPatchedU32(fixedStencil(OP.BR), target + 1);
      this.builder.emitBytes([OP.END]);
    }
  }

  emitBarrierRaw(rawBytes: Uint8Array, countAsInsn: boolean): void {
    this.flush();
    if (countAsInsn) this.emitInsn();
    this.flushCounter();
    this.builder.emitBytes(rawBytes);
  }
}

function stackEffectForRaw(opcode: number): { pop: number; push: ValType | null } {
  if (opcode === OP.SELECT) return { pop: 3, push: VALTYPE_I32 };
  const eff = SIMPLE_TYPE_EFFECTS[opcode];
  return eff ? { pop: eff[0], push: eff[1] } : { pop: 0, push: null };
}

interface TraceScanResult {
  readonly body: Uint8Array;
  readonly extraLocalTypes: readonly ValType[];
  readonly apiRecords: readonly ApiRecord[];
  readonly usesMemory: boolean;
  readonly usesRuntimeApi: boolean;
  readonly usesWideGlobals: boolean;
  readonly stats: RpnStats;
}

interface CodeReaders {
  readonly readU32: (pos: number) => { value: number; next: number };
  readonly readI32: (pos: number) => { value: number; next: number };
  readonly readI64: (pos: number) => { value: bigint; next: number };
}

function makeCodeReaders(codeBytes: Uint8Array, endPc: number): CodeReaders {
  const limit = endPc + 1;
  return {
    readU32: (pos) => { const c = new ByteCursor(codeBytes, pos, limit); return { value: c.readU32(), next: c.offset }; },
    readI32: (pos) => { const c = new ByteCursor(codeBytes, pos, limit); return { value: c.readI32(), next: c.offset }; },
    readI64: (pos) => { const c = new ByteCursor(codeBytes, pos, limit); return { value: c.readI64(), next: c.offset }; },
  };
}

function emitRawLoopBranch(builder: TraceBuilder, layout: GlobalLayout, opcode: number, pc: number, target: number): void {
  if (opcode === OP.BR) {
    builder.emitRuntimeApiCall(layout, API_SLOT_BACKEDGE, pc, target, false, 0);
    builder.emitPatchedU32(fixedStencil(OP.BR), target);
    return;
  }
  builder.emitBytes([OP.IF, 0x40]);
  builder.emitRuntimeApiCall(layout, API_SLOT_BACKEDGE, pc, target, false, 0);
  builder.emitPatchedU32(fixedStencil(OP.BR), target + 1);
  builder.emitBytes([OP.END]);
}

function emitRawCounterFlush(builder: TraceBuilder, layout: GlobalLayout, pending: number): void {
  if (pending <= 0) return;
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.dynCounterIdx);
  builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, BigInt(pending));
  builder.emitStencil(WASM32_STENCILS[OP.I64_ADD]!);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.dynCounterIdx);
}

function resolveApiGlobal(
  opcode: number,
  immStart: number,
  globalTypes: readonly ValType[],
  readers: CodeReaders,
): { readonly imm: number; readonly gType: ValType } | null {
  const isGlobal = opcode === OP.GLOBAL_GET || opcode === OP.GLOBAL_SET;
  if (!isGlobal) return { imm: 0, gType: VALTYPE_I32 };
  const imm = readers.readU32(immStart).value;
  const gType = globalTypes[imm];
  return gType !== undefined ? { imm, gType } : null;
}

function scanRawTrace(
  codeBytes: Uint8Array,
  loopPc: number,
  endPc: number,
  globalTypes: readonly ValType[],
  maxInstructions: number,
  maxBodyBytes: number,
  layout: GlobalLayout,
  instrument: boolean,
): Result<TraceScanResult, CompileError> {
  const readers = makeCodeReaders(codeBytes, endPc);
  const blockKinds: number[] = [];
  const builder = new TraceBuilder(maxBodyBytes);
  let scannedOps = 0;
  let staticCount = 0;
  let pending = 0;
  const flush = (): void => { if (instrument) emitRawCounterFlush(builder, layout, pending); pending = 0; };
  const countInsn = (): void => { staticCount += 1; pending += 1; };

  for (let pc = loopPc; pc <= endPc; ) {
    const opcode = codeBytes[pc]!;
    if (!isDirectOrApiOpcode(opcode)) return err("unsupported_opcode");
    const nextPc = skipImmediate(codeBytes, pc + 1, opcode, readers.readU32, readers.readI32, readers.readI64);
    if ((scannedOps += 1) > maxInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) builder.usesMemory = true;
    const errCode = emitOneRawOp(builder, codeBytes, pc, nextPc, opcode, blockKinds, globalTypes, readers, layout, flush, countInsn);
    if (errCode !== null) return err(errCode);
    if (builder.overflowed) return err("body_too_large");
    pc = nextPc;
  }
  flush();
  if (builder.overflowed) return err("body_too_large");
  return ok({
    body: builder.bodyBytes(), extraLocalTypes: [], apiRecords: builder.apiRecords,
    usesMemory: builder.usesMemory, usesRuntimeApi: builder.usesRuntimeApi, usesWideGlobals: builder.usesWideGlobals,
    stats: { foldedConstants: 0, simplifiedIdentities: 0, eliminatedDrops: 0, eliminatedCopies: 0, spilledLocals: 0, emittedStaticInsns: staticCount },
  });
}

function emitOneRawOp(
  builder: TraceBuilder,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  opcode: number,
  blockKinds: number[],
  globalTypes: readonly ValType[],
  readers: CodeReaders,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): CompileError | null {
  if (opcode === OP.NOP) return null;
  if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
    if (opcode === OP.IF) countInsn();
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc)); blockKinds.push(opcode); return null;
  }
  if (opcode === OP.ELSE || opcode === OP.END) {
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc));
    if (opcode === OP.END) blockKinds.pop();
    return null;
  }
  if (opcode === OP.BR || opcode === OP.BR_IF) {
    const target = readers.readU32(pc + 1).value;
    if (target >= blockKinds.length) return "escaping_branch";
    countInsn(); flush();
    if (blockKinds[blockKinds.length - 1 - target] === OP.LOOP) emitRawLoopBranch(builder, layout, opcode, pc, target);
    else builder.emitBytes(codeBytes.subarray(pc, nextPc));
    return null;
  }
  countInsn();
  const apiSlot = runtimeApiSlot(opcode);
  if (apiSlot !== null) {
    flush();
    const g = resolveApiGlobal(opcode, pc + 1, globalTypes, readers);
    if (!g) return "unsupported_opcode";
    const sig = apiSignatureForOpcode(opcode, g.gType);
    builder.emitRuntimeApiCall(layout, apiSlot, pc, g.imm, sig.hasResult, sig.argCount, g.gType);
    return null;
  }
  const stencil = WASM32_STENCILS[opcode];
  if (stencil && stencil.patchKind === "none") builder.emitStencil(stencil);
  else builder.emitBytes(codeBytes.subarray(pc, nextPc));
  return null;
}

function emitOneRpnOp(
  cg: RpnCodegen,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  endPc: number,
  opcode: number,
  blockKinds: number[],
  localTypes: readonly ValType[],
  globalTypes: readonly ValType[],
  readers: CodeReaders,
): CompileError | null {
  const apiSlot = runtimeApiSlot(opcode);
  if (apiSlot !== null) {
    const g = resolveApiGlobal(opcode, pc + 1, globalTypes, readers);
    if (!g) return "unsupported_opcode";
    cg.emitApiOp(opcode, pc, g.imm, g.gType);
    return null;
  }
  if (opcode === OP.NOP) return null;
  if (opcode === OP.I32_CONST) { cg.pushSlot({ kind: "i32_imm", value: readers.readI32(pc + 1).value }); return null; }
  if (opcode === OP.I64_CONST) { cg.pushSlot({ kind: "i64_imm", value: readers.readI64(pc + 1).value }); return null; }
  if (opcode === OP.F32_CONST) { cg.pushSlot({ kind: "f32_imm", value: new ByteCursor(codeBytes, pc + 1, endPc + 1).readF32Bits() }); return null; }
  if (opcode === OP.F64_CONST) { cg.pushSlot({ kind: "f64_imm", value: new ByteCursor(codeBytes, pc + 1, endPc + 1).readF64Bits() }); return null; }
  if (opcode === OP.LOCAL_GET) {
    const idx = readers.readU32(pc + 1).value;
    cg.pushSlot({ kind: "local", localIdx: idx, valType: localTypes[idx] ?? VALTYPE_I32 });
    return null;
  }
  if (opcode === OP.LOCAL_SET || opcode === OP.LOCAL_TEE) { cg.emitLocalSet(readers.readU32(pc + 1).value, opcode === OP.LOCAL_TEE); return null; }
  return emitOneRpnControlOrOp(cg, codeBytes, pc, nextPc, opcode, blockKinds, readers);
}

function emitOneRpnControlOrOp(
  cg: RpnCodegen,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  opcode: number,
  blockKinds: number[],
  readers: CodeReaders,
): CompileError | null {
  if (opcode === OP.DROP) { if (!cg.tryDrop()) cg.emitStencilOrRawWithStack(opcode, codeBytes.subarray(pc, nextPc), 1, null); return null; }
  if (opcode === OP.I32_EQZ) { cg.emitI32Eqz(); return null; }
  if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
    cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), opcode === OP.IF); blockKinds.push(opcode); return null;
  }
  if (opcode === OP.ELSE || opcode === OP.END) {
    cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), false);
    if (opcode === OP.END) blockKinds.pop();
    return null;
  }
  if (opcode === OP.BR || opcode === OP.BR_IF) {
    const target = readers.readU32(pc + 1).value;
    if (target >= blockKinds.length) return "escaping_branch";
    cg.emitBackedgeBranch(opcode, target, pc, blockKinds[blockKinds.length - 1 - target] === OP.LOOP);
    return null;
  }
  if (isI32BinopOrCmp(opcode)) { cg.emitI32BinopOrCmp(opcode); return null; }
  const eff = stackEffectForRaw(opcode);
  cg.emitStencilOrRawWithStack(opcode, codeBytes.subarray(pc, nextPc), eff.pop, eff.push);
  return null;
}

function emitRpnTrace(
  codeBytes: Uint8Array,
  startPc: number,
  endPc: number,
  localTypes: readonly ValType[],
  globalTypes: readonly ValType[],
  maxTraceInstructions: number,
  maxBodyBytes: number,
  layout: GlobalLayout,
  instrument: boolean,
): Result<TraceScanResult, CompileError> {
  const readers = makeCodeReaders(codeBytes, endPc);
  const cg = new RpnCodegen(maxBodyBytes, localTypes, layout, instrument);
  const blockKinds: number[] = [];
  let count = 0;

  for (let pc = startPc; pc <= endPc; ) {
    const opcode = codeBytes[pc]!;
    if (!isDirectOrApiOpcode(opcode)) return err("unsupported_opcode");
    const nextPc = skipImmediate(codeBytes, pc + 1, opcode, readers.readU32, readers.readI32, readers.readI64);
    if ((count += 1) > maxTraceInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) cg.builder.usesMemory = true;
    const errCode = emitOneRpnOp(cg, codeBytes, pc, nextPc, endPc, opcode, blockKinds, localTypes, globalTypes, readers);
    if (errCode !== null) return err(errCode);
    if (cg.builder.overflowed) return err("body_too_large");
    pc = nextPc;
  }
  cg.flush();
  cg.flushCounter();
  if (cg.builder.overflowed) return err("body_too_large");
  return ok({
    body: cg.builder.bodyBytes(), extraLocalTypes: cg.extraLocalTypes, apiRecords: cg.builder.apiRecords,
    usesMemory: cg.builder.usesMemory, usesRuntimeApi: cg.builder.usesRuntimeApi, usesWideGlobals: cg.builder.usesWideGlobals,
    stats: cg.stats,
  });
}

function emitSpillEpilogue(
  code: CodeBuilder,
  spillTypes: readonly ValType[],
  spillLocalBase: number,
  spillGlobalBase: number,
): void {
  if (spillTypes.length === 0) return;
  for (let i = spillTypes.length - 1; i >= 0; i -= 1) {
    code.localSet(spillLocalBase + i);
  }
  let wordIdx = 0;
  for (let i = 0; i < spillTypes.length; i += 1) {
    const vt = spillTypes[i]!;
    if (vt === VALTYPE_I32) {
      code.localGet(spillLocalBase + i).globalSet(spillGlobalBase + wordIdx);
      wordIdx += 1;
    } else if (vt === VALTYPE_F32) {
      code.localGet(spillLocalBase + i).op(0xbc).globalSet(spillGlobalBase + wordIdx);
      wordIdx += 1;
    } else {
      code.localGet(spillLocalBase + i);
      if (vt === VALTYPE_F64) code.op(0xbd);
      code.op(OP.I32_WRAP_I64).globalSet(spillGlobalBase + wordIdx);
      code.localGet(spillLocalBase + i);
      if (vt === VALTYPE_F64) code.op(0xbd);
      code.i64Const(32n).op(OP.I64_SHR_U).op(OP.I32_WRAP_I64).globalSet(spillGlobalBase + wordIdx + 1);
      wordIdx += 2;
    }
  }
}

function buildTraceImports(
  mappedLocals: readonly MappedLocalGlobal[],
  usesMemory: boolean,
  usesRuntimeApi: boolean,
  usesWideGlobals: boolean,
  maxMemoryPages: number,
  includeInstrumentation: boolean,
  twoExits: boolean,
  spillWordCount: number,
): number[][] {
  const imp = (name: string, vt: ValType): number[] => [...encodeString("env"), ...encodeString(name), 0x03, vt, 0x01];
  const entries: number[][] = [
    [...encodeString("env"), ...encodeString("tbl"), 0x01, 0x70, 0x01, ...encodeU32Leb128(TRACE_TABLE_SIZE), ...encodeU32Leb128(TRACE_TABLE_SIZE)],
  ];
  if (usesRuntimeApi) {
    entries.push([...encodeString("env"), ...encodeString("api"), 0x01, 0x70, 0x01, ...encodeU32Leb128(RUNTIME_API_SLOTS), ...encodeU32Leb128(RUNTIME_API_SLOTS)]);
  }
  if (usesMemory) {
    entries.push([...encodeString("env"), ...encodeString("mem"), 0x02, 0x01, ...encodeU32Leb128(1), ...encodeU32Leb128(maxMemoryPages)]);
  }
  for (const ml of mappedLocals) entries.push(imp(ml.importName, ml.valType));
  entries.push(imp("next_slot", VALTYPE_I32), imp("last_slot", VALTYPE_I32));
  if (includeInstrumentation) entries.push(imp("g_dyn_insn", VALTYPE_I64), imp("g_chain_hops", VALTYPE_I32));
  if (usesRuntimeApi) entries.push(imp("api_arg0", VALTYPE_I32), imp("api_arg1", VALTYPE_I32), imp("api_res", VALTYPE_I32));
  if (usesWideGlobals) {
    entries.push(
      imp("api_arg0_i64", VALTYPE_I64), imp("api_res_i64", VALTYPE_I64),
      imp("api_arg0_f32", VALTYPE_F32), imp("api_res_f32", VALTYPE_F32),
      imp("api_arg0_f64", VALTYPE_F64), imp("api_res_f64", VALTYPE_F64),
    );
  }
  if (twoExits) entries.push(imp("last_branch", VALTYPE_I32), imp("taken_slot", VALTYPE_I32));
  for (let w = 0; w < spillWordCount; w += 1) entries.push(imp(`spill_w_${w}`, VALTYPE_I32));
  return entries;
}

function buildTraceCode(
  layout: GlobalLayout,
  localCount: number,
  extraLocalCount: number,
  traceBody: Uint8Array,
  includeInstrumentation: boolean,
  twoExits: boolean,
  lastBranchGlobalIdx: number,
  spillTypes: readonly ValType[],
  spillGlobalBase: number,
): CodeBuilder {
  const code = new CodeBuilder();
  for (let i = 0; i < localCount; i += 1) code.globalGet(i).localSet(i);
  code.raw(traceBody);
  emitSpillEpilogue(code, spillTypes, localCount + extraLocalCount, spillGlobalBase);
  for (let i = 0; i < localCount; i += 1) code.localGet(i).globalSet(i);
  if (includeInstrumentation) code.globalGet(layout.hopsIdx).i32Const(1).op(OP.I32_ADD).globalSet(layout.hopsIdx);
  if (twoExits) {
    code.if_();
    code.i32Const(1).globalSet(lastBranchGlobalIdx);
    code.i32Const(layout.slotId).globalSet(layout.lastSlotIdx);
    code.globalGet(lastBranchGlobalIdx + 1).op(0x13).raw([0x00, 0x00]);
    code.end();
    code.i32Const(0).globalSet(lastBranchGlobalIdx);
  }
  code.i32Const(layout.slotId).globalSet(layout.lastSlotIdx);
  code.globalGet(layout.nextSlotIdx).op(0x13).raw([0x00, 0x00]).op(OP.END);
  return code;
}

function emitTraceBinary(
  layout: GlobalLayout,
  mappedLocals: readonly MappedLocalGlobal[],
  extraLocalTypes: readonly ValType[],
  traceBody: Uint8Array,
  usesMemory: boolean,
  usesRuntimeApi: boolean,
  usesWideGlobals: boolean,
  maxMemoryPages: number,
  includeInstrumentation: boolean,
  twoExits = false,
  spillTypes: readonly ValType[] = [],
): Uint8Array {
  const typeSec = usesRuntimeApi
    ? encodeSection(1, [2, 0x60, 0, 0, 0x60, 1, VALTYPE_I32, 1, VALTYPE_I32])
    : encodeSection(1, [1, 0x60, 0, 0]);
  const lastBranchGlobalIdx =
    mappedLocals.length + 2 + (includeInstrumentation ? 2 : 0) + (usesRuntimeApi ? 3 : 0) + (usesWideGlobals ? 6 : 0);
  const spillGlobalBase = lastBranchGlobalIdx + (twoExits ? 2 : 0);
  const spillWordCount = spillTypes.reduce((acc, vt) => acc + valTypeWords(vt), 0);
  const importEntries = buildTraceImports(mappedLocals, usesMemory, usesRuntimeApi, usesWideGlobals, maxMemoryPages, includeInstrumentation, twoExits, spillWordCount);
  const importSec = encodeSection(2, [...encodeU32Leb128(importEntries.length), ...importEntries.flat()]);
  const funcSec = encodeSection(3, [1, 0]);
  const exportSec = encodeSection(7, [1, ...encodeString("run"), 0x00, 0]);
  const code = buildTraceCode(layout, mappedLocals.length, extraLocalTypes.length, traceBody, includeInstrumentation, twoExits, lastBranchGlobalIdx, spillTypes, spillGlobalBase);
  const allLocals = [...mappedLocals.map((m) => m.valType), ...extraLocalTypes, ...spillTypes];
  const localDecls = allLocals.map((vt) => [...encodeU32Leb128(1), vt]);
  const fnPayload = [...encodeU32Leb128(localDecls.length), ...localDecls.flat(), ...code.bytes];
  const codeSec = encodeSection(10, [1, ...encodeU32Leb128(fnPayload.length), ...fnPayload]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...importSec, ...funcSec, ...exportSec, ...codeSec]);
}

function compileModule(bytes: Uint8Array): WebAssembly.Module | null {
  try {
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);
    return new WebAssembly.Module(owned);
  } catch {
    return null;
  }
}

export interface CompileTraceOptions {
  readonly withInstrumentation?: boolean;
  readonly optimizeRpn?: boolean;
  readonly maxBodyBytes?: number;
}

interface TraceSpecMeta {
  readonly kind: "loop" | "block";
  readonly exitKind: TraceExitKind;
  readonly blockIndex: number;
  readonly funcIndex: number;
  readonly startPc: number;
  readonly endPc: number;
  readonly loopPc: number;
  readonly exitPc: number;
  readonly exitRel: number;
  readonly exitBlockIndex: number;
  readonly takenPc: number;
  readonly takenRel: number;
  readonly takenBlockIndex: number;
  readonly pendingPc: number;
  readonly pendingRel: number;
  readonly pendingBlockIndex: number;
  readonly spillTypes: readonly ValType[];
  readonly spillWordCount: number;
}

function buildTraceArtifact(
  mod: WasmModuleView,
  meta: TraceSpecMeta,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions,
): Result<CompiledTrace, CompileError> {
  const body = mod.functions[meta.funcIndex - mod.importedFuncCount];
  if (!body) return err("missing_loop_target");
  const localTypes: ValType[] = [...body.localTypes];
  const globalTypes: ValType[] = mod.globals.map((g) => g.valType);
  const mappedLocals = commonCode.mapLocals(localTypes);
  if (!mappedLocals) return err("local_pool_exhausted");
  const optimizeRpn = options.optimizeRpn ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? 1536;
  const twoExits = meta.exitKind === 3;
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const scan = (layout: GlobalLayout, inst: boolean): Result<TraceScanResult, CompileError> =>
    optimizeRpn
      ? emitRpnTrace(codeBytes, meta.startPc, meta.endPc, localTypes, globalTypes, maxTraceInstructions, maxBodyBytes, layout, inst)
      : scanRawTrace(codeBytes, meta.startPc, meta.endPc, globalTypes, maxTraceInstructions, maxBodyBytes, layout, inst);

  const plainLayout = makeGlobalLayout(slotId, localTypes.length, false);
  const plainRes = scan(plainLayout, false);
  if (!plainRes.ok) return plainRes;
  const plainBytes = emitTraceBinary(
    plainLayout, mappedLocals, plainRes.value.extraLocalTypes, plainRes.value.body,
    plainRes.value.usesMemory, plainRes.value.usesRuntimeApi, plainRes.value.usesWideGlobals,
    maxMemoryPages, false, twoExits, meta.spillTypes,
  );
  const module = compileModule(plainBytes);
  if (!module) return err("wasm_compile_failed");

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (options.withInstrumentation) {
    const instLayout = makeGlobalLayout(slotId, localTypes.length, true);
    const instRes = scan(instLayout, true);
    if (instRes.ok) {
      const instBin = emitTraceBinary(
        instLayout, mappedLocals, instRes.value.extraLocalTypes, instRes.value.body,
        instRes.value.usesMemory, instRes.value.usesRuntimeApi, instRes.value.usesWideGlobals,
        maxMemoryPages, true, twoExits, meta.spillTypes,
      );
      instrumentedModule = compileModule(instBin);
      if (instrumentedModule) instrumentedBytes = instBin.byteLength;
    }
  }
  return ok({
    kind: meta.kind, exitKind: meta.exitKind, blockIndex: meta.blockIndex,
    loopPc: meta.loopPc, endPc: meta.endPc, exitPc: meta.exitPc, exitRel: meta.exitRel, exitBlockIndex: meta.exitBlockIndex,
    takenPc: meta.takenPc, takenRel: meta.takenRel, takenBlockIndex: meta.takenBlockIndex,
    pendingPc: meta.pendingPc, pendingRel: meta.pendingRel, pendingBlockIndex: meta.pendingBlockIndex,
    funcIndex: meta.funcIndex, localTypes, mappedLocals, apiRecords: plainRes.value.apiRecords,
    usesMemory: plainRes.value.usesMemory, usesRuntimeApi: plainRes.value.usesRuntimeApi, usesWideGlobals: plainRes.value.usesWideGlobals,
    spillWordCount: meta.spillWordCount, staticInstructions: plainRes.value.stats.emittedStaticInsns,
    bodyBytes: plainRes.value.body.byteLength, codeBytes: plainBytes.byteLength, instrumentedBytes,
    rpnStats: plainRes.value.stats, module, instrumentedModule,
  });
}

export function compileLoopTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions = {},
): Result<CompiledTrace, CompileError> {
  if (block.loopEndPc === 0 || !getFuncType(mod, block.funcIndex)) return err("missing_loop_target");
  return buildTraceArtifact(mod, {
    kind: "loop", exitKind: 0, blockIndex: block.blockIndex, funcIndex: block.funcIndex,
    startPc: block.headPc, endPc: block.loopEndPc, loopPc: block.headPc,
    exitPc: block.loopEndPc + 1, exitRel: block.loopExitRel, exitBlockIndex: block.loopExitBlockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff,
    spillTypes: [], spillWordCount: 0,
  }, slotId, maxTraceInstructions, maxMemoryPages, commonCode, options);
}

export interface BasicBlockPlan {
  readonly exitKind: TraceExitKind;
  readonly bodyStartPc: number;
  readonly bodyEndPc: number;
  readonly exitPc: number;
  readonly exitRel: number;
  readonly exitBlockIndex: number;
  readonly takenPc: number;
  readonly takenRel: number;
  readonly takenBlockIndex: number;
  readonly pendingPc: number;
  readonly pendingRel: number;
  readonly pendingBlockIndex: number;
  readonly spillTypes: readonly ValType[];
  readonly spillWordCount: number;
}

function applyVarStackOp(
  opcode: number,
  imm0: number,
  localTypes: readonly ValType[],
  globalTypes: readonly ValType[],
  typeStack: ValType[],
): boolean | null {
  if (opcode === OP.LOCAL_GET || opcode === OP.GLOBAL_GET) {
    const vt = opcode === OP.LOCAL_GET ? localTypes[imm0] : globalTypes[imm0];
    if (vt === undefined) return false;
    typeStack.push(vt);
    return true;
  }
  if (opcode === OP.LOCAL_SET || opcode === OP.GLOBAL_SET) {
    const vt = opcode === OP.LOCAL_SET ? localTypes[imm0] : globalTypes[imm0];
    if (vt === undefined || typeStack.length < 1) return false;
    typeStack.pop();
    return true;
  }
  if (opcode === OP.LOCAL_TEE) return localTypes[imm0] !== undefined && typeStack.length >= 1;
  return null;
}

function applyOpToTypeStack(
  opcode: number,
  imm0: number,
  localTypes: readonly ValType[],
  globalTypes: readonly ValType[],
  typeStack: ValType[],
): boolean {
  if (opcode === OP.NOP) return true;
  const varRes = applyVarStackOp(opcode, imm0, localTypes, globalTypes, typeStack);
  if (varRes !== null) return varRes;
  if (opcode === OP.DROP) return typeStack.pop() !== undefined;
  if (opcode === OP.SELECT) {
    if (typeStack.length < 3) return false;
    typeStack.pop(); typeStack.pop(); return true;
  }
  const eff = opSimpleTypeEffect(opcode, imm0);
  if (!eff || typeStack.length < eff.pop) return false;
  for (let i = 0; i < eff.pop; i += 1) typeStack.pop();
  if (eff.push !== null) typeStack.push(eff.push);
  return true;
}

const SIMPLE_TYPE_EFFECTS: Readonly<Record<number, readonly [number, ValType | null]>> = (() => {
  const m: Record<number, readonly [number, ValType | null]> = {
    [OP.I32_CONST]: [0, VALTYPE_I32],
    [OP.F32_CONST]: [0, VALTYPE_F32],
    [OP.I64_CONST]: [0, VALTYPE_I64],
    [OP.F64_CONST]: [0, VALTYPE_F64],
    [OP.MEMORY_SIZE]: [0, VALTYPE_I32],
    [OP.MEMORY_GROW]: [1, VALTYPE_I32],
    [OP.I32_EQZ]: [1, VALTYPE_I32],
    [OP.I64_EQZ]: [1, VALTYPE_I32],
    [OP.I32_CLZ]: [1, VALTYPE_I32],
    [OP.I32_CTZ]: [1, VALTYPE_I32],
    [OP.I32_POPCNT]: [1, VALTYPE_I32],
    [OP.I32_WRAP_I64]: [1, VALTYPE_I32],
    [OP.F32_DEMOTE_F64]: [1, VALTYPE_F32],
    [OP.I64_EXTEND_I32_S]: [1, VALTYPE_I64],
    [OP.I64_EXTEND_I32_U]: [1, VALTYPE_I64],
    [OP.F64_PROMOTE_F32]: [1, VALTYPE_F64],
    [OP.F32_CONVERT_I32_S]: [1, VALTYPE_F32],
    [OP.F32_CONVERT_I32_U]: [1, VALTYPE_F32],
    [OP.F64_CONVERT_I32_S]: [1, VALTYPE_F64],
    [OP.F64_CONVERT_I32_U]: [1, VALTYPE_F64],
    [OP.I32_LOAD]: [1, VALTYPE_I32],
    [OP.I64_LOAD]: [1, VALTYPE_I64],
    [OP.F32_LOAD]: [1, VALTYPE_F32],
    [OP.F64_LOAD]: [1, VALTYPE_F64],
  };
  for (let op = OP.I32_LOAD8_S; op <= OP.I32_LOAD16_U; op += 1) m[op] = [1, VALTYPE_I32];
  for (let op = OP.I64_LOAD8_S; op <= OP.I64_LOAD32_U; op += 1) m[op] = [1, VALTYPE_I64];
  for (let op = OP.I32_STORE; op <= OP.I64_STORE32; op += 1) m[op] = [2, null];
  for (let op = OP.I32_EQ; op <= OP.F64_GE; op += 1) m[op] = [2, VALTYPE_I32];
  for (let op = OP.I32_ADD; op <= OP.I32_ROTR; op += 1) m[op] = [2, VALTYPE_I32];
  for (let op = OP.I64_ADD; op <= OP.I64_SHR_U; op += 1) m[op] = [2, VALTYPE_I64];
  for (let op = OP.F32_ADD; op <= OP.F32_DIV; op += 1) m[op] = [2, VALTYPE_F32];
  for (let op = OP.F64_ADD; op <= OP.F64_DIV; op += 1) m[op] = [2, VALTYPE_F64];
  return m;
})();

function opSimpleTypeEffect(opcode: number, imm0: number): { readonly pop: number; readonly push: ValType | null } | null {
  if (opcode === OP.PREFIX_FC) {
    if (imm0 === 10 || imm0 === 11) return { pop: 3, push: null };
    if (imm0 >= 0 && imm0 <= 3) return { pop: 1, push: VALTYPE_I32 };
    if (imm0 >= 4 && imm0 <= 7) return { pop: 1, push: VALTYPE_I64 };
    return null;
  }
  const entry = SIMPLE_TYPE_EFFECTS[opcode];
  return entry ? { pop: entry[0], push: entry[1] } : null;
}

function isTerminalCpsOpcode(opcode: number): boolean {
  return opcode === OP.CALL || opcode === OP.CALL_INDIRECT || opcode === OP.RETURN || opcode === OP.BR_TABLE;
}

function isStraightLineDisallowed(opcode: number): boolean {
  return (
    !isDirectOrApiOpcode(opcode) ||
    opcode === OP.BLOCK ||
    opcode === OP.LOOP ||
    opcode === OP.IF ||
    opcode === OP.ELSE ||
    opcode === OP.END ||
    opcode === OP.BR ||
    opcode === OP.BR_IF
  );
}

const NO_SPILL = { spillTypes: [] as readonly ValType[], spillWordCount: 0 };

function makeStraightExit(bodyStartPc: number, bodyEndPc: number, exitPc: number, exitRel: number, exitBlockIndex: number): BasicBlockPlan {
  return {
    exitKind: 0, bodyStartPc, bodyEndPc, exitPc, exitRel, exitBlockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
  };
}

function tryBranchOrIfExit(
  mod: WasmModuleView,
  block: BasicBlock,
  op: WasmModuleView["functions"][number]["ops"][number],
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan | null {
  if (op.opcode === OP.IF && op.branchEdge && stackWords === 1) {
    const thenBlock = mod.blocks[op.targetBlockIndex];
    if (!thenBlock || !mod.blocks[op.branchEdge.targetBlockIndex]) return null;
    return {
      exitKind: 3, bodyStartPc, bodyEndPc,
      exitPc: op.branchEdge.targetPc, exitRel: op.branchEdge.targetRel, exitBlockIndex: op.branchEdge.targetBlockIndex,
      takenPc: thenBlock.headPc, takenRel: thenBlock.entryRel, takenBlockIndex: op.targetBlockIndex,
      pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
    };
  }
  if (
    op.opcode === OP.BR_IF && op.branchEdge && !op.branchEdge.isLoop && !op.branchEdge.isFuncReturn &&
    op.branchEdge.resultWords === 0 && op.branchEdge.stackBaseWords === block.entryStackWords && stackWords === 1
  ) {
    const fallBlock = mod.blocks[block.nextBlockIndex];
    if (!fallBlock || !mod.blocks[op.branchEdge.targetBlockIndex]) return null;
    return {
      exitKind: 3, bodyStartPc, bodyEndPc,
      exitPc: fallBlock.headPc, exitRel: fallBlock.entryRel, exitBlockIndex: block.nextBlockIndex,
      takenPc: op.branchEdge.targetPc, takenRel: op.branchEdge.targetRel, takenBlockIndex: op.branchEdge.targetBlockIndex,
      pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
    };
  }
  return null;
}

function tryClosingExit(
  mod: WasmModuleView,
  op: WasmModuleView["functions"][number]["ops"][number],
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan | null {
  if (stackWords !== 0) return null;
  if (op.opcode === OP.ELSE && op.elseEdge && op.elseEdge.targetBlockIndex !== 0xffff && mod.blocks[op.elseEdge.targetBlockIndex]) {
    return makeStraightExit(bodyStartPc, bodyEndPc, op.elseEdge.targetPc, op.elseEdge.targetRel, op.elseEdge.targetBlockIndex);
  }
  if (op.opcode === OP.END && op.targetBlockIndex !== 0xffff) {
    const nextBlock = mod.blocks[op.targetBlockIndex];
    if (nextBlock) return makeStraightExit(bodyStartPc, bodyEndPc, nextBlock.headPc, nextBlock.entryRel, op.targetBlockIndex);
  }
  return null;
}

function tryPlanTerminator(
  mod: WasmModuleView,
  block: BasicBlock,
  op: WasmModuleView["functions"][number]["ops"][number],
  rel: number,
  typeStack: readonly ValType[],
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan | null {
  const brPlan = tryBranchOrIfExit(mod, block, op, stackWords, bodyStartPc, bodyEndPc);
  if (brPlan) return brPlan;
  if (isTerminalCpsOpcode(op.opcode) && stackWords <= MAX_SPILL_WORDS) {
    return {
      exitKind: 2, bodyStartPc, bodyEndPc, exitPc: op.pc, exitRel: rel, exitBlockIndex: block.blockIndex,
      takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
      pendingPc: op.pc, pendingRel: rel, pendingBlockIndex: block.blockIndex,
      spillTypes: typeStack, spillWordCount: stackWords,
    };
  }
  return tryClosingExit(mod, op, stackWords, bodyStartPc, bodyEndPc);
}

/**
 * Analyze whether a non-loop BasicBlock is eligible for JIT compilation:
 * - Supports `entryStackWords >= 0` whenever the block preserves its entry prefix (`relative stack >= 0`).
 * - Supports terminal `call`/`call_indirect`/`return`/`br_table` CPS handoffs (`exitKind = 2`),
 *   spilling newly produced operand stack values (`<= MAX_SPILL_WORDS`) via exact-bit `i32` globals.
 * - Supports 2-exit `if`/`br_if` (`exitKind = 3`, `result_words == 0`).
 */
function finalizeStraightBlockPlan(
  mod: WasmModuleView,
  block: BasicBlock,
  emittedCount: number,
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan | null {
  if (emittedCount === 0 || stackWords !== 0 || block.nextBlockIndex === 0xffff) return null;
  const nextBlock = mod.blocks[block.nextBlockIndex];
  return nextBlock ? makeStraightExit(bodyStartPc, bodyEndPc, nextBlock.headPc, nextBlock.entryRel, block.nextBlockIndex) : null;
}

export function planBasicBlockTrace(mod: WasmModuleView, block: BasicBlock): BasicBlockPlan | null {
  if (block.loopEndPc !== 0 || block.endPc <= block.headPc) return null;
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  if (!body) return null;
  const globalTypes = mod.globals.map((g) => g.valType);
  const typeStack: ValType[] = [];
  let stackWords = 0;
  let emittedCount = 0;
  let bodyStartPc = block.headPc;
  let bodyEndPc = block.headPc;

  for (let rel = block.entryRel; rel < body.ops.length; rel += 1) {
    const op = body.ops[rel]!;
    if (op.pc >= block.endPc) break;
    if (emittedCount === 0 && op.opcode === OP.BLOCK) {
      bodyStartPc = op.pc + op.width;
      bodyEndPc = bodyStartPc;
      continue;
    }
    const exitPlan = emittedCount > 0 ? tryPlanTerminator(mod, block, op, rel, typeStack, stackWords, bodyStartPc, bodyEndPc) : null;
    if (exitPlan) return exitPlan;
    if (isStraightLineDisallowed(op.opcode) || !applyOpToTypeStack(op.opcode, op.imm0, body.localTypes, globalTypes, typeStack)) return null;
    stackWords = typeStack.reduce((acc, vt) => acc + valTypeWords(vt), 0);
    emittedCount += 1;
    bodyEndPc = op.pc + op.width - 1;
  }
  return finalizeStraightBlockPlan(mod, block, emittedCount, stackWords, bodyStartPc, bodyEndPc);
}

export function compileBasicBlockTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions = {},
): Result<CompiledTrace, CompileError> {
  const plan = planBasicBlockTrace(mod, block);
  if (!plan) return err("unsupported_opcode");
  return buildTraceArtifact(mod, {
    kind: "block", exitKind: plan.exitKind, blockIndex: block.blockIndex, funcIndex: block.funcIndex,
    startPc: plan.bodyStartPc, endPc: plan.bodyEndPc, loopPc: block.headPc,
    exitPc: plan.exitPc, exitRel: plan.exitRel, exitBlockIndex: plan.exitBlockIndex,
    takenPc: plan.takenPc, takenRel: plan.takenRel, takenBlockIndex: plan.takenBlockIndex,
    pendingPc: plan.pendingPc, pendingRel: plan.pendingRel, pendingBlockIndex: plan.pendingBlockIndex,
    spillTypes: plan.spillTypes, spillWordCount: plan.spillWordCount,
  }, slotId, maxTraceInstructions, maxMemoryPages, commonCode, options);
}

export function instantiateCommonBoundTrace(
  trace: CompiledTrace,
  slotId: number,
  guestMemory: WebAssembly.Memory,
  commonCode: CommonCodeRegion,
  useInstrumented: boolean,
): Function | null {
  const mod = useInstrumented && trace.instrumentedModule !== null ? trace.instrumentedModule : trace.module;
  const envImports: Record<string, WebAssembly.Memory | WebAssembly.Global | Function | WebAssembly.Table | number | bigint> = {
    tbl: commonCode.traceTable,
    next_slot: commonCode.getChainTargetGlobal(slotId),
    last_slot: commonCode.lastSlotGlobal,
  };
  if (trace.usesRuntimeApi) {
    envImports.api = commonCode.runtimeApiTable;
    envImports.api_arg0 = commonCode.apiArg0I32;
    envImports.api_arg1 = commonCode.apiArg1I32;
    envImports.api_res = commonCode.apiResI32;
  }
  if (trace.usesWideGlobals) {
    envImports.api_arg0_i64 = commonCode.apiArg0I64;
    envImports.api_res_i64 = commonCode.apiResI64;
    envImports.api_arg0_f32 = commonCode.apiArg0F32;
    envImports.api_res_f32 = commonCode.apiResF32;
    envImports.api_arg0_f64 = commonCode.apiArg0F64;
    envImports.api_res_f64 = commonCode.apiResF64;
  }
  if (trace.usesMemory) envImports.mem = guestMemory;
  for (const ml of trace.mappedLocals) envImports[ml.importName] = ml.global;
  if (useInstrumented && trace.instrumentedModule !== null) {
    envImports.g_dyn_insn = commonCode.dynCounterGlobal;
    envImports.g_chain_hops = commonCode.chainHopsGlobal;
  }
  if (trace.exitKind === 3) {
    envImports.last_branch = commonCode.lastBranchGlobal;
    envImports.taken_slot = commonCode.getAltChainTargetGlobal(slotId);
  }
  for (let w = 0; w < trace.spillWordCount; w += 1) {
    envImports[`spill_w_${w}`] = commonCode.getSpillGlobal(w);
  }
  const instance = new WebAssembly.Instance(mod, { env: envImports });
  const runFn = instance.exports.run;
  return typeof runFn === "function" ? runFn : null;
}
