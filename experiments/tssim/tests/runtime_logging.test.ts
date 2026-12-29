import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { ReadOnlyFlatMapView } from "../src/tier1_core/containers.ts";
import {
  buildLogDictionary,
  decodeLogRecord,
  LOG_FORMAT_DICT,
  LOG_LEVEL_ERROR,
  LOG_LEVEL_WARN,
  Logger,
  validatePrintfFormat,
} from "../src/tier2_runtime/logging.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BufferedPrintkSink, FilePrintkSink, PrintkOutput } from "../src/tier3_platform/printk_console.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("TEST-LOG-11: the logger borrows the supplied sorted dictionary", () => {
  const keys = Uint32Array.of(16, 32);
  const arities = [1, 0];
  const dictionary = new ReadOnlyFlatMapView(keys, arities);
  const sink = new BufferedPrintkSink();
  const logger = new Logger(64, sink, 1, dictionary);
  assert.equal(logger["dictionary"], dictionary);
  assert.equal(dictionary["keys"], keys);
  assert.equal(dictionary["values"], arities);
  assert.equal("insert" in dictionary, false);
  logger.logEvent(1, 32);
  logger.logEvent(1, 16, 100);
  assert.equal(logger.flush(), 2);
  assert.deepEqual(sink.byteRecords, [
    Uint8Array.of(1, 32, 0, 0),
    Uint8Array.of(1, 16, 0, 0, 100, 0, 0, 0),
  ]);
});

test("TEST-LOG-01/15: encode u24 IDs and only the dictionary arguments, little endian", () => {
  const sink = new BufferedPrintkSink();
  const dictionary = new ReadOnlyFlatMapView(Uint32Array.of(1, 0xabcdef), [0, 4]);
  const logger = new Logger(64, sink, 1, dictionary);
  logger.logEvent(3, 0xabcdef, 0x12345678, 0x80000000, 0xffffffff, 42);
  logger.logEvent(1, 1, 123);
  assert.equal(logger.flush(), 2);
  assert.deepEqual(sink.byteRecords, [
    Uint8Array.of(3, 0xef, 0xcd, 0xab, 0x78, 0x56, 0x34, 0x12, 0, 0, 0, 128, 255, 255, 255, 255, 42, 0, 0, 0),
    Uint8Array.of(1, 1, 0, 0),
  ]);
});

test("TEST-LOG-04/05/07: filter before overwrite and resume FIFO at a batch boundary", () => {
  const sink = new BufferedPrintkSink();
  const logger = new Logger(80, sink, 2);
  assert.equal(logger.capacity, 4);
  for (let i = 0; i < 6; i++) {
    assert.equal(logger.logEvent(3, 0x0309, i), i < 4 ? "success" : "overwritten");
  }
  assert.equal(logger.logEvent(1, 0x0309), "filtered");
  assert.equal(logger.logEvent(3, 0x030a), "filtered");
  assert.equal(logger.logEvent(3, 0x100000309), "filtered");
  assert.equal(logger.logEvent(-1, 0x0309), "filtered");
  assert.equal(logger.logEvent(5, 0x0309), "filtered");
  assert.equal(logger.logEvent(Number.NaN, 0x0309), "filtered");
  assert.equal(sink.byteRecords.length, 5);
  for (const diag of sink.byteRecords) {
    assert.equal(diag.length, 12);
    assert.deepEqual([...diag.slice(0, 4)], [3, 0x01, 0x04, 0x00]);
  }
  sink.clear();
  assert.equal(logger.dropped, 2);
  assert.equal(logger.flush(2, () => true), 2);
  assert.equal(logger.size, 2);
  logger.logEvent(3, 0x0309, 6);
  assert.equal(logger.flush(), 3);
  assert.deepEqual(sink.byteRecords.map((r) => r[4]), [2, 3, 4, 5, 6]);
});

