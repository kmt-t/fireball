import { sharedSource } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createSystem, validatePlatformBindings } from "../src/composition/create_system.ts";
import { TRAP_HOST, TRAP_LOCAL_STACK_CAPACITY, TRAP_UNREACHABLE } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule, encodeSection, encodeString } from "../src/tier3_plugins/jit/wasm32_emitter.ts";
import { DEFAULT_SYSTEM_CONFIG, loadSystemConfig, parseSystemConfig, planVmmio, validateSystemConfig } from "../src/tier1_core/config.ts";
import {
  EVENT_EXPORT_BUFFER_TOO_SMALL,
  EVENT_EXPORT_INVALID_HANDLE,
  EVENT_EXPORT_NOT_AT_SAFE_POINT,
  EVENT_EXPORT_OK,
  EVENT_EXPORT_UNSUPPORTED_VERSION,
  createTimedEventSink,
  EVENT_FLAG_JIT,
  EVENT_FLAG_ESTIMATED,
  EVENT_FLAG_TICK_VALID,
  EVENT_HEADER_BYTES,
  EVENT_KIND_FUNCTION_ENTER,
  EVENT_KIND_FUNCTION_EXIT,
  EVENT_KIND_HOST_CALL_ENTER,
  EVENT_KIND_HOST_CALL_EXIT,
  EVENT_KIND_JIT_EXIT,
  EVENT_KIND_MODULE_LOADED,
  EVENT_KIND_TRAP,
  EVENT_KIND_YIELD,
  EVENT_RECORD_BYTES,
  RuntimeEventRing,
} from "../src/tier2_runtime/observability.ts";
import { ERRNO_ACCES, ERRNO_INVAL, ERRNO_SUCCESS, IPC_RECV, IPC_REPLY, IPC_SEND, SYS_YIELD } from "../src/tier2_runtime/syscall.ts";
import {
  VIRQ_DEVICE_BASE,
  VIRQ_FAULT,
  VIRQ_NODE_DEV_BASE,
  VIRQ_NODE_DEVICE,
  VIRQ_NODE_ROOT,
  VIRQ_RET_HANDLED,
  VIRQ_RET_PASS_THROUGH,
  VIRQ_RET_REJECT,
  VIRQ_UNREGISTERED,
  VirqController,
} from "../src/tier2_runtime/virq.ts";
import { LinearMemory, VMMIO_IPCR_BASE, VMMIO_VIRQ_BASE, VmmioMappings, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import {
  aggregateProfileRecords,
  decodeProfileFunction,
  GuestProfiler,
  PROF_LOG_FUNCTION_ENTER,
  PROF_LOG_FUNCTION_EXIT,
  type ProfileLogRecord,
} from "../src/tier3_plugins/profiler.ts";

test("TEST-CFG-18: JSON and direct configuration enforce interpreter widths before allocation", () => {
  // Use the host profile to isolate representation limits from the embedded RAM budget.
  const base = loadSystemConfig(path.resolve(import.meta.dirname, "../config/core_spec.json"));
  for (const check of [parseSystemConfig, validateSystemConfig]) {
    for (const threshold of [1, 0xffff_ffff]) {
      const cfg = check({ ...base, loopBackedgeYieldThreshold: threshold,
        localStackWords: 1, operandStackWords: 2 * base.maxValueStack });
      assert.equal(cfg.loopBackedgeYieldThreshold, threshold);
    }
    for (const [maxLocals, maxFunctionArguments] of [[0, 0], [8128, 64], [0, 8192], [8192, 0]] as const) {
      check({ ...base, maxLocals, maxFunctionArguments });
    }
    for (const [maxLocals, maxFunctionArguments] of [[8129, 64], [8128, 65], [-1, 1], [1, -1], [0.5, 1], [1, 0.5]] as const) {
      assert.throws(() => check({ ...base, maxLocals, maxFunctionArguments }), /maxLocals|maxFunctionArguments/);
    }
    for (const maxTypes of [1, 256, 257, 65535]) check({ ...base, maxTypes });
    for (const maxTypes of [0, -1, 1.5, 65536]) {
      assert.throws(() => check({ ...base, maxTypes }), /maxTypes|FB_CONF_MAX_TYPES/);
    }
    for (const maxGlobals of [0, 65535]) check({ ...base, maxGlobals });
    for (const maxGlobals of [-1, 0.5, 65536]) {
      assert.throws(() => check({ ...base, maxGlobals }), /maxGlobals/);
    }
    const largest = check({ ...base, localStackWords: 0x3fff_ffff, operandStackWords: 0x3fff_ffff });
    assert.equal(largest.localStackWords * 4, 0xffff_fffc);
    assert.equal(largest.operandStackWords * 4, 0xffff_fffc);
    for (const [key, overflow] of [
      ["loopBackedgeYieldThreshold", 2 ** 32],
      ["operandStackWords", 2 ** 30],
      ["localStackWords", 2 ** 30],
    ] as const) {
      for (const value of [-1, 0, 8192.5, overflow]) {
        assert.throws(() => check({ ...base, [key]: value }), new RegExp(key));
      }
    }
    for (const maxValueStack of [0, 1.5]) {
      assert.throws(() => check({ ...base, maxValueStack }), /maxValueStack/);
    }
    assert.throws(() => check({ ...base, operandStackWords: 2 * base.maxValueStack - 1 }), /OPSTACK_SIZE/);
  }
  for (const loopBackedgeYieldThreshold of [0, 2 ** 32]) {
    assert.throws(() => createSystem({ config: { loopBackedgeYieldThreshold } }), /loopBackedgeYieldThreshold/);
  }
});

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

  // Reject even a power-of-two override.
  const badTlb = structuredClone(def) as unknown as Record<string, unknown>;
  badTlb["vmmioTlbEntries"] = 8;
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
  ring.record({ kind: EVENT_KIND_FUNCTION_ENTER, moduleId: 0, functionId: 1, correlationId: 10, timestampTicks: 100n });
  ring.record({ kind: EVENT_KIND_FUNCTION_EXIT, moduleId: 0, functionId: 1, correlationId: 10, timestampTicks: 150n });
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

test("TEST-OBS-04: export a complete little-endian batch into a borrowed slice", () => {
  const ring = new RuntimeEventRing(1, 0x01020304, 0x05060708);
  ring.record({ kind: EVENT_KIND_FUNCTION_EXIT, flags: EVENT_FLAG_JIT, moduleId: 1, functionId: 2,
    guestPc: 0x03040506, correlationId: 0x0708090a, value: 0x0b0c0d0e, timestampTicks: 0x1011121314151617n });
  const buffer = new Uint8Array(66).fill(0xa5);
  assert.deepEqual(ring.exportBatch(1, buffer.subarray(1, 65)), { status: EVENT_EXPORT_OK, requiredSize: 64 });
  ring.record({ kind: EVENT_KIND_TRAP });
  assert.deepEqual(buffer, Uint8Array.of(
    0xa5,
    0x46, 0x42, 0x45, 0x4f, 1, 0, 0, 0, 32, 0, 32, 0, 1, 0, 1, 0,
    1, 0, 0, 0, 0, 0, 0, 0, 4, 3, 2, 1, 8, 7, 6, 5,
    3, 0, 5, 0, 1, 0, 0, 0, 2, 0, 0, 0, 6, 5, 4, 3,
    10, 9, 8, 7, 14, 13, 12, 11, 0x17, 0x16, 0x15, 0x14, 0x13, 0x12, 0x11, 0x10,
    0xa5,
  ));
});

test("GuestProfiler implements RuntimeEventSink directly (0x0501/0x0502) and host aggregator handles wraparound & unmatched exits", () => {
  const logged: ProfileLogRecord[] = [];
  const profiler = new GuestProfiler({
    logEvent: (_level, dictId, arg0, arg1, arg2) => {
      logged.push({ eventId: dictId, functionId: arg0, callId: arg1, tick32: arg2 });
    },
  });
  for (const ev of [
    { kind: EVENT_KIND_FUNCTION_ENTER, moduleId: 0, functionId: 1, correlationId: 1, timestampTicks: 0xffff_fff0n },
    { kind: EVENT_KIND_FUNCTION_ENTER, moduleId: 0, functionId: 2, correlationId: 2, timestampTicks: 0xffff_fff8n },
    { kind: EVENT_KIND_TRAP, guestPc: 4, timestampTicks: 0xffff_ffffn }, // ignored
    { kind: EVENT_KIND_FUNCTION_EXIT, moduleId: 0, functionId: 2, correlationId: 2, timestampTicks: 0x0000_0008n },
    { kind: EVENT_KIND_FUNCTION_EXIT, moduleId: 0, functionId: 1, correlationId: 1, timestampTicks: 0x0000_0010n },
    { kind: EVENT_KIND_FUNCTION_EXIT, moduleId: 0, functionId: 9, correlationId: 9, timestampTicks: 0x0000_0011n }, // unmatched
  ]) {
    profiler.record(ev);
  }
  assert.equal(logged.length, 5);
  assert.equal(logged[0]!.eventId, PROF_LOG_FUNCTION_ENTER);
  assert.equal(logged[4]!.eventId, PROF_LOG_FUNCTION_EXIT);

  const report = aggregateProfileRecords(logged);
  assert.equal(report.unmatchedExits, 1);
  assert.equal(report.mayContainDroppedRecords, true);
  assert.deepEqual(report.functions.view().find(1), { calls: 1, inclusiveTicks: 32n, selfTicks: 16n });
  assert.deepEqual(report.functions.view().find(2), { calls: 1, inclusiveTicks: 16n, selfTicks: 16n });
  assert.equal(report.edgeCounts.view().find((1 << 16) | 2), 1);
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

test("TEST-CFG-11: reject unbound HAL devices and conflicting source assignments before publication", () => {
  const sys = createSystem();
  const devices = sys.hal.getDeviceRegistry().filter(d => d.implemented);
  const [first, second] = devices;
  assert.ok(first && second);
  const check = (rows: typeof devices) => validatePlatformBindings(rows, sys.hal, 8);
  check(devices);
  const stdin = sys.hal.getInterface("fireball://hal/stdin/0");
  assert.deepEqual(stdin, { ok: true, value: 2 });
  assert.deepEqual(sys.vsoc.virq.nodeChainForEvent({
    vectorId: 257, sourceId: 1, causeCode: 3, payload0: 4, payload1: 5,
  }), [0, 1, 6]);
  assert.throws(() => check([first, { ...second, uri: "missing" }]), /Unbound/);
  assert.throws(() => validatePlatformBindings(devices, {
    getInterface: uri => uri === second.uri ? { ok: false, error: "ignore" } : sys.hal.getInterface(uri),
  }, 8), /Unbound/);
  assert.throws(() => check([first, { ...second, handle: first.handle }]), /Duplicate IRQ/);
  assert.throws(() => check([{ ...first, handle: 9 }]), /Invalid IRQ/);
  assert.throws(() => check([{ ...first, handle: second.handle }]), /Unbound/);
  sys.destroy();
});

test("TEST-VMMIO-40: fixed source rows agree with the exact eligible node chains", () => {
  const ctl = new VirqController(13);
  for (let i = 0; i < 11; i++) {
    const vectorId = i < 3 ? (i + 1) * 4096 : 256 + i - 3;
    const sourceId = i < 3 ? 0 : i - 3;
    assert.deepEqual([0, 4, 8, 12].map(off => ctl.readRegister(16 * i + off)),
      [vectorId, i < 3 ? 2 + i : 1, sourceId, 1]);
    for (let source = 0; source <= 8; source++) {
      const event = { vectorId, sourceId: source, causeCode: 9, payload0: 3, payload1: 4 };
      const nodes = i < 3 ? [0, 2 + i] : [0, 1, 5 + sourceId];
      assert.deepEqual(ctl.nodeChainForEvent(event), source === sourceId ? nodes : []);
    }
  }
  assert.equal(ctl.readRegister(11 * 16), 0);
  for (const [vectorId, sourceId] of [[264, 8], [257, 0], [256.5, 0.5], [2 ** 32 + 256, 0]] as const) {
    assert.deepEqual(ctl.nodeChainForEvent({ vectorId, sourceId, causeCode: 0, payload0: 0, payload1: 0 }), []);
  }
});

test("VirqController dispatches hierarchical vectors and VmmioSpace checks all-width Stage 3 + vDMA", () => {
  const virq = new VirqController(13);
  assert.equal(virq.register(VIRQ_DEVICE_BASE, 5), true);
  assert.equal(virq.register(VIRQ_DEVICE_BASE + 2, 7), true);
  assert.equal(virq.register(VIRQ_FAULT, 9), true);
  assert.equal(virq.resolveHandler({ vectorId: 258, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }), null);
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_DEVICE_BASE + 2, sourceId: 2, causeCode: 0, payload0: 0, payload1: 0 }),
    7,
  );
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_DEVICE_BASE + 5, sourceId: 5, causeCode: 0, payload0: 0, payload1: 0 }),
    5,
  );
  assert.equal(
    virq.resolveHandler({ vectorId: VIRQ_FAULT, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }),
    9,
  );

  const mem = new VmmioSpace(1, 1, 64, 8, 32);
  const backing = new Uint8Array(64);
  const addr = mem.allocAndMapShm(1, sharedSource(backing, () => 3), { read: true, write: true });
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
  mem.unmapShared(1);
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
  const mem = new VmmioSpace(1, 1, 64, 8);
  const shm = 0xe0000000;
  let transfers = 0;
  const dma = { transfer: () => { transfers += 1; return { ok: true as const, value: undefined }; } };
  mem.mapShared(shm, 1, sharedSource(new Uint8Array(4096), () => 1));
  mem.mapShared(shm + 4096, 2, sharedSource(new Uint8Array(4096), () => 2));
  for (const [end, len] of [[shm + 8192, 0], [VMMIO_IPCR_BASE, 1], [65537, 0], [shm, 5000]] as const) {
    assert.equal(mem.copyMemory(end, 0, len, dma, 1).ok, false);
    assert.equal(mem.copyMemory(0, end, len, dma, 1).ok, false);
  }
  assert.ok(mem.copyMemory(shm, 65536, 0, dma, 1).ok);
  assert.equal(transfers, 0);
  mem.mapShared(shm + 4096, 2, sharedSource(new Uint8Array(4096), () => 1));
  assert.equal(mem.copyMemory(shm, 0, 5000, dma, 1).ok, false);
  assert.equal(transfers, 0);
});

