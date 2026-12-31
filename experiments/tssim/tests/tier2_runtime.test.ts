import { registerShmTasks, sharedBlock, shmRoute } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { FLAG_RETURNED, FLAG_TRAP, TRAP_HOST, WasmTable, YIELD_REASON } from "../src/tier2_runtime/execution_context.ts";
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
  ERRNO_NOENT,
  ERRNO_NOSYS,
  ERRNO_PERM,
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
  WASI_FD_READ,
  WASI_FD_WRITE,
  WASI_PROC_EXIT,
  WASI_RANDOM_GET,
} from "../src/tier2_runtime/syscall.ts";
import { LinearMemory } from "../src/tier2_runtime/vmmio.ts";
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
  assert.ok(sys.vsoc.recover());

  assert.deepEqual(sys.vsoc.callExport("ld", [0xc000_100c]), { kind: "returned", values: [8] });
  assert.equal(sys.vsoc.callExport("st", [0xc000_100c, 42]).kind, "trap");
  assert.ok(sys.vsoc.recover());

  // Dynamic mmap ownership mismatch traps on Stage 3 SHM (FC=14, 0xE000_0000)
  const shm = sys.coos.runAsTask(taskB.value, () => sys.memory.allocateShared(16));
  assert.ok(shm.ok);
  mem.mapShared(0xe000_0000, shm.value.handle, sys.memory);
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
    registerShmTasks(sys.coos, 3);
    const block = sys.coos.runAsTask(1, () => sys.memory.allocateShared(64));
    assert.ok(block.ok);
    const handle = block.value.handle;
    mem.mapShared(base, handle, sys.memory);
    assert.ok(mem.loadU32(base, 1).ok);
    assert.deepEqual(mem.storeU32(base, 42, undefined), { ok: false, error: "owner_mismatch" });
    assert.deepEqual(mem.storeU32(base + 2 ** 32, 42, 1), { ok: false, error: "oob_access" });
    for (let i = 0; i < 3; i += 1) {
      const result = sys.vsoc.callExport("read", [-1]);
      assert.ok(result.kind === "trap");
      assert.equal(result.reason, "oob_access");
      assert.ok(sys.vsoc.recover());
    }
    // The effective address is 2^32 + base. Only the diagnostic word wraps.
    sys.logger.flush();
    const fault = sys.printk.byteRecords.find(r => r[1] === 0x0d && r[2] === 3);
    assert.ok(fault);
    assert.deepEqual([...fault.slice(8)], [0, 0, 0, 0xe0]);
    if (sys.jit) assert.ok(sys.jit.stats.handlerEntries > 0);
    assert.ok(sys.coos.runAsTask(3, () => sys.memory.allocateShared(64)).ok);
    assert.ok(sys.coos.runAsTask(1, () => sys.memory.releaseShared(block.value)).ok);
    assert.deepEqual(mem.loadU32(base, 1), { ok: false, error: "unregistered_page" });
    const moved = sys.coos.runAsTask(1, () => sys.memory.allocateShared(128));
    assert.ok(moved.ok && (moved.value.handle & 0xffff) === (handle & 0xffff) && moved.value.handle !== handle);
    const other = sys.coos.runAsTask(2, () => sys.memory.allocateShared(64));
    assert.ok(other.ok);
    sharedBlock(sys.memory, other.value.handle, 2, 64).fill(0xab);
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
  assert.equal(sys.vsoc.recover(), true);
  assert.equal(sys.vsoc.executionState, "stopped");
  assert.equal(sys.coos.state, "operational");
  assert.equal(sys.vsoc.callExport("boom").kind, "trap");
  assert.equal(sys.vsoc.reset(), false);
  assert.equal(sys.vsoc.recover(), true);
  assert.equal(sys.vsoc.executionState, "stopped");
  assert.equal(sys.coos.state, "operational");
  const mod = sys.vsoc.currentExecContext!.mod;
  sys.destroy();
  assert.equal(sys.coos.state, "shutdown");
  assert.equal(sys.vsoc.currentExecContext, null);
  for (const block of mod.blocks) {
    assert.equal(block.jit!.cacheReference, JIT_REF_UNOBSERVED);
  }
});

test("TEST-SYS-40/41/43/47/49: lookup and cached send distinguish PERM from NOENT without writing", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], config: { maxChannels: 64 } });
  const { coos, ipc } = sys;
  const client = coos.registerTask("client", "runtime", () => "yield");
  const denied = coos.registerTask("peer", "hal_uart", () => "yield");
  assert.ok(client.ok && denied.ok);
  const uri = "fireball://hal/uart/0";
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), client.value).ok);
  const mem = sys.vsoc.currentMemory!;
  const blocks = ipc.availableMessageBlocks;
  const sentinel = 0x12345678;
  function check(id: number, args: number[], errno: number, expected = sentinel) {
    assert.ok(mem.storeU32(160, sentinel, id).ok);
    const result = coos.runAsTask(id, () => sys.hostCalls.invoke("fireball", "fireball_call", args, mem, id));
    assert.deepEqual(result, { ok: true, value: { kind: "ok", value: errno } });
    assert.equal(mustOk(mem.loadU32(160, id)), expected);
    assert.equal(coos.getTaskState(id), "ready");
    assert.equal(ipc.availableMessageBlocks, blocks);
    assert.equal(coos.getChannelState(3), "none");
  }
  function lookup(name: string): number[] {
    const bytes = new TextEncoder().encode(name);
    assert.ok(mem.writeSlice(64, bytes).ok);
    return [IPC_LOOKUP, 64, bytes.length, 160];
  }
  check(client.value, lookup(uri), 0, 4);
  check(denied.value, lookup(uri), 63);
  check(denied.value, lookup(uri + "X"), 44);
  assert.ok(mem.writeSlice(64, new Uint8Array(8)).ok);
  check(denied.value, [IPC_SEND, 4, 64, 8, 160], ERRNO_PERM);
  check(client.value, [IPC_SEND, 4, 64, 8, 127], ERRNO_INVAL);
  check(client.value, [IPC_SEND, 4, 64, 8, 65532], ERRNO_FAULT);
  check(client.value, [IPC_SEND, 4, 65528, 8, 160], ERRNO_FAULT);
  check(client.value, [IPC_SEND, 64, 64, 8, 160], ERRNO_NOENT);
  check(client.value, [IPC_SEND, 4, 64, 65, 160], ERRNO_MSGSIZE);
  check(client.value, lookup(uri), 0, 4);
  sys.destroy();
});

