import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_ROOT = path.resolve(import.meta.dirname, "../src");

const ALLOWED_TARGETS: Readonly<Record<string, readonly string[]>> = {
  tier1_core: ["tier1_core"],
  tier1_interface: ["tier1_core", "tier1_interface"],
  tier2_runtime: ["tier1_core", "tier1_interface", "tier2_runtime"],
  tier3_plugins: ["tier1_core", "tier2_runtime", "tier3_plugins"],
  tier3_platform: ["tier1_core", "tier1_interface", "tier2_runtime", "tier3_platform"],
  composition: [
    "tier1_core",
    "tier1_interface",
    "tier2_runtime",
    "tier3_plugins",
    "tier3_platform",
    "composition",
  ],
};

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

function layerOf(filePath: string): string {
  const rel = path.relative(SRC_ROOT, filePath).split(path.sep);
  return rel[0] ?? "";
}

test("Clean Architecture: all imports respect Tier dependency direction", () => {
  const files = walkTs(SRC_ROOT);
  assert.ok(files.length > 0, "Expected tssim src files");
  const importRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const violations: string[] = [];

  for (const file of files) {
    const fromLayer = layerOf(file);
    const allowed = ALLOWED_TARGETS[fromLayer];
    assert.ok(allowed !== undefined, `Unknown layer '${fromLayer}' for ${file}`);

    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(importRe)) {
      const spec = match[1];
      if (!spec || spec.startsWith("node:")) continue;
      assert.ok(spec.startsWith("."), `Non-node external import '${spec}' forbidden in ${file}`);
      const targetPath = path.resolve(path.dirname(file), spec);
      const toLayer = layerOf(targetPath);
      if (!allowed.includes(toLayer)) {
        violations.push(`${path.relative(SRC_ROOT, file)} (${fromLayer}) -> ${spec} (${toLayer})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Tier boundary violations:\n${violations.join("\n")}`);
});

test("Strict TS hygiene: zero 'any' annotations in tssim src/", () => {
  const files = walkTs(SRC_ROOT);
  const hits: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (line.trim().startsWith("//") || line.trim().startsWith("*")) return;
      if (/\b:\s*any\b|\bas\s+any\b|<any>/.test(line)) {
        hits.push(`${path.relative(SRC_ROOT, file)}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
