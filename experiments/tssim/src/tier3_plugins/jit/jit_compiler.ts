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

  emitPatchedF32(stencil: StencilView, value: number): boolean {
    const tmp = new ArrayBuffer(4);
    new DataView(tmp).setFloat32(0, value, true);
    return this.emitStencil(stencil) && this.emitBytes(new Uint8Array(tmp));
  }

  emitPatchedF64(stencil: StencilView, value: number): boolean {
    const tmp = new ArrayBuffer(8);
    new DataView(tmp).setFloat64(0, value, true);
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

function isDirectOrApiOpcode(opcode: number): boolean {
  if (
    opcode === OP.UNREACHABLE ||
    opcode === OP.NOP ||
    opcode === OP.BLOCK ||
    opcode === OP.LOOP ||
    opcode === OP.IF ||
    opcode === OP.ELSE ||
    opcode === OP.END ||
    opcode === OP.BR ||
    opcode === OP.BR_IF ||
    opcode === OP.DROP ||
    opcode === OP.SELECT ||
    opcode === OP.LOCAL_GET ||
    opcode === OP.LOCAL_SET ||
    opcode === OP.LOCAL_TEE ||
    opcode === OP.GLOBAL_GET ||
    opcode === OP.GLOBAL_SET ||
    opcode === OP.MEMORY_SIZE ||
    opcode === OP.MEMORY_GROW ||
    opcode === OP.PREFIX_FC
  ) {
    return true;
  }
  return opcode >= OP.I32_LOAD && opcode <= OP.F64_PROMOTE_F32;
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

function foldI32Binop(opcode: number, a: number, b: number): number | null {
  switch (opcode) {
    case OP.I32_ADD: return (a + b) | 0;
    case OP.I32_SUB: return (a - b) | 0;
    case OP.I32_MUL: return Math.imul(a, b);
    case OP.I32_AND: return a & b;
    case OP.I32_OR: return a | b;
    case OP.I32_XOR: return a ^ b;
    case OP.I32_SHL: return a << (b & 31);
    case OP.I32_SHR_S: return a >> (b & 31);
    case OP.I32_SHR_U: return (a >>> (b & 31)) | 0;
    case OP.I32_ROTL: { const s = b & 31; return (((a >>> 0) << s) | ((a >>> 0) >>> ((32 - s) & 31))) | 0; }
    case OP.I32_ROTR: { const s = b & 31; return (((a >>> 0) >>> s) | ((a >>> 0) << ((32 - s) & 31))) | 0; }
    case OP.I32_EQ: return a === b ? 1 : 0;
    case OP.I32_NE: return a !== b ? 1 : 0;
    case OP.I32_LT_S: return a < b ? 1 : 0;
    case OP.I32_LT_U: return (a >>> 0) < (b >>> 0) ? 1 : 0;
    case OP.I32_GT_S: return a > b ? 1 : 0;
    case OP.I32_GT_U: return (a >>> 0) > (b >>> 0) ? 1 : 0;
    case OP.I32_LE_S: return a <= b ? 1 : 0;
    case OP.I32_LE_U: return (a >>> 0) <= (b >>> 0) ? 1 : 0;
    case OP.I32_GE_S: return a >= b ? 1 : 0;
    case OP.I32_GE_U: return (a >>> 0) >= (b >>> 0) ? 1 : 0;
    default: return null;
  }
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
  | { readonly kind: "f32_imm"; readonly value: number }
  | { readonly kind: "f64_imm"; readonly value: number }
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
      case "f32_imm": this.builder.emitPatchedF32(WASM32_STENCILS[OP.F32_CONST]!, slot.value); this.emitInsn(); break;
      case "f64_imm": this.builder.emitPatchedF64(WASM32_STENCILS[OP.F64_CONST]!, slot.value); this.emitInsn(); break;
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

  emitI32BinopOrCmp(opcode: number): void {
    if (this.stack.length >= 2) {
      const rhs = this.stack[this.stack.length - 1]!;
      const lhs = this.stack[this.stack.length - 2]!;
      if (lhs.kind === "i32_imm" && rhs.kind === "i32_imm") {
        const folded = foldI32Binop(opcode, lhs.value, rhs.value);
        if (folded !== null) {
          this.stack.pop();
          this.stack.pop();
          this.stack.push({ kind: "i32_imm", value: folded });
          this.stats.foldedConstants += 1;
          return;
        }
      }
      if (rhs.kind === "i32_imm" && isI32RightIdentity(opcode, rhs.value)) {
        this.stack.pop();
        this.stats.simplifiedIdentities += 1;
        return;
      }
      if (lhs.kind === "i32_imm" && isI32LeftIdentity(opcode, lhs.value)) {
        this.stack.splice(this.stack.length - 2, 1);
        this.stats.simplifiedIdentities += 1;
        return;
      }
      if (rhs.kind === "i32_imm" && rhs.value === 0 && isPureSlot(lhs) && (opcode === OP.I32_MUL || opcode === OP.I32_AND)) {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: 0 });
        this.stats.foldedConstants += 1;
        return;
      }
      if (lhs.kind === "i32_imm" && lhs.value === 0 && isPureSlot(rhs) && (opcode === OP.I32_MUL || opcode === OP.I32_AND)) {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: 0 });
        this.stats.foldedConstants += 1;
        return;
      }
      if (lhs.kind === "local" && rhs.kind === "local" && lhs.localIdx === rhs.localIdx) {
        if (opcode === OP.I32_SUB || opcode === OP.I32_XOR) {
          this.stack.pop();
          this.stack.pop();
          this.stack.push({ kind: "i32_imm", value: 0 });
          this.stats.foldedConstants += 1;
          return;
        }
        if (opcode === OP.I32_AND || opcode === OP.I32_OR) {
          this.stack.pop();
          this.stats.simplifiedIdentities += 1;
          return;
        }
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
  if (opcode >= OP.I32_LOAD && opcode <= OP.I32_LOAD16_U) return { pop: 1, push: VALTYPE_I32 };
  if (opcode >= OP.I64_LOAD && opcode <= OP.I64_LOAD32_U) return { pop: 1, push: VALTYPE_I64 };
  if (opcode === OP.F32_LOAD) return { pop: 1, push: VALTYPE_F32 };
  if (opcode === OP.F64_LOAD) return { pop: 1, push: VALTYPE_F64 };
  if (opcode >= OP.I32_STORE && opcode <= OP.I64_STORE32) return { pop: 2, push: null };
  if (opcode === OP.SELECT) return { pop: 3, push: VALTYPE_I32 };
  if (opcode === OP.MEMORY_SIZE) return { pop: 0, push: VALTYPE_I32 };
  if (opcode >= OP.I64_EQZ && opcode <= OP.F64_GE) return { pop: opcode === OP.I64_EQZ ? 1 : 2, push: VALTYPE_I32 };
  if (opcode === OP.I32_CLZ || opcode === OP.I32_CTZ) return { pop: 1, push: VALTYPE_I32 };
  if (opcode >= OP.I64_ADD && opcode <= OP.I64_SHR_U) return { pop: 2, push: VALTYPE_I64 };
  if (opcode >= OP.F32_ADD && opcode <= OP.F32_DIV) return { pop: 2, push: VALTYPE_F32 };
  if (opcode >= OP.F64_ADD && opcode <= OP.F64_DIV) return { pop: 2, push: VALTYPE_F64 };
  if (opcode === OP.I32_WRAP_I64) return { pop: 1, push: VALTYPE_I32 };
  if (opcode === OP.I64_EXTEND_I32_S || opcode === OP.I64_EXTEND_I32_U) return { pop: 1, push: VALTYPE_I64 };
  if (opcode === OP.F32_CONVERT_I32_S || opcode === OP.F32_CONVERT_I32_U || opcode === OP.F32_DEMOTE_F64) return { pop: 1, push: VALTYPE_F32 };
  if (opcode === OP.F64_CONVERT_I32_S || opcode === OP.F64_CONVERT_I32_U || opcode === OP.F64_PROMOTE_F32) return { pop: 1, push: VALTYPE_F64 };
  return { pop: 0, push: null };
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
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI64(), next: c.offset };
  };

  let scannedOps = 0;
  let staticCount = 0;
  const blockKinds: number[] = [];
  let pending = 0;
  const builder = new TraceBuilder(maxBodyBytes);
  const flushCounter = (): void => {
    if (instrument && pending > 0) {
      builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.dynCounterIdx);
      builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, BigInt(pending));
      builder.emitStencil(WASM32_STENCILS[OP.I64_ADD]!);
      builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.dynCounterIdx);
      pending = 0;
    }
  };

  let pc = loopPc;
  while (pc <= endPc) {
    const opcode = codeBytes[pc]!;
    if (!isDirectOrApiOpcode(opcode)) return err("unsupported_opcode");
    const immStart = pc + 1;
    const nextPc = skipImmediate(codeBytes, immStart, opcode, readU32At, readI32At, readI64At);
    scannedOps += 1;
    if (scannedOps > maxInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) builder.usesMemory = true;
    if (opcode === OP.NOP) { pc = nextPc; continue; }

    if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
      if (opcode === OP.IF) { staticCount += 1; pending += 1; }
      flushCounter();
      builder.emitBytes(codeBytes.subarray(pc, nextPc));
      blockKinds.push(opcode);
    } else if (opcode === OP.ELSE) {
      flushCounter();
      builder.emitBytes(codeBytes.subarray(pc, nextPc));
    } else if (opcode === OP.END) {
      flushCounter();
      builder.emitBytes(codeBytes.subarray(pc, nextPc));
      blockKinds.pop();
    } else if (opcode === OP.BR || opcode === OP.BR_IF) {
      const target = readU32At(immStart).value;
      if (target >= blockKinds.length) return err("escaping_branch");
      staticCount += 1;
      pending += 1;
      flushCounter();
      const targetKind = blockKinds[blockKinds.length - 1 - target];
      if (targetKind === OP.LOOP) {
        if (opcode === OP.BR) {
          builder.emitRuntimeApiCall(layout, API_SLOT_BACKEDGE, pc, target, false, 0);
          builder.emitPatchedU32(fixedStencil(OP.BR), target);
        } else {
          builder.emitBytes([OP.IF, 0x40]);
          builder.emitRuntimeApiCall(layout, API_SLOT_BACKEDGE, pc, target, false, 0);
          builder.emitPatchedU32(fixedStencil(OP.BR), target + 1);
          builder.emitBytes([OP.END]);
        }
      } else {
        builder.emitBytes(codeBytes.subarray(pc, nextPc));
      }
    } else {
      const apiSlot = runtimeApiSlot(opcode);
      staticCount += 1;
      pending += 1;
      if (apiSlot !== null) {
        flushCounter();
        const isGlobal = opcode === OP.GLOBAL_GET || opcode === OP.GLOBAL_SET;
        const imm = isGlobal ? readU32At(immStart).value : 0;
        const gType = isGlobal ? (globalTypes[imm] ?? VALTYPE_I32) : VALTYPE_I32;
        if (isGlobal && globalTypes[imm] === undefined) return err("unsupported_opcode");
        const sig = apiSignatureForOpcode(opcode, gType);
        builder.emitRuntimeApiCall(layout, apiSlot, pc, imm, sig.hasResult, sig.argCount, gType);
      } else {
        const stencil = WASM32_STENCILS[opcode];
        if (stencil && stencil.patchKind === "none") builder.emitStencil(stencil);
        else builder.emitBytes(codeBytes.subarray(pc, nextPc));
      }
    }
    if (builder.overflowed) return err("body_too_large");
    pc = nextPc;
  }
  flushCounter();
  if (builder.overflowed) return err("body_too_large");
  return ok({
    body: builder.bodyBytes(),
    extraLocalTypes: [],
    apiRecords: builder.apiRecords,
    usesMemory: builder.usesMemory,
    usesRuntimeApi: builder.usesRuntimeApi,
    usesWideGlobals: builder.usesWideGlobals,
    stats: { foldedConstants: 0, simplifiedIdentities: 0, eliminatedDrops: 0, eliminatedCopies: 0, spilledLocals: 0, emittedStaticInsns: staticCount },
  });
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
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI64(), next: c.offset };
  };

  const cg = new RpnCodegen(maxBodyBytes, localTypes, layout, instrument);
  const blockKinds: number[] = [];
  let count = 0;
  let pc = startPc;

  while (pc <= endPc) {
    const opcode = codeBytes[pc]!;
    if (!isDirectOrApiOpcode(opcode)) return err("unsupported_opcode");
    const immStart = pc + 1;
    const nextPc = skipImmediate(codeBytes, immStart, opcode, readU32At, readI32At, readI64At);
    count += 1;
    if (count > maxTraceInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) cg.builder.usesMemory = true;

    const apiSlot = runtimeApiSlot(opcode);
    if (apiSlot !== null) {
      const isGlobal = opcode === OP.GLOBAL_GET || opcode === OP.GLOBAL_SET;
      const imm = isGlobal ? readU32At(immStart).value : 0;
      const gType = isGlobal ? (globalTypes[imm] ?? VALTYPE_I32) : VALTYPE_I32;
      if (isGlobal && globalTypes[imm] === undefined) return err("unsupported_opcode");
      cg.emitApiOp(opcode, pc, imm, gType);
      if (cg.builder.overflowed) return err("body_too_large");
      pc = nextPc;
      continue;
    }

    switch (opcode) {
      case OP.NOP: break;
      case OP.I32_CONST: cg.pushSlot({ kind: "i32_imm", value: readI32At(immStart).value }); break;
      case OP.I64_CONST: cg.pushSlot({ kind: "i64_imm", value: readI64At(immStart).value }); break;
      case OP.F32_CONST: cg.pushSlot({ kind: "f32_imm", value: new ByteCursor(codeBytes, immStart, endPc + 1).readF32() }); break;
      case OP.F64_CONST: cg.pushSlot({ kind: "f64_imm", value: new ByteCursor(codeBytes, immStart, endPc + 1).readF64() }); break;
      case OP.LOCAL_GET: {
        const idx = readU32At(immStart).value;
        cg.pushSlot({ kind: "local", localIdx: idx, valType: localTypes[idx] ?? VALTYPE_I32 });
        break;
      }
      case OP.LOCAL_SET: cg.emitLocalSet(readU32At(immStart).value, false); break;
      case OP.LOCAL_TEE: cg.emitLocalSet(readU32At(immStart).value, true); break;
      case OP.DROP:
        if (!cg.tryDrop()) cg.emitStencilOrRawWithStack(opcode, codeBytes.subarray(pc, nextPc), 1, null);
        break;
      case OP.I32_EQZ: cg.emitI32Eqz(); break;
      case OP.BLOCK:
      case OP.LOOP:
      case OP.IF:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), opcode === OP.IF);
        blockKinds.push(opcode);
        break;
      case OP.ELSE:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), false);
        break;
      case OP.END:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), false);
        blockKinds.pop();
        break;
      case OP.BR:
      case OP.BR_IF: {
        const target = readU32At(immStart).value;
        if (target >= blockKinds.length) return err("escaping_branch");
        cg.emitBackedgeBranch(opcode, target, pc, blockKinds[blockKinds.length - 1 - target] === OP.LOOP);
        break;
      }
      default:
        if (isI32BinopOrCmp(opcode)) {
          cg.emitI32BinopOrCmp(opcode);
        } else {
          const eff = stackEffectForRaw(opcode);
          cg.emitStencilOrRawWithStack(opcode, codeBytes.subarray(pc, nextPc), eff.pop, eff.push);
        }
        break;
    }
    if (cg.builder.overflowed) return err("body_too_large");
    pc = nextPc;
  }

  cg.flush();
  cg.flushCounter();
  if (cg.builder.overflowed) return err("body_too_large");
  return ok({
    body: cg.builder.bodyBytes(),
    extraLocalTypes: cg.extraLocalTypes,
    apiRecords: cg.builder.apiRecords,
    usesMemory: cg.builder.usesMemory,
    usesRuntimeApi: cg.builder.usesRuntimeApi,
    usesWideGlobals: cg.builder.usesWideGlobals,
    stats: cg.stats,
  });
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
): Uint8Array {
  const typeSec = usesRuntimeApi
    ? encodeSection(1, [2, 0x60, 0, 0, 0x60, 1, VALTYPE_I32, 1, VALTYPE_I32])
    : encodeSection(1, [1, 0x60, 0, 0]);
  const importEntries: number[][] = [];
  importEntries.push([
    ...encodeString("env"), ...encodeString("tbl"), 0x01, 0x70, 0x01,
    ...encodeU32Leb128(TRACE_TABLE_SIZE), ...encodeU32Leb128(TRACE_TABLE_SIZE),
  ]);
  if (usesRuntimeApi) {
    importEntries.push([
      ...encodeString("env"), ...encodeString("api"), 0x01, 0x70, 0x01,
      ...encodeU32Leb128(RUNTIME_API_SLOTS), ...encodeU32Leb128(RUNTIME_API_SLOTS),
    ]);
  }
  if (usesMemory) {
    importEntries.push([
      ...encodeString("env"), ...encodeString("mem"), 0x02, 0x01,
      ...encodeU32Leb128(1), ...encodeU32Leb128(maxMemoryPages),
    ]);
  }
  for (const ml of mappedLocals) {
    importEntries.push([...encodeString("env"), ...encodeString(ml.importName), 0x03, ml.valType, 0x01]);
  }
  importEntries.push([...encodeString("env"), ...encodeString("next_slot"), 0x03, VALTYPE_I32, 0x01]);
  importEntries.push([...encodeString("env"), ...encodeString("last_slot"), 0x03, VALTYPE_I32, 0x01]);
  if (includeInstrumentation) {
    importEntries.push([...encodeString("env"), ...encodeString("g_dyn_insn"), 0x03, VALTYPE_I64, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("g_chain_hops"), 0x03, VALTYPE_I32, 0x01]);
  }
  if (usesRuntimeApi) {
    importEntries.push([...encodeString("env"), ...encodeString("api_arg0"), 0x03, VALTYPE_I32, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_arg1"), 0x03, VALTYPE_I32, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_res"), 0x03, VALTYPE_I32, 0x01]);
  }
  if (usesWideGlobals) {
    importEntries.push([...encodeString("env"), ...encodeString("api_arg0_i64"), 0x03, VALTYPE_I64, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_res_i64"), 0x03, VALTYPE_I64, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_arg0_f32"), 0x03, VALTYPE_F32, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_res_f32"), 0x03, VALTYPE_F32, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_arg0_f64"), 0x03, VALTYPE_F64, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("api_res_f64"), 0x03, VALTYPE_F64, 0x01]);
  }
  const lastBranchGlobalIdx =
    mappedLocals.length + 2 + (includeInstrumentation ? 2 : 0) + (usesRuntimeApi ? 3 : 0) + (usesWideGlobals ? 6 : 0);
  const takenSlotGlobalIdx = lastBranchGlobalIdx + 1;
  if (twoExits) {
    importEntries.push([...encodeString("env"), ...encodeString("last_branch"), 0x03, VALTYPE_I32, 0x01]);
    importEntries.push([...encodeString("env"), ...encodeString("taken_slot"), 0x03, VALTYPE_I32, 0x01]);
  }

  const importSec = encodeSection(2, [...encodeU32Leb128(importEntries.length), ...importEntries.flat()]);
  const funcSec = encodeSection(3, [1, 0]);
  const exportSec = encodeSection(7, [1, ...encodeString("run"), 0x00, 0]);

  const code = new CodeBuilder();
  for (let i = 0; i < mappedLocals.length; i += 1) code.globalGet(i).localSet(i);
  code.raw(traceBody);
  for (let i = 0; i < mappedLocals.length; i += 1) code.localGet(i).globalSet(i);
  if (includeInstrumentation) {
    code.globalGet(layout.hopsIdx).i32Const(1).op(OP.I32_ADD).globalSet(layout.hopsIdx);
  }
  if (twoExits) {
    code.if_();
    code.i32Const(1).globalSet(lastBranchGlobalIdx);
    code.i32Const(layout.slotId).globalSet(layout.lastSlotIdx);
    code.globalGet(takenSlotGlobalIdx).op(0x13).raw([0x00, 0x00]);
    code.end();
    code.i32Const(0).globalSet(lastBranchGlobalIdx);
  }
  code.i32Const(layout.slotId).globalSet(layout.lastSlotIdx);
  code.globalGet(layout.nextSlotIdx);
  code.op(0x13).raw([0x00, 0x00]); // return_call_indirect type=0 table=0
  code.op(OP.END);

  const allLocals = [...mappedLocals.map((m) => m.valType), ...extraLocalTypes];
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

