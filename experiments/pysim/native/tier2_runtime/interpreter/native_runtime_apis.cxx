/** @file @brief 共有のWASM命令処理（Runtime API）を実装する。 */
#include "native_runtime_apis.hxx"
#include <algorithm>
#include <bit>
#include <cassert>
#include <cstring>
#include <functional>
#include <type_traits>

namespace fireball::wasm_runtime {

constexpr std::uint32_t kLinearAddressHighBit = 0x8000'0000u;
constexpr std::uint32_t kF32ConstWidth = 1 + sizeof(std::uint32_t);
constexpr std::uint32_t kF64ConstWidth = 1 + sizeof(std::uint64_t);

inline const fireball_wasm_block_execution_view_native *
block_or_null(const execution_context &current, block_index_t index) {
  if (index == kInvalidBlockIndex) {
    return nullptr;
  }
  assert(current.current_module_blocks != nullptr);
  return current.current_module_blocks + index;
}

inline const fireball_wasm_block_execution_view_native *
block_at(const execution_context &current, block_index_t index) {
  assert(index != kInvalidBlockIndex && current.current_module_blocks != nullptr);
  return current.current_module_blocks + index;
}

void runtime_br_yield_direct(execution_context *context, const std::uint8_t *instruction_ip,
                             std::uint32_t *sp, const std::uint8_t *rel) {
  context->ip = static_cast<code_ip_t>(instruction_ip - context->current_code);
  context->rel = rel;
  context->operand_stack_pointer = sp;
  context->runtime_flags |= kRelCursorReadyFlag | kPendingBlockHeadFlag;
  context->trap_code = 0;
  record_cps_exit(*context, kBlockBoundary);
}

bool exec_unreachable(execution_context *context, const std::uint8_t *&instruction_ip,
                      [[maybe_unused]] std::uint32_t *&sp,
                      [[maybe_unused]] std::uint32_t *&local_base,
                      [[maybe_unused]] const std::uint8_t *&rel) {
  return trap(*context, kTrapUnreachable, instruction_offset(*context, instruction_ip));
}

bool exec_nop(execution_context *, const std::uint8_t *&instruction_ip,
              [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
              [[maybe_unused]] const std::uint8_t *&rel) {
  instruction_ip += 1;
  return true;
}

template <bool Direct>
bool exec_block(execution_context *context, const std::uint8_t *&instruction_ip,
                [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                const std::uint8_t *&rel) {
  if constexpr (Direct) {
    instruction_ip += 2;
    return true;
  } else {
    instruction_ip += 2;
    return continue_within_block(*context, instruction_offset(*context, instruction_ip), rel);
  }
}

template <bool Direct>
bool exec_loop(execution_context *context, const std::uint8_t *&instruction_ip,
               [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
               const std::uint8_t *&rel) {
  if constexpr (Direct) {
    const auto *target = block_at(*context, context->current_block->next_block_index);
    context->current_block = target;
    instruction_ip = target->head_code;
    rel = target->interpreter_rel;
    return true;
  } else {
    auto &current = *context;
    assert(current.current_block != nullptr);
    const auto *target = block_at(current, current.current_block->next_block_index);
    const auto next_ip = static_cast<code_ip_t>(
        target->head_pc - active_frame(current).function_view->code_pc_offset);
    instruction_ip = current.current_code + next_ip;
    return continue_to_block(current, next_ip, target, rel);
  }
}

template <bool Direct>
bool exec_if(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
             [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
  if constexpr (Direct) {
    const std::uint32_t cond = *--sp;
    const auto *block = context->current_block;
    const auto *target = block_or_null(
        *context, (cond != 0) ? block->loops_to_block_index : block->next_block_index);
    if (target == nullptr) [[unlikely]] {
      return false;
    }
    context->current_block = target;
    instruction_ip = target->head_code;
    rel = target->interpreter_rel;
    return true;
  } else {
    auto &current = *context;
    std::uint32_t condition = 0;
    pop(current, sp, condition);
    assert(current.current_block != nullptr);
    const auto *target = block_or_null(
        current, condition == 0 ? current.current_block->next_block_index
                                : current.current_block->loops_to_block_index);
    if (target == nullptr) {
      return finish_function_boundary<false>(current, local_base, instruction_ip, rel);
    }
    const auto next_ip = static_cast<code_ip_t>(
        target->head_pc - active_frame(current).function_view->code_pc_offset);
    instruction_ip = current.current_code + next_ip;
    return transfer_to_block<false>(current, next_ip, target, rel, false);
  }
}

template <bool Direct>
bool exec_else(execution_context *context, const std::uint8_t *&instruction_ip,
               [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
               const std::uint8_t *&rel) {
  if constexpr (Direct) {
    const auto *target = block_at(*context, context->current_block->next_block_index);
    context->current_block = target;
    instruction_ip = target->head_code;
    rel = target->interpreter_rel;
    return true;
  } else {
    auto &current = *context;
    assert(current.current_block != nullptr);
    const auto *target = block_at(current, current.current_block->next_block_index);
    const auto next_ip = static_cast<code_ip_t>(
        target->head_pc - active_frame(current).function_view->code_pc_offset);
    instruction_ip = current.current_code + next_ip;
    return continue_to_block(current, next_ip, target, rel);
  }
}

template <bool Direct>
bool exec_end(execution_context *context, const std::uint8_t *&instruction_ip,
              [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
              const std::uint8_t *&rel) {
  if constexpr (Direct) {
    ++instruction_ip;
    const auto *block = context->current_block;
    if (instruction_ip < block->head_code + block->byte_span) {
      return true;
    }
    const auto *target = block_or_null(*context, block->next_block_index);
    if (target == nullptr) [[unlikely]] {
      return false;
    }
    context->current_block = target;
    instruction_ip = target->head_code;
    rel = target->interpreter_rel;
    return true;
  } else {
    auto &current = *context;
    // END has no instruction-stream immediate, so its encoded width is one byte.
    ++instruction_ip;
    assert(current.current_block != nullptr);
    const auto &frame = active_frame(current);
    const auto &function = *frame.function_view;
    const auto &module = *function.module_view;
    const auto offset = instruction_offset(current, instruction_ip);
    const auto *next_sequential_block = current.current_block + 1;
    const auto *blocks_end = module.blocks + module.block_count;
    const auto boundary_ip =
        (next_sequential_block < blocks_end &&
         next_sequential_block->function_index == function.function_index)
            ? static_cast<code_ip_t>(next_sequential_block->head_pc - function.code_pc_offset)
            : function.code_size;
    if (offset < boundary_ip) {
      return continue_within_block(current, offset, rel);
    }
    const auto *next_block = block_or_null(current, current.current_block->next_block_index);
    if (next_block == nullptr) {
      return finish_function_boundary<false>(current, local_base, instruction_ip, rel);
    }
    const auto next_ip = static_cast<code_ip_t>(next_block->head_pc - function.code_pc_offset);
    instruction_ip = current.current_code + next_ip;
    return continue_to_block(current, next_ip, next_block, rel);
  }
}

direct_branch_status exec_br_direct(execution_context *context, const std::uint8_t *&instruction_ip,
                                    std::uint32_t *&sp, const std::uint8_t *&rel) {
  const std::uint8_t *cursor = rel + 2;
  const auto target_stack_base_words = read_u8(cursor);
  const auto result_words = read_u8(cursor);
  assert(context->current_operand_stack_base == active_frame(*context).operand_stack_base);
  restore_branch_results(context->current_operand_stack_base, sp, target_stack_base_words,
                         result_words);
  const auto *target = block_or_null(*context, context->current_block->next_block_index);
  if (target == nullptr) [[unlikely]] {
    return direct_branch_status::kFinishFunction;
  }
  const auto *next_ip = target->head_code;
  const bool backedge = next_ip <= instruction_ip;
  if (backedge) {
    ++context->loop_jump_count;
  }
  context->current_block = target;
  instruction_ip = next_ip;
  rel = target->interpreter_rel;
  if (backedge && context->loop_jump_count >= context->loop_jump_threshold) [[unlikely]] {
    return direct_branch_status::kYield;
  }
  return direct_branch_status::kContinue;
}

template <bool Direct>
bool continue_at_branch_target(execution_context &current, const std::uint8_t *&instruction_ip,
                               std::uint32_t *&local_base, const std::uint8_t *&rel,
                               code_ip_t source_ip, block_index_t target_block_index);

template <bool Direct>
bool exec_br(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
             [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto target_block_index = static_cast<block_index_t>(read_u16(rel));
  const auto target_stack_base_words = read_u8(rel);
  const auto result_words = read_u8(rel);
  branch(current, sp, target_block_index, target_stack_base_words, result_words);
  return continue_at_branch_target<Direct>(current, instruction_ip, local_base, rel, source_ip,
                                           target_block_index);
}

direct_branch_status exec_br_if_direct(execution_context *context,
                                       const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                       const std::uint8_t *&rel) {
  const std::uint8_t *cursor = rel;
  const auto width = read_u8(cursor);
  cursor += 2;
  const auto target_stack_base_words = read_u8(cursor);
  const auto result_words = read_u8(cursor);
  const std::uint32_t cond = *--sp;
  const auto *block = context->current_block;
  if (cond == 0) {
    const auto *target = block_at(*context, block->next_block_index);
    context->current_block = target;
    instruction_ip += width;
    rel = target->interpreter_rel;
    return direct_branch_status::kContinue;
  }
  assert(context->current_operand_stack_base == active_frame(*context).operand_stack_base);
  restore_branch_results(context->current_operand_stack_base, sp, target_stack_base_words,
                         result_words);
  const auto *target = block_or_null(*context, block->loops_to_block_index);
  if (target == nullptr) [[unlikely]] {
    return direct_branch_status::kFinishFunction;
  }
  const auto *next_ip = target->head_code;
  const bool backedge = next_ip <= instruction_ip;
  if (backedge) {
    ++context->loop_jump_count;
  }
  context->current_block = target;
  instruction_ip = next_ip;
  rel = target->interpreter_rel;
  if (backedge && context->loop_jump_count >= context->loop_jump_threshold) [[unlikely]] {
    return direct_branch_status::kYield;
  }
  return direct_branch_status::kContinue;
}

template <bool Direct>
bool exec_br_if(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto width = read_u8(rel);
  std::uint32_t condition = 0;
  const auto target_block_index = static_cast<block_index_t>(read_u16(rel));
  const auto target_stack_base_words = read_u8(rel);
  const auto result_words = read_u8(rel);
  pop(current, sp, condition);
  if (condition == 0) {
    const auto next_ip = source_ip + width;
    assert(current.current_block != nullptr);
    const auto &source_block = *current.current_block;
    const auto *next_block = block_at(current, source_block.next_block_index);
    assert(next_block->head_pc == active_frame(current).function_view->code_pc_offset + next_ip);
    instruction_ip = current.current_code + next_ip;
    return transfer_to_block<Direct>(current, next_ip, next_block, rel, false);
  }
  branch(current, sp, target_block_index, target_stack_base_words, result_words);
  return continue_at_branch_target<Direct>(current, instruction_ip, local_base, rel, source_ip,
                                           target_block_index);
}

template <bool Direct>
bool exec_br_table(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   const std::uint8_t *&rel) {
  return runtime_br_table<Direct>(context, instruction_ip, sp, local_base, rel);
}

direct_return_status exec_return_direct(execution_context *context,
                                        const std::uint8_t *&instruction_ip,
                                        const std::uint8_t *&rel) {
  auto &current = *context;
  auto *stack = current.call_stack;
  if (&stack->frames[stack->size - 1] == current.call_frame_base) [[unlikely]] {
    return direct_return_status::kBoundary;
  }
  const auto finished = stack->frames[stack->size - 1];
  --stack->size;
  current.local_stack_pointer = finished.local_base;
  auto &caller = stack->frames[stack->size - 1];
  current.current_local_base = caller.local_base;
  current.current_operand_stack_base = caller.operand_stack_base;
  assert(caller.function_view->module_view != nullptr &&
         current.current_module_functions == caller.function_view->module_view->functions);
  current.current_code = caller.function_view->code;
  current.current_code_size = caller.function_view->code_size;
  const auto *ret_block = finished.return_block;
  current.current_block = ret_block;
  instruction_ip = current.current_code + finished.return_ip;
  rel = ret_block != nullptr ? ret_block->interpreter_rel : nullptr;
  ++current.loop_jump_count;
  if (current.loop_jump_count >= current.loop_jump_threshold) [[unlikely]] {
    current.ip = finished.return_ip;
    current.rel = rel;
    current.runtime_flags |= kRelCursorReadyFlag | kPendingBlockHeadFlag;
    current.trap_code = 0;
    record_cps_exit(current, kBlockBoundary);
    return direct_return_status::kYield;
  }
  return direct_return_status::kContinue;
}

template <bool Direct>
bool exec_return(execution_context *context, const std::uint8_t *&instruction_ip,
                 [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                 const std::uint8_t *&rel) {
  return finish_function_boundary<Direct>(*context, local_base, instruction_ip, rel);
}

template <bool Direct>
bool exec_call(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
               std::uint32_t *&local_base, const std::uint8_t *&rel) {
  if constexpr (Direct) {
    const auto encoded_width = rel[0];
    const std::uint8_t *index_cursor = rel + 1;
    const auto function_index = static_cast<function_index_t>(read_u16(index_cursor));
    auto *stack = context->call_stack;
    assert(stack->size != 0 && stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
    assert(context->current_module_functions ==
           stack->frames[stack->size - 1].function_view->module_view->functions);
    const auto &target = context->current_module_functions[function_index];
    const auto param_words = target.param_packed_slot_count;
    const auto total_words = target.local_slot_count;
    auto *argument_base = sp - static_cast<std::ptrdiff_t>(param_words);
    if (target.is_import != 0 || stack->size >= FIREBALL_NATIVE_CALL_STACK_CAPACITY ||
        context->local_stack_pointer + total_words > context->local_stack_limit ||
        target.max_operand_stack_words >
            static_cast<std::uint32_t>(context->operand_stack_limit - argument_base)) [[unlikely]] {
      return false;
    }
    auto *callee_local_base = context->local_stack_pointer;
#pragma clang loop vectorize(disable) unroll(disable)
    for (std::uint32_t i = 0; i < param_words; ++i) {
      callee_local_base[i] = argument_base[i];
    }
    if (param_words < total_words) {
#pragma clang loop vectorize(disable) unroll(disable)
      for (std::uint32_t i = param_words; i < total_words; ++i) {
        callee_local_base[i] = 0;
      }
    }
    const auto *return_block = block_or_null(*context, context->current_block->next_block_index);
    auto &callee = stack->frames[stack->size];
    callee.function_view = &target;
    callee.local_base = callee_local_base;
    callee.operand_stack_base = argument_base;
    callee.return_ip = static_cast<code_ip_t>((instruction_ip - context->current_code) + encoded_width);
    callee.return_block = return_block;
    context->local_stack_pointer = callee_local_base + total_words;
    ++stack->size;
    context->current_code = target.code;
    context->current_code_size = target.code_size;
    const auto *entry_block = target.entry_block;
    context->current_block = entry_block;
    context->current_local_base = callee_local_base;
    context->current_operand_stack_base = argument_base;
    instruction_ip = entry_block->head_code;
    sp = argument_base;
    rel = entry_block->interpreter_rel;
    return true;
  } else {
    return runtime_call<false, false>(context, instruction_ip, sp, local_base, rel);
  }
}

template <bool Direct>
bool exec_call_indirect(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  return runtime_call<true, Direct, false>(context, instruction_ip, sp, local_base, rel);
}

bool exec_local_get_direct(execution_context *context, const std::uint8_t *&instruction_ip,
                           std::uint32_t *&sp, const std::uint8_t *&rel,
                           std::uint16_t &rpn_distance) {
  const std::uint8_t *slot_cursor = rel + 1;
  const auto packed = read_u16(slot_cursor);
  if ((packed & 0xC000u) == 0) [[likely]] {
    const auto encoded_width = rel[0];
    const auto offset = static_cast<frame_word_offset_t>(packed);
    assert(offset + 1 <= active_frame(*context).function_view->local_slot_count);
    assert(context->operand_stack_limit - sp >= 1);
    sp[0] = context->current_local_base[offset];
    instruction_ip += encoded_width;
    sp += 1;
    rel += 3;
    return true;
  }
  if ((packed & 0x4000u) != 0) {
    rpn_distance = read_u16(slot_cursor);
    return false;
  }
  const auto encoded_width = rel[0];
  const auto offset = static_cast<frame_word_offset_t>(packed & 0x3FFFu);
  assert(offset + 2 <= active_frame(*context).function_view->local_slot_count);
  assert(context->operand_stack_limit - sp >= 2);
  const auto *local_base = context->current_local_base;
  sp[0] = local_base[offset];
  sp[1] = local_base[offset + 1];
  instruction_ip += encoded_width;
  sp += 2;
  rel += 3;
  return true;
}

bool runtime_local_set_annotated(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t *local_base, frame_word_offset_t offset,
                                 operand_words_t width, bool pop_value);

bool exec_local_get(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto packed = read_u16(rel);
  if ((packed & 0x4000u) != 0) {
    (void)read_u16(rel); // RPN ext: read by expression heads only
  }
  const auto offset = static_cast<frame_word_offset_t>(packed & 0x3FFFu);
  const auto width = static_cast<operand_words_t>((packed >> 15) + 1u);
  [[maybe_unused]] const auto &function = *active_frame(current).function_view;
  assert((width == 1 || width == 2) && offset + width <= function.local_slot_count);
  assert(current.operand_stack_limit - sp >= width);
  sp[0] = local_base[offset];
  if (width == 2) {
    sp[1] = local_base[offset + 1];
  }
  sp += width;
  instruction_ip += encoded_width;
  return true;
}

bool exec_local_set(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto packed = read_u16(rel);
  if ((packed & 0x8000u) == 0) [[likely]] {
    const auto offset = static_cast<frame_word_offset_t>(packed);
    assert(offset + 1 <= active_frame(current).function_view->local_slot_count);
    assert(sp >= current.operand_stack_base + 1);
    local_base[offset] = *--sp;
    instruction_ip += encoded_width;
    return true;
  }
  const auto offset = static_cast<frame_word_offset_t>(packed & 0x3FFFu);
  if (!runtime_local_set_annotated(current, sp, local_base, offset, 2, true)) {
    return false;
  }
  instruction_ip += encoded_width;
  return true;
}

bool exec_local_tee(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto packed = read_u16(rel);
  if ((packed & 0x8000u) == 0) [[likely]] {
    const auto offset = static_cast<frame_word_offset_t>(packed);
    assert(offset + 1 <= active_frame(current).function_view->local_slot_count);
    assert(sp >= current.operand_stack_base + 1);
    local_base[offset] = sp[-1];
    instruction_ip += encoded_width;
    return true;
  }
  const auto offset = static_cast<frame_word_offset_t>(packed & 0x3FFFu);
  if (!runtime_local_set_annotated(current, sp, local_base, offset, 2, false)) {
    return false;
  }
  instruction_ip += encoded_width;
  return true;
}

template bool exec_block<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                               std::uint32_t *&, const std::uint8_t *&);
template bool exec_block<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                std::uint32_t *&, const std::uint8_t *&);
template bool exec_loop<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                              std::uint32_t *&, const std::uint8_t *&);
template bool exec_loop<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                               std::uint32_t *&, const std::uint8_t *&);
template bool exec_if<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                            std::uint32_t *&, const std::uint8_t *&);
template bool exec_if<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                             std::uint32_t *&, const std::uint8_t *&);
template bool exec_else<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                              std::uint32_t *&, const std::uint8_t *&);
template bool exec_else<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                               std::uint32_t *&, const std::uint8_t *&);
template bool exec_end<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                             std::uint32_t *&, const std::uint8_t *&);
template bool exec_end<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                              std::uint32_t *&, const std::uint8_t *&);
template bool exec_br<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                            std::uint32_t *&, const std::uint8_t *&);
template bool exec_br<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                             std::uint32_t *&, const std::uint8_t *&);
template bool exec_br_if<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                               std::uint32_t *&, const std::uint8_t *&);
template bool exec_br_if<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                std::uint32_t *&, const std::uint8_t *&);
template bool exec_br_table<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                  std::uint32_t *&, const std::uint8_t *&);
template bool exec_br_table<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                   std::uint32_t *&, const std::uint8_t *&);
template bool exec_return<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                std::uint32_t *&, const std::uint8_t *&);
template bool exec_return<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                 std::uint32_t *&, const std::uint8_t *&);
template bool exec_call<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                              std::uint32_t *&, const std::uint8_t *&);
template bool exec_call<false>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                               std::uint32_t *&, const std::uint8_t *&);
template bool exec_call_indirect<true>(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                       std::uint32_t *&, const std::uint8_t *&);
template bool exec_call_indirect<false>(execution_context *, const std::uint8_t *&,
                                        std::uint32_t *&, std::uint32_t *&, const std::uint8_t *&);

