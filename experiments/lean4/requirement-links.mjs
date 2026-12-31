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
  WasmFCSubset:["Loader rejects excessive declarations","Core Spec diff: i64/f32/f64 conversions","Core Spec diff: subword memory"],
  MemoryBoundaryCheck:["Core Spec diff: subword memory"],
  TaskSliceDurationLog:["CoosKernel prioritizes direct_switch, logs long slices"],
  WASI_Implementation:["WASI adapter handles args, env","WASI clock output uses the guest task identity"],
  RSP_Transport_Selectable:["Scenario: Debugger RSP enforces"],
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
    const gaps = tags.split(" ");
    const documented = gaps[0] === "文書整理済";
    if (documented) gaps.shift();
    const linked = gaps.length === 1 && gaps[0] === "紐付け済";
    if (linked) gaps.shift();
    if (!id || !observed || !next || extra.length || records.has(id) ||
        new Set(gaps).size !== gaps.length ||
        gaps.some(x => !["文書", "オラクル", "テスト", "紐付け"].includes(x))) {
      throw Error(line);
    }
    // The first group has QA title links. Keep checking the older supporting runs as well.
    const [primary, support, ...rest] = refs.split(" + ");
    if (rest.length || (support !== undefined && (!linked || !support || primary === "-"))) throw Error(line);
    const sources = refs === "-" ? [] : [primary, support].filter(Boolean).join(" ").split(" ").map(ref => {
      if (!/^\w+:[1-9]\d*$/.test(ref)) throw Error(ref);
      const [file, n] = ref.split(":");
      return file === "Lean" ? "experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean:"+n
        : "experiments/tssim/tests/"+file+".test.ts:"+n;
    });
    if (!sources.length && (linked || documented || gaps.includes("紐付け"))) throw Error(line);
    if (documented && ((!linked && !gaps.length) || gaps.includes("文書"))) throw Error(line);
    if (new Set(sources).size !== sources.length) throw Error(line);
    const primarySources = sources.slice(0, primary.split(" ").length);
    records.set(id, {linked, documented, gaps, sources, primarySources, observed, next});
  }
  return records;
}

// Explicit QA references are distinct from a TEST-ID in a passing title.
export function checkQaLinks(qa, sources, passes) {
  const links = [...qa.split("|").at(-1).matchAll(/\[[^\]]+\]\(([^)]+)\) の `([^`]+)`/g)];
  const used = new Set();
  for (const source of sources) {
    const [path] = source.split(":");
    const hits = passes.filter(r => r.source === source);
    const matches = links.filter(([, file, label]) => file === path && (path.endsWith(".lean")
      ? label === "AddressSpace.guest_page_exact"
      : hits.length && hits.every(r => r.title.startsWith(label))));
    if (matches.length !== 1) throw Error("QA evidence mismatch: " + source);
    used.add(matches[0]);
  }
  if (!sources.length || used.size !== links.length) throw Error("Incomplete QA links");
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

// A case may cover several guarantees, each with its own source of expectations.
export function guaranteeRows(tsv, requirements) {
  const kinds = ["適合維持", "接地維持", "共用", "計測", "仕様保留", "環境確認", "追加候補"];
  const bases = ["要求", "仕様", "独立", "外部", "未決"];
  const groups = new Map();
  for (const line of tsv.trimEnd().split(/\r?\n/).slice(1)) {
    const [id, refs, kind, claim, basis, scope, shared = "-", ...extra] = line.split("\t");
    const tests = refs === "-" ? [] : refs.split(" ");
    const group = groups.get(id) ?? [];
    if (!requirements.has(id) || !claim || !scope || extra.length ||
        (kind === "仕様保留") !== (basis === "未決") || !kinds.includes(kind) || !bases.includes(basis) || (kind === "共用") !== (shared !== "-") ||
        (kind === "接地維持" && !["外部", "独立"].includes(basis)) ||
        new Set(tests).size !== tests.length || group.some(g => g.claim === claim)) {
      throw Error("invalid guarantee: " + line);
    }
    group.push({ tests, kind, claim, basis, scope, shared });
    groups.set(id, group);
  }
  for (const [id, row] of requirements) {
    const group = groups.get(id);
    const covered = new Set(group?.flatMap(g => g.tests));
    if (!group || covered.size !== row.qa.length || row.qa.some(q => !covered.has(q.id))) {
      throw Error("check guarantee coverage: " + id);
    }
  }
  for (const group of groups.values()) {
    for (const g of group) {
      if (g.kind === "共用") g.sharedSources = sharedSources(g.shared, requirements, groups);
    }
  }
  return groups;
}

// Resolve directly to evidence, never to the union of all runs under a requirement.
function sharedSources(ref, requirements, groups) {
  const [mode, owner, ids, ...extra] = ref.split("/");
  const row = requirements.get(owner);
  const keys = ids?.split("+") ?? [];
  const cases = keys.map(key => row?.qa.find(q => q.id === key));
  if (!keys.length || extra.length || cases.some(q => !q) || new Set(keys).size !== keys.length) {
    throw Error("invalid shared reference: " + ref);
  }
  if (mode === "TS") {
    const sources = cases.map(q => new Set([...q.results, ...(q.comparison?.passes ?? [])].map(t => t.source)));
    const common = [...sources[0]].filter(s => sources.every(set => set.has(s)));
    if (common.length) return common;
  }
  if (mode === "未確認" && keys.length === 1 &&
      groups.get(owner).some(g => g.kind === "追加候補" && g.tests.includes(ids))) {
    return cases[0].matches.map(m => m.source);
  }
  if (mode === "形式" && keys.length === 1 && row.models.length &&
      groups.get(owner).some(g => g.kind === "適合維持" && g.tests.includes(ids))) {
    return row.models;
  }
  throw Error("missing common evidence or pending owner: " + ref);
}
