// Join elaborated conclusions with the review inventory. No edge in the proof
// dependency graph is interpreted as a conversion or an inverse.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(here, "../../outputs/lean-review");
const read = file => readFileSync(join(here, file), "utf8");
const unique = xs => [...new Set(xs)];
const short = name => name.replace(/^Fireball\./, "");
const ends = c => [c.left, c.right].filter(Boolean);
const pipeline = p => p.steps.map(([name, i]) => short(name) + "[" + i + "]").join(" → ");

// Only compare paths inside one equality with the same binder index. An
// identity endpoint is recognized by Lean on Expr, never by printed spelling.
export function candidates(c) {
  if (c.op !== "Eq") return [];
  const results = [];
  for (const [value, input] of [[c.left, c.right], [c.right, c.left]]) {
    if (input.identity == null) continue;
    for (const p of value.paths) {
      if (p.input !== input.identity || p.steps.length < 2) continue;
      results.push({ kind: "復元候補", input: p.input, via: pipeline(p),
        compare: input.wrapped ? "some 入力" : "入力" });
    }
    return results;
  }
  const common = unique(c.left.paths.map(p => p.input));
  for (const input of common) {
    const routes = ends(c).map(side => unique(side.paths
      .filter(p => p.input === input && p.steps.length).map(pipeline)).sort().join(" / "));
    if (routes.every(Boolean) && routes[0] !== routes[1])
      results.push({ kind: "並行候補", input, via: routes[0], compare: routes[1] });
  }
  return results;
}

// Keep a shortest witness for each reachable anchor, including ties to
// different requirements. Traversal runs from a lemma to its consumers.
export function uses(row, byName) {
  const queue = [[row.name]], seen = new Set([row.name]), found = new Map();
  for (const path of queue) {
    const r = byName.get(path.at(-1));
    if (path.length > 1) for (const key of r.anchors) {
      if (!row.anchors.includes(key) && !found.has(key)) found.set(key, { key, path });
    }
    for (const name of r.users) if (!seen.has(name)) {
      seen.add(name);
      queue.push([...path, name]);
    }
  }
  return [...found.values()];
}

function requirements() {
  const file = "docs/requires/requirement_list.md";
  const index = new Map();
  for (const [i, line] of read("../../"+file).split("\n").entries()) {
    for (const m of line.matchAll(/<!--\s*definition:\s*\{([^}]+)\}/g))
      index.set(m[1], file + ":" + (i+1));
  }
  return index;
}

