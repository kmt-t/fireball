"""Host-only fixed-size file driver and TEST-INT-103 integration checks."""

from typing import NamedTuple

from docs.components.tier2_runtime.concepts.syscall_concept import (
    WASI_FDSTAT,
    WASI_IOVEC,
    WASI_RIGHT_FD_READ,
    WASI_RIGHT_FD_WRITE,
    FileTransfer,
    SyscallDispatcher,
    WasiErrno,
    WasiStdio,
)
from docs.components.tier2_runtime.concepts.vmmio_concept import VMMIOController

BACKS = ["components/tier3_platform/platform_driver.md"]


class WasiFileGrant(NamedTuple):
    data: bytearray
    read: bool
    write: bool


class _OpenFile:
    def __init__(self, grant: WasiFileGrant):
        assert grant.read or grant.write
        self.grant = grant
        self.position = 0

    @property
    def rights(self) -> int:
        g = self.grant
        return (
            (1 << 2)
            | (1 << 5)
            | (WASI_RIGHT_FD_READ if g.read else 0)
            | (WASI_RIGHT_FD_WRITE if g.write else 0)
        )

    def tell(self) -> int:
        return self.position

    def seek(self, offset: int, whence: int) -> int | None:
        if whence not in (0, 1, 2):
            return None
        size = len(self.grant.data)
        position = (0, self.position, size)[whence] + offset
        if not 0 <= position <= size:
            return None
        self.position = position
        return position

    def prepare(self, read: bool, offset: int | None) -> FileTransfer | int:
        if not (self.grant.read if read else self.grant.write):
            return WasiErrno.NOTCAPABLE
        if offset is not None and not 0 <= offset <= len(self.grant.data):
            return WasiErrno.INVAL
        return _Transfer(self, read, offset)


class _Transfer:
    def __init__(self, file: _OpenFile, read: bool, offset: int | None):
        self.file = file
        self.read = read
        self.sequential = offset is None
        self.position = file.position if offset is None else offset

    def move(self, chunk: memoryview) -> int | None:
        data = memoryview(self.file.grant.data)
        if chunk.obj is data.obj:
            return None
        n = min(len(chunk), len(data) - self.position)
        span = data[self.position : self.position + n]
        if self.read:
            chunk[:n] = span
        else:
            span[:] = chunk[:n]
        self.position += n
        return n

    def finish(self, requested: int, transferred: int) -> int:
        if not self.read and requested > 0 and transferred == 0:
            return WasiErrno.NOSPC
        if self.sequential:
            self.file.position = self.position
        return WasiErrno.SUCCESS


class HostVfs:
    """One backend per guest, with storage retained by the host."""

    def __init__(self, grants: tuple[WasiFileGrant, ...]):
        self._files = {fd: _OpenFile(g) for fd, g in enumerate(grants, 3)}

    def lookup(self, fd: int) -> _OpenFile | None:
        return self._files.get(fd)

    def close(self, fd: int) -> bool:
        return self._files.pop(fd, None) is not None


def test_wasi_positioned_io() -> None:
    ctrl = VMMIOController(current_task=lambda: None)
    data = bytearray(b"key=ABCD")
    ram = bytearray(128)
    io = WasiStdio(
        ctrl, ram, HostVfs((WasiFileGrant(data, True, False), WasiFileGrant(data, False, True)))
    )
    WASI_IOVEC.pack_into(ram, 0, 96, 2)
    WASI_IOVEC.pack_into(ram, 8, 100, 2)
    WASI_IOVEC.pack_into(ram, 16, 104, 1)
    WASI_IOVEC.pack_into(ram, 24, 127, 2)
    ram[32:88] = bytes([255]) * 56
    for fd in (3, 4):
        assert io.seek(fd, 2, 0, 32) == 0
    before = bytes(ram)
    assert io.pread(4, 0, 1, 0, 40) == WasiErrno.NOTCAPABLE
    assert io.pwrite(3, 0, 1, 0, 40) == WasiErrno.NOTCAPABLE
    assert io.pread(3, 0, 1, 1 << 32, 40) == WasiErrno.INVAL
    assert io.pwrite(4, 0, 1, (1 << 64) - 1, 40) == WasiErrno.INVAL
    assert io.pwrite(4, 0, 1, 8, 40) == WasiErrno.NOSPC
    assert io.pread(3, 16, 2, 0, 40) == WasiErrno.FAULT
    assert io.pwrite(4, 16, 2, 0, 40) == WasiErrno.FAULT
    assert io.tell(3, 121) == WasiErrno.FAULT
    for fd in (0, 1, 2, 5):
        expected = WasiErrno.SPIPE if fd < 3 else WasiErrno.BADF
        assert (
            io.tell(fd, 32) == io.pread(fd, 0, 1, 0, 40) == io.pwrite(fd, 0, 1, 0, 40) == expected
        )
    assert ram == before and data == b"key=ABCD"
    assert io.pread(3, 0, 2, 4, 40) == 0
    assert ram[96:98] + ram[100:102] == b"ABCD"
    assert io.tell(3, 48) == 0
    assert io.pwrite(4, 0, 2, 5, 56) == 0 and data == b"key=AABC"
    assert io.tell(4, 64) == 0
    assert io.call(0x81, 3, 16, 1, 72) == 0 and ram[104] == ord("y")
    assert io.tell(3, 80) == 0
    assert [int.from_bytes(ram[i : i + 8], "little") for i in (48, 64, 80)] == [2, 2, 3]
    assert [int.from_bytes(ram[i : i + 4], "little") for i in (40, 56, 72)] == [4, 3, 1]
    assert io.pread(3, 0, 1, 8, 40) == 0 and ram[40:44] == bytes(4)
    assert io.pwrite(4, 0, 0, 8, 56) == 0 and ram[56:60] == bytes(4)
    assert io.close(3) == 0
    assert io.tell(3, 32) == io.pread(3, 0, 1, 0, 40) == io.pwrite(3, 0, 1, 0, 40) == WasiErrno.BADF


