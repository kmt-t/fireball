import assert from "node:assert/strict";

/**
 * Fireball static container vocabulary aligned with docs/components/tier1_core/system_containers.md
 * and docs/components/tier1_core/concepts/flat_view_concept.py:
 * - BumpArena with transactional save() / restore() rollback ({LoaderRollbackOnFailure})
 * - RingBuffer fixed-capacity FIFO
 * - BitView (Bits in {1, 2, 4}, {PackedBitView}, non-byte-aligned slice {FlatViewNarrowing}, no search)
 * - BitSet (1-bit convenience wrapper over BitView)
 * - ReadOnlyFlatSetView / MutableFlatSetStorage (monotonic narrow/slice, O(log N) binary search, no value span {FlatSetViewIndependent})
 * - ReadOnlyFlatMapView / MutableFlatMapStorage (monotonic narrow/slice, O(log N) binary search, {FixedCapacityStorage})
 * - ReadOnlyRadixBinaryTreeView (O(1) radix table + O(log n) bounded binary search, findInterval)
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

  save(): number {
    return this.cursor;
  }

  restore(watermark: number): void {
    assert.ok(Number.isInteger(watermark) && watermark >= 0 && watermark <= this.cursor, "Invalid watermark");
    this.cursor = watermark;
  }

  alloc(sizeBytes: number, align = 1): number | null {
    assert.ok(Number.isInteger(sizeBytes) && sizeBytes >= 0, "Invalid alloc size");
    assert.ok(Number.isInteger(align) && align >= 1 && (align & (align - 1)) === 0, "Invalid align");
    const aligned = Math.ceil(this.cursor / align) * align;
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

  /** Consumer-side stable removal over a snapshot. Never move the producer's
   * tail or publish free slots until all survivors have reached their final slots. */
  consumeWhere(start: number, consume: (item: T) => boolean): number {
    const end = this.count;
    assert.ok(start >= 0 && start <= end);
    const slot = (offset: number) => (this.head + offset) % this.capacity;
    let kept = start;
    for (let read = start; read < end; read++) {
      const item = this.items[slot(read)]!;
      if (!consume(item)) this.items[slot(kept++)] = item;
    }
    const removed = end - kept;
    if (removed > 0) {
      for (let i = kept - 1; i >= 0; i--) this.items[slot(i + removed)] = this.items[slot(i)];
      for (let i = 0; i < removed; i++) this.pop();
    }
    return kept;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }
}

export type PackedBits = 1 | 2 | 4;

/**
 * Non-owning dense packed bit table (Bits strictly in {1, 2, 4}, {PackedBitView}).
 * Index-addressed only — intentionally exposes no find/contains search methods.
 */
export class BitView {
  readonly storage: Uint8Array;
  readonly bits: PackedBits;
  readonly origin: number;
  readonly count: number;
  private readonly mask: number;

  constructor(storage: Uint8Array, bits: number, origin = 0, count = 0) {
    assert.ok(bits === 1 || bits === 2 || bits === 4, "Bits must be 1, 2, or 4");
    assert.ok(Number.isSafeInteger(origin) && origin >= 0 && origin % bits === 0, "Invalid BitView origin");
    assert.ok(Number.isSafeInteger(count) && count >= 0, "Invalid BitView count");
    assert.ok(origin + count * bits <= storage.byteLength * 8, "BitView exceeds storage");
    this.storage = storage;
    this.bits = bits;
    this.origin = origin;
    this.count = count;
    this.mask = (1 << bits) - 1;
  }

  size(): number {
    return this.count;
  }

  at(index: number): number {
    assert.ok(Number.isInteger(index) && index >= 0 && index < this.count, `BitView index out of range: ${index}`);
    const bit = this.origin + index * this.bits;
    return ((this.storage[Math.floor(bit / 8)] ?? 0) >>> (bit & 7)) & this.mask;
  }

  put(index: number, value: number): void {
    assert.ok(Number.isInteger(index) && index >= 0 && index < this.count, `BitView index out of range: ${index}`);
    assert.ok(Number.isInteger(value) && value >= 0 && value <= this.mask, `BitView value ${value} out of ${this.bits}-bit range`);
    const bit = this.origin + index * this.bits;
    const byteIdx = Math.floor(bit / 8);
    const shift = bit & 7;
    const cleared = (this.storage[byteIdx] ?? 0) & ~(this.mask << shift) & 0xff;
    this.storage[byteIdx] = cleared | (value << shift);
  }