test("validateSystemConfig rejects embedded-default memory budget overflow", () => {
  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, shmPoolBytes: 16 * 1024 * 1024 }));
});

test("VirqController validates registrations, commits at COOS boundaries, dispatches hierarchy, and protects read-only pages", () => {
  const sys = createSystem();
  const virqMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0).i32Const(VIRQ_RET_PASS_THROUGH).bytes },
      { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(10).op(OP.I32_ADD).globalSet(0).i32Const(VIRQ_RET_PASS_THROUGH).bytes },
      { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(100).op(OP.I32_ADD).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes },
      { typeIndex: 1, locals: [], body: new CodeBuilder().localGet(0).bytes },
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(VIRQ_RET_REJECT).bytes },
    ],
  });
  assert.ok(sys.vsoc.load(virqMod, 1).ok);
  const mem = sys.vsoc.currentMemory!;

  const reg = (node: number, fn: number) => sys.hostCalls.invoke("fireball", "virq_register", [node, fn], mem, 1, sys.vsoc.currentExecContext!);
  assert.deepEqual(reg(999, 0), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
  assert.deepEqual(reg(VIRQ_NODE_ROOT, 99), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
  assert.deepEqual(reg(VIRQ_NODE_ROOT, 3), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
  assert.deepEqual(reg(VIRQ_NODE_ROOT, 0), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
  assert.deepEqual(reg(VIRQ_NODE_DEVICE, 1), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
  assert.deepEqual(reg(VIRQ_NODE_DEV_BASE, 2), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });

  assert.deepEqual(reg(VIRQ_NODE_DEV_BASE + 7, 2), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x13c, 1), { ok: true, value: VIRQ_UNREGISTERED });
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x100, 1), { ok: true, value: VIRQ_UNREGISTERED });
  assert.equal(mem.storeU32(VMMIO_VIRQ_BASE + 0x100, 0, 1).ok, false);
  assert.equal(mem.storeU32(VMMIO_IPCR_BASE, 0, 1).ok, false);
  assert.equal(mem.loadU32(VMMIO_IPCR_BASE, 1).ok, true);

  // TEST-VSOC-53: even the root must not see a mismatched pair.
  assert.ok(sys.hal.raiseInterrupt({ vectorId: 256, sourceId: 1, causeCode: 1, payload0: 2, payload1: 3 }));
  assert.equal(sys.vsoc.deliverFromCoos(sys.coos), 0);
  assert.equal(sys.vsoc.currentExecContext!.globals[0], 0);
  assert.equal(sys.vsoc.interruptDrops, 1);
  assert.equal(sys.coos.interruptDrops, 0);
  assert.ok(sys.hal.raiseInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 }));
  assert.equal(sys.vsoc.deliverFromCoos(sys.coos), 3);
  assert.equal(sys.vsoc.interruptDrops, 1);
  for (const [off, value] of [[0, 0x1000], [0xa0, VIRQ_DEVICE_BASE + 7], [0x114, 0], [0xffc, 0]] as const) {
    assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + off, 1), { ok: true, value });
  }
  assert.deepEqual(mem.loadU8(VMMIO_VIRQ_BASE + 1, 1), { ok: true, value: 16 });
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x13c, 1), { ok: true, value: 2 });
  // Neither static page consumes a Stage 3 entry.
  const other = createSystem();
  assert.ok(other.vsoc.load(virqMod, 1).ok);
  const peer = other.vsoc.currentMemory!;
  assert.ok(peer.loadU32(0xf000_0000, 1).ok);
  assert.deepEqual(peer.loadU32(VMMIO_IPCR_BASE + 12, 1), { ok: true, value: 8 });
  assert.deepEqual(peer.loadU32(VMMIO_VIRQ_BASE + 0x100, 1), { ok: true, value: VIRQ_UNREGISTERED });
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x100, 1), { ok: true, value: 0 });
  other.destroy();
  assert.equal(sys.vsoc.currentExecContext!.globals[0], 111);

  assert.deepEqual(reg(VIRQ_NODE_ROOT, 4), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
  sys.coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 2, payload0: 0, payload1: 0 });
  assert.equal(sys.vsoc.deliverFromCoos(sys.coos), 1);
  assert.equal(sys.vsoc.currentExecContext!.globals[0], 111);

  assert.deepEqual(sys.hostCalls.invoke("fireball", "virq_unregister", [VIRQ_NODE_ROOT], mem, 1, sys.vsoc.currentExecContext!), {
    ok: true, value: { kind: "ok", value: ERRNO_SUCCESS },
  });
  sys.vsoc.deliverFromCoos(sys.coos);
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x100, 1), { ok: true, value: VIRQ_UNREGISTERED });

  assert.ok(mem.storeU32(0xf000_0000, 0x4433_2211, undefined).ok);
  assert.deepEqual(mem.loadU32(0xf000_0000, undefined), { ok: true, value: 0x4433_2211 });
  // TEST-VSOC-03 / TEST-VMMIO-10
  const before = [mem.tlbHits, mem.tlbMisses];
  assert.ok(!("registerMmio" in mem));
  assert.deepEqual(mem.loadU8(VMMIO_IPCR_BASE, 1), { ok: true, value: 0x52 });
  assert.deepEqual(mem.loadU32(VMMIO_IPCR_BASE + 12, 1), { ok: true, value: 8 });
  assert.deepEqual(mem.loadU32(VMMIO_VIRQ_BASE + 0x100, 1), { ok: true, value: VIRQ_UNREGISTERED });
  assert.deepEqual(mem.storeU8(VMMIO_IPCR_BASE, 1, 1), { ok: false, error: "access_violation" });
  assert.deepEqual(mem.loadU32(VMMIO_IPCR_BASE + 4095, 1), { ok: false, error: "oob_access" });
  for (const addr of [0xc000_0000, 0xc000_2000, 0xc001_1000, 0xc001_3000]) {
    assert.deepEqual(mem.loadU32(addr, 1), { ok: false, error: "unregistered_page" });
  }
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], before);

  sys.destroy();
});

test("RuntimeEventRing records timestamps, estimated flags, invalid handle status, and profiler ticks", () => {
  let tick = 100n;
  const ring = new RuntimeEventRing(4, 1_000_000, 1);
  createTimedEventSink(ring, null, () => (tick += 5n)).record({ kind: EVENT_KIND_TRAP, flags: EVENT_FLAG_ESTIMATED, guestPc: 8, value: 1 });
  assert.equal(ring.exportBatchWithHandle(false, 1, new Uint8Array(64)).status, EVENT_EXPORT_INVALID_HANDLE);
  const out = new Uint8Array(64);
  assert.equal(ring.exportBatchWithHandle(true, 1, out).status, EVENT_EXPORT_OK);
  const dv = new DataView(out.buffer);
  assert.equal(dv.getUint16(32 + 2, true), EVENT_FLAG_ESTIMATED | EVENT_FLAG_TICK_VALID);
  assert.equal(dv.getBigUint64(32 + 24, true), 105n);

  const profCalls: number[][] = [];
  const profiler = new GuestProfiler({ logEvent: (_l, id, a0, a1, a2) => profCalls.push([id, a0, a1, a2]) });
  createTimedEventSink(null, profiler, () => 0x1_0000_0042n).record({ kind: EVENT_KIND_FUNCTION_ENTER, moduleId: 0, functionId: 2, correlationId: 9 });
  assert.deepEqual(profCalls, [[PROF_LOG_FUNCTION_ENTER, 2, 9, 0x42]]);
});

test("validateSystemConfig checks page alignment, record size, vIRQ counts, HAL slot capacity, heap pools, and maxGuestVms", () => {
  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, logMaxRecordSize: 16 }));
  assert.throws(() => validateSystemConfig({
    ...DEFAULT_SYSTEM_CONFIG, virqCategoryCount: 3, virqMaxNodes: DEFAULT_SYSTEM_CONFIG.virqMaxNodes - 1,
  }), /VIRQ_CATEGORY_COUNT/);
  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, virqMaxNodes: 99 }));
  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, virqMaxSources: 99 }));
  assert.throws(() => createSystem({ instanceId: 1 }));

  const sys = createSystem({
    config: {
      vsocPassthroughBase: 0,
      vmmioAllowedAddrs: [{ base: 0xc000_0000, size: 0x100 }],
      taskHeapSizes: [512],
      kernelHeapSize: 128,
      subsysHeapSize: 64,
      memoryPoolSize: 512 + 1024 + 256,
    },
  });
  const guest = sys.runGuest("vm", "main");
  assert.ok(guest.ok);
  sys.coos.runAsTask(guest.value, () => {
    assert.ok(sys.memory.releaseTaskHeap().ok);
    assert.equal(mustOkSize(sys.memory.acquireTaskHeap()), 512);
  });
  assert.ok(sys.coos.terminateTask(guest.value).ok);
  assert.ok(sys.memory.kernelAlloc(64).ok);
  assert.ok(sys.memory.subsysAlloc(32).ok);
  assert.ok(sys.memory.poolAlloc(128).ok);
  assert.equal(sys.memory.poolAlloc(256).ok, false);

  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, halBufferSize: 4097 }));
  assert.throws(() => validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, maxHalBuffers: 256 }));
  sys.destroy();
});

function mustOkSize(res: { readonly ok: true; readonly value: { readonly sizeBytes: number } } | { readonly ok: false }): number {
  assert.ok(res.ok);
  return res.value.sizeBytes;
}

