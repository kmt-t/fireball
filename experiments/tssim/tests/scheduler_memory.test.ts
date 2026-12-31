import { mappedMemory, mappedRoute, sharedBlock, shmRoute } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { timerDeltaU32 } from "../src/tier3_platform/hal_stdio.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";
import { createSystem } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG, planTaskHeaps } from "../src/tier1_core/config.ts";
import { RuntimeMemory, type RuntimeBinding, type VmBinding } from "../src/tier2_runtime/memory.ts";
import { VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { FB_TASK_ID_FLIGHT, type InterruptEvent } from "../src/tier1_core/types.ts";

function event(vectorId: number): InterruptEvent {
  return { vectorId, sourceId: 3, causeCode: 4, payload0: 5, payload1: 6 };
}

test("TEST-COOS-08/10 TEST-SCHED-12: FIFO delivery precedes idle and never runs inside notify", () => {
  const { coos } = createSystem();
  const log: (string | InterruptEvent)[] = [];
  coos.onIdle(() => log.push("idle"));
  for (const vector of [1, 2]) {
    assert.ok(coos.registerTask("wait", "runtime", () => {
      const irq = coos.waitInterrupt(vector);
      if (!irq) return "blocked";
      log.push(irq);
      return "done";
    }).ok);
  }
  const producer = coos.registerTask("producer", "runtime", () => {
    const irq = event(2);
    for (const e of [irq, event(9), event(1)]) assert.ok(coos.notifyInterrupt(e));
    Object.assign(irq, { payload0: 99 });
    assert.equal(coos.getTaskState(1), "blocked_irq");
    log.push("notify");
    return "done";
  });
  assert.ok(producer.ok);
  coos.runUntilIdle();
  assert.deepEqual(log, ["notify", event(2), event(1), "idle"]);
  assert.equal(coos.reschedulePending, false);
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 1);
});

test("TEST-SCHED-14: a burst clears after both observations and resumes at the FIFO head", () => {
  const { coos } = createSystem();
  const log: string[] = [];
  const a = coos.registerTask("A", "runtime", () => { log.push("A"); return "done"; });
  const b = coos.registerTask("B", "runtime", () => { log.push("B"); return "done"; });
  assert.ok(a.ok && b.ok);
  assert.ok(coos.notifyInterrupt(event(9)));
  assert.ok(coos.notifyInterrupt(event(8)));
  assert.equal(coos.rescheduleGeneration, 1);
  assert.ok(coos.runStep());
  assert.equal(coos.reschedulePending, true);
  assert.ok(coos.runStep());
  assert.deepEqual(log, []);
  assert.equal(coos.lastSeenGeneration(a.value), 1);
  assert.equal(coos.lastSeenGeneration(b.value), 1);
  assert.equal(coos.reschedulePending, false);
  assert.ok(coos.runStep());
  assert.deepEqual(log, ["A"]);
});

test("TEST-SCHED-14/15: one yield per target, new tasks excluded, late FIFO survives completion", () => {
  const { coos } = createSystem();
  const log: string[] = [];
  function spawn(name: string) {
    const t = coos.registerTask(name, "runtime", () => { log.push(name); return "done"; });
    assert.ok(t.ok);
    return t.value;
  }
  const a = spawn("a"), b = spawn("b");
  coos.notifyInterrupt(event(9));
  coos.notifyInterrupt(event(8));
  assert.equal(coos.rescheduleGeneration, 1);
  const c = spawn("c");
  assert.ok(coos.runStep());
  assert.equal(coos.lastSeenGeneration(a), 1);
  assert.equal(coos.lastSeenGeneration(b), 0);
  assert.equal(coos.reschedulePending, true);
  coos.notifyInterrupt(event(7));
  assert.ok(coos.runStep());
  assert.equal(coos.lastSeenGeneration(b), 1);
  assert.equal(coos.lastSeenGeneration(c), 0);
  assert.deepEqual(log, []);
  assert.equal(coos.reschedulePending, true);
  coos.runUntilIdle();
  assert.equal(coos.rescheduleGeneration, 2);
  assert.equal(coos.reschedulePending, false);
  assert.deepEqual(log, ["c", "a", "b"]);
});

test("TEST-COOS-12: IRQ wait is removed before ID reuse and running task cannot be killed", () => {
  const { coos } = createSystem();
  const t = coos.registerTask("irq", "runtime", () => "yield");
  assert.ok(t.ok);
  coos.runAsTask(t.value, () => {
    assert.throws(() => coos.terminateTask(t.value));
    coos.waitInterrupt(1);
  });
  assert.ok(coos.terminateTask(t.value).ok);
  assert.equal(coos.terminateTask(t.value).ok, false);
  assert.ok(coos.registerTask("new", "runtime", () => "yield", t.value).ok);
  coos.runAsTask(t.value, () => coos.waitInterrupt(2));
  coos.notifyInterrupt(event(1));
  coos.runUntilIdle();
  assert.equal(coos.getTaskState(t.value), "blocked_irq");
});

test("TEST-COOS-18: admission succeeds without a waiter and the boundary accounts for the event", () => {
  const sys = createSystem();
  const { coos } = sys;
  assert.ok(coos.notifyInterrupt(event(7)));
  assert.equal(coos.queuedInterrupts, 1);
  assert.equal(coos.interruptDrops, 0);
  coos.runUntilIdle();
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 1);
  sys.destroy();
});

