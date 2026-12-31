import { registerShmTasks } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { createSystem } from "../src/composition/create_system.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { EVENT_KIND_DEBUG_STOP } from "../src/tier2_runtime/observability.ts";
import { ERRNO_BADF, ERRNO_FAULT, ERRNO_INVAL } from "../src/tier2_runtime/syscall.ts";
import { OP, VALTYPE_F32, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { createDebuggerTransportStub, TcpDebuggerStream } from "../src/tier3_platform/debugger_stream.ts";
import { HAL_CMD_CLOCK_NOW, HAL_CMD_CLOCK_RES, HAL_CMD_CLOCK_SUBSCRIBE, HAL_CMD_POLL_WAIT, HAL_CMD_QUERY_CAPS, HAL_CMD_WRITE, HAL_KV_ARG0, HAL_KV_ARG1, HAL_KV_ARG2, HAL_KV_CMD, HAL_KV_RESULT_HI, HAL_KV_RESULT_LO, timerDeltaU32 } from "../src/tier3_platform/hal_stdio.ts";
import { Debugger, formatRspPacket } from "../src/tier3_plugins/debugger.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function mustOk<T, E>(res: Result<T, E>): T {
  assert.ok(res.ok);
  return res.value;
}

test("TEST-INT-11: WASI Preview 1 fd_write, clock_time_get, random_get, and proc_exit", () => {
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
          .i32Const(42)
          .call(3) // proc_exit(42)
          .bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(mod).ok);
  const memory = sys.vsoc.currentMemory!;
  assert.ok(sys.runGuest("wasi", "_start").ok);
  sys.coos.runUntilIdle(10);
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "exit", code: 42 });
  assert.equal(sys.coos.state, "operational");
  assert.equal(sys.vsoc.destroyed, true);
  assert.equal(sys.hal.getStdoutText(), "Hi Fireball\n");
  const nwritten = memory.loadU32(24, undefined);
  assert.deepEqual(nwritten, { ok: true, value: msgBytes.length });
  const now = memory.loadU64(32, undefined);
  assert.ok(now.ok && now.value > 0n);
  sys.destroy();
});

test("Scenario: Debugger RSP enforces {DebuggerInterpreterComposition}/{RSPChecksumVerify}/{RspFragmentAssembly} via injected stream sink", t => {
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
  const raw = t.mock.method(stream, "readChunk");
  stream.pushInput("$?#00");
  assert.equal(dbg.poll(), true);
  assert.equal(raw.mock.calls[0]!.result, "$?#00");
  raw.mock.restore();
  assert.equal(stream.getOutput(), "-"); // {RSPChecksumVerify}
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
  sys.destroy();
  assert.equal(stream.getOutput(), `+${formatRspPacket("W00")}`);
  stream.pushInput(formatRspPacket("?"));
  assert.equal(stream.readChunk(), null);
});

test("TEST-SYS-83: raw monotonic time is bracketed by host samples and writes exactly eight bytes", () => {
  const sys = createSystem();
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), 1).ok);
  const mem = sys.vsoc.currentMemory!;
  const bytes = mem.rawBytes();
  bytes.fill(0xa5, 0, 10);
  let previous = process.hrtime.bigint();
  for (let i = 0; i < 2; i++) {
    const before = process.hrtime.bigint();
    const result = sys.hostCalls.invoke("fireball", "fireball_call", [0x83, 1, 0, 1], mem, 1);
    const after = process.hrtime.bigint();
    assert.deepEqual(result, { ok: true, value: { kind: "ok", value: 0 } });
    const sample = mem.loadU64(1, 1);
    assert.ok(sample.ok && previous <= sample.value && before <= sample.value && sample.value <= after);
    previous = sample.value;
    assert.equal(bytes[0], 0xa5);
    assert.equal(bytes[9], 0xa5);
  }
});