test("fireball_call dispatches System, 8/32/bulk MMIO, IPC, WASI, NOSYS, and vdma_start", () => {
  const wasm = emitWasmModule({ types: [], memory: { initialPages: 1, maxPages: 4 }, functions: [] });
  const reg = new Uint8Array([9, 0, 0, 0]);
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], passthrough: {
    mode: "shared", bytes: reg, rights: { read: true, write: true },
    ops: {
      fixedWidth: 4,
      read(ctx) { const value = ctx[0]!; ctx[0] = 0; return value; },
      write() { assert.fail("unexpected register write"); },
    },
  } });
  const client = sys.coos.registerTask("client", "runtime", () => "yield");
  const server = sys.coos.registerTask("uart", "hal_uart", () => "yield", undefined, "fireball://hal/uart/0");
  assert.ok(client.ok && server.ok);
  assert.ok(sys.vsoc.load(wasm, client.value).ok);
  const mem = sys.vsoc.currentMemory!;

  assert.throws(() => sys.hal.mapBuffer(0, "tx"), /running COOS task/);
  const fb = (args: number[], taskId = client.value) =>
    sys.hostCalls.invoke("fireball", "fireball_call", args, mem, taskId);

  assert.deepEqual(fb([SYS_YIELD]), { ok: true, value: { kind: "yield", value: ERRNO_SUCCESS } });
  assert.deepEqual(fb([SYS_RESET]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });
  assert.deepEqual(fb([0x16]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });
  assert.deepEqual(fb([0xff]), { ok: true, value: { kind: "ok", value: ERRNO_NOSYS } });

  sys.coos.runAsTask(client.value, () => {
    const loan = sys.hal.mapBuffer(0, "tx");
    assert.ok(loan.ok);
    assert.deepEqual(fb([MMIO_WRITE32, 0xd000_0004, 0xdead_beef]), { ok: true, value: { kind: "ok", value: 0 } });
    assert.deepEqual(fb([MMIO_READ32, 0xd000_0004, 0]), { ok: true, value: { kind: "ok", value: 0 } });
    assert.deepEqual(mem.loadU32(0, client.value), { ok: true, value: 0xdead_beef });

    assert.deepEqual(fb([MMIO_WRITE8, 0xd000_0008, 0xab]), { ok: true, value: { kind: "ok", value: 0 } });
    assert.deepEqual(fb([MMIO_READ8, 0xd000_0008, 4]), { ok: true, value: { kind: "ok", value: 0 } });
    assert.deepEqual(mem.loadU32(4, client.value), { ok: true, value: 0xab });

    assert.ok(sys.hal.unmapBuffer(loan.value.handle).ok);
  });
  // A supplied ID cannot create a running task, even through the raw WASI forwarding path.
  assert.throws(() => fb([WASI_FD_WRITE, 1, 0, 1, 16]), /running COOS task/);
  assert.throws(() => sys.hostCalls.invoke("wasi_snapshot_preview1", "fd_read", [0, 0, 1, 16], mem, client.value),
    /running COOS task/);
  mem.rawBytes().set([32, 0, 0, 0, 1, 0, 0, 0]);
  sys.hal.setStdin(Uint8Array.of(65));
  sys.coos.runAsTask(client.value, () => {
    for (const [op, fd] of [[WASI_FD_READ, 0], [WASI_FD_WRITE, 1]] as const) {
      assert.deepEqual(fb([op, fd, 0, 1, 16]), { ok: true, value: { kind: "ok", value: 0 } });
      assert.deepEqual(mem.loadU8(0xd000_0000, client.value), { ok: false, error: "unregistered_page" });
    }
  });
  assert.equal(sys.hal.getStdoutText(), "A");
  // Reject unsupported bulk operations before sampling a read-to-clear register.
  const port = 0xf000_0000;
  for (const op of [MMIO_BULK_READ, MMIO_BULK_WRITE]) {
    assert.deepEqual(fb([op, port, 0, 4]), { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });
  }
  assert.deepEqual(sys.hostCalls.invoke("fireball", "vdma_start", [port, 0, 4], mem, client.value),
    { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
  assert.deepEqual(mem.copyMemory(0, port, 4, { transfer() { assert.fail("unexpected DMA handoff"); } }, client.value),
    { ok: false, error: "access_violation" });
  assert.deepEqual(fb([MMIO_READ32, port, 0xffff_ffff]), { ok: true, value: { kind: "ok", value: ERRNO_FAULT } });
  assert.equal(reg[0], 9);
  assert.deepEqual(fb([MMIO_READ32, port, 8]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(reg[0], 0);
  assert.deepEqual(mem.loadU32(8, client.value), { ok: true, value: 9 });

  mem.setAllowedRanges([{ base: 0xd000_0000, size: 0x100 }, { base: 0xe000_0000, size: 0x10000 }]);
  assert.deepEqual(fb([MMIO_WRITE32, 0xc000_2000, 1]), { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });

  const shm = sys.coos.runAsTask(client.value, () => sys.memory.allocateShared(64));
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
  assert.deepEqual(sharedBlock(sys.memory, shm.value.handle, client.value, 8).read().subarray(2, 8), new Uint8Array([1, 2, 3, 4, 5, 6]));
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

  assert.deepEqual(sys.coos.runAsTask(client.value, () => fb([IPC_SEND, hOut, 200, 65, 164])), {
    ok: true, value: { kind: "ok", value: ERRNO_MSGSIZE },
  });
  mem.writeSlice(200, new Uint8Array([10, 20, 30, 40, 7, 0, 0, 1]));
  const waiting = sys.coos.runAsTask(client.value, () => fb([IPC_SEND, hOut, 200, 8, 164]));
  assert.ok(waiting.ok && waiting.value.kind === "ipc_wait");
  assert.equal(waiting.value.resume(), undefined);
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 64, 224], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_INVAL },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 63, 284], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_MSGSIZE },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_RECV, 0, 220, 64, 284], server.value)), {
    ok: true, value: { kind: "ok", value: 0 },
  });
  assert.deepEqual(mem.loadU32(284, server.value), { ok: true, value: 8 });
  assert.deepEqual([...mustOk(mem.readSlice(220, 8))], [10, 20, 30, 40, 7, 0, 0, 1]);
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_REPLY, 0, -1], server.value)), {
    ok: true, value: { kind: "ok", value: ERRNO_INVAL },
  });
  assert.deepEqual(sys.coos.runAsTask(server.value, () => fb([IPC_REPLY, 0, 77], server.value)), {
    ok: true, value: { kind: "ok", value: 0 },
  });

  assert.equal(sys.coos.runAsTask(client.value, waiting.value.resume), ERRNO_SUCCESS);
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
  const shm = sys.coos.runAsTask(tid.value, () => sys.memory.allocateShared(32));
  assert.ok(shm.ok);
  sys.coos.runUntilIdle(10);
  assert.equal(sys.coos.getTaskState(tid.value), null);
  assert.equal(sys.memory.readSharedOwner(shm.value.handle), null);
  assert.equal(sys.vsoc.destroyed, true);
  assert.equal(sys.vsoc.registeredModuleCount, 0);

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
  assert.ok(sys.vsoc.recover());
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
  assert.equal(Object.keys(bindings).length, 5);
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
  assert.deepEqual(jitSys.vsoc.currentMemory!.loadU32(0xc000_100c, 1), { ok: true, value: 8 });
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
  const ipcSys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], mode: "interpreter" });
  const peerLog: string[] = [];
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
        .i32Const(IPC_SEND).i32Const(4).i32Const(64).i32Const(8).i32Const(16).i32Const(0).i32Const(0).call(0).op(OP.DROP)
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
  }, undefined, "fireball://hal/uart/0");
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

  // No boot configuration preserves RAM.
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
  assert.ok(modSys.runGuest("after_reset_rejection", "ok", []).ok);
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
  // #36: single FIFO handoff updates last_interrupt_event + lastRecoveryStrategy populated
  const ev = { vectorId: 0x0100, sourceId: 1, causeCode: 2, payload0: 3, payload1: 4 };
  assert.ok(modSys.coos.notifyInterrupt(ev));
  modSys.vsoc.deliverFromCoos(modSys.coos);
  assert.equal(modSys.vsoc.interruptDrops, 1);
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
      const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], mode });
      const mod = emitWasmModule({
        types: [{ params: Array(7).fill(VALTYPE_I32), results: [VALTYPE_I32] }, { params: [], results: [] }],
        imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
        memory: { initialPages: 1 },
        functions: [{ typeIndex: 1, locals: [], exportName: "main", body: new CodeBuilder()
          .i32Const(16).i32Const(99).i32Store(0)
          .i32Const(20).i32Const(98).i32Store(0)
          .i32Const(20).i32Const(IPC_SEND).i32Const(4).i32Const(64).i32Const(8)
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
        }, undefined, "fireball://hal/uart/0");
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

function emitProcExit(code: CodeBuilder, route: "direct" | "forwarded"): void {
  if (route === "direct") code.i32Const(-1).call(1);
  else code.i32Const(WASI_PROC_EXIT).i32Const(-1).i32Const(0).i32Const(0)
    .i32Const(0).i32Const(0).i32Const(0).call(0).op(OP.DROP);
  code.i32Const(8).i32Const(42).i32Store(0);
}

const exitImports: Pick<Parameters<typeof emitWasmModule>[0], "types" | "imports"> = {
  types: [
    { params: Array<typeof VALTYPE_I32>(7).fill(VALTYPE_I32), results: [VALTYPE_I32] },
    { params: [], results: [] },
    { params: [VALTYPE_I32], results: [] },
  ],
  imports: [
    { module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 },
    { module: "wasi_snapshot_preview1", name: "proc_exit", kind: "func", typeIndex: 2 },
  ] as const,
};

for (const route of ["direct", "forwarded"] as const) {
  test(`TEST-SYS-84: ${route} proc_exit preserves u32 status and retires the guest`, () => {
    const code = new CodeBuilder();
    emitProcExit(code, route);
    const guest = emitWasmModule({
      ...exitImports, memory: { initialPages: 1 },
      functions: [{ typeIndex: 1, locals: [], exportName: "main", body: code.bytes }],
    });
    for (const mode of ["interpreter", "jit", "debug"] as const) {
      const sys = createSystem({ mode, guestBoot: { entry: "main", load: rt => rt.load(guest).ok } });
      const old = sys.vsoc;
      const memory = old.currentMemory!;
      const outsider = route === "direct"
        ? sys.hostCalls.invoke("wasi_snapshot_preview1", "proc_exit", [11], memory, 1)
        : sys.hostCalls.invoke("fireball", "fireball_call", [WASI_PROC_EXIT, 11], memory, 1);
      assert.equal(mustOk(outsider).kind, "trap");
      assert.equal(old.destroyed, false);
      sys.coos.runUntilIdle(10);
      assert.equal(sys.vsoc, old);
      assert.equal(old.destroyed, true);
      assert.deepEqual(old.lastOutcome, { kind: "exit", code: 0xffff_ffff });
      assert.equal(old.registeredModuleCount, 0);
      assert.equal(mustOk(memory.loadU32(8, undefined)), 0);
      assert.equal(sys.runGuest("again", "main").ok, false);
      assert.equal(sys.coos.state, "operational");
      sys.destroy();
    }
  });
}

test("TEST-SYS-48: an unbound guest cannot select a UART by role or handle", () => {
  const code = new CodeBuilder()
    .i32Const(16).i32Const(99).i32Store(0)
    .i32Const(20).i32Const(IPC_RECV).i32Const(3).i32Const(32).i32Const(64)
    .i32Const(16).i32Const(0).i32Const(0).call(0).i32Store(0);
  const guest = emitWasmModule({
    ...exitImports,
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 1, locals: [], exportName: "main", body: code.bytes }],
  });
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
  assert.ok(sys.vsoc.load(guest).ok);
  assert.throws(() => sys.runGuest("receiver", "main", [], "hal_uart", "fireball://hal/uart/1"),
    /matching service route/);
  const receiver = sys.runGuest("receiver", "main", [], "hal_uart");
  assert.ok(receiver.ok);
  sys.coos.runUntilIdle(5);
  assert.equal(sys.coos.getTaskState(receiver.value), null);
  assert.equal(sys.coos.getChannelState(3), "none");
  assert.equal(mustOk(sys.vsoc.currentMemory!.loadU32(20, receiver.value)), ERRNO_PERM);
  assert.equal(mustOk(sys.vsoc.currentMemory!.loadU32(16, receiver.value)), 99);
  sys.destroy();

  const uri = "fireball://hal/uart/0";
  const bound = createSystem({ guestBoot: {
    entry: "main", load: runtime => runtime.load(guest).ok, receiver: { uri, role: "hal_uart", channel: 4 },
  } });
  bound.coos.runUntilIdle(5);
  // The same guest passes 3. Management assigned channel 4 via the URI.
  assert.equal(bound.coos.getChannelState(3), "none");
  assert.equal(bound.coos.getChannelState(4), "recv");
  bound.destroy();
});

