import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import {
  FLAG_TRAP,
  frameFunctionIndex,
  frameReturnBlockIndex,
  packCallFrame,
  TRAP_CALL_STACK,
  TRAP_LOCAL_STACK_CAPACITY,
  TRAP_OPERAND_STACK_CAPACITY,
  TRAP_UNREACHABLE,
  YIELD_REASON,
} from "../src/tier2_runtime/execution_context.ts";
import { VIRQ_DEVICE_BASE, VIRQ_NODE_ROOT, VIRQ_RET_HANDLED } from "../src/tier2_runtime/virq.ts";
import { WASM_PAGE_SIZE } from "../src/tier2_runtime/vmmio.ts";
import { encodeFunctionAnnotations, slotLayout, stepAnnotationCursor } from "../src/tier2_runtime/wasm/annotation_codec.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule, encodeSection, encodeString } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("TEST-INTP-01: live cursor reaches the next handler and the first trap stops the chain", () => {
  const body = new CodeBuilder().globalGet(0).globalSet(1).op(OP.UNREACHABLE)
    .globalGet(2).globalSet(1).op(OP.UNREACHABLE);
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    globals: [42, 0, 99].map(initValue => ({ valType: VALTYPE_I32, mutable: true, initValue })),
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  for (const enableRpn of [false, true]) for (const stepped of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run"), null);
    const ctx = v.currentExecContext!;
    const { ip, rel, operand_stack_pointer: sp } = ctx;
    // Each global access occupies two code bytes and two annotation bytes.
    if (stepped) {
      assert.equal(v.stepInstruction(), null);
      assert.equal(v.currentExecContext, ctx);
      assert.deepEqual([ctx.ip, ctx.operand_stack_pointer, ctx.rel], [ip + 2, sp + 1, rel + 2]);
      assert.equal(ctx.operandStackWords[sp], 42);
      assert.equal(ctx.globals[1], 0);
      assert.equal(v.stepInstruction(), null);
      assert.deepEqual([ctx.ip, ctx.operand_stack_pointer, ctx.rel], [ip + 4, sp, rel + 4]);
      assert.equal(ctx.globals[1], 42);
    }
    const result = v.resume();
    assert.ok(result.kind === "trap");
    assert.equal(result.trapCode, TRAP_UNREACHABLE);
    assert.equal(result.pc, ip + 4);
    assert.equal(ctx.runtime_flags & FLAG_TRAP, FLAG_TRAP);
    assert.deepEqual(ctx.fault, result);
    assert.equal(ctx.globals[1], 42);
    sys.destroy();
  }
});

test("ExecutionContext packs mixed 32/64-bit locals via localOffsets and preserves wide stack values", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_F64], results: [VALTYPE_I64] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "mixed",
        body: new CodeBuilder()
          // Push an i64 (2 words) below an if/else/end block to confirm width preservation
          .localGet(1)
          .localGet(0)
          .if_(VALTYPE_I64)
          .i64Const(100n)
          .else_()
          .i64Const(200n)
          .end()
          .op(OP.I64_ADD)
          // Exercise 2-word select and 2-word drop
          .localGet(1)
          .localGet(0)
          .op(OP.SELECT)
          .i64Const(0x1122334455667788n)
          .op(OP.DROP)
          .localGet(2)
          .op(OP.DROP)
          .i32Const(7)
          .localSet(3)
          .localGet(3)
          .op(OP.I64_EXTEND_I32_U)
          .op(OP.I64_ADD)
          .bytes,
      },
    ],
  });

  const loaded = sys.vsoc.load(mod);
  assert.ok(loaded.ok);
  const fn = loaded.value.functions[0]!;
  // {LocalLayoutTable}: i32=1w, i64=2w, f64=2w, i32=1w -> offsets [0, 1, 3, 5], total 6 words
  assert.deepEqual([...fn.localOffsets], [0, 1, 3, 5]);
  assert.equal(fn.localSlotCount, 6);

  const big = 0x0102_0304_0506_0708n;
  const rTrue = sys.vsoc.callExport("mixed", [1, big, 3.25]);
  assert.deepEqual(rTrue, { kind: "returned", values: [big + 100n + 7n] });
  const rFalse = sys.vsoc.callExport("mixed", [0, big, 3.25]);
  assert.deepEqual(rFalse, { kind: "returned", values: [big + 7n] });
});

test("TEST-INTP-75: one word preserves both unsigned indices and rejects reserved or truncated inputs", () => {
  for (const [fn, block, word] of [[0, 0, 0], [0x1234, 0xabcd, 0xabcd1234], [0xfffe, 0xfffe, 0xfffefffe]] as const) {
    assert.equal(packCallFrame(fn, block), word);
    assert.equal(frameFunctionIndex(word), fn);
    assert.equal(frameReturnBlockIndex(word), block);
  }
  for (const invalid of [-1, 0.5, 0xffff, 0x10000, NaN]) {
    assert.throws(() => packCallFrame(invalid, 0), assert.AssertionError);
    assert.throws(() => packCallFrame(0, invalid), assert.AssertionError);
  }
});

test("ExecutionContext shares contiguous Uint32Array stacks across nested calls with no CallFrame locals array", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I64], results: [VALTYPE_I64] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "outer",
        body: new CodeBuilder()
          .localGet(0)
          .i32Const(10)
          .op(OP.I32_ADD)
          .localSet(1)
          .localGet(1)
          .i64Const(0x1_0000_0000n)
          .call(1)
          .op(OP.I32_WRAP_I64)
          .localGet(1)
          .op(OP.I32_ADD)
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [VALTYPE_I64],
        body: new CodeBuilder()
          .localGet(0)
          .op(OP.I64_EXTEND_I32_U)
          .localGet(1)
          .op(OP.I64_ADD)
          .localSet(2)
          .localGet(2)
          .bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(mod).ok);
  assert.equal(sys.vsoc.prepareExport("outer", [5]), null);
  const ctx = sys.vsoc.currentExecContext!;
  assert.ok(ctx.operandStackWords instanceof Uint32Array);
  assert.ok(ctx.localStackWords instanceof Uint32Array);

  // Step until inside callee (func 1)
  for (let i = 0; i < 16 && ctx.call_stack_pointer === 0; i += 1) {
    assert.equal(sys.vsoc.stepInstruction(), null);
  }
  assert.equal(ctx.call_stack_pointer, 1);
  const frame = ctx.call_stack[0]!;
  assert.ok(ctx.call_stack instanceof Uint32Array);
  assert.equal(ctx.call_stack.byteLength, 128);
  assert.equal(frameFunctionIndex(frame), 0);
  assert.equal(ctx.current_local_base, 2); // outer had 2 i32 locals
  assert.equal(ctx.local_stack_pointer, 7); // outer(2) + callee(i32 + i64 + i64 = 5)

  assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [30] });
});

test("TEST-INTP-106: consecutive ends advance only PC and an empty function has no pool", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [
      { typeIndex: 0, locals: [], exportName: "empty", body: [] },
      { typeIndex: 0, locals: [], exportName: "nested",
        body: new CodeBuilder().block().loop().end().end().bytes },
    ],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    const loaded = v.load(wasm);
    assert.ok(loaded.ok);
    assert.equal(loaded.value.functions[0]!.annotationPool.length, 0);
    assert.deepEqual(v.callExport("empty", []), { kind: "returned", values: [] });
    assert.equal(v.prepareExport("nested"), null);
    const ctx = v.currentExecContext!;
    assert.deepEqual([...ctx.currentFuncBody.annotationPool], [2, 2]);
    const start = ctx.ip;
    assert.equal(v.stepInstruction(), null); // block
    assert.equal(v.stepInstruction(), null); // loop
    const loop = ctx.current_block!;
    for (const offset of [4, 5, 6]) {
      assert.deepEqual([ctx.ip - start, ctx.rel], [offset, 2]);
      assert.equal(ctx.current_block_index, offset === 6 ? loop.nextBlockIndex : loaded.value.blocks.indexOf(loop));
      if (offset < 6) assert.equal(v.stepInstruction(), null);
    }
    assert.deepEqual(v.stepInstruction(), { kind: "returned", values: [] });
    sys.destroy();
  }
});

test("TEST-INTP-104: loop and block each consume one byte regardless of blocktype width", () => {
  // Type index 0 is padded to two LEB bytes. The nested block uses the empty type.
  const body = new CodeBuilder().op(OP.LOOP).raw([0x80, 0]).block().op(OP.NOP).end().end();
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(wasm)));
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run"), null);
    const ctx = v.currentExecContext!;
    const head = ctx.ip;
    const loop = ctx.current_block;
    assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(0, 2)], [3, 2]);
    for (const [pc, rel] of [[3, 1], [5, 2]] as const) {
      assert.equal(v.stepInstruction(), null);
      assert.deepEqual([ctx.ip - head, ctx.rel], [pc, rel]);
      assert.equal(ctx.current_block, loop);
    }
    assert.deepEqual(v.resume(), { kind: "returned", values: [] });
    sys.destroy();
  }
});

