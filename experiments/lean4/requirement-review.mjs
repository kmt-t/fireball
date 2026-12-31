import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { caseIds, extraTitles, evidenceRows, evidenceTitle, checkQaLinks, oracleRows, guaranteeRows } from "./requirement-links.mjs";

const root=fileURLToPath(new URL("../../",import.meta.url));
const out="outputs/lean-review/";
const read=f=>readFileSync(join(root,f),"utf8");
const lines=f=>read(f).split(/\r?\n/);
const list=(dir,re)=>readdirSync(join(root,dir),{recursive:true}).filter(f=>re.test(f)).sort().map(f=>dir+"/"+f);
const write=(name,s)=>writeFileSync(join(root,out,name),s);
const split=s=>s==="-"?[]:s.split(" ");
const unique=a=>[...new Set(a)];
const requirements=new Map(), cases=new Map(), refs=new Map();
const req="docs/requires/requirement_list.md";
for(const [i,line] of lines(req).entries()){
  const id=line.match(/<!--\s*definition: \{([\w-]+)\}/)?.[1];
  if(!id) continue;
  const [,key,text,priority,method]=line.split("|").map(s=>s.trim());
  assert(key.includes("{"+id+"}")&&!requirements.has(id),id);
  requirements.set(id,{id,text,priority,method:method.split("<!--")[0].trim(),source:req+":"+(i+1)});
  refs.set(id,[]);
}
for(const file of [...list("docs/components",/^[^/]+\/[^/]+\.md$/),"docs/architecture/resource_budget_estimation.md"]){
  let section="";
  for(const [i,line] of lines(file).entries()){
    if(line.startsWith("#")) section=line.replace(/^#+\s*/,"").split("<!--")[0].trim();
    for(const tag of line.matchAll(/<!--\s*traceability:\s*(.*?)-->/g)){
      for(const [,id] of tag[1].matchAll(/\{([\w-]+)\}/g)){
        refs.get(id)?.push({file,section,source:file+":"+(i+1)});
      }
    }
  }
}
// Count only primary case tables. Later short cross-reference tables can
// repeat the same ID in the same or another design's QA document.
for(const file of list("docs/qa",/(_test_spec|integration_test_scenarios)\.md$/)){
  for(const [i,line] of lines(file).entries()){
    const id=line.match(/^\|\s*`?TEST-([\w-]+)`?\s*\|/)?.[1];
    if(!id||line.split("|").length<7) continue;
    if(!cases.has(id))cases.set(id,[]);
    cases.get(id).push({source:file+":"+(i+1),text:line.slice(1,-1).trim()});
  }
}
const {rows:theorems}=JSON.parse(read(out+"observations.json"));
const runs=JSON.parse(read(out+"requirement-runs.json"));
const reviews=new Map();
for(const line of lines("experiments/lean4/requirement-gaps.tsv").slice(1).filter(Boolean)){
  const [category,keys,source,action,...extra]=line.split("\t");
  assert(category&&keys&&source&&action&&!extra.length,line);
  for(const key of split(keys)){
    assert(!reviews.has(key),key);
    reviews.set(key,{category,source:source==="-"?cases.get(key)?.[0].source:source,action});
  }
}
for(const {source} of [...runs,...reviews.values()]){
  const [file,n]=source.split(":");
  assert(lines(file)[Number(n)-1]?.trim(),source);
}
const comparisons=evidenceRows(read("experiments/lean4/requirement-evidence.tsv"));
const oracles=oracleRows(read("experiments/lean4/requirement-oracles.tsv"),comparisons,theorems);
for(const [id,oracle] of oracles) comparisons.get(id).oracle=oracle;
const target=[...reviews].filter(([id,r])=>["要調査","別名の関連試験"].includes(r.category)||id==="VSOC-67");
assert.deepEqual(new Set(comparisons.keys()),new Set(target.map(([id])=>id)));
const checked=new Set();
for(const [id,item] of comparisons){
  item.passes=[];
  for(const source of item.sources){
    const [file,n]=source.split(":");
    const line=lines(file)[n-1];
    if(file.endsWith(".lean")){
      assert(line.includes("guestPageBase 0x10000 = some 1 ∧ guestPageBase 0x11000 = none := by decide"),source);
      continue;
    }
    const hits=runs.filter(r=>r.source===source);
    const title=evidenceTitle(line);
    assert(title && hits.length && hits.every(r=>r.title.startsWith(title)),source);
    item.passes.push(...hits);
    hits.forEach(r=>checked.add(r));
  }
  if(id==="WASM-46"){
    assert.deepEqual(new Set(item.passes.map(r=>r.title.split("shared=")[1])),new Set(["true","false"]));
  }
  if(item.documented){
    const file=cases.get(id)[0].source.split(":")[0];
    const notes=lines(file).map((text,i)=>({text,source:file+":"+(i+1)}))
      .filter(note=>note.text.startsWith("- **TEST-"+id+"**"));
    assert.equal(notes.length,1,id);
    item.note=notes[0].source;
    checkQaLinks(notes[0].text,item.primarySources,item.passes);
  }
  if(item.linked && !item.documented) checkQaLinks(cases.get(id)[0].text,item.primarySources,item.passes);
}
const attached=new Set(), allCases=new Set(), formal=new Set(), docs=new Set();
const reports={
  Fast_Path_GPIO:"docs/qa/tier3_platform/platform_driver_test_spec.md",
  Wasm32Only:"docs/qa/wasm_core_mvp_test_results.md",
  LowOverhead:"experiments/tssim/benchmarks/wasm_insn_bench.ts",
  LowOverheadSwitch:"experiments/tssim/benchmarks/direct_context_switch_bench.ts",
  PhysicalPassthrough:"experiments/tssim/benchmarks/vmmio/translation.ts",
  Resource_Estimation_Model:"docs/architecture/resource_budget_estimation.md",
  ConsolidatedHeap:"experiments/tssim/tests/offset_allocator.test.ts",
  Size_20KSLOC:"docs/architecture/resource_budget_estimation.md",
};
const ledger=new Map();
for(const line of lines("experiments/lean4/requirement-review.tsv").slice(1).filter(Boolean)){
  const [id,spec,lean,model,tests,basis,observation,remaining,...extra]=line.split("\t");
  assert(requirements.has(id)&&!ledger.has(id)&&basis&&observation&&remaining&&!extra.length,line);
  const trace=refs.get(id);
  const primary=split(spec).map(name=>{
    const match=trace.find(r=>r.file.endsWith("/"+name+".md"));
    assert(match,"missing trace: "+id+" "+name);
    return match;
  });
  const selected=split(lean).map(s=>{
    const found=theorems.filter(t=>t.name.endsWith("."+s));
    assert.equal(found.length,1,s);
    const t=found[0];
    formal.add(t.name);
    return {name:t.name,type:t.type,source:"experiments/lean4/"+t.file+":"+t.line};
  });
  const anchors=theorems.filter(t=>t.requirement===id||t.mapped.includes(id)).map(t=>t.name);
  const models=split(model).map(name=>{
    const file="experiments/model_checking/models/"+name+"_model.py";
    const at=lines(file).findIndex(l=>l.startsWith("def properties("));
    assert(at>=0,file);
    return file+":"+(at+1);
  });
  const qa=split(tests).map(key=>{
    const matches=cases.get(key);
    assert(matches?.length===1,"missing QA: "+key);
    allCases.add(key);
    const results=runs.filter(run=>caseIds(run.title).includes(key));
    results.forEach(r=>attached.add(r));
    const comparison=comparisons.get(key);
    const linked=comparison?.linked??false;
    return {id:key,matches,results,comparison,linked,review:results.length||linked?undefined:reviews.get(key)};
  });
  const others=(extraTitles[id]??[]).flatMap(part=>{
    const hits=runs.filter(r=>r.title.includes(part));
    assert(hits.length,part);
    hits.forEach(r=>attached.add(r));
    return hits;
  });
  if(reports[id])read(reports[id]);
  const linked=qa.filter(q=>q.linked).map(q=>q.id);
  const missing=qa.filter(q=>!q.results.length&&!q.linked).map(q=>q.id);
  const flags=[];
  if(!selected.length&&!models.length) flags.push("形式対応未選定");
  if(!anchors.length&&selected.length) flags.push("Lean 対応候補あり");
  if(missing.length) flags.push("試験ID未照合");
  if(qa.some(q=>q.comparison?.documented)) flags.push("文書整理済");
  if(linked.length) flags.push("紐付け済");
  if(!qa.length) flags.push("試験ID選定外");
  if(["計測","デモ","概算レポート"].includes(requirements.get(id).method))flags.push("別種の証跡が必要");
  flags.push(...unique(qa.flatMap(q=>q.comparison?.gaps??[])).map(x=>x+"不足"));
  flags.push(...unique(qa.flatMap(q=>q.comparison?.oracle ? ["判定方法・"+q.comparison.oracle.kind] : [])));
  trace.forEach(r=>docs.add(r.file));
  ledger.set(id,{...requirements.get(id),primary,trace,selected,anchors,models,qa,others,basis,observation,remaining,
    flags,missing,linked,report:reports[id]??"",passed:unique([...qa.flatMap(q=>q.results),...others]).length});
}
assert.deepEqual([...ledger.keys()].sort(),[...requirements.keys()].sort());
assert.equal(new Set([...attached,...checked]).size,runs.length);
const rows=[...requirements.keys()].map(k=>ledger.get(k));
assert.deepEqual(new Set(rows.flatMap(r=>[...r.missing,...r.linked])),new Set(reviews.keys()),"refresh requirement-gaps.tsv");
function csv(file,records,cols=Object.keys(records[0])){
  const quote=s=>'"'+String(s).replaceAll('"','""')+'"';
  write(file,[cols.join(","), ...records.map(r=>cols.map(k=>quote(r[k])).join(","))].join("\r\n")+"\r\n");
}
csv("requirement-oracles.csv",[...oracles].map(([key,o])=>{
  const qa=cases.get(key)[0], e=comparisons.get(key);
  return {test:"TEST-"+key,requirements:rows.filter(r=>r.qa.some(q=>q.id===key)).map(r=>r.id),
    kind:o.kind,qa:qa.source,expectation:qa.text.split("|")[4].trim(),observed:e.observed,
    sources:e.sources,basis:o.basis.map(t=>t.name+" "+t.source),scope:o.scope,need:o.need,counterexample:o.counterexample};
}), ["test","requirements","kind","qa","expectation","observed","sources","basis","scope","need","counterexample"]);
csv("requirement-evidence.csv",[...comparisons].map(([key,e])=>{
  const q=cases.get(key)[0];
  const expected=q.text.split("|")[4].trim();
  const expectation=expected==="同上" && ["WASM-02","WASM-03"].includes(key)
    ? cases.get("WASM-01")[0].text.split("|")[4].trim() : expected;
  return {test:"TEST-"+key,requirements:rows.filter(r=>r.qa.some(q=>q.id===key)).map(r=>r.id),
    original:reviews.get(key).category,qa:q.source,scope:e.note??"",scenario:q.text,expectation,primary:e.linked?"紐付け済":e.gaps[0],gaps:e.gaps,
    oracle:e.oracle?.kind??"",observed:e.observed,sources:e.sources,passes:e.passes.map(r=>r.title).join("\n"),next:e.next};
}));
csv("requirement-gaps.csv",[...reviews].filter(([key])=>!comparisons.get(key)?.linked).map(([key,review])=>({
  test:"TEST-"+key,requirements:rows.filter(r=>r.missing.includes(key)).map(r=>r.id),
  qa:cases.get(key)[0].source,...review,scope:comparisons.get(key)?.note??"",gaps:comparisons.get(key)?.gaps??"",next:comparisons.get(key)?.next??""
})));
csv("requirements.csv",rows.map(r=>({
  id:r.id,priority:r.priority,method:r.method,source:r.source,requirement:r.text,
  spec:r.primary.map(x=>x.source),trace:r.trace.map(x=>x.source),lean:r.selected.map(t=>t.name+" "+t.source),
  previousLinks:r.anchors,models:r.models,basis:r.basis,observation:r.observation,tests:r.qa.map(q=>"TEST-"+q.id),
  linked:r.linked.map(k=>"TEST-"+k),unmatched:r.missing.map(k=>"TEST-"+k),relatedRuns:r.others.map(x=>x.source),passed:r.passed,
  reference:r.report,review:r.remaining,flags:r.flags
})));
csv("requirement-cases.csv",rows.flatMap(r=>[
  ...r.qa.map(q=>({id:r.id,test:"TEST-"+q.id,qa:q.matches.map(m=>m.source),caseText:q.matches.map(m=>m.text),
    match:q.linked?"紐付け済":q.results.length?"ID一致":"ID未照合",evidence:q.comparison?.sources??[],runs:(q.linked?q.comparison.passes:q.results).map(t=>t.source+" "+t.title).join("\n")})),
  ...r.others.map(t=>({id:r.id,test:"",qa:"",caseText:"",match:"題名で個別選定",evidence:"",runs:t.source+" "+t.title}))
]));
const guarantees=guaranteeRows(read("experiments/lean4/requirement-guarantees.tsv"),ledger);
csv("requirement-guarantees.csv",rows.flatMap(r=>{
  r.guarantees=guarantees.get(r.id);
  r.flags.push(...unique(r.guarantees.map(g=>"保証・"+g.kind)));
  return r.guarantees.map(g=>{
    const qa=r.qa.filter(q=>g.tests.includes(q.id));
    const related=qa.flatMap(q=>[...q.results.map(t=>t.source),...(q.comparison?.sources??[])]);
    if(g.kind==="接地維持" && !related.length){
      // Separately executed checks have a location but no pass in the default run.
      for(const q of qa){
        if(q.review?.category==="外部環境" && q.review.source.includes(".test.ts:")) {
          related.push(q.review.source);
        }
      }
    }
    if(!qa.length || (!related.length && r.id==="RSP_Transport_Selectable" && g.tests.includes("HAL-08"))) {
      related.push(...r.others.map(t=>t.source));
    }
    if(g.kind==="接地維持") assert(related.length,"missing oracle reference: "+g.claim);
    if(g.kind==="計測") assert(r.report,"missing measurement reference: "+g.claim);
    return {id:r.id,requirement:r.source,method:r.method,spec:r.primary.map(x=>x.source),
      ...g,qa:qa.flatMap(q=>q.matches.map(x=>x.source)),
      relatedSources:g.sharedSources ?? (g.kind==="計測" ? [r.report] : unique(related)),
      reference:r.report};
  });
}));
const totals={requirements:rows.length,docs:docs.size,lean:formal.size,models:unique(rows.flatMap(r=>r.models)).length,
  cases:allCases.size,oracles:oracles.size,documented:[...comparisons.values()].filter(e=>e.documented).length,linked:unique(rows.flatMap(r=>r.linked)).length,unmatched:unique(rows.flatMap(r=>r.missing)).length,runs:attached.size,comparisons:comparisons.size,checked:checked.size};
const data=JSON.stringify({rows,totals});
write("requirements.json",data+"\n");
write("requirements.html",read("experiments/lean4/requirement-view.html").replace("__DATA__",()=>data.replaceAll("<","\\u003c")));
console.log(totals);
