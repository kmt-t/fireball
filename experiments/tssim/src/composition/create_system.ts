import { planTasks, type FixedTaskSlot, loadSystemConfig, validateSystemConfig, type SystemConfig } from "../tier1_core/config.ts";
import { CoosKernel } from "../tier1_core/coos.ts";
import { PRINTK_IPC_MSG_TOO_LARGE, PRINTK_LEVEL_WARN, type PrintkByteSink, type PrintkEventSink, type PrintkRawByteSink } from "../tier1_core/printk.ts";
import { err, type Result, type SchedulerError, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import { IpcRouter } from "../tier1_interface/ipc.ts";
import { superviseServices, type ServiceLoadDescriptor, type ServiceStatus } from "../tier1_interface/service.ts";
import type { WasmValue } from "../tier2_runtime/execution_context.ts";
import { WasmInterpreter } from "../tier2_runtime/interpreter.ts";
import type { MemoryError } from "../tier1_interface/memory.ts";
import { RuntimeMemory, type RuntimeBinding, type VmBinding } from "../tier2_runtime/memory.ts";
import {
  createMultiEventSink,
  startupDiagnostics,
  NOOP_EVENT_SINK,
  RuntimeEventRing,
  type RuntimeEventSink,
} from "../tier2_runtime/observability.ts";
import { NOOP_EXECUTION_PLUGIN, type ExecutionPlugin } from "../tier2_runtime/plugin.ts";
import {
  createFireballCallDispatcher,
  ERRNO_FAULT,
  ERRNO_INVAL,
  ERRNO_SUCCESS,
  HostCallBridge,
} from "../tier2_runtime/syscall.ts";
import { VALTYPE_I32 } from "../tier2_runtime/wasm/opcodes.ts";
import type { IpcMessage } from "../tier1_interface/ipc.ts";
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

export type FullPrintkSink = PrintkEventSink & PrintkByteSink & PrintkRawByteSink;

export interface CreateSystemOptions {
  readonly mode?: RuntimeMode;
  readonly instanceId?: number;
  readonly configPath?: string;
  readonly config?: Partial<SystemConfig>;
  readonly logger?: LoggerPort;
  readonly printkSink?: FullPrintkSink;
  readonly clock?: () => bigint;
  readonly jitCompileMode?: "eager" | "idle";
  readonly services?: readonly ServiceLoadDescriptor[];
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
  readonly services: readonly ServiceStatus[];
  readonly hostCalls: HostCallBridge;
  readonly eventRing: RuntimeEventRing | null;
  readonly profiler: GuestProfiler | null;
  readonly vsoc: VsocRuntime;
  readonly jit: Wasm32JitPlugin | null;
  readonly debugger: Debugger | null;
  readonly debuggerStream: InMemoryDebuggerStream | null;
  shutdownServices(): boolean;
  runGuest(
    name: string,
    exportName: string,
    args?: readonly WasmValue[],
    role?: SecurityRole,
  ): Result<TaskId, SchedulerError | MemoryError>;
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
  const releaseAuto = (slotId: number): void => {
    const slot = mappedPages[slotId];
    mappedPages[slotId] = undefined;
    if (!slot) return;
    vsoc.currentMemory?.unmapAndFreeShm(slot.vpageStart, slot.numPages, slotId);
  };
  memory.onMapPage = (handle, _base, _owner, size) => {
    const slotId = handle & 0xffff;
    const space = vsoc.currentMemory;
    const bytes = memory.getSharedBytes(slotId);
    if (!space || !bytes) return;
    releaseAuto(slotId);
    const numPages = Math.max(1, Math.ceil(size / VMMIO_PAGE_SIZE));
    const vpageStart = space.shmAllocator.allocConsecutive(numPages);
    if (vpageStart === null) return;
    mappedPages[slotId] = { vpageStart, numPages };
    space.mapShared(0xe000_0000 | (vpageStart << 12), slotId, bytes, (h) => memory.readSharedOwner(h));
  };
  memory.onUnmapPage = (handle) => releaseAuto(handle & 0xffff);
  memory.onOwnerChanged = (handle, _base, _prev, next) => {
    if (next === 0xff) releaseAuto(handle & 0xffff);
  };
  memory.captureSharedMapping = (handle) => {
    const slotId = handle & 0xffff;
    const space = vsoc.currentMemory;
    const restore = space?.captureSharedMapping(slotId);
    if (space && restore) return () => space.sharesMappings(vsoc.currentMemory) && restore();
  };
  memory.onUnmapShared = (handle) => {
    const slotId = handle & 0xffff;
    releaseAuto(slotId);
    vsoc.currentMemory?.unmapShared(slotId);
  };
}

function registerDedicatedHostCalls(
  hostCalls: HostCallBridge,
  vsoc: VsocRuntime,
  ipc: IpcRouter,
  config: SystemConfig,
  coos: CoosKernel,
  lastReceived: (IpcMessage | undefined)[],
): void {
  registerFireballCall(hostCalls, createFireballCallDispatcher({
    bridge: hostCalls,
    ipc,
    maxKvPairsPerMessage: config.maxKvPairsPerMessage,
    maxTasks: config.maxTasks,
    onHalt: () => coos.shutdown(),
    onReset: () => { vsoc.reset(); },
  }, lastReceived));
  hostCalls.register("fireball", "virq_register", (args) => {
    const nodeId = Number(args[0] ?? -1) >>> 0;
    const funcIdx = Number(args[1] ?? -1) >>> 0;
    const res = vsoc.virq.registerPending(nodeId, funcIdx, vsoc.currentExecContext?.mod ?? null);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error };
  }, { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] });
  hostCalls.register("fireball", "virq_unregister", (args) => {
    const nodeId = Number(args[0] ?? -1) >>> 0;
    const res = vsoc.virq.unregisterPending(nodeId);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error };
  }, { params: [VALTYPE_I32], results: [VALTYPE_I32] });
  hostCalls.register("fireball", "vdma_start", (args, memory, callerTaskId) => {
    const src = Number(args[0] ?? 0) >>> 0;
    const dst = Number(args[1] ?? 0) >>> 0;
    const byteCount = Number(args[2] ?? 0) >>> 0;
    const res = memory.transferVdma(dst, src, byteCount, callerTaskId);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error === "oob_access" || res.error === "unregistered_page" ? ERRNO_FAULT : ERRNO_INVAL };
  }, { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] });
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
      compileMode: options.jitCompileMode ?? "eager",
    });
    plugin = jit;
  } else if (config.features.enableDebugger) {
    dbgStream = new InMemoryDebuggerStream();
    dbg = new Debugger(config, dbgStream);
    plugin = dbg;
  }

  return { plugin, jit, dbg, dbgStream };
}

