import assert from "node:assert/strict";
import { IPC_KV_BYTES, IPC_KV_SLOTS, KvStorage, KvView, unpackScope, validKvBatch, type KvPair } from "./ipc_kv.ts";
export type { KvPair } from "./ipc_kv.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import { fnv1a32 } from "../tier1_core/containers.ts";
import type { CurrentTaskPort } from "../tier1_core/coos.ts";
import {
  PRINTK_IPC_INVALID_OWNERSHIP,
  PRINTK_IPC_MSG_TOO_LARGE,
  PRINTK_IPC_RBAC_DENIED,
  PRINTK_IPC_UNKNOWN_URI,
  PRINTK_LEVEL_ERROR,
  PRINTK_LEVEL_WARN,
  type PrintkEventSink,
} from "../tier1_core/printk.ts";
import {
  err,
  FB_TASK_ID_FLIGHT,
  ok,
  type ChannelId,
  type CurrentTaskInfo,
  type Result,
  type SecurityRole,
  type TaskId,
} from "../tier1_core/types.ts";
import type { IpcMemory, SharedLoan } from "./memory.ts";

/**
 * Tier 1 Interface IPC Router
 * (aligned with docs/components/tier1_interface/wit/ipc_router_contract.wit
 *  and csp_handoff_model.py).
 */
export const IPC_RESPONSE_PENDING = 0xffffffff;

export interface IpcMessage {
  readonly senderId: TaskId;
  readonly channel?: ChannelId;
  responseCode: number;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly entries: KvView;
  readonly recoveredHandles?: readonly (number | undefined)[];
}

/**
 * B-25: Owned 64-byte shared_block wrapper for IPC message bodies.
 * Tracks ownership strictly through caller authority tokens (zero raw unguarded access).
 */
export class SharedBlockPool {
  private readonly backing: Uint8Array;
  private readonly freeSlots: number[];
  private readonly liveBlocks: (SharedBlock | undefined)[];
  private readonly slotSenders: (TaskId | undefined)[];
  private readonly canReclaim: (SharedBlock | undefined)[];

  constructor(maxBlocks: number) {
    const cap = Math.max(0, maxBlocks);
    this.backing = new Uint8Array(cap * IPC_KV_BYTES);
    this.freeSlots = [];
    this.liveBlocks = new Array<SharedBlock | undefined>(cap).fill(undefined);
    this.slotSenders = new Array<TaskId | undefined>(cap).fill(undefined);
    this.canReclaim = new Array<SharedBlock | undefined>(cap).fill(undefined);
    for (let i = maxBlocks - 1; i >= 0; i -= 1) this.freeSlots.push(i);
  }

  get available(): number {
    return this.freeSlots.length;
  }

  markReclaimable(block: SharedBlock): void {
    const idx = this.liveBlocks.indexOf(block);
    if (idx >= 0) this.canReclaim[idx] = block;
  }

  releaseBySender(senderId: TaskId): void {
    for (let i = 0; i < this.canReclaim.length; i += 1) {
      const blk = this.canReclaim[i];
      if (blk !== undefined && this.slotSenders[i] === senderId) {
        this.canReclaim[i] = undefined;
        blk.release();
      }
    }
  }

  acquire(ownerGuard?: () => boolean, senderId?: TaskId): SharedBlock | null {
    let slot = this.freeSlots.pop();
    if (slot === undefined && senderId !== undefined) {
      // Only reclaim a replied block belonging to the SAME sender so unread replies of other tasks are never lost.
      const idx = this.canReclaim.findIndex((b, i) => b !== undefined && this.slotSenders[i] === senderId);
      if (idx >= 0) {
        const old = this.canReclaim[idx]!;
        this.canReclaim[idx] = undefined;
        old.release();
        slot = this.freeSlots.pop();
      }
    }
    if (slot === undefined) return null;
    const off = slot * IPC_KV_BYTES;
    const view = this.backing.subarray(off, off + IPC_KV_BYTES);
    view.fill(0);
    const blk = new SharedBlock(view, ownerGuard, () => {
      this.canReclaim[slot!] = undefined;
      this.liveBlocks[slot!] = undefined;
      this.slotSenders[slot!] = undefined;
      view.fill(0);
      this.freeSlots.push(slot!);
    });
    this.liveBlocks[slot] = blk;
    this.slotSenders[slot] = senderId;
    return blk;
  }
}

