/** @file @brief JIT専用Runtime APIへのABI変換とopcode対応表を実装する。 */
#include "jit_runtime_apis.hxx"
#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "../../tier2_runtime/interpreter/native_runtime_apis.hxx"
#include <array>
#include <cassert>
#include <cstring>
#include <functional>
#include <limits>
#include <span>
#include <type_traits>

// Tier 3 JIT runtime-call ABI and opcode-to-JIT-API catalog.
namespace fireball::jit_api {
using namespace fireball::wasm_runtime;

using jit_runtime_api_pointer = bool (*)(execution_context *, std::uint32_t *&, std::uint32_t *&,
                                         const std::uint8_t *);

inline bool jit_runtime_unreachable(execution_context *context, [[maybe_unused]] std::uint32_t *&sp,
                                    [[maybe_unused]] std::uint32_t *&local_base,
                                    [[maybe_unused]] const std::uint8_t *rel) {
  return trap(*context, kTrapUnreachable, context->ip);
}

template <class Value>
  requires(std::is_trivially_copyable_v<Value>)
inline Value load_jit_value(const std::uint8_t *bytes) {
  Value value;
  std::memcpy(&value, bytes, sizeof(Value));
  return value;
}

inline void publish_interpreter_rel_after_runtime_boundary(execution_context *context,
                                                           const std::uint8_t *rel) {
  if (!cps_exit_pending(*context) || cps_exit_kind(*context) != kRuntimeApiBoundary) {
    return;
  }
  if (rel == nullptr) {
    return;
  }
  const auto immediate_bytes = rel[-5];
  assert(immediate_bytes >= sizeof(annotation_offset_t));
  if (immediate_bytes < sizeof(annotation_offset_t)) {
    return;
  }
  const auto annotation_record = rel + immediate_bytes - sizeof(annotation_offset_t);
  const auto annotation_offset = load_jit_value<annotation_offset_t>(annotation_record);
  if (annotation_offset == std::numeric_limits<annotation_offset_t>::max()) {
    return;
  }
  const auto *function_view = active_frame(*context).function_view;
  if (function_view == nullptr) {
    return;
  }
  const auto &function = *function_view;
  if (annotation_offset > function.interpreter_annotation_byte_count ||
      (function.interpreter_annotation_pool == nullptr &&
       function.interpreter_annotation_byte_count != 0)) {
    return;
  }
  if (function.interpreter_annotation_pool == nullptr) {
    context->rel = nullptr;
  } else {
    const std::span<const std::uint8_t> annotations{function.interpreter_annotation_pool,
                                                    function.interpreter_annotation_byte_count};
    context->rel = annotations.subspan(annotation_offset).data();
  }
}

template <auto RuntimeApi>
inline bool jit_runtime_api_passthrough(execution_context *context, std::uint32_t *&sp,
                                        std::uint32_t *&local_base, const std::uint8_t *rel) {
  assert(rel != nullptr);
  const std::uint8_t *instruction_ip = context->current_code + context->ip;
  auto *cursor = rel;
  const auto completed = RuntimeApi(context, instruction_ip, sp, local_base, cursor);
  if (!cps_exit_pending(*context)) {
    context->ip = instruction_offset(*context, instruction_ip);
  }
  publish_interpreter_rel_after_runtime_boundary(context, rel);
  return completed;
}

template <auto RuntimeApi>
inline bool jit_runtime_api_annotated(execution_context *context, std::uint32_t *&sp,
                                      std::uint32_t *&local_base,
                                      const std::uint8_t *annotation_offset_record) {
  assert(annotation_offset_record != nullptr);
  auto &frame = active_frame(*context);
  if (annotation_offset_record == nullptr || frame.function_view == nullptr) {
    return trap(*context, kTrapUnreachable, context->ip);
  }
  const auto &function = *frame.function_view;
  const auto annotation_offset = load_jit_value<annotation_offset_t>(annotation_offset_record);
  if (annotation_offset > function.interpreter_annotation_byte_count ||
      (function.interpreter_annotation_pool == nullptr &&
       function.interpreter_annotation_byte_count != 0)) {
    return trap(*context, kTrapUnreachable, context->ip);
  }
  const auto *annotation =
      function.interpreter_annotation_pool == nullptr
          ? nullptr
          : std::span<const std::uint8_t>{function.interpreter_annotation_pool,
                                          function.interpreter_annotation_byte_count}
                .subspan(annotation_offset)
                .data();
  const std::uint8_t *instruction_ip = context->current_code + context->ip;
  auto *cursor = annotation;
  const auto completed = RuntimeApi(context, instruction_ip, sp, local_base, cursor);
  if (!cps_exit_pending(*context)) {
    context->ip = instruction_offset(*context, instruction_ip);
  }
  publish_interpreter_rel_after_runtime_boundary(context, annotation_offset_record);
  return completed;
}

template <std::uint32_t Width, std::uint32_t ResultWords, bool Signed>
inline bool jit_runtime_memory_load(execution_context *context, std::uint32_t *&sp,
                                    std::uint32_t *&local_base, const std::uint8_t *rel) {
  assert(rel != nullptr);
  const auto source_ip = context->ip;
  const auto *instruction_ip = context->current_code + source_ip;
  const auto instruction_width = load_jit_value<std::uint8_t>(rel);
  const auto offset = load_jit_value<std::uint32_t>(rel + sizeof(instruction_width));
  const auto completed = runtime_memory_load_decoded<Width, ResultWords, Signed>(
      context, sp, local_base, instruction_ip, source_ip, source_ip + instruction_width, offset,
      nullptr);
  if (!cps_exit_pending(*context)) {
    context->ip = instruction_offset(*context, instruction_ip);
  }
  publish_interpreter_rel_after_runtime_boundary(context, rel);
  return completed;
}

template <std::uint32_t Width, std::uint32_t ValueWords>
inline bool jit_runtime_memory_store(execution_context *context, std::uint32_t *&sp,
                                     std::uint32_t *&local_base, const std::uint8_t *rel) {
  assert(rel != nullptr);
  const auto source_ip = context->ip;
  const auto *instruction_ip = context->current_code + source_ip;
  const auto instruction_width = load_jit_value<std::uint8_t>(rel);
  const auto offset = load_jit_value<std::uint32_t>(rel + sizeof(instruction_width));
  const auto completed = runtime_memory_store_decoded<Width, ValueWords>(
      context, sp, local_base, instruction_ip, source_ip, source_ip + instruction_width, offset,
      nullptr);
  if (!cps_exit_pending(*context)) {
    context->ip = instruction_offset(*context, instruction_ip);
  }
  publish_interpreter_rel_after_runtime_boundary(context, rel);
  return completed;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&)>
inline bool jit_runtime_fc_saturating_conversion(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 [[maybe_unused]] const std::uint8_t *rel) {
  return runtime_fc_saturating_conversion_decoded<Operation>(context, sp);
}

inline bool jit_runtime_fc_memory_copy(execution_context *context, std::uint32_t *&sp,
                                       [[maybe_unused]] std::uint32_t *&local_base,
                                       const std::uint8_t *rel) {
  assert(rel != nullptr);
  const auto source_ip = context->ip;
  const auto *instruction_ip = context->current_code + source_ip;
  const auto instruction_width = load_jit_value<std::uint8_t>(rel);
  const auto completed = runtime_fc_memory_copy_decoded(context, sp, instruction_ip, source_ip,
                                                        source_ip + instruction_width, nullptr);
  publish_interpreter_rel_after_runtime_boundary(context, rel);
  return completed;
}

inline bool jit_runtime_fc_memory_fill(execution_context *context, std::uint32_t *&sp,
                                       [[maybe_unused]] std::uint32_t *&local_base,
                                       const std::uint8_t *rel) {
  assert(rel != nullptr);
  const auto source_ip = context->ip;
  const auto *instruction_ip = context->current_code + source_ip;
  const auto instruction_width = load_jit_value<std::uint8_t>(rel);
  const auto completed = runtime_fc_memory_fill_decoded(context, sp, instruction_ip, source_ip,
                                                        source_ip + instruction_width, nullptr);
  publish_interpreter_rel_after_runtime_boundary(context, rel);
  return completed;
}

/**
 * @brief The threshold Runtime API of a backward br inside a trace. The record holds the offset of
 * the br's own annotation, which holds the target block. While the next count stays below the
 * threshold, the trace counts the backedge (the handler's record_loop_backedge) and continues. At
 * the threshold nothing is counted: the CPS exit at the br's position hands it to the Interpreter
 * handler (runtime_br), which counts it once and yields.
 */
inline bool jit_runtime_backedge(execution_context *context, [[maybe_unused]] std::uint32_t *&sp,
                                 [[maybe_unused]] std::uint32_t *&local_base,
                                 const std::uint8_t *rel) {
  if (rel == nullptr) {
    return trap(*context, kTrapUnreachable, context->ip);
  }
  const auto next_count = static_cast<std::uint64_t>(context->loop_jump_count) + 1u;
  if (next_count < context->loop_jump_threshold) {
    assert(context->loop_jump_count < UINT32_MAX);
    context->loop_jump_count = static_cast<std::uint32_t>(next_count);
    return true;
  }
  const auto *function_view = active_frame(*context).function_view;
  if (function_view == nullptr || function_view->interpreter_annotation_pool == nullptr) {
    return trap(*context, kTrapUnreachable, context->ip);
  }
  const auto &function = *function_view;
  const auto annotation_offset = load_jit_value<annotation_offset_t>(rel);
  if (annotation_offset >= function.interpreter_annotation_byte_count ||
      function.interpreter_annotation_byte_count - annotation_offset < sizeof(std::uint16_t)) {
    return trap(*context, kTrapUnreachable, context->ip);
  }
  const std::span<const std::uint8_t> annotations{function.interpreter_annotation_pool,
                                                  function.interpreter_annotation_byte_count};
  const std::uint8_t *annotation = annotations.subspan(annotation_offset).data();
  const auto target_block = load_jit_value<std::uint16_t>(annotation);
  const auto source_ip = context->ip;
  if (count_jit_backedge(*context, source_ip, target_block)) {
    return true;
  }
  return cps_exit_at(*context, source_ip, annotation, kBlockBoundary);
}

template <bool Enabled> struct wasi_stub_policy {
  static bool try_fd_write(execution_context &, std::uint32_t *&, std::uint16_t) { return false; }
};

#if defined(FB_BENCH_WASI_STUB)
template <> struct wasi_stub_policy<true> {
  static bool try_fd_write(execution_context &current, std::uint32_t *&sp,
                           std::uint16_t param_packed_slot_count) {
    return param_packed_slot_count == 4 && bench_wasi_fd_write_stub(current, sp);
  }
};
inline constexpr bool kWasiStubEnabled = true;
#else
inline constexpr bool kWasiStubEnabled = false;
#endif

inline bool continue_or_block_boundary(execution_context &current, code_ip_t next_ip,
                                       const fireball_wasm_block_execution_view_native *block,
                                       const std::uint8_t *boundary_rel) {
  if (block != nullptr &&
      block->jit_cache_reference < 3u * FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY) {
    current.ip = next_ip;
    current.runtime_flags |= kPendingBlockHeadFlag | kRelCursorReadyFlag;
    return true;
  }
  return block_boundary(current, next_ip, block, boundary_rel);
}

inline bool jit_runtime_return(execution_context *context, [[maybe_unused]] std::uint32_t *&sp,
                               std::uint32_t *&local_base,
                               [[maybe_unused]] const std::uint8_t *rel) {
  auto &current = *context;
  const std::uint8_t *instruction_ip = current.current_code + current.ip;
  if (finish_current_function(current, local_base, instruction_ip)) {
    return complete(current);
  }
  const auto next_ip = instruction_offset(current, instruction_ip);
  const auto *caller_rel =
      current.current_block != nullptr ? current.current_block->interpreter_rel : nullptr;
  return continue_or_block_boundary(current, next_ip, current.current_block, caller_rel);
}

inline bool call_import_function(execution_context &current,
                                 const fireball_wasm_function_execution_view_native &caller_view,
                                 const fireball_wasm_module_execution_view_native &module,
                                 const fireball_wasm_function_execution_view_native &target,
                                 std::uint32_t *&sp, code_ip_t source_ip, code_ip_t return_ip,
                                 block_index_t return_block_index,
                                 annotation_offset_t annotation_after) {
  const auto *caller_pool = caller_view.interpreter_annotation_pool;
  const auto *caller_rel = caller_pool == nullptr ? nullptr : caller_pool + annotation_after;
  const auto *ret_block =
      return_block_index < module.block_count ? &module.blocks[return_block_index] : nullptr;
  if constexpr (kWasiStubEnabled) {
    if (ret_block != nullptr &&
        wasi_stub_policy<kWasiStubEnabled>::try_fd_write(current, sp,
                                                         target.param_packed_slot_count)) {
      current.current_block = ret_block;
      return continue_or_block_boundary(current, return_ip, current.current_block, caller_rel);
    }
  }
  current.current_block = ret_block;
  return runtime_api_boundary(current, source_ip, caller_rel);
}

inline bool validate_call_frame(execution_context &current,
                                const fireball_wasm_function_execution_view_native &target,
                                std::uint32_t *sp, code_ip_t source_ip,
                                std::uint32_t *&argument_base) {
  if (current.call_stack->size >= FIREBALL_NATIVE_CALL_STACK_CAPACITY) {
    return trap(current, kTrapCallStackCapacity, source_ip);
  }
  if (current.local_stack_pointer + target.local_slot_count > current.local_stack_limit) {
    return trap(current, kTrapLocalStackCapacity, source_ip);
  }
  const auto argument_words = static_cast<operand_words_t>(target.param_packed_slot_count);
  assert(sp >= current.operand_stack_base + argument_words);
  argument_base = sp - static_cast<std::ptrdiff_t>(argument_words);
  if (target.max_operand_stack_words >
      static_cast<std::uint32_t>(current.operand_stack_limit - argument_base)) {
    return trap(current, kTrapOperandStackCapacity, source_ip);
  }
  return true;
}

inline bool push_call_frame(execution_context &current,
                            const fireball_wasm_module_execution_view_native &module,
                            const fireball_wasm_function_execution_view_native &target,
                            std::uint32_t *&sp, std::uint32_t *&local_base,
                            std::uint32_t *argument_base, code_ip_t return_ip,
                            block_index_t return_block_index) {
  const auto argument_words = static_cast<operand_words_t>(target.param_packed_slot_count);
  auto *callee_local_base = current.local_stack_pointer;
  const auto local_end = callee_local_base + target.local_slot_count;
  std::memcpy(callee_local_base, argument_base, argument_words * sizeof(*callee_local_base));
  for (frame_word_offset_t index = argument_words; callee_local_base + index < local_end; ++index) {
    callee_local_base[index] = 0;
  }
  auto &callee = current.call_stack->frames[current.call_stack->size];
  callee.function_view = &target;
  callee.local_base = callee_local_base;
  callee.operand_stack_base = argument_base;
  callee.return_ip = return_ip;
  callee.boundary_next_pc = kSentinel;
  callee.boundary_loops_to = kSentinel;
  callee.return_block =
      return_block_index < module.block_count ? &module.blocks[return_block_index] : nullptr;

  sp = argument_base;
  current.local_stack_pointer = local_end;
  ++current.call_stack->size;
  current.current_code = target.code;
  current.current_code_size = target.code_size;
  assert(target.entry_block != nullptr);
  current.current_block = target.entry_block;
  local_base = callee_local_base;
  current.current_local_base = local_base;
  current.current_operand_stack_base = argument_base;
  current.current_module_functions =
      target.module_view != nullptr ? target.module_view->functions : nullptr;
  current.current_module_blocks =
      target.module_view != nullptr ? target.module_view->blocks : nullptr;
  return continue_or_block_boundary(current, 0, current.current_block,
                                    target.entry_block->interpreter_rel);
}

inline bool jit_runtime_call(execution_context *context, std::uint32_t *&sp,
                             std::uint32_t *&local_base, const std::uint8_t *rel) {
  auto &current = *context;
  const auto source_ip = current.ip;
  const auto &caller = active_frame(current);
  assert(caller.function_view != nullptr && caller.function_view->module_view != nullptr);
  const auto &module = *caller.function_view->module_view;

  const auto function_index = load_jit_value<function_index_t>(rel);
  const auto return_ip = load_jit_value<code_ip_t>(rel + sizeof(function_index_t));
  const auto return_block_index =
      load_jit_value<block_index_t>(rel + sizeof(function_index_t) + sizeof(code_ip_t));
  const auto annotation_after = load_jit_value<annotation_offset_t>(
      rel + sizeof(function_index_t) + sizeof(code_ip_t) + sizeof(block_index_t));

  assert(function_index < module.function_count);
  const auto &target = module.functions[function_index];
  if (target.is_import != 0) {
    return call_import_function(current, *caller.function_view, module, target, sp, source_ip,
                                return_ip, return_block_index, annotation_after);
  }
  std::uint32_t *argument_base = nullptr;
  if (!validate_call_frame(current, target, sp, source_ip, argument_base)) {
    return false;
  }
  return push_call_frame(current, module, target, sp, local_base, argument_base, return_ip,
                         return_block_index);
}

constexpr void fill_jit_memory_apis(std::array<jit_runtime_api_pointer, 256> &apis) {
  apis[kI32Load] = &jit_runtime_memory_load<4, 1, false>;
  apis[kI64Load] = &jit_runtime_memory_load<8, 2, false>;
  apis[kF32Load] = &jit_runtime_memory_load<4, 1, false>;
  apis[kF64Load] = &jit_runtime_memory_load<8, 2, false>;
  apis[kI32Load8S] = &jit_runtime_memory_load<1, 1, true>;
  apis[kI32Load8U] = &jit_runtime_memory_load<1, 1, false>;
  apis[kI32Load16S] = &jit_runtime_memory_load<2, 1, true>;
  apis[kI32Load16U] = &jit_runtime_memory_load<2, 1, false>;
  apis[kI64Load8S] = &jit_runtime_memory_load<1, 2, true>;
  apis[kI64Load8U] = &jit_runtime_memory_load<1, 2, false>;
  apis[kI64Load16S] = &jit_runtime_memory_load<2, 2, true>;
  apis[kI64Load16U] = &jit_runtime_memory_load<2, 2, false>;
  apis[kI64Load32S] = &jit_runtime_memory_load<4, 2, true>;
  apis[kI64Load32U] = &jit_runtime_memory_load<4, 2, false>;
  apis[kI32Store] = &jit_runtime_memory_store<4, 1>;
  apis[kI64Store] = &jit_runtime_memory_store<8, 2>;
  apis[kF32Store] = &jit_runtime_memory_store<4, 1>;
  apis[kF64Store] = &jit_runtime_memory_store<8, 2>;
  apis[kI32Store8] = &jit_runtime_memory_store<1, 1>;
  apis[kI32Store16] = &jit_runtime_memory_store<2, 1>;
  apis[kI64Store8] = &jit_runtime_memory_store<1, 2>;
  apis[kI64Store16] = &jit_runtime_memory_store<2, 2>;
  apis[kI64Store32] = &jit_runtime_memory_store<4, 2>;
  apis[kMemorySize] = &jit_runtime_api_passthrough<&runtime_memory_manager_api_boundary>;
  apis[kMemoryGrow] = &jit_runtime_api_passthrough<&runtime_memory_manager_api_boundary>;
}

constexpr void fill_jit_i32_apis(std::array<jit_runtime_api_pointer, 256> &apis) {
  apis[kI32Eqz] = &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_eqz<std::uint32_t>>>;
  apis[kI32Eq] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::equal_to<>{}>>;
  apis[kI32Ne] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::not_equal_to<>{}>>;
  apis[kI32LtS] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_signed_lt<std::uint32_t>>>;
  apis[kI32LtU] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::less<>{}>>;
  apis[kI32GtS] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_signed_gt<std::uint32_t>>>;
  apis[kI32GtU] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::greater<>{}>>;
  apis[kI32LeS] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_signed_le<std::uint32_t>>>;
  apis[kI32LeU] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::less_equal<>{}>>;
  apis[kI32GeS] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_signed_ge<std::uint32_t>>>;
  apis[kI32GeU] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::greater_equal<>{}>>;
  apis[kI32Clz] = &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_clz<std::uint32_t>>>;
  apis[kI32Ctz] = &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_ctz<std::uint32_t>>>;
  apis[kI32Popcnt] =
      &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_popcount<std::uint32_t>>>;
  apis[kI32Add] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::plus<>{}>>;
  apis[kI32Sub] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::minus<>{}>>;
  apis[kI32Mul] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::multiplies<>{}>>;
  apis[kI32DivS] =
      &jit_runtime_api_passthrough<&runtime_i32_checked_binary<&opcode_div_signed<std::uint32_t>>>;
  apis[kI32DivU] = &jit_runtime_api_passthrough<
      &runtime_i32_checked_binary<&opcode_div_unsigned<std::uint32_t>>>;
  apis[kI32RemS] =
      &jit_runtime_api_passthrough<&runtime_i32_checked_binary<&opcode_rem_signed<std::uint32_t>>>;
  apis[kI32RemU] = &jit_runtime_api_passthrough<
      &runtime_i32_checked_binary<&opcode_rem_unsigned<std::uint32_t>>>;
  apis[kI32And] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::bit_and<>{}>>;
  apis[kI32Or] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::bit_or<>{}>>;
  apis[kI32Xor] = &jit_runtime_api_passthrough<&runtime_i32_binary<std::bit_xor<>{}>>;
  apis[kI32Shl] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_shift_left<std::uint32_t>>>;
  apis[kI32ShrS] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_shift_right_signed<std::uint32_t>>>;
  apis[kI32ShrU] = &jit_runtime_api_passthrough<
      &runtime_i32_binary<&opcode_shift_right_unsigned<std::uint32_t>>>;
  apis[kI32Rotl] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_rotate_left<std::uint32_t>>>;
  apis[kI32Rotr] =
      &jit_runtime_api_passthrough<&runtime_i32_binary<&opcode_rotate_right<std::uint32_t>>>;
  apis[kI32Extend8S] =
      &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_extend8_signed<std::uint32_t>>>;
  apis[kI32Extend16S] =
      &jit_runtime_api_passthrough<&runtime_i32_unary<&opcode_extend16_signed<std::uint32_t>>>;
}

constexpr void fill_jit_i64_apis(std::array<jit_runtime_api_pointer, 256> &apis) {
  apis[kI64Eqz] =
      &jit_runtime_api_passthrough<&runtime_i64_unary<&opcode_eqz<std::uint64_t>, true>>;
  apis[kI64Eq] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::equal_to<>{}, true>>;
  apis[kI64Ne] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::not_equal_to<>{}, true>>;
  apis[kI64LtS] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_signed_lt<std::uint64_t>, true>>;
  apis[kI64LtU] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::less<>{}, true>>;
  apis[kI64GtS] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_signed_gt<std::uint64_t>, true>>;
  apis[kI64GtU] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::greater<>{}, true>>;
  apis[kI64LeS] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_signed_le<std::uint64_t>, true>>;
  apis[kI64LeU] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::less_equal<>{}, true>>;
  apis[kI64GeS] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_signed_ge<std::uint64_t>, true>>;
  apis[kI64GeU] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::greater_equal<>{}, true>>;
  apis[kI64Clz] =
      &jit_runtime_api_passthrough<&runtime_i64_unary<&opcode_clz<std::uint64_t>, false>>;
  apis[kI64Ctz] =
      &jit_runtime_api_passthrough<&runtime_i64_unary<&opcode_ctz<std::uint64_t>, false>>;
  apis[kI64Popcnt] =
      &jit_runtime_api_passthrough<&runtime_i64_unary<&opcode_popcount<std::uint64_t>, false>>;
  apis[kI64Add] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::plus<>{}, false>>;
  apis[kI64Sub] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::minus<>{}, false>>;
  apis[kI64Mul] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::multiplies<>{}, false>>;
  apis[kI64DivS] = &jit_runtime_api_passthrough<
      &runtime_i64_checked_binary<&opcode_div_signed<std::uint64_t>, false>>;
  apis[kI64DivU] = &jit_runtime_api_passthrough<
      &runtime_i64_checked_binary<&opcode_div_unsigned<std::uint64_t>, false>>;
  apis[kI64RemS] = &jit_runtime_api_passthrough<
      &runtime_i64_checked_binary<&opcode_rem_signed<std::uint64_t>, false>>;
  apis[kI64RemU] = &jit_runtime_api_passthrough<
      &runtime_i64_checked_binary<&opcode_rem_unsigned<std::uint64_t>, false>>;
  apis[kI64And] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::bit_and<>{}, false>>;
  apis[kI64Or] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::bit_or<>{}, false>>;
  apis[kI64Xor] = &jit_runtime_api_passthrough<&runtime_i64_binary<std::bit_xor<>{}, false>>;
  apis[kI64Shl] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_shift_left<std::uint64_t>, false>>;
  apis[kI64ShrS] = &jit_runtime_api_passthrough<
      &runtime_i64_binary<&opcode_shift_right_signed<std::uint64_t>, false>>;
  apis[kI64ShrU] = &jit_runtime_api_passthrough<
      &runtime_i64_binary<&opcode_shift_right_unsigned<std::uint64_t>, false>>;
  apis[kI64Rotl] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_rotate_left<std::uint64_t>, false>>;
  apis[kI64Rotr] =
      &jit_runtime_api_passthrough<&runtime_i64_binary<&opcode_rotate_right<std::uint64_t>, false>>;
  apis[kI64Extend8S] = &jit_runtime_api_passthrough<
      &runtime_i64_unary<&opcode_extend8_signed<std::uint64_t>, false>>;
  apis[kI64Extend16S] = &jit_runtime_api_passthrough<
      &runtime_i64_unary<&opcode_extend16_signed<std::uint64_t>, false>>;
  apis[kI64Extend32S] =
      &jit_runtime_api_passthrough<&runtime_i64_unary<&opcode_extend32_signed, false>>;
}

constexpr void fill_jit_float_apis(std::array<jit_runtime_api_pointer, 256> &apis) {
  apis[kF32Eq] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::equal_to<>{}, true>>;
  apis[kF32Ne] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::not_equal_to<>{}, true>>;
  apis[kF32Lt] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::less<>{}, true>>;
  apis[kF32Gt] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::greater<>{}, true>>;
  apis[kF32Le] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::less_equal<>{}, true>>;
  apis[kF32Ge] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::greater_equal<>{}, true>>;
  apis[kF64Eq] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::equal_to<>{}, true>>;
  apis[kF64Ne] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::not_equal_to<>{}, true>>;
  apis[kF64Lt] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::less<>{}, true>>;
  apis[kF64Gt] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::greater<>{}, true>>;
  apis[kF64Le] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::less_equal<>{}, true>>;
  apis[kF64Ge] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::greater_equal<>{}, true>>;
  apis[kF32Abs] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_abs<float>>>;
  apis[kF32Neg] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_neg<float>>>;
  apis[kF32Ceil] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_ceil<float>>>;
  apis[kF32Floor] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_floor<float>>>;
  apis[kF32Trunc] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_trunc<float>>>;
  apis[kF32Nearest] =
      &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_nearest<float>>>;
  apis[kF32Sqrt] = &jit_runtime_api_passthrough<&runtime_f32_unary<&opcode_float_sqrt<float>>>;
  apis[kF32Add] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::plus<>{}, false>>;
  apis[kF32Sub] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::minus<>{}, false>>;
  apis[kF32Mul] = &jit_runtime_api_passthrough<&runtime_f32_binary<std::multiplies<>{}, false>>;
  apis[kF32Div] =
      &jit_runtime_api_passthrough<&runtime_f32_binary<&opcode_float_div<float>, false>>;
  apis[kF32Min] =
      &jit_runtime_api_passthrough<&runtime_f32_binary<&opcode_float_min<float>, false>>;
  apis[kF32Max] =
      &jit_runtime_api_passthrough<&runtime_f32_binary<&opcode_float_max<float>, false>>;
  apis[kF32Copysign] =
      &jit_runtime_api_passthrough<&runtime_f32_binary<&opcode_float_copysign<float>, false>>;
  apis[kF64Abs] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_abs<double>>>;
  apis[kF64Neg] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_neg<double>>>;
  apis[kF64Ceil] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_ceil<double>>>;
  apis[kF64Floor] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_floor<double>>>;
  apis[kF64Trunc] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_trunc<double>>>;
  apis[kF64Nearest] =
      &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_nearest<double>>>;
  apis[kF64Sqrt] = &jit_runtime_api_passthrough<&runtime_f64_unary<&opcode_float_sqrt<double>>>;
  apis[kF64Add] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::plus<>{}, false>>;
  apis[kF64Sub] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::minus<>{}, false>>;
  apis[kF64Mul] = &jit_runtime_api_passthrough<&runtime_f64_binary<std::multiplies<>{}, false>>;
  apis[kF64Div] =
      &jit_runtime_api_passthrough<&runtime_f64_binary<&opcode_float_div<double>, false>>;
  apis[kF64Min] =
      &jit_runtime_api_passthrough<&runtime_f64_binary<&opcode_float_min<double>, false>>;
  apis[kF64Max] =
      &jit_runtime_api_passthrough<&runtime_f64_binary<&opcode_float_max<double>, false>>;
  apis[kF64Copysign] =
      &jit_runtime_api_passthrough<&runtime_f64_binary<&opcode_float_copysign<double>, false>>;
}

constexpr void fill_jit_conv_apis(std::array<jit_runtime_api_pointer, 256> &apis) {
  apis[kI32WrapI64] = &jit_runtime_api_passthrough<&runtime_conversion<conversion_i32_wrap_i64>>;
  apis[kI32TruncF32S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i32_trunc_f32_s>>;
  apis[kI32TruncF32U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i32_trunc_f32_u>>;
  apis[kI32TruncF64S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i32_trunc_f64_s>>;
  apis[kI32TruncF64U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i32_trunc_f64_u>>;
  apis[kI64ExtendI32S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_extend_i32_s>>;
  apis[kI64ExtendI32U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_extend_i32_u>>;
  apis[kI64TruncF32S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_trunc_f32_s>>;
  apis[kI64TruncF32U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_trunc_f32_u>>;
  apis[kI64TruncF64S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_trunc_f64_s>>;
  apis[kI64TruncF64U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_i64_trunc_f64_u>>;
  apis[kF32ConvertI32S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f32_convert_i32_s>>;
  apis[kF32ConvertI32U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f32_convert_i32_u>>;
  apis[kF32ConvertI64S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f32_convert_i64_s>>;
  apis[kF32ConvertI64U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f32_convert_i64_u>>;
  apis[kF32DemoteF64] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f32_demote_f64>>;
  apis[kF64ConvertI32S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f64_convert_i32_s>>;
  apis[kF64ConvertI32U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f64_convert_i32_u>>;
  apis[kF64ConvertI64S] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f64_convert_i64_s>>;
  apis[kF64ConvertI64U] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f64_convert_i64_u>>;
  apis[kF64PromoteF32] =
      &jit_runtime_api_passthrough<&runtime_conversion<conversion_f64_promote_f32>>;
  apis[kI32ReinterpretF32] = &jit_runtime_api_passthrough<&runtime_conversion<conversion_identity>>;
  apis[kI64ReinterpretF64] = &jit_runtime_api_passthrough<&runtime_conversion<conversion_identity>>;
  apis[kF32ReinterpretI32] = &jit_runtime_api_passthrough<&runtime_conversion<conversion_identity>>;
  apis[kF64ReinterpretI64] = &jit_runtime_api_passthrough<&runtime_conversion<conversion_identity>>;
}

constexpr auto make_opcode_jit_runtime_api_table() {
  std::array<jit_runtime_api_pointer, 256> apis{};
  apis[kUnreachable] = &jit_runtime_unreachable;
  apis[kNop] = &jit_runtime_api_passthrough<&exec_nop>;
  apis[kBr] = &jit_runtime_backedge;
  apis[kBrTable] = &jit_runtime_api_annotated<&runtime_br_table<false>>;
  apis[kCall] = &jit_runtime_call;
  apis[kReturn] = &jit_runtime_return;
  apis[kDrop] = &jit_runtime_api_passthrough<&runtime_drop>;
  apis[kSelect] = &jit_runtime_api_passthrough<&runtime_select>;
  apis[kGlobalGet] = &jit_runtime_api_passthrough<&runtime_global_get>;
  apis[kGlobalSet] = &jit_runtime_api_passthrough<&runtime_global_set>;
  apis[kI32Const] = &jit_runtime_api_passthrough<&runtime_i32_const>;
  apis[kI64Const] = &jit_runtime_api_passthrough<&runtime_i64_const>;
  apis[kF32Const] = &jit_runtime_api_passthrough<&runtime_f32_const>;
  apis[kF64Const] = &jit_runtime_api_passthrough<&runtime_f64_const>;
  fill_jit_memory_apis(apis);
  fill_jit_i32_apis(apis);
  fill_jit_i64_apis(apis);
  fill_jit_float_apis(apis);
  fill_jit_conv_apis(apis);
  return apis;
}

inline constexpr auto kOpcodeJitRuntimeApis = make_opcode_jit_runtime_api_table();
static_assert(kOpcodeJitRuntimeApis[kLocalGet] == nullptr &&
                  kOpcodeJitRuntimeApis[kLocalSet] == nullptr &&
                  kOpcodeJitRuntimeApis[kLocalTee] == nullptr,
              "local operations must be emitted by the JIT encoder");

constexpr auto make_fc_opcode_jit_runtime_api_table() {
  std::array<jit_runtime_api_pointer, 12> apis{};
  apis[kFcI32TruncSatF32S] = &jit_runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_s>;
  apis[kFcI32TruncSatF32U] = &jit_runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_u>;
  apis[kFcI32TruncSatF64S] = &jit_runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_s>;
  apis[kFcI32TruncSatF64U] = &jit_runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_u>;
  apis[kFcI64TruncSatF32S] = &jit_runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_s>;
  apis[kFcI64TruncSatF32U] = &jit_runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_u>;
  apis[kFcI64TruncSatF64S] = &jit_runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_s>;
  apis[kFcI64TruncSatF64U] = &jit_runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_u>;
  apis[kFcMemoryCopy] = &jit_runtime_fc_memory_copy;
  apis[kFcMemoryFill] = &jit_runtime_fc_memory_fill;
  return apis;
}

inline constexpr auto kFcOpcodeJitRuntimeApis = make_fc_opcode_jit_runtime_api_table();

constexpr std::size_t registered_jit_runtime_api_count() {
  std::size_t count = 0;
  for (const auto api : kOpcodeJitRuntimeApis) {
    count += api != nullptr ? 1u : 0u;
  }
  for (const auto api : kFcOpcodeJitRuntimeApis) {
    count += api != nullptr ? 1u : 0u;
  }
  return count;
}

constexpr auto kJitRuntimeApiCount = registered_jit_runtime_api_count();
static_assert(kJitRuntimeApiCount <= 0xFF,
              "JIT runtime API table indices must fit the trace constant");

struct jit_runtime_api_slot_tables {
  std::array<std::uint8_t, kOpcodeJitRuntimeApis.size()> opcode{};
  std::array<std::uint8_t, kFcOpcodeJitRuntimeApis.size()> fc_opcode{};
};

constexpr auto make_jit_runtime_api_slot_tables() {
  jit_runtime_api_slot_tables slots{};
  slots.opcode.fill(0xFF);
  slots.fc_opcode.fill(0xFF);
  std::uint16_t next_slot = 0;
  for (std::size_t index = 0; index < slots.opcode.size(); ++index) {
    if (kOpcodeJitRuntimeApis[index] != nullptr) {
      slots.opcode[index] = static_cast<std::uint8_t>(next_slot++);
    }
  }
  for (std::size_t index = 0; index < slots.fc_opcode.size(); ++index) {
    if (kFcOpcodeJitRuntimeApis[index] != nullptr) {
      slots.fc_opcode[index] = static_cast<std::uint8_t>(next_slot++);
    }
  }
  return slots;
}

inline constexpr auto kJitRuntimeApiSlots = make_jit_runtime_api_slot_tables();

constexpr auto make_jit_runtime_api_function_table() {
  std::array<jit_runtime_api_pointer, kJitRuntimeApiCount> functions{};
  std::size_t next = 0;
  for (const auto api : kOpcodeJitRuntimeApis) {
    if (api != nullptr) {
      functions[next++] = api;
    }
  }
  for (const auto api : kFcOpcodeJitRuntimeApis) {
    if (api != nullptr) {
      functions[next++] = api;
    }
  }
  return functions;
}

inline constexpr auto kJitRuntimeApiFunctionTable = make_jit_runtime_api_function_table();
static_assert(kJitRuntimeApiCount == kJitRuntimeApiFunctionTable.size());
static_assert(kJitRuntimeApiCount + 2 <= 0x100,
              "CPS call handler indices must fit the trace constant");
static_assert(sizeof(jit_runtime_api_pointer) == sizeof(fireball_native_cps_handler));
static_assert(sizeof(jit_runtime_api_pointer) == sizeof(std::uintptr_t));

/** @brief プラグインの保存領域にある読み取り専用API表を借用する。 */
std::span<const jit_runtime_api_pointer> runtime_api_table() {
  return kJitRuntimeApiFunctionTable;
}

std::size_t runtime_function_table_bytes() {
  return (kJitRuntimeApiCount + 2) * sizeof(std::uintptr_t);
}

const void *
initialize_runtime_function_table(std::span<std::uint8_t> storage,
                                  std::span<const fireball_native_cps_handler, 2> handlers) {
  if (storage.size() < runtime_function_table_bytes() || handlers[0] == nullptr ||
      handlers[1] == nullptr) {
    return nullptr;
  }
  for (std::size_t index = 0; index < kJitRuntimeApiCount; ++index) {
    const auto slot_bytes =
        storage.subspan(index * sizeof(std::uintptr_t), sizeof(jit_runtime_api_pointer));
    std::memcpy(slot_bytes.data(), &kJitRuntimeApiFunctionTable[index], slot_bytes.size());
  }
  for (std::size_t index = 0; index < 2; ++index) {
    const auto slot_bytes = storage.subspan((kJitRuntimeApiCount + index) * sizeof(std::uintptr_t),
                                            sizeof(fireball_native_cps_handler));
    std::memcpy(slot_bytes.data(), &handlers[index], slot_bytes.size());
  }
  return storage.data();
}

std::uint8_t jit_call_handler_slot(bool indirect) {
  return static_cast<std::uint8_t>(kJitRuntimeApiCount + (indirect ? 1u : 0u));
}
} // namespace fireball::jit_api

extern "C" int fb_jit_runtime_api_slot(std::uint32_t opcode, std::uint32_t fc_prefix,
                                       std::uint8_t *slot) {
  using namespace fireball::jit_api;
  if (slot == nullptr) {
    return 0;
  }
  if (fc_prefix != 0) {
    if (opcode >= kJitRuntimeApiSlots.fc_opcode.size()) {
      return 0;
    }
    const auto value = kJitRuntimeApiSlots.fc_opcode[opcode];
    if (value == 0xFF) {
      return 0;
    }
    *slot = value;
    return 1;
  }
  if (opcode >= kJitRuntimeApiSlots.opcode.size()) {
    return 0;
  }
  const auto value = kJitRuntimeApiSlots.opcode[opcode];
  if (value == 0xFF) {
    return 0;
  }
  *slot = value;
  return 1;
}

extern "C" int fb_jit_cps_call_handler_slot(std::uint32_t opcode, std::uint8_t *slot) {
  if (slot == nullptr || (opcode != fireball::kCall && opcode != fireball::kCallIndirect)) {
    return 0;
  }
  *slot = fireball::jit_api::jit_call_handler_slot(opcode == fireball::kCallIndirect);
  return 1;
}
