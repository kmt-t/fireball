import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { IPC_RESPONSE_PENDING } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { SystemService } from "../src/tier1_interface/service.ts";
import {
  EVENT_EXPORT_OK, EVENT_HEADER_BYTES, EVENT_RECORD_BYTES, EVENT_KIND_MODULE_LOADED, EVENT_KIND_TRAP,
  EVENT_KIND_FUNCTION_ENTER, EVENT_KIND_FUNCTION_EXIT,
} from "../src/tier2_runtime/observability.ts";
import { aggregateProfileRecords, PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT, type ProfileLogRecord } from "../src/tier3_plugins/profiler.ts";
import { VIRQ_DEVICE_BASE } from "../src/tier2_runtime/virq.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

const valid = emitWasmModule({
  types: [{ params: [], results: [VALTYPE_I32] }],
  memory: { initialPages: 1 },
  functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(42).bytes }],
});
// (module (func $s unreachable) (func (export "f")) (start $s))
const badStart = Buffer.from("0061736d010000000104016000000303020000070501016600010801000a08020300000b02000b", "hex");

for (const mode of ["interpreter", "jit", "debug"] as const) {
  for (const bad of [badStart, valid.slice(0, 5)]) {
    test(`prepare: ${mode} rejects ${bad === badStart ? "start trap" : "truncated replacement"} and recovers`, () => {
      const { vsoc } = createSystem({ mode });
      const error = bad === badStart ? WebAssembly.RuntimeError : WebAssembly.CompileError;
      assert.throws(() => new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bad))), error);
      assert.equal(vsoc.load(bad).ok, false);
      assert.equal(vsoc.executionState, "trapped");
      assert.equal(vsoc.callExport("f").kind, "trap");
      assert.equal(vsoc.currentExecContext, null);
      assert.equal(vsoc.currentMemory, null);
      assert.equal(vsoc.resume().kind, "trap");
      assert.equal(vsoc.stepInstruction()?.kind, "trap");
      assert.ok(vsoc.load(valid).ok);
      const previous = vsoc.currentExecContext;
      const event = { vectorId: 257, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
      assert.ok(vsoc.virq.register(257, 0));
      assert.ok(vsoc.dispatchInterruptEvent(event));
      assert.equal(vsoc.load(bad).ok, false);
      assert.ok(vsoc.currentExecContext === previous);
      assert.equal(vsoc.virq.resolveHandler(event), 0);
      assert.deepEqual(vsoc.drainVirq(), [event]);
      assert.deepEqual(vsoc.callExport("f"), { kind: "returned", values: [42] });
    });
  }
}