for (const action of ["reply", "repeat", "direct", "forwarded", "return", "fallthrough"] as const) {
  const name = action === "repeat" ? "TEST-SYS-53: second IPC_RECV traps and cancels"
    : action === "reply" ? "TEST-SYS-45: IPC_RECV waits for delivery"
    : action === "return" || action === "fallthrough" ? `TEST-SYS-54: ${action} before reply traps and cancels`
    : `TEST-SYS-84: ${action} proc_exit before reply traps and cancels`;
  const modes = action === "reply" || action === "return" || action === "fallthrough"
    ? ["interpreter", "jit", "debug"] as const : ["interpreter"] as const;
  for (const mode of modes) test(`${name} (${mode})`, () => {
    const code = new CodeBuilder()
      .i32Const(20).i32Const(98).i32Store(0)
      .i32Const(20).i32Const(IPC_RECV).i32Const(0).i32Const(32).i32Const(64)
      .i32Const(16).i32Const(0).i32Const(0).call(0).i32Store(0);
    if (action === "direct" || action === "forwarded") {
      emitProcExit(code, action);
    } else if (action === "repeat") {
      code.i32Const(IPC_RECV).i32Const(0).i32Const(32).i32Const(64)
        .i32Const(16).i32Const(0).i32Const(0).call(0).op(OP.DROP);
    } else if (action === "return") {
      code.op(OP.RETURN);
    } else if (action === "reply") {
      // An internal return must preserve the request for the caller.
      code.call(4);
      // TEST-SYS-02/03: both rejections must preserve the request for IPC_REPLY.
      code.i32Const(28).i32Const(SYS_HALT).i32Const(0).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).i32Const(0).call(0).i32Store(0);
      code.i32Const(24).i32Const(SYS_RESET).i32Const(0).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).i32Const(0).call(0).i32Store(0);
      code.i32Const(IPC_REPLY).i32Const(0).i32Const(77).i32Const(0).i32Const(0)
        .i32Const(0).i32Const(0).call(0).op(OP.DROP);
    }
    const guest = emitWasmModule({
      ...exitImports,
      memory: { initialPages: 1 },
      functions: [
        { typeIndex: 1, locals: [], exportName: "boot", body: [] },
        { typeIndex: 1, locals: [], exportName: "main", body: code.bytes },
        { typeIndex: 1, locals: [], body: new CodeBuilder().op(OP.RETURN).bytes },
      ],
    });
    const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }], mode, guestBoot: {
      entry: "boot", load: runtime => runtime.load(guest).ok,
    } });
    sys.coos.runUntilIdle(5);
    const receiver = sys.runGuest("receiver", "main", [], "hal_uart", "fireball://hal/uart/0");
    assert.ok(receiver.ok);
    sys.coos.runUntilIdle(5);
    assert.equal(sys.coos.getTaskState(receiver.value), "blocked_recv");
    const ctx = sys.vsoc.currentExecContext!;
    assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [20]);
    const read = (off: number) => mustOk(sys.vsoc.currentMemory!.loadU32(off, receiver.value));
    assert.equal(read(20), 98);
    let resumed = 0;
    const sender = sys.coos.registerTask("client", "runtime", () => {
      resumed++;
      return "done";
    });
    assert.ok(sender.ok);
    const sent = sys.coos.runAsTask(sender.value, () => sys.ipc.sendMessage(3, [{ typeScope: 1, keyId: 9, value: 123 }]));
    assert.ok(sent.ok);
    sys.coos.runUntilIdle(20);
    assert.equal(resumed, 1);
    assert.equal(read(20), ERRNO_SUCCESS);
    assert.equal(read(16), 8);
    assert.equal(read(32), 123);
    assert.equal(read(36), 0x01000009);
    assert.equal(ctx.resumeIpc, undefined);
    assert.equal(sys.coos.getTaskState(receiver.value), null);
    if (action !== "reply") {
      const outcome = sys.vsoc.lastOutcome;
      assert.ok(outcome?.kind === "trap");
      if (action === "return" || action === "fallthrough") {
        assert.match(outcome.reason, /entry returned before IPC reply/);
        assert.equal(outcome.trapCode, TRAP_HOST);
        assert.equal(ctx.runtime_flags & (FLAG_RETURNED | FLAG_TRAP), FLAG_TRAP);
        assert.equal(sys.vsoc.executionState, "trapped");
        assert.equal(sys.coos.state, "operational");
        assert.deepEqual(sys.runGuest("premature", "boot"), { ok: false, error: "guest_trapped" });
        assert.equal(sys.vsoc.lastOutcome, outcome);
        let ran = false;
        assert.ok(sys.coos.registerTask("unrelated", "runtime", () => { ran = true; return "done"; }).ok);
        sys.coos.runUntilIdle(5);
        assert.equal(ran, true);
        assert.equal(sys.vsoc.executionState, "trapped");
        assert.equal(sys.vsoc.recover(), true);
        assert.ok(sys.runGuest("recovered", "boot").ok);
        sys.coos.runUntilIdle(5);
        assert.equal(sys.vsoc.lastOutcome?.kind, "returned");
      } else {
        assert.match(outcome.reason, action === "repeat" ? /IPC receive before reply/ : /proc_exit while IPC/);
      }
      assert.equal(read(8), 0);
      assert.equal(sent.value.cancelled, true);
      assert.equal(sys.coos.getTaskState(sender.value), null);
    } else {
      assert.equal(read(28), ERRNO_BUSY);
      assert.equal(read(24), ERRNO_BUSY);
      assert.equal(sent.value.responseCode, 77);
      assert.equal(sys.coos.state, "operational");
      assert.equal(sys.vsoc.lastOutcome?.kind, "returned");
      assert.ok(sys.runGuest("next", "boot").ok);
      sys.coos.runUntilIdle(5);
      assert.equal(sys.vsoc.currentExecContext, ctx);
      assert.equal(sys.vsoc.lastOutcome?.kind, "returned");
    }
    sys.destroy();
  });
}

