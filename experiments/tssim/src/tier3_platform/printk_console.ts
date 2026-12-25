import type { PrintkByteSink, PrintkRecord, PrintkSink } from "../tier1_core/printk.ts";

/**
 * Tier 3 Platform in-memory PrintkSink (captures records deterministically without console noise).
 */
export class BufferedPrintkSink implements PrintkSink, PrintkByteSink {
  readonly byteRecords: Uint8Array[] = [];

  writeBytes(bytes: Uint8Array): number {
    this.byteRecords.push(bytes.slice());
    return bytes.length;
  }

  readonly records: PrintkRecord[] = [];

  write(record: PrintkRecord): void {
    this.records.push(record);
  }

  clear(): void {
    this.records.length = 0;
    this.byteRecords.length = 0;
  }
}
