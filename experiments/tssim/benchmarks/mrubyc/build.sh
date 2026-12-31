#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
archive=${MRUBYC_ARCHIVE:-build/mrubyc-release4.0.0.tar.gz}
if [[ ! -f $archive && -z ${MRUBYC_ARCHIVE:-} ]]; then
  curl -fsSL https://github.com/mrubyc/mrubyc/releases/download/release4.0.0/mrubyc-release4.0.0.tar.gz -o "$archive.tmp"
  mv "$archive.tmp" "$archive"
fi
echo "1af3b87e8f143df6cb08858e2c640f996e927485611d972bb5590b69d646bc85  $archive" | sha256sum -c -
tar -xzf "$archive" -C build
root=$PWD/build/mrubyc-release4.0.0
cp "$root/hal/minimal.h" build/hal.h
xxd -r -p reference.hex > build/reference.mrb
echo "dd493695cd09c2774eed735779b6de12595919c46089b903b0bb006dbe5a1e6a  build/reference.mrb" | sha256sum -c -
if [[ -n ${MRBC:-} ]]; then
  "$MRBC" -o build/regenerated.mrb reference.rb
  cmp build/reference.mrb build/regenerated.mrb
fi
xxd -i < build/reference.mrb > build/reference.inc

host=${CC_HOST:-clang-21}
arm=${CC_ARM:-clang}
sysroot=${WASI_SYSROOT:-/usr}
common=(-Oz -DNDEBUG -DMAX_VM_COUNT=1 -ffunction-sections
        -fdata-sections -I"$PWD/build" -I"$root/src")
sources=()
for file in "$root"/src/*.c; do
  case "$file" in */rrt0.c|*/alloc.c) continue;; esac
  sources+=("$file")
done
ref=$PWD/reference.c
build_target() (
  target=$1
  shift
  mkdir -p "build/$target"
  cd "build/$target"
  "$@" "${common[@]}" -c "${sources[@]}" || exit 1
  objs=()
  for file in "${sources[@]}"; do
    name=${file##*/}
    objs+=("${name%.c}.o")
  done
  for variant in plain profile; do
    flags=()
    extra=()
    if [[ $variant = profile ]]; then
      flags=(-DMRBC_USE_ALLOC_PROF)
      extra=(--export=peak --export=pool_metadata)
    fi
    "$@" "${common[@]}" "${flags[@]}" -c "$root/src/alloc.c" "$ref"
    case "$target" in
      host) "$host" -Wl,--gc-sections "${objs[@]}" alloc.o reference.o -o "$variant" ;;
      wasm) "${WASM_LD:-wasm-ld-21}" --no-entry \
          --wrap=__wasi_fd_close --wrap=__wasi_fd_seek --wrap=__wasi_fd_write --strip-all --compress-relocations --gc-sections \
          -z stack-size=8192 --initial-memory=65536 --max-memory=65536 \
          --export=run --export=result --export=result_size --export=__data_end \
          --export=__heap_base "${extra[@]}" "${objs[@]}" alloc.o reference.o \
          "$sysroot/lib/wasm32-wasi/libc.a" -o "$variant.wasm" ;;
      arm) ld.lld -r --gc-sections -u run -u result -u result_size \
          "${objs[@]}" alloc.o reference.o -o plain.o
          "$@" -nostartfiles -Wl,-e,run,-u,result,-u,result_size,--gc-sections \
              plain.o -o image.elf
          break ;;
    esac
  done
)

build_target host "$host" -DHOST_MAIN &
host_pid=$!
build_target wasm "$host" --target=wasm32-wasi --sysroot="$sysroot" -mcpu=mvp -mbulk-memory -msign-ext &
wasm_pid=$!
build_target arm "$arm" --target=arm-none-eabi -mcpu=cortex-m33 -mthumb &
arm_pid=$!
status=0
for pid in "$host_pid" "$wasm_pid" "$arm_pid"; do wait "$pid" || status=1; done
exit "$status"
