import { MutableFlatMapStorage, type ReadOnlyFlatMapView } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result } from "../tier1_core/types.ts";
import {
  VIRQ_RET_HANDLED,
  VIRQ_RET_PASS_THROUGH,
  VIRQ_RET_REJECT,
  type ExecutionContext,
  type ImportedModuleFunc,
} from "./execution_context.ts";
import { getFuncType, type WasmModuleView } from "./wasm/module.ts";
import { VALTYPE_I32 } from "./wasm/opcodes.ts";

/**
 * Tier 2 hierarchical vIRQ dispatcher aligned with docs/components/tier2_runtime/runtime_vmmio.md §4.7:
 * - Static nodes: 0=root, 1=DEVICE, 2=SYSTEM, 3=RUNTIME, 4=FAULT, 5+n=device[n].
 * - Cause vector IDs: DEVICE n (0x0100 + n), SYSTEM (0x1000), RUNTIME (0x2000), FAULT (0x3000).
 * - Guest register/unregister requests are staged in pendingNodes and atomically committed at
 *   COOS cooperative boundaries via commitPending().
 */
export const VIRQ_DEVICE_BASE = 0x0100;
export const VIRQ_SYSTEM = 0x1000;
export const VIRQ_RUNTIME = 0x2000;
export const VIRQ_FAULT = 0x3000;

const fixedVectors: readonly number[] = [VIRQ_SYSTEM, VIRQ_RUNTIME, VIRQ_FAULT];

function sourceVector(row: number): number {
  return fixedVectors[row] ?? VIRQ_DEVICE_BASE + row - fixedVectors.length;
}

/** Inverse of the FC=12 source rows. Never coerce a malformed pair into a valid key. */
export function virqSourceRow(devices: number, vector: number, source: number): number | undefined {
  if (!Number.isInteger(source) || source < 0) return undefined;
  const deviceRow = fixedVectors.length + source;
  if (source < devices && vector === sourceVector(deviceRow)) return deviceRow;
  if (source !== 0) return undefined;
  const row = fixedVectors.indexOf(vector);
  return row < 0 ? undefined : row;
}

export const VIRQ_NODE_ROOT = 0;
export const VIRQ_NODE_DEVICE = 1;
export const VIRQ_NODE_SYSTEM = 2;
export const VIRQ_NODE_RUNTIME = 3;
export const VIRQ_NODE_FAULT = 4;
export const VIRQ_NODE_DEV_BASE = 5;
export const VIRQ_UNREGISTERED = 0xffff_ffff;

export { VIRQ_RET_HANDLED, VIRQ_RET_PASS_THROUGH, VIRQ_RET_REJECT };

const WASI_ERRNO_INVAL = 28;

// Imports point only to earlier instances. Compare the final instance AND
// function, since a shared table can name a function the entry never imported.
function definition(binding: ImportedModuleFunc): ImportedModuleFunc {
  for (;;) {
    const next = binding.importedFuncs[binding.funcIndex];
    if (!next) return binding;
    binding = next;
  }
}

/** Snapshot the published table once. Zero is the C ABI null pointer, even
 * when a non-C module populated slot zero. No lookup on the delivery path. */
export function virqSlotIndex(entry: ExecutionContext, slot: number): number | null {
  if (slot === 0) return null;
  const element = entry.table.get(slot);
  if (element === null || typeof element === "number") return element;
  const target = definition(element);
  if (target.mod === entry.mod && target.importedFuncs === entry.importedFuncs) return target.funcIndex;
  for (let i = 0; i < entry.mod.importedFuncCount; i++) {
    const binding = entry.importedFuncs[i];
    if (!binding) continue;
    const candidate = definition(binding);
    if (candidate.mod === target.mod && candidate.importedFuncs === target.importedFuncs &&
        candidate.funcIndex === target.funcIndex) return i;
  }
  return null;
}

function isVirqCallbackSignature(mod: WasmModuleView, funcIdx: number): boolean {
  const ft = getFuncType(mod, funcIdx);
  if (!ft || ft.params.length !== 5 || ft.results.length !== 1) return false;
  if (ft.results[0] !== VALTYPE_I32) return false;
  return ft.params.every((p) => p === VALTYPE_I32);
}

export class VirqController {
  private readonly handlers: MutableFlatMapStorage<number>;
  private readonly handlerView: ReadOnlyFlatMapView<number>;
  readonly maxDevices: number;
  readonly categoryCount: number;
  readonly maxSources: number;
  private readonly activeNodes: Uint32Array;
  private readonly pendingNodes: Uint32Array;
  private readonly pendingDirty: Uint8Array;

