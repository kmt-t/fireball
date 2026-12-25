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
  currentOwner(): () => boolean;
  getChannelState(channel: ChannelId): WaitDirection;
  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction;
  cspRequest(channel: ChannelId, payload: unknown, begin: () => CancelRequest): void;
  replyCommit(senderId: TaskId, payload: unknown): (() => void) | null;
  cspSelect<T>(channels: readonly ChannelId[]): { readonly action: ChannelAction; readonly payload: T | undefined };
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
  readonly createdGeneration: number;
  targetGeneration?: number;
  seenGeneration: number;
  waitingVector?: number;
  interrupt?: InterruptEvent;
  readonly serviceUri?: string;
  receiveGroup?: readonly ChannelId[];
  readonly id: TaskId;
  readonly name: string;
  readonly role: SecurityRole;
  readonly stepFn: () => TaskStepOutcome;
  state: TaskState;
  waitingChannel: ChannelId | null;
  mailbox: unknown;
  mailboxChannel: ChannelId | null;
  cancelMailbox?: () => void;
}

type CancelRequest = (senderAlive: boolean, grantedTo: TaskId | null) => void;

interface Request {
  readonly sender: Tcb;
  readonly payload: unknown;
  readonly cancel: CancelRequest;
  receiver?: Tcb;
  delivered: boolean;
}

interface ChannelSlot {
  arrival: number;
  request?: Request;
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
  private arrival = 0;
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
      arrival: 0,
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
    serviceUri?: string,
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
      createdGeneration: this.generation,
      seenGeneration: 0,
      serviceUri,
      state: "ready",
      waitingChannel: null,
      mailbox: undefined,
      mailboxChannel: null,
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
    assert.notEqual(tcb.state, "running", "Cannot kill running task");
    // A numeric id may be reused as soon as this TCB is removed.
    for (const slot of this.channels) {
      const req = slot.request;
      if (req && (req.sender === tcb || req.receiver === tcb)) this.cancelRequest(slot, req, tcb);
    }
    this.detachReceivers(tcb);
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
    tcb.mailboxChannel = null;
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

  currentOwner(): () => boolean {
    const owner = this.tasks[this.currentTaskId ?? 0];
    assert.ok(owner);
    return () => this.currentTaskId === owner.id && this.tasks[owner.id] === owner;
  }

  getCurrentTask(): CurrentTaskInfo | null {
    if (this.currentTaskId === null) {
      return null;
    }
    const tcb = this.tasks[this.currentTaskId];
    return tcb ? { id: tcb.id, role: tcb.role, serviceUri: tcb.serviceUri } : null;
  }

