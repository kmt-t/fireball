import type { SystemConfig } from "../tier1_core/config.ts";
import { BumpArena, RingBuffer } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result, type TaskId } from "../tier1_core/types.ts";
import { ExecutionContext, WasmInterpreter, type ExecOutcome } from "./interpreter.ts";
import { TRAP_UNSUPPORTED, type WasmValue } from "./execution_context.ts";
import { EVENT_KIND_MODULE_LOADED, type RuntimeEventSink } from "./observability.ts";
import { VirqController } from "./virq.ts";
import { LinearMemory, VmmioSpace, WASM_PAGE_SIZE, type VdmaHandler } from "./vmmio.ts";
import { forEachDataSegment, loadWasmModule, type ImmutableGlobalImport, type WasmLoadError, type WasmModuleView } from "./wasm/module.ts";

export interface GuestImports {
  readonly globals?: readonly ImmutableGlobalImport[];
  readonly memories?: readonly { module: string; name: string; memory: LinearMemory }[];
}

/**
 * Tier 2 VsocRuntime ({OneRuntimeOneGuest}): owns one guest instance's lifecycle,
 * linear memory/vMMIO view, active ExecutionContext, and vIRQ event queue.
 * Wiring is performed strictly outside in composition/create_system.ts.
 */
export type VsocState = "stopped" | "running" | "paused" | "breakpoint_hit" | "trapped";

export class VsocRuntime {
  private readonly config: SystemConfig;
  private readonly interpreter: WasmInterpreter;
  private readonly startupEvents: RuntimeEventSink;
  private readonly virqQueue: RingBuffer<InterruptEvent>;
  readonly virq: VirqController;
  private metadataArena: BumpArena;
  private state: VsocState = "stopped";
  private memory: VmmioSpace | null = null;
  private execContext: ExecutionContext | null = null;
  private lastExecOutcome: ExecOutcome | null = null;

  constructor(config: SystemConfig, interpreter: WasmInterpreter, startupEvents: RuntimeEventSink) {
    this.config = config;
    this.interpreter = interpreter;
    this.startupEvents = startupEvents;
    this.virqQueue = new RingBuffer<InterruptEvent>(config.interruptQueueCapacity);
    this.virq = new VirqController(1 + 4 + config.maxHalInterfaces);
    this.metadataArena = new BumpArena(config.runtimeArenaBytes);
  }

  private vdmaHandler?: VdmaHandler;

  setVdmaHandler(handler: VdmaHandler | null): void {
    this.vdmaHandler = handler ?? undefined;
    if (this.memory) this.memory.vdmaHandler = this.vdmaHandler;
  }

  get executionState(): VsocState {
    return this.state;
  }

  get currentExecContext(): ExecutionContext | null {
    return this.execContext;
  }

  get currentMemory(): VmmioSpace | null {
    return this.memory;
  }

  get interpreterInstance(): WasmInterpreter {
    return this.interpreter;
  }

  get lastOutcome(): ExecOutcome | null {
    return this.lastExecOutcome;
  }

  private initializeMemory(mod: WasmModuleView, supplied?: LinearMemory): Result<VmmioSpace, WasmLoadError> {
    const limit = this.config.maxLinearMemoryPages;
    const declaredMax = mod.memoryLimits?.maxPages ?? null;
    const backing = supplied ?? new LinearMemory(
      mod.memoryLimits?.initialPages ?? 1, Math.min(declaredMax ?? limit, limit), declaredMax,
    );
    const vmmio = new VmmioSpace(backing, backing.maxPages, this.config.vmmioMaxPtes, this.config.vmmioTlbEntries,
      this.config.maxShmBlocks, this.config.maxShmPages);
    vmmio.vdmaHandler = this.vdmaHandler;
    let segError: number | null = null;
    const copied = forEachDataSegment(mod, (offset, data) => {
      const wrote = vmmio.writeSlice(offset, data);
      if (!wrote.ok) segError = offset;
      return wrote.ok;
    });
    if (!copied) return err({ code: "invalid_wasm_binary", message: `Data segment OOB at ${segError}` });
    return ok(vmmio);
  }

  private activeDepth = 0;

  get atSafePoint(): boolean {
    return this.activeDepth === 0;
  }

  private executing<T>(body: () => T): T {
    this.activeDepth++;
    try {
      return body();
    } finally {
      this.activeDepth--;
    }
  }

  load(bytes: Uint8Array, callerTaskId?: TaskId, imports?: GuestImports): Result<WasmModuleView, WasmLoadError> {
    return this.executing(() => this.loadImpl(bytes, callerTaskId, imports));
  }

