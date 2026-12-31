/**
 * Differential Core Spec conformance suite comparing all spec engines:
 *   1. Node.js native WebAssembly.Instance (WASM 1.0 spec oracle)
 *   2. tssim WasmInterpreter (plain, enableRpn: false)
 *   3. tssim WasmInterpreter (with Tier 2 {RPN_ExpressionEvaluation}, enableRpn: true)
 *   4. tssim Wasm32JitPlugin (pure stencil compiler)
 *
 * Requires zero external tools (no wat2wasm/wasmtime).
 */
import { registerShmTasks } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { TRAP_DIV_ZERO, TRAP_INT_OVERFLOW, TRAP_OOB_ACCESS, type ExecOutcome, type WasmValue } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function runToDone(sys: ReturnType<typeof createSystem>, fn: string, args: readonly WasmValue[]): ExecOutcome {
  let out = sys.vsoc.callExport(fn, [...args]);
  assert.ok(out.kind !== "busy", "Previous invocation did not finish");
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
  const oracleFn = oracle.exports[fn];
  assert.ok(typeof oracleFn === "function");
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
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      oracleErr = true;
    }
    const iOut = runToDone(interp, fn, args);
    const iRpn = runToDone(interpRpn, fn, args);
    const jOut = runToDone(jit, fn, args);
    if (oracleErr) {
      assert.equal(iOut.kind, "trap", `interp should trap on ${fn}(${args.join(",")})`);
      assert.equal(iRpn.kind, "trap", `interp-rpn should trap on ${fn}(${args.join(",")})`);
      assert.equal(jOut.kind, "trap", `JIT should trap on ${fn}(${args.join(",")})`);
      for (const engine of [interp, interpRpn, jit]) assert.ok(engine.vsoc.recover());
    } else {
      const expected: WasmValue[] = oracleVal === undefined ? [] : [oracleVal];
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

// Six taken backedges, then a final store which may straddle the page boundary.
// Code-section PC follows three one-byte fields: function count, body size, local group count.
const loopPc = 3;
const sliceBody = new CodeBuilder().loop()
  .localGet(0).globalGet(0).i32Const(4).op(OP.I32_MUL).op(OP.I32_ADD)
  .localGet(1).op(OP.I32_STORE).raw([2, 0])
  .globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0)
  .localGet(1).i32Const(1).op(OP.I32_SUB).localTee(1).brIf(0)
  .end().globalGet(0).bytes;
const sliceModule = emitWasmModule({
  types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
  memory: { initialPages: 1, maxPages: 1, exportName: "memory" },
  globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0, exportName: "count" }],
  functions: [{ typeIndex: 0, locals: [], exportName: "run", body: sliceBody }],
});

function nativeSlices(base: number) {
  const { run, memory, count } = oracleInstantiate(sliceModule).exports;
  assert.ok(typeof run === "function" && memory instanceof WebAssembly.Memory && count instanceof WebAssembly.Global);
  if (base === 0) assert.equal(run(base, 7), 7);
  else assert.throws(() => run(base, 7), WebAssembly.RuntimeError);
  assert.equal(count.value, base === 0 ? 7 : 6);
  return new Uint8Array(memory.buffer);
}

function checkSlices(base: number, expected: Uint8Array, threshold: number, hot: number, enableRpn: boolean) {
  const sys = createSystem({
    mode: hot ? "jit" : "interpreter", enableRpn,
    config: { loopBackedgeYieldThreshold: threshold, jitHotThreshold: hot || 1 },
  });
  assert.ok(sys.vsoc.load(sliceModule).ok);
  let out = sys.vsoc.callExport("run", [base, 7]);
  const ctx = sys.vsoc.currentExecContext!;
  const memory = sys.vsoc.currentMemory!.rawBytes();
  const stops: number[] = [];
  for (let n = threshold; n <= 6; n += threshold) {
    assert.equal(out.kind, "yield");
    assert.equal(out.pc, loopPc);
    assert.equal(ctx.loop_jump_count, 0);
    assert.equal(ctx.globals[0], n);
    assert.equal(ctx.readLocalValue(1), 7 - n);
    const prefix = new Uint8Array(expected.length);
    prefix.set(expected.subarray(base, base + n * 4), base);
    assert.deepEqual(memory, prefix);
    stops.push(out.pc);
    out = sys.vsoc.resume();
  }
  if (base === 0) {
    assert.equal(out.kind, "returned");
    assert.deepEqual(out.values, [7]);
  } else {
    assert.equal(out.kind, "trap");
    assert.equal(out.trapCode, TRAP_OOB_ACCESS);
    assert.equal(out.pc, loopPc + sliceBody.indexOf(OP.I32_STORE));
    stops.push(out.pc);
  }
  assert.equal(ctx.globals[0], base === 0 ? 7 : 6);
  assert.deepEqual(memory, expected);
  if (sys.jit) assert.equal(sys.jit.stats.handlerEntries > 0, hot <= 2);
  return stops;
}

