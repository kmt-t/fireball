#!/bin/bash
# Fireball Source Code Quality Gate & Verification Runner (Bash)
# Runs static code checks, anti-sabotage rules, and tests without calling LLMs.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

GROUP="all"
CONFIG="spec-integrator.yaml"
OPTIMIZED=0

usage() {
    cat <<'EOF'
Fireball Source Code Quality Check

Usage:
  ./tools/check-src.sh [OPTIONS] [FILES...]

Options:
  -g, --group <name> Source group to verify: cpp, python, concepts, formal, pysim, all (default: all).
  -c, --config <path> Path to configuration file (default: spec-integrator.yaml).
  --optimized         Compare valid PySIM/QA behavior under Python 0, -O, and -OO.
  -h, --help          Show this help message.
EOF
    exit 0
}

FILES=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        -g|--group)  GROUP="$2"; shift 2 ;;
        -c|--config) CONFIG="$2"; shift 2 ;;
        --optimized) OPTIMIZED=1; shift ;;
        -h|--help)   usage ;;
        *) FILES+=("$1"); shift ;;
    esac
done

CMD_ARGS=("run" "--system-certs" "--project" "tools/spec-integrator"
          "python" "-m" "spec_integrator.cli" "check-src"
          "--config" "$CONFIG" "--group" "$GROUP")

GRP=$(echo "$GROUP" | tr '[:upper:]' '[:lower:]')

if [[ ${#FILES[@]} -gt 0 ]]; then
    CMD_ARGS+=("${FILES[@]}")
else
    COLLECTED=()
    if [[ "$GRP" == "all" || "$GRP" == "cpp" ]]; then
        for d in inc src experiments/pysim/native experiments/pysim/tier2_runtime/abi; do
            if [[ -d "$d" ]]; then
                while IFS= read -r f; do
                    COLLECTED+=("$f")
                done < <(find "$d" -type f \( -name "*.hxx" -o -name "*.cxx" -o -name "*.c" -o -name "*.h" -o -name "*.cpp" \) | sort)
            fi
        done
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" ]]; then
        if [[ -d "docs" ]]; then
            while IFS= read -r f; do
                COLLECTED+=("$f")
            done < <(find docs -type f -name "*_concept.py" | sort)
        fi
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
        if [[ -d "experiments/model_checking/models" ]]; then
            while IFS= read -r f; do
                COLLECTED+=("$f")
            done < <(find experiments/model_checking/models -type f -name "*_model.py" | sort)
        fi
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "pysim" ]]; then
        if [[ -d "experiments/pysim" ]]; then
            while IFS= read -r f; do
                COLLECTED+=("$f")
            done < <(find experiments/pysim -type f -name "*.py" | sort)
        fi
    fi
    if [[ ${#COLLECTED[@]} -gt 0 ]]; then
        CMD_ARGS+=("${COLLECTED[@]}")
    fi
fi

if uv "${CMD_ARGS[@]}"; then
    SOURCE_EXIT=0
else
    SOURCE_EXIT=$?
fi

if bash "$SCRIPT_DIR/check-verification-matrix.sh" --config "$CONFIG"; then
    MATRIX_EXIT=0
else
    MATRIX_EXIT=$?
fi

FORMAL_EXIT=0
if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
    .venv/bin/python experiments/model_checking/runner.py || FORMAL_EXIT=$?
fi

COMPLEXITY_EXIT=0
if [[ "$GRP" == "all" || "$GRP" == "cpp" ]]; then
    .venv/bin/lizard -C 15 -L 100 -w -x "src/allocator/malloc.c" inc src experiments/pysim/native experiments/pysim/tier2_runtime/abi || COMPLEXITY_EXIT=$?
fi

RUFF_EXIT=0
if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" || "$GRP" == "formal" || "$GRP" == "pysim" ]]; then
    RUFF_TARGETS=()
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" ]]; then
        while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find docs -type f -name "*_concept.py" 2>/dev/null | sort)
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
        while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find experiments/model_checking/models -type f -name "*_model.py" 2>/dev/null | sort)
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "pysim" ]]; then
        while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find experiments/pysim -type f -name "*.py" 2>/dev/null | sort)
    fi
    if [[ ${#RUFF_TARGETS[@]} -gt 0 ]]; then
        .venv/bin/ruff check "${RUFF_TARGETS[@]}" || RUFF_EXIT=$?
    fi
fi

SIZE_EXIT=0
if [[ "$GRP" == "all" || "$GRP" == "cpp" ]]; then
    .venv/bin/python tools/check_source_size.py || SIZE_EXIT=$?
fi
DEAD_PATHS_EXIT=0
if [[ "$GRP" == "all" || "$GRP" == "pysim" || "$GRP" == "python" ]]; then
    .venv/bin/python tools/check_dead_paths.py || DEAD_PATHS_EXIT=$?
fi
OPTIMIZED_EXIT=0
if [[ $OPTIMIZED -eq 1 ]]; then
    .venv/bin/python experiments/pysim/qa/run_all.py --optimized || OPTIMIZED_EXIT=$?
fi

if [[ $SOURCE_EXIT -ne 0 || $MATRIX_EXIT -ne 0 || $FORMAL_EXIT -ne 0 || $COMPLEXITY_EXIT -ne 0 || $RUFF_EXIT -ne 0 || $SIZE_EXIT -ne 0 || $DEAD_PATHS_EXIT -ne 0 || $OPTIMIZED_EXIT -ne 0 ]]; then
    exit 1
fi
exit 0
