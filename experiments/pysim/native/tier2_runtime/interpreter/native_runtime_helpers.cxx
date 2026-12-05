/** @file @brief 共有の境界制御・スタック・変換ヘルパを実装する。 */
#include "native_runtime_helpers.hxx"
#include <algorithm>
#include <bit>
#include <cassert>
#include <cmath>
#include <limits>
#include <type_traits>
#include <utility>

namespace fireball::wasm_runtime {

namespace {

constexpr std::uint32_t kI32SignBit = 0x8000'0000u;
constexpr std::uint64_t kI64SignBit = 0x8000'0000'0000'0000ull;
[[maybe_unused]] constexpr std::uint32_t kCpsExitEncodedMax = kRuntimeApiBoundary + 1;

template <typename Float> constexpr Float kTwoPow31 = static_cast<Float>(2147483648.0);
template <typename Float> constexpr Float kTwoPow32 = static_cast<Float>(4294967296.0);
template <typename Float> constexpr Float kTwoPow63 = static_cast<Float>(9223372036854775808.0);
template <typename Float> constexpr Float kTwoPow64 = static_cast<Float>(18446744073709551616.0);

const std::uint8_t *annotation_rel_at(const fireball_wasm_function_execution_view_native &function,
                                      annotation_offset_t byte_offset) {
  if (function.interpreter_annotation_pool == nullptr) {
    assert(byte_offset == 0 && function.interpreter_annotation_byte_count == 0);
    return nullptr;
  }
  return function.interpreter_annotation_pool + byte_offset;
}

template <typename Float, bool Signed, int Bits> constexpr Float trunc_upper_bound() {
  if constexpr (Bits == 32) {
    return Signed ? kTwoPow31<Float> : kTwoPow32<Float>;
  } else {
    return Signed ? kTwoPow63<Float> : kTwoPow64<Float>;
  }
}

template <int Bits>
using trunc_result_t = std::conditional_t<Bits == 32, std::uint32_t, std::uint64_t>;

void pop_value(execution_context &current, std::uint32_t *&sp, std::uint32_t &value) {
  pop(current, sp, value);
}

void pop_value(execution_context &current, std::uint32_t *&sp, std::int32_t &value) {
  std::uint32_t raw = 0;
  pop(current, sp, raw);
  value = static_cast<std::int32_t>(raw);
}

void pop_value(execution_context &current, std::uint32_t *&sp, std::uint64_t &value) {
  pop_u64(current, sp, value);
}

void pop_value(execution_context &current, std::uint32_t *&sp, std::int64_t &value) {
  std::uint64_t raw = 0;
  pop_u64(current, sp, raw);
  value = static_cast<std::int64_t>(raw);
}

void pop_value(execution_context &current, std::uint32_t *&sp, float &value) {
  pop_f32(current, sp, value);
}

void pop_value(execution_context &current, std::uint32_t *&sp, double &value) {
  pop_f64(current, sp, value);
}

void push_value(execution_context &current, std::uint32_t *&sp, std::uint32_t value) {
  push(current, sp, value);
}

void push_value(execution_context &current, std::uint32_t *&sp, std::uint64_t value) {
  push_u64(current, sp, value);
}

void push_value(execution_context &current, std::uint32_t *&sp, float value) {
  push_f32(current, sp, value);
}

void push_value(execution_context &current, std::uint32_t *&sp, double value) {
  push_f64(current, sp, value);
}

template <typename Src, typename Dst>
bool conversion_cast(execution_context &current, std::uint32_t *&sp, std::uint32_t &trap_code) {
  Src value{};
  pop_value(current, sp, value);
  push_value(current, sp, static_cast<Dst>(value));
  trap_code = 0;
  return true;
}

template <typename Float, bool Signed, int Bits>
bool trunc_checked(execution_context &current, std::uint32_t *&sp, std::uint32_t &trap_code) {
  using Result = trunc_result_t<Bits>;
  using SignedInt = std::conditional_t<Bits == 32, std::int32_t, std::int64_t>;
  constexpr Float upper = trunc_upper_bound<Float, Signed, Bits>();
  Float value = 0;
  pop_value(current, sp, value);
  const bool below = Signed ? value < -upper : value <= Float(-1);
  if (!std::isfinite(value) || below || value >= upper) {
    trap_code = kTrapInvalidConversion;
    return false;
  }
  const auto result =
      Signed ? static_cast<Result>(static_cast<SignedInt>(value)) : static_cast<Result>(value);
  push_value(current, sp, result);
  trap_code = 0;
  return true;
}

template <typename Float, bool Signed, int Bits>
bool trunc_saturating(execution_context &current, std::uint32_t *&sp) {
  using Result = trunc_result_t<Bits>;
  using SignedInt = std::conditional_t<Bits == 32, std::int32_t, std::int64_t>;
  constexpr Float upper = trunc_upper_bound<Float, Signed, Bits>();
  constexpr Result kMinimum =
      Bits == 32 ? static_cast<Result>(kI32SignBit) : static_cast<Result>(kI64SignBit);
  constexpr Result kMaximum =
      Signed ? static_cast<Result>(~kMinimum) : static_cast<Result>(~Result{0});
  Float value = 0;
  pop_value(current, sp, value);
  Result result = 0;
  if (std::isnan(value) || (!Signed && value <= Float(0))) {
    result = 0;
  } else if (value >= upper) {
    result = kMaximum;
  } else if (Signed && value <= -upper) {
    result = kMinimum;
  } else {
    result =
        Signed ? static_cast<Result>(static_cast<SignedInt>(value)) : static_cast<Result>(value);
  }
  push_value(current, sp, result);
  return true;
}

} // namespace

const fireball_call_frame_native &active_frame(const execution_context &current) {
  assert(current.call_stack != nullptr);
  assert(current.call_stack->size != 0);
  assert(current.call_stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
  assert(current.call_frame_base != nullptr);
  assert(current.call_frame_base >= current.call_stack->frames);
  assert(current.call_frame_base < current.call_stack->frames + current.call_stack->size);
  const auto &frame = current.call_stack->frames[current.call_stack->size - 1];
  assert(frame.function_view != nullptr);
  return frame;
}

fireball_call_frame_native &active_frame(execution_context &current) {
  // The const overload owns the checks; this view only restores mutability.
  return const_cast<fireball_call_frame_native &>(active_frame(std::as_const(current)));
}

const std::uint8_t *interpreter_rel_after_jit_trace(const fireball_call_frame_native &frame,
                                                    block_index_t block_index,
                                                    annotation_offset_t consumed_bytes) {
  assert(frame.function_view != nullptr);
  const auto &function = *frame.function_view;
  assert(function.module_view != nullptr);
  const auto &module = *function.module_view;
  assert(module.blocks != nullptr);
  assert(block_index < module.block_count);
  assert(module.blocks[block_index].function_index == frame.function_view->function_index);
  const auto *block_rel = module.blocks[block_index].interpreter_rel;
  assert(block_rel != nullptr && function.interpreter_annotation_pool != nullptr);
  const auto block_offset =
      static_cast<annotation_offset_t>(block_rel - function.interpreter_annotation_pool);
  assert(block_offset != kSentinel);
  assert(block_offset <= function.interpreter_annotation_byte_count);
  // A backward successor is a negative distance, which wraps; the sum is the successor's offset.
  const auto byte_offset = static_cast<annotation_offset_t>(block_offset + consumed_bytes);
  assert(byte_offset <= function.interpreter_annotation_byte_count);
  return annotation_rel_at(function, byte_offset);
}

void record_cps_exit(execution_context &current, std::uint32_t kind) {
  current.runtime_flags = (current.runtime_flags & ~kCpsExitMask) | ((kind + 1) << kCpsExitShift);
}

std::uint32_t cps_exit_kind(const execution_context &current) {
  const auto encoded = (current.runtime_flags & kCpsExitMask) >> kCpsExitShift;
  assert(encoded != 0 && encoded <= kCpsExitEncodedMax);
  return encoded - 1;
}

bool cps_exit_pending(const execution_context &current) {
  return (current.runtime_flags & kCpsExitMask) != 0;
}

void clear_cps_exit(execution_context &current) { current.runtime_flags &= ~kCpsExitMask; }

bool cps_exit_at(execution_context &current, code_ip_t ip, const std::uint8_t *rel,
                 std::uint32_t kind) {
  current.ip = ip;
  current.rel = rel;
  current.runtime_flags &= ~kPendingBlockHeadFlag;
  current.runtime_flags |= kRelCursorReadyFlag;
  current.trap_code = 0;
  record_cps_exit(current, kind);
  return false;
}

bool runtime_api_boundary(execution_context &current, code_ip_t ip, const std::uint8_t *rel) {
  return cps_exit_at(current, ip, rel, kRuntimeApiBoundary);
}

code_ip_t code_ip_for_block_index(const execution_context &current, block_index_t block_index) {
  assert(block_index != kInvalidBlockIndex);
  const auto &frame = active_frame(current);
  const auto *module = frame.function_view->module_view;
  assert(module != nullptr && module->blocks != nullptr);
  assert(block_index < module->block_count);
  const auto head_pc = module->blocks[block_index].head_pc;
  assert(head_pc >= frame.function_view->code_pc_offset);
  const auto ip = head_pc - frame.function_view->code_pc_offset;
  assert(ip < current.current_code_size);
  return ip;
}

const fireball_wasm_block_execution_view_native &
set_block_cursor(execution_context &current, code_ip_t ip,
                 const fireball_wasm_block_execution_view_native *block, const std::uint8_t *&rel) {
  [[maybe_unused]] const auto &frame = active_frame(current);
  assert(ip < current.current_code_size);
  assert(frame.function_view != nullptr && frame.function_view->module_view != nullptr);
  [[maybe_unused]] const auto &module = *frame.function_view->module_view;
  assert(block != nullptr && module.blocks != nullptr);
  assert(block->head_pc == frame.function_view->code_pc_offset + ip);
  current.current_block = block;
  rel = block->interpreter_rel;
  current.ip = ip;
  current.rel = rel;
  current.runtime_flags |= kRelCursorReadyFlag;
  current.trap_code = 0;
  return *block;
}

const fireball_wasm_block_execution_view_native &
set_block_cursor_direct(execution_context &current, [[maybe_unused]] code_ip_t ip,
                        const fireball_wasm_block_execution_view_native *block,
                        const std::uint8_t *&rel) {
  [[maybe_unused]] const auto &frame = active_frame(current);
  assert(ip < current.current_code_size);
  assert(frame.function_view != nullptr && frame.function_view->module_view != nullptr);
  [[maybe_unused]] const auto &module = *frame.function_view->module_view;
  assert(block != nullptr && module.blocks != nullptr);
  assert(block->head_pc == frame.function_view->code_pc_offset + ip);
  current.current_block = block;
  rel = block->interpreter_rel;
  return *block;
}

void exit_block_boundary(execution_context &current) {
  current.runtime_flags |= kPendingBlockHeadFlag;
  record_cps_exit(current, kBlockBoundary);
}

bool block_boundary(execution_context &current, code_ip_t ip,
                    const fireball_wasm_block_execution_view_native *block,
                    const std::uint8_t *&rel) {
  set_block_cursor(current, ip, block, rel);
  exit_block_boundary(current);
  return false;
}

template <bool Direct>
bool transfer_to_block(execution_context &current, code_ip_t ip,
                       const fireball_wasm_block_execution_view_native *block,
                       const std::uint8_t *&rel, bool backedge) {
  if constexpr (!Direct) {
    return block_boundary(current, ip, block, rel);
  } else {
    set_block_cursor_direct(current, ip, block, rel);
    if (backedge && backedge_reaches_threshold(current.loop_jump_count,
                                               current.loop_jump_threshold)) [[unlikely]] {
      current.ip = ip;
      current.rel = rel;
      current.runtime_flags |= kRelCursorReadyFlag;
      current.trap_code = 0;
      exit_block_boundary(current);
      return false;
    }
    return true;
  }
}

bool continue_to_block(execution_context &current, code_ip_t ip,
                       const fireball_wasm_block_execution_view_native *block,
                       const std::uint8_t *&rel) {
  if ((current.runtime_flags & (kSingleControlStepFlag | kJitDispatchFlag)) == 0) [[likely]] {
    set_block_cursor_direct(current, ip, block, rel);
    return true;
  }
  const auto &b = set_block_cursor(current, ip, block, rel);
  if ((current.runtime_flags & kSingleControlStepFlag) != 0 ||
      block_record_needs_judgment(b.jit_cache_reference)) {
    exit_block_boundary(current);
    return false;
  }
  return true;
}

bool continue_within_block(execution_context &current, code_ip_t ip, const std::uint8_t *&rel) {
  if ((current.runtime_flags & kSingleControlStepFlag) == 0) {
    return true;
  }
  current.ip = ip;
  current.rel = rel;
  current.runtime_flags |= kRelCursorReadyFlag;
  current.trap_code = 0;
  exit_block_boundary(current);
  return false;
}

bool complete(execution_context &current) {
  current.ip = kSentinel;
  current.current_block = nullptr;
  current.runtime_flags &= ~(kPendingBlockHeadFlag | kRelCursorReadyFlag);
  current.trap_code = 0;
  record_cps_exit(current, kComplete);
  return false;
}

bool trap(execution_context &current, std::uint32_t code, code_ip_t ip) {
  current.ip = ip;
  current.trap_code = code;
  current.runtime_flags &= ~(kPendingBlockHeadFlag | kRelCursorReadyFlag);
  record_cps_exit(current, kTrap);
  return false;
}

bool debug_stop(execution_context &current) {
  current.runtime_flags &= ~kPendingBlockHeadFlag;
  current.trap_code = 0;
  record_cps_exit(current, kDebugStop);
  return false;
}

code_ip_t instruction_offset(const execution_context &current, const std::uint8_t *ip) {
  assert(current.current_code != nullptr && ip >= current.current_code &&
         ip <= current.current_code + current.current_code_size);
  return static_cast<std::uint32_t>(ip - current.current_code);
}

void pop([[maybe_unused]] execution_context &current, std::uint32_t *&sp, std::uint32_t &value) {
  assert(sp > current.operand_stack_base);
  value = sp[-1];
  --sp;
}

void push([[maybe_unused]] execution_context &current, std::uint32_t *&sp, std::uint32_t value) {
  assert(sp < current.operand_stack_limit);
  *sp++ = value;
}

void pop_u64([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
             std::uint64_t &value) {
  assert(sp >= current.operand_stack_base + 2);
  const auto low = sp[-2];
  const auto high = sp[-1];
  sp -= 2;
  value = static_cast<std::uint64_t>(low) | (static_cast<std::uint64_t>(high) << 32);
}

void push_u64([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
              std::uint64_t value) {
  assert(current.operand_stack_limit - sp >= 2);
  *sp++ = static_cast<std::uint32_t>(value);
  *sp++ = static_cast<std::uint32_t>(value >> 32);
}

std::uint64_t combine_u64(std::uint32_t low, std::uint32_t high) {
  return static_cast<std::uint64_t>(low) | (static_cast<std::uint64_t>(high) << 32);
}

float f32_from_bits(std::uint32_t value) { return std::bit_cast<float>(value); }

std::uint32_t f32_to_bits(float value) { return std::bit_cast<std::uint32_t>(value); }

double f64_from_bits(std::uint64_t value) { return std::bit_cast<double>(value); }

std::uint64_t f64_to_bits(double value) { return std::bit_cast<std::uint64_t>(value); }

void pop_f32(execution_context &current, std::uint32_t *&sp, float &value) {
  std::uint32_t raw = 0;
  pop(current, sp, raw);
  value = f32_from_bits(raw);
}

void push_f32(execution_context &current, std::uint32_t *&sp, float value) {
  push(current, sp, f32_to_bits(value));
}

void pop_f64(execution_context &current, std::uint32_t *&sp, double &value) {
  std::uint64_t raw = 0;
  pop_u64(current, sp, raw);
  value = f64_from_bits(raw);
}

void push_f64(execution_context &current, std::uint32_t *&sp, double value) {
  push_u64(current, sp, f64_to_bits(value));
}

bool finish_current_function(execution_context &current, std::uint32_t *&local_base,
                             const std::uint8_t *&instruction_ip) {
  auto *stack = current.call_stack;
  assert(stack != nullptr);
  assert(stack->size != 0);
  if (&active_frame(current) == current.call_frame_base) {
    return true;
  }

  const auto finished = stack->frames[stack->size - 1];
  assert(finished.return_ip != kSentinel);
  --stack->size;
  current.local_stack_pointer = finished.local_base;

  auto &caller = stack->frames[stack->size - 1];
  assert(caller.function_view != nullptr);
  local_base = caller.local_base;
  current.current_local_base = local_base;
  current.current_operand_stack_base = caller.operand_stack_base;
  current.current_module_functions =
      caller.function_view->module_view != nullptr ? caller.function_view->module_view->functions
                                                   : nullptr;
  current.current_module_blocks =
      caller.function_view->module_view != nullptr ? caller.function_view->module_view->blocks
                                                   : nullptr;
  current.current_code = caller.function_view->code;
  current.current_code_size = caller.function_view->code_size;
  current.current_block = finished.return_block;
  instruction_ip = current.current_code + finished.return_ip;
  return false;
}

template <bool Direct>
bool finish_function_boundary(execution_context &current, std::uint32_t *&local_base,
                              const std::uint8_t *&instruction_ip, const std::uint8_t *&rel) {
  if (finish_current_function(current, local_base, instruction_ip)) {
    return complete(current);
  }
  const auto next_ip = instruction_offset(current, instruction_ip);
  return transfer_to_block<Direct>(current, next_ip, current.current_block, rel, true);
}

bool is_requested_block_boundary(const execution_context &current, code_ip_t ip) {
  const auto &frame = active_frame(current);
  const auto pc = frame.function_view->code_pc_offset + ip;
  return pc == frame.boundary_next_pc || pc == frame.boundary_loops_to;
}

bool record_loop_backedge(execution_context &current, code_ip_t source_ip, code_ip_t target_ip) {
  if (target_ip > source_ip) {
    return false;
  }
  assert(current.loop_jump_count < UINT32_MAX);
  ++current.loop_jump_count;
  return true;
}

bool backedge_reaches_threshold(std::uint64_t count, std::uint32_t threshold) {
  return count >= threshold;
}

bool count_jit_backedge(execution_context &current, code_ip_t source_ip,
                        block_index_t target_block_index) {
  const auto target_ip = code_ip_for_block_index(current, target_block_index);
  if (backedge_reaches_threshold(static_cast<std::uint64_t>(current.loop_jump_count) + 1,
                                 current.loop_jump_threshold)) {
    return false;
  }
  return record_loop_backedge(current, source_ip, target_ip);
}

void branch(execution_context &current, std::uint32_t *&sp, block_index_t target_block_index,
            operand_words_t target_stack_base_words, operand_words_t result_words) {
  const auto &call_frame = active_frame(current);
  const auto *module = call_frame.function_view->module_view;
  assert(module != nullptr);
  if (target_block_index != kInvalidBlockIndex) {
    assert(target_block_index < module->block_count);
    [[maybe_unused]] const auto &target_block = module->blocks[target_block_index];
    assert(target_block.head_pc >= call_frame.function_view->code_pc_offset);
    assert(target_block.head_pc - call_frame.function_view->code_pc_offset <
           current.current_code_size);
  }
  assert(result_words <= 2);
  assert(call_frame.operand_stack_base >= current.operand_stack_base);
  assert(target_stack_base_words <=
         static_cast<std::uint32_t>(current.operand_stack_limit - call_frame.operand_stack_base));
  assert(call_frame.operand_stack_base + target_stack_base_words + result_words <=
         current.operand_stack_limit);
  assert(sp >= call_frame.operand_stack_base + target_stack_base_words + result_words);
  restore_branch_results(call_frame.operand_stack_base, sp, target_stack_base_words, result_words);
}

std::uint64_t opcode_extend32_signed(std::uint64_t value) {
  return static_cast<std::uint64_t>(static_cast<std::int64_t>(static_cast<std::int32_t>(value)));
}

bool linear_memory_range_is_valid(const execution_context &current, std::uint64_t offset,
                                  std::uint32_t length) {
  const auto wide_length = static_cast<std::uint64_t>(length);
  return offset <= current.linear_memory_size && wide_length <= current.linear_memory_size - offset;
}

bool conversion_i32_wrap_i64(execution_context &current, std::uint32_t *&sp,
                             std::uint32_t &trap_code) {
  return conversion_cast<std::uint64_t, std::uint32_t>(current, sp, trap_code);
}

bool conversion_i32_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<float, true, 32>(current, sp, trap_code);
}

bool conversion_i32_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<float, false, 32>(current, sp, trap_code);
}

bool conversion_i32_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<double, true, 32>(current, sp, trap_code);
}

bool conversion_i32_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<double, false, 32>(current, sp, trap_code);
}

