"""Detect dead overridden base-class paths and AST-isomorphic functions in PySIM.

Target scope:
  ``experiments/pysim`` product layers only:
  ``tier1_core``, ``tier1_interface``, ``tier2_runtime``, ``tier3_plugins``,
  ``tier3_platform``, and ``system.py`` (excluding ``qa/`` and ``benchmarks/``).

Checks:
  1. Dead base-class overrides:
     Flags a base-class method ``m`` when the base class has at least one
     subclass, is not directly instantiated, is neither a ``Protocol`` nor an
     ABC, and every subclass path overrides ``m`` without calling ``super().m``
     (or ``Base.m``). Also flags same-class private methods (``_name``)
     referenced solely by those dead methods.
  2. AST-isomorphic function groups:
     Flags groups of 4 or more functions whose bodies have at least 4
     statements (excluding docstring) and match structurally after normalizing
     identifiers, constants, and operator types.
"""

from __future__ import annotations

import argparse
import ast
import collections
from dataclasses import dataclass
from pathlib import Path

PRODUCT_DIRS = (
    "tier1_core",
    "tier1_interface",
    "tier2_runtime",
    "tier3_plugins",
    "tier3_platform",
)
EXCLUDED_PARTS = frozenset({"qa", "benchmarks", "__pycache__"})
MIN_ISOMORPHIC_STATEMENTS = 4
MIN_ISOMORPHIC_GROUP_SIZE = 4

type NormalizedAst = tuple[object, ...] | str | int | float | bool | None


@dataclass(frozen=True, slots=True)
class ClassRecord:
    path: Path
    name: str
    node: ast.ClassDef
    methods: dict[str, ast.FunctionDef | ast.AsyncFunctionDef]
    is_abstract: bool


@dataclass(frozen=True, slots=True)
class FunctionRecord:
    path: Path
    name: str
    lineno: int
    stmt_count: int
    signature: tuple[object, ...]


def collect_target_files(root: Path) -> list[Path]:
    """Collect PySIM product-layer Python files under ``root``."""
    pysim_root = root / "experiments" / "pysim"
    if not pysim_root.is_dir():
        return []
    files: list[Path] = []
    for subdir in PRODUCT_DIRS:
        base = pysim_root / subdir
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*.py")):
            rel_parts = path.relative_to(pysim_root).parts
            if any(part in EXCLUDED_PARTS for part in rel_parts):
                continue
            files.append(path)
    system_py = pysim_root / "system.py"
    if system_py.is_file():
        files.append(system_py)
    return files


def _attr_or_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def _is_protocol_or_abc(cnode: ast.ClassDef) -> bool:
    for base in cnode.bases:
        bname = _attr_or_name(base)
        if bname in ("Protocol", "ABC", "ABCMeta"):
            return True
    for kw in cnode.keywords:
        if kw.arg == "metaclass" and _attr_or_name(kw.value) == "ABCMeta":
            return True
    for stmt in cnode.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in stmt.decorator_list:
                if _attr_or_name(dec) == "abstractmethod":
                    return True
    return False


def _is_private_method_name(name: str) -> bool:
    return name.startswith("_") and not (name.startswith("__") and name.endswith("__"))


def _resolve_import_map(tree: ast.Module) -> dict[str, str]:
    imported: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name == "*":
                    continue
                local = alias.asname or alias.name
                imported[local] = alias.name
    return imported


def _calls_super_or_base(
    fn_node: ast.FunctionDef | ast.AsyncFunctionDef,
    base_name: str,
    method_name: str,
) -> bool:
    for node in ast.walk(fn_node):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if not isinstance(func, ast.Attribute) or func.attr != method_name:
            continue
        target = func.value
        if (
            isinstance(target, ast.Call)
            and isinstance(target.func, ast.Name)
            and target.func.id == "super"
        ):
            return True
        if isinstance(target, ast.Name) and target.id == base_name:
            return True
    return False


