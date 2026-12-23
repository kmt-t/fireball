import assert from "node:assert/strict";
import test from "node:test";
import {
  BitView,
  BumpArena,
  fnv1a32,
  MutableFlatMapStorage,
  MutableFlatSetStorage,
  ReadOnlyRadixBinaryTreeView,
} from "../src/tier1_core/containers.ts";
import { foldXorTlbIndex, ShmVirtualAddressAllocator, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import { findExportedFunc, findImport, loadWasmModule, lookupByFileOffset } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { ThreeBankCodeCache } from "../src/tier3_plugins/jit/jit_cache.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("BitView packs 1/2/4-bit tables, absorbs non-byte slice origins, and rejects 3-bit", () => {
  const store = new Uint8Array(4);
  const cards = new BitView(store, 2, 0, 16);
  for (let i = 0; i < 16; i += 1) cards.put(i, i % 4);
  assert.equal(store.byteLength, 4);
  cards.put(5, 3);
  assert.equal(cards.at(4), 0);
  assert.equal(cards.at(5), 3);
  assert.equal(cards.at(6), 2);
  const win = cards.slice(5, 9);
  assert.equal(win.size(), 4);
  assert.deepEqual([win.at(0), win.at(1), win.at(2), win.at(3)], [3, 2, 3, 0]);
  assert.throws(() => new BitView(new Uint8Array(4), 3, 0, 4));
  assert.throws(() => win.slice(0, 6));
  assert.equal("find" in cards, false);
  assert.equal("contains" in cards, false);
});

test("FlatMap/FlatSet narrow & slice enforce monotonic shrink and O(log N) binary search", () => {
  const map = new MutableFlatMapStorage<number>(4);
  assert.equal(map.insert(30, 300), true);
  assert.equal(map.insert(10, 100), true);
  assert.equal(map.insert(20, 200), true);
  const view = map.view().narrow(10, 25);
  assert.equal(view.size, 2);
  assert.equal(view.find(20), 200);
  assert.equal(view.find(30), undefined);
  assert.throws(() => view.slice(0, 3));
  assert.equal(map.remove(20), true);
  assert.equal(map.find(20), undefined);

  const set = new MutableFlatSetStorage(4);
  assert.equal(set.insert(0x300), true);
  assert.equal(set.insert(0x100), true);
  assert.equal(set.insert(0x200), true);
  assert.equal(set.view().narrow(0x100, 0x200).contains(0x300), false);
  assert.equal(set.view().contains(0x200), true);
});

test("RadixBinaryTreeView supports radixShift buckets, collisions, and ROM interval lookup", () => {
  const tree = new ReadOnlyRadixBinaryTreeView(
    [
      { key: 10, value: { s: 10, e: 20, id: "a" } },
      { key: 40, value: { s: 40, e: 60, id: "b" } },
      { key: 40, value: { s: 40, e: 60, id: "b2" } },
    ],
    5,
  );
  assert.deepEqual(Array.from(tree.radixTable), [0, 1, 3]);
  assert.equal(tree.find(10)?.id, "a");
  assert.equal(tree.findMatching(40, (v) => v.id === "b2")?.id, "b2");
  assert.equal(tree.findInterval(50, (v) => v.s, (v) => v.e)?.id, "b2");
  assert.equal(tree.findInterval(25, (v) => v.s, (v) => v.e), undefined);
});

