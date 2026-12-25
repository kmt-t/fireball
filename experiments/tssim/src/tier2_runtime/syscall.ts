import { fnv1a32, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import type { Result, TaskId } from "../tier1_core/types.ts";
import { IPC_RESPONSE_PENDING, type IpcMessage, type IpcRouter, type IpcStatus } from "../tier1_interface/ipc.ts";
import { packScope, type KvPair } from "../tier1_interface/ipc_kv.ts";
import type { MemoryTrap, VmmioSpace } from "./vmmio.ts";
import type { FuncType } from "./wasm/module.ts";

/**
 * Tier 2 guest->host syscall boundary (runtime_syscall) using a sorted FlatMap
 * keyed by FNV-1a 32-bit hash with collision verification (O(log N), zero Map/Set).
 */
export const SYS_YIELD = 0x01;
export const SYS_HALT = 0x02;
export const SYS_RESET = 0x03;

export const MMIO_READ32 = 0x10;
export const MMIO_WRITE32 = 0x11;
export const MMIO_READ8 = 0x12;
export const MMIO_WRITE8 = 0x13;
export const MMIO_BULK_READ = 0x14;
export const MMIO_BULK_WRITE = 0x15;

export const IPC_SEND = 0x40;
export const IPC_RECV = 0x41;
export const IPC_LOOKUP = 0x42;
export const IPC_REPLY = 0x43;

export const WASI_FD_WRITE = 0x80;
export const WASI_FD_READ = 0x81;
export const WASI_FD_CLOSE = 0x82;
export const WASI_CLOCK_TIME_GET = 0x83;
export const WASI_PROC_EXIT = 0x84;
export const WASI_RANDOM_GET = 0x85;

export const ERRNO_SUCCESS = 0;
export const ERRNO_ACCES = 2;
export const ERRNO_BADF = 8;
export const ERRNO_FAULT = 21;
export const ERRNO_INVAL = 28;
export const ERRNO_MSGSIZE = 35;
export const ERRNO_NOENT = 44;
export const ERRNO_NOSYS = 52;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const KV_TYPE_U32 = packScope(0, 1);

export type HostCallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "yield"; readonly value: number }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly message: string };

export interface PendingIpcReply {
  readonly msg: IpcMessage;
  readonly respPtr: number;
}

export type HostCallHandler = (
  args: readonly (number | bigint)[],
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
) => HostCallResult;

interface HostCallEntry {
  readonly moduleName: string;
  readonly fieldName: string;
  readonly handler: HostCallHandler;
  readonly signature?: FuncType;
}

export class HostCallBridge {
  private readonly index: MutableFlatMapStorage<HostCallEntry[]>;
  private readonly maxHandlers: number;
  private count = 0;

  constructor(maxHandlers = 64) {
    this.maxHandlers = maxHandlers;
    this.index = new MutableFlatMapStorage<HostCallEntry[]>(maxHandlers);
  }

