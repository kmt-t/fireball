import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import type { RoleMatrixEdge } from "../src/tier1_core/config.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { IPC_RESPONSE_PENDING, type IpcMessage } from "../src/tier1_interface/ipc.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { HAL_DYNAMIC_BASE as base } from "../src/tier2_runtime/vmmio.ts";
import {
  HAL_CMD_QUERY_CAPS, HAL_CMD_READ, HAL_CMD_WRITE, HAL_KV_ARG0, HAL_KV_ARG1, HAL_KV_ARG2, HAL_KV_CMD, HAL_KV_RESULT_LO,
} from "../src/tier3_platform/hal_stdio.ts";
import { YIELD_REASON } from "../src/tier2_runtime/execution_context.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function value<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok);
  return result.value;
}

const stdout = "fireball://hal/stdout/0";
const stdin = "fireball://hal/stdin/0";

function fixture(routerRoleMatrix?: readonly RoleMatrixEdge[], maxHalBuffers = 1) {
  const sys = createSystem({ config: { maxHalBuffers, ...(routerRoleMatrix ? { routerRoleMatrix } : {}) } });
  const { coos, hal, vsoc } = sys;
  const owner = value(coos.registerTask("client", "runtime", () => "yield"));
  const run = <T>(body: () => T) => coos.runAsTask(owner, body);
  assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), owner).ok);
  const mem = vsoc.currentMemory!;
  const read = () => mem.loadU8(base, owner);
  const write = () => mem.storeU8(base, 65, owner);
  function send(cmd: number, handle: number, ipc = sys.ipc) {
    const channel = value(ipc.lookupService(cmd === HAL_CMD_WRITE ? stdout : stdin));
    return value(ipc.sendMessage(channel, [
      { typeScope: 1, keyId: HAL_KV_CMD, value: cmd },
      { typeScope: 1, keyId: HAL_KV_ARG0, value: handle },
      { typeScope: 1, keyId: HAL_KV_ARG1, value: 0 },
      { typeScope: 1, keyId: HAL_KV_ARG2, value: 1 },
    ]));
  }
  function pending(cmd: number, handle: number, ipc = sys.ipc) {
    const msg = send(cmd, handle, ipc);
    assert.equal(msg.responseCode, IPC_RESPONSE_PENDING);
    assert.equal(read().ok, false);
    assert.equal(write().ok, false);
    assert.equal(mem.transferVdma(0, base, 1, owner).ok, false);
    assert.equal(mem.transferVdma(base, 0, 1, owner).ok, false);
    assert.deepEqual(hal.unmapBuffer(handle), { ok: false, error: "retry" });
    return msg;
  }
  function reply(msg: IpcMessage, code = 0) {
    for (let i = 0; i < 8 && msg.responseCode === IPC_RESPONSE_PENDING; i++) assert.ok(coos.runStep());
    assert.equal(msg.responseCode, code);
    return run(() => {
      const count = msg.entries.find(0x100_0000 + HAL_KV_RESULT_LO);
      sys.ipc.releaseMessage(msg);
      return count;
    });
  }
  return { sys, owner, hal, coos, run, mem, read, write, send, pending, reply };
}

test("TEST-HAL-28: TX remains writable across yield and closes at admission until reply", () => {
  const { sys, hal, coos, run, read, write, send, pending, reply } = fixture();
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  run(() => {
    assert.ok(write().ok);
    assert.equal(hal.streamRead(2, tx, new Uint8Array(1)).ok, false);
    assert.equal(value(read()), 65);
  });
  assert.ok(coos.runStep());
  const rejected = run(() => {
    const msg = send(HAL_CMD_READ, tx.handle);
    assert.ok(write().ok);
    return msg;
  });
  reply(rejected, 28);
  assert.equal(reply(run(() => pending(HAL_CMD_WRITE, tx.handle))), 1);
  assert.equal(hal.getStdoutText(), "A");
  run(() => {
    assert.ok(write().ok);
    assert.ok(hal.unmapBuffer(tx.handle).ok);
    assert.equal(read().ok, false);
  });
  sys.destroy();
});

