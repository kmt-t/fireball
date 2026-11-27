#pragma once
/** @file @brief InterpreterとJITが共有するWASM命令処理の宣言。
 * @details Runtime APIのalways_inline指定はLTOで命令呼出しを融合するための契約である。
 * 実装をヘッダへ戻さず、命令ごとの引数カーソルの退避・復元を避ける。
 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "annotation_read.hxx"
#include <cstdint>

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
// RPN expression protocol (REQ-097 D). The element codes mirror tier2_runtime/wasm/opcodes.py;
// the loader owns them.
constexpr std::uint32_t kRpnElemPushLocal = 0x00;
constexpr std::uint32_t kRpnElemPushImm = 0x01;
constexpr std::uint32_t kRpnElemEnd = 0x06;
constexpr std::uint32_t kRpnElemEndStack = 0x07;
constexpr std::uint32_t kRpnElemBinopBase = 0x10;
constexpr std::uint32_t kRpnElemUnaryBase = 0x40;
constexpr std::uint32_t kRpnBinopKindCount = 25;
constexpr std::uint32_t kRpnElemSpecBase = 0x80;
// Operand kinds and destinations of a specialised element (the order follows
// RPN_SPECIALISED_FORMS).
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

/** @brief 有効な命令カーソルをコード先頭からの位置へ変換する。 */
code_ip_t instruction_offset(const execution_context &current, const std::uint8_t *ip);

/** @brief 現在実行中の呼び出しフレームを参照する。 */
fireball_call_frame_native &active_frame(execution_context &current);
/** @brief 現在実行中の呼び出しフレームを参照する。 */
const fireball_call_frame_native &active_frame(const execution_context &current);

// The execution_context layout (size, trap_code, local_base) is asserted per pointer width in
// interpreter_abi.hxx, the single definition of the ABI values.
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
bool block_boundary(execution_context &current, code_ip_t ip, block_index_t block_index,
                    const std::uint8_t *&rel);
bool continue_to_block(execution_context &current, code_ip_t ip, block_index_t block_index,
                       const std::uint8_t *&rel);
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
void replace_u64_operands(std::uint32_t *&sp, std::uint64_t result, operand_words_t operand_words);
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
/** @brief 基本ブロック入口のInterpreter注釈プールを参照する。 */
const std::uint8_t *interpreter_rel_for_block_index(const fireball_call_frame_native &frame,
                                                    block_index_t block_index);

/** @brief JIT実行後のInterpreter注釈カーソルを復元する。 */
const std::uint8_t *interpreter_rel_after_jit_trace(const fireball_call_frame_native &frame,
                                                    block_index_t block_index,
                                                    annotation_offset_t consumed_bytes);
/** @brief 関数の終了を反映し、必要なら呼び出し元を復元する。 */
bool finish_current_function(execution_context &current, std::uint32_t *&local_base,
                             const std::uint8_t *&instruction_ip);
/** @brief `is_requested_block_boundary`に対応する実行状態または値を求める。 */
bool is_requested_block_boundary(const execution_context &current, code_ip_t ip);
/** @brief `record_loop_backedge`に対応する実行状態または値を求める。 */
bool record_loop_backedge(execution_context &current, code_ip_t source_ip, code_ip_t target_ip);
/** @brief The one loop threshold rule: a counted backedge yields once the count reaches the threshold. */
bool backedge_reaches_threshold(std::uint64_t count, std::uint32_t threshold);
/** @brief Counts a backward br for a JIT trace (the same record_loop_backedge as the handler), or
 * reports that the next count reaches the threshold; then nothing is counted and the handler counts
 * the br once. Returns true when the br was counted. */
bool count_jit_backedge(execution_context &current, code_ip_t source_ip,
                        block_index_t target_block_index);
/** @brief Records a CPS exit of the given kind at ip with the cursor rel and returns false. The
 * dispatch loop reads the kind: kRuntimeApiBoundary returns to the host, while kBlockBoundary runs
 * the Interpreter handler in the same loop. */
