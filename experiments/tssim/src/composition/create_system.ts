import { loadSystemConfig, validateSystemConfig, type SystemConfig } from "../tier1_core/config.ts";
import { CoosKernel } from "../tier1_core/coos.ts";
import { IpcRouter } from "../tier1_interface/ipc.ts";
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
import { HostCallBridge } from "../tier2_runtime/syscall.ts";
import { VsocRuntime } from "../tier2_runtime/vsoc.ts";
import { InMemoryDebuggerStream } from "../tier3_platform/debugger_stream.ts";
import { StdioHalResolver } from "../tier3_platform/hal_stdio.ts";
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
  readonly configPath?: string;
  readonly config?: Partial<SystemConfig>;
  readonly logger?: LoggerPort;
  readonly measureInstructions?: boolean;
  readonly enableRpn?: boolean;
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

function bindSharedMappings(memory: RuntimeMemory, vsoc: VsocRuntime): void {
  memory.captureSharedMapping = (handle) => {
    const space = vsoc.currentMemory;
    const restore = space?.captureSharedMapping(handle);
    if (restore) return () => space === vsoc.currentMemory && restore();
  };
  memory.onUnmapShared = (handle) => vsoc.currentMemory?.unmapShared(handle);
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

export function createSystem(options: CreateSystemOptions = {}): SystemHandle {
  const config = buildSystemConfig(options);

  const printk = new BufferedPrintkSink();
  const coos = new CoosKernel(config, printk);
  const memory = new RuntimeMemory(config);
  const ipc = new IpcRouter(config, coos, memory);
  const hal = new StdioHalResolver(
    config.maxHalBuffers,
    config.halBufferSize,
    config.maxHalPollables,
    config.maxHalInterfaces,
  );
  const hostCalls = new HostCallBridge(config.maxHostCalls);
  registerWasiPreview1(hostCalls, hal);

  const eventRing = config.features.enableObservability
    ? new RuntimeEventRing(config.observabilityRingCapacity, 0, 0, (): boolean => vsoc.atSafePoint)
    : null;
  const logger = new Logger(config.logBufferSize, printk, config.features.enableProfiler ? LOG_LEVEL_DEBUG : undefined);
  const interruptPending = () => coos.reschedulePending;
  coos.onIdle(() => logger.flush(undefined, interruptPending));
  const profiler = config.features.enableProfiler ? new GuestProfiler(options.logger ?? logger) : null;
  const eventSink = selectEventSink(eventRing, profiler);

  const { plugin, jit, dbg, dbgStream } = createExecutionPlugin(config, options, eventRing);
  const interpreter = new WasmInterpreter(
    config, hostCalls, eventSink, plugin, dbg ? false : options.enableRpn ?? true, logger,
  );
  const vsoc = new VsocRuntime(config, interpreter, startupDiagnostics(eventRing));
  bindSharedMappings(memory, vsoc);
  if (dbg) {
    dbg.attachRuntime(vsoc);
  }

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
  };
}