test("createSystem passes clock to RuntimeEventRing/GuestProfiler and marks estimated flag", () => {
  const sys = createSystem({
    config: {
      features: { enableObservability: true, enableProfiler: true, enableJit: false, enableDebugger: false },
    },
  });
  const mod = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(7).bytes }],
  });
  assert.ok(sys.vsoc.load(mod, 1).ok);
  assert.deepEqual(sys.vsoc.callExport("f"), { kind: "returned", values: [7] });
  const batch = new Uint8Array(EVENT_HEADER_BYTES + sys.eventRing!.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(sys.eventRing!.exportBatch(1, batch).status, EVENT_EXPORT_OK);
  const dv = new DataView(batch.buffer);
  let sawEstimatedTick = false;
  for (let off = EVENT_HEADER_BYTES; off < batch.length; off += EVENT_RECORD_BYTES) {
    const flags = dv.getUint16(off + 2, true);
    const ticks = dv.getBigUint64(off + 24, true);
    if ((flags & EVENT_FLAG_ESTIMATED) !== 0 && ticks > 0n) sawEstimatedTick = true;
  }
  assert.equal(sawEstimatedTick, true);
  sys.coos.triggerIdle();
  assert.ok(sys.printk.decodedLines.some((l) => /PROFILE: enter function=0 call=1 tick=-?\d+/.test(l)));
  sys.destroy();

  const fixed = createSystem({
    clock: () => 123n,
    config: {
      features: { enableObservability: true, enableProfiler: true, enableJit: false, enableDebugger: false },
    },
  });
  assert.ok(fixed.vsoc.load(mod, 1).ok);
  assert.deepEqual(fixed.vsoc.callExport("f"), { kind: "returned", values: [7] });
  fixed.coos.triggerIdle();
  assert.ok(fixed.printk.decodedLines.some((l) => l.includes("PROFILE: enter function=0 call=1 tick=123")));
  fixed.destroy();
});

test("TEST-LOAD-30: function index 0xffff stays reserved even with profiling off", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, features: { ...DEFAULT_SYSTEM_CONFIG.features, enableProfiler: false } };
  validateSystemConfig({ ...cfg, maxFunctions: 65535 });
  for (const maxFunctions of [0, 1.5, 65536]) {
    assert.throws(() => validateSystemConfig({ ...cfg, maxFunctions }), /FB_CONF_MAX_FUNCTIONS/);
  }
});

test("Two VM slots charge two PTE and TLB arrays and two interpreter stacks against the embedded static budget", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [1536, 512], runtimeArenaBytes: 2696, features: { ...DEFAULT_SYSTEM_CONFIG.features, enableDebugger: true, enableProfiler: true } };
  validateSystemConfig(cfg);
  assert.throws(() => validateSystemConfig({ ...cfg, runtimeArenaBytes: 2697 }), /static bytes 21516/);
  // Each extra level needs a packed word and a correlation ID per VM.
  assert.throws(() => validateSystemConfig({ ...cfg, maxCallDepth: 33 }), /static bytes 21516/);
  // One more bitmap word consumes the last four bytes. SHM metadata is shared by both VMs.
  validateSystemConfig({ ...cfg, maxLoanIds: 96 });
  assert.throws(() => validateSystemConfig({ ...cfg, maxLoanIds: 97 }), /static bytes 21508/);
});

test("TEST-VSOC-75: vIRQ distinguishes entry refusal from a nested capacity trap", () => {
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(1).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes },
      { typeIndex: 1, locals: [], exportName: "run", body: new CodeBuilder().localGet(0).bytes },
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(9).globalSet(0).i32Const(42).call(1).bytes },
    ],
  });
  for (const localStackWords of [5, 6]) {
    const { vsoc, coos, hostCalls } = createSystem({ config: { localStackWords } });
    assert.ok(vsoc.load(mod, 1).ok);
    assert.deepEqual(hostCalls.invoke("fireball", "virq_register", [VIRQ_NODE_ROOT, 0], vsoc.currentMemory!, 1, vsoc.currentExecContext!),
      { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
    assert.equal(vsoc.prepareExport("run", [42]), null);
    coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
    assert.equal(vsoc.deliverFromCoos(coos), 1);
    assert.equal(vsoc.currentExecContext!.globals[0], localStackWords === 6 ? 1 : 0);
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
    if (localStackWords === 6) {
      const ctx = vsoc.currentExecContext!;
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 2, ctx.mod).ok);
      assert.equal(vsoc.prepareExport("run", [42]), null);
      coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 2, payload0: 0, payload1: 0 });
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(ctx.globals[0], 9);
      assert.equal(vsoc.executionTrap?.trapCode, TRAP_LOCAL_STACK_CAPACITY);
      assert.equal(vsoc.resume(), vsoc.executionTrap);
    }
  }
});

test("TEST-VSOC-75: resolving a vIRQ alias consumes no guest frame or argument scratch", () => {
  const types = [5, 1].map(n => ({ params: Array<typeof VALTYPE_I32>(n).fill(VALTYPE_I32), results: [VALTYPE_I32] as const }));
  const run = { typeIndex: 1, locals: [], exportName: "run", body: new CodeBuilder().localGet(0).bytes };
  const irq = { typeIndex: 0, locals: [], exportName: "irq",
    body: new CodeBuilder().i32Const(1).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes };
  const globals = [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }] as const;
  const imports = (module: string) => [{ module, name: "irq", kind: "func" as const, typeIndex: 0 }];
  for (const aliases of [0, 1, 2]) {
    // Isolate the short local stack, then exercise the exact fit with one
    // call slot and fewer than five operand words available.
    for (const config of [{ localStackWords: 5 }, { localStackWords: 6 },
      { localStackWords: 6, maxCallDepth: 1, maxValueStack: 2, operandStackWords: 4 }]) {
      const { localStackWords } = config;
      const sys = createSystem({ config });
      const { vsoc, coos } = sys;
      assert.ok(vsoc.load(emitWasmModule({ types, globals, functions: [irq, run] }), 1, { moduleName: "B" }).ok);
      const provider = vsoc.currentExecContext!;
      if (aliases === 2) {
        const relay = new Uint8Array([
          ...emitWasmModule({ types, imports: imports("B"), functions: [] }),
          ...encodeSection(7, [1, ...encodeString("irq"), 0, 0]),
        ]);
        assert.ok(vsoc.load(relay, 1, { moduleName: "relay" }).ok);
      }
      if (aliases) {
        const app = emitWasmModule({ types, imports: imports(aliases === 2 ? "relay" : "B"), functions: [run] });
        assert.ok(vsoc.load(app, 1).ok);
      }
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 0, vsoc.currentExecContext!.mod).ok);
      assert.equal(vsoc.prepareExport("run", [42]), null);
      coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(provider.globals[0], localStackWords === 6 ? 1 : 0);
      assert.equal(vsoc.interruptDrops, localStackWords === 6 ? 0 : 1);
      assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
      sys.destroy();
    }
  }
});

test("TEST-VSOC-75: a module called by a running vIRQ handler cannot refuse entry", () => {
  const sys = createSystem({ config: { localStackWords: 5 } });
  const { vsoc, coos } = sys;
  const types = [1, 5].map(n => ({ params: Array<typeof VALTYPE_I32>(n).fill(VALTYPE_I32), results: [VALTYPE_I32] as const }));
  const lib = emitWasmModule({ types, functions: [
    { typeIndex: 0, exportName: "f", locals: [], body: new CodeBuilder().localGet(0).bytes },
  ] });
  assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
  const app = emitWasmModule({
    types, imports: [{ module: "lib", name: "f", kind: "func", typeIndex: 0 }],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [{ typeIndex: 1, locals: [], body: new CodeBuilder().i32Const(9).globalSet(0).i32Const(42).call(0).bytes }],
  });
  assert.ok(vsoc.load(app, 1).ok);
  const ctx = vsoc.currentExecContext!;
  assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 1, ctx.mod).ok);
  coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
  assert.equal(vsoc.deliverFromCoos(coos), 1);
  assert.equal(ctx.globals[0], 9);
  assert.equal(vsoc.executionTrap?.trapCode, TRAP_LOCAL_STACK_CAPACITY);
  assert.equal(vsoc.interruptDrops, 0);
  sys.destroy();
});

test("Stage 3 capacity is derived before startup, including worst-case virtual gaps", () => {
  const cfg = DEFAULT_SYSTEM_CONFIG;
  assert.deepEqual(planVmmio(cfg), { shmPages: 4, virtualPages: 4, passthroughPages: 1, ptes: 6, pteBytes: 48, tlbEntries: 8, tlbBytes: 96 });
  assert.throws(() => parseSystemConfig({ ...cfg, vmmioMaxPtes: 1 }), /derived/);
  assert.throws(() => validateSystemConfig({ ...cfg, maxShmPages: 3 }), /contiguous/);
  assert.equal(planVmmio({ ...cfg, vsocPassthroughBase: 0 }).ptes, 5);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 0 }).shmPages, 0);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 0, vsocPassthroughBase: 0 }).ptes, 1);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 2 }).shmPages, 2);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 4097, maxShmBlocks: 1 }).shmPages, 2);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 4099 }).shmPages, 4);
  assert.equal(planVmmio({ ...cfg, shmPoolBytes: 4100 }).shmPages, 5);
  const large = { ...cfg, shmPoolBytes: 4100, maxShmPages: 8 };
  assert.deepEqual(planVmmio(large), { shmPages: 5, virtualPages: 8, passthroughPages: 1, ptes: 7, pteBytes: 56, tlbEntries: 8, tlbBytes: 96 });
  assert.throws(() => planVmmio({ ...large, maxShmPages: 7 }), /contiguous/);
  assert.throws(() => planVmmio({ ...cfg, maxShmBlocks: 4095 }), /IDs/);
  assert.throws(() => planVmmio({ ...cfg, vsocPassthroughBase: 0xf0000001 }));
});

test("six simultaneous Stage 3 pages include all four automatic SHM mappings, HAL and passthrough", () => {
  const sys = createSystem({ config: { maxShmPages: 4 } });
  const reg = sys.coos.registerTask("owner", "runtime", () => "yield");
  assert.ok(reg.ok);
  const task = reg.value;
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), task).ok);
  const mem = sys.vsoc.currentMemory!;
  sys.coos.runAsTask(task, () => {
    assert.equal(sys.memory.allocateShared(0).ok, false);
    const loan = sys.hal.mapBuffer(0, "tx");
    assert.ok(loan.ok);
    const views: import("../src/tier1_interface/memory.ts").ShmHandle[] = [];
    for (let i = 0; i < 4; ++i) {
      const block = sys.memory.allocateShared(100);
      assert.ok(block.ok);
      views.push(block.value);
      assert.ok(mem.storeU8(0xe0000000 + i * 4096, i + 1, task).ok);
      assert.deepEqual(mem.loadU8(0xe0000000 + i * 4096, task), { ok: true, value: i + 1 });
    }
    assert.equal(sys.memory.allocateShared(1).ok, false);
    assert.ok(mem.loadU8(0xf0000000, task).ok);
    assert.ok(mem.loadU8(0xd0000000, task).ok);
    const hits = mem.tlbHits;
    for (const addr of [0xd0000000, 0xe0000000, 0xe0001000, 0xe0002000, 0xe0003000, 0xf0000000]) {
      assert.ok(mem.loadU8(addr, task).ok);
    }
    assert.equal(mem.tlbHits - hits, 6);
    for (const view of views) assert.ok(sys.memory.releaseShared(view).ok);
    assert.ok(sys.hal.unmapBuffer(loan.value.handle).ok);
  });
  sys.destroy();
});

test("TEST-CFG-17: composition rejects variable or unbudgeted platform storage", () => {
  const options = { mode: "exclusive" as const, rights: { read: true, write: true } };
  const config = { vsocPassthroughBase: 0 };
  assert.throws(() => createSystem({ config, passthrough: { ...options, bytes: new Uint8Array(1) } }), /passthrough/);
  // ES2023 types omit the optional maxByteLength constructor parameter.
  for (const bytes of [
    new Uint8Array(0), new Uint8Array(4097),
    new Uint8Array(Reflect.construct(ArrayBuffer, [4096, { maxByteLength: 8192 }])),
    new Uint8Array(Reflect.construct(SharedArrayBuffer, [4096, { maxByteLength: 8192 }])),
  ]) {
    assert.throws(() => createSystem({ passthrough: { ...options, bytes } }), /passthrough/);
  }
});

test("TEST-CFG-17: the shared platform binding lasts until runtime destruction", () => {
  const port = 0xf0000000;
  const bytes = new Uint8Array([3]);
  const ops = { read: (ctx: Uint8Array) => ctx[0]!, write: () => assert.fail("read-only") };
  const device = { mode: "shared" as const, bytes, ops, rights: { read: true, write: false } };
  const sys = createSystem({ passthrough: device });
  ops.read = () => 99;
  device.rights.write = true;
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], functions: [] })).ok);
  const space = sys.vsoc.currentMemory!;
  assert.deepEqual(space.loadU8(port, 1), { ok: true, value: 3 });
  space.detachPassthrough();
  assert.equal(space.storeU8(port, 1, 1).ok, false);
  bytes[0] = 4;
  assert.deepEqual(space.loadU8(port, 1), { ok: true, value: 4 });
  sys.destroy();
  assert.deepEqual(space.loadU8(port, 1), { ok: false, error: "unregistered_page" });
  assert.equal(space.registerPassthrough(port, device).ok, false);
});

