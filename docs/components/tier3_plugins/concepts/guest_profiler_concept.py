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
