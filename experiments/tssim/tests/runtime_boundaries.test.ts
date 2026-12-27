import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { VIRQ_DEVICE_BASE, VIRQ_NODE_ROOT, VIRQ_RET_HANDLED } from "../src/tier2_runtime/virq.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";
import {
  EVENT_EXPORT_NOT_AT_SAFE_POINT, EVENT_EXPORT_OK, EVENT_FLAG_JIT, EVENT_HEADER_BYTES, EVENT_RECORD_BYTES,
  EVENT_KIND_MODULE_LOADED, EVENT_KIND_FUNCTION_ENTER, EVENT_KIND_FUNCTION_EXIT, EVENT_KIND_HOST_CALL_ENTER,
  EVENT_KIND_HOST_CALL_EXIT, EVENT_KIND_JIT_ENTER, EVENT_KIND_JIT_EXIT, EVENT_KIND_TRAP, EVENT_KIND_YIELD,
  type RuntimeEventRing,
} from "../src/tier2_runtime/observability.ts";

const simple = emitWasmModule({
  types: [{ params: [], results: [] }], memory: { initialPages: 1 },
  functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().op(OP.NOP).bytes }],
});
const features = { enableJit: false, enableDebugger: false, enableProfiler: false, enableObservability: true };

function drain(ring: RuntimeEventRing) {
  const out = new Uint8Array(EVENT_HEADER_BYTES + ring.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(ring.exportBatch(1, out).status, EVENT_EXPORT_OK);
  const view = new DataView(out.buffer);
  const records = [];
  for (let p = EVENT_HEADER_BYTES; p < out.length; p += EVENT_RECORD_BYTES) {
    records.push({
      kind: view.getUint16(p, true), flags: view.getUint16(p + 2, true), fn: view.getUint32(p + 8, true),
      pc: view.getUint32(p + 12, true), corr: view.getUint32(p + 16, true),
    });
  }
  return records;
}

test("vIRQ events and function indices belong to the published guest", () => {
  const { vsoc, coos } = createSystem();
  const event = { vectorId: 257, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
  assert.ok(vsoc.load(simple).ok);
  assert.ok(vsoc.virq.register(257, 0));
  assert.ok(coos.notifyInterrupt(event));
  assert.equal(vsoc.load(simple.slice(0, 5)).ok, false);
  assert.equal(vsoc.virq.resolveHandler(event), 0);
  vsoc.deliverFromCoos(coos);
  assert.deepEqual(vsoc.currentExecContext!.last_interrupt_event, event);
  assert.ok(coos.notifyInterrupt(event));
  assert.ok(vsoc.load(simple).ok);
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 1);
  assert.equal(vsoc.virq.resolveHandler(event), null);
});

for (const change of ["replace", "fail", "destroy"] as const) {
  test(`TEST-VSOC-77: one waiter, two events at guest ${change}`, () => {
    const sys = createSystem();
    const { coos, vsoc } = sys;
    const binary = emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
      functions: [{ typeIndex: 0, locals: [], body: new CodeBuilder().localGet(2).globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes }],
    });
    const notify = (causeCode: number) => coos.notifyInterrupt({
      vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode, payload0: 0, payload1: 0,
    });
    assert.ok(vsoc.load(binary).ok);
    const old = vsoc.currentExecContext!;
    assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 0, old.mod).ok);
    const received: number[] = [];
    const task = coos.registerTask("wait", "runtime", () => {
      const ev = coos.waitInterrupt(VIRQ_DEVICE_BASE);
      if (!ev) return "blocked";
      received.push(ev.causeCode);
      return "done";
    });
    assert.ok(task.ok);
    coos.runUntilIdle();
    assert.ok(notify(1));
    assert.ok(notify(2));
    if (change === "destroy") vsoc.destroy();
    else assert.equal(vsoc.load(change === "fail" ? binary.slice(0, 5) : binary).ok, change === "replace");
    assert.deepEqual(received, []); // staging never runs the receiver
    assert.equal(coos.getTaskState(task.value), change === "fail" ? "blocked_irq" : "ready");
    assert.equal(coos.queuedInterrupts, change === "fail" ? 2 : 0);
    assert.equal(coos.interruptDrops, change === "fail" ? 0 : 1);
    if (change === "replace") {
      assert.notEqual(vsoc.currentExecContext, old);
      assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 0, vsoc.currentExecContext!.mod).ok);
    }
    coos.runUntilIdle();
    assert.deepEqual(received, [1]);
    if (change === "fail") {
      assert.equal(vsoc.currentExecContext, old);
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(old.globals[0], 2);
    } else if (change === "replace") {
      assert.equal(vsoc.deliverFromCoos(coos), 0);
      assert.equal(vsoc.currentExecContext!.globals[0], 0);
      assert.ok(notify(3));
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(vsoc.currentExecContext!.globals[0], 3);
    }
    sys.destroy();
  });
}

