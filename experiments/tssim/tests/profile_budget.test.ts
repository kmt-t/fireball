import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import {
  DEFAULT_CONFIG_PATH, MINIMAL_CONFIG_PATH, PC_MAX_CONFIG_PATH, STANDARD_CONFIG_PATH,
  composeRamBudget, planVmmio, estimateRam, estimateRom, loadProfileConfig, loadSystemConfig,
  validateProfileConfig, validateSystemConfig,
} from "../src/tier1_core/config.ts";

test("TEST-CFG-23: one geometry check for all presets, independent of executable slot width", () => {
  for (const [file, arena, cache, slots, output, operations] of [
    [MINIMAL_CONFIG_PATH, 4096, 4096, 12, 512, 32],
    [STANDARD_CONFIG_PATH, 8192, 8192, 72, 1536, 64],
    [PC_MAX_CONFIG_PATH, 16777216, 4194304, 12288, 65536, 1024],
  ] as const) {
    const cfg = loadProfileConfig(file);
    const { jit } = estimateRam(cfg);
    assert.equal(planVmmio(cfg).tlbBytes, 96);
    assert.ok(jit);
    assert.equal(cfg.runtimeArenaBytes, arena);
    assert.equal(cfg.maxTraceInstructions, operations);
    assert.equal(jit.slots, slots);
    assert.equal(jit.referenceStates, slots + 4);
    assert.equal(jit.exitKeys, 2 * slots);
    assert.equal(jit.workspaceBytes, output);
    assert.equal(jit.cacheBytes, cache);
    assert.equal(cfg.jitCommonCodeBytes! + 3 * cfg.jitBankSize!, cache);
    assert.throws(() => validateProfileConfig({ ...cfg, jitBankEntryCapacity: 0 }));
    assert.throws(() => validateProfileConfig({ ...cfg, jitBankEntryCapacity: Number.MAX_SAFE_INTEGER }));
    assert.throws(() => validateProfileConfig({ ...cfg, jitBankSize: cfg.jitBankSize! + 1 }), /must equal/);
    assert.throws(() => validateProfileConfig({ ...cfg, jitCachePageSize: 1024,
      jitCacheBytes: cache + 1024, jitCommonCodeBytes: cfg.jitCommonCodeBytes! + 1024 }), /4 KiB/);
    const off = { ...cfg, features: { ...cfg.features, enableJit: false }, jitCacheBytes: 1 };
    assert.equal(estimateRam(validateSystemConfig(off)).jit, undefined);
  }
});

test("TEST-CFG-24: Standard applies 64 KiB including stacks, with no Minimal static cap", () => {
  const cfg = loadSystemConfig(STANDARD_CONFIG_PATH);
  const subtotal = estimateRam(cfg);
  assert.equal(subtotal.staticBytes, 22284);
  assert.equal(subtotal.limits.staticBytes, null);
  assert.equal(subtotal.accountedBytes, 40303);
  assert.equal(subtotal.remainingBytes, 25233);
  assert.equal(subtotal.status, "incomplete");
  const jit = { descriptorBytes: 32, managementBytes: 128, workspaceBytes: 2304 };
  const coreExtraBytes = 8192 + 25233 - 72 * 32 - 128 - 768;
  const exact = estimateRam(cfg, { coreExtraBytes, jit });
  assert.equal(exact.remainingBytes, 0);
  assert.equal(exact.status, "within");
  assert.equal(estimateRam(cfg, { coreExtraBytes: coreExtraBytes + 1, jit }).status, "over");
  assert.throws(() => estimateRam(cfg, { coreExtraBytes: 8191 }), /stacks/);
  const tooLarge = { ...cfg, runtimeArenaBytes: 8192 + 25233 + 1 };
  assert.equal(estimateRam(tooLarge).status, "over");
  assert.throws(() => validateSystemConfig(tooLarge), /RAM subtotal/);
  const small = loadSystemConfig(MINIMAL_CONFIG_PATH);
  assert.equal(composeRamBudget(small, 21505).status, "over");
  for (const [config, cap] of [[small, 98304], [cfg, 131072]] as const) {
    assert.equal(estimateRom(config, cap).status, "incomplete");
    assert.equal(estimateRom(config, cap, true).status, "within");
    assert.equal(estimateRom(config, cap + 1).status, "over");
  }
});