  slice(first: number, last: number): BitView {
    assert.ok(Number.isInteger(first) && Number.isInteger(last), "Invalid BitView slice");
    assert.ok(first >= 0 && first <= last && last <= this.count, "a view may only ever shrink");
    return new BitView(this.storage, this.bits, this.origin + first * this.bits, last - first);
  }
}

export class BitSet {
  readonly size: number;
  private readonly view: BitView;

  constructor(size: number) {
    assert.ok(Number.isInteger(size) && size >= 0, "BitSet size must be >= 0");
    this.size = size;
    this.view = new BitView(new Uint8Array(Math.ceil(size / 8)), 1, 0, size);
  }

  get(index: number): boolean {
    return this.view.at(index) === 1;
  }

  set(index: number, value = true): void {
    this.view.put(index, value ? 1 : 0);
  }

  clear(): void {
    this.view.storage.fill(0);
  }
}

/**
 * FNV-1a 32-bit hash over UTF-8 bytes ({GOTCHA-LOAD-01}, loader_concept.py).
 */
const UTF8_ENCODER = new TextEncoder();

export function fnv1a32Bytes(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function fnv1a32(text: string): number {
  return fnv1a32Bytes(UTF8_ENCODER.encode(text));
}

export function lowerBoundU32(keys: Uint32Array, lo: number, hi: number, key: number): number {
  const target = key >>> 0;
  let l = lo;
  let r = hi;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if ((keys[mid] ?? 0) < target) l = mid + 1;
    else r = mid;
  }
  return l;
}

export function upperBoundU32(keys: Uint32Array, lo: number, hi: number, key: number): number {
  const target = key >>> 0;
  let l = lo;
  let r = hi;
  while (l < r) {
    const mid = (l + r) >>> 1;
    if ((keys[mid] ?? 0) <= target) l = mid + 1;
    else r = mid;
  }
  return l;
}

/**
 * Non-owning read-only view over sorted u32 keys (no value span, {FlatSetViewIndependent}).
 * Enforces monotonic shrink on slice() / narrow() ({FlatViewNarrowing}).
 */
export class ReadOnlyFlatSetView {
  private readonly keys: Uint32Array;
  private readonly first: number;
  private readonly last: number;

  constructor(keys: Uint32Array, first = 0, last = keys.length) {
    assert.ok(0 <= first && first <= last && last <= keys.length, "Invalid FlatSetView bounds");
    this.keys = keys;
    this.first = first;
    this.last = last;
  }

  get size(): number {
    return this.last - this.first;
  }

  get empty(): boolean {
    return this.last === this.first;
  }

  slice(first: number, last: number): ReadOnlyFlatSetView {
    assert.ok(this.first <= first && first <= last && last <= this.last, "a view may only ever shrink");
    return new ReadOnlyFlatSetView(this.keys, first, last);
  }

  narrow(lo: number, hi: number): ReadOnlyFlatSetView {
    const loIdx = lowerBoundU32(this.keys, this.first, this.last, lo);
    const hiIdx = upperBoundU32(this.keys, this.first, this.last, hi);
    return new ReadOnlyFlatSetView(this.keys, loIdx, Math.max(loIdx, hiIdx));
  }

  contains(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, this.first, this.last, u);
    return idx < this.last && this.keys[idx] === u;
  }
}

export class MutableFlatSetStorage {
  readonly capacity: number;
  private readonly keys: Uint32Array;
  private count = 0;

  constructor(capacity: number) {
    assert.ok(Number.isInteger(capacity) && capacity >= 0, "Invalid FlatSet capacity");
    this.capacity = capacity;
    this.keys = new Uint32Array(capacity);
  }

  get size(): number {
    return this.count;
  }

  view(): ReadOnlyFlatSetView {
    return new ReadOnlyFlatSetView(this.keys, 0, this.count);
  }

  contains(key: number): boolean {
    return this.view().contains(key);
  }

