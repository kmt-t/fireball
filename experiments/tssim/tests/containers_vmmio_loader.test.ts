import { mappedMemory, mappedRoute, registerShmTasks, sharedSource } from "./shm_fixture.ts";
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
  ReadOnlyRadixBinaryTreeStorage,
} from "../src/tier1_core/containers.ts";
import { TRAP_OWNER_MISMATCH } from "../src/tier2_runtime/execution_context.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { bufferOps, type MemoryOps, LinearMemory, packStage3Pte, foldXorTlbIndex, ShmVirtualAddressAllocator, VmmioMappings, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import { findExportedFunc, findImport, loadWasmModule, lookupByFileOffset } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { ThreeBankCodeCache } from "../src/tier3_plugins/jit/jit_cache.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("BitView rejects invalid widths, origins and extents before access", () => {
  const store = new Uint8Array(2);
  for (const bits of [3, 5, 8]) assert.throws(() => new BitView(store, bits, 0, 1));
  assert.throws(() => new BitView(store, 2, 7, 1), /origin/);
  assert.throws(() => new BitView(store, 4, 2, 1), /origin/);
  assert.throws(() => new BitView(store, 2, -2, 1), /origin/);
  assert.throws(() => new BitView(store, 2, 14, 2), /exceeds/);
  assert.throws(() => new BitView(store, 2, 0, -1), /count/);
  assert.deepEqual(store, new Uint8Array(2));
});

test("BitView nested slices preserve every aligned field and its neighbours", () => {
  for (const bits of [1, 2, 4]) {
    const store = new Uint8Array(2);
    const view = new BitView(store, bits, 0, 16 / bits);
    assert.equal(view.slice(view.size(), view.size()).size(), 0);
    assert.throws(() => view.slice(0.5, 1.5));
    assert.throws(() => view.put(0.5, 1));
    for (let i = 1; i < view.size(); ++i) {
      const window = view.slice(1, view.size()).slice(i - 1, i);
      const value = (1 << bits) - 1;
      window.put(0, value);
      assert.equal(window.at(0), value);
      assert.equal(new DataView(store.buffer).getUint16(0, true), value << (i * bits));
      window.put(0, 0);
    }
  }
});

test("BitView packs 2-bit cards and absorbs non-byte slice origins", () => {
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
  assert.equal(map.view().find(20), undefined);
  assert.throws(() => view.find(20), /Stale/);

  const set = new MutableFlatSetStorage(4);
  assert.equal(set.insert(0x300), true);
  assert.equal(set.insert(0x100), true);
  assert.equal(set.insert(0x200), true);
  assert.equal(set.view().narrow(0x100, 0x200).contains(0x300), false);
  assert.equal(set.view().contains(0x200), true);
});

test("RadixBinaryTreeView supports radixShift buckets, collisions, and ROM interval lookup", () => {
  const tree = new ReadOnlyRadixBinaryTreeStorage(
    [
      { key: 10, value: { s: 10, e: 20, id: "a" } },
      { key: 40, value: { s: 40, e: 60, id: "b" } },
      { key: 40, value: { s: 40, e: 60, id: "b2" } },
    ],
    5,
  ).asView();
  assert.deepEqual(Array.from(tree["radixTable"]), [0, 1, 3]);
  assert.equal(tree.find(10)?.id, "a");
  assert.equal(tree.findMatching(40, (v) => v.id === "b2")?.id, "b2");
  assert.equal(tree.findInterval(50, (v) => v.s, (v) => v.e)?.id, "b2");
  assert.equal(tree.findInterval(25, (v) => v.s, (v) => v.e), undefined);
});

test("Loader searches ROM-backed records, streams data/elem, and rolls back BumpArena on failure", () => {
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
  assert.equal("radixOffset" in loaded.value.arenaLayout, false);
  assert.equal(findExportedFunc(loaded.value, "main"), 1);
  assert.ok(findImport(loaded.value, "env", "ext") !== null);
  assert.equal(findImport(loaded.value, "env", "missing"), null);
  assert.equal(lookupByFileOffset(loaded.value, 8)?.kind, "SECTION");
  assert.equal(lookupByFileOffset(loaded.value, wasm.byteLength + 10), null);
  for (const key of ["importIndex", "exportIndex", "entityOffsetIndex"]) assert.equal(key in loaded.value, false);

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

test("TEST-VMMIO-01 / TEST-VMMIO-02: RAM bypass checks the entire width before writing", () => {
  const mem = new VmmioSpace(1, 1, 64, 8);
  const end = 65536;
  assert.ok(mem.storeU32(end - 4, 0x12345678, undefined).ok);
  const oob = { ok: false, error: "oob_access" };
  assert.deepEqual(mem.loadU8(end - 1, undefined), { ok: true, value: 0x12 });
  assert.deepEqual(mem.loadU8(end, undefined), oob);
  assert.deepEqual(mem.storeU16(end - 1, 0, undefined), oob);
  assert.deepEqual(mem.loadU32(end - 3, undefined), oob);
  assert.deepEqual(mem.loadU32(end - 4, undefined), { ok: true, value: 0x12345678 });
  assert.deepEqual([mem.tlbHits, mem.tlbMisses], [0, 0]);
});

test("VmmioSpace 2-stage folding XOR TLB separates FCs, checks perms on hit, and allocates SHM pages", () => {
  const { fold } = new VmmioMappings();
  const s14 = foldXorTlbIndex(0xe0003, fold);
  const s15 = foldXorTlbIndex(0xf0003, fold);
  assert.notEqual(s14, s15);

  const mem = new VmmioSpace(1, 1, 64, 8);
  assert.deepEqual(mem.loadU32(0, undefined), { ok: true, value: 0 });
  assert.equal(mem.tlbHits, 0);
  assert.equal(mem.tlbMisses, 0); // Stage 1 RAM bypass never touches TLB

  assert.deepEqual(mem.loadU32(0xb000_0000, undefined), { ok: false, error: "undefined_fc" });
  const unreg = mem.loadU32(0xc000_1000, undefined);
  assert.deepEqual(unreg, { ok: false, error: "unregistered_page" });

  // Read-only SHM mapping enforces write denial even after TLB hit
  const bytes = new Uint8Array(16);
  mem.mapShared(0xe000_0000, 1, sharedSource(bytes, () => 7), { read: true, write: false });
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

test("TEST-VMMIO-26: a full bitmap has no one-page candidate and preserves all reservations", () => {
  for (let pages = 1; pages <= 32; pages++) {
    const alloc = new ShmVirtualAddressAllocator(pages);
    assert.equal(alloc.allocConsecutive(pages), 0);
    for (let i = pages - 1; i >= 0; i--) {
      assert.equal(alloc.findConsecutive(1), null);
      assert.equal(alloc.allocConsecutive(1), null);
      alloc.freeConsecutive(i, 1);
      assert.equal(alloc.findConsecutive(1), i);
      assert.equal(alloc.allocConsecutive(1), i);
    }
    alloc.freeConsecutive(0, pages);
    assert.equal(alloc.allocConsecutive(pages), 0);
  }
});

test("ThreeBankCodeCache uses binary-search sorted slots", () => {
  const cache = new ThreeBankCodeCache(1024);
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
  registerShmTasks(sys.coos, 1);
  assert.ok(sys.coos.runAsTask(1, () => sys.memory.allocateShared(64)).ok);
  assert.ok(sys.vsoc.currentMemory!.storeU8(shmAddr, 0x5a, 1).ok);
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
    assert.ok(sys.vsoc.recover());
  }
  assert.deepEqual(sys.vsoc.currentMemory!.loadU8(shmAddr, 1), { ok: true, value: 0x5a });
  // Owner task 1 succeeds
  sys.vsoc.currentExecContext!.caller_task_id = 1;
  assert.deepEqual(sys.vsoc.callExport("ld8u", [shmAddr | 0]), { kind: "returned", values: [0x5a] });
  assert.deepEqual(sys.vsoc.callExport("st64", [shmAddr | 0, 0x0102030405060708n]), { kind: "returned", values: [] });
  assert.deepEqual(sys.vsoc.callExport("ld64", [shmAddr | 0]), { kind: "returned", values: [0x0102030405060708n] });
});

test("Regression #4: RuntimeMemory reclaims and coalesces freed SHM and host heap slices", () => {
  const mem = new RuntimeMemory(DEFAULT_SYSTEM_CONFIG, () => 1);
  // Repeatedly alloc & free 64B beyond shmPoolBytes/64 (16) and hostHeapBytes/64 (64)
  for (let i = 0; i < 40; i += 1) {
    const s = mem.allocateShared(64);
    assert.ok(s.ok, `SHM alloc ${i} failed`);
    assert.ok(mem.releaseShared(s.value).ok);
  }
  for (let i = 0; i < 100; i += 1) {
    const h = mem.hostAlloc(64);
    assert.ok(h.ok, `hostAlloc ${i} failed`);
    assert.ok(mem.hostFree(h.value).ok);
  }
  // Out-of-order neighbor coalescing across full shmPoolBytes (1024B)
  const a = mem.allocateShared(256);
  const b = mem.allocateShared(512);
  const c = mem.allocateShared(256);
  assert.ok(a.ok && b.ok && c.ok);
  assert.ok(mem.releaseShared(a.value).ok);
  assert.ok(mem.releaseShared(c.value).ok);
  assert.ok(mem.releaseShared(b.value).ok);
  const full = mem.allocateShared(DEFAULT_SYSTEM_CONFIG.shmPoolBytes);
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

test("Loader rejects excessive declarations, stack depth, invalid indices and element bounds", () => {
  const bodyModule = (body: number[]) => emitWasmModule({
    types: [{ params: [], results: [] }], memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], body }],
  });
  const invalid: [Uint8Array, RegExp][] = [
    [Buffer.from("0061736d01000000010401600000030201000a0a010801ffffffff077f0b", "hex"), /MAX_LOCALS/],
    [emitWasmModule({ types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: Array.from({ length: 300 }, () => VALTYPE_I32), body: [] }] }), /MAX_LOCALS/],
    [emitWasmModule({ types: [], functions: [{ typeIndex: 1, locals: [], body: [] }] }), /function type/],
    [emitWasmModule({ types: [], imports: [{ module: "m", name: "f", kind: "func", typeIndex: 2 }], functions: [] }), /function type/],
    [bodyModule([...Array.from({ length: 60 }, () => [OP.BLOCK, 0x40]).flat(), ...Array(60).fill(OP.END)]), /NESTING/],
    [bodyModule([...Array.from({ length: 300 }, () => [OP.I32_CONST, 0]).flat(), ...Array(300).fill(OP.DROP)]), /VALUE_STACK/],
    [Buffer.from("0061736d01000000010401600000030201000404017000000907010041000b01000a040102000b", "hex"), /table bounds/],
    [bodyModule([OP.PREFIX_FC, 11, 1]), /memory.fill/],
    [bodyModule([OP.PREFIX_FC, 10, 0, 1]), /memory.copy/],
  ];
  const arena = new BumpArena(65536);
  for (const [bytes, reason] of invalid) {
    const before = arena.save();
    const loaded = loadWasmModule(bytes, arena, DEFAULT_SYSTEM_CONFIG);
    assert.ok(!loaded.ok, String(reason));
    assert.match(loaded.error.message, reason);
    assert.equal(arena.save(), before);
  }
});

