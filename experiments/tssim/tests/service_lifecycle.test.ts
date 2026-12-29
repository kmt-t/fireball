import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { planTasks } from "../src/tier1_core/config.ts";
import type { Result, ChannelId } from "../src/tier1_core/types.ts";
import type { IpcStatus } from "../src/tier1_interface/ipc.ts";
import type { FaultReporter, ServiceLoadResult } from "../src/tier1_interface/service.ts";

const uart = "fireball://hal/uart/0";
const peer = "fireball://hal/uart/1";
const core = "fireball://core/service/0";

test("TEST-SVC-01/TEST-SVC-02/TEST-SVC-08/TEST-SVC-09/TEST-SVC-16/TEST-SVC-20: publish a fixed URI only after startup, reopen its cached route", () => {
  let outcome: ServiceLoadResult = "retry";
  const reports: FaultReporter[] = [];
  const sys = createSystem({ services: [
    { name: uart, role: "hal_uart", autoStart: false, prepare: () => outcome,
      createStep: () => {
        assert.equal(sys.servicePhase(uart), "starting");
        assert.deepEqual(send(), { ok: false, error: "err_not_found" });
        return () => {
          const got = sys.ipc.receiveMessage();
          if (!got.ok) return "blocked";
          sys.ipc.replyMessage(got.value, 202);
          return "yield";
        };
      },
      bindFaultReporter(report) {
        assert.equal(report("early"), false);
        reports.push(report);
      } },
    { name: peer, role: "hal_uart", step: () => "yield" },
  ] });
  const { coos, ipc } = sys;
  const id = planTasks(sys.config, 2).services[0]!.id;
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  assert.equal(ipc.registerService(uart, "hal_uart", 3), "success");
  let channel = 3;
  const send = () => coos.runAsTask(client.value, () => ipc.sendMessage(channel, []));
  const other = sys.services[1];
  assert.equal(sys.loadService("unknown"), "panic");
  for (outcome of ["retry", "restart", "panic"] as const) {
    assert.equal(sys.loadService(uart), outcome);
    assert.equal(sys.servicePhase(uart), null);
    assert.equal(coos.getTaskState(id), null);
    assert.throws(() => sys.startService(uart), /not ready/);
  }
  outcome = "success";
  for (let i = 0; i < 2; ++i) {
    assert.equal(sys.loadService(uart), "success");
    assert.equal(sys.servicePhase(uart), "loaded");
    assert.equal(coos.getTaskState(id), null);
    assert.deepEqual(send(), { ok: false, error: "err_not_found" });
    assert.throws(() => sys.loadService(uart), /already active/);
    assert.ok(sys.startService(uart));
    const active = sys.services[0]!;
    assert.equal(active.restarts, i);
    assert.throws(() => sys.loadService(uart), /already active/);
    assert.equal(sys.services[0], active);
    if (i === 0) {
      const route: Result<ChannelId, IpcStatus> = coos.runAsTask(client.value, () => ipc.lookupService(uart));
      assert.ok(route.ok);
      channel = route.value;
    }
    const sent = send();
    assert.ok(sent.ok);
    assert.equal(sys.stopService(uart), false);
    coos.runUntilIdle(10);
    assert.equal(sent.value.responseCode, 202);
    coos.runAsTask(client.value, () => ipc.releaseMessage(sent.value));
    assert.equal(sys.servicePhase(uart), null);
    assert.equal(active.currentState, null);
    assert.equal(reports[i]!("stale"), false);
    assert.deepEqual(send(), { ok: false, error: "err_not_found" });
    assert.equal(sys.services[1], other);
    assert.equal(sys.servicePhase(peer), "running");
  }
  sys.destroy();
});

