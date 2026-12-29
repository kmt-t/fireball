"""
docs/components/tier3_platform/concepts/platform_driver_concept.py
Reference Concept Implementation: physical interrupt push boundary

The concept models the HAL driver's interrupt notification boundary. Device
register access and RSP framing remain separate physical-driver concerns.
"""

from collections.abc import Callable
from dataclasses import dataclass
from types import MappingProxyType
from typing import Final

BACKS = [
    "components/tier3_platform/platform_driver.md",
]

INTERRUPT_EVENT_WORDS: Final[int] = 5
U32_MASK: Final[int] = 0xFFFF_FFFF


def elapsed_u32(start_tick: int, end_tick: int) -> int:
    """Return elapsed ticks for one or fewer wraps of a 32-bit counter."""
    assert 0 <= start_tick <= U32_MASK
    assert 0 <= end_tick <= U32_MASK
    return (end_tick - start_tick) & U32_MASK


@dataclass(frozen=True)
class InterruptEvent:
    vector_id: int
    source_id: int
    cause_code: int
    payload0: int
    payload1: int

    @classmethod
    def from_words(cls, words: tuple[int, ...]) -> "InterruptEvent":
        if len(words) != INTERRUPT_EVENT_WORDS:
            raise ValueError("interrupt-event must contain exactly five words")
        return cls(*words)

    def as_words(self) -> tuple[int, int, int, int, int]:
        return (
            self.vector_id,
            self.source_id,
            self.cause_code,
            self.payload0,
            self.payload1,
        )


class PlatformBindings:
    """Immutable device bindings. IRQ candidates confer no runtime handler rights."""

    def __init__(
        self,
        devices: tuple[tuple[int, str], ...],
        drivers: dict[str, object],
        interrupts: tuple[tuple[int, int, str], ...] = (),
    ) -> None:
        services = {}
        by_uri = {}
        for service, uri in devices:
            if service < 0 or service in services or uri in by_uri or drivers.get(uri) is None:
                raise ValueError("Duplicate device or missing driver")
            services[service] = drivers[uri]
            by_uri[uri] = service
        sources = {}
        for vector, source, uri in interrupts:
            key = (vector, source)
            if key in sources or uri not in by_uri:
                raise ValueError("Conflicting or unbound interrupt source")
            sources[key] = by_uri[uri]
        self.drivers = MappingProxyType(services)
        self.sources = MappingProxyType(sources)

    def driver_for_channel(
        self, channel: int, destination: Callable[[int], int | None]
    ) -> object | None:
        """Use the router's reverse mapping. Unbound channels have no default driver."""
        service = destination(channel)
        return None if service is None else self.drivers.get(service)

    def candidate(self, event: InterruptEvent) -> int | None:
        return self.sources.get((event.vector_id, event.source_id))


class LockFreeInterruptFifo:
    """Bounded SPSC FIFO used between ISR notification and scheduler drain."""

    def __init__(self, capacity: int) -> None:
        if capacity <= 0:
            raise ValueError("FIFO capacity must be positive")
        self._slots: list[InterruptEvent | None] = [None] * capacity
        self._head = 0
        self._tail = 0

    @property
    def capacity(self) -> int:
        return len(self._slots)

    @property
    def pending_count(self) -> int:
        return self._tail - self._head

    def push(self, event: InterruptEvent) -> bool:
        tail = self._tail
        if tail - self._head >= self.capacity:
            return False
        self._slots[tail % self.capacity] = event
        self._tail = tail + 1
        return True

    def pop(self) -> InterruptEvent | None:
        head = self._head
        if head == self._tail:
            return None
        index = head % self.capacity
        event = self._slots[index]
        self._slots[index] = None
        self._head = head + 1
        return event


class InterruptSource:
    """Task-side masking on the ISR core. Publication completes before task code resumes."""

    def __init__(self, publish: Callable[[InterruptEvent], bool]) -> None:
        self._publish = publish
        self._masked = False

    def notify(self, words: tuple[int, ...]) -> bool:
        return not self._masked and self._publish(InterruptEvent.from_words(words))

    def mask(self) -> None:
        self._masked = True


