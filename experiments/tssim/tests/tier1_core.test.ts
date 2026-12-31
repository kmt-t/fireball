import assert from "node:assert/strict";
import test from "node:test";
import { runHandoffs } from "../benchmarks/direct_context_switch_bench.ts";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import {
  BitSet,
  BumpArena,
  MutableRadixBinaryTreeStorage,
  ReadOnlyBitStorage,
  ReadOnlyFlatMapStorage,
  ReadOnlyFlatSetStorage,
  ReadOnlyRadixBinaryTreeStorage,
  RingBuffer,
  StaticVector,
} from "../src/tier1_core/containers.ts";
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

test("TEST-SCHED-01/05: two FIFO rounds precede both final dispatches", () => {
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxTasks: 2 }, new BufferedPrintkSink());
  const order: string[] = [];
  for (const name of ["A", "B"]) {
    let runs = 0;
    assert.ok(coos.registerTask(name, "runtime", () => {
      runs += 1;
      order.push(name + runs);
      return runs <= 2 ? "yield" : "done";
    }).ok);
  }
  assert.equal(coos.runUntilIdle(4), 4);
  assert.deepEqual(order, ["A1", "B1", "A2", "B2"]);
  assert.deepEqual(coos.getTaskStates(), ["ready", "ready"]);
  assert.equal(coos.runUntilIdle(3), 2);
  assert.deepEqual(order.slice(4), ["A3", "B3"]);
  assert.deepEqual(coos.getTaskStates(), ["terminated", "terminated"]);
});

test("TEST-SCHED-04/06: only a matching event requeues the worker behind ready peers", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  const log: string[] = [];
  coos.onIdle(() => log.push("idle"));
  const worker = coos.registerTask("worker", "runtime", () => {
    const event = coos.waitEvent(4);
    log.push(event === undefined ? "wait" : "resume " + event);
    return event === undefined ? "blocked" : "done";
  });
  assert.ok(worker.ok);
  assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(worker.value), "blocked_event");
  assert.ok(coos.signalEvent(worker.value, 2));
  assert.equal(coos.runStep(), false);
  assert.deepEqual(log, ["wait", "idle"]);
  assert.ok(coos.registerTask("peer", "runtime", () => { log.push("peer"); return "done"; }).ok);
  assert.ok(coos.signalEvent(worker.value, 4));
  assert.equal(coos.getTaskState(worker.value), "ready");
  assert.equal(coos.runUntilIdle(3), 2);
  assert.deepEqual(log, ["wait", "idle", "peer", "resume 4", "idle"]);
  assert.equal(coos.getTaskState(worker.value), null);
});

test("TEST-SCHED-09/10: duplicate and capacity failures preserve both FIFO entries", () => {
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxTasks: 2 }, new BufferedPrintkSink());
  const order: string[] = [];
  const add = (name: string, id?: number) => coos.registerTask(name, "runtime", () => {
    order.push(name);
    return "done";
  }, id);
  assert.ok(add("A", 2).ok);
  assert.deepEqual(add("duplicate", 2), { ok: false, error: "duplicate_task" });
  assert.ok(add("B").ok);
  assert.deepEqual(add("overflow"), { ok: false, error: "task_capacity_exceeded" });
  assert.equal(coos.runUntilIdle(3), 2);
  assert.deepEqual(order, ["A", "B"]);
});

test("TEST-SCHED-18: ready peer runs before idle and the timer resumes only at expiry", () => {
  let now = 0n;
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink(), () => now);
  const log: [string, bigint][] = [];
  coos.onIdle(() => log.push(["idle", now]));
  let started = false;
  const timer = coos.registerTask("timer", "runtime", () => {
    if (started) {
      log.push(["resume", now]);
      return "done";
    }
    started = true;
    log.push(["wait", now]);
    return coos.waitUntil(5n) ? "blocked" : "done";
  });
  assert.ok(timer.ok);
  let yielded = false;
  assert.ok(coos.registerTask("peer", "runtime", () => {
    if (yielded) return "done";
    yielded = true;
    log.push(["peer", now]);
    return "yield";
  }).ok);
  assert.equal(coos.runUntilIdle(4), 3);
  assert.deepEqual(log, [["wait", 0n], ["peer", 0n], ["idle", 0n]]);
  now = 4n;
  assert.equal(coos.runStep(), false);
  assert.equal(coos.getTaskState(timer.value), "blocked_timer");
  now = 5n;
  assert.ok(coos.runStep());
  assert.deepEqual(log.slice(3), [["idle", 4n], ["resume", 5n]]);
  assert.equal(coos.getTaskState(timer.value), null);
});

