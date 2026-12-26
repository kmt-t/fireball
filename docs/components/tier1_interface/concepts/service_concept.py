"""管理側のサービス復旧。時刻は単調時計、管理側が起動・回収を呼び出し、復帰後に状態を確定する。"""

from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from graphlib import TopologicalSorter
from types import MappingProxyType
from weakref import WeakSet

BACKS = ["components/tier1_interface/system_service.md"]


class ServiceState(StrEnum):
    LOADED = "Loaded"
    STARTING = "Starting"
    RUNNING = "Running"
    FAULTED = "Faulted"
    WAITING = "RecoveryWait"


class LoadResult(StrEnum):
    SUCCESS = "SUCCESS"
    RETRY = "RETRY"
    RESTART = "RESTART"
    PANIC = "PANIC"


# The integer is the supervisor's observed time. The target is fixed at issuance.
FaultReporter = Callable[[int], bool]


def issue_reporter(
    bind: Callable[[FaultReporter], None], dispatch_fault: FaultReporter
) -> Callable[[], None]:
    target: FaultReporter | None = None

    def revoke() -> None:
        nonlocal target
        target = None

    def report(now: int) -> bool:
        if target is None:
            return False
        dispatch = target
        revoke()
        return dispatch(now)

    bind(report)
    target = dispatch_fault
    return revoke


@dataclass(eq=False)
class Execution:
    """A distinct task and its initialization procedure for one lifetime."""

    initialize: Callable[[], tuple[bool, bool]] = lambda: (True, True)


@dataclass(frozen=True)
class Policy:
    delays_ms: tuple[int, ...]
    reset_ms: int
    dependencies: tuple[str, ...] = ()
    bind_fault: Callable[[FaultReporter], None] | None = None

    single: Execution | None = None
    factory: Callable[[], Execution] | None = None
    reclaim: Callable[[], None] = lambda: None

    def __post_init__(self) -> None:
        if (self.single is None) == (self.factory is None):
            raise ValueError("expected exactly one entry point")
        if self.delays_ms and self.factory is None:
            raise ValueError("restart requires an execution factory")
        assert self.reset_ms > 0 and all(delay >= 0 for delay in self.delays_ms)


@dataclass
class ServiceRecord:
    execution: Execution | None = None
    state: ServiceState | None = None
    failures: int = 0
    since_ms: int = 0
    deadline_ms: int | None = None
    pending: int | None = None
    retire_if_idle: Callable[[], bool] | None = None
    fault_ipc: Callable[[], None] | None = None
    stop_requested: bool = False
    revoke_fault: Callable[[], None] | None = None


