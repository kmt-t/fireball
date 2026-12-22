/**
 * Deterministic wasm32 JIT quality benchmark (runs with real default
 * FB_CONF_INTERPRETER_YIELD_THRESHOLD = 64 via cooperative yield/resume).
 *
 * Separates portable JIT trace-body metrics (`*_static`, `*_dynamic`, `*_body_b`,
 * `api_ops`, `api_calls`) from wasm32 module wrapper bytes (`*_mod_b`).
 */
import assert from "node:assert/strict";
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

console.log("| case | result | raw_static | rpn_static | raw_dynamic | rpn_dynamic | raw_body_b | rpn_body_b | raw_mod_b | rpn_mod_b | api_ops | api_calls | folded | id | drop | copy |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const c of cases) {
  const interp = createSystem({ mode: "interpreter" });
  const raw = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: false });
  const rpn = createSystem({ mode: "jit", config: { jitHotThreshold: 2 }, measureInstructions: true, optimizeRpn: true });

  assert.ok(interp.vsoc.load(c.wasm).ok);
  assert.ok(raw.vsoc.load(c.wasm).ok);
  assert.ok(rpn.vsoc.load(c.wasm).ok);

  const expected = runToCompletion(interp, c.fn, c.args);
  assert.deepEqual(runToCompletion(raw, c.fn, c.args), expected);
  assert.deepEqual(runToCompletion(rpn, c.fn, c.args), expected);

  const val = expected.kind === "returned" ? String(expected.values[0]) : expected.kind;
  const a = raw.jit!.stats;
  const b = rpn.jit!.stats;
  console.log(
    `| ${c.name} | ${val} | ${a.staticInstructionsTotal} | ${b.staticInstructionsTotal} | ${a.dynamicInstructionsTotal} | ${b.dynamicInstructionsTotal} | ${a.bodyBytesTotal} | ${b.bodyBytesTotal} | ${a.codeBytesTotal} | ${b.codeBytesTotal} | ${b.staticApiOpsTotal} | ${b.apiCalls} | ${b.foldedConstants} | ${b.simplifiedIdentities} | ${b.eliminatedDrops} | ${b.eliminatedCopies} |`,
  );
}
