import assert from "node:assert/strict";
import type { CoosKernel } from "../src/tier1_core/coos.ts";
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
