import { assertPowerOfTwoU32, EVENT_RECORD_BYTES } from "../tier1_core/types.ts";

/**
 * Tier 2 Runtime observability contract aligned with docs/components/tier2_runtime/runtime_observability.md:
 * - Single typed `RuntimeEventSink` port carrying only coarse semantic boundary events.
 * - Concrete sinks: `RuntimeEventRing` (32-byte LE fixed ring + safe-point `FBEO` batch export),
 *   Tier 3 `GuestProfiler` (direct `0x0501`/`0x0502` log emission without a 32-byte ring),
 *   `createTimedEventSink` (static fan-out when both are enabled), or `NOOP_EVENT_SINK`.
 */
export const EVENT_KIND_MODULE_LOADED = 1;
export const EVENT_KIND_FUNCTION_ENTER = 2;
export const EVENT_KIND_FUNCTION_EXIT = 3;
export const EVENT_KIND_JIT_ENTER = 4;
export const EVENT_KIND_JIT_EXIT = 5;
export const EVENT_KIND_HOST_CALL_ENTER = 6;
export const EVENT_KIND_HOST_CALL_EXIT = 7;
export const EVENT_KIND_YIELD = 8;
export const EVENT_KIND_TRAP = 9;
export const EVENT_KIND_DEBUG_STOP = 10;

export const EVENT_FLAG_TICK_VALID = 1 << 0;
export const EVENT_FLAG_ESTIMATED = 1 << 1;
export const EVENT_FLAG_JIT = 1 << 2;

export const EVENT_EXIT_REPLACED = 0xffff_ffff;
export { EVENT_RECORD_BYTES };
export const EVENT_HEADER_BYTES = 32;
export const EVENT_EXPORT_OK = 0;
export const EVENT_EXPORT_BUFFER_TOO_SMALL = 1;
export const EVENT_EXPORT_INVALID_HANDLE = 2;
export const EVENT_EXPORT_UNSUPPORTED_VERSION = 3;
export const EVENT_EXPORT_NOT_AT_SAFE_POINT = 4;

export interface RuntimeEventV1 {
  readonly kind: number;
  readonly flags?: number;
  readonly moduleId?: number;
  readonly functionId?: number;
  readonly guestPc?: number;
  readonly correlationId?: number;
  readonly value?: number;
  readonly timestampTicks?: bigint;
}

export interface RuntimeEventSink {
  record(ev: RuntimeEventV1): void;
}

export const NOOP_EVENT_SINK: RuntimeEventSink = {
  record(): void {
    // intentional no-op when observability and profiling are disabled
  },
};

// start runs before the candidate has a published module ID. Never send
// this stream to a profiler tracking the suspended guest's call stack.
export function startupDiagnostics(ring: RuntimeEventSink | null): RuntimeEventSink {
  if (!ring) return NOOP_EVENT_SINK;
  return { record: ev => ring.record({ ...ev, moduleId: undefined }) };
}

// Single clock owner, including single-destination configurations.
export function createTimedEventSink(
  ring: RuntimeEventRing | null,
  profiler: RuntimeEventSink | null,
  clock: () => bigint,
  clockIsEstimated = false,
): RuntimeEventSink {
  if (!ring && !profiler) return NOOP_EVENT_SINK;
  if (ring && !ring.timed) throw new RangeError("Timed delivery requires a timed ring");
  return {
    record(ev: RuntimeEventV1): void {
      if (!ring && ev.kind !== EVENT_KIND_FUNCTION_ENTER && ev.kind !== EVENT_KIND_FUNCTION_EXIT) return;
      const stamped = ev.timestampTicks !== undefined ? ev : {
        ...ev,
        timestampTicks: clock(),
        flags: (ev.flags ?? 0) | EVENT_FLAG_TICK_VALID | (clockIsEstimated ? EVENT_FLAG_ESTIMATED : 0),
      };
      ring?.record(stamped);
      profiler?.record(stamped);
    },
  };
}

export interface BatchExportResult {
  readonly status: number;
  readonly requiredSize: number;
}

export class RuntimeEventRing implements RuntimeEventSink {
  readonly capacity: number;
  private readonly buffer: Uint8Array;
  private readonly view: DataView;
  private readonly clockFrequencyHz: number;
  private readonly clockDomain: number;
  private readIndex = 0;
  private writeIndex = 0;
  private count = 0;
  droppedCount = 0;
  private readonly isSafePoint: () => boolean;

