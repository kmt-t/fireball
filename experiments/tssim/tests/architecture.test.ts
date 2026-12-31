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

test("TEST-CFG-21: RAM budget separates core static bytes from the physical peak", async () => {
  const { DEFAULT_SYSTEM_CONFIG: cfg, planVmmio, estimateRam } = await import("../src/tier1_core/config.ts");
  assert.equal(cfg.operandStackWords * 4, 512); // FB_CONF_INTERP_OPSTACK_SIZE
  assert.equal(cfg.localStackWords * 4, 512); // FB_CONF_INTERP_LOCALSTACK_SIZE
  assert.equal(cfg.maxCallDepth, 32); // FB_CONF_MAX_NESTING_DEPTH
  assert.equal(cfg.loopBackedgeYieldThreshold, 64); // FB_CONF_INTERPRETER_YIELD_THRESHOLD
  assert.equal(cfg.maxHalBuffers * cfg.halBufferSize, 1024); // 4 * 256
  assert.equal(cfg.maxBreakpoints, 8); // FB_CONF_DEBUG_MAX_BREAKPOINTS
  assert.equal(cfg.jitCacheBytes, 8192); // FB_CONF_JIT_CACHE_SIZE
  assert.equal(cfg.jitCommonCodeBytes, 2048); // FB_CONF_JIT_COMMON_CODE_SIZE

  const nonJitStaticBytes =
    428 + // SHM offsets, nine nodes and four binding indices (RamBudget.offset_budget)
    Math.ceil(cfg.maxLoanIds / 32) * 4 + 4 + // shared bitmap and aligned scan position
    3 * 4 + 8 * (8 + 2) + // default task/device/poll bitmaps and eight timer slots
    cfg.maxGuestVms * (planVmmio(cfg).pteBytes + 8 * 12) +
    cfg.maxGuestVms * (cfg.operandStackWords + cfg.localStackWords) * 4 +
    cfg.maxGuestVms * 160 + // execution_context (conservative upper bound for 64-bit host layout; ARMv8-M TBD)
    cfg.maxGuestVms * (128 + 8) + // 32 one-word frames and stack overhead
    cfg.maxHalBuffers * cfg.halBufferSize +
    cfg.hostHeapBytes +
    cfg.memoryPoolSize + // includes padded VM partitions, SHM and free pool
    cfg.maxGuestVms * Math.ceil(cfg.runtimeArenaBytes / 8) * 8 +
    cfg.interruptQueueCapacity * 20 +
    cfg.maxTasks * 80 +
    cfg.maxRouterServices * 16 +
    cfg.maxChannels * 16 +
    512; // FB_CONF_LOG_BUFFER_SIZE
  assert.equal(cfg.features.enableObservability || cfg.features.enableProfiler, false);
  assert.equal(cfg.features.enableDebugger, false);
  assert.ok(nonJitStaticBytes <= 21_504, `Non-JIT core static bytes ${nonJitStaticBytes} > 21,504`);

  const core = estimateRam(cfg);
  assert.equal(core.staticBytes, nonJitStaticBytes);
  assert.equal(estimateRam({ ...cfg, logBufferSize: 1024 }).staticBytes, nonJitStaticBytes + 512);
  assert.equal(core.accountedBytes, 18188);
  assert.equal(core.jit, undefined);
  assert.equal(core.status, "incomplete");
  assert.equal(estimateRam(cfg, { coreExtraBytes: 14580 }).status, "within");

  const active = { ...cfg, features: { ...cfg.features, enableJit: true } };
  const partial = estimateRam(active);
  assert.equal(partial.jit?.slots, 72);
  assert.equal(partial.jit?.inboundBytes, 99);
  assert.equal(partial.accountedBytes, 28015);
  assert.equal(partial.remainingBytes, 4753);
  assert.equal(partial.status, "incomplete");
  // Synthetic dimensions exercise the inequality independently of the target ABI.
  const { wasmWorkspace } = await import("../src/tier3_plugins/jit/jit_compiler.ts");
  const { requireJitConfig } = await import("../src/tier1_core/config.ts");
  const jit = { descriptorBytes: 8, managementBytes: 100,
    ...wasmWorkspace(requireJitConfig(active), 128, 256) };
  assert.equal(jit.workspaceBytes, 1920);
  assert.throws(() => estimateRam(active, { jit: { ...jit, workspaceBytes: 1535 } }), /combined output/);
  assert.equal(estimateRam(cfg, { jit, coreExtraBytes: 14580 }).status, "within");
  assert.equal(estimateRam(active, { jit }).status, "incomplete");
  assert.equal(estimateRam(active, { coreExtraBytes: 4754 }).status, "over");
  const exact = estimateRam(active, { jit, coreExtraBytes: 3693 });
  assert.equal(exact.jit?.residentBytes, 8967);
  assert.equal(exact.remainingBytes, 0);
  assert.equal(exact.status, "within");
  const over = estimateRam(active, { jit, coreExtraBytes: 3694 });
  assert.equal(over.remainingBytes, -1);
  assert.equal(over.status, "over");
  for (const descriptorBytes of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => estimateRam(active, { jit: { ...jit, descriptorBytes } }), /RAM dimensions/);
  }
});

