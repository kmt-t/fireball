import assert from "node:assert/strict";

function bitmapWords(capacity: number): number {
  assert.ok(Number.isInteger(capacity) && capacity >= 1 && capacity <= 0xffff, "Invalid ID capacity");
  return Math.ceil(capacity / 32);
}

/** One namespace per bitmap. ID i occupies bit i - 1. The owner decides
 * when all outstanding uses have ended and the bit may be cleared. */
export class IdBitmap {
  static bytes(capacity: number): number {
    return bitmapWords(capacity) * Uint32Array.BYTES_PER_ELEMENT;
  }

  readonly #used: Uint32Array;
  readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.#used = new Uint32Array(bitmapWords(capacity));
    // Permanently occupy padding. JS shifts by 32 would instead shift by zero.
    const tail = capacity & 31;
    if (tail) this.#used[this.#used.length - 1] = -1 << tail;
  }

  /** A valid, occupied ID is a normal conflict for explicit placement. */
  reserve(id: number): boolean {
    const index = this.#index(id);
    const word = index >>> 5;
    const bit = 1 << (index & 31);
    const used = this.#used[word]!;
    if (used & bit) return false;
    this.#used[word] = used | bit;
    return true;
  }

  acquire(cursor = 0): number | null {
    assert.ok(Number.isInteger(cursor) && cursor >= 0 && cursor < this.capacity, "Invalid ID cursor");
    // Scan from the zero-based cursor, then the skipped prefix of the first
    // word. Cache that prefix so each word is read at most once.
    const first = cursor >>> 5;
    const free = ~this.#used[first]!;
    const suffix = -1 << (cursor & 31);
    if (free & suffix) return this.#take(first, free, free & suffix);
    let word = first;
    for (let i = 1; i < this.#used.length; i++) {
      if (++word === this.#used.length) word = 0;
      const available = ~this.#used[word]!;
      if (available) return this.#take(word, available);
    }
    return free ? this.#take(first, free) : null;
  }

  #take(word: number, free: number, candidates = free): number {
    const bit = candidates & -candidates;
    const index = word * 32 + 31 - Math.clz32(bit);
    this.#used[word] = ~free | bit;
    return index + 1;
  }

  #index(id: number): number {
    assert.ok(Number.isInteger(id) && id > 0 && id <= this.capacity, "Invalid ID");
    return id - 1;
  }

  release(id: number): void {
    const index = this.#index(id);
    const word = index >>> 5;
    const bit = 1 << (index & 31);
    const used = this.#used[word]!;
    assert.ok(used & bit, "ID already free");
    this.#used[word] = used & ~bit;
  }
}
