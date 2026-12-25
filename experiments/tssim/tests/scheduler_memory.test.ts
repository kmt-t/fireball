import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import type { InterruptEvent } from "../src/tier1_core/types.ts";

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
  const { memory } = createSystem({ config: { maxRuntimeArenas: 2 } });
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
  assert.ok(memory.grantShared(2, h).ok);
  assert.ok(memory.claimShared(2, h).ok);
  assert.ok(loan.recover(true, 2));
  assert.ok(memory.releaseShared(1, h).ok);
  const p = block.value.baseAddress;
  assert.deepEqual(changes, [
    [h,p,1,8], [h,p,1,0], [h,p,0,2], [h,p,2,8], [h,p,2,0], [h,p,0,1], [h,p,1,8], [h,p],
  ]);
});
