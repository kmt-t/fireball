import { WASI } from "node:wasi";
import type { PrintkRawByteSink } from "../tier1_core/printk.ts";
import type { FuncType } from "../tier2_runtime/wasm/module.ts";
import { VALTYPE_I32, VALTYPE_I64 } from "../tier2_runtime/wasm/opcodes.ts";

const SIG_IOV: FuncType = { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] };
const SIG_I32_I32: FuncType = { params: [VALTYPE_I32], results: [VALTYPE_I32] };
const SIG_SEEK: FuncType = { params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] };
const SIG_I32X2_I32: FuncType = { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] };
const SIG_EXIT: FuncType = { params: [VALTYPE_I32], results: [] };
const SIG_YIELD: FuncType = { params: [], results: [VALTYPE_I32] };
const SIG_CLOCK_TIME: FuncType = { params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I32], results: [VALTYPE_I32] };
import type { HalResolver } from "../tier2_runtime/hal.ts";
import type { HostCallBridge, HostCallHandler, HostCallResult } from "../tier2_runtime/syscall.ts";
import type { LinearMemory, VmmioSpace } from "../tier2_runtime/vmmio.ts";

/**
 * Host evaluation WASI Preview 1 adapter backed by:
 * - Tier 2 HalResolver (stdout fd=1, stdin fd=0)
 * - Tier 1 printk.writeRaw (stderr fd=2)
 * - Node.js `node:wasi` (uvwasi equivalent) for args/environ/clocks/random/fd>=3
 * - Explicit NOTSUP (58) handlers for the 13 static non-goal syscalls
 */
const WASI_ERRNO_SUCCESS = 0;
const WASI_ERRNO_AGAIN = 6;
const WASI_ERRNO_BADF = 8;
const WASI_ERRNO_FAULT = 21;
const WASI_ERRNO_INVAL = 28;
const WASI_ERRNO_NOTSUP = 58;
const WASI_ERRNO_SPIPE = 70;
const WASI_CLOCKID_REALTIME = 0;
const WASI_CLOCKID_MONOTONIC = 1;
const WASI_FDFLAG_NONBLOCK = 4;
const WASI_FILETYPE_CHARACTER_DEVICE = 2;

const UNSUPPORTED_WASI_CALLS: readonly string[] = [
  "path_open", "path_create_directory", "path_unlink_file", "path_readlink",
  "path_rename", "path_filestat_get", "fd_readdir", "fd_allocate",
  "fd_datasync", "fd_sync", "sock_recv", "sock_send", "sock_shutdown",
];

type WasiPreview1Exports = Record<string, (...args: (number | bigint)[]) => number>;

export interface WasiAdapterOptions {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly stdinIsEof?: () => boolean;
  readonly onYield?: () => void;
  readonly procExit?: HostCallHandler;
}

const UTF8_ENCODER = new TextEncoder();

interface ListSizes {
  readonly count: number;
  readonly bufBytes: number;
}

function measureStringList(items: readonly string[]): ListSizes {
  let bufBytes = 0;
  for (let i = 0; i < items.length; i += 1) {
    bufBytes += UTF8_ENCODER.encode(items[i]!).byteLength + 1;
  }
  return { count: items.length, bufBytes };
}

class NodeWasiSession {
  private readonly args: readonly string[];
  private readonly env: Readonly<Record<string, string>>;
  readonly argSizes: ListSizes;
  readonly envSizes: ListSizes;
  private boundMemory: LinearMemory | null = null;
  private exports: WasiPreview1Exports | null = null;

  constructor(args: readonly string[] = [], env: Readonly<Record<string, string>> = {}) {
    this.args = args;
    this.env = env;
    this.argSizes = measureStringList(args);
    this.envSizes = measureStringList(Object.entries(env).map(([k, v]) => `${k}=${v}`));
  }

  getExports(memory: LinearMemory): WasiPreview1Exports {
    if (this.boundMemory !== memory || this.exports === null) {
      const wasi = new WASI({
        version: "preview1",
        args: [...this.args],
        env: { ...this.env },
      });
      wasi.initialize({ exports: { memory } });
      this.boundMemory = memory;
      this.exports = wasi.wasiImport as WasiPreview1Exports;
    }
    return this.exports;
  }
}

