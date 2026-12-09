#pragma once
/** @file @brief InterpreterとJITが共有するWASM命令処理の宣言。
 * @details Runtime APIのalways_inline指定はLTOで命令呼出しを融合するための契約である。
 * 実装をヘッダへ戻さず、命令ごとの引数カーソルの退避・復元を避ける。
 */
#include "native_runtime_helpers.hxx"
#include <algorithm>
#include <cassert>
#include <cstring>

namespace fireball::wasm_runtime {

// One-operation runtime APIs. These update interpreter state and never dispatch
// the next opcode.

template <auto Operation>
/** @brief `runtime_i32_unary`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_i32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                  std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                  [[maybe_unused]] const std::uint8_t *&rel);

template <bool Indirect, bool DirectCps = false, bool JitEntry = false>
/** @brief `runtime_call`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
[[gnu::always_inline]] bool
runtime_call(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
             std::uint32_t *&local_stack, [[maybe_unused]] const std::uint8_t *&rel);
enum class direct_branch_status : std::uint8_t {
  kContinue = 0,
  kFinishFunction = 1,
  kYield = 2,
};

enum class direct_return_status : std::uint8_t {
  kContinue = 0,
  kBoundary = 1,
  kYield = 2,
};

/** @brief `exec_unreachable`の一操作を実行し、trapを記録してfalseを返す。 */
[[gnu::always_inline]] bool exec_unreachable(execution_context *context,
                                             const std::uint8_t *&instruction_ip,
                                             [[maybe_unused]] std::uint32_t *&sp,
                                             [[maybe_unused]] std::uint32_t *&local_base,
                                             [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `exec_nop`の一操作を実行し、通常継続ならtrueを返す。 */
[[gnu::always_inline]] bool exec_nop(execution_context *, const std::uint8_t *&instruction_ip,
                                     [[maybe_unused]] std::uint32_t *&sp,
                                     [[maybe_unused]] std::uint32_t *&local_base,
                                     [[maybe_unused]] const std::uint8_t *&rel);
/** @brief `exec_block`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_block(execution_context *context, const std::uint8_t *&instruction_ip,
           [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
           const std::uint8_t *&rel);
/** @brief `exec_loop`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_loop(execution_context *context, const std::uint8_t *&instruction_ip,
          [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
          const std::uint8_t *&rel);
/** @brief `exec_if`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct>
#define FIREBALL_DECLARE_EXEC(NAME)                                                                \
  [[gnu::always_inline]] bool NAME(execution_context *context,                                     \
                                   const std::uint8_t *&instruction_ip, std::uint32_t *&sp,        \
                                   std::uint32_t *&local_base, const std::uint8_t *&rel)

FIREBALL_DECLARE_EXEC(exec_if);
/** @brief `exec_else`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_else(execution_context *context, const std::uint8_t *&instruction_ip,
          [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
          const std::uint8_t *&rel);
/** @brief `exec_end`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_end(execution_context *context, const std::uint8_t *&instruction_ip,
         [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
         const std::uint8_t *&rel);
/** @brief `exec_br`のDirect経路を実行する。 */
[[gnu::always_inline]] direct_branch_status exec_br_direct(execution_context *context,
                                                           const std::uint8_t *&instruction_ip,
                                                           std::uint32_t *&sp,
                                                           const std::uint8_t *&rel);
/** @brief `exec_br`の通常経路を実行する。 */
template <bool Direct> FIREBALL_DECLARE_EXEC(exec_br);
/** @brief `exec_br_if`のDirect経路を実行する。 */
[[gnu::always_inline]] direct_branch_status exec_br_if_direct(execution_context *context,
                                                              const std::uint8_t *&instruction_ip,
                                                              std::uint32_t *&sp,
                                                              const std::uint8_t *&rel);
/** @brief `exec_br_if`の通常経路を実行する。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_br_if(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
           [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel);
/** @brief `exec_br_table`の一操作を実行する。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_br_table(execution_context *context, const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
              [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel);
/** @brief `exec_return`のDirect経路を実行する。 */
[[gnu::always_inline]] direct_return_status exec_return_direct(execution_context *context,
                                                               const std::uint8_t *&instruction_ip,
                                                               const std::uint8_t *&rel);
/** @brief `exec_return`の通常経路を実行する。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_return(execution_context *context, const std::uint8_t *&instruction_ip,
            [[maybe_unused]] std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
            const std::uint8_t *&rel);
/** @brief `exec_call`の一操作を実行する（Direct時はポインタ直結高速経路）。 */
template <bool Direct> FIREBALL_DECLARE_EXEC(exec_call);
/** @brief `exec_call_indirect`の一操作を実行する。 */
template <bool Direct>
[[gnu::always_inline]] bool
exec_call_indirect(execution_context *context, const std::uint8_t *&instruction_ip,
                   std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel);
/** @brief `exec_local_get`のDirect経路を実行する。 */
[[gnu::always_inline]] bool exec_local_get_direct(execution_context *context,
                                                  const std::uint8_t *&instruction_ip,
                                                  std::uint32_t *&sp, const std::uint8_t *&rel,
                                                  std::uint16_t &rpn_distance);
FIREBALL_DECLARE_EXEC(exec_local_get);
FIREBALL_DECLARE_EXEC(exec_local_set);
FIREBALL_DECLARE_EXEC(exec_local_tee);
/** @brief direct経路の関数境界yield状態を設定する。 */
[[gnu::always_inline]] void runtime_br_yield_direct(execution_context *context,
                                                    const std::uint8_t *instruction_ip,
                                                    std::uint32_t *sp, const std::uint8_t *rel);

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
/** @brief `runtime_memory_size`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_memory_size(execution_context *context,
                                                const std::uint8_t *&instruction_ip,
                                                [[maybe_unused]] std::uint32_t *&sp,
                                                [[maybe_unused]] std::uint32_t *&local_base,
                                                const std::uint8_t *&rel);
/** @brief `runtime_memory_grow`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
[[gnu::always_inline]] bool runtime_memory_grow(execution_context *context,
                                                const std::uint8_t *&instruction_ip,
                                                [[maybe_unused]] std::uint32_t *&sp,
                                                [[maybe_unused]] std::uint32_t *&local_base,
                                                const std::uint8_t *&rel);

// 1-to-1 per-instruction Runtime APIs.
FIREBALL_DECLARE_EXEC(exec_i32_load);
FIREBALL_DECLARE_EXEC(exec_i64_load);
FIREBALL_DECLARE_EXEC(exec_f32_load);
FIREBALL_DECLARE_EXEC(exec_f64_load);
FIREBALL_DECLARE_EXEC(exec_i32_load8_s);
FIREBALL_DECLARE_EXEC(exec_i32_load8_u);
FIREBALL_DECLARE_EXEC(exec_i32_load16_s);
FIREBALL_DECLARE_EXEC(exec_i32_load16_u);
FIREBALL_DECLARE_EXEC(exec_i64_load8_s);
FIREBALL_DECLARE_EXEC(exec_i64_load8_u);
FIREBALL_DECLARE_EXEC(exec_i64_load16_s);
FIREBALL_DECLARE_EXEC(exec_i64_load16_u);
FIREBALL_DECLARE_EXEC(exec_i64_load32_s);
FIREBALL_DECLARE_EXEC(exec_i64_load32_u);
FIREBALL_DECLARE_EXEC(exec_i32_store);
FIREBALL_DECLARE_EXEC(exec_i64_store);
FIREBALL_DECLARE_EXEC(exec_f32_store);
FIREBALL_DECLARE_EXEC(exec_f64_store);
FIREBALL_DECLARE_EXEC(exec_i32_store8);
FIREBALL_DECLARE_EXEC(exec_i32_store16);
FIREBALL_DECLARE_EXEC(exec_i64_store8);
FIREBALL_DECLARE_EXEC(exec_i64_store16);
FIREBALL_DECLARE_EXEC(exec_i64_store32);
FIREBALL_DECLARE_EXEC(exec_i32_eqz);
FIREBALL_DECLARE_EXEC(exec_i32_eq);
FIREBALL_DECLARE_EXEC(exec_i32_ne);
FIREBALL_DECLARE_EXEC(exec_i32_lt_s);
FIREBALL_DECLARE_EXEC(exec_i32_lt_u);
FIREBALL_DECLARE_EXEC(exec_i32_gt_s);
FIREBALL_DECLARE_EXEC(exec_i32_gt_u);
FIREBALL_DECLARE_EXEC(exec_i32_le_s);
FIREBALL_DECLARE_EXEC(exec_i32_le_u);
FIREBALL_DECLARE_EXEC(exec_i32_ge_s);
FIREBALL_DECLARE_EXEC(exec_i32_ge_u);
FIREBALL_DECLARE_EXEC(exec_i64_eqz);
FIREBALL_DECLARE_EXEC(exec_i64_eq);
FIREBALL_DECLARE_EXEC(exec_i64_ne);
FIREBALL_DECLARE_EXEC(exec_i64_lt_s);
FIREBALL_DECLARE_EXEC(exec_i64_lt_u);
FIREBALL_DECLARE_EXEC(exec_i64_gt_s);
FIREBALL_DECLARE_EXEC(exec_i64_gt_u);
FIREBALL_DECLARE_EXEC(exec_i64_le_s);
FIREBALL_DECLARE_EXEC(exec_i64_le_u);
FIREBALL_DECLARE_EXEC(exec_i64_ge_s);
FIREBALL_DECLARE_EXEC(exec_i64_ge_u);
FIREBALL_DECLARE_EXEC(exec_f32_eq);
FIREBALL_DECLARE_EXEC(exec_f32_ne);
FIREBALL_DECLARE_EXEC(exec_f32_lt);
FIREBALL_DECLARE_EXEC(exec_f32_gt);
FIREBALL_DECLARE_EXEC(exec_f32_le);
FIREBALL_DECLARE_EXEC(exec_f32_ge);
FIREBALL_DECLARE_EXEC(exec_f64_eq);
FIREBALL_DECLARE_EXEC(exec_f64_ne);
FIREBALL_DECLARE_EXEC(exec_f64_lt);
FIREBALL_DECLARE_EXEC(exec_f64_gt);
FIREBALL_DECLARE_EXEC(exec_f64_le);
FIREBALL_DECLARE_EXEC(exec_f64_ge);
FIREBALL_DECLARE_EXEC(exec_i32_clz);
FIREBALL_DECLARE_EXEC(exec_i32_ctz);
FIREBALL_DECLARE_EXEC(exec_i32_popcnt);
FIREBALL_DECLARE_EXEC(exec_i32_add);
FIREBALL_DECLARE_EXEC(exec_i32_sub);
FIREBALL_DECLARE_EXEC(exec_i32_mul);
FIREBALL_DECLARE_EXEC(exec_i32_div_s);
FIREBALL_DECLARE_EXEC(exec_i32_div_u);
FIREBALL_DECLARE_EXEC(exec_i32_rem_s);
FIREBALL_DECLARE_EXEC(exec_i32_rem_u);
FIREBALL_DECLARE_EXEC(exec_i32_and);
FIREBALL_DECLARE_EXEC(exec_i32_or);
FIREBALL_DECLARE_EXEC(exec_i32_xor);
FIREBALL_DECLARE_EXEC(exec_i32_shl);
FIREBALL_DECLARE_EXEC(exec_i32_shr_s);
FIREBALL_DECLARE_EXEC(exec_i32_shr_u);
FIREBALL_DECLARE_EXEC(exec_i32_rotl);
FIREBALL_DECLARE_EXEC(exec_i32_rotr);
FIREBALL_DECLARE_EXEC(exec_i64_clz);
FIREBALL_DECLARE_EXEC(exec_i64_ctz);
FIREBALL_DECLARE_EXEC(exec_i64_popcnt);
FIREBALL_DECLARE_EXEC(exec_i64_add);
FIREBALL_DECLARE_EXEC(exec_i64_sub);
FIREBALL_DECLARE_EXEC(exec_i64_mul);
FIREBALL_DECLARE_EXEC(exec_i64_div_s);
FIREBALL_DECLARE_EXEC(exec_i64_div_u);
FIREBALL_DECLARE_EXEC(exec_i64_rem_s);
FIREBALL_DECLARE_EXEC(exec_i64_rem_u);
FIREBALL_DECLARE_EXEC(exec_i64_and);
FIREBALL_DECLARE_EXEC(exec_i64_or);
FIREBALL_DECLARE_EXEC(exec_i64_xor);
FIREBALL_DECLARE_EXEC(exec_i64_shl);
FIREBALL_DECLARE_EXEC(exec_i64_shr_s);
FIREBALL_DECLARE_EXEC(exec_i64_shr_u);
FIREBALL_DECLARE_EXEC(exec_i64_rotl);
FIREBALL_DECLARE_EXEC(exec_i64_rotr);
FIREBALL_DECLARE_EXEC(exec_f32_abs);
FIREBALL_DECLARE_EXEC(exec_f32_neg);
FIREBALL_DECLARE_EXEC(exec_f32_ceil);
FIREBALL_DECLARE_EXEC(exec_f32_floor);
FIREBALL_DECLARE_EXEC(exec_f32_trunc);
FIREBALL_DECLARE_EXEC(exec_f32_nearest);
FIREBALL_DECLARE_EXEC(exec_f32_sqrt);
FIREBALL_DECLARE_EXEC(exec_f32_add);
FIREBALL_DECLARE_EXEC(exec_f32_sub);
FIREBALL_DECLARE_EXEC(exec_f32_mul);
FIREBALL_DECLARE_EXEC(exec_f32_div);
FIREBALL_DECLARE_EXEC(exec_f32_min);
FIREBALL_DECLARE_EXEC(exec_f32_max);
FIREBALL_DECLARE_EXEC(exec_f32_copysign);
FIREBALL_DECLARE_EXEC(exec_f64_abs);
FIREBALL_DECLARE_EXEC(exec_f64_neg);
FIREBALL_DECLARE_EXEC(exec_f64_ceil);
FIREBALL_DECLARE_EXEC(exec_f64_floor);
FIREBALL_DECLARE_EXEC(exec_f64_trunc);
FIREBALL_DECLARE_EXEC(exec_f64_nearest);
FIREBALL_DECLARE_EXEC(exec_f64_sqrt);
FIREBALL_DECLARE_EXEC(exec_f64_add);
FIREBALL_DECLARE_EXEC(exec_f64_sub);
FIREBALL_DECLARE_EXEC(exec_f64_mul);
FIREBALL_DECLARE_EXEC(exec_f64_div);
FIREBALL_DECLARE_EXEC(exec_f64_min);
FIREBALL_DECLARE_EXEC(exec_f64_max);
FIREBALL_DECLARE_EXEC(exec_f64_copysign);
FIREBALL_DECLARE_EXEC(exec_i32_wrap_i64);
/** @brief
 * `exec_i32_trunc_f32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_trunc_f32_s);
/** @brief
 * `exec_i32_trunc_f32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_trunc_f32_u);
/** @brief
 * `exec_i32_trunc_f64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_trunc_f64_s);
/** @brief
 * `exec_i32_trunc_f64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_trunc_f64_u);
/** @brief
 * `exec_i64_extend_i32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_extend_i32_s);
/** @brief
 * `exec_i64_extend_i32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_extend_i32_u);
/** @brief
 * `exec_i64_trunc_f32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_trunc_f32_s);
/** @brief
 * `exec_i64_trunc_f32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_trunc_f32_u);
/** @brief
 * `exec_i64_trunc_f64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_trunc_f64_s);
/** @brief
 * `exec_i64_trunc_f64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_trunc_f64_u);
/** @brief
 * `exec_f32_convert_i32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f32_convert_i32_s);
/** @brief
 * `exec_f32_convert_i32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f32_convert_i32_u);
/** @brief
 * `exec_f32_convert_i64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f32_convert_i64_s);
/** @brief
 * `exec_f32_convert_i64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f32_convert_i64_u);
/** @brief
 * `exec_f32_demote_f64`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f32_demote_f64);
/** @brief
 * `exec_f64_convert_i32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f64_convert_i32_s);
/** @brief
 * `exec_f64_convert_i32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f64_convert_i32_u);
/** @brief
 * `exec_f64_convert_i64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f64_convert_i64_s);
/** @brief
 * `exec_f64_convert_i64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f64_convert_i64_u);
/** @brief
 * `exec_f64_promote_f32`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_f64_promote_f32);
/** @brief
 * `exec_i32_reinterpret_f32`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_i32_reinterpret_f32);
/** @brief
 * `exec_i64_reinterpret_f64`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_i64_reinterpret_f64);
/** @brief
 * `exec_f32_reinterpret_i32`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_f32_reinterpret_i32);
/** @brief
 * `exec_f64_reinterpret_i64`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_f64_reinterpret_i64);
/** @brief
 * `exec_i32_extend8_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_extend8_s);
/** @brief
 * `exec_i32_extend16_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i32_extend16_s);
/** @brief
 * `exec_i64_extend8_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_extend8_s);
/** @brief
 * `exec_i64_extend16_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_extend16_s);
/** @brief
 * `exec_i64_extend32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。 */
FIREBALL_DECLARE_EXEC(exec_i64_extend32_s);
/** @brief
 * `exec_fc_i32_trunc_sat_f32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i32_trunc_sat_f32_s);
/** @brief
 * `exec_fc_i32_trunc_sat_f32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i32_trunc_sat_f32_u);
/** @brief
 * `exec_fc_i32_trunc_sat_f64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i32_trunc_sat_f64_s);
/** @brief
 * `exec_fc_i32_trunc_sat_f64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i32_trunc_sat_f64_u);
/** @brief
 * `exec_fc_i64_trunc_sat_f32_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i64_trunc_sat_f32_s);
/** @brief
 * `exec_fc_i64_trunc_sat_f32_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i64_trunc_sat_f32_u);
/** @brief
 * `exec_fc_i64_trunc_sat_f64_s`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i64_trunc_sat_f64_s);
/** @brief
 * `exec_fc_i64_trunc_sat_f64_u`の一操作を実行し、通常継続ならtrue、trapまたは境界ならfalseを返す。
 */
FIREBALL_DECLARE_EXEC(exec_fc_i64_trunc_sat_f64_u);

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
  if (static_cast<std::uint64_t>(iovs_ptr) + static_cast<std::uint64_t>(iovs_len) * 8u > mem_size ||
      static_cast<std::uint64_t>(nwritten_ptr) + 4u > mem_size) {
    return false;
  }
  std::uint32_t total = 0;
  for (std::uint32_t i = 0; i < iovs_len; ++i) {
    const std::uint64_t len_off =
        static_cast<std::uint64_t>(iovs_ptr) + static_cast<std::uint64_t>(i) * 8u + 4u;
    const auto len = static_cast<std::uint32_t>(mem[len_off]) |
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

#undef FIREBALL_DECLARE_EXEC

inline constexpr std::uint32_t kLinearAddressHighBit = 0x8000'0000u;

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

bool check_indirect_signature(execution_context &current, code_ip_t source_ip,
                              const fireball_wasm_module_execution_view_native &module,
                              type_index_t expected_type_index, type_index_t actual_type_index);

template <bool Direct>
inline bool exec_block(execution_context *context, const std::uint8_t *&instruction_ip,
                       [[maybe_unused]] std::uint32_t *&sp,
                       [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
  if constexpr (Direct) {
    instruction_ip += 2;
    return true;
  } else {
    instruction_ip += 2;
    return continue_within_block(*context, instruction_offset(*context, instruction_ip), rel);
  }
}

template <bool Direct>
inline bool exec_loop(execution_context *context, const std::uint8_t *&instruction_ip,
                      [[maybe_unused]] std::uint32_t *&sp,
                      [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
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
inline bool exec_if(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                    const std::uint8_t *&rel) {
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
inline bool exec_else(execution_context *context, const std::uint8_t *&instruction_ip,
                      [[maybe_unused]] std::uint32_t *&sp,
                      [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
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
inline bool exec_end(execution_context *context, const std::uint8_t *&instruction_ip,
                     [[maybe_unused]] std::uint32_t *&sp,
                     [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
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

/**
 * @brief 分岐先の基本ブロックへ継続する。分岐先が関数の境界なら関数の終了を処理する。
 * @details br、br_if、br_table が共有する末尾。後方分岐は継続前にループの戻りを記録する。
 */
template <bool Direct>
inline bool continue_at_branch_target(execution_context &current,
                                      const std::uint8_t *&instruction_ip,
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

template <bool Direct>
inline bool exec_br(execution_context *context, const std::uint8_t *&instruction_ip,
                    std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                    const std::uint8_t *&rel) {
  auto &current = *context;
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto target_block_index = static_cast<block_index_t>(read_u16(rel));
  const auto target_stack_base_words = read_u8(rel);
  const auto result_words = read_u8(rel);
  branch(current, sp, target_block_index, target_stack_base_words, result_words);
  return continue_at_branch_target<Direct>(current, instruction_ip, local_base, rel, source_ip,
                                           target_block_index);
}

template <bool Direct>
inline bool exec_br_if(execution_context *context, const std::uint8_t *&instruction_ip,
                       std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                       const std::uint8_t *&rel) {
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
inline bool runtime_br_table(execution_context *context, const std::uint8_t *&instruction_ip,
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

template <bool Direct>
inline bool exec_br_table(execution_context *context, const std::uint8_t *&instruction_ip,
                          std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                          const std::uint8_t *&rel) {
  return runtime_br_table<Direct>(context, instruction_ip, sp, local_base, rel);
}

template <bool Direct>
inline bool exec_return(execution_context *context, const std::uint8_t *&instruction_ip,
                        [[maybe_unused]] std::uint32_t *&sp,
                        [[maybe_unused]] std::uint32_t *&local_base, const std::uint8_t *&rel) {
  return finish_function_boundary<Direct>(*context, local_base, instruction_ip, rel);
}

template <bool Indirect>
inline bool resolve_callee(execution_context &current, code_ip_t source_ip, std::uint32_t *sp,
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

template <bool DirectCps, bool JitEntry>
inline bool push_call_frame(execution_context &current, const std::uint8_t *&instruction_ip,
                            std::uint32_t *&sp, std::uint32_t *&local_stack,
                            const std::uint8_t *&rel,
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
  current.current_module_functions =
      target.module_view != nullptr ? target.module_view->functions : nullptr;
  current.current_module_blocks =
      target.module_view != nullptr ? target.module_view->blocks : nullptr;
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
[[gnu::noinline]] inline bool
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
inline bool runtime_call(execution_context *context, const std::uint8_t *&instruction_ip,
                         std::uint32_t *&sp, std::uint32_t *&local_stack,
                         const std::uint8_t *&rel) {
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

template <bool Direct>
inline bool exec_call(execution_context *context, const std::uint8_t *&instruction_ip,
                      std::uint32_t *&sp, std::uint32_t *&local_base, const std::uint8_t *&rel) {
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
    callee.return_ip =
        static_cast<code_ip_t>((instruction_ip - context->current_code) + encoded_width);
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
inline bool exec_call_indirect(execution_context *context, const std::uint8_t *&instruction_ip,
                               std::uint32_t *&sp, std::uint32_t *&local_base,
                               const std::uint8_t *&rel) {
  return runtime_call<true, Direct, false>(context, instruction_ip, sp, local_base, rel);
}

template <bool (*Operation)(execution_context &, std::uint32_t *&, std::uint32_t &)>
inline bool runtime_conversion(execution_context *context, const std::uint8_t *&instruction_ip,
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

template <std::uint32_t Width> inline std::uint64_t sign_extend_memory_value(std::uint64_t value) {
  if constexpr (Width < sizeof(std::uint64_t)) {
    constexpr auto sign_bit = std::uint64_t{1} << (Width * 8 - 1);
    return (value ^ sign_bit) - sign_bit;
  }
  return value;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&)>
inline bool runtime_fc_saturating_conversion_decoded(execution_context *context,
                                                     std::uint32_t *&sp) {
  auto &current = *context;
  (void)Operation(current, sp);
  return true;
}

template <bool (*Operation)(execution_context &, std::uint32_t *&)>
inline bool runtime_fc_saturating_conversion(execution_context *context,
                                             const std::uint8_t *&instruction_ip,
                                             std::uint32_t *&sp,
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

template <auto Operation>
inline bool runtime_i32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                              std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                              [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp != current.operand_stack_base);
  sp[-1] = Operation(sp[-1]);
  instruction_ip += 1;
  return true;
}

template <auto Operation>
inline bool runtime_i32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_i32_checked_binary(execution_context *context,
                                       const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                       [[maybe_unused]] std::uint32_t *&local_base,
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
inline bool runtime_i64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_i64_checked_binary(execution_context *context,
                                       const std::uint8_t *&instruction_ip, std::uint32_t *&sp,
                                       [[maybe_unused]] std::uint32_t *&local_base,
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
inline bool runtime_i64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_f32_binary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_f64_binary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_f32_unary(execution_context *context, const std::uint8_t *&instruction_ip,
                              std::uint32_t *&sp, [[maybe_unused]] std::uint32_t *&local_base,
                              [[maybe_unused]] const std::uint8_t *&rel) {
  [[maybe_unused]] auto &current = *context;
  assert(sp != current.operand_stack_base);
  sp[-1] = f32_to_bits(Operation(f32_from_bits(sp[-1])));
  instruction_ip += 1;
  return true;
}

template <auto Operation>
inline bool runtime_f64_unary(execution_context *context, const std::uint8_t *&instruction_ip,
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
inline bool runtime_memory_load_decoded(execution_context *context, std::uint32_t *&sp,
                                        [[maybe_unused]] std::uint32_t *&local_base,
                                        const std::uint8_t *&instruction_ip, code_ip_t source_ip,
                                        code_ip_t next_pc, std::uint32_t offset,
                                        const std::uint8_t *rel) {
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
inline bool runtime_memory_load(execution_context *context, const std::uint8_t *&instruction_ip,
                                std::uint32_t *&sp, std::uint32_t *&local_base,
                                const std::uint8_t *&rel) {
  auto &current = *context;
  std::uint8_t encoded_width = 0;
  const auto offset = read_memarg_annotation(rel, encoded_width);
  const auto source_ip = instruction_offset(current, instruction_ip);
  const auto next_ip = source_ip + encoded_width;
  return runtime_memory_load_decoded<Width, ResultWords, Signed>(
      context, sp, local_base, instruction_ip, source_ip, next_ip, offset, rel);
}

template <std::uint32_t Width, std::uint32_t ValueWords>
inline bool runtime_memory_store_decoded(execution_context *context, std::uint32_t *&sp,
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
inline bool runtime_memory_store(execution_context *context, const std::uint8_t *&instruction_ip,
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

} // namespace fireball::wasm_runtime
