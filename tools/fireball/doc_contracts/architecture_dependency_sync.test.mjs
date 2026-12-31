import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const OVERVIEW_PATH = "docs/architecture/architecture_overview.md";
const DEPS_PATH = "docs/architecture/document_dependencies.json";

function parseArchitectureOverview(text) {
  const tableRe = /^\|\s*`([a-zA-Z0-9_]+)`\s*\|[^|]*\|\s*\[[^\]]+\]\((docs\/components\/([^/]+)\/[^)]+\.md)\)/;
  const components = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(tableRe);
    if (match) {
      components[match[1]] = { tier: match[3], path: match[2], dependsOn: [] };
    }
  }

  const aliasToComp = new Map();
  const nodeRe = /^([a-zA-Z0-9_]+)\s*\["([^"]+)"\]/;
  const edgeRe = /^([a-zA-Z0-9_]+)\s*-->\s*([a-zA-Z0-9_]+)/;
  let inMermaid = false;
  for (const line of text.split(/\r?\n/)) {
    const stripped = line.trim();
    if (stripped.startsWith("```mermaid")) {
      inMermaid = true;
      continue;
    }
    if (inMermaid && stripped.startsWith("```")) {
      break;
    }
    if (!inMermaid) {
      continue;
    }
    const nodeMatch = stripped.match(nodeRe);
    if (nodeMatch) {
      aliasToComp.set(nodeMatch[1], nodeMatch[2]);
      continue;
    }
    const edgeMatch = stripped.match(edgeRe);
    if (edgeMatch) {
      const src = aliasToComp.get(edgeMatch[1]) ?? edgeMatch[1];
      const dst = aliasToComp.get(edgeMatch[2]) ?? edgeMatch[2];
      assert.ok(src in components, `unknown Mermaid source component: ${src}`);
      assert.ok(dst in components, `unknown Mermaid target component: ${dst}`);
      if (!components[src].dependsOn.includes(dst)) {
        components[src].dependsOn.push(dst);
      }
    }
  }

  const documentDependencies = {};
  for (const entry of Object.values(components)) {
    documentDependencies[entry.path] = entry.dependsOn.map(dep => components[dep].path);
  }
  return { components, documentDependencies };
}

test("document_dependencies.json matches architecture_overview.md", () => {
  const overviewText = readFileSync(OVERVIEW_PATH, "utf8");
  const actual = JSON.parse(readFileSync(DEPS_PATH, "utf8"));
  const expected = parseArchitectureOverview(overviewText);

  assert.equal(actual.sourceOfTruth, OVERVIEW_PATH);
  assert.ok(Array.isArray(actual.globalRequiredDocuments) && actual.globalRequiredDocuments.length > 0);
  for (const reqDoc of actual.globalRequiredDocuments) {
    assert.ok(existsSync(reqDoc), `missing global required document: ${reqDoc}`);
  }

  assert.deepEqual(
    Object.keys(actual.components).sort(),
    Object.keys(expected.components).sort(),
    "component set mismatch",
  );
  for (const [name, exp] of Object.entries(expected.components)) {
    const act = actual.components[name];
    assert.ok(existsSync(exp.path), `missing component doc: ${exp.path}`);
    assert.equal(act.tier, exp.tier, `${name}.tier`);
    assert.equal(act.path, exp.path, `${name}.path`);
    assert.deepEqual([...act.dependsOn].sort(), [...exp.dependsOn].sort(), `${name}.dependsOn`);
  }

  assert.deepEqual(
    Object.keys(actual.documentDependencies).sort(),
    Object.keys(expected.documentDependencies).sort(),
    "documentDependencies key mismatch",
  );
  for (const [docPath, expDeps] of Object.entries(expected.documentDependencies)) {
    assert.deepEqual(
      [...actual.documentDependencies[docPath]].sort(),
      [...expDeps].sort(),
      `documentDependencies[${docPath}]`,
    );
  }
});