class ServiceManager:
    def __init__(
        self, policies: dict[str, Policy], *, clock: Callable[[], int] = lambda: 0
    ) -> None:
        self._used: WeakSet[Execution] = WeakSet()
        self.clock = clock
        graph = {uri: policy.dependencies for uri, policy in policies.items()}
        if any(dep not in graph for deps in graph.values() for dep in deps):
            raise ValueError("missing service dependency")
        self.start_order = tuple(TopologicalSorter(graph).static_order())
        self.users = {d: tuple(u for u in graph if d in graph[u]) for d in graph}
        self.policies = MappingProxyType(policies.copy())
        self.services = {uri: ServiceRecord() for uri in self.start_order}

    def load_service(
        self, uri: str, initialization_result: LoadResult = LoadResult.SUCCESS
    ) -> LoadResult:
        if uri not in self.services:
            return LoadResult.PANIC
        r = self.services[uri]
        assert r.state is None
        if not self.dependencies_ready(uri):
            return LoadResult.RESTART
        if initialization_result == LoadResult.SUCCESS:
            r.stop_requested = False
            r.state = ServiceState.LOADED
        return initialization_result

    def start_guest(self, uri: str, now: int) -> None:
        r = self.services[uri]
        assert r.state == ServiceState.LOADED
        r.state = ServiceState.STARTING
        policy = self.policies[uri]
        try:
            ready = False
            if self.dependencies_ready(uri):
                execution = policy.factory() if policy.factory is not None else policy.single
                if execution is not None and execution not in self._used:
                    self._used.add(execution)
                    r.execution = execution
                    ready = all(execution.initialize())
            if ready and not r.stop_requested and policy.bind_fault is not None:
                r.revoke_fault = issue_reporter(policy.bind_fault, lambda t: self._fault(uri, t))
        except RuntimeError:
            ready = False
        now = max(now, self.clock())
        if not ready or r.stop_requested or not self.dependencies_ready(uri):
            self._fault(uri, now)
            return
        r.state = ServiceState.RUNNING
        r.since_ms = now

    def dependencies_ready(self, uri: str) -> bool:
        return all(
            self.services[d].state == ServiceState.RUNNING and not self.services[d].stop_requested
            for d in self.policies[uri].dependencies
        )

    def reset_if_stable(self, uri: str, now: int) -> None:
        r = self.services[uri]
        if r.state == ServiceState.RUNNING and now - r.since_ms >= self.policies[uri].reset_ms:
            r.failures = 0

    def _fault(self, uri: str, now: int) -> bool:
        r = self.services[uri]
        if r.state not in (ServiceState.STARTING, ServiceState.RUNNING):
            return False
        if r.revoke_fault is not None:
            r.revoke_fault()
            r.revoke_fault = None
        self.reset_if_stable(uri, now)
        self._recover(uri, now)
        return True

    def _recover(self, uri: str, now: int) -> None:
        r = self.services[uri]
        r.state = ServiceState.FAULTED
        if r.fault_ipc is not None:
            r.fault_ipc()
        self.policies[uri].reclaim()
        now = max(now, self.clock())
        r.pending = None
        r.execution = None
        r.retire_if_idle = r.fault_ipc = None
        delays = self.policies[uri].delays_ms
        if r.stop_requested or r.failures >= len(delays):
            r.state = None
            return
        r.deadline_ms = now + delays[r.failures]
        r.failures += 1
        r.state = ServiceState.WAITING

    def poll(self, uri: str, now: int, result: LoadResult = LoadResult.SUCCESS) -> None:
        r = self.services[uri]
        if r.deadline_ms is None or now < r.deadline_ms:
            return
        r.deadline_ms = None
        r.state = None
        if self.load_service(uri, result) == LoadResult.SUCCESS:
            self.start_guest(uri, now)
        else:
            self._recover(uri, now)

    def shutdown(self, now: int) -> None:
        """The supervisor requests exit in reverse topological order."""
        for uri in reversed(self.start_order):
            self.stop(uri, now)

    def stop(self, uri: str, now: int) -> None:
        r = self.services[uri]
        self.reset_if_stable(uri, now)
        r.deadline_ms = None
        r.stop_requested = True
        self.progress_stop(uri)

    def progress_stop(self, uri: str) -> None:
        """One cooperative boundary, including removal of the published binding."""
        r = self.services[uri]
        if not r.stop_requested or r.state is None:
            return
        if r.state in (ServiceState.STARTING, ServiceState.FAULTED) or r.pending is not None:
            return
        if any(self.services[u].state is not None for u in self.users[uri]):
            return
        if r.retire_if_idle is not None and not r.retire_if_idle():
            return
        if r.revoke_fault is not None:
            r.revoke_fault()
            r.revoke_fault = None
        r.execution = None
        r.retire_if_idle = r.fault_ipc = None
        r.state = None

    def progress_shutdown(self) -> None:
        """Run on completion events. Busy services keep their normal execution phase."""
        for uri in reversed(self.start_order):
            self.progress_stop(uri)


def boot(m: ServiceManager, uri: str, now: int = 0) -> None:
    result = m.load_service(uri)
    assert result == LoadResult.SUCCESS and m.services[uri].state == ServiceState.LOADED
    m.start_guest(uri, now)
    assert m.services[uri].state == ServiceState.RUNNING


