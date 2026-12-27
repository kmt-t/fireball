"""
docs/components/tier1_interface/concepts/ipc_router_concept.py
Reference Concept Implementation: IPC Router & Zero-Copy Ownership Handoff
Implementation Invariants & Gotchas:
- {SingleWaiterChannel}: The router rejects an occupied channel before handing off to COOS.
  Channel.send asserts its internal single-waiter precondition.
- {PreflightOwnershipPreserve}: Preflight validation failure preserves sender ownership; permissions
and destination must be fully verified before revoking resource ownership.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from enum import IntEnum
from typing import Protocol

from docs.components.tier1_core.concepts.flat_view_concept import FlatMapView

BACKS = ["components/tier1_interface/ipc_router.md"]

IPC_KV_SLOTS = 8
IPC_KV_BYTES = IPC_KV_SLOTS * 8
IPC_RESPONSE_PENDING = 0xFFFF_FFFF


class Role(IntEnum):
    """HAL_* roles identify device kinds; URI entries identify instances."""

    RUNTIME = 0
    CORE_SERVICE = 1
    HAL_UART = 2
    HAL_STDOUT = 3
    HAL_GPIO = 4
    HAL_TIMER = 5
    HAL_I2C = 6
    HAL_SPI = 7
    DEBUGGER = 8


_ROLE_NAMES = (
    "RUNTIME",
    "CORE_SERVICE",
    "HAL_UART",
    "HAL_STDOUT",
    "HAL_GPIO",
    "HAL_TIMER",
    "HAL_I2C",
    "HAL_SPI",
    "DEBUGGER",
)


class OwnershipState(IntEnum):
    SENDER_OWNS = 1
    IN_FLIGHT = 2
    RECEIVER_OWNS = 3


class IPCMessage:
    """A message owns its sorted (key, value) entries and presents
    them via non-owning FlatMapView (ipc_router.md {TypeSafeMessaging}) -- no free-form dict payload."""

    def __init__(
        self,
        entries: Sequence[tuple[int, int]] | None = None,
    ):
        self._handles: list[int] = []
        self._entries = [(0, 0)] * IPC_KV_SLOTS
        self._store(entries or ())
        self._ownership = OwnershipState.SENDER_OWNS
        self._sender_id = IPC_RESPONSE_PENDING
        self._response_code = IPC_RESPONSE_PENDING
        self.reply_channel: Channel | None = None
        self.cancelled = False
        self.recovery_failed = False
        # Before first submission the message is local to its creator.
        self._router: IPCRouter | None = None
        self._sender: tuple[int, Role, Instance | None] | None = None
        self._owner: tuple[int, Role, Instance | None] | None = None
        self._grant = object()

    def _store(self, rows: Sequence[tuple[int, int]]) -> None:
        assert len(rows) <= len(self._entries)
        self._used = len(rows)
        self._entries[: self._used] = sorted(rows)

    @property
    def ownership(self) -> OwnershipState:
        return self._ownership

    def _revoke(self) -> None:
        if self._ownership != OwnershipState.IN_FLIGHT:
            for handle in self._handles:
                assert self._router is not None and self._router.resources is not None
                task = self._sender_id if self._owner is None else self._owner[0]
                self._router.resources.revoke(task, handle)
        self._ownership = OwnershipState.IN_FLIGHT
        self._owner = None
        self._grant = object()

    def _stamp_sender(self, router: IPCRouter) -> None:
        assert router.current_task_id > 0 and self.reply_channel is None
        self._router = router
        self._sender = router.actor
        self._sender_id = router.current_task_id
        self._response_code = IPC_RESPONSE_PENDING
        self.cancelled = False
        self.recovery_failed = False
        self._revoke()

    def _grant_handles(self, task: int) -> None:
        if not self._handles:
            return
        assert self._router is not None and self._router.resources is not None
        port = self._router.resources
        granted: dict[int, int] = {}
        for handle in self._handles:
            renewed = port.grant(task, handle)
            granted[handle] = renewed
            if self.cancelled and not port.restore_mapping(task, renewed):
                self.recovery_failed = True
        self._handles = list(granted.values())
        for i in range(self._used):
            key, value = self._entries[i]
            if key >> 24 == 0x41:
                self._entries[i] = (key, granted[value])

    def _grant_receiver(self, router: IPCRouter) -> None:
        assert self._router is router and self.ownership == OwnershipState.IN_FLIGHT
        self._grant_handles(router.current_task_id)
        self._owner = router.actor
        self._ownership = OwnershipState.RECEIVER_OWNS

    def _return_to_sender(self) -> None:
        assert self.ownership == OwnershipState.IN_FLIGHT
        self._grant_handles(self._sender_id)
        self._owner = self._sender
        self._ownership = OwnershipState.SENDER_OWNS

    def _accessible(self) -> bool:
        if self.ownership == OwnershipState.IN_FLIGHT:
            return False
        if self._router is None:
            return True
        current = self._router.current_service
        return self._owner == self._router.actor and (
            current is None or self._router._live(current)
        )

    def _check_ownership(self) -> None:
        if not self._accessible():
            raise PermissionError("Message is not owned by the current task")

    @property
    def sender_id(self) -> int:
        self._check_ownership()
        assert self._sender_id != IPC_RESPONSE_PENDING
        return self._sender_id

    @property
    def response_code(self) -> int:
        self._check_ownership()
        return self._response_code

    def write_reply_u32(self, key_id: int, value: int) -> None:
        """Store one scalar in the existing message. No resource handle creation."""
        self._check_ownership()
        if self.ownership != OwnershipState.RECEIVER_OWNS:
            raise PermissionError("Only the receiver can write a reply")
        if not 0 <= key_id < 2**24 or not 0 <= value < 2**32:
            raise ValueError("Invalid KV word")
        key = (1 << 24) | key_id
        if self._used >= IPC_KV_SLOTS or any(k == key for k, _ in self.entries):
            raise ValueError("No free KV entry or duplicate key")
        self._store([*self.entries, (key, value)])

    @property
    def entries(self) -> list[tuple[int, int]]:
        """Value snapshot. Copying a numeric handle grants no resource rights."""
        self._check_ownership()
        return self._entries[: self._used]

    @property
    def payload(self) -> BorrowedPayload:
        self._check_ownership()
        return BorrowedPayload(self)

    def __len__(self) -> int:
        self._check_ownership()
        return self._used


class BorrowedPayload:
    """Direct lookup is valid only for the grant under which the view was obtained."""

    def __init__(self, message: IPCMessage):
        message._check_ownership()
        self._message = message
        self._grant = message._grant

    def find(self, key: int) -> int | None:
        self._message._check_ownership()
        if self._message._grant is not self._grant:
            raise PermissionError("Expired IPC borrow")
        return FlatMapView(self._message.entries).find(key)


@dataclass(frozen=True)
class ChannelSlot:
    number: int
    service: int


@dataclass(frozen=True, eq=False)
class Instance:
    """Management-issued binding for one service lifetime."""

    service: int


class Channel:
    """One outstanding transaction per destination, admitted by IPCRouter.send."""

    def __init__(self, slot: ChannelSlot):
        self._slot = slot
        self.waiter: Instance | None = None
        self.sender: Instance | None = None
        self._in_flight: IPCMessage | None = None

    @property
    def slot(self) -> ChannelSlot:
        return self._slot

    def cancel(self) -> None:
        message = self._in_flight
        if message is not None:
            message.cancelled = True
            message.reply_channel = None
            message._revoke()
            message._return_to_sender()
            self._in_flight = None

    def recv(self) -> IPCMessage | None:
        message = self._in_flight
        if message is None:
            return None
        if message.ownership == OwnershipState.RECEIVER_OWNS:
            raise AssertionError("IPC receive before reply")
        assert message.ownership == OwnershipState.IN_FLIGHT
        return message

    def reply(self, message: IPCMessage) -> None:
        assert self._in_flight is message
        assert message.ownership == OwnershipState.IN_FLIGHT
        assert message._response_code != IPC_RESPONSE_PENDING
        message._return_to_sender()
        self._in_flight = None


# Stage 2: FB_CONF_ROUTER_ROLE_MATRIX (9x9, rows=sender, cols=target); every
# DENY cell is listed explicitly, matching the C++ constexpr array exactly.
# Every HAL_* role is a leaf (all-DENY row) -- endpoint instances never
# initiate an IPC send themselves (ipc_router.md "全 DENY 行・列の意味").
_HAL_ROLES = (
    Role.HAL_UART,
    Role.HAL_STDOUT,
    Role.HAL_GPIO,
    Role.HAL_TIMER,
    Role.HAL_I2C,
    Role.HAL_SPI,
)


def _role_row(allowed_targets: frozenset) -> tuple:
    return tuple(role in allowed_targets for role in Role)


_ROLE_MATRIX = (
    _role_row(frozenset({Role.CORE_SERVICE, *_HAL_ROLES})),  # from RUNTIME
    _role_row(frozenset(_HAL_ROLES)),  # from CORE_SERVICE
    _role_row(frozenset()),  # from HAL_UART (leaf)
    _role_row(frozenset()),  # from HAL_STDOUT (leaf)
    _role_row(frozenset()),  # from HAL_GPIO (leaf)
    _role_row(frozenset()),  # from HAL_TIMER (leaf)
    _role_row(frozenset()),  # from HAL_I2C (leaf)
    _role_row(frozenset()),  # from HAL_SPI (leaf)
    _role_row(frozenset({Role.CORE_SERVICE, *_HAL_ROLES})),  # from DEBUGGER
)


def derive_slots(
    entries: tuple[tuple[str, Role], ...], capacity: int | None, reserved: tuple[int, ...]
) -> tuple[ChannelSlot, ...]:
    """StaticConfig.channels followed by the platform's channel reservation map."""
    for service, (uri, target) in enumerate(entries):
        if not uri or (service and entries[service - 1][0] >= uri):
            raise ValueError("URIs must be unique and sorted")
        if not any(_ROLE_MATRIX[r][target] for r in Role):
            raise ValueError("No allowed sender for configured endpoint")
    limit = len(entries) + len(reserved) if capacity is None else capacity
    taken = frozenset(reserved)
    if len(taken) != len(reserved) or any(not 0 <= n < limit for n in taken):
        raise ValueError("Duplicate or out-of-range reservation")
    if limit - len(taken) < len(entries):
        raise ValueError("Insufficient channels after reservations")
    numbers = (n for n in range(limit) if n not in taken)
    return tuple(ChannelSlot(next(numbers), service) for service in range(len(entries)))


