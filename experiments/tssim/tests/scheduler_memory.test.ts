import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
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
  assert.deepEqual(coos.drainInterrupts(), []);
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
  const { memory } = createSystem({ config: { profileName: "host-multi-arena", maxRuntimeArenas: 2 } });
  const first = memory.acquireRuntimeArena(1);
  assert.ok(first.ok);
  assert.deepEqual(memory.acquireRuntimeArena(1), first);
  const other = memory.acquireRuntimeArena(2);
  assert.ok(other.ok && other.value !== first.value);
  const a = memory.bumpAlloc(first.value, 9), b = memory.bumpAlloc(first.value, 4);
  assert.ok(a.ok && b.ok && b.value >= a.value + 9);
  assert.deepEqual(memory.bumpAlloc(first.value, 0x100000), { ok: false, error: "out_of_memory" });
  memory.resetRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(first.value, 9), a);
  memory.releaseRuntimeArena(first.value);
  assert.deepEqual(memory.bumpAlloc(first.value, 4), { ok: false, error: "invalid_owner" });
  assert.ok(memory.acquireRuntimeArena(3).ok);
  assert.ok(memory.acquireJitCache().ok);
  assert.equal(memory.acquireJitCache().ok, false);
});

test("TEST-MEM-10d: ownership and mapping notifications follow successful transitions only", () => {
  const { memory } = createSystem();
  const changes: number[][] = [];
  memory.onOwnerChanged = (h, base, old, owner) => {
    assert.equal(memory.readSharedOwner(h), owner);
    changes.push([h, base, old, owner]);
  };
  memory.onMapPage = (h, base, owner, size) => changes.push([h, base, owner, size]);
  memory.onUnmapPage = (h, base) => changes.push([h, base]);
  const block = memory.allocateShared(1, 8);
  assert.ok(block.ok);
  const h = block.value.handle;
  assert.equal(memory.revokeShared(2, h).ok, false);
  const loan = memory.lendShared(1, h);
  const g2 = memory.grantShared(2, h);
  assert.ok(g2.ok);
  assert.equal(memory.claimShared(2, h).ok, false);
  assert.ok(memory.claimShared(2, g2.value.handle).ok);
  assert.ok(loan.recover(true, 2));
  assert.equal(memory.releaseShared(1, h).ok, false);
  const restoredHandle = ((memory.readSharedGeneration(h)! & 0xffff) << 16) | (h & 0xffff);
  assert.ok(memory.releaseShared(1, restoredHandle).ok);
  const p = block.value.baseAddress;
  const slotId = h & 0xffff;
  assert.deepEqual(changes, [
    [slotId,p,1,8], [slotId,p,1,255], [slotId,p,255,2], [slotId,p,2,8], [slotId,p,2,255], [slotId,p,255,1], [slotId,p,1,8], [slotId,p],
  ]);
});

test("RuntimeMemory enforces SHM flight sentinel, generation invalidation, owner checks, and exit reclaim", () => {
  const { coos, memory } = createSystem();
  const a = coos.registerTask("a", "runtime", () => "yield");
  const b = coos.registerTask("b", "runtime", () => "yield");
  assert.ok(a.ok && b.ok);

  assert.deepEqual(coos.runAsTask(a.value, () => memory.allocateShared(b.value, 32)), {
    ok: false,
    error: "invalid_owner",
  });
  assert.deepEqual(coos.runAsTask(a.value, () => memory.acquireTaskHeap(b.value)), {
    ok: false,
    error: "invalid_owner",
  });

  const alloc = coos.runAsTask(a.value, () => memory.allocateShared(a.value, 32));
  assert.ok(alloc.ok);
  const h = alloc.value.handle;
  const g0 = alloc.value.generation;
  assert.ok(memory.revokeShared(a.value, h, g0).ok);
  assert.equal(memory.readSharedOwner(h), FB_TASK_ID_FLIGHT);
  assert.equal(memory.getSharedBytes(h), null);
  const granted = memory.grantShared(b.value, h);
  assert.ok(granted.ok);
  assert.notEqual(granted.value.generation, g0);
  assert.deepEqual(memory.claimShared(b.value, h, g0), { ok: false, error: "invalid_owner" });
  assert.deepEqual(memory.claimShared(b.value, h), { ok: false, error: "invalid_owner" });
  assert.ok(memory.claimShared(b.value, granted.value.handle, granted.value.generation).ok);
  assert.ok(memory.revokeShared(b.value, granted.value.handle, granted.value.generation).ok);
  const back = memory.grantShared(a.value, h);
  assert.ok(back.ok);
  assert.deepEqual(memory.claimShared(a.value, h), { ok: false, error: "invalid_owner" });
  assert.deepEqual(memory.claimShared(a.value, h, g0), { ok: false, error: "invalid_owner" });
  assert.ok(memory.releaseShared(a.value, back.value.handle, back.value.generation).ok);

  const shm = coos.runAsTask(a.value, () => memory.allocateShared(a.value, 32));
  const heap1 = coos.runAsTask(a.value, () => memory.acquireTaskHeap(a.value));
  assert.ok(shm.ok && heap1.ok);
  assert.ok(coos.terminateTask(a.value).ok);
  assert.equal(memory.readSharedOwner(shm.value.handle), null);
  const c = coos.registerTask("c", "runtime", () => "yield");
  assert.ok(c.ok);
  const heap2 = coos.runAsTask(c.value, () => memory.acquireTaskHeap(c.value));
  assert.ok(heap2.ok);
  assert.ok(heap2.value.baseAddress <= heap1.value.baseAddress);
});
