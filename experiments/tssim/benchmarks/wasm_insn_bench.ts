/**
 * Deterministic wasm32 JIT A/B benchmark: compares raw passthrough vs 1-pass RPN
 * optimized JIT traces on static/dynamic wasm32 instruction counts and code bytes
 * (NOT host machine instructions or MCU Flash/RAM).
 */
import assert from "node:assert/strict";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

interface BenchCase {
  readonly name: string;
  readonly wasm: Uint8Array;
  readonly fn: string;
  readonly arg: number;
}

const cases: BenchCase[] = [
  {
    name: "scalar_sum_1000",
    fn: "sum",
    arg: 1000,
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
    arg: 256,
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
    arg: 1000,
    wasm: emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [
        {
          typeIndex: 0,
          locals: [VALTYPE_I32], // 1 = acc
          exportName: "fold_loop",
          body: new CodeBuilder()
            .loop()
            // dead const+drop, self-copy, constant fold (2+3)*1+0, identity (+0, *1)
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
];

console.log("| case | result | raw_static | rpn_static | raw_dynamic | rpn_dynamic | raw_bytes | rpn_bytes | folded | id | drop | copy |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const c of cases) {
  const interp = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 100_000 } });
  const raw = createSystem({ mode: "jit", config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 100_000 }, measureInstructions: true, optimizeRpn: false });
  const rpn = createSystem({ mode: "jit", config: { jitHotThreshold: 2, loopBackedgeYieldThreshold: 100_000 }, measureInstructions: true, optimizeRpn: true });

  assert.ok(interp.vsoc.load(c.wasm).ok);
  assert.ok(raw.vsoc.load(c.wasm).ok);
  assert.ok(rpn.vsoc.load(c.wasm).ok);

  const expected = interp.vsoc.callExport(c.fn, [c.arg]);
  assert.deepEqual(raw.vsoc.callExport(c.fn, [c.arg]), expected);
  assert.deepEqual(rpn.vsoc.callExport(c.fn, [c.arg]), expected);

  const val = expected.kind === "returned" ? String(expected.values[0]) : expected.kind;
  const a = raw.jit!.stats;
  const b = rpn.jit!.stats;
  console.log(
    `| ${c.name} | ${val} | ${a.staticInstructionsTotal} | ${b.staticInstructionsTotal} | ${a.dynamicInstructionsTotal} | ${b.dynamicInstructionsTotal} | ${a.codeBytesTotal} | ${b.codeBytesTotal} | ${b.foldedConstants} | ${b.simplifiedIdentities} | ${b.eliminatedDrops} | ${b.eliminatedCopies} |`,
  );
}
