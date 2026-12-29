import assert from "node:assert/strict";
import { hrtime } from "node:process";
import {
  foldXorTlbIndex, LinearMemory, SharedMapping, VmmioMappings, VmmioSpace,
  VMMIO_IPCR_BASE, VMMIO_PAGE_SIZE,
} from "../../src/tier2_runtime/vmmio.ts";

const base = 0xe000_0000;
const pages = 32;
const count = 1 << 17;
const rounds = 9;
const vpns = 1 << 20;
const readRegister = (offset: number) => 1 + (offset >>> 2);

function mapped(tlbSize: number): VmmioSpace {
  const tables = new VmmioMappings(pages, tlbSize, 1, pages, readRegister, readRegister);
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  const bytes = new Uint8Array(pages * VMMIO_PAGE_SIZE);
  for (let i = 0; i < pages; i++) bytes[i * VMMIO_PAGE_SIZE] = i + 1;
  const mapping = new SharedMapping(bytes, bytes, () => 7);
  assert.ok(mem.mapShared(base, 1, { sharedMapping: () => mapping }));
  for (let i = 0; i < pages; i++) {
    assert.deepEqual(mem.loadU32(base + i * VMMIO_PAGE_SIZE, 7), { ok: true, value: i + 1 });
  }
  return mem;
}

function read(mem: VmmioSpace, path: "hit" | "walk" | "static"): number {
  const first = path === "static" ? VMMIO_IPCR_BASE : base;
  const stride = path === "static" ? 4 : VMMIO_PAGE_SIZE;
  const hits = mem.tlbHits, misses = mem.tlbMisses;
  let sum = 0;
  const start = hrtime.bigint();
  for (let i = 0; i < count; i++) {
    const result = mem.loadU32(first + (i % pages) * stride, 7);
    if (!result.ok) throw new Error(result.error);
    sum += result.value;
  }
  const elapsed = Number(hrtime.bigint() - start);
  assert.equal(sum, count * (pages + 1) / 2);
  assert.equal(mem.tlbHits - hits, path === "hit" ? count : 0);
  assert.equal(mem.tlbMisses - misses, path === "walk" ? count : 0);
  return elapsed / count;
}

function rejected(mem: VmmioSpace): number {
  let traps = 0;
  const start = hrtime.bigint();
  for (let i = 0; i < count; i++) {
    const result = mem.loadU32(base + (i % pages) * VMMIO_PAGE_SIZE, 7);
    if (!result.ok && result.error === "unregistered_page") traps++;
  }
  const elapsed = Number(hrtime.bigint() - start);
  assert.equal(traps, count);
  return elapsed / count;
}

function hash(): number {
  let sum = 0;
  const start = hrtime.bigint();
  for (let vpn = 0; vpn < vpns; vpn++) sum += foldXorTlbIndex(vpn, pages - 1);
  const elapsed = Number(hrtime.bigint() - start);
  assert.equal(sum, vpns * (pages - 1) / 2);
  return elapsed / vpns;
}

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

const distribution = new Uint32Array(pages);
for (let vpn = 0; vpn < vpns; vpn++) {
  const index = foldXorTlbIndex(vpn, pages - 1);
  distribution[index] = distribution[index]! + 1;
}
assert.ok(distribution.every(n => n === vpns / pages));

const hot = mapped(32), conflicting = mapped(8), revoked = mapped(32);
revoked.unmapShared(1);
const cases = [
  () => read(hot, "hit"), hash, () => read(conflicting, "walk"),
  () => read(hot, "static"), () => rejected(revoked),
];
const samples = cases.map(() => new Array<number>());
for (let round = -3; round < rounds; round++) {
  for (let i = 0; i < cases.length; i++) {
    const index = round % 2 === 0 ? i : cases.length - 1 - i;
    const ns = cases[index]!();
    if (round >= 0) samples[index]!.push(ns);
  }
}
const hit = median(samples[0]!), walk = median(samples[2]!);
function throughput(id: string, ns: number, unit: string) {
  console.log(`BENCHMARK-VMMIO-${id}  ${ns.toFixed(2)} ns/${unit}  ${(1000 / ns).toFixed(2)} M ops/sec`);
}
console.log(process.version, process.platform, process.arch, { rounds, count, vpns });
throughput("01", hit, "hit");
throughput("02", median(samples[1]!), "op");
throughput("03", walk, "walk");
console.log("BENCHMARK-VMMIO-04 ", (walk / hit).toFixed(2), "walk/hit", walk > hit ? "PASS" : "FAIL");
console.log("BENCHMARK-VMMIO-05 ", median(samples[3]!).toFixed(2), "ns/dispatch");
console.log("BENCHMARK-VMMIO-06 ", median(samples[4]!).toFixed(2), "ns/check  100% unregistered_page");
