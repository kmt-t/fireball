"""
docs/components/tier1_core/concepts/coos_concept.py
Reference Concept Implementation: COOS (Cooperative OS)
Implementation Invariants & Gotchas:
- {CSPCommunication}: Channel has no internal value slot. Values stay
  in sender frame until receiver handoff, preventing double-ownership.
- {CSPCommunication}: 1-channel-1-waiter constraint enforces single-waiter per direction;
  concurrent senders or receivers trigger assertion error.
- {ISR_Safety}: ISR interrupt notification queue is non-blocking; task wake-up is
  deferred to cooperative drain_interrupts at scheduler yield points.
- ADR-SCHED-02: an accepted interrupt opens one generation;
  each task in the fixed round snapshot observes it once before normal dispatch resumes.
- {MainLoopReturnGuarantee}: Consecutive direct handoff bound returns control to the scheduler
  after the configured limit; it does not guarantee task fairness or response time.
- ADR-MEM-02: Move-only RAII shared memory block guarantees zero-copy ownership transfer
  via C++23 move semantics (rvalue reference &&), eliminating double-ownership.
"""

from collections.abc import Generator
from dataclasses import dataclass
from enum import IntEnum
from typing import Generic, Protocol, Self, TypeVar, runtime_checkable

BACKS = ["components/tier1_core/os_coos.md"]

MsgT = TypeVar("MsgT")


FB_CONF_MAX_CONSECUTIVE_HANDOFFS: int = 4
FB_CONF_INTERRUPT_QUEUE_SIZE: int = 16


@dataclass(frozen=True)
class TaskLayout:
    builtin: tuple[int, ...]
    services: tuple[int, ...]
    dynamic: tuple[int, ...]


def plan_tasks(capacity: int, builtin: int, services: int, runtime: int = 0) -> TaskLayout:
    """Allocate one fixed slot per receiver, debugger and service row."""
    if not 1 <= capacity <= 254 or min(builtin, services, runtime) < 0:
        raise ValueError("invalid task count")
    free = capacity - builtin - services
    if free < runtime:
        raise ValueError("insufficient TCBs")
    return TaskLayout(
        tuple(range(capacity, capacity - builtin, -1)),
        tuple(range(capacity - builtin, free, -1)),
        tuple(range(1, free + 1)),
    )


def test_task_layout() -> None:
    """TEST-CFG-12: compare against the complete set of legal IDs."""
    assert plan_tasks(5, 3, 2) == TaskLayout((5, 4, 3), (2, 1), ())
    for capacity in range(1, 17):
        for builtin in range(capacity + 1):
            for services in range(capacity - builtin + 1):
                remaining = capacity - builtin - services
                plan = plan_tasks(capacity, builtin, services, remaining)
                assert len(plan.builtin) == builtin and len(plan.services) == services
                assert len(plan.dynamic) == remaining
                assert sorted(plan.builtin + plan.services + plan.dynamic) == list(
                    range(1, capacity + 1)
                )
                try:
                    plan_tasks(capacity, builtin, services, remaining + 1)
                except ValueError:
                    continue
                raise AssertionError("one extra task was accepted")


class TaskState(IntEnum):
    READY = 1
    RUNNING = 2
    BLOCKED = 3
    SUSPENDED_CSP = 4
    TERMINATED = 5


class WaitDir(IntEnum):
    NONE = 0
    SEND = 1
    RECV = 2


class ChannelAction(IntEnum):
    BLOCK = 1
    DIRECT_SWITCH = 2
    YIELD = 3
    BLOCK_IRQ = 4


@runtime_checkable
class Movable(Protocol):
    def move_to(self, new_owner: str, /) -> Self: ...


class SharedBlock:
    """Move-only RAII shared memory block for zero-copy IPC (ADR-MEM-02).
    Enforces move semantics (rvalue transfer in C++23): once moved/released into
    a channel, sender access is strictly prohibited to prevent double-ownership."""

    __slots__ = ("_data", "_is_active", "_is_moved", "_owner", "_size")

    def __init__(self, size: int, owner: str):
        self._size = size
        self._owner = owner
        self._data = bytearray(size)
        self._is_active = True
        self._is_moved = False

    @property
    def size(self) -> int:
        return self._size

    @property
    def owner(self) -> str:
        return self._owner

    def read(self, offset: int, length: int) -> bytes:
        self._check_valid()
        assert 0 <= offset and offset + length <= self._size
        return bytes(self._data[offset : offset + length])

    def write(self, offset: int, chunk: bytes) -> None:
        self._check_valid()
        assert 0 <= offset and offset + len(chunk) <= self._size
        self._data[offset : offset + len(chunk)] = chunk

    def _check_valid(self) -> None:
        assert not self._is_moved, "Use-after-move: SharedBlock has already been transferred"
        assert self._is_active, "Access to dropped or inactive SharedBlock"

    def move_to(self, new_owner: str) -> "SharedBlock":
        """Simulates C++23 move semantics (std::move / rvalue reference &&).
        Invalidates the original instance and returns an active handle for the new owner."""
        self._check_valid()
        self._is_moved = True
        self._is_active = False

        transferred = SharedBlock.__new__(SharedBlock)
        transferred._size = self._size
        transferred._owner = new_owner
        transferred._data = self._data
        transferred._is_active = True
        transferred._is_moved = False
        return transferred

    def drop(self) -> None:
        self._is_active = False

    def __del__(self) -> None:
        self.drop()