for (const end of ["kill", "shutdown", "fault", "return", "read", "read-then-fault"] as const) {
  test(`TEST-COOS-18: account for a ready task's pending interrupt on ${end}`, () => {
    const sys = createSystem();
    const { coos } = sys;
    const received: InterruptEvent[] = [];
    let waiting = false;
    const task = coos.registerTask("worker", "runtime", () => {
      if (!waiting) {
        waiting = true;
        coos.waitInterrupt(7);
        return "blocked";
      }
      if (end === "read" || end === "read-then-fault") {
        const irq = coos.waitInterrupt(7);
        if (irq) received.push(irq);
      }
      if (end === "fault" || end === "read-then-fault") throw new Error("worker fault");
      return "done";
    });
    assert.ok(task.ok);
    coos.runUntilIdle();
    assert.equal(coos.getTaskState(task.value), "blocked_irq");
    assert.ok(coos.notifyInterrupt(event(7)));
    assert.ok(coos.runStep());
    assert.equal(coos.getTaskState(task.value), "ready");
    assert.equal(coos.queuedInterrupts, 0);
    assert.equal(coos.interruptDrops, 0);
    assert.deepEqual(received, []);
    if (end === "kill") assert.ok(coos.terminateTask(task.value).ok);
    else if (end === "shutdown") coos.shutdown();
    else coos.runUntilIdle();
    assert.equal(coos.getTaskState(task.value), null);
    assert.equal(coos.terminateTask(task.value).ok, false);
    const read = end === "read" || end === "read-then-fault";
    assert.deepEqual(received, read ? [event(7)] : []);
    assert.equal(coos.interruptDrops, read ? 0 : 1);
    if (end === "kill") {
      assert.ok(coos.registerTask("replacement", "runtime", () => "yield", task.value).ok);
      assert.equal(coos.runAsTask(task.value, () => coos.waitInterrupt(7)), undefined);
      assert.equal(coos.getTaskState(task.value), "blocked_irq");
    }
    sys.destroy();
    assert.equal(coos.interruptDrops, read ? 0 : 1);
  });
}

test("TEST-COOS-16: handoff completes while pending generation stops chaining", () => {
  const { coos } = createSystem();
  const a = coos.registerTask("a", "runtime", () => "yield");
  const b = coos.registerTask("b", "core_service", () => "yield");
  assert.ok(a.ok && b.ok);
  coos.runAsTask(b.value, () => coos.cspRecv(2));
  coos.notifyInterrupt(event(9));
  assert.equal(coos.runAsTask(a.value, () => coos.cspSend(2, 123)), "yield_to_scheduler");
  assert.equal(coos.lastSeenGeneration(b.value), 1);
  assert.equal(coos.runAsTask(b.value, () => coos.cspRecv(2)).payload, 123);
});

test("TEST-MEM-26/27/28/29/30: arenas are unique per runtime and reusable after release", () => {
  let binding: RuntimeBinding = { slot: 0, runtime: 1 };
  const memory = new RuntimeMemory({ ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [512, 512] },
    undefined, undefined, () => binding);
  assert.equal(memory.acquireRuntimeArena(2).ok, false);
  const first = memory.acquireRuntimeArena(1);
  assert.ok(first.ok);
  assert.deepEqual(memory.acquireRuntimeArena(1), first);
  binding = { slot: 1, runtime: 2 };
  const other = memory.acquireRuntimeArena(2);
  assert.ok(other.ok && other.value !== first.value);
  const a = memory.bumpAlloc(first.value, 9), b = memory.bumpAlloc(first.value, 4);
  assert.ok(a.ok && b.ok && b.value >= a.value + 9);
  assert.deepEqual(memory.bumpAlloc(first.value, 0x100000), { ok: false, error: "out_of_memory" });
  memory.resetRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(first.value, 9), a);
  memory.releaseRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(first.value, 4), { ok: false, error: "invalid_owner" });
  binding = { slot: 0, runtime: 3 };
  const next = memory.acquireRuntimeArena(3);
  assert.ok(next.ok && next.value.slot === first.value.slot);
  assert.deepEqual(memory.bumpAlloc(next.value, 16), { ok: true, value: 0 });
  assert.equal(memory.bumpAlloc(first.value, 4).ok, false);
  assert.equal(memory.bumpAlloc({ ...next.value }, 4).ok, false);
  memory.resetRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(next.value, 8), { ok: true, value: 16 });
  memory.releaseRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(next.value, 8), { ok: true, value: 24 });
  assert.deepEqual(memory.bumpAlloc(other.value, 8), { ok: true, value: DEFAULT_SYSTEM_CONFIG.runtimeArenaBytes });
  assert.ok(memory.acquireJitCache().ok);
  assert.equal(memory.acquireJitCache().ok, false);
});

