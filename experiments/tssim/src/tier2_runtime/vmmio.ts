import { err, ok, type Result, type TaskId } from "../tier1_core/types.ts";

/**
 * Tier 2 vMMIO & guest linear memory translation ({MemoryBoundaryCheck}, {vMMIO_TrapAndEmulate},
 * {vMMIO_Isolation}, {DynamicMmap}).
 */
export const WASM_PAGE_SIZE = 65536;

export type MemoryTrap = "oob_access" | "unmapped_mmio" | "owner_mismatch";

export interface MmioDeviceHandler {
  readU32(offset: number): Result<number, MemoryTrap>;
  writeU32(offset: number, value: number): Result<void, MemoryTrap>;
}

interface MmioRegion {
  readonly base: number;
  readonly size: number;
  readonly handler: MmioDeviceHandler;
}

interface MappedSlice {
  readonly guestBase: number;
  readonly size: number;
  readonly shmHandle: number;
  readonly bytes: Uint8Array;
  readonly readOwner: (handle: number) => TaskId | null;
}

export class VmmioSpace {
  private memory: WebAssembly.Memory;
  private view: DataView;
  private bytes: Uint8Array;
  private readonly maxPages: number;
  private readonly mmioRegions: MmioRegion[] = [];
  private readonly dynamicMaps: MappedSlice[] = [];

  constructor(initialPages: number, maxPages: number) {
    this.maxPages = maxPages;
    const clampedInit = Math.max(0, Math.min(initialPages, maxPages));
    this.memory = new WebAssembly.Memory({ initial: clampedInit, maximum: maxPages });
    this.bytes = new Uint8Array(this.memory.buffer);
    this.view = new DataView(this.memory.buffer);
  }

  get wasmMemory(): WebAssembly.Memory {
    return this.memory;
  }

  get pageCount(): number {
    return this.bytes.byteLength / WASM_PAGE_SIZE;
  }

  get byteLength(): number {
    return this.bytes.byteLength;
  }

  rawBytes(): Uint8Array {
    return this.bytes;
  }

  grow(deltaPages: number): number {
    const prev = this.pageCount;
    if (deltaPages < 0 || prev + deltaPages > this.maxPages) {
      return -1;
    }
    try {
      this.memory.grow(deltaPages);
    } catch {
      return -1;
    }
    this.bytes = new Uint8Array(this.memory.buffer);
    this.view = new DataView(this.memory.buffer);
    return prev;
  }

  registerMmio(base: number, size: number, handler: MmioDeviceHandler): void {
    this.mmioRegions.push({ base: base >>> 0, size: size >>> 0, handler });
  }

  mapShared(
    guestBase: number,
    shmHandle: number,
    bytes: Uint8Array,
    readOwner: (handle: number) => TaskId | null,
  ): void {
    this.dynamicMaps.push({
      guestBase: guestBase >>> 0,
      size: bytes.byteLength,
      shmHandle,
      bytes,
      readOwner,
    });
  }

  unmapShared(shmHandle: number): void {
    const idx = this.dynamicMaps.findIndex((m) => m.shmHandle === shmHandle);
    if (idx !== -1) this.dynamicMaps.splice(idx, 1);
  }

  private checkRamRange(addr: number, length: number): Result<number, MemoryTrap> {
    if (addr < 0 || length < 0) return err("oob_access");
    const uaddr = addr >>> 0;
    if (uaddr !== addr || uaddr + length > this.bytes.byteLength) {
      return err("oob_access");
    }
    return ok(uaddr);
  }

  private findMmio(addr: number, size: number): { region: MmioRegion; offset: number } | null {
    const uaddr = addr >>> 0;
    for (const r of this.mmioRegions) {
      if (uaddr >= r.base && uaddr + size <= r.base + r.size) {
        return { region: r, offset: uaddr - r.base };
      }
    }
    return null;
  }

  private findMappedSlice(addr: number, size: number): { slice: MappedSlice; offset: number } | null {
    const uaddr = addr >>> 0;
    for (const slice of this.dynamicMaps) {
      if (uaddr >= slice.guestBase && uaddr + size <= slice.guestBase + slice.size) {
        return { slice, offset: uaddr - slice.guestBase };
      }
    }
    return null;
  }

  loadU8(addr: number): Result<number, MemoryTrap> {
    const r = this.checkRamRange(addr, 1);
    if (!r.ok) return r;
    return ok(this.bytes[r.value]!);
  }

