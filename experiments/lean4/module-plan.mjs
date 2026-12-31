// Project elaborated dependencies onto the proposed modules, without moving Lean code.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(here, "../../outputs/lean-review");
const read = file => readFileSync(file, "utf8");
const save = (file, text) => writeFileSync(join(out, file), text);
const { rows } = JSON.parse(read(join(out, "inventory.json")));
const graph = JSON.parse(read(process.argv[2] ?? join(out, "deps.json")));
const rules = new Map();
for (const line of read(join(here, "module-plan.tsv")).trimEnd().split(/\r?\n/).slice(1)) {
  const [source, target, keys, ...extra] = line.split("\t");
  assert(source && target && keys && !extra.length, line);
  for (const key of keys.split(" ")) {
    const id = source + ":" + key;
    assert(key && !rules.has(id), id);
    rules.set(id, target);
  }
}

const unused = new Set(rules.keys());
function destination(node) {
  const source = node.module.slice("Fireball.".length);
  // Derived instances and their generated helpers travel with their type.
  const parts = node.name.replace(/^_private\..*?\.\d+\./, "")
    .replace(node.module + ".", "").replace(/^inst(?:Repr|DecidableEq)/, "").split(".");
  while (true) {
    const key = source + ":" + (parts.join(".") || "*");
    if (rules.has(key)) {
      unused.delete(key);
      return rules.get(key);
    }
    assert(parts.length, "unassigned: " + node.name);
    parts.pop();
  }
}
const nodes = new Map(graph.nodes.map(n => [n.name, { ...n, target: destination(n) }]));
assert.equal(nodes.size, graph.nodes.length);
assert.deepEqual([...unused], []);
const targets = [...new Set([...nodes.values()].map(n => n.target))].sort();
const deps = new Map(targets.map(t => [t, new Set()]));
const refs = [];
const edges = new Set(graph.edges.map(e => e.src + " " + e.tgt));
const ids = new Map(rows.map(r => [r.name, r.id]));
const tier = m => ({ Foundation: 0, Wasm: 0, Tier1: 1, Tier2: 2, Tier3: 3, Budget: 4 })[m.split(".")[0]];
for (const { src, tgt, kind } of graph.edges) {
  // result-graph draws provider → consumer. The import table uses the reverse.
  const provider = nodes.get(src), consumer = nodes.get(tgt);
  const a = consumer.target, b = provider.target;
  if (a === b) continue;
  if (a.startsWith("Tier1.Core.")) assert(!b.startsWith("Tier1.Interface."), a + " → " + b);
  if (a.startsWith("Foundation.")) assert(b.startsWith("Foundation."), a + " → " + b);
  assert(tier(a) >= tier(b), a + " → " + b);
  assert(!b.includes(".Integration.") || a.includes(".Integration."), a + " → " + b);
  assert(!provider.isPrivate || src.endsWith(".splitter"), src + " used by " + tgt);
  deps.get(a).add(b);
  refs.push([a, b, kind, tgt, src, provider.isPrivate ? "生成補助" : ""]);
}
const moves = rows.map(r => {
  const node = nodes.get(r.id);
  assert(node?.kind === "thm" && node.module === r.module, r.name);
  for (const dep of r.depends) assert(edges.has(ids.get(dep) + " " + r.id), dep + " used by " + r.name);
  if (r.crossing) assert(node.target.includes(".Integration."), r.name);
  return [node.target, r.name, r.file, r.line, r.scope, r.crossing, r.dependency];
});
assert.equal(new Set(moves.map(m => m[1])).size, rows.length);

// A module's stage is one greater than its latest prerequisite.
const stages = new Map();
function stage(m, path = []) {
  if (stages.has(m)) return stages.get(m);
  assert(!path.includes(m), [...path, m].join(" → "));
  const value = 1 + Math.max(0, ...[...deps.get(m)].map(d => stage(d, [...path, m])));
  stages.set(m, value);
  return value;
}
for (const m of targets) stage(m);
targets.sort((a, b) => stage(a) - stage(b));
const modules = targets.map(m => [m, stage(m), moves.filter(r => r[0] === m).length,
  [...deps.get(m)].sort(), targets.filter(t => deps.get(t).has(m))]);
function csv(file, header, data) {
  const quote = x => '"' + (Array.isArray(x) ? x.join(" ") : String(x)).replaceAll('"', '""') + '"';
  save(file, [header, ...data.map(r => r.map(quote).join(","))].join("\r\n") + "\r\n");
}
csv("declarations.csv", "target,source,kind,declaration", [...nodes.values()].map(n =>
  [n.target, n.module, n.kind, n.name]));
csv("moves.csv", "target,theorem,file,line,scope,crossing,dependency", moves);
csv("modules.csv", "target,stage,theorems,depends,users", modules);
csv("references.csv", "consumer,provider,kind,usedBy,uses,note", refs);
const data = JSON.stringify({ modules, moves, refs }).replaceAll("<", "\\u003c");
save("modules.html", read(join(here, "module-plan.html")).replace("__PLAN__", () => data));
console.log({ theorems: moves.length, declarations: nodes.size, modules: modules.length,
  dependencies: modules.reduce((n, m) => n + m[3].length, 0), references: refs.length,
  stages: Math.max(...stages.values()), crossings: moves.filter(m => m[5]).length });
