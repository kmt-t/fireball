#!/bin/bash
# Fireball Source Code Quality Gate & Verification Runner (Bash)
# Runs lint/lizard checks (tools/scripts/lint.sh) and formal models without calling LLMs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

GROUP="all"
FILES=()

usage() {
    cat <<'EOF'
Fireball Source Code Quality Check

Usage:
  ./tools/scripts/check-src.sh [OPTIONS] [FILES...]

Options:
  -g, --group <name> Source group to verify: cpp, python, formal, ts, sh, all (default: all).
  -h, --help          Show this help message.
EOF
    exit 0
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -g|--group)  GROUP="$2"; shift 2 ;;
        -h|--help)   usage ;;
        *) FILES+=("$1"); shift ;;
    esac
done

GRP="$(echo "$GROUP" | tr '[:upper:]' '[:lower:]')"
case "$GRP" in
    cpp|python|formal|ts|sh|all) ;;
    *) echo "[ERROR] Unknown group: $GROUP" >&2; exit 1 ;;
esac
FAILED=0

LINT_ARGS=("-g" "$GRP")
if [[ ${#FILES[@]} -gt 0 ]]; then
    LINT_ARGS+=("${FILES[@]}")
fi
bash "$SCRIPT_DIR/lint.sh" "${LINT_ARGS[@]}" || FAILED=1

if [[ "$GRP" == "all" || "$GRP" == "python" ]]; then
    echo "=== [Fireball固有] Hook tests (.agents/hooks) ==="
    if [[ -x ".venv/bin/python" ]]; then
        .venv/bin/python -m unittest discover -s .agents/hooks -p "test_*.py" -v || FAILED=1
    else
        python3 -m unittest discover -s .agents/hooks -p "test_*.py" -v || FAILED=1
    fi
fi

if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
    echo "=== [Fireball固有] Formal model & IPC select trace checks ==="
    run_formal_models() {
        "$1" experiments/model_checking/runner.py || FAILED=1
        "$1" -m experiments.model_checking.check_coos_spec || FAILED=1
        node tools/fireball/ipc_select_trace/verify_ipc_select_trace.mjs "$1" || FAILED=1
    }
    if [[ -x ".venv/bin/python" ]]; then
        run_formal_models .venv/bin/python
    elif [[ -d ".venv/lib/python3.13/site-packages" ]]; then
        PYTHONPATH=".venv/lib/python3.13/site-packages${PYTHONPATH:+:$PYTHONPATH}" \
            run_formal_models python3
    else
        echo "[ERROR] Python environment for model_checking not found." >&2
        FAILED=1
    fi
    if [[ -d "experiments/lean4" ]]; then
        echo "=== [Fireball固有] Lean 4 formal proofs (lake build + no sorry/admit/axiom) ==="
        if node -e '
const fs = require("node:fs");
const path = require("node:path");
const files = ["experiments/lean4/Fireball.lean"];
for (const entry of fs.readdirSync("experiments/lean4/Fireball", { recursive: true })) {
  if (typeof entry === "string" && entry.endsWith(".lean")) {
    files.push(path.join("experiments/lean4/Fireball", entry));
  }
}
let bad = false;
for (const f of files) {
  const stripped = fs.readFileSync(f, "utf8").replace(/\/-[\s\S]*?-\//g, "").replace(/--[^\n]*/g, "");
  if (/\b(?:sorry|admit|axiom)\b/.test(stripped)) {
    console.error(`[ERROR] Forbidden keyword in ${f}`);
    bad = true;
  }
}
process.exit(bad ? 1 : 0);
'; then
            :
        else
            FAILED=1
        fi
        LAKE_BIN=""
        if command -v lake >/dev/null 2>&1; then
            LAKE_BIN="$(command -v lake)"
        elif [[ -x "$HOME/.elan/bin/lake" ]]; then
            LAKE_BIN="$HOME/.elan/bin/lake"
        fi
        if [[ -n "$LAKE_BIN" ]]; then
            (cd experiments/lean4 && "$LAKE_BIN" build) || FAILED=1
        else
            echo "[ERROR] lake not found (install elan for Lean 4 verification)." >&2
            FAILED=1
        fi
    fi
fi

exit "$FAILED"
