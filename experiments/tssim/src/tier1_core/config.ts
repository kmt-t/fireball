/**
 * Compile-time / bootstrap static capacity configuration aligned with
 * docs/components/tier1_core/system_config.md (FB_CONF_* defaults) and
 * docs/requires/requirement_list.md ({GLOBAL_StrictMemoryLimit}: static <= 21KB / RAM 32KB).
 */
export interface SystemConfig {
  readonly maxTasks: number;
  readonly maxChannels: number;
  readonly maxConsecutiveHandoffs: number;
  readonly interruptQueueCapacity: number;
  readonly maxRouterServices: number;
  readonly maxKvPairsPerMessage: number;
  readonly maxShmBlocks: number;
  readonly shmPoolBytes: number;
  readonly maxRuntimeArenas: number;
  readonly runtimeArenaBytes: number;
  readonly maxTaskHeaps: number;
  readonly taskHeapBytes: number;
  readonly hostHeapBytes: number;
  readonly maxHostAllocs: number;
  readonly maxHostCalls: number;
  readonly maxHalBuffers: number;
  readonly halBufferSize: number;
  readonly maxHalPollables: number;
  readonly maxHalInterfaces: number;
  readonly maxProfilerEntries: number;
  readonly jitCacheBytes: number;
  readonly jitCommonCodeBytes: number;
  readonly jitNumBuffers: number;
  readonly jitBankEntryCapacity: number;
  readonly jitInboundBuckets: number;
  readonly jitHistoryCapacity: number;
  readonly jitMaxBodyBytes: number;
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
  maxTasks: 16, // FB_CONF_MAX_TASKS
  maxChannels: 32,
  maxConsecutiveHandoffs: 4, // FB_CONF_MAX_CONSECUTIVE_HANDOFFS
  interruptQueueCapacity: 16, // FB_CONF_INTERRUPT_QUEUE_SIZE
  maxRouterServices: 16, // FB_CONF_IPC_MAX_SERVICES
  maxKvPairsPerMessage: 8, // FB_CONF_ROUTER_MAX_KV_PAIRS
  maxShmBlocks: 4,
  shmPoolBytes: 1024,
  maxRuntimeArenas: 1, // FB_CONF_MAX_GUEST_VMS
  runtimeArenaBytes: 4096,
  maxTaskHeaps: 1, // FB_CONF_MAX_GUEST_VMS
  taskHeapBytes: 2048,
  hostHeapBytes: 4096,
  maxHostAllocs: 32,
  maxHostCalls: 32,
  maxHalBuffers: 4, // FB_CONF_HAL_MAX_BUFFERS
  halBufferSize: 256, // FB_CONF_HAL_BUFFER_SIZE
  maxHalPollables: 8,
  maxHalInterfaces: 8, // FB_CONF_HAL_MAX_DEVICES
  maxProfilerEntries: 64, // FB_CONF_DEBUG_MAX_PC_SAMPLES
  jitCacheBytes: 8192, // FB_CONF_JIT_CACHE_SIZE (2048 common + 3 * 2048 banks)
  jitCommonCodeBytes: 2048, // FB_CONF_JIT_COMMON_CODE_SIZE
  jitNumBuffers: 3, // FB_CONF_JIT_NUM_BUFFERS
  jitBankEntryCapacity: 24, // FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY (total 72)
  jitInboundBuckets: 64, // FB_CONF_JIT_INBOUND_BUCKET_COUNT
  jitHistoryCapacity: 64,
  jitMaxBodyBytes: 1536, // FB_CONF_JIT_MAX_BODY_BYTES
  maxLinearMemoryPages: 1, // 1 WASM page (64 KiB spec minimum; separate from 21KB core static budget)
  operandStackWords: 128, // FB_CONF_INTERP_OPSTACK_SIZE = 512 bytes (128 * 4)
  localStackWords: 128, // FB_CONF_INTERP_LOCALSTACK_SIZE = 512 bytes (128 * 4)
  loopBackedgeYieldThreshold: 64, // FB_CONF_INTERPRETER_YIELD_THRESHOLD
  maxNestingDepth: 32, // FB_CONF_MAX_NESTING_DEPTH
  maxCallDepth: 32, // FB_CONF_MAX_NESTING_DEPTH
  maxBreakpoints: 8, // FB_CONF_DEBUG_MAX_BREAKPOINTS
  debugPacketSize: 256, // FB_CONF_DEBUG_PACKET_SIZE
  jitHotThreshold: 2,
  maxTraceInstructions: 64, // FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS
};
