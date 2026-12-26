import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * Configuration loader aligned with docs/components/tier1_core/system_config.md ({META_ConfigurableSystem})
 * and docs/requires/requirement_list.md ({GLOBAL_StrictMemoryLimit}: static <= 21KB / RAM 32KB).
 *
 * Loads external JSON configuration files (`config/default.json` by default, or `FIREBALL_CONFIG` env var /
 * explicit `configPath`), parses strictly from `unknown` with zero `any`, and validates all invariants.
 */
export interface FeatureFlags {
  readonly enableJit: boolean;
  readonly enableDebugger: boolean;
  readonly enableObservability: boolean;
  readonly enableProfiler: boolean;
}

export interface AllowedAddressRange {
  readonly base: number;
  readonly size: number;
}

export interface RoleMatrixEdge {
  readonly sender: string;
  readonly target: string;
}

export interface SystemConfig {
  readonly profileName: string;
  readonly features: FeatureFlags;
  readonly maxTasks: number;
  readonly maxChannels: number;
  readonly maxConsecutiveHandoffs: number;
  readonly interruptQueueCapacity: number;
  readonly maxRouterServices: number;
  readonly maxKvPairsPerMessage: number;
  readonly routerRoleMatrix: readonly RoleMatrixEdge[];
  readonly maxShmBlocks: number;
  readonly shmPoolBytes: number;
  readonly maxShmPages: number;
  readonly runtimeArenaBytes: number;
  readonly taskHeapSizes: readonly number[];
  readonly kernelHeapSize: number;
  readonly subsysHeapSize: number;
  readonly memoryPoolSize: number;
  readonly guestRamBase: number; // physical-target layout constant (ARMv8-M)
  readonly guestRamSize: number;
  readonly maxGuestVms: number;
  readonly hostHeapBytes: number;
  readonly maxHostAllocs: number;
  readonly maxHostCalls: number;
  readonly maxHalBuffers: number;
  readonly halBufferSize: number;
  readonly maxHalPollables: number;
  readonly maxHalInterfaces: number;
  readonly logBufferSize: number;
  readonly logDictMaxEntries: number;
  readonly logMaxArguments: number;
  readonly logMaxRecordSize: number;
  readonly observabilityRingCapacity: number;
  readonly maxProfilerEntries: number;
  readonly retryBackoffMs: number;
  readonly retryMaxAttempts: number;
  readonly timerIdlePollSliceNs: number;
  readonly taskSliceLogThresholdNs: number;
  readonly maxModules: number;
  readonly maxFunctions: number;
  readonly maxTypes: number;
  readonly maxImports: number;
  readonly maxGlobals: number;
  readonly maxTables: number;
  readonly maxMemories: number;
  readonly maxElements: number;
  readonly maxDataSegments: number;
  readonly maxLocals: number;
  readonly maxFunctionArguments: number;
  readonly maxValueStack: number;
  readonly maxLinearMemoryPages: number;
  readonly operandStackWords: number;
  readonly localStackWords: number;
  readonly loopBackedgeYieldThreshold: number;
  readonly maxNestingDepth: number;
  readonly maxCallDepth: number;
  readonly annotationPoolBytesPerBodyByte: number;
  readonly maxBreakpoints: number;
  readonly maxAssertions: number;
  readonly debugPacketSize: number;
  readonly vmmioMaxPtes: number;
  readonly vmmioMaxRegions: number;
  readonly vmmioAllowedAddrs: readonly AllowedAddressRange[];
  readonly vmmioTlbEntries: number;
  readonly vmmioVirqBase: number;
  readonly vmmioVirqPageSize: number;
  readonly vsocPassthroughBase: number; // physical-target layout constant (ARMv8-M)
  readonly virqCategoryCount: number;
  readonly virqMaxNodes: number;
  readonly virqMaxSources: number;
  readonly jitCacheBytes: number;
  readonly jitCommonCodeBytes: number;
  readonly jitBankSize: number;
  readonly jitCachePageSize: number;
  readonly jitNumBuffers: number;
  readonly jitBankEntryCapacity: number;
  readonly jitMaxInboundChainsPerBank: number;
  readonly jitInboundBuckets: number;
  readonly jitHistoryCapacity: number;
  readonly jitMaxBodyBytes: number;
  readonly jitCardShift: number;
  readonly jitAgingStepUnits: number;
  readonly jitAgingStepScanBytes: number;
  readonly jitHotThreshold: number;
  readonly maxTraceInstructions: number;
}

