"""
docs/components/tier2_runtime/concepts/syscall_concept.py
Reference Concept Implementation: fireball_call dispatch and guest-range validation

This concept implementation covers the component-level invariants for the host
syscall boundary. vMMIO address translation remains the responsibility of
vmmio_concept.py.
"""

from collections.abc import Callable, Mapping
from types import MappingProxyType
from typing import NamedTuple

from docs.components.tier1_interface.concepts.ipc_router_concept import (
    IPC_RESPONSE_PENDING,
    Channel,
    IPCMessage,
    IPCRouter,
    Role,
)

BACKS = [
    "components/tier2_runtime/runtime_syscall.md",
]


class WasiErrno:
    SUCCESS = 0
    ACCES = 2
    BUSY = 10
    CANCELED = 11
    FAULT = 21
    NOSYS = 52


class SyscallResult(NamedTuple):
    errno: int
    handler: str | None
    packed_args: tuple[int, int, int, int, int, int]


class GuestExit(Exception):
    """Control transfer to the COOS exit boundary. No guest return value."""


class GuestSupervisor:
    """One managed guest. The scheduler supplies the current execution identity."""

    def __init__(self, boot: Callable[[], object | None] | None = None) -> None:
        self.boot = boot
        self.active = boot() if boot else None
        self.current: object | None = None
        self.busy = False
        self.stopping = False
        self.pending: str | None = None

    def request(self, action: str) -> int:
        if action == "SYS_RESET" and not self.boot:
            return WasiErrno.NOSYS
        if self.current is None or self.current is not self.active:
            return WasiErrno.ACCES
        if (self.stopping and action == "SYS_RESET") or self.busy or self.pending:
            return WasiErrno.BUSY
        self.pending = action
        raise GuestExit

    def exited(self, owner: object, reclaim: Callable[[], None]) -> None:
        if not self.pending or owner is not self.active:
            return
        action, self.pending = self.pending, None
        self.current = None
        self.active = None
        reclaim()
        if action == "SYS_RESET" and not self.stopping and self.boot:
            self.active = self.boot()


class SyscallDispatcher:
    """Fixed-arity fireball_call dispatcher used by the concept tests."""

    handlers: Mapping[int, str] = MappingProxyType(
        {
            0x01: "SYS_YIELD",
            0x02: "SYS_HALT",
            0x03: "SYS_RESET",
            0x10: "MMIO_READ32",
            0x40: "IPC_SEND",
            0x80: "WASI_FD_WRITE",
        }
    )

    def __init__(
        self,
        guest_memory_size: int,
        send: Callable[[int, int, int, int], int] | None = None,
        supervisor: GuestSupervisor | None = None,
    ) -> None:
        self.supervisor = supervisor
        self.send = send
        if guest_memory_size <= 0:
            raise ValueError("guest_memory_size must be positive")
        self.guest_memory_size = guest_memory_size

    @staticmethod
    def encode_ipc_values(data: bytes | bytearray) -> list[tuple[int, int]]:
        """IPC_SEND copies guest values. Only the host supplies the u32 type tag."""
        if len(data) > 28:
            raise ValueError("EMSGSIZE")
        words = [len(data)]
        words.extend(int.from_bytes(data[i : i + 4], "little") for i in range(0, len(data), 4))
        return [((1 << 24) | i, word) for i, word in enumerate(words)]

    @staticmethod
    def pack_args(args: tuple[int, ...]) -> tuple[int, int, int, int, int, int]:
        if len(args) > 6:
            raise ValueError("fireball_call accepts at most six arguments")
        a, b, c, d, e, f = args + (0,) * (6 - len(args))
        return a, b, c, d, e, f

    def validate_guest_range(self, offset: int, size: int) -> bool:
        """Validate without evaluating an overflowing offset + size expression."""
        return (
            offset >= 0
            and size >= 0
            and offset <= self.guest_memory_size
            and size <= self.guest_memory_size - offset
        )

    def dispatch(
        self,
        syscall_id: int,
        args: tuple[int, ...],
        guest_range: tuple[int, int] | None = None,
    ) -> SyscallResult:
        packed_args = self.pack_args(args)
        handler = self.handlers.get(syscall_id)
        if handler is None:
            return SyscallResult(WasiErrno.NOSYS, None, packed_args)
        if guest_range is not None and not self.validate_guest_range(*guest_range):
            return SyscallResult(WasiErrno.FAULT, handler, packed_args)
        if handler in ("SYS_HALT", "SYS_RESET"):
            errno = self.supervisor.request(handler) if self.supervisor else WasiErrno.NOSYS
            return SyscallResult(errno, handler, packed_args)
        if handler == "IPC_SEND":
            if self.send is None:
                return SyscallResult(WasiErrno.NOSYS, handler, packed_args)
            return SyscallResult(self.send(*packed_args[:4]), handler, packed_args)
        return SyscallResult(WasiErrno.SUCCESS, handler, packed_args)

    def fireball_call(
        self,
        syscall_id: int,
        arg0: int = 0,
        arg1: int = 0,
        arg2: int = 0,
        arg3: int = 0,
        arg4: int = 0,
        arg5: int = 0,
        guest_range: tuple[int, int] | None = None,
    ) -> SyscallResult:
        return self.dispatch(
            syscall_id,
            (arg0, arg1, arg2, arg3, arg4, arg5),
            guest_range,
        )


