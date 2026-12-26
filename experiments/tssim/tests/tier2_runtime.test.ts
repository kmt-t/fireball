import assert from "node:assert/strict";
import test from "node:test";
import { WasmTable } from "../src/tier2_runtime/execution_context.ts";
import { createSystem } from "../src/composition/create_system.ts";
import type { IpcMessage } from "../src/tier1_interface/ipc.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { JIT_REF_UNOBSERVED } from "../src/tier2_runtime/plugin.ts";
import {
  ERRNO_ACCES,
  ERRNO_BUSY,
  ERRNO_CANCELED,
  ERRNO_FAULT,
  ERRNO_INVAL,
  ERRNO_MSGSIZE,
  ERRNO_NOSYS,
  ERRNO_SUCCESS,
  IPC_LOOKUP,
  IPC_RECV,
  IPC_REPLY,
  IPC_SEND,
  MMIO_BULK_READ,
  MMIO_BULK_WRITE,
  MMIO_READ32,
  MMIO_READ8,
  MMIO_WRITE32,
  MMIO_WRITE8,
  SYS_HALT,
  SYS_RESET,
  SYS_YIELD,
  WASI_RANDOM_GET,
} from "../src/tier2_runtime/syscall.ts";
import { LinearMemory, formatShmVmmioHandle, parseShmVmmioHandle } from "../src/tier2_runtime/vmmio.ts";
import { getFunction, getGlobal, getSection, loadWasmModule, type ParseEvent } from "../src/tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_F32, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { createFireballCallWrappers, generateRawCoreWasmBindings } from "../src/tier3_platform/libfireball.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function mustOk<T, E>(res: Result<T, E>): T {
  assert.ok(res.ok);
  return res.value;
}

test("WasmInterpreter executes 0xFC saturating trunc, memory.copy, and memory.fill accurately", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_F32], results: [VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
    ],
    memory: { initialPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "sat",
        body: new CodeBuilder().localGet(0).truncSatF32S().bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "bulk",
        body: new CodeBuilder()
          .i32Const(0)
          .i32Const(0x41)
          .i32Const(4)
          .memoryFill()
          .i32Const(2)
          .i32Const(0)
          .i32Const(4)
          .memoryCopy()
          .i32Const(5)
          .op(OP.I32_LOAD8_U)
          .raw([0x00, 0x00])
          .bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(mod).ok);
  assert.deepEqual(sys.vsoc.callExport("sat", [Number.NaN]), { kind: "returned", values: [0] });
  assert.deepEqual(sys.vsoc.callExport("sat", [1e20]), { kind: "returned", values: [2147483647] });
  assert.deepEqual(sys.vsoc.callExport("sat", [-1e20]), { kind: "returned", values: [-2147483648] });
  assert.deepEqual(sys.vsoc.callExport("bulk", []), { kind: "returned", values: [0x41] });
});

test("VmmioSpace enforces guest RAM bounds, MMIO trap-and-emulate, and SHM ownership", () => {
  const sys = createSystem({ mode: "interpreter" });
  const mod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [VALTYPE_I32, VALTYPE_I32], results: [] },
    ],
    memory: { initialPages: 1, maxPages: 1 },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "ld",
        body: new CodeBuilder().localGet(0).i32Load(0).bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "st",
        body: new CodeBuilder().localGet(0).localGet(1).i32Store(0).bytes,
      },
    ],
  });

  const taskA = sys.coos.registerTask("a", "runtime", () => "yield");
  const taskB = sys.coos.registerTask("b", "runtime", () => "yield");
  assert.ok(taskA.ok && taskB.ok);

  assert.ok(sys.vsoc.load(mod, taskA.value).ok);
  const mem = sys.vsoc.currentMemory!;

  // OOB RAM access traps immediately
  const oob = sys.vsoc.callExport("ld", [65536]);
  assert.equal(oob.kind, "trap");

  // Authorized Stage 2 static device region (FC=12, 0xC000_0000) works
  let mmioReg = 0;
  mem.registerMmio(0xc000_0000, 0x100, {
    readU32: () => ({ ok: true, value: mmioReg }),
    writeU32: (_off, v) => {
      mmioReg = v;
      return { ok: true, value: undefined };
    },
  });
  assert.equal(sys.vsoc.callExport("st", [0xc000_0004, 0x1234]).kind, "returned");
  assert.deepEqual(sys.vsoc.callExport("ld", [0xc000_0004]), { kind: "returned", values: [0x1234] });

  // Dynamic mmap ownership mismatch traps on Stage 3 SHM (FC=14, 0xE000_0000)
  const shm = sys.memory.allocateShared(taskB.value, 16);
  assert.ok(shm.ok);
  const raw = sys.memory.getSharedBytes(shm.value.handle)!;
  mem.mapShared(0xe000_0000, shm.value.handle, raw, (h) => sys.memory.readSharedOwner(h));
  const denied = sys.vsoc.callExport("ld", [0xe000_0000]);
  assert.deepEqual(denied.kind === "trap" ? denied.reason : "", "owner_mismatch");
});

test("WasmInterpreter yields on loop backedge threshold and rejects bad call_indirect types", () => {
  const sys = createSystem({ mode: "interpreter", config: { loopBackedgeYieldThreshold: 5 } });
  const loopMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [] },
    ],
    table: { funcIndices: [0] },
    functions: [
      {
        typeIndex: 0,
        locals: [],
        exportName: "countdown",
        body: new CodeBuilder()
          .loop()
          .localGet(0)
          .i32Const(1)
          .op(OP.I32_SUB)
          .localTee(0)
          .brIf(0)
          .end()
          .localGet(0)
          .bytes,
      },
      {
        typeIndex: 1,
        locals: [],
        exportName: "bad_indirect",
        body: new CodeBuilder().i32Const(0).callIndirect(1).bytes,
      },
    ],
  });

  assert.ok(sys.vsoc.load(loopMod).ok);
  assert.equal(sys.vsoc.prepareExport("countdown", [12]), null);
  const y1 = sys.vsoc.resume();
  assert.equal(y1.kind, "yield");
  assert.equal(sys.vsoc.executionState, "paused");
  const y2 = sys.vsoc.resume();
  assert.equal(y2.kind, "yield");
  const done = sys.vsoc.resume();
  assert.deepEqual(done, { kind: "returned", values: [0] });

  const mismatch = sys.vsoc.callExport("bad_indirect", []);
  assert.equal(mismatch.kind, "trap");
});

test("Loader rejects malformed WASM binaries with invalid_wasm_binary", () => {
  const sys = createSystem({ mode: "interpreter" });
  const res = sys.vsoc.load(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.error.code, "invalid_wasm_binary");
});

