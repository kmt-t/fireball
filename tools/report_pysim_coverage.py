"""Prepare subprocess coverage hooks and report 0-executed PySIM product functions.

Used in CI to observe runtime execution across unit, integration, workload,
and benchmark runs without blocking builds (warning-only).
"""

from __future__ import annotations

import argparse
import ast
import collections
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path

_TOOLS_DIR = Path(__file__).resolve().parent
if str(_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(_TOOLS_DIR))

from check_dead_paths import _attr_or_name, _body_without_docstring, collect_target_files


@dataclass(frozen=True, slots=True)
class UncoveredFunction:
    rel_path: str
    lineno: int
    qualname: str
    body_lines: int


@dataclass(frozen=True, slots=True)
class CoverageSummary:
    files_checked: int
    files_measured: int
    functions_checked: int
    covered_lines: int
    total_statements: int
    uncovered: tuple[UncoveredFunction, ...]


def prepare_coverage_hook(hook_dir: Path, root: Path) -> None:
    """Create a coveragerc and sitecustomize.py hook in ``hook_dir``."""
    hook_dir.mkdir(parents=True, exist_ok=True)
    pysim_dir = (root / "experiments" / "pysim").resolve()
    coveragerc = hook_dir / "coveragerc"
    coveragerc.write_text(
        "\n".join(
            [
                "[run]",
                f"data_file = {(hook_dir / '.coverage').as_posix()}",
                "parallel = True",
                "source =",
                f"    {pysim_dir.as_posix()}",
                "omit =",
                f"    {(pysim_dir / 'qa' / '*').as_posix()}",
                f"    {(pysim_dir / 'benchmarks' / '*').as_posix()}",
                f"    {(pysim_dir / 'native' / '*').as_posix()}",
                "",
            ]
        ),
        encoding="utf-8",
    )
    sitecustomize = hook_dir / "sitecustomize.py"
    sitecustomize.write_text(
        "\n".join(
            [
                "import os",
                "",
                'if os.environ.get("COVERAGE_PROCESS_START"):',
                "    try:",
                "        import coverage",
                "    except ImportError:",
                "        pass",
                "    else:",
                "        coverage.process_startup()",
                "",
            ]
        ),
        encoding="utf-8",
    )


def _is_protocol_class(cnode: ast.ClassDef) -> bool:
    return any(_attr_or_name(base) == "Protocol" for base in cnode.bases)


