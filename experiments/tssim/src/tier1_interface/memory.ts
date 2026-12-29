import type { LoanId } from "../tier1_core/loan_ids.ts";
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

/** TEST-MEM-34: only the issued object can act as an owning view. Its
 * numeric fields may be copied into a WIT record or IPC without ownership. */
export interface ShmHandle {
  readonly handle: number;
  readonly baseAddress: number;
  readonly sizeBytes: number;
  readonly ownerTask: TaskId;
  readonly loanId: LoanId;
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
  claimShared(ownerTask: TaskId, handle: number, expectedLoanId?: LoanId): Result<ShmHandle, MemoryError>;
  releaseShared(ownerTask: TaskId, view: ShmHandle): Result<void, MemoryError>;
  lendShared(ownerTask: TaskId, view: ShmHandle): Result<SharedLoan, MemoryError>;

  /** Router only. A checked wire selector names a current grant, including
   * one that the receiver forwards without taking an owning wrapper. */
  sendSharedIpc(ownerTask: TaskId, handle: number): SharedLoan;
  replySharedIpc(ownerTask: TaskId, handle: number, sender: TaskId): number;
  readSharedOwner(handle: number): TaskId | null;
  readSharedLoanId(handle: number): LoanId | null;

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
  grant(receiver: TaskId): Result<number, MemoryError>;
  recover(senderAlive: boolean, receiver: TaskId | null): boolean;
}
