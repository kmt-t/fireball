import assert from "node:assert/strict";
import { MutableFlatMapStorage } from "../tier1_core/containers.ts";
import { err, ok, type Result, type TaskId } from "../tier1_core/types.ts";

/**
 * Tier 2 vMMIO & guest linear memory translation aligned with runtime_vmmio.md & vmmio_concept.py:
 * - Stage 1 (Bit 31 == 0): O(1) comparison-based FastAddressCheck bypass (never touches TLB/FlatMap).
 * - Stage 2/3 (Bit 31 == 1, FC=12/13/14/15): 2-stage folding XOR direct-mapped TLB
 *   (`t = v ^ (v >>> 10); (t ^ (t >>> 5)) & mask`, O(1)) backed by a sorted fixed-capacity
 *   PTE FlatMap (`FB_CONF_VMMIO_MAX_PTES = 64`, O(log N)).
 * - Bit-parallel consecutive bitmap allocator for FC=14 SHM virtual pages (O(1) shift-AND + ctz).
 * - Unconditional PTE permission + mappingSize + owner checks on both TLB hit and miss.
 */
export const WASM_PAGE_SIZE = 65536;
export const VMMIO_PAGE_SHIFT = 12;
export const VMMIO_PAGE_SIZE = 1 << VMMIO_PAGE_SHIFT; // FB_PAGE_SIZE = 4096

export const FC_STATIC_DEVICE = 0xc;
export const FC_DYNAMIC = 0xd;
export const FC_SHM = 0xe;
export const FC_PASSTHROUGH = 0xf;

export const VMMIO_IPCR_BASE = 0xc000_1000;
export const VMMIO_VIRQ_BASE = 0xc000_3000;
export const VMMIO_HOOK_IPCR = 1;
export const VMMIO_HOOK_VIRQ = 2;

export const PTE_EXEC = 1 << 0;
export const PTE_WRITE = 1 << 1;
export const PTE_READ = 1 << 2;
export const PTE_VALID = 1 << 3;

export interface MmioAddressRange {
  readonly base: number;
  readonly size: number;
}

export function formatShmVmmioHandle(vpageIdx: number, slotIdx: number): number {
  return (((vpageIdx & 0xff) << 8) | (slotIdx & 0xff)) >>> 0;
}

export function parseShmVmmioHandle(handle: number): { readonly vpageIdx: number; readonly slotIdx: number } {
  return { vpageIdx: (handle >>> 8) & 0xff, slotIdx: handle & 0xff };
}

export type MemoryTrap =
  | "oob_access"
  | "undefined_fc"
  | "unregistered_page"
  | "access_violation"
  | "owner_mismatch";

export interface MmioDeviceHandler {
  readU8?(offset: number): Result<number, MemoryTrap>;
  writeU8?(offset: number, value: number): Result<void, MemoryTrap>;
  readU32(offset: number): Result<number, MemoryTrap>;
  writeU32(offset: number, value: number): Result<void, MemoryTrap>;
}

export function createReadOnlyPageHandler(getWords: () => Uint32Array): MmioDeviceHandler {
  return {
    readU8: (offset) => {
      const words = getWords();
      if (offset < 0 || offset >= words.byteLength) return err("oob_access");
      return ok(new Uint8Array(words.buffer, words.byteOffset, words.byteLength)[offset]!);
    },
    writeU8: () => err("access_violation"),
    readU32: (offset) => {
      const words = getWords();
      if (offset < 0 || (offset & 3) !== 0 || offset + 4 > words.byteLength) return err("oob_access");
      return ok(words[offset >>> 2]! >>> 0);
    },
    writeU32: () => err("access_violation"),
  };
}

export interface PtePermissions {
  readonly read?: boolean;
  readonly write?: boolean;
  readonly exec?: boolean;
}

type DataPteEntry =
  | {
      readonly kind: "shm";
      readonly vpn: number;
      readonly guestBase: number;
      readonly size: number;
      readonly perms: number;
      readonly shmHandle: number;
      readonly view: DataView;
      readonly readOwner: (handle: number) => TaskId | null;
    }
  | {
      readonly kind: "passthrough";
      readonly vpn: number;
      readonly guestBase: number;
      readonly size: number;
      readonly perms: number;
      readonly view: DataView;
    };

