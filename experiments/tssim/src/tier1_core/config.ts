import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { IdBitmap } from "./id_bitmap.ts";
import { OffsetAllocator } from "./offset_allocator.ts";
import { LoanIds } from "./loan_ids.ts";
import { jitCacheLayout, jitWidth, jitSlotCount, assertPowerOfTwoU32, assertTaskCapacity, EVENT_RECORD_BYTES, FUNCTION_INDEX_NONE, globalLimitFits, typeLimitFits, isFloatMode, localLimitsFit, type FloatMode, type TaskId } from "./types.ts";

/**
 * Configuration loader aligned with docs/components/tier1_core/system_config.md ({META_ConfigurableSystem})
 * and docs/requires/requirement_list.md ({GLOBAL_StrictMemoryLimit} for Minimal).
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

const JIT_FIELDS = [
  "jitCacheBytes", "jitCommonCodeBytes", "jitBankSize", "jitCachePageSize", "jitNumBuffers",
  "jitBankEntryCapacity", "jitMaxInboundChainsPerBank", "jitMaxBodyBytes", "jitHotThreshold", "maxTraceInstructions",
] as const;

type JitSettings = Readonly<Record<typeof JIT_FIELDS[number], number>>;
export type JitSystemConfig = SystemConfig & JitSettings;

export interface SystemConfig extends Partial<JitSettings> {
  readonly profileName: string;
  readonly floatMode: FloatMode;
  readonly features: FeatureFlags;
  readonly maxTasks: number;
  readonly maxChannels: number;
  readonly reservedChannels: readonly number[];
  readonly maxConsecutiveHandoffs: number;
  readonly interruptQueueCapacity: number;
  readonly maxRouterServices: number;
  readonly routerRoleMatrix: readonly RoleMatrixEdge[];
  readonly maxShmBlocks: number;
  readonly maxLoanIds: number;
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
  readonly vmmioAllowedAddrs: readonly AllowedAddressRange[];
  readonly vsocPassthroughBase: number; // physical-target layout constant (ARMv8-M)
  readonly virqCategoryCount: number;
  readonly virqMaxNodes: number;
  readonly virqMaxSources: number;
}

export const STANDARD_CONFIG_PATH = path.resolve(import.meta.dirname, "../../config/standard.json");
export const PC_MAX_CONFIG_PATH = path.resolve(import.meta.dirname, "../../config/pc_max.json");
export const MINIMAL_CONFIG_PATH = path.resolve(import.meta.dirname, "../../config/minimal.json");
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

export const DEVICE_PAGE_BYTES = 4096;

export function concurrentShmBlocks(cfg: Pick<SystemConfig, "maxShmBlocks" | "shmPoolBytes">): number {
  return Math.min(cfg.maxShmBlocks, cfg.shmPoolBytes);
}

// 32-bit target: VPN tag, packed PTE and borrowed binding pointer.
export const TLB_RECORD_BYTES = 4 + 4 + 4;

export function tlbEntriesFor(ptes: number): number {
  assert.ok(Number.isInteger(ptes) && ptes >= 1 && ptes <= 2 ** 20, "invalid 20-bit VPN capacity");
  return 2 ** (32 - Math.clz32(ptes - 1));
}

/** Fireball.Tier2.AddressSpace.Stage3.Capacity: no RAM charge for unmapped gaps. */
export function planVmmio(cfg: Pick<SystemConfig, "shmPoolBytes" | "maxShmBlocks" | "maxShmPages" | "vsocPassthroughBase">) {
  const { shmPoolBytes: bytes, maxShmBlocks: blocks, maxShmPages, vsocPassthroughBase: base } = cfg;
  assert.ok(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 0xffff_ffff);
  assert.ok(Number.isInteger(base) && (base === 0 ||
    (base >= 0xf000_0000 && base <= 0xffff_f000 && base % DEVICE_PAGE_BYTES === 0)));
  const passthroughPages = Number(base !== 0); // TS platform exposes one optional page.
  assert.ok(Number.isInteger(blocks) && blocks >= 0 && blocks + 1 + passthroughPages <= 4096,
    "Stage 3 memory IDs exhausted");
  const k = concurrentShmBlocks(cfg);
  const shmPages = k === 0 ? 0 : k + Math.floor((bytes - k) / DEVICE_PAGE_BYTES);
  // With at most k-1 old blocks there are at most k gaps. A failed request
  // for n pages would leave at most n-1 pages in each of those gaps.
  const virtualPages = k === 0 ? 0 : shmPages + (k - 1) * (Math.ceil(bytes / DEVICE_PAGE_BYTES) - 1);
  assert.ok(Number.isInteger(maxShmPages) && maxShmPages >= 1 && maxShmPages <= 32 &&
    maxShmPages >= virtualPages, "FB_CONF_MAX_SHM_PAGES must cover contiguous SHM allocation within 1..32 pages");
  const ptes = 1 + shmPages + passthroughPages;
  const tlbEntries = tlbEntriesFor(ptes);
  return { shmPages, virtualPages, passthroughPages, ptes, pteBytes: 8 * ptes,
    tlbEntries, tlbBytes: TLB_RECORD_BYTES * tlbEntries };
}

