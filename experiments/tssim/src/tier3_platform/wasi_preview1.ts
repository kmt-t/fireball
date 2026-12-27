import assert from "node:assert/strict";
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
import type { HalBufferSlice, HalResolver } from "../tier2_runtime/hal.ts";
import type { HostCallBridge, HostCallHandler, HostCallResult } from "../tier2_runtime/syscall.ts";
import type { LinearMemory, VmmioSpace } from "../tier2_runtime/vmmio.ts";

/**
 * Host evaluation WASI Preview 1 adapter backed by:
 * - Tier 2 HalResolver (stdout fd=1, stdin fd=0)
 * - Tier 1 printk.writeRaw (stderr fd=2)
 * - Node.js `node:wasi` (uvwasi equivalent) for args/environ/clocks/random
 * - Explicit NOTSUP (58) handlers for the 13 static non-goal syscalls
 */
const WASI_ERRNO_SUCCESS = 0;
const WASI_ERRNO_AGAIN = 6;
const WASI_ERRNO_BADF = 8;
const WASI_ERRNO_FAULT = 21;
const WASI_ERRNO_INVAL = 28;
const WASI_ERRNO_NOSPC = 51;
const WASI_ERRNO_NOTSUP = 58;
const WASI_ERRNO_SPIPE = 70;
const WASI_ERRNO_NOTCAPABLE = 76;
const WASI_CLOCKID_REALTIME = 0;
const WASI_CLOCKID_MONOTONIC = 1;
const WASI_FDFLAG_NONBLOCK = 4;
const WASI_RIGHT_FD_READ = 1n << 1n;
const WASI_RIGHT_FD_SEEK = 1n << 2n;
const WASI_RIGHT_FD_TELL = 1n << 5n;
const WASI_FILETYPE_REGULAR_FILE = 4;
const WASI_RIGHT_FD_WRITE = 1n << 6n;
const WASI_FILETYPE_CHARACTER_DEVICE = 2;

const UNSUPPORTED_WASI_CALLS: readonly string[] = [
  "path_open", "path_create_directory", "path_unlink_file", "path_readlink",
  "path_rename", "path_filestat_get", "fd_readdir", "fd_allocate",
  "fd_datasync", "fd_sync", "sock_recv", "sock_send", "sock_shutdown",
];

type WasiPreview1Exports = Record<string, (...args: (number | bigint)[]) => number>;

type StdioAccess = (fd: number, close: boolean) => boolean;
type RegisterFd = (name: string, handler: HostCallHandler) => void;

/** One mask per guest, shared by all its modules. No device owns these bits. */
export function createStdioAccess(): StdioAccess {
  let openMask = 0b111;
  return (fd, close) => {
    if (fd < 0 || fd > 2) return false;
    const bit = 1 << fd;
    if ((openMask & bit) === 0) return false;
    if (close) openMask &= ~bit;
    return true;
  };
}

