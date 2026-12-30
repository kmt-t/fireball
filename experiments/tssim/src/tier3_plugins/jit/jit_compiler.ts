import assert from "node:assert/strict";
import { API_RECORD_BYTES, MAX_API_RECORDS_PER_TRACE, MAX_COMPILE_POOL_BYTES, TraceBudget, wasmCosts } from "./trace_resources.ts";
import { appendWordOp, WordSummary, type StackEffect } from "../../tier2_runtime/wasm/stack_effect.ts";
import { WasmSpill } from "./wasm_spill.ts";
import { accumulatorFirst, F32_FMA, isMac, macType } from "../../tier2_runtime/wasm/mac.ts";
import { err, ok, type Result } from "../../tier1_core/types.ts";
import {
  DIRECT_BRANCH_BYTES,
  isLocalAccess,
  type SlotLayout,
  isRpnHead,
  readAnnU16,
  stepAnnotationCursor,
} from "../../tier2_runtime/wasm/annotation_codec.ts";
import { ByteCursor, encodeI32Leb128, encodeI64Leb128, encodeU32Leb128 } from "../../tier2_runtime/wasm/leb128.ts";
import {
  getFuncType,
  valTypeWords,
  type BasicBlock,
  type FunctionBody,
  type WasmModuleView,
} from "../../tier2_runtime/wasm/module.ts";
import { FC_SUBOP, isValType, OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import {
  isTrappingNumericOp,
  peekRpnExprInfo,
  readRpnI32,
  readRpnI8,
  readRpnU16,
  readRpnU64,
  isRpnRawMemCode,
  rpnElementCode,
  RPN_BINOP_BASE,
  RPN_BINOP_OPCODES,
  RPN_CONT_FLAG,
  RPN_END_L16,
  RPN_END_L8,
  RPN_END_STACK,
  RPN_END_TEE,
  RPN_END_W2_L16,
  RPN_END_W2_L8,
  RPN_FC_SAT_OP,
  RPN_NUMERIC_OP,
  RPN_PUSH_F32,
  RPN_PUSH_F64,
  RPN_PUSH_I32,
  RPN_PUSH_I64,
  RPN_PUSH_I64_S8,
  RPN_PUSH_I8,
  RPN_PUSH_L16,
  RPN_PUSH_L8,
  RPN_PUSH_W2_L16,
  RPN_PUSH_W2_L8,
  RPN_SPEC_BASE,
  RPN_SPEC_FORMS,
  isRpnStoreEnd,
  rpnMemTailBytes,
  rpnOffsetBytes,
  RPN_UNOP_BASE,
  RPN_UNOP_OPCODES,
  type RpnOperandKind,
} from "../../tier2_runtime/wasm/rpn_annotations.ts";
import {
  API_SLOT_BACKEDGE,
  API_SLOT_BULK_MEMORY,
  API_SLOT_FMA,
  API_SLOT_DIV_S,
  API_SLOT_DIV_U,
  API_SLOT_GLOBAL_GET,
  API_SLOT_GLOBAL_SET,
  API_SLOT_MEM_LOAD,
  API_SLOT_MEM_STORE,
  API_SLOT_MEMORY_GROW,
  API_SLOT_NUMERIC_TRAP,
  API_SLOT_POPCNT,
  API_SLOT_REM_S,
  API_SLOT_REM_U,
  API_SLOT_UNREACHABLE,
  EXIT_SLOT,
  MAX_RESIDENT_SLOTS,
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
 *   (`0` -> sync locals & `EXIT_SLOT`).
 * - Pure stencil emission for non-RPN ops; for RPN-eligible ops (`local.get`, `*.const`,
 *   `0x45..0xC4`, `0xFC 0..7`), compiles directly from the single flat Tier 2 `annotationPool`
 *   (`rpn_expression.md` §3.3/§4.1/§7.4 Plan B, no `has_rpn` flag), advancing `rel` monotonically
 *   and skipping `u8 code_bytes` of raw bytecode (zero `AnnotatedOp[]`, zero `rpnOffset`).
 */
export { MAX_API_RECORDS_PER_TRACE, MAX_COMPILE_POOL_BYTES };

export interface ApiRecord {
  readonly slot: number;
  readonly sourceIp: number;
  readonly imm: number;
  readonly aux?: number;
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

const RUNTIME_API_SLOT_TABLE: Int8Array = (() => {
  const t = new Int8Array(256).fill(-1);
  t[OP.UNREACHABLE] = API_SLOT_UNREACHABLE;
  t[OP.GLOBAL_GET] = API_SLOT_GLOBAL_GET;
  t[OP.GLOBAL_SET] = API_SLOT_GLOBAL_SET;
  t[OP.I32_DIV_S] = API_SLOT_DIV_S;
  t[OP.I32_DIV_U] = API_SLOT_DIV_U;
  t[OP.I32_REM_S] = API_SLOT_REM_S;
  t[OP.I32_REM_U] = API_SLOT_REM_U;
  t[OP.I32_POPCNT] = API_SLOT_POPCNT;
  t[OP.MEMORY_GROW] = API_SLOT_MEMORY_GROW;
  const trapped = [
    OP.I64_DIV_S, OP.I64_DIV_U, OP.I64_REM_S, OP.I64_REM_U,
    OP.I32_TRUNC_F32_S, OP.I32_TRUNC_F32_U, OP.I32_TRUNC_F64_S, OP.I32_TRUNC_F64_U,
    OP.I64_TRUNC_F32_S, OP.I64_TRUNC_F32_U, OP.I64_TRUNC_F64_S, OP.I64_TRUNC_F64_U,
  ];
  for (const op of trapped) t[op] = API_SLOT_NUMERIC_TRAP;
  return t;
})();

/** Map non-direct valid opcodes to their `commonCode.runtimeApiTable` slot. */
export function runtimeApiSlot(opcode: number): number | null {
  const slot = RUNTIME_API_SLOT_TABLE[opcode] ?? -1;
  return slot >= 0 ? slot : null;
}

const COSTS = wasmCosts(WASM32_STENCILS, RUNTIME_API_STENCIL.bytes.length, runtimeApiSlot);

interface GlobalLayout {
  readonly slotId: number;
  readonly localCount: number;
  readonly localTypes: readonly ValType[];
  readonly nextSlotIdx: number;
  readonly lastSlotIdx: number;
  readonly apiArg0Idx: number;
  readonly apiArg1Idx: number;
  readonly apiResIdx: number;
  readonly apiArg0I64Idx: number;
  readonly apiResI64Idx: number;
  readonly dynCounterIdx: number;
  readonly hopsIdx: number;
}

function makeGlobalLayout(slotId: number, localTypes: readonly ValType[], includeInstrumentation: boolean): GlobalLayout {
  const localCount = localTypes.length;
  const nextSlotIdx = localCount;
  const lastSlotIdx = localCount + 1;
  const dynCounterIdx = localCount + 2;
  const hopsIdx = localCount + 3;
  const apiBase = localCount + 2 + (includeInstrumentation ? 2 : 0);
  return {
    slotId,
    localCount,
    localTypes,
    nextSlotIdx,
    lastSlotIdx,
    apiArg0Idx: apiBase,
    apiArg1Idx: apiBase + 1,
    apiResIdx: apiBase + 2,
    apiArg0I64Idx: apiBase + 3,
    apiResI64Idx: apiBase + 4,
    dynCounterIdx,
    hopsIdx,
  };
}

function transportType(vt: ValType): ValType {
  return vt === VALTYPE_F32 ? VALTYPE_I32 : vt === VALTYPE_F64 ? VALTYPE_I64 : vt;
}

function toBitsOpcode(vt: ValType): number | null {
  return vt === VALTYPE_F32 ? OP.I32_REINTERPRET_F32 : vt === VALTYPE_F64 ? OP.I64_REINTERPRET_F64 : null;
}

function fromBitsOpcode(vt: ValType): number | null {
  return vt === VALTYPE_F32 ? OP.F32_REINTERPRET_I32 : vt === VALTYPE_F64 ? OP.F64_REINTERPRET_I64 : null;
}

function typedApiGlobalsFor(layout: GlobalLayout, vt: ValType): { readonly arg0Idx: number; readonly resIdx: number } {
  switch (vt) {
    case VALTYPE_I64: return { arg0Idx: layout.apiArg0I64Idx, resIdx: layout.apiResI64Idx };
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
  private readonly extraLocals: ValType[] = [];
  private readonly memScratchIdx = new Int16Array(5).fill(-1);
  overflowed = false;
  usesRuntimeApi = false;
  usesWideGlobals = false;
  usesMemory = false;

  get extraLocalTypes(): readonly ValType[] {
    return this.extraLocals;
  }

  allocMemScratch(kind: 0 | 1 | 2 | 3 | 4, vt: ValType, localCount: number): number {
    let slotPos = this.memScratchIdx[kind]!;
    if (slotPos < 0) {
      slotPos = this.extraLocals.length;
      this.extraLocals.push(vt);
      this.memScratchIdx[kind] = slotPos;
    }
    return localCount + slotPos;
  }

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

  private pushLocalSync(layout: GlobalLayout): boolean {
    for (let i = 0; i < layout.localCount; i += 1) {
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, i)) return false;
      const cast = toBitsOpcode(layout.localTypes[i]!);
      if (cast !== null && !this.emitBytes([cast])) return false;
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, i)) return false;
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
    aux?: number,
  ): boolean {
    if (this.poolLen + API_RECORD_BYTES > this.pool.byteLength || this.apiRecords.length >= MAX_API_RECORDS_PER_TRACE) {
      this.overflowed = true;
      return false;
    }
    const recIdx = this.apiRecords.length;
    this.apiRecords.push(aux !== undefined ? { slot: apiSlot, sourceIp, imm, aux } : { slot: apiSlot, sourceIp, imm });
    this.pool[this.poolLen] = apiSlot & 0xff;
    this.pool[this.poolLen + 1] = sourceIp & 0xff;
    this.pool[this.poolLen + 2] = (sourceIp >>> 8) & 0xff;
    this.pool[this.poolLen + 3] = imm & 0xff;
    this.poolLen += API_RECORD_BYTES;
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

    if (!this.emitApiDispatch(layout, apiSlot, recIdx)) return false;
    if (hasResult) {
      if (!this.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, gSlots.resIdx)) return false;
    }
    return true;
  }

  private emitApiDispatch(layout: GlobalLayout, apiSlot: number, recIdx: number): boolean {
    // Invoke env.api[apiSlot](packedRec). None of the 10 loop-safe APIs read/mutate locals,
    // so sync locals to shared globals ONLY inside the abort branch (0 -> EXIT_SLOT).
    const packedRec = packedRecord(layout.slotId, recIdx);
    if (!this.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, packedRec)) return false;
    const callStencil = new Uint8Array(RUNTIME_API_STENCIL.bytes);
    callStencil[RUNTIME_API_STENCIL.patchOffset] = apiSlot & 0xff;
    if (!this.emitBytes(callStencil)) return false;

    if (!this.emitBytes([OP.I32_EQZ, OP.IF, 0x40])) return false;
    if (!this.pushLocalSync(layout)) return false;
    const abortTail = new CodeBuilder()
      .i32Const(layout.slotId)
      .globalSet(layout.lastSlotIdx)
      .i32Const(EXIT_SLOT)
      .op(0x13).raw([0x00, 0x00]) // return_call_indirect EXIT_SLOT
      .end();
    return this.emitBytes(abortTail.bytes);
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
  readonly exitAtHead: boolean;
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
  readonly rpnExprCount: number;
  readonly rpnElemCount: number;
  readonly rpnSkippedBytes: number;
  readonly bodyBytes: number;
  readonly codeBytes: number;
  readonly placementBytes: number;
  readonly instrumentedBytes: number | null;
  readonly module: WebAssembly.Module;
  readonly instrumentedModule: WebAssembly.Module | null;
}