class Channel(Generic[MsgT]):
    """Bufferless synchronous CSP rendezvous channel ({CSPCommunication})."""

    def __init__(self, kernel: "COOSKernel | None" = None):
        self.kernel = kernel
        self.waiter_task: str | None = None
        self.waiter_dir: WaitDir = WaitDir.NONE

    def send(self, data: MsgT) -> tuple[ChannelAction, str | None]:
        assert self.kernel is not None
        return self.kernel.channel_send(self, data)

    def recv(self) -> tuple[ChannelAction, str | None]:
        assert self.kernel is not None
        return self.kernel.channel_recv(self)


class TaskControlBlock:
    """TCB tracking coroutine execution and rendezvous transfer states."""

    __slots__ = (
        "coro",
        "id",
        "last_seen_generation",
        "pending_irq",
        "pending_val",
        "received_val",
        "state",
    )

    def __init__(self, task_id: str, coro: Generator | None = None):
        self.id = task_id
        self.coro = coro
        self.state = TaskState.READY
        self.last_seen_generation = 0
        self.pending_irq: int | None = None
        self.pending_val: object | None = None
        self.received_val: object | None = None


class TaskFault(Exception):
    """An isolated task fault. Kernel invariant failures must still propagate."""


class COOSKernel:
    def __init__(self, max_consecutive_handoffs: int = FB_CONF_MAX_CONSECUTIVE_HANDOFFS):
        self.tasks: dict[str, TaskControlBlock] = {}
        self.ready_queue: list[str] = []
        self.current_task: str | None = None
        self.channels: dict[str, Channel] = {}
        self.shutdown_complete = False
        self.interrupt_event_queue: list[int] = []  # Bounded FIFO model for IRQ IDs
        self.dropped_interrupt_events = 0
        self.irq_waiters: dict[int, str] = {}
        self.guest_registered = False
        self.guest_prefix = 0
        # Ghost counters for the executable accounting invariant.
        self.interrupt_attempts = 0
        self.task_placements = 0
        self.task_reads = 0
        self.unread_drops = 0
        self.guest_handoffs = 0
        self.max_consecutive_handoffs = max_consecutive_handoffs
        self.consecutive_handoffs = 0
        self.idle_hook_called = False
        self.log_flush_count = 0
        self.reschedule_generation = 0
        self.reschedule_pending = False
        self.round_target_generation = 0
        self.round_target_ids: set[str] = set()

    def _remove_round_target(self, task_id: str) -> None:
        self.round_target_ids.discard(task_id)

    def _begin_reschedule_round(self) -> None:
        if not self.reschedule_pending:
            return
        if self.round_target_generation == self.reschedule_generation:
            return
        self.round_target_ids = {
            task_id
            for task_id, task in self.tasks.items()
            if (
                task.state in (TaskState.READY, TaskState.RUNNING)
                and task.last_seen_generation != self.reschedule_generation
            )
        }
        self.round_target_generation = self.reschedule_generation
        self._complete_reschedule_if_ready()

    def _complete_reschedule_if_ready(self) -> None:
        if (
            self.reschedule_pending
            and self.round_target_generation == self.reschedule_generation
            and not self.round_target_ids
        ):
            self.reschedule_pending = len(self.interrupt_event_queue) > self.guest_prefix
            if self.reschedule_pending:
                self.reschedule_generation += 1
            self.round_target_generation = 0

    def observe_reschedule_generation(self, task_id: str | None = None) -> bool:
        observed_id = task_id if task_id is not None else self.current_task
        assert observed_id is not None, "generation observation requires an active task"
        assert observed_id in self.tasks, "generation observation requires a registered task"
        self._begin_reschedule_round()
        if not self.reschedule_pending or observed_id not in self.round_target_ids:
            return False
        self.round_target_ids.remove(observed_id)
        task = self.tasks[observed_id]
        already_seen = task.last_seen_generation == self.reschedule_generation
        task.last_seen_generation = self.reschedule_generation
        self._complete_reschedule_if_ready()
        return not already_seen

    def register_task(self, task_id: str, coroutine: Generator) -> None:
        assert not self.shutdown_complete
        assert task_id not in self.tasks, f"Task {task_id} already registered"
        self.tasks[task_id] = TaskControlBlock(task_id, coroutine)
        self.tasks[task_id].last_seen_generation = self.reschedule_generation
        self.ready_queue.append(task_id)

    def create_channel(self) -> Channel:
        return Channel(kernel=self)

    # --- Synchronous Hoare CSP Rendezvous ---
    def channel_send(self, channel: Channel, data: object) -> tuple[ChannelAction, str | None]:
        """Synchronously send value into CSP channel.
        If a receiver is waiting: rendezvous matches immediately, data transfers,
        and scheduler either hands off directly or forces a yield.
        If no receiver is waiting: sender suspends into SUSPENDED_CSP."""
        ch = channel
        sender = self.current_task
        assert sender is not None
        if ch.waiter_dir == WaitDir.RECV:
            receiver = ch.waiter_task
            assert receiver is not None
            ch.waiter_task, ch.waiter_dir = None, WaitDir.NONE
            val = data.move_to(receiver) if isinstance(data, Movable) else data
            self.tasks[receiver].received_val = val
            self.tasks[sender].state = TaskState.READY
            self.tasks[receiver].state = TaskState.READY
            return self._handoff_or_yield(receiver)

        # No peer yet: the value stays in the sender's own frame. The channel holds
        # nothing, so there is no buffer to overflow and no send to roll back.
        assert ch.waiter_dir != WaitDir.SEND, (
            "one waiter per channel: concurrent senders must use separate channels"
        )
        ch.waiter_task, ch.waiter_dir = sender, WaitDir.SEND
        self.tasks[sender].pending_val = data
        self.tasks[sender].state = TaskState.SUSPENDED_CSP
        self._remove_round_target(sender)
        self._complete_reschedule_if_ready()
        return (ChannelAction.BLOCK, None)

    def channel_recv(self, channel: Channel) -> tuple[ChannelAction, str | None]:
        """Receive value from CSP channel."""
        ch = channel
        receiver = self.current_task
        assert receiver is not None
        if ch.waiter_dir == WaitDir.SEND:
            # Rendezvous matched: take the value out of the sender's frame, so that
            # it is never reachable from two owners at once.
            sender = ch.waiter_task
            assert sender is not None
            ch.waiter_task, ch.waiter_dir = None, WaitDir.NONE
            data = self.tasks[sender].pending_val
            self.tasks[sender].pending_val = None
            val = data.move_to(receiver) if isinstance(data, Movable) else data
            self.tasks[receiver].received_val = val
            self.tasks[sender].state = TaskState.READY
            self.tasks[receiver].state = TaskState.READY
            return self._handoff_or_yield(sender)
        assert ch.waiter_dir != WaitDir.RECV, (
            "one waiter per channel: concurrent receivers must use separate channels"
        )
        ch.waiter_task, ch.waiter_dir = receiver, WaitDir.RECV
        self.tasks[receiver].state = TaskState.SUSPENDED_CSP
        self._remove_round_target(receiver)
        self._complete_reschedule_if_ready()
        return (ChannelAction.BLOCK, None)

    def _handoff_or_yield(self, target: str) -> tuple[ChannelAction, str | None]:
        """Bounds the handoff chain so the scheduler main loop stays reachable.
        This bound is exactly what os_coos.md {MainLoopReturnGuarantee}
        proves via AG(at_max_limit -> AF(main_loop))."""
        if self.consecutive_handoffs < self.max_consecutive_handoffs:
            if self.reschedule_pending:
                self.consecutive_handoffs = 0
                self.ready_queue.append(target)
                return (ChannelAction.YIELD, None)
            self.consecutive_handoffs += 1
            return (ChannelAction.DIRECT_SWITCH, target)
        self.consecutive_handoffs = 0
        self.ready_queue.append(target)
        return (ChannelAction.YIELD, None)

    def get_received_value(self) -> object:
        task_id = self.current_task
        assert task_id is not None
        val = self.tasks[task_id].received_val
        self.tasks[task_id].received_val = None
        return val

    # --- Interrupt Handling ---
    def notify_interrupt(self, irq_id: int) -> bool:
        """{ISR_Safety}: enqueue without blocking; drop and count on FIFO full."""
        assert not self.shutdown_complete, "Interrupt notification after COOS shutdown"
        self.interrupt_attempts += 1
        if len(self.interrupt_event_queue) >= FB_CONF_INTERRUPT_QUEUE_SIZE:
            self.dropped_interrupt_events += 1
            return False
        self.interrupt_event_queue.append(irq_id)
        if not self.reschedule_pending:
            self.reschedule_generation += 1
            self.reschedule_pending = True
        return True

    def check_interrupts(self) -> None:
        queued = len(self.interrupt_event_queue)
        assert 0 <= self.guest_prefix <= queued <= FB_CONF_INTERRUPT_QUEUE_SIZE
        staged = sum(t.pending_irq is not None for t in self.tasks.values())
        assert self.task_placements == staged + self.task_reads + self.unread_drops
        assert self.interrupt_attempts == (
            queued + staged + self.task_reads + self.guest_handoffs + self.dropped_interrupt_events
        )

    def publish_interrupt_receiver(self, active: bool) -> None:
        if self.guest_registered:
            self.drain_interrupts()
            self.dropped_interrupt_events += self.guest_prefix
            del self.interrupt_event_queue[: self.guest_prefix]
            self.guest_prefix = 0
        self.guest_registered = active
        self.check_interrupts()

    def drain_interrupts(self) -> None:
        """Classify the fresh suffix once; retain guest events in the same FIFO."""
        while self.guest_prefix < len(self.interrupt_event_queue):
            irq_id = self.interrupt_event_queue[self.guest_prefix]
            waiter = self.irq_waiters.pop(irq_id, None)
            if waiter is not None and self.tasks[waiter].state == TaskState.BLOCKED:
                assert self.tasks[waiter].pending_irq is None
                self.tasks[waiter].pending_irq = irq_id
                self.tasks[waiter].state = TaskState.READY
                self.ready_queue.append(waiter)
                self.task_placements += 1
            elif self.guest_registered:
                self.guest_prefix += 1
                continue
            else:
                self.dropped_interrupt_events += 1
            self.interrupt_event_queue.pop(self.guest_prefix)
        self.check_interrupts()

    def take_guest_interrupt(self, *, ready: bool) -> int | None:
        if not ready or not self.guest_prefix:
            return None
        self.guest_prefix -= 1
        self.guest_handoffs += 1
        event = self.interrupt_event_queue.pop(0)
        self.check_interrupts()
        return event

    def wait_for_interrupt(self, irq_id: int) -> tuple[ChannelAction, str]:
        task_id = self.current_task
        assert task_id is not None
        assert self.tasks[task_id].pending_irq is None
        assert irq_id not in self.irq_waiters
        self.irq_waiters[irq_id] = task_id
        self.tasks[task_id].state = TaskState.BLOCKED
        self._remove_round_target(task_id)
        self._complete_reschedule_if_ready()
        return (ChannelAction.BLOCK_IRQ, str(irq_id))

    def take_task_interrupt(self, irq_id: int) -> int:
        assert self.current_task is not None
        tcb = self.tasks[self.current_task]
        assert tcb.pending_irq == irq_id
        tcb.pending_irq = None
        self.task_reads += 1
        self.check_interrupts()
        return irq_id

    def _terminate_task(self, task_id: str) -> None:
        tcb = self.tasks[task_id]
        if tcb.state == TaskState.TERMINATED:
            return
        if tcb.pending_irq is not None:
            tcb.pending_irq = None
            self.unread_drops += 1
            self.dropped_interrupt_events += 1
        vector = next((v for v, owner in self.irq_waiters.items() if owner == task_id), None)
        if vector is not None:
            del self.irq_waiters[vector]
        if task_id in self.ready_queue:
            self.ready_queue.remove(task_id)
        tcb.state = TaskState.TERMINATED
        self._remove_round_target(task_id)
        self._complete_reschedule_if_ready()
        self.check_interrupts()

    def shutdown(self) -> None:
        """Final cooperative boundary, entered after interrupt-source quiescence."""
        if self.shutdown_complete:
            return
        assert self.current_task is None
        for task_id in self.tasks:
            self._terminate_task(task_id)
        self.dropped_interrupt_events += len(self.interrupt_event_queue)
        self.interrupt_event_queue.clear()
        self.guest_prefix = 0
        self.guest_registered = False
        self.reschedule_pending = False
        self.round_target_generation = 0
        self.shutdown_complete = True
        self.check_interrupts()

    # --- Main Dispatcher & Idle Loop ---
    def idle_hook(self) -> None:
        """Executed only when all tasks are blocked and event queue is empty."""
        self.idle_hook_called = True
        self.log_flush_count += 1

    def run_step(self) -> bool:
        """Executes one scheduling step. Returns False when all tasks terminated."""
        if self.shutdown_complete:
            return False
        if not self.round_target_generation:
            self.drain_interrupts()
        self._begin_reschedule_round()
        # Check for active tasks
        active_tasks = [t for t in self.tasks.values() if t.state != TaskState.TERMINATED]
        if not active_tasks:
            return False
        if not self.ready_queue:
            # All tasks blocked => trigger idle hook
            self.idle_hook()
            return True
        task_id = self.ready_queue.pop(0)
        self.current_task = task_id
        tcb = self.tasks[task_id]
        tcb.state = TaskState.RUNNING
        if self.observe_reschedule_generation(task_id):
            tcb.state = TaskState.READY
            self.ready_queue.append(task_id)
            self.current_task = None
            return True
        try:
            assert tcb.coro is not None
            action, arg = tcb.coro.send(None)
            if action == ChannelAction.YIELD:
                tcb.state = TaskState.READY
                self.ready_queue.append(task_id)
            elif action == ChannelAction.DIRECT_SWITCH:
                next_task = arg
                tcb.state = TaskState.READY
                # Re-queue current task and immediately switch to target (head of queue)
                self.ready_queue.append(task_id)
                if next_task in self.ready_queue:
                    self.ready_queue.remove(next_task)
                self.ready_queue.insert(0, next_task)
            elif action in (ChannelAction.BLOCK, ChannelAction.BLOCK_IRQ):
                pass  # Task already in SUSPENDED_CSP or BLOCKED state
        except (StopIteration, TaskFault):
            self._terminate_task(task_id)

        self.current_task = None
        return True