/**
 * @brief 分岐先の基本ブロックへ継続する。分岐先が関数の境界なら関数の終了を処理する。
 * @details br、br_if、br_table が共有する末尾。後方分岐は継続前にループの戻りを記録する。
 */
template <bool Direct>
bool continue_at_branch_target(execution_context &current, const std::uint8_t *&instruction_ip,
                               std::uint32_t *&local_base, const std::uint8_t *&rel,
                               code_ip_t source_ip, block_index_t target_block_index) {
  if (target_block_index == kInvalidBlockIndex) {
    return finish_function_boundary<Direct>(current, local_base, instruction_ip, rel);
  }
  const auto &frame = active_frame(current);
  const auto *target = &frame.function_view->module_view->blocks[target_block_index];
  const auto next_ip =
      static_cast<code_ip_t>(target->head_pc - frame.function_view->code_pc_offset);
  const auto backedge = record_loop_backedge(current, source_ip, next_ip);
  instruction_ip = current.current_code + next_ip;
  return transfer_to_block<Direct>(current, next_ip, target, rel, backedge);
}

bool runtime_local_set_annotated(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t *local_base, frame_word_offset_t offset,
                                 operand_words_t width, bool pop_value) {
  [[maybe_unused]] const auto &function = *active_frame(current).function_view;
  assert((width == 1 || width == 2) && offset + width <= function.local_slot_count);
  assert(sp >= current.operand_stack_base + width);
  if (width == 1) {
    local_base[offset] = sp[-1];
  } else {
    local_base[offset] = sp[-2];
    local_base[offset + 1] = sp[-1];
  }
  if (pop_value) {
    sp -= width;
  }
  return true;
}

