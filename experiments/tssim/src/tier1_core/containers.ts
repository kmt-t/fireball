import assert from "node:assert/strict";

/**
 * Fireball static container vocabulary aligned with docs/components/tier1_core/system_containers.md:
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
 * FNV-1a 32-bit hash over UTF-8 bytes ({GOTCHA-LOAD-01}, runtime_loader.md).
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
    const mid = l + Math.floor((r - l) / 2);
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
    const mid = l + Math.floor((r - l) / 2);
    if ((keys[mid] ?? 0) <= target) l = mid + 1;
    else r = mid;
  }
  return l;
}

interface FlatShape {
  readonly size: number;
  readonly revision: number;
}

/** Whole borrows follow the live prefix. Subranges capture the structural revision. */
abstract class FlatWindow {
  protected readonly keys: Uint32Array;
  protected readonly first: number;
  protected readonly owner?: FlatShape;
  private readonly end?: number;
  private readonly revision?: number;

  constructor(keys: Uint32Array, first = 0, end: number | FlatShape = keys.length, owner?: FlatShape) {
    this.keys = keys;
    this.first = first;
    this.owner = typeof end === "number" ? owner : end;
    if (typeof end === "number") {
      this.end = end;
      this.revision = owner?.revision;
    }
    const last = this.last;
    assert.ok(Number.isInteger(first) && Number.isInteger(last) &&
      0 <= first && first <= last && last <= keys.length, "Invalid flat view bounds");
  }

  protected get last(): number {
    if (this.end === undefined) return this.owner!.size;
    if (this.owner) assert.equal(this.revision, this.owner.revision, "Stale flat subview");
    return this.end;
  }

  get size(): number { return this.last - this.first; }
  get empty(): boolean { return this.last === this.first; }
}

abstract class MutableKeys implements FlatShape {
  readonly capacity: number;
  protected readonly keys: Uint32Array;
  private count = 0;
  private version = 0;

  constructor(capacity: number) {
    assert.ok(Number.isInteger(capacity) && capacity >= 0 && capacity <= 0xffffffff, "Invalid flat capacity");
    this.capacity = capacity;
    this.keys = new Uint32Array(capacity);
  }

  get size(): number { return this.count; }
  get revision(): number { return this.version; }

  protected changeSize(count: number): void {
    this.count = count;
    this.version++;
    assert.ok(Number.isSafeInteger(this.version), "Flat storage revision exhausted");
  }
}

/** {FlatSetViewIndependent}: membership needs no value array. */
export class ReadOnlyFlatSetView extends FlatWindow {
  slice(first: number, last: number): ReadOnlyFlatSetView {
    assert.ok(this.first <= first && first <= last && last <= this.last, "a view may only ever shrink");
    return new ReadOnlyFlatSetView(this.keys, first, last, this.owner);
  }

  narrow(lo: number, hi: number): ReadOnlyFlatSetView {
    assert.ok((lo >>> 0) <= (hi >>> 0), "Reversed key interval");
    const last = this.last;
    const loIdx = lowerBoundU32(this.keys, this.first, last, lo);
    const hiIdx = upperBoundU32(this.keys, loIdx, last, hi);
    return new ReadOnlyFlatSetView(this.keys, loIdx, hiIdx, this.owner);
  }

  contains(key: number): boolean {
    const u = key >>> 0;
    const last = this.last;
    const idx = lowerBoundU32(this.keys, this.first, last, u);
    return idx < last && this.keys[idx] === u;
  }
}

export class MutableFlatSetStorage extends MutableKeys {
  view(): ReadOnlyFlatSetView {
    return new ReadOnlyFlatSetView(this.keys, 0, this);
  }

  insert(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.size, u);
    if (idx < this.size && this.keys[idx] === u) return true;
    if (this.size >= this.capacity) return false;
    this.keys.copyWithin(idx + 1, idx, this.size);
    this.keys[idx] = u;
    this.changeSize(this.size + 1);
    return true;
  }

  remove(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.size, u);
    if (idx >= this.size || this.keys[idx] !== u) return false;
    this.keys.copyWithin(idx, idx + 1, this.size);
    this.changeSize(this.size - 1);
    this.keys[this.size] = 0;
    return true;
  }

  clear(): void {
    this.keys.fill(0);
    this.changeSize(0);
  }
}

