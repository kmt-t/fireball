import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { parseEvidence, resolveEvidence } from "../../spec-integrator/src/evidence_paths.ts";

const matrix = readFileSync("docs/qa/product_verification_matrix.md", "utf8");
const kinds = ["concept", "formal", "test"];
const designs = globSync("docs/components/tier*/*.md").filter(f => !f.endsWith("/FORMAT.md"));
const tier = file => path.basename(path.dirname(file)).replace(/^tier(\d)_(.)/, (_, n, c) => "Tier " + n + " " + c.toUpperCase());
const records = designs.map(file => ({ file, name: path.basename(file, ".md"),
  evidence: parseEvidence(readFileSync(file, "utf8")) }));

function inventory(text) {
  const rows = text.split("\n").filter(line => line.startsWith("| "))
    .map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
  const links = rows.filter(row => row.length === 2 && row[1].startsWith("["))
    .map(([kind, cell]) => {
      const match = cell.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      assert.ok(match, cell);
      assert.equal(match[1].replaceAll("`", ""), path.basename(match[2]), cell);
      return kind + " " + match[2];
    });
  return { links, entries: rows.filter(row => row.length === 6 && /^Tier \d/.test(row[0])) };
}

function checkMatrix(text) {
  const { links, entries } = inventory(text);
  const expected = new Set();
  assert.equal(entries.length, records.length, "component count");
  for (const { file, name, evidence } of records) {
    expected.add(tier(file) + " " + file);
    const matches = entries.filter(row => row[1].match(/`([\w-]+)/)?.[1] === name);
    assert.equal(matches.length, 1, name);
    const [row] = matches;
    assert.equal(row[0], tier(file), name);
    assert.equal(row[5], evidence["contract-only"]?.includes("true") ? "contract_only" : "required", name);
    for (const [index, kind] of kinds.entries()) {
      const cell = row[index + 2];
      const label = name + " " + kind;
      const names = (evidence[kind] ?? []).map(ref => {
        const resolved = resolveEvidence(ref, path.dirname(file), "docs", ".");
        assert.ok(resolved, label + " missing " + ref);
        expected.add((kind === "test" ? "test spec" : kind) + " " + path.relative(".", resolved));
        return path.basename(resolved);
      });
      if (!names.length) assert.match(cell, /^N\/A\s*[（(].+[）)]$/, label);
      else {
        assert.doesNotMatch(cell, /^N\/A/, label);
        assert.deepEqual(Array.from(cell.matchAll(/`([^`]+)`/g), m => m[1]).sort(), names.sort(), label);
      }
    }
  }
  const files = [
    ...designs.map(file => tier(file) + " " + file),
    ...globSync("docs/components/tier*/concepts/*_concept.py").map(f => "concept " + f),
    ...globSync("experiments/model_checking/models/*_model.py").map(f => "formal " + f),
    ...globSync("docs/qa/**/*_test_spec.md").map(f => "test spec " + f),
  ];
  assert.deepEqual([...expected].sort(), files.sort(), "unclaimed or misplaced artifacts");
  assert.deepEqual(links.sort(), [...expected].sort(), "inventory");
}

test("component evidence matches each matrix cell and inventory path", () => checkMatrix(matrix));
test("matrix rejects missing shared evidence and missing inventory rows", () => {
  assert.throws(() => checkMatrix(matrix.replace(/(\| `os_scheduler` .*?)`coos_channel_model.py`/, "$1N/A（test）")), /os_scheduler formal/);
  assert.throws(() => checkMatrix(matrix.replace(/^\| formal .*$/m, "")), /inventory/);
});

test("simulator guide follows the exported RPN opcode, API slots and benchmark headings", async () => {
  const { RPN_LAYOUT } = await import("../../../experiments/tssim/src/tier2_runtime/wasm/rpn_annotations.ts");
  const { RUNTIME_API_SLOTS } = await import("../../../experiments/tssim/src/tier3_plugins/jit/jit_cache.ts");
  const guide = readFileSync("experiments/tssim/README.md", "utf8");
  const range = guide.match(/8bit 符号 `0x00\.\.(0x[0-9a-f]+)`（予約 `(0x[0-9a-f]+)`、終端と継続形 (\d+) 組/i);
  assert.ok(range);
  assert.equal(Number(range[1]) + 1, RPN_LAYOUT.length);
  assert.deepEqual(RPN_LAYOUT.flatMap((d, i) => d.flow === "reserved" ? [i] : []), [Number(range[2])]);
  assert.equal(Number(range[3]), RPN_LAYOUT.filter(d => d.flow === "chain").length);
  assert.equal(Number(guide.match(/(\d+) スロット Runtime API/)?.[1]), RUNTIME_API_SLOTS);
  const bench = readFileSync("experiments/tssim/benchmarks/wasm_insn_bench.ts", "utf8");
  const headers = new Set([...bench.matchAll(/console\.log\("(\| case \|[^"]+)"/g)]
    .flatMap(m => m[1].split("|").map(field => field.trim())));
  const metrics = guide.split("\n").filter(line => /性能ベンチマーク|モジュール外皮/.test(line));
  assert.equal(metrics.length, 2);
  for (const [, field] of metrics.join("\n").matchAll(/`([a-z]+_\w+)`/g)) {
    assert.ok(headers.has(field), "unknown benchmark column: " + field);
  }
});
