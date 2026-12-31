import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import {
  DEFAULT_CONFIG_PATH, MINIMAL_CONFIG_PATH, PC_MAX_CONFIG_PATH, STANDARD_CONFIG_PATH,
  composeRamBudget, estimateRam, estimateRom, loadProfileConfig, loadSystemConfig,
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
  assert.equal(subtotal.staticBytes, 22608);
  assert.equal(subtotal.limits.staticBytes, null);
  assert.equal(subtotal.accountedBytes, 40627);
  assert.equal(subtotal.remainingBytes, 24909);
  assert.equal(subtotal.status, "incomplete");
  const jit = { descriptorBytes: 32, indexBytes: 4, managementBytes: 128, workspaceBytes: 2304 };
  const coreExtraBytes = 8192 + 24909 - 72 * 36 - 128 - 768;
  const exact = estimateRam(cfg, { coreExtraBytes, jit });
  assert.equal(exact.remainingBytes, 0);
  assert.equal(exact.status, "within");
  assert.equal(estimateRam(cfg, { coreExtraBytes: coreExtraBytes + 1, jit }).status, "over");
  assert.throws(() => estimateRam(cfg, { coreExtraBytes: 8191 }), /stacks/);
  const tooLarge = { ...cfg, runtimeArenaBytes: 32768 + 512 };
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

test("TEST-CFG-25: PC Max geometry is valid but the TS dispatcher cannot run it", () => {
  const cfg = loadProfileConfig(PC_MAX_CONFIG_PATH);
  assert.equal(cfg.profileName, "pc-max");
  const projection = estimateRam(cfg, { coreExtraBytes: 8192 });
  assert.equal(projection.remainingBytes, null);
  assert.equal(projection.status, "incomplete");
  assert.equal(projection.jit?.inboundBytes, undefined);
  assert.equal(estimateRom(cfg, 1_000_000, true).status, "incomplete");
  assert.throws(() => createSystem({ configPath: PC_MAX_CONFIG_PATH }), /dispatcher/);
  const sys = createSystem({ configPath: PC_MAX_CONFIG_PATH, mode: "interpreter" });
  assert.ok(!sys.jit);
  sys.destroy();
  const legacy = loadSystemConfig(DEFAULT_CONFIG_PATH);
  assert.equal(estimateRam(legacy).accountedBytes, 18512);
  const spec = loadSystemConfig(path.resolve(import.meta.dirname, "../config/core_spec.json"));
  assert.equal(spec.profileName, "core-spec-host");
  assert.equal(estimateRam(spec).remainingBytes, null);
  assert.equal(estimateRam(spec, { coreExtraBytes: 0 }).status, "incomplete");
});
