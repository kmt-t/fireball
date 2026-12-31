import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { IPC_RESPONSE_PENDING, type IpcMessage } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

for (const receiverFirst of [false, true]) {
  test(`TEST-IPCR-23/25: scheduler cannot resume pending sender, receiverFirst=${receiverFirst}`, () => {
    const { coos, ipc } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
    const log: string[] = [];
    let sent: IpcMessage | undefined;
    let received: IpcMessage | undefined;
    function client() {
      if (sent) {
        assert.deepEqual([...sent.entries], [{ typeScope: 1, keyId: 2, value: 3 }]);
        log.push("resume " + sent.responseCode);
        return "done" as const;
      }
      const result = ipc.sendMessage(3, [{ typeScope: 1, keyId: 2, value: 3 }]);
      assert.ok(result.ok);
      sent = result.value;
      log.push("send");
      return "yield" as const;
    }
    function server() {
      if (received) {
        assert.equal(ipc.replyMessage(received, 42), "success");
        log.push("reply");
        return "done" as const;
      }
      const result = ipc.receiveMessage();
      if (result.ok) {
        received = result.value;
        assert.equal(received, sent);
        log.push("receive");
      }
      return "yield" as const;
    }
    for (const step of receiverFirst ? [server, client] : [client, server]) {
      const role = step === client ? "runtime" : "hal_uart";
      const binding = step === client ? undefined : "fireball://hal/uart/0";
      assert.ok(coos.registerTask(step.name, role, step, undefined, binding).ok);
    }
    coos.runUntilIdle(10);
    assert.deepEqual(log, ["send", "receive", "reply", "resume 42"]);
  });
}

function pending() {
  const { coos, ipc, memory, vsoc } = createSystem({ ipcRoutes: [3, 4].map(channel => ({ uri: "fireball://hal/uart/" + channel, role: "hal_uart" as const, channel })) });
  const client = coos.registerTask("client", "runtime", () => "yield");
  const server = coos.registerTask("server", "hal_uart", () => "yield", undefined, "fireball://hal/uart/3");
  assert.ok(client.ok && server.ok);
  const a = client.value, b = server.value;
  const block = coos.runAsTask(a, () => memory.allocateShared(64));
  assert.ok(block.ok);
  const handle = block.value.handle;
  assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), a).ok);
  const ram = vsoc.currentMemory!;
  const base = 0xe0000000;
  ram.mapShared(base, handle, memory);
  assert.ok(ram.storeU8(base, 17, a).ok);
  const receive = (ch = 3) => coos.runAsTask(b, () => ipc.receiveMessage(ch));
  assert.equal(receive().ok, false);
  const send = coos.runAsTask(a, () => ipc.sendMessage(3, [{ typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle }]));
  assert.ok(send.ok);
  assert.equal(ram.loadU8(base, a).ok, false);
  const reply = (msg: IpcMessage) => coos.runAsTask(b, () => ipc.replyMessage(msg, 1));
  return { coos, ipc, memory, a, b, ram, base, handle, receive, reply, msg: send.value };
}

test("a different channel with the same role cannot consume a pending request", () => {
  const { receive, msg, memory, handle, reply } = pending();
  assert.equal(receive(4).ok, false);
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.deepEqual(receive(), { ok: true, value: msg });
  assert.equal(reply(msg), "success");
  assert.notEqual(reply(msg), "success");
});

test("TEST-IPCR-31: only the selected request can grant SHM, even when another channel carries the same message", () => {
  const { coos, ipc, memory, handle, msg, receive, reply, b } = pending();
  for (const name of ["lendShared", "sendSharedIpc", "replySharedIpc"]) assert.equal(name in memory, false);
  for (const name of ["loans", "grant", "cancel", "handles"]) assert.equal(name in msg, false);
  const other = coos.registerTask("other", "hal_uart", () => "yield", undefined, "fireball://hal/uart/4");
  assert.ok(other.ok);
  const relay = coos.registerTask("relay", "runtime", () => "yield");
  assert.ok(relay.ok);
  coos.runAsTask(relay.value, () => coos.cspSend(4, msg));
  assert.deepEqual(coos.runAsTask(other.value, () => ipc.receiveMessage(4)),
    { ok: false, error: "err_invalid_ownership" });
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.ok(receive().ok);
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(coos.runAsTask(other.value, () => ipc.replyMessage(msg, 0)), "err_invalid_response");
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(reply(msg), "success");
  assert.equal(memory.readSharedOwner(handle), msg.senderId);
});

for (const delivered of [false, true]) {
  test(`TEST-IPCR-31: a replacement receiver cannot inherit an old transfer, delivered=${delivered}`, () => {
    const { coos, ipc, memory, a, b, handle, receive, msg } = pending();
    if (delivered) assert.ok(receive().ok);
    assert.ok(coos.terminateTask(b).ok);
    assert.ok(coos.registerTask("replacement", "hal_uart", () => "yield", b, "fireball://hal/uart/3").ok);
    const returned = msg.recoveredHandles?.[0];
    assert.ok(msg.cancelled && returned !== undefined);
    assert.equal(coos.runAsTask(b, () => ipc.replyMessage(msg, 0)), "err_invalid_response");
    assert.deepEqual(coos.runAsTask(b, () => memory.claimShared(returned)), { ok: false, error: "invalid_owner" });
    assert.equal(memory.readSharedOwner(handle), a);
    assert.ok(coos.runAsTask(a, () => memory.claimShared(returned)).ok);
    assert.deepEqual(receive(), { ok: false, error: "err_not_found" });
  });
}

