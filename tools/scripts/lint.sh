#!/bin/bash
# Fireball repository-local lint and complexity (lizard) runner.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
cd "$REPO_ROOT"

GROUP="all"
FILES=()

usage() {
    cat <<'EOF'
Fireball Lint & Lizard Check

Usage:
  ./tools/scripts/lint.sh [OPTIONS] [FILES...]

Options:
  -g, --group <name> Target group: cpp, python, concepts, formal, ts, sh, all (default: all).
  -h, --help         Show this help message.
EOF
    exit 0
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -g|--group) GROUP="$2"; shift 2 ;;
        -h|--help)  usage ;;
        *) FILES+=("$1"); shift ;;
    esac
done

GRP="$(echo "$GROUP" | tr '[:upper:]' '[:lower:]')"
FAILED=0

run_lizard() {
    local targets=("$@")
    # src/allocator/malloc.c is vendored Doug Lea malloc (dlmalloc 2.8.6, MIT-0).
    local excludes=(-x "src/allocator/malloc.c")
    if [[ -x ".venv/bin/lizard" ]] && .venv/bin/lizard --version >/dev/null 2>&1; then
        .venv/bin/lizard -C 15 -L 100 -w "${excludes[@]}" "${targets[@]}"
    elif command -v lizard >/dev/null 2>&1; then
        lizard -C 15 -L 100 -w "${excludes[@]}" "${targets[@]}"
    elif [[ -d ".venv/lib/python3.13/site-packages" ]]; then
        PYTHONPATH=".venv/lib/python3.13/site-packages${PYTHONPATH:+:$PYTHONPATH}" \
            python3 -m lizard -C 15 -L 100 -w "${excludes[@]}" "${targets[@]}"
    elif command -v uv >/dev/null 2>&1; then
        uv run --offline --no-sync --group shared lizard -C 15 -L 100 -w "${excludes[@]}" "${targets[@]}"
    else
        echo "[ERROR] lizard not found." >&2
        return 1
    fi
}

run_ruff() {
    local targets=("$@")
    if [[ -x ".venv/bin/ruff" ]]; then
        .venv/bin/ruff check "${targets[@]}"
    elif command -v ruff >/dev/null 2>&1; then
        ruff check "${targets[@]}"
    elif command -v uv >/dev/null 2>&1; then
        uv run --offline --no-sync --group shared ruff check "${targets[@]}"
    else
        echo "[ERROR] ruff not found." >&2
        return 1
    fi
}

