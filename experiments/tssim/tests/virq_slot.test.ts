import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { findExportedFunc } from "../src/tier2_runtime/wasm/module.ts";
import { encodeSection as section, encodeString as str } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

const event = { vectorId: 256, sourceId: 0, causeCode: 7, payload0: 42, payload1: 11 };

test("TEST-VSOC-50: C callback and direct index deliver the same five words", t => {
  const sdk = process.env.WASI_SDK_PATH;
  const clang = process.env.WASI_CC || (sdk ? join(sdk, "bin/clang") : process.env.WASI_SYSROOT && "clang");
  if (!clang) return t.skip("Set WASI_CC or WASI_SDK_PATH for the C guest");
  const dir = mkdtempSync(join(tmpdir(), "fireball-virq-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "guest.wasm");
  for (const shared of [false, true]) {
    execFileSync(clang, ["--target=wasm32-wasip1", "-std=c23", "-Oz", "-ffreestanding", "-nostdlib",
      "-Wall", "-Werror", "-I", join(import.meta.dirname, "../../../inc"),
      "-Wl,--no-entry,-z,stack-size=8192,--initial-memory=65536,--max-memory=65536",
      ...(shared ? ["-Wl,--export-table"] : []), join(import.meta.dirname, "sdk/virq.c"), "-o", path]);
    const sys = createSystem();
    t.after(() => sys.destroy());
    const v = sys.vsoc;
    const wasm = Uint8Array.from(readFileSync(path));
    const loaded = v.load(wasm, 1);
    assert.ok(loaded.ok);
    const index = findExportedFunc(loaded.value, "irq");
    assert.ok(index !== null);
    const call = (name: string, ...args: number[]) => {
      const out = v.callExport(name, args);
      assert.equal(out.kind, "returned");
      return Number(out.values[0]);
    };
    const slot = call("pointer");
    assert.notEqual(slot, index);
    if (shared) {
      // Independent ABI observation. Node resolves the very same C pointer.
      let observed = 0;
      const native = new WebAssembly.Instance(new WebAssembly.Module(wasm), { fireball: {
        virq_register_slot: (node: number, ptr: number) => {
          assert.equal(node, 5);
          observed = ptr;
          return 0;
        },
        virq_register: () => assert.fail(), virq_unregister: () => assert.fail(),
      } }).exports;
      assert.ok(typeof native.install === "function");
      assert.equal(native.install(5), 0);
      assert.equal(observed, slot);
      const table = native.__indirect_function_table;
      assert.ok(table instanceof WebAssembly.Table);
      assert.equal(table.get(observed), native.irq);
    }
    assert.equal(call("direct", 5, slot), 28);
    assert.equal(call("install", 999), 28);
    assert.equal(call("install", 5), 0);
    assert.equal(call("null_handler", 5), 28);
    assert.equal(v.virq.activeNodeHandler(5), null);
    const deliver = (payload0: number, count: number) => {
      assert.ok(sys.hal.raiseInterrupt({ ...event, payload0 }));
      assert.equal(v.deliverFromCoos(sys.coos), count);
    };
    deliver(42, 1);
    assert.equal(v.virq.activeNodeHandler(5), index);
    assert.equal(call("seen"), 42);
    assert.deepEqual(sys.hostCalls.invoke("fireball", "virq_register_slot", [5, call("wrong_type")],
      v.currentMemory!, 1, v.currentExecContext!), { ok: true, value: { kind: "ok", value: 28 } });
    deliver(43, 1);
    assert.equal(call("seen"), 43);
    assert.equal(call("clear", 5), 0);
    assert.equal(v.virq.activeNodeHandler(5), index);
    deliver(99, 0);
    assert.equal(call("seen"), 43);
    assert.equal(call("direct", 5, index), 0);
    deliver(44, 1);
    assert.equal(call("seen"), 44);
    assert.equal(call("select_handler", 5, 1), 0);
    assert.equal(v.virq.activeNodeHandler(5), index);
    deliver(50, 1);
    assert.equal(call("seen"), 61);
    assert.notEqual(v.virq.activeNodeHandler(5), index);
    assert.equal(call("select_handler", 5, 0), 0);
    deliver(51, 1);
    assert.equal(call("seen"), 51);
    assert.equal(v.virq.activeNodeHandler(5), index);
  }
});

test("TEST-VSOC-50: shared slot resolves a re-export once and never grants access to hidden functions", t => {
  const mod = (...sections: number[][]) => Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, ...sections.flat());
  const types = section(1, [2, 0x60, 5, ...Array<number>(5).fill(0x7f), 1, 0x7f, 0x60, 0, 1, 0x7f]);
  const body = (ret: number) => [4, 0, 0x41, ret, 0x0b];
  // Exported callback handles, private callback rejects. Table[0] is populated.
  const provider = mod(types, section(3, [3, 0, 0, 1]), section(4, [1, 0x70, 0, 6]),
    section(7, [2, ...str("tab"), 1, 0, ...str("irq"), 0, 0]),
    section(9, [1, 0, 0x41, 0, 0x0b, 5, 0, 1, 1, 2, 0]),
    section(10, [3, ...body(0), ...body(2), ...body(0)]));
  const link = (from: string) => [...str(from), ...str("irq"), 0, 0];
  const alias = mod(types, section(2, [1, ...link("B")]), section(7, [1, ...str("irq"), 0, 0]));
  const entry = mod(types, section(2, [2, ...link("alias"), ...str("B"), ...str("tab"), 1, 0x70, 0, 6]),
    section(9, [1, 0, 0x41, 1, 0x0b, 1, 0]));
  const sys = createSystem();
  t.after(() => sys.destroy());
  const v = sys.vsoc;
  assert.ok(v.load(provider, 1, { moduleName: "B" }).ok);
  const b = v.currentExecContext!;
  assert.ok(v.load(alias, 1, { moduleName: "alias" }).ok);
  assert.ok(v.load(entry, 1).ok);
  const a = v.currentExecContext!;
  const register = (slot: number, errno: number, caller = a) => {
    assert.deepEqual(sys.hostCalls.invoke("fireball", "virq_register_slot", [5, slot], caller.memory, 1, caller),
      { ok: true, value: { kind: "ok", value: errno } });
  };
  register(4, 0); // provider's definition through the entry's re-export import
  register(1, 0);
  register(0, 2, b);
  register(1, 2, b);
  for (const invalid of [0, 2, 3, 5, 6, -1]) register(invalid, 28);
  assert.equal(v.virq.activeNodeHandler(5), null);
  b.table.applyElements(b); // replace slot 1 before commit, without changing the entry
  register(1, 28);
  assert.ok(sys.hal.raiseInterrupt(event));
  assert.equal(v.deliverFromCoos(sys.coos), 1);
  assert.equal(v.virq.activeNodeHandler(5), 0);
  assert.equal(v.interruptDrops, 0);
});
