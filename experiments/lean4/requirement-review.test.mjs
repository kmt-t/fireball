import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { caseIds, evidenceRows, evidenceTitle, checkQaLinks, oracleRows, guaranteeRows } from "./requirement-links.mjs";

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
  const row={source:"requirement.md:1",primary:[],trace:[],selected:[],models:[],anchors:[],qa:[],guarantees:[],others:[],flags:[],missing:[]};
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

test("guarantees cover each requirement and case pair, including shared and unnumbered cases", () => {
  const qa=[{id:"X-01"}];
  const requirements=new Map([["A",{qa}],["B",{qa}],["C",{qa:[]}]]);
  const text="header\nA\tX-01\t適合維持\t入力\t仕様\t条件\n"+
    "A\tX-01\t接地維持\t出力\t独立\t期待値\nB\tX-01\t適合維持\t出力\t仕様\t条件\n"+
    "C\t-\t計測\t計測\t要求\t実測";
  assert.equal(guaranteeRows(text,requirements).get("A").length,2);
  for(const invalid of [text.replace("B\tX-01","B\t-"), text.replace("A\tX-01","A\tY-01"),
    text.replace("独立","仕様"),text.replace("適合維持","合格"),text.split("\nC")[0]]) {
    assert.throws(()=>guaranteeRows(invalid,requirements));
  }
});

test("shared checks resolve the intersection, not every assertion under a case", () => {
  const qa = [
    {id:"X-01", results:[{source:"deny:1"},{source:"lookup:2"}]},
    {id:"X-02", results:[], comparison:{passes:[{source:"deny:1"},{source:"oversize:3"}]}},
  ];
  const reqs = new Map([["A",{qa}]]);
  const table = "header\nA\tX-01 X-02\t共用\t拒否\t仕様\t同じ拒否\tTS/A/X-01+X-02";
  const sources = () => guaranteeRows(table,reqs).get("A")[0].sharedSources;
  assert.deepEqual(sources(),["deny:1"]);
  qa[1].comparison.passes.shift();
  assert.throws(sources,/missing common/);
  assert.throws(()=>guaranteeRows(table.replace("TS/A","TS/B"),reqs),/invalid shared/);
});

test("a pending check points only to its open QA condition and a model stays formal", () => {
  const qa=[{id:"X-01",matches:[{source:"qa:1"}],results:[{source:"partial:1"}]}];
  const reqs=new Map([["A",{qa,models:["model:1"]}],["B",{qa}]]);
  const text="header\nA\tX-01\t追加候補\t未確認条件\t仕様\t単独\n"+
    "B\tX-01\t共用\t再開\t仕様\t状態\t未確認/A/X-01";
  const sources = t => guaranteeRows(t,reqs).get("B")[0].sharedSources;
  assert.deepEqual(sources(text),["qa:1"]);
  const changed=text.replace("追加候補","適合維持");
  assert.throws(()=>sources(changed),/missing common/);
  assert.deepEqual(sources(changed.replace("未確認/A","形式/A")),["model:1"]);
});

test("QA links distinguish titles in one file and retain all supporting runs", () => {
  const row = "X-01\t文書整理済 紐付け済\tfile:1 file:2 file:3 + old:4\tTS確認\t製品未確認";
  const item = evidenceRows("header\n"+row).get("X-01");
  assert.ok(item.documented && item.linked);
  assert.equal(item.sources.length, 4);
  assert.deepEqual(item.primarySources, item.sources.slice(0, 3));
  const file = "experiments/tssim/tests/file.test.ts";
  const qa = "[file]("+file+") の `bounds` と [file]("+file+") の `retry`";
  const passes = ["bounds read","bounds write","retry"].map((title,i)=>({title,source:item.sources[i]}));
  checkQaLinks(qa, item.primarySources, passes);
  assert.throws(()=>checkQaLinks(qa, item.primarySources, passes.slice(1)));
  assert.throws(()=>checkQaLinks(qa, item.primarySources.slice(0, 2), passes));
  assert.throws(()=>checkQaLinks(qa.replace("retry","bounds"), item.primarySources, passes));
  assert.throws(()=>evidenceRows("header\n"+row.replace("old:4","file:2")));
  assert.throws(()=>evidenceRows("header\n"+row.replace("紐付け済","テスト")));
});