  constructor(
    maxNodes: number,
    maxDevices = Math.max(0, maxNodes - VIRQ_NODE_DEV_BASE),
    categoryCount = 4,
    maxSources = fixedVectors.length + maxDevices,
  ) {
    this.handlers = new MutableFlatMapStorage<number>(maxNodes);
    this.handlerView = this.handlers.view();
    this.maxDevices = maxDevices;
    this.categoryCount = categoryCount;
    this.maxSources = maxSources;
    const total = 1 + categoryCount + maxDevices;
    this.activeNodes = new Uint32Array(total).fill(VIRQ_UNREGISTERED);
    this.pendingNodes = new Uint32Array(total).fill(VIRQ_UNREGISTERED);
    this.pendingDirty = new Uint8Array(Math.ceil(total / 8));
  }

  /** FC=12, after the fixed VPN, width and alignment checks. */
  readRegister(offset: number): number {
    if (offset < 0x100) {
      const source = offset >>> 4;
      if (source >= this.maxSources || source >= fixedVectors.length + this.maxDevices) return 0;
      switch (offset & 15) {
        case 0: return sourceVector(source);
        case 4: return source < fixedVectors.length ? VIRQ_NODE_SYSTEM + source : VIRQ_NODE_DEVICE;
        case 8: return source < fixedVectors.length ? 0 : source - fixedVectors.length;
        case 12: return 1;
      }
    }
    if (offset >= 0x100 && offset <= 0x110) return this.activeNodes[(offset - 0x100) >>> 2] ?? 0;
    if (offset >= 0x120 && offset < 0x140) {
      return this.activeNodes[VIRQ_NODE_DEV_BASE + ((offset - 0x120) >>> 2)] ?? 0;
    }
    return 0;
  }

  clear(): void {
    this.handlers.clear();
    this.activeNodes.fill(VIRQ_UNREGISTERED);
    this.pendingNodes.fill(VIRQ_UNREGISTERED);
    this.pendingDirty.fill(0);
  }

  // Legacy vector-keyed API preserved for existing vector-resolution unit tests.
  register(nodeId: number, functionIndex: number): boolean {
    return this.handlers.insert(nodeId >>> 0, functionIndex >>> 0);
  }

  unregister(nodeId: number): boolean {
    return this.handlers.remove(nodeId >>> 0);
  }

  resolveHandler(event: InterruptEvent): number | null {
    if (virqSourceRow(this.maxDevices, event.vectorId, event.sourceId) === undefined) return null;
    const exact = this.handlerView.find(event.vectorId >>> 0);
    if (exact !== undefined) return exact;
    if (event.vectorId >= VIRQ_DEVICE_BASE && event.vectorId < VIRQ_DEVICE_BASE + 0x100) {
      const deviceRoot = this.handlerView.find(VIRQ_DEVICE_BASE);
      if (deviceRoot !== undefined) return deviceRoot;
    }
    return null;
  }

  isValidNodeId(nodeId: number): boolean {
    return Number.isInteger(nodeId) && nodeId >= 0 && nodeId < this.activeNodes.length;
  }

  registerPending(nodeId: number, functionIndex: number, mod: WasmModuleView | null): Result<void, number> {
    if (!mod || !this.isValidNodeId(nodeId) || !Number.isInteger(functionIndex) || functionIndex < 0) {
      return err(WASI_ERRNO_INVAL);
    }
    if (!isVirqCallbackSignature(mod, functionIndex)) {
      return err(WASI_ERRNO_INVAL);
    }
    this.pendingNodes[nodeId] = functionIndex >>> 0;
    this.pendingDirty[nodeId >>> 3] = this.pendingDirty[nodeId >>> 3]! | (1 << (nodeId & 7));
    return ok(undefined);
  }

  unregisterPending(nodeId: number): Result<void, number> {
    if (!this.isValidNodeId(nodeId)) return err(WASI_ERRNO_INVAL);
    this.pendingNodes[nodeId] = VIRQ_UNREGISTERED;
    this.pendingDirty[nodeId >>> 3] = this.pendingDirty[nodeId >>> 3]! | (1 << (nodeId & 7));
    return ok(undefined);
  }

  commitPending(): number {
    let count = 0;
    for (let i = 0; i < this.activeNodes.length; i += 1) {
      if (!(this.pendingDirty[i >>> 3]! & (1 << (i & 7)))) continue;
      this.activeNodes[i] = this.pendingNodes[i]!;
      count += 1;
    }
    this.pendingDirty.fill(0);
    return count;
  }

  activeNodeHandler(nodeId: number): number | null {
    if (!this.isValidNodeId(nodeId)) return null;
    const val = this.activeNodes[nodeId]!;
    return val === VIRQ_UNREGISTERED ? null : val;
  }

  nodeChainForEvent(event: InterruptEvent): readonly number[] {
    const row = virqSourceRow(this.maxDevices, event.vectorId, event.sourceId);
    if (row === undefined) return [];
    if (row < fixedVectors.length) return [VIRQ_NODE_ROOT, VIRQ_NODE_SYSTEM + row];
    return [VIRQ_NODE_ROOT, VIRQ_NODE_DEVICE, VIRQ_NODE_DEV_BASE + row - fixedVectors.length];
  }
}