  register(moduleName: string, fieldName: string, handler: HostCallHandler, signature?: FuncType): void {
    const key = fnv1a32(`${moduleName}\0${fieldName}`);
    const bucket = this.index.find(key);
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const e = bucket[i]!;
        if (e.moduleName === moduleName && e.fieldName === fieldName) {
          bucket[i] = { moduleName, fieldName, handler, signature };
          return;
        }
      }
      if (this.count >= this.maxHandlers) throw new Error("HostCallBridge capacity exceeded");
      bucket.push({ moduleName, fieldName, handler, signature });
      this.count += 1;
      return;
    }
    if (this.count >= this.maxHandlers || !this.index.insert(key, [{ moduleName, fieldName, handler, signature }])) {
      throw new Error("HostCallBridge capacity exceeded");
    }
    this.count += 1;
  }

  getSignature(moduleName: string, fieldName: string): FuncType | undefined {
    const bucket = this.index.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (!bucket) return undefined;
    for (let i = 0; i < bucket.length; i += 1) {
      const e = bucket[i]!;
      if (e.moduleName === moduleName && e.fieldName === fieldName) return e.signature;
    }
    return undefined;
  }

  setSignature(moduleName: string, fieldName: string, signature: FuncType): void {
    const bucket = this.index.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (!bucket) return;
    for (let i = 0; i < bucket.length; i += 1) {
      const e = bucket[i]!;
      if (e.moduleName === moduleName && e.fieldName === fieldName) {
        bucket[i] = { ...e, signature };
        return;
      }
    }
  }

  invoke(
    moduleName: string,
    fieldName: string,
    args: readonly (number | bigint)[],
    memory: VmmioSpace,
    callerTaskId?: TaskId,
  ): Result<HostCallResult, string> {
    const bucket = this.index.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const e = bucket[i]!;
        if (e.moduleName === moduleName && e.fieldName === fieldName) {
          return { ok: true, value: e.handler(args, memory, callerTaskId) };
        }
      }
    }
    return { ok: false, error: `Unresolved import: ${moduleName}.${fieldName}` };
  }

  has(moduleName: string, fieldName: string): boolean {
    const bucket = this.index.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (!bucket) return false;
    for (let i = 0; i < bucket.length; i += 1) {
      const e = bucket[i]!;
      if (e.moduleName === moduleName && e.fieldName === fieldName) return true;
    }
    return false;
  }
}

export interface PendingIpcRecv {
  readonly bufOff: number;
  readonly bufLen: number;
  readonly lenOutPtr: number;
}

export interface SyscallDispatchDeps {
  readonly bridge: HostCallBridge;
  readonly ipc: IpcRouter;
  readonly maxKvPairsPerMessage: number;
  readonly maxTasks: number;
  readonly pendingIpc?: (PendingIpcReply | undefined)[];
  readonly pendingRecv?: (PendingIpcRecv | undefined)[];
  readonly onYield?: () => void;
  readonly onHalt?: () => void;
  readonly onReset?: () => void;
}

export function flushPendingIpcReply(
  pending: (PendingIpcReply | undefined)[],
  taskId: TaskId,
  memory: VmmioSpace | null,
  ipc?: IpcRouter,
): boolean {
  const slot = pending[taskId];
  if (!slot || slot.msg.responseCode === IPC_RESPONSE_PENDING) return false;
  pending[taskId] = undefined;
  memory?.storeU32(slot.respPtr, slot.msg.responseCode >>> 0, taskId);
  ipc?.releaseMessage(slot.msg);
  return true;
}

export function flushPendingIpcRecv(
  pending: (PendingIpcRecv | undefined)[],
  taskId: TaskId,
  memory: VmmioSpace | null,
  ipc: IpcRouter,
  lastReceived: (IpcMessage | undefined)[],
): boolean {
  const slot = pending[taskId];
  if (!slot || !memory) return false;
  const got = ipc.receiveMessage();
  if (!got.ok) return false;
  pending[taskId] = undefined;
  const payload = decodeKvToBytes(got.value, slot.bufLen);
  if (!payload) return true;
  memory.writeSlice(slot.bufOff, payload);
  memory.storeU32(slot.lenOutPtr, payload.byteLength, taskId);
  if (taskId >= 0 && taskId < lastReceived.length) lastReceived[taskId] = got.value;
  return true;
}

function mapTrapErrno(trap: MemoryTrap): number {
  return trap === "oob_access" || trap === "unregistered_page" ? ERRNO_FAULT : ERRNO_ACCES;
}

function mapIpcErrno(status: IpcStatus): number {
  switch (status) {
    case "success": return ERRNO_SUCCESS;
    case "err_not_found": return ERRNO_NOENT;
    case "err_permission_denied": return ERRNO_ACCES;
    case "err_message_too_large": return ERRNO_MSGSIZE;
    default: return ERRNO_INVAL;
  }
}