function guestExitModule(op?: typeof SYS_HALT | typeof SYS_RESET, capture = false): Uint8Array {
  const body = new CodeBuilder();
  if (op !== undefined) {
    if (capture) body.i32Const(8);
    body.i32Const(op).i32Const(0).i32Const(0).i32Const(0)
      .i32Const(0).i32Const(0).i32Const(0).call(0);
    if (capture) body.i32Store(0);
    else body.op(OP.DROP);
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
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }],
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
    const sys = createSystem({ mode, config: { maxTasks: mode === "debug" ? 7 : 6, maxLinearMemoryPages: 2, maxModules: 3 },
      guestBoot: { entry: "main", load(runtime) {
        boots++;
        return runtime.load(provider, undefined, { moduleName: "A" }).ok &&
          runtime.load(independent, undefined, { moduleName: "B" }).ok &&
          runtime.load(guestExitModule(boots === 1 ? SYS_RESET : undefined)).ok;
      } },
    });
    const old = sys.vsoc;
    const mem = old.currentMemory!;
    const closeOutput = () => sys.hostCalls.invoke("wasi_snapshot_preview1", "fd_close",
      [1], sys.vsoc.currentMemory!, 1);
    assert.deepEqual(closeOutput(), { ok: true, value: { kind: "ok", value: 0 } });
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
    assert.deepEqual(closeOutput(), { ok: true, value: { kind: "ok", value: 0 } });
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
    assert.deepEqual(closeOutput(), { ok: true, value: { kind: "ok", value: 0 } });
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
  const sys = createSystem({ config: { maxTasks: 6, maxLinearMemoryPages: 2 }, guestBoot: {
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

for (const action of ["destroy", "shutdownServices", "stopService"] as const) {
  test(`TEST-VSOC-83: manual entry during and after ${action}`, () => {
    const memory = new LinearMemory(1, 1);
    let calls = 0, registrations = 0, loans = 0, entries = 0;
    const sys = createSystem({ services: [{ name: "worker", step() {
      calls++;
      if (action === "destroy") sys.destroy();
      else if (action === "shutdownServices") assert.equal(sys.shutdownServices(), false);
      else assert.equal(sys.stopService("worker"), false);
      assert.equal(sys.vsoc.destroyed, false);
      const before = sys.coos.getTaskStates();
      const attempt = sys.runGuest("manual", "main");
      if (action === "stopService") assert.ok(attempt.ok);
      else {
        assert.deepEqual(attempt, { ok: false, error: "guest_busy" });
        assert.deepEqual(sys.coos.getTaskStates(), before);
      }
      return "yield";
    } }] });
    assert.ok(sys.vsoc.load(guestExitModule(), undefined, {
      memories: [{ module: "A", name: "ram", memory }],
    }).ok);
    const register = sys.coos.registerTask.bind(sys.coos);
    const acquire = sys.memory.acquireTaskHeap.bind(sys.memory);
    const prepare = sys.vsoc.prepareExport.bind(sys.vsoc);
    sys.coos.registerTask = (...args) => { registrations++; return register(...args); };
    sys.memory.acquireTaskHeap = (...args) => { loans++; return acquire(...args); };
    sys.vsoc.prepareExport = (...args) => { entries++; return prepare(...args); };
    sys.coos.runUntilIdle(12);
    assert.equal(calls, 1);
    if (action === "stopService") {
      assert.equal(memory.bytes[4], 42);
      assert.deepEqual([registrations, loans, entries], [1, 1, 1]);
      assert.ok(sys.runGuest("again", "main").ok);
    } else {
      assert.equal(sys.vsoc.destroyed, action === "destroy");
      assert.deepEqual(sys.runGuest("again", "main"), {
        ok: false, error: action === "destroy" ? "task_not_found" : "guest_busy",
      });
      assert.deepEqual([registrations, loans, entries], [0, 0, 0]);
      assert.equal(memory.bytes[4], 0);
    }
    sys.destroy();
  });
}

test("TEST-SYS-03: shutdown rejects a request before exit and suppresses a pending restart", () => {
  for (const late of [false, true]) {
    const memory = new LinearMemory(1, 1);
    let boots = 0;
    const sys = createSystem({ guestBoot: { entry: "main", load(runtime) {
      ++boots;
      return runtime.load(guestExitModule(SYS_RESET, true), undefined, {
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
    assert.equal(new DataView(memory.bytes.buffer, memory.bytes.byteOffset).getUint32(8, true), late ? 0 : 10); // BUSY
    sys.destroy();
  }
});

for (const waiting of [false, true]) {
  test(`TEST-SYS-56: damaged request traps and releases sender, waiting=${waiting}`, () => {
    const code = new CodeBuilder().i32Const(20).i32Const(99).i32Store(0)
      .i32Const(20).i32Const(IPC_RECV).i32Const(0).i32Const(32).i32Const(64)
      .i32Const(16).i32Const(0).i32Const(0).call(0).i32Store(0);
    const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
    const { ipc, coos, vsoc } = sys;
    const uri = "fireball://hal/uart/0";
    assert.ok(vsoc.load(emitWasmModule({
      ...exitImports, memory: { initialPages: 1 },
      functions: [{ typeIndex: 1, locals: [], exportName: "main", body: code.bytes }],
    })).ok);
    const receiver = sys.runGuest("uart", "main", [], "hal_uart", uri);
    assert.ok(receiver.ok);
    if (waiting) {
      coos.runUntilIdle(5);
      assert.equal(coos.getTaskState(receiver.value), "blocked_recv");
    }
    const receive = ipc.receiveMessage.bind(ipc);
    ipc.receiveMessage = (...args) => {
      const got = receive(...args);
      if (got.ok) got.value.entries.push({ typeScope: 0xff, keyId: 2, value: 0 }); // Corrupt after Grant.
      return got;
    };
    let resumed = 0;
    const sender = coos.registerTask("client", "runtime", () => { resumed++; return "done"; });
    assert.ok(sender.ok);
    const blocks = ipc.availableMessageBlocks;
    const sent = coos.runAsTask(sender.value, () => ipc.sendMessage(3, [{ typeScope: 1, keyId: 1, value: 1 }]));
    assert.ok(sent.ok);
    coos.runUntilIdle(10);
    const outcome = vsoc.lastOutcome;
    assert.ok(outcome?.kind === "trap" && outcome.trapCode === TRAP_HOST);
    assert.match(outcome.reason, /IPC receive invariant/);
    assert.equal(mustOk(vsoc.currentMemory!.loadU32(20, receiver.value)), 99);
    assert.equal(coos.getTaskState(receiver.value), null);
    assert.equal(sent.value.cancelled, true);
    assert.equal(resumed, 1);
    assert.equal(coos.hasRequest(3), false);
    assert.equal(ipc.availableMessageBlocks, blocks);
    sys.destroy();
  });
}

test("TEST-SYS-57/58: typed guest KV validates every RESOURCE before transfer and exports the granted handle", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
  const { coos, memory, ipc, vsoc } = sys;
  const uri = "fireball://hal/uart/0";
  const a = coos.registerTask("client", "runtime", () => "yield");
  const b = coos.registerTask("server", "hal_uart", () => "yield", undefined, uri);
  assert.ok(a.ok && b.ok);
  const sender = a.value, receiver = b.value;
  assert.ok(vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), sender).ok);
  const mem = vsoc.currentMemory!;
  const owned = coos.runAsTask(sender, () => memory.allocateShared(8));
  const foreign = coos.runAsTask(receiver, () => memory.allocateShared(8));
  assert.ok(owned.ok && foreign.ok);
  const handle = owned.value.handle;
  const blocks = ipc.availableMessageBlocks;
  const invoke = (id: number, args: number[]) => coos.runAsTask(id, () =>
    sys.hostCalls.invoke("fireball", "fireball_call", args, mem, id));
  const wire = new Uint8Array(64);
  const view = new DataView(wire.buffer);
  const entry = (index: number, key: number, value: number) => {
    view.setUint32(8 * index, value, true);
    view.setUint32(8 * index + 4, key, true);
  };
  function send(length: number) {
    assert.ok(mem.writeSlice(65, wire).ok);
    return invoke(sender, [IPC_SEND, 4, 65, length, 144]);
  }
  entry(0, 0x41000007, handle);
  assert.ok(mem.storeU32(144, 99, sender).ok);
  for (const [key, value, length] of [
    [0x01000007, 1, 15], [0x41000007, foreign.value.handle, 16],
    [0x41000008, handle, 16], [0x41000008, foreign.value.handle, 16],
    [0x41000008, handle & 0xffff, 16], [0x41000008, handle + 0x10000, 16],
    [0x42000008, handle, 16], [0xff000008, 1, 16],
  ] as const) {
    entry(1, key, value);
    assert.deepEqual(send(length), { ok: true, value: { kind: "ok", value: ERRNO_INVAL } });
    assert.equal(memory.readSharedOwner(handle), sender);
    assert.equal(memory.readSharedOwner(foreign.value.handle), receiver);
    assert.equal(ipc.availableMessageBlocks, blocks);
    assert.equal(coos.hasRequest(3), false);
    assert.equal(mustOk(mem.loadU32(144, sender)), 99);
  }
  // The same 24-bit ID and value in a different scope is a distinct scalar.
  entry(1, 0x01000007, handle);
  for (let i = 2; i < 8; i++) entry(i, 0x21000000 + i * 7, i);
  const pending = send(64);
  assert.ok(pending.ok && pending.value.kind === "ipc_wait");
  assert.equal(memory.readSharedOwner(handle), 0xff);
  assert.deepEqual(invoke(receiver, [IPC_RECV, 0, 201, 64, 272]),
    { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(mustOk(mem.loadU32(272, receiver)), 64);
  const bytes = mustOk(mem.readSlice(201, 64));
  const received = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(received.getUint32(0, true), handle);
  assert.equal(received.getUint32(4, true), 0x01000007);
  for (let i = 1; i <= 6; i++) {
    assert.equal(received.getUint32(8 * i, true), i + 1);
    assert.equal(received.getUint32(8 * i + 4, true), 0x21000000 + (i + 1) * 7);
  }
  assert.equal(received.getUint32(60, true), 0x41000007);
  const granted = received.getUint32(56, true);
  assert.notEqual(granted, handle);
  assert.ok(coos.runAsTask(receiver, () => memory.claimShared(granted)).ok);
  assert.deepEqual(invoke(receiver, [IPC_REPLY, 0, 77]), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(coos.runAsTask(sender, pending.value.resume), ERRNO_SUCCESS);
  assert.equal(mustOk(mem.loadU32(144, sender)), 77);
  assert.equal(memory.readSharedOwner(handle), sender);
  assert.equal(mustOk(mem.loadU32(148, sender)), 64);
  assert.equal(mustOk(mem.loadU32(65, sender)), handle);
  const returned = mustOk(mem.loadU32(121, sender));
  assert.ok(!coos.runAsTask(sender, () => memory.claimShared(handle)).ok && coos.runAsTask(sender, () => memory.claimShared(returned)).ok);

  // An empty request still reserves all eight slots. Only the live prefix
  // is copied back to the guest.
  const empty = send(0);
  assert.ok(empty.ok && empty.value.kind === "ipc_wait");
  coos.runAsTask(receiver, () => {
    const request = mustOk(ipc.receiveMessage());
    request.entries.push({ typeScope: 1, keyId: 4, value: 123 });
    assert.equal(ipc.replyMessage(request, 78), "success");
  });
  assert.equal(coos.runAsTask(sender, empty.value.resume), ERRNO_SUCCESS);
  assert.equal(mustOk(mem.loadU32(148, sender)), 8);
  assert.deepEqual(mustOk(mem.readSlice(73, 56)), wire.subarray(8));

  // TEST-SYS-58: use only guest hostcalls to extend a request. A rejected
  // attempt must not consume any slot or revoke any resource.
  entry(0, 0x01000004, 123);
  const waiting = send(8);
  assert.ok(waiting.ok && waiting.value.kind === "ipc_wait");
  const result = (value: number) => ({ ok: true, value: { kind: "ok", value } });
  assert.deepEqual(invoke(receiver, [IPC_RECV, 0, 201, 64, 272]), result(0));
  const reply = (off: number, len: number) => invoke(receiver, [IPC_REPLY, 0, 78, off, len]);
  assert.deepEqual(reply(65532, 8), result(ERRNO_FAULT));
  assert.deepEqual(reply(201, 7), result(ERRNO_INVAL));
  assert.deepEqual(reply(201, 8), result(ERRNO_INVAL)); // duplicate request key
  entry(0, 0x41000003, foreign.value.handle);
  entry(1, 0x41000009, returned);
  assert.ok(mem.writeSlice(201, wire).ok);
  assert.deepEqual(reply(201, 16), result(ERRNO_INVAL)); // second resource belongs to sender
  assert.equal(memory.readSharedOwner(foreign.value.handle), receiver);
  for (let i = 1; i < 8; i++) entry(i, 0x21000000 + i, i);
  assert.ok(mem.writeSlice(201, wire).ok);
  assert.deepEqual(reply(201, 64), result(ERRNO_MSGSIZE));
  assert.equal(ipc.availableMessageBlocks, blocks - 1);
  assert.equal(coos.getTaskState(sender), "blocked_send");
  assert.deepEqual(reply(201, 56), result(0));
  assert.equal(coos.runAsTask(sender, waiting.value.resume), ERRNO_SUCCESS);
  assert.equal(mustOk(mem.loadU32(148, sender)), 64);
  assert.equal(mustOk(mem.loadU32(65, sender)), 123);
  for (let i = 1; i <= 6; i++) assert.equal(mustOk(mem.loadU32(65 + i * 8, sender)), i);
  const added = mustOk(mem.loadU32(121, sender));
  assert.notEqual(added, foreign.value.handle);
  assert.ok(coos.runAsTask(sender, () => memory.claimShared(added)).ok);

  // TEST-SYS-52: restore in request order even though delivery sorts keys.
  entry(0, 0x41000007, returned);
  entry(1, 0x01000007, returned);
  entry(2, 0x41000001, added);
  const cancelled = send(24);
  assert.ok(cancelled.ok && cancelled.value.kind === "ipc_wait");
  coos.runAsTask(receiver, () => assert.ok(ipc.receiveMessage().ok));
  assert.ok(coos.terminateTask(receiver).ok);
  assert.equal(coos.runAsTask(sender, cancelled.value.resume), ERRNO_CANCELED);
  assert.equal(mustOk(mem.loadU32(144, sender)), 78);
  assert.equal(mustOk(mem.loadU32(148, sender)), 64);
  assert.equal(mustOk(mem.loadU32(73, sender)), returned);
  for (const [off, old] of [[65, returned], [81, added]] as const) {
    const restored = mustOk(mem.loadU32(off, sender));
    assert.equal(restored & 0xffff, old & 0xffff);
    assert.ok(!coos.runAsTask(sender, () => memory.claimShared(old)).ok && coos.runAsTask(sender, () => memory.claimShared(restored)).ok);
  }
  assert.equal(ipc.availableMessageBlocks, blocks);
  sys.destroy();
});

test("TEST-VMMIO-33: exclusive device authenticates COOS, reclaims before task ID reuse", () => {
  const readOnly = { read: true, write: false };
  let reads = 0;
  const bytes = new Uint8Array([42, 0, 0, 0]);
  const sys = createSystem({ passthrough: {
    mode: "exclusive", bytes, rights: readOnly,
    ops: {
      fixedWidth: 4,
      read(ctx) { reads++; return ctx[0]!; },
      write() { assert.fail("read-only resource"); },
    },
  } });
  const task = (name: string) => sys.coos.registerTask(name, "runtime", () => "yield");
  const a = task("borrower");
  const b = task("other");
  assert.ok(a.ok && b.ok);
  assert.ok(sys.vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), a.value).ok);
  const m = sys.vsoc.currentMemory!;
  const port = sys.config.vsocPassthroughBase;
  const readAsA = () => sys.hostCalls.invoke("fireball", "fireball_call", [MMIO_READ32, port, 0], m, a.value);
  const absent = { ok: false, error: "unregistered_page" };
  assert.deepEqual(m.loadU32(port, a.value), absent);
  assert.equal(m.lendPassthrough(readOnly), false);
  sys.coos.runAsTask(a.value, () => {
    assert.equal(m.lendPassthrough({ read: true, write: true }), false);
    assert.ok(m.lendPassthrough(readOnly));
    assert.deepEqual(m.loadU32(port, a.value), { ok: true, value: 42 });
    assert.deepEqual(readAsA(), { ok: true, value: { kind: "ok", value: ERRNO_SUCCESS } });
    assert.equal(m.storeU32(port, 0, a.value).ok, false);
    assert.equal(m.loadU32(port, undefined).ok, false);
  });
  assert.equal(m.loadU32(port, a.value).ok, false);
  sys.coos.runAsTask(b.value, () => {
    assert.equal(m.lendPassthrough(readOnly), false);
    assert.equal(m.returnPassthrough(), false);
    assert.equal(m.loadU32(port, a.value).ok, false);
    assert.deepEqual(readAsA(), { ok: true, value: { kind: "ok", value: ERRNO_ACCES } });
  });
  assert.equal(reads, 2);
  assert.ok(sys.coos.terminateTask(a.value).ok);
  const next = task("replacement");
  assert.ok(next.ok && next.value === a.value);
  sys.coos.runAsTask(next.value, () => {
    assert.deepEqual(m.loadU32(port, next.value), absent);
    assert.ok(m.lendPassthrough(readOnly));
    assert.ok(m.loadU32(port, next.value).ok);
    assert.ok(m.returnPassthrough());
    assert.deepEqual(m.loadU32(port, next.value), absent);
    assert.ok(m.lendPassthrough(readOnly));
  });
  assert.equal(reads, 3);
  assert.equal(bytes[0], 42);
  sys.destroy();
  assert.deepEqual(m.loadU32(port, a.value), absent);
});

test("TEST-MEM-41: automatic loop yields preserve an exclusive SHM loan until explicit handoff", () => {
  const base = 0xe000_0000;
  const wasm = emitWasmModule({
    types: [{ params: [VALTYPE_I32], results: [] }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "produce",
      body: new CodeBuilder().loop()
        .i32Const(base | 0).localGet(0).i32Store()
        .localGet(0).i32Const(1).op(OP.I32_SUB).localTee(0).brIf(0).end().bytes }],
  });
  for (const mode of ["interpreter", "jit"] as const) {
    const { coos, ipc, vsoc, memory, jit } = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }], mode, config: { loopBackedgeYieldThreshold: 2, jitHotThreshold: 1 } });
    assert.ok(vsoc.load(wasm, 1).ok);
    const space = vsoc.currentMemory!;
    const { send } = shmRoute(coos, ipc);
    const block = coos.runAsTask(1, () => memory.allocateShared(4));
    assert.ok(block.ok);
    const { handle } = block.value;
    const initial = memory.sharedMapping(handle);
    assert.ok(initial);
    let out = vsoc.callExport("produce", [7]);
    for (const value of [6, 4, 2]) {
      assert.ok(out.kind === "yield" && out.reason === YIELD_REASON.backedge);
      assert.equal(memory.sharedMapping(handle), initial);
      assert.deepEqual(space.loadU32(base, 1), { ok: true, value });
      assert.deepEqual(space.loadU32(base, 2), { ok: false, error: "owner_mismatch" });
      out = vsoc.resume();
    }
    assert.equal(out.kind, "returned");
    if (mode === "jit") assert.ok(jit && jit.stats.handlerEntries > 0);
    const request = send(handle);
    assert.deepEqual(space.loadU32(base, 1), { ok: false, error: "unregistered_page" });
    request.receive();
    assert.deepEqual(space.loadU32(base, 2), { ok: true, value: 1 });
    assert.deepEqual(space.storeU32(base, 9, 1), { ok: false, error: "owner_mismatch" });
  }
});

test("TEST-MEM-34: guest IPC selects the current loan with an equal saved u32 after wrap", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/0", role: "hal_uart", channel: 3 }] });
  const { coos, memory, ipc, vsoc } = sys;
  const uri = "fireball://hal/uart/0";
  const a = mustOk(coos.registerTask("client", "runtime", () => "yield"));
  const b = mustOk(coos.registerTask("server", "hal_uart", () => "yield", undefined, uri));
  mustOk(vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), a));
  const mem = vsoc.currentMemory!;
  const invoke = (id: number, args: number[]) => coos.runAsTask(id, () =>
    mustOk(sys.hostCalls.invoke("fireball", "fireball_call", args, mem, id)));
  const fresh = coos.runAsTask(a, () => {
    let view = mustOk(memory.allocateShared(8));
    mustOk(mem.storeU32(64, view.handle, a));
    mustOk(mem.storeU32(68, 0x41000007, a));
    for (let i = 0; i < sys.config.maxLoanIds; i++) {
      mustOk(memory.releaseShared(view));
      view = mustOk(memory.allocateShared(8));
    }
    assert.equal(mustOk(mem.loadU32(64, a)), view.handle);
    mustOk(mem.storeU8(0xe0000000, 61, a));
    return view;
  });
  const pending = invoke(a, [IPC_SEND, 4, 64, 8, 144]);
  assert.ok(pending.kind === "ipc_wait");
  assert.equal(memory.sharedMapping(fresh), null);
  assert.deepEqual(invoke(b, [IPC_RECV, 0, 201, 64, 272]), { kind: "ok", value: 0 });
  assert.equal(mustOk(mem.loadU8(0xe0000000, b)), 61);
  // No host wrapper is claimed on behalf of the guest before its reply.
  assert.deepEqual(invoke(b, [IPC_REPLY, 0, 77]), { kind: "ok", value: 0 });
  assert.equal(coos.runAsTask(a, pending.resume), ERRNO_SUCCESS);
  coos.runAsTask(a, () => {
    assert.equal(mustOk(mem.loadU32(144, a)), 77);
    const returned = mustOk(memory.claimShared(mustOk(mem.loadU32(64, a))));
    assert.equal(memory.releaseShared(fresh).ok, false);
    assert.equal(mustOk(mem.loadU8(0xe0000000, a)), 61);
    mustOk(memory.releaseShared(returned));
  });
  sys.destroy();
});