/**
 * Non-owning read-only view over sorted u32 -> V storage (system_containers.md).
 * Enforces monotonic shrink on slice() / narrow() ({FlatViewNarrowing}).
 */
export class ReadOnlyFlatMapView<V> extends FlatWindow {
  private readonly values: readonly (V | undefined)[];

  constructor(keys: Uint32Array, values: readonly (V | undefined)[], first = 0,
              end: number | FlatShape = keys.length, owner?: FlatShape) {
    super(keys, first, end, owner);
    assert.ok(keys.length === values.length, "Mismatched flat map arrays");
    this.values = values;
  }

  slice(first: number, last: number): ReadOnlyFlatMapView<V> {
    assert.ok(this.first <= first && first <= last && last <= this.last, "a view may only ever shrink");
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, first, last, this.owner);
  }

  narrow(lo: number, hi: number): ReadOnlyFlatMapView<V> {
    assert.ok((lo >>> 0) <= (hi >>> 0), "Reversed key interval");
    const last = this.last;
    const loIdx = lowerBoundU32(this.keys, this.first, last, lo);
    const hiIdx = upperBoundU32(this.keys, loIdx, last, hi);
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, loIdx, hiIdx, this.owner);
  }

  find(key: number): V | undefined {
    const u = key >>> 0;
    const last = this.last;
    const idx = lowerBoundU32(this.keys, this.first, last, u);
    return idx < last && this.keys[idx] === u ? this.values[idx] : undefined;
  }
}

abstract class SortedMapBuffer<V> extends MutableKeys {
  protected readonly values: (V | undefined)[];

  constructor(capacity: number) {
    super(capacity);
    this.values = new Array<V | undefined>(capacity).fill(undefined);
  }

  insert(key: number, value: V): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.size, u);
    if (idx < this.size && this.keys[idx] === u) {
      this.values[idx] = value;
      return true;
    }
    if (this.size >= this.capacity) return false;
    this.keys.copyWithin(idx + 1, idx, this.size);
    this.values.copyWithin(idx + 1, idx, this.size);
    this.keys[idx] = u;
    this.values[idx] = value;
    this.changeSize(this.size + 1);
    return true;
  }

  remove(key: number): boolean {
    const u = key >>> 0;
    const idx = lowerBoundU32(this.keys, 0, this.size, u);
    if (idx >= this.size || this.keys[idx] !== u) return false;
    this.keys.copyWithin(idx, idx + 1, this.size);
    this.values.copyWithin(idx, idx + 1, this.size);
    this.changeSize(this.size - 1);
    this.keys[this.size] = 0;
    this.values[this.size] = undefined;
    return true;
  }

  clear(): void {
    this.keys.fill(0);
    this.values.fill(undefined);
    this.changeSize(0);
  }
}

export class MutableFlatMapStorage<V> extends SortedMapBuffer<V> {
  at(index: number): { readonly key: number; readonly value: V } {
    assert.ok(Number.isInteger(index) && index >= 0 && index < this.size, "FlatMap index out of bounds");
    return { key: this.keys[index]!, value: this.values[index]! };
  }

  view(): ReadOnlyFlatMapView<V> {
    return new ReadOnlyFlatMapView<V>(this.keys, this.values, 0, this);
  }
}

type KeyProjection = (key: number) => number;

function identity(key: number): number { return key; }

function checkShift(shift: number): void {
  assert.ok(Number.isInteger(shift) && shift >= 0 && shift <= 31, "Invalid radixShift");
}

/** Borrow sorted projected keys and the K + 1 half-open bucket boundaries. */
export class ReadOnlyRadixBinaryTreeView<V> {
  private readonly keys: Uint32Array;
  private readonly values: readonly (V | undefined)[];
  private readonly radixTable: Uint32Array;
  readonly radixShift: number;
  private readonly project: KeyProjection;

