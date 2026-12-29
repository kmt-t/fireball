"""
docs/components/tier2_runtime/concepts/syscall_concept.py
Reference Concept Implementation: fireball_call dispatch and guest-range validation

This concept implementation covers the component-level invariants for the host
syscall boundary. vMMIO address translation remains the responsibility of
vmmio_concept.py.
"""

from collections.abc import Callable, Mapping
from struct import Struct
from types import MappingProxyType
from typing import NamedTuple, NoReturn, Protocol

from docs.components.tier2_runtime.concepts.vmmio_concept import VMMIOController

BACKS = [
    "components/tier2_runtime/runtime_syscall.md",
]


class WasiErrno:
    SUCCESS = 0
    ACCES = 2
    AGAIN = 6
    BADF = 8
    BUSY = 10
    CANCELED = 11
    FAULT = 21
    INVAL = 28
    MSGSIZE = 35
    NOENT = 44
    NOSPC = 51
    NOSYS = 52
    NOTRECOVERABLE = 56
    NOTSUP = 58
    PERM = 63
    SPIPE = 70
    NOTCAPABLE = 76


class SyscallResult(NamedTuple):
    errno: int
    handler: str | None
    packed_args: tuple[int, int, int, int, int, int]


class GuestExit(Exception):
    """Control transfer to the COOS exit boundary. No guest return value."""

    def __init__(self, code: int) -> None:
        self.code = code & 0xFFFF_FFFF
        super().__init__(self.code)


class GuestTrap(Exception):
    """The guest violated its execution protocol."""


def may_suspend(operation: str) -> bool:
    return operation in ("IPC_SEND", "IPC_RECV", "SYS_YIELD", "sched_yield")


class GuestSupervisor:
    """One managed guest. The scheduler supplies the current execution identity."""

    def __init__(self, boot: Callable[[], object | None] | None = None) -> None:
        self.boot = boot
        self.active = boot() if boot else None
        self.current: object | None = None
        self.busy = False
        self.stopping = False
        self.pending: str | None = None

    def _completion_status(self) -> int:
        if self.current is None or self.current is not self.active:
            return WasiErrno.ACCES
        if self.busy or self.pending:
            return WasiErrno.BUSY
        return WasiErrno.SUCCESS

    def finish_call(self, depth: int, result: object) -> object:
        """The caller depth comes from the runtime. Only the entry releases its task."""
        if depth > 0:
            return result
        status = self._completion_status()
        if status != WasiErrno.SUCCESS:
            raise GuestTrap(status)
        self.current = None
        return result

    def request(self, action: str, code: int = 0) -> int:
        if action == "SYS_RESET" and not self.boot:
            return WasiErrno.NOSYS
        status = self._completion_status()
        if status != WasiErrno.SUCCESS:
            return status
        if self.stopping and action == "SYS_RESET":
            return WasiErrno.BUSY
        self.pending = action
        raise GuestExit(code)

    def exited(self, owner: object, reclaim: Callable[[], None]) -> None:
        if not self.pending or owner is not self.active:
            return
        action, self.pending = self.pending, None
        self.current = None
        self.active = None
        reclaim()
        if action == "SYS_RESET" and not self.stopping and self.boot:
            self.active = self.boot()


WASI_IOVEC = Struct("<II")
WASI_FDSTAT = Struct("<BxH4xQQ")
_FDFLAG_NONBLOCK = 4
WASI_RIGHT_FD_READ = 1 << 1
WASI_RIGHT_FD_WRITE = 1 << 6


def _stdio_stat(fd: int) -> tuple[int, int] | None:
    if fd == 0:
        return _FDFLAG_NONBLOCK, WASI_RIGHT_FD_READ
    if fd in (1, 2):
        return 0, WASI_RIGHT_FD_WRITE
    return None