test("TEST-INT-105: both WASI clock queries use the same HAL handle for RAM and SHM", () => {
  const sys = createSystem();
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), 2).ok);
  const mem = sys.vsoc.currentMemory!;
  const base = 0xe0000000;
  registerShmTasks(sys.coos, 2);
  assert.ok(sys.coos.runAsTask(2, () => sys.memory.allocateShared(8)).ok);
  const call = (name: string, args: (number | bigint)[], task = 2) =>
    sys.hostCalls.invoke("wasi_snapshot_preview1", name, args, mem, task);
  const status = (value: number) => ({ ok: true, value: { kind: "ok", value } });
  assert.deepEqual(sys.hal.clockGetResolution(4), { ok: true, value: 1_000_000n });
  assert.equal(sys.hal.clockGetResolution(99).ok, false);
  const calls: number[] = [];
  sys.hal.clockGetNow = h => {
    calls.push(h);
    return { ok: true, value: 0xfedcba9800000000n + BigInt(h) };
  };
  sys.hal.clockGetResolution = h => {
    calls.push(h);
    return { ok: true, value: 100n + BigInt(h) };
  };
  for (const [id, handle] of [[0, 4], [1, 3]] as const) {
    for (const out of [16, base]) {
      assert.deepEqual(call("clock_time_get", [id, 10n, out]), status(0));
      assert.deepEqual(mem.loadU64(out, 2), { ok: true, value: 0xfedcba9800000000n + BigInt(handle) });
      assert.deepEqual(call("clock_res_get", [id, out]), status(0));
      assert.deepEqual(mem.loadU64(out, 2), { ok: true, value: 100n + BigInt(handle) });
    }
  }
  assert.deepEqual(call("clock_res_get", [2, base]), status(28));
  assert.deepEqual(call("clock_time_get", [2, 0n, base]), status(28));
  assert.deepEqual(calls, [4, 4, 4, 4, 3, 3, 3, 3]);
  assert.deepEqual(call("clock_res_get", [0, base], 1), status(21));
  assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call", [0x83, 1, 0, base], mem, 1), status(21));
  assert.deepEqual(mem.loadU64(base, 2), { ok: true, value: 103n });
  assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call", [0x83, 1, 0, base], mem, 2), status(0));
  assert.deepEqual(mem.loadU64(base, 2), { ok: true, value: 0xfedcba9800000003n });
  sys.hal.clockGetNow = () => ({ ok: false, error: "ignore" });
  assert.deepEqual(call("clock_time_get", [0, 0n, base]), status(21));
  assert.deepEqual(mem.loadU64(base, 2), { ok: true, value: 0xfedcba9800000003n });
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
  registerShmTasks(sys.coos, 2);
  for (const caller of [undefined, 1, 2]) {
    assert.ok(sys.vsoc.load(wasm, caller).ok);
    const block = sys.coos.runAsTask(2, () => sys.memory.allocateShared(8));
    assert.ok(block.ok);
    const mem = sys.vsoc.currentMemory!;
    assert.ok(mem.storeU64(base, 0n, 2).ok);
    assert.deepEqual(sys.vsoc.callExport("clock"), { kind: "returned", values: [caller === 2 ? 0 : 21] });
    const data = mem.loadU64(base, 2);
    assert.ok(data.ok);
    assert.equal(data.value !== 0n, caller === 2);
    assert.ok(sys.coos.runAsTask(2, () => sys.memory.releaseShared(block.value)).ok);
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

test("WASI stderr routes to printk.writeRaw and errno/clock follow POSIX", () => {
  const sys = createSystem({ mode: "interpreter", config: { maxHalBuffers: 1 } });
  const mod = emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } });
  assert.ok(sys.vsoc.load(mod).ok);
  const mem = sys.vsoc.currentMemory!;
  const bytes = mem.rawBytes();
  bytes.set([32, 0, 0, 0, 3, 0, 0, 0], 0);
  bytes.set([101, 114, 114], 32);
  const actor = sys.coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  const call = (name: string, args: readonly (number | bigint)[]) =>
    sys.coos.runAsTask(actor.value, () => sys.hostCalls.invoke("wasi_snapshot_preview1", name, args, mem, actor.value));

  assert.deepEqual(call("fd_write", [2, 0, 1, 16]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(sys.printk.getRawText(), "err");
  assert.equal(sys.hal.getStdoutText(), "");
  assert.deepEqual(call("fd_seek", [1, 0n, 0, 16]), { ok: true, value: { kind: "ok", value: 70 } });
  assert.deepEqual(call("clock_time_get", [99, 0n, 16]), { ok: true, value: { kind: "ok", value: 28 } });
  assert.deepEqual(call("clock_time_get", [0, 0n, 16]), { ok: true, value: { kind: "ok", value: 0 } });
  const realtime = mem.loadU64(16, undefined);
  assert.ok(realtime.ok && realtime.value > 1_000_000_000_000_000_000n);

  sys.hal.setStdin(new Uint8Array(0), false);
  assert.deepEqual(call("fd_read", [0, 0, 1, 16]), { ok: true, value: { kind: "ok", value: 6 } });
  sys.hal.setStdin(new Uint8Array(0), true);
  assert.deepEqual(call("fd_read", [0, 0, 1, 16]), { ok: true, value: { kind: "ok", value: 0 } });

  const held = sys.coos.runAsTask(actor.value, () => sys.hal.mapBuffer(0, "tx"));
  assert.ok(held.ok);
  assert.deepEqual(call("fd_write", [1, 0, 1, 16]), { ok: true, value: { kind: "ok", value: 6 } });
  assert.ok(sys.coos.runAsTask(actor.value, () => sys.hal.unmapBuffer(held.value.handle)).ok);
});

test("RSP validates ?, strict hex, atomic G, >32-bit Z0/z0, and runs >1M steps on c", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: -1 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "loop_n", body: new CodeBuilder()
      .loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end()
      .localGet(0).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("loop_n", [350_000]), null);
  const ctx = sys.vsoc.currentExecContext!;
  assert.equal(ctx.globals[0], 0xffff_ffff);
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
  assert.equal(send("?"), "T05thread:01;");
  assert.equal(send("p"), "E01");
  assert.equal(send("pzz"), "E01");
  assert.equal(send("p0xyz"), "E01");
  assert.equal(send("m0,zz"), "E01");
  assert.ok(sys.debugger!.addBreakpoint(0));
  assert.equal(send("Z0,100000000,0"), "E01");
  assert.equal(send("z0,100000000,0"), "E01");
  assert.equal(sys.debugger!.removeBreakpoint(0), true);
  const origPc = ctx.ip;
  const origRegs = send("g");
  const badG = "01000000" + origRegs.slice(8, 16) + "01000000" + origRegs.slice(24);
  assert.equal(send("G" + badG), "E01");
  assert.equal(ctx.ip, origPc);
  assert.equal(send("c"), "W00");
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0] });
});

test("R-01: run() preserves loop_jump_count across non-yield pause", () => {
  const sys = createSystem({ mode: "debug", config: { loopBackedgeYieldThreshold: 3 } });
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "spin", body: new CodeBuilder()
      .loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end()
      .localGet(0).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("spin", [5]), null);
  const ctx = sys.vsoc.currentExecContext!;
  ctx.loop_jump_count = 2;
  const outcome = sys.vsoc.resume(100, false);
  assert.equal(outcome.kind, "yield");
  assert.equal(ctx.loop_jump_count, 0);
});

