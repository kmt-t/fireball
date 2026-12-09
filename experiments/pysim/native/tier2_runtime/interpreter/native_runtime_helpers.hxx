#pragma once
/** @file @brief InterpreterとJITが共有する境界制御・スタック・演算ヘルパの宣言。 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "annotation_read.hxx"
#include <bit>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <type_traits>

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
code_ip_t instruction_offset(const execution_context &current, const std::uint8_t *ip);

/** @brief 現在実行中の呼び出しフレームを参照する。 */
fireball_call_frame_native &active_frame(execution_context &current);
/** @brief 現在実行中の呼び出しフレームを参照する。 */
const fireball_call_frame_native &active_frame(const execution_context &current);

/** @brief CPSの実行境界理由を状態へ記録する。 */
void record_cps_exit(execution_context &current, std::uint32_t kind);
/** @brief 記録されたCPSの実行境界理由を取得する。 */
std::uint32_t cps_exit_kind(const execution_context &current);
/** @brief 未処理の実行境界が記録されているかを調べる。 */
bool cps_exit_pending(const execution_context &current);
/** @brief 処理済みの実行境界記録を消去する。 */
void clear_cps_exit(execution_context &current);
/** @brief `runtime_api_boundary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_api_boundary(execution_context &current, code_ip_t ip,
                                                 const std::uint8_t *rel);
bool block_boundary(execution_context &current, code_ip_t ip,
                    const fireball_wasm_block_execution_view_native *block,
                    const std::uint8_t *&rel);
const fireball_wasm_block_execution_view_native &
set_block_cursor_direct(execution_context &current, code_ip_t ip,
                        const fireball_wasm_block_execution_view_native *block,
                        const std::uint8_t *&rel);
void exit_block_boundary(execution_context &current);
template <bool Direct>
inline bool transfer_to_block(execution_context &current, code_ip_t ip,
                              const fireball_wasm_block_execution_view_native *block,
                              const std::uint8_t *&rel, bool backedge);
bool continue_to_block(execution_context &current, code_ip_t ip,
                       const fireball_wasm_block_execution_view_native *block,
                       const std::uint8_t *&rel);
bool continue_within_block(execution_context &current, code_ip_t ip, const std::uint8_t *&rel);
/** @brief WASM関数の完了を記録する。 */
bool complete(execution_context &current);
/** @brief WASMのtrap理由を記録し、通常継続を停止する。 */
bool trap(execution_context &current, std::uint32_t code, code_ip_t ip);
/** @brief `debug_stop`に対応する実行状態または値を求める。 */
bool debug_stop(execution_context &current);

/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
void pop(execution_context &current, std::uint32_t *&sp, std::uint32_t &value);
/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
void push(execution_context &current, std::uint32_t *&sp, std::uint32_t value);
/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
void pop_u64(execution_context &current, std::uint32_t *&sp, std::uint64_t &value);
/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
void push_u64(execution_context &current, std::uint32_t *&sp, std::uint64_t value);
/** @brief `combine_u64`に対応する実行状態または値を求める。 */
std::uint64_t combine_u64(std::uint32_t low, std::uint32_t high);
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
float f32_from_bits(std::uint32_t value);
/** @brief `f32_to_bits`に対応する実行状態または値を求める。 */
std::uint32_t f32_to_bits(float value);
/** @brief `f64_from_bits`に対応する実行状態または値を求める。 */
double f64_from_bits(std::uint64_t value);
/** @brief `f64_to_bits`に対応する実行状態または値を求める。 */
std::uint64_t f64_to_bits(double value);
/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
void pop_f32(execution_context &current, std::uint32_t *&sp, float &value);
/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
void push_f32(execution_context &current, std::uint32_t *&sp, float value);
/** @brief 検証済みの下限をassertし、共有オペランドスタックから値を取り出す。 */
void pop_f64(execution_context &current, std::uint32_t *&sp, double &value);
/** @brief 関数入口で保証した上限をassertし、共有オペランドスタックへ値を積む。 */
void push_f64(execution_context &current, std::uint32_t *&sp, double value);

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

/** @brief JIT実行後のInterpreter注釈カーソルを復元する。 */
const std::uint8_t *interpreter_rel_after_jit_trace(const fireball_call_frame_native &frame,
                                                    block_index_t block_index,
                                                    annotation_offset_t consumed_bytes);
/** @brief 関数の終了を反映し、必要なら呼び出し元を復元する。 */
bool finish_current_function(execution_context &current, std::uint32_t *&local_base,
                             const std::uint8_t *&instruction_ip);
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
/** @brief `is_requested_block_boundary`に対応する実行状態または値を求める。 */
bool is_requested_block_boundary(const execution_context &current, code_ip_t ip);
/** @brief `record_loop_backedge`に対応する実行状態または値を求める。 */
bool record_loop_backedge(execution_context &current, code_ip_t source_ip, code_ip_t target_ip);
/** @brief The one loop threshold rule: a counted backedge yields once the count reaches the
 * threshold. */
bool backedge_reaches_threshold(std::uint64_t count, std::uint32_t threshold);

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
/** @brief Counts a backward br for a JIT trace (the same record_loop_backedge as the handler), or
 * reports that the next count reaches the threshold; then nothing is counted and the handler counts
 * the br once. Returns true when the br was counted. */
bool count_jit_backedge(execution_context &current, code_ip_t source_ip,
                        block_index_t target_block_index);
/** @brief Records a CPS exit of the given kind at ip with the cursor rel and returns false. */
bool cps_exit_at(execution_context &current, code_ip_t ip, const std::uint8_t *rel,
                 std::uint32_t kind);
/** @brief WASMの分岐を適用し、次の命令位置を返す。 */
void branch(execution_context &current, std::uint32_t *&sp, block_index_t target_block_index,
            operand_words_t target_stack_base_words, operand_words_t result_words);
/** @brief WASMの線形メモリアクセス範囲を判定する。 */
bool linear_memory_range_is_valid(const execution_context &current, std::uint64_t offset,
                                  std::uint32_t length);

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
std::uint64_t opcode_extend32_signed(std::uint64_t value);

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

bool conversion_i32_wrap_i64(execution_context &current, std::uint32_t *&sp,
                             std::uint32_t &trap_code);
bool conversion_i32_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i32_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i32_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i32_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i64_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i64_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i64_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i64_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_i32_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp);
bool conversion_i32_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp);
bool conversion_i32_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp);
bool conversion_i32_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp);
bool conversion_i64_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp);
bool conversion_i64_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp);
bool conversion_i64_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp);
bool conversion_i64_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp);
bool conversion_i64_extend_i32_s(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code);
bool conversion_i64_extend_i32_u(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code);
bool conversion_f32_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f32_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f64_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f64_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f32_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f32_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f64_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f64_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
bool conversion_f64_promote_f32(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
bool conversion_f32_demote_f64(execution_context &current, std::uint32_t *&sp,
                               std::uint32_t &trap_code);
bool conversion_identity(execution_context &, std::uint32_t *&, std::uint32_t &trap_code);

} // namespace fireball::wasm_runtime
