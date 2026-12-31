import assert from "node:assert/strict";
import test from "node:test";
import { planIpcChannels } from "../src/tier1_core/config.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { DEFAULT_RBAC_POLICY } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { fixture, uri } from "./ipc_fixture.ts";
import { createSystem } from "../src/composition/create_system.ts";
import { HAL_CMD_CLOCK_NOW, HAL_CMD_CLOSE, HAL_CMD_FLUSH, HAL_KV_ARG0, HAL_KV_CMD, HAL_KV_RESULT_LO } from "../src/tier3_platform/hal_stdio.ts";

const busy = { ok: false, error: "err_busy" };
const denied = { ok: false, error: "err_permission_denied" };

test("TEST-IPCR-01/03: URI lookup preserves channel identities across sorted declarations", () => {
  const routes = [
    ["fireball://hal/gpio/3", 6], ["fireball://hal/gpio/0", 5], ["fireball://hal/gpio/2", 4],
  ] as const;
  const { coos, ipc, runtime, lookup } = fixture(routes.map(([uri, channel]) => ({ uri, role: "hal_gpio", channel })));
  for (const [name, channel] of routes) assert.equal(lookup(runtime, name), channel);
  assert.equal(lookup(runtime), 3);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.lookupService("fireball://hal/gpio/1")),
    { ok: false, error: "err_not_found" });
});

test("TEST-IPCR-17/18: one destination waiter is detached before wake and reusable after reply", () => {
  const { coos, ipc, memory, runtime, debuggerId, server, lookup, receive } = fixture();
  const a = lookup(runtime), b = lookup(debuggerId);
  assert.equal(a, b);
  assert.equal(receive().ok, false);
  assert.equal(coos.getChannelState(a), "recv");
  const block = coos.runAsTask(debuggerId, () => memory.allocateShared(64));
  assert.ok(block.ok);
  const handle = block.value.handle;
  const send = coos.runAsTask(debuggerId, () => ipc.sendMessage(b, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
  ]));
  assert.ok(send.ok);
  assert.equal(coos.getChannelState(a), "none");
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])), busy);
  const got = receive();
  assert.ok(got.ok);
  assert.equal(got.value, send.value);
  assert.equal(coos.runAsTask(server, () => memory.claimShared(handle)).ok, false);
  const grantedHandle = coos.runAsTask(server, () => got.value.entries.at(0).value);
  assert.ok(coos.runAsTask(server, () => memory.claimShared(grantedHandle)).ok);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])), busy);
  assert.equal(coos.runAsTask(server, () => ipc.replyMessage(got.value, 7)), "success");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])).ok);
  assert.equal(memory.readSharedOwner(handle), debuggerId);
  assert.equal(coos.runAsTask(server, () => memory.claimShared(handle)).ok, false);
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

test("TEST-COOS-12: killing a blocked selector clears the shared waiter before ID reuse", () => {
  const { coos, ipc, runtime, debuggerId, server, lookup, receive } = fixture();
  const a = lookup(runtime), b = lookup(debuggerId);
  receive();
  assert.equal(coos.getTaskState(server), "blocked_recv");
  assert.ok(coos.terminateTask(server).ok);
  assert.ok(coos.registerTask("replacement", "core_service", () => "yield", server).ok);
  assert.equal(a, b);
  assert.equal(coos.getChannelState(a), "none");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(a, [])).ok);
  assert.equal(coos.getChannelState(a), "send");
});

test("TEST-IPCR-05/06/15: reject unauthorized cached channels before revoke, HAL rows and denied columns", () => {
  const roles = ["hal_uart","hal_stdout","hal_gpio","hal_timer","hal_i2c","hal_spi"] as const;
  const { coos, ipc, memory, runtime, debuggerId, server, lookup, receive, task } = fixture(
    roles.map((role, i) => ({ uri: "fireball://hal/" + role + "/0", role, channel: 5 + i })),
  );
  const a = lookup(runtime);
  const block = coos.runAsTask(server, () => memory.allocateShared(8));
  assert.ok(block.ok);
  const handle = block.value.handle;
  assert.deepEqual(coos.runAsTask(server, () => ipc.sendMessage(a, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
  ])), denied);
  assert.equal(memory.readSharedOwner(handle), server);
  assert.equal(coos.getChannelState(a), "none");
  for (const id of [runtime, debuggerId]) {
    assert.deepEqual(receive(id), denied);
    assert.equal(coos.getTaskState(id), "ready");
  }
  assert.deepEqual(coos.runAsTask(server, () => ipc.lookupService(uri)), denied);
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.lookupService("missing")), { ok: false, error: "err_not_found" });
  for (const [i, role] of roles.entries()) {
    const roleUri = `fireball://hal/${role}/0`;
    const id = task(role);
    assert.deepEqual(coos.runAsTask(id, () => ipc.lookupService(roleUri)), denied);
    assert.deepEqual(coos.runAsTask(id, () => ipc.sendMessage(5 + i, [])), denied);
  }
});

