import type { RecoveryStrategy, Result } from "../tier1_core/types.ts";

/**
 * Tier 2 HAL Resolver port aligned with docs/components/tier3_platform/wit/fireball_hal_contract.wit.
 */
export type BufferDirection = "tx" | "rx";
export type HalBufferPhase = "preparing" | "empty" | "readable" | "busy";

export interface HalBufferSlice {
  readonly handle: number;
  readonly offset: number;
  readonly len: number;
}

export interface HalResolver {
  getInterface(uri: string): Result<number, RecoveryStrategy>;
  mapBuffer(slotIndex: number, direction: BufferDirection): Result<HalBufferSlice, RecoveryStrategy>;
  unmapBuffer(handle: number): Result<void, RecoveryStrategy>;
  streamRead(handle: number, buffer: HalBufferSlice, target: Uint8Array): Result<number, RecoveryStrategy>;
  streamWrite(handle: number, buffer: HalBufferSlice, source: Uint8Array): Result<number, RecoveryStrategy>;
  streamFlush(handle: number): Result<void, RecoveryStrategy>;
  streamClose(handle: number): Result<void, RecoveryStrategy>;
  clockGetNow(handle: number): Result<bigint, RecoveryStrategy>;
  clockGetResolution(handle: number): Result<bigint, RecoveryStrategy>;
  clockSubscribe(nanos: bigint): Result<number, RecoveryStrategy>;
  pollCheck(handle: number): Result<boolean, RecoveryStrategy>;
  pollWait(handle: number, maxWaitNs?: bigint): Result<boolean, RecoveryStrategy>;
  pollDrop(handle: number): Result<void, RecoveryStrategy>;
}
