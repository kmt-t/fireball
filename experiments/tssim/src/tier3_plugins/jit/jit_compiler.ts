import { accumulatorFirst, F32_FMA, isMac, macType } from "../../tier2_runtime/wasm/mac.ts";
import { err, ok, type Result } from "../../tier1_core/types.ts";
import {
  DIRECT_BRANCH_BYTES,
  isLocalAccess,
  slotIndex,
  type SlotLayout,
  isHeaderlessRpnOpcode,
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
export const MAX_COMPILE_POOL_BYTES = 64;
export const MAX_API_RECORDS_PER_TRACE = 16;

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
    if (this.poolLen + 4 > this.pool.byteLength || this.apiRecords.length >= MAX_API_RECORDS_PER_TRACE) {
      this.overflowed = true;
      return false;
    }
    const recIdx = this.apiRecords.length;
    this.apiRecords.push(aux !== undefined ? { slot: apiSlot, sourceIp, imm, aux } : { slot: apiSlot, sourceIp, imm });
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
    if (!this.pushLocalSync(layout)) return false;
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
  readonly instrumentedBytes: number | null;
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

function emitRpnExprFromPool(sc: ScanCursorCtx, startOffset: number, headPc: number): number {
  const { builder, pool, wordToLocal, layout, flush, countInsn, rpnStats } = sc;
  let cur = startOffset;
  let elems = 0;
  let hasArith = false;
  while (cur < pool.byteLength) {
    const rawCode = pool[cur++]!;
    elems += 1;
    let cont: boolean;
    let termBytes: number;
    if (isMac(rawCode)) {
      if (rawCode >= F32_FMA) flush();
      emitMac(builder, layout, headPc, pool, cur, rawCode, wordToLocal);
      if (builder.overflowed) return -1;
      for (let i = 0; i < 6; i++) countInsn();
      hasArith = true;
      termBytes = pool[cur + 6]!;
      cur += 7;
      cont = (rawCode & 1) !== 0;
    } else if (isRpnRawMemCode(rawCode)) {
      const m = emitRpnMemElem(builder, pool, cur, rawCode, headPc, layout, flush, countInsn);
      if (builder.overflowed) return -1;
      cur = m.nextCur;
      if (!m.done) continue;
      termBytes = m.termBytes;
      cont = m.cont;
    } else {
      const code = rpnElementCode(rawCode);
      if (isRpnArithmetic(code)) hasArith = true;
      const step = emitRpnValue(sc, cur, code, headPc);
      if (builder.overflowed) return -1;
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
    if (!cont) break;
    elems = 0;
    hasArith = false;
    headPc += termBytes;
  }
  return cur;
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

function rpnStartOffsetForOp(enableRpn: boolean, opcode: number, pool: Uint8Array, rel: number): number {
  if (opcode === OP.LOCAL_GET && isMac(pool[rel]!)) return rel;
  if (!enableRpn || rel >= pool.byteLength) return -1;
  if (isHeaderlessRpnOpcode(opcode)) return rel;
  if (opcode === OP.PREFIX_FC && pool[rel + 1]! <= 7) return rel + 2;
  return -1;
}

interface ScanCursorCtx {
  readonly slots: SlotLayout;
  readonly codeBytes: Uint8Array;
  readonly pool: Uint8Array;
  readonly wordToLocal: Int16Array;
  readonly blockKinds: number[];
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
  const { readers, blockKinds, builder, layout } = sc;
  const { value: depth, next } = readers.readU32(ip + 1);
  if (depth >= blockKinds.length) return { nextIp: ip, nextRel: rel, error: "escaping_branch" as const };
  sc.countInsn();
  sc.flush();
  if (blockKinds[blockKinds.length - 1 - depth] === OP.LOOP) {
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

function stepScanOne(sc: ScanCursorCtx, ip: number, rel: number): { readonly nextIp: number; readonly nextRel: number; readonly error: CompileError | null } {
  const opcode = sc.codeBytes[ip]!;
  const rpnStart = rpnStartOffsetForOp(sc.enableRpn, opcode, sc.pool, rel);
  if (rpnStart >= 0) {
    const info = peekRpnExprInfo(sc.pool, rpnStart);
    if (info.codeBytes < 1 || ip + info.codeBytes - 1 > sc.endPc) return { nextIp: ip, nextRel: rel, error: "unsupported_opcode" };
    const nextRel = emitRpnExprFromPool(sc, rpnStart, ip);
    return nextRel < 0 ? { nextIp: ip, nextRel: rel, error: "body_too_large" } : { nextIp: ip + info.codeBytes, nextRel, error: null };
  }
  // A trace can span blocks. Only the depth reader knows the next PC here.
  if (opcode === OP.BR || opcode === OP.BR_IF) return scanRawBranch(sc, ip, rel, opcode);
  // Reject calls and br_table before the common scanner, which requires its block end.
  if (!isDirectOrApiOpcode(opcode)) return { nextIp: ip, nextRel: rel, error: "unsupported_opcode" };
  const blockEnd = opcode === OP.IF ? afterBlockType(sc.codeBytes, ip + 1) : null;
  const step = stepAnnotationCursor(sc.codeBytes, 0, sc.pool, ip, rel, sc.enableRpn, blockEnd, sc.slots);
  if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) sc.builder.usesMemory = true;
  const errCode = emitOneRawOp(sc.builder, sc.codeBytes, ip, step.nextIp, opcode, sc.blockKinds, sc.globalTypes, sc.readers, sc.layout, sc.flush, sc.countInsn);
  if (errCode !== null) return { nextIp: ip, nextRel: rel, error: errCode };
  return sc.builder.overflowed ? { nextIp: ip, nextRel: rel, error: "body_too_large" } : { nextIp: step.nextIp, nextRel: step.nextRel, error: null };
}

function scanTraceFromAnnotations(
  slots: SlotLayout,
  codeBytes: Uint8Array,
  body: FunctionBody,
  startRelHint: number,
  startPc: number,
  endPc: number,
  globalTypes: readonly ValType[],
  maxInstructions: number,
  maxBodyBytes: number,
  layout: GlobalLayout,
  instrument: boolean,
  enableRpn: boolean,
): Result<TraceScanResult, CompileError> {
  const pool = body.annotationPool;
  const builder = new TraceBuilder(maxBodyBytes);
  const rpnStats: RpnEmitCounters = { exprs: 0, elems: 0, skippedBytes: 0 };
  let staticCount = 0;
  let pending = 0;
  const flush = (): void => { if (instrument) emitRawCounterFlush(builder, layout, pending); pending = 0; };
  const sc: ScanCursorCtx = {
    slots, codeBytes, pool, wordToLocal: buildWordToLocal(body), blockKinds: [], globalTypes,
    readers: makeCodeReaders(codeBytes, endPc), builder, layout, flush,
    countInsn: () => { staticCount += 1; pending += 1; }, rpnStats, endPc, enableRpn,
  };
  let ip = startPc;
  let rel = startRelHint;
  let scannedOps = 0;
  while (ip <= endPc && rel <= pool.byteLength) {
    if ((scannedOps += 1) > maxInstructions) return err("trace_too_large");
    const step = stepScanOne(sc, ip, rel);
    if (step.error !== null) return err(step.error);
    ip = step.nextIp; rel = step.nextRel;
  }
  flush();
  if (builder.overflowed) return err("body_too_large");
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
  blockKinds: number[],
  globalTypes: readonly ValType[],
  readers: CodeReaders,
  layout: GlobalLayout,
  flush: () => void,
  countInsn: () => void,
): CompileError | null {
  if (opcode === OP.NOP) return null;
  if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
    if (opcode === OP.LOOP && blockKinds.includes(OP.LOOP)) return "unsupported_opcode";
    if (opcode === OP.IF) countInsn();
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc)); blockKinds.push(opcode); return null;
  }
  if (opcode === OP.ELSE || opcode === OP.END) {
    flush(); builder.emitBytes(codeBytes.subarray(pc, nextPc));
    if (opcode === OP.END) blockKinds.pop();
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
  readonly maxBodyBytes?: number;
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
  const maxBodyBytes = options.maxBodyBytes ?? 1536;
  const enableRpn = options.enableRpn ?? true;
  const twoExits = meta.exitKind === 3;
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const scan = (layout: GlobalLayout, inst: boolean): Result<TraceScanResult, CompileError> =>
    scanTraceFromAnnotations(mod.slots, codeBytes, body, meta.startRelHint, meta.startPc, meta.endPc, globalTypes, maxTraceInstructions, maxBodyBytes, layout, inst, enableRpn);

  const plainLayout = makeGlobalLayout(slotId, localTypes, false);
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
    const instLayout = makeGlobalLayout(slotId, localTypes, true);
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
    // A loop END may leave the cursor inside a block, even after a direct chain.
    exitAtHead: meta.exitKind !== 2 && mod.blocks[meta.exitBlockIndex]?.headPc === meta.exitPc,
    takenPc: meta.takenPc, takenRel: meta.takenRel, takenBlockIndex: meta.takenBlockIndex,
    pendingPc: meta.pendingPc, pendingRel: meta.pendingRel, pendingBlockIndex: meta.pendingBlockIndex,
    funcIndex: meta.funcIndex, localTypes, mappedLocals, apiRecords: plainRes.value.apiRecords,
    usesMemory: plainRes.value.usesMemory, usesRuntimeApi: plainRes.value.usesRuntimeApi, usesWideGlobals: plainRes.value.usesWideGlobals,
    spillWordCount: meta.spillWordCount, staticInstructions: plainRes.value.staticInstructions,
    rpnExprCount: plainRes.value.rpnExprCount, rpnElemCount: plainRes.value.rpnElemCount, rpnSkippedBytes: plainRes.value.rpnSkippedBytes,
    bodyBytes: plainRes.value.body.byteLength, codeBytes: plainBytes.byteLength, instrumentedBytes,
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
  if (block.loopEndPc === 0 || !getFuncType(mod, block.funcIndex)) return err("missing_loop_target");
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
  m[OP.I64_EQZ] = [1, VALTYPE_I32];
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

function makePendingExit(
  block: BasicBlock,
  ip: number,
  rel: number,
  typeStack: readonly ValType[],
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan {
  return {
    exitKind: 2, bodyStartPc, bodyEndPc, exitPc: ip, exitRel: rel, exitBlockIndex: block.blockIndex,
    takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
    pendingPc: ip, pendingRel: rel, pendingBlockIndex: block.blockIndex,
    spillTypes: typeStack, spillWordCount: stackWords,
  };
}

function tryBrExit(
  mod: WasmModuleView, block: BasicBlock, pool: Uint8Array, ip: number, rel: number,
  stackWords: number, bodyStartPc: number, bodyEndPc: number,
): BasicBlockPlan | null {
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
  typeStack: readonly ValType[], stackWords: number, bodyStartPc: number, bodyEndPc: number,
): BasicBlockPlan | null {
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
  return stackWords <= MAX_SPILL_WORDS ? makePendingExit(block, ip, rel, typeStack, stackWords, bodyStartPc, bodyEndPc) : null;
}

function tryBranchOrIfExit(
  mod: WasmModuleView, block: BasicBlock, pool: Uint8Array, opcode: number, ip: number, rel: number,
  typeStack: readonly ValType[], stackWords: number, bodyStartPc: number, bodyEndPc: number,
): BasicBlockPlan | null {
  if (opcode === OP.BR) return tryBrExit(mod, block, pool, ip, rel, stackWords, bodyStartPc, bodyEndPc);
  if (opcode === OP.BR_IF) return tryBrIfExit(mod, block, pool, ip, rel, typeStack, stackWords, bodyStartPc, bodyEndPc);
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
  typeStack: readonly ValType[],
  stackWords: number,
  bodyStartPc: number,
  bodyEndPc: number,
): BasicBlockPlan | null {
  const brPlan = tryBranchOrIfExit(mod, block, pool, opcode, ip, rel, typeStack, stackWords, bodyStartPc, bodyEndPc);
  if (brPlan) return brPlan;
  if ((isTerminalCpsOpcode(opcode) || opcode === OP.LOOP) && stackWords <= MAX_SPILL_WORDS) {
    return {
      exitKind: 2, bodyStartPc, bodyEndPc, exitPc: ip, exitRel: rel, exitBlockIndex: block.blockIndex,
      takenPc: 0, takenRel: 0, takenBlockIndex: 0xffff,
      pendingPc: ip, pendingRel: rel, pendingBlockIndex: block.blockIndex,
      spillTypes: typeStack, spillWordCount: stackWords,
    };
  }
  return null;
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

function applyRpnPushType(
  pool: Uint8Array,
  cur: number,
  code: number,
  wordToLocal: Int16Array,
  localTypes: readonly ValType[],
  typeStack: ValType[],
): number | null {
  if (code === RPN_PUSH_L8 || code === RPN_PUSH_W2_L8) {
    typeStack.push(localTypes[wordToLocal[pool[cur]!]!]!);
    return cur + 1;
  }
  if (code === RPN_PUSH_L16 || code === RPN_PUSH_W2_L16) {
    typeStack.push(localTypes[wordToLocal[readRpnU16(pool, cur)]!]!);
    return cur + 2;
  }
  if (code === RPN_PUSH_I8) { typeStack.push(VALTYPE_I32); return cur + 1; }
  if (code === RPN_PUSH_I32) { typeStack.push(VALTYPE_I32); return cur + 4; }
  if (code === RPN_PUSH_F32) { typeStack.push(VALTYPE_F32); return cur + 1; }
  if (code === RPN_PUSH_I64_S8) { typeStack.push(VALTYPE_I64); return cur + 1; }
  if (code === RPN_PUSH_I64) { typeStack.push(VALTYPE_I64); return cur + 8; }
  if (code === RPN_PUSH_F64) { typeStack.push(VALTYPE_F64); return cur + 1; }
  return null;
}

function stepRpnTypeSpec(pool: Uint8Array, cur: number, code: number, typeStack: ValType[]): { readonly nextCur: number; readonly done: boolean } {
  const spec = RPN_SPEC_FORMS[code - RPN_SPEC_BASE]!;
  if (spec.rhs === "T") typeStack.pop();
  if (spec.lhs === "T") typeStack.pop();
  const c = cur + (spec.lhs === "L" ? 2 : spec.lhs === "I" ? 4 : 0) + (spec.rhs === "L" ? 2 : spec.rhs === "I" ? 4 : 0);
  if (spec.dst === "L") return { nextCur: c + 3, done: true };
  typeStack.push(VALTYPE_I32);
  return { nextCur: spec.dst === "VM" ? c + 1 : c, done: spec.dst === "VM" };
}

function applyRpnNumericType(pool: Uint8Array, cur: number, code: number, typeStack: ValType[]): number | null {
  const opOrSub = pool[cur]!;
  const eff = code === RPN_FC_SAT_OP ? opSimpleTypeEffect(OP.PREFIX_FC, opOrSub) : opSimpleTypeEffect(opOrSub, 0);
  if (!eff || typeStack.length < eff.pop) return null;
  for (let i = 0; i < eff.pop; i += 1) typeStack.pop();
  if (eff.push !== null) typeStack.push(eff.push);
  return cur + (code === RPN_NUMERIC_OP && isTrappingNumericOp(opOrSub) ? 2 : 1);
}

function applyRpnI32OpType(cur: number, code: number, typeStack: ValType[]): { readonly nextCur: number; readonly done: boolean } | null {
  const isBinop = code >= RPN_BINOP_BASE && code < RPN_UNOP_BASE;
  const need = isBinop ? 2 : 1;
  if (typeStack.length < need) return null;
  for (let i = 0; i < need; i += 1) typeStack.pop();
  typeStack.push(VALTYPE_I32);
  const k = code - RPN_BINOP_BASE;
  return { nextCur: cur + (isBinop && k >= 3 && k <= 6 ? 1 : 0), done: false };
}

function applyRpnNonPushType(pool: Uint8Array, cur: number, code: number, typeStack: ValType[]): { readonly nextCur: number; readonly done: boolean } | null {
  if (code >= RPN_SPEC_BASE && code < RPN_PUSH_L8) return stepRpnTypeSpec(pool, cur, code, typeStack);
  if (code >= RPN_BINOP_BASE && code < RPN_SPEC_BASE) return applyRpnI32OpType(cur, code, typeStack);
  if (code === RPN_NUMERIC_OP || code === RPN_FC_SAT_OP) {
    const nextCur = applyRpnNumericType(pool, cur, code, typeStack);
    return nextCur === null ? null : { nextCur, done: false };
  }
  if (code === RPN_END_TEE) return typeStack.length >= 1 ? { nextCur: cur + 4, done: true } : null;
  if (code === RPN_END_STACK) return { nextCur: cur + 1, done: true };
  const isByte = code === RPN_END_L8 || code === RPN_END_W2_L8;
  return typeStack.pop() !== undefined ? { nextCur: cur + (isByte ? 2 : 3), done: true } : null;
}

function applyRpnMemType(
  pool: Uint8Array,
  cur: number,
  rawCode: number,
  typeStack: ValType[],
): { readonly nextCur: number; readonly done: boolean; readonly cont: boolean } | null {
  const eff = opSimpleTypeEffect(pool[cur]!, 0);
  if (!eff || typeStack.length < eff.pop) return null;
  for (let i = 0; i < eff.pop; i += 1) typeStack.pop();
  if (eff.push !== null) typeStack.push(eff.push);
  const done = isRpnStoreEnd(rawCode);
  return { nextCur: cur + rpnMemTailBytes(rawCode), done, cont: done && (rawCode & 1) !== 0 };
}

function applyRpnPoolToTypeStack(
  pool: Uint8Array,
  startOffset: number,
  wordToLocal: Int16Array,
  localTypes: readonly ValType[],
  typeStack: ValType[],
): boolean {
  let cur = startOffset;
  while (cur < pool.byteLength) {
    const rawCode = pool[cur++]!;
    if (isMac(rawCode)) {
      cur += 7; // local-to-local, no change to the type stack
      if (!(rawCode & 1)) return true;
      continue;
    }
    if (isRpnRawMemCode(rawCode)) {
      const m = applyRpnMemType(pool, cur, rawCode, typeStack);
      if (!m) return false;
      if (m.done && !m.cont) return true;
      cur = m.nextCur;
      continue;
    }
    const cont = (rawCode & RPN_CONT_FLAG) !== 0;
    const code = rpnElementCode(rawCode);
    const pushed = applyRpnPushType(pool, cur, code, wordToLocal, localTypes, typeStack);
    if (pushed !== null) { cur = pushed; continue; }
    const step = applyRpnNonPushType(pool, cur, code, typeStack);
    if (!step) return false;
    if (step.done && !cont) return true;
    cur = step.nextCur;
  }
  return false;
}

function readPlainImm0(slots: SlotLayout, pool: Uint8Array, opcode: number, rel: number): number {
  if (isLocalAccess(opcode)) return slotIndex(pool, rel, slots.local);
  if (opcode === OP.GLOBAL_GET || opcode === OP.GLOBAL_SET) return slotIndex(pool, rel, slots.global);
  if (opcode === OP.PREFIX_FC) return pool[rel + 1]!;
  return 0;
}

function applyPlainPoolOpType(
  slots: SlotLayout,
  body: FunctionBody,
  pool: Uint8Array,
  opcode: number,
  rel: number,
  globalTypes: readonly ValType[],
  typeStack: ValType[],
  getWordToLocal: () => Int16Array,
): boolean {
  if (isStraightLineDisallowed(opcode)) return false;
  let imm0 = readPlainImm0(slots, pool, opcode, rel);
  if (isLocalAccess(opcode)) {
    const li = getWordToLocal()[imm0];
    if (li === undefined || li < 0) return false;
    imm0 = li;
  }
  return applyOpToTypeStack(opcode, imm0, body.localTypes, globalTypes, typeStack);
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
  const globalTypes = mod.globals.map((g) => g.valType);
  const typeStack: ValType[] = [];
  let wordToLocal: Int16Array | null = null;
  const getWordToLocal = (): Int16Array => (wordToLocal ??= buildWordToLocal(body));
  let stackWords = 0;
  let emittedCount = 0;
  let ip = block.headPc;
  let rel = block.entryRel;
  let bodyStartPc = block.headPc;
  let bodyEndPc = block.headPc;

  while (ip < block.endPc && rel <= pool.byteLength) {
    const opcode = codeBytes[ip]!;
    if (isEntryHeaderOp(emittedCount, opcode, allowLoopPrefix)) {
      const step = stepAnnotationCursor(codeBytes, 0, pool, ip, rel, enableRpn, block.endPc, mod.slots);
      bodyStartPc = step.nextIp; bodyEndPc = step.nextIp; ip = step.nextIp; rel = step.nextRel;
      continue;
    }
    if (closesBasicBlock(opcode, ip, block)) break;
    const exitPlan = emittedCount > 0 ? tryPlanTerminator(mod, block, pool, opcode, ip, rel, typeStack, stackWords, bodyStartPc, bodyEndPc) : null;
    if (exitPlan) return exitPlan;
    const rpnStart = rpnStartOffsetForOp(enableRpn, opcode, pool, rel);
    if (rpnStart >= 0) {
      if (!applyRpnPoolToTypeStack(pool, rpnStart, getWordToLocal(), body.localTypes, typeStack)) return null;
      const info = peekRpnExprInfo(pool, rpnStart);
      bodyEndPc = ip + info.codeBytes - 1; ip += info.codeBytes; rel = info.nextRel;
    } else {
      if (!applyPlainPoolOpType(mod.slots, body, pool, opcode, rel, globalTypes, typeStack, getWordToLocal)) return null;
      const step = stepAnnotationCursor(codeBytes, 0, pool, ip, rel, enableRpn, block.endPc, mod.slots);
      bodyEndPc = step.nextIp - 1; ip = step.nextIp; rel = step.nextRel;
    }
    stackWords = typeStack.reduce((acc, vt) => acc + valTypeWords(vt), 0);
    emittedCount += 1;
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
  allowLoopPrefix = false,
): Result<CompiledTrace, CompileError> {
  const enableRpn = options.enableRpn ?? true;
  const plan = planBasicBlockTrace(mod, block, enableRpn, allowLoopPrefix);
  if (!plan) return err("unsupported_opcode");
  const pool = mod.functions[block.funcIndex - mod.importedFuncCount]!.annotationPool;
  let startIp = block.headPc;
  let startRel = block.entryRel;
  while (startIp < plan.bodyStartPc) {
    const step = stepAnnotationCursor(mod.bytes, mod.codeSectionOffset, pool, startIp, startRel, enableRpn, block.endPc, mod.slots);
    startIp = step.nextIp;
    startRel = step.nextRel;
  }
  return buildTraceArtifact(mod, {
    kind: "block", exitKind: plan.exitKind, blockIndex: block.blockIndex, funcIndex: block.funcIndex,
    startRelHint: startRel, startPc: plan.bodyStartPc, endPc: plan.bodyEndPc, loopPc: block.headPc,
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