test("Start resumes after 64 backedges and immutable global imports precede definitions", () => {
  const sys = createSystem();
  // (start $s), with $s incrementing a local until 65.
  const start = Buffer.from("0061736d01000000010401600000030201000801000a16011401017f0340200041016a220041c100490d000b0b", "hex");
  assert.ok(sys.vsoc.load(start).ok);
  assert.equal(sys.vsoc.currentExecContext!.readLocalWord(0), 65);
  // (import "m" "g" (global i32)) (global i32 (i32.const 777)), with two getters.
  const wasm = Buffer.from("0061736d010000000105016000017f020801016d0167037f0003030200000607017f004189060b070d0203696d7000000364656600010a0b02040023000b040023010b", "hex");
  const unbound = sys.vsoc.load(wasm);
  assert.ok(!unbound.ok && unbound.error.code === "unsupported_feature");
  assert.ok(sys.vsoc.load(wasm, undefined, { globals: [{ module: "m", name: "g", valType: VALTYPE_I32, value: 42 }] }).ok);
  assert.deepEqual(sys.vsoc.callExport("imp"), { kind: "returned", values: [42] });
  assert.deepEqual(sys.vsoc.callExport("def"), { kind: "returned", values: [777] });
});

test("TEST-LOAD-16 / GOTCHA-LOAD-02: an import minimum of zero preserves the host memory and its limits", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "env", name: "ram", kind: "memory", initialPages: 0, maxPages: 3 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "read",
      body: new CodeBuilder().i32Const(0).i32Load().i32Const(1).op(OP.I32_ADD).op(OP.RETURN).bytes }],
    data: [{ offset: 0, bytes: [1, 2] }, { offset: 1, bytes: [3] },
      { offset: 65535, bytes: [7] }, { offset: 65536, bytes: [] }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, config: { maxLinearMemoryPages: 3 } });
    const memory = new LinearMemory(1, 2);
    const data = new Uint8Array(memory.buffer);
    data[2] = 5;
    assert.ok(sys.vsoc.load(wasm, undefined, { memories: [{ module: "env", name: "ram", memory }] }).ok);
    const guest = sys.vsoc.currentMemory!;
    assert.equal(guest.wasmMemory, memory);
    assert.deepEqual([...data.slice(0, 3)], [1, 3, 5]);
    assert.equal(data[65535], 7);
    for (const value of [10, 11, 12]) {
      data[0] = value;
      assert.deepEqual(sys.vsoc.callExport("read"), { kind: "returned", values: [0x50300 + value + 1] });
    }
    if (sys.jit) assert.ok(sys.jit.stats.handlerEntries > 0);
    assert.equal(guest.grow(1), 1);
    assert.equal(guest.grow(1), -1);
    assert.equal(memory.buffer.byteLength, 2 * 65536);
  }
});

test("TEST-LOAD-16: failed initialization leaves all host bytes intact and never substitutes a private memory", () => {
  const sys = createSystem({ config: { maxLinearMemoryPages: 3 } });
  const memory = new LinearMemory(1, 2);
  const bytes = new Uint8Array(memory.buffer);
  bytes.fill(42);
  const before = bytes.slice();
  const entry = { module: "env", name: "ram", kind: "memory", initialPages: 0, maxPages: 2 } as const;
  const base = { types: [], functions: [], data: [{ offset: 0, bytes: [99] }] };
  for (const invalid of [
    emitWasmModule({ ...base, imports: [entry], data: [...base.data, { offset: 65536, bytes: [1] }] }),
    emitWasmModule({ ...base, imports: [{ ...entry, initialPages: 2 }] }),
    emitWasmModule({ ...base, imports: [{ ...entry, maxPages: 1 }] }),
    emitWasmModule({ ...base, imports: [{ ...entry, name: "other" }] }),
    emitWasmModule({ ...base, imports: [entry, entry] }),
    emitWasmModule({ ...base, imports: [entry], memory: { initialPages: 1 } }),
    emitWasmModule({ ...base, memory: { initialPages: 0 } }),
  ]) {
    assert.equal(sys.vsoc.load(invalid, undefined, { memories: [{ module: "env", name: "ram", memory }] }).ok, false);
    assert.deepEqual(bytes, before);
  }
  assert.equal(sys.vsoc.load(emitWasmModule({ ...base, imports: [entry] })).ok, false);
});

