import assert from "node:assert/strict";
import test from "node:test";
import { createSystem, type SystemHandle } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { IPC_RESPONSE_PENDING } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { SystemService } from "../src/tier1_interface/service.ts";
import {
  EVENT_EXPORT_OK, EVENT_HEADER_BYTES, EVENT_RECORD_BYTES, EVENT_KIND_MODULE_LOADED, EVENT_KIND_TRAP,
  EVENT_KIND_DEBUG_STOP, EVENT_KIND_FUNCTION_ENTER, EVENT_KIND_FUNCTION_EXIT,
} from "../src/tier2_runtime/observability.ts";
import { aggregateProfileRecords, PROF_LOG_FUNCTION_ENTER, PROF_LOG_FUNCTION_EXIT, type ProfileLogRecord } from "../src/tier3_plugins/profiler.ts";
import { formatRspPacket } from "../src/tier3_plugins/debugger.ts";
import {
  activeLeaf, TRAP_INDIRECT_ELEMENT, TRAP_INDIRECT_TYPE, TRAP_LOCAL_STACK_CAPACITY, TRAP_OOB_ACCESS, TRAP_UNREACHABLE,
  TRAP_UNSUPPORTED, YIELD_REASON,
} from "../src/tier2_runtime/execution_context.ts";
import { VIRQ_DEVICE_BASE, VIRQ_NODE_ROOT, VIRQ_RET_REJECT } from "../src/tier2_runtime/virq.ts";
import { OP, VALTYPE_F32, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule, encodeSection, encodeString } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function checkRejectedInstruction(wasm: Uint8Array, args: number[], words: number[], trapCode: number, reason: string): void {
  const run = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(wasm))).exports.run;
  assert.ok(typeof run === "function");
  if (trapCode === TRAP_LOCAL_STACK_CAPACITY) assert.equal(run(...args), 42);
  else assert.throws(() => run(...args), WebAssembly.RuntimeError);

  const sys = createSystem({ mode: "debug", config: { localStackWords: 1 } });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  assert.ok(vsoc.load(wasm).ok);
  assert.equal(vsoc.prepareExport("run", args), null);
  for (let i = 0; i < words.length; i++) assert.equal(vsoc.stepInstruction(), null);
  const ctx = vsoc.currentExecContext!;
  const registers = () => ["p0", "p1", "p3"].map(reg => {
    stream.clearOutput();
    stream.pushInput(formatRspPacket(reg));
    assert.ok(dbg.poll());
    return stream.getOutput();
  });
  const before = registers();
  const { ip, rel, current_block: block } = ctx;
  const packet = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return "+" + formatRspPacket(bytes.toString("hex"));
  };
  assert.deepEqual(before, [ip, words.length, words[words.length - 1]!].map(packet));
  const locals = ctx.localStackWords.slice();
  const memory = Uint8Array.from(ctx.memory.rawBytes());
  assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], words);
  const out = vsoc.stepInstruction();
  assert.ok(out?.kind === "trap");
  assert.equal(out.trapCode, trapCode);
  assert.equal(out.reason, reason);
  assert.equal(out.pc, ip);
  assert.equal(ctx.ip, ip);
  assert.equal(ctx.rel, rel);
  assert.equal(ctx.current_block, block);
  assert.deepEqual(registers(), before);
  assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], words);
  assert.deepEqual(ctx.localStackWords, locals);
  assert.deepEqual(ctx.memory.rawBytes(), memory);
  sys.destroy();
}

test("TEST-INTP-95: call_indirect rejection preserves the selector, cursor and debug registers", () => {
  // Table[0] has the wrong signature, [1] is empty, [2] fits but needs two local words.
  const body = new CodeBuilder().i32Const(17).localGet(0).callIndirect(0).op(OP.I32_ADD).end().bytes;
  const leaf = new CodeBuilder().i32Const(0).i32Const(99).i32Store(0).i32Const(25).end().bytes;
  const wasm = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...encodeSection(1, [2, 0x60, 0, 1, VALTYPE_I32, 0x60, 1, VALTYPE_I32, 1, VALTYPE_I32]),
    ...encodeSection(3, [2, 0, 1]),
    ...encodeSection(4, [1, 0x70, 0, 3]),
    ...encodeSection(5, [1, 0, 1]),
    ...encodeSection(7, [1, ...encodeString("run"), 0, 1]),
    ...encodeSection(9, [2, 0, OP.I32_CONST, 0, OP.END, 1, 1, 0, OP.I32_CONST, 2, OP.END, 1, 0]),
    ...encodeSection(10, [2, leaf.length + 3, 1, 1, VALTYPE_I64, ...leaf, body.length + 1, 0, ...body]),
  ]);
  checkRejectedInstruction(wasm, [0], [17, 0], TRAP_INDIRECT_TYPE, "indirect call type mismatch");
  checkRejectedInstruction(wasm, [1], [17, 1], TRAP_INDIRECT_ELEMENT, "uninitialized element");
  checkRejectedInstruction(wasm, [3], [17, 3], TRAP_INDIRECT_ELEMENT, "undefined element");
  checkRejectedInstruction(wasm, [2], [17, 2], TRAP_LOCAL_STACK_CAPACITY, "LOCAL_STACK_CAPACITY");
});

test("TEST-INTP-95: invalid copy and fill endpoints preserve all operands and memory", () => {
  for (const [copy, dst, arg] of [[true, 65535, 7], [true, 7, 65535], [false, 65535, 7]] as const) {
    const b = new CodeBuilder().i32Const(42).i32Const(dst).i32Const(arg).i32Const(2);
    const wasm = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      memory: { initialPages: 1 },
      data: [{ offset: 7, bytes: [11, 22] }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run",
        body: (copy ? b.memoryCopy() : b.memoryFill()).bytes }],
    });
    checkRejectedInstruction(wasm, [], [42, dst, arg, 2], TRAP_OOB_ACCESS, "oob_access");
  }
});

const valid = emitWasmModule({
  types: [{ params: [], results: [VALTYPE_I32] }],
  memory: { initialPages: 1 },
  functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(42).bytes }],
});
// (module (func $s unreachable) (func (export "f")) (start $s))
const badStart = Buffer.from("0061736d010000000104016000000303020000070501016600010801000a08020300000b02000b", "hex");

const nextEntry = emitWasmModule({
  types: [{ params: [], results: [VALTYPE_I32] }],
  memory: { initialPages: 1 },
  functions: [{ typeIndex: 0, locals: [], exportName: "f", body: new CodeBuilder().i32Const(7).bytes }],
});

test("TEST-VSOC-79: only a committed entry change retires module-local debug settings", () => {
  const sys = createSystem({ mode: "debug", config: { maxAssertions: 1 } });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  const binding = { moduleName: "app" };
  assert.ok(vsoc.load(valid, undefined, binding).ok);
  assert.equal(vsoc.prepareExport("f"), null);
  const pc = vsoc.currentExecContext!.ip;
  assert.ok(dbg.addBreakpoint(pc));
  assert.ok(dbg.addMemoryAssertion(0, 42));
  assert.equal(vsoc.resume().kind, "pause");
  const call = vsoc.activeExportId;
  assert.equal(vsoc.load(badStart, undefined, binding).ok, false);
  assert.equal(vsoc.activeExportId, call);
  assert.equal(vsoc.resume().kind, "pause");
  assert.equal(dbg.addMemoryAssertion(0, 7), false);
  assert.ok(vsoc.load(nextEntry, undefined, binding).ok);
  assert.equal(vsoc.registeredModuleCount, 2);
  assert.equal(vsoc.prepareExport("f"), null);
  assert.equal(vsoc.currentExecContext!.ip, pc);
  assert.deepEqual(vsoc.resume(), { kind: "returned", values: [7] });
  assert.deepEqual(dbg.verifyMemoryAssertions(), []);
  assert.ok(dbg.addMemoryAssertion(0, 0));
  stream.pushInput(formatRspPacket("?"));
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
  sys.destroy();
});

// (module (import "wasi_snapshot_preview1" "sched_yield" (func $y (result i32)))
//   (export "y" (func $y)) (func (export "f") (result i32) i32.const 7))
const yieldAndReturn = Buffer.from(
  "0061736d010000000105016000017f02260116776173695f736e617073686f745f7072657669657731" +
  "0b73636865645f7969656c6400000302010007090201790000016600010a0601040041070b", "hex");

for (const command of ["pending c", "c", "s", "local"]) {
  test(`TEST-DBG-29: a host return cannot skip the next invocation's breakpoint (${command})`, () => {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos, debugger: dbg, debuggerStream: stream } = sys;
    assert.ok(dbg && stream);
    assert.ok(vsoc.load(yieldAndReturn).ok);
    assert.ok(dbg.addBreakpoint(3));
    assert.ok(dbg.addBreakpoint(5));
    assert.equal(vsoc.prepareExport("y")?.kind, "yield");
    if (command === "local") {
      dbg.stepInstruction();
    } else if (command === "pending c") {
      stream.pushInput(formatRspPacket("c"));
      coos.runStep();
      assert.equal(stream.getOutput(), "+");
      vsoc.resume();
    } else {
      stream.pushInput(formatRspPacket(command));
      coos.runUntilIdle(12);
      assert.equal(stream.getOutput(), "+" + formatRspPacket("W00"));
    }
    assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [0] });
    assert.deepEqual(vsoc.callExport("f"), { kind: "pause", pc: 3, reason: "breakpoint" });
    if (command === "pending c") {
      coos.runUntilIdle(12);
      assert.equal(stream.getOutput(), "+" + formatRspPacket("E01"));
      assert.equal(vsoc.currentExecContext?.ip, 3);
      stream.clearOutput();
      stream.pushInput(formatRspPacket("c"));
      coos.runUntilIdle(12);
      assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
      assert.deepEqual(vsoc.lastOutcome, { kind: "pause", pc: 5, reason: "breakpoint" });
    }
    sys.destroy();
  });
}