def test_wasi_file_grants() -> None:
    ctrl = VMMIOController(current_task=lambda: None)
    ram = bytearray(128)
    data = bytearray(b"key=ABCD")
    grants = (
        WasiFileGrant(data, True, True),
        WasiFileGrant(data, True, False),
        WasiFileGrant(data, False, True),
    )
    assert not WasiStdio(ctrl, ram).is_open(3)
    io = WasiStdio(ctrl, ram, HostVfs(grants))
    d = SyscallDispatcher(len(ram), stdio=io)
    WASI_IOVEC.pack_into(ram, 0, 80, 1)
    WASI_IOVEC.pack_into(ram, 8, 84, 1)
    WASI_IOVEC.pack_into(ram, 16, 88, 2)
    WASI_IOVEC.pack_into(ram, 24, 92, 4)
    ram[88:90] = b"XY"
    before = bytes(ram)
    assert io.seek(3, -1, 0, 32) == WasiErrno.INVAL
    assert io.seek(3, 1, 2, 32) == WasiErrno.INVAL
    assert io.seek(3, 0, 3, 32) == WasiErrno.INVAL
    assert io.seek(3, 1, 0, 121) == WasiErrno.FAULT
    assert io.call(0x80, 4, 16, 1, 40) == WasiErrno.NOTCAPABLE
    assert io.call(0x81, 5, 16, 1, 40) == WasiErrno.NOTCAPABLE
    assert io.call(0x81, 6, 16, 1, 40) == WasiErrno.BADF
    assert io.fdstat_set_flags(3, 4) == WasiErrno.NOTCAPABLE
    assert ram == before and data == b"key=ABCD"
    assert io.seek(3, 4, 1, 32) == 0
    assert d.fireball_call(0x81, 3, 0, 2, 40).errno == 0
    assert (ram[80], ram[84], ram[40]) == (65, 66, 2)
    assert io.seek(3, -1, 1, 48) == 0
    assert d.fireball_call(0x80, 3, 16, 1, 56).errno == 0
    assert data == b"key=AXYD" and ram[56] == 2
    assert io.seek(3, -2, 2, 64) == 0
    assert [int.from_bytes(ram[i : i + 8], "little") for i in (32, 48, 64)] == [4, 5, 6]
    assert io.call(0x81, 3, 24, 1, 72) == 0 and ram[92:94] == b"YD" and ram[72] == 2
    assert io.call(0x80, 3, 16, 1, 72) == WasiErrno.NOSPC and ram[72] == 2
    assert io.call(0x81, 3, 24, 1, 72) == 0 and ram[72] == 0
    assert d.fireball_call(0x82, 3).errno == 0
    assert io.close(3) == io.seek(3) == io.fdstat_get(3, 96) == WasiErrno.BADF
    assert io.fdstat_get(4, 96) == 0 and WASI_FDSTAT.unpack_from(ram, 96) == (4, 0, 38, 0)
    assert io.call(0x81, 4, 24, 1, 72) == 0 and ram[92:96] == b"key="
    fresh = WasiStdio(ctrl, ram, HostVfs(grants))
    assert fresh.call(0x81, 3, 24, 1, 72) == 0 and ram[92:96] == b"key="
    assert not ctrl.ptes and data == b"key=AXYD"


if __name__ == "__main__":
    test_wasi_positioned_io()
    test_wasi_file_grants()