for (const base of [0, 65534 - 6 * 4]) {
  for (const threshold of [1, 2, 3, 5, 6, 7]) {
    test(`Core Spec diff: store base=${base}, yield threshold=${threshold}`, () => {
      const expected = nativeSlices(base);
      const plain = checkSlices(base, expected, threshold, 0, false);
      for (const hot of [0, 1, 2, 8]) {
        assert.deepEqual(checkSlices(base, expected, threshold, hot, true), plain, `hot=${hot}`);
      }
    });
  }
}

test("Core Spec diff: all 136 numeric opcodes (0x45..0xC4 + 0xFC 0..7) execute through JIT loops and match native Wasm", () => {
  type Spec = readonly [number, readonly ValType[], ValType]; // [opcode, params, result]
  const cases: { readonly name: string; readonly bytes: readonly number[]; readonly params: readonly ValType[]; readonly result: ValType; readonly args: readonly WasmValue[]; readonly key: string }[] = [];
  const add = (key: string, opBytes: readonly number[], params: readonly ValType[], result: ValType, args: readonly WasmValue[]) => {
    cases.push({ name: key, bytes: opBytes, params, result, args, key });
  };
  const i32 = VALTYPE_I32; const i64 = VALTYPE_I64; const f32 = VALTYPE_F32; const f64 = VALTYPE_F64;
  // 0x45..0x4f
  add("0x45", [0x45], [i32], i32, [0]);
  for (let op = 0x46; op <= 0x4f; op += 1) add(`0x${op.toString(16)}`, [op], [i32, i32], i32, [7, 3]);
  // 0x50..0x5a
  add("0x50", [0x50], [i64], i32, [0n]);
  for (let op = 0x51; op <= 0x5a; op += 1) add(`0x${op.toString(16)}`, [op], [i64, i64], i32, [7n, 3n]);
  // 0x5b..0x60, 0x61..0x66
  for (let op = 0x5b; op <= 0x60; op += 1) add(`0x${op.toString(16)}`, [op], [f32, f32], i32, [1.5, 2.5]);
  for (let op = 0x61; op <= 0x66; op += 1) add(`0x${op.toString(16)}`, [op], [f64, f64], i32, [1.5, 2.5]);
  // 0x67..0x78
  for (let op = 0x67; op <= 0x69; op += 1) add(`0x${op.toString(16)}`, [op], [i32], i32, [0x0f0]);
  for (let op = 0x6a; op <= 0x78; op += 1) add(`0x${op.toString(16)}`, [op], [i32, i32], i32, [17, 5]);
  // 0x79..0x8a
  for (let op = 0x79; op <= 0x7b; op += 1) add(`0x${op.toString(16)}`, [op], [i64], i64, [0x0f0n]);
  for (let op = 0x7c; op <= 0x8a; op += 1) add(`0x${op.toString(16)}`, [op], [i64, i64], i64, [17n, 5n]);
  // 0x8b..0x98, 0x99..0xa6
  for (let op = 0x8b; op <= 0x91; op += 1) add(`0x${op.toString(16)}`, [op], [f32], f32, [3.25]);
  for (let op = 0x92; op <= 0x98; op += 1) add(`0x${op.toString(16)}`, [op], [f32, f32], f32, [3.5, 1.25]);
  for (let op = 0x99; op <= 0x9f; op += 1) add(`0x${op.toString(16)}`, [op], [f64], f64, [3.25]);
  for (let op = 0xa0; op <= 0xa6; op += 1) add(`0x${op.toString(16)}`, [op], [f64, f64], f64, [3.5, 1.25]);
  // 0xa7..0xc4
  const convSpecs: readonly Spec[] = [
    [0xa7, [i64], i32], [0xa8, [f32], i32], [0xa9, [f32], i32], [0xaa, [f64], i32], [0xab, [f64], i32],
    [0xac, [i32], i64], [0xad, [i32], i64], [0xae, [f32], i64], [0xaf, [f32], i64], [0xb0, [f64], i64], [0xb1, [f64], i64],
    [0xb2, [i32], f32], [0xb3, [i32], f32], [0xb4, [i64], f32], [0xb5, [i64], f32], [0xb6, [f64], f32],
    [0xb7, [i32], f64], [0xb8, [i32], f64], [0xb9, [i64], f64], [0xba, [i64], f64], [0xbb, [f32], f64],
    [0xbc, [f32], i32], [0xbd, [f64], i64], [0xbe, [i32], f32], [0xbf, [i64], f64],
    [0xc0, [i32], i32], [0xc1, [i32], i32], [0xc2, [i64], i64], [0xc3, [i64], i64], [0xc4, [i64], i64],
  ];
  for (const [op, ps, r] of convSpecs) {
    const args = ps.map((t) => (t === i64 ? 42n : t === i32 ? 42 : 3.5));
    add(`0x${op.toString(16)}`, [op], ps, r, args);
  }
  // 0xFC 0..7
  for (let sub = 0; sub <= 7; sub += 1) {
    const inT = (sub & 2) === 0 ? f32 : f64;
    const outT = sub < 4 ? i32 : i64;
    add(`fc:${sub}`, [OP.PREFIX_FC, sub], [inT], outT, [3.75]);
  }
  assert.equal(cases.length, 136);

  for (const c of cases) {
    const countIdx = c.params.length;
    const resIdx = countIdx + 1;
    const cb = new CodeBuilder().loop();
    for (let i = 0; i < c.params.length; i += 1) cb.localGet(i);
    cb.raw(c.bytes).localSet(resIdx);
    cb.localGet(countIdx).i32Const(1).op(OP.I32_SUB).localTee(countIdx).brIf(0).end().localGet(resIdx);
    const mod = emitWasmModule({
      types: [{ params: [...c.params, i32], results: [c.result] }],
      functions: [{ typeIndex: 0, locals: [c.result], exportName: "run", body: cb.bytes }],
    });
    const native = oracleInstantiate(mod).exports["run"] as (...xs: WasmValue[]) => WasmValue;
    const expected = native(...c.args, 4);
    const sys = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 2 } });
    assert.ok(sys.vsoc.load(mod).ok, `load failed for ${c.name}`);
    const out = runToDone(sys, "run", [...c.args, 4]);
    assert.equal(out.kind, "returned", `expected returned for ${c.name}`);
    if (out.kind === "returned") {
      assert.equal(out.values.length, 1, c.name);
      const act = out.values[0]!;
      if (typeof expected === "number" && Number.isNaN(expected)) assert.ok(typeof act === "number" && Number.isNaN(act), c.name);
      else assert.equal(act, expected, `mismatch for ${c.name}`);
    }
    assert.ok(sys.jit!.stats.handlerEntries > 0, `expected JIT handlerEntries > 0 for ${c.name}`);
    sys.destroy();
  }
});

