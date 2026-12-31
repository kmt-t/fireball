import type { ModuleBlock, WasmModuleView } from "../src/tier2_runtime/wasm/module.ts";
import { jitWork, loaderIntervals, priceJitWork } from "../src/tier3_plugins/jit/jit_work.ts";
import { registerShmTasks } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import {
  TRAP_DIV_ZERO,
  TRAP_INT_OVERFLOW,
  TRAP_OOB_ACCESS,
  TRAP_UNREACHABLE,
  TRAP_UNSUPPORTED,
  YIELD_REASON,
} from "../src/tier2_runtime/execution_context.ts";
import {
  EVENT_EXPORT_OK, EVENT_HEADER_BYTES, EVENT_RECORD_BYTES, EVENT_FLAG_JIT,
  EVENT_KIND_FUNCTION_EXIT, EVENT_KIND_JIT_EXIT, EVENT_KIND_TRAP,
} from "../src/tier2_runtime/observability.ts";
import { BLOCK_INDEX_NONE, JIT_REF_UNOBSERVED } from "../src/tier2_runtime/plugin.ts";
import { WASM_PAGE_SIZE } from "../src/tier2_runtime/vmmio.ts";
import { WordSummary } from "../src/tier2_runtime/wasm/stack_effect.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import {
  CommonCodeRegion,
  ThreeBankCodeCache,
} from "../src/tier3_plugins/jit/jit_cache.ts";
import { traceSource, instantiateCommonBoundTrace, compileBasicBlockTrace, compileLoopTrace, planBasicBlockTrace, TraceBuilder, WASM32_STENCILS } from "../src/tier3_plugins/jit/jit_compiler.ts";
import { opcodeBenefitScore } from "../src/tier3_plugins/jit/jit_runtime.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

// Test fixtures select blocks by shape. Production supplies both indices directly.
function sourceFor(mod: WasmModuleView, block: ModuleBlock) {
  const body = mod.functions.find(f => f.startPc <= block.headPc && block.headPc < f.endPc)!;
  return traceSource(mod, body, mod.blocks.indexOf(block));
}

function buildSumLoopWasm(): Uint8Array {
  return emitWasmModule({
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
}

function buildMemFillSumWasm(): Uint8Array {
  return emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1, maxPages: 4 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32],
        exportName: "fill_sum",
        body: new CodeBuilder()
          .loop()
          .localGet(1).i32Const(2).op(OP.I32_SHL)
          .localGet(1).i32Const(1).op(OP.I32_SHL)
          .i32Store(0)
          .localGet(2)
          .localGet(1).i32Const(2).op(OP.I32_SHL).i32Load(0)
          .op(OP.I32_ADD).localSet(2)
          .localGet(1).i32Const(1).op(OP.I32_ADD).localTee(1)
          .localGet(0).op(OP.I32_LT_U)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
}

function buildRpnFoldDropLoopWasm(): Uint8Array {
  return emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "fold_loop",
        body: new CodeBuilder()
          .loop()
          .i32Const(99).op(OP.DROP)
          .localGet(1).localSet(1)
          .localGet(1)
          .i32Const(2).i32Const(3).op(OP.I32_ADD).i32Const(1).op(OP.I32_MUL).i32Const(0).op(OP.I32_ADD)
          .op(OP.I32_ADD)
          .localSet(1)
          .localGet(0).i32Const(0).op(OP.I32_ADD).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
}

test("wasm32 JIT matches Interpreter on scalar loop and reports static/dynamic instruction counts", () => {
  const wasm = buildSumLoopWasm();
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 64 }, measureInstructions: true });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  let expected = interp.vsoc.callExport("sum", [100]);
  while (expected.kind === "yield") {
    expected = interp.vsoc.resume();
  }
  let actual = jit.vsoc.callExport("sum", [100]);
  assert.ok(actual.kind === "yield" && actual.reason === YIELD_REASON.backedge);
  const stats = jit.jit!.stats;
  assert.equal(stats.measurement!.traceHits, 1);
  assert.equal(stats.measurement!.chainHits, 0);
  actual = jit.vsoc.resume();
  assert.deepEqual(expected, { kind: "returned", values: [5050] });
  assert.deepEqual(actual, expected);

  assert.equal(stats.compilations, 1);
  assert.equal(stats.measurement!.traceHits, 2);
  assert.equal(stats.measurement!.chainHits, 0);
  assert.ok(stats.staticInstructionsTotal > 0);
  assert.ok(stats.measurement!.dynamicInstructionsTotal > 0n);
  assert.ok(stats.codeBytesTotal > 0);

  const second = jit.vsoc.callExport("sum", [10]);
  assert.deepEqual(second, { kind: "returned", values: [55] });
  assert.equal(stats.measurement!.traceHits, 3);
});

test("wasm32 JIT shares linear memory with guest and matches Interpreter side effects", () => {
  const wasm = buildMemFillSumWasm();
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  const r1 = interp.vsoc.callExport("fill_sum", [16]);
  const r2 = jit.vsoc.callExport("fill_sum", [16]);
  assert.deepEqual(r2, r1);
  assert.deepEqual(r2, { kind: "returned", values: [240] });
  assert.deepEqual(jit.vsoc.currentMemory!.readSlice(0, 64), interp.vsoc.currentMemory!.readSlice(0, 64));
  assert.equal(jit.jit!.stats.compilations, 1);
  assert.ok(jit.jit!.stats.measurement!.dynamicInstructionsTotal > 100n);
});

test("JIT compiles redundant arithmetic loop via stencil path and matches Interpreter", () => {
  const wasm = buildRpnFoldDropLoopWasm();
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, enableRpn: true });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(interpRpn.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  const expected = interp.vsoc.callExport("fold_loop", [50]);
  assert.deepEqual(expected, { kind: "returned", values: [250] });
  assert.deepEqual(interpRpn.vsoc.callExport("fold_loop", [50]), expected);
  assert.deepEqual(jit.vsoc.callExport("fold_loop", [50]), expected);
  assert.equal(jit.jit!.stats.compilations, 1);
  assert.ok(jit.jit!.stats.staticInstructionsTotal > 0);
  assert.ok(jit.jit!.stats.bodyBytesTotal < jit.jit!.stats.codeBytesTotal);
});

test("ThreeBankCodeCache enforces Oldest execute-only and unlink-on-eviction", () => {
  const cache = new ThreeBankCodeCache(100);

  const e0 = cache.insert(64, 80, 80);
  cache.rotateAndEvictOldest();

  const e1 = cache.insert(80, 96, 80); // now in active while e0 is in warm
  assert.equal(cache.linkChain(e1.slotId, e0.slotId), true);

  cache.rotateAndEvictOldest(); // e0 moves to oldest, e1 moves to warm
  const e2 = cache.insert(96, null, 80); // e2 in active
  // New chain targeting Oldest (e0) must be rejected ({JIT_OldestExecuteOnly})
  assert.equal(cache.linkChain(e2.slotId, e0.slotId), false);
  assert.equal(cache.stats.rejectedOldestChains, 1);

  // Evict old Oldest (e0): e1's inbound chain to e0 is unlinked locally (no dangling chain!)
  cache.rotateAndEvictOldest();
  assert.equal(cache.getEntryBySlot(e0.slotId), undefined);
  assert.equal(e1.chainTargetSlot, null);
  assert.equal(cache.stats.unlinkedChains, 1);
  assert.equal(cache.hasDanglingChain(), false);
});

test("JIT stencil compiler matches Interpreter on scalar loop with yield/resume", () => {
  const wasm = buildSumLoopWasm();
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  let jRes = jit.vsoc.callExport("sum", [100]);
  assert.equal(jRes.kind, "yield");
  while (jRes.kind === "yield") jRes = jit.vsoc.resume();
  let iRes = interp.vsoc.callExport("sum", [100]);
  while (iRes.kind === "yield") iRes = interp.vsoc.resume();

  assert.deepEqual(jRes, { kind: "returned", values: [5050] });
  assert.deepEqual(iRes, { kind: "returned", values: [5050] });
  assert.ok(jit.jit!.stats.staticInstructionsTotal > 0);
  assert.ok(jit.jit!.stats.measurement!.dynamicInstructionsTotal > 0n);
});

function buildTwoLoopsWasm(): Uint8Array {
  // Both loops accumulate in local 2. The second adds 10 per iteration.
  return emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32], // local 2 = acc
        exportName: "two_loops",
        body: new CodeBuilder()
          .loop()
          .localGet(2).localGet(0).op(OP.I32_ADD).localSet(2)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .loop()
          .localGet(2).i32Const(10).op(OP.I32_ADD).localSet(2)
          .localGet(1).i32Const(1).op(OP.I32_SUB).localTee(1)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
}

test("TEST-INTP-101: unlinked resident successor runs once before yielding, with no chain hit", () => {
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn, measureInstructions: true,
      config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 8, jitMaxInboundChainsPerBank: 0 } });
    const v = sys.vsoc;
    assert.ok(v.load(buildTwoLoopsWasm()).ok && sys.jit);
    assert.deepEqual(v.callExport("two_loops", [5, 4]), { kind: "returned", values: [55] });
    const { stats, commonCode } = sys.jit;
    assert.ok(commonCode);
    assert.equal(stats.compilations, 2);
    assert.equal(commonCode.getChainTarget(0), commonCode.exitSlot);
    const hits = stats.measurement!.traceHits;
    const out = v.prepareExport("two_loops", [1, 9]);
    assert.ok(out?.kind === "yield" && out.reason === YIELD_REASON.backedge);
    const ctx = v.currentExecContext!;
    assert.equal(ctx.current_block?.jit!.cacheReference, 1);
    assert.equal(ctx.ip, ctx.current_block?.headPc);
    assert.equal(ctx.rel, ctx.current_block?.entryRel);
    assert.equal(ctx.operand_stack_pointer, ctx.current_operand_stack_base);
    assert.equal(ctx.readLocalValue(2), 81);
    assert.equal(stats.measurement!.traceHits - hits, 2);
    assert.deepEqual(v.resume(), { kind: "returned", values: [91] });
    assert.equal(stats.measurement!.traceHits - hits, 3);
    assert.equal(stats.measurement!.chainHits, 0);
    sys.destroy();
  }
});

test("TEST-JITC-68: adjacent loop exits use a head followed by an interior opcode", () => {
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn });
    const loaded = sys.vsoc.load(buildTwoLoopsWasm());
    assert.ok(loaded.ok && sys.jit?.commonCode);
    const common = sys.jit.commonCode;
    const mod = loaded.value;
    const loops = mod.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
    const exits = loops.map((loop, slot) => {
      const trace = compileLoopTrace(mod, sourceFor(mod, loop), slot, 64, 1, common, { enableRpn });
      assert.ok(trace.ok);
      return trace.value.exits;
    });
    const second = loops[1]!;
    assert.equal(mod.loopExits[loops[0]!.jit!.loopIndex]!.loopEndPc + 1, second.headPc);
    const pc = mod.loopExits[second.jit!.loopIndex]!.loopEndPc + 1;
    const inside = mod.blocks.find(b => b.headPc < pc && pc < sourceFor(mod, b).endPc);
    assert.ok(inside);
    assert.deepEqual(exits, [
      { primary: { kind: "head", blockIndex: mod.blocks.indexOf(second) } },
      { primary: { kind: "opcode", blockIndex: mod.blocks.indexOf(inside), pc, rel: mod.loopExits[second.jit!.loopIndex]!.loopExitRel } },
    ]);
    sys.destroy();
  }
});

test("TEST-JITR-150: linked and unlinked conditional exits resume at the same cursor", () => {
  // Keep a live stack word below the condition and both loops.
  const body = new CodeBuilder().i32Const(42).block().end().localGet(0).i32Const(5).op(OP.I32_GT_S).if_();
  const arm = (inc: number) => body.loop()
    .localGet(2).i32Const(inc).op(OP.I32_ADD).localSet(2)
    .localGet(1).i32Const(1).op(OP.I32_SUB).localTee(1).brIf(0).end();
  arm(3).else_();
  arm(7).end().localGet(2).op(OP.I32_ADD);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "go", body: body.bytes }],
  });
  const run = (enableRpn: boolean, linked: boolean) => {
    const sys = createSystem({ mode: "jit", enableRpn, measureInstructions: true,
      config: { jitMaxInboundChainsPerBank: linked ? 32 : 0, jitHotThreshold: 1, loopBackedgeYieldThreshold: 2 } });
    const v = sys.vsoc;
    const loaded = v.load(wasm);
    assert.ok(loaded.ok && sys.jit);
    const { stats } = sys.jit;
    const loops = loaded.value.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
    const blocks = loaded.value.blocks;
    const skipped = blocks.find((b, i) => b.nextBlockIndex > i + 1 &&
      b.nextBlockIndex < blocks.length)!;
    assert.ok(skipped);
    const physical = blocks[blocks.indexOf(skipped) + 1]!;
    assert.equal(loaderIntervals(loaded.value, sourceFor(loaded.value, skipped)).prefix.annotations,
      BigInt(physical.entryRel - skipped.entryRel));
    const snapshots = [];
    for (const warmup of [true, false]) for (const arg of [0, 7]) {
      const target = loops[arg > 5 ? 0 : 1]!;
      const inc = arg > 5 ? 3 : 7;
      const { apiCalls } = stats;
      const { chainHits, traceHits, dynamicInstructionsTotal } = stats.measurement!;
      const stop = v.callExport("go", [arg, 3]);
      assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.backedge);
      const ctx = v.currentExecContext!;
      const snapshot = {
        block: ctx.current_block_index, pc: ctx.ip, rel: ctx.rel, backedges: ctx.loop_jump_count,
        operands: Array.from(ctx.operandStackWords.subarray(ctx.current_operand_stack_base, ctx.operand_stack_pointer)),
        remaining: ctx.readLocalValue(1), sum: ctx.readLocalValue(2),
      };
      assert.deepEqual(snapshot, { block: blocks.indexOf(target), pc: target.headPc, rel: target.entryRel,
        backedges: 0, operands: [42], remaining: 1, sum: 2 * inc });
      if (!warmup) {
        assert.equal(stats.measurement!.chainHits - chainHits, linked ? 1 : 0);
        assert.equal(stats.measurement!.traceHits - traceHits, 2);
        if (linked) {
          const { run } = jitWork(sys.config, loaded.value, sourceFor(loaded.value, target), true);
          assert.ok(BigInt(stats.measurement!.traceHits - traceHits) <= run.entries);
          assert.ok(BigInt(stats.apiCalls - apiCalls) <= run.apiCalls);
          assert.ok(stats.measurement!.dynamicInstructionsTotal - dynamicInstructionsTotal <= run.operations);
        }
        snapshots.push(snapshot);
      }
      assert.deepEqual(v.resume(), { kind: "returned", values: [42 + 3 * inc] });
      assert.equal(stats.measurement!.traceHits - traceHits, 3);
    }
    sys.destroy();
    return snapshots;
  };
  for (const enableRpn of [false, true]) assert.deepEqual(run(enableRpn, true), run(enableRpn, false));
});

test("TEST-JITR-12 / TEST-JITR-13: adjacent loops link in either promotion order without idle", () => {
  for (const first of [0, 1]) {
    const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
    const loaded = sys.vsoc.load(buildTwoLoopsWasm());
    assert.ok(loaded.ok && sys.jit?.commonCode);
    const loops = loaded.value.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
    const { stats, commonCode } = sys.jit;
    const run = (a: number, b: number) => assert.deepEqual(sys.vsoc.callExport("two_loops", [a, b]),
      { kind: "returned", values: [a * (a + 1) / 2 + 10 * b] });
    run(2 - first, 1 + first);
    assert.equal(stats.compilations, 1);
    assert.equal(loops[first]!.jit!.cacheReference, 0);
    assert.equal(loops[1 - first]!.jit!.cacheReference, 72);
    run(1, 1);
    assert.equal(stats.compilations, 2);
    assert.deepEqual(loops.map(b => b.jit!.cacheReference), [first, 1 - first]);
    assert.equal(commonCode.getChainTarget(first), 1 - first);
    const hits = stats.measurement!.chainHits;
    run(1, 1);
    assert.equal(stats.measurement!.chainHits, hits + 1);
    assert.equal(stats.compilations, 2);
    sys.destroy();
  }
});

