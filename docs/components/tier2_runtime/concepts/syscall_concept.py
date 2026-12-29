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

from docs.components.tier1_interface.concepts.ipc_router_concept import (
    IPC_KV_BYTES,
    IPC_RESPONSE_PENDING,
    Channel,
    IPCMessage,
    IPCRouter,
    Role,
    valid_kv_batch,
)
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


IPC_ERRNO = MappingProxyType(
    {
        "COMPLETED": WasiErrno.SUCCESS,
        "ERR_PERMISSION_DENIED": WasiErrno.PERM,
        "ERR_NOT_FOUND": WasiErrno.NOENT,
        "ERR_BUSY": WasiErrno.BUSY,
        "ERR_MESSAGE_TOO_LARGE": WasiErrno.MSGSIZE,
        "ERR_INVALID_OWNERSHIP": WasiErrno.INVAL,
        "ERR_INVALID_RESPONSE": WasiErrno.INVAL,
        "ERR_CANCELLED": WasiErrno.CANCELED,
        "ERR_RECOVERY_FAILED": WasiErrno.NOTRECOVERABLE,
    }
)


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
        send: Callable[[int, int, int, int], int] | None = None,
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
        self.ipc_calls = dict(ipc_calls or {})
        if send is not None:
            self.ipc_calls[0x40] = send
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
            if syscall_id == 0x43:
                _, _, off, length = packed_args[:4]
                if length > IPC_KV_BYTES:
                    return SyscallResult(WasiErrno.MSGSIZE, handler, packed_args)
                if length and not self.validate_guest_range(off, length):
                    return SyscallResult(WasiErrno.FAULT, handler, packed_args)
            if syscall_id == 0x40:
                _, off, length, ptr = packed_args[:4]
                if length > IPC_KV_BYTES:
                    return SyscallResult(WasiErrno.MSGSIZE, handler, packed_args)
                if not self.validate_guest_range(
                    off, IPC_KV_BYTES
                ) or not self.validate_guest_range(ptr, 8):
                    return SyscallResult(WasiErrno.FAULT, handler, packed_args)
                if off < ptr + 8 and ptr < off + IPC_KV_BYTES:
                    return SyscallResult(WasiErrno.INVAL, handler, packed_args)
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


def lookup_handle(router: IPCRouter, uri: str, output: memoryview) -> int:
    """The caller has validated the URI and the four-byte output range."""
    status, channel = router.lookup(uri)
    if channel is not None:
        assert status == "COMPLETED"
        output[:] = (channel.slot.number + 1).to_bytes(4, "little")
    return IPC_ERRNO[status]


def read_kv(data: bytes) -> list[tuple[int, int]]:
    if len(data) % 8 or len(data) > IPC_KV_BYTES:
        raise ValueError("Invalid KV length")
    rows: list[tuple[int, int]] = []
    for i in range(0, len(data), 8):
        value = int.from_bytes(data[i : i + 4], "little")
        key = int.from_bytes(data[i + 4 : i + 8], "little")
        if key >> 24 == 0x41 and (not value >> 16 or not value & 0xFFFF):
            raise ValueError("Invalid resource representation")
        rows.append((key, value))
    if not valid_kv_batch(rows):
        raise ValueError("Invalid KV batch")
    return rows


def write_kv(entries: list[tuple[int, int]]) -> bytes:
    return b"".join(v.to_bytes(4, "little") + k.to_bytes(4, "little") for k, v in entries)


def receive_bound(
    router: IPCRouter, output: memoryview | None = None
) -> tuple[int, IPCMessage | None] | None:
    """No result while waiting. A permission failure completes immediately."""
    if output is not None and len(output) < IPC_KV_BYTES:
        return WasiErrno.MSGSIZE, None
    try:
        message = router.receive()
    except PermissionError as error:
        return IPC_ERRNO[error.args[0]], None
    if message is None:
        return None
    try:
        data = write_kv(message.entries)
        read_kv(data)
    except (ValueError, OverflowError) as error:
        raise GuestTrap("Invalid delivered KV") from error
    if output is not None:
        output[: len(data)] = data
    return IPC_ERRNO["COMPLETED"], message


def reply_bound(router: IPCRouter, request: IPCMessage, code: int, data: bytes = b"") -> int:
    if len(data) > IPC_KV_BYTES:
        return WasiErrno.MSGSIZE
    try:
        additions = read_kv(data)
    except ValueError:
        return WasiErrno.INVAL
    return IPC_ERRNO[router.reply(request, code, additions)]


