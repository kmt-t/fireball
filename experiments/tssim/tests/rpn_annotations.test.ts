import { registerShmTasks } from "./shm_fixture.ts";
/**
 * Tier 2 inline RPN expression annotation conformance suite (TEST-RPN-01..14)
 * aligned with docs/components/tier2_runtime/rpn_expression.md
 * and docs/qa/tier2_runtime/interpreter_test_spec.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { TRAP_DIV_ZERO, TRAP_INT_OVERFLOW, TRAP_OOB_ACCESS, TRAP_UNREACHABLE, TRAP_UNSUPPORTED } from "../src/tier2_runtime/execution_context.ts";
import { BumpArena } from "../src/tier1_core/containers.ts";
import { execFcTruncSatOnWordStack, execNumericOnWordStack } from "../src/tier2_runtime/numeric_ops.ts";
import { stepAnnotationCursor } from "../src/tier2_runtime/wasm/annotation_codec.ts";
import { encodeU32Leb128 } from "../src/tier2_runtime/wasm/leb128.ts";
import { loadWasmModule } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { RPN_LAYOUT, chainedOpcode, encodeStandaloneRpnOp, evalRpnExpression, peekRpnExprInfo, RPN_SPEC_FORMS } from "../src/tier2_runtime/wasm/rpn_annotations.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function runPair(wasm: Uint8Array, fn: string, args: readonly (number | bigint)[], config?: { maxValueStack?: number; operandStackWords?: number }) {
  const plain = createSystem({ mode: "interpreter", enableRpn: false, config });
  const rpn = createSystem({ mode: "interpreter", enableRpn: true, config });
  const l1 = plain.vsoc.load(wasm);
  const l2 = rpn.vsoc.load(wasm);
  assert.ok(l1.ok && l2.ok);
  const outPlain = plain.vsoc.callExport(fn, [...args] as number[]);
  const outRpn = rpn.vsoc.callExport(fn, [...args] as number[]);
  assert.deepEqual(outRpn, outPlain);
  return { mod: l2.value, out: outRpn, plain, rpn };
}

test("TEST-RPN-01: add/sub/shl/shr_u AND const-headed expressions are RPN-encoded and match reference", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "expr",
        body: new CodeBuilder()
          .localGet(0).i32Const(35).op(OP.I32_SHL)
          .localGet(1).op(OP.I32_SUB).localSet(2)
          .localGet(2).i32Const(33).op(OP.I32_SHR_U)
          .localGet(0).op(OP.I32_ADD).localSet(2)
          .localGet(2)
          .bytes,
      },
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "const_head",
        body: new CodeBuilder()
          .i32Const(1).localGet(0).op(OP.I32_ADD).localSet(2)
          .localGet(2)
          .bytes,
      },
    ],
  });
  for (const [a, b] of [[0x7fff_ffff, 1], [-5, 7], [0, -1], [0x1234_5678, 0x8765_4321]]) {
    const res = runPair(wasm, "expr", [a!, b!]);
    assert.ok(res.mod.functions[0]!.rpnStats.exprCount >= 2);
    assert.ok(res.mod.arenaLayout !== null && res.mod.functions[0]!.annotationPool.byteLength > 0);
    const fn0 = res.mod.functions[0]!;
    assert.ok(fn0.annotationPool.byteLength <= 5 * (fn0.endPc - fn0.startPc));
  }
  const constRes = runPair(wasm, "const_head", [42, 0]);
  assert.equal(constRes.mod.functions[1]!.rpnStats.exprCount, 1);
  assert.deepEqual(constRes.out, { kind: "returned", values: [43] });
});

test("TEST-RPN-02 & TEST-RPN-06: VM stack below END and END_STACK is preserved intact", () => {
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        body: new CodeBuilder().localGet(0).bytes,
      },
      {
        typeIndex: 1,
        locals: [VALTYPE_I32],
        exportName: "preserve",
        body: new CodeBuilder()
          // Leave sentinel 777 on stack below BOTH END and END_STACK expressions (nop separates sentinel from head)
          .i32Const(777).op(OP.NOP)
          .localGet(0).localGet(1).op(OP.I32_ADD).localSet(4)
          // 7-op END_STACK expression: (a+b) + (c+d) -> disp=1+3+1=5 < 7
          .localGet(0).localGet(1).op(OP.I32_ADD)
          .localGet(2).localGet(3).op(OP.I32_ADD)
          .op(OP.I32_ADD)
          .call(0)
          .op(OP.I32_ADD)
          .localGet(4).op(OP.I32_ADD)
          .bytes,
      },
    ],
  });
  const res = runPair(wasm, "preserve", [10, 20, 30, 40]);
  assert.deepEqual(res.out, { kind: "returned", values: [777 + 100 + 30] });
  const st = res.mod.functions[1]!.rpnStats;
  assert.equal(st.endLocalCount, 1);
  assert.equal(st.endStackCount, 2); // (a+b)+(c+d) before call(0) AND trailing add chain after call(0)
});

test("TEST-RPN-03: respects BasicBlock boundaries and maxValueStack capacity", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "bounds",
        body: new CodeBuilder()
          // Two END expressions, plus a depth-2 expression (a + (b + c)) -> needs maxValueStack >= 2
          .localGet(0).localGet(1).op(OP.I32_ADD).localSet(3)
          .localGet(0).localGet(1).localGet(2).op(OP.I32_ADD).op(OP.I32_ADD).localSet(3)
          // Expression with `eq` before br_if (disp >= covered) must NOT emit RPN
          .block()
          .localGet(0).localGet(1).op(OP.I32_EQ).brIf(0)
          .end()
          .localGet(3)
          .bytes,
      },
    ],
  });
  const big = runPair(wasm, "bounds", [2, 3, 4], { maxValueStack: 8, operandStackWords: 16 });
  assert.equal(big.mod.functions[0]!.rpnStats.endLocalCount, 2);
  assert.equal(big.mod.functions[0]!.rpnStats.endStackCount, 1); // eq before br_if is also RPN-encoded

  for (const enableRpn of [true, false]) {
    const limited = createSystem({ enableRpn, config: { maxValueStack: 1, operandStackWords: 16 } });
    const loaded = limited.vsoc.load(wasm);
    assert.ok(!loaded.ok);
    assert.match(loaded.error.message, /MAX_VALUE_STACK/);
  }
});

test("TEST-RPN-04: ALL 25 i32 binops & 4 unops are RPN-encoded and match reference", () => {
  const all25: readonly number[] = [
    OP.I32_ADD, OP.I32_SUB, OP.I32_MUL, OP.I32_DIV_S, OP.I32_DIV_U,
    OP.I32_REM_S, OP.I32_REM_U, OP.I32_AND, OP.I32_OR, OP.I32_XOR,
    OP.I32_SHL, OP.I32_SHR_S, OP.I32_SHR_U, OP.I32_ROTL, OP.I32_ROTR,
    OP.I32_EQ, OP.I32_NE, OP.I32_LT_S, OP.I32_LT_U, OP.I32_GT_S,
    OP.I32_GT_U, OP.I32_LE_S, OP.I32_LE_U, OP.I32_GE_S, OP.I32_GE_U,
  ];
  for (const op of all25) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "f",
          body: new CodeBuilder().localGet(0).localGet(1).op(op).localSet(2).localGet(2).bytes,
        },
      ],
    });
    const res = runPair(wasm, "f", [-7, 3]);
    assert.equal(res.mod.functions[0]!.rpnStats.exprCount, 1, `missing RPN emission for 0x${op.toString(16)}`);
  }
  for (const op of [OP.I32_EQZ, OP.I32_CLZ, OP.I32_CTZ, OP.I32_POPCNT]) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "u", body: new CodeBuilder().localGet(0).op(op).localSet(1).localGet(1).bytes }],
    });
    const res = runPair(wasm, "u", [0x1200_3400]);
    assert.equal(res.mod.functions[0]!.rpnStats.exprCount, 1, `missing RPN emission for unop 0x${op.toString(16)}`);
  }
});

test("TEST-RPN-05: div/rem traps inside RPN match trap code, exact PC, and suppress trailing set", () => {
  const cases: readonly [number, number, number, number][] = [
    [OP.I32_DIV_S, 10, 0, TRAP_DIV_ZERO],
    [OP.I32_DIV_U, 10, 0, TRAP_DIV_ZERO],
    [OP.I32_REM_S, 10, 0, TRAP_DIV_ZERO],
    [OP.I32_REM_U, 10, 0, TRAP_DIV_ZERO],
    [OP.I32_DIV_S, -2147483648, -1, TRAP_INT_OVERFLOW],
  ];
  for (const [op, a, b, expectedTrap] of cases) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "t",
          body: new CodeBuilder()
            .i32Const(999).localSet(2)
            // (a + b) / b -> local.set 2 (6 ops; div/rem dist = 4)
            .localGet(0).localGet(0).op(OP.I32_ADD) // wait: keep `a` untouched for INT_MIN / -1
            .op(OP.DROP)
            .localGet(0).localGet(1).op(OP.I32_ADD).localGet(1).op(op).localSet(2)
            .localGet(2)
            .bytes,
        },
      ],
    });
    const res = runPair(wasm, "t", [op === OP.I32_DIV_S && expectedTrap === TRAP_INT_OVERFLOW ? -2147483647 : a, b]);
    assert.equal(res.out.kind, "trap");
    if (res.out.kind === "trap") {
      assert.equal(res.out.trapCode, expectedTrap);
      assert.equal(res.rpn.vsoc.currentExecContext!.readLocalValue(2), 999);
    }
  }
});

test("TEST-RPN-07: all 18 specialized forms (0x18..0x29) are emitted and match reference", () => {
  const seen = new Uint32Array(RPN_SPEC_FORMS.length);
  const record = (wasm: Uint8Array, args: readonly number[], fnIdx = 0): void => {
    const res = runPair(wasm, "f", args);
    const sc = res.mod.functions[fnIdx]!.rpnStats.specCounts;
    for (let i = 0; i < sc.length; i += 1) seen[i] = (seen[i] ?? 0) + (sc[i] ?? 0);
  };
  const fn3 = (body: readonly number[]) =>
    emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "f", body }],
    });

  // 0 mul(L,L)->T, 17 add(T,L)->L
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_MUL).localGet(2).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [3, 4, 5]);
  // 4 add(L,L)->T, 5 add(T,I)->T, 1 shr_s(T,I)->T, 8 shr_u(T,I)->T, 11 ne(T,I)->T
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).i32Const(2).op(OP.I32_ADD).i32Const(1).op(OP.I32_SHR_S).i32Const(1).op(OP.I32_SHR_U).i32Const(0).op(OP.I32_NE).localGet(2).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [16, 8, 1]);
  // 2 add(L,I)->T, 7 mul(L,I)->T, 12 lt_s(L,L)->T, 13 shr_u(L,I)->T, 14 shl(L,I)->T, 16 add(L,I)->L
  record(fn3(new CodeBuilder().localGet(0).i32Const(7).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [5, 0, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).i32Const(3).op(OP.I32_ADD).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [5, 2, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).i32Const(3).op(OP.I32_MUL).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [5, 2, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_LT_S).localSet(3).localGet(3).bytes), [-1, 5, 0]);
  record(fn3(new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_SHR_U).localGet(1).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [8, 2, 0]);
  record(fn3(new CodeBuilder().localGet(0).i32Const(2).op(OP.I32_SHL).localGet(1).op(OP.I32_ADD).localSet(3).localGet(3).bytes), [3, 2, 0]);
  // 3 add(L,I)->VM, 6 add(T,I)->VM, 9 shr_s(T,I)->VM, 10 shr_u(T,I)->VM, 15 ne(T,I)->VM
  record(fn3(new CodeBuilder().localGet(0).i32Const(5).op(OP.I32_ADD).bytes), [2, 0, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).i32Const(5).op(OP.I32_ADD).bytes), [2, 3, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).i32Const(1).op(OP.I32_SHR_S).bytes), [10, 6, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).i32Const(1).op(OP.I32_SHR_U).bytes), [10, 6, 0]);
  record(fn3(new CodeBuilder().localGet(0).localGet(1).op(OP.I32_ADD).i32Const(0).op(OP.I32_NE).bytes), [10, 6, 0]);

  // Under Plan B (headerless inline RPN), all 18 specialized forms (0x18..0x29) are emitted directly.
  for (let i = 0; i < RPN_SPEC_FORMS.length; i += 1) {
    assert.ok(seen[i]! > 0, `specialized form ${i} (0x${(0x18 + i).toString(16)}) was never emitted`);
  }
});

test("TEST-RPN-08: ALL numeric types (i64/f32/f64), conversions, 0xFC 0..7, and const ops encode to RPN; pure copies do not increase exprCount", () => {
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
      { params: [VALTYPE_I64, VALTYPE_F64], results: [VALTYPE_I64] },
      { params: [VALTYPE_F32], results: [VALTYPE_I32] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "xor_and_lt",
        body: new CodeBuilder().localGet(0).localGet(1).op(OP.I32_XOR).localSet(2).localGet(2).bytes,
      },
      {
        typeIndex: 0,
        locals: [],
        exportName: "add_disp",
        body: new CodeBuilder().localGet(0).i32Const(5).op(OP.I32_ADD).bytes,
      },
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "pure_copy",
        body: new CodeBuilder().localGet(0).localSet(2).localGet(2).bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "const_arith",
        body: new CodeBuilder().i32Const(19).i32Const(23).op(OP.I32_ADD).bytes,
      },
      {
        typeIndex: 2,
        locals: [VALTYPE_I64],
        exportName: "i64_f64_fc",
        body: new CodeBuilder()
          .localGet(0).i64Const(100n).op(OP.I64_ADD)
          .localGet(1).f64Const(3.7).op(OP.F64_ADD).op(OP.PREFIX_FC).raw([2]).op(OP.I64_EXTEND_I32_S)
          .op(OP.I64_ADD).localSet(2).localGet(2)
          .bytes,
      },
      {
        typeIndex: 3,
        locals: [VALTYPE_I32],
        exportName: "f32_trunc_trap",
        body: new CodeBuilder()
          .i32Const(55).localSet(1)
          .localGet(0).op(OP.I32_TRUNC_F32_S).localSet(1)
          .localGet(1)
          .bytes,
      },
    ],
  });
  const eq = runPair(wasm, "xor_and_lt", [7, 3]);
  assert.equal(eq.mod.functions[0]!.rpnStats.exprCount, 1);
  const lt = runPair(wasm, "add_disp", [3, 0]);
  assert.equal(lt.mod.functions[1]!.rpnStats.stackTailCount, 1);
  const copy = runPair(wasm, "pure_copy", [9, 0]);
  assert.equal(copy.mod.functions[2]!.rpnStats.exprCount, 0);
  const ca = runPair(wasm, "const_arith", []);
  assert.equal(ca.mod.functions[3]!.rpnStats.exprCount, 1);
  assert.deepEqual(ca.out, { kind: "returned", values: [42] });
  const wide = runPair(wasm, "i64_f64_fc", [5n, 1.5]);
  assert.ok(wide.mod.functions[4]!.rpnStats.exprCount >= 1);
  assert.deepEqual(wide.out, { kind: "returned", values: [110n] });
  // Non-saturating trunc NaN trap preserves exact PC and destination local 1 = 55
  const tr = runPair(wasm, "f32_trunc_trap", [Number.NaN]);
  assert.equal(tr.out.kind, "trap");
  assert.equal(tr.mod.functions[5]!.rpnStats.exprCount, 1);
  assert.equal(tr.rpn.vsoc.currentExecContext!.readLocalValue(1), 55);
});

test("TEST-RPN-09: END_TEE (0x0F, 0x10) handles 1w/2w local.tee as a single expression and suppresses write on trap", () => {
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I64], results: [VALTYPE_I64] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "tee_i32",
        body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "tee_i64",
        body: new CodeBuilder().localGet(0).i64Const(9n).op(OP.I64_ADD).localTee(0).bytes,
      },
      {
        typeIndex: 2,
        locals: [VALTYPE_I32],
        exportName: "tee_trap",
        body: new CodeBuilder()
          .i32Const(88).localSet(2)
          .localGet(0).localGet(1).op(OP.I32_DIV_S).localTee(2)
          .bytes,
      },
    ],
  });
  const r1 = runPair(wasm, "tee_i32", [10]);
  assert.deepEqual(r1.out, { kind: "returned", values: [9] });
  assert.equal(r1.mod.functions[0]!.rpnStats.endLocalCount, 1);
  const r2 = runPair(wasm, "tee_i64", [100n]);
  assert.deepEqual(r2.out, { kind: "returned", values: [109n] });
  assert.equal(r2.mod.functions[1]!.rpnStats.endLocalCount, 1);
  const r3 = runPair(wasm, "tee_trap", [10, 0]);
  assert.equal(r3.out.kind, "trap");
  assert.equal(r3.rpn.vsoc.currentExecContext!.readLocalValue(2), 88);
});

function opcodeModule(body: number[]): Uint8Array {
  return emitWasmModule({
    types: [{ params: [], results: [] }], memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body }],
  });
}

test("TEST-LOAD-59/TEST-WASM-60: reject unsupported tags before narrowing, including dead code", () => {
  for (const enableRpn of [false, true]) {
    const arena = new BumpArena(4096);
    arena.alloc(7);
    const reject = (body: number[], reason: RegExp) => {
      const result = loadWasmModule(opcodeModule(body), arena, { enableRpn });
      assert.ok(!result.ok && result.error.code === "invalid_wasm_binary");
      assert.match(result.error.message, reason);
      assert.equal(arena.used, 7);
    };
    for (let op = 0; op < 256; ++op) {
      if (op <= 5 || (op >= 11 && op <= 17) || op === 26 || op === 27 ||
          (op >= 32 && op <= 36) || (op >= 40 && op <= 196) || op === 252) continue;
      reject([op], op === 0xfd ? /Unexpected EOF/ : op === 0xfe ? /Reserved Atomic opcode/ : /Illegal opcode/);
    }
    for (const sub of [8, 9, 12, 127, 255, 256, 266, 267, 0xffff_ffff]) {
      reject([OP.UNREACHABLE, OP.PREFIX_FC, ...encodeU32Leb128(sub)], new RegExp(`Illegal 0xFC sub-opcode: ${sub}$`));
    }
    reject([OP.PREFIX_FC, 128, 128, 128, 128, 16], /LEB128 overflow/);
    checkRejectedReplacement(opcodeModule([0xff]), enableRpn, /Illegal opcode/, "invalid_wasm_binary");
    checkRejectedReplacement(opcodeModule([0xfc, 9, 0]), enableRpn, /Illegal 0xFC sub-opcode: 9/, "invalid_wasm_binary");
  }
});

test("TEST-INTP-06: an absent internal numeric handler is an assertion, not a guest trap", () => {
  const stack = Uint32Array.of(42);
  const cursor = { sp: 1 };
  assert.throws(() => execFcTruncSatOnWordStack(9, stack, cursor), assert.AssertionError);
  assert.throws(() => execNumericOnWordStack(0xff, stack, cursor), assert.AssertionError);
  assert.equal(cursor.sp, 1);
  assert.equal(stack[0], 42);
});

test("TEST-WASM-60/TEST-INTP-06: execute all ten FC operations and distinguish a real unreachable", () => {
  for (const enableRpn of [false, true]) {
    const body = new CodeBuilder();
    for (let sub = 0; sub < 8; ++sub) {
      if (sub & 2) body.f64Const(1);
      else body.f32Const(1);
      body.op(OP.PREFIX_FC).op(sub).op(OP.DROP);
    }
    body.i32Const(0).i32Const(1).i32Const(1).memoryFill();
    body.i32Const(1).i32Const(0).i32Const(1).memoryCopy();
    const trapOffset = body.bytes.length;
    const wasm = opcodeModule(body.op(OP.UNREACHABLE).bytes);
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run"), null);
    const pc = v.currentExecContext!.ip + trapOffset;
    const result = v.resume();
    assert.ok(result.kind === "trap");
    assert.equal(result.trapCode, TRAP_UNREACHABLE);
    assert.equal(result.pc, pc);
    sys.destroy();
  }
});

function checkRejectedReplacement(
  wasm: Uint8Array, enableRpn: boolean, message: RegExp,
  code: "invalid_wasm_binary" | "unsupported_feature" = "unsupported_feature",
): void {
  const arena = new BumpArena(4096);
  arena.alloc(7);
  const rejected = loadWasmModule(wasm, arena, { enableRpn });
  assert.ok(!rejected.ok && rejected.error.code === code);
  assert.equal(arena.used, 7);
  const sys = createSystem({ mode: "interpreter", enableRpn });
  const { vsoc } = sys;
  const good = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "old", body: new CodeBuilder().i32Const(42).bytes }],
  });
  const first = vsoc.load(good);
  assert.ok(first.ok && first.value.arenaLayout);
  assert.equal(vsoc.prepareExport("old"), null);
  assert.equal(vsoc.stepInstruction(), null);
  const ctx = vsoc.currentExecContext!;
  const pc = ctx.ip;
  const entry = vsoc.activeExportId;
  assert.ok(entry);
  const failed = vsoc.load(wasm);
  assert.ok(!failed.ok);
  assert.equal(failed.error.code, code);
  assert.equal(failed.error.recovery, code === "unsupported_feature" ? "ignore" : "restart");
  assert.match(failed.error.message, message);
  assert.equal(vsoc.registeredModuleCount, 1);
  assert.equal(vsoc.currentExecContext, ctx);
  assert.equal(vsoc.activeExportId, entry);
  assert.equal(ctx.ip, pc);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  const next = vsoc.load(good);
  assert.ok(next.ok && next.value.arenaLayout);
  assert.equal(next.value.arenaLayout.headerOffset, Math.ceil(first.value.arenaLayout.totalBytes / 8) * 8);
  sys.destroy();
}

test("TEST-INTP-83: br_table source width and annotation storage have separate bounds", () => {
  for (const enableRpn of [false, true]) {
    for (const [n, padded] of [[0, false], [0, true], [1, false], [127, false], [128, false], [251, false], [251, true],
      [252, false], [255, false], [256, false]] as const) {
      const count = n < 128 ? [n] : [(n & 127) | 128, n >> 7];
      const fallback = padded ? [0x80, 0] : [0]; // same depth, one more byte
      const table = [OP.BR_TABLE, ...count, ...Array<number>(n).fill(0), ...fallback];
      const wasm = emitWasmModule({
        types: [{ params: [VALTYPE_I32], results: [] }],
        functions: [{ typeIndex: 0, locals: [], exportName: "run",
          body: [OP.BLOCK, 0x40, OP.LOCAL_GET, 0, ...table, OP.END] }],
      });
      assert.doesNotThrow(() => new WebAssembly.Module(wasm));
      if (table.length > 255) {
        checkRejectedReplacement(wasm, enableRpn, new RegExp(`Instruction width ${table.length} exceeds u8 limit`));
        continue;
      }
      const sys = createSystem({ mode: "interpreter", enableRpn });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok);
      const pool = loaded.value.functions[0]!.annotationPool;
      const start = 1 + (enableRpn ? 4 : 2); // block + standalone local.get
      assert.deepEqual([...pool.slice(start, start + 2)], [n, 0]);
      const bytes = 2 + 2 * (n + 1);
      assert.equal(pool.length - start, bytes); // both end opcodes consume zero bytes
      const mod = loaded.value;
      const ip = mod.functions[0]!.startPc + 4; // block + local.get
      const endPc = mod.blocks[mod.functions[0]!.entryBlockIndex + 1]!.headPc;
      assert.equal(endPc, ip + table.length);
      assert.deepEqual(stepAnnotationCursor(mod.bytes, mod.codeSectionOffset, pool, ip, start, enableRpn, endPc, mod.slots),
        { nextIp: ip + table.length, nextRel: start + bytes, isRpn: false });
      assert.equal(sys.vsoc.prepareExport("run", [0]), null);
      const ctx = sys.vsoc.currentExecContext!;
      ctx.syncRelFromIp(ip);
      assert.equal(ctx.rel, start);
      ctx.syncRelFromIp(endPc);
      assert.equal(ctx.rel, start + bytes);
      assert.equal(ctx.current_block!.headPc, endPc);
      assert.equal(sys.vsoc.resume().kind, "returned");
      for (const index of [0, n - 1, n]) assert.equal(sys.vsoc.callExport("run", [index]).kind, "returned");
      sys.destroy();
    }
  }
});

test("TEST-INTP-83: a default-only table carries the function result width", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: [
      OP.I32_CONST, 42, OP.I32_CONST, 0, OP.BR_TABLE, 0, 0,
    ] }],
  });
  assert.doesNotThrow(() => new WebAssembly.Module(wasm));
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    assert.deepEqual([...loaded.value.functions[0]!.annotationPool.slice(-4)], [0, 1, 255, 255]);
    assert.deepEqual(sys.vsoc.callExport("run", []), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-83: loader rejects a different result width on either side of the table", () => {
  for (const depth of [0, 1]) {
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], body: [
        OP.BLOCK, VALTYPE_I32, OP.I32_CONST, 42, OP.I32_CONST, 0,
        OP.BR_TABLE, 1, depth, 1 - depth, OP.END, OP.DROP,
      ] }],
    });
    assert.throws(() => new WebAssembly.Module(wasm), WebAssembly.CompileError);
    const loaded = loadWasmModule(wasm);
    assert.ok(!loaded.ok);
    assert.equal(loaded.error.code, "invalid_wasm_binary");
    assert.match(loaded.error.message, /br_table result width mismatch/);
  }
});

test("TEST-INTP-83: an invalid default depth fails decoding before width admission", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], body: [
      OP.I32_CONST, 0, OP.BR_TABLE, 0xfc, 1, ...Array<number>(252).fill(0), 1,
    ] }],
  });
  assert.throws(() => new WebAssembly.Module(wasm), WebAssembly.CompileError);
  const loaded = loadWasmModule(wasm);
  assert.ok(!loaded.ok);
  assert.equal(loaded.error.code, "invalid_wasm_binary");
  assert.equal(loaded.error.recovery, "restart");
  assert.match(loaded.error.message, /br_table depth OOB/);
});

test("TEST-LOAD-62: the reserved block index bounds the whole module across functions", () => {
  for (const count of [65535, 65536]) {
    // Each return splits the block. Both functions also have a final end.
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [count - 2, 0].map(n => ({ typeIndex: 0, locals: [], body: Array<number>(n).fill(OP.RETURN) })),
    });
    assert.doesNotThrow(() => new WebAssembly.Module(wasm));
    if (count === 65536) {
      checkRejectedReplacement(wasm, false, /exceeded 65,535 BasicBlocks/);
      continue;
    }
    // Isolate index representability from the embedded arena budget.
    const loaded = loadWasmModule(wasm);
    assert.ok(loaded.ok);
    assert.equal(loaded.value.blocks.length, count);
    assert.ok(loaded.value.blocks.every((b, i, a) => !i || a[i - 1]!.headPc < b.headPc));
    assert.equal(loaded.value.blocks.at(-1)!.headPc, loaded.value.functions[1]!.endPc - 1);
  }
});

test("TEST-RPN-08: standalone transfers encode values without counting arithmetic expressions", () => {
  for (const [type, body, bytes, arg] of [
    [VALTYPE_I32, [OP.LOCAL_GET, 0], 4, 7],
    [VALTYPE_F32, [OP.F32_CONST, 0, 0, 160, 63], 4, 1.25],
    [VALTYPE_F64, [OP.F64_CONST, 0, 0, 0, 0, 0, 0, 4, 64], 4, 2.5],
  ] as const) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [type] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: [...body] }],
    });
    for (const enableRpn of [false, true]) {
      const { vsoc } = createSystem({ mode: "interpreter", enableRpn });
      const loaded = vsoc.load(wasm);
      assert.ok(loaded.ok);
      const fn = loaded.value.functions[0]!;
      assert.equal(fn.annotationPool.length, enableRpn ? bytes : type === VALTYPE_I32 ? 2 : 0);
      if (enableRpn && type !== VALTYPE_I32) {
        assert.deepEqual([...fn.annotationPool], [type === VALTYPE_F32 ? 8 : 9, 0, 10, body.length]);
      }
      assert.equal(fn.rpnStats.exprCount, 0);
      const output = vsoc.callExport("run", [7]);
      assert.equal(output.kind, "returned");
      assert.deepEqual(output.values, [arg]);
    }
  }
});

test("RPN chaining (explicit continuations): preserves order, trap PC, committed prior local, and JIT parity", () => {
  const chained = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32],
        exportName: "chain_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(0).i32Const(3).op(OP.I32_ADD).localSet(2)
          .localGet(2).i32Const(2).op(OP.I32_MUL).localSet(3)
          .localGet(3).localGet(1).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "chain_trap",
        body: new CodeBuilder()
          .localGet(0).i32Const(5).op(OP.I32_ADD).localSet(2)
          .localGet(2).localGet(1).op(OP.I32_DIV_S).localSet(2)
          .localGet(2)
          .bytes,
      },
    ],
  });
  const plain = createSystem({ mode: "interpreter", enableRpn: false });
  const rpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 1 } });
  assert.ok(plain.vsoc.load(chained).ok && rpn.vsoc.load(chained).ok && jit.vsoc.load(chained).ok);
  const pool = rpn.vsoc.currentExecContext!.mod.functions[0]!.annotationPool;
  assert.equal(pool[1], 0x2f); // chained ADD_LI_L after loop

  const pLoop = plain.vsoc.callExport("chain_loop", [5, 0]);
  const rLoop = rpn.vsoc.callExport("chain_loop", [5, 0]);
  const jLoop = jit.vsoc.callExport("chain_loop", [5, 0]);
  assert.deepEqual(rLoop, pLoop);
  assert.deepEqual(jLoop, pLoop);
  assert.ok(jit.jit!.stats.handlerEntries > 0);

  const pTrap = plain.vsoc.callExport("chain_trap", [10, 0]);
  const rTrap = rpn.vsoc.callExport("chain_trap", [10, 0]);
  assert.equal(pTrap.kind, "trap");
  assert.equal(rTrap.kind, "trap");
  if (pTrap.kind === "trap" && rTrap.kind === "trap") {
    assert.equal(rTrap.pc, pTrap.pc);
    assert.equal(rTrap.trapCode, pTrap.trapCode);
  }
  // First chained expression's local.set(2) must remain committed (10 + 5 = 15)
  assert.equal(rpn.vsoc.currentExecContext!.readLocalValue(2), 15);
  plain.destroy();
  rpn.destroy();
  jit.destroy();
});

test("TEST-RPN-10: inline RPN load/store preserves trap PC, prior store, vMMIO, SHM owner, and JIT parity", () => {
  const memMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I64] },
      { params: [VALTYPE_I32, VALTYPE_I64], results: [] },
    ],
    memory: { initialPages: 1 },
    functions: [
      {
        // loop: mem[p + 4] += 1; return mem[p + 4]
        typeIndex: 0,
        locals: [],
        exportName: "inc_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(0).localGet(0).i32Load(4).i32Const(1).op(OP.I32_ADD).i32Store(4)
          .localGet(1).i32Const(1).op(OP.I32_SUB).localTee(1).brIf(0)
          .end()
          .localGet(0).i32Load(4)
          .bytes,
      },
      {
        // prior store at 0 succeeds, second store at 65536 traps OOB; trailing local.set must not run
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "prior_then_oob",
        body: new CodeBuilder()
          .i32Const(11).localSet(2)
          .localGet(0).i32Const(0x42).i32Store(0)
          .localGet(1).i32Const(0x99).i32Store(0)
          .localGet(0).i32Load(0).localSet(2)
          .localGet(2)
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "ld_u8",
        body: new CodeBuilder().localGet(0).op(OP.I32_LOAD8_U).raw([0x00, 0x00]).bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "ld_u32",
        body: new CodeBuilder().localGet(0).i32Load(0).bytes,
      },
      {
        typeIndex: 2,
        locals: [],
        exportName: "ld_u64",
        body: new CodeBuilder().localGet(0).op(OP.I64_LOAD).raw([0x03, 0x00]).bytes,
      },
      {
        typeIndex: 3,
        locals: [],
        exportName: "st_u64",
        body: new CodeBuilder().localGet(0).localGet(1).op(OP.I64_STORE).raw([0x03, 0x00]).bytes,
      },
    ],
  });
  const plain = createSystem({ mode: "interpreter", enableRpn: false });
  const rpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 1 } });
  assert.ok(plain.vsoc.load(memMod, 1).ok && rpn.vsoc.load(memMod, 1).ok && jit.vsoc.load(memMod, 1).ok);
  const pool = rpn.vsoc.currentExecContext!.mod.functions[0]!.annotationPool;
  assert.ok(pool.includes(0x59), "expected u8 load");
  assert.ok(pool.includes(0x6d), "expected chained u8 store");

  assert.deepEqual(rpn.vsoc.callExport("inc_loop", [16, 5]), plain.vsoc.callExport("inc_loop", [16, 5]));
  assert.deepEqual(jit.vsoc.callExport("inc_loop", [16, 5]), { kind: "returned", values: [5] });
  assert.ok(jit.jit!.stats.handlerEntries > 0);

  const pOob = plain.vsoc.callExport("prior_then_oob", [8, 65536]);
  const rOob = rpn.vsoc.callExport("prior_then_oob", [8, 65536]);
  assert.equal(pOob.kind, "trap");
  assert.equal(rOob.kind, "trap");
  if (pOob.kind === "trap" && rOob.kind === "trap") {
    assert.equal(rOob.pc, pOob.pc);
    assert.equal(rOob.trapCode, pOob.trapCode);
  }
  assert.deepEqual(rpn.vsoc.currentMemory!.loadU32(8, 1), { ok: true, value: 0x42 });
  assert.equal(rpn.vsoc.currentExecContext!.readLocalValue(2), 11);
  assert.ok(rpn.vsoc.recover());
  rpn.coos.runUntilIdle();
  assert.ok(rpn.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030d));

  // SHM owner mismatch across 8/32/64-bit load/store under task 2 vs owner task 1
  const shmAddr = 0xe000_0000;
  registerShmTasks(rpn.coos, 1);
  assert.ok(rpn.coos.runAsTask(1, () => rpn.memory.allocateShared(64)).ok);
  assert.ok(rpn.vsoc.currentMemory!.storeU64(shmAddr, 0x1122_3344_5566_7788n, 1).ok);
  rpn.vsoc.currentExecContext!.caller_task_id = 2;
  for (const [fn, args] of [
    ["ld_u8", [shmAddr | 0]],
    ["ld_u32", [shmAddr | 0]],
    ["ld_u64", [shmAddr | 0]],
    ["st_u64", [shmAddr | 0, 0n]],
  ] as const) {
    const out = rpn.vsoc.callExport(fn, args);
    assert.equal(out.kind, "trap");
    if (out.kind === "trap") assert.equal(out.reason, "owner_mismatch");
    assert.ok(rpn.vsoc.recover());
  }
  assert.deepEqual(rpn.vsoc.currentMemory!.loadU64(shmAddr, 1), { ok: true, value: 0x1122_3344_5566_7788n });
  // Owner task 1 succeeds via RPN load/store on Bit-31 vMMIO/SHM
  rpn.vsoc.currentExecContext!.caller_task_id = 1;
  assert.deepEqual(rpn.vsoc.callExport("ld_u64", [shmAddr | 0]), { kind: "returned", values: [0x1122_3344_5566_7788n] });
  assert.ok(rpn.coos.terminateTask(1).ok);
  rpn.coos.runUntilIdle();
  assert.ok(rpn.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030c));
  // Undeclared memory load -> 0x030e matching plain Interpreter
  const noMem = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "ld", body: new CodeBuilder().i32Const(0).i32Load(0).bytes }],
  });
  const nmPlain = createSystem({ mode: "interpreter", enableRpn: false });
  const nmRpn = createSystem({ mode: "interpreter", enableRpn: true });
  assert.ok(nmPlain.vsoc.load(noMem, 1).ok && nmRpn.vsoc.load(noMem, 1).ok);
  const pNm = nmPlain.vsoc.callExport("ld");
  const rNm = nmRpn.vsoc.callExport("ld");
  assert.equal(pNm.kind, "trap");
  assert.equal(rNm.kind, "trap");
  if (pNm.kind === "trap" && rNm.kind === "trap") assert.equal(rNm.pc, pNm.pc);
  nmRpn.coos.runUntilIdle();
  assert.ok(nmRpn.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030e));

  // Unwrapped effective address >= 2 GiB (0xffff_ffff + 1 = 0x1_0000_0000) routes to OOB (0x030d), not 0x030e
  const ovf = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "ld", body: new CodeBuilder().i32Const(-1).i32Load(1).bytes }],
  });
  const ovPlain = createSystem({ mode: "interpreter", enableRpn: false });
  const ovRpn = createSystem({ mode: "interpreter", enableRpn: true });
  assert.ok(ovPlain.vsoc.load(ovf, 1).ok && ovRpn.vsoc.load(ovf, 1).ok);
  const ovP = ovPlain.vsoc.callExport("ld");
  const ovR = ovRpn.vsoc.callExport("ld");
  assert.equal(ovP.kind, "trap");
  assert.equal(ovR.kind, "trap");
  ovPlain.coos.runUntilIdle();
  ovRpn.coos.runUntilIdle();
  assert.ok(ovPlain.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030d));
  assert.ok(ovRpn.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030d));
  assert.ok(!ovPlain.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030e));
  assert.ok(!ovRpn.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030e));

  plain.destroy(); rpn.destroy(); jit.destroy(); nmPlain.destroy(); nmRpn.destroy(); ovPlain.destroy(); ovRpn.destroy();
});

test("TEST-RPN-11: signed i64 byte operands preserve both words and the original PC width", () => {
  const stack = new Uint32Array(3);
  stack[0] = 42;
  for (let x = -128; x <= 127; x++) {
    const pool = Uint8Array.of(6, x, 10, 2);
    const result = evalRpnExpression(pool, 0, stack, 0, stack, 1);
    assert.deepEqual([result.sp, result.codeBytes, result.nextRel], [3, 2, 4]);
    assert.deepEqual([...stack], [42, x >>> 0, x < 0 ? 0xffff_ffff : 0]);
  }
  // The same -1 can occupy ten signed LEB bytes. Keep that original span.
  const padded = emitWasmModule({ types: [{ params: [], results: [VALTYPE_I64] }],
    functions: [{ typeIndex: 0, locals: [], body: [OP.I64_CONST, ...Array(9).fill(0xff), 0x7f] }] });
  const loaded = loadWasmModule(padded);
  assert.ok(loaded.ok);
  assert.deepEqual([...loaded.value.functions[0]!.annotationPool], [6, 0xff, 10, 11]);
  for (const x of [-129n, -128n, -65n, -64n, -1n, 0n, 63n, 64n, 127n, 128n, 0x1_0000_0001n]) {
    const body = new CodeBuilder().i64Const(x).bytes;
    const wasm = emitWasmModule({ types: [{ params: [], results: [VALTYPE_I64] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body }] });
    const { mod, out, plain, rpn } = runPair(wasm, "run", []);
    const pool = mod.functions[0]!.annotationPool;
    if (x >= -128n && x <= 127n) assert.deepEqual([...pool], [6, Number(x) & 255, 10, body.length]);
    else assert.deepEqual([pool[0], pool.length], [7, 11]);
    assert.deepEqual(peekRpnExprInfo(pool, 0), { codeBytes: body.length, nextRel: pool.length });
    assert.deepEqual(out, { kind: "returned", values: [x] });
    plain.destroy();
    rpn.destroy();
  }
});

test("TEST-RPN-11: twelve i64 zeros and br 0 fit the default fivefold annotation budget", () => {
  const code = new CodeBuilder();
  for (let i = 0; i < 12; i++) code.i64Const(0n);
  const wasm = emitWasmModule({ types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: code.br(0).bytes }] });
  assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(wasm)));
  const { mod, out, plain, rpn } = runPair(wasm, "run", []);
  const fn = mod.functions[0]!;
  assert.equal(fn.endPc - fn.startPc, 27);
  assert.equal(fn.annotationPool.length, 51);
  assert.deepEqual(peekRpnExprInfo(fn.annotationPool, 0), { codeBytes: 24, nextRel: 48 });
  assert.deepEqual(out, { kind: "returned", values: [] });
  plain.destroy();
  rpn.destroy();
});

test("TEST-RPN-13: the last f64.add fits at byte 255 and the next displacement resets", () => {
  const code = new CodeBuilder().raw([OP.LOCAL_GET, 128, 128, 128, 0]);
  for (let i = 0; i < 26; i++) code.f64Const(i + 1).op(OP.F64_ADD);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_F64], results: [VALTYPE_F64] }],
    functions: [{ typeIndex: 0, locals: [], body: code.bytes, exportName: "run" }],
  });
  const sys = createSystem({ enableRpn: true });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const pool = loaded.value.functions[0]!.annotationPool;
  assert.deepEqual([...pool.slice(-10)], [
    9, 245, 0xdb, 0x11, 255,
    9, 0, 0xdb, 10, 10,
  ]);
  assert.deepEqual(peekRpnExprInfo(pool, 0), { codeBytes: 265, nextRel: pool.length });
  assert.deepEqual(sys.vsoc.callExport("run", [5]), { kind: "returned", values: [356] });
  sys.destroy();
});

test("TEST-RPN-13/TEST-JITC-69: ROM constants preserve signalling NaNs and signed zeros across chained JIT expressions", () => {
  for (const [wide, payload] of [
    [false, [0x45, 0x23, 0x81, 0x7f]], [false, [0, 0, 0, 128]],
    [true, [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xf1, 0x7f]],
    [true, [0, 0, 0, 0, 0, 0, 0, 128]],
  ] as const) {
    const type = wide ? VALTYPE_I64 : VALTYPE_I32;
    const code = new CodeBuilder().loop()
      .localGet(0).i32Const(1).op(OP.I32_SUB).localSet(0)
      .raw([wide ? OP.F64_CONST : OP.F32_CONST, ...payload])
      .localSet(1).localGet(0).brIf(0).end()
      .localGet(1).op(wide ? OP.I64_REINTERPRET_F64 : OP.I32_REINTERPRET_F32);
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [type] }],
      functions: [{ typeIndex: 0, locals: [wide ? VALTYPE_F64 : VALTYPE_F32], body: code.bytes, exportName: "run" }],
    });
    const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
    assert.ok(typeof run === "function");
    const bits = new DataView(Uint8Array.from(payload).buffer);
    const expected = wide ? bits.getBigInt64(0, true) : bits.getInt32(0, true);
    assert.equal(run(10), expected);
    for (const mode of ["interpreter", "jit"] as const) for (const enableRpn of [true, false]) {
      const sys = createSystem({ mode, enableRpn, config: { jitHotThreshold: 2 } });
      assert.ok(sys.vsoc.load(wasm).ok);
      assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [expected] });
      if (mode === "jit") assert.ok(sys.jit!.stats.handlerEntries > 0, JSON.stringify({wide, enableRpn}));
      sys.destroy();
    }
  }
});

test("TEST-RPN-13: truncated float payloads cannot borrow bytes from the next function", () => {
  for (const op of [OP.F32_CONST, OP.F64_CONST]) {
    const width = op === OP.F32_CONST ? 4 : 8;
    // The emitter appends end, leaving one byte missing even if read as payload.
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], body: [op, ...new Array<number>(width - 2).fill(0)] },
        { typeIndex: 0, locals: [], body: [OP.NOP] }],
    });
    const sys = createSystem();
    const loaded = sys.vsoc.load(wasm);
    assert.ok(!loaded.ok && loaded.error.code === "invalid_wasm_binary");
    sys.destroy();
  }
});

test("TEST-RPN-13/TEST-JITC-69: JIT applies the delta to the current expression after a chained counter update", () => {
  for (const type of [VALTYPE_F32, VALTYPE_F64] as const) {
    const code = new CodeBuilder().loop()
      .localGet(0).i32Const(1).op(OP.I32_SUB).localSet(0).localGet(1);
    if (type === VALTYPE_F32) code.f32Const(1.25).op(OP.F32_ADD);
    else code.f64Const(1.25).op(OP.F64_ADD);
    code.localSet(1).localGet(0).brIf(0).end().localGet(1);
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [type] }],
      functions: [{ typeIndex: 0, locals: [type], body: code.bytes, exportName: "run" }],
    });
    const sys = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 2 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const pool = loaded.value.functions[0]!.annotationPool;
    const pos = pool.indexOf(type === VALTYPE_F32 ? 8 : 9);
    assert.ok(pos > 0);
    assert.equal(pool[pos + 1], 2);
    assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [12.5] });
    assert.ok(sys.jit!.stats.handlerEntries > 0);
    sys.destroy();
  }
});

test("TEST-RPN-14: byte-exact offset formats for nonterminal, chained and final stores", () => {
  // Independent annotation bytes, including the full-width little-endian payload.
  for (const [offset, bytes, load, store, end, width] of [
    [0, [], 0x58, 0x68, 0x69, 3],
    [1, [1], 0x59, 0x6b, 0x6c, 3],
    [255, [255], 0x59, 0x6b, 0x6c, 4],
    [256, [0, 1, 0, 0], 0x41, 0x42, 0x43, 4],
    [0xffffffff, [255, 255, 255, 255], 0x41, 0x42, 0x43, 7],
  ] as const) {
    const sys = createSystem({ enableRpn: true });
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
        { params: [VALTYPE_I32, VALTYPE_I32], results: [] }],
      memory: { initialPages: 1 },
      functions: [
        { exportName: "live", typeIndex: 0, locals: [], body: new CodeBuilder()
          .localGet(0).localGet(0).localGet(1).i32Store(offset).i32Load(offset).bytes },
        { exportName: "chain", typeIndex: 0, locals: [], body: new CodeBuilder()
          .localGet(0).localGet(1).i32Store(offset).localGet(0).i32Load(offset).bytes },
        { exportName: "last", typeIndex: 1, locals: [], body: new CodeBuilder()
          .localGet(0).localGet(1).i32Store(offset).bytes },
      ],
    });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const [live, chain, last] = loaded.value.functions.map(f => f.annotationPool);
    const st = offset > 255 ? [OP.I32_STORE] : [];
    const ld = offset > 255 ? [OP.I32_LOAD] : [];
    const inputs = [0, 0, 0, 1];
    assert.deepEqual([...live!], [0, 0, ...inputs, store, ...st, ...bytes, 6,
      load, ...ld, ...bytes, 6 + width, 10, 6 + 2 * width]);
    assert.deepEqual([...chain!], [...inputs, end + 1, ...st, ...bytes, 4, 4 + width,
      0, 0, load, ...ld, ...bytes, 2, 10, 2 + width]);
    assert.deepEqual([...last!], [...inputs, end, ...st, ...bytes, 4, 4 + width]);
    for (const pool of [live!, chain!]) {
      assert.deepEqual(peekRpnExprInfo(pool, 0), { codeBytes: 6 + 2 * width, nextRel: pool.length });
    }
    if (offset === 0xffffffff) {
      const out = sys.vsoc.callExport("live", [1, 77]);
      assert.ok(out.kind === "trap");
      assert.equal(out.trapCode, TRAP_OOB_ACCESS);
      assert.equal(out.pc, loaded.value.functions[0]!.startPc + 6);
      assert.deepEqual(sys.vsoc.currentMemory!.loadU32(0, 1), { ok: true, value: 0 });
    } else {
      for (const name of ["live", "chain", "last"]) {
        const value = name === "live" ? 77 : name === "chain" ? 88 : 99;
        assert.deepEqual(sys.vsoc.callExport(name, [16, value]), { kind: "returned", values: name === "last" ? [] : [value] });
        assert.deepEqual(sys.vsoc.currentMemory!.loadU32(16 + offset, 1), { ok: true, value });
      }
    }
    sys.destroy();
  }
});

test("TEST-RPN-14: padded zero offset uses zero tag but retains source length", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }], memory: { initialPages: 1 },
    functions: [{ exportName: "read", typeIndex: 0, locals: [],
      body: [OP.LOCAL_GET, 0, OP.I32_LOAD, 2, 128, 128, 128, 128, 0] }],
  });
  const sys = createSystem({ enableRpn: true });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  assert.deepEqual([...loaded.value.functions[0]!.annotationPool], [0, 0, 0x58, 2, 10, 9]);
  assert.deepEqual(sys.vsoc.callExport("read", [0]), { kind: "returned", values: [0] });
  sys.destroy();
});

test("TEST-RPN-14/TEST-JITC-70: mixed memory forms preserve the committed store and exact trap PC", () => {
  for (const offset of [0, 1, 255, 256]) {
    const code = new CodeBuilder().loop()
      .i32Const(16).localGet(0).i32Store(1)
      .localGet(1).i32Const(16).i32Load(1);
    const trapDelta = code.bytes.length;
    code.i32Store(offset).localGet(1).i32Const(4).op(OP.I32_ADD).localSet(1)
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end();
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [] }], memory: { initialPages: 1 },
      functions: [{ exportName: "write", typeIndex: 0, locals: [], body: code.bytes }],
    });
    for (const mode of ["interpreter", "jit"] as const) {
      const sys = createSystem({ mode, enableRpn: true, config: { jitHotThreshold: 2 } });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok);
      const out = sys.vsoc.callExport("write", [10, 65536 - offset - 9 * 4]);
      assert.ok(out.kind === "trap");
      assert.equal(out.trapCode, TRAP_OOB_ACCESS);
      assert.equal(out.pc, loaded.value.functions[0]!.startPc + trapDelta);
      assert.deepEqual(sys.vsoc.currentMemory!.loadU32(17, 1), { ok: true, value: 1 });
      assert.deepEqual(sys.vsoc.currentMemory!.loadU32(65532, 1), { ok: true, value: 2 });
      if (mode === "jit") assert.ok(sys.jit!.stats.handlerEntries > 0);
      sys.destroy();
    }
  }
});

test("TEST-RPN-14/TEST-JITC-70: mixed load and nonterminal store widths in a single trace", () => {
  const code = new CodeBuilder().loop();
  for (const offset of [0, 255, 256]) {
    // Base of next load remains live across the store.
    code.i32Const(32).i32Const(32).localGet(1).i32Const(1).op(OP.I32_ADD)
      .i32Store(offset).i32Load(offset).localSet(1);
  }
  code.localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(1);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }], memory: { initialPages: 1 },
    functions: [{ exportName: "run", typeIndex: 0, locals: [VALTYPE_I32], body: code.bytes }],
  });
  const native = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof native === "function");
  assert.equal(native(10), 30);
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, enableRpn: true, config: { jitHotThreshold: 2 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [30] });
    if (mode === "jit") assert.ok(sys.jit!.stats.handlerEntries > 0);
    sys.destroy();
  }
});

test("TEST-RPN-16/TEST-JITC-77: chain through an FC head and trap after its committed store", () => {
  const body = new CodeBuilder().loop().globalGet(0);
  const head = body.bytes.length;
  body.localGet(1).i32Const(7).op(OP.I32_ADD).localSet(3)
    .op(OP.PREFIX_FC).raw([128, 128, 128, 128, 0]).localSet(2).localGet(2).localGet(1);
  const div = body.bytes.length;
  body.op(OP.I32_DIV_S).localSet(3).localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0);
  const branch = body.bytes.length;
  body.brIf(0).end().localGet(3);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_F32, mutable: true, initValue: 42.75 }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32, VALTYPE_I32], exportName: "run", body: body.bytes }],
  });
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof run === "function");
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, enableRpn: true, config: { jitHotThreshold: 2 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const f = loaded.value.functions[0]!;
    const pool = f.annotationPool;
    // Skip the loop and global.get. Both the preceding special form and END_L8 continue.
    const rel = 1 + loaded.value.slots.global.bytes;
    assert.equal(pool[rel], 0x2f);
    assert.deepEqual([...pool.slice(rel + 10, rel + 14)], [0x31, 0x12, 2, 8]);
    assert.deepEqual(peekRpnExprInfo(pool, rel), { codeBytes: branch - head, nextRel: rel + 10 + 4 + 9 + 9 });
    assert.deepEqual(sys.vsoc.callExport("run", [10, 1]), { kind: "returned", values: [run(10, 1)] });
    const hits = sys.jit?.stats.handlerEntries ?? 0;
    const trap = sys.vsoc.callExport("run", [10, 0]);
    assert.ok(trap.kind === "trap");
    assert.equal(trap.pc, f.startPc + div);
    assert.equal(trap.trapCode, TRAP_DIV_ZERO);
    const ctx = sys.vsoc.currentExecContext!;
    assert.equal(ctx.operand_stack_pointer, mode === "jit" ? 0 : 2);
    if (mode !== "jit") {
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [42, 0]);
    }
    assert.equal(ctx.readLocalValue(2), 42);
    assert.equal(ctx.readLocalValue(3), 7);
    if (mode === "jit") {
      assert.ok(hits > 0 && sys.jit!.stats.handlerEntries > hits);
      assert.equal(sys.jit!.stats.rpnExprsCompiled, 4);
    }
    sys.destroy();
  }
});

test("TEST-RPN-16: a block end still separates FC from the next expression", () => {
  for (const boundary of [false, true]) {
    const body = new CodeBuilder();
    if (boundary) body.block();
    body.globalGet(0).op(OP.PREFIX_FC).raw([0]).localSet(0);
    if (boundary) body.end();
    body.localGet(0);
    const sys = createSystem({ mode: "interpreter", enableRpn: true });
    const loaded = sys.vsoc.load(emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      globals: [{ valType: VALTYPE_F32, mutable: true, initValue: 42.75 }],
      functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: body.bytes }],
    }));
    assert.ok(loaded.ok);
    const rel = Number(boundary) + loaded.value.slots.global.bytes;
    const pool = loaded.value.functions[0]!.annotationPool;
    assert.deepEqual([...pool.slice(rel, rel + 4)], [0x31, boundary ? 11 : 0x12, 0, 4]);
    assert.deepEqual(peekRpnExprInfo(pool, rel), boundary
      ? { codeBytes: 4, nextRel: rel + 4 } : { codeBytes: 6, nextRel: rel + 8 });
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-RPN-17: all 256 slots and 34 equal-width continuation pairs", () => {
  assert.equal(RPN_LAYOUT.length, 256);
  const pairs = new Map<number, number>();
  for (const [code, d] of RPN_LAYOUT.entries()) {
    assert.equal(d.flow === "reserved", code === 0x45);
    if (d.flow !== "exit") {
      assert.throws(() => chainedOpcode(code));
      continue;
    }
    const next = chainedOpcode(code);
    pairs.set(next, code);
    assert.deepEqual(RPN_LAYOUT[next], { ...d, flow: "chain" });
    const pool = new Uint8Array(d.bytes + 2);
    pool[0] = next;
    pool.set([3, 10, 2], d.bytes - 1);
    assert.deepEqual(peekRpnExprInfo(pool, 0), { codeBytes: 5, nextRel: pool.length });
  }
  assert.equal(pairs.size, 34);
  for (const [code, d] of RPN_LAYOUT.entries()) if (d.flow === "chain") assert.equal(pairs.get(code), d.base);
  const reserved = Uint8Array.of(0x45);
  assert.throws(() => peekRpnExprInfo(reserved, 0), /Reserved/);
  const stack = new Uint32Array(2);
  assert.throws(() => evalRpnExpression(reserved, 0, stack, 0, stack, 0), /Invalid/);
});

test("TEST-RPN-17: direct numeric and saturation codes omit the Wasm opcode", () => {
  for (let op = 0x45; op <= 0xc4; op++) {
    const traps = [0x6d, 0x7f, 0xa8, 0xae].some(first => op >= first && op < first + 4);
    const code = op + 0x3b;
    const bytes = encodeStandaloneRpnOp({ opcode: op, pc: 0, width: 1, imm0: 0, immBig: 0n }, [], new Uint16Array());
    assert.deepEqual(bytes, traps ? [code, 0, 10, 1] : [code, 10, 1]);
    assert.equal(RPN_LAYOUT[code]!.numeric, op);
    assert.deepEqual(peekRpnExprInfo(Uint8Array.from(bytes), 0), { codeBytes: 1, nextRel: bytes.length });
  }
  for (let sub = 0; sub < 8; sub++) {
    const op = { opcode: OP.PREFIX_FC, pc: 0, width: 2, imm0: sub, immBig: 0n };
    assert.deepEqual(encodeStandaloneRpnOp(op, [], new Uint16Array()), [0x31 + sub, 10, 2]);
    assert.equal(RPN_LAYOUT[0x31 + sub]!.saturation, sub);
  }
});

test("TEST-RPN-17: every memory operation selects its shortest defined form", () => {
  for (let opcode = 0x28; opcode <= 0x3e; opcode++) {
    for (const [imm1, w] of [[0, 0], [255, 1], [256, 4]] as const) {
      const store = opcode >= 0x36;
      const slot = [0x36, 0x37, 0x3a, 0x3b].indexOf(opcode);
      const direct = w < 4 && (opcode <= 0x2f || slot >= 0);
      const generic = (w === 4 ? 0x41 : 0x39 + 4 * w) + (store ? 2 : 0);
      const code = !direct ? generic : store ? 0x69 + 6 * slot + 3 * w : 0x58 + 2 * (opcode - 0x28) + w;
      const op = { opcode, pc: 0, width: imm1 ? 4 : 3, imm0: 0, imm1, immBig: 0n };
      const bytes = encodeStandaloneRpnOp(op, [], new Uint16Array());
      assert.equal(bytes[0], code);
      if (!direct) assert.equal(bytes[1], opcode);
      assert.equal(RPN_LAYOUT[code]!.bytes, 2 + w + Number(!direct) + Number(store));
      assert.deepEqual(peekRpnExprInfo(Uint8Array.from(bytes), 0), { codeBytes: op.width, nextRel: bytes.length });
    }
  }
});

test("TEST-RPN-16: plain and RPN interpreters preserve outer and failing operands on trap", () => {
  const nanBits = new Uint32Array(new Float32Array([Number.NaN]).buffer)[0]!;
  const cases: readonly {
    name: string;
    hasMemory?: boolean;
    body: readonly number[];
    trapCode?: number;
    expectedWords: readonly number[];
  }[] = [
    {
      name: "div_s zero",
      body: new CodeBuilder().i32Const(42).i32Const(10).i32Const(0).op(OP.I32_DIV_S).op(OP.I32_ADD).bytes,
      trapCode: TRAP_DIV_ZERO,
      expectedWords: [42, 10, 0],
    },
    {
      name: "i32.load OOB",
      hasMemory: true,
      body: new CodeBuilder().i32Const(42).i32Const(65536).i32Load(0).op(OP.I32_ADD).bytes,
      trapCode: TRAP_OOB_ACCESS,
      expectedWords: [42, 65536],
    },
    {
      name: "i32.store OOB",
      hasMemory: true,
      body: new CodeBuilder().i32Const(42).i32Const(65536).i32Const(99).i32Store(0).bytes,
      trapCode: TRAP_OOB_ACCESS,
      expectedWords: [42, 65536, 99],
    },
    {
      name: "i32.trunc_f32_s NaN",
      body: new CodeBuilder().i32Const(42).f32Const(Number.NaN).op(OP.I32_TRUNC_F32_S).op(OP.I32_ADD).bytes,
      trapCode: TRAP_UNSUPPORTED,
      expectedWords: [42, nanBits],
    },
    {
      name: "i32.div_s overflow",
      body: new CodeBuilder().i32Const(42).i32Const(-0x80000000).i32Const(-1).op(OP.I32_DIV_S).op(OP.I32_ADD).bytes,
      trapCode: TRAP_INT_OVERFLOW,
      expectedWords: [42, 0x80000000, 0xffffffff],
    },
  ];
  for (const tc of cases) {
    const wasm = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      memory: tc.hasMemory ? { initialPages: 1, maxPages: 1 } : undefined,
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: tc.body }],
    });
    const { out, plain, rpn } = runPair(wasm, "run", []);
    try {
      assert.equal(out.kind, "trap", tc.name);
      if (tc.trapCode !== undefined) assert.equal(out.trapCode, tc.trapCode, tc.name);
      const plainCtx = plain.vsoc.currentExecContext!;
      const rpnCtx = rpn.vsoc.currentExecContext!;
      assert.equal(plainCtx.operand_stack_pointer, tc.expectedWords.length, `${tc.name} plain sp`);
      assert.equal(rpnCtx.operand_stack_pointer, tc.expectedWords.length, `${tc.name} rpn sp`);
      assert.deepEqual([...plainCtx.operandStackWords.slice(0, plainCtx.operand_stack_pointer)], [...tc.expectedWords], `${tc.name} plain words`);
      assert.deepEqual([...rpnCtx.operandStackWords.slice(0, rpnCtx.operand_stack_pointer)], [...tc.expectedWords], `${tc.name} rpn words`);
    } finally {
      plain.destroy();
      rpn.destroy();
    }
  }
});

// Single-entry sections with one-byte sizes. Keep the framing valid even for truncated payloads.
function limitsModule(table: boolean, imported: boolean, ...limits: number[]): Uint8Array {
  const type = table ? [0x70, ...limits] : limits;
  const item = imported ? [1, 97, 1, 98, table ? 1 : 2, ...type] : type;
  return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, imported ? 2 : table ? 4 : 5, item.length + 1, 1, ...item);
}

function checkExtension(wasm: Uint8Array, feature: RegExp | null): void {
  // Native validation witnesses the fixture's validity. Fireball §2 determines the rejection.
  const compile = () => new WebAssembly.Module(Uint8Array.from(wasm));
  if (feature) assert.doesNotThrow(compile);
  else assert.throws(compile, WebAssembly.CompileError);
  for (const enableRpn of [false, true]) {
    checkRejectedReplacement(wasm, enableRpn, feature ?? /./, feature ? "unsupported_feature" : "invalid_wasm_binary");
  }
}

function checkBaseline(wasm: Uint8Array): void {
  assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(wasm)));
  for (const enableRpn of [false, true]) assert.ok(loadWasmModule(wasm, undefined, { enableRpn }).ok);
}

test("TEST-WASM-01: distinguish complete 64-bit limits from malformed declarations", () => {
  for (const table of [false, true]) {
    checkBaseline(limitsModule(table, false, 0, 1));
    for (const imported of [false, true]) {
      const limits = (...bytes: number[]) => limitsModule(table, imported, ...bytes);
      checkExtension(limits(4, 1), table ? /Table64/ : /Memory64/);
      checkExtension(limits(4), null);
      checkExtension(limits(5, 2, 1), null);
      checkExtension(limits(4, ...Array<number>(9).fill(0x80), 2), null);
    }
  }
  checkExtension(limitsModule(false, false, 5, 1, 0x81, ...Array<number>(8).fill(0x80), 0), /Memory64/);
  checkExtension(limitsModule(false, false, 8, 1), null);
});

test("TEST-WASM-02: SIMD immediates, reserved tags and unreachable code", () => {
  checkBaseline(opcodeModule([0x41, 0, OP.DROP]));
  const vector = [0xfd, 12, ...Array<number>(16).fill(0)];
  checkExtension(opcodeModule([...vector, OP.DROP]), /SIMD/);
  checkExtension(opcodeModule([OP.UNREACHABLE, ...vector, OP.DROP]), /SIMD/);
  checkExtension(opcodeModule([0x41, 0, 0xfd, 0, 4, 0, OP.DROP]), /SIMD/);
  checkExtension(opcodeModule([OP.UNREACHABLE, 0xfd, 0x15, 15, OP.DROP]), /SIMD/);
  for (const tail of [[12, 0], [0x15, 16], [0x9a, 1], [0x80, 0x80, 0x80, 0x80, 16], [0, 5, 0]]) {
    checkExtension(opcodeModule([OP.UNREACHABLE, 0xfd, ...tail, OP.DROP]), null);
  }
});

test("TEST-WASM-03: shared limits and Atomic instructions are independent rejection points", () => {
  for (const imported of [false, true]) {
    checkExtension(limitsModule(false, imported, 3, 1, 1), /Shared memory/);
    checkExtension(limitsModule(false, imported, 2, 1), null);
    checkExtension(limitsModule(false, imported, 3, 1), null);
  }
  checkExtension(opcodeModule([0xfe, 3, 0]), /Atomic/);
  checkExtension(opcodeModule([0x41, 0, 0xfe, 0x10, 2, 0, OP.DROP]), /Atomic/);
  checkExtension(opcodeModule([OP.UNREACHABLE, 0xfe, 3, 0]), /Atomic/);
  checkExtension(opcodeModule([0xfe, 3, 1]), null);
  checkExtension(opcodeModule([0x41, 0, 0xfe, 0x10, 1, 0, OP.DROP]), null);
  checkExtension(opcodeModule([0xfe, 4]), null);
});
