import { DEFAULT_SYSTEM_CONFIG, type ProfileLimits, validateProfileLimits } from "../tier1_core/config.ts";
import { LOG_LEVEL_DEBUG, PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT, type LoggerPort } from "../tier2_runtime/logging.ts";
import { MutableFlatMapStorage, type ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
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

  private readonly limits: ProfileLimits;

  constructor(logger: LoggerPort, limits: ProfileLimits = DEFAULT_SYSTEM_CONFIG) {
    validateProfileLimits(limits);
    this.limits = limits;
    this.logger = logger;
  }

  record(ev: RuntimeEventV1): void {
    if (ev.kind !== EVENT_KIND_FUNCTION_ENTER && ev.kind !== EVENT_KIND_FUNCTION_EXIT) return;
    const { moduleId, functionId } = ev;
    const { maxModules, maxFunctions } = this.limits;
    // Missing or unpublished identities must never alias module zero.
    if (moduleId === undefined || !Number.isInteger(moduleId) || moduleId < 0 || moduleId >= maxModules ||
        functionId === undefined || !Number.isInteger(functionId) || functionId < 0 || functionId >= maxFunctions) return;
    const ticks = ev.timestampTicks;
    if (ticks === undefined) return; // No representation for missing time in the fixed log.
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
  // Keep the full subtotal until the parent interval has been checked.
  childTicks: bigint;
}

interface ProfileTotals extends Pick<ProfileReport, "functions" | "edgeCounts"> {
  readonly functionView: ReadOnlyFlatMapView<FunctionSummary>;
  readonly edgeView: ReadOnlyFlatMapView<number>;
}

function recordCompletedCall(
  totals: ProfileTotals,
  frame: ActiveFrame,
  parent: ActiveFrame | undefined,
  inclusiveTicks: bigint,
): void {
  const selfTicks = inclusiveTicks - frame.childTicks;
  const existing = totals.functionView.find(frame.functionId);
  if (existing) {
    existing.calls += 1;
    existing.inclusiveTicks += inclusiveTicks;
    existing.selfTicks += selfTicks;
  } else if (!totals.functions.insert(frame.functionId, { calls: 1, inclusiveTicks, selfTicks })) {
    throw new Error("Profile function count exceeded the derived capacity");
  }
  if (!parent) return;
  // A child and its incoming edge become observable together.
  const edgeKey = parent.functionId * 65536 + frame.functionId;
  if (!totals.edgeCounts.insert(edgeKey, (totals.edgeView.find(edgeKey) ?? 0) + 1)) {
    throw new Error("Profile edge count exceeded the input record count");
  }
  parent.childTicks += inclusiveTicks;
}

/**
 * Host-side aggregator (guest_profiler.md: ログ変換と時間意味論 / ホスト集計).
 * Handles nesting, recursion, 32-bit tick wraparound, and unmatched exits without estimating.
 */
export function aggregateProfileRecords(records: readonly ProfileLogRecord[]): ProfileReport {
  // A matched exit contributes at most one u16 function, and at most one incoming edge.
  const functions = new MutableFlatMapStorage<FunctionSummary>(Math.min(records.length, 65536));
  const edgeCounts = new MutableFlatMapStorage<number>(records.length);
  const totals = { functions, edgeCounts, functionView: functions.view(), edgeView: edgeCounts.view() };
  const stack: ActiveFrame[] = [];
  let unmatchedExits = 0;

  for (const rec of records) {
    if (!Number.isInteger(rec.functionId) || rec.functionId < 0 || rec.functionId > 0xffff) {
      throw new RangeError("Profile function ID exceeds u16");
    }
    if (rec.eventId === PROF_LOG_FUNCTION_ENTER) {
      stack.push({
        functionId: rec.functionId >>> 0,
        callId: rec.callId >>> 0,
        enterTick: rec.tick32 >>> 0,
        childTicks: 0n,
      });
    } else if (rec.eventId === PROF_LOG_FUNCTION_EXIT) {
      const top = stack.pop();
      const inclusiveTicks = top ? BigInt(((rec.tick32 >>> 0) - top.enterTick) >>> 0) : 0n;
      if (!top || top.functionId !== (rec.functionId >>> 0) ||
          top.callId !== (rec.callId >>> 0) || top.childTicks > inclusiveTicks) {
        // No remaining frame is a reliable parent for the next entry.
        unmatchedExits += 1;
        stack.length = 0;
        continue;
      }
      recordCompletedCall(totals, top, stack.at(-1), inclusiveTicks);
    }
  }

  return { functions, edgeCounts, unmatchedExits, mayContainDroppedRecords: true };
}