# 1. Shell syntax
if [[ "$GRP" == "all" || "$GRP" == "sh" ]]; then
    SH_TARGETS=()
    if [[ ${#FILES[@]} -gt 0 ]]; then
        for f in "${FILES[@]}"; do
            [[ "$f" == *.sh && -f "$f" ]] && SH_TARGETS+=("$f")
        done
    else
        SH_TARGETS=(tools/scripts/*.sh)
    fi
    if [[ ${#SH_TARGETS[@]} -gt 0 ]]; then
        echo "=== Shell syntax (bash -n) ==="
        bash -n "${SH_TARGETS[@]}" || FAILED=1
    fi
fi

# 2. TypeScript typecheck
if [[ "$GRP" == "all" || "$GRP" == "ts" ]]; then
    TSC_BIN="tools/spec-integrator/node_modules/.bin/tsc"
    if [[ -x "$TSC_BIN" ]]; then
        TS_PROJECTS=()
        CHECK_CLI=0
        CHECK_SIM=0
        for f in "${FILES[@]}"; do
            rel="$(realpath --relative-to=. "$f")"
            TS_PROJECTS+=("$rel")
            case "$rel" in
                tools/spec-integrator/*) CHECK_CLI=1 ;;
                experiments/tssim/*) CHECK_SIM=1 ;;
            esac
        done
        if [[ ${#FILES[@]} -eq 0 || $CHECK_CLI -eq 1 ]]; then
            echo "=== TypeScript (tools/spec-integrator) ==="
            npm --prefix tools/spec-integrator run typecheck || FAILED=1
        fi
        if [[ ${#FILES[@]} -eq 0 || $CHECK_SIM -eq 1 ]]; then
            if [[ -f "experiments/tssim/package.json" ]]; then
                echo "=== TypeScript (experiments/tssim) ==="
                npm --prefix experiments/tssim run typecheck || FAILED=1
                if [[ -d "experiments/tssim/src" ]]; then
                    echo "=== TypeScript complexity (lizard: experiments/tssim/src) ==="
                    run_lizard experiments/tssim/src || FAILED=1
                fi
            fi
        fi
        TS_SKILL_TARGETS=()
        if [[ ${#FILES[@]} -gt 0 ]]; then
            for f in "${TS_PROJECTS[@]}"; do
                [[ "$f" == *.ts && "$f" != tools/spec-integrator/* && "$f" != experiments/tssim/* && -f "$f" ]] && TS_SKILL_TARGETS+=("$f")
            done
        else
            while IFS= read -r f; do TS_SKILL_TARGETS+=("$f"); done < <(find .agents/skills -type f -name "*.ts" 2>/dev/null | sort)
        fi
        if [[ ${#TS_SKILL_TARGETS[@]} -gt 0 ]]; then
            echo "=== TypeScript (standalone scripts) ==="
            "$TSC_BIN" \
                --strict --noUncheckedIndexedAccess --erasableSyntaxOnly --verbatimModuleSyntax \
                --allowImportingTsExtensions --noImplicitOverride --noFallthroughCasesInSwitch \
                --target ES2023 --module es2022 --moduleResolution bundler --lib ES2023 \
                --types node --typeRoots tools/spec-integrator/node_modules/@types \
                --skipLibCheck --noEmit \
                "${TS_SKILL_TARGETS[@]}" || FAILED=1
        fi
    else
        echo "[ERROR] tsc not found at $TSC_BIN (run: npm ci --prefix tools/spec-integrator)" >&2
        FAILED=1
    fi
fi

# 3. C/C++ complexity (lizard)
if [[ "$GRP" == "all" || "$GRP" == "cpp" ]]; then
    LIZARD_TARGETS=()
    if [[ ${#FILES[@]} -gt 0 ]]; then
        for f in "${FILES[@]}"; do
            case "$f" in
                *.hxx|*.cxx|*.c|*.h|*.cpp) [[ -f "$f" ]] && LIZARD_TARGETS+=("$f") ;;
            esac
        done
    else
        for d in inc src; do
            [[ -d "$d" ]] && LIZARD_TARGETS+=("$d")
        done
    fi
    if [[ ${#LIZARD_TARGETS[@]} -gt 0 ]]; then
        echo "=== C/C++ complexity (lizard) ==="
        run_lizard "${LIZARD_TARGETS[@]}" || FAILED=1
    fi
fi

# 4. Python lint (ruff)
if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" || "$GRP" == "formal" ]]; then
    RUFF_TARGETS=()
    if [[ ${#FILES[@]} -gt 0 ]]; then
        for f in "${FILES[@]}"; do
            [[ "$f" == *.py && -f "$f" ]] && RUFF_TARGETS+=("$f")
        done
    else
        if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "concepts" ]]; then
            while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find docs -type f -name "*_concept.py" 2>/dev/null | sort)
        fi
        if [[ "$GRP" == "all" || "$GRP" == "python" || "$GRP" == "formal" ]]; then
            RUFF_TARGETS+=(experiments/model_checking/check_coos_spec.py)
            while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find experiments/model_checking/models -type f -name "*_model.py" 2>/dev/null | sort)
        fi
        if [[ "$GRP" == "all" || "$GRP" == "python" ]]; then
            while IFS= read -r f; do RUFF_TARGETS+=("$f"); done < <(find .agents/hooks -type f -name "*.py" 2>/dev/null | sort)
        fi
    fi
    if [[ ${#RUFF_TARGETS[@]} -gt 0 ]]; then
        echo "=== Python lint (ruff check) ==="
        run_ruff "${RUFF_TARGETS[@]}" || FAILED=1
    fi
    if [[ "$GRP" == "all" || "$GRP" == "python" ]] && [[ -d ".agents/hooks" ]]; then
        HOOK_LIZARD_TARGETS=()
        if [[ ${#FILES[@]} -gt 0 ]]; then
            for f in "${FILES[@]}"; do
                [[ -f "$f" ]] || continue
                rel="$(realpath --relative-to=. "$f")"
                [[ "$rel" == .agents/hooks/*.py ]] && HOOK_LIZARD_TARGETS+=("$rel")
            done
        else
            while IFS= read -r f; do HOOK_LIZARD_TARGETS+=("$f"); done < <(find .agents/hooks -type f -name "*.py" 2>/dev/null | sort)
        fi
        if [[ ${#HOOK_LIZARD_TARGETS[@]} -gt 0 ]]; then
            echo "=== Python complexity (lizard: .agents/hooks) ==="
            run_lizard "${HOOK_LIZARD_TARGETS[@]}" || FAILED=1
        fi
    fi
fi

exit "$FAILED"
