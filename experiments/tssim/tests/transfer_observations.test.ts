import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { TRAP_OOB_ACCESS, TRAP_OWNER_MISMATCH } from "../src/tier2_runtime/execution_context.ts";
import { ERRNO_INVAL } from "../src/tier2_runtime/syscall.ts";
import { bufferOps, VmmioSpace, VMMIO_IPCR_BASE, VMMIO_VIRQ_BASE } from "../src/tier2_runtime/vmmio.ts";
import { VALTYPE_I32 } from "../src/tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule } from "../src/tier3_plugins/jit/wasm32_emitter.ts";
import { registerShmTasks, sharedBlock, sharedSource } from "./shm_fixture.ts";

const shm = 0xe0000000;
const ram = 16;

// Observe the DataView accesses of Stage 3 scalarOps, scoped to this allocation.
test("SHM physical accesses: foreign reads and writes never reach the backing", t => {
  const mem = new VmmioSpace(1, 1);
  const bytes = new Uint8Array(16);
  assert.ok(mem.mapShared(shm, 1, sharedSource(bytes, () => 7)));
  const spies = (["getUint8", "getUint16", "getUint32", "getBigUint64",
    "setUint8", "setUint16", "setUint32", "setBigUint64"] as const)
    .map(name => t.mock.method(DataView.prototype, name));
  const counts = () => spies.map(spy => spy.mock.calls.filter(call => call.this instanceof DataView && call.this.buffer === bytes.buffer).length);
  const operations = [
    (id: number) => mem.loadU8(shm, id), (id: number) => mem.loadU16(shm, id),
    (id: number) => mem.loadU32(shm, id), (id: number) => mem.loadU64(shm, id),
    (id: number) => mem.storeU8(shm, 1, id), (id: number) => mem.storeU16(shm, 2, id),
    (id: number) => mem.storeU32(shm, 3, id), (id: number) => mem.storeU64(shm, 4n, id),
  ];
  for (const [i, access] of operations.entries()) {
    const before = counts();
    assert.deepEqual(access(8), { ok: false, error: "owner_mismatch" });
    assert.deepEqual(counts(), before);
    assert.ok(access(7).ok);
    assert.deepEqual(counts(), before.map((n, j) => n + Number(i === j)));
  }
});

const params = [VALTYPE_I32, VALTYPE_I32] as const;
const wasm = emitWasmModule({
  types: [{ params: [...params, VALTYPE_I32], results: [VALTYPE_I32] },
    { params, results: [] }, { params, results: [VALTYPE_I32] }],
  imports: [{ kind: "func", module: "fireball", name: "vdma_start", typeIndex: 0 }],
  memory: { initialPages: 1 },
  globals: [{ valType: VALTYPE_I32, mutable: true, initValue: 0 }],
  functions: [
    { typeIndex: 1, locals: [], exportName: "copy", body: new CodeBuilder()
      .localGet(1).localGet(0).i32Const(1).memoryCopy().i32Const(1).globalSet(0).bytes },
    { typeIndex: 2, locals: [], exportName: "start", body: new CodeBuilder()
      .localGet(0).localGet(1).i32Const(1).call(0).bytes },
  ],
});

function fixture(owner: number, read: boolean, write: boolean) {
  const sys = createSystem({ mode: "interpreter", config: { vsocPassthroughBase: 0 } });
  registerShmTasks(sys.coos, 2);
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  const mem = sys.vsoc.currentMemory!;
  const allocation = sys.coos.runAsTask(owner, () => sys.memory.allocateShared(16));
  assert.ok(allocation.ok);
  const { handle } = allocation.value;
  const block = sharedBlock(sys.memory, handle, owner, 16);
  block.fill(0x53);
  mem.unmapShared(handle);
  assert.ok(mem.mapShared(shm, handle, sys.memory, { read, write }));
  mem.rawBytes().fill(0x31);
  return { sys, mem, block, handle };
}

type Device = "shm" | "dynamic" | "passthrough";
type Condition = "allow" | "permission" | "foreign";

function endpoint(device: Device, owner: number, read: boolean, write: boolean) {
  if (device === "shm") {
    const { sys, mem, block, handle } = fixture(owner, read, write);
    return { sys, mem, addr: shm, image: block.read, checkOwner() {
      assert.equal(sys.memory.readSharedOwner(handle), owner);
    } };
  }
  const bytes = new Uint8Array(16).fill(0x53);
  const sys = createSystem({ mode: "interpreter", passthrough: {
    mode: "shared", bytes, ops: bufferOps, rights: { read, write },
  } });
  registerShmTasks(sys.coos, 2);
  assert.ok(sys.vsoc.load(wasm, 1).ok);
  const mem = sys.vsoc.currentMemory!;
  mem.rawBytes().fill(0x31);
  if (device === "passthrough") {
    return { sys, mem, addr: 0xf0000000, image: () => bytes, checkOwner() {
      // Shared platform pages have no exclusive owner.
      assert.ok(read ? mem.loadU8(0xf0000000, 2).ok : mem.storeU8(0xf0000000, 0x53, 2).ok);
    } };
  }
  let backing: Uint8Array | undefined;
  const map = mem.mapHalBuffer.bind(mem);
  mem.mapHalBuffer = (base, buffer, current, direction) => {
    backing = buffer;
    return map(base, buffer, current, direction);
  };
  const loan = sys.coos.runAsTask(owner, () => sys.hal.mapBuffer(0, "tx"));
  assert.ok(loan.ok && backing);
  const tx: Uint8Array = backing;
  tx.fill(0x53);
  return { sys, mem, addr: 0xd0000000, image: () => tx, checkOwner() {
    assert.ok(sys.coos.runAsTask(owner, () => sys.hal.unmapBuffer(loan.value.handle)).ok);
  } };
}

