import assert from "node:assert/strict";
import type { SystemConfig } from "./config.ts";
import { RingBuffer } from "./containers.ts";
import type { PrintkSink } from "./printk.ts";
import {
  err,
  ok,
  type ChannelAction,
  type ChannelId,
  type CurrentTaskInfo,
  type InterruptEvent,
  type Result,
  type SchedulerError,
  type SecurityRole,
  type TaskId,
  type TaskState,
  type WaitDirection,
} from "./types.ts";

/**
 * Narrow port exposed to Tier 1 Interface (e.g., IpcRouter) so it reads the active
 * task identity and drives CSP rendezvous without touching internal TCB state.
 */
export interface CurrentTaskPort {
  getCurrentTask(): CurrentTaskInfo | null;
  getChannelState(channel: ChannelId): WaitDirection;
  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction;
  cspRecv<T>(channel: ChannelId): { readonly action: ChannelAction; readonly payload: T | undefined };
}

export type TaskStepOutcome = "yield" | "blocked" | "done";

export interface TaskEntry {
  readonly id: TaskId;
  readonly name: string;
  readonly role: SecurityRole;
  step(): TaskStepOutcome;
}

interface Tcb {
  readonly id: TaskId;
  readonly name: string;
  readonly role: SecurityRole;
  readonly stepFn: () => TaskStepOutcome;
  state: TaskState;
  waitingChannel: ChannelId | null;
  mailbox: unknown;
  hasMailbox: boolean;
  cancelMailbox?: () => void;
}

interface ChannelSlot {
  waiter: TaskId | null;
  direction: WaitDirection;
  payload: unknown;
  cancel?: () => void;
}

/**
 * CoosKernel owns TCBs, deterministic READY queue, bufferless CSP rendezvous channels,
 * and the lock-free interrupt event FIFO (aligned with coos_channel_model.py).
 */
export class CoosKernel implements CurrentTaskPort {
  private readonly config: SystemConfig;
  private readonly printk: PrintkSink;
  private readonly tasks: (Tcb | undefined)[];
  private taskCount = 0;
  private readonly freeIds: number[];
  private readonly readyQueue: RingBuffer<TaskId>;
  private readonly channels: ChannelSlot[];
  private readonly interruptQueue: RingBuffer<InterruptEvent>;
  private readonly idleHooks: (() => void)[] = [];
  private currentTaskId: TaskId | null = null;
  private consecutiveHandoffs = 0;

  constructor(config: SystemConfig, printk: PrintkSink) {
    this.config = config;
    this.printk = printk;
    this.readyQueue = new RingBuffer<TaskId>(config.maxTasks);
    this.interruptQueue = new RingBuffer<InterruptEvent>(config.interruptQueueCapacity);
    this.tasks = new Array<Tcb | undefined>(config.maxTasks + 1).fill(undefined);
    this.freeIds = [];
    for (let id = config.maxTasks; id >= 1; id -= 1) {
      this.freeIds.push(id);
    }
    this.channels = Array.from({ length: config.maxChannels }, () => ({
      waiter: null,
      direction: "none" as const,
      payload: undefined,
    }));
  }

  registerTask(
    name: string,
    role: SecurityRole,
    stepFn: () => TaskStepOutcome,
    explicitId?: TaskId,
  ): Result<TaskId, SchedulerError> {
    if (this.taskCount >= this.config.maxTasks) {
      return err("task_capacity_exceeded");
    }
    let id: TaskId;
    if (explicitId !== undefined) {
      assert.ok(explicitId >= 1 && explicitId <= this.config.maxTasks, `Invalid task id: ${explicitId}`);
      if (this.tasks[explicitId] !== undefined) {
        return err("duplicate_task");
      }
      id = explicitId;
    } else {
      let next: number | undefined;
      while (this.freeIds.length > 0) {
        const candidate = this.freeIds.pop()!;
        if (this.tasks[candidate] === undefined) {
          next = candidate;
          break;
        }
      }
      if (next === undefined) {
        return err("task_capacity_exceeded");
      }
      id = next;
    }
    this.tasks[id] = {
      id,
      name,
      role,
      stepFn,
      state: "ready",
      waitingChannel: null,
      mailbox: undefined,
      hasMailbox: false,
    };
    this.taskCount += 1;
    const pushed = this.readyQueue.push(id);
    assert.ok(pushed, "READY queue overflowed despite maxTasks guard");
    return ok(id);
  }

