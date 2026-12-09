#pragma once
/** @file @brief InterpreterとJITが共有する境界制御・スタック・演算ヘルパのインライン定義。 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "annotation_read.hxx"
#include <bit>
#include <cassert>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <type_traits>
#include <utility>

namespace fireball::wasm_runtime {

constexpr std::uint32_t kComplete = 1;
constexpr std::uint32_t kTrap = 2;
constexpr std::uint32_t kBlockBoundary = 3;
constexpr std::uint32_t kRuntimeApiBoundary = 8;
constexpr std::uint32_t kStopAtBlockBoundaryFlag = 1u << 0;
constexpr std::uint32_t kSingleControlStepFlag = 1u << 2;
// Set by the dispatch entry only when a JIT is connected; it enables the block record check.
constexpr std::uint32_t kJitDispatchFlag = 1u << 3;
constexpr std::uint32_t kRelCursorReadyFlag = 1u << 4;
constexpr std::uint32_t kPendingBlockHeadFlag = 1u << 5;
constexpr std::uint32_t kCpsExitShift = 8;
constexpr std::uint32_t kCpsExitMask = fb_native_cps_exit_mask;
constexpr std::uint32_t kDispatchYield = 5;
constexpr std::uint32_t kDebugStop = 7;
constexpr std::uint32_t kTrapLocalStackCapacity = 1;
constexpr std::uint32_t kTrapCallStackCapacity = 3;
constexpr std::uint32_t kTrapOperandStackCapacity = 4;
constexpr std::uint32_t kNativeErrorInternal = 4;
constexpr std::uint32_t kTrapTableIndexOutOfBounds = 6;
constexpr std::uint32_t kTrapTableSlotUninitialized = 7;
constexpr std::uint32_t kTrapIndirectCallTypeMismatch = 8;
constexpr std::uint32_t kTrapUnreachable = 9;
constexpr std::uint32_t kTrapMemoryOutOfBounds = 13;
constexpr std::uint32_t kTrapDivideByZero = 15;
constexpr std::uint32_t kTrapIntegerOverflow = 16;
constexpr std::uint32_t kTrapInvalidConversion = 17;
constexpr std::uint32_t kSentinel = 0xFFFF'FFFFu;
constexpr block_index_t kInvalidBlockIndex = FIREBALL_INVALID_BLOCK_INDEX;
constexpr std::uint32_t kOpcodeFcPrefix = 0xFC;
constexpr std::uint32_t kRpnElemPushLocal = 0x00;
constexpr std::uint32_t kRpnElemPushImm = 0x01;
constexpr std::uint32_t kRpnElemEnd = 0x06;
constexpr std::uint32_t kRpnElemEndStack = 0x07;
constexpr std::uint32_t kRpnElemBinopBase = 0x10;
constexpr std::uint32_t kRpnElemUnaryBase = 0x40;
constexpr std::uint32_t kRpnBinopKindCount = 25;
constexpr std::uint32_t kRpnElemSpecBase = 0x80;
constexpr std::uint32_t kRpnOperandTemp = 0;
constexpr std::uint32_t kRpnOperandLocal = 1;
constexpr std::uint32_t kRpnOperandImm = 2;
constexpr std::uint32_t kRpnDestTemp = 0;
constexpr std::uint32_t kRpnDestLocal = 1;
constexpr std::uint32_t kRpnDestVm = 2;
constexpr std::uint32_t kRpnUnaryKindCount = 4;
constexpr std::uint32_t kRpnMaxDepth = 8;
constexpr std::uint32_t kFcMemoryCopySubopcode = 0x0A;
constexpr std::uint32_t kFcMemoryFillSubopcode = 0x0B;

using execution_context = fireball_execution_context_native;

/** @brief A block head whose record is not UNOBSERVED leaves the CPS chain, so the dispatch
 * judges it. */
inline bool block_record_needs_judgment(std::uint8_t reference) {
  return reference != FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
}