export type ProfileLimits = Pick<SystemConfig, "maxModules" | "maxFunctions">;

export function validateProfileLimits({ maxModules, maxFunctions }: ProfileLimits): void {
  assert.ok(Number.isSafeInteger(maxModules) && maxModules > 0 &&
    Number.isSafeInteger(maxFunctions) && maxFunctions > 0 &&
    maxModules * maxFunctions <= 65536,
    "Profiler requires positive FB_CONF_MAX_MODULES × FB_CONF_MAX_FUNCTIONS <= 65536");
}

export function validateHalIds(maxInterfaces: number, maxPollables: number): void {
  // This resolver wires stdout, stdin and two clocks.
  assert.ok(Number.isInteger(maxInterfaces) && maxInterfaces >= 4 && maxInterfaces <= 255,
    "FB_CONF_HAL_MAX_DEVICES must be 4..255 for stdio");
  assert.ok(Number.isInteger(maxPollables) && maxPollables >= 1 && maxPollables <= 0xffff,
    "FB_CONF_HAL_MAX_POLLABLES must be 1..65535");
}

/** TEST-CFG-10: logical destinations are independent of the number of allowed senders.
 * Keep free preferred slots, then fill holes from the remaining channels in cyclic order. */
export function planIpcChannels(capacity: number, count: number, reserved: readonly number[], first = 0): number[] {
  assert.ok(Number.isSafeInteger(capacity) && capacity > 0, "Invalid channel capacity");
  assert.ok(Number.isSafeInteger(count) && count >= 0 && count <= capacity - reserved.length,
    "Insufficient IPC channels");
  assert.ok(Number.isInteger(first) && first >= 0 && first < capacity, "Invalid channel base");
  const taken = new Uint8Array(capacity);
  for (const id of reserved) {
    assert.ok(Number.isInteger(id) && id >= 0 && id < capacity && !taken[id], "Invalid channel reservation");
    taken[id] = 1;
  }
  const channels = new Array<number>(count);
  let next = (first + count) % capacity;
  for (let i = 0; i < count; ++i) {
    const preferred = (first + i) % capacity;
    if (!taken[preferred]) channels[i] = preferred;
    else {
      while (taken[next]) next = (next + 1) % capacity;
      channels[i] = next;
      next = (next + 1) % capacity;
    }
    taken[channels[i]!] = 1;
  }
  return channels;
}

function validateLogConfig(cfg: SystemConfig): void {
  // The shared dictionary includes the three-word task duration event.
  assert.ok(Number.isInteger(cfg.logMaxArguments) && cfg.logMaxArguments >= 3 && cfg.logMaxArguments <= 255,
    "FB_CONF_LOG_MAX_ARGUMENTS must cover the built-in dictionary and fit in one byte");
  assert.ok(cfg.logBufferSize >= cfg.logMaxRecordSize, "FB_CONF_LOG_BUFFER_SIZE must hold one record");
  assert.ok(
    cfg.logMaxRecordSize === 4 + 4 * cfg.logMaxArguments,
    "FB_CONF_LOG_MAX_RECORD_SIZE must equal 4 + 4 * FB_CONF_LOG_MAX_ARGUMENTS",
  );
}