interface GuestSlot {
  readonly index: number;
  active?: VmBinding & { readonly isCurrent: () => boolean };
}

function createRunGuest(
  coos: CoosKernel,
  vsoc: VsocRuntime,
  memory: RuntimeMemory,
  guest: GuestSlot,
): SystemHandle["runGuest"] {
  return (name, exportName, args = [], role = "runtime") => {
    if (guest.active) return err("duplicate_task");
    let started = false;
    let id = 0;
    const reg = coos.registerTask(name, role, () => {
      if (!memory.hasTaskHeap()) throw new Error("Guest lost its task heap");
      if (vsoc.currentExecContext) vsoc.currentExecContext.caller_task_id = id;
      vsoc.deliverFromCoos(coos);
      if (!started) {
        started = true;
        const prep = vsoc.prepareExport(exportName, args);
        if (prep) {
          if (prep.kind === "trap") coos.enterRecovery();
          else if (coos.state === "recovery") coos.completeRecovery();
          return prep.kind === "yield" || prep.kind === "pause" ? "yield" : "done";
        }
      }
      const outcome = vsoc.resume(1_000_000, false, true);
      if (outcome.kind === "trap") coos.enterRecovery();
      else if ((outcome.kind === "returned" || outcome.kind === "exit") && coos.state === "recovery") {
        coos.completeRecovery();
      }
      return outcome.kind === "yield" || outcome.kind === "pause" ? "yield" : "done";
    });
    if (!reg.ok) return reg;
    id = reg.value;
    // No scheduler boundary between registration and the startup loan.
    const heap = coos.runAsTask(id, () => {
      guest.active = { slot: guest.index, taskId: id, isCurrent: coos.currentOwner() };
      return memory.acquireTaskHeap();
    });
    if (!heap.ok) {
      coos.terminateTask(id);
      return heap;
    }
    return reg;
  };
}

function runCleanups(cleanups: (() => void)[]): void {
  for (let i = cleanups.length - 1; i >= 0; i -= 1) {
    cleanups[i]!();
  }
}

