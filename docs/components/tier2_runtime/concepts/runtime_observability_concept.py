"""Clock ownership at dispatch and time fields of the FBEO ring."""

from collections.abc import Callable
from dataclasses import dataclass

BACKS = ["components/tier2_runtime/runtime_observability.md"]

TICK_VALID = 1
ESTIMATED = 2
JIT = 4


def stamp(
    clock: Callable[[], int], supplied: int | None, flags: int, estimated: bool
) -> tuple[int, int]:
    if supplied is not None:
        return supplied, flags | TICK_VALID
    return clock(), flags | TICK_VALID | (ESTIMATED if estimated else 0)


@dataclass(frozen=True)
class RingTime:
    hz: int
    domain: int = 0

    def __post_init__(self) -> None:
        if not (0 <= self.hz < 1 << 32 and 0 <= self.domain < 1 << 32) or (
            self.hz == 0 and self.domain != 0
        ):
            raise ValueError("Invalid FBEO clock configuration")

    def encode(self, tick: int | None, flags: int) -> tuple[int, int]:
        if self.hz == 0 or tick is None:
            return 0, flags & ~(TICK_VALID | ESTIMATED)
        return tick % (1 << 64), flags | TICK_VALID


def test_untimed_ring() -> None:
    for tick in (None, 0, 123):
        for flags in range(8):
            assert RingTime(0).encode(tick, flags) == (0, flags & JIT)


def test_timed_ring() -> None:
    ring = RingTime(144_000_000, 1)
    assert ring.encode(None, 7) == (0, JIT)
    assert ring.encode(0, JIT) == (0, JIT | TICK_VALID)
    for hz, domain in ((0, 1), (-1, 0), (1 << 32, 0), (1, 1 << 32)):
        try:
            RingTime(hz, domain)
        except ValueError:
            continue
        raise AssertionError("Invalid clock header accepted")