test("TEST-CFG-17: only configured resources can occupy Stage 3 across module loads", () => {
  const port = 0xf0000000;
  const base = 0xe0000000;
  const mod = emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } });
  for (const enabled of [false, true]) {
    const bytes = new Uint8Array([7]);
    const rights = { read: true, write: false };
    const device = { bytes, rights, mode: "exclusive" as const };
    const config = { maxShmPages: 4, vsocPassthroughBase: enabled ? port : 0 };
    const sys = createSystem({ config, passthrough: enabled ? device : undefined });
    device.bytes = new Uint8Array(8192);
    rights.write = true;
    const owner = sys.coos.registerTask("owner", "runtime", () => "yield");
    assert.ok(owner.ok);
    const task = owner.value;
    assert.ok(sys.vsoc.load(mod, task).ok);
    const a = sys.vsoc.currentMemory!;
    assert.ok(sys.vsoc.load(mod, task).ok);
    const b = sys.vsoc.currentMemory!;
    assert.ok(a.sharesMappings(b));
    assert.equal("shmAllocator" in a, false);
    assert.equal("shmAllocator" in new VmmioMappings(), false);
    const foreign = sharedSource(new Uint8Array(4096), () => task);
    assert.equal(a.allocAndMapShm(1, foreign), null);
    assert.equal(b.mapShared(base, 1, foreign), false);
    a.detachPassthrough();
    assert.deepEqual(b.registerPassthrough(port, { mode: "shared", bytes, rights }),
      { ok: false, error: "access_violation" });
    sys.coos.runAsTask(task, () => {
      assert.equal(a.lendPassthrough(rights), false);
      const read = { read: true, write: false };
      assert.equal(b.lendPassthrough(read), enabled);
      const tx = sys.hal.mapBuffer(0, "tx");
      assert.ok(tx.ok);
      const blocks = Array.from({ length: 4 }, (_, i) => {
        const block = sys.memory.allocateShared(64);
        assert.ok(block.ok);
        assert.ok(a.storeU8(base + 4096 * i, i, task).ok);
        return block.value;
      });
      if (enabled) {
        assert.deepEqual(a.loadU8(port, task), { ok: true, value: 7 });
        assert.ok(b.returnPassthrough());
        bytes[0] = 42;
        assert.ok(a.lendPassthrough(read));
        assert.deepEqual(b.loadU8(port, task), { ok: true, value: 42 });
        assert.ok(b.returnPassthrough());
      }
      for (const [i, block] of blocks.entries()) {
        assert.deepEqual(b.loadU8(base + 4096 * i, task), { ok: true, value: i });
        assert.ok(sys.memory.releaseShared(block).ok);
      }
      assert.ok(sys.hal.unmapBuffer(tx.value.handle).ok);
    });
    sys.destroy();
  }
});

test("TEST-CFG-17: one missing PTE or virtual page preserves the old mapping and reservations", () => {
  for (const [entries, pages] of [[2, 3], [3, 2]] as const) {
    const domain = new VmmioMappings(entries, 2, pages);
    const space = new VmmioSpace(new LinearMemory(1, 1), domain);
    const base = 0xe0000000;
    const small = sharedSource(new Uint8Array([42]), () => 1);
    const large = sharedSource(new Uint8Array(4097), () => 2);
    assert.equal(space.allocAndMapShm(1, small), base);
    assert.deepEqual(space.loadU8(base, 1), { ok: true, value: 42 });
    assert.equal(space.allocAndMapShm(2, large), null);
    assert.equal(domain.ptes.size, 1);
    assert.deepEqual(space.loadU8(base, 1), { ok: true, value: 42 });
    assert.deepEqual(space.loadU8(base, 2), { ok: false, error: "owner_mismatch" });
    space.unmapShared(1);
    assert.equal(space.allocAndMapShm(2, large), base);
    assert.ok(space.storeU8(base + 4096, 8, 2).ok);
  }
});

test("TEST-VSOC-50: only the entry may update vIRQ bindings, even with shared memory", () => {
  const sys = createSystem({ mode: "interpreter" });
  const { vsoc, coos } = sys;
  const types = [5, 2, 1, 0].map(n => ({ params: Array<typeof VALTYPE_I32>(n).fill(VALTYPE_I32), results: [VALTYPE_I32] as const }));
  const ports = [
    { module: "fireball", name: "virq_register", kind: "func", typeIndex: 1 },
    { module: "fireball", name: "virq_unregister", kind: "func", typeIndex: 2 },
  ] as const;
  const provider = emitWasmModule({
    types, imports: ports, memory: { initialPages: 1, exportName: "ram" },
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      { typeIndex: 0, locals: [], exportName: "irq",
        body: new CodeBuilder().localGet(3).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes },
      { typeIndex: 2, locals: [], exportName: "set",
        body: new CodeBuilder().i32Const(0).localGet(0).call(0).bytes },
      { typeIndex: 3, locals: [], exportName: "clear", body: new CodeBuilder().i32Const(0).call(1).bytes },
    ],
  });
  assert.ok(vsoc.load(provider, 1, { moduleName: "B" }).ok);
  const lib = vsoc.currentExecContext!;
  const app = emitWasmModule({
    types, imports: [
      { module: "B", name: "irq", kind: "func", typeIndex: 0 },
      { module: "B", name: "set", kind: "func", typeIndex: 2 },
      { module: "B", name: "clear", kind: "func", typeIndex: 3 },
      ...ports, { module: "B", name: "ram", kind: "memory", initialPages: 1 },
    ],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(VIRQ_RET_REJECT).bytes },
      { typeIndex: 3, locals: [], exportName: "bind", body: new CodeBuilder().i32Const(0).i32Const(0).call(3).bytes },
      { typeIndex: 3, locals: [], exportName: "clear", body: new CodeBuilder().i32Const(0).call(4).bytes },
      { typeIndex: 2, locals: [], exportName: "otherBind", body: new CodeBuilder().localGet(0).call(1).bytes },
      { typeIndex: 3, locals: [], exportName: "otherClear", body: new CodeBuilder().call(2).bytes },
    ],
  });
  assert.ok(vsoc.load(app, 1, { moduleName: "A" }).ok);
  assert.equal(lib.memory, vsoc.currentMemory);
  const result = (value: number) => ({ kind: "returned", values: [value] });
  assert.deepEqual(vsoc.callExport("bind"), result(ERRNO_SUCCESS));
  // 2 is the provider's own callback, 5 is a distinct valid function in the entry.
  for (const index of [2, 5]) assert.deepEqual(vsoc.callExport("otherBind", [index]), result(ERRNO_ACCES));
  assert.deepEqual(vsoc.callExport("otherClear"), result(ERRNO_ACCES));
  assert.equal(vsoc.virq.activeNodeHandler(0), null);
  coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 42, payload1: 0 });
  assert.equal(vsoc.deliverFromCoos(coos), 1);
  assert.equal(vsoc.virq.activeNodeHandler(0), 0);
  assert.equal(lib.globals[0], 42);
  assert.deepEqual(sys.hostCalls.invoke("fireball", "virq_unregister", [0], lib.memory, 1),
    { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });
  assert.deepEqual(vsoc.callExport("otherClear"), result(ERRNO_ACCES));
  // An unpublished start calls the previous entry's clear() and then traps.
  const candidate = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 8, 2, 0x60, 0, 1, VALTYPE_I32, 0x60, 0, 0,
    2, 11, 1, 1, 65, 5, 99, 108, 101, 97, 114, 0, 0, // import A.clear
    3, 2, 1, 1,
    8, 1, 1,
    10, 8, 1, 6, 0, 0x10, 0, 0x1a, 0, 0x0b, // call 0, drop, unreachable
  ]);
  const failed = vsoc.load(candidate, 1);
  assert.ok(!failed.ok && /start trap:.*unreachable/i.test(failed.error.message));
  assert.equal(vsoc.virq.commitPending(), 0);
  assert.equal(vsoc.virq.activeNodeHandler(0), 0);
  assert.deepEqual(vsoc.callExport("clear"), result(ERRNO_SUCCESS));
  assert.equal(vsoc.virq.commitPending(), 1);
  assert.equal(vsoc.virq.activeNodeHandler(0), null);
  sys.destroy();
});

test("TEST-VSOC-75: vIRQ forbids IPC waits, replies, and explicit yield before dispatch", t => {
  for (const op of [IPC_SEND, IPC_RECV, IPC_REPLY, SYS_YIELD, "sched_yield"] as const) {
    for (const imported of [false, true]) {
      const sys = createSystem({ mode: "interpreter" });
      const { vsoc, coos, ipc } = sys;
      const send = t.mock.method(ipc, "sendMessage");
      const receive = t.mock.method(ipc, "receiveMessage");
      const reply = t.mock.method(ipc, "replyMessage");
      const signature = (n: number) => ({
        params: Array<typeof VALTYPE_I32>(n).fill(VALTYPE_I32), results: [VALTYPE_I32] as const,
      });
      const wasi = op === "sched_yield";
      const code = new CodeBuilder().i32Const(1).globalSet(0);
      if (!wasi) {
        for (const arg of [op, 1, 64, op === IPC_RECV ? 64 : 8, 160, 0, 0]) code.i32Const(arg);
      }
      const callOffset = code.bytes.length;
      const handler = emitWasmModule({
        types: [signature(wasi ? 0 : 7), signature(5)],
        imports: [{ module: wasi ? "wasi_snapshot_preview1" : "fireball",
          name: wasi ? "sched_yield" : "fireball_call", kind: "func", typeIndex: 0 }],
        memory: { initialPages: 1 },
        globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
        functions: [{ typeIndex: 1, locals: [], exportName: "irq",
          body: code.call(0).op(OP.DROP).i32Const(2).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes }],
      });
      assert.ok(vsoc.load(handler, 1, { moduleName: "provider" }).ok);
      const provider = vsoc.currentExecContext!;
      if (imported) {
        const entry = emitWasmModule({
          types: [signature(5)],
          imports: [{ module: "provider", name: "irq", kind: "func", typeIndex: 0 }],
          functions: [],
        });
        assert.ok(vsoc.load(entry, 1).ok);
      }
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, imported ? 0 : 1, vsoc.currentExecContext!.mod).ok);
      for (const causeCode of [1, 2]) {
        coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode, payload0: 0, payload1: 0 });
      }
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(vsoc.executionTrap?.trapCode, TRAP_HOST);
      assert.match(vsoc.executionTrap!.reason, /vIRQ handler cannot wait, yield, or reply/);
      assert.equal(vsoc.executionTrap!.pc, provider.mod.functions[0]!.startPc + callOffset);
      assert.equal(vsoc.executionTrap!.functionId, 1);
      assert.equal(vsoc.executionTrap!.moduleId, provider.mod.moduleId);
      assert.equal(provider.globals[0], 1);
      assert.equal(send.mock.callCount() + receive.mock.callCount() + reply.mock.callCount(), 0);
      assert.equal(vsoc.interruptDrops, 0);
      assert.equal(vsoc.resume(), vsoc.executionTrap);
      const pending: number[] = [];
      coos.deliverInterrupts(event => { pending.push(event.causeCode); return true; });
      assert.deepEqual(pending, [2]);
      sys.destroy();
    }
  }
});

