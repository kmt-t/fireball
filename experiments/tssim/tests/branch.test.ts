import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { createSystem } from "../src/composition/create_system.ts";
import { YIELD_REASON } from "../src/tier2_runtime/execution_context.ts";
import { stepAnnotationCursor } from "../src/tier2_runtime/wasm/annotation_codec.ts";
import { ByteCursor } from "../src/tier2_runtime/wasm/leb128.ts";
import { OP, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function nodeRun(wasm: Uint8Array) {
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof run === "function");
  return run;
}

test("TEST-INTP-20/TEST-INTP-21: br retains just the result, and drop/select preserve the live prefix", () => {
  const body = new CodeBuilder().block(VALTYPE_I32).i32Const(10).i32Const(42).br(0).i32Const(99).end();
  const afterResult = 3 + body.bytes.length;
  body.block().i32Const(88).br(0).end().i32Const(99).op(OP.DROP)
    .i32Const(100).i32Const(200).localGet(0).op(OP.SELECT).op(OP.I32_ADD);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  const run = nodeRun(wasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    assert.ok(sys.vsoc.load(wasm).ok);
    for (const [flag, expected] of [[1, 142], [0, 242]] as const) {
      assert.equal(run(flag), expected);
      assert.equal(sys.vsoc.prepareExport("run", [flag]), null);
      const ctx = sys.vsoc.currentExecContext!;
      for (let i = 0; i < 5 && ctx.ip !== afterResult; i++) assert.equal(sys.vsoc.stepInstruction(), null);
      assert.equal(ctx.ip, afterResult);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [42]);
      assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [expected] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-24/25: if takes the successor or the annotated post-end or else block", () => {
  for (const hasElse of [false, true]) for (const bt of [[0x40], [129, 128, 128, 128, 0]]) {
    const body = new CodeBuilder().i32Const(40).localGet(0);
    const ifOffset = body.bytes.length;
    body.op(OP.IF).raw(bt).op(OP.NOP);
    if (hasElse) body.else_();
    else body.end();
    const falseOffset = body.bytes.length;
    if (hasElse) body.i32Const(3).localSet(0).end();
    body.localGet(0).op(OP.I32_ADD);
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }, { params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const run = nodeRun(wasm);
    for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode: "interpreter", enableRpn });
      const v = sys.vsoc;
      const loaded = v.load(wasm);
      assert.ok(loaded.ok);
      for (const flag of [0, -1]) {
        assert.equal(v.prepareExport("run", [flag]), null);
        const ctx = v.currentExecContext!;
        const start = ctx.currentFuncBody.startPc;
        for (let i = 0; i < 2 && ctx.ip < start + ifOffset; i++) assert.equal(v.stepInstruction(), null);
        assert.equal(ctx.ip, start + ifOffset);
        const rel = ctx.rel;
        const next = ctx.current_block!.nextBlockIndex;
        // The function contains the source, the then arm, then the false destination.
        assert.equal(next, 1);
        assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(rel, rel + 2)],
          [2, 0]);
        assert.deepEqual(stepAnnotationCursor(loaded.value.bytes, loaded.value.codeSectionOffset, ctx.currentFuncBody.annotationPool,
          ctx.ip, rel, enableRpn, ctx.currentBlockEnd, loaded.value.slots),
          { nextIp: ctx.ip + 1 + bt.length, nextRel: rel + 2, isRpn: false });
        assert.equal(v.stepInstruction(), null);
        assert.equal(ctx.current_block_index, flag ? next : 2);
        assert.equal(ctx.ip, start + (flag ? ifOffset + 1 + bt.length : falseOffset));
        // nop, else and end consume no bytes on either path.
        assert.equal(ctx.rel, rel + 2);
        assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [40]);
        assert.deepEqual(v.resume(), { kind: "returned", values: [run(flag)] });
      }
      sys.destroy();
    }
  }
});

