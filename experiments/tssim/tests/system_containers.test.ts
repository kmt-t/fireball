import assert from "node:assert/strict";
import test from "node:test";
import {
  BitView,
  MutableFlatMapStorage,
  MutableFlatSetStorage,
  MutableRadixBinaryTreeStorage,
  ReadOnlyFlatMapStorage,
  ReadOnlyFlatSetStorage,
  ReadOnlyBitStorage,
  MutableBitStorage,
  ReadOnlyFlatMapView,
  ReadOnlyFlatSetView,
  ReadOnlyRadixBinaryTreeView,
  ReadOnlyRadixBinaryTreeStorage,
} from "../src/tier1_core/containers.ts";

// Count actual element loads without instrumenting the implementation or timing harness.
function observeKeys(keys: Uint32Array, indices: number[]) {
  return new Proxy(keys, {
    get(target, property) {
      if (property === "length") return target.length;
      const index = Number(property);
      assert.ok(Number.isInteger(index) && index >= 0 && index < target.length);
      indices.push(index);
      return target[index];
    },
  });
}

test("TEST-CONT-01/04/10: search hits and gaps within the logarithmic access budget", () => {
  for (let n = 0; n <= 1024; n++) {
    const indices: number[] = [];
    const keys = observeKeys(Uint32Array.from({ length: n }, (_, i) => 2 * i), indices);
    let reads = 0;
    const values = new Proxy(Array.from({ length: n }, (_, i) => 17 + i), {
      get(target, property) {
        if (property !== "length") reads++;
        return Reflect.get(target, property);
      },
    });
    const map = new ReadOnlyFlatMapView(keys, values);
    const set = new ReadOnlyFlatSetView(keys);
    assert.ok(!("values" in set) && !("find" in set));
    for (const key of [0, 2 * Math.floor(n / 2), 2 * Math.max(0, n - 1), 1, 2 * n, 0xffffffff]) {
      const present = key % 2 === 0 && key / 2 < n;
      indices.length = 0;
      reads = 0;
      assert.equal(map.find(key), present ? key / 2 + 17 : undefined);
      assert.equal(reads, present ? 1 : 0);
      assert.ok(indices.length <= 32 - Math.clz32(n) + 1);
      indices.length = 0;
      assert.equal(set.contains(key), present);
      assert.ok(indices.length <= 32 - Math.clz32(n) + 1);
    }
  }
});

test("TEST-CONT-02/03/20: narrowing never restores discarded keys", () => {
  for (const n of [0, 1, 6, 21]) {
    const keys = Uint32Array.from({ length: n }, (_, i) => (i + 1) * 10);
    let expected = Array.from(keys);
    let map = new ReadOnlyFlatMapView(keys, expected);
    let set = new ReadOnlyFlatSetView(keys);
    for (const [lo, hi] of [[20, 40], [0, 200], [25, 39], [30, 30], [40, 50], [0, 200]] as const) {
      expected = expected.filter(k => lo <= k && k <= hi);
      map = map.narrow(lo, hi);
      set = set.narrow(lo, hi);
      assert.equal(map.size, expected.length);
      assert.equal(set.size, expected.length);
      for (const k of keys) {
        assert.equal(map.find(k), expected.includes(k) ? k : undefined);
        assert.equal(set.contains(k), expected.includes(k));
      }
      assert.throws(() => map.slice(-1, 0));
      assert.throws(() => set.slice(0, n + 1));
    }
  }
});

test("TEST-CONT-03/07: reject invalid bounds and unsupported widths before access", () => {
  const keys = Uint32Array.of(1, 2, 3);
  for (const view of [new ReadOnlyFlatMapView(keys, [1, 2, 3]), new ReadOnlyFlatSetView(keys)]) {
    assert.throws(() => view.narrow(40, 10));
    assert.throws(() => view.slice(0.5, 2));
    assert.throws(() => view.slice(2, 1));
    assert.equal(view.slice(3, 3).empty, true);
    assert.throws(() => view.slice(1, 2).slice(0, 1));
  }
  assert.throws(() => new ReadOnlyFlatMapView(keys, [1, 2]));
  const raw = new Uint8Array(4);
  for (const width of [0, 3, 5, 8]) assert.throws(() => new BitView(raw, width));
  const cards = new BitView(raw, 2, 0, 16);
  for (let i = 0; i < 16; i++) cards.put(i, i % 4);
  assert.deepEqual(raw, new Uint8Array(4).fill(0xe4));
  assert.equal(cards.slice(16, 16).size(), 0);
});

