"""Runner for pyModelChecking models under experiments/model_checking/models."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from typing import Literal, Protocol, TypedDict

from pyModelChecking import Kripke
from pyModelChecking.CTL import Formula as CTLFormula
from pyModelChecking.CTL import modelcheck as ctl_modelcheck
from pyModelChecking.LTL import Formula as LTLFormula
from pyModelChecking.LTL import modelcheck as ltl_modelcheck


class PropertyDescriptor(TypedDict):
    name: str
    kind: Literal["safety", "liveness", "reachability"]
    logic: Literal["CTL", "LTL"]
    formula: CTLFormula | LTLFormula
    violation: CTLFormula | LTLFormula
    expect: bool


class ModelModule(Protocol):
    BACKS: list[str]

    def build_model(self, *, guards: bool = True) -> Kripke: ...

    def properties(self) -> list[PropertyDescriptor]: ...


def _discover_models(models_dir: Path) -> list[Path]:
    return sorted(path for path in models_dir.glob("*_model.py") if not path.name.startswith("_"))


def _check_property(model: Kripke, unguarded: Kripke, prop: PropertyDescriptor) -> None:
    checker = ctl_modelcheck if prop["logic"] == "CTL" else ltl_modelcheck
    sat = set(checker(model, prop["formula"]))
    holds = set(model.S0).issubset(sat)
    assert holds == prop["expect"], f"{prop['name']}: expected {prop['expect']}, got {holds}"

    if prop["expect"]:
        reachable_unguarded = set(unguarded.get_reachable_set_from(set(unguarded.S0)))
        bad = set(checker(unguarded, prop["violation"])) & reachable_unguarded
        assert bad, f"{prop['name']}: violation unreachable when guards=False"


def run_all(models_dir: Path | None = None) -> int:
    target_dir = (
        models_dir if models_dir is not None else Path(__file__).resolve().parent / "models"
    )
    model_paths = _discover_models(target_dir)
    for model_path in model_paths:
        spec = importlib.util.spec_from_file_location(model_path.stem, str(model_path))
        assert spec is not None and spec.loader is not None, f"Failed to load spec: {model_path}"
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        guarded_fn = module.build_model
        model: Kripke = guarded_fn(guards=True)
        unguarded: Kripke = guarded_fn(guards=False)
        props: list[PropertyDescriptor] = module.properties()
        for prop in props:
            _check_property(model, unguarded, prop)
    print(f"model_checking runner: verified {len(model_paths)} model(s)")
    return 0


def main() -> int:
    return run_all()


if __name__ == "__main__":
    sys.exit(main())
