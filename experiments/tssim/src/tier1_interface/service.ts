import assert from "node:assert/strict";
import type { FixedTaskSlot } from "../tier1_core/config.ts";
import { err, ok, type Result, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import type { IpcRouter } from "./ipc.ts";
import type { CoosKernel, TaskStepOutcome } from "../tier1_core/coos.ts";

export type ServiceState = "running" | "faulted";
export type ServiceError = "not_running" | "faulted" | "already_running";
export type ServiceStep = (svc: SystemService) => TaskStepOutcome;

export interface ServicePolicy {
  readonly restartDelaysMs?: readonly number[];
  readonly resetAfterMs?: number;
  readonly onEventRestart?: (serviceName: string, reason: string) => void;
}

/** A single issuance, delivered only to the configured fault observer. */
export type FaultReporter = (reason: string) => boolean;
export type ServiceStatus = Readonly<Pick<SystemService, "name" | "currentState" | "restarts">>;

interface ServiceDefinition {
  readonly bindFaultReporter?: (report: FaultReporter) => void;
  readonly name: string;
  readonly dependencies?: readonly string[];
  readonly policy?: ServicePolicy;
  readonly role?: SecurityRole;
}

/** One-shot handlers may retain a request. Only factories can restart. */
export type ServiceLoadDescriptor = ServiceDefinition & (
  | { readonly step: ServiceStep; readonly createStep?: never;
      readonly policy?: ServicePolicy & { readonly restartDelaysMs?: readonly [] } }
  | { readonly createStep: () => ServiceStep; readonly step?: never }
);

export class SystemService {
  readonly name: string;
  private state: ServiceState | null = null;
  private activeHandlers = 0;
  private restartCount = 0;
  private pendingFailedRequestId: number | null = null;
  private faultReason: string | null = null;
  private readonly managed: boolean;

  constructor(name: string, managed = false) {
    this.name = name;
    this.managed = managed;
  }

  get currentState(): ServiceState | null { return this.state; }
  get processing(): boolean { return this.activeHandlers !== 0; }
  get restarts(): number { return this.restartCount; }
  get lastDroppedRequestId(): number | null { return this.pendingFailedRequestId; }
  get failure(): string | null { return this.faultReason; }

  unpublish(): void {
    this.state = null;
    this.pendingFailedRequestId = null;
    this.faultReason = null;
  }

  start(restarts = 0): Result<void, ServiceError> {
    if (this.state !== null) return err("already_running");
    this.restartCount = restarts;
    this.state = "running";
    return ok(undefined);
  }

  fail(reason: string, requestId: number | null = null): void {
    if (this.state !== "running") return;
    this.state = "faulted";
    this.pendingFailedRequestId = requestId;
    this.faultReason = reason;
  }

  handleRequest<T>(requestId: number, handler: () => Result<T, ServiceError>): Result<T, ServiceError> {
    if (this.state !== "running") return err(this.state === "faulted" ? "faulted" : "not_running");
    this.activeHandlers++;
    try {
      const res = handler();
      if (!res.ok && res.error === "faulted") this.fail("faulted", requestId);
      return res;
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error), requestId);
      throw error;
    } finally {
      this.activeHandlers--;
    }
  }

  /** Standalone model only. COOS services must pass through supervisor cleanup. */
  restart(): number | null {
    if (this.managed || this.state !== "faulted" || this.processing) return null;
    const dropped = this.pendingFailedRequestId;
    this.unpublish();
    this.start(this.restartCount + 1);
    return dropped;
  }
}

/** Standalone request model, outside the managed registry. */
export function loadService(descriptor: { readonly name: string }): Result<SystemService, ServiceError> {
  const svc = new SystemService(descriptor.name);
  const started = svc.start();
  if (!started.ok) return started;
  return ok(svc);
}

/** Bind exactly one execution instance. Never re-enter a failed step. */
export function loadServiceFromUri(
  uri: string,
  coos: CoosKernel,
  role: SecurityRole = "core_service",
  step: ServiceStep,
  bindTask?: (id: TaskId) => void,
  restarts = 0,
  reservation?: FixedTaskSlot,
): Result<SystemService, ServiceError> {
  if (typeof step !== "function") return err("not_running");
  const svc = new SystemService(uri, true);
  const task = coos.registerTask(uri, role, () => {
    try {
      const result = step(svc);
      if (svc.failure !== null) return "done";
      if (result === "done") svc.unpublish();
      return result;
    } catch (e) {
      svc.fail(e instanceof Error ? e.message : String(e));
      return "done";
    }
  }, reservation, uri);
  if (!task.ok) return err("not_running");
  bindTask?.(task.value);
  svc.start(restarts);
  return ok(svc);
}

