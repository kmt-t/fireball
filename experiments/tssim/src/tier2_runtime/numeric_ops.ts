import assert from "node:assert/strict";
import { err, ok, type Result } from "../tier1_core/types.ts";
import type { WasmValue } from "./execution_context.ts";
import { FC_SUBOP, OP, VALTYPE_I64 } from "./wasm/opcodes.ts";

/**
 * Pure WebAssembly 1.0 MVP + Sign-Extension + {WasmFCSubset} numeric semantics.
 * Float helpers canonicalize arithmetic NaNs and preserve exact bit patterns for
 * abs, neg, copysign, and signed zero.
 */
const SCRATCH = new DataView(new ArrayBuffer(8));
const F32_CANON_NAN_BITS = 0x7fc0_0000;
const F64_CANON_NAN_BITS = 0x7ff8_0000_0000_0000n;
const I64_MIN = -9223372036854775808n;
const U64_MASK = 0xffff_ffff_ffff_ffffn;

export function asI32(v: WasmValue): number {
  return typeof v === "bigint" ? Number(BigInt.asIntN(32, v)) | 0 : v | 0;
}
export function asU32(v: WasmValue): number {
  return asI32(v) >>> 0;
}
export function asI64(v: WasmValue): bigint {
  return typeof v === "bigint" ? BigInt.asIntN(64, v) : BigInt.asIntN(64, BigInt(v | 0));
}
export function asF32(v: WasmValue): number {
  return Math.fround(typeof v === "bigint" ? Number(v) : v);
}
export function asF64(v: WasmValue): number {
  return typeof v === "bigint" ? Number(v) : v;
}
export function defaultZeroForValType(vt: number): WasmValue {
  return vt === VALTYPE_I64 ? 0n : 0;
}

export function f32BitsToNum(bits: number): number {
  SCRATCH.setUint32(0, bits >>> 0, true);
  return SCRATCH.getFloat32(0, true);
}
export function f32NumToBits(v: number): number {
  if (Number.isNaN(v)) return F32_CANON_NAN_BITS;
  SCRATCH.setFloat32(0, v, true);
  return SCRATCH.getUint32(0, true);
}
export function f64BitsToNum(bits: bigint): number {
  SCRATCH.setBigUint64(0, BigInt.asUintN(64, bits), true);
  return SCRATCH.getFloat64(0, true);
}
export function f64NumToBits(v: number): bigint {
  if (Number.isNaN(v)) return F64_CANON_NAN_BITS;
  SCRATCH.setFloat64(0, v, true);
  return SCRATCH.getBigUint64(0, true);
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
function clz64(x: bigint): bigint {
  const u = x & U64_MASK;
  const hi = Number(u >> 32n);
  return hi !== 0 ? BigInt(Math.clz32(hi)) : BigInt(32 + Math.clz32(Number(u & 0xffff_ffffn)));
}
function ctz64(x: bigint): bigint {
  const u = x & U64_MASK;
  const lo = Number(u & 0xffff_ffffn);
  return lo !== 0 ? BigInt(ctz32(lo)) : BigInt(32 + ctz32(Number(u >> 32n)));
}
function popcnt64(x: bigint): bigint {
  const u = x & U64_MASK;
  return BigInt(popcnt32(Number(u & 0xffff_ffffn)) + popcnt32(Number(u >> 32n)));
}

function nearestFloat(x: number): number {
  if (Number.isNaN(x) || !Number.isFinite(x) || x === 0) return x;
  const f = Math.floor(x);
  const diff = x - f;
  if (diff < 0.5) return f === 0 && x < 0 ? -0 : f;
  if (diff > 0.5) return f + 1 === 0 && x < 0 ? -0 : f + 1;
  const even = Math.abs(f % 2) === 0 ? f : f + 1;
  return even === 0 && x < 0 ? -0 : even;
}

function wasmMin(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  if (a === 0 && b === 0) return Object.is(a, -0) || Object.is(b, -0) ? -0 : 0;
  return a < b ? a : b;
}
function wasmMax(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  if (a === 0 && b === 0) return Object.is(a, -0) && Object.is(b, -0) ? -0 : 0;
  return a > b ? a : b;
}

function u64ToF32Exact(u: bigint): number {
  // Exact round-to-nearest-even without f64 double-rounding (sticky bit collapse above bit 53).
  if (u <= 0x001f_ffff_ffff_ffffn) return Math.fround(Number(u));
  const msb = 63 - Number(clz64(u));
  const shift = BigInt(msb - 52);
  const truncated = u >> shift;
  const lostMask = (1n << shift) - 1n;
  const sticky = (u & lostMask) !== 0n ? 1n : 0n;
  return Math.fround(Number((truncated | sticky) << shift));
}

function i64ToF32Exact(s: bigint): number {
  return s < 0n ? -u64ToF32Exact(-s) : u64ToF32Exact(s);
}

function truncTrapI32S(x: number): Result<number, string> {
  if (Number.isNaN(x)) return err("invalid conversion to integer");
  const t = Math.trunc(x);
  if (t < -2147483648 || t > 2147483647) return err("integer overflow");
  return ok(t | 0);
}
function truncTrapI32U(x: number): Result<number, string> {
  if (Number.isNaN(x)) return err("invalid conversion to integer");
  const t = Math.trunc(x);
  if (t < 0 || t > 4294967295) return err("integer overflow");
  return ok(t | 0);
}
function truncTrapI64S(x: number): Result<bigint, string> {
  if (Number.isNaN(x)) return err("invalid conversion to integer");
  const t = Math.trunc(x);
  if (t < -9223372036854775808 || t >= 9223372036854775808) return err("integer overflow");
  return ok(BigInt.asIntN(64, BigInt(t)));
}
function truncTrapI64U(x: number): Result<bigint, string> {
  if (Number.isNaN(x)) return err("invalid conversion to integer");
  const t = Math.trunc(x);
  if (t < 0 || t >= 18446744073709551616) return err("integer overflow");
  return ok(BigInt.asIntN(64, BigInt(t)));
}

function truncSatI32S(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x >= 2147483647) return 2147483647;
  if (x <= -2147483648) return -2147483648;
  return Math.trunc(x) | 0;
}
function truncSatI32U(x: number): number {
  if (Number.isNaN(x) || x <= 0) return 0;
  if (x >= 4294967295) return 0xffffffff;
  return Math.trunc(x) >>> 0;
}
function truncSatI64S(x: number): bigint {
  if (Number.isNaN(x)) return 0n;
  if (x >= 9223372036854775808) return 9223372036854775807n;
  if (x <= -9223372036854775808) return I64_MIN;
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}
function truncSatI64U(x: number): bigint {
  if (Number.isNaN(x) || x <= 0) return 0n;
  if (x >= 18446744073709551616) return BigInt.asIntN(64, U64_MASK);
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}