// TEST-CFG-18: validate after merging overrides, before allocating either stack.
function validateInterpreterConfig(cfg: SystemConfig): void {
  assert.ok(isFloatMode(cfg.floatMode), "Invalid floatMode");
  assert.ok(typeLimitFits(cfg.maxTypes), "FB_CONF_MAX_TYPES must be an integer in 1..65535");
  assert.ok(globalLimitFits(cfg.maxGlobals), "maxGlobals must be an integer in 0..65535");
  assert.ok(localLimitsFit(cfg.maxLocals, cfg.maxFunctionArguments),
    "maxLocals and maxFunctionArguments must be nonnegative integers totaling at most 8192");
  const threshold = cfg.loopBackedgeYieldThreshold;
  assert.ok(Number.isInteger(threshold) && threshold > 0 && threshold <= 0xffff_ffff,
    "loopBackedgeYieldThreshold must be a positive u32");
  for (const key of ["operandStackWords", "localStackWords"] as const) {
    const words = cfg[key];
    assert.ok(Number.isInteger(words) && words > 0 && words <= 0x3fff_ffff,
      `${key} must be a positive word count representable in u32 bytes`);
  }
  assert.ok(Number.isInteger(cfg.maxValueStack) && cfg.maxValueStack > 0,
    "maxValueStack must be a positive integer");
  assert.ok(
    cfg.operandStackWords >= cfg.maxValueStack * 2,
    "FB_CONF_INTERP_OPSTACK_SIZE words must be >= 2 * FB_CONF_MAX_VALUE_STACK",
  );
}

function hasJitSettings(cfg: SystemConfig): cfg is JitSystemConfig {
  return JIT_FIELDS.every(key => cfg[key] !== undefined);
}

function activeJitSettings(cfg: SystemConfig): JitSystemConfig {
  assert.ok(cfg.features.enableJit && hasJitSettings(cfg), "Missing active JIT configuration");
  for (const key of JIT_FIELDS) {
    if (key === "jitHotThreshold") continue;
    assert.ok(Number.isSafeInteger(cfg[key]) && cfg[key] >= 0, `Invalid JIT setting: ${key}`);
  }
  assert.ok(cfg.jitMaxBodyBytes > 0 && cfg.maxTraceInstructions > 0, "Invalid JIT compiler capacity");
  assert.ok(Number.isSafeInteger(cfg.jitHotThreshold) && cfg.jitHotThreshold > 0, "Invalid JIT hot threshold");
  assert.ok(cfg.jitCommonCodeBytes > 0 && cfg.jitBankSize > 0, "JIT regions must be nonempty");
  assert.ok(
    cfg.jitCacheBytes === cfg.jitCommonCodeBytes + cfg.jitNumBuffers * cfg.jitBankSize,
    "FB_CONF_JIT_CACHE_SIZE must equal common + numBuffers * bankSize",
  );
  assert.ok(cfg.jitCachePageSize > 0 && cfg.jitCacheBytes % cfg.jitCachePageSize === 0,
    "FB_CONF_JIT_CACHE_SIZE must be a multiple of FB_CONF_JIT_CACHE_PAGE_SIZE");
  assert.equal(cfg.jitCacheBytes % 4096, 0, "JIT cache must be a multiple of 4 KiB");
  return cfg;
}

export function jitLayout(cfg: JitSystemConfig) {
  const slots = jitSlotCount(cfg.jitNumBuffers, cfg.jitBankEntryCapacity);
  const referenceStates = slots + cfg.jitHotThreshold + 2;
  const exitKeys = 2 * slots;
  assert.ok(Number.isSafeInteger(referenceStates) && Number.isSafeInteger(exitKeys), "JIT capacity overflow");
  const referenceBytes = jitWidth(referenceStates - 1);
  return { slots, referenceStates, exitKeys, referenceBytes,
    unobserved: 2 ** (8 * referenceBytes) - 2,
    operationBytes: jitWidth(cfg.maxTraceInstructions),
    operandBytes: jitWidth(2 * cfg.maxValueStack),
    stackBytes: jitWidth(cfg.operandStackWords),
    ...jitCacheLayout(slots, cfg.jitMaxInboundChainsPerBank) };
}

