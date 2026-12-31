import assert from "node:assert/strict";
import test from "node:test";
import { OffsetAllocator } from "../src/tier1_core/offset_allocator.ts";
import { DEFAULT_SYSTEM_CONFIG, validateSystemConfig } from "../src/tier1_core/config.ts";
import { mappedMemory, sharedBlock } from "./shm_fixture.ts";

test("TEST-MEM-42: a size-class miss preserves the live mapping, slot and next loan ID", () => {
  const memory = mappedMemory({ ...DEFAULT_SYSTEM_CONFIG, shmPoolBytes: 64 });
  const published: number[] = [];
  memory.onMapPage = (_, base) => published.push(base);
  const take = (size: number) => {
    const block = memory.allocateShared(size);
    assert.ok(block.ok);
    return block.value;
  };
  const first = take(17);
  const data = sharedBlock(memory, first.handle, 1, 17);
  data.fill(0x55);
  // The 47-byte remainder is in bin 44. A 47-byte request starts at bin 48.
  assert.deepEqual(memory.allocateShared(47), { ok: false, error: "out_of_memory" });
  assert.deepEqual(published, [first.baseAddress]);
  assert.deepEqual(data.read(), new Uint8Array(17).fill(0x55));
  const second = take(44);
  assert.equal(second.baseAddress, first.baseAddress + 17);
  assert.equal(second.loanId, 2);
  assert.equal(second.handle & 0xffff, 2);
  const last = take(3);
  assert.equal(last.baseAddress, first.baseAddress + 61);
  for (const view of [first, last, second]) assert.ok(memory.releaseShared(view).ok);
  const whole = take(64);
  assert.equal(whole.baseAddress, first.baseAddress);
  assert.deepEqual(sharedBlock(memory, whole.handle, 1, 64).read(), new Uint8Array(64));
  assert.ok(memory.releaseShared(whole).ok);
});

test("TEST-MEM-42: empty pool, disabled slots and unrepresentable exact capacity", () => {
  for (const [shmPoolBytes, maxShmBlocks, size, error] of [
    [0, 4, 1, "out_of_bounds"], [64, 0, 1, "out_of_memory"], [4104, 1, 4097, "out_of_memory"],
  ] as const) {
    const memory = mappedMemory({ ...DEFAULT_SYSTEM_CONFIG, memoryPoolSize: 8192, shmPoolBytes, maxShmBlocks });
    assert.deepEqual(memory.allocateShared(size), { ok: false, error });
  }
  assert.equal(OffsetAllocator.storageBytes(0), 0);
  assert.equal(OffsetAllocator.storageBytes(4), 428);
  assert.equal(OffsetAllocator.storageBytes(32), 1240);
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxGuestVms: 2, maxShmBlocks: 4,
    taskHeapSizes: [1536, 512], runtimeArenaBytes: 2696,
    features: { ...DEFAULT_SYSTEM_CONFIG.features, enableDebugger: true, enableProfiler: true } };
  validateSystemConfig(cfg);
  // The fifth block adds 28 shared bytes and an 8-byte PTE per VM.
  assert.throws(() => validateSystemConfig({ ...cfg, maxShmBlocks: 5 }), /static bytes 21544/);
});

test("TEST-MEM-37: disjoint holes cannot satisfy a single request until the middle is returned", () => {
  const memory = mappedMemory({ ...DEFAULT_SYSTEM_CONFIG, shmPoolBytes: 192 });
  const take = (size: number) => {
    const result = memory.allocateShared(size);
    assert.ok(result.ok);
    return result.value;
  };
  const a = take(64), b = take(64), c = take(64);
  const middle = sharedBlock(memory, b.handle, 1, 64);
  middle.fill(0x5a);
  // Equal-sized holes share a bin. Return the low address last.
  assert.ok(memory.releaseShared(c).ok);
  assert.ok(memory.releaseShared(a).ok);
  assert.deepEqual(memory.allocateShared(96), { ok: false, error: "out_of_memory" });
  assert.deepEqual(middle.read(), new Uint8Array(64).fill(0x5a));
  const d = take(32);
  assert.equal(d.baseAddress, a.baseAddress);
  assert.ok(memory.releaseShared(b).ok);
  const merged = take(160);
  assert.equal(merged.baseAddress, d.baseAddress + 32);
  assert.deepEqual(sharedBlock(memory, merged.handle, 1, 160).read(), new Uint8Array(160));
  assert.ok(memory.releaseShared(merged).ok);
  assert.ok(memory.releaseShared(d).ok);
  const whole = take(192);
  assert.equal(whole.baseAddress, a.baseAddress);
  assert.ok(memory.releaseShared(whole).ok);
});