# ==============================================================================
# Simulation / Verification Tests
# ==============================================================================


def test_task_fault_is_local() -> None:
    kernel = COOSKernel()
    ran: list[str] = []

    def faulty() -> Generator[tuple[ChannelAction, str | None], None, None]:
        yield ChannelAction.YIELD, None
        raise TaskFault

    def peer() -> Generator[tuple[ChannelAction, str | None], None, None]:
        ran.append("before")
        yield ChannelAction.YIELD, None
        ran.append("after")

    kernel.register_task("bad", faulty())
    kernel.register_task("peer", peer())
    for _ in range(3):
        assert kernel.run_step()
    assert kernel.current_task is None
    assert kernel.tasks["bad"].state == TaskState.TERMINATED
    assert kernel.ready_queue == ["peer"]
    assert kernel.run_step() and ran == ["before", "after"]
    assert not kernel.run_step()


def test_coos_synchronous_rendezvous() -> None:
    kernel = COOSKernel()
    ch = kernel.create_channel()
    received_log = []

    def sender() -> Generator[tuple[ChannelAction, str | None], None, None]:
        # Send first message (42)
        action, arg = ch.send(42)
        yield (action, arg)
        # Send second message (100)
        action, arg = ch.send(100)
        yield (action, arg)

    def receiver() -> Generator[tuple[ChannelAction, str | None], None, None]:
        # Receive first message
        action, arg = ch.recv()
        yield (action, arg)
        val1 = kernel.get_received_value()
        received_log.append(val1)
        # Receive second message
        action, arg = ch.recv()
        yield (action, arg)
        val2 = kernel.get_received_value()
        received_log.append(val2)

    kernel.register_task("receiver", receiver())
    kernel.register_task("sender", sender())
    steps = 0
    while kernel.run_step() and steps < 20:
        steps += 1

    assert received_log == [42, 100], f"Expected [42, 100], got {received_log}"
    assert kernel.tasks["sender"].state == TaskState.TERMINATED
    assert kernel.tasks["receiver"].state == TaskState.TERMINATED


