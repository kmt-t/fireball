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
from enum import IntEnum
from typing import TypedDict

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


TrapCode = VmmioStatus


# Function Codes (bits[31:28]) — see runtime_vmmio.md "アドレス分解の対応関係"
FC_STATIC_DEVICE = 0xC  # 0xC000_0000: IPCR / vIRQ (Stage 2 device access)
FC_DYNAMIC = 0xD  # 0xD000_0000: HAL-owned bounded dynamic buffers
FC_SHM = 0xE  # 0xE000_0000: Shared Memory (Stage 3, owner-checked)
FC_PASSTHROUGH = 0xF  # 0xF000_0000: Physical passthrough (Stage 3)
FB_TASK_ID_INVALID = 0x00
FB_TASK_ID_FLIGHT = 0xFF


class VmmioAddress:
    """Decodes a 32-bit guest address into fields. See runtime_vmmio.md (主要なクラス・構造体・配列・定数)."""

    def __init__(self, raw: int):
        self.raw = raw & 0xFFFF_FFFF

    def is_linear(self) -> bool:
        # Bit[31] == 0 -> guest RAM (Stage 1), fast-bypass vMMIO entirely.
        return (self.raw & 0x8000_0000) == 0

    def fc(self) -> int:
        return (self.raw >> 28) & 0xF

    def device_metadata(self) -> int:
        # Static-device metadata: bits [27:16] (12 bits)
        return (self.raw >> 16) & 0xFFF

    def vpn(self) -> int:
        # 20-bit Virtual Page Number (VPN)
        return self.raw >> 12

    def offset(self) -> int:
        return self.raw & 0xFFF


class StaticDevicePTE:
    """FC=12 (Static Device). Holds permission flags and optional handler."""

    def __init__(
        self,
        handler: Callable[[int, int, bool], None] | None = None,
        read: bool = True,
        write: bool = True,
        cacheable: bool = False,
    ):
        self.handler = handler
        self.read = read
        self.write = write
        self.cacheable = cacheable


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
        if k <= 0 or k > self.num_vpages:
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


class Stage3PTE:
    """
    FC=14/15 (SHM / PASSTHROUGH). 32-bit layout, no bit overlap:
        [31:12] PPN(20) | [11] VALID | [10] READ | [9] WRITE | [8] EXEC | [7:0] OWNER_TASK_ID
    """

    def __init__(
        self,
        phys_page: int,
        valid: bool = True,
        read: bool = True,
        write: bool = True,
        exec_: bool = False,
        owner_id: int = FB_TASK_ID_INVALID,
        mapping_size: int = 4096,
    ):
        self.phys_page = phys_page
        self.valid = valid
        self.read = read
        self.write = write
        self.exec_ = exec_
        self.owner_id = owner_id
        self.mapping_size = mapping_size


class TLBSlot(TypedDict):
    vpn: int
    pte: StaticDevicePTE | Stage3PTE | None