test("TEST-CONT-05/06/19: nested writes preserve unrelated bits, including rejected writes", () => {
  for (const width of [1, 2, 4] as const) {
    const raw = Uint8Array.of(0x55, 0xa3, 0xf0);
    const fields = new BitView(raw, width, 0, 24 / width);
    assert.ok(!("find" in fields) && !("contains" in fields));
    const sub = fields.slice(1, fields.size()).slice(0, fields.size() - 2);
    const mask = (1 << width) - 1;
    let expected = 0xf0a355;
    for (let step = 0; step < 30; step++) {
      const i = step % sub.size();
      const shift = (i + 1) * width;
      const value = (step * 7) & mask;
      sub.put(i, value);
      expected = (expected & ~(mask << shift)) | (value << shift);
      assert.equal(sub.at(i), value);
      assert.throws(() => sub.put(i, mask + 1));
      assert.throws(() => sub.put(sub.size(), 0));
      assert.deepEqual(raw, Uint8Array.of(expected, expected >>> 8, expected >>> 16));
    }
  }
});

test("TEST-CONT-15/21: immutable slices and mutable bulk changes respect the logical end", () => {
  for (const bits of [1, 2, 4] as const) {
    const max = (1 << bits) - 1;
    const count = 16 / bits - 1;
    const bytes = Uint8Array.of(0x5a, 0xac);
    const frozen = new ReadOnlyBitStorage(bytes, bits, count).asView();
    bytes.fill(0);
    const part = frozen.slice(1, count).slice(0, count - 1);
    for (const v of [frozen, part]) {
      assert.ok(!("put" in v) && !("storage" in v));
      assert.throws(() => v.at(v.size()));
      assert.throws(() => v.slice(0, v.size() + 1));
    }
    for (let i = 0; i < count; i++) {
      const value = (0xac5a >>> (i * bits)) & max;
      assert.equal(frozen.at(i), value);
      if (i > 0) assert.equal(part.at(i - 1), value);
    }

    const mutable = new MutableBitStorage(bits, count);
    const borrowed = mutable.view.slice(0, count);
    const backing = borrowed.storage;
    for (let v = 0; v <= max; v++) {
      mutable.fill(v);
      for (let i = 0; i < count; i++) assert.equal(borrowed.at(i), v);
      assert.equal(backing[1]! >>> (8 - bits), 0);
    }
    assert.throws(() => mutable.fill(max + 1));
    mutable.put(0, 0);
    assert.equal(borrowed.at(0), 0);
    assert.equal(borrowed.at(1), max);
    mutable.clear();
    assert.equal(mutable.view.storage, backing);
    assert.deepEqual(backing, new Uint8Array(2));
  }
});

test("TEST-CONT-11/12: sorted storage preserves its input and lends its backing", () => {
  const keys = [0xffffffff, 30, 0, 20, 10];
  const entries = keys.map((key, value) => ({ key, value }));
  const original = structuredClone(entries);
  const map = new ReadOnlyFlatMapStorage(entries);
  const set = new ReadOnlyFlatSetStorage(keys);
  assert.throws(() => new ReadOnlyFlatSetStorage([1, 1]));
  assert.throws(() => new ReadOnlyFlatMapStorage([entries[1]!, entries[1]!]));
  const sorted = [0, 10, 20, 30, 0xffffffff];
  assert.deepEqual(Array.from(map["keys"]), sorted);
  assert.deepEqual(Array.from(set["keys"]), sorted);
  assert.deepEqual(entries, original);
  assert.deepEqual(keys, original.map(e => e.key));
  assert.equal(map.asView()["keys"], map["keys"]);
  assert.equal(map.asView()["values"], map["values"]);
  assert.equal(set.asView()["keys"], set["keys"]);
  for (const { key, value } of original) {
    assert.equal(map.asView().find(key), value);
    assert.equal(set.asView().contains(key), true);
  }
});

test("TEST-CONT-13/14: update at capacity, reject growth, shift and reuse", () => {
  const map = new MutableFlatMapStorage<number>(3);
  const view = map.view();
  for (const key of [30, 10, 20]) assert.ok(map.insert(key, key * 10));
  assert.equal(view.find(20), 200);
  assert.ok(map.insert(20, 201));
  assert.equal(map.insert(15, 150), false);
  assert.deepEqual([0, 1, 2].map(i => map.at(i)), [
    { key: 10, value: 100 }, { key: 20, value: 201 }, { key: 30, value: 300 },
  ]);
  assert.ok(map.remove(20));
  assert.equal(view.find(20), undefined);
  assert.equal(map.at(1).key, 30);
  assert.ok(map.insert(15, 150));
  assert.equal(view.find(15), 150);
});

