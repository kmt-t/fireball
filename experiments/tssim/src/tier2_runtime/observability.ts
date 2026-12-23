/**
 * Tier 2 Runtime observability contract aligned with docs/components/tier2_runtime/runtime_observability.md:
 * - 32-byte little-endian `RuntimeEventV1` fixed-capacity ring (overwrite-oldest + `droppedCount`).
 * - Safe-point `FBEO` 32-byte header batch export (`OK=0`, `BUFFER_TOO_SMALL=1`, `INVALID_HANDLE=2`,
 *   `UNSUPPORTED_VERSION=3`, `NOT_AT_SAFE_POINT=4`).
 * - Disabled configuration uses NOOP_EVENT_SINK with zero ring allocation or clock reads.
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

export const EVENT_RECORD_BYTES = 32;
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

export type RuntimeEvent =
  | { readonly kind: "module_loaded"; readonly funcCount: number }
  | { readonly kind: "block_enter"; readonly pc: number; readonly funcIndex: number }
  | { readonly kind: "func_call"; readonly funcIndex: number }
  | { readonly kind: "loop_backedge"; readonly pc: number }
  | { readonly kind: "yield"; readonly pc: number }
  | { readonly kind: "trap"; readonly pc: number; readonly reason: string }
  | { readonly kind: "exit"; readonly code: number };

export interface RuntimeEventSink {
  emit(event: RuntimeEvent): void;
}

export const NOOP_EVENT_SINK: RuntimeEventSink = {
  emit(): void {
    // intentional no-op when observability is disabled
  },
};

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
  private correlationSeq = 0;
  atSafePoint = true;

  constructor(capacity: number, clockFrequencyHz = 0, clockDomain = 0) {
    if (capacity <= 0 || (capacity & (capacity - 1)) !== 0) {
      throw new Error("RuntimeEventRing capacity must be a power of 2");
    }
    this.capacity = capacity;
    this.clockFrequencyHz = clockFrequencyHz >>> 0;
    this.clockDomain = clockDomain >>> 0;
    this.buffer = new Uint8Array(capacity * EVENT_RECORD_BYTES);
    this.view = new DataView(this.buffer.buffer);
  }

  get pendingCount(): number {
    return this.count;
  }

  private writeEventRecord(off: number, ev: RuntimeEventV1): void {
    const u32 = (v: number | undefined, fallback: number): number => (v ?? fallback) >>> 0;
    const flags = ev.flags ?? (ev.timestampTicks !== undefined ? EVENT_FLAG_TICK_VALID : 0);
    this.view.setUint16(off + 0, ev.kind & 0xffff, true);
    this.view.setUint16(off + 2, flags & 0xffff, true);
    this.view.setUint32(off + 4, u32(ev.moduleId, 0xffff_ffff), true);
    this.view.setUint32(off + 8, u32(ev.functionId, 0xffff_ffff), true);
    this.view.setUint32(off + 12, u32(ev.guestPc, 0xffff_ffff), true);
    this.view.setUint32(off + 16, u32(ev.correlationId, 0xffff_ffff), true);
    this.view.setUint32(off + 20, u32(ev.value, 0), true);
    this.view.setBigUint64(off + 24, BigInt.asUintN(64, ev.timestampTicks ?? 0n), true);
  }

  record(ev: RuntimeEventV1): void {
    this.writeEventRecord(this.writeIndex * EVENT_RECORD_BYTES, ev);
    this.writeIndex = (this.writeIndex + 1) & (this.capacity - 1);
    if (this.count === this.capacity) {
      this.readIndex = (this.readIndex + 1) & (this.capacity - 1);
      this.droppedCount = (this.droppedCount + 1) >>> 0;
    } else {
      this.count += 1;
    }
  }

  emit(event: RuntimeEvent): void {
    // Only coarse semantic boundary events enter RuntimeEventRing (runtime_observability.md §3.4).
    switch (event.kind) {
      case "module_loaded":
        this.record({ kind: EVENT_KIND_MODULE_LOADED, moduleId: 0, value: event.funcCount });
        break;
      case "func_call":
        this.correlationSeq = (this.correlationSeq + 1) >>> 0;
        this.record({ kind: EVENT_KIND_FUNCTION_ENTER, moduleId: 0, functionId: event.funcIndex, correlationId: this.correlationSeq });
        break;
      case "yield":
        this.record({ kind: EVENT_KIND_YIELD, moduleId: 0, guestPc: event.pc });
        break;
      case "trap":
        this.record({ kind: EVENT_KIND_TRAP, moduleId: 0, guestPc: event.pc });
        break;
      case "exit":
        this.record({ kind: EVENT_KIND_FUNCTION_EXIT, moduleId: 0, value: event.code >>> 0 });
        break;
      case "block_enter":
      case "loop_backedge":
        // Explicitly excluded from RuntimeEventSink per runtime_observability.md §3.4.
        break;
    }
  }

  exportBatch(abiMajor: number, destination: Uint8Array): BatchExportResult {
    if (abiMajor !== 1) return { status: EVENT_EXPORT_UNSUPPORTED_VERSION, requiredSize: 0 };
    if (!this.atSafePoint) return { status: EVENT_EXPORT_NOT_AT_SAFE_POINT, requiredSize: 0 };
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
    dv.setUint16(14, (this.clockFrequencyHz > 0 ? EVENT_FLAG_TICK_VALID : 0), true);
    dv.setUint32(16, this.count >>> 0, true);
    dv.setUint32(20, this.droppedCount >>> 0, true);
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
