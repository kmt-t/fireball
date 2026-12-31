import type { ExecutionContext, TrapCode } from "./execution_context.ts";
import type { BasicBlock, WasmModuleView } from "./wasm/module.ts";

/**
 * Tier 2 -> Tier 3 ExecutionPlugin boundary aligned with jit_abi.md §4 and interpreter.md §5.1:
 * - Loader initializes BasicBlock.jitCacheReference to the configured disabled value.
 * - `attachModule` runs ONCE at load time (never in hot dispatch).
 * - At block transitions, Interpreter reads the configured-width `jitCacheReference` directly:
 *     [0,S) resident slot, [S,S+T) countdown, top two values reserved.
 *     S = configured slots, T = hot threshold. Disabled blocks skip the plugin.
 * - `beforeInstruction` is optional and installed ONLY in debug composition.
 */
// Compact default for a standalone loader or interpreter without JIT.
export const JIT_REF_UNOBSERVED = 0xfe;
export const BLOCK_INDEX_NONE = 0xffff;

export type PluginAction =
  | { readonly kind: "continue" }
  // An unlinked exit to a new head needs the same selection as a branch.
  // "handled" resumes inside a block, including an unexecuted terminator.
  | { readonly kind: "block"; readonly nextBlockIndex: number }
  | { readonly kind: "pause"; readonly reason: string }
  | {
      readonly kind: "yield";
      readonly nextPc: number;
      readonly nextRel?: number;
      readonly nextBlockIndex?: number;
    }
  | {
      readonly kind: "trap";
      readonly trapCode: TrapCode;
      readonly reason: string;
      readonly pc: number;
    }
  | {
      readonly kind: "handled";
      readonly nextPc: number;
      readonly nextRel?: number;
      readonly nextBlockIndex?: number;
    };

export type DebugAction = Extract<PluginAction, { kind: "continue" | "pause" | "handled" }>;

export interface ExecutionPlugin {
  readonly jitSlots?: number;
  readonly jitUnobserved?: number;
  attachModule?(mod: WasmModuleView, memory: WebAssembly.Memory): void;
  beforeInstruction?(ctx: ExecutionContext): DebugAction;
  onEnterTrace?(ctx: ExecutionContext, slot: number): PluginAction;
  onObserveBlock?(ctx: ExecutionContext, block: BasicBlock): PluginAction;
  onTrap(ctx: ExecutionContext, trapCode: TrapCode, reason: string): void;
  dispose?(): void;
}

export const NOOP_EXECUTION_PLUGIN: ExecutionPlugin = {
  onTrap(): void {
    // no-op
  },
};