test("Loader builds 3 ROM Radix trees, streams data/elem, and rolls back BumpArena on failure", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "env", name: "ext", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    data: [{ offset: 0, bytes: [1, 2, 3, 4] }],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "main",
        body: new CodeBuilder().call(0).bytes,
      },
    ],
  });
  const arena = new BumpArena(1024);
  const loaded = loadWasmModule(wasm, arena);
  assert.ok(loaded.ok);
  assert.ok(loaded.value.arenaLayout !== null);
  assert.ok(arena.used > 64);
  assert.equal(arena.used, loaded.value.arenaLayout.totalBytes);
  assert.ok(loaded.value.arenaLayout.blocksOffset > loaded.value.arenaLayout.functionsOffset);
  assert.ok(loaded.value.arenaLayout.radixOffset > loaded.value.arenaLayout.annotationsOffset);
  assert.equal(findExportedFunc(loaded.value, "main"), 1);
  assert.ok(findImport(loaded.value, "env", "ext") !== null);
  assert.equal(findImport(loaded.value, "env", "missing"), null);
  assert.equal(lookupByFileOffset(loaded.value, 8)?.kind, "SECTION");
  assert.equal(lookupByFileOffset(loaded.value, wasm.byteLength + 10), null);
  assert.equal(loaded.value.exportIndex.radixShift, 28);
  assert.equal(loaded.value.importIndex.radixShift, 28);
  assert.equal(loaded.value.entityOffsetIndex.radixShift, 4);

  // Tiny arena exhaustion triggers full rollback ({GOTCHA-LOAD-02})
  const tinyArena = new BumpArena(128);
  const oomRes = loadWasmModule(wasm, tinyArena);
  assert.equal(oomRes.ok, false);
  assert.equal(tinyArena.used, 0);

  // Malformed binary (invalid section id 0x1f) rolls back BumpArena to prior watermark ({GOTCHA-LOAD-02})
  const bad = wasm.slice();
  bad[8] = 0x1f;
  const before = arena.used;
  const failRes = loadWasmModule(bad, arena);
  assert.equal(failRes.ok, false);
  assert.equal(arena.used, before);
});

test("VmmioSpace 2-stage folding XOR TLB separates FCs, checks perms on hit, and allocates SHM pages", () => {
  const s12 = foldXorTlbIndex(0xc0003, 0x1f);
  const s14 = foldXorTlbIndex(0xe0003, 0x1f);
  const s15 = foldXorTlbIndex(0xf0003, 0x1f);
  assert.equal(new Set([s12, s14, s15]).size, 3);

  const mem = new VmmioSpace(1, 1, 64, 32, 8);
  assert.deepEqual(mem.loadU32(0), { ok: true, value: 0 });
  assert.equal(mem.tlbHits, 0);
  assert.equal(mem.tlbMisses, 0); // Stage 1 RAM bypass never touches TLB

  assert.deepEqual(mem.loadU32(0xb000_0000), { ok: false, error: "undefined_fc" });
  const unreg = mem.loadU32(0xc000_1000);
  assert.deepEqual(unreg, { ok: false, error: "unregistered_page" });

  // Read-only SHM mapping enforces write denial even after TLB hit
  const bytes = new Uint8Array(16);
  mem.mapShared(0xe000_0000, 1, bytes, () => 7, { read: true, write: false });
  assert.deepEqual(mem.loadU32(0xe000_0000, 7), { ok: true, value: 0 });
  const missesAfterWarm = mem.tlbMisses;
  assert.deepEqual(mem.storeU32(0xe000_0000, 42, 7), { ok: false, error: "access_violation" });
  assert.equal(mem.tlbHits, 1);
  assert.equal(mem.tlbMisses, missesAfterWarm);

  // Unmap invalidates TLB and forces unregistered_page on next walk
  mem.unmapShared(1);
  assert.deepEqual(mem.loadU32(0xe000_0000, 7), { ok: false, error: "unregistered_page" });
  assert.equal(mem.tlbMisses, missesAfterWarm + 1);

  // Bit-parallel consecutive allocator
  const alloc = new ShmVirtualAddressAllocator(32);
  assert.equal(alloc.allocConsecutive(4), 0);
  assert.equal(alloc.allocConsecutive(8), 4);
  alloc.freeConsecutive(0, 4);
  assert.equal(alloc.allocConsecutive(2), 0);
  assert.equal(alloc.allocConsecutive(4), 12);
  assert.equal(ShmVirtualAddressAllocator.vpageToAddr(12), 0xe000_c000);
  assert.equal(fnv1a32("main") >>> 0, fnv1a32("main"));
});

test("ThreeBankCodeCache uses 2-bit cards, agingSweepStep(2,8), and binary-search sorted slots", () => {
  const cache = new ThreeBankCodeCache(1024, 128);
  cache.markExecuted(0);
  cache.markExecuted(4);
  cache.markExecuted(8);
  assert.equal(cache.getCardState(0), 1);
  assert.equal(cache.getCardState(4), 1);
  assert.equal(cache.getCardState(8), 1);
  cache.agingSweepStep(2, 8);
  assert.equal(cache.stats.agingDecays, 2);
  assert.equal(cache.getCardState(8), 1);
  const a = cache.insert(32, 64, 64);
  const b = cache.insert(8, 32, 64);
  assert.equal(cache.getEntryByPc(8)?.slotId, b.slotId);
  assert.equal(cache.getEntryByPc(32)?.slotId, a.slotId);
});
