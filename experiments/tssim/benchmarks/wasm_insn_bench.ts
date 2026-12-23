/**
 * Deterministic wasm32 JIT quality benchmark (runs with real default
 * FB_CONF_INTERPRETER_YIELD_THRESHOLD = 64 via cooperative yield/resume).
 *
 * Separates portable JIT trace-body metrics (`*_static`, `*_dynamic`, `*_body_b`,
 * `api_ops`, `api_calls`) from wasm32 module wrapper bytes (`*_mod_b`).
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createSystem } from "../src/composition/create_system.ts";
import type { ExecOutcome } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_F32, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

/** Non-emitted syntax delimiters excluded from static/dynamic counts to match JIT accounting. */
function isCountedOp(opcode: number): boolean {
  return (
    opcode !== OP.NOP &&
    opcode !== OP.BLOCK &&
    opcode !== OP.LOOP &&
    opcode !== OP.ELSE &&
    opcode !== OP.END
  );
}

interface GuestMetrics {
  readonly staticInsns: number;
  readonly dynamicInsns: number;
  readonly bodyBytes: number;
}

function measureGuestBaseline(wasm: Uint8Array, fn: string, args: readonly number[]): GuestMetrics {
  const sys = createSystem({ mode: "interpreter" });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const body = loaded.value.functions[0]!;
  const staticInsns = body.ops.filter((op) => isCountedOp(op.opcode)).length;
  const bodyBytes = Math.max(0, body.endPc - body.startPc - 1); // exclude function trailing END
  const prep = sys.vsoc.prepareExport(fn, [...args]);
  assert.equal(prep, null);
  let dynamicInsns = 0;
  while (true) {
    const ctx = sys.vsoc.currentExecContext!;
    const curOp = ctx.currentFuncBody.ops[ctx.rel];
    if (curOp && isCountedOp(curOp.opcode)) dynamicInsns += 1;
    const step = sys.vsoc.stepInstruction();
    if (step !== null) {
      if (step.kind === "yield") continue;
      assert.equal(step.kind, "returned");
      break;
    }
  }
  return { staticInsns, dynamicInsns, bodyBytes };
}

function measureSystemMs(
  mode: "interpreter" | "jit",
  optimizeRpn: boolean,
  wasm: Uint8Array,
  fn: string,
  args: readonly number[],
  warmup: number,
  iters: number,
): number {
  const sys =
    mode === "interpreter"
      ? createSystem({ mode: "interpreter" })
      : createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: false, optimizeRpn });
  assert.ok(sys.vsoc.load(wasm).ok);
  for (let i = 0; i < warmup; i += 1) runToCompletion(sys, fn, args);
  const t0 = performance.now();
  for (let i = 0; i < iters; i += 1) runToCompletion(sys, fn, args);
  return performance.now() - t0;
}

function measureNativeWasmMs(
  wasm: Uint8Array,
  fn: string,
  args: readonly number[],
  expectedVal: number | bigint,
  warmup: number,
  iters: number,
  scale: number,
): number {
  const owned = new Uint8Array(wasm.byteLength);
  owned.set(wasm);
  const mod = new WebAssembly.Module(owned);
  const inst = new WebAssembly.Instance(mod, {});
  const exported = inst.exports[fn];
  assert.equal(typeof exported, "function");
  const call = exported as (...a: readonly number[]) => number | bigint;
  for (let i = 0; i < warmup; i += 1) {
    const out = call(...args);
    if (i === 0) assert.equal(out, expectedVal);
  }
  const total = iters * scale;
  const t0 = performance.now();
  for (let i = 0; i < total; i += 1) call(...args);
  return (performance.now() - t0) / scale;
}

function fmtRatio(num: number | bigint, den: number | bigint): string {
  const d = Number(den);
  return d === 0 ? "-" : `${((Number(num) / d) * 100).toFixed(1)}%`;
}

function fmtMs(ms: number): string {
  return ms >= 1 ? ms.toFixed(2) : ms.toFixed(4);
}

interface BenchCase {
  readonly name: string;
  readonly wasm: Uint8Array;
  readonly fn: string;
  readonly args: readonly number[];
}

function runToCompletion(sys: ReturnType<typeof createSystem>, fn: string, args: readonly number[]): ExecOutcome {
  let out = sys.vsoc.callExport(fn, [...args]);
  while (out.kind === "yield") out = sys.vsoc.resume();
  return out;
}