class FileTransfer(Protocol):
    """Synchronous, validated spans. No guest address or retained buffer."""

    def move(self, chunk: memoryview) -> int | None: ...
    def finish(self, requested: int, transferred: int) -> int: ...


class WasiFile(Protocol):
    @property
    def rights(self) -> int: ...
    def tell(self) -> int: ...
    def seek(self, offset: int, whence: int) -> int | None: ...
    def prepare(self, read: bool, offset: int | None) -> FileTransfer | int: ...


class WasiFileBackend(Protocol):
    def lookup(self, fd: int) -> WasiFile | None: ...
    def close(self, fd: int) -> bool: ...


class WasiStdio:
    """One guest view shared by Preview 1 and raw 0x80..0x82."""

    def __init__(
        self, controller: VMMIOController, ram: bytearray, files: WasiFileBackend | None = None
    ):
        self._files = files
        self._open_mask = 0b111
        self.hal = controller.hal
        self.ram = ram
        self.stdin = bytearray()
        self.stdin_eof = True  # No more bytes will arrive after the buffered input.
        self.stdout = bytearray()
        self.stderr = bytearray()

    def _file(self, fd: int) -> WasiFile | None:
        return self._files.lookup(fd) if fd >= 3 and self._files is not None else None

    def is_open(self, fd: int) -> bool:
        if fd >= 3:
            return self._file(fd) is not None
        return 0 <= fd <= 2 and bool(self._open_mask & (1 << fd))

    def close(self, fd: int) -> int:
        if fd >= 3:
            if self._files is None or not self._files.close(fd):
                return WasiErrno.BADF
        elif self.is_open(fd):
            self._open_mask &= ~(1 << fd)
        else:
            return WasiErrno.BADF
        return WasiErrno.SUCCESS

    def seek(self, fd: int, offset: int = 0, whence: int = 0, out: int = 0) -> int:
        file = self._file(fd)
        if file is None:
            return WasiErrno.SPIPE if self.is_open(fd) else WasiErrno.BADF
        if not 0 <= out <= len(self.ram) - 8:
            return WasiErrno.FAULT
        position = file.seek(offset, whence)
        if position is None:
            return WasiErrno.INVAL
        self.ram[out : out + 8] = position.to_bytes(8, "little")
        return WasiErrno.SUCCESS

    def tell(self, fd: int, out: int) -> int:
        file = self._file(fd)
        if file is None:
            return WasiErrno.SPIPE if self.is_open(fd) else WasiErrno.BADF
        if not 0 <= out <= len(self.ram) - 8:
            return WasiErrno.FAULT
        self.ram[out : out + 8] = file.tell().to_bytes(8, "little")
        return WasiErrno.SUCCESS

    def fdstat_get(self, fd: int, out: int) -> int:
        if not self.is_open(fd):
            return WasiErrno.BADF
        if not 0 <= out <= len(self.ram) - WASI_FDSTAT.size:
            return WasiErrno.FAULT
        file = self._file(fd)
        if file is not None:
            WASI_FDSTAT.pack_into(self.ram, out, 4, 0, file.rights, 0)
        else:
            stat = _stdio_stat(fd)
            assert stat is not None
            WASI_FDSTAT.pack_into(self.ram, out, 2, *stat, 0)
        return WasiErrno.SUCCESS

    def fdstat_set_flags(self, fd: int, _flags: int) -> int:
        return WasiErrno.NOTCAPABLE if self.is_open(fd) else WasiErrno.BADF

    def pread(self, fd: int, table: int, count: int, offset: int, out: int) -> int:
        return self._io(0x81, fd, table, count, out, offset)

    def pwrite(self, fd: int, table: int, count: int, offset: int, out: int) -> int:
        return self._io(0x80, fd, table, count, out, offset)

    def call(self, op: int, fd: int, table: int, count: int, out: int) -> int:
        return self._io(op, fd, table, count, out, None)

    def _io(self, op: int, fd: int, table: int, count: int, out: int, offset: int | None) -> int:
        if not self.is_open(fd):
            return WasiErrno.BADF
        file = self._file(fd)
        if file is not None:
            if op not in (0x80, 0x81):
                return WasiErrno.NOSYS
            transfer = file.prepare(op == 0x81, offset)
            if isinstance(transfer, int):
                return transfer
            return self._iovecs(fd, table, count, out, None, transfer, op == 0x81)
        if offset is not None:
            return WasiErrno.SPIPE
        if (op, fd) == (0x80, 2):
            return self._iovecs(fd, table, count, out, None)
        if (op, fd) not in ((0x80, 1), (0x81, 0)):
            return WasiErrno.BADF
        handle = self.hal.lend(0, "rx" if fd == 0 else "tx")
        if handle is None:
            return WasiErrno.AGAIN
        try:
            return self._iovecs(fd, table, count, out, handle)
        finally:
            if not self.hal.release(handle):
                raise AssertionError("WASI lost its HAL buffer loan")

    def _stdio_chunk(self, handle: int, fd: int, ptr: int, size: int) -> int:
        slot = self.hal.buffers[0][1]
        n = min(size, len(slot))
        if fd == 1:
            slot[:n] = self.ram[ptr : ptr + n]
        if not self.hal.begin(handle, "rx" if fd == 0 else "tx"):
            raise AssertionError("WASI failed to start HAL transfer")
        if fd == 0:
            n = min(n, len(self.stdin))
            slot[:n] = self.stdin[:n]
            del self.stdin[:n]
        else:
            self.stdout.extend(slot[:n])
        if not self.hal.finish(handle, n):
            raise AssertionError("WASI lost its HAL transfer")
        if fd == 0:
            self.ram[ptr : ptr + n] = slot[:n]
        return n

    def _iovecs(
        self,
        fd: int,
        table: int,
        count: int,
        out: int,
        handle: int | None,
        transfer: FileTransfer | None = None,
        file_read: bool = False,
    ) -> int:
        ram = self.ram
        if not (
            0 <= out <= len(ram) - 4
            and 0 <= table <= len(ram)
            and 0 <= count <= (len(ram) - table) // WASI_IOVEC.size
        ):
            return WasiErrno.FAULT
        end = table + WASI_IOVEC.size * count
        positions = range(table, end, WASI_IOVEC.size)
        requested = 0
        for pos in positions:
            ptr, size = WASI_IOVEC.unpack_from(ram, pos)
            requested += size
            if ptr + size > len(ram) or requested > 0xFFFFFFFF:
                return WasiErrno.FAULT
            if (fd == 0 or file_read) and size and ptr < end and table < ptr + size:
                return WasiErrno.FAULT
        total = 0
        for pos in positions if requested else ():
            ptr, size = WASI_IOVEC.unpack_from(ram, pos)
            if transfer is not None:
                n = transfer.move(memoryview(ram)[ptr : ptr + size])
                if n is None:
                    assert total == 0
                    return WasiErrno.FAULT
                assert 0 <= n <= size
                total += n
                if n < size:
                    break
                continue
            if handle is None:
                self.stderr.extend(memoryview(ram)[ptr : ptr + size])
                total += size
                continue
            while size:
                n = self._stdio_chunk(handle, fd, ptr, size)
                if not n:
                    break
                ptr += n
                size -= n
                total += n
            if size:  # Short read ends the entire transfer.
                break
        if fd == 0 and requested and total == 0 and not self.stdin_eof:
            return WasiErrno.AGAIN
        if transfer is not None:
            errno = transfer.finish(requested, total)
            if errno != WasiErrno.SUCCESS:
                assert total == 0
                return errno
        ram[out : out + 4] = total.to_bytes(4, "little")
        return WasiErrno.SUCCESS