bool runtime_global_get(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto index = static_cast<global_index_t>(read_u16(rel));

  const auto &frame = active_frame(current);
  const auto *module = frame.function_view->module_view;
  assert(module != nullptr && index < module->global_count);
  assert(module->globals != nullptr && module->global_widths != nullptr);

  const auto width = module->global_widths[index];
  assert(width == 1u || width == 2u);
  assert(current.operand_stack_limit - sp >= width);
  const auto value = module->globals[index];
  *sp++ = static_cast<std::uint32_t>(value);
  if (width == 2u) {
    *sp++ = static_cast<std::uint32_t>(value >> 32);
  }
  instruction_ip += encoded_width;
  return true;
}

bool runtime_global_set(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto index = static_cast<global_index_t>(read_u16(rel));

  const auto &frame = active_frame(current);
  const auto *module = frame.function_view->module_view;
  assert(module != nullptr && index < module->global_count);
  assert(module->globals != nullptr && module->global_widths != nullptr);

  const auto width = module->global_widths[index];
  assert(width == 1u || width == 2u);
  assert(sp >= current.operand_stack_base + width);
  auto value = static_cast<std::uint64_t>(sp[-static_cast<std::ptrdiff_t>(width)]);
  if (width == 2u) {
    value |= static_cast<std::uint64_t>(sp[-1]) << 32;
  }
  module->globals[index] = value;
  sp -= width;
  instruction_ip += encoded_width;
  return true;
}

bool runtime_drop(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  const auto width = read_u8(rel);
  assert(width == 1 || width == 2);
  assert(sp >= current.operand_stack_base + width);
  sp -= width;
  instruction_ip += 1;
  return true;
}