export type CompileError =
  | "unsupported_opcode"
  | "escaping_branch"
  | "trace_too_large"
  | "bank_too_small"
  | "body_too_large"
  | "local_pool_exhausted";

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

interface TraceScanResult {
  readonly body: Uint8Array;
  readonly extraLocalTypes: readonly ValType[];
  readonly apiRecords: readonly ApiRecord[];
  readonly usesMemory: boolean;
  readonly usesRuntimeApi: boolean;
  readonly usesWideGlobals: boolean;
  readonly staticInstructions: number;
  readonly rpnExprCount: number;
  readonly rpnElemCount: number;
  readonly rpnSkippedBytes: number;
}

interface RpnEmitCounters {
  exprs: number;
  elems: number;
  skippedBytes: number;
}

function buildWordToLocal(body: FunctionBody): Int16Array {
  const map = new Int16Array(body.localSlotCount).fill(-1);
  for (let li = 0; li < body.localTypes.length; li += 1) {
    map[body.localOffsets[li]!] = li;
  }
  return map;
}

function emitRpnSpecOperand(
  builder: TraceBuilder,
  pool: Uint8Array,
  pos: number,
  kind: RpnOperandKind,
  wordToLocal: Int16Array,
  countInsn: () => void,
): number {
  if (kind === "L") {
    const localIdx = wordToLocal[readRpnU16(pool, pos)]!;
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, localIdx);
    countInsn();
    return pos + 2;
  }
  if (kind === "I") {
    builder.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, readRpnI32(pool, pos));
    countInsn();
    return pos + 4;
  }
  return pos;
}

function emitRpnLocalOrConst(sc: ScanCursorCtx, cur: number, code: number, headPc: number): number | null {
  const { builder, pool, wordToLocal, countInsn } = sc;
  if (code === RPN_PUSH_L8 || code === RPN_PUSH_W2_L8) {
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, wordToLocal[pool[cur]!]!);
    countInsn();
    return cur + 1;
  }
  if (code === RPN_PUSH_L16 || code === RPN_PUSH_W2_L16) {
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, wordToLocal[readRpnU16(pool, cur)]!);
    countInsn();
    return cur + 2;
  }
  if (code === RPN_PUSH_I8) {
    builder.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, readRpnI8(pool, cur));
    countInsn();
    return cur + 1;
  }
  if (code === RPN_PUSH_I32) {
    builder.emitPatchedI32(WASM32_STENCILS[OP.I32_CONST]!, readRpnI32(pool, cur));
    countInsn();
    return cur + 4;
  }
  if (code === RPN_PUSH_I64_S8) {
    builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, BigInt(readRpnI8(pool, cur)));
    countInsn();
    return cur + 1;
  }
  if (code === RPN_PUSH_I64) {
    builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, readRpnU64(pool, cur));
    countInsn();
    return cur + 8;
  }
  if (code === RPN_PUSH_F32 || code === RPN_PUSH_F64) {
    // Copy the validated opcode and payload without converting through JS numbers.
    const pc = headPc + pool[cur]!;
    builder.emitBytes(sc.codeBytes.subarray(pc, pc + (code === RPN_PUSH_F32 ? 5 : 9)));
    countInsn();
    return cur + 1;
  }
  return null;
}

function emitRpnPushOrEnd(sc: ScanCursorCtx, cur: number, code: number, headPc: number): { readonly nextCur: number; readonly termBytes: number; readonly done: boolean } {
  const { builder, pool, wordToLocal, countInsn } = sc;
  const pushed = emitRpnLocalOrConst(sc, cur, code, headPc);
  if (pushed !== null) return { nextCur: pushed, termBytes: 0, done: false };
  if (code === RPN_END_TEE) {
    const dstWord = readRpnU16(pool, cur + 1);
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_TEE]!, wordToLocal[dstWord]!);
    countInsn();
    return { nextCur: cur + 4, termBytes: pool[cur + 3]!, done: true };
  }
  if (code === RPN_END_L8 || code === RPN_END_L16 || code === RPN_END_W2_L8 || code === RPN_END_W2_L16) {
    const isByte = code === RPN_END_L8 || code === RPN_END_W2_L8;
    const dstWord = isByte ? pool[cur]! : readRpnU16(pool, cur);
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, wordToLocal[dstWord]!);
    countInsn();
    const step = isByte ? 2 : 3;
    return { nextCur: cur + step, termBytes: pool[cur + step - 1]!, done: true };
  }
  return { nextCur: cur + 1, termBytes: pool[cur]!, done: true }; // RPN_END_STACK
}

function emitNumericTrapApiCall(
  builder: TraceBuilder,
  layout: GlobalLayout,
  wasmOp: number,
  trapPc: number,
): void {
  const isDivRem64 = wasmOp >= OP.I64_DIV_S && wasmOp <= OP.I64_REM_U;
  const isF64In = wasmOp === OP.I32_TRUNC_F64_S || wasmOp === OP.I32_TRUNC_F64_U || wasmOp === OP.I64_TRUNC_F64_S || wasmOp === OP.I64_TRUNC_F64_U;
  const isI64Out = isDivRem64 || (wasmOp >= OP.I64_TRUNC_F32_S && wasmOp <= OP.I64_TRUNC_F64_U);
  builder.usesWideGlobals = true;
  if (isDivRem64) {
    const tmp = builder.allocMemScratch(2, VALTYPE_I64, layout.localCount);
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, tmp);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0I64Idx);
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, tmp);
    builder.emitBytes([OP.I32_WRAP_I64]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0Idx);
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, tmp);
    builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, 32n);
    builder.emitBytes([OP.I64_SHR_U, OP.I32_WRAP_I64]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg1Idx);
  } else if (isF64In) {
    builder.emitBytes([OP.I64_REINTERPRET_F64]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0I64Idx);
  } else {
    builder.emitBytes([OP.I32_REINTERPRET_F32]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0Idx);
  }
  builder.emitRuntimeApiCall(layout, API_SLOT_NUMERIC_TRAP, trapPc, wasmOp, true, 0, isI64Out ? VALTYPE_I64 : VALTYPE_I32);
}