function runIovecs(
  memory: VmmioSpace,
  callerTaskId: number | undefined,
  iovsPtr: number,
  iovsLen: number,
  outCountPtr: number,
  onChunk: (slice: Uint8Array) => number | null,
): HostCallResult {
  const fault = { kind: "ok", value: WASI_ERRNO_FAULT } as const;
  const table = memory.readSlice(iovsPtr, iovsLen * 8);
  if (!table.ok || !memory.readSlice(outCountPtr, 4).ok) return fault;
  // Snapshot descriptors before fd_read can overwrite an aliased table.
  const descriptors = new DataView(table.value.slice().buffer);
  let size = 0;
  for (let off = 0; off < descriptors.byteLength; off += 8) {
    const length = descriptors.getUint32(off + 4, true);
    size += length;
    if (size > 0xffffffff || !memory.readSlice(descriptors.getUint32(off, true), length).ok) return fault;
  }
  let total = 0;
  for (let off = 0; off < descriptors.byteLength; off += 8) {
    const length = descriptors.getUint32(off + 4, true);
    const slice = memory.readSlice(descriptors.getUint32(off, true), length);
    if (!slice.ok) return fault;
    const n = onChunk(slice.value);
    if (n === null) return { kind: "ok", value: WASI_ERRNO_FAULT };
    total += n;
    if (n < length) break;
  }
  return { kind: "ok", value: memory.storeU32(outCountPtr, total, callerTaskId).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
}

function mapBufferErrno(error: string): number {
  return error === "retry" ? WASI_ERRNO_AGAIN : WASI_ERRNO_FAULT;
}

function isNonblockEmpty(
  result: HostCallResult,
  flags: number,
  memory: VmmioSpace,
  outPtr: number,
  callerTaskId: number | undefined,
  stdinIsEof: () => boolean,
): boolean {
  if (result.kind !== "ok" || result.value !== WASI_ERRNO_SUCCESS || (flags & WASI_FDFLAG_NONBLOCK) === 0) {
    return false;
  }
  const count = memory.loadU32(outPtr, callerTaskId);
  return count.ok && count.value === 0 && !stdinIsEof();
}

function checkRamSpan(memory: VmmioSpace, ptr: number, len: number): boolean {
  return memory.readSlice(ptr, len).ok;
}

function checkListBuffers(memory: VmmioSpace, listPtr: number, bufPtr: number, sizes: ListSizes): boolean {
  if (sizes.count > 0x3fff_ffff) return false;
  return checkRamSpan(memory, listPtr, sizes.count * 4) && checkRamSpan(memory, bufPtr, sizes.bufBytes);
}

function registerFdWriteCall(
  bridge: HostCallBridge,
  modName: string,
  hal: HalResolver,
  stderrSink: PrintkRawByteSink | undefined,
): void {
  bridge.register(modName, "fd_write", (args, memory, callerTaskId): HostCallResult => {
    const fd = Number(args[0] ?? 0) | 0;
    const iovsPtr = Number(args[1] ?? 0) >>> 0;
    const iovsLen = Number(args[2] ?? 0) >>> 0;
    const outPtr = Number(args[3] ?? 0) >>> 0;
    if (fd === 2) {
      if (!stderrSink) return { kind: "ok", value: WASI_ERRNO_BADF };
      return runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, (slice) => stderrSink.writeRaw(slice));
    }
    if (fd !== 1) return { kind: "ok", value: WASI_ERRNO_BADF };
    const mapped = hal.mapBuffer(0);
    if (!mapped.ok) return { kind: "ok", value: mapBufferErrno(mapped.error) };
    try {
      return runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, (slice) => {
        let written = 0;
        while (written < slice.byteLength) {
          const chunk = slice.subarray(written, written + mapped.value.len);
          const wrote = hal.streamWrite(1, mapped.value, chunk);
          if (!wrote.ok) return null;
          written += wrote.value;
          if (wrote.value < chunk.byteLength) break;
        }
        return written;
      });
    } finally {
      hal.unmapBuffer(mapped.value.handle);
    }
  });
}