test("TEST-INTP-104: rel counts consumed bytes within a block and rewinds on a taken edge", () => {
  const body = new CodeBuilder().i32Const(42).loop().op(OP.NOP)
    .localGet(0).i32Const(0).localSet(0).brIf(0).end();
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run", [1]), null);
    const ctx = v.currentExecContext!;
    const head = ctx.ip + 2;
    const entry = enableRpn ? 4 : 1; // PUSH_I8 + END_STACK vs signed seven-bit tag
    const step = (pc: number, rel: number) => {
      assert.equal(v.stepInstruction(), null);
      assert.deepEqual([ctx.ip, ctx.rel], [head + pc, entry + rel]);
    };
    step(0, 0);
    const loop = ctx.current_block!;
    assert.equal(loop.entryRel, entry);
    assert.throws(() => ctx.syncToBlock(ctx.current_block_index, head + 2), assert.AssertionError);
    for (const taken of [true, false]) {
      step(2, 1); // loop
      assert.equal(ctx.current_block, loop);
      step(3, 1); // nop has no annotation
      if (!enableRpn) step(5, 3); // local.get
      step(7, enableRpn ? 9 : 4); // two chained 4B expressions or 2B + 1B
      step(9, enableRpn ? 11 : 6); // local.set
      if (taken) {
        step(0, 0);
        assert.equal(ctx.current_block, loop);
      } else step(11, enableRpn ? 14 : 9); // br_if falls through its 3B record
    }
    assert.deepEqual(v.resume(), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-27: Loader checks physical successors after annotation remapping", () => {
  for (const opcode of [OP.CALL, OP.CALL_INDIRECT, OP.IF, OP.BR_IF]) {
    const op = { pc: 0, width: 3, opcode, imm0: 0x1234, imm1: 0, immBig: 0n,
      branchEdge: { targetBlockIndex: 1, resultWords: 0, isFuncReturn: false }, tableEdges: null };
    const source = { headPc: 0, nextBlockIndex: 1, entryRel: 0 };
    const encode = (headPc: number, entryRel: number) => encodeFunctionAnnotations(
      [op, { ...op, opcode: OP.END, pc: 3, width: 1 }], 4, [], new Uint16Array(),
      [{ ...source }, { ...source, headPc, entryRel }], 0, 8, false, 32, slotLayout(0, 0, 0, 65535, 65535));
    const { pool } = encode(3, 1);
    if (opcode === OP.CALL || opcode === OP.CALL_INDIRECT) assert.deepEqual([...pool], [0x34, 0x12]);
    assert.throws(() => encode(4, 1), /Invalid physical successor/);
    assert.throws(() => encode(3, 0), /Invalid successor annotation offset/);
  }
});

test("TEST-INTP-27: direct and indirect returns restore the cursor from the caller's block", () => {
  for (const enableRpn of [false, true]) for (const indirect of [false, true]) {
    const { vsoc } = createSystem({ mode: "interpreter", enableRpn });
    const outer = new CodeBuilder().i32Const(1).i32Const(1).op(OP.I32_ADD);
    if (indirect) outer.i32Const(0);
    const callOffset = outer.bytes.length;
    outer.op(indirect ? OP.CALL_INDIRECT : OP.CALL).raw([indirect ? 129 : 128, 128, 128, 128, 0]);
    if (indirect) outer.raw([0]);
    const returnOffset = outer.bytes.length;
    const loaded = vsoc.load(emitWasmModule({
      types: [{ params: [], results: [] }, { params: [], results: [VALTYPE_I32] }],
      table: { funcIndices: [0] },
      functions: [
        { typeIndex: 1, locals: [], body: new CodeBuilder().i32Const(40).bytes },
        { typeIndex: 1, locals: [], exportName: "outer", body: outer.op(OP.I32_ADD).bytes },
      ],
    }));
    assert.ok(loaded.ok);
    assert.equal(vsoc.prepareExport("outer", []), null);
    const ctx = vsoc.currentExecContext!;
    const caller = ctx.currentFuncBody;
    assert.equal(caller.rpnStats.exprCount > 0, enableRpn);
    const callPc = caller.startPc + callOffset;
    for (let i = 0; i < 4 && ctx.ip < callPc; i++) assert.equal(vsoc.stepInstruction(), null);
    assert.equal(ctx.ip, callPc);
    const nextIndex = ctx.current_block!.nextBlockIndex;
    const returnRel = ctx.rel + 1;
    assert.deepEqual([...caller.annotationPool.slice(ctx.rel, returnRel)],
      [indirect ? 1 : 0]);
    const mod = loaded.value;
    assert.deepEqual(stepAnnotationCursor(mod.bytes, mod.codeSectionOffset, caller.annotationPool,
      callPc, ctx.rel, enableRpn, ctx.currentBlockEnd, loaded.value.slots),
      { nextIp: caller.startPc + returnOffset, nextRel: returnRel, isRpn: false });
    assert.equal(ctx.current_module_blocks[nextIndex]!.entryRel, returnRel);
    assert.equal(vsoc.stepInstruction(), null);
    assert.equal(ctx.call_stack_pointer, 1);
    assert.notEqual(ctx.currentFuncBody.annotationPool, caller.annotationPool);
    assert.equal(ctx.rel, 0);
    assert.equal(ctx.current_block!.entryRel, ctx.rel);
    const frame = ctx.call_stack[0]!;
    assert.equal(frameFunctionIndex(frame), caller.funcIndex);
    assert.equal(frameReturnBlockIndex(frame), nextIndex);
    const returnBlock = ctx.current_module_blocks[nextIndex];
    assert.ok(returnBlock);
    assert.ok(caller.startPc <= returnBlock.headPc && returnBlock.headPc < caller.endPc);
    assert.equal(returnBlock.headPc, caller.startPc + returnOffset);
    assert.equal(returnBlock.entryStackWords, 2);
    assert.equal(returnBlock.entryRel, returnRel);
    assert.equal(vsoc.stepInstruction(), null); // i32.const
    assert.equal(vsoc.stepInstruction(), null); // end
    assert.equal(ctx.currentFuncBody.annotationPool, caller.annotationPool);
    assert.equal(ctx.current_block, returnBlock);
    assert.equal(ctx.ip, caller.startPc + returnOffset);
    assert.equal(ctx.rel, returnRel);
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  }
});

test("TEST-INTP-103: early return restores both bases above a suspended module's live words", () => {
  const sys = createSystem({ mode: "interpreter" });
  const { vsoc } = sys;
  const result = { params: [], results: [VALTYPE_I32] } as const;
  const signature = { params: [VALTYPE_I32], results: [VALTYPE_I32] } as const;
  const lib = emitWasmModule({
    types: [result, signature, { params: [VALTYPE_I64], results: [VALTYPE_I64] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
    table: { funcIndices: [1] },
    functions: [
      { typeIndex: 2, locals: [], body: new CodeBuilder().call(0).op(OP.DROP)
        .i32Const(99).localGet(0).op(OP.RETURN).bytes },
      { typeIndex: 1, locals: [VALTYPE_I64], exportName: "add", body: new CodeBuilder()
        .i32Const(5).i64Const(7n).i32Const(0).callIndirect(2).call(0).op(OP.DROP)
        .op(OP.I32_WRAP_I64).op(OP.I32_ADD).localGet(0).op(OP.I32_ADD).bytes },
    ],
  });
  const main = emitWasmModule({
    types: [result, signature],
    imports: [{ module: "lib", name: "add", kind: "func", typeIndex: 1 }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I64], exportName: "run", body: new CodeBuilder()
      .i32Const(10).i32Const(20).call(0).op(OP.I32_ADD).bytes }],
  });
  assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
  assert.ok(vsoc.load(main).ok);
  assert.equal(vsoc.callExport("run").kind, "yield");
  const ctx = vsoc.currentExecContext!.suspendedChild!;
  assert.equal(ctx.current_local_base, 5); // main's two words, add's parameter and two local words
  assert.equal(ctx.current_operand_stack_base, 2);
  const frame = ctx.call_stack[ctx.call_stack_base]!;
  assert.equal(frameFunctionIndex(frame), 2); // module index includes the imported sched_yield
  assert.equal(ctx.current_module_blocks[frameReturnBlockIndex(frame)]!.entryStackWords, 3);
  assert.equal(vsoc.resume().kind, "yield");
  assert.equal(ctx.func_index, 2);
  assert.equal(ctx.current_local_base, 2);
  assert.equal(ctx.current_operand_stack_base, 1);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  sys.destroy();
});

for (const shared of [true, false]) {
  test(`TEST-INTP-100: vIRQ growth while an imported callee is suspended, shared=${shared}`, () => {
    const sys = createSystem({ config: { maxLinearMemoryPages: 2 } });
    const { vsoc, coos } = sys;
    const result = { params: [], results: [VALTYPE_I32] } as const;
    const limits = { initialPages: 1, maxPages: 2 };
    const lib = emitWasmModule({
      types: [result], memory: { ...limits, exportName: "ram" },
      imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "wait", body: new CodeBuilder()
        .call(0).op(OP.DROP).op(OP.MEMORY_SIZE).raw([0]).bytes }],
    });
    const main = emitWasmModule({
      types: [result, { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      imports: [{ module: "lib", name: "wait", kind: "func", typeIndex: 0 },
        ...(shared ? [{ module: "lib", name: "ram", kind: "memory" as const, ...limits }] : [])],
      memory: shared ? undefined : limits,
      globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
      functions: [
        { typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0)
          .i32Const(10).op(OP.I32_MUL).op(OP.MEMORY_SIZE).raw([0]).op(OP.I32_ADD).bytes },
        { typeIndex: 1, locals: [], body: new CodeBuilder().i32Const(1).op(OP.MEMORY_GROW).raw([0])
          .globalSet(0).i32Const(VIRQ_RET_HANDLED).bytes },
      ],
    });
    assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
    assert.ok(vsoc.load(main).ok);
    const stopped = vsoc.callExport("run");
    assert.equal(stopped.kind, "yield");
    const root = vsoc.currentExecContext;
    const leaf = root?.suspendedChild;
    assert.ok(root && leaf);
    assert.equal(root.linear_memory_size, WASM_PAGE_SIZE);
    assert.equal(leaf.linear_memory_size, WASM_PAGE_SIZE);
    assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 2, root.mod).ok);
    for (const previous of [1, -1]) {
      assert.ok(coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 }));
      assert.equal(vsoc.deliverFromCoos(coos), 1);
      assert.equal(Number(root.globals[0]) | 0, previous);
      assert.equal(vsoc.lastOutcome, stopped);
      assert.equal(root.suspendedChild, leaf);
      assert.equal(root.memory.pageCount, 2);
      assert.equal(root.linear_memory_size, 2 * WASM_PAGE_SIZE);
      assert.equal(leaf.linear_memory_size, (shared ? 2 : 1) * WASM_PAGE_SIZE);
      assert.ok(root.memory.storeU32(WASM_PAGE_SIZE, 42, 1).ok);
      assert.deepEqual(leaf.memory.loadU32(WASM_PAGE_SIZE, 1),
        shared ? { ok: true, value: 42 } : { ok: false, error: "oob_access" });
    }
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [shared ? 22 : 12] });
    sys.destroy();
  });
}

