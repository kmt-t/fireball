import assert from "node:assert/strict";
import { IdBitmap } from "./id_bitmap.ts";

/** A selector unique among simultaneous loans in one system. It conveys no
 * authority by itself. Only the issuer may release it after closing the loan.
 * TEST-CFG-15: a uint16_t on target. ID i uses bitmap bit i - 1. */
export type LoanId = number;

export class LoanIds {
  // Static target budget: bitmap plus a u16 cursor rounded to word alignment.
  static storageBytes(capacity: number): number {
    return IdBitmap.bytes(capacity) + 4;
  }

  readonly #ids: IdBitmap;
  #next = 0;

  constructor(capacity: number) {
    this.#ids = new IdBitmap(capacity);
  }

  acquire(): LoanId | null {
    const id = this.#ids.acquire(this.#next);
    if (id !== null) this.#next = id === this.#ids.capacity ? 0 : id;
    return id;
  }

  release(id: LoanId): void {
    this.#ids.release(id);
  }

  /** No callback or yield between retirement and replacement. Even a full
   * pool has a free bit after release, so an accepted IPC can always finish. */
  reissue(id: LoanId): LoanId {
    this.release(id);
    const next = this.acquire();
    assert.ok(next !== null);
    return next;
  }
}