function checkImages(mem: VmmioSpace, actual: Uint8Array, dest: boolean, allowed: boolean) {
  const expectedRam = new Uint8Array(65536).fill(0x31);
  const expectedBlock = new Uint8Array(actual.length).fill(0x53);
  if (allowed && dest) expectedBlock[0] = 0x31;
  if (allowed && !dest) expectedRam[ram] = 0x53;
  assert.deepEqual(mem.rawBytes(), expectedRam);
  assert.deepEqual(actual, expectedBlock);
}

function checkTransfer(device: Device, entry: "copy" | "start", dest: boolean, warm: boolean, condition: Condition) {
  const owner = condition === "foreign" ? 2 : 1;
  const allowed = condition === "allow";
  const { sys, mem, addr, image, checkOwner } = endpoint(device, owner,
    condition !== "permission" || dest, condition !== "permission" || !dest);
  if (warm) {
    // Warm the same VPN via the opposite, permitted direction.
    sys.coos.runAsTask(owner, () => assert.ok(dest ? mem.loadU8(addr, owner).ok : mem.storeU8(addr, 0x53, owner).ok));
  }
  const hits = mem.tlbHits, misses = mem.tlbMisses;
  const args = dest ? [ram, addr | 0] : [addr | 0, ram];
  const result = sys.coos.runAsTask(1, () => sys.vsoc.callExport(entry, args));
  assert.equal(mem.tlbMisses - misses, warm ? 0 : 1);
  if (warm) assert.ok(mem.tlbHits > hits);
  if (entry === "start") {
    assert.deepEqual(result, { kind: "returned", values: [allowed ? 0 : ERRNO_INVAL] });
  } else if (allowed) {
    assert.equal(result.kind, "returned", JSON.stringify({device,entry,dest,warm,condition,result}));
  } else {
    assert.ok(result.kind === "trap");
    assert.equal(result.trapCode, owner === 2 ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS);
    assert.ok(sys.vsoc.recover());
  }
  checkImages(mem, image(), dest, allowed);
  if (!allowed) {
    // Retry at the original owner, or use the permitted opposite direction.
    const [src, dst] = condition === "foreign" ? args : args.slice().reverse();
    assert.ok(sys.coos.runAsTask(owner, () => mem.transferVdma(dst! >>> 0, src! >>> 0, 1, owner)).ok);
    checkImages(mem, image(), dst === (addr | 0), true);
  }
  checkOwner();
  sys.destroy();
}

test("DMA endpoint permissions: cold and warm mappings in both guest entry points", () => {
  for (const entry of ["copy", "start"] as const) for (const dest of [false, true]) {
    for (const warm of [false, true]) for (const device of ["shm", "dynamic", "passthrough"] as const) {
      checkTransfer(device, entry, dest, warm, "allow");
      if (device !== "dynamic") checkTransfer(device, entry, dest, warm, "permission");
      if (device !== "passthrough") checkTransfer(device, entry, dest, warm, "foreign");
    }
  }
});

test("Guest copy preflight: invalid endpoints cannot issue DMA, stores or a marker", t => {
  const { sys, mem, block, handle } = fixture(1, true, true);
  const ctx = sys.vsoc.currentExecContext!;
  const stores = (["storeU8", "storeU16", "storeU32", "storeU64"] as const).map(name => t.mock.method(mem, name));
  const transfer = t.mock.method(mem, "transferVdma");
  let dispatches = 0;
  sys.vsoc.setVdmaHandler({ transfer(dst, src, len, _space, task) {
    dispatches++;
    return mem.transferVdma(dst, src, len, task);
  } });
  const addresses = [VMMIO_IPCR_BASE, VMMIO_VIRQ_BASE, 0xc0002000, 0x80000000, 0x90000000,
    0xa0000000, 0xb0000000, 0xd0000000, shm + 4096, 0xf0000000];
  for (const bad of addresses) for (const args of [[bad | 0, ram], [ram, bad | 0]]) {
    const out = sys.vsoc.callExport("copy", args);
    assert.ok(out.kind === "trap" && out.trapCode === TRAP_OOB_ACCESS, bad.toString(16) + JSON.stringify(out));
    assert.equal(ctx.globals[0], 0);
    assert.equal(dispatches, 0);
    assert.equal(transfer.mock.callCount(), 0);
    for (const store of stores) assert.equal(store.mock.callCount(), 0);
    assert.deepEqual(mem.rawBytes(), new Uint8Array(65536).fill(0x31));
    assert.deepEqual(block.read(), new Uint8Array(16).fill(0x53));
    assert.equal(sys.memory.readSharedOwner(handle), 1);
    assert.ok(sys.vsoc.recover());
  }
  assert.equal(sys.vsoc.callExport("copy", [ram, shm | 0]).kind, "returned");
  assert.equal(dispatches, 1);
  assert.equal(transfer.mock.callCount(), 1);
  assert.equal(ctx.globals[0], 1);
  assert.equal(block.read()[0], 0x31);
  assert.equal(mem.storeU32(0xc0002000, 1, 1).ok, false);
  assert.equal(stores[2]!.mock.callCount(), 1);
  sys.destroy();
});
