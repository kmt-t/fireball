/**
 * WebAssembly 1.0 MVP + {WasmFCSubset} opcode and value type constants.
 */
export const VALTYPE_I32 = 0x7f;
export const VALTYPE_I64 = 0x7e;
export const VALTYPE_F32 = 0x7d;
export const VALTYPE_F64 = 0x7c;
export const BLOCKTYPE_EMPTY = 0x40;

export type ValType = typeof VALTYPE_I32 | typeof VALTYPE_I64 | typeof VALTYPE_F32 | typeof VALTYPE_F64;

export const OP = {
  UNREACHABLE: 0x00,
  NOP: 0x01,
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  BR_TABLE: 0x0e,
  RETURN: 0x0f,
  CALL: 0x10,
  CALL_INDIRECT: 0x11,
  DROP: 0x1a,
  SELECT: 0x1b,
  LOCAL_GET: 0x20,
  LOCAL_SET: 0x21,
  LOCAL_TEE: 0x22,
  GLOBAL_GET: 0x23,
  GLOBAL_SET: 0x24,
  I32_LOAD: 0x28,
  I64_LOAD: 0x29,
  F32_LOAD: 0x2a,
  F64_LOAD: 0x2b,
  I32_LOAD8_S: 0x2c,
  I32_LOAD8_U: 0x2d,
  I32_LOAD16_S: 0x2e,
  I32_LOAD16_U: 0x2f,
  I64_LOAD8_S: 0x30,
  I64_LOAD8_U: 0x31,
  I64_LOAD16_S: 0x32,
  I64_LOAD16_U: 0x33,
  I64_LOAD32_S: 0x34,
  I64_LOAD32_U: 0x35,
  I32_STORE: 0x36,
  I64_STORE: 0x37,
  F32_STORE: 0x38,
  F64_STORE: 0x39,
  I32_STORE8: 0x3a,
  I32_STORE16: 0x3b,
  I64_STORE8: 0x3c,
  I64_STORE16: 0x3d,
  I64_STORE32: 0x3e,
  MEMORY_SIZE: 0x3f,
  MEMORY_GROW: 0x40,
  I32_CONST: 0x41,
  I64_CONST: 0x42,
  F32_CONST: 0x43,
  F64_CONST: 0x44,
  I32_EQZ: 0x45,
  I32_EQ: 0x46,
  I32_NE: 0x47,
  I32_LT_S: 0x48,
  I32_LT_U: 0x49,
  I32_GT_S: 0x4a,
  I32_GT_U: 0x4b,
  I32_LE_S: 0x4c,
  I32_LE_U: 0x4d,
  I32_GE_S: 0x4e,
  I32_GE_U: 0x4f,
  I64_EQZ: 0x50,
  I64_EQ: 0x51,
  I64_NE: 0x52,
  I64_LT_S: 0x53,
  I64_LT_U: 0x54,
  I64_GT_S: 0x55,
  I64_GT_U: 0x56,
  I64_LE_S: 0x57,
  I64_LE_U: 0x58,
  I64_GE_S: 0x59,
  I64_GE_U: 0x5a,
  F32_EQ: 0x5b,
  F32_NE: 0x5c,
  F32_LT: 0x5d,
  F32_GT: 0x5e,
  F32_LE: 0x5f,
  F32_GE: 0x60,
  F64_EQ: 0x61,
  F64_NE: 0x62,
  F64_LT: 0x63,
  F64_GT: 0x64,
  F64_LE: 0x65,
  F64_GE: 0x66,
  I32_CLZ: 0x67,
  I32_CTZ: 0x68,
  I32_POPCNT: 0x69,
  I32_ADD: 0x6a,
  I32_SUB: 0x6b,
  I32_MUL: 0x6c,
  I32_DIV_S: 0x6d,
  I32_DIV_U: 0x6e,
  I32_REM_S: 0x6f,
  I32_REM_U: 0x70,
  I32_AND: 0x71,
  I32_OR: 0x72,
  I32_XOR: 0x73,
  I32_SHL: 0x74,
  I32_SHR_S: 0x75,
  I32_SHR_U: 0x76,
  I32_ROTL: 0x77,
  I32_ROTR: 0x78,
  I64_CLZ: 0x79,
  I64_CTZ: 0x7a,
  I64_POPCNT: 0x7b,
  I64_ADD: 0x7c,
  I64_SUB: 0x7d,
  I64_MUL: 0x7e,
  I64_DIV_S: 0x7f,
  I64_DIV_U: 0x80,
  I64_REM_S: 0x81,
  I64_REM_U: 0x82,
  I64_AND: 0x83,
  I64_OR: 0x84,
  I64_XOR: 0x85,
  I64_SHL: 0x86,
  I64_SHR_S: 0x87,
  I64_SHR_U: 0x88,
  I64_ROTL: 0x89,
  I64_ROTR: 0x8a,
  F32_ABS: 0x8b,
  F32_NEG: 0x8c,
  F32_CEIL: 0x8d,
  F32_FLOOR: 0x8e,
  F32_TRUNC: 0x8f,
  F32_NEAREST: 0x90,
  F32_SQRT: 0x91,
  F32_ADD: 0x92,
  F32_SUB: 0x93,
  F32_MUL: 0x94,
  F32_DIV: 0x95,
  F32_MIN: 0x96,
  F32_MAX: 0x97,
  F32_COPYSIGN: 0x98,
  F64_ABS: 0x99,
  F64_NEG: 0x9a,
  F64_CEIL: 0x9b,
  F64_FLOOR: 0x9c,
  F64_TRUNC: 0x9d,
  F64_NEAREST: 0x9e,
  F64_SQRT: 0x9f,
  F64_ADD: 0xa0,
  F64_SUB: 0xa1,
  F64_MUL: 0xa2,
  F64_DIV: 0xa3,
  F64_MIN: 0xa4,
  F64_MAX: 0xa5,
  F64_COPYSIGN: 0xa6,
  I32_WRAP_I64: 0xa7,
  I32_TRUNC_F32_S: 0xa8,
  I32_TRUNC_F32_U: 0xa9,
  I32_TRUNC_F64_S: 0xaa,
  I32_TRUNC_F64_U: 0xab,
  I64_EXTEND_I32_S: 0xac,
  I64_EXTEND_I32_U: 0xad,
  I64_TRUNC_F32_S: 0xae,
  I64_TRUNC_F32_U: 0xaf,
  I64_TRUNC_F64_S: 0xb0,
  I64_TRUNC_F64_U: 0xb1,
  F32_CONVERT_I32_S: 0xb2,
  F32_CONVERT_I32_U: 0xb3,
  F32_CONVERT_I64_S: 0xb4,
  F32_CONVERT_I64_U: 0xb5,
  F32_DEMOTE_F64: 0xb6,
  F64_CONVERT_I32_S: 0xb7,
  F64_CONVERT_I32_U: 0xb8,
  F64_CONVERT_I64_S: 0xb9,
  F64_CONVERT_I64_U: 0xba,
  F64_PROMOTE_F32: 0xbb,
  I32_REINTERPRET_F32: 0xbc,
  I64_REINTERPRET_F64: 0xbd,
  F32_REINTERPRET_I32: 0xbe,
  F64_REINTERPRET_I64: 0xbf,
  I32_EXTEND8_S: 0xc0,
  I32_EXTEND16_S: 0xc1,
  I64_EXTEND8_S: 0xc2,
  I64_EXTEND16_S: 0xc3,
  I64_EXTEND32_S: 0xc4,
  PREFIX_FC: 0xfc,
} as const;

