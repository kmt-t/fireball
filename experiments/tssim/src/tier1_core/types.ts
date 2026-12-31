import assert from "node:assert/strict";

/**
 * Tier 1 Core shared primitives aligned with docs/components/tier1_core/wit/coos_system_contract.wit
 * and docs/components/tier3_platform/wit/fireball_hal_contract.wit.
 */

export type FloatMode = "strict" | "fast" | "disabled";

export function isFloatMode(value: unknown): value is FloatMode {
  return value === "strict" || value === "fast" || value === "disabled";
}

export type TaskId = number;
export type ChannelId = number;
export type RuntimeId = number;

export const FB_TASK_ID_INVALID = 0;
export const FB_TASK_ID_FLIGHT = 0xff;
export const FUNCTION_INDEX_NONE = 0xffff;

// The module header stores the count itself in u16.
export const TYPE_COUNT_MAX = 0xffff;
export function typeLimitFits(limit: number): boolean {
  return Number.isInteger(limit) && limit >= 1 && limit <= TYPE_COUNT_MAX;
}

export const GLOBAL_COUNT_MAX = 0xffff;
export function globalLimitFits(limit: number): boolean {
  return Number.isInteger(limit) && limit >= 0 && limit <= GLOBAL_COUNT_MAX;
}

// TEST-CFG-18, TEST-LOAD-65: two words per value, 14 bits per frame offset.
export function localLimitsFit(maxLocals: number, maxFunctionArguments: number): boolean {
  return Number.isInteger(maxLocals) && maxLocals >= 0 &&
    Number.isInteger(maxFunctionArguments) && maxFunctionArguments >= 0 &&
    2 * (maxLocals + maxFunctionArguments) <= 2 ** 14;
}

export function assertTaskCapacity(limit: number): void {
  assert.ok(Number.isInteger(limit) && limit > FB_TASK_ID_INVALID && limit < FB_TASK_ID_FLIGHT,
    "FB_CONF_MAX_TASKS must be 1..254");
}

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export type RecoveryStrategy = "ignore" | "retry" | "restart" | "panic";

export type SchedulerError =
  | "task_capacity_exceeded"
  | "duplicate_task"
  | "task_not_found";

export type WaitDirection = "none" | "send" | "recv";

export type ChannelAction = "block" | "direct_switch" | "yield_to_scheduler";

export interface InterruptEvent {
  readonly vectorId: number;
  readonly sourceId: number;
  readonly causeCode: number;
  readonly payload0: number;
  readonly payload1: number;
}

export type SecurityRole =
  | "runtime"
  | "core_service"
  | "hal_uart"
  | "hal_stdout"
  | "hal_gpio"
  | "hal_timer"
  | "hal_i2c"
  | "hal_spi"
  | "debugger";

export type TaskState =
  | "ready"
  | "running"
  | "blocked_send"
  | "blocked_recv"
  | "blocked_irq"
  | "blocked_timer"
  | "blocked_event"
  | "terminated";
export type CoosSystemState = "operational" | "shutdown";

/** One receiver can serve a fixed group of HAL endpoints. */
export type ServiceBinding = string | readonly string[];

export function serves(binding: ServiceBinding, uri: string): boolean {
  return typeof binding === "string" ? binding === uri : binding.includes(uri);
}

export interface CurrentTaskInfo {
  readonly serviceUri?: ServiceBinding;
  readonly id: TaskId;
  readonly role: SecurityRole;
}

export function assertPowerOfTwoU32(n: number, name: string): void {
  // TEST-OBS-13: bitwise operators discard fractions and bits above u32.
  assert.ok(Number.isInteger(n) && n > 0 && n <= 0xffff_ffff && (n & (n - 1)) === 0,
    `${name} must be a power of 2 representable as u32`);
}

export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function jitSlotCount(banks: number, entries: number): number {
  assert.equal(banks, 3, "JIT requires Active, Warm and Oldest");
  const slots = banks * entries;
  assert.ok(Number.isSafeInteger(slots) && Number.isInteger(entries) && entries > 0, "Invalid JIT bank entries");
  return slots;
}

/** Maximum inclusive value. No implicit truncation into a typed array. */
export function jitWidth(max: number): 1 | 2 {
  assert.ok(Number.isInteger(max) && max >= 0 && max <= 0xffff, "JIT field exceeds u16");
  return max <= 0xff ? 1 : 2;
}

export function jitCacheLayout(slots: number, limit: number) {
  const indexBytes = jitWidth(slots - 1);
  const keyBytes = jitWidth(2 * slots - 1);
  const countBytes = jitWidth(limit);
  return { indexBytes, keyBytes, countBytes, altExit: 2 ** (8 * keyBytes - 1),
    inboundBankBytes: countBytes + limit * keyBytes };
}
