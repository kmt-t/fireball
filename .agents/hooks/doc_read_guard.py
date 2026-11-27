#!/usr/bin/env python3
"""Antigravity hook to enforce reading architecture dependencies, keyword targets, and resource requirements."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import TypedDict


REQ_DOC = "docs/requires/requirement_list.md"
RESOURCE_DOC = "docs/architecture/resource_budget_estimation.md"
ARCH_OVERVIEW_DOC = "docs/architecture/architecture_overview.md"
DOC_DEPS_JSON = "docs/architecture/document_dependencies.json"
DEP_RESOLUTION_DOC = "docs/architecture/dependency_resolution.md"

MAX_KEYWORD_TARGETS = 12
MAX_LINK_TARGETS = 10


class ToolCallArgs(TypedDict, total=False):
    Path: str
    path: str


class ToolCallPayload(TypedDict, total=False):
    id: str
    name: str
    args: ToolCallArgs


class HookInputPayload(TypedDict, total=False):
    conversationId: str
    hookEventName: str
    cwd: str
    toolCall: ToolCallPayload


class SystemMessageContent(TypedDict):
    systemMessage: str


class InjectStep(TypedDict):
    systemMessage: SystemMessageContent


class HookOutputPayload(TypedDict, total=False):
    injectSteps: list[InjectStep]


@dataclass
class HookState:
    read_files: list[str] = field(default_factory=list)
    pending_docs: list[str] = field(default_factory=list)
    reminded_targets: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class KeywordTarget:
    keyword: str
    file_path: str
    line_number: int


def find_repo_root(start: Path) -> Path:
    cur = start.resolve()
    for candidate in [cur, *cur.parents]:
        if (candidate / ".git").exists():
            return candidate
    return cur


def state_file_path(conversation_id: str) -> Path:
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", conversation_id) or "default"
    state_dir = Path("/tmp/fireball-doc-hook")
    state_dir.mkdir(parents=True, exist_ok=True)
    return state_dir / f"{safe_id}.json"


def load_state(path: Path) -> HookState:
    if not path.exists():
        return HookState()
    try:
        raw_text = path.read_text(encoding="utf-8")
        data = json.loads(raw_text)
        if not isinstance(data, dict):
            return HookState()
        read_files = [str(x) for x in data.get("read_files", []) if isinstance(x, str)]
        pending_docs = [str(x) for x in data.get("pending_docs", []) if isinstance(x, str)]
        reminded_targets = [
            str(x) for x in data.get("reminded_targets", []) if isinstance(x, str)
        ]
        return HookState(
            read_files=read_files,
            pending_docs=pending_docs,
            reminded_targets=reminded_targets,
        )
    except (OSError, json.JSONDecodeError):
        return HookState()


def save_state(path: Path, state: HookState) -> None:
    payload: dict[str, list[str]] = {
        "read_files": state.read_files,
        "pending_docs": state.pending_docs,
        "reminded_targets": state.reminded_targets,
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def normalize_rel_path(raw_path: str, repo_root: Path) -> str | None:
    if not raw_path:
        return None
    p = Path(raw_path)
    if not p.is_absolute():
        p = repo_root / p
    try:
        rel = p.resolve().relative_to(repo_root.resolve())
    except ValueError:
        return None
    return rel.as_posix()


def is_target_doc(rel_path: str) -> bool:
    if not rel_path.endswith(".md"):
        return False
    return rel_path.startswith("docs/") or rel_path in {"AGENTS.md", "GEMINI.md"}


def parse_architecture_dependencies(
    repo_root: Path,
) -> tuple[dict[str, str], dict[str, list[str]]]:
    """Parse component -> doc path and component -> dependent components from architecture_overview.md."""
    overview_path = repo_root / ARCH_OVERVIEW_DOC
    if not overview_path.exists():
        return {}, {}

    text = overview_path.read_text(encoding="utf-8")

    # Table mapping: | `component_name` | ... | [`...`](docs/components/...) |
    comp_to_path: dict[str, str] = {}
    table_re = re.compile(
        r"^\|\s*`([a-zA-Z0-9_]+)`\s*\|[^|]*\|\s*\[[^\]]+\]\((docs/components/[^)]+\.md)\)"
    )
    for line in text.splitlines():
        m = table_re.match(line.strip())
        if m:
            comp_to_path[m.group(1)] = m.group(2)

    # Mermaid graph: alias["component_name"] and src_alias --> dst_alias
    alias_to_comp: dict[str, str] = {}
    comp_deps: dict[str, list[str]] = {}
    node_re = re.compile(r'^\s*([a-zA-Z0-9_]+)\s*\["([^"]+)"\]')
    edge_re = re.compile(r"^\s*([a-zA-Z0-9_]+)\s*-->\s*([a-zA-Z0-9_]+)")

    in_mermaid = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("```mermaid"):
            in_mermaid = True
            continue
        if in_mermaid and stripped.startswith("```"):
            break
        if not in_mermaid:
            continue

        nm = node_re.match(stripped)
        if nm:
            alias_to_comp[nm.group(1)] = nm.group(2)
            continue

        em = edge_re.match(stripped)
        if em:
            src_alias, dst_alias = em.group(1), em.group(2)
            src_comp = alias_to_comp.get(src_alias, src_alias)
            dst_comp = alias_to_comp.get(dst_alias, dst_alias)
            deps = comp_deps.setdefault(src_comp, [])
            if dst_comp not in deps:
                deps.append(dst_comp)

    path_to_deps: dict[str, list[str]] = {}
    for comp, dep_comps in comp_deps.items():
        src_path = comp_to_path.get(comp)
        if not src_path:
            continue
        dep_paths: list[str] = []
        for dc in dep_comps:
            dp = comp_to_path.get(dc)
            if dp and dp not in dep_paths:
                dep_paths.append(dp)
        path_to_deps[src_path] = dep_paths

    return comp_to_path, path_to_deps


def db_doc_key(rel_path: str) -> str:
    if rel_path.startswith("docs/"):
        return rel_path[len("docs/") :]
    return rel_path


def normalize_db_target(
    target_path: str, repo_root: Path, source_rel: str
) -> str:
    cleaned = target_path.strip().lstrip("./")
    if not cleaned:
        return ""

    candidates: list[Path] = []
    if cleaned.startswith(("docs/", "inc/", "src/", "experiments/", "tools/")):
        candidates.append(repo_root / cleaned)
    else:
        source_dir = (repo_root / source_rel).parent
        candidates.append((source_dir / cleaned).resolve())
        candidates.append((repo_root / "docs" / cleaned).resolve())
        candidates.append((repo_root / cleaned).resolve())

    root_resolved = repo_root.resolve()
    for cand in candidates:
        if cand.exists():
            try:
                return cand.relative_to(root_resolved).as_posix()
            except ValueError:
                continue
    return ""


def query_doc_cache(
    repo_root: Path, rel_path: str
) -> tuple[list[KeywordTarget], list[str]]:
    """Return (keyword definition targets, linked document paths) from doc_cache.db."""
    db_path = repo_root / ".spec-integrator" / "doc_cache.db"
    if not db_path.exists():
        return [], []

    doc_key = db_doc_key(rel_path)
    candidates = [doc_key, rel_path]
    keyword_targets: list[KeywordTarget] = []
    link_targets: list[str] = []

    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    except sqlite3.Error:
        return [], []

    try:
        seen_kw_pairs: set[tuple[str, str]] = set()
        kw_query = """
            SELECT DISTINCT ref.keyword, def.file_path, def.line_number
            FROM keyword_references ref
            JOIN keyword_references def
              ON ref.keyword = def.keyword AND def.relation_type = 'defines'
            WHERE ref.file_path IN (?, ?)
              AND ref.relation_type = 'refers_to'
              AND def.file_path != ref.file_path
            ORDER BY def.file_path, ref.keyword
        """
        for kw, def_file, def_line in conn.execute(kw_query, candidates):
            norm_def = normalize_db_target(str(def_file), repo_root, rel_path)
            if not norm_def or norm_def == rel_path:
                continue
            pair = (str(kw), norm_def)
            if pair in seen_kw_pairs:
                continue
            seen_kw_pairs.add(pair)
            line_num = int(def_line) if isinstance(def_line, int) else 0
            keyword_targets.append(
                KeywordTarget(keyword=str(kw), file_path=norm_def, line_number=line_num)
            )

        id_query = """
            SELECT DISTINCT ir.identifier, i.file_path, i.line
            FROM identifier_references ir
            JOIN identifiers i
              ON ir.family = i.family AND ir.identifier = i.normalized_id
            WHERE ir.file_path IN (?, ?)
              AND i.file_path != ir.file_path
            ORDER BY i.file_path, ir.identifier
        """
        for ident, def_file, def_line in conn.execute(id_query, candidates):
            norm_def = normalize_db_target(str(def_file), repo_root, rel_path)
            if not norm_def or norm_def == rel_path:
                continue
            pair = (str(ident), norm_def)
            if pair in seen_kw_pairs:
                continue
            seen_kw_pairs.add(pair)
            line_num = int(def_line) if isinstance(def_line, int) else 0
            keyword_targets.append(
                KeywordTarget(
                    keyword=str(ident), file_path=norm_def, line_number=line_num
                )
            )

        link_query = """
            SELECT DISTINCT target_path
            FROM document_links
            WHERE source_file IN (?, ?) AND is_valid = 1
            ORDER BY target_path
        """
        for (target_path,) in conn.execute(link_query, candidates):
            norm_target = normalize_db_target(str(target_path), repo_root, rel_path)
            if norm_target and norm_target != rel_path and norm_target not in link_targets:
                link_targets.append(norm_target)
    except sqlite3.Error:
        return [], []
    finally:
        conn.close()

    return keyword_targets, link_targets


def fallback_markdown_links(repo_root: Path, rel_path: str) -> list[str]:
    doc_path = repo_root / rel_path
    if not doc_path.exists():
        return []
    text = doc_path.read_text(encoding="utf-8")
    link_re = re.compile(r"\[[^\]]+\]\(([^)#\s]+\.md)(?:#[^)]*)?\)")
    results: list[str] = []
    for match in link_re.finditer(text):
        raw_target = match.group(1)
        if raw_target.startswith(("http://", "https://")):
            continue
        candidate = (doc_path.parent / raw_target).resolve()
        if not candidate.exists():
            candidate = (repo_root / raw_target).resolve()
        if candidate.exists():
            try:
                norm = candidate.relative_to(repo_root.resolve()).as_posix()
            except ValueError:
                continue
            if norm != rel_path and norm not in results:
                results.append(norm)
    return results


def load_document_dependencies(
    repo_root: Path,
) -> tuple[list[str], dict[str, list[str]]]:
    """Load global required documents and document dependency map from JSON, falling back to Markdown."""
    deps_path = repo_root / DOC_DEPS_JSON
    if deps_path.exists():
        try:
            data = json.loads(deps_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                raw_globals = data.get("globalRequiredDocuments", [])
                globals_list = [
                    str(x)
                    for x in raw_globals
                    if isinstance(x, str)
                ] or [REQ_DOC, RESOURCE_DOC]
                raw_doc_deps = data.get("documentDependencies", {})
                doc_deps: dict[str, list[str]] = {}
                if isinstance(raw_doc_deps, dict):
                    for k, v in raw_doc_deps.items():
                        if isinstance(k, str) and isinstance(v, list):
                            doc_deps[k] = [str(item) for item in v if isinstance(item, str)]
                return globals_list, doc_deps
        except (OSError, json.JSONDecodeError):
            pass

    _, path_to_deps = parse_architecture_dependencies(repo_root)
    return [REQ_DOC, RESOURCE_DOC], path_to_deps


def build_guidance_message(
    repo_root: Path, state: HookState, newly_read_docs: list[str]
) -> str | None:
    read_set = set(state.read_files)
    global_reqs, path_to_deps = load_document_dependencies(repo_root)

    missing_arch_deps: list[str] = []
    missing_kw_targets: list[KeywordTarget] = []
    missing_links: list[str] = []

    for doc in newly_read_docs:
        for dep in path_to_deps.get(doc, []):
            if dep not in read_set and dep not in missing_arch_deps:
                missing_arch_deps.append(dep)

        kw_targets, db_links = query_doc_cache(repo_root, doc)
        if not db_links:
            db_links = fallback_markdown_links(repo_root, doc)

        for kt in kw_targets:
            if kt.file_path not in read_set:
                missing_kw_targets.append(kt)

        for lnk in db_links:
            if (
                lnk.endswith(".md")
                and lnk not in read_set
                and lnk not in missing_arch_deps
                and lnk not in missing_links
            ):
                missing_links.append(lnk)

    missing_req_docs: list[str] = []
    for req in global_reqs:
        if req not in read_set and req not in newly_read_docs:
            missing_req_docs.append(req)

    # Filter out non-requirement targets already reminded unless unread requirements exist
    reminded_set = set(state.reminded_targets)
    fresh_arch_deps = [d for d in missing_arch_deps if d not in reminded_set]
    fresh_kw_targets = [
        kt for kt in missing_kw_targets if kt.file_path not in reminded_set
    ]
    fresh_links = [
        lnk
        for lnk in missing_links
        if lnk not in reminded_set and lnk not in missing_arch_deps
    ]

    if (
        not fresh_arch_deps
        and not fresh_kw_targets
        and not fresh_links
        and not missing_req_docs
    ):
        return None

    lines: list[str] = [
        f"[Document Dependency & Requirement Hook] 読込済み: {', '.join(newly_read_docs)}"
    ]

    if missing_req_docs:
        lines.append("")
        lines.append("1. 【必須】要件・リソース制約ドキュメント（未読）:")
        for req in missing_req_docs:
            lines.append(f"   - `{req}`")
        lines.append(
            "   ※ 最小構成制約を忘れないこと: Cortex-M33 / RAM 32KB (32,768B, 静的合計 21KB=21,504B) / ROM 96KB (98,304B) / 製品C++ 20 KSLOC以内 / malloc・free・通常new/delete・標準動的STL禁止。"
        )
    else:
        lines.append("")
        lines.append(
            "1. 【リソース要件リマインダ】Cortex-M33 / RAM 32KB (静的合計 21KB) / ROM 96KB / 20 KSLOC 以内・動的メモリ禁止の制約に適合しているか常に確認すること。"
        )

    if fresh_arch_deps:
        lines.append("")
        lines.append(
            "2. 【クリーンアーキテクチャ依存先】architecture_overview.md 上の直接依存ドキュメント（未読）:"
        )
        for dep in fresh_arch_deps:
            lines.append(f"   - `{dep}`")
            if dep not in state.reminded_targets:
                state.reminded_targets.append(dep)
        if DEP_RESOLUTION_DOC not in read_set and DEP_RESOLUTION_DOC not in reminded_set:
            lines.append(f"   - (依存解決方針: `{DEP_RESOLUTION_DOC}`)")

    if fresh_kw_targets:
        lines.append("")
        lines.append("3. 【キーワードリンク先（定義元）】参照中のキーワード定義ファイル（未読）:")
        shown_kw = 0
        for kt in fresh_kw_targets:
            if shown_kw >= MAX_KEYWORD_TARGETS:
                remaining = len(fresh_kw_targets) - shown_kw
                lines.append(f"   - ...ほか {remaining} 件")
                break
            loc = f"#L{kt.line_number}" if kt.line_number > 0 else ""
            lines.append(f"   - `{{{kt.keyword}}}` -> `{kt.file_path}{loc}`")
            if kt.file_path not in state.reminded_targets:
                state.reminded_targets.append(kt.file_path)
            shown_kw += 1

    if fresh_links:
        lines.append("")
        lines.append("4. 【ドキュメント内リンク先】関連リンク（未読）:")
        for lnk in fresh_links[:MAX_LINK_TARGETS]:
            lines.append(f"   - `{lnk}`")
            if lnk not in state.reminded_targets:
                state.reminded_targets.append(lnk)
        if len(fresh_links) > MAX_LINK_TARGETS:
            lines.append(f"   - ...ほか {len(fresh_links) - MAX_LINK_TARGETS} 件")

    lines.append("")
    lines.append(
        "設計・実装・レビューの判断を下す前に、上記の未読ドキュメントを `read_file` で確認してください。"
    )
    return "\n".join(lines)


def handle_post_tool_use(
    payload: HookInputPayload, repo_root: Path
) -> HookOutputPayload:
    conv_id = str(payload.get("conversationId", "default"))
    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return {}
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return {}

    raw_path = args.get("Path") or args.get("path") or ""
    if not isinstance(raw_path, str):
        return {}

    rel_path = normalize_rel_path(raw_path, repo_root)
    if not rel_path or not is_target_doc(rel_path):
        return {}

    s_path = state_file_path(conv_id)
    state = load_state(s_path)
    if rel_path not in state.read_files:
        state.read_files.append(rel_path)
    if rel_path not in state.pending_docs:
        state.pending_docs.append(rel_path)
    save_state(s_path, state)
    return {}


def handle_pre_invocation(
    payload: HookInputPayload, repo_root: Path
) -> HookOutputPayload:
    conv_id = str(payload.get("conversationId", "default"))
    s_path = state_file_path(conv_id)
    state = load_state(s_path)
    if not state.pending_docs:
        return {}

    newly_read = list(state.pending_docs)
    state.pending_docs.clear()

    msg = build_guidance_message(repo_root, state, newly_read)
    save_state(s_path, state)
    if not msg:
        return {}

    return {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": msg,
                }
            }
        ]
    }


def main() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        print("{}")
        return 0

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        print("{}")
        return 0

    if not isinstance(payload, dict):
        print("{}")
        return 0

    cwd_str = payload.get("cwd")
    start_path = Path(cwd_str) if isinstance(cwd_str, str) and cwd_str else Path.cwd()
    repo_root = find_repo_root(start_path)

    event = str(payload.get("hookEventName", ""))
    if event == "PostToolUse":
        out = handle_post_tool_use(payload, repo_root)
    elif event == "PreInvocation":
        out = handle_pre_invocation(payload, repo_root)
    else:
        out = {}

    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