test("TEST-MEM-10d: ownership and mapping notifications follow successful transitions only", () => {
  const { coos, memory, ipc } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }] });
  const changes: number[][] = [];
  memory.onOwnerChanged = (h, base, old, owner) => {
    assert.equal(memory.readSharedOwner(h), owner);
    changes.push([h, base, old, owner]);
  };
  memory.onMapPage = (h, base, owner, size) => changes.push([h, base, owner, size]);
  memory.onUnmapPage = (h, base) => changes.push([h, base]);
  const { a, b, send } = shmRoute(coos, ipc);
  assert.equal(a, 1);
  assert.equal(b, 2);
  const block = coos.runAsTask(1, () => memory.allocateShared(8));
  assert.ok(block.ok);
  const h = block.value.handle;
  const request = send(h);
  const g2 = request.receive();
  assert.equal(coos.runAsTask(2, () => memory.claimShared(h)).ok, false);
  assert.ok(coos.runAsTask(2, () => memory.claimShared(g2)).ok);
  assert.ok(coos.terminateTask(b).ok);
  assert.ok(request.msg.cancelled);
  assert.equal(coos.runAsTask(1, () => memory.releaseShared(block.value)).ok, false);
  const restoredHandle = ((memory.readSharedLoanId(h)! & 0xffff) << 16) | (h & 0xffff);
  const restored = coos.runAsTask(1, () => memory.claimShared(restoredHandle));
  assert.ok(restored.ok && coos.runAsTask(1, () => memory.releaseShared(restored.value)).ok);
  const p = block.value.baseAddress;
  const slotId = h & 0xffff;
  assert.deepEqual(changes, [
    [slotId,p,1,8], [slotId,p,1,255], [slotId,p,255,2], [slotId,p,2,8], [slotId,p,2,255], [slotId,p,255,1], [slotId,p,1,8], [slotId,p],
  ]);
});

test("TEST-MEM-43: SHM task operations require the current owner and preserve rejected grants", () => {
  const invalid = { ok: false, error: "invalid_owner" };
  assert.deepEqual(new RuntimeMemory(DEFAULT_SYSTEM_CONFIG).allocateShared(8), invalid);
  const { coos, memory, ipc } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }], config: { maxShmBlocks: 1, shmPoolBytes: 8 } });
  const { a, b, send } = shmRoute(coos, ipc);
  const peer = coos.registerTask("other", "runtime", () => "yield");
  assert.ok(peer.ok);
  assert.deepEqual(memory.allocateShared(8), invalid);
  const block = coos.runAsTask(a, () => memory.allocateShared(8));
  assert.ok(block.ok);
  const view = block.value;
  assert.equal(view.ownerTask, a);
  assert.equal(view.loanId, 1);
  const mapping = coos.runAsTask(a, () => memory.sharedMapping(view));
  assert.ok(mapping);
  function denied() {
    assert.equal(memory.sharedMapping(view), null);
    assert.equal(ipc.sendMessage(3, [{ typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: view.handle }]).ok, false);
    assert.deepEqual(memory.releaseShared(view), invalid);
  }
  denied();
  coos.runAsTask(b, denied);
  assert.equal(memory.readSharedOwner(view.handle), a);
  assert.equal(coos.runAsTask(a, () => memory.sharedMapping(view)), mapping);
  const request = send(view.handle);
  const granted = request.receive();
  assert.deepEqual(memory.claimShared(granted), invalid);
  assert.deepEqual(coos.runAsTask(peer.value, () => memory.claimShared(granted)), invalid);
  const received = coos.runAsTask(b, () => memory.claimShared(granted));
  assert.ok(received.ok && received.value.ownerTask === b);
  assert.ok(coos.runAsTask(b, () => memory.releaseShared(received.value)).ok);
});

test("RuntimeMemory enforces SHM flight sentinel, loan ID replacement, owner checks, and exit reclaim", () => {
  const { coos, memory, ipc } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }] });
  const { a, b, send } = shmRoute(coos, ipc);
  assert.deepEqual(coos.runAsTask(a, () => memory.acquireTaskHeap()), {
    ok: false,
    error: "invalid_owner",
  });

  const alloc = coos.runAsTask(a, () => memory.allocateShared(32));
  assert.ok(alloc.ok);
  const h = alloc.value.handle;
  const g0 = alloc.value.loanId;
  const request = send(h);
  assert.equal(memory.readSharedOwner(h), FB_TASK_ID_FLIGHT);
  assert.equal(memory.sharedMapping(h), null);
  const granted = request.receive();
  assert.notEqual(memory.readSharedLoanId(granted), g0);
  assert.deepEqual(coos.runAsTask(b, () => memory.claimShared(h)), { ok: false, error: "invalid_owner" });
  const received = coos.runAsTask(b, () => memory.claimShared(granted));
  assert.ok(received.ok);
  const back = request.reply();
  assert.deepEqual(coos.runAsTask(a, () => memory.claimShared(h)), { ok: false, error: "invalid_owner" });
  const returned = coos.runAsTask(a, () => memory.claimShared(back));
  assert.ok(returned.ok && coos.runAsTask(a, () => memory.releaseShared(returned.value)).ok);

  const shm = coos.runAsTask(a, () => memory.allocateShared(32));
  assert.ok(shm.ok);
  assert.ok(coos.terminateTask(a).ok);
  assert.equal(memory.readSharedOwner(shm.value.handle), null);
  const c = coos.registerTask("c", "runtime", () => "yield");
  assert.ok(c.ok);
  assert.equal(coos.runAsTask(c.value, () => memory.acquireTaskHeap()).ok, false);
});

test("TEST-MEM-03: two VM partitions exhaust the exact pool without lending SHM", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [1536, 512],
    shmPoolBytes: 0, memoryPoolSize: 2048 };
  assert.throws(() => planTaskHeaps({ ...cfg, memoryPoolSize: 2047 }), /exceed memoryPoolSize/);
  assert.equal(planTaskHeaps(cfg).remainingBytes, 0);
  let current = { slot: 1, taskId: 1 };
  const memory = new RuntimeMemory(cfg, () => current.taskId, () => current);
  const b = memory.acquireTaskHeap();
  current = { slot: 0, taskId: 2 };
  const a = memory.acquireTaskHeap();
  assert.ok(a.ok && b.ok);
  assert.equal(a.value.sizeBytes + b.value.sizeBytes, cfg.memoryPoolSize);
  assert.deepEqual(memory.allocateShared(1), { ok: false, error: "out_of_bounds" });
});