export const FC_SUBOP = {
  I32_TRUNC_SAT_F32_S: 0,
  I32_TRUNC_SAT_F32_U: 1,
  I32_TRUNC_SAT_F64_S: 2,
  I32_TRUNC_SAT_F64_U: 3,
  I64_TRUNC_SAT_F32_S: 4,
  I64_TRUNC_SAT_F32_U: 5,
  I64_TRUNC_SAT_F64_S: 6,
  I64_TRUNC_SAT_F64_U: 7,
  MEMORY_COPY: 10,
  MEMORY_FILL: 11,
} as const;

export function isValType(byte: number): byte is ValType {
  return byte === VALTYPE_I32 || byte === VALTYPE_I64 || byte === VALTYPE_F32 || byte === VALTYPE_F64;
}

/**
 * Packed static word-delta table for numeric/conversion/sign-ext opcodes (0x45..0xC4).
 * Encodes (popWords, pushWords) as ((pop << 4) | push). 0xFF marks an unused slot.
 * Data-driven lookup replaces giant switch/if chains and guarantees zero drift.
 */
export const NUMERIC_STACK_EFFECT: Uint8Array = (() => {
  const t = new Uint8Array(256).fill(0xff);
  const set = (from: number, to: number, pop: number, push: number): void => {
    const v = ((pop & 0xf) << 4) | (push & 0xf);
    for (let op = from; op <= to; op += 1) t[op] = v;
  };
  set(OP.I32_EQZ, OP.I32_EQZ, 1, 1);
  set(OP.I32_EQ, OP.I32_GE_U, 2, 1);
  set(OP.I64_EQZ, OP.I64_EQZ, 2, 1);
  set(OP.I64_EQ, OP.I64_GE_U, 4, 1);
  set(OP.F32_EQ, OP.F32_GE, 2, 1);
  set(OP.F64_EQ, OP.F64_GE, 4, 1);
  set(OP.I32_CLZ, OP.I32_POPCNT, 1, 1);
  set(OP.I32_ADD, OP.I32_ROTR, 2, 1);
  set(OP.I64_CLZ, OP.I64_POPCNT, 2, 2);
  set(OP.I64_ADD, OP.I64_ROTR, 4, 2);
  set(OP.F32_ABS, OP.F32_SQRT, 1, 1);
  set(OP.F32_ADD, OP.F32_COPYSIGN, 2, 1);
  set(OP.F64_ABS, OP.F64_SQRT, 2, 2);
  set(OP.F64_ADD, OP.F64_COPYSIGN, 4, 2);
  set(OP.I32_WRAP_I64, OP.I32_WRAP_I64, 2, 1);
  set(OP.I32_TRUNC_F32_S, OP.I32_TRUNC_F32_U, 1, 1);
  set(OP.I32_TRUNC_F64_S, OP.I32_TRUNC_F64_U, 2, 1);
  set(OP.I64_EXTEND_I32_S, OP.I64_EXTEND_I32_U, 1, 2);
  set(OP.I64_TRUNC_F32_S, OP.I64_TRUNC_F32_U, 1, 2);
  set(OP.I64_TRUNC_F64_S, OP.I64_TRUNC_F64_U, 2, 2);
  set(OP.F32_CONVERT_I32_S, OP.F32_CONVERT_I32_U, 1, 1);
  set(OP.F32_CONVERT_I64_S, OP.F32_CONVERT_I64_U, 2, 1);
  set(OP.F32_DEMOTE_F64, OP.F32_DEMOTE_F64, 2, 1);
  set(OP.F64_CONVERT_I32_S, OP.F64_CONVERT_I32_U, 1, 2);
  set(OP.F64_CONVERT_I64_S, OP.F64_CONVERT_I64_U, 2, 2);
  set(OP.F64_PROMOTE_F32, OP.F64_PROMOTE_F32, 1, 2);
  set(OP.I32_REINTERPRET_F32, OP.I32_REINTERPRET_F32, 1, 1);
  set(OP.I64_REINTERPRET_F64, OP.I64_REINTERPRET_F64, 2, 2);
  set(OP.F32_REINTERPRET_I32, OP.F32_REINTERPRET_I32, 1, 1);
  set(OP.F64_REINTERPRET_I64, OP.F64_REINTERPRET_I64, 2, 2);
  set(OP.I32_EXTEND8_S, OP.I32_EXTEND16_S, 1, 1);
  set(OP.I64_EXTEND8_S, OP.I64_EXTEND32_S, 2, 2);
  return t;
})();

