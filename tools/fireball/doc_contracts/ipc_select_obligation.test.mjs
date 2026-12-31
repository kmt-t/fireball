import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../../spec-integrator/src/config.ts";
import { parseDocumentFile } from "../../spec-integrator/src/parser.ts";
import { reviewKeywordLinkPairs } from "../../spec-integrator/src/judge/reviewer.ts";
import { checkPrompt, validate } from "../ipc_select_trace/ipc_select_obligation.mjs";

const config = loadConfig("spec-integrator.yaml");
const documents = ["tier1_core/os_coos", "tier1_interface/ipc_router"].map(path =>
  parseDocumentFile(config, "docs/components/" + path + ".md", "docs"));
const [source, target] = documents;
const link = validate(source.sections, target.sections);

test("a reference cannot move to another WIT operation or lose its definition", () => {
  const moved = target.sections.map(s => ({ ...s, heading: "reply_message" }));
  assert.throws(() => validate(source.sections, moved), /wrong WIT operation section/);
  assert.throws(() => validate([], target.sections), /missing or ambiguous definition/);
  assert.throws(() => validate(source.sections, []), /expected one IPC select obligation/);
});

test("offline checksheet includes the ordered guarantee and its IPC delegation", async t => {
  checkPrompt();
  const log = t.mock.method(console, "log", () => {});
  const group = {
    keyword: link.source, groupId: link.source, filePaths: documents.map(d => d.filePath),
    sectionIds: documents.flatMap(d => d.sections.map(s => s.sectionId)),
  };
  const results = await reviewKeywordLinkPairs({
    config, group, documents, backend: "local", dryRun: true, checkIds: ["guarantee_preservation"],
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].coveredFiles.length, 2);
  const sheet = JSON.parse(log.mock.calls[1].arguments[0]);
  assert.deepEqual(sheet.state.link_obligation, link);
  assert.doesNotMatch(sheet.state.specification_content, /<!-- obligation:/);
  assert.match(sheet.questions.guarantee_preservation.instructions, /ordering violation/);
  assert.match(sheet.state.specification_content, /解除してから一度だけ起床/);
  assert.match(sheet.state.specification_content, /起床前の解除/);
  assert.match(sheet.questions.guarantee_preservation.instructions, /counterexample/);
});