class WasiRandom:
    """Synchronously lend only the checked portion of this guest's linear RAM."""

    def __init__(self, ram: bytearray, fill: Callable[[memoryview], None]) -> None:
        self.ram = ram
        self.fill = fill

    def random_get(self, ptr: int, length: int) -> int:
        ptr &= 0xFFFF_FFFF
        length &= 0xFFFF_FFFF
        limit = len(self.ram)
        if ptr > limit or length > limit - ptr:
            return WasiErrno.FAULT
        if length:
            with memoryview(self.ram)[ptr : ptr + length] as loan:
                try:
                    self.fill(loan)
                except Exception as exc:
                    raise GuestTrap("random_get driver failed") from exc
        return WasiErrno.SUCCESS


class SyscallDispatcher:
    """Fixed-arity fireball_call dispatcher used by the concept tests."""

    handlers: Mapping[int, str] = MappingProxyType(
        {
            0x01: "SYS_YIELD",
            0x02: "SYS_HALT",
            0x03: "SYS_RESET",
            0x10: "MMIO_READ32",
            0x40: "IPC_SEND",
            0x41: "IPC_RECV",
            0x42: "IPC_LOOKUP",
            0x43: "IPC_REPLY",
            0x80: "WASI_FD_WRITE",
            0x81: "WASI_FD_READ",
            0x82: "WASI_FD_CLOSE",
            0x83: "WASI_CLOCK_TIME_GET",
            0x84: "WASI_PROC_EXIT",
            0x85: "WASI_RANDOM_GET",
        }
    )

    def __init__(
        self,
        guest_memory_size: int,
        supervisor: GuestSupervisor | None = None,
        *,
        stdio: WasiStdio | None = None,
        random: WasiRandom | None = None,
        clock_time_get: Callable[[int, int, int], int] | None = None,
        in_virq_handler: bool = False,
        ipc_calls: Mapping[int, Callable[[int, int, int, int], int]] | None = None,
    ) -> None:
        if random is not None and len(random.ram) != guest_memory_size:
            raise ValueError("random_get must use the guest RAM extent")
        self.random = random
        self.clock_time_get = clock_time_get
        self.stdio = stdio
        self.supervisor = supervisor
        self.in_virq_handler = in_virq_handler
        # Exercise dispatch and VIRQ gating only. The TS guest ABI tests cover payloads.
        self.ipc_calls = ipc_calls or {}
        if guest_memory_size <= 0:
            raise ValueError("guest_memory_size must be positive")
        self.guest_memory_size = guest_memory_size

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

    def proc_exit(self, code: int) -> NoReturn:
        if self.supervisor is None:
            raise GuestTrap(WasiErrno.NOSYS)
        # Acceptance transfers control with GuestExit. No errno can return to WASI.
        status = self.supervisor.request("SYS_HALT", code)
        raise GuestTrap(status)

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
        if self.in_virq_handler and may_suspend(handler):
            raise GuestTrap("VIRQ_WAIT")
        if handler == "WASI_PROC_EXIT":
            self.proc_exit(packed_args[0])
        if syscall_id == 0x85:
            errno = self.random.random_get(*packed_args[:2]) if self.random else WasiErrno.NOSYS
            return SyscallResult(errno, handler, packed_args)
        if syscall_id == 0x83:
            errno = (
                self.clock_time_get(*packed_args[:3]) if self.clock_time_get else WasiErrno.NOSYS
            )
            return SyscallResult(errno, handler, packed_args)
        if syscall_id == 0x82:
            errno = self.stdio.close(packed_args[0]) if self.stdio else WasiErrno.NOSYS
            return SyscallResult(errno, handler, packed_args)
        if guest_range is not None:
            if syscall_id in (0x80, 0x81) and self.stdio and not self.stdio.is_open(packed_args[0]):
                return SyscallResult(WasiErrno.BADF, handler, packed_args)
            if not self.validate_guest_range(*guest_range):
                return SyscallResult(WasiErrno.FAULT, handler, packed_args)
        if syscall_id in (0x80, 0x81):
            errno = self.stdio.call(syscall_id, *packed_args[:4]) if self.stdio else WasiErrno.NOSYS
            return SyscallResult(errno, handler, packed_args)
        if handler in ("SYS_HALT", "SYS_RESET"):
            errno = self.supervisor.request(handler) if self.supervisor else WasiErrno.NOSYS
            return SyscallResult(errno, handler, packed_args)
        if 0x40 <= syscall_id <= 0x43:
            call = self.ipc_calls.get(syscall_id)
            if call is None:
                return SyscallResult(WasiErrno.NOSYS, handler, packed_args)
            return SyscallResult(call(*packed_args[:4]), handler, packed_args)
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