const IMM_NONE = 0;
const IMM_BLOCK = 1;
const IMM_U32 = 2;
const IMM_U32_U32 = 3;
const IMM_BR_TABLE = 4;
const IMM_I32 = 5;
const IMM_I64 = 6;
const IMM_F32 = 7;
const IMM_F64 = 8;
const IMM_FC = 9;

const OPCODE_IMM_KIND: Uint8Array = (() => {
  const t = new Uint8Array(256);
  t[OP.BLOCK] = IMM_BLOCK;
  t[OP.LOOP] = IMM_BLOCK;
  t[OP.IF] = IMM_BLOCK;
  t[OP.BR] = IMM_U32;
  t[OP.BR_IF] = IMM_U32;
  t[OP.CALL] = IMM_U32;
  t[OP.LOCAL_GET] = IMM_U32;
  t[OP.LOCAL_SET] = IMM_U32;
  t[OP.LOCAL_TEE] = IMM_U32;
  t[OP.GLOBAL_GET] = IMM_U32;
  t[OP.GLOBAL_SET] = IMM_U32;
  t[OP.MEMORY_SIZE] = IMM_U32;
  t[OP.MEMORY_GROW] = IMM_U32;
  t[OP.CALL_INDIRECT] = IMM_U32_U32;
  t[OP.BR_TABLE] = IMM_BR_TABLE;
  t[OP.I32_CONST] = IMM_I32;
  t[OP.I64_CONST] = IMM_I64;
  t[OP.F32_CONST] = IMM_F32;
  t[OP.F64_CONST] = IMM_F64;
  t[OP.PREFIX_FC] = IMM_FC;
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) t[op] = IMM_U32_U32;
  return t;
})();