bool runtime_select(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                    [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  const auto width = read_u8(rel);
  assert(width == 1 || width == 2);
  assert(sp >= current.operand_stack_base + 1 + width * 2);
  const auto condition = sp[-1];
  --sp;
  if (condition == 0) {
    for (std::uint32_t word = 0; word < width; ++word) {
      sp[word - static_cast<std::ptrdiff_t>(2 * width)] =
          sp[word - static_cast<std::ptrdiff_t>(width)];
    }
  }
  sp -= width;
  instruction_ip += 1;
  return true;
}

template <bool Direct>
bool runtime_br_table(execution_context *context, const std::uint8_t *&instruction_ip,
                      std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                      [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto source_ip = instruction_offset(current, instruction_ip);
  assert(source_ip < current.current_code_size);

  constexpr std::size_t kBrTableCountBytes = sizeof(std::uint16_t);
  constexpr std::size_t kBrTableTargetBytes = 4;
  const auto *table_targets = rel + kBrTableCountBytes;
  const auto case_count = read_u16(rel);
  std::uint32_t selector = 0;
  pop(current, sp, selector);

  const auto selected_index = selector < case_count ? selector : case_count;
  const auto *selected_rel =
      table_targets + static_cast<std::size_t>(selected_index) * kBrTableTargetBytes;
  auto *selected_block_rel = selected_rel;
  const auto selected_block_index = read_u16(selected_block_rel);
  const auto selected_stack_base_words = read_u8(selected_block_rel);
  const auto selected_result_words = read_u8(selected_block_rel);
  branch(current, sp, selected_block_index, selected_stack_base_words, selected_result_words);
  return continue_at_branch_target<Direct>(current, instruction_ip, local_base, rel, source_ip,
                                           selected_block_index);
}

bool runtime_i32_const(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto width_and_flag = read_u8(rel);
  const auto flag = width_and_flag & 0xC0u;
  std::int32_t value = 0;
  if (flag == 0x00u) [[likely]] {
    value = static_cast<std::int8_t>(read_u8(rel));
  } else if (flag == 0x40u) {
    value = read_s16(rel);
  } else {
    value = read_s32(rel);
  }
  push(current, sp, static_cast<std::uint32_t>(value));
  instruction_ip += (width_and_flag & 0x3Fu);
  return true;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&, std::uint32_t &)>
bool runtime_conversion(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  std::uint32_t trap_code = 0;
  if (!Operation(current, sp, trap_code)) {
    assert(trap_code != 0);
    return trap(current, trap_code, instruction_offset(current, instruction_ip));
  }
  instruction_ip += 1;
  return true;
}

bool runtime_i64_const(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  const auto value = read_s64(rel);
  push_u64(current, sp, static_cast<std::uint64_t>(value));
  instruction_ip += encoded_width;
  return true;
}

bool runtime_f32_const(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  std::uint32_t bits = 0;
  std::memcpy(&bits, instruction_ip + 1, sizeof(bits));
  push(*context, sp, static_cast<std::uint32_t>(bits));
  instruction_ip += kF32ConstWidth;
  return true;
}

bool runtime_f64_const(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  std::uint64_t bits = 0;
  std::memcpy(&bits, instruction_ip + 1, sizeof(bits));
  push_u64(*context, sp, bits);
  instruction_ip += kF64ConstWidth;
  return true;
}

template <std::uint32_t Width> std::uint64_t sign_extend_memory_value(std::uint64_t value) {
  if constexpr (Width < sizeof(std::uint64_t)) {
    constexpr auto sign_bit = std::uint64_t{1} << (Width * 8 - 1);
    return (value ^ sign_bit) - sign_bit;
  }
  return value;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&)>
bool runtime_fc_saturating_conversion_decoded(execution_context *context, std::uint32_t *&sp) {
  auto &current = *context;
  (void)Operation(current, sp);
  return true;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&)>
bool runtime_fc_saturating_conversion(execution_context *context,
                                      const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                      [[maybe_unused]] std::uint32_t *&local_base,
                                      [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  (void)read_u8(rel);
  const auto next_ip = instruction_offset(current, instruction_ip) + encoded_width;
  (void)runtime_fc_saturating_conversion_decoded<Operation>(context, sp);
  instruction_ip = current.current_code + next_ip;
  return continue_within_block(current, next_ip, rel);
}

bool runtime_memory_manager_api_boundary(execution_context *context,
                                         const std::uint8_t *&instruction_ip,
                                         [[maybe_unused]] std::uint32_t *&sp,
                                         [[maybe_unused]] std::uint32_t *&local_base,
                                         const std::uint8_t *&rel) {
  const auto source_ip = instruction_offset(*context, instruction_ip);
  return runtime_api_boundary(*context, source_ip, rel);
}

bool runtime_memory_size(execution_context *context, const std::uint8_t *&instruction_ip,
                         std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  return runtime_memory_manager_api_boundary(context, instruction_ip, sp, local_base, rel);
}

bool runtime_memory_grow(execution_context *context, const std::uint8_t *&instruction_ip,
                         std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  return runtime_memory_manager_api_boundary(context, instruction_ip, sp, local_base, rel);
}

template <auto Operation>
bool runtime_i32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp != current.operand_stack_base);
  sp[-1] = Operation(sp[-1]);
  instruction_ip += 1;
  return true;
}
/**
 * @brief 呼び出し先の関数番号を解決する。間接呼出しの表引きに失敗した場合はtrapし、falseを返す。
 * @details 直接呼出しは命令の即値を、間接呼出しは表の要素を使う。期待する型番号は呼出し側へ返す。
 */
template <bool Indirect>
bool resolve_callee(execution_context &current, code_ip_t source_ip, std::uint32_t *sp,
                    const fireball_wasm_module_execution_view_native &module,
                    const std::uint8_t *&rel, function_index_t &function_index,
                    type_index_t &expected_type_index) {
  if constexpr (Indirect) {
    expected_type_index = static_cast<type_index_t>(read_u16(rel));
    // The loader requires a table for CALL_INDIRECT and accepts only table index zero.
    constexpr std::uint32_t kTableIndex = 0;
    assert(kTableIndex < module.table_count && module.tables != nullptr);
    const auto &table = module.tables[kTableIndex];
    assert(sp != current.operand_stack_base);
    const auto table_slot = sp[-1];
    if (table_slot >= table.size || table.function_indices == nullptr) {
      return trap(current, kTrapTableIndexOutOfBounds, source_ip);
    }
    const auto table_function_index = table.function_indices[table_slot];
    if (table_function_index == FIREBALL_INVALID_BLOCK_INDEX) {
      return trap(current, kTrapTableSlotUninitialized, source_ip);
    }
    assert(table_function_index < module.function_count);
    function_index = static_cast<function_index_t>(table_function_index);
  } else {
    function_index = static_cast<function_index_t>(read_u16(rel));
  }
  return true;
}

/**
 * @brief 間接呼出しの期待する型と呼出し先の型を比較する。不一致はtrapし、falseを返す。
 * @details 型番号が一致する場合は署名を比較しない。一致しない場合は引数と結果の並びを比較する。
 */
bool check_indirect_signature(execution_context &current, code_ip_t source_ip,
                              const fireball_wasm_module_execution_view_native &module,
                              type_index_t expected_type_index, type_index_t actual_type_index) {
  assert(expected_type_index < module.type_count && actual_type_index < module.type_count);
  assert(module.types != nullptr && module.signature_bytes != nullptr);
  if (expected_type_index == actual_type_index) {
    return true;
  }
  const auto &expected = module.types[expected_type_index];
  const auto &actual = module.types[actual_type_index];
  if (expected.param_count != actual.param_count || expected.result_count != actual.result_count ||
      std::memcmp(module.signature_bytes + expected.param_offset,
                  module.signature_bytes + actual.param_offset, expected.param_count) != 0 ||
      std::memcmp(module.signature_bytes + expected.result_offset,
                  module.signature_bytes + actual.result_offset, expected.result_count) != 0) {
    return trap(current, kTrapIndirectCallTypeMismatch, source_ip);
  }
  return true;
}

/**
 * @brief 定義済みの呼出し先の呼び出しフレームを積み、その入口へ進む。
 * @pre 呼出し先の局所変数領域と呼び出し階層の容量は、呼出し側で検査済みである。
 * @details 引数は呼出し側のオペランドスタック末尾から局所変数領域へ複写する。
 */
template <bool DirectCps, bool JitEntry>
bool push_call_frame(execution_context &current, const std::uint8_t *&instruction_ip,
                     std::uint32_t *&sp, std::uint32_t *&local_stack, const std::uint8_t *&rel,
                     const fireball_wasm_function_execution_view_native &target,
                     std::uint32_t *argument_base, code_ip_t return_ip,
                     block_index_t return_block_index) {
  auto *callee_local_base = current.local_stack_pointer;
  const auto local_end = callee_local_base + target.local_slot_count;
  for (frame_word_offset_t index = target.param_packed_slot_count;
       callee_local_base + index < local_end; ++index) {
    callee_local_base[index] = 0;
  }

  std::memcpy(callee_local_base, argument_base,
              target.param_packed_slot_count * sizeof(*callee_local_base));

  auto &callee = current.call_stack->frames[current.call_stack->size];
  callee.function_view = &target;
  callee.local_base = callee_local_base;
  callee.operand_stack_base = argument_base;
  callee.return_ip = return_ip;
  callee.boundary_next_pc = kSentinel;
  callee.boundary_loops_to = kSentinel;
  callee.return_block = return_block_index < target.module_view->block_count
                            ? &target.module_view->blocks[return_block_index]
                            : nullptr;

  sp = argument_base;
  current.local_stack_pointer = local_end;
  ++current.call_stack->size;
  current.current_code = target.code;
  current.current_code_size = target.code_size;
  assert(target.entry_block != nullptr);
  current.current_block = target.entry_block;
  instruction_ip = current.current_code;
  local_stack = callee_local_base;
  current.current_local_base = local_stack;
  current.current_operand_stack_base = argument_base;
  current.current_module_functions = target.module_view != nullptr ? target.module_view->functions : nullptr;
  current.current_module_blocks = target.module_view != nullptr ? target.module_view->blocks : nullptr;
  if constexpr (DirectCps) {
    // With a JIT connected, the callee entry is a block transfer: its record decides whether the
    // chain continues, by the same rule as continue_to_block. Without a JIT the records are never
    // read (jit_abi.md: only a JIT-connected dispatch reads them), so the chain continues.
    if constexpr (JitEntry) {
      if (block_record_needs_judgment(target.entry_block->jit_cache_reference)) {
        return block_boundary(current, 0, target.entry_block, rel);
      }
    }
    rel = target.entry_block->interpreter_rel;
    return true;
  } else {
    return block_boundary(current, 0, target.entry_block, rel);
  }
}

template <bool DirectCps, bool JitEntry>
[[gnu::noinline]] bool
handle_import_call(execution_context &current, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, const std::uint8_t *&rel,
                   const fireball_wasm_module_execution_view_native &module,
                   const fireball_wasm_function_execution_view_native &target, code_ip_t source_ip,
                   code_ip_t return_ip, block_index_t return_block_index) {
#if defined(FB_BENCH_WASI_STUB)
  if (target.param_packed_slot_count == 4 && return_block_index < module.block_count &&
      bench_wasi_fd_write_stub(current, sp)) {
    instruction_ip = current.current_code + return_ip;
    const auto *ret_block = &module.blocks[return_block_index];
    if constexpr (DirectCps) {
      set_block_cursor(current, return_ip, ret_block, rel);
      return true;
    }
    return block_boundary(current, return_ip, ret_block, rel);
  }
#endif
  (void)instruction_ip;
  (void)sp;
  (void)target;
  (void)return_ip;
  current.current_block =
      return_block_index < module.block_count ? &module.blocks[return_block_index] : nullptr;
  return runtime_api_boundary(current, source_ip, rel);
}

template <bool Indirect, bool DirectCps, bool JitEntry>
bool runtime_call(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, std::uint32_t *&local_stack, const std::uint8_t *&rel) {
  auto &current = *context;
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto encoded_width = read_u8(rel);
  const auto &caller = active_frame(current);
  assert(caller.function_view->module_view != nullptr);
  const auto &module = *caller.function_view->module_view;

  function_index_t function_index = 0;
  type_index_t expected_type_index = 0;
  if (!resolve_callee<Indirect>(current, source_ip, sp, module, rel, function_index,
                                expected_type_index)) [[unlikely]] {
    return false;
  }

  const auto &target = module.functions[function_index];
  const auto return_ip = source_ip + encoded_width;
  block_index_t return_block_index = kInvalidBlockIndex;
  if constexpr (JitEntry) {
    if (return_ip < caller.function_view->code_size) {
      const auto return_pc = caller.function_view->code_pc_offset + return_ip;
      const auto *begin = module.blocks;
      const auto *end = begin + module.block_count;
      const auto *it = std::lower_bound(begin, end, return_pc,
                                        [](const fireball_wasm_block_execution_view_native &b,
                                           wasm_pc_t pc) { return b.head_pc < pc; });
      if (it != end && it->head_pc == return_pc) {
        return_block_index = static_cast<block_index_t>(it - begin);
      }
    }
  } else {
    assert(current.current_block != nullptr);
    return_block_index = current.current_block->next_block_index;
  }
  // Imports cross the host-call boundary; defined guest functions stay in this
  // native dispatcher and never return to Python opcode handling.
  if (target.is_import != 0) [[unlikely]] {
    return handle_import_call<DirectCps, JitEntry>(current, instruction_ip, sp, rel, module, target,
                                                   source_ip, return_ip, return_block_index);
  }
  // Imported calls are checked once by the host-call boundary. Defined
  // calls validate only the selected target before entering its body.
  if constexpr (Indirect) {
    if (!check_indirect_signature(current, source_ip, module, expected_type_index,
                                  target.type_index)) [[unlikely]] {
      return false;
    }
  }
  if (current.call_stack->size >= FIREBALL_NATIVE_CALL_STACK_CAPACITY) [[unlikely]] {
    return trap(current, kTrapCallStackCapacity, source_ip);
  }
  if (current.local_stack_pointer + target.local_slot_count > current.local_stack_limit)
      [[unlikely]] {
    return trap(current, kTrapLocalStackCapacity, source_ip);
  }

  const auto argument_words =
      static_cast<operand_words_t>(target.param_packed_slot_count + (Indirect ? 1u : 0u));
  assert(sp >= current.operand_stack_base + argument_words);
  auto *argument_base = sp - static_cast<std::ptrdiff_t>(argument_words);
  if (target.max_operand_stack_words >
      static_cast<std::uint32_t>(current.operand_stack_limit - argument_base)) [[unlikely]] {
    return trap(current, kTrapOperandStackCapacity, source_ip);
  }

  return push_call_frame<DirectCps, JitEntry>(current, instruction_ip, sp, local_stack, rel, target,
                                              argument_base, return_ip, return_block_index);
}
template <auto Operation>
bool runtime_i32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 2);
  const auto result = Operation(sp[-2], sp[-1]);
  --sp;
  sp[-1] = result;
  instruction_ip += 1;
  return true;
}
template <auto Operation>
bool runtime_i32_checked_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                                std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                                [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  assert(sp >= current.operand_stack_base + 2);
  std::uint32_t result = 0;
  std::uint32_t trap_code = 0;
  if (!Operation(sp[-2], sp[-1], result, trap_code)) {
    return trap(current, trap_code, instruction_offset(current, instruction_ip));
  }
  --sp;
  sp[-1] = result;
  instruction_ip += 1;
  return true;
}
template <auto Operation, bool ResultIsBool>
bool runtime_i64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 4);
  const auto lhs = combine_u64(sp[-4], sp[-3]);
  const auto rhs = combine_u64(sp[-2], sp[-1]);
  const auto result = Operation(lhs, rhs);
  replace_u64_operands<ResultIsBool>(sp, result, 4);
  instruction_ip += 1;
  return true;
}
template <auto Operation, bool ResultIsBool>
bool runtime_i64_checked_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                                std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                                [[maybe_unused]] const std::uint8_t *&rel) {
  auto &current = *context;
  assert(sp >= current.operand_stack_base + 4);
  const auto lhs = combine_u64(sp[-4], sp[-3]);
  const auto rhs = combine_u64(sp[-2], sp[-1]);
  std::uint64_t result = 0;
  std::uint32_t trap_code = 0;
  if (!Operation(lhs, rhs, result, trap_code)) {
    return trap(current, trap_code, instruction_offset(current, instruction_ip));
  }
  replace_u64_operands<ResultIsBool>(sp, result, 4);
  instruction_ip += 1;
  return true;
}
template <auto Operation, bool ResultIsBool>
bool runtime_i64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 2);
  const auto value = combine_u64(sp[-2], sp[-1]);
  const auto result = Operation(value);
  replace_u64_operands<ResultIsBool>(sp, result, 2);
  instruction_ip += 1;
  return true;
}
template <auto Operation, bool ResultIsBool>
bool runtime_f32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 2);
  const auto result = Operation(f32_from_bits(sp[-2]), f32_from_bits(sp[-1]));
  --sp;
  if constexpr (ResultIsBool) {
    sp[-1] = static_cast<std::uint32_t>(result);
  } else {
    sp[-1] = f32_to_bits(result);
  }
  instruction_ip += 1;
  return true;
}
template <auto Operation, bool ResultIsBool>
bool runtime_f64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                        std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                        [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 4);
  const auto lhs = f64_from_bits(combine_u64(sp[-4], sp[-3]));
  const auto rhs = f64_from_bits(combine_u64(sp[-2], sp[-1]));
  const auto result = Operation(lhs, rhs);
  if constexpr (ResultIsBool) {
    replace_u64_operands<true>(sp, static_cast<std::uint32_t>(result), 4);
  } else {
    replace_u64_operands<false>(sp, f64_to_bits(result), 4);
  }
  instruction_ip += 1;
  return true;
}
template <auto Operation>
bool runtime_f32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp != current.operand_stack_base);
  sp[-1] = f32_to_bits(Operation(f32_from_bits(sp[-1])));
  instruction_ip += 1;
  return true;
}
template <auto Operation>
bool runtime_f64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp >= current.operand_stack_base + 2);
  const auto value = f64_from_bits(combine_u64(sp[-2], sp[-1]));
  replace_u64_operands<false>(sp, f64_to_bits(Operation(value)), 2);
  instruction_ip += 1;
  return true;
}
template <std::uint32_t Width, std::uint32_t ResultWords, bool Signed>
bool runtime_memory_load_decoded(execution_context *context, std::uint32_t *&sp,
                                 [[maybe_unused]] std::uint32_t *&local_base,
                                 const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                                 code_ip_t next_pc, std::uint32_t offset, const std::uint8_t *rel) {
  auto &current = *context;
  assert(sp != current.operand_stack_base);

  const auto address = sp[-1];
  if ((address & kLinearAddressHighBit) != 0) {
    return runtime_api_boundary(current, source_ip, rel);
  }
  const auto effective_address = static_cast<std::uint64_t>(address) + offset;
  if (!linear_memory_range_is_valid(current, effective_address, Width)) {
    return trap(current, kTrapMemoryOutOfBounds, instruction_offset(current, instruction_ip));
  }
  if (current.linear_memory_host_base == nullptr) {
    return runtime_api_boundary(current, source_ip, rel);
  }

  assert(current.operand_stack_limit - (sp - 1) >= static_cast<std::ptrdiff_t>(ResultWords));
  std::uint64_t value = 0;
  for (std::uint32_t byte = 0; byte < Width; ++byte) {
    value |= static_cast<std::uint64_t>(current.linear_memory_host_base[effective_address + byte])
             << (byte * 8);
  }
  if constexpr (Signed) {
    value = sign_extend_memory_value<Width>(value);
  }

  if constexpr (ResultWords == 2) {
    sp[-1] = static_cast<std::uint32_t>(value);
    *sp++ = static_cast<std::uint32_t>(value >> 32);
  } else {
    sp[-1] = static_cast<std::uint32_t>(value);
  }
  instruction_ip = current.current_code + next_pc;
  return true;
}
inline std::uint32_t read_memarg_annotation(const std::uint8_t *&rel,
                                            std::uint8_t &encoded_width) {
  const auto width_and_flag = read_u8(rel);
  encoded_width = static_cast<std::uint8_t>(width_and_flag & 0x3Fu);
  const auto flag = width_and_flag & 0xC0u;
  if (flag == 0x00u) [[likely]] {
    return 0;
  }
  if (flag == 0x40u) {
    return read_u16(rel);
  }
  return read_u32(rel);
}

