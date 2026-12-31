import assert from "node:assert/strict";
import { IPC_SCOPE_RESOURCE_U32 } from "../src/tier1_interface/ipc_kv.ts";
import type { IpcRouter } from "../src/tier1_interface/ipc.ts";
import { BufferedPrintkSink } from "../src/tier3_platform/printk_console.ts";
import { CoosKernel } from "../src/tier1_core/coos.ts";
import type { SystemConfig } from "../src/tier1_core/config.ts";
import { RuntimeMemory } from "../src/tier2_runtime/memory.ts";
import { SharedMapping, type SharedMappingSource, VmmioSpace } from "../src/tier2_runtime/vmmio.ts";

/** Register the task numbers used by standalone guest memory fixtures. */
export function registerShmTasks(coos: CoosKernel, count: number): void {
  for (let id = 1; id <= count; id++) {
    const task = coos.registerTask("shm-" + id, "runtime", () => "yield");
    assert.ok(task.ok && task.value === id);
  }
}

/** The request, reply and cancellation all go through the scheduler. */
export function shmRoute(coos: CoosKernel, ipc: IpcRouter) {
  const uri = "fireball://hal/uart/3";
  const sender = coos.registerTask("client", "runtime", () => "yield");
  const receiver = coos.registerTask("server", "hal_uart", () => "yield", undefined, uri);
  assert.ok(sender.ok && receiver.ok);
  const a = sender.value, b = receiver.value;
  function send(handle: number) {
    const sent = coos.runAsTask(a, () => ipc.sendMessage(3, [
      { typeScope: IPC_SCOPE_RESOURCE_U32, keyId: 1, value: handle },
    ]));
    assert.ok(sent.ok);
    const msg = sent.value;
    return {
      msg,
      receive: () => coos.runAsTask(b, () => {
        const got = ipc.receiveMessage(3);
        assert.ok(got.ok && got.value === msg);
        return msg.entries.at(0).value;
      }),
      reply: () => {
        assert.equal(coos.runAsTask(b, () => ipc.replyMessage(msg, 0)), "success");
        const returned = coos.runAsTask(a, () => msg.entries.at(0).value);
        ipc.releaseMessage(msg);
        return returned;
      },
    };
  }
  return { a, b, send };
}

export function mappedRoute(config: SystemConfig) {
  const coos = new CoosKernel(config, new BufferedPrintkSink());
  const { memory, ipc } = RuntimeMemory.withIpc(config, coos, { routes: [{ uri: "fireball://hal/uart/3", role: "hal_uart", channel: 3 }], pageMapper: SharedMapping });
  const route = shmRoute(coos, ipc);
  assert.equal(route.a, 1);
  assert.equal(route.b, 2);
  return { memory, coos, ipc, ...route };
}

export function mappedMemory(config: SystemConfig, currentTask: () => number | null = () => 1): RuntimeMemory {
  return new RuntimeMemory(config, currentTask, undefined, undefined, SharedMapping);
}

/** One complete allocation for isolated vMMIO tests without a RuntimeMemory. */
export function sharedSource(bytes: Uint8Array, readOwner: () => number | null): SharedMappingSource {
  const mapping = new SharedMapping(bytes, bytes, readOwner);
  return { sharedMapping: () => mapping };
}

/** Exercise the same checked Stage 3 operations as the guest. Never return the backing. */
export function sharedBlock(source: SharedMappingSource, handle: number, owner: number, length: number) {
  const space = new VmmioSpace(1, 1);
  const base = 0xe000_0000;
  assert.ok(space.mapShared(base, handle, source));
  return {
    read() {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        const result = space.loadU8(base + i, owner);
        assert.ok(result.ok);
        bytes[i] = result.value;
      }
      return bytes;
    },
    write(offset: number, value: number) {
      assert.ok(space.storeU8(base + offset, value, owner).ok);
    },
    fill(value: number) {
      for (let i = 0; i < length; i++) this.write(i, value);
    },
  };
}
