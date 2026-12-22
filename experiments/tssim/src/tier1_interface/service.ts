import { err, ok, type Result } from "../tier1_core/types.ts";

/**
 * Tier 1 Interface system service lifecycle & fault isolation
 * (aligned with service_fault_isolation_model.py: no replay of failed requests on restart).
 */
export type ServiceState = "stopped" | "running" | "faulted" | "restarting";

export type ServiceError = "not_running" | "faulted" | "already_running";

export class SystemService {
  readonly name: string;
  private state: ServiceState = "stopped";
  private restartCount = 0;
  private pendingFailedRequestId: number | null = null;

  constructor(name: string) {
    this.name = name;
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

  start(): Result<void, ServiceError> {
    if (this.state === "running") {
      return err("already_running");
    }
    this.state = "running";
    return ok(undefined);
  }

  handleRequest<T>(requestId: number, handler: () => Result<T, ServiceError>): Result<T, ServiceError> {
    if (this.state !== "running") {
      return err(this.state === "faulted" ? "faulted" : "not_running");
    }
    const res = handler();
    if (!res.ok && res.error === "faulted") {
      this.state = "faulted";
      this.pendingFailedRequestId = requestId;
    }
    return res;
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
