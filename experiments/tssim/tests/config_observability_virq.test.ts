import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";
import { loadSystemConfig, parseSystemConfig } from "../src/tier1_core/config.ts";
import {
  EVENT_EXPORT_BUFFER_TOO_SMALL,
  EVENT_EXPORT_NOT_AT_SAFE_POINT,
  EVENT_EXPORT_OK,
  EVENT_EXPORT_UNSUPPORTED_VERSION,
  EVENT_KIND_FUNCTION_ENTER,
  EVENT_KIND_FUNCTION_EXIT,
  EVENT_KIND_TRAP,
  RuntimeEventRing,
} from "../src/tier2_runtime/observability.ts";
import { VIRQ_DEVICE_BASE, VIRQ_FAULT, VirqController } from "../src/tier2_runtime/virq.ts";
import { VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import {
  aggregateProfileRecords,
  GuestProfiler,
  PROF_LOG_FUNCTION_ENTER,
  PROF_LOG_FUNCTION_EXIT,
  type ProfileLogRecord,
} from "../src/tier3_plugins/profiler.ts";

test("External config files switch hypervisor profile and enforce invariants", () => {
  const def = loadSystemConfig();
  assert.equal(def.profileName, "embedded-default");
  assert.equal(def.maxLinearMemoryPages, 1);

  const specPath = path.resolve(import.meta.dirname, "../config/core_spec.json");
  const spec = loadSystemConfig(specPath);
  assert.equal(spec.profileName, "core-spec-host");
  assert.equal(spec.maxLinearMemoryPages, 1024);

  const sysFromFile = createSystem({ configPath: specPath });
  assert.equal(sysFromFile.config.maxLinearMemoryPages, 1024);
  assert.equal(sysFromFile.eventRing, null); // disabled in profile -> omitted
  assert.equal(sysFromFile.profiler, null);

  // Mutual exclusion: enableJit && enableDebugger rejected ({DebuggerInterpreterComposition})
  const bad = structuredClone(def) as unknown as Record<string, unknown>;
  (bad["features"] as Record<string, unknown>)["enableJit"] = true;
  (bad["features"] as Record<string, unknown>)["enableDebugger"] = true;
  assert.throws(() => parseSystemConfig(bad));

  // Power-of-2 TLB and cache budget invariants enforced
  const badTlb = structuredClone(def) as unknown as Record<string, unknown>;
  badTlb["vmmioTlbEntries"] = 30;
  assert.throws(() => parseSystemConfig(badTlb));

  // Feature-flag driven plugin activation via config
  const obsSys = createSystem({
    config: {
      features: { enableJit: false, enableDebugger: false, enableObservability: true, enableProfiler: false },
    },
  });
  assert.ok(obsSys.eventRing !== null);
  assert.equal(obsSys.jit, null);
  assert.equal(obsSys.debugger, null);
});

test("RuntimeEventRing writes 32-byte LE records, overwrites oldest, and exports FBEO batch", () => {
  let safe = true;
  const ring = new RuntimeEventRing(2, 144_000_000, 1, () => safe);
  ring.record({ kind: EVENT_KIND_FUNCTION_ENTER, functionId: 1, correlationId: 10, timestampTicks: 100n });
  ring.record({ kind: EVENT_KIND_FUNCTION_EXIT, functionId: 1, correlationId: 10, timestampTicks: 150n });
  ring.record({ kind: EVENT_KIND_TRAP, guestPc: 0x20, timestampTicks: 200n });
  assert.equal(ring.pendingCount, 2);
  assert.equal(ring.droppedCount, 1);

  assert.equal(ring.exportBatch(2, new Uint8Array(128)).status, EVENT_EXPORT_UNSUPPORTED_VERSION);
  safe = false;
  assert.equal(ring.exportBatch(1, new Uint8Array(128)).status, EVENT_EXPORT_NOT_AT_SAFE_POINT);
  safe = true;

  const tooSmall = ring.exportBatch(1, new Uint8Array(64));
  assert.equal(tooSmall.status, EVENT_EXPORT_BUFFER_TOO_SMALL);
  assert.equal(tooSmall.requiredSize, 96);
  assert.equal(ring.pendingCount, 2); // unchanged on BUFFER_TOO_SMALL

  const out = new Uint8Array(96);
  const res = ring.exportBatch(1, out);
  assert.equal(res.status, EVENT_EXPORT_OK);
  assert.equal(ring.pendingCount, 0);
  assert.equal(new TextDecoder().decode(out.subarray(0, 4)), "FBEO");
  const dv = new DataView(out.buffer);
  assert.equal(dv.getUint16(8, true), 32);
  assert.equal(dv.getUint16(10, true), 32);
  assert.equal(dv.getUint32(16, true), 2);
  assert.equal(dv.getUint32(20, true), 1);
  assert.equal(dv.getUint32(24, true), 144_000_000);
  assert.equal(dv.getUint16(32, true), EVENT_KIND_FUNCTION_EXIT);
  assert.equal(dv.getUint16(64, true), EVENT_KIND_TRAP);
});

test("GuestProfiler implements RuntimeEventSink directly (0x0501/0x0502) and host aggregator handles wraparound & unmatched exits", () => {
  const logged: ProfileLogRecord[] = [];
  const profiler = new GuestProfiler({
    logEvent: (_level, dictId, arg0, arg1, arg2) => {
      logged.push({ eventId: dictId, functionId: arg0, callId: arg1, tick32: arg2 });
    },
  });
  for (const ev of [
    { kind: EVENT_KIND_FUNCTION_ENTER, functionId: 1, correlationId: 1, timestampTicks: 0xffff_fff0n },
    { kind: EVENT_KIND_FUNCTION_ENTER, functionId: 2, correlationId: 2, timestampTicks: 0xffff_fff8n },
    { kind: EVENT_KIND_TRAP, guestPc: 4, timestampTicks: 0xffff_ffffn }, // ignored
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 2, correlationId: 2, timestampTicks: 0x0000_0008n },
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 9, correlationId: 9, timestampTicks: 0x0000_000an }, // unmatched
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 1, correlationId: 1, timestampTicks: 0x0000_0010n },
  ]) {
    profiler.record(ev);
  }
  assert.equal(logged.length, 5);
  assert.equal(logged[0]!.eventId, PROF_LOG_FUNCTION_ENTER);
  assert.equal(logged[4]!.eventId, PROF_LOG_FUNCTION_EXIT);

  const report = aggregateProfileRecords(logged);
  assert.equal(report.unmatchedExits, 1);
  assert.equal(report.mayContainDroppedRecords, true);
  assert.deepEqual(report.functions.find(1), { calls: 1, inclusiveTicks: 32, selfTicks: 16 });
  assert.deepEqual(report.functions.find(2), { calls: 1, inclusiveTicks: 16, selfTicks: 16 });
  assert.equal(report.edgeCounts.find((1 << 16) | 2), 1);
});