function rangesOverlap(aStart: number, aLen: number, bStart: number, bLen: number): boolean {
  return aStart < bStart + bLen && bStart < aStart + aLen;
}

function encodeBytesToKv(bytes: Uint8Array): KvPair[] {
  const pairs: KvPair[] = [{ typeScope: KV_TYPE_U32, keyId: 0, value: bytes.byteLength >>> 0 }];
  for (let off = 0, key = 1; off < bytes.byteLength; off += 4, key += 1) {
    let word = 0;
    for (let i = 0; i < 4 && off + i < bytes.byteLength; i += 1) {
      word |= bytes[off + i]! << (i * 8);
    }
    pairs.push({ typeScope: KV_TYPE_U32, keyId: key, value: word >>> 0 });
  }
  return pairs;
}

function kvKey(keyId: number): number {
  return KV_TYPE_U32 * 0x100_0000 + keyId;
}

function decodeKvToBytes(msg: IpcMessage, maxBytes: number): Uint8Array | null {
  const len = (msg.entries.find(kvKey(0)) ?? 0) >>> 0;
  if (len > maxBytes) return null;
  const out = new Uint8Array(len);
  for (let off = 0, key = 1; off < len; off += 4, key += 1) {
    const word = (msg.entries.find(kvKey(key)) ?? 0) >>> 0;
    for (let i = 0; i < 4 && off + i < len; i += 1) {
      out[off + i] = (word >>> (i * 8)) & 0xff;
    }
  }
  return out;
}

function mmioRead(op: number, addr: number, outPtr: number, memory: VmmioSpace, caller?: TaskId): HostCallResult {
  if (!memory.readSlice(outPtr, 4).ok) return { kind: "ok", value: ERRNO_FAULT };
  const r = op === MMIO_READ32 ? memory.loadU32(addr, caller) : memory.loadU8(addr, caller);
  if (!r.ok) return { kind: "ok", value: mapTrapErrno(r.error) };
  return { kind: "ok", value: memory.storeU32(outPtr, r.value >>> 0, caller).ok ? ERRNO_SUCCESS : ERRNO_FAULT };
}

function dispatchMmio(
  op: number,
  a0: number,
  a1: number,
  a2: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
): HostCallResult {
  const isByte = op === MMIO_READ8 || op === MMIO_WRITE8;
  const isBulk = op === MMIO_BULK_READ || op === MMIO_BULK_WRITE;
  const width = isByte ? 1 : isBulk ? a2 : 4;
  if (!memory.isAllowedAddress(a0, width)) return { kind: "ok", value: ERRNO_ACCES };
  if (op === MMIO_READ32 || op === MMIO_READ8) return mmioRead(op, a0, a1, memory, callerTaskId);
  if (op === MMIO_WRITE32 || op === MMIO_WRITE8) {
    const r = op === MMIO_WRITE32 ? memory.storeU32(a0, a1, callerTaskId) : memory.storeU8(a0, a1, callerTaskId);
    return { kind: "ok", value: r.ok ? ERRNO_SUCCESS : mapTrapErrno(r.error) };
  }
  const res = op === MMIO_BULK_READ
    ? memory.transferVdma(a1, a0, a2, callerTaskId)
    : memory.transferVdma(a0, a1, a2, callerTaskId);
  return { kind: "ok", value: res.ok ? ERRNO_SUCCESS : mapTrapErrno(res.error) };
}

function handleIpcLookup(
  uriOff: number,
  uriLen: number,
  handleOutPtr: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  ipc: IpcRouter,
): HostCallResult {
  const raw = memory.readSlice(uriOff, uriLen);
  if (!raw.ok || !memory.readSlice(handleOutPtr, 4).ok) return { kind: "ok", value: ERRNO_FAULT };
  let uri: string;
  try {
    uri = UTF8_DECODER.decode(raw.value);
  } catch {
    return { kind: "ok", value: ERRNO_INVAL };
  }
  const found = ipc.lookupService(uri);
  if (!found.ok) return { kind: "ok", value: mapIpcErrno(found.error) };
  return { kind: "ok", value: memory.storeU32(handleOutPtr, found.value + 1, callerTaskId).ok ? ERRNO_SUCCESS : ERRNO_FAULT };
}

