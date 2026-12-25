import { MutableFlatMapStorage } from "../tier1_core/containers.ts";
import { err, ok, type InterruptEvent, type Result } from "../tier1_core/types.ts";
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

export const VIRQ_NODE_ROOT = 0;
export const VIRQ_NODE_DEVICE = 1;
export const VIRQ_NODE_SYSTEM = 2;
export const VIRQ_NODE_RUNTIME = 3;
export const VIRQ_NODE_FAULT = 4;
export const VIRQ_NODE_DEV_BASE = 5;
export const VIRQ_UNREGISTERED = 0xffff_ffff;

export const VIRQ_RET_HANDLED = 0;
export const VIRQ_RET_PASS_THROUGH = 1;
export const VIRQ_RET_REJECT = 2;

const WASI_ERRNO_INVAL = 28;

function isVirqCallbackSignature(mod: WasmModuleView, funcIdx: number): boolean {
  const ft = getFuncType(mod, funcIdx);
  if (!ft || ft.params.length !== 5 || ft.results.length !== 1) return false;
  if (ft.results[0] !== VALTYPE_I32) return false;
  return ft.params.every((p) => p === VALTYPE_I32);
}

export class VirqController {
  private readonly handlers: MutableFlatMapStorage<number>;
  readonly maxDevices: number;
  readonly categoryCount: number;
  readonly maxSources: number;
  private readonly activeNodes: Uint32Array;
  private readonly pendingNodes: Uint32Array;
  private readonly pendingDirty: Uint8Array;
  private readonly pageWords = new Uint32Array(1024);

  constructor(
    maxNodes: number,
    maxDevices = Math.max(0, maxNodes - VIRQ_NODE_DEV_BASE),
    categoryCount = 4,
    maxSources = 3 + maxDevices,
  ) {
    this.handlers = new MutableFlatMapStorage<number>(maxNodes);
    this.maxDevices = maxDevices;
    this.categoryCount = categoryCount;
    this.maxSources = maxSources;
    const total = 1 + categoryCount + maxDevices;
    this.activeNodes = new Uint32Array(total).fill(VIRQ_UNREGISTERED);
    this.pendingNodes = new Uint32Array(total).fill(VIRQ_UNREGISTERED);
    this.pendingDirty = new Uint8Array(total);
    this.initStaticSourceTable();
  }

  private initStaticSourceTable(): void {
    // 16-byte descriptors at 0x000..0x0FF (up to 16 static descriptors).
    let slot = 0;
    const writeDesc = (vectorId: number, catNode: number, sourceId: number, flags: number): void => {
      if (slot >= 16 || slot >= this.maxSources) return;
      const base = slot * 4;
      this.pageWords[base] = vectorId >>> 0;
      this.pageWords[base + 1] = catNode >>> 0;
      this.pageWords[base + 2] = sourceId >>> 0;
      this.pageWords[base + 3] = flags >>> 0;
      slot += 1;
    };
    writeDesc(VIRQ_SYSTEM, VIRQ_NODE_SYSTEM, 0, 1);
    writeDesc(VIRQ_RUNTIME, VIRQ_NODE_RUNTIME, 0, 1);
    writeDesc(VIRQ_FAULT, VIRQ_NODE_FAULT, 0, 1);
    for (let n = 0; n < this.maxDevices; n += 1) {
      writeDesc(VIRQ_DEVICE_BASE + n, VIRQ_NODE_DEVICE, n, 1);
    }
    this.refreshSlotSnapshot();
  }

  private refreshSlotSnapshot(): void {
    this.pageWords[0x100 >>> 2] = this.activeNodes[VIRQ_NODE_ROOT]!;
    this.pageWords[0x104 >>> 2] = this.activeNodes[VIRQ_NODE_DEVICE]!;
    this.pageWords[0x108 >>> 2] = this.activeNodes[VIRQ_NODE_SYSTEM]!;
    this.pageWords[0x10c >>> 2] = this.activeNodes[VIRQ_NODE_RUNTIME]!;
    this.pageWords[0x110 >>> 2] = this.activeNodes[VIRQ_NODE_FAULT]!;
    const devSlots = Math.min(this.maxDevices, 8);
    for (let n = 0; n < devSlots; n += 1) {
      this.pageWords[(0x120 + n * 4) >>> 2] = this.activeNodes[VIRQ_NODE_DEV_BASE + n]!;
    }
  }

  clear(): void {
    this.handlers.clear();
    this.activeNodes.fill(VIRQ_UNREGISTERED);
    this.pendingNodes.fill(VIRQ_UNREGISTERED);
    this.pendingDirty.fill(0);
    this.refreshSlotSnapshot();
  }

  // Legacy vector-keyed API preserved for existing vector-resolution unit tests.
  register(nodeId: number, functionIndex: number): boolean {
    return this.handlers.insert(nodeId >>> 0, functionIndex >>> 0);
  }

  unregister(nodeId: number): boolean {
    return this.handlers.remove(nodeId >>> 0);
  }

  resolveHandler(event: InterruptEvent): number | null {
    const exact = this.handlers.find(event.vectorId >>> 0);
    if (exact !== undefined) return exact;
    if (event.vectorId >= VIRQ_DEVICE_BASE && event.vectorId < VIRQ_DEVICE_BASE + 0x100) {
      const deviceRoot = this.handlers.find(VIRQ_DEVICE_BASE);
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
    this.pendingDirty[nodeId] = 1;
    return ok(undefined);
  }

  unregisterPending(nodeId: number): Result<void, number> {
    if (!this.isValidNodeId(nodeId)) return err(WASI_ERRNO_INVAL);
    this.pendingNodes[nodeId] = VIRQ_UNREGISTERED;
    this.pendingDirty[nodeId] = 1;
    return ok(undefined);
  }

  commitPending(): number {
    let count = 0;
    for (let i = 0; i < this.activeNodes.length; i += 1) {
      if (this.pendingDirty[i] === 0) continue;
      this.activeNodes[i] = this.pendingNodes[i]!;
      this.pendingDirty[i] = 0;
      count += 1;
    }
    if (count > 0) this.refreshSlotSnapshot();
    return count;
  }

  activeNodeHandler(nodeId: number): number | null {
    if (!this.isValidNodeId(nodeId)) return null;
    const val = this.activeNodes[nodeId]!;
    return val === VIRQ_UNREGISTERED ? null : val;
  }

  nodeChainForEvent(event: InterruptEvent): readonly number[] {
    const vec = event.vectorId >>> 0;
    if (vec >= VIRQ_DEVICE_BASE && vec < VIRQ_DEVICE_BASE + this.maxDevices) {
      return [VIRQ_NODE_ROOT, VIRQ_NODE_DEVICE, VIRQ_NODE_DEV_BASE + (vec - VIRQ_DEVICE_BASE)];
    }
    if (vec === VIRQ_SYSTEM) return [VIRQ_NODE_ROOT, VIRQ_NODE_SYSTEM];
    if (vec === VIRQ_RUNTIME) return [VIRQ_NODE_ROOT, VIRQ_NODE_RUNTIME];
    if (vec === VIRQ_FAULT) return [VIRQ_NODE_ROOT, VIRQ_NODE_FAULT];
    return [];
  }

  getPageSnapshot(): Uint32Array {
    return this.pageWords;
  }
}