  private removeReady(id: TaskId): void {
    for (let n = this.readyQueue.length; n > 0; n -= 1) {
      const queued = this.readyQueue.pop()!;
      if (queued !== id) this.readyQueue.push(queued);
    }
  }

  terminateTask(id: TaskId): Result<void, SchedulerError> {
    const tcb = this.tasks[id];
    if (!tcb) {
      return err("task_not_found");
    }
    if (tcb.waitingChannel !== null) {
      const slot = this.channels[tcb.waitingChannel];
      if (slot && slot.waiter === id) {
        slot.cancel?.();
        slot.cancel = undefined;
        slot.waiter = null;
        slot.direction = "none";
        slot.payload = undefined;
      }
      tcb.waitingChannel = null;
    }
    tcb.cancelMailbox?.();
    this.removeReady(id);
    tcb.state = "terminated";
    tcb.mailbox = undefined;
    tcb.hasMailbox = false;
    this.tasks[id] = undefined;
    this.taskCount -= 1;
    this.freeIds.push(id);
    if (this.currentTaskId === id) {
      this.currentTaskId = null;
    }
    return ok(undefined);
  }

  getTaskState(id: TaskId): TaskState | null {
    return this.tasks[id]?.state ?? null;
  }

  getCurrentTask(): CurrentTaskInfo | null {
    if (this.currentTaskId === null) {
      return null;
    }
    const tcb = this.tasks[this.currentTaskId];
    return tcb ? { id: tcb.id, role: tcb.role } : null;
  }

  /**
   * Execute a single task context synchronously (used by host-driven tests and bootstrap).
   */
  runAsTask<T>(id: TaskId, fn: () => T): T {
    const tcb = this.tasks[id];
    assert.ok(tcb !== undefined, `Task not found: ${id}`);
    const prev = this.currentTaskId;
    const prevState = tcb.state;
    this.currentTaskId = id;
    tcb.state = "running";
    try {
      return fn();
    } finally {
      this.currentTaskId = prev;
      if (tcb.waitingChannel !== null) this.removeReady(id);
      if (this.tasks[id] === tcb && tcb.state === "running") {
        tcb.state = prevState === "terminated" ? "terminated" : "ready";
      }
    }
  }