test("Single EventSink slot supports profiler-only (no 32B ring) and static fan-out when both enabled", () => {
  const mod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "inc",
        body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes,
      },
    ],
  });

  const profOnlyLogs: ProfileLogRecord[] = [];
  const profOnly = createSystem({
    mode: "interpreter",
    logger: {
      logEvent: (_lvl, id, a0, a1, a2) => profOnlyLogs.push({ eventId: id, functionId: a0, callId: a1, tick32: a2 }),
    },
    config: {
      features: { enableJit: false, enableDebugger: false, enableObservability: false, enableProfiler: true },
    },
  });
  assert.equal(profOnly.eventRing, null);
  assert.ok(profOnly.profiler !== null);
  assert.ok(profOnly.vsoc.load(mod).ok);
  assert.deepEqual(profOnly.vsoc.callExport("inc", [41]), { kind: "returned", values: [42] });
  assert.deepEqual(
    profOnlyLogs.map((r) => [r.eventId, r.functionId, r.callId]),
    [
      [PROF_LOG_FUNCTION_ENTER, 0, 1],
      [PROF_LOG_FUNCTION_EXIT, 0, 1],
    ],
  );

  const bothLogs: ProfileLogRecord[] = [];
  const both = createSystem({
    mode: "interpreter",
    logger: {
      logEvent: (_lvl, id, a0, a1, a2) => bothLogs.push({ eventId: id, functionId: a0, callId: a1, tick32: a2 }),
    },
    config: {
      features: { enableJit: false, enableDebugger: false, enableObservability: true, enableProfiler: true },
    },
  });
  assert.ok(both.eventRing !== null);
  assert.ok(both.profiler !== null);
  assert.ok(both.vsoc.load(mod).ok);
  assert.deepEqual(both.vsoc.callExport("inc", [1]), { kind: "returned", values: [2] });
  assert.equal(bothLogs.length, 2);
  assert.equal(both.eventRing.pendingCount, 3); // module_loaded + enter + exit
});

