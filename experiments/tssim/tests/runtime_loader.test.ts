import assert from "node:assert/strict";
import test from "node:test";
import { BLOCK_INDEX_NONE, JIT_REF_UNOBSERVED } from "../src/tier2_runtime/plugin.ts";
import { createSystem } from "../src/composition/create_system.ts";
import { BumpArena } from "../src/tier1_core/containers.ts";
import type { ImportedModuleFunc } from "../src/tier2_runtime/execution_context.ts";
import { blockEndPc } from "../src/tier2_runtime/wasm/annotation_codec.ts";
import { ByteCursor, encodeU32Leb128, WasmDecodeError } from "../src/tier2_runtime/wasm/leb128.ts";
import {
  decodeRomName, findExport, findExportedFunc, findImport, getFunction, getFuncType, getGlobal, getSection,
  loadWasmModule, lookupByFileOffset, type ParseEvent,
} from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule, encodeSection, encodeString } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

const header = "0061736d01000000";
const signature = { params: [], results: [VALTYPE_I32] } as const;
const constant = (exportName: string, value: number) =>
  ({ typeIndex: 0, locals: [], exportName, body: new CodeBuilder().i32Const(value).bytes });

test("TEST-LOAD-65: bound parameters and declared locals before packing either annotation format", () => {
  const emit = (args: number, locals = 0) => emitWasmModule({
    types: [{ params: Array(args).fill(VALTYPE_I64), results: [] }],
    functions: [{ typeIndex: 0, locals: Array(locals).fill(VALTYPE_I64),
      body: locals ? [...new CodeBuilder().localGet(args + locals - 1).bytes, OP.DROP] : [] }],
  });
  assert.ok(loadWasmModule(emit(64)).ok);
  const excess = loadWasmModule(emit(65));
  assert.ok(!excess.ok);
  assert.match(excess.error.message, /FB_CONF_MAX_FUNCTION_ARGUMENTS/);
  assert.ok(loadWasmModule(emit(65), undefined, { maxFunctionArguments: 65 }).ok);
  assert.ok(!loadWasmModule(emit(1), undefined, { maxFunctionArguments: 0 }).ok);
  const boundary = emit(64, 960);
  for (const enableRpn of [false, true]) {
    const limits = { maxLocals: 960, maxFunctionArguments: 64, enableRpn };
    for (const op of [OP.LOCAL_GET, OP.LOCAL_SET, OP.LOCAL_TEE]) {
      const body = op === OP.LOCAL_GET ? [op, 1] : [OP.I32_CONST, 0, op, 1];
      if (op !== OP.LOCAL_SET) body.push(OP.DROP);
      const bad = emitWasmModule({ types: [{ params: [VALTYPE_I32], results: [] }],
        functions: [{ typeIndex: 0, locals: [], body }] });
      const rejected = loadWasmModule(bad, undefined, limits);
      assert.ok(!rejected.ok);
      assert.match(rejected.error.message, /Local index out of range/);
    }
    const loaded = loadWasmModule(boundary, undefined, limits);
    assert.ok(loaded.ok);
    const fn = loaded.value.functions[0]!;
    assert.equal(fn.localSlotCount, 2048);
    assert.equal(fn.localOffsets[1023], 2046);
    if (!enableRpn) assert.deepEqual([...fn.annotationPool.slice(0, 2)], [0xdf, 0xfe]);
    assert.ok(!loadWasmModule(boundary, undefined, { ...limits, maxLocals: 959 }).ok);
    const extended = loadWasmModule(emit(64, 8128), undefined, { ...limits, maxLocals: 8128 });
    assert.ok(extended.ok);
    const last = extended.value.functions[0]!;
    assert.equal(last.localSlotCount, 16384);
    assert.equal(last.localOffsets[8191], 16382);
    if (!enableRpn) assert.deepEqual([...last.annotationPool.slice(0, 3)], [0xd8, 0xfe, 0x3f]);
    assert.ok(!loadWasmModule(emit(0), undefined, { ...limits, maxLocals: 8129 }).ok);
  }
});

