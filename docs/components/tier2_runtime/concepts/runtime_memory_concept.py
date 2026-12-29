"""
docs/components/tier2_runtime/concepts/runtime_memory_concept.py
Reference Concept Implementation & Test Suite: Memory Manager Implementation
(system_allocator / shm_allocator), realizing the abstract contract defined in
docs/components/tier1_interface/system_memory.md (co_mem).
Implementation Invariants & Gotchas:
- {PageGranularPermissionIsolation}: 4KB virtual reservation slots are isolated; physical SHM usage is charged by requested bytes.
- {NonOwnerAccessBlock}: Strict ownership enforcement prevents non-owners from releasing or accessing blocks.
- {OwnershipRevokeBoundary}: In-flight blocks are unmapped from vMMIO and TLB is flushed immediately.
- ARMv8-M MPU/W^X realization is TBD and is not modeled as a conformance claim.
"""

from __future__ import annotations

import inspect
from collections.abc import Iterator
from dataclasses import dataclass, field
from enum import Enum, auto
from types import TracebackType
from typing import Generic, TypeVar

if __package__:
    from .loader_concept import BumpAllocator
    from .vmmio_concept import Backing, Stage3Capacity, VMMIOController, VmmioStatus
else:
    from loader_concept import BumpAllocator
    from vmmio_concept import Backing, Stage3Capacity, VMMIOController, VmmioStatus

BACKS = ["components/tier2_runtime/runtime_memory.md"]

T = TypeVar("T")

# -----------------------------------------------------------------------------
# Configuration & Constants (FB_CONF_*)
# -----------------------------------------------------------------------------

FB_CONF_MEMORY_POOL_SIZE = 23552  # system_config.md: sum of all sub-pools (bytes)
FB_CONF_TASK_HEAP_SIZES = (4096,)  # system_config.md: per-VM-slot partition-size table
FB_CONF_RUNTIME_BUMP_ARENA_BYTES = 131072  # Separate simulator arena per VM.
FB_CONF_MAX_TASKS = 16
FB_CONF_MAX_SHM_PAGES = Stage3Capacity().virtual_pages
FB_CONF_MAX_SHM_BLOCKS = Stage3Capacity().blocks
FB_PAGE_SIZE = 4096  # 4KB SHM page size
FB_CONF_SHM_SIZE = (
    Stage3Capacity().shm_bytes
)  # Physical SHM backing budget; virtual slots are separate.
FB_WASM_PAGE_SIZE = 65536  # 64KB WASM page size
# Abstract address used only by this Python model; not an ARM physical address.
FB_CONF_SHM_SIM_BASE = 0
FB_TASK_ID_FLIGHT = 0xFF  # Flight sentinel during IPC transfer (8-bit PTE owner_id compliant)
FB_TASK_ID_KERNEL = 0x00

# -----------------------------------------------------------------------------
# Error & Recovery Strategy Types
# -----------------------------------------------------------------------------


class RecoveryAction(Enum):
    RETRY = auto()
    DEGRADE = auto()
    RESTART_TASK = auto()
    PANIC = auto()


@dataclass
class RecoveryStrategy:
    action: RecoveryAction
    message: str


@dataclass
class MemoryErrorResult:
    error_code: str
    recovery: RecoveryStrategy

    def __str__(self) -> str:
        return f"MemoryError({self.error_code}: {self.recovery.message}, action={self.recovery.action.name})"


@dataclass
class Result(Generic[T]):
    value: T | None = None
    error: MemoryErrorResult | None = None

    @property
    def is_ok(self) -> bool:
        return self.error is None

    @property
    def is_err(self) -> bool:
        return self.error is not None

    def unwrap(self) -> T:
        if self.error is not None:
            raise RuntimeError(f"Unwrap failed on Result: {self.error}")
        assert self.value is not None
        return self.value


# -----------------------------------------------------------------------------
# Memory Views & Handles (tier1_interface/system_memory.md Tier 1 co_mem Contract Compliant)
# -----------------------------------------------------------------------------


@dataclass(frozen=True)
class VmLayout:
    heap_offset: int
    heap_size: int
    arena_offset: int
    heap_end_with_padding: int


def vm_layouts(sizes: tuple[int, ...], alignment: int) -> tuple[VmLayout, ...]:
    """StaticConfig.base over padded widths. Padding is never lent."""
    if alignment <= 0 or alignment & (alignment - 1):
        raise ValueError("Invalid heap alignment")
    offset = 0
    layouts = []
    for index, size in enumerate(sizes):
        if size <= 0:
            raise ValueError("Empty VM partition")
        end = offset + ((size + alignment - 1) & -alignment)
        arena_offset = index * FB_CONF_RUNTIME_BUMP_ARENA_BYTES
        if end > 0xFFFF_FFFF or arena_offset + FB_CONF_RUNTIME_BUMP_ARENA_BYTES > 0xFFFF_FFFF:
            raise ValueError("VM layout exceeds 32-bit pool size")
        layouts.append(VmLayout(offset, size, arena_offset, end))
        offset = end
    return tuple(layouts)


@dataclass(frozen=True, eq=False)
class VmBinding:
    """One execution lifetime supplied by the scheduler, independent of numeric ID reuse."""

    slot: int
    task_id: int
    runtime_id: int


@dataclass
class PartitionView:
    """Fixed-size non-owning partition view leased to a specific task."""

    owner: int
    base_address: int
    size: int
    data: bytearray
    active: bool = True

    def is_valid_for(self, task_id: int) -> bool:
        return self.active and self.owner == task_id


@dataclass(eq=False)
class PoolRef(Generic[T]):
    """Typed slot reference within static pool."""

    owner: int
    slot_idx: int
    instance: T


# -----------------------------------------------------------------------------
# vMMIO FC=14 PTE Registry (Simulated Hardware & Subsystem Coordination)
# -----------------------------------------------------------------------------


class VMMIOPTERegistry:
    """Drive the actual Stage 3 model at allocation, revoke and grant."""

    def __init__(self, capacity: Stage3Capacity) -> None:
        self.controller = VMMIOController(capacity=capacity)
        self.ptes = self.controller.ptes

    def map_block(self, slot: ShmSlot) -> None:
        assert slot.owner is not None
        self.controller.bind(
            slot.page_idx + 1,
            Backing(0xE0000 + slot.page_idx, slot.base_address, slot.size, True),
            14,
            slot.owner,
        )

    def unmap_block(self, slot: ShmSlot) -> None:
        self.controller.unbind(slot.page_idx + 1)

    def is_mapped(self, page_idx: int) -> bool:
        return 0xE0000 + page_idx in self.ptes


# -----------------------------------------------------------------------------
# RAII SharedBlock (Zero-Copy Transfer)
# -----------------------------------------------------------------------------


