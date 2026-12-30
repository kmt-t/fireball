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

test("Fixed-capacity discipline: zero Map/Set in tssim src/", () => {
  const files = walkTs(SRC_ROOT);
  const hits: string[] = [];
  const forbidden = /\bnew\s+(?:Map|Set)\b|\b(?:Readonly)?(?:Map|Set)</;
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (line.trim().startsWith("//") || line.trim().startsWith("*")) return;
      if (forbidden.test(line)) {
        hits.push(`${path.relative(SRC_ROOT, file)}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `Dynamic Map/Set forbidden per fixed-capacity specs:\n${hits.join("\n")}`);
});

test("Strict memory budget: DEFAULT_SYSTEM_CONFIG honors FB_CONF_* 21KB static / 32KB RAM limits", async () => {
  const { DEFAULT_SYSTEM_CONFIG: cfg, planVmmio } = await import("../src/tier1_core/config.ts");
  assert.equal(cfg.operandStackWords * 4, 512); // FB_CONF_INTERP_OPSTACK_SIZE
  assert.equal(cfg.localStackWords * 4, 512); // FB_CONF_INTERP_LOCALSTACK_SIZE
  assert.equal(cfg.maxCallDepth, 32); // FB_CONF_MAX_NESTING_DEPTH
  assert.equal(cfg.loopBackedgeYieldThreshold, 64); // FB_CONF_INTERPRETER_YIELD_THRESHOLD
  assert.equal(cfg.maxHalBuffers * cfg.halBufferSize, 1024); // 4 * 256
  assert.equal(cfg.maxBreakpoints, 8); // FB_CONF_DEBUG_MAX_BREAKPOINTS
  assert.equal(cfg.jitCacheBytes, 8192); // FB_CONF_JIT_CACHE_SIZE
  assert.equal(cfg.jitCommonCodeBytes, 2048); // FB_CONF_JIT_COMMON_CODE_SIZE
  assert.equal(cfg.jitNumBuffers * cfg.jitBankEntryCapacity, 72); // FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY

  const nonJitStaticBytes =
    428 + // SHM offsets, nine nodes and four binding indices (RamBudget.offset_budget)
    Math.ceil(cfg.maxLoanIds / 32) * 4 + 4 + // shared bitmap and aligned scan position
    3 * 4 + 8 * (8 + 2) + // default task/device/poll bitmaps and eight timer slots
    cfg.maxGuestVms * planVmmio(cfg).pteBytes +
    cfg.maxGuestVms * (cfg.operandStackWords + cfg.localStackWords) * 4 +
    cfg.maxGuestVms * 160 + // execution_context (conservative upper bound for 64-bit host layout; ARMv8-M TBD)
    cfg.maxGuestVms * (128 + 8 + 132) + // 32 one-word frames, stack overhead, 33 correlation IDs
    cfg.maxHalBuffers * cfg.halBufferSize +
    cfg.hostHeapBytes +
    cfg.memoryPoolSize + // includes padded VM partitions, SHM and free pool
    cfg.maxGuestVms * Math.ceil(cfg.runtimeArenaBytes / 8) * 8 +
    cfg.interruptQueueCapacity * 20 +
    cfg.maxTasks * 80 +
    cfg.maxRouterServices * 16 +
    cfg.maxChannels * 16 +
    512 + // FB_CONF_LOG_BUFFER_SIZE
    cfg.debugPacketSize +
    cfg.maxBreakpoints * 4;
  assert.ok(nonJitStaticBytes <= 21_504, `Non-JIT core static bytes ${nonJitStaticBytes} > 21,504`);

  assert.equal(cfg.jitNumBuffers * (1 + cfg.jitMaxInboundChainsPerBank), 99);
  const jitExtBytes =
    cfg.jitCacheBytes +
    cfg.jitNumBuffers * (1 + cfg.jitMaxInboundChainsPerBank) +
    cfg.jitNumBuffers * cfg.jitBankEntryCapacity * 2 +
    cfg.jitHistoryCapacity * 8;
  assert.ok(nonJitStaticBytes + jitExtBytes <= 32_768, `Total with JIT ${nonJitStaticBytes + jitExtBytes} > 32,768`);
});
