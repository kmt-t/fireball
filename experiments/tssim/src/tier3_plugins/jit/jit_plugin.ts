import type { SystemConfig } from "../../tier1_core/config.ts";
import type {
  ExecutionPlugin,
  ExecutionPluginState,
  PluginAction,
  WasmValue,
} from "../../tier2_runtime/plugin.ts";
import { compileLoopTrace, type CompiledTrace } from "./jit_compiler.ts";

/**
 * Tier 3 JIT ExecutionPlugin using a 2-bit hotspot card state per loop PC
 * (0=UNEXEC, 1=EXEC, 2=HOT, 3=COMPILED) and native wasm32 execution.
 */
export interface JitStats {
  compilations: number;
  compileFailures: number;
  traceHits: number;
  staticInstructionsTotal: number;
  dynamicInstructionsTotal: bigint;
  codeBytesTotal: number;
}

export interface JitPluginOptions {
  readonly measureInstructions?: boolean;
}

export class Wasm32JitPlugin implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private readonly measureInstructions: boolean;
  private readonly hotCounts = new Map<number, number>();
  private readonly failedPcs = new Set<number>();
  private readonly traces = new Map<number, CompiledTrace>();
  readonly stats: JitStats = {
    compilations: 0,
    compileFailures: 0,
    traceHits: 0,
    staticInstructionsTotal: 0,
    dynamicInstructionsTotal: 0n,
    codeBytesTotal: 0,
  };

  constructor(config: SystemConfig, options: JitPluginOptions = {}) {
    this.config = config;
    this.measureInstructions = options.measureInstructions ?? false;
  }

  getCompiledTrace(loopPc: number): CompiledTrace | undefined {
    return this.traces.get(loopPc);
  }

  beforeInstruction(state: ExecutionPluginState): PluginAction {
    const trace = this.traces.get(state.pc);
    if (!trace || trace.funcIndex !== state.funcIndex) {
      return { kind: "continue" };
    }
    return this.executeTrace(state, trace);
  }

  onLoopBackedge(state: ExecutionPluginState, loopPc: number): PluginAction {
    if (this.failedPcs.has(loopPc)) {
      return { kind: "continue" };
    }
    const existing = this.traces.get(loopPc);
    if (existing && existing.funcIndex === state.funcIndex) {
      return this.executeTrace(state, existing);
    }

    const nextCount = (this.hotCounts.get(loopPc) ?? 0) + 1;
    this.hotCounts.set(loopPc, nextCount);
    if (nextCount < this.config.jitHotThreshold) {
      return { kind: "continue" };
    }

    const compiled = compileLoopTrace(
      state.mod,
      state.funcIndex,
      loopPc,
      this.config.maxTraceInstructions,
      this.config.maxLinearMemoryPages,
      this.measureInstructions,
    );
    if (!compiled.ok) {
      this.failedPcs.add(loopPc);
      this.stats.compileFailures += 1;
      return { kind: "continue" };
    }

    this.traces.set(loopPc, compiled.value);
    this.stats.compilations += 1;
    this.stats.staticInstructionsTotal += compiled.value.staticInstructions;
    this.stats.codeBytesTotal += compiled.value.codeBytes;
    return this.executeTrace(state, compiled.value);
  }

  onTrap(): void {
    // no-op
  }

  private executeTrace(state: ExecutionPluginState, trace: CompiledTrace): PluginAction {
    const useInst = this.measureInstructions && trace.instrumentedModule !== null;
    const mod = useInst ? trace.instrumentedModule! : trace.module;
    const imports: WebAssembly.Imports = trace.usesMemory
      ? { env: { mem: state.memory.wasmMemory } }
      : {};
    const instance = new WebAssembly.Instance(mod, imports);
    const runFn = instance.exports.run;
    if (typeof runFn !== "function") {
      return { kind: "continue" };
    }
    const args: WasmValue[] = state.locals.slice(0, trace.localTypes.length);
    runFn(...args);

    for (let i = 0; i < trace.localTypes.length; i += 1) {
      const exported = instance.exports[`l${i}`];
      if (exported instanceof WebAssembly.Global) {
        const val: unknown = exported.value;
        if (typeof val === "number" || typeof val === "bigint") {
          state.locals[i] = val;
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