test("SHM rejects overflowing addresses, missing identity and stale translations after handle reuse", () => {
  const base = 0xe0000000;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "read",
      body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_MUL).i32Load(base + 1).op(OP.RETURN).bytes }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const sys = createSystem({ mode });
    assert.ok(sys.vsoc.load(wasm, 1).ok);
    const mem = sys.vsoc.currentMemory!;
    const block = sys.memory.allocateShared(1, 64);
    assert.ok(block.ok);
    const handle = block.value.handle;
    mem.mapShared(base, handle, sys.memory.getSharedBytes(handle)!, (h) => sys.memory.readSharedOwner(h));
    assert.ok(mem.loadU32(base, 1).ok);
    assert.deepEqual(mem.storeU32(base, 42, undefined), { ok: false, error: "owner_mismatch" });
    assert.deepEqual(mem.storeU32(base + 2 ** 32, 42, 1), { ok: false, error: "oob_access" });
    for (let i = 0; i < 3; i += 1) {
      const result = sys.vsoc.callExport("read", [-1]);
      assert.ok(result.kind === "trap");
      assert.equal(result.reason, "oob_access");
    }
    if (sys.jit) assert.ok(sys.jit.stats.traceHits > 0);
    assert.ok(sys.memory.allocateShared(3, 64).ok);
    assert.ok(sys.memory.releaseShared(1, handle).ok);
    assert.deepEqual(mem.loadU32(base, 1), { ok: false, error: "unregistered_page" });
    const moved = sys.memory.allocateShared(1, 128);
    assert.ok(moved.ok && (moved.value.handle & 0xffff) === (handle & 0xffff) && moved.value.handle !== handle);
    const other = sys.memory.allocateShared(2, 64);
    assert.ok(other.ok);
    sys.memory.getSharedBytes(other.value.handle)!.fill(0xab);
    assert.deepEqual(mem.loadU32(base, 1), { ok: true, value: 0 });
  }
});

test("VsocRuntime recover resets trapped state and destroy flushes JIT and shuts down COOS", () => {
  const sys = createSystem({ mode: "jit", config: { jitHotThreshold: 1 } });
  const wasm = emitWasmModule({
    types: [{ params: [], results: [] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "boom", body: new CodeBuilder().op(OP.UNREACHABLE).bytes }],
  });
  assert.ok(sys.vsoc.load(wasm).ok);
  assert.equal(sys.vsoc.recover(), false);
  assert.equal(sys.vsoc.callExport("boom").kind, "trap");
  assert.equal(sys.vsoc.executionState, "trapped");
  sys.coos.enterRecovery();
  assert.equal(sys.vsoc.recover(), true);
  assert.equal(sys.vsoc.executionState, "stopped");
  assert.equal(sys.coos.state, "operational");
  assert.equal(sys.vsoc.callExport("boom").kind, "trap");
  sys.coos.enterRecovery();
  assert.equal(sys.vsoc.reset(), false);
  assert.equal(sys.vsoc.recover(), true);
  assert.equal(sys.vsoc.executionState, "stopped");
  assert.equal(sys.coos.state, "operational");
  const mod = sys.vsoc.currentExecContext!.mod;
  sys.destroy();
  assert.equal(sys.coos.state, "shutdown");
  assert.equal(sys.vsoc.currentExecContext, null);
  for (const block of mod.blocks) {
    assert.equal(block.jitCacheReference, JIT_REF_UNOBSERVED);
  }
});