test("TEST-INTP-12/13/14: recursive locals and a live caller operand survive return", () => {
  const fact = new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_LE_S).if_(VALTYPE_I32)
    .i32Const(1).else_().localGet(0).i32Const(1).op(OP.I32_SUB).call(0)
    .localGet(0).op(OP.I32_MUL).end();
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      { typeIndex: 0, exportName: "fact", locals: [], body: fact.bytes },
      { typeIndex: 0, exportName: "outer", locals: [], body: new CodeBuilder()
        .i32Const(99).localGet(0).call(0).op(OP.I32_ADD).bytes },
    ],
  });
  assertAllEnginesMatch(wasm, "fact", [[1], [5], [0]]);
  assertAllEnginesMatch(wasm, "outer", [[5], [2]]);
});

test("TEST-INTP-78 / TEST-WASM-15: only the selected structural signature matters", () => {
  const narrow = { params: [VALTYPE_I32], results: [VALTYPE_I32] } as const;
  const wasm = emitWasmModule({
    types: [narrow, { params: [VALTYPE_I64], results: [VALTYPE_I32] }, { ...narrow }],
    table: { funcIndices: [0, 1, 2] },
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().localGet(0).bytes },
      { typeIndex: 1, locals: [], body: new CodeBuilder().i32Const(1).globalSet(0).localGet(0).op(OP.I32_WRAP_I64).bytes },
      { typeIndex: 2, locals: [], body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes },
      { typeIndex: 0, exportName: "narrow", locals: [], body: new CodeBuilder()
        .i32Const(41).localGet(0).callIndirect(0).globalGet(0).op(OP.I32_ADD).bytes },
      { typeIndex: 0, exportName: "wide", locals: [], body: new CodeBuilder().i64Const(42n).localGet(0).callIndirect(1).bytes },
    ],
  });
  assertAllEnginesMatch(wasm, "narrow", [[0], [1], [2], [-1], [0]]);
  assertAllEnginesMatch(wasm, "wide", [[1], [2], [1]]);
});

