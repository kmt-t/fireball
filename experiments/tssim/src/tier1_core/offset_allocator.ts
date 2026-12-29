/*
 * Adapted from gpucat's TypeScript port of https://github.com/sebbbi/OffsetAllocator
 * https://github.com/isaac-mason/gpucat/blob/eab6e2e7e41c74cc4c7c4834fd2f4cc024abe078/src/renderer/core/offset-allocator.ts
 * Fireball uses byte-sized node indices and separates lookup from reservation.
 *
 * The MIT License
 *
 * Copyright (c) 2023 Sebastian Aaltonen
 * Copyright © 2026 Isaac Mason
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import assert from "node:assert/strict";

const MANTISSA_BITS = 3;
const MANTISSA_VALUE = 1 << MANTISSA_BITS; // 8
const MANTISSA_MASK = MANTISSA_VALUE - 1; // 0x7

const NUM_TOP_BINS = 32;
const BINS_PER_LEAF = 8;
const TOP_BINS_INDEX_SHIFT = 3;
const LEAF_BINS_INDEX_MASK = 0x7;
const NUM_LEAF_BINS = NUM_TOP_BINS * BINS_PER_LEAF; // 256

const UNUSED = 0xff;
const NO_SPACE = -1;

// SmallFloat: piecewise-linear log approximation. Sizes < 8 are stored exactly
// (denorm), larger sizes use 3 mantissa bits relative to the highest set bit.
// Per-bin quantization step is <=1/8 of the bin midpoint (<=12.5% rounding overhead).

/** Rounds `size` up to the smallest bin guaranteed to fit it. Used at allocate. */
function uintToFloatRoundUp(size: number): number {
  if (size < MANTISSA_VALUE) {
    // Denorm: exact mapping 0..7 → bin 0..7.
    return size;
  }
  const leadingZeros = Math.clz32(size);
  const highestSetBit = 31 - leadingZeros;
  const mantissaStartBit = highestSetBit - MANTISSA_BITS;
  const exp = mantissaStartBit + 1;
  let mantissa = (size >>> mantissaStartBit) & MANTISSA_MASK;
  const lowBitsMask = (1 << mantissaStartBit) - 1;
  // Round up if any bits below the kept mantissa are set.
  if ((size & lowBitsMask) !== 0) mantissa++;
  // mantissa overflow (=8) naturally carries into exp via `+` rather than `|`.
  return (exp << MANTISSA_BITS) + mantissa;
}

/** Rounds `size` down to the largest bin that fits inside it. Used at free. */
function uintToFloatRoundDown(size: number): number {
  if (size < MANTISSA_VALUE) return size;
  const leadingZeros = Math.clz32(size);
  const highestSetBit = 31 - leadingZeros;
  const mantissaStartBit = highestSetBit - MANTISSA_BITS;
  const exp = mantissaStartBit + 1;
  const mantissa = (size >>> mantissaStartBit) & MANTISSA_MASK;
  return (exp << MANTISSA_BITS) | mantissa;
}

/** Lowest set bit at index >= startBitIndex; NO_SPACE if none. */
function findLowestSetBitAfter(bitMask: number, startBitIndex: number): number {
  if (startBitIndex >= 32) return NO_SPACE;
  const maskBeforeStartIndex = (1 << startBitIndex) - 1;
  const maskAfterStartIndex = ~maskBeforeStartIndex;
  const bitsAfter = bitMask & maskAfterStartIndex;
  if (bitsAfter === 0) return NO_SPACE;
  // tzcnt: lowest set bit of x is 31 - clz(x & -x).
  return 31 - Math.clz32(bitsAfter & -bitsAfter);
}

function nodeCount(blocks: number): number {
  // At most one hole between live blocks and one at either end.
  assert.ok(Number.isInteger(blocks) && blocks > 0 && 2 * blocks + 1 <= UNUSED);
  return 2 * blocks + 1;
}

/** Non-owning two-level segregated fit. The caller bounds the number of live
 * blocks and keeps the node number private for the lifetime of the allocation. */
export class OffsetAllocator {
  static storageBytes(blocks: number): number {
    if (blocks === 0) return 0;
    // Two u32 counters/masks, bin tables, two u32 and six u8 per node,
    // one node index per live binding. Word-align the entire reservation.
    const bytes = 8 + NUM_TOP_BINS + NUM_LEAF_BINS + 14 * nodeCount(blocks) + blocks;
    return 4 * Math.ceil(bytes / 4);
  }

  #usedBinsTop = 0;
  readonly #usedBins = new Uint8Array(NUM_TOP_BINS);
  readonly #binIndices = new Uint8Array(NUM_LEAF_BINS).fill(UNUSED);
  readonly #nodeOffset: Uint32Array;
  readonly #nodeSize: Uint32Array;
  readonly #binPrev: Uint8Array;
  readonly #binNext: Uint8Array;
  readonly #nbrPrev: Uint8Array;
  readonly #nbrNext: Uint8Array;
  readonly #nodeUsed: Uint8Array;
  readonly #freeNodes: Uint8Array;
  #freeCount: number;