function registerFdReadCall(
  bridge: HostCallBridge,
  modName: string,
  hal: HalResolver,
  stdinIsEof: () => boolean,
  getStdinFlags: () => number,
): void {
  bridge.register(modName, "fd_read", (args, memory, callerTaskId): HostCallResult => {
    if ((Number(args[0] ?? 0) | 0) !== 0) return { kind: "ok", value: WASI_ERRNO_BADF };
    const mapped = hal.mapBuffer(0);
    if (!mapped.ok) return { kind: "ok", value: mapBufferErrno(mapped.error) };
    try {
      const iovsPtr = Number(args[1] ?? 0) >>> 0;
      const iovsLen = Number(args[2] ?? 0) >>> 0;
      const outPtr = Number(args[3] ?? 0) >>> 0;
      const result = runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, (slice) => {
        let total = 0;
        while (total < slice.byteLength) {
          const chunk = slice.subarray(total, total + mapped.value.len);
          const read = hal.streamRead(2, mapped.value, chunk);
          if (!read.ok) return null;
          total += read.value;
          if (read.value < chunk.byteLength) break;
        }
        return total;
      });
      if (isNonblockEmpty(result, getStdinFlags(), memory, outPtr, callerTaskId, stdinIsEof)) {
        return { kind: "ok", value: WASI_ERRNO_AGAIN };
      }
      return result;
    } finally {
      hal.unmapBuffer(mapped.value.handle);
    }
  });
}

