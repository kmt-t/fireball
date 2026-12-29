"""
docs/components/tier2_runtime/concepts/vmmio_concept.py
Reference Concept Implementation: vMMIO FlatMap Page Table & Direct-Mapped TLB
Implementation Invariants & Gotchas:
- GOTCHA-VMMIO-01: Guest RAM access (Bit 31 == 0) completely bypasses TLB with direct
  base addition and bound check, preserving peak memory throughput.
- GOTCHA-VMMIO-02: Folding XOR hash uniformly diffuses all 20 VPN bits across 32 slots,
  preventing inter-device cache conflict and TLB thrashing.
- GOTCHA-VMMIO-03: Shared memory revocation unmaps the PTE and immediately
  flushes TLB entry, blocking subsequent access with TRAP_UNREGISTERED_PAGE.
"""

from collections.abc import Callable
from dataclasses import dataclass
from enum import IntEnum
from typing import Literal, TypedDict

BACKS = [
    "components/tier2_runtime/runtime_vmmio.md",
]


class VmmioStatus(IntEnum):
    OK_GUEST_RAM = 0
    OK_STATIC_DEVICE = 1
    OK_PHYSICAL = 2
    OUT_OF_BOUNDS = 3
    UNDEFINED_FC = 4
    UNREGISTERED_PAGE = 5
    ACCESS_VIOLATION = 6
    OWNER_MISMATCH = 7
    OK_PADDED = 8


TrapCode = VmmioStatus


# Function Codes (bits[31:28]) — see runtime_vmmio.md "アドレス分解の対応関係"
FC_STATIC_DEVICE = 0xC  # 0xC000_0000: IPCR / vIRQ (Stage 2 device access)
FC_DYNAMIC = 0xD  # 0xD000_0000: HAL-owned bounded dynamic buffers
FC_SHM = 0xE  # 0xE000_0000: Shared Memory (Stage 3, owner-checked)
FC_PASSTHROUGH = 0xF  # 0xF000_0000: Physical passthrough (Stage 3)
FB_TASK_ID_INVALID = 0x00
FB_TASK_ID_FLIGHT = 0xFF