bool cps_exit_at(execution_context &current, code_ip_t ip, const std::uint8_t *rel,
                 std::uint32_t kind);

struct local_value_span {
  frame_word_offset_t offset;
  operand_words_t width;
};
/** @brief 検証済みローカル変数のスロット位置と幅を返す。 */
local_value_span local_span(const fireball_call_frame_native &frame, local_count_t index);
/** @brief WASMの分岐を適用し、次の命令位置を返す。 */
void branch(execution_context &current, std::uint32_t *&sp, block_index_t target_block_index,
            operand_words_t target_stack_base_words, operand_words_t result_words);

// Named opcode operations keep the API catalog readable and independently
// callable; no anonymous callable bodies are embedded in handler tables.
template <typename T> bool opcode_eqz(T value);

template <typename T> bool opcode_signed_lt(T left, T right);

template <typename T> bool opcode_signed_gt(T left, T right);

template <typename T> bool opcode_signed_le(T left, T right);

template <typename T> bool opcode_signed_ge(T left, T right);

template <typename T> T opcode_clz(T value);

template <typename T> T opcode_ctz(T value);

template <typename T> T opcode_popcount(T value);

template <typename T> T opcode_shift_left(T left, T right);

template <typename T> T opcode_shift_right_signed(T left, T right);

template <typename T> T opcode_shift_right_unsigned(T left, T right);

template <typename T> T opcode_rotate_left(T left, T right);

template <typename T> T opcode_rotate_right(T left, T right);

template <typename T> bool opcode_div_signed(T left, T right, T &result, std::uint32_t &trap_code);

template <typename T>
/** @brief `opcode_div_unsigned`のWASM数値演算を実行する。 */
bool opcode_div_unsigned(T left, T right, T &result, std::uint32_t &trap_code);

template <typename T> bool opcode_rem_signed(T left, T right, T &result, std::uint32_t &trap_code);

template <typename T>
/** @brief `opcode_rem_unsigned`のWASM数値演算を実行する。 */
bool opcode_rem_unsigned(T left, T right, T &result, std::uint32_t &trap_code);

template <typename T> T opcode_extend8_signed(T value);

template <typename T> T opcode_extend16_signed(T value);
/** @brief `opcode_extend32_signed`のWASM数値演算を実行する。 */
std::uint64_t opcode_extend32_signed(std::uint64_t value);

template <typename T> T opcode_float_abs(T value);

template <typename T> T opcode_float_neg(T value);

template <typename T> T opcode_float_ceil(T value);

template <typename T> T opcode_float_floor(T value);

template <typename T> T opcode_float_trunc(T value);

template <typename T> T opcode_float_nearest(T value);

template <typename T> T opcode_float_sqrt(T value);

template <typename T> T opcode_float_div(T left, T right);

template <typename T> T opcode_float_min(T left, T right);

template <typename T> T opcode_float_max(T left, T right);

template <typename T> T opcode_float_copysign(T left, T right);

// One-operation runtime APIs. These update interpreter state and never dispatch
// the next opcode; CPS handlers are thin adapters around this shared interface.

using runtime_api_pointer = bool (*)(execution_context *, const std::uint8_t *&, std::uint32_t *&,
                                     std::uint32_t *&, const std::uint8_t *&);
template <auto Operation>
/** @brief `runtime_i32_unary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_i32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel);

// Opcode semantics are declared beside each handler-table entry below.
/** @brief WASMの線形メモリアクセス範囲を判定する。 */
bool linear_memory_range_is_valid(const execution_context &current, std::uint64_t offset,
                                  std::uint32_t length);