test("fireball_call dispatches System, 8/32/bulk MMIO, IPC, WASI, NOSYS, and vdma_start", () => {
  const wasm = emitWasmModule({ types: [], memory: { initialPages: 1, maxPages: 4 }, functions: [] });
  const sys = createSystem({ config: { maxKvPairsPerMessage: 4 } });
  const client = sys.coos.registerTask("client", "runtime", () => "yield");
  const server = sys.coos.registerTask("uart", "hal_uart", () => "yield");
  assert.ok(client.ok && server.ok);
  assert.equal(sys.ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
  assert.ok(sys.vsoc.load(wasm, client.value).ok);
  const mem = sys.vsoc.currentMemory!;

  let reg32 = 0;
  let reg8 = 0;
  mem.registerMmio(0xc000_0000, 0x100, {
    readU8: () => ({ ok: true, value: reg8 }),
    writeU8: (_o, v) => { reg8 = v; return { ok: true, value: undefined }; },
    readU32: () => ({ ok: true, value: reg32 }),
    writeU32: (_o, v) => { reg32 = v; return { ok: true, value: undefined }; },
  });

  const fb = (args: number[], taskId = client.value) =>
    sys.hostCalls.invoke("fireball", "fireball_call", args, mem, taskId);

  assert.deepEqual(fb([SYS_YIELD]), { ok: true, value: { kind: "yield", value: ERRNO_SUCCESS } });
  assert.deepEqual(fb([SYS_RESET]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });
  assert.deepEqual(fb([0x16]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });
  assert.deepEqual(fb([0xff]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });

  assert.deepEqual(fb([MMIO_WRITE32, 0xc000_0004, 0xdead_beef]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(fb([MMIO_READ32, 0xc000_0004, 0]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(mem.loadU32(0, client.value), { ok: true, value: 0xdead_beef });

  assert.deepEqual(fb([MMIO_WRITE8, 0xc000_0008, 0xab]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(fb([MMIO_READ8, 0xc000_0008, 4]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(mem.loadU32(4, client.value), { ok: true, value: 0xab });

  mem.setAllowedRanges([{ base: 0xc000_0000, size: 0x100 }, { base: 0xe000_0000, size: 0x10000 }]);
  assert.deepEqual(fb([MMIO_WRITE32, 0xc000_2000, 1]), { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });

  const shm = sys.coos.runAsTask(client.value, () => sys.memory.allocateShared(client.value, 64));
  assert.ok(shm.ok);
  const shmAddr = 0xe000_0000;
  mem.writeSlice(32, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(fb([MMIO_BULK_WRITE, shmAddr, 32, 8]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual(fb([MMIO_BULK_READ, shmAddr, 64, 8]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.deepEqual([...mustOk(mem.readSlice(64, 8))], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(
    sys.hostCalls.invoke("fireball", "vdma_start", [shmAddr, shmAddr + 2, 6], mem, client.value),
    { ok: true, value: { kind: "ok", value: 0 } },
  );
  assert.deepEqual(sys.memory.getSharedBytes(shm.value.handle)?.subarray(2, 8), new Uint8Array([1, 2, 3, 4, 5, 6]));
  assert.deepEqual(parseShmVmmioHandle(formatShmVmmioHandle(5, 3)), { vpageIdx: 5, slotIdx: 3 });
  assert.deepEqual(sys.hostCalls.invoke("fireball", "vdma_start", [0xc000_0000, 0, 4], mem, client.value), {
    ok: true, value: { kind: "ok", value: ERRNO_INVAL },
  });
  assert.deepEqual(sys.hostCalls.invoke("fireball", "vdma_start", [shmAddr, 0, 4100], mem, client.value), {
    ok: true, value: { kind: "ok", value: ERRNO_FAULT },
  });

  assert.deepEqual(fb([WASI_RANDOM_GET, 96, 8]), { ok: true, value: { kind: "ok", value: 0 } });

  const uriBytes = new TextEncoder().encode("fireball://hal/uart/0");
  mem.writeSlice(128, uriBytes);
  assert.deepEqual(sys.coos.runAsTask(client.value, () => fb([IPC_LOOKUP, 128, uriBytes.byteLength, 160])), {
    ok: true, value: { kind: "ok", value: 0 },
  });
  const hOut = mustOk(mem.loadU32(160, client.value));
  assert.equal(hOut, 4);

  assert.deepEqual(sys.coos.runAsTask(client.value, () => fb([IPC_SEND, hOut, 200, 13, 164])), {
    ok: true, value: { kind: "ok", value: ERRNO_MSGSIZE },
  });
  mem.writeSlice(200, new Uint8Array([10, 20, 30, 40]));
  const waiting = sys.coos.runAsTask(client.value, () => fb([IPC_SEND, hOut, 200, 4, 164]));
  assert.ok(waiting.ok && waiting.value.kind === "ipc_wait");
  assert.equal(waiting.value.resume(), undefined);
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 12, 224], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_INVAL },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 4, 240], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_MSGSIZE },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 12, 240], server.value)), {
    ok: true, value: { kind: "ok", value: 0 },
  });
  assert.deepEqual(mem.loadU32(240, server.value), { ok: true, value: 4 });
  assert.deepEqual([...mustOk(mem.readSlice(220, 4))], [10, 20, 30, 40]);
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_REPLY, 0, -1], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_INVAL },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_REPLY, 0, 77], server.value)), {
    ok: true, value: { kind: "ok", value: 0 },
  });

  assert.equal(waiting.value.resume(), ERRNO_SUCCESS);
  assert.deepEqual(fb([SYS_HALT]), { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });
  assert.equal(sys.coos.state, "operational");
  sys.destroy();
});

test("System runs guest via COOS, keeps module registry across loads, resolves strict imports, and lends JIT cache", () => {
  const sys = createSystem({ mode: "jit" });
  assert.equal(sys.memory.acquireJitCache().ok, false);

  const providerMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "inc", body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes }],
  });
  assert.ok(sys.vsoc.load(providerMod, 1, { moduleName: "math" }).ok);
  assert.equal(sys.vsoc.registeredModuleCount, 1);

  const badImportMod = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "math", name: "inc", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(sys.vsoc.load(badImportMod, 1, { strictImports: true }).ok, false);
  assert.ok(sys.vsoc.findRegisteredModule("math") !== null);

  const exitMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "proc_exit", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "main", body: new CodeBuilder().localGet(0).call(0).bytes }],
  });
  assert.ok(sys.vsoc.load(exitMod, 1, { moduleName: "app", strictImports: true }).ok);
  assert.equal(sys.vsoc.registeredModuleCount, 2);
  const tid = sys.runGuest("guest", "main", [0]);
  assert.ok(tid.ok);
  const shm = sys.coos.runAsTask(tid.value, () => sys.memory.allocateShared(tid.value, 32));
  assert.ok(shm.ok);
  sys.coos.runUntilIdle(10);
  assert.equal(sys.coos.getTaskState(tid.value), null);
  assert.equal(sys.memory.readSharedOwner(shm.value.handle), null);

  sys.destroy();
  assert.ok(sys.memory.acquireJitCache().ok);
});

test("Interpreter logs 0x030c, 0x030e, 0x0312 traps and exposes syncInterrupts / runStepWithRecovery", () => {
  const sys = createSystem({ mode: "interpreter" });

  // 0x0312 on invalid WASM binary
  assert.equal(sys.vsoc.load(new Uint8Array([0, 1, 2, 3])).ok, false);
  sys.coos.runUntilIdle();
  assert.ok(sys.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x0312));

  // 0x030e on load without declared memory section (must trap, NOT return 0)
  const noMemWasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "ld", body: new CodeBuilder().i32Const(0).i32Load(0).bytes }],
  });
  assert.ok(sys.vsoc.load(noMemWasm, 1).ok);
  const noMemRes = sys.vsoc.callExport("ld");
  assert.equal(noMemRes.kind, "trap");
  sys.coos.runUntilIdle();
  assert.ok(sys.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030e));

  // 0x030c on vMMIO access violation (read-only page write / owner mismatch)
  const rwMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32, VALTYPE_I32], results: [] }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "st", body: new CodeBuilder().localGet(0).localGet(1).i32Store(0).bytes }],
  });
  assert.ok(sys.vsoc.load(rwMod, 1).ok);
  assert.equal(sys.vsoc.callExport("st", [0xc000_1000, 1]).kind, "trap");
  sys.coos.runUntilIdle();
  assert.ok(sys.printk.byteRecords.some((r) => (new DataView(r.buffer).getUint32(0, true) >>> 8) === 0x030c));

  // syncInterrupts & runStepWithRecovery
  assert.equal(sys.vsoc.interpreterInstance.syncInterrupts(() => true), true);
  assert.equal(sys.vsoc.interpreterInstance.syncInterrupts(() => false), false);
  const recovered = sys.vsoc.interpreterInstance.runStepWithRecovery(sys.vsoc.currentExecContext!);
  assert.equal(recovered.outcome.kind, "trap");
  assert.equal(recovered.recovery, "restart");
  sys.destroy();
});

