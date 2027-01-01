import assert from "node:assert/strict";
import { correlationSlots, type SystemConfig } from "../tier1_core/config.ts";
import { FUNCTION_INDEX_NONE, type TaskId } from "../tier1_core/types.ts";
import { BLOCK_INDEX_NONE } from "./plugin.ts";
import type { VmmioSpace } from "./vmmio.ts";
import { blockEndPc, resolveBlockAndRelForPc } from "./wasm/annotation_codec.ts";
import { forEachElement, type ModuleBlock, type FunctionBody, type WasmModuleView } from "./wasm/module.ts";

/**
 * Shared execution_context aligned with docs/components/tier2_runtime/interpreter.md
 * ({ExecutionContext_Layout}, {CallFrame_Layout}) and docs/components/tier2_runtime/jit_abi.md.
 *
 * - Contiguous untagged 32-bit word operand stack (i32/f32 = 1 word, i64/f64 = 2 words).
 * - Contiguous untagged 32-bit word local stack indexed by `body.localOffsets[i]`.
 * - One word per CallFrame, indexing the module's function and block tables independently.
 * - Shared between Tier 2 Interpreter, Tier 3 JIT plugin, and Tier 3 Debugger.
 */
export const FLAG_YIELD = 1 << 0;
export const FLAG_PAUSE = 1 << 1;
export const FLAG_TRAP = 1 << 2;
export const FLAG_EXIT = 1 << 3;
export const FLAG_RETURNED = 1 << 4;
export const FLAG_HOST_RETURN_PENDING = 1 << 5;
export const FLAG_BACKEDGE_PENDING = 1 << 6;

export const TRAP_NONE = 0;
export const TRAP_UNREACHABLE = 1;
export const TRAP_OOB_ACCESS = 2;
export const TRAP_OWNER_MISMATCH = 3;
export const TRAP_DIV_ZERO = 4;
export const TRAP_INT_OVERFLOW = 5;
export const TRAP_CALL_STACK = 6;
export const TRAP_OPERAND_STACK_CAPACITY = 7;
export const TRAP_LOCAL_STACK_CAPACITY = 8;
export const TRAP_INDIRECT_ELEMENT = 9;
export const TRAP_INDIRECT_TYPE = 10;
export const TRAP_UNSUPPORTED = 11;
export const TRAP_HOST = 12;

export type TrapCode = number;
export type WasmValue = number | bigint;

// FBEO yield values. Existing interpreter and JIT backedges keep value zero.
export const YIELD_REASON = { backedge: 0, explicit: 1, ipcWait: 2, stepLimit: 3 } as const;
export type YieldReason = typeof YIELD_REASON[keyof typeof YIELD_REASON];

export const VIRQ_RET_HANDLED = 0;
export const VIRQ_RET_PASS_THROUGH = 1;
export const VIRQ_RET_REJECT = 2;

export type CallFrame = number;

export function packCallFrame(functionIndex: number, returnBlockIndex: number): CallFrame {
  assert.ok(Number.isInteger(functionIndex) && functionIndex >= 0 && functionIndex < FUNCTION_INDEX_NONE);
  assert.ok(Number.isInteger(returnBlockIndex) && returnBlockIndex >= 0 && returnBlockIndex < BLOCK_INDEX_NONE);
  return ((returnBlockIndex << 16) | functionIndex) >>> 0;
}

export function frameFunctionIndex(frame: CallFrame): number {
  return frame & 0xffff;
}

export function frameReturnBlockIndex(frame: CallFrame): number {
  return frame >>> 16;
}

export type ExecOutcome =
  | { readonly kind: "returned"; readonly values: readonly WasmValue[] }
  | { readonly kind: "yield"; readonly moduleId: number; readonly pc: number; readonly reason: YieldReason }
  | { readonly kind: "pause"; readonly pc: number; readonly reason: string }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly moduleId: number; readonly functionId: number; readonly pc: number; readonly trapCode: TrapCode; readonly reason: string };

const SCRATCH_BUF = new ArrayBuffer(8);
const SCRATCH_DV = new DataView(SCRATCH_BUF);

export interface ImportedModuleFunc {
  readonly mod: WasmModuleView;
  readonly funcIndex: number;
  readonly memory: VmmioSpace;
  readonly globals: WasmValue[];
  readonly table: WasmTable;
  readonly importedFuncs: (ImportedModuleFunc | undefined)[];
}