export function requireJitConfig(cfg: SystemConfig): JitSystemConfig {
  const active = activeJitSettings(cfg);
  jitLayout(active);
  return active;
}

export function validateSystemConfig(cfg: SystemConfig): SystemConfig {
  validateProfileConfig(cfg);
  if (cfg.features.enableJit) requireJitConfig(cfg);
  return cfg;
}

export function validateProfileConfig(cfg: SystemConfig): SystemConfig {
  assert.ok(Number.isInteger(cfg.maxFunctions) && cfg.maxFunctions >= 1 && cfg.maxFunctions <= FUNCTION_INDEX_NONE,
    "FB_CONF_MAX_FUNCTIONS must fit the function index space excluding 0xffff");
  if (cfg.features.enableProfiler) validateProfileLimits(cfg);
  assert.ok(Number.isInteger(cfg.maxHalBuffers) && cfg.maxHalBuffers >= 1 && cfg.maxHalBuffers <= 255);
  assert.ok(Number.isInteger(cfg.halBufferSize) && cfg.halBufferSize >= 1 && cfg.halBufferSize <= 4096);
  assertTaskCapacity(cfg.maxTasks);
  assertPowerOfTwoU32(cfg.logBufferSize, "FB_CONF_LOG_BUFFER_SIZE");
  validateLogConfig(cfg);
  assertPowerOfTwoU32(cfg.observabilityRingCapacity, "observabilityRingCapacity");
  assert.ok(!("vmmioTlbEntries" in cfg), "vmmioTlbEntries is derived, remove the override");
  assert.ok(!("vmmioMaxPtes" in cfg), "vmmioMaxPtes is derived, remove the override");
  validateHalIds(cfg.maxHalInterfaces, cfg.maxHalPollables);
  assert.ok(Number.isInteger(cfg.maxLoanIds) && cfg.maxLoanIds <= 0xffff &&
    cfg.maxLoanIds >= concurrentShmBlocks(cfg) + 1,
    "FB_CONF_MAX_LOAN_IDS must cover all SHM blocks and one HAL loan within 1..65535");
  validateInterpreterConfig(cfg);
  assert.equal(cfg.virqCategoryCount, 4, "FB_CONF_VIRQ_CATEGORY_COUNT must be 4");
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
  validateRamBudget(cfg);
  return cfg;
}

interface ResourceLimits {
  readonly staticBytes: number | null;
  readonly ramBytes: number | null;
  readonly romBytes: number | null;
  readonly stackFloor: number;
}

const minimal: ResourceLimits = Object.freeze({ staticBytes: 21 * 1024, ramBytes: 32 * 1024, romBytes: 96 * 1024, stackFloor: 8192 });
const standard: ResourceLimits = Object.freeze({ staticBytes: null, ramBytes: 64 * 1024, romBytes: 128 * 1024, stackFloor: 8192 });
const legacy: ResourceLimits = Object.freeze({ ...minimal, stackFloor: 0 });
const host: ResourceLimits = Object.freeze({ staticBytes: null, ramBytes: null, romBytes: null, stackFloor: 0 });

export function resourceLimits(profileName: string): ResourceLimits {
  switch (profileName) {
    case "embedded-minimal": return minimal;
    case "embedded-standard": return standard;
    case "embedded-default": return legacy;
    case "pc-max":
    case "core-spec-host": return host;
    default: return host; // Existing named host fixtures have no MCU budget.
  }
}

interface Assessment {
  readonly remainingBytes: number | null;
  readonly status: "incomplete" | "over" | "within";
}

