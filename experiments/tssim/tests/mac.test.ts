import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { loadSystemConfig, parseSystemConfig } from "../src/tier1_core/config.ts";
import { fusedMac, isMac } from "../src/tier2_runtime/wasm/mac.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function moduleFor(t: ValType, first = false, loop = false, target = 2, alias = false) {
  const params: ValType[] = [t, t, t];
  const code = new CodeBuilder();
  if (loop) {
    params.push(VALTYPE_I32, t);
    code.loop().localGet(4).localSet(2);
  }
  if (first) code.localGet(2);
  code.localGet(alias ? 2 : 0).localGet(alias ? 2 : 1)
    .op(t === VALTYPE_I32 ? OP.I32_MUL : t === VALTYPE_F32 ? OP.F32_MUL : OP.F64_MUL);
  if (!first) code.localGet(2);
  code.op(t === VALTYPE_I32 ? OP.I32_ADD : t === VALTYPE_F32 ? OP.F32_ADD : OP.F64_ADD).localSet(target);
  if (loop) code.localGet(3).i32Const(1).op(OP.I32_SUB).localTee(3).brIf(0).end();
  return emitWasmModule({ types: [{ params, results: [t] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "mac", body: code.localGet(target).bytes }] });
}

test("TEST-CFG-19: explicit float modes, strict by default", () => {
  const cfg = loadSystemConfig();
  assert.equal(cfg.floatMode, "strict");
  assert.equal(parseSystemConfig({ ...cfg, floatMode: undefined }).floatMode, "strict");
  assert.throws(() => parseSystemConfig({ ...cfg, floatMode: "unsafe" }), /floatMode/);
});

test("TEST-RPN-12: both operand orders, chained MACs and hot JIT loops", () => {
  for (const t of [VALTYPE_F32, VALTYPE_F64, VALTYPE_I32] as const) {
    const d = 2 ** (t === VALTYPE_F32 ? -13 : -27);
    const args = t === VALTYPE_I32 ? [0x7fffffff, 0x7fffffff, 3] : [1 + d, 1 - d, -1];
    for (const floatMode of ["strict", "fast", "disabled"] as const) {
      if (floatMode === "disabled" && t !== VALTYPE_I32) continue;
      for (const enableRpn of [true, false]) for (const first of [true, false]) {
        for (const mode of ["interpreter", "jit"] as const) {
          const sys = createSystem({ mode, enableRpn, config: { floatMode, jitHotThreshold: 2 } });
          const loop = mode === "jit";
          const wasm = moduleFor(t, first, loop);
          const inputs = loop ? [...args, 10, args[2]!] : args;
          const native = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.mac;
          assert.ok(typeof native === "function");
          const expected = floatMode === "fast" && t !== VALTYPE_I32 ? -d * d : native(...inputs);
          const loaded = sys.vsoc.load(wasm);
          assert.ok(loaded.ok);
          if (!loop) {
            const pool = loaded.value.functions[0]!.annotationPool;
            assert.equal(isMac(pool[0]!), enableRpn || (floatMode === "fast" && t !== VALTYPE_I32));
            if (isMac(pool[0]!)) {
              assert.equal(pool[0]! & 1, Number(enableRpn));
              assert.equal(pool[7], 10);
            }
          }
          assert.deepEqual(sys.vsoc.callExport("mac", inputs), { kind: "returned", values: [expected] },
            JSON.stringify({ t, mode, first, enableRpn, floatMode }));
          if (loop) assert.ok(sys.jit!.stats.handlerEntries > 0);
          sys.destroy();
        }
      }
    }
  }
});

test("TEST-RPN-12: aliased reads precede write, different destinations stay separate", () => {
  const sys = createSystem({ config: { floatMode: "fast" } });
  for (const target of [2, 1]) {
    const loaded = sys.vsoc.load(moduleFor(VALTYPE_F64, false, false, target, target === 2));
    assert.ok(loaded.ok);
    assert.equal(isMac(loaded.value.functions[0]!.annotationPool[0]!), target === 2);
    assert.deepEqual(sys.vsoc.callExport("mac", [2, 3, 4]), { kind: "returned", values: [target === 2 ? 20 : 10] });
  }
  sys.destroy();
});

test("TEST-RPN-12: fused rounding, cancellation, signed zero and special values", () => {
  assert.equal(fusedMac(Number.MAX_VALUE, 2, -Number.MAX_VALUE, true), Number.MAX_VALUE);
  assert.equal(fusedMac(Number.MIN_VALUE, 0.5, Number.MIN_VALUE, true), 2 * Number.MIN_VALUE);
  assert.equal(fusedMac(-(2 ** -149), 0.5, 0, false), -0);
  assert.equal(fusedMac(-0, 1, -0, true), -0);
  assert.ok(Number.isNaN(fusedMac(Infinity, 0, 1, true)));
  assert.equal(fusedMac(Number.MAX_VALUE, 2, -Infinity, true), -Infinity);
});

