#!/usr/bin/env python3
"""Unit tests for .agents/hooks.json, .agents/settings.json and doc_read_guard.py."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

HOOKS_DIR = Path(__file__).resolve().parent
AGENTS_DIR = HOOKS_DIR.parent
REPO_ROOT = AGENTS_DIR.parent
HOOKS_JSON = AGENTS_DIR / "hooks.json"
CLAUDE_SETTINGS = REPO_ROOT / ".claude" / "settings.json"
SCRIPT_PATH = HOOKS_DIR / "doc_read_guard.py"

sys.path.insert(0, str(HOOKS_DIR))
import doc_read_guard as guard

FLAT_EVENTS = frozenset({"SessionStart", "PreInvocation", "PostInvocation", "Stop"})
GROUPED_EVENTS = frozenset({"PreToolUse", "PostToolUse"})


def _create_mock_db(repo: Path) -> None:
    db_dir = repo / ".spec-integrator"
    db_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_dir / "doc_cache.db")
    conn.executescript(
        """
        CREATE TABLE documents (file_path TEXT PRIMARY KEY);
        CREATE TABLE keyword_references (
            keyword TEXT, file_path TEXT, relation_type TEXT, line_number INTEGER
        );
        CREATE TABLE identifier_references (
            family TEXT, identifier TEXT, expanded_ids TEXT, file_path TEXT
        );
        CREATE TABLE identifiers (
            family TEXT, normalized_id TEXT, file_path TEXT, line INTEGER
        );
        CREATE TABLE document_links (
            source_file TEXT, target_path TEXT, is_valid INTEGER
        );
        INSERT INTO documents VALUES ('components/a.md');
        INSERT INTO keyword_references VALUES
            ('META_Alpha', 'components/a.md', 'refers_to', 1),
            ('META_Alpha', 'architecture/meta.md', 'defines', 10),
            ('GLOBAL_Beta', 'components/a.md', 'refers_to', 2),
            ('GLOBAL_Beta', 'architecture/meta.md', 'defines', 20),
            ('Comp_Core', 'components/a.md', 'refers_to', 3),
            ('Comp_Core', 'components/b.md', 'defines', 30),
            ('Comp_Extra', 'components/a.md', 'refers_to', 4),
            ('Comp_Extra', 'components/c.md', 'defines', 40);
        INSERT INTO identifier_references VALUES
            ('TEST', 'TEST-X-01', '["TEST-X-01","TEST-X-02"]', 'docs/components/a.md');
        INSERT INTO identifiers VALUES
            ('TEST', 'TEST-X-01', 'docs/qa/x_test_spec.md', 11),
            ('TEST', 'TEST-X-02', 'docs/qa/y_test_spec.md', 22);
        INSERT INTO document_links VALUES
            ('components/a.md', 'docs/components/b.md', 1),
            ('components/a.md', 'docs/components/c.md', 1),
            ('components/a.md', 'docs/components/d.md', 1),
            ('components/a.md', 'docs/architecture/dependency_resolution.md', 1);
        """
    )
    conn.commit()
    conn.close()


def _create_mock_repo(root: Path) -> None:
    files = [
        "docs/requires/requirement_list.md",
        "docs/architecture/resource_budget_estimation.md",
        "docs/architecture/dependency_resolution.md",
        "docs/architecture/meta.md",
        "docs/components/a.md",
        "docs/components/b.md",
        "docs/components/c.md",
        "docs/components/d.md",
        "docs/components/e.md",
        "docs/qa/x_test_spec.md",
        "docs/qa/y_test_spec.md",
    ]
    for rel in files:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("# doc\n", encoding="utf-8")

    deps = {
        "globalRequiredDocuments": [
            "docs/requires/requirement_list.md",
            "docs/architecture/resource_budget_estimation.md",
        ],
        "documentDependencies": {
            "docs/components/a.md": ["docs/components/b.md"],
        },
    }
    deps_path = root / "docs/architecture/document_dependencies.json"
    deps_path.write_text(json.dumps(deps), encoding="utf-8")
    _create_mock_db(root)


class HooksJsonSchemaTest(unittest.TestCase):
    def test_hooks_json_matches_antigravity_contract(self) -> None:
        config = json.loads(HOOKS_JSON.read_text(encoding="utf-8"))
        self.assertIsInstance(config, dict)
        self.assertGreater(len(config), 0)

        for hook_name, spec in config.items():
            self.assertIsInstance(hook_name, str)
            self.assertIsInstance(spec, dict)
            for event_name, entries in spec.items():
                if event_name == "enabled":
                    self.assertIsInstance(entries, bool)
                    continue
                self.assertIsInstance(entries, list)
                if event_name in FLAT_EVENTS:
                    for handler in entries:
                        self._assert_handler(handler)
                elif event_name in GROUPED_EVENTS:
                    for group in entries:
                        self.assertIsInstance(group, dict)
                        self.assertIn("matcher", group)
                        self.assertIn("hooks", group)
                        for handler in group["hooks"]:
                            self._assert_handler(handler)
                else:
                    self.fail(f"Unknown event name: {event_name}")

    def _assert_handler(self, handler: dict[str, str | int]) -> None:
        self.assertIsInstance(handler, dict)
        self.assertNotIn("hooks", handler)
        self.assertEqual(handler.get("type", "command"), "command")
        command = handler.get("command")
        self.assertIsInstance(command, str)
        self.assertIn("doc_read_guard.py", command)
        self.assertTrue((AGENTS_DIR / "hooks" / "doc_read_guard.py").exists())
        timeout = handler.get("timeout", 30)
        self.assertIsInstance(timeout, int)
        self.assertGreater(timeout, 0)


class ClaudeCodeHookTest(unittest.TestCase):
    """Run the command registered in .claude/settings.json with Claude Code payloads."""

    def _run(
        self,
        tmp: str,
        rel: str,
        tool: str = "Read",
        agent_id: str | None = None,
    ) -> guard.HookOutputPayload:
        config = json.loads(CLAUDE_SETTINGS.read_text(encoding="utf-8"))
        (group,) = config["hooks"]["PostToolUse"]
        self.assertEqual(group["matcher"], "Read")
        (handler,) = group["hooks"]
        self.assertEqual(handler["type"], "command")
        root = Path(tmp) / "repo"
        payload = {
            "session_id": "s1",
            "cwd": str(root),
            "hook_event_name": "PostToolUse",
            "tool_name": tool,
            "tool_input": {"file_path": str(root / rel)},
        }
        if agent_id is not None:
            payload["agent_id"] = agent_id
        proc = subprocess.run(
            handler["command"],
            shell=True,
            cwd=tmp,
            env={**os.environ, "CLAUDE_PROJECT_DIR": str(REPO_ROOT), "TMPDIR": tmp},
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr, "")
        return json.loads(proc.stdout)

    def test_read_injects_context_and_dedups_per_agent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _create_mock_repo(Path(tmp) / "repo")
            out = self._run(tmp, "docs/components/a.md")
            self.assertEqual(set(out), {"hookSpecificOutput"})
            specific = out["hookSpecificOutput"]
            self.assertEqual(specific["hookEventName"], "PostToolUse")
            self.assertIn("docs/requires/requirement_list.md", specific["additionalContext"])
            self.assertIn("docs/components/b.md", specific["additionalContext"])

            again = self._run(tmp, "docs/components/a.md")
            self.assertNotIn(
                "docs/components/b.md", again["hookSpecificOutput"]["additionalContext"]
            )
            sub = self._run(tmp, "docs/components/a.md", agent_id="sub")
            self.assertIn("docs/components/b.md", sub["hookSpecificOutput"]["additionalContext"])

    def test_other_tools_and_non_docs_are_silent(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _create_mock_repo(Path(tmp) / "repo")
            self.assertEqual(self._run(tmp, "docs/components/a.md", tool="Edit"), {})
            self.assertEqual(self._run(tmp, "src/main.cxx"), {})


class DocReadGuardTest(unittest.TestCase):
    def _base_payload(
        self,
        repo: Path,
        artifact_dir: Path,
        event: str,
        conv_id: str = "conv-1",
    ) -> guard.HookInputPayload:
        return {
            "conversationId": conv_id,
            "hookEventName": event,
            "cwd": str(repo),
            "artifactDirectoryPath": str(artifact_dir),
        }

    def test_error_and_unrelated_tool_are_ignored(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            art = Path(tmp) / "art"
            _create_mock_repo(root)

            err_payload = self._base_payload(root, art, "PostToolUse")
            err_payload["error"] = "file not found"
            err_payload["toolCall"] = {
                "name": "read_file",
                "args": {"Path": str(root / "docs/components/a.md")},
            }
            guard.handle_post_tool_use(err_payload, root)

            other_payload = self._base_payload(root, art, "PostToolUse")
            other_payload["toolCall"] = {
                "name": "run_command",
                "args": {"Path": str(root / "docs/components/a.md")},
            }
            guard.handle_post_tool_use(other_payload, root)

            pre_payload = self._base_payload(root, art, "PreInvocation")
            self.assertEqual(guard.handle_pre_invocation(pre_payload, root), {})

    def test_dedup_priority_expanded_ids_and_repeat_req_reminder(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            art = Path(tmp) / "art"
            _create_mock_repo(root)

            post_a = self._base_payload(root, art, "PostToolUse")
            post_a["toolCall"] = {
                "name": "read_file",
                "args": {"Path": str(root / "docs/components/a.md")},
            }
            guard.handle_post_tool_use(post_a, root)

            out_a = guard.handle_pre_invocation(
                self._base_payload(root, art, "PreInvocation"),
                root,
            )
            msg_a = out_a["injectSteps"][0]["systemMessage"]["systemMessage"]

            self.assertIn("docs/requires/requirement_list.md", msg_a)
            self.assertIn("docs/architecture/resource_budget_estimation.md", msg_a)
            self.assertNotIn("21,504", msg_a)
            self.assertNotIn("32,768", msg_a)
            self.assertNotIn("98,304", msg_a)
            self.assertNotIn("20 KSLOC", msg_a)

            self.assertEqual(msg_a.count("docs/components/b.md"), 1)
            self.assertEqual(msg_a.count("docs/components/c.md"), 1)
            self.assertEqual(msg_a.count("docs/architecture/dependency_resolution.md"), 1)
            self.assertIn("TEST-X-02", msg_a)
            self.assertIn("docs/qa/y_test_spec.md", msg_a)
            self.assertLess(
                msg_a.index("docs/components/c.md"),
                msg_a.index("docs/architecture/meta.md"),
            )
            self.assertIn("docs/components/d.md", msg_a)

            state_path = art / "scratch" / "doc_read_guard_conv-1.json"
            self.assertTrue(state_path.exists())

            post_e = self._base_payload(root, art, "PostToolUse")
            post_e["toolCall"] = {
                "name": "read_file",
                "args": {"Path": str(root / "docs/components/e.md")},
            }
            guard.handle_post_tool_use(post_e, root)
            out_e = guard.handle_pre_invocation(
                self._base_payload(root, art, "PreInvocation"),
                root,
            )
            msg_e = out_e["injectSteps"][0]["systemMessage"]["systemMessage"]
            self.assertIn("docs/requires/requirement_list.md", msg_e)
            self.assertIn("docs/architecture/resource_budget_estimation.md", msg_e)

    def test_overflow_kw_file_is_not_marked_reminded(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            _create_mock_repo(root)
            targets = [
                guard.KeywordTarget(f"KW_{i}", f"docs/components/f{i}.md", i)
                for i in range(guard.MAX_KEYWORD_FILES + 2)
            ]
            lines: list[str] = []
            state = guard.HookState()
            groups = guard._group_keyword_targets(targets, set())
            guard._append_keyword_section(lines, state, groups)

            self.assertEqual(len(state.reminded_targets), guard.MAX_KEYWORD_FILES)
            self.assertIn("...ほか 2 ファイル", "\n".join(lines))

    def test_dep_resolution_dedup_keeps_keyword_section_and_avoids_arch_dup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            _create_mock_repo(root)
            conn = sqlite3.connect(root / ".spec-integrator/doc_cache.db")
            conn.execute(
                "INSERT INTO keyword_references VALUES "
                "('DepPolicy', 'components/a.md', 'refers_to', 5), "
                "('DepPolicy', 'architecture/dependency_resolution.md', 'defines', 12)"
            )
            conn.commit()
            conn.close()

            state = guard.HookState(read_files=["docs/components/a.md"])
            msg = guard.build_guidance_message(root, state, ["docs/components/a.md"])
            assert msg is not None
            _, link_section = msg.split("4. 【ドキュメント内リンク先】", 1)
            self.assertIn(f"(依存解決方針: `{guard.DEP_RESOLUTION_DOC}`)", msg)
            self.assertIn("`DepPolicy`(#L12)", msg)
            self.assertNotIn(guard.DEP_RESOLUTION_DOC, link_section)
            self.assertEqual(msg.count(guard.DEP_RESOLUTION_DOC), 2)

            deps_path = root / "docs/architecture/document_dependencies.json"
            deps = json.loads(deps_path.read_text(encoding="utf-8"))
            deps["documentDependencies"]["docs/components/a.md"].append(guard.DEP_RESOLUTION_DOC)
            deps_path.write_text(json.dumps(deps), encoding="utf-8")

            state_direct = guard.HookState(read_files=["docs/components/a.md"])
            msg_direct = guard.build_guidance_message(root, state_direct, ["docs/components/a.md"])
            assert msg_direct is not None
            self.assertNotIn("(依存解決方針:", msg_direct)
            self.assertEqual(msg_direct.count(guard.DEP_RESOLUTION_DOC), 1)

    def test_fallback_markdown_links_skips_code_fences(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            _create_mock_repo(root)
            sample = root / "AGENTS.md"
            sample.write_text(
                "\n".join(
                    [
                        "See [real](docs/components/b.md).",
                        "```markdown",
                        "See [fenced](docs/components/c.md).",
                        "```",
                        "~~~md",
                        "See [tilde](docs/components/d.md).",
                        "~~~",
                    ]
                ),
                encoding="utf-8",
            )
            links = guard.fallback_markdown_links(root, "AGENTS.md")
            self.assertEqual(links, ["docs/components/b.md"])

    def test_resolve_repo_root_falls_back_from_external_cwd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            payload: guard.HookInputPayload = {"cwd": tmp, "workspacePaths": [tmp]}
            self.assertEqual(guard.resolve_repo_root(payload), REPO_ROOT.resolve())

    def test_concurrent_post_tool_use_preserves_all_docs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            art = Path(tmp) / "art"
            _create_mock_repo(root)
            doc_names = [f"docs/components/p{i}.md" for i in range(12)]
            for rel in doc_names:
                (root / rel).write_text("# doc\n", encoding="utf-8")

            def worker(rel: str) -> None:
                payload = self._base_payload(root, art, "PostToolUse", conv_id="race")
                payload["toolCall"] = {
                    "name": "read_file",
                    "args": {"Path": str(root / rel)},
                }
                guard.handle_post_tool_use(payload, root)

            threads = [threading.Thread(target=worker, args=(rel,)) for rel in doc_names]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            state = guard.load_state(art / "scratch" / "doc_read_guard_race.json")
            self.assertEqual(set(state.read_files), set(doc_names))
            self.assertEqual(set(state.pending_docs), set(doc_names))

    def test_invalid_inputs_fail_open_with_stderr_diagnostics(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(SCRIPT_PATH)],
            cwd=AGENTS_DIR,
            input="{not-json",
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(proc.stdout.strip(), "{}")
        self.assertIn("invalid stdin JSON", proc.stderr)

    def test_corrupted_deps_json_and_expanded_ids_warn_on_stderr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            art = Path(tmp) / "art"
            _create_mock_repo(root)
            (root / "docs/architecture/document_dependencies.json").write_text(
                "{broken",
                encoding="utf-8",
            )
            conn = sqlite3.connect(root / ".spec-integrator/doc_cache.db")
            conn.execute(
                "INSERT INTO identifier_references VALUES ('TEST', 'TEST-X-01', '{bad', 'docs/components/a.md')"
            )
            conn.commit()
            conn.close()

            proc = subprocess.run(
                [sys.executable, str(SCRIPT_PATH)],
                cwd=AGENTS_DIR,
                input=json.dumps(
                    {
                        "conversationId": "bad-deps",
                        "hookEventName": "PostToolUse",
                        "cwd": str(root),
                        "artifactDirectoryPath": str(art),
                        "toolCall": {
                            "name": "read_file",
                            "args": {"Path": str(root / "docs/components/a.md")},
                        },
                    }
                ),
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0)
            pre = subprocess.run(
                [sys.executable, str(SCRIPT_PATH)],
                cwd=AGENTS_DIR,
                input=json.dumps(
                    {
                        "conversationId": "bad-deps",
                        "hookEventName": "PreInvocation",
                        "cwd": str(root),
                        "artifactDirectoryPath": str(art),
                    }
                ),
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(pre.returncode, 0)
            self.assertIn("failed to load dependency map", pre.stderr)
            self.assertIn("invalid expanded_ids JSON", pre.stderr)

    def test_corrupted_state_file_warns_and_recovers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            state_path.write_text("{broken", encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    (
                        f"import sys; sys.path.insert(0, {str(HOOKS_DIR)!r}); "
                        "import doc_read_guard as g; from pathlib import Path; "
                        f"s = g.load_state(Path({str(state_path)!r})); "
                        "assert s == g.HookState()"
                    ),
                ],
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIn("failed to load state", proc.stderr)


if __name__ == "__main__":
    unittest.main()
