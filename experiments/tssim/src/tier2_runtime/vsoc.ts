import assert from "node:assert/strict";
import { planVmmio, type SystemConfig } from "../tier1_core/config.ts";
import type { BumpArena } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result, type TaskId } from "../tier1_core/types.ts";
import { IPC_KV_SLOTS } from "../tier1_interface/ipc_kv.ts";
import { ExecutionContext, WasmInterpreter, type ExecOutcome } from "./interpreter.ts";
import { FLAG_RETURNED, RuntimeStacks, TRAP_HOST, TRAP_UNSUPPORTED, type ImportedModuleFunc, type WasmTable, type WasmValue } from "./execution_context.ts";
import { LOG_LEVEL_ERROR } from "./logging.ts";
import { EVENT_KIND_MODULE_LOADED, EVENT_KIND_YIELD, type RuntimeEventSink } from "./observability.ts";
import { VIRQ_RET_HANDLED, VIRQ_RET_PASS_THROUGH, VIRQ_RET_REJECT, VirqController } from "./virq.ts";
import {
  LinearMemory,
  VMMIO_PAGE_SIZE,
  bufferOps,
  VmmioMappings,
  VmmioSpace,
  WASM_PAGE_SIZE,
  type VdmaHandler,
  type PassthroughResource,
  type SharedMappingSource,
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
  readonly name?: string;
  readonly mod: WasmModuleView;
  readonly instance: Pick<ExecutionContext, "memory" | "globals" | "table" | "importedFuncs">;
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
 * linear memory/vMMIO view, active ExecutionContext, and vIRQ handlers. COOS owns the sole event FIFO.
 * Wiring is performed strictly outside in composition/create_system.ts.
 */
type VsocLoadError = Omit<WasmLoadError, "code"> & {
  readonly code: WasmLoadError["code"] | "guest_trapped";
};

export type VsocState = "stopped" | "running" | "paused" | "breakpoint_hit" | "trapped";
/** Refusal belongs to the host request, never to the guest's last outcome. */
export type ExportOutcome = ExecOutcome | { readonly kind: "busy" };

function unsupportedRequest(reason: string): Extract<ExecOutcome, { kind: "trap" }> {
  return { kind: "trap", moduleId: 0xffff_ffff, functionId: 0xffff_ffff, pc: 0, trapCode: TRAP_UNSUPPORTED, reason };
}

export class VsocRuntime {
  private readonly stacks: RuntimeStacks;
  private readonly config: SystemConfig;
  private readonly interpreter: WasmInterpreter;
  private readonly startupEvents: RuntimeEventSink;
  private droppedInterrupts = 0;
  get interruptDrops(): number { return this.droppedInterrupts; }
  readonly virq: VirqController;
  readonly instanceId: number;
  readonly controlUri: string;
  private moduleRegistry: (RegisteredModule | undefined)[];
  private serviceCount = 0;
  readonly #platform?: PassthroughResource;
  private readonly currentTask?: () => TaskId | null;
  private moduleCount = 0;
  #metadata: { readonly arena: BumpArena; readonly release: () => void } | undefined;
  private state: VsocState = "stopped";
  private exportId: symbol | undefined;
  private memory: VmmioSpace | null = null;
  private execContext: ExecutionContext | null = null;
  private lastExecOutcome: ExecOutcome | null = null;
  lastRecoveryStrategy: import("../tier1_core/types.ts").RecoveryStrategy = "ignore";

  constructor(config: SystemConfig, interpreter: WasmInterpreter, startupEvents: RuntimeEventSink,
    metadata: { readonly arena: BumpArena; readonly release: () => void }, instanceId: number,
    source: SharedMappingSource, platform?: PassthroughResource, currentTask?: () => TaskId | null) {
    this.#platform = platform;
    this.currentTask = currentTask;
    this.config = config;
    this.stacks = new RuntimeStacks(config);
    this.interpreter = interpreter;
    this.startupEvents = startupEvents;
    this.instanceId = instanceId;
    this.controlUri = `fireball://vsoc/control/${instanceId}`;
    this.virq = new VirqController(
      config.virqMaxNodes,
      config.maxHalInterfaces,
      config.virqCategoryCount,
      config.virqMaxSources,
    );
    this.#mappings = new VmmioMappings(planVmmio(config).ptes, config.vmmioTlbEntries,
      config.maxShmBlocks, config.maxShmPages, offset => this.readIpcr(offset), offset => this.virq.readRegister(offset), source);
    this.moduleRegistry = new Array<RegisteredModule | undefined>(config.maxModules).fill(undefined);
    this.#metadata = metadata;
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
    if (command === "reset") return this.reset() ? ok(this.state) : err("Restart unavailable");
    this.destroy();
    return ok(this.state);
  }

  readonly #mappings: VmmioMappings;
  private mappingsReady = false;
  onMemoryChanged?: (space: VmmioSpace | null) => void;

  setVdmaHandler(handler: VdmaHandler | null): void {
    this.#mappings.vdmaHandler = handler ?? undefined;
  }

  get destroyed(): boolean { return !this.#metadata; }

  get executionState(): VsocState {
    return this.state;
  }

  /** A failed first load has no published execution to recover. */
  get executionTrap(): Extract<ExecOutcome, { kind: "trap" }> | null {
    return this.execContext && this.state === "trapped" && this.lastExecOutcome?.kind === "trap"
      ? this.lastExecOutcome : null;
  }

  get currentExecContext(): ExecutionContext | null {
    return this.execContext;
  }

  /** Check the executing module, not the task or the possibly shared RAM. */
  virqEntry(caller: ExecutionContext | undefined): WasmModuleView | null {
    const entry = this.execContext;
    if (!entry || caller?.mod !== entry.mod) return null;
    // An unpublished start may itself import a function of the previous entry.
    while (caller.moduleCaller) caller = caller.moduleCaller;
    // vIRQ dispatch starts at the published entry's resolved binding.
    return caller.inVirqHandler || caller.mod === entry.mod ? entry.mod : null;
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

  // A name may only alias an instance already published in this runtime.
  registerModule(name: string, mod: WasmModuleView, ctx?: ExecutionContext): boolean {
    if (!name || !this.atSafePoint || !this.#metadata || this.executionTrap) return false;
    const index = this.moduleRegistry.findIndex((slot) => slot?.mod === mod);
    const local = this.moduleRegistry[index];
    if (!local || (ctx && (ctx.mod !== mod || ctx.stacks !== this.stacks))) return false;
    if (local.name === name) return this.findRegisteredSlot(name) === local;
    if (!local.name) this.moduleRegistry[index] = { ...local, name };
    else {
      if (this.moduleCount >= this.moduleRegistry.length) return false;
      this.moduleRegistry[this.moduleCount++] = { ...local, name };
    }
    return true;
  }

  private appendModule(name: string | undefined, mod: WasmModuleView, ctx: ExecutionContext): void {
    const instance = {
      memory: ctx.memory, globals: ctx.globals, table: ctx.table, importedFuncs: ctx.importedFuncs,
    };
    mod.moduleId = this.moduleCount;
    this.moduleRegistry[this.moduleCount++] = { name, mod, instance };
  }

  private memoryBinding(module: string, name: string, imports?: GuestImports): VmmioSpace | LinearMemory | undefined {
    const supplied = imports?.memories?.findLast((m) => m.module === module && m.name === name)?.memory;
    const source = this.findRegisteredSlot(module);
    if (!source || !source.mod.exports.some((e) => e.kind === "memory")) return supplied;
    const exported = source.mod.hasMemory && source.mod.exports.some((e) => e.kind === "memory" && e.index === 0 &&
      decodeRomName(source.mod, e.nameOffset, e.nameLength) === name);
    const local = source.instance.memory;
    return exported && (!supplied || supplied === local.wasmMemory) ? local : undefined;
  }

  private exportedTable(module: string, name: string, imports?: GuestImports): WasmTable | null {
    const source = this.findRegisteredSlot(module);
    if (!source || !source.mod.exports.some((e) => e.kind === "table" && e.index === 0 &&
        decodeRomName(source.mod, e.nameOffset, e.nameLength) === name)) return null;
    const table = source.instance.table;
    const supplied = imports?.tables?.findLast((t) => t.module === module && t.name === name);
    return supplied && supplied.table !== table ? null : table;
  }

  private findRegisteredSlot(name: string): RegisteredModule | null {
    for (let i = this.moduleCount - 1; i >= 0; --i) {
      const slot = this.moduleRegistry[i];
      if (slot && slot.name === name) return slot;
    }
    return null;
  }

  findRegisteredModule(name: string): WasmModuleView | null {
    return this.findRegisteredSlot(name)?.mod ?? null;
  }

  setServiceCount(serviceCount: number): void {
    this.serviceCount = serviceCount >>> 0;
  }

  private readIpcr(offset: number): number {
    switch (offset) {
      case 0: return 0x4950_4352;
      case 4: return 1;
      case 8: return this.serviceCount;
      case 12: return IPC_KV_SLOTS;
      case 16: return this.instanceId >>> 0;
      default: return 0;
    }
  }

  get registeredModuleCount(): number {
    return this.moduleCount;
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
    if (importedFuncs && funcImportIdx !== undefined) {
      importedFuncs[funcImportIdx] = {
        mod: slot.mod,
        funcIndex: exp.index,
        memory: slot.instance.memory,
        globals: slot.instance.globals,
        table: slot.instance.table,
        importedFuncs: slot.instance.importedFuncs,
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
      return this.memoryBinding(modName, fldName, imports)
        ? ok(undefined)
        : err(`Unresolved memory import: ${modName}.${fldName}`);
    }
    return this.exportedTable(modName, fldName, imports)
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

  private initializeMappings(vmmio: VmmioSpace): void {
    if (this.config.guestRamSize >= this.config.maxLinearMemoryPages * WASM_PAGE_SIZE) {
      vmmio.setGuestRamWindow(this.config.guestRamSize);
    }
    if (this.config.vmmioAllowedAddrs.length > 0) {
      vmmio.setAllowedRanges(this.config.vmmioAllowedAddrs);
    }
    if (this.config.vsocPassthroughBase !== 0) {
      const resource = this.#platform ?? {
        mode: "shared", rights: { read: true, write: true }, bytes: new Uint8Array(VMMIO_PAGE_SIZE), ops: bufferOps,
      };
      assert.ok(resource.bytes.length <= VMMIO_PAGE_SIZE);
      assert.ok(vmmio.registerPassthrough(this.config.vsocPassthroughBase, resource, this.currentTask, this.#mappings).ok,
        "Configured passthrough page could not be mapped");
    }
    this.mappingsReady = true;
  }

  private initializeMemory(mod: WasmModuleView, supplied?: LinearMemory | VmmioSpace): Result<VmmioSpace, WasmLoadError> {
    const limit = this.config.maxLinearMemoryPages;
    const declaredMax = mod.memoryLimits?.maxPages ?? null;
    const backing = supplied ?? new LinearMemory(
      mod.memoryLimits?.initialPages ?? 1, Math.min(declaredMax ?? limit, limit), declaredMax,
    );
    const vmmio = backing instanceof VmmioSpace ? backing : new VmmioSpace(backing, this.#mappings);
    if (!this.mappingsReady) this.initializeMappings(vmmio);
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

  load(bytes: Uint8Array, callerTaskId?: TaskId, imports?: GuestImports): Result<WasmModuleView, VsocLoadError> {
    if (this.executionTrap) return err({ code: "guest_trapped", message: "Recover the guest before loading" });
    if (!this.#metadata || !this.atSafePoint) {
      return err({ code: "invalid_wasm_binary", message: "Runtime is unavailable for loading" });
    }
    if (this.moduleCount >= this.moduleRegistry.length) {
      return err({ code: "unsupported_feature", message: "Runtime module limit reached" });
    }
    const arena = this.#metadata.arena;
    const watermark = arena.save();
    const before = this.moduleCount;
    try {
      return this.executing(() => this.loadImpl(bytes, arena, callerTaskId, imports));
    } finally {
      // Includes failures after decoding (linking, memory binding and start).
      // Once published, observer failures must not rewind live metadata.
      if (this.moduleCount === before) arena.restore(watermark);
    }
  }

  private loadImpl(bytes: Uint8Array, arena: BumpArena, callerTaskId?: TaskId, imports?: GuestImports): Result<WasmModuleView, WasmLoadError> {
    if (!this.execContext) {
      this.state = "trapped";
      this.lastExecOutcome = null;
    }
    let supplied: LinearMemory | VmmioSpace | undefined;
    let suppliedTable: WasmTable | undefined;
    const loaded = loadWasmModule(bytes, arena, {
      importedGlobals: imports?.globals,
      resolveMemory: (module, name, limits) => {
        const binding = this.memoryBinding(module, name, imports);
        const host = binding instanceof VmmioSpace ? binding.wasmMemory : binding;
        if (!host || host.maxPages > this.config.maxLinearMemoryPages) return null;
        // GOTCHA-LOAD-02: the import minimum is a constraint, not an allocation size.
        if (host.buffer.byteLength < limits.initialPages * WASM_PAGE_SIZE) return null;
        if (limits.maxPages !== null && (host.declaredMax === null || host.declaredMax > limits.maxPages)) return null;
        supplied = binding;
        return host.buffer.byteLength;
      },
      resolveTable: (module, name, limits) => {
        const host = this.exportedTable(module, name, imports);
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
    const candidate = new ExecutionContext(mod, memory.value, this.config, this.stacks, callerTaskId, importedFuncs, suppliedTable);
    let startOutcome: ExecOutcome | null = null;
    if (mod.startFuncIndex !== null) {
      candidate.bindStackTail(this.state === "stopped" ? undefined : this.execContext ?? undefined);
      const starter = new WasmInterpreter(this.config, this.interpreter.hostCalls, this.startupEvents,
        undefined, this.interpreter.enableRpn);
      try {
        startOutcome = starter.prepareCall(candidate, mod.startFuncIndex, [])
          ?? starter.run(candidate, 1_000_000, true);
      } finally {
        // Discard references into unpublished metadata, including frames left by traps.
        this.stacks.frames.fill(undefined, candidate.call_stack_base);
      }
      if (startOutcome.kind !== "returned") {
        if (!this.execContext) this.lastExecOutcome = startOutcome;
        return err({
          code: "invalid_wasm_binary",
          message: startOutcome.kind === "trap" ? `start trap: ${startOutcome.reason}` : `start halted: ${startOutcome.kind}`,
        });
      }
    }
    candidate.bindStackTail();
    this.interpreter.onModuleLoaded(candidate);
    candidate.publishElements();
    this.appendModule(imports?.moduleName, mod, candidate);
    this.lastExecOutcome = startOutcome;
    this.memory = memory.value;
    if (this.execContext) {
      this.interpreter.retireGuest(this.execContext);
      this.virq.clear();
    }
    this.execContext = candidate;
    this.exportId = undefined;
    this.state = "stopped";
    this.onMemoryChanged?.(memory.value);
    this.interpreter.events.record({ kind: EVENT_KIND_MODULE_LOADED, moduleId: mod.moduleId, value: mod.functions.length });
    return ok(mod);
  }

  /** TEST-VSOC-78: the same context and export can be reused between task slices. */
  get activeExportId(): symbol | undefined { return this.exportId; }

  get exportBusy(): boolean {
    return !this.atSafePoint || this.state === "running" || this.state === "paused" || this.state === "breakpoint_hit";
  }

  prepareExport(exportName: string, args: readonly WasmValue[] = [], rawBits?: readonly WasmValue[]): ExportOutcome | null {
    // TEST-VSOC-78: even looking up an invalid export could unwind the suspended guest.
    if (this.exportBusy) return { kind: "busy" };
    return this.executionTrap ?? this.executing(() => this.prepareExportImpl(exportName, args, rawBits));
  }

  private prepareExportImpl(exportName: string, args: readonly WasmValue[] = [], rawBits?: readonly WasmValue[]): ExecOutcome | null {
    if (!this.execContext) {
      this.state = "trapped";
      return unsupportedRequest("No module loaded");
    }
    this.exportId = Symbol("export");
    const res = this.interpreter.prepareExportCall(this.execContext, exportName, args, rawBits);
    if (res) {
      this.lastExecOutcome = res;
      this.updateStateFromOutcome(res);
      return res;
    }
    this.state = "running";
    return null;
  }

  private withContinuation<T extends ExecOutcome | null>(run: (ctx: ExecutionContext) => T): T | Extract<ExecOutcome, { kind: "trap" }> {
    const fault = this.executionTrap;
    if (fault) return fault;
    const ctx = this.execContext;
    if (!ctx) {
      this.state = "trapped";
      return unsupportedRequest("No module loaded");
    }
    // TEST-VSOC-82: recovery leaves a published context but no resumable entry.
    if (this.exportId === undefined) return unsupportedRequest("No active export");
    return this.executing(() => run(ctx));
  }

  resume(maxSteps = 1_000_000, continueOnYield = false, yieldOnStepLimit = false): ExecOutcome {
    return this.withContinuation(ctx => {
      this.state = "running";
      const { outcome, recovery } = this.interpreter.runStepWithRecovery(ctx, maxSteps, continueOnYield, yieldOnStepLimit);
      this.lastRecoveryStrategy = recovery;
      this.lastExecOutcome = outcome;
      this.updateStateFromOutcome(outcome);
      return outcome;
    });
  }

  /** Reject a completed entry before the scheduler releases the receiver task. */
  trapUnrepliedReturn(): ExecOutcome {
    const ctx = this.execContext;
    if (!ctx || this.lastExecOutcome?.kind !== "returned") throw new Error("No completed guest entry");
    ctx.runtime_flags &= ~FLAG_RETURNED;
    const outcome = this.executing(() => this.interpreter.trap(ctx, TRAP_HOST, "Guest entry returned before IPC reply"));
    this.lastExecOutcome = outcome;
    this.lastRecoveryStrategy = "restart";
    this.updateStateFromOutcome(outcome);
    return outcome;
  }

  stepInstruction(): ExecOutcome | null {
    return this.withContinuation(ctx => {
      const res = this.interpreter.stepOne(ctx);
      this.lastExecOutcome = res;
      if (res) {
        this.updateStateFromOutcome(res);
      } else {
        this.state = "paused";
      }
      return res;
    });
  }

  callExport(exportName: string, args: readonly WasmValue[] = [], maxSteps = 1_000_000): ExportOutcome {
    const prepErr = this.prepareExport(exportName, args);
    if (prepErr) return prepErr;
    return this.resume(maxSteps);
  }

  private invokeVirqHandler(funcIdx: number, event: InterruptEvent): number | Extract<ExecOutcome, { kind: "trap" }> {
    const ctx = this.execContext;
    if (!ctx) return VIRQ_RET_REJECT;
    // Imports point to previously published modules. Follow re-exports without
    // allocating a guest caller frame or staging arguments for each alias.
    let target: ExecutionContext | ImportedModuleFunc = ctx;
    for (;;) {
      const bound: ImportedModuleFunc | undefined = target.importedFuncs[funcIdx];
      if (!bound) break;
      target = bound;
      funcIdx = bound.funcIndex;
    }
    const cbCtx = new ExecutionContext(target.mod, target.memory, this.config, this.stacks,
      ctx.caller_task_id, target.importedFuncs, target.table, target.globals);
    cbCtx.inVirqHandler = true;
    cbCtx.bindStackTail(this.state === "stopped" ? undefined : ctx);
    const runner = this.interpreter.callbackRunner();
    const args = [event.vectorId, event.sourceId, event.causeCode, event.payload0, event.payload1];
    const prepared = runner.prepareCall(cbCtx, funcIdx, args);
    const outcome = prepared ?? runner.run(cbCtx, 100_000, true);
    if (outcome.kind === "trap") return outcome;
    if (outcome.kind === "returned" && outcome.values.length > 0) {
      return Number(outcome.values[0]) >>> 0;
    }
    return VIRQ_RET_REJECT;
  }

  deliverFromCoos(coos: { deliverInterrupts(receive: (event: InterruptEvent) => boolean): void }): number {
    const ctx = this.execContext;
    if (this.executionTrap || !ctx || !this.atSafePoint) return 0;
    this.virq.commitPending();
    this.interpreter.syncInterrupts(() => false, ctx);
    let handled = 0;
    coos.deliverInterrupts(event => {
      this.interpreter.syncInterrupts(() => true, ctx, event);
      handled += this.dispatchInterruptEvent(ctx, event);
      return !this.executionTrap;
    });
    return handled;
  }

  private dispatchInterruptEvent(ctx: ExecutionContext, event: InterruptEvent): number {
    let invoked = 0;
    for (const nodeId of this.virq.nodeChainForEvent(event)) {
      const funcIdx = this.virq.activeNodeHandler(nodeId);
      if (funcIdx === null) continue;
      const ret = this.executing(() => this.invokeVirqHandler(funcIdx, event));
      invoked++;
      if (typeof ret !== "number") {
        // The callback already logged the fault. Keep its PC in the outcome.
        this.interpreter.propagateTrap(ctx, ret);
        this.lastExecOutcome = ret;
        this.lastRecoveryStrategy = "restart";
        this.updateStateFromOutcome(ret);
        return invoked;
      }
      if (ret === VIRQ_RET_PASS_THROUGH) continue;
      if (ret !== VIRQ_RET_HANDLED) {
        this.droppedInterrupts++;
      }
      return invoked;
    }
    // No registered handler accepted the event, including a final pass-through.
    this.droppedInterrupts++;
    return invoked;
  }

  recover(): boolean {
    if (!this.atSafePoint || !this.executionTrap || !this.execContext) return false;
    this.clearExecContextState(this.execContext);
    this.lastExecOutcome = null;
    this.state = "stopped";
    return true;
  }

  /** Management commands may replace an idle runtime only at a safe point. */
  onRestart?: () => boolean;

  reset(): boolean {
    return !!this.#metadata && this.atSafePoint && (this.onRestart?.() ?? false);
  }

  private clearExecContextState(ctx: ExecutionContext): void {
    ctx.runtime_flags = 0;
    ctx.fault = null;
    ctx.exit_code = 0;
    ctx.resetStackPointers();
    ctx.loop_jump_count = 0;
  }

  destroy(): void {
    if (!this.#metadata) return;
    if (!this.atSafePoint) throw new Error("Cannot destroy an executing runtime");
    const metadata = this.#metadata;
    this.#metadata = undefined;
    this.onRestart = undefined;
    this.exportId = undefined;
    if (this.execContext) {
      this.interpreter.retireGuest(this.execContext);
      this.execContext = null;
    }
    this.virq.clear();
    this.moduleRegistry = [];
    this.moduleCount = 0;
    metadata.release();
    this.memory?.detachPassthrough(this.#mappings);
    this.memory = null;
    this.onMemoryChanged?.(null);
    // The manager can still read the scalar exit status after reclaiming the guest.
    if (this.lastExecOutcome?.kind !== "exit") this.lastExecOutcome = null;
    this.interpreter.dispose();
    this.state = "stopped";
  }

  private updateStateFromOutcome(outcome: ExecOutcome): void {
    switch (outcome.kind) {
      case "returned":
      case "exit":
        this.exportId = undefined;
        this.state = "stopped";
        break;
      case "yield":
        this.state = "paused";
        // TEST-OBS-12: only a yield returned to the caller transfers control.
        this.interpreter.events.record({
          kind: EVENT_KIND_YIELD, moduleId: outcome.moduleId, guestPc: outcome.pc, value: outcome.reason,
        });
        break;
      case "pause":
        this.state = "breakpoint_hit";
        break;
      case "trap":
        this.exportId = undefined;
        this.state = "trapped";
        break;
    }
  }
}