template <std::uint32_t Width, std::uint32_t ResultWords, bool Signed>
bool runtime_memory_load(execution_context *context, const std::uint8_t *&instruction_ip,
                         std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
  auto &current = *context;
  std::uint8_t encoded_width = 0;
  const auto offset = read_memarg_annotation(rel, encoded_width);
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto next_ip = source_ip + encoded_width;
  return runtime_memory_load_decoded<Width, ResultWords, Signed>(
      context, sp, local_base, instruction_ip, source_ip, next_ip, offset, rel);
}
template <std::uint32_t Width, std::uint32_t ValueWords>
bool runtime_memory_store_decoded(execution_context *context, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t *&local_base,
                                  const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                                  code_ip_t next_pc, std::uint32_t offset,
                                  const std::uint8_t *rel) {
  auto &current = *context;
  assert(sp >= current.operand_stack_base + ValueWords + 1);

  auto *address_stack_pointer = sp - ValueWords - 1;
  const auto address = sp[-static_cast<std::ptrdiff_t>(ValueWords + 1)];
  if ((address & kLinearAddressHighBit) != 0) {
    return runtime_api_boundary(current, source_ip, rel);
  }
  const auto effective_address = static_cast<std::uint64_t>(address) + offset;
  if (!linear_memory_range_is_valid(current, effective_address, Width)) {
    return trap(current, kTrapMemoryOutOfBounds, instruction_offset(current, instruction_ip));
  }
  if (current.linear_memory_host_base == nullptr) {
    return runtime_api_boundary(current, source_ip, rel);
  }

  std::uint64_t value = sp[-static_cast<std::ptrdiff_t>(ValueWords)];
  if constexpr (ValueWords == 2) {
    value |= static_cast<std::uint64_t>(sp[-1]) << 32;
  }
  for (std::uint32_t byte = 0; byte < Width; ++byte) {
    current.linear_memory_host_base[effective_address + byte] =
        static_cast<std::uint8_t>(value >> (byte * 8));
  }
  sp = address_stack_pointer;
  instruction_ip = current.current_code + next_pc;
  return true;
}
template <std::uint32_t Width, std::uint32_t ValueWords>
bool runtime_memory_store(execution_context *context, const std::uint8_t *&instruction_ip,
                          std::uint32_t *&sp, std::uint32_t *&local_base,
                          const std::uint8_t *&rel) {
  auto &current = *context;
  std::uint8_t encoded_width = 0;
  const auto offset = read_memarg_annotation(rel, encoded_width);
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto next_ip = source_ip + encoded_width;
  return runtime_memory_store_decoded<Width, ValueWords>(context, sp, local_base, instruction_ip,
                                                         source_ip, next_ip, offset, rel);
}
bool runtime_fc_memory_copy_decoded(execution_context *context, std::uint32_t *&sp,
                                    const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                                    code_ip_t next_pc, const std::uint8_t *rel) {
  auto &current = *context;
  assert(sp >= current.operand_stack_base + 3);

  auto *destination_stack_pointer = sp - 3;
  const auto destination = sp[-3];
  const auto source = sp[-2];
  const auto length = sp[-1];
  if (((destination | source) & kLinearAddressHighBit) != 0) {
    return runtime_api_boundary(current, source_ip, rel);
  }
  if (!linear_memory_range_is_valid(current, destination, length) ||
      !linear_memory_range_is_valid(current, source, length)) {
    return trap(current, kTrapMemoryOutOfBounds, instruction_offset(current, instruction_ip));
  }
  if (length != 0) {
    if (current.linear_memory_host_base == nullptr) {
      return runtime_api_boundary(current, source_ip, rel);
    }
    auto *memory = current.linear_memory_host_base;
    std::memmove(memory + destination, memory + source, length);
  }
  sp = destination_stack_pointer;
  instruction_ip = current.current_code + next_pc;
  return true;
}

