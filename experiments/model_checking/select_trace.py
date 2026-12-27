"""Export the reachable single-channel select fragment, including the termination branch."""

import json

from pyModelChecking.CTL import modelcheck

from docs.components.tier1_interface.concepts.ipc_router_concept import (
    Instance,
    IPCMessage,
    IPCRouter,
    Role,
)

from .models.csp_handoff_model import build_model, properties


def observe(event: str) -> dict[str, object]:
    """Sample the real registration at wake entry, independently of the CTL labels."""
    uri = "fireball://core/coos/0"
    wakes: list[list[str]] = []

    class ObservedRouter(IPCRouter):
        def _wake(self, receiver: Instance) -> None:
            wakes.append(snapshot())
            super()._wake(receiver)

    router = ObservedRouter([(uri, Role.CORE_SERVICE)], Role.CORE_SERVICE)
    receiver = router._running[0]
    assert receiver is not None
    router.current_service = receiver
    channel = router._channels[0]

    def snapshot() -> list[str]:
        return ["recv" if channel.waiter is receiver else "none"]

    assert router.receive() is None
    before = snapshot()
    ids = {"runtime": 2, "debugger": 3}
    if event == "terminate":
        assert router.stop(receiver)
    else:
        router.current_service = None
        router.current_task_role = Role[event.upper()]
        router.current_task_id = ids[event]
        assert router.lookup(uri) == ("COMPLETED", channel)
        assert router.send(channel, IPCMessage())[0] == "COMPLETED"
    after = snapshot()
    state = "ready" if receiver in router._ready else None
    router.current_service, router.current_task_role = receiver, Role.CORE_SERVICE
    if event == "terminate":
        try:
            router.receive()
        except PermissionError as error:
            assert error.args == ("ERR_PERMISSION_DENIED",)
        else:
            raise AssertionError("Terminated receiver kept its binding")
        message = None
    else:
        message = router.receive()
    delivered = (
        None if message is None else next(k for k, v in ids.items() if message.sender_id == v)
    )
    return {
        "event": event,
        "before": before,
        "wakes": wakes,
        "after": after,
        "state": state,
        "delivered": delivered,
    }


def export_select() -> None:
    model = build_model(guards=True)
    prop = next(p for p in properties() if p["name"] == "select_detaches_receiver")
    if not model.S0.issubset(modelcheck(model, prop["formula"])):
        raise ValueError(prop["name"])
    reachable = set(model.S0)
    todo = list(reachable)
    while todo:
        for target in model.next(todo.pop()):
            if target not in reachable:
                reachable.add(target)
                todo.append(target)
    waits = [s for s in reachable if "select_wait" in model.labels(s)]
    if len(waits) != 1:
        raise ValueError("expected one reachable select_wait")
    branches = [sorted(model.labels(s)) for s in model.next(waits[0])]
    observations = [observe(event) for event in ("terminate", "runtime", "debugger")]
    print(
        json.dumps({"property": prop["name"], "branches": sorted(branches), "python": observations})
    )


if __name__ == "__main__":
    export_select()
