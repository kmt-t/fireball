import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function guestPair() {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
  const { coos, ipc } = sys;
  const uri = "fireball://hal/uart/0";
  const a = coos.registerTask("sender", "runtime", () => "yield");
  const b = coos.registerTask("receiver", "hal_uart", () => "yield", undefined, uri);
  assert.ok(a.ok && b.ok);
  const sender = a.value, receiver = b.value;
  const load = sys.vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), sender);
  assert.ok(load.ok);
  const ram = sys.vsoc.currentMemory!;
  const invoke = (task: number, ...args: number[]) =>
    coos.runAsTask(task, () => sys.hostCalls.invoke("fireball", "fireball_call", args, ram, task));
  return { sys, ram, sender, receiver, invoke };
}

function expectErrno(result: unknown, value: number) {
  assert.deepEqual(result, { ok: true, value: { kind: "ok", value } });
}

test("TEST-SYS-55: receive 0..8 unsorted wire entries, retry after short output and preserve the tail", () => {
  const { sys, ram, sender, receiver, invoke } = guestPair();
  for (let n = 0; n <= 8; n++) {
    const rows = Array.from({ length: n }, (_, i) => ({ typeScope: 1, keyId: i * 23, value: 0xffffffff - i }));
    const expected = new Uint8Array(64).fill(42);
    for (const [i, row] of rows.entries()) {
      expected.set([255 - i, 255, 255, 255, row.keyId, 0, 0, 1], i * 8);
    }
    const sent = sys.coos.runAsTask(sender, () => sys.ipc.sendMessage(3, rows.reverse()));
    assert.ok(sent.ok);
    const untouched = new Uint8Array(68).fill(42);
    assert.ok(ram.writeSlice(201, untouched).ok);
    expectErrno(invoke(receiver, 0x41, 0, 201, 63, 265), 35);
    assert.deepEqual(ram.readSlice(201, 68), { ok: true, value: untouched });
    assert.equal(sys.coos.getChannelState(3), "send");
    expectErrno(invoke(receiver, 0x41, 0, 201, 64, 265), 0);
    assert.deepEqual(ram.readSlice(201, 64), { ok: true, value: expected });
    assert.deepEqual(ram.loadU32(265, receiver), { ok: true, value: n * 8 });
    expectErrno(invoke(receiver, 0x43, 0, 7, 0, 0), 0);
    assert.equal(sent.value.responseCode, 7);
    sys.coos.runAsTask(sender, () => sys.ipc.releaseMessage(sent.value));
  }
  sys.destroy();
});

test("TEST-SYS-52/57: failed remap returns errno 56 and restores only the RESOURCE handle", () => {
  const { sys, ram, sender, receiver, invoke } = guestPair();
  const { coos, memory } = sys;
  const peer = coos.registerTask("peer", "runtime", () => "yield");
  assert.ok(peer.ok);
  const loan = coos.runAsTask(sender, () => memory.allocateShared(64));
  assert.ok(loan.ok);
  const handle = loan.value.handle;
  const base = 0xe0000000;
  ram.mapShared(base, handle, memory);
  assert.ok(ram.storeU8(base, 11, sender).ok);
  for (const [i, word] of [handle, 0x41000009, handle, 0x01000009].entries()) {
    assert.ok(ram.storeU32(64 + i * 4, word, sender).ok);
  }
  const output = new Uint8Array(8).fill(42);
  assert.ok(ram.writeSlice(144, output).ok);
  const send = invoke(sender, 0x40, 4, 64, 16, 144);
  assert.ok(send.ok && send.value.kind === "ipc_wait");
  const other = coos.runAsTask(peer.value, () => memory.allocateShared(64));
  assert.ok(other.ok);
  assert.ok(ram.storeU8(base, 42, peer.value).ok);
  expectErrno(invoke(receiver, 0x41, 0, 201, 64, 272), 0);
  assert.ok(coos.terminateTask(receiver).ok);
  assert.equal(coos.runAsTask(sender, send.value.resume), 56);
  assert.deepEqual(ram.readSlice(144, 8), { ok: true, value: output });
  assert.deepEqual(ram.loadU32(72, sender), { ok: true, value: handle });
  assert.deepEqual(ram.loadU8(base, peer.value), { ok: true, value: 42 });
  const recovered = ram.loadU32(64, sender);
  assert.ok(recovered.ok && recovered.value !== handle);
  assert.equal(coos.runAsTask(sender, () => memory.claimShared(handle)).ok, false);
  assert.ok(coos.runAsTask(sender, () => memory.claimShared(recovered.value)).ok);
  sys.destroy();
});

test("TEST-CFG-10: a pinned guest receiver displaces only its conflicting built-in route", () => {
  const uri = "fireball://hal/uart/guest";
  const sys = createSystem({ guestBoot: {
    receiver: { uri, role: "hal_uart", channel: 18 },
    entry: "main",
    load: runtime => runtime.load(emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], body: [], exportName: "main" }],
    })).ok,
  } });
  const client = sys.coos.registerTask("caller", "runtime", () => "yield");
  assert.ok(client.ok);
  for (const [name, channel] of [[uri, 18], [sys.vsoc.controlUri, 15],
    ["fireball://hal/clock/monotonic/0", 20], ["fireball://hal/clock/realtime/0", 19]] as const) {
    const result: ReturnType<typeof sys.ipc.lookupService> = sys.coos.runAsTask(client.value, () => sys.ipc.lookupService(name));
    assert.deepEqual(result, { ok: true, value: channel });
  }
  sys.destroy();
});