for (const global of [false, true]) {
  test(`TEST-SVC-17: busy user holds two providers and their dependencies, global=${global}`, () => {
    const sys = createSystem({ services: [
      { name: peer, role: "hal_uart", step: () => "yield" },
      { name: core, dependencies: ["middle"], step: () => {
        const got = sys.ipc.receiveMessage();
        if (!got.ok) return "blocked";
        sys.ipc.replyMessage(got.value, 77);
        return "yield";
      } },
      { name: "middle", dependencies: [uart, "timer"], step: () => "yield" },
      { name: uart, role: "hal_uart", step: () => "yield" },
      { name: "timer", step: () => "yield" },
      { name: "late", autoStart: false, dependencies: [uart], step: () => "yield" },
    ] });
    const { coos, ipc } = sys;
    const client = coos.registerTask("client", "runtime", () => "yield");
    assert.ok(client.ok);
    assert.equal(ipc.registerService(core, "core_service", 3), "success");
    const sent = coos.runAsTask(client.value, () => ipc.sendMessage(3, []));
    assert.ok(sent.ok);
    assert.deepEqual(sys.services.map(s => s.name), [peer, uart, "timer", "middle", core, "late"]);
    if (global) {
      assert.equal(sys.shutdownServices(), false);
      assert.equal(sys.servicePhase(peer), "running");
    } else {
      assert.equal(sys.stopService(uart), false);
      assert.equal(sys.stopService("middle"), false);
      assert.equal(sys.stopService(core), false);
      assert.ok(sys.stopService(peer));
      assert.equal(sys.servicePhase(peer), null);
    }
    assert.equal(sys.loadService("late"), "restart");
    for (const name of [uart, "timer", "middle", core]) assert.equal(sys.servicePhase(name), "running");
    coos.runUntilIdle(12);
    assert.equal(sent.value.responseCode, 77);
    for (const name of [uart, "middle", core]) assert.equal(sys.servicePhase(name), null);
    assert.equal(sys.servicePhase("timer"), global ? null : "running");
    sys.destroy();
  });
}

test("TEST-SVC-04/TEST-SVC-05/TEST-SVC-11/TEST-SVC-13/TEST-SVC-14/TEST-SVC-19: deadline starts after reclaim, stability starts at publication", () => {
  let now = 0n;
  let loads = 0;
  const reports: FaultReporter[] = [];
  const sys = createSystem({ clock: () => now, services: [
    { name: peer, step: () => "yield" },
    { name: uart, dependencies: [peer], policy: { restartDelaysMs: [10], resetAfterMs: 100 },
      prepare: () => { loads++; return "success"; }, createStep: () => () => "yield",
      bindFaultReporter(report) {
        if (reports.length) {
          assert.equal(sys.servicePhase(uart), "starting");
          now += 1_000_000n;
        }
        reports.push(report);
      } },
  ] });
  const old = sys.services[1];
  const other = sys.services[0];
  const reclaim = sys.ipc.reclaimTaskBlocks.bind(sys.ipc);
  sys.ipc.reclaimTaskBlocks = id => {
    if (now === 1_000_000n) {
      assert.equal(sys.servicePhase(uart), "faulted");
      assert.equal(reports[0]!("duplicate"), false);
      now = 12_000_000n;
    }
    reclaim(id);
  };
  now = 1_000_000n;
  assert.ok(reports[0]!("first"));
  assert.equal(sys.servicePhase(uart), "recovery_wait");
  now = 21_999_999n;
  sys.coos.runUntilIdle(6);
  assert.equal(loads, 1);
  now++;
  sys.coos.runUntilIdle(6);
  assert.equal(now, 23_000_000n);
  assert.equal(loads, 2);
  assert.notEqual(sys.services[1], old);
  assert.equal(old?.currentState, null);
  now += 100_000_000n;
  assert.ok(reports[1]!("stable"));
  assert.equal(sys.servicePhase(uart), "recovery_wait");
  assert.ok(sys.stopService(uart));
  now += 200_000_000n;
  sys.coos.runUntilIdle(6);
  assert.equal(loads, 2);
  assert.equal(sys.servicePhase(uart), null);
  assert.equal(sys.loadService(uart), "success");
  assert.ok(sys.startService(uart));
  assert.ok(sys.stopService(uart));
  assert.equal(reports[2]!("stale"), false);
  assert.equal(sys.services[0], other);
  assert.equal(other?.currentState, "running");
  sys.destroy();
});

