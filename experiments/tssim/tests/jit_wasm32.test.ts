import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function buildSumLoopWasm(): Uint8Array {
  // sum(n): acc = 0; i = n; loop { acc += i; i -= 1; br_if 0 (i != 0) }; return acc
  return emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32], // local 1 = acc
        exportName: "sum",
        body: new CodeBuilder()
          .loop()
          .localGet(1)
          .localGet(0)
          .op(OP.I32_ADD)
          .localSet(1)
          .localGet(0)
          .i32Const(1)
          .op(OP.I32_SUB)
          .localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
}

function buildMemFillSumWasm(): Uint8Array {
  // writes i*2 to mem[i*4] and returns sum
  return emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1, maxPages: 4 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32], // 1 = i, 2 = acc
        exportName: "fill_sum",
        body: new CodeBuilder()
          .loop()
          .localGet(1)
          .i32Const(2)
          .op(OP.I32_SHL)
          .localGet(1)
          .i32Const(1)
          .op(OP.I32_SHL)
          .i32Store(0)
          .localGet(2)
          .localGet(1)
          .i32Const(2)
          .op(OP.I32_SHL)
          .i32Load(0)
          .op(OP.I32_ADD)
          .localSet(2)
          .localGet(1)
          .i32Const(1)
          .op(OP.I32_ADD)
          .localTee(1)
          .localGet(0)
          .op(OP.I32_LT_U)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
}

test("wasm32 JIT matches Interpreter on scalar loop and reports static/dynamic instruction counts", () => {
  const wasm = buildSumLoopWasm();
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({
    mode: "jit",
    config: { jitHotThreshold: 2 },
    measureInstructions: true,
  });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  const expected = interp.vsoc.callExport("sum", [100]);
  const actual = jit.vsoc.callExport("sum", [100]);
  assert.deepEqual(expected, { kind: "returned", values: [5050] });
  assert.deepEqual(actual, expected);

  const stats = jit.jit!.stats;
  assert.equal(stats.compilations, 1);
  assert.equal(stats.traceHits, 1);
  assert.ok(stats.staticInstructionsTotal > 0);
  assert.ok(stats.dynamicInstructionsTotal > 0n);
  assert.ok(stats.codeBytesTotal > 0);
  // Second call hits compiled trace directly from PC header
  const second = jit.vsoc.callExport("sum", [10]);
  assert.deepEqual(second, { kind: "returned", values: [55] });
  assert.equal(jit.jit!.stats.traceHits, 2);
});

test("wasm32 JIT shares linear memory with guest and matches Interpreter side effects", () => {
  const wasm = buildMemFillSumWasm();
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({
    mode: "jit",
    config: { jitHotThreshold: 2 },
    measureInstructions: true,
  });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  const r1 = interp.vsoc.callExport("fill_sum", [16]);
  const r2 = jit.vsoc.callExport("fill_sum", [16]);
  assert.deepEqual(r2, r1);
  assert.deepEqual(r2, { kind: "returned", values: [240] });

  // Verify every written linear-memory word matches
  assert.deepEqual(
    jit.vsoc.currentMemory!.readSlice(0, 64),
    interp.vsoc.currentMemory!.readSlice(0, 64),
  );
  assert.equal(jit.jit!.stats.compilations, 1);
  assert.ok(jit.jit!.stats.dynamicInstructionsTotal > 100n);
});