test("TEST-JITR-138: count both linked traces before the second yields and resume as a new entry", () => {
  const sys = createSystem({ mode: "jit", measureInstructions: true,
    config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 8 } });
  const v = sys.vsoc;
  assert.ok(v.load(buildTwoLoopsWasm()).ok && sys.jit);
  assert.deepEqual(v.callExport("two_loops", [5, 4]), { kind: "returned", values: [55] });
  const { stats, commonCode } = sys.jit;
  assert.ok(commonCode);
  assert.equal(commonCode.getChainTarget(0), 1);
  const { traceHits, chainHits } = stats.measurement!;
  const out = v.callExport("two_loops", [1, 9]);
  assert.ok(out.kind === "yield" && out.reason === YIELD_REASON.backedge);
  assert.equal(commonCode.lastExitSlot, 1);
  assert.equal(v.currentExecContext!.readLocalValue(2), 81);
  assert.equal(stats.measurement!.traceHits - traceHits, 2);
  assert.equal(stats.measurement!.chainHits - chainHits, 1);
  assert.deepEqual(v.resume(), { kind: "returned", values: [91] });
  assert.equal(stats.measurement!.traceHits - traceHits, 3);
  assert.equal(stats.measurement!.chainHits - chainHits, 1);
  sys.destroy();
});

test("Wasm32JitPlugin links adjacent loop traces at runtime and unlinks cleanly on eviction", () => {
  const wasm = buildTwoLoopsWasm();
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(interp.vsoc.load(wasm).ok);
  const loaded = jit.vsoc.load(wasm);
  assert.ok(loaded.ok);

  const expected1 = interp.vsoc.callExport("two_loops", [5, 4]);
  assert.deepEqual(expected1, { kind: "returned", values: [55] });
  assert.deepEqual(jit.vsoc.callExport("two_loops", [5, 4]), expected1);
  assert.equal(jit.jit!.stats.compilations, 2);

  // Second call enters loop1 and tail-calls straight into loop2 via return_call_indirect -> exit_stub(1)
  const common = jit.jit!.commonCode!;
  assert.ok(common.codeBytes <= 2048);
  const beforeHits = jit.jit!.stats.measurement!.traceHits;
  const expected2 = interp.vsoc.callExport("two_loops", [3, 2]);
  assert.deepEqual(expected2, { kind: "returned", values: [26] });
  assert.deepEqual(jit.vsoc.callExport("two_loops", [3, 2]), expected2);
  assert.equal(common.lastExitSlot, 1); // proved slot 0 tail-called slot 1 -> exit_stub
  assert.ok(jit.jit!.stats.measurement!.chainHits >= 1);
  assert.equal(jit.jit!.stats.measurement!.traceHits - beforeHits, 2); // prevents missed_chain

  // Evict both traces via 3 rotations -> chain targets reset to EXIT_SLOT, no dangling chain
  const cache = jit.jit!.codeCache!;
  const block0 = loaded.value.blocks[loaded.value.functions[0]!.entryBlockIndex]!;
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(cache.hasDanglingChain(), false);
  assert.equal(common.getChainTarget(0), common.exitSlot);
  assert.equal(block0.jit!.cacheReference, 73);
  assert.deepEqual(jit.vsoc.callExport("two_loops", [4, 3]), { kind: "returned", values: [40] });
});

test("Wasm32JitPlugin lowers global.get via Runtime API and excludes escaping-branch compile failures", () => {
  // global.get now compiles cleanly via RUNTIME_API_STENCIL (no unsupported_opcode drop!)
  const globalWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 7 }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "with_global",
        body: new CodeBuilder()
          .loop()
          .localGet(1).globalGet(0).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });

  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  const loaded = jit.vsoc.load(globalWasm);
  assert.ok(loaded.ok);
  assert.deepEqual(jit.vsoc.callExport("with_global", [10]), { kind: "returned", values: [70] });
  assert.equal(jit.jit!.stats.compilations, 1);
  assert.ok(jit.jit!.stats.apiCalls >= 1);

  // Escaping branch fails compilation once and permanently resets block to 0xfe (UNOBSERVED)
  const escapingWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "esc",
        body: new CodeBuilder()
          .block()
          .loop()
          .localGet(1).localGet(0).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .op(OP.I32_EQZ).brIf(1) // escapes enclosing loop into outer block
          .br(0)
          .end()
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const escJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  const escLoaded = escJit.vsoc.load(escapingWasm);
  assert.ok(escLoaded.ok);
  const loopBlock = escLoaded.value.blocks.find((b) => b.jit!.loopIndex !== BLOCK_INDEX_NONE)!;
  assert.deepEqual(escJit.vsoc.callExport("esc", [5]), { kind: "returned", values: [15] });
  assert.equal(escJit.jit!.stats.compileFailures, 1);
  assert.equal(loopBlock.jit!.cacheReference, JIT_REF_UNOBSERVED);

  // Bounded descriptor slot reuse (descriptor_slots_never_overflow)
  const cache = new ThreeBankCodeCache(160);
  for (let i = 0; i < 300; i += 1) {
    const entry = cache.insert(i * 16, null, 40);
    assert.ok(entry.slotId >= 0 && entry.slotId < cache.numBuffers * cache.bankEntryCapacity);
  }
  assert.equal(cache.hasDanglingChain(), false);
});

test("Runtime API abort contract traps div-by-zero and unreachable with exact trap code", () => {
  const divWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "div_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(2).i32Const(100).localGet(1).op(OP.I32_DIV_S).op(OP.I32_ADD).localSet(2)
          .localGet(1).i32Const(1).op(OP.I32_SUB).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(jit.vsoc.load(divWasm).ok);
  const trapRes = jit.vsoc.callExport("div_loop", [5, 2]); // iter 3 divides by 0 inside compiled JIT trace!
  assert.equal(trapRes.kind, "trap");
  if (trapRes.kind === "trap") assert.equal(trapRes.trapCode, TRAP_DIV_ZERO);

  const unreachWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [] }],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "unreach_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(0).i32Const(1).op(OP.I32_EQ)
          .if_()
          .op(OP.UNREACHABLE)
          .end()
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .bytes,
      },
    ],
  });
  const uJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(uJit.vsoc.load(unreachWasm).ok);
  const uTrap = uJit.vsoc.callExport("unreach_loop", [4]);
  assert.equal(uTrap.kind, "trap");
  if (uTrap.kind === "trap") assert.equal(uTrap.trapCode, TRAP_UNREACHABLE);
});

test("Stencil TraceBuilder enforces body limit and routes i32.popcnt through common runtimeApiTable", () => {
  // TraceBuilder rejects output exceeding fixed FB_CONF_JIT_MAX_BODY_BYTES budget
  const tiny = new TraceBuilder(new Uint8Array(2), 2, 0);
  assert.equal(tiny.emitStencil(WASM32_STENCILS[OP.I32_ADD]!), true);
  assert.equal(tiny.emitPatchedU32(WASM32_STENCILS[OP.LOCAL_GET]!, 1), false);
  assert.equal(tiny.overflowed, true);

  // i32.popcnt compiles via RUNTIME_API_STENCIL (env.api[0]), matching Interpreter
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "pop_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(1).localGet(0).op(OP.I32_POPCNT).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(interp.vsoc.load(wasm).ok);
  const loaded = jit.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const expected = interp.vsoc.callExport("pop_loop", [15]);
  const actual = jit.vsoc.callExport("pop_loop", [15]);
  assert.deepEqual(actual, expected);
  assert.equal(jit.jit!.stats.compilations, 1);

  const common = jit.jit!.commonCode!;
  const compiled = compileLoopTrace(
    loaded.value,
    sourceFor(loaded.value, loaded.value.blocks[loaded.value.functions[0]!.entryBlockIndex]!),
    0,
    64,
    1,
    common,
  );
  assert.ok(compiled.ok);
  assert.equal(compiled.value.usesRuntimeApi, true);
  assert.ok(common.codeBytes <= 2048);
});

test("JIT fails closed on mid-trace call and compiles i64 global via typed Runtime API", () => {
  const callWasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().localGet(0).i32Const(2).op(OP.I32_MUL).bytes },
      {
        typeIndex: 1,
        locals: [VALTYPE_I32],
        exportName: "loop_call",
        body: new CodeBuilder()
          .loop()
          .localGet(1).localGet(0).call(0).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(interp.vsoc.load(callWasm).ok);
  assert.ok(jit.vsoc.load(callWasm).ok);
  assert.deepEqual(jit.vsoc.callExport("loop_call", [5]), interp.vsoc.callExport("loop_call", [5]));
  assert.deepEqual(jit.vsoc.callExport("loop_call", [5]), { kind: "returned", values: [30] });
  assert.ok(jit.jit!.stats.compilations >= 1);
  assert.equal(jit.jit!.stats.compileFailures, 0);

  const i64GlobalWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
    globals: [{ valType: VALTYPE_I64, mutable: true, initValue: 0x1_0000_0005n }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I64],
        exportName: "loop_g64",
        body: new CodeBuilder()
          .loop()
          .localGet(1).globalGet(0).op(OP.I64_ADD).localSet(1)
          .globalGet(0).i64Const(1n).op(OP.I64_ADD).globalSet(0)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const gInterp = createSystem({ mode: "interpreter" });
  const gJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(gInterp.vsoc.load(i64GlobalWasm).ok);
  assert.ok(gJit.vsoc.load(i64GlobalWasm).ok);
  assert.deepEqual(gJit.vsoc.callExport("loop_g64", [5]), gInterp.vsoc.callExport("loop_g64", [5]));
  // Second call runs compiled trace preserving full 64-bit value (no truncation!)
  assert.deepEqual(gJit.vsoc.callExport("loop_g64", [5]), gInterp.vsoc.callExport("loop_g64", [5]));
  assert.equal(gJit.jit!.stats.compilations, 1);
  assert.equal(gJit.jit!.stats.compileFailures, 0);
  assert.ok(gJit.jit!.stats.apiCalls >= 1);
});

test("TEST-INTP-100: Runtime API handles f32/f64 globals, div_u/rem_s/rem_u, memory.grow, and 0xFC inside JIT loops", () => {
  const floatGlobalWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_F64] }],
    globals: [
      { valType: VALTYPE_F32, mutable: true, initValue: 1.5 },
      { valType: VALTYPE_F64, mutable: true, initValue: 2.25 },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_F64],
        exportName: "loop_f",
        body: new CodeBuilder()
          .loop()
          .localGet(1).globalGet(0).op(OP.F64_PROMOTE_F32).globalGet(1).op(OP.F64_ADD).op(OP.F64_ADD).localSet(1)
          .globalGet(0).f32Const(0.5).op(OP.F32_ADD).globalSet(0)
          .globalGet(1).f64Const(0.25).op(OP.F64_ADD).globalSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const fInterp = createSystem({ mode: "interpreter" });
  const fJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(fInterp.vsoc.load(floatGlobalWasm).ok);
  assert.ok(fJit.vsoc.load(floatGlobalWasm).ok);
  assert.deepEqual(fJit.vsoc.callExport("loop_f", [4]), fInterp.vsoc.callExport("loop_f", [4]));
  assert.deepEqual(fJit.vsoc.callExport("loop_f", [4]), fInterp.vsoc.callExport("loop_f", [4]));
  assert.equal(fJit.jit!.stats.compilations, 1);

  const arithApiWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1, maxPages: 4 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "arith_grow",
        body: new CodeBuilder()
          .loop()
          .localGet(1)
          .localGet(0).i32Const(3).op(OP.I32_DIV_U)
          .localGet(0).i32Const(5).op(OP.I32_REM_U)
          .localGet(0).i32Const(-3).op(OP.I32_REM_S)
          .op(OP.I32_ADD).op(OP.I32_ADD).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_EQ)
          .if_()
          .i32Const(1).op(OP.MEMORY_GROW).raw([0x00]).op(OP.DROP)
          .end()
          .i32Const(0).i32Const(0x2a).i32Const(4).memoryFill()
          .i32Const(16).i32Const(0).i32Const(4).memoryCopy()
          .localGet(1).i32Const(16).i32Load(0).f32Const(3.75).truncSatF32S().op(OP.I32_ADD).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const aInterp = createSystem({ mode: "interpreter", config: { maxLinearMemoryPages: 2 } });
  const aJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2, maxLinearMemoryPages: 2 } });
  assert.ok(aInterp.vsoc.load(arithApiWasm).ok);
  assert.ok(aJit.vsoc.load(arithApiWasm).ok);
  // The first growth succeeds. The same trace then reaches the configured limit.
  for (const before of [1, 2]) {
    assert.equal(aJit.vsoc.currentMemory?.pageCount, before);
    const expected = aInterp.vsoc.callExport("arith_grow", [6]);
    assert.equal(expected.kind, "returned");
    assert.deepEqual(aJit.vsoc.callExport("arith_grow", [6]), expected);
    for (const { vsoc } of [aInterp, aJit]) {
      assert.equal(vsoc.currentMemory?.pageCount, 2);
      assert.equal(vsoc.currentExecContext?.linear_memory_size, 2 * WASM_PAGE_SIZE);
    }
  }
  assert.equal(aJit.jit!.stats.compilations, 1);
  assert.ok(aJit.jit!.stats.apiCalls >= 4);
});

test("JIT fails closed on local_pool_exhausted and body_too_large, and rotates 3-bank cache on overflow", () => {
  // 9 i32 locals exceed POOL_I32_CAP (8) -> clean fallback to Interpreter
  const manyLocalsWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32],
        exportName: "many",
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
  const mJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(mJit.vsoc.load(manyLocalsWasm).ok);
  assert.deepEqual(mJit.vsoc.callExport("many", [5]), { kind: "returned", values: [15] });
  assert.equal(mJit.jit!.stats.compileFailures, 1);

  // Tiny jitMaxBodyBytes -> clean fallback to Interpreter
  const smallBodyJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2, jitMaxBodyBytes: 8 } });
  assert.ok(smallBodyJit.vsoc.load(buildSumLoopWasm()).ok);
  assert.deepEqual(smallBodyJit.vsoc.callExport("sum", [10]), { kind: "returned", values: [55] });
  assert.equal(smallBodyJit.jit!.stats.compileFailures, 1);

  // TEST-JITR-139: a valid body can still exceed one bank after packaging.
  const tiny = createSystem({ mode: "jit", config: {
    jitHotThreshold: 2, jitCommonCodeBytes: 8192 - 3 * 32, jitBankSize: 32,
  } });
  assert.ok(tiny.vsoc.load(buildSumLoopWasm()).ok);
  assert.deepEqual(tiny.vsoc.callExport("sum", [10]), { kind: "returned", values: [55] });
  assert.equal(tiny.jit!.stats.compileFailures, 1);
  assert.equal(tiny.jit!.stats.compilations, 0);
  tiny.destroy();

  // Automatic rotation when active bank byte capacity fills up
  const cache = new ThreeBankCodeCache(100);
  cache.insert(0, null, 60);
  cache.insert(16, null, 60); // overflows active bank (120 > 100) -> rotates
  cache.insert(32, null, 60);
  cache.insert(48, null, 60); // forces rotation + eviction
  assert.ok(cache.stats.rotations >= 2);
  assert.equal(cache.hasDanglingChain(), false);
});

test("TEST-INTP-96: only the untaken br_if observes and enters the fallthrough trace", () => {
  const body = new CodeBuilder().block().localGet(0).brIf(0);
  for (let i = 0; i < 8; i++) body.localGet(1).i32Const(1).op(OP.I32_ADD).localSet(1);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: body.end().localGet(1).bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 3 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok && sys.jit);
    const blocks = loaded.value.blocks;
    const next = blocks[blocks[0]!.nextBlockIndex]!;
    assert.equal(next.jit!.cacheReference, 74);
    for (let count = 1; count <= 3; count++) {
      assert.deepEqual(sys.vsoc.callExport("run", [0]), { kind: "returned", values: [8] });
      assert.deepEqual(sys.vsoc.callExport("run", [1]), { kind: "returned", values: [0] });
      assert.equal(next.jit!.cacheReference, count === 3 ? 0 : 74 - count);
    }
    assert.equal(sys.jit.stats.compilations, 1);
    const hits = sys.jit.stats.handlerEntries;
    assert.deepEqual(sys.vsoc.callExport("run", [1]), { kind: "returned", values: [0] });
    assert.equal(sys.jit.stats.handlerEntries, hits);
    assert.deepEqual(sys.vsoc.callExport("run", [0]), { kind: "returned", values: [8] });
    assert.equal(sys.jit.stats.handlerEntries, hits + 1);
    sys.destroy();
  }
});

test("TEST-INTP-96: br_if after a compiled loop uses the block containing the exit PC", () => {
  const body = new CodeBuilder().loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end();
  const exitOffset = body.bytes.length;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: body.i32Const(40).localGet(0).brIf(0).i32Const(2).op(OP.I32_ADD).bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 1 } });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.equal(sys.vsoc.prepareExport("run", [5]), null);
    assert.equal(sys.jit!.stats.handlerEntries, 1);
    const ctx = sys.vsoc.currentExecContext!;
    assert.equal(ctx.ip, ctx.currentFuncBody.startPc + exitOffset);
    assert.ok(ctx.current_block && ctx.current_block.headPc < ctx.ip && ctx.ip < ctx.currentBlockEnd);
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [42] });
    sys.destroy();
  }
});