test("TEST-INTP-107: nested else jumps preserve results even when the skipped arm uses no bytes", () => {
  const body = new CodeBuilder().localGet(0).if_(VALTYPE_I32)
    .localGet(1).if_(VALTYPE_I32).i32Const(42);
  const inner = body.bytes.length;
  body.else_().op(OP.UNREACHABLE).end();
  const outer = body.bytes.length;
  body.else_().i32Const(17).end();
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  const run = nodeRun(wasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run", [1, 1]), null);
    const ctx = v.currentExecContext!;
    const start = ctx.ip;
    for (let i = 0; i < 5; i++) assert.equal(v.stepInstruction(), null);
    assert.equal(ctx.ip, start + inner);
    const rel = ctx.rel;
    for (const [pc, delta] of [[outer, 0], [body.bytes.length, enableRpn ? 4 : 5]] as const) {
      const next = ctx.current_block!.nextBlockIndex;
      assert.equal(v.stepInstruction(), null);
      assert.equal(ctx.ip, start + pc);
      assert.equal(ctx.current_block_index, next);
      assert.equal(ctx.rel, rel + delta);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [42]);
    }
    assert.equal(ctx.rel, ctx.currentFuncBody.annotationPool.length);
    assert.deepEqual(v.resume(), { kind: "returned", values: [run(1, 1)] });
    assert.deepEqual(v.callExport("run", [0, 1]), { kind: "returned", values: [run(0, 1)] });
    assert.equal(v.callExport("run", [1, 0]).kind, "trap");
    sys.destroy();
  }
});

// Each block retains a different i64 prefix. The table is deliberately not
// depth-ordered. The stray i32 creates a one-word overlap on the inner edge.
const wide = 0x1234_5678_9abc_def0n;
const table = new CodeBuilder().i64Const(1n).block(VALTYPE_I64)
  .i64Const(2n).block(VALTYPE_I64).i64Const(4n).block(VALTYPE_I64)
  .i32Const(33).i64Const(wide).localGet(0);
const tablePc = 3 + table.bytes.length;
table.op(OP.BR_TABLE).raw([3, 2, 0, 1, 3]);
const innerPc = 3 + table.bytes.length + 1;
for (let i = 0; i < 3; i++) table.end().op(OP.I64_ADD);
const caller = new CodeBuilder().i64Const(8n).localGet(0).call(0);
const returnPc = 3 + table.bytes.length + 1 + 2 + caller.bytes.length;
const tableWasm = emitWasmModule({
  types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
  functions: [
    { typeIndex: 0, locals: [], body: table.bytes },
    { typeIndex: 0, locals: [], exportName: "run", body: caller.op(OP.I64_ADD).bytes },
  ],
});

test("TEST-INTP-22: br_table selects a typed edge, restores its words and returns through the caller", () => {
  const run = nodeRun(tableWasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(tableWasm).ok);
    for (const [idx, pc, live] of [
      [0, innerPc + 4, [1]], [1, innerPc, [1, 2, 4]], [2, innerPc + 2, [1, 2]],
      [3, returnPc, []], [4, returnPc, []], [-1, returnPc, []], [-2147483648, returnPc, []],
    ] as const) {
      assert.equal(v.prepareExport("run", [idx]), null);
      const ctx = v.currentExecContext!;
      for (let i = 0; i < 20 && ctx.ip !== tablePc; i++) assert.equal(v.stepInstruction(), null);
      assert.equal(ctx.ip, tablePc);
      const pool = ctx.currentFuncBody.annotationPool;
      // Block 0 contains the table, block 1 starts at the first end.
      assert.deepEqual([...pool.slice(ctx.rel, ctx.rel + 10)], [
        3, 2, 4, 0, 2, 0, 3, 0, 255, 255,
      ]);
      assert.equal(v.stepInstruction(), null);
      assert.equal(ctx.func_index, live.length ? 0 : 1);
      assert.equal(ctx.ip, pc);
      assert.equal(ctx.current_block!.headPc, pc);
      assert.equal(ctx.rel, ctx.current_block!.entryRel);
      assert.equal(ctx.current_operand_stack_base, live.length ? 2 : 0);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)],
        [8, 0, ...live.flatMap(x => [x, 0]), 0x9abc_def0, 0x1234_5678]);
      const expected = wide + 8n + live.reduce<bigint>((sum, x) => sum + BigInt(x), 0n);
      assert.equal(run(idx), expected);
      assert.deepEqual(v.resume(), { kind: "returned", values: [expected] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-23: br 0 discards temporaries before yielding at the loop head", () => {
  const body = new CodeBuilder().i32Const(42).block();
  const loopPc = 3 + body.bytes.length;
  body.loop().localGet(0).op(OP.I32_EQZ).brIf(1).i32Const(0).localSet(0)
    .i32Const(55).br(0).end().end();
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  assert.equal(nodeRun(wasm)(1), 42);
  const sys = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 1 } });
  const v = sys.vsoc;
  assert.ok(v.load(wasm).ok);
  assert.equal(v.prepareExport("run", [1]), null);
  const stop = v.resume();
  assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.backedge);
  assert.equal(stop.pc, loopPc);
  const ctx = v.currentExecContext!;
  assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [42]);
  assert.deepEqual(v.resume(), { kind: "returned", values: [42] });
  sys.destroy();
});

