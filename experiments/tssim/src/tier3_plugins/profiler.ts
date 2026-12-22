import type { RuntimeEvent, RuntimeEventSink } from "../tier2_runtime/observability.ts";

/**
 * Tier 3 Guest Profiler implementing RuntimeEventSink.
 */
export class GuestProfiler implements RuntimeEventSink {
  readonly funcCounts = new Map<number, number>();
  readonly blockCounts = new Map<number, number>();
  readonly loopBackedges = new Map<number, number>();
  yieldCount = 0;
  trapCount = 0;

  emit(event: RuntimeEvent): void {
    switch (event.kind) {
      case "func_call":
        this.funcCounts.set(event.funcIndex, (this.funcCounts.get(event.funcIndex) ?? 0) + 1);
        break;
      case "block_enter":
        this.blockCounts.set(event.pc, (this.blockCounts.get(event.pc) ?? 0) + 1);
        break;
      case "loop_backedge":
        this.loopBackedges.set(event.pc, (this.loopBackedges.get(event.pc) ?? 0) + 1);
        break;
      case "yield":
        this.yieldCount += 1;
        break;
      case "trap":
        this.trapCount += 1;
        break;
      case "module_loaded":
      case "exit":
        break;
    }
  }
}