def _find_dead_overrides(parsed: list[tuple[Path, ast.Module]], root: Path) -> list[str]:
    classes: dict[tuple[Path, str], ClassRecord] = {}
    by_name: dict[str, list[tuple[Path, str]]] = collections.defaultdict(list)
    import_maps: dict[Path, dict[str, str]] = {}

    for path, tree in parsed:
        import_maps[path] = _resolve_import_map(tree)
        for node in ast.walk(tree):
            if isinstance(node, ast.ClassDef):
                methods = {
                    stmt.name: stmt
                    for stmt in node.body
                    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))
                }
                key = (path, node.name)
                classes[key] = ClassRecord(
                    path=path,
                    name=node.name,
                    node=node,
                    methods=methods,
                    is_abstract=_is_protocol_or_abc(node),
                )
                by_name[node.name].append(key)

    subclasses: dict[tuple[Path, str], list[tuple[Path, str]]] = collections.defaultdict(list)
    for key, rec in classes.items():
        imap = import_maps[rec.path]
        for base in rec.node.bases:
            bname = _attr_or_name(base)
            if not bname:
                continue
            orig = imap.get(bname, bname)
            same_file_key = (rec.path, orig)
            if same_file_key in classes:
                subclasses[same_file_key].append(key)
            elif len(by_name[orig]) == 1:
                subclasses[by_name[orig][0]].append(key)

    direct_call_names: collections.Counter[str] = collections.Counter()
    for _, tree in parsed:
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                called = _attr_or_name(node.func)
                if called:
                    direct_call_names[called] += 1

    def all_subclass_paths_override(
        cls_key: tuple[Path, str],
        root_base_name: str,
        method_name: str,
        visited: set[tuple[Path, str]],
    ) -> bool:
        subs = subclasses.get(cls_key, [])
        if not subs:
            return False
        for sub_key in subs:
            if sub_key in visited:
                continue
            sub_rec = classes[sub_key]
            sub_method = sub_rec.methods.get(method_name)
            if sub_method is not None:
                if _calls_super_or_base(sub_method, root_base_name, method_name):
                    return False
                if _calls_super_or_base(sub_method, sub_rec.name, method_name):
                    return False
                continue
            # Subclass did not override: reachable if directly instantiated, abstract,
            # or leaf without subclasses.
            if (
                direct_call_names[sub_rec.name] > 0
                or sub_rec.is_abstract
                or not subclasses.get(sub_key)
            ):
                return False
            if not all_subclass_paths_override(
                sub_key, root_base_name, method_name, visited | {sub_key}
            ):
                return False
        return True

    def is_directly_instantiated(rec: ClassRecord) -> bool:
        if direct_call_names[rec.name] > 0:
            return True
        cls_key = (rec.path, rec.name)
        for mname, mnode in rec.methods.items():
            is_cm = any(_attr_or_name(d) == "classmethod" for d in mnode.decorator_list)
            if not is_cm:
                continue
            if all_subclass_paths_override(cls_key, rec.name, mname, {cls_key}):
                continue
            cls_param = mnode.args.args[0].arg if mnode.args.args else "cls"
            if any(
                isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == cls_param
                for n in ast.walk(mnode)
            ):
                return True
        return False

    errors: list[str] = []
    for cls_key, rec in sorted(
        classes.items(), key=lambda item: (str(item[0][0]), item[1].node.lineno)
    ):
        if rec.is_abstract or not subclasses.get(cls_key) or is_directly_instantiated(rec):
            continue

        dead_methods = {
            mname
            for mname in rec.methods
            if all_subclass_paths_override(cls_key, rec.name, mname, {cls_key})
        }
        if not dead_methods:
            continue

        # Collect attribute accesses anywhere outside this class body (including subclasses).
        outside_attrs: set[str] = set()
        start_line = rec.node.lineno
        end_line = rec.node.end_lineno or rec.node.lineno
        for path, tree in parsed:
            for node in ast.walk(tree):
                if isinstance(node, ast.Attribute):
                    if path == rec.path and start_line <= node.lineno <= end_line:
                        continue
                    outside_attrs.add(node.attr)

        # Fixed-point expansion to same-class private methods called only by dead methods.
        changed = True
        while changed:
            changed = False
            live_refs = set(outside_attrs)
            for mname, mnode in rec.methods.items():
                if mname in dead_methods:
                    continue
                for node in ast.walk(mnode):
                    if (
                        isinstance(node, ast.Attribute)
                        and isinstance(node.value, ast.Name)
                        and node.value.id in ("self", "cls", rec.name)
                    ):
                        live_refs.add(node.attr)
            for mname, _mnode in rec.methods.items():
                if mname in dead_methods or not _is_private_method_name(mname):
                    continue
                if mname in live_refs:
                    continue
                used_by_dead = any(
                    isinstance(node, ast.Attribute)
                    and node.attr == mname
                    and isinstance(node.value, ast.Name)
                    and node.value.id in ("self", "cls", rec.name)
                    for dead_name in dead_methods
                    for node in ast.walk(rec.methods[dead_name])
                )
                if used_by_dead:
                    dead_methods.add(mname)
                    changed = True

        rel = rec.path.relative_to(root)
        for mname in sorted(dead_methods, key=lambda name: rec.methods[name].lineno):
            lineno = rec.methods[mname].lineno
            errors.append(
                f"ERROR [DEAD_OVERRIDE] {rel}:{lineno} - "
                f"{rec.name}.{mname} is unreachable (base not instantiated and overridden without super() in all subclasses)"
            )

    return errors