test("TEST-SYS-03/TEST-SVC-17: a pending individual stop survives guest restart", () => {
  let boots = 0;
  const sys = createSystem({ ipcRoutes: [{ uri: "user", role: "core_service", channel: 3 }],
    services: [
      { name: "provider", step: () => "yield" },
      { name: "user", dependencies: ["provider"], step: () => {
        if (boots < 2) return "yield";
        const got = sys.ipc.receiveMessage();
        if (!got.ok) return "blocked";
        sys.ipc.replyMessage(got.value, 77);
        return "yield";
      } },
    ],
    guestBoot: { entry: "main", load(runtime) {
      ++boots;
      return runtime.load(guestExitModule(boots === 1 ? SYS_RESET : undefined), undefined, {
        memories: [{ module: "A", name: "ram", memory: new LinearMemory(1, 1) }],
      }).ok;
    } },
  });
  const client = mustOk(sys.coos.registerTask("client", "runtime", () => "yield"));
  const sent = mustOk(sys.coos.runAsTask(client, () => sys.ipc.sendMessage(3, [])));
  assert.equal(sys.stopService("provider"), false);
  assert.equal(sys.stopService("user"), false);
  sys.coos.runUntilIdle(20);
  assert.equal(boots, 2);
  assert.equal(sent.responseCode, 77);
  assert.equal(sys.servicePhase("provider"), null);
  assert.equal(sys.servicePhase("user"), null);
  sys.destroy();
});