const docs = new Map();
function nearby(mention, req) {
  const [file, at] = mention.split(":");
  if (!docs.has(file)) docs.set(file, read("../../"+file).split("\n"));
  const lines = docs.get(file), hits = [];
  for (let i = Number(at)-1; i >= 0; i--) {
    const line = lines[i];
    if (i === Number(at)-1 || line.includes("<!-- traceability:")) {
      for (const [, id] of line.matchAll(/\{([\w-]+)\}/g)) if (req.has(id))
        hits.push({ id, mention, trace: file + ":" + (i+1) });
    }
    if (/^#+ /.test(line)) break;
  }
  return hits;
}

function domains(req) {
  const map = new Map();
  for (const line of read("observation-domains.tsv").trimEnd().split(/\r?\n/).slice(1)) {
    const [modules, ids, input, observation, condition, ...extra] = line.split("\t");
    assert(input && observation && condition && !extra.length, line);
    const candidates = ids === "-" ? [] : ids.split(" ");
    for (const id of candidates) assert(req.has(id), id);
    for (const name of modules.split(" ")) {
      assert(!map.has(name), name);
      map.set(name, { input, observation, condition, candidates });
    }
  }
  return map;
}

function curated(byName, req) {
  return read("observation-routes.tsv").trimEnd().split(/\r?\n/).slice(1).map((line,i) => {
    const [kind, observation, via, compare, condition, ids, evidence, names, ...extra] = line.split("\t");
    assert(["閉路","並行","非復元","要接続","照合"].includes(kind) && observation && via && compare && condition && !extra.length, line);
    const requirements = ids === "-" ? [] : ids.split(" ");
    for (const id of requirements) assert(req.has(id), id);
    let oracle = "";
    if (evidence !== "-") {
      const k = evidence.indexOf(":");
      const file = "experiments/tssim/tests/"+evidence.slice(0,k)+".test.ts";
      const lines = read("../../"+file).split("\n");
      const hits = lines.flatMap((l,n) => l.includes(evidence.slice(k+1)) ? [n+1] : []);
      assert.equal(hits.length, 1, evidence);
      oracle = file + ":" + hits[0];
    }
    const theorems = names.split(" ").map(n => "Fireball."+n);
    for (const name of theorems) {
      assert(byName.has(name), name);
      byName.get(name).routes.push(i);
    }
    return {kind, observation, via, compare, condition, requirements, oracle, theorems};
  });
}

function csv(file, columns, records) {
  const field = v => '"' + String(v).replaceAll('"','""') + '"';
  const body = records.map(r => columns.map(k => field(r[k])).join(","));
  writeFileSync(join(out,file),[columns.join(","), ...body, ""].join("\r\n"));
}

// Keep proposed links separate from the evidence used to derive status.
export function reviewGrounding(records, req, tsv) {
  const missing = new Map(records.filter(r=>r.status==="接地点未特定").map(r=>[r.name,r]));
  const reviews = [];
  for (const line of tsv.trimEnd().split(/\r?\n/).slice(1)) {
    const [name,category,id,focus,...extra] = line.split("\t");
    const row = missing.get(name);
    assert(row, "duplicate or out of scope: "+name);
    assert(["基礎補題","上位要求","独立オラクル","接続定理候補"].includes(category) && focus && !extra.length,line);
    assert(category==="基礎補題" ? id==="-" : req.has(id),line);
    if (category==="接続定理候補") assert(["再貸与","終了","中断","返信","集計"].includes(focus),line);
    row.review = {category,requirementCandidate:id,focus};
    reviews.push({name,file:row.file,line:row.line,...row.review});
    missing.delete(name);
  }
  assert.equal(missing.size,0,"unreviewed: "+[...missing.keys()].join(", "));
  return reviews;
}

function main() {
  const {rows} = JSON.parse(readFileSync(join(out,"inventory.json"),"utf8"));
  const raw = readFileSync(0,"utf8").trim().split(/\r?\n/).map(l => JSON.parse(l));
  const terms = new Map(raw.map(t => [t.id,t]));
  assert.equal(terms.size,raw.length,"duplicate theorem id");
  assert.equal(terms.size,rows.length,"inventory coverage");
  const req = requirements(), context = domains(req);
  const records = rows.map(({id,name,file,line,requirement,mentions,users,type,assessment,axioms}) => {
    const t = terms.get(id);
    assert(t?.claims.length && t.type === type, "stale inventory: "+name);
    if (requirement) assert(req.has(requirement),requirement);
    const domain = context.get(file.slice(9,-5).replaceAll("/","."));
    assert(domain, file);
    return {name,file,line,type,domain,requirement,mentions,users,assessment,axioms,routes:[],
      nearby: mentions.flatMap(m => nearby(m,req)), fields:t.fields, claims:t.claims};
  });
  assert.equal(context.size,new Set(records.map(r=>r.file)).size,"obsolete module");
  const byName = new Map(records.map(r => [r.name,r]));
  assert.equal(byName.size,records.length);
  const routes = curated(byName,req);
  const fields = new Map(), calls = new Map(), comparisons = [], claims = [];
  function collect(table,key,name) {
    if (!table.has(key)) table.set(key,[]);
    table.get(key).push(name);
  }
  for (const r of records) {
    const links = r.routes.map(i => routes[i]);
    r.mapped = unique(links.flatMap(l=>l.requirements));
    r.oracles = unique(links.map(l=>l.oracle).filter(Boolean));
    r.anchors = unique([r.requirement,...r.mapped,...r.oracles].filter(Boolean));
    r.calls = unique(r.claims.flatMap(c => ends(c).flatMap(e => e.paths.flatMap(p =>
      p.steps.map(([n])=>n).filter(n=>e.operations.includes(n) && !n.includes("._private.") && !r.fields.includes(n)))))).sort();
    for (const key of r.fields) collect(fields,key,r.name);
    for (const key of r.calls) collect(calls,key,r.name);
    r.candidates = [];
    for (const [i,c] of r.claims.entries()) {
      const parts = {name:r.name,clause:i+1,op:c.op,inputs:JSON.stringify(c.inputs),
        guards:c.guards.join(" ∧ "),left:c.left.text,right:c.right?.text ?? ""};
      claims.push({...parts,paths:JSON.stringify(ends(c).map(e => e.paths))});
      for (const item of candidates(c)) {
        r.candidates.push({...item,clause:i+1});
        comparisons.push({...parts,...item,variable:c.inputs[item.input].join(" : ")});
      }
    }
  }
  const shared = [];
  for (const [kind,map] of [["射影",fields],["操作",calls]]) for (const [key,ts] of map)
    if (ts.length > 1) shared.push({kind,key,theorems:ts});
  for (const r of records) {
    r.viaUsers = uses(r,byName);
    r.status = r.requirement ? "要求タグ" : r.anchors.length ? "照合先あり" :
      r.viaUsers.length ? "利用先経由のみ" : r.nearby.length ? "文書候補のみ" : "接地点未特定";
  }
  const reviews = reviewGrounding(records,req,read("grounding-review.tsv"));
  csv("grounding-review.csv",["name","file","line","category","requirementCandidate","focus"],reviews);
  const data = {requirements:Object.fromEntries(req),rows:records,routes,shared};
  const json = JSON.stringify(data);
  writeFileSync(join(out,"observations.json"),json+"\n");
  writeFileSync(join(out,"observations.html"),read("observations.html").replace("__DATA__",()=>json.replaceAll("<","\\u003c")));
  csv("observations.csv",["name","file","line","status","requirement","mapped","oracles","viaUsers","nearby","domainCandidates","domainInput","domainObservation","domainCondition","fields","calls","clauses","candidates","routes"],records.map(r=>({
    ...r, domainCandidates:r.domain.candidates, domainInput:r.domain.input,
    domainObservation:r.domain.observation, domainCondition:r.domain.condition, viaUsers:r.viaUsers.map(x=>[...x.path,x.key].join(" → ")).join("\n"),
    nearby:r.nearby.map(x=>x.id+" "+x.trace+" via "+x.mention).join("\n"),
    clauses:r.claims.length,candidates:r.candidates.length,routes:r.routes.map(i=>routes[i].observation)})));
  const grounding = [...req].map(([id,source]) => {
    const names = predicate => records.filter(predicate).map(r=>r.name);
    return {id,source,tagged:names(r=>r.requirement===id),mapped:names(r=>r.mapped.includes(id)),
      consumers:names(r=>r.viaUsers.some(x=>x.key===id)),
      documents:names(r=>r.nearby.some(x=>x.id===id)),
      modules:unique(records.filter(r=>r.domain.candidates.includes(id)).map(r=>r.file))};
  });
  csv("grounding.csv",Object.keys(grounding[0]),grounding);
  const columns = ["name","clause","op","inputs","guards","left","right"];
  csv("claims.csv",[...columns,"paths"],claims);
  csv("paths.csv",[...columns,"kind","variable","via","compare"],comparisons);
  csv("shared.csv",["kind","key","theorems"],shared);
  csv("routes.csv",Object.keys(routes[0]),routes);
  const count = (items,fn) => Object.fromEntries(Object.entries(Object.groupBy(items,fn)).map(([k,a])=>[k,a.length]));
  console.log({theorems:records.length,claims:claims.length,status:count(records,r=>r.status),review:count(reviews,r=>r.category),
    candidates:count(comparisons,c=>c.kind),shared:count(shared,s=>s.kind),routes:count(routes,r=>r.kind)});
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
