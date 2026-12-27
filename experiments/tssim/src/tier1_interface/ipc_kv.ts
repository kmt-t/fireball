import assert from "node:assert/strict";

export const IPC_KV_SLOTS = 8;
export const IPC_KV_BYTES = IPC_KV_SLOTS * 8;

export interface KvPair {
  readonly typeScope: number;
  readonly keyId: number;
  readonly value: number;
}

function unsigned(n: number, bits: number): number {
  assert.ok(Number.isInteger(n) && n >= 0 && n < 2 ** bits, "KV field out of range");
  return n;
}

export function packScope(kind: number, type: number): number {
  return unsigned(kind, 3) * 32 + unsigned(type, 5);
}

export function unpackScope(scope: number) {
  return { kind: unsigned(scope, 8) >>> 5, type: scope & 31 };
}

/** Canonical typeScope byte (0x41) for shared_block shm-id entries (RESOURCE=0b010, u32=0b00001). */
export const IPC_SCOPE_RESOURCE_U32 = packScope(2, 1);

function key(pair: KvPair): number {
  return unsigned(pair.typeScope, 8) * 0x1000000 + unsigned(pair.keyId, 24);
}

export class KvStorage {
  private readonly data: DataView;
  private count: number;

  constructor(bytes: Uint8Array, count = 0) {
    this.data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.ok(Number.isInteger(count) && count >= 0 && count <= IPC_KV_SLOTS && count * 8 <= bytes.length);
    this.count = count;
  }

  get length(): number { return this.count; }

  write(rows: readonly KvPair[]): void {
    assert.ok(rows.length <= IPC_KV_SLOTS && rows.length * 8 <= this.data.byteLength);
    const sorted = rows.map(row => ({
      key: key(row), value: unsigned(row.value, 32),
    })).sort((a, b) => a.key - b.key);
    for (let i = 1; i < sorted.length; i++) assert.notEqual(sorted[i - 1]!.key, sorted[i]!.key);
    for (const [i, row] of sorted.entries()) {
      this.data.setUint32(i * 8, row.value, true);
      this.data.setUint32(i * 8 + 4, row.key, true);
    }
    this.count = sorted.length;
  }

  snapshot(): Uint8Array {
    return new Uint8Array(this.data.buffer, this.data.byteOffset, this.count * 8).slice();
  }

  at(i: number): KvPair {
    assert.ok(Number.isInteger(i) && i >= 0 && i < this.count);
    const k = this.data.getUint32(i * 8 + 4, true);
    return { typeScope: k >>> 24, keyId: k & 0xffffff, value: this.data.getUint32(i * 8, true) };
  }

  find(k: number): number | undefined {
    unsigned(k, 32);
    let lo = 0, hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = this.data.getUint32(mid * 8 + 4, true);
      if (candidate === k) return this.data.getUint32(mid * 8, true);
      if (candidate < k) lo = mid + 1;
      else hi = mid;
    }
    return undefined;
  }

  replaceResourceHandle(oldHandle: number, newHandle: number): void {
    const target = unsigned(oldHandle, 32);
    const replacement = unsigned(newHandle, 32);
    for (let i = 0; i < this.count; i += 1) {
      const scope = this.data.getUint32(i * 8 + 4, true) >>> 24;
      if (unpackScope(scope).kind === 2 && this.data.getUint32(i * 8, true) === target) {
        this.data.setUint32(i * 8, replacement, true);
      }
    }
  }
}

export class KvView {
  readonly #access: () => KvStorage;

  constructor(access: () => KvStorage) {
    this.#access = access;
  }

  get length(): number { return this.#access().length; }
  snapshot(): Uint8Array { return this.#access().snapshot(); }
  at(index: number): KvPair { return this.#access().at(index); }
  find(k: number): number | undefined { return this.#access().find(k); }

  *[Symbol.iterator](): IterableIterator<KvPair> {
    for (let i = 0; i < this.length; i++) yield this.at(i);
  }

  push(row: KvPair): void {
    this.#access().write([...this, row]);
  }

  pop(): KvPair | undefined {
    const rows = [...this];
    const result = rows.pop();
    this.#access().write(rows);
    return result;
  }
}

/** Check the entire batch before allocating the message block. */
export function validKvBatch(rows: readonly KvPair[]): boolean {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (!Number.isInteger(row.typeScope) || row.typeScope < 0 || row.typeScope > 0xff ||
        !Number.isInteger(row.keyId) || row.keyId < 0 || row.keyId > 0xffffff ||
        !Number.isInteger(row.value) || row.value < 0 || row.value > 0xffffffff) return false;
    const { kind, type } = unpackScope(row.typeScope);
    if (kind > 2 || type > 3 || (kind === 2 && row.typeScope !== IPC_SCOPE_RESOURCE_U32)) return false;
    for (let j = 0; j < i; j++) if (key(rows[j]!) === key(row)) return false;
  }
  return true;
}

export function readKvBatch(bytes: Uint8Array): KvPair[] | null {
  if (bytes.length % 8 !== 0 || bytes.length > IPC_KV_BYTES) return null;
  const view = new KvStorage(bytes, bytes.length / 8);
  const rows = Array.from({ length: view.length }, (_, i) => view.at(i));
  // Internal slot IDs are never guest handles.
  if (rows.some(row => row.typeScope === IPC_SCOPE_RESOURCE_U32 &&
      ((row.value >>> 16) === 0 || (row.value & 0xffff) === 0))) return null;
  return validKvBatch(rows) ? rows : null;
}