// TEST-SYS-91: expected guest-visible words come from the operation and ABI tables.
function rejectionFixture() {
  const uri = "fireball://hal/uart/0";
  const sys = createSystem({ ipcRoutes: [{ uri, role: "hal_uart", channel: 3 }] });
  const { coos, vsoc } = sys;
  const client = mustOk(coos.registerTask("client", "runtime", () => "yield"));
  const server = mustOk(coos.registerTask("receiver", "hal_uart", () => "yield", undefined, uri));
  assert.ok(vsoc.load(emitWasmModule({ types: [], memory: { initialPages: 1 }, functions: [] }), client).ok);
  const mem = vsoc.currentMemory!;
  const ram = mem.rawBytes();
  ram.fill(0xa5);
  const words = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  const invoke = (id: number, ...args: number[]) => coos.runAsTask(id, () =>
    sys.hostCalls.invoke("fireball", "fireball_call", args, mem, id));
  function reject(errno: number, id: number, ...args: number[]) {
    const before = ram.slice();
    const blocks = sys.ipc.availableMessageBlocks;
    const state = coos.getChannelState(3);
    assert.deepEqual(invoke(id, ...args), { ok: true, value: { kind: "ok", value: errno } });
    assert.deepEqual(ram, before);
    assert.equal(sys.ipc.availableMessageBlocks, blocks);
    assert.equal(coos.getChannelState(3), state);
    assert.equal(coos.getTaskState(id), "ready");
  }
  return { sys, coos, client, server, mem, ram, words, invoke, reject, uri };
}

