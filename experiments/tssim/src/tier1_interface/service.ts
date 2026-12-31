import assert from "node:assert/strict";
import type { FixedTaskSlot } from "../tier1_core/config.ts";
import { err, ok, type Result, type SecurityRole, type TaskId } from "../tier1_core/types.ts";
import type { IpcRouter, ServiceRoute } from "./ipc.ts";
import type { CoosKernel, TaskStepOutcome } from "../tier1_core/coos.ts";

export type ServiceState = "running" | "faulted";
export type ServiceLoadResult = "success" | "retry" | "restart" | "panic";
export type ServicePhase = ServiceState | "loaded" | "starting" | "recovery_wait";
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
  readonly autoStart?: boolean;
  readonly prepare?: () => ServiceLoadResult;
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

interface ServiceSlot {
  readonly desc: ServiceDefinition & Pick<ServiceLoadDescriptor, "step" | "createStep">;
  readonly index: number;
  readonly reservation: FixedTaskSlot;
  service?: SystemService;
  pending: Exclude<ServicePhase, "running"> | null;
  revoke?: () => void;
  id?: TaskId;
  timer?: TaskId;
  timerDue?: boolean;
  managing: boolean;
  stopping: boolean;
  starts: number;
  failures: number;
  since: bigint;
  reason: string;
}

function serviceSlots(descriptors: readonly ServiceLoadDescriptor[], reservations: readonly FixedTaskSlot[]) {
  if (reservations.length !== descriptors.length) throw new Error("Missing service task reservations");
  const remaining = descriptors.map(d => ({
    ...d, dependencies: [...(d.dependencies ?? [])],
    policy: d.policy && { ...d.policy, restartDelaysMs: [...(d.policy.restartDelaysMs ?? [])] },
  }));
  const slots: ServiceSlot[] = [];
  while (remaining.length) {
    const index = remaining.findIndex(d => d.dependencies.every(
      name => slots.some(s => s.desc.name === name),
    ));
    if (index < 0) throw new Error("Missing or cyclic service dependency");
    const desc = remaining.splice(index, 1)[0]!;
    assert.ok(!slots.some(s => s.desc.name === desc.name), "Duplicate service URI: " + desc.name);
    validateServiceStart(desc);
    slots.push({
      desc, index: slots.length, reservation: reservations[slots.length]!,
      pending: null, managing: false, stopping: false, starts: 0, failures: 0, since: 0n, reason: "",
    });
  }
  return slots;
}

function phase(slot: ServiceSlot): ServicePhase | null {
  return slot.service?.currentState ?? slot.pending;
}

function live(slot: ServiceSlot): boolean {
  return slot.managing || slot.id !== undefined || phase(slot) !== null;
}

/** Resolve publication against the same slots that own start/stop and recovery. */
export function planServices(descriptors: readonly ServiceLoadDescriptor[], reservations: readonly FixedTaskSlot[]) {
  const slots = serviceSlots(descriptors, reservations);
  return {
    bind(route: ServiceRoute): ServiceRoute {
      const slot = slots.find(s => s.desc.name === route.uri);
      if (!slot) return route;
      assert.equal(route.role, slot.desc.role ?? "core_service", "IPC destination role mismatch: " + route.uri);
      return { ...route, published: () => phase(slot) === "running" };
    },
    start(coos: CoosKernel, ipc: IpcRouter, resumeStops: () => void) {
      return superviseServices(slots, coos, ipc, resumeStops);
    },
  };
}