test("TEST-CFG-18: the last two backedges at the u32 limit yield once and reset", () => {
  const body = new CodeBuilder().loop().localGet(0).i32Const(1).op(OP.I32_SUB)
    .localTee(0).brIf(0).end().localGet(0);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  const sys = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 0xffff_ffff } });
  const v = sys.vsoc;
  assert.ok(v.load(wasm).ok);
  assert.equal(v.prepareExport("run", [3]), null);
  const ctx = v.currentExecContext!;
  assert.equal(ctx.loop_jump_count, 0);
  assert.equal(ctx.loop_jump_threshold, 0xffff_ffff);
  // Seed a reachable prefix instead of executing four billion backedges.
  ctx.loop_jump_count = 0xffff_fffd;
  const stop = v.resume();
  assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.backedge);
  assert.equal(ctx.localStackWords[ctx.current_local_base], 1);
  assert.equal(ctx.loop_jump_count, 0);
  assert.deepEqual(v.resume(), { kind: "returned", values: [0] });
  sys.destroy();
});

test("TEST-INTP-23/26: br 1 reenters the loop, br 2 leaves the enclosing block", () => {
  const body = new CodeBuilder().i32Const(40).block();
  const loopPc = 3 + body.bytes.length;
  body.loop().localGet(0).if_().i32Const(0).localSet(0).i32Const(33).br(1)
    .else_().i32Const(44).br(2).end().end().end();
  const exitPc = 3 + body.bytes.length;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.i32Const(2).op(OP.I32_ADD).bytes }],
  });
  const run = nodeRun(wasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn, config: { loopBackedgeYieldThreshold: 1 } });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    for (const flag of [0, 1]) {
      assert.equal(run(flag), 42);
      assert.equal(v.prepareExport("run", [flag]), null);
      const ctx = v.currentExecContext!;
      const check = (pc: number) => {
        assert.equal(ctx.ip, pc);
        assert.equal(ctx.current_block!.headPc, pc);
        assert.equal(ctx.rel, ctx.current_block!.entryRel);
        assert.equal(ctx.readLocalValue(0), 0);
        assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [40]);
      };
      if (flag) {
        const stop = v.resume();
        assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.backedge);
        assert.equal(stop.pc, loopPc);
        check(loopPc);
      }
      for (let i = 0; i < 16 && ctx.ip !== exitPc; i++) assert.equal(v.stepInstruction(), null);
      check(exitPc);
      assert.deepEqual(v.resume(), { kind: "returned", values: [42] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-96: a taken br_if removes the intervening word, fallthrough removes only the condition", () => {
  const body = new CodeBuilder().i32Const(5).block(VALTYPE_I64)
    .i32Const(33).i64Const(wide).localGet(0).brIf(0);
  const fallthrough = 3 + body.bytes.length;
  body.op(OP.DROP).op(OP.DROP).i64Const(7n).end();
  const taken = 3 + body.bytes.length;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.op(OP.RETURN).bytes }],
  });
  const run = nodeRun(wasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    for (const flag of [0, 1, -1]) {
      assert.equal(v.prepareExport("run", [flag]), null);
      const ctx = v.currentExecContext!;
      const target = flag ? taken : fallthrough;
      for (let i = 0; i < 12 && ctx.ip !== target; i++) assert.equal(v.stepInstruction(), null);
      assert.equal(ctx.ip, target);
      assert.equal(ctx.current_block!.headPc, target);
      assert.equal(ctx.rel, ctx.current_block!.entryRel);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)],
        [5, ...(flag ? [] : [33]), 0x9abc_def0, 0x1234_5678]);
      const expected = flag ? wide : 7n;
      assert.equal(run(flag), expected);
      assert.deepEqual(v.resume(), { kind: "returned", values: [expected] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-22: repeated exports agree with Node in interpreter and JIT configurations", () => {
  const run = nodeRun(tableWasm);
  for (const mode of ["interpreter", "jit"] as const) for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode, enableRpn });
    assert.ok(sys.vsoc.load(tableWasm).ok);
    for (let round = 0; round < 6; round++) for (const idx of [0, 1, 2, 3, 4, -1, -2147483648]) {
      assert.deepEqual(sys.vsoc.callExport("run", [idx]), { kind: "returned", values: [run(idx)] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-105: br restores a live prefix of 255 or 256 words from the target block", () => {
  for (const base of [255, 256]) for (const hasResult of [false, true]) {
    const body = new CodeBuilder();
    for (let i = 0; i < 127; i++) body.i64Const(1n);
    if (base === 255) body.i32Const(7);
    else body.i64Const(7n);
    if (hasResult) body.block(VALTYPE_I64).i32Const(99).i64Const(wide);
    else body.block();
    const branch = body.bytes.length;
    body.br(0).end();
    if (hasResult) body.op(OP.DROP);
    for (let i = 0; i < 128; i++) body.op(OP.DROP);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    assert.equal(nodeRun(wasm)(), undefined);
    for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode: "interpreter", enableRpn,
        configPath: path.resolve(import.meta.dirname, "../config/core_spec.json") });
      const v = sys.vsoc;
      assert.ok(v.load(wasm).ok);
      assert.equal(v.prepareExport("run"), null);
      const ctx = v.currentExecContext!;
      const pc = ctx.ip + branch;
      for (let i = 0; i < 132 && ctx.ip < pc; i++) assert.equal(v.stepInstruction(), null);
      assert.equal(ctx.ip, pc);
      assert.equal(v.stepInstruction(), null);
      const expected = [...Array.from({ length: 127 }, () => [1, 0]).flat(), 7];
      if (base === 256) expected.push(0);
      if (hasResult) expected.push(0x9abc_def0, 0x1234_5678);
      assert.equal(ctx.current_block!.entryStackWords, expected.length);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], expected);
      assert.deepEqual(v.resume(), { kind: "returned", values: [] });
      sys.destroy();
    }
  }
});