def send_on_bound_channel(
    router: IPCRouter,
    channel: Channel,
    data: bytes,
    output: memoryview,
    await_completion: Callable[[], None],
) -> int:
    """After preflight, only the Runtime hands control to COOS."""
    message = IPCMessage(SyscallDispatcher.encode_ipc_values(data))
    status, _ = router.send(channel, message)
    if status == "ERR_BUSY":
        return WasiErrno.BUSY
    assert status == "COMPLETED"
    await_completion()
    if message.cancelled:
        return WasiErrno.CANCELED
    assert message.response_code != IPC_RESPONSE_PENDING
    output[:] = message.response_code.to_bytes(4, "little")
    return WasiErrno.SUCCESS


def test_sync_send() -> None:
    uri = "fireball://hal/gpio/0"
    for cancel in (True, False):
        router = IPCRouter([(uri, Role.HAL_GPIO)])
        _, bound = router.lookup(uri)
        assert bound is not None
        channel: Channel = bound
        output = memoryview(bytearray(b"keep"))
        results: list[int] = []

        def run_receiver() -> None:
            router.current_task_id = 3
            assert (
                send_on_bound_channel(router, channel, b"", output, run_receiver) == WasiErrno.BUSY
            )
            router.current_task_role, router.current_task_id = Role.HAL_GPIO, 2
            receiver = router._running[channel.slot.service]
            assert receiver is not None
            router.current_service = receiver
            message = router.receive()
            assert isinstance(message, IPCMessage)
            assert not results and output == b"keep"
            if cancel:
                router.receiver_failed(receiver)
            else:
                assert router.reply(message, 77) == "COMPLETED"
            router.current_service = None
            router.current_task_role, router.current_task_id = Role.RUNTIME, 1

        def send(handle: int, off: int, length: int, ptr: int) -> int:
            assert (handle, off, length, ptr) == (1, 0, 2, 8)
            return send_on_bound_channel(router, channel, b"hi", output, run_receiver)

        dispatcher = SyscallDispatcher(16, send)
        results.append(dispatcher.fireball_call(0x40, 1, 0, 2, 8).errno)
        assert results == [WasiErrno.CANCELED if cancel else WasiErrno.SUCCESS]
        assert output == (b"keep" if cancel else (77).to_bytes(4, "little"))


def test_ipc_values_cannot_supply_handles() -> None:
    for size in range(29):
        data = bytearray([0xFF] * size)
        entries = SyscallDispatcher.encode_ipc_values(data)
        data.clear()
        assert entries[0] == (1 << 24, size) and len(entries) <= 8
        assert all(key >> 24 == 1 for key, _ in entries)
        raw = b"".join(word.to_bytes(4, "little") for _, word in entries[1:])
        assert raw[:size] == bytes([0xFF] * size)
    try:
        SyscallDispatcher.encode_ipc_values(bytes(29))
    except ValueError as exc:
        assert str(exc) == "EMSGSIZE"
    else:
        raise AssertionError("Oversize payload accepted")


