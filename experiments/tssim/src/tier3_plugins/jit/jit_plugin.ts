import type { SystemConfig } from "../../tier1_core/config.ts";
import { BitSet, RingBuffer } from "../../tier1_core/containers.ts";
import type { ExecutionContext } from "../../tier2_runtime/execution_context.ts";
import {
  BLOCK_INDEX_NONE,
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  type ExecutionPlugin,
  type PluginAction,
} from "../../tier2_runtime/plugin.ts";
import type { BasicBlock, WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { ThreeBankCodeCache, type CachedTraceEntry } from "./code_cache.ts";
import { CommonCodeRegion, EXIT_SLOT, MAX_RESIDENT_SLOTS } from "./common_code.ts";
import {
  compileLoopTrace,
  instantiateCommonBoundTrace,
  type CompiledTrace,
} from "./jit_compiler.ts";
import { buildModuleCandidateBitmap, JIT_CARD_SHIFT } from "./scoring.ts";

/**
 * Tier 3 JIT ExecutionPlugin (ZERO Map/Set, ZERO hot-path runtime branches):
 * - `attachModule` runs ONCE at load time, instantiates the non-evicted CommonCodeRegion,
 *   computes `jit_candidate_bitmap`, and promotes candidate loop blocks 0xfe -> 0xff.
 * - `runTrace` is bound ONCE in the constructor (`runPlain` vs `runInstrumented`) —
 *   no `if (this.measureInstructions)` branch on the hot path.
 * - `onEnterTrace(ctx, slot)` invokes `common.enterTrace(slot)` directly (branchless
 *   `return_call_indirect` tail-call chain ending at `exit_stub`).
 * - NO `beforeInstruction` hook — Interpreter skips JIT completely for 0xfe blocks.
 */
export interface JitStats {
  compilations: number;
  compileFailures: number;
  traceHits: number;
  chainHits: number;
  skippedLowScoreBlocks: number;
  staticInstructionsTotal: number;
  dynamicInstructionsTotal: bigint;
  codeBytesTotal: number;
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
  private common: CommonCodeRegion | null = null;
  private cache: ThreeBankCodeCache | null = null;
  private hotCounts: Uint8Array = new Uint8Array(0);
  private failedMask: BitSet = new BitSet(1);
  readonly stats: JitStats = {
    compilations: 0,
    compileFailures: 0,
    traceHits: 0,
    chainHits: 0,
    skippedLowScoreBlocks: 0,
    staticInstructionsTotal: 0,
    dynamicInstructionsTotal: 0n,
    codeBytesTotal: 0,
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
    // Select runner ONCE at construction (zero runtime branch in hot path).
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

  private handleEvict(mod: WasmModuleView, victim: CachedTraceEntry): void {
    const trace = this.slotTraces[victim.slotId];
    this.slotTraces[victim.slotId] = undefined;
    this.common?.clearSlot(victim.slotId);
    if (trace) {
      this.hotCounts[trace.blockIndex] = 0;
      const block = mod.blocks[trace.blockIndex];
      if (block) {
        block.jitCacheReference = JIT_REF_OBSERVED; // eviction_always_recompilable
      }
    }
  }

  /**
   * Called ONCE at module load time (outside hot dispatch).
   * Builds candidate bitmap and syncs `jit_cache_reference` (0xfe -> 0xff for candidates).
   */
  attachModule(mod: WasmModuleView, memory: WebAssembly.Memory): void {
    this.mod = mod;
    this.guestMemory = memory;
    this.slotTraces.fill(undefined);
    this.history.clear();
    const candidateBitmap = buildModuleCandidateBitmap(mod);
    const blockCount = Math.max(1, mod.blocks.length);
    this.hotCounts = new Uint8Array(blockCount);
    this.failedMask = new BitSet(blockCount);
    this.common = new CommonCodeRegion({ maxCodeBytes: this.config.jitCommonCodeBytes });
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
      },
      this.config.jitInboundBuckets,
      MAX_RESIDENT_SLOTS,
    );
    for (const block of mod.blocks) {
      if (block.loopEndPc === 0) continue;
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
    if (trace.exitBlockIndex !== BLOCK_INDEX_NONE) {
      const nextBlock = mod.blocks[trace.exitBlockIndex];
      if (nextBlock && nextBlock.funcIndex === trace.funcIndex && nextBlock.jitCacheReference < JIT_REF_UNOBSERVED) {
        const nextSlot = nextBlock.jitCacheReference;
        const nextTrace = this.slotTraces[nextSlot];
        if (nextTrace && nextTrace.loopPc === trace.endPc + 1) {
          cache.linkChain(entry.slotId, nextSlot);
        }
      }
    }
    cache.forEachResident((candidate) => {
      if (candidate.slotId === entry.slotId) return;
      const prevTrace = this.slotTraces[candidate.slotId];
      if (
        prevTrace &&
        prevTrace.funcIndex === trace.funcIndex &&
        prevTrace.exitBlockIndex === trace.blockIndex &&
        prevTrace.endPc + 1 === trace.loopPc
      ) {
        cache.linkChain(candidate.slotId, entry.slotId);
      }
    });
  }

  /**
   * Direct O(1) resident trace entry (invoked ONLY when Interpreter read `jitCacheReference < 0xfe`).
   */
  onEnterTrace(ctx: ExecutionContext, slot: number): PluginAction {
    return this.runTrace(ctx, slot);
  }

  onObserveBlock(ctx: ExecutionContext, block: BasicBlock): PluginAction {
    const cache = this.cache!;
    cache.markExecuted(block.headPc);
    this.history.push({ blockIndex: block.blockIndex, pc: block.headPc });
    const nextCount = Math.min(255, (this.hotCounts[block.blockIndex] ?? 0) + 1);
    this.hotCounts[block.blockIndex] = nextCount;
    if (nextCount < this.config.jitHotThreshold) {
      return { kind: "continue" };
    }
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
      if (!block || block.loopEndPc === 0 || this.failedMask.get(targetBlockIdx)) continue;
      if (block.jitCacheReference < JIT_REF_UNOBSERVED) continue;

      const slotId = cache.peekNextSlot();
      const compiled = compileLoopTrace(
        mod,
        block,
        slotId,
        this.config.maxTraceInstructions,
        this.config.maxLinearMemoryPages,
        common,
        { withInstrumentation: this.measureInstructions, optimizeRpn: this.optimizeRpn },
      );
      if (!compiled.ok) {
        this.failedMask.set(targetBlockIdx, true);
        block.jitCacheReference = JIT_REF_UNOBSERVED; // compile_failure_excludes_block_from_retries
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
      this.stats.codeBytesTotal += trace.codeBytes;
      this.stats.foldedConstants += trace.rpnStats.foldedConstants;
      this.stats.simplifiedIdentities += trace.rpnStats.simplifiedIdentities;
      this.stats.eliminatedDrops += trace.rpnStats.eliminatedDrops;
      this.stats.eliminatedCopies += trace.rpnStats.eliminatedCopies;
      this.stats.spilledLocals += trace.rpnStats.spilledLocals;
    }
  }

  private runPlain(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    const startTrace = this.slotTraces[startSlot]!;
    for (let i = 0; i < startTrace.mappedLocals.length; i += 1) {
      startTrace.mappedLocals[i]!.global.value = ctx.readLocalValue(i);
    }
    const lastSlot = common.enterTrace(startSlot);
    const lastTrace = this.slotTraces[lastSlot]!;
    for (let i = 0; i < lastTrace.mappedLocals.length; i += 1) {
      ctx.writeLocalValue(i, lastTrace.mappedLocals[i]!.global.value);
    }
    this.stats.traceHits += 1;
    return {
      kind: "handled",
      nextPc: lastTrace.endPc + 1,
      nextRel: lastTrace.exitRel,
      nextBlockIndex: lastTrace.exitBlockIndex,
    };
  }

  private runInstrumented(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    const startTrace = this.slotTraces[startSlot]!;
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
    return {
      kind: "handled",
      nextPc: lastTrace.endPc + 1,
      nextRel: lastTrace.exitRel,
      nextBlockIndex: lastTrace.exitBlockIndex,
    };
  }
}