export class WasmTable {
  readonly #slots: (ImportedModuleFunc | number | null)[];
  readonly #owner: symbol;
  readonly declaredMax: number | null;

  constructor(owner: symbol, initial: number, declaredMax: number | null = null) {
    this.#owner = owner;
    this.#slots = new Array<ImportedModuleFunc | number | null>(initial).fill(null);
    this.declaredMax = declaredMax;
  }

  get length(): number {
    return this.#slots.length;
  }

  get(index: number): ImportedModuleFunc | number | null {
    return this.#slots[index] ?? null;
  }

  applyElements(ctx: ExecutionContext): void {
    if (ctx.stacks.runtimeIdentity !== this.#owner || ctx.table !== this) throw new Error("Foreign table initialization");
    const shared = ctx.mod.exports.some((e) => e.kind === "table") || ctx.mod.imports.some((i) => i.kind === "table");
    forEachElement(ctx.mod, (index, fn) => {
      this.#slots[index] = shared ? ctx.makeTableEntry(fn) : fn;
    });
  }
}

export class RuntimeStacks {
  readonly runtimeIdentity = Symbol("runtime");
  readonly operands: Uint32Array;
  readonly locals: Uint32Array;
  readonly frames: Uint32Array;
  readonly correlations?: Uint32Array;

  constructor(config: SystemConfig) {
    this.operands = new Uint32Array(config.operandStackWords);
    this.locals = new Uint32Array(config.localStackWords);
    this.frames = new Uint32Array(config.maxCallDepth);
    const slots = correlationSlots(config);
    if (slots) this.correlations = new Uint32Array(slots);
  }
}

// TEST-DBG-34: execution and debugger packets must select the same activation.
export function activeLeaf(ctx: ExecutionContext): ExecutionContext {
  while (ctx.suspendedChild) ctx = ctx.suspendedChild;
  return ctx;
}

export class ExecutionContext {
  // High-frequency logical fields matching {ExecutionContext_Layout}
  current_local_base = 0;
  current_block_index = BLOCK_INDEX_NONE;
  get current_block(): ModuleBlock | null {
    return this.current_module_blocks[this.current_block_index] ?? null;
  }

  get currentBlockEnd(): number {
    return blockEndPc(this.current_module_blocks, this.current_block_index, this.currentFuncBody.endPc);
  }
  current_operand_stack_base = 0;
  readonly current_module_functions: readonly FunctionBody[];
  readonly current_module_blocks: readonly ModuleBlock[];
  linear_memory_host_base = 0;
  // TEST-INTP-100: a callback can grow this backing while the frame is suspended.
  get linear_memory_size(): number { return this.memory.byteLength; }
  runtime_flags = 0;
  loop_jump_count = 0;
  loop_jump_threshold: number;
  current_code_size = 0;
  ip = 0; // Code section payload-relative PC ({WasmCodeSectionPC})
  rel = 0; // Byte offset in the active function's annotationPool
  fault: Extract<ExecOutcome, { kind: "trap" }> | null = null;
  get trap_code(): TrapCode { return this.fault?.trapCode ?? TRAP_NONE; }
  get trap_reason(): string { return this.fault?.reason ?? ""; }
  exit_code = 0;
  func_index = 0;
  caller_task_id: TaskId | undefined;
  // TS representation of the Runtime coroutine suspended at an IPC import.
  resumeIpc: (() => ExecOutcome | null) | undefined;
  interrupt_pending = false;
  last_interrupt_event: {
    readonly vectorId: number;
    readonly sourceId: number;
    readonly causeCode: number;
    readonly payload0: number;
    readonly payload1: number;
  } | null = null;

  // Contiguous untagged 32-bit word buffers (no per-call JS arrays!)
  operand_stack_base = 0;
  operand_stack_pointer = 0;
  lastRootResultBase = 0;
  readonly operand_stack_limit: number;
  readonly operandStackWords: Uint32Array;

  local_stack_base = 0;
  local_stack_pointer = 0;
  readonly local_stack_limit: number;
  readonly localStackWords: Uint32Array;