function rspSender({ debugger: dbg, debuggerStream: stream }: SystemHandle) {
  assert.ok(dbg && stream);
  return (command: string, reply = "T05thread:01;") => {
    stream.clearOutput();
    stream.pushInput(formatRspPacket(command));
    assert.ok(dbg.poll());
    assert.equal(stream.getOutput(), "+" + formatRspPacket(reply), command);
  };
}

function registers(...words: number[]): string {
  const bytes = Buffer.alloc(20 * 4);
  words.forEach((word, i) => bytes.writeUInt32LE(word, i * 4));
  return bytes.toString("hex");
}

test("TEST-INTP-108: debug PC writes must land on an instruction in the current body", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(42).op(OP.DROP).op(OP.NOP).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("run"), null);
  const ctx = sys.vsoc.currentExecContext!;
  const send = rspSender(sys);
  send("?");
  const saved = [ctx.ip, ctx.rel, ctx.current_block];
  for (const command of ["P0=04000000", "P0=02000000", "s8", "c8", "G" + registers(4)]) {
    send(command, "E01");
    assert.deepEqual([ctx.ip, ctx.rel, ctx.current_block], saved);
  }
  send("P0=07000000", "OK"); // final end after a zero-annotation nop
  send("c", "W00");
  sys.destroy();
});

test("TEST-DBG-01/02/10: each step exposes the next Code payload PC and operand stack", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "sum",
      body: new CodeBuilder().i32Const(42).i32Const(8).op(OP.I32_ADD).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("sum"), null);
  const send = rspSender(sys);
  send("?");
  // Count, body size and local declaration count precede 41 2a 41 08 6a 0b.
  send("g", registers(3));
  for (const [pc, stack] of [[5, [42]], [7, [42, 8]], [8, [50]]] as const) {
    send("s");
    send("g", registers(pc, stack.length, 0, stack.at(-1)!));
    const ctx = sys.vsoc.currentExecContext!;
    assert.deepEqual([...ctx.operandStackWords.slice(ctx.current_operand_stack_base, ctx.operand_stack_pointer)], stack);
  }
  send("c", "W00");
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [50] });
  sys.destroy();
});

test("TEST-DBG-26: reject a malformed write and drain queued frames one per poll", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } })).ok);
  const bytes = vsoc.currentMemory!.rawBytes();
  bytes[0] = 42;
  stream.pushInput("$M0,1:ff#x");
  assert.equal(dbg.poll(), false);
  assert.equal(stream.getOutput(), "");
  stream.pushInput("0$?#3F$Z0,3,1#46");
  for (const expected of ["-", "+" + formatRspPacket("T05thread:01;"), "+$OK#9a"]) {
    stream.clearOutput();
    assert.ok(dbg.poll());
    assert.equal(stream.getOutput(), expected);
    assert.equal(bytes[0], 42);
  }
  assert.equal(dbg.poll(), false);
  assert.ok(dbg.removeBreakpoint(3));
  sys.destroy();
});

test("TEST-DBG-08/09/11/26: a rejected Z0 leaves the slot free and a loop can hit the same PC twice", () => {
  const sys = createSystem({ mode: "debug", config: { maxBreakpoints: 1 } });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "sum", body: new CodeBuilder()
      .loop().localGet(0).localGet(1).op(OP.I32_ADD).localSet(1)
      .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(1).bytes }],
  });
  assert.ok(vsoc.load(wasm).ok);
  assert.equal(vsoc.prepareExport("sum", [5, 0]), null);
  // Z0,3,1 sums to 0x146. The following query needs no further transport input.
  stream.pushInput("$Z0,3,1#45$?#3f");
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "-");
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "-+" + formatRspPacket("T05thread:01;"));
  assert.equal(dbg.poll(), false);
  const send = rspSender(sys);
  send("g", registers(3, 0, 0, 0, 5));
  // 3 bytes of header, loop (2), two local.get (4), add (1).
  send("Z0,a,1", "OK");
  send("c");
  send("g", registers(10, 1, 0, 5, 5, 0));
  send("c");
  send("g", registers(10, 1, 0, 9, 4, 5));
  send("z0,a,1", "OK");
  send("c", "W00");
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [15] });
  sys.destroy();
});

test("TEST-DBG-11: continue completes all ten countdown iterations", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "countdown", body: new CodeBuilder()
      .loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(0).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("countdown", [10]), null);
  rspSender(sys)("c", "W00");
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0] });
  sys.destroy();
});

for (const reason of ["backedge", "stepLimit", "explicit", "ipcWait"] as const) {
  test(`TEST-DBG-33: RSP preserves the saved PC across yield (${reason})`, () => {
    const sys = createSystem({ mode: "debug", config: { loopBackedgeYieldThreshold: 1 } });
    const { vsoc, debugger: dbg } = sys;
    assert.ok(dbg);
    const host = reason === "explicit" || reason === "ipcWait";
    const signature = { params: [], results: [VALTYPE_I32] } as const;
    let calls = 0, polls = 0;
    sys.hostCalls.register("test", "work", () => {
      calls++;
      if (reason === "ipcWait") return { kind: "ipc_wait", resume: () => { polls++; return 34; } };
      return { kind: "yield", value: 34 };
    }, signature);
    const body = host ? new CodeBuilder().call(0).i32Const(8).op(OP.I32_ADD)
      : new CodeBuilder().loop().localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().localGet(0);
    const wasm = emitWasmModule({
      types: [signature, { params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      imports: [{ module: "test", name: "work", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 1, locals: [], exportName: "run", body: body.bytes }],
    });
    assert.ok(vsoc.load(wasm).ok);
    assert.equal(vsoc.prepareExport("run", [2]), null);
    const stopped = reason === "stepLimit" ? vsoc.resume(1, false, true) : vsoc.resume();
    assert.ok(stopped.kind === "yield" && stopped.reason === YIELD_REASON[reason]);
    const ctx = vsoc.currentExecContext;
    assert.ok(ctx);
    const send = rspSender(sys);
    const snapshot = () => [ctx.ip, ctx.rel, ctx.runtime_flags, ctx.operand_stack_pointer, ctx.readLocalValue(0),
      ctx.resumeIpc, vsoc.activeExportId, vsoc.executionState, dbg.state, calls, polls];
    const before = snapshot();
    const block = ctx.current_block;
    // PC 7 is a different instruction. The bulk write also requests local0 = 99.
    const changed = "07000000" + "00000000".repeat(3) + "63000000" + "00000000".repeat(15);
    for (const command of ["P0=07000000", "G" + changed, "s7", "c7"]) {
      send(command, "E01");
      assert.equal(vsoc.lastOutcome, stopped);
      assert.equal(ctx.current_block, block);
      assert.deepEqual(snapshot(), before);
    }
    assert.equal(polls, 0);
    assert.equal(ctx.ip, reason === "backedge" ? 3 : 5);
    send(reason === "backedge" ? "P0=03000000" : "P0=05000000", "OK");
    if (reason === "backedge") {
      send("G03000000" + changed.slice(8), "OK");
      assert.equal(ctx.readLocalValue(0), 99);
      send("P4=01000000", "OK");
      send("s3", "T05thread:01;");
      assert.equal(ctx.ip, 5);
      // An ordinary single-step stop no longer owns a pending yield.
      send("P0=07000000", "OK");
      send("p0", "07000000");
      send("P0=05000000", "OK");
    }
    send(host ? "c5" : "c", "W00");
    assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [host ? 42 : 0] });
    assert.equal(calls, host ? 1 : 0);
    assert.equal(polls, reason === "ipcWait" ? 1 : 0);
    sys.destroy();
  });
}

test("TEST-DBG-34: register packets and stop events follow the innermost module and return to each caller", () => {
  const sys = createSystem({ mode: "debug", config: {
    features: { ...DEFAULT_SYSTEM_CONFIG.features, enableObservability: true },
  } });
  const { vsoc, debugger: dbg, eventRing } = sys;
  assert.ok(dbg && eventRing);
  const load = (name: string, from: string | null, body: CodeBuilder) => {
    const wasm = emitWasmModule({
      types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
      imports: from ? [{ module: from, name: "f", kind: "func", typeIndex: 0 }] : [],
      functions: [{ typeIndex: 0, locals: from ? [] : [VALTYPE_I32], exportName: "f", body: body.bytes }],
    });
    assert.ok(vsoc.load(wasm, 1, { moduleName: name }).ok);
  };
  load("leaf", null, new CodeBuilder().i32Const(2).localGet(0).op(OP.I32_ADD));
  load("mid", "leaf", new CodeBuilder().localGet(0).call(0));
  load("main", "mid", new CodeBuilder().localGet(0).i32Const(7).call(0).op(OP.I32_ADD));
  assert.equal(vsoc.prepareExport("f", [10]), null);
  assert.ok(dbg.addBreakpoint(9)); // main's return site, also the leaf's add
  const send = rspSender(sys);
  for (let n = 0; n < 5; n++) send("s");
  send("p0", "05000000");
  send("g", registers(5, 0, 0, 0, 7));
  send("s");
  send("p1", "01000000");
  send("p3", "02000000");
  send("G" + registers(5, 1, 0, 11, 20, 99, 1), "E01"); // no local2
  send("g", registers(7, 1, 0, 2, 7));
  send("G" + registers(7, 1, 0, 11, 20, 99), "OK");
  send("P4=15000000", "OK");
  send("P0=05000000", "OK");
  send("g", registers(5, 1, 0, 11, 21, 99));
  send("s7");
  send("p3", "15000000");
  send("s"); // add
  send("s"); // return to mid
  send("g", registers(7, 1, 0, 32, 7));
  send("c"); // return to main's breakpoint
  send("g", registers(9, 2, 0, 32, 10));
  send("c", "W00");
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
  const batch = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(eventRing.exportBatch(1, batch).status, EVENT_EXPORT_OK);
  const view = new DataView(batch.buffer);
  const stops: number[][] = [];
  for (let off = EVENT_HEADER_BYTES; off < batch.length; off += EVENT_RECORD_BYTES) {
    if (view.getUint16(off, true) !== EVENT_KIND_DEBUG_STOP) continue;
    stops.push([4, 8, 12].map(field => view.getUint32(off + field, true)));
  }
  assert.deepEqual(stops, [
    [2, 1, 5], [2, 1, 7], [1, 1, 3], [1, 1, 5], [0, 0, 5],
    [0, 0, 7], [0, 0, 9], [0, 0, 10], [1, 1, 7], [2, 1, 9],
  ]);
  sys.destroy();
});