def test_registry_entries() -> None:
    """TEST-SVC-20: require an executable binding for every policy attempt."""
    for delays in ((), (0,), (1, 2)):
        for single in (None, Execution()):
            for factory in (None, Execution):
                allowed = (single is None and factory is not None) or (
                    single is not None and factory is None and not delays
                )
                try:
                    Policy(delays, 100, single=single, factory=factory)
                except ValueError:
                    assert not allowed
                else:
                    assert allowed

    reports: list[FaultReporter] = []
    stale = Execution()
    m = ServiceManager({"A": Policy((0,), 100, factory=lambda: stale, bind_fault=reports.append)})
    boot(m, "A")
    assert reports[0](1)
    m.poll("A", 1)
    assert m.services["A"].state is None and len(reports) == 1


def test_fixed_uri_load_and_rejection() -> None:
    manager = ServiceManager({"A": Policy((), 100, single=Execution())})
    result = manager.load_service("unknown")
    assert result == LoadResult.PANIC
    boot(manager, "A")


def test_invalid_dependencies() -> None:
    a = Policy((), 100, ("B",), single=Execution())
    for policies in ({"A": a}, {"A": a, "B": Policy((), 100, ("A",), single=Execution())}):
        try:
            ServiceManager(policies)
        except ValueError:
            continue
        raise AssertionError("Missing or cyclic dependency accepted")


def test_fault_isolation_and_targeted_restart() -> None:
    """TEST-SVC-04/05/11/12/13/19: interleave polls inside both calls."""
    reports: list[FaultReporter] = []
    clock = 0

    def reclaim() -> None:
        nonlocal clock
        clock = max(clock, 12)
        manager.poll("A", clock)
        assert a.state == ServiceState.FAULTED and a.deadline_ms is None
        if len(reports) == 1:
            assert a.pending == 42

    def initialize() -> tuple[bool, bool]:
        nonlocal clock
        manager.poll("A", clock)
        assert a.state == ServiceState.STARTING
        if reports:
            clock = 23
            assert not reports[0](clock)
        return True, True

    manager = ServiceManager(
        {
            "A": Policy(
                (10,),
                100,
                ("B",),
                reports.append,
                factory=lambda: Execution(initialize),
                reclaim=reclaim,
            ),
            "B": Policy((), 100, single=Execution()),
        },
        clock=lambda: clock,
    )
    assert manager.start_order == ("B", "A")
    a, b = manager.services["A"], manager.services["B"]
    for uri in manager.start_order:
        boot(manager, uri)
    old = a.execution
    assert old is not None
    a.pending, b.pending = 42, 99
    assert reports[0](1)
    assert not reports[0](13)
    manager.poll("A", 21)
    assert a.state == ServiceState.WAITING and a.pending is None and a.deadline_ms == 22
    clock = 22
    manager.poll("A", clock)
    assert a.execution is not None and a.execution is not old
    assert not reports[0](24)
    assert a.state == ServiceState.RUNNING and a.pending is None and a.since_ms == 23
    clock = 25
    assert reports[1](clock)
    manager.poll("A", 1000)
    assert a.state is None
    assert (b.state, b.pending, b.since_ms) == (ServiceState.RUNNING, 99, 0)


def test_shutdown_during_call() -> None:
    for during_start in (True, False):
        reports: list[FaultReporter] = []

        def shutdown() -> None:
            m.shutdown(1)
            m.progress_shutdown()
            assert r.state == (ServiceState.STARTING if during_start else ServiceState.FAULTED)

        m = ServiceManager(
            {
                "A": Policy(
                    (0,),
                    100,
                    factory=Execution,
                    bind_fault=lambda report: (
                        shutdown() if during_start else reports.append(report)
                    ),
                    reclaim=lambda: None if during_start else shutdown(),
                )
            }
        )
        r = m.services["A"]
        assert m.load_service("A") == LoadResult.SUCCESS
        m.start_guest("A", 0)
        if not during_start:
            assert reports[0](1)
        m.poll("A", 2)
        assert r.state is None and r.deadline_ms is None


def test_load_failures_return_recovery_strategy_without_starting_service() -> None:
    manager = ServiceManager({"A": Policy((), 100, single=Execution())})
    for outcome in (LoadResult.RETRY, LoadResult.RESTART, LoadResult.PANIC):
        result = manager.load_service("A", outcome)
        assert result == outcome and manager.services["A"].state is None