test("TEST-LOAD-16: re-export uses the grown memory without sharing vMMIO mappings", () => {
  const source = createSystem({ config: { maxLinearMemoryPages: 3 } });
  const target = createSystem({ config: { maxLinearMemoryPages: 3 } });
  const provider = emitWasmModule({
    types: [], functions: [], memory: { initialPages: 1, maxPages: 3, exportName: "ram" },
  });
  assert.ok(source.vsoc.load(provider).ok);
  const original = source.vsoc.currentMemory!;
  registerShmTasks(source.coos, 1);
  assert.ok(source.coos.runAsTask(1, () => source.memory.allocateShared(4)).ok);
  assert.ok(original.loadU32(0xe0000000, 1).ok);
  const imports = { memories: [{ module: "env", name: "ram", memory: original.wasmMemory }] };
  const consumer = emitWasmModule({
    types: [], functions: [],
    imports: [{ kind: "memory", module: "env", name: "ram", initialPages: 2 }],
    data: [{ offset: 65536, bytes: [42] }],
  });
  assert.equal(target.vsoc.load(consumer, 1, imports).ok, false);
  assert.equal(original.grow(1), 1);
  assert.ok(target.vsoc.load(consumer, 1, imports).ok);
  const bound = target.vsoc.currentMemory!;
  assert.deepEqual(original.loadU8(65536, 1), { ok: true, value: 42 });
  assert.deepEqual(bound.loadU32(0xe0000000, 1), { ok: false, error: "unregistered_page" });
  assert.equal(bound.grow(1), 2);
  assert.equal(original.pageCount, 3);
  assert.ok(original.storeU32(131072, 1234, 1).ok);
  assert.deepEqual(bound.loadU32(131072, 1), { ok: true, value: 1234 });
});

test("Loader enforces maxTables, maxMemories, maxElements, and maxDataSegments limits", () => {
  const data = Array.from({ length: 65 }, (_v, i) => ({ offset: i, bytes: [1] }));
  const tooManyData = emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [], data });
  const sys = createSystem({ config: { maxDataSegments: 64, maxElements: 64, maxTables: 0, maxMemories: 1 } });
  assert.equal(sys.vsoc.load(tooManyData).ok, false);
  const withTable = emitWasmModule({ types: [{ params: [], results: [] }], table: { funcIndices: [0] }, functions: [{ typeIndex: 0, locals: [], body: [] }] });
  assert.equal(sys.vsoc.load(withTable).ok, false);
  const zeroMemSys = createSystem({ config: { maxMemories: 0 } });
  const withMem = emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] });
  assert.equal(zeroMemSys.vsoc.load(withMem).ok, false);

  // #25: maxElements applies ONLY to element segments, never to exports/types/imports/globals
  const expEntries: number[] = [65];
  for (let i = 0; i < 65; i += 1) {
    const name = `e${i}`;
    expEntries.push(name.length, ...Buffer.from(name), 0, 0);
  }
  const manyExports = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type 0: () -> ()
    0x03, 0x02, 0x01, 0x00, // func 0: type 0
    0x07, ...(() => { const n = expEntries.length; return n < 128 ? [n] : [(n & 0x7f) | 0x80, n >>> 7]; })(), ...expEntries,
    0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b, // code 0: end
  ]);
  const bigExpSys = createSystem({ config: { profileName: "test-host", maxElements: 64, runtimeArenaBytes: 8192 } });
  assert.equal(bigExpSys.vsoc.load(manyExports).ok, true);
  bigExpSys.destroy();
  sys.destroy();
  zeroMemSys.destroy();
});

test("TEST-LOAD-07: failed links and start traps preserve the runtime metadata prefix", () => {
  const sys = createSystem({ config: { maxModules: 2 } });
  const { vsoc } = sys;
  const good = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "get", body: new CodeBuilder().i32Const(42).bytes }],
  });
  const first = vsoc.load(good, 1, { moduleName: "first" });
  assert.ok(first.ok && first.value.arenaLayout);
  const watermark = first.value.arenaLayout.totalBytes;
  const missing = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "missing", name: "fn", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  // (module (func unreachable) (start 0))
  const trap = Buffer.from("0061736d01000000010401600000030201000801000a05010300000b", "hex");
  for (let i = 0; i < 20; ++i) {
    const link = vsoc.load(missing, 1, { moduleName: "failed" });
    assert.ok(!link.ok && /missing/i.test(link.error.message));
    const start = vsoc.load(trap, 1, { moduleName: "failed" });
    assert.ok(!start.ok && /start trap/.test(start.error.message));
  }
  assert.equal(vsoc.findRegisteredModule("failed"), null);
  assert.equal(vsoc.registeredModuleCount, 1);
  assert.deepEqual(vsoc.callExport("get"), { kind: "returned", values: [42] });
  assert.equal(vsoc.reset(), false); // No managed boot configuration.
  const second = vsoc.load(good);
  assert.ok(second.ok && second.value.arenaLayout);
  assert.equal(second.value.arenaLayout.headerOffset, Math.ceil(watermark / 8) * 8);
  assert.equal(vsoc.findRegisteredModule("first"), first.value);
  assert.equal(vsoc.registeredModuleCount, 2);
  const full = vsoc.load(good);
  assert.ok(!full.ok && /module limit/.test(full.error.message));
  assert.equal(vsoc.currentExecContext!.mod, second.value);
  vsoc.destroy();
  assert.equal(vsoc.registeredModuleCount, 0);
  assert.equal(vsoc.findRegisteredModule("first"), null);
  assert.equal(sys.memory.acquireRuntimeArena(1).ok, false);
  sys.destroy();
});

test("TEST-LOAD-07: capacity is shared across successful loads and reclaimed on failure", () => {
  const empty = Buffer.from("0061736d01000000", "hex");
  const sys = createSystem({ config: { runtimeArenaBytes: 156, maxModules: 8 } });
  const first = sys.vsoc.load(empty);
  assert.ok(first.ok && first.value.arenaLayout);
  const big = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "big", body: new CodeBuilder().bytes }],
  });
  const failed = sys.vsoc.load(big);
  assert.ok(!failed.ok && /arena exhausted/.test(failed.error.message));
  const second = sys.vsoc.load(empty);
  assert.ok(second.ok && second.value.arenaLayout);
  assert.equal(second.value.arenaLayout.headerOffset, Math.ceil(first.value.arenaLayout.totalBytes / 8) * 8);
  const overflow = sys.vsoc.load(empty);
  assert.ok(!overflow.ok && /arena exhausted/.test(overflow.error.message));
  assert.equal(sys.vsoc.registeredModuleCount, 2);
  sys.destroy();
});

test("TEST-LOAD-07: instance slots use the same arena as metadata and roll back together", () => {
  const header = "0061736d01000000";
  const huge = Buffer.from(header + "0406017000818002", "hex"); // (table 32769 funcref)
  const one = Buffer.from(header + "040401700001", "hex");
  const both = Buffer.from(header + "0404017000010606017f0141000b", "hex");
  const { vsoc } = createSystem({ config: { runtimeArenaBytes: 84 } });
  assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(huge)));
  const rejected = vsoc.load(huge);
  assert.ok(!rejected.ok && /arena exhausted/.test(rejected.error.message));
  assert.equal(vsoc.registeredModuleCount, 0);
  const accepted = vsoc.load(one);
  assert.ok(accepted.ok && accepted.value.arenaLayout);
  assert.equal(accepted.value.arenaLayout.tableSlotsOffset, 76);
  assert.equal(accepted.value.arenaLayout.totalBytes, 84);
  assert.equal(vsoc.currentExecContext!.table.length, 1);

  const probe = loadWasmModule(both, new BumpArena(512));
  assert.ok(probe.ok && probe.value.arenaLayout);
  const layout = probe.value.arenaLayout;
  assert.ok(layout.globalValuesOffset !== null);
  assert.equal(layout.globalValuesOffset % 8, 0);
  assert.equal(layout.tableSlotsOffset, layout.globalValuesOffset + 8);
  assert.equal(layout.totalBytes, layout.globalValuesOffset + 16);
  for (const capacity of [layout.globalValuesOffset + 7, layout.totalBytes - 1, layout.totalBytes]) {
    const arena = new BumpArena(capacity);
    assert.equal(loadWasmModule(both, arena).ok, capacity === layout.totalBytes);
    assert.equal(arena.used, capacity === layout.totalBytes ? capacity : 0);
  }
});