const call = emitWasmModule({
  types: [{ params: [], results: [] }],
  imports: [{ module: "test", name: "hook", kind: "func", typeIndex: 0 }],
  functions: [
    { typeIndex: 0, locals: [], body: new CodeBuilder().call(0).bytes },
    { typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().call(1).bytes },
  ],
});

for (const result of ["exit", "trap", "ok", "throw"] as const) {
  test(`TEST-OBS-02: nested host call pairs, outcome=${result}`, () => {
    const { vsoc, hostCalls, eventRing } = createSystem({ config: { features } });
    assert.ok(eventRing);
    hostCalls.register("test", "hook", () => {
      if (result === "throw") throw new Error("failed");
      if (result === "trap") return { kind: "trap", message: "failed" };
      if (result === "exit") return { kind: "exit", code: 7 };
      return { kind: "ok", value: 0 };
    });
    assert.ok(vsoc.load(call).ok);
    const out = vsoc.callExport("run");
    assert.equal(out.kind, result === "ok" ? "returned" : result === "exit" ? "exit" : "trap");
    const records = drain(eventRing);
    assert.deepEqual(records.map((r) => r.kind), [
      EVENT_KIND_MODULE_LOADED, EVENT_KIND_FUNCTION_ENTER, EVENT_KIND_FUNCTION_ENTER,
      EVENT_KIND_HOST_CALL_ENTER, EVENT_KIND_HOST_CALL_EXIT, ...(out.kind === "trap" ? [EVENT_KIND_TRAP] : []),
      EVENT_KIND_FUNCTION_EXIT, EVENT_KIND_FUNCTION_EXIT,
    ]);
    for (const [enter, exit] of [[1, -1], [2, -2], [3, 4]] as const) {
      assert.equal(records[enter]!.fn, 3 - enter);
      assert.equal(records[enter]!.fn, records.at(exit)!.fn);
      assert.notEqual(records[enter]!.corr, 0xffffffff);
      assert.equal(records[enter]!.corr, records.at(exit)!.corr);
    }
  });
}

test("a reentrant batch export during a host call must not consume events", () => {
  const { vsoc, hostCalls, eventRing } = createSystem({ config: { features } });
  assert.ok(eventRing);
  let status = -1;
  hostCalls.register("test", "hook", () => {
    status = eventRing.exportBatch(1, new Uint8Array(1024)).status;
    return { kind: "ok", value: 0 };
  });
  assert.ok(vsoc.load(call).ok);
  assert.equal(vsoc.callExport("run").kind, "returned");
  assert.equal(status, EVENT_EXPORT_NOT_AT_SAFE_POINT);
  assert.equal(drain(eventRing)[0]?.kind, EVENT_KIND_MODULE_LOADED);
});