test("TEST-INTP-109: wide select copies both raw words and drop preserves the prefix", () => {
  const body = new CodeBuilder().i64Const(7n).i64Const(0x1122334455667788n).i64Const(0x6677889911223344n)
    .localGet(0).op(OP.SELECT).i64Const(99n).op(OP.DROP).op(OP.I64_ADD);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  const run = nodeRun(wasm);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    assert.ok(sys.vsoc.load(wasm).ok);
    for (const flag of [0, 1, -1]) {
      assert.deepEqual(sys.vsoc.callExport("run", [flag]), { kind: "returned", values: [run(flag)] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-111: direct branches encode three bytes regardless of depth LEB length", () => {
  for (const op of [OP.BR, OP.BR_IF]) for (const depth of [[0], [128, 128, 128, 128, 0]]) {
    const body = new CodeBuilder().i64Const(42n);
    if (op === OP.BR_IF) body.localGet(0);
    const branch = body.bytes.length;
    body.op(op).raw(depth);
    if (op === OP.BR_IF) body.i64Const(1n).op(OP.I64_ADD);
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const native = nodeRun(wasm);
    for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode: "interpreter", enableRpn });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok);
      const mod = loaded.value;
      const fn = mod.functions[0]!;
      const ip = fn.startPc + branch;
      const end = ip + 1 + depth.length;
      const pool = fn.annotationPool;
      assert.equal(mod.blocks[1]!.headPc, end);
      for (const flag of [0, 1]) {
        assert.equal(sys.vsoc.prepareExport("run", [flag]), null);
        const ctx = sys.vsoc.currentExecContext!;
        for (let i = 0; i < 2 && ctx.ip !== ip; i++) assert.equal(sys.vsoc.stepInstruction(), null);
        assert.equal(ctx.ip, ip);
        const rel = ctx.rel;
        assert.deepEqual([...pool.slice(rel, rel + 3)], [255, 255, 2]);
        assert.deepEqual(stepAnnotationCursor(mod.bytes, mod.codeSectionOffset, pool, ip, rel, enableRpn, ctx.currentBlockEnd, mod.slots),
          { nextIp: end, nextRel: rel + 3, isRpn: false });
        if (op === OP.BR_IF && !flag) {
          assert.equal(sys.vsoc.stepInstruction(), null);
          assert.deepEqual([ctx.ip, ctx.rel], [end, rel + 3]);
        }
        assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [native(flag)] });
      }
      sys.destroy();
    }
  }
});