def test_virq_dispatch_before_ipc() -> None:
    calls = 0

    def perform(a: int, b: int, c: int, d: int) -> int:
        nonlocal calls
        calls += 1
        return WasiErrno.SUCCESS

    dispatcher = SyscallDispatcher(
        256, in_virq_handler=True, ipc_calls=dict.fromkeys((0x40, 0x41, 0x42), perform)
    )
    for op in (0x40, 0x41, 0x01):
        try:
            dispatcher.fireball_call(op, 1, 64, 8, 160)
        except GuestTrap as trap:
            assert trap.args == ("VIRQ_WAIT",)
        else:
            raise AssertionError(op)
    assert calls == 0
    dispatcher.fireball_call(0x42)
    assert calls == 1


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
    ctrl = VMMIOController(current_task=lambda: 7)
    io = WasiStdio(ctrl, bytearray(1024))
    dispatcher = SyscallDispatcher(guest_memory_size=1024, stdio=io)
    valid = dispatcher.fireball_call(0x80, 1, guest_range=(100, 924))
    previous = ctrl.hal.handle
    invalid = dispatcher.fireball_call(0x80, 1, guest_range=(100, 925))
    overflow = dispatcher.fireball_call(0x80, 1, guest_range=(0xFFFF_FFF0, 32))
    assert ctrl.hal.handle == previous and ctrl.hal.loan is None
    assert valid.errno == WasiErrno.SUCCESS
    assert invalid.errno == WasiErrno.FAULT
    assert overflow.errno == WasiErrno.FAULT