def test_reporter_reuse() -> None:
    """TEST-SVC-18: reusing the same URI and record cannot revive the old loan."""
    reports: list[FaultReporter] = []
    m = ServiceManager({"A": Policy((0,), 100, factory=Execution, bind_fault=reports.append)})
    boot(m, "A")
    r = m.services["A"]
    assert reports[0](1)
    m.poll("A", 1)
    assert len(reports) == 2
    r.pending = 17
    assert not reports[0](3)
    assert (r.state, r.pending, r.failures) == (ServiceState.RUNNING, 17, 1)
    assert reports[1](4)
    assert not reports[1](5)


def test_failed_reporter_binding() -> None:
    reports: list[FaultReporter] = []

    def bind(report: FaultReporter) -> None:
        reports.append(report)
        assert not report(0)
        if len(reports) == 1:
            raise RuntimeError("observer initialization failed")

    manager = ServiceManager({"A": Policy((0,), 100, factory=Execution, bind_fault=bind)})
    assert manager.load_service("A") == LoadResult.SUCCESS
    manager.start_guest("A", 0)
    manager.poll("A", 0)
    record = manager.services["A"]
    assert not reports[0](2) and record.state == ServiceState.RUNNING
    assert reports[1](3)


def test_reset_and_normal_stop() -> None:
    """TEST-SVC-14: stable runtime resets the count. Explicit stop cancels restart."""
    reports: list[FaultReporter] = []
    manager = ServiceManager({"A": Policy((5,), 100, factory=Execution, bind_fault=reports.append)})
    boot(manager, "A")
    a = manager.services["A"]
    assert reports[0](1)
    manager.poll("A", 6)
    assert reports[1](106)
    assert a.deadline_ms == 111
    manager.stop("A", 107)
    manager.poll("A", 111)
    assert a.state is None and len(reports) == 2
    boot(manager, "A", 1001)
    manager.stop("A", 1002)
    assert not reports[2](1003)
    manager.poll("A", 1100)
    assert a.state is None and len(reports) == 3


def test_stop_preserves_pending_until_completion() -> None:
    manager = ServiceManager({"A": Policy((), 100, single=Execution())})
    boot(manager, "A")
    r = manager.services["A"]
    r.pending = 42
    manager.stop("A", 1)
    assert r.state == ServiceState.RUNNING and r.pending == 42
    manager.progress_stop("A")
    assert r.state == ServiceState.RUNNING and r.pending == 42
    r.pending = None
    manager.progress_stop("A")
    assert r.state is None


def test_failed_start_is_not_published() -> None:
    """TEST-SVC-15: check each startup gate and a failed reload after cleanup."""
    for failure in ("dependency", "task", "init"):
        reports: list[FaultReporter] = []

        def initialize() -> tuple[bool, bool]:
            if failure == "dependency":
                assert reports[0](1)
            return failure != "task", failure != "init"

        m = ServiceManager(
            {
                "A": Policy((1,), 50, ("B",), factory=lambda: Execution(initialize)),
                "B": Policy((), 50, single=Execution(), bind_fault=reports.append),
            }
        )
        result = m.load_service("A")
        assert result == LoadResult.RESTART and m.services["A"].state is None
        boot(m, "B")
        result = m.load_service("A")
        assert result == LoadResult.SUCCESS
        m.start_guest("A", 1)
        a = m.services["A"]
        assert a.state == ServiceState.WAITING
        m.poll("A", 3, LoadResult.RESTART)
        assert a.state is None


if __name__ == "__main__":
    test_registry_entries()
    test_fixed_uri_load_and_rejection()
    test_invalid_dependencies()
    test_fault_isolation_and_targeted_restart()
    test_load_failures_return_recovery_strategy_without_starting_service()
    test_reporter_reuse()
    test_failed_reporter_binding()
    test_reset_and_normal_stop()
    test_stop_preserves_pending_until_completion()
    test_shutdown_during_call()
    test_failed_start_is_not_published()
    print("[PASS] Service concept lifecycle and fault-isolation tests passed.")