test("TEST-LOAD-64: fetch relies on the final function end and fixed memory instruction widths", () => {
  const emit = (body: number[]) => emitWasmModule({
    types: [{ params: [], results: [] }], memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], body }],
  });
  const trailing = emit([OP.END]);
  trailing[trailing.length - 1] = OP.NOP; // balanced frames, but the function has already ended
  const missing = emit([]);
  missing[missing.length - 1] = OP.NOP;
  const invalid = [trailing, missing];
  for (const op of [OP.MEMORY_SIZE, OP.MEMORY_GROW]) {
    const args = op === OP.MEMORY_GROW ? [OP.I32_CONST, 0] : [];
    assert.ok(loadWasmModule(emit([...args, op, 0, OP.DROP])).ok);
    for (const immediate of [[1], [0x80, 0]]) invalid.push(emit([...args, op, ...immediate, OP.DROP]));
  }
  for (const wasm of invalid) {
    const loaded = loadWasmModule(wasm);
    assert.ok(!loaded.ok);
    assert.equal(loaded.error.code, "invalid_wasm_binary");
  }
});

test("TEST-LOAD-01..07/52/53: malformed input restores a nonempty arena before reuse", () => {
  const arena = new BumpArena(2048);
  const first = loadWasmModule(Buffer.from(header, "hex"), arena);
  assert.ok(first.ok);
  const used = arena.used;
  const prefix = arena.bytes.slice(0, used);
  const cases = [
    ["7f454c4601000000", /magic/],
    ["0061736d02000000", /version/],
    [header + "0102ff", /overflows/],
    [header + "030100010100", /order/],
    [header + "010100010100", /duplicated/],
    [header + "01040160000003020101", /function type/],
    [header + "0503010002", /initial pages/],
    [header + "000102010100", /bounds/],
    [header + "000201ff", /UTF-8/],
    [header + "0105ffffffff0f", /Vector count/],
    [header + "010180", /EOF/],
  ] as const;
  for (const [hex, reason] of cases) {
    const result = loadWasmModule(Buffer.from(hex, "hex"), arena, { maxLinearMemoryPages: 1 });
    assert.ok(!result.ok, hex);
    assert.equal(result.error.code, "invalid_wasm_binary");
    assert.match(result.error.message, reason);
    assert.equal(arena.used, used);
    assert.deepEqual(arena.bytes.subarray(0, used), prefix);
  }
  const next = loadWasmModule(Buffer.from(header + "0001000101000001000503010001", "hex"), arena, { maxLinearMemoryPages: 1 });
  assert.ok(next.ok);
  assert.equal(next.value.arenaLayout?.headerOffset, Math.ceil(used / 8) * 8);
});

test("TEST-LOAD-60: a parser callback assertion restores the cursor and escapes unchanged", () => {
  const arena = new BumpArena(1024);
  arena.alloc(7);
  const failure = new assert.AssertionError({ message: "internal contract" });
  assert.throws(() => loadWasmModule(Buffer.from(header + "010100", "hex"), arena, {
    onParseEvent() { assert.ok(arena.used > 7); throw failure; },
  }), e => e === failure);
  assert.equal(arena.used, 7);
});

test("TEST-LOAD-32/53: LEB128 stops at the width limit or the section boundary", () => {
  for (const [read, width] of [["readU32", 5], ["readI64", 10]] as const) {
    const bytes = new Uint8Array(width + 1).fill(0x80);
    bytes[width] = 0;
    const tooLong = new ByteCursor(bytes);
    assert.throws(() => tooLong[read](), WasmDecodeError);
    assert.equal(tooLong.offset, width);
    bytes[width - 1] = 0;
    const short = new ByteCursor(bytes, 0, width - 1);
    assert.throws(() => short[read](), WasmDecodeError);
    assert.equal(short.offset, width - 1);
    assert.equal(new ByteCursor(bytes)[read](), width === 5 ? 0 : 0n);
  }
});

