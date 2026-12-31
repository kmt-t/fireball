import { readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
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
// The libc cases are mandatory evidence here, even when the plain TS suite skips SDK workloads.
function wasiEnvironment() {
  if (process.env.WASI_SDK_PATH || process.env.WASI_SYSROOT) return process.env;
  const clang = process.env.WASI_CC || process.env.PATH?.split(delimiter).filter(Boolean)
    .map(bin => join(bin,"clang")).find(cc =>
      spawnSync(cc,["--print-targets"],{encoding:"utf8"}).stdout?.includes("wasm32"));
  assert(clang,"Set WASI_SDK_PATH or provide a wasm32-capable WASI_CC");
  const tool = name => execFileSync(clang,["-print-prog-name="+name],{encoding:"utf8"}).trim();
  const build = resolve(cwd,"../../outputs/lean-review/wasi");
  execFileSync("cmake",["-S",resolve(cwd,"../../third_party/wasi-libc"),"-B",build,"-G","Ninja",
    "-DCMAKE_C_COMPILER="+clang,"-DCMAKE_AR="+tool("llvm-ar"),"-DCMAKE_RANLIB="+tool("llvm-ranlib"),
    "-DBUILD_SHARED=OFF","-DSETJMP=OFF"],{stdio:"inherit"});
  // Static libc needs no compiler-rt download. Do not build the shared or test targets.
  execFileSync("cmake",["--build",build,"--target","sysroot-c-static","--parallel","4"],{stdio:"inherit"});
  return {...process.env,WASI_CC:clang,WASI_SYSROOT:join(build,"sysroot")};
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const env=wasiEnvironment();
  rmSync(out,{force:true});
  const reportFile=out+".jsonl";
  execFileSync(process.execPath,["--test","--test-isolation=none",
    "--test-reporter-destination="+reportFile,"--test-reporter="+fileURLToPath(import.meta.url),"--test-name-pattern="+prefixes.join("|"),...files],
    {cwd:resolve(dir,".."),stdio:"inherit",env});
  const text=readFileSync(reportFile,"utf8");
  rmSync(reportFile);
  assert(text.trim());
  const results=text.trim().split("\n").map(line=>JSON.parse(line));
  for(const path of selected) assert(results.some(r=>r.source===path),path);
  writeFileSync(out, JSON.stringify(results,null,2)+"\n");
  console.log(files.length,"test files,",results.length,"matching passes");
}