test("IPC reply: invalid suffix preserves ownership and mapping and pending status until retry", () => {
  const { coos, ipc, memory, vsoc } = createSystem({ config: { maxKvPairsPerMessage: 2 } });
  const client = coos.registerTask("client", "runtime", () => "yield");
  const server = coos.registerTask("uart", "hal_uart", () => "yield");
  assert.ok(client.ok && server.ok);
  const a = client.value, b = server.value;
  assert.ok(vsoc.load(valid, a).ok);
  const ram = vsoc.currentMemory!;
  assert.equal(ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
  const block = memory.allocateShared(a, 64);
  const other = memory.allocateShared(a, 64);
  assert.ok(block.ok && other.ok);
  const handle = block.value.handle;
  const base = 0xe0000000;
  assert.ok(ram.storeU8(base, 17, a).ok);
  const entry = { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle };
  assert.ok(coos.runAsTask(a, () => ipc.sendMessage(3, [entry])).ok);
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.equal(ram.loadU8(base, a).ok, false);
  const recv = coos.runAsTask(b, () => ipc.receiveMessage(3));
  assert.ok(recv.ok);
  const msg = recv.value;
  const receivedEntry = coos.runAsTask(b, () => msg.entries.at(0));
  assert.deepEqual(ram.loadU8(base, b), { ok: true, value: 17 });
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2, value: other.value.handle }));
  const reply = () => coos.runAsTask(b, () => ipc.replyMessage(msg, 0));
  assert.equal(reply(), "err_invalid_ownership");
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(memory.readSharedOwner(other.value.handle), a);
  assert.ok(ram.storeU8(base, 23, b).ok);
  coos.runAsTask(b, () => msg.entries.pop());
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2 }));
  assert.equal(reply(), "err_invalid_ownership");
  assert.equal(memory.readSharedOwner(handle), b);
  coos.runAsTask(b, () => msg.entries.pop());
  const extra = memory.allocateShared(b, 64);
  assert.ok(extra.ok);
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2, value: extra.value.handle }));
  coos.runAsTask(b, () => msg.entries.push({ typeScope: 1, keyId: 3, value: 42 }));
  assert.equal(reply(), "err_message_too_large");
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(memory.readSharedOwner(extra.value.handle), b);
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  coos.runAsTask(b, () => {
    msg.entries.pop();
    msg.entries.pop();
    msg.entries.pop();
    msg.entries.push(receivedEntry);
    msg.entries.push({ ...receivedEntry, keyId: 2, value: extra.value.handle });
  });
  assert.equal(reply(), "success");
  assert.equal(memory.readSharedOwner(extra.value.handle), a);
  assert.equal(msg.responseCode, 0);
  assert.equal(memory.readSharedOwner(handle), a);
  assert.equal(ram.loadU8(base, b).ok, false);
  assert.deepEqual(ram.loadU8(base, a), { ok: true, value: 23 });
});

test("service harness: failed prepare is dropped once, peer guest stays callable", () => {
  const svc = new SystemService("loader");
  const peer = createSystem().vsoc;
  const guest = createSystem().vsoc;
  assert.ok(svc.start().ok && peer.load(valid).ok);
  const attempts: number[] = [];
  const submit = (id: number, bytes: Uint8Array) => svc.handleRequest(id, () => {
    attempts.push(id);
    return guest.load(bytes).ok ? { ok: true, value: id } : { ok: false, error: "faulted" };
  });
  assert.equal(submit(1, badStart).ok, false);
  assert.equal(submit(2, valid).ok, false);
  assert.deepEqual(peer.callExport("f"), { kind: "returned", values: [42] });
  assert.equal(svc.restart(), 1);
  assert.equal(svc.restart(), null);
  assert.ok(submit(3, valid).ok);
  assert.deepEqual(attempts, [1, 3]);
});

