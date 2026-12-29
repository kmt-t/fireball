import assert from "node:assert/strict";
import type { FixedTaskSlot, SystemConfig } from "./config.ts";
import { IdBitmap } from "./id_bitmap.ts";
import { RingBuffer } from "./containers.ts";
import {
  PRINTK_COOS_DUPLICATE_TASK,
  PRINTK_COOS_HANDOFF_LIMIT,
  PRINTK_COOS_IRQ_DROP,
  PRINTK_COOS_LONG_SLICE,
  PRINTK_COOS_TASK_CAPACITY,
  PRINTK_COOS_TASK_FAULT,
  PRINTK_LEVEL_ERROR,
  PRINTK_LEVEL_WARN,
  type PrintkEventSink,
} from "./printk.ts";
import {
  assertTaskCapacity,
  err,
  ok,
  type ChannelAction,
  type ChannelId,
  type CoosSystemState,
  type CurrentTaskInfo,
  type ServiceBinding,
  serves,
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
  hasRequest(channel: ChannelId): boolean;
  cancelUndelivered(channel: ChannelId): void;
  ownsDeliveredRequest(channel: ChannelId, payload?: unknown): boolean;
  getChannelState(channel: ChannelId): WaitDirection;
  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction;
  cspRequest(channel: ChannelId, payload: unknown, begin: () => CancelRequest): void;
  replyCommit(channel: ChannelId, payload: unknown): ReplyCommit | null;
  cspSelect<T>(channels: readonly ChannelId[]): { readonly action: ChannelAction; readonly payload: T | undefined };
  cspRecv<T>(channel: ChannelId): { readonly action: ChannelAction; readonly payload: T | undefined };
}

interface ReplyCommit {
  readonly senderId: TaskId;
  commit(): void;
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
  deadlineNs?: bigint;
  waitingEventMask?: number;
  pendingEventMask: number;
  readonly serviceUri?: ServiceBinding;
  receiveGroup?: readonly ChannelId[];
  readonly id: TaskId;
  readonly name: string;
  readonly role: SecurityRole;
  readonly stepFn: () => TaskStepOutcome;
  state: TaskState;
  waitingChannel: ChannelId | null;
  pendingValue?: unknown;
  cancelSend?: () => void;
  mailbox: unknown;
  mailboxChannel: ChannelId | null;
  cancelMailbox?: () => void;
}

type CancelRequest = (senderAlive: boolean, grantedTo: TaskId | null) => void;

interface Request {
  readonly sender: Tcb;
  replyIdentity?: unknown;
  readonly cancel: CancelRequest;
  receiver?: Tcb;
  delivered: boolean;
}

interface ChannelSlot {
  arrival: number;
  request?: Request;
  waiter: TaskId | null;
  direction: WaitDirection;
}

/**
 * CoosKernel owns TCBs, deterministic READY queue, bufferless CSP rendezvous channels,
 * and the lock-free interrupt event FIFO (aligned with coos_channel_model.py).
 */
export class CoosKernel implements CurrentTaskPort {
  private readonly config: SystemConfig;
  private readonly printk: PrintkEventSink;
  private readonly tasks: (Tcb | undefined)[];
  private taskCount = 0;
  readonly #fixed: readonly FixedTaskSlot[];
  readonly #taskIds: IdBitmap;
  private readonly readyQueue: RingBuffer<TaskId>;
  private readonly channels: ChannelSlot[];
  private readonly interruptQueue: RingBuffer<InterruptEvent>;
  private readonly idleHooks: (() => void)[] = [];
  private currentTaskId: TaskId | null = null;
  private directSwitchTarget: TaskId | null = null;
  private systemState: CoosSystemState = "operational";
  private interruptDropCount = 0;
  private arrival = 0;
  private consecutiveHandoffs = 0;
  private earliestDeadlineNs: bigint | null = null;
  private readonly sliceClock: () => bigint;
  private readonly monotonicClock: () => bigint;

  onTaskBoundary?: () => void;
  readonly #onTaskTerminated: ((id: TaskId) => void) | undefined;
  private guestRegistered = false;
  private guestPrefix = 0;

  get queuedInterrupts(): number { return this.interruptQueue.length; }

