import { err, ok, type Result } from "../tier1_core/types.ts";
import type { WasmValue } from "./execution_context.ts";
import { FC_SUBOP, OP, VALTYPE_I64 } from "./wasm/opcodes.ts";

/**
 * Pure WebAssembly MVP + 0xFC saturating-conversion numeric semantics.
 */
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
  if (x >= 9223372036854775807) return 9223372036854775807n;
  if (x <= -9223372036854775808) return -9223372036854775808n;
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}
function truncSatI64U(x: number): bigint {
  if (Number.isNaN(x) || x <= 0) return 0n;
  if (x >= 18446744073709551615) return BigInt.asIntN(64, 18446744073709551615n);
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}

export function execNumericOpcode(opcode: number, pop: () => WasmValue): Result<WasmValue, string> | null {
  switch (opcode) {
    case OP.I32_EQZ: return ok(asI32(pop()) === 0 ? 1 : 0);
    case OP.I32_EQ: { const b = asI32(pop()), a = asI32(pop()); return ok(a === b ? 1 : 0); }
    case OP.I32_NE: { const b = asI32(pop()), a = asI32(pop()); return ok(a !== b ? 1 : 0); }
    case OP.I32_LT_S: { const b = asI32(pop()), a = asI32(pop()); return ok(a < b ? 1 : 0); }
    case OP.I32_LT_U: { const b = asU32(pop()), a = asU32(pop()); return ok(a < b ? 1 : 0); }
    case OP.I32_GT_S: { const b = asI32(pop()), a = asI32(pop()); return ok(a > b ? 1 : 0); }
    case OP.I32_GT_U: { const b = asU32(pop()), a = asU32(pop()); return ok(a > b ? 1 : 0); }
    case OP.I32_LE_S: { const b = asI32(pop()), a = asI32(pop()); return ok(a <= b ? 1 : 0); }
    case OP.I32_LE_U: { const b = asU32(pop()), a = asU32(pop()); return ok(a <= b ? 1 : 0); }
    case OP.I32_GE_S: { const b = asI32(pop()), a = asI32(pop()); return ok(a >= b ? 1 : 0); }
    case OP.I32_GE_U: { const b = asU32(pop()), a = asU32(pop()); return ok(a >= b ? 1 : 0); }
    case OP.I32_CLZ: return ok(Math.clz32(asU32(pop())));
    case OP.I32_CTZ: return ok(ctz32(asI32(pop())));
    case OP.I32_POPCNT: return ok(popcnt32(asI32(pop())));
    case OP.I32_ADD: { const b = asI32(pop()), a = asI32(pop()); return ok((a + b) | 0); }
    case OP.I32_SUB: { const b = asI32(pop()), a = asI32(pop()); return ok((a - b) | 0); }
    case OP.I32_MUL: { const b = asI32(pop()), a = asI32(pop()); return ok(Math.imul(a, b)); }
    case OP.I32_DIV_S: {
      const b = asI32(pop()), a = asI32(pop());
      if (b === 0) return err("integer divide by zero");
      if (a === -2147483648 && b === -1) return err("integer overflow");
      return ok(Math.trunc(a / b) | 0);
    }
    case OP.I32_DIV_U: {
      const b = asU32(pop()), a = asU32(pop());
      return b === 0 ? err("integer divide by zero") : ok(((a / b) >>> 0) | 0);
    }
    case OP.I32_REM_S: {
      const b = asI32(pop()), a = asI32(pop());
      return b === 0 ? err("integer divide by zero") : ok((a % b) | 0);
    }
    case OP.I32_REM_U: {
      const b = asU32(pop()), a = asU32(pop());
      return b === 0 ? err("integer divide by zero") : ok((a % b) | 0);
    }
    case OP.I32_AND: { const b = asI32(pop()), a = asI32(pop()); return ok(a & b); }
    case OP.I32_OR: { const b = asI32(pop()), a = asI32(pop()); return ok(a | b); }
    case OP.I32_XOR: { const b = asI32(pop()), a = asI32(pop()); return ok(a ^ b); }
    case OP.I32_SHL: { const b = asI32(pop()), a = asI32(pop()); return ok(a << (b & 31)); }
    case OP.I32_SHR_S: { const b = asI32(pop()), a = asI32(pop()); return ok(a >> (b & 31)); }
    case OP.I32_SHR_U: { const b = asI32(pop()), a = asI32(pop()); return ok((a >>> (b & 31)) | 0); }
    case OP.I32_ROTL: { const b = asI32(pop()) & 31, a = asU32(pop()); return ok(((a << b) | (a >>> ((32 - b) & 31))) | 0); }
    case OP.I32_ROTR: { const b = asI32(pop()) & 31, a = asU32(pop()); return ok(((a >>> b) | (a << ((32 - b) & 31))) | 0); }

    case OP.I64_EQZ: return ok(asI64(pop()) === 0n ? 1 : 0);
    case OP.I64_EQ: { const b = asI64(pop()), a = asI64(pop()); return ok(a === b ? 1 : 0); }
    case OP.I64_NE: { const b = asI64(pop()), a = asI64(pop()); return ok(a !== b ? 1 : 0); }
    case OP.I64_LT_S: { const b = asI64(pop()), a = asI64(pop()); return ok(a < b ? 1 : 0); }
    case OP.I64_LT_U: { const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop())); return ok(a < b ? 1 : 0); }
    case OP.I64_GT_S: { const b = asI64(pop()), a = asI64(pop()); return ok(a > b ? 1 : 0); }
    case OP.I64_GT_U: { const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop())); return ok(a > b ? 1 : 0); }
    case OP.I64_LE_S: { const b = asI64(pop()), a = asI64(pop()); return ok(a <= b ? 1 : 0); }
    case OP.I64_LE_U: { const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop())); return ok(a <= b ? 1 : 0); }
    case OP.I64_GE_S: { const b = asI64(pop()), a = asI64(pop()); return ok(a >= b ? 1 : 0); }
    case OP.I64_GE_U: { const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop())); return ok(a >= b ? 1 : 0); }
    case OP.I64_ADD: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a + b)); }
    case OP.I64_SUB: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a - b)); }
    case OP.I64_MUL: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a * b)); }
    case OP.I64_AND: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a & b)); }
    case OP.I64_OR: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a | b)); }
    case OP.I64_XOR: { const b = asI64(pop()), a = asI64(pop()); return ok(BigInt.asIntN(64, a ^ b)); }
    case OP.I64_SHL: { const b = asI64(pop()) & 63n, a = asI64(pop()); return ok(BigInt.asIntN(64, a << b)); }
    case OP.I64_SHR_S: { const b = asI64(pop()) & 63n, a = asI64(pop()); return ok(BigInt.asIntN(64, a >> b)); }
    case OP.I64_SHR_U: { const b = asI64(pop()) & 63n, a = BigInt.asUintN(64, asI64(pop())); return ok(BigInt.asIntN(64, a >> b)); }

    case OP.F32_ADD: { const b = asF32(pop()), a = asF32(pop()); return ok(Math.fround(a + b)); }
    case OP.F32_SUB: { const b = asF32(pop()), a = asF32(pop()); return ok(Math.fround(a - b)); }
    case OP.F32_MUL: { const b = asF32(pop()), a = asF32(pop()); return ok(Math.fround(a * b)); }
    case OP.F32_DIV: { const b = asF32(pop()), a = asF32(pop()); return ok(Math.fround(a / b)); }
    case OP.F64_ADD: { const b = asF64(pop()), a = asF64(pop()); return ok(a + b); }
    case OP.F64_SUB: { const b = asF64(pop()), a = asF64(pop()); return ok(a - b); }
    case OP.F64_MUL: { const b = asF64(pop()), a = asF64(pop()); return ok(a * b); }
    case OP.F64_DIV: { const b = asF64(pop()), a = asF64(pop()); return ok(a / b); }

    case OP.I32_WRAP_I64: return ok(Number(BigInt.asIntN(32, asI64(pop()))) | 0);
    case OP.I64_EXTEND_I32_S: return ok(BigInt(asI32(pop())));
    case OP.I64_EXTEND_I32_U: return ok(BigInt(asU32(pop())));
    case OP.F32_CONVERT_I32_S: return ok(Math.fround(asI32(pop())));
    case OP.F32_CONVERT_I32_U: return ok(Math.fround(asU32(pop())));
    case OP.F64_CONVERT_I32_S: return ok(asI32(pop()));
    case OP.F64_CONVERT_I32_U: return ok(asU32(pop()));
    case OP.F32_DEMOTE_F64: return ok(Math.fround(asF64(pop())));
    case OP.F64_PROMOTE_F32: return ok(asF32(pop()));
    default: return null;
  }
}

export function execFcTruncSat(sub: number, pop: () => WasmValue): WasmValue | null {
  switch (sub) {
    case FC_SUBOP.I32_TRUNC_SAT_F32_S: return truncSatI32S(asF32(pop()));
    case FC_SUBOP.I32_TRUNC_SAT_F32_U: return truncSatI32U(asF32(pop())) | 0;
    case FC_SUBOP.I32_TRUNC_SAT_F64_S: return truncSatI32S(asF64(pop()));
    case FC_SUBOP.I32_TRUNC_SAT_F64_U: return truncSatI32U(asF64(pop())) | 0;
    case FC_SUBOP.I64_TRUNC_SAT_F32_S: return truncSatI64S(asF32(pop()));
    case FC_SUBOP.I64_TRUNC_SAT_F32_U: return truncSatI64U(asF32(pop()));
    case FC_SUBOP.I64_TRUNC_SAT_F64_S: return truncSatI64S(asF64(pop()));
    case FC_SUBOP.I64_TRUNC_SAT_F64_U: return truncSatI64U(asF64(pop()));
    default: return null;
  }
}