function issueReporter(bind: (report: FaultReporter) => void) {
  let target: FaultReporter | undefined;
  bind(reason => target?.(reason) ?? false);
  return {
    activate(report: FaultReporter) { target = report; },
    revoke() { target = undefined; },
  };
}

function validateServiceStart(desc: Pick<ServiceLoadDescriptor, "step" | "createStep" | "policy">): void {
  if (!((typeof desc.step === "function" && desc.createStep === undefined) ||
        (typeof desc.createStep === "function" && desc.step === undefined))) {
    throw new Error("Expected exactly one service entry point");
  }
  if (desc.policy?.restartDelaysMs?.length && !desc.createStep) {
    throw new Error("Service restart requires createStep");
  }
  const policy = desc.policy;
  for (const delay of policy?.restartDelaysMs ?? []) {
    if (!Number.isSafeInteger(delay) || delay < 0) throw new Error("Invalid restart delay");
  }
  if (policy?.resetAfterMs !== undefined &&
      (!Number.isSafeInteger(policy.resetAfterMs) || policy.resetAfterMs <= 0)) throw new Error("Invalid reset interval");
}

export function superviseServices(
  descriptors: readonly ServiceLoadDescriptor[],
  coos: CoosKernel,
  ipc: IpcRouter,
  reservations: readonly FixedTaskSlot[],
) {
  if (reservations.length !== descriptors.length) throw new Error("Missing service task reservations");
  // Snapshot the configuration before any factory or observer can run.
  const remaining = descriptors.map(d => ({
    ...d, dependencies: [...(d.dependencies ?? [])],
    policy: {
      restartDelaysMs: [...(d.policy?.restartDelaysMs ?? [])],
      resetAfterMs: d.policy?.resetAfterMs,
      onEventRestart: d.policy?.onEventRestart,
    },
  }));
  const usedSteps = new WeakSet<ServiceStep>();
  const services: SystemService[] = [];
  const statuses: ServiceStatus[] = [];
  const slots: {
    desc: typeof remaining[number];
    revoke?: (() => void) | undefined;
    id?: TaskId | undefined;
    timer?: TaskId | undefined;
    timerDue?: boolean;
    managing?: boolean;
    failures: number;
    since: bigint;
    reason: string;
  }[] = [];
  let shutdown = false;

  function canStart(dependencies: readonly string[]): boolean {
    return !shutdown && coos.state !== "shutdown" &&
      dependencies.every(name => services.some(s => s.name === name && s.currentState === "running"));
  }

  function takeUnusedStep(d: Pick<ServiceLoadDescriptor, "step" | "createStep">): ServiceStep | undefined {
    const step = d.createStep ? d.createStep() : d.step;
    if (typeof step !== "function" || usedSteps.has(step)) return undefined;
    usedSteps.add(step);
    return step;
  }

  function start(i: number): boolean {
    const slot = slots[i]!;
    const d = slot.desc;
    if (!canStart(d.dependencies)) return false;
    const previous = services[i];
    const step = takeUnusedStep(d);
    if (!step) return false;
    if (d.createStep && d.bindFaultReporter && !canStart(d.dependencies)) return false;
    // Keep the reporter inert until registration succeeds. A failed bind cannot
    // leave a live task or a reporter that will activate on a later attempt.
    const loan = d.bindFaultReporter ? issueReporter(d.bindFaultReporter) : undefined;
    // Factory and observer callbacks may have requested shutdown or lost a dependency.
    if (!canStart(d.dependencies)) return false;
    const loaded = loadServiceFromUri(d.name, coos, d.role, step,
      id => { slot.id = id; }, previous ? previous.restarts + 1 : 0, reservations[i]);
    if (!loaded.ok) return false;
    const svc = loaded.value;
    services[i] = svc;
    statuses[i] = Object.freeze({
      name: svc.name,
      get currentState() { return svc.currentState; },
      get restarts() { return svc.restarts; },
    });
    slot.revoke = loan?.revoke;
    loan?.activate(reason => reportFault(i, svc, reason));
    slot.since = coos.nowNs();
    return true;
  }

  while (remaining.length) {
    const index = remaining.findIndex(d => d.dependencies.every(
      name => slots.some(s => s.desc.name === name),
    ));
    if (index < 0) throw new Error("Missing or cyclic service dependency");
    const desc = remaining.splice(index, 1)[0]!;
    assert.ok(!slots.some(s => s.desc.name === desc.name), "Duplicate service URI: " + desc.name);
    validateServiceStart(desc);
    slots.push({ desc, failures: 0, since: 0n, reason: "" });
  }
  for (let i = 0; i < slots.length; ++i) {
    if (!start(i)) throw new Error("Service task registration failed");
  }
  ipc.publicationFor = uri => {
    const i = services.findIndex(s => s.name === uri);
    return i < 0 ? undefined : () => services[i]!.currentState === "running";
  };

  // Consume restart delays only after IPC cancellation and resource reclamation.
  function recover(i: number, due = false): void {
    const slot = slots[i]!;
    const { name, policy } = slot.desc;
    while (!shutdown && coos.state !== "shutdown") {
      if (!due) {
        const delay = policy?.restartDelaysMs?.[slot.failures];
        if (delay === undefined) return;
        slot.failures++;
        if (delay > 0) {
          const deadline = coos.nowNs() + BigInt(delay) * 1_000_000n;
          slot.timerDue = false;
          const timer = coos.registerTask("recovery:" + name, "core_service", () => {
            if (coos.waitUntil(deadline)) return "blocked";
            slot.timerDue = true;
            return "done";
          }, reservations[i]);
          if (!timer.ok) throw new Error("Recovery task lost its reserved slot");
          slot.timer = timer.value;
          return;
        }
      }
      due = false;
      try {
        if (!start(i)) continue;
      } catch {
        continue; // Initialization failed before publication. Consume the next delay.
      }
      policy?.onEventRestart?.(name, slot.reason);
      return;
    }
  }

  function retire(i: number, reclaim: () => void): void {
    const slot = slots[i]!;
    const svc = services[i]!;
    slot.revoke?.();
    slot.revoke = undefined;
    const reason = svc.failure;
    const endedAt = coos.nowNs();
    svc.unpublish();
    ipc.cancelUndelivered(svc.name);
    reclaim();
    if (reason === null) return;
    slot.reason = reason;
    const reset = slot.desc.policy?.resetAfterMs;
    if (reset !== undefined && endedAt - slot.since >= BigInt(reset) * 1_000_000n) slot.failures = 0;
    recover(i);
  }

  function taskExited(id: TaskId, reclaim: () => void, resumeShutdown: () => void): void {
    const i = slots.findIndex(slot => slot.id === id || slot.timer === id);
    if (i < 0) return reclaim();
    const slot = slots[i]!;
    // A slot can have no published service or TCB while its supervisor still
    // owns the cleanup or startup call. Nested exits restore the outer scope.
    const outer = slot.managing ?? false;
    const alreadyStopping = shutdown;
    slot.managing = true;
    try {
      if (slot.timer === id) {
        slot.timer = undefined;
        reclaim();
        if (slot.timerDue) recover(i, true);
      } else {
        slot.id = undefined;
        retire(i, reclaim);
      }
    } finally {
      slot.managing = outer;
    }
    // A host fault report can complete without another scheduler step.
    if (!outer && !alreadyStopping && shutdown) resumeShutdown();
  }

  function reportFault(i: number, svc: SystemService, reason: string): boolean {
    if (coos.state === "shutdown" || services[i] !== svc || svc.currentState !== "running") return false;
    const slot = slots[i]!;
    if (slot.id !== undefined && coos.getTaskState(slot.id) === "blocked_send") {
      throw new Error("panic: forced exit of a blocked service sender");
    }
    slot.revoke?.();
    svc.fail(reason);
    if (slot.id !== undefined) {
      if (coos.getTaskState(slot.id) !== "running") coos.terminateTask(slot.id);
    } else {
      retire(i, () => {});
    }
    return true;
  }

  function shutdownServices(): boolean {
    shutdown = true;
    for (let i = services.length - 1; i >= 0; --i) {
      const svc = services[i]!;
      const { id, timer, managing } = slots[i]!;
      if (managing) {
        coos.onTaskBoundary = shutdownServices;
        return false;
      }
      if (timer !== undefined) coos.terminateTask(timer);
      const state = id === undefined ? null : coos.getTaskState(id);
      if (svc.processing || state === "running" || state === "blocked_send" || ipc.hasIncomingRequest(svc.name)) {
        coos.onTaskBoundary = shutdownServices;
        return false;
      }
      slots[i]!.revoke?.();
      svc.unpublish();
      if (id !== undefined) coos.terminateTask(id);
    }
    coos.onTaskBoundary = undefined;
    return true;
  }
  return { services: statuses, taskExited, shutdownServices };
}
