import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_F32, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("WasmInterpreter executes 0xFC saturating trunc, memory.copy, and memory.fill accurately", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_F32], results: [VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
    ],
    memory: { initialPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "sat",
        body: new CodeBuilder().localGet(0).truncSatF32S().bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "bulk",
        body: new CodeBuilder()
          .i32Const(0)
          .i32Const(0x41)
          .i32Const(4)
          .memoryFill()
          .i32Const(2)
          .i32Const(0)
          .i32Const(4)
          .memoryCopy()
          .i32Const(5)
          .op(OP.I32_LOAD8_U)
          .raw([0x00, 0x00])
          .bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(mod).ok);
  assert.deepEqual(sys.vsoc.callExport("sat", [Number.NaN]), { kind: "returned", values: [0] });
  assert.deepEqual(sys.vsoc.callExport("sat", [1e20]), { kind: "returned", values: [2147483647] });
  assert.deepEqual(sys.vsoc.callExport("sat", [-1e20]), { kind: "returned", values: [-2147483648] });
  assert.deepEqual(sys.vsoc.callExport("bulk", []), { kind: "returned", values: [0x41] });
});

test("VmmioSpace enforces guest RAM bounds, MMIO trap-and-emulate, and SHM ownership", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [] },
    ],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "ld",
        body: new CodeBuilder().localGet(0).i32Load(0).bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "st",
        body: new CodeBuilder().localGet(0).localGet(1).i32Store(0).bytes,
      },
    ],
  });

  const taskA = sys.coos.registerTask("a", "runtime", () => "yield");
  const taskB = sys.coos.registerTask("b", "runtime", () => "yield");
  assert.ok(taskA.ok && taskB.ok);

  assert.ok(sys.vsoc.load(mod, taskA.value).ok);
  const mem = sys.vsoc.currentMemory!;

  // OOB RAM access traps immediately
  const oob = sys.vsoc.callExport("ld", [65536]);
  assert.equal(oob.kind, "trap");

  // Authorized Stage 2 static device region (FC=12, 0xC000_0000) works
  let mmioReg = 0;
  mem.registerMmio(0xc000_0000, 0x100, {
    readU32: () => ({ ok: true, value: mmioReg }),
    writeU32: (_off, v) => {
      mmioReg = v;
      return { ok: true, value: undefined };
    },
  });
  assert.equal(sys.vsoc.callExport("st", [0xc000_0004, 0x1234]).kind, "returned");
  assert.deepEqual(sys.vsoc.callExport("ld", [0xc000_0004]), { kind: "returned", values: [0x1234] });

  // Dynamic mmap ownership mismatch traps on Stage 3 SHM (FC=14, 0xE000_0000)
  const shm = sys.memory.allocateShared(taskB.value, 16);
  assert.ok(shm.ok);
  const raw = sys.memory.getSharedBytes(shm.value.handle)!;
  mem.mapShared(0xe000_0000, shm.value.handle, raw, (h) => sys.memory.readSharedOwner(h));
  const denied = sys.vsoc.callExport("ld", [0xe000_0000]);
  assert.deepEqual(denied.kind === "trap" ? denied.reason : "", "owner_mismatch");
});

test("WasmInterpreter yields on loop backedge threshold and rejects bad call_indirect types", () => {
  const sys = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 5 } });
  const loopMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [] },
    ],
    table: { funcIndices: [0] },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "countdown",
        body: new CodeBuilder()
          .loop()
          .localGet(0)
          .i32Const(1)
          .op(OP.I32_SUB)
          .localTee(0)
          .brIf(0)
          .end()
          .localGet(0)
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "bad_indirect",
        body: new CodeBuilder().i32Const(0).callIndirect(1).bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(loopMod).ok);
  assert.equal(sys.vsoc.prepareExport("countdown", [12]), null);
  const y1 = sys.vsoc.resume();
  assert.equal(y1.kind, "yield");
  assert.equal(sys.vsoc.executionState, "paused");
  const y2 = sys.vsoc.resume();
  assert.equal(y2.kind, "yield");
  const done = sys.vsoc.resume();
  assert.deepEqual(done, { kind: "returned", values: [0] });

  const mismatch = sys.vsoc.callExport("bad_indirect", []);
  assert.equal(mismatch.kind, "trap");
});

test("Loader rejects malformed WASM binaries with invalid_wasm_binary", () => {
  const sys = createSystem({ mode: "interpreter" });
  const res = sys.vsoc.load(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, "invalid_wasm_binary");
});

test("SHM rejects overflowing addresses, missing identity and stale translations after handle reuse", () => {
  const base = 0xe0000000;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "read",
      body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_MUL).i32Load(base + 1).op(OP.RETURN).bytes }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode });
    assert.ok(sys.vsoc.load(wasm, 1).ok);
    const mem = sys.vsoc.currentMemory!;
    const block = sys.memory.allocateShared(1, 64);
    assert.ok(block.ok);
    const handle = block.value.handle;
    mem.mapShared(base, handle, sys.memory.getSharedBytes(handle)!, (h) => sys.memory.readSharedOwner(h));
    assert.ok(mem.loadU32(base, 1).ok);
    assert.deepEqual(mem.storeU32(base, 42, undefined), { ok: false, error: "owner_mismatch" });
    assert.deepEqual(mem.storeU32(base + 2 ** 32, 42, 1), { ok: false, error: "oob_access" });
    for (let i = 0; i < 3; i += 1) {
      const result = sys.vsoc.callExport("read", [-1]);
      assert.ok(result.kind === "trap");
      assert.equal(result.reason, "oob_access");
    }
    if (sys.jit) assert.ok(sys.jit.stats.traceHits > 0);
    assert.ok(sys.memory.allocateShared(3, 64).ok);
    assert.ok(sys.memory.releaseShared(1, handle).ok);
    const moved = sys.memory.allocateShared(1, 128);
    assert.ok(moved.ok && moved.value.handle === handle);
    const other = sys.memory.allocateShared(2, 64);
    assert.ok(other.ok);
    sys.memory.getSharedBytes(other.value.handle)!.fill(0xab);
    assert.deepEqual(mem.loadU32(base, 1), { ok: false, error: "unregistered_page" });
  }
});