def _is_abstractmethod(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    return any(_attr_or_name(dec) == "abstractmethod" for dec in fn.decorator_list)


def _is_ellipsis_only(stmts: list[ast.stmt]) -> bool:
    return (
        len(stmts) == 1
        and isinstance(stmts[0], ast.Expr)
        and isinstance(stmts[0].value, ast.Constant)
        and stmts[0].value.value is Ellipsis
    )


def _iter_functions(
    node: ast.AST,
    prefix: tuple[str, ...] = (),
    in_protocol: bool = False,
) -> list[tuple[str, ast.FunctionDef | ast.AsyncFunctionDef, bool]]:
    found: list[tuple[str, ast.FunctionDef | ast.AsyncFunctionDef, bool]] = []
    if isinstance(node, ast.ClassDef):
        next_prefix = (*prefix, node.name)
        proto = _is_protocol_class(node)
        for child in node.body:
            found.extend(_iter_functions(child, prefix=next_prefix, in_protocol=proto))
        return found
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        qualname = ".".join((*prefix, node.name))
        is_stub = (in_protocol and _is_ellipsis_only(_body_without_docstring(node.body))) or (
            _is_abstractmethod(node)
        )
        found.append((qualname, node, is_stub))
        next_prefix = (*prefix, node.name, "<locals>")
        for child in node.body:
            found.extend(_iter_functions(child, prefix=next_prefix, in_protocol=False))
        return found
    for child in ast.iter_child_nodes(node):
        found.extend(_iter_functions(child, prefix=prefix, in_protocol=in_protocol))
    return found


def _own_body_lines(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> set[int]:
    stmts = _body_without_docstring(fn.body)
    if not stmts:
        return set()
    start = stmts[0].lineno
    end = stmts[-1].end_lineno or stmts[-1].lineno
    if end < start or start <= fn.lineno:
        return set()
    lines = set(range(start, end + 1))

    def strip_nested(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            nested_end = node.end_lineno or node.lineno
            lines.difference_update(range(node.lineno, nested_end + 1))
            return
        for child in ast.iter_child_nodes(node):
            strip_nested(child)

    for stmt in stmts:
        strip_nested(stmt)
    return lines


def analyze_coverage_data(cov_files: dict[str, dict[str, object]], root: Path) -> CoverageSummary:
    """Find PySIM product functions with 0 executed body lines in ``cov_files``."""
    target_files = collect_target_files(root)
    resolved_cov: dict[Path, dict[str, object]] = {}
    for raw_path, entry in cov_files.items():
        candidate = Path(raw_path)
        resolved = candidate.resolve() if candidate.is_absolute() else (root / candidate).resolve()
        resolved_cov[resolved] = entry

    files_measured = 0
    functions_checked = 0
    covered_lines = 0
    total_statements = 0
    uncovered: list[UncoveredFunction] = []

    for path in target_files:
        rel_path = path.relative_to(root).as_posix()
        entry = resolved_cov.get(path.resolve())
        executed: set[int] = set()
        missing: set[int] = set()
        if entry is not None:
            files_measured += 1
            raw_exec = entry.get("executed_lines", [])
            raw_miss = entry.get("missing_lines", [])
            if isinstance(raw_exec, list):
                executed = {ln for ln in raw_exec if isinstance(ln, int)}
            if isinstance(raw_miss, list):
                missing = {ln for ln in raw_miss if isinstance(ln, int)}
            covered_lines += len(executed)
            total_statements += len(executed) + len(missing)
        coverable = executed | missing

        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for qualname, fn, is_stub in _iter_functions(tree):
            if is_stub:
                continue
            body_lines = _own_body_lines(fn)
            if not body_lines:
                continue
            if entry is None:
                functions_checked += 1
                uncovered.append(UncoveredFunction(rel_path, fn.lineno, qualname, len(body_lines)))
                continue
            coverable_body = body_lines & coverable
            if not coverable_body:
                continue
            functions_checked += 1
            if not (coverable_body & executed):
                uncovered.append(
                    UncoveredFunction(rel_path, fn.lineno, qualname, len(coverable_body))
                )

    return CoverageSummary(
        files_checked=len(target_files),
        files_measured=files_measured,
        functions_checked=functions_checked,
        covered_lines=covered_lines,
        total_statements=total_statements,
        uncovered=tuple(uncovered),
    )


def format_markdown_summary(summary: CoverageSummary) -> str:
    """Format a GitHub Step Summary Markdown section for runtime coverage."""
    pct = (
        100.0 * summary.covered_lines / summary.total_statements
        if summary.total_statements > 0
        else 0.0
    )
    lines = [
        "## PySIM Runtime Coverage Summary (Warning-Only)",
        "",
        f"- Product files measured: **{summary.files_measured}/{summary.files_checked}**",
        (
            f"- Product statement coverage: **{summary.covered_lines}/{summary.total_statements}** "
            f"(**{pct:.1f}%**)"
        ),
        (
            f"- Product functions with 0 executed body lines: "
            f"**{len(summary.uncovered)}/{summary.functions_checked}**"
        ),
        "",
    ]
    if not summary.uncovered:
        lines.append("All checked product functions executed at least one body line.")
        lines.append("")
        return "\n".join(lines)

    by_file: dict[str, list[UncoveredFunction]] = collections.defaultdict(list)
    for item in summary.uncovered:
        by_file[item.rel_path].append(item)

    lines.extend(
        [
            "| File | 0-Executed Functions |",
            "| :--- | ---: |",
        ]
    )
    for rel_path, items in sorted(by_file.items()):
        lines.append(f"| `{rel_path}` | {len(items)} |")

    lines.extend(
        [
            "",
            "<details>",
            f"<summary>0-executed product functions ({len(summary.uncovered)})</summary>",
            "",
            "| File | Line | Function | Body Lines |",
            "| :--- | ---: | :--- | ---: |",
        ]
    )
    for item in summary.uncovered:
        lines.append(
            f"| `{item.rel_path}` | {item.lineno} | `{item.qualname}` | {item.body_lines} |"
        )
    lines.extend(["", "</details>", ""])
    return "\n".join(lines)


def _append_summary(summary_path: Path | None, markdown: str) -> None:
    if summary_path is None:
        return
    summary_path.parent.mkdir(parents=True, exist_ok=True)
    with summary_path.open("a", encoding="utf-8") as handle:
        handle.write(markdown)
        if not markdown.endswith("\n"):
            handle.write("\n")


def run_report(
    hook_dir: Path,
    root: Path,
    summary_path: Path | None,
    json_out: Path | None,
) -> int:
    """Combine coverage data in ``hook_dir`` and emit a warning-only report."""
    import coverage
    from coverage.exceptions import CoverageException

    coveragerc = hook_dir / "coveragerc"
    if not coveragerc.is_file():
        msg = f"::warning::PySIM coverage config not found: {coveragerc}"
        print(msg)
        _append_summary(
            summary_path, f"## PySIM Runtime Coverage Summary (Warning-Only)\n\n{msg}\n"
        )
        return 0

    cov = coverage.Coverage(config_file=str(coveragerc))
    try:
        cov.combine(strict=False)
        cov.load()
        report_file = json_out or (hook_dir / "coverage.json")
        cov.json_report(outfile=str(report_file), ignore_errors=True)
    except CoverageException as exc:
        msg = f"::warning::PySIM coverage data unavailable ({exc})"
        print(msg)
        _append_summary(
            summary_path, f"## PySIM Runtime Coverage Summary (Warning-Only)\n\n{msg}\n"
        )
        return 0

    payload = json.loads(report_file.read_text(encoding="utf-8"))
    raw_files = payload.get("files", {})
    cov_files = raw_files if isinstance(raw_files, dict) else {}
    summary = analyze_coverage_data(cov_files, root)
    markdown = format_markdown_summary(summary)
    _append_summary(summary_path, markdown)
    print(markdown)
    if summary.uncovered and os.environ.get("GITHUB_ACTIONS") == "true":
        print(
            f"::warning::PySIM runtime coverage found {len(summary.uncovered)} "
            f"product function(s) with 0 executed body lines; see Job Summary."
        )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)

    prep = subparsers.add_parser("prepare", help="Write coveragerc and sitecustomize hook")
    prep.add_argument("--dir", type=Path, required=True)
    prep.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])

    rep = subparsers.add_parser("report", help="Combine coverage and write warning summary")
    rep.add_argument("--dir", type=Path, required=True)
    rep.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    rep.add_argument("--summary-file", type=Path, default=None)
    rep.add_argument("--json-out", type=Path, default=None)

    args = parser.parse_args()
    root = args.root.resolve()
    if args.command == "prepare":
        prepare_coverage_hook(args.dir.resolve(), root)
        return 0

    summary_file = args.summary_file
    if summary_file is None:
        env_summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if env_summary:
            summary_file = Path(env_summary)
    return run_report(args.dir.resolve(), root, summary_file, args.json_out)


if __name__ == "__main__":
    raise SystemExit(main())
