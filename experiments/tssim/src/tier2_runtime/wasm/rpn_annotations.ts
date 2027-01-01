import { appendWordOp, loadWords, saturationWords, storeValWords, type WordSummary } from "./stack_effect.ts";
import { bindMac, I32_MAC, isMac, MAC_LAST } from "./mac.ts";
import type { ExecutionContext } from "../execution_context.ts";
import { bindNumericWords, bindSaturationWords } from "../numeric_ops.ts";
import type { MemoryTrap } from "../vmmio.ts";
import {
  NUMERIC_STACK_EFFECT,
  OP,
  VALTYPE_F32,
  VALTYPE_F64,
  VALTYPE_I32,
  VALTYPE_I64,
  type ValType,
} from "./opcodes.ts";

/**
 * Shared inline RPN expression annotation encoder & evaluator
 * strictly aligned with docs/components/tier2_runtime/rpn_expression.md
 * ({RPN_ExpressionEvaluation}, REQ-097 D, TEST-RPN-01..17):
 * - Covers ALL 136 arithmetic/comparison/conversion/saturating-truncation ops
 *   (`0x45..0xC4` + `0xFC 0..7`) with zero head-type or dispatch-reduction exclusions.
 * - Supports 1-word/2-word `local.get`, `i32`/`i64`/`f32`/`f64.const`, and stack-fed
 *   numeric heads (preserving raw IEEE-754 bit patterns).
 * - Headerless inline layout at current monotonic byte cursor `rel` (Plan B): no `has_rpn` flag,
 *   no `ANN_*` tag, no `rpn_ext` offset, no `contDelta`. All 18 specialized forms apply at elem 0.
 *   Standalone RPN-eligible ops encode as `[PUSH_* / OP, END_STACK, width]`.
 *   Terminators carry `u8 code_bytes` (split at 255B via `END_STACK`); trapping ops carry `u8 ip_delta`.
 * - Shared by Tier 2 Interpreter and Tier 3 JIT (`jit_compiler.md`).
 */
export const RPN_PUSH_L8 = 0x00;
export const RPN_PUSH_L16 = 0x01;
export const RPN_PUSH_W2_L8 = 0x02;
export const RPN_PUSH_W2_L16 = 0x03;
export const RPN_PUSH_I8 = 0x04;
export const RPN_PUSH_I32 = 0x05;
export const RPN_PUSH_I64_S8 = 0x06;
export const RPN_PUSH_I64 = 0x07;
export const RPN_PUSH_F32 = 0x08;
export const RPN_PUSH_F64 = 0x09;
export const RPN_END_STACK = 0x0a;
export const RPN_END_L8 = 0x0b;
export const RPN_END_L16 = 0x0c;
export const RPN_END_W2_L8 = 0x0d;
export const RPN_END_W2_L16 = 0x0e;
export const RPN_END_TEE = 0x0f;
export const RPN_END_W2_TEE = 0x10;
export const RPN_SPEC_BASE = 0x18;
const SAT_BASE = 0x31;
const NUM_BASE = 0x80;
const numericCode = (op: number) => NUM_BASE + op - OP.I32_EQZ;
export const isRpnSaturation = (code: number) => code >= SAT_BASE && code < SAT_BASE + 8;

export function isRpnLoadOpcode(opcode: number): boolean {
  return opcode >= OP.I32_LOAD && opcode <= OP.I64_LOAD32_U;
}

export function isRpnStoreOpcode(opcode: number): boolean {
  return opcode >= OP.I32_STORE && opcode <= OP.I64_STORE32;
}

export function isRpnMemOpcode(opcode: number): boolean {
  return opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32;
}

type OffsetBytes = 0 | 1 | 4;
type MemoryKind = "load" | "store" | "end";
interface MemoryForm {
  readonly kind: MemoryKind;
  readonly width: OffsetBytes;
  readonly op?: number; // absent for the generic form with inline Wasm opcode
}

export const RPN_MAX_ELEMENTS = 64;
const RPN_MAX_COVERED = 254;
const RPN_MAX_CODE_BYTES = 255;

export type RpnOperandKind = "L" | "I" | "T";
export type RpnDestKind = "T" | "L" | "VM";

export interface RpnSpecForm {
  readonly index: number;
  readonly code: number;
  readonly binopK: number;
  readonly lhs: RpnOperandKind;
  readonly rhs: RpnOperandKind;
  readonly dst: RpnDestKind;
}

export const RPN_BINOP_OPCODES: readonly number[] = [
  OP.I32_ADD, OP.I32_SUB, OP.I32_MUL, OP.I32_DIV_S, OP.I32_DIV_U,
  OP.I32_REM_S, OP.I32_REM_U, OP.I32_AND, OP.I32_OR, OP.I32_XOR,
  OP.I32_SHL, OP.I32_SHR_S, OP.I32_SHR_U, OP.I32_ROTL, OP.I32_ROTR,
  OP.I32_EQ, OP.I32_NE, OP.I32_LT_S, OP.I32_LT_U, OP.I32_GT_S,
  OP.I32_GT_U, OP.I32_LE_S, OP.I32_LE_U, OP.I32_GE_S, OP.I32_GE_U,
];

export const RPN_UNOP_OPCODES: readonly number[] = [OP.I32_EQZ, OP.I32_CLZ, OP.I32_CTZ, OP.I32_POPCNT];

const BINOP_INDEX_BY_OP: Int8Array = (() => {
  const t = new Int8Array(256).fill(-1);
  for (let k = 0; k < RPN_BINOP_OPCODES.length; k += 1) t[RPN_BINOP_OPCODES[k]!] = k;
  return t;
})();

const UNOP_INDEX_BY_OP: Int8Array = (() => {
  const t = new Int8Array(256).fill(-1);
  for (let k = 0; k < RPN_UNOP_OPCODES.length; k += 1) t[RPN_UNOP_OPCODES[k]!] = k;
  return t;
})();

const TRAPPING_NUMERIC_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  const ops = [
    OP.I32_DIV_S, OP.I32_DIV_U, OP.I32_REM_S, OP.I32_REM_U,
    OP.I64_DIV_S, OP.I64_DIV_U, OP.I64_REM_S, OP.I64_REM_U,
    OP.I32_TRUNC_F32_S, OP.I32_TRUNC_F32_U, OP.I32_TRUNC_F64_S, OP.I32_TRUNC_F64_U,
    OP.I64_TRUNC_F32_S, OP.I64_TRUNC_F32_U, OP.I64_TRUNC_F64_S, OP.I64_TRUNC_F64_U,
  ];
  for (const op of ops) t[op] = 1;
  return t;
})();

const UNARY_NUMERIC_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  t[OP.I32_EQZ] = 1;
  t[OP.I64_EQZ] = 1;
  for (let op = OP.I32_CLZ; op <= OP.I32_POPCNT; op += 1) t[op] = 1;
  for (let op = OP.I64_CLZ; op <= OP.I64_POPCNT; op += 1) t[op] = 1;
  for (let op = OP.F32_ABS; op <= OP.F32_SQRT; op += 1) t[op] = 1;
  for (let op = OP.F64_ABS; op <= OP.F64_SQRT; op += 1) t[op] = 1;
  for (let op = OP.I32_WRAP_I64; op <= OP.I64_EXTEND32_S; op += 1) t[op] = 1;
  return t;
})();

export function isTrappingNumericOp(opcode: number): boolean {
  return TRAPPING_NUMERIC_MASK[opcode] === 1;
}

export function isNumericOrSatOp(opcode: number, imm0: number): boolean {
  if (opcode === OP.PREFIX_FC) return imm0 >= 0 && imm0 <= 7;
  return NUMERIC_STACK_EFFECT[opcode] !== 0xff;
}

export function numericArity(opcode: number): 1 | 2 {
  return UNARY_NUMERIC_MASK[opcode] === 1 ? 1 : 2;
}

function numericOpEffect(opcode: number, imm0: number): { readonly args: 1 | 2; readonly argWords: 1 | 2; readonly pushWords: 1 | 2 } {
  const eff = opcode === OP.PREFIX_FC ? saturationWords(imm0) : NUMERIC_STACK_EFFECT[opcode]!;
  const args = opcode === OP.PREFIX_FC ? 1 : numericArity(opcode);
  const popWords = eff >>> 4;
  return { args, argWords: (popWords / args) as 1 | 2, pushWords: (eff & 0xf) as 1 | 2 };
}