def send_on_bound_channel(
    router: IPCRouter,
    channel: Channel,
    data: bytearray,
    length: int,
    output: memoryview,
    await_completion: Callable[[], None],
) -> int:
    """After preflight, only the Runtime hands control to COOS."""
    if length > IPC_KV_BYTES:
        return WasiErrno.MSGSIZE
    if len(data) < IPC_KV_BYTES or len(output) < 8:
        return WasiErrno.FAULT
    try:
        original = read_kv(bytes(data[:length]))
        request = IPCMessage(original)
    except ValueError:
        return WasiErrno.INVAL
    status, message = router.send(channel, request)
    if status != "COMPLETED":
        return IPC_ERRNO[status]
    assert isinstance(message, IPCMessage)
    await_completion()
    if message.cancelled:
        returned = dict(message.entries)
        for i, (key, _) in enumerate(original):
            if key >> 24 == 0x41:
                data[i * 8 : i * 8 + 4] = returned[key].to_bytes(4, "little")
        return IPC_ERRNO["ERR_RECOVERY_FAILED" if message.recovery_failed else "ERR_CANCELLED"]
    assert message.response_code != IPC_RESPONSE_PENDING
    payload = write_kv(message.entries)
    assert len(payload) <= IPC_KV_BYTES
    data[: len(payload)] = payload
    output[:4] = message.response_code.to_bytes(4, "little")
    output[4:8] = len(payload).to_bytes(4, "little")
    return WasiErrno.SUCCESS


def test_ipc_errno() -> None:
    """TEST-SYS-40/41/43/47/48: compare the ABI with independent numeric values."""
    uri = "fireball://hal/uart/0"
    router = IPCRouter([(uri, Role.HAL_UART)], capacity=4, reserved=(0, 1, 2))
    output = memoryview(bytearray(b"keep"))
    raw = (uri + "X").encode()

    def lookup(off: int, size: int, ptr: int, unused: int) -> int:
        assert ptr == 32
        return lookup_handle(router, raw[off : off + size].decode(), output)

    def unexpected_wait() -> NoReturn:
        raise AssertionError("Rejected send suspended")

    def receive(handle: int, off: int, size: int, ptr: int) -> int:
        result = receive_bound(router)
        assert result is not None and result[1] is None
        return result[0]

    dispatcher = SyscallDispatcher(64, ipc_calls={0x41: receive, 0x42: lookup})
    assert dispatcher.fireball_call(0x42, 0, len(uri), 32).errno == 0
    assert int.from_bytes(output, "little") == 4
    _, channel = router.lookup(uri)
    assert channel is not None
    router.current_task_role = Role.HAL_UART
    output[:] = b"keep"
    assert dispatcher.fireball_call(0x42, 0, len(uri), 32).errno == 63
    assert output == b"keep"
    assert dispatcher.fireball_call(0x42, 0, len(raw), 32).errno == 44
    assert output == b"keep"
    assert (
        send_on_bound_channel(
            router, channel, bytearray(64), 0, memoryview(bytearray(8)), unexpected_wait
        )
        == 63
    )
    assert output == b"keep" and channel._in_flight is None
    assert dispatcher.fireball_call(0x41, 4, 0, 64, 32).errno == 63
    assert channel.waiter is None and output == b"keep"
    router.current_service = router._running[0]
    assert receive_bound(router) is None and channel.waiter is router.current_service
    assert IPC_ERRNO["ERR_MESSAGE_TOO_LARGE"] == 35
    assert IPC_ERRNO["ERR_RECOVERY_FAILED"] == 56


def test_guest_message_boundary() -> None:
    """TEST-SYS-55/56: eight typed slots, no guest-specific envelope."""
    uri = "fireball://hal/uart/0"
    for size in range(9):
        router = IPCRouter([(uri, Role.HAL_UART)])
        channel = router._channels[0]
        rows = [(0x01000000 + i * 23, 0xFFFFFFFF - i) for i in range(size)]
        request = IPCMessage(read_kv(write_kv(rows[::-1])))
        assert router.send(channel, request)[0] == "COMPLETED"
        router.current_service = router._running[0]
        router.current_task_role, router.current_task_id = Role.HAL_UART, 2
        out = memoryview(bytearray([42] * 64))
        assert receive_bound(router, out[:63]) == (35, None)
        assert receive_bound(router, out) == (0, request)
        assert out == write_kv(rows) + bytes([42] * (64 - 8 * size))
        assert reply_bound(router, request, 7) == 0

    router = IPCRouter([(uri, Role.HAL_UART)])
    channel = router._channels[0]
    request = IPCMessage([(0x01000009, 123)])
    assert router.send(channel, request)[0] == "COMPLETED"
    request._entries[0] = (0xFF000002, 0)  # Inject corruption after admission.
    receiver = router._running[0]
    assert receiver is not None
    router.current_service = receiver
    router.current_task_role, router.current_task_id = Role.HAL_UART, 2
    out = memoryview(bytearray([42] * 64))
    try:
        receive_bound(router, out)
    except GuestTrap:
        router.receiver_failed(receiver)
    else:
        raise AssertionError("Corruption did not trap")
    assert out == bytes([42] * 64)
    assert request.cancelled and channel._in_flight is None


