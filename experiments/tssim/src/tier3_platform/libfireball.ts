import type { HostCallBridge, HostCallHandler, HostCallResult } from "../tier2_runtime/syscall.ts";
import { VALTYPE_I32 } from "../tier2_runtime/wasm/opcodes.ts";

/**
 * Tier 3 Platform guest/host import shims (`libfireball.md` §5.1.1, `interface_wit.md` §5.3):
 * - B-34: `fireballCall0..6` wrappers forwarding opcode + up to 6 u32 arguments.
 * - B-35: Raw Core Wasm 5-import binding descriptor generator.
 */
export type RawFireballDispatch = (
  op: number,
  arg0: number,
  arg1: number,
  arg2: number,
) => HostCallResult;

export interface RawCoreWasmImportBinding {
  readonly module: string;
  readonly name: string;
  readonly paramCount: number;
}

export const RAW_CORE_WASM_IMPORTS: readonly RawCoreWasmImportBinding[] = [
  { module: "fireball", name: "fireball_call", paramCount: 7 },
  { module: "fireball", name: "virq_register", paramCount: 2 },
  { module: "fireball", name: "virq_register_slot", paramCount: 2 },
  { module: "fireball", name: "virq_unregister", paramCount: 1 },
  { module: "fireball", name: "vdma_start", paramCount: 3 },
];

export function generateRawCoreWasmBindings(bridge: HostCallBridge): Readonly<Record<string, HostCallHandler>> {
  const bindings: Record<string, HostCallHandler> = {};
  for (const spec of RAW_CORE_WASM_IMPORTS) {
    bindings[`${spec.module}.${spec.name}`] = (args, memory, callerTaskId, caller) => {
      const res = bridge.invoke(spec.module, spec.name, args.slice(0, spec.paramCount), memory, callerTaskId, caller);
      return res.ok ? res.value : { kind: "ok", value: 52 };
    };
  }
  return bindings;
}

export function createFireballCallWrappers(dispatch: HostCallHandler) {
  const call = (args: readonly number[], memory: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
    dispatch(args, memory, tid);
  return {
    fireballCall0: (op: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op], m, tid),
    fireballCall1: (op: number, a0: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0], m, tid),
    fireballCall2: (op: number, a0: number, a1: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0, a1], m, tid),
    fireballCall3: (op: number, a0: number, a1: number, a2: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0, a1, a2], m, tid),
    fireballCall4: (op: number, a0: number, a1: number, a2: number, a3: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0, a1, a2, a3], m, tid),
    fireballCall5: (op: number, a0: number, a1: number, a2: number, a3: number, a4: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0, a1, a2, a3, a4], m, tid),
    fireballCall6: (op: number, a0: number, a1: number, a2: number, a3: number, a4: number, a5: number, m: Parameters<HostCallHandler>[1], tid?: Parameters<HostCallHandler>[2]) =>
      call([op, a0, a1, a2, a3, a4, a5], m, tid),
  };
}

export function registerLibFireball(bridge: HostCallBridge, dispatch: RawFireballDispatch): void {
  bridge.register("fireball", "call", (args): HostCallResult => {
    const op = Number(args[0] ?? 0) >>> 0;
    const a0 = Number(args[1] ?? 0) >>> 0;
    const a1 = Number(args[2] ?? 0) >>> 0;
    const a2 = Number(args[3] ?? 0) >>> 0;
    return dispatch(op, a0, a1, a2);
  });
}

export function registerFireballCall(bridge: HostCallBridge, dispatch: HostCallHandler): void {
  bridge.register("fireball", "fireball_call", dispatch, {
    params: [VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32, VALTYPE_I32],
    results: [VALTYPE_I32],
  });
}