test("TEST-INTP-97: observe loop entry once per arrival and enter a resident trace without a backedge", () => {
  for (const enableRpn of [false, true]) for (const viaBranch of [false, true]) {
    const body = new CodeBuilder();
    if (viaBranch) body.block().i32Const(0).brIf(0);
    else body.op(OP.NOP);
    const offset = body.bytes.length;
    body.loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end();
    if (viaBranch) body.end();
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 3 } });
    const loaded = sys.vsoc.load(emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.i32Const(42).bytes }],
    }));
    assert.ok(loaded.ok && sys.jit);
    const loop = loaded.value.blocks[loaded.value.blocks[0]!.nextBlockIndex]!;
    assert.equal(loop.headPc, loaded.value.functions[0]!.startPc + offset);
    assert.equal(loop.jit!.cacheReference, 74);
    for (const n of [1, 2]) {
      assert.deepEqual(sys.vsoc.callExport("run", [n]), { kind: "returned", values: [42] });
      assert.equal(loop.jit!.cacheReference, n === 1 ? 73 : 0);
    }
    assert.equal(sys.jit.stats.compilations, 1);
    assert.deepEqual(sys.vsoc.callExport("run", [1]), { kind: "returned", values: [42] });
    assert.equal(sys.jit.stats.handlerEntries, 2);
    sys.destroy();
  }
});

test("TEST-INTP-99: a yielded backedge is observed once, only when execution resumes", () => {
  for (const enableRpn of [false, true]) for (const threshold of [1, 2, 3, 7]) {
    const sys = createSystem({ mode: "jit", enableRpn,
      config: { loopBackedgeYieldThreshold: threshold, jitHotThreshold: 10 } });
    const loaded = sys.vsoc.load(buildSumLoopWasm());
    assert.ok(loaded.ok && sys.jit);
    const loop = loaded.value.blocks[0]!;
    const ctx = sys.vsoc.currentExecContext!;
    let out = sys.vsoc.callExport("sum", [7]);
    for (let n = threshold; n < 7; n += threshold) {
      assert.ok(out.kind === "yield" && out.reason === YIELD_REASON.backedge);
      assert.equal(out.pc, loop.headPc);
      assert.equal(ctx.current_block, loop);
      assert.equal(ctx.rel, loop.entryRel);
      assert.equal(ctx.loop_jump_count, 0);
      assert.equal(ctx.readLocalValue(0), 7 - n);
      assert.equal(ctx.readLocalValue(1), n * (15 - n) / 2);
      assert.equal(loop.jit!.cacheReference, 81 - n);
      out = sys.vsoc.resume();
    }
    assert.deepEqual(out, { kind: "returned", values: [28] });
    assert.equal(loop.jit!.cacheReference, 81 - 7);
    sys.destroy();
  }
});

test("TEST-INTP-99: resume promotes the loop and respects the step budget across JIT yields", () => {
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn,
      config: { loopBackedgeYieldThreshold: 1, jitHotThreshold: 2 } });
    const v = sys.vsoc;
    assert.ok(v.load(buildSumLoopWasm()).ok && sys.jit);
    const ctx = v.currentExecContext!;
    assert.equal(v.callExport("sum", [7]).kind, "yield");
    assert.equal(sys.jit.stats.compilations, 0);
    const limit = v.resume(0, false, true);
    assert.ok(limit.kind === "yield" && limit.reason === YIELD_REASON.stepLimit);
    assert.equal(sys.jit.stats.handlerEntries, 0);
    const stop = v.resume();
    assert.ok(stop.kind === "yield" && stop.reason === YIELD_REASON.backedge);
    assert.equal(sys.jit.stats.handlerEntries, 1);
    assert.equal(ctx.readLocalValue(1), 13);
    const slice = v.resume(2, true, true);
    assert.ok(slice.kind === "yield" && slice.reason === YIELD_REASON.stepLimit);
    assert.equal(sys.jit.stats.handlerEntries, 3);
    assert.equal(ctx.readLocalValue(1), 22);
    assert.deepEqual(v.resume(100, true), { kind: "returned", values: [28] });
    assert.equal(sys.jit.stats.handlerEntries, 6);
    sys.destroy();
  }
});

test("TEST-INTP-99: instrumented traces execute on every resume after promotion", () => {
  const sys = createSystem({ mode: "jit", measureInstructions: true,
    config: { loopBackedgeYieldThreshold: 1, jitHotThreshold: 2 } });
  assert.ok(sys.vsoc.load(buildSumLoopWasm()).ok && sys.jit);
  const stats = sys.jit.stats;
  let out = sys.vsoc.callExport("sum", [7]);
  assert.equal(stats.compilations, 0);
  for (let n = 1; n < 7; n++) {
    assert.ok(out.kind === "yield" && out.reason === YIELD_REASON.backedge);
    const before = stats.measurement!.dynamicInstructionsTotal;
    out = sys.vsoc.resume();
    assert.equal(stats.compilations, 1);
    assert.ok(stats.measurement!.dynamicInstructionsTotal > before);
    assert.equal(stats.measurement!.traceHits, n);
    assert.equal(stats.measurement!.chainHits, 0);
  }
  assert.deepEqual(out, { kind: "returned", values: [28] });
  sys.destroy();
});

test("TEST-JITC-72: hand off padded calls at the original PC and configured record", () => {
  for (const maxFunctions of [256, 257]) for (const maxTypes of [256, 257]) {
    for (const enableRpn of [false, true]) for (const indirect of [false, true]) {
      const { vsoc, jit } = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2, maxFunctions, maxTypes } });
      const body = new CodeBuilder();
      for (let k = 0; k < 8; k++) body.localGet(0).i32Const(1).op(OP.I32_ADD).localSet(0);
      if (indirect) body.i32Const(0);
      const offset = body.bytes.length;
      body.op(indirect ? OP.CALL_INDIRECT : OP.CALL).raw([128, 128, 128, 128, 0]);
      if (indirect) body.raw([0]);
      const loaded = vsoc.load(emitWasmModule({
        types: [{ params: [], results: [VALTYPE_I32] }], table: { funcIndices: [0] },
        functions: [
          { typeIndex: 0, locals: [], body: new CodeBuilder().i32Const(34).bytes },
          { typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: body.localGet(0).op(OP.I32_ADD).bytes },
        ],
      }));
      assert.ok(loaded.ok && jit);
      const mod = loaded.value;
      const caller = mod.functions[1]!;
      const source = mod.blocks[caller.entryBlockIndex]!;
      const next = mod.blocks[source.nextBlockIndex]!;
      const plan = planBasicBlockTrace(mod, sourceFor(mod, source), enableRpn);
      assert.ok(plan);
      const bytes = (indirect ? maxTypes : maxFunctions) === 256 ? 1 : 2;
      assert.deepEqual(plan.exits, { primary: { kind: "opcode", blockIndex: mod.blocks.indexOf(source),
        pc: caller.startPc + offset, rel: next.entryRel - bytes } });
      for (let i = 0; i < 6; i++) assert.deepEqual(vsoc.callExport("run"), { kind: "returned", values: [42] });
      assert.ok(jit.stats.handlerEntries > 0);
    }
  }
});

for (const route of ["local", "indirect", "import", "host", "yield", "ipc_wait", "trap", "exit"] as const) {
  test(`TEST-INTP-98: dispatch the caller only after a completed ${route} call`, () => {
    for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2 } });
      const { vsoc, jit } = sys;
      assert.ok(jit);
      const signature = { params: [], results: [VALTYPE_I32] } as const;
      const leaf = { typeIndex: 0, locals: [], exportName: "work", body: new CodeBuilder().i32Const(34).bytes };
      let calls = 0, polls = 0;
      sys.hostCalls.register("test", "work", () => {
        calls++;
        if (route === "trap") return { kind: "trap", message: "stop" };
        if (route === "exit") return { kind: "exit", code: 9 };
        if (route === "ipc_wait") return { kind: "ipc_wait", resume: () => ++polls % 2 ? undefined : 34 };
        return { kind: route === "yield" ? "yield" : "ok", value: 34 };
      }, signature);
      if (route === "import") {
        assert.ok(vsoc.load(emitWasmModule({ types: [signature], functions: [leaf] }), 1, { moduleName: "lib" }).ok);
      }
      const local = route === "local" || route === "indirect";
      const body = new CodeBuilder().block(VALTYPE_I32);
      if (route === "indirect") body.i32Const(0).op(OP.CALL_INDIRECT).raw([128, 128, 128, 128, 0, 0]);
      else body.op(OP.CALL).raw([128, 128, 128, 128, 0]);
      const returnOffset = body.bytes.length;
      // Keep the returned word live below a trace with an observable local update.
      for (let k = 0; k < 8; k++) body.localGet(0).i32Const(1).op(OP.I32_ADD).localSet(0);
      const loaded = vsoc.load(emitWasmModule({
        types: [signature], table: { funcIndices: [0] },
        imports: local ? [] : [{ module: route === "import" ? "lib" : "test", name: "work", kind: "func", typeIndex: 0 }],
        functions: [...(local ? [leaf] : []), { typeIndex: 0, locals: [VALTYPE_I32], exportName: "run",
          body: body.end().localGet(0).op(OP.I32_ADD).bytes }],
      }));
      assert.ok(loaded.ok);
      const caller = loaded.value.functions.at(-1)!;
      const next = loaded.value.blocks[loaded.value.blocks[caller.entryBlockIndex]!.nextBlockIndex]!;
      assert.equal(next.headPc, caller.startPc + returnOffset);
      assert.equal(next.jit!.cacheReference, 73);
      for (let n = 1; n <= 3; n++) {
        const before: number = next.jit!.cacheReference;
        const hits: number = jit.stats.handlerEntries;
        const autoResume = route === "yield" && n === 2;
        assert.equal(vsoc.prepareExport("run"), null);
        let out = vsoc.resume(100, autoResume);
        if (route === "trap" || route === "exit") {
          assert.equal(out.kind, route);
          assert.equal(next.jit!.cacheReference, before);
          break;
        }
        const stops = route === "ipc_wait" ? 2 : route === "yield" && !autoResume ? 1 : 0;
        for (let i = 0; i < stops; i++) {
          assert.equal(out.kind, "yield");
          assert.equal(next.jit!.cacheReference, before);
          assert.equal(jit.stats.handlerEntries, hits);
          assert.equal(vsoc.currentExecContext!.readLocalValue(0), 0);
          out = vsoc.resume();
        }
        assert.deepEqual(out, { kind: "returned", values: [42] });
        if (!local && route !== "import") assert.equal(calls, n);
        assert.equal(next.jit!.cacheReference, n === 1 ? 72 : 0);
        assert.equal(jit.stats.handlerEntries, hits + (n >= 2 ? 1 : 0));
      }
      sys.destroy();
    }
  });
}

test("TEST-INTP-106: only block-final end with a successor can chain", () => {
  const make = () => new CodeBuilder().i32Const(7).localSet(0);
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }, { params: [], results: [] }],
    functions: [
      { typeIndex: 0, locals: [VALTYPE_I32], exportName: "boundary",
        body: new CodeBuilder().block().raw(make().bytes).end().localGet(0).bytes },
      { typeIndex: 0, locals: [VALTYPE_I32], exportName: "inside",
        body: new CodeBuilder().loop().raw(make().bytes).end().i32Const(42).localSet(0)
          .loop().op(OP.NOP).end().localGet(0).bytes },
      { typeIndex: 1, locals: [VALTYPE_I32], exportName: "last", body: make().bytes },
    ],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const mod = loaded.value;
    const entry = (i: number) => traceSource(mod, mod.functions[i]!, mod.functions[i]!.entryBlockIndex);
    const plan = planBasicBlockTrace(mod, entry(0), enableRpn);
    assert.ok(plan);
    assert.deepEqual(plan.exits, { primary: { kind: "head", blockIndex: entry(0).nextBlockIndex } });
    assert.equal(mod.blocks[plan.exits.primary.blockIndex]!.headPc, entry(0).endPc);
    // A later loop gives this block a successor, but skipping to it would lose the store of 42.
    assert.ok(mod.blocks[entry(1).nextBlockIndex]);
    assert.equal(planBasicBlockTrace(mod, entry(1), enableRpn, true), null);
    assert.equal(planBasicBlockTrace(mod, entry(2), enableRpn), null);
    for (let n = 0; n < 4; n++) {
      assert.deepEqual(sys.vsoc.callExport("boundary", []), { kind: "returned", values: [7] });
      assert.deepEqual(sys.vsoc.callExport("inside", []), { kind: "returned", values: [42] });
      assert.deepEqual(sys.vsoc.callExport("last", []), { kind: "returned", values: [] });
    }
    sys.destroy();
  }
});

test("TEST-INTP-107, TEST-JITR-79: non-loop basic blocks chain 2-exit if/else and br_if traces and hand off terminal void call", () => {
  // 2-exit if/else inside a driver function (repeated calls promote entry, then, and else blocks)
  const ifElseWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "branch_fn",
        body: new CodeBuilder()
          .localGet(0).i32Const(5).op(OP.I32_GT_S)
          .if_()
          .localGet(0).i32Const(100).op(OP.I32_ADD).localSet(1)
          .else_()
          .localGet(0).i32Const(20).op(OP.I32_ADD).localSet(1)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter" });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(interp.vsoc.load(ifElseWasm).ok);
  const loaded = jit.vsoc.load(ifElseWasm);
  assert.ok(loaded.ok);
  // Blocks in source order: condition, true arm, false arm, join.
  const mod = loaded.value;
  const thenBlock = mod.blocks[1]!;
  const join = mod.blocks[3]!;
  assert.equal(thenBlock.nextBlockIndex, mod.blocks.indexOf(join));
  const plan = planBasicBlockTrace(mod, sourceFor(mod, thenBlock), true);
  assert.ok(plan);
  assert.deepEqual(plan.exits, { primary: { kind: "head", blockIndex: mod.blocks.indexOf(join) } });
  for (const x of [1, 10, 2, 12, 3, 20, 4, 30]) {
    const expected = { kind: "returned", values: [x + (x > 5 ? 100 : 20)] };
    assert.deepEqual(interp.vsoc.callExport("branch_fn", [x]), expected);
    assert.deepEqual(jit.vsoc.callExport("branch_fn", [x]), expected);
  }
  const cache = jit.jit!.codeCache!;
  const common = jit.jit!.commonCode!;
  assert.equal(thenBlock.entryStackWords, 0);
  assert.ok(cache.getEntryBySlot(thenBlock.jit!.cacheReference));
  let hasTwoExitLink = false;
  cache.forEachResident((e) => {
    if (e.chainTargetSlot !== null && e.altChainTargetSlot !== null) {
      hasTwoExitLink = true;
      assert.notEqual(common.getChainTarget(e.slotId), common.exitSlot);
      assert.notEqual(common.getAltChainTarget(e.slotId), common.exitSlot);
    }
  });
  assert.equal(hasTwoExitLink, true);
  assert.ok(jit.jit!.stats.measurement!.chainHits >= 1);
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(cache.hasDanglingChain(), false);

  // 2-exit br_if (result_words == 0) + straight-line block fallthrough
  const brIfWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "br_if_fn",
        body: new CodeBuilder()
          .block()
          .localGet(0).i32Const(1).op(OP.I32_AND).brIf(0)
          .localGet(0).i32Const(10).op(OP.I32_MUL).localSet(1)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const bInterp = createSystem({ mode: "interpreter" });
  const bJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(bInterp.vsoc.load(brIfWasm).ok);
  assert.ok(bJit.vsoc.load(brIfWasm).ok);
  for (const x of [2, 3, 4, 5, 6, 7]) {
    assert.deepEqual(bJit.vsoc.callExport("br_if_fn", [x]), bInterp.vsoc.callExport("br_if_fn", [x]));
  }
  assert.ok(bJit.jit!.stats.compilations >= 1);

  // Terminal 0-stack void call handoff (exitKind = 2)
  const termCallWasm = emitWasmModule({
    types: [
      { params: [], results: [] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        body: new CodeBuilder().globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0).bytes,
      },
      {
        typeIndex: 1,
        locals: [VALTYPE_I32],
        exportName: "term_call",
        body: new CodeBuilder()
          .localGet(0).i32Const(7).op(OP.I32_ADD).localSet(1)
          .call(0)
          .localGet(1).globalGet(0).op(OP.I32_ADD)
          .bytes,
      },
    ],
  });
  const tInterp = createSystem({ mode: "interpreter" });
  const tJit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(tInterp.vsoc.load(termCallWasm).ok);
  assert.ok(tJit.vsoc.load(termCallWasm).ok);
  for (const x of [1, 2, 3, 4, 5]) {
    assert.deepEqual(tJit.vsoc.callExport("term_call", [x]), tInterp.vsoc.callExport("term_call", [x]));
  }
  assert.ok(tJit.jit!.stats.compilations >= 1);
});