test("TEST-INTP-100: a host callback observes the new byte length before it returns", () => {
  const sys = createSystem({ config: { maxLinearMemoryPages: 2 } });
  const signature = { params: [], results: [VALTYPE_I32] } as const;
  sys.hostCalls.register("test", "grow", (_args, memory, _task, caller) => {
    assert.ok(caller);
    assert.equal(memory.grow(1), 1);
    return { kind: "ok", value: caller.linear_memory_size };
  }, signature);
  const wasm = emitWasmModule({
    types: [signature], memory: { initialPages: 1, maxPages: 2 },
    imports: [{ module: "test", name: "grow", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [2 * WASM_PAGE_SIZE] });
  sys.destroy();
});

test("TEST-INTP-96: untaken br_if commits the fallthrough block before a step-limit yield", () => {
  const body = new CodeBuilder().block(VALTYPE_I64).i64Const(0x1_0000_0028n).localGet(0);
  const branchOffset = body.bytes.length;
  body.raw([OP.BR_IF, 0x80, 0]); // depth zero with a two-byte LEB
  const nextOffset = body.bytes.length;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: body.i64Const(2n).op(OP.I64_ADD).end().bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    assert.ok(v.load(wasm).ok);
    assert.equal(v.prepareExport("run", [0]), null);
    const ctx = v.currentExecContext!;
    const start = ctx.currentFuncBody.startPc;
    for (let i = 0; i < 3 && ctx.ip < start + branchOffset; i++) assert.equal(v.stepInstruction(), null);
    assert.equal(ctx.ip, start + branchOffset);
    const nextRel = ctx.rel + 3;
    const next = ctx.current_module_blocks[ctx.current_block!.nextBlockIndex];
    assert.ok(next);
    const stop = v.resume(1, false, true);
    assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.stepLimit);
    assert.equal(stop.pc, start + nextOffset);
    assert.equal(ctx.current_block, next);
    assert.equal(ctx.ip, next.headPc);
    assert.equal(ctx.rel, nextRel);
    assert.equal(ctx.rel, next.entryRel);
    assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [40, 1]);
    assert.deepEqual(v.resume(), { kind: "returned", values: [0x1_0000_002an] });
    assert.deepEqual(v.callExport("run", [1]), { kind: "returned", values: [0x1_0000_0028n] });
    sys.destroy();
  }
});

test("TEST-INTP-108: straight-line execution never polls the block or function end", () => {
  for (const enableRpn of [false, true]) for (const count of [0, 1, 1000]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const v = sys.vsoc;
    const body = Array<number>(count).fill(OP.NOP);
    assert.ok(v.load(emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body }],
    })).ok);
    assert.equal(v.prepareExport("run"), null);
    const ctx = v.currentExecContext!;
    const fn = ctx.currentFuncBody;
    const blockEnd = ctx.currentBlockEnd, functionEnd = fn.endPc;
    let blocks = 0, functions = 0;
    Object.defineProperty(ctx, "currentBlockEnd", { get: () => { blocks++; return blockEnd; } });
    Object.defineProperty(fn, "endPc", { get: () => { functions++; return functionEnd; } });
    assert.deepEqual(v.resume(), { kind: "returned", values: [] });
    assert.equal(blocks, 0);
    assert.equal(functions, 1); // only the final end handler
    sys.destroy();
  }
});

test("TEST-INTP-97: sequential loop entry is committed before stopping at the loop opcode", () => {
  for (const enableRpn of [false, true]) for (const stop of ["step", "limit"]) {
    const body = new CodeBuilder().i32Const(40).i32Const(2).op(OP.I32_ADD);
    if (stop === "limit") body.op(OP.NOP); // no annotation bytes
    const loopOffset = body.bytes.length;
    const sys = createSystem({ mode: "interpreter", enableRpn, config: { loopBackedgeYieldThreshold: 1 } });
    const v = sys.vsoc;
    const loaded = v.load(emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.loop()
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().bytes }],
    }));
    assert.ok(loaded.ok);
    assert.equal(v.prepareExport("run", [2]), null);
    const ctx = v.currentExecContext!;
    const loopPc = ctx.currentFuncBody.startPc + loopOffset;
    const loop = loaded.value.blocks[ctx.current_block!.nextBlockIndex]!;
    assert.equal(loop.headPc, loopPc);
    for (let n = 0; n < 3 && ctx.ip < loopPc - (stop === "limit" ? 1 : 0); n++) {
      assert.equal(v.stepInstruction(), null);
    }
    if (stop === "limit") {
      const limit = v.resume(1, false, true);
      assert.ok(limit.kind === "yield" && limit.reason === YIELD_REASON.stepLimit);
      assert.equal(limit.pc, loopPc);
    }
    const checkHead = () => {
      assert.equal(ctx.ip, loopPc);
      assert.equal(ctx.current_block, loop);
      assert.equal(ctx.rel, loop.entryRel);
      assert.equal(ctx.loop_jump_count, 0);
      assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [42]);
    };
    checkHead();
    assert.equal(ctx.readLocalValue(0), 2);
    const edge = v.resume();
    assert.ok(edge.kind === "yield" && edge.reason === YIELD_REASON.backedge);
    checkHead();
    assert.equal(ctx.readLocalValue(0), 1);
    assert.deepEqual(v.resume(), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-LOAD-33: only reachable values count toward the loader limit", () => {
  const types = [{ params: [], results: [VALTYPE_I32] }] as const;
  const emit = (body: CodeBuilder) => emitWasmModule({
    types, functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  const full = () => {
    const b = new CodeBuilder();
    for (let i = 0; i < 64; i++) b.i32Const(i);
    return b;
  };
  const exact = emit(full().op(OP.RETURN).i32Const(1));
  const over = emit(full().i32Const(1).op(OP.RETURN));
  const invalid = emit(new CodeBuilder().op(OP.UNREACHABLE).br(1));
  assert.doesNotThrow(() => new WebAssembly.Module(Uint8Array.from(over)));
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(exact))).exports.run;
  assert.ok(typeof run === "function");
  assert.equal(run(), 63);
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    const loaded = sys.vsoc.load(exact);
    assert.ok(loaded.ok);
    assert.equal(loaded.value.functions[0]!.maxOperandWords, 64);
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [63] });
    const overflow = sys.vsoc.load(over);
    assert.ok(!overflow.ok && /MAX_VALUE_STACK/.test(overflow.error.message));
    const bad = sys.vsoc.load(invalid);
    assert.ok(!bad.ok && /branch depth OOB/.test(bad.error.message));
    sys.destroy();
  }
});