test("TEST-MEM-08/13: claim rejects unknown and retired handles without legacy ownership APIs", () => {
  const memory = mappedMemory(DEFAULT_SYSTEM_CONFIG);
  for (const name of ["query", "checkOwnership", "check_ownership"]) assert.equal(name in memory, false);
  const invalid = { ok: false, error: "invalid_owner" };
  assert.deepEqual(memory.claimShared(0xffff_ffff), invalid);
  const block = memory.allocateShared(64);
  assert.ok(block.ok);
  assert.ok(memory.releaseShared(block.value).ok);
  assert.deepEqual(memory.claimShared(block.value.handle), invalid);
});

test("TEST-CFG-09: VM order fixes heap locations, including after TCB reuse", () => {
  const sizes = [1536, 512];
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: sizes };
  let current: VmBinding | undefined;
  const memory = new RuntimeMemory(cfg, undefined, () => current);
  sizes[0] = 1; // Mutation of the input cannot move a configured partition.
  const a = { slot: 0, taskId: 2 };
  const b = { slot: 1, taskId: 1 };
  assert.equal(memory.acquireTaskHeap().ok, false);
  const check = (vm: VmBinding, offset: number, sizeBytes: number) => {
    current = vm;
    assert.deepEqual(memory.acquireTaskHeap(), {
      ok: true, value: { ownerTask: vm.taskId, baseAddress: 0x1000_0000 + offset, sizeBytes },
    });
    assert.equal(memory.acquireTaskHeap().ok, false);
  };
  check(b, 1536, 512);
  current = { slot: 1, taskId: 3 };
  assert.equal(memory.releaseTaskHeap().ok, false);
  assert.deepEqual(memory.acquireTaskHeap(), { ok: false, error: "out_of_memory" });
  check(a, 0, 1536);
  memory.reclaimTaskResources(a.taskId, a);
  const next = { ...a };
  check(next, 0, 1536);
  memory.reclaimTaskResources(a.taskId, a);
  current = a;
  assert.equal(memory.releaseTaskHeap().ok, false);
  current = next;
  assert.ok(memory.releaseTaskHeap().ok);
  current = b;
  assert.ok(memory.releaseTaskHeap().ok);
  check({ ...a }, 0, 1536);
  check({ ...b }, 1536, 512);
});

test("TEST-CFG-09: four restarts preserve every peer byte and its arena cursor in either startup order", () => {
  for (const order of [[0, 1], [1, 0]]) {
    const slots = [{ slot: 0, taskId: 5, runtime: 50 }, { slot: 1, taskId: 2, runtime: 20 }];
    let current = slots[0]!;
    const memory = new RuntimeMemory({ ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [1536, 512] },
      undefined, () => current, () => current);
    for (const i of order) {
      current = slots[i]!;
      assert.ok(memory.acquireTaskHeap().ok);
    }
    current = slots[1]!;
    const arena = memory.acquireRuntimeArena(20);
    assert.ok(arena.ok);
    const start = memory.bumpAlloc(arena.value, 12);
    assert.ok(start.ok);
    for (let i = 0; i < 512; i++) assert.ok(memory.writeTaskHeapByte(i, 66));
    current = slots[0]!;
    for (let generation = 0; generation < 4; generation++) {
      assert.ok(memory.writeTaskHeapByte(1535, 42));
      memory.reclaimTaskResources(current.taskId, current);
      current = { ...current };
      const replacement = memory.acquireTaskHeap();
      assert.ok(replacement.ok && replacement.value.sizeBytes === 1536);
      assert.equal(memory.readTaskHeapByte(1535), 0);
    }
    current = slots[1]!;
    for (let i = 0; i < 512; i++) assert.equal(memory.readTaskHeapByte(i), 66);
    assert.deepEqual(memory.bumpAlloc(arena.value, 1), { ok: true, value: start.value + 16 });
  }
});

test("TEST-CFG-09: charge padding without lending it and reject invalid configurations", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [17, 33],
    memoryPoolSize: DEFAULT_SYSTEM_CONFIG.shmPoolBytes + 64 };
  assert.deepEqual(planTaskHeaps(cfg), {
    slots: [{ baseAddress: 0x1000_0000, sizeBytes: 17 }, { baseAddress: 0x1000_0018, sizeBytes: 33 }],
    reservedBytes: 64, remainingBytes: 0,
  });
  assert.throws(() => createSystem({ config: { ...cfg, memoryPoolSize: cfg.memoryPoolSize - 1 } }), /exceed memoryPoolSize/);
  assert.throws(() => createSystem({ config: { taskHeapSizes: [1, 2] } }), /one task heap/);
  for (const size of [0, -1, 1.5, 0xffff_ffff]) {
    assert.throws(() => createSystem({ config: { taskHeapSizes: [size] } }), /heap/i);
  }
});

