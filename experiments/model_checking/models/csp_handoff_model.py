"""
experiments/model_checking/models/csp_handoff_model.py
pyModelChecking による IPC CSP チャネル所有権移譲、事前検証（Preflight Check）、
および二重所有不在の形式検証（証明・変異検査対応）モデル
"""

from pyModelChecking import Kripke
from pyModelChecking.CTL import AG, EX, And, AtomicProposition, Not, Or

BACKS = ["components/tier1_interface/ipc_router.md"]


def build_model(*, guards: bool = True) -> Kripke:
    """
    CSP チャネル所有権移譲モデル（Revoke/Rendezvous/Grant による二重所有防止と
    単一待機者制約、および事前検証拒否時の所有権保全の証明・変異検査対応）。
    - s_sender_holds: 送信者が所有 (sender_owns)
    - s_preflight_check: GOTCHA-IPCR-02: RBAC/URI 事前検証中 (sender_owns)
    - s_preflight_rejected: 事前検証拒否、送信元が所有権を完全保持して終了 (sender_owns)
    - s_in_flight: Revoke 済み・チャネル上でランデブーを試みる (in_flight)
    - s_awaiting_peer: 受信者がまだ到達しておらずブロック中 (in_flight)
    - s_receiver_holds: 受信者が要求メッセージの所有権取得 (receiver_owns)
    - s_awaiting_reply: 受信者が処理中、送信者は応答待ち
    - s_reply_in_flight: 応答コード付き同一メッセージを送信元へ返却中
    - s_both_owns: 違反状態（二重所有の競合状態）
    - s_orphaned: 違反状態（単一待機者制約が破られ、ブロック中のメッセージが上書き迷子）
    - s_preflight_leak: 違反状態（検証前に先に Revoke してしまい、検証拒否時に in-flight のままリーク）
    """
    S = [
        "s_sender_holds",
        "s_preflight_check",
        "s_preflight_rejected",
        "s_in_flight",
        "s_awaiting_peer",
        "s_receiver_holds",
        "s_awaiting_reply",
        "s_reply_in_flight",
        "s_returned",
        "s_sender_unblocked_early",
        "s_both_owns",
        "s_orphaned",
        "s_preflight_leak",
    ]
    S0 = {"s_sender_holds"}
    R = [
        # 正常フロー: 送信要求 ➔ まず事前検証（Preflight Check）
        ("s_sender_holds", "s_preflight_check"),
        # GOTCHA-IPCR-02: 事前検証失敗時は所有権を維持したまま終了
        ("s_preflight_check", "s_preflight_rejected"),
        ("s_preflight_rejected", "s_sender_holds"),
        # 事前検証パス ➔ Revoke して in_flight へ
        ("s_preflight_check", "s_in_flight"),
        # channel_send 分岐1: 受信者が既に待機していれば即座にランデブー成立
        ("s_sender_holds", "s_select"),
        ("s_mailbox", "s_receiver_holds"),
        ("s_mailbox", "s_other_channel"),
        ("s_other_channel", "s_mailbox"),
        # channel_send 分岐2: まだ受信者が到達しておらずブロック
        ("s_in_flight", "s_awaiting_peer"),
        # 相手タスクが到達しない実行も許す。CSP単独では進行性を保証しない。
        ("s_awaiting_peer", "s_awaiting_peer"),
        # ブロック中の送信者に受信者が到達して Grant
        ("s_awaiting_peer", "s_receiver_holds"),
        # 受信者は応答コードを設定するまで要求を保持する
        ("s_receiver_holds", "s_awaiting_reply"),
        ("s_awaiting_reply", "s_awaiting_reply"),
        # 応答ランデブー後にだけ送信元へ所有権を戻す
        ("s_awaiting_reply", "s_reply_in_flight"),
        ("s_reply_in_flight", "s_returned"),
        ("s_returned", "s_sender_holds"),
        # 違反状態の自己ループ
        ("s_both_owns", "s_both_owns"),
        ("s_orphaned", "s_orphaned"),
        ("s_preflight_leak", "s_preflight_leak"),
        ("s_sender_unblocked_early", "s_sender_unblocked_early"),
    ]
    # 同じ数値 ID の再登録を含め、終了・取消しは正常返信と区別する。
    S.extend(
        [
            "s_mailbox",
            "s_other_channel",
            "s_receiver_exit",
            "s_restored",
            "s_sender_exit",
            "s_reclaimed",
            "s_reused_id",
            "s_released",
        ]
    )
    S.extend(["s_restore_failed", "s_cancel_notice", "s_failure_notice"])
    for waiting in ("s_awaiting_peer", "s_mailbox", "s_receiver_holds", "s_awaiting_reply"):
        R.extend([(waiting, "s_receiver_exit"), (waiting, "s_sender_exit")])
    R.extend(
        [
            ("s_receiver_exit", "s_restored"),
            ("s_receiver_exit", "s_restore_failed"),
            ("s_restored", "s_cancel_notice"),
            ("s_restore_failed", "s_failure_notice"),
            ("s_cancel_notice", "s_sender_holds"),
            ("s_failure_notice", "s_sender_holds"),
            ("s_sender_exit", "s_reclaimed"),
            ("s_reclaimed", "s_reused_id"),
            ("s_reused_id", "s_released"),
            ("s_released", "s_released"),
        ]
    )
    if not guards:
        # A value-equal reply on a different allocation still violates identity.
        S.append("s_substitute")
        R.extend([("s_reply_in_flight", "s_substitute"), ("s_substitute", "s_sender_holds")])
        # ガード無効時（変異検査）:
        # 1. 送信時に Revoke によるアトミック剥奪を行わず直接 Grant すると二重所有
        R = [*R, ("s_sender_holds", "s_both_owns")]
        # 2. GOTCHA-IPCR-01: 待機中チャネルへの二重送信制約を外すとメッセージ迷子
        R = [*R, ("s_awaiting_peer", "s_orphaned")]
        # 3. GOTCHA-IPCR-02: 検証前に先に Revoke してしまうと、検証失敗時にリソースが in-flight でリーク
        R = [*R, ("s_preflight_check", "s_preflight_leak")]
        # 4. 応答待ちを省略すると、応答コード pending のまま送信元へ戻る
        R = [*R, ("s_receiver_holds", "s_sender_unblocked_early")]

        R.extend(
            [
                ("s_other_channel", "s_receiver_holds"),
                ("s_receiver_exit", "s_released"),
                ("s_restored", "s_failure_notice"),
                ("s_restore_failed", "s_cancel_notice"),
                ("s_sender_exit", "s_reused_id"),
                ("s_reused_id", "s_sender_holds"),
            ]
        )

    L = {
        "s_mailbox": {"in_flight", "queued"},
        "s_other_channel": {"in_flight", "wrong_channel"},
        "s_receiver_exit": {"receiver_exit"},
        "s_restored": {"sender_owns", "restored"},
        "s_restore_failed": {"sender_owns", "restore_failed"},
        "s_cancel_notice": {"sender_owns", "cancelled"},
        "s_failure_notice": {"sender_owns", "failure_notice"},
        "s_sender_exit": {"sender_exit"},
        "s_reclaimed": {"released"},
        "s_reused_id": {"reused_id"},
        "s_released": {"released"},
        "s_sender_holds": {"sender_owns"},
        "s_preflight_check": {"sender_owns", "checking"},
        "s_preflight_rejected": {"sender_owns", "rejected"},
        "s_in_flight": {"in_flight"},
        "s_awaiting_peer": {"in_flight"},
        "s_receiver_holds": {"receiver_owns"},
        "s_awaiting_reply": {"receiver_owns", "response_pending"},
        "s_reply_in_flight": {"in_flight", "response_ready"},
        "s_sender_unblocked_early": {"sender_owns", "response_pending", "early_reply"},
        "s_both_owns": {"sender_owns", "receiver_owns"},  # 違反状態
        "s_orphaned": {"in_flight", "leaked"},  # 違反状態
        "s_preflight_leak": {"in_flight", "leaked", "preflight_leaked"},  # 違反状態
    }
    # Choose request object 0 as the representative live allocation.
    for labels in L.values():
        if labels.intersection({"in_flight", "receiver_owns"}):
            labels.add("allocation_0")
    # Two allocation identities, identical response values. Both deliveries
    # are exclusively sender-owned, so ownership alone cannot distinguish them.
    for state, allocation in (("s_returned", 0), ("s_substitute", 1)):
        if state in S:
            L[state] = {"sender_owns", "completed", f"allocation_{allocation}"}
    # One destination, one receiver registration. The winner identifies a sender, not a slot.
    # 終了時は未送信のため取引は生じない。
    S.append("s_select")
    L["s_select"] = {"select_wait", "registered"}
    for winner in (1, 2, 0):
        after = f"s_select_{winner}"
        S.append(after)
        remaining = 0 if guards else 1
        L[after] = {"registered" if remaining else "detached", f"winner_{winner}"}
        if winner:
            L[after].update({"ready", "in_flight", "allocation_0"})
        else:
            L[after].add("terminated")
        R.extend([("s_select", after), (after, "s_mailbox" if winner else "s_sender_holds")])
    # A second authorized sender attempts admission before and after delivery.
    # Its rejection leaves the original transaction in the same phase.
    for phase in ("s_awaiting_peer", "s_awaiting_reply"):
        attempt, outcome = phase + "_attempt", phase + "_outcome"
        S.extend([attempt, outcome])
        L[attempt] = L[phase] | {"contender"}
        L[outcome] = L[phase] | {"busy", "second_sender_owns"}
        R.extend([(phase, attempt), (attempt, outcome), (outcome, phase)])
        if not guards:
            # Removing the guard permits the second sender to revoke and
            # displace the first request before it has completed.
            R.append((attempt, "s_in_flight"))
    return Kripke(S=S, S0=S0, R=R, L=L)