test("TEST-LOAD-40..44: ROM spans, imported indices and file order", () => {
  // Import a function and a global before the definitions. The i32.const
  // immediate is itself 0x0b, so scanning to the first END byte is incorrect.
  const types = "0105016000017f";
  const imports = "020e02016d01660000016d0167037f00";
  const beforeGlobal = header + types + imports + "0302010005030100010606017f01";
  const beforeBody = beforeGlobal + "410b0b0a060104";
  const beforeData = beforeBody + "00410c0b0b4601";
  const bytes = Buffer.from(beforeData + "0041000b40" + "ab".repeat(64), "hex");
  const events: ParseEvent[] = [];
  const loaded = loadWasmModule(bytes, new BumpArena(4096), {
    importedGlobals: [{ module: "m", name: "g", valType: VALTYPE_I32, value: 7 }],
    onParseEvent: e => events.push(e),
  });
  assert.ok(loaded.ok);
  const mod = loaded.value;
  const at = (pos: number) => lookupByFileOffset(mod, pos);
  assert.equal(mod.bytes, bytes);
  assert.deepEqual(mod.entities, events);
  assert.ok(mod.entities.every((e, i) => i === 0 || mod.entities[i - 1]!.startOffset < e.startOffset));
  assert.equal(events.length, 10);
  assert.deepEqual(at(8), { kind: "SECTION", index: 1, startOffset: 8, endOffset: 15 });
  const spans = [
    { kind: "GLOBAL", index: 1, startOffset: beforeGlobal.length / 2, endOffset: beforeGlobal.length / 2 + 3 },
    { kind: "FUNCTION", index: 1, startOffset: beforeBody.length / 2, endOffset: beforeBody.length / 2 + 4 },
    { kind: "DATA", index: 0, startOffset: beforeData.length / 2, endOffset: bytes.length },
  ];
  assert.deepEqual(events.filter(e => e.kind !== "SECTION"), spans);
  for (const span of spans) {
    for (let pos = span.startOffset; pos < span.endOffset; pos++) assert.deepEqual(at(pos), span);
    assert.notEqual(at(span.endOffset)?.kind, span.kind);
  }
  assert.equal(getGlobal(mod, 0)?.initValue, 7);
  assert.deepEqual(getGlobal(mod, 1), { valType: VALTYPE_I32, mutable: true, initValue: 11 });
  assert.equal(getFunction(mod, 0), null);
  assert.equal(getFunction(mod, 1)?.typeIndex, 0);
  assert.deepEqual(getFuncType(mod, 1), signature);
  assert.equal(getSection(mod, 10)?.buffer, bytes.buffer);
  assert.equal(Buffer.from(getSection(mod, 10)!).toString("hex"), "010400410c0b");
  for (const invalid of [-1, 0, 7, 8.5, NaN, Infinity, bytes.length, 0xffff_ffff, 2 ** 32 + 8, 8 - 2 ** 32]) {
    assert.equal(at(invalid), null);
  }
});

test("TEST-LOAD-41: a gap after an initializer does not fall back to the enclosing section", () => {
  const bytes = Buffer.from(header + "060b027f0041010b7f0041020b", "hex");
  const loaded = loadWasmModule(bytes);
  assert.ok(loaded.ok);
  for (const pos of [0, 7, 8, 12, 13, 15, 16, 17, 18, 20, 21]) {
    const expected: ParseEvent | undefined = loaded.value.entities.findLast(e => e.startOffset <= pos);
    assert.equal(lookupByFileOffset(loaded.value, pos), expected && pos < expected.endOffset ? expected : null);
  }
  assert.equal(lookupByFileOffset(loaded.value, 16), null);
});

test("TEST-LOAD-12: permuting export declarations preserves function identities", () => {
  const names = ["zeta", "alpha", "beta"];
  // Two names alias function 0. Only the export order changes between images.
  const entries = names.map((name, i) => [...encodeString(name), 0, i % 2]);
  for (const order of [[0, 1, 2], [1, 2, 0], [2, 1, 0]]) {
    const bytes = Uint8Array.from([
      ...Buffer.from(header + "0105016000017f0303020000", "hex"),
      ...encodeSection(7, [3, ...order.flatMap(i => entries[i]!)]),
      ...Buffer.from("0a0b02040041010b040041020b", "hex"),
    ]);
    const result = loadWasmModule(bytes);
    assert.ok(result.ok);
    const mod = result.value;
    assert.deepEqual(names.map(name => findExportedFunc(mod, name)), [0, 1, 0]);
  }
});

