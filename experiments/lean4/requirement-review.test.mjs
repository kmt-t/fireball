import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { caseIds, evidenceRows, evidenceTitle, checkQaLinks, oracleRows } from "./requirement-links.mjs";

test("grouped IDs preserve suffixes, bounds and prefix", () => {
  assert.deepEqual(caseIds("TEST-X-01/02/10b TEST-X-01 TEST-Y-10/12..15"),
    ["X-01","X-02","X-10b","Y-10","Y-12","Y-13","Y-14","Y-15"]);
  assert.deepEqual(caseIds("TEST-X-08..10"),["X-08","X-09","X-10"]);
  assert.deepEqual(caseIds("FORMAL-X-01 TEST-Z-99..01 TEST-Z-00..999"),[]);
});

test("viewer opens every row, filters and resets", () => {
  class Element {
    value="";
    children=[];
    add(v){this.children.push(v)}
    append(v){this.add(v)}
    replaceChildren(...kids){this.children=kids}
    get firstElementChild(){return this.children[0]}
  }
  const html=readFileSync(new URL("requirement-view.html",import.meta.url),"utf8");
  const ids={};
  for(const [,id] of html.matchAll(/ id="(\w+)"/g)) ids[id]=new Element();
  const row={source:"requirement.md:1",primary:[],trace:[],selected:[],models:[],anchors:[],qa:[],others:[],flags:[],missing:[]};
  const rows=[{...row,id:"A",method:"テスト"},{...row,id:"B",method:"計測"}];
  ids.source.textContent=JSON.stringify({rows,totals:{requirements:rows.length}});
  const document={getElementById:id=>ids[id],createElement:()=>new Element()};
  runInNewContext(html.split("<script>")[1].split("</script>")[0],{Option:class{},document});
  for(const el of ids.menu.children) el.onclick();
  assert.equal(ids.panel.firstElementChild.textContent,"B");
  ids.method.value="テスト";
  ids.method.onchange();
  assert.equal(ids.menu.children.length,1);
  ids.term.value="missing-query";
  ids.term.oninput();
  assert.equal(ids.menu.children.length,0);
  ids.clear.onclick();
  assert.equal(ids.menu.children.length,2);
});

test("evidence identifies actual test declarations and rejects incomplete links", () => {
  const header="id\ttags\trefs\tobserved\tnext\n";
  const record="X-01\t紐付け\tfoo:12\t確認\t参照";
  assert.equal(evidenceRows(header+record).get("X-01").sources[0],"experiments/tssim/tests/foo.test.ts:12");
  assert.throws(()=>evidenceRows(header+record+"\n"+record));
  assert.throws(()=>evidenceRows(header+record.replace("foo:12","-")));
  assert.throws(()=>evidenceRows(header+record.replace("紐付け","不明")));
  assert.equal(evidenceTitle('  test(`guest ${mode}`, () => {'),"guest ");
  assert.equal(evidenceTitle('assert.ok(done);'),undefined);
});

test("a linked QA row requires all cited observations and matching titles", () => {
  const qa="X | [a.ts](a.ts) の `first` と [b.ts](b.ts) の `second`";
  const sources=["a.ts:1","b.ts:2"];
  const passes=[{source:sources[0],title:"first run"},{source:sources[1],title:"second run"}];
  checkQaLinks(qa,sources,passes);
  assert.throws(()=>checkQaLinks(qa,sources,passes.slice(1)));
  assert.throws(()=>checkQaLinks(qa,sources.slice(1),passes));
  assert.throws(()=>checkQaLinks(qa.replace("second","other"),sources,passes));
  assert.throws(()=>checkQaLinks(qa.replace("(b.ts)","(c.ts)"),sources,passes));
  const item=evidenceRows("header\nX-01\t紐付け済\tfoo:1\t観測\t範囲").get("X-01");
  assert(item.linked);
  assert.deepEqual(item.gaps,[]);
});

test("documented scope retains unresolved checks and never implies a full match", () => {
  const tsv="header\nINT-50\t文書整理済 オラクル テスト\tfoo:9\t部分観測\t境界履歴";
  const item=evidenceRows(tsv).get("INT-50");
  assert(item.documented && !item.linked);
  assert.deepEqual(item.gaps,["オラクル","テスト"]);
  assert.throws(()=>evidenceRows(tsv.replace(" オラクル テスト","")));
  assert.throws(()=>evidenceRows(tsv.replace("foo:9","-")));
});

test("oracle inventory covers only open oracle gaps and resolves each theorem uniquely", () => {
  const gaps=new Map([["X-01",{gaps:["オラクル"]}],["X-02",{gaps:["テスト"]}]]);
  const ts="header\nX-01\t形式仕様と観測\tA.proof\t範囲\t確認\t反例";
  const thm={name:"F.A.proof",type:"P",file:"A.lean",line:9};
  const item=oracleRows(ts,gaps,[thm]).get("X-01");
  assert.equal(item.basis[0].source,"experiments/lean4/A.lean:9");
  assert.throws(()=>oracleRows("header",gaps,[thm]));
  assert.throws(()=>oracleRows(ts.replace("X-01","X-02"),gaps,[thm]));
  assert.throws(()=>oracleRows(ts+ts.slice(6),gaps,[thm]));
  assert.throws(()=>oracleRows(ts,gaps,[]));
  assert.throws(()=>oracleRows(ts,gaps,[thm,thm]));
  assert.throws(()=>oracleRows(ts.replace("A.proof","-"),gaps,[thm]));
});