test("TEST-OBS-02 / TEST-VSOC-75: one fault site across module and interrupt boundaries", () => {
  for (const interrupt of [false, true]) {
    const profile: number[][] = [];
    const sys = createSystem({
      config: { features: { enableObservability: true, enableProfiler: true, enableJit: false, enableDebugger: false } },
      logger: { logEvent: (_level, id, fn, corr) => profile.push([id, fn, corr]) },
    });
    const { vsoc, coos, eventRing } = sys;
    const types = [0, 5].map(n => ({ params: Array<typeof VALTYPE_I32>(n).fill(VALTYPE_I32), results: [VALTYPE_I32] as const }));
    assert.ok(vsoc.load(emitWasmModule({ types, functions: [] })).ok);
    const provider = vsoc.load(emitWasmModule({ types, functions: [
      { typeIndex: 0, locals: [], exportName: "f", body: [...Array<number>(7).fill(OP.NOP), OP.UNREACHABLE] },
    ] }), 1, { moduleName: "B" });
    assert.ok(provider.ok);
    assert.ok(vsoc.registerModule("alias", provider.value));
    const entry = emitWasmModule({
      types, imports: [{ module: "alias", name: "f", kind: "func", typeIndex: 0 }],
      functions: [
        { typeIndex: 1, locals: [], exportName: "irq", body: new CodeBuilder().call(0).bytes },
        { typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().i32Const(42).bytes },
      ],
    });
    assert.ok(vsoc.load(entry, 1).ok);
    const ctx = vsoc.currentExecContext!;
    if (interrupt) {
      assert.equal(vsoc.prepareExport("run"), null);
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 1, ctx.mod).ok);
      coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
      assert.equal(vsoc.deliverFromCoos(coos), 1);
    } else {
      assert.equal(vsoc.callExport("irq", [1, 2, 3, 4, 5]).kind, "trap");
    }
    const fault = vsoc.executionTrap;
    assert.deepEqual(fault, { kind: "trap", moduleId: 1, functionId: 0, pc: 10, trapCode: TRAP_UNREACHABLE, reason: "unreachable" });
    assert.equal(ctx.fault, fault);
    assert.equal(vsoc.resume(), fault);
    assert.ok(eventRing);
    const batch = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
    assert.equal(eventRing.exportBatch(1, batch).status, EVENT_EXPORT_OK);
    const dv = new DataView(batch.buffer);
    const trace: number[][] = [];
    for (let off = EVENT_HEADER_BYTES; off < batch.length; off += EVENT_RECORD_BYTES) {
      const kind = dv.getUint16(off, true);
      if (kind === EVENT_KIND_TRAP || kind === EVENT_KIND_FUNCTION_EXIT) {
        const row = [kind, dv.getUint32(off + 4, true), dv.getUint32(off + 8, true)];
        if (kind === EVENT_KIND_TRAP) row.push(dv.getUint32(off + 12, true));
        trace.push(row);
      }
    }
    const expected = [[EVENT_KIND_TRAP, 1, 0, 10], [EVENT_KIND_FUNCTION_EXIT, 1, 0], [EVENT_KIND_FUNCTION_EXIT, 3, 1]];
    if (interrupt) expected.push([EVENT_KIND_FUNCTION_EXIT, 3, 2]);
    assert.deepEqual(trace, expected);
    const stride = DEFAULT_SYSTEM_CONFIG.maxFunctions;
    const calls = interrupt ? [3 * stride + 2, 3 * stride + 1, stride] : [3 * stride + 1, stride];
    assert.deepEqual(profile, [
      ...calls.map((fn, i) => [PROF_LOG_FUNCTION_ENTER, fn, i + 1]),
      ...calls.map((fn, i) => [PROF_LOG_FUNCTION_EXIT, fn, i + 1]).reverse(),
    ]);
    assert.ok(vsoc.recover());
    assert.equal(ctx.fault, null);
    assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-PROF-10: identical local indices in distinct modules form a non-recursive edge", () => {
  for (const maxFunctions of [2, 7, 256]) {
    const records: ProfileLogRecord[] = [];
    const sys = createSystem({
      config: { maxFunctions, features: { enableJit: false, enableDebugger: false, enableProfiler: true, enableObservability: false } },
      logger: { logEvent: (_, eventId, functionId, callId, tick32) => records.push({ eventId, functionId, callId, tick32 }) },
    });
    const types = [{ params: [], results: [VALTYPE_I32] as const }];
    const provider = emitWasmModule({ types, functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(0).bytes },
      { typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(42).bytes },
    ] });
    const entry = emitWasmModule({ types, imports: [{ module: "B", name: "f", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes }] });
    assert.ok(sys.vsoc.load(provider, 1, { moduleName: "B" }).ok);
    assert.ok(sys.vsoc.load(entry, 1).ok);
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
    const parent = maxFunctions + 1;
    assert.deepEqual(records.map(r => r.functionId), [parent, 1, 1, parent]);
    const report = aggregateProfileRecords(records);
    assert.equal(report.functions.size, 2);
    assert.equal(report.functions.view().find(parent)?.calls, 1);
    assert.equal(report.functions.view().find(1)?.calls, 1);
    assert.equal(report.edgeCounts.size, 1);
    assert.equal(report.edgeCounts.view().find(parent * 65536 + 1), 1);
    assert.deepEqual(decodeProfileFunction(parent, sys.config), { moduleId: 1, functionIndex: 1 });
    sys.destroy();
  }
});

test("TEST-PROF-11: every configured pair survives logging and decoding", () => {
  for (const limits of [DEFAULT_SYSTEM_CONFIG, { maxModules: 3, maxFunctions: 7 }, { maxModules: 256, maxFunctions: 256 }]) {
    let loggedId = -1;
    let count = 0;
    const profiler = new GuestProfiler({
      logEvent: (_level, _event, id) => {
        loggedId = id;
        count++;
      },
    }, limits);
    for (let moduleId = 0; moduleId < limits.maxModules; moduleId++) {
      for (let functionId = 0; functionId < limits.maxFunctions; functionId++) {
        profiler.record({ kind: EVENT_KIND_FUNCTION_ENTER, moduleId, functionId, timestampTicks: 0n });
        assert.equal(loggedId, count - 1);
        assert.deepEqual(decodeProfileFunction(loggedId, limits), { moduleId, functionIndex: functionId });
      }
    }
    assert.equal(count, limits.maxModules * limits.maxFunctions);
  }
});

test("TEST-PROF-11: all u16 IDs and u32 edges fit, larger profiles fail at configuration", () => {
  const limits = { maxModules: 256, maxFunctions: 256 };
  const config = { ...DEFAULT_SYSTEM_CONFIG, ...limits, features: { ...DEFAULT_SYSTEM_CONFIG.features, enableProfiler: true } };
  validateSystemConfig(config);
  assert.throws(() => validateSystemConfig({ ...config, maxModules: 257 }), /Profiler/);
  validateSystemConfig({ ...config, maxModules: 257, features: { ...config.features, enableProfiler: false } });
  const records: ProfileLogRecord[] = [];
  const profiler = new GuestProfiler({
    logEvent: (_, eventId, functionId, callId, tick32) => records.push({ eventId, functionId, callId, tick32 }),
  }, limits);
  for (const [kind, correlationId] of [[EVENT_KIND_FUNCTION_ENTER, 1], [EVENT_KIND_FUNCTION_ENTER, 2], [EVENT_KIND_FUNCTION_EXIT, 2], [EVENT_KIND_FUNCTION_EXIT, 1]] as const) {
    profiler.record({ kind, correlationId, timestampTicks: 0n, moduleId: 255, functionId: 255 });
  }
  profiler.record({ kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks: 0n, moduleId: 0xffffffff, functionId: 0 });
  profiler.record({ kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks: 0n, moduleId: 256, functionId: 0 });
  profiler.record({ kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks: 0n, moduleId: 0, functionId: 256 });
  assert.deepEqual(records.map(r => r.functionId), [65535, 65535, 65535, 65535]);
  assert.deepEqual(decodeProfileFunction(65535, limits), { moduleId: 255, functionIndex: 255 });
  assert.throws(() => decodeProfileFunction(65536, limits), RangeError);
  assert.equal(aggregateProfileRecords(records).edgeCounts.view().find(0xffffffff), 1);
  assert.throws(() => aggregateProfileRecords([{ ...records[0]!, functionId: 65536 }]), RangeError);
});

test("TEST-PROF-12: complete logs retain all 65 functions and 129 distinct edges", () => {
  const records: ProfileLogRecord[] = [];
  const emit = (eventId: number, functionId: number, callId: number) =>
    records.push({ eventId, functionId, callId, tick32: records.length });
  for (let id = 0; id < 65; id++) {
    emit(PROF_LOG_FUNCTION_ENTER, id, id);
    emit(PROF_LOG_FUNCTION_EXIT, id, id);
  }
  const flat = aggregateProfileRecords(records);
  assert.equal(flat.functions.size, 65);
  assert.equal(flat.edgeCounts.size, 0);
  for (let id = 0; id < 65; id++) {
    assert.deepEqual(flat.functions.view().find(id), { calls: 1, inclusiveTicks: 1n, selfTicks: 1n });
  }

  records.length = 0;
  for (let i = 0; i < 129; i++) {
    const parent = Math.floor(i / 12), child = i % 12;
    emit(PROF_LOG_FUNCTION_ENTER, parent, 2 * i);
    emit(PROF_LOG_FUNCTION_ENTER, child, 2 * i + 1);
    emit(PROF_LOG_FUNCTION_EXIT, child, 2 * i + 1);
    emit(PROF_LOG_FUNCTION_EXIT, parent, 2 * i);
  }
  const nested = aggregateProfileRecords(records);
  assert.equal(nested.unmatchedExits, 0);
  assert.equal(nested.functions.size, 12);
  assert.equal(nested.edgeCounts.size, 129);
  let calls = 0;
  for (let id = 0; id < 12; id++) calls += nested.functions.view().find(id)!.calls;
  assert.equal(calls, 258);
  for (let i = 0; i < 129; i++) {
    assert.equal(nested.edgeCounts.view().find(Math.floor(i / 12) * 65536 + i % 12), 1);
  }
});

test("TEST-PROF-13: empty input and a full u16 function table with repeated calls", () => {
  const empty = aggregateProfileRecords([]);
  assert.equal(empty.functions.capacity, 0);
  assert.equal(empty.edgeCounts.capacity, 0);
  const records: ProfileLogRecord[] = [];
  for (let callId = 0; callId <= 65536; callId++) {
    const functionId = callId % 65536;
    records.push({ eventId: PROF_LOG_FUNCTION_ENTER, functionId, callId, tick32: callId * 2 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId, callId, tick32: callId * 2 + 1 });
  }
  const report = aggregateProfileRecords(records);
  assert.equal(report.functions.capacity, 65536);
  assert.equal(report.functions.size, 65536);
  assert.equal(report.edgeCounts.capacity, records.length);
  assert.deepEqual(report.functions.view().find(0), { calls: 2, inclusiveTicks: 2n, selfTicks: 2n });
  assert.equal(report.functions.view().find(65535)?.calls, 1);
});

test("TEST-PROF-14: two half-turn calls sum to a full clock turn", () => {
  const report = aggregateProfileRecords([
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 0, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 0, tick32: 0x8000_0000 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 1, tick32: 0x8000_0001 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 1, tick32: 1 },
  ]);
  assert.deepEqual(report.functions.view().find(1), {
    calls: 2, inclusiveTicks: 0x1_0000_0000n, selfTicks: 0x1_0000_0000n,
  });
});

test("TEST-PROF-15: nested calls retain distinct inclusive and self totals over multiple turns", () => {
  const rows: ProfileLogRecord[] = [];
  for (let i = 0; i < 5; i++) {
    const start = 0xffff_fff0 + i * 0xc000_0000;
    rows.push(
      { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: i * 2, tick32: start >>> 0 },
      { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: i * 2 + 1, tick32: (start + 1) >>> 0 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: i * 2 + 1, tick32: (start + 0x4000_0001) >>> 0 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: i * 2, tick32: (start + 0xc000_0000) >>> 0 },
    );
  }
  const report = aggregateProfileRecords(rows);
  assert.equal(report.unmatchedExits, 0);
  assert.deepEqual(report.functions.view().find(1), {
    calls: 5, inclusiveTicks: 5n * 0xc000_0000n, selfTicks: 5n * 0x8000_0000n,
  });
  assert.deepEqual(report.functions.view().find(2), {
    calls: 5, inclusiveTicks: 5n * 0x4000_0000n, selfTicks: 5n * 0x4000_0000n,
  });
});

test("TEST-PROF-16: losing a child exit cannot attach the next call to the abandoned stack", () => {
  const records: ProfileLogRecord[] = [
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 10, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 20, tick32: 1 },
    // B's exit is lost. A's exit does not match the top.
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 10, tick32: 3 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 3, callId: 30, tick32: 4 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 4, callId: 40, tick32: 5 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 4, callId: 40, tick32: 6 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 3, callId: 30, tick32: 7 },
  ];
  const truncated = aggregateProfileRecords(records.slice(0, 2));
  assert.equal(truncated.edgeCounts.size, 0);
  assert.equal(truncated.functions.size, 0);
  assert.equal(truncated.unmatchedExits, 0);
  const report = aggregateProfileRecords(records);
  assert.equal(report.unmatchedExits, 1);
  assert.equal(report.functions.size, 2);
  assert.deepEqual(report.functions.view().find(3), { calls: 1, inclusiveTicks: 3n, selfTicks: 2n });
  assert.deepEqual(report.functions.view().find(4), { calls: 1, inclusiveTicks: 1n, selfTicks: 1n });
  assert.equal(report.edgeCounts.size, 1);
  assert.equal(report.edgeCounts.view().find(3 * 65536 + 4), 1);
});

