#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
build/host/plain >build/host/plain.out
build/host/profile >build/host/profile.out 2>build/host/profile.stats
cmp build/host/plain.out build/host/profile.out
for variant in plain profile; do
  wasm-validate --disable-reference-types --disable-multi-value "build/wasm/$variant.wasm"
done
node check.ts
llvm-size build/host/plain build/arm/plain.o build/arm/image.elf |
  awk 'NR == 1 {print "ELF text+data data+bss (B)"} NR > 1 {print $6, $1+$2, $2+$3}'
wasm-objdump -h build/wasm/plain.wasm
