/**
 * Compile-time / bootstrap static capacity configuration (FB_CONF_* equivalents).
 */
export interface SystemConfig {
  readonly maxTasks: number;
  readonly maxChannels: number;
  readonly maxConsecutiveHandoffs: number;
  readonly interruptQueueCapacity: number;
  readonly maxRouterServices: number;
  readonly maxKvPairsPerMessage: number;
  readonly maxShmBlocks: number;
  readonly maxRuntimeArenas: number;
  readonly runtimeArenaBytes: number;
  readonly maxTaskHeaps: number;
  readonly taskHeapBytes: number;
  readonly hostHeapBytes: number;
  readonly jitCacheBytes: number;
  readonly maxLinearMemoryPages: number;
  readonly operandStackWords: number;
  readonly localStackWords: number;
  readonly loopBackedgeYieldThreshold: number;
  readonly maxNestingDepth: number;
  readonly maxCallDepth: number;
  readonly maxBreakpoints: number;
  readonly debugPacketSize: number;
  readonly jitHotThreshold: number;
  readonly maxTraceInstructions: number;
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  maxTasks: 16,
  maxChannels: 32,
  maxConsecutiveHandoffs: 8,
  interruptQueueCapacity: 32,
  maxRouterServices: 32,
  maxKvPairsPerMessage: 8,
  maxShmBlocks: 16,
  maxRuntimeArenas: 8,
  runtimeArenaBytes: 64 * 1024,
  maxTaskHeaps: 16,
  taskHeapBytes: 8 * 1024,
  hostHeapBytes: 64 * 1024,
  jitCacheBytes: 64 * 1024,
  maxLinearMemoryPages: 16,
  operandStackWords: 1024,
  localStackWords: 1024,
  loopBackedgeYieldThreshold: 1024,
  maxNestingDepth: 64,
  maxCallDepth: 64,
  maxBreakpoints: 32,
  debugPacketSize: 256,
  jitHotThreshold: 2,
  maxTraceInstructions: 128,
};
