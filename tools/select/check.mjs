import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { isDeepStrictEqual, promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { obligation } from "./contract.mjs";

const run = promisify(execFile);
const link = obligation();

async function replay(mutant) {
  const worker = new Worker(new URL("./replay.mjs", import.meta.url), { workerData: mutant });
  let result;
  worker.once("message", rows => { result = rows; });
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.ok(Array.isArray(result), "missing observation");
  return result;
}

const model = JSON.parse((await run(process.argv[2],
  ["-m", "experiments.model_checking.select_trace"], { encoding: "utf8" })).stdout);
assert.equal(model.property, link.property);
const events = ["terminate", "runtime", "debugger"];
assert.equal(model.branches.length, events.length);
const expected = events.map((event, index) => {
  const branches = model.branches.filter(labels => labels.includes("winner_" + index));
  assert.equal(branches.length, 1, event);
  const [labels] = branches;
  assert.ok(labels.includes("detached") && !labels.includes("registered"));
  const ready = labels.includes("ready");
  assert.equal(ready, index !== 0);
  assert.equal(labels.includes("terminated"), !ready);
  const after = ["none"];
  return { event, before: ["recv"], wakes: ready ? [after] : [], after,
    state: ready ? "ready" : null, delivered: ready ? event : null };
});

function compare(rows, expectedRows = expected) {
  assert.ok(Array.isArray(rows), "expected an array of observations");
  assert.equal(rows.length, expectedRows.length, "missing branch");
  for (const want of expectedRows) {
    const row = rows.find(item => item.event === want.event);
    assert.ok(row, "missing " + want.event);
    for (const field of Object.keys(want)) {
      if (!isDeepStrictEqual(row[field], want[field])) {
        const at = want.event + "." + field;
        throw new Error(at + ": expected " + JSON.stringify(want[field]) +
          ", got " + JSON.stringify(row[field]), { cause: at });
      }
    }
  }
}

compare(model.python);
for (const [event, field, wrong] of [
  ["runtime", "before", ["recv", "recv"]],
  ["debugger", "wakes", [["recv"]]],
  ["terminate", "after", ["recv"]],
]) {
  const changed = model.python.map(row => row.event === event ? { ...row, [field]: wrong } : row);
  assert.throws(() => compare(changed), e => e.cause === event + "." + field);
}
console.log(link.property + ": model ↔ Python (3 branches), 3 negative controls passed");

const actual = await replay();
compare(actual);
for (const [name, field] of [["stale", "runtime.wakes"], ["late", "runtime.wakes"],
  ["exit", "terminate.after"]]) {
  const rows = await replay(name);
  if (name === "late") assert.deepEqual(rows.map(r => r.after), actual.map(r => r.after));
  assert.throws(() => compare(rows), e => e.cause === field);
}
const incomplete = model.python.map(({ wakes, ...rest }) => rest);
assert.throws(() => compare(incomplete), e => e.cause === "terminate.wakes");
assert.throws(() => compare([]), /missing branch/);
console.log("Model ↔ TS (one destination channel), 3 mutations and 2 missing-evidence checks passed");
if (process.argv[3]) {
  compare(JSON.parse(readFileSync(process.argv[3], "utf8")));
  console.log("Supplied trace matches the select fragment (producer not attested)");
} else {
  console.log("C++ IPC: UNKNOWN (no product trace)");
}
