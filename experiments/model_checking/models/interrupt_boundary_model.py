"""
experiments/model_checking/models/interrupt_boundary_model.py
pyModelChecking による物理割り込み境界・FIFO 投函・スケジューラ復帰の形式検証
（証明・変異検査対応）モデル
"""

from pyModelChecking import Kripke
from pyModelChecking.CTL import AF, AG, EX, And, AtomicProposition, Imply, Not

BACKS = [
    "components/tier3_platform/platform_driver.md",
]


def build_model(*, guards: bool = True) -> Kripke:
    """
    ISR がタスク状態を直接変更せず、固定長 FIFO とスケジューラ境界を経由する
    割り込み通知経路の保護証明・変異検査対応モデル。
    - s_idle: 割り込み待機中
    - s_isr_capture: ISR が固定 5 ワードの interrupt-event を構成中
    - s_fifo_enqueued: interrupt-event を固定長 FIFO へ投函済み
    - s_scheduler_boundary: スケジューラが通常の協調境界で FIFO をドレイン中
    - s_scheduler_boundary_deferred: 別の協調境界経路で FIFO をドレイン中
    - s_task_ready: FIFO のイベントによりタスクを READY として観測可能
    - s_isr_direct_ready: 違反状態（ISR がタスク状態を直接 READY に変更）
    - s_fifo_stalled: 違反状態（FIFO 投函後にスケジューラ境界へ復帰しない）
    """
    S = [
        "s_idle",
        "s_isr_capture",
        "s_fifo_enqueued",
        "s_scheduler_boundary",
        "s_scheduler_boundary_deferred",
        "s_fifo_full",
        "s_handoff_rejected",
        "s_recorded",
        "s_task_ready",
        "s_task_read",
        "s_unread_exit",
        "s_isr_direct_ready",
        "s_fifo_stalled",
        "s_held",
        "s_held_with_waiter",
        "s_held_and_ready",
        "s_replacing_pair",
        "s_replaced",
        "s_stale_delivery",
        "s_masked_active",
        "s_quiescent",
        "s_shutdown",
    ]
    S0 = {"s_idle"}
    R = [
        # 物理割り込み受付から固定長 FIFO 投函まで
        ("s_idle", "s_isr_capture"),
        # After the final service exits, masking prevents new ISR entries.
        # An ISR already running must return before kernel reclamation.
        ("s_idle", "s_quiescent"),
        ("s_isr_capture", "s_masked_active"),
        ("s_masked_active", "s_quiescent"),
        ("s_quiescent", "s_shutdown"),
        ("s_shutdown", "s_shutdown"),
        ("s_isr_capture", "s_fifo_enqueued"),
        # スケジューラの協調境界で FIFO をドレインして READY へ反映
        # スケジューラの2つの合法な境界経路をモデル化する。
        # どちらも同じ協調境界契約を満たし、一本道モデル化を避ける。
        ("s_fifo_enqueued", "s_scheduler_boundary"),
        ("s_fifo_enqueued", "s_scheduler_boundary_deferred"),
        ("s_scheduler_boundary", "s_task_ready"),
        # Two records for one waiter. At commit the first occupies its TCB,
        # the second belongs to the retiring guest.
        ("s_scheduler_boundary", "s_replacing_pair"),
        ("s_replacing_pair", "s_replaced"),
        ("s_replaced", "s_task_ready"),
        ("s_stale_delivery", "s_task_ready"),
        # A held record need never be recovered. An admitted task IRQ behind
        # it must still wake its waiter at the classification boundary.
        ("s_scheduler_boundary", "s_held"),
        ("s_held", "s_held"),
        ("s_held", "s_held_with_waiter"),
        ("s_held", "s_idle"),
        ("s_held_with_waiter", "s_held_and_ready"),
        ("s_held_and_ready", "s_held"),
        ("s_scheduler_boundary_deferred", "s_task_ready"),
        ("s_task_ready", "s_task_read"),
        ("s_task_read", "s_idle"),
        ("s_task_ready", "s_unread_exit"),
        ("s_unread_exit", "s_recorded"),
        ("s_isr_capture", "s_fifo_full"),
        ("s_scheduler_boundary", "s_handoff_rejected"),
        ("s_scheduler_boundary_deferred", "s_handoff_rejected"),
        ("s_fifo_full", "s_recorded"),
        ("s_handoff_rejected", "s_recorded"),
        ("s_recorded", "s_idle"),
        # 違反状態の自己ループ
        ("s_isr_direct_ready", "s_isr_direct_ready"),
        ("s_fifo_stalled", "s_fifo_stalled"),
    ]
    if not guards:
        R.append(("s_masked_active", "s_shutdown"))
        R.append(("s_shutdown", "s_isr_capture"))
        R.append(("s_replacing_pair", "s_stale_delivery"))
        R.append(("s_held_with_waiter", "s_held"))
        R.append(("s_unread_exit", "s_idle"))
        R.extend([("s_fifo_full", "s_idle"), ("s_handoff_rejected", "s_idle")])
        # ガード無効時（変異検査）:
        # 1. ISR からタスク状態を直接変更すると、FIFO を経由しない READY 遷移が発生
        R = [*R, ("s_isr_capture", "s_isr_direct_ready")]
        # 2. FIFO 投函後のスケジューラ境界復帰を怠ると、イベント処理が永久に停滞
        R = [*R, ("s_fifo_enqueued", "s_fifo_stalled")]

    L = {
        "s_idle": {"interrupt_idle"},
        "s_masked_active": {"masked", "isr_running"},
        "s_quiescent": {"masked", "quiescent"},
        "s_shutdown": {"shutdown"},
        "s_held": {"guest_held"},
        "s_held_with_waiter": {"scheduler_boundary", "guest_held", "later_waiter"},
        "s_held_and_ready": {"guest_held", "task_ready"},
        "s_isr_capture": {"isr_running", "event_constructing"},
        "s_fifo_enqueued": {"event_queued", "interrupt_pending"},
        "s_scheduler_boundary": {"scheduler_boundary", "fifo_draining"},
        "s_scheduler_boundary_deferred": {"scheduler_boundary", "fifo_draining"},
        "s_fifo_full": {"delivery_lost"},
        "s_handoff_rejected": {"delivery_lost"},
        "s_recorded": {"loss_recorded"},
        "s_task_ready": {"task_ready", "tcb_pending"},
        "s_replacing_pair": {"replacing_pair"},
        "s_replaced": {"tcb_pending", "loss_recorded"},
        "s_stale_delivery": {"tcb_pending", "old_irq_to_new_guest"},
        "s_task_read": {"task_acquired"},
        "s_unread_exit": {"delivery_lost", "unread_exit"},
        "s_isr_direct_ready": {"isr_direct_task_update"},
        "s_fifo_stalled": {"event_queued", "interrupt_pending", "fifo_stalled"},
    }
    return Kripke(S=S, S0=S0, R=R, L=L)


