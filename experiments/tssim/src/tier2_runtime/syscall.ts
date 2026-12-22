import type { Result } from "../tier1_core/types.ts";
import type { VmmioSpace } from "./vmmio.ts";

/**
 * Tier 2 guest->host syscall boundary (runtime_syscall) using a fixed-capacity table (zero Map/Set).
 */
export type HostCallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly message: string };

export type HostCallHandler = (
  args: readonly (number | bigint)[],
  memory: VmmioSpace,
) => HostCallResult;

interface HostCallEntry {
  readonly moduleName: string;
  readonly fieldName: string;
  readonly handler: HostCallHandler;
}

export class HostCallBridge {
  private readonly entries: (HostCallEntry | undefined)[];
  private count = 0;

  constructor(maxHandlers = 64) {
    this.entries = new Array<HostCallEntry | undefined>(maxHandlers).fill(undefined);
  }

  register(moduleName: string, fieldName: string, handler: HostCallHandler): void {
    for (let i = 0; i < this.count; i += 1) {
      const e = this.entries[i];
      if (e && e.moduleName === moduleName && e.fieldName === fieldName) {
        this.entries[i] = { moduleName, fieldName, handler };
        return;
      }
    }
    if (this.count >= this.entries.length) {
      throw new Error("HostCallBridge capacity exceeded");
    }
    this.entries[this.count] = { moduleName, fieldName, handler };
    this.count += 1;
  }

  invoke(
    moduleName: string,
    fieldName: string,
    args: readonly (number | bigint)[],
    memory: VmmioSpace,
  ): Result<HostCallResult, string> {
    for (let i = 0; i < this.count; i += 1) {
      const e = this.entries[i];
      if (e && e.moduleName === moduleName && e.fieldName === fieldName) {
        return { ok: true, value: e.handler(args, memory) };
      }
    }
    return { ok: false, error: `Unresolved import: ${moduleName}.${fieldName}` };
  }
}