test("ABI rejection: byte and bulk MMIO check the correct RAM endpoint before access", t => {
  const { sys, coos, mem, ram, client, invoke, reject, words } = rejectionFixture();
  const loan = mustOk(coos.runAsTask(client, () => sys.memory.allocateShared(8)));
  const block = sharedBlock(sys.memory, loan.handle, client, 8);
  for (let i = 0; i < 8; i++) block.write(i, 17 + i);
  const image = block.read();
  const addr = 0xe000_0000;
  const read = t.mock.method(mem, "loadU8");
  const write = t.mock.method(mem, "storeU8");
  const short = ram.length - 3;
  reject(21, client, MMIO_READ8, addr, short);
  assert.equal(read.mock.callCount(), 0);
  reject(21, client, MMIO_BULK_READ, addr, short, 4);
  reject(21, client, MMIO_BULK_WRITE, addr, short, 4);
  mem.setAllowedRanges([{ base: addr + 1, size: 7 }]);
  reject(2, client, MMIO_WRITE8, addr, 0xff);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(block.read(), image);
  assert.equal(sys.memory.readSharedOwner(loan.handle), client);
  const ok = { ok: true, value: { kind: "ok", value: 0 } };
  mem.setAllowedRanges([{ base: addr, size: 8 }]);
  assert.deepEqual(invoke(client, MMIO_READ8, addr, short - 1), ok);
  assert.equal(words.getUint32(short - 1, true), 17);
  assert.deepEqual(invoke(client, MMIO_WRITE8, addr, 0xff), ok);
  assert.equal(block.read()[0], 255);
  assert.deepEqual(invoke(client, MMIO_BULK_READ, addr, short - 1, 4), ok);
  assert.deepEqual(ram.slice(-4), Uint8Array.of(255, 18, 19, 20));
  assert.deepEqual(invoke(client, MMIO_BULK_WRITE, addr + 4, short - 1, 4), ok);
  assert.deepEqual(block.read().slice(4), ram.slice(-4));
  sys.destroy();
});