test("Loader accessors/events/recovery, vSoC environment/control URI, and libfireball wrappers/bindings", () => {
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    globals: [{ valType: VALTYPE_I32, mutable: false, initValue: 7 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "g", body: new CodeBuilder().globalGet(0).bytes }],
  });
  const events: ParseEvent[] = [];
  const loaded = loadWasmModule(wasm, undefined, { onParseEvent: (ev) => events.push(ev) });
  assert.ok(loaded.ok);
  assert.ok(events.length > 0);
  assert.ok(getSection(loaded.value, 1) !== null);
  assert.ok(getFunction(loaded.value, 0) !== null);
  assert.equal(getGlobal(loaded.value, 0)?.initValue, 7);

  const bad = loadWasmModule(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 99, 0]));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.error.recovery, "restart");

  const sys = createSystem();
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  assert.equal(sys.vsoc.controlUri, "fireball://vsoc/control/0");
  assert.equal(sys.vsoc.getEnvironment().passthroughBase, 0xf000_0000);
  assert.deepEqual(sys.vsoc.handleControlCommand("status"), { ok: true, value: "stopped" });
  const bindings = generateRawCoreWasmBindings(sys.hostCalls);
  assert.equal(Object.keys(bindings).length, 4);
  const wrappers = createFireballCallWrappers(bindings["fireball.fireball_call"]!);
  assert.deepEqual(wrappers.fireballCall0(SYS_YIELD, sys.vsoc.currentMemory!, 1), { kind: "yield", value: 0 });
  assert.deepEqual(wrappers.fireballCall0(0x16, sys.vsoc.currentMemory!, 1), { kind: "ok", value: ERRNO_NOSYS });
  assert.deepEqual(sys.vsoc.handleControlCommand("destroy"), { ok: true, value: "stopped" });
});

test("COOS runGuest wires JIT yields, SYS_YIELD/RESET, IPC_SEND wait, vIRQ delivery, imports, IPCR, and loader offsets", () => {
  // #8: default import validation + host signature check + cross-module call dispatch
  const impSys = createSystem({ mode: "interpreter" });
  const provider = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "inc", body: new CodeBuilder().localGet(0).i32Const(1).op(OP.I32_ADD).bytes }],
  });
  assert.ok(impSys.vsoc.load(provider, 1, { moduleName: "math" }).ok);
  const caller = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    imports: [{ module: "math", name: "inc", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 0, locals: [], exportName: "run", body: new CodeBuilder().localGet(0).call(0).bytes }],
  });
  assert.ok(impSys.vsoc.load(caller, 1).ok);
  assert.deepEqual(impSys.vsoc.callExport("run", [41]), { kind: "returned", values: [42] });
  const missing = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "missing", name: "fn", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(impSys.vsoc.load(missing, 1).ok, false);
  impSys.hostCalls.register("sig", "fn", () => ({ kind: "ok", value: 0 }), { params: [VALTYPE_I32], results: [] });
  const badSig = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "sig", name: "fn", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(impSys.vsoc.load(badSig, 1).ok, false);

  // #51: loader offset on unsupported section
  const badSec = loadWasmModule(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x0d, 0x01, 0x00]));
  assert.equal(badSec.ok, false);
  if (!badSec.ok) assert.equal(typeof badSec.error.offset, "number");

  // #53, #14, #15, #7: control URI, IPCR page, passthrough, JIT runGuest across yields + callerTaskId
  const jitSys = createSystem({ mode: "jit", config: { jitHotThreshold: 1, loopBackedgeYieldThreshold: 2 } });
  const loop = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 5 }],
    functions: [{
      typeIndex: 0,
      locals: [VALTYPE_I32],
      exportName: "run",
      body: new CodeBuilder()
        .loop()
        .localGet(0).i32Const(1).op(OP.I32_ADD).localTee(0).i32Const(4).op(OP.I32_LT_U).brIf(0)
        .end()
        .i32Const(0).localGet(0).i32Store(0)
        .localGet(0).bytes,
    }],
  });
  assert.ok(jitSys.vsoc.load(loop, 1).ok);
  const ipcr = jitSys.vsoc.currentMemory!.loadU32(0xc000_1000, 1);
  assert.deepEqual(ipcr, { ok: true, value: 0x4950_4352 });
  assert.ok(jitSys.vsoc.currentMemory!.storeU32(jitSys.config.vsocPassthroughBase, 0x55aa, 1).ok);
  assert.deepEqual(jitSys.vsoc.currentMemory!.loadU32(jitSys.config.vsocPassthroughBase, 1), { ok: true, value: 0x55aa });
  const ctlTask = jitSys.coos.registerTask("ctl", "runtime", () => "yield");
  assert.ok(ctlTask.ok);
  assert.equal(jitSys.coos.runAsTask(ctlTask.value, () => jitSys.ipc.lookupService("fireball://vsoc/control/0")).ok, true);
  assert.ok(jitSys.coos.terminateTask(ctlTask.value).ok);

  for (let i = 0; i < 4; i += 1) {
    const g = jitSys.runGuest(`g${i}`, "run", []);
    assert.ok(g.ok);
    jitSys.coos.runUntilIdle(50);
    assert.deepEqual(jitSys.vsoc.currentMemory!.loadU32(0, 1), { ok: true, value: 4 });
  }

  // No boot configuration: SYS_RESET must not touch live globals.
  jitSys.vsoc.currentExecContext!.globals[0] = 99;
  assert.deepEqual(
    jitSys.hostCalls.invoke("fireball", "fireball_call", [SYS_RESET], jitSys.vsoc.currentMemory!, 1),
    { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } },
  );
  assert.equal(jitSys.vsoc.currentExecContext!.globals[0], 99);

  // #1 SYS_YIELD & IPC_SEND round-trip via COOS
  const ipcSys = createSystem({ mode: "interpreter" });
  const peerLog: string[] = [];
  assert.equal(ipcSys.ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
  const guestMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [] },
    ],
    imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    functions: [{
      typeIndex: 1,
      locals: [],
      exportName: "main",
      body: new CodeBuilder()
        .i32Const(SYS_YIELD).i32Const(0).i32Const(0).i32Const(0).i32Const(0).i32Const(0).i32Const(0).call(0).op(OP.DROP)
        .i32Const(IPC_SEND).i32Const(4).i32Const(0).i32Const(4).i32Const(16).i32Const(0).i32Const(0).call(0).op(OP.DROP)
        .bytes,
    }],
  });
  assert.ok(ipcSys.vsoc.load(guestMod, 1).ok);
  const srv = ipcSys.coos.registerTask("srv", "hal_uart", () => {
    peerLog.push("srv");
    const r = ipcSys.ipc.receiveMessage();
    if (!r.ok) return "blocked";
    assert.equal(ipcSys.ipc.replyMessage(r.value, 77), "success");
    return "done";
  });
  assert.ok(srv.ok);
  const gIpc = ipcSys.runGuest("guest_ipc", "main", []);
  assert.ok(gIpc.ok);
  ipcSys.coos.runUntilIdle(30);
  assert.ok(peerLog.length >= 1);
  assert.deepEqual(ipcSys.vsoc.currentMemory!.loadU32(16, 1), { ok: true, value: 77 });
  assert.equal(ipcSys.coos.getTaskState(gIpc.value), null);

  // #6 unclaimed interrupt forwarded via runStep -> deliverFromCoos
  const irqSys = createSystem({ mode: "interpreter" });
  const irqMod = emitWasmModule({
    types: [
      { params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] },
      { params: [], results: [] },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
    functions: [
      { typeIndex: 0, locals: [], body: new CodeBuilder().globalGet(0).i32Const(1).op(OP.I32_ADD).globalSet(0).i32Const(1).bytes },
      { typeIndex: 1, locals: [], exportName: "noop", body: new CodeBuilder().op(OP.NOP).bytes },
    ],
  });
  assert.ok(irqSys.vsoc.load(irqMod, 1).ok);
  assert.ok(irqSys.vsoc.virq.registerPending(0, 0, irqSys.vsoc.currentExecContext!.mod).ok);
  irqSys.coos.notifyInterrupt({ vectorId: 0x0100, sourceId: 0, causeCode: 1, payload0: 0, payload1: 0 });
  assert.ok(irqSys.runGuest("irq_guest", "noop", []).ok);
  irqSys.coos.runUntilIdle(10);
  assert.equal(irqSys.vsoc.currentExecContext!.globals[0], 1);
  assert.equal(irqSys.vsoc.currentExecContext!.interrupt_pending, true);
  impSys.destroy();
  jitSys.destroy();
  ipcSys.destroy();
  irqSys.destroy();
});

