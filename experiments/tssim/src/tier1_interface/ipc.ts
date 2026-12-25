import assert from "node:assert/strict";
import { KvStorage, KvView, type KvPair } from "./ipc_kv.ts";
export type { KvPair } from "./ipc_kv.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import { fnv1a32, MutableFlatMapStorage } from "../tier1_core/containers.ts";
import type { CurrentTaskPort } from "../tier1_core/coos.ts";
import {
  err,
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
  responseCode: number;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly entries: KvView;
}

// The scheduler holds this object until reply or cancellation. Keep the
// original grant list independent of the mutable response entries.
class RequestMessage implements IpcMessage {
  readonly senderId: TaskId;
  responseCode = IPC_RESPONSE_PENDING;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly handles: readonly number[];
  loans: readonly SharedLoan[] = [];
  readonly #storage = new KvStorage(new Uint8Array(64));
  readonly #sender: () => boolean;
  #owner?: () => boolean;

  constructor(senderId: TaskId, entries: readonly KvPair[], handles: readonly number[], sender: () => boolean) {
    this.senderId = senderId;
    this.#sender = sender;
    this.#storage.write(entries);
    this.handles = handles;
  }

  grant(receiver: () => boolean): void { this.#owner = receiver; }
  returnToSender(): void { this.#owner = this.#sender; }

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
  | "success"
  | "err_not_found"
  | "err_permission_denied"
  | "err_message_too_large"
  | "err_invalid_ownership"
  | "err_invalid_response";

interface ServiceRoute {
  readonly uri: string;
  readonly serviceRole: SecurityRole;
  readonly channels: readonly ChannelId[];
}

export type RbacPolicy = (senderRole: SecurityRole, targetRole: SecurityRole) => boolean;

const ROLES: readonly SecurityRole[] = [
  "runtime", "core_service", "debugger", "hal_uart", "hal_stdout", "hal_gpio", "hal_timer", "hal_i2c", "hal_spi",
];

export const DEFAULT_RBAC_POLICY: RbacPolicy = (sender, target) => {
  if (sender === "runtime" || sender === "debugger") return target === "core_service" || target.startsWith("hal_");
  return sender === "core_service" && target.startsWith("hal_");
};

interface Edge {
  readonly sender: SecurityRole;
  readonly route: ServiceRoute;
}

export class IpcRouter {
  private readonly config: SystemConfig;
  private readonly taskPort: CurrentTaskPort;
  private readonly memory: MemoryContract;
  private readonly rbac: RbacPolicy;
  private readonly routeIndex: MutableFlatMapStorage<ServiceRoute[]>;
  private routeCount = 0;
  private readonly edges: (Edge | undefined)[];

  constructor(
    config: SystemConfig,
    taskPort: CurrentTaskPort,
    memory: MemoryContract,
    rbac: RbacPolicy = DEFAULT_RBAC_POLICY,
  ) {
    this.config = config;
    this.taskPort = taskPort;
    this.memory = memory;
    this.rbac = rbac;
    this.routeIndex = new MutableFlatMapStorage<ServiceRoute[]>(config.maxRouterServices);
    this.edges = new Array<Edge | undefined>(config.maxChannels).fill(undefined);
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

  registerService(uri: string, serviceRole: SecurityRole, channel: ChannelId): IpcStatus {
    if (!Number.isInteger(channel) || channel < 0 || channel >= this.edges.length) return "err_not_found";
    const existing = this.findRoute(uri);
    if (existing) {
      return existing.serviceRole === serviceRole && existing.channels[0] === channel ? "success" : "err_permission_denied";
    }
    if (this.edges[channel]) return "err_permission_denied";
    const senders = ROLES.filter(role => this.rbac(role, serviceRole));
    if (!senders.length) return "err_permission_denied";
    const channels = this.planChannels(channel, senders.length);
    if (this.routeCount >= this.config.maxRouterServices || channels.length !== senders.length) {
      return "err_message_too_large";
    }
    const route = { uri, serviceRole, channels };
    const key = fnv1a32(uri);
    const bucket = this.routeIndex.find(key);
    if (bucket) bucket.push(route);
    else if (!this.routeIndex.insert(key, [route])) return "err_message_too_large";
    channels.forEach((id, index) => { this.edges[id] = { sender: senders[index]!, route }; });
    this.routeCount++;
    return "success";
  }

  lookupService(uri: string): Result<ChannelId, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      return err("err_permission_denied");
    }
    const route = this.findRoute(uri);
    if (!route) {
      return err("err_not_found");
    }
    if (!this.rbac(caller.role, route.serviceRole)) {
      return err("err_permission_denied");
    }
    const channel = route.channels.find(id => this.edges[id]?.sender === caller.role);
    return channel === undefined ? err("err_permission_denied") : ok(channel);
  }

  /**
   * Preflight checks (RBAC, size limit, SHM ownership) run before mutating ownership
   * or entering CSP rendezvous (csp_handoff_model.py).
   */
  private ownedHandles(entries: readonly KvPair[], owner: TaskId): number[] | null {
    const handles = entries.filter((e) => e.isShmHandle).map((e) => e.value);
    for (let i = 0; i < handles.length; i += 1) {
      const handle = handles[i]!;
      if (handles.indexOf(handle) !== i || this.memory.readSharedOwner(handle) !== owner) return null;
    }
    return handles;
  }

  sendMessage(channel: ChannelId, entries: readonly KvPair[]): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      return err("err_permission_denied");
    }
    const edge = this.edges[channel];
    if (!edge) {
      return err("err_not_found");
    }
    if (edge.sender !== caller.role || !this.rbac(caller.role, edge.route.serviceRole)) {
      return err("err_permission_denied");
    }
    if (entries.length > Math.min(8, this.config.maxKvPairsPerMessage)) {
      return err("err_message_too_large");
    }

    const shmHandles = this.ownedHandles(entries, caller.id);
    if (!shmHandles) return err("err_invalid_ownership");
    const msg = new RequestMessage(caller.id, entries, shmHandles, this.taskPort.currentOwner());
    this.taskPort.cspRequest(channel, msg, () => {
      msg.loans = shmHandles.map((handle) => this.memory.lendShared(caller.id, handle));
      return (senderAlive, receiver) => {
        msg.cancelled = true;
        for (const { recover } of msg.loans) {
          if (!recover(senderAlive, receiver)) msg.recoveryFailed = true;
        }
      };
    });
    return ok(msg);
  }

