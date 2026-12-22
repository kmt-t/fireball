import type { SystemConfig } from "../tier1_core/config.ts";
import type { CurrentTaskPort } from "../tier1_core/coos.ts";
import {
  err,
  ok,
  type ChannelId,
  type Result,
  type SecurityRole,
  type TaskId,
} from "../tier1_core/types.ts";
import type { MemoryContract } from "./memory.ts";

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
  readonly entries: KvPair[];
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
  private readonly routes: (ServiceRoute | undefined)[];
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
    this.routes = new Array<ServiceRoute | undefined>(config.maxRouterServices).fill(undefined);
    this.channelRoles = new Array<SecurityRole | undefined>(config.maxChannels).fill(undefined);
  }

  private findRouteIndex(uri: string): number {
    for (let i = 0; i < this.routeCount; i += 1) {
      if (this.routes[i]?.uri === uri) return i;
    }
    return -1;
  }

  registerService(uri: string, serviceRole: SecurityRole, channel: ChannelId): IpcStatus {
    if (channel < 0 || channel >= this.config.maxChannels) {
      return "err_not_found";
    }
    const existingIdx = this.findRouteIndex(uri);
    if (existingIdx !== -1) {
      this.routes[existingIdx] = { uri, serviceRole, channel };
      this.channelRoles[channel] = serviceRole;
      return "success";
    }
    if (this.routeCount >= this.config.maxRouterServices) {
      return "err_message_too_large";
    }
    this.routes[this.routeCount] = { uri, serviceRole, channel };
    this.routeCount += 1;
    this.channelRoles[channel] = serviceRole;
    return "success";
  }

  lookupService(uri: string): Result<ChannelId, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      return err("err_permission_denied");
    }
    const idx = this.findRouteIndex(uri);
    const route = idx !== -1 ? this.routes[idx] : undefined;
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

    const shmHandles = entries.filter((e) => e.isShmHandle).map((e) => e.value);
    for (const handle of shmHandles) {
      if (this.memory.readSharedOwner(handle) !== caller.id) {
        return err("err_invalid_ownership");
      }
    }
    // Revoke only after all preflight checks pass.
    for (const handle of shmHandles) {
      const revoked = this.memory.revokeShared(caller.id, handle);
      if (!revoked.ok) {
        return err("err_invalid_ownership");
      }
    }

    const msg: IpcMessage = {
      senderId: caller.id,
      responseCode: IPC_RESPONSE_PENDING,
      entries: [...entries],
    };
    this.taskPort.cspSend(channel, msg);
    return ok(msg);
  }

  receiveMessage(channel: ChannelId): Result<IpcMessage, IpcStatus> {
    const caller = this.taskPort.getCurrentTask();
    if (!caller) {
      return err("err_permission_denied");
    }
    const delivered = this.taskPort.cspRecv<IpcMessage>(channel);
    if (!delivered.payload) {
      return err("err_not_found");
    }
    const msg = delivered.payload;
    for (const entry of msg.entries) {
      if (entry.isShmHandle) {
        const granted = this.memory.grantShared(caller.id, entry.value);
        if (!granted.ok) {
          return err("err_invalid_ownership");
        }
      }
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
    for (const entry of message.entries) {
      if (entry.isShmHandle) {
        const revoked = this.memory.revokeShared(caller.id, entry.value);
        if (!revoked.ok) return "err_invalid_ownership";
        const granted = this.memory.grantShared(message.senderId, entry.value);
        if (!granted.ok) return "err_invalid_ownership";
      }
    }
    message.responseCode = responseCode;
    return "success";
  }
}