test("TEST-COOS-03/04/06/07: dispatch two direct targets, then a FIFO peer, and repeat", () => {
  const { actions, peerAt } = runHandoffs(7, 2);
  assert.deepEqual(actions, [
    "direct_switch", "direct_switch", "yield_to_scheduler",
    "direct_switch", "direct_switch", "yield_to_scheduler", "direct_switch",
  ]);
  assert.deepEqual(peerAt, [3, 6]);
});

test("TEST-COOS-01/02/06/11: a waiting sender resumes ahead of a ready peer exactly once", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  const messages = [{ value: 42 }, { value: 100 }];
  const received: unknown[] = [];
  const order: string[] = [];
  let sent = 0;
  const sender = coos.registerTask("sender", "runtime", () => {
    order.push("sender");
    if (sent === messages.length) return "done";
    return coos.cspSend(1, messages[sent++]) === "block" ? "blocked" : "done";
  });
  const receiver = coos.registerTask("receiver", "runtime", () => {
    order.push("receiver");
    received.push(coos.cspRecv(1).payload);
    return received.length === messages.length ? "done" : "yield";
  });
  assert.ok(sender.ok && receiver.ok);
  assert.ok(coos.registerTask("peer", "runtime", () => { order.push("peer"); return "done"; }).ok);
  assert.ok(coos.runStep());
  assert.equal(coos.getTaskState(sender.value), "blocked_send");
  assert.equal(coos.getChannelState(1), "send");
  // Check storage as well as delivery. Equal outputs alone cannot exclude a channel buffer.
  assert.equal(coos["tasks"][sender.value]!.pendingValue, messages[0]);
  assert.equal("payload" in coos["channels"][1]!, false);
  assert.ok(coos.runStep());
  assert.equal(coos["tasks"][sender.value]!.pendingValue, undefined);
  assert.equal(coos.getChannelState(1), "none");
  assert.equal(coos["readyQueue"].length, 2); // peer and receiver only
  assert.equal(coos.runUntilIdle(5), 4);
  assert.deepEqual(order, ["sender", "receiver", "sender", "peer", "receiver", "sender"]);
  assert.equal(received[0], messages[0]);
  assert.equal(received[1], messages[1]);
  assert.equal(coos.getTaskState(sender.value), null);
  assert.equal(coos.getTaskState(receiver.value), null);
});

test("TEST-COOS-06/07: a FIFO dispatch starts a fresh allowance for a direct receiver", () => {
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxConsecutiveHandoffs: 1 }, new BufferedPrintkSink());
  const order: number[] = [];
  const receiver = coos.registerTask("receiver", "runtime", () => {
    const msg = coos.cspRecv<number>(1);
    if (msg.action === "block") return "blocked";
    order.push(msg.payload!);
    return "yield";
  });
  const sender = coos.registerTask("sender", "runtime", () => {
    order.push(0);
    return "yield";
  });
  assert.ok(receiver.ok && sender.ok);
  for (const value of [1, 2]) {
    assert.equal(coos.runAsTask(receiver.value, () => coos.cspRecv(1)).action, "block");
    assert.equal(coos.runAsTask(sender.value, () => coos.cspSend(1, value)), "direct_switch");
    assert.equal(coos["readyQueue"].length, 1);
    assert.ok(coos.runStep());
    assert.ok(coos.runStep());
  }
  assert.deepEqual(order, [1, 0, 2, 0]);
});

test("TEST-COOS-07: mixed arrival orders share the same limit and reset after yield", () => {
  const printk = new BufferedPrintkSink();
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxConsecutiveHandoffs: 1 }, printk);
  const order: string[] = [];
  const a = coos.registerTask("a", "runtime", () => { order.push("a"); return "yield"; });
  const b = coos.registerTask("b", "runtime", () => { order.push("b"); return "yield"; });
  assert.ok(a.ok && b.ok);
  for (let i = 0; i < 2; i++) {
    assert.equal(coos.runAsTask(b.value, () => coos.cspRecv(1)).action, "block");
    assert.equal(coos.runAsTask(a.value, () => coos.cspSend(1, i)), "direct_switch");
    assert.equal(coos.runAsTask(b.value, () => coos.cspRecv(1)).payload, i);
    assert.equal(coos.runAsTask(a.value, () => coos.cspSend(1, i)), "block");
    assert.deepEqual(coos.runAsTask(b.value, () => coos.cspRecv(1)), { action: "yield_to_scheduler", payload: i });
    assert.ok(coos.runStep());
  }
  assert.deepEqual(order, ["b", "b"]);
  assert.equal(printk.decodedLines.filter(line =>
    line.includes(`COOS: handoff limit reached (task=${a.value}, count=1)`)).length, 2);
});