export interface WasiAdapterOptions {
  readonly accessStdio?: StdioAccess;
  readonly files?: () => FileTable | undefined;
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
  op: { kind: "fd_write"; full?: boolean } | { kind: "fd_read"; isEof: () => boolean },
  onChunk: (slice: Uint8Array) => number | null,
): HostCallResult {
  const fault = { kind: "ok", value: WASI_ERRNO_FAULT } as const;
  if (iovsLen > Math.floor(0xffffffff / 8)) return fault;
  const table = memory.readSlice(iovsPtr, iovsLen * 8);
  if (!table.ok || !memory.readSlice(outCountPtr, 4).ok) return fault;
  // Both passes use the live table. Only the final count store may change it.
  const descriptors = new DataView(table.value.buffer, table.value.byteOffset, table.value.byteLength);
  const tableEnd = iovsPtr + descriptors.byteLength;
  let size = 0;
  for (let off = 0; off < descriptors.byteLength; off += 8) {
    const length = descriptors.getUint32(off + 4, true);
    const ptr = descriptors.getUint32(off, true);
    size += length;
    if (size > 0xffffffff || !memory.readSlice(ptr, length).ok) return fault;
    if (op.kind === "fd_read" && length !== 0 && ptr < tableEnd && iovsPtr < ptr + length) return fault;
  }
  if (op.kind === "fd_write" && op.full && size > 0) return { kind: "ok", value: WASI_ERRNO_NOSPC };
  let total = 0;
  for (let off = 0; size > 0 && off < descriptors.byteLength; off += 8) {
    const length = descriptors.getUint32(off + 4, true);
    const slice = memory.readSlice(descriptors.getUint32(off, true), length);
    if (!slice.ok) return fault;
    const n = onChunk(slice.value);
    if (n === null) return { kind: "ok", value: WASI_ERRNO_FAULT };
    total += n;
    if (n < length) break;
  }
  // nread may alias the live table. Decide AGAIN before touching it.
  if (op.kind === "fd_read" && size > 0 && total === 0 && !op.isEof()) {
    return { kind: "ok", value: WASI_ERRNO_AGAIN };
  }
  return { kind: "ok", value: memory.storeU32(outCountPtr, total, callerTaskId).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
}

function mapBufferErrno(error: string): number {
  return error === "retry" ? WASI_ERRNO_AGAIN : WASI_ERRNO_FAULT;
}

function checkRamSpan(memory: VmmioSpace, ptr: number, len: number): boolean {
  return memory.readSlice(ptr, len).ok;
}

function checkListBuffers(memory: VmmioSpace, listPtr: number, bufPtr: number, sizes: ListSizes): boolean {
  if (sizes.count > 0x3fff_ffff) return false;
  return checkRamSpan(memory, listPtr, sizes.count * 4) && checkRamSpan(memory, bufPtr, sizes.bufBytes);
}

// The HAL derives the borrower exclusively from COOS. One loan covers all iovecs.
function withStdioBuffer(hal: HalResolver, io: (buffer: HalBufferSlice) => HostCallResult): HostCallResult {
  const mapped = hal.mapBuffer(0);
  if (!mapped.ok) return { kind: "ok", value: mapBufferErrno(mapped.error) };
  try {
    return io(mapped.value);
  } finally {
    assert.ok(hal.unmapBuffer(mapped.value.handle).ok, "WASI lost its HAL buffer loan");
  }
}

function registerFdWriteCall(
  registerFd: RegisterFd,
  hal: HalResolver,
  stderrSink: PrintkRawByteSink | undefined,
): void {
  registerFd("fd_write", (args, memory, callerTaskId): HostCallResult => {
    const fd = Number(args[0] ?? 0) | 0;
    const iovsPtr = Number(args[1] ?? 0) >>> 0;
    const iovsLen = Number(args[2] ?? 0) >>> 0;
    const outPtr = Number(args[3] ?? 0) >>> 0;
    if (fd === 2) {
      if (!stderrSink) return { kind: "ok", value: WASI_ERRNO_BADF };
      return runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, { kind: "fd_write" }, (slice) => stderrSink.writeRaw(slice));
    }
    if (fd !== 1) return { kind: "ok", value: WASI_ERRNO_BADF };
    return withStdioBuffer(hal, buffer => {
      return runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, { kind: "fd_write" }, (slice) => {
        let written = 0;
        while (written < slice.byteLength) {
          const chunk = slice.subarray(written, written + buffer.len);
          const wrote = hal.streamWrite(1, buffer, chunk);
          if (!wrote.ok) return null;
          written += wrote.value;
          if (wrote.value < chunk.byteLength) break;
        }
        return written;
      });
    });
  });
}

