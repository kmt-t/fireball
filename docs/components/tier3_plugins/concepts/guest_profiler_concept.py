"""GuestProfiler identities, capacity and time aggregation for one runtime log stream."""

from collections.abc import Callable
from dataclasses import dataclass

from docs.components.tier2_runtime.concepts.loader_concept import (
    FB_CONF_MAX_FUNCTIONS,
    FB_CONF_MAX_MODULES,
)
from docs.components.tier2_runtime.concepts.runtime_observability_concept import (
    ESTIMATED,
    RingTime,
    stamp,
)

BACKS = ["components/tier3_plugins/guest_profiler.md"]


@dataclass(frozen=True)
class FanoutTime:
    ring_tick: int
    profile_tick: int
    estimated: bool


def fanout_time(
    clock: Callable[[], int],
    supplied: int | None = None,
    *,
    estimated: bool = False,
    clock_estimated: bool = False,
) -> FanoutTime:
    """Both sinks consume one timestamp, retaining the source of a supplied tick."""
    tick, flags = stamp(clock, supplied, ESTIMATED if estimated else 0, clock_estimated)
    ring_tick, ring_flags = RingTime(1_000_000_000).encode(tick, flags)
    return FanoutTime(ring_tick, tick % (1 << 32), bool(ring_flags & ESTIMATED))


def test_fanout_time() -> None:
    reads = 0

    def clock() -> int:
        nonlocal reads
        reads += 1
        return (1 << 32) - 2 + reads

    assert fanout_time(clock) == FanoutTime(0xFFFF_FFFF, 0xFFFF_FFFF, False)
    assert fanout_time(clock, clock_estimated=True) == FanoutTime(1 << 32, 0, True)
    assert reads == 2
    assert fanout_time(clock, 0, clock_estimated=True) == FanoutTime(0, 0, False)
    assert fanout_time(clock, 7, estimated=True) == FanoutTime(7, 7, True)
    assert reads == 2


@dataclass(frozen=True)
class ProfileLayout:
    """Constructed only when profiling is enabled."""

    max_modules: int = FB_CONF_MAX_MODULES
    max_functions: int = FB_CONF_MAX_FUNCTIONS

    def __post_init__(self) -> None:
        if (
            min(self.max_modules, self.max_functions) <= 0
            or self.max_modules * self.max_functions > 65536
        ):
            raise ValueError("Profile function space must fit u16")

    def function_id(self, module_id: int, index: int) -> int:
        if not (0 <= module_id < self.max_modules and 0 <= index < self.max_functions):
            raise ValueError("Invalid function identity")
        return module_id * self.max_functions + index

    def decode(self, function_id: int) -> tuple[int, int]:
        if not 0 <= function_id < self.max_modules * self.max_functions:
            raise ValueError("Function ID outside configuration")
        return divmod(function_id, self.max_functions)

    def edge(self, parent: int, child: int) -> int:
        self.decode(parent)
        self.decode(child)
        return (parent << 16) | child


def test_profile_function_space() -> None:
    for layout in (ProfileLayout(), ProfileLayout(3, 7), ProfileLayout(256, 256)):
        for module in range(layout.max_modules):
            for index in range(layout.max_functions):
                key = layout.function_id(module, index)
                assert layout.decode(key) == (module, index)
        a = layout.function_id(1, 1)
        b = layout.function_id(0, 1)
        assert layout.edge(a, b) != layout.edge(b, b)
        assert divmod(layout.edge(a, b), 65536) == (a, b)
    full = ProfileLayout(256, 256)
    last = full.function_id(255, 255)
    assert last == 65535 and full.edge(last, last) == 0xFFFFFFFF
    for invalid in (
        lambda: ProfileLayout(257, 256),
        lambda: full.function_id(0, 256),
        lambda: full.function_id(256, 0),
        lambda: full.decode(65536),
    ):
        try:
            invalid()
        except ValueError:
            continue
        raise AssertionError("Invalid identity accepted")


@dataclass(frozen=True)
class CallRecord:
    """A decoded enter or exit with the low 32 bits of the device clock."""

    entering: bool
    function_id: int
    call_id: int
    tick32: int = 0


@dataclass
class FunctionSummary:
    calls: int = 0
    inclusive_ticks: int = 0
    self_ticks: int = 0


@dataclass
class ActiveFrame:
    entry: CallRecord
    child_ticks: int = 0


@dataclass
class ProfileReport:
    functions: dict[int, FunctionSummary]
    edges: dict[int, int]
    unmatched_exits: int = 0


def aggregate_profile(records: list[CallRecord]) -> ProfileReport:
    """Only matched exits commit timing, call count and incoming edge."""
    report = ProfileReport({}, {})
    functions, edges = report.functions, report.edges
    stack: list[ActiveFrame] = []
    function_capacity = min(len(records), 65536)
    edge_capacity = len(records)
    for rec in records:
        fn = rec.function_id
        if not 0 <= fn < 65536:
            raise ValueError("Profile function ID outside u16")
        if rec.entering:
            stack.append(ActiveFrame(rec))
            continue
        top = stack.pop() if stack else None
        inclusive = (rec.tick32 - top.entry.tick32) % (1 << 32) if top else 0
        if (
            top is None
            or top.entry.function_id != fn
            or top.entry.call_id != rec.call_id
            or top.child_ticks > inclusive
        ):
            report.unmatched_exits += 1
            stack.clear()
            continue
        assert fn in functions or len(functions) < function_capacity
        summary = functions.setdefault(fn, FunctionSummary())
        summary.calls += 1
        summary.inclusive_ticks += inclusive
        summary.self_ticks += inclusive - top.child_ticks
        if stack:
            edge = (stack[-1].entry.function_id << 16) | fn
            assert edge in edges or len(edges) < edge_capacity
            edges[edge] = edges.get(edge, 0) + 1
            stack[-1].child_ticks += inclusive
    return report