test("TEST-COOS-11/12: cancelling a waiting send or an unread handoff runs cleanup once", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  const a = coos.registerTask("a", "runtime", () => "done");
  const b = coos.registerTask("b", "runtime", () => "done");
  assert.ok(a.ok && b.ok);
  let cancelled = 0;
  const cancel = () => { cancelled++; };
  coos.runAsTask(a.value, () => {
    assert.equal(coos.cspSend(1, 42, cancel), "block");
    assert.throws(() => coos.cspSend(2, 100), /non-waiting/);
  });
  assert.ok(coos.terminateTask(a.value).ok);
  assert.equal(cancelled, 1);
  assert.equal(coos.getChannelState(1), "none");
  assert.equal(coos.runAsTask(b.value, () => coos.cspRecv(1)).action, "block");
  const replacement = coos.registerTask("replacement", "runtime", () => "done", a.value);
  assert.ok(replacement.ok);
  assert.equal(coos.runAsTask(a.value, () => coos.cspSend(1, 100, cancel)), "direct_switch");
  assert.ok(coos.terminateTask(b.value).ok);
  assert.equal(cancelled, 2);
  assert.equal(coos.runUntilIdle(3), 1);
  assert.equal(cancelled, 2);
});

test("TEST-SCHED-17: selective FIFO removal preserves every prefix and stable suffix across wrap", () => {
  for (let capacity = 1; capacity <= 6; capacity++) {
    for (let head = 0; head < capacity; head++) {
      for (let start = 0; start <= capacity; start++) {
        for (let mask = 0; mask < 1 << (capacity - start); mask++) {
          const ring = new RingBuffer<number>(capacity);
          for (let i = 0; i < head; i++) { ring.push(i); ring.pop(); }
          const items = Array.from({ length: capacity }, (_, i) => i);
          for (const i of items) assert.ok(ring.push(i));
          const selected = (i: number) => i >= start && !!(mask & (1 << (i - start)));
          const visited: number[] = [];
          const kept = ring.consumeWhere(start, i => { visited.push(i); return selected(i); });
          assert.deepEqual(visited, items.slice(start));
          const remaining = items.filter(i => !selected(i));
          assert.equal(kept, remaining.length);
          for (const i of items.filter(selected)) {
            assert.ok(ring.push(capacity + i));
            remaining.push(capacity + i);
          }
          assert.ok(ring.isFull);
          assert.deepEqual(remaining.map(() => ring.pop()), remaining);
          assert.ok(ring.isEmpty);
        }
      }
    }
  }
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
  assert.equal(printk.byteRecords.length, 1);
  assert.match(printk.decodedLines[0]!, /COOS: irq queue overflow dropped \(vector=3, dropped_total=1\)/);
  assert.equal(coos.queuedInterrupts, 2);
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

test("CoosKernel prioritizes direct_switch, logs long slices, counts IRQ drops, and handles shutdown", () => {
  const printk = new BufferedPrintkSink();
  let now = 0n;
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, interruptQueueCapacity: 1, taskSliceLogThresholdNs: 100 };
  const coos = new CoosKernel(cfg, printk, () => now);
  const order: string[] = [];

  const receiver = coos.registerTask("recv", "core_service", () => {
    const got = coos.cspRecv<number>(1);
    if (got.payload !== undefined) {
      order.push(`recv:${got.payload}`);
      return "done";
    }
    return "blocked";
  });
  const sender = coos.registerTask("send", "runtime", () => {
    now += 250n;
    const action = coos.cspSend(1, 7);
    order.push(`send:${action}`);
    return "done";
  });
  const bystander = coos.registerTask("peer", "runtime", () => {
    order.push("peer");
    return "done";
  });
  assert.ok(receiver.ok && sender.ok && bystander.ok);

  const states = coos.getTaskStates();
  assert.equal(states[receiver.value - 1], "ready");
  assert.equal(states[cfg.maxTasks - 1], "terminated");

  coos.runUntilIdle(10);
  assert.deepEqual(order, ["send:direct_switch", "recv:7", "peer"]);
  assert.ok(printk.decodedLines.some((line) => line.includes(`COOS: long task slice (task=${sender.value}, duration_ns=0x00000000000000fa)`)));

  assert.equal(coos.notifyInterrupt({ vectorId: 1, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }), true);
  assert.equal(coos.notifyInterrupt({ vectorId: 2, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 }), false);
  assert.equal(coos.interruptDrops, 1);
  assert.ok(printk.decodedLines.some((line) => line.includes("COOS: irq queue overflow dropped (vector=2, dropped_total=1)")));

  assert.equal(coos.state, "operational");
  const live = coos.registerTask("live", "runtime", () => "yield");
  assert.ok(live.ok);
  assert.equal(coos.registerTask("dup", "runtime", () => "done", live.value).ok, false);
  assert.ok(printk.decodedLines.some((line) => line.includes(`COOS: duplicate task id rejected (task=${live.value})`)));
  coos.shutdown();
  assert.equal(coos.state, "shutdown");
  assert.equal(coos.runStep(), false);
  assert.equal(coos.registerTask("late", "runtime", () => "done").ok, false);
  assert.ok(printk.decodedLines.some((line) => line.includes("COOS: task capacity exceeded")));
});

test("CoosKernel waitUntil wakes after deadline and waitEvent wakes on signalEvent", () => {
  let nowNs = 0n;
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink(), () => nowNs, () => nowNs);
  const t1 = coos.registerTask("timer", "runtime", () => "yield");
  const t2 = coos.registerTask("evt", "runtime", () => "yield");
  assert.ok(t1.ok && t2.ok);
  assert.equal(coos.runAsTask(t1.value, () => coos.waitUntil(100n)), true);
  assert.equal(coos.getTaskState(t1.value), "blocked_timer");
  nowNs = 50n;
  coos.runStep();
  assert.equal(coos.getTaskState(t1.value), "blocked_timer");
  nowNs = 100n;
  coos.runStep();
  assert.equal(coos.getTaskState(t1.value), "ready");

  assert.equal(coos.runAsTask(t2.value, () => coos.waitEvent(0x04)), undefined);
  assert.equal(coos.getTaskState(t2.value), "blocked_event");
  assert.equal(coos.signalEvent(t2.value, 0x04), true);
  assert.equal(coos.getTaskState(t2.value), "ready");
  assert.equal(coos.runAsTask(t2.value, () => coos.waitEvent(0x04)), 0x04);
});