test("JIT separates bodyBytes from module bytes on identical-local ops", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "same_local",
        body: new CodeBuilder()
          .loop()
          .localGet(0).localGet(0).op(OP.I32_SUB)
          .localGet(0).localGet(0).op(OP.I32_XOR)
          .op(OP.I32_ADD)
          .localGet(0).localGet(0).op(OP.I32_AND)
          .localGet(0).localGet(0).op(OP.I32_OR)
          .op(OP.I32_ADD)
          .op(OP.I32_ADD)
          .localGet(1).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });
  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(interpRpn.vsoc.load(wasm).ok);
  assert.ok(jit.vsoc.load(wasm).ok);

  assert.deepEqual(jit.vsoc.callExport("same_local", [10]), { kind: "returned", values: [110] });
  assert.deepEqual(interpRpn.vsoc.callExport("same_local", [10]), { kind: "returned", values: [110] });
  assert.deepEqual(interp.vsoc.callExport("same_local", [10]), { kind: "returned", values: [110] });
  assert.ok(jit.jit!.stats.bodyBytesTotal < jit.jit!.stats.codeBytesTotal);
});

test("TEST-INTP-83: a loop trace cannot supply the block end for a terminal br_table", () => {
  const body = new CodeBuilder().loop().block().localGet(0);
  const offset = body.bytes.length;
  body.op(OP.BR_TABLE).raw([0, 0x80, 0]).end().op(OP.NOP).end().i32Const(42);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn, config: { jitHotThreshold: 2 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const mod = loaded.value;
    const block = mod.blocks[mod.functions[0]!.entryBlockIndex]!;
    assert.ok(sourceFor(mod, block).endPc < mod.loopExits[block.jit!.loopIndex]!.loopEndPc);
    const trace = compileLoopTrace(mod, sourceFor(mod, block), 0, 64, 1, sys.jit!.commonCode!, { enableRpn });
    assert.ok(!trace.ok);
    assert.equal(trace.error, "unsupported_opcode");
    const plan = planBasicBlockTrace(mod, sourceFor(mod, block), enableRpn, true);
    assert.ok(plan);
    assert.ok(plan.exits.primary.kind === "opcode");
    assert.equal(plan.exits.primary.pc, block.headPc + offset);
    assert.equal(plan.exits.primary.rel, 2 + (enableRpn ? 4 : 2));
    for (const x of [0, -1, 1, 2]) {
      assert.deepEqual(sys.vsoc.callExport("run", [x]), { kind: "returned", values: [42] });
    }
    sys.destroy();
  }
});

test("TEST-JITC-79: JIT spills mixed-type args for terminal call/br_table (entry prefix consumption delegated to Interpreter)", () => {
  // Helper callee: (i32, i64, f32, f64) -> i32
  // Caller block computes mixed args and invokes `call 0` (exitKind=2 with spillWordCount=6),
  // then a post-call block leaves callee return on stack (entryStackWords=1) while computing a local update.
  const argSpillWasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I64, 0x7d, 0x7c], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
    ],
    functions: [
      {
        typeIndex: 0,
        locals: [],
        body: new CodeBuilder()
          .localGet(0)
          .localGet(1).op(OP.I32_WRAP_I64).op(OP.I32_ADD)
          .localGet(2).raw([0xbc]).op(OP.I32_ADD) // i32.reinterpret_f32
          .localGet(3).raw([0xbd, OP.I32_WRAP_I64]).op(OP.I32_ADD)
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [VALTYPE_I32],
        exportName: "spill_call",
        body: new CodeBuilder()
          .localGet(0).i32Const(3).op(OP.I32_ADD)
          .i64Const(100n)
          .op(OP.F32_CONST).raw([0x01, 0x00, 0xa0, 0x7f]) // signaling NaN payload 0x7fa00001
          .op(OP.F64_CONST).raw([0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf0, 0x7f])
          .call(0)
          .localGet(0).i32Const(1).op(OP.I32_ADD).localSet(1) // entryStackWords=1 preserved
          .localGet(1).op(OP.I32_ADD)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(interp.vsoc.load(argSpillWasm).ok);
  assert.ok(interpRpn.vsoc.load(argSpillWasm).ok);
  const loaded = jit.vsoc.load(argSpillWasm);
  assert.ok(loaded.ok);
  const mod = loaded.value;
  const caller = mod.functions[1]!;
  const plan = planBasicBlockTrace(mod, sourceFor(mod, mod.blocks[caller.entryBlockIndex]!), true);
  assert.ok(plan && plan.exits.primary.kind === "opcode");
  assert.equal("spillTypes" in plan, false);
  assert.deepEqual(plan.effect, { required: 0, delta: 6, peak: 6 });
  assert.equal(plan.spillWordCount, 6);
  assert.equal(planBasicBlockTrace(mod, sourceFor(mod, mod.blocks[mod.blocks[caller.entryBlockIndex]!.nextBlockIndex]!), true), null);
  for (const x of [1, 2, 3, 4]) {
    const exp = interp.vsoc.callExport("spill_call", [x]);
    assert.deepEqual(interpRpn.vsoc.callExport("spill_call", [x]), exp);
    assert.deepEqual(jit.vsoc.callExport("spill_call", [x]), exp);
  }
  assert.ok(jit.jit!.stats.compilations >= 1);

  // TEST-INTP-04: a pending call resumes at the opcode, without re-entering its trace.
  const hits = jit.jit!.stats.handlerEntries;
  assert.equal(jit.vsoc.prepareExport("spill_call", [5]), null);
  const pending = jit.vsoc.currentExecContext!;
  assert.equal(jit.jit!.stats.handlerEntries, hits + 1);
  assert.equal(pending.mod.bytes[pending.mod.codeSectionOffset + pending.ip], OP.CALL);
  // Compare the pending opcode against the interpreter's sequential cursor.
  assert.equal(interpRpn.vsoc.prepareExport("spill_call", [5]), null);
  const ref = interpRpn.vsoc.currentExecContext!;
  for (let i = 0; i < 6 && ref.ip < pending.ip; ++i) assert.equal(interpRpn.vsoc.stepInstruction(), null);
  assert.equal(ref.ip, pending.ip);
  assert.equal(pending.rel, ref.rel);
  assert.ok(pending.rel > pending.current_block!.entryRel);
  assert.deepEqual(interpRpn.vsoc.resume(), interp.vsoc.callExport("spill_call", [5]));
  assert.equal(pending.operand_stack_pointer - pending.current_operand_stack_base, 6);
  assert.deepEqual([...pending.operandStackWords.slice(pending.current_operand_stack_base, pending.operand_stack_pointer)],
    [8, 100, 0, 0x7fa00001, 2, 0x7ff00000]);
  assert.deepEqual(jit.vsoc.resume(), interp.vsoc.callExport("spill_call", [5]));

  // Terminal br_table with computed index spilled cleanly to Interpreter CPS
  const brTableWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "tbl_dispatch",
        body: new CodeBuilder()
          .block().block().block()
          .localGet(0).i32Const(10).op(OP.I32_ADD).localSet(1)
          .localGet(0)
          .op(OP.BR_TABLE).raw([0x02, 0x00, 0x01, 0x02])
          .end()
          .localGet(1).i32Const(1).op(OP.I32_ADD).op(OP.RETURN)
          .end()
          .localGet(1).i32Const(2).op(OP.I32_ADD).op(OP.RETURN)
          .end()
          .localGet(1).i32Const(3).op(OP.I32_ADD)
          .bytes,
      },
    ],
  });
  const bi = createSystem({ mode: "interpreter" });
  const bj = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  assert.ok(bi.vsoc.load(brTableWasm).ok);
  assert.ok(bj.vsoc.load(brTableWasm).ok);
  for (const x of [0, 1, 2, 5]) {
    assert.deepEqual(bj.vsoc.callExport("tbl_dispatch", [x]), bi.vsoc.callExport("tbl_dispatch", [x]));
  }
  assert.ok(bj.jit!.stats.compilations >= 1);
});

test("TEST-JITC-62: JIT compiles RPN expressions directly from annotation rpnPool and preserves div/rem trap PC", () => {
  const exprWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32],
        exportName: "rpn_jit",
        body: new CodeBuilder()
          .loop()
          .localGet(1).localGet(2).op(OP.I32_ADD).localGet(0).op(OP.I32_ADD).localSet(3)
          .localGet(3).localGet(4).op(OP.I32_ADD).localSet(4)
          .localGet(0).i32Const(-1).op(OP.I32_ADD).localTee(0)
          .brIf(0)
          .end()
          .localGet(4)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jitRaw = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, enableRpn: false });
  const jitRpn = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, enableRpn: true });
  for (const sys of [interp, interpRpn, jitRaw, jitRpn]) assert.ok(sys.vsoc.load(exprWasm).ok);

  let exp = interp.vsoc.callExport("rpn_jit", [100, 3, 7]);
  while (exp.kind === "yield") exp = interp.vsoc.resume();
  let expRpn = interpRpn.vsoc.callExport("rpn_jit", [100, 3, 7]);
  while (expRpn.kind === "yield") expRpn = interpRpn.vsoc.resume();
  let rawOut = jitRaw.vsoc.callExport("rpn_jit", [100, 3, 7]);
  while (rawOut.kind === "yield") rawOut = jitRaw.vsoc.resume();
  let rpnOut = jitRpn.vsoc.callExport("rpn_jit", [100, 3, 7]);
  while (rpnOut.kind === "yield") rpnOut = jitRpn.vsoc.resume();
  assert.deepEqual(expRpn, exp);
  assert.deepEqual(rawOut, exp);
  assert.deepEqual(rpnOut, exp);
  assert.equal(jitRaw.jit!.stats.rpnExprsCompiled, 0);
  assert.ok(jitRpn.jit!.stats.rpnExprsCompiled >= 2);
  assert.ok(jitRpn.jit!.stats.rpnSkippedBytes >= 16);
  // Flat monotonic annotationPool shrinks directly vs plain mode (zero duplicate PUSH_* / omitted middle ops).
  const rawAnnBytes = interp.vsoc.currentExecContext!.current_module_functions[0]!.annotationPool.byteLength;
  const rpnAnnBytes = interpRpn.vsoc.currentExecContext!.current_module_functions[0]!.annotationPool.byteLength;
  assert.ok(rpnAnnBytes <= rawAnnBytes * 2);
  assert.ok(interpRpn.vsoc.currentExecContext!.current_module_functions[0]!.rpnStats.skippedInsns >= 9);

  // RPN expression containing i32.div_s trap (zero divisor) preserves exact trap PC & destination local
  const divWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "rpn_div_trap",
        body: new CodeBuilder()
          .i32Const(77).localSet(2)
          .loop()
          .localGet(0).localGet(2).op(OP.I32_ADD).localGet(0).op(OP.I32_ADD).localGet(1).op(OP.I32_DIV_S).localSet(2)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
  const di = createSystem({ mode: "interpreter", enableRpn: false });
  const dj = createSystem({ mode: "jit", config: { jitHotThreshold: 1 }, enableRpn: true });
  const loadedI = di.vsoc.load(divWasm);
  const loadedJ = dj.vsoc.load(divWasm);
  assert.ok(loadedI.ok && loadedJ.ok);
  assert.ok(loadedJ.value.functions[0]!.rpnStats.exprCount >= 1);

  const iTrap = di.vsoc.callExport("rpn_div_trap", [10, 0]);
  const jTrap = dj.vsoc.callExport("rpn_div_trap", [10, 0]);
  assert.equal(iTrap.kind, "trap");
  assert.equal(jTrap.kind, "trap");
  if (iTrap.kind === "trap" && jTrap.kind === "trap") {
    assert.equal(iTrap.trapCode, TRAP_DIV_ZERO);
    assert.equal(jTrap.trapCode, TRAP_DIV_ZERO);
    assert.equal(jTrap.pc, iTrap.pc);
  }
  assert.ok(dj.jit!.stats.rpnExprsCompiled >= 1);
  assert.ok(dj.jit!.stats.rpnSkippedBytes >= 14);
  assert.equal(dj.vsoc.currentExecContext!.readLocalValue(2), 77);
});

test("Regression #1: nested loop with inner yield preserves exact outer/inner result under JIT", () => {
  // for i = 10 down to 1: acc += 10; for j = 10 down to 1: acc += 100  => 10*(10 + 1000) = 10100
  const nestedWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32, VALTYPE_I32], // 2: j, 3: acc
        exportName: "nested_sum",
        body: new CodeBuilder()
          .loop() // outer loop (i in local 0)
          .localGet(3).i32Const(10).op(OP.I32_ADD).localSet(3)
          .localGet(1).localSet(2)
          .loop() // inner loop (j in local 2)
          .localGet(3).i32Const(100).op(OP.I32_ADD).localSet(3)
          .localGet(2).i32Const(1).op(OP.I32_SUB).localTee(2)
          .brIf(0)
          .end()
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(3)
          .bytes,
      },
    ],
  });
  const runToEnd = (sys: ReturnType<typeof createSystem>): number => {
    let out = sys.vsoc.callExport("nested_sum", [10, 10]);
    while (out.kind === "yield") out = sys.vsoc.resume();
    assert.equal(out.kind, "returned");
    return Number(out.values[0]);
  };
  const cfg = { jitHotThreshold: 1, loopBackedgeYieldThreshold: 15 };
  const interp = createSystem({ mode: "interpreter", config: cfg, enableRpn: false });
  const jitRaw = createSystem({ mode: "jit", config: cfg, enableRpn: false });
  const jitRpn = createSystem({ mode: "jit", config: cfg, enableRpn: true });
  for (const s of [interp, jitRaw, jitRpn]) assert.ok(s.vsoc.load(nestedWasm).ok);
  assert.equal(runToEnd(interp), 10100);
  assert.equal(runToEnd(jitRaw), 10100);
  assert.equal(runToEnd(jitRpn), 10100);
  assert.ok(jitRaw.jit!.stats.compilations >= 1);
  assert.ok(jitRpn.jit!.stats.compilations >= 1);
});

test("Regression #3: JIT routes bit-31 vMMIO polling through Runtime API without trapping", () => {
  const mmioBase = 0xd000_0000;
  const mmioWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32], // 1: acc
        exportName: "poll_mmio",
        body: new CodeBuilder()
          .loop()
          .i32Const(mmioBase | 0).localGet(0).op(OP.I32_STORE).raw([0x02, 0x00])
          .i32Const(mmioBase | 0).op(OP.I32_LOAD).raw([0x02, 0x00])
          .localGet(1).op(OP.I32_ADD).localSet(1)
          .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 200 } });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 200 } });
  for (const sys of [interp, jit]) {
    const actor = sys.coos.registerTask("io", "runtime", () => "yield");
    assert.ok(actor.ok);
    sys.coos.runAsTask(actor.value, () => {
      assert.ok(sys.vsoc.load(mmioWasm, actor.value).ok);
      assert.ok(sys.hal.mapBuffer(0, "tx").ok);
      assert.deepEqual(sys.vsoc.callExport("poll_mmio", [50]), { kind: "returned", values: [1275] });
      assert.deepEqual(sys.vsoc.currentMemory!.loadU32(mmioBase, actor.value), { ok: true, value: 1 });
    });
  }
  assert.ok(jit.jit!.stats.compilations >= 1);
});

test("Regression #6: JIT RAM OOB and u32 wraparound match Interpreter TRAP_OOB_ACCESS and exact PC", () => {
  const oobWasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "oob_loop",
        body: new CodeBuilder()
          .loop()
          .localGet(0).op(OP.I32_LOAD).raw([0x02, 0x20]) // offset=32 (tests OOB & u32 wrap)
          .localSet(1)
          .localGet(0).i32Const(4).op(OP.I32_ADD).localSet(0)
          .localGet(1).i32Const(0).op(OP.I32_EQ)
          .brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  const interp = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 500 } });
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 1, loopBackedgeYieldThreshold: 500 } });
  assert.ok(interp.vsoc.load(oobWasm).ok);
  assert.ok(jit.vsoc.load(oobWasm).ok);
  for (const startAddr of [65520, -16]) {
    const ti = interp.vsoc.callExport("oob_loop", [startAddr]);
    const tj = jit.vsoc.callExport("oob_loop", [startAddr]);
    assert.equal(ti.kind, "trap");
    assert.equal(tj.kind, "trap");
    if (ti.kind === "trap" && tj.kind === "trap") {
      assert.equal(ti.trapCode, TRAP_OOB_ACCESS);
      assert.equal(tj.trapCode, TRAP_OOB_ACCESS);
      assert.equal(tj.pc, ti.pc);
    }
    assert.ok(interp.vsoc.recover());
    assert.ok(jit.vsoc.recover());
  }
  assert.ok(jit.jit!.stats.compilations >= 1);
});

