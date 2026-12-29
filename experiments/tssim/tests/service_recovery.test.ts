import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { planTasks } from "../src/tier1_core/config.ts";
import { loadServiceFromUri, type FaultReporter } from "../src/tier1_interface/service.ts";
import type { IpcMessage } from "../src/tier1_interface/ipc.ts";
import { IPC_RESPONSE_PENDING } from "../src/tier1_interface/ipc.ts";

const uri = "fireball://hal/uart/0";

test("TEST-IPCR-30: a faulted instance cannot receive while its TCB still exists", () => {
  let result: string | undefined;
  const sys = createSystem({ services: [{
    name: uri, role: "hal_uart", step: svc => {
      svc.fail("before receive");
      const got = sys.ipc.receiveMessage();
      result = got.ok ? "received" : got.error;
      return "done";
    },
  }] });
  const { coos, ipc } = sys;
  assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  const sent = coos.runAsTask(client.value, () => ipc.sendMessage(3, []));
  assert.ok(sent.ok);
  coos.runStep();
  assert.equal(result, "err_permission_denied");
  assert.equal(sent.value.cancelled, true);
  sys.destroy();
});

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
    assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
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
      { name: "peer", step: () => "yield" },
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
  assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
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
    { name: "peer", step: () => "yield" },
    { name: "target", createStep: () => () => "yield", policy: { restartDelaysMs: [0, 0] }, bindFaultReporter: report => {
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

for (const stage of ["factory", "bind", "reclaim", "destroy"] as const) {
  test(`TEST-SVC-19: keep UART until the dependent returns from ${stage}`, () => {
    const reports: FaultReporter[] = [];
    const events: string[] = [];
    function stop() {
      assert.equal(sys.services[1]!.currentState, null);
      if (stage === "destroy") sys.destroy();
      else assert.equal(sys.shutdownServices(), false);
      assert.equal(sys.services[0]!.currentState, "running");
      assert.notEqual(sys.coos.state, "shutdown");
      events.push("return");
    }
    const sys = createSystem({ services: [
      { name: uri, role: "hal_uart", step: () => "yield" },
      { name: "fireball://core/service/0", role: "core_service", dependencies: [uri],
        policy: { restartDelaysMs: [0] },
        createStep: () => {
          if (reports.length && stage === "factory") stop();
          return () => "yield";
        },
        bindFaultReporter: report => {
          if (reports.length && stage === "bind") stop();
          reports.push(report);
        },
      },
    ] });
    const reclaim = sys.ipc.reclaimTaskBlocks.bind(sys.ipc);
    let first = true;
    sys.ipc.reclaimTaskBlocks = id => {
      if (first) {
        first = false;
        if (stage === "reclaim" || stage === "destroy") stop();
        events.push("core");
      }
      return reclaim(id);
    };
    assert.ok(reports[0]!("fault"));
    assert.deepEqual(events, stage === "factory" || stage === "bind"
      ? ["core", "return"] : ["return", "core"]);
    assert.equal(reports.length, stage === "bind" ? 2 : 1);
    assert.ok(reports.every(report => !report("late")));
    assert.ok(sys.services.every(s => s.currentState === null));
    if (stage === "destroy") assert.equal(sys.coos.state, "shutdown");
    sys.destroy();
  });
}

test("TEST-SVC-20: reject the entire registry before invoking any factory", () => {
  let calls = 0;
  const step = () => "yield" as const;
  const first = { name: "first", createStep: () => { calls++; return step; } };
  // @ts-expect-error A JavaScript caller can omit both entry points.
  assert.throws(() => createSystem({ services: [first, { name: "missing" }] }), /exactly one/);
  // @ts-expect-error Both bindings are ambiguous.
  assert.throws(() => createSystem({ services: [first, { name: "both", step, createStep: () => step }] }), /exactly one/);
  // @ts-expect-error Even a zero delay requests a new lifetime.
  assert.throws(() => createSystem({ services: [first, { name: "once", step, policy: { restartDelaysMs: [0] } }] }), /requires createStep/);
  assert.equal(calls, 0);
});

test("TEST-SVC-20: invalid dependency graphs and HAL collisions precede factories", () => {
  let calls = 0;
  const createStep = () => { calls++; return () => "yield" as const; };
  const peer = { name: "peer", createStep };
  const uart = { name: uri, role: "hal_uart" as const, createStep };
  const core = { name: "core", dependencies: [uri], createStep };
  for (const services of [
    [peer, core], [peer, { ...uart, dependencies: [uri] }],
    [peer, core, { ...uart, dependencies: ["core"] }],
  ]) assert.throws(() => createSystem({ services }), /Missing or cyclic/);
  assert.throws(() => createSystem({ services: [peer, uart, uart] }), /Duplicate service URI/);
  assert.throws(() => createSystem({ services: [peer, { ...uart, name: "fireball://hal/stdin/0" }] }),
    /Duplicate service URI/);
  assert.equal(calls, 0);
  const sys = createSystem({ services: [core, uart, { ...uart, name: "fireball://hal/uart/1" }] });
  assert.deepEqual(sys.services.map(s => s.name), [uri, "core", "fireball://hal/uart/1"]);
  assert.equal(calls, 3);
  sys.destroy();
});

test("TEST-SVC-20: active HAL bindings are exclusive until TCB retirement", () => {
  const sys = createSystem();
  const register = (name: string) => sys.coos.registerTask(name, "hal_uart", () => "yield", undefined, uri);
  const first = register("uart");
  assert.ok(first.ok);
  const states = sys.coos.getTaskStates();
  assert.throws(() => register("alias"), /Service already active/);
  assert.throws(() => sys.hal.registerHalTask(sys.coos, "timer alias", "hal_timer"),
    /Service already active/);
  assert.deepEqual(sys.coos.getTaskStates(), states);
  assert.ok(sys.coos.terminateTask(first.value).ok);
  assert.ok(register("replacement").ok);
  sys.destroy();
});
test("TEST-SVC-20: a factory returning the failed handler cannot publish it again", () => {
  const reports: FaultReporter[] = [];
  const step = () => "yield" as const;
  let attempts = 0;
  const delays = [0];
  const sys = createSystem({ services: [{
    name: uri, createStep: () => { attempts++; return step; }, policy: { restartDelaysMs: delays },
    bindFaultReporter: report => reports.push(report),
  }] });
  delays.length = 0;
  assert.ok(reports[0]!("fault"));
  assert.equal(attempts, 2);
  assert.equal(sys.services[0]!.currentState, null);
  assert.equal(reports.length, 1);
  sys.destroy();
});

test("TEST-CFG-12: five slots cover control replies, two services and delayed recovery", () => {
  let now = 0n;
  const reports: FaultReporter[] = [];
  const ids = new Map<number, number>();
  const sys = createSystem({ config: { maxTasks: 5, maxChannels: 32 }, clock: () => now, services: [
    { name: "client", role: "runtime", step: () => "yield" },
    { name: "worker", policy: { restartDelaysMs: [5] }, bindFaultReporter: r => reports.push(r),
      createStep: () => () => { ids.set(reports.length, sys.coos.getCurrentTask()!.id); return "yield"; } },
  ] });
  const { coos, ipc, vsoc } = sys;
  const status = () => {
    const sent = coos.runAsTask(2, () => {
      const channel = ipc.lookupService(vsoc.controlUri);
      assert.ok(channel.ok);
      return ipc.sendMessage(channel.value, [{ typeScope: 1, keyId: 0, value: 0 }]);
    });
    assert.ok(sent.ok);
    coos.runUntilIdle(12);
    assert.equal(coos.getTaskState(2), "ready");
    assert.equal(coos.getTaskState(3), "blocked_recv");
    coos.runAsTask(2, () => {
      assert.equal(sent.value.responseCode, 0);
      assert.equal(sent.value.entries.find(0x100_0001), 0);
      ipc.releaseMessage(sent.value);
    });
  };
  assert.equal(coos.registerTask("extra", "runtime", () => "yield").ok, false);
  status();
  assert.equal(reports[0]!("failure"), true);
  coos.runUntilIdle(6);
  assert.equal(coos.getTaskState(1), "blocked_timer");
  status();
  now = 5_000_000n;
  coos.runUntilIdle(8);
  assert.equal(sys.services[1]!.restarts, 1);
  assert.deepEqual([...ids], [[1, 1], [2, 1]]);
  status();
  sys.destroy();
});

test("TEST-CFG-12: capacity includes debug and a vacant service slot stays reserved", () => {
  let creations = 0;
  const service = { name: "worker", createStep: () => { creations++; return () => "yield" as const; } };
  assert.throws(() => createSystem({ mode: "debug", config: { maxTasks: 4 }, services: [service] }), /exceed maxTasks/);
  assert.equal(creations, 0);
  const sys = createSystem({ config: { maxTasks: 5 }, services: [service] });
  assert.ok(sys.shutdownServices());
  const { coos } = sys;
  const run = () => "yield" as const;
  assert.equal(coos.registerTask("claim", "runtime", run, 2).ok, false);
  assert.equal(coos.registerTask("copy", "runtime", run, { id: 2 }).ok, false);
  assert.ok(coos.registerTask("named", "runtime", run, 1).ok);
  assert.equal(coos.registerTask("second", "runtime", run).ok, false);
  assert.ok(coos.terminateTask(1).ok);
  assert.deepEqual(coos.registerTask("guest", "runtime", run), { ok: true, value: 1 });
  assert.equal(coos.registerTask("overflow", "runtime", run).ok, false);
  sys.destroy();
});

for (const delivered of [false, true]) {
  for (const fault of [false, true]) {
    test(`TEST-SVC-16: shutdown holds a synchronous request, delivered=${delivered}, fault=${fault}`, () => {
      const reports: FaultReporter[] = [];
      const sys = createSystem({ services: [
        { name: uri, role: "hal_uart", createStep: () => () => "yield",
          policy: { restartDelaysMs: [0] }, bindFaultReporter: report => reports.push(report) },
        { name: "fireball://core/a/0", role: "core_service", dependencies: [uri],
          step: () => "yield", bindFaultReporter: report => reports.push(report) },
      ] });
      const { coos, ipc } = sys;
      const slots = planTasks(sys.config, 2).services;
      const dst = slots[0]!.id, src = slots[1]!.id;
      const client = coos.registerTask("peer", "runtime", () => "yield");
      assert.ok(client.ok);
      assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
      const cached = coos.runAsTask(client.value, () => ipc.lookupService(uri));
      assert.ok(cached.ok);
      const retry = () => coos.runAsTask(client.value, () => ipc.sendMessage(cached.value, []));
      const sent = coos.runAsTask(src, () => ipc.sendMessage(3, []));
      assert.ok(sent.ok);
      const receive = () => coos.runAsTask(dst, () => ipc.receiveMessage());
      if (delivered) assert.deepEqual(receive(), sent);
      assert.equal(sys.shutdownServices(), false);
      assert.deepEqual(sys.services.map(s => s.currentState), ["running", "running"]);
      assert.throws(() => reports[1]!("forced"), /panic: forced exit of a blocked service sender/);
      assert.deepEqual(retry(), { ok: false, error: "err_busy" });
      if (fault) {
        assert.equal(reports[0]!("device failure"), true);
        assert.equal(sent.value.cancelled, true);
        assert.equal(sent.value.responseCode, IPC_RESPONSE_PENDING);
      } else {
        if (!delivered) assert.deepEqual(receive(), sent);
        assert.equal(coos.runAsTask(dst, () => ipc.replyMessage(sent.value, 202)), "success");
        assert.equal(sent.value.responseCode, 202);
        assert.notEqual(sent.value.cancelled, true);
      }
      assert.equal(coos.getTaskState(src), "ready");
      assert.equal(sys.shutdownServices(), true);
      assert.deepEqual(retry(), { ok: false, error: "err_not_found" });
      assert.equal(coos.hasRequest(3), false);
      assert.deepEqual(sys.services.map(s => s.currentState), [null, null]);
      assert.equal(reports.length, 2);
      sys.destroy();
    });
  }
}

test("TEST-SVC-16: an explicit service load after normal exit reuses the cached channel", () => {
  const sys = createSystem();
  const { ipc, coos } = sys;
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  assert.equal(ipc.registerService(uri, "hal_uart", 3), "success");
  const cached = coos.runAsTask(client.value, () => ipc.lookupService(uri));
  assert.ok(cached.ok);
  const send = () => coos.runAsTask(client.value, () => ipc.sendMessage(cached.value, []));
  const handled: IpcMessage[] = [];
  for (const code of [77, 202]) {
    const service = loadServiceFromUri(uri, coos, "hal_uart", () => {
      const incoming = ipc.receiveMessage();
      if (!incoming.ok) return "blocked";
      handled.push(incoming.value);
      assert.equal(ipc.replyMessage(incoming.value, code), "success");
      return "done";
    });
    assert.ok(service.ok);
    const sent = send();
    assert.ok(sent.ok);
    coos.runUntilIdle(6);
    assert.equal(service.value.currentState, null);
    assert.equal(handled.at(-1), sent.value);
    assert.equal(sent.value.responseCode, code);
    coos.runAsTask(client.value, () => ipc.releaseMessage(sent.value));
  }
  assert.equal(handled.length, 2);
  assert.notEqual(handled[0], handled[1]);
  sys.destroy();
});