  insert(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.count, u);
    if (idx < this.count && this.keys[idx] === u) return true;
    if (this.count >= this.capacity) return false;
    this.keys.copyWithin(idx + 1, idx, this.count);
    this.keys[idx] = u;
    this.count += 1;
    return true;
  }

  remove(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.count, u);
    if (idx >= this.count || this.keys[idx] !== u) return false;
    this.keys.copyWithin(idx, idx + 1, this.count);
    this.count -= 1;
    this.keys[this.count] = 0;
    return true;
  }

  clear(): void {
    this.keys.fill(0);
    this.count = 0;
  }
}

/**
 * Non-owning read-only view over sorted u32 -> V storage (system_containers.md).
 * Enforces monotonic shrink on slice() / narrow() ({FlatViewNarrowing}).
 */
export class ReadOnlyFlatMapView<V> {
  private readonly keys: Uint32Array;
  private readonly values: readonly (V | undefined)[];
  private readonly first: number;
  private readonly last: number;

  constructor(keys: Uint32Array, values: readonly (V | undefined)[], first = 0, last = keys.length) {
    assert.ok(0 <= first && first <= last && last <= keys.length, "Invalid FlatMapView bounds");
    this.keys = keys;
    this.values = values;
    this.first = first;
    this.last = last;
  }

  get size(): number {
    return this.last - this.first;
  }

  get empty(): boolean {
    return this.last === this.first;
  }

  slice(first: number, last: number): ReadOnlyFlatMapView<V> {
    assert.ok(this.first <= first && first <= last && last <= this.last, "a view may only ever shrink");
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, first, last);
  }

  narrow(lo: number, hi: number): ReadOnlyFlatMapView<V> {
    const loIdx = lowerBoundU32(this.keys, this.first, this.last, lo);
    const hiIdx = upperBoundU32(this.keys, this.first, this.last, hi);
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, loIdx, Math.max(loIdx, hiIdx));
  }

  find(key: number): V | undefined {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, this.first, this.last, u);
    return idx < this.last && this.keys[idx] === u ? this.values[idx] : undefined;
  }
}

export class MutableFlatMapStorage<V> {
  readonly capacity: number;
  private readonly keys: Uint32Array;
  private readonly values: (V | undefined)[];
  private count = 0;

  constructor(capacity: number) {
    assert.ok(Number.isInteger(capacity) && capacity >= 0, "Invalid FlatMap capacity");
    this.capacity = capacity;
    this.keys = new Uint32Array(capacity);
    this.values = new Array<V | undefined>(capacity).fill(undefined);
  }

  get size(): number {
    return this.count;
  }

  at(index: number): { readonly key: number; readonly value: V } {
    assert.ok(Number.isInteger(index) && index >= 0 && index < this.count, "FlatMap index out of bounds");
    return { key: this.keys[index]!, value: this.values[index]! };
  }

  view(): ReadOnlyFlatMapView<V> {
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, 0, this.count);
  }

  find(key: number): V | undefined {
    return this.view().find(key);
  }

  insert(key: number, value: V): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.count, u);
    if (idx < this.count && this.keys[idx] === u) {
      this.values[idx] = value;
      return true;
    }
    if (this.count >= this.capacity) return false;
    this.keys.copyWithin(idx + 1, idx, this.count);
    for (let i = this.count; i > idx; i -= 1) {
      this.values[i] = this.values[i - 1];
    }
    this.keys[idx] = u;
    this.values[idx] = value;
    this.count += 1;
    return true;
  }

  remove(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.count, u);
    if (idx >= this.count || this.keys[idx] !== u) return false;
    this.keys.copyWithin(idx, idx + 1, this.count);
    for (let i = idx; i < this.count - 1; i += 1) {
      this.values[i] = this.values[i + 1];
    }
    this.count -= 1;
    this.keys[this.count] = 0;
    this.values[this.count] = undefined;
    return true;
  }

  clear(): void {
    this.keys.fill(0);
    this.values.fill(undefined);
    this.count = 0;
  }
}

/**
 * fireball::radix_binary_tree_view<u32, V, RadixShift> (system_containers.md, loader_concept.py):
 * O(1) scalar radixTable prefix bounds [table[p], table[p+1]) + O(log n) bounded binary search.
 */
