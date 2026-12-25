import crypto from "node:crypto";
import type { HalResolver } from "../tier2_runtime/hal.ts";
import type { HostCallBridge, HostCallResult } from "../tier2_runtime/syscall.ts";
import type { VmmioSpace } from "../tier2_runtime/vmmio.ts";

/**
 * Minimal WASI Preview 1 adapter backed purely by the Tier 2 HalResolver port.
 * Supports: fd_write, fd_read, fd_seek, proc_exit, clock_time_get, random_get.
 */
const WASI_ERRNO_SUCCESS = 0;
const WASI_ERRNO_BADF = 8;
const WASI_ERRNO_FAULT = 21;
const WASI_ERRNO_NOSYS = 52;

function runIovecs(
  memory: VmmioSpace,
  callerTaskId: number | undefined,
  iovsPtr: number,
  iovsLen: number,
  outCountPtr: number,
  onChunk: (slice: Uint8Array) => number | null,
): HostCallResult {
  let total = 0;
  for (let i = 0; i < iovsLen; i += 1) {
    const ptrRes = memory.loadU32(iovsPtr + i * 8, callerTaskId);
    const lenRes = memory.loadU32(iovsPtr + i * 8 + 4, callerTaskId);
    if (!ptrRes.ok || !lenRes.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const sliceRes = memory.readSlice(ptrRes.value, lenRes.value);
    if (!sliceRes.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const n = onChunk(sliceRes.value);
    if (n === null) return { kind: "ok", value: WASI_ERRNO_FAULT };
    total += n;
  }
  return { kind: "ok", value: memory.storeU32(outCountPtr, total, callerTaskId).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
}

export function registerWasiPreview1(bridge: HostCallBridge, hal: HalResolver): void {
  const modName = "wasi_snapshot_preview1";

  bridge.register(modName, "fd_write", (args, memory, callerTaskId): HostCallResult => {
    const fd = Number(args[0] ?? 0) | 0;
    if (fd !== 1 && fd !== 2) return { kind: "ok", value: WASI_ERRNO_BADF };
    const mapped = hal.mapBuffer(0);
    if (!mapped.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    try {
      return runIovecs(
        memory,
        callerTaskId,
        Number(args[1] ?? 0) >>> 0,
        Number(args[2] ?? 0) >>> 0,
        Number(args[3] ?? 0) >>> 0,
        (slice) => {
          const wrote = hal.streamWrite(1, mapped.value, slice);
          return wrote.ok ? wrote.value : null;
        },
      );
    } finally {
      hal.unmapBuffer(mapped.value.handle);
    }
  });

  bridge.register(modName, "fd_read", (args, memory, callerTaskId): HostCallResult => {
    if ((Number(args[0] ?? 0) | 0) !== 0) return { kind: "ok", value: WASI_ERRNO_BADF };
    const mapped = hal.mapBuffer(1);
    if (!mapped.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    try {
      return runIovecs(
        memory,
        callerTaskId,
        Number(args[1] ?? 0) >>> 0,
        Number(args[2] ?? 0) >>> 0,
        Number(args[3] ?? 0) >>> 0,
        (slice) => {
          const read = hal.streamRead(2, mapped.value, slice);
          return read.ok ? read.value : null;
        },
      );
    } finally {
      hal.unmapBuffer(mapped.value.handle);
    }
  });

  bridge.register(modName, "fd_seek", (): HostCallResult => ({
    kind: "ok",
    value: WASI_ERRNO_NOSYS,
  }));

  bridge.register(modName, "proc_exit", (args): HostCallResult => ({
    kind: "exit",
    code: Number(args[0] ?? 0) | 0,
  }));

  bridge.register(modName, "clock_time_get", (args, memory, callerTaskId): HostCallResult => {
    const timePtr = Number(args[2] ?? 0) >>> 0;
    const now = hal.clockGetNow(3);
    if (!now.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const stored = memory.storeU64(timePtr, now.value, callerTaskId);
    return { kind: "ok", value: stored.ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
  });

  bridge.register(modName, "random_get", (args, memory: VmmioSpace): HostCallResult => {
    const ptr = Number(args[0] ?? 0) >>> 0;
    const len = Number(args[1] ?? 0) >>> 0;
    const slice = memory.readSlice(ptr, len);
    if (!slice.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
    crypto.randomFillSync(slice.value);
    return { kind: "ok", value: WASI_ERRNO_SUCCESS };
  });
}