test("TEST-DBG-34: a re-export uses the yielded callee's PC for addressed continue", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc } = sys;
  const lib = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "f",
      body: new CodeBuilder().call(0).i32Const(42).op(OP.I32_ADD).bytes }],
  });
  const alias = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...encodeSection(1, [1, 0x60, 0, 1, VALTYPE_I32]),
    ...encodeSection(2, [1, ...encodeString("lib"), ...encodeString("f"), 0, 0]),
    ...encodeSection(7, [1, ...encodeString("f"), 0, 0]),
  ]);
  assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
  assert.ok(vsoc.load(alias).ok);
  const stopped = vsoc.callExport("f");
  assert.ok(stopped.kind === "yield" && stopped.pc === 5);
  const send = rspSender(sys);
  send("p0", "05000000");
  send("p4", "00000000");
  send("c3", "E01");
  send("c5", "W00");
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
  sys.destroy();
});

test("TEST-DBG-34: a re-exported host call has no WASM locals and cannot expose its caller's locals", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc } = sys;
  assert.ok(vsoc.load(yieldAndReturn, 1, { moduleName: "lib" }).ok);
  const main = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }, { params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    imports: [{ module: "lib", name: "y", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 1, locals: [], exportName: "run",
      body: new CodeBuilder().call(0).localGet(0).op(OP.I32_ADD).bytes }],
  });
  assert.ok(vsoc.load(main).ok);
  assert.equal(vsoc.callExport("run", [42]).kind, "yield");
  const regs = "ffffffff01000000" + "00000000".repeat(18);
  const send = rspSender(sys);
  send("p4", "00000000");
  send("g", regs);
  send("P4=01000000", "E01");
  send("G" + regs, "OK");
  send("c", "W00");
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
  sys.destroy();
});

for (const route of ["direct", "guest", "local"]) {
  test(`TEST-DBG-31: resuming an imported function preserves the caller's breakpoint (${route})`, () => {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos, debugger: dbg, debuggerStream: stream } = sys;
    assert.ok(dbg && stream);
    const caller = emitWasmModule({
      types: [{ params: [], results: [VALTYPE_I32] }],
      imports: [{ module: "lib", name: "f", kind: "func", typeIndex: 0 }],
      functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes }],
    });
    assert.ok(vsoc.load(valid, 1, { moduleName: "lib" }).ok);
    assert.ok(vsoc.load(caller, 1).ok);
    assert.ok(dbg.addBreakpoint(3)); // call
    assert.ok(dbg.addBreakpoint(5)); // end
    if (route === "guest") {
      assert.ok(sys.runGuest("guest", "run").ok);
      coos.runUntilIdle(12);
    } else {
      vsoc.callExport("run");
    }
    assert.deepEqual(vsoc.lastOutcome, { kind: "pause", pc: 3, reason: "breakpoint" });
    const send = (command: string) => {
      stream.clearOutput();
      stream.pushInput(formatRspPacket(command));
      coos.runUntilIdle(16);
      return stream.getOutput();
    };
    const stopped = "+" + formatRspPacket("T05thread:01;");
    assert.equal(send("s"), stopped);
    const root = vsoc.currentExecContext;
    assert.ok(root?.suspendedChild);
    assert.equal(root.ip, 5);
    if (route === "local") {
      assert.equal(dbg.stepInstruction(), null);
      assert.ok(root.suspendedChild);
      vsoc.resume();
    } else {
      assert.equal(send("c"), stopped);
    }
    assert.equal(root.suspendedChild, undefined);
    assert.deepEqual(vsoc.lastOutcome, { kind: "pause", pc: 5, reason: "breakpoint" });
    assert.equal(send("c"), "+" + formatRspPacket("W00"));
    assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
    sys.destroy();
  });
}

for (const singleStep of [false, true]) {
  test(`TEST-DBG-27: only the guest task executes RSP commands, step=${singleStep}`, () => {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos, debugger: dbg, debuggerStream: stream } = sys;
    assert.ok(dbg && stream);
    const type = { params: [], results: [VALTYPE_I32] } as const;
    const calls: (number | undefined)[] = [];
    sys.hostCalls.register("test", "one", () => {
      calls.push(coos.getCurrentTask()?.id);
      return { kind: "ok", value: 1 };
    }, type);
    const body = new CodeBuilder().i32Const(41);
    if (singleStep) body.call(1).op(OP.DROP);
    const wasm = emitWasmModule({
      types: [type],
      imports: [
        { module: "test", name: "one", kind: "func", typeIndex: 0 },
        { module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 },
      ],
      functions: [{ typeIndex: 0, locals: [], exportName: "f",
        body: body.call(0).op(OP.I32_ADD).bytes }],
    });
    assert.ok(vsoc.load(wasm).ok);
    assert.ok(dbg.addBreakpoint(3));
    const task = sys.runGuest("guest", "f");
    assert.ok(task.ok);
    coos.runUntilIdle(12);
    assert.equal(vsoc.executionState, "breakpoint_hit");
    assert.equal(vsoc.currentExecContext?.ip, 3);
    const entry = vsoc.activeExportId;
    assert.ok(entry);
    if (singleStep) {
      stream.pushInput(formatRspPacket("s"));
      coos.runUntilIdle(32);
      assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
      assert.equal(vsoc.currentExecContext?.ip, 5);
      assert.equal(vsoc.activeExportId, entry);
      assert.deepEqual(calls, []);
      stream.clearOutput();
    }
    stream.pushInput(formatRspPacket("c"));
    coos.runUntilIdle(32);
    assert.equal(stream.getOutput(), "+" + formatRspPacket("W00"));
    assert.deepEqual(calls, [task.value]);
    assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
    assert.equal(coos.getTaskState(task.value), null);
    sys.destroy();
    assert.equal(stream.getOutput(), "+" + formatRspPacket("W00"));
  });
}

test("TEST-DBG-27: a second stop holds the guest and an obsolete command cannot drive a direct call", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc, coos, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  assert.ok(vsoc.load(valid).ok);
  assert.ok(dbg.addBreakpoint(3));
  assert.ok(dbg.addBreakpoint(5));
  assert.ok(sys.runGuest("guest", "f").ok);
  coos.runUntilIdle(12);
  stream.pushInput(formatRspPacket("c"));
  coos.runUntilIdle(24);
  assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
  assert.deepEqual(vsoc.lastOutcome, { kind: "pause", pc: 5, reason: "breakpoint" });
  stream.clearOutput();
  stream.pushInput(formatRspPacket("s"));
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "+");
  assert.equal(vsoc.currentExecContext?.ip, 5);
  assert.ok(vsoc.load(nextEntry).ok);
  assert.equal(vsoc.prepareExport("f"), null);
  coos.runUntilIdle(24);
  assert.equal(stream.getOutput(), "+" + formatRspPacket("E01"));
  assert.equal(vsoc.currentExecContext?.ip, 3);
  stream.clearOutput();
  stream.pushInput(formatRspPacket("c"));
  coos.runUntilIdle(24);
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [7] });
  assert.equal(stream.getOutput(), "+" + formatRspPacket("W00"));
  sys.destroy();
});

async function failCloseLater(): Promise<void> {
  await Promise.resolve();
  throw new Error("late disconnect");
}

for (const failure of ["write", "close", "both", "late"] as const) {
  test(`TEST-DBG-28: debugger ${failure} failure cannot interrupt system shutdown`, async () => {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos, debugger: dbg } = sys;
    assert.ok(dbg && vsoc.load(valid).ok);
    const writeFails = failure === "write" || failure === "both";
    const closeFails = failure === "close" || failure === "both";
    const tails: string[] = [];
    let writes = 0;
    assert.ok(dbg.attach(vsoc, {
      readChunk: () => null,
      write(data) {
        if (++writes === 1) return 2;
        if (writeFails) throw new Error("disconnected during write");
        return data.length;
      },
      close(pending) {
        tails.push(pending);
        if (closeFails) throw new Error("close failed");
        if (failure === "late") return failCloseLater();
      },
    }).ok);
    assert.ok(sys.hal.raiseInterrupt({ vectorId: 7, sourceId: 1, causeCode: 1, payload0: 0, payload1: 0 }));
    sys.destroy();
    sys.destroy();
    dbg.dispose();
    assert.equal(writes, 2);
    assert.deepEqual(tails, [writeFails ? formatRspPacket("W00").slice(2) : ""]);
    assert.equal(vsoc.destroyed, true);
    assert.equal(vsoc.registeredModuleCount, 0);
    assert.equal(dbg.state, "terminated");
    assert.equal(coos.state, "shutdown");
    assert.ok(coos.getTaskStates().every(state => state === "terminated"));
    assert.equal(coos.queuedInterrupts, 0);
    assert.equal(coos.interruptDrops, 1);
    assert.deepEqual(dbg.shutdownFailures, { write: writeFails, close: closeFails });
    if (failure === "late") {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(dbg.shutdownFailures, { write: false, close: true });
      assert.equal(coos.state, "shutdown");
      assert.equal(coos.interruptDrops, 1);
    }
  });
}

test("TEST-DBG-28: failed final writes still detach the in-memory transport", () => {
  const sys = createSystem({ mode: "debug" });
  const stream = sys.debuggerStream!;
  stream.pushInput(formatRspPacket("?"));
  stream.write = () => { throw new Error("output unavailable"); };
  sys.destroy();
  stream.pushInput(formatRspPacket("c"));
  assert.equal(stream.readChunk(), null);
  assert.deepEqual(sys.debugger!.shutdownFailures, { write: true, close: true });
  assert.equal(sys.coos.state, "shutdown");
});