type PteEntry =
  | {
      readonly kind: "mmio";
      readonly vpn: number;
      readonly base: number;
      readonly size: number;
      readonly perms: number;
      readonly handler: MmioDeviceHandler;
    }
  | DataPteEntry;

/**
 * Bit-Parallel Consecutive Bitmap Allocator for FC=14 SHM virtual pages (vmmio_concept.py).
 */
export class ShmVirtualAddressAllocator {
  static readonly BASE_ADDR = 0xe000_0000;
  readonly numVpages: number;
  private freeBitmap: number;

  constructor(numVpages = 32) {
    assert.ok(numVpages >= 1 && numVpages <= 32, "numVpages must be 1..32");
    this.numVpages = numVpages;
    this.freeBitmap = numVpages === 32 ? 0xffff_ffff : ((1 << numVpages) - 1) >>> 0;
  }

  allocConsecutive(k: number): number | null {
    if (k <= 0 || k > this.numVpages) return null;
    let candidates = this.freeBitmap >>> 0;
    for (let shift = 1; shift < k; shift += 1) {
      candidates = (candidates & (this.freeBitmap >>> shift)) >>> 0;
      if (candidates === 0) return null;
    }
    const lowest = (candidates & -candidates) >>> 0;
    const vpageStart = 31 - Math.clz32(lowest);
    const mask = (k === 32 ? 0xffff_ffff : ((1 << k) - 1) << vpageStart) >>> 0;
    this.freeBitmap = (this.freeBitmap & ~mask) >>> 0;
    return vpageStart;
  }

  freeConsecutive(vpageStart: number, k: number): void {
    assert.ok(vpageStart >= 0 && k > 0 && vpageStart + k <= this.numVpages, "Invalid vpage range");
    const mask = (k === 32 ? 0xffff_ffff : ((1 << k) - 1) << vpageStart) >>> 0;
    assert.ok((this.freeBitmap & mask) === 0, "Double free detected in vpage allocator");
    this.freeBitmap = (this.freeBitmap | mask) >>> 0;
  }

  static vpageToAddr(vpageIdx: number): number {
    return (ShmVirtualAddressAllocator.BASE_ADDR | (vpageIdx << VMMIO_PAGE_SHIFT)) >>> 0;
  }

  static vpageToVpn(vpageIdx: number): number {
    return ShmVirtualAddressAllocator.vpageToAddr(vpageIdx) >>> VMMIO_PAGE_SHIFT;
  }
}

export function foldXorTlbIndex(vpn: number, mask: number): number {
  const u = vpn >>> 0;
  const temp = (u ^ (u >>> 10)) >>> 0;
  return (temp ^ (temp >>> 5)) & mask;
}

function packPerms(p?: PtePermissions): number {
  let bits = PTE_VALID;
  if (p?.read !== false) bits |= PTE_READ;
  if (p?.write !== false) bits |= PTE_WRITE;
  if (p?.exec === true) bits |= PTE_EXEC;
  return bits;
}

function isKnownFc(fc: number): boolean {
  return fc === FC_STATIC_DEVICE || fc === FC_DYNAMIC || fc === FC_SHM || fc === FC_PASSTHROUGH;
}

export interface VdmaHandler {
  transfer(dst: number, src: number, byteCount: number, space: VmmioSpace, caller?: TaskId): Result<void, MemoryTrap>;
}

/** One linear memory can be re-exported. Its views change together on growth.
 * Each vSoC keeps its own vMMIO permissions, devices and translations. */
export class LinearMemory extends WebAssembly.Memory {
  readonly maxPages: number;
  readonly declaredMax: number | null;
  bytes = new Uint8Array(this.buffer);
  view = new DataView(this.buffer);

  constructor(initial: number, maximum: number, declaredMax: number | null = maximum) {
    super({ initial, maximum });
    this.maxPages = maximum;
    this.declaredMax = declaredMax;
  }

  override grow(delta: number): number {
    const prev = super.grow(delta);
    this.bytes = new Uint8Array(this.buffer);
    this.view = new DataView(this.buffer);
    return prev;
  }
}