test("TEST-LOAD-33: dead words cannot cause a nested entry trap or mask unreachable", () => {
  for (const enableRpn of [false, true]) for (const trap of [false, true]) {
    const leaf = new CodeBuilder();
    if (trap) leaf.op(OP.UNREACHABLE);
    else leaf.i32Const(42).op(OP.RETURN);
    leaf.i64Const(1n).i64Const(2n).op(OP.DROP).op(OP.DROP).i32Const(0);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      functions: [
        { typeIndex: 0, locals: [], exportName: "run",
          body: new CodeBuilder().i64Const(8n).i64Const(9n).call(1).op(OP.RETURN).bytes },
        { typeIndex: 0, locals: [], body: leaf.bytes },
      ],
    });
    const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
    assert.ok(typeof run === "function");
    const sys = createSystem({ mode: "interpreter", enableRpn, config: { maxValueStack: 3, operandStackWords: 6 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    assert.equal(loaded.value.functions[1]!.maxOperandWords, trap ? 0 : 1);
    const result = sys.vsoc.callExport("run");
    if (trap) {
      assert.throws(() => run(), WebAssembly.RuntimeError);
      assert.ok(result.kind === "trap" && result.trapCode === TRAP_UNREACHABLE);
    } else {
      assert.equal(run(), 42);
      assert.deepEqual(result, { kind: "returned", values: [42] });
    }
    sys.destroy();
  }
});

test("TEST-LOAD-33: only live exits restore the stack after a structured branch", () => {
  const wide = VALTYPE_I64;
  const dead = new CodeBuilder().i64Const(2n).i64Const(3n).i64Const(4n).op(OP.DROP).op(OP.DROP).op(OP.DROP);
  const cases = [
    { name: "outer", peak: 4, body: new CodeBuilder().block(wide).block().i64Const(40n).br(1)
      .end().raw(dead.bytes).i64Const(0n).end().i64Const(2n).op(OP.I64_ADD) },
    { name: "table", peak: 4, body: new CodeBuilder().block(wide).block(wide).i64Const(7n).localGet(0)
      .op(OP.BR_TABLE).u32(1).u32(0).u32(1).raw(dead.bytes).end().i64Const(35n).op(OP.I64_ADD).end() },
    { name: "conditional", peak: 4, body: new CodeBuilder().block(wide).i64Const(7n).localGet(0)
      .brIf(0).i64Const(35n).op(OP.I64_ADD).end() },
    { name: "taken only", peak: 4, body: new CodeBuilder().block(wide).i64Const(7n).localGet(0)
      .brIf(0).op(OP.RETURN).end().i64Const(35n).op(OP.I64_ADD) },
    { name: "else", peak: 4, body: new CodeBuilder().localGet(0).if_(wide).i64Const(7n)
      .op(OP.RETURN).else_().i64Const(35n).i64Const(7n).op(OP.I64_ADD).end() },
    { name: "then", peak: 4, body: new CodeBuilder().localGet(0).if_(wide).i64Const(7n)
      .else_().i64Const(2n).op(OP.RETURN).end().i64Const(35n).op(OP.I64_ADD) },
    { name: "implicit", peak: 2, body: new CodeBuilder().localGet(0).if_().i64Const(7n).op(OP.RETURN)
      .end().i64Const(42n) },
    { name: "both", peak: 2, body: new CodeBuilder().localGet(0).if_().i64Const(7n).op(OP.RETURN)
      .else_().i64Const(42n).op(OP.RETURN).end().raw(dead.bytes).i64Const(0n) },
    { name: "dead branch", peak: 2, body: new CodeBuilder().block().i64Const(42n).op(OP.RETURN)
      .br(0).end().raw(dead.bytes).i64Const(0n) },
    { name: "live prefix", peak: 4, body: new CodeBuilder().i64Const(35n).block(wide).i64Const(7n)
      .br(0).raw(dead.bytes).end().op(OP.I64_ADD) },
    { name: "loop", peak: 2, body: new CodeBuilder().localGet(0).if_().loop().br(0).end()
      .raw(dead.bytes).end().i64Const(42n) },
  ];
  for (const { name, peak, body } of cases) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [wide] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
    assert.ok(typeof run === "function");
    for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode: "interpreter", enableRpn, config: { maxValueStack: 2 } });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok, name);
      assert.equal(loaded.value.functions[0]!.maxOperandWords, peak, name);
      for (const arg of name === "loop" ? [0] : [0, 1]) {
        assert.deepEqual(sys.vsoc.callExport("run", [arg]), { kind: "returned", values: [run(arg)] }, name);
      }
      sys.destroy();
    }
  }
});

test("Single function-entry capacity checks trap before side effects", () => {
  const opMod = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "deep_op",
        // Each function fits the loader limit, but the third frame would exceed
        // the shared eight-word stack before entering its body.
        body: new CodeBuilder().i64Const(1n).i64Const(2n).call(1).op(OP.DROP)
          .op(OP.DROP).op(OP.DROP).i32Const(1).bytes,
      },
      {
        typeIndex: 0, locals: [],
        body: new CodeBuilder().i64Const(1n).call(2).op(OP.DROP).op(OP.DROP).i32Const(1).bytes,
      },
      {
        typeIndex: 0, locals: [],
        body: new CodeBuilder()
          // Side effect BEFORE the deep expression must NOT execute when entry check fails
          .i32Const(0)
          .i32Const(0xdeadbeef | 0)
          .i32Store(0)
          .i32Const(1)
          .i32Const(2)
          .i32Const(3)
          .i32Const(4)
          .op(OP.I32_ADD)
          .op(OP.I32_ADD)
          .op(OP.I32_ADD)
          .bytes,
      },
    ],
  });

  const opSys = createSystem({ mode: "interpreter", config: { operandStackWords: 8, maxValueStack: 4 } });
  assert.ok(opSys.vsoc.load(opMod).ok);
  const opTrap = opSys.vsoc.callExport("deep_op");
  assert.equal(opTrap.kind, "trap");
  if (opTrap.kind === "trap") {
    assert.equal(opTrap.trapCode, TRAP_OPERAND_STACK_CAPACITY);
    assert.equal(opTrap.reason, "OPERAND_STACK_CAPACITY");
  }
  assert.deepEqual(opSys.vsoc.currentMemory!.loadU32(0, undefined), { ok: true, value: 0 });

  const localMod = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I64, VALTYPE_F64], // 5 words total
        exportName: "big_locals",
        body: new CodeBuilder().i32Const(0).i32Const(42).i32Store(0).i32Const(1).bytes,
      },
    ],
  });
  const locSys = createSystem({ mode: "interpreter", config: { localStackWords: 4 } });
  assert.ok(locSys.vsoc.load(localMod).ok);
  const locTrap = locSys.vsoc.callExport("big_locals");
  assert.equal(locTrap.kind, "trap");
  if (locTrap.kind === "trap") {
    assert.equal(locTrap.trapCode, TRAP_LOCAL_STACK_CAPACITY);
    assert.equal(locTrap.reason, "LOCAL_STACK_CAPACITY");
  }
  assert.deepEqual(locSys.vsoc.currentMemory!.loadU32(0, undefined), { ok: true, value: 0 });
});

