import type { Result, RuntimeId, TaskId } from "../tier1_core/types.ts";

/**
 * Tier 1 Interface memory ownership & lending contract
 * (aligned with docs/components/tier1_interface/wit/system_memory_contract.wit).
 */
export type MemoryError = "out_of_memory" | "invalid_owner" | "out_of_bounds";

export interface PartitionSlice {
  readonly baseAddress: number;
  readonly sizeBytes: number;
  readonly ownerTask: TaskId;
}

export interface ShmHandle {
  readonly handle: number;
  readonly baseAddress: number;
  readonly sizeBytes: number;
  readonly ownerTask: TaskId;
  readonly generation: number;
}

/** The slot number is diagnostic. Only the issued reference authorizes access. */
export interface RuntimeArenaHandle { readonly slot: number }
export type JitCacheRegionHandle = number;

export interface MemoryContract {
  hostAlloc(sizeBytes: number): Result<number, MemoryError>;
  hostFree(addr: number): Result<void, MemoryError>;

  acquireTaskHeap(): Result<PartitionSlice, MemoryError>;
  releaseTaskHeap(): Result<void, MemoryError>;

  allocateShared(ownerTask: TaskId, sizeBytes: number): Result<ShmHandle, MemoryError>;
  /** Begin an exclusive handoff and retain the recovery action for this allocation. */
  lendShared(ownerTask: TaskId, handle: number): SharedLoan;
  revokeShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<void, MemoryError>;
  grantShared(newOwnerTask: TaskId, handle: number): Result<ShmHandle, MemoryError>;
  claimShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<ShmHandle, MemoryError>;
  releaseShared(ownerTask: TaskId, handle: number, expectedGeneration?: number): Result<void, MemoryError>;
  readSharedOwner(handle: number): TaskId | null;
  readSharedGeneration(handle: number): number | null;

  acquireRuntimeArena(runtime: RuntimeId): Result<RuntimeArenaHandle, MemoryError>;
  bumpAlloc(arena: RuntimeArenaHandle, sizeBytes: number): Result<number, MemoryError>;
  resetRuntimeArena(arena: RuntimeArenaHandle): void;
  releaseRuntimeArena(arena: RuntimeArenaHandle): void;

  acquireJitCache(): Result<JitCacheRegionHandle, MemoryError>;
  releaseJitCache?(): void;
}

export interface SharedLoan {
  readonly returnedHandle?: number;
  isCurrent(): boolean;
  recover(senderAlive: boolean, receiver: TaskId | null): boolean;
}