function assessBytes(used: number, limit: number | null, complete: boolean): Assessment {
  checkedBytes(used);
  if (limit === null) return { remainingBytes: null, status: "incomplete" };
  const remainingBytes = limit - used;
  if (remainingBytes < 0) return { remainingBytes, status: "over" };
  return { remainingBytes, status: complete ? "within" : "incomplete" };
}

export function correlationSlots(cfg: SystemConfig): number {
  return cfg.features.enableObservability || cfg.features.enableProfiler ? cfg.maxCallDepth + 1 : 0;
}

/** Known reservations only. Other ABI-specific state belongs in coreExtraBytes. */
export function diagnosticRam(cfg: SystemConfig) {
  const correlations = cfg.maxGuestVms * correlationSlots(cfg) * Uint32Array.BYTES_PER_ELEMENT;
  const ring = cfg.features.enableObservability ? cfg.observabilityRingCapacity * EVENT_RECORD_BYTES : 0;
  const debuggerBytes = cfg.features.enableDebugger ? cfg.debugPacketSize + cfg.maxBreakpoints * 4 : 0;
  return { correlations, ring, debuggerBytes, total: checkedBytes(correlations + ring + debuggerBytes) };
}

export interface RomSections {
  readonly baseBytes: number; // includes all other linked sections, including retained shared code
  readonly events?: number;
  readonly ring?: number;
  readonly profiler?: number;
  readonly debugger?: number;
}

/** A numeric input already includes the entire selected image. Never subtract
 * disabled features from a linker total. Section inputs must be disjoint. */
export function estimateRom(cfg: SystemConfig, used: number | RomSections, complete = false) {
  const limit = resourceLimits(cfg.profileName).romBytes;
  if (typeof used === "number") return assessBytes(used, limit, complete);
  const f = cfg.features;
  const enabled = [
    f.enableObservability || f.enableProfiler ? used.events : 0,
    f.enableObservability ? used.ring : 0,
    f.enableProfiler ? used.profiler : 0,
    f.enableDebugger ? used.debugger : 0,
  ];
  let total = checkedBytes(used.baseBytes, "ROM");
  for (const bytes of enabled) {
    if (bytes === undefined) complete = false;
    else total += checkedBytes(bytes, "ROM");
  }
  return assessBytes(total, limit, complete);
}

function validateRamBudget(cfg: SystemConfig): void {
  const budget = estimateRam(cfg);
  if (budget.status !== "over") return;
  const limits = budget.limits;
  assert.ok(!budget.staticOver, `Non-JIT core static bytes ${budget.staticBytes} > ${limits.staticBytes?.toLocaleString("en-US")}`);
  assert.fail(`RAM subtotal ${budget.accountedBytes} > ${limits.ramBytes?.toLocaleString("en-US")}`);
}

function coreStaticBytes(cfg: SystemConfig): number {
  const vmmio = planVmmio(cfg);
  planTaskHeaps(cfg);
  return OffsetAllocator.storageBytes(concurrentShmBlocks(cfg)) +
    LoanIds.storageBytes(cfg.maxLoanIds) + IdBitmap.bytes(cfg.maxTasks) +
    IdBitmap.bytes(cfg.maxHalInterfaces) + IdBitmap.bytes(cfg.maxHalPollables) +
    // Per-slot u64 deadlines and u16 generations, rounded to word alignment.
    cfg.maxHalPollables * 8 + Math.ceil(cfg.maxHalPollables / 2) * 4 +
    cfg.maxGuestVms * (
      cfg.operandStackWords * 4 + cfg.localStackWords * 4 +
      vmmio.pteBytes + vmmio.tlbBytes + 160 + // translation tables and execution context
      cfg.maxCallDepth * 4 + 8 // two u16 indices per CallFrame and fixed stack overhead
    ) +
    cfg.maxHalBuffers * cfg.halBufferSize +
    cfg.hostHeapBytes +
    cfg.memoryPoolSize + // padded task heaps, SHM and remaining pool
    cfg.maxGuestVms * runtimeArenaStride(cfg) +
    cfg.interruptQueueCapacity * 20 +
    cfg.maxTasks * 80 + // RamBudget.Kernel.tcbBytes, Cortex-M33 candidate
    cfg.maxRouterServices * 16 +
    cfg.maxChannels * 16 +
    cfg.logBufferSize + diagnosticRam(cfg).total;
}