test("JIT extension is absent without JIT, otherwise transitions 73 (attach) -> slot -> 73 on eviction", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "sum",
        body: new CodeBuilder()
          .loop()
          .localGet(1).localGet(0).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });

  // Interpreter-only blocks have no JIT extension.
  const interpSys = createSystem({ mode: "interpreter" });
  const interpLoaded = interpSys.vsoc.load(wasm);
  assert.ok(interpLoaded.ok);
  assert.equal(
    interpLoaded.value.blocks[interpLoaded.value.functions[0]!.entryBlockIndex]!.jit,
    undefined,
  );

  // With JIT plugin attached, attachModule sets the countdown to 72 + 2 - 1
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const entryBlock = loaded.value.blocks[loaded.value.functions[0]!.entryBlockIndex]!;
  assert.equal(entryBlock.jit!.cacheReference, 73);

  // First call compiles to resident slot < 0xfe
  assert.deepEqual(sys.vsoc.callExport("sum", [3]), { kind: "returned", values: [6] });
  assert.ok(entryBlock.jit!.cacheReference < 72);

  // Rotating 3 times evicts the bank holding our trace and restores its initial countdown
  const cache = sys.jit!.codeCache!;
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(entryBlock.jit!.cacheReference, 73);
});

test("Four named modules reuse one runtime stack set", () => {
  const { vsoc } = createSystem();
  const empty = Buffer.from("0061736d01000000", "hex");
  const contexts = Array.from({ length: 4 }, (_, i) => {
    assert.ok(vsoc.load(empty, 1, { moduleName: "m" + i }).ok);
    return vsoc.currentExecContext!;
  });
  const first = contexts[0]!;
  assert.equal(first.operandStackWords.byteLength + first.localStackWords.byteLength, 1024);
  for (const ctx of contexts) {
    assert.equal(ctx.operandStackWords, first.operandStackWords);
    assert.equal(ctx.localStackWords, first.localStackWords);
    assert.equal(ctx.call_stack, first.call_stack);
    assert.equal(ctx.call_stack.length, 32);
  }
});

test("TEST-INTP-94: direct and indirect guest calls preserve mixed NaN argument words through re-exports", () => {
  const bits = [0x7f80_0001, 0x7ff0_0000_1234_5678n] as const;
  for (const index of [0, 1] as const) {
    const results = [index === 0 ? VALTYPE_I32 : VALTYPE_I64] as const;
    const types = [
      { params: [VALTYPE_F32, VALTYPE_F64], results },
      { params: [VALTYPE_I32, VALTYPE_I64], results },
    ] as const;
    const provider = emitWasmModule({
      types,
      functions: [{ typeIndex: 0, locals: [], exportName: "bits", body: new CodeBuilder()
        .localGet(index).op(index === 0 ? OP.I32_REINTERPRET_F32 : OP.I64_REINTERPRET_F64).bytes }],
    });
    const imports = (module: string) => [{ module, name: "bits", kind: "func", typeIndex: 0 }] as const;
    const alias = new Uint8Array([
      ...emitWasmModule({ types, imports: imports("lib"), functions: [] }),
      ...encodeSection(7, [1, ...encodeString("bits"), 0, 0]),
    ]);
    const args = () => new CodeBuilder().localGet(0).op(OP.F32_REINTERPRET_I32)
      .localGet(1).op(OP.F64_REINTERPRET_I64);
    for (const module of ["lib", "alias"]) {
      const app = emitWasmModule({
        types, imports: imports(module), table: { funcIndices: [0] },
        functions: [
          { typeIndex: 1, locals: [], exportName: "direct", body: args().call(0).bytes },
          { typeIndex: 1, locals: [], exportName: "indirect", body: args().i32Const(0).callIndirect(0).bytes },
        ],
      });
      const lib = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(provider))).exports;
      const forwarded = new WebAssembly.Instance(new WebAssembly.Module(alias), { lib }).exports;
      const oracle = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(app)), { lib, alias: forwarded });
      for (const enableRpn of [false, true]) {
        const sys = createSystem({ mode: "interpreter", enableRpn });
        assert.ok(sys.vsoc.load(provider, 1, { moduleName: "lib" }).ok);
        if (module === "alias") {
          assert.ok(sys.vsoc.load(alias, 1, { moduleName: "alias" }).ok);
          assert.equal(sys.vsoc.prepareExport("bits", [NaN, NaN], bits), null);
          assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [bits[index]] });
        }
        assert.ok(sys.vsoc.load(app).ok);
        for (const name of ["direct", "indirect"]) {
          const run = oracle.exports[name];
          assert.ok(typeof run === "function");
          assert.equal(run(...bits), bits[index]);
          assert.deepEqual(sys.vsoc.callExport(name, bits), { kind: "returned", values: [bits[index]] },
            `${module}.${name} arg=${index} RPN=${enableRpn}`);
        }
        sys.destroy();
      }
    }
  }
});

test("TEST-INTP-10: rejected guest entry preserves the caller's arguments and live prefix", () => {
  const types = [
    { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    { params: [], results: [VALTYPE_I32] },
  ] as const;
  const memory = { initialPages: 1 };
  const leaf = { typeIndex: 0, locals: [VALTYPE_I64], exportName: "f",
    body: new CodeBuilder().i32Const(0).i32Const(99).i32Store(0)
      .localGet(0).i32Const(1).i32Const(2).op(OP.I32_ADD).op(OP.I32_ADD).bytes } as const;
  const lib = emitWasmModule({ types, memory, functions: [leaf] });
  const imports = (module: string) => [{ module, name: "f", kind: "func", typeIndex: 0 }] as const;
  const alias = new Uint8Array([
    ...emitWasmModule({ types, imports: imports("lib"), functions: [] }),
    ...encodeSection(7, [1, ...encodeString("f"), 0, 0]),
  ]);
  for (const route of ["local", "lib", "alias"]) {
    const local = route === "local";
    const app = emitWasmModule({
      types, memory, imports: local ? [] : imports(route),
      functions: [
        ...(local ? [leaf] : []),
        { typeIndex: 1, locals: [VALTYPE_I32], body: new CodeBuilder()
          .i64Const(11n).i64Const(22n).i32Const(39).call(0).op(OP.RETURN).bytes },
        { typeIndex: 1, locals: [], exportName: "run", body: new CodeBuilder().call(1).bytes },
      ],
    });
    for (const failure of [null, TRAP_OPERAND_STACK_CAPACITY, TRAP_LOCAL_STACK_CAPACITY, TRAP_CALL_STACK]) {
      const depth = route === "alias" ? 3 : 2;
      const sys = createSystem({ mode: "interpreter", enableRpn: false, config: {
        maxValueStack: 3, operandStackWords: failure === TRAP_OPERAND_STACK_CAPACITY ? 6 : 7,
        localStackWords: failure === TRAP_LOCAL_STACK_CAPACITY ? 3 : 4,
        maxCallDepth: failure === TRAP_CALL_STACK ? depth - 1 : depth,
      } });
      const v = sys.vsoc;
      if (!local) assert.ok(v.load(lib, 1, { moduleName: "lib" }).ok);
      const provider = v.currentExecContext;
      if (route === "alias") assert.ok(v.load(alias, 1, { moduleName: "alias" }).ok);
      assert.ok(v.load(app).ok);
      assert.equal(v.prepareExport("run"), null);
      for (let i = 0; i < 4; i++) assert.equal(v.stepInstruction(), null);
      const ctx = v.currentExecContext!;
      const snapshot = () => [ctx.operand_stack_pointer, ctx.local_stack_pointer, ctx.call_stack_pointer,
        ...ctx.operandStackWords.slice(0, 5)];
      const before = snapshot();
      assert.deepEqual(before, [5, 1, 1, 11, 0, 22, 0, 39]);
      const callPc = ctx.ip;
      const callRel = ctx.rel;
      const callBlock = ctx.current_block;
      assert.equal(ctx.mod.bytes[ctx.mod.codeSectionOffset + callPc], OP.CALL);
      const outcome = v.resume();
      if (failure === null) {
        assert.deepEqual(outcome, { kind: "returned", values: [42] });
      } else {
        assert.ok(outcome.kind === "trap" && outcome.trapCode === failure);
        assert.deepEqual(snapshot(), before, route);
        assert.equal(ctx.ip, callPc);
        assert.equal(ctx.rel, callRel);
        assert.equal(ctx.current_block, callBlock);
        if (local) {
          assert.equal(outcome.pc, callPc);
          assert.equal(outcome.functionId, 1);
        } else {
          assert.ok(provider);
          assert.equal(outcome.moduleId, provider.mod.moduleId);
          assert.equal(outcome.functionId, 0);
          assert.equal(outcome.pc, provider.mod.functions[0]!.startPc);
        }
      }
      const ram = local ? ctx.memory : provider?.memory;
      assert.ok(ram);
      assert.deepEqual(ram.loadU32(0, undefined), { ok: true, value: failure === null ? 99 : 0 });
      sys.destroy();
    }
  }
});

test("A re-exported host call consumes its arguments once and keeps the caller's live prefix", () => {
  const sys = createSystem({ mode: "interpreter" });
  const signature = { params: [VALTYPE_I32], results: [VALTYPE_I32] } as const;
  const received: (number | bigint)[] = [];
  sys.hostCalls.register("test", "work", args => {
    received.push(...args);
    return { kind: "ok", value: 35 };
  }, signature);
  const alias = new Uint8Array([
    ...emitWasmModule({ types: [signature], functions: [],
      imports: [{ module: "test", name: "work", kind: "func", typeIndex: 0 }] }),
    ...encodeSection(7, [1, ...encodeString("work"), 0, 0]),
  ]);
  const app = emitWasmModule({
    types: [signature, { params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "alias", name: "work", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 1, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(7).i32Const(11).call(0).op(OP.I32_ADD).bytes }],
  });
  assert.ok(sys.vsoc.load(alias, 1, { moduleName: "alias" }).ok);
  assert.ok(sys.vsoc.load(app).ok);
  assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
  assert.deepEqual(received, [11]);
  sys.destroy();
});

test("Imported calls consume the caller's remaining locals and frame capacity", () => {
  const types = [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }] as const;
  const provider = emitWasmModule({
    types,
    functions: [
      { typeIndex: 0, locals: [], exportName: "inc", body: new CodeBuilder().localGet(0).call(1).bytes },
      { typeIndex: 0, locals: [], body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes },
    ],
  });
  const app = emitWasmModule({
    types,
    imports: [{ module: "math", name: "inc", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().localGet(0).i32Const(6).call(0).op(OP.I32_ADD).localGet(0).op(OP.I32_ADD).bytes }],
  });
  const run = (localStackWords: number, maxCallDepth: number) => {
    const { vsoc } = createSystem({ config: { localStackWords, maxCallDepth } });
    assert.ok(vsoc.load(provider, 1, { moduleName: "math" }).ok);
    assert.ok(vsoc.load(app).ok);
    return vsoc.callExport("run", [20]);
  };
  assert.deepEqual(run(3, 2), { kind: "returned", values: [47] });
  const local = run(2, 2);
  assert.ok(local.kind === "trap" && local.trapCode === TRAP_LOCAL_STACK_CAPACITY);
  const frame = run(3, 1);
  assert.ok(frame.kind === "trap" && frame.trapCode === TRAP_CALL_STACK);
});

