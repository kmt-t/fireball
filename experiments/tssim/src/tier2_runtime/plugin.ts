import type { WasmModuleView } from "./wasm/module.ts";
import type { VmmioSpace } from "./vmmio.ts";

/**
 * ExecutionPlugin port (Clean Architecture boundary between Tier 2 Interpreter
 * and Tier 3 Plugins: JIT, Debugger).
 */
export type WasmValue = number | bigint;

export type PluginAction =
  | { readonly kind: "continue" }
  | { readonly kind: "pause"; readonly reason: string }
  | { readonly kind: "handled"; readonly nextPc: number };

export interface ExecutionPluginState {
  pc: number;
  funcIndex: number;
  locals: WasmValue[];
  stack: WasmValue[];
  readonly memory: VmmioSpace;
  readonly mod: WasmModuleView;
}

export interface ExecutionPlugin {
  beforeInstruction(state: ExecutionPluginState): PluginAction;
  onLoopBackedge(state: ExecutionPluginState, loopPc: number): PluginAction;
  onTrap(state: ExecutionPluginState, reason: string): void;
}

export const NOOP_EXECUTION_PLUGIN: ExecutionPlugin = {
  beforeInstruction(): PluginAction {
    return { kind: "continue" };
  },
  onLoopBackedge(): PluginAction {
    return { kind: "continue" };
  },
  onTrap(): void {
    // no-op
  },
};