  /**
   * Execute a single task context synchronously (used by host-driven tests and bootstrap).
   */
  runAsTask<T>(id: TaskId, fn: () => T): T {
    const tcb = this.tasks[id];
    assert.ok(tcb !== undefined, `Task not found: ${id}`);
    assert.ok(tcb.waitingChannel === null && tcb.waitingVector === undefined, "A blocked task cannot run");
    const prev = this.currentTaskId;
    const prevState = tcb.state;
    this.currentTaskId = id;
    tcb.state = "running";
    try {
      return fn();
    } finally {
      this.currentTaskId = prev;
      if (tcb.waitingChannel !== null || tcb.waitingVector !== undefined) this.removeReady(id);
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

  private wake(tcb: Tcb): void {
    tcb.waitingChannel = null;
    tcb.state = "ready";
    const pushed = this.readyQueue.push(tcb.id);
    assert.ok(pushed, "READY queue overflow");
  }

  private cancelRequest(slot: ChannelSlot, req: Request, exiting: Tcb): void {
    const peer = req.receiver;
    if (peer && !req.delivered) {
      peer.mailboxChannel = null;
      peer.mailbox = undefined;
    }
    slot.request = undefined;
    const senderAlive = req.sender !== exiting;
    req.cancel(senderAlive, req.delivered && peer ? peer.id : null);
    if (senderAlive) this.wake(req.sender);
  }

  cspRequest(channel: ChannelId, payload: unknown, begin: () => CancelRequest): void {
    const slot = this.channels[channel];
    const sender = this.tasks[this.currentTaskId ?? 0];
    assert.ok(sender && sender.waitingChannel === null);
    assert.ok(slot && !slot.request && slot.direction !== "send", "Outstanding request on channel");
    // All admission checks must precede the first Revoke.
    slot.request = { sender, payload, cancel: begin(), delivered: false };
    this.cspSend(channel, payload);
    sender.state = "blocked_send";
    sender.waitingChannel = channel;
  }

  replyCommit(senderId: TaskId, payload: unknown): (() => void) | null {
    const sender = this.tasks[senderId];
    const slot = sender && sender.waitingChannel !== null ? this.channels[sender.waitingChannel] : undefined;
    const req = slot?.request;
    if (!slot || !req || req.sender !== sender || req.payload !== payload || !req.delivered ||
        req.receiver !== this.tasks[this.currentTaskId ?? 0]) return null;
    return () => {
      assert.equal(slot.request, req);
      slot.request = undefined;
      this.wake(req.sender);
    };
  }

  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction {
    const senderId = this.currentTaskId;
    assert.ok(senderId !== null, "cspSend requires an active task");
    const sender = this.tasks[senderId];
    assert.ok(sender !== undefined, "Active sender missing from task table");
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);

    assert.ok(!slot.request || (slot.request.sender === sender && slot.request.payload === payload &&
      !slot.request.receiver), "Channel awaiting reply");
    if (slot.direction === "recv" && slot.waiter !== null) {
      const receiver = this.tasks[slot.waiter];
      assert.ok(receiver !== undefined, "Waiting receiver missing");
      this.detachReceivers(receiver);

      if (slot.request) slot.request.receiver = receiver;
      receiver.cancelMailbox = cancel;
      receiver.mailbox = payload;
      receiver.mailboxChannel = channel;
      this.wake(receiver);

      if (this.observeHandoff(receiver)) return "yield_to_scheduler";
      // GOTCHA-COOS: bound consecutive CSP handoffs so READY peers are not starved.
      this.consecutiveHandoffs += 1;
      if (this.consecutiveHandoffs >= this.config.maxConsecutiveHandoffs) {
        this.consecutiveHandoffs = 0;
        return "yield_to_scheduler";
      }
      return "direct_switch";
    }

    assert.ok(slot.direction === "none", `Channel ${channel} already has a waiting sender`);
    slot.arrival = ++this.arrival;
    slot.waiter = senderId;
    slot.direction = "send";
    slot.cancel = cancel;
    slot.payload = payload;
    sender.state = "blocked_send";
    sender.waitingChannel = channel;
    return "block";
  }

  private detachReceivers(receiver: Tcb): void {
    if (!receiver.receiveGroup) return;
    for (const channel of receiver.receiveGroup) {
      const slot = this.channels[channel]!;
      assert.ok(slot.direction === "recv" && slot.waiter === receiver.id);
      slot.waiter = null;
      slot.direction = "none";
    }
    receiver.receiveGroup = undefined;
    receiver.waitingChannel = null;
  }

  cspRecv<T>(channel: ChannelId) {
    return this.cspSelect<T>([channel]);
  }

  cspSelect<T>(channels: readonly ChannelId[]): { readonly action: ChannelAction; readonly payload: T | undefined } {
    const receiver = this.tasks[this.currentTaskId ?? 0];
    assert.ok(receiver && receiver.waitingChannel === null, "select requires an active task");
    if (receiver.mailboxChannel !== null) {
      if (!channels.includes(receiver.mailboxChannel)) return { action: "direct_switch", payload: undefined };
      const request = this.channels[receiver.mailboxChannel]!.request;
      if (request) request.delivered = true;
      const delivered = receiver.mailbox as T;
      receiver.cancelMailbox = undefined;
      receiver.mailbox = undefined;
      receiver.mailboxChannel = null;
      return { action: "direct_switch", payload: delivered };
    }

    // Check the entire group before publishing a single waiter.
    const available: ChannelId[] = [];
    let first: ChannelSlot | undefined;
    for (const channel of channels) {
      const slot = this.channels[channel];
      assert.ok(slot && !available.includes(channel), "Invalid select channel");
      if (slot.direction === "send") {
        if (!first || slot.arrival < first.arrival) first = slot;
      } else if (!slot.request) {
        assert.equal(slot.direction, "none", "Channel already has a waiting receiver");
        available.push(channel);
      }
    }
    if (first) return this.acceptSender<T>(receiver, first);
    if (!available.length) return { action: "direct_switch", payload: undefined };
    receiver.receiveGroup = available;
    receiver.waitingChannel = available[0]!;
    receiver.state = "blocked_recv";
    for (const channel of available) {
      const slot = this.channels[channel]!;
      slot.waiter = receiver.id;
      slot.direction = "recv";
    }
    return { action: "block", payload: undefined };
  }

  private acceptSender<T>(receiver: Tcb, slot: ChannelSlot): { readonly action: ChannelAction; readonly payload: T } {
    assert.ok(slot.waiter !== null);
    const sender = this.tasks[slot.waiter];
    assert.ok(sender !== undefined, "Waiting sender missing");
    const delivered = slot.payload as T;
    slot.cancel = undefined;
    slot.waiter = null;
    slot.direction = "none";
    slot.payload = undefined;

    if (slot.request) {
      slot.request.receiver = receiver;
      slot.request.delivered = true;
    } else {
      this.wake(sender);
    }

    if (this.observeHandoff(receiver)) return { action: "yield_to_scheduler", payload: delivered };
    this.consecutiveHandoffs += 1;
    if (this.consecutiveHandoffs >= this.config.maxConsecutiveHandoffs) {
      this.consecutiveHandoffs = 0;
      return { action: "yield_to_scheduler", payload: delivered };
    }
    return { action: "direct_switch", payload: delivered };
  }

  private generation = 0;
  private pending = false;
  private roundActive = false;

  get rescheduleGeneration(): number { return this.generation; }
  get reschedulePending(): boolean { return this.pending; }
  lastSeenGeneration(id: TaskId): number | undefined { return this.tasks[id]?.seenGeneration; }

  waitInterrupt(vector: number): InterruptEvent | undefined {
    const task = this.tasks[this.currentTaskId ?? 0];
    assert.ok(task && task.state === "running" && task.waitingChannel === null);
    if (task.interrupt) {
      assert.equal(task.interrupt.vectorId, vector);
      const event = task.interrupt;
      task.interrupt = undefined;
      return event;
    }
    assert.ok(!this.tasks.some(t => t?.waitingVector === vector), "Vector already has a waiter");
    task.waitingVector = vector;
    task.state = "blocked_irq";
    return undefined;
  }

  private observeHandoff(target: Tcb): boolean {
    if (!this.pending) return false;
    if (target.createdGeneration < this.generation && (!this.roundActive || target.targetGeneration === this.generation)) target.seenGeneration = this.generation;
    this.consecutiveHandoffs = 0;
    return true;
  }

  private needsYield(task: Tcb): boolean {
    return task.state === "ready" && task.targetGeneration === this.generation &&
      task.seenGeneration !== this.generation;
  }

  private finishRound(): void {
    if (!this.roundActive || this.tasks.some(t => t && this.needsYield(t))) return;
    this.roundActive = false;
    this.pending = !this.interruptQueue.isEmpty;
    if (this.pending) this.generation++;
  }

  private beginRound(): void {
    while (this.pending && !this.roundActive) {
      this.roundActive = true;
      for (const event of this.drainInterrupts()) {
        const task = this.tasks.find(t => t?.waitingVector === event.vectorId);
        if (!task) continue;
        task.waitingVector = undefined;
        task.interrupt = event;
        this.wake(task);
      }
      // Snapshot after wakeups. A task that becomes ready later cannot join this round.
      for (const task of this.tasks) {
        if (task?.state === "ready" && task.createdGeneration < this.generation) {
          task.targetGeneration = this.generation;
        }
      }
      this.finishRound();
    }
  }

  /**
   * ISR-safe enqueue: never mutates task states directly (interrupt_boundary_model.py).
   */
  notifyInterrupt(event: InterruptEvent): boolean {
    const okPush = this.interruptQueue.push({ ...event });
    if (okPush && !this.pending) {
      this.pending = true;
      this.generation++;
    }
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
    this.finishRound();
    this.beginRound();
    while (!this.readyQueue.isEmpty) {
      const id = this.readyQueue.pop();
      if (id === undefined) break;
      const tcb = this.tasks[id];
      if (!tcb || tcb.state !== "ready") {
        continue;
      }
      if (this.roundActive && this.needsYield(tcb)) {
        tcb.seenGeneration = this.generation;
        this.readyQueue.push(id);
        this.finishRound();
        return true;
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
        tcb.state = "terminated";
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