test("TEST-IPCR-30: role alone cannot wait, take a request or inherit a retired binding", () => {
  const { task, coos, ipc, runtime, server, lookup, receive } = fixture();
  const channel = lookup(runtime);
  const other = task("core_service");
  function reject(id: number) {
    assert.deepEqual(receive(id), denied);
    assert.deepEqual(coos.runAsTask(id, () => ipc.receiveMessage(channel)), denied);
    assert.equal(coos.getTaskState(id), "ready");
  }
  reject(other);
  assert.equal(coos.getChannelState(channel), "none");
  assert.ok(coos.terminateTask(server).ok);
  const replacement = coos.registerTask("replacement", "core_service", () => "yield", server);
  assert.ok(replacement.ok && replacement.value === server);
  const bound = task("core_service", uri);
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(channel, []));
  assert.ok(sent.ok);
  reject(other);
  reject(replacement.value);
  assert.equal(coos.getChannelState(channel), "send");
  const got = receive(bound);
  assert.ok(got.ok && got.value === sent.value);
  assert.equal(coos.runAsTask(bound, () => ipc.replyMessage(got.value, 7)), "success");
});

test("TEST-IPCR-20: task-bound URI isolates instances of the same role", () => {
  const u0 = "fireball://hal/uart/0", u1 = "fireball://hal/uart/1";
  const { task, coos, ipc, runtime, receive, lookup } = fixture([{ uri: u0, role: "hal_uart", channel: 4 }, { uri: u1, role: "hal_uart", channel: 5 }]);
  const first = task("hal_uart", u0), second = task("hal_uart", u1);
  const a = lookup(runtime, u0), b = lookup(runtime, u1);
  assert.notEqual(a, b);
  assert.deepEqual(coos.runAsTask(first, () => ipc.receiveMessage(b)), denied);
  assert.equal(receive(first).ok, false);
  assert.equal(coos.getChannelState(b), "none");
  assert.ok(coos.runAsTask(runtime, () => ipc.sendMessage(b, [])).ok);
  assert.ok(receive(second).ok);
  assert.equal(coos.getChannelState(a), "recv");
});

test("TEST-IPCR-07/08/10/14/21/22/24: failed admission and pending replies preserve the live request", () => {
  const { task, coos, ipc, runtime, server, receive, lookup, memory } = fixture();
  const edge = lookup(runtime);
  const peer = task("runtime");
  const kv = Array.from({ length: 9 }, (_, keyId) => ({ keyId, typeScope: 1, value: keyId }));
  assert.deepEqual(coos.runAsTask(runtime, () => ipc.sendMessage(edge, kv)),
    { ok: false, error: "err_message_too_large" });
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(edge, kv.slice(0, 7)));
  assert.ok(sent.ok);
  const live = () => ipc["blockPool"]["liveBlocks"].filter(block => block !== undefined);
  const [body] = live();
  assert.ok(body && live().length === 1);
  assert.equal(sent.value.senderId, runtime);
  assert.deepEqual(body.bytes.subarray(0, 8), Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1));
  const block = coos.runAsTask(peer, () => memory.allocateShared(8));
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
  assert.equal(live()[0], body);
  assert.deepEqual(body.bytes.subarray(56), Uint8Array.of(7, 0, 0, 0, 7, 0, 0, 1));
  assert.deepEqual(coos.runAsTask(runtime, () => [...sent.value.entries]), kv.slice(0, 8));
  assert.ok(coos.runAsTask(peer, () => ipc.sendMessage(edge, [])).ok);
});