@dataclass(frozen=True)
class Stage3Capacity:
    """Capacity.ptes and Capacity.virtualPages in Fireball.Tier2."""

    shm_bytes: int = 1024
    blocks: int = 4
    passthrough_pages: int = 1
    virtual_pages: int = 32

    def __post_init__(self) -> None:
        assert self.shm_bytes >= 0 and 0 <= self.passthrough_pages <= 256
        assert 0 <= self.blocks <= 4095 - int(self.passthrough_pages > 0)
        assert 1 <= self.virtual_pages <= 32 and self.virtual_pages >= self.minimum_virtual

    @property
    def shm_pages(self) -> int:
        k = min(self.blocks, self.shm_bytes)
        return k + (self.shm_bytes - k) // 4096 if k else 0

    @property
    def minimum_virtual(self) -> int:
        k = min(self.blocks, self.shm_bytes)
        return self.shm_pages + (k - 1) * ((self.shm_bytes - 1) // 4096) if k else 0

    @property
    def ptes(self) -> int:
        return 1 + self.shm_pages + self.passthrough_pages


class VmmioAddress:
    """Decodes a 32-bit guest address into fields. See runtime_vmmio.md (主要なクラス・構造体・配列・定数)."""

    def __init__(self, raw: int):
        self.raw = raw & 0xFFFF_FFFF

    def is_linear(self) -> bool:
        # Bit[31] == 0 -> guest RAM (Stage 1), fast-bypass vMMIO entirely.
        return (self.raw & 0x8000_0000) == 0

    def fc(self) -> int:
        return (self.raw >> 28) & 0xF

    def vpn(self) -> int:
        # 20-bit Virtual Page Number (VPN)
        return self.raw >> 12

    def offset(self) -> int:
        return self.raw & 0xFFF


class ShmVirtualAddressAllocator:
    """
    Bit-Parallel Consecutive Bitmap Allocator for SHM Virtual Pages (FC=14).
    Manages up to 32 virtual pages (128 KB address space: 0xE000_0000 - 0xE001_FFFF).
    Uses a 32-bit integer bitmap where bit `i` == 1 means page `i` is free.
    Allocation of consecutive k pages is O(1) via bit-parallel shift-and-AND and ctz.
    """

    MAX_VPAGES: int = 32
    BASE_ADDR: int = 0xE000_0000
    PAGE_SIZE: int = 4096

    def __init__(self, num_vpages: int = 32) -> None:
        if not (1 <= num_vpages <= 32):
            raise ValueError("num_vpages must be between 1 and 32")
        self.num_vpages = num_vpages
        # 1 means free, 0 means allocated
        self.free_bitmap: int = (1 << num_vpages) - 1

    def alloc_consecutive(self, k: int) -> int | None:
        """
        Allocates k consecutive virtual pages.
        Returns the starting vpage_idx (0..31), or None if no contiguous run of length k exists.
        Runs in O(1) time without looping over pages.
        """
        # TEST-VMMIO-26: a one-page search skips the shift loop.
        if k <= 0 or k > self.num_vpages or self.free_bitmap == 0:
            return None
        # Bit-parallel shift & AND: candidate bit i is 1 iff bits i..i+k-1 are all 1
        candidates = self.free_bitmap
        for shift in range(1, k):
            candidates &= self.free_bitmap >> shift
            if candidates == 0:
                return None

        # Find lowest set bit (ctz / trailing zeros)
        vpage_start = (candidates & -candidates).bit_length() - 1
        # Clear k bits starting at vpage_start
        mask = ((1 << k) - 1) << vpage_start
        self.free_bitmap &= ~mask
        return vpage_start

    def free_consecutive(self, vpage_start: int, k: int) -> None:
        """Frees k consecutive virtual pages starting at vpage_start."""
        if (
            not (0 <= vpage_start < self.num_vpages)
            or k <= 0
            or (vpage_start + k > self.num_vpages)
        ):
            raise ValueError("Invalid vpage range to free")
        mask = ((1 << k) - 1) << vpage_start
        if (self.free_bitmap & mask) != 0:
            raise ValueError("Double free detected in vpage allocator")
        self.free_bitmap |= mask

    @staticmethod
    def vpage_to_addr(vpage_idx: int) -> int:
        return ShmVirtualAddressAllocator.BASE_ADDR | (vpage_idx << 12)

    @staticmethod
    def vpage_to_vpn(vpage_idx: int) -> int:
        return (ShmVirtualAddressAllocator.BASE_ADDR >> 12) | vpage_idx


def pack_pte(memory_id: int, page: int, flags: int, owner: int) -> int:
    assert 0 <= memory_id < 4096 and 0 <= page < 256
    assert 0 <= flags < 16 and 0 <= owner < FB_TASK_ID_FLIGHT
    return memory_id << 20 | page << 12 | flags << 8 | owner


@dataclass(frozen=True)
class BulkOps:
    read: Callable[[memoryview, int, int], memoryview]
    write: Callable[[memoryview, int, int, memoryview], None]


def read_prefix(ctx: memoryview, off: int, width: int) -> memoryview:
    return ctx[off : off + width].toreadonly()


def write_prefix(ctx: memoryview, off: int, width: int, src: memoryview) -> None:
    dst = ctx[off : off + width]
    n = min(len(dst), len(src))
    dst[:n] = src[:n]
    for i in range(n, len(dst)):
        dst[i] = 0


@dataclass(frozen=True)
class MemoryOps:
    read: Callable[[memoryview, int, int], int]
    write: Callable[[memoryview, int, int, int], None]
    bulk: BulkOps | None = None
    fixed_width: int | None = None


def read_scalar(ctx: memoryview, off: int, width: int) -> int:
    return int.from_bytes(ctx[off : off + width], "little")


def write_scalar(ctx: memoryview, off: int, width: int, value: int) -> None:
    dst = ctx[off : off + width]
    dst[:] = value.to_bytes(width, "little")[: len(dst)]


SCALAR_OPS = MemoryOps(read_scalar, write_scalar)
BUFFER_OPS = MemoryOps(read_scalar, write_scalar, BulkOps(read_prefix, write_prefix))


@dataclass(frozen=True)
class Backing:
    first_vpn: int
    base: int
    size: int
    padded: bool
    ops: MemoryOps = BUFFER_OPS


@dataclass(frozen=True)
class Translation:
    word: int
    binding: Backing

    def offset(self, addr: int) -> int:
        return (self.word & 0xFF000) + (addr & 4095)


class TLBSlot(TypedDict):
    vpn: int
    pte: Translation | None


@dataclass(frozen=True)
class Device:
    backing: Backing
    read: bool
    write: bool


BufferDirection = Literal["tx", "rx"]


@dataclass
class HalLoan:
    slot: int
    owner: int
    direction: BufferDirection
    busy: bool = False


class HalBufferPool:
    """Driver-owned buffers need no common allocation or physical stride."""

    def __init__(self, controller: "VMMIOController", buffers: list[tuple[int, bytearray]]):
        self.controller = controller
        self.buffers = buffers
        self.loan: HalLoan | None = None
        self.handle = 1

    def lend(self, slot: int, direction: BufferDirection) -> int | None:
        task = self.controller.current_task() if self.controller.current_task else None
        assert task is not None, "HAL buffer loan requires a running COOS task"
        assert 0 <= slot < len(self.buffers) and 0 < task < 255
        if self.loan is not None or direction not in ("tx", "rx"):
            return None
        base, data = self.buffers[slot]
        assert 0 < len(data) <= 4096
        tx = direction == "tx"
        device = Device(Backing(0xD0000 + slot, base, len(data), True), True, tx)
        if not self.controller.lend_device(0, device, task, tx, tx):
            return None
        self.loan = HalLoan(slot, task, direction)
        return self.handle

    def _permissions(self, loan: HalLoan, flags: int) -> None:
        vpn = self.controller.memory[0].first_vpn
        word = pack_pte(0, 0, flags, loan.owner)
        if self.controller.ptes[vpn] != word:
            self.controller.ptes[vpn] = word
            self.controller.invalidate_vpn(vpn)

    def begin(self, handle: int, direction: BufferDirection) -> bool:
        task = self.controller.current_task() if self.controller.current_task else None
        loan = self.loan
        if not loan or loan.owner != task or handle != self.handle:
            return False
        if loan.busy or loan.direction != direction:
            return False
        loan.busy = True
        self._permissions(loan, 8)
        return True

    def finish(self, handle: int, count: int) -> bool:
        """Only a successful RX with data publishes reads. Cancellation passes zero."""
        loan = self.loan
        if not loan or not loan.busy or handle != self.handle:
            return False
        loan.busy = False
        self._permissions(loan, 14 if loan.direction == "tx" else 12 if count > 0 else 8)
        return True

    def release(self, handle: int) -> bool:
        if self.loan is None or self.loan.busy:
            return False
        task = self.controller.current_task() if self.controller.current_task else None
        return task is not None and self._end(handle, task)

    def _end(self, handle: int, task: int) -> bool:
        if self.loan is None or self.handle != handle or self.loan.owner != task:
            return False
        slot = self.loan.slot
        if not self.controller.end_device_loan(0, task):
            return False
        self.loan = None
        self.handle = ((handle + 1) & 0xFFFFFFFF) or 1
        data = self.buffers[slot][1]
        data[:] = bytes(len(data))
        return True

    def reclaim(self, task: int) -> None:
        if self.loan is not None and self.loan.owner == task:
            if not self._end(self.handle, task):
                raise AssertionError("HAL loan lost before reclaim")


class VMMIOController:
    """
    FlatMap Page Table (vpn -> PTE) with a direct-mapped 32-entry software TLB.
        TLB hits provide O(1) hot-path access, while TLB misses look up the FlatMap.
    """

    def __init__(
        self,
        guest_ram_size: int = 8192,
        buffers: list[tuple[int, bytearray]] | None = None,
        *,
        capacity: Stage3Capacity = Stage3Capacity(),
        platform: Device | None = None,
        current_task: Callable[[], int | None] | None = None,
    ):  # FB_CONF_GUEST_RAM_SIZE
        assert guest_ram_size > 0
        self.guest_ram_size = guest_ram_size
        self.hal = HalBufferPool(
            self, buffers or [(base, bytearray(256)) for base in (0, 0x2200, 0x5100, 0x3123)]
        )
        self.memory: dict[int, Backing] = {}
        self.service_count = 0
        self.instance_id = 0
        self.active = [0xFFFFFFFF] * 13
        self.platform = platform
        self.current_task = current_task
        if platform is not None:
            assert current_task is not None and platform.backing.first_vpn >> 16 == FC_PASSTHROUGH
            assert (
                not platform.backing.padded
                and 0 < platform.backing.size <= 4096 * capacity.passthrough_pages
            )
        self.capacity = capacity
        self.allocator = ShmVirtualAddressAllocator(capacity.virtual_pages)
        # FlatMap PTE storage: vpn (20-bit) -> PTE
        self.ptes: dict[int, int] = {}
        # Direct-mapped TLB: 32 slots, keyed by a 5-bit Folding XOR Hash over 20-bit VPN.
        self.tlb: list[TLBSlot] = [TLBSlot(vpn=0xFFFF_FFFF, pte=None) for _ in range(32)]
        self.tlb_hits = 0
        self.tlb_misses = 0

    def bind(self, ident: int, backing: Backing, flags: int, owner: int) -> None:
        fixed = backing.ops.fixed_width
        if fixed is not None:
            assert fixed in (1, 2, 4, 8) and backing.base % fixed == 0
        pages = (backing.size + 4095) // 4096
        assert 1 <= pages <= 256 and ident not in self.memory
        assert 0 <= backing.base and backing.base + backing.size <= 2**32
        assert 13 <= backing.first_vpn >> 16 <= 15
        assert owner != 0 or backing.first_vpn >> 16 == FC_PASSTHROUGH
        assert (backing.first_vpn + pages - 1) >> 16 == backing.first_vpn >> 16
        assert len(self.ptes) + pages <= self.capacity.ptes
        assert all(backing.first_vpn + i not in self.ptes for i in range(pages))
        words = [pack_pte(ident, i, flags, owner) for i in range(pages)]
        self.memory[ident] = backing
        for i, word in enumerate(words):
            self.ptes[backing.first_vpn + i] = word

    @property
    def platform_id(self) -> int:
        return self.capacity.blocks + 1

    def lend_device(
        self, ident: int, device: Device, task: int | None, read: bool, write: bool
    ) -> bool:
        b = device.backing
        if ident == 0:
            assert b.first_vpn >> 16 == FC_DYNAMIC and 0 < b.size <= 4096 and b.padded
        else:
            assert ident == self.platform_id and device is self.platform
        if not task or not 0 < task < 255 or not self.current_task or self.current_task() != task:
            return False
        if ident != 0 and not (read or write):
            return False
        if (read and not device.read) or (write and not device.write):
            return False
        pages = (b.size + 4095) // 4096
        if (
            ident in self.memory
            or len(self.ptes) + pages > self.capacity.ptes
            or any(b.first_vpn + i in self.ptes for i in range(pages))
        ):
            return False
        self.bind(ident, b, 8 | read << 2 | write << 1, task)
        return True

    def end_device_loan(self, ident: int, owner: int) -> bool:
        b = self.memory.get(ident)
        if not b or not owner or b.first_vpn >> 16 not in (FC_DYNAMIC, FC_PASSTHROUGH):
            return False
        word = self.ptes.get(b.first_vpn)
        if word is None or word >> 20 != ident or word & 255 != owner:
            return False
        self.unbind(ident)
        return True

    def lend_passthrough(self, read: bool, write: bool) -> bool:
        if self.platform is None or self.current_task is None:
            return False
        return self.lend_device(self.platform_id, self.platform, self.current_task(), read, write)

    def return_passthrough(self) -> bool:
        owner = self.current_task() if self.current_task else None
        return bool(owner and self.end_device_loan(self.platform_id, owner))

    def task_exited(self, task: int) -> None:
        self.hal.reclaim(task)
        if self.platform:
            self.end_device_loan(self.platform_id, task)

    def _free_id(self) -> int:
        return next(
            i
            for i in range(1, 4096)
            if i not in self.memory and (self.platform is None or i != self.platform_id)
        )

    def map_shm_page(
        self,
        vpn: int,
        phys_page: int,
        read: bool = True,
        write: bool = True,
        owner_id: int = 1,
        mapping_size: int = 4096,
    ) -> None:
        """Registers a Stage 3 SHM page (FC=14) into FlatMap."""
        assert vpn >> 16 == FC_SHM
        assert 0 < mapping_size <= 4096
        self.bind(
            self._free_id(),
            Backing(vpn, phys_page << 12, mapping_size, True),
            8 | read << 2 | write << 1,
            owner_id,
        )

    def unbind(self, ident: int) -> None:
        """Remove every PTE and cached translation of one backing."""
        block = self.memory.pop(ident)
        for i in range((block.size + 4095) // 4096):
            vpn = block.first_vpn + i
            word = self.ptes.pop(vpn)
            assert word >> 20 == ident
            self.invalidate_vpn(vpn)

    def invalidate_vpn(self, vpn: int) -> None:
        idx = self.tlb_index(vpn)
        if self.tlb[idx]["vpn"] == vpn:
            self.tlb[idx] = TLBSlot(vpn=0xFFFF_FFFF, pte=None)

    def alloc_and_map_shm(
        self, base: int, size: int, read: bool = True, write: bool = True
    ) -> int | None:
        """Reserve virtual pages for one contiguous allocation of exactly size bytes."""
        pages = (size + 4095) // 4096
        start = self.allocator.alloc_consecutive(pages)
        if start is None:
            return None
        self.bind(
            self._free_id(),
            Backing(self.allocator.vpage_to_vpn(start), base, size, True),
            8 | read << 2 | write << 1,
            1,
        )
        return self.allocator.vpage_to_addr(start)

    def unmap_and_free_shm(self, ident: int) -> None:
        block = self.memory[ident]
        assert block.first_vpn >> 16 == FC_SHM
        self.unbind(ident)
        self.allocator.free_consecutive(block.first_vpn - 0xE0000, (block.size + 4095) // 4096)

    def map_shared_passthrough_page(
        self,
        vpn: int,
        phys_page: int,
        read: bool = True,
        write: bool = True,
        ops: MemoryOps = SCALAR_OPS,
    ) -> None:
        """Registers a Stage 3 Passthrough page (FC=15) into FlatMap."""
        assert self.platform is None and vpn >> 16 == FC_PASSTHROUGH
        self.bind(
            self._free_id(),
            Backing(vpn, phys_page << 12, 4096, False, ops),
            8 | read << 2 | write << 1,
            0,
        )

    def revoke_shm(self, vpn: int) -> None:
        """A VPN identifies the entire allocation, including its other pages."""
        assert vpn >> 16 == FC_SHM
        self.unbind(self.ptes[vpn] >> 20)

    # --- Hot path: TLB lookup + FlatMap fallback ---
    @staticmethod
    def tlb_index(vpn: int) -> int:
        """
        5-bit Folding XOR Hash over 20-bit VPN: 20 -> 10 -> 5.
        """
        temp = vpn ^ (vpn >> 10)
        temp = temp ^ (temp >> 5)
        return temp & 0x1F

    def _lookup_pte(self, addr: VmmioAddress) -> Translation | None:
        """Returns the PTE from TLB (O(1)) or falls back to FlatMap."""
        vpn = addr.vpn()
        tlb_idx = self.tlb_index(vpn)
        slot = self.tlb[tlb_idx]
        if slot["vpn"] == vpn:
            self.tlb_hits += 1
            return slot["pte"]
        self.tlb_misses += 1
        # FlatMap lookup
        word = self.ptes.get(vpn)
        if word is None:
            return None
        backing = self.memory[word >> 20]
        page = (word >> 12) & 255
        offset = page * 4096
        assert backing.first_vpn + page == vpn and offset < backing.size
        pte = Translation(word, backing)
        # Refill: direct-mapped, unconditional overwrite (O(1), no eviction search).
        self.tlb[tlb_idx] = TLBSlot(vpn=vpn, pte=pte)
        return pte

    def ipcr(self, word: int) -> int:
        return (0x49504352, 1, self.service_count, 8, self.instance_id)[word] if word < 5 else 0

    def virq(self, word: int) -> int:
        source, field = divmod(word, 4)
        if source < 11:
            desc = (
                ((source + 1) * 4096, 2 + source, 0, 1)
                if source < 3
                else (0x100 + source - 3, 1, source - 3, 1)
            )
            return desc[field]
        if 64 <= word <= 68:
            return self.active[word - 64]
        if 72 <= word <= 79:
            return self.active[word - 72 + 5]
        return 0

    def access(
        self,
        raw_addr: int,
        is_write: bool,
        current_task_id: int = FB_TASK_ID_INVALID,
        access_size: int = 1,
        *,
        bulk: bool = False,
    ) -> tuple[VmmioStatus, int]:
        """
        Stage 1 checks RAM, Stage 2 reads the runtime's fixed register pages,
        and Stage 3 translates all three FCs using the same TLB and PTE format.
        OK_PADDED requires transfer() to clip the real prefix before touching storage.
        """
        assert access_size >= 0
        addr = VmmioAddress(raw_addr)
        # 1. Fast RAM bypass (Stage 1) — O(1), never touches the page table.
        if addr.is_linear():
            if addr.raw >= self.guest_ram_size or access_size > self.guest_ram_size - addr.raw:
                return (
                    TrapCode.OUT_OF_BOUNDS,
                    0,
                )
            return (VmmioStatus.OK_GUEST_RAM, 0)
        if addr.fc() == FC_STATIC_DEVICE:
            off = addr.offset()
            if access_size > 4096 - off:
                return (TrapCode.OUT_OF_BOUNDS, 0)
            match addr.vpn():
                case 0xC0001:
                    page = self.ipcr
                case 0xC0003:
                    page = self.virq
                case _:
                    return (TrapCode.UNREGISTERED_PAGE, 0)
            if is_write or access_size not in (1, 4):
                return (TrapCode.ACCESS_VIOLATION, 0)
            if off % access_size:
                return (TrapCode.OUT_OF_BOUNDS, 0)
            return (
                VmmioStatus.OK_STATIC_DEVICE,
                (page(off // 4) >> (8 * (off % 4))) & ((1 << (8 * access_size)) - 1),
            )
        if addr.fc() not in (FC_DYNAMIC, FC_SHM, FC_PASSTHROUGH):
            return (TrapCode.UNDEFINED_FC, 0)
        if access_size > 4096 - addr.offset():
            return (TrapCode.OUT_OF_BOUNDS, 0)
        pte = self._lookup_pte(addr)
        if pte is None:
            return (TrapCode.UNREGISTERED_PAGE, 0)
        if not pte.word & 0x800 or not pte.word & (0x200 if is_write else 0x400):
            return (TrapCode.ACCESS_VIOLATION, 0)
        owner = pte.word & 255
        if owner and (
            owner != current_task_id
            or (
                addr.fc() in (FC_DYNAMIC, FC_PASSTHROUGH)
                and self.current_task
                and self.current_task() != owner
            )
        ):
            return (TrapCode.OWNER_MISMATCH, 0)
        off = pte.offset(raw_addr)
        past = off + (max(1, access_size) if bulk else access_size) > pte.binding.size
        if past and not pte.binding.padded:
            return (TrapCode.OUT_OF_BOUNDS, 0)
        ops = pte.binding.ops
        if bulk:
            if ops.bulk is None:
                return (TrapCode.ACCESS_VIOLATION, 0)
        elif access_size not in (1, 2, 4, 8) or (
            ops.fixed_width is not None and (access_size != ops.fixed_width or off % access_size)
        ):
            return (TrapCode.ACCESS_VIOLATION, 0)
        if past:
            return (VmmioStatus.OK_PADDED, 0)
        return (VmmioStatus.OK_PHYSICAL, pte.binding.base + pte.offset(raw_addr))

    def endpoint(
        self, addr: int, task: int, width: int, write: bool, ram: bytearray, *, bulk: bool = False
    ) -> tuple[MemoryOps, memoryview, int] | None:
        if addr >> 28 not in (13, 14, 15):
            return None
        status, _ = self.access(addr, write, task, width, bulk=bulk)
        if status not in (VmmioStatus.OK_PHYSICAL, VmmioStatus.OK_PADDED):
            return None
        entry = self.tlb[self.tlb_index(addr >> 12)]["pte"]
        assert entry is not None
        b = entry.binding
        assert b.base + b.size <= len(ram)
        return b.ops, memoryview(ram)[b.base : b.base + b.size], entry.offset(addr)

    def transfer(
        self, addr: int, task: int, width: int, ram: bytearray, data: bytes | None = None
    ) -> bytes:
        ep = self.endpoint(addr, task, width, data is not None, ram)
        assert ep is not None
        ops, ctx, off = ep
        if data is None:
            return ops.read(ctx, off, width).to_bytes(width, "little")
        assert len(data) == width
        ops.write(ctx, off, width, int.from_bytes(data, "little"))
        # Report the submitted real prefix without reading back a device.
        return data[: max(0, len(ctx) - off)].ljust(width, b"\0")

    def vdma(self, dst: int, src: int, task: int, width: int, ram: bytearray) -> bool:
        d = self.endpoint(dst, task, width, True, ram, bulk=True)
        if d is None:
            return False
        s = self.endpoint(src, task, width, False, ram, bulk=True)
        if s is None:
            return False
        if width:
            dest, source = d[0].bulk, s[0].bulk
            assert dest is not None and source is not None
            dest.write(d[1], d[2], width, source.read(s[1], s[2], width))
        return True


# ==============================================================================
# Simulation / Verification Tests
# ==============================================================================


class ModuleAddressView:
    """All module instances of one runtime share a controller; imports reuse the backing."""

    def __init__(self, runtime: VMMIOController, linear: bytearray):
        self.runtime = runtime
        self.linear = linear

    def resolve(
        self, addr: int, width: int, task: int, write: bool = False
    ) -> tuple[VmmioStatus, int | memoryview]:
        status, physical = self.runtime.access(addr, write, task, width)
        if status != VmmioStatus.OK_GUEST_RAM:
            return status, physical
        if addr < 0 or addr + width > min(len(self.linear), 0x8000_0000):
            return TrapCode.OUT_OF_BOUNDS, 0
        span = memoryview(self.linear)[addr : addr + width]
        return status, span if write else span.toreadonly()


def test_module_address_views() -> None:
    runtime = VMMIOController(current_task=lambda: 7)
    a = ModuleAddressView(runtime, bytearray(8))
    b = ModuleAddressView(runtime, bytearray(4))
    c = ModuleAddressView(runtime, a.linear)
    status, span = a.resolve(0, 4, 7, True)
    assert status == VmmioStatus.OK_GUEST_RAM and isinstance(span, memoryview)
    span[:] = b"data"
    assert c.resolve(0, 4, 7)[1] == b"data"
    assert b.resolve(0, 4, 7)[1] == bytes(4)
    assert b.resolve(4, 1, 7)[0] == TrapCode.OUT_OF_BOUNDS
    assert runtime.tlb_hits == runtime.tlb_misses == 0
    handle = runtime.hal.lend(0, "tx")
    assert handle is not None
    addr = 0xD000_0040
    assert a.resolve(addr, 4, 7) == b.resolve(addr, 4, 7) == (VmmioStatus.OK_PHYSICAL, 0x40)
    assert runtime.tlb_hits == runtime.tlb_misses == 1
    assert c.resolve(addr, 4, 8)[0] == TrapCode.OWNER_MISMATCH
    assert runtime.hal.release(handle)
    assert b.resolve(addr, 4, 7)[0] == TrapCode.UNREGISTERED_PAGE


def test_ram_bypass_never_touches_page_table() -> None:
    ctrl = VMMIOController()
    status, _ = ctrl.access(0x0000_1000, is_write=False, current_task_id=1)
    assert status == VmmioStatus.OK_GUEST_RAM
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 0


def test_static_device_dispatch() -> None:
    ctrl = VMMIOController()
    other = VMMIOController()
    ctrl.active[12] = 42
    assert ctrl.access(0xC000100C, False, access_size=4) == (VmmioStatus.OK_STATIC_DEVICE, 8)
    assert ctrl.access(0xC000313C, False) == (VmmioStatus.OK_STATIC_DEVICE, 42)
    assert other.access(0xC000313C, False) == (VmmioStatus.OK_STATIC_DEVICE, 255)
    assert ctrl.access(0xC0003001, False)[1] == 16
    assert ctrl.access(0xC0003114, False)[1] == 0
    for page in (0xC0001000, 0xC0003000):
        assert ctrl.access(page, True)[0] == TrapCode.ACCESS_VIOLATION
        assert ctrl.access(page, False, access_size=2)[0] == TrapCode.ACCESS_VIOLATION
        assert ctrl.access(page + 1, False, access_size=4)[0] == TrapCode.OUT_OF_BOUNDS
        assert ctrl.access(page + 4095, False, access_size=4)[0] == TrapCode.OUT_OF_BOUNDS
        assert ctrl.access(page + 4095, False)[0] == VmmioStatus.OK_STATIC_DEVICE
        assert ctrl.access(page + 65536, False)[0] == TrapCode.UNREGISTERED_PAGE
    assert ctrl.access(0xC0002000, False)[0] == TrapCode.UNREGISTERED_PAGE
    assert not ctrl.ptes and ctrl.tlb_misses == ctrl.tlb_hits == 0


def test_tlb_hit_after_first_walk() -> None:
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0001, phys_page=0x900)
    for hits in (0, 1):
        assert ctrl.access(0xE0001000, False, 1)[0] == VmmioStatus.OK_PHYSICAL
        assert ctrl.tlb_misses == 1 and ctrl.tlb_hits == hits


def test_dynamic_mapping_is_single_guest() -> None:
    """FC=13 DYNAMIC mapping is only accessible by its current guest owner."""
    actor: int | None = 7
    ctrl = VMMIOController(current_task=lambda: actor)
    pool = ctrl.hal
    physical, storage = pool.buffers[3]
    handle = pool.lend(3, "tx")
    assert handle is not None and pool.lend(3, "tx") is None and pool.lend(0, "tx") is None
    base = 0xD0003000
    for width in (1, 2, 4, 8):
        assert ctrl.access(base + 256 - width, True, 7, width) == (
            VmmioStatus.OK_PHYSICAL,
            physical + 256 - width,
        )
        assert ctrl.access(base + 257 - width, False, 7, width)[0] == VmmioStatus.OK_PADDED
    assert ctrl.access(base, True, 8)[0] == TrapCode.OWNER_MISMATCH
    assert ctrl.access(base + 4096, False, 7)[0] == TrapCode.UNREGISTERED_PAGE
    actor = 8
    assert not pool.release(handle)
    actor = None
    assert not pool.release(handle)
    assert ctrl.access(base, False, 7)[0] == TrapCode.OWNER_MISMATCH
    actor = 7
    status, offset = ctrl.access(base + 64, False, 7, 4)
    assert status == VmmioStatus.OK_PHYSICAL and offset == physical + 64
    offset -= physical
    storage[offset : offset + 4] = b"data"
    snapshot = bytes(storage[offset : offset + 4])
    actor = None
    pool.reclaim(7)
    assert ctrl.access(base, False, 7)[0] == TrapCode.UNREGISTERED_PAGE
    actor = 7
    next_handle = pool.lend(3, "tx")
    assert next_handle is not None and not pool.release(handle)
    assert storage is pool.buffers[3][1] and storage[offset : offset + 4] == bytes(4)
    assert snapshot == b"data" and pool.release(next_handle)
    assert not ctrl.ptes and ctrl.tlb_hits > 0 and ctrl.tlb_misses > 0


def test_undefined_fc_traps() -> None:
    ctrl = VMMIOController()
    status, _ = ctrl.access(
        0x8000_0000 | (0xB << 28), is_write=False, current_task_id=1
    )  # FC=11, reserved
    assert status == TrapCode.UNDEFINED_FC


def test_shm_unmap_isolation() -> None:
    """Access control via mapping presence: unmapped page traps unconditionally."""
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0002, phys_page=0x1234)
    addr = 0xE000_2000
    # Mapped: access succeeds.
    status, _ = ctrl.access(addr, is_write=True, current_task_id=1)
    assert status == VmmioStatus.OK_PHYSICAL
    # Revoke (ownership transfer / unmap): page is removed from FlatMap & TLB.
    ctrl.revoke_shm(vpn=0xE0002)
    # Subsequent access traps as unregistered page.
    status, _ = ctrl.access(addr, is_write=True, current_task_id=1)
    assert status == TrapCode.UNREGISTERED_PAGE


def test_revoke_invalidates_tlb_and_blocks_unmapped_access() -> None:
    """Revocation immediately purges TLB and triggers UNREGISTERED_PAGE trap."""
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0003, phys_page=0x5678)
    addr = 0xE000_3000
    ctrl.access(addr, is_write=False, current_task_id=1)  # warms the TLB
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 1
    ctrl.revoke_shm(vpn=0xE0003)
    # After revocation, PTE is gone: access traps.
    status, _ = ctrl.access(addr, is_write=False, current_task_id=1)
    assert status == TrapCode.UNREGISTERED_PAGE
    # The revoke must have forced a fresh walk (TLB entry was invalidated).
    assert ctrl.tlb_misses == 2


def test_linear_ram_is_bounds_checked_not_waved_through() -> None:
    """The Bit31 bypass must still enforce `{MemoryBoundaryCheck}`."""
    ctrl = VMMIOController(guest_ram_size=8192)
    ok, _ = ctrl.access(0x0000_1FFF, is_write=True, current_task_id=1)
    assert ok == VmmioStatus.OK_GUEST_RAM, "last in-range byte must be accepted"
    for bad in (0x0000_2000, 0x0001_0000, 0x7FFF_FFFF):
        st, _ = ctrl.access(bad, is_write=True, current_task_id=1)
        assert st == TrapCode.OUT_OF_BOUNDS, f"{bad:#x} is past the 8KB allocation"
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 0, (
        "the Stage 1 path must never touch the page table"
    )


def test_linear_ram_bound_check_works_for_non_power_of_two_size() -> None:
    """Comparison-based bounds checking (no mask) must not constrain guest_ram_size to a
    power of two. This is exactly the gap the earlier mask-based design left open: a mask
    derived from a non-power-of-two size does not land on the real boundary."""
    ctrl = VMMIOController(guest_ram_size=12288)  # 12KB — not a power of two
    ok, _ = ctrl.access(12287, is_write=False, current_task_id=1)
    assert ok == VmmioStatus.OK_GUEST_RAM, "last in-range byte (size-1) must be accepted"
    st, _ = ctrl.access(12288, is_write=False, current_task_id=1)
    assert st == TrapCode.OUT_OF_BOUNDS, "the first byte past the real 12KB boundary must trap"


def test_access_width_stays_inside_ram_and_shm_mappings() -> None:
    ctrl = VMMIOController(guest_ram_size=8192)
    status, _ = ctrl.access(8190, is_write=True, access_size=4, current_task_id=1)
    assert status == TrapCode.OUT_OF_BOUNDS

    ctrl.map_shm_page(vpn=0xE0004, phys_page=0x1234, mapping_size=4)
    status, _ = ctrl.access(0xE000_4000, is_write=True, access_size=4, current_task_id=1)
    assert status == VmmioStatus.OK_PHYSICAL
    status, _ = ctrl.access(0xE000_4001, is_write=True, access_size=4, current_task_id=1)
    assert status == VmmioStatus.OK_PADDED


def test_tlb_index_separates_function_codes() -> None:
    """All three Stage 3 function codes share the TLB."""
    idx = VMMIOController.tlb_index
    b = idx(0xE0003)
    c = idx(0xF0003)
    assert len({idx(0xD0003), b, c}) == 3


def test_interleaved_device_and_shm_keep_hitting_the_tlb() -> None:
    """Stage 2 neither fills nor evicts a Stage 3 translation."""
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0003, phys_page=0x900)
    for _ in range(10):
        assert ctrl.access(0xC0003000, False)[0] == VmmioStatus.OK_STATIC_DEVICE
        assert ctrl.access(0xE0003000, True, 1)[0] == VmmioStatus.OK_PHYSICAL
    assert (ctrl.tlb_misses, ctrl.tlb_hits) == (1, 9)


def test_flatmap_pte_registration_and_tlb_caching() -> None:
    """FlatMap stores PTEs, with direct-mapped TLB acceleration."""
    ctrl = VMMIOController(capacity=Stage3Capacity(1024, 32))
    # Register 32 distinct SHM pages
    for p in range(32):
        ctrl.map_shm_page(vpn=0xE0000 + p, phys_page=0x1000 + p, mapping_size=32)

    assert len(ctrl.ptes) == 32, "all 32 pages must be stored in FlatMap"
    # Access all 32 pages
    for p in range(32):
        addr = 0xE000_0000 | (p << 12) | 0x10
        st, phys_addr = ctrl.access(addr, is_write=False, current_task_id=1)
        assert st == VmmioStatus.OK_PHYSICAL
        assert phys_addr == ((0x1000 + p) << 12) | 0x10

    # Repeated access to a hot working set of 8 pages achieves 100% TLB hits
    for p in range(8):
        addr = 0xE000_0000 | (p << 12)
        ctrl.access(addr, is_write=False, current_task_id=1)

    before_hits = ctrl.tlb_hits
    for _ in range(10):
        for p in range(8):
            addr = 0xE000_0000 | (p << 12)
            st, _ = ctrl.access(addr, is_write=False, current_task_id=1)
            assert st == VmmioStatus.OK_PHYSICAL
    assert ctrl.tlb_hits == before_hits + 80, "working set in TLB must achieve 100% hit rate"


def test_shm_virtual_address_allocator_consecutive() -> None:
    """Bitmap allocator finds contiguous k pages in O(1) via bit-parallel shift & ctz."""
    alloc = ShmVirtualAddressAllocator(num_vpages=32)
    # Allocate 4 consecutive pages
    v0 = alloc.alloc_consecutive(4)
    assert v0 == 0
    # Allocate 8 consecutive pages
    v1 = alloc.alloc_consecutive(8)
    assert v1 == 4
    # Free first 4 pages
    alloc.free_consecutive(0, 4)
    # Request 2 pages: should reuse the hole at 0
    v2 = alloc.alloc_consecutive(2)
    assert v2 == 0
    # Request 4 pages: cannot fit at 2..3 (only 2 left), should allocate after v1 (at 12)
    v3 = alloc.alloc_consecutive(4)
    assert v3 == 12
    # Check address calculation
    assert alloc.vpage_to_addr(0) == 0xE000_0000
    assert alloc.vpage_to_addr(12) == 0xE000_C000
    assert alloc.vpage_to_vpn(12) == 0xE000C


def test_shm_full_bitmap() -> None:
    """TEST-VMMIO-26: failure keeps reservations, including bit 31, intact."""
    for pages in range(1, 33):
        alloc = ShmVirtualAddressAllocator(pages)
        assert alloc.alloc_consecutive(pages) == 0
        for i in reversed(range(pages)):
            assert alloc.alloc_consecutive(1) is None
            assert alloc.free_bitmap == 0
            alloc.free_consecutive(i, 1)
            assert alloc.alloc_consecutive(1) == i
        alloc.free_consecutive(0, pages)
        assert alloc.alloc_consecutive(pages) == 0


def test_vmmio_alloc_and_map_multipage() -> None:
    """Controller allocates consecutive virtual pages and maps them to physical pages."""
    ctrl = VMMIOController(capacity=Stage3Capacity(3 * 4096, 1))
    base, size = 0x2000003, 8192 + 100
    addr = ctrl.alloc_and_map_shm(base, size)
    assert addr == 0xE000_0000
    ident = ctrl.ptes[addr >> 12] >> 20
    for i in range(3):
        word = ctrl.ptes[(addr >> 12) + i]
        assert word >> 20 == ident and (word >> 12) & 255 == i
        offset = i * 4096 + 64
        assert ctrl.access(addr + offset, True, 1) == (VmmioStatus.OK_PHYSICAL, base + offset)
    assert ctrl.access(addr + size, False, 1)[0] == VmmioStatus.OK_PADDED
    ctrl.unmap_and_free_shm(ident)
    for i in range(3):
        assert ctrl.access(addr + i * 4096, False, 1)[0] == TrapCode.UNREGISTERED_PAGE
    assert ctrl.alloc_and_map_shm(base, size) == addr


def test_passthrough_page_access() -> None:
    """TEST-VMMIO-25: PASSTHROUGH (FC=15) physical address translation."""
    ctrl = VMMIOController()
    ctrl.map_shared_passthrough_page(vpn=0xF0005, phys_page=0x9ABC, read=True, write=True)
    addr = 0xF000_5080
    status, phys_addr = ctrl.access(addr, is_write=False, current_task_id=1)
    assert status == VmmioStatus.OK_PHYSICAL
    expected_phys = (0x9ABC << 12) | 0x080
    assert phys_addr == expected_phys


def test_permission_checks_enforced_even_on_tlb_hit() -> None:
    """TEST-VMMIO-17: Permission checks run unconditionally even when TLB hits."""
    ctrl = VMMIOController()
    # Read-only SHM page
    ctrl.map_shm_page(vpn=0xE0005, phys_page=0x1111, read=True, write=False)
    addr = 0xE000_5000
    # 1. Warm up TLB with read access
    status, _ = ctrl.access(addr, is_write=False, current_task_id=1)
    assert status == VmmioStatus.OK_PHYSICAL
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 1

    # 2. Subsequent write access hits TLB lookup, but must be blocked by permission check
    status, _ = ctrl.access(addr, is_write=True, current_task_id=1)
    assert status == TrapCode.ACCESS_VIOLATION
    assert ctrl.tlb_hits == 1  # TLB lookup was a hit, but permission check caught it!


def test_tlb_slot_conflict_eviction() -> None:
    """Tests direct-mapped TLB eviction when two distinct VPNs hash to the same slot."""
    ctrl = VMMIOController()
    # Find two distinct VPNs in FC=14 that collide on the same 5-bit hash
    vpn_a = 0xE0000
    target_slot = ctrl.tlb_index(vpn_a)
    vpn_b: int | None = None
    for cand in range(1, 64):
        cand_vpn = 0xE0000 + cand
        if ctrl.tlb_index(cand_vpn) == target_slot:
            vpn_b = cand_vpn
            break
    assert vpn_b is not None, "must find a colliding VPN within 32 pages"

    ctrl.map_shm_page(vpn=vpn_a, phys_page=0x1000)
    ctrl.map_shm_page(vpn=vpn_b, phys_page=0x2000)

    # 1. Access A: Miss (slot filled with A)
    ctrl.access(vpn_a << 12, is_write=False, current_task_id=1)
    assert ctrl.tlb_misses == 1 and ctrl.tlb_hits == 0
    slot_entry_a = ctrl.tlb[target_slot]
    assert slot_entry_a is not None and slot_entry_a["vpn"] == vpn_a

    # 2. Access B: Miss (slot evicted and overwritten with B)
    ctrl.access(vpn_b << 12, is_write=False, current_task_id=1)
    assert ctrl.tlb_misses == 2 and ctrl.tlb_hits == 0
    slot_entry_b = ctrl.tlb[target_slot]
    assert slot_entry_b is not None and slot_entry_b["vpn"] == vpn_b

    # 3. Access A again: Miss (because A was evicted by B)
    ctrl.access(vpn_a << 12, is_write=False, current_task_id=1)
    assert ctrl.tlb_misses == 3 and ctrl.tlb_hits == 0
    slot_entry_re_a = ctrl.tlb[target_slot]
    assert slot_entry_re_a is not None and slot_entry_re_a["vpn"] == vpn_a


def test_memory_reference_padding() -> None:
    ctrl = VMMIOController(capacity=Stage3Capacity(6000, 1))
    ram = bytearray([0xAF] * 6200)
    ctrl.bind(4095, Backing(0xE0000, 3, 6000, True), 14, 7)
    assert ctrl.ptes[0xE0001] == 0xFFF01E07
    addr = 0xE0000000 + 5998
    assert ctrl.transfer(addr, 7, 4, ram, b"abcd") == b"ab\0\0"
    assert ram[6003] == 0xAF
    assert ctrl.transfer(addr + 2, 7, 4, ram, b"efgh") == bytes(4)
    assert ram[6003] == 0xAF
    assert ctrl.access(addr + 2, False, 8)[0] == TrapCode.OWNER_MISMATCH
    ctrl.revoke_shm(0xE0001)
    assert ctrl.access(addr, False, 7)[0] == TrapCode.UNREGISTERED_PAGE
    assert ctrl.access(0xE0000000, False, 7)[0] == TrapCode.UNREGISTERED_PAGE
    ctrl.bind(4095, Backing(0xE0000, 13, 100, True), 14, 8)
    assert ctrl.access(0xE0000000, True, 8) == (VmmioStatus.OK_PHYSICAL, 13)


def test_stage3_capacity() -> None:
    default = Stage3Capacity()
    assert (default.shm_pages, default.minimum_virtual, default.ptes) == (4, 4, 6)
    assert Stage3Capacity(0, 4, 0).ptes == 1
    assert Stage3Capacity(2, 4).shm_pages == 2
    assert Stage3Capacity(4097, 1).shm_pages == 2
    assert Stage3Capacity(4099, 4).shm_pages == 4
    large = Stage3Capacity(4100, 4, 1, 8)
    assert (large.shm_pages, large.minimum_virtual, large.ptes) == (5, 8, 7)
    try:
        Stage3Capacity(4100, 4, 1, 7)
    except AssertionError:
        pass
    else:
        raise AssertionError("missing contiguous allocation margin")
    # Occupied pages 1, 3 and 5 split seven pages into four single-page gaps.
    for total in (7, 8):
        virtual = ShmVirtualAddressAllocator(total)
        for i in range(6):
            assert virtual.alloc_consecutive(1) == i
        for i in (0, 2, 4):
            virtual.free_consecutive(i, 1)
        assert virtual.alloc_consecutive(2) == (6 if total == 8 else None)


def test_leaf_dispatch() -> None:
    calls = []

    def read(ctx, off, n):
        calls.append("r")
        return read_prefix(ctx, off, n)

    def write(ctx, off, n, data):
        calls.append("w")
        write_prefix(ctx, off, n, data)

    c = VMMIOController()
    base = 0xE0000000

    def scalar(ctx: memoryview, off: int, n: int) -> int:
        calls.append("r")
        return read_scalar(ctx, off, n)

    c.bind(
        1,
        Backing(base >> 12, 0, 6, True, MemoryOps(scalar, write_scalar, BulkOps(read, write))),
        14,
        7,
    )
    ram = bytearray(b"abcdef!")
    for _ in range(2):
        assert c.transfer(base, 7, 2, ram) == b"ab"
    assert c.tlb_hits == 1
    assert not c.vdma(base, base, 8, 4, ram)
    assert not c.vdma(base, base + 4096, 7, 4, ram)
    assert c.vdma(base + 1, base, 7, 5, ram) and ram == b"aabcde!"
    assert c.vdma(base, base + 4, 7, 4, ram) and ram == b"de\0\0de!"
    assert calls == list("rrrwrw")


def test_register_operations() -> None:
    calls: list[int] = []

    def sample(ctx: memoryview, off: int, width: int) -> int:
        calls.append(width)
        value = read_scalar(ctx, off, width)
        write_scalar(ctx, off, width, 0)
        return value

    def clear(ctx: memoryview, off: int, width: int, value: int) -> None:
        calls.append(-width)
        write_scalar(ctx, off, width, read_scalar(ctx, off, width) & ~value)

    c = VMMIOController()
    ram = bytearray(4096)
    ram[0] = 7
    addr = 0xF0000000
    c.map_shared_passthrough_page(addr >> 12, 0, ops=MemoryOps(sample, clear, fixed_width=4))
    c.transfer(addr, 1, 4, ram, bytes([2, 0, 0, 0]))
    assert ram[0] == 5
    assert c.access(addr, False, 1, 1)[0] == TrapCode.ACCESS_VIOLATION
    assert c.access(addr + 1, True, 1, 4)[0] == TrapCode.ACCESS_VIOLATION
    for n in (0, 4):
        assert not c.vdma(addr, addr, 1, n, ram)
    assert c.transfer(addr, 1, 4, ram) == bytes([5, 0, 0, 0])
    assert ram[0] == 0 and calls == [-4, 4]
    c.unbind(c.ptes[addr >> 12] >> 20)
    c.map_shared_passthrough_page(addr >> 12, 0, ops=BUFFER_OPS)
    ram[0] = 9
    assert c.vdma(addr + 4, addr, 1, 4, ram) and ram[4] == 9


def test_device_loan_and_reuse() -> None:
    """TEST-VMMIO-33: trust the scheduler, revoke every page before ID reuse."""
    actor: int | None = None
    base = 0xF0000000
    device = Device(Backing(base >> 12, 0, 6000, False), True, False)
    ctrl = VMMIOController(
        capacity=Stage3Capacity(passthrough_pages=2), platform=device, current_task=lambda: actor
    )
    ram = bytearray(6000)
    ram[4096] = 42
    assert not ctrl.lend_passthrough(True, False)
    actor = 7
    assert not ctrl.lend_passthrough(True, True)
    assert ctrl.lend_passthrough(True, False)
    handle = ctrl.hal.lend(0, "tx")
    assert handle is not None
    assert ctrl.transfer(base + 4096, 7, 1, ram) == b"*"
    assert ctrl.access(base, True, 7)[0] == TrapCode.ACCESS_VIOLATION
    assert ctrl.access(base, False, 7)[0] == VmmioStatus.OK_PHYSICAL
    actor = 8
    assert not ctrl.return_passthrough() and not ctrl.lend_passthrough(True, False)
    for addr in (base, base + 4096, 0xD0000000):
        assert ctrl.access(addr, False, 7)[0] == TrapCode.OWNER_MISMATCH
    actor = None
    ctrl.task_exited(8)
    assert ctrl.access(base, False, 7)[0] == TrapCode.OWNER_MISMATCH
    ctrl.task_exited(7)
    actor = 7
    for addr in (base, base + 4096, 0xD0000000):
        assert ctrl.access(addr, False, 7)[0] == TrapCode.UNREGISTERED_PAGE
    assert ctrl.lend_passthrough(True, False) and ctrl.return_passthrough()
    assert not ctrl.return_passthrough() and ram[4096] == 42


def test_hal_direction() -> None:
    """TEST-HAL-28: change cached rights only at explicit operation boundaries."""
    actor = 7
    ctrl = VMMIOController(current_task=lambda: actor)
    pool = ctrl.hal
    base = 0xD0000000
    denied = TrapCode.ACCESS_VIOLATION
    tx = pool.lend(0, "tx")
    assert tx and not pool.begin(tx, "rx")
    assert ctrl.access(base, True, 7)[0] == VmmioStatus.OK_PHYSICAL
    actor = 8
    assert not pool.begin(tx, "tx")
    actor = 7
    assert ctrl.access(base, True, 7)[0] == VmmioStatus.OK_PHYSICAL
    assert pool.begin(tx, "tx") and not pool.release(tx)
    assert ctrl.access(base, True, 7)[0] == denied
    assert ctrl.access(base, False, 7)[0] == denied
    assert pool.finish(tx, 0) and ctrl.access(base, True, 7)[0] == VmmioStatus.OK_PHYSICAL
    assert pool.release(tx)
    rx = pool.lend(0, "rx")
    assert rx and not pool.begin(rx, "tx")
    assert ctrl.access(base, False, 7)[0] == denied
    assert pool.begin(rx, "rx") and not pool.begin(rx, "rx")
    assert pool.finish(rx, 1)
    assert ctrl.access(base, False, 7)[0] == VmmioStatus.OK_PHYSICAL
    assert ctrl.access(base, True, 7)[0] == denied
    assert pool.begin(rx, "rx") and ctrl.access(base, False, 7)[0] == denied
    assert pool.finish(rx, 0) and ctrl.access(base, False, 7)[0] == denied
    assert pool.begin(rx, "rx")
    pool.reclaim(7)
    assert not pool.finish(rx, 1)
    assert ctrl.access(base, False, 7)[0] == TrapCode.UNREGISTERED_PAGE


if __name__ == "__main__":
    test_hal_direction()
    test_device_loan_and_reuse()
    test_register_operations()
    test_leaf_dispatch()
    test_module_address_views()
    test_ram_bypass_never_touches_page_table()
    test_static_device_dispatch()
    test_tlb_hit_after_first_walk()
    test_dynamic_mapping_is_single_guest()
    test_undefined_fc_traps()
    test_shm_unmap_isolation()
    test_revoke_invalidates_tlb_and_blocks_unmapped_access()
    test_linear_ram_is_bounds_checked_not_waved_through()
    test_linear_ram_bound_check_works_for_non_power_of_two_size()
    test_access_width_stays_inside_ram_and_shm_mappings()
    test_tlb_index_separates_function_codes()
    test_interleaved_device_and_shm_keep_hitting_the_tlb()
    test_flatmap_pte_registration_and_tlb_caching()
    test_shm_virtual_address_allocator_consecutive()
    test_shm_full_bitmap()
    test_vmmio_alloc_and_map_multipage()
    test_passthrough_page_access()
    test_permission_checks_enforced_even_on_tlb_hit()
    test_tlb_slot_conflict_eviction()
    test_memory_reference_padding()
    test_stage3_capacity()
    print("[PASS] All vMMIO concept tests passed successfully.")
