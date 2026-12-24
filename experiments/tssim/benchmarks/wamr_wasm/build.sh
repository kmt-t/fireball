#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
WAMR_ROOT="${REPO_ROOT}/third_party/wasm-micro-runtime"
OUT_DIR="${SCRIPT_DIR}/build"

mkdir -p "${OUT_DIR}"

CC="${CC:-clang}"
LD="${LD:-wasm-ld}"

COMMON_INCLUDES=(
  "-I${SCRIPT_DIR}/platform"
  "-I${SCRIPT_DIR}/platform/include"
  "-I${WAMR_ROOT}/core"
  "-I${WAMR_ROOT}/core/iwasm/include"
  "-I${WAMR_ROOT}/core/iwasm/common"
  "-I${WAMR_ROOT}/core/iwasm/interpreter"
  "-I${WAMR_ROOT}/core/shared/utils"
  "-I${WAMR_ROOT}/core/shared/platform/include"
  "-I${WAMR_ROOT}/core/shared/mem-alloc"
  "-I${WAMR_ROOT}/core/shared/mem-alloc/ems"
)

COMMON_DEFINES=(
  "-DBUILD_TARGET_X86_32"
  "-DWASM_ENABLE_INTERP=1"
  "-DWASM_ENABLE_AOT=0"
  "-DWASM_ENABLE_JIT=0"
  "-DWASM_ENABLE_FAST_JIT=0"
  "-DWASM_ENABLE_LAZY_JIT=0"
  "-DWASM_ENABLE_LIBC_BUILTIN=0"
  "-DWASM_ENABLE_LIBC_WASI=0"
  "-DWASM_ENABLE_MULTI_MODULE=0"
  "-DWASM_ENABLE_MINI_LOADER=0"
  "-DWASM_ENABLE_REF_TYPES=0"
  "-DWASM_ENABLE_SIMD=0"
  "-DWASM_ENABLE_GC=0"
  "-DWASM_ENABLE_BULK_MEMORY=1"
  "-DWASM_ENABLE_BULK_MEMORY_OPT=1"
  "-DWASM_ENABLE_THREAD_MGR=0"
  "-DWASM_ENABLE_SHARED_MEMORY=0"
  "-DWASM_ENABLE_MEMORY64=0"
  "-DWASM_ENABLE_MULTI_MEMORY=0"
  "-DWASM_ENABLE_TAIL_CALL=0"
  "-DWASM_ENABLE_LOG=0"
  "-DWASM_ENABLE_PERF_PROFILING=0"
  "-DWASM_ENABLE_DUMP_CALL_STACK=0"
  "-DWASM_ENABLE_APP_FRAMEWORK=0"
  "-DWASM_ENABLE_DEBUG_INTERP=0"
  "-DWASM_DISABLE_APP_ENTRY=1"
  "-DWASM_DISABLE_HW_BOUND_CHECK=1"
  "-DWASM_DISABLE_STACK_HW_BOUND_CHECK=1"
  "-DWASM_DISABLE_WRITE_GS_BASE=1"
  "-DWASM_DISABLE_WAKEUP_BLOCKING_OP=1"
  "-DWASM_ENABLE_INVOKE_NATIVE_GENERAL=1"
  "-DWASM_CPU_SUPPORTS_UNALIGNED_ADDR_ACCESS=1"
  "-DWASM_ENABLE_LABELS_AS_VALUES=0"
  "-DBH_MALLOC=wasm_runtime_malloc"
  "-DBH_FREE=wasm_runtime_free"
)

CFLAGS=(
  "--target=wasm32"
  "-O2"
  "-ffreestanding"
  "-ffunction-sections"
  "-fdata-sections"
  "-fvisibility=hidden"
  "-Wno-deprecated-non-prototype"
  "-Wno-unused-parameter"
  "-Wno-unused-function"
  "${COMMON_INCLUDES[@]}"
  "${COMMON_DEFINES[@]}"
)

COMMON_SRCS=(
  "${SCRIPT_DIR}/wamr_bench_harness.c"
  "${SCRIPT_DIR}/platform/wamr_platform.c"
  "${SCRIPT_DIR}/platform/freestanding_libc.c"
  "${WAMR_ROOT}/core/iwasm/common/wasm_exec_env.c"
  "${WAMR_ROOT}/core/iwasm/common/wasm_loader_common.c"
  "${WAMR_ROOT}/core/iwasm/common/wasm_memory.c"
  "${WAMR_ROOT}/core/iwasm/common/wasm_native.c"
  "${WAMR_ROOT}/core/iwasm/common/wasm_runtime_common.c"
  "${WAMR_ROOT}/core/iwasm/common/arch/invokeNative_general.c"
  "${WAMR_ROOT}/core/iwasm/interpreter/wasm_loader.c"
  "${WAMR_ROOT}/core/iwasm/interpreter/wasm_runtime.c"
  "${WAMR_ROOT}/core/shared/utils/bh_assert.c"
  "${WAMR_ROOT}/core/shared/utils/bh_bitmap.c"
  "${WAMR_ROOT}/core/shared/utils/bh_common.c"
  "${WAMR_ROOT}/core/shared/utils/bh_hashmap.c"
  "${WAMR_ROOT}/core/shared/utils/bh_leb128.c"
  "${WAMR_ROOT}/core/shared/utils/bh_list.c"
  "${WAMR_ROOT}/core/shared/utils/bh_log.c"
  "${WAMR_ROOT}/core/shared/utils/bh_queue.c"
  "${WAMR_ROOT}/core/shared/utils/bh_vector.c"
  "${WAMR_ROOT}/core/shared/utils/runtime_timer.c"
  "${WAMR_ROOT}/core/shared/mem-alloc/mem_alloc.c"
  "${WAMR_ROOT}/core/shared/mem-alloc/ems/ems_alloc.c"
  "${WAMR_ROOT}/core/shared/mem-alloc/ems/ems_gc.c"
  "${WAMR_ROOT}/core/shared/mem-alloc/ems/ems_hmu.c"
  "${WAMR_ROOT}/core/shared/mem-alloc/ems/ems_kfc.c"
)

build_variant() {
  local name="$1"
  local fast_flag="$2"
  local interp_src="$3"
  local obj_dir="${OUT_DIR}/obj_${name}"
  local out_wasm="${OUT_DIR}/wamr_${name}.wasm"

  rm -rf "${obj_dir}"
  mkdir -p "${obj_dir}"

  local objs=()
  local idx=0
  for src in "${COMMON_SRCS[@]}" "${interp_src}"; do
    local obj="${obj_dir}/${idx}_$(basename "${src%.c}").o"
    "${CC}" "${CFLAGS[@]}" "-DWASM_ENABLE_FAST_INTERP=${fast_flag}" -c "${src}" -o "${obj}"
    objs+=("${obj}")
    idx=$((idx + 1))
  done

  "${LD}" \
    --no-entry \
    --gc-sections \
    --strip-all \
    --stack-first \
    -z stack-size=262144 \
    "${objs[@]}" \
    -o "${out_wasm}"

  ls -lh "${out_wasm}"
}

build_variant "classic" 0 "${WAMR_ROOT}/core/iwasm/interpreter/wasm_interp_classic.c"
build_variant "fast" 1 "${WAMR_ROOT}/core/iwasm/interpreter/wasm_interp_fast.c"