for (const during of ["loaded", "factory", "bind", "reclaim", "wait"] as const) {
  test(`TEST-SVC-15/TEST-SVC-17/TEST-SVC-19: individual stop holds a provider during ${during}`, () => {
    let report: FaultReporter | undefined;
    const stopProvider = () => {
      assert.equal(sys.stopService(uart), false);
      assert.equal(sys.servicePhase(uart), "running");
    };
    const sys = createSystem({ services: [
      { name: uart, step: () => "yield" },
      { name: core, dependencies: [uart], autoStart: false,
        policy: { restartDelaysMs: during === "wait" ? [10] : [] },
        createStep: () => {
          if (during === "factory") stopProvider();
          return () => "yield";
        },
        bindFaultReporter(r) {
          report = r;
          if (during === "bind") stopProvider();
        } },
    ] });
    assert.equal(sys.loadService(core), "success");
    if (during === "loaded") stopProvider();
    const active = during === "reclaim" || during === "wait";
    assert.equal(sys.startService(core), active);
    if (during === "reclaim") {
      const reclaim = sys.ipc.reclaimTaskBlocks.bind(sys.ipc);
      sys.ipc.reclaimTaskBlocks = id => {
        if (sys.servicePhase(core) === "faulted") stopProvider();
        reclaim(id);
      };
    }
    if (active) assert.ok(report?.("failure"));
    if (during === "wait") {
      stopProvider();
      assert.ok(sys.stopService(core));
    }
    assert.equal(sys.servicePhase(core), null);
    assert.equal(sys.servicePhase(uart), null);
    if (report) assert.equal(report("stale"), false);
    sys.destroy();
  });
}

for (const failure of ["dependency", "task", "init"] as const) {
  test(`TEST-SVC-15: failed ${failure} never publishes and a failed reload exhausts the policy`, () => {
    let now = 0n, loads = 0;
    let failProvider!: FaultReporter;
    const reports: FaultReporter[] = [];
    const sys = createSystem({ clock: () => now, services: [
      { name: uart, autoStart: false, step: () => "yield", bindFaultReporter(r) { failProvider = r; } },
      { name: core, dependencies: [uart], autoStart: false, policy: { restartDelaysMs: [1] },
        prepare: () => ++loads === 1 ? "success" : "restart",
        createStep: () => () => "yield",
        bindFaultReporter(report) {
          reports.push(report);
          if (failure === "dependency") assert.ok(failProvider("lost"));
          if (failure === "init") throw new Error("initialization failed");
        } },
    ] });
    assert.equal(sys.loadService(core), "restart");
    assert.equal(loads, 0);
    assert.equal(sys.loadService(uart), "success");
    assert.ok(sys.startService(uart));
    const register = sys.coos.registerTask.bind(sys.coos);
    if (failure === "task") {
      sys.coos.registerTask = (...args) => args[0] === core
        ? { ok: false, error: "task_capacity_exceeded" } : register(...args);
    }
    assert.equal(sys.loadService(core), "success");
    assert.equal(sys.startService(core), false);
    assert.equal(sys.servicePhase(core), "recovery_wait");
    assert.equal(sys.services[1]!.currentState, null);
    assert.equal(reports[0]!("stale"), false);
    now = 1_000_000n;
    sys.coos.runUntilIdle(6);
    assert.equal(loads, failure === "dependency" ? 1 : 2);
    assert.equal(sys.servicePhase(core), null);
    assert.equal(sys.coos.getTaskState(planTasks(sys.config, 2).services[1]!.id), null);
    assert.equal(sys.servicePhase(uart), failure === "dependency" ? null : "running");
    sys.destroy();
  });
}

test("TEST-SVC-19: stop inside preparation cancels publication and holds the provider until return", () => {
  let calls = 0;
  const sys = createSystem({ services: [
    { name: uart, step: () => "yield" },
    { name: core, autoStart: false, dependencies: [uart], policy: { restartDelaysMs: [0] },
      prepare() {
        calls++;
        assert.equal(sys.stopService(core), false);
        assert.equal(sys.stopService(uart), false);
        assert.equal(sys.servicePhase(uart), "running");
        return "success";
      },
      createStep: () => assert.fail("cancelled load reached factory") },
  ] });
  assert.equal(sys.loadService(core), "restart");
  assert.equal(calls, 1);
  assert.equal(sys.servicePhase(core), null);
  assert.equal(sys.servicePhase(uart), null);
  sys.destroy();
});