// (func $s (local i32) i32.const 99 local.set 0 i32.const 77 drop unreachable) (start $s)
const candidate = Buffer.from("0061736d01000000010401600000030201000801000a10010e01017f41e300210041cd001a000b", "hex");

test("Replacement start borrows only the free tail and leaves live operands and locals resumable", () => {
  const app = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(7).localGet(0).op(OP.I32_ADD).bytes }],
  });
  for (const localStackWords of [1, 2]) {
    const { vsoc } = createSystem({ mode: "interpreter", config: { localStackWords }, enableRpn: false });
    assert.ok(vsoc.load(app).ok);
    assert.equal(vsoc.prepareExport("run", [35]), null);
    assert.equal(vsoc.stepInstruction(), null);
    const ctx = vsoc.currentExecContext!;
    assert.equal(ctx.operand_stack_pointer, 1);
    const result = vsoc.load(candidate);
    assert.ok(!result.ok);
    assert.match(result.error.message, localStackWords === 1 ? /LOCAL_STACK_CAPACITY/ : /unreachable/i);
    assert.equal(ctx.operandStackWords[0], 7);
    assert.equal(ctx.localStackWords[0], 35);
    assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  }
});

test("A suspended imported IPC call keeps its stack prefix during replacement", (t) => {
  const { vsoc, hostCalls } = createSystem({ mode: "interpreter", enableRpn: false });
  const types = [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }] as const;
  const provider = emitWasmModule({
    types,
    imports: [{ module: "test", name: "wait", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "wait",
      body: new CodeBuilder().i32Const(4).localGet(0).call(0).op(OP.I32_ADD).localGet(0).op(OP.I32_ADD).bytes }],
  });
  const app = emitWasmModule({
    types,
    imports: [{ module: "lib", name: "wait", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().localGet(0).call(0).bytes }],
  });
  assert.ok(vsoc.load(provider, 1, { moduleName: "lib", strictImports: false }).ok);
  assert.ok(vsoc.load(app).ok);
  t.mock.method(hostCalls, "invoke", () => ({ ok: true, value: { kind: "ipc_wait", resume: () => 3 } }));
  assert.equal(vsoc.callExport("run", [35]).kind, "yield");
  const ctx = vsoc.currentExecContext!;
  assert.equal(ctx.suspendedChild?.stacks, ctx.stacks);
  const result = vsoc.load(candidate);
  assert.ok(!result.ok && /unreachable/i.test(result.error.message));
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  assert.equal(ctx.suspendedChild, undefined);
});

const noArgsI32 = { params: [], results: [VALTYPE_I32] } as const;

test("TEST-VSOC-78: a prepared, breakpoint-stopped or stepped export still owns the entry", () => {
  const sys = createSystem({ mode: "debug" });
  const v = sys.vsoc;
  const mod = emitWasmModule({
    types: [noArgsI32],
    functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(42).bytes }],
  });
  assert.ok(v.load(mod, 1).ok);
  assert.equal(v.prepareExport("f"), null);
  assert.deepEqual(v.prepareExport("f"), { kind: "busy" });
  const pc = v.currentExecContext!.ip;
  assert.ok(sys.debugger!.addBreakpoint(pc));
  assert.equal(v.resume().kind, "pause");
  assert.deepEqual(v.callExport("f", [1]), { kind: "busy" });
  assert.equal(v.executionState, "breakpoint_hit");
  assert.equal(v.currentExecContext!.ip, pc);
  assert.equal(sys.debugger!.stepInstruction(), null);
  assert.deepEqual(v.callExport("f"), { kind: "busy" });
  assert.deepEqual(v.resume(), { kind: "returned", values: [42] });
  sys.destroy();
});

function yieldingChain(raw: boolean, depth: number) {
  const sys = createSystem({ mode: "interpreter" });
  const body = new CodeBuilder().i32Const(42 - depth);
  for (let i = 0; i < 2; i++) {
    if (raw) body.i32Const(1).i32Const(0).i32Const(0).i32Const(0).i32Const(0).i32Const(0).i32Const(0);
    body.call(0).op(OP.I32_ADD);
  }
  const leaf = emitWasmModule({
    types: [noArgsI32, { params: Array(7).fill(VALTYPE_I32), results: [VALTYPE_I32] }],
    imports: [{ module: raw ? "fireball" : "wasi_snapshot_preview1",
      name: raw ? "fireball_call" : "sched_yield", kind: "func", typeIndex: raw ? 1 : 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  assert.ok(sys.vsoc.load(leaf, 1, { moduleName: "m0" }).ok);
  for (let i = 1; i <= depth; i++) {
    const wrapper = emitWasmModule({
      types: [noArgsI32],
      imports: [{ module: "m" + (i - 1), name: "run", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run",
        body: new CodeBuilder().i32Const(1).call(0).op(OP.I32_ADD).bytes }],
    });
    assert.ok(sys.vsoc.load(wrapper, 1, { moduleName: "m" + i }).ok);
  }
  return sys;
}

test("TEST-VSOC-78: first task dispatch cannot take over a direct call suspended after registration", () => {
  const sys = yieldingChain(false, 1);
  const task = sys.runGuest("queued", "run");
  assert.ok(task.ok);
  const v = sys.vsoc;
  assert.equal(v.callExport("run").kind, "yield");
  const caller = v.currentExecContext!.caller_task_id;
  const stop = v.lastOutcome;
  sys.coos.runUntilIdle(20);
  assert.ok(!sys.coos.getTaskState(task.value));
  assert.equal(v.lastOutcome, stop);
  assert.equal(v.currentExecContext!.caller_task_id, caller);
  assert.deepEqual(v.resume(100, true), { kind: "returned", values: [42] });
  sys.destroy();
});

test("TEST-VSOC-78: a task resumes its suspended export only if replacement failed", () => {
  for (const replace of [false, true]) {
    const sys = yieldingChain(false, 1);
    const { vsoc, coos } = sys;
    const task = sys.runGuest("guest", "run");
    assert.ok(task.ok);
    coos.runStep();
    assert.equal(vsoc.lastOutcome?.kind, "yield");
    const next = emitWasmModule({
      types: [noArgsI32],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().i32Const(7).bytes }],
    });
    assert.equal(vsoc.load(replace ? next : candidate).ok, replace);
    coos.runUntilIdle(20);
    assert.equal(coos.getTaskState(task.value), null);
    assert.doesNotMatch(sys.printk.decodedLines.join(""), /unhandled task exception/);
    assert.equal(vsoc.executionState, "stopped");
    if (replace) {
      assert.equal(vsoc.lastOutcome, null);
      assert.equal(vsoc.currentExecContext?.caller_task_id, undefined);
      assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [7] });
    } else {
      assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
    }
    sys.destroy();
  }
});

