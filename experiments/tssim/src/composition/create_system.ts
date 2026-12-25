import { loadSystemConfig, validateSystemConfig, type SystemConfig } from "../tier1_core/config.ts";
import { CoosKernel } from "../tier1_core/coos.ts";
import { IpcRouter } from "../tier1_interface/ipc.ts";
import { WasmInterpreter } from "../tier2_runtime/interpreter.ts";
import { RuntimeMemory } from "../tier2_runtime/memory.ts";
import {
  createMultiEventSink,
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
import { GuestProfiler, type LoggerPort } from "../tier3_plugins/profiler.ts";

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
    ? new RuntimeEventRing(config.observabilityRingCapacity)
    : null;
  const profiler =
    config.features.enableProfiler && options.logger
      ? new GuestProfiler(options.logger)
      : null;
  let eventSink: RuntimeEventSink = NOOP_EVENT_SINK;
  if (eventRing && profiler) {
    eventSink = createMultiEventSink(eventRing, profiler);
  } else if (eventRing) {
    eventSink = eventRing;
  } else if (profiler) {
    eventSink = profiler;
  }

  let plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN;
  let jit: Wasm32JitPlugin | null = null;
  let dbg: Debugger | null = null;
  let dbgStream: InMemoryDebuggerStream | null = null;

  if (config.features.enableJit) {
    jit = new Wasm32JitPlugin(config, {
      measureInstructions: options.measureInstructions,
      enableRpn: options.enableRpn ?? true,
    });
    plugin = jit;
  } else if (config.features.enableDebugger) {
    dbgStream = new InMemoryDebuggerStream();
    dbg = new Debugger(config, dbgStream);
    plugin = dbg;
  }

  const interpreter = new WasmInterpreter(config, hostCalls, eventSink, plugin, dbg ? false : options.enableRpn ?? true);
  const vsoc = new VsocRuntime(config, interpreter, eventSink);
  memory.onUnmapShared = (handle) => vsoc.currentMemory?.unmapShared(handle);
  if (dbg) {
    dbg.attachRuntime(vsoc);
  }

  return {
    config,
    printk,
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