class OverlappingInterruptSource(InterruptSource):
    """Only needed when management can mask a source during an ISR."""

    def __init__(self, publish: Callable[[InterruptEvent], bool]) -> None:
        super().__init__(publish)
        self._active = 0

    def notify(self, words: tuple[int, ...]) -> bool:
        return self.enter() and self.finish(words)

    def enter(self) -> bool:
        if self._masked:
            return False
        self._active += 1
        return True

    def finish(self, words: tuple[int, ...]) -> bool:
        assert self._active > 0
        try:
            return self._publish(InterruptEvent.from_words(words))
        finally:
            self._active -= 1

    @property
    def quiescent(self) -> bool:
        return self._masked and self._active == 0


class PlatformDriverConcept:
    """HAL interrupt boundary with no ISR-side task-state mutation."""

    def __init__(self, fifo_capacity: int = 4) -> None:
        self._fifo = LockFreeInterruptFifo(fifo_capacity)
        self._task_ready = False
        self.source = InterruptSource(self._fifo.push)

    @property
    def task_ready(self) -> bool:
        return self._task_ready

    @property
    def pending_count(self) -> int:
        return self._fifo.pending_count

    def isr_notify(self, words: tuple[int, ...]) -> bool:
        """Construct and enqueue an event; this method cannot set task_ready."""
        return self.source.notify(words)

    def scheduler_drain(self) -> InterruptEvent | None:
        """Drain one event at the cooperative scheduler boundary."""
        event = self._fifo.pop()
        if event is not None:
            self._task_ready = True
        return event


def test_platform_bindings() -> None:
    devices = ((1, "uart0"), (2, "uart1"))
    drivers = {"uart0": object(), "uart1": object()}
    source = (1, 2, "uart1")
    bindings = PlatformBindings(devices, drivers, (source,))
    fifo = PlatformDriverConcept()
    assert fifo.isr_notify((1, 2, 3, 4, 5))
    event = fifo.scheduler_drain()
    assert event is not None
    service = bindings.candidate(event)
    assert service == 2 and bindings.drivers[service] is drivers["uart1"]
    assert bindings.candidate(InterruptEvent(1, 3, 3, 4, 5)) is None
    for supplied, interrupts in (
        ({"uart0": object()}, (source,)),
        (drivers, (source, (1, 2, "uart0"))),
        (drivers, ((1, 2, "unknown"),)),
    ):
        try:
            PlatformBindings(devices, supplied, interrupts)
        except ValueError:
            continue
        raise AssertionError("Invalid device or interrupt binding accepted")


def test_isr_push_preserves_event_and_delays_ready() -> None:
    driver = PlatformDriverConcept(fifo_capacity=2)
    words = (1, 2, 3, 4, 5)
    assert driver.isr_notify(words) is True
    assert driver.task_ready is False
    assert driver.pending_count == 1

    event = driver.scheduler_drain()
    assert event is not None
    assert event.as_words() == words
    assert driver.task_ready is True
    assert driver.pending_count == 0


def test_fixed_fifo_rejects_overflow() -> None:
    driver = PlatformDriverConcept(fifo_capacity=1)
    event = (10, 20, 30, 40, 50)
    assert driver.isr_notify(event) is True
    assert driver.isr_notify(event) is False
    assert driver.pending_count == 1


def test_same_core_mask() -> None:
    driver = PlatformDriverConcept(fifo_capacity=2)
    words = (1, 2, 3, 4, 5)
    assert driver.isr_notify(words)
    driver.source.mask()
    assert not driver.isr_notify(words)
    assert driver.pending_count == 1 and not driver.task_ready


def test_mask_waits_for_entered_isrs() -> None:
    fifo = LockFreeInterruptFifo(1)
    source = OverlappingInterruptSource(fifo.push)
    words = (1, 2, 3, 4, 5)
    assert source.enter() and source.enter()
    source.mask()
    assert not source.enter() and not source.quiescent
    assert source.finish(words)
    assert not source.quiescent
    assert not source.finish(words)  # The last ISR returns even on overflow.
    assert source.quiescent and fifo.pending_count == 1


def test_u32_timer_elapsed_handles_wraparound() -> None:
    assert elapsed_u32(100, 140) == 40
    assert elapsed_u32(0xFFFF_FFF0, 0x0000_0010) == 32


if __name__ == "__main__":
    test_platform_bindings()
    test_isr_push_preserves_event_and_delays_ready()
    test_fixed_fifo_rejects_overflow()
    test_same_core_mask()
    test_mask_waits_for_entered_isrs()
    test_u32_timer_elapsed_handles_wraparound()
    print("[PASS] Platform driver interrupt boundary concept tests passed.")