function handleIpcSend(
  handleId: number,
  msgOff: number,
  msgLen: number,
  respPtr: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
): HostCallResult {
  const maxPayload = Math.max(0, (deps.maxKvPairsPerMessage - 1) * 4);
  if (msgLen > maxPayload) return { kind: "ok", value: ERRNO_MSGSIZE };
  const raw = memory.readSlice(msgOff, msgLen);
  if (!raw.ok || !memory.readSlice(respPtr, 4).ok) return { kind: "ok", value: ERRNO_FAULT };
  if (handleId === 0) return { kind: "ok", value: ERRNO_BADF };
  const sent = deps.ipc.sendMessage(handleId - 1, encodeBytesToKv(raw.value));
  if (!sent.ok) return { kind: "ok", value: mapIpcErrno(sent.error) };
  if (sent.value.responseCode !== IPC_RESPONSE_PENDING) {
    return { kind: "ok", value: memory.storeU32(respPtr, sent.value.responseCode >>> 0, callerTaskId).ok ? ERRNO_SUCCESS : ERRNO_FAULT };
  }
  if (deps.pendingIpc && callerTaskId !== undefined && callerTaskId >= 0 && callerTaskId < deps.pendingIpc.length) {
    deps.pendingIpc[callerTaskId] = { msg: sent.value, respPtr };
  }
  deps.onYield?.();
  return { kind: "yield", value: ERRNO_SUCCESS };
}

function queueOrMapRecvMiss(
  error: IpcStatus,
  slot: PendingIpcRecv,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
): HostCallResult {
  const canQueue = error === "err_not_found" && deps.pendingRecv && callerTaskId !== undefined &&
    callerTaskId >= 0 && callerTaskId < deps.pendingRecv.length;
  if (!canQueue) return { kind: "ok", value: mapIpcErrno(error) };
  deps.pendingRecv![callerTaskId!] = slot;
  deps.onYield?.();
  return { kind: "yield", value: ERRNO_SUCCESS };
}

function writeReceivedPayload(
  msg: IpcMessage,
  slot: PendingIpcRecv,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  lastReceived: (IpcMessage | undefined)[],
): HostCallResult {
  const payload = decodeKvToBytes(msg, slot.bufLen);
  if (!payload) return { kind: "ok", value: ERRNO_MSGSIZE };
  if (!memory.writeSlice(slot.bufOff, payload).ok || !memory.storeU32(slot.lenOutPtr, payload.byteLength, callerTaskId).ok) {
    return { kind: "ok", value: ERRNO_FAULT };
  }
  if (callerTaskId !== undefined && callerTaskId >= 0 && callerTaskId < lastReceived.length) {
    lastReceived[callerTaskId] = msg;
  }
  return { kind: "ok", value: ERRNO_SUCCESS };
}

function handleIpcRecv(
  bufOff: number,
  bufLen: number,
  lenOutPtr: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
  lastReceived: (IpcMessage | undefined)[],
): HostCallResult {
  const maxPayload = Math.max(0, (deps.maxKvPairsPerMessage - 1) * 4);
  if (!memory.readSlice(bufOff, bufLen).ok || !memory.readSlice(lenOutPtr, 4).ok) return { kind: "ok", value: ERRNO_FAULT };
  if (rangesOverlap(bufOff, bufLen, lenOutPtr, 4)) return { kind: "ok", value: ERRNO_INVAL };
  if (bufLen < maxPayload) return { kind: "ok", value: ERRNO_MSGSIZE };
  const slot: PendingIpcRecv = { bufOff, bufLen, lenOutPtr };
  const got = deps.ipc.receiveMessage();
  if (!got.ok) return queueOrMapRecvMiss(got.error, slot, callerTaskId, deps);
  return writeReceivedPayload(got.value, slot, memory, callerTaskId, lastReceived);
}