test("TEST-DBG-28: late disconnect failure belongs to the retired debugger only", async () => {
  const sys = createSystem({ mode: "debug", guestBoot: { entry: "f", load: rt => rt.load(valid).ok } });
  const old = sys.debugger!;
  assert.ok(old.attach(sys.vsoc, {
    readChunk: () => null,
    write() { throw new Error("write failed at reset"); },
    close: failCloseLater,
  }).ok);
  sys.coos.runUntilIdle(12);
  assert.ok(sys.vsoc.reset());
  assert.notEqual(sys.debugger, old);
  assert.deepEqual(old.shutdownFailures, { write: true, close: false });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(old.shutdownFailures, { write: true, close: true });
  assert.deepEqual(sys.debugger!.shutdownFailures, { write: false, close: false });
  sys.coos.runUntilIdle(12);
  assert.equal(sys.coos.state, "operational");
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [42] });
  sys.destroy();
});

for (const route of ["c", "s", "guest"]) {
  test(`TEST-DBG-30: the debugger drains a partial exit reply before retiring (${route})`, () => {
    const sys = createSystem({ mode: "debug" });
    const { vsoc, coos, debugger: dbg } = sys;
    assert.ok(dbg && vsoc.load(valid).ok);
    const task = dbg.registerAsTask(coos);
    assert.ok(task.ok);
    if (route === "guest") {
      assert.ok(dbg.addBreakpoint(3));
      assert.ok(sys.runGuest("guest", "f").ok);
      coos.runUntilIdle(12);
      assert.equal(vsoc.executionState, "breakpoint_hit");
    } else {
      assert.equal(vsoc.prepareExport("f"), null);
      if (route === "s") assert.equal(dbg.stepInstruction(), null);
    }
    const input = [formatRspPacket(route === "s" ? "s" : "c"), formatRspPacket("?")];
    const tails: string[] = [];
    let output = "";
    let blocked = true;
    assert.ok(dbg.attach(vsoc, {
      readChunk: () => input.shift() ?? null,
      write(data) {
        if (blocked && output.length >= 2) return 0;
        const prefix = data.slice(0, 2);
        output += prefix;
        return prefix.length;
      },
      close(pending) { tails.push(pending); },
    }).ok);
    coos.runUntilIdle(16);
    assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
    assert.equal(dbg.state, "terminated");
    assert.equal(output, route === "s" ? "+$" : "+$W");
    assert.equal(coos.getTaskState(task.value), "ready");
    blocked = false;
    coos.runUntilIdle(16);
    assert.equal(output, "+$W00#b7");
    assert.equal(coos.getTaskState(task.value), null);
    assert.deepEqual(input, [formatRspPacket("?")]);
    assert.deepEqual(tails, []);
    sys.destroy();
    assert.equal(output, "+$W00#b7");
    assert.deepEqual(tails, [""]);
  });
}

test("TEST-DBG-30: shutdown takes over a blocked ACK and exit reply exactly once", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc, coos, debugger: dbg } = sys;
  assert.ok(dbg && vsoc.load(valid).ok);
  assert.equal(vsoc.prepareExport("f"), null);
  const tails: string[] = [];
  let reads = 0;
  assert.ok(dbg.attach(vsoc, {
    readChunk() { reads++; return formatRspPacket("c"); },
    write: () => 0,
    close(pending) { tails.push(pending); },
  }).ok);
  coos.runUntilIdle(12);
  assert.equal(reads, 1);
  assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
  assert.deepEqual(tails, []);
  sys.destroy();
  sys.destroy();
  assert.deepEqual(tails, ["+$W00#b7"]);
});

for (const command of ["c", "s"]) {
  for (const recovers of [true, false]) {
    test(`TEST-DBG-32: first exit write throws, command=${command}, recovers=${recovers}`, () => {
      const sys = createSystem({ mode: "debug" });
      const { vsoc, coos, debugger: dbg } = sys;
      assert.ok(dbg && vsoc.load(valid).ok);
      assert.equal(vsoc.prepareExport("f"), null);
      if (command === "s") assert.equal(dbg.stepInstruction(), null);
      const input = [formatRspPacket(command)];
      const tails: string[] = [];
      const attempts: string[] = [];
      let output = "";
      assert.ok(dbg.attach(vsoc, {
        readChunk: () => input.shift() ?? null,
        write(data) {
          if (data.includes("W00")) {
            attempts.push(data);
            if (attempts.length === 1 || !recovers) throw new Error("exit write failed");
          }
          output += data;
        },
        close(pending) { tails.push(pending); },
      }).ok);
      coos.runUntilIdle(12);
      assert.deepEqual(vsoc.lastOutcome, { kind: "returned", values: [42] });
      // Continue sends the ACK separately. A final step writes it with the exit frame.
      const pending = command === "c" ? "$W00#b7" : "+$W00#b7";
      assert.deepEqual(attempts, [pending]);
      assert.equal(output, command === "c" ? "+" : "");
      sys.destroy();
      sys.destroy();
      assert.deepEqual(attempts, [pending, pending]);
      assert.deepEqual(tails, [recovers ? "" : pending]);
      assert.equal(output + tails[0], "+$W00#b7");
      assert.deepEqual(dbg.shutdownFailures, { write: !recovers, close: false });
      assert.equal(coos.state, "shutdown");
    });
  }
}

test("TEST-DBG-24: a local final step still needs an RSP exit reply at shutdown", () => {
  const sys = createSystem({ mode: "debug" });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  assert.ok(vsoc.load(valid).ok);
  assert.equal(vsoc.prepareExport("f"), null);
  assert.equal(dbg.stepInstruction(), null);
  assert.deepEqual(dbg.stepInstruction(), { kind: "returned", values: [42] });
  sys.destroy();
  assert.equal(stream.getOutput(), formatRspPacket("W00"));
});

test("TEST-VSOC-80 / TEST-VSOC-81: reset shuts down the old session before loading the selected boot image", () => {
  for (const image of [valid, nextEntry, badStart]) {
    let selected: Uint8Array = valid;
    let checkShutdown: (() => void) | undefined;
    const sys = createSystem({ mode: "debug", config: { maxGuestVms: 1 }, guestBoot: {
      entry: "f", load(runtime) {
        checkShutdown?.();
        return runtime.load(selected).ok;
      },
    } });
    const { vsoc: old, debugger: dbg, debuggerStream: stream } = sys;
    assert.ok(dbg && stream);
    assert.equal(old.reset(), false);
    assert.equal(stream.getOutput(), "");
    assert.equal(old.destroyed, false);
    sys.coos.runUntilIdle(12);
    assert.deepEqual(old.lastOutcome, { kind: "returned", values: [42] });
    checkShutdown = () => {
      assert.ok(old.destroyed);
      assert.equal(old.registeredModuleCount, 0);
      assert.equal(dbg.state, "terminated");
      assert.equal(stream.getOutput(), formatRspPacket("W00"));
    };
    selected = image;
    assert.equal(old.reset(), image !== badStart);
    assert.notEqual(sys.vsoc, old);
    assert.notEqual(sys.debugger, dbg);
    assert.notEqual(sys.debuggerStream, stream);
    assert.equal(sys.coos.state, "operational");
    if (image === badStart) {
      assert.ok(sys.vsoc.destroyed);
      assert.equal(sys.vsoc.registeredModuleCount, 0);
      assert.equal(sys.debugger!.state, "terminated");
    } else {
      sys.coos.runUntilIdle(12);
      assert.equal(sys.vsoc.registeredModuleCount, 1);
      assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [image === valid ? 42 : 7] });
    }
    sys.destroy();
    assert.equal(stream.getOutput(), formatRspPacket("W00"));
  }
});

test("TEST-VSOC-76: retained guest events share capacity with task IRQs without blocking their wakeup", () => {
  const sys = createSystem({ config: { interruptQueueCapacity: 3 } });
  const { vsoc, coos } = sys;
  assert.ok(vsoc.load(valid).ok);
  assert.equal(vsoc.callExport("missing").kind, "trap");
  const notify = (vectorId: number) => coos.notifyInterrupt({ vectorId, sourceId: 0, causeCode: 0, payload0: 0, payload1: 0 });
  assert.ok(notify(257));
  coos.runUntilIdle(5);
  assert.equal(coos.reschedulePending, false);
  const seen: number[] = [];
  assert.ok(coos.registerTask("wait", "runtime", () => {
    const event = coos.waitInterrupt(7);
    if (!event) return "blocked";
    seen.push(event.vectorId);
    return "done";
  }).ok);
  coos.runUntilIdle(5);
  assert.ok(notify(7));
  assert.ok(notify(258));
  assert.equal(notify(259), false);
  coos.runUntilIdle(10);
  assert.deepEqual(seen, [7]);
  assert.equal(coos.reschedulePending, false);
  assert.equal(vsoc.deliverFromCoos(coos), 0);
  assert.equal(coos.queuedInterrupts, 2);
  assert.equal(coos.interruptDrops, 1);
  assert.ok(notify(260)); // wrap the producer index
  assert.ok(vsoc.recover());
  vsoc.deliverFromCoos(coos);
  assert.equal(vsoc.currentExecContext!.last_interrupt_event?.vectorId, 260);
  assert.equal(vsoc.interruptDrops, 3); // no registered handler
  assert.equal(coos.queuedInterrupts, 0);
  assert.equal(seen.length + coos.interruptDrops + vsoc.interruptDrops, 5);
  sys.destroy();
});

test("TEST-VSOC-76: capacity one cannot silently absorb a second event across rounds", () => {
  const sys = createSystem({ config: { interruptQueueCapacity: 1 } });
  const { vsoc, coos } = sys;
  assert.ok(vsoc.load(valid).ok);
  const first = { vectorId: 256, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 };
  assert.ok(coos.notifyInterrupt(first));
  coos.runUntilIdle(5);
  assert.equal(coos.notifyInterrupt({ ...first, causeCode: 2 }), false);
  assert.equal(coos.interruptDrops, 1);
  assert.equal(coos.queuedInterrupts, 1);
  vsoc.deliverFromCoos(coos);
  assert.deepEqual(vsoc.currentExecContext!.last_interrupt_event, first);
  assert.equal(vsoc.interruptDrops, 1);
  assert.equal(coos.queuedInterrupts, 0);
  sys.destroy();
});