@dataclass(eq=False)
class ShmSlot:
    """One physical interval and its independent virtual reservation."""

    page_idx: int
    base_address: int
    size: int
    owner: int | None  # None represents R. In-flight IPC stays in L.
    claimable: bool = False
    pins: set[SharedPin] = field(default_factory=set)

    @property
    def pages(self) -> range:
        return range(self.page_idx, self.page_idx + (self.size + FB_PAGE_SIZE - 1) // FB_PAGE_SIZE)

    @property
    def shm_id(self) -> int:
        return self.page_idx << 8  # First reserved page, slot_idx = 0.


class SharedPin:
    """An outstanding trusted operation. Its completion grants no new access."""

    def __init__(self, manager: MemoryManager, slot: ShmSlot) -> None:
        self._manager = manager
        self._slot = slot
        assert slot.owner not in (None, FB_TASK_ID_FLIGHT) and not slot.claimable
        slot.pins.add(self)

    def finish(self) -> None:
        slot = self._slot
        if self not in slot.pins:
            return
        slot.pins.remove(self)
        if slot.owner is None and not slot.pins:
            self._manager._reclaim(slot)


class SharedBlock:
    """RAII-managed shared memory block for zero-copy IPC."""

    def __init__(self, manager: MemoryManager, slot: ShmSlot) -> None:
        assert slot.owner is not None
        self._slot = slot
        self.shm_id = slot.shm_id
        self.page_idx = slot.page_idx
        self.slot_idx = 0
        self.size = slot.size
        self.owner = slot.owner
        self.base_address = slot.base_address
        self._manager = manager
        self._is_active = True
        self._is_in_flight = False

    def pin(self, caller_task_id: int) -> SharedPin:
        """Record a use before starting work that may outlive this view."""
        self.get_address(caller_task_id)
        return SharedPin(self._manager, self._slot)

    def get_address(self, caller_task_id: int) -> int:
        assert self._is_active, "Cannot access released or dropped SharedBlock"
        assert self.owner == caller_task_id, (
            "{NonOwnerAccessBlock}: non-owner cannot access SharedBlock"
        )
        assert self._slot.owner == self.owner
        return self.base_address

    def read_bytes(self, caller_task_id: int) -> bytes:
        start = self.get_address(caller_task_id) - FB_CONF_SHM_SIM_BASE
        return bytes(self._manager._shm_bytes[start : start + self.size])

    def write_bytes(self, caller_task_id: int, offset: int, data: bytes) -> None:
        start = self.get_address(caller_task_id) - FB_CONF_SHM_SIM_BASE
        assert 0 <= offset <= self.size - len(data)
        self._manager._shm_bytes[start + offset : start + offset + len(data)] = data

    def get_size(self, caller_task_id: int) -> int:
        self.get_address(caller_task_id)
        return self.size

    def get_owner(self) -> int:
        return self.owner

    def release(self, caller_task_id: int) -> None:
        """End the loan. A returned block cannot authorize an IPC grant."""
        self.get_address(caller_task_id)
        self.drop()

    def drop(self) -> None:
        """Close access immediately. The last pin releases the reservation."""
        if self._is_active:
            self._is_active = False
            if self._slot.owner == self.owner:
                self._manager._return_shared(self._slot)

    def __del__(self) -> None:
        self.drop()

    def __enter__(self) -> SharedBlock:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        self.drop()


# -----------------------------------------------------------------------------
# Consolidated Physical Memory Manager Component
# -----------------------------------------------------------------------------


class MemoryManager:
    """Tier 2 physical implementation of the Tier 1 co_mem contract
    (tier1_interface/system_memory.md), realized via system_allocator / shm_allocator
    (runtime_memory.md)."""

    def __init__(
        self,
        *,
        shm_capacity: int = FB_CONF_SHM_SIZE,
        max_shm_blocks: int = FB_CONF_MAX_SHM_BLOCKS,
        task_heap_sizes: tuple[int, ...] = FB_CONF_TASK_HEAP_SIZES,
        heap_alignment: int = 1,
    ) -> None:
        assert 0 <= shm_capacity <= FB_CONF_MAX_SHM_PAGES * FB_PAGE_SIZE
        self.shm_capacity = shm_capacity
        self._shm_bytes = bytearray(shm_capacity)
        self.pool_base: int = 0
        self.pool_size: int = 0
        self.total_allocated_bytes: int = 0
        self.vmmio_registry = VMMIOPTERegistry(Stage3Capacity(shm_capacity, max_shm_blocks))
        self.layouts = vm_layouts(task_heap_sizes, heap_alignment)
        self._alignment = heap_alignment
        self._typed_capacity = 0
        self._typed_bytes = 0
        self._bindings: list[VmBinding | None] = [None] * len(self.layouts)
        self._heaps: list[PartitionView | None] = [None] * len(self.layouts)
        self._arenas: list[BumpAllocator | None] = [None] * len(self.layouts)
        self.current_vm: VmBinding | None = None
        # Typed slot pools
        self.typed_slots: dict[type, list[PoolRef]] = {}
        self.shm_slots: dict[int, ShmSlot] = {}

    def init_manager(self, pool_base: int, pool_size: int) -> Result[bool]:
        """Initialize physical pool with 64KB WASM page alignment."""
        assert pool_base % FB_WASM_PAGE_SIZE == 0, (
            f"pool_base 0x{pool_base:X} must be 64KB aligned (WasmPageAlignment)"
        )
        if self.shm_slots or any(self._bindings) or self.total_allocated_bytes:
            raise ValueError("Cannot reset a pool with live reservations")
        if pool_base < 0 or pool_size < 0 or pool_base + pool_size > 1 << 32:
            raise ValueError("Pool outside the 32-bit address space")
        if pool_base % self._alignment:
            raise ValueError("Misaligned VM pool")
        end = self.layouts[-1].heap_end_with_padding if self.layouts else 0
        if end + self.shm_capacity > pool_size:
            raise ValueError("Static reservations exceed pool capacity")
        self._typed_capacity = pool_size - end - self.shm_capacity
        self.pool_base = pool_base
        self.pool_size = pool_size
        self.total_allocated_bytes = 0
        return Result(value=True)

    # --- Partition Management (system_memory.md: task-heap acquire-task-heap / release-task-heap) ---
    def bind_vm(self, slot: int, task_id: int, runtime_id: int) -> VmBinding:
        """Management-side startup. A busy slot has no fallback to another slot."""
        if (
            not self.pool_size
            or not 0 <= slot < len(self.layouts)
            or not 1 <= task_id <= FB_CONF_MAX_TASKS
        ):
            raise ValueError("Invalid VM slot or task")
        if self._bindings[slot] or any(
            b and (b.task_id == task_id or b.runtime_id == runtime_id) for b in self._bindings
        ):
            raise ValueError("VM slot, task or runtime already bound")
        binding = VmBinding(slot, task_id, runtime_id)
        self._bindings[slot] = binding
        return binding

    def _bound(self, vm: VmBinding | None) -> bool:
        return vm is not None and 0 <= vm.slot < len(self.layouts) and self._bindings[vm.slot] is vm

    def end_vm(self, vm: VmBinding) -> None:
        """Trusted COOS termination. Late notifications cannot retire a replacement."""
        if self._bound(vm):
            self._return_heap(vm.slot)
            for slot in tuple(self.shm_slots.values()):
                if slot.owner == vm.task_id:
                    self._return_shared(slot)
            self._arenas[vm.slot] = None
            self._bindings[vm.slot] = None
            if self.current_vm is vm:
                self.current_vm = None

    def acquire_runtime_arena(self, runtime_id: int) -> Result[BumpAllocator]:
        vm = self.current_vm
        if vm is None or not self._bound(vm) or vm.runtime_id != runtime_id:
            return Result(error=self._invalid_vm())
        arena = self._arenas[vm.slot]
        if arena is None:
            arena = BumpAllocator(FB_CONF_RUNTIME_BUMP_ARENA_BYTES)
            self._arenas[vm.slot] = arena
        return Result(value=arena)

    @staticmethod
    def _invalid_vm() -> MemoryErrorResult:
        return MemoryErrorResult(
            "ERR_INVALID_OWNER", RecoveryStrategy(RecoveryAction.RETRY, "No matching live VM")
        )

    def acquire_task_heap(self) -> Result[PartitionView]:
        vm = self.current_vm
        if vm is None or not self._bound(vm):
            return Result(error=self._invalid_vm())
        if self._heaps[vm.slot] is not None:
            return Result(
                error=MemoryErrorResult(
                    "ERR_ALREADY_ACQUIRED", RecoveryStrategy(RecoveryAction.RETRY, "Already leased")
                )
            )
        layout = self.layouts[vm.slot]
        if self.total_allocated_bytes + layout.heap_size > self.pool_size:
            return Result(
                error=MemoryErrorResult(
                    "ERR_POOL_EXHAUSTED", RecoveryStrategy(RecoveryAction.DEGRADE, "Pool exhausted")
                )
            )
        # bytearray(size) establishes the zero image before publishing the view.
        view = PartitionView(
            vm.task_id,
            self.pool_base + layout.heap_offset,
            layout.heap_size,
            bytearray(layout.heap_size),
        )
        self._heaps[vm.slot] = view
        self.total_allocated_bytes += view.size
        return Result(value=view)

    def _return_heap(self, slot: int) -> None:
        view = self._heaps[slot]
        if view is not None:
            view.active = False
            self._heaps[slot] = None
            self.total_allocated_bytes -= self.layouts[slot].heap_size

    def release_task_heap(self) -> Result[bool]:
        vm = self.current_vm
        if vm is None or not self._bound(vm) or self._heaps[vm.slot] is None:
            return Result(error=self._invalid_vm())
        self._return_heap(vm.slot)
        return Result(value=True)

    # --- Typed Slot Pool (system_memory.md: task-heap acquire-slot / release-slot) ---
    def acquire_slot(self, owner: int, cls: type[T]) -> Result[PoolRef[T]]:
        """Lease a pre-allocated typed slot from static pool."""
        slot_size = getattr(cls, "__size__", 256)
        if self._typed_bytes + slot_size > self._typed_capacity:
            return Result(
                error=MemoryErrorResult(
                    "ERR_SLOT_EXHAUSTED",
                    RecoveryStrategy(RecoveryAction.DEGRADE, "Slot allocation pool exhausted"),
                )
            )

        instance = cls()
        occupied = {ref.slot_idx for ref in self.typed_slots.get(cls, [])}
        slot_idx = next(i for i in range(len(occupied) + 1) if i not in occupied)
        ref = PoolRef(owner=owner, slot_idx=slot_idx, instance=instance)
        self.typed_slots.setdefault(cls, []).append(ref)
        self._typed_bytes += slot_size
        self.total_allocated_bytes += slot_size
        return Result(value=ref)

    def release_slot(self, caller_task_id: int, ref: PoolRef[T]) -> None:
        """Release typed slot. Only owner can release."""
        if ref.owner != caller_task_id:
            return
        cls = type(ref.instance)
        if cls in self.typed_slots and ref in self.typed_slots[cls]:
            self.typed_slots[cls].remove(ref)
            slot_size = getattr(cls, "__size__", 256)
            self._typed_bytes -= slot_size
            self.total_allocated_bytes -= slot_size

    # --- Shared Block IPC Allocation & Transfer (system_memory.md: 動的モデル / 制約達成の方策) ---
    @property
    def shm_allocated_bytes(self) -> int:
        """Lean L + R. Outstanding IPC transfers retain the same allocation."""
        return sum(slot.size for slot in self.shm_slots.values())

    def _free_intervals(self) -> Iterator[tuple[int, int]]:
        """Lean F. Gaps between reserved intervals coalesce on removal."""
        cursor = FB_CONF_SHM_SIM_BASE
        for slot in sorted(self.shm_slots.values(), key=lambda s: s.base_address):
            assert cursor <= slot.base_address
            if cursor < slot.base_address:
                yield cursor, slot.base_address - cursor
            cursor = slot.base_address + slot.size
        end = FB_CONF_SHM_SIM_BASE + self.shm_capacity
        assert cursor <= end
        if cursor < end:
            yield cursor, end - cursor

    def allocate_shared(self, caller_task_id: int, size: int) -> Result[SharedBlock]:
        """First fit within the physical pool, with a separate free FC=14 slot."""
        assert caller_task_id not in (FB_TASK_ID_KERNEL, FB_TASK_ID_FLIGHT)
        if not 0 < size <= self.shm_capacity:
            return Result(
                error=MemoryErrorResult(
                    "ERR_INVALID_SIZE",
                    RecoveryStrategy(RecoveryAction.RETRY, "Requested SHM size out of bounds"),
                )
            )

        base = next((addr for addr, length in self._free_intervals() if length >= size), None)
        count = (size + FB_PAGE_SIZE - 1) // FB_PAGE_SIZE
        occupied = {i for slot in self.shm_slots.values() for i in slot.pages}
        page = next(
            (
                i
                for i in range(FB_CONF_MAX_SHM_PAGES - count + 1)
                if occupied.isdisjoint(range(i, i + count))
            ),
            None,
        )
        if (
            base is None
            or len(self.shm_slots) >= self.vmmio_registry.controller.capacity.blocks
            or self.total_allocated_bytes + size > self.pool_size
        ):
            return Result(
                error=MemoryErrorResult(
                    "ERR_SHM_EXHAUSTED",
                    RecoveryStrategy(
                        RecoveryAction.DEGRADE, "No fitting SHM interval or block slot"
                    ),
                )
            )

        assert page is not None, "configured SHM virtual capacity violated"
        # Only new allocations pass here. IPC grant reuses the existing bytes.
        start = base - FB_CONF_SHM_SIM_BASE
        for i in range(start, start + size):
            self._shm_bytes[i] = 0
        slot = ShmSlot(page, base, size, caller_task_id)
        self.vmmio_registry.map_block(slot)
        self.shm_slots[slot.shm_id] = slot
        self.total_allocated_bytes += size
        return Result(value=SharedBlock(self, slot))

    def _revoke_from_ipc(self, block: SharedBlock, sender: int) -> int:
        """Only committed IPC retains the allocation for a subsequent grant."""
        assert block._manager is self
        block.get_address(sender)
        block._is_active = False
        block._is_in_flight = True
        block._slot.owner = FB_TASK_ID_FLIGHT
        self.vmmio_registry.unmap_block(block._slot)
        return block.shm_id

    def _grant_from_ipc(self, transfer: SharedBlock, receiver: int) -> None:
        """The trusted IPC fixture supplies the actual transfer and the scheduled peer."""
        assert transfer._manager is self and transfer._is_in_flight
        assert receiver not in (FB_TASK_ID_KERNEL, FB_TASK_ID_FLIGHT)
        slot = self.shm_slots[transfer.shm_id]
        assert slot is transfer._slot and slot.owner == FB_TASK_ID_FLIGHT
        transfer._is_in_flight = False
        slot.owner = receiver
        slot.claimable = True
        self.vmmio_registry.map_block(slot)

    def claim(self, receiver_task_id: int, shm_id: int) -> Result[SharedBlock]:
        """Claim a shared memory block after Grant phase is completed."""
        slot = self.shm_slots.get(shm_id)
        if slot is None or slot.owner is None:
            return Result(
                error=MemoryErrorResult(
                    "ERR_INVALID_SHM_ID",
                    RecoveryStrategy(RecoveryAction.RETRY, "Invalid or deallocated SHM ID"),
                )
            )

        # receiver_task_id models the authenticated current task, not guest input.
        if slot.owner != receiver_task_id or not slot.claimable:
            return Result(
                error=MemoryErrorResult(
                    "ERR_INVALID_OWNER",
                    RecoveryStrategy(RecoveryAction.RETRY, "No pending grant for this task"),
                )
            )
        slot.claimable = False
        return Result(value=SharedBlock(self, slot))

    def _return_shared(self, slot: ShmSlot) -> None:
        self.vmmio_registry.unmap_block(slot)
        slot.owner = None
        slot.claimable = False
        if not slot.pins:
            self._reclaim(slot)

    def _reclaim(self, slot: ShmSlot) -> None:
        assert slot.owner is None and not slot.pins
        assert self.shm_slots[slot.shm_id] is slot
        del self.shm_slots[slot.shm_id]
        self.total_allocated_bytes -= slot.size

    def deallocate(self, caller_task_id: int, addr: int) -> None:
        """Deallocate local static partition or slot. Owner enforced."""
        vm = self.current_vm
        if vm is not None and self._bound(vm) and vm.task_id == caller_task_id:
            view = self._heaps[vm.slot]
            if view is not None and view.base_address == addr:
                self.release_task_heap()


# -----------------------------------------------------------------------------
# HAL fixed-buffer boundary (hal_dispatch.md: 公開 API contract)
# -----------------------------------------------------------------------------


class HALFixedBufferManager:
    """Models HAL-owned fixed slots separately from the SHM allocator."""

    def __init__(self, slot_count: int = 4, slot_size: int = 256):
        assert slot_count > 0
        assert slot_size > 0
        self.slot_count = slot_count
        self.slot_size = slot_size

    def get_buffer(self, slot_index: int) -> tuple[int, int]:
        """Selects a fixed HAL slot; it never allocates or transfers ownership."""
        assert 0 <= slot_index < self.slot_count
        return (slot_index, self.slot_size)


# =============================================================================
# Test Suite: system_memory_test_spec.md (TEST-MEM-01..TEST-MEM-13, contract-level) and
# runtime_memory_test_spec.md: software-contract and virtual mapping cases.
# TEST-MEM-14, TEST-MEM-15, TEST-MEM-16 (page-granular isolation, vMMIO FC=14 PTE/TLB sync, owner-mismatch
# trap) are physical integration cases. Their expected results belong to
# runtime_memory_test_spec.md and are outside this lightweight contract model.
# =============================================================================


def test_mem_01_acquire_task_heap_fixed_size() -> None:
    """TEST-MEM-01: acquire-task-heap provides task-specific fixed partition (no arbitrary size)."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    assert not inspect.signature(mm.acquire_task_heap).parameters
    assert mm.acquire_task_heap().is_err
    mm.current_vm = mm.bind_vm(0, 1, 1)
    res = mm.acquire_task_heap()
    assert res.is_ok
    pv = res.unwrap()
    assert pv.size == FB_CONF_TASK_HEAP_SIZES[0], (
        f"Must return fixed size partition {FB_CONF_TASK_HEAP_SIZES[0]} for slot 0"
    )
    assert pv.owner == 1
    # Verify no arbitrary allocate(size, category) API exists
    assert not hasattr(mm, "allocate"), "Generic heap allocate(size, category) must not exist"


def test_mem_01b_acquire_slot_typed() -> None:
    """TEST-MEM-01b: acquire-slot<T> leases a typed handle."""

    class TCB:
        __size__ = 128

        def __init__(self):
            self.state = "READY"

    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    res = mm.acquire_slot(owner=2, cls=TCB)
    assert res.is_ok
    ref = res.unwrap()
    assert isinstance(ref, PoolRef)
    assert isinstance(ref.instance, TCB)
    assert ref.owner == 2


def test_mem_02_recovery_strategy_on_exhaustion() -> None:
    """TEST-MEM-02: Failure returns MemoryErrorResult with actionable recovery strategy."""

    class Frame:
        __size__ = 64

    mm = MemoryManager(task_heap_sizes=(128, 128), shm_capacity=64)
    mm.init_manager(0x10000, 384)
    held = mm.acquire_slot(1, Frame).unwrap()
    blocked = mm.acquire_slot(2, Frame)
    assert blocked.error is not None and blocked.error.error_code == "ERR_SLOT_EXHAUSTED"
    assert blocked.error.recovery.action == RecoveryAction.DEGRADE
    assert mm.total_allocated_bytes == 64
    mm.current_vm = mm.bind_vm(1, 2, 2)
    assert mm.acquire_task_heap().is_ok
    mm.release_slot(1, held)
    assert mm.acquire_slot(2, Frame).is_ok


def test_mem_03_total_allocation_bound() -> None:
    mm = MemoryManager(task_heap_sizes=(1536, 512), shm_capacity=0)
    try:
        mm.init_manager(0x10000, 2047)
    except ValueError:
        pass
    else:
        raise AssertionError("Undersized pool admitted")
    mm.init_manager(0x10000, 2048)
    for i in (1, 0):
        mm.current_vm = mm.bind_vm(i, i + 1, i + 1)
        assert mm.acquire_task_heap().is_ok
        assert mm.total_allocated_bytes <= mm.pool_size
    assert mm.total_allocated_bytes == 2048
    assert mm.allocate_shared(1, 1).is_err


def test_mem_04_owner_task_id_auto_set() -> None:
    """TEST-MEM-04: Caller task-id is automatically recorded on all allocations."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    mm.current_vm = mm.bind_vm(0, 5, 11)
    p_res = mm.acquire_task_heap()
    assert p_res.unwrap().owner == 5
    s_res = mm.allocate_shared(caller_task_id=5, size=1024)
    assert s_res.unwrap().owner == 5


def test_mem_05_release_and_deallocate_owner_only() -> None:
    """TEST-MEM-05: release-task-heap / deallocate is permitted ONLY by owner task."""
    mm = MemoryManager(task_heap_sizes=(128, 256))
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    owner = mm.bind_vm(0, 3, 1)
    mm.current_vm = owner
    view = mm.acquire_task_heap().unwrap()
    mm.current_vm = mm.bind_vm(1, 4, 2)
    mm.deallocate(3, view.base_address)
    result = mm.release_task_heap()
    assert result.error is not None and result.error.error_code == "ERR_INVALID_OWNER"
    assert view.is_valid_for(3)
    mm.current_vm = owner
    assert mm.release_task_heap().is_ok and not view.is_valid_for(3)


def test_cfg_09_fixed_vm_layout() -> None:
    try:
        vm_layouts((0xFFFF_FFFF,), 16)
    except ValueError:
        pass
    else:
        raise AssertionError("Padding overflow accepted")
    padded = vm_layouts((17, 33), 8)
    assert (padded[1].heap_offset, padded[1].heap_end_with_padding) == (24, 64)
    aligned = vm_layouts((17, 33), 16)
    assert aligned[1].heap_end_with_padding == 80
    assert aligned[1].heap_offset == 32 and aligned[0].heap_size == 17
    assert aligned[1].arena_offset == FB_CONF_RUNTIME_BUMP_ARENA_BYTES
    for order in ((0, 1), (1, 0)):
        mm = MemoryManager(task_heap_sizes=(1536, 512), shm_capacity=0)
        mm.init_manager(0x10000, 2048)
        first = mm.bind_vm(0, 5, 50)
        try:
            mm.bind_vm(0, 3, 30)
        except ValueError:
            pass
        else:
            raise AssertionError("An occupied slot was silently substituted")
        vm = [first, mm.bind_vm(1, 2, 20)]
        views = {}
        for slot in order:
            mm.current_vm = vm[slot]
            views[slot] = mm.acquire_task_heap().unwrap()
            assert mm.acquire_task_heap().is_err
        peer = views[1]
        assert (peer.base_address, peer.size) == (0x10600, 512)
        peer.data[:] = b"B" * 512
        mm.current_vm = vm[1]
        arena = mm.acquire_runtime_arena(20).unwrap()
        arena.allocate(12)
        assert mm.acquire_runtime_arena(50).is_err
        for _ in range(4):
            old = vm[0]
            views[0].data[0] = 42
            mm.end_vm(old)
            assert not views[0].is_valid_for(5) and mm.total_allocated_bytes == 512
            vm[0] = mm.bind_vm(0, 5, 50)
            mm.current_vm = old
            assert mm.acquire_task_heap().is_err
            mm.current_vm = vm[0]
            views[0] = mm.acquire_task_heap().unwrap()
            mm.end_vm(old)
            assert views[0].base_address == 0x10000 and views[0].data == bytes(1536)
            assert mm.acquire_runtime_arena(50).unwrap() is not arena
            mm.current_vm = vm[1]
            assert mm.acquire_runtime_arena(20).unwrap() is arena and arena.offset == 12
            assert mm._heaps[1] is peer and peer.is_valid_for(2) and peer.data == b"B" * 512
            assert mm.total_allocated_bytes == 2048


def test_mem_06_guest_ram_64kb_alignment() -> None:
    """TEST-MEM-06: pool_base and Guest WASM RAM is strictly 64KB aligned."""
    mm = MemoryManager()
    aligned_base = 0x00010000
    assert aligned_base % FB_WASM_PAGE_SIZE == 0
    res = mm.init_manager(pool_base=aligned_base, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    assert res.is_ok
    # Unaligned base must assert / reject
    unaligned_base = 0x00011000
    alignment_rejected = False
    try:
        mm.init_manager(pool_base=unaligned_base, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    except AssertionError as e:
        alignment_rejected = True
        assert "64KB aligned" in str(e)
    assert alignment_rejected, "Unaligned pool_base must fail"


def test_mem_07_allocate_shared_registers_vmmio_pte() -> None:
    """TEST-MEM-07: allocate-shared maps corresponding vMMIO FC=14 PTE."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    res = mm.allocate_shared(caller_task_id=1, size=512)
    assert res.is_ok
    sb = res.unwrap()
    assert mm.vmmio_registry.is_mapped(sb.page_idx), "vMMIO PTE must be mapped upon allocation"


def test_mem_08_claim_requires_valid_shm_id() -> None:
    """TEST-MEM-08: claim fails if shm_id is invalid or deallocated."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    # Attempt claim with non-existent SHM ID
    c_res = mm.claim(receiver_task_id=2, shm_id=0x9999)
    assert c_res.is_err
    assert c_res.error is not None
    assert c_res.error.error_code == "ERR_INVALID_SHM_ID"


def test_mem_09_hal_fixed_buffer_is_separate_from_shared_memory() -> None:
    """TEST-MEM-09: HAL fixed slots do not allocate or own SHM blocks."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    hal = HALFixedBufferManager()
    slot, size = hal.get_buffer(0)
    assert slot == 0
    assert size == 256
    assert mm.total_allocated_bytes == 0
    assert not mm.vmmio_registry.is_mapped(0)


def test_mem_10_shared_block_ownership_transfer() -> None:
    """TEST-MEM-10: IPC replaces the owner before claim delivers the view."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    # 1. Task A allocates: mapped in vMMIO
    sb_a = mm.allocate_shared(caller_task_id=1, size=1024).unwrap()
    assert sb_a.get_owner() == 1
    assert mm.vmmio_registry.is_mapped(sb_a.page_idx)
    # 2. IPC revokes task A: unmapped and TLB flushed
    shm_id = mm._revoke_from_ipc(sb_a, 1)
    assert not sb_a._is_active
    assert not mm.vmmio_registry.is_mapped(sb_a.page_idx)
    assert mm.claim(2, shm_id).is_err
    # 3. IPC grants the allocation to B, even if A drops the old wrapper.
    mm._grant_from_ipc(sb_a, 2)
    sb_a.drop()
    sb_b = mm.claim(receiver_task_id=2, shm_id=shm_id).unwrap()
    assert mm.claim(2, shm_id).is_err
    assert sb_b.base_address == sb_a.base_address
    assert sb_b.get_owner() == 2
    assert sb_b._is_active
    assert mm.vmmio_registry.is_mapped(sb_b.page_idx)


def test_mem_gotcha_02_shared_block_release_owner_only() -> None:
    """{NonOwnerAccessBlock}: non-owner task cannot release() or access another task's SharedBlock."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    sb = mm.allocate_shared(caller_task_id=1, size=1024).unwrap()
    # Rogue task 2 attempts to release task 1's block
    release_rejected = False
    try:
        sb.release(caller_task_id=2)
    except AssertionError as e:
        release_rejected = True
        assert "{NonOwnerAccessBlock}" in str(e)
    assert release_rejected, "Non-owner must not be able to release() another task's SharedBlock"
    # Rogue task 2 attempts to read task 1's block
    address_rejected = False
    try:
        sb.get_address(caller_task_id=2)
    except AssertionError as e:
        address_rejected = True
        assert "{NonOwnerAccessBlock}" in str(e)
    assert address_rejected, (
        "Non-owner must not be able to get_address() another task's SharedBlock"
    )
    # The block is still active and owned by task 1
    assert sb._is_active
    assert sb.get_owner() == 1
    # The rightful owner can still release it
    sb.release(caller_task_id=1)
    assert not sb._is_active
    assert not sb._is_in_flight
    assert sb.shm_id not in mm.shm_slots
    assert mm.claim(2, sb.shm_id).is_err
    with mm.allocate_shared(1, 1024).unwrap() as replacement:
        assert replacement.shm_id == sb.shm_id
        try:
            mm._grant_from_ipc(sb, 2)
        except AssertionError:
            pass
        else:
            raise AssertionError("A returned block authorized a new grant")
        assert replacement.get_address(1) == sb.base_address


def test_mem_10b_shared_block_vmmio_pte_flight_and_claim() -> None:
    """TEST-MEM-10b: Revoke unmaps the PTE and Grant remaps it before claim."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    sb = mm.allocate_shared(caller_task_id=1, size=1024).unwrap()
    page_idx = sb.page_idx
    assert mm.vmmio_registry.is_mapped(page_idx)
    mm._revoke_from_ipc(sb, 1)
    # During flight, page is unmapped (blocking stale access)
    assert not mm.vmmio_registry.is_mapped(page_idx)
    mm._grant_from_ipc(sb, 2)
    pte = mm.vmmio_registry.ptes[0xE0000 + page_idx]
    claimed_sb = mm.claim(receiver_task_id=2, shm_id=sb.shm_id).unwrap()
    assert mm.vmmio_registry.ptes[0xE0000 + page_idx] is pte
    assert claimed_sb.get_owner() == 2


def test_mem_34_reissue_without_generation() -> None:
    """TEST-MEM-34: identical task and selector, distinct live and retired views."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    old = mm.allocate_shared(caller_task_id=1, size=64).unwrap()
    saved = mm._revoke_from_ipc(old, 1)
    assert mm.claim(1, saved).is_err
    mm._grant_from_ipc(old, 2)
    assert mm.claim(1, saved).is_err
    peer = mm.claim(2, saved).unwrap()
    reply = mm._revoke_from_ipc(peer, 2)
    assert reply == saved
    mm._grant_from_ipc(peer, 1)
    current = mm.claim(1, saved).unwrap()
    assert mm.claim(1, saved).is_err
    for stale in (old.get_address, old.get_size, old.release):
        try:
            stale(1)
        except AssertionError:
            continue
        raise AssertionError("A retired view survived reissue")
    old.drop()
    assert current.get_size(1) == 64
    assert mm.vmmio_registry.is_mapped(current.page_idx)
    current.drop()
    assert saved not in mm.shm_slots


def _check_shm_budget(mm: MemoryManager, free: int, live: int, retiring: int) -> None:
    """Compare the observed SHM-only layout against the expected Lean F, L, R."""
    slots = list(mm.shm_slots.values())
    assert sum(n for _, n in mm._free_intervals()) == free
    assert sum(s.size for s in slots if s.owner is not None) == live
    assert sum(s.size for s in slots if s.owner is None) == retiring
    assert free + live + retiring == mm.shm_capacity
    assert mm.total_allocated_bytes == mm.shm_allocated_bytes == live + retiring
    assert all(s.pins for s in slots if s.owner is None)


def _expect_exhausted(mm: MemoryManager, size: int) -> None:
    """An unsuccessful search must consume neither a gap nor a virtual page."""
    before = list(mm._free_intervals())
    slots = mm.shm_slots.copy()
    mappings = mm.vmmio_registry.ptes.copy()
    used = mm.total_allocated_bytes
    result = mm.allocate_shared(3, size)
    assert result.error is not None and result.error.error_code == "ERR_SHM_EXHAUSTED"
    assert list(mm._free_intervals()) == before and mm.shm_slots == slots
    assert mm.vmmio_registry.ptes == mappings and mm.total_allocated_bytes == used


def test_mem_35_fresh_loan() -> None:
    for fault in (False, True):
        for next_task in (1, 2):
            for old in (0x11, 0x55):
                mm = MemoryManager(shm_capacity=192, task_heap_sizes=(17,))
                mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
                first = mm.bind_vm(0, 1, 1)
                mm.current_vm = first
                heap = mm.acquire_task_heap().unwrap()
                heap.data[:] = bytes([old]) * 17
                a = mm.allocate_shared(1, 64).unwrap()
                peer = mm.allocate_shared(3, 128).unwrap()
                peer.write_bytes(3, 0, b"B" * 128)
                a.write_bytes(1, 0, bytes([old]) * 64)
                if not fault:
                    assert mm.release_task_heap().is_ok
                    a.release(1)
                mm.end_vm(first)
                mm.current_vm = mm.bind_vm(0, next_task, 2)
                fresh = mm.acquire_task_heap().unwrap()
                assert fresh.base_address == heap.base_address and fresh.data == bytes(17)
                fresh.data[1] = 42
                assert fresh.data == bytes([0, 42]) + bytes(15)
                c = mm.allocate_shared(next_task, 64).unwrap()
                assert c.base_address == a.base_address and c.read_bytes(next_task) == bytes(64)
                c.write_bytes(next_task, 1, b"*")
                assert c.read_bytes(next_task) == bytes([0, 42]) + bytes(62)
                c.write_bytes(next_task, 0, bytes([old]) * 64)
                c.release(next_task)
                left = mm.allocate_shared(next_task, 17).unwrap()
                right = mm.allocate_shared(next_task, 47).unwrap()
                for part in (left, right):
                    assert part.read_bytes(next_task) == bytes(part.size)
                    part.write_bytes(next_task, 0, bytes([old]) * part.size)
                    part.release(next_task)
                merged = mm.allocate_shared(next_task, 64).unwrap()
                assert merged.base_address == a.base_address
                assert merged.read_bytes(next_task) == bytes(64)
                assert peer.read_bytes(3) == b"B" * 128


def test_mem_35_handoff_preserves_bytes() -> None:
    mm = MemoryManager()
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    block = mm.allocate_shared(1, 17).unwrap()
    block.write_bytes(1, 0, b"A" * 17)
    for sender, receiver in ((1, 2), (2, 1)):
        handle = mm._revoke_from_ipc(block, sender)
        mm._grant_from_ipc(block, receiver)
        block = mm.claim(receiver, handle).unwrap()
        assert block.read_bytes(receiver) == b"A" * 17


def test_mem_36_delayed_reuse() -> None:
    """TEST-MEM-36: reproduce LoanPool.pending and preserve B across reuse of A."""
    mm = MemoryManager(shm_capacity=192)
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    a = mm.allocate_shared(1, 64).unwrap()
    b = mm.allocate_shared(2, 128).unwrap()
    b_pte = mm.vmmio_registry.ptes[0xE0000 + b.page_idx]
    backing = mm.vmmio_registry.controller.memory[b_pte >> 20]
    assert backing.base == FB_CONF_SHM_SIM_BASE + 64 and backing.size == 128
    first, second = a.pin(1), a.pin(1)
    _check_shm_budget(mm, 0, 192, 0)
    a.release(1)
    assert not mm.vmmio_registry.is_mapped(a.page_idx)
    assert mm.claim(1, a.shm_id).is_err
    try:
        a.pin(1)
    except AssertionError:
        pass
    else:
        raise AssertionError("A retired allocation accepted another pin")
    _check_shm_budget(mm, 0, 128, 64)
    _expect_exhausted(mm, 64)
    second.finish()
    second.finish()  # A duplicate completion cannot consume the first pin.
    _check_shm_budget(mm, 0, 128, 64)
    _expect_exhausted(mm, 64)
    first.finish()
    _check_shm_budget(mm, 64, 128, 0)
    c = mm.allocate_shared(3, 64).unwrap()
    assert c.base_address == FB_CONF_SHM_SIM_BASE and c.shm_id == a.shm_id
    assert mm.vmmio_registry.ptes[0xE0000 + b.page_idx] is b_pte
    assert b.get_address(2) == backing.base
    _check_shm_budget(mm, 0, 192, 0)
    first.finish()
    b.drop()
    assert mm.vmmio_registry.is_mapped(c.page_idx)
    assert c.get_address(3) == FB_CONF_SHM_SIM_BASE
    c.drop()
    _check_shm_budget(mm, 192, 0, 0)


def test_mem_37_fragmentation_and_merge() -> None:
    """TEST-MEM-37: disjoint gaps do not satisfy a contiguous request."""
    mm = MemoryManager(shm_capacity=192)
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    a, b, c = (mm.allocate_shared(i, 64).unwrap() for i in (1, 2, 3))
    a.drop()
    c.drop()
    _check_shm_budget(mm, 128, 64, 0)
    _expect_exhausted(mm, 96)
    d = mm.allocate_shared(4, 32).unwrap()
    assert d.base_address == a.base_address
    b.drop()
    with mm.allocate_shared(5, 160).unwrap() as merged:
        assert merged.base_address == d.base_address + 32
        _check_shm_budget(mm, 0, 192, 0)
    d.drop()
    _check_shm_budget(mm, 192, 0, 0)


def test_mem_42_exact_physical_extent() -> None:
    """TEST-MEM-42: adjacent allocations consume exactly the requested bytes."""
    for first, second in ((1, 8), (20, 44), (64, 960)):
        capacity = first + second
        mm = MemoryManager(shm_capacity=capacity)
        mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
        a = mm.allocate_shared(1, first).unwrap()
        b = mm.allocate_shared(2, second).unwrap()
        assert b.base_address == a.base_address + first
        _check_shm_budget(mm, 0, capacity, 0)
        b.write_bytes(2, 0, b"B" * second)
        _expect_exhausted(mm, 1)
        a.release(1)
        assert b.read_bytes(2) == b"B" * second
        b.release(2)
        with mm.allocate_shared(3, capacity).unwrap() as whole:
            assert whole.base_address == a.base_address
            assert whole.read_bytes(3) == bytes(capacity)
        _check_shm_budget(mm, capacity, 0, 0)


def test_mem_38_slot_pinned_across_transfer() -> None:
    """TEST-MEM-38: R reserves its page even when physical space remains."""
    mm = MemoryManager(max_shm_blocks=FB_CONF_MAX_SHM_PAGES)
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    a = mm.allocate_shared(1, 1).unwrap()
    pin = a.pin(1)
    handle = mm._revoke_from_ipc(a, 1)
    mm._grant_from_ipc(a, 2)
    b = mm.claim(2, handle).unwrap()
    b.drop()
    others = [mm.allocate_shared(3, 1).unwrap() for _ in range(FB_CONF_MAX_SHM_PAGES - 1)]
    assert all(block.page_idx != a.page_idx for block in others)
    _check_shm_budget(mm, FB_CONF_SHM_SIZE - FB_CONF_MAX_SHM_PAGES, len(others), 1)
    _expect_exhausted(mm, 1)
    pin.finish()
    with mm.allocate_shared(3, 1).unwrap() as replacement:
        assert replacement.shm_id == handle
    for block in others:
        block.drop()
    _check_shm_budget(mm, FB_CONF_SHM_SIZE, 0, 0)


def test_mem_11_shared_block_raii_auto_deallocate() -> None:
    """TEST-MEM-11: SharedBlock RAII automatically deallocates buffer on drop."""
    mm = MemoryManager()
    mm.init_manager(pool_base=0x00010000, pool_size=FB_CONF_MEMORY_POOL_SIZE)
    initial_alloc = mm.total_allocated_bytes
    # Use context manager to trigger deterministic drop
    with mm.allocate_shared(caller_task_id=2, size=1024).unwrap() as sb:
        assert mm.total_allocated_bytes == initial_alloc + 1024
        assert sb.shm_id in mm.shm_slots

    # After exit (dropped), buffer is automatically deallocated
    assert mm.total_allocated_bytes == initial_alloc
    assert sb.shm_id not in mm.shm_slots


def test_mem_12_shm_id_kv_pair_encoding() -> None:
    """TEST-MEM-12: shm-id kv_pair encoding conforms to ipc_router.md's {TypeSafeMessaging} type-scope vocabulary
    table (上位3ビット=種別/下位5ビット=型). Two independent checks:
    (1) the pack/unpack bit-layout formula itself, exercised on arbitrary non-canonical
        values so it cannot pass by re-declaring the same numbers twice;
    (2) the specific RESOURCE(0b010)/uint32_t(0b00001) byte value ipc_router.md's table
        assigns to shared_block shm-id entries, which producers must independently reproduce as 0x41."""

    def pack_type_byte(scope: int, dtype: int) -> int:
        return ((scope & 0x7) << 5) | (dtype & 0x1F)

    def unpack_type_byte(type_byte: int) -> tuple[int, int]:
        return (type_byte >> 5) & 0x7, type_byte & 0x1F

    # (1) Formula round-trips for arbitrary scope/type values, not just the canonical ones.
    for scope, dtype in ((0b010, 0b00011), (0b001, 0b00010), (0b111, 0b11111)):
        packed = pack_type_byte(scope, dtype)
        assert unpack_type_byte(packed) == (scope, dtype), (
            f"pack/unpack round-trip failed for scope={scope:#05b} dtype={dtype:#07b}"
        )

    # (2) ipc_router.md ({TypeSafeMessaging}): 上位3ビット=0b010(リソース/Resource), 下位5ビット=0b00001(uint32_t)
    scope_resource = 0b010  # リソース (Resource) -- 所有権付き shared_block / ハードウェア記述子
    type_u32 = 0b00001  # uint32_t / 32ビット即値
    kv_type_byte = pack_type_byte(scope_resource, type_u32)
    assert kv_type_byte == 0x41, (
        "Resource u32 kv_pair type byte for shm-id must be 0x41 per ipc_router.md ({TypeSafeMessaging})"
    )


def test_mem_13_query_and_check_ownership_are_removed() -> None:
    """TEST-MEM-13: query() and check_ownership() are removed per ADR-MEM-03."""
    mm = MemoryManager()
    assert not hasattr(mm, "query"), "query() API must be removed"
    assert not hasattr(mm, "check_ownership"), "check_ownership() API must be removed"


def test_multipage_reference_revocation() -> None:
    mm = MemoryManager(shm_capacity=8192)
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    prefix = mm.allocate_shared(1, 100).unwrap()
    block = mm.allocate_shared(2, 6000).unwrap()
    suffix = mm.allocate_shared(3, 100).unwrap()
    assert (prefix.page_idx, block.page_idx, suffix.page_idx) == (0, 1, 3)
    ctrl = mm.vmmio_registry.controller
    addr = 0xE0001000
    ident = ctrl.ptes[addr >> 12] >> 20
    assert ctrl.ptes[(addr >> 12) + 1] >> 20 == ident
    assert ctrl.access(addr + 5999, False, 2) == (
        VmmioStatus.OK_PHYSICAL,
        block.base_address + 5999,
    )
    assert ctrl.access(addr + 6000, False, 2)[0] == VmmioStatus.OK_PADDED
    mm._revoke_from_ipc(block, 2)
    for offset in (0, 4096):
        assert ctrl.access(addr + offset, False, 2)[0] == VmmioStatus.UNREGISTERED_PAGE
    mm._grant_from_ipc(block, 3)
    assert ctrl.access(addr + 4096, False, 2)[0] == VmmioStatus.OWNER_MISMATCH
    assert ctrl.access(addr + 4096, False, 3)[0] == VmmioStatus.OK_PHYSICAL
    claimed = mm.claim(3, block.shm_id).unwrap()
    assert claimed.get_address(3) == block.base_address
    assert claimed.get_size(3) == 6000
    for page in (0, 1):
        assert ctrl.ptes[(addr >> 12) + page] >> 20 == ident
    claimed.release(3)
    assert ident not in ctrl.memory
    for page in (0, 1):
        assert (addr >> 12) + page not in ctrl.ptes
    assert mm.vmmio_registry.is_mapped(prefix.page_idx)
    assert mm.vmmio_registry.is_mapped(suffix.page_idx)


def test_all_stage3_slots_live() -> None:
    mm = MemoryManager()
    mm.init_manager(0x10000, FB_CONF_MEMORY_POOL_SIZE)
    ctrl = mm.vmmio_registry.controller
    ctrl.bind(4095, Backing(0xF0000, 0x40000000, 4096, False), 14, 0)
    ctrl.current_task = lambda: 7
    loan = ctrl.hal.lend(3, "tx")
    assert loan is not None
    blocks = [mm.allocate_shared(7, 100).unwrap() for _ in range(4)]
    assert len(ctrl.ptes) == ctrl.capacity.ptes == 6
    _expect_exhausted(mm, 1)
    for block in blocks:
        va = 0xE0000000 + block.page_idx * 4096
        assert ctrl.access(va, False, 7) == (VmmioStatus.OK_PHYSICAL, block.base_address)
        block.release(7)
    assert ctrl.hal.release(loan)
    assert len(ctrl.ptes) == 1


# =============================================================================
# Main Runner
# =============================================================================

if __name__ == "__main__":
    test_mem_01_acquire_task_heap_fixed_size()
    test_mem_01b_acquire_slot_typed()
    test_mem_02_recovery_strategy_on_exhaustion()
    test_mem_03_total_allocation_bound()
    test_mem_04_owner_task_id_auto_set()
    test_mem_05_release_and_deallocate_owner_only()
    test_cfg_09_fixed_vm_layout()
    test_mem_06_guest_ram_64kb_alignment()
    test_mem_07_allocate_shared_registers_vmmio_pte()
    test_mem_08_claim_requires_valid_shm_id()
    test_mem_09_hal_fixed_buffer_is_separate_from_shared_memory()
    test_mem_10_shared_block_ownership_transfer()
    test_mem_gotcha_02_shared_block_release_owner_only()
    test_mem_10b_shared_block_vmmio_pte_flight_and_claim()
    test_mem_34_reissue_without_generation()
    test_mem_35_fresh_loan()
    test_mem_35_handoff_preserves_bytes()
    test_mem_36_delayed_reuse()
    test_mem_37_fragmentation_and_merge()
    test_mem_42_exact_physical_extent()
    test_mem_38_slot_pinned_across_transfer()
    test_mem_11_shared_block_raii_auto_deallocate()
    test_mem_12_shm_id_kv_pair_encoding()
    test_mem_13_query_and_check_ownership_are_removed()
    test_multipage_reference_revocation()
    test_all_stage3_slots_live()
    print("[PASS] All runtime memory software-contract concept tests passed successfully.")
