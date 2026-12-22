#!/bin/bash
# Fireball Source Code Formatter (Bash)
# Applies formatters (Ruff for Python, clang-format for C++) without calling LLMs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

GROUP="all"

usage() {
    cat <<'EOF'
Fireball Source Code Formatter

Usage:
  ./tools/format-src.sh [OPTIONS] [FILES...]

Options:
  -g, --group <name> Source group to format: cpp, python, concepts, formal, pysim, all (default: all).
  -h, --help          Show this help message.
EOF
    exit 0
}

FILES=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        -g|--group)  GROUP="$2"; shift 2 ;;
        -c|--config) shift 2 ;;
        -h|--help)   usage ;;
        *) FILES+=("$1"); shift ;;
    esac
done

PY_FILES=()
CPP_FILES=()

if [[ ${#FILES[@]} -gt 0 ]]; then
    for f in "${FILES[@]}"; do
        case "$f" in
            *.py) PY_FILES+=("$f") ;;
            *.hxx|*.cxx|*.c|*.h|*.cpp) CPP_FILES+=("$f") ;;
        esac
    done
else
    GRP=$(echo "$GROUP" | tr '[:upper:]' '[:lower:]')
    if [[ "$GRP" == "all" || "$GRP" == "cpp" ]]; then
        for d in inc src; do
            if [[ -d "$d" ]]; then
                while IFS= read -r f; do
                    CPP_FILES+=("$f")
                done < <(find "$d" -type f \( -name "*.hxx" -o -name "*.cxx" -o -name "*.c" -o -name "*.h" -o -name "*.cpp" \) | sort)
            fi
        done
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" ]]; then
        if [[ -d "docs" ]]; then
            while IFS= read -r f; do
                PY_FILES+=("$f")
            done < <(find docs -type f -name "*_concept.py" | sort)
        fi
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
        if [[ -d "experiments/model_checking/models" ]]; then
            while IFS= read -r f; do
                PY_FILES+=("$f")
            done < <(find experiments/model_checking/models -type f -name "*_model.py" | sort)
        fi
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "pysim" ]]; then
        if [[ -d "experiments/pysim" ]]; then
            while IFS= read -r f; do
                PY_FILES+=("$f")
            done < <(find experiments/pysim -type f -name "*.py" | sort)
        fi
    fi
fi

if [[ ${#PY_FILES[@]} -gt 0 ]]; then
    if [[ -x ".venv/bin/ruff" ]]; then
        .venv/bin/ruff check --fix "${PY_FILES[@]}" || true
        .venv/bin/ruff format "${PY_FILES[@]}"
    else
        uv run --group shared ruff check --fix "${PY_FILES[@]}" || true
        uv run --group shared ruff format "${PY_FILES[@]}"
    fi
fi
if [[ ${#CPP_FILES[@]} -gt 0 ]] && command -v clang-format >/dev/null 2>&1; then
    clang-format -i "${CPP_FILES[@]}"
fi