def test_value_has_exactly_one_owner_across_a_rendezvous() -> None:
    """{CSPCommunication}: while a sender waits, the value lives only in the
    sender's frame; after the rendezvous it lives only in the receiver's. It is
    never reachable from the channel, and never from both tasks at once."""
    kernel = COOSKernel()
    ch = kernel.create_channel()

    def sender() -> Generator[tuple[ChannelAction, str | None], None, None]:
        yield ch.send(42)

    def receiver() -> Generator[tuple[ChannelAction, str | None], None, None]:
        yield ch.recv()

    kernel.register_task("sender", sender())
    kernel.register_task("receiver", receiver())
    # Sender runs first and blocks: value is in its own frame, not in the channel.
    kernel.run_step()
    assert kernel.tasks["sender"].state == TaskState.SUSPENDED_CSP
    assert kernel.tasks["sender"].pending_val == 42
    assert not hasattr(ch, "buffer"), "a rendezvous channel must not carry a value slot"
    # Receiver arrives: ownership transfers, and the sender's copy is gone.
    kernel.run_step()
    assert kernel.tasks["receiver"].received_val == 42
    assert kernel.tasks["sender"].pending_val is None, (
        "sender must not retain the value after the rendezvous (double ownership)"
    )


def test_one_waiter_per_channel_is_enforced() -> None:
    """Two senders or two receivers on one channel is a design violation, not a runtime condition
    to be queued -- the orthogonal table marks it unreachable by construction."""
    # Sub-case 1: Multiple senders (Case 5)
    kernel1 = COOSKernel()
    ch1 = kernel1.create_channel()
    kernel1.tasks["a"] = TaskControlBlock("a")
    kernel1.tasks["a"].state = TaskState.RUNNING
    kernel1.tasks["b"] = TaskControlBlock("b")
    kernel1.tasks["b"].state = TaskState.RUNNING
    kernel1.current_task = "a"
    ch1.send(1)
    kernel1.current_task = "b"
    try:
        ch1.send(2)
        raise AssertionError("second sender on the same channel must assert")
    except AssertionError as e:
        assert "separate channels" in str(e)

    # Sub-case 2: Multiple receivers (Case 6)
    kernel2 = COOSKernel()
    ch2 = kernel2.create_channel()
    kernel2.tasks["r1"] = TaskControlBlock("r1")
    kernel2.tasks["r1"].state = TaskState.RUNNING
    kernel2.tasks["r2"] = TaskControlBlock("r2")
    kernel2.tasks["r2"].state = TaskState.RUNNING
    kernel2.current_task = "r1"
    ch2.recv()
    kernel2.current_task = "r2"
    try:
        ch2.recv()
        raise AssertionError("second receiver on the same channel must assert")
    except AssertionError as e:
        assert "separate channels" in str(e)


