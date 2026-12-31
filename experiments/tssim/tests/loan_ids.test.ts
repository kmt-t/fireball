import { registerShmTasks, shmRoute } from "./shm_fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createSystem } from "../src/composition/create_system.ts";
import { DEFAULT_SYSTEM_CONFIG, parseSystemConfig, validateSystemConfig } from "../src/tier1_core/config.ts";
import { LoanIds } from "../src/tier1_core/loan_ids.ts";
import type { Result } from "../src/tier1_core/types.ts";
import { IPC_SCOPE_RESOURCE_U32, KvStorage } from "../src/tier1_interface/ipc_kv.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { StdioHalResolver } from "../src/tier3_platform/hal_stdio.ts";

function value<T, E>(r: Result<T, E>): T {
  assert.ok(r.ok);
  return r.value;
}

test("TEST-CFG-15: capacity follows concurrent loans, bitmap storage follows the word count", () => {
  const cfg = DEFAULT_SYSTEM_CONFIG;
  assert.equal(cfg.maxLoanIds, 64);
  for (const [limit, bytes] of [[1, 8], [32, 8], [33, 12], [64, 12], [65, 16], [128, 20], [256, 36], [65535, 8196]] as const) {
    assert.equal(LoanIds.storageBytes(limit), bytes);
  }
  for (const maxLoanIds of [-1, 0, 4.5, 65536, Infinity, NaN]) {
    assert.throws(() => new LoanIds(maxLoanIds), /Invalid ID capacity/);
    assert.throws(() => validateSystemConfig({ ...cfg, maxLoanIds }), /MAX_LOAN_IDS/);
  }
  assert.throws(() => parseSystemConfig({ ...cfg, maxLoanIds: 4 }), /MAX_LOAN_IDS/);
  assert.equal(parseSystemConfig({ ...cfg, maxLoanIds: 5 }).maxLoanIds, 5);
  validateSystemConfig({ ...cfg, shmPoolBytes: 0, maxLoanIds: 1 });
  validateSystemConfig({ ...cfg, maxShmBlocks: 32, maxLoanIds: 33 });
  assert.throws(() => validateSystemConfig({ ...cfg, maxShmBlocks: 32, maxLoanIds: 32 }), /MAX_LOAN_IDS/);
  assert.throws(() => validateSystemConfig({ ...cfg, maxLoanIds: 65535 }), /static bytes/);
});

test("TEST-CFG-15: exhaust each word boundary, reject padding and reuse each single hole", () => {
  for (const capacity of [1, 5, 31, 32, 33, 63, 64, 65, 95, 96, 255, 256, 257]) {
    const ids = new LoanIds(capacity);
    for (let id = 1; id <= capacity; id++) assert.equal(ids.acquire(), id);
    assert.equal(ids.acquire(), null);
    for (const invalid of [-1, 0, 0.5, capacity + 1, NaN]) assert.throws(() => ids.release(invalid), /Invalid ID/);
    for (let id = capacity; id > 0; id--) {
      assert.equal(ids.acquire(), null);
      ids.release(id);
      assert.throws(() => ids.release(id), /already free/);
      assert.equal(ids.acquire(), id);
    }
    assert.equal(ids.reissue(capacity), capacity);
    assert.equal(ids.acquire(), null);
  }
});

test("TEST-CFG-15: word scan agrees with a circular byte-by-byte oracle across repeated reuse", () => {
  const ids = new LoanIds(255);
  const used = new Array<boolean>(256).fill(false);
  let next = 1;
  function take() {
    let expected: number | null = null;
    for (let delta = 0; delta < 255; delta++) {
      const candidate = 1 + (next - 1 + delta) % 255;
      if (!used[candidate]) {
        expected = candidate;
        used[candidate] = true;
        next = candidate % 255 + 1;
        break;
      }
    }
    assert.equal(ids.acquire(), expected);
  }
  for (let i = 0; i < 255; i++) take();
  for (let round = 0; round < 256; round++) {
    for (let i = 0; i < 13; i++) {
      const id = 1 + (round * 19 + i * 32) % 255;
      ids.release(id);
      used[id] = false;
    }
    for (let i = 0; i < 14; i++) take();
  }
});