export type NumericOpFn = (pop: () => WasmValue) => Result<WasmValue, string>;

const i32Cmp = (fn: (a: number, b: number) => boolean): NumericOpFn => (pop) => {
  const b = asI32(pop()), a = asI32(pop()); return ok(fn(a, b) ? 1 : 0);
};
const u32Cmp = (fn: (a: number, b: number) => boolean): NumericOpFn => (pop) => {
  const b = asU32(pop()), a = asU32(pop()); return ok(fn(a, b) ? 1 : 0);
};
const i32Bin = (fn: (a: number, b: number) => number): NumericOpFn => (pop) => {
  const b = asI32(pop()), a = asI32(pop()); return ok(fn(a, b) | 0);
};
const i64Cmp = (fn: (a: bigint, b: bigint) => boolean): NumericOpFn => (pop) => {
  const b = asI64(pop()), a = asI64(pop()); return ok(fn(a, b) ? 1 : 0);
};
const u64Cmp = (fn: (a: bigint, b: bigint) => boolean): NumericOpFn => (pop) => {
  const b = asI64(pop()) & U64_MASK, a = asI64(pop()) & U64_MASK; return ok(fn(a, b) ? 1 : 0);
};
const i64Bin = (fn: (a: bigint, b: bigint) => bigint): NumericOpFn => (pop) => {
  const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, fn(a, b)));
};
const f32Cmp = (fn: (a: number, b: number) => boolean): NumericOpFn => (pop) => {
  const b = f32BitsToNum(asU32(pop())), a = f32BitsToNum(asU32(pop())); return ok(fn(a, b) ? 1 : 0);
};
const f64Cmp = (fn: (a: number, b: number) => boolean): NumericOpFn => (pop) => {
  const b = f64BitsToNum(asI64(pop())), a = f64BitsToNum(asI64(pop())); return ok(fn(a, b) ? 1 : 0);
};
const f32Un = (fn: (a: number) => number): NumericOpFn => (pop) =>
  ok(f32NumToBits(Math.fround(fn(f32BitsToNum(asU32(pop()))))) | 0);
