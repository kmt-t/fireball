"""Compare executable CTL with the COOS test specification and exercise vacuity controls."""

import re
from pathlib import Path

from pyModelChecking import Kripke
from pyModelChecking.CTL import modelcheck

from .models.coos_channel_model import properties


def check_spec(text: str) -> None:
    expected = {p["name"]: str(p["formula"]) for p in properties()}
    rows = [line.split("|") for line in text.splitlines() if line.startswith("| FORMAL-COOS-")]
    seen: set[str] = set()
    for row in rows:
        match = re.fullmatch(r"`([a-z_0-9]+)`<br>`([^`]+)`", row[3].strip())
        if match is None:
            raise ValueError(f"{row[1]} expected property name and CTL formula")
        name, formula = match.groups()
        if name in seen or name not in expected or expected[name] != formula:
            raise ValueError(f"{row[1]} {name} expected {expected.get(name)}, got {formula}")
        seen.add(name)
    if seen != expected.keys():
        raise ValueError(f"COOS specification missing {expected.keys() - seen}")


def check_controls() -> None:
    formulas = {p["name"]: p["formula"] for p in properties()}
    idle = Kripke(S=[0], S0=[0], R=[(0, 0)], L={0: set()})
    progress = formulas["ready_peer_runs_while_another_task_waits_for_time"]
    if idle.S0.issubset(modelcheck(idle, progress)):
        raise ValueError("peer progress accepted an unreachable pending state")
    early = Kripke(
        S=[0, 1], S0=[0], R=[(0, 1), (1, 1)], L={0: {"timer_waiting"}, 1: {"timer_wait_resumed"}}
    )
    live = formulas["timed_wait_eventually_resumes"]
    safe = formulas["timer_resume_requires_expiry"]
    if not early.S0.issubset(modelcheck(early, live)) or early.S0.issubset(modelcheck(early, safe)):
        raise ValueError("early wake must satisfy progress and violate safety")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    check_spec((root / "docs/qa/tier1_core/os_coos_test_spec.md").read_text(encoding="utf-8"))
    check_controls()
    print(f"COOS: {len(properties())} CTL declarations matched, 2 negative controls passed")