/** @brief `conversion_i32_wrap_i64`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_wrap_i64(execution_context &current, std::uint32_t *&sp,
                             std::uint32_t &trap_code);
/** @brief `conversion_i32_trunc_f32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i32_trunc_f32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i32_trunc_f64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i32_trunc_f64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i64_trunc_f32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_f32_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i64_trunc_f32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_f32_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i64_trunc_f64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_f64_s(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i64_trunc_f64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_f64_u(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_i32_trunc_sat_f32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i32_trunc_sat_f32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i32_trunc_sat_f64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i32_trunc_sat_f64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i32_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i64_trunc_sat_f32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_sat_f32_s(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i64_trunc_sat_f32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_sat_f32_u(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i64_trunc_sat_f64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_sat_f64_s(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i64_trunc_sat_f64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_trunc_sat_f64_u(execution_context &current, std::uint32_t *&sp);
/** @brief `conversion_i64_extend_i32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_extend_i32_s(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code);
/** @brief `conversion_i64_extend_i32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_i64_extend_i32_u(execution_context &current, std::uint32_t *&sp,
                                 std::uint32_t &trap_code);
/** @brief `conversion_f32_convert_i32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f32_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f32_convert_i32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f32_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f64_convert_i32_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f64_convert_i32_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f64_convert_i32_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f64_convert_i32_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f32_convert_i64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f32_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f32_convert_i64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f32_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f64_convert_i64_s`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f64_convert_i64_s(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f64_convert_i64_u`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f64_convert_i64_u(execution_context &current, std::uint32_t *&sp,
                                  [[maybe_unused]] std::uint32_t &trap_code);
/** @brief `conversion_f64_promote_f32`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f64_promote_f32(execution_context &current, std::uint32_t *&sp,
                                std::uint32_t &trap_code);
/** @brief `conversion_f32_demote_f64`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_f32_demote_f64(execution_context &current, std::uint32_t *&sp,
                               std::uint32_t &trap_code);
/** @brief `conversion_identity`の数値変換を実行し、WASMの変換エラーを明示する。 */
bool conversion_identity(execution_context &, std::uint32_t *&, std::uint32_t &trap_code);