  getChannelState(channel: ChannelId): WaitDirection {
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);
    return slot.direction;
  }

  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction {
    const senderId = this.currentTaskId;
    assert.ok(senderId !== null, "cspSend requires an active task");
    const sender = this.tasks[senderId];
    assert.ok(sender !== undefined, "Active sender missing from task table");
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);

    if (slot.direction === "recv" && slot.waiter !== null) {
      const receiver = this.tasks[slot.waiter];
      assert.ok(receiver !== undefined, "Waiting receiver missing");
      slot.waiter = null;
      slot.direction = "none";
      slot.payload = undefined;

      receiver.cancelMailbox = cancel;
      receiver.mailbox = payload;
      receiver.hasMailbox = true;
      receiver.waitingChannel = null;
      receiver.state = "ready";
      this.readyQueue.push(receiver.id);

      // GOTCHA-COOS: bound consecutive CSP handoffs so READY peers are not starved.
      this.consecutiveHandoffs += 1;
      if (this.consecutiveHandoffs >= this.config.maxConsecutiveHandoffs) {
        this.consecutiveHandoffs = 0;
        return "yield_to_scheduler";
      }
      return "direct_switch";
    }

    assert.ok(slot.direction === "none", `Channel ${channel} already has a waiting sender`);
    slot.waiter = senderId;
    slot.direction = "send";
    slot.cancel = cancel;
    slot.payload = payload;
    sender.state = "blocked_send";
    sender.waitingChannel = channel;
    return "block";
  }

  cspRecv<T>(channel: ChannelId): { readonly action: ChannelAction; readonly payload: T | undefined } {
    const recvId = this.currentTaskId;
    assert.ok(recvId !== null, "cspRecv requires an active task");
    const receiver = this.tasks[recvId];
    assert.ok(receiver !== undefined, "Active receiver missing from task table");
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);

    if (receiver.hasMailbox) {
      const delivered = receiver.mailbox as T;
      receiver.cancelMailbox = undefined;
      receiver.mailbox = undefined;
      receiver.hasMailbox = false;
      return { action: "direct_switch", payload: delivered };
    }

    if (slot.direction === "send" && slot.waiter !== null) {
      const sender = this.tasks[slot.waiter];
      assert.ok(sender !== undefined, "Waiting sender missing");
      const delivered = slot.payload as T;
      slot.cancel = undefined;
      slot.waiter = null;
      slot.direction = "none";
      slot.payload = undefined;

      sender.waitingChannel = null;
      sender.state = "ready";
      this.readyQueue.push(sender.id);

      this.consecutiveHandoffs += 1;
      if (this.consecutiveHandoffs >= this.config.maxConsecutiveHandoffs) {
        this.consecutiveHandoffs = 0;
        return { action: "yield_to_scheduler", payload: delivered };
      }
      return { action: "direct_switch", payload: delivered };
    }

    assert.ok(slot.direction === "none", `Channel ${channel} already has a waiting receiver`);
    slot.waiter = recvId;
    slot.direction = "recv";
    slot.payload = undefined;
    receiver.state = "blocked_recv";
    receiver.waitingChannel = channel;
    return { action: "block", payload: undefined };
  }

  /**
   * ISR-safe enqueue: never mutates task states directly (interrupt_boundary_model.py).
   */
  notifyInterrupt(event: InterruptEvent): boolean {
    const okPush = this.interruptQueue.push(event);
    if (!okPush) {
      this.printk.write({
        level: "warn",
        tag: "coos",
        message: "interrupt queue full; dropping event",
        value: event.vectorId,
      });
    }
    return okPush;
  }

  drainInterrupts(): InterruptEvent[] {
    const drained: InterruptEvent[] = [];
    while (true) {
      const ev = this.interruptQueue.pop();
      if (ev === undefined) break;
      drained.push(ev);
    }
    return drained;
  }

  onIdle(hook: () => void): void {
    this.idleHooks.push(hook);
  }

  triggerIdle(): void {
    for (const hook of this.idleHooks) {
      hook();
    }
  }

  /**
   * Advance the deterministic cooperative scheduler by one task quantum.
   * Returns false when no READY task exists (triggers idle hooks).
   */
  runStep(): boolean {
    while (!this.readyQueue.isEmpty) {
      const id = this.readyQueue.pop();
      if (id === undefined) break;
      const tcb = this.tasks[id];
      if (!tcb || tcb.state !== "ready") {
        continue;
      }
      this.currentTaskId = id;
      tcb.state = "running";
      let outcome: TaskStepOutcome;
      try {
        outcome = tcb.stepFn();
      } finally {
        this.currentTaskId = null;
      }
      if (this.tasks[id] !== tcb) {
        return true;
      }
      if (outcome === "done") {
        this.terminateTask(id);
      } else if (outcome === "yield" && tcb.state === "running") {
        tcb.state = "ready";
        this.readyQueue.push(id);
      }
      return true;
    }
    this.consecutiveHandoffs = 0;
    this.triggerIdle();
    return false;
  }

  runUntilIdle(maxSteps = 1024): number {
    let steps = 0;
    while (steps < maxSteps && this.runStep()) {
      steps += 1;
    }
    return steps;
  }
}
