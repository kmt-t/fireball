import type { SystemConfig } from "../../tier1_core/config.ts";
import { RingBuffer } from "../../tier1_core/containers.ts";
import type { ExecutionContext, WasmValue } from "../../tier2_runtime/execution_context.ts";
import {
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  type ExecutionPlugin,
  type PluginAction,
} from "../../tier2_runtime/plugin.ts";
import type { BasicBlock, WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { ThreeBankCodeCache } from "./code_cache.ts";
import { compileLoopTrace, type CompiledTrace } from "./jit_compiler.ts";
import { buildScoredBlocks, JIT_CARD_SHIFT } from "./scoring.ts";

/**
 * Tier 3 JIT ExecutionPlugin sharing ExecutionContext directly (jit_abi.md §4):
 * - Drives O(1) dispatch/observation via BasicBlock.jitCacheReference
 *   (0xfe unobserved, 0xff observed, 0..0xfd resident cache slot).
 * - Reads/writes locals through ExecutionContext contiguous word buffers.
 * - Integrates benefit scoring (scoring.ts), 3-bank rotating cache (code_cache.ts),
 *   and 1-pass RPN wasm32 compiler (jit_compiler.ts / rpn_wasm32_emitter.ts).
 */
export interface JitStats {
  compilations: number;
  compileFailures: number;
  traceHits: number;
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
  readonly funcIndex: number;
  readonly pc: number;
}

export class Wasm32JitPlugin implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private readonly measureInstructions: boolean;
  private readonly optimizeRpn: boolean;
  private readonly hotCounts = new Map<number, number>();
  private readonly failedPcs = new Set<number>();
  private readonly traces = new Map<number, CompiledTrace>();
  private readonly slotTraces: (CompiledTrace | undefined)[] = new Array<CompiledTrace | undefined>(JIT_REF_UNOBSERVED);
  private readonly history = new RingBuffer<HistoryEntry>(64);
  private indexedModule: WasmModuleView | null = null;
  private cache: ThreeBankCodeCache | null = null;
  private readonly candidateBitmaps = new Map<number, ReturnType<typeof buildScoredBlocks>>();
  readonly stats: JitStats = {
    compilations: 0,
    compileFailures: 0,
    traceHits: 0,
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
  }

  get codeCache(): ThreeBankCodeCache | null {
    return this.cache;
  }

  getCompiledTrace(loopPc: number): CompiledTrace | undefined {
    return this.traces.get(loopPc);
  }

  private ensureIndexed(mod: WasmModuleView): void {
    if (this.indexedModule === mod) return;
    this.indexedModule = mod;
    this.candidateBitmaps.clear();
    this.traces.clear();
    this.slotTraces.fill(undefined);
    this.hotCounts.clear();
    this.failedPcs.clear();
    this.history.clear();
    const bankBytes = Math.max(256, Math.floor(this.config.jitCacheBytes / 3));
    this.cache = new ThreeBankCodeCache(bankBytes, mod.codeSectionSize);
    for (const fn of mod.functions) {
      this.candidateBitmaps.set(fn.funcIndex, buildScoredBlocks(mod, fn));
    }
  }

  private resolveBlock(ctx: ExecutionContext, pc: number): BasicBlock | null {
    const idx = ctx.mod.pcToBlock.get(pc);
    if (idx !== undefined) {
      return ctx.current_module_blocks[idx] ?? null;
    }
    return ctx.current_block;
  }

  private lookupResidentTrace(block: BasicBlock, funcIndex: number): CompiledTrace | null {
    const ref = block.jitCacheReference;
    if (ref >= JIT_REF_UNOBSERVED) return null;
    const cache = this.cache;
    const entry = cache?.getEntryBySlot(ref);
    const trace = this.slotTraces[ref];
    if (entry && trace && trace.funcIndex === funcIndex && trace.loopPc === block.headPc) {
      return trace;
    }
    // Slot was evicted by bank rotation: downgrade to OBSERVED so it can be re-evaluated.
    this.slotTraces[ref] = undefined;
    this.traces.delete(block.headPc);
    block.jitCacheReference = JIT_REF_OBSERVED;
    return null;
  }

  private isCandidatePc(funcIndex: number, pc: number): boolean {
    const scored = this.candidateBitmaps.get(funcIndex);
    if (!scored) return false;
    const card = pc >>> JIT_CARD_SHIFT;
    return card < scored.candidateBitmap.size && scored.candidateBitmap.get(card);
  }

  beforeInstruction(ctx: ExecutionContext): PluginAction {
    this.ensureIndexed(ctx.mod);
    const block = ctx.current_block;
    if (!block || block.headPc !== ctx.ip || block.jitCacheReference >= JIT_REF_UNOBSERVED) {
      return { kind: "continue" };
    }
    const trace = this.lookupResidentTrace(block, ctx.func_index);
    if (!trace) return { kind: "continue" };
    return this.executeTrace(ctx, trace);
  }

  onLoopBackedge(ctx: ExecutionContext, loopPc: number): PluginAction {
    this.ensureIndexed(ctx.mod);
    const cache = this.cache!;
    cache.markExecuted(loopPc);
    if (this.failedPcs.has(loopPc)) {
      return { kind: "continue" };
    }

    const block = this.resolveBlock(ctx, loopPc);
    if (block && block.headPc === loopPc) {
      const resident = this.lookupResidentTrace(block, ctx.func_index);
      if (resident) {
        return this.executeTrace(ctx, resident);
      }
      if (block.jitCacheReference === JIT_REF_UNOBSERVED) {
        if (!this.isCandidatePc(ctx.func_index, loopPc)) {
          this.stats.skippedLowScoreBlocks += 1;
          return { kind: "continue" };
        }
        block.jitCacheReference = JIT_REF_OBSERVED;
      }
    } else {
      const existing = this.traces.get(loopPc);
      if (existing && existing.funcIndex === ctx.func_index) {
        return this.executeTrace(ctx, existing);
      }
      if (!this.isCandidatePc(ctx.func_index, loopPc)) {
        this.stats.skippedLowScoreBlocks += 1;
        return { kind: "continue" };
      }
    }

    this.history.push({ funcIndex: ctx.func_index, pc: loopPc });
    const nextCount = (this.hotCounts.get(loopPc) ?? 0) + 1;
    this.hotCounts.set(loopPc, nextCount);
    if (nextCount < this.config.jitHotThreshold) {
      return { kind: "continue" };
    }

    cache.enqueueHot(loopPc);
    this.drainCompileQueue(ctx.mod, ctx.func_index);

    const compiled = this.traces.get(loopPc);
    if (!compiled || compiled.funcIndex !== ctx.func_index) {
      return { kind: "continue" };
    }
    return this.executeTrace(ctx, compiled);
  }

  onTrap(): void {
    // no-op
  }

  private drainCompileQueue(mod: WasmModuleView, funcIndex: number): void {
    const cache = this.cache;
    if (!cache) return;
    while (true) {
      const targetPc = cache.popCompileRequest();
      if (targetPc === undefined) break;
      if (this.traces.has(targetPc) || this.failedPcs.has(targetPc)) continue;

      const compiled = compileLoopTrace(
        mod,
        funcIndex,
        targetPc,
        this.config.maxTraceInstructions,
        this.config.maxLinearMemoryPages,
        { withInstrumentation: this.measureInstructions, optimizeRpn: this.optimizeRpn },
      );
      if (!compiled.ok) {
        this.failedPcs.add(targetPc);
        this.stats.compileFailures += 1;
        continue;
      }

      const trace = compiled.value;
      const entry = cache.insert(trace.loopPc, trace.endPc + 1, trace.codeBytes);
      this.traces.set(trace.loopPc, trace);
      const blockIdx = mod.pcToBlock.get(trace.loopPc);
      if (blockIdx !== undefined && entry.slotId < JIT_REF_UNOBSERVED) {
        const block = mod.blocks[blockIdx];
        if (block) {
          block.jitCacheReference = entry.slotId;
          this.slotTraces[entry.slotId] = trace;
        }
      }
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

  private executeTrace(ctx: ExecutionContext, trace: CompiledTrace): PluginAction {
    const useInst = this.measureInstructions && trace.instrumentedModule !== null;
    const mod = useInst ? trace.instrumentedModule! : trace.module;
    const imports: WebAssembly.Imports = trace.usesMemory
      ? { env: { mem: ctx.memory.wasmMemory } }
      : {};
    const instance = new WebAssembly.Instance(mod, imports);
    const runFn = instance.exports.run;
    if (typeof runFn !== "function") {
      return { kind: "continue" };
    }
    const args: WasmValue[] = new Array<WasmValue>(trace.localTypes.length);
    for (let i = 0; i < trace.localTypes.length; i += 1) {
      args[i] = ctx.readLocalValue(i);
    }
    runFn(...args);

    for (let i = 0; i < trace.localTypes.length; i += 1) {
      const exported = instance.exports[`l${i}`];
      if (exported instanceof WebAssembly.Global) {
        const val: unknown = exported.value;
        if (typeof val === "number" || typeof val === "bigint") {
          ctx.writeLocalValue(i, val);
        }
      }
    }
    if (useInst) {
      const counter = instance.exports.insn_count;
      if (counter instanceof WebAssembly.Global && typeof counter.value === "bigint") {
        this.stats.dynamicInstructionsTotal += counter.value;
      }
    }

    this.stats.traceHits += 1;
    return { kind: "handled", nextPc: trace.endPc + 1 };
  }
}