  // Fixed-capacity call descriptor stack ({CallFrame_Layout})
  readonly stacks: RuntimeStacks;
  readonly call_stack: Uint32Array;
  call_stack_base = 0;
  call_stack_pointer = 0;
  suspendedChild?: ExecutionContext;
  moduleCaller?: ExecutionContext;
  // Set by vSoC at callback entry, inherited across guest module calls.
  inVirqHandler = false;
  // A re-exported import has no local function body to fetch after resumption.
  forwardedResults?: readonly import("./wasm/opcodes.ts").ValType[];
  readonly eventCalls?: { readonly ids: Uint32Array; depth: number };
  pendingElements?: ExecutionContext;
  readonly call_stack_limit: number;

  // Borrowed runtime resources
  readonly mod: WasmModuleView;
  readonly memory: VmmioSpace;
  readonly globals: WasmValue[];
  readonly table: WasmTable;
  importedFuncs: (ImportedModuleFunc | undefined)[] = [];

  constructor(
    mod: WasmModuleView,
    memory: VmmioSpace,
    config: SystemConfig,
    stacks: RuntimeStacks,
    callerTaskId?: TaskId,
    importedFuncs?: (ImportedModuleFunc | undefined)[],
    suppliedTable?: WasmTable,
    sharedGlobals?: WasmValue[],
  ) {
    this.mod = mod;
    this.memory = memory;
    this.current_module_functions = mod.functions;
    this.current_module_blocks = mod.blocks;
    this.loop_jump_threshold = config.loopBackedgeYieldThreshold;
    this.stacks = stacks;
    if (stacks.correlations) this.eventCalls = { ids: stacks.correlations, depth: 0 };
    this.operandStackWords = stacks.operands;
    this.operand_stack_limit = stacks.operands.length;
    this.localStackWords = stacks.locals;
    this.local_stack_limit = stacks.locals.length;
    this.call_stack = stacks.frames;
    this.call_stack_limit = stacks.frames.length;
    this.caller_task_id = callerTaskId;
    // The loader reserves target storage before creating these simulator views.
    if (mod.globals.length && !sharedGlobals && mod.arenaLayout?.globalValuesOffset == null) {
      throw new Error("Global values require a runtime arena reservation");
    }
    if (mod.tableSize && !suppliedTable && mod.arenaLayout?.tableSlotsOffset == null) {
      throw new Error("Function table requires a runtime arena reservation or a provider");
    }
    this.globals = sharedGlobals ?? mod.globals.map((g) => g.initValue);
    this.importedFuncs = importedFuncs ?? [];
    this.table = suppliedTable ?? new WasmTable(stacks.runtimeIdentity, mod.tableSize, mod.tableMax);
    if (!suppliedTable) this.table.applyElements(this);
    else if (!sharedGlobals && mod.elementSectionSize) this.pendingElements = this;
  }

  // During start, only its dynamic call chain sees the candidate's writes.
  // Re-read verified ROM in segment order so the last matching entry wins.
  tableEntry(index: number): ImportedModuleFunc | number | null {
    const pending = this.pendingElements;
    if (pending?.table !== this.table) return this.table.get(index);
    let match: number | undefined;
    forEachElement(pending.mod, (slot, fn) => {
      if (slot === index) match = fn;
    });
    return match === undefined ? this.table.get(index) : pending.makeTableEntry(match);
  }

  publishElements(): void {
    if (this.pendingElements !== this) return;
    this.table.applyElements(this);
    this.pendingElements = undefined;
  }

  // A suspended cross-module call still owns its live stack prefix.
  bindStackTail(parent?: ExecutionContext, argumentWords = 0): void {
    if (parent) parent = activeLeaf(parent);
    this.operand_stack_base = parent ? parent.operand_stack_pointer - argumentWords : 0;
    this.local_stack_base = parent?.local_stack_pointer ?? 0;
    this.call_stack_base = parent ? parent.call_stack_pointer + 1 : 0;
    this.resetStackPointers();
  }

  resetStackPointers(): void {
    this.resumeIpc = undefined;
    this.suspendedChild = undefined;
    this.forwardedResults = undefined;
    this.operand_stack_pointer = this.current_operand_stack_base = this.operand_stack_base;
    this.local_stack_pointer = this.current_local_base = this.local_stack_base;
    this.call_stack_pointer = this.call_stack_base;
  }

  makeTableEntry(funcIndex: number): ImportedModuleFunc {
    if (funcIndex < this.mod.importedFuncCount) {
      const bound = this.importedFuncs[funcIndex];
      if (bound) return bound;
    }
    return {
      mod: this.mod,
      funcIndex,
      memory: this.memory,
      globals: this.globals,
      table: this.table,
      importedFuncs: this.importedFuncs,
    };
  }