function emitRpnGenericOrFc(
  builder: TraceBuilder,
  pool: Uint8Array,
  cur: number,
  code: number,
  headPc: number,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): number {
  countInsn();
  if (code === RPN_FC_SAT_OP) {
    builder.emitBytes([OP.PREFIX_FC, pool[cur]!]);
    return cur + 1;
  }
  const wasmOp = pool[cur]!;
  const traps = isTrappingNumericOp(wasmOp);
  const ipDelta = traps ? pool[cur + 1]! : 0;
  const apiSlot = runtimeApiSlot(wasmOp);
  if (apiSlot !== null) {
    const trapPc = headPc + ipDelta;
    flush();
    if (apiSlot === API_SLOT_NUMERIC_TRAP) emitNumericTrapApiCall(builder, layout, wasmOp, trapPc);
    else builder.emitRuntimeApiCall(layout, apiSlot, trapPc, 0, true, wasmOp === OP.I32_POPCNT ? 1 : 2);
  } else {
    const stencil = WASM32_STENCILS[wasmOp];
    if (stencil && stencil.patchKind === "none") builder.emitStencil(stencil);
    else builder.emitBytes([wasmOp]);
    canonicalizeSum(builder, layout, wasmOp);
  }
  return cur + (traps ? 2 : 1);
}

function emitRpnArithElem(
  builder: TraceBuilder,
  pool: Uint8Array,
  cur: number,
  code: number,
  headPc: number,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): number {
  countInsn();
  if (code >= RPN_UNOP_BASE && code < RPN_SPEC_BASE) {
    const unopOp = RPN_UNOP_OPCODES[code - RPN_UNOP_BASE]!;
    if (unopOp === OP.I32_POPCNT) {
      flush();
      builder.emitRuntimeApiCall(layout, API_SLOT_POPCNT, headPc, 0, true, 1);
    } else {
      builder.emitStencil(WASM32_STENCILS[unopOp]!);
    }
    return cur;
  }
  const k = code - RPN_BINOP_BASE;
  const binopOp = RPN_BINOP_OPCODES[k]!;
  if (k >= 3 && k <= 6) {
    const ipDelta = pool[cur]!;
    flush();
    builder.emitRuntimeApiCall(layout, runtimeApiSlot(binopOp)!, headPc + ipDelta, 0, true, 2);
    return cur + 1;
  }
  builder.emitStencil(WASM32_STENCILS[binopOp]!);
  return cur;
}

function emitRpnMemElem(
  builder: TraceBuilder,
  pool: Uint8Array,
  cur: number,
  rawCode: number,
  curHeadPc: number,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): { readonly nextCur: number; readonly done: boolean; readonly cont: boolean; readonly termBytes: number } {
  const wasmOp = pool[cur]!;
  const width = rpnOffsetBytes(rawCode);
  const offset = width === 0 ? 0 : width === 1 ? pool[cur + 1]! : readRpnI32(pool, cur + 1) >>> 0;
  const ipDelta = pool[cur + 1 + width]!;
  const nextCur = cur + rpnMemTailBytes(rawCode);
  const meta = MEM_OP_META[wasmOp];
  if (!meta) {
    builder.overflowed = true;
    return { nextCur, done: true, cont: false, termBytes: 0 };
  }
  builder.usesMemory = true;
  flush();
  countInsn();
  emitMemoryAccessAtOffset(builder, curHeadPc + ipDelta, wasmOp, offset, layout, meta, [wasmOp, 0x00, ...encodeU32Leb128(offset)]);
  const done = isRpnStoreEnd(rawCode);
  return { nextCur, done, cont: done && (rawCode & 1) !== 0, termBytes: done ? pool[nextCur - 1]! : 0 };
}

// The interpreter canonicalizes arithmetic NaNs. WASM engines can instead
// keep a payload or the sign of an invalid product. Make the observed sum
// identical even when a plain trace lowers the two instructions separately.
function canonicalizeSum(builder: TraceBuilder, layout: GlobalLayout, opcode: number): void {
  if (opcode !== OP.F32_ADD && opcode !== OP.F64_ADD) return;
  const wide = opcode === OP.F64_ADD;
  const tmp = builder.allocMemScratch(wide ? 4 : 3, wide ? VALTYPE_F64 : VALTYPE_F32, layout.localCount);
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_TEE]!, tmp);
  builder.emitBytes(wide ? [OP.F64_CONST, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f] : [OP.F32_CONST, 0, 0, 0xc0, 0x7f]);
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, tmp);
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, tmp);
  builder.emitBytes([wide ? OP.F64_EQ : OP.F32_EQ, OP.SELECT]);
}

// Scalar WASM has no fused operation. Reuse the API result globals as
// input until all three values have been read, then replace the result.
function emitFma(builder: TraceBuilder, layout: GlobalLayout, pc: number, type: ValType,
  a: number, b: number, c: number): void {
  const get = (idx: number) => builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, idx);
  const put = (idx: number) => builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, idx);
  const cast = toBitsOpcode(type)!;
  if (type === VALTYPE_F64) {
    get(a); builder.emitBytes([cast]); put(layout.apiArg0I64Idx);
    get(b); builder.emitBytes([cast]); put(layout.apiResI64Idx);
    get(c); builder.emitBytes([cast, OP.I32_WRAP_I64]); put(layout.apiArg0Idx);
    get(c); builder.emitBytes([cast, OP.I64_CONST, 32, OP.I64_SHR_U, OP.I32_WRAP_I64]); put(layout.apiArg1Idx);
  } else {
    get(a); builder.emitBytes([cast]); put(layout.apiArg0Idx);
    get(b); builder.emitBytes([cast]); put(layout.apiArg1Idx);
    get(c); builder.emitBytes([cast]); put(layout.apiResIdx);
  }
  builder.emitRuntimeApiCall(layout, API_SLOT_FMA, pc, type, true, 0, transportType(type));
  builder.emitBytes([fromBitsOpcode(type)!]);
}

function emitMac(builder: TraceBuilder, layout: GlobalLayout, pc: number, pool: Uint8Array,
  cur: number, code: number, wordToLocal: Int16Array): void {
  const a = wordToLocal[readRpnU16(pool, cur)]!;
  const b = wordToLocal[readRpnU16(pool, cur + 2)]!;
  const c = wordToLocal[readRpnU16(pool, cur + 4)]!;
  const type = macType(code);
  if (code >= F32_FMA) {
    emitFma(builder, layout, pc, type, a, b, c);
  } else {
    const get = (idx: number) => builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, idx);
    const first = accumulatorFirst(code);
    if (first) get(c);
    get(a); get(b);
    builder.emitBytes([type === VALTYPE_I32 ? OP.I32_MUL : type === VALTYPE_F32 ? OP.F32_MUL : OP.F64_MUL]);
    if (!first) get(c);
    const add = type === VALTYPE_I32 ? OP.I32_ADD : type === VALTYPE_F32 ? OP.F32_ADD : OP.F64_ADD;
    builder.emitBytes([add]);
    canonicalizeSum(builder, layout, add);
  }
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, c);
}

function emitRpnValue(sc: ScanCursorCtx, cur: number, code: number, headPc: number) {
  const { builder, pool, wordToLocal, layout, flush, countInsn } = sc;
  if (code >= RPN_SPEC_BASE && code < RPN_PUSH_L8) {
    const spec = RPN_SPEC_FORMS[code - RPN_SPEC_BASE]!;
    cur = emitRpnSpecOperand(builder, pool, cur, spec.lhs, wordToLocal, countInsn);
    cur = emitRpnSpecOperand(builder, pool, cur, spec.rhs, wordToLocal, countInsn);
    builder.emitStencil(WASM32_STENCILS[RPN_BINOP_OPCODES[spec.binopK]!]!);
    countInsn();
    if (spec.dst === "L") {
      builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, wordToLocal[readRpnU16(pool, cur)]!);
      countInsn();
      cur += 2;
    }
    if (spec.dst === "L" || spec.dst === "VM") {
      return { nextCur: cur + 1, termBytes: pool[cur]!, done: true };
    }
  } else if (code === RPN_NUMERIC_OP || code === RPN_FC_SAT_OP) {
    cur = emitRpnGenericOrFc(builder, pool, cur, code, headPc, layout, flush, countInsn);
  } else if (code >= RPN_BINOP_BASE && code < RPN_SPEC_BASE) {
    cur = emitRpnArithElem(builder, pool, cur, code, headPc, layout, flush, countInsn);
  } else {
    return emitRpnPushOrEnd(sc, cur, code, headPc);
  }
  return { nextCur: cur, termBytes: 0, done: false };
}

