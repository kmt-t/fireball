/**
 * Tier 1 Core low-level diagnostic output contract (printk).
 * Usable before COOS/IPC initialization and during fatal faults.
 */
export type PrintkLevel = "info" | "warn" | "error";

export interface PrintkRecord {
  readonly level: PrintkLevel;
  readonly tag: string;
  readonly message: string;
  readonly value?: number;
}

export interface PrintkSink {
  write(record: PrintkRecord): void;
}

/** Synchronous byte transport. The caller reuses the buffer after return. */
export interface PrintkByteSink {
  writeBytes(bytes: Uint8Array): number;
}

/** Synchronous raw byte output for guest stderr (no dictionary decoding or newline injection). */
export interface PrintkRawByteSink {
  writeRaw(bytes: Uint8Array): number;
}
