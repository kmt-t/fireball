import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG, planTasks, validateSystemConfig } from "../src/tier1_core/config.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import { IdBitmap } from "../src/tier1_core/id_bitmap.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { IPC_RESPONSE_PENDING } from "../src/tier1_interface/ipc.ts";
import { HAL_CMD_CLOCK_NOW, HAL_CMD_POLL_WAIT, HAL_KV_ARG0, HAL_KV_CMD, StdioHalResolver } from "../src/tier3_platform/hal_stdio.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";

function value<T, E>(r: Result<T, E>): T {
  assert.ok(r.ok);
  return r.value;
}

test("TEST-CFG-16: explicit reservation and automatic allocation share one bitmap per namespace", () => {
  const ids = new IdBitmap(33);
  assert.equal(IdBitmap.bytes(ids.capacity), 8);
  for (const id of [1, 31, 32, 33]) {
    assert.ok(ids.reserve(id));
    assert.equal(ids.reserve(id), false);
  }
  for (const id of [0, 1.5, 34, NaN]) assert.throws(() => ids.reserve(id));
  for (const cursor of [-1, 0.5, 33]) assert.throws(() => ids.acquire(cursor));
  for (let id = 2; id <= 30; id++) assert.equal(ids.acquire(), id);
  assert.equal(ids.acquire(), null);
  ids.release(32);
  assert.equal(ids.acquire(32), 32);
  assert.equal(new IdBitmap(1).acquire(), 1);
});

test("TEST-CFG-12: every supported partition of 1..16 TCBs leaves exactly the runtime slots", () => {
  for (let maxTasks = 1; maxTasks <= 16; maxTasks++) {
    for (const maxChannels of [1, 32]) {
      for (const enableDebugger of [false, true]) {
        const features = { ...DEFAULT_SYSTEM_CONFIG.features, enableDebugger };
        const cfg = { ...DEFAULT_SYSTEM_CONFIG, features, maxTasks, maxChannels };
        const builtin = (maxChannels === 32 ? 5 : 0) + Number(enableDebugger);
        for (let services = 0; services <= maxTasks; services++) {
          const free = maxTasks - builtin - services;
          if (free < 0) {
            assert.throws(() => planTasks(cfg, services, 4), /exceed maxTasks/);
            break;
          }
          const plan = planTasks(cfg, services, 4);
          const ids = Array.from({ length: maxTasks }, (_, i) => maxTasks - i);
          assert.deepEqual(plan.fixed.map(s => s.id), ids.slice(0, builtin + services));
          assert.deepEqual(plan.services.map(s => s.id), ids.slice(builtin, builtin + services));
          assert.equal(plan.debuggerSlot?.id, enableDebugger ? free + services + 1 : undefined);
          assert.deepEqual(plan.receivers && [...plan.receivers.drivers, plan.receivers.control].map(s => s.id),
            maxChannels === 32 ? ids.slice(0, 5) : undefined);
          const kernel = new CoosKernel(cfg, new BufferedPrintkSink(), undefined, undefined, undefined, plan.fixed);
          const add = () => kernel.registerTask("vm", "runtime", () => "yield");
          for (let i = 1; i <= free; i++) assert.equal(value(add()), i);
          assert.deepEqual(add(), { ok: false, error: "task_capacity_exceeded" });
        }
      }
    }
  }
});

test("TEST-CFG-16: fixed reservations outlive tasks and dynamic slots stay busy through cleanup", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxTasks: 37 };
  const { fixed } = planTasks(cfg, 0, 4);
  const step = () => "yield" as const;
  const coos = new CoosKernel(cfg, new BufferedPrintkSink(), undefined, undefined, id => {
    if (id !== 32) return;
    assert.equal(coos.registerTask("early", "runtime", step, id).ok, false);
    assert.equal(coos.registerTask("auto", "runtime", step).ok, false);
  }, fixed);
  assert.equal(value(coos.registerTask("chosen", "runtime", step, 32)), 32);
  assert.equal(coos.registerTask("fixed number", "runtime", step, 37).ok, false);
  assert.equal(coos.registerTask("copy", "runtime", step, { id: 37 }).ok, false);
  for (let id = 1; id < 32; id++) assert.equal(value(coos.registerTask("auto", "runtime", step)), id);
  assert.equal(coos.registerTask("overflow", "runtime", step).ok, false);
  value(coos.terminateTask(32));
  assert.equal(value(coos.registerTask("after", "runtime", step)), 32);
  assert.equal(value(coos.registerTask("service", "runtime", step, fixed[0]!)), 37);
  value(coos.terminateTask(37));
  assert.equal(coos.registerTask("still reserved", "runtime", step).ok, false);
  assert.equal(value(coos.registerTask("restart", "runtime", step, fixed[0]!)), 37);
});