function isRpnArithmetic(code: number): boolean {
  return (code >= RPN_BINOP_BASE && code < RPN_PUSH_L8) || code === RPN_NUMERIC_OP || code === RPN_FC_SAT_OP;
}

type ScanStep = { readonly nextIp: number; readonly nextRel: number; readonly error: CompileError | null };

function emitRpnExprFromPool(sc: ScanCursorCtx, startOffset: number, headPc: number): ScanStep {
  const { builder, pool, wordToLocal, layout, flush, countInsn, rpnStats } = sc;
  let cur = startOffset;
  let elems = 0;
  let hasArith = false;
  let error: CompileError | null = "unsupported_opcode";
  while (cur < pool.byteLength && !builder.overflowed) {
    const rawCode = pool[cur++]!;
    sc.spill?.rpn(rawCode, cur);
    elems += 1;
    let cont: boolean;
    let termBytes: number;
    if (isMac(rawCode)) {
      if (rawCode >= F32_FMA) flush();
      emitMac(builder, layout, headPc, pool, cur, rawCode, wordToLocal);
      for (let i = 0; i < 6; i++) countInsn();
      hasArith = true;
      termBytes = pool[cur + 6]!;
      cur += 7;
      cont = (rawCode & 1) !== 0;
    } else if (isRpnRawMemCode(rawCode)) {
      const m = emitRpnMemElem(builder, pool, cur, rawCode, headPc, layout, flush, countInsn);
      cur = m.nextCur;
      if (!m.done) continue;
      termBytes = m.termBytes;
      cont = m.cont;
    } else {
      const code = rpnElementCode(rawCode);
      if (isRpnArithmetic(code)) hasArith = true;
      const step = emitRpnValue(sc, cur, code, headPc);
      cur = step.nextCur;
      if (!step.done) continue;
      termBytes = step.termBytes;
      cont = (rawCode & RPN_CONT_FLAG) !== 0;
    }
    // Every terminator advances the ROM base for the next segment exactly once.
    if (hasArith) {
      rpnStats.exprs += 1;
      rpnStats.elems += elems;
      rpnStats.skippedBytes += termBytes;
    }
    headPc += termBytes;
    if (termBytes === 0 || headPc - 1 > sc.endPc) break;
    if (!cont) { error = null; break; }
    elems = 0;
    hasArith = false;
  }
  return { nextIp: headPc, nextRel: cur, error: builder.overflowed ? "body_too_large" : error };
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

// A trace supports at most one active loop. Depth and its loop level
// suffice to distinguish forward branches from backedges in both passes.
class TraceNesting {
  private level = 0;
  private loop = -1;

  advance(op: number): boolean {
    if (op === OP.LOOP) {
      if (this.loop >= 0) return false;
      this.loop = this.level++;
    } else if (op === OP.IF || op === OP.BLOCK) {
      this.level++;
    } else if (op === OP.END && this.level > 0) {
      this.level--;
      if (this.level === this.loop) this.loop = -1;
    }
    return true;
  }

  backedge(depth: number): boolean | null {
    if (depth >= this.level) return null;
    return this.level - 1 - depth === this.loop;
  }
}

interface ScanCursorCtx {
  readonly spill?: WasmSpill;
  readonly slots: SlotLayout;
  readonly codeBytes: Uint8Array;
  readonly pool: Uint8Array;
  readonly wordToLocal: Int16Array;
  readonly nesting: TraceNesting;
  readonly globalTypes: readonly ValType[];
  readonly readers: CodeReaders;
  readonly builder: TraceBuilder;
  readonly layout: GlobalLayout;
  readonly flush: () => void;
  readonly countInsn: () => void;
  readonly rpnStats: RpnEmitCounters;
  readonly endPc: number;
  readonly enableRpn: boolean;
}

function scanRawBranch(sc: ScanCursorCtx, ip: number, rel: number, opcode: number) {
  const { readers, nesting, builder, layout } = sc;
  const { value: depth, next } = readers.readU32(ip + 1);
  const backedge = nesting.backedge(depth);
  assert.notEqual(backedge, null);
  sc.countInsn();
  sc.flush();
  if (backedge) {
    emitRawLoopBranch(builder, layout, opcode, ip, depth);
  } else {
    builder.emitBytes(sc.codeBytes.subarray(ip, next));
  }
  return { nextIp: next, nextRel: rel + DIRECT_BRANCH_BYTES, error: builder.overflowed ? "body_too_large" as const : null };
}

// The Loader validated the signed block type. Only its encoded extent is needed
// to copy an IF inside a multi-block trace, whose end is not the IF block end.
function afterBlockType(code: Uint8Array, pos: number): number {
  while (code[pos]! & 0x80) pos++;
  return pos + 1;
}

function stepScanOne(sc: ScanCursorCtx, ip: number, rel: number): ScanStep {
  const opcode = sc.codeBytes[ip]!;
  if (isRpnHead(sc.enableRpn, opcode, sc.pool, rel)) {
    return emitRpnExprFromPool(sc, rel, ip);
  }
  // A trace can span blocks. Only the depth reader knows the next PC here.
  if (opcode === OP.BR || opcode === OP.BR_IF) return scanRawBranch(sc, ip, rel, opcode);
  // Reject calls and br_table before the common scanner, which requires its block end.
  if (!isDirectOrApiOpcode(opcode)) return { nextIp: ip, nextRel: rel, error: "unsupported_opcode" };
  const blockEnd = opcode === OP.IF ? afterBlockType(sc.codeBytes, ip + 1) : null;
  const step = stepAnnotationCursor(sc.codeBytes, 0, sc.pool, ip, rel, sc.enableRpn, blockEnd, sc.slots);
  if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) sc.builder.usesMemory = true;
  sc.spill?.plain(opcode, rel);
  assert.ok(sc.nesting.advance(opcode));
  const errCode = emitOneRawOp(sc.builder, sc.codeBytes, ip, step.nextIp, opcode, sc.globalTypes, sc.readers, sc.layout, sc.flush, sc.countInsn);
  if (errCode !== null) return { nextIp: ip, nextRel: rel, error: errCode };
  return sc.builder.overflowed ? { nextIp: ip, nextRel: rel, error: "body_too_large" } : { nextIp: step.nextIp, nextRel: step.nextRel, error: null };
}

// The same annotation cursor drives both modes. No body buffer, spill types or
// operation list is allocated for candidates rejected by the resource bound.
function boundTrace(mod: WasmModuleView, body: FunctionBody, meta: TraceSpecMeta,
  code: Uint8Array, enableRpn: boolean): Result<TraceBudget, CompileError> {
  const budget = new TraceBudget(COSTS, body.localTypes);
  const pool = body.annotationPool;
  const readers = makeCodeReaders(code, meta.endPc);
  const nesting = new TraceNesting();
  let ip = meta.startPc, rel = meta.startRelHint;
  while (ip <= meta.endPc) {
    const op = code[ip]!;
    if (isRpnHead(enableRpn, op, pool, rel)) {
      const info = peekRpnExprInfo(pool, rel, undefined, budget.element);
      if (!info.codeBytes || ip + info.codeBytes - 1 > meta.endPc) return err("unsupported_opcode");
      ip += info.codeBytes;
      rel = info.nextRel;
    } else if (op === OP.BR || op === OP.BR_IF) {
      const { value: depth, next } = readers.readU32(ip + 1);
      const backedge = nesting.backedge(depth);
      if (backedge === null) return err("escaping_branch");
      budget.branch(backedge, next - ip);
      ip = next;
      rel += DIRECT_BRANCH_BYTES;
    } else {
      if (!isDirectOrApiOpcode(op)) return err("unsupported_opcode");
      const end = op === OP.IF ? afterBlockType(code, ip + 1) : null;
      const step = stepAnnotationCursor(code, 0, pool, ip, rel, enableRpn, end, mod.slots);
      budget.plain(op, step.nextIp - ip, pool[rel + 1]!);
      if (!nesting.advance(op)) return err("unsupported_opcode");
      ip = step.nextIp;
      rel = step.nextRel;
    }
  }
  return ok(budget);
}

function preflight(mod: WasmModuleView, body: FunctionBody, meta: TraceSpecMeta,
  code: Uint8Array, enableRpn: boolean, maxOperations: number): Result<TraceBudget, CompileError> {
  const result = boundTrace(mod, body, meta, code, enableRpn);
  if (!result.ok) return result;
  if (result.value.operations > maxOperations) return err("trace_too_large");
  if (result.value.poolBytes > MAX_COMPILE_POOL_BYTES) return err("body_too_large");
  return result;
}