def test_consecutive_handoff_limit_forces_yield() -> None:
    """{MainLoopReturnGuarantee} / TEST-COOS-07: Consecutive handoff limit forces yield back to main loop."""
    kernel = COOSKernel(max_consecutive_handoffs=2)
    ch1 = kernel.create_channel()
    ch2 = kernel.create_channel()
    ch3 = kernel.create_channel()

    kernel.tasks["t1"] = TaskControlBlock("t1")
    kernel.tasks["t1"].state = TaskState.RUNNING
    kernel.tasks["t2"] = TaskControlBlock("t2")
    kernel.tasks["t2"].state = TaskState.RUNNING

    # 1st rendezvous: handoff count reaches 1
    kernel.current_task = "t1"
    ch1.send(1)
    kernel.current_task = "t2"
    act1, tgt1 = ch1.recv()
    assert act1 == ChannelAction.DIRECT_SWITCH
    assert tgt1 == "t1"
    assert kernel.consecutive_handoffs == 1

    # 2nd rendezvous: handoff count reaches 2 (limit)
    kernel.current_task = "t1"
    ch2.send(2)
    kernel.current_task = "t2"
    act2, tgt2 = ch2.recv()
    assert act2 == ChannelAction.DIRECT_SWITCH
    assert tgt2 == "t1"
    assert kernel.consecutive_handoffs == 2

    # 3rd rendezvous: threshold reached -> forced yield and reset to 0
    kernel.current_task = "t1"
    ch3.send(3)
    kernel.current_task = "t2"
    act3, tgt3 = ch3.recv()
    assert act3 == ChannelAction.YIELD, (
        "Must yield back to scheduler when handoff threshold reached"
    )
    assert tgt3 is None
    assert kernel.consecutive_handoffs == 0
    assert "t1" in kernel.ready_queue, "Target task must be placed at tail of READY queue"