test("TEST-JITC-71: padded forward br and backward br_if share a multi-block trace", () => {
  const zero = [128, 128, 128, 128, 0];
  const code = new CodeBuilder().loop().block()
    .localGet(1).i32Const(2).op(OP.I32_ADD).localSet(1)
    .op(OP.BR).raw(zero).i32Const(99).localSet(1).end()
    .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).op(OP.BR_IF).raw(zero)
    .end().localGet(1);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: code.bytes }],
  });
  const native = nodeRun(wasm);
  assert.equal(native(10), 20);
  for (const enableRpn of [true, false]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [20] });
    assert.ok(sys.jit!.stats.handlerEntries > 0);
    sys.destroy();
  }
});

test("TEST-LOAD-69: five-byte s33 block types retain all 33 bits", () => {
  for (const [last, low, expected] of [
    [0x7f, 0x40, -64], [0x70, 0, -(2 ** 32)], [0x08, 0, 2 ** 31], [0x0f, 0x7f, 2 ** 32 - 1],
  ] as const) {
    const fill = low === 0 ? 0x80 : 0xff;
    const cursor = new ByteCursor(Uint8Array.of(0x80 | low, fill, fill, fill, last, OP.END));
    assert.equal(cursor.readS33(), expected);
    assert.equal(cursor.readU8(), OP.END);
  }
  for (const last of [0x10, 0x6f, 0x80]) {
    assert.throws(() => new ByteCursor(Uint8Array.of(128, 128, 128, 128, last)).readS33(), /s33 LEB128 overflow/);
  }
});

test("TEST-JITC-73: multi-block trace skips the signed block type of if", () => {
  const code = new CodeBuilder().loop()
    .localGet(0).i32Const(1).op(OP.I32_AND)
    .op(OP.IF).raw([0xc0, 0xff, 0xff, 0xff, 0x7f])
    .localGet(1).i32Const(1).op(OP.I32_ADD).localSet(1)
    .else_().localGet(1).i32Const(3).op(OP.I32_ADD).localSet(1).end()
    .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0)
    .end().localGet(1);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: code.bytes }],
  });
  assert.equal(nodeRun(wasm)(10), 20);
  for (const enableRpn of [true, false]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [20] });
    assert.equal(sys.jit!.stats.compilations, 1);
    assert.equal(sys.jit!.stats.handlerEntries, 1);
    sys.destroy();
  }
});

test("TEST-INTP-23: a forward branch to another loop head does not count as a backedge", () => {
  const body = new CodeBuilder().block().br(0).end().loop().end().i32Const(42);
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, config: { loopBackedgeYieldThreshold: 1, jitHotThreshold: 1 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("run", []), { kind: "returned", values: [42] });
    sys.destroy();
  }
});
