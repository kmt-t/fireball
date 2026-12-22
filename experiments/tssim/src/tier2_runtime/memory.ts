import type { SystemConfig } from "../tier1_core/config.ts";
import { BumpArena, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import { err, ok, type Result, type RuntimeId, type TaskId } from "../tier1_core/types.ts";
import type {
  JitCacheRegionHandle,
  MemoryContract,
  MemoryError,
  PartitionSlice,
  RuntimeArenaHandle,
  ShmHandle,
} from "../tier1_interface/memory.ts";

interface ShmSlot {
  readonly handle: number;
  readonly baseAddress: number;
  readonly sizeBytes: number;
  ownerTask: TaskId; // 0 means revoked/in-transit
  active: boolean;
}

interface HostAllocSlot {
  readonly addr: number;
  readonly sizeBytes: number;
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
  private readonly hostPool: BumpArena;
  private readonly taskHeaps: (PartitionSlice | undefined)[];
  private taskHeapCount = 0;
  private readonly runtimeArenas: (RuntimeArenaSlot | undefined)[];
  private readonly freeArenaSlots: number[] = [];
  private readonly shmPool: BumpArena;
  private readonly shmSlots: (ShmSlot | undefined)[];
  private readonly freeShmSlots: number[] = [];
  private readonly hostAllocs: (HostAllocSlot | undefined)[];
  private readonly freeHostSlots: number[] = [];
  private readonly hostAllocIndex: MutableFlatMapStorage<number>;
  private nextTaskHeapBase = 0x1000_0000;
  private jitRegionIssued = false;

  constructor(config: SystemConfig) {
    this.config = config;
    this.hostPool = new BumpArena(config.hostHeapBytes);
    this.shmPool = new BumpArena(config.shmPoolBytes);
    this.taskHeaps = new Array<PartitionSlice | undefined>(config.maxTasks + 1).fill(undefined);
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
    const addr = this.hostPool.alloc(sizeBytes, 8);
    if (addr === null) {
      this.freeHostSlots.push(freeIdx);
      return err("out_of_memory");
    }
    this.hostAllocs[freeIdx] = { addr, sizeBytes };
    this.hostAllocIndex.insert(addr, freeIdx);
    return ok(addr);
  }

  hostFree(addr: number): Result<void, MemoryError> {
    const idx = this.hostAllocIndex.find(addr);
    if (idx === undefined) return err("invalid_owner");
    this.hostAllocIndex.remove(addr);
    this.hostAllocs[idx] = undefined;
    this.freeHostSlots.push(idx);
    return ok(undefined);
  }

  acquireTaskHeap(ownerTask: TaskId): Result<PartitionSlice, MemoryError> {
    if (ownerTask <= 0 || ownerTask >= this.taskHeaps.length || this.taskHeaps[ownerTask] !== undefined) {
      return err("invalid_owner");
    }
    if (this.taskHeapCount >= this.config.maxTaskHeaps) {
      return err("out_of_memory");
    }
    const slice: PartitionSlice = {
      baseAddress: this.nextTaskHeapBase,
      sizeBytes: this.config.taskHeapBytes,
      ownerTask,
    };
    this.nextTaskHeapBase += this.config.taskHeapBytes;
    this.taskHeaps[ownerTask] = slice;
    this.taskHeapCount += 1;
    return ok(slice);
  }

  releaseTaskHeap(ownerTask: TaskId): Result<void, MemoryError> {
    if (ownerTask <= 0 || ownerTask >= this.taskHeaps.length || this.taskHeaps[ownerTask] === undefined) {
      return err("invalid_owner");
    }
    this.taskHeaps[ownerTask] = undefined;
    this.taskHeapCount -= 1;
    return ok(undefined);
  }

  private getShmSlot(handle: number): ShmSlot | undefined {
    const idx = handle - 1;
    if (idx < 0 || idx >= this.shmSlots.length) return undefined;
    return this.shmSlots[idx];
  }

  allocateShared(ownerTask: TaskId, sizeBytes: number): Result<ShmHandle, MemoryError> {
    const slotIdx = this.freeShmSlots.pop();
    if (slotIdx === undefined) {
      return err("out_of_memory");
    }
    const offset = this.shmPool.alloc(sizeBytes, 8);
    if (offset === null) {
      this.freeShmSlots.push(slotIdx);
      return err("out_of_memory");
    }
    const handle = slotIdx + 1;
    const baseAddress = 0x2000_0000 + offset;
    this.shmSlots[slotIdx] = {
      handle,
      baseAddress,
      sizeBytes,
      ownerTask,
      active: true,
    };
    return ok({ handle, baseAddress, sizeBytes, ownerTask });
  }

  readSharedOwner(handle: number): TaskId | null {
    const slot = this.getShmSlot(handle);
    return slot && slot.active ? slot.ownerTask : null;
  }

  revokeShared(ownerTask: TaskId, handle: number): Result<void, MemoryError> {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active || slot.ownerTask !== ownerTask) {
      return err("invalid_owner");
    }
    slot.ownerTask = 0;
    return ok(undefined);
  }

  grantShared(newOwnerTask: TaskId, handle: number): Result<ShmHandle, MemoryError> {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active || slot.ownerTask !== 0) {
      return err("invalid_owner");
    }
    slot.ownerTask = newOwnerTask;
    return ok({
      handle: slot.handle,
      baseAddress: slot.baseAddress,
      sizeBytes: slot.sizeBytes,
      ownerTask: slot.ownerTask,
    });
  }

  claimShared(ownerTask: TaskId, handle: number): Result<ShmHandle, MemoryError> {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active || slot.ownerTask !== ownerTask) {
      return err("invalid_owner");
    }
    return ok({
      handle: slot.handle,
      baseAddress: slot.baseAddress,
      sizeBytes: slot.sizeBytes,
      ownerTask: slot.ownerTask,
    });
  }

  releaseShared(ownerTask: TaskId, handle: number): Result<void, MemoryError> {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active || slot.ownerTask !== ownerTask) {
      return err("invalid_owner");
    }
    slot.active = false;
    slot.ownerTask = 0;
    this.shmSlots[handle - 1] = undefined;
    this.freeShmSlots.push(handle - 1);
    return ok(undefined);
  }

  acquireRuntimeArena(runtime: RuntimeId): Result<RuntimeArenaHandle, MemoryError> {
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

  /** Expose raw bytes backing a shared memory slice (used by vMMIO dynamic mmap). */
  getSharedBytes(handle: number): Uint8Array | null {
    const slot = this.getShmSlot(handle);
    if (!slot || !slot.active) return null;
    const offset = slot.baseAddress - 0x2000_0000;
    return this.shmPool.bytes.subarray(offset, offset + slot.sizeBytes);
  }
}
