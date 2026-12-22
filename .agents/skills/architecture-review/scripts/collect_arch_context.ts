#!/usr/bin/env node
/**
 * architecture_overview.md の Tier・責務・依存関係監査用コンテキストを収集する。
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const ARCHITECTURE_PATH = path.join(REPO_ROOT, "docs", "architecture", "architecture_overview.md");

interface TierDefinition {
  readonly label: string;
  readonly directory: string;
}

interface FileEntry {
  readonly name: string;
  readonly path: string;
  readonly exists: boolean;
}

interface TierContext {
  readonly label: string;
  readonly directory: string;
  readonly components: FileEntry[];
  readonly wit_contracts: FileEntry[];
}

interface ArchitectureContext {
  readonly architecture_document: string;
  readonly tiers: Record<string, TierContext>;
  readonly graph_nodes: string[];
  readonly wit_contracts: Record<string, FileEntry[]>;
  readonly ambiguous_wit_names: string[];
  readonly component_links: string[];
  readonly missing_links: string[];
  readonly unlinked_components: string[];
  readonly unknown_links: string[];
}

const TIERS: Readonly<Record<string, TierDefinition>> = {
  tier1_core: { label: "Tier 1 Core", directory: "docs/components/tier1_core" },
  tier1_interface: { label: "Tier 1 Interface", directory: "docs/components/tier1_interface" },
  tier2_runtime: { label: "Tier 2 Runtime", directory: "docs/components/tier2_runtime" },
  tier3_plugins: { label: "Tier 3 Plugins", directory: "docs/components/tier3_plugins" },
  tier3_platform: { label: "Tier 3 Platform", directory: "docs/components/tier3_platform" },
};

const AMBIGUOUS_WIT_NAMES = new Set(["fireball", "memory", "runtime", "interface"]);

function toPosixRel(fullPath: string): string {
  return path.relative(REPO_ROOT, fullPath).split(path.sep).join("/");
}

function collectByExt(dirPath: string, ext: string): FileEntry[] {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
    .map((entry) => entry.name)
    .sort()
    .map((fileName) => {
      const fullPath = path.join(dirPath, fileName);
      return {
        name: path.basename(fileName, ext),
        path: toPosixRel(fullPath),
        exists: true,
      };
    });
}

function extractComponentLinks(text: string): string[] {
  const links = new Set<string>();
  for (const token of text.split("](")) {
    if (!token.startsWith("docs/components/")) continue;
    const beforeParen = token.split(")", 1)[0] ?? "";
    const link = beforeParen.split("#", 1)[0] ?? "";
    if (link.endsWith(".md")) {
      links.add(link);
    }
  }
  return [...links].sort();
}

function extractGraphNodes(text: string): string[] {
  const nodes = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    const openIdx = stripped.indexOf('["');
    if (openIdx === -1 || !stripped.endsWith('"]')) continue;
    nodes.add(stripped.slice(openIdx + 2, -2));
  }
  return [...nodes].sort();
}

function buildContext(selectedTier: string | undefined): ArchitectureContext {
  const tierNames = selectedTier ? [selectedTier] : Object.keys(TIERS);
  const architectureText = fs.readFileSync(ARCHITECTURE_PATH, "utf8");
  const tiers: Record<string, TierContext> = {};
  const componentPaths = new Set<string>();
  const witContracts: Record<string, FileEntry[]> = {};

  for (const tierName of tierNames) {
    const def = TIERS[tierName];
    if (!def) {
      throw new Error(`Unknown tier: ${tierName}`);
    }
    const dirPath = path.join(REPO_ROOT, def.directory);
    const components = collectByExt(dirPath, ".md");
    const contracts = collectByExt(path.join(dirPath, "wit"), ".wit");
    tiers[tierName] = {
      label: def.label,
      directory: def.directory,
      components,
      wit_contracts: contracts,
    };
    for (const comp of components) {
      componentPaths.add(comp.path);
    }
    witContracts[tierName] = contracts;
  }

  const links = extractComponentLinks(architectureText);
  const linkSet = new Set(links);
  const missingLinks = links.filter((link) => {
    const full = path.join(REPO_ROOT, link);
    return !fs.existsSync(full) || !fs.statSync(full).isFile();
  });
  const unlinkedComponents = [...componentPaths].filter((p) => !linkSet.has(p)).sort();
  const unknownLinks = links.filter((l) => !componentPaths.has(l));
  const ambiguousWitNames = Object.values(witContracts)
    .flat()
    .filter((c) => AMBIGUOUS_WIT_NAMES.has(c.name))
    .map((c) => c.path)
    .sort();

  return {
    architecture_document: toPosixRel(ARCHITECTURE_PATH),
    tiers,
    graph_nodes: extractGraphNodes(architectureText),
    wit_contracts: witContracts,
    ambiguous_wit_names: ambiguousWitNames,
    component_links: links,
    missing_links: missingLinks,
    unlinked_components: unlinkedComponents,
    unknown_links: unknownLinks,
  };
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: "boolean", default: false },
      tier: { type: "string" },
    },
  });

  if (values.tier !== undefined && !(values.tier in TIERS)) {
    console.error(`Invalid --tier '${values.tier}'. Valid choices: ${Object.keys(TIERS).sort().join(", ")}`);
    return 2;
  }

  const context = buildContext(values.tier);
  if (values.json) {
    console.log(JSON.stringify(context, null, 2));
    return 0;
  }

  console.log(`architecture: ${context.architecture_document}`);
  for (const [tierName, tier] of Object.entries(context.tiers)) {
    console.log(`${tierName}:`);
    for (const component of tier.components) {
      console.log(`  - ${component.path}`);
    }
  }
  const witTotal = Object.values(context.wit_contracts).reduce((acc, list) => acc + list.length, 0);
  console.log(`graph_nodes: ${context.graph_nodes.length}`);
  console.log(`wit_contracts: ${witTotal}`);
  console.log(`ambiguous_wit_names: ${context.ambiguous_wit_names.length}`);
  console.log(`component_links: ${context.component_links.length}`);
  console.log(`missing_links: ${context.missing_links.length}`);
  console.log(`unlinked_components: ${context.unlinked_components.length}`);
  console.log(`unknown_links: ${context.unknown_links.length}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