def valid_kv_batch(rows: Sequence[tuple[int, int]]) -> bool:
    if len(rows) > IPC_KV_SLOTS or len({key for key, _ in rows}) != len(rows):
        return False
    for key, value in rows:
        scope = key >> 24
        if not 0 <= value < 2**32 or (not 0 <= scope < 0x40 and scope != 0x41):
            return False
        if scope & 31 > 3:
            return False
    return True


class ResourcePort(Protocol):
    """Management supplies the live handle table, separately from the KV words."""

    def owns(self, task: int, handle: int) -> bool: ...
    def revoke(self, task: int, handle: int) -> None: ...
    def grant(self, task: int, handle: int) -> int: ...
    def restore_mapping(self, task: int, handle: int) -> bool: ...


class IPCRouter:
    def __init__(
        self,
        registry_entries: Sequence[tuple[str, Role]],
        current_task_role: Role = Role.RUNTIME,
        current_task_id: int = 1,
        *,
        capacity: int | None = None,
        reserved: tuple[int, ...] = (),
        resources: ResourcePort | None = None,
    ) -> None:
        entries = tuple(registry_entries)
        self.resources = resources
        self.slots = derive_slots(entries, capacity, reserved)
        self._registry_entries = entries
        self.registry = FlatMapView(tuple((uri, i) for i, (uri, _) in enumerate(entries)))
        self.current_task_role = current_task_role
        self.current_task_id = current_task_id
        self.current_service: Instance | None = None

        self._channels = tuple(Channel(slot) for slot in self.slots)
        limit = len(self.slots) + len(reserved) if capacity is None else capacity
        reverse: list[Channel | None] = [None] * limit
        for channel in self._channels:
            reverse[channel.slot.number] = channel
        self._reverse = tuple(reverse)
        self._ready: set[Instance] = set()
        # The default fixture starts with all configured services running.
        self._running: list[Instance | None] = [Instance(i) for i in range(len(entries))]
        # One synchronous send per service task. The sender identity comes from COOS.
        self._outgoing: list[Channel | None] = [None] * len(entries)

    @property
    def actor(self) -> tuple[int, Role, Instance | None]:
        """COOS context observed by the concept, never a guest-supplied identifier."""
        return self.current_task_id, self.current_task_role, self.current_service

    def service_handle(self, uri: str) -> int | None:
        return self.registry.find(uri)

    def destination(self, number: int) -> int | None:
        if not 0 <= number < len(self._reverse):
            return None
        channel = self._reverse[number]
        return None if channel is None else channel.slot.service

    def _live(self, instance: Instance) -> bool:
        return (
            0 <= instance.service < len(self._running)
            and self._running[instance.service] is instance
        )

    def stop(self, instance: Instance) -> bool:
        """Test both directions and unpublish the idle instance without yielding."""
        if not self._live(instance):
            return False
        service = instance.service
        channel = self._channels[service]
        if self._outgoing[service] is not None or channel._in_flight is not None:
            return False
        channel.waiter = None
        self._ready.discard(instance)
        self._running[service] = None
        return True

    def _release_sender(self, channel: Channel) -> None:
        sender = channel.sender
        if sender is not None:
            if not self._live(sender) or self._outgoing[sender.service] is not channel:
                raise RuntimeError("panic: inconsistent synchronous sender")
            self._outgoing[sender.service] = None
            channel.sender = None

    def receiver_failed(self, instance: Instance) -> None:
        """An executing receiver may fault. A blocked sender cannot execute."""
        if not self._live(instance):
            return
        service = instance.service
        if self._outgoing[service] is not None:
            raise RuntimeError("panic: forced exit of a blocked service sender")
        channel = self._channels[service]
        channel.waiter = None
        self._ready.discard(instance)
        self._release_sender(channel)
        channel.cancel()
        self._running[service] = None

    def publish(self, uri: str, role: Role, number: int) -> Instance:
        service = self.service_handle(uri)
        if (
            service is None
            or self._running[service] is not None
            or self._registry_entries[service][1] != role
            or self._channels[service].slot.number != number
        ):
            raise ValueError("Invalid service binding")
        instance = Instance(service)
        self._running[service] = instance
        return instance

    def _current_binding(self) -> int | None:
        instance = self.current_service
        if instance is None or not 0 <= instance.service < len(self._running):
            return None
        service = instance.service
        if (
            self._running[service] is not instance
            or self._registry_entries[service][1] != self.current_task_role
        ):
            return None
        return service

    def lookup(self, uri: str) -> tuple[str, Channel | None]:
        """
        Stage 1 URI lookup + Stage 2 RBAC check.
        Role is strictly derived from caller's TCB context (current_task_role),
        preventing self-reported role spoofing. Returns pre-authorized Channel object.
        """
        service_handle = self.service_handle(uri)
        if service_handle is None or self._running[service_handle] is None:
            return ("ERR_NOT_FOUND", None)
        target_role = self._registry_entries[service_handle][1]

        if not _ROLE_MATRIX[self.current_task_role][target_role]:
            return ("ERR_PERMISSION_DENIED", None)

        channel = self._channels[service_handle]
        return ("COMPLETED", channel)

    def send(self, channel: Channel, message: IPCMessage) -> tuple[str, str | IPCMessage]:
        """
        Stage 3: Zero-Copy CSP Handoff directly on pre-authorized Channel object.
        URI is eliminated from this hot transfer path. Caller's TCB role is verified.
        """
        number = channel.slot.number
        service = self.destination(number)
        if (
            service is None
            or self._reverse[number] is not channel
            or not _ROLE_MATRIX[self.current_task_role][self._registry_entries[service][1]]
        ):
            return ("ERR_PERMISSION_DENIED", "Role not authorized on this channel")
        if self._running[service] is None:
            return ("ERR_NOT_FOUND", "Service stopped")
        sender = self.current_service
        if sender is None and self.current_task_role == Role.CORE_SERVICE:
            return ("ERR_PERMISSION_DENIED", "Missing service binding")
        if sender is not None:
            if self._current_binding() is None:
                return ("ERR_PERMISSION_DENIED", "Sender unavailable")
            if self._outgoing[sender.service] is not None:
                raise RuntimeError("panic: blocked sender attempted another send")
        # No yield between this admission check and the channel handoff.
        # Receiving a request does not release its channel.
        if channel._in_flight is not None:
            return ("ERR_BUSY", "Outstanding transaction on this channel")
        if (
            message.ownership != OwnershipState.SENDER_OWNS
            or (message._router is not None and message._router is not self)
            or not message._accessible()
        ):
            return ("ERR_INVALID_OWNERSHIP", "Sender does not own the message")

        assert valid_kv_batch(message.entries), "Invalid IPC KV batch"
        handles = [value for key, value in message.entries if key >> 29 == 2]
        if len(set(handles)) != len(handles) or any(
            self.resources is None or not self.resources.owns(self.current_task_id, h)
            for h in handles
        ):
            return ("ERR_INVALID_OWNERSHIP", "Missing or duplicate resource loan")
        message._handles = handles
        # The production scheduler stamps the TCB identity at the CSP send boundary.
        message._stamp_sender(self)
        channel._in_flight = message
        if sender is not None:
            channel.sender = sender
            self._outgoing[sender.service] = channel
        message.reply_channel = channel
        if channel.waiter is not None:
            receiver = channel.waiter
            channel.waiter = None
            self._wake(receiver)
        return ("COMPLETED", message)

    def _wake(self, receiver: Instance) -> None:
        assert self._live(receiver) and receiver not in self._ready
        self._ready.add(receiver)

    def receive(self) -> IPCMessage | None:
        """An unreplied request rejects another receive without registering a waiter."""
        service = self._current_binding()
        if service is None:
            raise PermissionError("ERR_PERMISSION_DENIED")
        if self._outgoing[service] is not None:
            return None
        receiver = self.current_service
        assert receiver is not None
        channel = self._channels[service]
        message = channel.recv()
        if message is not None:
            self._ready.discard(receiver)
            message._grant_receiver(self)
        elif channel._in_flight is None:
            channel.waiter = receiver
        return message

    def reply(
        self, message: IPCMessage, response_code: int, additions: Sequence[tuple[int, int]] = ()
    ) -> str:
        channel = message.reply_channel
        service = self._current_binding()
        if (
            service is None
            or self._outgoing[service] is not None
            or channel is None
            or self.destination(channel.slot.number) != service
            or channel._in_flight is not message
            or self._reverse[channel.slot.number] is not channel
            or message.ownership != OwnershipState.RECEIVER_OWNS
            or not message._accessible()
            or not 0 <= response_code < IPC_RESPONSE_PENDING
        ):
            return "ERR_INVALID_RESPONSE"
        rows = [*message.entries, *additions]
        if len(rows) > IPC_KV_SLOTS:
            return "ERR_MESSAGE_TOO_LARGE"
        if not valid_kv_batch(rows):
            return "ERR_INVALID_RESPONSE"
        handles = [v for k, v in rows if k >> 24 == 0x41]
        if (
            not set(message._handles).issubset(handles)
            or len(set(handles)) != len(handles)
            or any(
                self.resources is None or not self.resources.owns(self.current_task_id, h)
                for h in handles
            )
        ):
            return "ERR_INVALID_OWNERSHIP"
        message._store(rows)
        message._handles = handles
        message._response_code = response_code
        message._revoke()
        self._release_sender(channel)
        channel.reply(message)
        message.reply_channel = None
        return "COMPLETED"