// Shared opcode attribute flags consumed by both Interpreter and JIT (interpreter.md §3/5).
export const OP_ATTR_TERMINATOR = 1 << 0;
export const OP_ATTR_BRANCH = 1 << 1;
export const OP_ATTR_CALL = 1 << 2;
export const OP_ATTR_MEMORY = 1 << 3;
export const OP_ATTR_TRAP = 1 << 4;

export const OPCODE_ATTR_TABLE: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (const op of [OP.BR, OP.BR_IF, OP.BR_TABLE, OP.IF, OP.ELSE, OP.END, OP.RETURN]) {
    t[op] = OP_ATTR_TERMINATOR | (op <= OP.BR_TABLE ? OP_ATTR_BRANCH : 0);
  }
  t[OP.CALL] = OP_ATTR_TERMINATOR | OP_ATTR_CALL;
  t[OP.CALL_INDIRECT] = OP_ATTR_TERMINATOR | OP_ATTR_CALL | OP_ATTR_TRAP;
  t[OP.UNREACHABLE] = OP_ATTR_TERMINATOR | OP_ATTR_TRAP;
  for (let op = OP.I32_LOAD; op <= OP.MEMORY_GROW; op += 1) t[op] = OP_ATTR_MEMORY | OP_ATTR_TRAP;
  for (const op of [OP.I32_DIV_S, OP.I32_DIV_U, OP.I32_REM_S, OP.I32_REM_U, OP.I64_DIV_S, OP.I64_DIV_U, OP.I64_REM_S, OP.I64_REM_U]) {
    t[op] = OP_ATTR_TRAP;
  }
  return t;
})();

export function isBlockTerminatorOpcode(opcode: number): boolean {
  return ((OPCODE_ATTR_TABLE[opcode] ?? 0) & OP_ATTR_TERMINATOR) !== 0;
}

/**
 * Skip the immediate operands of a single opcode starting right after the opcode byte.
 */
export function skipImmediate(
  _bytes: Uint8Array,
  offset: number,
  opcode: number,
  readU32: (pos: number) => { value: number; next: number },
  readI32: (pos: number) => { value: number; next: number },
  readI64: (pos: number) => { value: bigint; next: number },
): number {
  const kind = OPCODE_IMM_KIND[opcode] ?? IMM_NONE;
  if (kind === IMM_NONE) return offset;
  if (kind === IMM_BLOCK) return offset + 1;
  if (kind === IMM_U32) return readU32(offset).next;
  if (kind === IMM_U32_U32) return readU32(readU32(offset).next).next;
  if (kind === IMM_I32) return readI32(offset).next;
  if (kind === IMM_I64) return readI64(offset).next;
  if (kind === IMM_F32) return offset + 4;
  if (kind === IMM_F64) return offset + 8;
  if (kind === IMM_FC) {
    const sub = readU32(offset);
    if (sub.value === FC_SUBOP.MEMORY_COPY) return sub.next + 2;
    return sub.value === FC_SUBOP.MEMORY_FILL ? sub.next + 1 : sub.next;
  }
  const count = readU32(offset);
  let pos = count.next;
  for (let i = 0; i <= count.value; i += 1) pos = readU32(pos).next;
  return pos;
}
