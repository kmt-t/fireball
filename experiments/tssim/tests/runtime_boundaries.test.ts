import assert from "node:assert/strict";
import test from "node:test";
import { HostCallBridge } from "../src/tier2_runtime/syscall.ts";
import { registerWasiPreview1 } from "../src/tier3_platform/wasi_preview1.ts";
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
  assert.ok(jit.stats.handlerEntries > 0);
  assert.equal(records.filter(r => r.kind === EVENT_KIND_YIELD).length, 3);
  const transitions = records.filter(r => r.kind === EVENT_KIND_JIT_ENTER || r.kind === EVENT_KIND_JIT_EXIT);
  assert.equal(transitions.length, jit.stats.handlerEntries * 2);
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
      const { vsoc, hostCalls, hal, coos } = createSystem({ config: { maxHalBuffers: 1 } });
      assert.ok(vsoc.load(simple).ok);
      const memory = vsoc.currentMemory!;
      const bytes = memory.rawBytes();
      const view = new DataView(bytes.buffer);
      hal.setStdin(Uint8Array.of(65, 66, 67, 68));
      bytes.set([32,0,0,0,1,0,0,0,33,0,0,0,1,0,0,0], 0);
      bytes.set([88,89], 32);
      if (invalid !== "count") view.setUint32(8, 65536, true);
      const actor = coos.registerTask("io", "runtime", () => "yield");
      assert.ok(actor.ok);
      const invoke = (ptr: number) => coos.runAsTask(actor.value, () => hostCalls.invoke("wasi_snapshot_preview1", op,
        [op === "fd_read" ? 0 : 1, 0, 2, ptr], memory, actor.value));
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

test("fd_read rejects table overlap before consuming input and accepts touching ranges", () => {
  const { vsoc, hostCalls, hal, coos } = createSystem();
  assert.ok(vsoc.load(simple).ok);
  const memory = vsoc.currentMemory!;
  const bytes = memory.rawBytes();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  const invoke = (fd: number, count: number, out: number) => coos.runAsTask(actor.value, () =>
    hostCalls.invoke("wasi_snapshot_preview1", fd === 0 ? "fd_read" : "fd_write",
      [fd, 32, count, out], memory, actor.value));
  const success = { ok: true, value: { kind: "ok", value: 0 } };
  hal.setStdin(Uint8Array.of(65, 66));
  bytes[16] = 99;
  for (const words of [[40, 1, 64, 1], [64, 1, 31, 2], [64, 1, 47, 2], [64, 1, 32, 1]]) {
    words.forEach((word, i) => view.setUint32(32 + 4 * i, word, true));
    const before = bytes.slice();
    assert.deepEqual(invoke(0, 2, 16), { ok: true, value: { kind: "ok", value: 21 } });
    assert.deepEqual(bytes, before);
  }
  // The count may overwrite the second descriptor only after both transfers.
  [31, 1, 48, 1].forEach((word, i) => view.setUint32(32 + 4 * i, word, true));
  assert.deepEqual(invoke(0, 2, 40), success);
  assert.deepEqual([bytes[31], bytes[48], view.getUint32(40, true)], [65, 66, 2]);
  view.setUint32(32, 33, true);
  view.setUint32(36, 0, true);
  assert.deepEqual(invoke(0, 1, 16), success);
  assert.equal(view.getUint32(16, true), 0);
  view.setUint32(32, 32, true);
  view.setUint32(36, 8, true);
  const expected = String.fromCharCode(...bytes.subarray(32, 40));
  assert.deepEqual(invoke(1, 1, 32), success);
  assert.equal(hal.getStdoutText(), expected);
  assert.equal(view.getUint32(32, true), 8);

  // Destinations may overlap one another. The second read is short.
  hal.setStdin(Uint8Array.of(88, 89, 90));
  [64, 2, 65, 2].forEach((word, i) => view.setUint32(32 + 4 * i, word, true));
  assert.deepEqual(invoke(0, 2, 16), success);
  assert.deepEqual([bytes[64], bytes[65], bytes[66], view.getUint32(16, true)], [88, 90, 0, 3]);
});

