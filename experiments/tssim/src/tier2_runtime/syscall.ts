import { fnv1a32, MutableFlatMapStorage, type ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
import type { Result, TaskId } from "../tier1_core/types.ts";
import { IPC_RESPONSE_PENDING, type IpcMessage, type IpcRouter, type IpcStatus } from "../tier1_interface/ipc.ts";
import { IPC_KV_BYTES, IPC_SCOPE_RESOURCE_U32, readKvBatch } from "../tier1_interface/ipc_kv.ts";
import type { ExecutionContext } from "./execution_context.ts";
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
export const ERRNO_BUSY = 10;
export const ERRNO_CANCELED = 11;
export const ERRNO_NOTRECOVERABLE = 56;
export const ERRNO_FAULT = 21;
export const ERRNO_INVAL = 28;
export const ERRNO_MSGSIZE = 35;
export const ERRNO_NOENT = 44;
export const ERRNO_NOSYS = 52;
export const ERRNO_PERM = 63;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
type IpcTrap = { readonly kind: "trap"; readonly message: string };

export type HostCallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "ipc_wait"; readonly resume: () => number | IpcTrap | undefined }
  | { readonly kind: "yield"; readonly value: number }
  | { readonly kind: "exit"; readonly code: number }
  | IpcTrap;

type HostCallArgs = readonly (number | bigint)[];

export type HostCallHandler = (
  args: HostCallArgs,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  // Interpreter metadata only. Never decoded from guest arguments.
  caller?: ExecutionContext,
) => HostCallResult;

/** Trusted synchronous driver. Fill exactly the loan and retain no references. */
export type RandomFill = (loan: Uint8Array) => undefined;

export function randomGet(fill: RandomFill): HostCallHandler {
  return (args, memory) => {
    const ptr = Number(args[0]) >>> 0;
    const len = Number(args[1]) >>> 0;
    const loan = memory.readSlice(ptr, len);
    if (!loan.ok) return { kind: "ok", value: ERRNO_FAULT };
    if (len !== 0) {
      try {
        fill(loan.value);
      } catch {
        // A driver may already have written a prefix. Never report a recoverable fault.
        return { kind: "trap", message: "random_get driver failed" };
      }
    }
    return { kind: "ok", value: ERRNO_SUCCESS };
  };
}

interface HostCallEntry {
  readonly moduleName: string;
  readonly fieldName: string;
  readonly handler: HostCallHandler;
  readonly signature?: FuncType;
}

export class HostCallBridge {
  private readonly index: MutableFlatMapStorage<HostCallEntry[]>;
  private readonly indexView: ReadOnlyFlatMapView<HostCallEntry[]>;
  private readonly maxHandlers: number;
  private count = 0;

  constructor(maxHandlers = 64) {
    this.maxHandlers = maxHandlers;
    this.index = new MutableFlatMapStorage<HostCallEntry[]>(maxHandlers);
    this.indexView = this.index.view();
  }

  register(moduleName: string, fieldName: string, handler: HostCallHandler, signature?: FuncType): void {
    const key = fnv1a32(`${moduleName}\0${fieldName}`);
    const bucket = this.indexView.find(key);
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
    const bucket = this.indexView.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (!bucket) return undefined;
    for (let i = 0; i < bucket.length; i += 1) {
      const e = bucket[i]!;
      if (e.moduleName === moduleName && e.fieldName === fieldName) return e.signature;
    }
    return undefined;
  }

