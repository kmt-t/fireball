import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { KvStorage, packScope, unpackScope } from "../src/tier1_interface/ipc_kv.ts";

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
  const { memory } = createSystem();
  const block = memory.allocateShared(1, 10);
  assert.ok(block.ok);
  const bytes = memory.getSharedBytes(block.value.handle)!;
  bytes.fill(0xaa);
  const wire = [0xef,0xcd,0xab,0x89,0x67,0x45,0x23,0x41];
  new KvStorage(bytes.subarray(1,9)).write([pair]);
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
  const { coos, ipc } = createSystem();
  const from = coos.registerTask("a", "runtime", () => "yield");
  const to = coos.registerTask("b", "core_service", () => "yield");
  assert.ok(from.ok && to.ok);
  const scalarPair = { typeScope: 0x01, keyId: 0x234567, value: 0x89abcdef };
  ipc.registerService("fireball://core/service/0", "core_service", 1);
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