const writeLoop = emitWasmModule({
  types: [
    { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    { params: [VALTYPE_I32], results: [VALTYPE_I32] },
  ],
  imports: [{ module: "wasi_snapshot_preview1", name: "fd_write", kind: "func", typeIndex: 0 }],
  memory: { initialPages: 1 },
  functions: [{ typeIndex: 1, locals: [], exportName: "run", body: new CodeBuilder()
    .loop().i32Const(1).localGet(0).i32Const(1).i32Const(16).call(0)
    .op(OP.I32_EQZ).localGet(0).op(OP.I32_EQZ).op(OP.I32_AND)
    .i32Const(8).localSet(0).brIf(0).end()
    .i32Const(16).op(OP.I32_LOAD).raw([2, 0]).bytes }],
});

test("manual COOS to vSoC handoff at yield preserves queue order and WASI output", () => {
  const { coos, vsoc, hal, printk } = createSystem({
    config: { loopBackedgeYieldThreshold: 1, interruptQueueCapacity: 2 },
  });
  assert.ok(vsoc.load(writeLoop).ok);
  const ram = vsoc.currentMemory!;
  ram.rawBytes().set([24, 0, 0, 0, 1, 0, 0, 0, 25, 0, 0, 0, 2, 0, 0, 0]);
  ram.rawBytes().set([65, 66, 67], 24);
  const events = [1, 2].map((i) => ({ vectorId: VIRQ_DEVICE_BASE + i, sourceId: i, causeCode: 3, payload0: 4, payload1: 5 }));
  assert.ok(vsoc.virq.register(VIRQ_DEVICE_BASE, 7));
  assert.ok(vsoc.virq.register(VIRQ_DEVICE_BASE + 1, 8));
  for (const event of events) assert.ok(coos.notifyInterrupt({ ...event }));
  const rejected = { vectorId: VIRQ_DEVICE_BASE + 3, sourceId: 3, causeCode: 3, payload0: 4, payload1: 5 };
  assert.equal(coos.notifyInterrupt(rejected), false);
  assert.equal(printk.byteRecords.length, 1);
  assert.equal(
    printk.decodedLines[0],
    `[WARN] COOS: irq queue overflow dropped (vector=${rejected.vectorId}, dropped_total=1)\n`,
  );
  assert.deepEqual(vsoc.drainVirq(), []);
  assert.equal(vsoc.callExport("run", [0]).kind, "yield");
  assert.equal(hal.getStdoutText(), "A");
  const stopped = vsoc.lastOutcome;
  assert.equal(vsoc.load(badStart).ok, false);
  assert.equal(vsoc.lastOutcome, stopped);
  assert.ok(vsoc.currentMemory === ram);
  for (const event of coos.drainInterrupts()) assert.ok(vsoc.dispatchInterruptEvent(event));
  const delivered = vsoc.drainVirq();
  assert.deepEqual(delivered, events);
  assert.deepEqual(delivered.map((event) => vsoc.virq.resolveHandler(event)), [8, 7]);
  assert.deepEqual(coos.drainInterrupts(), []);
  assert.deepEqual(vsoc.drainVirq(), []);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [2] });
  assert.equal(hal.getStdoutText(), "ABC");
});

test("observability: failed start records a trap but publishes no module", () => {
  const { vsoc, eventRing } = createSystem({
    config: { features: { enableObservability: true, enableProfiler: false, enableDebugger: false, enableJit: false } },
  });
  assert.ok(eventRing);
  assert.equal(vsoc.load(badStart).ok, false);
  assert.equal(vsoc.lastOutcome?.kind, "trap");
  assert.ok(vsoc.load(valid).ok);
  assert.equal(vsoc.lastOutcome, null);
  const batch = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(eventRing.exportBatch(1, batch).status, EVENT_EXPORT_OK);
  const view = new DataView(batch.buffer);
  const events: number[] = [];
  for (let offset = EVENT_HEADER_BYTES; offset < batch.length; offset += EVENT_RECORD_BYTES) {
    events.push(view.getUint16(offset, true));
  }
  assert.deepEqual(events.filter((id) => id === EVENT_KIND_TRAP || id === EVENT_KIND_MODULE_LOADED),
    [EVENT_KIND_TRAP, EVENT_KIND_MODULE_LOADED]);
});

test("WASI invalid first iovec leaves output and count intact and releases the only HAL buffer", () => {
  const { vsoc, hal } = createSystem({ config: { maxHalBuffers: 1 } });
  assert.ok(vsoc.load(writeLoop).ok);
  const bytes = vsoc.currentMemory!.rawBytes();
  bytes.set([255, 255, 0, 0, 2, 0, 0, 0], 8);
  bytes[16] = 99;
  assert.deepEqual(vsoc.callExport("run", [8]), { kind: "returned", values: [99] });
  assert.equal(hal.getStdoutText(), "");
  bytes.set([24, 0, 0, 0], 8);
  bytes.set([79, 75], 24);
  assert.deepEqual(vsoc.callExport("run", [8]), { kind: "returned", values: [2] });
  assert.equal(hal.getStdoutText(), "OK");
});

// Same module as badStart, but the start body contains nop instead of unreachable.
const goodStart = Buffer.from("0061736d010000000104016000000303020000070501016600010801000a08020300010b02000b", "hex");