  get currentFuncBody(): FunctionBody {
    const idx = this.func_index - this.mod.importedFuncCount;
    const body = this.current_module_functions[idx];
    if (!body) throw new Error(`Invalid active function index: ${this.func_index}`);
    return body;
  }

  get isHalted(): boolean {
    return (this.runtime_flags & (FLAG_TRAP | FLAG_EXIT | FLAG_RETURNED)) !== 0;
  }

  // Raw untagged 32-bit word operand stack operations
  pushWord(word: number): void {
    this.operandStackWords[this.operand_stack_pointer] = word >>> 0;
    this.operand_stack_pointer += 1;
  }
  popWord(): number {
    this.operand_stack_pointer -= 1;
    return this.operandStackWords[this.operand_stack_pointer] ?? 0;
  }
  pushI32(v: number): void {
    this.pushWord(v >>> 0);
  }
  popI32(): number {
    return this.popWord() | 0;
  }
  pushU32(v: number): void {
    this.pushWord(v >>> 0);
  }
  popU32(): number {
    return this.popWord() >>> 0;
  }
  pushI64(v: bigint): void {
    const u = BigInt.asUintN(64, v);
    this.pushWord(Number(u & 0xffff_ffffn));
    this.pushWord(Number(u >> 32n));
  }
  popI64(): bigint {
    const hi = BigInt(this.popWord() >>> 0);
    const lo = BigInt(this.popWord() >>> 0);
    return BigInt.asIntN(64, (hi << 32n) | lo);
  }
  pushF32(v: number): void {
    SCRATCH_DV.setFloat32(0, v, true);
    this.pushWord(SCRATCH_DV.getUint32(0, true));
  }
  popF32(): number {
    SCRATCH_DV.setUint32(0, this.popWord(), true);
    return SCRATCH_DV.getFloat32(0, true);
  }
  pushF64(v: number): void {
    SCRATCH_DV.setFloat64(0, v, true);
    this.pushWord(SCRATCH_DV.getUint32(0, true));
    this.pushWord(SCRATCH_DV.getUint32(4, true));
  }
  popF64(): number {
    const hi = this.popWord();
    const lo = this.popWord();
    SCRATCH_DV.setUint32(0, lo, true);
    SCRATCH_DV.setUint32(4, hi, true);
    return SCRATCH_DV.getFloat64(0, true);
  }

  // Raw untagged local word accessors (shared by Interpreter, JIT, and Debugger)
  localWordOffset(localIndex: number): number | undefined {
    // TEST-DBG-34: a re-exported host call can yield without a WASM body.
    if (this.func_index < this.mod.importedFuncCount) return undefined;
    return this.currentFuncBody.localOffsets[localIndex];
  }

  readLocalWord(localIndex: number): number {
    const off = this.localWordOffset(localIndex);
    if (off === undefined) return 0;
    return this.localStackWords[this.current_local_base + off] ?? 0;
  }

  private readWordPair(base: number): readonly [number, number] {
    return [this.localStackWords[base] ?? 0, this.localStackWords[base + 1] ?? 0];
  }

  readLocalBits(localIndex: number): WasmValue {
    const body = this.currentFuncBody;
    const base = this.current_local_base + body.localOffsets[localIndex]!;
    const low = this.localStackWords[base]!;
    const type = body.localTypes[localIndex];
    if (type !== 0x7e && type !== 0x7c) return low;
    return (BigInt(this.localStackWords[base + 1]!) << 32n) | BigInt(low);
  }

