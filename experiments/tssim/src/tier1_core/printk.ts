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