test("TEST-SYS-80/81: standard stream fdstat is fixed even for same-value requests", () => {
  const { vsoc, hostCalls, coos } = createSystem();
  assert.ok(vsoc.load(simple).ok);
  const memory = vsoc.currentMemory!;
  const bytes = memory.rawBytes();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  const invoke = (module: string, name: string, args: number[]) => coos.runAsTask(actor.value,
    () => hostCalls.invoke(module, name, args, memory, actor.value));
  const success = { ok: true, value: { kind: "ok", value: 0 } };
  for (const [fd, expectedFlags, rights] of [[0, 4, 2n], [1, 0, 64n], [2, 0, 64n]] as const) {
    const checkStat = () => {
      bytes.fill(0xff, 80, 104);
      assert.deepEqual(invoke("wasi_snapshot_preview1", "fd_fdstat_get", [fd, 80]), success);
      assert.equal(view.getUint8(80), 2);
      assert.equal(view.getUint16(82, true), expectedFlags);
      assert.equal(view.getBigUint64(88, true), rights);
      assert.equal(view.getBigUint64(96, true), 0n);
    };
    checkStat();
    for (const flags of [0, 4, 0xffff]) {
      const before = bytes.slice();
      assert.deepEqual(invoke("wasi_snapshot_preview1", "fd_fdstat_set_flags", [fd, flags]),
        { ok: true, value: { kind: "ok", value: 76 } });
      assert.deepEqual(bytes, before);
      checkStat();
    }
  }
  for (const fd of [-1, 3]) {
    assert.deepEqual(invoke("wasi_snapshot_preview1", "fd_fdstat_set_flags", [fd, 4]),
      { ok: true, value: { kind: "ok", value: 8 } });
  }
});

test("TEST-SYS-81: nonblocking fd_read preserves an aliased nread on AGAIN across both entry points", () => {
  const { vsoc, hostCalls, hal, coos } = createSystem();
  assert.ok(vsoc.load(simple).ok);
  const memory = vsoc.currentMemory!;
  const bytes = memory.rawBytes();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  const invoke = (module: string, name: string, args: number[]) => coos.runAsTask(actor.value,
    () => hostCalls.invoke(module, name, args, memory, actor.value));
  const success = { ok: true, value: { kind: "ok", value: 0 } };
  for (const raw of [false, true]) {
    const read = (count: number, out: number) => raw
      ? invoke("fireball", "fireball_call", [0x81, 0, 32, count, out])
      : invoke("wasi_snapshot_preview1", "fd_read", [0, 32, count, out]);
    [64, 0, 64, 2].forEach((word, i) => view.setUint32(32 + 4 * i, word, true));
    hal.setStdin(Uint8Array.of(65), false);
    for (const count of [0, 1]) {
      view.setUint32(16, 99, true);
      assert.deepEqual(read(count, 16), success);
      assert.equal(view.getUint32(16, true), 0);
    }
    assert.deepEqual(read(2, 16), success);
    assert.deepEqual([bytes[64], view.getUint32(16, true)], [65, 1]);
    const before = bytes.slice();
    assert.deepEqual(read(2, 40), { ok: true, value: { kind: "ok", value: 6 } });
    assert.deepEqual(bytes, before);
    hal.setStdin(Uint8Array.of(66, 67), false);
    assert.deepEqual(read(2, 40), success);
    assert.deepEqual([bytes[64], bytes[65], view.getUint32(40, true)], [66, 67, 2]);
    hal.setStdin(new Uint8Array(), true);
    assert.deepEqual(read(2, 16), success);
    assert.equal(view.getUint32(16, true), 0);
  }
});