const cases: BenchCase[] = [
  {
    name: "scalar_sum_1000",
    fn: "sum",
    args: [1000],
    wasm: emitWasmModule({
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
    }),
  },
  {
    name: "mem_fill_sum_256",
    fn: "fill_sum",
    args: [256],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      memory: { initialPages: 1, maxPages: 2 },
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
    }),
  },
  {
    name: "rpn_fold_drop_1000",
    fn: "fold_loop",
    args: [1000],
    wasm: emitWasmModule({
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
    }),
  },
  {
    name: "rpn_same_local_1000",
    fn: "same_local",
    args: [1000],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "same_local",
          body: new CodeBuilder()
            .loop()
            // x - x = 0, x ^ x = 0, x & x = x, x | x = x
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
    }),
  },
  {
    name: "bit_mix_api_500",
    fn: "bit_mix",
    args: [500],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "bit_mix",
          body: new CodeBuilder()
            .loop()
            .localGet(1)
            .localGet(0).op(OP.I32_POPCNT)
            .localGet(0).i32Const(3).i32Const(4).op(OP.I32_ADD).op(OP.I32_REM_U)
            .op(OP.I32_ADD).op(OP.I32_ADD)
            .localSet(1)
            .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
            .brIf(0)
            .end()
            .localGet(1)
            .bytes,
        },
      ],
    }),
  },
  {
    name: "global_acc_500",
    fn: "global_acc",
    args: [500],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 7 }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "global_acc",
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
    }),
  },
  {
    name: "two_loops_chain_200",
    fn: "two_loops",
    args: [200, 100],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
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
    }),
  },
  {
    name: "i64_f32_mix_256",
    fn: "mix_types",
    args: [256],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I64] }],
      globals: [
        { valType: VALTYPE_I64, mutable: true, initValue: 0x100000003n },
        { valType: VALTYPE_F32, mutable: true, initValue: 1.5 },
      ],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I64],
          exportName: "mix_types",
          body: new CodeBuilder()
            .loop()
            .localGet(1).globalGet(0).op(OP.I64_ADD)
            .localGet(0).op(OP.F32_CONVERT_I32_S).globalGet(1).op(OP.F32_ADD).truncSatF32S().op(OP.I64_EXTEND_I32_S)
            .op(OP.I64_ADD).localSet(1)
            .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
            .brIf(0)
            .end()
            .localGet(1)
            .bytes,
        },
      ],
    }),
  },
  {
    name: "bulk_memory_fc_16",
    fn: "bulk_fc",
    args: [16],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      memory: { initialPages: 1, maxPages: 2 },
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32],
          exportName: "bulk_fc",
          body: new CodeBuilder()
            .loop()
            .i32Const(0).localGet(0).i32Const(64).memoryFill()
            .i32Const(128).i32Const(0).i32Const(64).memoryCopy()
            .localGet(1).i32Const(128).i32Load(0).op(OP.I32_ADD).localSet(1)
            .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
            .brIf(0)
            .end()
            .localGet(1)
            .bytes,
        },
      ],
    }),
  },
];

const TIME_WARMUP = 5;
const TIME_ITERS = 200;
const NATIVE_SCALE = 50;

console.log(`=== Fireball tssim Benchmark (plain timing: ${TIME_ITERS} iters, native scaled from ${TIME_ITERS * NATIVE_SCALE} iters, yield_threshold=64) ===`);
console.log("");
console.log("### 1. Code Quality (wasm32 instructions & bytes vs original guest .wasm)");
console.log("| case | result | guest_static | raw_static | rpn_static | rpn/guest_s | guest_dyn | raw_dyn | rpn_dyn | rpn/guest_d | guest_b | raw_body_b | rpn_body_b | rpn/guest_b | raw_mod_b | rpn_mod_b | api_ops | api_calls | folded | id | drop | copy |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
const timingRows: string[] = [];
for (const c of cases) {
  const guest = measureGuestBaseline(c.wasm, c.fn, c.args);
  const interp = createSystem({ mode: "interpreter" });
  const raw = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: false });
  const rpn = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: true });

  assert.ok(interp.vsoc.load(c.wasm).ok);
  assert.ok(raw.vsoc.load(c.wasm).ok);
  assert.ok(rpn.vsoc.load(c.wasm).ok);

  const expected = runToCompletion(interp, c.fn, c.args);
  assert.deepEqual(runToCompletion(raw, c.fn, c.args), expected);
  assert.deepEqual(runToCompletion(rpn, c.fn, c.args), expected);
  assert.equal(expected.kind, "returned");

  const rawExpected = expected.values[0]!;
  const val = String(rawExpected);
  const a = raw.jit!.stats;
  const b = rpn.jit!.stats;
  console.log(
    `| ${c.name} | ${val} | ${guest.staticInsns} | ${a.staticInstructionsTotal} | ${b.staticInstructionsTotal} | ${fmtRatio(b.staticInstructionsTotal, guest.staticInsns)} | ${guest.dynamicInsns} | ${a.dynamicInstructionsTotal} | ${b.dynamicInstructionsTotal} | ${fmtRatio(b.dynamicInstructionsTotal, guest.dynamicInsns)} | ${guest.bodyBytes} | ${a.bodyBytesTotal} | ${b.bodyBytesTotal} | ${fmtRatio(b.bodyBytesTotal, guest.bodyBytes)} | ${a.codeBytesTotal} | ${b.codeBytesTotal} | ${b.staticApiOpsTotal} | ${b.apiCalls} | ${b.foldedConstants} | ${b.simplifiedIdentities} | ${b.eliminatedDrops} | ${b.eliminatedCopies} |`,
  );

  const interpMs = measureSystemMs("interpreter", false, c.wasm, c.fn, c.args, TIME_WARMUP, TIME_ITERS);
  const rawMs = measureSystemMs("jit", false, c.wasm, c.fn, c.args, TIME_WARMUP, TIME_ITERS);
  const rpnMs = measureSystemMs("jit", true, c.wasm, c.fn, c.args, TIME_WARMUP, TIME_ITERS);
  const nativeMs = measureNativeWasmMs(c.wasm, c.fn, c.args, rawExpected, TIME_WARMUP, TIME_ITERS, NATIVE_SCALE);
  const speedup = rpnMs > 0 ? `${(interpMs / rpnMs).toFixed(2)}x` : "-";
  const rpnVsNative = nativeMs > 0 ? `${(rpnMs / nativeMs).toFixed(1)}x` : "-";
  timingRows.push(
    `| ${c.name} | ${fmtMs(interpMs)} | ${fmtMs(rawMs)} | ${fmtMs(rpnMs)} | ${fmtMs(nativeMs)} | ${speedup} | ${rpnVsNative} |`,
  );
}

console.log("");
console.log(`### 2. Uninstrumented Wall Time (ms per ${TIME_ITERS} runs, plain mode)`);
console.log("| case | interp_ms | raw_ms | rpn_ms | native_ms | interp/rpn | rpn/native |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const row of timingRows) console.log(row);