# ==============================================================================
# Simulation / Verification Tests
# ==============================================================================

# Stage 1 test registry: a sorted array searched via FlatMapView --
# {LowLatencyLookup}/{META_FlatMapIndexed}'s O(log N) claim, backed for real.
# URI -> Role is many-to-one, not 1:1: "fireball://hal/uart/0" and
# "fireball://hal/uart/1" each keep their own dedicated handle/channel
# so two same-type instances never collide on one channel.
_REGISTRY_ENTRIES = sorted(
    [
        ("fireball://core/coos/0", Role.CORE_SERVICE),
        ("fireball://hal/gpio/0", Role.HAL_GPIO),
        ("fireball://hal/i2c/0", Role.HAL_I2C),
        ("fireball://hal/spi/0", Role.HAL_SPI),
        ("fireball://hal/timer/0", Role.HAL_TIMER),
        ("fireball://hal/uart/0", Role.HAL_UART),
        ("fireball://hal/uart/1", Role.HAL_UART),
        ("fireball://hal/stdout/0", Role.HAL_STDOUT),
    ]
)
_MONOTONIC = "fireball://hal/clock/monotonic/0"
_REALTIME = "fireball://hal/clock/realtime/0"
_CONFIG = (
    ("fireball://core/coos/0", Role.CORE_SERVICE),
    (_MONOTONIC, Role.HAL_TIMER),
    (_REALTIME, Role.HAL_TIMER),
    ("fireball://hal/stdin/0", Role.HAL_STDOUT),
    ("fireball://hal/stdout/0", Role.HAL_STDOUT),
)


