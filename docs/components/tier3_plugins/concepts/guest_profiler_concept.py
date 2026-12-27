"""GuestProfiler function and edge identities for one runtime log stream."""

from dataclasses import dataclass

from docs.components.tier2_runtime.concepts.loader_concept import (
    FB_CONF_MAX_FUNCTIONS,
    FB_CONF_MAX_MODULES,
)

BACKS = ["components/tier3_plugins/guest_profiler.md"]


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
    """Projection of a decoded enter or exit onto fields used for key selection."""

    entering: bool
    function_id: int
    call_id: int


def aggregate_counts(records: list[CallRecord]) -> tuple[dict[int, int], dict[int, int]]:
    """Host oracle for table occupancy and counts, independent of tick arithmetic."""
    functions: dict[int, int] = {}
    edges: dict[int, int] = {}
    stack: list[tuple[int, int]] = []
    function_capacity = min(len(records), 65536)
    edge_capacity = len(records)
    for rec in records:
        fn = rec.function_id
        if not 0 <= fn < 65536:
            raise ValueError("Profile function ID outside u16")
        frame = (fn, rec.call_id)
        if rec.entering:
            if stack:
                edge = (stack[-1][0] << 16) | fn
                assert edge in edges or len(edges) < edge_capacity
                edges[edge] = edges.get(edge, 0) + 1
            stack.append(frame)
        elif stack and stack[-1] == frame:
            stack.pop()
            assert fn in functions or len(functions) < function_capacity
            functions[fn] = functions.get(fn, 0) + 1
    return functions, edges


def test_host_table_capacity() -> None:
    assert aggregate_counts([]) == ({}, {})
    records: list[CallRecord] = []
    for fn in range(65):
        records.extend((CallRecord(True, fn, fn), CallRecord(False, fn, fn)))
    assert aggregate_counts(records) == (dict.fromkeys(range(65), 1), {})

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
    functions, edges = aggregate_counts(records)
    assert len(functions) == 12 and sum(functions.values()) == 258
    assert edges == {(i // 12) * 65536 + i % 12: 1 for i in range(129)}

    records.clear()
    for i in range(65537):
        fn = i % 65536
        records.extend((CallRecord(True, fn, i), CallRecord(False, fn, i)))
    functions, edges = aggregate_counts(records)
    assert len(functions) == 65536 and functions[0] == 2 and not edges
