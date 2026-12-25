import assert from "node:assert/strict";
import type { SystemConfig } from "../tier1_core/config.ts";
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

interface ShmSlot {
  readonly slotId: number;
  readonly baseAddress: number;
  readonly sizeBytes: number;
  readonly alignedSize: number;
  ownerTask: TaskId; // FB_TASK_ID_FLIGHT (0xFF) means revoked/in-transit
  generation: number;
  active: boolean;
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

interface RuntimeArenaSlot {
  readonly runtime: RuntimeId;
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
  private readonly taskHeaps: (PartitionSlice | undefined)[];
  private readonly freeTaskHeapSlots: number[] = [];
  private taskHeapCount = 0;
  private readonly runtimeArenas: (RuntimeArenaSlot | undefined)[];
  private readonly freeArenaSlots: number[] = [];
  private readonly shmPool: CoalescingFreeListPool;
  private readonly shmSlots: (ShmSlot | undefined)[];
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

  constructor(config: SystemConfig) {
    this.config = config;
    this.hostPool = new CoalescingFreeListPool(config.hostHeapBytes);
    this.kernelPool = new CoalescingFreeListPool(config.kernelHeapSize);
    this.subsysPool = new CoalescingFreeListPool(config.subsysHeapSize);
    this.sharedPoolBudget = new CoalescingFreeListPool(config.memoryPoolSize);
    this.shmPool = new CoalescingFreeListPool(config.shmPoolBytes);
    this.taskHeaps = new Array<PartitionSlice | undefined>(config.maxTasks + 1).fill(undefined);
    for (let i = config.maxTaskHeaps - 1; i >= 0; i -= 1) {
      this.freeTaskHeapSlots.push(i);
    }
    this.runtimeArenas = new Array<RuntimeArenaSlot | undefined>(config.maxRuntimeArenas).fill(undefined);
    for (let i = config.maxRuntimeArenas - 1; i >= 0; i -= 1) {
      this.freeArenaSlots.push(i);
    }
    this.shmSlots = new Array<ShmSlot | undefined>(config.maxShmBlocks).fill(undefined);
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

  acquireTaskHeap(ownerTask: TaskId): Result<PartitionSlice, MemoryError> {
    if (!this.checkOwnerAuthority(ownerTask) || this.taskHeaps[ownerTask] !== undefined) {
      return err("invalid_owner");
    }
    const slot = this.freeTaskHeapSlots.pop();
    if (slot === undefined) {
      return err("out_of_memory");
    }
    const slotSize = this.config.taskHeapSizes[slot] ?? this.config.taskHeapBytes;
    const slice: PartitionSlice = {
      baseAddress: 0x1000_0000 + slot * Math.max(1, this.config.taskHeapBytes),
      sizeBytes: slotSize,
      ownerTask,
    };
    this.taskHeaps[ownerTask] = slice;
    this.taskHeapCount += 1;
    return ok(slice);
  }

  releaseTaskHeap(ownerTask: TaskId): Result<void, MemoryError> {
    const slice = this.validTaskId(ownerTask) ? this.taskHeaps[ownerTask] : undefined;
    if (!slice) return err("invalid_owner");
    if (this.config.taskHeapBytes > 0) {
      const slot = Math.floor((slice.baseAddress - 0x1000_0000) / this.config.taskHeapBytes);
      this.freeTaskHeapSlots.push(slot);
    } else {
      this.freeTaskHeapSlots.push(0);
    }
    this.taskHeaps[ownerTask] = undefined;
    this.taskHeapCount -= 1;
    return ok(undefined);
  }

  reclaimTaskResources(taskId: TaskId): void {
    for (const slot of this.shmSlots) {
      if (slot?.active && slot.ownerTask === taskId) this.freeShared(slot);
    }
    this.releaseTaskHeap(taskId);
  }

  private getShmSlot(handle: number): ShmSlot | undefined {
    const idx = shmSlotId(handle) - 1;
    if (idx < 0 || idx >= this.shmSlots.length) return undefined;
    return this.shmSlots[idx];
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
    const slotIdx = this.freeShmSlots.pop();
    if (slotIdx === undefined) {
      return err("out_of_memory");
    }
    const block = this.shmPool.alloc(sizeBytes, 8);
    if (block === null) {
      this.freeShmSlots.push(slotIdx);
      return err("out_of_memory");
    }
    const slotId = slotIdx + 1;
    const baseAddress = 0x2000_0000 + block.offset;
    const generation = this.bumpShmGeneration();
    const handle = packShmHandle(slotId, generation);
    this.shmSlots[slotIdx] = {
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
    const slot = this.getShmSlot(handle);
    return slot && slot.active ? slot.ownerTask : null;
  }

  readSharedGeneration(handle: number): number | null {
    const slot = this.getShmSlot(handle);
    return slot && slot.active ? slot.generation : null;
  }

  lendShared(ownerTask: TaskId, handle: number): SharedLoan {
    const slot = this.getShmSlot(handle);
    assert.ok(slot?.active && slot.ownerTask === ownerTask);
    const slotId = slot.slotId;
    const restore = this.captureSharedMapping?.(slotId);
    const revoked = this.revokeShared(ownerTask, handle);
    assert.ok(revoked.ok);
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
      return restore?.() ?? true;
    };
    return { isCurrent: () => slot.active, recover };
  }

  private matchesGeneration(slot: ShmSlot, handle: number, expectedGeneration?: number): boolean {
    const packedGen = shmHandleGen(handle);
    if (packedGen !== 0 && packedGen !== (slot.generation & 0xffff)) return false;
    return expectedGeneration === undefined || slot.generation === expectedGeneration;
  }

  revokeShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<void, MemoryError> {
    const slot = this.getShmSlot(handle);
    if (!this.checkOwnerAuthority(ownerTask) || !slot?.active || slot.ownerTask !== ownerTask ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return err("invalid_owner");
    }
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
    const slot = this.getShmSlot(handle);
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
    const slot = this.getShmSlot(handle);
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
    const slot = this.getShmSlot(handle);
    if (!this.checkOwnerAuthority(ownerTask) || !slot?.active || slot.ownerTask !== ownerTask ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return err("invalid_owner");
    }
    this.freeShared(slot);
    return ok(undefined);
  }

  private freeShared(slot: ShmSlot): void {
    const slotId = slot.slotId;
    this.onUnmapShared?.(slotId);
    this.onUnmapPage?.(slotId, slot.baseAddress);
    this.shmPool.free(slot.baseAddress - 0x2000_0000, slot.alignedSize);
    slot.active = false;
    slot.ownerTask = 0;
    this.shmSlots[slotId - 1] = undefined;
    this.freeShmSlots.push(slotId - 1);
  }

  acquireRuntimeArena(runtime: RuntimeId): Result<RuntimeArenaHandle, MemoryError> {
    const existing = this.runtimeArenas.findIndex(slot => slot?.runtime === runtime);
    if (existing >= 0) return ok(existing + 1);
    const slotIdx = this.freeArenaSlots.pop();
    if (slotIdx === undefined) {
      return err("out_of_memory");
    }
    const handle = slotIdx + 1;
    this.runtimeArenas[slotIdx] = {
      runtime,
      arena: new BumpArena(this.config.runtimeArenaBytes),
    };
    return ok(handle);
  }

  bumpAlloc(arena: RuntimeArenaHandle, sizeBytes: number): Result<number, MemoryError> {
    const entry = this.runtimeArenas[arena - 1];
    if (!entry) return err("invalid_owner");
    const addr = entry.arena.alloc(sizeBytes, 8);
    return addr === null ? err("out_of_memory") : ok(addr);
  }

  resetRuntimeArena(arena: RuntimeArenaHandle): void {
    this.runtimeArenas[arena - 1]?.arena.reset();
  }

  releaseRuntimeArena(arena: RuntimeArenaHandle): void {
    const idx = arena - 1;
    if (idx < 0 || idx >= this.runtimeArenas.length || this.runtimeArenas[idx] === undefined) return;
    this.runtimeArenas[idx] = undefined;
    this.freeArenaSlots.push(idx);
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

  /** Expose raw bytes backing a shared memory slice (used by vMMIO dynamic mmap). */
  getSharedBytes(handle: number, expectedGeneration?: number): Uint8Array | null {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active || slot.ownerTask === FB_TASK_ID_FLIGHT ||
        !this.matchesGeneration(slot, handle, expectedGeneration)) {
      return null;
    }
    const offset = slot.baseAddress - 0x2000_0000;
    return this.shmPool.bytes.subarray(offset, offset + slot.sizeBytes);
  }
}