export const DEFAULT_CONFIG_PATH = path.resolve(import.meta.dirname, "../../config/default.json");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readInt(obj: Record<string, unknown>, key: string, min = 0): number {
  const v = obj[key];
  assert.ok(typeof v === "number" && Number.isInteger(v) && v >= min, `Invalid config integer '${key}': ${String(v)}`);
  return v;
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  assert.ok(typeof v === "string" && v.length > 0, `Invalid config string '${key}'`);
  return v;
}

function readBool(obj: Record<string, unknown>, key: string): boolean {
  const v = obj[key];
  assert.ok(typeof v === "boolean", `Invalid config boolean '${key}': ${String(v)}`);
  return v;
}

function readIntArray(obj: Record<string, unknown>, key: string, fallback: readonly number[]): number[] {
  const v = obj[key];
  if (v === undefined) return [...fallback];
  assert.ok(Array.isArray(v) && v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 0), `Invalid int array '${key}'`);
  return v as number[];
}

function readAllowedAddrs(obj: Record<string, unknown>, key: string): AllowedAddressRange[] {
  const v = obj[key];
  if (v === undefined) return [];
  assert.ok(Array.isArray(v), `Invalid range array '${key}'`);
  return v.map((item) => {
    assert.ok(isRecord(item), `Invalid range entry in '${key}'`);
    return { base: readInt(item, "base", 0), size: readInt(item, "size", 0) };
  });
}

function readRoleMatrix(obj: Record<string, unknown>, key: string): RoleMatrixEdge[] {
  const v = obj[key];
  if (v === undefined) return [];
  assert.ok(Array.isArray(v), `Invalid role matrix '${key}'`);
  return v.map((item) => {
    assert.ok(isRecord(item), `Invalid edge in '${key}'`);
    return { sender: readStr(item, "sender"), target: readStr(item, "target") };
  });
}

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

/** VM order is fixed. The usable interval excludes trailing alignment padding. */
export function planTaskHeaps(cfg: SystemConfig) {
  const base = 0x1000_0000;
  assert.ok(cfg.maxGuestVms > 0 && cfg.taskHeapSizes.length === cfg.maxGuestVms,
    "Expected one task heap per VM slot");
  let reservedBytes = 0;
  const slots = Array.from(cfg.taskHeapSizes, sizeBytes => {
    assert.ok(Number.isSafeInteger(sizeBytes) && sizeBytes > 0, "Invalid task heap size");
    const baseAddress = base + reservedBytes;
    reservedBytes += Math.ceil(sizeBytes / 8) * 8;
    assert.ok(base + reservedBytes <= 0x2000_0000, "Task heaps overlap the SHM window");
    return { baseAddress, sizeBytes };
  });
  const remainingBytes = cfg.memoryPoolSize - reservedBytes - cfg.shmPoolBytes;
  assert.ok(Number.isSafeInteger(cfg.shmPoolBytes) && cfg.shmPoolBytes >= 0 &&
    Number.isSafeInteger(cfg.memoryPoolSize) && cfg.memoryPoolSize <= 0xffff_ffff &&
    remainingBytes >= 0, "Task heaps and SHM exceed memoryPoolSize");
  return { slots, reservedBytes, remainingBytes };
}

export function runtimeArenaStride(cfg: SystemConfig): number {
  return Math.ceil(cfg.runtimeArenaBytes / 8) * 8;
}

