import { BitSet } from "../../tier1_core/containers.ts";
import { MAX_RESIDENT_SLOTS } from "./common_code.ts";
import { JIT_CARD_SHIFT } from "./scoring.ts";

/**
 * 3-bank rotating JIT code cache with ZERO Map/Set (mirrors jit_runtime.md §3.1/§3.3):
 * - Fixed-capacity slot array (`entriesBySlot[254]`, slots 0..0xfd).
 * - Per-bank `headPc`-sorted entry arrays + total sorted index (`allSortedSlots`, binary search).
 * - Fixed-size 2-bit card table + 1-bit dirty bitmap + bounded aging sweep
 *   (EXECUTED -> UNEXECUTED ONLY per {GOTCHA-JITR-09}).
 * - Oldest execute-only invariant ({JIT_OldestExecuteOnly}, {GOTCHA-JITR-02}).
 * - Fixed-size intrusive inbound-chain reverse index (`Int16Array` buckets + next links, {GOTCHA-JITR-03}).
 * - Fixed-capacity LIFO reverse compile queue (`Uint32Array`, {JIT_ReverseCompilationOrder}).
 */
export const CARD_UNEXECUTED = 0;
export const CARD_EXECUTED = 1;
export const CARD_HOT = 2;
export const CARD_COMPILED = 3;
export type CardState = 0 | 1 | 2 | 3;

export { MAX_RESIDENT_SLOTS };

export type BankRole = "active" | "warm" | "oldest";

export interface CachedTraceEntry {
  readonly slotId: number;
  readonly headPc: number;
  readonly successorPc: number | null;
  readonly bankIndex: number;
  readonly codeBytes: number;
  chainTargetSlot: number | null;
}

interface CacheBank {
  role: BankRole;
  usedBytes: number;
  readonly capacityBytes: number;
  readonly entries: CachedTraceEntry[]; // kept sorted ascending by headPc
}

export interface CacheStats {
  rotations: number;
  evictions: number;
  unlinkedChains: number;
  agingDecays: number;
  rejectedOldestChains: number;
}

export interface CacheHooks {
  readonly onEvict?: (victim: CachedTraceEntry) => void;
  readonly onLink?: (srcSlot: number, targetSlot: number) => void;
  readonly onUnlink?: (srcSlot: number, targetSlot: number) => void;
}

export class ThreeBankCodeCache {
  private readonly banks: [CacheBank, CacheBank, CacheBank];
  private readonly entriesBySlot: (CachedTraceEntry | undefined)[];
  private readonly allSortedSlots = new Uint8Array(MAX_RESIDENT_SLOTS);
  private residentCountValue = 0;
  // Intrusive reverse index: 1 byte per bucket/slot (72 slots <= 127) matching jit_runtime.md §3.3
  private readonly inboundBuckets: Int8Array;
  private readonly inboundTargetOf = new Int8Array(MAX_RESIDENT_SLOTS);
  private readonly inboundNext = new Int8Array(MAX_RESIDENT_SLOTS);
  // Fixed LIFO reverse compile queue (stores u16 blockIndex)
  private readonly compileQueue: Uint16Array;
  private compileQueueLen = 0;
  private readonly freeSlots: number[] = [];
  private readonly cards: Uint8Array;
  private readonly dirtyBitmap: BitSet;
  private readonly hooks: CacheHooks;
  private agingCursor = 0;
  private nextFreshSlot = 0;
  readonly stats: CacheStats = {
    rotations: 0,
    evictions: 0,
    unlinkedChains: 0,
    agingDecays: 0,
    rejectedOldestChains: 0,
  };