test("TEST-INTP-31 / TEST-WASM-54/57: exact signed quotient, remainder and trap class", () => {
  for (const bits of [32, 64]) {
    const type = bits === 32 ? VALTYPE_I32 : VALTYPE_I64;
    const ops = bits === 32 ? [OP.I32_DIV_S, OP.I32_REM_S, OP.I32_DIV_U, OP.I32_REM_U]
      : [OP.I64_DIV_S, OP.I64_REM_S, OP.I64_DIV_U, OP.I64_REM_U];
    const wasm = emitWasmModule({
      types: [{ params: [type, type], results: [type] }],
      functions: ops.map((op, i) => ({ typeIndex: 0, locals: [], exportName: "f"+i,
        body: new CodeBuilder().localGet(0).localGet(1).op(op).bytes })),
    });
    const min = -(1n << BigInt(bits - 1));
    const word = (n: bigint) => bits === 32 ? Number(n) : n;
    const dividends = [7n, -7n, 6n, -6n, 0n, min, -min - 1n];
    if (bits === 64) dividends.push(9007199254740993n, -9007199254740993n);
    const pairs = dividends.flatMap(a => [3n, -3n, 1n, -1n].map(b => [word(a), word(b)]));
    for (const name of ["f0", "f1"]) assertAllEnginesMatch(wasm, name, pairs);
    const sys = createSystem({ mode: "interpreter" });
    assert.ok(sys.vsoc.load(wasm).ok);
    for (const name of ["f0", "f1", "f2", "f3"]) {
      const out = runToDone(sys, name, [word(7n), word(0n)]);
      assert.ok(out.kind === "trap" && out.trapCode === TRAP_DIV_ZERO);
      assert.ok(sys.vsoc.recover());
    }
    const overflow = runToDone(sys, "f0", [word(min), word(-1n)]);
    assert.ok(overflow.kind === "trap" && overflow.trapCode === TRAP_INT_OVERFLOW);
    sys.destroy();
  }
});

test("TEST-INTP-30/32/33/34/35: high words, rotation masks and exact wrap", () => {
  const shifts = [OP.I64_SHL, OP.I64_SHR_S, OP.I64_SHR_U, OP.I64_ROTL, OP.I64_ROTR];
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I64, VALTYPE_I64], results: [VALTYPE_I64] },
      { params: [], results: [VALTYPE_I64] }],
    functions: [
      ...shifts.map((op, i) => ({ typeIndex: 0, locals: [], exportName: "s"+i,
        body: new CodeBuilder().localGet(0).localGet(1).op(op).bytes })),
      { typeIndex: 1, locals: [], exportName: "wrap", body: new CodeBuilder()
        .i64Const(1n << 32n).i64Const(2n << 32n).op(OP.I64_ADD).i64Const(3n).op(OP.I64_MUL)
        .op(OP.I32_WRAP_I64).op(OP.I64_EXTEND_I32_U).i64Const(100n).op(OP.I64_ADD).bytes },
    ],
  });
  for (const i of shifts.keys()) assertAllEnginesMatch(wasm, "s"+i, [[-5n, 64n], [-5n, 97n], [1n, 127n]]);
  assertAllEnginesMatch(wasm, "wrap", [[]]);
});