export function validateSystemConfig(cfg: SystemConfig): SystemConfig {
  assert.ok(Number.isInteger(cfg.maxTasks) && cfg.maxTasks >= 1 && cfg.maxTasks <= 254, "FB_CONF_MAX_TASKS must be 1..254");
  assert.ok(isPowerOfTwo(cfg.vmmioTlbEntries), "FB_CONF_VMMIO_TLB_ENTRIES must be a power of 2");
  assert.ok(isPowerOfTwo(cfg.logBufferSize), "FB_CONF_LOG_BUFFER_SIZE must be a power of 2");
  assert.ok(isPowerOfTwo(cfg.observabilityRingCapacity), "observabilityRingCapacity must be a power of 2");
  assert.ok(cfg.maxShmPages >= 1 && cfg.maxShmPages <= 32, "FB_CONF_MAX_SHM_PAGES must be 1..32");
  assert.ok(
    cfg.operandStackWords >= cfg.maxValueStack * 2,
    "FB_CONF_INTERP_OPSTACK_SIZE words must be >= 2 * FB_CONF_MAX_VALUE_STACK",
  );
  assert.ok(
    cfg.jitCacheBytes === cfg.jitCommonCodeBytes + cfg.jitNumBuffers * cfg.jitBankSize,
    "FB_CONF_JIT_CACHE_SIZE must equal common + numBuffers * bankSize",
  );
  assert.ok(
    cfg.jitCachePageSize > 0 && cfg.jitCacheBytes % cfg.jitCachePageSize === 0,
    "FB_CONF_JIT_CACHE_SIZE must be a multiple of FB_CONF_JIT_CACHE_PAGE_SIZE",
  );
  assert.ok(
    cfg.logMaxRecordSize === 4 + 4 * cfg.logMaxArguments,
    "FB_CONF_LOG_MAX_RECORD_SIZE must equal 4 + 4 * FB_CONF_LOG_MAX_ARGUMENTS",
  );
  assert.ok(
    cfg.virqMaxNodes === 1 + cfg.virqCategoryCount + cfg.maxHalInterfaces,
    "FB_CONF_VIRQ_MAX_NODES must equal 1 + virqCategoryCount + maxHalInterfaces",
  );
  assert.ok(
    cfg.virqMaxSources === 3 + cfg.maxHalInterfaces,
    "FB_CONF_VIRQ_MAX_SOURCES must equal 3 + maxHalInterfaces",
  );
  assert.ok(
    !(cfg.features.enableJit && cfg.features.enableDebugger),
    "{DebuggerInterpreterComposition}: enableJit and enableDebugger are mutually exclusive",
  );
  assert.ok(Number.isSafeInteger(cfg.runtimeArenaBytes) && cfg.runtimeArenaBytes >= 64 &&
    cfg.maxGuestVms * runtimeArenaStride(cfg) <= 0xffff_ffff, "Invalid runtime arena capacity");
  const heaps = planTaskHeaps(cfg);
  if (cfg.profileName === "embedded-default") {
    const nonJitStaticBytes =
      cfg.maxGuestVms * (
        cfg.operandStackWords * 4 + cfg.localStackWords * 4 +
        160 + cfg.maxCallDepth * 48 + 8
      ) +
      cfg.maxHalBuffers * cfg.halBufferSize +
      cfg.hostHeapBytes +
      heaps.reservedBytes + heaps.remainingBytes +
      cfg.maxGuestVms * runtimeArenaStride(cfg) +
      cfg.shmPoolBytes +
      cfg.interruptQueueCapacity * 20 +
      cfg.maxTasks * 80 + // RamBudget.Kernel.tcbBytes, Cortex-M33 candidate
      cfg.maxRouterServices * 16 +
      cfg.maxChannels * 16 +
      512 +
      cfg.debugPacketSize +
      cfg.maxBreakpoints * 4;
    const jitExtBytes =
      cfg.jitCacheBytes +
      cfg.jitInboundBuckets +
      cfg.jitNumBuffers * cfg.jitBankEntryCapacity * 3 +
      cfg.jitHistoryCapacity * 8;
    assert.ok(nonJitStaticBytes <= 21_504, `Non-JIT core static bytes ${nonJitStaticBytes} > 21,504`);
    assert.ok(nonJitStaticBytes + jitExtBytes <= 32_768, `Total with JIT ${nonJitStaticBytes + jitExtBytes} > 32,768`);
  }
  return cfg;
}

