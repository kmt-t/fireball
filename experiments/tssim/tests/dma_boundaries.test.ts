import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { TRAP_OOB_ACCESS } from "../src/tier2_runtime/execution_context.ts";
import { ERRNO_FAULT } from "../src/tier2_runtime/syscall.ts";
import { bufferOps, VmmioSpace, type VmmioMappings } from "../src/tier2_runtime/vmmio.ts";
import { OP, VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";
import { D, S, P, predict, type Region } from "./dma_reference.ts";
import { registerShmTasks, sharedBlock } from "./shm_fixture.ts";

const args = [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32] as const;
const guest = emitWasmModule({
  types: [{ params: args, results: [VALTYPE_I32] }, { params: args, results: [] }],
  imports: [{ module: "fireball", name: "vdma_start", kind: "func", typeIndex: 0 }],
  memory: { initialPages: 1 },
  functions: [
    { typeIndex: 0, locals: [], exportName: "start",
      body: new CodeBuilder().localGet(0).localGet(1).localGet(2).call(0).bytes },
    { typeIndex: 1, locals: [], exportName: "copy",
      body: new CodeBuilder().localGet(1).localGet(0).localGet(2).memoryCopy().bytes },
  ],
});

function checkPages(tables: VmmioMappings) {
  assert.equal(tables.ptes.size, 4);
  for (const [base, owner, page, slot] of [[D, 1, 0, 0], [S, 1, 0, 1], [S + 4096, 1, 1, 1], [P, 0, 0, 2]] as const) {
    const word = tables.pteView.find(base >>> 12);
    assert.ok(word !== undefined);
    assert.deepEqual([word & 255, (word >>> 8) & 15, (word >>> 12) & 255, word >>> 20], [owner, 14, page, slot]);
  }
}

function setup(binary = guest) {
  const platform = new Uint8Array(128);
  const sys = createSystem({ mode: "interpreter",
    config: { memoryPoolSize: 6656, shmPoolBytes: 4608, maxShmBlocks: 1, halBufferSize: 256 },
    passthrough: { mode: "shared", bytes: platform, rights: { read: true, write: true }, ops: bufferOps },
  });
  const { vsoc, coos, hal, memory } = sys;
  registerShmTasks(coos, 1);
  assert.ok(vsoc.load(binary, 1).ok);
  const space = vsoc.currentMemory!;
  let dynamic: Uint8Array | undefined;
  const map = space.mapHalBuffer.bind(space);
  space.mapHalBuffer = (base, bytes, owner, direction) => {
    dynamic = bytes;
    return map(base, bytes, owner, direction);
  };
  const loan = coos.runAsTask(1, () => hal.mapBuffer(0, "tx"));
  const allocation = coos.runAsTask(1, () => memory.allocateShared(4112));
  assert.ok(loan.ok && allocation.ok && dynamic);
  const handle = allocation.value.handle;
  const block = sharedBlock(memory, handle, 1, 4112);
  const regions: Region[] = [
    { base: 0, bytes: new Uint8Array(65536), owner: 0, padded: false },
    { base: D, bytes: new Uint8Array(256), owner: 1, padded: true },
    { base: S, bytes: new Uint8Array(4112), owner: 1, padded: true },
    { base: P, bytes: new Uint8Array(128), owner: 0, padded: false },
  ];
  const actual = [space.rawBytes(), dynamic, null, platform];
  for (const [id, r] of regions.entries()) {
    for (let i = 0; i < r.bytes.length; i++) r.bytes[i] = (id * 53 + i * 17 + 1) % 255 + 1;
    const bytes = actual[id];
    if (bytes) bytes.set(r.bytes);
    else r.bytes.forEach((v, i) => block.write(i, v));
  }
  return { sys, regions, loan: loan.value.handle, check() {
    assert.equal(memory.readSharedOwner(handle & 0xffff), 1);
    for (const [id, r] of regions.entries()) assert.deepEqual(actual[id] ?? block.read(), r.bytes);
  } };
}

function* cases() {
  for (const [addr, len, valid] of [
    [65532, 4, 65532], [65533, 4, 65532], [65536, 1, 65535],
    [D + 252, 4, D], [D + 255, 2, D], [D + 256, 1, D], [D + 4095, 2, D],
    [S + 4092, 4, S], [S + 4095, 2, S + 4096], [S + 4096, 4, S],
    [S + 4111, 2, S], [S + 4112, 1, S], [S + 8192, 1, S],
    [P + 124, 4, P], [P + 125, 4, P], [P + 128, 1, P], [0xffff_fffe, 4, P],
  ] as const) {
    for (const srcFirst of [true, false]) {
      const other = addr < D ? P : 32;
      yield { src: srcFirst ? addr : other, dst: srcFirst ? other : addr, len,
        retry: srcFirst ? [valid, other] as const : [other, valid] as const };
    }
  }
  yield { src: S + 4095, dst: P + 127, len: 2, retry: [S, P] as const };
}

test("DMA range model: both guest paths preflight before copying any byte", t => {
  const registration = t.mock.method(VmmioSpace.prototype, "registerPassthrough");
  for (const entry of ["copy", "start"]) {
    const { sys, regions, check, loan } = setup();
    const tables = registration.mock.calls.at(-1)!.arguments[3];
    assert.ok(tables);
    const space = sys.vsoc.currentMemory!;
    const transfer = t.mock.method(space, "transferVdma");
    const move = t.mock.method(Uint8Array.prototype, "set");
    function run(src: number, dst: number, len: number) {
      const expected = predict(regions, src, dst, len, 1);
      const ok = expected === "ok";
      transfer.mock.resetCalls();
      move.mock.resetCalls();
      const result = sys.coos.runAsTask(1, () => sys.vsoc.callExport(entry, [src | 0, dst | 0, len | 0]));
      const label = [entry, src.toString(16), dst.toString(16), len].join(" ");
      assert.equal(move.mock.callCount(), Number(ok && len > 0), label);
      if (entry === "start") {
        assert.deepEqual(result, { kind: "returned", values: [ok ? 0 : ERRNO_FAULT] }, label);
      } else if (ok) {
        assert.equal(result.kind, "returned", label);
      } else {
        assert.ok(result.kind === "trap" && result.trapCode === TRAP_OOB_ACCESS, label);
      }
      assert.equal(transfer.mock.callCount(), Number(entry === "start" || (ok && len > 0)), label);
      check();
      checkPages(tables!);
      if (result.kind === "trap") assert.ok(sys.vsoc.recover());
      return ok;
    }
    for (const { src, dst, len, retry } of cases()) {
      if (!run(src, dst, len)) assert.ok(run(retry[0], retry[1], 1));
    }
    if (entry === "copy") {
      for (const addr of [65536, 65537, D + 256, S + 4112, P + 128, 0xffffffff]) {
        run(addr, P, 0);
        run(P, addr, 0);
      }
    }
    move.mock.restore();
    assert.ok(sys.coos.runAsTask(1, () => sys.hal.unmapBuffer(loan)).ok);
    sys.destroy();
  }
});

function visibilityGuest(entry: string, len: number) {
  const b = new CodeBuilder();
  if (entry === "import") b.localGet(0).localGet(1).localGet(2).call(0).localSet(3);
  else b.localGet(1).localGet(0).localGet(2).memoryCopy();
  // Observe the destination in the guest before returning to the host.
  for (let i = 0; i < len; i++) {
    b.i32Const(256 + i).localGet(1).op(OP.I32_LOAD8_U).raw([0, i]).op(OP.I32_STORE8).raw([0, 0]);
  }
  b.i32Const(272).i32Const(42).i32Store(0).localGet(3);
  return emitWasmModule({
    types: [{ params: args, results: [VALTYPE_I32] }],
    imports: [{ module: "fireball", name: "vdma_start", kind: "func", typeIndex: 0 }],
    memory: { initialPages: 1 },
    functions: [{ typeIndex: 0, locals: [VALTYPE_I32], exportName: "run", body: b.bytes }],
  });
}

test("DMA synchronous visibility: all 32 guest entry and region combinations", async t => {
  const { readFileSync } = await import("node:fs");
  const qa = new URL("../../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md", import.meta.url);
  const rows = readFileSync(qa, "utf8").split("\n").filter(line => /^\| N\d+ \|/.test(line));
  const registration = t.mock.method(VmmioSpace.prototype, "registerPassthrough");
  const base: Record<string, number> = { L: 0, D, S, P };
  const seen: string[] = [];
  for (const line of rows) {
    const [, id, entry, from, to, length, start, end, tlb] = line.split("|").map(s => s.trim());
    assert.ok(id && entry && from && to && tlb && ["copy", "import"].includes(entry));
    const pair = [entry, from, to].join("/");
    assert.ok(!seen.includes(pair) && Object.hasOwn(base, from) && Object.hasOwn(base, to), line);
    seen.push(pair);
    const src = base[from]! + Number(start), dst = base[to]! + Number(end), len = Number(length);
    assert.ok([1, 4, 16].includes(len) && ["4", "5"].includes(start!) && ["68", "69"].includes(end!), line);
    assert.ok(["cold", "warm", "n/a"].includes(tlb), line);
    const { sys, regions, check, loan } = setup(visibilityGuest(entry, len));
    const tables = registration.mock.calls.at(-1)!.arguments[3];
    assert.ok(tables);
    const mem = sys.vsoc.currentMemory!;
    const bytes = regions.find(r => r.base === base[from])!.bytes;
    const snapshot = bytes.slice(Number(start), Number(start) + len);
    assert.notEqual(snapshot[0], regions.find(r => r.base === base[to])!.bytes[Number(end)], id);
    assert.equal(predict(regions, src, dst, len, 1), "ok", line);
    const expected = new DataView(regions[0]!.bytes.buffer);
    regions[0]!.bytes.set(snapshot, 256);
    expected.setUint32(272, 42, true);
    sys.coos.runAsTask(1, () => {
      if (tlb === "warm") for (const addr of [src, dst]) {
        if (addr >= D) assert.ok(mem.loadU8(addr, 1).ok);
      }
      const hits = mem.tlbHits, misses = mem.tlbMisses;
      const transfer = t.mock.method(mem, "transferVdma");
      const result = sys.vsoc.callExport("run", [src | 0, dst | 0, len]);
      assert.deepEqual(result, { kind: "returned", values: [0] }, line);
      assert.equal(transfer.mock.callCount(), Number(pair !== "copy/L/L"), line);
      if (tlb === "warm") assert.ok(mem.tlbHits > hits && mem.tlbMisses === misses, line);
      if (tlb === "cold") assert.ok(mem.tlbMisses > misses, line);
      transfer.mock.restore();
    });
    check();
    checkPages(tables);
    assert.ok(sys.coos.runAsTask(1, () => sys.hal.unmapBuffer(loan)).ok);
    sys.destroy();
  }
  assert.equal(seen.length, 32);
});
