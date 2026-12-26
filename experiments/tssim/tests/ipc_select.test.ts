import assert from "node:assert/strict";
import test from "node:test";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { DEFAULT_RBAC_POLICY } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { fixture, uri } from "./ipc_fixture.ts";
import { createSystem } from "../src/composition/create_system.ts";

const busy = { ok: false, error: "err_busy" };
const denied = { ok: false, error: "err_permission_denied" };

test("TEST-IPCR-17/18: winner detaches all alternatives before wake, losing edge is reusable", () => {
  const { coos, ipc, memory, runtime, debuggerId, server, lookup, receive } = fixture();
  const a = lookup(runtime), b = lookup(debuggerId);
  assert.notEqual(a, b);
  const state = () => [coos.getChannelState(a), coos.getChannelState(b)];
  assert.equal(receive().ok, false);
  assert.deepEqual(state(), ["recv", "recv"]);
  const block = memory.allocateShared(debuggerId, 64);
  assert.ok(block.ok);
  const handle = block.value.handle;
  const send = coos.runAsTask(debuggerId, () => ipc.sendMessage(b, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
  ]));
  assert.ok(send.ok);
  assert.deepEqual(state(), ["none", "none"]);
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])), busy);
  const got = receive();
  assert.ok(got.ok);
  assert.equal(got.value, send.value);
  assert.equal(memory.claimShared(server, handle).ok, false);
  const grantedHandle = coos.runAsTask(server, () => got.value.entries.at(0).value);
  assert.ok(memory.claimShared(server, grantedHandle).ok);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])), busy);
  assert.equal(coos.runAsTask(server, () => ipc.replyMessage(got.value, 7)), "success");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])).ok);
  assert.equal(memory.readSharedOwner(handle), debuggerId);
  assert.equal(memory.claimShared(server, handle).ok, false);
});

test("TEST-IPCR-29: receive before reply faults before registering any waiter", () => {
  const { coos, ipc, runtime, debuggerId, server, lookup, receive } = fixture();
  const a = lookup(runtime), b = lookup(debuggerId);
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(a, []));
  assert.ok(sent.ok && receive().ok);
  assert.throws(() => receive(), /IPC receive before reply/);
  assert.equal(coos.getTaskState(server), "ready");
  assert.equal(coos.getChannelState(b), "none");
  assert.equal(coos.getTaskState(runtime), "blocked_send");
  assert.ok(coos.terminateTask(server).ok);
  assert.equal(sent.value.cancelled, true);
  assert.equal(coos.getTaskState(runtime), "ready");
  assert.ok(coos.runAsTask(debuggerId, () => ipc.sendMessage(b, [])).ok);
});

test("TEST-IPCR-17: busy destination rejects the other role until reply", () => {
  const { coos, ipc, runtime, debuggerId, server, lookup, receive } = fixture();
  for (const id of [debuggerId, runtime]) {
    const channel = lookup(id);
    assert.ok(coos.runAsTask(id, () => ipc.sendMessage(channel, [])).ok);
    if (id === debuggerId) {
      const other = lookup(runtime);
      assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(other, [])), busy);
    }
    const got = receive();
    assert.ok(got.ok);
    assert.equal(got.value.senderId, id);
    assert.equal(coos.runAsTask(server, () => ipc.replyMessage(got.value, 0)), "success");
  }
});

test("TEST-COOS-12: killing a blocked selector clears every edge before ID reuse", () => {
  const { coos, ipc, runtime, debuggerId, server, lookup, receive } = fixture();
  const a = lookup(runtime), b = lookup(debuggerId);
  receive();
  assert.equal(coos.getTaskState(server), "blocked_recv");
  assert.ok(coos.terminateTask(server).ok);
  assert.ok(coos.registerTask("replacement", "core_service", () => "yield", server).ok);
  for (const ch of [a, b]) assert.equal(coos.getChannelState(ch), "none");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])).ok);
  assert.equal(coos.getChannelState(a), "send");
});

