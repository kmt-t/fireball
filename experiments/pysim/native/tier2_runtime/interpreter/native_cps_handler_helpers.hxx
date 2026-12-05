#pragma once
/** @file @brief CPS命令ハンドラの共通ディスパッチ補助とコールドパス定義。 */
#include "native_cps_handlers.hxx"
#include <cassert>

namespace fireball::interpreter_detail {

using namespace fireball::wasm_runtime;

template <typename Debugger, bool WithJit, auto RuntimeFn>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_control_step(execution_context *context, const std::uint8_t *instruction_ip,
                      std::uint32_t *sp, const std::uint8_t *rel) {
  auto *local_base = context->current_local_base;
  if (!RuntimeFn(context, instruction_ip, sp, local_base, rel)) {
    context->current_local_base = local_base;
    context->rel = rel;
    context->operand_stack_pointer = sp;
    assert(cps_exit_pending(*context));
    return;
  }
  context->current_local_base = local_base;
  assert(!cps_exit_pending(*context));
  [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel);
}

[[gnu::noinline]] inline FIREBALL_CPS_CALL void
handle_finish_function_boundary_cold(execution_context *context, const std::uint8_t *instruction_ip,
                                     std::uint32_t *sp, const std::uint8_t *rel) {
  auto *local_base = context->current_local_base;
  if (!exec_return<false>(context, instruction_ip, sp, local_base, rel)) {
    context->current_local_base = local_base;
    context->operand_stack_pointer = sp;
    return;
  }
  context->current_local_base = local_base;
  [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
}

[[gnu::noinline]] inline FIREBALL_CPS_CALL void
handle_finish_function_direct_cold(execution_context *context, const std::uint8_t *instruction_ip,
                                   std::uint32_t *sp, const std::uint8_t *rel) {
  const auto status = exec_return_direct(context, instruction_ip, rel);
  if (status == direct_return_status::kContinue) [[likely]] {
    [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
  }
  if (status == direct_return_status::kBoundary) {
    [[clang::musttail]] return handle_finish_function_boundary_cold(context, instruction_ip, sp,
                                                                    rel);
  }
  context->operand_stack_pointer = sp;
}

[[gnu::noinline]] inline FIREBALL_CPS_CALL void
handle_br_yield_cold(execution_context *context, const std::uint8_t *instruction_ip,
                     std::uint32_t *sp, const std::uint8_t *rel) {
  runtime_br_yield_direct(context, instruction_ip, sp, rel);
}

[[gnu::noinline]] inline FIREBALL_CPS_CALL void
handle_call_direct_cold(execution_context *context, const std::uint8_t *instruction_ip,
                        std::uint32_t *sp, const std::uint8_t *rel) {
  auto *local_base = context->current_local_base;
  if (!runtime_call<false, true, false>(context, instruction_ip, sp, local_base, rel)) {
    context->current_local_base = local_base;
    context->rel = rel;
    context->operand_stack_pointer = sp;
    return;
  }
  context->current_local_base = local_base;
  [[clang::musttail]] return dispatch_next<void, false>(context, instruction_ip, sp, rel);
}

#define FIREBALL_INSTANTIATE_HANDLER(NAME)                                                         \
  template FIREBALL_CPS_CALL void NAME<void, false>(execution_context *, const std::uint8_t *,     \
                                                    std::uint32_t *, const std::uint8_t *);        \
  template FIREBALL_CPS_CALL void NAME<void, true>(execution_context *, const std::uint8_t *,      \
                                                   std::uint32_t *, const std::uint8_t *);         \
  template FIREBALL_CPS_CALL void NAME<debugger_aspect, false>(                                    \
      execution_context *, const std::uint8_t *, std::uint32_t *, const std::uint8_t *);           \
  template FIREBALL_CPS_CALL void NAME<block_step_aspect, false>(                                  \
      execution_context *, const std::uint8_t *, std::uint32_t *, const std::uint8_t *);

#define FIREBALL_DEFINE_INFALLIBLE_FN(OP, FN)                                                      \
  template <typename Debugger, bool WithJit>                                                       \
  FIREBALL_CPS_CALL void handle_##OP(execution_context *context,                                   \
                                     const std::uint8_t *instruction_ip, std::uint32_t *sp,        \
                                     const std::uint8_t *rel) {                                    \
    std::uint32_t *unused_local_base = nullptr;                                                    \
    [[maybe_unused]] const bool ok =                                                               \
        FN(context, instruction_ip, sp, unused_local_base, rel);                                   \
    assert(ok && !cps_exit_pending(*context));                                                     \
    [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel); \
  }                                                                                                \
  FIREBALL_INSTANTIATE_HANDLER(handle_##OP)

#define FIREBALL_DEFINE_FALLIBLE_FN(OP, FN)                                                        \
  template <typename Debugger, bool WithJit>                                                       \
  FIREBALL_CPS_CALL void handle_##OP(execution_context *context,                                   \
                                     const std::uint8_t *instruction_ip, std::uint32_t *sp,        \
                                     const std::uint8_t *rel) {                                    \
    std::uint32_t *unused_local_base = nullptr;                                                    \
    if (!FN(context, instruction_ip, sp, unused_local_base, rel)) {                                \
      context->rel = rel;                                                                          \
      context->operand_stack_pointer = sp;                                                         \
      assert(cps_exit_pending(*context));                                                          \
      return;                                                                                      \
    }                                                                                              \
    assert(!cps_exit_pending(*context));                                                           \
    [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, instruction_ip, sp, rel); \
  }                                                                                                \
  FIREBALL_INSTANTIATE_HANDLER(handle_##OP)

#define FIREBALL_DEFINE_INFALLIBLE_HANDLER(OP) FIREBALL_DEFINE_INFALLIBLE_FN(OP, exec_##OP)
#define FIREBALL_DEFINE_FALLIBLE_HANDLER(OP) FIREBALL_DEFINE_FALLIBLE_FN(OP, exec_##OP)
#define FIREBALL_DEFINE_INFALLIBLE_RUNTIME(OP) FIREBALL_DEFINE_INFALLIBLE_FN(OP, runtime_##OP)
#define FIREBALL_DEFINE_FALLIBLE_RUNTIME(OP) FIREBALL_DEFINE_FALLIBLE_FN(OP, runtime_##OP)

} // namespace fireball::interpreter_detail
