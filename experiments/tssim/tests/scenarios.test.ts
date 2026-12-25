import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { OP, VALTYPE_F32, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { formatRspPacket } from "../src/tier3_plugins/debugger.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("Scenario: WASI Preview 1 fd_write, clock_time_get, random_get, and proc_exit", () => {
  const sys = createSystem({ mode: "interpreter" });
  const msgBytes = [...new TextEncoder().encode("Hi Fireball\n")];
  // Data layout: 0..11 message, 16=ptr(0), 20=len(12), 24=nwritten, 32=time_u64, 48=rand[8]
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [] },
      { params: [], results: [] },
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_write", kind: "func", typeIndex: 0 },
      { module: "wasi_snapshot_preview1", name: "clock_time_get", kind: "func", typeIndex: 1 },
      { module: "wasi_snapshot_preview1", name: "random_get", kind: "func", typeIndex: 2 },
      { module: "wasi_snapshot_preview1", name: "proc_exit", kind: "func", typeIndex: 3 },
    ],
    memory: { initialPages: 1 },
    data: [
      { offset: 0, bytes: msgBytes },
      { offset: 16, bytes: [0, 0, 0, 0, msgBytes.length, 0, 0, 0] },
    ],
    functions: [
      {
        typeIndex: 4,
        locals: [],
        exportName: "_start",
        body: new CodeBuilder()
          .i32Const(1)
          .i32Const(16)
          .i32Const(1)
          .i32Const(24)
          .call(0) // fd_write
          .op(OP.DROP)
          .i32Const(1)
          .i64Const(0n)
          .i32Const(32)
          .call(1) // clock_time_get
          .op(OP.DROP)
          .i32Const(48)
          .i32Const(8)
          .call(2) // random_get
          .op(OP.DROP)
          .i32Const(0)
          .call(3) // proc_exit(0)
          .bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(mod).ok);
  assert.deepEqual(sys.vsoc.callExport("_start"), { kind: "exit", code: 0 });
  assert.equal(sys.hal.getStdoutText(), "Hi Fireball\n");
  const nwritten = sys.vsoc.currentMemory!.loadU32(24, undefined);
  assert.deepEqual(nwritten, { ok: true, value: msgBytes.length });
  const now = sys.vsoc.currentMemory!.loadU64(32, undefined);
  assert.ok(now.ok && now.value > 0n);
});

