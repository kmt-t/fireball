import type { RuntimeEvent, RuntimeEventSink } from "../tier2_runtime/observability.ts";

/**
 * Fixed-capacity key->count table using typed arrays (zero Map/Set).
 */
export class FixedCounterTable {
  private readonly keys: Int32Array;
  private readonly counts: Uint32Array;
  private len = 0;

  constructor(capacity: number) {
    this.keys = new Int32Array(capacity).fill(-1);
    this.counts = new Uint32Array(capacity);
  }

  increment(key: number): void {
    for (let i = 0; i < this.len; i += 1) {
      if (this.keys[i] === key) {
        this.counts[i] = (this.counts[i]! + 1) >>> 0;
        return;
      }
    }
    if (this.len >= this.keys.length) return;
    this.keys[this.len] = key | 0;
    this.counts[this.len] = 1;
    this.len += 1;
  }

  get(key: number): number {
    for (let i = 0; i < this.len; i += 1) {
      if (this.keys[i] === key) return this.counts[i] ?? 0;
    }
    return 0;
  }
}

/**
 * Tier 3 Guest Profiler implementing RuntimeEventSink with fixed-capacity typed tables.
 */
export class GuestProfiler implements RuntimeEventSink {
  readonly funcCounts: FixedCounterTable;
  readonly blockCounts: FixedCounterTable;
  readonly loopBackedges: FixedCounterTable;
  yieldCount = 0;
  trapCount = 0;

  constructor(maxEntries = 256) {
    this.funcCounts = new FixedCounterTable(maxEntries);
    this.blockCounts = new FixedCounterTable(maxEntries);
    this.loopBackedges = new FixedCounterTable(maxEntries);
  }

  emit(event: RuntimeEvent): void {
    switch (event.kind) {
      case "func_call":
        this.funcCounts.increment(event.funcIndex);
        break;
      case "block_enter":
        this.blockCounts.increment(event.pc);
        break;
      case "loop_backedge":
        this.loopBackedges.increment(event.pc);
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