def test_coos_interrupt_wakeup() -> None:
    kernel = COOSKernel()
    irq_received = []

    def irq_task() -> Generator[tuple[ChannelAction, str | None], None, None]:
        action, arg = kernel.wait_for_interrupt(16)
        yield (action, arg)
        assert kernel.take_task_interrupt(16) == 16
        irq_received.append("IRQ_16_PROCESSED")

    kernel.register_task("worker", irq_task())
    # Step 1: Worker blocks on IRQ 16
    kernel.run_step()
    assert kernel.tasks["worker"].state == TaskState.BLOCKED
    # Step 2: With all tasks blocked, next step triggers idle hook
    kernel.run_step()
    assert kernel.idle_hook_called
    # Step 3: External ISR fires notify_interrupt(16)
    kernel.notify_interrupt(16)
    # {ISR_Safety} invariant: ISR does not wake task immediately; status remains BLOCKED
    assert kernel.tasks["worker"].state == TaskState.BLOCKED
    assert kernel.interrupt_event_queue == [16]
    assert "worker" not in kernel.ready_queue
    # Step 4: Next kernel step drains IRQ, wakes worker, and performs the
    # generation observation turn before returning to the task.
    kernel.run_step()
    assert irq_received == []
    # Step 5: The resumed task executes after its one observation yield.
    kernel.run_step()
    assert irq_received == ["IRQ_16_PROCESSED"]
    assert kernel.tasks["worker"].state == TaskState.TERMINATED


def test_coos_interrupt_fifo_drops_when_full() -> None:
    kernel = COOSKernel()
    accepted = [kernel.notify_interrupt(irq_id) for irq_id in range(FB_CONF_INTERRUPT_QUEUE_SIZE)]
    generation = kernel.reschedule_generation

    assert all(accepted)
    assert len(kernel.interrupt_event_queue) == FB_CONF_INTERRUPT_QUEUE_SIZE
    assert not kernel.notify_interrupt(999)
    assert kernel.interrupt_event_queue == list(range(FB_CONF_INTERRUPT_QUEUE_SIZE))
    assert kernel.dropped_interrupt_events == 1
    assert kernel.reschedule_generation == generation