test("Regression: fib(26) runGuest, multi-value cross-module, WASI signature check, Pass 1 offset, SYS_RESET RAM, IPC_RECV wait, and recovery", () => {
  // #51: Pass 1 section overflow reports headerStart=8
  const overSec = loadWasmModule(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x50, 0x00]));
  assert.equal(overSec.ok, false);
  if (!overSec.ok) assert.equal(overSec.error.offset, 8);

  // #8: WASI host signature mismatch rejected + multi-value cross-module call
  const modSys = createSystem({ mode: "interpreter", config: { maxLinearMemoryPages: 4 } });
  const badWasi = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "fd_write", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(modSys.vsoc.load(badWasi, 1).ok, false);
  const badPathOpen = emitWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "path_open", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(modSys.vsoc.load(badPathOpen, 1).ok, false);
  const badFbCall = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
    functions: [],
  });
  assert.equal(modSys.vsoc.load(badFbCall, 1).ok, false);
  const mvProv = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32, VALTYPE_I32] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "pair", body: new CodeBuilder().i32Const(1).i32Const(2).bytes }],
  });
  assert.ok(modSys.vsoc.load(mvProv, 1, { moduleName: "mv" }).ok);
  const mvApp = emitWasmModule({
    types: [
      { params: [], results: [VALTYPE_I32, VALTYPE_I32] },
      { params: [], results: [VALTYPE_I32] },
    ],
    imports: [{ module: "mv", name: "pair", kind: "func", typeIndex: 0 }],
    functions: [{ typeIndex: 1, locals: [], exportName: "sum", body: new CodeBuilder().call(0).op(OP.I32_ADD).bytes }],
  });
  assert.ok(modSys.vsoc.load(mvApp, 1).ok);
  assert.deepEqual(modSys.vsoc.callExport("sum"), { kind: "returned", values: [3] });

  // #1: no boot configuration preserves RAM + #27 completeRecovery after recover
  const rstMod = emitWasmModule({
    types: [{ params: [], results: [] }],
    memory: { initialPages: 1 },
    data: [{ offset: 0, bytes: [0x11, 0x22] }],
    functions: [{ typeIndex: 0, locals: [], exportName: "ok", body: new CodeBuilder().op(OP.NOP).bytes }],
  });
  assert.ok(modSys.vsoc.load(rstMod, 1).ok);
  modSys.vsoc.currentMemory!.storeU8(0, 0x99, 1);
  modSys.vsoc.currentMemory!.storeU8(4, 0x77, 1);
  assert.equal(modSys.vsoc.currentMemory!.grow(2), 1);
  assert.equal(modSys.vsoc.currentMemory!.pageCount, 3);
  assert.equal(modSys.vsoc.reset(), false);
  assert.equal(modSys.vsoc.currentMemory!.pageCount, 3);
  assert.deepEqual(modSys.vsoc.currentMemory!.loadU8(0, 1), { ok: true, value: 0x99 });
  assert.deepEqual(modSys.vsoc.currentMemory!.loadU8(4, 1), { ok: true, value: 0x77 });
  modSys.coos.enterRecovery();
  assert.ok(modSys.runGuest("after_rec", "ok", []).ok);
  modSys.coos.runUntilIdle(10);
  assert.equal(modSys.coos.state, "operational");

  // #7: fib(26) exceeds 1M steps without trap under runGuest (yieldOnStepLimit=true)
  const fibMod = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    memory: { initialPages: 1 },
    functions: [
      {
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
      },
    ],
  });
  assert.ok(modSys.vsoc.load(fibMod, 1).ok);
  assert.ok(modSys.runGuest("fib26", "fib", [26]).ok);
  modSys.coos.runUntilIdle(200);
  assert.deepEqual(modSys.vsoc.lastOutcome, { kind: "returned", values: [121393] });
  // #36: dispatchInterruptEvent updates last_interrupt_event directly + lastRecoveryStrategy populated
  const ev = { vectorId: 0x0100, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
  assert.ok(modSys.vsoc.dispatchInterruptEvent(ev));
  assert.deepEqual(modSys.vsoc.currentExecContext!.last_interrupt_event, ev);
  assert.equal(modSys.vsoc.lastRecoveryStrategy, "ignore");
  modSys.destroy();
});

