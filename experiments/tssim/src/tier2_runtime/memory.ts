import assert from "node:assert/strict";
import { planTaskHeaps, runtimeArenaStride, type SystemConfig } from "../tier1_core/config.ts";
import { BumpArena, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import { err, FB_TASK_ID_FLIGHT, ok, type Result, type RuntimeId, type TaskId } from "../tier1_core/types.ts";
import type {
  JitCacheRegionHandle,
  MemoryContract,
  MemoryError,
  PartitionSlice,
  RuntimeArenaHandle,
  ShmHandle,
  SharedLoan,
} from "../tier1_interface/memory.ts";

function packShmHandle(slotId: number, generation: number): number {
  return (((generation & 0xffff) << 16) | (slotId & 0xffff)) >>> 0;
}

function shmSlotId(handle: number): number {
  return handle & 0xffff;
}

function shmHandleGen(handle: number): number {
  return handle >>> 16;
}

/** Issued by composition for one COOS execution. Equality is by identity. */
export interface VmBinding {
  readonly slot: number;
  readonly taskId: TaskId;
}

/** Composition binds the trusted page mapper once. Its opaque result can be
 * cached by callers, but never gives them a physical view. */
type PageMapper = new (bytes: Uint8Array, allocation: object, owner: () => TaskId | null) => object;

interface ShmSlot {
  readonly slotId: number;
  readonly baseAddress: number;
  readonly sizeBytes: number;
  readonly alignedSize: number;
  ownerTask: TaskId; // FB_TASK_ID_FLIGHT (0xFF) means revoked/in-transit
  generation: number;
  active: boolean;
  mapping?: object;
}

interface HostAllocSlot {
  readonly addr: number;
  readonly sizeBytes: number;
  readonly alignedSize: number;
}

interface FreeSegment {
  offset: number;
  size: number;
}

interface PoolAllocSlice {
  readonly offset: number;
  readonly alignedSize: number;
}

/**
 * Fixed-backing, address-sorted first-fit allocator with immediate neighbor coalescing.
 * Zero Map/Set; reclaims freed slices back into `bytes` so repeated alloc/free never leaks.
 */
class CoalescingFreeListPool {
  readonly bytes: Uint8Array;
  private readonly segments: FreeSegment[];

  constructor(capacityBytes: number) {
    this.bytes = new Uint8Array(capacityBytes);
    this.segments = capacityBytes > 0 ? [{ offset: 0, size: capacityBytes }] : [];
  }

  alloc(sizeBytes: number, align = 8): PoolAllocSlice | null {
    if (sizeBytes < 0 || align <= 0 || (align & (align - 1)) !== 0) return null;
    const alignedSize = sizeBytes === 0 ? 0 : (sizeBytes + align - 1) & ~(align - 1);
    for (let i = 0; i < this.segments.length; i += 1) {
      const seg = this.segments[i]!;
      const start = (seg.offset + align - 1) & ~(align - 1);
      const pad = start - seg.offset;
      const end = start + alignedSize;
      if (end > seg.offset + seg.size) continue;
      if (pad === 0 && alignedSize === seg.size) {
        this.segments.splice(i, 1);
      } else if (pad === 0) {
        seg.offset = end;
        seg.size -= alignedSize;
      } else if (end === seg.offset + seg.size) {
        seg.size = pad;
      } else {
        const tail: FreeSegment = { offset: end, size: seg.offset + seg.size - end };
        seg.size = pad;
        this.segments.splice(i + 1, 0, tail);
      }
      return { offset: start, alignedSize };
    }
    return null;
  }

  free(offset: number, alignedSize: number): void {
    if (alignedSize <= 0) return;
    let ins = 0;
    while (ins < this.segments.length && this.segments[ins]!.offset < offset) ins += 1;
    const prev = ins > 0 ? this.segments[ins - 1] : undefined;
    const next = ins < this.segments.length ? this.segments[ins] : undefined;
    const mergePrev = prev !== undefined && prev.offset + prev.size === offset;
    const mergeNext = next !== undefined && offset + alignedSize === next.offset;
    if (mergePrev && mergeNext) {
      prev.size += alignedSize + next.size;
      this.segments.splice(ins, 1);
    } else if (mergePrev) {
      prev.size += alignedSize;
    } else if (mergeNext) {
      next.offset = offset;
      next.size += alignedSize;
    } else {
      this.segments.splice(ins, 0, { offset, size: alignedSize });
    }
  }
}

export interface RuntimeBinding {
  readonly slot: number;
  readonly runtime: RuntimeId;
}

interface RuntimeArenaSlot {
  readonly binding: RuntimeBinding;
  readonly handle: RuntimeArenaHandle;
  readonly arena: BumpArena;
}

/**
 * Tier 2 Runtime implementation of the Tier 1 MemoryContract port.
 * Uses fixed-capacity slot tables and bounded BumpArena pools (zero Map/Set).
 */
export class RuntimeMemory implements MemoryContract {
  private readonly config: SystemConfig;
  private readonly hostPool: CoalescingFreeListPool;
  private readonly kernelPool: CoalescingFreeListPool;
  private readonly subsysPool: CoalescingFreeListPool;
  private readonly sharedPoolBudget: CoalescingFreeListPool;
  readonly #layout: ReturnType<typeof planTaskHeaps>;
  // The configured partitions are separate from the allocator's free budget.
  readonly #taskHeaps: Uint8Array[];
  readonly #currentVm: () => VmBinding | undefined;
  readonly #leases: (VmBinding | undefined)[];
  readonly #byTask: (VmBinding | undefined)[];
  readonly #runtimeArenas: (RuntimeArenaSlot | undefined)[];
  readonly #currentRuntime: () => RuntimeBinding | undefined;
  readonly #pageMapper?: PageMapper;
  readonly #shmPool: CoalescingFreeListPool;
  readonly #shmSlots: (ShmSlot | undefined)[];
  private readonly freeShmSlots: number[] = [];
  private nextShmGeneration = 1;
  private readonly hostAllocs: (HostAllocSlot | undefined)[];
  private readonly freeHostSlots: number[] = [];
  private readonly hostAllocIndex: MutableFlatMapStorage<number>;
  private jitRegionIssued = false;

  resolveCurrentTask?: () => TaskId | null;
  onOwnerChanged?: (handle: number, base: number, previous: TaskId, next: TaskId) => void;
  onMapPage?: (handle: number, base: number, owner: TaskId, size: number) => void;
  onUnmapPage?: (handle: number, base: number) => void;
  captureSharedMapping?: (handle: number) => (() => boolean) | undefined;
  onUnmapShared?: (handle: number) => void;

  constructor(
    config: SystemConfig,
    currentVm: () => VmBinding | undefined = () => undefined,
    currentRuntime: () => RuntimeBinding | undefined = () => undefined,
    pageMapper?: PageMapper,
  ) {
    this.#pageMapper = pageMapper;
    this.#currentRuntime = currentRuntime;
    this.#layout = planTaskHeaps(config);
    this.#taskHeaps = this.#layout.slots.map(slot => new Uint8Array(slot.sizeBytes));
    this.#currentVm = currentVm;
    this.#leases = new Array<VmBinding | undefined>(config.maxGuestVms);
    this.#byTask = new Array<VmBinding | undefined>(config.maxTasks + 1);
    this.config = config;
    this.hostPool = new CoalescingFreeListPool(config.hostHeapBytes);
    this.kernelPool = new CoalescingFreeListPool(config.kernelHeapSize);
    this.subsysPool = new CoalescingFreeListPool(config.subsysHeapSize);
    this.sharedPoolBudget = new CoalescingFreeListPool(this.#layout.remainingBytes);
    this.#shmPool = new CoalescingFreeListPool(config.shmPoolBytes);
    this.#runtimeArenas = new Array<RuntimeArenaSlot | undefined>(config.maxGuestVms);
    this.#shmSlots = new Array<ShmSlot | undefined>(config.maxShmBlocks).fill(undefined);
    for (let i = config.maxShmBlocks - 1; i >= 0; i -= 1) {
      this.freeShmSlots.push(i);
    }
    this.hostAllocs = new Array<HostAllocSlot | undefined>(config.maxHostAllocs).fill(undefined);
    for (let i = config.maxHostAllocs - 1; i >= 0; i -= 1) {
      this.freeHostSlots.push(i);
    }
    this.hostAllocIndex = new MutableFlatMapStorage<number>(config.maxHostAllocs);
  }

  hostAlloc(sizeBytes: number): Result<number, MemoryError> {
    const freeIdx = this.freeHostSlots.pop();
    if (freeIdx === undefined) return err("out_of_memory");
    const block = this.hostPool.alloc(sizeBytes, 8);
    if (block === null) {
      this.freeHostSlots.push(freeIdx);
      return err("out_of_memory");
    }
    this.hostAllocs[freeIdx] = { addr: block.offset, sizeBytes, alignedSize: block.alignedSize };
    this.hostAllocIndex.insert(block.offset, freeIdx);
    return ok(block.offset);
  }

  hostFree(addr: number): Result<void, MemoryError> {
    const idx = this.hostAllocIndex.find(addr);
    if (idx === undefined) return err("invalid_owner");
    const entry = this.hostAllocs[idx]!;
    this.hostPool.free(entry.addr, entry.alignedSize);
    this.hostAllocIndex.remove(addr);
    this.hostAllocs[idx] = undefined;
    this.freeHostSlots.push(idx);
    return ok(undefined);
  }

  private checkOwnerAuthority(ownerTask: TaskId): boolean {
    if (!this.validTaskId(ownerTask)) return false;
    const active = this.resolveCurrentTask?.() ?? null;
    return active === null || active === ownerTask;
  }

  kernelAlloc(sizeBytes: number): Result<number, MemoryError> {
    const b = this.kernelPool.alloc(sizeBytes, 8);
    return b ? ok(b.offset) : err("out_of_memory");
  }

  subsysAlloc(sizeBytes: number): Result<number, MemoryError> {
    const b = this.subsysPool.alloc(sizeBytes, 8);
    return b ? ok(b.offset) : err("out_of_memory");
  }

  poolAlloc(sizeBytes: number): Result<number, MemoryError> {
    const b = this.sharedPoolBudget.alloc(sizeBytes, 8);
    return b ? ok(b.offset) : err("out_of_memory");
  }

  acquireTaskHeap(): Result<PartitionSlice, MemoryError> {
    const vm = this.#currentVm();
    if (!vm || !this.validTaskId(vm.taskId) || this.#byTask[vm.taskId]) return err("invalid_owner");
    const layout = this.#layout.slots[vm.slot];
    if (!layout) return err("invalid_owner");
    if (this.#leases[vm.slot]) return err("out_of_memory");
    this.#taskHeaps[vm.slot]!.fill(0);
    this.#leases[vm.slot] = this.#byTask[vm.taskId] = vm;
    return ok({ ...layout, ownerTask: vm.taskId });
  }

  hasTaskHeap(): boolean {
    return this.#currentHeap() !== undefined;
  }

  // Resolve each byte operation in the current VM without exporting a persistent view.
  #currentHeap(): Uint8Array | undefined {
    const vm = this.#currentVm();
    return vm && this.#leases[vm.slot] === vm ? this.#taskHeaps[vm.slot] : undefined;
  }

  readTaskHeapByte(offset: number): number | undefined {
    return this.#currentHeap()?.[offset];
  }

  writeTaskHeapByte(offset: number, value: number): boolean {
    const heap = this.#currentHeap();
    if (!heap || !Number.isInteger(offset) || offset < 0 || offset >= heap.length) return false;
    heap[offset] = value;
    return true;
  }

  releaseTaskHeap(): Result<void, MemoryError> {
    const vm = this.#currentVm();
    if (!vm || this.#leases[vm.slot] !== vm) return err("invalid_owner");
    this.#returnHeap(vm);
    return ok(undefined);
  }

  #returnHeap(vm: VmBinding): void {
    if (this.#leases[vm.slot] !== vm) return;
    this.#leases[vm.slot] = this.#byTask[vm.taskId] = undefined;
  }

  reclaimTaskResources(taskId: TaskId, vm?: VmBinding): void {
    for (const slot of this.#shmSlots) {
      if (slot?.active && slot.ownerTask === taskId) this.freeShared(slot);
    }
    if (vm?.taskId === taskId) this.#returnHeap(vm);
  }

  #getShmSlot(handle: number): ShmSlot | undefined {
    const idx = shmSlotId(handle) - 1;
    if (idx < 0 || idx >= this.#shmSlots.length) return undefined;
    return this.#shmSlots[idx];
  }

  private bumpShmGeneration(): number {
    const g = this.nextShmGeneration;
    this.nextShmGeneration = g >= 0xffff ? 1 : g + 1;
    return g;
  }

  private validTaskId(id: TaskId): boolean {
    return Number.isInteger(id) && id > 0 && id <= this.config.maxTasks && id !== FB_TASK_ID_FLIGHT;
  }

  allocateShared(ownerTask: TaskId, sizeBytes: number): Result<ShmHandle, MemoryError> {
    if (!this.checkOwnerAuthority(ownerTask)) return err("invalid_owner");
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > this.config.shmPoolBytes) return err("out_of_bounds");
    const slotIdx = this.freeShmSlots.pop();
    if (slotIdx === undefined) {
      return err("out_of_memory");
    }
    const block = this.#shmPool.alloc(sizeBytes, 8);
    if (block === null) {
      this.freeShmSlots.push(slotIdx);
      return err("out_of_memory");
    }
    // TEST-MEM-35: clear the admitted extent before either lookup or mapping can see it.
    // Grant and cancellation retain the existing allocation and never pass here.
    this.#shmPool.bytes.fill(0, block.offset, block.offset + sizeBytes);
    const slotId = slotIdx + 1;
    const baseAddress = 0x2000_0000 + block.offset;
    const generation = this.bumpShmGeneration();
    const handle = packShmHandle(slotId, generation);
    this.#shmSlots[slotIdx] = {
      slotId,
      baseAddress,
      sizeBytes,
      alignedSize: block.alignedSize,
      ownerTask,
      generation,
      active: true,
    };
    this.onMapPage?.(slotId, baseAddress, ownerTask, sizeBytes);
    return ok({ handle, baseAddress, sizeBytes, ownerTask, generation });
  }

  readSharedOwner(handle: number): TaskId | null {
    const slot = this.#getShmSlot(handle);
    return slot && slot.active ? slot.ownerTask : null;
  }

  readSharedGeneration(handle: number): number | null {
    const slot = this.#getShmSlot(handle);
    return slot && slot.active ? slot.generation : null;
  }

  lendShared(ownerTask: TaskId, handle: number): SharedLoan {
    const slot = this.#getShmSlot(handle);
    assert.ok(slot?.active && slot.ownerTask === ownerTask);
    const slotId = slot.slotId;
    const restore = this.captureSharedMapping?.(slotId);
    const revoked = this.revokeShared(ownerTask, handle);
    assert.ok(revoked.ok);
    let returnedHandle: number | undefined;
    const recover: SharedLoan["recover"] = (senderAlive, receiver) => {
      // A freed and reallocated numeric handle is not the original allocation.
      if (!slot.active || slot.ownerTask !== (receiver ?? FB_TASK_ID_FLIGHT)) return false;
      if (!senderAlive) {
        this.freeShared(slot);
        return true;
      }
      if (receiver !== null) {
        const reclaimed = this.revokeShared(receiver, packShmHandle(slotId, slot.generation));
        assert.ok(reclaimed.ok);
      }
      const granted = this.grantSharedInternal(ownerTask, slotId, restore !== undefined);
      assert.ok(granted.ok);
      returnedHandle = granted.value.handle;
      return restore?.() ?? true;
    };
    return { isCurrent: () => slot.active, recover, get returnedHandle() { return returnedHandle; } };
  }

  private matchesGeneration(slot: ShmSlot, handle: number, expectedGeneration?: number): boolean {
    const packedGen = shmHandleGen(handle);
    if (packedGen !== 0 && packedGen !== (slot.generation & 0xffff)) return false;
    return expectedGeneration === undefined || slot.generation === expectedGeneration;
  }

  revokeShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<void, MemoryError> {
    const slot = this.#getShmSlot(handle);
    if (!this.checkOwnerAuthority(ownerTask) || !slot?.active || slot.ownerTask !== ownerTask ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return err("invalid_owner");
    }
    slot.mapping = undefined;
    slot.ownerTask = FB_TASK_ID_FLIGHT;
    slot.generation = this.bumpShmGeneration();
    this.onUnmapShared?.(slot.slotId);
    this.onOwnerChanged?.(slot.slotId, slot.baseAddress, ownerTask, FB_TASK_ID_FLIGHT);
    return ok(undefined);
  }

  grantShared(newOwnerTask: TaskId, handle: number): Result<ShmHandle, MemoryError> {
    return this.grantSharedInternal(newOwnerTask, handle, false);
  }

  private grantSharedInternal(newOwnerTask: TaskId, handle: number, skipAutoMap: boolean): Result<ShmHandle, MemoryError> {
    const slot = this.#getShmSlot(handle);
    if (!this.validTaskId(newOwnerTask) || !slot?.active || slot.ownerTask !== FB_TASK_ID_FLIGHT) {
      return err("invalid_owner");
    }
    slot.ownerTask = newOwnerTask;
    slot.generation = this.bumpShmGeneration();
    const nextHandle = packShmHandle(slot.slotId, slot.generation);
    this.onOwnerChanged?.(slot.slotId, slot.baseAddress, FB_TASK_ID_FLIGHT, newOwnerTask);
    if (!skipAutoMap) this.onMapPage?.(slot.slotId, slot.baseAddress, newOwnerTask, slot.sizeBytes);
    return ok({
      handle: nextHandle,
      baseAddress: slot.baseAddress,
      sizeBytes: slot.sizeBytes,
      ownerTask: slot.ownerTask,
      generation: slot.generation,
    });
  }

  claimShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<ShmHandle, MemoryError> {
    const slot = this.#getShmSlot(handle);
    if (!this.checkOwnerAuthority(ownerTask) || !slot?.active || slot.ownerTask !== ownerTask ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return err("invalid_owner");
    }
    return ok({
      handle: packShmHandle(slot.slotId, slot.generation),
      baseAddress: slot.baseAddress,
      sizeBytes: slot.sizeBytes,
      ownerTask: slot.ownerTask,
      generation: slot.generation,
    });
  }

  releaseShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<void, MemoryError> {
    const slot = this.#getShmSlot(handle);
    if (!this.checkOwnerAuthority(ownerTask) || !slot?.active || slot.ownerTask !== ownerTask ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return err("invalid_owner");
    }
    this.freeShared(slot);
    return ok(undefined);
  }

  private freeShared(slot: ShmSlot): void {
    const slotId = slot.slotId;
    assert.ok(slot.active && this.#shmSlots[slotId - 1] === slot);
    // TEST-MEM-40: close every old translation before notifying observers. The
    // slot and bytes stay reserved until synchronous invalidation has finished.
    slot.active = false;
    slot.mapping = undefined;
    slot.ownerTask = 0;
    this.onUnmapShared?.(slotId);
    this.onUnmapPage?.(slotId, slot.baseAddress);
    this.#shmPool.free(slot.baseAddress - 0x2000_0000, slot.alignedSize);
    this.#shmSlots[slotId - 1] = undefined;
    this.freeShmSlots.push(slotId - 1);
  }

  acquireRuntimeArena(runtime: RuntimeId): Result<RuntimeArenaHandle, MemoryError> {
    const binding = this.#currentRuntime();
    if (!binding || binding.runtime !== runtime || !Number.isInteger(binding.slot) ||
        binding.slot < 0 || binding.slot >= this.#runtimeArenas.length) return err("invalid_owner");
    const existing = this.#runtimeArenas[binding.slot];
    if (existing) return existing.binding === binding ? ok(existing.handle) : err("invalid_owner");
    const handle = Object.freeze({ slot: binding.slot });
    this.#runtimeArenas[binding.slot] = { binding, handle, arena: new BumpArena(this.config.runtimeArenaBytes) };
    return ok(handle);
  }

  #resolveArena(handle: RuntimeArenaHandle): BumpArena | undefined {
    const entry = this.#runtimeArenas[handle.slot];
    return entry?.handle === handle ? entry.arena : undefined;
  }

  /** Composition passes this loan to one vSoC. Never expose it through a guest import. */
  metadataLoan(handle: RuntimeArenaHandle) {
    const arena = this.#resolveArena(handle);
    assert.ok(arena, "Invalid runtime arena");
    return { arena, release: () => this.releaseRuntimeArena(handle) };
  }

  bumpAlloc(handle: RuntimeArenaHandle, sizeBytes: number): Result<number, MemoryError> {
    const arena = this.#resolveArena(handle);
    if (!arena) return err("invalid_owner");
    const offset = arena.alloc(sizeBytes, 8);
    return offset === null ? err("out_of_memory") : ok(handle.slot * runtimeArenaStride(this.config) + offset);
  }

  resetRuntimeArena(handle: RuntimeArenaHandle): void {
    this.#resolveArena(handle)?.reset();
  }

  releaseRuntimeArena(handle: RuntimeArenaHandle): void {
    const arena = this.#resolveArena(handle);
    if (!arena) return;
    arena.reset();
    this.#runtimeArenas[handle.slot] = undefined;
  }

  acquireJitCache(): Result<JitCacheRegionHandle, MemoryError> {
    if (this.jitRegionIssued) {
      return err("out_of_memory");
    }
    this.jitRegionIssued = true;
    return ok(1);
  }

  releaseJitCache(): void {
    this.jitRegionIssued = false;
  }

  /** A mapping is tied to one grant. Reissuing the same owner and numeric
   * slot cannot revive a previously cached translation (TEST-MEM-40). */
  sharedMapping(handle: number): object | null {
    const slot = this.#getShmSlot(handle);
    if (!slot?.active || slot.ownerTask === FB_TASK_ID_FLIGHT || !this.matchesGeneration(slot, handle)) return null;
    assert.ok(this.#pageMapper, "No SHM page mapper bound");
    if (!slot.mapping) {
      const offset = slot.baseAddress - 0x2000_0000;
      const bytes = this.#shmPool.bytes.subarray(offset, offset + slot.sizeBytes);
      const mapping: object = new this.#pageMapper(bytes, slot,
        () => slot.mapping === mapping ? slot.ownerTask : null);
      slot.mapping = mapping;
    }
    return slot.mapping;
  }
}