test("WASI adapter handles args, env, HAL clocks, random, bounds checks, reload/grow, and 13 NOTSUP calls", () => {
  const unsupported = [
    "path_open", "path_create_directory", "path_unlink_file", "path_readlink",
    "path_rename", "path_filestat_get", "fd_readdir", "fd_allocate",
    "fd_datasync", "fd_sync", "sock_recv", "sock_send", "sock_shutdown",
  ] as const;
  const wasm = emitWasmModule({ types: [], memory: { initialPages: 1, maxPages: 4 }, functions: [] });
  const startup = ["prog", "hi"];
  const sys = createSystem({ config: { maxLinearMemoryPages: 4 }, wasiArgs: startup, wasiEnv: { FOO: "bar" } });
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  const mem = sys.vsoc.currentMemory!;
  const dec = new TextDecoder();
  const call = (name: string, args: (number | bigint)[]) =>
    sys.hostCalls.invoke("wasi_snapshot_preview1", name, args, mem, 1);

  assert.deepEqual(call("args_sizes_get", [0, 4]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(mustOk(mem.loadU32(0, 1)), 2);
  assert.equal(mustOk(mem.loadU32(4, 1)), 8);
  assert.deepEqual(call("args_get", [65532, 16]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.deepEqual(call("args_get", [16, 65532]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.deepEqual(call("args_get", [16, 64]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(dec.decode(mustOk(mem.readSlice(mustOk(mem.loadU32(16, 1)), 4))), "prog");

  assert.deepEqual(call("environ_sizes_get", [128, 132]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(mustOk(mem.loadU32(128, 1)), 1);
  assert.deepEqual(call("environ_get", [65534, 160]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.deepEqual(call("environ_get", [144, 160]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(dec.decode(mustOk(mem.readSlice(mustOk(mem.loadU32(144, 1)), 7))), "FOO=bar");

  assert.deepEqual(call("clock_res_get", [1, 200]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(call("clock_res_get", [99, 200]), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
  assert.deepEqual(call("clock_res_get", [0, 65532]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.deepEqual(call("clock_time_get", [0, 0n, 216]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.ok(mustOk(mem.loadU64(216, 1)) > 1_000_000_000_000_000_000n);
  assert.deepEqual(call("clock_time_get", [9, 0n, 216]), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });

  assert.deepEqual(call("random_get", [65530, 16]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.deepEqual(call("random_get", [240, 16]), { ok: true, value: { kind: "ok", value: 0 } });

  assert.deepEqual(call("fd_close", [1]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(call("fd_close", [9]), { ok: true, value: { kind: "ok", value: ERRNO_BADF } });
  assert.deepEqual(call("fd_seek", [1, 0n, 0, 260]), { ok: true, value: { kind: "ok", value: ERRNO_BADF } });
  assert.deepEqual(call("fd_fdstat_get", [0, 280]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(call("fd_fdstat_set_flags", [0, 4]), { ok: true, value: { kind: "ok", value: 76 } });
  assert.deepEqual(call("sched_yield", []), { ok: true, value: { kind: "yield", value: 0 } });

  assert.equal(mem.grow(1), 1);
  startup.pop();
  assert.deepEqual(call("args_sizes_get", [70000, 70004]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(mustOk(mem.loadU32(70000, 1)), 2);
  assert.deepEqual(call("args_get", [70008, 70016]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(dec.decode(mustOk(mem.readSlice(70016, 8))), "prog\0hi\0");
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  assert.deepEqual(
    sys.hostCalls.invoke("wasi_snapshot_preview1", "args_sizes_get", [0, 4], sys.vsoc.currentMemory!, 1),
    { ok: true, value: { kind: "ok", value: 0 } },
  );

  assert.equal(mustOk(sys.vsoc.currentMemory!.loadU32(0, 1)), 2);
  assert.equal(mustOk(sys.vsoc.currentMemory!.loadU32(4, 1)), 8);

  for (const name of unsupported) {
    assert.deepEqual(call(name, [0, 0, 0, 0]), { ok: true, value: { kind: "ok", value: 58 } }, `expected NOTSUP for ${name}`);
  }
  sys.destroy();
});

test("StdioHalResolver validates fixed buffers, maps DYNAMIC FC=13, tags pollable generations, and waits", () => {
  const sys = createSystem();
  const wasm = emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] });
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  const mem = sys.vsoc.currentMemory!;
  const hal = sys.hal;

  const actor = sys.coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  sys.coos.runAsTask(actor.value, () => {
    const slice = mustOk(hal.mapBuffer(2, "tx"));
    assert.deepEqual(hal.mapBuffer(2, "tx"), { ok: false, error: "retry" });
    // DYNAMIC FC=13 page mapped while held
    assert.deepEqual(mem.storeU32(0xd000_2000, 0x55aa_1234, actor.value), { ok: true, value: undefined });
    assert.deepEqual(mem.loadU32(0xd000_2000, actor.value), { ok: true, value: 0x55aa_1234 });
    // Reject invalid handle and oversized buffer
    assert.equal(hal.streamWrite(1, { handle: 99, offset: 0, len: 256 }, new Uint8Array(4)).ok, false);
    assert.equal(hal.streamWrite(1, slice, new Uint8Array(999)).ok, false);
    assert.deepEqual(hal.streamWrite(1, slice, new TextEncoder().encode("ok")), { ok: true, value: 2 });
    assert.equal(hal.getStdoutText(), "ok");
    // #9: mid-buffer offset READ/WRITE preserves leading bytes 0..3
    assert.deepEqual(mem.storeU32(0xd000_2000, 0x55aa_1234, actor.value), { ok: true, value: undefined });
    const midSlice = { handle: slice.handle, offset: slice.offset + 4, len: 4 };
    assert.deepEqual(hal.streamWrite(1, midSlice, new Uint8Array([0x41, 0x42])), { ok: true, value: 2 });
    assert.deepEqual(mem.loadU32(0xd000_2000, actor.value), { ok: true, value: 0x55aa_1234 });
    assert.deepEqual(mem.loadU32(0xd000_2004, actor.value), { ok: true, value: 0x0000_4241 });
    hal.setStdin(new Uint8Array([0x58, 0x59]), true);
    const readBuf = new Uint8Array(2);
    assert.equal(hal.streamRead(2, midSlice, readBuf).ok, false);
    assert.equal(hal.streamWrite(1, { handle: slice.handle, offset: slice.offset + slice.len - 2, len: 4 }, new Uint8Array(2)).ok, false);
    assert.ok(hal.unmapBuffer(slice.handle).ok);
    assert.equal(hal.streamWrite(1, slice, new Uint8Array(1)).ok, false);
    assert.equal(mem.loadU32(0xd000_2000, actor.value).ok, false);
    const rx = mustOk(hal.mapBuffer(2, "rx"));
    assert.deepEqual(hal.streamRead(2, { ...midSlice, handle: rx.handle }, readBuf), { ok: true, value: 2 });
    assert.deepEqual([...readBuf], [0x58, 0x59]);
    assert.deepEqual(mem.loadU32(0xd000_2000, actor.value), { ok: true, value: 0 });
    assert.deepEqual(mem.loadU32(0xd000_2004, actor.value), { ok: true, value: 0x0000_5958 });
    assert.ok(hal.unmapBuffer(rx.handle).ok);
    const slice2 = mustOk(hal.mapBuffer(2, "tx"));
    assert.notEqual(slice2.handle, slice.handle);
    assert.equal(hal.unmapBuffer(slice.handle).ok, false);
    assert.equal(hal.streamWrite(1, slice, Uint8Array.of(1)).ok, false);
    assert.deepEqual(mem.loadU32(0xd000_2000, actor.value), { ok: true, value: 0 });
    assert.ok(hal.streamClose(1).ok);
    assert.equal(hal.streamWrite(1, slice2, new Uint8Array(1)).ok, false);
    assert.ok(hal.unmapBuffer(slice2.handle).ok);
  });
  // Pollable generation prevents stale handle reuse; pollWait waits for short timer
  const p1 = mustOk(hal.clockSubscribe(1_000_000n));
  assert.deepEqual(hal.pollWait(p1, 50_000_000n), { ok: true, value: true });
  assert.ok(hal.pollDrop(p1).ok);
  const p2 = mustOk(hal.clockSubscribe(0n));
  assert.notEqual(p1, p2);
  assert.equal(hal.pollCheck(p1).ok, false);
  assert.deepEqual(hal.pollCheck(p2), { ok: true, value: true });
  assert.ok(hal.pollDrop(p2).ok);
  sys.destroy();
});

test("Debugger manages state transitions, emits debug_stop, carries partial writes, and supports c/s addresses", () => {
  const sys = createSystem({
    mode: "debug",
    config: { features: { enableJit: false, enableDebugger: true, enableObservability: true, enableProfiler: false } },
  });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(1).i32Const(2).op(OP.I32_ADD).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("f"), null);
  const ctx = sys.vsoc.currentExecContext!;
  const start = ctx.ip;

  const chunks: string[] = [];
  let inQ: string | null = formatRspPacket(`s${(start + 2).toString(16)}`);
  const dbg = new Debugger(sys.config, {
    readChunk: () => { const c = inQ; inQ = null; return c; },
    write: (data) => {
      const n = Math.min(2, data.length);
      chunks.push(data.slice(0, n));
      return n;
    },
  }, sys.eventRing ?? undefined);
  assert.equal(dbg.state, "disabled");
  assert.ok(dbg.attach(sys.vsoc).ok);
  assert.equal(dbg.state, "stopped");
  assert.ok(dbg.poll());
  assert.equal(ctx.ip, start + 4);
  for (let i = 0; i < 16; i += 1) dbg.poll();
  assert.equal(chunks.join(""), `+${formatRspPacket("T05thread:01;")}`);
  assert.ok(sys.eventRing && sys.eventRing.pendingCount > 0);
  const batch = new Uint8Array(32 + 32 * sys.eventRing.pendingCount);
  assert.equal(sys.eventRing.exportBatch(1, batch).status, 0);
  const dv = new DataView(batch.buffer);
  let sawDebugStop = false;
  for (let off = 32; off < batch.byteLength; off += 32) {
    if (dv.getUint16(off, true) === EVENT_KIND_DEBUG_STOP) sawDebugStop = true;
  }
  assert.equal(sawDebugStop, true);
  dbg.dispose();
  assert.equal(dbg.state, "terminated");
  sys.destroy();
});

test("TEST-DBG-24: shutdown finishes the pending reply and disconnects the debugger once", () => {
  const sys = createSystem({ mode: "debug" });
  const dbg = sys.debugger!;
  let input: string | null = formatRspPacket("?");
  let output = "";
  let closes = 0;
  assert.ok(dbg.attach(sys.vsoc, {
    readChunk() { const chunk = input; input = null; return chunk; },
    write(data) {
      assert.equal(closes, 0);
      output += data.slice(0, 2);
      return Math.min(data.length, 2);
    },
    close() { closes++; },
  }).ok);
  assert.ok(dbg.poll());
  assert.equal(output, "+$");
  assert.ok(sys.shutdownServices());
  assert.equal(closes, 0);
  sys.destroy();
  sys.destroy();
  dbg.dispose();
  assert.equal(dbg.state, "terminated");
  assert.equal(closes, 1);
  assert.equal(output, "+" + formatRspPacket("T05thread:01;") + formatRspPacket("W00"));
  input = formatRspPacket("?");
  assert.equal(dbg.poll(), false);
});

test("TEST-DBG-24: shutdown hands a blocked transport the unsent suffix exactly once", () => {
  const sys = createSystem({ mode: "debug" });
  const tails: string[] = [];
  let writes = 0;
  assert.ok(sys.debugger!.attach(sys.vsoc, {
    readChunk: () => null,
    write: () => ++writes === 1 ? 2 : 0,
    close: pending => { tails.push(pending); },
  }).ok);
  sys.destroy();
  assert.equal(writes, 2);
  assert.deepEqual(tails, [formatRspPacket("W00").slice(2)]);
});

test("TEST-VSOC-78 / TEST-DBG-24: a pending continue belongs to one export, the session lasts until shutdown", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes }],
  });
  for (const replace of [false, true]) {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos } = sys;
    const stream = sys.debuggerStream!;
    assert.ok(vsoc.load(wasm).ok);
    assert.equal(vsoc.prepareExport("run"), null);
    stream.pushInput(formatRspPacket("c"));
    for (let i = 0; i < 10 && vsoc.lastOutcome?.kind !== "yield"; i++) coos.runStep();
    assert.equal(vsoc.lastOutcome?.kind, "yield");
    assert.equal(stream.getOutput(), "+");
    if (replace) {
      assert.ok(vsoc.load(wasm).ok);
      const stop = vsoc.callExport("run");
      assert.equal(stop.kind, "yield");
      coos.runUntilIdle(10);
      assert.equal(vsoc.lastOutcome, stop);
      assert.equal(stream.getOutput(), "+" + formatRspPacket("E01"));
      stream.clearOutput();
      stream.pushInput(formatRspPacket("?"));
      assert.ok(sys.debugger!.poll());
      assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
      stream.clearOutput();
    }
    sys.destroy();
    assert.equal(stream.getOutput(), (replace ? "" : "+") + formatRspPacket("W00"));
    assert.equal(sys.debugger!.state, "terminated");
  }
});

test("HAL device registry, IPC/task wiring, CMD_*, UART rings, timer delta, debugger task/assertions, and TCP RSP", { timeout: 10_000 }, async () => {
  const sys = createSystem({ mode: "debug", config: { maxAssertions: 2 } });
  const wasm = emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] });
  assert.ok(sys.vsoc.load(wasm, 1).ok);

  assert.equal(timerDeltaU32(0xffff_fff0, 0x0000_000f), 0x1f);
  assert.ok(sys.hal.uartRings.tx.push(0x41) && sys.hal.uartRings.rx.push(0x42));
  assert.equal(sys.hal.uartRings.tx.pop(), 0x41);
  assert.equal(sys.hal.uartRings.rx.pop(), 0x42);
  assert.deepEqual(sys.hal.dispatchCommand(HAL_CMD_CLOCK_RES, 3), { ok: true, value: 1n });
  assert.equal(sys.hal.getDeviceRegistry().filter(d => d.implemented).length, 4);
  assert.throws(() => sys.hal.registerHalTask(sys.coos, sys.ipc, "fireball://hal/stdout/0"), /Service already active/);
  const reg = sys.hal.getDeviceRegistry();
  assert.ok(reg.some((d) => d.uri === "fireball://hal/stdout/0" && d.implemented));
  assert.ok(reg.some((d) => d.uri === "fireball://hal/uart/0" && !d.implemented));
  assert.ok(reg.some((d) => d.uri === "fireball://hal/timer/0" && !d.implemented));

  assert.throws(() => createDebuggerTransportStub("uart"));
  assert.throws(() => createDebuggerTransportStub("rtt"));
  const dbg = sys.debugger!;
  assert.ok(dbg.registerAsTask(sys.coos).ok);
  sys.vsoc.currentMemory!.storeU8(0, 0x5a, 1);
  assert.equal(dbg.addMemoryAssertion(0, 0x5a, "ok"), true);
  assert.equal(dbg.addMemoryAssertion(1, 0x99, "bad"), true);
  assert.equal(dbg.addMemoryAssertion(2, 0x00, "overflow"), false);
  const violations = dbg.verifyMemoryAssertions();
  assert.equal(violations.length, 1);
  assert.equal(violations[0]!.addr, 1);

  const tcp = new TcpDebuggerStream();
  const port = await tcp.listen(0);
  const client = net.createConnection({ host: "127.0.0.1", port });
  try {
    const reply = new Promise<string>((resolve) => {
      let buf = "";
      client.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("#") && buf.length >= buf.indexOf("#") + 3) resolve(buf);
      });
    });
    assert.ok(dbg.attach(sys.vsoc, tcp).ok);
    client.write("$?#3f");
    for (let i = 0; i < 40; i += 1) {
      if (dbg.poll()) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(await reply, "+$T05thread:01;#07");
    const end = new Promise<string>((resolve, reject) => {
      let final = "";
      client.on("data", d => { final += d.toString("utf8"); });
      client.once("end", () => resolve(final));
      client.once("error", reject);
    });
    sys.destroy();
    assert.equal(await end, "$W00#b7");
  } finally {
    client.destroy();
    await tcp.close();
  }
  sys.destroy();
});

test("COOS HAL IPC reply, BLOCKED_TIMER pollWait, cooperative debugger continue, services, and injected FilePrintkSink", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { FilePrintkSink } = await import("../src/tier3_platform/printk_console.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-sys-"));
  const logFile = path.join(dir, "printk.log");
  try {
    let restarted = "";
    let netRuns = 0;
    let reportFault!: (reason: string) => boolean;
    const sys = createSystem({
      printkSink: new FilePrintkSink(logFile),
      services: [{ name: "net", createStep: () => () => { netRuns++; return "yield"; }, bindFaultReporter: f => { reportFault = f; }, policy: { restartDelaysMs: [0], onEventRestart: (_n, r) => { restarted = r; } } }],
    });
    assert.equal(sys.services.length, 1);
    assert.equal(reportFault("timeout"), true);
    assert.equal(restarted, "timeout");
    sys.coos.runUntilIdle(4);
    assert.ok(netRuns > 0);
    assert.ok(sys.shutdownServices());

    // #9: HAL IPC command/reply over COOS to the clock receiver
    let replyCode = -1;
    let clockVal = 0n;
    let sentMsg: import("../src/tier1_interface/ipc.ts").IpcMessage | null = null;
    const client = sys.coos.registerTask("hal_cli", "runtime", () => {
      if (!sentMsg) {
        const ch = sys.ipc.lookupService("fireball://hal/clock/monotonic/0");
        assert.ok(ch.ok);
        const s = sys.ipc.sendMessage(ch.value, [{ typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_NOW }]);
        assert.ok(s.ok);
        sentMsg = s.value;
        return "yield";
      }
      replyCode = sentMsg.responseCode;
      const lo = sentMsg.entries.find(0x100_0000 + HAL_KV_RESULT_LO) ?? 0;
      const hi = sentMsg.entries.find(0x100_0000 + HAL_KV_RESULT_HI) ?? 0;
      clockVal = BigInt(lo >>> 0) | (BigInt(hi >>> 0) << 32n);
      return "done";
    });
    assert.ok(client.ok);
    sys.coos.runUntilIdle(10);
    assert.equal(replyCode, 0);
    assert.ok(clockVal > 0n);
    assert.deepEqual(sys.hal.dispatchCommand(HAL_CMD_QUERY_CAPS, HAL_CMD_CLOCK_NOW), { ok: true, value: 1n });

    // #12: pollWait inside COOS task uses blocked_timer instead of spinning
    const sub = sys.hal.clockSubscribe(10_000_000n);
    assert.ok(sub.ok);
    const waiter = sys.coos.registerTask("waiter", "runtime", () => {
      sys.hal.pollWait(sub.value);
      return "yield";
    });
    assert.ok(waiter.ok);
    sys.coos.runStep();
    assert.equal(sys.coos.getTaskState(waiter.value), "blocked_timer");
    assert.ok(sys.hal.pollDrop(sub.value).ok);

    // #56: injected FilePrintkSink receives records
    sys.logger.logEvent(3, 0x0309, 0x10);
    sys.coos.triggerIdle();
    assert.match(fs.readFileSync(logFile, "utf8"), /TRAP: unreachable instruction executed/);
    sys.destroy();

    // #23: debugger continue under COOS interleaves with peer task
    const dbgSys = createSystem({ mode: "debug", config: { loopBackedgeYieldThreshold: 1000 } });
    const bigLoop = emitWasmModule({
      types: [{ params: [], results: [] }],
      functions: [{
        typeIndex: 0,
        locals: [VALTYPE_I32],
        exportName: "spin",
        body: new CodeBuilder()
          .loop()
          .localGet(0).i32Const(1).op(OP.I32_ADD).localTee(0).i32Const(8000).op(OP.I32_LT_U).brIf(0)
          .end().bytes,
      }],
    });
    assert.ok(dbgSys.vsoc.load(bigLoop, 1).ok);
    assert.equal(dbgSys.vsoc.prepareExport("spin"), null);
    let peerRuns = 0;
    const peer = dbgSys.coos.registerTask("peer", "runtime", () => {
      peerRuns += 1;
      return peerRuns >= 2 ? "done" : "yield";
    });
    assert.ok(peer.ok);
    dbgSys.debuggerStream!.pushInput(formatRspPacket("c"));
    for (let i = 0; i < 20; i += 1) {
      if (!dbgSys.coos.runStep()) break;
      if (dbgSys.debuggerStream!.getOutput().includes("W00")) break;
    }
    assert.ok(peerRuns >= 1);
    assert.ok(dbgSys.debuggerStream!.getOutput().includes("W00"));

    // #23: fib(18) under debugger c does not trap on 10k-step slice limit
    const dbgSys2 = createSystem({ mode: "debug" });
    const fib18 = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      functions: [{
        typeIndex: 0,
        locals: [],
        exportName: "fib",
        body: new CodeBuilder()
          .localGet(0).i32Const(2).op(OP.I32_LT_S).if_(VALTYPE_I32)
          .localGet(0)
          .else_()
          .localGet(0).i32Const(1).op(OP.I32_SUB).call(0)
          .localGet(0).i32Const(2).op(OP.I32_SUB).call(0)
          .op(OP.I32_ADD)
          .end().bytes,
      }],
    });
    assert.ok(dbgSys2.vsoc.load(fib18, 1).ok);
    assert.equal(dbgSys2.vsoc.prepareExport("fib", [18]), null);
    dbgSys2.debuggerStream!.pushInput(formatRspPacket("c"));
    for (let i = 0; i < 60; i += 1) {
      dbgSys2.coos.runStep();
      if (dbgSys2.debuggerStream!.getOutput().includes("W00")) break;
    }
    assert.ok(dbgSys2.debuggerStream!.getOutput().includes("W00"));
    assert.deepEqual(dbgSys2.vsoc.lastOutcome, { kind: "returned", values: [2584] });
    dbgSys2.destroy();
    dbgSys.destroy();

    // #9 real-time clock + CMD_STREAM_WRITE_BUFFER + #12 deferred CMD_POLL_WAIT + #53 vsoc_control_task
    const halSys = createSystem();
    let buf: { handle: number }, buf1: { handle: number; offset: number };
    const rtCh = (() => {
      const t = halSys.coos.registerTask("tmp", "runtime", () => "yield");
      assert.ok(t.ok);
      const r = halSys.coos.runAsTask(t.value, () => halSys.ipc.lookupService("fireball://hal/clock/realtime/0"));
      const ctl = halSys.coos.runAsTask(t.value, () => halSys.ipc.lookupService("fireball://vsoc/control/0"));
      const out = halSys.coos.runAsTask(t.value, () => halSys.ipc.lookupService("fireball://hal/stdout/0"));
      assert.ok(r.ok && ctl.ok && out.ok);
      halSys.coos.terminateTask(t.value);
      return { rt: r.value, ctl: ctl.value, out: out.value };
    })();
    let rtNow = 0n;
    let ctlCode = -1;
    let ctlState = -1;
    let pollReply = -1;
    let writeCode = -1;
    let write1Code = -1;
    let write1RelCode = -1;
    const req = halSys.coos.registerTask("req", "runtime", (() => {
      let step = 0;
      let cur: import("../src/tier1_interface/ipc.ts").IpcMessage | null = null;
      return () => {
        if (step === 0) {
          const s = halSys.ipc.sendMessage(rtCh.rt, [{ typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_NOW }]);
          assert.ok(s.ok); cur = s.value; step = 1; return "yield";
        }
        if (step === 1) {
          const lo = cur!.entries.find(0x100_0000 + HAL_KV_RESULT_LO) ?? 0;
          const hi = cur!.entries.find(0x100_0000 + HAL_KV_RESULT_HI) ?? 0;
          rtNow = BigInt(lo >>> 0) | (BigInt(hi >>> 0) << 32n);
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.ctl, [{ typeScope: 1, keyId: 0, value: 0 }]);
          assert.ok(s.ok); cur = s.value; step = 2; return "yield";
        }
        if (step === 2) {
          buf = mustOk(halSys.hal.mapBuffer(0, "tx"));
          ctlCode = cur!.responseCode;
          ctlState = cur!.entries.find(0x100_0001) ?? -1;
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.out, [
            { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_WRITE },
            { typeScope: 1, keyId: HAL_KV_ARG0, value: buf.handle },
            { typeScope: 1, keyId: HAL_KV_ARG1, value: 0 },
            { typeScope: 1, keyId: HAL_KV_ARG2, value: 2 },
          ]);
          assert.ok(s.ok); cur = s.value; step = 3; return "yield";
        }
        if (step === 3) {
          assert.ok(halSys.hal.unmapBuffer(buf.handle).ok);
          buf1 = mustOk(halSys.hal.mapBuffer(1, "tx"));
          writeCode = cur!.responseCode;
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.out, [
            { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_WRITE },
            { typeScope: 1, keyId: HAL_KV_ARG0, value: buf1.handle },
            { typeScope: 1, keyId: HAL_KV_ARG1, value: buf1.offset },
            { typeScope: 1, keyId: HAL_KV_ARG2, value: 2 },
          ]);
          assert.ok(s.ok); cur = s.value; step = 35; return "yield";
        }
        if (step === 35) {
          assert.ok(halSys.hal.unmapBuffer(buf1.handle).ok);
          buf1 = mustOk(halSys.hal.mapBuffer(1, "tx"));
          write1Code = cur!.responseCode;
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.out, [
            { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_WRITE },
            { typeScope: 1, keyId: HAL_KV_ARG0, value: buf1.handle },
            { typeScope: 1, keyId: HAL_KV_ARG1, value: 0 },
            { typeScope: 1, keyId: HAL_KV_ARG2, value: 2 },
          ]);
          assert.ok(s.ok); cur = s.value; step = 36; return "yield";
        }
        if (step === 36) {
          assert.ok(halSys.hal.unmapBuffer(buf1.handle).ok);
          write1RelCode = cur!.responseCode;
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.rt, [
            { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_CLOCK_SUBSCRIBE },
            { typeScope: 1, keyId: HAL_KV_ARG0, value: 1_000_000 },
            { typeScope: 1, keyId: HAL_KV_ARG1, value: 0 },
          ]);
          assert.ok(s.ok); cur = s.value; step = 4; return "yield";
        }
        if (step === 4) {
          const ph = cur!.entries.find(0x100_0000 + HAL_KV_RESULT_LO) ?? 0;
          halSys.ipc.releaseMessage(cur!);
          const s = halSys.ipc.sendMessage(rtCh.rt, [
            { typeScope: 1, keyId: HAL_KV_CMD, value: HAL_CMD_POLL_WAIT },
            { typeScope: 1, keyId: HAL_KV_ARG0, value: ph },
          ]);
          assert.ok(s.ok); cur = s.value; step = 5; return "yield";
        }
        pollReply = cur!.entries.find(0x100_0000 + HAL_KV_RESULT_LO) ?? 0;
        halSys.ipc.releaseMessage(cur!);
        return "done";
      };
    })());
    assert.ok(req.ok);
    for (let i = 0; i < 40; i += 1) {
      if (halSys.coos.getTaskState(req.value) === null) break;
      halSys.coos.runStep();
      if (halSys.coos.getTaskState(req.value) === "blocked_send") {
        await new Promise((r) => setTimeout(r, 1));
      }
    }
    assert.ok(rtNow > 1_000_000_000_000_000_000n);
    assert.equal(ctlCode, 0);
    assert.equal(ctlState, 0);
    assert.equal(writeCode, 0);
    assert.equal(write1Code, 0);
    assert.equal(write1RelCode, 0);
    assert.equal(pollReply, 1);
    halSys.destroy();

    // #29: COOS termination invokes ipc.reclaimTaskBlocks
    const blkSys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], config: { maxShmBlocks: 1 } });
    const srv = blkSys.coos.registerTask("srv", "hal_uart", () => "yield", undefined, "fireball://hal/uart/0");
    const s1 = blkSys.coos.registerTask("s1", "runtime", () => "yield");
    assert.ok(srv.ok && s1.ok);
    const msg1 = blkSys.coos.runAsTask(s1.value, () => blkSys.ipc.sendMessage(3, []));
    assert.ok(msg1.ok);
    const recv1 = blkSys.coos.runAsTask(srv.value, () => blkSys.ipc.receiveMessage(3));
    assert.ok(recv1.ok);
    assert.equal(blkSys.coos.runAsTask(srv.value, () => blkSys.ipc.replyMessage(recv1.value, 0)), "success");
    assert.equal(blkSys.ipc.availableMessageBlocks, 0);
    assert.ok(blkSys.coos.terminateTask(s1.value).ok);
    assert.equal(blkSys.ipc.availableMessageBlocks, 1);
    const s2 = blkSys.coos.registerTask("s2", "runtime", () => "yield");
    assert.ok(s2.ok);
    assert.ok(blkSys.coos.runAsTask(s2.value, () => blkSys.ipc.sendMessage(3, [])).ok);
    blkSys.destroy();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TEST-VMMIO-29: FC=13 driver loans use a shared PTE and TLB, check every access and end on task exit", () => {
  const sys = createSystem({ config: { halBufferSize: 256 } });
  const { coos, hal, vsoc } = sys;
  const a = mustOk(coos.registerTask("a", "runtime", () => "yield"));
  const b = mustOk(coos.registerTask("b", "runtime", () => "yield"));
  assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), a).ok);
  const mem = vsoc.currentMemory!;
  assert.ok(mem.loadU32(0xf000_0000, a).ok);
  const stats = [mem.tlbHits, mem.tlbMisses];
  const base = 0xd000_3000;
  const loan = coos.runAsTask(a, () => mustOk(hal.mapBuffer(3, "tx")));
  assert.equal(loan.offset, 3 * 256);
  assert.deepEqual(coos.runAsTask(b, () => hal.mapBuffer(0, "tx")), { ok: false, error: "retry" });
  assert.equal(coos.runAsTask(a, () => hal.mapBuffer(4, "tx")).ok, false);
  assert.throws(() => hal.mapBuffer(0, "tx"), /running COOS task/);
  assert.equal(mem.loadU32(base, a).ok, false);
  assert.equal(hal.unmapBuffer(loan.handle).ok, false);
  coos.runAsTask(a, () => {
    assert.ok(mem.storeU32(base + 252, 42, a).ok);
    assert.ok(mem.storeU32(base + 255, 0xdeadbeef, a).ok);
    assert.equal(mustOk(mem.loadU32(base + 255, a)), 0xef);
    assert.ok(mem.storeU32(base + 252, 42, a).ok);
    assert.equal(mem.loadU32(base + 4093, a).ok, false);
    assert.deepEqual(mem.loadU32(base, b), { ok: false, error: "owner_mismatch" });
    assert.equal(mem.storeU8(base, 1, undefined).ok, false);
    assert.equal(coos.runAsTask(b, () => hal.unmapBuffer(loan.handle)).ok, false);
    assert.equal(coos.runAsTask(b, () => mem.loadU32(base, a)).ok, false);
    assert.ok(mem.transferVdma(0, base + 252, 4, a).ok);
    assert.equal(mustOk(mem.loadU32(0, a)), 42);
    assert.equal(mem.transferVdma(0, base + 252, 4, b).ok, false);
    assert.ok(mem.transferVdma(base + 253, 0, 4, a).ok);
  });
  assert.ok(coos.terminateTask(a).ok);
  assert.deepEqual(mem.loadU32(base, a), { ok: false, error: "unregistered_page" });
  assert.ok(coos.runAsTask(b, () => hal.mapBuffer(3, "tx")).ok);
  assert.equal(mem.loadU32(base + 252, b).ok, false);
  assert.equal(coos.runAsTask(b, () => mustOk(mem.loadU32(base + 252, b))), 0);
  assert.equal(mem.loadU32(base, a).ok, false);
  assert.ok(mem.tlbHits > stats[0]! && mem.tlbMisses > stats[1]!);
  sys.destroy();
});
