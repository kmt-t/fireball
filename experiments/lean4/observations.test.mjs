import test from "node:test";
import assert from "node:assert/strict";
import { candidates, uses } from "./observations.mjs";

const path = (input, ...names) => ({ input, steps:names.map(n=>[n,0]) });
const side = (...paths) => ({paths});
const round = side(path(0,"encode","decode"));
const value = {identity:0,paths:[path(0)]};

test("round trip uses binder identity on either side, including some", () => {
  assert.equal(candidates({op:"Eq",left:value,right:round})[0].kind,"復元候補");
  assert.equal(candidates({op:"Eq",left:round,right:{...value,wrapped:true}})[0].compare,"some 入力");
  assert.deepEqual(candidates({op:"Eq",left:round,right:{...value,identity:1}}),[]);
  assert.deepEqual(candidates({op:"Eq",left:value,right:side(path(0,"f"))}),[]);
  assert.deepEqual(candidates({op:"Iff",left:value,right:round}),[]);
});

test("parallel paths need different steps from one binder", () => {
  const left = side(path(0,"f"));
  const check = right => candidates({op:"Eq",left,right});
  assert.deepEqual(check(left),[]);
  assert.deepEqual(check(side(path(1,"g"))),[]);
  assert.equal(check(side(path(0,"g")))[0].kind,"並行候補");
  assert.equal(check(side({input:0,steps:[["f",1]]})).length,1);
});

test("consumer witnesses use shortest paths, exclude own anchors and stop at cycles", () => {
  const rows = [
    {name:"a",users:["b","c"],anchors:["own"]},
    {name:"b",users:["c","a"],anchors:["other"]},
    {name:"c",users:[],anchors:["own","goal"]},
  ];
  assert.deepEqual(uses(rows[0],new Map(rows.map(r=>[r.name,r]))),[
    {key:"other",path:["a","b"]},{key:"goal",path:["a","c"]}]);
});

import { reviewGrounding } from "./observations.mjs";

test("grounding review covers exactly the unresolved names without promoting proposals", () => {
  const row = {name:"a",status:"接地点未特定",anchors:[]};
  const check = s => reviewGrounding([row,{name:"b",status:"要求タグ"}],new Set(["R"]),"header\n"+s);
  const item = "a\t上位要求\tR\t観測";
  assert.equal(check(item)[0].requirementCandidate,"R");
  assert.deepEqual(row.anchors,[]);
  assert.equal(row.status,"接地点未特定");
  assert.throws(()=>check(""),/unreviewed/);
  assert.throws(()=>check(item+"\n"+item),/duplicate/);
  assert.throws(()=>check(item.replace("a","b")),/out of scope/);
  assert.throws(()=>check(item.replace("R","X")));
  assert.throws(()=>check(item.replace("上位要求","接続定理候補")));
});
