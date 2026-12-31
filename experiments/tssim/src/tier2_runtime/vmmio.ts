import type { BufferDirection, HalBufferPhase } from "./hal.ts";
import assert from "node:assert/strict";
import { DEVICE_PAGE_BYTES, DEFAULT_SYSTEM_CONFIG, planVmmio, tlbEntriesFor, type SystemConfig } from "../tier1_core/config.ts";
import { MutableFlatMapStorage, type ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
import { err, ok, type Result, type TaskId } from "../tier1_core/types.ts";

/**
 * Tier 2 vMMIO & guest linear memory translation aligned with runtime_vmmio.md:
 * - Stage 1 (Bit 31 == 0): O(1) comparison-based FastAddressCheck bypass (never touches TLB/FlatMap).
 * - Stage 3 (FC=13/14/15): 2-stage folding XOR direct-mapped TLB
 *   (`t = v ^ (v >>> first); (t ^ (t >>> second)) & mask`, O(1)) backed by a sorted fixed-capacity
 *   PTE FlatMap (`FB_CONF_VMMIO_MAX_PTES`, O(log N)).
 * - Bit-parallel consecutive bitmap allocator for FC=14 SHM virtual pages (O(1) shift-AND + ctz).
 * - Unconditional PTE permission + mappingSize + owner checks on both TLB hit and miss.
 */
export const WASM_PAGE_SIZE = 65536;
export const VMMIO_PAGE_SHIFT = 12;
export const VMMIO_PAGE_SIZE = DEVICE_PAGE_BYTES; // FB_PAGE_SIZE = 4096

export const FC_STATIC_DEVICE = 0xc;
export const FC_DYNAMIC = 0xd;
export const FC_SHM = 0xe;
export const FC_PASSTHROUGH = 0xf;

export const VMMIO_IPCR_BASE = 0xc000_1000;
export const VMMIO_VIRQ_BASE = 0xc000_3000;

export const PTE_EXEC = 1 << 0;
export const PTE_WRITE = 1 << 1;
export const PTE_READ = 1 << 2;
export const PTE_VALID = 1 << 3;

export interface MmioAddressRange {
  readonly base: number;
  readonly size: number;
}

export type MemoryTrap =
  | "oob_access"
  | "undefined_fc"
  | "unregistered_page"
  | "access_violation"
  | "owner_mismatch";

export const HAL_DYNAMIC_BASE = 0xd000_0000;

// A driver may consume a prefix synchronously. Its backing never crosses the
// write callback boundary, even for an unaligned SHM source (TEST-MEM-40).
type CopyPrefix = (destination: Uint8Array) => void;
interface BulkOps {
  readonly read: (ctx: Uint8Array, offset: number, length: number) => Uint8Array;
  readonly write: (ctx: Uint8Array, offset: number, copy: CopyPrefix, length: number) => void;
}

// Trusted host leaves. Scalar values are unsigned bit patterns (bigint for 64 bits).
export interface MemoryOps {
  readonly fixedWidth?: 1 | 2 | 4 | 8;
  readonly read: (ctx: Uint8Array, offset: number, width: number) => number | bigint;
  readonly write: (ctx: Uint8Array, offset: number, width: number, value: number | bigint) => void;
  readonly bulk?: BulkOps;
}

function writePrefix(dst: Uint8Array, prefix: Uint8Array) {
  // memmove before zeroing the tail. A destination override must not receive the view.
  Uint8Array.prototype.set.call(dst, prefix.subarray(0, dst.length));
  if (prefix.length < dst.length) dst.fill(0, prefix.length);
}

const bulkOps: BulkOps = Object.freeze({
  read(ctx: Uint8Array, offset: number, length: number) {
    return ctx.subarray(offset, offset + length);
  },
  write(ctx: Uint8Array, offset: number, copy: CopyPrefix, length: number) {
    copy(ctx.subarray(offset, offset + length));
  },
});

const scalarOps: MemoryOps = Object.freeze({
  read(ctx: Uint8Array, offset: number, width: number) {
    const short = offset + width > ctx.length;
    const v = short ? new DataView(new ArrayBuffer(width)) : new DataView(ctx.buffer, ctx.byteOffset + offset, width);
    if (short) new Uint8Array(v.buffer).set(ctx.subarray(offset));
    switch (width) {
      case 1: return v.getUint8(0);
      case 2: return v.getUint16(0, true);
      case 4: return v.getUint32(0, true);
      default: return v.getBigUint64(0, true);
    }
  },
  write(ctx: Uint8Array, offset: number, width: number, value: number | bigint) {
    if (offset >= ctx.length) return;
    const short = offset + width > ctx.length;
    const v = short ? new DataView(new ArrayBuffer(width)) : new DataView(ctx.buffer, ctx.byteOffset + offset, width);
    switch (width) {
      case 1: v.setUint8(0, Number(value)); break;
      case 2: v.setUint16(0, Number(value), true); break;
      case 4: v.setUint32(0, Number(value), true); break;
      default: v.setBigUint64(0, BigInt(value), true);
    }
    if (short) ctx.set(new Uint8Array(v.buffer, 0, ctx.length - offset), offset);
  },
});

export const bufferOps: MemoryOps = Object.freeze({ ...scalarOps, bulk: bulkOps });

type RegisterReader = (alignedByteOffset: number) => number;

export type DeviceRights = { readonly read: boolean; readonly write: boolean };

/** Host configuration, never supplied by a guest. One platform region in this profile. */
export interface PassthroughResource {
  readonly mode: "shared" | "exclusive";
  readonly bytes: Uint8Array;
  readonly rights: DeviceRights;
  readonly ops?: MemoryOps;
}

function fixedExtent(bytes: Uint8Array): boolean {
  const buffer = bytes.buffer;
  return bytes.length > 0 && !("resizable" in buffer && buffer.resizable) &&
    !("growable" in buffer && buffer.growable);
}

/** Capture the configured window once, retaining the device bytes across guest restarts. */
export function configuredPassthrough(base: number, resource?: PassthroughResource): PassthroughResource | undefined {
  if (!resource) return undefined;
  const { bytes, mode, rights, ops } = resource;
  assert.ok(base !== 0 && fixedExtent(bytes) && bytes.length <= VMMIO_PAGE_SIZE,
    "Configured passthrough requires one enabled, fixed-size page");
  const table = ops && {
    fixedWidth: ops.fixedWidth, read: ops.read, write: ops.write,
    bulk: ops.bulk && { read: ops.bulk.read, write: ops.bulk.write },
  };
  return { bytes, mode, rights: { read: rights.read, write: rights.write }, ops: table };
}

/** Opaque to the caller. Only this module can bind the physical bytes to a PTE. */
interface SharedBacking {
  readonly bytes: Uint8Array;
  readonly allocation: object;
  readonly readOwner: () => TaskId | null;
}

let backingOf: (mapping: SharedMapping) => SharedBacking;

export class SharedMapping {
  readonly #backing: SharedBacking;

  constructor(bytes: Uint8Array, allocation: object, readOwner: () => TaskId | null) {
    this.#backing = { bytes, allocation, readOwner };
  }

  static {
    backingOf = mapping => mapping.#backing;
  }
}

export interface SharedMappingSource {
  sharedMapping(handle: number): object | null;
}

interface MemoryBinding {
  readonly allocation?: object;
  readonly loanLimit?: number;
  readonly firstVpn: number;
  readonly pageCount: number;
  readonly bytes: Uint8Array;
  readonly ops: MemoryOps;
  readonly padded: boolean;
  readonly readOwner?: (id: number) => TaskId | null;
}

interface Translation {
  readonly binding: MemoryBinding;
  readonly word: number;
}

function blockOffset(page: Translation, addr: number): number {
  return (page.word & 0xff000) + (addr & 4095);
}

interface Endpoint {
  readonly ops: BulkOps;
  readonly shared?: Translation;
  readonly bytes: Uint8Array;
  readonly offset: number;
}

function checkSharedEndpoint(endpoint: Endpoint, caller?: TaskId): void {
  const page = endpoint.shared;
  if (page) assert.equal(page.binding.readOwner!(page.word >>> 20), caller, "SHM grant changed during bulk transfer");
}

export function packStage3Pte(id: number, page: number, perms: number, owner: number): number {
  assert.ok(Number.isInteger(id) && id >= 0 && id < 4096);
  assert.ok(Number.isInteger(page) && page >= 0 && page < 256);
  assert.ok(Number.isInteger(owner) && owner >= 0 && owner < 255);
  assert.ok(Number.isInteger(perms) && perms >= 0 && perms < 16);
  return ((id << 20) | (page << 12) | (perms << 8) | owner) >>> 0;
}

export interface PtePermissions {
  readonly read?: boolean;
  readonly write?: boolean;
  readonly exec?: boolean;
}

/**
 * Bit-Parallel Consecutive Bitmap Allocator for FC=14 SHM virtual pages.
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

  findConsecutive(k: number): number | null {
    // TEST-VMMIO-26: a one-page search skips the shift loop.
    if (k <= 0 || k > this.numVpages || this.freeBitmap === 0) return null;
    let candidates = this.freeBitmap >>> 0;
    for (let shift = 1; shift < k; shift += 1) {
      candidates = (candidates & (this.freeBitmap >>> shift)) >>> 0;
      if (candidates === 0) return null;
    }
    const lowest = (candidates & -candidates) >>> 0;
    const vpageStart = 31 - Math.clz32(lowest);
    return vpageStart;
  }

  reserve(start: number, count: number): boolean {
    if (start < 0 || count <= 0 || start + count > this.numVpages) return false;
    const mask = (count === 32 ? 0xffff_ffff : ((1 << count) - 1) << start) >>> 0;
    if (((this.freeBitmap & mask) >>> 0) !== mask) return false;
    this.freeBitmap = (this.freeBitmap & ~mask) >>> 0;
    return true;
  }

  allocConsecutive(k: number): number | null {
    const start = this.findConsecutive(k);
    return start !== null && this.reserve(start, k) ? start : null;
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

export interface TlbFold {
  readonly first: number;
  readonly second: number;
  readonly mask: number;
}

export function foldXorTlbIndex(vpn: number, fold: TlbFold): number {
  const t = vpn ^ (vpn >>> fold.first);
  return (t ^ (t >>> fold.second)) & fold.mask;
}

// The preferred SHM placement is compact. Each HAL slot is a separate loan scenario.
function foldCost(fold: TlbFold, occupied: Uint8Array, shm: number, pt: number, hal: number): number {
  occupied.fill(0);
  if (pt) occupied[foldXorTlbIndex(pt, fold)] = 1;
  let conflicts = 0;
  for (let i = 0; i < shm; i++) {
    const index = foldXorTlbIndex(ShmVirtualAddressAllocator.vpageToVpn(i), fold);
    conflicts += occupied[index]!;
    occupied[index] = 1;
  }
  let loans = 0;
  for (let i = 0; i < hal; i++) {
    loans += occupied[foldXorTlbIndex((HAL_DYNAMIC_BASE >>> VMMIO_PAGE_SHIFT) + i, fold)]!;
  }
  return conflicts * (hal + 1) + loans;
}

// On equal placement costs prefer distinct FC bases, then the index width.
function baseConflict(fold: TlbFold, shm: number, pt: number, hal: number): boolean {
  const h = hal ? foldXorTlbIndex(HAL_DYNAMIC_BASE >>> VMMIO_PAGE_SHIFT, fold) : -1;
  const s = shm ? foldXorTlbIndex(ShmVirtualAddressAllocator.vpageToVpn(0), fold) : -2;
  const p = pt ? foldXorTlbIndex(pt, fold) : -3;
  return h === s || h === p || s === p;
}

// Build-time search on the target. The simulator runs it once when constructing the domain.
function selectFold(entries: number, shm: number, pt: number, hal: number): TlbFold {
  const occupied = new Uint8Array(entries);
  const width = 31 - Math.clz32(entries);
  const mask = entries - 1;
  let best = { first: 1, second: 2, mask };
  let minimum = Infinity;
  for (let first = 1; first < 19; first++) {
    for (let second = first + 1; second < 20; second++) {
      const pair = { first, second, mask };
      const cost = 4 * foldCost(pair, occupied, shm, pt, hal) +
        2 * Number(baseConflict(pair, shm, pt, hal)) + Number(first !== width);
      if (cost < minimum) {
        minimum = cost;
        best = pair;
      }
    }
  }
  return Object.freeze(best);
}

export function planTlb(config: SystemConfig) {
  const { ptes, tlbEntries, shmPages } = planVmmio(config);
  const fold = selectFold(tlbEntries, shmPages, config.vsocPassthroughBase >>> VMMIO_PAGE_SHIFT, config.maxHalBuffers);
  return { ptes, fold };
}

function deviceFlags(rights: DeviceRights): number {
  return PTE_VALID | (rights.read ? PTE_READ : 0) | (rights.write ? PTE_WRITE : 0);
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

// TEST-MEM-40: a retained table entry would bypass the owner check after reuse.
interface BindingTables {
  readonly shmAllocator: ShmVirtualAddressAllocator;
  readonly source?: SharedMappingSource;
  readonly memory: (MemoryBinding | undefined)[];
  readonly tlbEntries: (Translation | undefined)[];
}

let bindingsOf: (mappings: VmmioMappings) => BindingTables;

/** One translation and device domain for the lifetime of the vSoC. */
export class VmmioMappings {
  readonly #bindings: BindingTables;

  static {
    bindingsOf = mappings => mappings.#bindings;
  }

  readonly ipcr?: RegisterReader;
  readonly virq?: RegisterReader;
  vdmaHandler?: VdmaHandler;
  readonly ptes: MutableFlatMapStorage<number>;
  readonly pteView: ReadOnlyFlatMapView<number>;
  // Split representation of the same slot: tag here, private word and binding in BindingTables.
  readonly tlbVpns: Int32Array;
  readonly fold: TlbFold;
  readonly maxShmHandles: number;
  allowedRanges: readonly MmioAddressRange[] | null = null;
  guestRamSizeLimit = 0x8000_0000;
  tlbHits = 0;
  tlbMisses = 0;

  constructor(config: number | SystemConfig = DEFAULT_SYSTEM_CONFIG,
    maxShmHandles = (typeof config === "number" ? DEFAULT_SYSTEM_CONFIG : config).maxShmBlocks,
    maxShmPages = (typeof config === "number" ? DEFAULT_SYSTEM_CONFIG : config).maxShmPages,
    ipcr?: RegisterReader, virq?: RegisterReader, source?: SharedMappingSource) {
    this.ipcr = ipcr;
    this.virq = virq;
    assert.equal(!!ipcr, !!virq);
    // A standalone numeric fixture has no configured HAL or Passthrough layout.
    const { ptes: maxPtes, fold } = typeof config === "number"
      ? { ptes: config, fold: selectFold(tlbEntriesFor(config), Math.min(config, maxShmPages), 0, 0) }
      : planTlb(config);
    const tlbSize = fold.mask + 1;
    this.ptes = new MutableFlatMapStorage<number>(maxPtes);
    this.pteView = this.ptes.view();
    this.tlbVpns = new Int32Array(tlbSize).fill(-1);
    this.fold = fold;
    // ID 0 is the sole HAL loan. SHM uses its allocator slot; remaining IDs name platform resources.
    assert.ok(Number.isInteger(maxShmHandles) && maxShmHandles >= 0 && maxShmHandles < 4096);
    this.maxShmHandles = maxShmHandles;
    this.#bindings = {
      source,
      shmAllocator: new ShmVirtualAddressAllocator(maxShmPages),
      memory: new Array<MemoryBinding | undefined>(maxShmHandles + 1).fill(undefined),
      tlbEntries: new Array<Translation | undefined>(tlbSize).fill(undefined),
    };
  }

}