export interface RamDimensions {
  // Disjoint physical reservations absent from the simulator's static subtotal.
  readonly coreExtraBytes?: number;
  readonly jit?: {
    readonly descriptorBytes: number;
    readonly managementBytes: number;
    readonly workspaceBytes: number;
  };
}

function checkedBytes(n: number, area = "RAM"): number {
  assert.ok(Number.isSafeInteger(n) && n >= 0, area + " dimensions must be nonnegative safe integers");
  return n;
}

function jitReservation(cfg: JitSystemConfig, dims: RamDimensions["jit"]) {
  const layout = jitLayout(cfg);
  const inboundBytes = cfg.jitNumBuffers * layout.inboundBankBytes;
  const cacheBytes = cfg.jitCacheBytes;
  const knownBytes = checkedBytes(cacheBytes + inboundBytes);
  const common = { ...layout, cacheBytes, inboundBytes, knownBytes };
  if (!dims) return { ...common, residentBytes: undefined, workspaceBytes: cfg.jitMaxBodyBytes };
  assert.ok(dims.workspaceBytes >= cfg.jitMaxBodyBytes, "Workspace must cover the combined output");
  const tables = layout.slots * checkedBytes(dims.descriptorBytes);
  const residentBytes = checkedBytes(knownBytes + tables + checkedBytes(dims.managementBytes));
  return { ...common, residentBytes, workspaceBytes: checkedBytes(dims.workspaceBytes) };
}

/** Evaluate the reference profile. Missing ABI dimensions leave a residual
 * budget, never a claim of physical fit. A negative balance is a shortfall. */
export function estimateRam(cfg: SystemConfig, dims: RamDimensions = {}) {
  return composeRamBudget(cfg, coreStaticBytes(cfg), dims);
}

/** Use the static subtotal of one layout only. Embedded presets reserve native
 * and interrupt stacks even before the other target dimensions are known. */
export function composeRamBudget(cfg: SystemConfig, staticBytes: number, dims: RamDimensions = {}) {
  const limits = resourceLimits(cfg.profileName);
  const extra = checkedBytes(dims.coreExtraBytes ?? limits.stackFloor);
  assert.ok(extra >= limits.stackFloor, "Budget must cover the native and interrupt stacks");
  const coreBytes = checkedBytes(staticBytes) + extra;
  const jit = cfg.features.enableJit ? jitReservation(activeJitSettings(cfg), dims.jit) : undefined;
  const jitBytes = jit ? (jit.residentBytes ?? jit.knownBytes) + jit.workspaceBytes : 0;
  const accountedBytes = coreBytes + jitBytes;
  const complete = dims.coreExtraBytes !== undefined &&
    (!jit || jit.residentBytes !== undefined);
  const { remainingBytes, status } = assessBytes(accountedBytes, limits.ramBytes, complete);
  const staticOver = limits.staticBytes !== null && staticBytes > limits.staticBytes;
  return { limits, staticBytes, staticOver, jit, accountedBytes, remainingBytes, status: staticOver ? "over" : status } as const;
}

function parseJitAndVmmioConfig(raw: Record<string, unknown>) {
  // Preserve optional inputs for a later mode override. Validate only the selected composition.
  const jit: Partial<Record<typeof JIT_FIELDS[number], number>> = {};
  for (const key of JIT_FIELDS) {
    const value = raw[key];
    if (typeof value === "number") jit[key] = value;
  }
  return {
    vmmioAllowedAddrs: readAllowedAddrs(raw, "vmmioAllowedAddrs"),
    vsocPassthroughBase: readInt(raw, "vsocPassthroughBase", 0),
    virqCategoryCount: readInt(raw, "virqCategoryCount", 1),
    virqMaxNodes: readInt(raw, "virqMaxNodes", 1),
    virqMaxSources: readInt(raw, "virqMaxSources", 1),
    ...jit,
  };
}