export class SharedBlock {
  readonly bytes: Uint8Array;
  private ownerGuard?: () => boolean;
  private readonly onRelease?: () => void;
  private active = true;

  constructor(storage: number | Uint8Array = 64, ownerGuard?: () => boolean, onRelease?: () => void) {
    this.bytes = typeof storage === "number" ? new Uint8Array(storage) : storage;
    this.ownerGuard = ownerGuard;
    this.onRelease = onRelease;
  }

  get isActive(): boolean { return this.active; }

  transferTo(nextOwner: () => boolean): void {
    assert.ok(this.active, "SharedBlock already released");
    this.ownerGuard = nextOwner;
  }

  accessBytes(): Uint8Array {
    assert.ok(this.active && (!this.ownerGuard || this.ownerGuard()), "No SharedBlock ownership");
    return this.bytes;
  }

  release(): void {
    if (!this.active) return;
    this.active = false;
    this.ownerGuard = undefined;
    if (this.onRelease) this.onRelease();
    else this.bytes.fill(0);
  }
}

// The same message crosses the host boundary and returns on reply. Only
// this module can reach its block, transfer records and lifecycle methods.
let stateOf: (message: RequestMessage) => RequestState;

class RequestMessage implements IpcMessage {
  readonly senderId: TaskId;
  readonly channel: ChannelId;
  responseCode = IPC_RESPONSE_PENDING;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly #state: RequestState;

  static {
    stateOf = message => message.#state;
  }

  constructor(senderId: TaskId, channel: ChannelId, state: RequestState) {
    this.senderId = senderId;
    this.channel = channel;
    this.#state = state;
  }

  get recoveredHandles(): readonly (number | undefined)[] | undefined {
    return this.cancelled ? this.#state.loans.map(loan => loan.returnedHandle) : undefined;
  }

  get entries(): KvView {
    return this.#state.entries;
  }
}

class RequestState {
  readonly message: RequestMessage;
  readonly handles: number[];
  loans: readonly SharedLoan[] = [];
  #finish?: (success: boolean) => void;
  readonly block: SharedBlock;
  readonly #storage: KvStorage;
  readonly #sender: () => boolean;
  #owner?: () => boolean;

  constructor(senderId: TaskId, channel: ChannelId, entries: readonly KvPair[], handles: number[], sender: () => boolean, block: SharedBlock) {
    this.message = new RequestMessage(senderId, channel, this);
    this.handles = handles;
    this.#sender = sender;
    this.block = block;
    this.#storage = new KvStorage(this.block.bytes);
    this.#storage.write(entries);
  }

