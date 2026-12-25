import { loadSystemConfig, validateSystemConfig, type SystemConfig } from "../tier1_core/config.ts";
import { CoosKernel } from "../tier1_core/coos.ts";
import type { Result, SchedulerError, SecurityRole, TaskId } from "../tier1_core/types.ts";
import { IpcRouter } from "../tier1_interface/ipc.ts";
import type { WasmValue } from "../tier2_runtime/execution_context.ts";
import { WasmInterpreter } from "../tier2_runtime/interpreter.ts";
import { RuntimeMemory } from "../tier2_runtime/memory.ts";
import {
  createMultiEventSink,
  startupDiagnostics,
  NOOP_EVENT_SINK,
  RuntimeEventRing,
  type RuntimeEventSink,
} from "../tier2_runtime/observability.ts";
import { NOOP_EXECUTION_PLUGIN, type ExecutionPlugin } from "../tier2_runtime/plugin.ts";
import { createFireballCallDispatcher, ERRNO_FAULT, ERRNO_INVAL, ERRNO_SUCCESS, HostCallBridge } from "../tier2_runtime/syscall.ts";
import { VMMIO_PAGE_SIZE } from "../tier2_runtime/vmmio.ts";
import { VsocRuntime } from "../tier2_runtime/vsoc.ts";
import { InMemoryDebuggerStream } from "../tier3_platform/debugger_stream.ts";
import { StdioHalResolver } from "../tier3_platform/hal_stdio.ts";
import { registerFireballCall } from "../tier3_platform/libfireball.ts";
import { BufferedPrintkSink } from "../tier3_platform/printk_console.ts";
import { registerWasiPreview1 } from "../tier3_platform/wasi_preview1.ts";
import { Debugger } from "../tier3_plugins/debugger.ts";
import { Wasm32JitPlugin } from "../tier3_plugins/jit/jit_runtime.ts";
import { Logger, LOG_LEVEL_DEBUG, type LoggerPort } from "../tier2_runtime/logging.ts";
import { GuestProfiler } from "../tier3_plugins/profiler.ts";

/**
 * Composition Root — the ONLY module allowed to import concrete classes across all Tiers.
 * Loads external JSON configuration ({META_ConfigurableSystem}), validates feature exclusivity
 * ({DebuggerInterpreterComposition}: debug mode statically excludes JIT), and composes the
 * single `eventSink` slot (`NOOP_EVENT_SINK` / `RuntimeEventRing` / `GuestProfiler` / static fan-out).
 */
export type RuntimeMode = "interpreter" | "jit" | "debug";

export interface CreateSystemOptions {
  readonly mode?: RuntimeMode;
  readonly instanceId?: number;
  readonly configPath?: string;
  readonly config?: Partial<SystemConfig>;
  readonly logger?: LoggerPort;
  readonly measureInstructions?: boolean;
  readonly enableRpn?: boolean;
  readonly wasiArgs?: readonly string[];
  readonly wasiEnv?: Readonly<Record<string, string>>;
}

export interface SystemHandle {
  readonly config: SystemConfig;
  readonly printk: BufferedPrintkSink;
  readonly logger: Logger;
  readonly coos: CoosKernel;
  readonly memory: RuntimeMemory;
  readonly ipc: IpcRouter;
  readonly hal: StdioHalResolver;
  readonly hostCalls: HostCallBridge;
  readonly eventRing: RuntimeEventRing | null;
  readonly profiler: GuestProfiler | null;
  readonly vsoc: VsocRuntime;
  readonly jit: Wasm32JitPlugin | null;
  readonly debugger: Debugger | null;
  readonly debuggerStream: InMemoryDebuggerStream | null;
  runGuest(
    name: string,
    exportName: string,
    args?: readonly WasmValue[],
    role?: SecurityRole,
  ): Result<TaskId, SchedulerError>;
  destroy(): void;
}

function buildSystemConfig(options: CreateSystemOptions): SystemConfig {
  const baseConfig = loadSystemConfig(options.configPath);
  const features = options.config?.features ?? baseConfig.features;
  const modeOverride = options.mode;
  const mergedFeatures =
    modeOverride === undefined
      ? features
      : {
          ...features,
          enableJit: modeOverride === "jit",
          enableDebugger: modeOverride === "debug",
        };
  return validateSystemConfig({
    ...baseConfig,
    ...options.config,
    features: mergedFeatures,
  });
}

function selectEventSink(ring: RuntimeEventRing | null, profiler: GuestProfiler | null): RuntimeEventSink {
  if (ring && profiler) return createMultiEventSink(ring, profiler);
  return ring ?? profiler ?? NOOP_EVENT_SINK;
}

