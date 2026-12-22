import { BitSet } from "../../tier1_core/containers.ts";
import { JIT_CARD_SHIFT } from "./scoring.ts";

/**
 * 3-bank rotating JIT code cache with:
 * - 2-bit card table (UNEXECUTED=0, EXECUTED=1, HOT=2, COMPILED=3)
 * - 1-bit dirty bitmap + bounded aging sweep (EXECUTED -> UNEXECUTED ONLY;
 *   never drops HOT or COMPILED per {GOTCHA-JITR-09})
 * - Oldest execute-only invariant ({JIT_OldestExecuteOnly}, {GOTCHA-JITR-02})
 * - Inbound chain reverse index for local unlink on eviction ({GOTCHA-JITR-03})
 * - LIFO reverse compile queue ({JIT_ReverseCompilationOrder})
 */
export const CARD_UNEXECUTED = 0;
export const CARD_EXECUTED = 1;
export const CARD_HOT = 2;
export const CARD_COMPILED = 3;
export type CardState = 0 | 1 | 2 | 3;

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
  readonly entries: CachedTraceEntry[];
}

export interface CacheStats {
  rotations: number;
  evictions: number;
  unlinkedChains: number;
  agingDecays: number;
  rejectedOldestChains: number;
}

export class ThreeBankCodeCache {
  private readonly banks: [CacheBank, CacheBank, CacheBank];
  private readonly entriesBySlot = new Map<number, CachedTraceEntry>();
  private readonly entryByPc = new Map<number, CachedTraceEntry>();
  private readonly inboundByTargetSlot = new Map<number, Set<number>>();
  private readonly compileQueue: number[] = []; // LIFO
  private readonly cards: Uint8Array;
  private readonly dirtyBitmap: BitSet;
  private agingCursor = 0;
  private nextSlotId = 1;
  readonly stats: CacheStats = {
    rotations: 0,
    evictions: 0,
    unlinkedChains: 0,
    agingDecays: 0,
    rejectedOldestChains: 0,
  };

  constructor(bankCapacityBytes: number, codeByteLength: number) {
    this.banks = [
      { role: "active", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
      { role: "warm", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
      { role: "oldest", usedBytes: 0, capacityBytes: bankCapacityBytes, entries: [] },
    ];
    const cardCount = Math.max(1, Math.ceil(Math.max(1, codeByteLength) / (1 << JIT_CARD_SHIFT)));
    this.cards = new Uint8Array(cardCount);
    this.dirtyBitmap = new BitSet(cardCount);
  }

  private bankWithRole(role: BankRole): CacheBank {
    const found = this.banks.find((b) => b.role === role);
    if (!found) throw new Error(`Missing bank with role ${role}`);
    return found;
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

  enqueueHot(pc: number): boolean {
    const card = pc >>> JIT_CARD_SHIFT;
    if (card >= this.cards.length) return false;
    const state = this.cards[card]!;
    if (state === CARD_COMPILED || state === CARD_HOT) {
      return false; // {GOTCHA-JITR-01}: suppress duplicate compile
    }
    this.cards[card] = CARD_HOT;
    this.compileQueue.push(pc); // LIFO: successor blocks queued later compile first
    return true;
  }

  popCompileRequest(): number | undefined {
    return this.compileQueue.pop();
  }

  getEntryByPc(pc: number): CachedTraceEntry | undefined {
    return this.entryByPc.get(pc);
  }

  getEntryBySlot(slotId: number): CachedTraceEntry | undefined {
    return this.entriesBySlot.get(slotId);
  }

  insert(headPc: number, successorPc: number | null, codeBytes: number): CachedTraceEntry {
    const active = this.bankWithRole("active");
    if (active.usedBytes + codeBytes > active.capacityBytes && active.entries.length > 0) {
      this.rotateAndEvictOldest();
    }
    const targetBank = this.bankWithRole("active");
    const bankIndex = this.banks.indexOf(targetBank);
    const slotId = this.nextSlotId;
    this.nextSlotId += 1;
    const entry: CachedTraceEntry = {
      slotId,
      headPc,
      successorPc,
      bankIndex,
      codeBytes,
      chainTargetSlot: null,
    };
    targetBank.entries.push(entry);
    targetBank.usedBytes += codeBytes;
    this.entriesBySlot.set(slotId, entry);
    this.entryByPc.set(headPc, entry);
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
    const src = this.entriesBySlot.get(srcSlot);
    const dst = this.entriesBySlot.get(targetSlot);
    if (!src || !dst) return false;
    if (this.banks[dst.bankIndex]?.role === "oldest") {
      this.stats.rejectedOldestChains += 1;
      return false;
    }
    src.chainTargetSlot = targetSlot;
    let inbound = this.inboundByTargetSlot.get(targetSlot);
    if (!inbound) {
      inbound = new Set<number>();
      this.inboundByTargetSlot.set(targetSlot, inbound);
    }
    inbound.add(srcSlot);
    return true;
  }

  /**
   * Rotate Active -> Warm -> Oldest -> Active, unlinking inbound links to old Oldest
   * before clearing it, and run one bounded aging sweep step.
   */
  rotateAndEvictOldest(): void {
    const oldest = this.bankWithRole("oldest");
    for (const victim of oldest.entries) {
      const inbound = this.inboundByTargetSlot.get(victim.slotId);
      if (inbound) {
        for (const srcSlot of inbound) {
          const src = this.entriesBySlot.get(srcSlot);
          if (src && src.chainTargetSlot === victim.slotId) {
            src.chainTargetSlot = null;
            this.stats.unlinkedChains += 1;
          }
        }
        this.inboundByTargetSlot.delete(victim.slotId);
      }
      this.entriesBySlot.delete(victim.slotId);
      this.entryByPc.delete(victim.headPc);
      const card = victim.headPc >>> JIT_CARD_SHIFT;
      if (card < this.cards.length && this.cards[card] === CARD_COMPILED) {
        this.cards[card] = CARD_UNEXECUTED;
      }
      this.stats.evictions += 1;
    }
    oldest.entries.length = 0;
    oldest.usedBytes = 0;

    // Shift roles: old Oldest -> Active, old Active -> Warm, old Warm -> Oldest
    for (const bank of this.banks) {
      if (bank.role === "active") bank.role = "warm";
      else if (bank.role === "warm") bank.role = "oldest";
      else bank.role = "active";
    }
    this.stats.rotations += 1;
    this.agingSweepStep();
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
    for (const entry of this.entriesBySlot.values()) {
      if (entry.chainTargetSlot !== null && !this.entriesBySlot.has(entry.chainTargetSlot)) {
        return true;
      }
    }
    return false;
  }
}