/** @brief 有効な命令カーソルをコード先頭からの位置へ変換する。 */
inline code_ip_t instruction_offset(const execution_context &current, const std::uint8_t *ip) {
  assert(current.current_code != nullptr && ip >= current.current_code &&
         ip <= current.current_code + current.current_code_size);
  return static_cast<std::uint32_t>(ip - current.current_code);
}

/** @brief 現在実行中の呼び出しフレームを参照する。 */
inline const fireball_call_frame_native &active_frame(const execution_context &current) {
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

/** @brief 現在実行中の呼び出しフレームを参照する。 */
inline fireball_call_frame_native &active_frame(execution_context &current) {
  // The const overload owns the checks; this view only restores mutability.
  return const_cast<fireball_call_frame_native &>(active_frame(std::as_const(current)));
}

/** @brief CPSの実行境界理由を状態へ記録する。 */
inline void record_cps_exit(execution_context &current, std::uint32_t kind) {
  current.runtime_flags = (current.runtime_flags & ~kCpsExitMask) | ((kind + 1) << kCpsExitShift);
}

/** @brief 記録されたCPSの実行境界理由を取得する。 */
inline std::uint32_t cps_exit_kind(const execution_context &current) {
  [[maybe_unused]] constexpr std::uint32_t kCpsExitEncodedMax = kRuntimeApiBoundary + 1;
  const auto encoded = (current.runtime_flags & kCpsExitMask) >> kCpsExitShift;
  assert(encoded != 0 && encoded <= kCpsExitEncodedMax);
  return encoded - 1;
}

/** @brief 未処理の実行境界が記録されているかを調べる。 */
inline bool cps_exit_pending(const execution_context &current) {
  return (current.runtime_flags & kCpsExitMask) != 0;
}

/** @brief 処理済みの実行境界記録を消去する。 */
inline void clear_cps_exit(execution_context &current) { current.runtime_flags &= ~kCpsExitMask; }

/** @brief Records a CPS exit of the given kind at ip with the cursor rel and returns false. */
inline bool cps_exit_at(execution_context &current, code_ip_t ip, const std::uint8_t *rel,
                        std::uint32_t kind) {
  current.ip = ip;
  current.rel = rel;
  current.runtime_flags &= ~kPendingBlockHeadFlag;
  current.runtime_flags |= kRelCursorReadyFlag;
  current.trap_code = 0;
  record_cps_exit(current, kind);
  return false;
}

/** @brief `runtime_api_boundary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] inline bool runtime_api_boundary(execution_context &current, code_ip_t ip,
                                                        const std::uint8_t *rel) {
  return cps_exit_at(current, ip, rel, kRuntimeApiBoundary);
}

inline const fireball_wasm_block_execution_view_native &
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

inline const fireball_wasm_block_execution_view_native &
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

inline void exit_block_boundary(execution_context &current) {
  current.runtime_flags |= kPendingBlockHeadFlag;
  record_cps_exit(current, kBlockBoundary);
}

inline bool block_boundary(execution_context &current, code_ip_t ip,
                           const fireball_wasm_block_execution_view_native *block,
                           const std::uint8_t *&rel) {
  set_block_cursor(current, ip, block, rel);
  exit_block_boundary(current);
  return false;
}

inline bool continue_to_block(execution_context &current, code_ip_t ip,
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

inline bool continue_within_block(execution_context &current, code_ip_t ip,
                                  const std::uint8_t *&rel) {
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

/** @brief WASM関数の完了を記録する。 */
inline bool complete(execution_context &current) {
  current.ip = kSentinel;
  current.current_block = nullptr;
  current.runtime_flags &= ~(kPendingBlockHeadFlag | kRelCursorReadyFlag);
  current.trap_code = 0;
  record_cps_exit(current, kComplete);
  return false;
}

/** @brief WASMのtrap理由を記録し、通常継続を停止する。 */
inline bool trap(execution_context &current, std::uint32_t code, code_ip_t ip) {
  current.ip = ip;
  current.trap_code = code;
  current.runtime_flags &= ~(kPendingBlockHeadFlag | kRelCursorReadyFlag);
  record_cps_exit(current, kTrap);
  return false;
}

/** @brief `debug_stop`に対応する実行状態または値を求める。 */
inline bool debug_stop(execution_context &current) {
  current.runtime_flags &= ~kPendingBlockHeadFlag;
  current.trap_code = 0;
  record_cps_exit(current, kDebugStop);
  return false;
}

/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
inline void pop([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
                std::uint32_t &value) {
  assert(sp > current.operand_stack_base);
  value = sp[-1];
  --sp;
}

/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
inline void push([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
                 std::uint32_t value) {
  assert(sp < current.operand_stack_limit);
  *sp++ = value;
}

/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
inline void pop_u64([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
                    std::uint64_t &value) {
  assert(sp >= current.operand_stack_base + 2);
  const auto low = sp[-2];
  const auto high = sp[-1];
  sp -= 2;
  value = static_cast<std::uint64_t>(low) | (static_cast<std::uint64_t>(high) << 32);
}

/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
inline void push_u64([[maybe_unused]] execution_context &current, std::uint32_t *&sp,
                     std::uint64_t value) {
  assert(current.operand_stack_limit - sp >= 2);
  *sp++ = static_cast<std::uint32_t>(value);
  *sp++ = static_cast<std::uint32_t>(value >> 32);
}

/** @brief `combine_u64`に対応する実行状態または値を求める。 */
inline std::uint64_t combine_u64(std::uint32_t low, std::uint32_t high) {
  return static_cast<std::uint64_t>(low) | (static_cast<std::uint64_t>(high) << 32);
}

template <bool ResultIsBool>
/** @brief `replace_u64_operands`に対応する実行状態または値を求める。 */
inline void replace_u64_operands(std::uint32_t *&sp, std::uint64_t result,
                                 operand_words_t operand_words) {
  constexpr auto result_words = ResultIsBool ? 1u : 2u;
  auto *target = sp - operand_words;
  sp = target + result_words;
  target[0] = static_cast<std::uint32_t>(result);
  if constexpr (!ResultIsBool) {
    target[1] = static_cast<std::uint32_t>(result >> 32);
  }
}

/** @brief `f32_from_bits`に対応する実行状態または値を求める。 */
inline float f32_from_bits(std::uint32_t value) { return std::bit_cast<float>(value); }

/** @brief `f32_to_bits`に対応する実行状態または値を求める。 */
inline std::uint32_t f32_to_bits(float value) { return std::bit_cast<std::uint32_t>(value); }

/** @brief `f64_from_bits`に対応する実行状態または値を求める。 */
inline double f64_from_bits(std::uint64_t value) { return std::bit_cast<double>(value); }

/** @brief `f64_to_bits`に対応する実行状態または値を求める。 */
inline std::uint64_t f64_to_bits(double value) { return std::bit_cast<std::uint64_t>(value); }

/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
inline void pop_f32(execution_context &current, std::uint32_t *&sp, float &value) {
  std::uint32_t raw = 0;
  pop(current, sp, raw);
  value = f32_from_bits(raw);
}

/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
inline void push_f32(execution_context &current, std::uint32_t *&sp, float value) {
  push(current, sp, f32_to_bits(value));
}

/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
inline void pop_f64(execution_context &current, std::uint32_t *&sp, double &value) {
  std::uint64_t raw = 0;
  pop_u64(current, sp, raw);
  value = f64_from_bits(raw);
}

/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
inline void push_f64(execution_context &current, std::uint32_t *&sp, double value) {
  push_u64(current, sp, f64_to_bits(value));
}

/** @brief 分岐先スタック位置へ結果ワードを復元して `sp` を更新する。 */
[[gnu::always_inline]] inline void restore_branch_results(std::uint32_t *operand_stack_base,
                                                          std::uint32_t *&sp,
                                                          operand_words_t target_stack_base_words,
                                                          operand_words_t result_words) {
  auto *target_stack = operand_stack_base + target_stack_base_words;
  if (result_words >= 1) {
    target_stack[0] = sp[-static_cast<std::ptrdiff_t>(result_words)];
  }
  if (result_words >= 2) {
    target_stack[1] = sp[-1];
  }
  sp = target_stack + result_words;
}

namespace detail {

constexpr std::uint32_t kI32SignBit = 0x8000'0000u;
constexpr std::uint64_t kI64SignBit = 0x8000'0000'0000'0000ull;

template <typename Float> constexpr Float kTwoPow31 = static_cast<Float>(2147483648.0);
template <typename Float> constexpr Float kTwoPow32 = static_cast<Float>(4294967296.0);
template <typename Float> constexpr Float kTwoPow63 = static_cast<Float>(9223372036854775808.0);
template <typename Float> constexpr Float kTwoPow64 = static_cast<Float>(18446744073709551616.0);

inline const std::uint8_t *
annotation_rel_at(const fireball_wasm_function_execution_view_native &function,
                  annotation_offset_t byte_offset) {
  if (function.interpreter_annotation_pool == nullptr) {
    assert(byte_offset == 0 && function.interpreter_annotation_byte_count == 0);
    return nullptr;
  }
  return function.interpreter_annotation_pool + byte_offset;
}

inline code_ip_t code_ip_for_block_index(const execution_context &current,
                                         block_index_t block_index) {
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

template <typename Float, bool Signed, int Bits> constexpr Float trunc_upper_bound() {
  if constexpr (Bits == 32) {
    return Signed ? kTwoPow31<Float> : kTwoPow32<Float>;
  } else {
    return Signed ? kTwoPow63<Float> : kTwoPow64<Float>;
  }
}

template <int Bits>
using trunc_result_t = std::conditional_t<Bits == 32, std::uint32_t, std::uint64_t>;

inline void pop_value(execution_context &current, std::uint32_t *&sp, std::uint32_t &value) {
  pop(current, sp, value);
}

inline void pop_value(execution_context &current, std::uint32_t *&sp, std::int32_t &value) {
  std::uint32_t raw = 0;
  pop(current, sp, raw);
  value = static_cast<std::int32_t>(raw);
}

inline void pop_value(execution_context &current, std::uint32_t *&sp, std::uint64_t &value) {
  pop_u64(current, sp, value);
}

inline void pop_value(execution_context &current, std::uint32_t *&sp, std::int64_t &value) {
  std::uint64_t raw = 0;
  pop_u64(current, sp, raw);
  value = static_cast<std::int64_t>(raw);
}

inline void pop_value(execution_context &current, std::uint32_t *&sp, float &value) {
  pop_f32(current, sp, value);
}

inline void pop_value(execution_context &current, std::uint32_t *&sp, double &value) {
  pop_f64(current, sp, value);
}

inline void push_value(execution_context &current, std::uint32_t *&sp, std::uint32_t value) {
  push(current, sp, value);
}

inline void push_value(execution_context &current, std::uint32_t *&sp, std::uint64_t value) {
  push_u64(current, sp, value);
}

inline void push_value(execution_context &current, std::uint32_t *&sp, float value) {
  push_f32(current, sp, value);
}

inline void push_value(execution_context &current, std::uint32_t *&sp, double value) {
  push_f64(current, sp, value);
}

template <typename Src, typename Dst>
inline bool conversion_cast(execution_context &current, std::uint32_t *&sp,
                            std::uint32_t &trap_code) {
  Src value{};
  pop_value(current, sp, value);
  push_value(current, sp, static_cast<Dst>(value));
  trap_code = 0;
  return true;
}

template <typename Float, bool Signed, int Bits>
inline bool trunc_checked(execution_context &current, std::uint32_t *&sp,
                          std::uint32_t &trap_code) {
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
inline bool trunc_saturating(execution_context &current, std::uint32_t *&sp) {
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

} // namespace detail

/** @brief JIT実行後のInterpreter注釈カーソルを復元する。 */
inline const std::uint8_t *
interpreter_rel_after_jit_trace(const fireball_call_frame_native &frame, block_index_t block_index,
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
  return detail::annotation_rel_at(function, byte_offset);
}

/** @brief 関数の終了を反映し、必要なら呼び出し元を復元する。 */
inline bool finish_current_function(execution_context &current, std::uint32_t *&local_base,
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

/** @brief `is_requested_block_boundary`に対応する実行状態または値を求める。 */
inline bool is_requested_block_boundary(const execution_context &current, code_ip_t ip) {
  const auto &frame = active_frame(current);
  const auto pc = frame.function_view->code_pc_offset + ip;
  return pc == frame.boundary_next_pc || pc == frame.boundary_loops_to;
}

/** @brief `record_loop_backedge`に対応する実行状態または値を求める。 */
inline bool record_loop_backedge(execution_context &current, code_ip_t source_ip,
                                 code_ip_t target_ip) {
  if (target_ip > source_ip) {
    return false;
  }
  assert(current.loop_jump_count < UINT32_MAX);
  ++current.loop_jump_count;
  return true;
}

/** @brief The one loop threshold rule: a counted backedge yields once the count reaches the
 * threshold. */
inline bool backedge_reaches_threshold(std::uint64_t count, std::uint32_t threshold) {
  return count >= threshold;
}

template <bool Direct>
inline bool transfer_to_block(execution_context &current, code_ip_t ip,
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

template <bool Direct>
inline bool finish_function_boundary(execution_context &current, std::uint32_t *&local_base,
                                     const std::uint8_t *&instruction_ip,
                                     const std::uint8_t *&rel) {
  if (finish_current_function(current, local_base, instruction_ip)) {
    return complete(current);
  }
  const auto next_ip = instruction_offset(current, instruction_ip);
  return transfer_to_block<Direct>(current, next_ip, current.current_block, rel, true);
}

/** @brief Counts a backward br for a JIT trace (the same record_loop_backedge as the handler), or
 * reports that the next count reaches the threshold; then nothing is counted and the handler counts
 * the br once. Returns true when the br was counted. */
inline bool count_jit_backedge(execution_context &current, code_ip_t source_ip,
                               block_index_t target_block_index) {
  const auto target_ip = detail::code_ip_for_block_index(current, target_block_index);
  if (backedge_reaches_threshold(static_cast<std::uint64_t>(current.loop_jump_count) + 1,
                                 current.loop_jump_threshold)) {
    return false;
  }
  return record_loop_backedge(current, source_ip, target_ip);
}

/** @brief WASMの分岐を適用し、次の命令位置を返す。 */
inline void branch(execution_context &current, std::uint32_t *&sp, block_index_t target_block_index,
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

/** @brief WASMの線形メモリアクセス範囲を判定する。 */
inline bool linear_memory_range_is_valid(const execution_context &current, std::uint64_t offset,
                                         std::uint32_t length) {
  const auto wide_length = static_cast<std::uint64_t>(length);
  return offset <= current.linear_memory_size && wide_length <= current.linear_memory_size - offset;
}

template <typename T> inline bool opcode_eqz(T value) { return value == 0; }
template <typename T> inline bool opcode_signed_lt(T left, T right) {
  return static_cast<std::make_signed_t<T>>(left) < static_cast<std::make_signed_t<T>>(right);
}
template <typename T> inline bool opcode_signed_gt(T left, T right) {
  return static_cast<std::make_signed_t<T>>(left) > static_cast<std::make_signed_t<T>>(right);
}
template <typename T> inline bool opcode_signed_le(T left, T right) {
  return static_cast<std::make_signed_t<T>>(left) <= static_cast<std::make_signed_t<T>>(right);
}
template <typename T> inline bool opcode_signed_ge(T left, T right) {
  return static_cast<std::make_signed_t<T>>(left) >= static_cast<std::make_signed_t<T>>(right);
}
template <typename T> inline T opcode_clz(T value) {
  return static_cast<T>(std::countl_zero(value));
}
template <typename T> inline T opcode_ctz(T value) {
  return static_cast<T>(std::countr_zero(value));
}
template <typename T> inline T opcode_popcount(T value) {
  return static_cast<T>(std::popcount(value));
}
template <typename T> inline T opcode_shift_left(T left, T right) {
  constexpr unsigned int kMask = sizeof(T) * 8u - 1u;
  return left << (right & kMask);
}
template <typename T> inline T opcode_shift_right_signed(T left, T right) {
  constexpr unsigned int kMask = sizeof(T) * 8u - 1u;
  return static_cast<T>(static_cast<std::make_signed_t<T>>(left) >> (right & kMask));
}
template <typename T> inline T opcode_shift_right_unsigned(T left, T right) {
  constexpr unsigned int kMask = sizeof(T) * 8u - 1u;
  return left >> (right & kMask);
}
template <typename T> inline T opcode_rotate_left(T left, T right) {
  constexpr unsigned int kBits = sizeof(T) * 8u;
  const unsigned int shift = static_cast<unsigned int>(right) & (kBits - 1u);
  return shift == 0 ? left : static_cast<T>((left << shift) | (left >> (kBits - shift)));
}
template <typename T> inline T opcode_rotate_right(T left, T right) {
  constexpr unsigned int kBits = sizeof(T) * 8u;
  const unsigned int shift = static_cast<unsigned int>(right) & (kBits - 1u);
  return shift == 0 ? left : static_cast<T>((left >> shift) | (left << (kBits - shift)));
}
template <typename T>
inline bool opcode_div_signed(T left, T right, T &result, std::uint32_t &trap_code) {
  if (right == 0) {
    trap_code = kTrapDivideByZero;
    return false;
  }
  using Signed = std::make_signed_t<T>;
  constexpr auto kMinValue = static_cast<Signed>(T{1} << (sizeof(T) * 8u - 1u));
  if (static_cast<Signed>(left) == kMinValue && static_cast<Signed>(right) == -1) {
    trap_code = kTrapIntegerOverflow;
    return false;
  }
  result = static_cast<T>(static_cast<Signed>(left) / static_cast<Signed>(right));
  trap_code = 0;
  return true;
}
template <typename T>
inline bool opcode_div_unsigned(T left, T right, T &result, std::uint32_t &trap_code) {
  if (right == 0) {
    trap_code = kTrapDivideByZero;
    return false;
  }
  result = static_cast<T>(left / right);
  trap_code = 0;
  return true;
}
template <typename T>
inline bool opcode_rem_signed(T left, T right, T &result, std::uint32_t &trap_code) {
  if (right == 0) {
    trap_code = kTrapDivideByZero;
    return false;
  }
  using Signed = std::make_signed_t<T>;
  constexpr auto kMinValue = static_cast<Signed>(T{1} << (sizeof(T) * 8u - 1u));
  if (static_cast<Signed>(left) == kMinValue && static_cast<Signed>(right) == -1) {
    result = 0;
    trap_code = 0;
    return true;
  }
  result = static_cast<T>(static_cast<Signed>(left) % static_cast<Signed>(right));
  trap_code = 0;
  return true;
}
template <typename T>
inline bool opcode_rem_unsigned(T left, T right, T &result, std::uint32_t &trap_code) {
  if (right == 0) {
    trap_code = kTrapDivideByZero;
    return false;
  }
  result = static_cast<T>(left % right);
  trap_code = 0;
  return true;
}
template <typename T> inline T opcode_extend8_signed(T value) {
  return static_cast<T>(static_cast<std::make_signed_t<T>>(static_cast<std::int8_t>(value)));
}
template <typename T> inline T opcode_extend16_signed(T value) {
  return static_cast<T>(static_cast<std::make_signed_t<T>>(static_cast<std::int16_t>(value)));
}
inline std::uint64_t opcode_extend32_signed(std::uint64_t value) {
  return static_cast<std::uint64_t>(static_cast<std::int64_t>(static_cast<std::int32_t>(value)));
}

template <typename T> inline T opcode_float_abs(T value) { return std::fabs(value); }
template <typename T> inline T opcode_float_neg(T value) { return -value; }
template <typename T> inline T opcode_float_ceil(T value) { return std::ceil(value); }
template <typename T> inline T opcode_float_floor(T value) { return std::floor(value); }
template <typename T> inline T opcode_float_trunc(T value) { return std::trunc(value); }
template <typename T> inline T opcode_float_nearest(T value) { return std::nearbyint(value); }
template <typename T> inline T opcode_float_sqrt(T value) { return std::sqrt(value); }
template <typename T> inline T opcode_float_div(T left, T right) { return left / right; }
template <typename T> inline T opcode_float_min(T left, T right) {
  if (std::isnan(left) || std::isnan(right)) {
    return std::numeric_limits<T>::quiet_NaN();
  }
  if (left == 0 && right == 0 && (std::signbit(left) || std::signbit(right))) {
    return static_cast<T>(-0.0);
  }
  return left < right ? left : right;
}
template <typename T> inline T opcode_float_max(T left, T right) {
  if (std::isnan(left) || std::isnan(right)) {
    return std::numeric_limits<T>::quiet_NaN();
  }
  if (left == 0 && right == 0 && (!std::signbit(left) || !std::signbit(right))) {
    return static_cast<T>(0.0);
  }
  return left > right ? left : right;
}
template <typename T> inline T opcode_float_copysign(T left, T right) {
  return std::copysign(left, right);
}

inline bool conversion_i32_wrap_i64(execution_context &current, std::uint32_t *&sp,
                                    std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint64_t, std::uint32_t>(current, sp, trap_code);
}

inline bool conversion_i32_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<float, true, 32>(current, sp, trap_code);
}

inline bool conversion_i32_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<float, false, 32>(current, sp, trap_code);
}

inline bool conversion_i32_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<double, true, 32>(current, sp, trap_code);
}

inline bool conversion_i32_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<double, false, 32>(current, sp, trap_code);
}

inline bool conversion_i64_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<float, true, 64>(current, sp, trap_code);
}

inline bool conversion_i64_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<float, false, 64>(current, sp, trap_code);
}

inline bool conversion_i64_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<double, true, 64>(current, sp, trap_code);
}

inline bool conversion_i64_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::trunc_checked<double, false, 64>(current, sp, trap_code);
}

inline bool conversion_i32_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<float, true, 32>(current, sp);
}

inline bool conversion_i32_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<float, false, 32>(current, sp);
}