test("TEST-HAL-28: RX is read-only after data, closes on the next request and stays closed at EOF", () => {
  const { sys, hal, coos, owner, mem, run, read, write, pending, reply } = fixture();
  hal.setStdin(Uint8Array.of(42));
  const rx = run(() => value(hal.mapBuffer(0, "rx")));
  run(() => {
    assert.equal(read().ok, false);
    assert.equal(write().ok, false);
    assert.equal(hal.streamWrite(1, rx, Uint8Array.of(1)).ok, false);
  });
  assert.equal(reply(run(() => pending(HAL_CMD_READ, rx.handle))), 1);
  assert.ok(coos.runStep());
  run(() => {
    assert.equal(value(read()), 42);
    assert.equal(write().ok, false);
    assert.ok(mem.transferVdma(0, base, 1, owner).ok);
    assert.equal(mem.transferVdma(base, 0, 1, owner).ok, false);
  });
  const other = value(coos.registerTask("other", "runtime", () => "yield"));
  coos.runAsTask(other, () => {
    assert.equal(read().ok, false);
    assert.equal(hal.streamRead(2, rx, new Uint8Array(1)).ok, false);
  });
  assert.equal(reply(run(() => pending(HAL_CMD_READ, rx.handle))), 0);
  run(() => {
    assert.equal(read().ok, false);
    assert.ok(hal.unmapBuffer(rx.handle).ok);
    const tx = value(hal.mapBuffer(0, "tx"));
    assert.equal(value(read()), 0);
    assert.equal(hal.unmapBuffer(rx.handle).ok, false);
    assert.ok(hal.unmapBuffer(tx.handle).ok);
  });
  sys.destroy();
});

test("TEST-HAL-28: cancellation before delivery restores TX and withdraws a previous RX publication", () => {
  const { sys, hal, coos, run, read, write, pending } = fixture();
  // Separate channels with no waiting receiver exercise the queued send path.
  const { ipc } = RuntimeMemory.withIpc(sys.config, coos, { routes: hal.planIpc([5, 6, 7, 8]).routes });
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  const output = run(() => pending(HAL_CMD_WRITE, tx.handle, ipc));
  ipc.cancelUndelivered(stdout);
  assert.ok(output.cancelled);
  assert.equal(hal.getStdoutText(), "");
  const rx = run(() => {
    assert.ok(write().ok);
    assert.ok(hal.unmapBuffer(tx.handle).ok);
    hal.setStdin(Uint8Array.of(9));
    const buffer = value(hal.mapBuffer(0, "rx"));
    assert.equal(value(hal.streamRead(2, buffer, new Uint8Array(1))), 1);
    assert.equal(value(read()), 9);
    return buffer;
  });
  const input = run(() => pending(HAL_CMD_READ, rx.handle, ipc));
  ipc.cancelUndelivered(stdin);
  assert.ok(input.cancelled);
  run(() => {
    assert.equal(read().ok, false);
    assert.ok(hal.unmapBuffer(rx.handle).ok);
  });
  sys.destroy();
});

test("TEST-HAL-28: exiting with a pending request revokes the mapping before task and loan ID reuse", () => {
  const { sys, hal, coos, owner, run, read, write, pending } = fixture();
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  const msg = run(() => {
    assert.ok(write().ok);
    return pending(HAL_CMD_WRITE, tx.handle);
  });
  assert.ok(coos.terminateTask(owner).ok);
  assert.ok(msg.cancelled);
  const replacement = value(coos.registerTask("replacement", "runtime", () => "yield"));
  assert.equal(replacement, owner);
  const rx = run(() => {
    assert.equal(read().ok, false);
    // Reuse both numbers before the HAL task can observe the cancelled send.
    for (let i = 1; i < sys.config.maxLoanIds; i++) {
      const tmp = value(hal.mapBuffer(0, "tx"));
      value(hal.unmapBuffer(tmp.handle));
    }
    return value(hal.mapBuffer(0, "rx"));
  });
  assert.equal(rx.handle, tx.handle);
  assert.ok(coos.runStep());
  run(() => {
    assert.equal(read().ok, false);
    assert.equal(write().ok, false);
    assert.ok(hal.unmapBuffer(rx.handle).ok);
  });
  assert.equal(hal.getStdoutText(), "");
  sys.destroy();
});

test("TEST-HAL-28: no space for a reply leaves TX in preparation without sending", () => {
  const { sys, hal, run, write, reply } = fixture();
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  const msg = run(() => {
    const channel = value(sys.ipc.lookupService(stdout));
    const rows = [HAL_CMD_WRITE, tx.handle, 0, 1, 0, 0, 0].map((n, keyId) => ({ typeScope: 1, keyId, value: n }));
    const request = value(sys.ipc.sendMessage(channel, rows));
    assert.ok(write().ok);
    return request;
  });
  reply(msg, 28);
  assert.equal(hal.getStdoutText(), "");
  assert.ok(run(() => hal.unmapBuffer(tx.handle)).ok);
  sys.destroy();
});

