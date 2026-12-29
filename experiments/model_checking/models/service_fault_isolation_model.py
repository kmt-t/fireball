"""Service startup, individual stops and one failure episode with a healthy peer.

Both services can be the subject. The finite policy samples immediate stop
and one delayed restart followed by stop on initialization failure. Delivery,
cleanup, timer progress and startup completion are explicit progress assumptions.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from pyModelChecking import Kripke
from pyModelChecking.CTL import AF, AG, AX, And, AtomicProposition, Imply, Not, Or, modelcheck

if TYPE_CHECKING:
    from experiments.model_checking.runner import PropertyDescriptor

BACKS = ["components/tier1_interface/system_service.md"]


def build_model(*, guards: bool = True) -> Kripke:
    labels: dict[str, set[str]] = {"running": {"peer_ok"}}
    edges: list[tuple[str, str]] = []
    for target in ("a", "b"):

        def state(phase: str, *facts: str, service: str = target) -> str:
            key = f"{service}_{phase}"
            labels[key] = {phase, "peer_ok", *facts}
            return key

        crash = state("crash", "old_loan", "failed_request")
        cleanup = state("cleanup", "old_loan", "failed_request")
        cleaned = state("cleanup_returned")
        started = state("start_returned")
        decide = state("decide")
        wait = state("waiting")
        due = state("due")
        loaded = state("loaded")
        start = state("starting")
        failed = state("init_failed")
        ready = state("ready", "new_task", "initialized")
        absent = state("absent")
        handling = state("handling", "new_task", "pending_ipc")
        delayed = state("stale_notice", "new_task", "pending_ipc")
        # These nodes are observations of the manager and IPC ledger.
        normal = state("outer", "running", "pending_ipc", "user_live", "provider_live")
        nested = state("nested", "running", "pending_ipc", "user_live", "provider_live")
        replied = state("inner_reply", "running", "pending_ipc", "user_live", "provider_live")
        drained = state("drained")
        cancelled = state("cancelled")
        reclaim = state("reclaim")
        edges.extend(
            [
                ("running", crash),
                ("running", normal),
                (normal, normal),  # No unconditional peer progress.
                ("running", reclaim),  # exit wins the race with submission
                (normal, nested),
                (nested, nested),
                (nested, replied),
                (replied, drained),
                (normal, drained),
                (normal, cancelled),
                (drained, reclaim),
                (cancelled, reclaim),
                (reclaim, absent),
                (crash, cleanup),
                (cleanup, cleaned),
                (cleaned, decide),
                (decide, wait),
                (decide, absent),
                (wait, due),
                (due, loaded),
                (loaded, start),
                (loaded, absent),  # unload before startup
                (due, absent),  # failed reload
                (start, started),
                (started, ready),
                (started, failed),
                (failed, absent),
                (ready, ready),
                (ready, handling),
                (handling, delayed),
                (delayed, handling),  # repeated old notifications
                (handling, ready),
                (absent, absent),
            ]
        )
        # Stop a provider and an unrelated idle service in the same pass.
        # The current user may still need the provider for an unbounded time.
        local = state("local_stop", "user_live", "provider_live", "unrelated_live")
        held_user = state("held_user", "user_live", "provider_live", "provider_stopping")
        edges.extend(
            [
                ("running", local),
                (local, held_user),
                (held_user, held_user),
                (held_user, reclaim),
            ]
        )
        if not guards:
            blocked = state("unrelated_blocked", "user_live", "provider_live", "unrelated_live")
            extra = state("new_user", "user_live", "provider_live")
            edges.extend(
                [
                    (local, blocked),
                    (blocked, held_user),
                    (held_user, extra),
                    (extra, held_user),
                    (loaded, ready),
                ]
            )
        # A stop requested inside the call is visible before its return.
        # A failed start must still release its candidate before the provider.
        for origin, phase, returned in (
            (crash, "cleanup", "cleanup_returned"),
            (loaded, "starting", "start_returned"),
        ):
            held = state(f"stop_{phase}", phase, "stop_in_call", "user_live", "provider_live")
            done = state(f"stop_{returned}", returned, "user_live", "provider_live")
            edges.extend([(origin, held), (held, done), (done, reclaim)])
            if not guards:
                lost = state(f"lost_{phase}", phase, "stop_in_call", "user_live")
                edges.extend([(origin, lost), (lost, done)])
        if not guards:
            # Remove each boundary independently as a possible execution.
            missing = state("provider_gone", "user_live", "pending_ipc")
            premature = state("premature", "reclaim", "pending_ipc")
            replay = state("replayed", "ready", "new_task", "initialized", "failed_request")
            broken = state("peer_lost")
            labels[broken].remove("peer_ok")
            early = state("published", "ready", "old_loan")
            edges.extend(
                [
                    (delayed, cleanup),  # name-only lookup targets the replacement
                    (normal, missing),
                    (missing, cancelled),
                    (normal, premature),
                    (premature, absent),
                    (cleanup, decide),
                    (start, ready),
                    (start, replay),
                    (replay, replay),
                    (crash, broken),
                    (broken, absent),
                    (cleanup, cleanup),
                    (cleanup, early),
                    (early, early),
                    (wait, start),
                    (absent, start),
                ]
            )
    return Kripke(S=list(labels), S0={"running"}, R=edges, L=labels)


def properties() -> list[PropertyDescriptor]:
    atom = AtomicProposition
    ready = atom("ready")
    absent = atom("absent")
    safe = {
        "restart_never_replays_failed_request": Not(And(ready, atom("failed_request"))),
        "crash_does_not_propagate": atom("peer_ok"),
        "publish_after_cleanup_and_start": Imply(
            ready, And(Not(atom("old_loan")), atom("new_task"), atom("initialized"))
        ),
        "stale_notice_preserves_request": Imply(
            atom("stale_notice"), AX(And(atom("new_task"), atom("pending_ipc")))
        ),
        "shutdown_retains_provider": Imply(
            atom("stop_in_call"), And(atom("provider_live"), AX(atom("provider_live")))
        ),
        "load_requires_start_before_publication": Imply(
            atom("loaded"), AX(Or(atom("starting"), absent))
        ),
        "individual_stop_releases_unrelated": Imply(
            atom("local_stop"), AX(And(atom("provider_live"), Not(atom("unrelated_live"))))
        ),
        "stopping_provider_refuses_new_user": Imply(
            atom("provider_stopping"), AX(Not(atom("new_user")))
        ),
        "dependency_outlives_user": Imply(atom("user_live"), atom("provider_live")),
        "normal_stop_drains_ipc": Imply(Or(atom("reclaim"), absent), Not(atom("pending_ipc"))),
        "supervisor_waits_for_return": And(
            Imply(atom("cleanup"), AX(atom("cleanup_returned"))),
            Imply(atom("starting"), AX(atom("start_returned"))),
        ),
        "wait_for_deadline": Imply(atom("waiting"), AX(atom("due"))),
        "no_automatic_start_after_stop": Imply(absent, AX(absent)),
    }
    props: list[PropertyDescriptor] = [
        {
            "name": name,
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(rule),
            "violation": Not(rule),
            "expect": True,
        }
        for name, rule in safe.items()
    ]
    resolution = Imply(atom("crash"), AF(Or(ready, absent)))
    props.append(
        {
            "name": "fault_reaches_ready_or_absent",
            "kind": "liveness",
            "logic": "CTL",
            "formula": AG(resolution),
            "violation": Not(resolution),
            "expect": True,
        }
    )
    return props


if __name__ == "__main__":
    for guarded in (True, False):
        model = build_model(guards=guarded)
        for prop in properties():
            holds = model.S0.issubset(modelcheck(model, prop["formula"]))
            assert holds == guarded, prop["name"]
            print(f"[PASS] {prop['name']} guards={guarded}")
