import type { SharedMappingSource } from "../src/tier2_runtime/vmmio.ts";

/** One complete allocation for isolated vMMIO tests without a RuntimeMemory. */
export function sharedSource(bytes: Uint8Array, readSharedOwner: SharedMappingSource["readSharedOwner"]): SharedMappingSource {
  return { getSharedBytes: () => bytes, readSharedOwner };
}