for (const delivered of [false, true]) {
  test(`TEST-MEM-10c/33: receiver termination restores the live sender's access, delivered=${delivered}`, () => {
    const { coos, memory, a, b, ram, base, handle, receive, msg } = pending();
    if (delivered) assert.ok(receive().ok);
    assert.ok(coos.terminateTask(b).ok);
    // The sender has not run since cancellation.
    assert.equal(msg.cancelled, true);
    assert.notEqual(msg.recoveryFailed, true);
    assert.equal(memory.readSharedOwner(handle), a);
    assert.deepEqual(ram.loadU8(base, a), { ok: true, value: 17 });
    assert.equal(coos.getTaskState(a), "ready");
    assert.equal(coos.getChannelState(3), "none");
  });

  test(`sender ID reuse cannot inherit a reply or a grant, delivered=${delivered}`, () => {
    const { coos, memory, a, handle, receive, reply, msg } = pending();
    if (delivered) assert.ok(receive().ok);
    assert.ok(coos.terminateTask(a).ok);
    assert.equal(memory.readSharedOwner(handle), null);
    assert.ok(coos.registerTask("replacement", "runtime", () => "yield", a).ok);
    assert.notEqual(reply(msg), "success");
    if (!delivered) assert.equal(receive().ok, false);
    assert.equal(memory.readSharedOwner(handle), null);
    assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  });
}

test("reply requires the original transaction and receiver, even without resources", () => {
  const { coos, ipc, receive, reply, msg, b } = pending();
  assert.ok(receive().ok);
  const peer = coos.registerTask("peer", "hal_uart", () => "yield");
  assert.ok(peer.ok);
  assert.notEqual(reply({ ...msg, entries: coos.runAsTask(b, () => msg.entries) }), "success");
  assert.notEqual(coos.runAsTask(peer.value, () => ipc.replyMessage(msg, 7)), "success");
  assert.equal(reply(msg), "success");
});

for (const delivered of [false, true]) {
  test(`TEST-MEM-33: cancellation preserves a new mapping at the original address and reports incomplete recovery, delivered=${delivered}`, () => {
    const { coos, memory, a, b, handle, ram, base, msg, receive } = pending();
    // Reuse the vacant address before Grant can reserve it for the receiver.
    const peer = coos.registerTask("peer", "runtime", () => "yield");
    assert.ok(peer.ok);
    const other = coos.runAsTask(peer.value, () => memory.allocateShared(64));
    assert.ok(other.ok);
    assert.ok(ram.storeU8(base, 42, peer.value).ok);
    if (delivered) assert.ok(receive().ok);
    assert.deepEqual(ram.loadU8(base, peer.value), { ok: true, value: 42 });
    assert.ok(coos.terminateTask(b).ok);
    assert.equal(msg.cancelled, true);
    assert.equal(msg.recoveryFailed, true);
    const returned = msg.recoveredHandles?.[0];
    assert.ok(returned !== undefined && coos.runAsTask(a, () => memory.claimShared(returned)).ok);
    assert.equal(memory.readSharedOwner(handle), a);
    assert.deepEqual(ram.loadU8(base, peer.value), { ok: true, value: 42 });
    assert.equal(coos.getTaskState(a), "ready");
  });
}

test("reply cannot silently drop a requested SHM grant", () => {
  const { coos, receive, reply, msg, memory, handle, b } = pending();
  assert.ok(receive().ok);
  const entry = coos.runAsTask(b, () => msg.entries.pop()!);
  assert.equal(reply(msg), "err_invalid_ownership");
  assert.equal(memory.readSharedOwner(handle), b);
  coos.runAsTask(b, () => msg.entries.push(entry));
  assert.equal(reply(msg), "success");
});

test("reusing a handle cannot substitute a different allocation for the original grant", () => {
  const { coos, receive, reply, msg, memory, handle, a, b } = pending();
  assert.ok(receive().ok);
  const grantedHandle = coos.runAsTask(b, () => msg.entries.at(0).value);
  const view = coos.runAsTask(b, () => memory.claimShared(grantedHandle));
  assert.ok(view.ok && coos.runAsTask(b, () => memory.releaseShared(view.value)).ok);
  const other = coos.runAsTask(b, () => memory.allocateShared(64));
  assert.ok(other.ok && (other.value.handle & 0xffff) === (handle & 0xffff) && other.value.handle !== handle);
  assert.equal(reply(msg), "err_invalid_ownership");
  assert.ok(coos.terminateTask(a).ok);
  assert.equal(memory.readSharedOwner(handle), b);
});

test("TEST-MEM-34: an old IPC request cannot transfer a replacement block after SHM loan ID reuse", () => {
  const { coos, receive, reply, msg, memory, a, b } = pending();
  assert.ok(receive().ok);
  const saved = coos.runAsTask(b, () => msg.entries.at(0).value);
  const fresh = coos.runAsTask(b, () => {
    const original = memory.claimShared(saved);
    assert.ok(original.ok);
    let view = original.value;
    for (let n = 0; n < DEFAULT_SYSTEM_CONFIG.maxLoanIds; ++n) {
      assert.ok(memory.releaseShared(view).ok);
      const next = memory.allocateShared(64);
      assert.ok(next.ok);
      view = next.value;
    }
    assert.equal(view.handle, saved);
    assert.deepEqual(view, original.value);
    assert.notEqual(view, original.value);
    assert.equal(memory.claimShared(saved).ok, false);
    assert.equal(memory.sharedMapping(original.value), null);
    assert.equal(memory.releaseShared(original.value).ok, false);
    assert.ok(memory.sharedMapping(view));
    return view;
  });
  assert.equal(reply(msg), "err_invalid_ownership");
  assert.equal(memory.readSharedOwner(saved), b);
  assert.ok(coos.terminateTask(a).ok);
  assert.equal(memory.readSharedOwner(saved), b);
  assert.ok(coos.runAsTask(b, () => memory.releaseShared(fresh)).ok);
});
