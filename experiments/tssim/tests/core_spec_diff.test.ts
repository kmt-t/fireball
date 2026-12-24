/**
 * Differential Core Spec conformance suite comparing all spec engines:
 *   1. Node.js native WebAssembly.Instance (WASM 1.0 spec oracle)
 *   2. tssim WasmInterpreter (plain, enableRpn: false)
 *   3. tssim WasmInterpreter (with Tier 2 {RPN_ExpressionEvaluation}, enableRpn: true)
 *   4. tssim Wasm32JitPlugin (pure stencil compiler)
 *
 * Requires zero external tools (no wat2wasm/wasmtime).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import type { ExecOutcome, WasmValue } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function runToDone(sys: ReturnType<typeof createSystem>, fn: string, args: readonly WasmValue[]): ExecOutcome {
  let out = sys.vsoc.callExport(fn, [...args]);
  while (out.kind === "yield") out = sys.vsoc.resume();
  return out;
}

function oracleInstantiate(wasm: Uint8Array): WebAssembly.Instance {
  const owned = new Uint8Array(wasm.byteLength);
  owned.set(wasm);
  return new WebAssembly.Instance(new WebAssembly.Module(owned));
}

function assertAllEnginesMatch(wasm: Uint8Array, fn: string, inputs: readonly (readonly WasmValue[])[]): void {
  const oracle = oracleInstantiate(wasm);
  const oracleFn = oracle.exports[fn] as (...args: WasmValue[]) => WasmValue | undefined;
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, enableRpn: true });
  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(interpRpn.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  for (const args of inputs) {
    let oracleErr = false;
    let oracleVal: WasmValue | undefined;
    try {
      oracleVal = oracleFn(...args);
    } catch {
      oracleErr = true;
    }
    const iOut = runToDone(interp, fn, args);
    const iRpn = runToDone(interpRpn, fn, args);
    const jOut = runToDone(jit, fn, args);
    if (oracleErr) {
      assert.equal(iOut.kind, "trap", `interp should trap on ${fn}(${args.join(",")})`);
      assert.equal(iRpn.kind, "trap", `interp-rpn should trap on ${fn}(${args.join(",")})`);
      assert.equal(jOut.kind, "trap", `JIT should trap on ${fn}(${args.join(",")})`);
    } else {
      const expected = oracleVal === undefined ? [] : [oracleVal];
      assert.equal(iOut.kind, "returned");
      assert.equal(iRpn.kind, "returned");
      assert.equal(jOut.kind, "returned");
      if (iOut.kind === "returned" && iRpn.kind === "returned" && jOut.kind === "returned") {
        assert.deepEqual(iOut.values, expected, `interp mismatch ${fn}(${args.join(",")})`);
        assert.deepEqual(iRpn.values, expected, `interp-rpn mismatch ${fn}(${args.join(",")})`);
        assert.deepEqual(jOut.values, expected, `JIT mismatch ${fn}(${args.join(",")})`);
      }
    }
  }
}

test("Core Spec diff: i32 arithmetic, div/rem traps, shifts, rotates, clz/ctz/popcnt, and comparisons", () => {
  const ops: readonly [string, number][] = [
    ["add", OP.I32_ADD], ["sub", OP.I32_SUB], ["mul", OP.I32_MUL],
    ["div_s", OP.I32_DIV_S], ["div_u", OP.I32_DIV_U],
    ["rem_s", OP.I32_REM_S], ["rem_u", OP.I32_REM_U],
    ["and", OP.I32_AND], ["or", OP.I32_OR], ["xor", OP.I32_XOR],
    ["shl", OP.I32_SHL], ["shr_s", OP.I32_SHR_S], ["shr_u", OP.I32_SHR_U],
    ["rotl", OP.I32_ROTL], ["rotr", OP.I32_ROTR],
    ["eq", OP.I32_EQ], ["ne", OP.I32_NE],
    ["lt_s", OP.I32_LT_S], ["lt_u", OP.I32_LT_U],
    ["gt_s", OP.I32_GT_S], ["gt_u", OP.I32_GT_U],
    ["le_s", OP.I32_LE_S], ["le_u", OP.I32_LE_U],
    ["ge_s", OP.I32_GE_S], ["ge_u", OP.I32_GE_U],
  ];
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      ...ops.map(([name, op]) => ({
        typeIndex: 0,
        locals: [],
        exportName: name,
        body: new CodeBuilder().localGet(0).localGet(1).op(op).bytes,
      })),
      { typeIndex: 1, locals: [], exportName: "clz", body: new CodeBuilder().localGet(0).op(OP.I32_CLZ).bytes },
      { typeIndex: 1, locals: [], exportName: "ctz", body: new CodeBuilder().localGet(0).op(OP.I32_CTZ).bytes },
      { typeIndex: 1, locals: [], exportName: "popcnt", body: new CodeBuilder().localGet(0).op(OP.I32_POPCNT).bytes },
      { typeIndex: 1, locals: [], exportName: "eqz", body: new CodeBuilder().localGet(0).op(OP.I32_EQZ).bytes },
    ],
  });
  const pairs: readonly (readonly [number, number])[] = [
    [0, 0], [1, 0], [0, 1], [7, 3], [-7, 3], [7, -3], [-7, -3],
    [-2147483648, -1], [-2147483648, 2], [2147483647, 1], [0x12345678 | 0, 33], [-1, 31],
  ];
  for (const [name] of ops) assertAllEnginesMatch(wasm, name, pairs);
  const singles = [[0], [1], [-1], [-2147483648], [2147483647], [0x0f0f0f0f]];
  for (const name of ["clz", "ctz", "popcnt", "eqz"]) assertAllEnginesMatch(wasm, name, singles);
});

test("Core Spec diff: i64/f32/f64 conversions and 0xFC saturating truncation edge cases", () => {
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I64, VALTYPE_I64], results: [VALTYPE_I64] },
      { params: [VALTYPE_I64], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I64] },
      { params: [VALTYPE_F32], results: [VALTYPE_I32] },
      { params: [VALTYPE_F64], results: [VALTYPE_I32] },
      { params: [VALTYPE_F32], results: [VALTYPE_I64] },
      { params: [VALTYPE_F64], results: [VALTYPE_I64] },
    ],
    functions: [
      { typeIndex: 0, locals: [], exportName: "i64_add", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_ADD).bytes },
      { typeIndex: 0, locals: [], exportName: "i64_sub", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_SUB).bytes },
      { typeIndex: 0, locals: [], exportName: "i64_mul", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_MUL).bytes },
      { typeIndex: 0, locals: [], exportName: "i64_shr_u", body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_SHR_U).bytes },
      { typeIndex: 1, locals: [], exportName: "wrap", body: new CodeBuilder().localGet(0).op(OP.I32_WRAP_I64).bytes },
      { typeIndex: 2, locals: [], exportName: "ext_s", body: new CodeBuilder().localGet(0).op(OP.I64_EXTEND_I32_S).bytes },
      { typeIndex: 2, locals: [], exportName: "ext_u", body: new CodeBuilder().localGet(0).op(OP.I64_EXTEND_I32_U).bytes },
      { typeIndex: 3, locals: [], exportName: "sat_f32_s", body: new CodeBuilder().localGet(0).truncSatF32S().bytes },
      { typeIndex: 4, locals: [], exportName: "sat_f64_s", body: new CodeBuilder().localGet(0).op(OP.PREFIX_FC).u32(2).bytes },
      { typeIndex: 5, locals: [], exportName: "sat_i64_f32_u", body: new CodeBuilder().localGet(0).op(OP.PREFIX_FC).u32(5).bytes },
      { typeIndex: 6, locals: [], exportName: "sat_i64_f64_s", body: new CodeBuilder().localGet(0).op(OP.PREFIX_FC).u32(6).bytes },
    ],
  });
  const i64Pairs = [[0n, 0n], [0x1_0000_0000n, 5n], [-1n, 1n], [0x7fff_ffff_ffff_ffffn, 1n], [-9223372036854775808n, 63n]];
  for (const name of ["i64_add", "i64_sub", "i64_mul", "i64_shr_u"]) assertAllEnginesMatch(wasm, name, i64Pairs);
  assertAllEnginesMatch(wasm, "wrap", [[0x1_0000_007bn], [-1n], [0x7fff_ffff_ffff_ffffn]]);
  assertAllEnginesMatch(wasm, "ext_s", [[-1], [0], [2147483647], [-2147483648]]);
  assertAllEnginesMatch(wasm, "ext_u", [[-1], [0], [2147483647], [-2147483648]]);
  const floats = [[0], [-0], [3.75], [-3.75], [Number.NaN], [Infinity], [-Infinity], [1e20], [-1e20]];
  for (const name of ["sat_f32_s", "sat_f64_s", "sat_i64_f32_u", "sat_i64_f64_s"]) {
    assertAllEnginesMatch(wasm, name, floats);
  }
});

test("Core Spec diff: subword memory, overlapping memory.copy, OOB zero partial write, left-to-right, and Collatz", () => {
  const memWasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      {
        typeIndex: 1,
        locals: [],
        exportName: "store_load8s",
        body: new CodeBuilder()
          .localGet(0).localGet(1).op(OP.I32_STORE8).raw([0x00, 0x00])
          .localGet(0).op(OP.I32_LOAD8_S).raw([0x00, 0x00])
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "store_load16u",
        body: new CodeBuilder()
          .localGet(0).localGet(1).op(OP.I32_STORE16).raw([0x00, 0x00])
          .localGet(0).op(OP.I32_LOAD16_U).raw([0x00, 0x00])
          .bytes,
      },
      {
        typeIndex: 0,
        locals: [],
        exportName: "overlap_copy",
        body: new CodeBuilder()
          .i32Const(0).i32Const(0x11223344).i32Store(0)
          .i32Const(4).i32Const(0x55667788).i32Store(0)
          .localGet(0).i32Const(0).i32Const(6).memoryCopy()
          .localGet(0).i32Load(0)
          .bytes,
      },
      {
        typeIndex: 0,
        locals: [],
        exportName: "oob_store",
        body: new CodeBuilder().localGet(0).i32Const(0xdeadbeef | 0).i32Store(0).i32Const(0).bytes,
      },
    ],
  });
  assertAllEnginesMatch(memWasm, "store_load8s", [[16, 0x80], [16, 0x7f], [65535, 1]]);
  assertAllEnginesMatch(memWasm, "store_load16u", [[20, 0x8001], [65534, 0xffff], [65535, 1]]);
  assertAllEnginesMatch(memWasm, "overlap_copy", [[2], [1], [0]]);
  assertAllEnginesMatch(memWasm, "oob_store", [[65532], [65533], [65536], [0x7fffffff]]);

  // Verify OOB store performs ZERO partial write
  const checkPartial = createSystem({ mode: "interpreter" });
  assert.ok(checkPartial.vsoc.load(memWasm).ok);
  assert.equal(checkPartial.vsoc.callExport("oob_store", [65532]).kind, "returned");
  const beforeTail = checkPartial.vsoc.currentMemory!.readSlice(65532, 4);
  assert.equal(checkPartial.vsoc.callExport("oob_store", [65533]).kind, "trap");
  assert.deepEqual(checkPartial.vsoc.currentMemory!.readSlice(65532, 4), beforeTail);

  // Left-to-right operand evaluation order + Collatz (6, 1, 27)
  const ltrCollatzWasm = emitWasmModule({
    types: [
      { params: [], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 10 }],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "bump",
        body: new CodeBuilder().globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0).globalGet(0).bytes,
      },
      {
        typeIndex: 0,
        locals: [],
        exportName: "ltr_sub",
        body: new CodeBuilder().i32Const(10).globalSet(0).call(0).call(0).i32Const(10).op(OP.I32_MUL).op(OP.I32_SUB).bytes,
      },
      {
        typeIndex: 1,
        locals: [VALTYPE_I32],
        exportName: "collatz",
        body: new CodeBuilder()
          .block()
          .loop()
          .localGet(0).i32Const(1).op(OP.I32_LE_U).brIf(1)
          .localGet(1).i32Const(1).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_AND)
          .if_()
          .localGet(0).i32Const(3).op(OP.I32_MUL).i32Const(1).op(OP.I32_ADD).localSet(0)
          .else_()
          .localGet(0).i32Const(1).op(OP.I32_SHR_U).localSet(0)
          .end()
          .br(0)
          .end()
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  assertAllEnginesMatch(ltrCollatzWasm, "ltr_sub", [[]]);
  assertAllEnginesMatch(ltrCollatzWasm, "collatz", [[6], [1], [27], [6], [27]]);
});