test("VirqController dispatches hierarchical vectors and VmmioSpace checks all-width Stage 3 + vDMA", () => {
  const virq = new VirqController(13);
  assert.equal(virq.register(VIRQ_DEVICE_BASE, 5), true);
  assert.equal(virq.register(VIRQ_DEVICE_BASE + 2, 7), true);
  assert.equal(virq.register(VIRQ_FAULT, 9), true);
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_DEVICE_BASE + 2, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }),
    7,
  );
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_DEVICE_BASE + 5, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }),
    5,
  );
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_FAULT, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }),
    9,
  );

  const mem = new VmmioSpace(1, 1, 64, 32, 8, 32);
  const backing = new Uint8Array(64);
  const addr = mem.allocAndMapShm(1, 1, backing, () => 3, { read: true, write: true });
  assert.equal(addr, 0xe000_0000);
  assert.deepEqual(mem.storeU8(addr!, 0xab, 3), { ok: true, value: undefined });
  assert.deepEqual(mem.loadU8(addr!, 3), { ok: true, value: 0xab });
  assert.deepEqual(mem.storeU64(addr! + 8, 0x0102_0304_0506_0708n, 3), { ok: true, value: undefined });
  assert.deepEqual(mem.loadU64(addr! + 8, 3), { ok: true, value: 0x0102_0304_0506_0708n });
  assert.deepEqual(mem.loadU8(addr!, 9), { ok: false, error: "owner_mismatch" });

  let vdmaCalled = false;
  const copyRes = mem.copyMemory(
    addr!,
    0,
    16,
    {
      transfer: (dst, src, n) => {
        vdmaCalled = dst === addr && src === 0 && n === 16;
        return { ok: true, value: undefined };
      },
    },
    3,
  );
  assert.deepEqual(copyRes, { ok: true, value: undefined });
  assert.equal(vdmaCalled, true);
  mem.unmapAndFreeShm(0, 1, 1);
  assert.deepEqual(mem.loadU8(addr!, 3), { ok: false, error: "unregistered_page" });
});

test("An explicit JIT mode survives a complete Core Spec config", () => {
  const config = loadSystemConfig(path.resolve(import.meta.dirname, "../config/core_spec.json"));
  const sys = createSystem({ mode: "jit", config });
  assert.ok(sys.jit);
  assert.equal(sys.config.maxLinearMemoryPages, config.maxLinearMemoryPages);
});

test("A trap closes every active profiler call in reverse order", () => {
  const events: number[][] = [];
  const sys = createSystem({
    config: { features: { enableJit: false, enableDebugger: false, enableObservability: false, enableProfiler: true } },
    logger: { logEvent: (_level, id, fn, corr) => events.push([id, fn, corr]) },
  });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [
      { typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().call(1).bytes },
      { typeIndex: 0, locals: [], body: [OP.UNREACHABLE] },
    ],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.callExport("f").kind, "trap");
  assert.deepEqual(events, [
    [PROF_LOG_FUNCTION_ENTER, 0, 1], [PROF_LOG_FUNCTION_ENTER, 1, 2],
    [PROF_LOG_FUNCTION_EXIT, 1, 2], [PROF_LOG_FUNCTION_EXIT, 0, 1],
  ]);
});

test("vDMA checks both endpoints even at zero length and validates every SHM page before dispatch", () => {
  const mem = new VmmioSpace(1, 1, 64, 32, 8);
  const shm = 0xe0000000;
  let transfers = 0;
  const dma = { transfer: () => { transfers += 1; return { ok: true as const, value: undefined }; } };
  mem.registerMmio(0xc0000000, 32, {
    readU32: () => assert.fail("unexpected MMIO read"), writeU32: () => assert.fail("unexpected MMIO write"),
  });
  mem.mapShared(shm, 1, new Uint8Array(4096), () => 1);
  mem.mapShared(shm + 4096, 2, new Uint8Array(4096), () => 2);
  for (const [end, len] of [[shm + 8192, 0], [0xc0000000, 1], [65537, 0], [shm, 5000]] as const) {
    assert.equal(mem.copyMemory(end, 0, len, dma, 1).ok, false);
    assert.equal(mem.copyMemory(0, end, len, dma, 1).ok, false);
  }
  assert.ok(mem.copyMemory(shm, 65536, 0, dma, 1).ok);
  assert.equal(transfers, 0);
  mem.mapShared(shm + 4096, 2, new Uint8Array(4096), () => 1);
  assert.ok(mem.copyMemory(shm, 0, 5000, dma, 1).ok);
  assert.equal(transfers, 1);
});
