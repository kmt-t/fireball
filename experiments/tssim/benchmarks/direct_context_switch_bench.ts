import assert from "node:assert/strict";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { CoosKernel, type TaskStepOutcome } from "../src/tier1_core/coos.ts";
import { PRINTK_COOS_HANDOFF_LIMIT } from "../src/tier1_core/printk.ts";
import type { ChannelAction } from "../src/tier1_core/types.ts";

// Two workers exchange a sequence number. A third runnable task witnesses
// every return to FIFO scheduling, independently of the reported action.
export function runHandoffs(count: number, bound: number) {
  assert.ok(Number.isSafeInteger(count) && count > 0);
  assert.ok(Number.isSafeInteger(bound) && bound > 0);
  const actions: ChannelAction[] = [];
  const peerAt: number[] = [];
  const received: number[] = [];
  const limits: number[] = [];
  const kernel = new CoosKernel({ ...DEFAULT_SYSTEM_CONFIG, maxConsecutiveHandoffs: bound }, {
    writeEvent(_level, event, _id, n) {
      if (event === PRINTK_COOS_HANDOFF_LIMIT) limits.push(n!);
      return 0;
    },
  });

  function worker(channel: number): TaskStepOutcome {
    if (channel === 0 || actions.length > 0) {
      const msg = kernel.cspRecv<number>(channel);
      if (msg.action === "block") return "blocked";
      received.push(msg.payload!);
      if (received.length === count) return "done";
    }
    actions.push(kernel.cspSend(1 - channel, actions.length + 1));
    // Re-arm the opposite direction before giving control to the next task.
    return kernel.cspRecv(channel).action === "block" ? "blocked" : "done";
  }

  assert.ok(kernel.registerTask("A", "runtime", () => worker(0)).ok);
  assert.ok(kernel.registerTask("B", "runtime", () => worker(1)).ok);
  assert.ok(kernel.registerTask("peer", "runtime", () => {
    peerAt.push(actions.length);
    return "yield";
  }).ok);
  assert.ok(kernel.runStep()); // A waits before the first send.
  const start = process.hrtime.bigint();
  let steps = 0;
  while (received.length < count && steps <= 2 * count && kernel.runStep()) steps++;
  const elapsed = process.hrtime.bigint() - start;

  const forced = Math.floor(count / (bound + 1));
  assert.equal(steps, count + forced + 1);
  assert.equal(actions.length, count);
  assert.equal(received.length, count);
  assert.equal(peerAt.length, forced);
  assert.equal(limits.length, forced);
  for (let i = 1; i <= count; i++) {
    assert.equal(received[i - 1], i);
    assert.equal(actions[i - 1], i % (bound + 1) === 0 ? "yield_to_scheduler" : "direct_switch");
  }
  for (let i = 0; i < forced; i++) {
    assert.equal(peerAt[i], (i + 1) * (bound + 1));
    assert.equal(limits[i], bound);
  }
  return { actions, peerAt, nsPerHandoff: Number(elapsed) / count };
}

if (import.meta.main) {
  const count = 100_000;
  const cases = [4, count].map(bound => {
    runHandoffs(10_000, bound);
    return { bound, times: new Float64Array(6), fifo: 0 };
  });
  for (let round = 0; round < 6; round++) {
    for (const sample of cases) {
      const result = runHandoffs(count, sample.bound);
      sample.times[round] = result.nsPerHandoff;
      sample.fifo = result.peerAt.length;
    }
    cases.reverse();
  }
  console.log(`Node ${process.version}, ${count} TS handoffs per sample (ns/handoff)`);
  for (const { bound, times, fifo } of cases) {
    times.sort();
    const median = (times[2]! + times[3]!) / 2;
    console.log(`bound=${bound} direct=${count - fifo} fifo=${fifo} median=${median.toFixed(1)} range=${times[0]!.toFixed(1)}..${times[5]!.toFixed(1)}`);
  }
}
