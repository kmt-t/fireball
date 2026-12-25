import { fnv1a32, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import type { Result, TaskId } from "../tier1_core/types.ts";
import type { VmmioSpace } from "./vmmio.ts";

/**
 * Tier 2 guest->host syscall boundary (runtime_syscall) using a sorted FlatMap
 * keyed by FNV-1a 32-bit hash with collision verification (O(log N), zero Map/Set).
 */
export type HostCallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly message: string };

export type HostCallHandler = (
  args: readonly (number | bigint)[],
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
) => HostCallResult;

interface HostCallEntry {
  readonly moduleName: string;
  readonly fieldName: string;
  readonly handler: HostCallHandler;
}

export class HostCallBridge {
  private readonly index: MutableFlatMapStorage<HostCallEntry[]>;
  private readonly maxHandlers: number;
  private count = 0;

  constructor(maxHandlers = 64) {
    this.maxHandlers = maxHandlers;
    this.index = new MutableFlatMapStorage<HostCallEntry[]>(maxHandlers);
  }

  register(moduleName: string, fieldName: string, handler: HostCallHandler): void {
    const key = fnv1a32(`${moduleName}\0${fieldName}`);
    const bucket = this.index.find(key);
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const e = bucket[i]!;
        if (e.moduleName === moduleName && e.fieldName === fieldName) {
          bucket[i] = { moduleName, fieldName, handler };
          return;
        }
      }
      if (this.count >= this.maxHandlers) throw new Error("HostCallBridge capacity exceeded");
      bucket.push({ moduleName, fieldName, handler });
      this.count += 1;
      return;
    }
    if (this.count >= this.maxHandlers || !this.index.insert(key, [{ moduleName, fieldName, handler }])) {
      throw new Error("HostCallBridge capacity exceeded");
    }
    this.count += 1;
  }

  invoke(
    moduleName: string,
    fieldName: string,
    args: readonly (number | bigint)[],
    memory: VmmioSpace,
    callerTaskId?: TaskId,
  ): Result<HostCallResult, string> {
    const bucket = this.index.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const e = bucket[i]!;
        if (e.moduleName === moduleName && e.fieldName === fieldName) {
          return { ok: true, value: e.handler(args, memory, callerTaskId) };
        }
      }
    }
    return { ok: false, error: `Unresolved import: ${moduleName}.${fieldName}` };
  }
}