const VSOC_CTL_CMDS = ["status", "recover", "reset", "destroy"] as const;
const VSOC_STATE_CODES: Readonly<Record<string, number>> = {
  stopped: 0,
  running: 1,
  paused: 2,
  breakpoint_hit: 3,
  trapped: 4,
};

function registerVsocControlTask(coos: CoosKernel, ipc: IpcRouter, vsoc: VsocRuntime, slot: FixedTaskSlot): TaskId {
  const reg = coos.registerTask("vsoc_control_task", "core_service", () => {
    const recv = ipc.receiveMessage();
    if (!recv.ok) return "blocked";
    const cmdId = recv.value.entries.find(0x100_0000) ?? 0;
    const cmd = VSOC_CTL_CMDS[cmdId] ?? "status";
    const r = vsoc.handleControlCommand(cmd);
    if (r.ok) {
      recv.value.entries.push({ typeScope: 1, keyId: 1, value: VSOC_STATE_CODES[r.value] ?? 0 });
    }
    ipc.replyMessage(recv.value, r.ok ? ERRNO_SUCCESS : ERRNO_INVAL);
    return ipc.receiveMessage().ok ? "yield" : "blocked";
  }, slot, vsoc.controlUri);
  if (!reg.ok) throw new Error("Cannot bind vSoC control task");
  return reg.value;
}

function wireHalAndControl(
  hal: StdioHalResolver,
  vsoc: VsocRuntime,
  ipc: IpcRouter,
  coos: CoosKernel,
  config: SystemConfig,
  sink: FullPrintkSink,
  plan: ReturnType<typeof planTasks>,
): void {
  hal.bindCoos(coos);
  const slots = plan.receivers;
  if (!slots) {
    sink.writeEvent(PRINTK_LEVEL_WARN, PRINTK_IPC_MSG_TOO_LARGE, 32, config.maxChannels);
    vsoc.updateIpcrPage(0, config.maxKvPairsPerMessage);
    return;
  }
  const stdout = hal.registerHalTask(coos, "hal_stdout_task", "hal_stdout", ipc, slots.stdout);
  const timer = hal.registerHalTask(coos, "hal_timer_task", "hal_timer", ipc, slots.timer);
  if (!stdout.ok || !timer.ok) throw new Error("Cannot bind HAL receiver tasks");
  const control = registerVsocControlTask(coos, ipc, vsoc, slots.control);
  const registered = hal.registerIpcServices(ipc, 16);
  if (ipc.registerService(vsoc.controlUri, "core_service", 15, true) !== "success") {
    throw new Error("Cannot register vSoC control route");
  }
  for (const id of [stdout.value, timer.value, control]) {
    coos.runAsTask(id, () => ipc.receiveMessage());
    if (coos.getTaskState(id) !== "blocked_recv") throw new Error("Missing IPC receiver binding");
  }
  vsoc.updateIpcrPage(registered + 1, config.maxKvPairsPerMessage);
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
  lastReceived: (IpcMessage | undefined)[],
  sink: FullPrintkSink,
  plan: ReturnType<typeof planTasks>,
): void {
  vsoc.onMemoryChanged = (space) => hal.bindDynamicSpace(space);
  vsoc.onRecovered = () => {
    if (coos.state === "recovery") coos.completeRecovery();
  };
  coos.onUnclaimedInterrupt = (ev) => { vsoc.dispatchInterruptEvent(ev); };
  vsoc.setVdmaHandler({
    transfer: (dst, src, len, space, caller) => space.transferVdma(dst, src, len, caller),
  });
  registerDedicatedHostCalls(hostCalls, vsoc, ipc, config, coos, lastReceived);
  bindSharedMappings(memory, vsoc, config.maxShmBlocks);
  wireHalAndControl(hal, vsoc, ipc, coos, config, sink, plan);
  if (dbg) {
    dbg.attach(vsoc, dbgStream ?? undefined, eventRing ?? undefined);
    if (!plan.debuggerSlot || !dbg.registerAsTask(coos, "debugger_task", plan.debuggerSlot).ok) {
      throw new Error("Cannot bind debugger task");
    }
  }
}

function resolveInstanceId(options: CreateSystemOptions, config: SystemConfig): number {
  const id = options.instanceId ?? 0;
  if (!Number.isInteger(id) || id < 0 || id >= config.maxGuestVms) {
    throw new RangeError(`instanceId ${id} out of bounds for maxGuestVms=${config.maxGuestVms}`);
  }
  return id;
}

