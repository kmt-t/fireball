import { ByteCursor, WasmDecodeError, WasmRepresentationError } from "./leb128.ts";

// Wasm32Only: inspect only the first excluded construct, never execute or annotate it.
function readU64(cursor: ByteCursor): bigint {
  let value = 0n;
  for (let shift = 0n; shift <= 63n; shift += 7n) {
    const byte = cursor.readU8();
    if (shift === 63n && byte > 1) break;
    value |= BigInt(byte & 127) << shift;
    if (byte < 128) return value;
  }
  throw new WasmDecodeError("u64 LEB128 overflow");
}

export function rejectExtendedLimits(cursor: ByteCursor, flag: number, table: boolean): never {
  const shared = (flag & 2) !== 0;
  const wide = (flag & 4) !== 0;
  if (flag > 7 || (shared && (table || !(flag & 1)))) {
    throw new WasmDecodeError(`Invalid limits flag: 0x${flag.toString(16)}`);
  }
  const min = wide ? readU64(cursor) : BigInt(cursor.readU32());
  const max = !(flag & 1) ? min : wide ? readU64(cursor) : BigInt(cursor.readU32());
  if (min > max || (!table && max > (wide ? 1n << 48n : 65536n))) {
    throw new WasmDecodeError("Invalid extended limits");
  }
  throw new WasmRepresentationError(table ? "Table64" : shared ? "Shared memory" : "Memory64");
}

const atomicAlignment = [2, 3, 0, 1, 0, 1, 2];

function checkAtomic(cursor: ByteCursor, sub: number): void {
  if (sub === 3) {
    if (cursor.readU8() !== 0) throw new WasmDecodeError("Invalid atomic.fence immediate");
    return;
  }
  if (sub > 2 && (sub < 0x10 || sub > 0x4e)) throw new WasmDecodeError("Reserved Atomic opcode");
  // notify, wait32, wait64; then groups of seven load/store/RMW access widths.
  const align = sub < 3 ? (sub === 2 ? 3 : 2) : atomicAlignment[(sub - 0x10) % 7];
  if (cursor.readU32() !== align) throw new WasmDecodeError("Invalid Atomic alignment");
  cursor.readU32(); // wasm32 offset
}

function checkLane(cursor: ByteCursor, count: number): void {
  if (cursor.readU8() >= count) throw new WasmDecodeError("Invalid SIMD lane");
}

// Gaps in the SIMD instruction matrix. Relaxed SIMD ends at 0x113.
const reservedSimd = [
  0x9a, 0xa2, 0xa5, 0xa6, 0xaf, 0xb0, 0xb2, 0xb3, 0xb4, 0xbb,
  0xc2, 0xc5, 0xc6, 0xcf, 0xd0, 0xd2, 0xd3, 0xd4, 0xe2, 0xee,
];
const simdAlignment = [4, 3, 3, 3, 3, 3, 3, 0, 1, 2, 3, 4];
const laneCount = [16, 16, 16, 8, 8, 8, 4, 4, 2, 2, 4, 4, 2, 2];

function checkSimd(cursor: ByteCursor, sub: number): void {
  if (sub > 0x113 || reservedSimd.includes(sub)) throw new WasmDecodeError("Reserved SIMD opcode");
  if (sub === 12) cursor.readBytes(16); // v128.const
  else if (sub === 13) {
    for (let i = 0; i < 16; ++i) checkLane(cursor, 32); // i8x16.shuffle
  } else if (sub >= 0x15 && sub <= 0x22) checkLane(cursor, laneCount[sub - 0x15]!);
  else if (sub <= 11 || (sub >= 0x54 && sub <= 0x5d)) {
    checkSimdMemory(cursor, sub);
  }
}

function checkSimdMemory(cursor: ByteCursor, sub: number): void {
  const lane = sub >= 0x54 && sub <= 0x5b;
  const align = sub <= 11 ? simdAlignment[sub]! : lane ? sub % 4 : sub - 0x5a;
  if (cursor.readU32() > align) throw new WasmDecodeError("Invalid SIMD alignment");
  cursor.readU32();
  if (lane) checkLane(cursor, 16 >> align);
}

export function rejectExtendedInstruction(cursor: ByteCursor, prefix: 0xfd | 0xfe, pc: number): never {
  const sub = cursor.readU32();
  if (prefix === 0xfd) checkSimd(cursor, sub);
  else checkAtomic(cursor, sub);
  if (!cursor.remaining) throw new WasmDecodeError("Missing function end", pc);
  throw new WasmRepresentationError(prefix === 0xfd ? "SIMD instruction" : "Atomic instruction", pc);
}
