import type { RecoveryStrategy, Result } from "../tier1_core/types.ts";

/**
 * Tier 2 HAL Resolver port aligned with docs/components/tier3_platform/wit/fireball_hal_contract.wit.
 */
export type DeviceHandle = number;
export type PollableHandle = number;

export type BufferDirection = "tx" | "rx";
export type HalBufferPhase = "preparing" | "empty" | "readable" | "busy";

export interface HalBufferSlice {
  readonly handle: number;
  readonly offset: number;
  readonly len: number;
}

export interface HalResolver {
  getInterface(uri: string): Result<DeviceHandle, RecoveryStrategy>;
  mapBuffer(slotIndex: number, direction: BufferDirection): Result<HalBufferSlice, RecoveryStrategy>;
  unmapBuffer(handle: number): Result<void, RecoveryStrategy>;
  streamRead(handle: DeviceHandle, buffer: HalBufferSlice, target: Uint8Array): Result<number, RecoveryStrategy>;
  streamWrite(handle: DeviceHandle, buffer: HalBufferSlice, source: Uint8Array): Result<number, RecoveryStrategy>;
  streamFlush(handle: DeviceHandle): Result<void, RecoveryStrategy>;
  streamClose(handle: DeviceHandle): Result<void, RecoveryStrategy>;
  clockGetNow(handle: DeviceHandle): Result<bigint, RecoveryStrategy>;
  clockGetResolution(handle: DeviceHandle): Result<bigint, RecoveryStrategy>;
  clockSubscribe(nanos: bigint): Result<PollableHandle, RecoveryStrategy>;
  pollCheck(handle: PollableHandle): Result<boolean, RecoveryStrategy>;
  pollWait(handle: PollableHandle, maxWaitNs?: bigint): Result<boolean, RecoveryStrategy>;
  pollDrop(handle: PollableHandle): Result<void, RecoveryStrategy>;
}