test("TEST-LOAD-16: a borrowed table consumes no local slots and cannot hide a second table", () => {
  const header = "0061736d01000000";
  const imported = "020901016d017401700001";
  const bytes = Buffer.from(header + imported, "hex");
  const { vsoc } = createSystem();
  const provider = vsoc.load(Buffer.from(header + "04040170004007050101740100", "hex"), 1, { moduleName: "m" });
  assert.ok(provider.ok && provider.value.arenaLayout);
  const table = vsoc.currentExecContext!.table;
  const imports = { tables: [{ module: "m", name: "t", table }] };
  assert.equal(vsoc.load(Buffer.from(header + imported + "040401700001", "hex"), 1, imports).ok, false);
  const linked = vsoc.load(bytes, 1, imports);
  assert.ok(linked.ok && linked.value.arenaLayout);
  assert.equal(linked.value.arenaLayout.headerOffset, Math.ceil(provider.value.arenaLayout.totalBytes / 8) * 8);
  assert.equal(linked.value.arenaLayout.tableSlotsOffset, null);
  assert.equal(vsoc.currentExecContext!.table, table);
  assert.equal(table.length, 64);
  assert.equal(loadWasmModule(bytes, new BumpArena(256), { maxTables: 0 }).ok, false);
});

test("One runtime shares vMMIO across A/B/C while calls and vDMA select the bound linear memory", () => {
  const shm = 0xe000_0000;
  const types = [{ params: [], results: [VALTYPE_I32] }] as const;
  const provider = emitWasmModule({
    types, memory: { initialPages: 1, maxPages: 2, exportName: "ram" },
    functions: [{ typeIndex: 0, locals: [], exportName: "read",
      body: new CodeBuilder().i32Const(4).i32Const(shm | 0).i32Const(4).memoryCopy()
        .i32Const(0).i32Load().i32Const(4).i32Load().op(OP.I32_ADD).bytes }],
  });
  const caller = emitWasmModule({
    types, memory: { initialPages: 1 },
    imports: [{ module: "A", name: "read", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().call(0).i32Const(0).i32Load().op(OP.I32_ADD).bytes }],
  });
  const consumer = emitWasmModule({
    types: [], functions: [], imports: [{ module: "A", name: "ram", kind: "memory", initialPages: 1 }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, config: { maxLinearMemoryPages: 2 } });
    const { vsoc } = sys;
    const actor = sys.coos.registerTask("io", "runtime", () => "yield");
    assert.ok(actor.ok);
    sys.coos.runAsTask(actor.value, () => {
      assert.ok(vsoc.load(provider, actor.value, { moduleName: "A" }).ok);
      const a = vsoc.currentMemory!;
      assert.ok(a.storeU32(0, 10, 1).ok);
      const block = sys.memory.allocateShared(4);
      assert.ok(block.ok);
      assert.ok(a.storeU32(shm, 2, actor.value).ok);
      const held = sys.hal.mapBuffer(2, "tx");
      assert.ok(held.ok);
      assert.ok(a.storeU32(0xd000_2000, 55, actor.value).ok);
      assert.ok(a.loadU32(shm, actor.value).ok);
      const hits = a.tlbHits;
      assert.ok(vsoc.load(caller, actor.value, { moduleName: "B" }).ok);
      const b = vsoc.currentMemory!;
      assert.notEqual(a.wasmMemory, b.wasmMemory);
      assert.ok(a.sharesMappings(b));
      assert.deepEqual(b.loadU32(0xc000_100c, actor.value), { ok: true, value: 8 });
      assert.deepEqual(b.loadU32(shm, actor.value), { ok: true, value: 2 });
      assert.equal(a.tlbHits, hits + 1);
      assert.deepEqual(b.loadU32(shm, 255), { ok: false, error: "owner_mismatch" });
      assert.deepEqual(b.loadU32(0xd000_2000, actor.value), { ok: true, value: 55 });
      assert.ok(b.storeU32(0, 30, actor.value).ok);
      assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [42] });
      assert.deepEqual(b.loadU32(4, actor.value), { ok: true, value: 0 });
      assert.ok(vsoc.load(consumer, actor.value).ok);
      const c = vsoc.currentMemory!;
      assert.equal(c.wasmMemory, a.wasmMemory);
      assert.deepEqual(c.loadU32(4, actor.value), { ok: true, value: 2 });
      assert.equal(c.grow(1), 1);
      assert.equal(a.pageCount, 2);
      assert.equal(b.pageCount, 1);
      assert.ok(c.loadU32(65536, actor.value).ok);
      assert.equal(b.loadU32(65536, actor.value).ok, false);
      c.setGuestRamWindow(10);
      assert.equal(a.loadU32(7, actor.value).ok, false);
      assert.equal(b.storeU32(7, 8, actor.value).ok, false);
      assert.equal(b.loadU32(6, actor.value).ok, true);
      assert.ok(sys.memory.releaseShared(block.value).ok);
      assert.deepEqual(b.loadU32(shm, actor.value), { ok: false, error: "unregistered_page" });
      assert.ok(sys.hal.unmapBuffer(held.value.handle).ok);
      assert.deepEqual(a.loadU32(0xd000_2000, actor.value), { ok: false, error: "unregistered_page" });
    });
    sys.destroy();
  }
});

test("Stage 3 packs memory ID and page, caches translations and clips padding without aliasing", () => {
  assert.equal(packStage3Pte(4095, 255, 15, 254), 0xffff_fffe);
  assert.throws(() => packStage3Pte(4096, 0, 14, 1));
  assert.throws(() => packStage3Pte(1, 256, 14, 1));
  const mem = new VmmioSpace(1, 1, 4);
  const shm = 0xe000_0000;
  const hal = 0xd000_0000;
  const ram = new Uint8Array(6200).fill(0x77);
  assert.ok(mem.mapShared(shm, 1, sharedSource(ram.subarray(7, 6007), () => 7)));
  assert.ok(mem.mapHalBuffer(hal, ram.subarray(6011, 6111), () => 7, "tx"));
  assert.ok(mem.storeU32(shm + 5998, 0x44332211, 7).ok);
  assert.deepEqual(mem.loadU32(shm + 5998, 7), { ok: true, value: 0x2211 });
  assert.equal(ram[6007], 0x77);
  assert.ok(mem.transferVdma(0, shm + 5998, 6, 7).ok);
  assert.deepEqual([...mem.rawBytes().slice(0, 6)], [17, 34, 0, 0, 0, 0]);
  assert.ok(mem.transferVdma(hal + 99, 0, 6, 7).ok);
  assert.equal(ram[6110], 17);
  assert.equal(ram[6111], 0x77);
  assert.equal(mem.loadU8(hal + 100, 8).ok, false);
  assert.equal(mem.loadU8(shm + 8192, 7).ok, false);
  const region = { mode: "shared", bytes: new Uint8Array([42]), rights: { read: true, write: false } } as const;
  assert.ok(mem.registerPassthrough(0xf000_0000, region).ok);
  assert.deepEqual(mem.loadU8(0xf000_0000, 7), { ok: true, value: 42 });
  assert.equal(mem.loadU8(0xf000_0001, 7).ok, false);
  assert.equal(mem.registerPassthrough(0xf000_0000, region).ok, false);
  mem.detachPassthrough();
  assert.ok(mem.registerPassthrough(0xf000_0000, { ...region, bytes: new Uint8Array([43]) }).ok);
  assert.deepEqual(mem.loadU8(0xf000_0000, 7), { ok: true, value: 43 });
  assert.equal(mem.mapShared(shm, 1, sharedSource(new Uint8Array(8193), () => 7)), false);
  assert.deepEqual(mem.loadU32(shm + 5998, 7), { ok: true, value: 0x2211 });
  mem.unmapShared(1);
  assert.equal(mem.loadU8(shm + 5998, 7).ok, false);
  assert.equal(mem.loadU8(shm, 7).ok, false);
  assert.equal(mem.unmapHalBuffer(8), false);
  assert.ok(mem.unmapHalBuffer(7));
  assert.equal(mem.loadU8(hal, 7).ok, false);
});