function isI32ResultOp(opcode: number): boolean {
  return (
    (opcode >= OP.I32_EQZ && opcode <= OP.I32_GE_U) ||
    (opcode >= OP.I32_CLZ && opcode <= OP.I32_ROTR) ||
    (opcode >= OP.I64_EQZ && opcode <= OP.F64_GE) ||
    (opcode >= OP.I32_WRAP_I64 && opcode <= OP.I32_TRUNC_F64_U) ||
    opcode === OP.I32_REINTERPRET_F32 ||
    opcode === OP.I32_EXTEND8_S ||
    opcode === OP.I32_EXTEND16_S
  );
}

const SPEC_DEFS: readonly (readonly [number, RpnOperandKind, RpnOperandKind, RpnDestKind])[] = [
  [2, "L", "L", "T"],   // 0: mul(L, L) -> T
  [11, "T", "I", "T"],  // 1: shr_s(T, I) -> T
  [0, "L", "I", "T"],   // 2: add(L, I) -> T
  [0, "L", "I", "VM"],  // 3: add(L, I) -> VM
  [0, "L", "L", "T"],   // 4: add(L, L) -> T
  [0, "T", "I", "T"],   // 5: add(T, I) -> T
  [0, "T", "I", "VM"],  // 6: add(T, I) -> VM
  [2, "L", "I", "T"],   // 7: mul(L, I) -> T
  [12, "T", "I", "T"],  // 8: shr_u(T, I) -> T
  [11, "T", "I", "VM"], // 9: shr_s(T, I) -> VM
  [12, "T", "I", "VM"], // 10: shr_u(T, I) -> VM
  [16, "T", "I", "T"],  // 11: ne(T, I) -> T
  [17, "L", "L", "T"],  // 12: lt_s(L, L) -> T
  [12, "L", "I", "T"],  // 13: shr_u(L, I) -> T
  [10, "L", "I", "T"],  // 14: shl(L, I) -> T
  [16, "T", "I", "VM"], // 15: ne(T, I) -> VM
  [0, "L", "I", "L"],   // 16: add(L, I) -> L
  [0, "T", "L", "L"],   // 17: add(T, L) -> L
];

export const RPN_SPEC_FORMS: readonly RpnSpecForm[] = SPEC_DEFS.map(([binopK, lhs, rhs, dst], index) => ({
  index,
  code: RPN_SPEC_BASE + index,
  binopK,
  lhs,
  rhs,
  dst,
}));

const SPEC_VM_TWIN: Readonly<Record<number, number>> = {
  [RPN_SPEC_BASE + 1]: RPN_SPEC_BASE + 9,   // shr_s(T, I) -> VM
  [RPN_SPEC_BASE + 2]: RPN_SPEC_BASE + 3,   // add(L, I) -> VM
  [RPN_SPEC_BASE + 5]: RPN_SPEC_BASE + 6,   // add(T, I) -> VM
  [RPN_SPEC_BASE + 8]: RPN_SPEC_BASE + 10,  // shr_u(T, I) -> VM
  [RPN_SPEC_BASE + 11]: RPN_SPEC_BASE + 15, // ne(T, I) -> VM
};

function findSpecForm(binopK: number, lhs: RpnOperandKind, rhs: RpnOperandKind, dst: RpnDestKind): RpnSpecForm | null {
  for (const s of RPN_SPEC_FORMS) {
    if (s.binopK === binopK && s.lhs === lhs && s.rhs === rhs && s.dst === dst) return s;
  }
  return null;
}