test("TEST-VSOC-78: an old task cannot resume a new call to the same export", () => {
  const sys = yieldingChain(false, 1);
  const { vsoc, coos } = sys;
  const task = sys.runGuest("guest", "run");
  assert.ok(task.ok);
  coos.runStep();
  assert.equal(vsoc.lastOutcome?.kind, "yield");
  assert.deepEqual(vsoc.resume(100, true), { kind: "returned", values: [42] });
  const stop = vsoc.callExport("run");
  assert.equal(stop.kind, "yield");
  const event = { vectorId: 1, sourceId: 0, causeCode: 1, payload0: 42, payload1: 0 };
  assert.ok(coos.notifyInterrupt(event));
  coos.runUntilIdle(20);
  assert.equal(coos.getTaskState(task.value), null);
  assert.doesNotMatch(sys.printk.decodedLines.join(""), /unhandled task exception/);
  assert.equal(vsoc.lastOutcome, stop);
  const pending: number[] = [];
  coos.deliverInterrupts(e => { pending.push(e.payload0); return true; });
  assert.deepEqual(pending, [42]);
  assert.equal(vsoc.resume().kind, "yield");
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
  sys.destroy();
});

test("TEST-INTP-93: both yield imports hand off the whole guest at every module depth", () => {
  for (const raw of [false, true]) for (const depth of [0, 1, 2]) {
    const sys = yieldingChain(raw, depth);
    const guest = sys.runGuest("guest", "run");
    assert.ok(guest.ok);
    const stops: number[] = [];
    assert.ok(sys.coos.registerTask("peer", "runtime", () => {
      assert.equal(sys.vsoc.lastOutcome?.kind, "yield");
      assert.deepEqual(sys.vsoc.callExport("run"), { kind: "busy" });
      let ctx = sys.vsoc.currentExecContext!;
      for (let i = 0; i < depth; i++) {
        assert.equal(ctx.suspendedChild?.stacks, ctx.stacks);
        ctx = ctx.suspendedChild!;
      }
      assert.equal(ctx.caller_task_id, guest.value);
      assert.equal(ctx.resumeIpc, undefined);
      stops.push(ctx.ip);
      return stops.length === 1 ? "yield" : "done";
    }).ok);
    sys.coos.runUntilIdle(20);
    assert.equal(stops.length, 2);
    assert.ok(stops[1]! > stops[0]!);
    assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [42] });
    assert.equal(sys.vsoc.currentExecContext!.suspendedChild, undefined);
    sys.destroy();
  }
});

test("TEST-INTP-93: module calls share the caller's step budget and continue policy", () => {
  const sys = yieldingChain(false, 2);
  const v = sys.vsoc;
  assert.equal(v.prepareExport("run", []), null);
  assert.equal(v.resume(2, false, true).kind, "yield");
  const mid = v.currentExecContext!.suspendedChild!;
  assert.equal(mid.operand_stack_pointer, mid.operand_stack_base);
  assert.equal(v.stepInstruction(), null);
  assert.equal(mid.operand_stack_pointer, mid.operand_stack_base + 1);
  assert.deepEqual(v.resume(100, true), { kind: "returned", values: [42] });
  sys.destroy();
});

test("TEST-INTP-93: a re-exported yield completes without fetching an absent body", () => {
  const sys = createSystem();
  const reexport = (module: string, name: string) => new Uint8Array([
    ...emitWasmModule({ types: [noArgsI32], imports: [{ module, name, kind: "func", typeIndex: 0 }], functions: [] }),
    ...encodeSection(7, [1, ...encodeString("run"), 0, 0]),
  ]);
  for (const [module, name] of [["wasi_snapshot_preview1", "sched_yield"], ["lib", "run"]] as const) {
    assert.ok(sys.vsoc.load(reexport(module, name), 1, { moduleName: module === "lib" ? "app" : "lib" }).ok);
    assert.equal(sys.vsoc.callExport("run").kind, "yield");
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "busy" });
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [0] });
  }
  sys.destroy();
});

test("TEST-INTP-93: a pending IPC completion and two yields resume one imported activation", () => {
  const sys = createSystem({ mode: "interpreter" });
  let sends = 0, polls = 0;
  sys.hostCalls.register("test", "wait", () => {
    sends++;
    return { kind: "ipc_wait", resume: () => ++polls === 1 ? undefined : 40 };
  }, noArgsI32);
  const leaf = emitWasmModule({
    types: [noArgsI32],
    imports: [
      { module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 },
      { module: "test", name: "wait", kind: "func", typeIndex: 0 },
    ],
    functions: [{ typeIndex: 0, locals: [], exportName: "work",
      body: new CodeBuilder().call(0).call(1).op(OP.I32_ADD).call(0).op(OP.I32_ADD).bytes }],
  });
  const app = emitWasmModule({
    types: [noArgsI32],
    imports: [{ module: "lib", name: "work", kind: "func", typeIndex: 0 }],
    table: { funcIndices: [0] },
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(2).i32Const(0).op(OP.CALL_INDIRECT).op(0).op(0).op(OP.I32_ADD).bytes }],
  });
  assert.ok(sys.vsoc.load(leaf, 1, { moduleName: "lib" }).ok);
  assert.ok(sys.vsoc.load(app, 1).ok);
  assert.equal(sys.vsoc.callExport("run").kind, "yield");
  assert.equal(sends, 0);
  assert.equal(sys.vsoc.resume().kind, "yield");
  assert.deepEqual(sys.vsoc.callExport("run"), { kind: "busy" });
  assert.deepEqual([sends, polls], [1, 0]);
  assert.equal(sys.vsoc.resume(100, true).kind, "yield");
  assert.equal(sys.vsoc.resume().kind, "yield");
  assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [42] });
  assert.deepEqual([sends, polls], [1, 2]);
  sys.destroy();
});

test("TEST-INTP-93: two calls taking one backedge each reach one shared yield threshold", () => {
  for (const imported of [false, true]) {
    const sys = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 2 } });
    const leaf = {
      typeIndex: 0, locals: [VALTYPE_I32] as const, exportName: "leaf",
      body: new CodeBuilder().loop()
        .localGet(0).i32Const(1).op(OP.I32_ADD).localTee(0).i32Const(2).op(OP.I32_LT_U).brIf(0)
        .end().i32Const(21).bytes,
    };
    const run = {
      typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().call(0).call(0).op(OP.I32_ADD).bytes,
    };
    if (imported) {
      const lib = emitWasmModule({ types: [noArgsI32], functions: [leaf] });
      assert.ok(sys.vsoc.load(lib, 1, { moduleName: "lib" }).ok);
    }
    const app = emitWasmModule({
      types: [noArgsI32],
      imports: imported ? [{ module: "lib", name: "leaf", kind: "func", typeIndex: 0 }] : [],
      functions: imported ? [run] : [leaf, run],
    });
    assert.ok(sys.vsoc.load(app, 1).ok);
    assert.equal(sys.vsoc.callExport("run").kind, "yield");
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-112: configured local records preserve wide words, padded indices and debugger cursors", () => {
  const value = 0x12345678_abcdef01n;
  for (const maxLocals of [1024, 1025]) for (const type of [VALTYPE_I32, VALTYPE_I64] as const) {
    const wide = type === VALTYPE_I64;
    const body = new CodeBuilder();
    if (wide) body.i64Const(value);
    else body.i32Const(42);
    const first = body.bytes.length;
    for (const op of [OP.LOCAL_TEE, OP.LOCAL_SET, OP.LOCAL_GET]) body.op(op).raw([255, 135, 128, 128, 0]);
    const sys = createSystem({ mode: "interpreter", enableRpn: false,
      config: { profileName: "test-host", runtimeArenaBytes: 32768, maxFunctionArguments: 0, maxLocals, localStackWords: 2048 } });
    const loaded = sys.vsoc.load(emitWasmModule({
      types: [{ params: [], results: [type] }],
      functions: [{ typeIndex: 0, locals: [...Array(1023).fill(VALTYPE_I64), type], exportName: "run", body: body.bytes }],
    }));
    assert.ok(loaded.ok);
    assert.equal(sys.vsoc.prepareExport("run"), null);
    const ctx = sys.vsoc.currentExecContext!;
    const start = ctx.ip + first;
    const rel = wide ? 9 : 1;
    const record = maxLocals === 1024 ? [wide ? 0xf7 : 0xb7, 0xfe] : [wide ? 0xf0 : 0xb0, 0xfe, 7];
    assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(rel)], [...record, ...record, ...record]);
    ctx.syncRelFromIp(start + 12);
    assert.equal(ctx.rel, rel + 2 * record.length);
    ctx.syncRelFromIp(start - first);
    for (let i = 0; i < 4; i++) {
      assert.equal(sys.vsoc.stepInstruction(), null);
      assert.deepEqual([ctx.ip, ctx.rel], [start + 6 * i, rel + record.length * i]);
    }
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [wide ? value : 42] });
    sys.destroy();
  }
});