class VMMIOController:
    """
    FlatMap Page Table (vpn -> PTE) with a direct-mapped 32-entry software TLB.
        TLB hits provide O(1) hot-path access, while TLB misses look up the FlatMap.
    """

    def __init__(self, guest_ram_size: int = 8192):  # FB_CONF_GUEST_RAM_SIZE
        assert guest_ram_size > 0
        self.guest_ram_size = guest_ram_size
        self.allocator = ShmVirtualAddressAllocator()
        # FlatMap PTE storage: vpn (20-bit) -> PTE
        self.ptes: dict[int, StaticDevicePTE | Stage3PTE] = {}
        # Direct-mapped TLB: 32 slots, keyed by a 5-bit Folding XOR Hash over 20-bit VPN.
        self.tlb: list[TLBSlot] = [TLBSlot(vpn=0xFFFF_FFFF, pte=None) for _ in range(32)]
        self.tlb_hits = 0
        self.tlb_misses = 0

    # --- Static & Dynamic PTE Registration (FlatMap) ---
    def map_dynamic_page(self, vpn: int, phys_page: int, owner_id: int, mapping_size: int) -> None:
        """Maps one HAL-owned FC=13 page to its current guest owner."""
        assert (vpn >> 16) == FC_DYNAMIC
        assert owner_id > 0
        assert 0 < mapping_size <= 4096
        self.ptes[vpn] = Stage3PTE(
            phys_page=phys_page, owner_id=owner_id, mapping_size=mapping_size
        )
        tlb_idx = self.tlb_index(vpn)
        if self.tlb[tlb_idx]["vpn"] == vpn:
            self.tlb[tlb_idx] = TLBSlot(vpn=0xFFFF_FFFF, pte=None)

    def unmap_dynamic_page(self, vpn: int) -> None:
        """Unmaps one FC=13 page and invalidates its TLB entry."""
        assert (vpn >> 16) == FC_DYNAMIC
        if vpn in self.ptes:
            del self.ptes[vpn]
        tlb_idx = self.tlb_index(vpn)
        if self.tlb[tlb_idx]["vpn"] == vpn:
            self.tlb[tlb_idx] = TLBSlot(vpn=0xFFFF_FFFF, pte=None)

    def map_static_device(
        self,
        vpn: int,
        handler: Callable[[int, int, bool], None] | None = None,
        read: bool = True,
        write: bool = True,
    ) -> None:
        """Registers a Stage 2 static device page (FC=12) into FlatMap."""
        self.ptes[vpn] = StaticDevicePTE(handler=handler, read=read, write=write)

    def map_shm_page(
        self,
        vpn: int,
        phys_page: int,
        read: bool = True,
        write: bool = True,
        owner_id: int = FB_TASK_ID_INVALID,
        mapping_size: int = 4096,
    ) -> None:
        """Registers a Stage 3 SHM page (FC=14) into FlatMap."""
        assert 0 < mapping_size <= 4096
        self.ptes[vpn] = Stage3PTE(
            phys_page=phys_page,
            valid=True,
            read=read,
            write=write,
            exec_=False,
            owner_id=owner_id,
            mapping_size=mapping_size,
        )

    def unmap_shm_page(self, vpn: int) -> None:
        """Unmaps an SHM page: deletes PTE and invalidates matching TLB entry."""
        if vpn in self.ptes:
            del self.ptes[vpn]
        tlb_idx = self.tlb_index(vpn)
        if self.tlb[tlb_idx]["vpn"] == vpn:
            self.tlb[tlb_idx] = TLBSlot(vpn=0xFFFF_FFFF, pte=None)

    def alloc_and_map_shm(
        self,
        num_pages: int,
        phys_pages: list[int],
        read: bool = True,
        write: bool = True,
    ) -> int | None:
        """
        Allocates consecutive virtual pages and maps them to physical pages.
        Returns the base virtual address (0xE000_xxxx) or None if allocation fails.
        """
        if len(phys_pages) != num_pages:
            raise ValueError("Number of physical pages must match num_pages")
        vpage_start = self.allocator.alloc_consecutive(num_pages)
        if vpage_start is None:
            return None
        for i, phys in enumerate(phys_pages):
            vpn = self.allocator.vpage_to_vpn(vpage_start + i)
            self.map_shm_page(vpn, phys, read=read, write=write)
        return self.allocator.vpage_to_addr(vpage_start)

    def unmap_and_free_shm(self, vpage_start: int, num_pages: int) -> None:
        """Unmaps consecutive pages and frees them back to the bitmap allocator."""
        for i in range(num_pages):
            vpn = self.allocator.vpage_to_vpn(vpage_start + i)
            self.unmap_shm_page(vpn)
        self.allocator.free_consecutive(vpage_start, num_pages)

    def map_passthrough_page(
        self, vpn: int, phys_page: int, read: bool = True, write: bool = True
    ) -> None:
        """Registers a Stage 3 Passthrough page (FC=15) into FlatMap."""
        self.ptes[vpn] = Stage3PTE(
            phys_page=phys_page,
            valid=True,
            read=read,
            write=write,
            exec_=True,
        )

    def revoke_shm(self, vpn: int) -> None:
        """IPC Router Revoke phase: unmaps the page and flushes its TLB entry."""
        self.unmap_shm_page(vpn)

    # --- Hot path: TLB lookup + FlatMap fallback ---
    @staticmethod
    def tlb_index(vpn: int) -> int:
        """
        5-bit Folding XOR Hash over 20-bit VPN: 20 -> 10 -> 5.
        """
        temp = vpn ^ (vpn >> 10)
        temp = temp ^ (temp >> 5)
        return temp & 0x1F

    def _lookup_pte(self, addr: VmmioAddress) -> StaticDevicePTE | Stage3PTE | None:
        """Returns the PTE from TLB (O(1)) or falls back to FlatMap."""
        vpn = addr.vpn()
        tlb_idx = self.tlb_index(vpn)
        slot = self.tlb[tlb_idx]
        if slot["vpn"] == vpn:
            self.tlb_hits += 1
            return slot["pte"]
        self.tlb_misses += 1
        # FlatMap lookup
        pte = self.ptes.get(vpn)
        if pte is None:
            return None  # UNREGISTERED_PAGE or UNDEFINED_FC
        # Refill: direct-mapped, unconditional overwrite (O(1), no eviction search).
        self.tlb[tlb_idx] = TLBSlot(vpn=vpn, pte=pte)
        return pte

    def access(
        self,
        raw_addr: int,
        is_write: bool,
        current_task_id: int = FB_TASK_ID_INVALID,
        access_size: int = 1,
    ) -> tuple[VmmioStatus, int]:
        """
        Full dispatch: RAM bypass -> TLB/FlatMap -> permission check (always,
        TLB hit or not) -> static-device dispatch or physical access.
        Returns (status, physical_address). The second field is zero unless
        the status is OK_PHYSICAL.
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
        # 2. TLB / FlatMap lookup.
        pte = self._lookup_pte(addr)
        if pte is None:
            # Check known valid FCs for proper trap classification
            if not (
                addr.fc() == FC_STATIC_DEVICE
                or addr.fc() == FC_DYNAMIC
                or addr.fc() == FC_SHM
                or addr.fc() == FC_PASSTHROUGH
            ):
                return (
                    TrapCode.UNDEFINED_FC,
                    0,
                )
            return (TrapCode.UNREGISTERED_PAGE, 0)
        # 3. Permission check — runs unconditionally, TLB hit or miss.
        if isinstance(pte, StaticDevicePTE):
            if is_write and not pte.write:
                return (TrapCode.ACCESS_VIOLATION, 0)
            if not is_write and not pte.read:
                return (TrapCode.ACCESS_VIOLATION, 0)
            if access_size > 4096 - addr.offset():
                return (TrapCode.OUT_OF_BOUNDS, 0)
            if pte.handler is not None:
                pte.handler(addr.device_metadata(), addr.offset(), is_write)
            return (VmmioStatus.OK_STATIC_DEVICE, 0)
        # Stage3PTE (DYNAMIC / SHM / PASSTHROUGH)
        if not pte.valid:
            return (TrapCode.ACCESS_VIOLATION, 0)
        if is_write and not pte.write:
            return (TrapCode.ACCESS_VIOLATION, 0)
        if not is_write and not pte.read:
            return (TrapCode.ACCESS_VIOLATION, 0)
        if access_size > 4096 - addr.offset():
            return (TrapCode.OUT_OF_BOUNDS, 0)

        if addr.fc() == FC_DYNAMIC and pte.owner_id != current_task_id:
            return (TrapCode.OWNER_MISMATCH, 0)
        if addr.fc() == FC_SHM and pte.owner_id != FB_TASK_ID_INVALID:
            if pte.owner_id == FB_TASK_ID_FLIGHT or pte.owner_id != current_task_id:
                return (TrapCode.OWNER_MISMATCH, 0)
        if addr.fc() in (FC_DYNAMIC, FC_SHM) and (
            addr.offset() >= pte.mapping_size or access_size > pte.mapping_size - addr.offset()
        ):
            return (TrapCode.OUT_OF_BOUNDS, 0)

        phys_addr = (pte.phys_page << 12) | addr.offset()
        return (VmmioStatus.OK_PHYSICAL, phys_addr)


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
    runtime = VMMIOController()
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
    runtime.map_dynamic_page(vpn=0xD0000, phys_page=0x2000, owner_id=7, mapping_size=256)
    addr = 0xD000_0040
    assert a.resolve(addr, 4, 7) == b.resolve(addr, 4, 7) == (VmmioStatus.OK_PHYSICAL, 0x2000040)
    assert runtime.tlb_hits == 1
    assert c.resolve(addr, 4, 8)[0] == TrapCode.OWNER_MISMATCH
    runtime.unmap_dynamic_page(0xD0000)
    assert b.resolve(addr, 4, 7)[0] == TrapCode.UNREGISTERED_PAGE


def test_ram_bypass_never_touches_page_table() -> None:
    ctrl = VMMIOController()
    status, _ = ctrl.access(0x0000_1000, is_write=False)
    assert status == VmmioStatus.OK_GUEST_RAM
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 0


def test_static_device_dispatch() -> None:
    ctrl = VMMIOController()
    dispatched = []
    vpn = (0xC000_0000 | (0x042 << 16)) >> 12
    ctrl.map_static_device(
        vpn=vpn, handler=lambda sys_id, off, w: dispatched.append((sys_id, off, w))
    )
    addr = 0xC042_0004
    status, _ = ctrl.access(addr, is_write=True)
    assert status == VmmioStatus.OK_STATIC_DEVICE
    assert dispatched == [(0x042, 0x004, True)]


def test_tlb_hit_after_first_walk() -> None:
    ctrl = VMMIOController()
    ctrl.map_static_device(vpn=0xC0001, handler=lambda sys_id, o, w: None)
    addr = 0xC000_1000
    status1, _ = ctrl.access(addr, is_write=False)
    assert status1 == VmmioStatus.OK_STATIC_DEVICE
    assert ctrl.tlb_misses == 1 and ctrl.tlb_hits == 0
    status2, _ = ctrl.access(addr, is_write=False)
    assert status2 == VmmioStatus.OK_STATIC_DEVICE
    assert ctrl.tlb_hits == 1, "second access to the same page must hit the TLB"


def test_dynamic_mapping_is_single_guest() -> None:
    """FC=13 DYNAMIC mapping is only accessible by its current guest owner."""
    ctrl = VMMIOController()
    ctrl.map_dynamic_page(vpn=0xD0000, phys_page=0x2000, owner_id=7, mapping_size=256)
    status, physical = ctrl.access(0xD000_0040, is_write=True, current_task_id=7)
    assert status == VmmioStatus.OK_PHYSICAL
    assert physical == (0x2000 << 12) | 0x40
    status, _ = ctrl.access(0xD000_0040, is_write=True, current_task_id=8)
    assert status == TrapCode.OWNER_MISMATCH
    for offset, width in ((255, 2), (256, 1), (0, 257)):
        status, _ = ctrl.access(
            0xD000_0000 + offset, is_write=True, current_task_id=7, access_size=width
        )
        assert status == TrapCode.OUT_OF_BOUNDS
    # Read the mapped HAL slot through the current translation. Retaining
    # a value copy must not retain access to the underlying slot.
    slot = bytearray(256)
    slot[64:68] = b"data"
    status, physical = ctrl.access(0xD000_0040, is_write=False, current_task_id=7, access_size=4)
    assert status == VmmioStatus.OK_PHYSICAL and physical is not None
    offset = physical - (0x2000 << 12)
    snapshot = bytes(memoryview(slot)[offset : offset + 4])
    ctrl.unmap_dynamic_page(0xD0000)
    slot[64:68] = b"next"
    status, _ = ctrl.access(0xD000_0040, is_write=False, current_task_id=7, access_size=4)
    assert status == TrapCode.UNREGISTERED_PAGE
    assert snapshot == b"data"


def test_undefined_fc_traps() -> None:
    ctrl = VMMIOController()
    status, _ = ctrl.access(0x8000_0000 | (0xB << 28), is_write=False)  # FC=11, reserved
    assert status == TrapCode.UNDEFINED_FC


def test_shm_unmap_isolation() -> None:
    """Access control via mapping presence: unmapped page traps unconditionally."""
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0002, phys_page=0x1234)
    addr = 0xE000_2000
    # Mapped: access succeeds.
    status, _ = ctrl.access(addr, is_write=True)
    assert status == VmmioStatus.OK_PHYSICAL
    # Revoke (ownership transfer / unmap): page is removed from FlatMap & TLB.
    ctrl.unmap_shm_page(vpn=0xE0002)
    # Subsequent access traps as unregistered page.
    status, _ = ctrl.access(addr, is_write=True)
    assert status == TrapCode.UNREGISTERED_PAGE


def test_revoke_invalidates_tlb_and_blocks_unmapped_access() -> None:
    """Revocation immediately purges TLB and triggers UNREGISTERED_PAGE trap."""
    ctrl = VMMIOController()
    ctrl.map_shm_page(vpn=0xE0003, phys_page=0x5678)
    addr = 0xE000_3000
    ctrl.access(addr, is_write=False)  # warms the TLB
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 1
    ctrl.revoke_shm(vpn=0xE0003)
    # After revocation, PTE is gone: access traps.
    status, _ = ctrl.access(addr, is_write=False)
    assert status == TrapCode.UNREGISTERED_PAGE
    # The revoke must have forced a fresh walk (TLB entry was invalidated).
    assert ctrl.tlb_misses == 2


def test_linear_ram_is_bounds_checked_not_waved_through() -> None:
    """The Bit31 bypass must still enforce `{MemoryBoundaryCheck}`."""
    ctrl = VMMIOController(guest_ram_size=8192)
    ok, _ = ctrl.access(0x0000_1FFF, is_write=True)
    assert ok == VmmioStatus.OK_GUEST_RAM, "last in-range byte must be accepted"
    for bad in (0x0000_2000, 0x0001_0000, 0x7FFF_FFFF):
        st, _ = ctrl.access(bad, is_write=True)
        assert st == TrapCode.OUT_OF_BOUNDS, f"{bad:#x} is past the 8KB allocation"
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 0, (
        "the Stage 1 path must never touch the page table"
    )


def test_linear_ram_bound_check_works_for_non_power_of_two_size() -> None:
    """Comparison-based bounds checking (no mask) must not constrain guest_ram_size to a
    power of two. This is exactly the gap the earlier mask-based design left open: a mask
    derived from a non-power-of-two size does not land on the real boundary."""
    ctrl = VMMIOController(guest_ram_size=12288)  # 12KB — not a power of two
    ok, _ = ctrl.access(12287, is_write=False)
    assert ok == VmmioStatus.OK_GUEST_RAM, "last in-range byte (size-1) must be accepted"
    st, _ = ctrl.access(12288, is_write=False)
    assert st == TrapCode.OUT_OF_BOUNDS, "the first byte past the real 12KB boundary must trap"


def test_access_width_stays_inside_ram_and_shm_mappings() -> None:
    ctrl = VMMIOController(guest_ram_size=8192)
    status, _ = ctrl.access(8190, is_write=True, access_size=4)
    assert status == TrapCode.OUT_OF_BOUNDS

    ctrl.map_shm_page(vpn=0xE0004, phys_page=0x1234, mapping_size=4)
    status, _ = ctrl.access(0xE000_4000, is_write=True, access_size=4)
    assert status == VmmioStatus.OK_PHYSICAL
    status, _ = ctrl.access(0xE000_4001, is_write=True, access_size=4)
    assert status == TrapCode.OUT_OF_BOUNDS


def test_tlb_index_separates_function_codes() -> None:
    """FC=12 page 3 and FC=14 page 3 must not share a TLB slot."""
    idx = VMMIOController.tlb_index
    a = idx(0xC0003)
    b = idx(0xE0003)
    c = idx(0xF0003)
    assert len({a, b, c}) == 3, f"FCs collide: {a}, {b}, {c}"


def test_interleaved_device_and_shm_keep_hitting_the_tlb() -> None:
    """The IPCR static-device and SHM pattern must not thrash."""
    ctrl = VMMIOController()
    ctrl.map_static_device(vpn=0xC0003, handler=lambda device_metadata, o, w: None)
    ctrl.map_shm_page(vpn=0xE0003, phys_page=0x900)
    sysc = 0xC000_3000
    shm = 0xE000_3000
    for _ in range(10):
        ctrl.access(sysc, is_write=True)
        ctrl.access(shm, is_write=True)

    total = ctrl.tlb_hits + ctrl.tlb_misses
    assert ctrl.tlb_hits / total >= 0.9, f"expected >=90% hit rate, got {ctrl.tlb_hits}/{total}"


def test_flatmap_pte_registration_and_tlb_caching() -> None:
    """FlatMap stores PTEs, with direct-mapped TLB acceleration."""
    ctrl = VMMIOController()
    # Register 32 distinct SHM pages
    for p in range(32):
        ctrl.map_shm_page(vpn=0xE0000 + p, phys_page=0x1000 + p)

    assert len(ctrl.ptes) == 32, "all 32 pages must be stored in FlatMap"
    # Access all 32 pages
    for p in range(32):
        addr = 0xE000_0000 | (p << 12) | 0x10
        st, phys_addr = ctrl.access(addr, is_write=False)
        assert st == VmmioStatus.OK_PHYSICAL
        assert phys_addr == ((0x1000 + p) << 12) | 0x10

    # Repeated access to a hot working set of 8 pages achieves 100% TLB hits
    for p in range(8):
        addr = 0xE000_0000 | (p << 12)
        ctrl.access(addr, is_write=False)

    before_hits = ctrl.tlb_hits
    for _ in range(10):
        for p in range(8):
            addr = 0xE000_0000 | (p << 12)
            st, _ = ctrl.access(addr, is_write=False)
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


def test_vmmio_alloc_and_map_multipage() -> None:
    """Controller allocates consecutive virtual pages and maps them to physical pages."""
    ctrl = VMMIOController()
    phys = [0x2000, 0x2001, 0x2002]
    base_vaddr = ctrl.alloc_and_map_shm(num_pages=3, phys_pages=phys)
    assert base_vaddr == 0xE000_0000
    # Access across all 3 pages
    for i in range(3):
        vaddr = base_vaddr + (i * 4096) + 0x40
        st, phys_addr = ctrl.access(vaddr, is_write=True)
        assert st == VmmioStatus.OK_PHYSICAL
        expected_phys = (phys[i] << 12) | 0x40
        assert phys_addr == expected_phys

    # Unmap and free
    ctrl.unmap_and_free_shm(vpage_start=0, num_pages=3)
    # Access should now trap as unregistered page
    st, _ = ctrl.access(base_vaddr, is_write=True)
    assert st == TrapCode.UNREGISTERED_PAGE


def test_passthrough_page_access() -> None:
    """TEST-VMMIO-25: PASSTHROUGH (FC=15) physical address translation."""
    ctrl = VMMIOController()
    ctrl.map_passthrough_page(vpn=0xF0005, phys_page=0x9ABC, read=True, write=True)
    addr = 0xF000_5080
    status, phys_addr = ctrl.access(addr, is_write=False)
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
    status, _ = ctrl.access(addr, is_write=False)
    assert status == VmmioStatus.OK_PHYSICAL
    assert ctrl.tlb_hits == 0 and ctrl.tlb_misses == 1

    # 2. Subsequent write access hits TLB lookup, but must be blocked by permission check
    status, _ = ctrl.access(addr, is_write=True)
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
    ctrl.access(vpn_a << 12, is_write=False)
    assert ctrl.tlb_misses == 1 and ctrl.tlb_hits == 0
    slot_entry_a = ctrl.tlb[target_slot]
    assert slot_entry_a is not None and slot_entry_a["vpn"] == vpn_a

    # 2. Access B: Miss (slot evicted and overwritten with B)
    ctrl.access(vpn_b << 12, is_write=False)
    assert ctrl.tlb_misses == 2 and ctrl.tlb_hits == 0
    slot_entry_b = ctrl.tlb[target_slot]
    assert slot_entry_b is not None and slot_entry_b["vpn"] == vpn_b

    # 3. Access A again: Miss (because A was evicted by B)
    ctrl.access(vpn_a << 12, is_write=False)
    assert ctrl.tlb_misses == 3 and ctrl.tlb_hits == 0
    slot_entry_re_a = ctrl.tlb[target_slot]
    assert slot_entry_re_a is not None and slot_entry_re_a["vpn"] == vpn_a


if __name__ == "__main__":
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
    test_vmmio_alloc_and_map_multipage()
    test_passthrough_page_access()
    test_permission_checks_enforced_even_on_tlb_hit()
    test_tlb_slot_conflict_eviction()
    print("[PASS] All vMMIO concept tests passed successfully.")
