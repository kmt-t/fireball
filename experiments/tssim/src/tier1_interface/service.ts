import { err, ok, type RecoveryStrategy, type Result } from "../tier1_core/types.ts";

/**
 * Tier 1 Interface system service lifecycle, fault isolation, self-restart,
 * and retry/restart/panic escalation (system_service.md §4-5).
 */
export type ServiceState = "stopped" | "running" | "faulted" | "restarting" | "panicked";

export type ServiceError = "not_running" | "faulted" | "already_running" | "panicked";

export interface ServicePolicy {
  readonly retryMaxAttempts?: number;
  readonly retryBackoffMs?: number;
  readonly onPanic?: (serviceName: string, lastError: string) => void;
  readonly onEventRestart?: (serviceName: string, reason: string) => void;
}

export interface ServiceLoadDescriptor {
  readonly name: string;
  readonly policy?: ServicePolicy;
  readonly role?: import("../tier1_core/types.ts").SecurityRole;
  readonly step?: (svc: SystemService) => "yield" | "blocked" | "done";
}

export class SystemService {
  readonly name: string;
  readonly retryMaxAttempts: number;
  readonly retryBackoffMs: number;
  private readonly onPanic?: (serviceName: string, lastError: string) => void;
  private readonly onEventRestart?: (serviceName: string, reason: string) => void;
  private state: ServiceState = "stopped";
  private restartCount = 0;
  private consecutiveFailures = 0;
  private pendingFailedRequestId: number | null = null;
  private lastBackoffMs = 0;

  constructor(name: string, policy: ServicePolicy = {}) {
    this.name = name;
    this.retryMaxAttempts = policy.retryMaxAttempts ?? 3;
    this.retryBackoffMs = policy.retryBackoffMs ?? 10;
    this.onPanic = policy.onPanic;
    this.onEventRestart = policy.onEventRestart;
  }

  get currentState(): ServiceState {
    return this.state;
  }

  get restarts(): number {
    return this.restartCount;
  }

  get lastDroppedRequestId(): number | null {
    return this.pendingFailedRequestId;
  }

  get lastAppliedBackoffMs(): number {
    return this.lastBackoffMs;
  }

  start(): Result<void, ServiceError> {
    if (this.state === "running") {
      return err("already_running");
    }
    if (this.state === "panicked") {
      return err("panicked");
    }
    this.state = "running";
    return ok(undefined);
  }

  handleRequest<T>(requestId: number, handler: () => Result<T, ServiceError>): Result<T, ServiceError> {
    if (this.state !== "running") {
      return err(this.state === "faulted" ? "faulted" : this.state === "panicked" ? "panicked" : "not_running");
    }
    const res = handler();
    if (!res.ok && res.error === "faulted") {
      this.state = "faulted";
      this.pendingFailedRequestId = requestId;
      this.consecutiveFailures += 1;
    } else if (res.ok) {
      this.consecutiveFailures = 0;
    }
    return res;
  }

  /**
   * B-24: Escalate retry -> restart -> panic according to retryMaxAttempts/retryBackoffMs.
   */
  applyRecovery(strategy: RecoveryStrategy, reason = "fault"): RecoveryStrategy {
    if (strategy === "ignore") return "ignore";
    if (strategy === "retry") {
      if (this.consecutiveFailures < this.retryMaxAttempts) {
        this.lastBackoffMs = this.retryBackoffMs * Math.max(1, this.consecutiveFailures);
        this.state = "running";
        return "retry";
      }
      return this.applyRecovery("restart", reason);
    }
    if (strategy === "restart") {
      if (this.restartCount < this.retryMaxAttempts) {
        this.state = "restarting";
        this.pendingFailedRequestId = null;
        this.restartCount += 1;
        this.state = "running";
        return "restart";
      }
      return this.applyRecovery("panic", reason);
    }
    this.state = "panicked";
    this.onPanic?.(this.name, reason);
    return "panic";
  }

  /**
   * B-23: Event-driven self-restart dropping any pending failed request.
   */
  handleRestartEvent(reason: string): number | null {
    if (this.state === "panicked") return null;
    const dropped = this.restart();
    this.onEventRestart?.(this.name, reason);
    return dropped;
  }

  /**
   * Restart explicitly discards the failed request rather than replaying it.
   */
  restart(): number | null {
    if (this.state !== "faulted" && this.state !== "stopped") {
      return null;
    }
    this.state = "restarting";
    const dropped = this.pendingFailedRequestId;
    this.pendingFailedRequestId = null;
    this.restartCount += 1;
    this.state = "running";
    return dropped;
  }
}

/**
 * B-22: Fixed-capacity loader helper for registering and starting SystemService instances.
 */
export function loadService(descriptor: ServiceLoadDescriptor): Result<SystemService, ServiceError> {
  const svc = new SystemService(descriptor.name, descriptor.policy);
  const started = svc.start();
  if (!started.ok) return started;
  return ok(svc);
}

/**
 * #19: Load a SystemService by service URI and optionally bind it to a cooperative COOS task
 * with automatic retry/restart/panic recovery on thrown errors (`system_service.md` §4-5).
 */
export function loadServiceFromUri(
  uri: string,
  policy: ServicePolicy = {},
  coos?: import("../tier1_core/coos.ts").CoosKernel,
  role: import("../tier1_core/types.ts").SecurityRole = "core_service",
  step?: (svc: SystemService) => "yield" | "blocked" | "done",
): Result<SystemService, ServiceError> {
  const loaded = loadService({ name: uri, policy });
  if (!loaded.ok) return loaded;
  const svc = loaded.value;
  if (coos && step) {
    coos.registerTask(uri, role, () => {
      try {
        return step(svc);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        svc.handleRequest(0, () => err("faulted"));
        const action = svc.applyRecovery("retry", msg);
        return action === "panic" ? "done" : "yield";
      }
    }, undefined, uri);
  }
  return ok(svc);
}
