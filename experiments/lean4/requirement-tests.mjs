import { readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { caseIds, extraTitles, evidenceRows, evidenceTitle } from "./requirement-links.mjs";
const cwd=fileURLToPath(new URL(".",import.meta.url));
const dir=resolve(cwd,"../tssim/tests");
const out=resolve(cwd,"../../outputs/lean-review/requirement-runs.json");
const ids=new Set(readFileSync(join(cwd,"requirement-review.tsv"),"utf8").trimEnd().split("\n")
  .slice(1).flatMap(l=>l.split("\t")[4].split(" ")).filter(k=>k!=="-"));
const evidence=evidenceRows(readFileSync(join(cwd,"requirement-evidence.tsv"),"utf8"));
const selected=new Set([...evidence.values()].flatMap(e=>e.sources).filter(s=>s.includes(".test.ts:")));
const names=[...selected].map(source=>{
  const [path,n]=source.split(":");
  const line=readFileSync(resolve(cwd,"../..",path),"utf8").split("\n")[n-1];
  const title=evidenceTitle(line);
  assert(title,source);
  return title;
});
const extra=[...Object.values(extraTitles).flat(),...names];
const relevant = s => caseIds(s).some(id=>ids.has(id)) || extra.some(x=>s.includes(x));
const files=readdirSync(dir).filter(f=>f.endsWith(".test.ts")).sort().map(f=>join(dir,f))
  .filter(f=>relevant(readFileSync(f,"utf8")));
const prefixes=[...new Set([...ids].map(id=>"TEST-"+id.split("-")[0]+"-")), ...extra.map(RegExp.escape)];
export default async function* report(source) {
  for await (const {type,data} of source) {
    if (type==="test:fail") console.error(data.name,data.details.error);
    if (type==="test:pass" && !data.skip && !data.todo && relevant(data.name)) {
      const file=data.file.split("/").at(-1);
      yield JSON.stringify({title:data.name,source:"experiments/tssim/tests/"+file+":"+data.line})+"\n";
    }
  }
}
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  rmSync(out,{force:true});
  const reportFile=out+".jsonl";
  execFileSync(process.execPath,["--test","--test-isolation=none",
    "--test-reporter-destination="+reportFile,"--test-reporter="+fileURLToPath(import.meta.url),"--test-name-pattern="+prefixes.join("|"),...files],
    {cwd:resolve(dir,".."),stdio:"inherit"});
  const text=readFileSync(reportFile,"utf8");
  rmSync(reportFile);
  assert(text.trim());
  const results=text.trim().split("\n").map(line=>JSON.parse(line));
  for(const path of selected) assert(results.some(r=>r.source===path),path);
  writeFileSync(out, JSON.stringify(results,null,2)+"\n");
  console.log(files.length,"test files,",results.length,"matching passes");
}