for (const mode of ["interpreter", "jit", "debug"] as const) {
  test(`TEST-VSOC-75: ${mode} stops on a handler trap and preserves the FIFO suffix`, () => {
    const sys = createSystem({ mode });
    const { vsoc, coos } = sys;
    const wasm = emitWasmModule({
      types: [
        { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
        { params: [], results: [VALTYPE_I32] },
      ],
      globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
      functions: [
        { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(1).op(OP.I32_ADD)
          .globalSet(0).op(OP.UNREACHABLE).bytes },
        { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(10).op(OP.I32_MUL)
          .localGet(2).op(OP.I32_ADD).globalSet(0).i32Const(VIRQ_RET_REJECT).bytes },
        { typeIndex: 1, locals: [], exportName: "read", body: new CodeBuilder().globalGet(0).bytes },
      ],
    });
    assert.ok(vsoc.load(wasm, 1).ok);
    const ctx = vsoc.currentExecContext!;
    assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 0, ctx.mod).ok);
    for (const causeCode of [1, 2, 3]) {
      coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode, payload0: 0, payload1: 0 });
    }
    assert.equal(vsoc.deliverFromCoos(coos), 1);
    const trap = vsoc.executionTrap;
    assert.ok(trap && trap.trapCode === TRAP_UNREACHABLE);
    assert.equal(ctx.trap_code, trap.trapCode);
    assert.equal(ctx.trap_reason, trap.reason);
    assert.equal(vsoc.callExport("read"), trap);
    assert.equal(vsoc.deliverFromCoos(coos), 0);
    assert.equal(coos.queuedInterrupts, 2);
    assert.equal(ctx.globals[0], 1);
    assert.ok(vsoc.recover());
    assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 1, ctx.mod).ok);
    assert.equal(vsoc.deliverFromCoos(coos), 2);
    assert.equal(vsoc.deliverFromCoos(coos), 0);
    assert.deepEqual(vsoc.callExport("read"), { kind: "returned", values: [123] });
    sys.destroy();
  });

  test(`TEST-VSOC-74: ${mode} keeps a published trap until explicit recovery`, () => {
    const sys = createSystem({ mode });
    const { vsoc } = sys;
    const wasm = emitWasmModule({
      types: [{ params: [], results: [] }],
      memory: { initialPages: 1 },
      functions: [
        { typeIndex: 0, locals: [], exportName: "fault", body: new CodeBuilder().op(OP.UNREACHABLE).bytes },
        { typeIndex: 0, locals: [], exportName: "write", body: new CodeBuilder().i32Const(0).i32Const(42).i32Store(0).bytes },
      ],
    });
    assert.ok(vsoc.load(wasm).ok);
    assert.ok(sys.runGuest("guest", "fault").ok);
    sys.coos.runUntilIdle(10);
    const trap = vsoc.lastOutcome;
    assert.ok(trap?.kind === "trap");
    const ctx = vsoc.currentExecContext!;
    const memory = vsoc.currentMemory!;
    const snapshot = () => [ctx.ip, ctx.runtime_flags, ctx.trap_code, ctx.trap_reason, ctx.operand_stack_pointer,
      ctx.call_stack_pointer, ctx.local_stack_pointer, vsoc.lastRecoveryStrategy, vsoc.registeredModuleCount];
    const before = snapshot();
    const event = { vectorId: 257, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
    assert.ok(sys.coos.notifyInterrupt(event));
    assert.equal(vsoc.deliverFromCoos({ deliverInterrupts() { throw new Error("must defer delivery"); } }), 0);
    if (sys.debugger && sys.debuggerStream) {
      assert.equal(sys.debugger.stepInstruction(), trap);
      for (const packet of ["s1234", "c1234"]) {
        sys.debuggerStream.clearOutput();
        sys.debuggerStream.pushInput(formatRspPacket(packet));
        assert.ok(sys.debugger.poll());
        assert.equal(sys.debuggerStream.getOutput(), "+" + formatRspPacket("E01"));
      }
    }
    for (const candidate of [valid, badStart]) {
      assert.equal(vsoc.prepareExport("write"), trap);
      assert.equal(vsoc.resume(), trap);
      assert.equal(vsoc.stepInstruction(), trap);
      assert.equal(vsoc.callExport("write"), trap);
      assert.equal(vsoc.callExport("missing"), trap);
      const load = vsoc.load(candidate);
      assert.ok(!load.ok && load.error.code === "guest_trapped");
      assert.equal(vsoc.registerModule("alias", ctx.mod), false);
      assert.deepEqual(sys.runGuest("guest", "write"), { ok: false, error: "guest_trapped" });
      assert.equal(vsoc.executionState, "trapped");
      assert.equal(vsoc.lastOutcome, trap);
      assert.equal(vsoc.currentExecContext, ctx);
      assert.equal(vsoc.currentMemory, memory);
      assert.equal(memory.rawBytes()[0], 0);
      assert.deepEqual(snapshot(), before);
    }
    assert.ok(vsoc.recover());
    vsoc.deliverFromCoos(sys.coos);
    assert.deepEqual(ctx.last_interrupt_event, event);
    assert.equal(vsoc.callExport("write").kind, "returned");
    assert.equal(memory.rawBytes()[0], 42);
    assert.ok(vsoc.load(valid).ok);
    sys.destroy();
  });

  for (const source of ["callee", "vIRQ"] as const) {
    test(`TEST-VSOC-82: ${mode} cannot resume an entry lost to a ${source} trap after recovery`, () => {
      const sys = createSystem({ mode, config: {
        loopBackedgeYieldThreshold: 1, jitHotThreshold: 1,
        features: { ...DEFAULT_SYSTEM_CONFIG.features, enableObservability: true },
      } });
      const { vsoc, coos, eventRing } = sys;
      assert.ok(eventRing);
      const voidSig = { params: [], results: [] };
      const lib = emitWasmModule({
        types: [voidSig],
        functions: [{ typeIndex: 0, locals: [], exportName: "fail", body: new CodeBuilder().op(OP.UNREACHABLE).bytes }],
      });
      const wasm = emitWasmModule({
        types: [voidSig, { params: [], results: [VALTYPE_I32] },
          { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
        imports: [{ module: "lib", name: "fail", kind: "func", typeIndex: 0 }],
        globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
        functions: [
          { typeIndex: 1, locals: [], exportName: "callee", body: new CodeBuilder().call(0)
            .i32Const(42).globalSet(0).globalGet(0).bytes },
          { typeIndex: 1, locals: [], exportName: "vIRQ", body: new CodeBuilder().loop()
            .globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0).globalGet(0).i32Const(2)
            .op(OP.I32_LT_U).brIf(0).end().globalGet(0).bytes },
          { typeIndex: 2, locals: [], body: new CodeBuilder().op(OP.UNREACHABLE).bytes },
          { typeIndex: 1, locals: [], exportName: "read", body: new CodeBuilder().globalGet(0).bytes },
        ],
      });
      assert.ok(vsoc.load(lib, 1, { moduleName: "lib" }).ok);
      assert.ok(vsoc.load(wasm).ok);
      const ctx = vsoc.currentExecContext;
      assert.ok(ctx);
      const checkStopped = () => {
        assert.equal(vsoc.executionState, "stopped");
        assert.equal(vsoc.activeExportId, undefined);
        const previous = vsoc.lastOutcome;
        const snapshot = () => [ctx.ip, ctx.rel, ctx.operand_stack_pointer, ctx.runtime_flags, ctx.globals[0],
          vsoc.lastRecoveryStrategy, eventRing.pendingCount, eventRing.droppedCount];
        const before = snapshot();
        for (const request of ["resume", "stepInstruction"] as const) {
          const rejected = vsoc[request]();
          assert.ok(rejected?.kind === "trap" && rejected.trapCode === TRAP_UNSUPPORTED);
          assert.equal(vsoc.executionState, "stopped");
          assert.equal(vsoc.activeExportId, undefined);
          assert.equal(vsoc.lastOutcome, previous);
          assert.deepEqual(snapshot(), before);
        }
      };
      checkStopped();
      const prepared = vsoc.prepareExport(source);
      const entry = vsoc.activeExportId;
      assert.ok(entry);
      const outcome = prepared ?? vsoc.resume();
      if (source === "vIRQ") {
        assert.ok(vsoc.virq.registerPending(VIRQ_NODE_ROOT, 3, ctx.mod).ok);
        assert.equal(outcome.kind, "yield");
        assert.ok(coos.notifyInterrupt({ vectorId: VIRQ_DEVICE_BASE, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 }));
        assert.equal(vsoc.deliverFromCoos(coos), 1);
      } else {
        assert.equal(outcome.kind, "trap");
      }
      const trap = vsoc.executionTrap;
      assert.ok(trap && trap.trapCode === TRAP_UNREACHABLE);
      assert.equal(vsoc.activeExportId, undefined);
      assert.equal(vsoc.stepInstruction(), trap);
      assert.equal(vsoc.resume(), trap);
      assert.ok(vsoc.recover());
      assert.equal(vsoc.lastOutcome, null);
      checkStopped();
      assert.equal(vsoc.prepareExport("read"), null);
      assert.ok(vsoc.activeExportId && vsoc.activeExportId !== entry);
      assert.deepEqual(vsoc.resume(), { kind: "returned", values: [source === "callee" ? 0 : 1] });
      checkStopped();
      sys.destroy();
    });
  }

  for (const bad of [badStart, valid.slice(0, 5)]) {
    test(`prepare: ${mode} rejects ${bad === badStart ? "start trap" : "truncated replacement"} and recovers`, () => {
      const sys = createSystem({ mode });
      const { vsoc } = sys;
      const error = bad === badStart ? WebAssembly.RuntimeError : WebAssembly.CompileError;
      assert.throws(() => new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bad))), error);
      assert.equal(vsoc.load(bad).ok, false);
      assert.equal(vsoc.executionState, "trapped");
      assert.equal(vsoc.executionTrap, null);
      assert.deepEqual(sys.runGuest("guest", "f"), { ok: false, error: "guest_trapped" });
      assert.equal(vsoc.recover(), false);
      assert.equal(vsoc.callExport("f").kind, "trap");
      assert.equal(vsoc.currentExecContext, null);
      assert.equal(vsoc.currentMemory, null);
      assert.equal(vsoc.resume().kind, "trap");
      assert.equal(vsoc.stepInstruction()?.kind, "trap");
      assert.ok(vsoc.load(valid).ok);
      const previous = vsoc.currentExecContext;
      const event = { vectorId: 257, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
      assert.ok(vsoc.virq.register(257, 0));
      assert.ok(sys.coos.notifyInterrupt(event));
      assert.equal(vsoc.load(bad).ok, false);
      assert.ok(vsoc.currentExecContext === previous);
      assert.equal(vsoc.virq.resolveHandler(event), 0);
      vsoc.deliverFromCoos(sys.coos);
      assert.deepEqual(vsoc.currentExecContext!.last_interrupt_event, event);
      assert.deepEqual(vsoc.callExport("f"), { kind: "returned", values: [42] });
    });
  }
}