bool conversion_i64_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<float, true, 64>(current, sp, trap_code);
}

bool conversion_i64_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<float, false, 64>(current, sp, trap_code);
}

bool conversion_i64_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<double, true, 64>(current, sp, trap_code);
}

bool conversion_i64_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return trunc_checked<double, false, 64>(current, sp, trap_code);
}

bool conversion_i32_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<float, true, 32>(current, sp);
}

bool conversion_i32_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<float, false, 32>(current, sp);
}

bool conversion_i32_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<double, true, 32>(current, sp);
}

bool conversion_i32_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<double, false, 32>(current, sp);
}

bool conversion_i64_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<float, true, 64>(current, sp);
}

bool conversion_i64_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<float, false, 64>(current, sp);
}

bool conversion_i64_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<double, true, 64>(current, sp);
}

bool conversion_i64_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp) {
  return trunc_saturating<double, false, 64>(current, sp);
}

bool conversion_i64_extend_i32_s(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code) {
  return conversion_cast<std::int32_t, std::uint64_t>(current, sp, trap_code);
}

bool conversion_i64_extend_i32_u(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code) {
  return conversion_cast<std::uint32_t, std::uint64_t>(current, sp, trap_code);
}

bool conversion_f32_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::int32_t, float>(current, sp, trap_code);
}