test("TEST-MEM-01/04/05: only the live guest can use its configured instance slot", () => {
  const sys = createSystem({ instanceId: 1, config: { maxGuestVms: 2, runtimeArenaBytes: 1512, taskHeapSizes: [1536, 512] } });
  const { coos, memory } = sys;
  const guest = sys.runGuest("guest", "main");
  assert.ok(guest.ok);
  assert.equal(sys.runGuest("duplicate", "main").ok, false);
  assert.equal(memory.releaseTaskHeap().ok, false);
  coos.runAsTask(guest.value, () => {
    assert.ok(memory.hasTaskHeap());
    assert.ok(memory.releaseTaskHeap().ok);
    assert.deepEqual(memory.acquireTaskHeap(), {
      ok: true, value: { baseAddress: 0x1000_0600, sizeBytes: 512, ownerTask: guest.value },
    });
  });
  assert.ok(coos.terminateTask(guest.value).ok);
  const peer = coos.registerTask("peer", "runtime", () => "yield");
  assert.deepEqual(peer, guest);
  assert.equal(coos.runAsTask(guest.value, () => memory.acquireTaskHeap()).ok, false);
  const next = sys.runGuest("replacement", "main");
  assert.ok(next.ok && next.value !== guest.value);
  assert.ok(coos.runAsTask(next.value, () => memory.hasTaskHeap()));
  sys.destroy();
});

test("TEST-MEM-02: a refused startup loan leaves no runnable guest or occupied TCB", () => {
  const sys = createSystem({ config: { maxTasks: 4 } });
  let starts = 0;
  const prepare = sys.vsoc.prepareExport.bind(sys.vsoc);
  sys.vsoc.prepareExport = (...args) => { starts++; return prepare(...args); };
  const acquire = sys.memory.acquireTaskHeap.bind(sys.memory);
  sys.memory.acquireTaskHeap = () => ({ ok: false, error: "out_of_memory" });
  assert.deepEqual(sys.runGuest("refused", "main"), { ok: false, error: "out_of_memory" });
  sys.coos.runUntilIdle(5);
  assert.equal(starts, 0);
  assert.equal(sys.coos.getTaskState(1), null);
  sys.memory.acquireTaskHeap = acquire;
  assert.deepEqual(sys.runGuest("retry", "main"), { ok: true, value: 1 });
  sys.destroy();
});

function waitingKernel() {
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, interruptQueueCapacity: 4 }, new BufferedPrintkSink());
  coos.publishInterruptReceiver(true);
  const received: InterruptEvent[] = [];
  const worker = coos.registerTask("worker", "runtime", () => {
    const irq = coos.waitInterrupt(7);
    if (!irq) return "blocked";
    received.push(irq);
    return "done";
  });
  assert.ok(worker.ok);
  assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(worker.value), "blocked_irq");
  return { coos, received, id: worker.value };
}

test("TEST-COOS-08/09: held and new events share FIFO capacity without blocking a task", () => {
  const { coos, received, id } = waitingKernel();
  const guest: InterruptEvent[] = [];
  const takeOne = () => coos.deliverInterrupts(e => { guest.push(e); return false; });
  assert.ok(coos.notifyInterrupt(event(256)));
  assert.equal(coos.runStep(), false);
  assert.equal(coos.reschedulePending, false);
  assert.ok(coos.notifyInterrupt(event(7)));
  assert.ok(coos.notifyInterrupt(event(257)));
  assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(id), "ready");
  assert.equal(coos.queuedInterrupts, 2);
  takeOne();
  assert.deepEqual(guest, [event(256)]);
  for (const v of [258, 259, 260]) assert.ok(coos.notifyInterrupt(event(v)));
  const generation = coos.rescheduleGeneration;
  assert.equal(coos.notifyInterrupt(event(261)), false);
  assert.equal(coos.rescheduleGeneration, generation);
  assert.equal(coos.interruptDrops, 1);
  takeOne();
  assert.deepEqual(guest, [event(256), event(257)]);
  coos.publishInterruptReceiver(false);
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 4);
  assert.ok(coos.notifyInterrupt(event(999)));
  coos.runUntilIdle(5);
  assert.deepEqual(received, [event(7)]);
  assert.equal(coos.interruptDrops + guest.length + received.length, 8);
});

for (const active of [false, true]) {
  test(`TEST-COOS-08/18: retire the old IRQ snapshot once, replacement=${active}`, () => {
    const { coos, received, id } = waitingKernel();
    assert.ok(coos.notifyInterrupt(event(8)));
    assert.equal(coos.runStep(), false);
    const first = { ...event(7), payload0: 71 };
    assert.ok(coos.notifyInterrupt(first));
    assert.ok(coos.notifyInterrupt({ ...event(7), payload0: 72 }));
    assert.ok(coos.notifyInterrupt(event(9)));
    coos.publishInterruptReceiver(active);
    assert.equal(coos.getTaskState(id), "ready");
    assert.deepEqual(received, []);
    assert.equal(coos.queuedInterrupts, 0);
    assert.equal(coos.interruptDrops, 3);
    coos.runUntilIdle(4);
    assert.deepEqual(received, [first]);
    assert.ok(coos.notifyInterrupt(event(7)));
    const guest: InterruptEvent[] = [];
    coos.deliverInterrupts(e => { guest.push(e); return true; });
    assert.deepEqual(guest, active ? [event(7)] : []);
    assert.equal(coos.interruptDrops + guest.length + received.length, 5);
  });
}