test("TEST-SVC-20: validate every entry point and delay combination before the first factory", () => {
  const step = () => "yield" as const;
  const createStep = () => () => "yield" as const;
  for (const restartDelaysMs of [[], [0], [1, 2]]) {
    for (const single of [undefined, step]) {
      for (const factory of [undefined, createStep]) {
        let calls = 0;
        const valid = factory ? !single : !!single && !restartDelaysMs.length;
        const boot = () => createSystem({ services: [
          { name: peer, createStep() { calls++; return () => "yield"; } },
          // @ts-expect-error Check illegal JavaScript configurations at the registry boundary.
          { name: uart, step: single, createStep: factory, policy: { restartDelaysMs } },
        ] });
        if (valid) boot().destroy();
        else assert.throws(boot, /exactly one|requires createStep/);
        assert.equal(calls, Number(valid));
      }
    }
  }
});

test("TEST-SVC-02/TEST-SVC-04: panic stops only its target, including during automatic recovery", () => {
  const reports: FaultReporter[] = [];
  let loads = 0;
  const sys = createSystem({ services: [
    { name: peer, step: () => "yield" },
    { name: uart, prepare: () => ++loads === 1 ? "success" : "panic",
      createStep: () => () => "yield", policy: { restartDelaysMs: [0, 0] },
      bindFaultReporter: report => reports.push(report) },
  ] });
  assert.ok(reports[0]!("fault"));
  assert.equal(loads, 2);
  assert.equal(reports.length, 1);
  assert.equal(sys.servicePhase(uart), null);
  assert.equal(sys.servicePhase(peer), "running");
  sys.destroy();
});

test("TEST-SVC-17: releasing a loaded user during cleanup revisits its waiting provider", () => {
  const sys = createSystem({ services: [
    { name: uart, step: () => "yield" },
    { name: peer, step: () => "yield" },
    { name: core, dependencies: [uart], autoStart: false, step: () => "yield" },
  ] });
  assert.equal(sys.loadService(core), "success");
  assert.equal(sys.stopService(uart), false);
  const reclaim = sys.ipc.reclaimTaskBlocks.bind(sys.ipc);
  sys.ipc.reclaimTaskBlocks = id => {
    if (sys.servicePhase(core) === "loaded") sys.stopService(core);
    reclaim(id);
  };
  assert.ok(sys.stopService(peer));
  assert.equal(sys.servicePhase(core), null);
  assert.equal(sys.servicePhase(uart), null);
  sys.destroy();
});

test("TEST-SVC-04/TEST-SVC-11: a peer's accepted request survives targeted restart", () => {
  let report!: FaultReporter;
  const sys = createSystem({ services: [
    { name: peer, role: "hal_uart", step: () => {
      const request = sys.ipc.receiveMessage();
      if (!request.ok) return "blocked";
      sys.ipc.replyMessage(request.value, 99);
      return "yield";
    } },
    { name: uart, role: "hal_uart", dependencies: [peer], policy: { restartDelaysMs: [0] },
      createStep: () => () => "yield", bindFaultReporter(r) { report = r; } },
  ] });
  const { coos, ipc } = sys;
  const client = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(client.ok);
  assert.equal(ipc.registerService(peer, "hal_uart", 3), "success");
  const sent = coos.runAsTask(client.value, () => ipc.sendMessage(3, []));
  assert.ok(sent.ok);
  const other = sys.services[0];
  assert.ok(report("fault"));
  assert.equal(sys.services[0], other);
  assert.equal(sys.services[1]!.restarts, 1);
  assert.equal(coos.getTaskState(client.value), "blocked_send");
  coos.runUntilIdle(8);
  assert.equal(sent.value.responseCode, 99);
  assert.ok(!sent.value.cancelled);
  sys.destroy();
});