def test_cfg_10_channel_assignment() -> None:
    for reserved in ((0, 6), (2, 4)):
        router = IPCRouter(_CONFIG, capacity=7, reserved=reserved)
        numbers = set()
        permissions = 0
        for service, (uri, target) in enumerate(_CONFIG):
            allowed = {Role.RUNTIME, Role.DEBUGGER}
            if target != Role.CORE_SERVICE:
                allowed.add(Role.CORE_SERVICE)
            incoming = set()
            for sender in Role:
                router.current_task_role = sender
                status, channel = router.lookup(uri)
                if sender not in allowed:
                    assert (status, channel) == ("ERR_PERMISSION_DENIED", None)
                    continue
                assert status == "COMPLETED" and channel is not None
                number = channel.slot.number
                assert router.destination(number) == service
                permissions += 1
                numbers.add(number)
                incoming.add(channel)
            assert incoming == {router._channels[service]}
            # A cached channel never bypasses RBAC, even for a known channel number.
            router.current_task_role = Role.HAL_GPIO
            denied = IPCMessage()
            assert router.send(router._channels[service], denied)[0] == "ERR_PERMISSION_DENIED"
            assert denied.ownership == OwnershipState.SENDER_OWNS
        assert permissions == 14 and len(router._channels) == 5
        assert numbers == set(range(7)) - set(reserved)
        for n in (-1, *reserved, 7):
            assert router.destination(n) is None
            msg = IPCMessage()
            assert router.send(Channel(ChannelSlot(n, 1)), msg)[0] == "ERR_PERMISSION_DENIED"
            assert msg.ownership == OwnershipState.SENDER_OWNS


def test_invalid_config() -> None:
    for entries, capacity, reserved in (
        (_CONFIG, 6, (0, 5)),
        (_CONFIG, 16, (7, 7)),
        (_CONFIG, 16, (16,)),
        (_CONFIG + _CONFIG[-1:], 32, ()),
        ((("fireball://debug/0", Role.DEBUGGER),), 16, ()),
    ):
        try:
            IPCRouter(entries, capacity=capacity, reserved=reserved)
        except ValueError:
            continue
        raise AssertionError("Invalid IPC configuration accepted")