test("IPC reply: invalid suffix preserves ownership and mapping and pending status until retry", () => {
  const { coos, ipc, memory, vsoc } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
  const client = coos.registerTask("client", "runtime", () => "yield");
  const server = coos.registerTask("uart", "hal_uart", () => "yield", undefined, "fireball://hal/uart/0");
  assert.ok(client.ok && server.ok);
  const a = client.value, b = server.value;
  assert.ok(vsoc.load(valid, a).ok);
  const ram = vsoc.currentMemory!;
  const block = coos.runAsTask(a, () => memory.allocateShared(64));
  const other = coos.runAsTask(a, () => memory.allocateShared(64));
  assert.ok(block.ok && other.ok);
  const handle = block.value.handle;
  const base = 0xe0000000;
  assert.ok(ram.storeU8(base, 17, a).ok);
  const entry = { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle };
  assert.ok(coos.runAsTask(a, () => ipc.sendMessage(3, [entry])).ok);
  assert.equal(memory.readSharedOwner(handle), FB_TASK_ID_FLIGHT);
  assert.equal(ram.loadU8(base, a).ok, false);
  const recv = coos.runAsTask(b, () => ipc.receiveMessage(3));
  assert.ok(recv.ok);
  const msg = recv.value;
  const receivedEntry = coos.runAsTask(b, () => msg.entries.at(0));
  assert.deepEqual(ram.loadU8(base, b), { ok: true, value: 17 });
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2, value: other.value.handle }));
  const reply = () => coos.runAsTask(b, () => ipc.replyMessage(msg, 0));
  assert.equal(reply(), "err_invalid_ownership");
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(memory.readSharedOwner(other.value.handle), a);
  assert.ok(ram.storeU8(base, 23, b).ok);
  coos.runAsTask(b, () => msg.entries.pop());
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2 }));
  assert.equal(reply(), "err_invalid_ownership");
  assert.equal(memory.readSharedOwner(handle), b);
  coos.runAsTask(b, () => msg.entries.pop());
  const extra = coos.runAsTask(b, () => memory.allocateShared(64));
  assert.ok(extra.ok);
  coos.runAsTask(b, () => msg.entries.push({ ...receivedEntry, keyId: 2, value: extra.value.handle }));
  const additions = Array.from({ length: 7 }, (_, i) => ({ typeScope: 1, keyId: 3 + i, value: 42 }));
  assert.equal(coos.runAsTask(b, () => ipc.replyMessage(msg, 0, additions)), "err_message_too_large");
  assert.equal(memory.readSharedOwner(handle), b);
  assert.equal(memory.readSharedOwner(extra.value.handle), b);
  assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
  assert.equal(coos.runAsTask(b, () => msg.entries.length), 2);
  assert.equal(coos.runAsTask(b, () => ipc.replyMessage(msg, 0, additions.slice(1))), "success");
  assert.equal(coos.runAsTask(a, () => msg.entries.length), 8);
  assert.equal(memory.readSharedOwner(extra.value.handle), a);
  assert.equal(msg.responseCode, 0);
  assert.equal(memory.readSharedOwner(handle), a);
  assert.equal(ram.loadU8(base, b).ok, false);
  assert.deepEqual(ram.loadU8(base, a), { ok: true, value: 23 });
});

test("service harness: failed prepare is dropped once, peer guest stays callable", () => {
  const svc = new SystemService("loader");
  const peer = createSystem().vsoc;
  const guest = createSystem().vsoc;
  assert.ok(svc.start().ok && peer.load(valid).ok);
  const attempts: number[] = [];
  const submit = (id: number, bytes: Uint8Array) => svc.handleRequest(id, () => {
    attempts.push(id);
    return guest.load(bytes).ok ? { ok: true, value: id } : { ok: false, error: "faulted" };
  });
  assert.equal(submit(1, badStart).ok, false);
  assert.equal(submit(2, valid).ok, false);
  assert.deepEqual(peer.callExport("f"), { kind: "returned", values: [42] });
  assert.equal(svc.restart(), 1);
  assert.equal(svc.restart(), null);
  assert.ok(submit(3, valid).ok);
  assert.deepEqual(attempts, [1, 3]);
});

const writeLoop = emitWasmModule({
  types: [
    { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
    { params: [VALTYPE_I32], results: [VALTYPE_I32] },
  ],
  imports: [{ module: "wasi_snapshot_preview1", name: "fd_write", kind: "func", typeIndex: 0 }],
  memory: { initialPages: 1 },
  functions: [{ typeIndex: 1, locals: [], exportName: "run", body: new CodeBuilder()
    .loop().i32Const(1).localGet(0).i32Const(1).i32Const(16).call(0)
    .op(OP.I32_EQZ).localGet(0).op(OP.I32_EQZ).op(OP.I32_AND)
    .i32Const(8).localSet(0).brIf(0).end()
    .i32Const(16).op(OP.I32_LOAD).raw([2, 0]).bytes }],
});

test("manual COOS to vSoC handoff at yield preserves queue order and WASI output", () => {
  const { coos, vsoc, hal, printk } = createSystem({
    config: { loopBackedgeYieldThreshold: 1, interruptQueueCapacity: 2 },
  });
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  assert.ok(vsoc.load(writeLoop, actor.value).ok);
  const ram = vsoc.currentMemory!;
  ram.rawBytes().set([24, 0, 0, 0, 1, 0, 0, 0, 25, 0, 0, 0, 2, 0, 0, 0]);
  ram.rawBytes().set([65, 66, 67], 24);
  const events = [1, 2].map((i) => ({ vectorId: VIRQ_DEVICE_BASE + i, sourceId: i, causeCode: 3, payload0: 4, payload1: 5 }));
  assert.ok(vsoc.virq.register(VIRQ_DEVICE_BASE, 7));
  assert.ok(vsoc.virq.register(VIRQ_DEVICE_BASE + 1, 8));
  for (const event of events) assert.ok(coos.notifyInterrupt({ ...event }));
  const rejected = { vectorId: VIRQ_DEVICE_BASE + 3, sourceId: 3, causeCode: 3, payload0: 4, payload1: 5 };
  assert.equal(coos.notifyInterrupt(rejected), false);
  assert.equal(printk.byteRecords.length, 1);
  assert.equal(
    printk.decodedLines[0],
    `[WARN] COOS: irq queue overflow dropped (vector=${rejected.vectorId}, dropped_total=1)\n`,
  );
  assert.equal(coos.queuedInterrupts, 2);
  assert.equal(coos.runAsTask(actor.value, () => vsoc.callExport("run", [0])).kind, "yield");
  assert.equal(hal.getStdoutText(), "A");
  const stopped = vsoc.lastOutcome;
  assert.equal(vsoc.load(badStart).ok, false);
  assert.equal(vsoc.lastOutcome, stopped);
  assert.ok(vsoc.currentMemory === ram);
  const delivered: typeof events = [];
  coos.deliverInterrupts(event => { delivered.push(event); return true; });
  assert.deepEqual(delivered, events);
  assert.deepEqual(delivered.map((event) => vsoc.virq.resolveHandler(event)), [8, 7]);
  assert.equal(coos.queuedInterrupts, 0);
  assert.deepEqual(coos.runAsTask(actor.value, () => vsoc.resume()), { kind: "returned", values: [2] });
  assert.equal(hal.getStdoutText(), "ABC");
});

test("observability: failed start records a trap but publishes no module", () => {
  const { vsoc, eventRing } = createSystem({
    config: { features: { enableObservability: true, enableProfiler: false, enableDebugger: false, enableJit: false } },
  });
  assert.ok(eventRing);
  assert.equal(vsoc.load(badStart).ok, false);
  assert.equal(vsoc.lastOutcome?.kind, "trap");
  assert.ok(vsoc.load(valid).ok);
  assert.equal(vsoc.lastOutcome, null);
  const batch = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(eventRing.exportBatch(1, batch).status, EVENT_EXPORT_OK);
  const view = new DataView(batch.buffer);
  const events: number[] = [];
  for (let offset = EVENT_HEADER_BYTES; offset < batch.length; offset += EVENT_RECORD_BYTES) {
    events.push(view.getUint16(offset, true));
  }
  assert.deepEqual(events.filter((id) => id === EVENT_KIND_TRAP || id === EVENT_KIND_MODULE_LOADED),
    [EVENT_KIND_TRAP, EVENT_KIND_MODULE_LOADED]);
});

test("WASI invalid first iovec leaves output and count intact and releases the only HAL buffer", () => {
  const { coos, vsoc, hal } = createSystem({ config: { maxHalBuffers: 1 } });
  const actor = coos.registerTask("io", "runtime", () => "yield");
  assert.ok(actor.ok);
  assert.ok(vsoc.load(writeLoop, actor.value).ok);
  const bytes = vsoc.currentMemory!.rawBytes();
  bytes.set([255, 255, 0, 0, 2, 0, 0, 0], 8);
  bytes[16] = 99;
  assert.deepEqual(coos.runAsTask(actor.value, () => vsoc.callExport("run", [8])), { kind: "returned", values: [99] });
  assert.equal(hal.getStdoutText(), "");
  bytes.set([24, 0, 0, 0], 8);
  bytes.set([79, 75], 24);
  assert.deepEqual(coos.runAsTask(actor.value, () => vsoc.callExport("run", [8])), { kind: "returned", values: [2] });
  assert.equal(hal.getStdoutText(), "OK");
});

// Same module as badStart, but the start body contains nop instead of unreachable.
const goodStart = Buffer.from("0061736d010000000104016000000303020000070501016600010801000a08020300010b02000b", "hex");

for (const ring of [false, true]) {
  for (const success of [false, true]) {
    test(`TEST-PROF-09: separate start from open guest frame, ring=${ring} success=${success}`, () => {
      const logs: ProfileLogRecord[] = [];
      const { vsoc, eventRing } = createSystem({
        logger: { logEvent: (_, eventId, functionId, callId, tick32) =>
          logs.push({ eventId, functionId, callId, tick32 }) },
        config: { features: {
          enableJit: false, enableDebugger: false, enableProfiler: true, enableObservability: ring,
        } },
      });
      assert.ok(vsoc.load(valid).ok);
      assert.equal(vsoc.prepareExport("f"), null);
      assert.equal(vsoc.load(success ? goodStart : badStart).ok, success);
      if (success) {
        assert.deepEqual(vsoc.callExport("f"), { kind: "returned", values: [] });
      } else {
        assert.deepEqual(vsoc.resume(), { kind: "returned", values: [42] });
      }
      const profile = aggregateProfileRecords(logs);
      assert.equal(profile.edgeCounts.size, 0, "no recursion or parent across guests");
      assert.equal(profile.unmatchedExits, 0);
      assert.equal(profile.functions.view().find(0)?.calls, 1);
      const expected = [[PROF_LOG_FUNCTION_ENTER, 0, 1], [PROF_LOG_FUNCTION_EXIT, 0, 1]];
      const publishedId = DEFAULT_SYSTEM_CONFIG.maxFunctions + 1;
      if (success) expected.push([PROF_LOG_FUNCTION_ENTER, publishedId, 2], [PROF_LOG_FUNCTION_EXIT, publishedId, 2]);
      assert.deepEqual(logs.map(r => [r.eventId, r.functionId, r.callId]), expected);
      if (!ring) return assert.equal(eventRing, null);
      assert.ok(eventRing);
      const out = new Uint8Array(EVENT_HEADER_BYTES + eventRing.pendingCount * EVENT_RECORD_BYTES);
      assert.equal(eventRing.exportBatch(1, out).status, EVENT_EXPORT_OK);
      const view = new DataView(out.buffer);
      const candidate: number[] = [], published: number[] = [];
      for (let i = EVENT_HEADER_BYTES; i < out.length; i += EVENT_RECORD_BYTES) {
        const target = view.getUint32(i + 4, true) === 0xffffffff ? candidate : published;
        const kind = view.getUint16(i, true);
        if (target === published && kind === EVENT_KIND_FUNCTION_EXIT && published.length === 2) {
          assert.equal(view.getUint32(i + 20, true), success ? 0xffffffff : 0);
        }
        target.push(kind);
      }
      const enter = EVENT_KIND_FUNCTION_ENTER, exit = EVENT_KIND_FUNCTION_EXIT, load = EVENT_KIND_MODULE_LOADED;
      assert.deepEqual(candidate, success ? [enter, exit] : [enter, EVENT_KIND_TRAP, exit]);
      assert.deepEqual(published, success ? [load, enter, exit, load, enter, exit] : [load, enter, exit]);
    });
  }
}

test("TEST-PROF-09: failed replacement preserves genuine parent edges and the exact resumed trace", () => {
  const nested = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().op(OP.NOP).bytes },
      { typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().call(0).bytes },
    ],
  });
  function trace(replace: boolean) {
    const logs: ProfileLogRecord[] = [];
    const { vsoc } = createSystem({
      logger: { logEvent: (_, eventId, functionId, callId, tick32) =>
        logs.push({ eventId, functionId, callId, tick32 }) },
      config: { features: {
        enableJit: false, enableDebugger: false, enableProfiler: true, enableObservability: true,
      } },
    });
    assert.ok(vsoc.load(nested).ok);
    assert.equal(vsoc.prepareExport("run"), null);
    assert.equal(vsoc.stepInstruction(), null);
    assert.deepEqual(logs.map(r => r.functionId), [1, 0]);
    if (replace) assert.equal(vsoc.load(badStart).ok, false);
    assert.equal(vsoc.resume().kind, "returned");
    const report = aggregateProfileRecords(logs);
    assert.equal(report.edgeCounts.size, 1);
    assert.equal(report.edgeCounts.view().find(1 << 16), 1);
    assert.equal(report.unmatchedExits, 0);
    return logs.map(r => [r.eventId, r.functionId, r.callId]);
  }
  assert.deepEqual(trace(true), trace(false));
});