test("TEST-LOAD-11/13/31/46/47/54: exports use byte length then unsigned ROM bytes", () => {
  const [a, b] = ["ufbwjn", "rsksbm"];
  const names = [a, b, "α", "z", "aa", "a", "a\0", "é", "e\u0301", ...Array.from({ length: 65 }, (_, i) => "func" + i)];
  const bytes = emitWasmModule({ types: [signature], functions: names.map(constant) });
  const loaded = loadWasmModule(bytes, new BumpArena(16384));
  assert.ok(loaded.ok);
  const mod = loaded.value;
  assert.equal(mod.exports.length, names.length);
  const sorted = [...names].sort((a, b) => Buffer.byteLength(a) - Buffer.byteLength(b) ||
    Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const [i, name] of sorted.entries()) {
    const entry = mod.exports[i]!;
    assert.equal("name" in entry, false);
    assert.equal(decodeRomName(mod, entry.nameOffset, entry.nameLength), name);
    assert.equal(findExportedFunc(mod, name), names.indexOf(name));
    assert.equal(findExport(mod, name, "memory"), null);
  }
  for (const missing of ["", "other", "func"]) assert.equal(findExportedFunc(mod, missing), null);
  const single = loadWasmModule(emitWasmModule({ types: [signature], functions: [constant(a, 1)] }));
  assert.ok(single.ok);
  assert.equal(findExportedFunc(single.value, b), null);
});

test("TEST-LOAD-46: duplicate export names fail before publication and restore the arena", () => {
  const bytes = emitWasmModule({ types: [signature], functions: [constant("x", 1), constant("y", 2), constant("x", 3)] });
  assert.throws(() => new WebAssembly.Module(bytes), WebAssembly.CompileError);
  const arena = new BumpArena(4096);
  arena.alloc(8, 8);
  assert.equal(loadWasmModule(bytes, arena).ok, false);
  assert.equal(arena.used, 8);
});

test("TEST-LOAD-45: matching an import requires both ROM spans, even with identical joined names", () => {
  const port = (module: string, name: string) => ({ module, name, kind: "func" as const, typeIndex: 0 });
  const imports = [port("a::b", "c"), port("a", "b::c"), ...Array.from({ length: 128 }, (_, i) => port("lib", "f" + i))];
  const loaded = loadWasmModule(emitWasmModule({ types: [signature], imports, functions: [] }));
  assert.ok(loaded.ok);
  const mod = loaded.value;
  for (const [i, imp] of imports.entries()) {
    assert.equal(findImport(mod, imp.module, imp.name), mod.imports[i]);
  }
  assert.equal(findImport(mod, "lib", "f128"), null);
  const single = loadWasmModule(emitWasmModule({ types: [signature], imports: imports.slice(0, 1), functions: [] }));
  assert.ok(single.ok);
  assert.equal(findImport(single.value, "a", "b::c"), null);
  const repeated = loadWasmModule(emitWasmModule({ types: [signature], imports: [imports[0]!, imports[0]!], functions: [] }));
  assert.ok(repeated.ok);
  assert.equal(findImport(repeated.value, "a::b", "c"), repeated.value.imports[0]);
});

test("TEST-CFG-11 / TEST-LOAD-20..24: preflight cannot freeze a previous provider", () => {
  const sys = createSystem({ config: { maxModules: 4 } });
  const { vsoc } = sys;
  const a = "ufbwjn", b = "rsksbm";
  const lib = (names: string[], base: number) => emitWasmModule({
    types: [signature], functions: names.map((name, i) => constant(name, base + i)),
  });
  const ports = [a, b].map(name => ({ module: "lib", name, kind: "func" as const, typeIndex: 0 }));
  const app = emitWasmModule({
    types: [signature], imports: ports,
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).call(1).op(OP.I32_SUB).bytes }],
  });
  const prepared = loadWasmModule(app);
  assert.ok(prepared.ok);
  const preflight = () => vsoc.resolveImports(prepared.value);
  assert.equal(preflight().ok, false);
  assert.equal(vsoc.registeredModuleCount, 0);
  assert.equal(vsoc.load(app, 1, { moduleName: "app" }).ok, false);

  const provider = { moduleName: "lib" };
  const first = vsoc.load(lib([a, b], 1), 1, provider);
  assert.ok(first.ok);
  assert.ok(preflight().ok);
  assert.equal(vsoc.registeredModuleCount, 1);
  assert.equal(vsoc.findRegisteredModule("app"), null);
  assert.equal(vsoc.currentExecContext!.mod, first.value);

  // A successful first binding must not leak when the second name is absent.
  const partial = vsoc.load(lib([a], 10), 1, provider);
  assert.ok(partial.ok);
  const bindings = new Array<ImportedModuleFunc | undefined>(2).fill(undefined);
  assert.equal(vsoc.resolveImports(prepared.value, undefined, bindings).ok, false);
  assert.deepEqual(bindings, [undefined, undefined]);
  const missing = vsoc.load(app, 1, { moduleName: "app" });
  assert.ok(!missing.ok && missing.error.message.includes("lib." + b));
  assert.equal(vsoc.registeredModuleCount, 2);
  assert.equal(vsoc.findRegisteredModule("app"), null);
  assert.deepEqual(vsoc.callExport(a), { kind: "returned", values: [10] });

  const current = vsoc.load(lib([b, a], 20), 1, provider);
  assert.ok(current.ok);
  assert.ok(preflight().ok);
  const linked = vsoc.load(app, 1, { moduleName: "app" });
  assert.ok(linked.ok);
  assert.equal(linked.value.moduleId, 3);
  assert.equal(vsoc.currentExecContext!.importedFuncs[0]?.mod, current.value);
  assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [1] });
  const full = vsoc.load(lib([a, b], 30), 1, provider);
  assert.ok(!full.ok && /module limit/.test(full.error.message));
  assert.equal(vsoc.findRegisteredModule("lib"), current.value);
  assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [1] });
  sys.destroy();
});