function parseJitAndVmmioConfig(raw: Record<string, unknown>) {
  return {
    vmmioMaxPtes: readInt(raw, "vmmioMaxPtes", 1),
    vmmioMaxRegions: readInt(raw, "vmmioMaxRegions", 1),
    vmmioAllowedAddrs: readAllowedAddrs(raw, "vmmioAllowedAddrs"),
    vmmioTlbEntries: readInt(raw, "vmmioTlbEntries", 1),
    vmmioVirqBase: readInt(raw, "vmmioVirqBase", 0),
    vmmioVirqPageSize: readInt(raw, "vmmioVirqPageSize", 4096),
    vsocPassthroughBase: readInt(raw, "vsocPassthroughBase", 0),
    virqCategoryCount: readInt(raw, "virqCategoryCount", 1),
    virqMaxNodes: readInt(raw, "virqMaxNodes", 1),
    virqMaxSources: readInt(raw, "virqMaxSources", 1),
    jitCacheBytes: readInt(raw, "jitCacheBytes", 0),
    jitCommonCodeBytes: readInt(raw, "jitCommonCodeBytes", 0),
    jitBankSize: readInt(raw, "jitBankSize", 0),
    jitCachePageSize: readInt(raw, "jitCachePageSize", 1),
    jitNumBuffers: readInt(raw, "jitNumBuffers", 1),
    jitBankEntryCapacity: readInt(raw, "jitBankEntryCapacity", 1),
    jitMaxInboundChainsPerBank: readInt(raw, "jitMaxInboundChainsPerBank", 0),
    jitInboundBuckets: readInt(raw, "jitInboundBuckets", 1),
    jitHistoryCapacity: readInt(raw, "jitHistoryCapacity", 1),
    jitMaxBodyBytes: readInt(raw, "jitMaxBodyBytes", 1),
    jitCardShift: readInt(raw, "jitCardShift", 0),
    jitAgingStepUnits: readInt(raw, "jitAgingStepUnits", 0),
    jitAgingStepScanBytes: readInt(raw, "jitAgingStepScanBytes", 1),
    jitHotThreshold: readInt(raw, "jitHotThreshold", 1),
    maxTraceInstructions: readInt(raw, "maxTraceInstructions", 1),
  };
}