test("TEST-LOAD-16: table imports require a published local export and publish only after start", () => {
  const sec = (id: number, body: number[]): number[] => [id, body.length, ...body];
  const str = (s: string): number[] => [s.length, ...Array.from(Buffer.from(s, "utf8"))];
  const mod = (...secs: number[][]): Uint8Array => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...secs.flat()]);
  const body = (code: number[]): number[] => [code.length + 1, 0x00, ...code];

  // Mt: type ()->i32, type (i32)->i32; table 2 max 4 exported as "tab"; func g=4, h=-4, call(i)
  const mt = mod(
    sec(1, [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
    sec(3, [3, 0, 0, 1]),
    sec(4, [1, 0x70, 0x01, 2, 4]),
    sec(7, [3, ...str("tab"), 1, 0, ...str("h"), 0, 1, ...str("call"), 0, 2]),
    sec(9, [1, 0, 0x41, 0, 0x0b, 1, 0]), // elem[0] = g (4)
    sec(10, [3, ...body([0x41, 4, 0x0b]), ...body([0x41, 0x7c, 0x0b]), ...body([0x20, 0, 0x11, 0, 0, 0x0b])]),
  );
  // Ot: imports Mt.h (func 0) and Mt.tab (min 0, max 4); elem[0..1] = [i (6), h (-4)]
  const ot = mod(
    sec(1, [2, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
    sec(2, [2, ...str("Mt"), ...str("h"), 0, 0, ...str("Mt"), ...str("tab"), 1, 0x70, 0x01, 0, 4]),
    sec(3, [2, 0, 1]),
    sec(7, [1, ...str("call"), 0, 2]),
    sec(9, [1, 0, 0x41, 0, 0x0b, 2, 1, 0]), // elem[0] = Ot.i (6), elem[1] = imported Mt.h (-4)
    sec(10, [2, ...body([0x41, 6, 0x0b]), ...body([0x20, 0, 0x11, 0, 0, 0x0b])]),
  );
  // Bad table limits: min 3 > 2, or max 2 < declaredMax 4
  const badMin = mod(sec(2, [1, ...str("Mt"), ...str("tab"), 1, 0x70, 0x00, 3]));
  const badMax = mod(sec(2, [1, ...str("Mt"), ...str("tab"), 1, 0x70, 0x01, 0, 2]));
  // Failing elem at index 2 (OOB) with valid elem at index 1 must not mutate Mt.tab[1]
  const badElem = mod(
    sec(1, [1, 0x60, 0, 0]),
    sec(2, [1, ...str("Mt"), ...str("tab"), 1, 0x70, 0x00, 0]),
    sec(3, [1, 0]),
    sec(9, [2, 0, 0x41, 1, 0x0b, 1, 0, 0, 0x41, 2, 0x0b, 1, 0]),
    sec(10, [1, ...body([0x0b])]),
  );

  const sysMt = createSystem({ mode: "interpreter" });
  assert.ok(sysMt.vsoc.load(mt, 1, { moduleName: "Mt" }).ok);
  const sharedTab = sysMt.vsoc.currentExecContext!.table;
  assert.ok(sharedTab instanceof WasmTable);
  assert.equal(sharedTab.declaredMax, 4);
  assert.deepEqual(sysMt.vsoc.callExport("call", [0]), { kind: "returned", values: [4] });

  const other = createSystem({ mode: "interpreter" });
  const source = sysMt.vsoc.currentExecContext!;
  assert.equal(other.vsoc.registerModule("Mt", source.mod, source), false);
  assert.equal(other.vsoc.registerModule("Mt", source.mod), false);
  const imports = { tables: [{ module: "Mt", name: "tab", table: sharedTab }] };
  assert.equal(other.vsoc.load(ot, 1, { ...imports, strictImports: false }).ok, false);
  assert.ok(other.vsoc.load(mt, 1, { moduleName: "Mt" }).ok);
  assert.equal(other.vsoc.load(ot, 1, imports).ok, false);
  assert.equal(other.vsoc.registeredModuleCount, 1);
  other.destroy();

  const { vsoc } = sysMt;
  assert.equal(vsoc.load(badMin, 1, imports).ok, false);
  assert.equal(vsoc.load(badMax, 1, imports).ok, false);
  assert.equal(vsoc.load(badElem, 1, imports).ok, false);
  assert.equal(sharedTab.get(1), null);

  // start calls Mt.call(0) through an imported function. The last overlapping
  // segment must win for this call chain even before the table is published.
  const init = (fail: boolean) => mod(
    sec(1, [3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [2, ...str("Mt"), ...str("call"), 0, 1, ...str("Mt"), ...str("tab"), 1, 0x70, 0, 1]),
    sec(3, [3, 0, 0, 2]),
    sec(7, [1, ...str("again"), 1, 0]),
    sec(8, [3]),
    sec(9, [2, 0, 0x41, 0, 0x0b, 1, 1, 0, 0x41, 0, 0x0b, 1, 2]),
    sec(10, [3, ...body([0x41, 5, 0x0b]), ...body([0x41, 6, 0x0b]),
      ...body([0x41, 0, 0x10, 0, 0x41, 6, 0x47, 0x04, 0x40, 0, 0x0b, ...(fail ? [0] : []), 0x0b])]),
  );
  const original = sharedTab.get(0);
  const failed = vsoc.load(init(true), 1, { moduleName: "candidate" });
  assert.ok(!failed.ok && /start trap:.*unreachable/i.test(failed.error.message));
  assert.equal(sharedTab.get(0), original);
  assert.equal(vsoc.registeredModuleCount, 1);
  assert.deepEqual(vsoc.callExport("call", [0]), { kind: "returned", values: [4] });
  assert.ok(vsoc.load(init(false), 1, { moduleName: "candidate" }).ok);
  assert.notEqual(sharedTab.get(0), original);
  const reexport = mod(sec(2, [1, ...str("candidate"), ...str("again"), 1, 0x70, 0, 1]));
  assert.ok(vsoc.load(reexport).ok);
  assert.equal(vsoc.currentExecContext!.table, sharedTab);
  assert.ok(vsoc.load(ot, 1, imports).ok);
  assert.deepEqual(vsoc.callExport("call", [0]), { kind: "returned", values: [6] });
  assert.deepEqual(vsoc.callExport("call", [1]), { kind: "returned", values: [-4] });
  sysMt.destroy();
});

test("TEST-SYS-42/52: IPC_SEND publishes errno once, after reply or cancellation, BUSY returns immediately", () => {
  for (const mode of ["interpreter", "jit"] as const) {
    for (const action of ["reply", "cancel", "busy"] as const) {
      const sys = createSystem({ mode });
      assert.equal(sys.ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
      const mod = emitWasmModule({
        types: [{ params: Array(7).fill(VALTYPE_I32), results: [VALTYPE_I32] }, { params: [], results: [] }],
        imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
        memory: { initialPages: 1 },
        functions: [{ typeIndex: 1, locals: [], exportName: "main", body: new CodeBuilder()
          .i32Const(16).i32Const(99).i32Store(0)
          .i32Const(20).i32Const(98).i32Store(0)
          .i32Const(20).i32Const(IPC_SEND).i32Const(4).i32Const(0).i32Const(4)
          .i32Const(16).i32Const(0).i32Const(0).call(0).i32Store(0).bytes }],
      });
      assert.ok(sys.vsoc.load(mod, 1).ok);
      let deliveries = 0;
      if (action === "busy") {
        const peer = sys.coos.registerTask("peer", "runtime", () => {
          assert.ok(sys.ipc.sendMessage(3, []).ok);
          return "blocked";
        });
        assert.ok(peer.ok);
      } else {
        const server = sys.coos.registerTask("server", "hal_uart", () => {
          const got = sys.ipc.receiveMessage();
          if (!got.ok) return "blocked";
          deliveries++;
          if (action === "reply") assert.equal(sys.ipc.replyMessage(got.value, 77), "success");
          return "done";
        });
        assert.ok(server.ok);
      }
      const guest = sys.runGuest("guest", "main", []);
      assert.ok(guest.ok);
      sys.coos.runStep();
      sys.coos.runStep();
      const ctx = sys.vsoc.currentExecContext!;
      const read = (off: number) => mustOk(sys.vsoc.currentMemory!.loadU32(off, guest.value));
      if (action !== "busy") {
        assert.equal(sys.coos.getTaskState(guest.value), "blocked_send");
        assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [20]);
        assert.equal(read(20), 98);
        assert.equal(read(16), 99);
      } else {
        assert.equal(sys.coos.getTaskState(guest.value), null);
      }
      sys.coos.runUntilIdle(30);
      assert.equal(deliveries, action === "busy" ? 0 : 1);
      assert.equal(sys.coos.getTaskState(guest.value), null);
      assert.equal(ctx.resumeIpc, undefined);
      assert.equal(read(20), action === "reply" ? ERRNO_SUCCESS : action === "busy" ? ERRNO_BUSY : ERRNO_CANCELED);
      assert.equal(read(16), action === "reply" ? 77 : 99);
      sys.destroy();
    }
  }
});

for (const repeat of [false, true]) {
  const name = repeat ? "TEST-SYS-53: second IPC_RECV traps and cancels" : "TEST-SYS-45: IPC_RECV waits for delivery";
  test(name, () => {
    const code = new CodeBuilder()
      .i32Const(20).i32Const(98).i32Store(0)
      .i32Const(20).i32Const(IPC_RECV).i32Const(0).i32Const(32).i32Const(28)
      .i32Const(16).i32Const(0).i32Const(0).call(0).i32Store(0);
    if (repeat) {
      code.i32Const(IPC_RECV).i32Const(0).i32Const(32).i32Const(28)
        .i32Const(16).i32Const(0).i32Const(0).call(0).op(OP.DROP);
    } else {
      // TEST-SYS-02/03: both rejections must preserve the request for IPC_REPLY.
      code.i32Const(28).i32Const(SYS_HALT).i32Const(0).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).i32Const(0).call(0).i32Store(0);
      code.i32Const(24).i32Const(SYS_RESET).i32Const(0).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).i32Const(0).call(0).i32Store(0);
      code.i32Const(IPC_REPLY).i32Const(0).i32Const(77).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).call(0).op(OP.DROP);
    }
    const guest = emitWasmModule({
      types: [{ params: Array(7).fill(VALTYPE_I32), results: [VALTYPE_I32] }, { params: [], results: [] }],
      imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
      memory: { initialPages: 1 },
      functions: [
        { typeIndex: 1, locals: [], exportName: "boot", body: [] },
        { typeIndex: 1, locals: [], exportName: "main", body: code.bytes },
      ],
    });
    const sys = createSystem({ mode: "interpreter", guestBoot: {
      entry: "boot", load: runtime => runtime.load(guest).ok,
    } });
    sys.coos.runUntilIdle(5);
    assert.equal(sys.ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
    const receiver = sys.runGuest("receiver", "main", [], "hal_uart");
    assert.ok(receiver.ok);
    sys.coos.runStep();
    assert.equal(sys.coos.getTaskState(receiver.value), "blocked_recv");
    const ctx = sys.vsoc.currentExecContext!;
    assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [20]);
    const read = (off: number) => mustOk(sys.vsoc.currentMemory!.loadU32(off, receiver.value));
    assert.equal(read(20), 98);
    const sender = sys.coos.registerTask("client", "runtime", () => "done");
    assert.ok(sender.ok);
    const sent = sys.coos.runAsTask(sender.value, () => sys.ipc.sendMessage(3, [
      { typeScope: 1, keyId: 0, value: 4 }, { typeScope: 1, keyId: 1, value: 123 },
    ]));
    assert.ok(sent.ok);
    sys.coos.runUntilIdle(20);
    assert.equal(read(20), ERRNO_SUCCESS);
    assert.equal(read(16), 4);
    assert.equal(read(32), 123);
    assert.equal(ctx.resumeIpc, undefined);
    assert.equal(sys.coos.getTaskState(receiver.value), null);
    if (repeat) {
      const outcome = sys.vsoc.lastOutcome;
      assert.ok(outcome?.kind === "trap");
      assert.match(outcome.reason, /IPC receive before reply/);
      assert.equal(sent.value.cancelled, true);
      assert.equal(sys.coos.getTaskState(sender.value), null);
    } else {
      assert.equal(read(28), ERRNO_BUSY);
      assert.equal(read(24), ERRNO_BUSY);
      assert.equal(sent.value.responseCode, 77);
      assert.equal(sys.coos.state, "operational");
    }
    sys.destroy();
  });
}

