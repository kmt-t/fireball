import { ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
import {
  PRINTK_LEVEL_DEBUG,
  PRINTK_LEVEL_ERROR,
  PRINTK_LEVEL_FATAL,
  PRINTK_LEVEL_INFO,
  PRINTK_LEVEL_WARN,
  type PrintkByteSink,
} from "../tier1_core/printk.ts";

export const LOG_LEVEL_DEBUG = PRINTK_LEVEL_DEBUG;
export const LOG_LEVEL_INFO = PRINTK_LEVEL_INFO;
export const LOG_LEVEL_WARN = PRINTK_LEVEL_WARN;
export const LOG_LEVEL_ERROR = PRINTK_LEVEL_ERROR;
export const LOG_LEVEL_FATAL = PRINTK_LEVEL_FATAL;
export const LOG_INVALID_ID = 0x0401;
export const PROF_LOG_FUNCTION_ENTER = 0x0501;
export const PROF_LOG_FUNCTION_EXIT = 0x0502;

const LEVEL_NAMES = ["DEBUG", "INFO", "WARN", "ERROR", "FATAL"] as const;
const SPEC_RE = /%([-+0 #]*)(\d*)(\.(\d+))?([diouxX%])/;

export interface LoggerPort {
  logEvent(level: number, dictId: number, arg0: number, arg1: number, arg2: number): void;
}

/**
 * Validate a printf format string against the printk.md §3.1 numeric subset
 * and return its argument count (0..maxArgs). Throws on invalid specifiers.
 */
export function validatePrintfFormat(format: string, maxArgs = 4): number {
  let args = 0;
  let i = 0;
  while (i < format.length) {
    if (format[i] !== "%") {
      i += 1;
      continue;
    }
    const m = SPEC_RE.exec(format.slice(i));
    if (!m || m.index !== 0) {
      throw new Error(`Invalid printk format specifier at offset ${i}: ${format}`);
    }
    if (m[5] !== "%") args += 1;
    i += m[0].length;
  }
  if (args > maxArgs) {
    throw new Error(`Format argument count ${args} exceeds max ${maxArgs}: ${format}`);
  }
  return args;
}

const RAW_LOG_FORMATS: readonly (readonly [number, string])[] = [
  // Tier 1 COOS & IPC diagnostic events (printk.md §3.3)
  [0x0101, "COOS: handoff limit reached (task=%d, count=%d)"],
  [0x0102, "COOS: task capacity exceeded (max=%d, attempted=%d)"],
  [0x0103, "COOS: duplicate task id rejected (task=%d)"],
  [0x0104, "COOS: irq queue overflow dropped (vector=%d, dropped_total=%d)"],
  [0x0105, "COOS: long task slice (task=%u, duration_ns=0x%08x%08x)"],
  [0x0106, "COOS: unhandled task exception (task=%u)"],
  [0x0201, "IPC: rbac denied (sender_role=%d, target_role=%d)"],
  [0x0202, "IPC: unknown uri routing failed (uri_handle=%d)"],
  [0x0203, "IPC: message too large (kv_count=%d, max=%d)"],
  [0x0204, "IPC: invalid ownership state (current_state=%d, op=%d)"],
  // Tier 2 interpreter & loader trap events (runtime_logging.md §4.2.1; 0x030a reserved)
  [0x0301, "TRAP: local stack capacity exceeded (pc=0x%08X)"],
  [0x0302, "TRAP: call frame capacity exceeded (pc=0x%08X)"],
  [0x0303, "TRAP: call stack capacity exceeded (pc=0x%08X)"],
  [0x0304, "TRAP: operand stack capacity exceeded (pc=0x%08X)"],
  [0x0305, "TRAP: import has no bound host handler (pc=0x%08X, func=%d)"],
  [0x0306, "TRAP: table index out of bounds (pc=0x%08X, slot=%d)"],
  [0x0307, "TRAP: table slot uninitialized (pc=0x%08X, slot=%d)"],
  [0x0308, "TRAP: indirect call signature mismatch (pc=0x%08X)"],
  [0x0309, "TRAP: unreachable instruction executed (pc=0x%08X)"],
  [0x030b, "TRAP: vMMIO region not configured (pc=0x%08X, addr=0x%08X)"],
  [0x030c, "TRAP: vMMIO access rejected (pc=0x%08X, status=%d)"],
  [0x030d, "TRAP: linear memory access out of bounds (pc=0x%08X, addr=0x%08X)"],
  [0x030e, "TRAP: memory access without a declared memory section (pc=0x%08X)"],
  [0x030f, "TRAP: integer divide by zero (pc=0x%08X)"],
  [0x0310, "TRAP: integer division overflow (pc=0x%08X)"],
  [0x0311, "TRAP: invalid float-to-integer conversion (pc=0x%08X)"],
  [0x0312, "TRAP: invalid WASM binary (pc=0x%08X)"],
  // Tier 1 invalid log diagnostic (printk.md §3.3)
  [LOG_INVALID_ID, "LOG: invalid log (id=0x%06x, level=%d)"],
  // Tier 3 profiler events (runtime_logging.md §4.2.2)
  [PROF_LOG_FUNCTION_ENTER, "PROFILE: enter function=%d call=%d tick=%d"],
  [PROF_LOG_FUNCTION_EXIT, "PROFILE: exit function=%d call=%d tick=%d"],
];

export const LOG_FORMAT_DICT = new ReadOnlyFlatMapView<string>(
  Uint32Array.from(RAW_LOG_FORMATS, (e) => e[0]),
  RAW_LOG_FORMATS.map((e) => e[1]),
);

export const LOG_ARITY = new ReadOnlyFlatMapView<number>(
  Uint32Array.from(RAW_LOG_FORMATS, (e) => e[0]),
  RAW_LOG_FORMATS.map((e) => validatePrintfFormat(e[1])),
);

function formatNumericArg(raw: number, conv: string, width: number, flags: string): string {
  let body: string;
  if (conv === "d" || conv === "i") body = String(raw | 0);
  else if (conv === "o") body = (raw >>> 0).toString(8);
  else if (conv === "x") body = (raw >>> 0).toString(16);
  else if (conv === "X") body = (raw >>> 0).toString(16).toUpperCase();
  else body = String(raw >>> 0);
  const pad = flags.includes("0") ? "0" : " ";
  return width > body.length ? body.padStart(width, pad) : body;
}

function renderFormat(format: string, args: readonly number[]): string {
  let argIdx = 0;
  return format.replace(/%([-+0 #]*)(\d*)(?:\.(\d+))?([diouxX%])/g, (_m, flags: string, w: string, _p: string, conv: string) => {
    if (conv === "%") return "%";
    const width = w ? Number.parseInt(w, 10) : 0;
    return formatNumericArg(args[argIdx++] ?? 0, conv, width, flags);
  });
}

function formatInvalid(id: number, level: number): string {
  return `[ERROR] LOG: invalid log (id=0x${(id >>> 0).toString(16).padStart(6, "0")}, level=${level | 0})\n`;
}

/**
 * Decode one printk wire record (`level:u8`, `id:u24 LE`, `arg[0..arity-1]:u32 LE`)
 * into `[LEVEL] message\n`, emitting `0x0401` text on unknown ID, bad level, or truncation.
 */
export function decodeLogRecord(bytes: Uint8Array, dict: ReadOnlyFlatMapView<string> = LOG_FORMAT_DICT): string {
  if (bytes.byteLength < 4) return formatInvalid(0xffffff, -1);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = dv.getUint32(0, true);
  const level = header & 0xff;
  const id = header >>> 8;
  const fmt = dict.find(id);
  const levelName = LEVEL_NAMES[level];
  if (!fmt || !levelName) return formatInvalid(id, level);
  const arity = validatePrintfFormat(fmt);
  if (bytes.byteLength < 4 + arity * 4) return formatInvalid(id, level);
  const args: number[] = new Array<number>(arity);
  for (let i = 0; i < arity; i += 1) args[i] = dv.getUint32(4 + i * 4, true);
  return `[${levelName}] ${renderFormat(fmt, args)}\n`;
}

export type LogResult = "success" | "overwritten" | "filtered";

export class Logger implements LoggerPort {
  private readonly sink: PrintkByteSink;
  private readonly dictionary: ReadOnlyFlatMapView<number>;
  private readonly ring: DataView;
  private readonly slotBytes: number;
  private readonly maxArgs: number;
  private readonly wire: Uint8Array;
  private readonly recordViews: Uint8Array[];
  private head = 0;
  private count = 0;
  private losses = 0;
  readonly capacity: number;
  readonly maxDictEntries: number;
  minLevel: number;

  constructor(
    bytes: number,
    sink: PrintkByteSink,
    minLevel = LOG_LEVEL_INFO,
    dictionary = LOG_ARITY,
    maxDictEntries = 128,
    maxArgs = 4,
    maxRecordSize = 4 + 4 * maxArgs,
  ) {
    this.maxArgs = maxArgs;
    this.maxDictEntries = maxDictEntries;
    this.slotBytes = Math.max(4 + 4 * maxArgs, maxRecordSize);
    if (!Number.isSafeInteger(bytes) || bytes < this.slotBytes) throw new RangeError("Log buffer cannot hold one record");
    if (dictionary.size > maxDictEntries) throw new RangeError(`Log dictionary size ${dictionary.size} exceeds ${maxDictEntries}`);
    this.wire = new Uint8Array(this.slotBytes);
    this.recordViews = Array.from({ length: maxArgs + 1 }, (_, i) => this.wire.subarray(0, 4 + 4 * i));
    this.capacity = Math.floor(bytes / this.slotBytes);
    this.ring = new DataView(new ArrayBuffer(this.capacity * this.slotBytes));
    this.sink = sink;
    this.dictionary = dictionary;
    this.minLevel = minLevel;
  }

  get dropped(): number { return this.losses; }
  get size(): number { return this.count; }

  private emitInvalidLog(id: number, level: number): void {
    const view = new DataView(this.wire.buffer, this.wire.byteOffset, 12);
    view.setUint32(0, (LOG_INVALID_ID << 8) | LOG_LEVEL_ERROR, true);
    view.setUint32(4, Number.isInteger(id) ? id >>> 0 : 0xffffffff, true);
    view.setInt32(8, Number.isInteger(level) ? level | 0 : -1, true);
    this.sink.writeBytes(this.recordViews[2]!);
  }

  private isValidEvent(level: number, id: number): boolean {
    if (!Number.isInteger(level) || level < LOG_LEVEL_DEBUG || level > LOG_LEVEL_FATAL) return false;
    if (!Number.isInteger(id) || id < 0 || id > 0xffffff) return false;
    const n = this.dictionary.find(id);
    return n !== undefined && Number.isInteger(n) && n >= 0 && n <= this.maxArgs;
  }

  logEvent(level: number, id: number, a = 0, b = 0, c = 0, d = 0): LogResult {
    if (!this.isValidEvent(level, id)) {
      this.emitInvalidLog(id, level);
      return "filtered";
    }
    if (level < this.minLevel) return "filtered";
    const pos = ((this.head + this.count) % this.capacity) * this.slotBytes;
    this.ring.setUint32(pos, (id << 8) | level, true);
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
      const pos = this.head * this.slotBytes;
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