def test_ipcr_28_clock_routes() -> None:
    # Cross-tier fixture only. The router has no platform dependency.
    from docs.components.tier3_platform.concepts.platform_driver_concept import PlatformBindings

    router = IPCRouter(_CONFIG, capacity=16, reserved=(0, 7))
    # Fake clock drivers are bound once by service, independently of channel numbers.
    clocks = {_MONOTONIC: lambda: 101, _REALTIME: lambda: 202}
    devices = tuple((i, uri) for i, (uri, role) in enumerate(_CONFIG) if role in _HAL_ROLES)
    bindings = PlatformBindings(
        devices, {**clocks, "fireball://hal/stdin/0": object(), "fireball://hal/stdout/0": object()}
    )
    for number in (-1, 0, 7, 16):
        assert bindings.driver_for_channel(number, router.destination) is None
    seen: dict[str, int] = {}
    for sender in (Role.RUNTIME, Role.CORE_SERVICE, Role.DEBUGGER):
        for uri, other, expected in ((_MONOTONIC, _REALTIME, 101), (_REALTIME, _MONOTONIC, 202)):
            router.current_task_role = sender
            router.current_service = router._running[0] if sender == Role.CORE_SERVICE else None
            status, ch = router.lookup(uri)
            assert status == "COMPLETED" and ch is not None
            request = IPCMessage()
            assert router.send(ch, request)[0] == "COMPLETED"
            router.current_task_role = Role.HAL_TIMER
            wrong = router.service_handle(other)
            right = router.service_handle(uri)
            assert wrong is not None and right is not None
            router.current_service = router._running[wrong]
            assert router.receive() is None
            router.current_service = router._running[right]
            received = router.receive()
            assert isinstance(received, IPCMessage)
            assert received is request and received.reply_channel is not None
            number = received.reply_channel.slot.number
            assert seen.setdefault(uri, number) == number
            assert router.destination(number) == right
            driver = bindings.driver_for_channel(number, router.destination)
            assert driver is clocks[uri] and callable(driver)
            code = driver()
            assert isinstance(code, int)
            assert router.reply(received, code) == "COMPLETED"
            router.current_task_role = sender
            router.current_service = router._running[0] if sender == Role.CORE_SERVICE else None
            assert request.response_code == expected
    assert seen[_REALTIME] != seen[_MONOTONIC]


def test_service_shutdown() -> None:
    """TEST-SVC-16: the manager observes the actual synchronous channels."""
    from docs.components.tier1_interface.concepts.service_concept import (
        Execution,
        FaultReporter,
        Policy,
        ServiceManager,
        ServiceState,
        boot,
    )

    core = _CONFIG[0][0]
    for received in (False, True):
        for fault in (False, True, None):
            router = IPCRouter(_CONFIG, Role.CORE_SERVICE, 5)
            reports: list[FaultReporter] = []
            manager = ServiceManager(
                {
                    uri: Policy((1,), 100, factory=Execution, bind_fault=reports.append)
                    for uri in (core, _REALTIME)
                }
            )
            a = router._running[0]
            assert a is not None
            router.current_service = a
            _, channel = router.lookup(_REALTIME)
            assert channel is not None
            b = router._running[channel.slot.service]
            assert b is not None
            for uri, instance in ((core, a), (_REALTIME, b)):
                boot(manager, uri)
                record = manager.services[uri]
                record.retire_if_idle = lambda token=instance: router.stop(token)
                record.fault_ipc = lambda token=instance: router.receiver_failed(token)
            src, dst = manager.services[core], manager.services[_REALTIME]
            request = IPCMessage()
            assert router.send(channel, request)[0] == "COMPLETED"
            router.current_service, router.current_task_role = b, Role.HAL_TIMER
            if received:
                assert router.receive() is request
            manager.stop(core, 1)
            assert src.state == ServiceState.RUNNING
            if fault is None:
                try:
                    reports[0](1)
                except RuntimeError as exc:
                    assert "blocked service sender" in str(exc)
                    continue
                raise AssertionError("Forced sender exit silently succeeded")
            manager.stop(_REALTIME, 2)
            assert dst.state == ServiceState.RUNNING
            router.current_service, router.current_task_role = None, Role.RUNTIME
            assert router.lookup(_REALTIME) == ("COMPLETED", channel)
            assert router.send(channel, IPCMessage())[0] == "ERR_BUSY"
            router.current_service, router.current_task_role = b, Role.HAL_TIMER
            if fault:
                assert reports[1](3)
                assert request.cancelled and router.reply(request, 1) == "ERR_INVALID_RESPONSE"
                manager.poll(_REALTIME, 10)
            else:
                if not received:
                    assert router.receive() is request
                assert router.reply(request, 202) == "COMPLETED"
                router.current_service, router.current_task_role = a, Role.CORE_SERVICE
                assert request.response_code == 202 and not request.cancelled
                manager.progress_stop(_REALTIME)
            assert request.ownership == OwnershipState.SENDER_OWNS
            assert dst.state is None
            router.current_service, router.current_task_role = None, Role.RUNTIME
            assert router.send(channel, IPCMessage())[0] == "ERR_NOT_FOUND"
            manager.progress_stop(core)
            assert src.state is None
            assert channel._in_flight is None and router._outgoing[a.service] is None
            boot(manager, core, 11)
            boot(manager, _REALTIME, 11)
            new_a = router.publish(core, Role.CORE_SERVICE, router._channels[a.service].slot.number)
            router.publish(_REALTIME, Role.HAL_TIMER, router._channels[b.service].slot.number)
            router.current_service, router.current_task_role = new_a, Role.CORE_SERVICE
            assert router.send(channel, IPCMessage())[0] == "COMPLETED"