function guestExitModule(op?: typeof SYS_HALT | typeof SYS_RESET): Uint8Array {
  const body = new CodeBuilder();
  if (op !== undefined) {
    body.i32Const(op).i32Const(0).i32Const(0).i32Const(0)
      .i32Const(0).i32Const(0).i32Const(0).call(0).op(OP.DROP);
  }
  return emitWasmModule({
    types: [
      { params: Array(7).fill(VALTYPE_I32), results: [VALTYPE_I32] },
      { params: [], results: [] },
    ],
    imports: [
      { module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 },
      { module: "A", name: "ram", kind: "memory", initialPages: 1 },
    ],
    globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 5 }],
    functions: [{ typeIndex: 1, locals: [], exportName: "main",
      body: body.i32Const(4).i32Const(42).i32Store(0).bytes }],
  });
}

test("TEST-SYS-02: halt releases only the guest while a service holds an unrelated IPC request", () => {
  const uri = "fireball://hal/uart/0";
  const memory = new LinearMemory(1, 1);
  let request: IpcMessage | undefined;
  let boots = 0;
  const sys = createSystem({
    services: [{ name: uri, role: "hal_uart", step() {
      if (!request) {
        const got = sys.ipc.receiveMessage();
        if (!got.ok) return "blocked";
        request = got.value;
      }
      if (!sys.vsoc.destroyed) return "yield";
      assert.equal(sys.ipc.replyMessage(request, 77), "success");
      request = undefined;
      return "yield";
    } }],
    guestBoot: { entry: "main", load(runtime) {
      ++boots;
      return runtime.load(guestExitModule(SYS_HALT), undefined, {
        memories: [{ module: "A", name: "ram", memory }],
      }).ok;
    } },
  });
  assert.equal(sys.ipc.registerService(uri, "hal_uart", 3, true), "success");
  const client = mustOk(sys.coos.registerTask("client", "runtime", () => "done"));
  const sent = mustOk(sys.coos.runAsTask(client, () => sys.ipc.sendMessage(3, [])));
  sys.coos.runStep();
  assert.equal(request, sent);
  assert.equal(sys.vsoc.destroyed, false);
  sys.coos.runUntilIdle(20);
  assert.equal(sys.vsoc.destroyed, true);
  assert.equal(sys.vsoc.registeredModuleCount, 0);
  assert.equal(boots, 1);
  assert.equal(memory.bytes[4], 0);
  assert.equal(sent.responseCode, 77);
  assert.ok(!sent.cancelled);
  assert.equal(sys.services[0]!.currentState, "running");
  assert.equal(sys.coos.state, "operational");
  sys.destroy();
});

