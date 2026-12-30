/**
 * Zero-copy LEB128 and binary readers over ROM Uint8Array ({ROMParsing}).
 */
export class WasmDecodeError extends Error {
  readonly offset?: number;

  constructor(message: string, offset?: number) {
    super(message);
    this.name = "WasmDecodeError";
    this.offset = offset;
  }
}

/** A decoded value cannot fit the runtime's fixed representation. */
export class WasmRepresentationError extends WasmDecodeError {
  override name = "WasmRepresentationError";
}

export class ByteCursor {
  readonly bytes: Uint8Array;
  readonly end: number;
  offset: number;
  private readonly view: DataView;

  constructor(bytes: Uint8Array, offset = 0, end = bytes.byteLength) {
    this.bytes = bytes;
    this.offset = offset;
    this.end = end;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  readU8(): number {
    if (this.offset >= this.end) {
      throw new WasmDecodeError(`Unexpected EOF at offset ${this.offset}`);
    }
    const val = this.bytes[this.offset]!;
    this.offset += 1;
    return val;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.end) {
      throw new WasmDecodeError(`Slice out of bounds: offset=${this.offset} len=${length}`);
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readU32(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const byte = this.readU8();
      if (i === 4 && (byte & 0xf0) !== 0) {
        throw new WasmDecodeError("u32 LEB128 overflow");
      }
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
    }
    throw new WasmDecodeError("u32 LEB128 too long");
  }

  readI32(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const byte = this.readU8();
      if (i === 4) {
        const signExt = byte & 0x78;
        if ((byte & 0x80) !== 0 || (signExt !== 0 && signExt !== 0x78)) {
          throw new WasmDecodeError("i32 LEB128 overflow");
        }
      }
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if ((byte & 0x80) === 0) {
        if (shift < 32 && (byte & 0x40) !== 0) {
          result |= ~0 << shift;
        }
        return result | 0;
      }
    }
    throw new WasmDecodeError("i32 LEB128 too long");
  }

  readS33(): number {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const byte = this.readU8();
      if (i === 4) {
        const signExt = byte & 0x70;
        if ((byte & 0x80) !== 0 || (signExt !== 0 && signExt !== 0x70)) {
          throw new WasmDecodeError("s33 LEB128 overflow");
        }
      }
      // Keep all 35 encoded bits until sign extension. Bitwise OR narrows to i32.
      result += (byte & 0x7f) * (2 ** shift);
      shift += 7;
      if ((byte & 0x80) === 0) {
        if (shift < 33 && (byte & 0x40) !== 0) {
          return result - (2 ** shift);
        }
        if (i === 4 && (byte & 0x10) !== 0) {
          return result - (2 ** 35);
        }
        return result;
      }
    }
    throw new WasmDecodeError("s33 LEB128 too long");
  }

  readI64(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i += 1) {
      const byte = this.readU8();
      if (i === 9) {
        const signExt = byte & 0x7f;
        if ((byte & 0x80) !== 0 || (signExt !== 0 && signExt !== 0x7f)) {
          throw new WasmDecodeError("i64 LEB128 overflow");
        }
      }
      result |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
      if ((byte & 0x80) === 0) {
        if (shift < 64n && (byte & 0x40) !== 0) {
          result |= -1n << shift;
        }
        return BigInt.asIntN(64, result);
      }
    }
    throw new WasmDecodeError("i64 LEB128 too long");
  }

  readF32(): number {
    if (this.offset + 4 > this.end) {
      throw new WasmDecodeError("Unexpected EOF reading f32");
    }
    const val = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return val;
  }

  readF32Bits(): number {
    if (this.offset + 4 > this.end) {
      throw new WasmDecodeError("Unexpected EOF reading f32");
    }
    const val = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return val;
  }

  readF64(): number {
    if (this.offset + 8 > this.end) {
      throw new WasmDecodeError("Unexpected EOF reading f64");
    }
    const val = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return val;
  }

  readF64Bits(): bigint {
    if (this.offset + 8 > this.end) {
      throw new WasmDecodeError("Unexpected EOF reading f64");
    }
    const val = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return val;
  }

  readName(): string {
    const len = this.readU32();
    const raw = this.readBytes(len);
    return UTF8_DECODER.decode(raw);
  }
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encodeU32Leb128(value: number): number[] {
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export function encodeI32Leb128(value: number): number[] {
  let v = value | 0;
  const out: number[] = [];
  while (true) {
    const byte = v & 0x7f;
    v >>= 7;
    const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}

export function encodeI64Leb128(value: bigint): number[] {
  let v = BigInt.asIntN(64, value);
  const out: number[] = [];
  while (true) {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && (byte & 0x40) === 0) || (v === -1n && (byte & 0x40) !== 0);
    out.push(done ? byte : byte | 0x80);
    if (done) return out;
  }
}