test("restoring a multi-page loan reserves its range and a full table rejects HAL without mutation", () => {
  const mem = new VmmioSpace(1, 1, 3);
  const bytes = new Uint8Array(6000);
  const source = sharedSource(bytes, () => 7);
  const base = mem.allocAndMapShm(1, source)!;
  assert.equal(base, 0xe0000000);
  const restore = mem.captureSharedMapping(1)!;
  mem.unmapShared(1);
  assert.equal(mem.allocAndMapShm(2, sharedSource(new Uint8Array(1), () => 8)), base);
  assert.equal(restore(source), false);
  mem.unmapShared(2);
  assert.ok(restore(source));
  assert.equal(mem.allocAndMapShm(2, sharedSource(new Uint8Array(1), () => 8)), base + 8192);
  assert.equal(mem.mapHalBuffer(0xd0000000, new Uint8Array(1), () => 7, "tx"), false);
  assert.ok(mem.storeU8(base + 5999, 42, 7).ok);
  assert.equal(bytes[5999], 42);
  mem.unmapShared(1);
  assert.ok(mem.mapHalBuffer(0xd0000000, new Uint8Array(1), () => 7, "tx"));
});

test("TEST-VMMIO-11/28: hits dispatch through the binding and DMA checks both endpoints first", () => {
  const mappings = new VmmioMappings(6, 4, 32);
  const mem = new VmmioSpace(new LinearMemory(1, 1), mappings);
  const addr = 0xf000_0000;
  const bytes = new Uint8Array(6);
  const calls: string[] = [];
  const ops = {
    ...bufferOps,
    bulk: {
      read(...args) { calls.push("r"); return bufferOps.bulk!.read(...args); },
      write(...args) { calls.push("w"); bufferOps.bulk!.write(...args); },
    },
    read(...args) { calls.push("r"); return bufferOps.read(...args); },
    write(...args) { calls.push("w"); bufferOps.write(...args); },
  } satisfies MemoryOps;
  assert.ok(mem.registerPassthrough(addr, {
    mode: "exclusive", bytes, ops, rights: { read: true, write: true },
  }, () => 7).ok);
  assert.ok(mem.lendPassthrough({ read: true, write: true }));
  assert.ok(mem.storeU32(addr, 0x04030201, 7).ok);
  for (let i = 0; i < 2; i++) assert.deepEqual(mem.loadU32(addr, 7), { ok: true, value: 0x04030201 });
  assert.equal(mem.tlbHits, 2);
  assert.equal(mem.loadU32(addr, 8).ok, false);
  assert.equal(mem.transferVdma(addr, addr + 4096, 4, 7).ok, false);
  assert.equal(mem.transferVdma(addr + 4096, addr, 4, 7).ok, false);
  assert.ok(mem.transferVdma(addr, addr, 0, 7).ok);
  assert.deepEqual(calls, ["w", "r", "r"]);
  assert.ok(mem.transferVdma(addr + 2, addr, 4, 7).ok);
  assert.deepEqual([...bytes], [1, 2, 1, 2, 3, 4]);
  // SHM allows a padded read. Passthrough requires an exact in-range span.
  const shm = 0xe000_0000;
  assert.ok(mem.mapShared(shm, 1, sharedSource(bytes, () => 7)));
  assert.ok(mem.transferVdma(addr, shm + 4, 4, 7).ok);
  assert.deepEqual([...bytes], [3, 4, 0, 0, 3, 4]);
  assert.equal(calls.join(""), "wrrrww");
});

test("Passthrough register: one aligned access, no scalar fallback for bulk", () => {
  const mem = new VmmioSpace(1, 1, 6, 4);
  const addr = 0xf000_0000;
  const ctx = new Uint8Array(8);
  ctx[0] = 7;
  const calls: number[] = [];
  const denied = { ok: false, error: "access_violation" };
  const options = { mode: "shared", rights: { read: true, write: true } } as const;
  assert.deepEqual(mem.registerPassthrough(addr, { ...options, bytes: ctx.subarray(1), ops: {
    fixedWidth: 4,
    read() { return 0; },
    write() { assert.fail("misaligned binding installed"); },
  } }), denied);
  assert.ok(mem.registerPassthrough(addr, { ...options, bytes: ctx, ops: {
    fixedWidth: 4,
    read(bytes, off, width) {
      calls.push(width);
      const value = bytes[off]!;
      bytes[off] = 0;
      return value;
    },
    write(bytes, off, width, value) {
      calls.push(-width);
      bytes[off] = bytes[off]! & ~Number(value);
    },
  } }).ok);
  assert.ok(mem.storeU32(addr, 2, 1).ok);
  assert.equal(ctx[0], 5);
  assert.deepEqual(mem.loadU8(addr, 1), denied);
  assert.deepEqual(mem.storeU32(addr + 1, 1, 1), denied);
  for (const n of [0, 4]) {
    assert.deepEqual(mem.transferVdma(0, addr, n, 1), denied);
    assert.deepEqual(mem.transferVdma(addr, 0, n, 1), denied);
  }
  assert.deepEqual(mem.loadU32(addr, 1), { ok: true, value: 5 });
  assert.equal(ctx[0], 0);
  assert.deepEqual(calls, [-4, 4]);
});

test("TEST-VMMIO-33: revoke both pages without touching HAL or the physical resource", () => {
  const mem = new VmmioSpace(1, 1, 3, 4);
  const port = 0xf000_0000;
  const bytes = new Uint8Array(6000).fill(42);
  const rights = { read: true, write: true };
  let task = 7;
  const current = () => task;
  assert.ok(mem.registerPassthrough(port, { mode: "exclusive", bytes, rights, ops: bufferOps }, current).ok);
  assert.ok(mem.mapHalBuffer(0xd000_0000, new Uint8Array(32), current, "tx"));
  assert.ok(mem.lendPassthrough({ read: true, write: false }));
  assert.ok(mem.loadU8(port, task).ok);
  assert.ok(mem.transferVdma(0, port + 4096, 4, task).ok);
  assert.equal(mem.transferVdma(port + 4096, 0, 4, task).ok, false);
  task = 8;
  assert.equal(mem.transferVdma(0, port + 4096, 4, 7).ok, false);
  assert.equal(mem.reclaimPassthrough(task), false);
  assert.ok(mem.reclaimPassthrough(7));
  task = 7;
  assert.ok(mem.loadU8(0xd000_0000, task).ok);
  for (const addr of [port, port + 4096]) {
    assert.deepEqual(mem.loadU8(addr, task), { ok: false, error: "unregistered_page" });
  }
  assert.ok(bytes.every(x => x === 42));
  assert.ok(mem.lendPassthrough(rights));
  assert.ok(mem.storeU8(port + 4096, 1, task).ok);
  assert.ok(mem.returnPassthrough());
  assert.equal(bytes[4096], 1);
});

