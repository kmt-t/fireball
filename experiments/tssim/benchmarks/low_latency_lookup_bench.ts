import assert from "node:assert/strict";
import { ReadOnlyFlatMapView } from "../src/tier1_core/containers.ts";

type Lookup = (key: number) => number | undefined;

function measure(find: Lookup, probes: readonly number[], repeats: number, expected: number): number {
  let sum = 0;
  const start = process.hrtime.bigint();
  for (let i = 0; i < repeats; i++) {
    for (let j = 0; j < probes.length; j++) sum += find(probes[j]!) ?? -1;
  }
  const elapsed = process.hrtime.bigint() - start;
  assert.equal(sum, expected * repeats);
  return Number(elapsed) / (repeats * probes.length);
}

function benchmark(n: number) {
  const keys = Uint32Array.from({ length: n }, (_, i) => 2 * i);
  const values = Array.from({ length: n }, (_, i) => i + 1);
  const view = new ReadOnlyFlatMapView(keys, values);
  const probes = [0, n, 2 * (n - 1), n + 1, 2 * n];
  const expected = [1, n / 2 + 1, n, undefined, undefined];
  const sum = expected.reduce<number>((s, v) => s + (v ?? -1), 0);
  const binary: Lookup = key => view.find(key);
  const linear: Lookup = key => {
    for (let i = 0; i < n; i++) if (keys[i] === key) return values[i];
    return undefined;
  };
  const cases = [
    { find: binary, repeats: 20_000, times: new Float64Array(6) },
    { find: linear, repeats: Math.max(4, Math.ceil(4_000_000 / n)), times: new Float64Array(6) },
  ];
  for (const c of cases) {
    assert.deepEqual(probes.map(c.find), expected);
    measure(c.find, probes, c.repeats, sum);
  }
  for (let round = 0; round < 6; round++) {
    for (const c of cases) c.times[round] = measure(c.find, probes, c.repeats, sum);
    cases.reverse();
  }
  const medians = cases.map(({ times }) => {
    times.sort();
    return (times[2]! + times[3]!) / 2;
  });
  console.log([n, ...medians.map(ns => ns.toFixed(1))].join("\t"));
  return { binary: medians[0]!, linear: medians[1]! };
}

console.log(`Node ${process.version}, median ns/lookup (numeric keys)\nN\tbinary\tlinear`);
const small = benchmark(1_000);
benchmark(10_000);
benchmark(100_000);
const large = benchmark(1_000_000);
const binaryGrowth = large.binary / small.binary;
const linearGrowth = large.linear / small.linear;
console.log(`Growth (1000x keys): binary ${binaryGrowth.toFixed(2)}x, linear ${linearGrowth.toFixed(2)}x`);
assert.ok(binaryGrowth < linearGrowth / 5, "Binary search growth too close to linear scan");
