import { MutableFlatMapStorage } from "../tier1_core/containers.ts";
import type { InterruptEvent } from "../tier1_core/types.ts";

/**
 * Tier 2 hierarchical vIRQ dispatcher aligned with docs/components/tier2_runtime/runtime_syscall.md §4.2.1:
 * - Cause vector IDs: DEVICE n (0x0100 + n), SYSTEM (0x1000), RUNTIME (0x2000), FAULT (0x3000).
 * - Handlers are stored in a fixed-capacity sorted FlatMap (O(log N), zero Map/Set).
 * - Dispatched strictly at COOS cooperative boundaries (never directly from ISR).
 */
export const VIRQ_DEVICE_BASE = 0x0100;
export const VIRQ_SYSTEM = 0x1000;
export const VIRQ_RUNTIME = 0x2000;
export const VIRQ_FAULT = 0x3000;

export class VirqController {
  private readonly handlers: MutableFlatMapStorage<number>;

  constructor(maxNodes: number) {
    this.handlers = new MutableFlatMapStorage<number>(maxNodes);
  }

  clear(): void {
    this.handlers.clear();
  }

  register(nodeId: number, functionIndex: number): boolean {
    return this.handlers.insert(nodeId >>> 0, functionIndex >>> 0);
  }

  unregister(nodeId: number): boolean {
    return this.handlers.remove(nodeId >>> 0);
  }

  resolveHandler(event: InterruptEvent): number | null {
    const exact = this.handlers.find(event.vectorId >>> 0);
    if (exact !== undefined) return exact;
    // Hierarchical fallback to category root node for device vectors (0x0100..0x01FF).
    if (event.vectorId >= VIRQ_DEVICE_BASE && event.vectorId < VIRQ_DEVICE_BASE + 0x100) {
      const deviceRoot = this.handlers.find(VIRQ_DEVICE_BASE);
      if (deviceRoot !== undefined) return deviceRoot;
    }
    return null;
  }
}