def test_shutdown_during_nested_call() -> None:
    """TEST-SVC-17: an accepted request still needs its lower service."""
    from docs.components.tier1_interface.concepts.service_concept import (
        Execution,
        Policy,
        ServiceManager,
        ServiceState,
        boot,
    )

    core = _CONFIG[0][0]
    manager = ServiceManager(
        {
            core: Policy((), 100, (_REALTIME,), single=Execution()),
            _REALTIME: Policy((), 100, single=Execution()),
        }
    )
    router = IPCRouter(_CONFIG)
    _, incoming = router.lookup(core)
    _, device = router.lookup(_REALTIME)
    assert incoming is not None and device is not None
    a, b = router._running[incoming.slot.service], router._running[device.slot.service]
    assert a is not None and b is not None
    for uri, instance in ((_REALTIME, b), (core, a)):
        boot(manager, uri)
        manager.services[uri].retire_if_idle = lambda token=instance: router.stop(token)

    outer, inner = IPCMessage(), IPCMessage()
    assert router.send(incoming, outer)[0] == "COMPLETED"
    manager.shutdown(1)
    assert all(r.state == ServiceState.RUNNING for r in manager.services.values())
    router.current_service, router.current_task_role, router.current_task_id = (
        a,
        Role.CORE_SERVICE,
        2,
    )
    assert router.receive() is outer
    assert router.send(device, inner)[0] == "COMPLETED"
    router.current_service, router.current_task_role, router.current_task_id = b, Role.HAL_TIMER, 3
    assert router.receive() is inner
    assert router.reply(inner, 77) == "COMPLETED"
    manager.progress_shutdown()
    assert router._live(b) and router._live(a)
    router.current_service, router.current_task_role, router.current_task_id = (
        a,
        Role.CORE_SERVICE,
        2,
    )
    assert router.reply(outer, inner.response_code) == "COMPLETED"
    manager.progress_shutdown()
    router.current_service, router.current_task_role, router.current_task_id = None, Role.RUNTIME, 1
    assert outer.response_code == 77 and not outer.cancelled
    assert all(r.state is None for r in manager.services.values())
    for channel in (incoming, device):
        later = IPCMessage()
        assert router.send(channel, later)[0] == "ERR_NOT_FOUND"
        assert later.ownership == OwnershipState.SENDER_OWNS


def test_no_replay_after_device_write() -> None:
    """TEST-SVC-12: cancellation cannot undo the observed device write."""
    from docs.components.tier1_interface.concepts.service_concept import (
        Execution,
        FaultReporter,
        Policy,
        ServiceManager,
        boot,
    )

    router = IPCRouter(_CONFIG)
    _, channel = router.lookup(_REALTIME)
    assert channel is not None
    reports: list[FaultReporter] = []
    manager = ServiceManager(
        {_REALTIME: Policy((0,), 100, factory=Execution, bind_fault=reports.append)}
    )
    boot(manager, _REALTIME)
    record = manager.services[_REALTIME]
    receiver = router._running[channel.slot.service]
    assert receiver is not None
    record.fault_ipc = lambda: router.receiver_failed(receiver)
    writes: list[int] = []
    old = IPCMessage([(1, 42)])
    assert router.send(channel, old)[0] == "COMPLETED"
    router.current_service, router.current_task_role = receiver, Role.HAL_TIMER
    assert router.receive() is old
    record.pending = 42
    writes.append(old.entries[0][1])
    assert reports[0](1)
    assert old.cancelled and router.reply(old, 0) == "ERR_INVALID_RESPONSE"
    manager.poll(_REALTIME, 1)
    assert len(reports) == 2 and record.pending is None
    fresh = router.publish(_REALTIME, Role.HAL_TIMER, channel.slot.number)
    router.current_service = fresh
    assert router.receive() is None and channel.waiter is fresh
    router.current_service, router.current_task_role = None, Role.RUNTIME
    assert old.response_code == IPC_RESPONSE_PENDING and writes == [42]
    new = IPCMessage([(1, 43)])
    assert router.send(channel, new)[0] == "COMPLETED"
    router.current_service, router.current_task_role = fresh, Role.HAL_TIMER
    assert router.receive() is new
    assert not reports[0](2) and not new.cancelled
    writes.append(new.entries[0][1])
    assert router.reply(new, 0) == "COMPLETED"
    assert writes == [42, 43]


def test_clock_restart() -> None:
    router = IPCRouter(_CONFIG)
    _, channel = router.lookup(_REALTIME)
    assert channel is not None
    service = channel.slot.service
    old = router._running[service]
    assert old is not None
    pending = IPCMessage()
    assert router.send(channel, pending)[0] == "COMPLETED"
    router.receiver_failed(old)
    assert pending.cancelled and pending.ownership == OwnershipState.SENDER_OWNS
    assert router.lookup(_REALTIME) == ("ERR_NOT_FOUND", None)
    fresh = IPCMessage()
    assert router.send(channel, fresh)[0] == "ERR_NOT_FOUND"
    assert fresh.ownership == OwnershipState.SENDER_OWNS
    number = channel.slot.number
    try:
        router.publish(_REALTIME, Role.HAL_TIMER, number + 1)
    except ValueError:
        assert router._running[service] is None
    else:
        raise AssertionError("Wrong channel binding accepted")
    new = router.publish(_REALTIME, Role.HAL_TIMER, number)
    assert not router.stop(old)
    router.current_task_role = Role.HAL_TIMER
    router.current_service = new
    assert router.receive() is None
    router.current_task_role = Role.RUNTIME
    router.current_service = None
    assert router.send(channel, fresh)[0] == "COMPLETED"
    router.current_task_role = Role.HAL_TIMER
    router.current_service = old
    _expect_receive_denied(router)
    router.current_service = new
    assert router.receive() is fresh
    router.current_service = old
    assert router.reply(fresh, 101) == "ERR_INVALID_RESPONSE"
    router.current_service = new
    assert router.reply(fresh, 202) == "COMPLETED"
    router.current_service, router.current_task_role = None, Role.RUNTIME
    assert fresh.response_code == 202


def test_registry_is_a_real_flat_map_view_not_a_dict() -> None:
    """{LowLatencyLookup}/{META_FlatMapIndexed}: Stage 1 URI lookup must actually be the
    sorted-array + binary-search flat_map_view, not a plain dict wearing its name."""
    router = IPCRouter(_REGISTRY_ENTRIES)
    registry = router.registry
    assert isinstance(registry, FlatMapView), (
        "registry must be a real FlatMapView so the O(log N) claim is backed by the actual mechanism"
    )
    assert not isinstance(registry, dict)
    assert registry.find("fireball://hal/gpio/0") == 1
    assert registry.find("fireball://nonexistent/service/0") is None


def _expect_receive_denied(router: IPCRouter) -> None:
    try:
        router.receive()
    except PermissionError as error:
        assert error.args == ("ERR_PERMISSION_DENIED",)
    else:
        raise AssertionError("An unbound receive must not wait or consume a request")