  receiveMessage(channel?: ChannelId): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) return err("err_permission_denied");
    const channels: ChannelId[] = [];
    for (let id = 0; id < this.edges.length; id++) {
      if (channel !== undefined && channel !== id) continue;
      const edge = this.edges[id];
      if (!edge || edge.route.serviceRole !== caller.role) continue;
      if (caller.serviceUri !== undefined && edge.route.uri !== caller.serviceUri) continue;
      if (this.rbac(edge.sender, caller.role)) channels.push(id);
    }
    if (!channels.length) return err("err_permission_denied");
    const delivered = this.taskPort.cspSelect<IpcMessage>(channels);
    return this.grantRequest(caller.id, delivered.payload);
  }

  private grantRequest(receiver: TaskId, payload: IpcMessage | undefined): Result<IpcMessage, IpcStatus> {
    if (!payload) {
      return err("err_not_found");
    }
    const msg = payload;
    if (!(msg instanceof RequestMessage) || msg.loans.some(loan => !loan.isCurrent()) ||
        msg.handles.some(h => this.memory.readSharedOwner(h) !== 0)) {
      return err("err_invalid_ownership");
    }
    for (const handle of msg.handles) {
      const granted = this.memory.grantShared(receiver, handle);
      if (!granted.ok) return err("err_invalid_ownership");
    }
    msg.grant(this.taskPort.currentOwner());
    return ok(msg);
  }

  replyMessage(message: IpcMessage, responseCode: number): IpcStatus {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      return "err_permission_denied";
    }
    if (responseCode === IPC_RESPONSE_PENDING) {
      return "err_invalid_response";
    }
    const commit = this.taskPort.replyCommit(message.senderId, message);
    if (!commit) return "err_invalid_response";
    // GOTCHA-IPC-01: response entries may include resources added by the receiver.
    if (message.entries.length > this.config.maxKvPairsPerMessage) return "err_message_too_large";
    const handles = this.ownedHandles([...message.entries], caller.id);
    if (!handles || !(message instanceof RequestMessage) || message.loans.some(loan => !loan.isCurrent()) ||
        message.handles.some(h => !handles.includes(h))) {
      return "err_invalid_ownership";
    }
    for (const handle of handles) {
      const revoked = this.memory.revokeShared(caller.id, handle);
      if (!revoked.ok) return "err_invalid_ownership";
      const granted = this.memory.grantShared(message.senderId, handle);
      if (!granted.ok) return "err_invalid_ownership";
    }
    message.responseCode = responseCode;
    message.returnToSender();
    commit();
    return "success";
  }
}