test("TEST-INTP-113: padded global indices cross 4096 without truncating wide values", () => {
  for (const index of [4095, 4096]) {
    const value = 0x12345678_abcdef01n;
    const padded = index === 4095 ? [255, 159, 128, 128, 0] : [128, 160, 128, 128, 0];
    const body = new CodeBuilder().i64Const(value);
    const offset = body.bytes.length;
    body.op(OP.GLOBAL_SET).raw(padded).op(OP.GLOBAL_GET).raw(padded);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I64] }],
      globals: Array.from({ length: index + 1 }, () => ({ valType: VALTYPE_I64, mutable: true, initValue: 0n })),
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const sys = createSystem({ mode: "interpreter", enableRpn: false,
      config: { profileName: "test-host", runtimeArenaBytes: 262144, maxGlobals: index + 1 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.equal(sys.vsoc.prepareExport("run"), null);
    const ctx = sys.vsoc.currentExecContext!;
    const record = index === 4095 ? [0xef, 255] : [0xe0, 0, 16];
    assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(9)], [...record, ...record]);
    const start = ctx.ip;
    assert.ok(ctx.syncRelFromIp(start + offset + 6));
    assert.equal(ctx.rel, 9 + record.length);
    assert.ok(ctx.syncRelFromIp(start));
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [value] });
    assert.equal(ctx.globals[0], 0n);
    assert.equal(ctx.globals[index], value);
    sys.destroy();
  }
});

test("TEST-INTP-114: call indices 255 and 256 survive encoding, cursor recovery and dispatch", () => {
  for (const index of [255, 256]) for (const indirect of [false, true]) {
    const value = { params: [], results: [VALTYPE_I32] } as const;
    const body = new CodeBuilder();
    if (indirect) body.i32Const(0);
    const offset = body.bytes.length;
    if (indirect) body.callIndirect(index);
    else body.call(index);
    const after = body.bytes.length;
    const caller = { typeIndex: 0, locals: [], exportName: "run", body: body.i32Const(2).op(OP.I32_ADD).bytes };
    const leaf = { typeIndex: indirect ? index : 0, locals: [], body: new CodeBuilder().i32Const(40).bytes };
    const other = { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(0).bytes };
    const wasm = emitWasmModule({
      types: indirect ? [value, ...Array(index - 1).fill({ params: [], results: [] }), value] : [value],
      table: { funcIndices: [1] },
      functions: indirect ? [caller, leaf] : [caller, ...Array(index - 1).fill(other), leaf],
    });
    const native = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
    assert.ok(typeof native === "function");
    assert.equal(native(), 42);
    const sys = createSystem({ mode: "interpreter", enableRpn: false,
      config: { profileName: "test-host", runtimeArenaBytes: 262144,
        maxFunctions: indirect ? 2 : index + 1, maxTypes: indirect ? index + 1 : 1 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    assert.equal(sys.vsoc.prepareExport("run"), null);
    const ctx = sys.vsoc.currentExecContext!;
    const start = ctx.ip;
    const record = index === 255 ? [255] : [0, 1];
    assert.ok(ctx.syncRelFromIp(start + offset));
    const rel = ctx.rel;
    assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(rel, rel + record.length)], record);
    assert.ok(ctx.syncRelFromIp(start + after));
    assert.equal(ctx.rel, rel + record.length);
    assert.ok(ctx.syncRelFromIp(start));
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-115: seven bound handlers run without reading the module layout", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    table: { funcIndices: [0] },
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(14).bytes },
      { typeIndex: 0, locals: [VALTYPE_I32], exportName: "run",
        body: new CodeBuilder().call(0).localTee(0).globalSet(0).globalGet(0).localSet(0)
          .localGet(0).i32Const(0).op(OP.CALL_INDIRECT).raw([0, 0]).op(OP.I32_ADD)
          .globalGet(0).op(OP.I32_ADD).bytes },
    ],
  });
  for (const enableRpn of [false, true]) for (let mask = 0; mask < 16; mask++) {
    const sys = createSystem({ mode: "interpreter", enableRpn, config: {
      profileName: "test-host", maxFunctionArguments: 0, maxLocals: mask & 1 ? 1025 : 1024,
      maxGlobals: mask & 2 ? 4097 : 4096, maxFunctions: mask & 4 ? 257 : 256,
      maxTypes: mask & 8 ? 257 : 256, floatMode: mask & 4 ? "fast" : "strict",
    } });
    const runner = sys.vsoc["interpreter"];
    const table = runner["handlers"];
    assert.equal(table.length, 256);
    assert.ok(Object.isFrozen(table));
    assert.equal(runner.callbackRunner()["handlers"], table);
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    Object.defineProperty(loaded.value, "slots", {
      get() { assert.fail("dispatch consulted module layout"); },
    });
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-116: plain i32.const uses one byte exactly for one-byte signed LEB", () => {
  const body = new CodeBuilder();
  const cases: [number, number[], number[]][] = [];
  for (let bits = 0; bits < 128; bits++) {
    cases.push([bits < 64 ? bits : bits - 128, [bits], [128 + bits]]);
  }
  cases.push(
    [-65, [0xbf, 0x7f], [3, 0xbf, 255, 255, 255]],
    [64, [0xc0, 0], [3, 64, 0, 0, 0]],
    [-1, [255, 127], [3, 255, 255, 255, 255]],
    [8192, [128, 192, 0], [4, 0, 32, 0, 0]],
    [1048576, [128, 128, 192, 0], [5, 0, 0, 16, 0]],
    [42, [0xaa, 128, 128, 128, 0], [6, 42, 0, 0, 0]],
    [-2147483648, [128, 128, 128, 128, 120], [6, 0, 0, 0, 128]],
    [2147483647, [255, 255, 255, 255, 7], [6, 255, 255, 255, 127]],
  );
  for (const [, leb] of cases) body.op(OP.I32_CONST).raw(leb).op(OP.DROP);
  const wasm = emitWasmModule({ types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }] });
  const sys = createSystem({ mode: "interpreter", enableRpn: false });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("run"), null);
  const ctx = sys.vsoc.currentExecContext!;
  const pool = ctx.currentFuncBody.annotationPool;
  assert.deepEqual([...pool], cases.flatMap(([, , bytes]) => [...bytes, 1]));
  let pc = ctx.ip, rel = 0;
  for (const [value, leb, bytes] of cases) {
    assert.equal(sys.vsoc.stepInstruction(), null);
    pc += 1 + leb.length;
    rel += bytes.length;
    assert.deepEqual([ctx.ip, ctx.rel, ctx.operandStackWords[0]! | 0], [pc, rel, value]);
    assert.ok(ctx.syncRelFromIp(pc));
    assert.equal(ctx.rel, rel);
    assert.equal(sys.vsoc.stepInstruction(), null);
    pc++;
    rel++;
  }
  assert.equal(rel, pool.length);
  assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [] });
  sys.destroy();
});

test("TEST-INTP-116: JIT and interpreter advance past mixed i32.const encodings", () => {
  const body = new CodeBuilder().i32Const(-64).i32Const(64).op(OP.I32_ADD)
    .op(OP.I32_CONST).raw([0xaa, 128, 128, 128, 0]).op(OP.I32_ADD)
    .i32Const(-1).op(OP.I32_ADD).localSet(0).localGet(0).op(OP.RETURN);
  const wasm = emitWasmModule({ types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: body.bytes }] });
  const native = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run as () => number;
  assert.equal(native(), 41);
  for (const enableRpn of [false, true]) for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode, enableRpn, config: { jitHotThreshold: 1 }, measureInstructions: true });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("run", []), { kind: "returned", values: [41] });
    if (mode === "jit") assert.ok(sys.jit!.stats.measurement!.traceHits > 0, `missing JIT hit with enableRpn=${enableRpn}`);
    sys.destroy();
  }
});