def test_receive_requires_live_binding() -> None:
    """TEST-IPCR-30: the same role, service number and task ID grant no authority."""
    uri = "fireball://hal/uart/0"
    router = IPCRouter([(uri, Role.HAL_UART)])
    channel = router._channels[0]
    old = router._running[0]
    assert old is not None and router.stop(old)
    current = router.publish(uri, Role.HAL_UART, channel.slot.number)
    router.current_task_role = Role.HAL_UART
    for invalid in (None, old, Instance(0)):
        router.current_service = invalid
        _expect_receive_denied(router)
        assert channel.waiter is None
    router.current_service, router.current_task_role = None, Role.RUNTIME
    request = IPCMessage()
    assert router.send(channel, request)[0] == "COMPLETED"
    router.current_task_role = Role.HAL_UART
    router.current_task_id = 2
    for invalid in (None, old, Instance(0)):
        router.current_service = invalid
        _expect_receive_denied(router)
        assert request.ownership == OwnershipState.IN_FLIGHT
        assert channel.waiter is None
    router.current_service = current
    assert router.receive() is request
    assert router.reply(request, 0) == "COMPLETED"


def test_same_role_uri_instances_use_distinct_channels() -> None:
    """URI identity selects the channel; equal roles do not collapse instances."""
    router = IPCRouter(_REGISTRY_ENTRIES, current_task_role=Role.RUNTIME)
    uri0 = "fireball://hal/uart/0"
    uri1 = "fireball://hal/uart/1"
    handle0 = router.service_handle(uri0)
    handle1 = router.service_handle(uri1)
    assert handle0 is not None and handle1 is not None and handle0 != handle1
    status0, channel0 = router.lookup(uri0)
    status1, channel1 = router.lookup(uri1)
    assert status0 == status1 == "COMPLETED"
    assert channel0 is not None and channel1 is not None and channel0 is not channel1

    message = IPCMessage(entries=[(1, 17)])
    assert router.send(channel0, message)[0] == "COMPLETED"
    router.current_task_role = Role.HAL_UART
    _expect_receive_denied(router)
    router.current_service = router._running[handle1]
    assert router.receive() is None
    assert message.ownership == OwnershipState.IN_FLIGHT

    router.current_service = router._running[handle0]
    assert router.receive() is message
    assert message.ownership == OwnershipState.RECEIVER_OWNS
    assert router.reply(message, response_code=0) == "COMPLETED"
    assert message.ownership == OwnershipState.SENDER_OWNS


def test_unregistered_uri_is_rejected() -> None:
    router = IPCRouter(_REGISTRY_ENTRIES, current_task_role=Role.RUNTIME)
    msg = IPCMessage(entries=[(1, 42)])
    status, ch = router.lookup("fireball://nonexistent/service/0")
    assert status == "ERR_NOT_FOUND"
    assert ch is None
    assert msg.ownership == OwnershipState.SENDER_OWNS


def test_permission_denied() -> None:
    router = IPCRouter(_REGISTRY_ENTRIES, current_task_role=Role.RUNTIME)
    msg = IPCMessage(entries=[(1, 7)])
    # Denied sender on a published endpoint. No service has DEBUGGER as its target.
    assert not _ROLE_MATRIX[Role.RUNTIME][Role.DEBUGGER]
    router.current_task_role = Role.CORE_SERVICE
    status, ch = router.lookup("fireball://core/coos/0")
    assert status == "ERR_PERMISSION_DENIED"
    assert ch is None
    assert msg.ownership == OwnershipState.SENDER_OWNS  # Ownership not modified

    # Spoofing attempt: HAL_GPIO cannot send even if holding an authorized channel from RUNTIME
    router.current_task_role = Role.RUNTIME
    status_ok, ch_runtime = router.lookup("fireball://hal/gpio/0")
    assert status_ok == "COMPLETED" and ch_runtime is not None

    router.current_task_role = Role.HAL_GPIO
    status_spoof, _ = router.send(ch_runtime, msg)
    assert status_spoof == "ERR_PERMISSION_DENIED"
    assert msg.ownership == OwnershipState.SENDER_OWNS


def test_successful_zero_copy_handoff() -> None:
    """TEST-IPCR-07: same allocation, independent snapshots and expiring views."""

    def denied(view: BorrowedPayload) -> None:
        try:
            view.find(1)
        except PermissionError:
            return
        raise AssertionError("A stale or foreign borrow remained usable")

    router = IPCRouter(_REGISTRY_ENTRIES, Role.RUNTIME, 7)
    status, ch = router.lookup("fireball://hal/gpio/0")
    assert status == "COMPLETED" and ch is not None
    msg = IPCMessage([(1, 5)])
    storage = msg._entries
    saved = msg.payload
    assert saved.find(1) == 5
    assert router.send(ch, msg) == ("COMPLETED", msg)
    denied(saved)
    assert msg.ownership == OwnershipState.IN_FLIGHT
    router.current_task_role, router.current_task_id = Role.HAL_GPIO, 8
    router.current_service = router._running[ch.slot.service]
    received = router.receive()
    assert isinstance(received, IPCMessage)
    assert received is msg and received._entries is storage
    denied(saved)
    borrowed = received.payload
    snapshot = received.entries
    assert borrowed.find(1) == 5
    router.current_task_id = 9
    denied(borrowed)
    assert router.reply(msg, 0) == "ERR_INVALID_RESPONSE"
    router.current_task_id = 8
    # Copy all metadata as well, so identity is the only reason for rejection.
    from copy import copy

    substitute = copy(received)
    substitute._entries = storage.copy()
    assert router.reply(substitute, 0) == "ERR_INVALID_RESPONSE"
    assert router.reply(received, IPC_RESPONSE_PENDING) == "ERR_INVALID_RESPONSE"
    assert ch._in_flight is msg and borrowed.find(1) == 5
    received.write_reply_u32(2, 42)
    assert router.reply(received, 0) == "COMPLETED"
    denied(borrowed)
    assert snapshot == [(1, 5)]
    router.current_service = None
    router.current_task_role, router.current_task_id = Role.RUNTIME, 7
    assert msg.ownership == OwnershipState.SENDER_OWNS and msg._entries is storage
    assert msg.response_code == 0 and msg.payload.find((1 << 24) | 2) == 42
    denied(saved)
    denied(borrowed)
    snapshot.clear()
    assert msg.payload.find(1) == 5


