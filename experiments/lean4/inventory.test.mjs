import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tags = "namespace\trole\tscope\ttheorems\nTier3\t補助\t局所\ta\nTier3\t要求/Demo\t境界\tb\n";
const first = { module: "Fireball.Tier3", line: 1, id: "_private.a", name: "Fireball.Tier3.a",
  type: "True", signature: [], proof: [], axioms: [] };
const data = [{ module: "Fireball" }, { module: first.module }, first,
  { aux: "auto", proof: [first.id] },
  { ...first, id: "Fireball.Tier3.b", name: "Fireball.Tier3.b", line: 2, proof: ["auto"] },
  { ...first, id: "Fireball.Tier3.inv", name: "Fireball.Tier3.inv", line: 4, projection: true }];

function run(t, records, roles = tags, notes = "", review = "") {
  const root = mkdtempSync(join(tmpdir(), "fireball-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "experiments/lean4");
  mkdirSync(join(cwd, "Fireball"), { recursive: true });
  for (const dir of ["architecture", "requires", "components", "specs", "qa"]) {
    mkdirSync(join(root, "docs", dir), { recursive: true });
  }
  writeFileSync(join(root, "docs/requires/requirement_list.md"), "<!-- definition: {Demo} -->");
  writeFileSync(join(root, "docs/qa/demo.md"), "`Tier3.b`");
  for (const file of ["inventory.mjs", "inventory.html"]) {
    copyFileSync(new URL(file, import.meta.url), join(cwd, file));
  }
  writeFileSync(join(cwd, "crossings.tsv"), "namespace\ttheorems\tdependency\tevidence\n" + notes);
  writeFileSync(join(cwd, "integration-review.tsv"), "theorem\tassessment\treason\n" + review);
  writeFileSync(join(cwd, "roles.tsv"), roles);
  writeFileSync(join(cwd, "Fireball.lean"), "import Fireball.Tier3");
  writeFileSync(join(cwd, "Fireball/Tier3.lean"),
    "private theorem a : True := trivial\n@[simp] theorem b : True := a\nexample : True := b\n");
  writeFileSync(join(cwd, "input"), records.map(r => JSON.stringify(r)).join("\n"));
  const fd = openSync(join(cwd, "input"), "r");
  const result = spawnSync(process.execPath, ["inventory.mjs"], {
    cwd, stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 5000,
  });
  closeSync(fd);
  assert.ifError(result.error);
  return { ...result, output: join(root, "outputs/lean-review/inventory.json") };
}

test("inventory follows generated proofs, separates projections and counts examples", t => {
  const result = run(t, data);
  assert.equal(result.status, 0, result.stderr);
  const { rows, excluded, examples } = JSON.parse(readFileSync(result.output, "utf8"));
  assert.deepEqual(rows.map(r => r.name), [first.name, "Fireball.Tier3.b"]);
  assert.equal(rows[0].private, true);
  assert.deepEqual(rows[0].users, [rows[1].name]);
  assert.deepEqual(rows[1].depends, [first.name]);
  assert.deepEqual(rows[1].mentions, ["docs/qa/demo.md:1"]);
  assert.equal(excluded.length, 1);
  assert.equal(examples[0].line, 3);
});

test("inventory rejects broken coverage, assignments and proof trust", t => {
  const reject = (records, labels, pattern) => {
    const result = run(t, records, labels);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
  };
  reject(data, tags.replace("局所", "不明"), /不明/);
  reject(data.slice(1), tags, /Fireball/);
  reject(data.filter(r => r !== first), tags, /Tier3.lean:1/);
  reject(data, tags.replace("補助\t局所\ta", "補助\t局所\tc"), /missing classification/);
  reject(data, tags + "Tier3\t契約\t局所\tb\n", /duplicate classification/);
  reject(data, tags.replace("要求\/Demo", "要求\/Unknown"), /Unknown/);
  reject(data.map(r => r === first ? { ...r, axioms: ["sorryAx"] } : r), tags, /uses sorryAx/);
});

test("crossings track statement references separately from proofs", t => {
  const records = structuredClone(data);
  const labels = tags.replace("境界", "層間合成");
  const notes = "Tier3\tb\t内部構造\tFIFO の欄を参照\n";
  records[2].proof = ["Fireball.Tier1.x"];
  records[4].signature = ["Fireball.Tier1.y"];
  const review = "Tier3.b\t内部構造依存\t台帳の保存\n";
  const result = run(t, records, labels, notes, review);
  assert.equal(result.status, 0, result.stderr);
  const { rows } = JSON.parse(readFileSync(result.output, "utf8"));
  assert.deepEqual(rows.map(r => r.crossing), ["", "T3→T1"]);
  assert.equal(rows[1].dependency, "内部構造");
  assert.equal(rows[1].assessment, "内部構造依存");
  assert.equal(rows[1].reason, "台帳の保存");
  assert.match(run(t, records, labels, notes).stderr, /missing integration review/);
  for (const bad of [review + review, review.replace("Tier3.b", "Tier3.a"), review.replace("内部構造依存", "未知")]) {
    assert.match(run(t, records, labels, notes, bad).stderr, /invalid integration review/);
  }
  assert.match(run(t, records, labels).stderr, /check crossing/);
  records[4].signature = [];
  assert.match(run(t, records, labels, notes, review).stderr, /check crossing/);
});