  constructor(
    bankCapacityBytes: number,
    codeByteLength: number,
    hooks: CacheHooks = {},
    inboundBucketCount = 64,
    compileQueueCapacity = MAX_RESIDENT_SLOTS,
  ) {
    this.banks = [
      { role: "active", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
      { role: "warm", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
      { role: "oldest", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
    ];
    this.entriesBySlot = new Array<CachedTraceEntry | undefined>(MAX_RESIDENT_SLOTS).fill(undefined);
    this.inboundBuckets = new Int8Array(inboundBucketCount).fill(-1);
    this.inboundTargetOf.fill(-1);
    this.inboundNext.fill(-1);
    this.compileQueue = new Uint16Array(compileQueueCapacity);
    const cardCount = Math.max(1, Math.ceil(Math.max(1, codeByteLength) / (1 << JIT_CARD_SHIFT)));
    this.cards = new Uint8Array(cardCount);
    this.dirtyBitmap = new BitSet(cardCount);
    this.hooks = hooks;
  }

  get residentCount(): number {
    return this.residentCountValue;
  }

  private bucketFor(targetSlot: number): number {
    return targetSlot % this.inboundBuckets.length;
  }

  /** Return the slot ID the next `insert()` call will occupy (rotates first if full). */
  peekNextSlot(): number {
    if (this.freeSlots.length > 0) {
      return this.freeSlots[this.freeSlots.length - 1]!;
    }
    if (this.nextFreshSlot < MAX_RESIDENT_SLOTS) {
      return this.nextFreshSlot;
    }
    for (let i = 0; i < 3 && this.freeSlots.length === 0; i += 1) {
      this.rotateAndEvictOldest();
    }
    if (this.freeSlots.length === 0) {
      throw new Error("JIT descriptor slot table exhausted");
    }
    return this.freeSlots[this.freeSlots.length - 1]!;
  }

  private allocateSlot(): number {
    const recycled = this.freeSlots.pop();
    if (recycled !== undefined) return recycled;
    if (this.nextFreshSlot < MAX_RESIDENT_SLOTS) {
      const slot = this.nextFreshSlot;
      this.nextFreshSlot += 1;
      return slot;
    }
    for (let i = 0; i < 3 && this.freeSlots.length === 0; i += 1) {
      this.rotateAndEvictOldest();
    }
    const reclaimed = this.freeSlots.pop();
    if (reclaimed === undefined) {
      throw new Error("JIT descriptor slot table exhausted");
    }
    return reclaimed;
  }

  private bankWithRole(role: BankRole): CacheBank {
    const found = this.banks.find((b) => b.role === role);
    if (!found) throw new Error(`Missing bank with role ${role}`);
    return found;
  }

  private insertSortedAll(slotId: number, headPc: number): void {
    let pos = this.residentCountValue;
    while (pos > 0) {
      const prevSlot = this.allSortedSlots[pos - 1]!;
      const prev = this.entriesBySlot[prevSlot]!;
      if (prev.headPc <= headPc) break;
      this.allSortedSlots[pos] = prevSlot;
      pos -= 1;
    }
    this.allSortedSlots[pos] = slotId;
    this.residentCountValue += 1;
  }

  private removeSortedAll(slotId: number): void {
    let idx = -1;
    for (let i = 0; i < this.residentCountValue; i += 1) {
      if (this.allSortedSlots[i] === slotId) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return;
    for (let i = idx; i < this.residentCountValue - 1; i += 1) {
      this.allSortedSlots[i] = this.allSortedSlots[i + 1]!;
    }
    this.residentCountValue -= 1;
  }

  private removeInboundNode(srcSlot: number, targetSlot: number): void {
    const b = this.bucketFor(targetSlot);
    let prev = -1;
    let cur = this.inboundBuckets[b]!;
    while (cur !== -1) {
      if (cur === srcSlot) {
        const next = this.inboundNext[cur]!;
        if (prev === -1) this.inboundBuckets[b] = next;
        else this.inboundNext[prev] = next;
        this.inboundNext[cur] = -1;
        this.inboundTargetOf[cur] = -1;
        return;
      }
      prev = cur;
      cur = this.inboundNext[cur]!;
    }
  }

  getCardState(pc: number): CardState {
    const card = pc >>> JIT_CARD_SHIFT;
    return (this.cards[card] ?? 0) as CardState;
  }

  markExecuted(pc: number): void {
    const card = pc >>> JIT_CARD_SHIFT;
    if (card >= this.cards.length) return;
    if (this.cards[card] === CARD_UNEXECUTED) {
      this.cards[card] = CARD_EXECUTED;
      this.dirtyBitmap.set(card, true);
    }
  }

  enqueueHot(pc: number, payload: number = pc): boolean {
    const card = pc >>> JIT_CARD_SHIFT;
    if (card >= this.cards.length) return false;
    const state = this.cards[card]!;
    if (state === CARD_COMPILED || state === CARD_HOT) {
      return false; // {GOTCHA-JITR-01}: suppress duplicate compile
    }
    if (this.compileQueueLen >= this.compileQueue.length) {
      return false;
    }
    this.cards[card] = CARD_HOT;
    this.compileQueue[this.compileQueueLen] = payload >>> 0;
    this.compileQueueLen += 1;
    return true;
  }

  popCompileRequest(): number | undefined {
    if (this.compileQueueLen === 0) return undefined;
    this.compileQueueLen -= 1;
    return this.compileQueue[this.compileQueueLen];
  }

  /** Bounded binary search on total `headPc`-sorted resident index. */
  getEntryByPc(pc: number): CachedTraceEntry | undefined {
    let lo = 0;
    let hi = this.residentCountValue - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const entry = this.entriesBySlot[this.allSortedSlots[mid]!]!;
      if (entry.headPc === pc) return entry;
      if (entry.headPc < pc) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  getEntryBySlot(slotId: number): CachedTraceEntry | undefined {
    if (slotId < 0 || slotId >= MAX_RESIDENT_SLOTS) return undefined;
    return this.entriesBySlot[slotId];
  }

  forEachResident(fn: (entry: CachedTraceEntry) => void): void {
    for (let i = 0; i < this.residentCountValue; i += 1) {
      const entry = this.entriesBySlot[this.allSortedSlots[i]!];
      if (entry) fn(entry);
    }
  }

  insert(headPc: number, successorPc: number | null, codeBytes: number): CachedTraceEntry {
    const active = this.bankWithRole("active");
    if (
      (active.usedBytes + codeBytes > active.capacityBytes && active.entries.length > 0) ||
      this.residentCountValue >= MAX_RESIDENT_SLOTS
    ) {
      this.rotateAndEvictOldest();
    }
    const targetBank = this.bankWithRole("active");
    const bankIndex = this.banks.indexOf(targetBank);
    const slotId = this.allocateSlot();
    const entry: CachedTraceEntry = {
      slotId,
      headPc,
      successorPc,
      bankIndex,
      codeBytes,
      chainTargetSlot: null,
    };
    // Keep per-bank array sorted ascending by headPc
    let insertPos = targetBank.entries.length;
    while (insertPos > 0 && targetBank.entries[insertPos - 1]!.headPc > headPc) {
      insertPos -= 1;
    }
    targetBank.entries.splice(insertPos, 0, entry);
    targetBank.usedBytes += codeBytes;
    this.entriesBySlot[slotId] = entry;
    this.insertSortedAll(slotId, headPc);
    const card = headPc >>> JIT_CARD_SHIFT;
    if (card < this.cards.length) {
      this.cards[card] = CARD_COMPILED;
    }
    return entry;
  }

  /**
   * Link srcSlot -> targetSlot unless target resides in Oldest ({JIT_OldestExecuteOnly}).
   */
  linkChain(srcSlot: number, targetSlot: number): boolean {
    const src = this.getEntryBySlot(srcSlot);
    const dst = this.getEntryBySlot(targetSlot);
    if (!src || !dst) return false;
    if (this.banks[dst.bankIndex]?.role === "oldest") {
      this.stats.rejectedOldestChains += 1;
      return false;
    }
    if (src.chainTargetSlot === targetSlot) {
      return true;
    }
    if (src.chainTargetSlot !== null) {
      const oldTarget = src.chainTargetSlot;
      this.removeInboundNode(srcSlot, oldTarget);
      this.hooks.onUnlink?.(srcSlot, oldTarget);
    }
    src.chainTargetSlot = targetSlot;
    const b = this.bucketFor(targetSlot);
    this.inboundTargetOf[srcSlot] = targetSlot;
    this.inboundNext[srcSlot] = this.inboundBuckets[b]!;
    this.inboundBuckets[b] = srcSlot;
    this.hooks.onLink?.(srcSlot, targetSlot);
    return true;
  }

  /**
   * Rotate Active -> Warm -> Oldest -> Active, unlinking inbound links to old Oldest
   * locally via the intrusive bucket list, recycling slots, and running one aging step.
   */
  rotateAndEvictOldest(): CachedTraceEntry[] {
    const oldest = this.bankWithRole("oldest");
    const evicted: CachedTraceEntry[] = [];
    for (const victim of oldest.entries) {
      const b = this.bucketFor(victim.slotId);
      let prev = -1;
      let cur = this.inboundBuckets[b]!;
      while (cur !== -1) {
        const next = this.inboundNext[cur]!;
        if (this.inboundTargetOf[cur] === victim.slotId) {
          if (prev === -1) this.inboundBuckets[b] = next;
          else this.inboundNext[prev] = next;
          this.inboundNext[cur] = -1;
          this.inboundTargetOf[cur] = -1;
          const src = this.entriesBySlot[cur];
          if (src && src.chainTargetSlot === victim.slotId) {
            src.chainTargetSlot = null;
            this.stats.unlinkedChains += 1;
            this.hooks.onUnlink?.(cur, victim.slotId);
          }
        } else {
          prev = cur;
        }
        cur = next;
      }
      if (victim.chainTargetSlot !== null) {
        const outTarget = victim.chainTargetSlot;
        this.removeInboundNode(victim.slotId, outTarget);
        victim.chainTargetSlot = null;
        this.hooks.onUnlink?.(victim.slotId, outTarget);
      }
      this.removeSortedAll(victim.slotId);
      this.entriesBySlot[victim.slotId] = undefined;
      this.freeSlots.push(victim.slotId);
      const card = victim.headPc >>> JIT_CARD_SHIFT;
      if (card < this.cards.length && this.cards[card] === CARD_COMPILED) {
        this.cards[card] = CARD_UNEXECUTED;
      }
      this.stats.evictions += 1;
      evicted.push(victim);
      this.hooks.onEvict?.(victim);
    }
    oldest.entries.length = 0;
    oldest.usedBytes = 0;

    for (const bank of this.banks) {
      if (bank.role === "active") bank.role = "warm";
      else if (bank.role === "warm") bank.role = "oldest";
      else bank.role = "active";
    }
    this.stats.rotations += 1;
    this.agingSweepStep();
    return evicted;
  }

  /**
   * One bounded aging step ({GOTCHA-JITR-09}): decays EXECUTED -> UNEXECUTED only.
   * HOT and COMPILED cards are strictly preserved.
   */
  agingSweepStep(maxUnits = 16): void {
    let units = 0;
    const total = this.cards.length;
    for (let scanned = 0; scanned < total && units < maxUnits; scanned += 1) {
      const card = (this.agingCursor + scanned) % total;
      if (!this.dirtyBitmap.get(card)) continue;
      this.dirtyBitmap.set(card, false);
      if (this.cards[card] === CARD_EXECUTED) {
        this.cards[card] = CARD_UNEXECUTED;
        this.stats.agingDecays += 1;
      }
      units += 1;
    }
    this.agingCursor = (this.agingCursor + maxUnits) % total;
  }

  /** Verify no resident entry references an evicted target (no_dangling_chain). */
  hasDanglingChain(): boolean {
    for (let i = 0; i < this.residentCountValue; i += 1) {
      const entry = this.entriesBySlot[this.allSortedSlots[i]!];
      if (entry && entry.chainTargetSlot !== null && !this.getEntryBySlot(entry.chainTargetSlot)) {
        return true;
      }
    }
    return false;
  }
}
