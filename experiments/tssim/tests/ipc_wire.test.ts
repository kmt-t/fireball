import { registerShmTasks } from "./shm_fixture.ts";
import { VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { SharedBlockPool } from "../src/tier1_interface/ipc.ts";
import { createSystem } from "../src/composition/create_system.ts";
import { readKvBatch, KvStorage, packScope, unpackScope } from "../src/tier1_interface/ipc_kv.ts";

const pair = { typeScope: 0x41, keyId: 0x234567, value: 0x89abcdef };

test("TEST-IPCR-13/27: independent wire vectors on an unaligned shared slice", () => {
  for (const kind of [0, 1, 2]) {
    for (const type of [0, 1, 31]) {
      const scope = packScope(kind, type);
      assert.equal(scope, kind * 32 + type);
      assert.deepEqual(unpackScope(scope), { kind, type });
    }
  }
  assert.throws(() => packScope(8, 0));
  assert.throws(() => packScope(1, 32));
  const { coos, memory } = createSystem();
  registerShmTasks(coos, 1);
  const block = coos.runAsTask(1, () => memory.allocateShared(10));
  assert.ok(block.ok);
  const space = new VmmioSpace(1, 1);
  const base = space.allocAndMapShm(block.value.handle, memory);
  assert.ok(base !== null);
  const bytes = space.rawBytes().subarray(0, 10);
  bytes.fill(0xaa);
  const wire = [0xef,0xcd,0xab,0x89,0x67,0x45,0x23,0x41];
  new KvStorage(bytes.subarray(1,9)).write([pair]);
  assert.ok(space.transferVdma(base, 0, 10, 1).ok);
  bytes.fill(0);
  assert.ok(space.transferVdma(0, base, 10, 1).ok);
  assert.deepEqual([...bytes], [0xaa,...wire,0xaa]);
  const input = Uint8Array.from(wire);
  assert.deepEqual(new KvStorage(input, 1).at(0), pair);
});

test("TEST-IPCR-26: reject entire invalid batch before any write", () => {
  const bytes = new Uint8Array(64).fill(17);
  const storage = new KvStorage(bytes);
  const rows = Array.from({ length: 8 }, (_, keyId) => ({ ...pair, keyId }));
  storage.write([...rows].reverse());
  assert.deepEqual(storage.at(0), rows[0]);
  assert.equal(storage.find(0x41000007), pair.value);
  assert.equal(storage.find(0x41000008), undefined);
  const original = bytes.slice();
  for (const bad of [[pair,pair], [...rows,pair], [pair,{...pair, keyId: 0x1000000}],
    [pair,{...pair, typeScope: 256}], [pair,{...pair,keyId: 0,value: 2**32}],
    [{...pair,value: -1}], [{...pair,value: 1.5}]]) {
    assert.throws(() => storage.write(bad));
    assert.deepEqual(bytes, original);
  }
  assert.throws(() => new KvStorage(bytes.subarray(0, 15)).write(rows.slice(0,2)));
  assert.deepEqual(bytes, original);
});

test("TEST-IPCR-19: in-flight denial and old borrows stay invalid after reply and task reuse", () => {
  const { coos, ipc } = createSystem({ ipcRoutes: [{ uri: "fireball://core/service/0", role: "core_service", channel: 1 }] });
  const from = coos.registerTask("a", "runtime", () => "yield");
  const to = coos.registerTask("b", "core_service", () => "yield", undefined, "fireball://core/service/0");
  assert.ok(from.ok && to.ok);
  const scalarPair = { typeScope: 0x01, keyId: 0x234567, value: 0x89abcdef };
  const sent = coos.runAsTask(from.value, () => ipc.sendMessage(1, [scalarPair]));
  assert.ok(sent.ok);
  const msg = sent.value;
  assert.throws(() => coos.runAsTask(to.value, () => msg.entries));
  const old = coos.runAsTask(to.value, () => {
    assert.ok(ipc.receiveMessage().ok);
    const view = msg.entries;
    assert.equal(view.find(0x01234567), scalarPair.value);
    assert.equal(ipc.replyMessage(msg, 0), "success");
    assert.throws(() => view.push(scalarPair));
    return view;
  });
  const current = coos.runAsTask(from.value, () => {
    assert.throws(() => old.at(0));
    assert.deepEqual(msg.entries.at(0), scalarPair);
    return msg.entries;
  });
  assert.ok(coos.terminateTask(from.value).ok);
  assert.ok(coos.registerTask("new", "runtime", () => "yield", from.value).ok);
  coos.runAsTask(from.value, () => {
    assert.throws(() => msg.entries);
    assert.throws(() => current.at(0));
  });
});

test("TEST-SYS-55: all eight KV slots carry typed values, including nonconsecutive keys", () => {
  for (let count = 0; count <= 8; count++) {
    const bytes = new Uint8Array(8 * count);
    const rows = Array.from({ length: count }, (_, i) => ({
      typeScope: i < 4 ? 1 : 0x21, keyId: (i % 4) * 19, value: 0xffffffff - i,
    }));
    new KvStorage(bytes).write([...rows].reverse());
    assert.deepEqual(readKvBatch(bytes), rows);
  }
  assert.equal(readKvBatch(new Uint8Array(7)), null);
  assert.equal(readKvBatch(new Uint8Array(16)), null);
  assert.equal(readKvBatch(new Uint8Array(72)), null);
});

test("TEST-SYS-55: host KV contract violations precede block allocation", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "uart", role: "hal_uart", channel: 3 }] });
  const { coos, ipc } = sys;
  const sender = coos.registerTask("client", "runtime", () => "yield");
  assert.ok(sender.ok);
  const blocks = ipc.availableMessageBlocks;
  const row = { typeScope: 1, keyId: 5, value: 1 };
  coos.runAsTask(sender.value, () => {
    assert.throws(() => ipc.sendMessage(3, [row, row]), /Invalid IPC KV batch/);
    assert.throws(() => ipc.sendMessage(3, [{ ...row, typeScope: 0xff }]), /Invalid IPC KV batch/);
  });
  assert.equal(ipc.availableMessageBlocks, blocks);
  assert.equal(coos.hasRequest(3), false);
  sys.destroy();
});

test("TEST-SYS-58: every empty IPC block reserves eight independent KV slots", () => {
  const pool = new SharedBlockPool(2);
  const first = pool.acquire(), second = pool.acquire();
  assert.ok(first && second);
  assert.equal(pool.acquire(), null);
  assert.equal(first.accessBytes().byteLength, 64);
  assert.equal(second.accessBytes().byteLength, 64);
  const kv = new KvStorage(first.accessBytes());
  assert.equal(kv.length, 0);
  kv.write(Array.from({ length: 8 }, (_, keyId) => ({ typeScope: 1, keyId, value: 42 })));
  assert.equal(kv.at(7).value, 42);
  assert.deepEqual(second.accessBytes(), new Uint8Array(64));
  first.release();
  second.release();
});
