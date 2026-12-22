import assert from "node:assert/strict";

/**
 * Bounded bump allocator enforcing fixed arena capacity (zero hidden heap growth).
 */
export class BumpArena {
  readonly capacity: number;
  readonly bytes: Uint8Array;
  private cursor = 0;

  constructor(capacityBytes: number) {
    assert.ok(Number.isInteger(capacityBytes) && capacityBytes >= 0, "Invalid arena capacity");
    this.capacity = capacityBytes;
    this.bytes = new Uint8Array(capacityBytes);
  }

  get used(): number {
    return this.cursor;
  }

  get remaining(): number {
    return this.capacity - this.cursor;
  }

  alloc(sizeBytes: number, align = 1): number | null {
    assert.ok(Number.isInteger(sizeBytes) && sizeBytes >= 0, "Invalid alloc size");
    assert.ok(Number.isInteger(align) && align >= 1 && (align & (align - 1)) === 0, "Invalid align");
    const aligned = (this.cursor + (align - 1)) & ~(align - 1);
    if (aligned + sizeBytes > this.capacity) {
      return null;
    }
    this.cursor = aligned + sizeBytes;
    return aligned;
  }

  reset(): void {
    this.cursor = 0;
  }
}

/**
 * Fixed-capacity FIFO ring buffer.
 */
export class RingBuffer<T> {
  readonly capacity: number;
  private readonly items: (T | undefined)[];
  private head = 0;
  private tail = 0;
  private count = 0;

  constructor(capacity: number) {
    assert.ok(Number.isInteger(capacity) && capacity > 0, "RingBuffer capacity must be > 0");
    this.capacity = capacity;
    this.items = new Array<T | undefined>(capacity);
  }

  get length(): number {
    return this.count;
  }

  get isEmpty(): boolean {
    return this.count === 0;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  push(item: T): boolean {
    if (this.count >= this.capacity) {
      return false;
    }
    this.items[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    return true;
  }

  pop(): T | undefined {
    if (this.count === 0) {
      return undefined;
    }
    const item = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }
}

/**
 * Compact bitset for block tracking masks (e.g., trackable / visited bits).
 */
export class BitSet {
  readonly size: number;
  private readonly words: Uint32Array;

  constructor(size: number) {
    assert.ok(Number.isInteger(size) && size >= 0, "BitSet size must be >= 0");
    this.size = size;
    this.words = new Uint32Array(Math.ceil(size / 32));
  }

  get(index: number): boolean {
    assert.ok(index >= 0 && index < this.size, `BitSet index out of range: ${index}`);
    const word = this.words[index >>> 5] ?? 0;
    return ((word >>> (index & 31)) & 1) === 1;
  }

  set(index: number, value = true): void {
    assert.ok(index >= 0 && index < this.size, `BitSet index out of range: ${index}`);
    const wordIdx = index >>> 5;
    const mask = 1 << (index & 31);
    const current = this.words[wordIdx] ?? 0;
    this.words[wordIdx] = value ? (current | mask) >>> 0 : (current & ~mask) >>> 0;
  }

  clear(): void {
    this.words.fill(0);
  }
}
