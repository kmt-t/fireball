import type { Result } from "../tier1_core/types.ts";
import type { VmmioSpace } from "./vmmio.ts";

/**
 * Tier 2 guest->host syscall boundary (runtime_syscall).
 */
export type HostCallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly message: string };

export type HostCallHandler = (
  args: readonly (number | bigint)[],
  memory: VmmioSpace,
) => HostCallResult;

export class HostCallBridge {
  private readonly handlers = new Map<string, HostCallHandler>();

  register(moduleName: string, fieldName: string, handler: HostCallHandler): void {
    this.handlers.set(`${moduleName}:${fieldName}`, handler);
  }

  invoke(
    moduleName: string,
    fieldName: string,
    args: readonly (number | bigint)[],
    memory: VmmioSpace,
  ): Result<HostCallResult, string> {
    const fn = this.handlers.get(`${moduleName}:${fieldName}`);
    if (!fn) {
      return { ok: false, error: `Unresolved import: ${moduleName}.${fieldName}` };
    }
    return { ok: true, value: fn(args, memory) };
  }
}