test("TEST-WASM-31: growth preserves globals and returns the previous size", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    memory: { initialPages: 1, maxPages: 3 },
    functions: [{ typeIndex: 0, locals: [], exportName: "grow", body: new CodeBuilder()
      .i32Const(777).globalSet(0).globalGet(0).op(OP.MEMORY_SIZE).u32(0)
      .i32Const(2).op(OP.MEMORY_GROW).u32(0).op(OP.MEMORY_SIZE).u32(0)
      .op(OP.I32_ADD).op(OP.I32_ADD).op(OP.I32_ADD).bytes }],
  });
  const sys = createSystem({ config: { maxLinearMemoryPages: 3 } });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.deepEqual(runToDone(sys, "grow", []), { kind: "returned", values: [782] });
  assert.equal(sys.vsoc.currentMemory!.pageCount, 3);
  sys.destroy();
});

test("TEST-INTP-40/41/42/43: little-endian stores, signed loads and last legal address", () => {
  const widths = [
    [1, OP.I64_STORE8, OP.I64_LOAD8_S, OP.I64_LOAD8_U],
    [2, OP.I64_STORE16, OP.I64_LOAD16_S, OP.I64_LOAD16_U],
    [4, OP.I64_STORE32, OP.I64_LOAD32_S, OP.I64_LOAD32_U],
    [8, OP.I64_STORE, OP.I64_LOAD, OP.I64_LOAD],
  ] as const;
  const word = 0x0123456789abcdefn;
  for (const [width, store, signed, unsigned] of widths) {
    const mod = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
      memory: { initialPages: 1 },
      functions: [signed, unsigned, store].map((op, i) => {
        const body = new CodeBuilder().localGet(0);
        if (op === store) body.i64Const(word);
        body.op(op).raw([0, 0]);
        if (op === store) body.i64Const(0n);
        return { typeIndex: 0, locals: [], exportName: "f"+i, body: body.bytes };
      }),
    });
    const sys = createSystem({ mode: "interpreter" });
    assert.ok(sys.vsoc.load(mod).ok);
    const ram = sys.vsoc.currentMemory!.rawBytes();
    ram.fill(0xa5);
    const expected = ram.slice();
    const end = ram.length - width;
    for (const addr of [3, end]) {
      expected.set([0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 1].slice(0, width), addr);
      assert.equal(runToDone(sys, "f2", [addr]).kind, "returned");
      assert.deepEqual(ram, expected);
      assert.deepEqual(runToDone(sys, "f0", [addr]), { kind: "returned", values: [BigInt.asIntN(8*width, word)] });
      assert.deepEqual(runToDone(sys, "f1", [addr]), { kind: "returned", values: [BigInt.asUintN(8*width, word)] });
    }
    for (const name of ["f0", "f1", "f2"]) {
      const out = runToDone(sys, name, [end+1]);
      assert.ok(out.kind === "trap" && out.trapCode === TRAP_OOB_ACCESS);
      assert.deepEqual(ram, expected);
      assert.ok(sys.vsoc.recover());
    }
    sys.destroy();
  }
});

test("TEST-WASM-52: signed subword loads compose with bit counts", () => {
  const body = new CodeBuilder()
    .i32Const(0).i32Const(-5).op(OP.I32_STORE8).raw([0, 0]).i32Const(0).op(OP.I32_LOAD8_S).raw([0, 0])
    .i32Const(4).i32Const(-1000).op(OP.I32_STORE16).raw([0, 0]).i32Const(4).op(OP.I32_LOAD16_S).raw([0, 0])
    .op(OP.I32_ADD).i32Const(15).op(OP.I32_CLZ).i32Const(16).op(OP.I32_CTZ).i32Const(7).op(OP.I32_POPCNT)
    .op(OP.I32_ADD).op(OP.I32_ADD).op(OP.I32_ADD);
  const wasm = emitWasmModule({ types: [{ params: [], results: [VALTYPE_I32] }], memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }] });
  assertAllEnginesMatch(wasm, "run", [[]]);
});