def _body_without_docstring(body: list[ast.stmt]) -> list[ast.stmt]:
    if (
        body
        and isinstance(body[0], ast.Expr)
        and isinstance(body[0].value, ast.Constant)
        and isinstance(body[0].value.value, str)
    ):
        return body[1:]
    return body


def _normalize_ast(node: object) -> NormalizedAst:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        stmts = _body_without_docstring(node.body)
        return (
            "Func",
            len(node.args.posonlyargs),
            len(node.args.args),
            node.args.vararg is not None,
            len(node.args.kwonlyargs),
            node.args.kwarg is not None,
            tuple(_normalize_ast(stmt) for stmt in stmts),
        )
    if isinstance(node, ast.Name):
        return ("Name",)
    if isinstance(node, ast.Constant):
        return ("Const",)
    if isinstance(node, ast.Attribute):
        return ("Attr", _normalize_ast(node.value))
    if isinstance(node, ast.arg):
        return ("Arg",)
    if isinstance(node, ast.keyword):
        return ("Kw", _normalize_ast(node.value))
    if isinstance(node, ast.operator):
        return ("BinOpType",)
    if isinstance(node, ast.cmpop):
        return ("CmpOpType",)
    if isinstance(node, ast.unaryop):
        return ("UnaryOpType",)
    if isinstance(node, ast.boolop):
        return ("BoolOpType",)
    if isinstance(node, (ast.Global, ast.Nonlocal)):
        return (type(node).__name__, len(node.names))
    if isinstance(node, ast.AST):
        fields: list[tuple[str, NormalizedAst]] = []
        for fname, fval in ast.iter_fields(node):
            if fname in ("ctx", "type_comment", "returns", "annotation"):
                continue
            fields.append((fname, _normalize_ast(fval)))
        return (type(node).__name__, tuple(fields))
    if isinstance(node, list):
        return tuple(_normalize_ast(item) for item in node)
    if isinstance(node, (str, int, float, bool)) or node is None:
        return node
    return str(node)


def _find_isomorphic_functions(parsed: list[tuple[Path, ast.Module]], root: Path) -> list[str]:
    groups: dict[tuple[object, ...], list[FunctionRecord]] = collections.defaultdict(list)
    for path, tree in parsed:
        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            stmts = _body_without_docstring(node.body)
            if len(stmts) < MIN_ISOMORPHIC_STATEMENTS:
                continue
            sig = _normalize_ast(node)
            assert isinstance(sig, tuple)
            groups[sig].append(
                FunctionRecord(
                    path=path,
                    name=node.name,
                    lineno=node.lineno,
                    stmt_count=len(stmts),
                    signature=sig,
                )
            )

    errors: list[str] = []
    for _, members in sorted(
        groups.items(),
        key=lambda item: (str(item[1][0].path), item[1][0].lineno),
    ):
        if len(members) < MIN_ISOMORPHIC_GROUP_SIZE:
            continue
        locations = ", ".join(
            f"{m.path.relative_to(root)}:{m.lineno} {m.name} ({m.stmt_count} stmts)"
            for m in members
        )
        errors.append(
            f"ERROR [ISOMORPHIC_FUNCS] {len(members)} AST-isomorphic functions "
            f"(>= {MIN_ISOMORPHIC_STATEMENTS} stmts): {locations}"
        )
    return errors


def check_dead_paths(root: Path) -> tuple[int, list[str]]:
    """Run dead-override and isomorphic-function checks under ``root``."""
    files = collect_target_files(root)
    if not files:
        return 0, ["ERROR: PySIM product inventory is empty"]
    parsed = [
        (path, ast.parse(path.read_text(encoding="utf-8"), filename=str(path))) for path in files
    ]
    errors = _find_dead_overrides(parsed, root)
    errors.extend(_find_isomorphic_functions(parsed, root))
    return len(files), errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    file_count, errors = check_dead_paths(args.root.resolve())
    for error in errors:
        print(error)
    if errors:
        print(f"Dead-path check FAILED: {len(errors)} issue(s) across {file_count} file(s).")
        return 1
    print(f"Dead-path check PASSED ({file_count} PySIM product files).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
