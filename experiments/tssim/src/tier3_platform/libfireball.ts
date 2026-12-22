import type { HostCallBridge, HostCallResult } from "../tier2_runtime/syscall.ts";

/**
 * Tier 3 Platform raw 4-argument guest import shim (libfireball).
 */
export type RawFireballDispatch = (
  op: number,
  arg0: number,
  arg1: number,
  arg2: number,
) => HostCallResult;

export function registerLibFireball(bridge: HostCallBridge, dispatch: RawFireballDispatch): void {
  bridge.register("fireball", "call", (args): HostCallResult => {
    const op = Number(args[0] ?? 0) >>> 0;
    const a0 = Number(args[1] ?? 0) >>> 0;
    const a1 = Number(args[2] ?? 0) >>> 0;
    const a2 = Number(args[3] ?? 0) >>> 0;
    return dispatch(op, a0, a1, a2);
  });
}