test("TEST-CFG-22: Minimal keeps the 32 KiB gate and separates simulator and target subtotals", async () => {
  const { MINIMAL_CONFIG_PATH, loadSystemConfig, planTaskHeaps, estimateRam, composeRamBudget,
    requireJitConfig, validateSystemConfig } = await import("../src/tier1_core/config.ts");
  const { compilerWorkspace } = await import("../src/tier3_plugins/jit/trace_resources.ts");
  const cfg = requireJitConfig(loadSystemConfig(MINIMAL_CONFIG_PATH));
  assert.equal(cfg.profileName, "embedded-minimal");
  assert.equal(cfg.runtimeArenaBytes, 4096);
  assert.equal(cfg.shmPoolBytes, 1024);
  assert.equal(planTaskHeaps(cfg).reservedBytes, 1024);
  assert.equal(planTaskHeaps(cfg).remainingBytes, 0);
  assert.deepEqual([cfg.jitCommonCodeBytes, cfg.jitNumBuffers, cfg.jitBankSize, cfg.jitCacheBytes],
    [1024, 3, 1024, 4096]);
  assert.deepEqual([cfg.jitMaxBodyBytes, cfg.maxTraceInstructions, cfg.jitHotThreshold], [512, 32, 2]);
  const partial = estimateRam(cfg);
  assert.equal(partial.staticBytes, 16140);
  assert.equal(partial.accountedBytes, 28967);
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.jit?.slots, 12);
  assert.equal(partial.jit?.inboundBytes, 27);
  assert.throws(() => estimateRam(cfg, { coreExtraBytes: 8191 }), /stacks/);
  validateSystemConfig({ ...cfg, jitCachePageSize: 1024 });
  assert.throws(() => validateSystemConfig({ ...cfg, jitCachePageSize: 1024,
    jitCommonCodeBytes: 2048, jitCacheBytes: 5120 }), /4 KiB/);
  assert.throws(() => validateSystemConfig({ ...cfg, jitCacheBytes: 4097, jitCommonCodeBytes: 1025 }), /multiple/);
  assert.throws(() => validateSystemConfig({ ...cfg, jitCacheBytes: 8192, jitCommonCodeBytes: 2048,
    jitBankSize: 2048 }), /RAM subtotal/);
  assert.throws(() => validateSystemConfig({ ...cfg, runtimeArenaBytes: 10240 }), /static bytes/);

  // Native design targets, independent of the simulator's core accounting.
  const core = 17924;
  const forms = [{ operations: 0, relocations: 0 }, { operations: 1, relocations: 1 },
    { operations: 6, relocations: 6 }];
  const workspace = compilerWorkspace(cfg, forms, 1, 8, 256, 512);
  assert.deepEqual(workspace, { relocationCapacity: 33, workspaceBytes: 1544 });
  const target = (records: number, extra = 0) => composeRamBudget(cfg, core, {
    coreExtraBytes: 8192 + extra,
    jit: { descriptorBytes: 32, managementBytes: 128,
      workspaceBytes: compilerWorkspace(cfg, [], records, 8, 256, 512).workspaceBytes },
  });
  const example = target(workspace.relocationCapacity);
  assert.equal(example.jit?.residentBytes, 4635);
  assert.equal(example.accountedBytes, 32295);
  assert.equal(example.remainingBytes, 473);
  assert.equal(target(33, 473).status, "within");
  assert.equal(target(33, 474).status, "over");
  assert.equal(target(92).remainingBytes, 1);
  assert.equal(target(93).remainingBytes, -7);
  const off = { ...cfg, features: { ...cfg.features, enableJit: false } };
  assert.equal(composeRamBudget(off, core, { coreExtraBytes: 8192 }).accountedBytes, 26116);
});
