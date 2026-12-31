// Execute a single in-memory COOS mutation in an isolated worker.
import assert from "node:assert/strict";
import { parentPort, workerData } from "node:worker_threads";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

const kernel = new URL("../../../experiments/tssim/src/tier1_core/coos.ts", import.meta.url);
const changes = {
  stale: [["this.detachReceivers(receiver);", ""]],
  late: [["this.detachReceivers(receiver);", ""],
    ["return this.handoff(receiver);",
      "const action = this.handoff(receiver); this.detachReceivers(receiver); return action;"]],
  // Forget the waiter without unlinking it. Otherwise the ordinary
  // single-channel exit cleanup would still remove the same registration.
  exit: [["this.detachReceivers(tcb);", "tcb.waitingChannel = null;"]],
};
if (workerData) registerHooks({
  load(url, context, next) {
    if (url !== kernel.href) return next(url, context);
    let source = readFileSync(kernel, "utf8");
    for (const [from, to] of changes[workerData]) {
      assert.equal(source.split(from).length, 2, "mutation site changed: " + from);
      source = source.replace(from, to);
    }
    return { format: "module-typescript", shortCircuit: true, source };
  },
});

const { traces } = await import("../../../experiments/tssim/tests/select_trace.ts");
parentPort.postMessage(traces);
