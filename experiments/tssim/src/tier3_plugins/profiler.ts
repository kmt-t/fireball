import { DEFAULT_SYSTEM_CONFIG, type ProfileLimits, validateProfileLimits } from "../tier1_core/config.ts";
import { LOG_LEVEL_DEBUG, PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT, type LoggerPort } from "../tier2_runtime/logging.ts";
import { MutableFlatMapStorage } from "../tier1_core/containers.ts";
import {
  EVENT_KIND_FUNCTION_ENTER,
  EVENT_KIND_FUNCTION_EXIT,
  type RuntimeEventSink,
  type RuntimeEventV1,
} from "../tier2_runtime/observability.ts";

/**
 * Tier 3 GuestProfiler aligned with docs/components/tier3_plugins/guest_profiler.md:
 * - Implements Tier 2 `RuntimeEventSink` directly (no mandatory 32-byte ring double-buffer).
 * - On-device `GuestProfiler` performs ZERO aggregation and keeps NO stack/stats/drop counters;
 *   it only forwards FUNCTION_ENTER (0x0501) / FUNCTION_EXIT (0x0502) to `LoggerPort` with 32-bit ticks.
 * - Host-only `aggregateProfileRecords()` decodes and computes inclusive/self times, edges, and
 *   unmatched exits (never imported by runtime execution path).
 */
export { LOG_LEVEL_DEBUG, PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT, type LoggerPort };

export class GuestProfiler implements RuntimeEventSink {
  private readonly logger: LoggerPort;
  private readonly clock?: () => bigint;

  private readonly limits: ProfileLimits;

  constructor(logger: LoggerPort, clock?: () => bigint, limits: ProfileLimits = DEFAULT_SYSTEM_CONFIG) {
    validateProfileLimits(limits);
    this.limits = limits;
    this.logger = logger;
    this.clock = clock;
  }

  record(ev: RuntimeEventV1): void {
    if (ev.kind !== EVENT_KIND_FUNCTION_ENTER && ev.kind !== EVENT_KIND_FUNCTION_EXIT) return;
    const { moduleId, functionId } = ev;
    const { maxModules, maxFunctions } = this.limits;
    // Missing or unpublished identities must never alias module zero.
    if (moduleId === undefined || !Number.isInteger(moduleId) || moduleId < 0 || moduleId >= maxModules ||
        functionId === undefined || !Number.isInteger(functionId) || functionId < 0 || functionId >= maxFunctions) return;
    const ticks = ev.timestampTicks ?? this.clock?.() ?? 0n;
    this.logger.logEvent(
      LOG_LEVEL_DEBUG,
      ev.kind === EVENT_KIND_FUNCTION_ENTER ? PROF_LOG_FUNCTION_ENTER : PROF_LOG_FUNCTION_EXIT,
      moduleId * maxFunctions + functionId,
      (ev.correlationId ?? 0) >>> 0,
      Number(ticks & 0xffff_ffffn) >>> 0,
    );
  }
}

/** Host decoder. Supply the limits used when the log was captured. */
export function decodeProfileFunction(id: number, limits: ProfileLimits): { moduleId: number; functionIndex: number } {
  validateProfileLimits(limits);
  if (!Number.isInteger(id) || id < 0 || id >= limits.maxModules * limits.maxFunctions) {
    throw new RangeError("Profile function ID outside configuration");
  }
  return { moduleId: Math.floor(id / limits.maxFunctions), functionIndex: id % limits.maxFunctions };
}

export interface ProfileLogRecord {
  readonly eventId: number;
  readonly functionId: number;
  readonly callId: number;
  readonly tick32: number;
}

export interface FunctionSummary {
  calls: number;
  // Host totals can span arbitrarily many turns of the device clock.
  inclusiveTicks: bigint;
  selfTicks: bigint;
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
  // Only direct children within this single sub-period interval.
  childTicks: number;
}

/**
 * Host-side aggregator (guest_profiler.md: ログ変換と時間意味論 / ホスト集計).
 * Handles nesting, recursion, 32-bit tick wraparound, and unmatched exits without estimating.
 */
export function aggregateProfileRecords(records: readonly ProfileLogRecord[]): ProfileReport {
  // A matched exit contributes at most one u16 function, and at most one incoming edge.
  const functions = new MutableFlatMapStorage<FunctionSummary>(Math.min(records.length, 65536));
  const edgeCounts = new MutableFlatMapStorage<number>(records.length);
  const stack: ActiveFrame[] = [];
  let unmatchedExits = 0;

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    if (!Number.isInteger(rec.functionId) || rec.functionId < 0 || rec.functionId > 0xffff) {
      throw new RangeError("Profile function ID exceeds u16");
    }
    if (rec.eventId === PROF_LOG_FUNCTION_ENTER) {
      stack.push({
        functionId: rec.functionId >>> 0,
        callId: rec.callId >>> 0,
        enterTick: rec.tick32 >>> 0,
        childTicks: 0,
      });
    } else if (rec.eventId === PROF_LOG_FUNCTION_EXIT) {
      const top = stack[stack.length - 1];
      if (!top || top.functionId !== (rec.functionId >>> 0) || top.callId !== (rec.callId >>> 0)) {
        // No remaining frame is a reliable parent for the next entry.
        unmatchedExits += 1;
        stack.length = 0;
        continue;
      }
      stack.pop();
      const inclusive = ((rec.tick32 >>> 0) - top.enterTick) >>> 0;
      const self = (inclusive - top.childTicks) >>> 0;
      const inclusiveTicks = BigInt(inclusive);
      const selfTicks = BigInt(self);
      const existing = functions.find(top.functionId);
      if (existing) {
        existing.calls += 1;
        existing.inclusiveTicks += inclusiveTicks;
        existing.selfTicks += selfTicks;
      } else if (!functions.insert(top.functionId, { calls: 1, inclusiveTicks, selfTicks })) {
        throw new Error("Profile function count exceeded the derived capacity");
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!;
        // A child and its incoming edge become observable together.
        const edgeKey = parent.functionId * 65536 + top.functionId;
        if (!edgeCounts.insert(edgeKey, (edgeCounts.find(edgeKey) ?? 0) + 1)) {
          throw new Error("Profile edge count exceeded the input record count");
        }
        parent.childTicks = (parent.childTicks + inclusive) >>> 0;
      }
    }
  }

  return { functions, edgeCounts, unmatchedExits, mayContainDroppedRecords: true };
}
