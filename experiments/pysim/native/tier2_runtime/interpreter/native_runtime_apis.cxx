/** @file @brief 共有のWASM命令処理（Runtime API）を実装する。 */
#include "native_runtime_apis.hxx"
#include <algorithm>
#include <bit>
#include <cassert>
#include <cstring>
#include <functional>
#include <type_traits>

namespace fireball::wasm_runtime {

constexpr std::uint32_t kF32ConstWidth = 1 + sizeof(std::uint32_t);
constexpr std::uint32_t kF64ConstWidth = 1 + sizeof(std::uint64_t);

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

#undef FIREBALL_DEFINE_EXEC

} // namespace fireball::wasm_runtime
