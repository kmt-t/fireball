import assert from "node:assert/strict";
import test from "node:test";
import { BumpArena } from "../src/tier1_core/containers.ts";
import { encodeU32Leb128 } from "../src/tier2_runtime/wasm/leb128.ts";
import { getSection, loadWasmModule, lookupByFileOffset } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { encodeSection, encodeString } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

// Build section boundaries independently of the parser, including a nonzero view offset.
function indexedRom(size: number) {
  const payload = Array.from({ length: size }, (_, i) => (i * 19 + 37) & 255);
  const init = [OP.I32_CONST, 0, OP.END];
  const sections: [number, number[]][] = [
    [0, [...encodeString("x"), ...payload]], [1, [1, 0x60, 0, 0]],
    [2, [1, ...encodeString("m"), ...encodeString("f"), 0, 0]],
    [3, [1, 0]], [4, [1, 0x70, 0, 1]], [5, [1, 0, 1]],
    [6, [1, VALTYPE_I32, 0, ...init]], [7, [1, ...encodeString("run"), 0, 1]],
    [8, [1]], [9, [1, 0, ...init, 1, 1]], [12, [1]],
    [10, [1, 2, 0, OP.END]], [11, [1, 0, ...init, ...encodeU32Leb128(size), ...payload]],
  ];
  const binary = [0, 97, 115, 109, 1, 0, 0, 0];
  const spans = sections.map(([id, contents]) => {
    const headerStart = binary.length;
    binary.push(...encodeSection(id, contents));
    return { id, headerStart, start: binary.length - contents.length, end: binary.length };
  });
  const bytes = new Uint8Array(binary.length + 23).subarray(17, 17 + binary.length);
  bytes.set(binary);
  return { bytes, spans };
}

function retainedViews(root: object) {
  const seen = new Set<object>();
  const views: string[] = [];
  function visit(node: unknown, path: string) {
    if (!node || typeof node !== "object") return;
    if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      views.push(path);
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    for (const [key, value] of Object.entries(node)) visit(value, path + "." + key);
  }
  visit(root, "mod");
  return views.sort();
}

test("ROM indexing: all section spans share the input and payload growth adds no storage", t => {
  const sizes = [32, 16384];
  const footprints = sizes.map(size => {
    const { bytes, spans } = indexedRom(size);
    assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(bytes)));
    const arena = new BumpArena(4096);
    const original = bytes.slice();
    const alloc = t.mock.method(arena, "alloc");
    const byteArrays = t.mock.method(globalThis, "Uint8Array");
    const buffers = t.mock.method(globalThis, "ArrayBuffer");
    const slice = t.mock.method(Uint8Array.prototype, "slice");
    const copy = t.mock.method(Uint8Array.prototype, "set");
    const bufferSlice = t.mock.method(ArrayBuffer.prototype, "slice");
    const from = t.mock.method(Uint8Array, "from");
    const loaded = loadWasmModule(bytes, arena);
    assert.ok(loaded.ok);
    const mod = loaded.value;
    assert.equal(mod.bytes, bytes);
    for (const { id, headerStart, start, end } of spans) {
      const view = getSection(mod, id);
      assert.ok(view);
      assert.equal(view.buffer, bytes.buffer);
      assert.equal(view.byteOffset, bytes.byteOffset + start);
      assert.equal(view.length, end - start);
      assert.deepEqual(lookupByFileOffset(mod, headerStart),
        { kind: "SECTION", index: id, startOffset: headerStart, endOffset: end });
      const key = id === 9 ? "element" : id === 10 ? "code" : id === 11 ? "data" : null;
      if (key) {
        assert.equal(mod[`${key}SectionOffset`], start);
        assert.equal(mod[`${key}SectionSize`], end - start);
      }
    }
    t.mock.restoreAll();
    assert.deepEqual(bytes, original);
    assert.equal(from.mock.callCount(), 0);
    assert.deepEqual(retainedViews(mod), ["mod.bytes", "mod.functions.0.annotationPool", "mod.functions.0.localOffsets", "mod.functions.0.rpnStats.specCounts"]);
    assert.equal(slice.mock.callCount(), 0);
    assert.equal(bufferSlice.mock.callCount(), 0);
    assert.equal(copy.mock.callCount(), 0);
    // One barrier per raw operation plus its end, then the empty annotation stream.
    assert.deepEqual(byteArrays.mock.calls.map(c => c.arguments), [[2], [[]]]);
    assert.equal(buffers.mock.callCount(), 0);
    // The 13 section headers, one function, one global and one data segment
    // require 16 reverse-index entries. No section payload is charged here.
    assert.equal(mod.entities.length, 16);
    assert.equal(alloc.mock.calls.filter(c => c.arguments[0] === 16 * 12).length, 1);
    assert.ok(arena.used < 4096);
    return { used: arena.used, requests: alloc.mock.calls.map(c => c.arguments) };
  });
  assert.deepEqual(footprints[1], footprints[0]);
});