test("Storage containers and StaticVector enforce fixed capacities and lookups", () => {
  const fset = new ReadOnlyFlatSetStorage([30, 10, 20]);
  assert.equal(fset.asView().contains(20), true);
  assert.equal(fset.asView().contains(99), false);

  const fmap = new ReadOnlyFlatMapStorage([{ key: 5, value: "five" }, { key: 2, value: "two" }]);
  assert.equal(fmap.asView().find(5), "five");
  assert.equal(fmap.asView().find(3), undefined);

  const rtree = new ReadOnlyRadixBinaryTreeStorage([{ key: 0x100, value: "a" }, { key: 0x200, value: "b" }], 4);
  assert.equal(rtree.asView().find(0x200), "b");

  const mrtree = new MutableRadixBinaryTreeStorage<string>(2, 4, 1);
  assert.equal(mrtree.insert(1, "x"), true);
  assert.equal(mrtree.insert(2, "y"), true);
  assert.equal(mrtree.insert(3, "z"), false);
  assert.equal(mrtree.view().find(2), "y");
  assert.equal(mrtree.remove(1), true);
  assert.equal(mrtree.view().find(1), undefined);

  const rbits = new ReadOnlyBitStorage(Uint8Array.of(0b10_01_11_00), 2, 4);
  assert.equal(rbits.size, 4);
  assert.equal(rbits.at(1), 0b11);

  const vec = new StaticVector<number>(2);
  assert.equal(vec.push(1), true);
  assert.equal(vec.push(2), true);
  assert.equal(vec.push(3), false);
  assert.equal(vec.pop(), 2);
  assert.equal(vec.at(0), 1);

  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, timerIdlePollSliceNs: 500 }, new BufferedPrintkSink(), () => 0n, () => 0n);
  const t = coos.registerTask("sleep", "runtime", () => "yield");
  assert.ok(t.ok);
  assert.equal(coos.runAsTask(t.value, () => coos.waitUntil(2000n)), true);
  assert.equal(coos.nextTimerWaitNs(), 500n);
});

test("TEST-COOS-17: throwing task is reclaimed once without interrupting its peers", () => {
  const exited: number[] = [];
  const sink = new BufferedPrintkSink();
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, sink,
    () => 0n, undefined, id => exited.push(id));
  const bad = coos.registerTask("boom", "runtime", () => {
    throw new Error("simulated fault");
  });
  assert.ok(bad.ok);
  let runs = 0;
  const peer = coos.registerTask("peer", "runtime", () => { runs++; return "done"; });
  assert.ok(peer.ok);
  assert.equal(coos.runStep(), true);
  assert.equal(coos.state, "operational");
  assert.equal(coos.getTaskState(bad.value), null);
  assert.deepEqual(exited, [bad.value]);
  assert.deepEqual(sink.decodedLines, [`[ERROR] COOS: unhandled task exception (task=${bad.value})\n`]);
  assert.equal(coos.getTaskState(peer.value), "ready");
  assert.equal(coos.runStep(), true);
  assert.equal(runs, 1);
  assert.deepEqual(exited, [bad.value, peer.value]);
});