test("COOS runGuest: WASI stdin and stdout share slot zero and release it between calls", () => {
  const sys = createSystem({ config: { maxHalBuffers: 1 } });
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
    ],
    imports: [
      { module: "wasi_snapshot_preview1", name: "fd_read", kind: "func", typeIndex: 0 },
      { module: "wasi_snapshot_preview1", name: "fd_write", kind: "func", typeIndex: 0 },
    ],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 1, locals: [], exportName: "echo", body: new CodeBuilder()
      .i32Const(0).i32Const(0).i32Const(1).i32Const(16).call(0)
      .i32Const(1).i32Const(0).i32Const(1).i32Const(20).call(1).op(OP.I32_OR).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  const mem = sys.vsoc.currentMemory!;
  mem.rawBytes().set([32, 0, 0, 0, 2, 0, 0, 0]);
  sys.hal.setStdin(Uint8Array.of(79, 75));
  const run = sys.runGuest("echo", "echo");
  assert.ok(run.ok);
  sys.coos.runUntilIdle(10);
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0] });
  assert.equal(sys.hal.getStdoutText(), "OK");
  assert.deepEqual(mem.loadU32(0xd000_0000, run.value), { ok: false, error: "unregistered_page" });
  sys.destroy();
});

test("TEST-INT-103: a WASI guest seeks, reads, writes and closes host-lent config.ini", () => {
  const config = new TextEncoder().encode("key=ABCD");
  const sys = createSystem({ wasiFiles: [{ bytes: config, access: "read-write" }] });
  const wasm = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I64, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
    ],
    imports: ["fd_seek", "fd_read", "fd_write", "fd_close"].map((name, i) => ({
      module: "wasi_snapshot_preview1", name, kind: "func" as const, typeIndex: [0, 1, 1, 2][i]!,
    })),
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 3, locals: [], exportName: "edit", body: new CodeBuilder()
      .i32Const(3).i64Const(4n).i32Const(0).i32Const(32).call(0)
      .i32Const(3).i32Const(0).i32Const(2).i32Const(40).call(1).op(OP.I32_OR)
      .i32Const(3).i64Const(-1n).i32Const(1).i32Const(48).call(0).op(OP.I32_OR)
      .i32Const(3).i32Const(16).i32Const(1).i32Const(56).call(2).op(OP.I32_OR)
      .i32Const(3).i64Const(-2n).i32Const(2).i32Const(64).call(0).op(OP.I32_OR)
      .i32Const(3).i32Const(24).i32Const(1).i32Const(72).call(1).op(OP.I32_OR)
      .i32Const(3).call(3).op(OP.I32_OR).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  const mem = sys.vsoc.currentMemory!;
  const ram = mem.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  [80, 1, 84, 1, 88, 2, 92, 4].forEach((word, i) => view.setUint32(4 * i, word, true));
  ram.set([88, 89], 88);
  assert.ok(sys.runGuest("edit", "edit").ok);
  sys.coos.runUntilIdle(12);
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0] });
  assert.deepEqual([32, 48, 64].map(p => view.getBigUint64(p, true)), [4n, 5n, 6n]);
  assert.deepEqual([40, 56, 72].map(p => view.getUint32(p, true)), [2, 2, 2]);
  assert.deepEqual([ram[80], ram[84], ram[92], ram[93]], [65, 66, 89, 68]);
  assert.equal(new TextDecoder().decode(config), "key=AXYD");
  assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call", [0x82, 3], mem, 1),
    { ok: true, value: { kind: "ok", value: 8 } });
  sys.destroy();
});