test("Short and refused writes count once each and are never retried", () => {
  const writes: number[] = [];
  const logger = new Logger(64, {
    writeBytes(record) {
      writes.push(record[4]!);
      return writes.length === 1 ? 0 : record.length - 1;
    },
  });
  logger.logEvent(3, 0x0309, 11);
  logger.logEvent(3, 0x0309, 12);
  logger.flush();
  assert.equal(logger.flush(), 0);
  assert.equal(logger.dropped, 2);
  assert.deepEqual(writes, [11, 12]);
});

test("TEST-LOG-06/10/12: built-in profiler and trap log reach printk in order only at idle", () => {
  const sys = createSystem({
    config: { features: { enableJit: false, enableDebugger: false, enableObservability: false, enableProfiler: true } },
  });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "f", body: [OP.UNREACHABLE] }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  const result = sys.vsoc.callExport("f");
  assert.equal(result.kind, "trap");
  assert.equal(sys.printk.byteRecords.length, 0);
  sys.coos.runUntilIdle();
  const records = sys.printk.byteRecords;
  assert.deepEqual(records.map((r) => [r.length, ...r.slice(0, 4)]), [
    [16, 0, 1, 5, 0], [8, 3, 9, 3, 0], [16, 0, 2, 5, 0],
  ]);
  assert.equal(new DataView(records[1]!.buffer).getUint32(4, true), result.pc);
  assert.equal(sys.logger.size, 0);
});

test("An interrupt at idle leaves the next batch in the configured ring", () => {
  const sys = createSystem({ config: { logBufferSize: 1024 } });
  for (let i = 0; i < 33; i++) sys.logger.logEvent(3, 0x0309, i);
  assert.ok(sys.coos.notifyInterrupt({ vectorId: 1, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }));
  sys.coos.triggerIdle();
  assert.equal(sys.printk.byteRecords.length, 32);
  assert.equal(sys.logger.size, 1);
  sys.coos.runUntilIdle();
  assert.equal(sys.printk.byteRecords.length, 33);
  assert.equal(sys.printk.byteRecords[32]![4], 32);
});