function registerFdReadCall(
  registerFd: RegisterFd,
  hal: HalResolver,
  stdinIsEof: () => boolean,
): void {
  registerFd("fd_read", (args, memory, callerTaskId): HostCallResult => {
    if ((Number(args[0] ?? 0) | 0) !== 0) return { kind: "ok", value: WASI_ERRNO_BADF };
    return withStdioBuffer(hal, buffer => {
      const iovsPtr = Number(args[1] ?? 0) >>> 0;
      const iovsLen = Number(args[2] ?? 0) >>> 0;
      const outPtr = Number(args[3] ?? 0) >>> 0;
      return runIovecs(memory, callerTaskId, iovsPtr, iovsLen, outPtr, {
        kind: "fd_read", isEof: stdinIsEof,
      }, (slice) => {
        let total = 0;
        while (total < slice.byteLength) {
          const chunk = slice.subarray(total, total + buffer.len);
          const read = hal.streamRead(2, buffer, chunk);
          if (!read.ok) return null;
          total += read.value;
          if (read.value < chunk.byteLength) break;
        }
        return total;
      });
    });
  });
}

function stdioStat(fd: number) {
  if (fd === 0) return { flags: WASI_FDFLAG_NONBLOCK, rights: WASI_RIGHT_FD_READ };
  if (fd === 1 || fd === 2) return { flags: 0, rights: WASI_RIGHT_FD_WRITE };
  return undefined;
}

/** Host-owned, fixed-size storage. A guest receives fd 3 + index, never a path. */
export interface WasiFileGrant {
  readonly bytes: Uint8Array;
  readonly access: "read" | "write" | "read-write";
}

interface OpenFile {
  readonly bytes: Uint8Array;
  readonly rights: bigint;
  position: number;
}

type FileTable = (OpenFile | undefined)[];

export function openWasiFiles(grants: readonly WasiFileGrant[]): FileTable {
  return grants.map(({ bytes, access }) => {
    const read = access === "read" || access === "read-write";
    const write = access === "write" || access === "read-write";
    assert.ok(read || write);
    const rights = WASI_RIGHT_FD_SEEK | WASI_RIGHT_FD_TELL |
      (read ? WASI_RIGHT_FD_READ : 0n) | (write ? WASI_RIGHT_FD_WRITE : 0n);
    return { bytes, rights, position: 0 };
  });
}

function fdStat(memory: VmmioSpace, ptr: number, type: number, flags: number, rights: bigint): HostCallResult {
  const stat = new Uint8Array(24);
  const dv = new DataView(stat.buffer);
  dv.setUint8(0, type);
  dv.setUint16(2, flags, true);
  dv.setBigUint64(8, rights, true);
  return { kind: "ok", value: memory.writeSlice(ptr, stat).ok ? WASI_ERRNO_SUCCESS : WASI_ERRNO_FAULT };
}

