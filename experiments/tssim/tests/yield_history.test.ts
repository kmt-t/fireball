import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { RingBuffer } from "../src/tier1_core/containers.ts";
import { LinearMemory } from "../src/tier2_runtime/vmmio.ts";
import { EVENT_EXPORT_OK, EVENT_HEADER_BYTES, EVENT_KIND_YIELD, EVENT_RECORD_BYTES,
  type RuntimeEventRing } from "../src/tier2_runtime/observability.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";

function task(consumer: boolean, memory: LinearMemory, enableRpn: boolean) {
  const sys = createSystem({ mode: "interpreter", enableRpn, config: {
    loopBackedgeYieldThreshold: 4,
    features: { enableObservability: true, enableJit: false, enableProfiler: false, enableDebugger: false },
  } });
  // Leave a different live word below each loop and consume it on return.
  const token = consumer ? 43 : 42;
  const body = new CodeBuilder().i32Const(512).localSet(2).i32Const(token);
  // 1 function count, 1 body length, 1 local count and two bytes per local.
  const pc = 3 + (consumer ? 6 : 4) + body.bytes.length;
  body.loop();
  if (consumer) body.localGet(3).localGet(2).i32Load().op(OP.I32_ADD).localSet(3);
  else body.localGet(2).localGet(1).i32Const(1).op(OP.I32_ADD).i32Const(10).op(OP.I32_MUL).i32Store();
  body.localGet(2).i32Const(4).op(OP.I32_ADD).localSet(2)
    .i32Const(consumer ? 4 : 0).localGet(1).i32Const(1).op(OP.I32_ADD).localTee(1).i32Store()
    .localGet(1).localGet(0).op(OP.I32_LT_U).brIf(0).end()
    .i32Const(token).op(OP.I32_SUB).localGet(consumer ? 3 : 1).op(OP.I32_ADD);
  const wasm = emitWasmModule({
    imports: [{ kind: "memory", module: "A", name: "ram", initialPages: 1, maxPages: 1 }],
    types: [{ params: [VALTYPE_I32], results: [VALTYPE_I32] }],
    functions: [{ typeIndex: 0, exportName: "run", body: body.bytes,
      locals: Array<typeof VALTYPE_I32>(consumer ? 3 : 2).fill(VALTYPE_I32) }],
  });
  const loaded = sys.vsoc.load(wasm, consumer ? 2 : 1, { memories: [{ module: "A", name: "ram", memory }] });
  assert.ok(loaded.ok && sys.eventRing);
  assert.equal(wasm[loaded.value.codeSectionOffset + pc], OP.LOOP);
  assert.equal(sys.vsoc.currentMemory!.wasmMemory, memory);
  return { sys, pc, ring: sys.eventRing };
}

function yields(ring: RuntimeEventRing) {
  assert.equal(ring.droppedCount, 0);
  const bytes = new Uint8Array(EVENT_HEADER_BYTES + ring.pendingCount * EVENT_RECORD_BYTES);
  assert.equal(ring.exportBatch(1, bytes).status, EVENT_EXPORT_OK);
  const dv = new DataView(bytes.buffer);
  const result = [];
  for (let p = EVENT_HEADER_BYTES; p < bytes.length; p += EVENT_RECORD_BYTES) {
    if (dv.getUint16(p, true) === EVENT_KIND_YIELD) {
      result.push([dv.getUint32(p + 4, true), dv.getUint32(p + 12, true), dv.getUint32(p + 20, true)]);
    }
  }
  return result;
}

// Closed-form state at a scheduling boundary, independent of the executed stores.
function image(produced: number, consumed: number) {
  const expected = new DataView(new ArrayBuffer(65536));
  expected.setUint32(0, produced, true);
  expected.setUint32(4, consumed, true);
  for (let i = 1; i <= produced; i++) expected.setUint32(508 + 4 * i, 10 * i, true);
  return new Uint8Array(expected.buffer);
}

function suspended(guest: ReturnType<typeof task>, consumer: boolean, n: number) {
  const ctx = guest.sys.vsoc.currentExecContext!;
  assert.equal(ctx.ip, guest.pc);
  const locals = [100, n, 512 + 4 * n];
  if (consumer) locals.push(5 * n * (n + 1));
  assert.deepEqual([...ctx.localStackWords.slice(0, ctx.local_stack_pointer)], locals);
  assert.deepEqual([...ctx.operandStackWords.slice(0, ctx.operand_stack_pointer)], [consumer ? 43 : 42]);
}

test("Cooperative history: producer and consumer preserve every fourth iteration", () => {
  for (const enableRpn of [false, true]) {
    const memory = new LinearMemory(1, 1);
    const guests = [task(false, memory, enableRpn), task(true, memory, enableRpn)] as const;
    const coos = guests[0].sys.coos;
    const outcomes: unknown[] = [];
    for (const [i, guest] of guests.entries()) {
      const { vsoc } = guest.sys;
      let first = true;
      const id = coos.registerTask("worker" + i, "runtime", () => {
        const out = first ? vsoc.callExport("run", [100]) : vsoc.resume();
        first = false;
        outcomes.push(out);
        return out.kind === "yield" ? "yield" : "done";
      });
      assert.ok(id.ok && id.value === i + 1);
    }
    const queue: unknown = Reflect.get(coos, "readyQueue");
    assert.ok(queue instanceof RingBuffer);
    for (let n = 4; n <= 100; n += 4) {
      for (const i of [0, 1] as const) {
        const guest = guests[i];
        if (n > 4) suspended(guest, i === 1, n - 4);
        assert.ok(coos.runStep());
        assert.deepEqual(memory.bytes, image(n, i === 0 ? n - 4 : n));
        if (n === 100) {
          assert.deepEqual(outcomes.at(-1), { kind: "returned", values: [i === 0 ? 100 : 50500] });
          assert.deepEqual(yields(guest.ring), []);
          continue;
        }
        assert.deepEqual(outcomes.at(-1), { kind: "yield", reason: 0, moduleId: 0, pc: guest.pc });
        assert.deepEqual(yields(guest.ring), [[0, guest.pc, 0]]);
        suspended(guest, i === 1, n);
        assert.deepEqual(coos.getTaskStates().slice(0, 2), ["ready", "ready"]);
        const head: unknown = Reflect.get(queue, "head");
        const items: unknown = Reflect.get(queue, "items");
        assert.ok(typeof head === "number" && Array.isArray(items));
        assert.equal(queue.length, 2);
        assert.deepEqual([items[head], items[(head + 1) % queue.capacity]], i === 0 ? [2, 1] : [1, 2]);
      }
    }
    assert.equal(coos.runStep(), false);
    assert.equal(outcomes.length, 50);
    assert.deepEqual(coos.getTaskStates().slice(0, 2), ["terminated", "terminated"]);
    for (const guest of guests) guest.sys.destroy();
  }
});
