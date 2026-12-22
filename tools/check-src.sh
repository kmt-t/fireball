#!/bin/bash
# Fireball Source Code Quality Gate & Verification Runner (Bash)
# Runs lint/lizard checks (tools/lint.sh) and formal models without calling LLMs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

GROUP="all"
OPTIMIZED=0
FILES=()

usage() {
    cat <<'EOF'
Fireball Source Code Quality Check

Usage:
  ./tools/check-src.sh [OPTIONS] [FILES...]

Options:
  -g, --group <name> Source group to verify: cpp, python, concepts, formal, pysim, ts, sh, all (default: all).
  -c, --config <path> Ignored legacy option kept for compatibility.
  --optimized         Compare valid PySIM/QA behavior under Python 0, -O, and -OO.
  -h, --help          Show this help message.
EOF
    exit 0
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -g|--group)  GROUP="$2"; shift 2 ;;
        -c|--config) shift 2 ;;
        --optimized) OPTIMIZED=1; shift ;;
        -h|--help)   usage ;;
        *) FILES+=("$1"); shift ;;
    esac
done

GRP="$(echo "$GROUP" | tr '[:upper:]' '[:lower:]')"
FAILED=0

LINT_ARGS=("-g" "$GRP")
if [[ ${#FILES[@]} -gt 0 ]]; then
    LINT_ARGS+=("${FILES[@]}")
fi
bash "$SCRIPT_DIR/lint.sh" "${LINT_ARGS[@]}" || FAILED=1

if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
    echo "=== Formal model checks ==="
    if [[ -x ".venv/bin/python" ]]; then
        .venv/bin/python experiments/model_checking/runner.py || FAILED=1
    elif [[ -d ".venv/lib/python3.13/site-packages" ]]; then
        PYTHONPATH=".venv/lib/python3.13/site-packages${PYTHONPATH:+:$PYTHONPATH}" \
            python3 experiments/model_checking/runner.py || FAILED=1
    else
        echo "[ERROR] Python environment for model_checking not found." >&2
        FAILED=1
    fi
fi

if [[ $OPTIMIZED -eq 1 ]]; then
    echo "=== PySIM optimized comparison ==="
    .venv/bin/python experiments/pysim/qa/run_all.py --optimized || FAILED=1
fi

exit "$FAILED"