test("TEST-LOAD-30: imported and defined functions share one index limit", () => {
  const types = [{ params: [], results: [] }];
  const imp = { module: "B", name: "f", kind: "func" as const, typeIndex: 0 };
  const fn = { typeIndex: 0, locals: [], body: [] };
  for (const [imports, functions] of [[[imp, imp], []], [[imp], [fn]], [[], [fn, fn]]] as const) {
    const bytes = emitWasmModule({ types, imports, functions });
    assert.ok(loadWasmModule(bytes, undefined, { maxFunctions: 2 }).ok);
    // The function count must be rejected before even the arena header is reserved.
    const overflow = loadWasmModule(bytes, new BumpArena(8), { maxFunctions: 1 });
    assert.ok(!overflow.ok && /FB_CONF_MAX_FUNCTIONS/.test(overflow.error.message));
  }
});

test("TEST-MEM-42: adjacent SHM allocations fill the physical pool without sharing page padding", () => {
  const mod = emitWasmModule({ types: [], functions: [] });
  for (const [first, second] of [[1, 8], [20, 44], [64, 960]] as const) {
    const capacity = first + second;
    const sys = createSystem({ config: { shmPoolBytes: capacity } });
    const task = sys.coos.registerTask("owner", "runtime", () => "yield");
    assert.ok(task.ok);
    const owner = task.value;
    assert.ok(sys.vsoc.load(mod, owner).ok);
    const space = sys.vsoc.currentMemory!;
    const base = 0xe0000000;
    sys.coos.runAsTask(owner, () => {
      const a = sys.memory.allocateShared(first);
      const b = sys.memory.allocateShared(second);
      assert.ok(a.ok && b.ok);
      assert.equal(b.value.baseAddress, a.value.baseAddress + first);
      assert.equal(a.value.sizeBytes, first);
      assert.equal(b.value.sizeBytes, second);
      const value = 0x1122334455667788n;
      assert.ok(space.storeU64(base + 4096, value, owner).ok);
      assert.ok(space.storeU64(base + first - 1, 0xffffn, owner).ok);
      assert.deepEqual(space.loadU64(base + first - 1, owner), { ok: true, value: 0xffn });
      assert.deepEqual(sys.memory.allocateShared(1), { ok: false, error: "out_of_memory" });
      assert.ok(sys.memory.releaseShared(a.value).ok);
      assert.deepEqual(space.loadU64(base + 4096, owner), { ok: true, value });
      assert.ok(sys.memory.releaseShared(b.value).ok);
      const whole = sys.memory.allocateShared(capacity);
      assert.ok(whole.ok);
      assert.equal(whole.value.baseAddress, a.value.baseAddress);
      assert.deepEqual(space.loadU64(base + first, owner), { ok: true, value: 0n });
      assert.ok(sys.memory.releaseShared(whole.value).ok);
    });
    sys.destroy();
  }
});

test("TEST-MEM-07/10b/12/39 and TEST-VMMIO-24: one allocation retains its extent and PTE identity across IPC handoff", () => {
  for (const size of [100, 512, 4096, 4097, 8292]) {
    const { coos, memory, send } = mappedRoute({ ...DEFAULT_SYSTEM_CONFIG, memoryPoolSize: 16384, shmPoolBytes: 12288, maxShmBlocks: 1, maxShmPages: 4 });
    const mappings = new VmmioMappings(4, 1, 4);
    const space = new VmmioSpace(new LinearMemory(1, 1), mappings);
    const base = 0xe0000000;
    const pages = Math.ceil(size / 4096);
    memory.onMapPage = id => assert.equal(space.allocAndMapShm(id, memory), base);
    memory.onUnmapShared = id => space.unmapShared(id);
    const block = coos.runAsTask(1, () => memory.allocateShared(size));
    assert.ok(block.ok);
    assert.equal(block.value.sizeBytes, size);
    const { handle, baseAddress } = block.value;
    const id = handle & 0xffff;
    function checkMapping(owner: number): void {
      assert.equal(mappings.ptes.size, pages);

      for (let i = 0; i < pages; i++) {
        const word = mappings.pteView.find((base >>> 12) + i);
        assert.ok(word !== undefined);
        assert.equal(word >>> 20, id);
        assert.equal((word >>> 12) & 255, i);
        assert.equal(word & 255, owner);
      }
    }
    checkMapping(1);
    assert.ok(space.storeU8(base + size - 1, 42, 1).ok);
    const request = send(handle);
    assert.equal(mappings.ptes.size, 0);
    assert.ok(mappings.tlbVpns.every(tag => tag === -1));
    for (const owner of [1, 2]) {
      assert.deepEqual(space.loadU8(base + size - 1, owner), { ok: false, error: "unregistered_page" });
    }
    const grant = request.receive();
    assert.equal(coos.runAsTask(2, () => request.msg.entries.at(0).typeScope), 0x41);
    assert.equal(grant & 0xffff, id);
    checkMapping(2);
    assert.deepEqual(space.loadU8(base + size - 1, 1), { ok: false, error: "owner_mismatch" });
    const claimed = coos.runAsTask(2, () => memory.claimShared(grant));
    assert.ok(claimed.ok);
    assert.equal(claimed.value.baseAddress, baseAddress);
    assert.equal(claimed.value.sizeBytes, size);
    checkMapping(2);
    assert.deepEqual(space.loadU8(base + size - 1, 2), { ok: true, value: 42 });
    if (size % 4096) {
      assert.ok(space.storeU8(base + size, 17, 2).ok);
      assert.deepEqual(space.loadU8(base + size, 2), { ok: true, value: 0 });
    }
    assert.ok(coos.runAsTask(2, () => memory.releaseShared(claimed.value)).ok);
    assert.equal(mappings.ptes.size, 0);
    assert.equal(memory.sharedMapping(id), null);
    assert.equal(space.allocAndMapShm(1, sharedSource(new Uint8Array(4 * 4096), () => 2)), base);
    space.unmapShared(1);
  }
});

