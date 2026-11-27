#ifndef FIREBALL_PYSIM_NATIVE_ABI_HXX
#define FIREBALL_PYSIM_NATIVE_ABI_HXX

#include "integer_types.hxx"
#include <cstddef>
#include <cstdint>

#if defined(_WIN32)
#define FB_PYSIM_INTERPRETER_EXPORT __declspec(dllexport)
#else
#define FB_PYSIM_INTERPRETER_EXPORT __attribute__((visibility("default")))
#endif

extern "C" {

struct fb_native_dispatch_call;
struct fb_native_dispatch_extension_call;

// QA observation hooks are carried by a QA-only wrapper, not the production
// dispatch call.
struct fb_native_execution_extension {
  std::uintptr_t owner;
  bool (*observe)(const fb_native_dispatch_call *, wasm_pc_t);
  void (*trace_executed)(const fb_native_dispatch_call *, std::uintptr_t);
  // Called before a resident root trace of the block runs. Only the QA extension sets it.
  void (*trace_judged)(const fb_native_dispatch_call *, block_index_t, wasm_pc_t);
};

// Metadata published through execution_context.rel after a JIT trace reaches
// an unlinked chain end. The Interpreter consumes it after a true return.
struct fb_native_jit_trace_exit {
  const void *next_block;
  const std::uint8_t *interpreter_rel;
  code_ip_t body_end_ip;
  wasm_pc_t next_pc;
  wasm_pc_t loops_to;
  annotation_offset_t interpreter_rel_bytes;
  // Loader-resolved block index for next_pc; invalid when no successor exists.
  block_index_t block_index;
  frame_depth_t frame_depth;
  // 1 when the Interpreter executes the opcode at body_end_ip after this trace. Written only by
  // build_trace from exit_kind. A chained trace reaches the Interpreter through this record of
  // the last trace, and its header is not reachable from the Interpreter, so the flag is kept here.
  std::uint8_t interpreter_terminator_pending;
  // Source block index of the trace that owns this exit (for TERMINATOR_PENDING after chaining).
  block_index_t source_block_index;
};

// How a trace ends. The compiler decides it, and the Interpreter reads it from the header.
enum fb_native_jit_trace_exit_kind : std::uint8_t {
  // The trace returns normally, and the Interpreter continues at the successor block.
  FB_NATIVE_JIT_TRACE_NORMAL = 0,
  // The call handler is entered from the trace entry (CPS).
  FB_NATIVE_JIT_TRACE_CALL_CPS = 1,
  // The trace returns, and the Interpreter executes the unexecuted opcode at body_end_ip
  // (if, br, br_if, or a backward br) through its CPS handler.
  FB_NATIVE_JIT_TRACE_TERMINATOR_PENDING = 2,
  // The trace executed if or br_if and has two exit records: [1] taken/then at -80, [0]
  // fallthrough/else at -40.
  FB_NATIVE_JIT_TRACE_BRANCH = 3,
};

static_assert(sizeof(fb_native_jit_trace_exit) == 40);

// Header at the start of every resident trace blob, read by the Interpreter when a block record
// names its slot. Its layout is fixed by the JIT compiler (jit_trace_header is an alias of this
// struct).
struct fb_native_jit_trace_header {
  std::int32_t common_code_relative;
  wasm_pc_t head_pc;
  code_offset_t blob_bytes;
  jit_stack_words_t stack_words;
  jit_stack_words_t chain_words;
  jit_body_count_t chain_body_count;
  frame_depth_t frame_depth;
  fb_native_jit_trace_exit_kind exit_kind;
  block_index_t block_index;
  code_offset_t const_rel_offset;
};
static_assert(offsetof(fb_native_jit_trace_header, common_code_relative) == 0);
static_assert(offsetof(fb_native_jit_trace_header, head_pc) == 4);
static_assert(offsetof(fb_native_jit_trace_header, blob_bytes) == 8);
static_assert(offsetof(fb_native_jit_trace_header, stack_words) == 12);
static_assert(offsetof(fb_native_jit_trace_header, chain_words) == 13);
static_assert(offsetof(fb_native_jit_trace_header, chain_body_count) == 14);
static_assert(offsetof(fb_native_jit_trace_header, frame_depth) == 15);
static_assert(offsetof(fb_native_jit_trace_header, exit_kind) == 16);
static_assert(offsetof(fb_native_jit_trace_header, block_index) == 18);
static_assert(offsetof(fb_native_jit_trace_header, const_rel_offset) == 20);
static_assert(sizeof(fb_native_jit_trace_header) == 24);

/** @brief Interpreterが借用するJIT接続。callbackの契約違反は呼出し直後でassertする。 */
struct fb_native_jit_provider {
  std::uintptr_t owner;
  /** @brief 解決済みブロックを観測する。記録した場合は1、対象外は0を返す。 */
  int (*observe_block)(std::uintptr_t owner, block_index_t block_index, wasm_pc_t pc);
  /** @brief 境界の履歴と候補処理を実行し、完了を示す1を返す。 */
  int (*finish_boundary)(std::uintptr_t owner, std::uint32_t status);
  // The common trace entry is shared by every trace; the Interpreter calls it for each root entry.
  std::uintptr_t trace_entry_address;
  // Start of the code region. A block record holds a cache slot number; the trace header of the
  // slot lies at code_base + trace_offsets[slot]. The table is written only by the JIT.
  std::uintptr_t code_base;
  const std::uint16_t *trace_offsets;
};

struct fb_native_dispatch_call {
  void *context;
  std::uint32_t *stack;
  std::uint32_t *locals;
  const fb_native_jit_provider *jit_provider;
};

struct fb_native_step_call {
  const std::uint8_t *code;
  std::uint64_t code_bytes;
  void *context;
  std::uint64_t context_bytes;
  std::uint32_t *stack;
  std::uint64_t stack_bytes;
  std::uint32_t *locals;
  std::uint64_t locals_bytes;
  std::uint32_t stack_size;
  std::uint32_t stack_capacity;
  code_ip_t ip;
  local_count_t local_slots;
  // Byte cursor passed to the native dispatch entry.
  const std::uint8_t *rel;
};

// A selected debugger owns this fixed record; normal contexts have no control
// slot.
struct fb_native_debug_control {
  const wasm_pc_t *breakpoints;
  std::uint32_t breakpoint_count;
  std::uint32_t single_step;
  std::uint32_t executed;
  std::uint32_t stopped;
  wasm_pc_t current_pc;
  std::uint32_t enabled;
};

struct fb_native_result {
  std::uint32_t status;
  std::uint32_t error_code;
};
static_assert(sizeof(fb_native_result) == 8);

FB_PYSIM_INTERPRETER_EXPORT int fb_native_run_step(const fb_native_step_call *call,
                                                   fb_native_result *result);
FB_PYSIM_INTERPRETER_EXPORT int fb_native_run_dispatch(const fb_native_dispatch_call *call,
                                                       fb_native_result *result);

FB_PYSIM_INTERPRETER_EXPORT int fb_native_run_debug_dispatch(const fb_native_dispatch_call *call,
                                                             fb_native_result *result);
FB_PYSIM_INTERPRETER_EXPORT const void *fb_native_jit_call_handlers();
}

inline constexpr std::uint32_t fb_native_cps_exit_mask = 0xFu << 8;

#endif