test("TEST-CFG-11 / TEST-LOAD-14/23: preflight and publication reject mismatched function types", () => {
  const sys = createSystem();
  const { vsoc } = sys;
  const sig = { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] } as const;
  const provider = emitWasmModule({
    types: [sig],
    functions: [{ typeIndex: 0, exportName: "add", locals: [],
      body: new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).bytes }],
  });
  const first = vsoc.load(provider, 1, { moduleName: "math" });
  assert.ok(first.ok);
  const mod = first.value;
  const fn = getFunction(mod, 0)!;
  assert.deepEqual(getFuncType(mod, 0), sig);
  const code = getSection(mod, 10)!;
  assert.deepEqual([...code.subarray(fn.startPc, fn.endPc)], [0x20, 0, 0x20, 1, 0x6a, 0x0b]);
  for (const want of [
    { ...sig, params: [VALTYPE_I64, VALTYPE_I32] },
    { ...sig, params: [VALTYPE_I32] },
    { ...sig, results: [VALTYPE_I64] },
    { ...sig, results: [] },
  ] as const) {
    const bytes = emitWasmModule({ types: [want], functions: [],
      imports: [{ module: "math", name: "add", kind: "func", typeIndex: 0 }] });
    const candidate = loadWasmModule(bytes);
    assert.ok(candidate.ok);
    const plan = vsoc.resolveImports(candidate.value);
    assert.ok(!plan.ok && /signature mismatch/.test(plan.error));
    const rejected = vsoc.load(bytes, 1, { moduleName: "app" });
    assert.ok(!rejected.ok && /signature mismatch/.test(rejected.error.message));
    assert.equal(vsoc.registeredModuleCount, 1);
    assert.equal(vsoc.findRegisteredModule("app"), null);
    assert.deepEqual(vsoc.callExport("add", [3, 5]), { kind: "returned", values: [8] });
  }
  sys.destroy();
});

test("TEST-LOAD-30: rejected function counts consume no registration slot", () => {
  const sys = createSystem({ config: { maxFunctions: 1 } });
  const { vsoc } = sys;
  const types = [signature];
  const provider = vsoc.load(emitWasmModule({ types, functions: [constant("f", 4)] }), 1, { moduleName: "B" });
  assert.ok(provider.ok);
  assert.equal(provider.value.moduleId, 0);
  const imp = { module: "B", name: "f", kind: "func", typeIndex: 0 } as const;
  for (const bytes of [
    emitWasmModule({ types, imports: [imp, imp], functions: [] }),
    emitWasmModule({ types, imports: [imp], functions: [constant("g", 1)] }),
  ]) {
    const failed = vsoc.load(bytes);
    assert.ok(!failed.ok && /FB_CONF_MAX_FUNCTIONS/.test(failed.error.message));
    assert.equal(vsoc.registeredModuleCount, 1);
    assert.deepEqual(vsoc.callExport("f"), { kind: "returned", values: [4] });
  }
  const exact = vsoc.load(emitWasmModule({ types, imports: [imp], functions: [] }));
  assert.ok(exact.ok);
  assert.equal(exact.value.moduleId, 1);
  sys.destroy();
});