export function compileLoopTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions = {},
): Result<CompiledTrace, CompileError> {
  const withInstrumentation = options.withInstrumentation ?? false;
  const optimizeRpn = options.optimizeRpn ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? 1536;

  if (block.loopEndPc === 0) return err("missing_loop_target");
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  const fnType = getFuncType(mod, block.funcIndex);
  if (!body || !fnType) return err("missing_loop_target");

  const localTypes: ValType[] = [...body.localTypes];
  const globalTypes: ValType[] = mod.globals.map((g) => g.valType);
  const mappedLocals = commonCode.mapLocals(localTypes);
  if (!mappedLocals) return err("local_pool_exhausted");
  const plainLayout = makeGlobalLayout(slotId, localTypes.length, false);
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const plainRes = optimizeRpn
    ? emitRpnTrace(codeBytes, block.headPc, block.loopEndPc, localTypes, globalTypes, maxTraceInstructions, maxBodyBytes, plainLayout, false)
    : scanRawTrace(codeBytes, block.headPc, block.loopEndPc, globalTypes, maxTraceInstructions, maxBodyBytes, plainLayout, false);
  if (!plainRes.ok) return plainRes;

  const plainBytes = emitTraceBinary(
    plainLayout,
    mappedLocals,
    plainRes.value.extraLocalTypes,
    plainRes.value.body,
    plainRes.value.usesMemory,
    plainRes.value.usesRuntimeApi,
    plainRes.value.usesWideGlobals,
    maxMemoryPages,
    false,
  );
  const module = compileModule(plainBytes);
  if (!module) return err("wasm_compile_failed");

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (withInstrumentation) {
    const instLayout = makeGlobalLayout(slotId, localTypes.length, true);
    const instRes = optimizeRpn
      ? emitRpnTrace(codeBytes, block.headPc, block.loopEndPc, localTypes, globalTypes, maxTraceInstructions, maxBodyBytes, instLayout, true)
      : scanRawTrace(codeBytes, block.headPc, block.loopEndPc, globalTypes, maxTraceInstructions, maxBodyBytes, instLayout, true);
    if (instRes.ok) {
      const instBin = emitTraceBinary(
        instLayout,
        mappedLocals,
        instRes.value.extraLocalTypes,
        instRes.value.body,
        instRes.value.usesMemory,
        instRes.value.usesRuntimeApi,
        instRes.value.usesWideGlobals,
        maxMemoryPages,
        true,
      );
      instrumentedModule = compileModule(instBin);
      if (instrumentedModule) instrumentedBytes = instBin.byteLength;
    }
  }

  return ok({
    kind: "loop",
    exitKind: 0,
    blockIndex: block.blockIndex,
    loopPc: block.headPc,
    endPc: block.loopEndPc,
    exitPc: block.loopEndPc + 1,
    exitRel: block.loopExitRel,
    exitBlockIndex: block.loopExitBlockIndex,
    takenPc: 0,
    takenRel: 0,
    takenBlockIndex: 0xffff,
    pendingPc: 0,
    pendingRel: 0,
    pendingBlockIndex: 0xffff,
    funcIndex: block.funcIndex,
    localTypes,
    mappedLocals,
    apiRecords: plainRes.value.apiRecords,
    usesMemory: plainRes.value.usesMemory,
    usesRuntimeApi: plainRes.value.usesRuntimeApi,
    usesWideGlobals: plainRes.value.usesWideGlobals,
    staticInstructions: plainRes.value.stats.emittedStaticInsns,
    bodyBytes: plainRes.value.body.byteLength,
    codeBytes: plainBytes.byteLength,
    instrumentedBytes,
    rpnStats: plainRes.value.stats,
    module,
    instrumentedModule,
  });
}

