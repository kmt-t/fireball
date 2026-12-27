/**
 * Tier 1 Core low-level diagnostic output contract (printk).
 * Usable before COOS/IPC initialization and during fatal faults.
 */
export const PRINTK_LEVEL_DEBUG = 0;
export const PRINTK_LEVEL_INFO = 1;
export const PRINTK_LEVEL_WARN = 2;
export const PRINTK_LEVEL_ERROR = 3;
export const PRINTK_LEVEL_FATAL = 4;

// Tier 1 COOS & IPC diagnostic event IDs (docs/components/tier1_core/printk.md §3.3).
export const PRINTK_COOS_HANDOFF_LIMIT = 0x0101;
export const PRINTK_COOS_TASK_CAPACITY = 0x0102;
export const PRINTK_COOS_DUPLICATE_TASK = 0x0103;
export const PRINTK_COOS_IRQ_DROP = 0x0104;
export const PRINTK_COOS_LONG_SLICE = 0x0105;
export const PRINTK_COOS_TASK_FAULT = 0x0106;

export const PRINTK_IPC_RBAC_DENIED = 0x0201;
export const PRINTK_IPC_UNKNOWN_URI = 0x0202;
export const PRINTK_IPC_MSG_TOO_LARGE = 0x0203;
export const PRINTK_IPC_INVALID_OWNERSHIP = 0x0204;

/** Synchronous dictionary-event diagnostic output (`printk.md` §5.1 `write_event`). */
export interface PrintkEventSink {
  writeEvent(level: number, eventId: number, a0?: number, a1?: number, a2?: number, a3?: number): number;
}

/** Synchronous byte transport. The caller reuses the buffer after return. */
export interface PrintkByteSink {
  writeBytes(bytes: Uint8Array): number;
}

/** Synchronous raw byte output for guest stderr (no dictionary decoding or newline injection). */
export interface PrintkRawByteSink {
  writeRaw(bytes: Uint8Array): number;
}
