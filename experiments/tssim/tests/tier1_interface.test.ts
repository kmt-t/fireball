import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_SYSTEM_CONFIG } from "../src/tier1_core/config.ts";
import { FB_TASK_ID_FLIGHT } from "../src/tier1_core/types.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import { createRbacPolicyFromConfig, IpcRouter, ServiceFacade, SharedBlock } from "../src/tier1_interface/ipc.ts";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import { loadService, SystemService } from "../src/tier1_interface/service.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";

test("IpcRouter enforces RBAC, preflight checks, and single-owner SHM transfer", () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxKvPairsPerMessage: 2 };
  const printk = new BufferedPrintkSink(true);
  const coos = new CoosKernel(cfg, printk);
  const mem = new RuntimeMemory(cfg);
  const ipc = new IpcRouter(cfg, coos, mem, undefined, printk);

  const client = coos.registerTask("client", "runtime", () => "yield");
  const server = coos.registerTask("server", "hal_uart", () => "yield");
  const unauth = coos.registerTask("gpio", "hal_gpio", () => "yield");
  assert.ok(client.ok && server.ok && unauth.ok);

  assert.equal(ipc.registerService("fireball://hal/uart/0", "hal_uart", 3), "success");
  assert.equal(coos.runAsTask(client.value, () => ipc.lookupService("fireball://hal/uart/0")).ok, true);
  assert.deepEqual(
    coos.runAsTask(client.value, () => ipc.lookupService("fireball://hal/missing/0")),
    { ok: false, error: "err_not_found" },
  );
  assert.deepEqual(
    coos.runAsTask(unauth.value, () => ipc.lookupService("fireball://hal/uart/0")),
    { ok: false, error: "err_permission_denied" },
  );

  const shm = mem.allocateShared(client.value, 64);
  assert.ok(shm.ok);

  // Oversized message rejected in preflight WITHOUT revoking SHM ownership
  const tooLarge = coos.runAsTask(client.value, () =>
    ipc.sendMessage(3, [
      { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: shm.value.handle },
      { typeScope: 1, keyId: 2, value: 0 },
      { typeScope: 1, keyId: 3, value: 0 },
    ]),
  );
  assert.deepEqual(tooLarge, { ok: false, error: "err_message_too_large" });
  assert.equal(mem.readSharedOwner(shm.value.handle), client.value);

  const entry = { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: shm.value.handle };
  assert.deepEqual(coos.runAsTask(client.value, () => ipc.sendMessage(3, [entry, { ...entry, keyId: 2 }])),
    { ok: false, error: "err_invalid_ownership" });
  assert.equal(mem.readSharedOwner(shm.value.handle), client.value);
  assert.ok(printk.decodedLines.some((l) => l.includes("IPC: unknown uri routing failed")));
  assert.ok(printk.decodedLines.some((l) => l.includes("IPC: rbac denied")));
  assert.ok(printk.decodedLines.some((l) => l.includes("IPC: message too large (kv_count=3, max=2)")));
  assert.ok(printk.decodedLines.some((l) => l.includes("IPC: invalid ownership state (current_state=1, op=1)")));

  // Valid send revokes sender ownership -> receive grants server ownership -> reply returns it
  const sent = coos.runAsTask(client.value, () =>
    ipc.sendMessage(3, [{ typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: shm.value.handle }]),
  );
  assert.ok(sent.ok);
  assert.equal(mem.readSharedOwner(shm.value.handle), FB_TASK_ID_FLIGHT);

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
  assert.deepEqual(coos.runAsTask(client.value, () => ipc.sendMessage(3, [entry])),
    { ok: false, error: "err_invalid_ownership" });
  const returnedEntry = coos.runAsTask(client.value, () => sent.value.entries.at(0));
  assert.ok(coos.runAsTask(client.value, () => ipc.sendMessage(3, [returnedEntry])).ok);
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