test("TEST-CFG-16: configuration excludes sentinels, invalid capacities and pollable RAM overflow", () => {
  const cfg = DEFAULT_SYSTEM_CONFIG;
  for (const maxTasks of [0, 1.5, 255]) {
    assert.throws(() => new CoosKernel({ ...cfg, maxTasks }, new BufferedPrintkSink()), /MAX_TASKS/);
  }
  const kernel = new CoosKernel({ ...cfg, maxTasks: 254 }, new BufferedPrintkSink());
  assert.equal(value(kernel.registerTask("last", "runtime", () => "yield", 254)), 254);
  assert.throws(() => kernel.registerTask("flight", "runtime", () => "yield", 255));
  for (const maxHalInterfaces of [3, 4.5, 256]) {
    assert.throws(() => validateSystemConfig({ ...cfg, maxHalInterfaces }), /HAL_MAX_DEVICES/);
  }
  for (const maxHalPollables of [0, 1.5, 65536]) {
    assert.throws(() => validateSystemConfig({ ...cfg, maxHalPollables }), /HAL_MAX_POLLABLES/);
  }
  assert.throws(() => validateSystemConfig({ ...cfg, maxHalPollables: 65535 }), /static bytes/);
});

test("TEST-CFG-16: duplicate device numbers and URI rebinding preserve the original registry", () => {
  const hal = new StdioHalResolver(1, 256, 1, 5);
  const stdout = "fireball://hal/stdout/0";
  const extra = "fireball://hal/custom/0";
  hal.registerInterface(stdout, 1);
  assert.throws(() => hal.registerInterface(stdout, 5));
  for (const id of [0, 1, 2.5, 6]) assert.throws(() => hal.registerInterface(extra, id));
  assert.equal(hal.getInterface(extra).ok, false);
  assert.equal(value(hal.getInterface(stdout)), 1);
  hal.registerInterface(extra, 5);
  hal.registerInterface(extra, 5);
  assert.throws(() => hal.registerInterface("fireball://hal/custom/1", 5));
  assert.equal(value(hal.getInterface(extra)), 5);
  assert.equal(hal.streamClose(3).ok, false);
  assert.equal(hal.streamFlush(1.5).ok, false);
});

test("TEST-CFG-16: pollable slots beyond 255 survive full allocation and reject noncanonical handles", () => {
  const hal = new StdioHalResolver(1, 256, 257, 4);
  const handles = Array.from({ length: 257 }, () => value(hal.clockSubscribe(0n)));
  assert.equal(new Set(handles).size, handles.length);
  assert.equal(hal.clockSubscribe(0n).ok, false);
  const last = handles[256]!;
  for (const bad of [last + 0.5, last + 2 ** 32, last - 2 ** 32, NaN, 0, 0x10000]) {
    assert.equal(hal.pollDrop(bad).ok, false);
  }
  for (const handle of handles) assert.equal(value(hal.pollCheck(handle)), true);
  value(hal.pollDrop(last));
  const current = value(hal.clockSubscribe(0n));
  assert.notEqual(last, current);
  assert.equal(hal.pollDrop(last).ok, false);
  assert.equal(value(hal.pollCheck(current)), true);
});

test("TEST-CFG-16: a pending poll wait cannot complete on a different subscription after generation wrap", () => {
  let now = 0n;
  const sys = createSystem({ config: { maxHalPollables: 1 }, clock: () => now });
  const { hal, ipc, coos } = sys;
  const client = value(coos.registerTask("waiter", "runtime", () => "yield"));
  const old = value(hal.clockSubscribe(3600_000_000_000n));
  const msg = coos.runAsTask(client, () => {
    const ch = value(ipc.lookupService("fireball://hal/clock/realtime/0"));
    return value(ipc.sendMessage(ch, [
      { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_POLL_WAIT },
      { typeScope: 1, keyId: HAL_KV_ARG0, value: old },
    ]));
  });
  const timer = planTasks(sys.config, 0, 4).receivers!.drivers[3]!.id;
  for (let n = 0; n < 5 && coos.getTaskState(timer) !== "blocked_timer"; n++) assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(timer), "blocked_timer");
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  // The pending realtime request must not suspend the other clock.
  const peer = value(coos.registerTask("reader", "runtime", () => "yield"));
  const read = coos.runAsTask(peer, () => {
    const ch = value(ipc.lookupService("fireball://hal/clock/monotonic/0"));
    return value(ipc.sendMessage(ch, [{ typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_NOW }]));
  });
  for (let n = 0; n < 5 && read.responseCode === IPC_RESPONSE_PENDING; n++) assert.ok(coos.runStep());
  assert.equal(read.responseCode, 0);
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  assert.equal(coos.getTaskState(timer), "blocked_timer");
  coos.runAsTask(peer, () => ipc.releaseMessage(read));
  let current = old;
  for (let i = 0; i < 65535; i++) {
    value(hal.pollDrop(current));
    current = value(hal.clockSubscribe(0n));
  }
  assert.equal(current, old);
  now = 1n << 63n;
  for (let n = 0; n < 5 && msg.responseCode === IPC_RESPONSE_PENDING; n++) assert.ok(coos.runStep());
  assert.equal(msg.responseCode, 28);
  assert.equal(value(hal.pollCheck(current)), true);
  coos.runAsTask(client, () => ipc.releaseMessage(msg));
  value(hal.pollDrop(current));
  sys.destroy();
});