/** One translation and device domain for the lifetime of the vSoC. */
export class VmmioMappings {
  vdmaHandler?: VdmaHandler;
  readonly ptes: MutableFlatMapStorage<PteEntry>;
  readonly tlbVpns: Int32Array;
  readonly tlbEntries: (PteEntry | undefined)[];
  readonly tlbMask: number;
  readonly shmVpns: (number[] | undefined)[];
  readonly hooks: MutableFlatMapStorage<MmioDeviceHandler>;
  allowedRanges: readonly MmioAddressRange[] | null = null;
  maxRegions = Number.POSITIVE_INFINITY;
  regionCount = 0;
  guestRamSizeLimit = 0x8000_0000;
  readonly shmAllocator: ShmVirtualAddressAllocator;
  tlbHits = 0;
  tlbMisses = 0;

  constructor(maxPtes = 64, tlbSize = 32, maxShmHandles = 16, maxShmPages = 32) {
    assert.ok(tlbSize > 0 && (tlbSize & (tlbSize - 1)) === 0, "TLB entry count must be a power of 2");
    this.ptes = new MutableFlatMapStorage<PteEntry>(maxPtes);
    this.hooks = new MutableFlatMapStorage<MmioDeviceHandler>(16);
    this.tlbVpns = new Int32Array(tlbSize).fill(-1);
    this.tlbEntries = new Array<PteEntry | undefined>(tlbSize).fill(undefined);
    this.tlbMask = tlbSize - 1;
    this.shmVpns = new Array<number[] | undefined>(maxShmHandles + 1).fill(undefined);
    this.shmAllocator = new ShmVirtualAddressAllocator(maxShmPages);
  }

}

/** A module binding selects only the Stage 1 backing. */
export class VmmioSpace {
  private readonly mappings: VmmioMappings;
  private _wasmMemory: LinearMemory;

  constructor(memory: LinearMemory, mappings: VmmioMappings);
  constructor(initialPages: number | LinearMemory, maxPages: number, maxPtes?: number, tlbSize?: number,
    maxShmHandles?: number, maxShmPages?: number);
  constructor(initialPages: number | LinearMemory, limit: number | VmmioMappings,
    maxPtes?: number, tlbSize?: number, maxShmHandles?: number, maxShmPages?: number) {
    if (typeof limit !== "number") {
      assert.ok(initialPages instanceof LinearMemory);
      this._wasmMemory = initialPages;
      this.mappings = limit;
    } else {
      this._wasmMemory = typeof initialPages === "number"
        ? new LinearMemory(Math.max(0, Math.min(initialPages, limit)), limit) : initialPages;
      this.mappings = new VmmioMappings(maxPtes, tlbSize, maxShmHandles, maxShmPages);
    }
  }

  get wasmMemory(): LinearMemory { return this._wasmMemory; }
  get shmAllocator(): ShmVirtualAddressAllocator { return this.mappings.shmAllocator; }
  get tlbHits(): number { return this.mappings.tlbHits; }
  get tlbMisses(): number { return this.mappings.tlbMisses; }
  get vdmaHandler(): VdmaHandler | undefined { return this.mappings.vdmaHandler; }

  sharesMappings(other: VmmioSpace | null): boolean {
    return this.mappings === other?.mappings;
  }

  setAllowedRanges(ranges: readonly MmioAddressRange[] | null): void {
    this.mappings.allowedRanges = ranges ? ranges.map((r) => ({ base: r.base >>> 0, size: r.size >>> 0 })) : null;
  }

  setMaxRegions(limit: number): void {
    this.mappings.maxRegions = limit;
  }

  setGuestRamWindow(sizeBytes: number | null): void {
    this.mappings.guestRamSizeLimit = Math.min(sizeBytes ?? 0x8000_0000, 0x8000_0000);
  }

  resetMemory(initialPages: number): void {
    const maxPages = this._wasmMemory.maxPages;
    const declaredMax = this._wasmMemory.declaredMax;
    this._wasmMemory = new LinearMemory(Math.max(0, Math.min(initialPages, maxPages)), maxPages, declaredMax);
  }