function superviseServices(slots: ServiceSlot[], coos: CoosKernel, ipc: IpcRouter, resumeStops: () => void) {
  const usedSteps = new WeakSet<ServiceStep>();
  const services: ServiceStatus[] = slots.map(({ desc }) =>
    Object.freeze({ name: desc.name, currentState: null, restarts: 0 }));
  let shutdown = false;
  let draining = false;
  let pendingStops = false;
  let rescan = false;

  function find(uri: string) {
    return slots.find(s => s.desc.name === uri);
  }

  function canStart(slot: ServiceSlot): boolean {
    if (shutdown || slot.stopping || coos.state === "shutdown") return false;
    return (slot.desc.dependencies ?? []).every(name => {
      const dependency = find(name)!;
      return !dependency.stopping && phase(dependency) === "running";
    });
  }

  // A synchronous callback may request a stop while there is no TCB or timer.
  // Keep this user live until the outermost supervisor call has returned.
  function manage<T>(slot: ServiceSlot, action: () => T): T {
    const outer = slot.managing;
    const wasShuttingDown = shutdown;
    slot.managing = true;
    try {
      return action();
    } finally {
      slot.managing = outer;
      if (!outer && !wasShuttingDown && pendingStops && !draining) resumeStops();
    }
  }

  function prepare(slot: ServiceSlot): ServiceLoadResult {
    if (!canStart(slot)) return "restart";
    let result: ServiceLoadResult;
    try {
      result = slot.desc.prepare ? slot.desc.prepare() : "success";
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      return "restart";
    }
    if (result !== "success") {
      assert.ok(result === "retry" || result === "restart" || result === "panic", "Invalid service load result");
      return result;
    }
    if (slot.desc.prepare && !canStart(slot)) return "restart";
    slot.pending = "loaded";
    return "success";
  }

  function activate(slot: ServiceSlot): boolean {
    const d = slot.desc;
    if (!canStart(slot)) return false;
    const step = d.createStep ? d.createStep() : d.step;
    if (typeof step !== "function" || usedSteps.has(step)) return false;
    usedSteps.add(step);
    if (d.createStep && !canStart(slot)) return false;
    const loan = d.bindFaultReporter ? issueReporter(d.bindFaultReporter) : undefined;
    if (loan && !canStart(slot)) return false;
    const loaded = loadServiceFromUri(d.name, coos, d.role, step,
      id => { slot.id = id; }, slot.starts, slot.reservation);
    if (!loaded.ok) return false;
    const svc = loaded.value;
    slot.starts++;
    slot.service = svc;
    services[slot.index] = Object.freeze({
      name: svc.name,
      get currentState() { return svc.currentState; },
      get restarts() { return svc.restarts; },
    });
    slot.revoke = loan?.revoke;
    loan?.activate(reason => reportFault(slot, svc, reason));
    slot.since = coos.nowNs();
    return true;
  }

  function start(slot: ServiceSlot): boolean {
    assert.equal(slot.pending, "loaded", "Service not ready for start");
    slot.pending = "starting";
    try {
      return activate(slot);
    } catch (error) {
      if (error instanceof assert.AssertionError || slot.id !== undefined) throw error;
      return false; // Factory or observer initialization failed before registration.
    } finally {
      slot.pending = null;
    }
  }

  function waitForRecovery(slot: ServiceSlot, delay: number): void {
    const deadline = coos.nowNs() + BigInt(delay) * 1_000_000n;
    slot.timerDue = false;
    const timer = coos.registerTask("recovery:" + slot.desc.name, "core_service", () => {
      if (coos.waitUntil(deadline)) return "blocked";
      slot.timerDue = true;
      return "done";
    }, slot.reservation);
    if (!timer.ok) throw new Error("Recovery task lost its reserved slot");
    slot.timer = timer.value;
    slot.pending = "recovery_wait";
  }

  // Each failed attempt consumes its own delay. Zeroes never recurse.
  function recover(slot: ServiceSlot, due = false): void {
    const { name, policy } = slot.desc;
    while (!slot.stopping && !shutdown && coos.state !== "shutdown") {
      if (!due) {
        const delay = policy?.restartDelaysMs?.[slot.failures];
        if (delay === undefined) return;
        slot.failures++;
        if (delay > 0) return waitForRecovery(slot, delay);
      }
      due = false;
      const result = prepare(slot);
      if (result === "panic") return;
      if (result !== "success" || !start(slot)) continue;
      policy?.onEventRestart?.(name, slot.reason);
      return;
    }
  }

  function retire(slot: ServiceSlot, reclaim: () => void): void {
    const svc = slot.service!;
    slot.id = undefined;
    slot.revoke?.();
    slot.revoke = undefined;
    const reason = svc.failure;
    const endedAt = coos.nowNs();
    slot.pending = reason === null ? null : "faulted";
    svc.unpublish();
    slot.service = undefined;
    ipc.cancelUndelivered(svc.name);
    reclaim();
    slot.pending = null;
    if (reason === null) return;
    slot.reason = reason;
    const reset = slot.desc.policy?.resetAfterMs;
    if (reset !== undefined && endedAt - slot.since >= BigInt(reset) * 1_000_000n) slot.failures = 0;
    recover(slot);
  }

  function taskExited(id: TaskId, reclaim: () => void): void {
    const slot = slots.find(s => s.id === id || s.timer === id);
    if (!slot) return reclaim();
    manage(slot, () => {
      if (slot.timer !== id) return retire(slot, reclaim);
      slot.timer = undefined;
      slot.pending = null;
      reclaim();
      if (slot.timerDue) recover(slot, true);
    });
  }

  function reportFault(slot: ServiceSlot, svc: SystemService, reason: string): boolean {
    if (coos.state === "shutdown" || slot.service !== svc || svc.currentState !== "running") return false;
    const id = slot.id;
    assert.ok(id !== undefined);
    const state = coos.getTaskState(id);
    if (state === "blocked_send") throw new Error("panic: forced exit of a blocked service sender");
    slot.revoke?.();
    svc.fail(reason);
    if (state !== "running") coos.terminateTask(id);
    return true;
  }

  function tryStop(slot: ServiceSlot): boolean {
    if (slot.managing) return false;
    if (slot.timer !== undefined) coos.terminateTask(slot.timer);
    if (slot.id !== undefined) {
      const state = coos.getTaskState(slot.id);
      if (slot.service?.processing || state === "running" || state === "blocked_send" ||
          ipc.hasIncomingRequest(slot.desc.name)) return false;
      coos.terminateTask(slot.id);
    }
    slot.pending = null;
    return true;
  }

  function hasUser(slot: ServiceSlot): boolean {
    return slots.some(user => user.desc.dependencies?.includes(slot.desc.name) && live(user));
  }

  function progressStops(): "complete" | "held" | "busy" {
    if (draining) {
      rescan = true; // A reclaim callback requested another stop.
      return "busy";
    }
    draining = true;
    try {
      let busy: boolean;
      do {
        rescan = pendingStops = busy = false;
        for (let i = slots.length - 1; i >= 0 && !rescan; --i) {
          const slot = slots[i]!;
          if (!slot.stopping || !live(slot)) continue;
          // User exit calls manage(). No need to poll the graph on every step.
          if (!shutdown && hasUser(slot)) {
            pendingStops = true;
          } else if (!tryStop(slot)) {
            pendingStops = busy = true;
            if (shutdown) break;
          }
        }
      } while (rescan);
      if (busy) return "busy";
      return pendingStops ? "held" : "complete";
    } finally {
      draining = false;
    }
  }

  function stopService(uri: string): boolean {
    const slot = find(uri);
    assert.ok(slot, "Unknown service URI");
    slot.stopping = true;
    pendingStops = true;
    resumeStops();
    return !live(slot);
  }

  function requestShutdown(): void {
    shutdown = true;
    for (const slot of slots) slot.stopping = true;
    pendingStops = true;
  }

  function loadService(uri: string): ServiceLoadResult {
    const slot = find(uri);
    if (!slot) return "panic";
    assert.ok(!live(slot), "Service already active: " + uri);
    if (shutdown) return "restart";
    slot.stopping = false;
    return manage(slot, () => prepare(slot));
  }

  function startService(uri: string): boolean {
    const slot = find(uri);
    assert.ok(slot && !slot.managing && slot.pending === "loaded", "Service not ready for start: " + uri);
    return manage(slot, () => {
      if (!start(slot)) {
        slot.reason = "startup failed";
        recover(slot);
      }
      return phase(slot) === "running";
    });
  }

  for (const slot of slots) {
    if (slot.desc.autoStart === false) continue;
    const result = loadService(slot.desc.name);
    if (result === "success") startService(slot.desc.name);
    else if (result !== "panic") manage(slot, () => {
      slot.reason = "load failed";
      recover(slot);
    });
  }
  function servicePhase(uri: string): ServicePhase | null {
    const slot = find(uri);
    return slot ? phase(slot) : null;
  }
  return { services, taskExited, progressStops, requestShutdown, loadService, startService, stopService, servicePhase };
}
