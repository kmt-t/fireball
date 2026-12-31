// Read JSON lines from Inventory.lean. The source scan checks declaration
// coverage only. Types, axiom closure and term references come from Lean.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const cwd = fileURLToPath(new URL(".", import.meta.url));
const read = file => readFileSync(join(cwd, file), "utf8");
const out = join(cwd, "../../outputs/lean-review");
const roles = ["要求", "合成", "契約", "不変条件", "資源境界", "補助", "具体例"];
const allowed = new Set(["propext", "Quot.sound", "Classical.choice"]);

const scopes = ["局所", "共通", "境界", "層内合成", "層間合成", "全体"];
const dependencies = ["境界契約", "不透明", "操作モデル", "内部構造"];

function tier(name) {
  const prefix = name.replace(/^_private\..*?\.\d+\./, "").split(".")[1];
  return { Tier1: 1, Loader: 2, Tier2: 2, Tier3: 3 }[prefix];
}

function crossingNotes() {
  const notes = new Map();
  for (const line of read("crossings.tsv").trimEnd().split(/\r?\n/).slice(1)) {
    const [ns, list, dependency, evidence, ...extra] = line.split("\t");
    assert(list && dependencies.includes(dependency) && evidence && !extra.length, line);
    for (const leaf of list.split(" ")) {
      const name = "Fireball." + ns + "." + leaf;
      assert(!notes.has(name), "duplicate crossing " + name);
      notes.set(name, { dependency, evidence });
    }
  }
  const categories = ["張り合わせ成立", "接続条件不足", "内部構造依存", "重複・系", "独立保証"];
  for (const line of read("integration-review.tsv").trimEnd().split(/\r?\n/).slice(1)) {
    const [key, assessment, reason, ...extra] = line.split("\t");
    const note = notes.get("Fireball." + key);
    assert(note && !note.assessment && categories.includes(assessment) && reason?.trim() && !extra.length,
      "invalid integration review " + line);
    Object.assign(note, { assessment, reason });
  }
  for (const [name, note] of notes) assert(note.assessment, "missing integration review " + name);
  return notes;
}

function classifications() {
  const map = new Map();
  const requirements = read("../../docs/requires/requirement_list.md");
  for (const line of read("roles.tsv").trimEnd().split(/\r?\n/).slice(1)) {
    const [ns, tag, scope, list, ...extra] = line.split("\t");
    const [role, requirement = "", ...rest] = tag.split("/");
    assert(roles.includes(role) && scopes.includes(scope) && !extra.length && !rest.length && list, line);
    assert.equal(role === "要求", Boolean(requirement), line);
    if (requirement) assert(requirements.includes("definition: {" + requirement + "}"), line);
    for (const leaf of list.split(" ")) {
      const name = "Fireball." + ns + "." + leaf;
      assert(!map.has(name), "duplicate classification " + name);
      map.set(name, { role, requirement, scope });
    }
  }
  return map;
}

