import type { SystemConfig } from "../tier1_core/config.ts";
import { BumpArena } from "../tier1_core/containers.ts";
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

/**
 * Tier 2 Runtime implementation of the Tier 1 MemoryContract port.
 * Uses bounded BumpArena pools and explicit single-owner SHM state transitions.
 */
export class RuntimeMemory implements MemoryContract {
  private readonly config: SystemConfig;
  private readonly hostPool: BumpArena;
  private readonly taskHeaps = new Map<TaskId, PartitionSlice>();
  private readonly runtimeArenas = new Map<RuntimeArenaHandle, { runtime: RuntimeId; arena: BumpArena }>();
  private readonly shmPool: BumpArena;
  private readonly shmSlots = new Map<number, ShmSlot>();
  private readonly hostAllocs = new Map<number, number>();
  private nextShmHandle = 1;
  private nextArenaHandle = 1;
  private nextTaskHeapBase = 0x1000_0000;
  private jitRegionIssued = false;

  constructor(config: SystemConfig) {
    this.config = config;
    this.hostPool = new BumpArena(config.hostHeapBytes);
    this.shmPool = new BumpArena(config.maxShmBlocks * 4096);
  }

  hostAlloc(sizeBytes: number): Result<number, MemoryError> {
    const addr = this.hostPool.alloc(sizeBytes, 8);
    if (addr === null) return err("out_of_memory");
    this.hostAllocs.set(addr, sizeBytes);
    return ok(addr);
  }

  hostFree(addr: number): Result<void, MemoryError> {
    if (!this.hostAllocs.delete(addr)) {
      return err("invalid_owner");
    }
    return ok(undefined);
  }

  acquireTaskHeap(ownerTask: TaskId): Result<PartitionSlice, MemoryError> {
    if (this.taskHeaps.has(ownerTask)) {
      return err("invalid_owner");
    }
    if (this.taskHeaps.size >= this.config.maxTaskHeaps) {
      return err("out_of_memory");
    }
    const slice: PartitionSlice = {
      baseAddress: this.nextTaskHeapBase,
      sizeBytes: this.config.taskHeapBytes,
      ownerTask,
    };
    this.nextTaskHeapBase += this.config.taskHeapBytes;
    this.taskHeaps.set(ownerTask, slice);
    return ok(slice);
  }

  releaseTaskHeap(ownerTask: TaskId): Result<void, MemoryError> {
    if (!this.taskHeaps.delete(ownerTask)) {
      return err("invalid_owner");
    }
    return ok(undefined);
  }

  allocateShared(ownerTask: TaskId, sizeBytes: number): Result<ShmHandle, MemoryError> {
    if (this.shmSlots.size >= this.config.maxShmBlocks) {
      return err("out_of_memory");
    }
    const offset = this.shmPool.alloc(sizeBytes, 8);
    if (offset === null) return err("out_of_memory");
    const handle = this.nextShmHandle;
    this.nextShmHandle += 1;
    const baseAddress = 0x2000_0000 + offset;
    this.shmSlots.set(handle, {
      handle,
      baseAddress,
      sizeBytes,
      ownerTask,
      active: true,
    });
    return ok({ handle, baseAddress, sizeBytes, ownerTask });
  }

  readSharedOwner(handle: number): TaskId | null {
    const slot = this.shmSlots.get(handle);
    return slot && slot.active ? slot.ownerTask : null;
  }

  revokeShared(ownerTask: TaskId, handle: number): Result<void, MemoryError> {
    const slot = this.shmSlots.get(handle);
    if (!slot || !slot.active || slot.ownerTask !== ownerTask) {
      return err("invalid_owner");
    }
    slot.ownerTask = 0;
    return ok(undefined);
  }

  grantShared(newOwnerTask: TaskId, handle: number): Result<ShmHandle, MemoryError> {
    const slot = this.shmSlots.get(handle);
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
    const slot = this.shmSlots.get(handle);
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
    const slot = this.shmSlots.get(handle);
    if (!slot || !slot.active || slot.ownerTask !== ownerTask) {
      return err("invalid_owner");
    }
    slot.active = false;
    slot.ownerTask = 0;
    this.shmSlots.delete(handle);
    return ok(undefined);
  }

  acquireRuntimeArena(runtime: RuntimeId): Result<RuntimeArenaHandle, MemoryError> {
    if (this.runtimeArenas.size >= this.config.maxRuntimeArenas) {
      return err("out_of_memory");
    }
    const handle = this.nextArenaHandle;
    this.nextArenaHandle += 1;
    this.runtimeArenas.set(handle, {
      runtime,
      arena: new BumpArena(this.config.runtimeArenaBytes),
    });
    return ok(handle);
  }

  bumpAlloc(arena: RuntimeArenaHandle, sizeBytes: number): Result<number, MemoryError> {
    const entry = this.runtimeArenas.get(arena);
    if (!entry) return err("invalid_owner");
    const addr = entry.arena.alloc(sizeBytes, 8);
    return addr === null ? err("out_of_memory") : ok(addr);
  }

  resetRuntimeArena(arena: RuntimeArenaHandle): void {
    this.runtimeArenas.get(arena)?.arena.reset();
  }

  releaseRuntimeArena(arena: RuntimeArenaHandle): void {
    this.runtimeArenas.delete(arena);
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
    const slot = this.shmSlots.get(handle);
    if (!slot || !slot.active) return null;
    const offset = slot.baseAddress - 0x2000_0000;
    return this.shmPool.bytes.subarray(offset, offset + slot.sizeBytes);
  }
}