def test_interrupt_acquisition() -> None:
    for end in ("kill", "return", "fault", "read", "read_then_fault"):
        kernel = COOSKernel()

        def worker() -> Generator[tuple[ChannelAction, str | None], None, None]:
            yield kernel.wait_for_interrupt(0)
            if end in ("read", "read_then_fault"):
                assert kernel.take_task_interrupt(0) == 0
            if end in ("fault", "read_then_fault"):
                raise TaskFault

        kernel.register_task("worker", worker())
        kernel.run_step()
        assert kernel.notify_interrupt(0)
        kernel.run_step()
        assert kernel.tasks["worker"].pending_irq == 0
        assert kernel.task_reads == kernel.dropped_interrupt_events == 0
        if end == "kill":
            kernel._terminate_task("worker")
        else:
            kernel.run_step()
        kernel._terminate_task("worker")
        assert kernel.tasks["worker"].pending_irq is None
        assert kernel.task_reads == int(end in ("read", "read_then_fault"))
        assert kernel.dropped_interrupt_events == kernel.unread_drops == 1 - kernel.task_reads
        kernel.check_interrupts()


def test_shutdown_closes_interrupts() -> None:
    kernel = COOSKernel()

    def worker() -> Generator[tuple[ChannelAction, str | None], None, None]:
        yield kernel.wait_for_interrupt(7)

    kernel.register_task("worker", worker())
    kernel.publish_interrupt_receiver(True)
    kernel.run_step()
    assert kernel.notify_interrupt(7) and kernel.notify_interrupt(8)
    kernel.run_step()
    assert kernel.tasks["worker"].pending_irq == 7 and kernel.guest_prefix == 1
    assert kernel.notify_interrupt(9)
    kernel.shutdown()
    generation = kernel.reschedule_generation
    try:
        kernel.notify_interrupt(10)
    except AssertionError as error:
        assert "after COOS shutdown" in str(error)
    else:
        raise AssertionError("Stale ISR accepted")
    kernel.shutdown()
    assert not kernel.run_step() and not kernel.reschedule_pending
    assert kernel.reschedule_generation == generation
    assert not kernel.interrupt_event_queue
    assert kernel.interrupt_attempts == kernel.dropped_interrupt_events == 3
    assert kernel.unread_drops == 1


def test_interrupt_receiver_replacement() -> None:
    for active in (True, False):
        kernel = COOSKernel()
        kernel.publish_interrupt_receiver(True)

        def worker() -> Generator[tuple[ChannelAction, str | None], None, None]:
            yield kernel.wait_for_interrupt(7)
            assert kernel.take_task_interrupt(7) == 7

        kernel.register_task("worker", worker())
        kernel.run_step()
        assert kernel.notify_interrupt(8)
        kernel.run_step()  # Already classified for the old guest.
        assert kernel.guest_prefix == 1
        assert kernel.notify_interrupt(7)
        assert kernel.notify_interrupt(7)
        assert kernel.notify_interrupt(9)
        kernel.publish_interrupt_receiver(active)
        assert kernel.tasks["worker"].pending_irq == 7
        assert kernel.task_placements == 1 and kernel.task_reads == 0
        assert kernel.dropped_interrupt_events == 3
        assert not kernel.interrupt_event_queue
        assert kernel.take_guest_interrupt(ready=True) is None
        kernel.run_step()
        kernel.run_step()
        assert kernel.task_reads == 1
        assert kernel.notify_interrupt(7)
        kernel.drain_interrupts()
        assert kernel.take_guest_interrupt(ready=True) == (7 if active else None)
        kernel.check_interrupts()


def test_shared_interrupt_fifo() -> None:
    kernel = COOSKernel()
    kernel.publish_interrupt_receiver(True)
    assert kernel.notify_interrupt(256)
    kernel.run_step()
    assert not kernel.reschedule_pending
    assert kernel.take_guest_interrupt(ready=False) is None

    def worker() -> Generator[tuple[ChannelAction, str | None], None, None]:
        yield kernel.wait_for_interrupt(7)

    kernel.register_task("worker", worker())
    kernel.run_step()
    assert kernel.notify_interrupt(7)
    assert kernel.notify_interrupt(257)
    kernel.run_step()
    assert kernel.task_placements == 1
    assert kernel.tasks["worker"].pending_irq == 7
    assert kernel.interrupt_event_queue == [256, 257]
    assert kernel.take_guest_interrupt(ready=True) == 256
    assert kernel.take_guest_interrupt(ready=False) is None
    for _ in range(FB_CONF_INTERRUPT_QUEUE_SIZE - 1):
        assert kernel.notify_interrupt(258)
    assert not kernel.notify_interrupt(259)
    kernel.check_interrupts()
    assert kernel.take_guest_interrupt(ready=True) == 257
    kernel.publish_interrupt_receiver(False)
    assert not kernel.interrupt_event_queue
    assert kernel.dropped_interrupt_events == FB_CONF_INTERRUPT_QUEUE_SIZE
    assert kernel.notify_interrupt(999)
    kernel.drain_interrupts()
    assert kernel.dropped_interrupt_events == FB_CONF_INTERRUPT_QUEUE_SIZE + 1