const f32Bin = (fn: (a: number, b: number) => number): NumericOpFn => (pop) => {
  const b = f32BitsToNum(asU32(pop())), a = f32BitsToNum(asU32(pop()));
  return ok(f32NumToBits(Math.fround(fn(a, b))) | 0);
};
const f64Un = (fn: (a: number) => number): NumericOpFn => (pop) =>
  ok(BigInt.asIntN(64, f64NumToBits(fn(f64BitsToNum(asI64(pop()))))));
const f64Bin = (fn: (a: number, b: number) => number): NumericOpFn => (pop) => {
  const b = f64BitsToNum(asI64(pop())), a = f64BitsToNum(asI64(pop()));
  return ok(BigInt.asIntN(64, f64NumToBits(fn(a, b))));
};

/**
 * Direct 256-slot numeric operation dispatch table (zero giant switch, CCN <= 5).
 * Float inputs/outputs use raw IEEE-754 bit patterns (u32 in i32 slot, u64 in i64 slot)
 * to preserve signaling NaN payloads and signed zeros across stack/memory operations.
 */
const NUMERIC_OPS: (NumericOpFn | null)[] = new Array<NumericOpFn | null>(256).fill(null);

NUMERIC_OPS[OP.I32_EQZ] = (p) => ok(asI32(p()) === 0 ? 1 : 0);
NUMERIC_OPS[OP.I32_EQ] = i32Cmp((a, b) => a === b);
NUMERIC_OPS[OP.I32_NE] = i32Cmp((a, b) => a !== b);
NUMERIC_OPS[OP.I32_LT_S] = i32Cmp((a, b) => a < b);
NUMERIC_OPS[OP.I32_LT_U] = u32Cmp((a, b) => a < b);
NUMERIC_OPS[OP.I32_GT_S] = i32Cmp((a, b) => a > b);
NUMERIC_OPS[OP.I32_GT_U] = u32Cmp((a, b) => a > b);
NUMERIC_OPS[OP.I32_LE_S] = i32Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.I32_LE_U] = u32Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.I32_GE_S] = i32Cmp((a, b) => a >= b);
NUMERIC_OPS[OP.I32_GE_U] = u32Cmp((a, b) => a >= b);

NUMERIC_OPS[OP.I64_EQZ] = (p) => ok(asI64(p()) === 0n ? 1 : 0);
NUMERIC_OPS[OP.I64_EQ] = i64Cmp((a, b) => a === b);
NUMERIC_OPS[OP.I64_NE] = i64Cmp((a, b) => a !== b);
NUMERIC_OPS[OP.I64_LT_S] = i64Cmp((a, b) => a < b);
NUMERIC_OPS[OP.I64_LT_U] = u64Cmp((a, b) => a < b);
NUMERIC_OPS[OP.I64_GT_S] = i64Cmp((a, b) => a > b);
NUMERIC_OPS[OP.I64_GT_U] = u64Cmp((a, b) => a > b);
NUMERIC_OPS[OP.I64_LE_S] = i64Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.I64_LE_U] = u64Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.I64_GE_S] = i64Cmp((a, b) => a >= b);
NUMERIC_OPS[OP.I64_GE_U] = u64Cmp((a, b) => a >= b);

NUMERIC_OPS[OP.F32_EQ] = f32Cmp((a, b) => a === b);
NUMERIC_OPS[OP.F32_NE] = f32Cmp((a, b) => a !== b);
NUMERIC_OPS[OP.F32_LT] = f32Cmp((a, b) => a < b);
NUMERIC_OPS[OP.F32_GT] = f32Cmp((a, b) => a > b);
NUMERIC_OPS[OP.F32_LE] = f32Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.F32_GE] = f32Cmp((a, b) => a >= b);

NUMERIC_OPS[OP.F64_EQ] = f64Cmp((a, b) => a === b);
NUMERIC_OPS[OP.F64_NE] = f64Cmp((a, b) => a !== b);
NUMERIC_OPS[OP.F64_LT] = f64Cmp((a, b) => a < b);
NUMERIC_OPS[OP.F64_GT] = f64Cmp((a, b) => a > b);
NUMERIC_OPS[OP.F64_LE] = f64Cmp((a, b) => a <= b);
NUMERIC_OPS[OP.F64_GE] = f64Cmp((a, b) => a >= b);