test("TEST-SYS-82: close affects only the guest descriptor, before RAM or device access", () => {
  const sys = createSystem({ config: { maxModules: 2 } });
  const { vsoc, coos, hostCalls, hal, printk } = sys;
  assert.ok(vsoc.load(simple, undefined, { moduleName: "A" }).ok);
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  const invoke = (name: string, args: (number | bigint)[]) => coos.runAsTask(actor.value, () =>
    hostCalls.invoke(name === "fireball_call" ? "fireball" : "wasi_snapshot_preview1",
      name, args, vsoc.currentMemory!, actor.value));
  const ok = { ok: true, value: { kind: "ok", value: 0 } };
  const bad = { ok: true, value: { kind: "ok", value: 8 } };
  hal.setStdin(Uint8Array.of(65));
  const held = coos.runAsTask(actor.value, () => hal.mapBuffer(0, "tx"));
  assert.ok(held.ok);
  const bytes = vsoc.currentMemory!.rawBytes();
  bytes.set([32, 0, 0, 0, 1, 0, 0, 0]);
  bytes[32] = 88;
  for (const fd of [1, 0, 2]) {
    const before = bytes.slice();
    const close = () => invoke("fd_close", [fd]);
    const rawClose = () => invoke("fireball_call", [0x82, fd]);
    assert.deepEqual(fd === 0 ? close() : rawClose(), ok);
    assert.deepEqual(fd === 0 ? rawClose() : close(), bad);
    assert.deepEqual(invoke("fd_fdstat_get", [fd, 0xffffffff]), bad);
    assert.deepEqual(invoke("fd_fdstat_set_flags", [fd, 0]), bad);
    assert.deepEqual(invoke("fd_seek", [fd, 0n, 0, 16]), bad);
    assert.deepEqual(invoke(fd === 0 ? "fd_read" : "fd_write", [fd, 0, 1, 16]), bad);
    assert.deepEqual(invoke("fireball_call", [fd === 0 ? 0x81 : 0x80, fd, 0, 1, 16]), bad);
    assert.deepEqual(bytes, before);
    if (fd !== 2) assert.deepEqual(invoke("fd_fdstat_get", [2, 48]), ok);
  }
  assert.ok(coos.runAsTask(actor.value, () => hal.unmapBuffer(held.value.handle)).ok);
  assert.equal(hal.isStdinEof(), false);
  assert.equal(hal.getStdoutText(), "");
  assert.equal(printk.getRawText(), "");
  assert.ok(vsoc.load(simple, undefined, { moduleName: "B" }).ok);
  for (const fd of [0, 1, 2]) assert.deepEqual(invoke("fd_fdstat_get", [fd, 48]), bad);
  sys.destroy();
});

test("TEST-INT-103: only granted file operations move a cursor or change bytes", () => {
  const bytes = Uint8Array.of(65, 66);
  const sys = createSystem({ wasiFiles: [{ bytes, access: "read" }, { bytes, access: "write" }] });
  assert.ok(sys.vsoc.load(simple).ok);
  const mem = sys.vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  const check = (name: string, args: (number | bigint)[], errno: number) =>
    assert.deepEqual(sys.hostCalls.invoke(name === "fireball_call" ? "fireball" : "wasi_snapshot_preview1",
      name, args, mem, 1), { ok: true, value: { kind: "ok", value: errno } });
  ram.set([32,0,0,0,3,0,0,0,255,255,255,255,1,0,0,0]);
  ram.set([88,89,90], 32);
  ram[16] = 99;
  const before = ram.slice();
  check("path_open", [3,0,0,0,0,0n,0n,0,16], 58);
  check("fd_write", [3,0,1,16], 76);
  check("fd_read", [4,0,1,16], 76);
  check("fd_fdstat_set_flags", [3,4], 76);
  check("fd_read", [5,0,1,16], 8);
  check("fd_seek", [3,-1n,0,16], 28);
  check("fd_seek", [3,1n,2,16], 28);
  check("fd_seek", [3,0n,3,16], 28);
  check("fd_seek", [3,1n,0,65532], 21);
  check("fd_write", [4,0,2,16], 21);
  check("fd_read", [3,0,2,16], 21);
  assert.deepEqual(ram, before);
  assert.deepEqual([...bytes], [65,66]);
  check("fd_fdstat_get", [3,64], 0);
  assert.equal(ram[64], 4);
  assert.equal(view.getBigUint64(72, true), 38n);
  check("fireball_call", [0x80,4,0,1,16], 0);
  assert.deepEqual([...bytes], [88,89]);
  assert.equal(ram[16], 2);
  check("fd_write", [4,0,1,16], 51);
  assert.equal(ram[16], 2);
  check("fireball_call", [0x82,4], 0);
  check("fd_seek", [4,0n,0,16], 8);
  ram[32] = 0;
  check("fireball_call", [0x81,3,0,1,16], 0);
  assert.deepEqual([ram[32], ram[33], ram[16]], [88,89,2]);
  check("fd_read", [3,0,1,16], 0);
  assert.equal(ram[16], 0);
  sys.destroy();
});

