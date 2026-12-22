import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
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
  const ring = new RuntimeEventRing(2, 144_000_000, 1);
  ring.record({ kind: EVENT_KIND_FUNCTION_ENTER, functionId: 1, correlationId: 10, timestampTicks: 100n });
  ring.record({ kind: EVENT_KIND_FUNCTION_EXIT, functionId: 1, correlationId: 10, timestampTicks: 150n });
  ring.record({ kind: EVENT_KIND_TRAP, guestPc: 0x20, timestampTicks: 200n });
  assert.equal(ring.pendingCount, 2);
  assert.equal(ring.droppedCount, 1);

  assert.equal(ring.exportBatch(2, new Uint8Array(128)).status, EVENT_EXPORT_UNSUPPORTED_VERSION);
  ring.atSafePoint = false;
  assert.equal(ring.exportBatch(1, new Uint8Array(128)).status, EVENT_EXPORT_NOT_AT_SAFE_POINT);
  ring.atSafePoint = true;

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

test("GuestProfiler emits 0x0501/0x0502 logs and host aggregator handles wraparound & unmatched exits", () => {
  const logged: ProfileLogRecord[] = [];
  const profiler = new GuestProfiler({
    logEvent: (_level, dictId, arg0, arg1, arg2) => {
      logged.push({ eventId: dictId, functionId: arg0, callId: arg1, tick32: arg2 });
    },
  });
  profiler.onRuntimeBatch([
    { kind: EVENT_KIND_FUNCTION_ENTER, functionId: 1, correlationId: 1, timestampTicks: 0xffff_fff0n },
    { kind: EVENT_KIND_FUNCTION_ENTER, functionId: 2, correlationId: 2, timestampTicks: 0xffff_fff8n },
    { kind: EVENT_KIND_TRAP, guestPc: 4, timestampTicks: 0xffff_ffffn }, // ignored
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 2, correlationId: 2, timestampTicks: 0x0000_0008n },
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 9, correlationId: 9, timestampTicks: 0x0000_000an }, // unmatched
    { kind: EVENT_KIND_FUNCTION_EXIT, functionId: 1, correlationId: 1, timestampTicks: 0x0000_0010n },
  ]);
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
