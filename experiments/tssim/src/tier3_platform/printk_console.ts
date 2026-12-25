import fs from "node:fs";
import type { PrintkByteSink, PrintkEventSink, PrintkRawByteSink } from "../tier1_core/printk.ts";
import { decodeLogRecord, LOG_ARITY } from "../tier2_runtime/logging.ts";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const UTF8_DECODER = new TextDecoder("utf-8");

function encodePrintkEvent(level: number, eventId: number, a0 = 0, a1 = 0, a2 = 0, a3 = 0): Uint8Array {
  const arity = LOG_ARITY.find(eventId);
  const args = [a0, a1, a2, a3];
  const len = arity !== undefined ? 4 + arity * 4 : 4;
  const buf = new Uint8Array(len);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, ((eventId & 0xffffff) << 8) | (level & 0xff), true);
  if (arity !== undefined) {
    for (let i = 0; i < arity; i += 1) dv.setUint32(4 + i * 4, args[i]! >>> 0, true);
  }
  return buf;
}

/**
 * Tier 3 Platform in-memory PrintkSink (captures dictionary records, raw stderr, Base64, and decoded text).
 */
export class BufferedPrintkSink implements PrintkEventSink, PrintkByteSink, PrintkRawByteSink {
  readonly byteRecords: Uint8Array[] = [];
  readonly rawChunks: Uint8Array[] = [];
  readonly decodedLines: string[] = [];
  private readonly decodeOnWrite: boolean;

  constructor(decodeOnWrite = false) {
    this.decodeOnWrite = decodeOnWrite;
  }

  writeBytes(bytes: Uint8Array): number {
    this.byteRecords.push(bytes.slice());
    if (this.decodeOnWrite) this.decodedLines.push(decodeLogRecord(bytes));
    return bytes.length;
  }

  writeRaw(bytes: Uint8Array): number {
    this.rawChunks.push(bytes.slice());
    return bytes.length;
  }

  writeEvent(level: number, eventId: number, a0 = 0, a1 = 0, a2 = 0, a3 = 0): number {
    const buf = encodePrintkEvent(level, eventId, a0, a1, a2, a3);
    this.byteRecords.push(buf);
    this.decodedLines.push(decodeLogRecord(buf));
    return buf.byteLength;
  }

  writeBase64(data: Uint8Array): number {
    const out: number[] = [];
    for (let i = 0; i < data.byteLength; i += 3) {
      const b0 = data[i]!;
      const has1 = i + 1 < data.byteLength;
      const has2 = i + 2 < data.byteLength;
      const b1 = has1 ? data[i + 1]! : 0;
      const b2 = has2 ? data[i + 2]! : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      out.push(
        B64_ALPHABET.charCodeAt((triple >>> 18) & 0x3f),
        B64_ALPHABET.charCodeAt((triple >>> 12) & 0x3f),
        has1 ? B64_ALPHABET.charCodeAt((triple >>> 6) & 0x3f) : 0x3d,
        has2 ? B64_ALPHABET.charCodeAt(triple & 0x3f) : 0x3d,
      );
    }
    out.push(0x0a);
    const encoded = new Uint8Array(out);
    this.rawChunks.push(encoded);
    return encoded.byteLength;
  }

  getRawText(): string {
    const total = this.rawChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const c of this.rawChunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    return UTF8_DECODER.decode(merged);
  }

  clear(): void {
    this.byteRecords.length = 0;
    this.rawChunks.length = 0;
    this.decodedLines.length = 0;
  }
}

/**
 * B-15: Injectable file-backed PrintkSink (`platform_driver.md`).
 */
export class FilePrintkSink implements PrintkEventSink, PrintkByteSink, PrintkRawByteSink {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  writeBytes(bytes: Uint8Array): number {
    fs.appendFileSync(this.filePath, decodeLogRecord(bytes), "utf8");
    return bytes.byteLength;
  }

  writeRaw(bytes: Uint8Array): number {
    fs.appendFileSync(this.filePath, bytes);
    return bytes.byteLength;
  }

  writeEvent(level: number, eventId: number, a0 = 0, a1 = 0, a2 = 0, a3 = 0): number {
    const buf = encodePrintkEvent(level, eventId, a0, a1, a2, a3);
    fs.appendFileSync(this.filePath, decodeLogRecord(buf), "utf8");
    return buf.byteLength;
  }
}
