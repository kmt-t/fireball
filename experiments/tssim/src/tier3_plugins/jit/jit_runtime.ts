import type { SystemConfig } from "../../tier1_core/config.ts";
import { BitSet, RingBuffer } from "../../tier1_core/containers.ts";
import {
  TRAP_DIV_ZERO,
  TRAP_INT_OVERFLOW,
  TRAP_UNREACHABLE,
  type ExecutionContext,
  type TrapCode,
} from "../../tier2_runtime/execution_context.ts";
import {
  BLOCK_INDEX_NONE,
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  type ExecutionPlugin,
  type PluginAction,
} from "../../tier2_runtime/plugin.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import type { BasicBlock, FunctionBody, WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, skipImmediate, VALTYPE_F32, VALTYPE_F64, VALTYPE_I64 } from "../../tier2_runtime/wasm/opcodes.ts";
import {
  API_SLOT_BACKEDGE,
  API_SLOT_DIV_S,
  API_SLOT_DIV_U,
  API_SLOT_GLOBAL_GET,
  API_SLOT_GLOBAL_SET,
  API_SLOT_MEMORY_GROW,
  API_SLOT_POPCNT,
  API_SLOT_REM_S,
  API_SLOT_REM_U,
  API_SLOT_UNREACHABLE,
  CommonCodeRegion,
  EXIT_SLOT,
  JIT_CARD_SHIFT,
  MAX_RESIDENT_SLOTS,
  ThreeBankCodeCache,
  type CachedTraceEntry,
} from "./jit_cache.ts";
import {
  compileBasicBlockTrace,
  compileLoopTrace,
  instantiateCommonBoundTrace,
  planBasicBlockTrace,
  type CompiledTrace,
} from "./jit_compiler.ts";

/**
 * Tier 3 JIT runtime manager aligned with jit_runtime.md & jit_abi.md §4-5:
 * - Static benefit scoring + module-wide candidate bitmap (`{JIT_StaticBenefitScoring}`).
 * - `attachModule` initializes CommonCodeRegion and wires the single shared Runtime API
 *   dispatcher returning `1` (continue) or `0` (abort straight to `EXIT_SLOT`).
 * - Handles `TRAP_UNREACHABLE`, `TRAP_DIV_ZERO`, `TRAP_INT_OVERFLOW`, `global.get/set` (i32/i64/f32/f64),
 *   `i32.popcnt`, `memory.grow`, and `{JIT_BackedgeYield}` (no fake call/return abort stubs).
 * - ZERO Map/Set, ZERO `if (measureInstructions)` on hot execution.
 */
export const JIT_SCORE_THRESHOLD = 9;

function popcnt32(x: number): number {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

export function opcodeBenefitScore(opcode: number): number {
  switch (opcode) {
    case OP.I32_ADD:
    case OP.I32_SUB:
    case OP.I32_AND:
    case OP.I32_OR:
    case OP.I32_XOR:
    case OP.I32_SHL:
    case OP.I32_SHR_S:
    case OP.I32_SHR_U:
      return 7;
    case OP.I32_MUL:
    case OP.I32_CLZ:
    case OP.I32_CTZ:
    case OP.I32_CONST:
    case OP.I64_CONST:
    case OP.F32_CONST:
    case OP.F64_CONST:
    case OP.LOCAL_GET:
    case OP.LOCAL_SET:
    case OP.LOCAL_TEE:
      return 6;
    case OP.I32_ROTL:
    case OP.I32_ROTR:
    case OP.I32_REM_S:
    case OP.I32_REM_U:
      return 5;
    case OP.I32_DIV_S:
    case OP.I32_DIV_U:
    case OP.GLOBAL_GET:
    case OP.GLOBAL_SET:
    case OP.MEMORY_SIZE:
    case OP.SELECT:
    case OP.DROP:
    case OP.NOP:
      return 4;
    case OP.BLOCK:
    case OP.LOOP:
    case OP.ELSE:
    case OP.END:
      return 0;
    case OP.CALL:
    case OP.CALL_INDIRECT:
      return -1;
    case OP.MEMORY_GROW:
    case OP.PREFIX_FC:
      return -2;
    case OP.UNREACHABLE:
      return -8;
    default:
      if (opcode >= OP.I32_EQZ && opcode <= OP.I32_GE_U) return 6;
      if (opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32) return 5;
      if (opcode >= OP.I64_EQZ && opcode <= OP.F64_PROMOTE_F32) return 3;
      return 0;
  }
}

function isBlockTerminator(opcode: number): boolean {
  return (
    opcode === OP.BR ||
    opcode === OP.BR_IF ||
    opcode === OP.BR_TABLE ||
    opcode === OP.IF ||
    opcode === OP.ELSE ||
    opcode === OP.END ||
    opcode === OP.RETURN ||
    opcode === OP.CALL ||
    opcode === OP.CALL_INDIRECT ||
    opcode === OP.UNREACHABLE
  );
}

function markFunctionCandidates(mod: WasmModuleView, body: FunctionBody, bitmap: BitSet): void {
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI64(), next: c.offset };
  };

  let pc = body.startPc;
  let blockHead = pc;
  let blockScore = 0;
  const flush = (endPc: number): void => {
    const card = blockHead >>> JIT_CARD_SHIFT;
    if (endPc - blockHead >= 2 && blockScore >= JIT_SCORE_THRESHOLD && card < bitmap.size) {
      bitmap.set(card, true);
    }
    blockHead = endPc;
    blockScore = 0;
  };
  while (pc < body.endPc) {
    const opcode = codeBytes[pc]!;
    const nextPc = skipImmediate(codeBytes, pc + 1, opcode, readU32At, readI32At, readI64At);
    if (opcode === OP.LOOP && pc > blockHead) flush(pc);
    blockScore += opcodeBenefitScore(opcode);
    pc = nextPc;
    if (isBlockTerminator(opcode)) flush(pc);
  }
  if (pc > blockHead) flush(pc);
}

