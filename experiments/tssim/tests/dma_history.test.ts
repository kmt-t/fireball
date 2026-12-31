import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { LinearMemory, VmmioMappings, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";
import { D, S, predict, type Region } from "./dma_reference.ts";
import { mappedRoute, sharedBlock } from "./shm_fixture.ts";

function history(seed: number) {
  const { coos, memory, send, a, b } = mappedRoute({ ...DEFAULT_SYSTEM_CONFIG, maxShmBlocks: 1 });
  const tables = new VmmioMappings(4, 1, 4);
  const space = new VmmioSpace(new LinearMemory(1, 1), tables);
  memory.onMapPage = id => assert.equal(space.allocAndMapShm(id, memory), S);
  memory.onUnmapShared = id => space.unmapShared(id);
  const allocation = coos.runAsTask(a, () => memory.allocateShared(64));
  assert.ok(allocation.ok);
  let handle = allocation.value.handle;
  const slot = handle & 0xffff;
  const ram: Region = { base: 0, bytes: Uint8Array.from({ length: 65536 }, (_, i) => i % 251 + 1), owner: 0, padded: false };
  const device: Region = { base: D, bytes: new Uint8Array(64), owner: null, padded: true };
  const shared: Region = { base: S, bytes: new Uint8Array(64), owner: a, padded: true };
  space.rawBytes().set(ram.bytes);
  const loans: { actual: Uint8Array; expected: Uint8Array }[] = [];

  function check() {
    assert.deepEqual(space.rawBytes(), ram.bytes);
    for (const loan of loans) assert.deepEqual(loan.actual, loan.expected);
    assert.equal(memory.readSharedOwner(slot), shared.owner ?? FB_TASK_ID_FLIGHT);
    if (shared.owner === null) assert.equal(memory.sharedMapping(slot), null);
    else assert.deepEqual(sharedBlock(memory, handle, shared.owner, 64).read(), shared.bytes);
    assert.equal(tables.ptes.size, Number(device.owner !== null) + Number(shared.owner !== null));
    for (const region of [device, shared]) {
      const vpn = region.base >>> 12;
      const word = tables.pteView.find(vpn);
      if (region.owner === null) {
        assert.equal(word, undefined);
        assert.ok(!tables.tlbVpns.includes(vpn));
      } else {
        assert.ok(word !== undefined);
        assert.deepEqual([word >>> 20, (word >>> 12) & 255, (word >>> 8) & 15, word & 255],
          [region === device ? 0 : slot, 0, 14, region.owner]);
      }
    }
  }
  function move(task: number, src: number, dst: number) {
    const expected = predict([ram, device, shared], src, dst, 8, task);
    // Probe Stage 3 directly, including the blocked sender without scheduling it.
    const result = space.transferVdma(dst, src, 8, task);
    if (expected === "ok") assert.ok(result.ok);
    else {
      assert.ok(expected === "owner" || expected === "absent");
      assert.deepEqual(result, { ok: false, error: expected === "owner" ? "owner_mismatch" : "unregistered_page" });
    }
    check();
  }
  function probe(base: number, task: number, step: number) {
    const addr = base + (seed + step * 13) % 57;
    move(task, addr, 256 + step * 8);
    move(task, step * 8, addr);
    if (task === (base === D ? device.owner : shared.owner)) {
      assert.ok(tables.tlbVpns.includes(base >>> 12));
    }
  }
  function grant(next: number, owner: number, old: number, step: number) {
    assert.equal(next & 0xffff, slot);
    handle = next;
    shared.owner = owner;
    check();
    probe(S, old, step);
    assert.ok(coos.runAsTask(owner, () => memory.claimShared(handle)).ok);
    check();
    probe(S, owner, step);
  }
  check();
  for (let i = 0; i < 4; i++) {
    const owner = (i + seed) % 2 ? b : a;
    const other = owner === a ? b : a;
    device.owner = owner;
    device.bytes = new Uint8Array(64).fill(150 + i);
    const actual = device.bytes.slice();
    loans.push({ actual, expected: device.bytes });
    assert.ok(coos.runAsTask(owner, () => space.mapHalBuffer(D, actual, () => owner, "tx")));
    check();
    probe(D, other, i);
    probe(D, owner, i);
    probe(S, a, i);
    const request = send(handle);
    shared.owner = null;
    check();
    probe(S, a, i);
    probe(S, b, i);
    grant(request.receive(), b, a, i + 4);
    grant(request.reply(), a, b, i + 8);
    probe(D, owner, i + 12);
    assert.ok(coos.runAsTask(owner, () => space.unmapHalBuffer(owner)));
    device.owner = null;
    check();
    probe(D, owner, i + 12);
  }
}

test("DMA ownership history: remapping and IPC grants invalidate the previous access", () => {
  for (const seed of [0, 1, 29, 56]) history(seed);
});