function popcnt32(x: number): number {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

function ctz32(x: number): number {
  const v = x | 0;
  return v === 0 ? 32 : 31 - Math.clz32(v & -v);
}

const BINOP_FUNCS: readonly ((a: number, b: number) => number)[] = [
  (a, b) => (a + b) | 0,
  (a, b) => (a - b) | 0,
  (a, b) => Math.imul(a, b),
  (a, b) => Math.trunc(a / b) | 0,
  (a, b) => (((a >>> 0) / (b >>> 0)) >>> 0) | 0,
  (a, b) => (a % b) | 0,
  (a, b) => (((a >>> 0) % (b >>> 0)) >>> 0) | 0,
  (a, b) => a & b,
  (a, b) => a | b,
  (a, b) => a ^ b,
  (a, b) => a << (b & 31),
  (a, b) => a >> (b & 31),
  (a, b) => (a >>> (b & 31)) | 0,
  (a, b) => { const s = b & 31; return (((a >>> 0) << s) | ((a >>> 0) >>> ((32 - s) & 31))) | 0; },
  (a, b) => { const s = b & 31; return (((a >>> 0) >>> s) | ((a >>> 0) << ((32 - s) & 31))) | 0; },
  (a, b) => (a === b ? 1 : 0),
  (a, b) => (a !== b ? 1 : 0),
  (a, b) => (a < b ? 1 : 0),
  (a, b) => ((a >>> 0) < (b >>> 0) ? 1 : 0),
  (a, b) => (a > b ? 1 : 0),
  (a, b) => ((a >>> 0) > (b >>> 0) ? 1 : 0),
  (a, b) => (a <= b ? 1 : 0),
  (a, b) => ((a >>> 0) <= (b >>> 0) ? 1 : 0),
  (a, b) => (a >= b ? 1 : 0),
  (a, b) => ((a >>> 0) >= (b >>> 0) ? 1 : 0),
];

const UNOP_FUNCS: readonly ((a: number) => number)[] = [
  (a) => (a === 0 ? 1 : 0),
  (a) => Math.clz32(a),
  (a) => ctz32(a),
  (a) => popcnt32(a),
];

export type RpnTrapKind = "div_zero" | "int_overflow" | "invalid_conversion" | "oob_access" | "owner_mismatch" | "no_memory";

type RpnMemoryContext = Pick<ExecutionContext, "memory" | "mod" | "ip" | "caller_task_id">;

export interface RpnEvalHooks {
  onDispatch?: () => void;
  onStackPush?: () => void;
  onStackPop?: () => void;
}

export interface RpnEvalState {
  trap: number; // 0=ok, 1=div_zero, 2=int_overflow, 3=invalid_conversion, 4=oob_access, 5=owner_mismatch, 6=no_memory
  trapMemErr: MemoryTrap | null;
  trapAddr: number;
  nextRel: number;
  codeBytes: number;
  ipDelta: number;
  sp: number;
}

class ByteWriter {
  private readonly out: number[] = [];
  u8(v: number): void { this.out.push(v & 0xff); }
  i8(v: number): void { this.out.push(v & 0xff); }
  u16(v: number): void { this.out.push(v & 0xff, (v >>> 8) & 0xff); }
  i16(v: number): void { const u = v & 0xffff; this.out.push(u & 0xff, (u >>> 8) & 0xff); }
  i32(v: number): void {
    const u = v >>> 0;
    this.out.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
  }
  u64(v: bigint): void {
    const u = BigInt.asUintN(64, v);
    this.i32(Number(u & 0xffff_ffffn));
    this.i32(Number(u >> 32n));
  }
  get length(): number { return this.out.length; }
  snapshot(): number[] { return this.out.slice(); }
}

interface RpnOperand {
  readonly kind: RpnOperandKind;
  readonly words: 1 | 2;
  readonly isI32: boolean;
  readonly isF32: boolean;
  readonly isF64: boolean;
  readonly value: number; // local word offset, i32 immediate, or float opcode displacement
  readonly bigValue: bigint;
}

function writeI64Operand(w: ByteWriter, value: bigint): void {
  if (value >= -128n && value <= 127n) {
    w.u8(RPN_PUSH_I64_S8);
    w.i8(Number(value));
  } else {
    w.u8(RPN_PUSH_I64);
    w.u64(value);
  }
}

function writePushOperand(w: ByteWriter, opnd: RpnOperand): void {
  if (opnd.kind === "L") {
    if (opnd.words === 2) {
      if (opnd.value <= 255) { w.u8(RPN_PUSH_W2_L8); w.u8(opnd.value); }
      else { w.u8(RPN_PUSH_W2_L16); w.u16(opnd.value); }
    } else if (opnd.value <= 255) { w.u8(RPN_PUSH_L8); w.u8(opnd.value); }
    else { w.u8(RPN_PUSH_L16); w.u16(opnd.value); }
    return;
  }
  if (opnd.kind === "I") {
    if (opnd.isF32) { w.u8(RPN_PUSH_F32); w.u8(opnd.value); }
    else if (opnd.isF64) { w.u8(RPN_PUSH_F64); w.u8(opnd.value); }
    else if (opnd.words === 2) writeI64Operand(w, opnd.bigValue);
    else if (opnd.value >= -128 && opnd.value <= 127) { w.u8(RPN_PUSH_I8); w.i8(opnd.value); }
    else { w.u8(RPN_PUSH_I32); w.i32(opnd.value); }
  }
}

function writeSpecOperand(w: ByteWriter, opnd: RpnOperand): void {
  if (opnd.kind === "L") w.u16(opnd.value);
  else if (opnd.kind === "I") w.i32(opnd.value);
}

function writeEndLocal(w: ByteWriter, dstWord: number, words: 1 | 2, codeBytes: number): void {
  if (words === 2) {
    if (dstWord <= 255) { w.u8(RPN_END_W2_L8); w.u8(dstWord); }
    else { w.u8(RPN_END_W2_L16); w.u16(dstWord); }
  } else if (dstWord <= 255) { w.u8(RPN_END_L8); w.u8(dstWord); }
  else { w.u8(RPN_END_L16); w.u16(dstWord); }
  w.u8(codeBytes);
}

export interface RpnBuildStats {
  exprCount: number;
  endLocalCount: number;
  endStackCount: number;
  stackTailCount: number;
  skippedInsns: number;
  specCounts: Uint32Array;
}

export interface RpnOpDescriptor {
  readonly pc: number;
  readonly width: number;
  readonly opcode: number;
  readonly imm0: number;
  readonly imm1?: number;
  readonly immBig: bigint;
}

export interface RpnExprMatch {
  readonly bytes: readonly number[];
  readonly covered: number;
  readonly codeBytes: number;
  readonly kind: "end_local" | "end_stack" | "stack_tail" | "end_store";
  readonly specCounts: readonly number[];
}

interface CandidateState {
  readonly stack: RpnOperand[];
  readonly writer: ByteWriter;
  elemCount: number;
  tempDepth: number;
  maxTempDepth: number;
  hasArith: boolean;
  hasMem: boolean;
  lastSpecCode: number;
  lastSpecBytePos: number;
}

function tempOperand(words: 1 | 2, isI32: boolean): RpnOperand {
  return { kind: "T", words, isI32, isF32: false, isF64: false, value: 0, bigValue: 0n };
}

function makePushOperand(op: RpnOpDescriptor, headPc: number, localTypes: readonly ValType[], localOffsets: Uint16Array): RpnOperand | null {
  if (op.opcode === OP.LOCAL_GET) {
    const vt = localTypes[op.imm0];
    if (vt === undefined) return null;
    const isW2 = vt === VALTYPE_I64 || vt === VALTYPE_F64;
    return { kind: "L", words: isW2 ? 2 : 1, isI32: vt === VALTYPE_I32, isF32: vt === VALTYPE_F32, isF64: vt === VALTYPE_F64, value: localOffsets[op.imm0]!, bigValue: 0n };
  }
  if (op.opcode === OP.I32_CONST) return { kind: "I", words: 1, isI32: true, isF32: false, isF64: false, value: op.imm0 | 0, bigValue: 0n };
  if (op.opcode === OP.F32_CONST) return { kind: "I", words: 1, isI32: false, isF32: true, isF64: false, value: op.pc - headPc, bigValue: 0n };
  if (op.opcode === OP.I64_CONST) return { kind: "I", words: 2, isI32: false, isF32: false, isF64: false, value: 0, bigValue: op.immBig };
  if (op.opcode === OP.F64_CONST) return { kind: "I", words: 2, isI32: false, isF32: false, isF64: true, value: op.pc - headPc, bigValue: 0n };
  return null;
}

function isLocalSet(op: RpnOpDescriptor, localTypes: readonly ValType[]): boolean {
  return op.opcode === OP.LOCAL_SET && localTypes[op.imm0] !== undefined;
}

function isLocalTee(op: RpnOpDescriptor, localTypes: readonly ValType[]): boolean {
  return op.opcode === OP.LOCAL_TEE && localTypes[op.imm0] !== undefined;
}

function flushPendingPrefix(st: CandidateState, limit: number): void {
  for (let i = 0; i < limit; i += 1) {
    const item = st.stack[i]!;
    if (item.kind !== "T") {
      writePushOperand(st.writer, item);
      st.elemCount += 1;
      st.tempDepth += item.words;
      if (st.tempDepth > st.maxTempDepth) st.maxTempDepth = st.tempDepth;
      st.stack[i] = tempOperand(item.words, item.isI32);
    }
  }
}

function pushOneIfPending(st: CandidateState, opnd: RpnOperand): void {
  if (opnd.kind === "T") return;
  writePushOperand(st.writer, opnd);
  st.elemCount += 1;
  st.tempDepth += opnd.words;
  if (st.tempDepth > st.maxTempDepth) st.maxTempDepth = st.tempDepth;
}

function emitBinopStep(st: CandidateState, binopK: number, lhs: RpnOperand, rhs: RpnOperand, ipDelta: number): void {
  const canSpec = lhs.isI32 && rhs.isI32;
  const spec = canSpec ? findSpecForm(binopK, lhs.kind, rhs.kind, "T") : null;
  if (spec) {
    st.lastSpecBytePos = st.writer.length;
    st.lastSpecCode = spec.code;
    st.writer.u8(spec.code);
    writeSpecOperand(st.writer, lhs);
    writeSpecOperand(st.writer, rhs);
    st.elemCount += 1;
    if (lhs.kind !== "T" && rhs.kind !== "T") st.tempDepth += 1;
  } else {
    st.lastSpecCode = -1;
    pushOneIfPending(st, lhs);
    pushOneIfPending(st, rhs);
    st.writer.u8(numericCode(RPN_BINOP_OPCODES[binopK]!));
    if (binopK >= 3 && binopK <= 6) st.writer.u8(ipDelta);
    st.elemCount += 1;
    st.tempDepth = Math.max(0, st.tempDepth - 1);
  }
  if (st.tempDepth > st.maxTempDepth) st.maxTempDepth = st.tempDepth;
  st.stack.push(tempOperand(1, true));
  st.hasArith = true;
}

function emitGenericNumeric(st: CandidateState, op: RpnOpDescriptor, ipDelta: number): boolean {
  const eff = numericOpEffect(op.opcode, op.imm0);
  const popRhs = st.stack.pop() ?? tempOperand(eff.argWords, false);
  const popLhs = eff.args === 2 ? (st.stack.pop() ?? tempOperand(eff.argWords, false)) : null;
  flushPendingPrefix(st, st.stack.length);
  if (popLhs) pushOneIfPending(st, popLhs);
  pushOneIfPending(st, popRhs);
  st.lastSpecCode = -1;
  if (op.opcode === OP.PREFIX_FC) {
    st.writer.u8(SAT_BASE + op.imm0);
  } else {
    st.writer.u8(numericCode(op.opcode));
    if (isTrappingNumericOp(op.opcode)) st.writer.u8(ipDelta);
  }
  st.elemCount += 1;
  st.tempDepth = Math.max(0, st.tempDepth - eff.args * eff.argWords) + eff.pushWords;
  if (st.tempDepth > st.maxTempDepth) st.maxTempDepth = st.tempDepth;
  st.stack.push(tempOperand(eff.pushWords, op.opcode === OP.PREFIX_FC ? eff.pushWords === 1 : isI32ResultOp(op.opcode)));
  st.hasArith = true;
  return true;
}

function tryEmitLocalSetSpec(
  st: CandidateState,
  binopK: number,
  dstWord: number,
  codeBytes: number,
  maxValueStack: number,
): number[] | null {
  if (st.stack.length !== 2) return null;
  const rhs = st.stack[1]!;
  const lhs = st.stack[0]!;
  if (!lhs.isI32 || !rhs.isI32) return null;
  const spec = findSpecForm(binopK, lhs.kind, rhs.kind, "L");
  if (!spec) return null;
  if (st.elemCount + 1 > RPN_MAX_ELEMENTS || st.maxTempDepth > maxValueStack) return null;
  const w = new ByteWriter();
  w.u8(spec.code);
  writeSpecOperand(w, lhs);
  writeSpecOperand(w, rhs);
  w.u16(dstWord);
  w.u8(codeBytes);
  return w.snapshot();
}

function loadResultInfo(opcode: number): { readonly words: 1 | 2; readonly isI32: boolean } {
  const isI32 = opcode === OP.I32_LOAD || (opcode >= OP.I32_LOAD8_S && opcode <= OP.I32_LOAD16_U);
  return { words: loadWords(opcode), isI32 };
}

function writeMem(w: ByteWriter, op: RpnOpDescriptor, ipDelta: number, kind: MemoryKind): void {
  const offset = op.imm1 ?? 0;
  const width = offset === 0 ? 0 : offset <= 255 ? 1 : 4;
  const code = memoryCode(kind, width, op.opcode);
  w.u8(code);
  if (RPN_LAYOUT[code]!.memory!.op === undefined) w.u8(op.opcode);
  if (width === 1) w.u8(offset);
  if (width === 4) w.i32(offset);
  w.u8(ipDelta);
}

function emitMemLoadElem(st: CandidateState, op: RpnOpDescriptor, ipDelta: number): void {
  const addr = st.stack.pop() ?? tempOperand(1, true);
  flushPendingPrefix(st, st.stack.length);
  pushOneIfPending(st, addr);
  st.lastSpecCode = -1;
  writeMem(st.writer, op, ipDelta, "load");
  st.elemCount += 1;
  const info = loadResultInfo(op.opcode);
  st.tempDepth = Math.max(0, st.tempDepth - 1) + info.words;
  if (st.tempDepth > st.maxTempDepth) st.maxTempDepth = st.tempDepth;
  st.stack.push(tempOperand(info.words, info.isI32));
  st.hasMem = true;
}

function emitMemStoreElem(st: CandidateState, op: RpnOpDescriptor, ipDelta: number, codeBytes: number): { readonly terminated: boolean } {
  const vw = storeValWords(op.opcode);
  const val = st.stack.pop() ?? tempOperand(vw, false);
  const addr = st.stack.pop() ?? tempOperand(1, true);
  flushPendingPrefix(st, st.stack.length);
  pushOneIfPending(st, addr);
  pushOneIfPending(st, val);
  st.lastSpecCode = -1;
  const isEnd = st.stack.length === 0;
  writeMem(st.writer, op, ipDelta, isEnd ? "end" : "store");
  if (isEnd) st.writer.u8(codeBytes);
  st.elemCount += 1;
  st.tempDepth = Math.max(0, st.tempDepth - 1 - vw);
  st.hasMem = true;
  return { terminated: isEnd };
}

function tryFinalizeStack(st: CandidateState, codeBytes: number, maxValueStack: number): {
  readonly bytes: number[];
  readonly isTail: boolean;
} | null {
  if ((!st.hasArith && !st.hasMem) || st.stack.length === 0 || st.maxTempDepth > maxValueStack) return null;
  const twinCode = SPEC_VM_TWIN[st.lastSpecCode];
  if (twinCode !== undefined && st.stack.length === 1 && st.lastSpecBytePos >= 0 && st.stack[0]!.kind === "T") {
    const patched = st.writer.snapshot();
    patched[st.lastSpecBytePos] = twinCode;
    return { bytes: [...patched, codeBytes & 0xff], isTail: true };
  }
  const cloned = new ByteWriter();
  for (const b of st.writer.snapshot()) cloned.u8(b);
  let elems = st.elemCount;
  let depth = st.tempDepth;
  let maxDepth = st.maxTempDepth;
  for (const item of st.stack) {
    if (item.kind !== "T") {
      writePushOperand(cloned, item);
      elems += 1;
      depth += item.words;
      if (depth > maxDepth) maxDepth = depth;
    }
  }
  if (elems + 1 > RPN_MAX_ELEMENTS || maxDepth > maxValueStack) return null;
  cloned.u8(RPN_END_STACK);
  cloned.u8(codeBytes);
  return { bytes: cloned.snapshot(), isTail: false };
}

function isBlockBoundary(pc: number, blockHeads: readonly number[], headCursor: { i: number }): boolean {
  while (headCursor.i < blockHeads.length && blockHeads[headCursor.i]! < pc) headCursor.i += 1;
  return headCursor.i < blockHeads.length && blockHeads[headCursor.i] === pc;
}

interface BestMatch {
  readonly bytes: number[];
  readonly covered: number;
  readonly codeBytes: number;
  readonly elemCount: number;
  readonly kind: "end_local" | "end_stack" | "stack_tail" | "end_store";
  readonly specCounts: number[];
}

function specElemExtraBytes(spec: RpnSpecForm): number {
  let n = 0;
  if (spec.lhs === "L") n += 2;
  else if (spec.lhs === "I") n += 4;
  if (spec.rhs === "L") n += 2;
  else if (spec.rhs === "I") n += 4;
  if (spec.dst === "L") return n + 3;
  return spec.dst === "VM" ? n + 1 : n;
}

// A compile-time definition for native backends. TS materializes the metadata
// for the Loader and JIT. The evaluator only indexes the bound handler table.
interface ElementLayout {
  readonly base: number;
  readonly bytes: number;
  readonly flow: "next" | "exit" | "chain" | "reserved";
  readonly chain?: number;
  readonly memory?: MemoryForm;
  readonly numeric?: number;
  readonly saturation?: number;
  readonly spec?: RpnSpecForm;
}

const directStores = [OP.I32_STORE, OP.I64_STORE, OP.I32_STORE8, OP.I32_STORE16] as const;
function memoryCode(kind: MemoryKind, width: OffsetBytes, op?: number): number {
  if (op !== undefined && width !== 4) {
    if (kind === "load" && op <= OP.I32_LOAD16_U) return 0x58 + 2 * (op - OP.I32_LOAD) + width;
    const slot = directStores.findIndex(x => x === op);
    if (slot >= 0) return 0x68 + 6 * slot + 3 * width + Number(kind === "end");
  }
  const start = width === 0 ? 0x39 : width === 1 ? 0x3d : 0x41;
  return start + (kind === "load" ? 0 : kind === "store" ? 1 : 2);
}

function defineMemory(put: (d: ElementLayout) => void): void {
  const add = (kind: MemoryKind, width: OffsetBytes, op?: number) => {
    const base = memoryCode(kind, width, op);
    const bytes = 2 + width + Number(op === undefined) + Number(kind === "end");
    const memory = { kind, width, op };
    if (kind === "end") put({ base, bytes, memory, flow: "exit", chain: base + 1 });
    else put({ base, bytes, memory, flow: "next" });
  };
  for (const width of [0, 1, 4] as const) {
    add("load", width); add("store", width); add("end", width);
    if (width === 4) continue;
    for (let op = OP.I32_LOAD; op <= OP.I32_LOAD16_U; op++) add("load", width, op);
    for (const op of directStores) { add("store", width, op); add("end", width, op); }
  }
}

export const RPN_LAYOUT: readonly ElementLayout[] = (() => {
  const table: ElementLayout[] = [];
  const register = (code: number, d: ElementLayout): void => {
    if (table[code]) throw new Error("Duplicate RPN opcode " + code);
    table[code] = Object.freeze(d);
  };
  const put = (d: ElementLayout): void => {
    register(d.base, d);
    if (d.chain !== undefined) register(d.chain, { ...d, flow: "chain" });
  };
  [2, 3, 2, 3, 2, 5, 2, 9, 2, 2].forEach((bytes, base) => put({ base, bytes, flow: "next" }));
  [2, 3, 4, 3, 4, 4, 4].forEach((bytes, i) =>
    put({ base: RPN_END_STACK + i, bytes, flow: "exit", chain: 0x11 + i }));
  let chain = 0x2a;
  for (const spec of RPN_SPEC_FORMS) {
    const layout = { base: spec.code, bytes: 1 + specElemExtraBytes(spec), spec };
    if (spec.dst === "T") put({ ...layout, flow: "next" });
    else put({ ...layout, flow: "exit", chain: chain++ });
  }
  for (let saturation = 0; saturation < 8; saturation++)
    put({ base: SAT_BASE + saturation, bytes: 1, flow: "next", saturation });
  defineMemory(put);
  put({ base: 0x45, bytes: 1, flow: "reserved" });
  for (let base = I32_MAC; base <= MAC_LAST; base += 2)
    put({ base, bytes: 8, flow: "exit", chain: base + 1 });
  for (let numeric = OP.I32_EQZ; numeric <= OP.I64_EXTEND32_S; numeric++)
    put({ base: numericCode(numeric), bytes: 1 + Number(isTrappingNumericOp(numeric)), numeric, flow: "next" });
  if (Object.keys(table).length !== 256 || table.length !== 256) throw new Error("Incomplete RPN layout");
  return Object.freeze(table);
})();

export function chainedOpcode(code: number): number {
  const d = RPN_LAYOUT[code]!;
  if (d.flow !== "exit" || d.chain === undefined) throw new Error("Expected RPN terminator");
  return d.chain;
}

function scanElemStats(pool: readonly number[]): { readonly specs: number[]; readonly elems: number } {
  const specs: number[] = [];
  let elems = 0;
  for (let cur = 0; cur < pool.length; ) {
    const d = RPN_LAYOUT[pool[cur]!]!;
    if (d.spec) specs.push(d.spec.index);
    elems++;
    cur += d.bytes;
  }
  return { specs, elems };
}

function makeMatch(bytes: number[], covered: number, codeBytes: number, kind: BestMatch["kind"]): BestMatch {
  const st = scanElemStats(bytes);
  return { bytes, covered, codeBytes, elemCount: st.elems, kind, specCounts: st.specs };
}

function tryFinishLocalSet(st: CandidateState, dstWord: number, dstWords: 1 | 2, covered: number, codeBytes: number, maxValueStack: number): BestMatch | null {
  if ((!st.hasArith && !st.hasMem) || st.stack.length !== 1 || st.maxTempDepth > maxValueStack) return null;
  const top = st.stack[0]!;
  if (top.kind !== "T") {
    writePushOperand(st.writer, top);
    st.elemCount += 1;
    st.maxTempDepth = Math.max(st.maxTempDepth, st.tempDepth + top.words);
  }
  if (st.elemCount + 1 > RPN_MAX_ELEMENTS || st.maxTempDepth > maxValueStack) return null;
  writeEndLocal(st.writer, dstWord, dstWords, codeBytes);
  return makeMatch(st.writer.snapshot(), covered, codeBytes, "end_local");
}

function stepBinopOp(
  ops: readonly RpnOpDescriptor[],
  rel: number,
  headRel: number,
  binopK: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  st: CandidateState,
  maxValueStack: number,
): BestMatch | "continue" {
  const headPc = ops[headRel]!.pc;
  const nextOp = ops[rel + 1];
  if (nextOp && isLocalSet(nextOp, localTypes) && localTypes[nextOp.imm0] === VALTYPE_I32 && st.stack.length === 2) {
    const codeBytes = nextOp.pc + nextOp.width - headPc;
    if (codeBytes <= RPN_MAX_CODE_BYTES) {
      const specEnd = tryEmitLocalSetSpec(st, binopK, localOffsets[nextOp.imm0]!, codeBytes, maxValueStack);
      if (specEnd) {
        return makeMatch([...st.writer.snapshot(), ...specEnd], rel - headRel + 2, codeBytes, "end_local");
      }
    }
  }
  const rhs = st.stack.pop() ?? tempOperand(1, true);
  const lhs = st.stack.pop() ?? tempOperand(1, true);
  flushPendingPrefix(st, st.stack.length);
  emitBinopStep(st, binopK, lhs, rhs, ops[rel]!.pc - headPc);
  return "continue";
}

function stepArithmeticOp(
  ops: readonly RpnOpDescriptor[],
  rel: number,
  headRel: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  st: CandidateState,
  maxValueStack: number,
): BestMatch | "continue" | "stop" {
  const op = ops[rel]!;
  if (!isNumericOrSatOp(op.opcode, op.imm0)) return "stop";
  const eff = numericOpEffect(op.opcode, op.imm0);
  if (st.stack.length + eff.pushWords > RPN_MAX_ELEMENTS || st.elemCount + 4 >= RPN_MAX_ELEMENTS) return "stop";
  const unopK = UNOP_INDEX_BY_OP[op.opcode]!;
  if (unopK >= 0) {
    const operand = st.stack.pop() ?? tempOperand(1, true);
    flushPendingPrefix(st, st.stack.length);
    pushOneIfPending(st, operand);
    st.lastSpecCode = -1;
    st.writer.u8(numericCode(op.opcode));
    st.elemCount += 1;
    st.stack.push(tempOperand(1, true));
    st.hasArith = true;
    return "continue";
  }
  const binopK = BINOP_INDEX_BY_OP[op.opcode]!;
  if (binopK >= 0) return stepBinopOp(ops, rel, headRel, binopK, localTypes, localOffsets, st, maxValueStack);
  return emitGenericNumeric(st, op, op.pc - ops[headRel]!.pc) ? "continue" : "stop";
}

function tryFinishLocalTee(st: CandidateState, dstWord: number, dstWords: 1 | 2, covered: number, codeBytes: number, maxValueStack: number): BestMatch | null {
  if ((!st.hasArith && !st.hasMem) || st.stack.length !== 1 || st.maxTempDepth > maxValueStack) return null;
  const top = st.stack[0]!;
  if (top.kind !== "T") {
    writePushOperand(st.writer, top);
    st.elemCount += 1;
    st.maxTempDepth = Math.max(st.maxTempDepth, st.tempDepth + top.words);
  }
  if (st.elemCount + 1 > RPN_MAX_ELEMENTS || st.maxTempDepth > maxValueStack) return null;
  st.writer.u8(dstWords === 2 ? RPN_END_W2_TEE : RPN_END_TEE);
  st.writer.u16(dstWord);
  st.writer.u8(codeBytes);
  return makeMatch(st.writer.snapshot(), covered, codeBytes, "end_local");
}

function advanceMemScanOp(
  op: RpnOpDescriptor,
  headPc: number,
  covered: number,
  codeBytes: number,
  st: CandidateState,
  maxValueStack: number,
): { readonly stop: boolean; readonly best: BestMatch | null } {
  if (st.elemCount + 4 >= RPN_MAX_ELEMENTS) return { stop: true, best: null };
  if (isRpnLoadOpcode(op.opcode)) {
    emitMemLoadElem(st, op, op.pc - headPc);
    if (st.maxTempDepth > maxValueStack) return { stop: true, best: null };
    if (covered < 2) return { stop: false, best: null };
    const snap = tryFinalizeStack(st, codeBytes, maxValueStack);
    return { stop: false, best: snap ? makeMatch(snap.bytes, covered, codeBytes, "end_stack") : null };
  }
  const res = emitMemStoreElem(st, op, op.pc - headPc, codeBytes);
  if (st.maxTempDepth > maxValueStack) return { stop: true, best: null };
  if (!res.terminated) return { stop: false, best: null };
  return { stop: true, best: covered >= 2 ? makeMatch(st.writer.snapshot(), covered, codeBytes, "end_store") : null };
}

function advanceScanOp(
  ops: readonly RpnOpDescriptor[],
  rel: number,
  headRel: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  st: CandidateState,
  maxValueStack: number,
): { readonly stop: boolean; readonly best: BestMatch | null } {
  const op = ops[rel]!;
  const covered = rel - headRel + 1;
  const codeBytes = op.pc + op.width - ops[headRel]!.pc;
  if (codeBytes > RPN_MAX_CODE_BYTES) return { stop: true, best: null };
  const pushed = makePushOperand(op, ops[headRel]!.pc, localTypes, localOffsets);
  if (pushed !== null) {
    st.stack.push(pushed);
    return { stop: false, best: null };
  }
  if (isLocalSet(op, localTypes)) {
    const dstVt = localTypes[op.imm0]!;
    const dstWords: 1 | 2 = dstVt === VALTYPE_I64 || dstVt === VALTYPE_F64 ? 2 : 1;
    return { stop: true, best: tryFinishLocalSet(st, localOffsets[op.imm0]!, dstWords, covered, codeBytes, maxValueStack) };
  }
  if (isLocalTee(op, localTypes)) {
    const dstVt = localTypes[op.imm0]!;
    const dstWords: 1 | 2 = dstVt === VALTYPE_I64 || dstVt === VALTYPE_F64 ? 2 : 1;
    return { stop: true, best: tryFinishLocalTee(st, localOffsets[op.imm0]!, dstWords, covered, codeBytes, maxValueStack) };
  }
  if (isRpnMemOpcode(op.opcode)) return advanceMemScanOp(op, ops[headRel]!.pc, covered, codeBytes, st, maxValueStack);
  const stepRes = stepArithmeticOp(ops, rel, headRel, localTypes, localOffsets, st, maxValueStack);
  if (stepRes === "stop") return { stop: true, best: null };
  if (stepRes !== "continue") return { stop: true, best: stepRes };
  if (st.maxTempDepth > maxValueStack) return { stop: true, best: null };
  const snap = tryFinalizeStack(st, codeBytes, maxValueStack);
  if (!snap) return { stop: false, best: null };
  return { stop: false, best: makeMatch(snap.bytes, covered, codeBytes, snap.isTail ? "stack_tail" : "end_stack") };
}

/**
 * Encode a single standalone RPN-eligible op (`local.get`, `*.const`, numeric `0x45..0xC4`,
 * or `0xFC 0..7`) as a 1-element `[PUSH_* / OP, END_STACK, width]` sequence so RPN dispatch
 * needs zero `has_rpn` flags and zero format branches.
 */
export function encodeStandaloneRpnOp(
  op: RpnOpDescriptor,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
): number[] {
  const w = new ByteWriter();
  const pushOpnd = makePushOperand(op, op.pc, localTypes, localOffsets);
  if (pushOpnd !== null) {
    writePushOperand(w, pushOpnd);
  } else if (isRpnLoadOpcode(op.opcode)) {
    writeMem(w, op, 0, "load");
  } else if (isRpnStoreOpcode(op.opcode)) {
    writeMem(w, op, 0, "end");
    w.u8(op.width);
    return w.snapshot();
  } else if (op.opcode === OP.PREFIX_FC) {
    w.u8(SAT_BASE + op.imm0);
  } else {
    w.u8(numericCode(op.opcode));
    if (isTrappingNumericOp(op.opcode)) w.u8(0);
  }
  w.u8(RPN_END_STACK);
  w.u8(op.width);
  return w.snapshot();
}

/**
 * Find the optimal headerless inline RPN expression starting straight at `headRel` (Plan B):
 * zero `has_rpn` flag, zero head push duplication, and all 18 specialized forms available at elem 0.
 */
export function matchBestRpnExpr(
  ops: readonly RpnOpDescriptor[],
  headRel: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  blockHeads: readonly number[],
  maxValueStack: number,
  barriers?: Uint8Array,
): RpnExprMatch | null {
  const headOp = ops[headRel]!;
  if (
    makePushOperand(headOp, headOp.pc, localTypes, localOffsets) === null &&
    !isNumericOrSatOp(headOp.opcode, headOp.imm0) &&
    !isRpnMemOpcode(headOp.opcode)
  ) {
    return null;
  }
  const st: CandidateState = {
    stack: [],
    writer: new ByteWriter(),
    elemCount: 0, tempDepth: 0, maxTempDepth: 0,
    hasArith: false, hasMem: false, lastSpecCode: -1, lastSpecBytePos: -1,
  };
  const headCursor = { i: 0 };
  let best: BestMatch | null = null;
  for (let rel = headRel; rel < ops.length && rel - headRel < RPN_MAX_COVERED && st.elemCount < RPN_MAX_ELEMENTS; rel += 1) {
    if (rel > headRel && (barriers?.[rel] || isBlockBoundary(ops[rel]!.pc, blockHeads, headCursor))) break;
    const step = advanceScanOp(ops, rel, headRel, localTypes, localOffsets, st, maxValueStack);
    if (step.best) best = step.best;
    if (step.stop) break;
  }
  return best ? { bytes: best.bytes, covered: best.covered, codeBytes: best.codeBytes, kind: best.kind, specCounts: best.specCounts } : null;
}

export function readRpnU16(pool: Uint8Array, pos: number): number {
  return (pool[pos]! | (pool[pos + 1]! << 8)) >>> 0;
}

export function readRpnI16(pool: Uint8Array, pos: number): number {
  const u = readRpnU16(pool, pos);
  return u >= 0x8000 ? u - 0x10000 : u;
}

export function readRpnI32(pool: Uint8Array, pos: number): number {
  return (pool[pos]! | (pool[pos + 1]! << 8) | (pool[pos + 2]! << 16) | (pool[pos + 3]! << 24)) | 0;
}

export function readRpnI8(pool: Uint8Array, pos: number): number {
  const u = pool[pos]!;
  return u >= 0x80 ? u - 0x100 : u;
}

export function readRpnU64(pool: Uint8Array, pos: number): bigint {
  const lo = BigInt(readRpnI32(pool, pos) >>> 0);
  const hi = BigInt(readRpnI32(pool, pos + 4) >>> 0);
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

function checkDivTrap(binopK: number, a: number, b: number): RpnTrapKind | null {
  if (binopK < 3 || binopK > 6) return null;
  if (b === 0) return "div_zero";
  if (binopK === 3 && a === -2147483648 && b === -1) return "int_overflow";
  return null;
}

export function findLastRpnTermPos(bytes: readonly number[]): number {
  let term = -1;
  for (let cur = 0; cur < bytes.length; ) {
    const d = RPN_LAYOUT[bytes[cur]!]!;
    if (d.flow === "exit") term = cur;
    cur += d.bytes;
  }
  return term;
}

function appendRpnEffect(s: WordSummary, d: ElementLayout, arg: number): void {
  if (d.memory) appendWordOp(s, d.memory.op ?? arg);
  else if (d.numeric !== undefined) appendWordOp(s, d.numeric);
  else if (d.saturation !== undefined) appendWordOp(s, OP.PREFIX_FC, d.saturation);
  else if (d.spec) {
    const form = d.spec;
    s.op(Number(form.lhs === "T") + Number(form.rhs === "T"), Number(form.dst !== "L"));
  } else if (!isMac(d.base)) appendTransfer(s, d.base);
}

function appendTransfer(s: WordSummary, code: number): void {
  switch (code) {
    case RPN_END_STACK: return;
    case RPN_END_TEE: s.op(1, 1); return;
    case RPN_END_W2_TEE: s.op(2, 2); return;
    case RPN_END_L8: case RPN_END_L16: s.op(1, 0); return;
    case RPN_END_W2_L8: case RPN_END_W2_L16: s.op(2, 0); return;
    case RPN_PUSH_W2_L8: case RPN_PUSH_W2_L16:
    case RPN_PUSH_I64: case RPN_PUSH_I64_S8: case RPN_PUSH_F64: s.op(0, 2); return;
    default: s.op(0, 1);
  }
}

/**
 * Return `code_bytes` (`u8`) and byte cursor right after the inline RPN expression starting at `startRel`.
 */
export function peekRpnExprInfo(pool: Uint8Array, startRel: number, effect?: WordSummary,
  visit?: (raw: number, arg: number) => void): { readonly codeBytes: number; readonly nextRel: number } {
  let cur = startRel;
  let totalCodeBytes = 0;
  while (cur < pool.byteLength) {
    const rawCode = pool[cur++]!;
    const d = RPN_LAYOUT[rawCode]!;
    if (d.flow === "reserved") throw new Error("Reserved RPN opcode");
    if (effect) appendRpnEffect(effect, d, pool[cur]!);
    visit?.(rawCode, pool[cur]!);
    cur += d.bytes - 1;
    if (d.flow === "next") continue;
    totalCodeBytes += pool[cur - 1]!;
    if (d.flow === "exit") return { codeBytes: totalCodeBytes, nextRel: cur };
  }
  return { codeBytes: totalCodeBytes, nextRel: cur };
}

interface RpnRunState {
  pool: Uint8Array;
  cur: number;
  locals: Uint32Array;
  localBase: number;
  stack: Uint32Array;
  sp: number;
  hooks: RpnEvalHooks | undefined;
  mem: RpnMemoryContext | undefined;
  trap: number;
  trapMemErr: MemoryTrap | null;
  trapAddr: number;
  codeBytes: number;
  totalCodeBytes: number;
  ipDelta: number;
  done: boolean;
}

type RpnElementHandler = (rt: RpnRunState) => void;

const EMPTY_U8 = new Uint8Array(0);
const EMPTY_U32 = new Uint32Array(0);
const RPN_RUN_STATE: RpnRunState = {
  pool: EMPTY_U8, cur: 0, locals: EMPTY_U32, localBase: 0,
  stack: EMPTY_U32, sp: 0, hooks: undefined, mem: undefined,
  trap: 0, trapMemErr: null, trapAddr: 0, codeBytes: 0, totalCodeBytes: 0, ipDelta: 0, done: false,
};

function failRpnMem(rt: RpnRunState, trapNum: number, errKind: MemoryTrap, addr: number, ipDelta: number): void {
  rt.trap = trapNum;
  rt.trapMemErr = errKind;
  rt.trapAddr = addr;
  rt.ipDelta = ipDelta;
  rt.done = true;
}

// Select once at dispatch table construction. Only the two nonzero forms
// advance over an offset. Keep the full sum for the memory bounds check.
type MemAddress = (rt: RpnRunState, base: number) => number;

function requireRpnMem(rt: RpnRunState, addr: number, ipDelta: number): NonNullable<RpnRunState["mem"]> | null {
  const mc = rt.mem;
  if (!mc || (addr < 0x8000_0000 && !mc.mod.hasMemory)) {
    failRpnMem(rt, 6, "oob_access", addr, ipDelta);
    return null;
  }
  return mc;
}

function readRpnMemory(mc: NonNullable<RpnRunState["mem"]>, addr: number, wasmOp: number) {
  const m = mc.memory;
  const tid = mc.caller_task_id;
  if (wasmOp === OP.I64_LOAD || wasmOp === OP.F64_LOAD) return m.loadU64(addr, tid);
  if (wasmOp === OP.I32_LOAD8_S || wasmOp === OP.I32_LOAD8_U || wasmOp === OP.I64_LOAD8_S || wasmOp === OP.I64_LOAD8_U) return m.loadU8(addr, tid);
  if (wasmOp === OP.I32_LOAD16_S || wasmOp === OP.I32_LOAD16_U || wasmOp === OP.I64_LOAD16_S || wasmOp === OP.I64_LOAD16_U) return m.loadU16(addr, tid);
  return m.loadU32(addr, tid);
}

function execRpnLoad(rt: RpnRunState, address: MemAddress, wasmOp: number): void {
  const addr = address(rt, rt.stack[rt.sp - 1]! >>> 0);
  const ipDelta = rt.pool[rt.cur++]!;
  const mc = requireRpnMem(rt, addr, ipDelta);
  if (!mc) return;
  const r = readRpnMemory(mc, addr, wasmOp);
  if (!r.ok) {
    failRpnMem(rt, r.error === "owner_mismatch" ? 5 : 4, r.error, addr, ipDelta);
    return;
  }
  rt.sp -= 1;
  rt.hooks?.onStackPop?.();
  pushRpnLoadedValue(rt, wasmOp, r.value);
}

function pushRpnLoadedValue(rt: RpnRunState, wasmOp: number, raw: number | bigint): void {
  const push64 = (v: bigint): void => {
    const u = BigInt.asUintN(64, v);
    rt.stack[rt.sp++] = Number(u & 0xffff_ffffn);
    rt.stack[rt.sp++] = Number(u >> 32n);
  };
  if (wasmOp === OP.I64_LOAD || wasmOp === OP.F64_LOAD) push64(BigInt(raw));
  else if (wasmOp === OP.I32_LOAD8_S) rt.stack[rt.sp++] = ((Number(raw) << 24) >> 24) >>> 0;
  else if (wasmOp === OP.I32_LOAD16_S) rt.stack[rt.sp++] = ((Number(raw) << 16) >> 16) >>> 0;
  else if (wasmOp === OP.I64_LOAD8_S) push64(BigInt((Number(raw) << 24) >> 24));
  else if (wasmOp === OP.I64_LOAD16_S) push64(BigInt((Number(raw) << 16) >> 16));
  else if (wasmOp === OP.I64_LOAD32_S) push64(BigInt(Number(raw) | 0));
  else if (wasmOp === OP.I64_LOAD8_U || wasmOp === OP.I64_LOAD16_U || wasmOp === OP.I64_LOAD32_U) push64(BigInt(Number(raw) >>> 0));
  else rt.stack[rt.sp++] = Number(raw) >>> 0;
  rt.hooks?.onStackPush?.();
}

function execRpnStore(rt: RpnRunState, address: MemAddress, isEnd: boolean, wasmOp: number): void {
  const vw = storeValWords(wasmOp);
  const sp = rt.sp;
  let valNum = 0;
  let valBig = 0n;
  if (vw === 2) {
    const hi = BigInt(rt.stack[sp - 1]! >>> 0);
    const lo = BigInt(rt.stack[sp - 2]! >>> 0);
    valBig = (hi << 32n) | lo;
  } else {
    valNum = rt.stack[sp - 1]! >>> 0;
  }
  const addr = address(rt, rt.stack[sp - vw - 1]! >>> 0);
  const ipDelta = rt.pool[rt.cur++]!;
  const codeBytes = isEnd ? rt.pool[rt.cur++]! : 0;
  const mc = requireRpnMem(rt, addr, ipDelta);
  if (!mc) return;
  const m = mc.memory;
  const tid = mc.caller_task_id;
  const r =
    wasmOp === OP.I64_STORE || wasmOp === OP.F64_STORE ? m.storeU64(addr, valBig, tid) :
    wasmOp === OP.I32_STORE8 ? m.storeU8(addr, valNum | 0, tid) :
    wasmOp === OP.I64_STORE8 ? m.storeU8(addr, Number(valBig & 0xffn), tid) :
    wasmOp === OP.I32_STORE16 ? m.storeU16(addr, valNum | 0, tid) :
    wasmOp === OP.I64_STORE16 ? m.storeU16(addr, Number(valBig & 0xffffn), tid) :
    wasmOp === OP.I64_STORE32 ? m.storeU32(addr, Number(valBig & 0xffff_ffffn), tid) :
    m.storeU32(addr, valNum >>> 0, tid);
  if (!r.ok) {
    failRpnMem(rt, r.error === "owner_mismatch" ? 5 : 4, r.error, addr, ipDelta);
    return;
  }
  rt.sp = sp - vw - 1;
  rt.hooks?.onStackPop?.();
  if (isEnd) { rt.codeBytes = codeBytes; rt.done = true; }
}

function makeSpecHandler(spec: RpnSpecForm): RpnElementHandler {
  const fn = BINOP_FUNCS[spec.binopK]!;
  return (rt) => {
    const p = rt.pool;
    let c = rt.cur;
    let lv = 0;
    let rv = 0;
    if (spec.rhs === "T") { rv = rt.stack[--rt.sp]! | 0; rt.hooks?.onStackPop?.(); }
    if (spec.lhs === "L") { lv = rt.locals[rt.localBase + readRpnU16(p, c)]! | 0; c += 2; }
    else if (spec.lhs === "I") { lv = readRpnI32(p, c); c += 4; }
    else { lv = rt.stack[--rt.sp]! | 0; rt.hooks?.onStackPop?.(); }
    if (spec.rhs === "L") { rv = rt.locals[rt.localBase + readRpnU16(p, c)]! | 0; c += 2; }
    else if (spec.rhs === "I") { rv = readRpnI32(p, c); c += 4; }
    const res = fn(lv, rv) >>> 0;
    if (spec.dst === "L") {
      rt.locals[rt.localBase + readRpnU16(p, c)] = res;
      rt.codeBytes = p[c + 2]!;
      rt.cur = c + 3;
      rt.done = true;
      return;
    }
    rt.stack[rt.sp++] = res;
    rt.hooks?.onStackPush?.();
    if (spec.dst === "VM") {
      rt.codeBytes = p[c]!;
      rt.cur = c + 1;
      rt.done = true;
      return;
    }
    rt.cur = c;
  };
}

function makeBinopHandler(k: number): RpnElementHandler {
  const fn = BINOP_FUNCS[k]!;
  if (k < 3 || k > 6) {
    return (rt) => {
      rt.hooks?.onStackPop?.();
      const b = rt.stack[--rt.sp]! | 0;
      rt.stack[rt.sp - 1] = fn(rt.stack[rt.sp - 1]! | 0, b) >>> 0;
    };
  }
  return (rt) => {
    const ipDelta = rt.pool[rt.cur++]!;
    const b = rt.stack[rt.sp - 1]! | 0;
    const a = rt.stack[rt.sp - 2]! | 0;
    const trap = checkDivTrap(k, a, b);
    if (trap !== null) {
      rt.trap = trap === "div_zero" ? 1 : 2;
      rt.ipDelta = ipDelta;
      rt.done = true;
      return;
    }
    rt.hooks?.onStackPop?.();
    rt.sp -= 1;
    rt.stack[rt.sp - 1] = fn(a, b) >>> 0;
  };
}

// ctx.ip stays at the chain head until evaluation returns. Each displacement
// is relative to the current segment, not the whole chain.
function floatPayloadOffset(rt: RpnRunState, ctx: RpnMemoryContext): number {
  return ctx.mod.codeSectionOffset + ctx.ip + rt.totalCodeBytes + rt.pool[rt.cur++]! + 1;
}

function bindNumeric(op: number): RpnElementHandler {
  const binary = BINOP_INDEX_BY_OP[op]!;
  if (binary >= 0) return makeBinopHandler(binary);
  const unary = UNOP_INDEX_BY_OP[op]!;
  if (unary >= 0) {
    const fn = UNOP_FUNCS[unary]!;
    return rt => { rt.stack[rt.sp - 1] = fn(rt.stack[rt.sp - 1]! | 0) >>> 0; };
  }
  const execute = bindNumericWords(op);
  if (!isTrappingNumericOp(op)) return rt => { execute(rt.stack, rt); };
  return rt => {
    const ipDelta = rt.pool[rt.cur++]!;
    const rc = execute(rt.stack, rt);
    if (rc !== 0) {
      rt.trap = rc > 0 ? rc : 3;
      rt.ipDelta = ipDelta;
      rt.done = true;
    }
  };
}

const addresses: Record<OffsetBytes, MemAddress> = {
  0: (_rt, base) => base,
  1: (rt, base) => base + rt.pool[rt.cur++]!,
  4: (rt, base) => {
    const offset = readRpnI32(rt.pool, rt.cur) >>> 0;
    rt.cur += 4;
    return base + offset;
  },
};

function bindMemory({ width, op, kind }: MemoryForm): RpnElementHandler {
  const address = addresses[width];
  if (kind === "load") return op === undefined
    ? rt => execRpnLoad(rt, address, rt.pool[rt.cur++]!)
    : rt => execRpnLoad(rt, address, op);
  const end = kind === "end";
  return op === undefined
    ? rt => execRpnStore(rt, address, end, rt.pool[rt.cur++]!)
    : rt => execRpnStore(rt, address, end, op);
}

const RPN_HANDLERS: readonly RpnElementHandler[] = (() => {
  const t = new Array<RpnElementHandler>(256).fill((rt) => {
    throw new Error(`Invalid RPN element code at offset ${rt.cur - 1}`);
  });
  t[RPN_PUSH_L16] = (rt) => { rt.stack[rt.sp++] = rt.locals[rt.localBase + readRpnU16(rt.pool, rt.cur)]! >>> 0; rt.cur += 2; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_L8] = (rt) => { rt.stack[rt.sp++] = rt.locals[rt.localBase + rt.pool[rt.cur++]!]! >>> 0; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_I32] = (rt) => { rt.stack[rt.sp++] = readRpnI32(rt.pool, rt.cur) >>> 0; rt.cur += 4; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_I8] = (rt) => { rt.stack[rt.sp++] = readRpnI8(rt.pool, rt.cur++) >>> 0; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_F32] = (rt) => {
    const ctx = rt.mem!;
    const p = floatPayloadOffset(rt, ctx);
    rt.stack[rt.sp++] = readRpnI32(ctx.mod.bytes, p);
    rt.hooks?.onStackPush?.();
  };
  t[RPN_PUSH_F64] = (rt) => {
    const ctx = rt.mem!;
    const p = floatPayloadOffset(rt, ctx);
    rt.stack[rt.sp++] = readRpnI32(ctx.mod.bytes, p);
    rt.stack[rt.sp++] = readRpnI32(ctx.mod.bytes, p + 4);
    rt.hooks?.onStackPush?.();
  };
  t[RPN_PUSH_I64] = (rt) => { rt.stack[rt.sp++] = readRpnI32(rt.pool, rt.cur) >>> 0; rt.stack[rt.sp++] = readRpnI32(rt.pool, rt.cur + 4) >>> 0; rt.cur += 8; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_I64_S8] = (rt) => {
    const value = readRpnI8(rt.pool, rt.cur++);
    rt.stack[rt.sp++] = value >>> 0;
    rt.stack[rt.sp++] = (value >> 31) >>> 0;
    rt.hooks?.onStackPush?.();
  };
  t[RPN_PUSH_W2_L8] = (rt) => { const off = rt.localBase + rt.pool[rt.cur++]!; rt.stack[rt.sp++] = rt.locals[off]! >>> 0; rt.stack[rt.sp++] = rt.locals[off + 1]! >>> 0; rt.hooks?.onStackPush?.(); };
  t[RPN_PUSH_W2_L16] = (rt) => { const off = rt.localBase + readRpnU16(rt.pool, rt.cur); rt.cur += 2; rt.stack[rt.sp++] = rt.locals[off]! >>> 0; rt.stack[rt.sp++] = rt.locals[off + 1]! >>> 0; rt.hooks?.onStackPush?.(); };
  t[RPN_END_L8] = (rt) => { const p = rt.pool; const c = rt.cur; rt.locals[rt.localBase + p[c]!] = rt.stack[--rt.sp]! >>> 0; rt.hooks?.onStackPop?.(); rt.codeBytes = p[c + 1]!; rt.cur = c + 2; rt.done = true; };
  t[RPN_END_L16] = (rt) => { const p = rt.pool; const c = rt.cur; rt.locals[rt.localBase + readRpnU16(p, c)] = rt.stack[--rt.sp]! >>> 0; rt.hooks?.onStackPop?.(); rt.codeBytes = p[c + 2]!; rt.cur = c + 3; rt.done = true; };
  t[RPN_END_W2_L8] = (rt) => { const p = rt.pool; const c = rt.cur; const dst = rt.localBase + p[c]!; rt.sp -= 2; rt.hooks?.onStackPop?.(); rt.locals[dst] = rt.stack[rt.sp]! >>> 0; rt.locals[dst + 1] = rt.stack[rt.sp + 1]! >>> 0; rt.codeBytes = p[c + 1]!; rt.cur = c + 2; rt.done = true; };
  t[RPN_END_W2_L16] = (rt) => { const p = rt.pool; const c = rt.cur; const dst = rt.localBase + readRpnU16(p, c); rt.sp -= 2; rt.hooks?.onStackPop?.(); rt.locals[dst] = rt.stack[rt.sp]! >>> 0; rt.locals[dst + 1] = rt.stack[rt.sp + 1]! >>> 0; rt.codeBytes = p[c + 2]!; rt.cur = c + 3; rt.done = true; };
  t[RPN_END_TEE] = (rt) => {
    const dst = rt.localBase + readRpnU16(rt.pool, rt.cur);
    rt.locals[dst] = rt.stack[rt.sp - 1]!;
    rt.codeBytes = rt.pool[rt.cur + 2]!; rt.cur += 3; rt.done = true;
  };
  t[RPN_END_W2_TEE] = (rt) => {
    const dst = rt.localBase + readRpnU16(rt.pool, rt.cur);
    rt.locals[dst] = rt.stack[rt.sp - 2]!;
    rt.locals[dst + 1] = rt.stack[rt.sp - 1]!;
    rt.codeBytes = rt.pool[rt.cur + 2]!; rt.cur += 3; rt.done = true;
  };
  t[RPN_END_STACK] = (rt) => { rt.codeBytes = rt.pool[rt.cur]!; rt.cur += 1; rt.done = true; };
  for (const d of RPN_LAYOUT) {
    if (d.flow === "chain") continue;
    const { base, numeric, saturation, memory, spec } = d;
    if (numeric !== undefined) t[base] = bindNumeric(numeric);
    else if (saturation !== undefined) {
      const execute = bindSaturationWords(saturation);
      t[base] = rt => execute(rt.stack, rt);
    } else if (spec) t[base] = makeSpecHandler(spec);
    else if (memory) t[base] = bindMemory(memory);
  }
  const bindCont = (code: number, chained: number): void => {
    const base = t[code]!;
    t[chained] = (rt) => {
      base(rt);
      if (rt.trap === 0) {
        rt.totalCodeBytes += rt.codeBytes;
        rt.codeBytes = 0;
        rt.done = false;
      }
    };
  };
  for (let code = I32_MAC; code <= MAC_LAST; code += 2) {
    const mac = bindMac(code);
    t[code] = (rt) => {
      const { pool, cur, localBase } = rt;
      mac(rt.locals, localBase + readRpnU16(pool, cur), localBase + readRpnU16(pool, cur + 2),
        localBase + readRpnU16(pool, cur + 4));
      rt.codeBytes = pool[cur + 6]!;
      rt.cur += 7;
      rt.done = true;
    };
  }
  for (const d of RPN_LAYOUT) {
    if (d.flow === "exit") bindCont(d.base, d.chain!);
  }
  return t;
})();

const EVAL_RESULT: RpnEvalState = { trap: 0, trapMemErr: null, trapAddr: 0, nextRel: 0, codeBytes: 0, ipDelta: 0, sp: 0 };

/**
 * Execute one inline RPN expression directly from the monotonic annotation pool (`kLabels[256]` mirror).
 * Zero heap allocation; advances `nextRel` strictly forward; on trap preserves the live operand stack.
 */
export function evalRpnExpression(
  pool: Uint8Array,
  startRel: number,
  locals: Uint32Array,
  localBase: number,
  stack: Uint32Array,
  sp: number,
  hooks?: RpnEvalHooks,
  mem?: RpnMemoryContext,
): RpnEvalState {
  const rt = RPN_RUN_STATE;
  rt.pool = pool;
  rt.cur = startRel;
  rt.locals = locals;
  rt.localBase = localBase;
  rt.stack = stack;
  rt.sp = sp;
  rt.hooks = hooks;
  rt.mem = mem;
  rt.trap = 0;
  rt.trapMemErr = null;
  rt.trapAddr = 0;
  rt.codeBytes = 0;
  rt.totalCodeBytes = 0;
  rt.ipDelta = 0;
  rt.done = false;
  while (!rt.done) {
    hooks?.onDispatch?.();
    RPN_HANDLERS[pool[rt.cur++]!]!(rt);
  }
  rt.mem = undefined;
  EVAL_RESULT.trap = rt.trap;
  EVAL_RESULT.trapMemErr = rt.trapMemErr;
  EVAL_RESULT.trapAddr = rt.trapAddr;
  EVAL_RESULT.nextRel = rt.cur;
  EVAL_RESULT.codeBytes = rt.trap === 0 ? rt.totalCodeBytes + rt.codeBytes : rt.totalCodeBytes;
  EVAL_RESULT.ipDelta = rt.trap === 0 ? 0 : rt.totalCodeBytes + rt.ipDelta;
  EVAL_RESULT.sp = rt.sp;
  return EVAL_RESULT;
}
