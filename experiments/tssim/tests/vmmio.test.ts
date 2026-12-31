import assert from "node:assert/strict";
import test from "node:test";
import {
  foldXorTlbIndex, LinearMemory, ShmVirtualAddressAllocator, VmmioMappings, VmmioSpace,
  VMMIO_IPCR_BASE, VMMIO_PAGE_SIZE, VMMIO_VIRQ_BASE,
} from "../src/tier2_runtime/vmmio.ts";
import { tlbEntriesFor, DEFAULT_SYSTEM_CONFIG, planVmmio } from "../src/tier1_core/config.ts";
import { sharedSource } from "./shm_fixture.ts";

const base = 0xe000_0000;
const page = VMMIO_PAGE_SIZE;
const oob = { ok: false, error: "oob_access" };
const absent = { ok: false, error: "unregistered_page" };

test("TEST-CFG-13: smallest covering TLB power of two including HAL-only and 32 SHM pages", () => {
  for (let n = 1; n <= 34; n++) {
    let expected = 1;
    while (expected < n) expected *= 2;
    const tables = new VmmioMappings(n);
    assert.equal(tables.tlbVpns.length, expected);
    assert.equal(tables.tlbMask, expected - 1);
    assert.ok(tables.tlbVpns.every(tag => tag === -1));
  }
  for (const invalid of [0, -1, 1.5, 2 ** 20 + 1]) assert.throws(() => tlbEntriesFor(invalid));
  const cfg = DEFAULT_SYSTEM_CONFIG;
  for (const [blocks, entries] of [[6, 8], [7, 16], [32, 64]] as const) {
    const plan = planVmmio({ ...cfg, maxShmBlocks: blocks });
    assert.equal(plan.tlbEntries, entries);
    assert.equal(plan.tlbBytes, 12 * entries);
  }
});

test("TEST-VMMIO-01..03: RAM bounds never fold addresses or disturb a live translation", () => {
  const tables = new VmmioMappings();
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  assert.ok(mem.mapShared(base, 1, sharedSource(new Uint8Array(4), () => 7)));
  assert.ok(mem.loadU32(base, 7).ok);
  const tags = tables.tlbVpns.slice();
  const pte = tables.pteView.find(base >>> 12);
  for (const limit of [8192, 12288]) {
    mem.setGuestRamWindow(limit);
    assert.ok(mem.storeU32(limit - 4, 0x12345678, 7).ok);
    assert.deepEqual(mem.loadU8(limit - 1, 7), { ok: true, value: 0x12 });
    assert.deepEqual(mem.storeU16(limit - 1, 0, 7), oob);
    assert.deepEqual(mem.storeU32(limit - 2, 0, 7), oob);
    for (const addr of [limit, 65536, 0x7fff_ffff, -0x1_0000_0000, 0x1_0000_0000]) {
      assert.deepEqual(mem.storeU8(addr, 1, 7), oob);
      assert.deepEqual(mem.loadU8(addr, 7), oob);
    }
    assert.deepEqual(mem.loadU32(limit - 4, 7), { ok: true, value: 0x12345678 });
  }
  assert.deepEqual(tables.tlbVpns, tags);
  assert.equal(tables.pteView.find(base >>> 12), pte);
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], [0, 1]);
});

test("TEST-VMMIO-10/12..15: static dispatch and undefined FC leave the SHM working set intact", () => {
  const reads: number[] = [];
  const read = (offset: number) => { reads.push(offset); return 0x12345678; };
  const tables = new VmmioMappings(1, 1, 1, read, read);
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  assert.ok(mem.mapShared(base, 1, sharedSource(new Uint8Array([7]), () => 7)));
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(mem.loadU32(VMMIO_IPCR_BASE + 12, 7), { ok: true, value: 0x12345678 });
    assert.deepEqual(mem.loadU8(VMMIO_VIRQ_BASE + 1, 7), { ok: true, value: 0x56 });
    assert.deepEqual(mem.loadU8(base, 7), { ok: true, value: 7 });
  }
  for (const addr of [VMMIO_IPCR_BASE, VMMIO_VIRQ_BASE]) {
    assert.deepEqual(mem.storeU8(addr, 1, 7), { ok: false, error: "access_violation" });
    assert.deepEqual(mem.loadU16(addr, 7), { ok: false, error: "access_violation" });
    assert.deepEqual(mem.loadU32(addr + 1, 7), oob);
    assert.deepEqual(mem.loadU32(addr + page - 1, 7), oob);
    assert.deepEqual(mem.loadU8(addr + page - 1, 7), { ok: true, value: 0x12 });
    assert.deepEqual(mem.loadU8(addr + 65536, 7), absent);
  }
  assert.deepEqual(reads, [...Array.from({ length: 10 }, () => [12, 0]).flat(), 4092, 4092]);
  assert.deepEqual(mem.loadU8(0xc000_2000, 7), absent);
  assert.deepEqual(mem.loadU8(0xb000_0000, 7), { ok: false, error: "undefined_fc" });
  assert.deepEqual([mem.tlbHits, mem.tlbMisses, tables.ptes.size], [9, 1, 1]);
  assert.deepEqual(mem.loadU8(0xd000_0000, 7), absent);
  assert.deepEqual([0xd0000, 0xe0000, 0xf0000].map(vpn => foldXorTlbIndex(vpn, 31)), [26, 28, 30]);
});