function bindSharedMappings(memory: RuntimeMemory, vsoc: VsocRuntime, maxShmBlocks: number): void {
  const mappedPages = new Array<{ vpageStart: number; numPages: number } | undefined>(maxShmBlocks + 1).fill(undefined);
  const releaseAuto = (handle: number): void => {
    const slot = mappedPages[handle];
    mappedPages[handle] = undefined;
    if (!slot) return;
    vsoc.currentMemory?.unmapAndFreeShm(slot.vpageStart, slot.numPages, handle);
  };
  memory.onMapPage = (handle, _base, _owner, size) => {
    const space = vsoc.currentMemory;
    const bytes = memory.getSharedBytes(handle);
    if (!space || !bytes) return;
    releaseAuto(handle);
    const numPages = Math.max(1, Math.ceil(size / VMMIO_PAGE_SIZE));
    const vpageStart = space.shmAllocator.allocConsecutive(numPages);
    if (vpageStart === null) return;
    mappedPages[handle] = { vpageStart, numPages };
    space.mapShared(0xe000_0000 | (vpageStart << 12), handle, bytes, (h) => memory.readSharedOwner(h));
  };
  memory.onUnmapPage = (handle) => releaseAuto(handle);
  memory.onOwnerChanged = (handle, _base, _prev, next) => {
    if (next === 0xff) releaseAuto(handle);
  };
  memory.captureSharedMapping = (handle) => {
    const space = vsoc.currentMemory;
    const restore = space?.captureSharedMapping(handle);
    if (restore) return () => space === vsoc.currentMemory && restore();
  };
  memory.onUnmapShared = (handle) => {
    releaseAuto(handle);
    vsoc.currentMemory?.unmapShared(handle);
  };
}

function registerDedicatedHostCalls(
  hostCalls: HostCallBridge,
  vsoc: VsocRuntime,
  ipc: IpcRouter,
  config: SystemConfig,
  coos: CoosKernel,
): void {
  registerFireballCall(hostCalls, createFireballCallDispatcher({
    bridge: hostCalls,
    ipc,
    maxKvPairsPerMessage: config.maxKvPairsPerMessage,
    maxTasks: config.maxTasks,
    onHalt: () => coos.shutdown(),
    onReset: () => { vsoc.recover(); },
  }));
  hostCalls.register("fireball", "virq_register", (args) => {
    const nodeId = Number(args[0] ?? -1) >>> 0;
    const funcIdx = Number(args[1] ?? -1) >>> 0;
    const res = vsoc.virq.registerPending(nodeId, funcIdx, vsoc.currentExecContext?.mod ?? null);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error };
  });
  hostCalls.register("fireball", "virq_unregister", (args) => {
    const nodeId = Number(args[0] ?? -1) >>> 0;
    const res = vsoc.virq.unregisterPending(nodeId);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error };
  });
  hostCalls.register("fireball", "vdma_start", (args, memory, callerTaskId) => {
    const src = Number(args[0] ?? 0) >>> 0;
    const dst = Number(args[1] ?? 0) >>> 0;
    const byteCount = Number(args[2] ?? 0) >>> 0;
    const res = memory.transferVdma(dst, src, byteCount, callerTaskId);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error === "oob_access" || res.error === "unregistered_page" ? ERRNO_FAULT : ERRNO_INVAL };
  });
}

function createExecutionPlugin(config: SystemConfig, options: CreateSystemOptions, eventRing: RuntimeEventRing | null) {
  let plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN;
  let jit: Wasm32JitPlugin | null = null;
  let dbg: Debugger | null = null;
  let dbgStream: InMemoryDebuggerStream | null = null;

  if (config.features.enableJit) {
    jit = new Wasm32JitPlugin(config, {
      events: eventRing ?? undefined,
      measureInstructions: options.measureInstructions,
      enableRpn: options.enableRpn ?? true,
    });
    plugin = jit;
  } else if (config.features.enableDebugger) {
    dbgStream = new InMemoryDebuggerStream();
    dbg = new Debugger(config, dbgStream);
    plugin = dbg;
  }

  return { plugin, jit, dbg, dbgStream };
}

function createRunGuest(coos: CoosKernel, vsoc: VsocRuntime): SystemHandle["runGuest"] {
  return (name, exportName, args = [], role = "runtime") => {
    let started = false;
    return coos.registerTask(name, role, () => {
      vsoc.deliverFromCoos(coos);
      if (!started) {
        started = true;
        if (vsoc.prepareExport(exportName, args)) return "done";
      }
      const outcome = vsoc.resume(1_000_000, false);
      return outcome.kind === "yield" || outcome.kind === "pause" ? "yield" : "done";
    });
  };
}

function runCleanups(cleanups: (() => void)[]): void {
  for (let i = cleanups.length - 1; i >= 0; i -= 1) {
    cleanups[i]!();
  }
}

