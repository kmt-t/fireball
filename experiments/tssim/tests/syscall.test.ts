import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { VIRQ_DEVICE_BASE, VIRQ_NODE_ROOT, VIRQ_RET_HANDLED } from "../src/tier2_runtime/virq.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

const signature = (arity: number) => ({
  params: Array<typeof VALTYPE_I32>(arity).fill(VALTYPE_I32), results: [VALTYPE_I32] as const,
});

function guest(code: CodeBuilder, irq = false) {
  return emitWasmModule({
    types: [signature(7), signature(irq ? 5 : 0), signature(0)],
    imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    functions: [
      { typeIndex: 1, locals: [], exportName: "run", body: code.bytes },
      { typeIndex: 2, locals: [], exportName: "boot", body: new CodeBuilder().i32Const(0).bytes },
    ],
  });
}

test("TEST-SYS-80/TEST-SYS-90: an actual seven-word import preserves all six arguments and rejects reserved IDs", () => {
  const sys = createSystem();
  const observed: (number | bigint)[][] = [];
  sys.hostCalls.register("wasi_snapshot_preview1", "fd_write", args => {
    observed.push([...args]);
    return { kind: "ok", value: 0 };
  });
  const code = new CodeBuilder();
  for (const word of [0x80, 1, 2, 3, 0, 0, 0]) code.i32Const(word);
  code.call(0).op(OP.DROP);
  for (const word of [0x80, 11, 12, 13, 14, 15, 16]) code.i32Const(word);
  assert.ok(sys.vsoc.load(guest(code.call(0))).ok);
  assert.ok(sys.runGuest("client", "run").ok);
  sys.coos.runUntilIdle(10);
  assert.deepEqual(observed, [[1, 2, 3, 0, 0, 0], [11, 12, 13, 14, 15, 16]]);
  const mem = sys.vsoc.currentMemory!;
  const before = mem.rawBytes().slice();
  for (const op of [0, 0x16, 0x30, 0x31, 0x3f, 0x44, 0x86, 0xff, -1]) {
    assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call", [op, 1, 2, 3, 4, 5, 6], mem),
      { ok: true, value: { kind: "ok", value: 52 } });
  }
  assert.equal(observed.length, 2);
  assert.deepEqual(mem.rawBytes(), before);
  sys.destroy();
});

test("TEST-SYS-80/TEST-SYS-92: an invalid raw fd_write vector releases the only slot without changing output", t => {
  const sys = createSystem({ config: { maxHalBuffers: 1 } });
  const { vsoc, hal, coos } = sys;
  assert.ok(vsoc.load(guest(new CodeBuilder().i32Const(0))).ok);
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  const mem = vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  const map = t.mock.method(hal, "mapBuffer");
  const unmap = t.mock.method(hal, "unmapBuffer");
  const write = (offset: number, length: number, errno: number) => {
    view.setUint32(0, offset, true);
    view.setUint32(4, length, true);
    const before = ram.slice();
    const result = coos.runAsTask(client.value, () => sys.hostCalls.invoke("fireball", "fireball_call",
      [0x80, 1, 0, 1, 16, 0, 0], mem, client.value));
    assert.deepEqual(result, { ok: true, value: { kind: "ok", value: errno } });
    if (errno) assert.deepEqual(ram, before);
  };
  ram.fill(65, ram.length - 924);
  ram[16] = 99;
  write(ram.length - 924, 925, 21);
  write(0xffff_fff0, 32, 21);
  assert.equal(map.mock.callCount(), 2);
  assert.equal(unmap.mock.callCount(), 2);
  assert.equal(hal.getStdoutText(), "");
  write(ram.length - 924, 924, 0);
  assert.equal(view.getUint32(16, true), 924);
  assert.equal(hal.getStdoutText(), "A".repeat(924));
  assert.equal(map.mock.callCount(), 3);
  assert.equal(unmap.mock.callCount(), 3);
  // A busy slot takes precedence even when the same range would fail validation.
  coos.runAsTask(client.value, () => {
    const held = hal.mapBuffer(0, "tx");
    assert.ok(held.ok);
    view.setUint32(0, 0xffff_fff0, true);
    const before = ram.slice();
    assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call",
      [0x80, 1, 0, 1, 16, 0, 0], mem, client.value), { ok: true, value: { kind: "ok", value: 6 } });
    assert.deepEqual(ram, before);
    assert.equal(hal.getStdoutText(), "A".repeat(924));
    assert.ok(hal.unmapBuffer(held.value.handle).ok);
  });
  sys.destroy();
});

test("TEST-VSOC-75: a vIRQ can resolve a channel but cannot halt or reboot the guest", () => {
  const uri = "fireball://hal/uart/0";
  const body = new CodeBuilder();
  for (const [op, out] of [[0x02, 16], [0x03, 20], [0x42, 24]] as const) {
    body.i32Const(out);
    for (const arg of [op, 64, uri.length, 28, 0, 0, 0]) body.i32Const(arg);
    body.call(0).i32Store(0);
  }
  const wasm = guest(body.i32Const(VIRQ_RET_HANDLED), true);
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], guestBoot: {
    entry: "boot", load: rt => rt.load(wasm).ok,
  } });
  const { vsoc, coos, ipc } = sys;
  const mem = vsoc.currentMemory!;
  const ram = mem.rawBytes();
  ram.set(new TextEncoder().encode(uri), 64);
  ram.fill(0xff, 16, 32);
  assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 1, vsoc.currentExecContext!.mod).ok);
  coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
  coos.runUntilIdle(10);
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  assert.deepEqual([16, 20, 24, 28].map(p => view.getUint32(p, true)), [2, 2, 0, 4]);
  sys.destroy();
});

test("TEST-SYS-80/81: WASI loans follow the running task in both directions", t => {
  const sys = createSystem();
  const { coos, hal, vsoc, hostCalls } = sys;
  assert.ok(vsoc.load(guest(new CodeBuilder().i32Const(0))).ok);
  const mem = vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  view.setUint32(32, 64, true);
  view.setUint32(36, 1, true);
  const mapped = t.mock.method(mem, "mapHalBuffer");
  const returned = t.mock.method(mem, "unmapHalBuffer");
  for (const name of ["first", "second"]) {
    const actor = coos.registerTask(name, "runtime", () => "yield");
    assert.ok(actor.ok);
    hal.setStdin(Uint8Array.of(actor.value));
    ram[64] = 255;
    for (const fd of [0, 1]) {
      mapped.mock.resetCalls();
      returned.mock.resetCalls();
      const result: ReturnType<typeof hostCalls.invoke> = coos.runAsTask(actor.value, (): ReturnType<typeof hostCalls.invoke> => hostCalls.invoke("wasi_snapshot_preview1",
        fd ? "fd_write" : "fd_read", [fd, 32, 1, 16], mem, actor.value));
      assert.deepEqual(result, { ok: true, value: { kind: "ok", value: 0 } });
      assert.equal(view.getUint32(16, true), 1);
      assert.equal(ram[64], actor.value);
      assert.equal(mapped.mock.callCount(), 1);
      assert.equal(mapped.mock.calls[0]!.arguments[3], fd ? "tx" : "rx");
      assert.equal(returned.mock.callCount(), 1);
      assert.deepEqual(returned.mock.calls[0]!.arguments, [actor.value]);
    }
  }
  sys.destroy();
});