test("TEST-MEM-08/10: a grant cannot be claimed in flight, after release, or by a different task", () => {
  const { coos, ipc, memory, runtime, server, debuggerId, receive } = fixture();
  const invalid = { ok: false, error: "invalid_owner" };
  assert.deepEqual(coos.runAsTask(runtime, () => memory.claimShared(0)), invalid);
  const block = coos.runAsTask(runtime, () => memory.allocateShared(32));
  assert.ok(block.ok);
  const h = block.value.handle;
  const sent = coos.runAsTask(runtime, () => ipc.sendMessage(3, [
    { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: h },
  ]));
  assert.ok(sent.ok);
  for (const id of [debuggerId, server]) assert.deepEqual(coos.runAsTask(id, () => memory.claimShared(h)), invalid);
  assert.deepEqual(memory.releaseShared(block.value), invalid);
  assert.deepEqual(memory.allocateShared(32), invalid);
  const got = receive();
  assert.ok(got.ok);
  const granted = coos.runAsTask(server, () => got.value.entries.at(0).value);
  assert.deepEqual(coos.runAsTask(server, () => memory.claimShared(h)), invalid);
  const claimed = coos.runAsTask(server, () => memory.claimShared(granted));
  assert.ok(claimed.ok && coos.runAsTask(server, () => memory.releaseShared(claimed.value)).ok);
  assert.deepEqual(coos.runAsTask(server, () => memory.claimShared(granted)), invalid);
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

test("two channels cover two destinations regardless of sender count", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 0 }, { uri: uri, role: "core_service", channel: 1 }], config: { maxChannels: 2 } });
  const { coos, ipc } = sys;
  const uart = "fireball://hal/uart/0";
  for (const role of ["runtime", "core_service", "debugger"] as const) {
    const client = coos.registerTask(role, role, () => "yield");
    assert.ok(client.ok);
    assert.deepEqual(coos.runAsTask(client.value, () => ipc.lookupService(uart)), { ok: true, value: 0 });
    assert.deepEqual(coos.runAsTask(client.value, () => ipc.lookupService("missing")), { ok: false, error: "err_not_found" });
  }
  sys.destroy();
});