test("TEST-PROF-17: a mismatched function or call ID keeps completed work only", () => {
  for (const [functionId, callId] of [[1, 99], [99, 10]] as const) {
    const report = aggregateProfileRecords([
      { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 10, tick32: 0 },
      { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 20, tick32: 1 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 20, tick32: 2 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId, callId, tick32: 3 },
      { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 10, tick32: 4 },
    ]);
    assert.equal(report.unmatchedExits, 2);
    assert.equal(report.functions.size, 1);
    assert.deepEqual(report.functions.view().find(2), { calls: 1, inclusiveTicks: 1n, selfTicks: 1n });
    assert.equal(report.edgeCounts.size, 1);
    assert.equal(report.edgeCounts.view().find(65536 + 2), 1);
  }
});

test("TEST-PROF-18: inconsistent parent time discards all open ancestors", () => {
  const report = aggregateProfileRecords([
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 0, callId: 0, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 1, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 2, tick32: 1 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 2, tick32: 11 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 1, tick32: 5 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 3, callId: 3, tick32: 6 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 3, callId: 3, tick32: 7 },
  ]);
  assert.equal(report.unmatchedExits, 1);
  assert.equal(report.functions.size, 2);
  assert.deepEqual(report.functions.view().find(2), { calls: 1, inclusiveTicks: 10n, selfTicks: 10n });
  assert.deepEqual(report.functions.view().find(3), { calls: 1, inclusiveTicks: 1n, selfTicks: 1n });
  assert.equal(report.edgeCounts.size, 1);
  assert.equal(report.edgeCounts.view().find(65536 + 2), 1);
});

test("TEST-PROF-19: accept equal times but reject a full turn of child time", () => {
  const half = 0x80000000;
  const records = [
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 1, callId: 1, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 2, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 2, tick32: half },
  ];
  const equal = aggregateProfileRecords([
    ...records, { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 1, tick32: half },
  ]);
  assert.equal(equal.unmatchedExits, 0);
  assert.deepEqual(equal.functions.view().find(1), { calls: 1, inclusiveTicks: BigInt(half), selfTicks: 0n });
  const full = aggregateProfileRecords([
    ...records,
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 3, tick32: half },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 3, tick32: 0 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 1, callId: 1, tick32: 0 },
  ]);
  assert.equal(full.unmatchedExits, 1);
  assert.equal(full.functions.size, 1);
  assert.deepEqual(full.functions.view().find(2), { calls: 2, inclusiveTicks: 4294967296n, selfTicks: 4294967296n });
  assert.equal(full.edgeCounts.size, 1);
  assert.equal(full.edgeCounts.view().find(65536 + 2), 2);
});

const observed = { enableObservability: true, enableProfiler: false, enableJit: false, enableDebugger: false };

function drainBoundaryEvents(ring: RuntimeEventRing) {
  assert.equal(ring.droppedCount, 0);
  const bytes = new Uint8Array(EVENT_HEADER_BYTES + ring.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
  const dv = new DataView(bytes.buffer);
  const records = [];
  for (let p = EVENT_HEADER_BYTES; p < bytes.length; p += EVENT_RECORD_BYTES) {
    records.push({ kind: dv.getUint16(p, true), module: dv.getUint32(p + 4, true),
      pc: dv.getUint32(p + 12, true), value: dv.getUint32(p + 20, true), tick: dv.getBigUint64(p + 24, true) });
  }
  return records;
}

test("TEST-INTP-75: trap and guest retirement close the caller at the post-call PC", () => {
  for (const trap of [true, false]) {
    const sys = createSystem({ config: { features: observed } });
    const { vsoc, eventRing } = sys;
    assert.ok(eventRing);
    const call = new CodeBuilder().call(1);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [
        { typeIndex: 0, locals: [], exportName: "run", body: call.bytes },
        { typeIndex: 0, locals: [], body: [OP.UNREACHABLE] },
      ],
    });
    assert.ok(vsoc.load(wasm).ok);
    assert.equal(vsoc.prepareExport("run"), null);
    const returnPc = vsoc.currentExecContext!.ip + call.bytes.length;
    assert.equal(vsoc.stepInstruction(), null);
    const leafPc = vsoc.currentExecContext!.ip;
    if (trap) assert.equal(vsoc.stepInstruction()?.kind, "trap");
    else assert.ok(vsoc.load(wasm).ok);
    const exits = drainBoundaryEvents(eventRing).filter(r => r.kind === EVENT_KIND_FUNCTION_EXIT);
    assert.deepEqual(exits.map(r => r.pc), [leafPc, returnPc]);
    sys.destroy();
  }
});

test("TEST-OBS-12: explicit yields follow host exit once at the leaf resume PC", () => {
  for (const wasi of [true, false]) {
    let tick = 0n;
    const sys = createSystem({ config: { features: observed }, clock: () => tick++ });
    const { vsoc, eventRing } = sys;
    assert.ok(eventRing);
    const signature = { params: [], results: [VALTYPE_I32] } as const;
    const body = new CodeBuilder();
    if (!wasi) for (const arg of [SYS_YIELD, 0, 0, 0, 0, 0, 0]) body.i32Const(arg);
    const lib = emitWasmModule({
      types: [signature, { params: Array<typeof VALTYPE_I32>(7).fill(VALTYPE_I32), results: [VALTYPE_I32] }],
      imports: [{ module: wasi ? "wasi_snapshot_preview1" : "fireball", name: wasi ? "sched_yield" : "fireball_call",
        kind: "func", typeIndex: wasi ? 0 : 1 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "f", body: body.call(0).bytes }],
    });
    assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
    assert.ok(vsoc.load(emitWasmModule({
      types: [signature], imports: [{ module: "lib", name: "f", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes }],
    }), 1).ok);
    assert.equal(vsoc.callExport("run").kind, "yield");
    const records = drainBoundaryEvents(eventRing);
    assert.deepEqual(records.slice(-3).map(r => r.kind), [EVENT_KIND_HOST_CALL_ENTER, EVENT_KIND_HOST_CALL_EXIT, EVENT_KIND_YIELD]);
    assert.deepEqual(records.filter(r => r.kind === EVENT_KIND_YIELD), [
      { kind: 8, module: 0, pc: wasi ? 5 : 19, value: 1, tick: 6n },
    ]);
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [0] });
    assert.deepEqual(drainBoundaryEvents(eventRing).map(r => r.kind), [EVENT_KIND_FUNCTION_EXIT, EVENT_KIND_FUNCTION_EXIT]);
    assert.equal(vsoc.prepareExport("run"), null);
    assert.deepEqual(vsoc.resume(100, true), { kind: "returned", values: [0] });
    assert.ok(!drainBoundaryEvents(eventRing).some(r => r.kind === EVENT_KIND_YIELD));
    sys.destroy();
  }
});

test("TEST-OBS-12: re-exported host yield, step budget and each pending IPC return are observable", () => {
  const sys = createSystem({ config: { features: observed } });
  const { vsoc, eventRing } = sys;
  assert.ok(eventRing);
  const types = [{ params: [], results: [VALTYPE_I32] } as const];
  const reexport = new Uint8Array([
    ...emitWasmModule({ types, imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }], functions: [] }),
    ...encodeSection(7, [1, ...encodeString("run"), 0, 0]),
  ]);
  const yields = () => drainBoundaryEvents(eventRing).filter(r => r.kind === EVENT_KIND_YIELD).map(r => [r.module, r.pc, r.value]);
  assert.ok(vsoc.load(reexport, 1).ok);
  assert.equal(vsoc.prepareExport("run")?.kind, "yield");
  assert.deepEqual(yields(), [[0, 0xffff_ffff, 1]]);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [0] });
  let polls = 0;
  sys.hostCalls.register("test", "wait", () => ({ kind: "ipc_wait", resume: () => ++polls === 1 ? undefined : 42 }), types[0]);
  assert.ok(vsoc.load(emitWasmModule({
    types, imports: [{ module: "test", name: "wait", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().op(OP.NOP).call(0).bytes }],
  }), 1).ok);
  assert.equal(vsoc.prepareExport("run"), null);
  assert.equal(vsoc.resume(1, false, true).kind, "yield");
  assert.deepEqual(yields(), [[1, 4, 3]]);
  assert.equal(vsoc.stepInstruction()?.kind, "yield");
  assert.deepEqual(yields(), [[1, 6, 2]]);
  assert.equal(vsoc.resume(100, true).kind, "yield");
  assert.deepEqual(yields(), [[1, 6, 2]]);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  assert.deepEqual(drainBoundaryEvents(eventRing).map(r => r.kind), [EVENT_KIND_HOST_CALL_EXIT, EVENT_KIND_FUNCTION_EXIT]);
  sys.destroy();
});

test("TEST-OBS-12: internal backedges emit no yield and a returned backedge emits exactly one", () => {
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, config: { features: observed, jitHotThreshold: 1, loopBackedgeYieldThreshold: 3 } });
    const { vsoc, eventRing } = sys;
    assert.ok(eventRing);
    const mod = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().loop()
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(0).bytes }],
    });
    assert.ok(vsoc.load(mod, 1).ok);
    assert.equal(vsoc.callExport("run", [10]).kind, "yield");
    const first = drainBoundaryEvents(eventRing);
    assert.deepEqual(first.filter(r => r.kind === EVENT_KIND_YIELD).map(r => [r.module, r.pc, r.value]), [[0, 3, 0]]);
    assert.deepEqual(vsoc.resume(100, true), { kind: "returned", values: [0] });
    const rest = drainBoundaryEvents(eventRing);
    assert.ok(!rest.some(r => r.kind === EVENT_KIND_YIELD));
    if (mode === "jit") assert.ok(rest.some(r => r.kind === EVENT_KIND_JIT_EXIT && r.value === 1));
    sys.destroy();
  }
});

test("TEST-VSOC-78: refusing a second export preserves the continuation and both observation streams", () => {
  const mod = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
    functions: [
      { typeIndex: 0, locals: [], exportName: "f",
        body: new CodeBuilder().i32Const(42).call(0).op(OP.I32_ADD).bytes },
      { typeIndex: 0, locals: [], exportName: "g", body: new CodeBuilder().i32Const(7).bytes },
    ],
  });
  function run(enableObservability: boolean, attempt: boolean) {
    let ticks = 0n;
    const log: ProfileLogRecord[] = [];
    const sys = createSystem({
      config: { features: { enableObservability, enableProfiler: true, enableJit: false, enableDebugger: false } },
      clock: () => ticks++,
      logger: { logEvent: (_, eventId, functionId, callId, tick32) => log.push({ eventId, functionId, callId, tick32 }) },
    });
    const { vsoc, eventRing } = sys;
    assert.ok(vsoc.load(mod, 1).ok);
    assert.equal(vsoc.callExport("f").kind, "yield");
    if (attempt) {
      const stop = vsoc.lastOutcome;
      const before = ticks;
      assert.deepEqual(vsoc.callExport("g"), { kind: "busy" });
      assert.deepEqual(vsoc.prepareExport("missing"), { kind: "busy" });
      assert.deepEqual(sys.runGuest("second", "g"), { ok: false, error: "guest_busy" });
      assert.equal(vsoc.lastOutcome, stop);
      assert.equal(vsoc.executionState, "paused");
      assert.equal(ticks, before);
    }
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
    assert.deepEqual(vsoc.callExport("g"), { kind: "returned", values: [7] });
    assert.deepEqual(log.map(r => [r.eventId, r.functionId, r.callId]), [
      [PROF_LOG_FUNCTION_ENTER, 1, 1], [PROF_LOG_FUNCTION_EXIT, 1, 1],
      [PROF_LOG_FUNCTION_ENTER, 2, 3], [PROF_LOG_FUNCTION_EXIT, 2, 3],
    ]);
    const report = aggregateProfileRecords(log);
    assert.equal(report.functions.view().find(1)?.calls, 1);
    assert.equal(report.functions.view().find(2)?.calls, 1);
    assert.equal(report.edgeCounts.size, 0);
    assert.equal(report.unmatchedExits, 0);
    const bytes = new Uint8Array(EVENT_HEADER_BYTES + (eventRing?.pendingCount ?? 0) * EVENT_RECORD_BYTES);
    if (eventRing) {
      assert.equal(eventRing.droppedCount, 0);
      assert.equal(eventRing.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
    }
    sys.destroy();
    return { bytes, log };
  }
  for (const ring of [false, true]) assert.deepEqual(run(ring, true), run(ring, false));
});