test("TEST-INT-103: WASI positioned I/O leaves the sequential cursor unchanged", () => {
  const bytes = new TextEncoder().encode("key=ABCD");
  const sys = createSystem({ wasiFiles: [{ bytes, access: "read-write" }] });
  const i = VALTYPE_I32, l = VALTYPE_I64;
  const wasm = emitWasmModule({
    types: ([[i,l,i,i], [i,i], [i,i,i,l,i], [i,i,i,i], []] as const).map(params => ({ params, results: [i] })),
    imports: ["fd_seek", "fd_tell", "fd_pread", "fd_pwrite", "fd_read"].map((name, index) => ({
      module: "wasi_snapshot_preview1", name, kind: "func" as const, typeIndex: [0,1,2,2,3][index]!,
    })),
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 4, locals: [], exportName: "edit", body: new CodeBuilder()
      .i32Const(3).i64Const(2n).i32Const(0).i32Const(32).call(0)
      .i32Const(3).i32Const(0).i32Const(2).i64Const(4n).i32Const(40).call(2).op(OP.I32_OR)
      .i32Const(3).i32Const(48).call(1).op(OP.I32_OR)
      .i32Const(3).i32Const(0).i32Const(2).i64Const(5n).i32Const(56).call(3).op(OP.I32_OR)
      .i32Const(3).i32Const(64).call(1).op(OP.I32_OR)
      .i32Const(3).i32Const(16).i32Const(1).i32Const(72).call(4).op(OP.I32_OR)
      .i32Const(3).i32Const(80).call(1).op(OP.I32_OR).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  const ram = sys.vsoc.currentMemory!.rawBytes();
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  [96,2,100,2,104,1].forEach((x, j) => view.setUint32(j * 4, x, true));
  ram.fill(0xff, 32, 88);
  assert.ok(sys.runGuest("edit", "edit").ok);
  sys.coos.runUntilIdle(15);
  assert.deepEqual(sys.vsoc.lastOutcome, { kind: "returned", values: [0] });
  assert.deepEqual([32,48,64,80].map(p => view.getBigUint64(p, true)), [2n,2n,2n,3n]);
  assert.deepEqual([40,56,72].map(p => view.getUint32(p, true)), [4,3,1]);
  assert.deepEqual([ram[96], ram[97], ram[100], ram[101], ram[104]], [65,66,67,68,121]);
  assert.equal(new TextDecoder().decode(bytes), "key=AABC");
  sys.destroy();
});

test("TEST-DBG-35: check edited PC and SP before consuming drop/select in root and child", () => {
  for (const edit of ["P0", "P1", "G"] as const) {
    const sys = createSystem({ mode: "debug" });
    const { vsoc } = sys;
    const types = [{ params: [], results: [] }];
    const body = new CodeBuilder().i64Const(11n);
    if (edit !== "P0") body.i64Const(22n).i32Const(0).op(OP.SELECT);
    body.op(OP.DROP);
    const wasm = emitWasmModule({ types, functions: [{ typeIndex: 0, locals: [], exportName: "run", body: body.bytes }] });
    assert.ok(vsoc.load(wasm, 1, { moduleName: "leaf" }).ok);
    if (edit === "G") {
      const main = emitWasmModule({ types, imports: [{ module: "leaf", name: "run", kind: "func", typeIndex: 0 }],
        functions: [{ typeIndex: 0, locals: [], exportName: "run",
          body: new CodeBuilder().i32Const(42).call(0).op(OP.DROP).bytes }] });
      assert.ok(vsoc.load(main, 1, { moduleName: "main" }).ok);
    }
    assert.equal(vsoc.prepareExport("run"), null);
    const send = rspSender(sys);
    send("?");
    const root = vsoc.currentExecContext!;
    if (edit === "G") { send("s"); send("s"); }
    const ctx = edit === "G" ? root.suspendedChild! : root;
    assert.ok(ctx);
    if (edit === "P0") send("P0=05000000", "OK");
    else {
      for (let i = 0; i < 3; i++) send("s");
      send(edit === "P1" ? "P1=04000000" : "G" + registers(ctx.ip, 4, 0, 9), "OK");
    }
    const { ip, rel, operand_stack_pointer: sp } = ctx;
    const words = ctx.operandStackWords.slice();
    const out = vsoc.stepInstruction();
    assert.ok(out?.kind === "trap");
    assert.equal(out.reason, `Stack underflow at pc ${ip}`);
    assert.deepEqual([ctx.ip, ctx.rel, ctx.operand_stack_pointer], [ip, rel, sp]);
    assert.deepEqual(ctx.operandStackWords, words);
    sys.destroy();
  }
});

for (const maxGlobals of [4096, 4097]) test(`TEST-DBG-36: global.set checks edited SP (limit ${maxGlobals})`, () => {
  const sys = createSystem({ mode: "debug", config: { maxGlobals } });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    globals: [{ valType: VALTYPE_I64, mutable: true, initValue: 7n }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i64Const(0x1122334455667788n).globalSet(0).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.prepareExport("run"), null);
  const send = rspSender(sys);
  send("?");
  send("s");
  send("P1=01000000", "OK");
  const ctx = sys.vsoc.currentExecContext!;
  const { ip, rel, operand_stack_pointer: sp } = ctx;
  assert.deepEqual([...ctx.currentFuncBody.annotationPool.slice(rel)], maxGlobals === 4096 ? [0xa0, 0] : [0xa0, 0, 0]);
  const words = ctx.operandStackWords.slice();
  const out = sys.vsoc.stepInstruction();
  assert.ok(out?.kind === "trap");
  assert.equal(out.reason, `Stack underflow at pc ${ip}`);
  assert.deepEqual([ctx.ip, ctx.rel, ctx.operand_stack_pointer], [ip, rel, sp]);
  assert.deepEqual(ctx.operandStackWords, words);
  assert.deepEqual(ctx.globals, [7n]);
  sys.destroy();
});

test("TEST-INTP-78 / TEST-WASM-15: reject an imported target before the host callback", () => {
  const signature = { params: [], results: [VALTYPE_I64] } as const;
  const wasm = emitWasmModule({
    types: [signature, { params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "test", name: "probe", kind: "func", typeIndex: 0 }],
    table: { funcIndices: [0] },
    functions: ["match", "mismatch"].map((exportName, typeIndex) => ({
      typeIndex, exportName, locals: [], body: new CodeBuilder().i32Const(0).callIndirect(typeIndex).bytes,
    })),
  });
  for (const enableRpn of [false, true]) {
    const sys = createSystem({ mode: "interpreter", enableRpn });
    let calls = 0;
    sys.hostCalls.register("test", "probe", () => {
      calls++;
      return { kind: "ok", value: 42 };
    }, signature);
    assert.ok(sys.vsoc.load(wasm).ok);
    const fault = sys.vsoc.callExport("mismatch");
    assert.ok(fault.kind === "trap");
    assert.equal(fault.trapCode, TRAP_INDIRECT_TYPE);
    assert.equal(fault.trapCode, 10);
    assert.equal(calls, 0);
    sys.coos.runUntilIdle();
    const diagnostics = sys.printk.byteRecords
      .map(r => new DataView(r.buffer, r.byteOffset, r.byteLength))
      .filter(r => (r.getUint32(0, true) >>> 8) === 0x0308);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]!.getUint8(0), 3);
    assert.equal(diagnostics[0]!.getUint32(4, true), fault.pc);
    assert.ok(sys.vsoc.recover());
    assert.deepEqual(sys.vsoc.callExport("match"), { kind: "returned", values: [42n] });
    assert.equal(calls, 1);
    sys.destroy();
  }
});

test("TEST-INTP-78 / TEST-WASM-15: rejected signatures leave the target global untouched", () => {
  const i32 = VALTYPE_I32;
  const i64 = VALTYPE_I64;
  for (const [params, results, args] of [
    [[], [i64], []], [[], [], []], [[VALTYPE_F32], [i32], [7]],
    [[i64], [i32], [7n]], [[i32, i32], [i32], [7, 8]],
  ] as const) {
    const target = new CodeBuilder().i32Const(1).globalSet(0);
    if (results[0] === i64) target.i64Const(42n);
    if (results[0] === i32) target.i32Const(42);
    const caller = new CodeBuilder();
    if (params.length) caller.i32Const(7);
    const wasm = emitWasmModule({
      types: [{ params, results }, { params: params.length ? [i32] : [], results: [i32] },
        { params: [], results: [i32] }],
      globals: [{ valType: i32, mutable: true, initValue: 0 }],
      table: { funcIndices: [0] },
      functions: [
        { typeIndex: 0, locals: [], exportName: "target", body: target.bytes },
        { typeIndex: 2, locals: [], exportName: "run", body: caller.i32Const(0).callIndirect(1).bytes },
      ],
    });
    const sys = createSystem({ mode: "interpreter" });
    assert.ok(sys.vsoc.load(wasm).ok);
    const ctx = sys.vsoc.currentExecContext!;
    const fault = sys.vsoc.callExport("run");
    assert.ok(fault.kind === "trap" && fault.trapCode === TRAP_INDIRECT_TYPE);
    assert.equal(ctx.globals[0], 0);
    assert.ok(sys.vsoc.recover());
    assert.equal(sys.vsoc.callExport("target", [...args]).kind, "returned");
    assert.equal(ctx.globals[0], 1);
    sys.destroy();
  }
});

test("TEST-DBG-26: oversized started frame emits NAK and oversized noise stays silent", () => {
  const sys = createSystem({ mode: "debug", config: { debugPacketSize: 16 } });
  const { vsoc, debugger: dbg, debuggerStream: stream } = sys;
  assert.ok(dbg && stream);
  assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } })).ok);
  stream.pushInput("A".repeat(33));
  assert.equal(dbg.poll(), false);
  assert.equal(stream.getOutput(), "");
  stream.pushInput("$" + "A".repeat(32));
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "-");
  stream.clearOutput();
  stream.pushInput("$?#3f");
  assert.ok(dbg.poll());
  assert.equal(stream.getOutput(), "+" + formatRspPacket("T05thread:01;"));
  sys.destroy();
});

test("TEST-DBG-33: RSP rejects PC modification, step, and continue while trapped", () => {
  const sys = createSystem({ mode: "debug" });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run",
      body: new CodeBuilder().i32Const(1).op(OP.DROP).op(OP.UNREACHABLE).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  const trap = sys.vsoc.callExport("run");
  assert.ok(trap.kind === "trap" && trap.trapCode === TRAP_UNREACHABLE);
  const ctx = sys.vsoc.currentExecContext!;
  const faultPc = ctx.fault!.pc;
  assert.equal(faultPc, 6);
  const send = rspSender(sys);
  send("p0", "06000000");
  for (const command of ["P0=03000000", "G" + registers(3), "s", "c"]) {
    send(command, "E01");
    assert.equal(ctx.ip, faultPc);
    assert.equal(ctx.fault?.pc, faultPc);
    assert.ok(sys.vsoc.executionTrap);
  }
  send("P0=06000000", "OK");
  assert.ok(sys.vsoc.recover());
  assert.equal(sys.vsoc.executionTrap, null);
  sys.destroy();
});

test("TEST-DBG-34: syncRelFromIp and P0 safely reject on a re-exported host function activation", () => {
  const sys = createSystem({ mode: "debug" });
  assert.ok(sys.vsoc.load(yieldAndReturn).ok);
  assert.equal(sys.vsoc.prepareExport("y")?.kind, "yield");
  const leaf = activeLeaf(sys.vsoc.currentExecContext!);
  assert.equal(leaf.func_index, 0);
  assert.equal(leaf.syncRelFromIp(3), false);
  rspSender(sys)("P0=03000000", "E01");
  assert.deepEqual(sys.vsoc.resume(), { kind: "returned", values: [0] });
  sys.destroy();
});