function opStackDeltaWords(
  opcode: number,
  imm0: number,
  localTypes: readonly ValType[],
  globalTypes: readonly ValType[],
): { readonly pop: number; readonly push: number } | null {
  switch (opcode) {
    case OP.NOP: return { pop: 0, push: 0 };
    case OP.I32_CONST:
    case OP.F32_CONST:
    case OP.MEMORY_SIZE: return { pop: 0, push: 1 };
    case OP.I64_CONST:
    case OP.F64_CONST: return { pop: 0, push: 2 };
    case OP.LOCAL_GET: return localTypes[imm0] !== undefined ? { pop: 0, push: valTypeWords(localTypes[imm0]!) } : null;
    case OP.LOCAL_SET: return localTypes[imm0] !== undefined ? { pop: valTypeWords(localTypes[imm0]!), push: 0 } : null;
    case OP.LOCAL_TEE: return localTypes[imm0] !== undefined ? { pop: valTypeWords(localTypes[imm0]!), push: valTypeWords(localTypes[imm0]!) } : null;
    case OP.GLOBAL_GET: return globalTypes[imm0] !== undefined ? { pop: 0, push: valTypeWords(globalTypes[imm0]!) } : null;
    case OP.GLOBAL_SET: return globalTypes[imm0] !== undefined ? { pop: valTypeWords(globalTypes[imm0]!), push: 0 } : null;
    case OP.MEMORY_GROW: return { pop: 1, push: 1 };
    case OP.DROP: return { pop: imm0, push: 0 };
    case OP.SELECT: return { pop: imm0 * 2 + 1, push: imm0 };
    case OP.PREFIX_FC:
      if (imm0 === 10 || imm0 === 11) return { pop: 3, push: 0 }; // memory.copy / memory.fill
      if (imm0 >= 0 && imm0 <= 3) return { pop: imm0 === 2 || imm0 === 3 ? 2 : 1, push: 1 };
      if (imm0 >= 4 && imm0 <= 7) return { pop: imm0 === 6 || imm0 === 7 ? 2 : 1, push: 2 };
      return null;
    default:
      if (opcode >= OP.I32_LOAD && opcode <= OP.I32_LOAD16_U) return { pop: 1, push: 1 };
      if (opcode === OP.I64_LOAD || opcode === OP.F64_LOAD || opcode === OP.I64_LOAD32_S || opcode === OP.I64_LOAD32_U) return { pop: 1, push: 2 };
      if (opcode === OP.F32_LOAD) return { pop: 1, push: 1 };
      if (opcode >= OP.I64_LOAD8_S && opcode <= OP.I64_LOAD16_U) return { pop: 1, push: 2 };
      if (opcode === OP.I32_STORE || opcode === OP.F32_STORE || opcode === OP.I32_STORE8 || opcode === OP.I32_STORE16) return { pop: 2, push: 0 };
      if (opcode === OP.I64_STORE || opcode === OP.F64_STORE || opcode === OP.I64_STORE8 || opcode === OP.I64_STORE16 || opcode === OP.I64_STORE32) return { pop: 3, push: 0 };
      if (opcode === OP.I32_EQZ) return { pop: 1, push: 1 };
      if (opcode >= OP.I32_EQ && opcode <= OP.I32_GE_U) return { pop: 2, push: 1 };
      if (opcode === OP.I64_EQZ) return { pop: 2, push: 1 };
      if (opcode >= OP.I64_EQ && opcode <= OP.I64_GE_U) return { pop: 4, push: 1 };
      if (opcode >= OP.F32_EQ && opcode <= OP.F32_GE) return { pop: 2, push: 1 };
      if (opcode >= OP.F64_EQ && opcode <= OP.F64_GE) return { pop: 4, push: 1 };
      if (opcode === OP.I32_CLZ || opcode === OP.I32_CTZ || opcode === OP.I32_POPCNT) return { pop: 1, push: 1 };
      if (opcode >= OP.I32_ADD && opcode <= OP.I32_ROTR) return { pop: 2, push: 1 };
      if (opcode >= OP.I64_ADD && opcode <= OP.I64_SHR_U) return { pop: opcode >= OP.I64_SHL ? 3 : 4, push: 2 };
      if (opcode >= OP.F32_ADD && opcode <= OP.F32_DIV) return { pop: 2, push: 1 };
      if (opcode >= OP.F64_ADD && opcode <= OP.F64_DIV) return { pop: 4, push: 2 };
      if (opcode === OP.I32_WRAP_I64 || opcode === OP.F32_DEMOTE_F64) return { pop: 2, push: 1 };
      if (opcode === OP.I64_EXTEND_I32_S || opcode === OP.I64_EXTEND_I32_U || opcode === OP.F64_PROMOTE_F32) return { pop: 1, push: 2 };
      if (opcode === OP.F32_CONVERT_I32_S || opcode === OP.F32_CONVERT_I32_U) return { pop: 1, push: 1 };
      if (opcode === OP.F64_CONVERT_I32_S || opcode === OP.F64_CONVERT_I32_U) return { pop: 1, push: 2 };
      return null;
  }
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
}