  admit(begin: BeginRequest): void {
    let active = true;
    try {
      this.#finish = begin(this.message, new KvView(() => {
        assert.ok(active, "Expired IPC admission");
        return this.#storage;
      }));
    } finally {
      active = false;
    }
  }

  #finishRequest(success: boolean): void {
    const finish = this.#finish;
    this.#finish = undefined;
    finish?.(success);
  }

  cancel(): void {
    this.message.cancelled = true;
    this.#finishRequest(false);
  }

  grant(receiver: () => boolean): void {
    this.#owner = receiver;
    this.block.transferTo(receiver);
  }

  returnToSender(responseCode: number): void {
    this.#finishRequest(responseCode === 0);
    this.message.responseCode = responseCode;
    this.#owner = this.#sender;
    this.block.transferTo(this.#sender);
  }

  replaceHandle(index: number, newHandle: number): void {
    const oldHandle = this.handles[index]!;
    this.handles[index] = newHandle;
    this.#storage.replaceResourceHandle(oldHandle, newHandle);
  }

  writeCheckedReply(rows: readonly KvPair[]): void {
    this.#storage.write(rows);
  }

  returnHandle(oldHandle: number, next: number): void {
    const index = this.handles.indexOf(oldHandle);
    if (index >= 0) this.handles[index] = next;
    this.#storage.replaceResourceHandle(oldHandle, next);
  }

  get entries(): KvView {
    const owner = this.#owner;
    assert.ok(owner && owner() && !this.message.cancelled, "No IPC ownership");
    return new KvView(() => {
      assert.ok(!this.message.cancelled && this.#owner === owner && owner(), "Expired IPC borrow");
      return this.#storage;
    });
  }
}

export type IpcStatus =
  | "err_busy"
  | "success"
  | "err_not_found"
  | "err_permission_denied"
  | "err_message_too_large"
  | "err_invalid_ownership"
  | "err_invalid_response";

// A service may guard its own resources from admission through reply or
// cancellation. The router never interprets device commands (TEST-HAL-28).
export type RequestFields = Pick<KvView, "find" | "length">;
type BeginRequest = (request: IpcMessage, entries: RequestFields) => ((success: boolean) => void) | undefined;

export interface IpcEndpoint {
  readonly uri: string;
  readonly role: SecurityRole;
  readonly channel: ChannelId;
}

export interface ServiceRoute extends IpcEndpoint {
  readonly begin?: BeginRequest;
  readonly published?: () => boolean;
}

export type RbacPolicy = (senderRole: SecurityRole, targetRole: SecurityRole) => boolean;

const ROLES: readonly SecurityRole[] = [
  "runtime", "core_service", "debugger", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer", "hal_i2c", "hal_spi",
];

export const DEFAULT_RBAC_POLICY: RbacPolicy = (sender, target) => {
  if (sender === "runtime" || sender === "debugger") return target === "core_service" || target.startsWith("hal_");
  return sender === "core_service" && target.startsWith("hal_");
};

export function createRbacPolicyFromConfig(config: SystemConfig): RbacPolicy {
  const matrix = config.routerRoleMatrix.map(({ sender, target }) => ({ sender, target }));
  if (matrix.length === 0) return DEFAULT_RBAC_POLICY;
  return (sender, target) => matrix.some((e) => e.sender === sender && e.target === target);
}

function roleCode(role: SecurityRole | undefined): number {
  return role === undefined ? 0xffffffff : ROLES.indexOf(role) >>> 0;
}

/** Validate and snapshot both directions once. Each channel references the same frozen record. */
function compileRoutes(config: SystemConfig, input: readonly ServiceRoute[], rbac: RbacPolicy) {
  assert.ok(input.length <= config.maxRouterServices, "Insufficient IPC routes");
  const byChannel = new Array<ServiceRoute | undefined>(config.maxChannels).fill(undefined);
  const routes = input.map(route => Object.freeze({ ...route }))
    .sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0);
  for (const [i, route] of routes.entries()) {
    const { uri, role, channel } = route;
    assert.ok(i === 0 || routes[i - 1]!.uri !== uri, "Duplicate service URI: " + uri);
    assert.ok(Number.isInteger(channel) && channel >= 0 && channel < config.maxChannels &&
      !config.reservedChannels.includes(channel), "Invalid IPC channel: " + channel);
    assert.ok(!byChannel[channel], "Duplicate IPC channel: " + channel);
    assert.ok(ROLES.includes(role) && ROLES.some(sender => rbac(sender, role)), "No permitted sender: " + uri);
    byChannel[channel] = route;
  }
  return { routes: Object.freeze(routes), byChannel: Object.freeze(byChannel) };
}

export class IpcRouter {
  private readonly config: SystemConfig;
  private readonly taskPort: CurrentTaskPort;
  readonly #memory: IpcMemory;
  private readonly rbac: RbacPolicy;
  private readonly printk?: PrintkEventSink;
  private readonly blockPool: SharedBlockPool;
  readonly #routes: readonly ServiceRoute[];
  readonly #byChannel: readonly (ServiceRoute | undefined)[];

  cancelUndelivered(uri: string): void {
    const route = this.findRoute(uri);
    if (route) this.taskPort.cancelUndelivered(route.channel);
  }

  hasIncomingRequest(uri: string): boolean {
    const route = this.findRoute(uri);
    return route !== undefined && this.taskPort.hasRequest(route.channel);
  }

  constructor(
    config: SystemConfig,
    taskPort: CurrentTaskPort,
    memory: IpcMemory,
    printk?: PrintkEventSink,
    input: readonly ServiceRoute[] = [],
  ) {
    this.config = config;
    this.taskPort = taskPort;
    this.#memory = memory;
    this.rbac = createRbacPolicyFromConfig(config);
    this.printk = printk;
    this.blockPool = new SharedBlockPool(config.maxShmBlocks);
    const { routes, byChannel } = compileRoutes(config, input, this.rbac);
    this.#routes = routes;
    this.#byChannel = byChannel;
  }