function fileCall(files: FileTable | undefined, name: string, fd: number,
  args: readonly (number | bigint)[], memory: VmmioSpace, caller: number | undefined): HostCallResult {
  const file = files?.[fd - 3];
  if (!files || !file) return { kind: "ok", value: WASI_ERRNO_BADF };
  if (name === "fd_close") {
    files[fd - 3] = undefined;
    return { kind: "ok", value: WASI_ERRNO_SUCCESS };
  }
  if (name === "fd_fdstat_get") {
    return fdStat(memory, Number(args[1]) >>> 0, WASI_FILETYPE_REGULAR_FILE, 0, file.rights);
  }
  if (name === "fd_fdstat_set_flags") return { kind: "ok", value: WASI_ERRNO_NOTCAPABLE };
  const out = Number(args[3]) >>> 0;
  if (name === "fd_seek") {
    const whence = Number(args[2]) >>> 0;
    const base = whence === 0 ? 0 : whence === 1 ? file.position : file.bytes.length;
    const position = BigInt(base) + BigInt.asIntN(64, BigInt(args[1] ?? 0));
    if (whence > 2 || position < 0n || position > BigInt(file.bytes.length)) {
      return { kind: "ok", value: WASI_ERRNO_INVAL };
    }
    if (!checkRamSpan(memory, out, 8) || !memory.storeU64(out, position, caller).ok) {
      return { kind: "ok", value: WASI_ERRNO_FAULT };
    }
    file.position = Number(position);
    return { kind: "ok", value: WASI_ERRNO_SUCCESS };
  }
  if (name !== "fd_read" && name !== "fd_write") return { kind: "ok", value: WASI_ERRNO_NOTSUP };
  const read = name === "fd_read";
  if (!(file.rights & (read ? WASI_RIGHT_FD_READ : WASI_RIGHT_FD_WRITE))) {
    return { kind: "ok", value: WASI_ERRNO_NOTCAPABLE };
  }
  // Device writes must never alias the live guest descriptor table.
  if (file.bytes.buffer === memory.rawBytes().buffer) return { kind: "ok", value: WASI_ERRNO_FAULT };
  return runIovecs(memory, caller, Number(args[1]) >>> 0, Number(args[2]) >>> 0, out,
    read ? { kind: "fd_read", isEof: () => file.position === file.bytes.length }
      : { kind: "fd_write", full: file.position === file.bytes.length },
    slice => {
      const n = Math.min(slice.length, file.bytes.length - file.position);
      if (read) slice.set(file.bytes.subarray(file.position, file.position + n));
      else file.bytes.set(slice.subarray(0, n), file.position);
      file.position += n;
      return n;
    });
}

function registerFdMetaCalls(registerFd: RegisterFd): void {
  registerFd("fd_close", () => ({ kind: "ok", value: WASI_ERRNO_SUCCESS }));
  registerFd("fd_seek", () => ({ kind: "ok", value: WASI_ERRNO_SPIPE }));
  registerFd("fd_fdstat_get", (args, memory) => {
    const stdio = stdioStat(Number(args[0]));
    assert.ok(stdio);
    return fdStat(memory, Number(args[1]) >>> 0, WASI_FILETYPE_CHARACTER_DEVICE, stdio.flags, stdio.rights);
  });
  registerFd("fd_fdstat_set_flags", () => ({ kind: "ok", value: WASI_ERRNO_NOTCAPABLE }));
}

function registerIoCalls(
  bridge: HostCallBridge,
  modName: string,
  hal: HalResolver,
  files: WasiAdapterOptions["files"],
  stderrSink: PrintkRawByteSink | undefined,
  stdinIsEof: () => boolean,
  accessStdio: StdioAccess,
): void {
  const registerFd: RegisterFd = (name, handler) => {
    bridge.register(modName, name, (args, memory, caller) => {
      const fd = Number(args[0] ?? -1) | 0;
      if (fd >= 3) return fileCall(files?.(), name, fd, args, memory, caller);
      if (fd < 0 || !accessStdio(fd, name === "fd_close")) {
        return { kind: "ok", value: WASI_ERRNO_BADF };
      }
      return handler(args, memory, caller);
    });
  };
  registerFdWriteCall(registerFd, hal, stderrSink);
  registerFdReadCall(registerFd, hal, stdinIsEof);
  registerFdMetaCalls(registerFd);
  for (const name of UNSUPPORTED_WASI_CALLS) {
    const unsupported: HostCallHandler = () => ({ kind: "ok", value: WASI_ERRNO_NOTSUP });
    if (name.startsWith("fd_")) registerFd(name, unsupported);
    else bridge.register(modName, name, unsupported);
  }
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
  registerIoCalls(bridge, modName, hal, opts.files, stderrSink, opts.stdinIsEof ?? (() => true),
    opts.accessStdio ?? createStdioAccess());
  // Both the Preview 1 import and fireball_call(0x84) terminate through the guest supervisor.
  bridge.register(modName, "proc_exit", opts.procExit ?? (() => ({
    kind: "trap", message: "proc_exit without a guest supervisor",
  })));
  registerEnvAndClockCalls(bridge, modName, hal, wasi, opts.onYield);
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