  readLocalValue(localIndex: number): WasmValue {
    const body = this.currentFuncBody;
    const off = body.localOffsets[localIndex];
    const vt = body.localTypes[localIndex];
    if (off === undefined || vt === undefined) return 0;
    const base = this.current_local_base + off;
    if (vt === 0x7e) {
      const [lo, hi] = this.readWordPair(base);
      return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo));
    }
    if (vt === 0x7c) {
      const [lo, hi] = this.readWordPair(base);
      SCRATCH_DV.setUint32(0, lo, true);
      SCRATCH_DV.setUint32(4, hi, true);
      return SCRATCH_DV.getFloat64(0, true);
    }
    const w = this.localStackWords[base] ?? 0;
    if (vt === 0x7d) {
      SCRATCH_DV.setUint32(0, w, true);
      return SCRATCH_DV.getFloat32(0, true);
    }
    return w | 0;
  }

  writeLocalBits(localIndex: number, raw: WasmValue): void {
    const body = this.currentFuncBody;
    const off = body.localOffsets[localIndex];
    const vt = body.localTypes[localIndex];
    if (off === undefined || vt === undefined) return;
    const base = this.current_local_base + off;
    if (vt === 0x7e || vt === 0x7c) {
      const u = BigInt.asUintN(64, typeof raw === "bigint" ? raw : BigInt(raw));
      this.localStackWords[base] = Number(u & 0xffff_ffffn);
      this.localStackWords[base + 1] = Number(u >> 32n);
    } else {
      this.localStackWords[base] = (typeof raw === "bigint" ? Number(raw) : raw) >>> 0;
    }
  }

  writeLocalValue(localIndex: number, value: WasmValue): void {
    const body = this.currentFuncBody;
    const off = body.localOffsets[localIndex];
    const vt = body.localTypes[localIndex];
    if (off === undefined || vt === undefined) return;
    const base = this.current_local_base + off;
    if (vt === 0x7e) {
      const u = BigInt.asUintN(64, typeof value === "bigint" ? value : BigInt(value | 0));
      this.localStackWords[base] = Number(u & 0xffff_ffffn);
      this.localStackWords[base + 1] = Number(u >> 32n);
    } else if (vt === 0x7c) {
      SCRATCH_DV.setFloat64(0, typeof value === "bigint" ? Number(value) : value, true);
      this.localStackWords[base] = SCRATCH_DV.getUint32(0, true);
      this.localStackWords[base + 1] = SCRATCH_DV.getUint32(4, true);
    } else if (vt === 0x7d) {
      SCRATCH_DV.setFloat32(0, typeof value === "bigint" ? Number(value) : value, true);
      this.localStackWords[base] = SCRATCH_DV.getUint32(0, true);
    } else {
      this.localStackWords[base] = (typeof value === "bigint" ? Number(value) : value) >>> 0;
    }
  }

  /**
   * O(1) transition using Loader-resolved BasicBlock index and precomputed byte cursor `rel`
   * (no PC->block or PC->rel maps per jit_abi.md §3 and interpreter_annotations.md §3.1).
   */
  syncToBlock(blockIndex: number, pc: number, rel?: number): void {
    const block = this.current_module_blocks[blockIndex];
    const body = this.currentFuncBody;
    assert.ok(block && body.startPc <= block.headPc && block.headPc < body.endPc);
    assert.ok(block.headPc <= pc && pc < blockEndPc(this.current_module_blocks, blockIndex, body.endPc));
    // Only an entry can omit the offset. A pending opcode keeps its own rel.
    if (rel === undefined) assert.equal(pc, block.headPc);
    this.current_block_index = blockIndex;
    this.ip = pc;
    this.rel = rel ?? block.entryRel;
  }

  /**
   * Debug-only fallback for arbitrary PC writes (GDB RSP `P0=<pc>`).
   * Walks monotonically from the containing BasicBlock's `entryRel` with zero Map indices.
   */
  syncRelFromIp(pc: number): boolean {
    if (this.func_index < this.mod.importedFuncCount) {
      return false;
    }
    const body = this.currentFuncBody;
    const found = resolveBlockAndRelForPc(
      this.mod.bytes,
      this.mod.codeSectionOffset,
      body.annotationPool,
      this.current_module_blocks,
      pc,
      body.startPc,
      body.endPc,
      body.entryBlockIndex,
      body.enableRpn,
      this.mod.slots,
    );
    if (!found) return false;
    this.ip = pc;
    this.current_block_index = found.blockIdx;
    this.rel = found.rel;
    return true;
  }

  readTypedResult(valType: number): WasmValue {
    if (valType === 0x7e) return this.popI64();
    if (valType === 0x7c) return this.popF64();
    if (valType === 0x7d) return this.popF32();
    return this.popI32();
  }

  pushTypedValue(valType: number, value: WasmValue): void {
    if (valType === 0x7e) this.pushI64(typeof value === "bigint" ? value : BigInt(value | 0));
    else if (valType === 0x7c) this.pushF64(typeof value === "bigint" ? Number(value) : value);
    else if (valType === 0x7d) this.pushF32(typeof value === "bigint" ? Number(value) : value);
    else this.pushI32(typeof value === "bigint" ? Number(value) | 0 : value | 0);
  }
}