test("TEST-HAL-28: guest TX preparation spans a step limit and sched_yield without publishing", () => {
  const sys = createSystem({ config: { maxHalBuffers: 1 } });
  const { coos, vsoc, hal } = sys;
  const owner = value(coos.registerTask("guest", "runtime", () => "yield"));
  const run = <T>(body: () => T) => coos.runAsTask(owner, body);
  const wasm = emitWasmModule({
    types: [{ params: [], results: [VALTYPE_I32] }],
    imports: [{ module: "wasi_snapshot_preview1", name: "sched_yield", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [], exportName: "prepare", body: new CodeBuilder()
      .i32Const(base | 0).i32Const(41).op(OP.I32_STORE8).raw([0, 0])
      .call(0).op(OP.DROP)
      .i32Const(base | 0).i32Const(42).op(OP.I32_STORE8).raw([0, 0])
      .i32Const(base | 0).op(OP.I32_LOAD8_U).raw([0, 0]).bytes }],
  });
  assert.ok(vsoc.load(wasm, owner).ok);
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  assert.equal(run(() => vsoc.prepareExport("prepare")), null);
  // A fused RPN step may include both constants and the store.
  for (let step = 0; step < 3; step++) {
    const limit = run(() => vsoc.resume(1, false, true));
    assert.ok(limit.kind === "yield" && limit.reason === YIELD_REASON.stepLimit);
    if (run(() => value(vsoc.currentMemory!.loadU8(base, owner))) === 41) break;
  }
  assert.equal(run(() => value(vsoc.currentMemory!.loadU8(base, owner))), 41);
  const explicit = run(() => vsoc.resume());
  assert.ok(explicit.kind === "yield" && explicit.reason === YIELD_REASON.explicit);
  assert.deepEqual(run(() => vsoc.resume()), { kind: "returned", values: [42] });
  assert.equal(hal.getStdoutText(), "");
  assert.ok(run(() => hal.unmapBuffer(tx.handle)).ok);
  sys.destroy();
});

test("Cached HAL channel: each read, write and control checks the caller before delivery", t => {
  for (const cmd of [HAL_CMD_READ, HAL_CMD_WRITE, HAL_CMD_QUERY_CAPS]) {
    const { sys, hal, coos, run, reply } = fixture(
      ["hal_stdout", "hal_timer", "core_service"].map(target => ({ sender: "runtime", target })),
    );
    const { ipc } = sys;
    const denied = value(coos.registerTask("denied", "debugger", () => "yield"));
    const channel = run(() => value(ipc.lookupService(cmd === HAL_CMD_READ ? stdin : stdout)));
    const handle = cmd === HAL_CMD_QUERY_CAPS ? HAL_CMD_WRITE :
      run(() => value(hal.mapBuffer(0, cmd === HAL_CMD_READ ? "rx" : "tx"))).handle;
    hal.setStdin(Uint8Array.of(42));
    const request = () => ipc.sendMessage(channel, [
      { typeScope: 1, keyId: HAL_KV_CMD, value: cmd },
      { typeScope: 1, keyId: HAL_KV_ARG0, value: handle },
      { typeScope: 1, keyId: HAL_KV_ARG1, value: 0 },
      { typeScope: 1, keyId: HAL_KV_ARG2, value: 1 },
    ]);
    // Observe the configured policy after lookup, without substituting a decision.
    const events: string[] = [];
    const policy: unknown = Reflect.get(ipc, "rbac");
    assert.ok(typeof policy === "function");
    Object.defineProperty(ipc, "rbac", { value: new Proxy(policy, {
      apply(target, receiver, args) {
        const allowed: unknown = Reflect.apply(target, receiver, args);
        events.push(`${args[0]}->${args[1]}=${allowed}`);
        return allowed;
      },
    }) });
    const receive = ipc.receiveMessage.bind(ipc);
    t.mock.method(ipc, "receiveMessage", (channelId?: number) => {
      const result = receive(channelId);
      if (result.ok) {
        assert.equal(result.value.channel, channel);
        assert.equal(result.value.entries.find(0x100_0000 + HAL_KV_CMD), cmd);
        events.push("delivered");
      }
      return result;
    });
    assert.deepEqual(coos.runAsTask(denied, request), { ok: false, error: "err_permission_denied" });
    assert.deepEqual(events, ["debugger->hal_stdout=false"]);
    const msg = value(run(request));
    assert.equal(reply(msg), 1);
    assert.deepEqual(events, ["debugger->hal_stdout=false", "runtime->hal_stdout=true", "delivered"]);
    sys.destroy();
  }
});