test("validatePrintfFormat, Tier 1 dictionary decoding, writeEvent, and writeBase64 enforce printk contract", () => {
  assert.equal(validatePrintfFormat("hello %% %u 0x%08X"), 2);
  for (const bad of ["%s", "%08s", "%f", "%1$d", "%.*d", "%2%", "%p", "%c", "%*d", "%ld", "%", "%.d", "%d %d %d %d %d"]) {
    assert.throws(() => validatePrintfFormat(bad));
  }
  for (const id of [0x0101, 0x0102, 0x0103, 0x0104, 0x0105, 0x0106, 0x0201, 0x0202, 0x0203, 0x0204]) {
    assert.ok(LOG_FORMAT_DICT.find(id) !== undefined, `missing format for 0x${id.toString(16)}`);
  }

  const sink = new BufferedPrintkSink(true);
  assert.equal(sink.writeEvent(LOG_LEVEL_WARN, 0x0104, 7, 3), 12);
  assert.equal(sink.decodedLines[0], "[WARN] COOS: irq queue overflow dropped (vector=7, dropped_total=3)\n");
  assert.equal(sink.writeEvent(LOG_LEVEL_ERROR, 0x030e, 0x10), 8);
  assert.equal(sink.decodedLines[1], "[ERROR] TRAP: memory access without a declared memory section (pc=0x00000010)\n");
  assert.match(decodeLogRecord(Uint8Array.of(3, 0x99, 0x99, 0x00)), /LOG: invalid log \(id=0x009999, level=3\)/);
  assert.match(decodeLogRecord(Uint8Array.of(3, 0x09, 0x03, 0x00)), /LOG: invalid log/);
  assert.match(decodeLogRecord(Uint8Array.of(3, 0x09)), /LOG: invalid log/);

  sink.clear();
  assert.equal(sink.writeBase64(new Uint8Array(0)), 1);
  assert.equal(sink.getRawText(), "\n");
  sink.clear();
  assert.equal(sink.writeBase64(new TextEncoder().encode("fire")), 9);
  assert.equal(sink.getRawText(), "ZmlyZQ==\n");

  assert.throws(() => new Logger(64, sink, 1, new ReadOnlyFlatMapView(Uint32Array.of(1, 2), [0, 0]), 1));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-log-"));
  const file = path.join(dir, "printk.log");
  try {
    const fsink = new FilePrintkSink(file);
    assert.equal(fsink.writeEvent(LOG_LEVEL_WARN, 0x0104, 7, 3), 12);
    fsink.writeBytes(Uint8Array.of(LOG_LEVEL_ERROR, 0x09, 0x03, 0x00, 4, 0, 0, 0));
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /\[WARN\] COOS: irq queue overflow dropped \(vector=7, dropped_total=3\)/);
    assert.match(text, /TRAP: unreachable instruction executed/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TEST-LOG-01/08/09: configured slots, borrowed words and rejected scalars preserve a full ring", () => {
  const sys = createSystem({ config: { logMaxArguments: 3, logMaxRecordSize: 16, logBufferSize: 64 } });
  const logger = sys.logger;
  assert.equal(logger.capacity, 4);
  const ring = logger["ring"];
  for (let i = 0; i < 4; i++) assert.equal(logger.logEvent(3, 0x0501, i, 2, 3), "success");
  for (const invalid of [-1, 0x100000000, NaN, 1.25]) {
    assert.throws(() => logger.logEvent(3, 0x0501, 9, 9, invalid), /u32/);
  }
  // @ts-expect-error Internal logs never accept a runtime message.
  assert.throws(() => logger.logEvent(3, 0x0309, "42"), /u32/);
  assert.equal(logger.flush(), 4);
  assert.deepEqual(sys.printk.byteRecords.map(r => [r.length, r[4]]), [[16, 0], [16, 1], [16, 2], [16, 3]]);
  assert.equal(logger["ring"], ring);
  assert.equal(logger.dropped, 0);
  sys.destroy();
  for (const n of [2, 3.5, 256]) {
    assert.throws(() => createSystem({ config: { logMaxArguments: n, logMaxRecordSize: 4 + 4 * n } }), /LOG_MAX_ARGUMENTS/);
  }
  const dict = buildLogDictionary(Uint32Array.of(1), ["%u %u %u %u %u"], 5);
  const sink = new BufferedPrintkSink(true, 24, dict);
  const wide = new Logger(64, sink, 1, dict.arities, 1, 5);
  const words = Uint32Array.of(1, 2, 3, 4, 5);
  assert.throws(() => wide.logEvent(1, 1, 1, 2, 3, 4), /borrowed/);
  assert.throws(() => wide.logEvent(1, 1, words.subarray(1)));
  wide.logEvent(1, 1, words);
  words.fill(0);
  assert.equal(wide.flush(), 1);
  assert.deepEqual(sink.decodedLines, ["[INFO] 1 2 3 4 5\n"]);
});

test("TEST-LOG-02/03/11: independent numeric records obey sign, alternate form, width and precision", () => {
  const formats = ["%+06i %#08X %-5.3u % #o", "%.0d|%#.0o|% .4d|%#x"];
  const keys = Uint32Array.of(1, 2);
  const dict = buildLogDictionary(keys, formats);
  assert.equal(dict.messages["values"], formats);
  assert.equal(dict.arities["keys"], keys);
  for (const ids of [[2, 1], [1, 1], [1, 0x1000000]]) {
    assert.throws(() => buildLogDictionary(Uint32Array.from(ids), formats), /sorted unique/);
  }
  assert.throws(() => buildLogDictionary(keys, formats, 3), /exceeds/);
  const first = Uint8Array.of(2, 1, 0, 0, 254, 255, 255, 255, 171, 0, 0, 0, 7, 0, 0, 0, 8, 0, 0, 0);
  const second = Uint8Array.of(4, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0);
  assert.equal(decodeLogRecord(first, dict.messages), "[WARN] -00002 0X0000AB 007   010\n");
  assert.equal(decodeLogRecord(second, dict.messages), "[FATAL] |0| 0002|0\n");
});

test("TEST-LOG-04..08: batch interruption, resume, empty flush and reuse of the exact wire view", () => {
  const values: number[] = [];
  let previous: Uint8Array | undefined;
  let checks = 0;
  const logger = new Logger(80, { writeBytes(record) {
    if (previous) assert.equal(previous, record);
    previous = record;
    values.push(record[4]!);
    return record.length;
  } }, LOG_LEVEL_WARN);
  for (const level of [0, 1]) assert.equal(logger.logEvent(level, 0x0309), "filtered");
  for (let i = 0; i < 6; i++) logger.logEvent(2, 0x0309, i);
  const pending = () => { checks++; return true; };
  assert.equal(logger.flush(2, pending), 2);
  assert.deepEqual(values, [2, 3]);
  assert.equal(logger.size, 2);
  assert.equal(logger.flush(), 2);
  assert.equal(logger.flush(2, pending), 0);
  assert.equal(checks, 1);
  assert.equal(logger.logEvent(3, 0x0309, 6), "success");
  assert.equal(logger.flush(), 1);
  assert.deepEqual(values, [2, 3, 4, 5, 6]);
  assert.equal(logger.dropped, 2);
});

test("TEST-LOG-12: direct and nested divide traps report PC 10 before unwinding", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }, { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      { typeIndex: 0, locals: [], body: [] },
      { typeIndex: 1, locals: [], exportName: "direct", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I32_DIV_S).bytes },
      { typeIndex: 1, locals: [], exportName: "caller", body: new CodeBuilder().localGet(0).localGet(1).call(1).bytes },
    ],
  });
  for (const entry of ["direct", "caller"]) {
    const sys = createSystem({ mode: "interpreter", config: { features: { enableProfiler: false, enableObservability: false, enableDebugger: false, enableJit: false } } });
    assert.ok(sys.vsoc.load(wasm).ok);
    const out = sys.vsoc.callExport(entry, [9, 0]);
    assert.ok(out.kind === "trap");
    assert.deepEqual([out.functionId, out.pc], [1, 10]);
    assert.equal(sys.printk.byteRecords.length, 0);
    sys.coos.runUntilIdle();
    assert.deepEqual(sys.printk.byteRecords, [Uint8Array.of(3, 15, 3, 0, 10, 0, 0, 0)]);
    assert.deepEqual(sys.printk.decodedLines, ["[ERROR] TRAP: integer divide by zero (pc=0x0000000A)\n"]);
    sys.destroy();
  }
});