test("JIT wraps i64.div_s and non-sat trunc traps with exact trap code, PC, and zero side effect", () => {
  const div64Wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I64, VALTYPE_I64], results: [VALTYPE_I64] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I64],
        exportName: "div64_loop",
        body: new CodeBuilder()
          .i64Const(99n).localSet(2)
          .loop()
          .localGet(0).localGet(1).op(OP.I64_DIV_S).localSet(2)
          .localGet(0).i64Const(1n).op(OP.I64_SUB).localTee(0)
          .i64Const(0n).op(OP.I64_NE)
          .brIf(0)
          .end()
          .localGet(2)
          .bytes,
      },
    ],
  });
  for (const [a, b, expectedTrap] of [
    [10n, 0n, TRAP_DIV_ZERO],
    [-9223372036854775808n, -1n, TRAP_INT_OVERFLOW],
  ] as const) {
    const interp = createSystem({ mode: "interpreter", enableRpn: false });
    const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 1 }, enableRpn: true });
    assert.ok(interp.vsoc.load(div64Wasm).ok && jit.vsoc.load(div64Wasm).ok);
    const ti = interp.vsoc.callExport("div64_loop", [a, b]);
    const tj = jit.vsoc.callExport("div64_loop", [a, b]);
    assert.equal(ti.kind, "trap");
    assert.equal(tj.kind, "trap");
    if (ti.kind === "trap" && tj.kind === "trap") {
      assert.equal(ti.trapCode, expectedTrap);
      assert.equal(tj.trapCode, expectedTrap);
      assert.equal(tj.pc, ti.pc);
    }
    assert.equal(jit.vsoc.currentExecContext!.readLocalValue(2), 99n);
    assert.ok(jit.jit!.stats.compilations >= 1);
  }

  const truncWasm = emitWasmModule({
    types: [{ params: [VALTYPE_F32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "trunc_loop",
        body: new CodeBuilder()
          .i32Const(55).localSet(1)
          .loop()
          .localGet(0).op(OP.I32_TRUNC_F32_S).localSet(1)
          .localGet(1).brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });
  for (const [x, expectedTrap] of [
    [Number.NaN, TRAP_UNSUPPORTED],
    [1e20, TRAP_INT_OVERFLOW],
  ] as const) {
    const interp = createSystem({ mode: "interpreter", enableRpn: false });
    const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 1 }, enableRpn: true });
    assert.ok(interp.vsoc.load(truncWasm).ok && jit.vsoc.load(truncWasm).ok);
    const ti = interp.vsoc.callExport("trunc_loop", [x]);
    const tj = jit.vsoc.callExport("trunc_loop", [x]);
    assert.equal(ti.kind, "trap");
    assert.equal(tj.kind, "trap");
    if (ti.kind === "trap" && tj.kind === "trap") {
      assert.equal(ti.trapCode, expectedTrap);
      assert.equal(tj.trapCode, expectedTrap);
      assert.equal(tj.pc, ti.pc);
    }
    assert.equal(jit.vsoc.currentExecContext!.readLocalValue(1), 55);
    assert.ok(jit.jit!.stats.compilations >= 1);
  }
});

test("JIT preserves loop results, values below i64.eqz and descriptor slots across rotations", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: Array.from({ length: 60 }, (_, i) => ({
      typeIndex: 0, locals: [], exportName: `f${i}`,
      body: new CodeBuilder().loop(VALTYPE_I32)
        .i32Const(i).i64Const(0n).op(OP.I64_EQZ).op(OP.I32_ADD)
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0)
        .end().bytes,
    })),
  });
  const oracle = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm)));
  const sys = createSystem({ mode: "jit", config: { profileName: "host-large-arena", runtimeArenaBytes: 131072 } });
  assert.ok(sys.vsoc.load(wasm).ok);
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < 60; i += 1) {
      const fn = oracle.exports[`f${i}`];
      assert.ok(typeof fn === "function");
      assert.deepEqual(sys.vsoc.callExport(`f${i}`, [6]), { kind: "returned", values: [fn(6)] });
    }
  }
  assert.ok(sys.jit!.stats.compilations >= 60);
  assert.ok(sys.jit!.stats.handlerEntries >= 240);
});

test("Hot blocks preserve the operand below i64.eqz across a call", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().localGet(0).bytes },
      { typeIndex: 0, locals: [], exportName: "eqz", body: new CodeBuilder()
        .localGet(0).i32Const(3).op(OP.I32_MUL).i64Const(0n).op(OP.I64_EQZ).call(0).op(OP.I32_ADD).bytes },
    ],
  });
  const sys = createSystem({ mode: "jit" });
  assert.ok(sys.vsoc.load(wasm).ok);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(sys.vsoc.callExport("eqz", [10]), { kind: "returned", values: [31] });
  assert.ok(sys.jit!.stats.handlerEntries > 0);
});

test("JIT bulk operations trap in the guest at zero pages and route SHM copies through vDMA", () => {
  for (const pages of [0, 1]) {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [] }],
      memory: { initialPages: pages },
      functions: ["copy", "fill"].map((name) => {
        const b = new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_MUL).i32Const(0).i32Const(4);
        return { typeIndex: 0, locals: [], exportName: name, body: (name === "copy" ? b.memoryCopy() : b.memoryFill()).op(OP.RETURN).bytes };
      }),
    });
    const sys = createSystem({ mode: "jit" });
    assert.ok(sys.vsoc.load(wasm, 1).ok);
    for (const name of ["copy", "fill"]) {
      for (let i = 0; i < 3; i += 1) {
        const out = sys.vsoc.callExport(name, [65534]);
        assert.ok(out.kind === "trap");
        assert.equal(out.trapCode, TRAP_OOB_ACCESS);
        assert.ok(sys.vsoc.recover());
      }
    }
    assert.ok(sys.jit!.stats.handlerEntries >= 4);
    if (!pages) continue;
    const base = 0xe0000000;
    registerShmTasks(sys.coos, 1);
    assert.ok(sys.coos.runAsTask(1, () => sys.memory.allocateShared(4)).ok);
    let transfers = 0;
    sys.vsoc.setVdmaHandler({ transfer(dst, src, len) {
      assert.deepEqual([dst, src, len], [base, 0, 4]);
      transfers += 1;
      return { ok: true, value: undefined };
    } });
    assert.equal(sys.vsoc.callExport("copy", [base]).kind, "returned");
    assert.equal(transfers, 1);
  }
});

test("f32 signalling NaN bits survive global and local round trips across hot loops", () => {
  const bits = 0x7fa00001;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_F32, mutable: true, initValue: 0 }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_F32], exportName: "bits",
      body: new CodeBuilder().i32Const(bits).op(OP.F32_REINTERPRET_I32).localSet(1)
        .loop().localGet(1).globalSet(0).globalGet(0).localSet(1)
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end()
        .localGet(1).op(OP.I32_REINTERPRET_F32).bytes }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.deepEqual(sys.vsoc.callExport("bits", [6]), { kind: "returned", values: [bits] });
    if (sys.jit) assert.ok(sys.jit.stats.handlerEntries > 0);
  }
});

test("First-call JIT receives raw f64 arguments before executing the entry trace", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_F64], results: [VALTYPE_F64] }],
    globals: [{ valType: VALTYPE_F64, mutable: true, initValue: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "bits", body: new CodeBuilder()
      .localGet(0).globalSet(0).globalGet(0).localSet(0).localGet(0).op(OP.RETURN).bytes }],
  });
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 1 } });
  assert.ok(sys.vsoc.load(wasm).ok);
  const bits = 0x7ff4000000000001n;
  assert.equal(sys.vsoc.prepareExport("bits", [Number.NaN], [bits]), null);
  assert.equal(sys.vsoc.resume().kind, "returned");
  const ctx = sys.vsoc.currentExecContext!;
  assert.deepEqual([...ctx.operandStackWords.slice(ctx.lastRootResultBase, ctx.lastRootResultBase + 2)], [1, 0x7ff40000]);
  assert.ok(sys.jit!.stats.handlerEntries > 0);
});

for (const measureInstructions of [false, true]) test(`TEST-JITC-20: JIT records trap exits and trace metadata, measureInstructions=${measureInstructions}`, () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{
      typeIndex: 0,
      locals: [],
      exportName: "trap_after_work",
      body: new CodeBuilder()
        .loop()
        .localGet(0)
        .i32Const(1)
        .op(OP.I32_SUB)
        .localTee(0)
        .brIf(0)
        .end()
        .i32Const(1)
        .localGet(0)
        .op(OP.I32_DIV_S)
        .bytes,
    }],
  });
  const sys = createSystem({
    mode: "jit",
    measureInstructions,
    config: {
      jitHotThreshold: 1,
      features: { enableJit: true, enableDebugger: false, enableObservability: true, enableProfiler: false },
    },
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.callExport("trap_after_work", [2]).kind, "trap");
  assert.ok(sys.vsoc.recover());
  const entry = sys.jit!.codeCache?.getEntryBySlot(0);
  assert.ok(entry);
  assert.equal(typeof entry.stackWords, "number");
  assert.equal(typeof entry.chainWords, "number");
  assert.ok(!("frameDepth" in entry));

  // Trigger a second JIT-entered trap inside the loop using div by zero in the loop body
  const divLoop = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [] }],
    functions: [{
      typeIndex: 0,
      locals: [],
      exportName: "div0",
      body: new CodeBuilder()
        .loop()
        .i32Const(1)
        .localGet(0)
        .op(OP.I32_DIV_S)
        .op(OP.DROP)
        .localGet(0)
        .brIf(0)
        .end()
        .bytes,
    }],
  });
  assert.ok(sys.vsoc.load(divLoop).ok);
  const { handlerEntries, measurement } = sys.jit!.stats;
  const traceHits = measurement?.traceHits, chainHits = measurement?.chainHits;
  const trap = sys.vsoc.callExport("div0", [0]);
  assert.ok(trap.kind === "trap" && trap.trapCode === TRAP_DIV_ZERO);
  assert.equal(sys.jit!.stats.handlerEntries - handlerEntries, 1);
  if (measureInstructions) {
    assert.ok(traceHits !== undefined && sys.jit!.stats.measurement);
    assert.equal(sys.jit!.stats.measurement.traceHits - traceHits, 1);
    assert.equal(sys.jit!.stats.measurement.chainHits, chainHits);
  } else assert.equal(sys.jit!.stats.measurement, null);
  const ring = sys.eventRing!;
  const batch = new Uint8Array(EVENT_HEADER_BYTES + EVENT_RECORD_BYTES * ring.pendingCount);
  assert.equal(ring.exportBatch(1, batch).status, EVENT_EXPORT_OK);
  const dv = new DataView(batch.buffer);
  // TEST-OBS-02: only the second trap is guaranteed to occur inside a trace.
  const first = batch.byteLength - 3 * EVENT_RECORD_BYTES;
  assert.equal(dv.getUint16(first + 2, true) & EVENT_FLAG_JIT, EVENT_FLAG_JIT);
  for (const [i, kind] of [EVENT_KIND_JIT_EXIT, EVENT_KIND_TRAP, EVENT_KIND_FUNCTION_EXIT].entries()) {
    const off = first + i * EVENT_RECORD_BYTES;
    assert.equal(dv.getUint16(off, true), kind);
    assert.equal(dv.getUint32(off + 12, true), trap.pc);
    assert.equal(dv.getUint32(off + 20, true), TRAP_DIV_ZERO);
  }
  sys.destroy();
});

test("JIT supports non-loop br chaining, value br_if exit, and cache bank limits", () => {
  const brMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{
      typeIndex: 0,
      locals: [VALTYPE_I32],
      exportName: "br_chain",
      body: new CodeBuilder()
        .block()
        .localGet(0).i32Const(1).op(OP.I32_ADD).i32Const(2).op(OP.I32_ADD).localSet(1)
        .br(0)
        .end()
        .localGet(1).bytes,
    }],
  });
  const brSys = createSystem({ mode: "jit", config: { jitHotThreshold: 1 } });
  assert.ok(brSys.vsoc.load(brMod).ok);
  assert.deepEqual(brSys.vsoc.callExport("br_chain", [5]), { kind: "returned", values: [8] });
  assert.ok(brSys.jit!.stats.compilations >= 1);
  brSys.destroy();

  const valBrIfMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{
      typeIndex: 0,
      locals: [VALTYPE_I32],
      exportName: "val_br_if",
      body: new CodeBuilder()
        .block(VALTYPE_I32)
        .localGet(0).i32Const(10).op(OP.I32_ADD).localTee(1)
        .localGet(0).brIf(0)
        .end().bytes,
    }],
  });
  const brIfSys = createSystem({ mode: "jit", config: { jitHotThreshold: 1 } });
  assert.ok(brIfSys.vsoc.load(valBrIfMod).ok);
  assert.deepEqual(brIfSys.vsoc.callExport("val_br_if", [1]), { kind: "returned", values: [11] });
  assert.deepEqual(brIfSys.vsoc.callExport("val_br_if", [0]), { kind: "returned", values: [10] });
  assert.ok(brIfSys.jit!.stats.compilations >= 1);
  brIfSys.destroy();

  const boundedCache = new ThreeBankCodeCache(2048, {}, 3, 24, 0);
  const e0 = boundedCache.insert(0, 4, 16);
  const e1 = boundedCache.insert(8, 12, 16);
  assert.equal(boundedCache.linkChain(e0.slotId, e1.slotId), false);
  assert.equal(boundedCache.linkAltChain(e0.slotId, e1.slotId), false);
});

test("D-07: JIT benefit table scores 64-bit/float mem ops at 3", () => {
  assert.equal(opcodeBenefitScore(OP.I32_LOAD), 5);
  assert.equal(opcodeBenefitScore(OP.I32_STORE), 5);
  assert.equal(opcodeBenefitScore(OP.I64_LOAD), 3);
  assert.equal(opcodeBenefitScore(OP.F32_LOAD), 3);
  assert.equal(opcodeBenefitScore(OP.F64_STORE), 3);
});

test("TEST-INTP-110/TEST-JITC-75: global 256 survives annotation encoding and JIT API lowering", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    globals: Array.from({ length: 257 }, (_, i) => ({ valType: VALTYPE_I32, mutable: true, initValue: i })),
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder()
      .loop().globalGet(256).i32Const(1).op(OP.I32_ADD).globalSet(256)
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().globalGet(256).bytes }],
  });
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof run === "function");
  const expected = run(10);
  for (const maxGlobals of [4096, 4097]) for (const maxLocals of [960, 961]) {
    for (const mode of ["interpreter", "jit"] as const) for (const enableRpn of [false, true]) {
      const sys = createSystem({ mode, enableRpn, configPath: new URL("../config/core_spec.json", import.meta.url).pathname,
        config: { jitHotThreshold: 2, maxGlobals, maxLocals, maxFunctionArguments: 64 } });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok);
      const { slots } = loaded.value;
      const global = maxGlobals === 4096 ? [0x31, 0] : [0x30, 0, 1];
      assert.equal(slots.local.bytes, maxLocals === 960 ? 2 : 3);
      assert.equal(slots.global.bytes, global.length);
      assert.deepEqual([...loaded.value.functions[0]!.annotationPool.slice(1, 1 + global.length)], global);
      assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [expected] });
      assert.equal(sys.vsoc.currentExecContext!.globals[0], 0);
      if (mode === "jit") assert.ok(sys.jit!.stats.apiCalls > 0);
      sys.destroy();
    }
  }
});

test("TEST-RPN-11: JIT lowers short and full i64 operands in one loop", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I64], exportName: "sum", body: new CodeBuilder()
      .loop().localGet(1).i64Const(-128n).op(OP.I64_ADD).i64Const(127n).op(OP.I64_ADD)
      .i64Const(128n).op(OP.I64_ADD).localSet(1)
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(1).bytes }],
  });
  const sum = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.sum;
  assert.ok(typeof sum === "function");
  const sys = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 2 } });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.deepEqual(sys.vsoc.callExport("sum", [10]), { kind: "returned", values: [sum(10)] });
  assert.ok(sys.jit!.stats.handlerEntries > 0);
  // Eight elements for the i64 accumulation, four for the loop counter.
  assert.equal(sys.jit!.stats.rpnExprsCompiled, 2);
  assert.equal(sys.jit!.stats.rpnElemsCompiled, 12);
  sys.destroy();
});