test("JIT boundaries bracket real traces and preserve every yield", () => {
  const { vsoc, jit, eventRing } = createSystem({ mode: "jit", config: {
    features: { ...features, enableJit: true }, jitHotThreshold: 1, loopBackedgeYieldThreshold: 3,
  } });
  assert.ok(eventRing && jit);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, exportName: "run", locals: [], body: new CodeBuilder().loop()
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(0).bytes }],
  });
  assert.ok(vsoc.load(wasm).ok);
  let out = vsoc.callExport("run", [10]);
  for (let i = 0; i < 3; i++) {
    assert.equal(out.kind, "yield");
    out = vsoc.resume();
  }
  assert.deepEqual(out, { kind: "returned", values: [0] });
  const records = drain(eventRing);
  assert.ok(jit.stats.traceHits > 0);
  assert.equal(records.filter(r => r.kind === EVENT_KIND_YIELD).length, 3);
  const transitions = records.filter(r => r.kind === EVENT_KIND_JIT_ENTER || r.kind === EVENT_KIND_JIT_EXIT);
  assert.equal(transitions.length, jit.stats.traceHits * 2);
  for (const [n, r] of transitions.entries()) {
    assert.equal(r.kind, n % 2 === 0 ? EVENT_KIND_JIT_ENTER : EVENT_KIND_JIT_EXIT);
    assert.ok(r.flags & EVENT_FLAG_JIT);
    assert.equal(r.fn, 0);
    assert.notEqual(r.pc, 0xffffffff);
  }
});

for (const op of ["fd_read", "fd_write"]) {
  for (const invalid of ["count", "second iovec"]) {
    test(`WASI ${op}: reject invalid ${invalid} before any I/O, then retry`, () => {
      const { vsoc, hostCalls, hal } = createSystem({ config: { maxHalBuffers: 1 } });
      assert.ok(vsoc.load(simple).ok);
      const memory = vsoc.currentMemory!;
      const bytes = memory.rawBytes();
      const view = new DataView(bytes.buffer);
      hal.setStdin(Uint8Array.of(65, 66, 67, 68));
      bytes.set([32,0,0,0,1,0,0,0,33,0,0,0,1,0,0,0], 0);
      bytes.set([88,89], 32);
      if (invalid !== "count") view.setUint32(8, 65536, true);
      const invoke = (ptr: number) => hostCalls.invoke("wasi_snapshot_preview1", op,
        [op === "fd_read" ? 0 : 1, 0, 2, ptr], memory);
      assert.deepEqual(invoke(invalid === "count" ? 65535 : 16), { ok: true, value: { kind: "ok", value: 21 } });
      assert.equal(hal.getStdoutText(), "");
      assert.deepEqual([...bytes.slice(32, 34)], [88,89]);
      view.setUint32(8, 33, true);
      assert.deepEqual(invoke(16), { ok: true, value: { kind: "ok", value: 0 } });
      assert.equal(view.getUint32(16, true), 2);
      if (op === "fd_read") assert.deepEqual([...bytes.slice(32, 34)], [65,66]);
      else assert.equal(hal.getStdoutText(), "XY");
    });
  }
}

test("TEST-OBS-02: JIT abort closes its span before trap and frame unwind", () => {
  const divWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "div_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(2).i32Const(100).localGet(1).op(OP.I32_DIV_S).op(OP.I32_ADD).localSet(2)
          .localGet(1).i32Const(1).op(OP.I32_SUB).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
  const { vsoc, eventRing } = createSystem({ mode: "jit", config: {
    features: { ...features, enableJit: true }, jitHotThreshold: 2,
  } });
  assert.ok(eventRing && vsoc.load(divWasm).ok);
  const out = vsoc.callExport("div_loop", [5, 2]);
  assert.ok(out.kind === "trap");
  const tail = drain(eventRing).slice(-4);
  assert.deepEqual(tail.map(r => r.kind), [
    EVENT_KIND_JIT_ENTER, EVENT_KIND_JIT_EXIT, EVENT_KIND_TRAP, EVENT_KIND_FUNCTION_EXIT,
  ]);
  assert.equal(tail[1]!.pc, out.pc);
  assert.equal(tail[2]!.pc, out.pc);
});

test("fd_read uses the validated descriptors even if input overwrites the iovec table", () => {
  const { vsoc, hostCalls, hal } = createSystem();
  assert.ok(vsoc.load(simple).ok);
  const memory = vsoc.currentMemory!;
  const bytes = memory.rawBytes();
  bytes.set([8,0,0,0,1,0,0,0,32,0,0,0,1,0,0,0]);
  hal.setStdin(Uint8Array.of(65, 66));
  const result = hostCalls.invoke("wasi_snapshot_preview1", "fd_read", [0, 0, 2, 16], memory);
  assert.deepEqual(result, { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual([bytes[8], bytes[32], bytes[65]], [65, 66, 0]);
});