def properties():
    bad = And(AtomicProposition("sender_owns"), AtomicProposition("receiver_owns"))
    orphaned = AtomicProposition("leaked")
    preflight_leaked = AtomicProposition("preflight_leaked")
    sender_replied_before_response = And(
        AtomicProposition("sender_owns"), AtomicProposition("response_pending")
    )

    def requires_next(name, trigger, required):
        violation = And(AtomicProposition(trigger), EX(Not(AtomicProposition(required))))
        return {
            "name": name,
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(violation)),
            "violation": violation,
            "expect": True,
        }

    def contention_violation(phase):
        observed = And(AtomicProposition("contender"), AtomicProposition(phase))
        preserved = And(
            AtomicProposition(phase),
            AtomicProposition("busy"),
            AtomicProposition("second_sender_owns"),
        )
        return And(observed, EX(Not(preserved)))

    lost = Or(contention_violation("in_flight"), contention_violation("response_pending"))
    return [
        {
            "name": "busy_preserves_transaction",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(lost)),
            "violation": lost,
            "expect": True,
        },
        requires_next("reply_returns_same_message", "response_ready", "allocation_0"),
        requires_next("restored_reports_cancellation", "restored", "cancelled"),
        requires_next("conflict_reports_failure", "restore_failed", "failure_notice"),
        requires_next("select_detaches_receiver", "select_wait", "detached"),
        requires_next("wrong_channel_keeps_mailbox", "wrong_channel", "queued"),
        requires_next("receiver_exit_restores_sender", "receiver_exit", "sender_owns"),
        requires_next("sender_exit_reclaims_before_reuse", "sender_exit", "released"),
        requires_next("reused_id_cannot_inherit_grant", "reused_id", "released"),
        {
            "name": "double_ownership_freedom_proof",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(bad)),
            "violation": bad,
            "expect": True,  # Revoke/Grant プロトコルにより二重所有状態は到達不能
        },
        {
            "name": "single_waiter_no_orphaning",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(orphaned)),
            "violation": orphaned,
            "expect": True,  # GOTCHA-IPCR-01: 単一待機者制約により迷子メッセージは発生しない
        },
        {
            "name": "preflight_rejection_preserves_ownership",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(preflight_leaked)),
            "violation": preflight_leaked,
            "expect": True,  # GOTCHA-IPCR-02: 事前検証前にRevokeしてしまうリークは到達不能
        },
        {
            "name": "sender_unblocks_only_after_response",
            "kind": "safety",
            "logic": "CTL",
            "formula": AG(Not(sender_replied_before_response)),
            "violation": sender_replied_before_response,
            "expect": True,
        },
    ]


if __name__ == "__main__":
    from pyModelChecking.CTL import modelcheck

    print("=== Formal Verification: CSP Handoff Model (guards=True) ===")
    km = build_model(guards=True)
    for prop in properties():
        res = modelcheck(km, prop["formula"])
        passed = km.S0.issubset(res)
        assert passed == prop["expect"], f"Property {prop['name']} verification failed!"
        print(f"  [{'PASS' if passed else 'FAIL'}] {prop['name']}")

    print("=== Mutation Testing: CSP Handoff Model (guards=False) ===")
    km_mut = build_model(guards=False)
    for prop in properties():
        res_mut = modelcheck(km_mut, prop["formula"])
        violated = not km_mut.S0.issubset(res_mut)
        assert violated, f"Mutation for {prop['name']} was NOT detected!"
        print(f"  [PASS (Refuted as expected)] {prop['name']}")
