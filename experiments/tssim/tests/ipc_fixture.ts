import assert from "node:assert/strict";
import { createSystem } from "../src/composition/create_system.ts";
import type { SecurityRole } from "../src/tier1_core/types.ts";

export const uri = "fireball://core/service/0";

export function fixture() {
  const { coos, ipc, memory } = createSystem({ config: { profileName: "host-ipc-matrix", maxChannels: 64 } });
  function task(role: SecurityRole, serviceUri?: string) {
    const t = coos.registerTask(role, role, () => "yield", undefined, serviceUri);
    assert.ok(t.ok);
    return t.value;
  }
  const runtime = task("runtime"), debuggerId = task("debugger"), server = task("core_service", uri);
  assert.equal(ipc.registerService(uri, "core_service", 3), "success");
  const lookup = (id: number, name = uri) => {
    const result = coos.runAsTask(id, () => ipc.lookupService(name));
    assert.ok(result.ok);
    return result.value;
  };
  const receive = (id = server) => coos.runAsTask(id, () => ipc.receiveMessage());
  return { coos, ipc, memory, task, runtime, debuggerId, server, lookup, receive };
}