test("TEST-INT-103: no implicit files, reboot renews the loan without resetting host storage", () => {
  const empty = createSystem();
  assert.ok(empty.vsoc.load(simple).ok);
  for (const name of ["fd_read", "fd_write", "fd_close", "fd_seek", "fd_fdstat_get"]) {
    assert.deepEqual(empty.hostCalls.invoke("wasi_snapshot_preview1", name, [3, 0, 0, 0], empty.vsoc.currentMemory!, 1),
      { ok: true, value: { kind: "ok", value: 8 } });
  }
  empty.destroy();

  const bytes = Uint8Array.of(65, 66);
  const sys = createSystem({ wasiFiles: [{ bytes, access: "read-write" }],
    guestBoot: { load: rt => rt.load(simple).ok, entry: "run" } });
  sys.coos.runUntilIdle(10);
  const invoke = (name: string, args: number[]) => sys.hostCalls.invoke("wasi_snapshot_preview1",
    name, args, sys.vsoc.currentMemory!, 1);
  const success = { ok: true, value: { kind: "ok", value: 0 } };
  const ram = sys.vsoc.currentMemory!.rawBytes();
  ram.set([32,0,0,0,1,0,0,0]);
  ram[32] = 88;
  assert.deepEqual(invoke("fd_write", [3,0,1,16]), success);
  assert.deepEqual(invoke("fd_close", [3]), success);
  assert.deepEqual(invoke("fd_read", [3,0,1,16]), { ok: true, value: { kind: "ok", value: 8 } });
  assert.ok(sys.vsoc.reset());
  sys.coos.runUntilIdle(10);
  const fresh = sys.vsoc.currentMemory!.rawBytes();
  fresh.set([32,0,0,0,2,0,0,0]);
  assert.deepEqual(invoke("fd_read", [3,0,1,16]), success);
  assert.deepEqual([fresh[32], fresh[33], fresh[16]], [88,66,2]);
  sys.destroy();
});

test("TEST-INT-103: positioned I/O validates grants, full u64 offsets and all vectors before transfer", () => {
  const bytes = Uint8Array.of(65, 66);
  const sys = createSystem({ wasiFiles: [{ bytes, access: "read" }, { bytes, access: "write" }] });
  assert.ok(sys.vsoc.load(simple).ok);
  const mem = sys.vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  const check = (name: string, args: (number | bigint)[], errno: number) =>
    assert.deepEqual(sys.hostCalls.invoke("wasi_snapshot_preview1", name, args, mem, 1),
      { ok: true, value: { kind: "ok", value: errno } });
  [32,2,65535,2,16,1].forEach((x,i) => view.setUint32(i * 4, x, true));
  ram[32] = 90;
  check("fd_seek", [3,1n,0,48], 0);
  check("fd_seek", [4,1n,0,48], 0);
  const before = ram.slice();
  check("fd_pread", [4,0,1,0n,24], 76);
  check("fd_pwrite", [3,0,1,0n,24], 76);
  check("fd_pread", [3,0,1,1n << 32n,24], 28);
  check("fd_pwrite", [4,0,1,-1n,24], 28);
  check("fd_pwrite", [4,0,1,2n,24], 51);
  check("fd_pread", [3,0,2,0n,24], 21);
  check("fd_pwrite", [4,0,2,0n,24], 21);
  check("fd_pread", [3,16,1,0n,24], 21);
  check("fd_pwrite", [4,0,1,0n,65533], 21);
  check("fd_tell", [3,65529], 21);
  for (const fd of [0,1,2,5]) {
    check("fd_tell", [fd,24], fd === 5 ? 8 : 70);
    check("fd_pread", [fd,0,1,0n,24], fd === 5 ? 8 : 70);
    check("fd_pwrite", [fd,0,1,0n,24], fd === 5 ? 8 : 70);
  }
  assert.deepEqual(ram, before);
  assert.deepEqual([...bytes], [65,66]);
  check("fd_pread", [3,0,1,2n,24], 0);
  assert.equal(view.getUint32(24, true), 0);
  check("fd_pwrite", [4,0,0,2n,24], 0);
  for (const fd of [3,4]) {
    check("fd_tell", [fd,48], 0);
    assert.equal(view.getBigUint64(48, true), 1n);
    check("fd_close", [fd], 0);
    check("fd_tell", [fd,48], 8);
    check("fd_pread", [fd,0,1,0n,24], 8);
    check("fd_pwrite", [fd,0,1,0n,24], 8);
  }
  sys.destroy();
});

