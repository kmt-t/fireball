import type { PrintkRecord, PrintkSink } from "../tier1_core/printk.ts";

/**
 * Tier 3 Platform in-memory PrintkSink (captures records deterministically without console noise).
 */
export class BufferedPrintkSink implements PrintkSink {
  readonly records: PrintkRecord[] = [];

  write(record: PrintkRecord): void {
    this.records.push(record);
  }

  clear(): void {
    this.records.length = 0;
  }
}