function scanTraceFromAnnotations(
  slots: SlotLayout,
  codeBytes: Uint8Array,
  body: FunctionBody,
  startRelHint: number,
  startPc: number,
  endPc: number,
  globalTypes: readonly ValType[],
  budget: TraceBudget,
  maxBodyBytes: number,
  layout: GlobalLayout,
  instrument: boolean,
  enableRpn: boolean,
  spillTypes?: ValType[],
): Result<TraceScanResult, CompileError> {
  const pool = body.annotationPool;
  const reserved = budget.bytes(instrument);
  if (reserved + budget.poolBytes > maxBodyBytes) return err("body_too_large");
  const builder = new TraceBuilder(reserved);
  const rpnStats: RpnEmitCounters = { exprs: 0, elems: 0, skippedBytes: 0 };
  let staticCount = 0;
  let pending = 0;
  const flush = (): void => { if (instrument) emitRawCounterFlush(builder, layout, pending); pending = 0; };
  const wordToLocal = buildWordToLocal(body);
  const sc: ScanCursorCtx = {
    spill: spillTypes && new WasmSpill(spillTypes, slots, body, wordToLocal, globalTypes),
    slots, codeBytes, pool, wordToLocal, nesting: new TraceNesting(), globalTypes,
    readers: makeCodeReaders(codeBytes, endPc), builder, layout, flush,
    countInsn: () => { staticCount += 1; pending += 1; }, rpnStats, endPc, enableRpn,
  };
  let ip = startPc;
  let rel = startRelHint;
  while (ip <= endPc && rel <= pool.byteLength) {
    const step = stepScanOne(sc, ip, rel);
    assert.ok(!builder.overflowed, "emission exceeded precomputed trace bound");
    if (step.error !== null) return err(step.error);
    ip = step.nextIp; rel = step.nextRel;
  }
  flush();
  assert.ok(!builder.overflowed && builder.bodyLength <= reserved);
  assert.ok(staticCount <= budget.operations && builder.apiRecords.length * API_RECORD_BYTES <= budget.poolBytes);
  return ok({
    body: builder.bodyBytes(), extraLocalTypes: builder.extraLocalTypes, apiRecords: builder.apiRecords,
    usesMemory: builder.usesMemory, usesRuntimeApi: builder.usesRuntimeApi, usesWideGlobals: builder.usesWideGlobals,
    staticInstructions: staticCount, rpnExprCount: rpnStats.exprs, rpnElemCount: rpnStats.elems, rpnSkippedBytes: rpnStats.skippedBytes,
  });
}

interface MemOpMeta {
  readonly isStore: boolean;
  readonly width: number;
  readonly valType: ValType;
  readonly scratchKind: 1 | 2 | 3 | 4;
  readonly isWideBits: boolean;
  readonly isFloat: boolean;
}

const MEM_OP_META: (MemOpMeta | undefined)[] = (() => {
  const t = new Array<MemOpMeta | undefined>(256);
  const put = (op: number, isStore: boolean, width: number, valType: ValType, scratchKind: 1 | 2 | 3 | 4): void => {
    t[op] = {
      isStore,
      width,
      valType,
      scratchKind,
      isWideBits: valType === VALTYPE_I64 || valType === VALTYPE_F64,
      isFloat: valType === VALTYPE_F32 || valType === VALTYPE_F64,
    };
  };
  put(OP.I32_LOAD, false, 4, VALTYPE_I32, 1);
  put(OP.I64_LOAD, false, 8, VALTYPE_I64, 2);
  put(OP.F32_LOAD, false, 4, VALTYPE_F32, 3);
  put(OP.F64_LOAD, false, 8, VALTYPE_F64, 4);
  put(OP.I32_LOAD8_S, false, 1, VALTYPE_I32, 1);
  put(OP.I32_LOAD8_U, false, 1, VALTYPE_I32, 1);
  put(OP.I32_LOAD16_S, false, 2, VALTYPE_I32, 1);
  put(OP.I32_LOAD16_U, false, 2, VALTYPE_I32, 1);
  put(OP.I64_LOAD8_S, false, 1, VALTYPE_I64, 2);
  put(OP.I64_LOAD8_U, false, 1, VALTYPE_I64, 2);
  put(OP.I64_LOAD16_S, false, 2, VALTYPE_I64, 2);
  put(OP.I64_LOAD16_U, false, 2, VALTYPE_I64, 2);
  put(OP.I64_LOAD32_S, false, 4, VALTYPE_I64, 2);
  put(OP.I64_LOAD32_U, false, 4, VALTYPE_I64, 2);
  put(OP.I32_STORE, true, 4, VALTYPE_I32, 1);
  put(OP.I64_STORE, true, 8, VALTYPE_I64, 2);
  put(OP.F32_STORE, true, 4, VALTYPE_F32, 3);
  put(OP.F64_STORE, true, 8, VALTYPE_F64, 4);
  put(OP.I32_STORE8, true, 1, VALTYPE_I32, 1);
  put(OP.I64_STORE8, true, 1, VALTYPE_I64, 2);
  put(OP.I32_STORE16, true, 2, VALTYPE_I32, 1);
  put(OP.I64_STORE16, true, 2, VALTYPE_I64, 2);
  put(OP.I64_STORE32, true, 4, VALTYPE_I64, 2);
  return t;
})();

function emitMemSlowPath(
  builder: TraceBuilder,
  layout: GlobalLayout,
  opcode: number,
  pc: number,
  offset: number,
  meta: MemOpMeta,
  addrLocal: number,
  valLocal: number,
): void {
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, addrLocal);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0Idx);
  if (meta.isStore) {
    builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, valLocal);
    if (meta.isFloat) builder.emitBytes([meta.isWideBits ? OP.I64_REINTERPRET_F64 : OP.I32_REINTERPRET_F32]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, meta.isWideBits ? layout.apiArg0I64Idx : layout.apiArg1Idx);
  }
  builder.emitRuntimeApiCall(
    layout,
    meta.isStore ? API_SLOT_MEM_STORE : API_SLOT_MEM_LOAD,
    pc,
    opcode,
    !meta.isStore,
    0,
    meta.isWideBits ? VALTYPE_I64 : VALTYPE_I32,
    offset,
  );
  if (!meta.isStore && meta.isFloat) builder.emitBytes([meta.isWideBits ? OP.F64_REINTERPRET_I64 : OP.F32_REINTERPRET_I32]);
}

/**
 * Guard guest memory ops with a single wraparound-safe i64 range check
 * (`u64(addr) + offset + width <= memory.size << 16`, {MemoryBoundaryCheck}):
 * - RAM fast path runs raw wasm32 load/store inline.
 * - Bit-31 vMMIO/SHM, u32 wraparound, and OOB trap via Runtime API with exact `pc`.
 */
function emitMemoryAccessAtOffset(
  builder: TraceBuilder,
  trapPc: number,
  opcode: number,
  offset: number,
  layout: GlobalLayout,
  meta: MemOpMeta,
  rawInsnBytes: Uint8Array | readonly number[],
): void {
  const valLocal = meta.isStore ? builder.allocMemScratch(meta.scratchKind, meta.valType, layout.localCount) : -1;
  const addrLocal = builder.allocMemScratch(0, VALTYPE_I32, layout.localCount);
  if (meta.isStore) builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, valLocal);
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_SET]!, addrLocal);

  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, addrLocal);
  builder.emitBytes([OP.I64_EXTEND_I32_U]);
  builder.emitPatchedI64(WASM32_STENCILS[OP.I64_CONST]!, BigInt(offset) + BigInt(meta.width));
  builder.emitBytes([OP.I64_ADD, OP.MEMORY_SIZE, 0x00, OP.I64_EXTEND_I32_U, OP.I64_CONST, 0x10, OP.I64_SHL, OP.I64_LE_U]);
  builder.emitBytes([OP.IF, meta.isStore ? 0x40 : meta.valType]);
  builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, addrLocal);
  if (meta.isStore) builder.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, valLocal);
  builder.emitBytes(rawInsnBytes);
  builder.emitBytes([OP.ELSE]);
  emitMemSlowPath(builder, layout, opcode, trapPc, offset, meta, addrLocal, valLocal);
  builder.emitBytes([OP.END]);
}

function emitMemoryAccessGuarded(
  builder: TraceBuilder,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  opcode: number,
  readers: CodeReaders,
  layout: GlobalLayout,
  meta: MemOpMeta,
): void {
  const alignRes = readers.readU32(pc + 1);
  const offset = readers.readU32(alignRes.next).value;
  emitMemoryAccessAtOffset(builder, pc, opcode, offset, layout, meta, codeBytes.subarray(pc, nextPc));
}

