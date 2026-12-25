import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { BitSet, BumpArena, RingBuffer } from "../src/tier1_core/containers.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";

test("BumpArena, RingBuffer, and BitSet enforce bounded capacities", () => {
  const arena = new BumpArena(16);
  assert.equal(arena.alloc(4, 4), 0);
  assert.equal(arena.alloc(5, 8), 8);
  assert.equal(arena.alloc(4, 4), null);
  arena.reset();
  assert.equal(arena.used, 0);

  const ring = new RingBuffer<number>(2);
  assert.equal(ring.push(10), true);
  assert.equal(ring.push(20), true);
  assert.equal(ring.push(30), false);
  assert.equal(ring.pop(), 10);
  assert.equal(ring.pop(), 20);
  assert.equal(ring.pop(), undefined);

  const bits = new BitSet(40);
  assert.equal(bits.get(33), false);
  bits.set(33, true);
  assert.equal(bits.get(33), true);
  bits.set(33, false);
  assert.equal(bits.get(33), false);
});

test("CoosKernel runs cooperative tasks deterministically and bounds CSP handoffs", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxConsecutiveHandoffs: 2 };
  const printk = new BufferedPrintkSink();
  const coos = new CoosKernel(cfg, printk);

  const order: string[] = [];
  let t1Runs = 0;
  let t2Runs = 0;
  const t1 = coos.registerTask("t1", "runtime", () => {
    order.push("t1");
    t1Runs += 1;
    return t1Runs < 2 ? "yield" : "done";
  });
  const t2 = coos.registerTask("t2", "runtime", () => {
    order.push("t2");
    t2Runs += 1;
    return t2Runs < 2 ? "yield" : "done";
  });
  assert.ok(t1.ok && t2.ok);
  coos.runUntilIdle(10);
  assert.deepEqual(order, ["t1", "t2", "t1", "t2"]);

  // CSP rendezvous + max consecutive handoff yield
  const sender = coos.registerTask("sender", "runtime", () => "yield");
  const receiver = coos.registerTask("receiver", "core_service", () => "yield");
  assert.ok(sender.ok && receiver.ok);

  const recv1 = coos.runAsTask(receiver.value, () => coos.cspRecv<string>(1));
  assert.equal(recv1.action, "block");
  assert.equal(coos.getChannelState(1), "recv");

  const send1 = coos.runAsTask(sender.value, () => coos.cspSend(1, "hello"));
  assert.equal(send1, "direct_switch");

  const delivered1 = coos.runAsTask(receiver.value, () => coos.cspRecv<string>(1));
  assert.equal(delivered1.payload, "hello");

  // Second handoff hits maxConsecutiveHandoffs=2 -> yield_to_scheduler
  coos.runAsTask(receiver.value, () => coos.cspRecv<string>(1));
  const send2 = coos.runAsTask(sender.value, () => coos.cspSend(1, "world"));
  assert.equal(send2, "yield_to_scheduler");
});

test("CoosKernel interrupt queue stays bounded and never mutates task states on enqueue", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, interruptQueueCapacity: 2 };
  const printk = new BufferedPrintkSink();
  const coos = new CoosKernel(cfg, printk);
  const t = coos.registerTask("worker", "runtime", () => "yield");
  assert.ok(t.ok);
  assert.equal(coos.getTaskState(t.value), "ready");

  assert.equal(coos.notifyInterrupt({ vectorId: 1, sourceId: 2, causeCode: 3, payload0: 4, payload1: 5 }), true);
  assert.equal(coos.notifyInterrupt({ vectorId: 2, sourceId: 2, causeCode: 3, payload0: 0, payload1: 0 }), true);
  assert.equal(coos.notifyInterrupt({ vectorId: 3, sourceId: 2, causeCode: 3, payload0: 0, payload1: 0 }), false);
  assert.equal(coos.getTaskState(t.value), "ready");
  assert.equal(printk.records.length, 1);
  assert.equal(coos.drainInterrupts().length, 2);
});

test("Terminated READY ids are removed before reuse at capacity", () => {
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxTasks: 2 }, new BufferedPrintkSink());
  const old = coos.registerTask("old", "runtime", () => "done");
  const seen: string[] = [];
  assert.ok(old.ok);
  assert.ok(coos.registerTask("peer", "runtime", () => { seen.push("peer"); return "yield"; }).ok);
  assert.ok(coos.terminateTask(old.value).ok);
  const next = coos.registerTask("new", "runtime", () => { seen.push("new"); return "yield"; });
  assert.deepEqual(next, old);
  coos.runUntilIdle(4);
  assert.deepEqual(seen, ["peer", "new", "peer", "new"]);
});