test("TEST-LOAD-66: drop and select require concrete operands only on reachable paths", () => {
  const emit = (body: number[]) => emitWasmModule({
    types: [{ params: [], results: [] }], functions: [{ typeIndex: 0, locals: [], body }],
  });
  const i = [OP.I32_CONST, 0], wide = [OP.I64_CONST, 0];
  for (const enableRpn of [false, true]) {
    for (const body of [
      [OP.DROP], [...i, OP.BLOCK, 0x40, OP.DROP, OP.END], [...i, ...i, OP.SELECT],
      [...i, ...wide, ...i, OP.SELECT], [...i, ...i, ...wide, OP.SELECT],
    ]) {
      const rejected = loadWasmModule(emit(body), undefined, { enableRpn });
      assert.ok(!rejected.ok);
      assert.match(rejected.error.message, /Missing drop\/select operand|Invalid select operand widths/);
    }
    const dead = emit([OP.UNREACHABLE, OP.SELECT, OP.DROP]);
    assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(dead)));
    assert.ok(loadWasmModule(dead, undefined, { enableRpn }).ok);
  }
});

test("TEST-LOAD-67: count imports and definitions before reserving metadata", () => {
  const bytes = Buffer.from(header + "020801016d0167037f000606017f0141000b", "hex");
  const importedGlobals = [{ module: "m", name: "g", valType: VALTYPE_I32, value: 7 }] as const;
  for (const size of [8, 4096]) {
    const arena = new BumpArena(size);
    const rejected = loadWasmModule(bytes, arena, { maxGlobals: 1, importedGlobals });
    assert.ok(!rejected.ok);
    assert.match(rejected.error.message, /Global count 2 exceeds FB_CONF_MAX_GLOBALS/);
    assert.equal(arena.used, 0);
  }
  const exact = loadWasmModule(bytes, new BumpArena(4096), { maxGlobals: 2, importedGlobals });
  assert.ok(exact.ok);
  assert.deepEqual(exact.value.globals.map(g => g.mutable), [false, true]);
  for (const maxGlobals of [-1, 0.5, 65536]) {
    assert.ok(!loadWasmModule(Buffer.from(header, "hex"), undefined, { maxGlobals }).ok);
  }
  assert.ok(loadWasmModule(Buffer.from(header, "hex"), undefined, { maxGlobals: 0 }).ok);
});

test("TEST-LOAD-67: resolve global access before narrowing, even in dead code", () => {
  const emit = (body: CodeBuilder, mutable = true) => emitWasmModule({
    types: [{ params: [], results: [] }],
    globals: [{ valType: VALTYPE_I64, mutable, initValue: 0n }],
    functions: [{ typeIndex: 0, locals: [], body: body.bytes }],
  });
  const invalid = [
    emit(new CodeBuilder().globalGet(65536).op(OP.DROP)),
    emit(new CodeBuilder().i64Const(1n).globalSet(65536)),
    emit(new CodeBuilder().op(OP.UNREACHABLE).globalGet(1)),
    emit(new CodeBuilder().op(OP.UNREACHABLE).globalSet(0), false),
    emit(new CodeBuilder().i64Const(1n).globalSet(0), false),
    emit(new CodeBuilder().globalSet(0)),
    emit(new CodeBuilder().i32Const(1).globalSet(0)),
    emit(new CodeBuilder().i64Const(1n).block().globalSet(0).end()),
  ];
  for (const enableRpn of [false, true]) {
    for (const bytes of invalid) {
      const arena = new BumpArena(4096);
      const result = loadWasmModule(bytes, arena, { enableRpn });
      assert.ok(!result.ok);
      assert.match(result.error.message, /Global index|immutable global|global.set operand/);
      assert.equal(arena.used, 0);
    }
    const dead = emit(new CodeBuilder().op(OP.UNREACHABLE).globalSet(0));
    assert.ok(loadWasmModule(dead, undefined, { enableRpn }).ok);
  }
});