def test_wasi_close() -> None:
    ctrl = VMMIOController(current_task=lambda: 7, buffers=[(0, bytearray(2))])
    ram = bytearray(128)
    io = WasiStdio(ctrl, ram)
    d = SyscallDispatcher(len(ram), stdio=io)
    WASI_IOVEC.pack_into(ram, 32, 64, 1)
    io.stdin.extend(b"A")
    held = ctrl.hal.lend(0, "tx")
    assert held is not None
    before = bytes(ram)
    for fd in range(3):
        assert io.seek(fd) == WasiErrno.SPIPE
        assert d.fireball_call(0x82, fd).errno == 0
        assert io.close(fd) == WasiErrno.BADF
        assert io.seek(fd) == WasiErrno.BADF
        assert io.fdstat_get(fd, 127) == WasiErrno.BADF
        assert io.fdstat_set_flags(fd, 0) == WasiErrno.BADF
        op = 0x81 if fd == 0 else 0x80
        assert d.fireball_call(op, fd, 32, 1, 16).errno == WasiErrno.BADF
        assert d.fireball_call(op, fd, 127, 1, 16, guest_range=(127, 8)).errno == WasiErrno.BADF
        assert [io.is_open(i) for i in range(3)] == [i > fd for i in range(3)]
        assert ram == before and io.stdin == b"A" and not io.stdout and not io.stderr
        assert ctrl.hal.loan is not None
    assert ctrl.hal.release(held)
    fresh = WasiStdio(ctrl, ram)
    assert all(fresh.is_open(fd) and not io.is_open(fd) for fd in range(3))
    assert fresh.call(0x80, 1, 32, 1, 16) == 0