function sliceHistory(fail: boolean, high: 0 | 1) {
  let now = 0n;
  const output = new BufferedPrintkSink();
  const attempts: number[][] = [];
  const coos = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, taskSliceLogThresholdNs: 100 }, {
    writeEvent(level, id, task = 0, hi = 0, lo = 0) {
      const written = fail ? 0 : output.writeEvent(level, id, task, hi, lo);
      attempts.push([level, id, task, hi, lo, written]);
      return written;
    },
  }, () => now);
  const executed: number[] = [];
  for (const [index, duration] of [(BigInt(high) << 32n) + 101n, 100n, 99n].entries()) {
    let first = true;
    const task = coos.registerTask("peer-" + index, "runtime", () => {
      executed.push(index + 1);
      if (!first) return "done";
      first = false;
      now += duration;
      return "yield";
    });
    assert.ok(task.ok && task.value === index + 1);
  }
  // Inspect the FIFO without draining or rotating it between scheduling decisions.
  const queue: unknown = Reflect.get(coos, "readyQueue");
  assert.ok(queue instanceof RingBuffer);
  const history = [];
  for (let step = 0; step < 7; step++) {
    const ran = coos.runStep();
    const head: unknown = Reflect.get(queue, "head");
    const items: unknown = Reflect.get(queue, "items");
    assert.ok(typeof head === "number" && Array.isArray(items));
    const ready = Array.from({ length: queue.length }, (_, i) => items[(head + i) % queue.capacity]);
    history.push({ ran, ready, states: [...coos.getTaskStates()].slice(0, 3), executed: [...executed], now });
    assert.deepEqual(attempts, [[2, 0x0105, 1, high, 101, fail ? 0 : 16]]);
  }
  return history;
}

test("Long slice diagnostics: failed printk preserves every READY transition and result", () => {
  for (const high of [0, 1] as const) {
    const successful = sliceHistory(false, high);
    assert.deepEqual(sliceHistory(true, high), successful);
    assert.deepEqual(successful.map(h => h.ready), [[2, 3, 1], [3, 1, 2], [1, 2, 3], [2, 3], [3], [], []]);
    assert.deepEqual(successful.map(h => h.ran), [true, true, true, true, true, true, false]);
    assert.deepEqual(successful[0]!.states, ["ready", "ready", "ready"]);
    assert.deepEqual(successful[6]!.states, ["terminated", "terminated", "terminated"]);
    assert.deepEqual(successful[6]!.executed, [1, 2, 3, 1, 2, 3]);
  }
});

test("Single runnable task: state API observes two yields and re-entry without idle", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  coos.onIdle(() => assert.fail("idle while a task is runnable"));
  let runs = 0;
  const task = coos.registerTask("single", "runtime", () => {
    assert.ok(task.ok);
    assert.equal(coos.getTaskState(task.value), "running");
    return ++runs <= 2 ? "yield" : "done";
  });
  assert.ok(task.ok);
  for (const count of [1, 2]) {
    assert.ok(coos.runStep());
    assert.equal(runs, count);
    assert.equal(coos.getTaskState(task.value), "ready");
  }
  assert.ok(coos.runStep());
  assert.equal(runs, 3);
  assert.equal(coos.getTaskState(task.value), null);
});

test("Registration during dispatch: existing peer, new task, then yielding caller", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  const history: string[] = [];
  coos.onIdle(() => assert.fail("idle before the last task completed"));
  assert.ok(coos.registerTask("A", "runtime", () => {
    if (history.length) {
      history.push("A resumed");
      return "done";
    }
    history.push("A");
    const caller = coos.getCurrentTask()!.id;
    const child = coos.registerTask("C", "runtime", () => {
      history.push("C");
      return "done";
    });
    assert.ok(child.ok);
    assert.equal(coos.getTaskState(child.value), "ready");
    assert.equal(coos.getCurrentTask()?.id, caller);
    history.push("A yields");
    return "yield";
  }).ok);
  assert.ok(coos.registerTask("B", "runtime", () => {
    history.push("B");
    return "done";
  }).ok);
  assert.equal(coos.runUntilIdle(4), 4);
  assert.deepEqual(history, ["A", "A yields", "B", "C", "A resumed"]);
});