test("TEST-VMMIO-16: resolve all 32 PTEs then hit all eight hot pages", () => {
  const mem = new VmmioSpace(1, 1, 32, 32, 32);
  for (let i = 31; i >= 0; i--) {
    assert.ok(mem.mapShared(base + i * page, i + 1, sharedSource(Uint8Array.of(i + 1), () => 7)));
  }
  for (let i = 0; i < 112; i++) {
    const index = i < 32 ? i : i % 8;
    assert.deepEqual(mem.loadU8(base + index * page, 7), { ok: true, value: index + 1 });
  }
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], [80, 32]);
});

test("TEST-VMMIO-18: colliding tags evict one another on A/B/A", () => {
  const tables = new VmmioMappings(2, 2, 3);
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  assert.ok(mem.mapShared(base, 1, sharedSource(Uint8Array.of(13), () => 7)));
  assert.ok(mem.mapShared(base + 2 * page, 2, sharedSource(Uint8Array.of(42), () => 7)));
  for (const [offset, value] of [[0, 13], [2 * page, 42], [0, 13]] as const) {
    assert.deepEqual(mem.loadU8(base + offset, 7), { ok: true, value });
    assert.equal(tables.tlbVpns[0], (base + offset) >>> 12);
  }
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], [0, 3]);
  mem.unmapShared(2);
  assert.deepEqual(mem.loadU8(base, 7), { ok: true, value: 13 });
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], [1, 3]);
  mem.unmapShared(1);
  assert.equal(tables.tlbVpns[0], -1);
  assert.deepEqual(mem.loadU8(base, 7), absent);
});

test("TEST-CFG-14: fragmentation needs a contiguous pair inside the configured window", () => {
  for (const pages of [7, 8]) {
    const alloc = new ShmVirtualAddressAllocator(pages);
    assert.equal(alloc.allocConsecutive(6), 0);
    for (const i of [0, 2, 4]) alloc.freeConsecutive(i, 1);
    assert.equal(alloc.allocConsecutive(2), pages === 7 ? null : 6);
    assert.equal(alloc.allocConsecutive(1), 0);
  }
});

test("TEST-VMMIO-20..23/27: revoke and reallocate all three pages of one unaligned extent", () => {
  const tables = new VmmioMappings(3, 1, 3);
  const mem = new VmmioSpace(new LinearMemory(1, 1), tables);
  const bytes = new Uint8Array(3 + 8292 + 1).fill(0xab);
  const source = sharedSource(bytes.subarray(3, -1), () => 7);
  assert.equal(mem.allocAndMapShm(1, source), base);
  for (let i = 0; i < 3; i++) {
    const addr = base + i * page;
    const word = tables.pteView.find(addr >>> 12);
    assert.ok(word !== undefined);
    assert.deepEqual([word >>> 20, (word >>> 12) & 255], [1, i]);
    assert.ok(mem.storeU8(addr, i, 7).ok);
    assert.equal(bytes[3 + i * page], i);
    assert.deepEqual(mem.loadU8(addr + 1, 7), { ok: true, value: 0xab });
  }
  assert.ok(mem.storeU32(base + 8291, 0x12345678, 7).ok);
  assert.deepEqual(mem.loadU32(base + 8291, 7), { ok: true, value: 0x78 });
  assert.deepEqual([...bytes.slice(-2)], [0x78, 0xab]);
  assert.deepEqual(mem.loadU32(base + page - 2, 7), oob);
  mem.unmapShared(1);
  assert.equal(tables.ptes.size, 0);
  assert.ok(tables.tlbVpns.every(tag => tag === -1));
  for (let i = 0; i < 3; i++) {
    for (const owner of [7, 8]) assert.deepEqual(mem.loadU8(base + i * page, owner), absent);
  }
  assert.equal(mem.allocAndMapShm(1, source), base);
});
