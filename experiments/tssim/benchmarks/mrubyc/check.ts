import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Independent oracle for reference.rb, including the trailing newline.
const n = 100;
const expected = Buffer.from(`${n * (n + 1) * (2 * n + 1) / 6}\n`);
const program = readFileSync("build/reference.mrb");
assert.equal(program.subarray(0, 8).toString(), "RITE0400");

function checkPool(peak: number, metadata: number): void {
  assert.ok(Number.isInteger(peak) && peak > 0);
  assert.ok(Number.isInteger(metadata) && metadata > 0);
  assert.ok(peak + metadata <= 16384);
  console.log({ peakBlocks: peak, poolMetadata: metadata, poolAtSample: peak + metadata });
}

for (const image of ["host/plain", "host/profile", "arm/image.elf"]) {
  assert.ok(readFileSync(`build/${image}`).includes(program), image);
}

function changedPages(before: Buffer, after: Buffer): number[] {
  const pages: number[] = [];
  for (let offset = 0; offset < before.length; offset += 4096) {
    if (!before.subarray(offset, offset + 4096).equals(after.subarray(offset, offset + 4096))) {
      pages.push(offset / 4096);
    }
  }
  return pages;
}

const host = readFileSync("build/host/plain.out");
assert.deepEqual(host, expected);
console.log("Native", { result: host.toString().trim(), mrbBytes: program.length });
const stats = readFileSync("build/host/profile.stats", "utf8").trim().split(/\s+/);
assert.equal(stats.length, 2);
checkPool(Number(stats[0]), Number(stats[1]));

for (const variant of ["plain", "profile"]) {
  const binary = readFileSync(`build/wasm/${variant}.wasm`);
  // Instantiation without an import object requires a standalone module.
  const e = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports;
  const { memory, run, result, result_size, __data_end, __heap_base } = e;
  assert.ok(memory instanceof WebAssembly.Memory);
  assert.ok(__data_end instanceof WebAssembly.Global && __heap_base instanceof WebAssembly.Global);
  assert.ok(typeof run === "function" && typeof result === "function" && typeof result_size === "function");
  assert.equal(memory.buffer.byteLength, 65536);
  assert.throws(() => memory.grow(1), RangeError);
  const initial = Buffer.from(new Uint8Array(memory.buffer));
  assert.ok(initial.includes(program));
  assert.equal(run(), 0);
  assert.deepEqual(Buffer.from(memory.buffer, result(), result_size()), expected);
  const dataEnd = Number(__data_end.value);
  const heapBase = Number(__heap_base.value);
  assert.equal(heapBase - dataEnd, 8192);
  console.log(`Wasm ${variant}`, { file: binary.length, dataEnd, heapBase, linear: memory.buffer.byteLength });
  if (variant === "profile") {
    assert.ok(typeof e.peak === "function" && typeof e.pool_metadata === "function");
    checkPool(e.peak(), e.pool_metadata());
  } else {
    assert.equal(e.peak, undefined);
    console.log("Changed 4 KiB pages after run", changedPages(initial, Buffer.from(memory.buffer)));
  }
}