function decodeSystemConfig(raw: unknown): SystemConfig {
  assert.ok(isRecord(raw), "SystemConfig JSON root must be an object");
  assert.ok(!("vmmioTlbEntries" in raw), "vmmioTlbEntries is derived, remove the override");
  assert.ok(!("vmmioMaxPtes" in raw), "vmmioMaxPtes is derived, remove the override");
  const featRaw = raw["features"];
  assert.ok(isRecord(featRaw), "SystemConfig missing 'features' object");
  const floatMode = raw.floatMode === undefined ? "strict" : raw.floatMode;
  assert.ok(isFloatMode(floatMode), "Invalid floatMode");
  const cfg: SystemConfig = {
    floatMode,
    profileName: readStr(raw, "profileName"),
    features: {
      enableJit: readBool(featRaw, "enableJit"),
      enableDebugger: readBool(featRaw, "enableDebugger"),
      enableObservability: readBool(featRaw, "enableObservability"),
      enableProfiler: readBool(featRaw, "enableProfiler"),
    },
    maxTasks: readInt(raw, "maxTasks", 1),
    maxChannels: readInt(raw, "maxChannels", 1),
    reservedChannels: readIntArray(raw, "reservedChannels", []),
    maxConsecutiveHandoffs: readInt(raw, "maxConsecutiveHandoffs", 1),
    interruptQueueCapacity: readInt(raw, "interruptQueueCapacity", 1),
    maxRouterServices: readInt(raw, "maxRouterServices", 1),
    routerRoleMatrix: readRoleMatrix(raw, "routerRoleMatrix"),
    maxShmBlocks: readInt(raw, "maxShmBlocks", 1),
    maxLoanIds: readInt(raw, "maxLoanIds", 1),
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
  return cfg;
}

export function parseSystemConfig(raw: unknown): SystemConfig {
  return validateSystemConfig(decodeSystemConfig(raw));
}

function readConfig(configPath?: string): SystemConfig {
  const target = configPath ?? process.env["FIREBALL_CONFIG"] ?? DEFAULT_CONFIG_PATH;
  const parsed: unknown = JSON.parse(fs.readFileSync(target, "utf8"));
  return decodeSystemConfig(parsed);
}

/** Inspect the requested design before requiring an executable TS layout. */
export function loadProfileConfig(configPath?: string): SystemConfig {
  return validateProfileConfig(readConfig(configPath));
}

export function loadSystemConfig(configPath?: string, compose?: (base: SystemConfig) => SystemConfig): SystemConfig {
  const base = readConfig(configPath);
  return validateSystemConfig(compose ? compose(base) : base);
}

// Backend validation follows the final mode override in createSystem.
export const DEFAULT_SYSTEM_CONFIG: SystemConfig = loadProfileConfig();

/** The plan owns each reservation. A numeric ID alone cannot claim one. */
export interface FixedTaskSlot { readonly id: TaskId }

export function builtinIpcEnabled(config: SystemConfig): boolean {
  return config.maxChannels >= 32;
}

export function planTasks(config: SystemConfig, serviceCount: number, driverCount: number) {
  if (!Number.isSafeInteger(serviceCount) || serviceCount < 0) throw new RangeError("Invalid service count");
  const ipc = builtinIpcEnabled(config);
  if (!Number.isSafeInteger(driverCount) || driverCount < 0) throw new RangeError("Invalid HAL count");
  const builtin = (ipc ? driverCount + 1 : 0) + Number(config.features.enableDebugger);
  const count = builtin + serviceCount;
  if (count > config.maxTasks) throw new RangeError("Fixed tasks exceed maxTasks");
  const fixed = Array.from({ length: count }, (_, i) => Object.freeze({ id: config.maxTasks - i }));
  return {
    fixed,
    receivers: ipc ? { drivers: fixed.slice(0, driverCount), control: fixed[driverCount]! } : undefined,
    debuggerSlot: config.features.enableDebugger ? fixed[builtin - 1]! : undefined,
    services: fixed.slice(builtin),
  };
}