test("TEST-CONT-17/18: borrowed maps and sets track fixed storage after each operation", () => {
  for (let capacity = 0; capacity <= 8; capacity++) {
    const map = new MutableFlatMapStorage<number>(capacity);
    const set = new MutableFlatSetStorage(capacity);
    const view = map.view(), members = set.view();
    const mapKeys = map["keys"], setKeys = set["keys"], values = map["values"];
    const expected = new Map<number, number>();
    for (let step = 0; step < 60; step++) {
      const key = (step * 7 % 11) * 10;
      if (step === 31) {
        map.clear();
        set.clear();
        expected.clear();
      } else if (step >= 12 && step % 4 === 0) {
        const removed = expected.delete(key);
        assert.equal(map.remove(key), removed);
        assert.equal(set.remove(key), removed);
      } else {
        const ok = expected.has(key) || expected.size < capacity;
        assert.equal(map.insert(key, step), ok);
        assert.equal(set.insert(key), ok);
        if (ok) expected.set(key, step);
      }
      const sorted = [...expected.keys()].sort((a, b) => a - b);
      assert.equal(map["keys"], mapKeys);
      assert.equal(set["keys"], setKeys);
      assert.equal(map["values"], values);
      assert.equal(view.size, sorted.length);
      assert.equal(members.size, sorted.length);
      for (let i = 0; i < capacity; i++) {
        assert.equal(mapKeys[i], sorted[i] ?? 0);
        assert.equal(setKeys[i], sorted[i] ?? 0);
        assert.equal(values[i], i < sorted.length ? expected.get(sorted[i]!) : undefined);
      }
      for (let k = 0; k <= 110; k += 10) {
        assert.equal(view.find(k), expected.get(k));
        assert.equal(members.contains(k), expected.has(k));
      }
    }
  }
});

test("TEST-CONT-08: radix looks only inside the selected half-open bucket", () => {
  const indices: number[] = [];
  const keys = observeKeys(Uint32Array.of(10, 20, 30, 40, 50, 60, 96), indices);
  const tree = new ReadOnlyRadixBinaryTreeView(keys, [1, 2, 3, 4, 5, 6, 7], Uint32Array.of(0, 3, 6, 6, 7), 5);
  for (const key of [0, 10, 20, 25, 30, 31, 32, 40, 50, 60, 63, 64, 95, 96, 100, 128, 0xffffffff]) {
    indices.length = 0;
    const expected = [10, 20, 30, 40, 50, 60, 96].indexOf(key);
    assert.equal(tree.find(key), expected < 0 ? undefined : expected + 1);
    const start = key < 32 ? 0 : key < 64 ? 3 : 6;
    const size = key < 64 ? 3 : key >= 96 && key < 128 ? 1 : 0;
    assert.ok(indices.every(i => i >= start && i < start + size));
    assert.ok(indices.length <= 32 - Math.clz32(size) + 1);
  }
});

function swapBytes(key: number): number {
  return ((key << 24) | ((key & 0xff00) << 8) | ((key >>> 8) & 0xff00) | (key >>> 24)) >>> 0;
}

test("TEST-CONT-16: immutable radix sorts by the projection used for lookup", () => {
  const entries = [0x0100, 0x0080, 0x0140].map((key, value) => ({ key, value }));
  const view = new ReadOnlyRadixBinaryTreeStorage(entries, 30, swapBytes).asView();
  assert.deepEqual(Array.from(view["radixTable"]), [0, 1, 2, 3]);
  for (const { key, value } of entries) assert.equal(view.find(key), value);
  assert.equal(view.find(0x0040), undefined);
  assert.throws(() => view.findInterval(0, x => x, x => x + 1));
  const empty = new ReadOnlyRadixBinaryTreeStorage([], 5).asView();
  assert.equal(empty.empty, true);
  assert.equal(empty.find(0), undefined);
});