bool conversion_f32_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::uint32_t, float>(current, sp, trap_code);
}

bool conversion_f64_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::int32_t, double>(current, sp, trap_code);
}

bool conversion_f64_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::uint32_t, double>(current, sp, trap_code);
}

bool conversion_f32_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::int64_t, float>(current, sp, trap_code);
}

bool conversion_f32_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::uint64_t, float>(current, sp, trap_code);
}

bool conversion_f64_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::int64_t, double>(current, sp, trap_code);
}

bool conversion_f64_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  std::uint32_t &trap_code) {
  return conversion_cast<std::uint64_t, double>(current, sp, trap_code);
}

bool conversion_f64_promote_f32(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code) {
  return conversion_cast<float, double>(current, sp, trap_code);
}

bool conversion_f32_demote_f64(execution_context &current, std::uint32_t *&sp,
                               std::uint32_t &trap_code) {
  return conversion_cast<double, float>(current, sp, trap_code);
}

bool conversion_identity(execution_context &, std::uint32_t *&, std::uint32_t &trap_code) {
  trap_code = 0;
  return true;
}

template bool transfer_to_block<true>(execution_context &, code_ip_t,
                                      const fireball_wasm_block_execution_view_native *,
                                      const std::uint8_t *&, bool);
template bool transfer_to_block<false>(execution_context &, code_ip_t,
                                       const fireball_wasm_block_execution_view_native *,
                                       const std::uint8_t *&, bool);
template bool finish_function_boundary<true>(execution_context &, std::uint32_t *&,
                                             const std::uint8_t *&, const std::uint8_t *&);
template bool finish_function_boundary<false>(execution_context &, std::uint32_t *&,
                                              const std::uint8_t *&, const std::uint8_t *&);

} // namespace fireball::wasm_runtime
