"""Exercise dead-override and AST-isomorphic function checks via CLI."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "check_dead_paths.py"


def _write_pysim_file(root: Path, rel_path: str, content: str) -> Path:
    path = root / "experiments" / "pysim" / rel_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def _run_gate(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )


def test_dead_override_catches_uninstantiated_base_and_transitive_private(
    tmp_path: Path,
) -> None:
    _write_pysim_file(
        tmp_path,
        "tier2_runtime/interpreter/interpreter.py",
        """
class _NativeInterpreterBase:
    @classmethod
    def with_module_allocator(cls, cap: int) -> "_NativeInterpreterBase":
        return cls(cap)

    def __init__(self, cap: int) -> None:
        self.cap = cap

    def call(self) -> int:
        return self._enter_or_resolve_call()

    def step(self) -> int:
        return self._step_active_instruction()

    def _step_active_instruction(self) -> int:
        return 1

    def _enter_or_resolve_call(self) -> int:
        return 2


class NativeInterpreter(_NativeInterpreterBase):
    @classmethod
    def with_module_allocator(cls, cap: int) -> "NativeInterpreter":
        return cls(cap + 1)

    def call(self) -> int:
        return self._enter_or_resolve_call()

    def step(self) -> int:
        return 3
""",
    )
    _write_pysim_file(
        tmp_path,
        "system.py",
        """
from tier2_runtime.interpreter.interpreter import NativeInterpreter

def build() -> NativeInterpreter:
    return NativeInterpreter.with_module_allocator(4)
""",
    )

    result = _run_gate(tmp_path)
    assert result.returncode == 1
    assert "[DEAD_OVERRIDE]" in result.stdout
    assert "_NativeInterpreterBase.with_module_allocator" in result.stdout
    assert "_NativeInterpreterBase.call" in result.stdout
    assert "_NativeInterpreterBase.step" in result.stdout
    assert "_NativeInterpreterBase._step_active_instruction" in result.stdout
    assert "_enter_or_resolve_call" not in result.stdout


def test_dead_override_allows_super_direct_instantiation_protocol_abc_and_leaf(
    tmp_path: Path,
) -> None:
    _write_pysim_file(
        tmp_path,
        "tier2_runtime/samples.py",
        """
from abc import ABC, abstractmethod
from typing import Protocol


class Proto(Protocol):
    def handle(self) -> int:
        return 0


class ProtoImpl(Proto):
    def handle(self) -> int:
        return 1


class AbstractDriver(ABC):
    @abstractmethod
    def run(self) -> int:
        return 0


class ConcreteDriver(AbstractDriver):
    def run(self) -> int:
        return 2


class DirectBase:
    def act(self) -> int:
        return 1


class DirectSub(DirectBase):
    def act(self) -> int:
        return 2


class SuperBase:
    def step(self) -> int:
        return 1


class SuperSub(SuperBase):
    def step(self) -> int:
        return super().step() + 1


class PartialBase:
    def poke(self) -> int:
        return 1


class OverridingSub(PartialBase):
    def poke(self) -> int:
        return 2


class InheritingSub(PartialBase):
    pass


def make() -> DirectBase:
    return DirectBase()
""",
    )

    result = _run_gate(tmp_path)
    assert result.returncode == 0, result.stdout


def test_isomorphic_functions_flags_four_or_more_handlers_from_3a775bea_pattern(
    tmp_path: Path,
) -> None:
    _write_pysim_file(
        tmp_path,
        "tier2_runtime/interpreter/handlers.py",
        """
def _h_i32_add(ctx, ip: int, sp: int) -> tuple[int, int]:
    rhs = ctx.stack[sp - 1]
    lhs = ctx.stack[sp - 2]
    ctx.stack[sp - 2] = (lhs + rhs) & 0xFFFFFFFF
    return ip + 1, sp - 1


def _h_i32_sub(ctx, ip: int, sp: int) -> tuple[int, int]:
    rhs = ctx.stack[sp - 1]
    lhs = ctx.stack[sp - 2]
    ctx.stack[sp - 2] = (lhs - rhs) & 0xFFFFFFFF
    return ip + 1, sp - 1


def _h_i32_mul(ctx, ip: int, sp: int) -> tuple[int, int]:
    rhs = ctx.stack[sp - 1]
    lhs = ctx.stack[sp - 2]
    ctx.stack[sp - 2] = (lhs * rhs) & 0xFFFFFFFF
    return ip + 1, sp - 1


def _h_i32_and(ctx, ip: int, sp: int) -> tuple[int, int]:
    rhs = ctx.stack[sp - 1]
    lhs = ctx.stack[sp - 2]
    ctx.stack[sp - 2] = (lhs & rhs) & 0xFFFFFFFF
    return ip + 1, sp - 1
""",
    )

    result = _run_gate(tmp_path)
    assert result.returncode == 1
    assert "[ISOMORPHIC_FUNCS] 4 AST-isomorphic functions (>= 4 stmts)" in result.stdout
    for fn_name in ("_h_i32_add", "_h_i32_sub", "_h_i32_mul", "_h_i32_and"):
        assert fn_name in result.stdout


def test_isomorphic_threshold_allows_three_functions_or_three_statements_plus_docstring(
    tmp_path: Path,
) -> None:
    _write_pysim_file(
        tmp_path,
        "tier1_core/ok.py",
        """
def f1(x: int) -> int:
    a = x + 1
    b = a + 2
    c = b + 3
    return c


def f2(x: int) -> int:
    a = x + 4
    b = a + 5
    c = b + 6
    return c


def f3(x: int) -> int:
    a = x + 7
    b = a + 8
    c = b + 9
    return c


def s1(x: int) -> int:
    \"\"\"Docstring does not count toward body statement limit.\"\"\"
    a = x + 1
    b = a * 2
    return b


def s2(x: int) -> int:
    \"\"\"Docstring does not count toward body statement limit.\"\"\"
    a = x + 2
    b = a * 3
    return b


def s3(x: int) -> int:
    \"\"\"Docstring does not count toward body statement limit.\"\"\"
    a = x + 3
    b = a * 4
    return b


def s4(x: int) -> int:
    \"\"\"Docstring does not count toward body statement limit.\"\"\"
    a = x + 4
    b = a * 5
    return b
""",
    )

    result = _run_gate(tmp_path)
    assert result.returncode == 0, result.stdout


def test_qa_and_benchmarks_are_excluded_from_scan(tmp_path: Path) -> None:
    _write_pysim_file(tmp_path, "system.py", "READY = True\n")
    _write_pysim_file(
        tmp_path,
        "qa/test_helpers.py",
        """
class Base:
    def f(self) -> int:
        return 1


class Sub(Base):
    def f(self) -> int:
        return 2
""",
    )
    _write_pysim_file(
        tmp_path,
        "benchmarks/bench_helpers.py",
        """
def b1(x):
    a = x + 1
    b = a + 2
    c = b + 3
    return c

def b2(x):
    a = x + 2
    b = a + 3
    c = b + 4
    return c

def b3(x):
    a = x + 3
    b = a + 4
    c = b + 5
    return c

def b4(x):
    a = x + 4
    b = a + 5
    c = b + 6
    return c
""",
    )

    result = _run_gate(tmp_path)
    assert result.returncode == 0, result.stdout


def test_dead_paths_rejects_empty_inventory(tmp_path: Path) -> None:
    result = _run_gate(tmp_path)
    assert result.returncode == 1
    assert "inventory is empty" in result.stdout