for (const ring of [false, true]) {
  for (const success of [false, true]) {
    test(`TEST-PROF-09: separate start from open guest frame, ring=${ring} success=${success}`, () => {
      const logs: ProfileLogRecord[] = [];
      const { vsoc, eventRing } = createSystem({
        logger: { logEvent: (_, eventId, functionId, callId, tick32) =>
          logs.push({ eventId, functionId, callId, tick32 }) },
        config: { features: {
          enableJit: false, enableDebugger: false, enableProfiler: true, enableObservability: ring,
        } },
      });
      assert.ok(vsoc.load(valid).ok);
      assert.equal(vsoc.prepareExport("f"), null);
      assert.equal(vsoc.load(success ? goodStart : badStart).ok, success);
      if (success) {
        assert.deepEqual(vsoc.callExport("f"), { kind: "returned", values: [] });
      } else {
        assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
      }
      const profile = aggregateProfileRecords(logs);
      assert.equal(profile.edgeCounts.size, 0, "no recursion or parent across guests");
      assert.equal(profile.unmatchedExits, 0);
      assert.equal(profile.functions.find(0)?.calls, 1);
      const expected = [[PROF_LOG_FUNCTION_ENTER, 0, 1], [PROF_LOG_FUNCTION_EXIT, 0, 1]];
      if (success) expected.push([PROF_LOG_FUNCTION_ENTER, 1, 2], [PROF_LOG_FUNCTION_EXIT, 1, 2]);
      assert.deepEqual(logs.map(r => [r.eventId, r.functionId, r.callId]), expected);
      if (!ring) return assert.equal(eventRing, null);
      assert.ok(eventRing);
      const out = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
      assert.equal(eventRing.exportBatch(1, out).status, EVENT_EXPORT_OK);
      const view = new DataView(out.buffer);
      const candidate: number[] = [], published: number[] = [];
      for (let i = EVENT_HEADER_BYTES; i < out.length; i += EVENT_RECORD_BYTES) {
        const target = view.getUint32(i + 4, true) === 0xffffffff ? candidate : published;
        const kind = view.getUint16(i, true);
        if (target === published && kind === EVENT_KIND_FUNCTION_EXIT && published.length === 2) {
          assert.equal(view.getUint32(i + 20, true), success ? 0xffffffff : 0);
        }
        target.push(kind);
      }
      const enter = EVENT_KIND_FUNCTION_ENTER, exit = EVENT_KIND_FUNCTION_EXIT, load = EVENT_KIND_MODULE_LOADED;
      assert.deepEqual(candidate, success ? [enter, exit] : [enter, EVENT_KIND_TRAP, exit]);
      assert.deepEqual(published, success ? [load, enter, exit, load, enter, exit] : [load, enter, exit]);
    });
  }
}

test("TEST-PROF-09: failed replacement preserves genuine parent edges and the exact resumed trace", () => {
  const nested = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().op(OP.NOP).bytes },
      { typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes },
    ],
  });
  function trace(replace: boolean) {
    const logs: ProfileLogRecord[] = [];
    const { vsoc } = createSystem({
      logger: { logEvent: (_, eventId, functionId, callId, tick32) =>
        logs.push({ eventId, functionId, callId, tick32 }) },
      config: { features: {
        enableJit: false, enableDebugger: false, enableProfiler: true, enableObservability: true,
      } },
    });
    assert.ok(vsoc.load(nested).ok);
    assert.equal(vsoc.prepareExport("run"), null);
    assert.equal(vsoc.stepInstruction(), null);
    assert.deepEqual(logs.map(r => r.functionId), [1, 0]);
    if (replace) assert.equal(vsoc.load(badStart).ok, false);
    assert.equal(vsoc.resume().kind, "returned");
    const report = aggregateProfileRecords(logs);
    assert.equal(report.edgeCounts.size, 1);
    assert.equal(report.edgeCounts.find(1 << 16), 1);
    assert.equal(report.unmatchedExits, 0);
    return logs.map(r => [r.eventId, r.functionId, r.callId]);
  }
  assert.deepEqual(trace(true), trace(false));
});