test("TEST-COOS-19: shutdown accounts for one staged, one held and one fresh interrupt", () => {
  const { coos, received, id } = waitingKernel();
  for (const v of [7, 8]) assert.ok(coos.notifyInterrupt(event(v)));
  assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(id), "ready");
  assert.equal(coos.queuedInterrupts, 1);
  assert.ok(coos.notifyInterrupt(event(9)));
  const generation = coos.rescheduleGeneration;
  coos.shutdown();
  assert.throws(() => coos.notifyInterrupt(event(10)), /after COOS shutdown/);
  coos.shutdown();
  assert.equal(coos.runStep(), false);
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 3);
  assert.equal(coos.rescheduleGeneration, generation);
  assert.equal(coos.reschedulePending, false);
  assert.deepEqual(received, []);
});

test("TEST-COOS-19: shutdown rejects a stale notification without reopening a generation", () => {
  const sys = createSystem();
  const { coos, hal } = sys;
  const stale = coos.notifyInterrupt.bind(coos);
  assert.ok(hal.raiseInterrupt(event(7)));
  sys.destroy();
  const generation = coos.rescheduleGeneration;
  assert.equal(coos.state, "shutdown");
  assert.equal(hal.raiseInterrupt(event(8)), false);
  assert.throws(() => stale(event(9)), /after COOS shutdown/);
  assert.equal(coos.runStep(), false);
  sys.destroy();
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(coos.interruptDrops, 1);
  assert.equal(coos.reschedulePending, false);
  assert.equal(coos.rescheduleGeneration, generation);
});

test("GOTCHA-HAL-03: elapsed ticks for intervals shorter than one period", () => {
  assert.equal(timerDeltaU32(100, 140), 40);
  assert.equal(timerDeltaU32(0xffff_fff0, 0x10), 32);
});

test("TEST-HAL-03/27: mask preserves a queued record and rejects new ISR entry", () => {
  const sys = createSystem({ config: { interruptQueueCapacity: 1 } });
  const { coos, hal } = sys;
  const seen: InterruptEvent[] = [];
  const task = coos.registerTask("wait", "runtime", () => {
    const irq = coos.waitInterrupt(1);
    if (!irq) return "blocked";
    seen.push(irq);
    return "done";
  });
  assert.ok(task.ok);
  coos.runUntilIdle();
  assert.ok(hal.raiseInterrupt(event(1)));
  assert.equal(hal.raiseInterrupt(event(2)), false);
  let stopped = false;
  hal.quiesceInterrupts(() => { stopped = true; });
  assert.ok(stopped);
  assert.equal(hal.raiseInterrupt(event(3)), false);
  assert.equal(coos.queuedInterrupts, 1);
  assert.equal(coos.getTaskState(task.value), "blocked_irq");
  coos.runUntilIdle();
  assert.deepEqual(seen, [event(1)]);
  sys.destroy();
});

test("TEST-HAL-27: masking waits for both nested ISRs even when the outer push fails", () => {
  const sys = createSystem({ config: { interruptQueueCapacity: 1 } });
  const { coos, hal } = sys;
  const publish = coos.notifyInterrupt.bind(coos);
  let stopped = 0;
  coos.notifyInterrupt = e => {
    if (e.vectorId === 1) {
      assert.ok(hal.raiseInterrupt(event(2)));
    } else {
      hal.quiesceInterrupts(() => { stopped++; });
      assert.equal(hal.raiseInterrupt(event(3)), false);
    }
    assert.equal(stopped, 0);
    return publish(e);
  };
  assert.equal(hal.raiseInterrupt(event(1)), false);
  assert.equal(stopped, 1);
  assert.equal(coos.queuedInterrupts, 1);
  assert.equal(coos.interruptDrops, 1);
  sys.destroy();
});

test("TEST-HAL-27: service exit precedes masking, including destroy requested from a handler", () => {
  const order: string[] = [];
  const sys = createSystem({ services: [{
    name: "worker",
    step: worker => {
      worker.handleRequest(1, () => {
        sys.destroy();
        order.push(worker.currentState ?? "absent");
        if (sys.hal.raiseInterrupt(event(7))) order.push("accepted");
        return { ok: true, value: 0 };
      });
      return "yield";
    },
  }] });
  const mask = sys.hal.quiesceInterrupts.bind(sys.hal);
  sys.hal.quiesceInterrupts = finish => {
    order.push(sys.services[0]!.currentState ?? "absent", sys.coos.state);
    mask(finish);
  };
  assert.ok(sys.coos.runStep());
  assert.deepEqual(order, ["running", "accepted", "absent", "operational"]);
  assert.equal(sys.coos.state, "shutdown");
  assert.equal(sys.coos.interruptDrops, 1);
  assert.equal(sys.hal.raiseInterrupt(event(8)), false);
});

for (const full of [false, true]) {
  test(`TEST-HAL-27: drain an entered ISR before kernel shutdown (full=${full})`, () => {
    const sys = createSystem({ config: { interruptQueueCapacity: 1 } });
    const { coos, hal } = sys;
    if (full) assert.ok(hal.raiseInterrupt(event(1)));
    const publish = coos.notifyInterrupt.bind(coos);
    coos.notifyInterrupt = e => {
      // Request shutdown between ISR entry and publication.
      sys.destroy();
      assert.equal(coos.state, "operational");
      assert.equal(hal.raiseInterrupt(event(3)), false);
      return publish(e);
    };
    assert.equal(hal.raiseInterrupt(event(2)), !full);
    assert.equal(coos.state, "shutdown");
    assert.equal(coos.queuedInterrupts, 0);
    assert.equal(coos.reschedulePending, false);
    assert.equal(coos.interruptDrops, full ? 2 : 1);
    assert.equal(hal.raiseInterrupt(event(4)), false);
  });
}