test("TEST-SYS-02: manual guest can halt without a boot recipe during shutdown", () => {
  const sys = createSystem();
  const memory = new LinearMemory(1, 1);
  assert.ok(sys.vsoc.load(guestExitModule(SYS_HALT), undefined, {
    memories: [{ module: "A", name: "ram", memory }],
  }).ok);
  const id = mustOk(sys.runGuest("guest", "main"));
  assert.ok(sys.shutdownServices());
  sys.coos.runUntilIdle(10);
  assert.equal(sys.coos.getTaskState(id), null);
  assert.equal(sys.vsoc.destroyed, true);
  assert.equal(memory.bytes[4], 0);
  assert.equal(sys.coos.state, "operational");
  sys.destroy();
});

test("TEST-SYS-03: restart replaces all modules after guest exit and never returns to the old PC", () => {
  const provider = emitWasmModule({
    types: [], functions: [], memory: { initialPages: 1, maxPages: 2, exportName: "ram" },
    data: [{ offset: 0, bytes: [10] }],
  });
  const independent = emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } });
  for (const mode of ["interpreter", "jit", "debug"] as const) {
    let boots = 0;
    const sys = createSystem({ mode, config: { maxTasks: mode === "debug" ? 5 : 4, maxLinearMemoryPages: 2, maxModules: 3 },
      guestBoot: { entry: "main", load(runtime) {
        boots++;
        return runtime.load(provider, undefined, { moduleName: "A" }).ok &&
          runtime.load(independent, undefined, { moduleName: "B" }).ok &&
          runtime.load(guestExitModule(boots === 1 ? SYS_RESET : undefined)).ok;
      } },
    });
    const old = sys.vsoc;
    const mem = old.currentMemory!;
    old.currentExecContext!.globals[0] = 99;
    assert.equal(mem.grow(1), 1);
    assert.ok(mem.storeU32(0, 99, 1).ok);
    assert.equal(old.reset(), false);
    assert.deepEqual(sys.hostCalls.invoke("fireball", "fireball_call", [SYS_RESET], mem, 1),
      { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });
    sys.coos.runUntilIdle(20);
    assert.equal(boots, 2, mode);
    assert.notEqual(sys.vsoc, old);
    assert.equal(old.currentMemory, null);
    assert.equal(old.registeredModuleCount, 0);
    assert.equal(old.reset(), false);
    assert.deepEqual(mem.loadU32(0, 1), { ok: true, value: 99 });
    assert.deepEqual(mem.loadU32(4, 1), { ok: true, value: 0 });
    const fresh = sys.vsoc.currentMemory!;
    assert.equal(sys.vsoc.registeredModuleCount, 3);
    assert.equal(fresh.sharesMappings(mem), false);
    assert.equal(fresh.pageCount, 1);
    assert.deepEqual(fresh.loadU32(0, 1), { ok: true, value: 10 });
    assert.deepEqual(fresh.loadU32(4, 1), { ok: true, value: 42 });
    assert.equal(sys.vsoc.currentExecContext!.globals[0], 5);
    const idle = sys.vsoc;
    assert.ok(idle.handleControlCommand("reset").ok);
    assert.equal(idle.destroyed, true);
    assert.equal(boots, 3);
    assert.equal(sys.vsoc.reset(), false);
    sys.coos.runUntilIdle(20);
    assert.deepEqual(sys.vsoc.currentMemory!.loadU32(4, 1), { ok: true, value: 42 });
    assert.equal(sys.coos.state, "operational");
    sys.destroy();
  }
});

test("TEST-SYS-03: a failed reboot leaves the old task absent and host-owned RAM intact", () => {
  const memory = new LinearMemory(1, 2);
  memory.bytes[123] = 91;
  let boots = 0;
  const sys = createSystem({ config: { maxTasks: 4, maxLinearMemoryPages: 2 }, guestBoot: {
    entry: "main", load(runtime) {
      ++boots;
      const linked = runtime.load(guestExitModule(SYS_RESET), undefined, {
        memories: [{ module: "A", name: "ram", memory }],
      });
      return linked.ok && boots === 1;
    },
  } });
  const old = sys.vsoc;
  sys.coos.runUntilIdle(8);
  assert.equal(boots, 2);
  assert.equal(old.destroyed, true);
  assert.equal(sys.vsoc.destroyed, true);
  assert.equal(sys.vsoc.currentExecContext, null);
  assert.equal(sys.vsoc.registeredModuleCount, 0);
  assert.equal(memory.bytes[123], 91);
  assert.equal(memory.bytes[4], 0);
  assert.equal(sys.coos.state, "operational");
  assert.ok(sys.coos.registerTask("unrelated", "runtime", () => "done").ok);
  sys.destroy();
});

test("TEST-SYS-03: shutdown rejects a request before exit and suppresses a pending restart", () => {
  for (const late of [false, true]) {
    const memory = new LinearMemory(1, 1);
    let boots = 0;
    const sys = createSystem({ guestBoot: { entry: "main", load(runtime) {
      ++boots;
      return runtime.load(guestExitModule(SYS_RESET), undefined, {
        memories: [{ module: "A", name: "ram", memory }],
      }).ok;
    } } });
    const old = sys.vsoc;
    if (late) {
      const reclaim = sys.memory.reclaimTaskResources.bind(sys.memory);
      sys.memory.reclaimTaskResources = (id, vm) => {
        reclaim(id, vm);
        if (vm) sys.shutdownServices();
      };
    } else {
      assert.ok(sys.shutdownServices());
    }
    sys.coos.runUntilIdle(8);
    assert.equal(boots, 1);
    assert.equal(old.destroyed, late);
    assert.equal(memory.bytes[4], late ? 0 : 42);
    sys.destroy();
  }
});