def test_host_table_capacity() -> None:
    assert aggregate_profile([]) == ProfileReport({}, {})
    records: list[CallRecord] = []
    for fn in range(65):
        records.extend((CallRecord(True, fn, fn), CallRecord(False, fn, fn)))
    assert aggregate_profile(records) == ProfileReport(
        {fn: FunctionSummary(1) for fn in range(65)}, {}
    )

    records.clear()
    for i in range(129):
        parent, child = divmod(i, 12)
        records.extend(
            (
                CallRecord(True, parent, 2 * i),
                CallRecord(True, child, 2 * i + 1),
                CallRecord(False, child, 2 * i + 1),
                CallRecord(False, parent, 2 * i),
            )
        )
    report = aggregate_profile(records)
    functions, edges = report.functions, report.edges
    assert len(functions) == 12 and sum(f.calls for f in functions.values()) == 258
    assert edges == {(i // 12) * 65536 + i % 12: 1 for i in range(129)}

    records.clear()
    for i in range(65537):
        fn = i % 65536
        records.extend((CallRecord(True, fn, i), CallRecord(False, fn, i)))
    report = aggregate_profile(records)
    functions, edges = report.functions, report.edges
    assert len(functions) == 65536 and functions[0].calls == 2 and not edges


def test_ticks_across_turns() -> None:
    records = [
        CallRecord(True, 1, 0, 0),
        CallRecord(False, 1, 0, 1 << 31),
        CallRecord(True, 1, 1, (1 << 31) + 1),
        CallRecord(False, 1, 1, 1),
    ]
    functions = aggregate_profile(records).functions
    assert functions[1] == FunctionSummary(2, 1 << 32, 1 << 32)

    records.clear()
    for i in range(5):
        start = 0xFFFFFFF0 + i * 0xC0000000
        records.extend(
            (
                CallRecord(True, 1, 2 * i, start & 0xFFFFFFFF),
                CallRecord(True, 2, 2 * i + 1, (start + 1) & 0xFFFFFFFF),
                CallRecord(False, 2, 2 * i + 1, (start + 0x40000001) & 0xFFFFFFFF),
                CallRecord(False, 1, 2 * i, (start + 0xC0000000) & 0xFFFFFFFF),
            )
        )
    functions = aggregate_profile(records).functions
    assert functions[1] == FunctionSummary(5, 5 * 0xC0000000, 5 * 0x80000000)
    assert functions[2] == FunctionSummary(5, 5 * 0x40000000, 5 * 0x40000000)


def test_missing_exit_resets_chain() -> None:
    records = [
        CallRecord(True, 1, 10, 0),
        CallRecord(True, 2, 20, 1),
        CallRecord(False, 1, 10, 3),
        CallRecord(True, 3, 30, 4),
        CallRecord(True, 4, 40, 5),
        CallRecord(False, 4, 40, 6),
        CallRecord(False, 3, 30, 7),
    ]
    assert aggregate_profile(records[:2]) == ProfileReport({}, {})
    assert aggregate_profile(records) == ProfileReport(
        {3: FunctionSummary(1, 3, 2), 4: FunctionSummary(1, 1, 1)}, {(3 << 16) | 4: 1}, 1
    )


def test_unmatched_exit_keeps_completed_child() -> None:
    for fn, call in ((1, 99), (99, 10)):
        records = [
            CallRecord(True, 1, 10, 0),
            CallRecord(True, 2, 20, 1),
            CallRecord(False, 2, 20, 2),
            CallRecord(False, fn, call, 3),
            CallRecord(False, 1, 10, 4),
        ]
        assert aggregate_profile(records) == ProfileReport(
            {2: FunctionSummary(1, 1, 1)}, {(1 << 16) | 2: 1}, 2
        )


def test_invalid_parent_time_resets_stack() -> None:
    records = [
        CallRecord(True, 0, 0, 0),
        CallRecord(True, 1, 1, 0),
        CallRecord(True, 2, 2, 1),
        CallRecord(False, 2, 2, 11),
        CallRecord(False, 1, 1, 5),
        CallRecord(True, 3, 3, 6),
        CallRecord(False, 3, 3, 7),
    ]
    assert aggregate_profile(records) == ProfileReport(
        {2: FunctionSummary(1, 10, 10), 3: FunctionSummary(1, 1, 1)}, {(1 << 16) | 2: 1}, 1
    )


def test_child_subtotal_boundary() -> None:
    half = 1 << 31
    records = [CallRecord(True, 1, 1, 0), CallRecord(True, 2, 2, 0), CallRecord(False, 2, 2, half)]
    assert aggregate_profile([*records, CallRecord(False, 1, 1, half)]) == ProfileReport(
        {1: FunctionSummary(1, half, 0), 2: FunctionSummary(1, half, half)}, {(1 << 16) | 2: 1}
    )
    records.extend(
        [CallRecord(True, 2, 3, half), CallRecord(False, 2, 3, 0), CallRecord(False, 1, 1, 0)]
    )
    assert aggregate_profile(records) == ProfileReport(
        {2: FunctionSummary(2, 1 << 32, 1 << 32)}, {(1 << 16) | 2: 2}, 1
    )