export class ReadOnlyRadixBinaryTreeView<V> {
  private readonly keys: Uint32Array;
  private readonly values: readonly V[];
  private readonly mapView: ReadOnlyFlatMapView<V>;
  readonly radixTable: Uint32Array;
  readonly radixShift: number;

  constructor(entries: readonly { readonly key: number; readonly value: V }[], radixShift: number) {
    assert.ok(Number.isInteger(radixShift) && radixShift >= 0 && radixShift <= 31, "Invalid radixShift");
    this.radixShift = radixShift;
    const sorted = [...entries].sort((a, b) => (a.key >>> 0) - (b.key >>> 0));
    this.keys = new Uint32Array(sorted.length);
    this.values = sorted.map((e, i) => {
      this.keys[i] = e.key >>> 0;
      return e.value;
    });
    this.mapView = new ReadOnlyFlatMapView<V>(this.keys, this.values, 0, this.keys.length);
    if (this.keys.length === 0) {
      this.radixTable = new Uint32Array([0]);
      return;
    }
    const maxPrefix = this.keys[this.keys.length - 1]! >>> radixShift;
    this.radixTable = new Uint32Array(maxPrefix + 2);
    let curPrefix = 0;
    for (let i = 0; i < this.keys.length; i += 1) {
      const prefix = this.keys[i]! >>> radixShift;
      while (curPrefix < prefix) {
        curPrefix += 1;
        this.radixTable[curPrefix] = i;
      }
    }
    while (curPrefix <= maxPrefix) {
      curPrefix += 1;
      this.radixTable[curPrefix] = this.keys.length;
    }
  }

  get size(): number {
    return this.keys.length;
  }

  find(key: number): V | undefined {
    const prefix = (key >>> 0) >>> this.radixShift;
    if (prefix + 1 >= this.radixTable.length) return undefined;
    const first = this.radixTable[prefix]!;
    const last = this.radixTable[prefix + 1]!;
    if (first >= last) return undefined;
    return this.mapView.slice(first, last).find(key);
  }

  findMatching(key: number, predicate: (value: V) => boolean): V | undefined {
    const u = key >>> 0;
    const prefix = u >>> this.radixShift;
    if (prefix + 1 >= this.radixTable.length) return undefined;
    const first = this.radixTable[prefix]!;
    const last = this.radixTable[prefix + 1]!;
    if (first >= last) return undefined;
    let idx = lowerBoundU32(this.keys, first, last, u);
    while (idx < last && this.keys[idx] === u) {
      const v = this.values[idx]!;
      if (predicate(v)) return v;
      idx += 1;
    }
    return undefined;
  }

  /**
   * Interval lookup for half-open [start, end) entities indexed by start offset (loader_concept.py).
   */
  findInterval(offset: number, getStart: (v: V) => number, getEnd: (v: V) => number): V | undefined {
    if (this.keys.length === 0) return undefined;
    const u = offset >>> 0;
    const idx = upperBoundU32(this.keys, 0, this.keys.length, u) - 1;
    if (idx < 0 || idx >= this.values.length) return undefined;
    const entity = this.values[idx]!;
    return getStart(entity) <= u && u < getEnd(entity) ? entity : undefined;
  }
}

/**
 * B-45: Immutable backing storage for ReadOnlyFlatSetView (`system_containers.md`).
 */
export class ReadOnlyFlatSetStorage {
  readonly keys: Uint32Array;
  readonly view: ReadOnlyFlatSetView;

  constructor(keys: readonly number[]) {
    this.keys = Uint32Array.from([...keys].map((k) => k >>> 0).sort((a, b) => a - b));
    this.view = new ReadOnlyFlatSetView(this.keys, 0, this.keys.length);
  }

  get size(): number { return this.keys.length; }
  contains(key: number): boolean { return this.view.contains(key); }
  asView(): ReadOnlyFlatSetView { return this.view; }
}

/**
 * B-46: Immutable backing storage for ReadOnlyFlatMapView (`system_containers.md`).
 */
export class ReadOnlyFlatMapStorage<V> {
  readonly keys: Uint32Array;
  readonly values: readonly V[];
  readonly view: ReadOnlyFlatMapView<V>;

