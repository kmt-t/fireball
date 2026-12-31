import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { ERRNO_NOSYS, MMIO_WRITE32 } from "../src/tier2_runtime/syscall.ts";
import { VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { RAW_CORE_WASM_IMPORTS } from "../src/tier3_platform/libfireball.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

test("GPIO store route: PASSTHROUGH writes once without host calls or IPC", t => {
  const port = 0xf0000000;
  const register = new Uint8Array(4);
  const writes: number[] = [];
  const sys = createSystem({ mode: "interpreter", passthrough: {
    bytes: register, mode: "shared", rights: { read: false, write: true },
    ops: {
      fixedWidth: 4,
      read() { assert.fail("write-only GPIO"); },
      write(bytes, offset, width, value) {
        assert.equal(bytes, register);
        assert.equal(offset, 0);
        assert.equal(width, 4);
        writes.push(Number(value));
        new DataView(bytes.buffer).setUint32(offset, Number(value), true);
      },
    },
  } });
  const owner = sys.coos.registerTask("gpio-client", "runtime", () => "yield");
  assert.ok(owner.ok);
  const wasm = emitWasmModule({
    types: [{ params: Array<typeof VALTYPE_I32>(7).fill(VALTYPE_I32), results: [VALTYPE_I32] },
      { params: [VALTYPE_I32], results: [] }, { params: [VALTYPE_I32, VALTYPE_I32], results: [VALTYPE_I32] }],
    imports: [{ module: "fireball", name: "fireball_call", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    functions: [
      { typeIndex: 1, locals: [], exportName: "pin", body: new CodeBuilder()
        .i32Const(port | 0).localGet(0).i32Store(0).bytes },
      { typeIndex: 2, locals: [], exportName: "host", body: new CodeBuilder()
        .localGet(0).localGet(1).i32Const(42).i32Const(0).i32Const(0).i32Const(0).i32Const(0).call(0).bytes },
    ],
  });
  assert.ok(sys.vsoc.load(wasm, owner.value).ok);
  const store = t.mock.method(sys.vsoc.currentMemory!, "storeU32");
  const host = t.mock.method(sys.hostCalls, "invoke");
  const send = t.mock.method(sys.ipc, "sendMessage");
  const lookup = t.mock.method(sys.ipc, "lookupService");
  const run = (name: string, args: number[]) => sys.coos.runAsTask(owner.value, () => sys.vsoc.callExport(name, args));
  for (const [index, mask] of [1, 0, 8].entries()) {
    assert.equal(run("pin", [mask]).kind, "returned");
    assert.equal(store.mock.callCount(), index + 1);
    assert.deepEqual(store.mock.calls[index]!.arguments, [port, mask, owner.value]);
    assert.equal(writes.length, index + 1);
    assert.equal(writes[index], mask);
    assert.equal(new DataView(register.buffer).getUint32(0, true), mask);
    assert.equal(host.mock.callCount() + send.mock.callCount() + lookup.mock.callCount(), 0);
  }
  assert.deepEqual(RAW_CORE_WASM_IMPORTS.map(e => e.name), ["fireball_call", "virq_register", "virq_register_slot", "virq_unregister", "vdma_start"]);
  // The old trigger and GPIO IPC command numbers are not GPIO syscalls.
  for (const op of [0x16, 0x20, 0x21, 0x22, 0x23]) {
    assert.deepEqual(run("host", [op, port | 0]), { kind: "returned", values: [ERRNO_NOSYS] });
  }
  assert.deepEqual(writes, [1, 0, 8]);
  assert.equal(send.mock.callCount(), 0);
  // A generic MMIO syscall reaches the same register through a different entry.
  assert.deepEqual(run("host", [MMIO_WRITE32, port | 0]), { kind: "returned", values: [0] });
  assert.equal(host.mock.callCount(), 6);
  assert.deepEqual(writes, [1, 0, 8, 42]);
  sys.coos.runAsTask(owner.value, () => {
    assert.equal(sys.ipc.lookupService("fireball://hal/gpio/0").ok, false);
    assert.equal(sys.ipc.sendMessage(999, []).ok, false);
  });
  assert.equal(send.mock.callCount(), 1);
  assert.equal(lookup.mock.callCount(), 1);
  sys.destroy();
});
