// Fireball adapter for the first typed link. The generic parser owns section boundaries.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getPromptText, loadConfig } from "../../spec-integrator/src/config.ts";
import { readObligations } from "../../spec-integrator/src/link_obligations.ts";
import { parseDocumentFile } from "../../spec-integrator/src/parser.ts";
import { getEffectiveChecks } from "../../spec-integrator/src/judge/reviewer.ts";

const config = loadConfig("spec-integrator.yaml");
const read = path => readFileSync(path, "utf8");
const sections = path => parseDocumentFile(config, "docs/" + path, "docs").sections;

export function obligation() {
  const sources = sections("components/tier1_core/os_coos.md");
  const targets = sections("components/tier1_interface/ipc_router.md");
  return validate(sources, targets);
}

export function validate(sources, targets) {
  const links = targets.flatMap(section => {
    const { links, errors } = readObligations(section);
    assert.deepEqual(errors, [], section.sectionId);
    const link = links.get("SelectDetach");
    return link ? [{ section, link }] : [];
  });
  assert.equal(links.length, 1, "expected one IPC select obligation");
  const { section, link } = links[0];
  assert.equal(link.target, "receive-message");
  assert.equal(sources.filter(s => s.canonicalDefinitionKeywords.includes(link.source)).length, 1, "missing or ambiguous definition");
  assert.ok(section.referenceKeywords.includes(link.source), "wrong reference section");
  assert.ok(section.heading.includes(link.target.replaceAll("-", "_")), "wrong WIT operation section");
  assert.equal(link.relation, "preserves");
  assert.equal(link.scope, "one-channel-receiver-first");
  assert.match(read("docs/components/tier1_interface/wit/ipc_router_contract.wit"),
    /^\s*receive-message:\s*func\(\)\s*->\s*result<ipc-message, ipc-status>;/m);
  assert.deepEqual(link.tests, ["TEST-IPCR-17", "TEST-IPCR-18", "TEST-COOS-12"]);
  for (const id of link.tests) {
    const path = id.startsWith("TEST-IPCR") ? "tier1_interface/ipc_router" : "tier1_core/os_coos";
    const cases = sections("qa/" + path + "_test_spec.md")
      .filter(s => s.bodyText.split("\n").some(line => line.startsWith("| " + id + " |")));
    assert.equal(cases.length, 1, id);
    if (id.startsWith("TEST-IPCR")) assert.ok(cases[0].referenceKeywords.includes(link.source), id);
  }
  assert.equal(link.property, "select_detaches_receiver");
  return link;
}

export function checkPrompt() {
  const checks = getEffectiveChecks(config, "link_pair", ["guarantee_preservation"]);
  assert.equal(checks.length, 1);
  const prompt = getPromptText(config, checks[0]);
  for (const term of ["counterexample", "stronger precondition", "insufficient_context"]) {
    assert.ok(prompt.includes(term), term);
  }
  assert.deepEqual(getEffectiveChecks(config, "single", [checks[0].id]), []);
}