def properties():
    shutdown = AtomicProposition("shutdown")
    premature_stop = And(Not(shutdown), Not(AtomicProposition("quiescent")), EX(shutdown))
    reopened = And(shutdown, EX(Not(shutdown)))
    bad_direct_update = AtomicProposition("isr_direct_task_update")
    event_queued = AtomicProposition("event_queued")
    scheduler_boundary = AtomicProposition("scheduler_boundary")
    bad_loss = And(AtomicProposition("delivery_lost"), EX(Not(AtomicProposition("loss_recorded"))))
    unrecorded_exit = And(
        AtomicProposition("unread_exit"), EX(Not(AtomicProposition("loss_recorded")))
    )
    bad_replacement = And(
        AtomicProposition("replacing_pair"),
        EX(
            Not(
                And(
                    AtomicProposition("tcb_pending"),
                    AtomicProposition("loss_recorded"),
                    Not(AtomicProposition("old_irq_to_new_guest")),
                )
            )
        ),
    )
    bypass_failure = And(
        AtomicProposition("later_waiter"),
        EX(Not(And(AtomicProposition("guest_held"), AtomicProposition("task_ready")))),
    )
    return [
        {
            "name": "shutdown_requires_quiescence",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(premature_stop)),
            "violation": premature_stop,
            "expect": True,
        },
        {
            "name": "shutdown_is_terminal",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(reopened)),
            "violation": reopened,
            "expect": True,
        },
        {
            "name": "replacement_consumes_waiter_once",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(bad_replacement)),
            "violation": bad_replacement,
            "expect": True,
        },
        {
            "name": "unread_exit_recorded",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(unrecorded_exit)),
            "violation": unrecorded_exit,
            "expect": True,
        },
        {
            "name": "held_guest_allows_waiter",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(bypass_failure)),
            "violation": bypass_failure,
            "expect": True,
        },
        {
            "name": "delivery_loss_recorded",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(bad_loss)),
            "violation": bad_loss,
            "expect": True,
        },
        {
            "name": "isr_does_not_update_task_state_directly",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(bad_direct_update)),
            "violation": bad_direct_update,
            "expect": True,  # ISR は固定長 FIFO への投函以外のタスク状態変更を行わない
        },
        {
            "name": "interrupt_event_reaches_scheduler_boundary",
            "kind": "liveness",
            "logic": "CTL",
            "formula": AG(Imply(event_queued, AF(scheduler_boundary))),
            "violation": AtomicProposition("fifo_stalled"),
            "expect": True,  # 投函済みイベントは必ず協調境界でドレインされる
        },
    ]


if __name__ == "__main__":
    from pyModelChecking.CTL import modelcheck

    print("=== Formal Verification: Interrupt Boundary Model (guards=True) ===")
    km = build_model(guards=True)
    for prop in properties():
        res = modelcheck(km, prop["formula"])
        passed = km.S0.issubset(res)
        assert passed == prop["expect"], f"Proof failed for {prop['name']}"
        print(f"[PASS] {prop['name']} (guards=True)")

    print("=== Mutation Testing: Interrupt Boundary Model (guards=False) ===")
    km_mut = build_model(guards=False)
    for prop in properties():
        res = modelcheck(km_mut, prop["formula"])
        passed = km_mut.S0.issubset(res)
        assert not passed, (
            f"Mutation check failed: {prop['name']} was not refuted under guards=False!"
        )
        print(f"[PASS] {prop['name']} mutation rejected (guards=False)")