test("TEST-JITC-74: plan high word offsets and execute padded locals within the JIT pool", () => {
  for (const index of [2, 130]) {
    const body = new CodeBuilder();
    for (let i = 0; i < 8; i++) {
      body.op(OP.LOCAL_GET).raw([130, index === 2 ? 128 : 129, 128, 128, 0])
        .i32Const(5).op(OP.I32_ADD).localSet(index);
    }
    const wasm = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [...Array(index).fill(VALTYPE_I64), VALTYPE_I32],
        exportName: "run", body: body.localGet(index).i32Const(2).op(OP.I32_ADD).op(OP.RETURN).bytes }],
    });
    const sys = createSystem({ mode: "jit", enableRpn: false,
      config: { profileName: "test-host", localStackWords: 300, jitHotThreshold: 2 } });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const mod = loaded.value;
    assert.deepEqual([...mod.functions[0]!.annotationPool.slice(0, 2)], [index === 2 ? 0xb0 : 0xb1, 4]);
    const plan = planBasicBlockTrace(mod, sourceFor(mod, mod.blocks[0]!), false);
    assert.ok(plan);
    assert.deepEqual(plan.effect, { required: 0, delta: 1, peak: 2 });
    assert.ok(plan.exits.primary.kind === "opcode");
    assert.equal(plan.exits.primary.rel, 8 * (2 + 1 + 2) + 2 + 1);
    for (let i = 0; i < 6; i++) assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [42] });
    // 130 i64 locals exceed the fixed common-code pool. The interpreter takes over.
    assert.equal(sys.jit!.stats.handlerEntries > 0, index === 2);
    sys.destroy();
  }
});

test("TEST-RPN-15: FC saturation starts at rel, bulk memory keeps width and subopcode", () => {
  for (const enableRpn of [false, true]) for (let sub = 0; sub < 8; sub++) {
    const wide = sub >= 4;
    const body = new CodeBuilder();
    if (sub & 2) body.f64Const(42.75);
    else body.f32Const(42.75);
    body.op(OP.NOP);
    const offset = body.bytes.length;
    const leb = sub & 1 ? [sub | 128, 128, 128, 128, 0] : [sub];
    body.op(OP.PREFIX_FC).raw(leb).op(OP.NOP);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [wide ? VALTYPE_I64 : VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const sys = createSystem({ mode: "interpreter", enableRpn });
    assert.ok(sys.vsoc.load(wasm).ok);
    assert.equal(sys.vsoc.prepareExport("run"), null);
    const ctx = sys.vsoc.currentExecContext!;
    const start = ctx.ip;
    assert.ok(ctx.syncRelFromIp(start + offset));
    const rel = ctx.rel;
    const width = 1 + leb.length;
    const expected = enableRpn ? [0x31 + sub, 10, width] : [width, sub];
    assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(rel)], expected);
    assert.ok(ctx.syncRelFromIp(start + offset + width));
    assert.equal(ctx.rel, rel + expected.length);
    assert.ok(ctx.syncRelFromIp(start));
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [wide ? 42n : 42] });
    sys.destroy();
  }
  for (const sub of [10, 11]) {
    const body = new CodeBuilder().i32Const(0).i32Const(0).i32Const(0);
    body.op(OP.PREFIX_FC).raw([sub | 128, 128, 128, 128, 0, 0]);
    if (sub === 10) body.op(0);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }], memory: { initialPages: 1, maxPages: 1 },
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }],
    });
    const sys = createSystem({ mode: "interpreter", enableRpn: true });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    assert.deepEqual([...loaded.value.functions[0]!.annotationPool.slice(-2)], [sub === 10 ? 8 : 7, sub]);
    assert.deepEqual(sys.vsoc.callExport("run"), { kind: "returned", values: [] });
    sys.destroy();
  }
});

test("TEST-JITC-76: compile a fused FC head after global.get at the annotation cursor", () => {
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_F32, mutable: true, initValue: 41.75 }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: new CodeBuilder()
      .loop().globalGet(0).op(OP.PREFIX_FC).raw([128, 128, 128, 128, 0])
      .i32Const(1).op(OP.I32_ADD).localSet(1)
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(1).bytes }],
  });
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof run === "function");
  const sys = createSystem({ mode: "jit", enableRpn: true, config: { jitHotThreshold: 2 } });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const pool = loaded.value.functions[0]!.annotationPool;
  assert.equal(pool[3], 0x31);
  assert.deepEqual(sys.vsoc.callExport("run", [10]), { kind: "returned", values: [run(10)] });
  assert.ok(sys.jit!.stats.handlerEntries > 0);
  assert.equal(sys.jit!.stats.rpnExprsCompiled, 2);
  sys.destroy();
});

test("TEST-JITC-78: composed word bounds match a direct pop-then-push simulation", () => {
  const ops = [[0, 0], [0, 2], [1, 0], [1, 1], [2, 1], [4, 2], [5, 2]] as const;
  for (const a of ops) for (const b of ops) for (const c of ops) {
    const path = [a, b, c];
    let height = 0, low = 0, high = 0;
    for (const [pop, push] of path) {
      height -= pop;
      low = Math.min(low, height);
      height += push;
      high = Math.max(high, height);
    }
    for (let split = 0; split <= path.length; split++) {
      const left = new WordSummary(), right = new WordSummary();
      for (const [pop, push] of path.slice(0, split)) left.op(pop, push);
      for (const [pop, push] of path.slice(split)) right.op(pop, push);
      left.append(right.required, right.delta, right.peak);
      assert.deepEqual([left.required, left.delta, left.peak], [Math.abs(low), height, high]);
    }
  }
});

test("TEST-JITC-78: a fused local add preserves the exit and needs no shared temporaries", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: new CodeBuilder()
      .localGet(0).i32Const(1).op(OP.I32_ADD).localSet(0).op(OP.RETURN).bytes }],
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "jit", enableRpn });
    const loaded = sys.vsoc.load(wasm);
    assert.ok(loaded.ok);
    const mod = loaded.value;
    const f = mod.functions[0]!;
    assert.equal(f.maxOperandWords, 2);
    // Planning uses only width annotations, even for a local access.
    Object.defineProperty(f, "localTypes", { get() { assert.fail("typed backend reached during planning"); } });
    const plan = planBasicBlockTrace(mod, sourceFor(mod, mod.blocks[f.entryBlockIndex]!), enableRpn);
    assert.ok(plan && plan.exits.primary.kind === "opcode");
    assert.equal(plan.exits.primary.pc, f.startPc + 7);
    assert.deepEqual(plan.effect, { required: 0, delta: 0, peak: enableRpn ? 0 : 2 });
    sys.destroy();
  }
});

function resourceCandidate(body: CodeBuilder, enableRpn: boolean, locals: number) {
  const sys = createSystem({ mode: "jit", enableRpn });
  const loaded = sys.vsoc.load(emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: Array(locals).fill(VALTYPE_I32),
      exportName: "run", body: body.op(OP.RETURN).bytes }],
  }));
  assert.ok(loaded.ok);
  const mod = loaded.value;
  return {
    common: sys.jit!.commonCode!,
    compile: (operations: number, bytes = 1536, bankBytes = 2048, slot = 0) => compileBasicBlockTrace(
      mod, sourceFor(mod, mod.blocks[0]!), slot, operations, 1, sys.jit!.commonCode!,
      { enableRpn, maxBodyBytes: bytes, bankBytes, withInstrumentation: true }),
    destroy: () => sys.destroy(),
  };
}

test("TEST-JITC-80: count expanded operations across a chain, not scanner invocations", () => {
  for (const enableRpn of [false, true]) for (const count of [64, 65]) {
    const b = new CodeBuilder();
    for (let i = 0; i < 15; ++i) b.localGet(0).i32Const(1).op(OP.I32_ADD).localSet(0);
    b.localGet(0);
    for (let i = 61; i < count; ++i) b.op(OP.I32_EQZ);
    const candidate = resourceCandidate(b, enableRpn, 1);
    const trace = candidate.compile(count);
    assert.ok(trace.ok);
    assert.equal(trace.value.staticInstructions, count);
    assert.equal(trace.value.bodyBytes, 15 * 7 + 2 + count - 61);
    assert.deepEqual(candidate.compile(count - 1), { ok: false, error: "trace_too_large" });
    candidate.destroy();
  }
});

test("TEST-JITC-81: charge API pool and local sync, and budget the counter variant separately", () => {
  for (const enableRpn of [false, true]) {
    const b = new CodeBuilder().i32Const(1);
    for (let i = 0; i < 16; i++) b.op(OP.I32_POPCNT);
    const full = resourceCandidate(b, enableRpn, 0);
    const trace = full.compile(64);
    assert.ok(trace.ok && trace.value.instrumentedModule);
    assert.equal(trace.value.apiRecords.length, 16);
    const tooMany = resourceCandidate(new CodeBuilder().i32Const(1).raw(Array(17).fill(OP.I32_POPCNT)), enableRpn, 0);
    assert.deepEqual(tooMany.compile(64, 4096), { ok: false, error: "body_too_large" });
    tooMany.destroy();
    full.destroy();
  }

  // A single constant is copied verbatim in plain mode. Exact fit leaves no
  // room for instrumentation. No extra pool reservation for a direct stencil.
  const plain = resourceCandidate(new CodeBuilder().i32Const(1), false, 0);
  const exact = plain.compile(1, 2);
  assert.ok(exact.ok);
  assert.equal(exact.value.instrumentedModule, null);
  assert.equal(exact.value.bodyBytes, 2);
  assert.deepEqual(plain.compile(1, 1), { ok: false, error: "body_too_large" });
  plain.destroy();

  // Find the first admitted combined size without consulting the cost table.
  const threshold = (n: number) => {
    const item = resourceCandidate(new CodeBuilder().i32Const(1).op(OP.I32_POPCNT), false, n);
    let lo = 0, hi = 512;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (item.compile(2, mid).ok) hi = mid;
      else lo = mid;
    }
    const accepted = item.compile(2, hi);
    assert.ok(accepted.ok && accepted.value.bodyBytes + 4 <= hi);
    assert.deepEqual(item.compile(2, lo), { ok: false, error: "body_too_large" });
    item.destroy();
    return hi;
  };
  // 2 B constant + (6 B argument/result + 6 B packed index + 5 B call
  // + 3 B guard + 18 B abort + 1 B cast) + 4 B pool record.
  assert.equal(threshold(0), 45);
  assert.equal(threshold(3), 45 + 3 * 4);
});

test("TEST-JITC-80: nop and END_STACK are free, but one MAC reserves its full expansion", () => {
  for (const enableRpn of [false, true]) {
    const b = new CodeBuilder().raw(Array(70).fill(OP.NOP))
      .localGet(0).localGet(0).op(OP.I32_MUL).localGet(0).op(OP.I32_ADD).localSet(0).localGet(0);
    const candidate = resourceCandidate(b, enableRpn, 1);
    assert.deepEqual(candidate.compile(6), { ok: false, error: "trace_too_large" });
    const trace = candidate.compile(7);
    assert.ok(trace.ok);
    assert.equal(trace.value.staticInstructions, 7);
    assert.equal(trace.value.bodyBytes, 12);
    candidate.destroy();
  }
});

test("TEST-JITR-139: placement includes the envelope and API pool at the widest slot", () => {
  const item = resourceCandidate(new CodeBuilder().i32Const(1).op(OP.I32_POPCNT), false, 0);
  const trace = item.compile(2);
  const widest = item.compile(2, 1536, 2048, item.common.exitSlot - 1);
  assert.ok(trace.ok && widest.ok);
  const bytes = widest.value.codeBytes + 4;
  assert.equal(trace.value.placementBytes, trace.value.codeBytes + 4);
  assert.ok(trace.value.placementBytes < bytes);
  assert.ok(item.compile(2, 1536, bytes).ok);
  assert.deepEqual(item.compile(2, 1536, bytes - 1), { ok: false, error: "bank_too_small" });
  item.destroy();
});

test("TEST-JITR-148: admission matches the maximum emitted size over the configured slots", () => {
  const sys = createSystem({ mode: "jit" });
  const loaded = sys.vsoc.load(buildSumLoopWasm());
  assert.ok(loaded.ok && sys.jit?.commonCode);
  const mod = loaded.value;
  for (const slotCount of [3, 33, 63, 66, 72]) {
    const common = new CommonCodeRegion({ slots: slotCount });
    const compile = (slot: number, bankBytes: number) =>
      compileLoopTrace(mod, sourceFor(mod, mod.blocks[0]!), slot, 64, 1, common, { bankBytes });
    const sizes = Array.from({ length: slotCount }, (_, slot) => {
      const trace = compile(slot, 2048);
      assert.ok(trace.ok);
      return trace.value.codeBytes + 4 * trace.value.apiRecords.length;
    });
    const bound = Math.max(...sizes);
    for (const [slot, size] of sizes.entries()) {
      const accepted = compile(slot, bound);
      assert.ok(accepted.ok);
      assert.equal(accepted.value.placementBytes, size);
      assert.deepEqual(compile(slot, bound - 1), { ok: false, error: "bank_too_small" });
    }
  }
  sys.destroy();
});

test("TEST-JITR-148: both exits and both nested length prefixes grow at the boundary", () => {
  const body = new CodeBuilder().localGet(0).op(OP.I32_POPCNT).op(OP.I32_POPCNT);
  for (let i = 0; i < 6; i++) body.i32Const(1).op(OP.I32_ADD);
  const sys = createSystem({ mode: "jit", enableRpn: false });
  const loaded = sys.vsoc.load(emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "branch", body: body.if_()
      .i32Const(1).localSet(0).else_().i32Const(2).localSet(0).end().localGet(0).bytes }],
  }));
  assert.ok(loaded.ok && sys.jit?.commonCode);
  const common = sys.jit.commonCode;
  const mod = loaded.value;
  const compile = (slot: number, bankBytes: number) =>
    compileBasicBlockTrace(mod, sourceFor(mod, mod.blocks[0]!), slot, 64, 1, common, { enableRpn: false, bankBytes });
  const low = compile(0, 2048);
  const high = compile(71, 2048);
  assert.ok(low.ok && high.ok);
  assert.ok(low.value.exits.taken);
  assert.equal(low.value.apiRecords.length, 2);
  // Two packed indices grow by 2 B each, four slot writes by 1 B each,
  // and the function and Code section lengths each need one more byte.
  const cap = high.value.codeBytes + 8;
  assert.equal(cap - low.value.placementBytes, 10);
  assert.deepEqual(compile(0, cap - 1), { ok: false, error: "bank_too_small" });
  assert.ok(compile(0, cap).ok);
  sys.destroy();
});

test("TEST-JITR-149: rejection survives rotation and either call order, eviction permits promotion", () => {
  const body = new CodeBuilder().loop()
    .localGet(1).localGet(0).op(OP.I32_ADD).localSet(1)
    .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(1).bytes;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: ["a", "b"].map(exportName => ({ typeIndex: 0, locals: [VALTYPE_I32], exportName, body })),
  });
  for (const order of [["a", "b"], ["b", "a"]]) {
    // The same loop occupies 266 B at slot 0, 267 B at slot 2 and 270 B at slot 71.
    for (const [bank, entries, fits] of [[266, 24, false], [267, 1, true], [269, 24, false], [270, 24, true]] as const) {
      const sys = createSystem({ mode: "jit", config: { jitBankSize: bank, jitBankEntryCapacity: entries,
        jitCacheBytes: 4096, jitCommonCodeBytes: 4096 - 3 * bank } });
      const loaded = sys.vsoc.load(wasm);
      assert.ok(loaded.ok && sys.jit?.codeCache);
      const { stats, codeCache } = sys.jit;
      const loops = loaded.value.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
      const run = () => {
        for (const name of order) {
          assert.deepEqual(sys.vsoc.callExport(name, [5]), { kind: "returned", values: [15] });
        }
      };
      run();
      assert.equal(stats.compilations, fits ? 2 : 0);
      assert.equal(codeCache.stats.rotations, fits ? 1 : 0);
      for (let i = 0; i < 3; i++) codeCache.rotateAndEvictOldest();
      assert.deepEqual(loops.map(b => b.jit!.cacheReference), Array(2).fill(fits ? 3 * entries + 1 : JIT_REF_UNOBSERVED));
      run();
      assert.equal(stats.compilations, fits ? 4 : 0);
      assert.equal(stats.compileFailures, fits ? 0 : 2);
      sys.jit.flush();
      assert.deepEqual(loops.map(b => b.jit!.cacheReference), [JIT_REF_UNOBSERVED, JIT_REF_UNOBSERVED]);
      run();
      assert.equal(stats.compilations, fits ? 4 : 0);
      assert.equal(stats.compileFailures, fits ? 0 : 2);
      sys.destroy();
    }
  }
});