bool runtime_fc_memory_copy(execution_context *context, const std::uint8_t *&instruction_ip,
                            std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                            const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  [[maybe_unused]] const auto subopcode = read_u8(rel);
  assert(subopcode == kFcMemoryCopySubopcode);
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto next_ip = source_ip + encoded_width;
  if (!runtime_fc_memory_copy_decoded(context, sp, instruction_ip, source_ip, next_ip, rel)) {
    return false;
  }
  return continue_within_block(current, next_ip, rel);
}

bool runtime_fc_memory_fill_decoded(execution_context *context, std::uint32_t *&sp,
                                    const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                                    code_ip_t next_pc, const std::uint8_t *rel) {
  auto &current = *context;
  assert(sp >= current.operand_stack_base + 3);

  auto *destination_stack_pointer = sp - 3;
  const auto destination = sp[-3];
  const auto value = static_cast<std::uint8_t>(sp[-2]);
  const auto length = sp[-1];
  if (!linear_memory_range_is_valid(current, destination, length)) {
    return trap(current, kTrapMemoryOutOfBounds, instruction_offset(current, instruction_ip));
  }
  if (length != 0) {
    if (current.linear_memory_host_base == nullptr) {
      return runtime_api_boundary(current, source_ip, rel);
    }
    std::memset(current.linear_memory_host_base + destination, value, length);
  }
  sp = destination_stack_pointer;
  instruction_ip = current.current_code + next_pc;
  return true;
}

bool runtime_fc_memory_fill(execution_context *context, const std::uint8_t *&instruction_ip,
                            std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                            const std::uint8_t *&rel) {
  auto &current = *context;
  const auto encoded_width = read_u8(rel);
  [[maybe_unused]] const auto subopcode = read_u8(rel);
  assert(subopcode == kFcMemoryFillSubopcode);
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto next_ip = source_ip + encoded_width;
  if (!runtime_fc_memory_fill_decoded(context, sp, instruction_ip, source_ip, next_ip, rel)) {
    return false;
  }
  return continue_within_block(current, next_ip, rel);
}

#define FIREBALL_INSTANTIATE_RUNTIME(...)                                                          \
  template bool __VA_ARGS__(execution_context *, const std::uint8_t *&, std::uint32_t *&,          \
                            std::uint32_t *&, const std::uint8_t *&);