def test_wasi_stdio_stat() -> None:
    ctrl = VMMIOController(current_task=lambda: 7, buffers=[(0, bytearray(2))])
    ram = bytearray(128)
    io = WasiStdio(ctrl, ram)
    for fd, expected in [(0, (2, 4, 2, 0)), (1, (2, 0, 64, 0)), (2, (2, 0, 64, 0))]:
        assert io.fdstat_get(fd, 105) == WasiErrno.FAULT
        assert io.fdstat_get(fd, 104) == 0
        assert WASI_FDSTAT.unpack_from(ram, 104) == expected
        for flags in (0, 4, 0xFFFF):
            before = bytes(ram)
            assert io.fdstat_set_flags(fd, flags) == WasiErrno.NOTCAPABLE
            assert ram == before
            ram[104:] = bytes(24)
            assert io.fdstat_get(fd, 104) == 0
            assert WASI_FDSTAT.unpack_from(ram, 104) == expected
    for fd in (-1, 3):
        assert io.fdstat_set_flags(fd, 4) == WasiErrno.BADF


def test_wasi_nonblocking_read() -> None:
    ctrl = VMMIOController(current_task=lambda: 7, buffers=[(0, bytearray(2))])
    ram = bytearray(128)
    io = WasiStdio(ctrl, ram)
    io.stdin_eof = False
    d = SyscallDispatcher(len(ram), stdio=io)
    io.stdin.extend(b"A")
    WASI_IOVEC.pack_into(ram, 32, 64, 0)
    for count in (0, 1):
        ram[16] = 99
        assert d.fireball_call(0x81, 0, 32, count, 16).errno == 0
        assert ram[16:20] == bytes(4) and io.stdin == b"A"
    WASI_IOVEC.pack_into(ram, 40, 64, 2)
    assert io.call(0x81, 0, 32, 2, 16) == 0
    assert ram[64] == 65 and ram[16] == 1

    # nread aliases the second destination pointer.
    before = bytes(ram)
    assert d.fireball_call(0x81, 0, 32, 2, 40).errno == WasiErrno.AGAIN
    assert ram == before and ctrl.hal.loan is None and not ctrl.ptes
    io.stdin.extend(b"BC")
    assert d.fireball_call(0x81, 0, 32, 2, 40).errno == 0
    assert ram[64:66] == b"BC" and ram[40:44] == (2).to_bytes(4, "little")
    io.stdin_eof = True
    assert io.call(0x81, 0, 32, 2, 16) == 0
    assert ram[16:20] == bytes(4)


def test_wasi_iovec_overlap() -> None:
    ctrl = VMMIOController(current_task=lambda: 7, buffers=[(0, bytearray(2))])
    ram = bytearray(128)
    io = WasiStdio(ctrl, ram)
    io.stdin.extend(b"ab")
    d = SyscallDispatcher(len(ram), stdio=io)
    ram[16] = 99
    for first, second in [
        ((40, 1), (64, 1)),
        ((64, 1), (31, 2)),
        ((64, 1), (47, 2)),
        ((64, 1), (32, 1)),
    ]:
        WASI_IOVEC.pack_into(ram, 32, *first)
        WASI_IOVEC.pack_into(ram, 40, *second)
        before = bytes(ram)
        assert d.fireball_call(0x81, 0, 32, 2, 16).errno == WasiErrno.FAULT
        assert ram == before and io.stdin == b"ab"
        assert ctrl.hal.loan is None and not ctrl.ptes

    WASI_IOVEC.pack_into(ram, 32, 31, 1)
    WASI_IOVEC.pack_into(ram, 40, 48, 1)
    assert io.call(0x81, 0, 32, 2, 40) == 0
    assert ram[31] == 97 and ram[48] == 98 and ram[40:44] == (2).to_bytes(4, "little")
    WASI_IOVEC.pack_into(ram, 32, 33, 0)
    assert io.call(0x81, 0, 32, 1, 16) == 0 and ram[16] == 0
    WASI_IOVEC.pack_into(ram, 32, 32, 8)
    expected = bytes(ram[32:40])
    assert io.call(0x80, 1, 32, 1, 32) == 0
    assert io.stdout == expected and ram[32] == 8

    io.stdin.extend(b"xyz")
    WASI_IOVEC.pack_into(ram, 32, 64, 2)
    WASI_IOVEC.pack_into(ram, 40, 65, 2)
    assert io.call(0x81, 0, 32, 2, 16) == 0
    assert ram[64:67] == b"xz\x00" and ram[16] == 3


