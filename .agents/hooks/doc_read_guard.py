#!/usr/bin/env python3
"""Antigravity / Claude Code hook to remind agents to read requirements, dependencies, and links.

Antigravity records reads on PostToolUse and injects guidance on PreInvocation (.agents/hooks.json).
Claude Code injects guidance directly from PostToolUse (.agents/settings.json, via .claude).
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import sqlite3
import sys
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import TypedDict

REQ_DOC = "docs/requires/requirement_list.md"
RESOURCE_DOC = "docs/architecture/resource_budget_estimation.md"
DOC_DEPS_JSON = "docs/architecture/document_dependencies.json"
DEP_RESOLUTION_DOC = "docs/architecture/dependency_resolution.md"

MAX_KEYWORD_FILES = 8
MAX_KEYS_PER_FILE = 3
MAX_LINK_TARGETS = 10
SQL_IN_CHUNK_SIZE = 400
TARGET_TOOL_NAMES = frozenset({"read_file", "view_file"})
CLAUDE_READ_TOOL_NAME = "Read"
GENERIC_KEYWORD_PREFIXES = ("META_", "GLOBAL_")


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
    workspacePaths: list[str]
    artifactDirectoryPath: str
    invocationNum: int
    initialNumSteps: int
    stepIdx: int
    error: str
    toolCall: ToolCallPayload


class ClaudeToolInput(TypedDict, total=False):
    file_path: str


class ClaudeHookInputPayload(TypedDict, total=False):
    session_id: str
    agent_id: str
    cwd: str
    hook_event_name: str
    tool_name: str
    tool_input: ClaudeToolInput


class SystemMessageContent(TypedDict):
    systemMessage: str


class InjectStep(TypedDict):
    systemMessage: SystemMessageContent


class ClaudeHookSpecificOutput(TypedDict):
    hookEventName: str
    additionalContext: str


class HookOutputPayload(TypedDict, total=False):
    injectSteps: list[InjectStep]
    hookSpecificOutput: ClaudeHookSpecificOutput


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


@dataclass(frozen=True)
class DocCacheResult:
    in_db: bool
    keyword_targets: list[KeywordTarget]
    link_targets: list[str]


def warn(message: str) -> None:
    print(f"[doc_read_guard] {message}", file=sys.stderr)


def find_git_root(start: Path) -> Path | None:
    cur = start.resolve()
    for candidate in [cur, *cur.parents]:
        if (candidate / ".git").exists():
            return candidate
    return None


def is_fireball_root(candidate: Path) -> bool:
    return (candidate / DOC_DEPS_JSON).exists() or (
        candidate / ".agents" / "hooks" / "doc_read_guard.py"
    ).exists()


def resolve_repo_root(payload: HookInputPayload) -> Path:
    candidates: list[Path] = []
    cwd_str = payload.get("cwd")
    if isinstance(cwd_str, str) and cwd_str:
        cwd_root = find_git_root(Path(cwd_str))
        if cwd_root is not None:
            candidates.append(cwd_root)
        candidates.append(Path(cwd_str).resolve())

    ws_paths = payload.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            if isinstance(ws, str) and ws:
                candidates.append(Path(ws).resolve())

    for cand in candidates:
        if is_fireball_root(cand):
            return cand

    return Path(__file__).resolve().parents[2]


def state_file_path(payload: HookInputPayload) -> Path:
    raw_id = payload.get("conversationId")
    conv_id = raw_id if isinstance(raw_id, str) else "default"
    safe_id = re.sub(r"[^a-zA-Z0-9_.-]", "_", conv_id) or "default"

    artifact_dir = payload.get("artifactDirectoryPath")
    if isinstance(artifact_dir, str) and artifact_dir:
        state_dir = Path(artifact_dir) / "scratch"
        state_dir.mkdir(parents=True, exist_ok=True)
        return state_dir / f"doc_read_guard_{safe_id}.json"

    state_dir = Path(tempfile.gettempdir()) / f"fireball-doc-hook-{os.getuid()}"
    state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    return state_dir / f"{safe_id}.json"


def _read_str_list(data: dict[str, str | list[str]], key: str) -> list[str]:
    raw = data.get(key)
    if raw is None:
        return []
    if not isinstance(raw, list):
        warn(f"invalid state field '{key}': expected list")
        return []
    return [item for item in raw if isinstance(item, str)]


def load_state(path: Path) -> HookState:
    if not path.exists():
        return HookState()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        warn(f"failed to load state '{path}': {exc}")
        return HookState()

    if not isinstance(data, dict):
        warn(f"invalid state file '{path}': expected JSON object")
        return HookState()

    return HookState(
        read_files=_read_str_list(data, "read_files"),
        pending_docs=_read_str_list(data, "pending_docs"),
        reminded_targets=_read_str_list(data, "reminded_targets"),
    )


def save_state(path: Path, state: HookState) -> None:
    payload: dict[str, list[str]] = {
        "read_files": state.read_files,
        "pending_docs": state.pending_docs,
        "reminded_targets": state.reminded_targets,
    }
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fp:
            json.dump(payload, fp, ensure_ascii=False, indent=2)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(tmp_path, path)
    except OSError:
        tmp_path.unlink(missing_ok=True)
        raise


@contextmanager
def locked_state(path: Path) -> Iterator[HookState]:
    lock_path = path.with_suffix(f"{path.suffix}.lock")
    with lock_path.open("a+", encoding="utf-8") as lock_fp:
        fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX)
        try:
            yield load_state(path)
        finally:
            fcntl.flock(lock_fp.fileno(), fcntl.LOCK_UN)


def normalize_rel_path(raw_path: str, repo_root: Path) -> str | None:
    if not raw_path:
        return None
    p = Path(raw_path)
    if not p.is_absolute():
        p = repo_root / p
    try:
        return p.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return None


def is_target_doc(rel_path: str) -> bool:
    return rel_path.endswith(".md") and (
        rel_path.startswith("docs/") or rel_path in {"AGENTS.md", "GEMINI.md"}
    )


def db_doc_key(rel_path: str) -> str:
    return rel_path[len("docs/") :] if rel_path.startswith("docs/") else rel_path


def normalize_db_target(target_path: str, repo_root: Path, source_rel: str) -> str:
    cleaned = target_path.strip().lstrip("./")
    if not cleaned:
        return ""

    if cleaned.startswith(("docs/", "inc/", "src/", "experiments/", "tools/")):
        candidates = [repo_root / cleaned]
    else:
        source_dir = (repo_root / source_rel).parent
        candidates = [
            (source_dir / cleaned).resolve(),
            (repo_root / "docs" / cleaned).resolve(),
            (repo_root / cleaned).resolve(),
        ]

    root_resolved = repo_root.resolve()
    for cand in candidates:
        if cand.exists():
            try:
                return cand.relative_to(root_resolved).as_posix()
            except ValueError:
                continue
    return ""


def _parse_expanded_ids(raw_expanded: str, fallback_ident: str) -> list[str]:
    result = [fallback_ident]
    if not raw_expanded or raw_expanded == "[]":
        return result
    try:
        parsed = json.loads(raw_expanded)
    except json.JSONDecodeError as exc:
        warn(f"invalid expanded_ids JSON for '{fallback_ident}': {exc}")
        return result
    if not isinstance(parsed, list):
        warn(f"invalid expanded_ids type for '{fallback_ident}': expected list")
        return result
    for item in parsed:
        if isinstance(item, str) and item and item not in result:
            result.append(item)
    return result


def _append_keyword_target(
    results: list[KeywordTarget],
    seen_pairs: set[tuple[str, str]],
    kw: str,
    def_file: str,
    def_line: int,
    repo_root: Path,
    rel_path: str,
) -> None:
    norm_def = normalize_db_target(def_file, repo_root, rel_path)
    if not norm_def or norm_def == rel_path:
        return
    pair = (kw, norm_def)
    if pair in seen_pairs:
        return
    seen_pairs.add(pair)
    results.append(KeywordTarget(keyword=kw, file_path=norm_def, line_number=def_line))


def _query_keyword_targets(
    conn: sqlite3.Connection,
    candidates: tuple[str, str],
    repo_root: Path,
    rel_path: str,
    seen_pairs: set[tuple[str, str]],
) -> list[KeywordTarget]:
    query = """
        SELECT DISTINCT ref.keyword, def.file_path, def.line_number
        FROM keyword_references ref
        JOIN keyword_references def
          ON ref.keyword = def.keyword AND def.relation_type = 'defines'
        WHERE ref.file_path IN (?, ?)
          AND ref.relation_type = 'refers_to'
          AND def.file_path != ref.file_path
        ORDER BY def.file_path, ref.keyword
    """
    results: list[KeywordTarget] = []
    for kw, def_file, def_line in conn.execute(query, candidates):
        line_num = def_line if isinstance(def_line, int) else 0
        _append_keyword_target(
            results,
            seen_pairs,
            str(kw),
            str(def_file),
            line_num,
            repo_root,
            rel_path,
        )
    return results


def _collect_referenced_identifiers(
    conn: sqlite3.Connection,
    candidates: tuple[str, str],
) -> dict[str, set[str]]:
    query = """
        SELECT DISTINCT family, identifier, expanded_ids
        FROM identifier_references
        WHERE file_path IN (?, ?)
    """
    by_family: dict[str, set[str]] = {}
    for family, ident, raw_expanded in conn.execute(query, candidates):
        fam_str = str(family)
        ident_set = by_family.setdefault(fam_str, set())
        for item in _parse_expanded_ids(str(raw_expanded), str(ident)):
            ident_set.add(item)
    return by_family


def _query_identifier_targets(
    conn: sqlite3.Connection,
    candidates: tuple[str, str],
    repo_root: Path,
    rel_path: str,
    seen_pairs: set[tuple[str, str]],
) -> list[KeywordTarget]:
    by_family = _collect_referenced_identifiers(conn, candidates)
    results: list[KeywordTarget] = []
    for family in sorted(by_family):
        idents = sorted(by_family[family])
        for start in range(0, len(idents), SQL_IN_CHUNK_SIZE):
            chunk = idents[start : start + SQL_IN_CHUNK_SIZE]
            placeholders = ",".join("?" for _ in chunk)
            query = f"""
                SELECT DISTINCT normalized_id, file_path, line
                FROM identifiers
                WHERE family = ?
                  AND normalized_id IN ({placeholders})
                  AND file_path NOT IN (?, ?)
                ORDER BY file_path, normalized_id
            """
            params = (family, *chunk, candidates[0], candidates[1])
            for ident, def_file, def_line in conn.execute(query, params):
                line_num = def_line if isinstance(def_line, int) else 0
                _append_keyword_target(
                    results,
                    seen_pairs,
                    str(ident),
                    str(def_file),
                    line_num,
                    repo_root,
                    rel_path,
                )
    return results


def _query_document_links(
    conn: sqlite3.Connection,
    candidates: tuple[str, str],
    repo_root: Path,
    rel_path: str,
) -> list[str]:
    query = """
        SELECT DISTINCT target_path
        FROM document_links
        WHERE source_file IN (?, ?) AND is_valid = 1
        ORDER BY target_path
    """
    links: list[str] = []
    for (target_path,) in conn.execute(query, candidates):
        norm_target = normalize_db_target(str(target_path), repo_root, rel_path)
        if norm_target and norm_target != rel_path and norm_target not in links:
            links.append(norm_target)
    return links


def query_doc_cache(repo_root: Path, rel_path: str) -> DocCacheResult:
    db_path = repo_root / ".spec-integrator" / "doc_cache.db"
    if not db_path.exists():
        return DocCacheResult(in_db=False, keyword_targets=[], link_targets=[])

    candidates = (db_doc_key(rel_path), rel_path)
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    except sqlite3.Error as exc:
        warn(f"failed to open doc_cache.db '{db_path}': {exc}")
        return DocCacheResult(in_db=False, keyword_targets=[], link_targets=[])

    try:
        in_db = (
            conn.execute(
                "SELECT 1 FROM documents WHERE file_path IN (?, ?) LIMIT 1",
                candidates,
            ).fetchone()
            is not None
        )
        seen_pairs: set[tuple[str, str]] = set()
        kw_targets = _query_identifier_targets(conn, candidates, repo_root, rel_path, seen_pairs)
        kw_targets.extend(_query_keyword_targets(conn, candidates, repo_root, rel_path, seen_pairs))
        links = _query_document_links(conn, candidates, repo_root, rel_path)
        return DocCacheResult(in_db=in_db, keyword_targets=kw_targets, link_targets=links)
    except sqlite3.Error as exc:
        warn(f"failed to query doc_cache.db for '{rel_path}': {exc}")
        return DocCacheResult(in_db=False, keyword_targets=[], link_targets=[])
    finally:
        conn.close()


def _iter_non_fence_lines(text: str) -> Iterator[str]:
    fence_char = ""
    fence_len = 0
    fence_re = re.compile(r"^\s*(`{3,}|~{3,})")
    for line in text.splitlines():
        match = fence_re.match(line)
        if match:
            marker = match.group(1)
            if not fence_char:
                fence_char = marker[0]
                fence_len = len(marker)
            elif marker[0] == fence_char and len(marker) >= fence_len:
                fence_char = ""
                fence_len = 0
            continue
        if not fence_char:
            yield line


def fallback_markdown_links(repo_root: Path, rel_path: str) -> list[str]:
    doc_path = repo_root / rel_path
    if not doc_path.exists():
        return []
    try:
        text = doc_path.read_text(encoding="utf-8")
    except OSError as exc:
        warn(f"failed to read markdown links from '{doc_path}': {exc}")
        return []

    link_re = re.compile(r"\[[^\]]+\]\(([^)#\s]+\.md)(?:#[^)]*)?\)")
    root_resolved = repo_root.resolve()
    results: list[str] = []
    for line in _iter_non_fence_lines(text):
        for match in link_re.finditer(line):
            raw_target = match.group(1)
            if raw_target.startswith(("http://", "https://")):
                continue
            candidate = (doc_path.parent / raw_target).resolve()
            if not candidate.exists():
                candidate = (repo_root / raw_target).resolve()
            if not candidate.exists():
                continue
            try:
                norm = candidate.relative_to(root_resolved).as_posix()
            except ValueError:
                continue
            if norm != rel_path and norm not in results:
                results.append(norm)
    return results


def load_document_dependencies(
    repo_root: Path,
) -> tuple[list[str], dict[str, list[str]]]:
    """Load global required documents and component dependencies from the single JSON source."""
    deps_path = repo_root / DOC_DEPS_JSON
    default_globals = [REQ_DOC, RESOURCE_DOC]
    if not deps_path.exists():
        warn(f"missing dependency map '{deps_path}'")
        return default_globals, {}

    try:
        data = json.loads(deps_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        warn(f"failed to load dependency map '{deps_path}': {exc}")
        return default_globals, {}

    if not isinstance(data, dict):
        warn(f"invalid dependency map '{deps_path}': expected JSON object")
        return default_globals, {}

    raw_globals = data.get("globalRequiredDocuments")
    globals_list = (
        [item for item in raw_globals if isinstance(item, str)]
        if isinstance(raw_globals, list)
        else []
    ) or default_globals

    raw_doc_deps = data.get("documentDependencies")
    doc_deps: dict[str, list[str]] = {}
    if isinstance(raw_doc_deps, dict):
        for key, value in raw_doc_deps.items():
            if isinstance(key, str) and isinstance(value, list):
                doc_deps[key] = [item for item in value if isinstance(item, str)]
    else:
        warn(f"invalid dependency map '{deps_path}': missing 'documentDependencies'")

    return globals_list, doc_deps


def _is_generic_keyword(keyword: str) -> bool:
    return keyword.startswith(GENERIC_KEYWORD_PREFIXES)


def _group_keyword_targets(
    targets: list[KeywordTarget],
    excluded: set[str],
) -> list[tuple[str, list[KeywordTarget]]]:
    grouped: dict[str, list[KeywordTarget]] = {}
    for kt in targets:
        if kt.file_path in excluded:
            continue
        grouped.setdefault(kt.file_path, []).append(kt)

    ordered: list[tuple[str, list[KeywordTarget]]] = []
    for file_path, items in grouped.items():
        sorted_items = sorted(
            items,
            key=lambda item: (_is_generic_keyword(item.keyword), item.keyword),
        )
        ordered.append((file_path, sorted_items))

    return sorted(
        ordered,
        key=lambda entry: (
            all(_is_generic_keyword(item.keyword) for item in entry[1]),
            entry[0],
        ),
    )


def _collect_doc_references(
    repo_root: Path,
    docs: list[str],
) -> tuple[list[KeywordTarget], list[str]]:
    kw_targets: list[KeywordTarget] = []
    links: list[str] = []
    for doc in docs:
        cache = query_doc_cache(repo_root, doc)
        doc_links = cache.link_targets if cache.in_db else fallback_markdown_links(repo_root, doc)
        kw_targets.extend(cache.keyword_targets)
        for lnk in doc_links:
            if lnk.endswith(".md") and lnk not in links:
                links.append(lnk)
    return kw_targets, links


def _collect_fresh_references(
    repo_root: Path,
    newly_read_docs: list[str],
    read_set: set[str],
    reminded_set: set[str],
    path_to_deps: dict[str, list[str]],
) -> tuple[list[str], bool, list[tuple[str, list[KeywordTarget]]], list[str]]:
    kw_targets, links = _collect_doc_references(repo_root, newly_read_docs)

    arch_deps: list[str] = []
    for doc in newly_read_docs:
        for dep in path_to_deps.get(doc, []):
            if dep not in read_set and dep not in reminded_set and dep not in arch_deps:
                arch_deps.append(dep)

    show_dep_resolution = (
        bool(arch_deps)
        and DEP_RESOLUTION_DOC not in read_set
        and DEP_RESOLUTION_DOC not in reminded_set
        and DEP_RESOLUTION_DOC not in arch_deps
    )
    excluded_kw = read_set | reminded_set | set(arch_deps)
    kw_groups = _group_keyword_targets(kw_targets, excluded_kw)
    shown_kw_files = {file_path for file_path, _ in kw_groups[:MAX_KEYWORD_FILES]}
    excluded_links = excluded_kw | shown_kw_files
    if show_dep_resolution:
        excluded_links.add(DEP_RESOLUTION_DOC)
    fresh_links = [lnk for lnk in links if lnk not in excluded_links]
    return arch_deps, show_dep_resolution, kw_groups, fresh_links


def _append_requirement_section(lines: list[str], missing_req_docs: list[str]) -> None:
    lines.append("")
    if missing_req_docs:
        lines.append("1. 【必須】要件・リソース制約ドキュメント（未読）:")
        for req in missing_req_docs:
            lines.append(f"   - `{req}`")
        lines.append(
            f"   ※ 最小構成制約・禁止事項は `{REQ_DOC}` および `{RESOURCE_DOC}` の正本を毎回確認すること。"
        )
        return
    lines.append(
        f"1. 【リソース要件リマインダ】判断前に `{REQ_DOC}` および `{RESOURCE_DOC}` の制約適合を確認すること。"
    )


def _append_arch_section(
    lines: list[str],
    state: HookState,
    fresh_arch_deps: list[str],
    show_dep_resolution: bool,
) -> None:
    if not fresh_arch_deps:
        return
    lines.append("")
    lines.append(
        "2. 【クリーンアーキテクチャ依存先】document_dependencies.json 上の直接依存ドキュメント（未読）:"
    )
    for dep in fresh_arch_deps:
        lines.append(f"   - `{dep}`")
        if dep not in state.reminded_targets:
            state.reminded_targets.append(dep)
    if show_dep_resolution:
        lines.append(f"   - (依存解決方針: `{DEP_RESOLUTION_DOC}`)")
        if DEP_RESOLUTION_DOC not in state.reminded_targets:
            state.reminded_targets.append(DEP_RESOLUTION_DOC)


def _append_keyword_section(
    lines: list[str],
    state: HookState,
    kw_groups: list[tuple[str, list[KeywordTarget]]],
) -> None:
    if not kw_groups:
        return
    lines.append("")
    lines.append("3. 【キーワード・識別子リンク先（定義元）】参照中の定義ファイル（未読）:")
    for file_path, items in kw_groups[:MAX_KEYWORD_FILES]:
        preview = ", ".join(
            f"`{item.keyword}`" + (f"(#L{item.line_number})" if item.line_number > 0 else "")
            for item in items[:MAX_KEYS_PER_FILE]
        )
        extra = len(items) - MAX_KEYS_PER_FILE
        suffix = f" ほか {extra} 件" if extra > 0 else ""
        lines.append(f"   - `{file_path}`: {preview}{suffix}")
        if file_path not in state.reminded_targets:
            state.reminded_targets.append(file_path)
    remaining_files = len(kw_groups) - MAX_KEYWORD_FILES
    if remaining_files > 0:
        lines.append(f"   - ...ほか {remaining_files} ファイル")


def _append_links_section(
    lines: list[str],
    state: HookState,
    fresh_links: list[str],
) -> None:
    if not fresh_links:
        return
    lines.append("")
    lines.append("4. 【ドキュメント内リンク先】関連リンク（未読）:")
    for lnk in fresh_links[:MAX_LINK_TARGETS]:
        lines.append(f"   - `{lnk}`")
        if lnk not in state.reminded_targets:
            state.reminded_targets.append(lnk)
    remaining = len(fresh_links) - MAX_LINK_TARGETS
    if remaining > 0:
        lines.append(f"   - ...ほか {remaining} 件")


def build_guidance_message(
    repo_root: Path,
    state: HookState,
    newly_read_docs: list[str],
) -> str | None:
    read_set = set(state.read_files)
    reminded_set = set(state.reminded_targets)
    global_reqs, path_to_deps = load_document_dependencies(repo_root)

    # 未読の必須文書は見落とし防止のため reminded_targets に記録せず毎回通知する。
    missing_req_docs = [
        req for req in global_reqs if req not in read_set and req not in newly_read_docs
    ]
    fresh_arch_deps, show_dep_resolution, kw_groups, fresh_links = _collect_fresh_references(
        repo_root,
        newly_read_docs,
        read_set,
        reminded_set,
        path_to_deps,
    )

    if not missing_req_docs and not fresh_arch_deps and not kw_groups and not fresh_links:
        return None

    lines = [f"[Document Dependency & Requirement Hook] 読込済み: {', '.join(newly_read_docs)}"]
    _append_requirement_section(lines, missing_req_docs)
    _append_arch_section(lines, state, fresh_arch_deps, show_dep_resolution)
    _append_keyword_section(lines, state, kw_groups)
    _append_links_section(lines, state, fresh_links)
    lines.append("")
    lines.append(
        "設計・実装・レビューの判断を下す前に、上記の未読ドキュメントを読んで確認してください。"
    )
    return "\n".join(lines)


def handle_post_tool_use(payload: HookInputPayload, repo_root: Path) -> HookOutputPayload:
    err = payload.get("error")
    if isinstance(err, str) and err:
        return {}

    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        return {}
    tool_name = tool_call.get("name")
    if isinstance(tool_name, str) and tool_name and tool_name not in TARGET_TOOL_NAMES:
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

    s_path = state_file_path(payload)
    with locked_state(s_path) as state:
        if rel_path not in state.read_files:
            state.read_files.append(rel_path)
        if rel_path not in state.pending_docs:
            state.pending_docs.append(rel_path)
        save_state(s_path, state)
    return {}


def take_pending_guidance(payload: HookInputPayload, repo_root: Path) -> str | None:
    """Drain the docs read since the last call and build their guidance message."""
    s_path = state_file_path(payload)
    with locked_state(s_path) as state:
        if not state.pending_docs:
            return None
        newly_read = list(state.pending_docs)
        state.pending_docs.clear()
        msg = build_guidance_message(repo_root, state, newly_read)
        save_state(s_path, state)
    return msg


def handle_pre_invocation(payload: HookInputPayload, repo_root: Path) -> HookOutputPayload:
    msg = take_pending_guidance(payload, repo_root)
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


def from_claude_payload(payload: ClaudeHookInputPayload) -> HookInputPayload:
    """Convert a Claude Code payload to the Antigravity shape shared by the handlers."""
    # サブエージェントは親と session_id を共有するが文脈は別なので、既読状態を分ける。
    ids = [payload.get("session_id"), payload.get("agent_id")]
    result: HookInputPayload = {
        "conversationId": "_".join(["claude", *(i for i in ids if isinstance(i, str) and i)]),
    }
    cwd = payload.get("cwd")
    if isinstance(cwd, str):
        result["cwd"] = cwd
    tool_input = payload.get("tool_input")
    if payload.get("tool_name") == CLAUDE_READ_TOOL_NAME and isinstance(tool_input, dict):
        file_path = tool_input.get("file_path")
        if isinstance(file_path, str):
            result["toolCall"] = {"name": "read_file", "args": {"path": file_path}}
    return result


def handle_claude_event(payload: ClaudeHookInputPayload) -> HookOutputPayload:
    event = payload.get("hook_event_name")
    if event != "PostToolUse":
        warn(f"unsupported hook_event_name: {event!r}")
        return {}
    common = from_claude_payload(payload)
    repo_root = resolve_repo_root(common)
    handle_post_tool_use(common, repo_root)
    msg = take_pending_guidance(common, repo_root)
    if not msg:
        return {}
    return {"hookSpecificOutput": {"hookEventName": event, "additionalContext": msg}}


def handle_antigravity_event(payload: HookInputPayload) -> HookOutputPayload:
    repo_root = resolve_repo_root(payload)
    event = payload.get("hookEventName")
    if event == "PostToolUse":
        return handle_post_tool_use(payload, repo_root)
    if event == "PreInvocation":
        return handle_pre_invocation(payload, repo_root)
    warn(f"unsupported hookEventName: {event!r}")
    return {}


def main() -> int:
    raw = sys.stdin.read()
    if not raw.strip():
        print("{}")
        return 0

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        warn(f"invalid stdin JSON: {exc}")
        print("{}")
        return 0

    if not isinstance(payload, dict):
        warn("invalid stdin payload: expected JSON object")
        print("{}")
        return 0

    try:
        if "hook_event_name" in payload:
            out = handle_claude_event(payload)
        else:
            out = handle_antigravity_event(payload)
    except OSError as exc:
        warn(f"hook I/O failure: {exc}")
        out = {}

    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