test("TEST-CFG-25: PC Max reserves wide keys and has no implicit host budget", () => {
  const cfg = loadProfileConfig(PC_MAX_CONFIG_PATH);
  assert.equal(cfg.profileName, "pc-max");
  const projection = estimateRam(cfg, { coreExtraBytes: 8192 });
  assert.equal(projection.remainingBytes, null);
  assert.equal(projection.status, "incomplete");
  assert.equal(projection.jit?.inboundBytes, 195);
  assert.equal(estimateRom(cfg, 1_000_000, true).status, "incomplete");
  assert.equal(loadSystemConfig(PC_MAX_CONFIG_PATH).jitBankEntryCapacity, 4096);
  const sys = createSystem({ configPath: PC_MAX_CONFIG_PATH, mode: "interpreter" });
  assert.ok(!sys.jit);
  sys.destroy();
  const legacy = loadSystemConfig(DEFAULT_CONFIG_PATH);
  assert.equal(estimateRam(legacy).accountedBytes, 18188);
  const spec = loadSystemConfig(path.resolve(import.meta.dirname, "../config/core_spec.json"));
  assert.equal(spec.profileName, "core-spec-host");
  assert.equal(estimateRam(spec).remainingBytes, null);
  assert.equal(estimateRam(spec, { coreExtraBytes: 0 }).status, "incomplete");
});

test("TEST-CFG-26: each field widens independently at its own boundary", async () => {
  const { jitLayout, requireJitConfig } = await import("../src/tier1_core/config.ts");
  const cfg = requireJitConfig(loadSystemConfig(STANDARD_CONFIG_PATH));
  for (const n of [255, 256, 65535]) {
    const l = jitLayout({ ...cfg, maxTraceInstructions: n, jitMaxInboundChainsPerBank: n });
    const width = n === 255 ? 1 : 2;
    assert.deepEqual([l.operationBytes, l.countBytes], [width, width]);
    assert.equal(l.referenceBytes, 1);
  }
  for (const [entries, key, ref] of [[42, 1, 1], [43, 2, 1], [84, 2, 1], [85, 2, 2]]) {
    const l = jitLayout({ ...cfg, jitBankEntryCapacity: entries! });
    assert.deepEqual([l.keyBytes, l.referenceBytes], [key, ref]);
  }
  const pc = requireJitConfig(loadSystemConfig(PC_MAX_CONFIG_PATH));
  const l = jitLayout(pc);
  assert.deepEqual([l.operandBytes, l.stackBytes, l.operationBytes, l.countBytes], [2, 2, 2, 1]);
  for (const key of ["maxTraceInstructions", "operandStackWords", "jitHotThreshold",
    "jitMaxInboundChainsPerBank", "jitBankEntryCapacity"]) {
    assert.throws(() => requireJitConfig({ ...cfg, [key]: 65536 }), /u16/);
  }
});

test("TEST-CFG-24: diagnostic RAM and ROM follow the selected sinks and debugger independently", async () => {
  const { diagnosticRam } = await import("../src/tier1_core/config.ts");
  const cfg = loadSystemConfig(MINIMAL_CONFIG_PATH);
  // Independent expected deltas. A ring and profiler share one stack of 33 IDs.
  const ram = [0, 288, 2180, 2468, 132, 420, 2180, 2468];
  const rom = [0, 3, 12, 15, 18, 21, 23, 26];
  for (let mask = 0; mask < 8; mask++) {
    const features = { enableJit: false, enableDebugger: !!(mask & 1),
      enableObservability: !!(mask & 2), enableProfiler: !!(mask & 4) };
    const active = validateSystemConfig({ ...cfg, features });
    assert.equal(diagnosticRam(active).total, ram[mask]);
    assert.equal(estimateRam(active).staticBytes, 16140 + ram[mask]!);
    const baseBytes = 98304 - rom[mask]!;
    const sections = { baseBytes, debugger: 3, events: 7, ring: 5, profiler: 11 };
    assert.equal(estimateRom(active, sections, true).status, "within");
    assert.equal(estimateRom(active, sections, true).remainingBytes, 0);
    assert.equal(estimateRom(active, { ...sections, baseBytes: baseBytes + 1 }, true).status, "over");
    assert.equal(estimateRom(active, { baseBytes }, true).status, mask ? "incomplete" : "within");
    assert.equal(estimateRom(active, { baseBytes: 98305 }).status, "over");
  }
  const profiled = { ...cfg, features: { ...cfg.features, enableProfiler: true } };
  assert.equal(estimateRom(profiled, { baseBytes: 1, profiler: 0 }, true).status, "incomplete");
  assert.equal(estimateRom(profiled, { baseBytes: 1, profiler: 0, events: 0 }, true).status, "within");
  assert.throws(() => estimateRom(profiled, { baseBytes: 1, profiler: -1 }), /ROM dimensions/);
  assert.throws(() => validateSystemConfig({ ...cfg, observabilityRingCapacity: 256,
    features: { ...cfg.features, enableObservability: true } }), /static bytes/);
  assert.equal(estimateRam({ ...cfg, observabilityRingCapacity: 256 }).staticBytes, 16140);
});