test("Linear RAM copy and fill: full image, overlaps, low byte and invalid zero length", () => {
  const mod = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [] }],
    memory: { initialPages: 1 },
    functions: ["copy", "fill"].map(exportName => {
      const b = new CodeBuilder().localGet(0).localGet(1).localGet(2);
      return { typeIndex: 0, locals: [], exportName, body: (exportName === "copy" ? b.memoryCopy() : b.memoryFill()).bytes };
    }),
  });
  const sys = createSystem({ mode: "interpreter" });
  assert.ok(sys.vsoc.load(mod, 1).ok);
  const ram = sys.vsoc.currentMemory!.rawBytes();
  let transfers = 0;
  sys.vsoc.setVdmaHandler({ transfer() {
    transfers++;
    return { ok: true, value: undefined };
  } });
  for (const [op, dst, arg, len] of [
    ["copy", 2, 0, 6], ["copy", 0, 2, 6], ["copy", 0, 0, 8], ["copy", 8, 0, 8],
    ["fill", 1, 0x1234abcd, 2], ["fill", 0, -1, 2], ["fill", 3, 0, 3], ["fill", 4, 255, 1],
  ] as const) {
    ram.set(Array.from({length: 16}, (_, i) => i));
    const expected = ram.slice();
    if (op === "copy") expected.set(ram.slice(arg, arg + len), dst);
    else expected.fill(arg & 255, dst, dst + len);
    assert.deepEqual(runToDone(sys, op, [dst, arg, len]), { kind: "returned", values: [] });
    assert.deepEqual(ram, expected);
  }
  const before = ram.slice();
  for (const args of [[65535, 0, 2], [0, 65535, 2], [65537, 0, 0], [0, 65537, 0], [-1, 0, 0]]) {
    const out = runToDone(sys, "copy", args);
    assert.ok(out.kind === "trap" && out.trapCode === TRAP_OOB_ACCESS);
    assert.deepEqual(ram, before);
    assert.ok(sys.vsoc.recover());
  }
  const fill = runToDone(sys, "fill", [65535, 255, 2]);
  assert.ok(fill.kind === "trap" && fill.trapCode === TRAP_OOB_ACCESS);
  assert.deepEqual(ram, before);
  assert.ok(sys.vsoc.recover());
  assert.equal(transfers, 0);
  // Positive control for the same counter and guest dispatch path.
  registerShmTasks(sys.coos, 1);
  assert.ok(sys.coos.runAsTask(1, () => sys.memory.allocateShared(4)).ok);
  assert.equal(runToDone(sys, "copy", [0xe0000000 | 0, 0, 4]).kind, "returned");
  assert.equal(transfers, 1);
  sys.destroy();
});

test("Saturating conversions: all eight subopcodes against native WebAssembly", () => {
  for (let sub = 0; sub < 8; sub++) {
    const input = sub & 2 ? VALTYPE_F64 : VALTYPE_F32;
    const wasm = emitWasmModule({
      types: [{ params: [input], results: [sub < 4 ? VALTYPE_I32 : VALTYPE_I64] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "sat",
        body: new CodeBuilder().localGet(0).op(OP.PREFIX_FC).u32(sub).bytes }],
    });
    assertAllEnginesMatch(wasm, "sat", [NaN, Infinity, -Infinity, -0.5, -1.9, 0, 3.75, 1e20, -1e20].map(x => [x]));
  }
});