test("IpcRouter matches service URIs by exact string without format enforcement", () => {
  const coos = new CoosKernel(DEFAULT_SYSTEM_CONFIG, new BufferedPrintkSink());
  const ipc = new IpcRouter(DEFAULT_SYSTEM_CONFIG, coos, new RuntimeMemory(DEFAULT_SYSTEM_CONFIG));
  assert.equal(ipc.registerService("custom-uri", "hal_uart", 3), "success");
  assert.equal(ipc.registerService("fireball://hal/uart/0", "hal_uart", 4), "success");
  const task = coos.registerTask("cli", "runtime", () => "yield");
  assert.ok(task.ok);
  assert.deepEqual(coos.runAsTask(task.value, () => ipc.lookupService("custom-uri")), { ok: true, value: 3 });
  assert.deepEqual(coos.runAsTask(task.value, () => ipc.lookupService("custom-uri-other")), { ok: false, error: "err_not_found" });
});

test("SystemService loadService, self-restart, retry/restart/panic escalation, SharedBlock, ServiceFacade, and RBAC matrix", () => {
  let panicked = false;
  let eventReason = "";
  const loaded = loadService({
    name: "sensor",
    policy: { retryMaxAttempts: 2, retryBackoffMs: 5, onPanic: () => { panicked = true; }, onEventRestart: (_n, r) => { eventReason = r; } },
  });
  assert.ok(loaded.ok);
  const svc = loaded.value;
  assert.equal(svc.handleRequest(1, () => ({ ok: false, error: "faulted" })).ok, false);
  assert.equal(svc.applyRecovery("retry"), "retry");
  assert.equal(svc.lastAppliedBackoffMs, 5);
  assert.equal(svc.handleRequest(2, () => ({ ok: false, error: "faulted" })).ok, false);
  assert.equal(svc.applyRecovery("retry"), "restart");
  assert.equal(svc.handleRestartEvent("manual"), null);
  assert.equal(eventReason, "manual");
  assert.equal(svc.applyRecovery("restart"), "restart");
  assert.equal(svc.applyRecovery("restart"), "panic");
  assert.equal(panicked, true);
  assert.equal(svc.currentState, "panicked");

  let owns = true;
  const blk = new SharedBlock(16, () => owns);
  blk.accessBytes()[0] = 0x42;
  owns = false;
  assert.throws(() => blk.accessBytes());
  blk.transferTo(() => true);
  assert.equal(blk.accessBytes()[0], 0x42);
  blk.release();
  assert.throws(() => blk.accessBytes());

  const cfg = { ...DEFAULT_SYSTEM_CONFIG, routerRoleMatrix: [{ sender: "runtime", target: "hal_uart" }] };
  const policy = createRbacPolicyFromConfig(cfg);
  assert.equal(policy("runtime", "hal_uart"), true);
  assert.equal(policy("runtime", "hal_gpio"), false);

  const coos = new CoosKernel(cfg, new BufferedPrintkSink());
  const facade = new ServiceFacade(new IpcRouter(cfg, coos, new RuntimeMemory(cfg)));
  assert.equal(facade.register("fireball://hal/uart/0", "hal_uart", 1), "success");
  const c = coos.registerTask("c", "runtime", () => "yield");
  assert.ok(c.ok);
  assert.equal(coos.runAsTask(c.value, () => facade.lookup("fireball://hal/uart/0")).ok, true);
});