test("Scenario: Debugger RSP enforces {DebuggerInterpreterComposition}/{RSPChecksumVerify}/{RspFragmentAssembly} via injected stream sink", () => {
  const sys = createSystem({ mode: "debug" });
  // {DebuggerInterpreterComposition}: debug composition statically excludes JIT plugin
  assert.equal(sys.jit, null);
  assert.ok(sys.debugger !== null && sys.debuggerStream !== null);

  const mod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "add_one",
        body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes,
      },
    ],
  });
  assert.ok(sys.vsoc.load(mod).ok);
  assert.equal(sys.vsoc.prepareExport("add_one", [41]), null);

  const dbg = sys.debugger!;
  const stream = sys.debuggerStream!;

  // {RSPChecksumVerify}: bad checksum returns '-' (NAK) and does not execute
  stream.pushInput("$?#00");
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), "-");
  stream.clearOutput();

  // {RspFragmentAssembly}: fragmented frame assembly across multiple recv chunks
  const query = formatRspPacket("qSupported");
  stream.pushInput(query.slice(0, 4));
  assert.equal(dbg.poll(), false);
  stream.pushInput(query.slice(4));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("PacketSize=256")}`);
  stream.clearOutput();

  // 20 virtual registers: fp (reg 2) rejects non-zero writes
  stream.pushInput(formatRspPacket("P2=01000000"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("E01")}`);
  stream.clearOutput();

  // Memory write + readback
  stream.pushInput(formatRspPacket("M0,2:abcd"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("OK")}`);
  stream.clearOutput();
  stream.pushInput(formatRspPacket("m0,2"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("abcd")}`);
  stream.clearOutput();

  // Breakpoint at entry PC, continue, step, inspect local0 (reg 4 = 41 = 0x29)
  const entryPc = sys.vsoc.currentExecContext!.ip;
  stream.pushInput(formatRspPacket(`Z0,${entryPc.toString(16)},1`));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("OK")}`);
  stream.clearOutput();

  stream.pushInput(formatRspPacket("p4"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("29000000")}`);
  stream.clearOutput();

  stream.pushInput(formatRspPacket("s"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("T05thread:01;")}`);
  stream.clearOutput();

  stream.pushInput(formatRspPacket("c"));
  assert.equal(dbg.poll(), true);
  assert.equal(stream.getOutput(), `+${formatRspPacket("W00")}`);
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [42] });
});

test("WASI clock output uses the guest task identity for SHM", () => {
  const sys = createSystem();
  const base = 0xe0000000;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I32], results: [VALTYPE_I32] }, { params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "clock_time_get", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 1, locals: [], exportName: "clock",
      body: new CodeBuilder().i32Const(0).i64Const(0n).i32Const(base | 0).call(0).bytes }],
  });
  for (const caller of [undefined, 1, 2]) {
    assert.ok(sys.vsoc.load(wasm, caller).ok);
    const data = new Uint8Array(8);
    sys.vsoc.currentMemory!.mapShared(base, 1, data, () => 2);
    assert.deepEqual(sys.vsoc.callExport("clock"), { kind: "returned", values: [caller === 2 ? 0 : 21] });
    assert.equal(data.some((v) => v !== 0), caller === 2);
  }
});

test("Host f64 results survive guest calls and direct re-export", () => {
  const sys = createSystem();
  // (import "m" "f" (func (result f64))) (export "f" (func 0)) (func (export "g") (result f64) call 0)
  const wasm = Buffer.from("0061736d010000000105016000017c020701016d016600000302010007090201660000016700010a0601040010000b", "hex");
  sys.hostCalls.register("m", "f", () => ({ kind: "ok", value: 1.5 }));
  assert.ok(sys.vsoc.load(wasm).ok);
  for (const name of ["g", "f"]) {
    assert.deepEqual(sys.vsoc.callExport(name), { kind: "returned", values: [1.5] });
    assert.equal(sys.vsoc.executionState, "stopped");
  }
});

test("RSP steps within expressions, preserves raw register words and continues over yields", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_F32, VALTYPE_I64, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder()
      .localGet(2).i32Const(2).op(OP.I32_MUL).localSet(2)
      .loop().localGet(2).i32Const(1).op(OP.I32_SUB).localTee(2).brIf(0).end()
      .localGet(0).op(OP.I32_REINTERPRET_F32).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("run", [1.5, 0x123456789abcdef0n, 100]), null);
  const ctx = sys.vsoc.currentExecContext!;
  const stream = sys.debuggerStream!;
  const send = (packet: string): string => {
    stream.clearOutput();
    stream.pushInput(formatRspPacket(packet));
    assert.ok(sys.debugger!.poll());
    const out = stream.getOutput();
    const data = out.slice(2, -3);
    assert.equal(out, `+${formatRspPacket(data)}`);
    return data;
  };
  const start = ctx.ip;
  assert.equal(send("p4"), "0000c03f");
  assert.equal(send("P4=0000c03f"), "OK");
  assert.equal(send("G" + send("g")), "OK");
  assert.equal(ctx.readLocalValue(1), 0x123456789abcdef0n);
  assert.equal(send("s"), "T05thread:01;");
  assert.equal(ctx.ip, start + 2);
  assert.ok(sys.debugger!.addBreakpoint(start + 4));
  assert.equal(send("c"), "T05thread:01;");
  assert.equal(ctx.ip, start + 4);
  assert.equal(send("c"), "W00");
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0x3fc00000] });
});
