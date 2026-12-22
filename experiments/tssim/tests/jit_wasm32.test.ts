import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import {
  CARD_COMPILED,
  CARD_EXECUTED,
  CARD_HOT,
  CARD_UNEXECUTED,
  ThreeBankCodeCache,
} from "../src/tier3_plugins/jit/code_cache.ts";
import { compileLoopTrace } from "../src/tier3_plugins/jit/jit_compiler.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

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
  const jit = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true });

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

  const second = jit.vsoc.callExport("sum", [10]);
  assert.deepEqual(second, { kind: "returned", values: [55] });
  assert.equal(jit.jit!.stats.traceHits, 2);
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
  assert.ok(jit.jit!.stats.dynamicInstructionsTotal > 100n);
});

test("RPN JIT reduces static and dynamic wasm32 instructions via folding, identity, drop, and copy opt", () => {
  const wasm = buildRpnFoldDropLoopWasm();
  const interp = createSystem({ mode: "interpreter" });
  const raw = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: false });
  const rpn = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: true });

  assert.ok(interp.vsoc.load(wasm).ok);
  assert.ok(raw.vsoc.load(wasm).ok);
  assert.ok(rpn.vsoc.load(wasm).ok);

  const expected = interp.vsoc.callExport("fold_loop", [50]);
  assert.deepEqual(expected, { kind: "returned", values: [250] });
  assert.deepEqual(raw.vsoc.callExport("fold_loop", [50]), expected);
  assert.deepEqual(rpn.vsoc.callExport("fold_loop", [50]), expected);

  assert.ok(rpn.jit!.stats.staticInstructionsTotal < raw.jit!.stats.staticInstructionsTotal);
  assert.ok(rpn.jit!.stats.dynamicInstructionsTotal < raw.jit!.stats.dynamicInstructionsTotal);
  assert.ok(rpn.jit!.stats.foldedConstants >= 3);
  assert.ok(rpn.jit!.stats.simplifiedIdentities >= 1);
  assert.equal(rpn.jit!.stats.eliminatedDrops, 1);
  assert.equal(rpn.jit!.stats.eliminatedCopies, 1);
});

test("RPN spillLocalReads preserves exact value when local.set overwrites a live deferred local", () => {
  // Computes in loop: acc = (orig_x + 0) after overwriting x = 0 before br_if(0) exits.
  // Actually test materialized stack below deferred local read:
  //   loop:
  //     local.get 0          (deferred read #1 = x)
  //     local.get 0          (deferred read #2 = x)
  //     i32.const 99
  //     local.set 0          (MUST spill deferred read #1 & #2 before overwriting local 0!)
  //     i32.add              (= orig_x + orig_x)
  //     local.set 1
  //     i32.const 0
  //     br_if 0
  //   end
  //   local.get 1
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [
      {
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "spill_test",
        body: new CodeBuilder()
          .loop()
          .localGet(0)
          .localGet(0)
          .i32Const(99).localSet(0)
          .op(OP.I32_ADD)
          .localSet(1)
          .i32Const(0).brIf(0)
          .end()
          .localGet(1)
          .bytes,
      },
    ],
  });

  const interp = createSystem({ mode: "interpreter" });
  const rpn = createSystem({ mode: "jit", config: { jitHotThreshold: 1 }, optimizeRpn: true });
  assert.ok(interp.vsoc.load(wasm).ok);
  const loaded = rpn.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const compiled = compileLoopTrace(loaded.value, 0, loaded.value.functions[0]!.startPc, 64, 4, { optimizeRpn: true });
  assert.ok(compiled.ok);
  assert.ok(compiled.value.rpnStats.spilledLocals >= 2);
  const instance = new WebAssembly.Instance(compiled.value.module, {});
  const runFn = instance.exports.run;
  assert.equal(typeof runFn, "function");
  (runFn as (x: number, y: number) => void)(5, 0);
  const l0 = instance.exports.l0;
  const l1 = instance.exports.l1;
  assert.ok(l0 instanceof WebAssembly.Global && l1 instanceof WebAssembly.Global);
  assert.equal(l0.value, 99);
  assert.equal(l1.value, 10);

  const expected = interp.vsoc.callExport("spill_test", [5]);
  assert.deepEqual(expected, { kind: "returned", values: [10] });
});

test("ThreeBankCodeCache enforces Oldest execute-only, unlink-on-eviction, LIFO queue, and aging safety", () => {
  const cache = new ThreeBankCodeCache(100, 256);

  // Duplicate HOT suppression ({GOTCHA-JITR-01}) and LIFO order ({JIT_ReverseCompilationOrder})
  assert.equal(cache.enqueueHot(0), true);
  assert.equal(cache.enqueueHot(0), false);
  assert.equal(cache.enqueueHot(16), true);
  assert.equal(cache.popCompileRequest(), 16);
  assert.equal(cache.popCompileRequest(), 0);

  // Mark card 32 EXECUTED, card 48 HOT, insert at 64 -> COMPILED
  cache.markExecuted(32);
  cache.enqueueHot(48);
  const e0 = cache.insert(64, 80, 80); // bank 0 (active)
  assert.equal(cache.getCardState(32), CARD_EXECUTED);
  assert.equal(cache.getCardState(48), CARD_HOT);
  assert.equal(cache.getCardState(64), CARD_COMPILED);

  // Rotate twice: e0 moves active -> warm -> oldest
  cache.rotateAndEvictOldest(); // agingSweepStep decays ONLY EXECUTED (32), preserves HOT (48) & COMPILED (64)
  assert.equal(cache.getCardState(32), CARD_UNEXECUTED);
  assert.equal(cache.getCardState(48), CARD_HOT);
  assert.equal(cache.getCardState(64), CARD_COMPILED);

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
  assert.equal(cache.getCardState(64), CARD_UNEXECUTED);
});