  constructor(keys: Uint32Array, values: readonly (V | undefined)[], table: Uint32Array,
              radixShift: number, project: KeyProjection = identity) {
    checkShift(radixShift);
    assert.ok(keys.length === values.length && table[0] === 0 && table[table.length - 1]! <= keys.length);
    this.keys = keys;
    this.values = values;
    this.radixTable = table;
    this.radixShift = radixShift;
    this.project = project;
  }

  get size(): number { return this.radixTable[this.radixTable.length - 1]!; }
  get empty(): boolean { return this.size === 0; }
  get tableLength(): number { return this.radixTable.length; }

  find(key: number): V | undefined {
    return this.lookup(key);
  }

  findMatching(key: number, predicate: (value: V) => boolean): V | undefined {
    return this.lookup(key, predicate);
  }

  private lookup(key: number, predicate?: (value: V) => boolean): V | undefined {
    const u = this.project(key >>> 0) >>> 0;
    const prefix = u >>> this.radixShift;
    if (prefix + 1 >= this.tableLength) return undefined;
    const first = this.radixTable[prefix]!;
    const last = this.radixTable[prefix + 1]!;
    let idx = lowerBoundU32(this.keys, first, last, u);
    while (idx < last && this.keys[idx] === u) {
      const value = this.values[idx]!;
      if (!predicate || predicate(value)) return value;
      idx++;
    }
    return undefined;
  }

  /** Test the last start <= offset. The predecessor can span empty buckets. */
  findInterval(offset: number, getStart: (v: V) => number, getEnd: (v: V) => number): V | undefined {
    assert.equal(this.project, identity, "Interval lookup requires start offsets in natural order");
    if (!Number.isInteger(offset) || offset < 0 || offset > 0xffff_ffff) return undefined;
    const prefix = offset >>> this.radixShift;
    // The terminal boundary equals size, including for an empty view.
    const first = this.radixTable[prefix] ?? this.size;
    const last = this.radixTable[prefix + 1] ?? this.size;
    const idx = upperBoundU32(this.keys, first, last, offset) - 1;
    if (idx < 0) return undefined;
    const entity = this.values[idx]!;
    return getStart(entity) <= offset && offset < getEnd(entity) ? entity : undefined;
  }
}

function assertUnique(keys: Uint32Array): void {
  for (let i = 1; i < keys.length; i++) assert.notEqual(keys[i - 1], keys[i], "Duplicate flat key");
}

export class ReadOnlyFlatSetStorage {
  private readonly keys: Uint32Array;

  constructor(keys: readonly number[]) {
    this.keys = Uint32Array.from(keys).sort();
    assertUnique(this.keys);
  }

  get size(): number { return this.keys.length; }
  asView(): ReadOnlyFlatSetView { return new ReadOnlyFlatSetView(this.keys); }
}

type Entry<V> = { readonly key: number; readonly value: V };

abstract class SortedEntries<V> {
  protected readonly keys: Uint32Array;
  protected readonly values: readonly V[];

  constructor(entries: readonly Entry<V>[], project: KeyProjection) {
    const sorted = project === identity ? [...entries] :
      entries.map(({ key, value }) => ({ key: project(key >>> 0) >>> 0, value }));
    sorted.sort((a, b) => (a.key >>> 0) - (b.key >>> 0));
    this.keys = Uint32Array.from(sorted, e => e.key);
    this.values = sorted.map(e => e.value);
  }

  get size(): number { return this.keys.length; }
}

export class ReadOnlyFlatMapStorage<V> extends SortedEntries<V> {
  constructor(entries: readonly Entry<V>[]) {
    super(entries, identity);
    assertUnique(this.keys);
  }

  asView(): ReadOnlyFlatMapView<V> { return new ReadOnlyFlatMapView(this.keys, this.values); }
}

/** Immutable indexes allow repeated hashes and derive the table extent once. */
export class ReadOnlyRadixBinaryTreeStorage<V> extends SortedEntries<V> {
  private readonly table: Uint32Array;
  private readonly radixShift: number;
  private readonly project: KeyProjection;

