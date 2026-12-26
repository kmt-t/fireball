import type { SystemConfig } from "../tier1_core/config.ts";
import { BumpArena, RingBuffer } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result, type TaskId } from "../tier1_core/types.ts";
import { ExecutionContext, WasmInterpreter, type ExecOutcome } from "./interpreter.ts";
import { TRAP_NONE, TRAP_UNSUPPORTED, type ImportedModuleFunc, type WasmTable, type WasmValue } from "./execution_context.ts";
import { LOG_LEVEL_ERROR } from "./logging.ts";
import { EVENT_KIND_MODULE_LOADED, EVENT_KIND_TRAP, type RuntimeEventSink } from "./observability.ts";
import { VIRQ_RET_PASS_THROUGH, VIRQ_RET_REJECT, VirqController } from "./virq.ts";
import {
  createReadOnlyPageHandler,
  LinearMemory,
  VMMIO_HOOK_IPCR,
  VMMIO_HOOK_VIRQ,
  VMMIO_IPCR_BASE,
  VMMIO_PAGE_SIZE,
  VmmioSpace,
  WASM_PAGE_SIZE,
  type MmioDeviceHandler,
  type VdmaHandler,
} from "./vmmio.ts";
import {
  decodeRomName,
  forEachDataSegment,
  loadWasmModule,
  type FuncType,
  type ImmutableGlobalImport,
  type WasmLoadError,
  type WasmModuleView,
} from "./wasm/module.ts";

export interface GuestImports {
  readonly moduleName?: string;
  readonly strictImports?: boolean;
  readonly globals?: readonly ImmutableGlobalImport[];
  readonly memories?: readonly { module: string; name: string; memory: LinearMemory }[];
  readonly tables?: readonly { module: string; name: string; table: WasmTable }[];
}

interface RegisteredModule {
  readonly name: string;
  readonly mod: WasmModuleView;
  readonly ctx?: ExecutionContext;
}