  private loadImpl(bytes: Uint8Array, callerTaskId?: TaskId, imports?: GuestImports): Result<WasmModuleView, WasmLoadError> {
    // GOTCHA-VSOC-01: keep the published guest and its arena intact until commit.
    const arena = this.execContext ? new BumpArena(this.config.runtimeArenaBytes) : this.metadataArena;
    if (!this.execContext) {
      this.state = "trapped";
      this.lastExecOutcome = null;
      arena.reset();
    }
    let supplied: LinearMemory | undefined;
    const loaded = loadWasmModule(bytes, arena, {
      importedGlobals: imports?.globals,
      resolveMemory: (module, name, limits) => {
        const host = imports?.memories?.findLast((m) => m.module === module && m.name === name)?.memory;
        if (!host || host.maxPages > this.config.maxLinearMemoryPages) return null;
        // GOTCHA-LOAD-02: the import minimum is a constraint, not an allocation size.
        if (host.buffer.byteLength < limits.initialPages * WASM_PAGE_SIZE) return null;
        if (limits.maxPages !== null && (host.declaredMax === null || host.declaredMax > limits.maxPages)) return null;
        supplied = host;
        return host.buffer.byteLength;
      },
      maxFunctions: this.config.maxFunctions,
      maxTypes: this.config.maxTypes,
      maxImports: this.config.maxImports,
      maxGlobals: this.config.maxGlobals,
      maxLocals: this.config.maxLocals,
      maxFunctionArguments: this.config.maxFunctionArguments,
      maxNestingDepth: this.config.maxNestingDepth,
      maxLinearMemoryPages: this.config.maxLinearMemoryPages,
      maxValueStack: this.config.maxValueStack,
      annotationPoolBytesPerBodyByte: this.config.annotationPoolBytesPerBodyByte,
      enableRpn: this.interpreter.enableRpn,
    });
    if (!loaded.ok) return loaded;
    const mod = loaded.value;
    const memory = this.initializeMemory(mod, supplied);
    if (!memory.ok) return memory;
    const candidate = new ExecutionContext(mod, memory.value, this.config, callerTaskId);
    let startOutcome: ExecOutcome | null = null;
    if (mod.startFuncIndex !== null) {
      // The candidate must not rebind the active JIT, debugger or call stack.
      const starter = new WasmInterpreter(this.config, this.interpreter.hostCalls, this.startupEvents,
        undefined, this.interpreter.enableRpn);
      startOutcome = starter.prepareCall(candidate, mod.startFuncIndex, [])
        ?? starter.run(candidate, 1_000_000, true);
      if (startOutcome.kind !== "returned") {
        if (!this.execContext) this.lastExecOutcome = startOutcome;
        return err({
          code: "invalid_wasm_binary",
          message: startOutcome.kind === "trap" ? `start trap: ${startOutcome.reason}` : `start halted: ${startOutcome.kind}`,
        });
      }
    }
    this.interpreter.onModuleLoaded(candidate);
    this.metadataArena = arena;
    this.lastExecOutcome = startOutcome;
    this.memory = memory.value;
    if (this.execContext) {
      this.interpreter.retireGuest(this.execContext);
      this.virqQueue.clear();
      this.virq.clear();
    }
    this.execContext = candidate;
    this.state = "stopped";
    this.interpreter.events.record({ kind: EVENT_KIND_MODULE_LOADED, moduleId: 0, value: mod.functions.length });
    return ok(mod);
  }

  prepareExport(exportName: string, args: readonly WasmValue[] = [], rawBits?: readonly WasmValue[]): ExecOutcome | null {
    return this.executing(() => this.prepareExportImpl(exportName, args, rawBits));
  }

  private prepareExportImpl(exportName: string, args: readonly WasmValue[] = [], rawBits?: readonly WasmValue[]): ExecOutcome | null {
    if (!this.execContext) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, trapCode: TRAP_UNSUPPORTED, reason: "No module loaded" };
    }
    const res = this.interpreter.prepareExportCall(this.execContext, exportName, args, rawBits);
    if (res) {
      this.lastExecOutcome = res;
      this.updateStateFromOutcome(res);
      return res;
    }
    this.state = "running";
    return null;
  }

  resume(maxSteps = 1_000_000, continueOnYield = false): ExecOutcome {
    return this.executing(() => this.resumeImpl(maxSteps, continueOnYield));
  }

  private resumeImpl(maxSteps = 1_000_000, continueOnYield = false): ExecOutcome {
    if (!this.execContext) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, trapCode: TRAP_UNSUPPORTED, reason: "No module loaded" };
    }
    this.state = "running";
    const outcome = this.interpreter.run(this.execContext, maxSteps, continueOnYield);
    this.lastExecOutcome = outcome;
    this.updateStateFromOutcome(outcome);
    return outcome;
  }

  stepInstruction(): ExecOutcome | null {
    return this.executing(() => this.stepInstructionImpl());
  }

  private stepInstructionImpl(): ExecOutcome | null {
    if (!this.execContext) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, trapCode: TRAP_UNSUPPORTED, reason: "No module loaded" };
    }
    const res = this.interpreter.stepOne(this.execContext);
    this.lastExecOutcome = res;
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
