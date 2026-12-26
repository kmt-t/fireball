import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import type { FaultReporter } from "../src/tier1_interface/service.ts";
import type { IpcMessage } from "../src/tier1_interface/ipc.ts";
import { IPC_RESPONSE_PENDING } from "../src/tier1_interface/ipc.ts";

const uri = "fireball://hal/uart/0";
for (const delivered of [true, false]) {
  test(`TEST-SVC-12: new instance receives only fresh requests, delivered=${delivered}`, () => {
    const writes: IpcMessage[] = [];
    let creations = 0;
    const reporters: FaultReporter[] = [];
    const sys = createSystem({ services: [{
      name: uri, role: "hal_uart", policy: { restartDelaysMs: [0] },
      bindFaultReporter: report => reporters.push(report),
      createStep: () => {
        const generation = ++creations;
        let request: IpcMessage | undefined;
        return () => {
          if (!delivered && generation === 1) throw new Error("before receive");
          if (!request) {
            const got = sys.ipc.receiveMessage();
            if (!got.ok) return "blocked";
            request = got.value;
          }
          writes.push(request);
          if (generation === 1) throw new Error("after device write");
          assert.equal(sys.ipc.replyMessage(request, 77), "success");
          request = undefined;
          return "yield";
        };
      },
    }] });
    const { ipc, coos } = sys;
    assert.equal(ipc.registerService(uri, "hal_uart", 3, true), "success");
    const client = coos.registerTask("client", "runtime", () => "yield");
    assert.ok(client.ok);
    const send = () => coos.runAsTask(client.value, () => ipc.sendMessage(3, []));
    const old = sys.services[0]!;
    const blocks = ipc.availableMessageBlocks;
    const first = send();
    assert.ok(first.ok);
    coos.runStep();
    assert.equal(first.value.cancelled, true);
    assert.equal(first.value.responseCode, IPC_RESPONSE_PENDING);
    assert.equal(coos.getTaskState(client.value), "ready");
    assert.equal(ipc.availableMessageBlocks, blocks);
    assert.equal(old.currentState, null);
    assert.equal(creations, 2);
    assert.notEqual(sys.services[0], old);
    assert.equal(reporters[0]!("stale"), false);
    coos.runUntilIdle(6);
    assert.equal(writes.length, delivered ? 1 : 0);
    assert.equal(sys.services[0]!.restarts, 1);
    const second = send();
    assert.ok(second.ok);
    coos.runUntilIdle(6);
    assert.equal(second.value.responseCode, 77);
    assert.equal(writes.filter(m => m === first.value).length, delivered ? 1 : 0);
    assert.equal(writes.at(-1), second.value);
    sys.destroy();
  });
}

test("TEST-SVC-13: recovery observes the deadline, exhaustion stays local, shutdown cancels the timer", () => {
  for (const shutdown of [true, false]) {
    let now = 0n, calls = 0;
    const sys = createSystem({ clock: () => now, services: [
      { name: "peer" },
      { name: uri, role: "hal_uart", policy: { restartDelaysMs: [5] },
        createStep: () => () => { calls++; throw new Error("failed"); } },
    ] });
    const { coos, ipc } = sys;
    assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
    const client = coos.registerTask("client", "runtime", () => "yield");
    assert.ok(client.ok);
    coos.runUntilIdle(4);
    assert.equal(calls, 1);
    assert.deepEqual(coos.runAsTask(client.value, () => ipc.sendMessage(3, [])), { ok: false, error: "err_not_found" });
    now = 4_999_999n;
    coos.runUntilIdle(4);
    assert.equal(calls, 1);
    if (shutdown) assert.ok(sys.shutdownServices());
    now++;
    coos.runUntilIdle(12);
    assert.equal(calls, shutdown ? 1 : 2);
    assert.equal(sys.services[1]!.currentState, null);
    assert.equal(sys.services[0]!.currentState, shutdown ? null : "running");
    assert.equal(coos.state, "operational");
    sys.destroy();
  }
});

