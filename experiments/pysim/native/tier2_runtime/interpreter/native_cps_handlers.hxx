#pragma once
/** @file @brief 1命令1ハンドラ対応のCPSハンドラ宣言。 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "annotation_read.hxx"
#include "native_rpn_interpreter.hxx"
#include "native_runtime_apis.hxx"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <type_traits>

#define FIREBALL_CPS_CALL FIREBALL_NATIVE_CPS_CALL

namespace fireball::interpreter_detail {

using execution_context = fireball::wasm_runtime::execution_context;
using native_opcode_handler = fireball_native_cps_handler;

struct debug_context {
  execution_context execution;
  fb_native_debug_control *control;
};

static_assert(offsetof(debug_context, execution) == 0);
static_assert(offsetof(debug_context, control) == sizeof(execution_context));

struct debugger_aspect {
  [[gnu::always_inline]] static inline bool before_instruction(execution_context &context,
                                                               const std::uint8_t *ip) {
    auto &control = *reinterpret_cast<debug_context *>(&context)->control;
    if (control.enabled == 0) {
      return false;
    }
    const auto &frame = fireball::wasm_runtime::active_frame(context);
    const auto pc = frame.function_view->code_pc_offset +
                    fireball::wasm_runtime::instruction_offset(context, ip);
    control.current_pc = pc;
    if (control.single_step != 0 && control.executed != 0) {
      control.stopped = 1;
      return true;
    }
    if (control.executed != 0 && control.breakpoint_count != 0) {
      const auto *first =
          std::lower_bound(control.breakpoints, control.breakpoints + control.breakpoint_count, pc);
      if (first != control.breakpoints + control.breakpoint_count && *first == pc) {
        control.stopped = 1;
        return true;
      }
    }
    control.executed = 1;
    return false;
  }
};

struct block_step_aspect {};

template <typename Debugger, bool WithJit>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_next(execution_context *context, const std::uint8_t *ip, std::uint32_t *sp,
              const std::uint8_t *rel);

} // namespace fireball::interpreter_detail

#include "native_cps_handler_helpers.hxx"

namespace fireball::interpreter_detail {

using namespace fireball::wasm_runtime;

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_unreachable(execution_context *context,
                                          const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                          const std::uint8_t *rel) {
  std::uint32_t *unused_local_base = nullptr;
  [[maybe_unused]] const bool ok =
      exec_unreachable(context, instruction_ip, sp, unused_local_base, rel);
  assert(!ok && cps_exit_pending(*context));
  context->operand_stack_pointer = sp;
  context->rel = rel;
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_unsupported_opcode(execution_context *context,
                                                 const std::uint8_t *instruction_ip,
                                                 std::uint32_t *sp, const std::uint8_t *rel) {
  std::uint32_t *unused_local_base = nullptr;
  [[maybe_unused]] const bool ok =
      exec_unreachable(context, instruction_ip, sp, unused_local_base, rel);
  assert(!ok && cps_exit_pending(*context));
  context->operand_stack_pointer = sp;
  context->rel = rel;
}

FIREBALL_DEFINE_INFALLIBLE_HANDLER(nop)

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_block(execution_context *context, const std::uint8_t *instruction_ip,
                                    std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    exec_block<true>(context, instruction_ip, sp, context->current_local_base, rel);
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_block<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_loop(execution_context *context, const std::uint8_t *instruction_ip,
                                   std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    exec_loop<true>(context, instruction_ip, sp, context->current_local_base, rel);
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_loop<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_if(execution_context *context, const std::uint8_t *instruction_ip,
                                 std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    if (!exec_if<true>(context, instruction_ip, sp, context->current_local_base, rel)) [[unlikely]] {
      [[clang::musttail]] return handle_finish_function_direct_cold<Debugger, WithJit>(
          context, instruction_ip, sp, rel);
    }
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_if<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_else(execution_context *context, const std::uint8_t *instruction_ip,
                                   std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    exec_else<true>(context, instruction_ip, sp, context->current_local_base, rel);
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_else<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_end(execution_context *context, const std::uint8_t *instruction_ip,
                                  std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    if (!exec_end<true>(context, instruction_ip, sp, context->current_local_base, rel)) [[unlikely]] {
      [[clang::musttail]] return handle_finish_function_direct_cold<Debugger, WithJit>(
          context, instruction_ip, sp, rel);
    }
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_end<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_br(execution_context *context, const std::uint8_t *instruction_ip,
                                 std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    const auto status = exec_br_direct(context, instruction_ip, sp, rel);
    if (status == direct_branch_status::kContinue) [[likely]] {
      [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
    }
    if (status == direct_branch_status::kYield) {
      [[clang::musttail]] return handle_br_yield_cold(context, instruction_ip, sp, rel);
    }
    [[clang::musttail]] return handle_finish_function_direct_cold<Debugger, WithJit>(
        context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_br<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_br_if(execution_context *context, const std::uint8_t *instruction_ip,
                                    std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    const auto status = exec_br_if_direct(context, instruction_ip, sp, rel);
    if (status == direct_branch_status::kContinue) [[likely]] {
      [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
    }
    if (status == direct_branch_status::kYield) {
      [[clang::musttail]] return handle_br_yield_cold(context, instruction_ip, sp, rel);
    }
    [[clang::musttail]] return handle_finish_function_direct_cold<Debugger, WithJit>(
        context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_br_if<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_br_table(execution_context *context,
                                       const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                       const std::uint8_t *rel) {
  constexpr bool kDirect = !WithJit && std::is_void_v<Debugger>;
  [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_br_table<kDirect>>(
      context, instruction_ip, sp, rel);
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_return(execution_context *context, const std::uint8_t *instruction_ip,
                                     std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    const auto status = exec_return_direct(context, instruction_ip, rel);
    if (status == direct_return_status::kContinue) [[likely]] {
      [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
    }
    if (status == direct_return_status::kBoundary) {
      [[clang::musttail]] return handle_finish_function_boundary_cold<Debugger, WithJit>(
          context, instruction_ip, sp, rel);
    }
    context->operand_stack_pointer = sp;
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_return<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_call(execution_context *context, const std::uint8_t *instruction_ip,
                                   std::uint32_t *sp, const std::uint8_t *rel) {
  if constexpr (!WithJit && std::is_void_v<Debugger>) {
    if (!exec_call<true>(context, instruction_ip, sp, context->current_local_base, rel)) [[unlikely]] {
      [[clang::musttail]] return handle_call_direct_cold<Debugger, WithJit>(
          context, instruction_ip, sp, rel);
    }
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  } else {
    [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_call<false>>(
        context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_call_indirect(execution_context *context,
                                            const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                            const std::uint8_t *rel) {
  constexpr bool kDirect = !WithJit && std::is_void_v<Debugger>;
  [[clang::musttail]] return dispatch_control_step<Debugger, WithJit, &exec_call_indirect<kDirect>>(
      context, instruction_ip, sp, rel);
}

FIREBALL_DEFINE_INFALLIBLE_RUNTIME(drop)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(select)

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_local_get(execution_context *context,
                                        const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                        const std::uint8_t *rel) {
  if constexpr (std::is_void_v<Debugger>) {
    std::uint16_t rpn_distance = 0;
    if (!exec_local_get_direct(context, instruction_ip, sp, rel, rpn_distance)) {
      assert(context->operand_stack_limit - sp >= static_cast<std::ptrdiff_t>(kRpnMaxDepth));
      [[clang::musttail]] return eval_rpn_expr(context, instruction_ip, sp, rel + rpn_distance);
    }
    [[clang::musttail]] return dispatch_next<void, WithJit>(context, instruction_ip, sp, rel);
  } else {
    auto *local_base = context->current_local_base;
    if (!exec_local_get(context, instruction_ip, sp, local_base, rel)) {
      context->rel = rel;
      context->operand_stack_pointer = sp;
      assert(cps_exit_pending(*context));
      return;
    }
    assert(!cps_exit_pending(*context));
    [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel);
  }
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_local_set(execution_context *context,
                                        const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                        const std::uint8_t *rel) {
  auto *local_base = context->current_local_base;
  [[maybe_unused]] const bool ok = exec_local_set(context, instruction_ip, sp, local_base, rel);
  assert(ok && !cps_exit_pending(*context));
  [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel);
}

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_local_tee(execution_context *context,
                                        const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                        const std::uint8_t *rel) {
  auto *local_base = context->current_local_base;
  [[maybe_unused]] const bool ok = exec_local_tee(context, instruction_ip, sp, local_base, rel);
  assert(ok && !cps_exit_pending(*context));
  [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel);
}

FIREBALL_DEFINE_INFALLIBLE_RUNTIME(global_get)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(global_set)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_load)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_load)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_load)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_load8_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_load8_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_load16_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_load16_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load8_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load8_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load16_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load16_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_load32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_store)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_store)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_store)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_store)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_store8)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_store16)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_store8)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_store16)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_store32)
FIREBALL_DEFINE_FALLIBLE_RUNTIME(memory_size)
FIREBALL_DEFINE_FALLIBLE_RUNTIME(memory_grow)
FIREBALL_DEFINE_FALLIBLE_RUNTIME(fc_memory_copy)
FIREBALL_DEFINE_FALLIBLE_RUNTIME(fc_memory_fill)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(i32_const)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(i64_const)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(f32_const)
FIREBALL_DEFINE_INFALLIBLE_RUNTIME(f64_const)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_eqz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_eq)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_ne)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_lt_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_lt_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_gt_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_gt_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_le_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_le_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_ge_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_ge_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_eqz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_eq)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_ne)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_lt_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_lt_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_gt_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_gt_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_le_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_le_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_ge_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_ge_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_eq)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_ne)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_lt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_gt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_le)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_ge)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_eq)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_ne)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_lt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_gt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_le)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_ge)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_clz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_ctz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_popcnt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_add)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_sub)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_mul)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_div_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_div_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_rem_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_rem_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_and)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_or)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_xor)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_shl)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_shr_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_shr_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_rotl)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_rotr)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_clz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_ctz)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_popcnt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_add)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_sub)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_mul)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_div_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_div_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_rem_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_rem_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_and)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_or)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_xor)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_shl)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_shr_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_shr_u)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_rotl)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_rotr)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_abs)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_neg)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_ceil)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_floor)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_trunc)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_nearest)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_sqrt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_add)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_sub)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_mul)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_div)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_min)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_max)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f32_copysign)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_abs)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_neg)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_ceil)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_floor)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_trunc)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_nearest)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_sqrt)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_add)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_sub)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_mul)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_div)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_min)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_max)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(f64_copysign)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_wrap_i64)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_trunc_f32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_trunc_f32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_trunc_f64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_trunc_f64_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_extend_i32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_extend_i32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_trunc_f32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_trunc_f32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_trunc_f64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_trunc_f64_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_convert_i32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_convert_i32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_convert_i64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_convert_i64_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_demote_f64)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_convert_i32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_convert_i32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_convert_i64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_convert_i64_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_promote_f32)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i32_reinterpret_f32)
FIREBALL_DEFINE_FALLIBLE_HANDLER(i64_reinterpret_f64)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f32_reinterpret_i32)
FIREBALL_DEFINE_FALLIBLE_HANDLER(f64_reinterpret_i64)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_extend8_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i32_extend16_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_extend8_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_extend16_s)
FIREBALL_DEFINE_INFALLIBLE_HANDLER(i64_extend32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i32_trunc_sat_f32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i32_trunc_sat_f32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i32_trunc_sat_f64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i32_trunc_sat_f64_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i64_trunc_sat_f32_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i64_trunc_sat_f32_u)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i64_trunc_sat_f64_s)
FIREBALL_DEFINE_FALLIBLE_HANDLER(fc_i64_trunc_sat_f64_u)
#undef FIREBALL_DEFINE_FALLIBLE_RUNTIME
#undef FIREBALL_DEFINE_INFALLIBLE_RUNTIME
#undef FIREBALL_DEFINE_FALLIBLE_HANDLER
#undef FIREBALL_DEFINE_INFALLIBLE_HANDLER
#undef FIREBALL_DEFINE_FALLIBLE_FN
#undef FIREBALL_DEFINE_INFALLIBLE_FN

template <typename Debugger, bool WithJit> constexpr auto make_fc_opcode_handlers() {
  std::array<native_opcode_handler, 12> handlers{};
  handlers.fill(&handle_unsupported_opcode<Debugger, WithJit>);
  handlers[0x00] = &handle_fc_i32_trunc_sat_f32_s<Debugger, WithJit>;
  handlers[0x01] = &handle_fc_i32_trunc_sat_f32_u<Debugger, WithJit>;
  handlers[0x02] = &handle_fc_i32_trunc_sat_f64_s<Debugger, WithJit>;
  handlers[0x03] = &handle_fc_i32_trunc_sat_f64_u<Debugger, WithJit>;
  handlers[0x04] = &handle_fc_i64_trunc_sat_f32_s<Debugger, WithJit>;
  handlers[0x05] = &handle_fc_i64_trunc_sat_f32_u<Debugger, WithJit>;
  handlers[0x06] = &handle_fc_i64_trunc_sat_f64_s<Debugger, WithJit>;
  handlers[0x07] = &handle_fc_i64_trunc_sat_f64_u<Debugger, WithJit>;
  handlers[0x0A] = &handle_fc_memory_copy<Debugger, WithJit>;
  handlers[0x0B] = &handle_fc_memory_fill<Debugger, WithJit>;
  return handlers;
}

template <typename Debugger, bool WithJit>
inline constexpr std::array<native_opcode_handler, 12> kFcOpcodeHandlers =
    make_fc_opcode_handlers<Debugger, WithJit>();

template <typename Debugger, bool WithJit>
FIREBALL_CPS_CALL void handle_fc_dispatch(execution_context *context,
                                          const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                          const std::uint8_t *rel) {
  const auto subopcode = peek_u8(rel + sizeof(instruction_width_t));
  [[maybe_unused]] constexpr auto kHandlerCount = kFcOpcodeHandlers<Debugger, WithJit>.size();
  assert(subopcode < kHandlerCount);
  [[clang::musttail]] return kFcOpcodeHandlers<Debugger, WithJit>[subopcode](
      context, instruction_ip, sp, rel);
}

template <typename Debugger, bool WithJit>
constexpr void init_control_opcode_handlers(std::array<native_opcode_handler, 256> &handlers) {
  handlers[0x00] = &handle_unreachable<Debugger, WithJit>;
  handlers[0x01] = &handle_nop<Debugger, WithJit>;
  handlers[0x02] = &handle_block<Debugger, WithJit>;
  handlers[0x03] = &handle_loop<Debugger, WithJit>;
  handlers[0x04] = &handle_if<Debugger, WithJit>;
  handlers[0x05] = &handle_else<Debugger, WithJit>;
  handlers[0x0B] = &handle_end<Debugger, WithJit>;
  handlers[0x0C] = &handle_br<Debugger, WithJit>;
  handlers[0x0D] = &handle_br_if<Debugger, WithJit>;
  handlers[0x0E] = &handle_br_table<Debugger, WithJit>;
  handlers[0x0F] = &handle_return<Debugger, WithJit>;
  handlers[0x10] = &handle_call<Debugger, WithJit>;
  handlers[0x11] = &handle_call_indirect<Debugger, WithJit>;
  handlers[0x1A] = &handle_drop<Debugger, WithJit>;
  handlers[0x1B] = &handle_select<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit>
constexpr void init_variable_memory_opcode_handlers(
    std::array<native_opcode_handler, 256> &handlers) {
  handlers[0x20] = &handle_local_get<Debugger, WithJit>;
  handlers[0x21] = &handle_local_set<Debugger, WithJit>;
  handlers[0x22] = &handle_local_tee<Debugger, WithJit>;
  handlers[0x23] = &handle_global_get<Debugger, WithJit>;
  handlers[0x24] = &handle_global_set<Debugger, WithJit>;
  handlers[0x28] = &handle_i32_load<Debugger, WithJit>;
  handlers[0x29] = &handle_i64_load<Debugger, WithJit>;
  handlers[0x2A] = &handle_f32_load<Debugger, WithJit>;
  handlers[0x2B] = &handle_f64_load<Debugger, WithJit>;
  handlers[0x2C] = &handle_i32_load8_s<Debugger, WithJit>;
  handlers[0x2D] = &handle_i32_load8_u<Debugger, WithJit>;
  handlers[0x2E] = &handle_i32_load16_s<Debugger, WithJit>;
  handlers[0x2F] = &handle_i32_load16_u<Debugger, WithJit>;
  handlers[0x30] = &handle_i64_load8_s<Debugger, WithJit>;
  handlers[0x31] = &handle_i64_load8_u<Debugger, WithJit>;
  handlers[0x32] = &handle_i64_load16_s<Debugger, WithJit>;
  handlers[0x33] = &handle_i64_load16_u<Debugger, WithJit>;
  handlers[0x34] = &handle_i64_load32_s<Debugger, WithJit>;
  handlers[0x35] = &handle_i64_load32_u<Debugger, WithJit>;
  handlers[0x36] = &handle_i32_store<Debugger, WithJit>;
  handlers[0x37] = &handle_i64_store<Debugger, WithJit>;
  handlers[0x38] = &handle_f32_store<Debugger, WithJit>;
  handlers[0x39] = &handle_f64_store<Debugger, WithJit>;
  handlers[0x3A] = &handle_i32_store8<Debugger, WithJit>;
  handlers[0x3B] = &handle_i32_store16<Debugger, WithJit>;
  handlers[0x3C] = &handle_i64_store8<Debugger, WithJit>;
  handlers[0x3D] = &handle_i64_store16<Debugger, WithJit>;
  handlers[0x3E] = &handle_i64_store32<Debugger, WithJit>;
  handlers[0x3F] = &handle_memory_size<Debugger, WithJit>;
  handlers[0x40] = &handle_memory_grow<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit>
constexpr void init_const_cmp_opcode_handlers(std::array<native_opcode_handler, 256> &handlers) {
  handlers[0x41] = &handle_i32_const<Debugger, WithJit>;
  handlers[0x42] = &handle_i64_const<Debugger, WithJit>;
  handlers[0x43] = &handle_f32_const<Debugger, WithJit>;
  handlers[0x44] = &handle_f64_const<Debugger, WithJit>;
  handlers[0x45] = &handle_i32_eqz<Debugger, WithJit>;
  handlers[0x46] = &handle_i32_eq<Debugger, WithJit>;
  handlers[0x47] = &handle_i32_ne<Debugger, WithJit>;
  handlers[0x48] = &handle_i32_lt_s<Debugger, WithJit>;
  handlers[0x49] = &handle_i32_lt_u<Debugger, WithJit>;
  handlers[0x4A] = &handle_i32_gt_s<Debugger, WithJit>;
  handlers[0x4B] = &handle_i32_gt_u<Debugger, WithJit>;
  handlers[0x4C] = &handle_i32_le_s<Debugger, WithJit>;
  handlers[0x4D] = &handle_i32_le_u<Debugger, WithJit>;
  handlers[0x4E] = &handle_i32_ge_s<Debugger, WithJit>;
  handlers[0x4F] = &handle_i32_ge_u<Debugger, WithJit>;
  handlers[0x50] = &handle_i64_eqz<Debugger, WithJit>;
  handlers[0x51] = &handle_i64_eq<Debugger, WithJit>;
  handlers[0x52] = &handle_i64_ne<Debugger, WithJit>;
  handlers[0x53] = &handle_i64_lt_s<Debugger, WithJit>;
  handlers[0x54] = &handle_i64_lt_u<Debugger, WithJit>;
  handlers[0x55] = &handle_i64_gt_s<Debugger, WithJit>;
  handlers[0x56] = &handle_i64_gt_u<Debugger, WithJit>;
  handlers[0x57] = &handle_i64_le_s<Debugger, WithJit>;
  handlers[0x58] = &handle_i64_le_u<Debugger, WithJit>;
  handlers[0x59] = &handle_i64_ge_s<Debugger, WithJit>;
  handlers[0x5A] = &handle_i64_ge_u<Debugger, WithJit>;
  handlers[0x5B] = &handle_f32_eq<Debugger, WithJit>;
  handlers[0x5C] = &handle_f32_ne<Debugger, WithJit>;
  handlers[0x5D] = &handle_f32_lt<Debugger, WithJit>;
  handlers[0x5E] = &handle_f32_gt<Debugger, WithJit>;
  handlers[0x5F] = &handle_f32_le<Debugger, WithJit>;
  handlers[0x60] = &handle_f32_ge<Debugger, WithJit>;
  handlers[0x61] = &handle_f64_eq<Debugger, WithJit>;
  handlers[0x62] = &handle_f64_ne<Debugger, WithJit>;
  handlers[0x63] = &handle_f64_lt<Debugger, WithJit>;
  handlers[0x64] = &handle_f64_gt<Debugger, WithJit>;
  handlers[0x65] = &handle_f64_le<Debugger, WithJit>;
  handlers[0x66] = &handle_f64_ge<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit>
constexpr void init_int_arith_opcode_handlers(std::array<native_opcode_handler, 256> &handlers) {
  handlers[0x67] = &handle_i32_clz<Debugger, WithJit>;
  handlers[0x68] = &handle_i32_ctz<Debugger, WithJit>;
  handlers[0x69] = &handle_i32_popcnt<Debugger, WithJit>;
  handlers[0x6A] = &handle_i32_add<Debugger, WithJit>;
  handlers[0x6B] = &handle_i32_sub<Debugger, WithJit>;
  handlers[0x6C] = &handle_i32_mul<Debugger, WithJit>;
  handlers[0x6D] = &handle_i32_div_s<Debugger, WithJit>;
  handlers[0x6E] = &handle_i32_div_u<Debugger, WithJit>;
  handlers[0x6F] = &handle_i32_rem_s<Debugger, WithJit>;
  handlers[0x70] = &handle_i32_rem_u<Debugger, WithJit>;
  handlers[0x71] = &handle_i32_and<Debugger, WithJit>;
  handlers[0x72] = &handle_i32_or<Debugger, WithJit>;
  handlers[0x73] = &handle_i32_xor<Debugger, WithJit>;
  handlers[0x74] = &handle_i32_shl<Debugger, WithJit>;
  handlers[0x75] = &handle_i32_shr_s<Debugger, WithJit>;
  handlers[0x76] = &handle_i32_shr_u<Debugger, WithJit>;
  handlers[0x77] = &handle_i32_rotl<Debugger, WithJit>;
  handlers[0x78] = &handle_i32_rotr<Debugger, WithJit>;
  handlers[0x79] = &handle_i64_clz<Debugger, WithJit>;
  handlers[0x7A] = &handle_i64_ctz<Debugger, WithJit>;
  handlers[0x7B] = &handle_i64_popcnt<Debugger, WithJit>;
  handlers[0x7C] = &handle_i64_add<Debugger, WithJit>;
  handlers[0x7D] = &handle_i64_sub<Debugger, WithJit>;
  handlers[0x7E] = &handle_i64_mul<Debugger, WithJit>;
  handlers[0x7F] = &handle_i64_div_s<Debugger, WithJit>;
  handlers[0x80] = &handle_i64_div_u<Debugger, WithJit>;
  handlers[0x81] = &handle_i64_rem_s<Debugger, WithJit>;
  handlers[0x82] = &handle_i64_rem_u<Debugger, WithJit>;
  handlers[0x83] = &handle_i64_and<Debugger, WithJit>;
  handlers[0x84] = &handle_i64_or<Debugger, WithJit>;
  handlers[0x85] = &handle_i64_xor<Debugger, WithJit>;
  handlers[0x86] = &handle_i64_shl<Debugger, WithJit>;
  handlers[0x87] = &handle_i64_shr_s<Debugger, WithJit>;
  handlers[0x88] = &handle_i64_shr_u<Debugger, WithJit>;
  handlers[0x89] = &handle_i64_rotl<Debugger, WithJit>;
  handlers[0x8A] = &handle_i64_rotr<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit>
constexpr void init_float_arith_opcode_handlers(std::array<native_opcode_handler, 256> &handlers) {
  handlers[0x8B] = &handle_f32_abs<Debugger, WithJit>;
  handlers[0x8C] = &handle_f32_neg<Debugger, WithJit>;
  handlers[0x8D] = &handle_f32_ceil<Debugger, WithJit>;
  handlers[0x8E] = &handle_f32_floor<Debugger, WithJit>;
  handlers[0x8F] = &handle_f32_trunc<Debugger, WithJit>;
  handlers[0x90] = &handle_f32_nearest<Debugger, WithJit>;
  handlers[0x91] = &handle_f32_sqrt<Debugger, WithJit>;
  handlers[0x92] = &handle_f32_add<Debugger, WithJit>;
  handlers[0x93] = &handle_f32_sub<Debugger, WithJit>;
  handlers[0x94] = &handle_f32_mul<Debugger, WithJit>;
  handlers[0x95] = &handle_f32_div<Debugger, WithJit>;
  handlers[0x96] = &handle_f32_min<Debugger, WithJit>;
  handlers[0x97] = &handle_f32_max<Debugger, WithJit>;
  handlers[0x98] = &handle_f32_copysign<Debugger, WithJit>;
  handlers[0x99] = &handle_f64_abs<Debugger, WithJit>;
  handlers[0x9A] = &handle_f64_neg<Debugger, WithJit>;
  handlers[0x9B] = &handle_f64_ceil<Debugger, WithJit>;
  handlers[0x9C] = &handle_f64_floor<Debugger, WithJit>;
  handlers[0x9D] = &handle_f64_trunc<Debugger, WithJit>;
  handlers[0x9E] = &handle_f64_nearest<Debugger, WithJit>;
  handlers[0x9F] = &handle_f64_sqrt<Debugger, WithJit>;
  handlers[0xA0] = &handle_f64_add<Debugger, WithJit>;
  handlers[0xA1] = &handle_f64_sub<Debugger, WithJit>;
  handlers[0xA2] = &handle_f64_mul<Debugger, WithJit>;
  handlers[0xA3] = &handle_f64_div<Debugger, WithJit>;
  handlers[0xA4] = &handle_f64_min<Debugger, WithJit>;
  handlers[0xA5] = &handle_f64_max<Debugger, WithJit>;
  handlers[0xA6] = &handle_f64_copysign<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit>
constexpr void init_conversion_opcode_handlers(std::array<native_opcode_handler, 256> &handlers) {
  handlers[0xA7] = &handle_i32_wrap_i64<Debugger, WithJit>;
  handlers[0xA8] = &handle_i32_trunc_f32_s<Debugger, WithJit>;
  handlers[0xA9] = &handle_i32_trunc_f32_u<Debugger, WithJit>;
  handlers[0xAA] = &handle_i32_trunc_f64_s<Debugger, WithJit>;
  handlers[0xAB] = &handle_i32_trunc_f64_u<Debugger, WithJit>;
  handlers[0xAC] = &handle_i64_extend_i32_s<Debugger, WithJit>;
  handlers[0xAD] = &handle_i64_extend_i32_u<Debugger, WithJit>;
  handlers[0xAE] = &handle_i64_trunc_f32_s<Debugger, WithJit>;
  handlers[0xAF] = &handle_i64_trunc_f32_u<Debugger, WithJit>;
  handlers[0xB0] = &handle_i64_trunc_f64_s<Debugger, WithJit>;
  handlers[0xB1] = &handle_i64_trunc_f64_u<Debugger, WithJit>;
  handlers[0xB2] = &handle_f32_convert_i32_s<Debugger, WithJit>;
  handlers[0xB3] = &handle_f32_convert_i32_u<Debugger, WithJit>;
  handlers[0xB4] = &handle_f32_convert_i64_s<Debugger, WithJit>;
  handlers[0xB5] = &handle_f32_convert_i64_u<Debugger, WithJit>;
  handlers[0xB6] = &handle_f32_demote_f64<Debugger, WithJit>;
  handlers[0xB7] = &handle_f64_convert_i32_s<Debugger, WithJit>;
  handlers[0xB8] = &handle_f64_convert_i32_u<Debugger, WithJit>;
  handlers[0xB9] = &handle_f64_convert_i64_s<Debugger, WithJit>;
  handlers[0xBA] = &handle_f64_convert_i64_u<Debugger, WithJit>;
  handlers[0xBB] = &handle_f64_promote_f32<Debugger, WithJit>;
  handlers[0xBC] = &handle_i32_reinterpret_f32<Debugger, WithJit>;
  handlers[0xBD] = &handle_i64_reinterpret_f64<Debugger, WithJit>;
  handlers[0xBE] = &handle_f32_reinterpret_i32<Debugger, WithJit>;
  handlers[0xBF] = &handle_f64_reinterpret_i64<Debugger, WithJit>;
  handlers[0xC0] = &handle_i32_extend8_s<Debugger, WithJit>;
  handlers[0xC1] = &handle_i32_extend16_s<Debugger, WithJit>;
  handlers[0xC2] = &handle_i64_extend8_s<Debugger, WithJit>;
  handlers[0xC3] = &handle_i64_extend16_s<Debugger, WithJit>;
  handlers[0xC4] = &handle_i64_extend32_s<Debugger, WithJit>;
  handlers[0xFC] = &handle_fc_dispatch<Debugger, WithJit>;
}

template <typename Debugger, bool WithJit> constexpr auto make_opcode_handlers() {
  std::array<native_opcode_handler, 256> handlers{};
  handlers.fill(&handle_unsupported_opcode<Debugger, WithJit>);
  init_control_opcode_handlers<Debugger, WithJit>(handlers);
  init_variable_memory_opcode_handlers<Debugger, WithJit>(handlers);
  init_const_cmp_opcode_handlers<Debugger, WithJit>(handlers);
  init_int_arith_opcode_handlers<Debugger, WithJit>(handlers);
  init_float_arith_opcode_handlers<Debugger, WithJit>(handlers);
  init_conversion_opcode_handlers<Debugger, WithJit>(handlers);
  return handlers;
}

template <typename Debugger, bool WithJit>
inline constexpr std::array<native_opcode_handler, 256> kOpcodeHandlers =
    make_opcode_handlers<Debugger, WithJit>();

template <typename Debugger, bool WithJit>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_next(execution_context *context, const std::uint8_t *ip, std::uint32_t *sp,
              const std::uint8_t *rel) {
  auto &current = *context;
  assert(current.current_code != nullptr && ip >= current.current_code && ip <= current.current_code + current.current_code_size);
  const auto ip_offset = fireball::wasm_runtime::instruction_offset(current, ip);
  assert(ip_offset < current.current_code_size);
  if constexpr (std::is_same_v<Debugger, block_step_aspect>) {
    if ((current.runtime_flags & fireball::wasm_runtime::kStopAtBlockBoundaryFlag) != 0 &&
        fireball::wasm_runtime::is_requested_block_boundary(current, ip_offset)) {
      current.operand_stack_pointer = sp;
      fireball::wasm_runtime::block_boundary(current, ip_offset, current.current_block, rel);
      return;
    }
  }
  if constexpr (std::is_same_v<Debugger, debugger_aspect>) {
    if (Debugger::before_instruction(current, ip)) {
      current.ip = ip_offset;
      current.rel = rel;
      current.operand_stack_pointer = sp;
      fireball::wasm_runtime::debug_stop(current);
      return;
    }
  }
  [[clang::musttail]] return kOpcodeHandlers<Debugger, WithJit>[*ip](context, ip, sp, rel);
}

} // namespace fireball::interpreter_detail
