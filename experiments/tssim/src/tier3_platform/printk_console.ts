import assert from "node:assert/strict";
import fs from "node:fs";
import type { PrintkByteSink, PrintkEventSink, PrintkRawByteSink } from "../tier1_core/printk.ts";
import {
  decodeLogRecord, LOG_DICTIONARY, LOG_INVALID_ID, LOG_LEVEL_ERROR, storeLogScalars, validLogHeader,
} from "../tier2_runtime/logging.ts";

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const UTF8_DECODER = new TextDecoder("utf-8");
const UTF8_ENCODER = new TextEncoder();

function encodeGroup(input: Uint8Array, i: number, output: Uint8Array, pos: number): void {
  const triple = (input[i]! << 16) | ((input[i + 1] ?? 0) << 8) | (input[i + 2] ?? 0);
  output[pos] = B64_ALPHABET.charCodeAt(triple >>> 18);
  output[pos + 1] = B64_ALPHABET.charCodeAt((triple >>> 12) & 63);
  output[pos + 2] = i + 1 < input.length ? B64_ALPHABET.charCodeAt((triple >>> 6) & 63) : 61;
  output[pos + 3] = i + 2 < input.length ? B64_ALPHABET.charCodeAt(triple & 63) : 61;
}

/** Events and Base64 borrow the same scratch space until synchronous return. */
export abstract class PrintkOutput implements PrintkEventSink, PrintkByteSink, PrintkRawByteSink {
  private readonly scratch: Uint8Array;
  readonly #chunks: readonly Uint8Array[];
  private readonly lf: Uint8Array;
  private readonly word: DataView;
  private readonly dictionary: typeof LOG_DICTIONARY;

  constructor(recordSize = 20, dictionary = LOG_DICTIONARY) {
    assert.ok(Number.isInteger(recordSize) && recordSize >= 12 && recordSize <= 1024 && recordSize % 4 === 0);
    this.scratch = new Uint8Array(recordSize);
    this.#chunks = Array.from({ length: recordSize / 4 }, (_, i) => this.scratch.subarray(0, 4 * (i + 1)));
    this.lf = this.scratch.subarray(0, 1);
    this.word = new DataView(this.scratch.buffer);
    this.dictionary = dictionary;
  }

  abstract writeRaw(bytes: Uint8Array): number;

  private output(bytes: Uint8Array): number {
    try {
      return this.writeRaw(bytes);
    } catch {
      return 0;
    }
  }

  protected decode(bytes: Uint8Array): string {
    return decodeLogRecord(bytes, this.dictionary.messages, this.dictionary.arities);
  }

  protected writeRecord(bytes: Uint8Array, _event: boolean): number {
    const text = UTF8_ENCODER.encode(this.decode(bytes));
    return this.output(text) === text.length ? bytes.length : 0;
  }

  writeBytes(bytes: Uint8Array): number {
    return this.writeRecord(bytes, false);
  }

  writeEvent(level: number, eventId: number, a = 0, b = 0, c = 0, d = 0): number {
    let n = validLogHeader(level, eventId) ? this.dictionary.arities.find(eventId) : undefined;
    if (n === undefined || n > 4 || 4 + 4 * n > this.scratch.length) {
      a = Number.isInteger(eventId) ? eventId >>> 0 : 0xffffffff;
      b = Number.isInteger(level) ? level >>> 0 : 0xffffffff;
      level = LOG_LEVEL_ERROR;
      eventId = LOG_INVALID_ID;
      n = 2;
    }
    this.word.setUint32(0, (eventId << 8) | level, true);
    storeLogScalars(this.word, 0, n, a, b, c, d);
    return this.writeRecord(this.#chunks[n]!, true);
  }

  writeBase64(data: Uint8Array): number {
    let written = 0, pos = 0;
    for (let i = 0; i < data.length; i += 3) {
      encodeGroup(data, i, this.scratch, pos);
      pos += 4;
      if (pos === this.scratch.length || i + 3 >= data.length) {
        const accepted = this.output(this.#chunks[pos / 4 - 1]!);
        written += accepted;
        if (accepted !== pos) return written;
        pos = 0;
      }
    }
    this.scratch[0] = 10;
    return written + this.output(this.lf);
  }
}

/** Capture copies for inspection. Decoded log text stays separate from guest stderr. */
export class BufferedPrintkSink extends PrintkOutput {
  readonly byteRecords: Uint8Array[] = [];
  readonly rawChunks: Uint8Array[] = [];
  readonly decodedLines: string[] = [];
  private readonly decodeOnWrite: boolean;

  constructor(decodeOnWrite = false, recordSize = 20, dictionary = LOG_DICTIONARY) {
    super(recordSize, dictionary);
    this.decodeOnWrite = decodeOnWrite;
  }

  protected override writeRecord(bytes: Uint8Array, event: boolean): number {
    this.byteRecords.push(bytes.slice());
    if (this.decodeOnWrite || event) this.decodedLines.push(this.decode(bytes));
    return bytes.length;
  }

  writeRaw(bytes: Uint8Array): number {
    this.rawChunks.push(bytes.slice());
    return bytes.length;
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

export class FilePrintkSink extends PrintkOutput {
  private readonly filePath: string;

  constructor(filePath: string, recordSize = 20) {
    super(recordSize);
    this.filePath = filePath;
  }

  writeRaw(bytes: Uint8Array): number {
    try {
      const fd = fs.openSync(this.filePath, "a");
      try {
        return fs.writeSync(fd, bytes);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return 0;
    }
  }
}