template <bool Indirect, bool DirectCps = false, bool JitEntry = false>
/** @brief `runtime_call`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_call(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
             std::uint32_t *&local_stack, [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_nop`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_nop(execution_context *, const std::uint8_t *&instruction_ip,
                                        [[maybe_unused]] std::uint32_t *&sp,
                                        [[maybe_unused]] std::uint32_t *&local_base,
                                        [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_else`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_else(execution_context *context,
                                         const std::uint8_t *&instruction_ip,
                                         [[maybe_unused]] std::uint32_t *&sp,
                                         [[maybe_unused]] std::uint32_t *&local_base,
                                         [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_block`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_block(execution_context *context,
                                          const std::uint8_t *&instruction_ip,
                                          [[maybe_unused]] std::uint32_t *&sp,
                                          [[maybe_unused]] std::uint32_t *&local_base,
                                          [[maybe_unused]] const std::uint8_t *&rel);

/** @brief `runtime_if`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool
runtime_if(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
           [[maybe_unused]] std::uint32_t *&local_base, [[maybe_unused]] const std::uint8_t *&rel);

/** @brief `runtime_br`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool
runtime_br(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
           [[maybe_unused]] std::uint32_t *&local_base, [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_br_if`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool runtime_br_if(execution_context *context,
                                          const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                          [[maybe_unused]] std::uint32_t *&local_base,
                                          [[maybe_unused]] const std::uint8_t *&rel);

// These helpers mutate only the local and operand state. The instruction
// wrapper advances ip after the operation succeeds.
/** @brief `runtime_local_get`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_local_get(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp, std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_local_set`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_local_set(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp, std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_local_tee`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_local_tee(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp, std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_global_get`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_global_get(execution_context *context,
                                               const std::uint8_t *&instruction_ip,
                                               std::uint32_t *&sp,
                                               [[maybe_unused]] std::uint32_t *&local_base,
                                               [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_global_set`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_global_set(execution_context *context,
                                               const std::uint8_t *&instruction_ip,
                                               std::uint32_t *&sp,
                                               [[maybe_unused]] std::uint32_t *&local_base,
                                               [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_drop`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_drop(execution_context *context,
                                         const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                         [[maybe_unused]] std::uint32_t *&local_base,
                                         [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_select`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_select(execution_context *context,
                                           const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                           [[maybe_unused]] std::uint32_t *&local_base,
                                           [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_end`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool
runtime_end(execution_context *context, const std::uint8_t *&instruction_ip,
            [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
            [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_return`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool
runtime_return(execution_context *context, const std::uint8_t *&instruction_ip,
               [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
               [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_br_table`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
template <bool Direct>
[[gnu::always_inline]] bool
runtime_br_table(execution_context *context, const std::uint8_t *&instruction_ip,
                 std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                 [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_i32_const`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_i32_const(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp,
                                              [[maybe_unused]] std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation>
/** @brief `runtime_i32_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_i32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation>
/** @brief
   `runtime_i32_checked_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_i32_checked_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                           std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                           [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation, bool ResultIsBool>
/** @brief `runtime_i64_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_i64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation, bool ResultIsBool>
/** @brief
   `runtime_i64_checked_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_i64_checked_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                           std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                           [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation, bool ResultIsBool>
/** @brief `runtime_i64_unary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_i64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation, bool ResultIsBool>
/** @brief `runtime_f32_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_f32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation, bool ResultIsBool>
/** @brief `runtime_f64_binary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_f64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation>
/** @brief `runtime_f32_unary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_f32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel);

template <auto Operation>
/** @brief `runtime_f64_unary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_f64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel);
template <bool (*Operation)(execution_context &, std::uint32_t *&, std::uint32_t &)>
/** @brief `runtime_conversion`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_conversion(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                   [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_i64_const`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_i64_const(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp,
                                              [[maybe_unused]] std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_f32_const`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_f32_const(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp,
                                              [[maybe_unused]] std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `runtime_f64_const`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_f64_const(execution_context *context,
                                              const std::uint8_t *&instruction_ip,
                                              std::uint32_t *&sp,
                                              [[maybe_unused]] std::uint32_t *&local_base,
                                              [[maybe_unused]] const std::uint8_t *&rel);
template <std::uint32_t Width> std::uint64_t sign_extend_memory_value(std::uint64_t value);

template <std::uint32_t Width, std::uint32_t ResultWords, bool Signed>
/** @brief
   `runtime_memory_load_decoded`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_memory_load_decoded(execution_context *context, std::uint32_t *&sp,
                            [[maybe_unused]] std::uint32_t *&local_base,
                            const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                            code_ip_t next_pc, std::uint32_t offset, const std::uint8_t *rel);

template <std::uint32_t Width, std::uint32_t ResultWords, bool Signed>
/** @brief `runtime_memory_load`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_memory_load(execution_context *context,
                                                const std::uint8_t *&instruction_ip,
                                                std::uint32_t *&sp, std::uint32_t *&local_base,
                                                [[maybe_unused]] const std::uint8_t *&rel);

template <std::uint32_t Width, std::uint32_t ValueWords>
/** @brief
   `runtime_memory_store_decoded`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_memory_store_decoded(execution_context *context, std::uint32_t *&sp,
                             [[maybe_unused]] std::uint32_t *&local_base,
                             const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                             code_ip_t next_pc, std::uint32_t offset, const std::uint8_t *rel);

template <std::uint32_t Width, std::uint32_t ValueWords>
/** @brief `runtime_memory_store`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_memory_store(execution_context *context,
                                                 const std::uint8_t *&instruction_ip,
                                                 std::uint32_t *&sp, std::uint32_t *&local_base,
                                                 [[maybe_unused]] const std::uint8_t *&rel);
template <bool (*Operation)(execution_context &, std::uint32_t *&)>
/** @brief
   `runtime_fc_saturating_conversion_decoded`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_fc_saturating_conversion_decoded(execution_context *context,
                                                                     std::uint32_t *&sp);
template <bool (*Operation)(execution_context &, std::uint32_t *&)>
/** @brief
   `runtime_fc_saturating_conversion`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_fc_saturating_conversion(execution_context *context, const std::uint8_t *&instruction_ip,
                                 std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                                 [[maybe_unused]] const std::uint8_t *&rel);

/** @brief
 * `runtime_fc_memory_copy_decoded`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_fc_memory_copy_decoded(execution_context *context,
                                                           std::uint32_t *&sp,
                                                           const std::uint8_t *&instruction_ip,
                                                           code_ip_t source_ip, code_ip_t next_pc,
                                                           const std::uint8_t *rel);

/** @brief
 * `runtime_fc_memory_copy`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_fc_memory_copy(execution_context *context,
                                                   const std::uint8_t *&instruction_ip,
                                                   std::uint32_t *&sp,
                                                   [[maybe_unused]] std::uint32_t *&local_base,
                                                   [[maybe_unused]] const std::uint8_t *&rel);

/** @brief
 * `runtime_fc_memory_fill_decoded`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_fc_memory_fill_decoded(execution_context *context,
                                                           std::uint32_t *&sp,
                                                           const std::uint8_t *&instruction_ip,
                                                           code_ip_t source_ip, code_ip_t next_pc,
                                                           const std::uint8_t *rel);

/** @brief
 * `runtime_fc_memory_fill`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool runtime_fc_memory_fill(execution_context *context,
                                                   const std::uint8_t *&instruction_ip,
                                                   std::uint32_t *&sp,
                                                   [[maybe_unused]] std::uint32_t *&local_base,
                                                   [[maybe_unused]] const std::uint8_t *&rel);
/** @brief
 * `runtime_memory_manager_api_boundary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool
runtime_memory_manager_api_boundary(execution_context *context, const std::uint8_t *&instruction_ip,
                                    [[maybe_unused]] std::uint32_t *&sp,
                                    [[maybe_unused]] std::uint32_t *&local_base,
                                    const std::uint8_t *&rel);

/** @brief A block head whose record is not UNOBSERVED leaves the CPS chain, so the dispatch
 * judges it (a trace reference is looked up, an OBSERVED head is observed). This rule applies to
 * every block transfer. */