def test_dispatch_and_argument_packing() -> None:
    dispatcher = SyscallDispatcher(guest_memory_size=1024)
    assert dispatcher.handlers is SyscallDispatcher(guest_memory_size=2048).handlers
    result = dispatcher.fireball_call(0x10, 1, 2, 3)
    assert result.errno == WasiErrno.SUCCESS
    assert result.handler == "MMIO_READ32"
    assert result.packed_args == (1, 2, 3, 0, 0, 0)


def test_reserved_irq_and_unknown_id_return_nosys() -> None:
    dispatcher = SyscallDispatcher(guest_memory_size=1024)
    for syscall_id in (0x30, 0x31, 0x3F, 0xFF):
        result = dispatcher.fireball_call(syscall_id)
        assert result.errno == WasiErrno.NOSYS
        assert result.handler is None


def test_guest_range_validation_precedes_access() -> None:
    dispatcher = SyscallDispatcher(guest_memory_size=1024)
    valid = dispatcher.fireball_call(0x80, guest_range=(100, 924))
    invalid = dispatcher.fireball_call(0x80, guest_range=(100, 925))
    overflow = dispatcher.fireball_call(0x80, guest_range=(0xFFFF_FFF0, 32))
    assert valid.errno == WasiErrno.SUCCESS
    assert invalid.errno == WasiErrno.FAULT
    assert overflow.errno == WasiErrno.FAULT


def test_guest_halt() -> None:
    for managed in (False, True):
        supervisor = GuestSupervisor(object if managed else None)
        if not managed:
            supervisor.active = object()
            supervisor.stopping = True
        old = supervisor.active
        assert old is not None
        dispatcher = SyscallDispatcher(64, supervisor=supervisor)
        assert dispatcher.fireball_call(2).errno == WasiErrno.ACCES
        supervisor.current = old
        supervisor.busy = True
        assert dispatcher.fireball_call(2).errno == WasiErrno.BUSY
        assert supervisor.active is old and not supervisor.pending
        supervisor.busy = False
        if not managed:
            assert dispatcher.fireball_call(3).errno == WasiErrno.NOSYS
        reclaimed: list[object] = []
        try:
            dispatcher.fireball_call(2)
        except GuestExit:
            assert dispatcher.fireball_call(2).errno == WasiErrno.BUSY
            supervisor.exited(old, lambda: reclaimed.append(old))
            supervisor.exited(old, lambda: reclaimed.append(old))
        else:
            raise AssertionError("accepted halt returned to old guest")
        assert reclaimed == [old] and supervisor.active is None


def test_managed_restart() -> None:
    assert SyscallDispatcher(64).fireball_call(3).errno == WasiErrno.NOSYS
    for shutdown in (False, True):
        events: list[str] = []

        def boot() -> object:
            events.append("boot")
            return object()

        supervisor = GuestSupervisor(boot)
        dispatcher = SyscallDispatcher(64, supervisor=supervisor)
        old = supervisor.active
        assert old is not None
        supervisor.current = object()
        assert dispatcher.fireball_call(3).errno == WasiErrno.ACCES
        supervisor.current = old
        supervisor.busy = True
        assert dispatcher.fireball_call(3).errno == WasiErrno.BUSY
        assert not supervisor.pending and supervisor.active is old
        supervisor.busy = False

        def reclaim() -> None:
            assert supervisor.active is None
            events.append("reclaim")
            supervisor.stopping = shutdown

        try:
            dispatcher.fireball_call(3)
        except GuestExit:
            supervisor.exited(object(), reclaim)
            assert events == ["boot"] and supervisor.active is old
            supervisor.exited(old, reclaim)
            supervisor.exited(old, reclaim)
        else:
            raise AssertionError("accepted reset returned to old guest")
        assert events == (["boot", "reclaim"] if shutdown else ["boot", "reclaim", "boot"])
        assert (supervisor.active is None) == shutdown
        assert supervisor.active is not old


if __name__ == "__main__":
    test_guest_halt()
    test_managed_restart()
    test_sync_send()
    test_ipc_values_cannot_supply_handles()
    test_dispatch_and_argument_packing()
    test_reserved_irq_and_unknown_id_return_nosys()
    test_guest_range_validation_precedes_access()
    print("[PASS] Syscall concept dispatch, NOSYS, and guest-range tests passed.")
