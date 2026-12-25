import { ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
import type { PrintkByteSink } from "../tier1_core/printk.ts";

export const LOG_LEVEL_DEBUG = 0;
export const LOG_LEVEL_INFO = 1;
export const LOG_LEVEL_ERROR = 3;
export const PROF_LOG_FUNCTION_ENTER = 0x0501;
export const PROF_LOG_FUNCTION_EXIT = 0x0502;

export interface LoggerPort {
  logEvent(level: number, dictId: number, arg0: number, arg1: number, arg2: number): void;
}

// runtime_logging §4.2.1–2. The reserved 0x030a has no record length.
export const LOG_ARITY = new ReadOnlyFlatMapView(
  Uint32Array.of(
    0x0301, 0x0302, 0x0303, 0x0304, 0x0305, 0x0306, 0x0307, 0x0308, 0x0309,
    0x030b, 0x030c, 0x030d, 0x030e, 0x030f, 0x0310, 0x0311, 0x0312,
    PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT,
  ),
  [1, 1, 1, 1, 2, 2, 2, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 3, 3],
);

const SLOT_BYTES = 4 + 4 * 4;
export type LogResult = "success" | "overwritten" | "filtered" | "unknown";

export class Logger implements LoggerPort {
  private readonly sink: PrintkByteSink;
  private readonly dictionary: ReadOnlyFlatMapView<number>;
  private readonly ring: DataView;
  private readonly wire = new Uint8Array(SLOT_BYTES);
  private readonly recordViews = Array.from({ length: 5 }, (_, i) => this.wire.subarray(0, 4 + 4 * i));
  private head = 0;
  private count = 0;
  private losses = 0;
  readonly capacity: number;
  minLevel: number;

  constructor(bytes: number, sink: PrintkByteSink, minLevel = LOG_LEVEL_INFO, dictionary = LOG_ARITY) {
    if (!Number.isSafeInteger(bytes) || bytes < SLOT_BYTES) throw new RangeError("Log buffer cannot hold one record");
    this.capacity = Math.floor(bytes / SLOT_BYTES);
    this.ring = new DataView(new ArrayBuffer(this.capacity * SLOT_BYTES));
    this.sink = sink;
    this.dictionary = dictionary;
    this.minLevel = minLevel;
  }

  get dropped(): number { return this.losses; }
  get size(): number { return this.count; }

  logEvent(level: number, id: number, a = 0, b = 0, c = 0, d = 0): LogResult {
    if (level < this.minLevel) return "filtered";
    if (!Number.isInteger(id) || id < 0 || id > 0xffffff) return "unknown";
    const n = this.dictionary.find(id);
    if (n === undefined || !Number.isInteger(n) || n < 0 || n > 4) return "unknown";
    const pos = ((this.head + this.count) % this.capacity) * SLOT_BYTES;
    this.ring.setUint32(pos, (id << 8) | (level & 0xff), true);
    this.ring.setUint32(pos + 4, a, true);
    this.ring.setUint32(pos + 8, b, true);
    this.ring.setUint32(pos + 12, c, true);
    this.ring.setUint32(pos + 16, d, true);
    if (this.count === this.capacity) {
      this.head = (this.head + 1) % this.capacity;
      this.losses++;
      return "overwritten";
    }
    this.count++;
    return "success";
  }

  flush(batchSize = 32, interruptPending?: () => boolean): number {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("Invalid log batch size");
    let sent = 0;
    while (this.count > 0) {
      const pos = this.head * SLOT_BYTES;
      const id = this.ring.getUint32(pos, true) >>> 8;
      const record = this.recordViews[this.dictionary.find(id)!]!;
      for (let i = 0; i < record.length; i++) record[i] = this.ring.getUint8(pos + i);
      this.head = (this.head + 1) % this.capacity;
      this.count--;
      if (this.sink.writeBytes(record) !== record.length) this.losses++;
      sent++;
      if (sent % batchSize === 0 && interruptPending?.()) break;
    }
    return sent;
  }
}