function wireVsoc(
  vsoc: VsocRuntime,
  hal: StdioHalResolver,
  hostCalls: HostCallBridge,
  ipc: IpcRouter,
  memory: RuntimeMemory,
  config: SystemConfig,
  coos: CoosKernel,
  dbg: Debugger | null,
  dbgStream: InMemoryDebuggerStream | null,
  eventRing: RuntimeEventRing | null,
): void {
  vsoc.onMemoryChanged = (space) => hal.bindDynamicSpace(space);
  vsoc.setVdmaHandler({
    transfer: (dst, src, len) => {
      const space = vsoc.currentMemory;
      if (!space) return { ok: false, error: "access_violation" };
      return space.transferVdma(dst, src, len, vsoc.currentExecContext?.caller_task_id);
    },
  });
  registerDedicatedHostCalls(hostCalls, vsoc, ipc, config, coos);
  bindSharedMappings(memory, vsoc, config.maxShmBlocks);
  if (dbg) dbg.attach(vsoc, dbgStream ?? undefined, eventRing ?? undefined);
}

function resolveInstanceId(options: CreateSystemOptions, config: SystemConfig): number {
  const id = options.instanceId ?? 0;
  if (!Number.isInteger(id) || id < 0 || id >= config.maxGuestVms) {
    throw new RangeError(`instanceId ${id} out of bounds for maxGuestVms=${config.maxGuestVms}`);
  }
  return id;
}

function createConfiguredLogger(config: SystemConfig, printk: BufferedPrintkSink): Logger {
  return new Logger(
    config.logBufferSize,
    printk,
    config.features.enableProfiler ? LOG_LEVEL_DEBUG : undefined,
    undefined,
    config.logDictMaxEntries,
    config.logMaxArguments,
    config.logMaxRecordSize,
  );
}

export function createSystem(options: CreateSystemOptions = {}): SystemHandle {
  const cleanups: (() => void)[] = [];
  try {
    const config = buildSystemConfig(options);
    const printk = new BufferedPrintkSink(true);
    const coos = new CoosKernel(config, printk);
    cleanups.push(() => coos.shutdown());
    const memory = new RuntimeMemory(config);
    memory.resolveCurrentTask = () => coos.getCurrentTask()?.id ?? null;
    coos.onTaskTerminated = (id) => memory.reclaimTaskResources(id);
    const ipc = new IpcRouter(config, coos, memory, undefined, printk);
    const hal = new StdioHalResolver(
      config.maxHalBuffers,
      config.halBufferSize,
      config.maxHalPollables,
      config.maxHalInterfaces,
    );
    const hostCalls = new HostCallBridge(config.maxHostCalls);
    registerWasiPreview1(hostCalls, hal, printk, {
      args: options.wasiArgs,
      env: options.wasiEnv,
      stdinIsEof: () => hal.isStdinEof(),
    });

    const arenaRes = memory.acquireRuntimeArena(1);
    if (arenaRes.ok) {
      const arenaHandle = arenaRes.value;
      cleanups.push(() => memory.releaseRuntimeArena(arenaHandle));
    }

    const instanceId = resolveInstanceId(options, config);
    const eventRing = config.features.enableObservability
      ? new RuntimeEventRing(config.observabilityRingCapacity, 0, 0, (): boolean => vsoc.atSafePoint)
      : null;
    const logger = createConfiguredLogger(config, printk);
    const interruptPending = () => coos.reschedulePending;
    coos.onIdle(() => logger.flush(undefined, interruptPending));
    const profiler = config.features.enableProfiler ? new GuestProfiler(options.logger ?? logger) : null;
    const eventSink = selectEventSink(eventRing, profiler);

    const { plugin, jit, dbg, dbgStream } = createExecutionPlugin(config, options, eventRing);
    if (jit) {
      const jitRegion = memory.acquireJitCache();
      if (jitRegion.ok) cleanups.push(() => memory.releaseJitCache());
      coos.onIdle(() => { jit.compileIdle(); });
    }
    if (plugin.dispose) cleanups.push(() => plugin.dispose?.());
    const interpreter = new WasmInterpreter(
      config, hostCalls, eventSink, plugin, dbg ? false : options.enableRpn ?? true, logger,
    );
    const vsoc = new VsocRuntime(config, interpreter, startupDiagnostics(eventRing), instanceId);
    cleanups.push(() => vsoc.destroy());
    wireVsoc(vsoc, hal, hostCalls, ipc, memory, config, coos, dbg, dbgStream, eventRing);

    const runGuest = createRunGuest(coos, vsoc);
    let destroyed = false;
    const destroy = (): void => {
      if (destroyed) return;
      destroyed = true;
      runCleanups(cleanups);
    };

    return {
      config,
      printk,
      logger,
      coos,
      memory,
      ipc,
      hal,
      hostCalls,
      eventRing,
      profiler,
      vsoc,
      jit,
      debugger: dbg,
      debuggerStream: dbgStream,
      runGuest,
      destroy,
    };
  } catch (error) {
    runCleanups(cleanups);
    throw error;
  }
}