test("TEST-INT-106: reject ambiguous startup rows before guest execution", () => {
  assert.throws(() => createSystem({ wasiArgs: ["a\0b"] }), /embedded NUL/);
  assert.throws(() => createSystem({ wasiEnv: { "a=b": "c" } }), /environment key/);
  assert.throws(() => createSystem({ wasiEnv: { X: "a\0b" } }), /embedded NUL/);
});

test("TEST-INT-106: args and environment are frozen per guest and fit exact RAM tails", () => {
  const args = ["prog", "hi"];
  const env = { FOO: "bar" };
  const sys = createSystem({ wasiArgs: args, wasiEnv: env,
    guestBoot: { load: rt => rt.load(simple).ok, entry: "run" } });
  sys.coos.runUntilIdle(10);
  const call = (name: string, p: number, q: number) =>
    sys.hostCalls.invoke("wasi_snapshot_preview1", name, [p, q], sys.vsoc.currentMemory!, 1);
  const ok = { ok: true, value: { kind: "ok", value: 0 } };
  const fault = { ok: true, value: { kind: "ok", value: 21 } };
  function check(kind: string, rows: string[]) {
    const ram = sys.vsoc.currentMemory!.rawBytes();
    const view = new DataView(ram.buffer, ram.byteOffset, ram.length);
    const sizes = kind + "_sizes_get", get = kind + "_get";
    const encoded = rows.map(row => new TextEncoder().encode(row + " "));
    const bytes = encoded.reduce((sum, row) => sum + row.length, 0);
    ram.fill(0xa5);
    assert.deepEqual(call(sizes, 0, 4), ok);
    assert.equal(view.getUint32(0, true), rows.length);
    assert.equal(view.getUint32(4, true), bytes);
    const q = ram.length - bytes;
    const p = q - rows.length * 4;
    assert.deepEqual(call(get, p, q), ok);
    let pos = q;
    for (const [i, row] of encoded.entries()) {
      assert.equal(view.getUint32(p + 4 * i, true), pos);
      assert.deepEqual(ram.subarray(pos, pos + row.length), row);
      pos += row.length;
    }
    assert.equal(ram[p - 1], 0xa5);
    const before = ram.slice();
    assert.deepEqual(call(sizes, 8, 11), fault);
    assert.deepEqual(call(sizes, 8, ram.length - 3), fault);
    assert.deepEqual(call(get, 8, q + 1), fault);
    if (bytes) assert.deepEqual(call(get, p + 1, q), fault);
    assert.deepEqual(ram, before);
  }
  args.pop();
  env.FOO = "雪!";
  check("args", ["prog", "hi"]);
  check("environ", ["FOO=bar"]);
  assert.ok(sys.vsoc.reset());
  sys.coos.runUntilIdle(10);
  args.push("");
  check("args", ["prog"]);
  check("environ", ["FOO=雪!"]);
  assert.ok(sys.vsoc.reset());
  sys.coos.runUntilIdle(10);
  args.length = 0;
  check("args", ["prog", ""]);
  assert.ok(sys.vsoc.reset());
  sys.coos.runUntilIdle(10);
  check("args", []);
  sys.destroy();
});

