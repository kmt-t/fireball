import type { SystemConfig } from "../tier1_core/config.ts";
import { RingBuffer } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result, type TaskId } from "../tier1_core/types.ts";
import { ExecutionState, WasmInterpreter, type ExecOutcome } from "./interpreter.ts";
import type { RuntimeEventSink } from "./observability.ts";
import type { WasmValue } from "./plugin.ts";
import { VmmioSpace } from "./vmmio.ts";
import { loadWasmModule, type WasmLoadError, type WasmModuleView } from "./wasm/module.ts";

/**
 * Tier 2 VsocRuntime ({OneRuntimeOneGuest}): owns one guest instance's lifecycle,
 * linear memory/vMMIO view, active ExecutionState, and vIRQ event queue.
 * Wiring is performed strictly outside in composition/create_system.ts.
 */
export type VsocState = "stopped" | "running" | "paused" | "breakpoint_hit" | "trapped";

export class VsocRuntime {
  private readonly config: SystemConfig;
  private readonly interpreter: WasmInterpreter;
  private readonly events: RuntimeEventSink;
  private readonly virqQueue: RingBuffer<InterruptEvent>;
  private state: VsocState = "stopped";
  private moduleView: WasmModuleView | null = null;
  private memory: VmmioSpace | null = null;
  private execState: ExecutionState | null = null;
  private lastExecOutcome: ExecOutcome | null = null;

  constructor(config: SystemConfig, interpreter: WasmInterpreter, events: RuntimeEventSink) {
    this.config = config;
    this.interpreter = interpreter;
    this.events = events;
    this.virqQueue = new RingBuffer<InterruptEvent>(config.interruptQueueCapacity);
  }

  get executionState(): VsocState {
    return this.state;
  }

  get currentExecContext(): ExecutionState | null {
    return this.execState;
  }

  get currentMemory(): VmmioSpace | null {
    return this.memory;
  }

  get lastOutcome(): ExecOutcome | null {
    return this.lastExecOutcome;
  }

  load(bytes: Uint8Array, callerTaskId?: TaskId): Result<WasmModuleView, WasmLoadError> {
    const loaded = loadWasmModule(bytes);
    if (!loaded.ok) {
      this.state = "trapped";
      return loaded;
    }
    const mod = loaded.value;
    const initPages = mod.memoryLimits?.initialPages ?? 1;
    const maxPages = Math.min(
      mod.memoryLimits?.maxPages ?? this.config.maxLinearMemoryPages,
      this.config.maxLinearMemoryPages,
    );
    const vmmio = new VmmioSpace(initPages, Math.max(initPages, maxPages));
    for (const seg of mod.dataSegments) {
      const wrote = vmmio.writeSlice(seg.offset, seg.bytes);
      if (!wrote.ok) {
        this.state = "trapped";
        return err({ code: "invalid_wasm_binary", message: `Data segment OOB at ${seg.offset}` });
      }
    }
    this.moduleView = mod;
    this.memory = vmmio;
    this.execState = new ExecutionState(mod, vmmio, this.config, callerTaskId);
    this.state = "stopped";
    this.events.emit({ kind: "module_loaded", funcCount: mod.functions.length });
    return ok(mod);
  }

  prepareExport(exportName: string, args: readonly WasmValue[] = []): ExecOutcome | null {
    if (!this.execState) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, reason: "No module loaded" };
    }
    const res = this.interpreter.prepareExportCall(this.execState, exportName, args);
    if (res) {
      this.state = "trapped";
      return res;
    }
    this.state = "running";
    return null;
  }

  resume(maxSteps = 1_000_000): ExecOutcome {
    if (!this.execState) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, reason: "No module loaded" };
    }
    this.state = "running";
    const outcome = this.interpreter.run(this.execState, maxSteps);
    this.lastExecOutcome = outcome;
    this.updateStateFromOutcome(outcome);
    return outcome;
  }

  stepInstruction(): ExecOutcome | null {
    if (!this.execState) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, reason: "No module loaded" };
    }
    const res = this.interpreter.stepOne(this.execState);
    if (res) {
      this.updateStateFromOutcome(res);
    } else {
      this.state = "paused";
    }
    return res;
  }

  callExport(exportName: string, args: readonly WasmValue[] = [], maxSteps = 1_000_000): ExecOutcome {
    const prepErr = this.prepareExport(exportName, args);
    if (prepErr) return prepErr;
    return this.resume(maxSteps);
  }

  dispatchInterruptEvent(event: InterruptEvent): boolean {
    return this.virqQueue.push(event);
  }

  drainVirq(): InterruptEvent[] {
    const out: InterruptEvent[] = [];
    while (true) {
      const ev = this.virqQueue.pop();
      if (ev === undefined) break;
      out.push(ev);
    }
    return out;
  }

  private updateStateFromOutcome(outcome: ExecOutcome): void {
    switch (outcome.kind) {
      case "returned":
      case "exit":
        this.state = "stopped";
        break;
      case "yield":
        this.state = "paused";
        break;
      case "pause":
        this.state = "breakpoint_hit";
        break;
      case "trap":
        this.state = "trapped";
        break;
    }
  }
}