test("TEST-MEM-35: reused task partitions start at zero without disturbing a live peer", () => {
  for (const fault of [false, true]) for (const next of [1, 3]) {
    for (const old of [0x11, 0x55]) {
      const first = { taskId: 1, slot: 0 };
      const peer = { taskId: 2, slot: 1 };
      let current = first;
      const memory = new RuntimeMemory({ ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, taskHeapSizes: [17, 33] }, undefined, () => current);
      const loan = memory.acquireTaskHeap();
      assert.ok(loan.ok);
      for (let i = 0; i < 17; i++) assert.ok(memory.writeTaskHeapByte(i, old));
      assert.equal(memory.acquireTaskHeap().ok, false);
      assert.equal(memory.readTaskHeapByte(16), old);
      current = peer;
      assert.ok(memory.acquireTaskHeap().ok);
      assert.ok(memory.writeTaskHeapByte(0, 99));
      current = first;
      if (fault) memory.reclaimTaskResources(1, first);
      else assert.ok(memory.releaseTaskHeap().ok);
      assert.equal(memory.readTaskHeapByte(0), undefined);
      current = { slot: 0, taskId: next };
      const fresh = memory.acquireTaskHeap();
      assert.ok(fresh.ok);
      assert.equal(fresh.value.baseAddress, loan.value.baseAddress);
      for (let i = 0; i < 17; i++) assert.equal(memory.readTaskHeapByte(i), 0);
      assert.ok(memory.writeTaskHeapByte(1, 42));
      for (let i = 0; i < 17; i++) assert.equal(memory.readTaskHeapByte(i), i === 1 ? 42 : 0);
      assert.equal(memory.writeTaskHeapByte(17, 1), false);
      current = peer;
      assert.equal(memory.readTaskHeapByte(0), 99);
    }
  }
});

test("TEST-MEM-35: SHM is zero at first mapping after return, reclaim, split and merge", () => {
  for (const fault of [false, true]) for (const next of [1, 2]) {
    for (const old of [0x11, 0x55]) {
      let actor = 1;
      const memory = mappedMemory({ ...DEFAULT_SYSTEM_CONFIG, shmPoolBytes: 192 }, () => actor);
      const published: number[] = [];
      memory.onMapPage = (id, _base, _owner, size) => {
        published.push(size);
        assert.deepEqual(sharedBlock(memory, id, actor, size).read(), new Uint8Array(size));
      };
      function allocate(size: number) {
        const result = memory.allocateShared(size);
        assert.ok(result.ok);
        return result.value;
      }
      const a = allocate(64);
      sharedBlock(memory, a.handle, a.ownerTask, a.sizeBytes).fill(old);
      actor = 3;
      const b = allocate(128);
      sharedBlock(memory, b.handle, b.ownerTask, b.sizeBytes).fill(77);
      actor = 1;
      if (fault) memory.reclaimTaskResources(actor);
      else assert.ok(memory.releaseShared(a).ok);
      actor = next;
      const c = allocate(64);
      assert.equal(c.baseAddress, a.baseAddress);
      const bytes = sharedBlock(memory, c.handle, c.ownerTask, c.sizeBytes);
      assert.deepEqual(bytes.read(), new Uint8Array(64));
      bytes.write(1, 42);
      const expected = new Uint8Array(64);
      expected[1] = 42;
      assert.deepEqual(bytes.read(), expected);
      bytes.fill(old);
      assert.ok(memory.releaseShared(c).ok);
      const left = allocate(17);
      const right = allocate(44);
      assert.equal(left.baseAddress, a.baseAddress);
      assert.equal(right.baseAddress, a.baseAddress + 17);
      sharedBlock(memory, left.handle, left.ownerTask, left.sizeBytes).fill(old);
      sharedBlock(memory, right.handle, right.ownerTask, right.sizeBytes).fill(old);
      assert.ok(memory.releaseShared(left).ok);
      assert.ok(memory.releaseShared(right).ok);
      assert.equal(allocate(64).baseAddress, a.baseAddress);
      assert.deepEqual(published, [64, 128, 64, 17, 44, 64]);
      actor = b.ownerTask;
      assert.deepEqual(sharedBlock(memory, b.handle, actor, b.sizeBytes).read(), new Uint8Array(128).fill(77));
    }
  }
});

for (const receiverFirst of [false, true]) {
  test(`TEST-MEM-10 / TEST-COOS-11: move the same allocation, receiver first=${receiverFirst}`, () => {
    const { coos, ipc, memory, a, b, send } = mappedRoute(DEFAULT_SYSTEM_CONFIG);
    const block = coos.runAsTask(a, () => memory.allocateShared(64));
    assert.ok(block.ok);
    const bytes = sharedBlock(memory, block.value.handle, a, 64);
    bytes.fill(42);
    bytes.write(63, 100);
    const before = bytes.read();
    const mapping = new VmmioSpace(1, 1);
    const base = 0xe000_0000;
    assert.ok(mapping.mapShared(base, block.value.handle, memory));
    assert.deepEqual(mapping.loadU8(base, a), { ok: true, value: 42 });
    function checkRevoked() {
      assert.equal(mapping.loadU8(base, a).ok, false);
      assert.equal(mapping.storeU8(base, 1, a).ok, false);
    }
    if (receiverFirst) {
      assert.equal(coos.runAsTask(b, () => ipc.receiveMessage(3)).ok, false);
      assert.equal(coos.getTaskState(b), "blocked_recv");
    }
    const request = send(block.value.handle);
    assert.equal(coos.getTaskState(a), "blocked_send");
    checkRevoked();
    const grant = request.receive();
    assert.equal(coos.getTaskState(a), "blocked_send");
    const view = coos.runAsTask(b, () => memory.claimShared(grant));
    assert.ok(view.ok);
    assert.equal(view.value.baseAddress, block.value.baseAddress);
    checkRevoked();
    assert.deepEqual(sharedBlock(memory, grant, b, 64).read(), before);
    request.reply();
    assert.equal(coos.getTaskState(a), "ready");
  });
}