  constructor(entries: readonly { readonly key: number; readonly value: V }[]) {
    const sorted = [...entries].sort((a, b) => (a.key >>> 0) - (b.key >>> 0));
    this.keys = Uint32Array.from(sorted, (e) => e.key >>> 0);
    this.values = sorted.map((e) => e.value);
    this.view = new ReadOnlyFlatMapView<V>(this.keys, this.values, 0, this.keys.length);
  }

  get size(): number { return this.keys.length; }
  find(key: number): V | undefined { return this.view.find(key); }
  asView(): ReadOnlyFlatMapView<V> { return this.view; }
}

/**
 * B-47: Immutable backing storage for ReadOnlyRadixBinaryTreeView (`system_containers.md`).
 */
export class ReadOnlyRadixBinaryTreeStorage<V> {
  readonly tree: ReadOnlyRadixBinaryTreeView<V>;

  constructor(entries: readonly { readonly key: number; readonly value: V }[], radixShift: number) {
    this.tree = new ReadOnlyRadixBinaryTreeView<V>(entries, radixShift);
  }

  get size(): number { return this.tree.size; }
  find(key: number): V | undefined { return this.tree.find(key); }
  asView(): ReadOnlyRadixBinaryTreeView<V> { return this.tree; }
}

/**
 * B-48: Fixed-capacity mutable RadixBinaryTree storage (`system_containers.md`).
 */
export class MutableRadixBinaryTreeStorage<V> {
  readonly capacity: number;
  readonly radixShift: number;
  private readonly entries: MutableFlatMapStorage<V>;
  private cached: ReadOnlyRadixBinaryTreeView<V> | null = null;

  constructor(capacity: number, radixShift: number) {
    assert.ok(Number.isInteger(capacity) && capacity >= 0, "Invalid capacity");
    assert.ok(Number.isInteger(radixShift) && radixShift >= 0 && radixShift <= 31, "Invalid radixShift");
    this.capacity = capacity;
    this.radixShift = radixShift;
    this.entries = new MutableFlatMapStorage<V>(capacity);
  }

  get size(): number { return this.entries.size; }

  insert(key: number, value: V): boolean {
    const ok = this.entries.insert(key, value);
    if (ok) this.cached = null;
    return ok;
  }

  remove(key: number): boolean {
    const ok = this.entries.remove(key);
    if (ok) this.cached = null;
    return ok;
  }

  private rebuild(): ReadOnlyRadixBinaryTreeView<V> {
    if (!this.cached) {
      const list: { key: number; value: V }[] = [];
      for (let i = 0; i < this.entries.size; i += 1) {
        const pair = this.entries.at(i);
        list.push({ key: pair.key, value: pair.value });
      }
      this.cached = new ReadOnlyRadixBinaryTreeView<V>(list, this.radixShift);
    }
    return this.cached;
  }

  find(key: number): V | undefined { return this.rebuild().find(key); }
  clear(): void { this.entries.clear(); this.cached = null; }
}

/**
 * B-49: Immutable packed bit storage (`Bits` in {1, 2, 4}, `system_containers.md`).
 */
export class ReadOnlyBitStorage {
  readonly view: BitView;

  constructor(bytes: Uint8Array, bits: PackedBits, count?: number) {
    this.view = new BitView(bytes.slice(), bits, 0, count);
  }

  get size(): number { return this.view.size(); }
  at(index: number): number { return this.view.at(index); }
  asView(): BitView { return this.view; }
}

/**
 * B-50: Fixed-capacity contiguous vector with zero dynamic growth (`system_containers.md`).
 */
export class StaticVector<T> {
  readonly capacity: number;
  private readonly items: (T | undefined)[];
  private count = 0;

  constructor(capacity: number) {
    assert.ok(Number.isInteger(capacity) && capacity >= 0, "Invalid StaticVector capacity");
    this.capacity = capacity;
    this.items = new Array<T | undefined>(capacity);
  }

  get length(): number { return this.count; }
  get isFull(): boolean { return this.count >= this.capacity; }

  push(item: T): boolean {
    if (this.count >= this.capacity) return false;
    this.items[this.count++] = item;
    return true;
  }

  pop(): T | undefined {
    if (this.count === 0) return undefined;
    const val = this.items[--this.count];
    this.items[this.count] = undefined;
    return val;
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    return this.items[index];
  }

  clear(): void {
    this.items.fill(undefined);
    this.count = 0;
  }
}
