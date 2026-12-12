"""Exercise subprocess coverage setup and warning-only summary reporting."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "report_pysim_coverage.py"


def test_prepare_and_report_detects_zero_executed_product_functions(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    product_dir = repo / "experiments" / "pysim" / "tier1_core"
    product_dir.mkdir(parents=True)
    mod_path = product_dir / "sample.py"
    mod_path.write_text(
        """
from abc import ABC, abstractmethod
from typing import Protocol


class Proto(Protocol):
    def proto_stub(self) -> int:
        ...


class AbstractBase(ABC):
    @abstractmethod
    def abstract_stub(self) -> int:
        return 0


def executed_outer(x: int) -> int:
    def unused_inner(y: int) -> int:
        z = y + 1
        return z

    if x > 0:
        return x + 1
    return 0


def never_called(a: int) -> int:
    b = a + 10
    return b
""",
        encoding="utf-8",
    )

    hook_dir = tmp_path / "cov_hook"
    subprocess.run(
        [sys.executable, str(SCRIPT), "prepare", "--dir", str(hook_dir), "--root", str(repo)],
        check=True,
    )

    env = os.environ.copy()
    env["COVERAGE_PROCESS_START"] = str(hook_dir / "coveragerc")
    env["COVERAGE_CORE"] = "sysmon"
    existing_pp = env.get("PYTHONPATH")
    env["PYTHONPATH"] = f"{hook_dir}{os.pathsep}{repo / 'experiments' / 'pysim'}" + (
        f"{os.pathsep}{existing_pp}" if existing_pp else ""
    )
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from tier1_core.sample import executed_outer; assert executed_outer(2) == 3",
        ],
        env=env,
        cwd=repo,
        check=True,
    )

    summary_file = tmp_path / "summary.md"
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "report",
            "--dir",
            str(hook_dir),
            "--root",
            str(repo),
            "--summary-file",
            str(summary_file),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    summary = summary_file.read_text(encoding="utf-8")
    assert "PySIM Runtime Coverage Summary (Warning-Only)" in summary
    assert "`never_called`" in summary
    assert "`executed_outer.<locals>.unused_inner`" in summary
    assert "`executed_outer`" not in summary
    assert "`Proto.proto_stub`" not in summary
    assert "`AbstractBase.abstract_stub`" not in summary


def test_report_without_data_warns_and_exits_zero(tmp_path: Path) -> None:
    hook_dir = tmp_path / "empty_hook"
    summary_file = tmp_path / "summary.md"
    subprocess.run(
        [sys.executable, str(SCRIPT), "prepare", "--dir", str(hook_dir), "--root", str(tmp_path)],
        check=True,
    )
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            "report",
            "--dir",
            str(hook_dir),
            "--root",
            str(tmp_path),
            "--summary-file",
            str(summary_file),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert "::warning::" in result.stdout
    assert "::warning::" in summary_file.read_text(encoding="utf-8")