  isAllowedAddress(addr: number, size: number): boolean {
    if (this.mappings.allowedRanges === null) return true;
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(size) || addr < 0 || size < 0) return false;
    const end = addr + size;
    if (end > 0x1_0000_0000) return false;
    for (let i = 0; i < this.mappings.allowedRanges.length; i += 1) {
      const r = this.mappings.allowedRanges[i]!;
      if (addr >= r.base && end <= r.base + r.size) return true;
    }
    return false;
  }

  registerHook(hookId: number, handler: MmioDeviceHandler, base?: number, size?: number): Result<void, MemoryTrap> {
    if (!Number.isInteger(hookId) || hookId <= 0) return err("access_violation");
    if (this.mappings.hooks.find(hookId >>> 0) !== undefined) return err("access_violation");
    if (!this.mappings.hooks.insert(hookId >>> 0, handler)) return err("oob_access");
    const targetBase = base ?? (hookId === VMMIO_HOOK_IPCR ? VMMIO_IPCR_BASE : hookId === VMMIO_HOOK_VIRQ ? VMMIO_VIRQ_BASE : undefined);
    if (targetBase !== undefined) {
      this.registerMmio(targetBase, size ?? VMMIO_PAGE_SIZE, handler, { read: true, write: false });
    }
    return ok(undefined);
  }

  registerPassthrough(guestBase: number, backing: Uint8Array, perms?: PtePermissions): Result<void, MemoryTrap> {
    const ubase = guestBase >>> 0;
    const usize = backing.byteLength;
    if ((ubase >>> 28) !== FC_PASSTHROUGH || usize === 0 || !this.isAllowedAddress(ubase, usize)) {
      return err("access_violation");
    }
    const packed = packPerms(perms);
    const view = new DataView(backing.buffer, backing.byteOffset, backing.byteLength);
    const firstVpn = ubase >>> VMMIO_PAGE_SHIFT;
    const lastVpn = (ubase + usize - 1) >>> VMMIO_PAGE_SHIFT;
    const pageCount = lastVpn - firstVpn + 1;
    if (this.mappings.ptes.size + pageCount > this.mappings.ptes.capacity) return err("oob_access");
    for (let vpn = firstVpn; vpn <= lastVpn; vpn += 1) {
      const entry: PteEntry = { kind: "passthrough", vpn, guestBase: ubase, size: usize, perms: packed, view };
      this.mappings.ptes.insert(vpn, entry);
      this.invalidateVpn(vpn);
    }
    return ok(undefined);
  }

  allocAndMapShm(
    numPages: number,
    shmHandle: number,
    bytes: Uint8Array,
    readOwner: (handle: number) => TaskId | null,
    perms?: PtePermissions,
  ): number | null {
    const start = this.shmAllocator.allocConsecutive(numPages);
    if (start === null) return null;
    const base = ShmVirtualAddressAllocator.vpageToAddr(start);
    this.mapShared(base, shmHandle, bytes, readOwner, perms);
    return base;
  }

  unmapAndFreeShm(vpageStart: number, numPages: number, shmHandle: number): void {
    this.unmapShared(shmHandle);
    this.shmAllocator.freeConsecutive(vpageStart, numPages);
  }

  get pageCount(): number {
    return this.wasmMemory.bytes.byteLength / WASM_PAGE_SIZE;
  }

  get byteLength(): number {
    return this.wasmMemory.bytes.byteLength;
  }

  rawBytes(): Uint8Array {
    return this.wasmMemory.bytes;
  }

  grow(deltaPages: number): number {
    if (deltaPages < 0 || this.pageCount + deltaPages > this.wasmMemory.maxPages) return -1;
    try {
      return this.wasmMemory.grow(deltaPages);
    } catch {
      return -1;
    }
  }

  private invalidateVpn(vpn: number): void {
    const idx = foldXorTlbIndex(vpn, this.mappings.tlbMask);
    if (this.mappings.tlbVpns[idx] === (vpn | 0)) {
      this.mappings.tlbVpns[idx] = -1;
      this.mappings.tlbEntries[idx] = undefined;
    }
  }

  private lookupPte(vpn: number): PteEntry | undefined {
    const idx = foldXorTlbIndex(vpn, this.mappings.tlbMask);
    if (this.mappings.tlbVpns[idx] === (vpn | 0)) {
      this.mappings.tlbHits += 1;
      return this.mappings.tlbEntries[idx];
    }
    this.mappings.tlbMisses += 1;
    const entry = this.mappings.ptes.find(vpn >>> 0);
    if (entry !== undefined) {
      this.mappings.tlbVpns[idx] = vpn | 0;
      this.mappings.tlbEntries[idx] = entry;
    }
    return entry;
  }

  registerMmio(base: number, size: number, handler: MmioDeviceHandler, perms?: PtePermissions): void {
    const ubase = base >>> 0;
    const usize = size >>> 0;
    if (usize === 0) return;
    assert.ok(this.mappings.regionCount < this.mappings.maxRegions, "FB_CONF_VMMIO_MAX_REGIONS exceeded");
    const packed = packPerms(perms);
    const firstVpn = ubase >>> VMMIO_PAGE_SHIFT;
    const lastVpn = (ubase + usize - 1) >>> VMMIO_PAGE_SHIFT;
    for (let vpn = firstVpn; vpn <= lastVpn; vpn += 1) {
      const entry: PteEntry = { kind: "mmio", vpn, base: ubase, size: usize, perms: packed, handler };
      assert.ok(this.mappings.ptes.insert(vpn, entry), "FB_CONF_VMMIO_MAX_PTES exceeded");
      this.invalidateVpn(vpn);
    }
    this.mappings.regionCount += 1;
  }

  unregisterMmio(base: number, size: number): void {
    const ubase = base >>> 0;
    const usize = size >>> 0;
    if (usize === 0) return;
    const firstVpn = ubase >>> VMMIO_PAGE_SHIFT;
    const lastVpn = (ubase + usize - 1) >>> VMMIO_PAGE_SHIFT;
    for (let vpn = firstVpn; vpn <= lastVpn; vpn += 1) {
      this.mappings.ptes.remove(vpn);
      this.invalidateVpn(vpn);
    }
    if (this.mappings.regionCount > 0) this.mappings.regionCount -= 1;
  }

  mapShared(
    guestBase: number,
    shmHandle: number,
    bytes: Uint8Array,
    readOwner: (handle: number) => TaskId | null,
    perms?: PtePermissions,
  ): void {
    const slotId = shmHandle & 0xffff;
    const ubase = guestBase >>> 0;
    const usize = bytes.byteLength;
    if (usize === 0) return;
    const packed = packPerms(perms);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const firstVpn = ubase >>> VMMIO_PAGE_SHIFT;
    const lastVpn = (ubase + usize - 1) >>> VMMIO_PAGE_SHIFT;
    this.unmapShared(slotId);
    const mapped: number[] = [];
    for (let vpn = firstVpn; vpn <= lastVpn; vpn += 1) {
      const entry: PteEntry = {
        kind: "shm", vpn, guestBase: ubase, size: usize, perms: packed, shmHandle: slotId, view, readOwner,
      };
      assert.ok(this.mappings.ptes.insert(vpn, entry), "FB_CONF_VMMIO_MAX_PTES exceeded");
      this.invalidateVpn(vpn);
      mapped.push(vpn);
    }
    this.mappings.shmVpns[slotId] = mapped;
  }

  captureSharedMapping(handle: number): (() => boolean) | undefined {
    const slotId = handle & 0xffff;
    const pages = this.mappings.shmVpns[slotId];
    if (!pages) return undefined;
    const entries = pages.map((vpn) => {
      const entry = this.mappings.ptes.find(vpn);
      assert.ok(entry?.kind === "shm" && entry.shmHandle === slotId);
      return entry;
    });
    return () => {
      // Never overwrite an unrelated translation or install a partial range.
      if (this.mappings.ptes.size + pages.length > this.mappings.ptes.capacity ||
          pages.some((vpn) => this.mappings.ptes.find(vpn) !== undefined)) return false;
      for (const entry of entries) {
        this.mappings.ptes.insert(entry.vpn, entry);
        this.invalidateVpn(entry.vpn);
      }
      this.mappings.shmVpns[slotId] = pages;
      return true;
    };
  }

  unmapShared(shmHandle: number): void {
    const slotId = shmHandle & 0xffff;
    const mapped = this.mappings.shmVpns[slotId];
    if (!mapped) return;
    for (let i = 0; i < mapped.length; i += 1) {
      const vpn = mapped[i]!;
      this.mappings.ptes.remove(vpn);
      this.invalidateVpn(vpn);
    }
    this.mappings.shmVpns[slotId] = undefined;
  }

  private get ramLimit(): number {
    return Math.min(this.mappings.guestRamSizeLimit, this.wasmMemory.bytes.byteLength);
  }

  private checkRamRange(addr: number, length: number): Result<number, MemoryTrap> {
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(length) || addr < 0 || length < 0) {
      return err("oob_access");
    }
    const uaddr = addr >>> 0;
    if (uaddr !== addr || uaddr + length > this.ramLimit) {
      return err("oob_access");
    }
    return ok(uaddr);
  }

  private checkPteAccess(
    pte: PteEntry,
    uaddr: number,
    width: number,
    isWrite: boolean,
    callerTaskId?: TaskId,
  ): Result<PteEntry, MemoryTrap> {
    // Unconditional permission check (runs on BOTH TLB hit and TLB miss).
    if ((pte.perms & PTE_VALID) === 0) return err("access_violation");
    if (isWrite && (pte.perms & PTE_WRITE) === 0) return err("access_violation");
    if (!isWrite && (pte.perms & PTE_READ) === 0) return err("access_violation");
    if (pte.kind === "mmio") {
      return uaddr < pte.base || uaddr + width > pte.base + pte.size ? err("oob_access") : ok(pte);
    }
    if (pte.kind === "passthrough") {
      return uaddr < pte.guestBase || uaddr + width > pte.guestBase + pte.size ? err("oob_access") : ok(pte);
    }
    return this.checkSharedAccess(pte, uaddr, width, callerTaskId);
  }

  private resolveCheckedVmmio(
    addr: number,
    width: number,
    isWrite: boolean,
    callerTaskId?: TaskId,
  ): Result<PteEntry, MemoryTrap> {
    const uaddr = addr >>> 0;
    if (addr !== uaddr) return err("oob_access");
    const fc = uaddr >>> 28;
    if (!isKnownFc(fc)) return err("undefined_fc");
    const vpn = uaddr >>> VMMIO_PAGE_SHIFT;
    const endVpn = (uaddr + Math.max(width, 1) - 1) >>> VMMIO_PAGE_SHIFT;
    if (vpn !== endVpn) return err("oob_access");
    const pte = this.lookupPte(vpn);
    if (!pte) return err("unregistered_page");
    return this.checkPteAccess(pte, uaddr, width, isWrite, callerTaskId);
  }

  private checkSharedAccess(pte: Extract<PteEntry, { kind: "shm" }>, uaddr: number, width: number, callerTaskId?: TaskId): Result<PteEntry, MemoryTrap> {
    if (uaddr < pte.guestBase || uaddr + width > pte.guestBase + pte.size) return err("oob_access");
    if (!callerTaskId || pte.readOwner(pte.shmHandle) !== callerTaskId) {
      return err("owner_mismatch");
    }
    return ok(pte);
  }

  loadU8(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 1);
      return r.ok ? ok(this.wasmMemory.bytes[r.value]!) : r;
    }
    const res = this.resolveCheckedVmmio(addr, 1, false, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") {
      return res.value.handler.readU8 ? res.value.handler.readU8(uaddr - res.value.base) : err("access_violation");
    }
    return ok(res.value.view.getUint8(uaddr - res.value.guestBase));
  }

  storeU8(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 1);
      if (!r.ok) return r;
      this.wasmMemory.bytes[r.value] = val & 0xff;
      return ok(undefined);
    }
    const res = this.resolveCheckedVmmio(addr, 1, true, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") {
      return res.value.handler.writeU8
        ? res.value.handler.writeU8(uaddr - res.value.base, val & 0xff)
        : err("access_violation");
    }
    res.value.view.setUint8(uaddr - res.value.guestBase, val & 0xff);
    return ok(undefined);
  }

  loadU16(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 2);
      return r.ok ? ok(this.wasmMemory.view.getUint16(r.value, true)) : r;
    }
    const res = this.resolveCheckedVmmio(addr, 2, false, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    return ok(res.value.view.getUint16(uaddr - res.value.guestBase, true));
  }

  storeU16(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 2);
      if (!r.ok) return r;
      this.wasmMemory.view.setUint16(r.value, val & 0xffff, true);
      return ok(undefined);
    }
    const res = this.resolveCheckedVmmio(addr, 2, true, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    res.value.view.setUint16(uaddr - res.value.guestBase, val & 0xffff, true);
    return ok(undefined);
  }

  loadU32(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    // Stage 1: Bit 31 == 0 fast RAM bypass (never touches TLB/FlatMap).
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      if (addr < 0 || uaddr !== addr || uaddr + 4 > this.ramLimit) return err("oob_access");
      return ok(this.wasmMemory.view.getUint32(uaddr, true));
    }
    const resolved = this.resolveCheckedVmmio(addr, 4, false, callerTaskId);
    if (!resolved.ok) return resolved;
    const pte = resolved.value;
    if (pte.kind === "mmio") return pte.handler.readU32(uaddr - pte.base);
    return ok(pte.view.getUint32(uaddr - pte.guestBase, true));
  }

  storeU32(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      if (addr < 0 || uaddr !== addr || uaddr + 4 > this.ramLimit) return err("oob_access");
      this.wasmMemory.view.setUint32(uaddr, val >>> 0, true);
      return ok(undefined);
    }
    const resolved = this.resolveCheckedVmmio(addr, 4, true, callerTaskId);
    if (!resolved.ok) return resolved;
    const pte = resolved.value;
    if (pte.kind === "mmio") return pte.handler.writeU32(uaddr - pte.base, val >>> 0);
    pte.view.setUint32(uaddr - pte.guestBase, val >>> 0, true);
    return ok(undefined);
  }

  loadU64(addr: number, callerTaskId: TaskId | undefined): Result<bigint, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      return r.ok ? ok(this.wasmMemory.view.getBigUint64(r.value, true)) : r;
    }
    const res = this.resolveCheckedVmmio(addr, 8, false, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    return ok(res.value.view.getBigUint64(uaddr - res.value.guestBase, true));
  }

  storeU64(addr: number, val: bigint, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      if (!r.ok) return r;
      this.wasmMemory.view.setBigUint64(r.value, BigInt.asUintN(64, val), true);
      return ok(undefined);
    }
    const res = this.resolveCheckedVmmio(addr, 8, true, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    res.value.view.setBigUint64(uaddr - res.value.guestBase, BigInt.asUintN(64, val), true);
    return ok(undefined);
  }

  loadF32(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 4);
      return r.ok ? ok(this.wasmMemory.view.getFloat32(r.value, true)) : r;
    }
    const res = this.resolveCheckedVmmio(addr, 4, false, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    return ok(res.value.view.getFloat32(uaddr - res.value.guestBase, true));
  }

  storeF32(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 4);
      if (!r.ok) return r;
      this.wasmMemory.view.setFloat32(r.value, val, true);
      return ok(undefined);
    }
    const res = this.resolveCheckedVmmio(addr, 4, true, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    res.value.view.setFloat32(uaddr - res.value.guestBase, val, true);
    return ok(undefined);
  }

  loadF64(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      return r.ok ? ok(this.wasmMemory.view.getFloat64(r.value, true)) : r;
    }
    const res = this.resolveCheckedVmmio(addr, 8, false, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    return ok(res.value.view.getFloat64(uaddr - res.value.guestBase, true));
  }

  storeF64(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      if (!r.ok) return r;
      this.wasmMemory.view.setFloat64(r.value, val, true);
      return ok(undefined);
    }
    const res = this.resolveCheckedVmmio(addr, 8, true, callerTaskId);
    if (!res.ok) return res;
    if (res.value.kind === "mmio") return err("access_violation");
    res.value.view.setFloat64(uaddr - res.value.guestBase, val, true);
    return ok(undefined);
  }

  readSlice(addr: number, length: number): Result<Uint8Array, MemoryTrap> {
    const r = this.checkRamRange(addr, length);
    if (!r.ok) return r;
    return ok(this.wasmMemory.bytes.subarray(r.value, r.value + length));
  }

  writeSlice(addr: number, data: Uint8Array): Result<void, MemoryTrap> {
    const r = this.checkRamRange(addr, data.byteLength);
    if (!r.ok) return r;
    this.wasmMemory.bytes.set(data, r.value);
    return ok(undefined);
  }

  copyWithinRam(dst: number, src: number, len: number): Result<void, MemoryTrap> {
    const d = this.checkRamRange(dst, len);
    if (!d.ok) return d;
    const s = this.checkRamRange(src, len);
    if (!s.ok) return s;
    this.wasmMemory.bytes.copyWithin(d.value, s.value, s.value + len);
    return ok(undefined);
  }

  /**
   * Unified linear-memory / vDMA copy service (runtime_vsoc.md §4.1):
   * - Both endpoints in Stage 1 RAM: CPU memmove (`copyWithinRam`).
   * - Either endpoint in Stage 2/3 vMMIO (Bit 31 == 1): permission-checked synchronous vDMA handoff.
   */
  copyMemory(
    dst: number,
    src: number,
    len: number,
    vdma?: VdmaHandler,
    callerTaskId?: TaskId,
  ): Result<void, MemoryTrap> {
    const dstMmio = ((dst >>> 0) & 0x8000_0000) !== 0;
    const srcMmio = ((src >>> 0) & 0x8000_0000) !== 0;
    if (!dstMmio && !srcMmio) {
      return this.copyWithinRam(dst, src, len);
    }
    const d = this.checkCopyEndpoint(dst, len, true, callerTaskId);
    if (!d.ok) return d;
    const s = this.checkCopyEndpoint(src, len, false, callerTaskId);
    if (!s.ok) return s;
    if (len === 0) return ok(undefined);
    if (!vdma) return err("access_violation");
    return vdma.transfer(dst >>> 0, src >>> 0, len, this, callerTaskId);
  }

  private checkCopyEndpoint(addr: number, len: number, write: boolean, caller?: TaskId): Result<void, MemoryTrap> {
    if (addr < 0x8000_0000) {
      const range = this.checkRamRange(addr, len);
      return range.ok ? ok(undefined) : range;
    }
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(len) || len < 0 || addr + len > 0x1_0000_0000) {
      return err("oob_access");
    }
    if ((addr >>> 28) === FC_STATIC_DEVICE) return err("access_violation");
    const page = this.resolveCheckedVmmio(addr, Math.max(len, 1), write, caller);
    return page.ok ? ok(undefined) : page;
  }

  private resolveDataSpan(addr: number, len: number, write: boolean, caller?: TaskId): Result<Uint8Array, MemoryTrap> {
    if (addr < 0x8000_0000) {
      const r = this.checkRamRange(addr, len);
      return r.ok ? ok(this.wasmMemory.bytes.subarray(r.value, r.value + len)) : r;
    }
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(len) || len < 0 || addr + len > 0x1_0000_0000) {
      return err("oob_access");
    }
    if ((addr >>> 28) === FC_STATIC_DEVICE) return err("access_violation");
    const page = this.resolveCheckedVmmio(addr, Math.max(len, 1), write, caller);
    if (!page.ok) return page;
    if (page.value.kind === "mmio") return err("access_violation");
    const off = (addr >>> 0) - page.value.guestBase;
    return ok(new Uint8Array(page.value.view.buffer, page.value.view.byteOffset + off, len));
  }

  transferVdma(dst: number, src: number, len: number, caller?: TaskId): Result<void, MemoryTrap> {
    if (dst < 0x8000_0000 && src < 0x8000_0000) return this.copyWithinRam(dst, src, len);
    const dstSpan = this.resolveDataSpan(dst, len, true, caller);
    if (!dstSpan.ok) return dstSpan;
    const srcSpan = this.resolveDataSpan(src, len, false, caller);
    if (!srcSpan.ok) return srcSpan;
    if (len === 0) return ok(undefined);
    const snapshot = srcSpan.value.slice();
    dstSpan.value.set(snapshot);
    return ok(undefined);
  }

  fillRam(dst: number, val: number, len: number): Result<void, MemoryTrap> {
    const d = this.checkRamRange(dst, len);
    if (!d.ok) return d;
    this.wasmMemory.bytes.fill(val & 0xff, d.value, d.value + len);
    return ok(undefined);
  }
}

export function createDefaultVdmaHandler(
  memory: VmmioSpace,
  getCallerTaskId?: () => TaskId | undefined,
): VdmaHandler {
  return {
    transfer: (dst, src, byteCount, space = memory, caller) => space.transferVdma(dst, src, byteCount, caller ?? getCallerTaskId?.()),
  };
}
