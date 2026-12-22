#!/usr/bin/env node
/**
 * コンポーネント名または仕様書パスから、4層エビデンスチェーン
 * （仕様書 → 形式検証 → コンセプトコード → 単体テスト / WIT）
 * の構成ファイルを自動収集・存在確認するヘルパースクリプト。
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

interface FormatCheck {
  readonly document: string;
  readonly format: string;
  readonly format_exists: boolean;
  readonly required_sections: string[];
  readonly actual_sections: string[];
  readonly section_order_matches: boolean;
  readonly missing_sections: string[];
  readonly unexpected_sections: string[];
}

interface ChainArtifacts {
  readonly component: string;
  readonly tier: string;
  readonly specification: string;
  readonly formal: string[];
  readonly concept: string[];
  readonly test_spec: string[];
  readonly wit: string[];
  readonly benchmark: string[];
  readonly contract_only: boolean;
  readonly missing_evidences: string[];
  readonly format_checks: Record<string, FormatCheck>;
}

function toPosixRel(repoRoot: string, fullPath: string): string {
  return path.relative(repoRoot, fullPath).split(path.sep).join("/");
}

function walkFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function listDirectFiles(dirPath: string, predicate: (name: string) => boolean): string[] {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => path.join(dirPath, entry.name));
}

function parseEvidenceBlock(content: string): Record<string, string[]> {
  const match = /<!--\s*evidence:\s*([\s\S]*?)\s*-->/i.exec(content);
  const block = match?.[1];
  if (!block) return {};

  const result: Record<string, string[]> = {};
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!val) continue;
    const list = result[key] ?? [];
    list.push(val);
    result[key] = list;
  }
  return result;
}

function topLevelSections(filePath: string): string[] {
  const sections: string[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.startsWith("## ")) continue;
    let heading = line.slice(3).trim();
    const sp = heading.indexOf(" ");
    if (sp !== -1) {
      heading = heading.slice(sp + 1).trim();
    }
    sections.push(heading);
  }
  return sections;
}

function checkFormat(repoRoot: string, document: string, formatPath: string): FormatCheck {
  const formatExists = fs.existsSync(formatPath) && fs.statSync(formatPath).isFile();
  const requiredSections = formatExists ? topLevelSections(formatPath) : [];
  const actualSections = topLevelSections(document);
  const requiredSet = new Set(requiredSections);
  const actualSet = new Set(actualSections);
  const orderMatches =
    actualSections.length === requiredSections.length &&
    actualSections.every((sec, idx) => sec === requiredSections[idx]);

  return {
    document: toPosixRel(repoRoot, document),
    format: toPosixRel(repoRoot, formatPath),
    format_exists: formatExists,
    required_sections: requiredSections,
    actual_sections: actualSections,
    section_order_matches: orderMatches,
    missing_sections: requiredSections.filter((s) => !actualSet.has(s)).sort(),
    unexpected_sections: actualSections.filter((s) => !requiredSet.has(s)).sort(),
  };
}

function resolveSpecFile(repoRoot: string, target: string): string {
  const direct = path.isAbsolute(target) ? target : path.resolve(repoRoot, target);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }
  const stem = path.parse(target).name;
  const allComponents = walkFiles(path.join(repoRoot, "docs", "components"));
  const byStem = allComponents.find((p) => path.basename(p) === `${stem}.md`);
  if (byStem) return byStem;
  const byTarget = allComponents.find((p) => path.basename(p) === `${target}.md`);
  if (byTarget) return byTarget;
  throw new Error(`仕様書が見つかりません: ${target}`);
}

function toRelSorted(repoRoot: string, paths: readonly string[]): string[] {
  return [...new Set(paths)].map((p) => toPosixRel(repoRoot, p)).sort();
}

function findComponentFiles(repoRoot: string, target: string): ChainArtifacts {
  const specFile = resolveSpecFile(repoRoot, target);
  const tierDir = path.dirname(specFile);
  const tierName = path.basename(tierDir);
  const componentName = path.parse(specFile).name;

  const content = fs.readFileSync(specFile, "utf8");
  const evidences = parseEvidenceBlock(content);
  const contractOnly = (evidences["contract-only"] ?? []).some((v) => v.toLowerCase() === "true");

  const formalFiles: string[] = [];
  const conceptFiles: string[] = [];
  const testSpecFiles: string[] = [];
  const witFiles: string[] = [];
  const benchmarkFiles: string[] = [];
  const missingEvidences: string[] = [];

  for (const f of evidences.formal ?? []) {
    const candTier = path.resolve(tierDir, f);
    const candRepo = path.resolve(repoRoot, f);
    const resolved = fs.existsSync(candTier) ? candTier : candRepo;
    if (fs.existsSync(resolved)) {
      formalFiles.push(resolved);
    } else {
      missingEvidences.push(`formal: ${f}`);
    }
  }
  for (const c of evidences.concept ?? []) {
    const resolved = path.resolve(tierDir, c);
    if (fs.existsSync(resolved)) {
      conceptFiles.push(resolved);
    } else {
      missingEvidences.push(`concept: ${c}`);
    }
  }
  for (const b of evidences.benchmark ?? []) {
    const resolved = path.resolve(tierDir, b);
    if (fs.existsSync(resolved)) {
      benchmarkFiles.push(resolved);
    } else {
      missingEvidences.push(`benchmark: ${b}`);
    }
  }
  for (const w of evidences.wit ?? []) {
    const resolved = path.resolve(tierDir, w);
    if (fs.existsSync(resolved)) {
      witFiles.push(resolved);
    } else {
      missingEvidences.push(`wit: ${w}`);
    }
  }

  if (formalFiles.length === 0) {
    formalFiles.push(
      ...listDirectFiles(
        path.join(repoRoot, "experiments", "model_checking", "models"),
        (n) => n.includes(componentName) && n.endsWith(".py"),
      ),
    );
  }
  if (conceptFiles.length === 0 && !contractOnly) {
    conceptFiles.push(
      ...listDirectFiles(
        path.join(tierDir, "concepts"),
        (n) => n.includes(componentName) && n.endsWith(".py"),
      ),
    );
  }

  const qaTierDir = path.join(repoRoot, "docs", "qa", tierName);
  testSpecFiles.push(
    ...listDirectFiles(qaTierDir, (n) => n.includes(componentName) && n.endsWith("_test_spec.md")),
  );
  if (testSpecFiles.length === 0) {
    testSpecFiles.push(
      ...listDirectFiles(qaTierDir, (n) => n.includes(componentName) && n.endsWith(".md")),
    );
  }

  if (witFiles.length === 0) {
    const witDir = path.join(tierDir, "wit");
    witFiles.push(
      ...listDirectFiles(witDir, (n) => n.includes(componentName) && n.endsWith(".wit")),
    );
    if (witFiles.length === 0) {
      witFiles.push(...listDirectFiles(witDir, (n) => n.endsWith(".wit")));
    }
  }

  const formatChecks: Record<string, FormatCheck> = {
    specification: checkFormat(
      repoRoot,
      specFile,
      path.join(repoRoot, "docs", "components", "FORMAT.md"),
    ),
  };
  const qaFormatPath = path.join(repoRoot, "docs", "qa", "FORMAT.md");
  for (const testSpec of testSpecFiles) {
    formatChecks[`test_spec:${path.parse(testSpec).name}`] = checkFormat(
      repoRoot,
      testSpec,
      qaFormatPath,
    );
  }

  return {
    component: componentName,
    tier: tierName,
    specification: toPosixRel(repoRoot, specFile),
    formal: toRelSorted(repoRoot, formalFiles),
    concept: toRelSorted(repoRoot, conceptFiles),
    test_spec: toRelSorted(repoRoot, testSpecFiles),
    wit: toRelSorted(repoRoot, witFiles),
    benchmark: toRelSorted(repoRoot, benchmarkFiles),
    contract_only: contractOnly,
    missing_evidences: missingEvidences,
    format_checks: formatChecks,
  };
}

function main(argv: readonly string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
    },
  });
  const target = positionals[0];
  if (!target) {
    console.error("Usage: node collect_chain.ts <component_name|spec_path> [--json]");
    return 2;
  }

  const repoRoot = path.resolve(import.meta.dirname, "../../../..");
  let data: ChainArtifacts;
  try {
    data = findComponentFiles(repoRoot, target);
  } catch (err) {
    console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return 0;
  }

  console.log(`=== Component Verification Chain: ${data.component} (${data.tier}) ===`);
  console.log(`  [1. Specification] : ${data.specification}`);
  console.log(`  [2. Formal Model]  : ${data.formal.length > 0 ? data.formal.join(", ") : "(None)"}`);
  console.log(`  [3. Concept Code]  : ${data.concept.length > 0 ? data.concept.join(", ") : "(None)"}`);
  if (data.contract_only) {
    console.log("  [Contract Only]    : true (concept implementation is maintained by the implementation component)");
  }
  console.log(`  [4. Test Spec]     : ${data.test_spec.length > 0 ? data.test_spec.join(", ") : "(None)"}`);
  if (data.wit.length > 0) {
    console.log(`  [Wit Interface]    : ${data.wit.join(", ")}`);
  }
  if (data.benchmark.length > 0) {
    console.log(`  [Benchmarks]       : ${data.benchmark.join(", ")}`);
  }
  if (data.missing_evidences.length > 0) {
    console.log(`  [! Missing Links]  : ${data.missing_evidences.join(", ")}`);
  }
  for (const [name, check] of Object.entries(data.format_checks)) {
    const status = check.section_order_matches ? "PASS" : "FAIL";
    console.log(`  [FORMAT ${status}]     : ${name} -> ${check.format}`);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