test("TEST-CFG-15: SHM, IPC and HAL use one pool per system, including flight and task exit", () => {
  const sys = createSystem({ ipcRoutes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }], config: { maxLoanIds: 5 } });
  const other = createSystem();
  const { coos, memory, hal } = sys;
  const { a, b, send } = shmRoute(coos, sys.ipc);
  const first = coos.runAsTask(a, () => value(memory.allocateShared(8)));
  const request = send(first.handle);
  const tx = coos.runAsTask(b, () => value(hal.mapBuffer(0, "tx")));
  assert.equal(first.loanId, 1);
  assert.equal(tx.handle, 2);
  registerShmTasks(other.coos, 1);
  assert.equal(value(other.coos.runAsTask(1, () => other.memory.allocateShared(8))).loanId, first.loanId);
  const granted = request.receive();
  assert.equal(granted >>> 16, 3);
  const current = coos.runAsTask(b, () => value(memory.claimShared(granted)));
  assert.equal(current.loanId, 3);
  // Live SHM and HAL reservations survive repeated passes over both bits.
  coos.runAsTask(b, () => {
    for (let i = 0; i < 2 * (sys.config.maxLoanIds - 2); i++) {
      const view = value(memory.allocateShared(8));
      assert.notEqual(view.loanId, tx.handle);
      assert.notEqual(view.loanId, current.loanId);
      value(memory.releaseShared(view));
    }
  });
  value(coos.terminateTask(b));
  assert.ok(request.msg.cancelled);
  coos.runAsTask(a, () => {
    assert.equal(memory.sharedMapping(current), null);
    const restored = value(memory.claimShared(request.msg.recoveredHandles![0]!));
    value(memory.releaseShared(restored));
    for (let i = 0; i < sys.config.maxLoanIds - 2; i++) value(memory.releaseShared(value(memory.allocateShared(8))));
    assert.equal(value(hal.mapBuffer(0, "rx")).handle, tx.handle);
    assert.equal(value(memory.allocateShared(8)).loanId, current.loanId);
  });
  other.destroy();
  sys.destroy();
});

test("TEST-CFG-15: exhaustion is atomic and a pending IPC can still complete", () => {
  const capacity = 0xffff;
  const config = validateSystemConfig({ ...DEFAULT_SYSTEM_CONFIG, profileName: "core-spec-host", maxLoanIds: capacity });
  const ids = new LoanIds(capacity);
  const sys = createSystem();
  const { memory, ipc } = RuntimeMemory.withIpc(config, sys.coos, { routes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }], loanIds: ids });
  const hal = new StdioHalResolver(1, 256, 8, 8, ids);
  hal.bindCoos(sys.coos);
  const { a, b, send } = shmRoute(sys.coos, ipc);
  const run = <T>(fn: () => T) => sys.coos.runAsTask(a, fn);
  for (let i = 1; i < capacity; i++) assert.equal(ids.acquire(), i);
  const first = value(run(() => memory.allocateShared(8)));
  assert.equal(first.loanId, capacity);
  assert.equal(first.handle, 0xffff0001);
  const kv = new KvStorage(new Uint8Array(8));
  kv.write([{ typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: first.handle }]);
  assert.equal(kv.at(0).value, first.handle);
  const request = send(first.handle);
  assert.deepEqual(sys.coos.runAsTask(b, () => memory.allocateShared(8)), { ok: false, error: "out_of_memory" });
  assert.deepEqual(sys.coos.runAsTask(b, () => hal.mapBuffer(0, "tx")), { ok: false, error: "retry" });
  const granted = request.receive();
  assert.equal(granted, first.handle);
  const peer = value(sys.coos.runAsTask(b, () => memory.claimShared(granted)));
  assert.equal(request.reply(), first.handle);
  const restored = value(run(() => memory.claimShared(first.handle)));
  assert.equal(run(() => memory.releaseShared(first)).ok, false);
  assert.equal(sys.coos.runAsTask(b, () => memory.releaseShared(peer)).ok, false);
  value(run(() => memory.releaseShared(restored)));
  const tx = run(() => value(hal.mapBuffer(0, "tx")));
  assert.equal(tx.handle, capacity);
  run(() => value(hal.unmapBuffer(tx.handle)));
  const all = value(run(() => memory.allocateShared(DEFAULT_SYSTEM_CONFIG.shmPoolBytes)));
  ids.release(1);
  assert.equal(run(() => memory.allocateShared(8)).ok, false);
  assert.equal(ids.acquire(), 1);
  value(run(() => memory.releaseShared(all)));
  assert.equal(ids.acquire(), capacity);
  assert.equal(ids.acquire(), null);
  sys.destroy();
});