export function buildModuleCandidateBitmap(mod: WasmModuleView): BitSet {
  const cardCount = Math.max(1, Math.ceil(Math.max(1, mod.codeSectionSize) / (1 << JIT_CARD_SHIFT)));
  const bitmap = new BitSet(cardCount);
  for (const fn of mod.functions) markFunctionCandidates(mod, fn, bitmap);
  return bitmap;
}

export interface JitStats {
  compilations: number;
  compileFailures: number;
  traceHits: number;
  chainHits: number;
  apiCalls: number;
  skippedLowScoreBlocks: number;
  staticInstructionsTotal: number;
  dynamicInstructionsTotal: bigint;
  bodyBytesTotal: number;
  codeBytesTotal: number;
  staticApiOpsTotal: number;
  foldedConstants: number;
  simplifiedIdentities: number;
  eliminatedDrops: number;
  eliminatedCopies: number;
  spilledLocals: number;
}

export interface JitPluginOptions {
  readonly measureInstructions?: boolean;
  readonly optimizeRpn?: boolean;
}

interface HistoryEntry {
  readonly blockIndex: number;
  readonly pc: number;
}

type PendingAbort =
  | null
  | { readonly kind: "trap"; readonly trapCode: TrapCode; readonly reason: string; readonly pc: number }
  | { readonly kind: "yield"; readonly nextPc: number; readonly nextRel: number; readonly nextBlockIndex: number };

type TraceRunner = (ctx: ExecutionContext, slot: number) => PluginAction;