test("TEST-INTP-14: one free operand word before passing an argument to locals", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }, { params: [], results: [VALTYPE_I64] }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().localGet(0).bytes },
      { typeIndex: 1, locals: [], exportName: "outer", body: new CodeBuilder()
        .i64Const(99n).i32Const(42).call(0).op(OP.I64_EXTEND_I32_U).op(OP.I64_ADD).bytes },
    ],
  });
  const sys = createSystem({ mode: "interpreter", enableRpn: false, config: { maxValueStack: 2, operandStackWords: 4 } });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.deepEqual(runToDone(sys, "outer", []), { kind: "returned", values: [141n] });
  sys.destroy();
});

test("Saturation trace: one conversion at a known PC per warmed JIT loop", () => {
  for (let sub = 0; sub < 8; sub++) {
    const input = sub & 2 ? VALTYPE_F64 : VALTYPE_F32;
    const output = sub < 4 ? VALTYPE_I32 : VALTYPE_I64;
    const body = new CodeBuilder().loop().localGet(0);
    const offset = body.bytes.length;
    body.op(OP.PREFIX_FC).u32(sub).localSet(2)
      .localGet(1).i32Const(1).op(OP.I32_SUB).localTee(1).brIf(0).end().localGet(2);
    const wasm = emitWasmModule({
      types: [{ params: [input, VALTYPE_I32, output], results: [output] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const native = oracleInstantiate(wasm).exports.run;
    assert.ok(typeof native === "function");
    const plain = createSystem({ mode: "interpreter", enableRpn: false });
    const hot = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 2 } });
    assert.ok(plain.vsoc.load(wasm).ok && hot.vsoc.load(wasm).ok);
    const jit = hot.jit!;
    assert.equal(runToDone(hot, "run", [3.75, 6, sub < 4 ? 0 : 0n]).kind, "returned");
    const enter = jit.onEnterTrace.bind(jit);
    const writes: bigint[] = [];
    jit.onEnterTrace = (ctx, slot) => {
      const pc = ctx.currentFuncBody.startPc + offset;
      const pos = ctx.mod.codeSectionOffset + pc;
      assert.deepEqual([...ctx.mod.bytes.subarray(pos, pos + 2)], [OP.PREFIX_FC, sub]);
      assert.ok(ctx.ip <= pc && ctx.readLocalBits(1) === 1);
      const action = enter(ctx, slot);
      assert.ok(action.kind === "handled" || action.kind === "block");
      assert.ok((action.kind === "handled" ? action.nextPc : ctx.current_module_blocks[action.nextBlockIndex]!.headPc) > pc);
      assert.equal(ctx.readLocalBits(1), 0);
      writes.push(BigInt(ctx.readLocalBits(2)));
      return action;
    };
    for (const x of saturationInputs(sub)) {
      const expected: WasmValue = native(x, 1, sub < 4 ? 0 : 0n);
      const args: WasmValue[] = [x, 1, typeof expected === "bigint" ? ~expected : ~Number(expected)];
      writes.length = 0;
      for (const sys of [plain, hot]) {
        assert.deepEqual(runToDone(sys, "run", args), { kind: "returned", values: [expected] });
      }
      assert.deepEqual(writes, [BigInt.asUintN(sub < 4 ? 32 : 64, BigInt(expected))]);
    }
    plain.destroy();
    hot.destroy();
  }
});

// Neighbours in the input format, including the asymmetric spacing at powers of two.
function saturationInputs(sub: number): number[] {
  const signed = (sub & 1) === 0;
  const bits = sub < 4 ? 32 : 64;
  const limit = 2 ** (bits - Number(signed));
  const wide = Boolean(sub & 2);
  const values = [NaN, Infinity, -Infinity, -1.9, -0.5, -0, 0, 0.5, 3.75];
  const bounds = [signed ? -limit : 0, limit - 1, limit];
  for (const bound of bounds) {
    const view = new DataView(new ArrayBuffer(8));
    if (wide) view.setFloat64(0, bound);
    else view.setFloat32(0, bound);
    const raw = view.getBigUint64(0);
    for (const delta of [-1n, 0n, 1n]) {
      const step = wide ? 1n : 1n << 32n;
      view.setBigUint64(0, raw === 0n && delta < 0n ? (1n << 63n) | step : raw + delta * step);
      values.push(wide ? view.getFloat64(0) : view.getFloat32(0));
    }
  }
  return values;
}