  get availableMessageBlocks(): number {
    return this.blockPool.available;
  }

  private emitDiag(level: number, eventId: number, a0 = 0, a1 = 0): void {
    this.printk?.writeEvent(level, eventId, a0, a1);
  }

  private findRoute(uri: string): ServiceRoute | undefined {
    let lo = 0, hi = this.#routes.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const route = this.#routes[mid]!;
      if (route.uri === uri) return route;
      if (route.uri < uri) lo = mid + 1;
      else hi = mid;
    }
    return undefined;
  }

  assertGuestReceiver(uri: string, role: SecurityRole): void {
    const route = this.findRoute(uri);
    assert.ok(route?.role === role,
      "Guest receiver requires a matching service route");
  }

  lookupService(uri: string): Result<ChannelId, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return err("err_permission_denied");
    }
    const route = this.findRoute(uri);
    if (!route || route.published?.() === false) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, fnv1a32(uri));
      return err("err_not_found");
    }
    if (!this.rbac(caller.role, route.role)) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(route.role));
      return err("err_permission_denied");
    }
    return ok(route.channel);
  }

  /**
   * Preflight checks (RBAC, size limit, SHM ownership) run before mutating ownership
   * or entering CSP rendezvous (csp_handoff_model.py).
   */
  private ownedHandles(entries: readonly KvPair[], owner: TaskId): number[] | null {
    const handles = entries.filter((e) => unpackScope(e.typeScope).kind === 2).map((e) => e.value);
    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i]!;
      const packedId = handle >>> 16;
      const liveId = this.#memory.readSharedLoanId(handle);
      // A bare internal slot and its packed selector refer to one allocation.
      if (handles.findIndex(h => (h & 0xffff) === (handle & 0xffff)) !== i) return null;
      if (this.#memory.readSharedOwner(handle) !== owner) return null;
      if (packedId !== 0 && liveId !== packedId) return null;
    }
    return handles;
  }

  sendMessage(channel: ChannelId, entries: readonly KvPair[]): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return err("err_permission_denied");
    }
    const route = this.#byChannel[channel];
    if (!route) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, channel >>> 0);
      return err("err_not_found");
    }
    if (!this.rbac(caller.role, route.role)) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(route.role));
      return err("err_permission_denied");
    }
    if (route.published?.() === false) return err("err_not_found");
    if (this.taskPort.hasRequest(channel)) return err("err_busy");
    if (entries.length > IPC_KV_SLOTS) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, entries.length, IPC_KV_SLOTS);
      return err("err_message_too_large");
    }

    assert.ok(validKvBatch(entries), "Invalid IPC KV batch");
    const shmHandles = this.ownedHandles(entries, caller.id);
    if (!shmHandles) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 1, 1);
      return err("err_invalid_ownership");
    }
    const block = this.blockPool.acquire(this.taskPort.currentOwner(), caller.id);
    if (!block) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, 1, this.config.maxShmBlocks);
      return err("err_message_too_large");
    }
    const state = new RequestState(caller.id, channel, entries, shmHandles, this.taskPort.currentOwner(), block);
    const msg = state.message;
    this.taskPort.cspRequest(channel, msg, () => {
      if (route.begin) state.admit(route.begin);
      const loans = shmHandles.map(handle => this.#memory.sendSharedIpc(handle));
      state.loans = loans;
      return (senderAlive, receiver) => {
        state.cancel();
        for (const { recover } of loans) {
          if (!recover(senderAlive, receiver)) msg.recoveryFailed = true;
        }
        block.release();
      };
    });
    return ok(msg);
  }

  private collectReceivableChannels(caller: CurrentTaskInfo, channel?: ChannelId): ChannelId[] {
    const binding = caller.serviceUri;
    if (binding === undefined) return [];
    const channels: ChannelId[] = [];
    // Only management-bound endpoints can grant receive authority. A channel
    // supplied by a host adapter can narrow that set, never expand it.
    for (const uri of typeof binding === "string" ? [binding] : binding) {
      const route = this.findRoute(uri);
      if (!route || route.role !== caller.role) continue;
      assert.ok(!this.taskPort.ownsDeliveredRequest(route.channel), "IPC receive before reply");
      if (route.published?.() === false || (channel !== undefined && channel !== route.channel)) continue;
      channels.push(route.channel);
    }
    return channels;
  }

  receiveMessage(channel?: ChannelId): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return err("err_permission_denied");
    }
    const channels = this.collectReceivableChannels(caller, channel);
    if (!channels.length) {
      const targetRole = channel === undefined ? undefined : this.#byChannel[channel]?.role;
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(targetRole));
      return err("err_permission_denied");
    }
    const delivered = this.taskPort.cspSelect<IpcMessage>(channels);
    if (delivered.action === "block" && !delivered.payload) return err("err_not_found");
    return this.#grantRequest(delivered.payload);
  }

  #grantRequest(payload: IpcMessage | undefined): Result<IpcMessage, IpcStatus> {
    if (!payload) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, 0);
      return err("err_not_found");
    }
    const msg = payload;
    if (!(msg instanceof RequestMessage) || !this.taskPort.ownsDeliveredRequest(msg.channel, msg)) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 3, 2);
      return err("err_invalid_ownership");
    }
    const state = stateOf(msg);
    const { handles, loans } = state;
    if (loans.some(loan => !loan.isCurrent()) ||
        handles.some(h => this.#memory.readSharedOwner(h) !== FB_TASK_ID_FLIGHT)) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 2, 2);
      return err("err_invalid_ownership");
    }
    for (let i = 0; i < handles.length; i += 1) {
      state.replaceHandle(i, loans[i]!.grant());
    }
    state.grant(this.taskPort.currentOwner());
    return ok(msg);
  }

  replyMessage(message: IpcMessage, responseCode: number, additions: readonly KvPair[] = []): IpcStatus {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return "err_permission_denied";
    }
    if (responseCode === IPC_RESPONSE_PENDING) {
      return "err_invalid_response";
    }
    if (!(message instanceof RequestMessage)) return "err_invalid_response";
    // COOS verifies both TCB identities and this exact request. Use the
    // same sender for every grant, including resources added in the reply.
    const reply = this.taskPort.replyCommit(message.channel, message);
    if (!reply || reply.senderId !== message.senderId) return "err_invalid_response";
    const state = stateOf(message);
    // GOTCHA-IPC-01: response entries may include resources added by the receiver.
    const count = message.entries.length + additions.length;
    if (count > IPC_KV_SLOTS) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, count, IPC_KV_SLOTS);
      return "err_message_too_large";
    }
    const rows = [...message.entries, ...additions];
    if (!validKvBatch(rows)) return "err_invalid_response";
    const handles = this.ownedHandles(rows, caller.id);
    if (!handles || state.loans.some(loan => !loan.isCurrent()) ||
        state.handles.some(h => !handles.some((rh) => (rh & 0xffff) === (h & 0xffff) && rh === h))) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 4, 3);
      return "err_invalid_ownership";
    }
    if (additions.length) state.writeCheckedReply(rows);
    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i]!;
      const returned = this.#memory.replySharedIpc(handle, reply.senderId);
      state.returnHandle(handle, returned);
    }
    state.returnToSender(responseCode);
    this.blockPool.markReclaimable(state.block);
    reply.commit();
    return "success";
  }

  /** Release the static SharedBlock backing a completed IPC message back to the pool. */
  releaseMessage(message: IpcMessage): void {
    if (message instanceof RequestMessage) {
      stateOf(message).block.release();
    }
  }

  /** Reclaim replied SharedBlocks still owned by a terminated sender task. */
  reclaimTaskBlocks(taskId: TaskId): void {
    this.blockPool.releaseBySender(taskId);
  }
}

/**
 * B-26: Thin typed service facade over IpcRouter (`ipc_router.md` §5.3).
 */
export class ServiceFacade {
  private readonly router: IpcRouter;

  constructor(router: IpcRouter) {
    this.router = router;
  }

  lookup(uri: string): Result<ChannelId, IpcStatus> {
    return this.router.lookupService(uri);
  }

  call(uri: string, entries: readonly KvPair[]): Result<IpcMessage, IpcStatus> {
    const ch = this.router.lookupService(uri);
    if (!ch.ok) return ch;
    return this.router.sendMessage(ch.value, entries);
  }

  receive(channel?: ChannelId): Result<IpcMessage, IpcStatus> {
    return this.router.receiveMessage(channel);
  }

  reply(message: IpcMessage, responseCode: number): IpcStatus {
    return this.router.replyMessage(message, responseCode);
  }
}
