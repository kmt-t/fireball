"""Clock ownership and lifetime loss reporting for the FBEO ring."""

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


DROP_MAX = (1 << 32) - 1


class EventRing:
    """Keep the latest records and report losses over the entire ring lifetime."""

    def __init__(self, capacity: int) -> None:
        # TEST-OBS-13: the occupancy limit and the wrap mask must use the same integer.
        assert type(capacity) is int and 0 < capacity < 1 << 32
        assert capacity.bit_count() == 1
        self.capacity = capacity
        self.pending: list[int] = []
        self.dropped = 0

    def record(self, event: int) -> None:
        if len(self.pending) == self.capacity:
            self.pending.pop(0)
            self.dropped = min(self.dropped + 1, DROP_MAX)
        self.pending.append(event)

    def export(self, accepted: bool) -> tuple[int, list[int]] | None:
        if not accepted:
            return None
        batch, self.pending = self.pending, []
        return self.dropped, batch


def test_lifetime_losses() -> None:
    for capacity in (1, 2, 4):
        for prior in (0, DROP_MAX - 2, DROP_MAX - 1, DROP_MAX):
            ring = EventRing(capacity)
            ring.dropped = prior
            actual = prior
            for count in (capacity, capacity + 1, 3 * capacity + 1, 0, capacity + 2):
                events = list(range(count))
                for event in events:
                    ring.record(event)
                actual += max(0, count - capacity)
                assert ring.export(False) is None
                assert ring.export(True) == (min(actual, DROP_MAX), events[-capacity:])
                assert not ring.pending