  constructor(
    config: SystemConfig,
    printk: PrintkEventSink,
    sliceClock: () => bigint = () => process.hrtime.bigint(),
    monotonicClock: () => bigint = sliceClock,
    onTaskTerminated?: (id: TaskId) => void,
    fixed: readonly FixedTaskSlot[] = [],
  ) {
    assertTaskCapacity(config.maxTasks);
    this.config = config;
    this.printk = printk;
    this.sliceClock = sliceClock;
    this.monotonicClock = monotonicClock;
    this.#onTaskTerminated = onTaskTerminated;
    this.readyQueue = new RingBuffer<TaskId>(config.maxTasks);
    this.interruptQueue = new RingBuffer<InterruptEvent>(config.interruptQueueCapacity);
    this.tasks = new Array<Tcb | undefined>(config.maxTasks + 1).fill(undefined);
    assert.ok(fixed.length <= config.maxTasks && fixed.every((slot, i) => slot.id === config.maxTasks - i));
    this.#fixed = fixed.slice();
    // Fixed reservations persist across service exits and recovery timers.
    this.#taskIds = new IdBitmap(config.maxTasks);
    for (const slot of fixed) this.#taskIds.reserve(slot.id);
    this.channels = Array.from({ length: config.maxChannels }, () => ({
      arrival: 0,
      waiter: null,
      direction: "none" as const,
    }));
  }

  get state(): CoosSystemState {
    return this.systemState;
  }

  get interruptDrops(): number {
    return this.interruptDropCount;
  }

  get idlePollSliceNs(): bigint {
    return BigInt(this.config.timerIdlePollSliceNs);
  }

  nextTimerWaitNs(): bigint | null {
    if (this.earliestDeadlineNs === null) return null;
    const rem = this.earliestDeadlineNs - this.monotonicClock();
    if (rem <= 0n) return 0n;
    const cap = this.idlePollSliceNs;
    return rem < cap ? rem : cap;
  }

  getTaskStates(): readonly TaskState[] {
    const out = new Array<TaskState>(this.config.maxTasks);
    for (let i = 0; i < this.config.maxTasks; i += 1) {
      out[i] = this.tasks[i + 1]?.state ?? "terminated";
    }
    return out;
  }

  shutdown(): void {
    if (this.systemState === "shutdown") return;
    this.directSwitchTarget = null;
    for (let id = 1; id <= this.config.maxTasks; id += 1) {
      const tcb = this.tasks[id];
      if (!tcb) continue;
      tcb.state = "terminated";
      this.terminateTask(id);
    }
    this.interruptDropCount += this.interruptQueue.length;
    this.interruptQueue.clear();
    this.guestPrefix = 0;
    this.guestRegistered = false;
    this.pending = false;
    this.roundActive = false;
    this.systemState = "shutdown";
  }