test("TEST-SYS-85: Preview 1 and raw 0x85 lend exactly the checked RAM range", () => {
  const sample = Uint8Array.of(0, 255, 128, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 0);
  let calls = 0;
  const sys = createSystem({ wasiRandomFill(loan) {
    calls++;
    assert.equal(loan.buffer, ram.buffer);
    assert.equal(loan.byteOffset, ram.byteOffset + 17);
    assert.equal(loan.length, sample.length);
    loan.set(sample);
  } });
  assert.ok(sys.vsoc.load(simple).ok);
  const mem = sys.vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const expected = new Uint8Array(ram.length).fill(0xa5);
  expected.set(sample, 17);
  const status = (value: number) => ({ ok: true, value: { kind: "ok", value } });
  for (const raw of [false, true]) {
    const call = (ptr: number, len: number) => raw
      ? sys.hostCalls.invoke("fireball", "fireball_call", [0x85, ptr, len], mem, 1)
      : sys.hostCalls.invoke("wasi_snapshot_preview1", "random_get", [ptr, len], mem, 1);
    ram.fill(0xa5);
    assert.deepEqual(call(17, 16), status(0));
    assert.deepEqual(ram, expected);
    assert.deepEqual(call(ram.length, 0), status(0));
    for (const [ptr, len] of [[ram.length + 1, 0], [ram.length - 15, 16], [17, -1], [-1, 2], [0xe0000000, 16]] as const) {
      assert.deepEqual(call(ptr, len), status(21));
    }
    assert.deepEqual(ram, expected);
  }
  assert.equal(calls, 2);
});

test("TEST-SYS-85: driver failure after a partial fill traps the guest", () => {
  const sys = createSystem({ wasiRandomFill(loan) {
    loan[0] = 42;
    throw new Error("driver failed");
  } });
  assert.ok(sys.vsoc.load(simple).ok);
  const result = sys.hostCalls.invoke("fireball", "fireball_call", [0x85, 0, 16], sys.vsoc.currentMemory!, 1);
  assert.ok(result.ok && result.value.kind === "trap");
});

test("TEST-INT-105: clock bindings are fixed at registration and RTC may be absent", () => {
  const sys = createSystem();
  assert.ok(sys.vsoc.load(simple).ok);
  const mem = sys.vsoc.currentMemory!;
  const bridge = new HostCallBridge();
  const lookup = sys.hal.getInterface.bind(sys.hal);
  sys.hal.getInterface = uri => uri.endsWith("/realtime/0") ? { ok: false, error: "ignore" }
    : uri.endsWith("/monotonic/0") ? { ok: true, value: 42 } : lookup(uri);
  registerWasiPreview1(bridge, sys.hal, undefined, {});
  sys.hal.getInterface = lookup;
  sys.hal.clockGetResolution = h => ({ ok: true, value: BigInt(h) });
  const call = (name: string, args: number[]) => bridge.invoke("wasi_snapshot_preview1", name, args, mem, 1);
  assert.deepEqual(call("clock_time_get", [0, 0, 0]), { ok: true, value: { kind: "ok", value: 58 } });
  assert.deepEqual(call("clock_res_get", [0, 0]), { ok: true, value: { kind: "ok", value: 58 } });
  assert.deepEqual(call("clock_res_get", [1, 0]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(mem.loadU64(0, 1), { ok: true, value: 42n });
});

test("TEST-INT-103: Preview 1 validates every vector before handing spans to an injected driver", () => {
  const sys = createSystem();
  assert.ok(sys.vsoc.load(simple).ok);
  const mem = sys.vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const bridge = new HostCallBridge();
  const calls: number[] = [];
  registerWasiPreview1(bridge, sys.hal, undefined, {
    files: () => ({
      close: () => false,
      lookup: fd => fd === 42 ? {
        rights: 38n,
        tell: () => 17n,
        seek: () => undefined,
        prepare: (read, offset) => {
          assert.equal(read, true);
          assert.equal(offset, 0x100000001n);
          return {
            move: chunk => { calls.push(chunk.length); chunk.fill(65); return chunk.length; },
            finish: (requested, total) => { calls.push(requested, total); return 0; },
          };
        },
      } : undefined,
    }),
  });
  const read = () => bridge.invoke("wasi_snapshot_preview1", "fd_pread", [42, 0, 2, 0x100000001n, 16], mem, 1);
  ram.set([32,0,0,0,2,0,0,0,255,255,0,0,3,0,0,0]);
  const before = ram.slice();
  assert.deepEqual(read(), { ok: true, value: { kind: "ok", value: 21 } });
  assert.deepEqual(calls, []);
  assert.deepEqual(ram, before);
  ram.set([40,0,0,0], 8);
  assert.deepEqual(read(), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(calls, [2,3,5,5]);
  assert.deepEqual([ram[16], ram[32], ram[33], ram[34], ram[40], ram[42], ram[43]], [5,65,65,0,65,65,0]);
  sys.destroy();
});