test("TEST-JITR-140: bank count and byte limits rotate independently", () => {
  const cache = new ThreeBankCodeCache(2048);
  assert.throws(() => cache.insert(0, null, 2049), RangeError);
  assert.equal(cache.residentCount, 0);
  for (let i = 0; i < 25; i++) {
    const entry = cache.insert(i * 16, null, 64);
    assert.equal(entry.bankIndex, i < 24 ? 0 : 2);
  }
  assert.equal(cache.insert(400, null, 1984).bankIndex, 2);
  assert.equal(cache.insert(416, null, 1).bankIndex, 1);
});

test("TEST-JITR-141: preview at saturation preserves residents until successful placement", () => {
  for (const limit of [1, 2, 24]) {
    const cache = new ThreeBankCodeCache(2048, {}, 3, limit);
    for (let i = 0; i < 9 * limit; i++) {
      const slot = cache.peekNextSlot();
      assert.ok(slot >= 0 && slot < 3 * limit);
      if (i % limit === 0 && i >= 3 * limit) {
        const victim = cache.getEntryBySlot(slot);
        assert.ok(victim);
        assert.throws(() => cache.insert(0, null, 2049), RangeError);
        assert.equal(cache.getEntryBySlot(slot), victim);
        assert.equal(cache.residentCount, 3 * limit);
      }
      const entry = cache.insert((9 * limit - i) * 4, null, 64);
      assert.equal(entry.slotId, slot);
      assert.equal(cache.getEntryBySlot(slot), entry);
      assert.equal(cache.residentCount, Math.min(Math.floor(i / limit), 2) * limit + i % limit + 1);
    }
  }
  assert.throws(() => new ThreeBankCodeCache(2048, {}, 3, 10923));
});

test("TEST-JITR-142: both exits share a bank limit and failed retarget preserves the old edge", () => {
  const cache = new ThreeBankCodeCache(2048, {}, 3, 24, 1);
  const a = cache.insert(0, null, 16);
  const b = cache.insert(4, null, 16);
  cache.rotateAndEvictOldest();
  const src = cache.insert(8, null, 16);
  assert.ok(cache.linkChain(src.slotId, a.slotId));
  assert.ok(cache.linkChain(src.slotId, a.slotId));
  assert.ok(cache.linkChain(src.slotId, b.slotId));
  assert.equal(cache.linkAltChain(src.slotId, a.slotId), false);
  assert.ok(cache.linkAltChain(src.slotId, src.slotId));
  assert.equal(cache.linkChain(src.slotId, src.slotId), false);
  assert.equal(src.chainTargetSlot, b.slotId);
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(src.chainTargetSlot, null);
  assert.equal(src.altChainTargetSlot, src.slotId);
  assert.equal(cache.stats.unlinkedChains, 1);
  cache.rotateAndEvictOldest();
  assert.equal(cache.stats.unlinkedChains, 2);
});

test("TEST-JITR-143: source eviction swaps the tail and preserves surviving exits across slot reuse", () => {
  const cleared: string[] = [];
  const cache = new ThreeBankCodeCache(2048, {
    onUnlink: (src, dst) => cleared.push(`${src}->${dst}`),
    onAltUnlink: (src, dst) => cleared.push(`${src}~>${dst}`),
  }, 3, 24, 3);
  const a = cache.insert(0, null, 16);
  const b = cache.insert(4, null, 16);
  assert.ok(cache.linkChain(a.slotId, b.slotId));
  assert.ok(cache.linkAltChain(b.slotId, a.slotId));
  cache.rotateAndEvictOldest();
  const dst = cache.insert(8, null, 16);
  assert.ok(cache.linkAltChain(a.slotId, dst.slotId));
  assert.ok(cache.linkChain(b.slotId, dst.slotId));
  cache.rotateAndEvictOldest();
  const src = cache.insert(12, null, 16);
  assert.ok(cache.linkAltChain(src.slotId, dst.slotId));
  cache.rotateAndEvictOldest();
  assert.deepEqual(cleared.sort(), ["0->1", "0~>2", "1->2", "1~>0"]);
  const reuse = cache.insert(16, null, 16);
  assert.equal(reuse.slotId, b.slotId);
  assert.ok(cache.linkChain(reuse.slotId, src.slotId));
  cache.rotateAndEvictOldest();
  assert.equal(src.altChainTargetSlot, null);
  assert.equal(reuse.chainTargetSlot, src.slotId);
  assert.equal(cleared.at(-1), "3~>2");
  assert.equal(cleared.length, 5);
  assert.equal(cache.hasDanglingChain(), false);
});

test("TEST-JITR-144: 32 packed exits per bank, including the highest alternate source", () => {
  const cache = new ThreeBankCodeCache(2048);
  const entries = Array.from({ length: 72 }, (_, i) => cache.insert(i * 4, null, 16));
  for (let i = 56; i <= 71; ++i) {
    assert.ok(cache.linkChain(i, 24));
    assert.ok(cache.linkAltChain(i, 24));
  }
  assert.equal(cache.linkAltChain(55, 24), false);
  assert.ok(cache.linkAltChain(71, 48));
  assert.ok(cache.linkAltChain(55, 24));
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(cache.stats.unlinkedChains, 32);
  assert.equal(entries[71]!.chainTargetSlot, null);
  assert.equal(entries[71]!.altChainTargetSlot, 48);
  assert.throws(() => new ThreeBankCodeCache(2048, {}, 3, 24, 65536));
});

test("TEST-JITR-145: slot and countdown ranges exactly fill a byte", () => {
  for (const [entries, threshold] of [[24, 182], [1, 251]] as const) {
    const config = { jitBankEntryCapacity: entries, jitHotThreshold: threshold };
    const sys = createSystem({ mode: "jit", config });
    const loaded = sys.vsoc.load(buildSumLoopWasm());
    assert.ok(loaded.ok && sys.jit);
    const loop = loaded.value.blocks[0]!;
    assert.equal(loop.jit!.cacheReference, 253);
    for (let i = 1; i <= threshold; i++) {
      assert.deepEqual(sys.vsoc.callExport("sum", [1]), { kind: "returned", values: [1] });
      assert.equal(loop.jit!.cacheReference, i === threshold ? 0 : 253 - i);
    }
    assert.equal(sys.jit.stats.compilations, 1);
    sys.destroy();
    const wide = createSystem({ mode: "jit", config: { ...config, jitHotThreshold: threshold + 1 } });
    assert.equal(wide.jit?.jitUnobserved, 65534);
    const m = wide.vsoc.load(buildSumLoopWasm());
    assert.ok(m.ok);
    assert.equal(m.value.blocks[0]!.jit!.cacheReference, 254);
    wide.vsoc.callExport("sum", [1]);
    assert.equal(m.value.blocks[0]!.jit!.cacheReference, 253);
    wide.destroy();
    for (const jitHotThreshold of [0, 1.5]) {
      assert.throws(() => createSystem({ mode: "jit", config: { ...config, jitHotThreshold } }), /hot threshold/);
    }
  }
});

test("TEST-JITR-06 / TEST-JITR-146: adjacent heads at PC 5 and 7 have independent eligibility", () => {
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 2 } });
  const loaded = sys.vsoc.load(emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run",
      body: new CodeBuilder().op(OP.NOP).op(OP.NOP).loop().i32Const(4).op(OP.DROP).end().bytes }],
  }));
  assert.ok(loaded.ok && sys.jit?.codeCache);
  const [a, b] = loaded.value.blocks;
  assert.deepEqual([a!.headPc, b!.headPc], [5, 7]);
  assert.equal(a!.jit!.cacheReference, JIT_REF_UNOBSERVED);
  assert.equal(b!.jit!.cacheReference, 73);
  const run = () => assert.deepEqual(sys.vsoc.callExport("run", []), { kind: "returned", values: [] });
  run();
  assert.equal(b!.jit!.cacheReference, 72);
  for (let i = 0; i < 3; i++) sys.jit.codeCache.rotateAndEvictOldest();
  assert.equal(b!.jit!.cacheReference, 72);
  run();
  assert.equal(b!.jit!.cacheReference, 0);
  for (let i = 0; i < 3; i++) sys.jit.codeCache.rotateAndEvictOldest();
  assert.equal(b!.jit!.cacheReference, 73);
  assert.equal(a!.jit!.cacheReference, JIT_REF_UNOBSERVED);
  sys.destroy();
});

test("TEST-JITR-147 / TEST-JITR-14: synchronous promotion follows execution order and failures stay disabled", () => {
  for (const jitMaxBodyBytes of [1, 1536]) {
    const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 1, jitMaxBodyBytes } });
    const loaded = sys.vsoc.load(buildTwoLoopsWasm());
    assert.ok(loaded.ok && sys.jit);
    const loops = loaded.value.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
    const run = () => assert.deepEqual(sys.vsoc.callExport("two_loops", [5, 4]), { kind: "returned", values: [55] });
    run();
    assert.deepEqual(loops.map(b => b.jit!.cacheReference), jitMaxBodyBytes === 1 ? [254, 254] : [0, 1]);
    run();
    assert.equal(sys.jit.stats.compilations, jitMaxBodyBytes === 1 ? 0 : 2);
    assert.equal(sys.jit.stats.compileFailures, jitMaxBodyBytes === 1 ? 2 : 0);
    sys.destroy();
  }
});

test("TEST-JITR-71: failure in one function leaves its neighbor eligible", () => {
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 1, maxTraceInstructions: 4 } });
  const loaded = sys.vsoc.load(emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [4, 1].map((repeat, index) => {
      const body = new CodeBuilder().loop();
      for (let i = 0; i < repeat; i++) body.i32Const(1).op(OP.DROP);
      return { typeIndex: 0, locals: [], exportName: "f" + index, body: body.end().bytes };
    }),
  }));
  assert.ok(loaded.ok && sys.jit);
  const loops = loaded.value.blocks.filter(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE);
  assert.deepEqual(loops.map(b => b.jit!.cacheReference), [72, 72]);
  const run = (name: string) => assert.deepEqual(sys.vsoc.callExport(name, []), { kind: "returned", values: [] });
  run("f0");
  assert.deepEqual(loops.map(b => b.jit!.cacheReference), [254, 72]);
  run("f1");
  run("f0");
  assert.deepEqual(loops.map(b => b.jit!.cacheReference), [254, 0]);
  assert.equal(sys.jit.stats.compileFailures, 1);
  assert.equal(sys.jit.stats.compilations, 1);
  sys.destroy();
});

test("TEST-JITR-05: idle cannot reset or advance the countdown", () => {
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 5 } });
  const loaded = sys.vsoc.load(buildSumLoopWasm());
  assert.ok(loaded.ok && sys.jit);
  assert.deepEqual(sys.vsoc.callExport("sum", [4]), { kind: "returned", values: [10] });
  for (let i = 0; i < 2; i++) {
    sys.coos.triggerIdle();
    assert.equal(sys.jit.stats.compilations, 0);
    assert.equal(loaded.value.blocks[0]!.jit!.cacheReference, 72);
  }
  assert.deepEqual(sys.vsoc.callExport("sum", [1]), { kind: "returned", values: [1] });
  assert.equal(sys.jit.stats.compilations, 1);
  assert.equal(sys.jit.stats.handlerEntries, 1);
  sys.destroy();
});

test("TEST-JITC-82: stencil relocation capacity covers mixed streams and fixed exits", async () => {
  const { compilerWorkspace } = await import("../src/tier3_plugins/jit/trace_resources.ts");
  const { wasmWorkspace } = await import("../src/tier3_plugins/jit/jit_compiler.ts");
  const cfg = { maxTraceInstructions: 64, jitMaxBodyBytes: 1536 };
  assert.deepEqual(wasmWorkspace(cfg, 0, 0), { relocationCapacity: 0, workspaceBytes: 1536 });
  const forms = [{ operations: 0, relocations: 0 }, { operations: 1, relocations: 1 },
    { operations: 3, relocations: 5 }];
  const bound = compilerWorkspace(cfg, forms, 2, 4, 32, 64);
  assert.deepEqual(bound, { relocationCapacity: 108, workspaceBytes: 2064 });
  for (let fused = 0; fused <= 21; fused++) {
    const singles = 64 - 3 * fused;
    assert.ok(2 + 5 * fused + singles <= bound.relocationCapacity);
  }
  assert.throws(() => compilerWorkspace(cfg, [{ operations: 0, relocations: 1 }], 0, 4, 0, 0), /Zero-cost/);
  assert.throws(() => compilerWorkspace(cfg, forms, 0, 0, 0, 0), /record size/);
  assert.throws(() => compilerWorkspace(cfg, forms, 0, Number.MAX_SAFE_INTEGER, 0, 0), /overflow/);
});

test("TEST-JITC-83: the body cannot consume the shared output's pool partition", () => {
  const output = new Uint8Array(6).fill(255);
  const builder = new TraceBuilder(output, 2, 4);
  assert.ok(builder.emitBytes([1, 2]));
  assert.equal(builder.emitBytes([3]), false);
  assert.deepEqual([...output], [1, 2, 255, 255, 255, 255]);
  assert.throws(() => new TraceBuilder(output, 3, 4));
});

test("TEST-JITC-84: Loader spans cover zero-cost operations and rejected candidates", () => {
  for (const enableRpn of [true, false]) {
    const sys = createSystem({ mode: "jit", enableRpn });
    const loaded = sys.vsoc.load(emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run",
        body: new CodeBuilder().raw(Array(70).fill(OP.NOP)).i32Const(1).op(OP.RETURN).bytes }],
    }));
    assert.ok(loaded.ok);
    const mod = loaded.value;
    const block = mod.blocks[0]!;
    const input = loaderIntervals(mod, sourceFor(mod, block));
    assert.ok(input.prefix.code >= 72n);
    assert.equal(input.loop, undefined);
    const work = jitWork(sys.config, mod, sourceFor(mod, block)).compile;
    assert.equal(work.code, 3n * input.prefix.code);
    assert.equal(work.annotations, 3n * input.prefix.annotations);
    assert.equal(work.operations, 64n);
    assert.equal(work.relocations, 0n);
    assert.equal(jitWork(sys.config, mod, sourceFor(mod, block), true).compile.code, 4n * input.prefix.code);
    const small = jitWork({ ...sys.config, maxTraceInstructions: 1 }, mod, sourceFor(mod, block));
    assert.equal(small.compile.code, work.code);
    const rejected = compileBasicBlockTrace(mod, sourceFor(mod, block), 0, 64, 1, sys.jit!.commonCode!,
      { enableRpn, maxBodyBytes: 1 });
    assert.deepEqual(rejected, { ok: false, error: "body_too_large" });
    sys.destroy();
  }
});

test("TEST-JITR-151: loop and prefix passes, rotation, shared yield count and path costs", () => {
  const sys = createSystem({ mode: "jit" });
  const loaded = sys.vsoc.load(buildSumLoopWasm());
  assert.ok(loaded.ok);
  const mod = loaded.value;
  const block = mod.blocks.find(b => b.jit!.loopIndex !== BLOCK_INDEX_NONE)!;
  const input = loaderIntervals(mod, sourceFor(mod, block));
  assert.equal(input.loop?.code, BigInt(mod.loopExits[block.jit!.loopIndex]!.loopEndPc + 1 - block.headPc));
  assert.equal(input.loop?.annotations, BigInt(mod.loopExits[block.jit!.loopIndex]!.loopExitRel - block.entryRel));
  const work = jitWork(sys.config, mod, sourceFor(mod, block), true);
  assert.equal(work.compile.code, 3n * input.loop!.code + 4n * input.prefix.code);
  assert.equal(work.compile.annotations, 3n * input.loop!.annotations + 4n * input.prefix.annotations);
  assert.equal(work.cache.linkAttempts, 144n);
  assert.equal(work.cache.removalProbes, 984n);
  assert.equal(work.cache.searches, 1n);
  assert.equal(work.cache.insertionMoves, 23n);
  assert.equal(work.cache.mergeComparisons, 144n);
  assert.equal(work.run.segments, 135n);
  assert.equal(jitWork(sys.config, mod, sourceFor(mod, block), false, 63).run.segments, 72n);
  assert.throws(() => jitWork(sys.config, mod, sourceFor(mod, block), false, 64));
  const single = jitWork({ ...sys.config, jitBankEntryCapacity: 1,
    jitMaxInboundChainsPerBank: 0, loopBackedgeYieldThreshold: 1 }, mod, sourceFor(mod, block));
  assert.equal(single.cache.insertionMoves, 0n);
  assert.equal(single.cache.removalProbes, 0n);
  assert.equal(single.run.segments, 3n);
  const prices = {
    dispatch: 1n,
    compile: { candidates: 0n, code: 2n, annotations: 0n, locals: 0n, globals: 0n, spill: 0n,
      operations: 0n, output: 0n, relocations: 0n, modules: 0n },
    cache: { registrations: 0n, victims: 0n, incoming: 0n, outgoing: 0n, removalProbes: 0n,
      mergeComparisons: 3n, searches: 0n, insertionMoves: 0n, neighbors: 0n, linkAttempts: 0n },
    run: { entries: 0n, segments: 5n, operations: 0n, apiCalls: 0n, syncLocals: 0n, spill: 0n },
  };
  const failed = 1n + 2n * work.compile.code;
  assert.deepEqual(priceJitWork(work, prices), {
    observe: 1n, failed, resident: 676n, promoted: failed + 3n * 144n + 675n,
  });
  assert.throws(() => priceJitWork(work, { ...prices, run: { ...prices.run, apiCalls: -1n } }));
  sys.destroy();
});