test("TEST-LOG-13/14: compare the runtime and Tier 1 dictionaries with the published event tables", () => {
  function checkTable(path: string, first: number, last: number) {
    const text = fs.readFileSync(new URL("../../../docs/components/" + path, import.meta.url), "utf8");
    const seen = new Set<number>();
    for (const line of text.split("\n")) {
      const row = line.split("|");
      const key = row[1]?.trim().match(/^`(0x[0-9a-fA-F]{4})`$/);
      if (!key) continue;
      const id = Number(key[1]);
      if (id < first || id > last) continue;
      assert.ok(!seen.has(id));
      seen.add(id);
      if (id === 0x030a) {
        assert.equal(LOG_FORMAT_DICT.find(id), undefined);
        continue;
      }
      const fmt = row[4]?.trim().match(/^`(.+)`$/)?.[1];
      assert.ok(fmt);
      assert.equal(LOG_FORMAT_DICT.find(id), fmt);
    }
    assert.equal(seen.size, last - first + 1);
  }
  checkTable("tier2_runtime/runtime_logging.md", 0x0301, 0x0312);
  checkTable("tier2_runtime/runtime_logging.md", 0x0501, 0x0502);
  checkTable("tier1_core/printk.md", 0x0101, 0x0106);
  checkTable("tier1_core/printk.md", 0x0201, 0x0204);
  checkTable("tier1_core/printk.md", 0x0401, 0x0401);
  assert.equal(LOG_FORMAT_DICT.size, 30);
});

