import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const moduleName = "Fireball.Foundation.Gluing";
const declarationPrefix = "Fireball.Gluing";
const harness = declarationPrefix + ".HarnessExample";
const extract = (...names: string[]) => run("lake", [
  "env", "lean", "--run", import.meta.dirname + "/ExtractDeclarations.lean", moduleName, ...names,
], { cwd: "experiments/lean4" });

function isRow(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  assert(Array.isArray(value) && value.every(item => typeof item === "string"));
  return value;
}

test("型・証明項の直接参照と推移的な公理依存を区別する", async () => {
  const theorem = harness + ".shared_generation";
  const fragments = harness + ".fragments";
  const { stdout } = await extract(theorem, fragments, declarationPrefix + ".split_glue", "Nat");
  const rows: unknown = JSON.parse(stdout);
  assert(Array.isArray(rows) && rows.every(isRow));
  const [shared, parts, split, nat] = rows;
  assert(shared && parts && split && nat);
  assert.equal(shared.module, moduleName);
  assert.equal(shared.name, theorem);
  assert.equal(shared.kind, "theorem");
  assert(strings(shared.typeRefs).includes(fragments));
  assert(strings(shared.bodyRefs).includes("Iff.intro"));
  assert(!strings(shared.typeRefs).includes("Iff.intro"));
  assert.deepEqual(shared.axioms, []);
  assert.equal(parts.kind, "definition");
  assert(strings(parts.typeRefs).includes(declarationPrefix + ".Parts"));
  assert(strings(parts.bodyRefs).includes(harness + ".Key.generation"));
  assert(strings(split.axioms).includes("Quot.sound"));
  assert(!strings(split.bodyRefs).includes("Quot.sound"));
  assert.equal(nat.bodyRefs, null);
  assert.deepEqual(nat.typeRefs, []);
});

test("未解決の宣言を空の依存集合として返さない", async () => {
  await assert.rejects(extract(declarationPrefix + ".split_glue", declarationPrefix + ".MissingDeclaration"),
    /unknown declaration: Fireball\.Gluing\.MissingDeclaration/);
});