test("TEST-LOAD-70: type count must fit the header and configured limit before arena allocation", () => {
  const bytes = emitWasmModule({ types: Array(257).fill(signature), functions: [] });
  for (const maxTypes of [0, 1.5, 256, 65536]) {
    const arena = new BumpArena(8);
    const result = loadWasmModule(bytes, arena, { maxTypes });
    assert.ok(!result.ok);
    assert.match(result.error.message, maxTypes === 256 ? /Type count 257 exceeds FB_CONF_MAX_TYPES/ : /Invalid FB_CONF_MAX_TYPES/);
    assert.equal(arena.used, 0);
  }
  assert.ok(loadWasmModule(bytes, undefined, { maxTypes: 257 }).ok);
  // A complete vector of empty function types, one beyond the header capacity.
  const count = 65536;
  const size = count * 3 + encodeU32Leb128(count).length;
  const excess = Buffer.concat([Buffer.from(header, "hex"),
    Buffer.from([1, ...encodeU32Leb128(size), ...encodeU32Leb128(count)]),
    Buffer.alloc(count * 3, Buffer.from([0x60, 0, 0]))]);
  const arena = new BumpArena(8);
  const rejected = loadWasmModule(excess, arena);
  assert.ok(!rejected.ok);
  assert.match(rejected.error.message, /Type count 65536 exceeds FB_CONF_MAX_TYPES/);
  assert.equal(arena.used, 0);
});

test("TEST-LOAD-71: physical block bounds are independent of logical successors and JIT metadata", () => {
  const body = new CodeBuilder().i32Const(1).if_(VALTYPE_I32).i32Const(42).else_().i32Const(17).end();
  const wasm = emitWasmModule({ types: [signature], functions: [
    { typeIndex: 0, locals: [], body: body.bytes },
    { typeIndex: 0, locals: [VALTYPE_I32], body: new CodeBuilder().i32Const(3).bytes },
  ] });
  for (const enableRpn of [false, true]) {
    for (const jitUnobserved of [undefined, 0]) {
      const options = { enableRpn, jitUnobserved };
      const loaded = loadWasmModule(wasm, new BumpArena(4096), options);
      assert.ok(loaded.ok && loaded.value.arenaLayout);
      const { blocks, functions, arenaLayout: layout } = loaded.value;
      const end = functions[0]!.endPc;
      assert.equal(blocks[1]!.nextBlockIndex, 3);
      assert.equal(blockEndPc(blocks, 1, end), blocks[2]!.headPc);
      const second = functions[1]!.entryBlockIndex;
      assert.ok(end < blocks[second]!.headPc);
      assert.equal(blockEndPc(blocks, second - 1, end), end);
      assert.equal(blockEndPc(blocks, second, functions[1]!.endPc), functions[1]!.endPc);
      assert.equal((layout.jitBlocksOffset ?? layout.annotationsOffset) - layout.blocksOffset, 12 * blocks.length);
      assert.equal(layout.loopExitsOffset, null);
      if (jitUnobserved === undefined) {
        assert.equal(layout.jitBlocksOffset, null);
        for (const block of blocks) assert.deepEqual(Object.keys(block).sort(),
          ["entryRel", "entryStackWords", "headPc", "nextBlockIndex"]);
      } else {
        assert.ok(layout.jitBlocksOffset !== null);
        assert.equal(layout.annotationsOffset - layout.jitBlocksOffset, 4 * blocks.length);
      }
      assert.ok(loadWasmModule(wasm, new BumpArena(layout.totalBytes), options).ok);
      const short = new BumpArena(layout.totalBytes - 1);
      assert.equal(loadWasmModule(wasm, short, options).ok, false);
      assert.equal(short.used, 0);
    }
  }
});

