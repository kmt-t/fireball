import assert from "node:assert/strict";
import { hrtime } from "node:process";
import {
  foldXorTlbIndex, LinearMemory, SharedMapping, VmmioMappings, VmmioSpace,
  VMMIO_IPCR_BASE, VMMIO_PAGE_SIZE,
} from "../../src/tier2_runtime/vmmio.ts";

const base = 0xe000_0000;
const pages = 16;
const count = 1 << 17;
const rounds = 9;
const vpns = 1 << 20;
const readRegister = (offset: number) => 1 + (offset >>> 2);

function mapped(second: number) {
  const tables = new VmmioMappings(pages, 2, 32, readRegister, readRegister);
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  const half = pages / 2;
  const addresses: number[] = [];
  for (const [part, start] of [0, second].entries()) {
    const bytes = new Uint8Array(half * VMMIO_PAGE_SIZE);
    const addr = base + start * VMMIO_PAGE_SIZE;
    for (let i = 0; i < half; i++) {
      bytes[i * VMMIO_PAGE_SIZE] = addresses.length + 1;
      addresses.push(addr + i * VMMIO_PAGE_SIZE);
    }
    const mapping = new SharedMapping(bytes, bytes, () => 7);
    assert.ok(mem.mapShared(addr, part + 1, { sharedMapping: () => mapping }));
  }
  for (const [i, addr] of addresses.entries()) {
    assert.deepEqual(mem.loadU32(addr, 7), { ok: true, value: i + 1 });
  }
  return { mem, addresses, fold: tables.fold };
}

function read({ mem, addresses }: ReturnType<typeof mapped>, path: "hit" | "walk" | "static"): number {
  const targets = path === "static" ? addresses.map((_, i) => VMMIO_IPCR_BASE + i * 4) : addresses;
  const hits = mem.tlbHits, misses = mem.tlbMisses;
  let sum = 0;
  const start = hrtime.bigint();
  for (let i = 0; i < count; i++) {
    const result = mem.loadU32(targets[i % pages]!, 7);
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
  for (let vpn = 0; vpn < vpns; vpn++) sum += foldXorTlbIndex(vpn, hot.fold);
  const elapsed = Number(hrtime.bigint() - start);
  assert.equal(sum, vpns * (pages - 1) / 2);
  return elapsed / vpns;
}

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

const hot = mapped(pages / 2), conflicting = mapped(pages), revoked = mapped(pages / 2).mem;
revoked.unmapShared(1);
revoked.unmapShared(2);
const distribution = new Uint32Array(pages);
for (let vpn = 0; vpn < vpns; vpn++) {
  const index = foldXorTlbIndex(vpn, hot.fold);
  distribution[index] = distribution[index]! + 1;
}
assert.ok(distribution.every(n => n === vpns / pages));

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
