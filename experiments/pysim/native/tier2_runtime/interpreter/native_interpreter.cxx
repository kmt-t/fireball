/** @file
 * @brief Native InterpreterのCPS命令処理と実行境界を実装する。
 * @details ホスト契約は入口でassertし、WASMの実行エラーはtrapとして返す。
 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "../../../tier2_runtime/abi/opcode_attributes.hxx"

#include <array>
#include <cassert>
#include <cstdint>
#include <limits>
#include <type_traits>

/** @details CPSハンドラ表とmusttailの遷移先は同じ翻訳単位に置く。
 * Runtime API、命令意味論、境界ディスパッチの実装をヘッダへ公開しない。
 */
#include "native_interpreter_runtime.hxx"

/** @brief Opcodeハンドラ表とdispatch_nextを読み込む。 */
#include "native_cps_handlers.hxx"
#include "native_runtime_apis.hxx"
using namespace fireball::wasm_runtime;
using namespace fireball::interpreter_detail;

namespace {

template <bool Indirect>
inline FIREBALL_CPS_CALL void h_jit_call(execution_context *context,
                                         const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                         const std::uint8_t *rel) {
  auto *annotation = rel;
  const auto annotation_offset = read_u32(annotation);
  const auto &frame = active_frame(*context);
  const auto &function = *frame.function_view;
  assert(annotation_offset <= function.interpreter_annotation_byte_count);
  assert(function.interpreter_annotation_pool != nullptr ||
         function.interpreter_annotation_byte_count == 0);
  assert(function.interpreter_annotation_pool != nullptr);
  const std::uint8_t *call_rel = function.interpreter_annotation_pool + annotation_offset;
  auto *local_base = context->current_local_base;
  if (!runtime_call<Indirect, true, true>(context, instruction_ip, sp, local_base, call_rel)) {
    context->current_local_base = local_base;
    context->rel = call_rel;
    context->operand_stack_pointer = sp;
    assert(cps_exit_pending(*context));
    return;
  }
  context->current_local_base = local_base;
  assert(!cps_exit_pending(*context));
  [[clang::musttail]] return dispatch_next<void, true>(context, instruction_ip, sp, call_rel);
}

inline constexpr std::array<fireball_native_cps_handler, 2> kJitCallHandlers{&h_jit_call<false>,
                                                                             &h_jit_call<true>};

} // namespace