test("TEST-CONT-22: only structural changes invalidate borrowed subranges", () => {
  const map = new MutableFlatMapStorage<number>(2);
  const set = new MutableFlatSetStorage(2);
  const all = map.view(), members = set.view();
  assert.ok(!("find" in map) && !("contains" in set));
  map.insert(20, 1);
  set.insert(20);
  const first = all.narrow(20, 20), initial = members.slice(0, 1);
  map.insert(10, 2);
  set.insert(10);
  assert.throws(() => first.size, /Stale/);
  assert.throws(() => initial.empty, /Stale/);
  const part = all.slice(1, 2).narrow(0, 30);
  const sub = members.narrow(15, 25).slice(1, 2);
  assert.equal(map.insert(30, 3), false);
  assert.equal(set.insert(30), false);
  assert.equal(map.remove(40), false);
  assert.equal(set.remove(40), false);
  assert.equal(map.insert(20, 4), true);
  assert.equal(set.insert(20), true);
  assert.equal(part.find(20), 4);
  assert.equal(sub.contains(20), true);
  map.remove(10);
  set.remove(10);
  map.insert(10, 2);
  set.insert(10);
  assert.throws(() => part.find(20), /Stale/);
  assert.throws(() => sub.contains(20), /Stale/);
  assert.throws(() => part.slice(1, 2), /Stale/);
  assert.throws(() => sub.narrow(0, 30), /Stale/);
  const fresh = all.narrow(0, 30), again = members.slice(0, 2);
  map.clear();
  set.clear();
  assert.throws(() => fresh.empty, /Stale/);
  assert.throws(() => again.size, /Stale/);
  assert.ok(all.empty && members.empty);
});

test("TEST-CONT-16/17: reject keys outside configured projected buckets without changing the table", () => {
  for (const invalid of [-1, 1.5, 5]) {
    assert.throws(() => new MutableRadixBinaryTreeStorage(2, 30, invalid));
  }
  const owner = new MutableRadixBinaryTreeStorage<string>(3, 30, 2, swapBytes);
  const view = owner.view();
  assert.equal(owner.insert(0x100, "first"), true);
  assert.equal(owner.insert(0x40, "second"), true);
  assert.equal(owner.insert(0x80, "outside"), false);
  assert.equal(owner.remove(0x80), false);
  assert.equal(view.find(0x80), undefined);
  assert.equal(view.find(0x100), "first");
  assert.equal(view.find(0x40), "second");
  assert.deepEqual(view["radixTable"], Uint32Array.of(0, 1, 2));
  assert.equal(owner.remove(0x100), true);
  assert.equal(view.find(0x40), "second");
  assert.deepEqual(view["radixTable"], Uint32Array.of(0, 0, 1));
});

function radixHistory(capacity: number, project: (key: number) => number, shift: number) {
  const owner = new MutableRadixBinaryTreeStorage<number>(capacity, shift, 8, project);
  const view = owner.view();
  const keys = view["keys"], values = view["values"], table = view["radixTable"];
  const model = new Map<number, number>();
  const domain = [0, 1, 2, 10, 20, 31, 32, 40, 64, 98, 126];
  if (project(1) > 1) domain[1] = 0x100;
  for (let step = 0; step < 60; step++) {
    const key = domain[step * 7 % domain.length]!;
    if (step === 31) {
      owner.clear();
      model.clear();
    } else if (step >= 12 && step % 4 === 0) {
      assert.equal(owner.remove(key), model.delete(key));
    } else {
      const ok = model.has(key) || model.size < capacity;
      assert.equal(owner.insert(key, step), ok);
      if (ok) model.set(key, step);
    }
    const sorted = [...model.keys()].sort((a, b) => project(a) - project(b));
    assert.equal(view.size, model.size);
    assert.equal(owner.size, model.size);
    for (const k of domain) assert.equal(view.find(k), model.get(k));
    const fresh = owner.view();
    assert.equal(fresh["keys"], keys);
    assert.equal(fresh["values"], values);
    assert.equal(fresh["radixTable"], table);
    assert.equal(table.length, 9);
    for (let b = 0; b <= 8; b++) {
      assert.equal(table[b], sorted.filter(k => (project(k) >>> shift) < b).length);
    }
    for (let i = 0; i < capacity; i++) {
      assert.equal(keys[i], i < sorted.length ? project(sorted[i]!) : 0);
      assert.equal(values[i], i < sorted.length ? model.get(sorted[i]!) : undefined);
    }
  }
}

test("TEST-CONT-17: radix histories keep fixed arrays, cleared tails and exact boundaries", () => {
  for (let capacity = 0; capacity <= 8; capacity++) {
    radixHistory(capacity, k => k, 4);
    radixHistory(capacity, swapBytes, 28);
  }
});