test("TEST-LOAD-72: loop exits follow matching END order across nested loops and functions", () => {
  const first = new CodeBuilder().loop().loop().end().end().i32Const(42);
  const second = new CodeBuilder().i32Const(1).i32Const(2).op(OP.I32_ADD).loop().end();
  const wasm = emitWasmModule({ types: [signature], functions: [first, second].map(b =>
    ({ typeIndex: 0, locals: [], body: b.bytes })) });
  for (const enableRpn of [false, true]) {
    const plain = loadWasmModule(wasm, new BumpArena(4096), { enableRpn });
    assert.ok(plain.ok && plain.value.arenaLayout);
    assert.equal(plain.value.loopExits.length, 0);
    assert.equal(plain.value.arenaLayout.loopExitsOffset, null);
    const opts = { enableRpn, jitUnobserved: JIT_REF_UNOBSERVED };
    const result = loadWasmModule(wasm, new BumpArena(4096), opts);
    assert.ok(result.ok && result.value.arenaLayout);
    const { blocks, loopExits, functions, arenaLayout: layout } = result.value;
    assert.deepEqual(blocks.map(b => b.jit!.loopIndex), [1, 0, BLOCK_INDEX_NONE, 2]);
    assert.deepEqual(loopExits.map(e => e.loopEndPc),
      [functions[0]!.startPc + 4, functions[0]!.startPc + 5, functions[1]!.endPc - 2]);
    assert.deepEqual(loopExits.map(e => e.loopExitBlockIndex), [1, 1, 3]);
    assert.equal(loopExits[2]!.loopExitRel, functions[1]!.annotationPool.length);
    assert.ok(layout.loopExitsOffset !== null);
    assert.equal(layout.loopExitsOffset - layout.blocksOffset, 16 * blocks.length);
    assert.equal(layout.annotationsOffset - layout.loopExitsOffset, 12 * 3);
    assert.equal(layout.totalBytes - plain.value.arenaLayout.totalBytes, 4 * blocks.length + 12 * 3);
    assert.ok(loadWasmModule(wasm, new BumpArena(layout.totalBytes), opts).ok);
    const short = new BumpArena(layout.totalBytes - 1);
    assert.equal(loadWasmModule(wasm, short, opts).ok, false);
    assert.equal(short.used, 0);
  }
});

test("TEST-JITC-20: Loader enforces nesting before JIT publication", () => {
  for (const depth of [32, 33]) {
    const body = new CodeBuilder();
    for (let i = 0; i < depth; i++) body.block();
    for (let i = 0; i < depth; i++) body.end();
    const wasm = emitWasmModule({ types: [signature], functions: [
      { typeIndex: 0, locals: [], body: body.i32Const(42).bytes },
    ] });
    for (const jitUnobserved of [undefined, JIT_REF_UNOBSERVED]) {
      const loaded = loadWasmModule(wasm, undefined, { maxNestingDepth: 32, jitUnobserved });
      assert.equal(loaded.ok, depth === 32);
      if (!loaded.ok) assert.match(loaded.error.message, /FB_CONF_MAX_NESTING_DEPTH/);
    }
  }
});

test("TEST-LOAD-73: sparse sections charge only the header and two entity records", () => {
  const bytes = new Uint8Array(12291);
  bytes.set(Buffer.from(header, "hex"));
  bytes.set([0, ...encodeU32Leb128(12288 - 11), 0], 8);
  bytes.set([0, 1, 0], 12288);
  assert.doesNotThrow(() => new WebAssembly.Module(bytes));
  const capacity = 64 + 2 * 12;
  const arena = new BumpArena(capacity);
  const loaded = loadWasmModule(bytes, arena);
  assert.ok(loaded.ok);
  assert.equal(arena.used, capacity);
  for (let pos = 0; pos <= bytes.length; pos++) {
    const expected = pos < 8 || pos === bytes.length ? undefined : pos < 12288 ? 8 : 12288;
    assert.equal(lookupByFileOffset(loaded.value, pos)?.startOffset, expected);
  }
  const short = new BumpArena(8 + capacity - 1);
  short.alloc(8, 8);
  assert.equal(loadWasmModule(bytes, short).ok, false);
  assert.equal(short.used, 8);
});

test("TEST-LOAD-73: empty tables and an empty export name need no auxiliary index", () => {
  const empty = loadWasmModule(Buffer.from(header, "hex"), new BumpArena(64));
  assert.ok(empty.ok);
  assert.equal(lookupByFileOffset(empty.value, 8), null);
  assert.equal(findImport(empty.value, "", ""), null);
  assert.equal(findExportedFunc(empty.value, ""), null);
  const bytes = Buffer.from(header + "0105016000017f030201000704010000000a0601040041010b", "hex");
  const loaded = loadWasmModule(bytes, new BumpArena(1024));
  assert.ok(loaded.ok);
  assert.equal(findExportedFunc(loaded.value, ""), 0);
  assert.equal(findExportedFunc(loaded.value, "z"), null);
  const layout = loaded.value.arenaLayout!;
  assert.equal(layout.totalBytes, layout.annotationsOffset + loaded.value.functions[0]!.annotationPool.length);
});