  registerTask(
    name: string,
    role: SecurityRole,
    stepFn: () => TaskStepOutcome,
    placement?: TaskId | FixedTaskSlot,
    serviceUri?: ServiceBinding,
  ): Result<TaskId, SchedulerError> {
    if (this.systemState === "shutdown") {
      this.printk.writeEvent(PRINTK_LEVEL_ERROR, PRINTK_COOS_TASK_CAPACITY, this.config.maxTasks, this.taskCount + 1);
      return err("task_capacity_exceeded");
    }
    // Check before reserving an ID. The TCB is the lifetime of the binding.
    if (serviceUri !== undefined) {
      const endpoints = typeof serviceUri === "string" ? [serviceUri] : serviceUri;
      assert.ok(endpoints.length > 0, "Empty service binding");
      for (const uri of endpoints) {
        assert.ok(!this.tasks.some(t => t?.serviceUri !== undefined && serves(t.serviceUri, uri)),
          "Service already active: " + uri);
      }
      if (typeof serviceUri !== "string") serviceUri = Object.freeze([...endpoints]);
    }
    if (this.taskCount >= this.config.maxTasks) {
      this.printk.writeEvent(PRINTK_LEVEL_ERROR, PRINTK_COOS_TASK_CAPACITY, this.config.maxTasks, this.taskCount + 1);
      return err("task_capacity_exceeded");
    }
    let id: TaskId;
    if (placement !== undefined) {
      const explicitId = typeof placement === "number" ? placement : placement.id;
      const reservation = this.#fixed[this.config.maxTasks - explicitId];
      if (reservation ? reservation !== placement : typeof placement !== "number") {
        return err("duplicate_task");
      }
      assert.ok(Number.isInteger(explicitId) && explicitId >= 1 && explicitId <= this.config.maxTasks, `Invalid task id: ${explicitId}`);
      if (this.tasks[explicitId] !== undefined) {
        this.printk.writeEvent(PRINTK_LEVEL_ERROR, PRINTK_COOS_DUPLICATE_TASK, explicitId);
        return err("duplicate_task");
      }
      if (!reservation && !this.#taskIds.reserve(explicitId)) return err("duplicate_task");
      id = explicitId;
    } else {
      const next = this.#taskIds.acquire();
      if (next === null) {
        this.printk.writeEvent(PRINTK_LEVEL_ERROR, PRINTK_COOS_TASK_CAPACITY, this.config.maxTasks, this.taskCount + 1);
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
      pendingEventMask: 0,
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
    // A dynamic ID stays reserved until the exit hook finishes reclamation.
    for (const slot of this.channels) {
      const req = slot.request;
      if (req && (req.sender === tcb || req.receiver === tcb)) this.cancelRequest(slot, req, tcb);
    }
    this.detachReceivers(tcb);
    if (tcb.waitingChannel !== null) {
      const slot = this.channels[tcb.waitingChannel];
      if (slot && slot.waiter === id) {
        tcb.cancelSend?.();
        tcb.cancelSend = undefined;
        slot.waiter = null;
        slot.direction = "none";
        tcb.pendingValue = undefined;
      }
      tcb.waitingChannel = null;
    }
    tcb.cancelMailbox?.();
    // Waking the task only stages the event. waitInterrupt clears it on receipt.
    if (tcb.interrupt !== undefined) {
      tcb.interrupt = undefined;
      this.interruptDropCount++;
    }
    const hadDeadline = tcb.deadlineNs !== undefined;
    tcb.deadlineNs = undefined;
    tcb.waitingEventMask = undefined;
    tcb.pendingEventMask = 0;
    this.removeReady(id);
    tcb.state = "terminated";
    tcb.mailbox = undefined;
    tcb.mailboxChannel = null;
    this.tasks[id] = undefined;
    this.taskCount -= 1;
    if (hadDeadline) this.recomputeEarliestDeadline();
    if (this.directSwitchTarget === id) {
      this.directSwitchTarget = null;
    }
    if (this.currentTaskId === id) {
      this.currentTaskId = null;
    }
    this.#onTaskTerminated?.(id);
    if (id <= this.config.maxTasks - this.#fixed.length) this.#taskIds.release(id);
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
    assert.ok(
      tcb.waitingChannel === null && tcb.waitingVector === undefined &&
        tcb.deadlineNs === undefined && tcb.waitingEventMask === undefined,
      "A blocked task cannot run",
    );
    // A host-driven slice can consume the reserved dispatch before runStep.
    if (this.directSwitchTarget === id) this.queueReservedTarget();
    const prev = this.currentTaskId;
    const prevState = tcb.state;
    this.currentTaskId = id;
    tcb.state = "running";
    try {
      return fn();
    } finally {
      this.currentTaskId = prev;
      if (tcb.waitingChannel !== null || tcb.waitingVector !== undefined ||
          tcb.deadlineNs !== undefined || tcb.waitingEventMask !== undefined) {
        this.removeReady(id);
      }
      if (this.tasks[id] === tcb && tcb.state === "running") {
        tcb.state = prevState === "terminated" ? "terminated" : "ready";
      }
    }
  }

  /** Include accepted requests that have not yet reached their receiver. */
  currentTaskHasTransaction(): boolean {
    const task = this.tasks[this.currentTaskId ?? 0];
    return !!task && this.channels.some(({ request }) =>
      request !== undefined && (request.sender === task || request.receiver === task));
  }

  hasRequest(channel: ChannelId): boolean {
    return this.channels[channel]?.request !== undefined;
  }

  ownsDeliveredRequest(channel: ChannelId, payload?: unknown): boolean {
    const req = this.channels[channel]?.request;
    return req?.delivered === true && req.receiver === this.tasks[this.currentTaskId ?? 0] &&
      (payload === undefined || req.replyIdentity === payload);
  }

  getChannelState(channel: ChannelId): WaitDirection {
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);
    return slot.direction;
  }

  private wake(tcb: Tcb, direct = false): void {
    tcb.waitingChannel = null;
    tcb.state = "ready";
    if (direct) {
      this.directSwitchTarget = tcb.id;
      return;
    }
    const pushed = this.readyQueue.push(tcb.id);
    assert.ok(pushed, "READY queue overflow");
  }

  /** A published service failed before it ever entered receive. */
  cancelUndelivered(channel: ChannelId): void {
    const slot = this.channels[channel];
    const req = slot?.request;
    if (!slot || !req || req.receiver) return;
    assert.ok(slot.direction === "send" && slot.waiter === req.sender.id);
    slot.direction = "none";
    slot.waiter = null;
    req.sender.pendingValue = undefined;
    this.cancelRequest(slot, req);
  }

  private cancelRequest(slot: ChannelSlot, req: Request, exiting?: Tcb): void {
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
    slot.request = { sender, cancel: begin(), delivered: false };
    this.send(sender, channel, slot, payload);
    sender.state = "blocked_send";
    sender.waitingChannel = channel;
  }

  replyCommit(channel: ChannelId, payload: unknown): ReplyCommit | null {
    const slot = this.channels[channel];
    const req = slot?.request;
    if (!slot || !req || req.replyIdentity !== payload || !this.ownsDeliveredRequest(channel) ||
        req.sender.waitingChannel !== channel || this.tasks[req.sender.id] !== req.sender) return null;
    return {
      senderId: req.sender.id,
      commit: () => {
        assert.equal(slot.request, req);
        slot.request = undefined;
        this.wake(req.sender);
      },
    };
  }

  cspSend<T>(channel: ChannelId, payload: T, cancel?: () => void): ChannelAction {
    const senderId = this.currentTaskId;
    assert.ok(senderId !== null, "cspSend requires an active task");
    const sender = this.tasks[senderId];
    assert.ok(sender && sender.waitingChannel === null, "cspSend requires a non-waiting sender");
    const slot = this.channels[channel];
    assert.ok(slot !== undefined, `Channel out of bounds: ${channel}`);

    assert.ok(!slot.request, "Channel awaiting reply");
    return this.send(sender, channel, slot, payload, cancel);
  }

  private send(sender: Tcb, channel: ChannelId, slot: ChannelSlot, payload: unknown, cancel?: () => void): ChannelAction {
    if (slot.direction === "recv" && slot.waiter !== null) {
      const receiver = this.tasks[slot.waiter];
      assert.ok(receiver !== undefined, "Waiting receiver missing");
      this.detachReceivers(receiver);

      if (slot.request) slot.request.receiver = receiver;
      receiver.cancelMailbox = cancel;
      receiver.mailbox = payload;
      receiver.mailboxChannel = channel;
      return this.handoff(receiver);
    }

    assert.ok(slot.direction === "none", `Channel ${channel} already has a waiting sender`);
    slot.arrival = ++this.arrival;
    slot.waiter = sender.id;
    slot.direction = "send";
    sender.cancelSend = cancel;
    sender.pendingValue = payload;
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
      if (request) {
        request.delivered = true;
        request.replyIdentity = receiver.mailbox;
      }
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
    const delivered = sender.pendingValue as T;
    sender.pendingValue = undefined;
    sender.cancelSend = undefined;
    slot.waiter = null;
    slot.direction = "none";

    if (slot.request) {
      // Synchronous IPC retains the sender until reply or cancellation.
      slot.request.receiver = receiver;
      slot.request.delivered = true;
      slot.request.replyIdentity = delivered;
      const action = this.observeHandoff(receiver) ? "yield_to_scheduler" : "direct_switch";
      return { action, payload: delivered };
    }
    return { action: this.handoff(sender), payload: delivered };
  }

  // Multiple host-driven operations can complete before the next dispatch.
  private queueReservedTarget(): void {
    const id = this.directSwitchTarget;
    if (id === null) return;
    this.directSwitchTarget = null;
    assert.ok(this.readyQueue.push(id), "READY queue overflow");
  }

  private handoff(target: Tcb): ChannelAction {
    this.queueReservedTarget();
    if (this.observeHandoff(target)) {
      this.wake(target);
      return "yield_to_scheduler";
    }
    if (this.consecutiveHandoffs >= this.config.maxConsecutiveHandoffs) {
      this.printk.writeEvent(PRINTK_LEVEL_WARN, PRINTK_COOS_HANDOFF_LIMIT, target.id, this.consecutiveHandoffs);
      this.consecutiveHandoffs = 0;
      this.wake(target);
      return "yield_to_scheduler";
    }
    this.consecutiveHandoffs += 1;
    this.wake(target, true);
    return "direct_switch";
  }

  private generation = 0;
  private pending = false;
  private roundActive = false;

  get rescheduleGeneration(): number { return this.generation; }
  get reschedulePending(): boolean { return this.pending; }
  lastSeenGeneration(id: TaskId): number | undefined { return this.tasks[id]?.seenGeneration; }

  private recomputeEarliestDeadline(): void {
    let min: bigint | null = null;
    for (let id = 1; id <= this.config.maxTasks; id += 1) {
      const tcb = this.tasks[id];
      if (!tcb || tcb.state !== "blocked_timer" || tcb.deadlineNs === undefined) continue;
      if (min === null || tcb.deadlineNs < min) min = tcb.deadlineNs;
    }
    this.earliestDeadlineNs = min;
  }

  private wakeExpiredTimers(): void {
    if (this.earliestDeadlineNs === null) return;
    const now = this.monotonicClock();
    if (now < this.earliestDeadlineNs) return;
    for (let id = 1; id <= this.config.maxTasks; id += 1) {
      const tcb = this.tasks[id];
      if (!tcb || tcb.state !== "blocked_timer" || tcb.deadlineNs === undefined) continue;
      if (now >= tcb.deadlineNs) {
        tcb.deadlineNs = undefined;
        this.wake(tcb);
      }
    }
    this.recomputeEarliestDeadline();
  }

  nowNs(): bigint { return this.monotonicClock(); }

  waitUntil(deadlineNs: bigint): boolean {
    const task = this.tasks[this.currentTaskId ?? 0];
    assert.ok(task && task.state === "running" && task.waitingChannel === null);
    if (deadlineNs <= this.monotonicClock()) return false;
    task.deadlineNs = deadlineNs;
    task.targetGeneration = undefined;
    task.state = "blocked_timer";
    if (this.earliestDeadlineNs === null || deadlineNs < this.earliestDeadlineNs) {
      this.earliestDeadlineNs = deadlineNs;
    }
    return true;
  }

  waitEvent(mask: number): number | undefined {
    const task = this.tasks[this.currentTaskId ?? 0];
    assert.ok(task && task.state === "running" && task.waitingChannel === null);
    const m = mask >>> 0;
    const matched = (task.pendingEventMask & m) >>> 0;
    if (matched !== 0) {
      task.pendingEventMask = (task.pendingEventMask & ~matched) >>> 0;
      return matched;
    }
    task.waitingEventMask = m;
    task.targetGeneration = undefined;
    task.state = "blocked_event";
    return undefined;
  }

  signalEvent(taskId: TaskId, mask: number): boolean {
    const task = this.tasks[taskId];
    if (!task || task.state === "terminated") return false;
    const m = mask >>> 0;
    task.pendingEventMask = (task.pendingEventMask | m) >>> 0;
    if (task.state === "blocked_event" && task.waitingEventMask !== undefined && (task.waitingEventMask & m) !== 0) {
      task.waitingEventMask = undefined;
      this.wake(task);
    }
    return true;
  }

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
    this.pending = this.interruptQueue.length > this.guestPrefix;
    if (this.pending) this.generation++;
  }

  private beginRound(): void {
    while (this.pending && !this.roundActive) {
      this.roundActive = true;
      this.routeInterrupts();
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
    // Simulator contract check only. Hardware must mask and drain ISR sources
    // upstream, before kernel teardown, without polling COOS on the ISR path.
    assert.equal(this.systemState, "operational", "Interrupt notification after COOS shutdown");
    const okPush = this.interruptQueue.push({ ...event });
    if (okPush && !this.pending) {
      this.pending = true;
      this.generation++;
    }
    if (!okPush) {
      this.interruptDropCount += 1;
      this.printk.writeEvent(PRINTK_LEVEL_WARN, PRINTK_COOS_IRQ_DROP, event.vectorId, this.interruptDropCount);
    }
    return okPush;
  }

  /** Only new arrivals compete for task waiters. A classified event cannot
   * be claimed by a waiter registered later, even during a long guest fault. */
  private routeInterrupts(): void {
    this.guestPrefix = this.interruptQueue.consumeWhere(this.guestPrefix, event => {
      const task = this.tasks.find(t => t?.waitingVector === event.vectorId);
      if (task) {
        task.waitingVector = undefined;
        task.interrupt = event;
        this.wake(task);
        return true;
      }
      if (this.guestRegistered) return false;
      this.interruptDropCount++;
      return true;
    });
  }

  /** Classify the old snapshot before switching the guest receiver. Each
   * waiter consumes one record; only guest-bound records remain to discard. */
  publishInterruptReceiver(active: boolean): void {
    if (this.guestRegistered) {
      this.routeInterrupts();
      this.interruptDropCount += this.guestPrefix;
      while (this.guestPrefix > 0) {
        this.interruptQueue.pop();
        this.guestPrefix--;
      }
    }
    this.guestRegistered = active;
  }

  /** The receiver pulls only at a cooperative boundary. Never dequeue the
   * next event before the current callback has finished without a fault. */
  deliverInterrupts(receive: (event: InterruptEvent) => boolean): void {
    if (!this.roundActive) this.routeInterrupts();
    while (this.guestPrefix > 0) {
      this.guestPrefix--;
      if (!receive(this.interruptQueue.pop()!)) break;
    }
  }

  onIdle(hook: () => void): void {
    this.idleHooks.push(hook);
  }

  triggerIdle(): void {
    for (const hook of this.idleHooks) {
      hook();
    }
  }

  private pickNextTaskId(): TaskId | undefined {
    if (this.directSwitchTarget !== null) {
      const target = this.directSwitchTarget;
      this.directSwitchTarget = null;
      const tcb = this.tasks[target];
      if (tcb && tcb.state === "ready") {
        return target;
      }
    }
    this.consecutiveHandoffs = 0;
    while (!this.readyQueue.isEmpty) {
      const id = this.readyQueue.pop();
      if (id !== undefined && this.tasks[id]?.state === "ready") return id;
    }
    return undefined;
  }

  private runTaskSlice(tcb: Tcb): TaskStepOutcome {
    const start = this.sliceClock();
    this.currentTaskId = tcb.id;
    tcb.state = "running";
    try {
      return tcb.stepFn();
    } catch {
      // Only the task body is inside the fault boundary. Reuse normal teardown.
      this.printk.writeEvent(PRINTK_LEVEL_ERROR, PRINTK_COOS_TASK_FAULT, tcb.id);
      return "done";
    } finally {
      this.currentTaskId = null;
      const elapsed = this.sliceClock() - start;
      if (elapsed > BigInt(this.config.taskSliceLogThresholdNs)) {
        this.printk.writeEvent(
          PRINTK_LEVEL_WARN,
          PRINTK_COOS_LONG_SLICE,
          tcb.id,
          Number((elapsed >> 32n) & 0xffffffffn),
          Number(elapsed & 0xffffffffn),
        );
      }
    }
  }

  /**
   * Advance the deterministic cooperative scheduler by one task quantum.
   * Returns false when no READY task exists (triggers idle hooks).
   */
  runStep(): boolean {
    const ran = this.runScheduledTask();
    if (ran) this.onTaskBoundary?.();
    return ran;
  }

  private runScheduledTask(): boolean {
    if (this.systemState === "shutdown") return false;
    this.wakeExpiredTimers();
    this.finishRound();
    this.beginRound();
    const id = this.pickNextTaskId();
    if (id === undefined) {
      this.triggerIdle();
      return false;
    }
    const tcb = this.tasks[id]!;
    if (this.roundActive && this.needsYield(tcb)) {
      tcb.seenGeneration = this.generation;
      this.readyQueue.push(id);
      this.finishRound();
      return true;
    }
    const outcome = this.runTaskSlice(tcb);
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

  runUntilIdle(maxSteps = 1024): number {
    let steps = 0;
    while (steps < maxSteps && this.runStep()) {
      steps += 1;
    }
    return steps;
  }
}