NUMERIC_OPS[OP.I32_CLZ] = (p) => ok(Math.clz32(asU32(p())));
NUMERIC_OPS[OP.I32_CTZ] = (p) => ok(ctz32(asI32(p())));
NUMERIC_OPS[OP.I32_POPCNT] = (p) => ok(popcnt32(asI32(p())));
NUMERIC_OPS[OP.I32_ADD] = i32Bin((a, b) => a + b);
NUMERIC_OPS[OP.I32_SUB] = i32Bin((a, b) => a - b);
NUMERIC_OPS[OP.I32_MUL] = i32Bin((a, b) => Math.imul(a, b));
NUMERIC_OPS[OP.I32_DIV_S] = (p) => {
  const b = asI32(p()), a = asI32(p());
  if (b === 0) return err("integer divide by zero");
  if (a === -2147483648 && b === -1) return err("integer overflow");
  return ok(Math.trunc(a / b) | 0);
};
NUMERIC_OPS[OP.I32_DIV_U] = (p) => {
  const b = asU32(p()), a = asU32(p());
  return b === 0 ? err("integer divide by zero") : ok(((a / b) >>> 0) | 0);
};
NUMERIC_OPS[OP.I32_REM_S] = (p) => {
  const b = asI32(p()), a = asI32(p());
  return b === 0 ? err("integer divide by zero") : ok((a % b) | 0);
};
NUMERIC_OPS[OP.I32_REM_U] = (p) => {
  const b = asU32(p()), a = asU32(p());
  return b === 0 ? err("integer divide by zero") : ok((a % b) | 0);
};
NUMERIC_OPS[OP.I32_AND] = i32Bin((a, b) => a & b);
NUMERIC_OPS[OP.I32_OR] = i32Bin((a, b) => a | b);
NUMERIC_OPS[OP.I32_XOR] = i32Bin((a, b) => a ^ b);
NUMERIC_OPS[OP.I32_SHL] = i32Bin((a, b) => a << (b & 31));
NUMERIC_OPS[OP.I32_SHR_S] = i32Bin((a, b) => a >> (b & 31));
NUMERIC_OPS[OP.I32_SHR_U] = i32Bin((a, b) => a >>> (b & 31));
NUMERIC_OPS[OP.I32_ROTL] = (p) => {
  const b = asI32(p()) & 31, a = asU32(p());
  return ok(((a << b) | (a >>> ((32 - b) & 31))) | 0);
};
NUMERIC_OPS[OP.I32_ROTR] = (p) => {
  const b = asI32(p()) & 31, a = asU32(p());
  return ok(((a >>> b) | (a << ((32 - b) & 31))) | 0);
};

NUMERIC_OPS[OP.I64_CLZ] = (p) => ok(clz64(asI64(p())));
NUMERIC_OPS[OP.I64_CTZ] = (p) => ok(ctz64(asI64(p())));
NUMERIC_OPS[OP.I64_POPCNT] = (p) => ok(popcnt64(asI64(p())));
NUMERIC_OPS[OP.I64_ADD] = i64Bin((a, b) => a + b);
NUMERIC_OPS[OP.I64_SUB] = i64Bin((a, b) => a - b);
NUMERIC_OPS[OP.I64_MUL] = i64Bin((a, b) => a * b);
NUMERIC_OPS[OP.I64_DIV_S] = (p) => {
  const b = asI64(p()), a = asI64(p());
  if (b === 0n) return err("integer divide by zero");
  if (a === I64_MIN && b === -1n) return err("integer overflow");
  return ok(BigInt.asIntN(64, a / b));
};
NUMERIC_OPS[OP.I64_DIV_U] = (p) => {
  const b = asI64(p()) & U64_MASK, a = asI64(p()) & U64_MASK;
  return b === 0n ? err("integer divide by zero") : ok(BigInt.asIntN(64, a / b));
};
NUMERIC_OPS[OP.I64_REM_S] = (p) => {
  const b = asI64(p()), a = asI64(p());
  return b === 0n ? err("integer divide by zero") : ok(BigInt.asIntN(64, a % b));
};
NUMERIC_OPS[OP.I64_REM_U] = (p) => {
  const b = asI64(p()) & U64_MASK, a = asI64(p()) & U64_MASK;
  return b === 0n ? err("integer divide by zero") : ok(BigInt.asIntN(64, a % b));
};
NUMERIC_OPS[OP.I64_AND] = i64Bin((a, b) => a & b);
NUMERIC_OPS[OP.I64_OR] = i64Bin((a, b) => a | b);
NUMERIC_OPS[OP.I64_XOR] = i64Bin((a, b) => a ^ b);
NUMERIC_OPS[OP.I64_SHL] = i64Bin((a, b) => a << (b & 63n));
NUMERIC_OPS[OP.I64_SHR_S] = i64Bin((a, b) => a >> (b & 63n));
NUMERIC_OPS[OP.I64_SHR_U] = (p) => {
  const b = asI64(p()) & 63n, a = asI64(p()) & U64_MASK;
  return ok(BigInt.asIntN(64, a >> b));
};
NUMERIC_OPS[OP.I64_ROTL] = (p) => {
  const b = asI64(p()) & 63n, a = asI64(p()) & U64_MASK;
  return ok(BigInt.asIntN(64, (a << b) | (a >> ((64n - b) & 63n))));
};
NUMERIC_OPS[OP.I64_ROTR] = (p) => {
  const b = asI64(p()) & 63n, a = asI64(p()) & U64_MASK;
  return ok(BigInt.asIntN(64, (a >> b) | (a << ((64n - b) & 63n))));
};