def test_receive_selects_whichever_allowed_sender_is_ready() -> None:
    """TEST-IPCR-17/18: both arrival orders and both winning roles."""
    uri = "fireball://core/coos/0"
    for receiver_first in (True, False):
        for winner, contender in ((Role.RUNTIME, Role.DEBUGGER), (Role.DEBUGGER, Role.RUNTIME)):
            router = IPCRouter(_CONFIG)
            receiver = router._running[0]
            assert receiver is not None
            ch = router._channels[0]
            if receiver_first:
                router.current_service, router.current_task_role = receiver, Role.CORE_SERVICE
                assert router.receive() is None and ch.waiter is receiver
            router.current_service, router.current_task_role, router.current_task_id = (
                None,
                winner,
                1,
            )
            assert router.lookup(uri) == ("COMPLETED", ch)
            first, second = IPCMessage(), IPCMessage()
            assert router.send(ch, first)[0] == "COMPLETED"
            assert ch.waiter is None and (receiver in router._ready) == receiver_first
            router.current_task_role = Role.HAL_GPIO
            assert router.send(ch, second)[0] == "ERR_PERMISSION_DENIED"
            router.current_task_role, router.current_task_id = contender, 2
            assert router.lookup(uri) == ("COMPLETED", ch)
            assert router.send(ch, second)[0] == "ERR_BUSY"
            router.current_service, router.current_task_role = receiver, Role.CORE_SERVICE
            assert router.receive() is first and first.sender_id == 1
            assert ch.waiter is None and receiver not in router._ready
            assert ch._in_flight is first and first.reply_channel is ch
            assert first.ownership == OwnershipState.RECEIVER_OWNS
            router.current_service, router.current_task_role = None, contender
            assert router.send(ch, second)[0] == "ERR_BUSY"
            assert second.ownership == OwnershipState.SENDER_OWNS
            router.current_service, router.current_task_role = receiver, Role.CORE_SERVICE
            assert router.reply(first, 0) == "COMPLETED"
            router.current_service, router.current_task_role = None, contender
            assert router.send(ch, second)[0] == "COMPLETED"
            router.current_service, router.current_task_role = receiver, Role.CORE_SERVICE
            assert router.receive() is second and second.sender_id == 2
            assert router.reply(second, 0) == "COMPLETED"


def test_busy_preserves_both_senders() -> None:
    """TEST-IPCR-08/10/29: contention and receiver fault on the shared channel."""
    entries = (
        ("fireball://core/a/0", Role.CORE_SERVICE),
        ("fireball://core/b/0", Role.CORE_SERVICE),
        (_REALTIME, Role.HAL_TIMER),
    )
    for cancel in (False, True):
        router = IPCRouter(entries, Role.CORE_SERVICE, 1)
        a, b, timer = router._running
        assert a is not None and b is not None and timer is not None
        router.current_service = a
        _, ch = router.lookup(_REALTIME)
        assert ch is not None
        first, second = IPCMessage([(1, 11)]), IPCMessage([(1, 22)])
        assert router.send(ch, first)[0] == "COMPLETED"
        for phase in (OwnershipState.IN_FLIGHT, OwnershipState.RECEIVER_OWNS):
            router.current_service, router.current_task_role, router.current_task_id = (
                b,
                Role.CORE_SERVICE,
                2,
            )
            assert router.lookup(_REALTIME) == ("COMPLETED", ch)
            for _ in range(2):
                assert router.send(ch, second)[0] == "ERR_BUSY"
                assert second.ownership == OwnershipState.SENDER_OWNS
                assert second.entries == [(1, 22)] and second.reply_channel is None
                assert second._sender_id == IPC_RESPONSE_PENDING and not second.cancelled
                assert router._outgoing[b.service] is None
                assert router._outgoing[a.service] is ch and ch.sender is a
                assert ch._in_flight is first and first.ownership == phase
            router.current_service, router.current_task_role, router.current_task_id = (
                timer,
                Role.HAL_TIMER,
                3,
            )
            if phase == OwnershipState.IN_FLIGHT:
                assert router.receive() is first
            else:
                if cancel:
                    try:
                        router.receive()
                    except AssertionError as fault:
                        assert str(fault) == "IPC receive before reply"
                    else:
                        raise AssertionError("Second receive did not fault")
                    assert ch.waiter is None and ch.sender is a
                    assert ch._in_flight is first and first.reply_channel is ch
                    assert first.ownership == OwnershipState.RECEIVER_OWNS
        assert first.sender_id == 1 and first.entries == [(1, 11)]
        if cancel:
            router.receiver_failed(timer)
            assert first.cancelled
            timer = router.publish(
                _REALTIME, Role.HAL_TIMER, router._channels[timer.service].slot.number
            )
        else:
            assert router.reply(first, 42) == "COMPLETED"
            router.current_service, router.current_task_role, router.current_task_id = (
                a,
                Role.CORE_SERVICE,
                1,
            )
            assert first.response_code == 42
        assert first.ownership == OwnershipState.SENDER_OWNS
        assert router._outgoing[a.service] is None and ch._in_flight is None
        router.current_service, router.current_task_role, router.current_task_id = (
            b,
            Role.CORE_SERVICE,
            2,
        )
        assert router.send(ch, second)[0] == "COMPLETED"
        router.current_service, router.current_task_role, router.current_task_id = (
            timer,
            Role.HAL_TIMER,
            3,
        )
        assert router.receive() is second and second.sender_id == 2
        assert router.reply(second, 43) == "COMPLETED"


if __name__ == "__main__":
    test_cfg_10_channel_assignment()
    test_invalid_config()
    test_ipcr_28_clock_routes()
    test_service_shutdown()
    test_shutdown_during_nested_call()
    test_clock_restart()
    test_no_replay_after_device_write()
    test_registry_is_a_real_flat_map_view_not_a_dict()
    test_unregistered_uri_is_rejected()
    test_permission_denied()
    test_receive_requires_live_binding()
    test_same_role_uri_instances_use_distinct_channels()
    test_successful_zero_copy_handoff()
    test_receive_selects_whichever_allowed_sender_is_ready()
    test_busy_preserves_both_senders()
    print("[PASS] All IPC Router concept tests passed successfully.")