  constructor(capacity: number, blocks: number) {
    assert.ok(Number.isInteger(capacity) && capacity > 0 && capacity <= 0xffff_ffff);
    const count = nodeCount(blocks);
    this.#nodeOffset = new Uint32Array(count);
    this.#nodeSize = new Uint32Array(count);
    this.#binPrev = new Uint8Array(count);
    this.#binNext = new Uint8Array(count);
    this.#nbrPrev = new Uint8Array(count).fill(UNUSED);
    this.#nbrNext = new Uint8Array(count).fill(UNUSED);
    this.#nodeUsed = new Uint8Array(count).fill(UNUSED);
    this.#freeNodes = new Uint8Array(count);
    for (let i = 0; i < count; i++) this.#freeNodes[i] = count - 1 - i;
    this.#freeCount = count;
    this.#insert(capacity, 0, UNUSED, UNUSED);
  }

  // TEST-MEM-42: round the search key up, never scan a lower bin.
  find(size: number): number | null {
    assert.ok(Number.isInteger(size) && size > 0 && size <= 0xffff_ffff);
    const bin = uintToFloatRoundUp(size);
    let top = bin >>> TOP_BINS_INDEX_SHIFT;
    let leaf = findLowestSetBitAfter(this.#usedBins[top]!, bin & LEAF_BINS_INDEX_MASK);
    if (leaf === NO_SPACE) {
      top = findLowestSetBitAfter(this.#usedBinsTop, top + 1);
      if (top === NO_SPACE) return null;
      leaf = findLowestSetBitAfter(this.#usedBins[top]!, 0);
    }
    const node = this.#binIndices[(top << TOP_BINS_INDEX_SHIFT) | leaf]!;
    assert.ok(node !== UNUSED && this.#nodeSize[node]! >= size);
    return node;
  }

  /** Use the selected node before any other mutation or callback. */
  reserve(node: number, size: number): number {
    const total = this.#nodeSize[node]!;
    assert.ok(this.#nodeUsed[node] === 0 && Number.isInteger(size) && size > 0 && size <= total);
    assert.ok(size === total || this.#freeCount > 0);
    const offset = this.#nodeOffset[node]!;
    this.#unlink(node);
    this.#nodeSize[node] = size;
    this.#nodeUsed[node] = 1;
    if (size < total) this.#insert(total - size, offset + size, node, this.#nbrNext[node]!);
    return offset;
  }

  release(node: number): void {
    assert.equal(this.#nodeUsed[node], 1);
    let offset = this.#nodeOffset[node]!;
    let size = this.#nodeSize[node]!;
    let prev = this.#nbrPrev[node]!;
    let next = this.#nbrNext[node]!;
    if (prev !== UNUSED && this.#nodeUsed[prev] === 0) {
      offset = this.#nodeOffset[prev]!;
      size += this.#nodeSize[prev]!;
      this.#remove(prev);
      prev = this.#nbrPrev[prev]!;
    }
    if (next !== UNUSED && this.#nodeUsed[next] === 0) {
      size += this.#nodeSize[next]!;
      this.#remove(next);
      next = this.#nbrNext[next]!;
    }
    this.#freeNodes[this.#freeCount++] = node;
    this.#insert(size, offset, prev, next);
  }

  #insert(size: number, offset: number, prev: number, next: number): void {
    assert.ok(this.#freeCount > 0);
    const bin = uintToFloatRoundDown(size);
    const top = bin >>> TOP_BINS_INDEX_SHIFT;
    const head = this.#binIndices[bin]!;
    const node = this.#freeNodes[--this.#freeCount]!;
    this.#nodeSize[node] = size;
    this.#nodeOffset[node] = offset;
    this.#nodeUsed[node] = 0;
    this.#nbrPrev[node] = prev;
    this.#nbrNext[node] = next;
    if (prev !== UNUSED) this.#nbrNext[prev] = node;
    if (next !== UNUSED) this.#nbrPrev[next] = node;
    this.#binPrev[node] = UNUSED;
    this.#binNext[node] = head;
    if (head !== UNUSED) this.#binPrev[head] = node;
    this.#binIndices[bin] = node;
    this.#usedBins[top] = this.#usedBins[top]! | (1 << (bin & LEAF_BINS_INDEX_MASK));
    this.#usedBinsTop |= 1 << top;
  }

  #remove(node: number): void {
    this.#unlink(node);
    this.#nodeUsed[node] = UNUSED;
    this.#freeNodes[this.#freeCount++] = node;
  }

  #unlink(node: number): void {
    const prev = this.#binPrev[node]!;
    const next = this.#binNext[node]!;
    if (next !== UNUSED) this.#binPrev[next] = prev;
    if (prev !== UNUSED) {
      this.#binNext[prev] = next;
      return;
    }
    const bin = uintToFloatRoundDown(this.#nodeSize[node]!);
    this.#binIndices[bin] = next;
    if (next !== UNUSED) return;
    const top = bin >>> TOP_BINS_INDEX_SHIFT;
    this.#usedBins[top] = this.#usedBins[top]! & ~(1 << (bin & LEAF_BINS_INDEX_MASK));
    if (this.#usedBins[top] === 0) this.#usedBinsTop &= ~(1 << top);
  }
}