export class Wasm32JitPlugin implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private readonly measureInstructions: boolean;
  private readonly optimizeRpn: boolean;
  private readonly runTrace: TraceRunner;
  private readonly slotTraces: (CompiledTrace | undefined)[] = new Array<CompiledTrace | undefined>(MAX_RESIDENT_SLOTS).fill(undefined);
  private readonly history: RingBuffer<HistoryEntry>;
  private mod: WasmModuleView | null = null;
  private guestMemory: WebAssembly.Memory | null = null;
  private activeCtx: ExecutionContext | null = null;
  private pendingAbort: PendingAbort = null;
  private common: CommonCodeRegion | null = null;
  private cache: ThreeBankCodeCache | null = null;
  private hotCounts: Uint8Array = new Uint8Array(0);
  private failedMask: BitSet = new BitSet(1);
  readonly stats: JitStats = {
    compilations: 0,
    compileFailures: 0,
    traceHits: 0,
    chainHits: 0,
    apiCalls: 0,
    skippedLowScoreBlocks: 0,
    staticInstructionsTotal: 0,
    dynamicInstructionsTotal: 0n,
    bodyBytesTotal: 0,
    codeBytesTotal: 0,
    staticApiOpsTotal: 0,
    foldedConstants: 0,
    simplifiedIdentities: 0,
    eliminatedDrops: 0,
    eliminatedCopies: 0,
    spilledLocals: 0,
  };

  constructor(config: SystemConfig, options: JitPluginOptions = {}) {
    this.config = config;
    this.measureInstructions = options.measureInstructions ?? false;
    this.optimizeRpn = options.optimizeRpn ?? true;
    this.history = new RingBuffer<HistoryEntry>(config.jitHistoryCapacity);
    this.runTrace = this.measureInstructions
      ? (ctx, slot) => this.runInstrumented(ctx, slot)
      : (ctx, slot) => this.runPlain(ctx, slot);
  }

  get codeCache(): ThreeBankCodeCache | null {
    return this.cache;
  }

  get commonCode(): CommonCodeRegion | null {
    return this.common;
  }

  private handleRuntimeApi(apiSlot: number, packedRec: number): number {
    const ctx = this.activeCtx!;
    const common = this.common!;
    const traceSlot = packedRec >>> 8;
    const recIdx = packedRec & 0xff;
    const trace = this.slotTraces[traceSlot]!;
    const rec = trace.apiRecords[recIdx]!;
    this.stats.apiCalls += 1;

    switch (apiSlot) {
      case API_SLOT_UNREACHABLE:
        this.pendingAbort = { kind: "trap", trapCode: TRAP_UNREACHABLE, reason: "unreachable", pc: rec.sourceIp };
        return 0;
      case API_SLOT_GLOBAL_GET: {
        const def = ctx.mod.globals[rec.imm];
        const val = ctx.globals[rec.imm];
        if (!def || val === undefined) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_UNREACHABLE, reason: `global.get OOB: ${rec.imm}`, pc: rec.sourceIp };
          return 0;
        }
        if (def.valType === VALTYPE_I64) common.apiResI64.value = typeof val === "bigint" ? val : BigInt(val | 0);
        else if (def.valType === VALTYPE_F32) common.apiResF32.value = Number(val);
        else if (def.valType === VALTYPE_F64) common.apiResF64.value = Number(val);
        else common.apiResI32.value = typeof val === "bigint" ? Number(val) | 0 : val | 0;
        return 1;
      }
      case API_SLOT_GLOBAL_SET: {
        const def = ctx.mod.globals[rec.imm];
        if (!def || rec.imm >= ctx.globals.length) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_UNREACHABLE, reason: `global.set OOB: ${rec.imm}`, pc: rec.sourceIp };
          return 0;
        }
        if (def.valType === VALTYPE_I64) ctx.globals[rec.imm] = BigInt.asIntN(64, BigInt(common.apiArg0I64.value));
        else if (def.valType === VALTYPE_F32) ctx.globals[rec.imm] = Number(common.apiArg0F32.value);
        else if (def.valType === VALTYPE_F64) ctx.globals[rec.imm] = Number(common.apiArg0F64.value);
        else ctx.globals[rec.imm] = Number(common.apiArg0I32.value) | 0;
        return 1;
      }
      case API_SLOT_DIV_S: {
        const a = Number(common.apiArg0I32.value) | 0;
        const b = Number(common.apiArg1I32.value) | 0;
        if (b === 0) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_DIV_ZERO, reason: "integer divide by zero", pc: rec.sourceIp };
          return 0;
        }
        if (a === -2147483648 && b === -1) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_INT_OVERFLOW, reason: "integer overflow", pc: rec.sourceIp };
          return 0;
        }
        common.apiResI32.value = Math.trunc(a / b) | 0;
        return 1;
      }
      case API_SLOT_DIV_U: {
        const a = Number(common.apiArg0I32.value) >>> 0;
        const b = Number(common.apiArg1I32.value) >>> 0;
        if (b === 0) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_DIV_ZERO, reason: "integer divide by zero", pc: rec.sourceIp };
          return 0;
        }
        common.apiResI32.value = ((a / b) >>> 0) | 0;
        return 1;
      }
      case API_SLOT_REM_S: {
        const a = Number(common.apiArg0I32.value) | 0;
        const b = Number(common.apiArg1I32.value) | 0;
        if (b === 0) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_DIV_ZERO, reason: "integer divide by zero", pc: rec.sourceIp };
          return 0;
        }
        common.apiResI32.value = (a % b) | 0;
        return 1;
      }
      case API_SLOT_REM_U: {
        const a = Number(common.apiArg0I32.value) >>> 0;
        const b = Number(common.apiArg1I32.value) >>> 0;
        if (b === 0) {
          this.pendingAbort = { kind: "trap", trapCode: TRAP_DIV_ZERO, reason: "integer divide by zero", pc: rec.sourceIp };
          return 0;
        }
        common.apiResI32.value = (a % b) | 0;
        return 1;
      }
      case API_SLOT_POPCNT:
        common.apiResI32.value = popcnt32(Number(common.apiArg0I32.value));
        return 1;
      case API_SLOT_MEMORY_GROW:
        common.apiResI32.value = ctx.memory.grow(Number(common.apiArg0I32.value) >>> 0) | 0;
        ctx.syncMemorySize();
        return 1;
      case API_SLOT_BACKEDGE: {
        const nextCount = ctx.loop_jump_count + 1;
        if (nextCount < ctx.loop_jump_threshold) {
          ctx.loop_jump_count = nextCount;
          return 1;
        }
        ctx.loop_jump_count = 0;
        const loopBlock = ctx.current_module_blocks[trace.blockIndex];
        this.pendingAbort = {
          kind: "yield",
          nextPc: trace.loopPc + 2,
          nextRel: loopBlock ? loopBlock.entryRel + 1 : 0,
          nextBlockIndex: trace.blockIndex,
        };
        return 0;
      }
      default:
        this.pendingAbort = { kind: "trap", trapCode: TRAP_UNREACHABLE, reason: `Invalid API slot ${apiSlot}`, pc: rec.sourceIp };
        return 0;
    }
  }

  private handleEvict(mod: WasmModuleView, victim: CachedTraceEntry): void {
    const trace = this.slotTraces[victim.slotId];
    this.slotTraces[victim.slotId] = undefined;
    this.common?.clearSlot(victim.slotId);
    if (trace) {
      this.hotCounts[trace.blockIndex] = 0;
      const block = mod.blocks[trace.blockIndex];
      if (block) block.jitCacheReference = JIT_REF_OBSERVED;
    }
  }

  attachModule(mod: WasmModuleView, memory: WebAssembly.Memory): void {
    this.mod = mod;
    this.guestMemory = memory;
    this.slotTraces.fill(undefined);
    this.history.clear();
    const candidateBitmap = buildModuleCandidateBitmap(mod);
    const blockCount = Math.max(1, mod.blocks.length);
    this.hotCounts = new Uint8Array(blockCount);
    this.failedMask = new BitSet(blockCount);
    this.common = new CommonCodeRegion({
      maxCodeBytes: this.config.jitCommonCodeBytes,
      apiDispatch: (slot, packedRec) => this.handleRuntimeApi(slot, packedRec),
    });
    const bankBytes = Math.max(
      256,
      Math.floor((this.config.jitCacheBytes - this.config.jitCommonCodeBytes) / this.config.jitNumBuffers),
    );
    this.cache = new ThreeBankCodeCache(
      bankBytes,
      mod.codeSectionSize,
      {
        onEvict: (victim) => this.handleEvict(mod, victim),
        onLink: (src, dst) => this.common?.setChainTarget(src, dst),
        onUnlink: (src) => this.common?.setChainTarget(src, EXIT_SLOT),
        onAltLink: (src, dst) => this.common?.setAltChainTarget(src, dst),
        onAltUnlink: (src) => this.common?.setAltChainTarget(src, EXIT_SLOT),
      },
      this.config.jitInboundBuckets,
      MAX_RESIDENT_SLOTS,
    );
    for (const block of mod.blocks) {
      if (block.loopEndPc === 0 && planBasicBlockTrace(mod, block) === null) continue;
      const card = block.headPc >>> JIT_CARD_SHIFT;
      if (card < candidateBitmap.size && candidateBitmap.get(card)) {
        block.jitCacheReference = JIT_REF_OBSERVED;
      } else {
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.skippedLowScoreBlocks += 1;
      }
    }
  }

  private tryLinkTraceNeighbors(mod: WasmModuleView, trace: CompiledTrace, entry: CachedTraceEntry): void {
    const cache = this.cache!;
    // Primary (fallthrough / loop-exit) outbound link
    if (trace.exitKind !== 2 && trace.exitBlockIndex !== BLOCK_INDEX_NONE) {
      const nextBlock = mod.blocks[trace.exitBlockIndex];
      if (nextBlock && nextBlock.funcIndex === trace.funcIndex && nextBlock.jitCacheReference < JIT_REF_UNOBSERVED) {
        const nextSlot = nextBlock.jitCacheReference;
        const nextTrace = this.slotTraces[nextSlot];
        if (nextTrace && nextTrace.loopPc === trace.exitPc) cache.linkChain(entry.slotId, nextSlot);
      }
    }
    // Alt (taken branch) outbound link for 2-exit traces (exitKind = 3)
    if (trace.exitKind === 3 && trace.takenBlockIndex !== BLOCK_INDEX_NONE) {
      const takenBlock = mod.blocks[trace.takenBlockIndex];
      if (takenBlock && takenBlock.funcIndex === trace.funcIndex && takenBlock.jitCacheReference < JIT_REF_UNOBSERVED) {
        const takenSlot = takenBlock.jitCacheReference;
        const takenTrace = this.slotTraces[takenSlot];
        if (takenTrace && takenTrace.loopPc === trace.takenPc) cache.linkAltChain(entry.slotId, takenSlot);
      }
    }
    // Inbound links from already-resident traces
    cache.forEachResident((candidate) => {
      if (candidate.slotId === entry.slotId) return;
      const prevTrace = this.slotTraces[candidate.slotId];
      if (!prevTrace || prevTrace.funcIndex !== trace.funcIndex || prevTrace.exitKind === 2) return;
      if (prevTrace.exitBlockIndex === trace.blockIndex && prevTrace.exitPc === trace.loopPc) {
        cache.linkChain(candidate.slotId, entry.slotId);
      }
      if (prevTrace.exitKind === 3 && prevTrace.takenBlockIndex === trace.blockIndex && prevTrace.takenPc === trace.loopPc) {
        cache.linkAltChain(candidate.slotId, entry.slotId);
      }
    });
  }

  onEnterTrace(ctx: ExecutionContext, slot: number): PluginAction {
    return this.runTrace(ctx, slot);
  }

  onObserveBlock(ctx: ExecutionContext, block: BasicBlock): PluginAction {
    const cache = this.cache!;
    cache.markExecuted(block.headPc);
    this.history.push({ blockIndex: block.blockIndex, pc: block.headPc });
    const nextCount = Math.min(255, (this.hotCounts[block.blockIndex] ?? 0) + 1);
    this.hotCounts[block.blockIndex] = nextCount;
    if (nextCount < this.config.jitHotThreshold) return { kind: "continue" };
    cache.enqueueHot(block.headPc, block.blockIndex);
    this.drainCompileQueue();
    const compiledSlot = block.jitCacheReference;
    return compiledSlot < JIT_REF_UNOBSERVED ? this.runTrace(ctx, compiledSlot) : { kind: "continue" };
  }

  onLoopBackedge(ctx: ExecutionContext, loopBlockIndex: number, loopPc: number): PluginAction {
    const block = ctx.current_module_blocks[loopBlockIndex];
    if (!block) return { kind: "continue" };
    const ref = block.jitCacheReference;
    if (ref < JIT_REF_UNOBSERVED) return this.runTrace(ctx, ref);
    if (ref === JIT_REF_OBSERVED) return this.onObserveBlock(ctx, block);
    void loopPc;
    return { kind: "continue" };
  }

  onTrap(): void {
    // no-op
  }

  private drainCompileQueue(): void {
    const cache = this.cache!;
    const common = this.common!;
    const mod = this.mod!;
    const mem = this.guestMemory!;

    while (true) {
      const targetBlockIdx = cache.popCompileRequest();
      if (targetBlockIdx === undefined) break;
      const block = mod.blocks[targetBlockIdx];
      if (!block || this.failedMask.get(targetBlockIdx)) continue;
      if (block.jitCacheReference < JIT_REF_UNOBSERVED) continue;

      const slotId = cache.peekNextSlot();
      const opts = {
        withInstrumentation: this.measureInstructions,
        optimizeRpn: this.optimizeRpn,
        maxBodyBytes: this.config.jitMaxBodyBytes,
      };
      const compiled =
        block.loopEndPc > 0
          ? compileLoopTrace(mod, block, slotId, this.config.maxTraceInstructions, this.config.maxLinearMemoryPages, common, opts)
          : compileBasicBlockTrace(mod, block, slotId, this.config.maxTraceInstructions, this.config.maxLinearMemoryPages, common, opts);
      if (!compiled.ok) {
        this.failedMask.set(targetBlockIdx, true);
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.compileFailures += 1;
        continue;
      }

      const trace = compiled.value;
      const runFn = instantiateCommonBoundTrace(trace, slotId, mem, common, this.measureInstructions);
      if (!runFn) {
        this.failedMask.set(targetBlockIdx, true);
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.compileFailures += 1;
        continue;
      }

      const entry = cache.insert(trace.loopPc, trace.endPc + 1, trace.codeBytes);
      this.slotTraces[entry.slotId] = trace;
      block.jitCacheReference = entry.slotId;
      common.registerSlot(entry.slotId, runFn);
      this.tryLinkTraceNeighbors(mod, trace, entry);

      this.stats.compilations += 1;
      this.stats.staticInstructionsTotal += trace.staticInstructions;
      this.stats.bodyBytesTotal += trace.bodyBytes;
      this.stats.codeBytesTotal += trace.codeBytes;
      this.stats.staticApiOpsTotal += trace.apiRecords.length;
      this.stats.foldedConstants += trace.rpnStats.foldedConstants;
      this.stats.simplifiedIdentities += trace.rpnStats.simplifiedIdentities;
      this.stats.eliminatedDrops += trace.rpnStats.eliminatedDrops;
      this.stats.eliminatedCopies += trace.rpnStats.eliminatedCopies;
      this.stats.spilledLocals += trace.rpnStats.spilledLocals;
    }
  }

  private finishExecution(lastTrace: CompiledTrace): PluginAction {
    const abort = this.pendingAbort;
    this.pendingAbort = null;
    this.activeCtx = null;
    if (abort !== null) {
      if (abort.kind === "trap") {
        return { kind: "trap", trapCode: abort.trapCode, reason: abort.reason, pc: abort.pc };
      }
      return {
        kind: "yield",
        nextPc: abort.nextPc,
        nextRel: abort.nextRel,
        nextBlockIndex: abort.nextBlockIndex,
      };
    }
    if (lastTrace.exitKind === 2) {
      return {
        kind: "handled",
        nextPc: lastTrace.pendingPc,
        nextRel: lastTrace.pendingRel,
        nextBlockIndex: lastTrace.pendingBlockIndex,
      };
    }
    if (lastTrace.exitKind === 3 && this.common?.lastBranchTaken) {
      return {
        kind: "handled",
        nextPc: lastTrace.takenPc,
        nextRel: lastTrace.takenRel,
        nextBlockIndex: lastTrace.takenBlockIndex,
      };
    }
    return {
      kind: "handled",
      nextPc: lastTrace.exitPc,
      nextRel: lastTrace.exitRel,
      nextBlockIndex: lastTrace.exitBlockIndex,
    };
  }

  private runPlain(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    const startTrace = this.slotTraces[startSlot]!;
    this.activeCtx = ctx;
    this.pendingAbort = null;
    for (let i = 0; i < startTrace.mappedLocals.length; i += 1) {
      startTrace.mappedLocals[i]!.global.value = ctx.readLocalValue(i);
    }
    const lastSlot = common.enterTrace(startSlot);
    const lastTrace = this.slotTraces[lastSlot]!;
    for (let i = 0; i < lastTrace.mappedLocals.length; i += 1) {
      ctx.writeLocalValue(i, lastTrace.mappedLocals[i]!.global.value);
    }
    this.stats.traceHits += 1;
    return this.finishExecution(lastTrace);
  }

  private runInstrumented(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    const startTrace = this.slotTraces[startSlot]!;
    this.activeCtx = ctx;
    this.pendingAbort = null;
    for (let i = 0; i < startTrace.mappedLocals.length; i += 1) {
      startTrace.mappedLocals[i]!.global.value = ctx.readLocalValue(i);
    }
    common.dynCounterGlobal.value = 0n;
    common.chainHopsGlobal.value = 0;
    const lastSlot = common.enterTrace(startSlot);
    const lastTrace = this.slotTraces[lastSlot]!;
    for (let i = 0; i < lastTrace.mappedLocals.length; i += 1) {
      ctx.writeLocalValue(i, lastTrace.mappedLocals[i]!.global.value);
    }
    const hops = Number(common.chainHopsGlobal.value);
    this.stats.dynamicInstructionsTotal += common.dynCounterGlobal.value as bigint;
    this.stats.traceHits += hops;
    this.stats.chainHits += hops > 1 ? hops - 1 : 0;
    return this.finishExecution(lastTrace);
  }
}
