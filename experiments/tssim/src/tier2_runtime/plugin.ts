import type { ExecutionContext, TrapCode } from "./execution_context.ts";

/**
 * Tier 2 -> Tier 3 ExecutionPlugin boundary using ExecutionContext directly
 * (jit_abi.md: Interpreter and JIT share the exact same `ctx` type).
 */
export const JIT_REF_UNOBSERVED = 0xfe;
export const JIT_REF_OBSERVED = 0xff;

export type PluginAction =
  | { readonly kind: "continue" }
  | { readonly kind: "pause"; readonly reason: string }
  | { readonly kind: "handled"; readonly nextPc: number };

export interface ExecutionPlugin {
  beforeInstruction(ctx: ExecutionContext): PluginAction;
  onLoopBackedge(ctx: ExecutionContext, loopPc: number): PluginAction;
  onTrap(ctx: ExecutionContext, trapCode: TrapCode, reason: string): void;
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