  storeU8(addr: number, val: number): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, 1);
    if (!r.ok) return r;
    this.bytes[r.value] = val & 0xff;
    return ok(undefined);
  }

  loadU16(addr: number): Result<number, MemoryTrap> {
    const r = this.checkRamRange(addr, 2);
    if (!r.ok) return r;
    return ok(this.view.getUint16(r.value, true));
  }

  storeU16(addr: number, val: number): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, 2);
    if (!r.ok) return r;
    this.view.setUint16(r.value, val & 0xffff, true);
    return ok(undefined);
  }

  loadU32(addr: number, callerTaskId?: TaskId): Result<number, MemoryTrap> {
    if (addr >= 0 && addr < this.bytes.byteLength && addr + 4 <= this.bytes.byteLength) {
      return ok(this.view.getUint32(addr, true));
    }
    const mmio = this.findMmio(addr, 4);
    if (mmio) return mmio.region.handler.readU32(mmio.offset);
    const shm = this.findMappedSlice(addr, 4);
    if (shm) {
      if (callerTaskId !== undefined && shm.slice.readOwner(shm.slice.shmHandle) !== callerTaskId) {
        return err("owner_mismatch");
      }
      const v = new DataView(shm.slice.bytes.buffer, shm.slice.bytes.byteOffset, shm.slice.bytes.byteLength);
      return ok(v.getUint32(shm.offset, true));
    }
    return err("oob_access");
  }

  storeU32(addr: number, val: number, callerTaskId?: TaskId): Result<void, MemoryTrap> {
    if (addr >= 0 && addr < this.bytes.byteLength && addr + 4 <= this.bytes.byteLength) {
      this.view.setUint32(addr, val >>> 0, true);
      return ok(undefined);
    }
    const mmio = this.findMmio(addr, 4);
    if (mmio) return mmio.region.handler.writeU32(mmio.offset, val >>> 0);
    const shm = this.findMappedSlice(addr, 4);
    if (shm) {
      if (callerTaskId !== undefined && shm.slice.readOwner(shm.slice.shmHandle) !== callerTaskId) {
        return err("owner_mismatch");
      }
      const v = new DataView(shm.slice.bytes.buffer, shm.slice.bytes.byteOffset, shm.slice.bytes.byteLength);
      v.setUint32(shm.offset, val >>> 0, true);
      return ok(undefined);
    }
    return err("oob_access");
  }

  loadU64(addr: number): Result<bigint, MemoryTrap> {
    const r = this.checkRamRange(addr, 8);
    if (!r.ok) return r;
    return ok(this.view.getBigUint64(r.value, true));
  }

  storeU64(addr: number, val: bigint): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, 8);
    if (!r.ok) return r;
    this.view.setBigUint64(r.value, BigInt.asUintN(64, val), true);
    return ok(undefined);
  }

  loadF32(addr: number): Result<number, MemoryTrap> {
    const r = this.checkRamRange(addr, 4);
    if (!r.ok) return r;
    return ok(this.view.getFloat32(r.value, true));
  }

  storeF32(addr: number, val: number): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, 4);
    if (!r.ok) return r;
    this.view.setFloat32(r.value, val, true);
    return ok(undefined);
  }

  loadF64(addr: number): Result<number, MemoryTrap> {
    const r = this.checkRamRange(addr, 8);
    if (!r.ok) return r;
    return ok(this.view.getFloat64(r.value, true));
  }

  storeF64(addr: number, val: number): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, 8);
    if (!r.ok) return r;
    this.view.setFloat64(r.value, val, true);
    return ok(undefined);
  }

  readSlice(addr: number, length: number): Result<Uint8Array, MemoryTrap> {
    const r = this.checkRamRange(addr, length);
    if (!r.ok) return r;
    return ok(this.bytes.subarray(r.value, r.value + length));
  }

  writeSlice(addr: number, data: Uint8Array): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, data.byteLength);
    if (!r.ok) return r;
    this.bytes.set(data, r.value);
    return ok(undefined);
  }

  copyWithinRam(dst: number, src: number, len: number): Result<void, MemoryTrap> {
    const d = this.checkRamRange(dst, len);
    if (!d.ok) return d;
    const s = this.checkRamRange(src, len);
    if (!s.ok) return s;
    this.bytes.copyWithin(d.value, s.value, s.value + len);
    return ok(undefined);
  }

  fillRam(dst: number, val: number, len: number): Result<void, MemoryTrap> {
    const d = this.checkRamRange(dst, len);
    if (!d.ok) return d;
    this.bytes.fill(val & 0xff, d.value, d.value + len);
    return ok(undefined);
  }
}