test("TEST-MEM-14..16/39 and TEST-VMMIO-24: only the middle loan changes hands", () => {
  const { coos, memory, send, a, b } = mappedRoute({ ...DEFAULT_SYSTEM_CONFIG, memoryPoolSize: 16384,
    shmPoolBytes: 8192, maxShmBlocks: 3, maxShmPages: 8 });
  const tables = new VmmioMappings(4, 3, 8);
  const space = new VmmioSpace(new LinearMemory(1, 1), tables);
  memory.onMapPage = id => assert.ok(space.allocAndMapShm(id, memory) !== null);
  memory.onUnmapShared = id => space.unmapShared(id);
  function take(task: number, size: number) {
    const result = coos.runAsTask(task, () => memory.allocateShared(size));
    assert.ok(result.ok);
    return result.value;
  }
  const left = take(b, 100), mid = take(a, 6000), right = take(b, 100);
  assert.equal(mid.baseAddress, left.baseAddress + 100);
  assert.equal(right.baseAddress, mid.baseAddress + 6000);
  const base = 0xe000_1000;
  const id = mid.handle & 0xffff;
  assert.ok(space.storeU8(base - 4096, 11, b).ok);
  assert.ok(space.storeU8(base + 8192, 22, b).ok);
  assert.ok(space.storeU8(base + 5999, 42, a).ok);
  assert.deepEqual(space.loadU8(base + 6000, a), { ok: true, value: 0 });
  const wrong = { ok: false, error: "owner_mismatch" };
  assert.deepEqual(space.storeU8(base + 5999, 0, b), wrong);
  const pages = [base, base + 4096];
  for (const addr of pages) {
    assert.ok(space.loadU8(addr, a).ok);
    assert.equal(tables.pteView.find(addr >>> 12)! >>> 20, id);
  }
  const request = send(mid.handle);
  const absent = { ok: false, error: "unregistered_page" };
  for (const addr of pages) {
    assert.deepEqual(space.loadU8(addr, a), absent);
    assert.deepEqual(space.storeU8(addr, 1, b), absent);
  }
  const grant = request.receive();
  for (const addr of pages) {
    assert.equal(tables.pteView.find(addr >>> 12)! >>> 20, id);
    assert.deepEqual(space.storeU8(addr, 1, a), wrong);
    assert.ok(space.loadU8(addr, b).ok);
  }
  const view = coos.runAsTask(b, () => memory.claimShared(grant));
  assert.ok(view.ok);
  assert.equal(view.value.baseAddress, mid.baseAddress);
  assert.deepEqual(space.loadU8(base + 5999, b), { ok: true, value: 42 });
  assert.ok(coos.runAsTask(b, () => memory.releaseShared(view.value)).ok);
  assert.equal(tables.ptes.size, 2);
  for (const addr of pages) {
    assert.equal(tables.pteView.find(addr >>> 12), undefined);
    assert.deepEqual(space.loadU8(addr, a), absent);
    assert.deepEqual(space.storeU8(addr, 1, b), absent);
  }
  assert.deepEqual(space.loadU8(base - 4096, b), { ok: true, value: 11 });
  assert.deepEqual(space.loadU8(base + 8192, b), { ok: true, value: 22 });
});

test("TEST-MEM-36: synchronous reuse of A preserves B, and returning B preserves its new neighbour", () => {
  const memory = mappedMemory({ ...DEFAULT_SYSTEM_CONFIG, shmPoolBytes: 192, maxShmBlocks: 2 });
  const space = new VmmioSpace(1, 1);
  const base = 0xe000_0000;
  memory.onMapPage = id => assert.ok(space.allocAndMapShm(id, memory) !== null);
  memory.onUnmapShared = id => space.unmapShared(id);
  const a = memory.allocateShared(64), b = memory.allocateShared(128);
  assert.ok(a.ok && b.ok);
  assert.equal(b.value.baseAddress, a.value.baseAddress + 64);
  assert.ok(space.storeU8(base + 4096, 42, 1).ok);
  assert.ok(memory.releaseShared(a.value).ok);
  assert.deepEqual(space.loadU8(base, 1), { ok: false, error: "unregistered_page" });
  const c = memory.allocateShared(64);
  assert.ok(c.ok);
  assert.equal(c.value.baseAddress, a.value.baseAddress);
  assert.equal(c.value.handle & 0xffff, a.value.handle & 0xffff);
  assert.ok(space.storeU8(base, 17, 1).ok);
  assert.deepEqual(space.loadU8(base + 4096, 1), { ok: true, value: 42 });
  assert.ok(memory.releaseShared(b.value).ok);
  assert.deepEqual(space.loadU8(base, 1), { ok: true, value: 17 });
  assert.ok(memory.releaseShared(c.value).ok);
});

test("TEST-MEM-40: return closes retained translations before notification and permits immediate reuse", () => {
  const base = 0xe000_0000;
  for (const end of ["release", "exit", "cancel"] as const) {
    const { coos, memory, send } = mappedRoute({ ...DEFAULT_SYSTEM_CONFIG, memoryPoolSize: 16384,
      shmPoolBytes: 4608, maxShmBlocks: 1, maxShmPages: 2 });
    const tables = new VmmioMappings(2, 1, 2);
    const space = new VmmioSpace(new LinearMemory(1, 1), tables);
    assert.equal("getSharedBytes" in memory, false);
    assert.equal("memory" in tables || "tlbEntries" in tables, false);
    // Keep a second translation domain, including a TLB hit, outside the unmap callback.
    const stale = new VmmioSpace(1, 1);
    memory.onMapPage = id => assert.equal(space.allocAndMapShm(id, memory), base);
    memory.onUnmapShared = id => space.unmapShared(id);
    const first = coos.runAsTask(1, () => memory.allocateShared(4097));
    assert.ok(first.ok);
    const { handle, baseAddress } = first.value;
    const old = memory.sharedMapping(handle);
    assert.ok(old);
    const restore = space.captureSharedMapping(handle);
    assert.ok(restore);
    assert.ok(stale.mapShared(base, handle, memory));
    assert.ok(stale.storeU8(base + 4096, 42, 1).ok);
    assert.deepEqual(stale.loadU8(base + 4096, 1), { ok: true, value: 42 });
    assert.equal(stale.tlbHits, 1);
    let notices = 0;
    memory.onUnmapPage = id => {
      notices++;
      assert.equal(memory.readSharedOwner(id), null);
      assert.equal(memory.sharedMapping(id), null);
      assert.equal(memory.claimShared(handle).ok, false);
      assert.equal(stale.storeU8(base + 4096, 9, 1).ok, false);
      assert.equal(tables.ptes.size, 0);
    };
    if (end === "release") assert.ok(coos.runAsTask(1, () => memory.releaseShared(first.value)).ok);
    if (end === "exit") memory.reclaimTaskResources(1);
    if (end === "cancel") {
      const request = send(handle);
      assert.ok(coos.terminateTask(1).ok && request.msg.cancelled);
      assert.ok(coos.registerTask("replacement", "runtime", () => "yield", 1).ok);
    }
    assert.equal(notices, 1);
    const next = coos.runAsTask(1, () => memory.allocateShared(4097));
    assert.ok(next.ok);
    assert.equal(next.value.baseAddress, baseAddress);
    assert.equal(next.value.handle & 0xffff, handle & 0xffff);
    assert.deepEqual(space.loadU8(base + 4096, 1), { ok: true, value: 0 });
    assert.ok(space.storeU8(base + 4096, 56, 1).ok);
    assert.equal(stale.loadU8(base + 4096, 1).ok, false);
    assert.equal(stale.storeU8(base, 9, 1).ok, false);
    assert.equal(stale.transferVdma(0, base + 4096, 1, 1).ok, false);
    assert.equal(stale.transferVdma(base, 0, 1, 1).ok, false);
    assert.equal(stale.mapShared(base, handle, { sharedMapping: () => old }), false);
    assert.deepEqual(space.loadU8(base, 1), { ok: true, value: 0 });
    assert.deepEqual(space.loadU8(base + 4096, 1), { ok: true, value: 56 });
    space.unmapShared(next.value.handle);
    assert.equal(restore(memory), false);
    assert.equal(tables.ptes.size, 0);
  }
});

test("TEST-MEM-40: IPC cancellation restores permissions with a fresh grant to the same owner", () => {
  const { coos, memory, send } = mappedRoute(DEFAULT_SYSTEM_CONFIG);
  const space = new VmmioSpace(1, 1);
  const stale = new VmmioSpace(1, 1);
  const base = 0xe000_1000;
  const first = coos.runAsTask(1, () => memory.allocateShared(8));
  assert.ok(first.ok);
  const { handle } = first.value;
  assert.ok(space.mapShared(base, handle, memory, { read: true, write: false }));
  assert.ok(stale.mapShared(base, handle, memory));
  assert.ok(stale.storeU8(base, 42, 1).ok);
  memory.captureSharedMapping = id => {
    const restore = space.captureSharedMapping(id);
    return restore && (() => restore(memory));
  };
  memory.onUnmapShared = id => space.unmapShared(id);
  const request = send(handle);
  assert.equal(stale.loadU8(base, 1).ok, false);
  request.receive();
  assert.ok(coos.terminateTask(2).ok && request.msg.cancelled);
  assert.equal(stale.storeU8(base, 0, 1).ok, false);
  assert.equal(stale.loadU8(base, 1).ok, false);
  assert.deepEqual(space.loadU8(base, 1), { ok: true, value: 42 });
  assert.deepEqual(space.storeU8(base, 0, 1), { ok: false, error: "access_violation" });
});