NUMERIC_OPS[OP.F32_ABS] = (p) => ok((asU32(p()) & 0x7fff_ffff) | 0);
NUMERIC_OPS[OP.F32_NEG] = (p) => ok((asU32(p()) ^ 0x8000_0000) | 0);
NUMERIC_OPS[OP.F32_CEIL] = f32Un(Math.ceil);
NUMERIC_OPS[OP.F32_FLOOR] = f32Un(Math.floor);
NUMERIC_OPS[OP.F32_TRUNC] = f32Un(Math.trunc);
NUMERIC_OPS[OP.F32_NEAREST] = f32Un(nearestFloat);
NUMERIC_OPS[OP.F32_SQRT] = f32Un(Math.sqrt);
NUMERIC_OPS[OP.F32_ADD] = f32Bin((a, b) => a + b);
NUMERIC_OPS[OP.F32_SUB] = f32Bin((a, b) => a - b);
NUMERIC_OPS[OP.F32_MUL] = f32Bin((a, b) => a * b);
NUMERIC_OPS[OP.F32_DIV] = f32Bin((a, b) => a / b);
NUMERIC_OPS[OP.F32_MIN] = f32Bin(wasmMin);
NUMERIC_OPS[OP.F32_MAX] = f32Bin(wasmMax);
NUMERIC_OPS[OP.F32_COPYSIGN] = (p) => {
  const b = asU32(p()), a = asU32(p());
  return ok(((a & 0x7fff_ffff) | (b & 0x8000_0000)) | 0);
};

NUMERIC_OPS[OP.F64_ABS] = (p) => ok(BigInt.asIntN(64, asI64(p()) & 0x7fff_ffff_ffff_ffffn));
NUMERIC_OPS[OP.F64_NEG] = (p) => ok(BigInt.asIntN(64, asI64(p()) ^ 0x8000_0000_0000_0000n));
NUMERIC_OPS[OP.F64_CEIL] = f64Un(Math.ceil);
NUMERIC_OPS[OP.F64_FLOOR] = f64Un(Math.floor);
NUMERIC_OPS[OP.F64_TRUNC] = f64Un(Math.trunc);
NUMERIC_OPS[OP.F64_NEAREST] = f64Un(nearestFloat);
NUMERIC_OPS[OP.F64_SQRT] = f64Un(Math.sqrt);
NUMERIC_OPS[OP.F64_ADD] = f64Bin((a, b) => a + b);
NUMERIC_OPS[OP.F64_SUB] = f64Bin((a, b) => a - b);
NUMERIC_OPS[OP.F64_MUL] = f64Bin((a, b) => a * b);
NUMERIC_OPS[OP.F64_DIV] = f64Bin((a, b) => a / b);
NUMERIC_OPS[OP.F64_MIN] = f64Bin(wasmMin);
NUMERIC_OPS[OP.F64_MAX] = f64Bin(wasmMax);
NUMERIC_OPS[OP.F64_COPYSIGN] = (p) => {
  const b = asI64(p()) & U64_MASK, a = asI64(p()) & U64_MASK;
  return ok(BigInt.asIntN(64, (a & 0x7fff_ffff_ffff_ffffn) | (b & 0x8000_0000_0000_0000n)));
};

