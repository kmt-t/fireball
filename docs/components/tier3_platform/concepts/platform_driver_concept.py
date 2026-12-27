"""
docs/components/tier3_platform/concepts/platform_driver_concept.py
Reference Concept Implementation: WASI drivers and physical interrupt push boundary

The concept models the HAL driver's interrupt notification boundary. Device
register access and RSP framing remain separate physical-driver concerns.
"""

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from struct import Struct
from types import MappingProxyType
from typing import Final, Protocol

from docs.components.tier2_runtime.concepts.syscall_concept import (
    GuestTrap,
    SyscallDispatcher,
    WasiErrno,
    WasiRandom,
)
from docs.components.tier2_runtime.concepts.vmmio_concept import ModuleAddressView, VmmioStatus

BACKS = [
    "components/tier3_platform/platform_driver.md",
]

INTERRUPT_EVENT_WORDS: Final[int] = 5
U32_MASK: Final[int] = 0xFFFF_FFFF


_U32 = Struct("<I")


@dataclass(frozen=True)
class WasiStringList:
    rows: tuple[bytes, ...]
    size: int

    @classmethod
    def capture(cls, values: Iterable[str]) -> "WasiStringList":
        rows = tuple(value.encode("utf-8") + b"\0" for value in values)
        size = sum(map(len, rows))
        if len(rows) * 4 > U32_MASK or size > U32_MASK or any(row.count(0) != 1 for row in rows):
            raise ValueError("invalid WASI startup data")
        return cls(rows, size)

    def _write(self, ram: bytearray, p: int, q: int, sizes: bool) -> int:
        p &= U32_MASK
        q &= U32_MASK
        n, m = (4, 4) if sizes else (4 * len(self.rows), self.size)
        if p + n > len(ram) or q + m > len(ram) or (p < q + m and q < p + n):
            return WasiErrno.FAULT
        if sizes:
            _U32.pack_into(ram, p, len(self.rows))
            _U32.pack_into(ram, q, self.size)
        else:
            with memoryview(ram) as dest:
                for row in self.rows:
                    _U32.pack_into(ram, p, q)
                    dest[q : q + len(row)] = row
                    p += 4
                    q += len(row)
        return WasiErrno.SUCCESS

    def sizes_get(self, ram: bytearray, count: int, size: int) -> int:
        return self._write(ram, count, size, True)

    def get(self, ram: bytearray, table: int, data: int) -> int:
        return self._write(ram, table, data, False)


@dataclass(frozen=True)
class WasiStrings:
    args: WasiStringList
    environ: WasiStringList

    @classmethod
    def capture(cls, args: Iterable[str], env: Mapping[str, str]) -> "WasiStrings":
        if any("=" in key for key in env):
            raise ValueError("invalid WASI environment key")
        return cls(
            WasiStringList.capture(args), WasiStringList.capture(f"{k}={v}" for k, v in env.items())
        )


def test_wasi_startup_strings() -> None:
    args = ["prog", "hi"]
    env = {"FOO": "bar"}
    guest = WasiStrings.capture(args, env)
    args.pop()
    env["FOO"] = "雪!"
    reboot = WasiStrings.capture(args, env)
    ram = bytearray(64)
    for items, rows in (
        (guest.args, [b"prog", b"hi"]),
        (guest.environ, [b"FOO=bar"]),
        (reboot.args, [b"prog"]),
        (reboot.environ, ["FOO=雪!".encode()]),
        (WasiStringList.capture([""]), [b""]),
        (WasiStringList.capture([]), []),
    ):
        ram[:] = b"!" * 64
        assert items.sizes_get(ram, 0, 4) == WasiErrno.SUCCESS
        count, size = _U32.unpack_from(ram)[0], _U32.unpack_from(ram, 4)[0]
        assert count == len(rows) and size == sum(len(row) + 1 for row in rows)
        q = len(ram) - size
        p = q - 4 * count
        assert items.get(ram, p, q) == WasiErrno.SUCCESS
        cursor = q
        for i, row in enumerate(rows):
            assert _U32.unpack_from(ram, p + 4 * i)[0] == cursor
            assert ram[cursor : cursor + len(row) + 1] == row + b"\0"
            cursor += len(row) + 1
        before = bytes(ram)
        assert items.sizes_get(ram, 0, 3) == WasiErrno.FAULT
        assert items.get(ram, 8, q + 1) == WasiErrno.FAULT
        if count:
            assert items.get(ram, p + 1, q) == WasiErrno.FAULT
        assert ram == before