/**
 * Analyze whether a non-loop BasicBlock is a self-contained straight-line block
 * eligible for JIT compilation (`exitKind = 0` normal, `2` terminal 0-stack handoff,
 * `3` 2-exit `if`/`br_if` with `result_words == 0`).
 */
export function planBasicBlockTrace(mod: WasmModuleView, block: BasicBlock): BasicBlockPlan | null {
  if (block.loopEndPc !== 0 || block.entryStackWords !== 0 || block.endPc <= block.headPc) return null;
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  if (!body) return null;
  const globalTypes = mod.globals.map((g) => g.valType);
  let stackWords = 0;
  let rel = block.entryRel;
  let emittedCount = 0;
  let bodyStartPc = block.headPc;
  let bodyEndPc = block.headPc;

  while (rel < body.ops.length) {
    const op = body.ops[rel]!;
    if (op.pc >= block.endPc) break;
    const opEnd = op.pc + op.width;

    // Leading BLOCK is a 0-byte syntax delimiter (jit_compiler.md §3.3).
    if (emittedCount === 0 && op.opcode === OP.BLOCK) {
      bodyStartPc = opEnd;
      bodyEndPc = opEnd;
      rel += 1;
      continue;
    }

    // 2-exit branch terminators (jit_compiler.md §3.3: result_words == 0)
    if (op.opcode === OP.IF && op.branchEdge && stackWords === 1 && emittedCount > 0) {
      const thenBlock = mod.blocks[op.targetBlockIndex];
      const falseBlock = mod.blocks[op.branchEdge.targetBlockIndex];
      if (!thenBlock || !falseBlock) return null;
      return {
        exitKind: 3,
        bodyStartPc,
        bodyEndPc,
        exitPc: op.branchEdge.targetPc,
        exitRel: op.branchEdge.targetRel,
        exitBlockIndex: op.branchEdge.targetBlockIndex,
        takenPc: thenBlock.headPc,
        takenRel: thenBlock.entryRel,
        takenBlockIndex: op.targetBlockIndex,
        pendingPc: 0,
        pendingRel: 0,
        pendingBlockIndex: 0xffff,
      };
    }
    if (
      op.opcode === OP.BR_IF &&
      op.branchEdge &&
      !op.branchEdge.isLoop &&
      !op.branchEdge.isFuncReturn &&
      op.branchEdge.resultWords === 0 &&
      op.branchEdge.stackBaseWords === 0 &&
      stackWords === 1 &&
      emittedCount > 0
    ) {
      const fallBlock = mod.blocks[block.nextBlockIndex];
      const takenBlock = mod.blocks[op.branchEdge.targetBlockIndex];
      if (!fallBlock || !takenBlock) return null;
      return {
        exitKind: 3,
        bodyStartPc,
        bodyEndPc,
        exitPc: fallBlock.headPc,
        exitRel: fallBlock.entryRel,
        exitBlockIndex: block.nextBlockIndex,
        takenPc: op.branchEdge.targetPc,
        takenRel: op.branchEdge.targetRel,
        takenBlockIndex: op.branchEdge.targetBlockIndex,
        pendingPc: 0,
        pendingRel: 0,
        pendingBlockIndex: 0xffff,
      };
    }
    // Terminal 0-stack-word CPS handoff (`call`/`call_indirect`/`return`)
    if ((op.opcode === OP.CALL || op.opcode === OP.CALL_INDIRECT || op.opcode === OP.RETURN) && stackWords === 0 && emittedCount > 0) {
      return {
        exitKind: 2,
        bodyStartPc,
        bodyEndPc,
        exitPc: op.pc,
        exitRel: rel,
        exitBlockIndex: block.blockIndex,
        takenPc: 0,
        takenRel: 0,
        takenBlockIndex: 0xffff,
        pendingPc: op.pc,
        pendingRel: rel,
        pendingBlockIndex: block.blockIndex,
      };
    }
    // Closing ELSE (end of then-arm) jumps via static elseEdge with balanced 0 stack words
    if (op.opcode === OP.ELSE && op.elseEdge && stackWords === 0 && emittedCount > 0 && op.elseEdge.targetBlockIndex !== 0xffff) {
      const nextBlock = mod.blocks[op.elseEdge.targetBlockIndex];
      if (!nextBlock) return null;
      return {
        exitKind: 0,
        bodyStartPc,
        bodyEndPc,
        exitPc: op.elseEdge.targetPc,
        exitRel: op.elseEdge.targetRel,
        exitBlockIndex: op.elseEdge.targetBlockIndex,
        takenPc: 0,
        takenRel: 0,
        takenBlockIndex: 0xffff,
        pendingPc: 0,
        pendingRel: 0,
        pendingBlockIndex: 0xffff,
      };
    }
    // Closing non-loop END with balanced 0 stack words
    if (op.opcode === OP.END && stackWords === 0 && emittedCount > 0 && op.targetBlockIndex !== 0xffff) {
      const nextBlock = mod.blocks[op.targetBlockIndex];
      if (!nextBlock) return null;
      return {
        exitKind: 0,
        bodyStartPc,
        bodyEndPc,
        exitPc: nextBlock.headPc,
        exitRel: nextBlock.entryRel,
        exitBlockIndex: op.targetBlockIndex,
        takenPc: 0,
        takenRel: 0,
        takenBlockIndex: 0xffff,
        pendingPc: 0,
        pendingRel: 0,
        pendingBlockIndex: 0xffff,
      };
    }
    // Reject structured delimiters or control ops inside straight-line body
    if (!isDirectOrApiOpcode(op.opcode) || op.opcode === OP.BLOCK || op.opcode === OP.LOOP || op.opcode === OP.IF || op.opcode === OP.ELSE || op.opcode === OP.END || op.opcode === OP.BR || op.opcode === OP.BR_IF) {
      return null;
    }
    const delta = opStackDeltaWords(op.opcode, op.imm0, body.localTypes, globalTypes);
    if (!delta || stackWords < delta.pop) return null;
    stackWords = stackWords - delta.pop + delta.push;
    emittedCount += 1;
    bodyEndPc = opEnd - 1;
    rel += 1;
  }

  if (emittedCount > 0 && stackWords === 0 && block.nextBlockIndex !== 0xffff) {
    const nextBlock = mod.blocks[block.nextBlockIndex];
    if (!nextBlock) return null;
    return {
      exitKind: 0,
      bodyStartPc,
      bodyEndPc,
      exitPc: nextBlock.headPc,
      exitRel: nextBlock.entryRel,
      exitBlockIndex: block.nextBlockIndex,
      takenPc: 0,
      takenRel: 0,
      takenBlockIndex: 0xffff,
      pendingPc: 0,
      pendingRel: 0,
      pendingBlockIndex: 0xffff,
    };
  }
  return null;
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
  const withInstrumentation = options.withInstrumentation ?? false;
  const optimizeRpn = options.optimizeRpn ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? 1536;
  const plan = planBasicBlockTrace(mod, block);
  if (!plan) return err("unsupported_opcode");
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  if (!body) return err("missing_loop_target");

  const localTypes: ValType[] = [...body.localTypes];
  const globalTypes: ValType[] = mod.globals.map((g) => g.valType);
  const mappedLocals = commonCode.mapLocals(localTypes);
  if (!mappedLocals) return err("local_pool_exhausted");
  const plainLayout = makeGlobalLayout(slotId, localTypes.length, false);
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
  const twoExits = plan.exitKind === 3;

  const plainRes = optimizeRpn
    ? emitRpnTrace(codeBytes, plan.bodyStartPc, plan.bodyEndPc, localTypes, globalTypes, maxTraceInstructions, maxBodyBytes, plainLayout, false)
    : scanRawTrace(codeBytes, plan.bodyStartPc, plan.bodyEndPc, globalTypes, maxTraceInstructions, maxBodyBytes, plainLayout, false);
  if (!plainRes.ok) return plainRes;

  const plainBytes = emitTraceBinary(
    plainLayout,
    mappedLocals,
    plainRes.value.extraLocalTypes,
    plainRes.value.body,
    plainRes.value.usesMemory,
    plainRes.value.usesRuntimeApi,
    plainRes.value.usesWideGlobals,
    maxMemoryPages,
    false,
    twoExits,
  );
  const module = compileModule(plainBytes);
  if (!module) return err("wasm_compile_failed");

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (withInstrumentation) {
    const instLayout = makeGlobalLayout(slotId, localTypes.length, true);
    const instRes = optimizeRpn
      ? emitRpnTrace(codeBytes, plan.bodyStartPc, plan.bodyEndPc, localTypes, globalTypes, maxTraceInstructions, maxBodyBytes, instLayout, true)
      : scanRawTrace(codeBytes, plan.bodyStartPc, plan.bodyEndPc, globalTypes, maxTraceInstructions, maxBodyBytes, instLayout, true);
    if (instRes.ok) {
      const instBin = emitTraceBinary(
        instLayout,
        mappedLocals,
        instRes.value.extraLocalTypes,
        instRes.value.body,
        instRes.value.usesMemory,
        instRes.value.usesRuntimeApi,
        instRes.value.usesWideGlobals,
        maxMemoryPages,
        true,
        twoExits,
      );
      instrumentedModule = compileModule(instBin);
      if (instrumentedModule) instrumentedBytes = instBin.byteLength;
    }
  }

  return ok({
    kind: "block",
    exitKind: plan.exitKind,
    blockIndex: block.blockIndex,
    loopPc: block.headPc,
    endPc: plan.bodyEndPc,
    exitPc: plan.exitPc,
    exitRel: plan.exitRel,
    exitBlockIndex: plan.exitBlockIndex,
    takenPc: plan.takenPc,
    takenRel: plan.takenRel,
    takenBlockIndex: plan.takenBlockIndex,
    pendingPc: plan.pendingPc,
    pendingRel: plan.pendingRel,
    pendingBlockIndex: plan.pendingBlockIndex,
    funcIndex: block.funcIndex,
    localTypes,
    mappedLocals,
    apiRecords: plainRes.value.apiRecords,
    usesMemory: plainRes.value.usesMemory,
    usesRuntimeApi: plainRes.value.usesRuntimeApi,
    usesWideGlobals: plainRes.value.usesWideGlobals,
    staticInstructions: plainRes.value.stats.emittedStaticInsns,
    bodyBytes: plainRes.value.body.byteLength,
    codeBytes: plainBytes.byteLength,
    instrumentedBytes,
    rpnStats: plainRes.value.stats,
    module,
    instrumentedModule,
  });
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
  const instance = new WebAssembly.Instance(mod, { env: envImports });
  const runFn = instance.exports.run;
  return typeof runFn === "function" ? runFn : null;
}