function funcTypesMatch(a: FuncType, b: FuncType): boolean {
  return (
    a.params.length === b.params.length &&
    a.results.length === b.results.length &&
    a.params.every((p, i) => p === b.params[i]) &&
    a.results.every((r, i) => r === b.results[i])
  );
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
  readonly instanceId: number;
  readonly controlUri: string;
  private readonly moduleRegistry: (RegisteredModule | undefined)[];
  private readonly ipcrSnapshot = new Uint32Array(1024);
  private readonly passthroughBacking = new Uint8Array(VMMIO_PAGE_SIZE);
  private metadataArena: BumpArena;
  private state: VsocState = "stopped";
  private memory: VmmioSpace | null = null;
  private memoryIsImported = false;
  private execContext: ExecutionContext | null = null;
  private lastExecOutcome: ExecOutcome | null = null;
  lastRecoveryStrategy: import("../tier1_core/types.ts").RecoveryStrategy = "ignore";

  constructor(config: SystemConfig, interpreter: WasmInterpreter, startupEvents: RuntimeEventSink, instanceId = 0) {
    this.config = config;
    this.interpreter = interpreter;
    this.startupEvents = startupEvents;
    this.instanceId = instanceId;
    this.controlUri = `fireball://vsoc/control/${instanceId}`;
    this.virqQueue = new RingBuffer<InterruptEvent>(config.interruptQueueCapacity);
    this.virq = new VirqController(
      config.virqMaxNodes,
      config.maxHalInterfaces,
      config.virqCategoryCount,
      config.virqMaxSources,
    );
    this.moduleRegistry = new Array<RegisteredModule | undefined>(config.maxModules).fill(undefined);
    this.metadataArena = new BumpArena(config.runtimeArenaBytes);
  }

  /**
   * B-32: Read-only environment metadata snapshot (`runtime_vsoc_contract.wit`).
   */
  getEnvironment(): {
    readonly instanceId: number;
    readonly controlUri: string;
    readonly guestRamBase: number;
    readonly guestRamSize: number;
    readonly passthroughBase: number;
    readonly maxLinearMemoryPages: number;
    readonly registeredModules: number;
  } {
    return {
      instanceId: this.instanceId,
      controlUri: this.controlUri,
      guestRamBase: this.config.guestRamBase,
      guestRamSize: this.config.guestRamSize,
      passthroughBase: this.config.vsocPassthroughBase,
      maxLinearMemoryPages: this.config.maxLinearMemoryPages,
      registeredModules: this.registeredModuleCount,
    };
  }

  /**
   * B-33: Handle `fireball://vsoc/control/<instance_id>` lifecycle commands (`runtime_vsoc.md` §5.4).
   */
  handleControlCommand(command: "status" | "recover" | "reset" | "destroy"): Result<VsocState, string> {
    if (command === "status") return ok(this.state);
    if (command === "recover") return this.recover() ? ok(this.state) : err("Not trapped");
    if (command === "reset") return this.reset() ? ok(this.state) : err("No module loaded");
    this.destroy();
    return ok(this.state);
  }

  private vdmaHandler?: VdmaHandler;
  onMemoryChanged?: (space: VmmioSpace | null) => void;
  onRecovered?: () => void;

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

  registerHook(hookId: number, handler: MmioDeviceHandler, base?: number, size?: number): Result<void, string> {
    if (!this.memory) return err("No module loaded");
    const r = this.memory.registerHook(hookId, handler, base, size);
    return r.ok ? ok(undefined) : err(r.error);
  }

  registerModule(name: string, mod: WasmModuleView, ctx?: ExecutionContext): boolean {
    if (name.length === 0) return false;
    if (ctx && mod.exports.some((e) => e.kind === "table")) {
      for (let i = 0; i < ctx.table.slots.length; i += 1) {
        const entry = ctx.table.slots[i];
        if (typeof entry === "number") {
          ctx.table.slots[i] = ctx.makeTableEntry(entry);
        }
      }
    }
    let empty = -1;
    for (let i = 0; i < this.moduleRegistry.length; i += 1) {
      const slot = this.moduleRegistry[i];
      if (!slot) {
        if (empty < 0) empty = i;
      } else if (slot.name === name) {
        this.moduleRegistry[i] = { name, mod, ctx };
        return true;
      }
    }
    if (empty < 0) return false;
    this.moduleRegistry[empty] = { name, mod, ctx };
    return true;
  }

  private findRegisteredSlot(name: string): RegisteredModule | null {
    for (let i = 0; i < this.moduleRegistry.length; i += 1) {
      const slot = this.moduleRegistry[i];
      if (slot && slot.name === name) return slot;
    }
    return null;
  }

  findRegisteredModule(name: string): WasmModuleView | null {
    return this.findRegisteredSlot(name)?.mod ?? null;
  }

  updateIpcrPage(serviceCount: number, maxKvPairs: number): void {
    this.ipcrSnapshot[0] = 0x4950_4352; // "IPCR"
    this.ipcrSnapshot[1] = 1; // ABI version
    this.ipcrSnapshot[2] = serviceCount >>> 0;
    this.ipcrSnapshot[3] = maxKvPairs >>> 0;
    this.ipcrSnapshot[4] = this.instanceId >>> 0;
  }

  get registeredModuleCount(): number {
    let n = 0;
    for (let i = 0; i < this.moduleRegistry.length; i += 1) {
      if (this.moduleRegistry[i]) n += 1;
    }
    return n;
  }

  private getExportFuncType(target: WasmModuleView, funcIndex: number): FuncType | undefined {
    const typeIdx = funcIndex < target.importedFuncCount
      ? target.funcImports[funcIndex]?.typeIndex
      : target.funcTypeIndices[funcIndex - target.importedFuncCount];
    return typeIdx !== undefined ? target.types[typeIdx] : undefined;
  }

  private resolveFuncImport(
    mod: WasmModuleView,
    imp: WasmModuleView["imports"][number],
    modName: string,
    fldName: string,
    importedFuncs?: (ImportedModuleFunc | undefined)[],
    funcImportIdx?: number,
  ): Result<void, string> {
    const wantType = imp.typeIndex !== undefined ? mod.types[imp.typeIndex] : undefined;
    if (this.interpreter.hostCalls.has(modName, fldName)) {
      const hostSig = this.interpreter.hostCalls.getSignature(modName, fldName);
      if (hostSig && (!wantType || !funcTypesMatch(wantType, hostSig))) {
        return err(`Import signature mismatch: ${modName}.${fldName}`);
      }
      return ok(undefined);
    }
    const slot = this.findRegisteredSlot(modName);
    if (!slot) return err(`Unresolved import: ${modName}.${fldName}`);
    const target = slot.mod;
    const exp = target.exports.find((e) => e.kind === "func" && decodeRomName(target, e.nameOffset, e.nameLength) === fldName);
    if (!exp || !wantType) return err(`Unresolved import: ${modName}.${fldName}`);
    const gotType = this.getExportFuncType(target, exp.index);
    if (!gotType || !funcTypesMatch(wantType, gotType)) {
      return err(`Import signature mismatch: ${modName}.${fldName}`);
    }
    if (importedFuncs && funcImportIdx !== undefined && slot.ctx) {
      importedFuncs[funcImportIdx] = {
        mod: slot.mod,
        funcIndex: exp.index,
        memory: slot.ctx.memory,
        globals: slot.ctx.globals,
        table: slot.ctx.table,
        importedFuncs: slot.ctx.importedFuncs,
      };
    }
    return ok(undefined);
  }

  private resolveSingleImport(
    mod: WasmModuleView,
    imp: WasmModuleView["imports"][number],
    imports?: GuestImports,
    importedFuncs?: (ImportedModuleFunc | undefined)[],
    funcImportIdx?: number,
  ): Result<void, string> {
    const modName = decodeRomName(mod, imp.moduleOffset, imp.moduleLength);
    const fldName = decodeRomName(mod, imp.nameOffset, imp.nameLength);
    if (imp.kind === "func") return this.resolveFuncImport(mod, imp, modName, fldName, importedFuncs, funcImportIdx);
    if (imp.kind === "global") {
      return imports?.globals?.some((g) => g.module === modName && g.name === fldName)
        ? ok(undefined)
        : err(`Unresolved global import: ${modName}.${fldName}`);
    }
    if (imp.kind === "memory") {
      return imports?.memories?.some((m) => m.module === modName && m.name === fldName)
        ? ok(undefined)
        : err(`Unresolved memory import: ${modName}.${fldName}`);
    }
    return imports?.tables?.some((t) => t.module === modName && t.name === fldName)
      ? ok(undefined)
      : err(`Unresolved table import: ${modName}.${fldName}`);
  }

  resolveImports(
    mod: WasmModuleView,
    imports?: GuestImports,
    importedFuncs?: (ImportedModuleFunc | undefined)[],
  ): Result<void, string> {
    let funcIdx = 0;
    for (let i = 0; i < mod.imports.length; i += 1) {
      const imp = mod.imports[i]!;
      const res = this.resolveSingleImport(mod, imp, imports, importedFuncs, imp.kind === "func" ? funcIdx : undefined);
      if (imp.kind === "func") funcIdx += 1;
      if (!res.ok) return res;
    }
    return ok(undefined);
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
    vmmio.setMaxRegions(this.config.vmmioMaxRegions);
    if (this.config.vmmioAllowedAddrs.length > 0) {
      vmmio.setAllowedRanges(this.config.vmmioAllowedAddrs);
    }
    if (this.config.guestRamSize >= backing.maxPages * WASM_PAGE_SIZE) {
      vmmio.setGuestRamWindow(this.config.guestRamSize);
    }
    vmmio.registerHook(VMMIO_HOOK_IPCR, createReadOnlyPageHandler(() => this.ipcrSnapshot), VMMIO_IPCR_BASE, VMMIO_PAGE_SIZE);
    vmmio.registerHook(
      VMMIO_HOOK_VIRQ,
      createReadOnlyPageHandler(() => this.virq.getPageSnapshot()),
      this.config.vmmioVirqBase,
      this.config.vmmioVirqPageSize,
    );
    if (this.config.vsocPassthroughBase !== 0 && this.config.vsocPassthroughBase !== this.config.vmmioVirqBase) {
      vmmio.registerPassthrough(this.config.vsocPassthroughBase, this.passthroughBacking);
    }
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
    let suppliedTable: WasmTable | undefined;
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
      resolveTable: (module, name, limits) => {
        const host = imports?.tables?.findLast((t) => t.module === module && t.name === name)?.table;
        if (!host || host.length < limits.initialPages) return null;
        if (limits.maxPages !== null && (host.declaredMax === null || host.declaredMax > limits.maxPages)) return null;
        suppliedTable = host;
        return host.length;
      },
      maxFunctions: this.config.maxFunctions,
      maxTypes: this.config.maxTypes,
      maxImports: this.config.maxImports,
      maxGlobals: this.config.maxGlobals,
      maxTables: this.config.maxTables,
      maxMemories: this.config.maxMemories,
      maxElements: this.config.maxElements,
      maxDataSegments: this.config.maxDataSegments,
      maxLocals: this.config.maxLocals,
      maxFunctionArguments: this.config.maxFunctionArguments,
      maxNestingDepth: this.config.maxNestingDepth,
      maxLinearMemoryPages: this.config.maxLinearMemoryPages,
      maxValueStack: this.config.maxValueStack,
      annotationPoolBytesPerBodyByte: this.config.annotationPoolBytesPerBodyByte,
      enableRpn: this.interpreter.enableRpn,
    });
    if (!loaded.ok) {
      this.interpreter.logger?.logEvent(LOG_LEVEL_ERROR, 0x0312, 0xffff_ffff, 0, 0);
      return loaded;
    }
    const mod = loaded.value;
    const importedFuncs = new Array<ImportedModuleFunc | undefined>(mod.importedFuncCount).fill(undefined);
    if (imports?.strictImports !== false) {
      const resolved = this.resolveImports(mod, imports, importedFuncs);
      if (!resolved.ok) return err({ code: "invalid_wasm_binary", message: resolved.error });
    }
    const memory = this.initializeMemory(mod, supplied);
    if (!memory.ok) return memory;
    const candidate = new ExecutionContext(mod, memory.value, this.config, callerTaskId, importedFuncs, suppliedTable);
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
    this.memoryIsImported = supplied !== undefined;
    this.onMemoryChanged?.(memory.value);
    if (this.execContext) {
      this.interpreter.retireGuest(this.execContext);
      this.virqQueue.clear();
      this.virq.clear();
    }
    this.execContext = candidate;
    if (imports?.moduleName) this.registerModule(imports.moduleName, mod, candidate);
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

  resume(maxSteps = 1_000_000, continueOnYield = false, yieldOnStepLimit = false): ExecOutcome {
    return this.executing(() => this.resumeImpl(maxSteps, continueOnYield, yieldOnStepLimit));
  }

  private resumeImpl(maxSteps = 1_000_000, continueOnYield = false, yieldOnStepLimit = false): ExecOutcome {
    if (!this.execContext) {
      this.state = "trapped";
      return { kind: "trap", pc: 0, trapCode: TRAP_UNSUPPORTED, reason: "No module loaded" };
    }
    this.state = "running";
    const { outcome, recovery } = this.interpreter.runStepWithRecovery(
      this.execContext, maxSteps, continueOnYield, yieldOnStepLimit,
    );
    this.lastRecoveryStrategy = recovery;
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
    const pushed = this.virqQueue.push(event);
    if (pushed && this.execContext) {
      this.interpreter.syncInterrupts(() => !this.virqQueue.isEmpty, this.execContext, event);
    }
    return pushed;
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

  private invokeVirqHandler(funcIdx: number, event: InterruptEvent): number {
    const ctx = this.execContext;
    if (!ctx) return VIRQ_RET_REJECT;
    const cbCtx = new ExecutionContext(ctx.mod, ctx.memory, this.config, ctx.caller_task_id, ctx.importedFuncs, ctx.table, false);
    for (let i = 0; i < ctx.globals.length; i += 1) cbCtx.globals[i] = ctx.globals[i]!;
    const runner = new WasmInterpreter(this.config, this.interpreter.hostCalls, this.startupEvents,
      undefined, this.interpreter.enableRpn);
    const args = [event.vectorId, event.sourceId, event.causeCode, event.payload0, event.payload1];
    const outcome = runner.prepareCall(cbCtx, funcIdx, args) ?? runner.run(cbCtx, 100_000, true);
    for (let i = 0; i < ctx.globals.length; i += 1) ctx.globals[i] = cbCtx.globals[i]!;
    if (outcome.kind === "returned" && outcome.values.length > 0) {
      return Number(outcome.values[0]) >>> 0;
    }
    return VIRQ_RET_REJECT;
  }

  deliverFromCoos(coos: { drainInterrupts(): InterruptEvent[] }): number {
    this.virq.commitPending();
    const queued = coos.drainInterrupts();
    for (const ev of queued) {
      this.virqQueue.push(ev);
    }
    if (!this.execContext) return 0;
    this.interpreter.syncInterrupts(() => !this.virqQueue.isEmpty, this.execContext, queued[queued.length - 1]);
    if (!this.atSafePoint) return 0;
    const events = this.drainVirq();
    let handled = 0;
    for (const ev of events) {
      const chain = this.virq.nodeChainForEvent(ev);
      for (const nodeId of chain) {
        const funcIdx = this.virq.activeNodeHandler(nodeId);
        if (funcIdx === null) continue;
        const ret = this.invokeVirqHandler(funcIdx, ev);
        handled += 1;
        if (ret === VIRQ_RET_REJECT) {
          this.startupEvents.record({ kind: EVENT_KIND_TRAP, moduleId: 0, functionId: funcIdx, value: ev.vectorId });
          break;
        }
        if (ret !== VIRQ_RET_PASS_THROUGH) break;
      }
    }
    return handled;
  }

  recover(): boolean {
    if (this.state !== "trapped" || !this.execContext) return false;
    this.clearExecContextState(this.execContext, false);
    this.lastExecOutcome = null;
    this.state = "stopped";
    this.onRecovered?.();
    return true;
  }

  /**
   * SYS_RESET: reset execution state, globals, and pending vIRQ regardless of current state.
   */
  reset(): boolean {
    if (!this.execContext) return false;
    const prev = this.execContext;
    this.clearExecContextState(prev, true);
    if (this.memory) {
      if (!this.memoryIsImported) {
        this.memory.resetMemory(prev.mod.memoryLimits?.initialPages ?? 1);
      } else {
        this.memory.rawBytes().fill(0);
      }
      forEachDataSegment(prev.mod, (offset, data) => this.memory!.writeSlice(offset, data).ok);
      if (!this.memoryIsImported) {
        this.interpreter.onModuleLoaded(prev);
      }
    }
    this.virqQueue.clear();
    this.lastExecOutcome = null;
    this.lastRecoveryStrategy = "ignore";
    this.state = "stopped";
    this.onRecovered?.();
    return true;
  }

  private clearExecContextState(ctx: ExecutionContext, restoreGlobals: boolean): void {
    ctx.runtime_flags = 0;
    ctx.trap_code = TRAP_NONE;
    ctx.trap_reason = "";
    ctx.exit_code = 0;
    ctx.operand_stack_pointer = ctx.operand_stack_base;
    ctx.current_operand_stack_base = ctx.operand_stack_base;
    ctx.local_stack_pointer = ctx.local_stack_base;
    ctx.current_local_base = ctx.local_stack_base;
    ctx.call_stack.length = 0;
    ctx.loop_jump_count = 0;
    if (restoreGlobals) {
      for (let i = 0; i < ctx.mod.globals.length; i += 1) {
        ctx.globals[i] = ctx.mod.globals[i]!.initValue;
      }
    }
  }

  destroy(): void {
    if (this.execContext) {
      this.interpreter.retireGuest(this.execContext);
      this.execContext = null;
    }
    this.virqQueue.clear();
    this.virq.clear();
    this.metadataArena.reset();
    this.memory = null;
    this.onMemoryChanged?.(null);
    this.lastExecOutcome = null;
    this.interpreter.dispose();
    this.state = "stopped";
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