NUMERIC_OPS[OP.I32_WRAP_I64] = (p) => ok(Number(BigInt.asIntN(32, asI64(p()))) | 0);
NUMERIC_OPS[OP.I32_TRUNC_F32_S] = (p) => truncTrapI32S(f32BitsToNum(asU32(p())));
NUMERIC_OPS[OP.I32_TRUNC_F32_U] = (p) => truncTrapI32U(f32BitsToNum(asU32(p())));
NUMERIC_OPS[OP.I32_TRUNC_F64_S] = (p) => truncTrapI32S(f64BitsToNum(asI64(p())));
NUMERIC_OPS[OP.I32_TRUNC_F64_U] = (p) => truncTrapI32U(f64BitsToNum(asI64(p())));
NUMERIC_OPS[OP.I64_EXTEND_I32_S] = (p) => ok(BigInt(asI32(p())));
NUMERIC_OPS[OP.I64_EXTEND_I32_U] = (p) => ok(BigInt(asU32(p())));
NUMERIC_OPS[OP.I64_TRUNC_F32_S] = (p) => truncTrapI64S(f32BitsToNum(asU32(p())));
NUMERIC_OPS[OP.I64_TRUNC_F32_U] = (p) => truncTrapI64U(f32BitsToNum(asU32(p())));
NUMERIC_OPS[OP.I64_TRUNC_F64_S] = (p) => truncTrapI64S(f64BitsToNum(asI64(p())));
NUMERIC_OPS[OP.I64_TRUNC_F64_U] = (p) => truncTrapI64U(f64BitsToNum(asI64(p())));
NUMERIC_OPS[OP.F32_CONVERT_I32_S] = (p) => ok(f32NumToBits(Math.fround(asI32(p()))) | 0);
NUMERIC_OPS[OP.F32_CONVERT_I32_U] = (p) => ok(f32NumToBits(Math.fround(asU32(p()))) | 0);
NUMERIC_OPS[OP.F32_CONVERT_I64_S] = (p) => ok(f32NumToBits(i64ToF32Exact(asI64(p()))) | 0);
NUMERIC_OPS[OP.F32_CONVERT_I64_U] = (p) => ok(f32NumToBits(u64ToF32Exact(asI64(p()) & U64_MASK)) | 0);
NUMERIC_OPS[OP.F32_DEMOTE_F64] = (p) => ok(f32NumToBits(Math.fround(f64BitsToNum(asI64(p())))) | 0);
NUMERIC_OPS[OP.F64_CONVERT_I32_S] = (p) => ok(BigInt.asIntN(64, f64NumToBits(asI32(p()))));
NUMERIC_OPS[OP.F64_CONVERT_I32_U] = (p) => ok(BigInt.asIntN(64, f64NumToBits(asU32(p()))));
NUMERIC_OPS[OP.F64_CONVERT_I64_S] = (p) => ok(BigInt.asIntN(64, f64NumToBits(Number(asI64(p())))));
NUMERIC_OPS[OP.F64_CONVERT_I64_U] = (p) => ok(BigInt.asIntN(64, f64NumToBits(Number(asI64(p()) & U64_MASK))));
NUMERIC_OPS[OP.F64_PROMOTE_F32] = (p) => ok(BigInt.asIntN(64, f64NumToBits(f32BitsToNum(asU32(p())))));
NUMERIC_OPS[OP.I32_EXTEND8_S] = (p) => ok((asI32(p()) << 24) >> 24);
NUMERIC_OPS[OP.I32_EXTEND16_S] = (p) => ok((asI32(p()) << 16) >> 16);
NUMERIC_OPS[OP.I64_EXTEND8_S] = (p) => ok(BigInt.asIntN(8, asI64(p())));
NUMERIC_OPS[OP.I64_EXTEND16_S] = (p) => ok(BigInt.asIntN(16, asI64(p())));
NUMERIC_OPS[OP.I64_EXTEND32_S] = (p) => ok(BigInt.asIntN(32, asI64(p())));

export function execNumericOpcode(opcode: number, pop: () => WasmValue): Result<WasmValue, string> | null {
  const fn = NUMERIC_OPS[opcode];
  return fn ? fn(pop) : null;
}

