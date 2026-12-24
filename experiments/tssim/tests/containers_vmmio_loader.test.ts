import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import {
  BitView,
  BumpArena,
  fnv1a32,
  MutableFlatMapStorage,
  MutableFlatSetStorage,
  ReadOnlyRadixBinaryTreeView,
} from "../src/tier1_core/containers.ts";
import { TRAP_OWNER_MISMATCH } from "../src/tier2_runtime/execution_context.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { foldXorTlbIndex, ShmVirtualAddressAllocator, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import { findExportedFunc, findImport, loadWasmModule, lookupByFileOffset } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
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

  // Tiny arena exhaustion triggers full rollback ({LoaderRollbackOnFailure})
  const tinyArena = new BumpArena(128);
  const oomRes = loadWasmModule(wasm, tinyArena);
  assert.equal(oomRes.ok, false);
  assert.equal(tinyArena.used, 0);

  // Malformed binary (invalid section id 0x1f) rolls back BumpArena to prior watermark ({LoaderRollbackOnFailure})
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
  assert.deepEqual(mem.loadU32(0, undefined), { ok: true, value: 0 });
  assert.equal(mem.tlbHits, 0);
  assert.equal(mem.tlbMisses, 0); // Stage 1 RAM bypass never touches TLB

  assert.deepEqual(mem.loadU32(0xb000_0000, undefined), { ok: false, error: "undefined_fc" });
  const unreg = mem.loadU32(0xc000_1000, undefined);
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

test("Regression #2: 8/16/64-bit interpreter loads and stores enforce SHM owner check", () => {
  const shmAddr = 0xe000_0000;
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I64] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [] },
      { params: [VALTYPE_I32, VALTYPE_I64], results: [] },
    ],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      { typeIndex: 0, locals: [], exportName: "ld8u", body: new CodeBuilder().localGet(0).op(OP.I32_LOAD8_U).raw([0x00, 0x00]).bytes },
      { typeIndex: 0, locals: [], exportName: "ld16u", body: new CodeBuilder().localGet(0).op(OP.I32_LOAD16_U).raw([0x01, 0x00]).bytes },
      { typeIndex: 1, locals: [], exportName: "ld64", body: new CodeBuilder().localGet(0).op(OP.I64_LOAD).raw([0x03, 0x00]).bytes },
      { typeIndex: 2, locals: [], exportName: "st8", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I32_STORE8).raw([0x00, 0x00]).bytes },
      { typeIndex: 2, locals: [], exportName: "st16", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I32_STORE16).raw([0x01, 0x00]).bytes },
      { typeIndex: 3, locals: [], exportName: "st64", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_STORE).raw([0x03, 0x00]).bytes },
    ],
  });
  const sys = createSystem({ mode: "interpreter" });
  assert.ok(sys.vsoc.load(wasm).ok);
  const backing = new Uint8Array(64);
  backing.fill(0x5a);
  sys.vsoc.currentMemory!.mapShared(shmAddr, 1, backing, () => 1, { read: true, write: true });
  sys.vsoc.currentExecContext!.caller_task_id = 2;
  for (const [name, args] of [
    ["ld8u", [shmAddr | 0]],
    ["ld16u", [shmAddr | 0]],
    ["ld64", [shmAddr | 0]],
    ["st8", [shmAddr | 0, 0x99]],
    ["st16", [shmAddr | 0, 0x1234]],
    ["st64", [shmAddr | 0, 0x0102030405060708n]],
  ] as const) {
    const out = sys.vsoc.callExport(name, args);
    assert.equal(out.kind, "trap", `${name} must trap`);
    if (out.kind === "trap") assert.equal(out.trapCode, TRAP_OWNER_MISMATCH, `${name} must return TRAP_OWNER_MISMATCH`);
  }
  assert.equal(backing[0], 0x5a);
  // Owner task 1 succeeds
  sys.vsoc.currentExecContext!.caller_task_id = 1;
  assert.deepEqual(sys.vsoc.callExport("ld8u", [shmAddr | 0]), { kind: "returned", values: [0x5a] });
  assert.deepEqual(sys.vsoc.callExport("st64", [shmAddr | 0, 0x0102030405060708n]), { kind: "returned", values: [] });
  assert.deepEqual(sys.vsoc.callExport("ld64", [shmAddr | 0]), { kind: "returned", values: [0x0102030405060708n] });
});

test("Regression #4: RuntimeMemory reclaims and coalesces freed SHM and host heap slices", () => {
  const mem = new RuntimeMemory(DEFAULT_SYSTEM_CONFIG);
  // Repeatedly alloc & free 64B beyond shmPoolBytes/64 (16) and hostHeapBytes/64 (64)
  for (let i = 0; i < 40; i += 1) {
    const s = mem.allocateShared(1, 64);
    assert.ok(s.ok, `SHM alloc ${i} failed`);
    assert.ok(mem.releaseShared(1, s.value.handle).ok);
  }
  for (let i = 0; i < 100; i += 1) {
    const h = mem.hostAlloc(64);
    assert.ok(h.ok, `hostAlloc ${i} failed`);
    assert.ok(mem.hostFree(h.value).ok);
  }
  // Out-of-order neighbor coalescing across full shmPoolBytes (1024B)
  const a = mem.allocateShared(1, 256);
  const b = mem.allocateShared(1, 512);
  const c = mem.allocateShared(1, 256);
  assert.ok(a.ok && b.ok && c.ok);
  assert.ok(mem.releaseShared(1, a.value.handle).ok);
  assert.ok(mem.releaseShared(1, c.value.handle).ok);
  assert.ok(mem.releaseShared(1, b.value.handle).ok);
  const full = mem.allocateShared(1, DEFAULT_SYSTEM_CONFIG.shmPoolBytes);
  assert.ok(full.ok, "coalesced full-pool allocation must succeed");
});

test("Regression #5 & #7: Loader rejects malformed global mutability and memop flags", () => {
  // #5: Section 2 import global mutability = 0x04 and 0xff (global.wast L385/L398)
  for (const mut of [0x04, 0xff]) {
    const mod = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x02, 0x07, 0x01, 0x01, 0x65, 0x01, 0x67, 0x03, 0x7f, mut,
    ]);
    assert.equal(loadWasmModule(mod).ok, false, `import global mut=${mut} must fail`);
  }
  // #5: Section 6 defined global mutability = 0x02
  const defGlobalBad = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x06, 0x06, 0x01, 0x7f, 0x02, 0x41, 0x00, 0x0b,
  ]);
  assert.equal(loadWasmModule(defGlobalBad).ok, false, "defined global mut=2 must fail");

  // #7: memop flags >= 0x40 (align.wast L968 flags=0x80, L987 flags=0x100, and multi-memory 0x40)
  for (const alignBytes of [[0x40], [0x80, 0x01], [0x80, 0x02]]) {
    const body = new CodeBuilder().i32Const(0).op(OP.I32_LOAD).raw([...alignBytes, 0x00]).op(OP.DROP).bytes;
    const mod = emitWasmModule({
      types: [{ params: [], results: [] }],
      memory: { initialPages: 1, maxPages: 1 },
      functions: [{ typeIndex: 0, locals: [], exportName: "bad_align", body }],
    });
    assert.equal(loadWasmModule(mod).ok, false, `memop flags ${alignBytes.join(",")} must fail`);
  }
});