/** A module binding selects only the Stage 1 backing. */
export class VmmioSpace {
  readonly #mappings: VmmioMappings;
  readonly #bindings: BindingTables;
  private readonly _wasmMemory: LinearMemory;

  constructor(memory: LinearMemory, mappings: VmmioMappings);
  constructor(initialPages: number | LinearMemory, maxPages: number, maxPtes?: number,
    maxShmHandles?: number, maxShmPages?: number);
  constructor(initialPages: number | LinearMemory, limit: number | VmmioMappings,
    maxPtes?: number, maxShmHandles?: number, maxShmPages?: number) {
    if (typeof limit !== "number") {
      assert.ok(initialPages instanceof LinearMemory);
      this._wasmMemory = initialPages;
      this.#mappings = limit;
    } else {
      this._wasmMemory = typeof initialPages === "number"
        ? new LinearMemory(Math.max(0, Math.min(initialPages, limit)), limit) : initialPages;
      this.#mappings = new VmmioMappings(maxPtes, maxShmHandles, maxShmPages);
    }
    this.#bindings = bindingsOf(this.#mappings);
  }

  get wasmMemory(): LinearMemory { return this._wasmMemory; }
  get tlbHits(): number { return this.#mappings.tlbHits; }
  get tlbMisses(): number { return this.#mappings.tlbMisses; }
  get vdmaHandler(): VdmaHandler | undefined { return this.#mappings.vdmaHandler; }

  sharesMappings(other: VmmioSpace | null): boolean {
    return other !== null && this.#mappings === other.#mappings;
  }

  setAllowedRanges(ranges: readonly MmioAddressRange[] | null): void {
    this.#mappings.allowedRanges = ranges ? ranges.map((r) => ({ base: r.base >>> 0, size: r.size >>> 0 })) : null;
  }

  mapHalBuffer(guestBase: number, bytes: Uint8Array, current: () => TaskId | null,
               direction: BufferDirection): false | ((phase: HalBufferPhase) => void) {
    if (!fixedExtent(bytes) || (guestBase >>> 28) !== FC_DYNAMIC || bytes.length > VMMIO_PAGE_SIZE || this.#bindings.memory[0]) return false;
    if (direction !== "tx" && direction !== "rx") return false;
    const limit = direction === "tx" ? packPerms() : PTE_VALID | PTE_READ;
    if (!this.#lendDevice(0, guestBase, bytes, bufferOps, limit, direction === "tx" ? limit : PTE_VALID, current)) return false;
    const binding = this.#bindings.memory[0];
    assert.ok(binding);
    return phase => this.#setHalPhase(binding, phase);
  }

  // TEST-HAL-28: keep the reservation and the borrower while closing access.
  // Only the issuer holds this callback. A re-loan always has a new binding.
  #setHalPhase(binding: MemoryBinding, phase: HalBufferPhase): void {
    assert.ok(binding === this.#bindings.memory[0] && binding.loanLimit !== undefined);
    const vpn = binding.firstVpn;
    const old = this.#mappings.pteView.find(vpn);
    assert.ok(old !== undefined && (old >>> 20) === 0);
    const owner = old & 255;
    const tx = !!(binding.loanLimit & PTE_WRITE);
    assert.ok(phase === "busy" || (tx ? phase === "preparing" : phase === "empty" || phase === "readable"));
    const flags = phase === "preparing" ? packPerms() : phase === "readable" ? PTE_VALID | PTE_READ : PTE_VALID;
    const next = packStage3Pte(0, 0, flags, owner);
    if (next === old) return;
    assert.ok(this.#mappings.ptes.insert(vpn, next));
    this.invalidateVpn(vpn);
  }

  unmapHalBuffer(owner: TaskId): boolean { return this.#endDeviceLoan(0, owner); }

  setGuestRamWindow(sizeBytes: number | null): void {
    this.#mappings.guestRamSizeLimit = Math.min(sizeBytes ?? 0x8000_0000, 0x8000_0000);
  }

  isAllowedAddress(addr: number, size: number): boolean {
    if (this.#mappings.allowedRanges === null) return true;
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(size) || addr < 0 || size < 0) return false;
    const end = addr + size;
    if (end > 0x1_0000_0000) return false;
    for (let i = 0; i < this.#mappings.allowedRanges.length; i += 1) {
      const r = this.#mappings.allowedRanges[i]!;
      if (addr >= r.base && end <= r.base + r.size) return true;
    }
    return false;
  }

  private get platformId(): number { return this.#mappings.maxShmHandles + 1; }

  // Only the runtime holds the configured domain. Standalone spaces allow explicit registration.
  registerPassthrough(base: number, resource: PassthroughResource,
                      current?: () => TaskId | null, domain?: VmmioMappings): Result<void, MemoryTrap> {
    if (this.#bindings.source && domain !== this.#mappings) return err("access_violation");
    const { bytes, rights, mode, ops = scalarOps } = resource;
    const id = this.platformId;
    if (!fixedExtent(bytes) || this.#bindings.memory[id] || id >= 4096 || (base >>> 28) !== FC_PASSTHROUGH ||
        (ops.fixedWidth && bytes.byteOffset % ops.fixedWidth !== 0) ||
        !this.isAllowedAddress(base, bytes.length)) return err("access_violation");
    const limit = deviceFlags(rights);
    if (mode === "shared") {
      return this.#install(id, base, bytes, false, limit, 0, undefined, ops)
        ? ok(undefined) : err("oob_access");
    }
    if (mode !== "exclusive" || !current || !this.#canInstall(id, base, bytes, 0)) return err("access_violation");
    // Keep the static binding, but publish no PTE until the platform lends it.
    this.#bindings.memory[id] = {
      firstVpn: base >>> 12, pageCount: Math.ceil(bytes.length / VMMIO_PAGE_SIZE),
      bytes, ops, padded: false, loanLimit: limit, readOwner: current,
    };
    return ok(undefined);
  }

  lendPassthrough(rights: DeviceRights): boolean {
    const id = this.platformId;
    const b = this.#bindings.memory[id];
    if (!b?.readOwner || b.loanLimit === undefined) return false;
    const base = b.firstVpn * VMMIO_PAGE_SIZE;
    return this.isAllowedAddress(base, b.bytes.length) &&
      this.#lendDevice(id, base, b.bytes, b.ops, b.loanLimit, deviceFlags(rights), b.readOwner);
  }

  returnPassthrough(): boolean {
    const owner = this.#bindings.memory[this.platformId]?.readOwner?.(this.platformId);
    return !!owner && this.#endDeviceLoan(this.platformId, owner);
  }

  reclaimPassthrough(task: TaskId): boolean {
    return this.#endDeviceLoan(this.platformId, task);
  }

  detachPassthrough(domain?: VmmioMappings): void {
    if (this.#bindings.source && domain !== this.#mappings) return;
    this.#removeBinding(this.platformId);
  }

  #lendDevice(id: number, base: number, bytes: Uint8Array, ops: MemoryOps,
              limit: number, flags: number, current: NonNullable<MemoryBinding["readOwner"]>): boolean {
    const owner = current(id);
    if (!owner || (flags & ~limit) || (id !== 0 && !(flags & (PTE_READ | PTE_WRITE))) ||
        this.#mappings.pteView.find(base >>> 12) !== undefined) return false;
    return this.#install(id, base, bytes, id === 0, flags, owner, current, ops, limit);
  }

  #endDeviceLoan(id: number, owner: TaskId): boolean {
    const b = this.#bindings.memory[id];
    if (!owner || b?.loanLimit === undefined) return false;
    const word = this.#mappings.pteView.find(b.firstVpn);
    if (word === undefined || (word >>> 20) !== id || (word & 255) !== owner) return false;
    this.#removeBinding(id, id === this.platformId);
    return true;
  }

  #canInstall(id: number, base: number, bytes: Uint8Array, previous: number): boolean {
    const { ptes } = this.#mappings;
    const first = base >>> 12;
    const count = Math.ceil(bytes.length / VMMIO_PAGE_SIZE);
    if (base !== (base >>> 0) || (base & 4095) !== 0 || id >= 4096 || count < 1 || count > 256 ||
        (first >>> 16) !== ((first + count - 1) >>> 16) ||
        ptes.size - previous + count > ptes.capacity) return false;
    for (let i = 0; i < count; i++) {
      const word = this.#mappings.pteView.find(first + i);
      if (word !== undefined && (word >>> 20) !== id) return false;
    }
    return true;
  }

  #install(id: number, base: number, bytes: Uint8Array, padded: boolean, perms: number,
           owner: number, readOwner?: MemoryBinding["readOwner"], ops: MemoryOps = bufferOps,
           loanLimit?: number, allocation?: object): boolean {
    const { ptes } = this.#mappings;
    const { memory } = this.#bindings;
    const first = base >>> VMMIO_PAGE_SHIFT;
    const count = Math.ceil(bytes.length / VMMIO_PAGE_SIZE);
    const old = memory[id];
    const previous = old && loanLimit === undefined ? old.pageCount : 0;
    if (!Number.isInteger(owner) || owner < 0 || owner >= 255 || !this.#canInstall(id, base, bytes, previous)) return false;
    if (readOwner && loanLimit === undefined) {
      if (old && (first !== old.firstVpn || previous !== count)) return false;
      if (!old && !this.#bindings.shmAllocator.reserve(first - 0xe0000, count)) return false;
    }
    if (previous) this.#removeBinding(id);
    if (!old || previous) memory[id] = { firstVpn: first, pageCount: count, bytes, ops, padded, readOwner, loanLimit, allocation };
    for (let i = 0; i < count; i++) {
      assert.ok(ptes.insert(first + i, packStage3Pte(id, i, perms, owner)));
      this.invalidateVpn(first + i);
    }
    return true;
  }

  #removeBinding(id: number, keep = false): void {
    const binding = this.#bindings.memory[id];
    if (!binding) return;
    for (let page = 0; page < binding.pageCount; page++) {
      const vpn = binding.firstVpn + page;
      this.invalidateVpn(vpn);
      this.#mappings.ptes.remove(vpn);
    }
    if (!keep) this.#bindings.memory[id] = undefined;
  }

  allocAndMapShm(handle: number, source: SharedMappingSource, perms?: PtePermissions): number | null {
    return this.#installShared(undefined, handle, source, perms);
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
    const idx = foldXorTlbIndex(vpn, this.#mappings.fold);
    if (this.#mappings.tlbVpns[idx] === (vpn | 0)) {
      this.#mappings.tlbVpns[idx] = -1;
      this.#bindings.tlbEntries[idx] = undefined;
    }
  }

  #lookupPte(vpn: number): Translation | undefined {
    const idx = foldXorTlbIndex(vpn, this.#mappings.fold);
    if (this.#mappings.tlbVpns[idx] === (vpn | 0)) {
      this.#mappings.tlbHits += 1;
      return this.#bindings.tlbEntries[idx];
    }
    this.#mappings.tlbMisses += 1;
    const word = this.#mappings.pteView.find(vpn);
    if (word === undefined) return undefined;
    const binding = this.#bindings.memory[word >>> 20];
    const page = (word >>> 12) & 255;
    const offset = page * VMMIO_PAGE_SIZE;
    if (!binding || binding.firstVpn + page !== vpn || offset >= binding.bytes.length) return undefined;
    // Cache the binding itself (operations and context), never the current data.
    const entry = { word, binding };
    this.#mappings.tlbVpns[idx] = vpn;
    this.#bindings.tlbEntries[idx] = entry;
    return entry;
  }

  mapShared(guestBase: number, handle: number, source: SharedMappingSource, perms?: PtePermissions): boolean {
    return this.#installShared(guestBase, handle, source, perms) !== null;
  }

  #installShared(base: number | undefined, handle: number, source: SharedMappingSource,
                 perms?: PtePermissions, previous?: { allocation: object; owner: number }): number | null {
    const id = handle & 0xffff;
    if (!id || id > this.#mappings.maxShmHandles) return null;
    if (this.#bindings.source && source !== this.#bindings.source) return null;
    const mapping = source.sharedMapping(handle);
    if (!mapping) return null;
    assert.ok(mapping instanceof SharedMapping);
    const { bytes, allocation, readOwner } = backingOf(mapping);
    const owner = readOwner();
    if (!fixedExtent(bytes) || !owner) return null;
    if (previous && (allocation !== previous.allocation || owner !== previous.owner || this.#bindings.memory[id])) return null;
    if (base === undefined) {
      const start = this.#bindings.shmAllocator.findConsecutive(Math.ceil(bytes.length / VMMIO_PAGE_SIZE));
      if (start === null) return null;
      base = ShmVirtualAddressAllocator.vpageToAddr(start);
    }
    if (base !== (base >>> 0) || (base >>> 28) !== FC_SHM) return null;
    return this.#install(id, base, bytes, true, packPerms(perms), owner, readOwner,
      bufferOps, undefined, allocation) ? base : null;
  }

  captureSharedMapping(handle: number): ((source: SharedMappingSource) => boolean) | undefined {
    const id = handle & 0xffff;
    if (!id || id > this.#mappings.maxShmHandles) return undefined;
    const binding = this.#bindings.memory[id];
    if (!binding?.allocation) return undefined;
    const base = binding.firstVpn * VMMIO_PAGE_SIZE;
    const word = this.#mappings.pteView.find(binding.firstVpn)!;
    const previous = { allocation: binding.allocation, owner: word & 255 };
    const flags = (word >>> 8) & 15;
    const perms = { read: !!(flags & PTE_READ), write: !!(flags & PTE_WRITE), exec: !!(flags & PTE_EXEC) };
    // TEST-MEM-33: reacquire the current issuance only after the sender gets ownership back.
    return source => this.#installShared(base, id, source, perms, previous) !== null;
  }

  unmapShared(shmHandle: number): void {
    const id = shmHandle & 0xffff;
    if (!id || id > this.#mappings.maxShmHandles) return;
    const b = this.#bindings.memory[id];
    if (!b) return;
    this.#removeBinding(id);
    this.#bindings.shmAllocator.freeConsecutive(b.firstVpn - 0xe0000, b.pageCount);
  }

  private get ramLimit(): number {
    return Math.min(this.#mappings.guestRamSizeLimit, this.wasmMemory.bytes.byteLength);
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

  // Stage 2 selects only the two complete VPNs. No handler table, PTE or TLB.
  private staticPage(addr: number): RegisterReader | undefined {
    switch (addr >>> VMMIO_PAGE_SHIFT) {
      case VMMIO_IPCR_BASE >>> VMMIO_PAGE_SHIFT: return this.#mappings.ipcr;
      case VMMIO_VIRQ_BASE >>> VMMIO_PAGE_SHIFT: return this.#mappings.virq;
      default: return undefined;
    }
  }

  private readStatic(addr: number, width: 1 | 4): Result<number, MemoryTrap> {
    if ((addr >>> 0) !== addr) return err("oob_access");
    const offset = addr & (VMMIO_PAGE_SIZE - 1);
    if (offset + width > VMMIO_PAGE_SIZE) return err("oob_access");
    const readWord = this.staticPage(addr);
    if (!readWord) return err("unregistered_page");
    if (width === 4 && (offset & 3)) return err("oob_access");
    const word = readWord(offset & ~3);
    return ok(width === 4 ? word : (word >>> ((offset & 3) * 8)) & 0xff);
  }

  #resolveCheckedVmmio(
    addr: number,
    width: number,
    isWrite: boolean,
    callerTaskId?: TaskId,
    bulk = false,
  ): Result<Translation, MemoryTrap> {
    const uaddr = addr >>> 0;
    if (addr !== uaddr) return err("oob_access");
    const fc = uaddr >>> 28;
    if (!isKnownFc(fc)) return err("undefined_fc");
    const vpn = uaddr >>> VMMIO_PAGE_SHIFT;
    const endVpn = (uaddr + Math.max(width, 1) - 1) >>> VMMIO_PAGE_SHIFT;
    if (vpn !== endVpn) return err("oob_access");
    // Only loadU8 and loadU32 can read a static page.
    if (fc === FC_STATIC_DEVICE) return err(this.staticPage(uaddr) ? "access_violation" : "unregistered_page");
    const page = this.#lookupPte(vpn);
    if (!page) return err("unregistered_page");
    const owner = page.word & 255;
    const perms = (page.word >>> 8) & 15;
    if (!(perms & PTE_VALID) || !(perms & (isWrite ? PTE_WRITE : PTE_READ))) return err("access_violation");
    if (owner && (callerTaskId !== owner ||
        (page.binding.readOwner && page.binding.readOwner(page.word >>> 20) !== owner))) return err("owner_mismatch");
    if (!page.binding.padded && blockOffset(page, uaddr) + width > page.binding.bytes.length) return err("oob_access");
    const fixed = page.binding.ops.fixedWidth;
    if (!bulk && fixed && (fixed !== width || blockOffset(page, uaddr) % fixed !== 0)) return err("access_violation");
    return ok(page);
  }

  #readScalar(page: Translation, addr: number, width: number): number | bigint {
    const { ops, bytes } = page.binding;
    return ops.read(bytes, blockOffset(page, addr), width);
  }

  #writeScalar(page: Translation, addr: number, width: number, value: number | bigint): void {
    const { ops, bytes } = page.binding;
    ops.write(bytes, blockOffset(page, addr), width, value);
  }

  loadU8(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 1);
      return r.ok ? ok(this.wasmMemory.bytes[r.value]!) : r;
    }
    if ((uaddr >>> 28) === FC_STATIC_DEVICE) return this.readStatic(addr, 1);
    const res = this.#resolveCheckedVmmio(addr, 1, false, callerTaskId);
    if (!res.ok) return res;
    return ok(Number(this.#readScalar(res.value, uaddr, 1)));
  }

  storeU8(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 1);
      if (!r.ok) return r;
      this.wasmMemory.bytes[r.value] = val & 0xff;
      return ok(undefined);
    }
    const res = this.#resolveCheckedVmmio(addr, 1, true, callerTaskId);
    if (!res.ok) return res;
    this.#writeScalar(res.value, uaddr, 1, val & 0xff);
    return ok(undefined);
  }

  loadU16(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 2);
      return r.ok ? ok(this.wasmMemory.view.getUint16(r.value, true)) : r;
    }
    const res = this.#resolveCheckedVmmio(addr, 2, false, callerTaskId);
    if (!res.ok) return res;
    return ok(Number(this.#readScalar(res.value, uaddr, 2)));
  }

  storeU16(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 2);
      if (!r.ok) return r;
      this.wasmMemory.view.setUint16(r.value, val & 0xffff, true);
      return ok(undefined);
    }
    const res = this.#resolveCheckedVmmio(addr, 2, true, callerTaskId);
    if (!res.ok) return res;
    this.#writeScalar(res.value, uaddr, 2, val & 0xffff);
    return ok(undefined);
  }

  loadU32(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    // Stage 1: Bit 31 == 0 fast RAM bypass (never touches TLB/FlatMap).
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      if (addr < 0 || uaddr !== addr || uaddr + 4 > this.ramLimit) return err("oob_access");
      return ok(this.wasmMemory.view.getUint32(uaddr, true));
    }
    if ((uaddr >>> 28) === FC_STATIC_DEVICE) return this.readStatic(addr, 4);
    const resolved = this.#resolveCheckedVmmio(addr, 4, false, callerTaskId);
    if (!resolved.ok) return resolved;
    const pte = resolved.value;
    return ok(Number(this.#readScalar(pte, uaddr, 4)));
  }

  storeU32(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      if (addr < 0 || uaddr !== addr || uaddr + 4 > this.ramLimit) return err("oob_access");
      this.wasmMemory.view.setUint32(uaddr, val >>> 0, true);
      return ok(undefined);
    }
    const resolved = this.#resolveCheckedVmmio(addr, 4, true, callerTaskId);
    if (!resolved.ok) return resolved;
    const pte = resolved.value;
    this.#writeScalar(pte, uaddr, 4, val >>> 0);
    return ok(undefined);
  }

  loadU64(addr: number, callerTaskId: TaskId | undefined): Result<bigint, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      return r.ok ? ok(this.wasmMemory.view.getBigUint64(r.value, true)) : r;
    }
    const res = this.#resolveCheckedVmmio(addr, 8, false, callerTaskId);
    if (!res.ok) return res;
    return ok(BigInt(this.#readScalar(res.value, uaddr, 8)));
  }

  storeU64(addr: number, val: bigint, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      if (!r.ok) return r;
      this.wasmMemory.view.setBigUint64(r.value, BigInt.asUintN(64, val), true);
      return ok(undefined);
    }
    const res = this.#resolveCheckedVmmio(addr, 8, true, callerTaskId);
    if (!res.ok) return res;
    this.#writeScalar(res.value, uaddr, 8, BigInt.asUintN(64, val));
    return ok(undefined);
  }

  loadF32(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 4);
      return r.ok ? ok(this.wasmMemory.view.getFloat32(r.value, true)) : r;
    }
    const res = this.#resolveCheckedVmmio(addr, 4, false, callerTaskId);
    if (!res.ok) return res;
    const bits = new DataView(new ArrayBuffer(4));
    bits.setUint32(0, Number(this.#readScalar(res.value, uaddr, 4)), true);
    return ok(bits.getFloat32(0, true));
  }

  storeF32(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 4);
      if (!r.ok) return r;
      this.wasmMemory.view.setFloat32(r.value, val, true);
      return ok(undefined);
    }
    const res = this.#resolveCheckedVmmio(addr, 4, true, callerTaskId);
    if (!res.ok) return res;
    const bits = new DataView(new ArrayBuffer(4));
    bits.setFloat32(0, val, true);
    this.#writeScalar(res.value, uaddr, 4, bits.getUint32(0, true));
    return ok(undefined);
  }

  loadF64(addr: number, callerTaskId: TaskId | undefined): Result<number, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      return r.ok ? ok(this.wasmMemory.view.getFloat64(r.value, true)) : r;
    }
    const res = this.#resolveCheckedVmmio(addr, 8, false, callerTaskId);
    if (!res.ok) return res;
    const bits = new DataView(new ArrayBuffer(8));
    bits.setBigUint64(0, BigInt(this.#readScalar(res.value, uaddr, 8)), true);
    return ok(bits.getFloat64(0, true));
  }

  storeF64(addr: number, val: number, callerTaskId: TaskId | undefined): Result<void, MemoryTrap> {
    const uaddr = addr >>> 0;
    if ((uaddr & 0x8000_0000) === 0) {
      const r = this.checkRamRange(addr, 8);
      if (!r.ok) return r;
      this.wasmMemory.view.setFloat64(r.value, val, true);
      return ok(undefined);
    }
    const res = this.#resolveCheckedVmmio(addr, 8, true, callerTaskId);
    if (!res.ok) return res;
    const bits = new DataView(new ArrayBuffer(8));
    bits.setFloat64(0, val, true);
    this.#writeScalar(res.value, uaddr, 8, bits.getBigUint64(0, true));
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
    const end = this.#resolveEndpoint(addr, len, write, caller);
    return end.ok ? ok(undefined) : end;
  }

  #resolveEndpoint(addr: number, len: number, write: boolean, caller?: TaskId): Result<Endpoint, MemoryTrap> {
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(len) || len < 0 || addr + len > 0x1_0000_0000) {
      return err("oob_access");
    }
    if (addr < 0x8000_0000) {
      const r = this.checkRamRange(addr, len);
      return r.ok ? ok({ ops: bulkOps, bytes: this.wasmMemory.bytes, offset: r.value }) : r;
    }
    if ((addr >>> 28) === FC_STATIC_DEVICE) return err("access_violation");
    const page = this.#resolveCheckedVmmio(addr, Math.max(len, 1), write, caller, true);
    if (!page.ok) return page;
    const { ops, bytes, allocation } = page.value.binding;
    if (!ops.bulk) return err("access_violation");
    return ok({ ops: ops.bulk, bytes, offset: blockOffset(page.value, addr), shared: allocation ? page.value : undefined });
  }

  transferVdma(dst: number, src: number, len: number, caller?: TaskId): Result<void, MemoryTrap> {
    if (dst < 0x8000_0000 && src < 0x8000_0000) return this.copyWithinRam(dst, src, len);
    const d = this.#resolveEndpoint(dst, len, true, caller);
    if (!d.ok) return d;
    const s = this.#resolveEndpoint(src, len, false, caller);
    if (!s.ok) return s;
    if (len === 0) return ok(undefined);
    this.#copyEndpoints(d.value, s.value, len, caller);
    return ok(undefined);
  }

  #copyEndpoints(dst: Endpoint, src: Endpoint, len: number, caller?: TaskId): void {
    let prefix: Uint8Array | undefined = src.ops.read(src.bytes, src.offset, len);
    // The built-in buffer leaves cannot reenter. Check a custom driver's
    // synchronous contract before touching SHM after a call into that driver.
    if (src.ops !== bulkOps) checkSharedEndpoint(dst, caller);
    try {
      dst.ops.write(dst.bytes, dst.offset, target => {
        assert.ok(prefix, "Bulk copy already completed");
        if (dst.ops !== bulkOps) checkSharedEndpoint(src, caller);
        const bytes = prefix;
        prefix = undefined;
        writePrefix(target, bytes);
      }, len);
      assert.ok(prefix === undefined, "Bulk write must complete synchronously");
    } finally {
      prefix = undefined;
    }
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