def test_wasi_hal_context() -> None:
    actor: int | None = None
    ctrl = VMMIOController(current_task=lambda: actor, buffers=[(0, bytearray(2))])
    ram = bytearray(64)
    ram[:8] = bytes([32, 0, 0, 0, 3, 0, 0, 0])
    io = WasiStdio(ctrl, ram)
    io.stdin.extend(b"abc")
    d = SyscallDispatcher(len(ram), stdio=io)
    try:
        d.fireball_call(0x81, 0, 0, 1, 16)
    except AssertionError as exc:
        assert "running COOS task" in str(exc)
    else:
        raise AssertionError("missing actor")
    assert not ctrl.ptes and ctrl.hal.loan is None
    actor = 7
    assert d.fireball_call(0x81, 0, 0, 1, 63).errno == WasiErrno.FAULT
    assert not ctrl.ptes and io.stdin == b"abc"
    assert io.call(0x81, 0, 0, 1, 16) == 0
    assert not ctrl.ptes and ram[32:35] == b"abc"
    assert d.fireball_call(0x80, 1, 0, 1, 16).errno == 0
    assert io.stdout == b"abc" and ram[16] == 3 and not ctrl.ptes
    assert ctrl.hal.buffers[0][1] == bytes(2)
    held = ctrl.hal.lend(0, "tx")
    assert held is not None
    assert io.call(0x80, 1, 0, 1, 16) == WasiErrno.AGAIN
    assert io.call(0x80, 2, 0, 1, 16) == 0 and io.stderr == b"abc"
    assert ctrl.hal.release(held)


def test_proc_exit() -> None:
    for direct in (False, True):
        supervisor = GuestSupervisor(object)
        dispatcher = SyscallDispatcher(64, supervisor=supervisor)
        owner = supervisor.active
        assert owner is not None

        def invoke() -> None:
            if direct:
                dispatcher.proc_exit(-1)
            else:
                dispatcher.fireball_call(0x84, -1)

        for current, busy, reason in (
            (None, False, WasiErrno.ACCES),
            (owner, True, WasiErrno.BUSY),
        ):
            supervisor.current, supervisor.busy = current, busy
            try:
                invoke()
            except GuestTrap as trap:
                assert trap.args == (reason,)
                assert supervisor.pending is None and supervisor.active is owner
            else:
                raise AssertionError("proc_exit returned an errno")
        supervisor.busy = False
        reclaimed: list[object] = []
        try:
            invoke()
        except GuestExit as result:
            assert result.code == 0xFFFF_FFFF
            supervisor.exited(owner, lambda: reclaimed.append(owner))
            assert reclaimed == [owner] and supervisor.active is None
        else:
            raise AssertionError("proc_exit returned to guest")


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
    test_virq_dispatch_before_ipc()
    test_wasi_close()
    test_wasi_stdio_stat()
    test_wasi_nonblocking_read()
    test_wasi_iovec_overlap()
    test_wasi_hal_context()
    test_proc_exit()
    test_guest_halt()
    test_managed_restart()
    test_dispatch_and_argument_packing()
    test_reserved_irq_and_unknown_id_return_nosys()
    test_guest_range_validation_precedes_access()
    print("[PASS] Syscall concept dispatch, NOSYS, and guest-range tests passed.")