def test_shared_block_move_semantics_across_rendezvous() -> None:
    """ADR-MEM-02 / IPC_ZeroCopy: Move-only SharedBlock transfer across CSP channel.
    Upon rendezvous, ownership moves directly from sender to receiver.
    Sender instance is invalidated (use-after-move triggers assertion),
    while receiver acquires full ownership of the backing buffer."""
    kernel = COOSKernel()
    ch = kernel.create_channel()

    # Create a 64-byte SharedBlock owned by 'sender'
    sb = SharedBlock(64, owner="sender")
    sb.write(0, b"Hello Fireball Zero-Copy Move!")

    def sender_coro() -> Generator[tuple[ChannelAction, str | None], None, None]:
        action, arg = ch.send(sb)
        yield (action, arg)

    received_blocks: list[SharedBlock] = []

    def receiver_coro() -> Generator[tuple[ChannelAction, str | None], None, None]:
        action, arg = ch.recv()
        yield (action, arg)
        recv_val = kernel.get_received_value()
        assert isinstance(recv_val, SharedBlock)
        received_blocks.append(recv_val)

    kernel.register_task("sender", sender_coro())
    kernel.register_task("receiver", receiver_coro())

    # Step 1: Sender runs and suspends into SUSPENDED_CSP (no receiver yet).
    kernel.run_step()
    assert kernel.tasks["sender"].state == TaskState.SUSPENDED_CSP
    # While waiting, sender can still read (value is in sender frame)
    assert sb.read(0, 5) == b"Hello"

    # Step 2: Run remaining steps until tasks terminate
    steps = 0
    while kernel.run_step() and steps < 10:
        steps += 1

    assert kernel.tasks["sender"].state == TaskState.TERMINATED
    assert kernel.tasks["receiver"].state == TaskState.TERMINATED
    assert len(received_blocks) == 1
    recv_sb = received_blocks[0]

    # Receiver now owns the block and data matches exactly
    assert recv_sb.owner == "receiver"
    assert recv_sb.read(0, 30) == b"Hello Fireball Zero-Copy Move!"

    # Sender instance was invalidated via move semantics (C++23 &&)
    try:
        sb.read(0, 5)
        raise AssertionError("Expected AssertionError: Sender must not access moved SharedBlock")
    except AssertionError as e:
        assert "Use-after-move" in str(e)

    try:
        sb.write(0, b"Fail")
        raise AssertionError("Expected AssertionError: Sender must not write to moved SharedBlock")
    except AssertionError as e:
        assert "Use-after-move" in str(e)

    # Sub-case 2: Receiver waits first, Sender arrives second
    ch2 = kernel.create_channel()
    sb2 = SharedBlock(64, owner="sender2")
    sb2.write(0, b"Subcase 2 Move!")

    def receiver_first() -> Generator[tuple[ChannelAction, str | None], None, None]:
        action, arg = ch2.recv()
        yield (action, arg)
        val = kernel.get_received_value()
        assert isinstance(val, SharedBlock)
        received_blocks.append(val)

    def sender_second() -> Generator[tuple[ChannelAction, str | None], None, None]:
        action, arg = ch2.send(sb2)
        yield (action, arg)

    kernel.register_task("receiver2", receiver_first())
    kernel.register_task("sender2", sender_second())

    # Step 1: Receiver2 runs and suspends into SUSPENDED_CSP
    kernel.run_step()
    assert kernel.tasks["receiver2"].state == TaskState.SUSPENDED_CSP

    # Step 2: Sender2 arrives and matches rendezvous directly
    steps = 0
    while kernel.run_step() and steps < 10:
        steps += 1

    assert kernel.tasks["receiver2"].state == TaskState.TERMINATED
    assert kernel.tasks["sender2"].state == TaskState.TERMINATED
    assert len(received_blocks) == 2
    recv_sb2 = received_blocks[1]
    assert recv_sb2.owner == "receiver2"
    assert recv_sb2.read(0, 15) == b"Subcase 2 Move!"

    # Sender2 was invalidated
    try:
        sb2.read(0, 5)
        raise AssertionError("Expected AssertionError: Sender2 must not access moved SharedBlock")
    except AssertionError as e:
        assert "Use-after-move" in str(e)


if __name__ == "__main__":
    test_task_layout()
    test_task_fault_is_local()
    test_coos_synchronous_rendezvous()
    test_value_has_exactly_one_owner_across_a_rendezvous()
    test_one_waiter_per_channel_is_enforced()
    test_consecutive_handoff_limit_forces_yield()
    test_coos_interrupt_wakeup()
    test_coos_interrupt_fifo_drops_when_full()
    test_shared_interrupt_fifo()
    test_interrupt_receiver_replacement()
    test_shutdown_closes_interrupts()
    test_interrupt_acquisition()
    test_shared_block_move_semantics_across_rendezvous()
    print("[PASS] All COOS concept tests passed successfully.")