type Saturation = (pop: () => WasmValue) => WasmValue;
const saturationOps: Record<number, Saturation> = {
  [FC_SUBOP.I32_TRUNC_SAT_F32_S]: pop => truncSatI32S(f32BitsToNum(asU32(pop()))),
  [FC_SUBOP.I32_TRUNC_SAT_F32_U]: pop => truncSatI32U(f32BitsToNum(asU32(pop()))) | 0,
  [FC_SUBOP.I32_TRUNC_SAT_F64_S]: pop => truncSatI32S(f64BitsToNum(asI64(pop()))),
  [FC_SUBOP.I32_TRUNC_SAT_F64_U]: pop => truncSatI32U(f64BitsToNum(asI64(pop()))) | 0,
  [FC_SUBOP.I64_TRUNC_SAT_F32_S]: pop => truncSatI64S(f32BitsToNum(asU32(pop()))),
  [FC_SUBOP.I64_TRUNC_SAT_F32_U]: pop => truncSatI64U(f32BitsToNum(asU32(pop()))),
  [FC_SUBOP.I64_TRUNC_SAT_F64_S]: pop => truncSatI64S(f64BitsToNum(asI64(pop()))),
  [FC_SUBOP.I64_TRUNC_SAT_F64_U]: pop => truncSatI64U(f64BitsToNum(asI64(pop()))),
};

function saturationOp(sub: number): Saturation {
  const fn = saturationOps[sub];
  if (!fn) assert.fail(`No saturation handler for validated 0xFC sub-opcode ${sub}`);
  return fn;
}

export function execFcTruncSat(sub: number, pop: () => WasmValue): WasmValue {
  return saturationOp(sub)(pop);
}

/**
 * Zero-allocation word-stack numeric evaluator (returns 0=ok, 1=div_zero, 2=int_overflow,
 * 3=invalid_conversion). Used by both plain interpreter and inline RPN.
 */
interface WordStackRef {
  stack: Uint32Array;
  sp: number;
}

const ZERO_ALLOC_REF: WordStackRef = { stack: new Uint32Array(0), sp: 0 };

function popI32Word(): number {
  return ZERO_ALLOC_REF.stack[--ZERO_ALLOC_REF.sp]! | 0;
}

function popI64Word(): bigint {
  const hi = BigInt(ZERO_ALLOC_REF.stack[--ZERO_ALLOC_REF.sp]! >>> 0);
  const lo = BigInt(ZERO_ALLOC_REF.stack[--ZERO_ALLOC_REF.sp]! >>> 0);
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

function pushI64Word(v: bigint): void {
  const u = BigInt.asUintN(64, v);
  ZERO_ALLOC_REF.stack[ZERO_ALLOC_REF.sp++] = Number(u & 0xffff_ffffn) >>> 0;
  ZERO_ALLOC_REF.stack[ZERO_ALLOC_REF.sp++] = Number(u >> 32n) >>> 0;
}

const POP_W2_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (let op = OP.I64_EQZ; op <= OP.I64_GE_U; op += 1) t[op] = 1;
  for (let op = OP.F64_EQ; op <= OP.F64_GE; op += 1) t[op] = 1;
  for (let op = OP.I64_CLZ; op <= OP.I64_ROTR; op += 1) t[op] = 1;
  for (let op = OP.F64_ABS; op <= OP.F64_COPYSIGN; op += 1) t[op] = 1;
  const extra = [
    OP.I32_WRAP_I64, OP.I32_TRUNC_F64_S, OP.I32_TRUNC_F64_U,
    OP.I64_TRUNC_F64_S, OP.I64_TRUNC_F64_U, OP.F32_CONVERT_I64_S,
    OP.F32_CONVERT_I64_U, OP.F32_DEMOTE_F64, OP.F64_CONVERT_I64_S,
    OP.F64_CONVERT_I64_U, OP.I64_EXTEND8_S, OP.I64_EXTEND16_S, OP.I64_EXTEND32_S,
  ];
  for (const op of extra) t[op] = 1;
  return t;
})();

function popW2Flag(opcode: number): boolean {
  return POP_W2_MASK[opcode] === 1;
}

function pushW2Flag(opcode: number): boolean {
  return (
    (opcode >= OP.I64_CLZ && opcode <= OP.I64_ROTR) ||
    (opcode >= OP.F64_ABS && opcode <= OP.F64_COPYSIGN) ||
    (opcode >= OP.I64_EXTEND_I32_S && opcode <= OP.I64_TRUNC_F64_U) ||
    (opcode >= OP.F64_CONVERT_I32_S && opcode <= OP.F64_PROMOTE_F32) ||
    (opcode >= OP.I64_EXTEND8_S && opcode <= OP.I64_EXTEND32_S)
  );
}

