import assert from "node:assert/strict";
import { KvStorage, KvView, unpackScope, type KvPair } from "./ipc_kv.ts";
export type { KvPair } from "./ipc_kv.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import { fnv1a32, MutableFlatMapStorage } from "../tier1_core/containers.ts";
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
  type Result,
  type SecurityRole,
  type TaskId,
} from "../tier1_core/types.ts";
import type { MemoryContract, SharedLoan } from "./memory.ts";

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
}

/**
 * B-25: Owned 64-byte shared_block wrapper for IPC message bodies.
 * Tracks ownership strictly through caller authority tokens (zero raw unguarded access).
 */
export class SharedBlockPool {
  private readonly backing: Uint8Array;
  private readonly blockBytes: number;
  private readonly freeSlots: number[];
  private readonly liveBlocks: (SharedBlock | undefined)[];
  private readonly slotSenders: (TaskId | undefined)[];
  private readonly canReclaim: (SharedBlock | undefined)[];

  constructor(maxBlocks: number, blockBytes = 64) {
    this.blockBytes = blockBytes;
    const cap = Math.max(0, maxBlocks);
    this.backing = new Uint8Array(cap * blockBytes);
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
    const off = slot * this.blockBytes;
    const view = this.backing.subarray(off, off + this.blockBytes);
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

// The scheduler holds this object until reply or cancellation. Keep the
// original grant list independent of the mutable response entries.
class RequestMessage implements IpcMessage {
  readonly senderId: TaskId;
  readonly channel: ChannelId;
  responseCode = IPC_RESPONSE_PENDING;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly handles: number[];
  loans: readonly SharedLoan[] = [];
  readonly block: SharedBlock;
  readonly #storage: KvStorage;
  readonly #sender: () => boolean;
  #owner?: () => boolean;

  constructor(senderId: TaskId, channel: ChannelId, entries: readonly KvPair[], handles: number[], sender: () => boolean, block: SharedBlock) {
    this.senderId = senderId;
    this.channel = channel;
    this.#sender = sender;
    this.block = block;
    this.#storage = new KvStorage(this.block.bytes);
    this.#storage.write(entries);
    this.handles = handles;
  }

  grant(receiver: () => boolean): void {
    this.#owner = receiver;
    this.block.transferTo(receiver);
  }

  returnToSender(): void {
    this.#owner = this.#sender;
    this.block.transferTo(this.#sender);
  }

  replaceHandle(index: number, newHandle: number): void {
    const oldHandle = this.handles[index]!;
    this.handles[index] = newHandle;
    this.#storage.replaceResourceHandle(oldHandle, newHandle);
  }

  get entries(): KvView {
    const owner = this.#owner;
    assert.ok(owner && owner() && !this.cancelled, "No IPC ownership");
    return new KvView(() => {
      assert.ok(!this.cancelled && this.#owner === owner && owner(), "Expired IPC borrow");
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

interface ServiceRoute {
  readonly published?: (() => boolean) | undefined;
  readonly uri: string;
  readonly serviceRole: SecurityRole;
  readonly channels: readonly ChannelId[];
  readonly dedicated?: boolean;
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
  const matrix = config.routerRoleMatrix;
  if (matrix.length === 0) return DEFAULT_RBAC_POLICY;
  return (sender, target) => matrix.some((e) => e.sender === sender && e.target === target);
}

interface Edge {
  readonly sender: SecurityRole;
  readonly route: ServiceRoute;
}

function roleCode(role: SecurityRole | undefined): number {
  return role === undefined ? 0xffffffff : ROLES.indexOf(role) >>> 0;
}

export class IpcRouter {
  private readonly config: SystemConfig;
  private readonly taskPort: CurrentTaskPort;
  private readonly memory: MemoryContract;
  private readonly rbac: RbacPolicy;
  private readonly printk?: PrintkEventSink;
  private readonly blockPool: SharedBlockPool;
  private readonly routeIndex: MutableFlatMapStorage<ServiceRoute[]>;
  private routeCount = 0;
  // Resolve the manager binding once, when building the static route.
  publicationFor?: (uri: string) => (() => boolean) | undefined;

  cancelUndelivered(uri: string): void {
    const route = this.findRoute(uri);
    if (route) for (const channel of route.channels) this.taskPort.cancelUndelivered(channel);
  }

  hasIncomingRequest(uri: string): boolean {
    const route = this.findRoute(uri);
    return route?.channels.some(id => this.taskPort.hasRequest(id)) ?? false;
  }
  private readonly edges: (Edge | undefined)[];

  constructor(
    config: SystemConfig,
    taskPort: CurrentTaskPort,
    memory: MemoryContract,
    rbac: RbacPolicy = createRbacPolicyFromConfig(config),
    printk?: PrintkEventSink,
  ) {
    this.config = config;
    this.taskPort = taskPort;
    this.memory = memory;
    this.rbac = rbac;
    this.printk = printk;
    this.blockPool = new SharedBlockPool(config.maxShmBlocks, 64);
    this.routeIndex = new MutableFlatMapStorage<ServiceRoute[]>(config.maxRouterServices);
    this.edges = new Array<Edge | undefined>(config.maxChannels).fill(undefined);
  }

  get availableMessageBlocks(): number {
    return this.blockPool.available;
  }

  private emitDiag(level: number, eventId: number, a0 = 0, a1 = 0): void {
    this.printk?.writeEvent(level, eventId, a0, a1);
  }

  private findRoute(uri: string): ServiceRoute | undefined {
    const bucket = this.routeIndex.find(fnv1a32(uri));
    if (!bucket) return undefined;
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i]!.uri === uri) return bucket[i];
    }
    return undefined;
  }

  private planChannels(channel: ChannelId, count: number): ChannelId[] {
    // Preserve the supplied primary channel and reserve the remaining edges
    // before exposing the URI. Registration never reallocates a live edge.
    const channels = [channel];
    for (let i = this.edges.length - 1; i >= 0 && channels.length < count; i--) {
      if (i !== channel && !this.edges[i]) channels.push(i);
    }
    return channels;
  }

  registerService(uri: string, serviceRole: SecurityRole, channel: ChannelId, dedicated = false): IpcStatus {
    if (!Number.isInteger(channel) || channel < 0 || channel >= this.edges.length) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, channel >>> 0);
      return "err_not_found";
    }
    const existing = this.findRoute(uri);
    if (existing) {
      if (existing.serviceRole === serviceRole && existing.channels[0] === channel) return "success";
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(existing.serviceRole), roleCode(serviceRole));
      return "err_permission_denied";
    }
    if (this.edges[channel]) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(this.edges[channel]!.route.serviceRole), roleCode(serviceRole));
      return "err_permission_denied";
    }
    const senders = ROLES.filter(role => this.rbac(role, serviceRole));
    if (!senders.length) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, roleCode(serviceRole));
      return "err_permission_denied";
    }
    const channels = this.planChannels(channel, senders.length);
    if (this.routeCount >= this.config.maxRouterServices || channels.length !== senders.length) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, this.routeCount + 1, this.config.maxRouterServices);
      return "err_message_too_large";
    }
    const route: ServiceRoute = { uri, serviceRole, channels, dedicated, published: this.publicationFor?.(uri) };
    const key = fnv1a32(uri);
    const bucket = this.routeIndex.find(key);
    if (bucket) bucket.push(route);
    else if (!this.routeIndex.insert(key, [route])) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, this.routeCount + 1, this.config.maxRouterServices);
      return "err_message_too_large";
    }
    channels.forEach((id, index) => { this.edges[id] = { sender: senders[index]!, route }; });
    this.routeCount++;
    return "success";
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
    if (!this.rbac(caller.role, route.serviceRole)) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(route.serviceRole));
      return err("err_permission_denied");
    }
    const channel = route.channels.find(id => this.edges[id]?.sender === caller.role);
    if (channel === undefined) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(route.serviceRole));
      return err("err_permission_denied");
    }
    return ok(channel);
  }

  /**
   * Preflight checks (RBAC, size limit, SHM ownership) run before mutating ownership
   * or entering CSP rendezvous (csp_handoff_model.py).
   */
  private ownedHandles(entries: readonly KvPair[], owner: TaskId): number[] | null {
    const handles = entries.filter((e) => unpackScope(e.typeScope).kind === 2).map((e) => e.value);
    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i]!;
      const packedGen = handle >>> 16;
      const liveGen = this.memory.readSharedGeneration(handle);
      if (handles.indexOf(handle) !== i || this.memory.readSharedOwner(handle) !== owner) return null;
      if (packedGen !== 0 && (liveGen === null || (liveGen & 0xffff) !== packedGen)) return null;
    }
    return handles;
  }

  sendMessage(channel: ChannelId, entries: readonly KvPair[]): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return err("err_permission_denied");
    }
    const edge = this.edges[channel];
    if (!edge) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, channel >>> 0);
      return err("err_not_found");
    }
    if (edge.sender !== caller.role || !this.rbac(caller.role, edge.route.serviceRole)) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(edge.route.serviceRole));
      return err("err_permission_denied");
    }
    if (edge.route.published?.() === false) return err("err_not_found");
    // Role-specific TS edges share one destination until reply or cancellation.
    for (const id of edge.route.channels) {
      if (this.taskPort.hasRequest(id)) return err("err_busy");
    }
    const maxSend = Math.min(8, this.config.maxKvPairsPerMessage);
    if (entries.length > maxSend) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, entries.length, maxSend);
      return err("err_message_too_large");
    }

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
    const msg = new RequestMessage(caller.id, channel, entries, shmHandles, this.taskPort.currentOwner(), block);
    this.taskPort.cspRequest(channel, msg, () => {
      msg.loans = shmHandles.map((handle) => this.memory.lendShared(caller.id, handle));
      return (senderAlive, receiver) => {
        msg.cancelled = true;
        for (const { recover } of msg.loans) {
          if (!recover(senderAlive, receiver)) msg.recoveryFailed = true;
        }
        msg.block.release();
      };
    });
    return ok(msg);
  }

  private collectReceivableChannels(caller: { readonly role: SecurityRole; readonly serviceUri?: string }, channel?: ChannelId): ChannelId[] {
    const channels: ChannelId[] = [];
    for (let id = 0; id < this.edges.length; id++) {
      // Check all edges of this receiver before select publishes any waiter.
      assert.ok(!this.taskPort.ownsDeliveredRequest(id), "IPC receive before reply");
      if (channel !== undefined && channel !== id) continue;
      const edge = this.edges[id];
      if (!edge || edge.route.serviceRole !== caller.role) continue;
      if (caller.serviceUri !== undefined && edge.route.uri !== caller.serviceUri) continue;
      if (caller.serviceUri === undefined && channel === undefined && edge.route.dedicated) continue;
      if (this.rbac(edge.sender, caller.role)) channels.push(id);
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
      const targetRole = channel === undefined ? undefined : this.edges[channel]?.route.serviceRole;
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, roleCode(caller.role), roleCode(targetRole));
      return err("err_permission_denied");
    }
    const delivered = this.taskPort.cspSelect<IpcMessage>(channels);
    if (delivered.action === "block" && !delivered.payload) return err("err_not_found");
    return this.grantRequest(caller.id, delivered.payload);
  }

  private grantRequest(receiver: TaskId, payload: IpcMessage | undefined): Result<IpcMessage, IpcStatus> {
    if (!payload) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_UNKNOWN_URI, 0);
      return err("err_not_found");
    }
    const msg = payload;
    if (!(msg instanceof RequestMessage) || msg.loans.some(loan => !loan.isCurrent()) ||
        msg.handles.some(h => this.memory.readSharedOwner(h) !== FB_TASK_ID_FLIGHT)) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 2, 2);
      return err("err_invalid_ownership");
    }
    for (let i = 0; i < msg.handles.length; i += 1) {
      const granted = this.memory.grantShared(receiver, msg.handles[i]!);
      if (!granted.ok) {
        this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 3, 2);
        return err("err_invalid_ownership");
      }
      msg.replaceHandle(i, granted.value.handle);
    }
    msg.grant(this.taskPort.currentOwner());
    return ok(msg);
  }

  replyMessage(message: IpcMessage, responseCode: number): IpcStatus {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      this.emitDiag(PRINTK_LEVEL_WARN, PRINTK_IPC_RBAC_DENIED, 0xffffffff, 0xffffffff);
      return "err_permission_denied";
    }
    if (responseCode === IPC_RESPONSE_PENDING) {
      return "err_invalid_response";
    }
    const commit = this.taskPort.replyCommit(message.senderId, message);
    if (!commit) return "err_invalid_response";
    // GOTCHA-IPC-01: response entries may include resources added by the receiver.
    if (message.entries.length > this.config.maxKvPairsPerMessage) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_MSG_TOO_LARGE, message.entries.length, this.config.maxKvPairsPerMessage);
      return "err_message_too_large";
    }
    const handles = this.ownedHandles([...message.entries], caller.id);
    if (!handles || !(message instanceof RequestMessage) || message.loans.some(loan => !loan.isCurrent()) ||
        message.handles.some(h => !handles.some((rh) => (rh & 0xffff) === (h & 0xffff) && rh === h))) {
      this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 4, 3);
      return "err_invalid_ownership";
    }
    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i]!;
      const revoked = this.memory.revokeShared(caller.id, handle);
      if (!revoked.ok) {
        this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 5, 3);
        return "err_invalid_ownership";
      }
      const granted = this.memory.grantShared(message.senderId, handle);
      if (!granted.ok) {
        this.emitDiag(PRINTK_LEVEL_ERROR, PRINTK_IPC_INVALID_OWNERSHIP, 3, 3);
        return "err_invalid_ownership";
      }
      const idx = message.handles.indexOf(handle);
      if (idx >= 0) message.replaceHandle(idx, granted.value.handle);
    }
    message.responseCode = responseCode;
    message.returnToSender();
    this.blockPool.markReclaimable(message.block);
    commit();
    return "success";
  }

  /** Release the static SharedBlock backing a completed IPC message back to the pool. */
  releaseMessage(message: IpcMessage): void {
    if (message instanceof RequestMessage) {
      message.block.release();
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

  register(uri: string, role: SecurityRole, channel: ChannelId): IpcStatus {
    return this.router.registerService(uri, role, channel);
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