FIREBALL_INSTANTIATE_RUNTIME(runtime_call<false, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_call<true, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_call<false, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_call<true, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_call<false, true, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_call<true, true, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f32_convert_i32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f32_convert_i32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f32_convert_i64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f32_convert_i64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f32_demote_f64>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f64_convert_i32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f64_convert_i32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f64_convert_i64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f64_convert_i64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_f64_promote_f32>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i32_trunc_f32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i32_trunc_f32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i32_trunc_f64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i32_trunc_f64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i32_wrap_i64>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_extend_i32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_extend_i32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_trunc_f32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_trunc_f32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_trunc_f64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_i64_trunc_f64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_conversion<conversion_identity>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<&opcode_float_copysign<float>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<&opcode_float_div<float>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<&opcode_float_max<float>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<&opcode_float_min<float>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::greater<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::greater_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::less<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::less_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::minus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::multiplies<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::not_equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_binary<std::plus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_abs<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_ceil<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_floor<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_nearest<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_neg<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_sqrt<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f32_unary<&opcode_float_trunc<float>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<&opcode_float_copysign<double>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<&opcode_float_div<double>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<&opcode_float_max<double>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<&opcode_float_min<double>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::greater<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::greater_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::less<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::less_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::minus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::multiplies<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::not_equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_binary<std::plus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_abs<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_ceil<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_floor<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_nearest<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_neg<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_sqrt<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_f64_unary<&opcode_float_trunc<double>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_s>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_u>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_rotate_left<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_rotate_right<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_shift_left<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_shift_right_signed<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_shift_right_unsigned<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_signed_ge<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_signed_gt<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_signed_le<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<&opcode_signed_lt<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::bit_and<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::bit_or<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::bit_xor<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::equal_to<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::greater<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::greater_equal<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::less<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::less_equal<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::minus<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::multiplies<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::not_equal_to<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_binary<std::plus<>{}>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_checked_binary<&opcode_div_signed<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_checked_binary<&opcode_div_unsigned<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_checked_binary<&opcode_rem_signed<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_checked_binary<&opcode_rem_unsigned<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_clz<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_ctz<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_eqz<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_extend16_signed<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_extend8_signed<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i32_unary<&opcode_popcount<std::uint32_t>>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_rotate_left<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_rotate_right<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_shift_left<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_shift_right_signed<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_shift_right_unsigned<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_signed_ge<std::uint64_t>, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_signed_gt<std::uint64_t>, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_signed_le<std::uint64_t>, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<&opcode_signed_lt<std::uint64_t>, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::bit_and<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::bit_or<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::bit_xor<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::greater<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::greater_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::less<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::less_equal<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::minus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::multiplies<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::not_equal_to<>{}, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_binary<std::plus<>{}, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_checked_binary<&opcode_div_signed<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_checked_binary<&opcode_div_unsigned<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_checked_binary<&opcode_rem_signed<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_checked_binary<&opcode_rem_unsigned<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_clz<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_ctz<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_eqz<std::uint64_t>, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_extend16_signed<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_extend32_signed, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_extend8_signed<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_i64_unary<&opcode_popcount<std::uint64_t>, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<1, 1, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<1, 1, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<1, 2, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<1, 2, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<2, 1, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<2, 1, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<2, 2, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<2, 2, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<4, 1, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<4, 2, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<4, 2, true>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_load<8, 2, false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<1, 1>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<1, 2>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<2, 1>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<2, 2>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<4, 1>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<4, 2>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_memory_store<8, 2>)
template bool runtime_memory_load_decoded<4, 1, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<8, 2, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<1, 1, true>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<1, 1, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<2, 1, true>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<2, 1, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<1, 2, true>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<1, 2, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<2, 2, true>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<2, 2, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<4, 2, true>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_load_decoded<4, 2, false>(
    execution_context *context, std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
    const std::uint8_t *&instruction_ip, code_ip_t source_ip, code_ip_t next_pc,
    std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<4, 1>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<8, 2>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<1, 1>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<2, 1>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<1, 2>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<2, 2>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool runtime_memory_store_decoded<4, 2>(execution_context *context, std::uint32_t *&sp,
                                                 [[maybe_unused]] std::uint32_t *&local_base,
                                                 const std::uint8_t *&instruction_ip,
                                                 code_ip_t source_ip, code_ip_t next_pc,
                                                 std::uint32_t offset, const std::uint8_t *rel);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i32_trunc_sat_f32_s>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i32_trunc_sat_f32_u>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i32_trunc_sat_f64_s>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i32_trunc_sat_f64_u>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i64_trunc_sat_f32_s>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i64_trunc_sat_f32_u>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i64_trunc_sat_f64_s>(execution_context *context,
                                                                         std::uint32_t *&sp);
template bool
runtime_fc_saturating_conversion_decoded<conversion_i64_trunc_sat_f64_u>(execution_context *context,
                                                                         std::uint32_t *&sp);
FIREBALL_INSTANTIATE_RUNTIME(runtime_br_table<false>)
FIREBALL_INSTANTIATE_RUNTIME(runtime_br_table<true>)

// The RPN element thread calls these operations directly (native_rpn_interpreter.cxx), so the
// 32-bit instances have out-of-line definitions in this translation unit.
template bool opcode_div_signed<std::uint32_t>(std::uint32_t, std::uint32_t, std::uint32_t &,
                                               std::uint32_t &);
template bool opcode_div_unsigned<std::uint32_t>(std::uint32_t, std::uint32_t, std::uint32_t &,
                                                 std::uint32_t &);
template bool opcode_rem_signed<std::uint32_t>(std::uint32_t, std::uint32_t, std::uint32_t &,
                                               std::uint32_t &);
template bool opcode_rem_unsigned<std::uint32_t>(std::uint32_t, std::uint32_t, std::uint32_t &,
                                                 std::uint32_t &);
template std::uint32_t opcode_shift_left<std::uint32_t>(std::uint32_t, std::uint32_t);
template std::uint32_t opcode_shift_right_signed<std::uint32_t>(std::uint32_t, std::uint32_t);
template std::uint32_t opcode_shift_right_unsigned<std::uint32_t>(std::uint32_t, std::uint32_t);
template std::uint32_t opcode_rotate_left<std::uint32_t>(std::uint32_t, std::uint32_t);
template std::uint32_t opcode_rotate_right<std::uint32_t>(std::uint32_t, std::uint32_t);
template bool opcode_signed_lt<std::uint32_t>(std::uint32_t, std::uint32_t);
template bool opcode_signed_gt<std::uint32_t>(std::uint32_t, std::uint32_t);
template bool opcode_signed_le<std::uint32_t>(std::uint32_t, std::uint32_t);
template bool opcode_signed_ge<std::uint32_t>(std::uint32_t, std::uint32_t);
template bool opcode_eqz<std::uint32_t>(std::uint32_t);
template std::uint32_t opcode_clz<std::uint32_t>(std::uint32_t);
template std::uint32_t opcode_ctz<std::uint32_t>(std::uint32_t);
template std::uint32_t opcode_popcount<std::uint32_t>(std::uint32_t);

// 1-to-1 per-instruction Runtime APIs.

#define FIREBALL_DEFINE_EXEC(NAME, ...)                                                            \
  bool NAME(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,   \
            std::uint32_t *&local_base, const std::uint8_t *&rel) {                                \
    return __VA_ARGS__(context, instruction_ip, sp, local_base, rel);                              \
  }

FIREBALL_DEFINE_EXEC(exec_i32_load, runtime_memory_load<4, 1, false>)
FIREBALL_DEFINE_EXEC(exec_i64_load, runtime_memory_load<8, 2, false>)
FIREBALL_DEFINE_EXEC(exec_f32_load, runtime_memory_load<4, 1, false>)
FIREBALL_DEFINE_EXEC(exec_f64_load, runtime_memory_load<8, 2, false>)
FIREBALL_DEFINE_EXEC(exec_i32_load8_s, runtime_memory_load<1, 1, true>)
FIREBALL_DEFINE_EXEC(exec_i32_load8_u, runtime_memory_load<1, 1, false>)
FIREBALL_DEFINE_EXEC(exec_i32_load16_s, runtime_memory_load<2, 1, true>)
FIREBALL_DEFINE_EXEC(exec_i32_load16_u, runtime_memory_load<2, 1, false>)
FIREBALL_DEFINE_EXEC(exec_i64_load8_s, runtime_memory_load<1, 2, true>)
FIREBALL_DEFINE_EXEC(exec_i64_load8_u, runtime_memory_load<1, 2, false>)
FIREBALL_DEFINE_EXEC(exec_i64_load16_s, runtime_memory_load<2, 2, true>)
FIREBALL_DEFINE_EXEC(exec_i64_load16_u, runtime_memory_load<2, 2, false>)
FIREBALL_DEFINE_EXEC(exec_i64_load32_s, runtime_memory_load<4, 2, true>)
FIREBALL_DEFINE_EXEC(exec_i64_load32_u, runtime_memory_load<4, 2, false>)
FIREBALL_DEFINE_EXEC(exec_i32_store, runtime_memory_store<4, 1>)
FIREBALL_DEFINE_EXEC(exec_i64_store, runtime_memory_store<8, 2>)
FIREBALL_DEFINE_EXEC(exec_f32_store, runtime_memory_store<4, 1>)
FIREBALL_DEFINE_EXEC(exec_f64_store, runtime_memory_store<8, 2>)
FIREBALL_DEFINE_EXEC(exec_i32_store8, runtime_memory_store<1, 1>)
FIREBALL_DEFINE_EXEC(exec_i32_store16, runtime_memory_store<2, 1>)
FIREBALL_DEFINE_EXEC(exec_i64_store8, runtime_memory_store<1, 2>)
FIREBALL_DEFINE_EXEC(exec_i64_store16, runtime_memory_store<2, 2>)
FIREBALL_DEFINE_EXEC(exec_i64_store32, runtime_memory_store<4, 2>)
FIREBALL_DEFINE_EXEC(exec_i32_eqz, runtime_i32_unary<&opcode_eqz<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_eq, runtime_i32_binary<std::equal_to<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_ne, runtime_i32_binary<std::not_equal_to<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_lt_s, runtime_i32_binary<&opcode_signed_lt<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_lt_u, runtime_i32_binary<std::less<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_gt_s, runtime_i32_binary<&opcode_signed_gt<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_gt_u, runtime_i32_binary<std::greater<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_le_s, runtime_i32_binary<&opcode_signed_le<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_le_u, runtime_i32_binary<std::less_equal<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_ge_s, runtime_i32_binary<&opcode_signed_ge<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_ge_u, runtime_i32_binary<std::greater_equal<>{}>)
FIREBALL_DEFINE_EXEC(exec_i64_eqz, runtime_i64_unary<&opcode_eqz<std::uint64_t>, true>)
FIREBALL_DEFINE_EXEC(exec_i64_eq, runtime_i64_binary<std::equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i64_ne, runtime_i64_binary<std::not_equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i64_lt_s, runtime_i64_binary<&opcode_signed_lt<std::uint64_t>, true>)
FIREBALL_DEFINE_EXEC(exec_i64_lt_u, runtime_i64_binary<std::less<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i64_gt_s, runtime_i64_binary<&opcode_signed_gt<std::uint64_t>, true>)
FIREBALL_DEFINE_EXEC(exec_i64_gt_u, runtime_i64_binary<std::greater<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i64_le_s, runtime_i64_binary<&opcode_signed_le<std::uint64_t>, true>)
FIREBALL_DEFINE_EXEC(exec_i64_le_u, runtime_i64_binary<std::less_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i64_ge_s, runtime_i64_binary<&opcode_signed_ge<std::uint64_t>, true>)
FIREBALL_DEFINE_EXEC(exec_i64_ge_u, runtime_i64_binary<std::greater_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_eq, runtime_f32_binary<std::equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_ne, runtime_f32_binary<std::not_equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_lt, runtime_f32_binary<std::less<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_gt, runtime_f32_binary<std::greater<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_le, runtime_f32_binary<std::less_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f32_ge, runtime_f32_binary<std::greater_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_eq, runtime_f64_binary<std::equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_ne, runtime_f64_binary<std::not_equal_to<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_lt, runtime_f64_binary<std::less<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_gt, runtime_f64_binary<std::greater<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_le, runtime_f64_binary<std::less_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_f64_ge, runtime_f64_binary<std::greater_equal<>{}, true>)
FIREBALL_DEFINE_EXEC(exec_i32_clz, runtime_i32_unary<&opcode_clz<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_ctz, runtime_i32_unary<&opcode_ctz<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_popcnt, runtime_i32_unary<&opcode_popcount<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_add, runtime_i32_binary<std::plus<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_sub, runtime_i32_binary<std::minus<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_mul, runtime_i32_binary<std::multiplies<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_div_s, runtime_i32_checked_binary<&opcode_div_signed<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_div_u,
                     runtime_i32_checked_binary<&opcode_div_unsigned<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_rem_s, runtime_i32_checked_binary<&opcode_rem_signed<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_rem_u,
                     runtime_i32_checked_binary<&opcode_rem_unsigned<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_and, runtime_i32_binary<std::bit_and<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_or, runtime_i32_binary<std::bit_or<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_xor, runtime_i32_binary<std::bit_xor<>{}>)
FIREBALL_DEFINE_EXEC(exec_i32_shl, runtime_i32_binary<&opcode_shift_left<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_shr_s, runtime_i32_binary<&opcode_shift_right_signed<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_shr_u,
                     runtime_i32_binary<&opcode_shift_right_unsigned<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_rotl, runtime_i32_binary<&opcode_rotate_left<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_rotr, runtime_i32_binary<&opcode_rotate_right<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i64_clz, runtime_i64_unary<&opcode_clz<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_ctz, runtime_i64_unary<&opcode_ctz<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_popcnt, runtime_i64_unary<&opcode_popcount<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_add, runtime_i64_binary<std::plus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_sub, runtime_i64_binary<std::minus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_mul, runtime_i64_binary<std::multiplies<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_div_s,
                     runtime_i64_checked_binary<&opcode_div_signed<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_div_u,
                     runtime_i64_checked_binary<&opcode_div_unsigned<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_rem_s,
                     runtime_i64_checked_binary<&opcode_rem_signed<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_rem_u,
                     runtime_i64_checked_binary<&opcode_rem_unsigned<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_and, runtime_i64_binary<std::bit_and<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_or, runtime_i64_binary<std::bit_or<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_xor, runtime_i64_binary<std::bit_xor<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_i64_shl, runtime_i64_binary<&opcode_shift_left<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_shr_s,
                     runtime_i64_binary<&opcode_shift_right_signed<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_shr_u,
                     runtime_i64_binary<&opcode_shift_right_unsigned<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_rotl, runtime_i64_binary<&opcode_rotate_left<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_rotr, runtime_i64_binary<&opcode_rotate_right<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_f32_abs, runtime_f32_unary<&opcode_float_abs<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_neg, runtime_f32_unary<&opcode_float_neg<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_ceil, runtime_f32_unary<&opcode_float_ceil<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_floor, runtime_f32_unary<&opcode_float_floor<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_trunc, runtime_f32_unary<&opcode_float_trunc<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_nearest, runtime_f32_unary<&opcode_float_nearest<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_sqrt, runtime_f32_unary<&opcode_float_sqrt<float>>)
FIREBALL_DEFINE_EXEC(exec_f32_add, runtime_f32_binary<std::plus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f32_sub, runtime_f32_binary<std::minus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f32_mul, runtime_f32_binary<std::multiplies<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f32_div, runtime_f32_binary<&opcode_float_div<float>, false>)
FIREBALL_DEFINE_EXEC(exec_f32_min, runtime_f32_binary<&opcode_float_min<float>, false>)
FIREBALL_DEFINE_EXEC(exec_f32_max, runtime_f32_binary<&opcode_float_max<float>, false>)
FIREBALL_DEFINE_EXEC(exec_f32_copysign, runtime_f32_binary<&opcode_float_copysign<float>, false>)
FIREBALL_DEFINE_EXEC(exec_f64_abs, runtime_f64_unary<&opcode_float_abs<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_neg, runtime_f64_unary<&opcode_float_neg<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_ceil, runtime_f64_unary<&opcode_float_ceil<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_floor, runtime_f64_unary<&opcode_float_floor<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_trunc, runtime_f64_unary<&opcode_float_trunc<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_nearest, runtime_f64_unary<&opcode_float_nearest<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_sqrt, runtime_f64_unary<&opcode_float_sqrt<double>>)
FIREBALL_DEFINE_EXEC(exec_f64_add, runtime_f64_binary<std::plus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f64_sub, runtime_f64_binary<std::minus<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f64_mul, runtime_f64_binary<std::multiplies<>{}, false>)
FIREBALL_DEFINE_EXEC(exec_f64_div, runtime_f64_binary<&opcode_float_div<double>, false>)
FIREBALL_DEFINE_EXEC(exec_f64_min, runtime_f64_binary<&opcode_float_min<double>, false>)
FIREBALL_DEFINE_EXEC(exec_f64_max, runtime_f64_binary<&opcode_float_max<double>, false>)
FIREBALL_DEFINE_EXEC(exec_f64_copysign, runtime_f64_binary<&opcode_float_copysign<double>, false>)
FIREBALL_DEFINE_EXEC(exec_i32_wrap_i64, runtime_conversion<conversion_i32_wrap_i64>)
FIREBALL_DEFINE_EXEC(exec_i32_trunc_f32_s, runtime_conversion<conversion_i32_trunc_f32_s>)
FIREBALL_DEFINE_EXEC(exec_i32_trunc_f32_u, runtime_conversion<conversion_i32_trunc_f32_u>)
FIREBALL_DEFINE_EXEC(exec_i32_trunc_f64_s, runtime_conversion<conversion_i32_trunc_f64_s>)
FIREBALL_DEFINE_EXEC(exec_i32_trunc_f64_u, runtime_conversion<conversion_i32_trunc_f64_u>)
FIREBALL_DEFINE_EXEC(exec_i64_extend_i32_s, runtime_conversion<conversion_i64_extend_i32_s>)
FIREBALL_DEFINE_EXEC(exec_i64_extend_i32_u, runtime_conversion<conversion_i64_extend_i32_u>)
FIREBALL_DEFINE_EXEC(exec_i64_trunc_f32_s, runtime_conversion<conversion_i64_trunc_f32_s>)
FIREBALL_DEFINE_EXEC(exec_i64_trunc_f32_u, runtime_conversion<conversion_i64_trunc_f32_u>)
FIREBALL_DEFINE_EXEC(exec_i64_trunc_f64_s, runtime_conversion<conversion_i64_trunc_f64_s>)
FIREBALL_DEFINE_EXEC(exec_i64_trunc_f64_u, runtime_conversion<conversion_i64_trunc_f64_u>)
FIREBALL_DEFINE_EXEC(exec_f32_convert_i32_s, runtime_conversion<conversion_f32_convert_i32_s>)
FIREBALL_DEFINE_EXEC(exec_f32_convert_i32_u, runtime_conversion<conversion_f32_convert_i32_u>)
FIREBALL_DEFINE_EXEC(exec_f32_convert_i64_s, runtime_conversion<conversion_f32_convert_i64_s>)
FIREBALL_DEFINE_EXEC(exec_f32_convert_i64_u, runtime_conversion<conversion_f32_convert_i64_u>)
FIREBALL_DEFINE_EXEC(exec_f32_demote_f64, runtime_conversion<conversion_f32_demote_f64>)
FIREBALL_DEFINE_EXEC(exec_f64_convert_i32_s, runtime_conversion<conversion_f64_convert_i32_s>)
FIREBALL_DEFINE_EXEC(exec_f64_convert_i32_u, runtime_conversion<conversion_f64_convert_i32_u>)
FIREBALL_DEFINE_EXEC(exec_f64_convert_i64_s, runtime_conversion<conversion_f64_convert_i64_s>)
FIREBALL_DEFINE_EXEC(exec_f64_convert_i64_u, runtime_conversion<conversion_f64_convert_i64_u>)
FIREBALL_DEFINE_EXEC(exec_f64_promote_f32, runtime_conversion<conversion_f64_promote_f32>)
FIREBALL_DEFINE_EXEC(exec_i32_reinterpret_f32, runtime_conversion<conversion_identity>)
FIREBALL_DEFINE_EXEC(exec_i64_reinterpret_f64, runtime_conversion<conversion_identity>)
FIREBALL_DEFINE_EXEC(exec_f32_reinterpret_i32, runtime_conversion<conversion_identity>)
FIREBALL_DEFINE_EXEC(exec_f64_reinterpret_i64, runtime_conversion<conversion_identity>)
FIREBALL_DEFINE_EXEC(exec_i32_extend8_s, runtime_i32_unary<&opcode_extend8_signed<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i32_extend16_s, runtime_i32_unary<&opcode_extend16_signed<std::uint32_t>>)
FIREBALL_DEFINE_EXEC(exec_i64_extend8_s,
                     runtime_i64_unary<&opcode_extend8_signed<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_extend16_s,
                     runtime_i64_unary<&opcode_extend16_signed<std::uint64_t>, false>)
FIREBALL_DEFINE_EXEC(exec_i64_extend32_s, runtime_i64_unary<&opcode_extend32_signed, false>)
FIREBALL_DEFINE_EXEC(exec_fc_i32_trunc_sat_f32_s,
                     runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_s>)
FIREBALL_DEFINE_EXEC(exec_fc_i32_trunc_sat_f32_u,
                     runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_u>)
FIREBALL_DEFINE_EXEC(exec_fc_i32_trunc_sat_f64_s,
                     runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_s>)
FIREBALL_DEFINE_EXEC(exec_fc_i32_trunc_sat_f64_u,
                     runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_u>)
FIREBALL_DEFINE_EXEC(exec_fc_i64_trunc_sat_f32_s,
                     runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_s>)
FIREBALL_DEFINE_EXEC(exec_fc_i64_trunc_sat_f32_u,
                     runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_u>)
FIREBALL_DEFINE_EXEC(exec_fc_i64_trunc_sat_f64_s,
                     runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_s>)
FIREBALL_DEFINE_EXEC(exec_fc_i64_trunc_sat_f64_u,
                     runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_u>)

#undef FIREBALL_INSTANTIATE_RUNTIME
#undef FIREBALL_DEFINE_EXEC

} // namespace fireball::wasm_runtime