test("TEST-IPCR-05/06/15: reject cross-edge sends before revoke, HAL rows and denied columns", () => {
  const { coos, ipc, memory, runtime, debuggerId, server, lookup, receive, task } = fixture();
  const a = lookup(runtime);
  const block = memory.allocateShared(debuggerId, 8);
  assert.ok(block.ok);
  const handle = block.value.handle;
  assert.deepEqual(coos.runAsTask(debuggerId, () => ipc.sendMessage(a, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
  ])), denied);
  assert.equal(memory.readSharedOwner(handle), debuggerId);
  assert.equal(coos.getChannelState(a), "none");
  for (const id of [runtime, debuggerId]) {
    assert.deepEqual(receive(id), denied);
    assert.equal(coos.getTaskState(id), "ready");
  }
  assert.deepEqual(coos.runAsTask(server, () => ipc.lookupService(uri)), denied);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.lookupService("missing")), { ok: false, error: "err_not_found" });
  for (const [i, role] of (["hal_uart","hal_stdout","hal_gpio","hal_timer","hal_i2c","hal_spi"] as const).entries()) {
    const roleUri = `fireball://hal/${role}/0`;
    assert.equal(ipc.registerService(roleUri, role, 5 + i), "success");
    const id = task(role);
    assert.deepEqual(coos.runAsTask(id, () => ipc.lookupService(roleUri)), denied);
    assert.deepEqual(coos.runAsTask(id, () => ipc.sendMessage(5 + i, [])), denied);
  }
});

test("TEST-IPCR-20: task-bound URI isolates instances of the same role", () => {
  const { task, coos, ipc, runtime, receive, lookup } = fixture();
  const u0 = "fireball://hal/uart/0", u1 = "fireball://hal/uart/1";
  const first = task("hal_uart", u0), second = task("hal_uart", u1);
  assert.equal(ipc.registerService(u0, "hal_uart", 4), "success");
  assert.equal(ipc.registerService(u1, "hal_uart", 5), "success");
  const a = lookup(runtime, u0), b = lookup(runtime, u1);
  assert.notEqual(a, b);
  assert.deepEqual(coos.runAsTask(first, () => ipc.receiveMessage(b)), denied);
  assert.equal(receive(first).ok, false);
  assert.equal(coos.getChannelState(b), "none");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(b, [])).ok);
  assert.ok(receive(second).ok);
  assert.equal(coos.getChannelState(a), "recv");
});

test("TEST-IPCR-08/10/14/22/24: failed admission and pending replies preserve the live request", () => {
  const { task, coos, ipc, runtime, server, receive, lookup, memory } = fixture();
  const edge = lookup(runtime);
  const peer = task("runtime");
  const kv = Array.from({ length: 9 }, (_, keyId) => ({ keyId, typeScope: 1, value: keyId }));
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(edge, kv)),
    { ok: false, error: "err_message_too_large" });
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(edge, kv.slice(0, 7)));
  assert.ok(sent.ok);
  const block = memory.allocateShared(peer, 8);
  assert.ok(block.ok);
  const handle = block.value.handle;
  assert.deepEqual(coos.runAsTask(peer, () => ipc.sendMessage(edge, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
  ])), busy);
  assert.equal(memory.readSharedOwner(handle), peer);
  const got = receive();
  assert.ok(got.ok);
  assert.equal(got.value, sent.value);
  assert.deepEqual(coos.runAsTask(peer, () => ipc.sendMessage(edge, [])), busy);
  assert.equal(got.value.responseCode, 0xffffffff);
  assert.equal(coos.runAsTask(server, () => ipc.replyMessage(got.value, 0xffffffff)), "err_invalid_response");
  assert.equal(coos.getTaskState(runtime), "blocked_send");
  coos.runAsTask(server, () => got.value.entries.push(kv[7]!));
  assert.equal(coos.runAsTask(server, () => ipc.replyMessage(got.value, 1)), "success");
  assert.equal(sent.value.responseCode, 1);
  assert.deepEqual(coos.runAsTask(runtime, () => [...sent.value.entries]), kv.slice(0, 8));
  assert.ok(coos.runAsTask(peer, () => ipc.sendMessage(edge, [])).ok);
});