test("TEST-DBG-37: one FAST step covers exactly the contracted operations", () => {
  for (const floatMode of ["strict", "fast"] as const) {
    const sys = createSystem({ mode: "debug", config: { floatMode } });
    assert.ok(sys.vsoc.load(moduleFor(VALTYPE_F32)).ok);
    assert.equal(sys.vsoc.prepareExport("mac", [1, 2, 3]), null);
    const ctx = sys.vsoc.currentExecContext!;
    const start = ctx.ip;
    assert.equal(sys.vsoc.stepInstruction(), null);
    assert.equal(ctx.ip - start, floatMode === "fast" ? 10 : 2);
    if (floatMode === "fast") assert.equal(ctx.rel, 8);
    sys.destroy();
  }
});

test("TEST-LOAD-68: disabled rejects float types and dead float operations at load", () => {
  const sys = createSystem({ config: { floatMode: "disabled" } });
  const dead = (ops: number[]) => emitWasmModule({ types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], body: [OP.UNREACHABLE, ...ops, OP.DROP] }] });
  for (const wasm of [moduleFor(VALTYPE_F64), dead([OP.F32_ADD]), dead([OP.I32_REINTERPRET_F32]),
    dead([OP.PREFIX_FC, 7]), dead([OP.F64_CONST, 0,0,0,0,0,0,0,0])]) {
    const result = sys.vsoc.load(wasm);
    assert.ok(!result.ok && result.error.code === "unsupported_feature");
  }
  assert.ok(sys.vsoc.load(moduleFor(VALTYPE_I32)).ok);
  sys.destroy();
});

test("TEST-RPN-12: exact 26-byte source span and a live stack prefix", () => {
  const get = (i: number) => [OP.LOCAL_GET, i | 128, 128, 128, 128, 0];
  const body = [OP.I32_CONST, 7, ...get(0), ...get(1), OP.I32_MUL, ...get(2), OP.I32_ADD,
    OP.LOCAL_SET, 130, 128, 128, 128, 0, OP.NOP, OP.LOCAL_GET, 2, OP.I32_ADD];
  const wasm = emitWasmModule({ types: [{ params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "mac", body }] });
  const sys = createSystem({ enableRpn: true });
  const loaded = sys.vsoc.load(wasm);
  assert.ok(loaded.ok);
  const pool = loaded.value.functions[0]!.annotationPool;
  assert.deepEqual([...pool.slice(4, 12)], [0x46, 0, 0, 1, 0, 2, 0, 26]);
  assert.deepEqual(sys.vsoc.callExport("mac", [2, 3, 4]), { kind: "returned", values: [17] });
  sys.destroy();
});

test("TEST-RPN-12: arithmetic NaN bits agree after a hot loop", () => {
  for (const t of [VALTYPE_F32, VALTYPE_F64] as const) {
    const wide = t === VALTYPE_F64;
    const code = new CodeBuilder().loop();
    if (wide) code.f64Const(1);
    else code.f32Const(1);
    code.localSet(2).localGet(0).localGet(1).op(wide ? OP.F64_MUL : OP.F32_MUL)
      .localGet(2).op(wide ? OP.F64_ADD : OP.F32_ADD).localSet(2)
      .localGet(3).i32Const(1).op(OP.I32_SUB).localTee(3).brIf(0).end()
      .localGet(2).op(wide ? OP.I64_REINTERPRET_F64 : OP.I32_REINTERPRET_F32);
    const wasm = emitWasmModule({ types: [{ params: [t, t, t, VALTYPE_I32], results: [wide ? VALTYPE_I64 : VALTYPE_I32] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "mac", body: code.bytes }] });
    const expected = wide ? 0x7ff8000000000000n : 0x7fc00000;
    for (const mode of ["interpreter", "jit"] as const) for (const floatMode of ["strict", "fast"] as const) {
      for (const enableRpn of [true, false]) {
        const sys = createSystem({ mode, enableRpn, config: { floatMode, jitHotThreshold: 2 } });
        assert.ok(sys.vsoc.load(wasm).ok);
        assert.deepEqual(sys.vsoc.callExport("mac", [Infinity, 0, 0, 10]), { kind: "returned", values: [expected] });
        if (mode === "jit") assert.ok(sys.jit!.stats.handlerEntries > 0);
        sys.destroy();
      }
    }
  }
});