test("TEST-MEM-40: a driver cannot carry an SHM transfer across return, even on exception", () => {
  const memory = mappedMemory(DEFAULT_SYSTEM_CONFIG);
  const space = new VmmioSpace(1, 1);
  const base = 0xe000_0000;
  const port = 0xf000_0000;
  const target = new Uint8Array(4);
  const deferred: (() => void)[] = [];
  let fail = false;
  assert.ok(space.registerPassthrough(port, {
    mode: "shared", bytes: target, rights: { read: false, write: true },
    ops: { ...bufferOps, bulk: {
      read: bufferOps.bulk!.read,
      write(ctx, off, copy, len) {
        const apply = () => copy(ctx.subarray(off, off + len));
        deferred.push(apply);
        if (fail) throw new Error("device failure");
        apply();
      },
    } },
  }).ok);
  memory.onMapPage = id => assert.equal(space.allocAndMapShm(id, memory), base);
  memory.onUnmapShared = id => space.unmapShared(id);
  const a = memory.allocateShared(4);
  assert.ok(a.ok);
  assert.ok(space.storeU32(base, 0x04030201, 1).ok);
  assert.ok(space.transferVdma(port, base, 4, 1).ok);
  assert.deepEqual([...target], [1, 2, 3, 4]);
  fail = true;
  assert.throws(() => space.transferVdma(port, base, 4, 1), /device failure/);
  assert.ok(memory.releaseShared(a.value).ok);
  assert.ok(memory.allocateShared(4).ok);
  assert.ok(space.storeU32(base, 0x55555555, 1).ok);
  assert.equal(deferred.length, 2);
  for (const apply of deferred) assert.throws(apply, /already completed/);
  assert.deepEqual([...target], [1, 2, 3, 4]);
});

test("TEST-MEM-40: a reentrant driver cannot finish a transfer on a replacement SHM grant", () => {
  for (const readDevice of [true, false]) {
    const memory = mappedMemory(DEFAULT_SYSTEM_CONFIG);
    const space = new VmmioSpace(1, 1);
    const base = 0xe000_0000;
    const port = 0xf000_0000;
    const device = new Uint8Array(4).fill(17);
    memory.onMapPage = id => assert.equal(space.allocAndMapShm(id, memory), base);
    memory.onUnmapShared = id => space.unmapShared(id);
    const block = memory.allocateShared(4);
    assert.ok(block.ok);
    const view = block.value;
    const replace = () => {
      assert.ok(memory.releaseShared(view).ok);
      assert.ok(memory.allocateShared(4).ok);
      assert.ok(space.storeU32(base, 42, 1).ok);
    };
    assert.ok(space.registerPassthrough(port, {
      mode: "shared", bytes: device, rights: { read: true, write: true },
      ops: { ...bufferOps, bulk: {
        read(ctx) { replace(); return ctx; },
        write(ctx, _offset, copy) { replace(); copy(ctx); },
      } },
    }).ok);
    const [dst, src] = readDevice ? [base, port] as const : [port, base] as const;
    assert.throws(() => space.transferVdma(dst, src, 4, 1), /SHM grant changed/);
    assert.deepEqual(space.loadU32(base, 1), { ok: true, value: 42 });
    assert.deepEqual([...device], [17, 17, 17, 17]);
  }
});

test("Bulk immediate isolation: only memory zero is accepted with a valid operand stack", () => {
  for (const [tag, indices] of [[10, [0, 0]], [10, [1, 0]], [10, [0, 1]], [11, [0]], [11, [1]]] as const) {
    const body = new CodeBuilder().i32Const(8).i32Const(0).i32Const(1).op(OP.PREFIX_FC).raw([tag, ...indices]);
    const bytes = emitWasmModule({
      types: [{ params: [], results: [] }], memory: { initialPages: 1 },
      functions: [{ typeIndex: 0, locals: [], body: body.bytes }],
    });
    const valid = indices.every(index => index === 0);
    const compile = () => new WebAssembly.Module(Uint8Array.from(bytes));
    if (valid) assert.doesNotThrow(compile);
    else assert.throws(compile, WebAssembly.CompileError);
    const arena = new BumpArena(65536);
    const before = arena.save();
    const result = loadWasmModule(bytes, arena, DEFAULT_SYSTEM_CONFIG);
    assert.equal(result.ok, valid);
    if (!result.ok) {
      assert.match(result.error.message, tag === 10 ? /memory\.copy/ : /memory\.fill/);
      assert.equal(arena.save(), before);
    }
  }
});

test("Passthrough displacement: cold and warm translations preserve scalar effects", () => {
  const addr = 0xf000_0000;
  const denied = { ok: false, error: "access_violation" };
  for (const warm of [false, true]) {
    for (const op of ["ram-read", "ram-write", "read", "write", "width", "alignment", "bulk-read", "bulk-write"]) {
      const mem = new VmmioSpace(1, 1, 6, 4);
      const backing = new Uint8Array(24).fill(0xa5);
      const bytes = backing.subarray(4, 20);
      const reg = !op.startsWith("ram");
      const calls: number[][] = [];
      const ops: MemoryOps = {
        ...(reg ? { fixedWidth: 4 } : bufferOps),
        read(ctx, off, width) {
          calls.push([off, width]);
          if (!reg) return bufferOps.read(ctx, off, width);
          const old = ctx[off]!;
          ctx[off] = 0;
          return old;
        },
        write(ctx, off, width, val) {
          calls.push([off, width, Number(val)]);
          if (!reg) return bufferOps.write(ctx, off, width, val);
          ctx[off] = ctx[off]! & ~Number(val);
        },
      };
      assert.ok(mem.registerPassthrough(addr, {
        mode: "shared", bytes, ops, rights: { read: true, write: true },
      }).ok);
      if (warm) assert.ok(mem.loadU32(addr, 1).ok);
      calls.length = 0;
      bytes[8] = op === "write" ? 7 : 5;
      const expected = backing.slice();
      const hits = mem.tlbHits, misses = mem.tlbMisses;
      const at = addr + 8;
      if (op === "ram-write" || op === "write") {
        const payload = reg ? 2 : 0x12345678;
        assert.ok(mem.storeU32(at, payload, 1).ok);
        if (reg) expected[12] = 5;
        else expected.set([0x78, 0x56, 0x34, 0x12], 12);
        assert.deepEqual(calls, [[8, 4, payload]]);
      } else if (op === "ram-read" || op === "read") {
        assert.deepEqual(mem.loadU32(at, 1), { ok: true, value: reg ? 5 : 0xa5a5a505 });
        if (reg) expected[12] = 0;
        assert.deepEqual(calls, [[8, 4]]);
      } else {
        if (op === "width") assert.deepEqual(mem.loadU8(at, 1), denied);
        else if (op === "alignment") assert.deepEqual(mem.storeU32(at + 1, 2, 1), denied);
        else if (op === "bulk-read") assert.deepEqual(mem.transferVdma(0, at, 4, 1), denied);
        else assert.deepEqual(mem.transferVdma(at, 0, 4, 1), denied);
        assert.deepEqual(mem.rawBytes().slice(0, 4), new Uint8Array(4));
        assert.deepEqual(calls, []);
      }
      assert.deepEqual(backing, expected);
      assert.deepEqual([mem.tlbMisses - misses, mem.tlbHits - hits], warm ? [0, 1] : [1, 0], op);
    }
  }
});