def test_sync_send() -> None:
    uri = "fireball://hal/gpio/0"
    for action in ("proc_exit", "return", "reply"):
        cancel = action != "reply"
        router = IPCRouter([(uri, Role.HAL_GPIO)])
        _, bound = router.lookup(uri)
        assert bound is not None
        channel: Channel = bound
        output = memoryview(bytearray(b"keepkeep"))
        results: list[int] = []

        def run_receiver() -> None:
            router.current_task_id = 3
            assert (
                send_on_bound_channel(router, channel, bytearray(64), 0, output, run_receiver)
                == WasiErrno.BUSY
            )
            router.current_task_role, router.current_task_id = Role.HAL_GPIO, 2
            receiver = router._running[channel.slot.service]
            assert receiver is not None
            router.current_service = receiver
            received = receive_bound(router)
            assert received is not None and received[0] == WasiErrno.SUCCESS
            message = received[1]
            assert isinstance(message, IPCMessage)
            assert not results and output == b"keepkeep"
            supervisor = GuestSupervisor()
            supervisor.active = supervisor.current = receiver
            supervisor.busy = channel._in_flight is message
            assert supervisor.finish_call(1, 23) == 23 and supervisor.current is receiver
            if cancel:
                try:
                    if action == "return":
                        supervisor.finish_call(0, 23)
                    else:
                        SyscallDispatcher(16, supervisor=supervisor).fireball_call(0x84, 42)
                except GuestTrap as trap:
                    assert trap.args == (WasiErrno.BUSY,) and supervisor.pending is None
                    router.receiver_failed(receiver)
                else:
                    raise AssertionError("guest completed before reply")
            else:
                receiver_calls = SyscallDispatcher(
                    16, ipc_calls={0x43: lambda _, code, _b, _c: reply_bound(router, message, code)}
                )
                assert receiver_calls.fireball_call(0x43, 0, IPC_RESPONSE_PENDING).errno == 28
                assert output == b"keepkeep"
                assert receiver_calls.fireball_call(0x43, 0, 77).errno == 0
                supervisor.busy = channel._in_flight is message
                assert supervisor.finish_call(0, 23) == 23
                assert supervisor.current is None and supervisor.active is receiver
            router.current_service = None
            router.current_task_role, router.current_task_id = Role.RUNTIME, 1

        def send(handle: int, off: int, length: int, ptr: int) -> int:
            assert (handle, off, length, ptr) == (1, 0, 8, 64)
            return send_on_bound_channel(
                router,
                channel,
                bytearray(write_kv([(0x01000007, 42)]) + bytes(56)),
                length,
                output,
                run_receiver,
            )

        dispatcher = SyscallDispatcher(72, send)
        assert dispatcher.fireball_call(0x40, 1, 0, 8, 65).errno == WasiErrno.FAULT
        assert dispatcher.fireball_call(0x40, 1, 0, 8, 63).errno == WasiErrno.INVAL
        results.append(dispatcher.fireball_call(0x40, 1, 0, 8, 64).errno)
        assert results == [WasiErrno.CANCELED if cancel else WasiErrno.SUCCESS]
        assert output == (
            b"keepkeep" if cancel else (77).to_bytes(4, "little") + (8).to_bytes(4, "little")
        )


def test_guest_reply_slots() -> None:
    """TEST-SYS-58: one shared block, rejected additions leave the request intact."""
    router = IPCRouter([("uart", Role.HAL_UART)])
    channel = router._channels[0]
    request = IPCMessage([(0x01000009, 77)])
    assert router.send(channel, request)[0] == "COMPLETED"
    router.current_service = router._running[0]
    router.current_task_id, router.current_task_role = 2, Role.HAL_UART
    assert router.receive() is request
    block = request._entries
    assert len(block) == 8
    raw = bytearray(64)

    def reply(_handle: int, code: int, off: int, length: int) -> int:
        return reply_bound(router, request, code, bytes(raw[off : off + length]))

    calls = SyscallDispatcher(64, ipc_calls={0x43: reply})
    assert calls.fireball_call(0x43, 0, 77, 57, 8).errno == WasiErrno.FAULT
    rows = [(0x01000000 + i, i) for i in range(8)]
    for extra, expected in (
        (rows, 35),
        (rows[:1] + request.entries, 28),
        ([(0x41000001, 0x10001)], 28),
    ):
        data = write_kv(extra)
        raw[: len(data)] = data
        assert calls.fireball_call(0x43, 0, 77, 0, len(data)).errno == expected
        assert (
            request.entries == [(0x01000009, 77)] and request.response_code == IPC_RESPONSE_PENDING
        )
    raw[:] = write_kv(rows)
    assert calls.fireball_call(0x43, 0, 77, 0, 56).errno == 0
    router.current_service = None
    router.current_task_id, router.current_task_role = 1, Role.RUNTIME
    assert request._entries is block and request.entries == [*rows[:7], (0x01000009, 77)]


