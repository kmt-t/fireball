import assert from "node:assert/strict";
import { LoanIds } from "../tier1_core/loan_ids.ts";
import { builtinIpcEnabled, planIpcChannels, planTasks, type FixedTaskSlot, loadSystemConfig, type SystemConfig } from "../tier1_core/config.ts";
import { CoosKernel } from "../tier1_core/coos.ts";
import { PRINTK_IPC_MSG_TOO_LARGE, PRINTK_LEVEL_WARN, type PrintkByteSink, type PrintkEventSink, type PrintkRawByteSink } from "../tier1_core/printk.ts";
import { err, type Result, type SchedulerError, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import type { IpcRouter, IpcEndpoint, ServiceRoute } from "../tier1_interface/ipc.ts";
import { planServices, type ServiceLoadDescriptor, type ServiceLoadResult, type ServicePhase, type ServiceStatus } from "../tier1_interface/service.ts";
import type { WasmValue } from "../tier2_runtime/execution_context.ts";
import { WasmInterpreter } from "../tier2_runtime/interpreter.ts";
import type { MemoryError } from "../tier1_interface/memory.ts";
import { RuntimeMemory, type RuntimeBinding, type VmBinding } from "../tier2_runtime/memory.ts";
import {
  createTimedEventSink,
  startupDiagnostics,
  RuntimeEventRing,
  type RuntimeEventSink,
} from "../tier2_runtime/observability.ts";
import { NOOP_EXECUTION_PLUGIN, type ExecutionPlugin } from "../tier2_runtime/plugin.ts";
import {
  createFireballCallDispatcher,
  type HostCallHandler,
  type GuestExitAction,
  type RequestGuestExit,
  ERRNO_ACCES,
  ERRNO_BUSY,
  ERRNO_FAULT,
  ERRNO_INVAL,
  ERRNO_NOSYS,
  ERRNO_SUCCESS,
  HostCallBridge,
  type RandomFill,
} from "../tier2_runtime/syscall.ts";
import { findExportedFunc, getFuncType } from "../tier2_runtime/wasm/module.ts";
import { VALTYPE_I32 } from "../tier2_runtime/wasm/opcodes.ts";
import type { IpcMessage } from "../tier1_interface/ipc.ts";
import { configuredPassthrough, SharedMapping, type PassthroughResource } from "../tier2_runtime/vmmio.ts";
import { controlUriFor, VsocRuntime } from "../tier2_runtime/vsoc.ts";
import { InMemoryDebuggerStream } from "../tier3_platform/debugger_stream.ts";
import { VIRQ_DEVICE_BASE, virqSlotIndex, virqSourceRow } from "../tier2_runtime/virq.ts";
import { StdioHalResolver, type HalDeviceInfo } from "../tier3_platform/hal_stdio.ts";
import { registerFireballCall } from "../tier3_platform/libfireball.ts";
import { BufferedPrintkSink } from "../tier3_platform/printk_console.ts";
import { openWasiFiles, type WasiFileGrant } from "../tier3_platform/host_vfs.ts";
import { captureWasiStrings, createStdioAccess, registerWasiPreview1 } from "../tier3_platform/wasi_preview1.ts";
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

/** Trusted boot configuration, independent of the guest's dynamic load history. */
export interface GuestBoot {
  readonly load: (runtime: VsocRuntime) => boolean;
  readonly entry: string;
  readonly args?: readonly WasmValue[];
  readonly receiver?: IpcEndpoint;
}

export interface CreateSystemOptions {
  readonly passthrough?: PassthroughResource;
  readonly guestBoot?: GuestBoot;
  readonly ipcRoutes?: readonly IpcEndpoint[];
  readonly mode?: RuntimeMode;
  readonly instanceId?: number;
  readonly configPath?: string;
  readonly config?: Partial<SystemConfig>;
  readonly logger?: LoggerPort;
  readonly printkSink?: FullPrintkSink;
  readonly clock?: () => bigint;
  readonly services?: readonly ServiceLoadDescriptor[];
  readonly measureInstructions?: boolean;
  readonly enableRpn?: boolean;
  readonly wasiRandomFill?: RandomFill;
  readonly wasiFiles?: readonly WasiFileGrant[];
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
  servicePhase(uri: string): ServicePhase | null;
  loadService(uri: string): ServiceLoadResult;
  startService(uri: string): boolean;
  stopService(uri: string): boolean;
  shutdownServices(): boolean;
  runGuest(
    name: string,
    exportName: string,
    args?: readonly WasmValue[],
    role?: SecurityRole,
    receiveUri?: string,
  ): Result<TaskId, SchedulerError | MemoryError | "guest_trapped" | "guest_busy">;
  destroy(): void;
}

function buildSystemConfig(options: CreateSystemOptions): SystemConfig {
  return loadSystemConfig(options.configPath, baseConfig => {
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
    return {
      ...baseConfig,
      ...options.config,
      reservedChannels: Object.freeze([...(options.config?.reservedChannels ?? baseConfig.reservedChannels)]),
      features: mergedFeatures,
    };
  });
}

function bindSharedMappings(memory: RuntimeMemory, vsoc: VsocRuntime): void {
  memory.onMapPage = (handle) => {
    if (!vsoc.currentMemory) return; // No guest mapping for a host-only allocation.
    const mapped = vsoc.currentMemory.allocAndMapShm(handle, memory);
    assert.notEqual(mapped, null, "Configured SHM mapping invariant failed");
  };
  const unmap = (handle: number) => vsoc.currentMemory?.unmapShared(handle);
  memory.onUnmapPage = unmap;
  memory.onOwnerChanged = (handle, _base, _prev, next) => {
    if (next === 0xff) vsoc.currentMemory?.unmapShared(handle);
  };
  memory.captureSharedMapping = (handle) => {
    const slotId = handle & 0xffff;
    const space = vsoc.currentMemory;
    const restore = space?.captureSharedMapping(slotId);
    if (space && restore) return () => space.sharesMappings(vsoc.currentMemory) && restore(memory);
  };
  memory.onUnmapShared = unmap;
}

function registerDedicatedHostCalls(
  hostCalls: HostCallBridge,
  vsoc: VsocRuntime,
  ipc: IpcRouter,
  config: SystemConfig,
  lastReceived: (IpcMessage | undefined)[],
  requestGuestExit: RequestGuestExit,
): void {
  registerFireballCall(hostCalls, createFireballCallDispatcher({
    bridge: hostCalls,
    ipc,
    maxTasks: config.maxTasks,
    requestGuestExit,
  }, lastReceived));
  const registerVirq = (bySlot: boolean): HostCallHandler => (args, _memory, _task, caller) => {
    const entry = vsoc.virqEntry(caller);
    if (!entry) return { kind: "ok", value: ERRNO_ACCES };
    const nodeId = Number(args[0] ?? -1) >>> 0;
    const value = Number(args[1] ?? -1) >>> 0;
    const funcIdx = bySlot ? virqSlotIndex(vsoc.currentExecContext!, value) : value;
    if (funcIdx === null) return { kind: "ok", value: ERRNO_INVAL };
    const res = vsoc.virq.registerPending(nodeId, funcIdx, entry);
    return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : res.error };
  };
  const registerType = { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] } as const;
  hostCalls.register("fireball", "virq_register", registerVirq(false), registerType);
  hostCalls.register("fireball", "virq_register_slot", registerVirq(true), registerType);
  hostCalls.register("fireball", "virq_unregister", (args, _memory, _task, caller) => {
    if (!vsoc.virqEntry(caller)) return { kind: "ok", value: ERRNO_ACCES };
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

function createExecutionPlugin(config: SystemConfig, options: CreateSystemOptions, ringSink: RuntimeEventSink | null, guest: GuestSlot) {
  let plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN;
  let jit: Wasm32JitPlugin | null = null;
  let dbg: Debugger | null = null;
  let dbgStream: InMemoryDebuggerStream | null = null;

  if (config.features.enableJit) {
    jit = new Wasm32JitPlugin(config, {
      events: ringSink ?? undefined,
      measureInstructions: options.measureInstructions,
      enableRpn: options.enableRpn ?? true,
    });
    plugin = jit;
  } else if (config.features.enableDebugger) {
    dbgStream = new InMemoryDebuggerStream();
    dbg = new Debugger(config, dbgStream, undefined, () => guest.active?.entryId);
    plugin = dbg;
  }

  return { plugin, jit, dbg, dbgStream };
}

interface GuestSlot {
  stopping: boolean;
  reclaimPlatform?: (id: TaskId) => void;
  readonly index: number;
  executing?: boolean;
  active?: VmBinding & { readonly isCurrent: () => boolean; entryId?: symbol };
}

function ownsEntry(vsoc: VsocRuntime, entryId: symbol | undefined): boolean {
  // TEST-VSOC-78: the first slice needs an idle entry, later slices need this exact call.
  return entryId === undefined ? !vsoc.exportBusy : vsoc.atSafePoint && vsoc.activeExportId === entryId;
}

function createRunGuest(
  coos: CoosKernel,
  ipc: IpcRouter,
  current: () => Pick<ReturnType<typeof createRuntime>, "vsoc" | "dbg">,
  memory: RuntimeMemory,
  guest: GuestSlot,
): SystemHandle["runGuest"] {
  return (name, exportName, args = [], role = "runtime", receiveUri) => {
    if (guest.active) return err("duplicate_task");
    const { vsoc, dbg } = current();
    if (vsoc.destroyed) return err("task_not_found");
    // A service can request shutdown and reenter before the next COOS boundary.
    if (guest.stopping) return err("guest_busy");
    if (vsoc.executionState === "trapped") return err("guest_trapped");
    if (vsoc.exportBusy) return err("guest_busy");
    if (receiveUri !== undefined) ipc.assertReceiver(receiveUri, role);
    let id = 0;
    const reg = coos.registerTask(name, role, () => {
      const binding = guest.active;
      assert.ok(binding && binding.taskId === id);
      const { entryId } = binding;
      if (!ownsEntry(vsoc, entryId)) return "done";
      // TEST-DBG-27: a scheduling turn alone does not release a debug stop.
      const action = dbg?.taskAction(entryId);
      if (action === "stopped") return "yield";
      if (!memory.hasTaskHeap()) throw new Error("Guest lost its task heap");
      if (vsoc.currentExecContext) vsoc.currentExecContext.caller_task_id = id;
      vsoc.deliverFromCoos(coos);
      guest.executing = true;
      try {
        const prep = entryId === undefined ? vsoc.prepareExport(exportName, args) : null;
        assert.ok(prep?.kind !== "busy", "Guest entry became busy during dispatch");
        let outcome = prep ?? (action === "step" ? vsoc.stepInstruction() : vsoc.resume(1_000_000, false, true));
        // Only the outer export relinquishes the COOS task and its reply obligation.
        if (outcome?.kind === "returned" && coos.currentTaskHasTransaction()) {
          outcome = vsoc.trapUnrepliedReturn();
        }
        binding.entryId = vsoc.activeExportId;
        dbg?.finishTaskSlice(action, outcome);
        if (outcome && outcome.kind !== "yield" && outcome.kind !== "pause") return "done";
        assert.ok(binding.entryId, "Suspended guest must retain its export identity");
        return "yield";
      } finally {
        guest.executing = false;
      }
    }, undefined, receiveUri);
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

function registerVsocControlTask(coos: CoosKernel, ipc: IpcRouter, current: () => VsocRuntime, slot: FixedTaskSlot): TaskId {
  const reg = coos.registerTask("vsoc_control_task", "core_service", () => {
    const recv = ipc.receiveMessage();
    if (!recv.ok) return "blocked";
    const cmdId = recv.value.entries.find(0x100_0000) ?? 0;
    const cmd = VSOC_CTL_CMDS[cmdId] ?? "status";
    const r = current().handleControlCommand(cmd);
    if (r.ok) {
      recv.value.entries.push({ typeScope: 1, keyId: 1, value: VSOC_STATE_CODES[r.value] ?? 0 });
    }
    ipc.replyMessage(recv.value, r.ok ? ERRNO_SUCCESS : ERRNO_INVAL);
    return ipc.receiveMessage().ok ? "yield" : "blocked";
  }, slot, current().controlUri);
  if (!reg.ok) throw new Error("Cannot bind vSoC control task");
  return reg.value;
}

function wireHalAndControl(
  hal: StdioHalResolver,
  current: () => VsocRuntime,
  ipc: IpcRouter,
  coos: CoosKernel,
  config: SystemConfig,
  sink: FullPrintkSink,
  plan: GuestEnvironment["plan"],
): number {
  hal.bindCoos(coos);
  const slots = plan.receivers;
  if (!slots) {
    sink.writeEvent(PRINTK_LEVEL_WARN, PRINTK_IPC_MSG_TOO_LARGE, 32, config.maxChannels);
    return 0;
  }
  const receivers = plan.drivers.map((driver, i) => {
    const task = hal.registerHalTask(coos, ipc, driver.uri, slots.drivers[i]!);
    if (!task.ok) throw new Error("Cannot bind HAL receiver: " + driver.uri);
    return task.value;
  });
  receivers.push(registerVsocControlTask(coos, ipc, current, slots.control));
  for (const id of receivers) {
    coos.runAsTask(id, () => ipc.receiveMessage());
    if (coos.getTaskState(id) !== "blocked_recv") throw new Error("Missing IPC receiver binding");
  }
  return receivers.length;
}

function wireVsoc(
  vsoc: VsocRuntime,
  hostCalls: HostCallBridge,
  ipc: IpcRouter,
  memory: RuntimeMemory,
  config: SystemConfig,
  coos: CoosKernel,
  dbg: Debugger | null,
  dbgStream: InMemoryDebuggerStream | null,
  ringSink: RuntimeEventSink | null,
  lastReceived: (IpcMessage | undefined)[],
  requestGuestExit: RequestGuestExit,
  plan: ReturnType<typeof planTasks>,
): void {
  vsoc.setVdmaHandler({
    transfer: (dst, src, len, space, caller) => space.transferVdma(dst, src, len, caller),
  });
  registerDedicatedHostCalls(hostCalls, vsoc, ipc, config, lastReceived, requestGuestExit);
  bindSharedMappings(memory, vsoc);
  if (dbg) {
    dbg.attach(vsoc, dbgStream ?? undefined, ringSink ?? undefined);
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
): { readonly eventRing: RuntimeEventRing | null; readonly profiler: GuestProfiler | null; readonly eventSink: RuntimeEventSink; readonly ringSink: RuntimeEventSink | null } {
  const clock = options.clock ?? (() => process.hrtime.bigint());
  const clockIsEstimated = options.clock === undefined;
  const eventRing = config.features.enableObservability
    ? new RuntimeEventRing(config.observabilityRingCapacity, 1_000_000_000, 0, isSafePoint)
    : null;
  const profiler = config.features.enableProfiler ? new GuestProfiler(options.logger ?? logger, config) : null;
  const eventSink = createTimedEventSink(eventRing, profiler, clock, clockIsEstimated);
  // Candidate startup, JIT and debugger events only go to the ring.
  const ringSink = eventRing && profiler
    ? createTimedEventSink(eventRing, null, clock, clockIsEstimated)
    : eventRing ? eventSink : null;
  return { eventRing, profiler, eventSink, ringSink };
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

interface GuestEnvironment extends Pick<SystemHandle, "config" | "coos" | "memory" | "ipc" | "hal" | "hostCalls" | "logger"> {
  readonly options: CreateSystemOptions;
  readonly passthrough?: PassthroughResource;
  readonly guest: GuestSlot;
  readonly plan: ReturnType<typeof planTasks> & Pick<ReturnType<typeof planRoutes>, "drivers">;
  readonly sink: FullPrintkSink;
  readonly lastReceived: (IpcMessage | undefined)[];
  readonly acquireMetadata: () => ReturnType<RuntimeMemory["metadataLoan"]>;
}

function createRuntime(
  env: GuestEnvironment,
  events: ReturnType<typeof createObservability>,
  requestGuestExit: RequestGuestExit,
) {
  const { config, options, guest, plan, coos, hostCalls, logger, hal, ipc, memory, lastReceived } = env;
  const { eventSink, ringSink } = events;
  const metadata = env.acquireMetadata();
  let candidate: VsocRuntime | undefined;
  try {
    const plugins = createExecutionPlugin(config, options, ringSink, guest);
    // A failed effective address can exceed u32. Narrow only the diagnostic
    // word, after the interpreter has checked the full address.
    const trapLog: LoggerPort = {
      logEvent(level, id, pc, detail, extra) { logger.logEvent(level, id, pc, detail >>> 0, extra); },
    };
    const interpreter = new WasmInterpreter(
      config, hostCalls, eventSink, plugins.plugin, plugins.dbg ? false : options.enableRpn ?? true, trapLog,
    );
    candidate = new VsocRuntime(config, interpreter, startupDiagnostics(ringSink), metadata, guest.index,
      memory, env.passthrough, () => coos.getCurrentTask()?.id ?? null);
    let strings: ReturnType<typeof captureWasiStrings> | undefined = captureWasiStrings(options.wasiArgs, options.wasiEnv);
    candidate.onMemoryChanged = space => {
      // Only destruction publishes null. Module reloads keep the guest snapshot.
      if (space === null) strings = undefined;
      coos.publishInterruptReceiver(space !== null);
      hal.bindDynamicSpace(space);
    };
    wireVsoc(candidate, hostCalls, ipc, memory, config, coos, plugins.dbg, plugins.dbgStream,
      ringSink, lastReceived, requestGuestExit, plan);
    guest.reclaimPlatform = id => candidate?.currentMemory?.reclaimPassthrough(id);
    const files = options.wasiFiles?.length ? openWasiFiles(options.wasiFiles) : undefined;
    return { vsoc: candidate, accessStdio: createStdioAccess(), files, strings: () => strings, ...plugins };
  } catch (error) {
    if (candidate) candidate.destroy();
    else metadata.release();
    throw error;
  }
}

/** Guest lifetimes share COOS, host services and the reserved VM slot. */
function superviseGuest(env: GuestEnvironment, cleanups: (() => void)[]) {
  const { config, options, guest, plan, coos, logger, hal, ipc, memory, sink } = env;
  const events = createObservability(config, options, logger, () => current?.vsoc.atSafePoint ?? true);
  const boot = options.guestBoot && {
    receiver: options.guestBoot.receiver && { ...options.guestBoot.receiver },
    load: options.guestBoot.load, entry: options.guestBoot.entry, args: options.guestBoot.args?.slice() ?? [],
  };
  let pendingExit: GuestExitAction | undefined;
  let current: ReturnType<typeof createRuntime>;
  const runGuest = createRunGuest(coos, ipc, () => current, memory, guest);

  function requestGuestExit(caller: TaskId | undefined, action: GuestExitAction): number {
    if (action === "restart" && !boot) return ERRNO_NOSYS;
    if (!guest.executing || !guest.active?.isCurrent() || caller !== guest.active.taskId) return ERRNO_ACCES;
    if ((action === "restart" && guest.stopping) || pendingExit || coos.currentTaskHasTransaction()) return ERRNO_BUSY;
    pendingExit = action;
    return ERRNO_SUCCESS;
  }

  registerWasiPreview1(env.hostCalls, hal, sink, {
    randomFill: options.wasiRandomFill,
    strings: () => current.strings(),
    stdinIsEof: () => hal.isStdinEof(),
    files: () => current.vsoc.destroyed ? undefined : current.files,
    accessStdio: (fd, close) => !current.vsoc.destroyed && current.accessStdio(fd, close),
    procExit(args, _memory, caller) {
      const status = requestGuestExit(caller, "halt");
      if (status === ERRNO_BUSY) return { kind: "trap", message: "proc_exit while IPC or exit is pending" };
      if (status !== ERRNO_SUCCESS) return { kind: "trap", message: "proc_exit outside the running guest" };
      return { kind: "exit", code: Number(args[0] ?? 0) >>> 0 };
    },
  });

  function retireRuntime(): void {
    current.vsoc.destroy();
    const debugId = plan.debuggerSlot?.id;
    if (debugId !== undefined && coos.getTaskState(debugId)) coos.terminateTask(debugId);
  }

  function startGuest(runtime: VsocRuntime): boolean {
    runtime.setServiceCount(serviceCount);
    if (!boot) return true;
    if (!boot.load(runtime) || !runtime.currentExecContext || guest.stopping) return false;
    const mod = runtime.currentExecContext.mod;
    const entry = findExportedFunc(mod, boot.entry);
    if (entry === null || getFuncType(mod, entry)?.params.length !== boot.args.length) return false;
    runtime.onRestart = () => {
      if (runtime !== current.vsoc || guest.stopping || guest.active || coos.state === "shutdown") return false;
      retireRuntime();
      return restartAfterExit();
    };
    return runGuest("guest", boot.entry, boot.args, boot.receiver?.role, boot.receiver?.uri).ok;
  }

  function restartAfterExit(): boolean {
    if (guest.stopping || coos.state === "shutdown") return false;
    current = createRuntime(env, events, requestGuestExit);
    let started = false;
    try {
      started = startGuest(current.vsoc);
      return started;
    } finally {
      if (!started) retireRuntime();
    }
  }

  if (config.features.enableJit) {
    const jitRegion = memory.acquireJitCache();
    if (jitRegion.ok) cleanups.push(() => memory.releaseJitCache());
  }
  current = createRuntime(env, events, requestGuestExit);
  cleanups.push(retireRuntime);
  const serviceCount = wireHalAndControl(hal, () => current.vsoc, ipc, coos, config, sink, plan);
  if (!startGuest(current.vsoc)) throw new Error("Cannot boot guest");
  return {
    get current() { return current; },
    runGuest,
    eventRing: events.eventRing,
    profiler: events.profiler,
    stop() { guest.stopping = true; },
    restartAfterExit,
    afterReclaim() {
      const action = pendingExit;
      if (!action) return;
      pendingExit = undefined;
      retireRuntime();
      // The exit hook runs before COOS releases the old dynamic ID.
      return action === "restart" && !guest.stopping && coos.state !== "shutdown";
    },
  };
}

/** The stdio profile numbers device sources from zero, HAL handles from one.
 * Validate the selected routes against the actual URI index before publication. */
export function validatePlatformBindings(
  devices: readonly HalDeviceInfo[], hal: Pick<StdioHalResolver, "getInterface">, capacity: number,
): void {
  for (const [i, device] of devices.entries()) {
    const source = device.handle - 1;
    assert.ok(virqSourceRow(capacity, VIRQ_DEVICE_BASE + source, source) !== undefined, "Invalid IRQ source");
    assert.ok(!devices.some((other, j) => j < i && other.handle === device.handle), "Duplicate IRQ source");
    const driver = hal.getInterface(device.uri);
    assert.ok(device.implemented && driver.ok && driver.value === device.handle, "Unbound HAL driver: " + device.uri);
  }
}

function planRoutes(config: SystemConfig, options: CreateSystemOptions, hal: StdioHalResolver,
                    instanceId: number) {
  const enabled = builtinIpcEnabled(config);
  const receiver = options.guestBoot?.receiver;
  const control = controlUriFor(instanceId);
  const selected = hal.getDeviceRegistry().filter(dev => dev.implemented);
  validatePlatformBindings(selected, hal, config.maxHalInterfaces);
  const managed = options.services ?? [];
  for (const uri of [control, ...selected.map(d => d.uri)]) {
    assert.ok(uri !== receiver?.uri && !managed.some(s => s.name === uri), "Duplicate service URI: " + uri);
  }
  assert.ok(!receiver || !managed.some(s => s.name === receiver.uri), "Duplicate guest receiver URI");
  const pinned = [...(options.ipcRoutes ?? [])];
  if (receiver) pinned.push(receiver);
  const routes: ServiceRoute[] = pinned.map(({ uri, role, channel }) => ({ uri, role, channel }));
  const builtinCount = enabled ? 1 + selected.length : 0;
  assert.ok(builtinCount + routes.length <= config.maxRouterServices, "Insufficient IPC routes");
  const reserved = [...config.reservedChannels, ...routes.map(r => r.channel)];
  const channels = planIpcChannels(config.maxChannels, builtinCount, reserved, enabled ? 15 : 0);
  const platform = enabled ? hal.planIpc(channels.slice(1)) : undefined;
  if (platform) routes.push({ uri: control, role: "core_service", channel: channels[0]! }, ...platform.routes);
  return { routes, drivers: enabled ? selected : [] };
}

export function createSystem(options: CreateSystemOptions = {}): SystemHandle {
  const cleanups: (() => void)[] = [];
  try {
    const config = Object.freeze(buildSystemConfig(options));
    const passthrough = configuredPassthrough(config.vsocPassthroughBase, options.passthrough);
    const instanceId = resolveInstanceId(options, config);
    const guest: GuestSlot = { index: instanceId, stopping: false };
    // The runtime outlives individual runGuest tasks. Only setup can request its loan.
    let starting: RuntimeBinding | undefined;
    const loanIds = new LoanIds(config.maxLoanIds);
    const hal = new StdioHalResolver(
      config.maxHalBuffers,
      config.halBufferSize,
      config.maxHalPollables,
      config.maxHalInterfaces,
      loanIds,
    );
    const { routes, drivers } = planRoutes(config, options, hal, instanceId);
    const tasks = planTasks(config, options.services?.length ?? 0, drivers.length);
    const plan = { ...tasks, drivers };
    const printk = new BufferedPrintkSink(true, config.logMaxRecordSize);
    const sink: FullPrintkSink = options.printkSink ?? printk;
    // COOS alone emits synchronous exit events. The hook is private after composition.
    let onExit: ((id: TaskId) => void) | undefined;
    const coos = new CoosKernel(config, sink, undefined, options.clock, id => onExit?.(id), tasks.fixed);
    cleanups.push(() => coos.shutdown());
    const services = planServices(options.services ?? [], tasks.services);
    const { memory, ipc } = RuntimeMemory.withIpc(config, coos, {
      routes: routes.map(services.bind),
      currentVm: () => guest.active?.isCurrent() ? guest.active : undefined,
      currentRuntime: () => starting,
      pageMapper: SharedMapping,
      loanIds,
      printk: sink,
    });
    const lastReceived = new Array<IpcMessage | undefined>(config.maxTasks + 1).fill(undefined);
    const manager = services.start(coos, ipc, resumeStops);
    let afterGuestExit: (() => void) | undefined;
    onExit = id => manager.taskExited(id, () => {
      lastReceived[id] = undefined;
      const vm = guest.active?.taskId === id ? guest.active : undefined;
      hal.reclaimTaskBuffers(id);
      guest.reclaimPlatform?.(id);
      memory.reclaimTaskResources(id, vm);
      if (vm) guest.active = undefined;
      ipc.reclaimTaskBlocks(id);
      if (vm) afterGuestExit?.();
    });
    const hostCalls = new HostCallBridge(config.maxHostCalls);
    const logger = createConfiguredLogger(config, sink);
    const interruptPending = () => coos.reschedulePending;
    coos.onIdle(() => logger.flush(undefined, interruptPending));
    const supervisor = superviseGuest({
      config, options, passthrough, guest, plan, coos, logger, hal, ipc, memory, sink, hostCalls, lastReceived,
      acquireMetadata() {
        starting = { slot: instanceId, runtime: instanceId + 1 };
        try {
          const arena = memory.acquireRuntimeArena(starting.runtime);
          if (!arena.ok) throw new Error("Cannot acquire runtime metadata arena");
          return memory.metadataLoan(arena.value);
        } finally {
          starting = undefined;
        }
      },
    }, cleanups);
    let restartPending = false;
    let stopsPending = false;
    let destroyRequested = false;
    let closing = false;
    afterGuestExit = () => {
      if (supervisor.afterReclaim()) {
        restartPending = true;
        coos.onTaskBoundary = resumeBoundary;
      }
    };

    // A guest restart and a deferred service stop can share the same boundary.
    function resumeBoundary(): void {
      coos.onTaskBoundary = undefined;
      if (restartPending) {
        restartPending = false;
        supervisor.restartAfterExit();
      }
      if (stopsPending) resumeStops();
    }

    function resumeStops(): boolean {
      if (closing) return true;
      const result = manager.progressStops();
      stopsPending = result === "busy" || (destroyRequested && !!coos.getCurrentTask());
      if (stopsPending) coos.onTaskBoundary = resumeBoundary;
      else if (destroyRequested) {
        closing = true;
        hal.quiesceInterrupts(() => runCleanups(cleanups));
      }
      return result === "complete";
    }

    function shutdownServices(): boolean {
      supervisor.stop();
      manager.requestShutdown();
      return resumeStops();
    }
    const destroy = (): void => {
      if (destroyRequested) return;
      destroyRequested = true;
      shutdownServices();
    };

    return {
      config,
      printk,
      logger,
      coos,
      memory,
      ipc,
      hal,
      services: manager.services,
      servicePhase: manager.servicePhase,
      loadService: manager.loadService,
      startService: manager.startService,
      stopService: manager.stopService,
      hostCalls,
      eventRing: supervisor.eventRing,
      profiler: supervisor.profiler,
      get vsoc() { return supervisor.current.vsoc; },
      get jit() { return supervisor.current.jit; },
      get debugger() { return supervisor.current.dbg; },
      get debuggerStream() { return supervisor.current.dbgStream; },
      runGuest: supervisor.runGuest,
      shutdownServices,
      destroy,
    };
  } catch (error) {
    runCleanups(cleanups);
    throw error;
  }
}