function emitBulkMemoryGuarded(
  builder: TraceBuilder,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  sub: number,
  layout: GlobalLayout,
  flush: () => void,
): void {
  flush();
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiResIdx);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg1Idx);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_SET]!, layout.apiArg0Idx);
  const emitFits = (idx: number): void => {
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, idx);
    builder.emitBytes([OP.I64_EXTEND_I32_U]);
    builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.apiResIdx);
    builder.emitBytes([OP.I64_EXTEND_I32_U, OP.I64_ADD, OP.MEMORY_SIZE, 0x00, OP.I64_EXTEND_I32_U, OP.I64_CONST, 0x10, OP.I64_SHL, OP.I64_LE_U]);
  };
  emitFits(layout.apiArg0Idx);
  if (sub === FC_SUBOP.MEMORY_COPY) {
    emitFits(layout.apiArg1Idx);
    builder.emitBytes([OP.I32_AND]);
  }
  builder.emitBytes([OP.IF, 0x40]);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.apiArg0Idx);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.apiArg1Idx);
  builder.emitPatchedU32(WASM32_STENCILS[OP.GLOBAL_GET]!, layout.apiResIdx);
  builder.emitBytes(codeBytes.subarray(pc, nextPc));
  builder.emitBytes([OP.ELSE]);
  builder.emitRuntimeApiCall(layout, API_SLOT_BULK_MEMORY, pc, sub, false, 0);
  builder.emitBytes([OP.END]);
}

function emitRuntimeOp(
  builder: TraceBuilder, codeBytes: Uint8Array, pc: number, nextPc: number, opcode: number,
  layout: GlobalLayout, readers: CodeReaders, globalTypes: readonly ValType[], flush: () => void, apiSlot: number | null,
): CompileError | null {
  if (opcode === OP.PREFIX_FC) {
    const sub = readers.readU32(pc + 1).value;
    if (sub === FC_SUBOP.MEMORY_COPY || sub === FC_SUBOP.MEMORY_FILL) {
      emitBulkMemoryGuarded(builder, codeBytes, pc, nextPc, sub, layout, flush);
      return null;
    }
  }
  if (apiSlot !== null) {
    flush();
    if (apiSlot === API_SLOT_NUMERIC_TRAP) {
      emitNumericTrapApiCall(builder, layout, opcode, pc);
      return null;
    }
    const g = resolveApiGlobal(opcode, pc + 1, globalTypes, readers);
    if (!g) return "unsupported_opcode";
    const sig = apiSignatureForOpcode(opcode, g.gType);
    const cast = opcode === OP.GLOBAL_SET ? toBitsOpcode(g.gType) : fromBitsOpcode(g.gType);
    if (cast !== null && opcode === OP.GLOBAL_SET) builder.emitBytes([cast]);
    builder.emitRuntimeApiCall(layout, apiSlot, pc, g.imm, sig.hasResult, sig.argCount, transportType(g.gType));
    if (cast !== null && opcode === OP.GLOBAL_GET) builder.emitBytes([cast]);
    return null;
  }
  builder.emitBytes(codeBytes.subarray(pc, nextPc));
  return null;
}

function emitOneRawOp(
  builder: TraceBuilder,
  codeBytes: Uint8Array,
  pc: number,
  nextPc: number,
  opcode: number,
  globalTypes: readonly ValType[],
  readers: CodeReaders,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): CompileError | null {
  if (opcode === OP.NOP) return null;
  if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
    if (opcode === OP.IF) countInsn();
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc)); return null;
  }
  if (opcode === OP.ELSE || opcode === OP.END) {
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc));
    return null;
  }
  countInsn();
  const apiSlot = runtimeApiSlot(opcode);
  if (opcode === OP.PREFIX_FC || apiSlot !== null) {
    return emitRuntimeOp(builder, codeBytes, pc, nextPc, opcode, layout, readers, globalTypes, flush, apiSlot);
  }
  const memMeta = MEM_OP_META[opcode];
  if (memMeta) {
    flush();
    emitMemoryAccessGuarded(builder, codeBytes, pc, nextPc, opcode, readers, layout, memMeta);
    return null;
  }
  const stencil = WASM32_STENCILS[opcode];
  if (stencil && stencil.patchKind === "none") builder.emitStencil(stencil);
  else builder.emitBytes(codeBytes.subarray(pc, nextPc));
  canonicalizeSum(builder, layout, opcode);
  return null;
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
    entries.push([...encodeString("env"), ...encodeString("mem"), 0x02, 0x01, ...encodeU32Leb128(0), ...encodeU32Leb128(maxMemoryPages)]);
  }
  for (const ml of mappedLocals) entries.push(imp(ml.importName, transportType(ml.valType)));
  entries.push(imp("next_slot", VALTYPE_I32), imp("last_slot", VALTYPE_I32));
  if (includeInstrumentation) entries.push(imp("g_dyn_insn", VALTYPE_I64), imp("g_chain_hops", VALTYPE_I32));
  if (usesRuntimeApi) entries.push(imp("api_arg0", VALTYPE_I32), imp("api_arg1", VALTYPE_I32), imp("api_res", VALTYPE_I32));
  if (usesWideGlobals) {
    entries.push(
      imp("api_arg0_i64", VALTYPE_I64), imp("api_res_i64", VALTYPE_I64),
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
  // TEST-JITR-138: yield and trap tail-call the exit stub before the epilogue.
  // Count each wrapper entry, including chain targets, outside the guest loop.
  if (includeInstrumentation) code.globalGet(layout.hopsIdx).i32Const(1).op(OP.I32_ADD).globalSet(layout.hopsIdx);
  // JS number conversion can quiet signalling NaNs. Transport floats as integer words.
  for (let i = 0; i < localCount; i += 1) {
    code.globalGet(i);
    const cast = fromBitsOpcode(layout.localTypes[i]!);
    if (cast !== null) code.op(cast);
    code.localSet(i);
  }
  // Validate stack balance before the polymorphic tail call.
  code.block(twoExits ? VALTYPE_I32 : 0x40).raw(traceBody);
  emitSpillEpilogue(code, spillTypes, localCount + extraLocalCount, spillGlobalBase);
  code.end();
  for (let i = 0; i < localCount; i += 1) {
    code.localGet(i);
    const cast = toBitsOpcode(layout.localTypes[i]!);
    if (cast !== null) code.op(cast);
    code.globalSet(i);
  }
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

interface TraceBinary {
  readonly bytes: Uint8Array;
  readonly functionBytes: number;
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
): TraceBinary {
  const typeSec = usesRuntimeApi
    ? encodeSection(1, [2, 0x60, 0, 0, 0x60, 1, VALTYPE_I32, 1, VALTYPE_I32])
    : encodeSection(1, [1, 0x60, 0, 0]);
  const lastBranchGlobalIdx =
    mappedLocals.length + 2 + (includeInstrumentation ? 2 : 0) + (usesRuntimeApi ? 3 : 0) + (usesWideGlobals ? 2 : 0);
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
  const bytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...importSec, ...funcSec, ...exportSec, ...codeSec]);
  return { bytes, functionBytes: fnPayload.length };
}

function compileModule(bytes: Uint8Array): WebAssembly.Module {
  // Invalid generated Wasm is an invariant violation, not a rejected candidate.
  return new WebAssembly.Module(new Uint8Array(bytes));
}

export interface CompileTraceOptions {
  readonly withInstrumentation?: boolean;
  readonly maxBodyBytes?: number;
  readonly bankBytes?: number;
  readonly slotCount?: number;
  readonly enableRpn?: boolean;
}