def test_wasi_random_fill() -> None:
    sample = bytes((0, 255, 128, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 0))
    ram = bytearray(32)
    calls = 0

    def fill(loan: memoryview) -> None:
        nonlocal calls
        calls += 1
        assert loan.obj is ram and len(loan) == len(sample)
        loan[:] = sample

    driver = WasiRandom(ram, fill)
    raw = SyscallDispatcher(len(ram), random=driver)

    def syscall(ptr: int, length: int) -> int:
        return raw.dispatch(0x85, (ptr, length)).errno

    for get in (driver.random_get, syscall):
        ram[:] = b"!" * 32
        assert get(7, 16) == WasiErrno.SUCCESS
        assert ram == b"!" * 7 + sample + b"!" * 9
        assert get(32, 0) == WasiErrno.SUCCESS
        for ptr, length in ((33, 0), (17, 16), (7, -1), (-1, 2), (0xE0000000, 16)):
            assert get(ptr, length) == WasiErrno.FAULT
        assert ram == b"!" * 7 + sample + b"!" * 9
    assert calls == 2

    def fail(loan: memoryview) -> None:
        loan[0] = 42
        raise RuntimeError("driver failed")

    try:
        WasiRandom(ram, fail).random_get(0, 16)
    except GuestTrap as exc:
        assert isinstance(exc.__cause__, RuntimeError)
    else:
        raise AssertionError("partial fill must trap")


class ClockHal(Protocol):
    def clock_get_now(self, handle: int) -> int | None: ...
    def clock_get_resolution(self, handle: int) -> int | None: ...


@dataclass(frozen=True)
class WasiClock:
    hal: ClockHal
    memory: ModuleAddressView
    physical: bytearray
    task: int
    realtime: int | None = 4
    monotonic: int = 3

    def clock_time_get(self, clock_id: int, precision: int, out: int) -> int:
        return self._get(clock_id, out, self.hal.clock_get_now)

    def clock_res_get(self, clock_id: int, out: int) -> int:
        return self._get(clock_id, out, self.hal.clock_get_resolution)

    def _get(self, clock_id: int, out: int, sample: Callable[[int], int | None]) -> int:
        if clock_id not in (0, 1):
            return WasiErrno.INVAL
        handle = self.realtime if clock_id == 0 else self.monotonic
        if handle is None:
            return WasiErrno.NOTSUP
        value = sample(handle)
        if value is None:
            return WasiErrno.FAULT
        out &= U32_MASK
        if out < 0x8000_0000:
            status, span = self.memory.resolve(out, 8, self.task, True)
            if status != VmmioStatus.OK_GUEST_RAM:
                return WasiErrno.FAULT
            assert isinstance(span, memoryview)
            span[:] = value.to_bytes(8, "little")
        else:
            ep = self.memory.runtime.endpoint(out, self.task, 8, True, self.physical)
            if ep is None:
                return WasiErrno.FAULT
            ops, ctx, off = ep
            ops.write(ctx, off, 8, value)
        return WasiErrno.SUCCESS


def test_wasi_clock_hal() -> None:
    from docs.components.tier2_runtime.concepts.vmmio_concept import VMMIOController

    calls: list[int] = []

    class Samples:
        def clock_get_now(self, handle: int) -> int:
            calls.append(handle)
            return 0xFEDC_BA98_0000_0000 + handle

        def clock_get_resolution(self, handle: int) -> int:
            calls.append(handle)
            return 100 + handle

    base = 0xE000_0000
    ctrl = VMMIOController(guest_ram_size=8)
    ctrl.map_shm_page(base >> 12, 0, owner_id=2, mapping_size=8)
    mem = ModuleAddressView(ctrl, bytearray(8))
    shm = bytearray(8)
    clock = WasiClock(Samples(), mem, shm, 2)
    raw = SyscallDispatcher(8, clock_time_get=clock.clock_time_get)
    for cid, handle in ((0, 4), (1, 3)):
        for out, buf in ((0, mem.linear), (base, shm)):
            assert raw.dispatch(0x83, (cid, 10, out)).errno == WasiErrno.SUCCESS
            assert int.from_bytes(buf, "little") == 0xFEDC_BA98_0000_0000 + handle
            assert clock.clock_res_get(cid, out) == WasiErrno.SUCCESS
            assert int.from_bytes(buf, "little") == 100 + handle
    assert clock.clock_res_get(2, base) == WasiErrno.INVAL
    no_rtc = WasiClock(clock.hal, mem, shm, 2, realtime=None)
    assert no_rtc.clock_time_get(0, 0, base) == WasiErrno.NOTSUP
    assert no_rtc.clock_res_get(0, base) == WasiErrno.NOTSUP
    assert calls == [4] * 4 + [3] * 4
    assert WasiClock(clock.hal, mem, shm, 1).clock_time_get(0, 0, base) == WasiErrno.FAULT
    assert clock.clock_res_get(0, 1) == WasiErrno.FAULT
    assert mem.linear == shm == (103).to_bytes(8, "little")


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
