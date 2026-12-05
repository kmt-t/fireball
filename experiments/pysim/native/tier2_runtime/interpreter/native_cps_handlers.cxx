#include "native_cps_handler_helpers.hxx"
#include "annotation_read.hxx"
#include <cassert>
#include <type_traits>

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
      [[clang::musttail]] return handle_finish_function_direct_cold(context, instruction_ip, sp,
                                                                    rel);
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
      [[clang::musttail]] return handle_finish_function_direct_cold(context, instruction_ip, sp,
                                                                    rel);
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
    [[clang::musttail]] return handle_finish_function_direct_cold(context, instruction_ip, sp, rel);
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
    [[clang::musttail]] return handle_finish_function_direct_cold(context, instruction_ip, sp, rel);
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
      [[clang::musttail]] return handle_finish_function_boundary_cold(context, instruction_ip, sp,
                                                                      rel);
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
      [[clang::musttail]] return handle_call_direct_cold(context, instruction_ip, sp, rel);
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

#define FB_INSTANTIATE_CTL(NAME)                                                                   \
  template FIREBALL_CPS_CALL void NAME<void, false>(execution_context *, const std::uint8_t *,     \
                                                    std::uint32_t *, const std::uint8_t *);        \
  template FIREBALL_CPS_CALL void NAME<void, true>(execution_context *, const std::uint8_t *,      \
                                                   std::uint32_t *, const std::uint8_t *);         \
  template FIREBALL_CPS_CALL void NAME<debugger_aspect, false>(                                    \
      execution_context *, const std::uint8_t *, std::uint32_t *, const std::uint8_t *);           \
  template FIREBALL_CPS_CALL void NAME<block_step_aspect, false>(                                  \
      execution_context *, const std::uint8_t *, std::uint32_t *, const std::uint8_t *)

FIREBALL_INSTANTIATE_HANDLER(handle_unreachable)
FIREBALL_INSTANTIATE_HANDLER(handle_unsupported_opcode)
FIREBALL_INSTANTIATE_HANDLER(handle_block)
FIREBALL_INSTANTIATE_HANDLER(handle_loop)
FIREBALL_INSTANTIATE_HANDLER(handle_if)
FIREBALL_INSTANTIATE_HANDLER(handle_else)
FIREBALL_INSTANTIATE_HANDLER(handle_end)
FIREBALL_INSTANTIATE_HANDLER(handle_br)
FIREBALL_INSTANTIATE_HANDLER(handle_br_if)
FIREBALL_INSTANTIATE_HANDLER(handle_br_table)
FIREBALL_INSTANTIATE_HANDLER(handle_return)
FIREBALL_INSTANTIATE_HANDLER(handle_call)
FIREBALL_INSTANTIATE_HANDLER(handle_call_indirect)
FIREBALL_INSTANTIATE_HANDLER(handle_fc_dispatch)
#undef FB_INSTANTIATE_CTL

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

FIREBALL_INSTANTIATE_HANDLER(handle_local_get)

FIREBALL_INSTANTIATE_HANDLER(handle_local_set)

FIREBALL_INSTANTIATE_HANDLER(handle_local_tee)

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
#undef FIREBALL_INSTANTIATE_HANDLER

} // namespace fireball::interpreter_detail