  setSignature(moduleName: string, fieldName: string, signature: FuncType): void {
    const bucket = this.indexView.find(fnv1a32(`${moduleName}\0${fieldName}`));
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
    args: HostCallArgs,
    memory: VmmioSpace,
    callerTaskId?: TaskId,
    caller?: ExecutionContext,
  ): Result<HostCallResult, string> {
    const bucket = this.indexView.find(fnv1a32(`${moduleName}\0${fieldName}`));
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        const e = bucket[i]!;
        if (e.moduleName === moduleName && e.fieldName === fieldName) {
          return { ok: true, value: e.handler(args, memory, callerTaskId, caller) };
        }
      }
    }
    return { ok: false, error: `Unresolved import: ${moduleName}.${fieldName}` };
  }

  has(moduleName: string, fieldName: string): boolean {
    const bucket = this.indexView.find(fnv1a32(`${moduleName}\0${fieldName}`));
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

export type GuestExitAction = "halt" | "restart";
export type RequestGuestExit = (caller: TaskId | undefined, action: GuestExitAction) => number;

export interface SyscallDispatchDeps {
  readonly bridge: HostCallBridge;
  readonly ipc: IpcRouter;
  readonly maxTasks: number;
  readonly onYield?: () => void;
  readonly requestGuestExit?: RequestGuestExit;
}

function mapTrapErrno(trap: MemoryTrap): number {
  return trap === "oob_access" || trap === "unregistered_page" ? ERRNO_FAULT : ERRNO_ACCES;
}

function mapIpcErrno(status: IpcStatus | "err_cancelled" | "err_recovery_failed"): number {
  switch (status) {
    case "success": return ERRNO_SUCCESS;
    case "err_busy": return ERRNO_BUSY;
    case "err_cancelled": return ERRNO_CANCELED;
    case "err_recovery_failed": return ERRNO_NOTRECOVERABLE;
    case "err_not_found": return ERRNO_NOENT;
    case "err_permission_denied": return ERRNO_PERM;
    case "err_message_too_large": return ERRNO_MSGSIZE;
    case "err_invalid_ownership":
    case "err_invalid_response": return ERRNO_INVAL;
  }
}

function rangesOverlap(aStart: number, aLen: number, bStart: number, bLen: number): boolean {
  return aStart < bStart + bLen && bStart < aStart + aLen;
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
  if (msgLen > IPC_KV_BYTES) return { kind: "ok", value: ERRNO_MSGSIZE };
  const raw = memory.readSlice(msgOff, IPC_KV_BYTES);
  if (!raw.ok || !memory.readSlice(respPtr, 8).ok) return { kind: "ok", value: ERRNO_FAULT };
  if (rangesOverlap(msgOff, IPC_KV_BYTES, respPtr, 8)) return { kind: "ok", value: ERRNO_INVAL };
  if (handleId === 0) return { kind: "ok", value: ERRNO_BADF };
  const entries = readKvBatch(raw.value.subarray(0, msgLen));
  if (!entries) return { kind: "ok", value: ERRNO_INVAL };
  const sent = deps.ipc.sendMessage(handleId - 1, entries);
  if (!sent.ok) return { kind: "ok", value: mapIpcErrno(sent.error) };
  const msg = sent.value;
  const offsets = entries.flatMap((row, i) => row.typeScope === IPC_SCOPE_RESOURCE_U32 ? [msgOff + i * 8] : []);
  function resume(): number | IpcTrap | undefined {
    if (msg.cancelled) {
      // The block is gone. The loan records retain the original request order.
      const handles = msg.recoveredHandles;
      for (let i = 0; i < offsets.length; i++) {
        const handle = handles?.[i];
        if (handle !== undefined && !memory.storeU32(offsets[i]!, handle, callerTaskId).ok)
          return { kind: "trap", message: "IPC recovery write failed" };
      }
      return mapIpcErrno(msg.recoveryFailed ? "err_recovery_failed" : "err_cancelled");
    }
    if (msg.responseCode === IPC_RESPONSE_PENDING) return undefined;
    const payload = msg.entries.snapshot();
    deps.ipc.releaseMessage(msg);
    if (payload.length > IPC_KV_BYTES || !readKvBatch(payload) ||
        !memory.writeSlice(msgOff, payload).ok ||
        !memory.storeU32(respPtr, msg.responseCode >>> 0, callerTaskId).ok ||
        !memory.storeU32(respPtr + 4, payload.length, callerTaskId).ok)
      return { kind: "trap", message: "IPC reply invariant violated" };
    return ERRNO_SUCCESS;
  }
  const value = resume();
  if (typeof value === "object") return value;
  if (value !== undefined) return { kind: "ok", value };
  deps.onYield?.();
  return { kind: "ipc_wait", resume };
}

function writeReceivedPayload(
  msg: IpcMessage,
  slot: PendingIpcRecv,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  lastReceived: (IpcMessage | undefined)[],
): number | IpcTrap {
  const payload = msg.entries.snapshot();
  if (payload.length > slot.bufLen || !readKvBatch(payload) || callerTaskId === undefined || callerTaskId <= 0 || callerTaskId >= lastReceived.length ||
      !memory.writeSlice(slot.bufOff, payload).ok || !memory.storeU32(slot.lenOutPtr, payload.byteLength, callerTaskId).ok) {
    // COOS must retire this receiver and cancel the already delivered request.
    return { kind: "trap", message: "IPC receive invariant violated after delivery" };
  }
  lastReceived[callerTaskId] = msg;
  return ERRNO_SUCCESS;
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
  const prior = callerTaskId === undefined ? undefined : lastReceived[callerTaskId];
  if (prior && !prior.cancelled) return { kind: "trap", message: "IPC receive before reply" };
  if (!memory.readSlice(bufOff, bufLen).ok || !memory.readSlice(lenOutPtr, 4).ok) return { kind: "ok", value: ERRNO_FAULT };
  if (rangesOverlap(bufOff, bufLen, lenOutPtr, 4)) return { kind: "ok", value: ERRNO_INVAL };
  if (bufLen < IPC_KV_BYTES) return { kind: "ok", value: ERRNO_MSGSIZE };
  const slot: PendingIpcRecv = { bufOff, bufLen, lenOutPtr };
  function resume(): number | IpcTrap | undefined {
    const got = deps.ipc.receiveMessage();
    if (!got.ok) {
      // Only a registered receive with no sender suspends this import.
      return got.error === "err_not_found" ? undefined : mapIpcErrno(got.error);
    }
    return writeReceivedPayload(got.value, slot, memory, callerTaskId, lastReceived);
  }
  const value = resume();
  if (typeof value === "object") return value;
  if (value !== undefined) return { kind: "ok", value };
  deps.onYield?.();
  return { kind: "ipc_wait", resume };
}

function handleIpcReply(
  respCode: number,
  offset: number,
  length: number,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  ipc: IpcRouter,
  lastReceived: (IpcMessage | undefined)[],
): HostCallResult {
  if (callerTaskId === undefined || callerTaskId < 0 || callerTaskId >= lastReceived.length) {
    return { kind: "ok", value: ERRNO_BADF };
  }
  const msg = lastReceived[callerTaskId];
  if (!msg) return { kind: "ok", value: ERRNO_BADF };
  if (length > IPC_KV_BYTES) return { kind: "ok", value: ERRNO_MSGSIZE };
  // An echo has no input pointer. Never read back the guest's request copy.
  const raw = length === 0 ? undefined : memory.readSlice(offset, length);
  if (raw && !raw.ok) return { kind: "ok", value: ERRNO_FAULT };
  const additions = raw ? readKvBatch(raw.value) : [];
  if (!additions) return { kind: "ok", value: ERRNO_INVAL };
  const status = ipc.replyMessage(msg, respCode, additions);
  if (status === "success" || msg.cancelled) lastReceived[callerTaskId] = undefined;
  return { kind: "ok", value: mapIpcErrno(status) };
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
  return handleIpcReply(a1, a2, a3, memory, callerTaskId, deps.ipc, lastReceived);
}

function dispatchGuestExit(
  op: typeof SYS_HALT | typeof SYS_RESET,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
): HostCallResult {
  const status = deps.requestGuestExit?.(callerTaskId, op === SYS_HALT ? "halt" : "restart") ?? ERRNO_NOSYS;
  // Only rejection returns to the old instruction stream.
  return status === ERRNO_SUCCESS ? { kind: "exit", code: 0 } : { kind: "ok", value: status };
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

function dispatchWasi(
  op: number,
  args: HostCallArgs,
  memory: VmmioSpace,
  callerTaskId: TaskId | undefined,
  deps: SyscallDispatchDeps,
): HostCallResult {
  const wasiName = wasiNameForSyscall(op);
  if (wasiName === null) return { kind: "ok", value: ERRNO_NOSYS };
  const forwarded = args.slice(1);
  const res = deps.bridge.invoke("wasi_snapshot_preview1", wasiName, forwarded, memory, callerTaskId);
  if (op === WASI_PROC_EXIT && (!res.ok || (res.value.kind !== "exit" && res.value.kind !== "trap"))) {
    return { kind: "trap", message: "proc_exit did not terminate" };
  }
  return res.ok ? res.value : { kind: "ok", value: ERRNO_NOSYS };
}

function forbiddenVirqWait(): HostCallResult {
  return { kind: "trap", message: "vIRQ handler cannot wait, yield, or reply" };
}

export function cooperativeYield(onYield?: () => void, caller?: ExecutionContext): HostCallResult {
  if (caller?.inVirqHandler) return forbiddenVirqWait();
  onYield?.();
  return { kind: "yield", value: ERRNO_SUCCESS };
}

function syscallWord(value: number | bigint | undefined): number {
  return Number(value ?? 0) >>> 0;
}

export function createFireballCallDispatcher(
  deps: SyscallDispatchDeps,
  lastReceived: (IpcMessage | undefined)[] = new Array<IpcMessage | undefined>(deps.maxTasks + 1).fill(undefined),
): HostCallHandler {
  return (args, memory, callerTaskId, caller): HostCallResult => {
    const op = syscallWord(args[0]);
    const a0 = syscallWord(args[1]);
    const a1 = syscallWord(args[2]);
    const a2 = syscallWord(args[3]);
    const a3 = syscallWord(args[4]);
    if (op === SYS_YIELD) return cooperativeYield(deps.onYield, caller);
    // IPC waits and replies (which could interfere with an interrupted task's pending IPC_RECV) are forbidden in vIRQ handlers.
    if (caller?.inVirqHandler && (op === IPC_SEND || op === IPC_RECV || op === IPC_REPLY)) return forbiddenVirqWait();
    if (op === SYS_HALT || op === SYS_RESET) return dispatchGuestExit(op, callerTaskId, deps);
    if (op >= MMIO_READ32 && op <= MMIO_BULK_WRITE) {
      return dispatchMmio(op, a0, a1, a2, memory, callerTaskId);
    }
    if (op >= IPC_SEND && op <= IPC_REPLY) {
      return dispatchIpc(op, a0, a1, a2, a3, memory, callerTaskId, deps, lastReceived);
    }
    return dispatchWasi(op, args, memory, callerTaskId, deps);
  };
}