function createObservability(
  config: SystemConfig,
  options: CreateSystemOptions,
  logger: Logger,
  isSafePoint: () => boolean,
): { readonly eventRing: RuntimeEventRing | null; readonly profiler: GuestProfiler | null; readonly eventSink: RuntimeEventSink } {
  const clock = options.clock ?? (() => process.hrtime.bigint());
  const clockIsEstimated = options.clock === undefined;
  const eventRing = config.features.enableObservability
    ? new RuntimeEventRing(config.observabilityRingCapacity, 1_000_000_000, 0, isSafePoint, clock, clockIsEstimated)
    : null;
  const profiler = config.features.enableProfiler ? new GuestProfiler(options.logger ?? logger, clock) : null;
  return { eventRing, profiler, eventSink: selectEventSink(eventRing, profiler) };
}

function createConfiguredLogger(config: SystemConfig, printk: PrintkByteSink): Logger {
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
    const plan = planTasks(config, options.services?.length ?? 0);
    const printk = new BufferedPrintkSink(true);
    const sink: FullPrintkSink = options.printkSink ?? printk;
    // COOS alone emits synchronous exit events. The hook is private after composition.
    let onExit: ((id: TaskId) => void) | undefined;
    const coos = new CoosKernel(config, sink, undefined, options.clock, id => onExit?.(id), plan.fixed);
    cleanups.push(() => coos.shutdown());
    const instanceId = resolveInstanceId(options, config);
    const guest: GuestSlot = { index: instanceId };
    // The runtime outlives individual runGuest tasks. Only setup can request its loan.
    let starting: RuntimeBinding | undefined = { slot: instanceId, runtime: instanceId + 1 };
    const memory = new RuntimeMemory(config, () =>
      guest.active?.isCurrent() ? guest.active : undefined, () => starting);
    const arenaRes = memory.acquireRuntimeArena(starting.runtime);
    starting = undefined;
    if (!arenaRes.ok) throw new Error("Cannot acquire runtime metadata arena");
    const metadata = memory.metadataLoan(arenaRes.value);
    cleanups.push(metadata.release);
    memory.resolveCurrentTask = () => coos.getCurrentTask()?.id ?? null;
    const lastReceived = new Array<IpcMessage | undefined>(config.maxTasks + 1).fill(undefined);
    const ipc = new IpcRouter(config, coos, memory, undefined, sink);
    const hal = new StdioHalResolver(
      config.maxHalBuffers,
      config.halBufferSize,
      config.maxHalPollables,
      config.maxHalInterfaces,
    );
    const { services, taskExited, shutdownServices } = superviseServices(options.services ?? [], coos, ipc, plan.services);
    onExit = id => taskExited(id, () => {
      lastReceived[id] = undefined;
      const vm = guest.active?.taskId === id ? guest.active : undefined;
      memory.reclaimTaskResources(id, vm);
      if (vm) guest.active = undefined;
      ipc.reclaimTaskBlocks(id);
    });
    const hostCalls = new HostCallBridge(config.maxHostCalls);
    registerWasiPreview1(hostCalls, hal, sink, {
      args: options.wasiArgs,
      env: options.wasiEnv,
      stdinIsEof: () => hal.isStdinEof(),
    });

    const logger = createConfiguredLogger(config, sink);
    const interruptPending = () => coos.reschedulePending;
    coos.onIdle(() => logger.flush(undefined, interruptPending));
    let vsocRef: VsocRuntime | null = null;
    const { eventRing, profiler, eventSink } = createObservability(config, options, logger, () => vsocRef?.atSafePoint ?? true);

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
    const vsoc = new VsocRuntime(config, interpreter, startupDiagnostics(eventRing), metadata, instanceId);
    vsocRef = vsoc;
    cleanups.push(() => vsoc.destroy());
    wireVsoc(vsoc, hal, hostCalls, ipc, memory, config, coos, dbg, dbgStream, eventRing, lastReceived, sink, plan);

    const runGuest = createRunGuest(coos, vsoc, memory, guest);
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
      services,
      hostCalls,
      eventRing,
      profiler,
      vsoc,
      jit,
      debugger: dbg,
      debuggerStream: dbgStream,
      runGuest,
      shutdownServices,
      destroy,
    };
  } catch (error) {
    runCleanups(cleanups);
    throw error;
  }
}
