import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import { IpcRouter } from "../src/tier1_interface/ipc.ts";
import { SystemService } from "../src/tier1_interface/service.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";

test("IpcRouter enforces RBAC, preflight checks, and single-owner SHM transfer", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxKvPairsPerMessage: 2 };
  const coos = new CoosKernel(cfg, new BufferedPrintkSink());
  const mem = new RuntimeMemory(cfg);
  const ipc = new IpcRouter(cfg, coos, mem);

  const client = coos.registerTask("client", "runtime", () => "yield");
  const server = coos.registerTask("server", "hal_uart", () => "yield");
  const unauth = coos.registerTask("gpio", "hal_gpio", () => "yield");
  assert.ok(client.ok && server.ok && unauth.ok);

  assert.equal(ipc.registerService("hal://uart/0", "hal_uart", 3), "success");
  assert.equal(coos.runAsTask(client.value, () => ipc.lookupService("hal://uart/0")).ok, true);
  assert.deepEqual(
    coos.runAsTask(unauth.value, () => ipc.lookupService("hal://uart/0")),
    { ok: false, error: "err_permission_denied" },
  );

  const shm = mem.allocateShared(client.value, 64);
  assert.ok(shm.ok);

  // Oversized message rejected in preflight WITHOUT revoking SHM ownership
  const tooLarge = coos.runAsTask(client.value, () =>
    ipc.sendMessage(3, [
      { typeScope: 1, keyId: 1, value: shm.value.handle, isShmHandle: true },
      { typeScope: 1, keyId: 2, value: 0 },
      { typeScope: 1, keyId: 3, value: 0 },
    ]),
  );
  assert.deepEqual(tooLarge, { ok: false, error: "err_message_too_large" });
  assert.equal(mem.readSharedOwner(shm.value.handle), client.value);

  const entry = { typeScope: 1, keyId: 1, value: shm.value.handle, isShmHandle: true };
  assert.deepEqual(coos.runAsTask(client.value, () => ipc.sendMessage(3, [entry, { ...entry, keyId: 2 }])),
    { ok: false, error: "err_invalid_ownership" });
  assert.equal(mem.readSharedOwner(shm.value.handle), client.value);

  // Valid send revokes sender ownership -> receive grants server ownership -> reply returns it
  const sent = coos.runAsTask(client.value, () =>
    ipc.sendMessage(3, [{ typeScope: 1, keyId: 1, value: shm.value.handle, isShmHandle: true }]),
  );
  assert.ok(sent.ok);
  assert.equal(mem.readSharedOwner(shm.value.handle), 0);

  assert.deepEqual(coos.runAsTask(unauth.value, () => ipc.receiveMessage(3)),
    { ok: false, error: "err_permission_denied" });
  const recv = coos.runAsTask(server.value, () => ipc.receiveMessage(3));
  assert.ok(recv.ok);
  assert.equal(mem.readSharedOwner(shm.value.handle), server.value);

  assert.equal(
    coos.runAsTask(server.value, () => ipc.replyMessage(recv.value, 0)),
    "success",
  );
  assert.equal(mem.readSharedOwner(shm.value.handle), client.value);
  assert.ok(coos.runAsTask(client.value, () => ipc.sendMessage(3, [entry])).ok);
  assert.ok(coos.terminateTask(client.value).ok);
  assert.equal(mem.readSharedOwner(shm.value.handle), null);
  assert.equal(coos.getChannelState(3), "none");
});

test("SystemService isolates faults and discards failed request on restart", () => {
  const svc = new SystemService("logger");
  assert.ok(svc.start().ok);

  const bad = svc.handleRequest(42, () => ({ ok: false, error: "faulted" }));
  assert.deepEqual(bad, { ok: false, error: "faulted" });
  assert.equal(svc.currentState, "faulted");
  assert.equal(svc.lastDroppedRequestId, 42);

  // Subsequent calls fail while faulted
  assert.deepEqual(svc.handleRequest(43, () => ({ ok: true, value: 1 })), {
    ok: false,
    error: "faulted",
  });

  // Restart returns dropped id 42 without replaying it
  assert.equal(svc.restart(), 42);
  assert.equal(svc.currentState, "running");
  assert.equal(svc.restarts, 1);
  assert.equal(svc.lastDroppedRequestId, null);
  assert.deepEqual(svc.handleRequest(44, () => ({ ok: true, value: 7 })), { ok: true, value: 7 });
});