test("TEST-PROF-20: system fan-out samples once per event across tick32 wrap", () => {
  const mod = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(7).bytes }],
  });
  for (const enabled of [true, false]) {
    let reads = 0;
    const log: number[][] = [];
    const sys = createSystem({
      config: { features: { enableObservability: enabled, enableProfiler: enabled, enableJit: false, enableDebugger: false } },
      clock: () => 0xffff_fffen + BigInt(reads++),
      logger: { logEvent: (_level, id, _fn, _call, tick) => log.push([id, tick]) },
    });
    assert.ok(sys.vsoc.load(mod, 1).ok);
    assert.deepEqual(sys.vsoc.callExport("f"), { kind: "returned", values: [7] });
    if (enabled) {
      const ring = sys.eventRing!;
      assert.equal(reads, ring.pendingCount);
      const bytes = new Uint8Array(EVENT_HEADER_BYTES + ring.pendingCount * EVENT_RECORD_BYTES);
      assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
      const view = new DataView(bytes.buffer);
      const expected: number[][] = [];
      for (let off = EVENT_HEADER_BYTES; off < bytes.length; off += EVENT_RECORD_BYTES) {
        const kind = view.getUint16(off, true);
        if (kind !== EVENT_KIND_FUNCTION_ENTER && kind !== EVENT_KIND_FUNCTION_EXIT) continue;
        assert.equal(view.getUint16(off + 2, true) & (EVENT_FLAG_ESTIMATED | EVENT_FLAG_TICK_VALID), EVENT_FLAG_TICK_VALID);
        expected.push([kind === EVENT_KIND_FUNCTION_ENTER ? PROF_LOG_FUNCTION_ENTER : PROF_LOG_FUNCTION_EXIT,
          view.getUint32(off + 24, true)]);
      }
      assert.equal(expected.length, 2);
      assert.deepEqual(log, expected);
    } else {
      assert.equal(reads, 0);
      assert.deepEqual(log, []);
    }
    sys.destroy();
  }
});

test("TEST-PROF-21: supplied zero keeps its flags and estimated samples retain JIT", () => {
  let reads = 0;
  const clock = () => 0x1_0000_0042n + BigInt(reads++);
  const ring = new RuntimeEventRing(2, 1_000_000_000, 0);
  const ticks: number[] = [];
  const profiler = new GuestProfiler({ logEvent: (_l, _id, _fn, _call, tick) => ticks.push(tick) });
  const sink = createTimedEventSink(ring, profiler, clock, true);
  const common = { moduleId: 0, functionId: 0, correlationId: 1, flags: EVENT_FLAG_JIT };
  profiler.record({ ...common, kind: EVENT_KIND_FUNCTION_ENTER });
  assert.deepEqual(ticks, []);
  sink.record({ ...common, kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks: 0n });
  assert.equal(reads, 0);
  sink.record({ ...common, kind: EVENT_KIND_FUNCTION_EXIT });
  assert.equal(reads, 1);
  assert.deepEqual(ticks, [0, 0x42]);
  const bytes = new Uint8Array(EVENT_HEADER_BYTES + 2 * EVENT_RECORD_BYTES);
  assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
  const view = new DataView(bytes.buffer);
  const first = EVENT_HEADER_BYTES;
  const second = first + EVENT_RECORD_BYTES;
  assert.equal(view.getBigUint64(first + 24, true), 0n);
  assert.equal(view.getBigUint64(second + 24, true), 0x1_0000_0042n);
  assert.equal(view.getUint16(first + 2, true), EVENT_FLAG_JIT | EVENT_FLAG_TICK_VALID);
  assert.equal(view.getUint16(second + 2, true), EVENT_FLAG_JIT | EVENT_FLAG_TICK_VALID | EVENT_FLAG_ESTIMATED);

  const exactClock = createTimedEventSink(ring, profiler, clock);
  exactClock.record({ ...common, kind: EVENT_KIND_FUNCTION_ENTER, flags: EVENT_FLAG_ESTIMATED, timestampTicks: 7n });
  assert.equal(reads, 1);
  assert.deepEqual(ticks, [0, 0x42, 7]);
  assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
  assert.equal(view.getUint16(first + 2, true), EVENT_FLAG_TICK_VALID | EVENT_FLAG_ESTIMATED);
  assert.equal(view.getBigUint64(first + 24, true), 7n);
});

test("TEST-OBS-09/10: encode all time and JIT flags, clearing reserved bits", () => {
  for (const hz of [0, 144_000_000]) {
    const ring = new RuntimeEventRing(16, hz, hz ? 1 : 0);
    for (const timestampTicks of [undefined, 0n, 123n, (1n << 64n) + 7n]) {
      for (let flags = 0; flags < 16; flags++) {
        ring.record({ kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks,
          flags: flags < 8 ? flags : flags | 0xfff8 });
      }
      const bytes = new Uint8Array(EVENT_HEADER_BYTES + 16 * EVENT_RECORD_BYTES);
      assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
      const view = new DataView(bytes.buffer);
      assert.equal(view.getUint16(14, true), hz ? EVENT_FLAG_TICK_VALID : 0);
      assert.equal(view.getUint32(24, true), hz);
      assert.equal(view.getUint32(28, true), hz ? 1 : 0);
      const valid = hz > 0 && timestampTicks !== undefined;
      for (let i = 0; i < 16; i++) {
        const off = EVENT_HEADER_BYTES + i * EVENT_RECORD_BYTES;
        assert.equal(view.getUint16(off + 2, true), valid ? (i % 8) | 1 : i & 4);
        assert.equal(view.getBigUint64(off + 24, true), valid ? timestampTicks % (1n << 64n) : 0n);
      }
    }
  }
});

test("TEST-OBS-10: reject inconsistent clocks and distinguish supplied zero from missing time", () => {
  const clock = () => 7n;
  assert.throws(() => new RuntimeEventRing(1, 0, 1), RangeError);
  assert.throws(() => createTimedEventSink(new RuntimeEventRing(1), null, clock), RangeError);
  for (const bad of [-1, 1.5, 0x1_0000_0000, NaN]) {
    assert.throws(() => new RuntimeEventRing(1, bad), RangeError);
    assert.throws(() => new RuntimeEventRing(1, 1, bad), RangeError);
  }
  const ring = new RuntimeEventRing(2, 144_000_000, 1);
  ring.record({ kind: EVENT_KIND_FUNCTION_ENTER, timestampTicks: 0n });
  ring.record({ kind: EVENT_KIND_FUNCTION_EXIT, flags: EVENT_FLAG_TICK_VALID | EVENT_FLAG_ESTIMATED });
  const bytes = new Uint8Array(EVENT_HEADER_BYTES + 2 * EVENT_RECORD_BYTES);
  assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
  const view = new DataView(bytes.buffer);
  assert.equal(view.getUint16(14, true), EVENT_FLAG_TICK_VALID);
  assert.equal(view.getUint16(EVENT_HEADER_BYTES + 2, true), EVENT_FLAG_TICK_VALID);
  assert.equal(view.getUint16(EVENT_HEADER_BYTES + EVENT_RECORD_BYTES + 2, true), 0);
});

test("TEST-OBS-13: assert ring capacity before bitwise coercion or allocation", () => {
  for (const capacity of [2.5, 0.5, 1.5, 0, -1, 3, NaN, Infinity, 2 ** 32, 2 ** 32 + 2]) {
    const config = { ...DEFAULT_SYSTEM_CONFIG, features: observed, observabilityRingCapacity: capacity };
    assert.throws(() => validateSystemConfig(config), { code: "ERR_ASSERTION", message: /observabilityRingCapacity/ });
    assert.throws(() => new RuntimeEventRing(capacity), { code: "ERR_ASSERTION", message: /capacity/ });
  }
  assert.throws(() => createSystem({ config: { features: observed, observabilityRingCapacity: 2.5 } }),
    { code: "ERR_ASSERTION", message: /observabilityRingCapacity/ });
});

test("TEST-OBS-13: valid capacities preserve the latest records exactly once", () => {
  for (const capacity of [1, 2, 4]) {
    const sys = createSystem({ config: { features: observed, observabilityRingCapacity: capacity } });
    const ring = sys.eventRing;
    assert.ok(ring);
    for (const value of [1, 2, 3, 4]) ring.record({ kind: EVENT_KIND_TRAP, value });
    const bytes = new Uint8Array(EVENT_HEADER_BYTES + capacity * EVENT_RECORD_BYTES);
    assert.deepEqual(ring.exportBatch(1, bytes), { status: EVENT_EXPORT_OK, requiredSize: bytes.length });
    const dv = new DataView(bytes.buffer);
    assert.equal(dv.getUint32(16, true), capacity);
    assert.equal(dv.getUint32(20, true), 4 - capacity);
    const values = Array.from({ length: capacity }, (_, i) => dv.getUint32(EVENT_HEADER_BYTES + i * EVENT_RECORD_BYTES + 20, true));
    assert.deepEqual(values, [1, 2, 3, 4].slice(-capacity));
    sys.destroy();
  }
});

test("TEST-OBS-11: saturated FBEO losses survive export and do not freeze the ring", () => {
  const ring = new RuntimeEventRing(2);
  const write = (value: number) => ring.record({ kind: EVENT_KIND_TRAP, value });
  const max = 0xffff_ffff;
  const batch = new Uint8Array(EVENT_HEADER_BYTES + 2 * EVENT_RECORD_BYTES);
  const view = new DataView(batch.buffer);
  function drain(expected: number[]): void {
    assert.equal(ring.exportBatch(1, batch).status, EVENT_EXPORT_OK);
    assert.equal(view.getUint32(16, true), expected.length);
    assert.equal(view.getUint32(20, true), max);
    assert.equal(ring.droppedCount, max);
    assert.equal(ring.pendingCount, 0);
    assert.deepEqual(expected.map((_, i) => view.getUint32(EVENT_HEADER_BYTES + i * EVENT_RECORD_BYTES + 20, true)), expected);
  }

  // Seed the lifetime total just below saturation without billions of writes.
  ring.droppedCount = max - 2;
  write(1);
  write(2);
  assert.equal(ring.droppedCount, max - 2);
  write(3);
  assert.equal(ring.droppedCount, max - 1);
  write(4);
  assert.equal(ring.droppedCount, max);
  write(5);
  assert.equal(ring.droppedCount, max);
  assert.equal(ring.exportBatch(1, batch.subarray(0, EVENT_HEADER_BYTES)).status, EVENT_EXPORT_BUFFER_TOO_SMALL);
  assert.equal(ring.pendingCount, 2);
  drain([4, 5]);
  drain([]);
  write(6);
  write(7);
  write(8);
  drain([7, 8]);
});

test("TEST-OBS-03/05/11: rejected batches preserve the newest records across repeated drains", () => {
  const max = 0xffff_ffff;
  for (const capacity of [1, 2, 4]) {
    for (const prior of [0, max - 2, max - 1, max]) {
      const ring = new RuntimeEventRing(capacity);
      ring.droppedCount = prior;
      let lost = prior;
      let sequence = 0;
      for (const count of [capacity, capacity + 1, 3 * capacity + 1, 0, capacity + 2]) {
        const events = Array.from({ length: count }, () => ++sequence);
        for (const value of events) ring.record({ kind: EVENT_KIND_TRAP, value });
        const expected = events.slice(-capacity);
        lost += count - expected.length;
        const requiredSize = EVENT_HEADER_BYTES + expected.length * EVENT_RECORD_BYTES;
        const batch = new Uint8Array(requiredSize).fill(0xa5);
        assert.deepEqual(ring.exportBatchWithHandle(false, 1, batch), { status: EVENT_EXPORT_INVALID_HANDLE, requiredSize: 0 });
        assert.deepEqual(ring.exportBatch(2, batch), { status: EVENT_EXPORT_UNSUPPORTED_VERSION, requiredSize: 0 });
        assert.deepEqual(ring.exportBatch(1, batch.subarray(1)), { status: EVENT_EXPORT_BUFFER_TOO_SMALL, requiredSize });
        assert.ok(batch.every(byte => byte === 0xa5));
        assert.equal(ring.pendingCount, expected.length);
        assert.deepEqual(ring.exportBatch(1, batch), { status: EVENT_EXPORT_OK, requiredSize });
        const view = new DataView(batch.buffer);
        assert.equal(view.getUint32(16, true), expected.length);
        assert.equal(view.getUint32(20, true), Math.min(max, lost));
        assert.deepEqual(expected.map((_, i) => view.getUint32(EVENT_HEADER_BYTES + i * EVENT_RECORD_BYTES + 20, true)), expected);
        assert.equal(ring.pendingCount, 0);
      }
    }
  }
});