inline bool conversion_i32_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<double, true, 32>(current, sp);
}

inline bool conversion_i32_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<double, false, 32>(current, sp);
}

inline bool conversion_i64_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<float, true, 64>(current, sp);
}

inline bool conversion_i64_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<float, false, 64>(current, sp);
}

inline bool conversion_i64_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<double, true, 64>(current, sp);
}

inline bool conversion_i64_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp) {
  return detail::trunc_saturating<double, false, 64>(current, sp);
}

inline bool conversion_i64_extend_i32_s(execution_context &current, std::uint32_t *&sp,
                                        std::uint32_t &trap_code) {
  return detail::conversion_cast<std::int32_t, std::uint64_t>(current, sp, trap_code);
}

inline bool conversion_i64_extend_i32_u(execution_context &current, std::uint32_t *&sp,
                                        std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint32_t, std::uint64_t>(current, sp, trap_code);
}

inline bool conversion_f32_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::int32_t, float>(current, sp, trap_code);
}

inline bool conversion_f32_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint32_t, float>(current, sp, trap_code);
}

inline bool conversion_f64_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::int32_t, double>(current, sp, trap_code);
}

inline bool conversion_f64_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint32_t, double>(current, sp, trap_code);
}

inline bool conversion_f32_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::int64_t, float>(current, sp, trap_code);
}

inline bool conversion_f32_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint64_t, float>(current, sp, trap_code);
}

inline bool conversion_f64_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::int64_t, double>(current, sp, trap_code);
}

inline bool conversion_f64_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                         std::uint32_t &trap_code) {
  return detail::conversion_cast<std::uint64_t, double>(current, sp, trap_code);
}

inline bool conversion_f64_promote_f32(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::conversion_cast<float, double>(current, sp, trap_code);
}

inline bool conversion_f32_demote_f64(execution_context &current, std::uint32_t *&sp,
                                       std::uint32_t &trap_code) {
  return detail::conversion_cast<double, float>(current, sp, trap_code);
}

inline bool conversion_identity(execution_context &, std::uint32_t *&, std::uint32_t &trap_code) {
  trap_code = 0;
  return true;
}

} // namespace fireball::wasm_runtime