test("TEST-HAL-28: a second slot must wait until the active loan is returned", () => {
  const { sys, owner, mem, hal, run, send, reply, write, read } = fixture(undefined, 2);
  const rxAddr = base + 4096;
  const unmapped = (addr: number) =>
    assert.deepEqual(run(() => mem.loadU8(addr, owner)), { ok: false, error: "unregistered_page" });

  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  run(() => assert.ok(write().ok));
  assert.deepEqual(run(() => hal.mapBuffer(1, "rx")), { ok: false, error: "retry" });
  unmapped(rxAddr);
  assert.equal(run(() => value(read())), 65);
  assert.equal(reply(run(() => send(HAL_CMD_WRITE, tx.handle))), 1);
  assert.equal(hal.getStdoutText(), "A");
  assert.ok(run(() => hal.unmapBuffer(tx.handle)).ok);
  unmapped(base);

  hal.setStdin(Uint8Array.of(42));
  const rx = run(() => value(hal.mapBuffer(1, "rx")));
  assert.deepEqual(run(() => hal.mapBuffer(0, "tx")), { ok: false, error: "retry" });
  unmapped(base);
  assert.equal(run(() => mem.loadU8(rxAddr, owner)).ok, false);
  assert.equal(reply(run(() => send(HAL_CMD_READ, rx.handle))), 1);
  assert.equal(run(() => value(mem.loadU8(rxAddr, owner))), 42);
  assert.ok(run(() => hal.unmapBuffer(rx.handle)).ok);
  unmapped(base);
  unmapped(rxAddr);
  sys.destroy();
});

test("Fixed slot bounds: preserve every byte and the active loan after an oversized request", () => {
  for (const size of [128, 256]) {
    const sys = createSystem({ config: { halBufferSize: size, maxHalBuffers: 2 } });
    const { hal, coos, vsoc } = sys;
    const id = value(coos.registerTask("io", "runtime", () => "yield"));
    assert.ok(vsoc.load(emitWasmModule({ types: [], functions: [], memory: { initialPages: 1 } }), id).ok);
    const mem = vsoc.currentMemory!;
    const address = base + 4096;
    const image = () => Uint8Array.from({ length: size }, (_, i) => value(mem.loadU8(address + i, id)));
    const data = Uint8Array.from({ length: size }, (_, i) => 65 + (i % 26));
    coos.runAsTask(id, () => {
      const tx = value(hal.mapBuffer(1, "tx"));
      assert.equal(tx.len, size);
      data.forEach((byte, i) => assert.ok(mem.storeU8(address + i, byte, id).ok));
      const other = Uint8Array.from({ length: size + 1 }, (_, i) => 97 + (i % 26));
      const oversized = { ...tx, len: size + 1 };
      for (const [slice, payload] of [[tx, other], [oversized, other], [oversized, other.subarray(0, size)]] as const) {
        assert.equal(hal.streamWrite(1, slice, payload).ok, false);
        assert.deepEqual(image(), data);
        assert.equal(hal.getStdoutText(), "");
        assert.deepEqual(hal.mapBuffer(0, "rx"), { ok: false, error: "retry" });
      }
      assert.equal(value(hal.streamWrite(1, tx, data)), size);
      assert.equal(hal.getStdoutText(), new TextDecoder().decode(data));
      assert.ok(hal.unmapBuffer(tx.handle).ok);
      const rx = value(hal.mapBuffer(1, "rx"));
      hal.setStdin(data);
      const target = new Uint8Array(size);
      assert.equal(value(hal.streamRead(2, rx, target)), size);
      assert.deepEqual(target, data);
      hal.setStdin(other);
      const rejected = new Uint8Array(size + 1).fill(0xa5);
      assert.equal(hal.streamRead(2, { ...rx, len: size + 1 }, rejected).ok, false);
      assert.deepEqual(rejected, new Uint8Array(size + 1).fill(0xa5));
      assert.deepEqual(image(), data);
      assert.equal(value(hal.streamRead(2, rx, target)), size);
      assert.deepEqual(target, other.slice(0, size));
      assert.ok(hal.unmapBuffer(rx.handle).ok);
      assert.equal(mem.loadU8(address, id).ok, false);
    });
    sys.destroy();
  }
});