interface TraceSpecMeta {
  readonly kind: "loop" | "block";
  readonly exitKind: TraceExitKind;
  readonly blockIndex: number;
  readonly funcIndex: number;
  readonly startRelHint: number;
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

function emitWasmBody(meta: TraceSpecMeta, layout: GlobalLayout,
  scan: (layout: GlobalLayout, instrument: boolean, spill?: ValType[]) => Result<TraceScanResult, CompileError>,
): Result<TraceScanResult & { spillTypes: readonly ValType[] }, CompileError> {
  const pending = meta.kind === "block" && meta.spillWordCount > 0 ? [] as ValType[] : undefined;
  const result = scan(layout, false, pending);
  if (!result.ok) return result;
  const spillTypes = pending ?? meta.spillTypes;
  if (spillTypes.reduce((n, vt) => n + valTypeWords(vt), 0) !== meta.spillWordCount) {
    throw new Error("Wasm spill width disagrees with trace plan");
  }
  return ok({ ...result.value, spillTypes });
}

function packedRecord(slot: number, index: number): number {
  return (slot << 8) | index;
}

// Each API call encodes its record and writes last_slot on abort.
// Each normal exit writes last_slot once. All these signed immediates are nonnegative.
function slotBytes(slot: number, records: number, exits: number): number {
  let bytes = (records + exits) * encodeI32Leb128(slot).length;
  for (let i = 0; i < records; i++) bytes += encodeI32Leb128(packedRecord(slot, i)).length;
  return bytes;
}

function codeSectionBytes(fnBytes: number): number {
  const payload = 1 + encodeU32Leb128(fnBytes).length + fnBytes;
  return 1 + encodeU32Leb128(payload).length + payload;
}

function compileResidentModule(binary: TraceBinary, records: number, layout: GlobalLayout,
  twoExits: boolean, options: CompileTraceOptions):
  Result<{ module: WebAssembly.Module; placementBytes: number }, CompileError> {
  const slots = options.slotCount ?? MAX_RESIDENT_SLOTS;
  const slot = layout.slotId;
  assert.ok(0 <= slot && slot < slots && slots <= MAX_RESIDENT_SLOTS);
  const exits = twoExits ? 2 : 1;
  const fixed = binary.functionBytes - slotBytes(slot, records, exits);
  const maxFn = fixed + slotBytes(slots - 1, records, exits);
  // Recompute both nested length prefixes, without emitting a second module.
  const placementBytes = binary.bytes.byteLength + records * API_RECORD_BYTES;
  const bound = placementBytes - codeSectionBytes(binary.functionBytes) + codeSectionBytes(maxFn);
  if (bound > (options.bankBytes ?? 2048)) return err("bank_too_small");
  return ok({ module: compileModule(binary.bytes), placementBytes });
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
  assert.ok(body, "trace must have a validated function body");
  const localTypes: ValType[] = [...body.localTypes];
  const globalTypes: ValType[] = mod.globals.map((g) => g.valType);
  const mappedLocals = commonCode.mapLocals(localTypes);
  if (!mappedLocals) return err("local_pool_exhausted");
  const maxBodyBytes = options.maxBodyBytes ?? 1536;
  const enableRpn = options.enableRpn ?? true;
  const twoExits = meta.exitKind === 3;
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const measured = preflight(mod, body, meta, codeBytes, enableRpn, maxTraceInstructions);
  if (!measured.ok) return measured;
  const budget = measured.value;
  const scan = (layout: GlobalLayout, inst: boolean, spill?: ValType[]): Result<TraceScanResult, CompileError> =>
    scanTraceFromAnnotations(mod.slots, codeBytes, body, meta.startRelHint, meta.startPc, meta.endPc,
      globalTypes, budget, maxBodyBytes, layout, inst, enableRpn, spill);
  const plainLayout = makeGlobalLayout(slotId, localTypes, false);
  const plainRes = emitWasmBody(meta, plainLayout, scan);
  if (!plainRes.ok) return plainRes;
  const { spillTypes } = plainRes.value;
  const plainBinary = emitTraceBinary(
    plainLayout, mappedLocals, plainRes.value.extraLocalTypes, plainRes.value.body,
    plainRes.value.usesMemory, plainRes.value.usesRuntimeApi, plainRes.value.usesWideGlobals,
    maxMemoryPages, false, twoExits, spillTypes,
  );
  const resident = compileResidentModule(plainBinary, plainRes.value.apiRecords.length, plainLayout, twoExits, options);
  if (!resident.ok) return resident;
  const { module, placementBytes } = resident.value;

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (options.withInstrumentation) {
    const instLayout = makeGlobalLayout(slotId, localTypes, true);
    const instRes = scan(instLayout, true);
    if (instRes.ok) {
      const instBin = emitTraceBinary(
        instLayout, mappedLocals, instRes.value.extraLocalTypes, instRes.value.body,
        instRes.value.usesMemory, instRes.value.usesRuntimeApi, instRes.value.usesWideGlobals,
        maxMemoryPages, true, twoExits, spillTypes,
      );
      instrumentedModule = compileModule(instBin.bytes);
      instrumentedBytes = instBin.bytes.byteLength;
    }
  }
  return ok({
    kind: meta.kind, exitKind: meta.exitKind, blockIndex: meta.blockIndex,
    loopPc: meta.loopPc, endPc: meta.endPc, exitPc: meta.exitPc, exitRel: meta.exitRel, exitBlockIndex: meta.exitBlockIndex,
    // A loop END may leave the cursor inside a block, even after a direct chain.
    exitAtHead: meta.exitKind !== 2 && mod.blocks[meta.exitBlockIndex]?.headPc === meta.exitPc,
    takenPc: meta.takenPc, takenRel: meta.takenRel, takenBlockIndex: meta.takenBlockIndex,
    pendingPc: meta.pendingPc, pendingRel: meta.pendingRel, pendingBlockIndex: meta.pendingBlockIndex,
    funcIndex: meta.funcIndex, localTypes, mappedLocals, apiRecords: plainRes.value.apiRecords,
    usesMemory: plainRes.value.usesMemory, usesRuntimeApi: plainRes.value.usesRuntimeApi, usesWideGlobals: plainRes.value.usesWideGlobals,
    spillWordCount: meta.spillWordCount, staticInstructions: plainRes.value.staticInstructions,
    rpnExprCount: plainRes.value.rpnExprCount, rpnElemCount: plainRes.value.rpnElemCount, rpnSkippedBytes: plainRes.value.rpnSkippedBytes,
    bodyBytes: plainRes.value.body.byteLength, codeBytes: plainBinary.bytes.byteLength, placementBytes, instrumentedBytes,
    module, instrumentedModule,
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
  assert.ok(block.loopEndPc !== 0 && getFuncType(mod, block.funcIndex), "expected a validated loop");
  const blockType = mod.bytes[mod.codeSectionOffset + block.headPc + 1]!;
  if (blockType !== 0x40 && !isValType(blockType)) return err("unsupported_opcode");
  const spillTypes: ValType[] = blockType === 0x40 ? [] : [blockType];
  return buildTraceArtifact(mod, {
    kind: "loop", exitKind: 0, blockIndex: block.blockIndex, funcIndex: block.funcIndex,
    startRelHint: block.entryRel, startPc: block.headPc, endPc: block.loopEndPc, loopPc: block.headPc,
    exitPc: block.loopEndPc + 1, exitRel: block.loopExitRel, exitBlockIndex: block.loopExitBlockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff,
    spillTypes, spillWordCount: spillTypes.length ? valTypeWords(spillTypes[0]!) : 0,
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
  readonly effect: StackEffect;
  readonly bodyStartRel: number;
  readonly spillWordCount: number;
}

function isTerminalCpsOpcode(opcode: number): boolean {
  return opcode === OP.CALL || opcode === OP.CALL_INDIRECT || opcode === OP.RETURN || opcode === OP.BR_TABLE;
}

type ExitPlan = Omit<BasicBlockPlan, "effect" | "bodyStartRel">;
const NO_SPILL = { spillWordCount: 0 };

function makeStraightExit(bodyStartPc: number, bodyEndPc: number, exitPc: number, exitRel: number, exitBlockIndex: number): ExitPlan {
  return {
    exitKind: 0, bodyStartPc, bodyEndPc, exitPc, exitRel, exitBlockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
  };
}

function makePendingExit(
  block: BasicBlock,
  ip: number,
  rel: number,
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): ExitPlan {
  return {
    exitKind: 2, bodyStartPc, bodyEndPc, exitPc: ip, exitRel: rel, exitBlockIndex: block.blockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: ip, pendingRel: rel, pendingBlockIndex: block.blockIndex,
    spillWordCount: stackWords,
  };
}

function tryBrExit(
  mod: WasmModuleView, block: BasicBlock, pool: Uint8Array, ip: number, rel: number,
  stackWords: number, bodyStartPc: number, bodyEndPc: number,
): ExitPlan | null {
  const targetIdx = readAnnU16(pool, rel);
  const resultWords = pool[rel + 2]!;
  const targetBlk = targetIdx !== 0xffff ? mod.blocks[targetIdx] : undefined;
  const isLoop = targetBlk !== undefined && targetBlk.loopsToBlockIndex === targetBlk.blockIndex && targetBlk.headPc <= ip;
  if (targetBlk && !isLoop && resultWords === 0 && stackWords === 0 && targetBlk.entryStackWords === block.entryStackWords) {
    return makeStraightExit(bodyStartPc, bodyEndPc, targetBlk.headPc, targetBlk.entryRel, targetIdx);
  }
  return null;
}

function tryBrIfExit(
  mod: WasmModuleView, block: BasicBlock, pool: Uint8Array, ip: number, rel: number,
  stackWords: number, bodyStartPc: number, bodyEndPc: number,
): ExitPlan | null {
  const targetIdx = readAnnU16(pool, rel);
  const resultWords = pool[rel + 2]!;
  const targetBlk = targetIdx !== 0xffff ? mod.blocks[targetIdx] : undefined;
  const fallBlock = mod.blocks[block.nextBlockIndex];
  const isLoop = targetBlk !== undefined && targetBlk.loopsToBlockIndex === targetBlk.blockIndex && targetBlk.headPc <= ip;
  if (stackWords === 1 && targetBlk && fallBlock && !isLoop && resultWords === 0 && targetBlk.entryStackWords === block.entryStackWords) {
    return {
      exitKind: 3, bodyStartPc, bodyEndPc,
      exitPc: fallBlock.headPc, exitRel: fallBlock.entryRel, exitBlockIndex: block.nextBlockIndex,
      takenPc: targetBlk.headPc, takenRel: targetBlk.entryRel, takenBlockIndex: targetIdx,
      pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
    };
  }
  return makePendingExit(block, ip, rel, stackWords, bodyStartPc, bodyEndPc);
}

function tryBranchOrIfExit(
  mod: WasmModuleView, block: BasicBlock, pool: Uint8Array, opcode: number, ip: number, rel: number,
  stackWords: number, bodyStartPc: number, bodyEndPc: number,
): ExitPlan | null {
  if (opcode === OP.BR) return tryBrExit(mod, block, pool, ip, rel, stackWords, bodyStartPc, bodyEndPc);
  if (opcode === OP.BR_IF) return tryBrIfExit(mod, block, pool, ip, rel, stackWords, bodyStartPc, bodyEndPc);
  if (opcode === OP.IF && stackWords === 1) {
    const thenIdx = block.nextBlockIndex;
    const elseIdx = readAnnU16(pool, rel);
    const thenBlock = mod.blocks[thenIdx];
    const elseBlock = mod.blocks[elseIdx];
    if (!thenBlock || !elseBlock) return null;
    return {
      exitKind: 3, bodyStartPc, bodyEndPc,
      exitPc: elseBlock.headPc, exitRel: elseBlock.entryRel, exitBlockIndex: elseIdx,
      takenPc: thenBlock.headPc, takenRel: thenBlock.entryRel, takenBlockIndex: thenIdx,
      pendingPc: 0, pendingRel: 0, pendingBlockIndex: 0xffff, ...NO_SPILL,
    };
  }
  return null;
}

function tryPlanTerminator(
  mod: WasmModuleView,
  block: BasicBlock,
  pool: Uint8Array,
  opcode: number,
  ip: number,
  rel: number,
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): ExitPlan | null {
  const brPlan = tryBranchOrIfExit(mod, block, pool, opcode, ip, rel, stackWords, bodyStartPc, bodyEndPc);
  if (brPlan) return brPlan;
  if (isTerminalCpsOpcode(opcode) || opcode === OP.LOOP) {
    return makePendingExit(block, ip, rel, stackWords, bodyStartPc, bodyEndPc);
  }
  return null;
}

/**
 * Analyze whether a non-loop BasicBlock is eligible for JIT compilation:
 * - Supports `entryStackWords >= 0` whenever the block preserves its entry prefix (`relative stack >= 0`).
 * - Supports terminal `call`/`call_indirect`/`return`/`br_table` CPS handoffs (`exitKind = 2`),
 *   leaving the terminator and its inputs to the interpreter.
 * - Supports 2-exit `if`/`br_if` (`exitKind = 3`, `result_words == 0`).
 */
function finalizeStraightBlockPlan(
  mod: WasmModuleView,
  block: BasicBlock,
  emittedCount: number,
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): ExitPlan | null {
  if (emittedCount === 0 || stackWords !== 0 || block.nextBlockIndex === 0xffff) return null;
  const nextBlock = mod.blocks[block.nextBlockIndex];
  return nextBlock ? makeStraightExit(bodyStartPc, bodyEndPc, nextBlock.headPc, nextBlock.entryRel, block.nextBlockIndex) : null;
}

function plainOperand(op: number, pool: Uint8Array, rel: number): number {
  if (op === OP.PREFIX_FC) return pool[rel + 1]!;
  if (op === OP.DROP || op === OP.SELECT) return pool[rel]!;
  if (op === OP.GLOBAL_GET || op === OP.GLOBAL_SET) return 1 + (pool[rel]! >>> 7);
  return isLocalAccess(op) ? 1 + ((pool[rel]! >>> 6) & 1) : 0;
}

/**
 * B-39/B-40/B-41: Plan a straight prefix trace for a loop header that contains
 * mid-loop `call`, `br_table`, or nested `loop`, spilling live words before the boundary.
 * B-42: Entry-prefix consumption metadata helper is exported via `canConsumeEntryPrefix`.
 */
export function canConsumeEntryPrefix(block: BasicBlock): boolean {
  return block.entryStackWords > 0;
}

function isEntryHeaderOp(emittedCount: number, opcode: number, allowLoopPrefix: boolean): boolean {
  return emittedCount === 0 && (opcode === OP.BLOCK || (allowLoopPrefix && opcode === OP.LOOP));
}

// ELSE links past the false arm. Function END has no successor, and
// an interior loop END must not skip the remaining body.
function closesBasicBlock(opcode: number, ip: number, block: BasicBlock): boolean {
  return ip + 1 === block.endPc && (opcode === OP.ELSE || opcode === OP.END);
}

// Current trace policy preserves every word inherited at entry.
function fitsFrame(effect: StackEffect, block: BasicBlock, body: FunctionBody): boolean {
  return effect.required === 0 && block.entryStackWords + effect.peak <= body.maxOperandWords;
}

export function planBasicBlockTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  enableRpn = true,
  allowLoopPrefix = false,
): BasicBlockPlan | null {
  if ((!allowLoopPrefix && block.loopEndPc !== 0) || block.endPc <= block.headPc) return null;
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  if (!body) return null;
  const pool = body.annotationPool;
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
  const effect = new WordSummary();
  let bodyStartRel = block.entryRel;
  const finish = (exit: ExitPlan): BasicBlockPlan => ({
    ...exit, bodyStartRel, effect: { required: effect.required, delta: effect.delta, peak: effect.peak },
  });
  let emittedCount = 0;
  let ip = block.headPc;
  let rel = block.entryRel;
  let bodyStartPc = block.headPc;
  let bodyEndPc = block.headPc;

  while (ip < block.endPc && rel <= pool.byteLength) {
    const opcode = codeBytes[ip]!;
    if (isEntryHeaderOp(emittedCount, opcode, allowLoopPrefix)) {
      const step = stepAnnotationCursor(codeBytes, 0, pool, ip, rel, enableRpn, block.endPc, mod.slots);
      bodyStartRel = step.nextRel;
      bodyStartPc = step.nextIp; bodyEndPc = step.nextIp; ip = step.nextIp; rel = step.nextRel;
      continue;
    }
    if (closesBasicBlock(opcode, ip, block)) break;
    const exit = emittedCount > 0 ? tryPlanTerminator(mod, block, pool, opcode, ip, rel, effect.delta, bodyStartPc, bodyEndPc) : null;
    if (exit) return finish(exit);
    if (isRpnHead(enableRpn, opcode, pool, rel)) {
      const info = peekRpnExprInfo(pool, rel, effect);
      ip += info.codeBytes; rel = info.nextRel;
    } else {
      if (!appendWordOp(effect, opcode, plainOperand(opcode, pool, rel))) return null;
      const step = stepAnnotationCursor(codeBytes, 0, pool, ip, rel, enableRpn, block.endPc, mod.slots);
      ip = step.nextIp; rel = step.nextRel;
    }
    if (!fitsFrame(effect, block, body)) return null;
    bodyEndPc = ip - 1;
    emittedCount += 1;
  }
  const exit = finalizeStraightBlockPlan(mod, block, emittedCount, effect.delta, bodyStartPc, bodyEndPc);
  return exit === null ? null : finish(exit);
}

export function compileBasicBlockTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions = {},
  allowLoopPrefix = false,
): Result<CompiledTrace, CompileError> {
  const enableRpn = options.enableRpn ?? true;
  const plan = planBasicBlockTrace(mod, block, enableRpn, allowLoopPrefix);
  if (!plan) return err("unsupported_opcode");
  if (plan.spillWordCount > MAX_SPILL_WORDS) return err("unsupported_opcode");
  return buildTraceArtifact(mod, {
    kind: "block", exitKind: plan.exitKind, blockIndex: block.blockIndex, funcIndex: block.funcIndex,
    startRelHint: plan.bodyStartRel, startPc: plan.bodyStartPc, endPc: plan.bodyEndPc, loopPc: block.headPc,
    exitPc: plan.exitPc, exitRel: plan.exitRel, exitBlockIndex: plan.exitBlockIndex,
    takenPc: plan.takenPc, takenRel: plan.takenRel, takenBlockIndex: plan.takenBlockIndex,
    pendingPc: plan.pendingPc, pendingRel: plan.pendingRel, pendingBlockIndex: plan.pendingBlockIndex,
    spillTypes: [], spillWordCount: plan.spillWordCount,
  }, slotId, maxTraceInstructions, maxMemoryPages, commonCode, options);
}

export function instantiateCommonBoundTrace(
  trace: CompiledTrace,
  slotId: number,
  guestMemory: WebAssembly.Memory,
  commonCode: CommonCodeRegion,
  useInstrumented: boolean,
): Function {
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
  assert.ok(typeof runFn === "function", "generated trace must export run");
  return runFn;
}
