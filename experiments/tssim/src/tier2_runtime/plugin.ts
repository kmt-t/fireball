import type { ExecutionContext, TrapCode } from "./execution_context.ts";
import type { BasicBlock, WasmModuleView } from "./wasm/module.ts";

/**
 * Tier 2 -> Tier 3 ExecutionPlugin boundary aligned with jit_abi.md §4 and interpreter.md §5.1:
 * - Loader initializes BasicBlock.jitCacheReference to 0xFE (UNOBSERVED).
 * - `attachModule` runs ONCE at load time (never in hot dispatch).
 * - At block transitions, Interpreter reads the 1-byte `jitCacheReference` directly:
 *     0xFE (UNOBSERVED): do NOT call plugin at all.
 *     0xFF (OBSERVED):   call `onObserveBlock`.
 *     0..0xFD (slot):    call `onEnterTrace(ctx, slot)` directly.
 * - `beforeInstruction` is optional and installed ONLY in debug composition.
 */
export const JIT_REF_UNOBSERVED = 0xfe;
export const JIT_REF_OBSERVED = 0xff;
export const BLOCK_INDEX_NONE = 0xffff;

export type PluginAction =
  | { readonly kind: "continue" }
  // An unlinked exit to a new head needs the same selection as a branch.
  // "handled" resumes inside a block, including an unexecuted terminator.
  | { readonly kind: "block"; readonly nextBlockIndex: number; readonly nextPc: number }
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
