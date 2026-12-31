// Only explicit groups and bounded ranges within a single prefix.
export function caseIds(title) {
  const ids = new Set();
  for (const [,prefix,parts] of title.matchAll(/\bTEST-([A-Z0-9]+)-(\d+[a-z]?(?:(?:\/|\.\.)\d+[a-z]?)*)\b/g)) {
    for (const part of parts.split("/")) {
      const [a,b] = part.split("..");
      if (!b) ids.add(prefix+"-"+a);
      else if (/^\d+$/.test(a+b) && +b >= +a && +b - +a < 500) {
        for (let i=+a; i<=+b; ++i) ids.add(prefix+"-"+String(i).padStart(a.length,"0"));
      }
    }
  }
  return [...ids];
}

export const extraTitles = {
  Wasm32Only:["Core Spec diff: i32 arithmetic","Core Spec diff: all 136 numeric"],
  WasmFCSubset:["Core Spec diff: i64/f32/f64 conversions","Core Spec diff: subword memory"],
  MemoryBoundaryCheck:["Core Spec diff: subword memory"],
  TaskSliceDurationLog:["CoosKernel prioritizes direct_switch, logs long slices"],
  WASI_Implementation:["WASI adapter handles args, env","WASI clock output uses the guest task identity"],
  Debug_Standard_Env:["Scenario: Debugger RSP enforces","RSP steps within expressions"],
  vDMA:["vDMA checks both endpoints","One runtime shares vMMIO across"],
  vMMIO_Isolation:["One runtime shares vMMIO across","VmmioSpace 2-stage folding XOR TLB"],
  PhysicalPassthrough:["Passthrough register: one aligned access"],
  DynamicMmap:["restoring a multi-page loan reserves"],
  IPCRouter:["a different channel with the same role"],
};

export function evidenceTitle(line) {
  const title = line?.match(/^\s*test\(["`'](.+?)["`'],/)?.[1];
  return title?.split("${")[0];
}

export function evidenceRows(tsv) {
  const records = new Map();
  for (const line of tsv.trimEnd().split(/\r?\n/).slice(1)) {
    const [id, tags, refs, observed, next, ...extra] = line.split("\t");
    const linked = tags === "紐付け済";
    const gaps = linked ? [] : tags.split(" ");
    const documented = gaps[0] === "文書整理済";
    if (documented) gaps.shift();
    if (!id || !observed || !next || extra.length || records.has(id) ||
        new Set(gaps).size !== gaps.length ||
        gaps.some(x => !["文書", "オラクル", "テスト", "紐付け"].includes(x))) {
      throw Error(line);
    }
    const sources = refs === "-" ? [] : refs.split(" ").map(ref => {
      if (!/^\w+:[1-9]\d*$/.test(ref)) throw Error(ref);
      const [file, n] = ref.split(":");
      return file === "Lean" ? "experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean:"+n
        : "experiments/tssim/tests/"+file+".test.ts:"+n;
    });
    if (!sources.length && (linked || documented || gaps.includes("紐付け"))) throw Error(line);
    if (documented && (!gaps.length || gaps.includes("文書"))) throw Error(line);
    records.set(id, {linked, documented, gaps, sources, observed, next});
  }
  return records;
}

// Explicit QA references are distinct from a TEST-ID in a passing title.
export function checkQaLinks(qa, sources, passes) {
  const links = new Map([...qa.split("|").at(-1).matchAll(/\[[^\]]+\]\(([^)]+)\) の `([^`]+)`/g)]
    .map(([, path, label]) => [path, label]));
  if (!sources.length || links.size !== sources.length) throw Error("Incomplete QA links");
  for (const source of sources) {
    const [path] = source.split(":");
    const label = links.get(path);
    const hits = passes.filter(r => r.source === source);
    if (!label || (path.endsWith(".lean")
        ? label !== "AddressSpace.guest_page_exact"
        : !hits.length || !hits.every(r => r.title.startsWith(label)))) {
      throw Error("QA evidence mismatch: " + source);
    }
  }
}

// Classify each outstanding oracle once, even when several requirements use it.
export function oracleRows(tsv, comparisons, theorems) {
  const records = new Map();
  for (const line of tsv.trimEnd().split(/\r?\n/).slice(1)) {
    const [id, kind, refs, scope, need, counterexample, ...extra] = line.split("\t");
    if (!comparisons.get(id)?.gaps.includes("オラクル") || records.has(id) ||
        !["形式仕様と観測", "観測", "独立モデル", "独立対応表"].includes(kind) ||
        !refs || !scope || !need || !counterexample || extra.length) throw Error(line);
    const basis = (refs === "-" ? [] : refs.split(" ")).map(suffix => {
      const hits = theorems.filter(t => t.name.endsWith("." + suffix));
      if (hits.length !== 1) throw Error(id + " " + suffix);
      const { name, type, file, line } = hits[0];
      return { name, type, source: "experiments/lean4/" + file + ":" + line };
    });
    if (kind === "形式仕様と観測" && !basis.length) throw Error(line);
    records.set(id, { kind, basis, scope, need, counterexample });
  }
  for (const [id, item] of comparisons) {
    if (item.gaps.includes("オラクル") && !records.has(id)) throw Error("Missing oracle: " + id);
  }
  return records;
}
