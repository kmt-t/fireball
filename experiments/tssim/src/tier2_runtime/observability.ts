/**
 * Single unified RuntimeEvent contract replacing pysim's 3 redundant logging layers.
 */
export type RuntimeEvent =
  | { readonly kind: "module_loaded"; readonly funcCount: number }
  | { readonly kind: "block_enter"; readonly pc: number; readonly funcIndex: number }
  | { readonly kind: "func_call"; readonly funcIndex: number }
  | { readonly kind: "loop_backedge"; readonly pc: number }
  | { readonly kind: "yield"; readonly pc: number }
  | { readonly kind: "trap"; readonly pc: number; readonly reason: string }
  | { readonly kind: "exit"; readonly code: number };

export interface RuntimeEventSink {
  emit(event: RuntimeEvent): void;
}

export const NOOP_EVENT_SINK: RuntimeEventSink = {
  emit(): void {
    // intentional no-op
  },
};
