import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { ReadOnlyFlatMapView } from "../src/tier1_core/containers.ts";
import {
  decodeLogRecord,
  LOG_FORMAT_DICT,
  LOG_LEVEL_ERROR,
  LOG_LEVEL_WARN,
  Logger,
  validatePrintfFormat,
} from "../src/tier2_runtime/logging.ts";
import { OP } from "../src/tier2_runtime/wasm/opcodes.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BufferedPrintkSink, FilePrintkSink } from "../src/tier3_platform/printk_console.ts";
import { emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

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
  for (const bad of ["%s", "%p", "%c", "%*d", "%ld", "%", "%.d", "%d %d %d %d %d"]) {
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