test("TEST-MEM-08/10: a grant cannot be claimed in flight, after release, or by the former owner", () => {
  const { memory, runtime, server } = fixture();
  const invalid = { ok: false, error: "invalid_owner" };
  assert.deepEqual(memory.claimShared(runtime, 0), invalid);
  const block = memory.allocateShared(runtime, 32);
  assert.ok(block.ok);
  const h = block.value.handle;
  assert.ok(memory.revokeShared(runtime, h).ok);
  for (const id of [0, runtime, server]) assert.deepEqual(memory.claimShared(id, h), invalid);
  assert.deepEqual(memory.grantShared(0, h), invalid);
  assert.deepEqual(memory.releaseShared(0, h), invalid);
  assert.deepEqual(memory.revokeShared(0, h), invalid);
  assert.deepEqual(memory.allocateShared(0, 32), invalid);
  const granted = memory.grantShared(server, h);
  assert.ok(granted.ok);
  assert.deepEqual(memory.claimShared(runtime, h), invalid);
  assert.deepEqual(memory.claimShared(server, h), invalid);
  assert.ok(memory.claimShared(server, granted.value.handle).ok);
  assert.ok(memory.releaseShared(server, granted.value.handle).ok);
  assert.deepEqual(memory.claimShared(server, granted.value.handle), invalid);
});

test("TEST-COOS-05: conflicting select leaves no partial registration", () => {
  const { coos, server, task } = fixture();
  const other = task("core_service");
  coos.runAsTask(server, () => coos.cspRecv(2));
  assert.throws(() => coos.runAsTask(other, () => coos.cspSelect([1, 2])), /waiting receiver/);
  assert.equal(coos.getChannelState(1), "none");
  assert.equal(coos.getChannelState(2), "recv");
  assert.equal(coos.getTaskState(other), "ready");
});

test("insufficient channel capacity publishes neither the URI nor a partial edge", () => {
  const { coos, ipc } = createSystem({ config: { maxChannels: 2 } });
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  assert.equal(ipc.registerService("fireball://hal/uart/0", "hal_uart", 0), "err_message_too_large");
  assert.deepEqual(coos.runAsTask(client.value, () => ipc.lookupService("fireball://hal/uart/0")), { ok: false, error: "err_not_found" });
  assert.equal(ipc.registerService(uri, "core_service", 0), "success");
});

test("TEST-IPCR-04/05/06: all 81 default policy cells match the design matrix", () => {
  const roles = ["runtime", "core_service", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer",
    "hal_i2c", "hal_spi", "debugger"] as const;
  const rows = ["011111110", "001111110", "000000000", "000000000", "000000000", "000000000",
    "000000000", "000000000", "011111110"];
  for (const [i, from] of roles.entries()) {
    for (const [j, to] of roles.entries()) {
      assert.equal(DEFAULT_RBAC_POLICY(from, to), rows[i]![j] === "1", from + " -> " + to);
    }
  }
});

test("TEST-COOS-01/02/05: a second sender cannot overwrite a suspended sender", () => {
  const { coos, runtime, debuggerId, server } = fixture();
  assert.equal(coos.runAsTask(runtime, () => coos.cspSend(1, 42)), "block");
  assert.equal(coos.getTaskState(runtime), "blocked_send");
  assert.throws(() => coos.runAsTask(debuggerId, () => coos.cspSend(1, 0)), /waiting sender/);
  assert.deepEqual(coos.runAsTask(server, () => coos.cspRecv(1)), { action: "direct_switch", payload: 42 });
  assert.equal(coos.getTaskState(runtime), "ready");
  assert.equal(coos.getChannelState(1), "none");
});

test("TEST-IPCR-09 / TEST-INT-80: an unmatched request survives idle until its peer arrives", () => {
  const { coos, ipc, runtime, server, lookup, receive } = fixture();
  const channel = lookup(runtime);
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(channel, []));
  assert.ok(sent.ok);
  for (let round = 0; round < 3; round++) {
    coos.triggerIdle();
    assert.equal(coos.getTaskState(runtime), "blocked_send");
    assert.equal(coos.getChannelState(channel), "send");
  }
  const received = receive();
  assert.ok(received.ok);
  assert.equal(received.value, sent.value);
  assert.equal(coos.getTaskState(runtime), "blocked_send");
  assert.equal(coos.runAsTask(server, () => ipc.replyMessage(received.value, 1)), "success");
  assert.equal(coos.getTaskState(runtime), "ready");
});