test("TEST-LOG-14: all COOS and IPC events use the same synchronous record format", () => {
  const sink = new BufferedPrintkSink();
  const expected = [
    [2, 0x0101, 12, "COOS: handoff limit reached (task=1, count=2)"],
    [3, 0x0102, 12, "COOS: task capacity exceeded (max=1, attempted=2)"],
    [3, 0x0103, 8, "COOS: duplicate task id rejected (task=1)"],
    [2, 0x0104, 12, "COOS: irq queue overflow dropped (vector=1, dropped_total=2)"],
    [2, 0x0105, 16, "COOS: long task slice (task=1, duration_ns=0x0000000200000003)"],
    [3, 0x0106, 8, "COOS: unhandled task exception (task=1)"],
    [2, 0x0201, 12, "IPC: rbac denied (sender_role=1, target_role=2)"],
    [2, 0x0202, 8, "IPC: unknown uri routing failed (uri_handle=1)"],
    [3, 0x0203, 12, "IPC: message too large (kv_count=1, max=2)"],
    [3, 0x0204, 12, "IPC: invalid ownership state (current_state=1, op=2)"],
  ] as const;
  for (const [level, id, size, text] of expected) {
    assert.equal(sink.writeEvent(level, id, 1, 2, 3, 4), size);
    assert.equal(sink.decodedLines.at(-1), (level === 2 ? "[WARN] " : "[ERROR] ") + text + "\n");
    assert.equal(sink.byteRecords.at(-1)?.length, size);
  }
});

test("TEST-LOG-15/17: zero through four arguments decode at flush with one shared dictionary", () => {
  const dict = buildLogDictionary(Uint32Array.of(1, 2, 3, 4, 5), [
    "完了 %%", "%u", "value=%d hex=%08X", "%u/%i/%x", "%u %d %o %#x",
  ]);
  const sink = new BufferedPrintkSink(true, 20, dict);
  const log = new Logger(128, sink, 0, dict.arities);
  for (let i = 0; i <= 4; i++) assert.equal(log.logEvent(i, i + 1, 42, 171, 0, 31), "success");
  assert.deepEqual(sink.decodedLines, []);
  assert.equal(log.flush(), 5);
  for (let i = 0; i <= 4; i++) {
    const raw = [i, i + 1, 0, 0, 42, 0, 0, 0, 171, 0, 0, 0, 0, 0, 0, 0, 31, 0, 0, 0];
    assert.deepEqual(sink.byteRecords[i], Uint8Array.from(raw.slice(0, 4 + 4 * i)));
  }
  assert.deepEqual(sink.decodedLines, [
    "[DEBUG] 完了 %\n", "[INFO] 42\n", "[WARN] value=42 hex=000000AB\n",
    "[ERROR] 42/171/0\n", "[FATAL] 42 171 0 0x1f\n",
  ]);
});

test("TEST-LOG-16: unknown IDs, bad levels and incomplete records cannot consume a following header", () => {
  const sink = new BufferedPrintkSink(true);
  const log = new Logger(64, sink);
  log.logEvent(1, 0x0309, 1);
  for (const [level, id] of [[5, 0x0309], [1, 0xff00aa]] as const) {
    assert.equal(log.logEvent(level, id), "filtered");
    assert.equal(log.size, 1);
    assert.equal(sink.writeEvent(level, id), 12);
    assert.deepEqual(sink.byteRecords.at(-1), sink.byteRecords.at(-2));
  }
  assert.equal(log.flush(), 1);
  assert.equal(sink.decodedLines.at(-1), "[INFO] TRAP: unreachable instruction executed (pc=0x00000001)\n");
  const next = [3, 9, 3, 0, 10, 0, 0, 0];
  for (const bytes of [[], [3], [3, 9, 3], next.slice(0, 7), [3, 99, 0, 0, ...next],
    [5, 9, 3, 0, 0, 0, 0, 0], [...next, ...next]]) {
    assert.match(decodeLogRecord(Uint8Array.from(bytes)), /^\[ERROR\] LOG: invalid log \(id=0x[0-9a-f]+, level=-?\d+\)\n$/);
  }
});

