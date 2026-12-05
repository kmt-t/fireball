#pragma once
/** @file @brief InterpreterとJITが共有するWASM命令処理の宣言。
 * @details Runtime APIのalways_inline指定はLTOで命令呼出しを融合するための契約である。
 * 実装をヘッダへ戻さず、命令ごとの引数カーソルの退避・復元を避ける。
 */
#include "native_runtime_helpers.hxx"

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

} // namespace fireball::wasm_runtime