test("TEST-MEM-35: IPC grant and cancellation preserve bytes at publication", () => {
  const { coos, memory, send } = mappedRoute(DEFAULT_SYSTEM_CONFIG);
  const block = coos.runAsTask(1, () => memory.allocateShared(17));
  assert.ok(block.ok);
  const expected = new Uint8Array(17).fill(0x55);
  sharedBlock(memory, block.value.handle, 1, 17).fill(0x55);
  const owners: number[] = [];
  memory.onMapPage = (id, _base, owner) => {
    owners.push(owner);
    assert.deepEqual(sharedBlock(memory, id, owner, expected.length).read(), expected);
  };
  const request = send(block.value.handle);
  const grant = request.receive();
  expected[16] = 42;
  sharedBlock(memory, grant, 2, 17).write(16, 42);
  assert.ok(coos.terminateTask(2).ok && request.msg.cancelled);
  assert.deepEqual(owners, [2, 1]);
});

test("TEST-MEM-34: only the issued view can release, and a previous transaction cannot reply again", () => {
  const { coos, ipc, memory, a, b, send } = mappedRoute(DEFAULT_SYSTEM_CONFIG);
  const invalid = { ok: false, error: "invalid_owner" };
  const original = coos.runAsTask(a, () => {
    const block = memory.allocateShared(8);
    assert.ok(block.ok);
    const view = block.value;
    assert.deepEqual(memory.claimShared(view.handle), invalid);
    assert.equal(memory.sharedMapping({ ...view }), null);
    assert.deepEqual(memory.releaseShared({ ...view }), invalid);
    return view;
  });
  const mapping = coos.runAsTask(a, () => memory.sharedMapping(original));
  assert.ok(mapping);
  memory.onUnmapShared = () => {
    assert.equal(memory.sharedMapping(original), null);
    assert.deepEqual(memory.releaseShared(original), invalid);
  };
  const first = send(original.handle);
  const sent = first.receive();
  const peer = coos.runAsTask(b, () => {
    assert.deepEqual(memory.claimShared(sent & 0xffff), invalid);
    const view = memory.claimShared(sent);
    assert.ok(view.ok);
    assert.deepEqual(memory.claimShared(sent), invalid);
    return view.value;
  });
  const restored = first.reply();
  coos.runAsTask(a, () => {
    const current = memory.claimShared(restored);
    assert.ok(current.ok);
    assert.notEqual(memory.sharedMapping(current.value), mapping);
    assert.deepEqual(memory.claimShared(restored), invalid);
  });
  const next = send(restored);
  const granted = next.receive();
  coos.runAsTask(b, () => {
    assert.equal(coos.ownsDeliveredRequest(3, first.msg), false);
    assert.equal(coos.ownsDeliveredRequest(3, next.msg), true);
    assert.equal(ipc.replyMessage(first.msg, 0), "err_invalid_response");
    assert.deepEqual(memory.releaseShared(peer), invalid);
    const last = memory.claimShared(granted);
    assert.ok(last.ok && memory.releaseShared(last.value).ok);
  });
});

test("TEST-MEM-34: A to B to A preserves the allocation but never reopens an earlier issuance", () => {
  const { coos, memory, a, b, send } = mappedRoute(DEFAULT_SYSTEM_CONFIG);
  const first = coos.runAsTask(a, () => memory.allocateShared(8));
  assert.ok(first.ok);
  const old = first.value;
  sharedBlock(memory, old.handle, a, 8).fill(73);
  const oldMapping = coos.runAsTask(a, () => memory.sharedMapping(old));
  let view = old;
  for (let i = 0; i < DEFAULT_SYSTEM_CONFIG.maxLoanIds; i++) {
    const request = send(view.handle);
    const sent = request.receive();
    assert.ok(coos.runAsTask(b, () => memory.claimShared(sent)).ok);
    const back = request.reply();
    // At wrap the saved selector is valid for the new grant.
    const selector = i === DEFAULT_SYSTEM_CONFIG.maxLoanIds - 1 ? old.handle : back;
    const claimed = coos.runAsTask(a, () => memory.claimShared(selector));
    assert.ok(claimed.ok);
    view = claimed.value;
  }
  coos.runAsTask(a, () => {
    assert.deepEqual(view, old);
    assert.notEqual(view, old);
    assert.equal(memory.sharedMapping(old), null);
    assert.equal(memory.releaseShared(old).ok, false);
    assert.equal(memory.claimShared(old.handle).ok, false);
    const current = memory.sharedMapping(view);
    assert.ok(current && current !== oldMapping);
    assert.deepEqual(sharedBlock(memory, view.handle, a, 8).read(), new Uint8Array(8).fill(73));
    assert.ok(memory.releaseShared(view).ok);
  });
});