class TestOutput extends PrintkOutput {
  readonly chunks: Uint8Array[] = [];
  readonly buffers = new Set<ArrayBufferLike>();
  limit = Infinity;
  writeRaw(bytes: Uint8Array): number {
    this.buffers.add(bytes.buffer);
    const n = Math.min(this.limit, bytes.length);
    this.limit -= n;
    this.chunks.push(bytes.slice(0, n));
    return n;
  }
}

test("TEST-LOG-17: physical text is UTF-8, a short or throwing sink loses exactly the attempted record", () => {
  const dict = buildLogDictionary(Uint32Array.of(1), ["値=%d"]);
  const output = new TestOutput(20, dict);
  const logger = new Logger(64, output, 1, dict.arities);
  logger.logEvent(1, 1, 8);
  assert.equal(output.chunks.length, 0);
  assert.equal(logger.flush(), 1);
  assert.deepEqual(output.chunks, [new TextEncoder().encode("[INFO] 値=8\n")]);
  assert.equal(logger.dropped, 0);
  output.limit = 1;
  for (const i of [1, 2]) logger.logEvent(1, 1, i);
  assert.equal(logger.flush(), 2);
  assert.equal(logger.dropped, 2);
  assert.equal(logger.flush(), 0);
  assert.deepEqual(output.chunks.map(c => c.length), [13, 1, 0]);
  const failed = new Logger(64, { writeBytes() { throw new Error("offline"); } });
  failed.logEvent(3, 0x0309, 5);
  failed.logEvent(1, 0x030a);
  assert.equal(failed.flush(), 1);
  assert.equal(failed.dropped, 2);
  assert.equal(failed.size, 0);
  const file = new FilePrintkSink(os.tmpdir());
  assert.equal(file.writeEvent(2, 0x0101, 7, 8), 0);
  assert.equal(file.writeBase64(Uint8Array.of(1)), 0);
});

test("TEST-LOG-18: Base64 obeys every chunk and tail boundary including refusal and short writes", () => {
  const backing = Uint8Array.from({ length: 258 }, (_, i) => i - 1);
  for (const size of [16, 20, 24]) {
    const sink = new TestOutput(size);
    for (let n = 0; n <= 256; n++) {
      const data = backing.subarray(1, n + 1);
      const expected = Buffer.from(data).toString("base64") + "\n";
      sink.chunks.length = 0;
      assert.equal(sink.writeBase64(data), expected.length);
      assert.equal(Buffer.concat(sink.chunks).toString("ascii"), expected);
      assert.ok(sink.chunks.every(c => c.byteLength <= size));
      assert.deepEqual(sink.chunks.at(-1), Uint8Array.of(10));
      if (size === 20 && n === 16) assert.deepEqual(sink.chunks.map(c => c.length), [20, 4, 1]);
    }
    assert.equal(sink.buffers.size, 1);
  }
  const payload = backing.subarray(1, 17);
  const full = Buffer.from(payload).toString("base64") + "\n";
  for (let limit = 0; limit < full.length; limit++) {
    const sink = new TestOutput();
    sink.limit = limit;
    assert.equal(sink.writeBase64(payload), limit);
    assert.equal(Buffer.concat(sink.chunks).toString("ascii"), full.slice(0, limit));
    assert.equal(sink.chunks.length, limit < 20 ? 1 : limit < 24 ? 2 : 3);
  }
});