def test_ipc_resource_binding() -> None:
    from docs.components.tier2_runtime.concepts.runtime_memory_concept import (
        FB_CONF_MEMORY_POOL_SIZE,
        FB_TASK_ID_FLIGHT,
        MemoryManager,
    )

    manager = MemoryManager()
    manager.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    block = manager.allocate_shared(1, 16).unwrap()
    handle = 0x10001
    views = {handle: block}

    class Loans:
        mapping_available = True

        def restore_mapping(self, task: int, h: int) -> bool:
            assert self.owns(task, h)
            return self.mapping_available

        def owns(self, task: int, h: int) -> bool:
            view = views.get(h)
            return view is not None and view._is_active and view.get_owner() == task

        def revoke(self, task: int, h: int) -> None:
            manager._revoke_from_ipc(views[h], task)

        def grant(self, task: int, h: int) -> int:
            manager._grant_from_ipc(views[h], task)
            renewed = h + 0x10000
            views[renewed] = manager.claim(task, views.pop(h).shm_id).unwrap()
            return renewed

    loans = Loans()
    router = IPCRouter([("uart", Role.HAL_UART)], resources=loans)
    channel = router._channels[0]
    out = memoryview(bytearray(b"keepkeep"))

    def unexpected() -> NoReturn:
        raise AssertionError("Invalid batch admitted")

    resource = (0x41000009, handle)
    for bad, expected in (
        (bytes(7), 28),
        (bytes(72), 35),
        (bytes(16), 28),
        (write_kv([resource, (0x4100000A, handle)]), 28),
        (write_kv([resource, (0x4100000A, handle + 1)]), 28),
    ):
        assert (
            send_on_bound_channel(
                router, channel, bytearray(bad.ljust(64, bytes(1))), len(bad), out, unexpected
            )
            == expected
        )
        assert views[handle].get_owner() == 1 and out == b"keepkeep"
        assert channel._in_flight is None

    def respond() -> None:
        assert manager.shm_slots[block.shm_id].owner == FB_TASK_ID_FLIGHT
        router.current_service = router._running[0]
        router.current_task_id, router.current_task_role = 2, Role.HAL_UART
        result = receive_bound(router)
        assert result is not None and result[1] is not None
        granted = dict(result[1].entries)[0x41000009]
        assert views[granted].get_owner() == 2
        if cancel:
            channel.cancel()
        else:
            assert reply_bound(router, result[1], 77, write_kv([(0x01000001, 123)])) == 0
        router.current_service = None
        router.current_task_id, router.current_task_role = 1, Role.RUNTIME

    data = bytearray(write_kv([resource, (0x01000009, handle)]) + bytes(48))
    for expected in (WasiErrno.NOTRECOVERABLE, WasiErrno.CANCELED, WasiErrno.SUCCESS):
        cancel = expected != WasiErrno.SUCCESS
        loans.mapping_available = expected != WasiErrno.NOTRECOVERABLE
        old = int.from_bytes(data[:4], "little")
        status = send_on_bound_channel(router, channel, data, 16, out, respond)
        assert status == expected
        rows = read_kv(bytes(data[: 16 if cancel else 24]))
        renewed = dict(rows)[resource[0]]
        assert old not in views and views[renewed].get_owner() == 1
        assert dict(rows)[0x01000009] == handle
        if cancel:
            assert out == b"keepkeep" and rows[0][0] == resource[0]
        else:
            assert rows[0] == (0x01000001, 123)
            assert int.from_bytes(out[:4], "little") == 77
            assert int.from_bytes(out[4:], "little") == 24
            views[renewed].release(1)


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
    test_ipc_errno()
    test_guest_message_boundary()
    test_sync_send()
    test_guest_reply_slots()
    test_ipc_resource_binding()
    test_dispatch_and_argument_packing()
    test_reserved_irq_and_unknown_id_return_nosys()
    test_guest_range_validation_precedes_access()
    print("[PASS] Syscall concept dispatch, NOSYS, and guest-range tests passed.")