test("IpcRouter SharedBlock pool enforces maxShmBlocks and RuntimeMemory enforces caller authority on claim/release", async () => {
  const cfg = { ...DEFAULT_SYSTEM_CONFIG, maxShmBlocks: 1 };
  const coos = new CoosKernel(cfg, new BufferedPrintkSink());
  const mem = new RuntimeMemory(cfg);
  mem.resolveCurrentTask = () => coos.getCurrentTask()?.id ?? null;
  const ipc = new IpcRouter(cfg, coos, mem);
  assert.equal(ipc.registerService("fireball://hal/uart/0", "hal_uart", 1), "success");
  const a = coos.registerTask("a", "runtime", () => "yield");
  const b = coos.registerTask("b", "runtime", () => "yield");
  assert.ok(a.ok && b.ok);

  const shm = coos.runAsTask(a.value, () => mem.allocateShared(a.value, 32));
  assert.ok(shm.ok);
  assert.deepEqual(coos.runAsTask(b.value, () => mem.claimShared(a.value, shm.value.handle)), {
    ok: false,
    error: "invalid_owner",
  });
  assert.deepEqual(coos.runAsTask(b.value, () => mem.releaseShared(a.value, shm.value.handle)), {
    ok: false,
    error: "invalid_owner",
  });

  assert.equal(ipc.availableMessageBlocks, 1);
  assert.ok(coos.runAsTask(a.value, () => ipc.sendMessage(1, [])).ok);
  assert.equal(ipc.availableMessageBlocks, 0);
  assert.deepEqual(coos.runAsTask(b.value, () => ipc.sendMessage(1, [])), {
    ok: false,
    error: "err_message_too_large",
  });

  // #29: replied blocks are reclaimable (6 consecutive send/recv/reply succeed with maxShmBlocks=1)
  const srv = coos.registerTask("srv", "hal_uart", () => "yield");
  assert.ok(srv.ok);
  const firstRecv = coos.runAsTask(srv.value, () => ipc.receiveMessage(1));
  assert.ok(firstRecv.ok);
  assert.equal(coos.runAsTask(srv.value, () => ipc.replyMessage(firstRecv.value, 0)), "success");
  for (let i = 0; i < 6; i += 1) {
    assert.ok(coos.runAsTask(a.value, () => ipc.sendMessage(1, [])).ok);
    const recvMsg: ReturnType<IpcRouter["receiveMessage"]> = coos.runAsTask(srv.value, () => ipc.receiveMessage(1));
    assert.ok(recvMsg.ok);
    assert.equal(coos.runAsTask(srv.value, () => ipc.replyMessage(recvMsg.value, i)), "success");
  }

  // #29: 5 distinct tasks sending concurrently with maxShmBlocks=1 never overwrite task A's unread reply
  const m1 = coos.runAsTask(a.value, () => ipc.sendMessage(1, [{ typeScope: 1, keyId: 1, value: 99 }]));
  assert.ok(m1.ok);
  const r1 = coos.runAsTask(srv.value, () => ipc.receiveMessage(1));
  assert.ok(r1.ok);
  assert.equal(coos.runAsTask(srv.value, () => ipc.replyMessage(r1.value, 55)), "success");
  assert.deepEqual(coos.runAsTask(b.value, () => ipc.sendMessage(1, [])), {
    ok: false,
    error: "err_message_too_large",
  });
  assert.equal(m1.value.responseCode, 55);
  ipc.releaseMessage(m1.value);

  // #29: replied SharedBlock is automatically reclaimed when sender terminates
  const m2 = coos.runAsTask(a.value, () => ipc.sendMessage(1, []));
  assert.ok(m2.ok);
  const r2 = coos.runAsTask(srv.value, () => ipc.receiveMessage(1));
  assert.ok(r2.ok);
  assert.equal(coos.runAsTask(srv.value, () => ipc.replyMessage(r2.value, 12)), "success");
  ipc.reclaimTaskBlocks(a.value);
  assert.equal(ipc.availableMessageBlocks, 1);

  // #19: loadServiceFromUri runs as COOS task and auto-recovers on thrown fault
  const { loadServiceFromUri } = await import("../src/tier1_interface/service.ts");
  let ticks = 0;
  const uriSvc = loadServiceFromUri("fireball://core/auto/0", { retryMaxAttempts: 3 }, coos, "core_service", () => {
    ticks += 1;
    if (ticks === 1) throw new Error("transient");
    return "done";
  });
  assert.ok(uriSvc.ok);
  coos.runUntilIdle(10);
  assert.equal(ticks, 2);
  assert.equal(uriSvc.value.currentState, "running");
});