test("TEST-MEM-42: choose the smallest eligible size class before a lower address", () => {
  const pool = new OffsetAllocator(256, 4);
  function take(size: number) {
    const node = pool.find(size);
    assert.ok(node !== null);
    return { offset: pool.reserve(node, size), node };
  }
  const large = take(96);
  const a = take(8);
  const small = take(48);
  const b = take(8);
  pool.release(small.node);
  pool.release(large.node);
  const selected = take(47);
  assert.equal(selected.offset, small.offset);
  pool.release(a.node);
  pool.release(b.node);
  pool.release(selected.node);
  assert.throws(() => pool.release(selected.node));
  assert.equal(take(256).offset, 0);
});

// Enumerate the representable boundaries independently of clz32 and bin masks.
function boundaries(limit: number): number[] {
  const result: number[] = [];
  for (let i = 1; i < 8; i++) result.push(i);
  for (let scale = 1; 8 * scale <= limit; scale *= 2) {
    for (let i = 8; i < 16; i++) result.push(i * scale);
  }
  return result;
}

test("TEST-MEM-42: check each size-class boundary through the 32-page limit", () => {
  for (const limit of boundaries(32 * 4096)) {
    if (limit > 32 * 4096) break;
    const pool = new OffsetAllocator(limit, 1);
    assert.equal(pool.find(limit + 1), null);
    const node = pool.find(limit);
    assert.ok(node !== null);
    assert.equal(pool.reserve(node, limit), 0);
    assert.equal(pool.find(1), null);
    pool.release(node);
    assert.ok(pool.find(limit) !== null);
  }
});

test("TEST-MEM-42: compare fragmented layouts with a byte-by-byte free-space oracle", () => {
  let seed = 42;
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x1_0000_0000 * limit);
  };
  for (const [capacity, slots] of [[64, 4], [1024, 32], [4096, 8]] as const) {
    const bins = boundaries(capacity);
    const pool = new OffsetAllocator(capacity, slots);
    const used = new Uint8Array(capacity);
    const live: { offset: number; node: number; size: number }[] = [];
    function release(i: number) {
      const [block] = live.splice(i, 1);
      assert.ok(block);
      pool.release(block.node);
      used.fill(0, block.offset, block.offset + block.size);
    }
    for (let step = 0; step < 2000; step++) {
      if (live.length === slots || (live.length && next(5) < 2)) {
        release(next(live.length));
        continue;
      }
      const size = 1 + next(2 * capacity / slots);
      const minimum = bins.find(b => b >= size)!;
      let best = Infinity;
      const starts: number[] = [];
      for (let i = 0; i < capacity;) {
        if (used[i]) { i++; continue; }
        const start = i;
        while (i < capacity && !used[i]) i++;
        const length = i - start;
        if (length < minimum) continue;
        const bin = bins.findLast(b => b <= length)!;
        if (bin < best) { starts.length = 0; best = bin; }
        if (bin === best) starts.push(start);
      }
      const node = pool.find(size);
      if (!starts.length) { assert.equal(node, null); continue; }
      assert.ok(node !== null);
      const offset = pool.reserve(node, size);
      assert.ok(starts.includes(offset));
      used.fill(1, offset, offset + size);
      live.push({ offset, node, size });
    }
    while (live.length) release(next(live.length));
    const node = pool.find(capacity);
    assert.ok(node !== null);
    assert.equal(pool.reserve(node, capacity), 0);
  }
});