test("TEST-OBS-06: a host call cannot consume the running guest's events", () => {
  const sys = createSystem({ mode: "interpreter", config: { features: observed } });
  const { eventRing, vsoc } = sys;
  assert.ok(eventRing);
  const signature = { params: [], results: [VALTYPE_I32] } as const;
  const bytes = new Uint8Array(256).fill(0xa5);
  sys.hostCalls.register("test", "probe", () => {
    assert.deepEqual(eventRing.exportBatch(1, bytes), { status: EVENT_EXPORT_NOT_AT_SAFE_POINT, requiredSize: 0 });
    assert.ok(bytes.every(byte => byte === 0xa5));
    return { kind: "ok", value: 42 };
  }, signature);
  const wasm = emitWasmModule({
    types: [signature], imports: [{ module: "test", name: "probe", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().call(0).bytes }],
  });
  assert.ok(vsoc.load(wasm).ok);
  assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [42] });
  assert.deepEqual(drainBoundaryEvents(eventRing).map(e => e.kind), [
    EVENT_KIND_MODULE_LOADED, EVENT_KIND_FUNCTION_ENTER, EVENT_KIND_HOST_CALL_ENTER,
    EVENT_KIND_HOST_CALL_EXIT, EVENT_KIND_FUNCTION_EXIT,
  ]);
  assert.equal(eventRing.pendingCount, 0);
  sys.destroy();
});

test("TEST-PROF-04: recursive calls count both spans and exclude child time once", () => {
  const report = aggregateProfileRecords([
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 1, tick32: 2 },
    { eventId: PROF_LOG_FUNCTION_ENTER, functionId: 2, callId: 2, tick32: 5 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 2, tick32: 9 },
    { eventId: PROF_LOG_FUNCTION_EXIT, functionId: 2, callId: 1, tick32: 12 },
  ]);
  assert.deepEqual(report.functions.view().find(2), { calls: 2, inclusiveTicks: 14n, selfTicks: 10n });
  assert.equal(report.edgeCounts.view().find(2 * 65536 + 2), 1);
  assert.equal(report.unmatchedExits, 0);
});

for (const mode of ["interpreter", "jit"] as const) {
  test(`TEST-OBS-08 / TEST-PROF-08: ring overflow and log capture preserve ${mode} execution`, () => {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      memory: { initialPages: 1 },
      globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
      functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().loop()
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end()
        .globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0)
        .i32Const(0).globalGet(0).i32Store().localGet(0).bytes }],
    });
    let hits: number | undefined;
    for (const enableObservability of [false, true]) {
      for (const enableProfiler of [false, true]) {
        let reads = 0;
        const sys = createSystem({
          mode, clock: () => { reads++; return 17n; },
          config: { features: { ...observed, enableObservability, enableProfiler },
            jitHotThreshold: 1, loopBackedgeYieldThreshold: 100, observabilityRingCapacity: 1 },
        });
        assert.ok(sys.vsoc.load(wasm).ok);
        for (let i = 0; i < 2; i++) {
          assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [0] });
          assert.equal(sys.vsoc.currentExecContext!.globals[0], i + 1);
          assert.deepEqual(sys.vsoc.currentMemory!.loadU32(0, 1), { ok: true, value: i + 1 });
        }
        assert.equal(!!sys.eventRing, enableObservability);
        if (sys.eventRing) {
          assert.equal(sys.eventRing.pendingCount, 1);
          assert.ok(sys.eventRing.droppedCount >= 4);
          assert.equal(reads, sys.eventRing.droppedCount + 1);
        } else {
          assert.equal(reads, enableProfiler ? 4 : 0);
        }
        if (mode === "jit") {
          assert.ok(sys.jit && sys.jit.stats.handlerEntries > 0);
          hits ??= sys.jit.stats.handlerEntries;
          assert.equal(sys.jit.stats.handlerEntries, hits);
        }
        sys.logger.flush();
        const logs = sys.printk.byteRecords.map(bytes => {
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
          assert.equal(bytes.length, 16);
          return { eventId: view.getUint32(0, true) >>> 8, functionId: view.getUint32(4, true),
            callId: view.getUint32(8, true), tick32: view.getUint32(12, true) };
        });
        assert.deepEqual(logs.map(r => r.eventId), enableProfiler ? [0x0501, 0x0502, 0x0501, 0x0502] : []);
        assert.ok(logs.every(r => r.tick32 === 17));
        const report = aggregateProfileRecords(logs);
        assert.equal(report.unmatchedExits, 0);
        assert.deepEqual(report.functions.view().find(0), enableProfiler ? { calls: 2, inclusiveTicks: 0n, selfTicks: 0n } : undefined);
        sys.destroy();
      }
    }
  });
}

test("TEST-CFG-20: Only the selected JIT composition requires settings and reserves the cache", () => {
  const cfg = DEFAULT_SYSTEM_CONFIG;
  const features = { ...cfg.features, enableJit: true };
  const raw = Object.fromEntries(Object.entries(cfg).filter(([key]) =>
    !key.startsWith("jit") && key !== "maxTraceInstructions"));
  assert.equal(parseSystemConfig(raw).jitNumBuffers, undefined);
  assert.throws(() => parseSystemConfig({ ...raw, features }), /Missing active JIT/);
  const config = { jitCachePageSize: 3000, jitBankEntryCapacity: 0 };
  createSystem({ mode: "interpreter", config });
  assert.throws(() => createSystem({ mode: "jit", config }));
  assert.throws(() => validateSystemConfig({ ...cfg, features, jitCachePageSize: 3000 }), /multiple/);
  const larger = { ...cfg, jitCacheBytes: 16384, jitCommonCodeBytes: 4096, jitBankSize: 4096 };
  validateSystemConfig(larger);
  assert.throws(() => validateSystemConfig({ ...larger, features }), /RAM subtotal 36207/);
});

test("TEST-OBS-12: imported backedges preserve the external yield sequence in both engines", () => {
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, config: { features: observed, jitHotThreshold: 1, loopBackedgeYieldThreshold: 3 } });
    const { vsoc, eventRing } = sys;
    assert.ok(eventRing);
    const signature = { params: [VALTYPE_I32], results: [VALTYPE_I32] } as const;
    const lib = emitWasmModule({
      types: [signature],
      functions: [{ typeIndex: 0, exportName: "loop", locals: [], body: new CodeBuilder().loop()
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(0).bytes }],
    });
    assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
    assert.ok(vsoc.load(emitWasmModule({
      types: [signature], imports: [{ module: "lib", name: "loop", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().localGet(0).call(0).bytes }],
    }), 1).ok);
    // Nine taken edges. Return twice, then consume the third threshold internally.
    const yields = () => drainBoundaryEvents(eventRing).filter(r => r.kind === EVENT_KIND_YIELD)
      .map(r => [r.module, r.pc, r.value]);
    for (const outcome of [() => vsoc.callExport("run", [10]), () => vsoc.resume()]) {
      const result = outcome();
      assert.equal(result.kind, "yield");
      assert.deepEqual([result.moduleId, result.pc, result.reason], [0, 3, 0]);
      assert.deepEqual(yields(), [[result.moduleId, result.pc, result.reason]]);
    }
    assert.deepEqual(vsoc.resume(100, true), { kind: "returned", values: [0] });
    assert.deepEqual(yields(), []);
    sys.destroy();
  }
});

test("TEST-VSOC-75: each stack tail independently gates callback entry without clobbering the caller", () => {
  const types = [
    { params: Array<typeof VALTYPE_I32>(5).fill(VALTYPE_I32), results: [VALTYPE_I32] },
    { params: [], results: [VALTYPE_I32] },
  ] as const;
  const globals = [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }] as const;
  const irq = { typeIndex: 0, locals: [], exportName: "irq", body: new CodeBuilder()
    .i64Const(1n).i64Const(2n).op(OP.DROP).op(OP.DROP).localGet(3).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes };
  const run = { typeIndex: 1, locals: [VALTYPE_I32] as const, exportName: "run",
    body: new CodeBuilder().i32Const(7).call(2).op(OP.I32_ADD).bytes };
  const leaf = { typeIndex: 1, locals: [], body: new CodeBuilder().i32Const(35).bytes };
  const imports = (module: string) => [{ module, name: "irq", kind: "func" as const, typeIndex: 0 }];
  for (const aliases of [0, 1, 2]) {
    for (const [maxCallDepth, localStackWords, operandStackWords, accept] of [
      [2, 6, 5, true], [1, 6, 5, false], [2, 5, 5, false], [2, 6, 4, false],
    ] as const) {
      const sys = createSystem({ mode: "interpreter", enableRpn: false,
        config: { maxCallDepth, localStackWords, operandStackWords, maxValueStack: 2 } });
      const { vsoc, coos } = sys;
      assert.ok(vsoc.load(emitWasmModule({ types, globals, functions: [irq, run, leaf] }), 1, { moduleName: "B" }).ok);
      const provider = vsoc.currentExecContext!;
      if (aliases === 2) {
        const relay = new Uint8Array([...emitWasmModule({ types, imports: imports("B"), functions: [] }),
          ...encodeSection(7, [1, ...encodeString("irq"), 0, 0])]);
        assert.ok(vsoc.load(relay, 1, { moduleName: "relay" }).ok);
      }
      if (aliases) assert.ok(vsoc.load(emitWasmModule({
        types, imports: imports(aliases === 2 ? "relay" : "B"), functions: [run, leaf],
      }), 1).ok);
      const ctx = vsoc.currentExecContext!;
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 0, ctx.mod).ok);
      assert.equal(vsoc.prepareExport("run"), null);
      assert.equal(vsoc.stepInstruction(), null);
      assert.equal(vsoc.stepInstruction(), null);
      assert.deepEqual([ctx.call_stack_pointer, ctx.local_stack_pointer, ctx.operand_stack_pointer], [1, 1, 1]);
      coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 9, payload1: 0 });
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(provider.globals[0], accept ? 9 : 0);
      assert.equal(vsoc.interruptDrops, accept ? 0 : 1);
      assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
      sys.destroy();
    }
  }
});

test("TEST-CFG-24: disabled diagnostics allocate no correlation stack and emit no events", async t => {
  const { NOOP_EVENT_SINK } = await import("../src/tier2_runtime/observability.ts");
  const discarded = t.mock.method(NOOP_EVENT_SINK, "record");
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().i32Const(42).bytes }],
  });
  for (let mask = 0; mask < 8; mask++) {
    let ticks = 0n;
    const features = { enableDebugger: !!(mask & 1), enableObservability: !!(mask & 2),
      enableProfiler: !!(mask & 4), enableJit: false };
    const sys = createSystem({ config: { features }, clock: () => ++ticks });
    try {
      assert.equal(!!sys.debugger, features.enableDebugger);
      assert.equal(!!sys.eventRing, features.enableObservability);
      assert.equal(!!sys.profiler, features.enableProfiler);
      const before = ticks;
      assert.ok(sys.vsoc.load(wasm).ok);
      assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
      const ctx = sys.vsoc.currentExecContext!;
      assert.equal(ctx.stacks.correlations?.byteLength, (mask & 6) ? 132 : undefined);
      assert.equal(ctx.eventCalls?.depth, (mask & 6) ? 0 : undefined);
      assert.equal(ctx.eventCalls?.ids, ctx.stacks.correlations);
      assert.equal(ticks - before, features.enableObservability ? 3n : features.enableProfiler ? 2n : 0n);
    } finally {
      sys.destroy();
    }
  }
  assert.equal(discarded.mock.callCount(), 0);
});