test("TEST-SVC-18: a delayed fault cannot cancel the replacement's live request after TCB ID reuse", () => {
  const reports: FaultReporter[] = [];
  const ids: number[] = [];
  const reasons: string[] = [];
  const sys = createSystem({ services: [{
    name: uri, role: "hal_uart",
    policy: { restartDelaysMs: [0], onEventRestart: (_name, why) => reasons.push(why) },
    bindFaultReporter: report => reports.push(report),
    createStep: () => () => {
      ids.push(sys.coos.getCurrentTask()!.id);
      return sys.ipc.receiveMessage().ok ? "yield" : "blocked";
    },
  }] });
  const { coos, ipc } = sys;
  assert.equal("notifyServiceFault" in sys, false);
  assert.equal("onTaskTerminated" in coos, false);
  assert.equal("fail" in sys.services[0]!, false);
  assert.equal(ipc.registerService(uri, "hal_uart", 3, true), "success");
  coos.runStep();
  const old = reports[0]!;
  assert.equal(old("first"), true);
  assert.equal(reports.length, 2);
  const fresh = sys.services[0]!;
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  const sent = coos.runAsTask(client.value, () => ipc.sendMessage(3, []));
  assert.ok(sent.ok);
  coos.runStep();
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(old("duplicate"), false);
  assert.equal(old("delayed"), false);
  assert.equal(sys.services[0], fresh);
  assert.equal(fresh.currentState, "running");
  assert.deepEqual(reasons, ["first"]);
  assert.equal(coos.getTaskState(client.value), "blocked_send");
  assert.equal(!!sent.value.cancelled, false);
  assert.equal(reports[1]!("second"), true);
  assert.equal(reports[1]!("duplicate"), false);
  assert.equal(sent.value.cancelled, true);
  assert.equal(coos.getTaskState(client.value), "ready");
  assert.equal(fresh.currentState, null);
  sys.destroy();
});

test("TEST-SVC-18: an unbound or consumed reporter cannot affect a peer or a later attempt", () => {
  const reports: FaultReporter[] = [];
  let binds = 0;
  const sys = createSystem({ services: [
    { name: "peer" },
    { name: "target", policy: { restartDelaysMs: [0, 0] }, bindFaultReporter: report => {
      reports.push(report);
      if (++binds === 2) throw new Error("failed initialization");
    } },
  ] });
  const peer = sys.services[0]!;
  assert.ok(reports[0]!("first"));
  assert.equal(reports.length, 3);
  assert.equal(reports[1]!("failed attempt"), false);
  assert.equal(reports[0]!("duplicate"), false);
  assert.equal(sys.services[1]!.currentState, "running");
  assert.equal(sys.services[0], peer);
  assert.equal(peer.currentState, "running");
  sys.shutdownServices();
  assert.equal(reports[2]!("after shutdown"), false);
  sys.destroy();
});

for (const stop of [false, true]) {
  test(`TEST-SVC-19: reclaim and start return before publication, shutdown=${stop}`, () => {
    const reports: FaultReporter[] = [];
    const events: string[] = [];
    const sys = createSystem({ services: [{
      name: uri, role: "hal_uart",
      policy: { restartDelaysMs: [0], onEventRestart: () => events.push("published") },
      createStep: () => () => "yield",
      bindFaultReporter: report => {
        if (reports.length) {
          assert.deepEqual(events, ["reclaimed"]);
          assert.equal(sys.services[0]!.currentState, null);
          assert.equal(report("during start"), false);
          if (stop) sys.shutdownServices();
          events.push("bound");
        }
        reports.push(report);
      },
    }] });
    const reclaim = sys.ipc.reclaimTaskBlocks.bind(sys.ipc);
    sys.ipc.reclaimTaskBlocks = id => {
      assert.equal(sys.services[0]!.currentState, null);
      assert.equal(reports.length, 1);
      assert.equal(reports[0]!("during cleanup"), false);
      const result = reclaim(id);
      events.push("reclaimed");
      return result;
    };
    assert.equal(reports[0]!("fault"), true);
    assert.deepEqual(events, stop ? ["reclaimed", "bound"] : ["reclaimed", "bound", "published"]);
    assert.equal(sys.services[0]!.currentState, stop ? null : "running");
    if (stop) assert.equal(reports[1]!("after shutdown"), false);
  });
}