test("ABI rejection: lookup and receive reject each short range before routing or waiting", t => {
  const { sys, client, server, ram, words, invoke, reject, uri } = rejectionFixture();
  const name = new TextEncoder().encode(uri);
  ram.set(name, 0);
  const lookup = t.mock.method(sys.ipc, "lookupService");
  const receive = t.mock.method(sys.ipc, "receiveMessage");
  reject(21, client, IPC_LOOKUP, ram.length - name.length + 1, name.length, 64);
  reject(21, client, IPC_LOOKUP, 0, name.length, ram.length - 3);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(invoke(client, IPC_LOOKUP, 0, name.length, 64), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(words.getUint32(64, true), 4);
  reject(21, server, IPC_RECV, 0, ram.length - 63, 64, 200);
  reject(21, server, IPC_RECV, 0, 128, 64, ram.length - 3);
  assert.equal(receive.mock.callCount(), 0);
  const wait = invoke(server, IPC_RECV, 0, 128, 64, ram.length - 4);
  assert.ok(wait.ok && wait.value.kind === "ipc_wait");
  assert.equal(receive.mock.callCount(), 1);
  sys.destroy();
});

test("ABI rejection: duplicate scalar keys and oversized reply additions preserve the live loan", t => {
  const { sys, coos, client, server, mem, words, invoke, reject } = rejectionFixture();
  const loan = mustOk(coos.runAsTask(client, () => sys.memory.allocateShared(8)));
  const put = (at: number, key: number, payload: number) => {
    words.setUint32(at, payload, true);
    words.setUint32(at + 4, key, true);
  };
  put(0, 0x41000001, loan.handle);
  put(8, 0x01000002, 33);
  put(16, 0x01000002, 44);
  const send = t.mock.method(sys.ipc, "sendMessage");
  reject(28, client, IPC_SEND, 4, 0, 24, 64);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(sys.memory.readSharedOwner(loan.handle), client);
  put(16, 0x01000003, 44);
  const pending = invoke(client, IPC_SEND, 4, 0, 24, 64);
  assert.ok(pending.ok && pending.value.kind === "ipc_wait");
  const ok = { ok: true, value: { kind: "ok", value: 0 } };
  assert.deepEqual(invoke(server, IPC_RECV, 0, 128, 64, 192), ok);
  for (let i = 0; i < 9; i++) put(256 + 8 * i, 0x01000010 + i, 100 + i);
  const read = t.mock.method(mem, "readSlice");
  reject(35, server, IPC_REPLY, 0, 77, 256, 72);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(sys.memory.readSharedOwner(loan.handle), server);
  assert.equal(coos.getTaskState(client), "blocked_send");
  assert.deepEqual(invoke(server, IPC_REPLY, 0, 78, 256, 8), ok);
  assert.equal(coos.runAsTask(client, pending.value.resume), 0);
  assert.equal(words.getUint32(64, true), 78);
  assert.equal(words.getUint32(68, true), 32);
  assert.equal(sys.memory.readSharedOwner(loan.handle), client);
  sys.destroy();
});

test("ABI rejection: occupied HAL slot preserves available stdin until retry", () => {
  const { sys, coos, client, server, words, mem, ram, invoke, reject } = rejectionFixture();
  const loan = mustOk(coos.runAsTask(server, () => sys.hal.mapBuffer(0, "tx")));
  const addr = 0xd000_0000;
  assert.ok(coos.runAsTask(server, () => mem.storeU32(addr, 0x12345678, server)).ok);
  sys.hal.setStdin(Uint8Array.of(65, 66));
  words.setUint32(32, 80, true);
  words.setUint32(36, 2, true);
  reject(6, client, WASI_FD_READ, 0, 32, 1, 40);
  assert.equal(mustOk(coos.runAsTask(server, () => mem.loadU32(addr, server))), 0x12345678);
  assert.ok(coos.runAsTask(server, () => sys.hal.unmapBuffer(loan.handle)).ok);
  assert.deepEqual(invoke(client, WASI_FD_READ, 0, 32, 1, 40), { ok: true, value: { kind: "ok", value: 0 } });
  assert.equal(words.getUint32(40, true), 2);
  assert.deepEqual(ram.slice(80, 82), Uint8Array.of(65, 66));
  sys.destroy();
});