  constructor(entries: readonly Entry<V>[], radixShift: number, project: KeyProjection = identity) {
    checkShift(radixShift);
    super(entries, project);
    this.radixShift = radixShift;
    this.project = project;
    const buckets = this.size === 0 ? 0 : (this.keys[this.size - 1]! >>> radixShift) + 1;
    this.table = new Uint32Array(buckets + 1);
    let i = 0;
    for (let p = 0; p < buckets; p++) {
      while (i < this.size && (this.keys[i]! >>> radixShift) === p) i++;
      this.table[p + 1] = i;
    }
  }

  asView(): ReadOnlyRadixBinaryTreeView<V> {
    return new ReadOnlyRadixBinaryTreeView(this.keys, this.values, this.table, this.radixShift, this.project);
  }
}

/** Fixed backing. Each boundary counts keys whose projected prefix is smaller. */
export class MutableRadixBinaryTreeStorage<V> extends SortedMapBuffer<V> {
  readonly radixShift: number;
  private readonly table: Uint32Array;
  private readonly project: KeyProjection;

  constructor(capacity: number, radixShift: number, buckets: number, project: KeyProjection = identity) {
    checkShift(radixShift);
    assert.ok(Number.isInteger(buckets) && buckets >= 0 && buckets <= 2 ** (32 - radixShift),
      "Invalid radix bucket count");
    super(capacity);
    this.radixShift = radixShift;
    this.table = new Uint32Array(buckets + 1);
    this.project = project;
  }

  view(): ReadOnlyRadixBinaryTreeView<V> {
    return new ReadOnlyRadixBinaryTreeView(this.keys, this.values, this.table, this.radixShift, this.project);
  }

  private shiftAfter(prefix: number, delta: 1 | -1): void {
    for (let b = prefix + 1; b < this.table.length; b++) this.table[b] = this.table[b]! + delta;
  }

  override insert(key: number, value: V): boolean {
    const u = this.project(key >>> 0) >>> 0;
    const prefix = u >>> this.radixShift;
    if (prefix + 1 >= this.table.length) return false;
    const before = this.size;
    if (!super.insert(u, value)) return false;
    if (this.size !== before) this.shiftAfter(prefix, 1);
    return true;
  }

  override remove(key: number): boolean {
    const u = this.project(key >>> 0) >>> 0;
    if (!super.remove(u)) return false;
    this.shiftAfter(u >>> this.radixShift, -1);
    return true;
  }

  override clear(): void {
    super.clear();
    this.table.fill(0);
  }
}

/** Keep the packed representation and its write capability private, even on a slice. */
export class ReadOnlyBitView {
  readonly #fields: BitView;

  constructor(fields: BitView) { this.#fields = fields; }

  size(): number { return this.#fields.size(); }
  at(index: number): number { return this.#fields.at(index); }
  slice(first: number, last: number): ReadOnlyBitView {
    return new ReadOnlyBitView(this.#fields.slice(first, last));
  }
}

export class ReadOnlyBitStorage {
  readonly view: ReadOnlyBitView;

  constructor(bytes: Uint8Array, bits: PackedBits, count = bytes.length * 8 / bits) {
    this.view = new ReadOnlyBitView(new BitView(new Uint8Array(bytes), bits, 0, count));
  }

  get size(): number { return this.view.size(); }
  at(index: number): number { return this.view.at(index); }
  asView(): ReadOnlyBitView { return this.view; }
}

export class MutableBitStorage {
  readonly view: BitView;

  constructor(bits: PackedBits, count: number) {
    assert.ok(bits === 1 || bits === 2 || bits === 4);
    assert.ok(Number.isSafeInteger(count) && count >= 0);
    this.view = new BitView(new Uint8Array(Math.ceil(count * bits / 8)), bits, 0, count);
  }

  get size(): number { return this.view.size(); }
  put(index: number, value: number): void { this.view.put(index, value); }

  fill(value: number): void {
    const { bits, storage } = this.view;
    const mask = (1 << bits) - 1;
    assert.ok(Number.isInteger(value) && value >= 0 && value <= mask);
    storage.fill(value * (255 / mask));
    const used = (this.size * bits) % 8;
    if (used) storage[storage.length - 1] = storage[storage.length - 1]! & ((1 << used) - 1);
  }

  clear(): void { this.view.storage.fill(0); }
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