function execFastI32Pair(opcode: number, st: Uint32Array, spRef: { sp: number }): number {
  const b = st[--spRef.sp]! | 0;
  const a = st[spRef.sp - 1]! | 0;
  if (opcode === OP.I32_ADD) st[spRef.sp - 1] = (a + b) >>> 0;
  else if (opcode === OP.I32_SUB) st[spRef.sp - 1] = (a - b) >>> 0;
  else if (opcode === OP.I32_MUL) st[spRef.sp - 1] = Math.imul(a, b) >>> 0;
  else if (opcode === OP.I32_AND) st[spRef.sp - 1] = (a & b) >>> 0;
  else if (opcode === OP.I32_OR) st[spRef.sp - 1] = (a | b) >>> 0;
  else if (opcode === OP.I32_XOR) st[spRef.sp - 1] = (a ^ b) >>> 0;
  else if (opcode === OP.I32_SHL) st[spRef.sp - 1] = (a << (b & 31)) >>> 0;
  else if (opcode === OP.I32_SHR_S) st[spRef.sp - 1] = (a >> (b & 31)) >>> 0;
  else if (opcode === OP.I32_SHR_U) st[spRef.sp - 1] = a >>> (b & 31);
  else { spRef.sp += 1; return -1; }
  return 0;
}

export function execNumericOnWordStack(opcode: number, stack: Uint32Array, spRef: { sp: number }): number {
  if (opcode >= OP.I32_REINTERPRET_F32 && opcode <= OP.F64_REINTERPRET_I64) return 0;
  if (opcode >= OP.I32_ADD && opcode <= OP.I32_SHR_U) {
    const fast = execFastI32Pair(opcode, stack, spRef);
    if (fast === 0) return 0;
  }
  return runNumeric(numericOp(opcode), popW2Flag(opcode) ? popI64Word : popI32Word,
    pushW2Flag(opcode) ? putWide : putWord, stack, spRef);
}

function numericOp(opcode: number): NumericOpFn {
  const fn = NUMERIC_OPS[opcode];
  if (!fn) assert.fail(`No numeric handler for validated opcode 0x${opcode.toString(16)}`);
  return fn;
}

function putWide(value: WasmValue): void {
  pushI64Word(typeof value === "bigint" ? value : BigInt(value | 0));
}

function putWord(value: WasmValue): void {
  ZERO_ALLOC_REF.stack[ZERO_ALLOC_REF.sp++] = (typeof value === "bigint" ? Number(value) : value) >>> 0;
}

function runNumeric(fn: NumericOpFn, pop: () => WasmValue, put: (v: WasmValue) => void,
  stack: Uint32Array, spRef: { sp: number }): number {
  ZERO_ALLOC_REF.stack = stack;
  ZERO_ALLOC_REF.sp = spRef.sp;
  const res = fn(pop);
  if (res.ok) {
    put(res.value);
    spRef.sp = ZERO_ALLOC_REF.sp;
    return 0;
  }
  if (res.error === "integer divide by zero") return 1;
  return res.error === "integer overflow" ? 2 : 3;
}

// Resolve operation and stack widths once, when installing the RPN handler.
export function bindNumericWords(opcode: number) {
  if (opcode >= OP.I32_REINTERPRET_F32 && opcode <= OP.F64_REINTERPRET_I64) return () => 0;
  const fn = numericOp(opcode);
  const pop = popW2Flag(opcode) ? popI64Word : popI32Word;
  const put = pushW2Flag(opcode) ? putWide : putWord;
  return (stack: Uint32Array, spRef: { sp: number }) => runNumeric(fn, pop, put, stack, spRef);
}

function runSaturation(fn: Saturation, pop: () => WasmValue, put: (v: WasmValue) => void,
  stack: Uint32Array, spRef: { sp: number }): void {
  ZERO_ALLOC_REF.stack = stack;
  ZERO_ALLOC_REF.sp = spRef.sp;
  put(fn(pop));
  spRef.sp = ZERO_ALLOC_REF.sp;
}

export function bindSaturationWords(sub: number) {
  const fn = saturationOp(sub);
  const pop = (sub & 2) !== 0 ? popI64Word : popI32Word;
  const put = sub >= 4 ? putWide : putWord;
  return (stack: Uint32Array, spRef: { sp: number }) => runSaturation(fn, pop, put, stack, spRef);
}

export function execFcTruncSatOnWordStack(sub: number, stack: Uint32Array, spRef: { sp: number }): void {
  runSaturation(saturationOp(sub), (sub & 2) !== 0 ? popI64Word : popI32Word,
    sub >= 4 ? putWide : putWord, stack, spRef);
}
