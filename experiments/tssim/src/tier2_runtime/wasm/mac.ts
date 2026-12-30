import { f32BitsToNum, f32NumToBits, f64BitsToNum, f64NumToBits } from "../numeric_ops.ts";
import { OP, VALTYPE_I32, VALTYPE_F32, VALTYPE_F64, type ValType } from "./opcodes.ts";
import type { FloatMode } from "../../tier1_core/types.ts";
import type { RpnOpDescriptor } from "./rpn_annotations.ts";

// The high halves of non-terminal binary operators are unused. Each
// even opcode ends an expression, its odd partner chains to the next.
export const I32_MAC = 0x46;
export const F32_MAC = 0x48;
export const F64_MAC = 0x4c;
export const F32_FMA = 0x50;
export const F64_FMA = 0x54;
export const MAC_LAST = 0x57;

export function isMac(code: number): boolean {
  return code >= I32_MAC && code <= MAC_LAST;
}

export function macType(code: number): ValType {
  if (code < F32_MAC) return VALTYPE_I32;
  return ((code - F32_MAC) & 4) === 0 ? VALTYPE_F32 : VALTYPE_F64;
}

export function accumulatorFirst(code: number): boolean {
  return code >= F32_MAC && (code & 2) !== 0;
}

function macCode(mul: number, add: number, first: boolean, mode: FloatMode): number {
  if (mul === OP.I32_MUL && add === OP.I32_ADD) return I32_MAC;
  if (mode === "disabled") return 0;
  const flags = (first ? 2 : 0) + (mode === "fast" ? 8 : 0);
  if (mul === OP.F32_MUL && add === OP.F32_ADD) return F32_MAC + flags;
  if (mul === OP.F64_MUL && add === OP.F64_ADD) return F64_MAC + flags;
  return 0;
}

function validInputs(a: RpnOpDescriptor, b: RpnOpDescriptor, c: RpnOpDescriptor,
  types: readonly ValType[], type: ValType): boolean {
  return a.opcode === OP.LOCAL_GET && b.opcode === OP.LOCAL_GET && c.opcode === OP.LOCAL_GET &&
    types[a.imm0] === type && types[b.imm0] === type && types[c.imm0] === type;
}

// Match only complete six-op sequences. The local set must update the
// addend, and no caller can enter between the reads and the final write.
export function matchMac(ops: readonly RpnOpDescriptor[], i: number, types: readonly ValType[],
  barriers: Uint8Array, mode: FloatMode): number {
  if (ops[i + 5]?.opcode !== OP.LOCAL_SET || ops[i]!.opcode !== OP.LOCAL_GET) return 0;
  const first = ops[i + 2]!.opcode === OP.LOCAL_GET;
  const a = ops[i + (first ? 1 : 0)]!;
  const b = ops[i + (first ? 2 : 1)]!;
  const c = ops[i + (first ? 0 : 3)]!;
  if (c.imm0 !== ops[i + 5]!.imm0) return 0;
  const code = macCode(ops[i + (first ? 3 : 2)]!.opcode, ops[i + 4]!.opcode, first, mode);
  if (!code) return 0;
  const type = macType(code);
  if (!validInputs(a, b, c, types, type)) return 0;
  for (let k = 1; k < 6; k++) if (barriers[i + k]) return 0;
  return code;
}

// The simulator has no scalar WASM FMA. Represent finite inputs exactly
// as signed integers times powers of two, including binary64 subnormals.
function dyadic(x: number): [bigint, number] {
  const bits = f64NumToBits(x);
  const exp = Number((bits >> 52n) & 2047n);
  const fraction = bits & ((1n << 52n) - 1n);
  const magnitude = exp ? fraction + (1n << 52n) : fraction;
  return [x < 0 ? -magnitude : magnitude, Math.max(exp, 1) - 1075];
}

function roundEven(value: bigint, exponent: number, wide: boolean): number {
  if (value === 0n) return 0;
  const magnitude = value < 0n ? -value : value;
  const shift = Math.max(0, magnitude.toString(2).length - (wide ? 53 : 24),
    (wide ? -1074 : -149) - exponent);
  const n = BigInt(shift);
  let sig = magnitude >> n;
  const twice = (magnitude - (sig << n)) * 2n;
  const unit = 1n << n;
  if (twice > unit || (twice === unit && (sig & 1n) !== 0n)) sig++;
  const result = Number(sig) * 2 ** (exponent + shift);
  return value < 0n ? -result : result;
}

export function fusedMac(a: number, b: number, c: number, wide: boolean): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === 0 || b === 0) return a * b + c;
  if (!Number.isFinite(c)) return c;
  const [x, ex] = dyadic(a), [y, ey] = dyadic(b), [z, ez] = dyadic(c);
  const base = Math.min(ex + ey, ez);
  const sum = ((x * y) << BigInt(ex + ey - base)) + (z << BigInt(ez - base));
  const value = roundEven(sum, base, wide);
  return wide ? value : Math.fround(value);
}

function readDouble(words: Uint32Array, i: number): number {
  return f64BitsToNum(BigInt(words[i]!) | (BigInt(words[i + 1]!) << 32n));
}

type MacOp = (words: Uint32Array, a: number, b: number, c: number) => void;
type FloatOp = (a: number, b: number, c: number) => number;

// Bound once when constructing the dispatch table, never per guest instruction.
export function bindMac(code: number): MacOp {
  const type = macType(code);
  if (type === VALTYPE_I32) return (w, a, b, c) => { w[c] = Math.imul(w[a]!, w[b]!) + w[c]!; };
  const wide = type === VALTYPE_F64;
  const mul = wide ? (a: number, b: number) => a * b : (a: number, b: number) => Math.fround(a * b);
  const op: FloatOp = code >= F32_FMA ? (a, b, c) => fusedMac(a, b, c, wide)
    : accumulatorFirst(code) ? (a, b, c) => c + mul(a, b) : (a, b, c) => mul(a, b) + c;
  if (!wide) return (w, a, b, c) => {
    w[c] = f32NumToBits(op(f32BitsToNum(w[a]!), f32BitsToNum(w[b]!), f32BitsToNum(w[c]!)));
  };
  return (w, a, b, c) => {
    const bits = f64NumToBits(op(readDouble(w, a), readDouble(w, b), readDouble(w, c)));
    w[c] = Number(bits & 0xffff_ffffn);
    w[c + 1] = Number(bits >> 32n);
  };
}