export function parseSystemConfig(raw: unknown): SystemConfig {
  assert.ok(isRecord(raw), "SystemConfig JSON root must be an object");
  const featRaw = raw["features"];
  assert.ok(isRecord(featRaw), "SystemConfig missing 'features' object");
  const cfg: SystemConfig = {
    profileName: readStr(raw, "profileName"),
    features: {
      enableJit: readBool(featRaw, "enableJit"),
      enableDebugger: readBool(featRaw, "enableDebugger"),
      enableObservability: readBool(featRaw, "enableObservability"),
      enableProfiler: readBool(featRaw, "enableProfiler"),
    },
    maxTasks: readInt(raw, "maxTasks", 1),
    maxChannels: readInt(raw, "maxChannels", 1),
    maxConsecutiveHandoffs: readInt(raw, "maxConsecutiveHandoffs", 1),
    interruptQueueCapacity: readInt(raw, "interruptQueueCapacity", 1),
    maxRouterServices: readInt(raw, "maxRouterServices", 1),
    maxKvPairsPerMessage: readInt(raw, "maxKvPairsPerMessage", 1),
    routerRoleMatrix: readRoleMatrix(raw, "routerRoleMatrix"),
    maxShmBlocks: readInt(raw, "maxShmBlocks", 1),
    shmPoolBytes: readInt(raw, "shmPoolBytes", 0),
    maxShmPages: readInt(raw, "maxShmPages", 1),
    runtimeArenaBytes: readInt(raw, "runtimeArenaBytes", 64),
    taskHeapSizes: readIntArray(raw, "taskHeapSizes", []),
    kernelHeapSize: readInt(raw, "kernelHeapSize", 0),
    subsysHeapSize: readInt(raw, "subsysHeapSize", 0),
    memoryPoolSize: readInt(raw, "memoryPoolSize", 0),
    guestRamBase: readInt(raw, "guestRamBase", 0),
    guestRamSize: readInt(raw, "guestRamSize", 0),
    maxGuestVms: readInt(raw, "maxGuestVms", 1),
    hostHeapBytes: readInt(raw, "hostHeapBytes", 0),
    maxHostAllocs: readInt(raw, "maxHostAllocs", 1),
    maxHostCalls: readInt(raw, "maxHostCalls", 1),
    maxHalBuffers: readInt(raw, "maxHalBuffers", 1),
    halBufferSize: readInt(raw, "halBufferSize", 1),
    maxHalPollables: readInt(raw, "maxHalPollables", 1),
    maxHalInterfaces: readInt(raw, "maxHalInterfaces", 1),
    logBufferSize: readInt(raw, "logBufferSize", 1),
    logDictMaxEntries: readInt(raw, "logDictMaxEntries", 1),
    logMaxArguments: readInt(raw, "logMaxArguments", 1),
    logMaxRecordSize: readInt(raw, "logMaxRecordSize", 4),
    observabilityRingCapacity: readInt(raw, "observabilityRingCapacity", 1),
    maxProfilerEntries: readInt(raw, "maxProfilerEntries", 1),
    retryBackoffMs: readInt(raw, "retryBackoffMs", 0),
    retryMaxAttempts: readInt(raw, "retryMaxAttempts", 0),
    timerIdlePollSliceNs: readInt(raw, "timerIdlePollSliceNs", 1),
    taskSliceLogThresholdNs: readInt(raw, "taskSliceLogThresholdNs", 1),
    maxModules: readInt(raw, "maxModules", 1),
    maxFunctions: readInt(raw, "maxFunctions", 1),
    maxTypes: readInt(raw, "maxTypes", 1),
    maxImports: readInt(raw, "maxImports", 0),
    maxGlobals: readInt(raw, "maxGlobals", 0),
    maxTables: readInt(raw, "maxTables", 0),
    maxMemories: readInt(raw, "maxMemories", 0),
    maxElements: readInt(raw, "maxElements", 0),
    maxDataSegments: readInt(raw, "maxDataSegments", 0),
    maxLocals: readInt(raw, "maxLocals", 0),
    maxFunctionArguments: readInt(raw, "maxFunctionArguments", 0),
    maxValueStack: readInt(raw, "maxValueStack", 1),
    maxLinearMemoryPages: readInt(raw, "maxLinearMemoryPages", 1),
    operandStackWords: readInt(raw, "operandStackWords", 1),
    localStackWords: readInt(raw, "localStackWords", 1),
    loopBackedgeYieldThreshold: readInt(raw, "loopBackedgeYieldThreshold", 1),
    maxNestingDepth: readInt(raw, "maxNestingDepth", 1),
    maxCallDepth: readInt(raw, "maxCallDepth", 1),
    annotationPoolBytesPerBodyByte: readInt(raw, "annotationPoolBytesPerBodyByte", 1),
    maxBreakpoints: readInt(raw, "maxBreakpoints", 1),
    maxAssertions: readInt(raw, "maxAssertions", 1),
    debugPacketSize: readInt(raw, "debugPacketSize", 16),
    ...parseJitAndVmmioConfig(raw),
  };
  return validateSystemConfig(cfg);
}

export function loadSystemConfig(configPath?: string): SystemConfig {
  const target = configPath ?? process.env["FIREBALL_CONFIG"] ?? DEFAULT_CONFIG_PATH;
  const parsed: unknown = JSON.parse(fs.readFileSync(target, "utf8"));
  return parseSystemConfig(parsed);
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = loadSystemConfig();

/** The plan owns each reservation. A numeric ID alone cannot claim one. */
export interface FixedTaskSlot { readonly id: number }

export function planTasks(config: SystemConfig, serviceCount: number) {
  if (!Number.isSafeInteger(serviceCount) || serviceCount < 0) throw new RangeError("Invalid service count");
  const ipc = config.maxChannels >= 32;
  const builtin = (ipc ? 3 : 0) + Number(config.features.enableDebugger);
  const count = builtin + serviceCount;
  if (count > config.maxTasks) throw new RangeError("Fixed tasks exceed maxTasks");
  const fixed = Array.from({ length: count }, (_, i) => Object.freeze({ id: config.maxTasks - i }));
  return {
    fixed,
    receivers: ipc ? { stdout: fixed[0]!, timer: fixed[1]!, control: fixed[2]! } : undefined,
    debuggerSlot: config.features.enableDebugger ? fixed[builtin - 1]! : undefined,
    services: fixed.slice(builtin),
  };
}
