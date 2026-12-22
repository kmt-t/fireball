import { MutableFlatMapStorage } from "../tier1_core/containers.ts";
import {
  EVENT_KIND_FUNCTION_ENTER,
  EVENT_KIND_FUNCTION_EXIT,
  type RuntimeEventV1,
} from "../tier2_runtime/observability.ts";

/**
 * Tier 3 GuestProfiler aligned with docs/components/tier3_plugins/guest_profiler.md:
 * - On-device `GuestProfiler` performs ZERO aggregation and keeps NO stack/stats/drop counters;
 *   it only forwards FUNCTION_ENTER (0x0501) / FUNCTION_EXIT (0x0502) to `LoggerPort` with 32-bit ticks.
 * - Host-only `aggregateProfileRecords()` decodes and computes inclusive/self times, edges, and
 *   unmatched exits (never imported by runtime execution path).
 */
export const PROF_LOG_FUNCTION_ENTER = 0x0501;
export const PROF_LOG_FUNCTION_EXIT = 0x0502;
export const LOG_LEVEL_DEBUG = 1;

export interface LoggerPort {
  logEvent(level: number, dictId: number, arg0: number, arg1: number, arg2: number): void;
}

export class GuestProfiler {
  private readonly logger: LoggerPort;

  constructor(logger: LoggerPort) {
    this.logger = logger;
  }

  onRuntimeEvent(ev: RuntimeEventV1): void {
    const tick32 = Number((ev.timestampTicks ?? 0n) & 0xffff_ffffn) >>> 0;
    if (ev.kind === EVENT_KIND_FUNCTION_ENTER) {
      this.logger.logEvent(
        LOG_LEVEL_DEBUG,
        PROF_LOG_FUNCTION_ENTER,
        (ev.functionId ?? 0) >>> 0,
        (ev.correlationId ?? 0) >>> 0,
        tick32,
      );
    } else if (ev.kind === EVENT_KIND_FUNCTION_EXIT) {
      this.logger.logEvent(
        LOG_LEVEL_DEBUG,
        PROF_LOG_FUNCTION_EXIT,
        (ev.functionId ?? 0) >>> 0,
        (ev.correlationId ?? 0) >>> 0,
        tick32,
      );
    }
  }

  onRuntimeBatch(records: readonly RuntimeEventV1[]): void {
    for (let i = 0; i < records.length; i += 1) {
      this.onRuntimeEvent(records[i]!);
    }
  }
}

export interface ProfileLogRecord {
  readonly eventId: number;
  readonly functionId: number;
  readonly callId: number;
  readonly tick32: number;
}

export interface FunctionSummary {
  calls: number;
  inclusiveTicks: number;
  selfTicks: number;
}

export interface ProfileReport {
  readonly functions: MutableFlatMapStorage<FunctionSummary>;
  readonly edgeCounts: MutableFlatMapStorage<number>;
  readonly unmatchedExits: number;
  readonly mayContainDroppedRecords: true;
}

interface ActiveFrame {
  readonly functionId: number;
  readonly callId: number;
  readonly enterTick: number;
  childTicks: number;
}

/**
 * Host-side aggregator (guest_profiler.md §4.1 & §5.2).
 * Handles nesting, recursion, 32-bit tick wraparound, and unmatched exits without estimating.
 */
export function aggregateProfileRecords(
  records: readonly ProfileLogRecord[],
  maxFunctions = 64,
  maxEdges = 128,
): ProfileReport {
  const functions = new MutableFlatMapStorage<FunctionSummary>(maxFunctions);
  const edgeCounts = new MutableFlatMapStorage<number>(maxEdges);
  const stack: ActiveFrame[] = [];
  let unmatchedExits = 0;

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    if (rec.eventId === PROF_LOG_FUNCTION_ENTER) {
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        const edgeKey = (((parent.functionId & 0xffff) << 16) | (rec.functionId & 0xffff)) >>> 0;
        edgeCounts.insert(edgeKey, ((edgeCounts.find(edgeKey) ?? 0) + 1) >>> 0);
      }
      stack.push({
        functionId: rec.functionId >>> 0,
        callId: rec.callId >>> 0,
        enterTick: rec.tick32 >>> 0,
        childTicks: 0,
      });
    } else if (rec.eventId === PROF_LOG_FUNCTION_EXIT) {
      const top = stack[stack.length - 1];
      if (!top || top.functionId !== (rec.functionId >>> 0) || top.callId !== (rec.callId >>> 0)) {
        unmatchedExits += 1;
        continue;
      }
      stack.pop();
      const inclusive = ((rec.tick32 >>> 0) - top.enterTick) >>> 0;
      const self = (inclusive - top.childTicks) >>> 0;
      const existing = functions.find(top.functionId);
      if (existing) {
        existing.calls += 1;
        existing.inclusiveTicks = (existing.inclusiveTicks + inclusive) >>> 0;
        existing.selfTicks = (existing.selfTicks + self) >>> 0;
      } else {
        functions.insert(top.functionId, { calls: 1, inclusiveTicks: inclusive, selfTicks: self });
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        parent.childTicks = (parent.childTicks + inclusive) >>> 0;
      }
    }
  }

  return { functions, edgeCounts, unmatchedExits, mayContainDroppedRecords: true };
}