  constructor(
    capacity: number,
    clockFrequencyHz = 0,
    clockDomain = 0,
    isSafePoint: () => boolean = () => true,
  ) {
    for (const value of [clockFrequencyHz, clockDomain]) {
      if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
        throw new RangeError("Clock frequency and domain must fit u32");
      }
    }
    if (clockFrequencyHz === 0 && clockDomain !== 0) {
      throw new RangeError("An untimed ring requires clock domain zero");
    }
    this.isSafePoint = isSafePoint;
    assertPowerOfTwoU32(capacity, "RuntimeEventRing capacity");
    this.capacity = capacity;
    this.clockFrequencyHz = clockFrequencyHz;
    this.clockDomain = clockDomain;
    this.buffer = new Uint8Array(capacity * EVENT_RECORD_BYTES);
    this.view = new DataView(this.buffer.buffer);
  }

  get timed(): boolean {
    return this.clockFrequencyHz > 0;
  }

  get pendingCount(): number {
    return this.count;
  }

  private writeEventRecord(off: number, ev: RuntimeEventV1): void {
    const u32 = (v: number | undefined, fallback: number): number => (v ?? fallback) >>> 0;
    const ticks = this.timed ? ev.timestampTicks : undefined;
    const baseFlags = ev.flags ?? 0;
    const flags = ticks === undefined
      ? baseFlags & EVENT_FLAG_JIT
      : (baseFlags & (EVENT_FLAG_JIT | EVENT_FLAG_ESTIMATED)) | EVENT_FLAG_TICK_VALID;
    this.view.setUint16(off + 0, ev.kind & 0xffff, true);
    this.view.setUint16(off + 2, flags, true);
    this.view.setUint32(off + 4, u32(ev.moduleId, 0xffff_ffff), true);
    this.view.setUint32(off + 8, u32(ev.functionId, 0xffff_ffff), true);
    this.view.setUint32(off + 12, u32(ev.guestPc, 0xffff_ffff), true);
    this.view.setUint32(off + 16, u32(ev.correlationId, 0xffff_ffff), true);
    this.view.setUint32(off + 20, u32(ev.value, 0), true);
    this.view.setBigUint64(off + 24, BigInt.asUintN(64, ticks ?? 0n), true);
  }

  record(ev: RuntimeEventV1): void {
    this.writeEventRecord(this.writeIndex * EVENT_RECORD_BYTES, ev);
    this.writeIndex = (this.writeIndex + 1) & (this.capacity - 1);
    if (this.count === this.capacity) {
      this.readIndex = (this.readIndex + 1) & (this.capacity - 1);
      // TEST-OBS-11: saturation must never hide a prior loss or stop the ring.
      if (this.droppedCount < 0xffff_ffff) this.droppedCount += 1;
    } else {
      this.count += 1;
    }
  }

  exportBatchWithHandle(validHandle: boolean, abiMajor: number, destination: Uint8Array): BatchExportResult {
    if (!validHandle) return { status: EVENT_EXPORT_INVALID_HANDLE, requiredSize: 0 };
    return this.exportBatch(abiMajor, destination);
  }

  exportBatch(abiMajor: number, destination: Uint8Array): BatchExportResult {
    if (abiMajor !== 1) return { status: EVENT_EXPORT_UNSUPPORTED_VERSION, requiredSize: 0 };
    if (!this.isSafePoint()) return { status: EVENT_EXPORT_NOT_AT_SAFE_POINT, requiredSize: 0 };
    const requiredSize = EVENT_HEADER_BYTES + this.count * EVENT_RECORD_BYTES;
    if (destination.byteLength < requiredSize) {
      return { status: EVENT_EXPORT_BUFFER_TOO_SMALL, requiredSize };
    }
    const dv = new DataView(destination.buffer, destination.byteOffset, destination.byteLength);
    // Magic "FBEO"
    destination[0] = 0x46;
    destination[1] = 0x42;
    destination[2] = 0x45;
    destination[3] = 0x4f;
    dv.setUint16(4, 1, true); // abi_major
    dv.setUint16(6, 0, true); // abi_minor
    dv.setUint16(8, EVENT_HEADER_BYTES, true);
    dv.setUint16(10, EVENT_RECORD_BYTES, true);
    dv.setUint16(12, 1, true); // record_kind = Runtime events
    dv.setUint16(14, (this.timed ? EVENT_FLAG_TICK_VALID : 0), true);
    dv.setUint32(16, this.count >>> 0, true);
    dv.setUint32(20, this.droppedCount, true);
    dv.setUint32(24, this.clockFrequencyHz, true);
    dv.setUint32(28, this.clockDomain, true);

    for (let i = 0; i < this.count; i += 1) {
      const slot = (this.readIndex + i) & (this.capacity - 1);
      const srcOff = slot * EVENT_RECORD_BYTES;
      destination.set(
        this.buffer.subarray(srcOff, srcOff + EVENT_RECORD_BYTES),
        EVENT_HEADER_BYTES + i * EVENT_RECORD_BYTES,
      );
    }
    this.readIndex = this.writeIndex;
    this.count = 0;
    return { status: EVENT_EXPORT_OK, requiredSize };
  }
}