test("TEST-JITR-152: Minimal accepts the sum loop and refuses oversized metadata", async () => {
  const { MINIMAL_CONFIG_PATH } = await import("../src/tier1_core/config.ts");
  const { BumpArena } = await import("../src/tier1_core/containers.ts");
  const { loadWasmModule } = await import("../src/tier2_runtime/wasm/module.ts");
  const large = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: Array.from({ length: 74 }, () => ({ typeIndex: 0, locals: [], body: new CodeBuilder().bytes })),
  });
  assert.ok(loadWasmModule(large, new BumpArena(4096)).ok);
  const previous = new BumpArena(6144);
  assert.ok(loadWasmModule(large, previous, { jitUnobserved: JIT_REF_UNOBSERVED }).ok);
  assert.ok(previous.used > 4096);
  const minimal = new BumpArena(4096);
  assert.equal(loadWasmModule(large, minimal, { jitUnobserved: JIT_REF_UNOBSERVED }).ok, false);
  assert.equal(minimal.used, 0);
  for (const enableRpn of [true, false]) {
    const sys = createSystem({ configPath: MINIMAL_CONFIG_PATH, enableRpn });
    const rejected = sys.vsoc.load(large);
    assert.ok(!rejected.ok && /arena exhausted/.test(rejected.error.message));
    const accepted = sys.vsoc.load(buildSumLoopWasm());
    assert.ok(accepted.ok && accepted.value.arenaLayout && sys.jit?.commonCode);
    assert.ok(accepted.value.arenaLayout.totalBytes <= sys.config.runtimeArenaBytes);
    assert.equal(sys.jit.commonCode.traceTable.length, 13);
    assert.ok(sys.jit.commonCode.codeBytes <= 1024);
    assert.deepEqual(sys.vsoc.callExport("sum", [10]), { kind: "returned", values: [55] });
    assert.equal(sys.jit.stats.compilations, 1);
    assert.ok(sys.jit.stats.bodyBytesTotal <= 512 && sys.jit.stats.codeBytesTotal <= 1024);
    assert.ok(sys.jit.stats.handlerEntries > 0);
    sys.destroy();
  }
});

test("TEST-JITR-153: Standard loads the common code and promotes the sum loop", async () => {
  const { STANDARD_CONFIG_PATH } = await import("../src/tier1_core/config.ts");
  const sys = createSystem({ configPath: STANDARD_CONFIG_PATH });
  assert.ok(sys.vsoc.load(buildSumLoopWasm()).ok);
  assert.ok(sys.jit?.commonCode && sys.jit.commonCode.codeBytes <= 2048);
  assert.equal(sys.jit.commonCode.traceTable.length, 73);
  assert.deepEqual(sys.vsoc.callExport("sum", [10]), { kind: "returned", values: [55] });
  assert.equal(sys.jit.stats.compilations, 1);
  assert.ok(sys.jit.stats.handlerEntries > 0);
  sys.destroy();
});

test("TEST-JITR-154: PC Max dispatches the last slot and its four-byte packed record", async () => {
  const { PC_MAX_CONFIG_PATH } = await import("../src/tier1_core/config.ts");
  const sys = createSystem({ configPath: PC_MAX_CONFIG_PATH, enableRpn: false });
  const loaded = sys.vsoc.load(buildSumLoopWasm());
  assert.ok(loaded.ok && sys.jit?.commonCode);
  const common = sys.jit.commonCode;
  assert.equal(common.traceTable.length, 12289);
  assert.equal(loaded.value.blocks[0]!.jit!.cacheReference, 12289);
  assert.deepEqual(sys.vsoc.callExport("sum", [10]), { kind: "returned", values: [55] });
  assert.equal(sys.jit.stats.compilations, 1);
  sys.jit.flush();
  assert.equal(loaded.value.blocks[0]!.jit!.cacheReference, 65534);
  const m = sys.vsoc.load(emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(7).op(OP.I32_POPCNT).op(OP.RETURN).bytes }],
  }));
  assert.ok(m.ok);
  const region = sys.jit.commonCode;
  const last = region.exitSlot - 1;
  const compile = (slot: number, bankBytes: number) => compileBasicBlockTrace(
    m.value, sourceFor(m.value, m.value.blocks[0]!), slot, 1024, 1, region, { enableRpn: false, maxBodyBytes: 65536, bankBytes });
  const trace = compile(last, 2048);
  assert.ok(trace.ok);
  const bytes = trace.value.placementBytes;
  assert.ok(compile(0, bytes).ok);
  assert.deepEqual(compile(0, bytes - 1), { ok: false, error: "bank_too_small" });
  const records: number[] = [];
  region.setApiDispatcher((_api, packed) => { records.push(packed); return 0; });
  region.registerSlot(last, instantiateCommonBoundTrace(trace.value, last, new WebAssembly.Memory({ initial: 1 }), region, false));
  assert.equal(region.enterTrace(last), last);
  assert.deepEqual(records, [12287 * 256]);
  sys.destroy();
});

test("TEST-JITR-155: bank-local lookup and both wide reverse keys survive until retirement", () => {
  const cache = new ThreeBankCodeCache(4096, {}, 3, 4096, 256);
  for (let i = 0; i < 12288; i++) cache.insert(i * 4, null, 1);
  const last = cache.getEntryByPc(12287 * 4)!;
  assert.equal(last.slotId, 12287);
  for (let i = 12160; i < 12288; i++) {
    assert.ok(cache.linkChain(i, 4096));
    assert.ok(cache.linkAltChain(i, 4096));
  }
  assert.equal(cache.linkChain(12159, 4096), false);
  cache.rotateAndEvictOldest();
  cache.rotateAndEvictOldest();
  assert.equal(cache.stats.unlinkedChains, 256);
  assert.equal(last.chainTargetSlot, null);
  assert.equal(last.altChainTargetSlot, null);
});

test("TEST-JITR-154: PC Max retains 1024 emitted operations and executes depth 256", async () => {
  const { PC_MAX_CONFIG_PATH } = await import("../src/tier1_core/config.ts");
  const sys = createSystem({ configPath: PC_MAX_CONFIG_PATH, enableRpn: false });
  const body = new CodeBuilder().i32Const(1).raw(Array(1023).fill(OP.I32_EQZ)).op(OP.RETURN);
  const nested = new CodeBuilder();
  for (let i = 0; i < 255; ++i) nested.block();
  nested.i32Const(1).if_().i32Const(1).localSet(0);
  for (let i = 0; i < 256; ++i) nested.end();
  const loaded = sys.vsoc.load(emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [
      { typeIndex: 0, locals: [], exportName: "run", body: body.bytes },
      { typeIndex: 0, locals: [VALTYPE_I32], exportName: "deep", body: nested.localGet(0).bytes },
    ],
  }));
  assert.ok(loaded.ok && sys.jit?.commonCode);
  const m = loaded.value;
  assert.deepEqual(sys.vsoc.callExport("deep", []), { kind: "returned", values: [1] });
  const compile = (limit: number) => compileBasicBlockTrace(m, sourceFor(m, m.blocks[0]!), 0, limit, 1,
    sys.jit!.commonCode!, { enableRpn: false, maxBodyBytes: sys.config.jitMaxBodyBytes!, bankBytes: sys.config.jitBankSize! });
  const trace = compile(1024);
  assert.ok(trace.ok);
  assert.equal(trace.value.staticInstructions, 1024);
  assert.deepEqual(compile(1023), { ok: false, error: "trace_too_large" });
  sys.destroy();
});

test("TEST-JITR-156: merge the three PC ranges in order through rotation and slot reuse", () => {
  const cache = new ThreeBankCodeCache(64, {}, 3, 3, 1);
  const seen = () => {
    const out: number[] = [];
    cache.forEachResident(entry => out.push(entry.slotId));
    assert.equal(cache.residentCount, out.length);
    return out;
  };
  assert.deepEqual(seen(), []);
  for (const pc of [90, 30, 60, 80, 20, 50, 70, 10, 40]) cache.insert(pc, null, 1);
  assert.deepEqual(seen(), [7, 4, 1, 8, 5, 2, 6, 3, 0]);
  for (const [i, slot] of seen().entries()) assert.equal(cache.getEntryByPc((i + 1) * 10)?.slotId, slot);
  assert.equal(cache.getEntryByPc(21), undefined);
  // PC order determines which source wins when only one key is available.
  cache.forEachResident(e => { if (e.headPc < 50) cache.linkChain(e.slotId, 6); });
  assert.equal(cache.getEntryBySlot(7)?.chainTargetSlot, 6);
  assert.equal(cache.getEntryBySlot(4)?.chainTargetSlot, null);
  assert.equal(cache.insert(35, null, 1).slotId, 0);
  assert.deepEqual(seen(), [7, 4, 0, 8, 5, 6, 3]);
  for (const pc of [30, 60, 90]) assert.equal(cache.getEntryByPc(pc), undefined);
  assert.equal(cache.getEntryByPc(35)?.slotId, 0);
  for (let i = 0; i < 3; i++) cache.rotateAndEvictOldest();
  assert.deepEqual(seen(), []);
  assert.equal(cache.hasDanglingChain(), false);
});

test("TEST-JITR-157: both surviving tables attain the shrinking-prefix bound", async () => {
  const { MINIMAL_CONFIG_PATH, STANDARD_CONFIG_PATH, PC_MAX_CONFIG_PATH, loadSystemConfig } =
    await import("../src/tier1_core/config.ts");
  const sys = createSystem({ mode: "jit" });
  const loaded = sys.vsoc.load(buildSumLoopWasm());
  assert.ok(loaded.ok);
  for (const [path, expected] of [[MINIMAL_CONFIG_PATH, 52], [STANDARD_CONFIG_PATH, 984],
    [PC_MAX_CONFIG_PATH, 1056]] as const) {
    const cfg = loadSystemConfig(path);
    const n = cfg.jitBankEntryCapacity!, h = cfg.jitMaxInboundChainsPerBank!;
    const m = Math.min(n, h);
    const cache = new ThreeBankCodeCache(n, {}, 3, n, h);
    for (let i = 0; i < 3 * n; i++) cache.insert(i, null, 1);
    // Surviving sources fill the prefix. Retiring sources are removed in
    // ascending PC order, so each search must reach the last occupied key.
    for (let i = 0; i < h - m; i++) {
      assert.ok(cache.linkChain(n + i, 2 * n));
      assert.ok(cache.linkChain(2 * n + i, n));
    }
    for (let i = m - 1; i >= 0; i--) {
      assert.ok(cache.linkChain(i, n));
      assert.ok(cache.linkAltChain(i, 2 * n));
    }
    // Observe the actual array accesses without adding counters to production.
    // Each swap reads and writes one key in addition to the comparison reads.
    let reads = 0, swaps = 0;
    for (const bank of cache["banks"].slice(1)) {
      const table = new Proxy(bank.inbound, {
        get(target, key) {
          if (typeof key === "string" && /^\d+$/.test(key)) ++reads;
          return Reflect.get(target, key);
        },
        set(target, key, value: number) {
          ++swaps;
          return Reflect.set(target, key, value);
        },
      });
      Object.defineProperty(bank, "inbound", { value: table });
    }
    cache.rotateAndEvictOldest();
    const { cache: work } = jitWork(cfg, loaded.value, sourceFor(loaded.value, loaded.value.blocks[0]!));
    assert.equal(swaps, 2 * m);
    assert.equal(work.outgoing, BigInt(swaps));
    assert.equal(reads - swaps, expected);
    assert.equal(work.removalProbes, BigInt(expected));
    assert.equal(cache.hasDanglingChain(), false);
  }
  sys.destroy();
});

test("TEST-JITR-158: an unmeasured execution invalidates the whole aggregate, including after eviction", async () => {
  const { MINIMAL_CONFIG_PATH } = await import("../src/tier1_core/config.ts");
  for (const bytes of [512, 1536]) {
    const sys = createSystem({ configPath: MINIMAL_CONFIG_PATH, measureInstructions: true,
      config: { jitMaxBodyBytes: bytes, jitHotThreshold: 1, loopBackedgeYieldThreshold: 8 } });
    assert.ok(sys.jit && sys.vsoc.load(buildSumLoopWasm()).ok);
    const { stats } = sys.jit;
    assert.deepEqual(stats.measurement, { traceHits: 0, chainHits: 0, dynamicInstructionsTotal: 0n });
    assert.deepEqual(sys.vsoc.callExport("sum", [3]), { kind: "returned", values: [6] });
    assert.ok(stats.measurement && stats.measurement.traceHits === 1);
    const before = stats.handlerEntries;
    assert.ok(sys.vsoc.load(buildMemFillSumWasm()).ok);
    assert.ok(stats.measurement);
    const stop = sys.vsoc.callExport("fill_sum", [16]);
    assert.ok(stop.kind === "yield");
    assert.equal(stats.handlerEntries, before + 1);
    assert.equal(stats.measurement === null, bytes === 512);
    assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [240] });
    assert.equal(stats.handlerEntries, before + 2);
    assert.equal(stats.compilations, 2);
    assert.equal(stats.compileFailures, 0);
    assert.ok(stats.apiCalls > 0 && stats.bodyBytesTotal > 0);
    for (let i = 0; i < 3; i++) sys.jit.codeCache!.rotateAndEvictOldest();
    assert.ok(sys.vsoc.load(buildTwoLoopsWasm()).ok);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(sys.vsoc.callExport("two_loops", [3, 2]), { kind: "returned", values: [26] });
    }
    assert.equal(stats.handlerEntries, before + 5);
    if (bytes === 512) assert.equal(stats.measurement, null);
    else {
      assert.ok(stats.measurement);
      assert.equal(stats.measurement.chainHits, 1);
      assert.equal(stats.measurement.traceHits, stats.handlerEntries + 1);
      assert.ok(stats.measurement.dynamicInstructionsTotal > 0n);
    }
    sys.destroy();
  }
});

test("TEST-JITR-158: a failed promotion leaves a complete zero, disabled measurement is unavailable", () => {
  for (const measureInstructions of [true, false]) {
    const sys = createSystem({ mode: "jit", measureInstructions, config: { jitHotThreshold: 1, jitMaxBodyBytes: 1 } });
    assert.ok(sys.jit && sys.vsoc.load(buildSumLoopWasm()).ok);
    assert.deepEqual(sys.vsoc.callExport("sum", [3]), { kind: "returned", values: [6] });
    assert.equal(sys.jit.stats.compileFailures, 1);
    assert.equal(sys.jit.stats.handlerEntries, 0);
    assert.deepEqual(sys.jit.stats.measurement, measureInstructions
      ? { traceHits: 0, chainHits: 0, dynamicInstructionsTotal: 0n } : null);
    sys.destroy();
  }
});

test("TEST-JITR-95: blocks with equal low PC bits have independent JIT references", async () => {
  const { loadWasmModule } = await import("../src/tier2_runtime/wasm/module.ts");
  const body = Array<number>(65535).fill(OP.NOP);
  body.push(OP.RETURN);
  const bytes = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], body }],
  });
  const loaded = loadWasmModule(bytes, undefined, { jitUnobserved: JIT_REF_UNOBSERVED });
  assert.ok(loaded.ok);
  const blocks = loaded.value.blocks;
  assert.equal(blocks[1]!.headPc - blocks[0]!.headPc, 65536);
  blocks[1]!.jit!.cacheReference = 0;
  assert.equal(blocks[0]!.jit!.cacheReference, JIT_REF_UNOBSERVED);
});