function sources() {
  const declarations = new Map(), examples = [], modules = new Set();
  for (const file of ["Fireball.lean", ...readdirSync(join(cwd, "Fireball"), { recursive: true })
    .filter(f => f.endsWith(".lean")).map(f => "Fireball/" + f).sort()]) {
    modules.add(file.slice(0, -5).replaceAll("/", "."));
    for (const [i, text] of read(file).split("\n").entries()) {
      const match = text.match(/^\s*(?:@\[.*?\]\s*)*(?:(?:private|protected|noncomputable)\s+)*(theorem|lemma|example)\b\s*([^\s:(]*)/u);
      if (!match) continue;
      if (match[1] === "example") examples.push({ file, line: i + 1 });
      else declarations.set(file + ":" + (i + 1), match[2]);
    }
  }
  return { declarations, examples, modules };
}

// A unique name in inline code is a review lead. It is not evidence of coverage.
function mentions(rows) {
  const suffix = new Map();
  for (const row of rows) {
    row.mentions = [];
    const parts = row.name.split(".");
    while (parts.length) {
      const key = parts.join(".");
      suffix.set(key, suffix.has(key) ? null : row);
      parts.shift();
    }
  }
  for (const root of ["architecture", "requires", "components", "specs", "qa"]) {
    const dir = "docs/" + root;
    const files = readdirSync(join(cwd, "../..", dir), { recursive: true }).sort();
    for (const path of files.filter(f => f.endsWith(".md"))) {
      const file = dir + "/" + path;
      for (const [i, line] of read("../../" + file).split("\n").entries()) {
        for (const [, token] of line.matchAll(/`([a-zA-Z_][a-zA-Z0-9_'.]*)`/g)) {
          const row = suffix.get(token);
          if (row) row.mentions.push(file + ":" + (i + 1));
        }
      }
    }
  }
  for (const row of rows) row.mentions = [...new Set(row.mentions)];
}

function assemble(records) {
  const { declarations, examples, modules } = sources();
  const notes = crossingNotes(), tags = classifications(), aux = new Map(), named = new Map(), excluded = [];
  for (const row of records) {
    if (row.aux) { aux.set(row.aux, row.proof); continue; }
    if (!row.id) { modules.delete(row.module); continue; }
    const file = row.module.replaceAll(".", "/") + ".lean";
    const key = file + ":" + row.line;
    if (row.projection) {
      assert(!tags.has(row.name), "unrecognized declaration " + key);
      excluded.push({ name: row.name, file, line: row.line });
      continue;
    }
    assert(declarations.has(key), "unrecognized theorem " + key + " " + row.name);
    const leaf = declarations.get(key);
    assert(leaf && row.name.endsWith("." + leaf), key + " " + row.name);
    assert(tags.has(row.name), "missing classification " + row.name);
    for (const a of row.axioms) assert(allowed.has(a), row.name + " uses " + a);
    const from = tier(row.module);
    const targets = [...new Set(row.signature.map(tier).filter(t => from && t && t !== from))].sort();
    const crossing = targets.map(t => "T" + from + "→T" + t).join(" ");
    assert.equal(notes.has(row.name), Boolean(crossing), "check crossing " + row.name);
    if (crossing) assert.equal(tags.get(row.name).scope, "層間合成", row.name);
    Object.assign(row, { crossing, dependency: "", evidence: "", assessment: "", reason: "" }, notes.get(row.name));
    notes.delete(row.name);
    named.set(row.id, { ...row, file, private: row.id !== row.name, ...tags.get(row.name), users: [] });
    tags.delete(row.name);
    declarations.delete(key);
  }
  assert(named.size);
  for (const missing of [modules, declarations, tags, notes]) assert.deepEqual([...missing.keys()], []);
  for (const row of named.values()) {
    const seen = new Set(), deps = new Set();
    function visit(id) {
      if (seen.has(id)) return;
      seen.add(id);
      if (named.has(id)) deps.add(id);
      else for (const ref of aux.get(id) ?? []) visit(ref);
    }
    [...row.signature, ...row.proof].forEach(visit);
    row.depends = [...deps].map(id => named.get(id).name).sort();
    for (const id of deps) named.get(id).users.push(row.name);
  }
  const rows = [...named.values()].sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const row of rows) row.users.sort();
  mentions(rows);
  return { rows, examples, excluded: excluded.sort((a,b) => a.name.localeCompare(b.name, "en")) };
}

const records = readFileSync(0, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
const { rows, examples, excluded } = assemble(records);
mkdirSync(out, { recursive: true });
const save = (file, text) => writeFileSync(join(out, file), text);
save("inventory.json", JSON.stringify({ rows, examples, excluded }, null, 2) + "\n");
const columns = ["role", "scope", "crossing", "dependency", "evidence", "requirement", "name", "private", "file", "line", "type", "depends", "users", "mentions", "axioms", "assessment", "reason"];
const field = x => '"' + (Array.isArray(x) ? x.join(" ") : String(x)).replaceAll('"', '""') + '"';
save("inventory.csv", [columns.join(","), ...rows.map(row => columns.map(k => field(row[k])).join(","))].join("\r\n") + "\r\n");
console.table(roles.map(role => {
  const group = rows.filter(row => row.role === role);
  return { role, count: group.length, private: group.filter(r => r.private).length,
    noNamedUsers: group.filter(r => !r.users.length).length };
}));
console.log({ named: rows.length, examples: examples.length, excluded: excluded.length,
  edges: rows.reduce((n, r) => n + r.depends.length, 0),
  noUsersOrMentions: rows.filter(r => !r.users.length && !r.mentions.length).length });
const view = rows.map(({ signature, proof, ...summary }) => summary);
save("index.html", read("inventory.html").replace("__INVENTORY__",
  () => JSON.stringify(view).replaceAll("<", "\\u003c")));
