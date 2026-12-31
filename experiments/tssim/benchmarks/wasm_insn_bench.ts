/**
 * Deterministic comparative benchmark aligned with Fireball's real architecture:
 *   1. Tier 2 Interpreter (plain, enableRpn: false)
 *   2. Tier 2 Interpreter + RPN Annotation Pool ({RPN_ExpressionEvaluation}, enableRpn: true)
 *   3. Tier 3 Stencil JIT (pure stencil compiler, measureInstructions: true/false)
 *   4. WAMR classic interpreter compiled to wasm32 (benchmarks/wamr_wasm/build/wamr_classic.wasm)
 *   5. WAMR fast interpreter compiled to wasm32 (benchmarks/wamr_wasm/build/wamr_fast.wasm)
 *
 * Build WAMR wasm32 comparators first:
 *   bash benchmarks/wamr_wasm/build.sh
 *
 * Run AOT-compiled with Bun:
 *   bun build --compile benchmarks/wasm_insn_bench.ts --outfile /tmp/wasm_insn_bench
 *   FIREBALL_CONFIG="$PWD/config/default.json" /tmp/wasm_insn_bench
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { createSystem } from "../src/composition/create_system.ts";
import type { ExecOutcome } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_F32, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

interface BenchCase {
  readonly name: string;
  readonly wasm: Uint8Array;
  readonly fn: string;
  readonly args: readonly number[];
}

function runToCompletion(sys: ReturnType<typeof createSystem>, fn: string, args: readonly number[]): ExecOutcome {
  let out = sys.vsoc.callExport(fn, [...args]);
  assert.ok(out.kind !== "busy", "Previous invocation did not finish");
  while (out.kind === "yield") out = sys.vsoc.resume();
  return out;
}

function countInterpreterDispatches(wasm: Uint8Array, fn: string, args: readonly number[], enableRpn: boolean): {
  readonly dispatches: number;
  readonly rpnExprs: number;
  readonly annBytes: number;
  readonly bodyBytes: number;
} {
  const sys = createSystem({ mode: "interpreter", enableRpn });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const rpnExprs = loaded.value.functions.reduce((acc, f) => acc + f.rpnStats.exprCount, 0);
  const annBytes = loaded.value.functions.reduce((acc, f) => acc + f.annotationPool.byteLength, 0);
  const bodyBytes = loaded.value.functions.reduce((acc, f) => acc + (f.endPc - f.startPc), 0);
  let rpnDispatches = 0;
  if (enableRpn) {
    sys.vsoc.interpreterInstance.rpnHooks = {
      onDispatch: () => { rpnDispatches += 1; },
    };
  }
  const prep = sys.vsoc.prepareExport(fn, [...args]);
  assert.equal(prep, null);
  let plainSteps = 0;
  while (true) {
    plainSteps += 1;
    const step = sys.vsoc.stepInstruction();
    if (step !== null) {
      if (step.kind === "yield") continue;
      assert.equal(step.kind, "returned");
      break;
    }
  }
  sys.destroy();
  return { dispatches: plainSteps + rpnDispatches, rpnExprs, annBytes, bodyBytes };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >>> 1]!;
}

function measureMedianMs(
  fnRun: () => ExecOutcome,
  expected: ExecOutcome,
  warmup: number,
  iters: number,
  rounds: number,
): number {
  for (let i = 0; i < warmup; i += 1) {
    const actual = fnRun();
    if (i === 0) assert.deepEqual(actual, expected);
  }
  const samples: number[] = [];
  for (let r = 0; r < rounds; r += 1) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i += 1) fnRun();
    samples.push(performance.now() - t0);
  }
  return median(samples);
}

interface WamrExports {
  readonly memory: WebAssembly.Memory;
  readonly wamr_get_wasm_buf: () => number;
  readonly wamr_get_name_buf: () => number;
  readonly wamr_get_args_buf: () => number;
  readonly wamr_get_error_buf: () => number;
  readonly wamr_has_error: () => number;
  readonly wamr_load: (wasmLen: number, nameLen: number) => number;
  readonly wamr_call_i32: (argc: number) => number;
  readonly wamr_call_i64: (argc: number) => bigint;
  readonly wamr_unload: () => void;
}

interface WamrRunner {
  readonly sizeBytes: number;
  readonly measureMs: (
    wasm: Uint8Array,
    fn: string,
    args: readonly number[],
    expectedVal: number | bigint,
    warmup: number,
    iters: number,
    rounds: number,
  ) => number;
}

function resolveWamrBuildDir(): string {
  const envDir = process.env.WAMR_WASM_DIR;
  if (envDir) return envDir;
  const candidates = [
    path.resolve(process.cwd(), "experiments/tssim/benchmarks/wamr_wasm/build"),
    path.resolve(process.cwd(), "benchmarks/wamr_wasm/build"),
  ];
  try {
    candidates.unshift(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "wamr_wasm/build"));
  } catch {
    // Bun AOT embedded virtual path may not exist on disk.
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "wamr_classic.wasm")) && fs.existsSync(path.join(dir, "wamr_fast.wasm"))) {
      return dir;
    }
  }
  throw new Error(
    `WAMR wasm32 binaries not found. Run: bash experiments/tssim/benchmarks/wamr_wasm/build.sh (searched: ${candidates.join(", ")})`,
  );
}

function readCString(mem: Uint8Array, ptr: number): string {
  let end = ptr;
  while (end < mem.length && mem[end] !== 0) end += 1;
  return new TextDecoder().decode(mem.subarray(ptr, end));
}

function createWamrRunner(wasmPath: string, label: string): WamrRunner {
  const bytes = fs.readFileSync(wasmPath);
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const mod = new WebAssembly.Module(owned);
  const inst = new WebAssembly.Instance(mod, {});
  const exp = inst.exports as unknown as WamrExports;
  const wasmPtr = exp.wamr_get_wasm_buf();
  const namePtr = exp.wamr_get_name_buf();
  const argsPtr = exp.wamr_get_args_buf();
  const errPtr = exp.wamr_get_error_buf();
  const encoder = new TextEncoder();

  const measureMs = (
    wasm: Uint8Array,
    fn: string,
    args: readonly number[],
    expectedVal: number | bigint,
    warmup: number,
    iters: number,
    rounds: number,
  ): number => {
    const nameBytes = encoder.encode(fn);
    const memU8 = new Uint8Array(exp.memory.buffer);
    memU8.set(wasm, wasmPtr);
    memU8.set(nameBytes, namePtr);
    const rc = exp.wamr_load(wasm.byteLength, nameBytes.byteLength);
    if (rc !== 0) {
      throw new Error(`${label} wamr_load(${fn}) failed (rc=${rc}): ${readCString(new Uint8Array(exp.memory.buffer), errPtr)}`);
    }

    const argsView = new Uint32Array(exp.memory.buffer);
    const argsWord = argsPtr >>> 2;
    const argc = args.length;
    const isI64 = typeof expectedVal === "bigint";
    const callOnce = (): number | bigint => {
      for (let k = 0; k < argc; k += 1) argsView[argsWord + k] = args[k]!;
      return isI64 ? exp.wamr_call_i64(argc) : exp.wamr_call_i32(argc);
    };

    for (let i = 0; i < warmup; i += 1) {
      const out = callOnce();
      if (i === 0) {
        if (exp.wamr_has_error() !== 0) {
          throw new Error(`${label} runtime error (${fn}): ${readCString(new Uint8Array(exp.memory.buffer), errPtr)}`);
        }
        assert.equal(out, expectedVal, `${label} result mismatch on ${fn}`);
      }
    }

    const samples: number[] = [];
    for (let r = 0; r < rounds; r += 1) {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) callOnce();
      samples.push(performance.now() - t0);
      if (exp.wamr_has_error() !== 0) {
        throw new Error(`${label} runtime error (${fn}): ${readCString(new Uint8Array(exp.memory.buffer), errPtr)}`);
      }
    }
    exp.wamr_unload();
    return median(samples);
  };

  return { sizeBytes: bytes.byteLength, measureMs };
}

function fmtPct(num: number | bigint, den: number | bigint): string {
  const d = Number(den);
  return d === 0 ? "-" : `${((Number(num) / d) * 100).toFixed(1)}%`;
}

function fmtMs(ms: number): string {
  return ms >= 1 ? ms.toFixed(2) : ms.toFixed(4);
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
    name: "rpn_expr_loop_500",
    fn: "expr_loop",
    args: [500, 3, 7],
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32, VALTYPE_I32],
          exportName: "expr_loop",
          body: new CodeBuilder()
            .loop()
            // Specialized RPN expressions: mul(L,L)->T + add(T,L)->L, add(L,L)->T + sub(T,L)->L, add(L,I)->L
            .localGet(1).localGet(2).op(OP.I32_MUL).localGet(3).op(OP.I32_ADD).localSet(3)
            .localGet(3).localGet(0).op(OP.I32_ADD).localGet(1).op(OP.I32_SUB).localSet(3)
            .localGet(4).i32Const(1).op(OP.I32_ADD).localSet(4)
            .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0)
            .brIf(0)
            .end()
            .localGet(3).localGet(4).op(OP.I32_ADD)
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
const TIME_ITERS = 150;
const TIME_ROUNDS = 5;

const wamrBuildDir = resolveWamrBuildDir();
const wamrClassic = createWamrRunner(path.join(wamrBuildDir, "wamr_classic.wasm"), "wamr_classic");
const wamrFast = createWamrRunner(path.join(wamrBuildDir, "wamr_fast.wasm"), "wamr_fast");

console.log(`=== Fireball tssim vs WAMR(wasm32) Benchmark (median of ${TIME_ROUNDS} x ${TIME_ITERS} runs, profile=${DEFAULT_SYSTEM_CONFIG.profileName}, yield_threshold=${DEFAULT_SYSTEM_CONFIG.loopBackedgeYieldThreshold}) ===`);
console.log(`WAMR binaries: wamr_classic.wasm=${(wamrClassic.sizeBytes / 1024).toFixed(1)} KiB, wamr_fast.wasm=${(wamrFast.sizeBytes / 1024).toFixed(1)} KiB (switch dispatch, no libc/WASI)`);
console.log("");
console.log("### 1. Tier 2 Flat Annotation Pool (Plan B Headerless RPN) & Tier 3 JIT Metrics");
console.log("N/A = incomplete instrumentation. Static metrics, API calls and wall times remain available.");
console.log("| case | result | interp_disp | rpn_disp | rpn/interp_d | rpn_exprs | ann_b | ann/body | jit_rpn_exprs | jit_skip_b | jit_static | jit_dyn | jit_body_b | jit_mod_b | api_ops | api_calls | compiled | failed | rotations | handler_entries | trace_hits | chain_hits |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
const timingRows: string[] = [];

for (const c of cases) {
  const plainDisp = countInterpreterDispatches(c.wasm, c.fn, c.args, false);
  const rpnDisp = countInterpreterDispatches(c.wasm, c.fn, c.args, true);

  const interp = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpn = createSystem({ mode: "interpreter", enableRpn: true });
  const jit = createSystem({ mode: "jit", measureInstructions: true, enableRpn: true });
  assert.ok(interp.vsoc.load(c.wasm).ok);
  assert.ok(interpRpn.vsoc.load(c.wasm).ok);
  assert.ok(jit.vsoc.load(c.wasm).ok);
  const expected = runToCompletion(interp, c.fn, c.args);
  assert.deepEqual(runToCompletion(interpRpn, c.fn, c.args), expected);
  assert.deepEqual(runToCompletion(jit, c.fn, c.args), expected);
  assert.equal(expected.kind, "returned");

  const expectedVal = expected.values[0]!;
  const j = jit.jit!.stats;
  const counts = j.measurement;
  console.log(
    `| ${c.name} | ${expectedVal} | ${plainDisp.dispatches} | ${rpnDisp.dispatches} | ${fmtPct(rpnDisp.dispatches, plainDisp.dispatches)} | ${rpnDisp.rpnExprs} | ${rpnDisp.annBytes} | ${(rpnDisp.annBytes / Math.max(1, rpnDisp.bodyBytes)).toFixed(2)}x | ${j.rpnExprsCompiled} | ${j.rpnSkippedBytes} | ${j.staticInstructionsTotal} | ${counts?.dynamicInstructionsTotal ?? "N/A"} | ${j.bodyBytesTotal} | ${j.codeBytesTotal} | ${j.staticApiOpsTotal} | ${j.apiCalls} | ${j.compilations} | ${j.compileFailures} | ${jit.jit!.codeCache!.stats.rotations} | ${j.handlerEntries} | ${counts?.traceHits ?? "N/A"} | ${counts?.chainHits ?? "N/A"} |`,
  );

  interp.destroy();
  interpRpn.destroy();
  jit.destroy();

  const interpPlainSys = createSystem({ mode: "interpreter", enableRpn: false });
  const interpRpnSys = createSystem({ mode: "interpreter", enableRpn: true });
  const jitPlainSys = createSystem({ mode: "jit", measureInstructions: false });
  assert.ok(interpPlainSys.vsoc.load(c.wasm).ok);
  assert.ok(interpRpnSys.vsoc.load(c.wasm).ok);
  assert.ok(jitPlainSys.vsoc.load(c.wasm).ok);

  const interpMs = measureMedianMs(() => runToCompletion(interpPlainSys, c.fn, c.args), expected, TIME_WARMUP, TIME_ITERS, TIME_ROUNDS);
  const interpRpnMs = measureMedianMs(() => runToCompletion(interpRpnSys, c.fn, c.args), expected, TIME_WARMUP, TIME_ITERS, TIME_ROUNDS);
  const jitMs = measureMedianMs(() => runToCompletion(jitPlainSys, c.fn, c.args), expected, TIME_WARMUP, TIME_ITERS, TIME_ROUNDS);
  const wamrClassicMs = wamrClassic.measureMs(c.wasm, c.fn, c.args, expectedVal, TIME_WARMUP, TIME_ITERS, TIME_ROUNDS);
  const wamrFastMs = wamrFast.measureMs(c.wasm, c.fn, c.args, expectedVal, TIME_WARMUP, TIME_ITERS, TIME_ROUNDS);
  interpPlainSys.destroy();
  interpRpnSys.destroy();
  jitPlainSys.destroy();
  timingRows.push(
    `| ${c.name} | ${fmtMs(interpMs)} | ${fmtMs(interpRpnMs)} | ${fmtMs(jitMs)} | ${fmtMs(wamrClassicMs)} | ${fmtMs(wamrFastMs)} | ${(interpMs / interpRpnMs).toFixed(2)}x | ${(interpMs / jitMs).toFixed(2)}x | ${(interpMs / wamrClassicMs).toFixed(2)}x | ${(interpRpnMs / wamrClassicMs).toFixed(2)}x | ${(jitMs / wamrClassicMs).toFixed(2)}x | ${(jitMs / wamrFastMs).toFixed(2)}x |`,
  );
}

console.log("");
console.log(`### 2. Uninstrumented Median Wall Time (ms per ${TIME_ITERS} runs; ratio < 1.0x means numerator is faster)`);
console.log("| case | interp_ms | interp_rpn_ms | jit_ms | wamr_c_ms | wamr_f_ms | interp/rpn | interp/jit | interp/wamr_c | rpn/wamr_c | jit/wamr_c | jit/wamr_f |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const row of timingRows) console.log(row);