function registerFdMetaCalls(
  bridge: HostCallBridge,
  modName: string,
  wasi: NodeWasiSession,
  getStdinFlags: () => number,
  setStdinFlags: (flags: number) => void,
): void {
  bridge.register(modName, "fd_close", (args, memory): HostCallResult => {
    const fd = Number(args[0] ?? -1) | 0;
    if (fd >= 0 && fd <= 2) return { kind: "ok", value: WASI_ERRNO_SUCCESS };
    const fn = wasi.getExports(memory.wasmMemory)["fd_close"];
    return { kind: "ok", value: fn ? fn(fd) : WASI_ERRNO_BADF };
  });

  bridge.register(modName, "fd_seek", (args, memory): HostCallResult => {
    const fd = Number(args[0] ?? -1) | 0;
    if (fd >= 0 && fd <= 2) return { kind: "ok", value: WASI_ERRNO_SPIPE };
    const off = BigInt(args[1] ?? 0);
    const whence = Number(args[2] ?? 0) >>> 0;
    const outPtr = Number(args[3] ?? 0) >>> 0;
    if (!checkRamSpan(memory, outPtr, 8)) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const fn = wasi.getExports(memory.wasmMemory)["fd_seek"];
    return { kind: "ok", value: fn ? fn(fd, off, whence, outPtr) : WASI_ERRNO_BADF };
  });

  bridge.register(modName, "fd_fdstat_get", (args, memory): HostCallResult => {
    const fd = Number(args[0] ?? -1) | 0;
    const statPtr = Number(args[1] ?? 0) >>> 0;
    if (!checkRamSpan(memory, statPtr, 24)) return { kind: "ok", value: WASI_ERRNO_FAULT };
    if (fd >= 0 && fd <= 2) {
      const stat = new Uint8Array(24);
      const dv = new DataView(stat.buffer);
      dv.setUint8(0, WASI_FILETYPE_CHARACTER_DEVICE);
      dv.setUint16(2, fd === 0 ? getStdinFlags() : 0, true);
      dv.setBigUint64(8, fd === 0 ? 0x2n : 0x40n, true);
      dv.setBigUint64(16, 0n, true);
      return { kind: "ok", value: memory.writeSlice(statPtr, stat).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
    }
    const fn = wasi.getExports(memory.wasmMemory)["fd_fdstat_get"];
    return { kind: "ok", value: fn ? fn(fd, statPtr) : WASI_ERRNO_BADF };
  });

  bridge.register(modName, "fd_fdstat_set_flags", (args): HostCallResult => {
    const fd = Number(args[0] ?? 0) | 0;
    if (fd < 0 || fd > 2) return { kind: "ok", value: WASI_ERRNO_BADF };
    if (fd === 0) setStdinFlags(Number(args[1] ?? 0) & 0xffff);
    return { kind: "ok", value: WASI_ERRNO_SUCCESS };
  });
}

function registerIoCalls(
  bridge: HostCallBridge,
  modName: string,
  hal: HalResolver,
  wasi: NodeWasiSession,
  stderrSink: PrintkRawByteSink | undefined,
  stdinIsEof: () => boolean,
): void {
  let stdinFlags = 0;
  const getStdinFlags = () => stdinFlags;
  const setStdinFlags = (flags: number) => { stdinFlags = flags; };
  registerFdWriteCall(bridge, modName, hal, stderrSink);
  registerFdReadCall(bridge, modName, hal, stdinIsEof, getStdinFlags);
  registerFdMetaCalls(bridge, modName, wasi, getStdinFlags, setStdinFlags);
}

function registerEnvAndClockCalls(
  bridge: HostCallBridge,
  modName: string,
  hal: HalResolver,
  wasi: NodeWasiSession,
  onYield?: () => void,
): void {
  bridge.register(modName, "sched_yield", (): HostCallResult => {
    onYield?.();
    return { kind: "yield", value: WASI_ERRNO_SUCCESS };
  });

  bridge.register(modName, "clock_time_get", (args, memory, callerTaskId): HostCallResult => {
    const clockId = Number(args[0] ?? -1) >>> 0;
    const handle = clockId === WASI_CLOCKID_REALTIME ? 4 : clockId === WASI_CLOCKID_MONOTONIC ? 3 : 0;
    if (handle === 0) return { kind: "ok", value: WASI_ERRNO_INVAL };
    const timePtr = Number(args[2] ?? 0) >>> 0;
    if ((timePtr & 0x8000_0000) !== 0) {
      const now = hal.clockGetNow(handle);
      if (!now.ok) return { kind: "ok", value: WASI_ERRNO_FAULT };
      return { kind: "ok", value: memory.storeU64(timePtr, now.value, callerTaskId).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
    }
    if (!checkRamSpan(memory, timePtr, 8)) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const fn = wasi.getExports(memory.wasmMemory)["clock_time_get"];
    return { kind: "ok", value: fn ? fn(clockId, BigInt(args[1] ?? 0), timePtr) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "clock_res_get", (args, memory): HostCallResult => {
    const clockId = Number(args[0] ?? -1) >>> 0;
    if (clockId !== WASI_CLOCKID_REALTIME && clockId !== WASI_CLOCKID_MONOTONIC) {
      return { kind: "ok", value: WASI_ERRNO_INVAL };
    }
    const resPtr = Number(args[1] ?? 0) >>> 0;
    if (!checkRamSpan(memory, resPtr, 8)) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const fn = wasi.getExports(memory.wasmMemory)["clock_res_get"];
    return { kind: "ok", value: fn ? fn(clockId, resPtr) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "random_get", (args, memory): HostCallResult => {
    const ptr = Number(args[0] ?? 0) >>> 0;
    const len = Number(args[1] ?? 0) >>> 0;
    if (!checkRamSpan(memory, ptr, len)) return { kind: "ok", value: WASI_ERRNO_FAULT };
    const fn = wasi.getExports(memory.wasmMemory)["random_get"];
    return { kind: "ok", value: fn ? fn(ptr, len) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "environ_sizes_get", (args, memory): HostCallResult => {
    const countPtr = Number(args[0] ?? 0) >>> 0;
    const sizePtr = Number(args[1] ?? 0) >>> 0;
    if (!checkRamSpan(memory, countPtr, 4) || !checkRamSpan(memory, sizePtr, 4)) {
      return { kind: "ok", value: WASI_ERRNO_FAULT };
    }
    const fn = wasi.getExports(memory.wasmMemory)["environ_sizes_get"];
    return { kind: "ok", value: fn ? fn(countPtr, sizePtr) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "environ_get", (args, memory): HostCallResult => {
    const envPtr = Number(args[0] ?? 0) >>> 0;
    const bufPtr = Number(args[1] ?? 0) >>> 0;
    if (!checkListBuffers(memory, envPtr, bufPtr, wasi.envSizes)) {
      return { kind: "ok", value: WASI_ERRNO_FAULT };
    }
    const fn = wasi.getExports(memory.wasmMemory)["environ_get"];
    return { kind: "ok", value: fn ? fn(envPtr, bufPtr) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "args_sizes_get", (args, memory): HostCallResult => {
    const countPtr = Number(args[0] ?? 0) >>> 0;
    const sizePtr = Number(args[1] ?? 0) >>> 0;
    if (!checkRamSpan(memory, countPtr, 4) || !checkRamSpan(memory, sizePtr, 4)) {
      return { kind: "ok", value: WASI_ERRNO_FAULT };
    }
    const fn = wasi.getExports(memory.wasmMemory)["args_sizes_get"];
    return { kind: "ok", value: fn ? fn(countPtr, sizePtr) : WASI_ERRNO_NOTSUP };
  });

  bridge.register(modName, "args_get", (args, memory): HostCallResult => {
    const argvPtr = Number(args[0] ?? 0) >>> 0;
    const bufPtr = Number(args[1] ?? 0) >>> 0;
    if (!checkListBuffers(memory, argvPtr, bufPtr, wasi.argSizes)) {
      return { kind: "ok", value: WASI_ERRNO_FAULT };
    }
    const fn = wasi.getExports(memory.wasmMemory)["args_get"];
    return { kind: "ok", value: fn ? fn(argvPtr, bufPtr) : WASI_ERRNO_NOTSUP };
  });
}

export function registerWasiPreview1(
  bridge: HostCallBridge,
  hal: HalResolver,
  stderrSink?: PrintkRawByteSink,
  stdinIsEofOrOpts: (() => boolean) | WasiAdapterOptions = () => true,
): void {
  const opts: WasiAdapterOptions =
    typeof stdinIsEofOrOpts === "function" ? { stdinIsEof: stdinIsEofOrOpts } : stdinIsEofOrOpts;
  const modName = "wasi_snapshot_preview1";
  const wasi = new NodeWasiSession(opts.args ?? [], opts.env ?? {});
  registerIoCalls(bridge, modName, hal, wasi, stderrSink, opts.stdinIsEof ?? (() => true));
  // Both the Preview 1 import and fireball_call(0x84) terminate through the guest supervisor.
  bridge.register(modName, "proc_exit", opts.procExit ?? (() => ({
    kind: "trap", message: "proc_exit without a guest supervisor",
  })));
  registerEnvAndClockCalls(bridge, modName, hal, wasi, opts.onYield);
  for (const name of UNSUPPORTED_WASI_CALLS) {
    bridge.register(modName, name, (): HostCallResult => ({ kind: "ok", value: WASI_ERRNO_NOTSUP }));
  }
  const sigs: readonly (readonly [string, FuncType])[] = [
    ["fd_write", SIG_IOV],
    ["fd_read", SIG_IOV],
    ["fd_close", SIG_I32_I32],
    ["fd_seek", SIG_SEEK],
    ["fd_fdstat_get", SIG_I32X2_I32],
    ["fd_fdstat_set_flags", SIG_I32X2_I32],
    ["proc_exit", SIG_EXIT],
    ["sched_yield", SIG_YIELD],
    ["clock_time_get", SIG_CLOCK_TIME],
    ["clock_res_get", SIG_I32X2_I32],
    ["random_get", SIG_I32X2_I32],
    ["environ_sizes_get", SIG_I32X2_I32],
    ["environ_get", SIG_I32X2_I32],
    ["args_sizes_get", SIG_I32X2_I32],
    ["args_get", SIG_I32X2_I32],
    ["path_open", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I64, VALTYPE_I64, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["path_create_directory", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["path_unlink_file", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["path_readlink", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["path_rename", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["path_filestat_get", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["fd_readdir", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I64, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["fd_allocate", { params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I64], results: [VALTYPE_I32] }],
    ["fd_datasync", SIG_I32_I32],
    ["fd_sync", SIG_I32_I32],
    ["sock_recv", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["sock_send", { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    ["sock_shutdown", SIG_I32X2_I32],
  ];
  for (const [name, sig] of sigs) bridge.setSignature(modName, name, sig);
}