// Native dispatch orchestration and Runtime API entry adapters.
// Depends on utilities and the opcode handler tables.
namespace fireball::interpreter {

constexpr block_index_t kNoBlockIndex = FIREBALL_INVALID_BLOCK_INDEX;

struct native_dispatch_stats {
  std::uint32_t trace_count = 0;
  std::uint32_t body_count = 0;
  std::uint32_t dispatcher_trace_transitions = 0;
  std::uint32_t control_handler_count = 0;
  std::uint32_t interpreted_block_count = 0;
  std::uint32_t block_search_cache_hits = 0;
  std::uint32_t block_search_cache_misses = 0;
  bool control_handler_pending_trace = false;
};

struct native_dispatch_observations {
  std::uint32_t eligible_block_visits = 0;
};

struct empty_dispatch_metrics {};

// Clang 18 miscompiles the no-stats extension variant when these empty members
// use
// [[no_unique_address]], so keep their distinct storage.
template <bool CollectStats, bool WithExtension> struct native_dispatch_metrics {
  std::conditional_t<CollectStats, native_dispatch_stats, empty_dispatch_metrics> stats;
  std::conditional_t<WithExtension, native_dispatch_observations, empty_dispatch_metrics>
      observations;
};

template <bool WithExtension>
inline const fb_native_dispatch_call &
base_dispatch_input(const dispatch_input_t<WithExtension> &input) {
  if constexpr (WithExtension) {
    return input.call;
  } else {
    return input;
  }
}

template <bool WithExtension>
inline const fb_native_execution_extension *
execution_extension(const dispatch_input_t<WithExtension> &input) {
  if constexpr (WithExtension) {
    return input.extension;
  } else {
    return nullptr;
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension,
          typename ResultType = fb_native_result>
struct native_dispatch_state {
  static_assert(!CollectStats || !std::is_same_v<ResultType, fb_native_result>);
  const fb_native_dispatch_call &input;
  const fb_native_execution_extension *extension;
  const fb_native_jit_provider *jit_provider;
  execution_context &context;
  std::uint32_t status = kNativeErrorInternal;
  [[no_unique_address]] native_dispatch_metrics<
      CollectStats, WithExtension && !std::is_same_v<ResultType, fb_native_result>> metrics;
};

template <bool CollectStats, bool WithJit, bool WithExtension, typename ResultType>
inline void prepare_native_dispatch(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state) {
  [[maybe_unused]] const auto &input = state.input;
  auto &context = state.context;
  assert(input.stack != nullptr && input.locals != nullptr);
  assert(context.call_stack != nullptr && context.call_stack->size != 0 &&
         context.call_stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
  assert(context.operand_stack_base == input.stack);
  assert(context.operand_stack_pointer >= context.operand_stack_base &&
         context.operand_stack_pointer <= context.operand_stack_limit);
  assert(context.loop_jump_threshold != 0 && context.current_code != nullptr);
  assert(context.local_stack_base == input.locals);
  assert(context.local_stack_pointer >= context.local_stack_base &&
         context.local_stack_pointer <= context.local_stack_limit);
  const auto &frame = active_frame(context);
  const auto &function = *frame.function_view;
  assert(frame.local_base >= context.local_stack_base);
  assert(frame.local_base + function.local_slot_count <= context.local_stack_limit);
  assert(context.ip <= context.current_code_size);
  if ((context.runtime_flags & kPendingBlockHeadFlag) != 0) {
    assert(context.ip < context.current_code_size);
    assert(function.module_view != nullptr && function.module_view->blocks != nullptr);
    assert(context.current_block != nullptr);
  }
  context.current_code = function.code;
  context.current_code_size = function.code_size;
  context.current_local_base = frame.local_base;
  context.current_operand_stack_base = frame.operand_stack_base;
  context.current_module_functions =
      function.module_view != nullptr ? function.module_view->functions : nullptr;
  context.current_module_blocks =
      function.module_view != nullptr ? function.module_view->blocks : nullptr;
}

#if defined(FB_BENCH_WASI_STUB)
inline constexpr bool kBenchWasiStubEnabled = true;
#else
inline constexpr bool kBenchWasiStubEnabled = false;
#endif

inline wasm_pc_t block_pc_or_sentinel(const fireball_wasm_module_execution_view_native *module,
                                      block_index_t idx) {
  return idx == kInvalidBlockIndex ? kSentinel : module->blocks[idx].head_pc;
}

inline const fireball_wasm_block_execution_view_native *
resolve_trace_next_block(const fireball_wasm_module_execution_view_native *module,
                         const fb_native_jit_trace_exit &trace_exit) {
  if (trace_exit.next_block != nullptr) {
    return static_cast<const fireball_wasm_block_execution_view_native *>(trace_exit.next_block);
  }
  if (trace_exit.block_index < module->block_count) {
    return &module->blocks[trace_exit.block_index];
  }
  return nullptr;
}

inline void
assign_block_boundary_targets(fireball_call_frame_native &frame,
                              const fireball_wasm_module_execution_view_native *module,
                              const fireball_wasm_block_execution_view_native *block) {
  if (block != nullptr) {
    frame.boundary_next_pc = block_pc_or_sentinel(module, block->next_block_index);
    frame.boundary_loops_to = block_pc_or_sentinel(module, block->loops_to_block_index);
    return;
  }
  frame.boundary_next_pc = kSentinel;
  frame.boundary_loops_to = kSentinel;
}

inline void
handle_incomplete_jit_trace(execution_context &context, fireball_call_frame_native &frame,
                            const fireball_wasm_module_execution_view_native *module,
                            block_index_t block_index, const fb_native_jit_trace_exit *trace_exit) {
  if (context.trap_code != 0) {
    return;
  }
  assert(cps_exit_pending(context));
  const auto exit_kind = cps_exit_kind(context);
  if (exit_kind == kRuntimeApiBoundary) {
    if (context.ip == trace_exit->body_end_ip) {
      context.rel =
          interpreter_rel_after_jit_trace(frame, block_index, trace_exit->interpreter_rel_bytes);
      context.current_block = resolve_trace_next_block(module, *trace_exit);
    }
    return;
  }
  if (exit_kind == kBlockBoundary) {
    assert((context.runtime_flags & kRelCursorReadyFlag) != 0);
  }
}

inline void
commit_completed_jit_trace(execution_context &context,
                           const fireball_wasm_module_execution_view_native *module,
                           const std::uint8_t *&dispatch_rel) {
  assert(context.trap_code == 0);
  assert(!cps_exit_pending(context));
  auto &current_frame = active_frame(context);
  const auto *completed_trace_exit =
      reinterpret_cast<const fb_native_jit_trace_exit *>(context.rel);
  assert(completed_trace_exit != nullptr);
  assert(completed_trace_exit->body_end_ip <= current_frame.function_view->code_size);
  assert(context.ip == completed_trace_exit->body_end_ip);
  const auto completed_block_index = completed_trace_exit->source_block_index;
  assert(completed_block_index < module->block_count);
  const auto &completed_block = module->blocks[completed_block_index];
  assert(completed_block.function_index == current_frame.function_view->function_index);
  assert(completed_trace_exit->block_index == kNoBlockIndex ||
         completed_trace_exit->block_index < module->block_count);
  // The Interpreter CPS handler still needs the source block for an unexecuted
  // control or call terminator after the trace has returned. The compiler decided this.
  const bool terminator_pending = completed_trace_exit->interpreter_terminator_pending != 0;
  const auto *next_block = terminator_pending
                               ? &module->blocks[completed_block_index]
                               : resolve_trace_next_block(module, *completed_trace_exit);
  context.current_block = next_block;
  assign_block_boundary_targets(current_frame, module, next_block);
  const auto *pool = current_frame.function_view->interpreter_annotation_pool;
  if (pool == nullptr) {
    dispatch_rel = nullptr;
  } else if (!terminator_pending && completed_trace_exit->block_index < module->block_count) {
    dispatch_rel = module->blocks[completed_trace_exit->block_index].interpreter_rel;
  } else {
    dispatch_rel = completed_block.interpreter_rel +
                   static_cast<std::int32_t>(completed_trace_exit->interpreter_rel_bytes);
  }
  context.rel = dispatch_rel;
  if (backedge_reaches_threshold(context.loop_jump_count, context.loop_jump_threshold)) {
    context.runtime_flags |= kPendingBlockHeadFlag | kRelCursorReadyFlag;
    record_cps_exit(context, kBlockBoundary);
  }
}

inline void validate_jit_trace_entry([[maybe_unused]] const execution_context &context,
                                     [[maybe_unused]] const fireball_call_frame_native &frame,
                                     [[maybe_unused]] const fireball_wasm_module_execution_view_native *module,
                                     [[maybe_unused]] block_index_t block_index,
                                     [[maybe_unused]] wasm_pc_t pc,
                                     [[maybe_unused]] const fb_native_jit_trace_header *header,
                                     [[maybe_unused]] const fb_native_jit_trace_exit *trace_exit) {
  assert(header->head_pc == pc);
  assert(header->block_index == block_index);
  assert(header->const_rel_offset >= sizeof(fb_native_jit_trace_exit));
  assert(header->const_rel_offset <= header->blob_bytes);
  assert(header->chain_body_count != 0);
  assert(module != nullptr);
  assert(block_index < module->block_count);
  [[maybe_unused]] const auto &source_block = module->blocks[block_index];
  assert(header->frame_depth == source_block.frame_depth);
  assert(trace_exit->block_index == kNoBlockIndex || trace_exit->block_index < module->block_count);
  assert(header->chain_words <=
         static_cast<std::uint32_t>(context.operand_stack_limit - context.operand_stack_pointer));
  assert(context.current_local_base == frame.local_base);
  assert(context.current_code == frame.function_view->code);
  assert(context.current_code_size == frame.function_view->code_size);
}

template <bool CollectStats, bool WithExtension, typename ResultType>
inline std::uint32_t
execute_jit_trace(native_dispatch_state<CollectStats, true, WithExtension, ResultType> &state,
                  fireball_call_frame_native &frame, block_index_t block_index, wasm_pc_t pc,
                  std::uint8_t reference, const std::uint8_t *&dispatch_rel) {
  auto &context = state.context;
  assert(reference < FB_NATIVE_JIT_NO_TRACE_UNOBSERVED);
  const auto &provider = *state.jit_provider;
  assert(provider.code_base != 0);
  assert(provider.trace_offsets != nullptr);
  if constexpr (WithExtension) {
    state.extension->trace_judged(&state.input, block_index, pc);
  }
  const auto *header = reinterpret_cast<const fb_native_jit_trace_header *>(
      provider.code_base + provider.trace_offsets[reference]);
  const auto *rel = reinterpret_cast<const std::uint8_t *>(header) + header->const_rel_offset;
  const auto *trace_exit =
      reinterpret_cast<const fb_native_jit_trace_exit *>(rel - sizeof(fb_native_jit_trace_exit));
  const auto *module = frame.function_view->module_view;
  validate_jit_trace_entry(context, frame, module, block_index, pc, header, trace_exit);

  context.runtime_flags &= ~fb_native_cps_exit_mask;
  assign_block_boundary_targets(frame, module, &module->blocks[block_index]);
  // complete() clears kRelCursorReadyFlag, so the rel after a function completion is not reused.
  context.rel = rel;
  const auto body_count = header->chain_body_count;
  const auto trace_cookie = reinterpret_cast<std::uintptr_t>(header);
  if (header->exit_kind == FB_NATIVE_JIT_TRACE_CALL_CPS) {
    reinterpret_cast<fireball_native_cps_handler>(provider.trace_entry_address)(
        &context, context.current_code + context.ip, context.operand_stack_pointer, rel);
    if constexpr (WithExtension) {
      state.extension->trace_executed(&state.input, trace_cookie);
    }
    assert(context.trap_code != 0 || cps_exit_pending(context));
    return body_count;
  }
  const auto completed = reinterpret_cast<fireball_native_jit_trace_entry>(
      provider.trace_entry_address)(&context, context.current_code + context.ip,
                                    context.operand_stack_pointer, rel);
  if constexpr (WithExtension) {
    state.extension->trace_executed(&state.input, trace_cookie);
  }
  if (!completed) {
    handle_incomplete_jit_trace(context, frame, module, block_index, trace_exit);
    return body_count;
  }
  commit_completed_jit_trace(context, module, dispatch_rel);
  return body_count;
}

template <bool CollectStats, bool WithJit, bool WithExtension,
          typename ResultType = fb_native_result>
inline void record_dispatch_segment_stats(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    std::uint32_t executed_bodies) {
  if constexpr (CollectStats) {
    if (executed_bodies == 0) {
      ++state.metrics.stats.interpreted_block_count;
    } else {
      ++state.metrics.stats.trace_count;
      state.metrics.stats.body_count += executed_bodies;
      if (state.metrics.stats.control_handler_pending_trace) {
        ++state.metrics.stats.dispatcher_trace_transitions;
        state.metrics.stats.control_handler_pending_trace = false;
      }
    }
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
inline bool
handle_runtime_exit(native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
                    std::uint32_t exit_kind) {
  // The exit helper has already written the pending flag, the instruction pointer, and the
  // trap code. Exit kinds and statuses share their values, so the kind is the status.
  auto &context = state.context;
  state.status = exit_kind;
  switch (exit_kind) {
  case kBlockBoundary:
    if constexpr (CollectStats) {
      ++state.metrics.stats.control_handler_count;
      state.metrics.stats.control_handler_pending_trace = true;
    }
    if (backedge_reaches_threshold(context.loop_jump_count, context.loop_jump_threshold)) {
      if constexpr (kBenchWasiStubEnabled) {
        context.loop_jump_count = 0;
        return true;
      } else {
        state.status = kDispatchYield;
        return false;
      }
    }
    return true;
  case kComplete:
    if constexpr (CollectStats) {
      ++state.metrics.stats.control_handler_count;
    }
    return false;
  case kDebugStop:
    if constexpr (!std::is_void_v<Debugger>) {
      return false;
    } else {
      assert(false && "debug stop requires a debugger handler table");
      __builtin_unreachable();
    }
  case kTrap:
  case kRuntimeApiBoundary:
    return false;
  default:
    assert(false && "unknown CPS exit kind");
    __builtin_unreachable();
  }
}

template <bool WithJit, bool WithExtension, typename Debugger>
inline void validate_dispatch_contract(const fb_native_dispatch_call &call,
                                       [[maybe_unused]] const fb_native_execution_extension *extension,
                                       [[maybe_unused]] const fb_native_jit_provider *jit_provider) {
  assert(call.context != nullptr);
  if constexpr (WithExtension) {
    assert(extension != nullptr);
    assert(extension->observe != nullptr);
    assert(extension->trace_executed != nullptr);
  } else {
    assert(extension == nullptr);
  }
  if constexpr (WithJit) {
    assert(jit_provider != nullptr);
    assert(jit_provider->owner != 0);
    assert(jit_provider->observe_block != nullptr);
    assert(jit_provider->finish_boundary != nullptr);
    assert(jit_provider->trace_entry_address != 0);
    assert(jit_provider->code_base != 0);
    assert(jit_provider->trace_offsets != nullptr);
  } else {
    assert(jit_provider == nullptr);
  }
  if constexpr (!std::is_void_v<Debugger>) {
    [[maybe_unused]] auto *debug = static_cast<debug_context *>(call.context);
    assert(debug != nullptr);
    assert(debug->control != nullptr);
    assert(debug->control->breakpoint_count == 0 || debug->control->breakpoints != nullptr);
  }
}

inline void reset_frame_boundaries(execution_context &context) {
  // Boundary overrides are valid only within one Runtime dispatch.
  for (frame_depth_t index = 0; index < context.call_stack->size; ++index) {
    auto &frame = context.call_stack->frames[index];
    frame.boundary_next_pc = kSentinel;
    frame.boundary_loops_to = kSentinel;
  }
}

inline block_index_t resolve_dispatch_block_index(const fireball_call_frame_native &frame,
                                                  const execution_context &context,
                                                  bool block_head) {
  if (!block_head || context.current_block == nullptr) {
    return kNoBlockIndex;
  }
  const auto *module = frame.function_view->module_view;
  if (module == nullptr) {
    return kNoBlockIndex;
  }
  return static_cast<block_index_t>(context.current_block - module->blocks);
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
[[gnu::always_inline]] inline std::uint32_t try_enter_jit_block(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    fireball_call_frame_native &frame, bool block_head, block_index_t block_index, wasm_pc_t pc,
    std::uint8_t &block_reference, const std::uint8_t *&dispatch_rel) {
  if constexpr (std::is_void_v<Debugger> && WithJit) {
    if (!block_head) {
      return 0;
    }
    auto &context = state.context;
    assert(context.current_block == &frame.function_view->module_view->blocks[block_index]);
    block_reference = context.current_block->jit_cache_reference;
    if (block_reference != FB_NATIVE_JIT_NO_TRACE_OBSERVED &&
        block_reference != FB_NATIVE_JIT_NO_TRACE_UNOBSERVED) {
      return execute_jit_trace<CollectStats, WithExtension, ResultType>(
          state, frame, block_index, pc, block_reference, dispatch_rel);
    }
  }
  return 0;
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
[[gnu::always_inline]] inline void observe_interpreted_head(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    const fireball_call_frame_native &frame, bool block_head, block_index_t block_index,
    std::uint8_t block_reference, code_ip_t interpreter_ip, bool observed_interpreter_body) {
  const auto pc = frame.function_view->code_pc_offset + interpreter_ip;
  if constexpr (WithJit) {
    // Only an OBSERVED record (a trackable head without a trace) is observed; UNOBSERVED
    // heads are not trackable, so their observation would record nothing.
    if (block_head && block_reference == FB_NATIVE_JIT_NO_TRACE_OBSERVED) {
      [[maybe_unused]] const auto observed =
          state.jit_provider->observe_block(state.jit_provider->owner, block_index, pc);
      assert(observed == 0 || observed == 1);
    }
  }
  if constexpr (WithExtension) {
    if (observed_interpreter_body && state.extension->observe(&state.input, pc)) {
      if constexpr (!std::is_same_v<ResultType, fb_native_result>) {
        ++state.metrics.observations.eligible_block_visits;
      }
    }
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
[[gnu::always_inline]] inline void run_interpreter_segment(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    const fireball_call_frame_native &frame, bool block_head, block_index_t block_index,
    std::uint8_t block_reference, std::uint32_t executed_bodies,
    const std::uint8_t *dispatch_rel) {
  auto &context = state.context;
  assert(context.ip < context.current_code_size);
  clear_cps_exit(context);
  const auto interpreter_ip = context.ip;
  assert(executed_bodies != 0 || !block_head ||
         (frame.function_view->module_view != nullptr &&
          block_index < frame.function_view->module_view->block_count));
  [[maybe_unused]] bool observed_interpreter_body = false;
  if constexpr (WithExtension) {
    observed_interpreter_body =
        block_head && executed_bodies == 0 &&
        fireball::opcode_is_block_body(context.current_code[interpreter_ip]);
  }
  const std::uint8_t *rel = executed_bodies == 0 ? context.rel : dispatch_rel;
  // Every terminal handler writes a fresh CPS exit kind.
  dispatch_next<Debugger, WithJit>(&context, context.current_code + context.ip,
                                   context.operand_stack_pointer, rel);
  if (executed_bodies == 0) {
    observe_interpreted_head<CollectStats, WithJit, WithExtension, Debugger, ResultType>(
        state, frame, block_head, block_index, block_reference, interpreter_ip,
        observed_interpreter_body);
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename ResultType>
inline void publish_dispatch_result(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    std::uint32_t previous_runtime_flags, const fb_native_jit_provider *jit_provider,
    ResultType *result) {
  auto &context = state.context;
  constexpr auto kDispatchStateFlags =
      kPendingBlockHeadFlag | kRelCursorReadyFlag | kJitDispatchFlag;
  context.runtime_flags = (previous_runtime_flags & ~kDispatchStateFlags) |
                          (context.runtime_flags & (kPendingBlockHeadFlag | kRelCursorReadyFlag));
  result->status = state.status;
  if constexpr (CollectStats) {
    result->trace_count = state.metrics.stats.trace_count;
    result->body_count = state.metrics.stats.body_count;
    result->dispatcher_trace_transitions = state.metrics.stats.dispatcher_trace_transitions;
    result->control_handler_count = state.metrics.stats.control_handler_count;
    result->interpreted_block_count = state.metrics.stats.interpreted_block_count;
    result->block_search_cache_hits = state.metrics.stats.block_search_cache_hits;
    result->block_search_cache_misses = state.metrics.stats.block_search_cache_misses;
  }
  if constexpr (WithExtension && !std::is_same_v<ResultType, fb_native_result>) {
    result->eligible_block_visits = state.metrics.observations.eligible_block_visits;
  }
  if constexpr (WithJit) {
    [[maybe_unused]] const auto finished =
        jit_provider->finish_boundary(jit_provider->owner, result->status);
    assert(finished == 1);
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
int run_native_dispatch_abi(const dispatch_input_t<WithExtension> *input, ResultType *result) {
  assert(result != nullptr);
  assert(input != nullptr);
  const auto &call = base_dispatch_input<WithExtension>(*input);
  const auto *extension = execution_extension<WithExtension>(*input);
  const auto *jit_provider = call.jit_provider;
  *result = {};
  validate_dispatch_contract<WithJit, WithExtension, Debugger>(call, extension, jit_provider);

  auto &context = *static_cast<execution_context *>(call.context);
  native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> state{
      call, extension, jit_provider, context, kNativeErrorInternal, {}};
  prepare_native_dispatch(state);
  reset_frame_boundaries(context);

  const auto previous_runtime_flags = context.runtime_flags;
  context.runtime_flags &= ~(kJitDispatchFlag | kStopAtBlockBoundaryFlag);
  if constexpr (WithJit) {
    context.runtime_flags |= kJitDispatchFlag;
  }
  assert((context.runtime_flags & kRelCursorReadyFlag) != 0);

  while (true) {
    auto &frame = active_frame(context);
    const std::uint8_t *dispatch_rel = nullptr;
    const auto ip = context.ip;
    const auto block_head =
        (context.runtime_flags & kPendingBlockHeadFlag) != 0 && ip < context.current_code_size;
    const auto block_index = resolve_dispatch_block_index(frame, context, block_head);
    std::uint8_t block_reference = FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
    const auto executed_bodies =
        try_enter_jit_block<CollectStats, WithJit, WithExtension, Debugger, ResultType>(
            state, frame, block_head, block_index, frame.function_view->code_pc_offset + ip,
            block_reference, dispatch_rel);
    record_dispatch_segment_stats(state, executed_bodies);
    if (executed_bodies != 0 && cps_exit_pending(context)) {
      // A JIT terminal Runtime API already performed the operation and set the continuation.
    } else if (executed_bodies != 0 && context.trap_code != 0) {
      record_cps_exit(context, kTrap);
    } else {
      run_interpreter_segment<CollectStats, WithJit, WithExtension, Debugger, ResultType>(
          state, frame, block_head, block_index, block_reference, executed_bodies, dispatch_rel);
    }
    const auto exit_kind = cps_exit_kind(context);
    if constexpr (WithJit) {
      if (executed_bodies != 0 && exit_kind != kRuntimeApiBoundary) {
        frame.boundary_next_pc = kSentinel;
        frame.boundary_loops_to = kSentinel;
      }
    }
    if (!handle_runtime_exit<CollectStats, WithJit, WithExtension, Debugger, ResultType>(
            state, exit_kind)) {
      break;
    }
  }

  publish_dispatch_result(state, previous_runtime_flags, jit_provider, result);
  return 1;
}

int run_native_step_abi(const fb_native_step_call *call, fb_native_result *output) {
  assert(call != nullptr && output != nullptr);
  *output = {};
  assert(call->code != nullptr && call->context != nullptr);
  assert(call->stack != nullptr && call->locals != nullptr);
  assert(call->code_bytes <= std::numeric_limits<std::uint32_t>::max());
  assert(call->stack_capacity <= FIREBALL_NATIVE_VALUE_STACK_CAPACITY &&
         call->stack_size <= call->stack_capacity);
  assert(call->context_bytes >= sizeof(fireball_execution_context_native));
  assert(call->stack_bytes >= FIREBALL_NATIVE_VALUE_STACK_CAPACITY * sizeof(std::uint32_t));
  assert(call->locals_bytes >=
         static_cast<std::uint64_t>(call->local_slots) * sizeof(std::uint32_t));
  assert(call->ip < call->code_bytes);

  const auto *raw_code = call->code;
  auto *execution_context = static_cast<fireball_execution_context_native *>(call->context);
  auto *stack = call->stack;
  auto *locals = call->locals;
  execution_context->operand_stack_base = stack;
  execution_context->operand_stack_pointer = stack + call->stack_size;
  execution_context->operand_stack_limit = stack + call->stack_capacity;
  execution_context->local_stack_base = locals;
  execution_context->local_stack_limit = locals + call->locals_bytes / sizeof(std::uint32_t);
  assert(execution_context->call_stack != nullptr);
  assert(execution_context->call_stack->size != 0);
  assert(execution_context->call_stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
  assert(execution_context->call_frame_base != nullptr);
  assert(execution_context->call_frame_base >= execution_context->call_stack->frames &&
         execution_context->call_frame_base <
             execution_context->call_stack->frames + execution_context->call_stack->size);

  execution_context->ip = call->ip;
  execution_context->current_code = raw_code;
  execution_context->current_code_size = static_cast<std::uint32_t>(call->code_bytes);

  execution_context->trap_code = 0;
  const auto &active =
      execution_context->call_stack->frames[execution_context->call_stack->size - 1];
  assert(active.function_view != nullptr);
  auto *local_base = active.local_base;
  auto *local_stack_pointer = active.local_base + active.function_view->local_slot_count;
  assert(local_stack_pointer <= execution_context->local_stack_limit);
  execution_context->local_stack_pointer = local_stack_pointer;
  execution_context->current_local_base = local_base;
  execution_context->current_operand_stack_base = active.operand_stack_base;
  execution_context->current_module_functions =
      active.function_view->module_view != nullptr ? active.function_view->module_view->functions
                                                   : nullptr;
  execution_context->current_module_blocks =
      active.function_view->module_view != nullptr ? active.function_view->module_view->blocks
                                                   : nullptr;
  auto *sp = execution_context->operand_stack_pointer;
  clear_cps_exit(*execution_context);
  execution_context->runtime_flags &= ~kPendingBlockHeadFlag;
  (void)dispatch_next<block_step_aspect, false>(execution_context, raw_code + call->ip, sp,
                                                call->rel);
  const auto exit_kind = cps_exit_kind(*execution_context);
  assert(exit_kind == kBlockBoundary || exit_kind == kComplete || exit_kind == kTrap ||
         exit_kind == kRuntimeApiBoundary);
  output->status = exit_kind;
  clear_cps_exit(*execution_context);
  return 1;
}

} // namespace fireball::interpreter

#ifdef FB_INTERPRETER_MEASURED_RESULT
namespace fireball::interpreter {
// QA owns the result type. Only the QA build emits these dispatcher variants.
template int run_native_dispatch_abi<false, false, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, false, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, true, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, true, true, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_extension_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<false, true, true, void, fb_native_result>(
    const fb_native_dispatch_extension_call *, fb_native_result *);
} // namespace fireball::interpreter
#endif

using namespace fireball::interpreter;

extern "C" FB_PYSIM_INTERPRETER_EXPORT int fb_native_run_step(const fb_native_step_call *call,
                                                              fb_native_result *result) {
  return run_native_step_abi(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_dispatch(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, false, false>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_dispatch_jit(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, true, false>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_debug_dispatch(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, false, false, debugger_aspect>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT const void *fb_native_jit_call_handlers() {
  return static_cast<const void *>(kJitCallHandlers.data());
}