test("TEST-CFG-04 / TEST-IPCR-04/05/06: all 81 default policy cells match the design matrix", () => {
  const roles = ["runtime", "core_service", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer",
    "hal_i2c", "hal_spi", "debugger"] as const;
  const rows = ["011111110", "001111110", "000000000", "000000000", "000000000", "000000000",
    "000000000", "000000000", "011111110"];
  const targets = ["core_service", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer", "hal_i2c",
    "hal_spi", "hal_uart"] as const;
  const sys = createSystem({ ipcRoutes: targets.map((role, channel) => ({ uri: "service/" + channel, role, channel })), config: { maxChannels: 8 } });
  const { ipc, coos } = sys;
  for (const [i, from] of roles.entries()) {
    for (const [j, to] of roles.entries()) {
      assert.equal(DEFAULT_RBAC_POLICY(from, to), rows[i]![j] === "1", from + " -> " + to);
    }
    const caller = coos.registerTask(from, from, () => "yield");
    assert.ok(caller.ok);
    for (const [channel, target] of targets.entries()) {
      const allowed = rows[i]![roles.indexOf(target)] === "1";
      const result: ReturnType<typeof ipc.lookupService> = coos.runAsTask(caller.value, () => ipc.lookupService("service/" + channel));
      assert.deepEqual(result, allowed ? { ok: true, value: channel } : denied);
    }
    assert.ok(coos.terminateTask(caller.value).ok);
  }
  sys.destroy();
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

function checkClockRoutes(reservedChannels: number[], expected: readonly number[]) {
  const sys = createSystem({ config: { maxChannels: 64, reservedChannels } });
  const { coos, ipc, hal } = sys;
  const calls: number[] = [];
  hal.clockGetNow = handle => {
    calls.push(handle);
    return { ok: true, value: handle === 3 ? 101n : 202n };
  };
  const observed = new Map<string, number>();
  try {
    for (const role of ["runtime", "core_service", "debugger"] as const) {
      const task = coos.registerTask(role, role, () => "yield");
      assert.ok(task.ok);
      const id = task.value;
      for (const [name, handle, value] of [["realtime", 4, 202], ["monotonic", 3, 101]] as const) {
        const uri = "fireball://hal/clock/" + name + "/0";
        const ch = coos.runAsTask(id, () => ipc.lookupService(uri));
        assert.ok(ch.ok);
        assert.equal(ch.value, expected[handle - 3]);
        calls.length = 0;
        const sent = coos.runAsTask(id, () => ipc.sendMessage(ch.value, [
          { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_NOW },
        ]));
        assert.ok(sent.ok);
        for (let i = 0; i < 16 && coos.getTaskState(id) === "blocked_send"; i++) coos.runStep();
        assert.deepEqual(calls, [handle], role + " -> " + name);
        assert.equal(sent.value.responseCode, 0);
        coos.runAsTask(id, () => {
          assert.equal(sent.value.entries.find(0x100_0000 + HAL_KV_RESULT_LO), value);
          ipc.releaseMessage(sent.value);
        });
        assert.equal(ch.value, observed.get(name) ?? ch.value);
        observed.set(name, ch.value);
      }
      assert.ok(coos.terminateTask(id).ok);
    }
    assert.notEqual(observed.get("monotonic"), observed.get("realtime"));
  } finally {
    sys.destroy();
  }
}

test("TEST-IPCR-28: all sender roles reach the clock named by the URI", () => {
  checkClockRoutes([], [18, 19]);
  checkClockRoutes([15, 18, 20], [22, 19]);
});

test("TEST-IPCR-28: one receiver per driver even when physical channels move", () => {
  const sys = createSystem({ config: { reservedChannels: [15, 18, 20] } });
  const { coos } = sys;
  for (const [index, path] of ["stdout", "stdin", "clock/monotonic", "clock/realtime"].entries()) {
    const id = sys.config.maxTasks - index;
    assert.equal(coos.getTaskState(id), "blocked_recv");
    const uri = "fireball://hal/" + path + "/0";
    const client = coos.registerTask(path, "runtime", () => "yield");
    assert.ok(client.ok);
    coos.runAsTask(client.value, () => {
      const channel = sys.ipc.lookupService(uri);
      assert.ok(channel.ok);
      assert.ok(sys.ipc.sendMessage(channel.value, []).ok);
    });
    assert.equal(coos.getTaskState(id), "ready");
    assert.equal(coos.runAsTask(id, () => coos.getCurrentTask()!.serviceUri), uri);
  }
  sys.destroy();
});

test("TEST-IPCR-28: stream commands cannot select a different driver via ARG0", () => {
  const sys = createSystem();
  const { coos, ipc, hal } = sys;
  const calls: number[] = [];
  hal.streamFlush = hal.streamClose = handle => { calls.push(handle); return { ok: true, value: undefined }; };
  const client = coos.registerTask("caller", "runtime", () => "yield");
  assert.ok(client.ok);
  for (const cmd of [HAL_CMD_FLUSH, HAL_CMD_CLOSE]) {
    const sent: ReturnType<typeof ipc.sendMessage> = coos.runAsTask(client.value, () => {
      const ch = ipc.lookupService("fireball://hal/stdout/0");
      assert.ok(ch.ok);
      return ipc.sendMessage(ch.value, [
        { typeScope: 1, keyId: HAL_KV_CMD, value: cmd },
        { typeScope: 1, keyId: HAL_KV_ARG0, value: 2 },
      ]);
    });
    assert.ok(sent.ok);
    coos.runUntilIdle(8);
    assert.equal(sent.value.responseCode, 0);
    coos.runAsTask(client.value, () => ipc.releaseMessage(sent.value));
  }
  assert.deepEqual(calls, [1, 1]);
  sys.destroy();
});

test("TEST-IPCR-28: missing HAL bindings are rejected before arming a receiver", () => {
  const sys = createSystem({ config: { maxChannels: 8 } });
  const { coos, ipc, hal } = sys;
  const before = coos.getTaskStates();
  assert.throws(() => hal.registerHalTask(coos, ipc, "unknown"), /Missing HAL driver/);
  assert.throws(() => hal.registerHalTask(coos, ipc, "fireball://hal/clock/realtime/0"), /matching service route/);
  assert.deepEqual(coos.getTaskStates(), before);
  sys.destroy();
});

test("TEST-IPCR-28: two clock requests queued before dispatch both receive replies", () => {
  const sys = createSystem();
  const { coos, ipc, hal } = sys;
  try {
    const calls: number[] = [];
    hal.clockGetNow = handle => {
      assert.equal(coos.getCurrentTask()!.id, sys.config.maxTasks - (handle - 1));
      calls.push(handle);
      return { ok: true, value: BigInt(handle) };
    };
    const requests = (["realtime", "monotonic"] as const).map(name => {
      const t = coos.registerTask(name, "runtime", () => "yield");
      assert.ok(t.ok);
      const id = t.value;
      const ch = coos.runAsTask(id, () => ipc.lookupService("fireball://hal/clock/" + name + "/0"));
      assert.ok(ch.ok);
      const sent = coos.runAsTask(id, () => ipc.sendMessage(ch.value, [
        { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_NOW },
      ]));
      assert.ok(sent.ok);
      return { id, msg: sent.value, expected: name === "realtime" ? 4 : 3 };
    });
    for (let n = 0; n < 16 && calls.length < 2; n++) coos.runStep();
    assert.deepEqual(calls.sort(), [3, 4]);
    for (const { id, msg, expected } of requests) {
      assert.equal(msg.responseCode, 0);
      coos.runAsTask(id, () => {
        assert.equal(msg.entries.find(0x100_0000 + HAL_KV_RESULT_LO), expected);
        ipc.releaseMessage(msg);
      });
    }
  } finally {
    sys.destroy();
  }
});

test("TEST-CFG-10 / TEST-IPCR-02/04/16: 14 permissions share five distinct physical channels", () => {
  const roles = ["runtime", "core_service", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer",
    "hal_i2c", "hal_spi", "debugger"] as const;
  const targets = ["core_service", "hal_stdout", "hal_stdout", "hal_timer", "hal_timer"] as const;
  for (const [reserved, expected] of [[[0, 6], [5, 1, 2, 3, 4]], [[2, 4], [0, 1, 5, 3, 6]]] as const) {
    const channels = planIpcChannels(7, targets.length, reserved);
    const ipcRoutes = targets.map((role, i) => ({ uri: "endpoint/" + i, role, channel: channels[i]! }));
    const sys = createSystem({ ipcRoutes: ipcRoutes.reverse(), config: { maxChannels: 7, reservedChannels: reserved } });
    const { ipc, coos } = sys;
    assert.deepEqual(channels, expected);
    const blocks = ipc.availableMessageBlocks;
    let permissions = 0;
    for (const role of roles) {
      const task = coos.registerTask(role, role, () => "yield");
      assert.ok(task.ok);
      coos.runAsTask(task.value, () => {
        for (const [i, target] of targets.entries()) {
          const allowed = role === "runtime" || role === "debugger" ||
            (role === "core_service" && target !== "core_service");
          const channel = expected[i]!;
          assert.deepEqual(ipc.lookupService("endpoint/" + i), allowed ? { ok: true, value: channel } : denied);
          if (allowed) permissions++;
          else assert.deepEqual(ipc.sendMessage(channel, []), denied);
        }
        for (const id of [-1, ...reserved, 7]) {
          assert.deepEqual(ipc.sendMessage(id, []), { ok: false, error: "err_not_found" });
        }
      });
      assert.ok(coos.terminateTask(task.value).ok);
    }
    assert.equal(permissions, 14);
    assert.equal(ipc.availableMessageBlocks, blocks);
    sys.destroy();
  }
});

test("TEST-IPCR-01: construction snapshots both directions of the route table", () => {
  const endpoint = { uri: "fireball://hal/uart/0", role: "hal_uart" as const, channel: 3 };
  const routes = [endpoint];
  const sys = createSystem({ ipcRoutes: routes });
  const { coos, ipc } = sys;
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  endpoint.uri = "fireball://hal/uart/99";
  endpoint.channel = 4;
  routes.push({ ...endpoint, uri: "another", channel: 5 });
  coos.runAsTask(client.value, () => {
    const missing = { ok: false, error: "err_not_found" };
    assert.deepEqual(ipc.lookupService("fireball://hal/uart/0"), { ok: true, value: 3 });
    for (const route of routes) {
      assert.deepEqual(ipc.lookupService(route.uri), missing);
      assert.deepEqual(ipc.sendMessage(route.channel, []), missing);
    }
  });
  sys.destroy();
});

test("TEST-CFG-10/11: reject overcommit, reservation conflicts and destinations without a sender", () => {
  assert.throws(() => planIpcChannels(6, 5, [0, 5]), /Insufficient/);
  for (const reservedChannels of [[7, 7], [32], [-1], [1.5], Array.from({ length: 28 }, (_, i) => i)]) {
    assert.throws(() => createSystem({ config: { maxChannels: 32, reservedChannels } }), /reservation|Insufficient/);
  }
  const endpoint = { uri: "allowed", role: "hal_timer" as const, channel: 0 };
  const create = (ipcRoutes: readonly (typeof endpoint)[]) => createSystem({ ipcRoutes, config: { maxChannels: 3, reservedChannels: [2] } });
  assert.throws(() => create([{ ...endpoint, channel: 2 }]), /reservation/);
  assert.throws(() => create([endpoint, { ...endpoint, channel: 1 }]), /Duplicate service URI/);
  assert.throws(() => create([endpoint, { ...endpoint, uri: "other" }]), /reservation/);
  assert.throws(() => createSystem({ ipcRoutes: [{ uri: "denied", role: "debugger", channel: 0 }] }), /sender/);
  assert.throws(() => create([{ ...endpoint, channel: 3 }]), /reservation/);
  assert.throws(() => createSystem({ ipcRoutes: [endpoint], config: { maxRouterServices: 1, maxChannels: 32 } }),
    /Insufficient IPC routes/);
  assert.throws(() => createSystem({ ipcRoutes: [endpoint], services: [
    { name: endpoint.uri, role: "core_service", createStep: () => assert.fail("started before validation") },
  ] }), /destination role mismatch/);
  const sys = create([endpoint]);
  sys.destroy();
});

test("TEST-IPCR-08/10: cancellation releases the destination after repeated contention", () => {
  const { coos, ipc, runtime, debuggerId, server, lookup, receive, task } = fixture();
  const channel = lookup(runtime);
  const send = (id: number, value: number) => coos.runAsTask(id, () =>
    ipc.sendMessage(channel, [{ typeScope: 1, keyId: 1, value }]));
  const first = send(runtime, 11);
  assert.ok(first.ok);
  const available = ipc.availableMessageBlocks;
  for (const delivered of [false, true]) {
    if (delivered) assert.deepEqual(receive(), first);
    for (let i = 0; i < 2; i++) assert.deepEqual(send(debuggerId, 22), busy);
    assert.equal(ipc.availableMessageBlocks, available);
    assert.equal(coos.getTaskState(debuggerId), "ready");
    assert.equal(coos.getTaskState(runtime), "blocked_send");
  }
  assert.ok(coos.terminateTask(server).ok);
  assert.equal(first.value.cancelled, true);
  assert.equal(coos.getTaskState(runtime), "ready");
  const replacement = task("core_service", uri);
  const second = send(debuggerId, 22);
  assert.ok(second.ok);
  const received = receive(replacement);
  assert.ok(received.ok && received.value === second.value);
  coos.runAsTask(replacement, () => {
    assert.equal(received.value.entries.at(0).value, 22);
    assert.equal(ipc.replyMessage(received.value, 202), "success");
  });
  assert.equal(second.value.responseCode, 202);
});

test("TEST-SYS-42 / TEST-INT-80: one exact URI resolution serves two sends to the bound receiver", t => {
  const other = uri + "0";
  const { ipc, coos, runtime, lookup, server, task, receive } = fixture([
    { uri: other, role: "core_service", channel: 4 },
  ]);
  const peer = task("core_service", other);
  const resolve = t.mock.method(ipc, "lookupService");
  // Receiver authorization has its own URI checks. Count only the send interval.
  const find = t.mock.fn(ipc["findRoute"].bind(ipc));
  ipc["findRoute"] = find;
  const channel = lookup(runtime, uri);
  assert.equal(channel, 3);
  assert.equal(resolve.mock.callCount(), 1);
  assert.equal(find.mock.callCount(), 1);
  for (const code of [11, 12]) {
    find.mock.resetCalls();
    const sent = coos.runAsTask(runtime, (): ReturnType<typeof ipc.sendMessage> => ipc.sendMessage(channel, []));
    assert.ok(sent.ok);
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(find.mock.callCount(), 0);
    assert.deepEqual(coos.runAsTask(peer, (): ReturnType<typeof ipc.receiveMessage> => ipc.receiveMessage(channel)), denied);
    const delivered = receive(server);
    assert.ok(delivered.ok);
    assert.equal(delivered.value, sent.value);
    assert.equal(coos.runAsTask(server, () => ipc.replyMessage(delivered.value, code)), "success");
    assert.equal(coos.getTaskState(runtime), "ready");
    ipc.releaseMessage(sent.value);
  }
});