inline bool block_record_needs_judgment(std::uint8_t reference) {
  return reference != FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
}

#if defined(FB_BENCH_WASI_STUB)
/** @brief Benchmark-only C++ stub for WASI fd_write(fd, iovs, iovs_len, nwritten) -> errno. */
inline bool bench_wasi_fd_write_stub(execution_context &current, std::uint32_t *&sp) {
  auto *mem = current.linear_memory_host_base;
  const auto mem_size = current.linear_memory_size;
  if (mem == nullptr) {
    return false;
  }
  const auto iovs_ptr = sp[-3];
  const auto iovs_len = sp[-2];
  const auto nwritten_ptr = sp[-1];
  if (static_cast<std::uint64_t>(iovs_ptr) + static_cast<std::uint64_t>(iovs_len) * 8u >
          mem_size ||
      static_cast<std::uint64_t>(nwritten_ptr) + 4u > mem_size) {
    return false;
  }
  std::uint32_t total = 0;
  for (std::uint32_t i = 0; i < iovs_len; ++i) {
    const std::uint64_t len_off =
        static_cast<std::uint64_t>(iovs_ptr) + static_cast<std::uint64_t>(i) * 8u + 4u;
    const auto len =
        static_cast<std::uint32_t>(mem[len_off]) |
        (static_cast<std::uint32_t>(mem[len_off + 1u]) << 8) |
        (static_cast<std::uint32_t>(mem[len_off + 2u]) << 16) |
        (static_cast<std::uint32_t>(mem[len_off + 3u]) << 24);
    total += len;
  }
  mem[nwritten_ptr] = static_cast<std::uint8_t>(total);
  mem[nwritten_ptr + 1u] = static_cast<std::uint8_t>(total >> 8);
  mem[nwritten_ptr + 2u] = static_cast<std::uint8_t>(total >> 16);
  mem[nwritten_ptr + 3u] = static_cast<std::uint8_t>(total >> 24);
  sp -= 3;
  sp[-1] = 0;
  return true;
}
#endif

} // namespace fireball::wasm_runtime
