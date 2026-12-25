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

export interface KvPair {
  readonly typeScope: number;
  readonly keyId: number;
  readonly value: number;
  readonly isShmHandle?: boolean;
}

export interface IpcMessage {
  readonly senderId: TaskId;
  responseCode: number;
  cancelled?: boolean;
  recoveryFailed?: boolean;
  readonly entries: KvPair[];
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
  readonly entries: KvPair[];

  constructor(senderId: TaskId, entries: readonly KvPair[], handles: readonly number[]) {
    this.senderId = senderId;
    this.entries = entries.map(entry => ({ ...entry }));
    this.handles = handles;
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
  readonly channel: ChannelId;
}

export type RbacPolicy = (senderRole: SecurityRole, targetRole: SecurityRole) => boolean;

export const DEFAULT_RBAC_POLICY: RbacPolicy = (sender, target) => {
  if (sender === "core_service" || sender === "debugger") return true;
  if (sender === "runtime") {
    return (
      target === "core_service" ||
      target === "hal_uart" ||
      target === "hal_stdout" ||
      target === "hal_gpio" ||
      target === "hal_timer" ||
      target === "hal_i2c" ||
      target === "hal_spi"
    );
  }
  return sender === target;
};

export class IpcRouter {
  private readonly config: SystemConfig;
  private readonly taskPort: CurrentTaskPort;
  private readonly memory: MemoryContract;
  private readonly rbac: RbacPolicy;
  private readonly routeIndex: MutableFlatMapStorage<ServiceRoute[]>;
  private routeCount = 0;
  private readonly channelRoles: (SecurityRole | undefined)[];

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
    this.channelRoles = new Array<SecurityRole | undefined>(config.maxChannels).fill(undefined);
  }

  private findRoute(uri: string): ServiceRoute | undefined {
    const bucket = this.routeIndex.find(fnv1a32(uri));
    if (!bucket) return undefined;
    for (let i = 0; i < bucket.length; i += 1) {
      if (bucket[i]!.uri === uri) return bucket[i];
    }
    return undefined;
  }

  registerService(uri: string, serviceRole: SecurityRole, channel: ChannelId): IpcStatus {
    if (channel < 0 || channel >= this.config.maxChannels) {
      return "err_not_found";
    }
    const key = fnv1a32(uri);
    const bucket = this.routeIndex.find(key);
    if (bucket) {
      for (let i = 0; i < bucket.length; i += 1) {
        if (bucket[i]!.uri === uri) {
          bucket[i] = { uri, serviceRole, channel };
          this.channelRoles[channel] = serviceRole;
          return "success";
        }
      }
      if (this.routeCount >= this.config.maxRouterServices) return "err_message_too_large";
      bucket.push({ uri, serviceRole, channel });
      this.routeCount += 1;
      this.channelRoles[channel] = serviceRole;
      return "success";
    }
    if (this.routeCount >= this.config.maxRouterServices) {
      return "err_message_too_large";
    }
    if (!this.routeIndex.insert(key, [{ uri, serviceRole, channel }])) {
      return "err_message_too_large";
    }
    this.routeCount += 1;
    this.channelRoles[channel] = serviceRole;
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
    return ok(route.channel);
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
    const targetRole = this.channelRoles[channel];
    if (targetRole === undefined) {
      return err("err_not_found");
    }
    if (!this.rbac(caller.role, targetRole)) {
      return err("err_permission_denied");
    }
    if (entries.length > this.config.maxKvPairsPerMessage) {
      return err("err_message_too_large");
    }

    const shmHandles = this.ownedHandles(entries, caller.id);
    if (!shmHandles) return err("err_invalid_ownership");
    const msg = new RequestMessage(caller.id, entries, shmHandles);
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

  receiveMessage(channel: ChannelId): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller || this.channelRoles[channel] !== caller.role) {
      return err("err_permission_denied");
    }
    const delivered = this.taskPort.cspRecv<IpcMessage>(channel);
    if (!delivered.payload) {
      return err("err_not_found");
    }
    const msg = delivered.payload;
    if (!(msg instanceof RequestMessage) || msg.loans.some(loan => !loan.isCurrent()) ||
        msg.handles.some(h => this.memory.readSharedOwner(h) !== 0)) {
      return err("err_invalid_ownership");
    }
    for (const handle of msg.handles) {
      const granted = this.memory.grantShared(caller.id, handle);
      if (!granted.ok) return err("err_invalid_ownership");
    }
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
    const handles = this.ownedHandles(message.entries, caller.id);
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
    commit();
    return "success";
  }
}