function handleIpcReply(
  respCode: number,
  callerTaskId: TaskId | undefined,
  ipc: IpcRouter,
  lastReceived: (IpcMessage | undefined)[],
): HostCallResult {
  if (callerTaskId === undefined || callerTaskId < 0 || callerTaskId >= lastReceived.length) {
    return { kind: "ok", value: ERRNO_BADF };
  }
  const msg = lastReceived[callerTaskId];
  if (!msg) return { kind: "ok", value: ERRNO_BADF };
  lastReceived[callerTaskId] = undefined;
  return { kind: "ok", value: mapIpcErrno(ipc.replyMessage(msg, respCode)) };
}

function dispatchIpc(
  op: number,
  a0: number,
  a1: number,
  a2: number,
  a3: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
  lastReceived: (IpcMessage | undefined)[],
): HostCallResult {
  if (op === IPC_LOOKUP) return handleIpcLookup(a0, a1, a2, memory, callerTaskId, deps.ipc);
  if (op === IPC_SEND) return handleIpcSend(a0, a1, a2, a3, memory, callerTaskId, deps);
  if (op === IPC_RECV) return handleIpcRecv(a1, a2, a3, memory, callerTaskId, deps, lastReceived);
  return handleIpcReply(a1, callerTaskId, deps.ipc, lastReceived);
}

function wasiNameForSyscall(op: number): string | null {
  switch (op) {
    case WASI_FD_WRITE: return "fd_write";
    case WASI_FD_READ: return "fd_read";
    case WASI_FD_CLOSE: return "fd_close";
    case WASI_CLOCK_TIME_GET: return "clock_time_get";
    case WASI_PROC_EXIT: return "proc_exit";
    case WASI_RANDOM_GET: return "random_get";
    default: return null;
  }
}

export function createFireballCallDispatcher(
  deps: SyscallDispatchDeps,
  lastReceived: (IpcMessage | undefined)[] = new Array<IpcMessage | undefined>(deps.maxTasks + 1).fill(undefined),
): HostCallHandler {
  return (args, memory, callerTaskId): HostCallResult => {
    const op = Number(args[0] ?? 0) >>> 0;
    const a0 = Number(args[1] ?? 0) >>> 0;
    const a1 = Number(args[2] ?? 0) >>> 0;
    const a2 = Number(args[3] ?? 0) >>> 0;
    const a3 = Number(args[4] ?? 0) >>> 0;
    if (op === SYS_YIELD) {
      deps.onYield?.();
      return { kind: "yield", value: ERRNO_SUCCESS };
    }
    if (op === SYS_HALT) {
      deps.onHalt?.();
      return { kind: "exit", code: 0 };
    }
    if (op === SYS_RESET) {
      deps.onReset?.();
      return { kind: "ok", value: ERRNO_SUCCESS };
    }
    if (op >= MMIO_READ32 && op <= MMIO_BULK_WRITE) {
      return dispatchMmio(op, a0, a1, a2, memory, callerTaskId);
    }
    if (op >= IPC_SEND && op <= IPC_REPLY) {
      return dispatchIpc(op, a0, a1, a2, a3, memory, callerTaskId, deps, lastReceived);
    }
    const wasiName = wasiNameForSyscall(op);
    if (wasiName !== null) {
      const forwarded = args.slice(1);
      const res = deps.bridge.invoke("wasi_snapshot_preview1", wasiName, forwarded, memory, callerTaskId);
      return res.ok ? res.value : { kind: "ok", value: ERRNO_NOSYS };
    }
    return { kind: "ok", value: ERRNO_NOSYS };
  };
}
