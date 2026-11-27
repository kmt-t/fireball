/** @file
 * @brief Native InterpreterのCPS命令処理と実行境界を実装する。
 * @details ホスト契約は入口でassertし、WASMの実行エラーはtrapとして返す。
 */
#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "../../../tier2_runtime/abi/opcode_attributes.hxx"

#include <algorithm>
#include <array>
#include <bit>
#include <cassert>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <initializer_list>
#include <limits>
#include <type_traits>
#include <utility>

#define FIREBALL_CPS_CALL FIREBALL_NATIVE_CPS_CALL

/** @details CPSハンドラ表とmusttailの遷移先は同じ翻訳単位に置く。
 * Runtime API、命令意味論、境界ディスパッチの実装をヘッダへ公開しない。
 */
#include "native_interpreter_runtime.hxx"

/** @brief DebuggerとCPS handlerの直接末尾呼び出しをこの翻訳単位で組み立てる。 */
#include "native_wasm_operations.hxx"
using namespace fireball::wasm_runtime;

namespace {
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
    const auto &frame = active_frame(context);
    const auto pc = frame.function_view->code_pc_offset + instruction_offset(context, ip);
    control.current_pc = pc;
    if (control.single_step != 0 && control.executed != 0) {
      control.stopped = 1;
      return true;
    }
    if (control.executed != 0) {
      if (control.breakpoint_count != 0) {
        const auto *first = std::lower_bound(control.breakpoints,
                                             control.breakpoints + control.breakpoint_count, pc);
        if (first != control.breakpoints + control.breakpoint_count && *first == pc) {
          control.stopped = 1;
          return true;
        }
      }
    }
    control.executed = 1;
    return false;
  }
};

/** @brief Pythonのrun_step経路だけが要求するブロック境界検査を選択する。 */
struct block_step_aspect {};

// Inlining this boundary makes each handler tail-jump through the opcode table.
template <typename Debugger, bool WithJit>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_next(execution_context *context, const std::uint8_t *ip, std::uint32_t *sp,
              const std::uint8_t *rel);

template <typename Debugger, bool WithJit>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
continue_cps(execution_context *context, const std::uint8_t *ip, std::uint32_t *sp,
             const std::uint8_t *rel) {
  [[clang::musttail]] return dispatch_next<Debugger, WithJit>(context, ip, sp, rel);
}

} // namespace

// Interpreter CPS handlers and opcode dispatch.
namespace {

template <typename Debugger>
inline FIREBALL_CPS_CALL void h_unreachable(execution_context *context,
                                            const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                            [[maybe_unused]] const std::uint8_t *rel) {
  context->stack_pointer = sp;
  trap(*context, kTrapUnreachable, instruction_offset(*context, instruction_ip));
  return;
}

template <typename Debugger>
inline FIREBALL_CPS_CALL void
h_unsupported_opcode(execution_context *context, const std::uint8_t *instruction_ip,
                     std::uint32_t *sp, [[maybe_unused]] const std::uint8_t *rel) {
  context->stack_pointer = sp;
  trap(*context, kTrapUnreachable, instruction_offset(*context, instruction_ip));
  return;
}

template <typename Debugger, bool WithJit, auto RuntimeApi>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
h_runtime_api(execution_context *context, const std::uint8_t *instruction_ip, std::uint32_t *sp,
              const std::uint8_t *rel) {
  static_assert(std::is_same_v<decltype(RuntimeApi), runtime_api_pointer>,
                "interpreter Runtime APIs must share one prototype");
  auto *local_base = context->local_base;
  const bool should_continue = RuntimeApi(context, instruction_ip, sp, local_base, rel);
  context->local_base = local_base;
  if (!should_continue) {
    context->rel = rel;
    context->stack_pointer = sp;
    assert(cps_exit_pending(*context));
    return;
  }
  assert(!cps_exit_pending(*context));
  [[clang::musttail]] return continue_cps<Debugger, WithJit>(context, instruction_ip, sp, rel);
}

using native_opcode_handler = fireball_native_cps_handler;
static_assert(std::is_same_v<decltype(&h_unreachable<void>), native_opcode_handler>);
static_assert(std::is_same_v<decltype(&h_unsupported_opcode<void>), native_opcode_handler>);
static_assert(
    std::is_same_v<decltype(&h_runtime_api<void, true, &runtime_nop>), native_opcode_handler>);

template <typename Debugger, bool WithJit, auto RuntimeApi>
inline constexpr native_opcode_handler runtime_api_handler =
    &h_runtime_api<Debugger, WithJit, RuntimeApi>;

template <bool Indirect>
inline FIREBALL_CPS_CALL void h_jit_call(execution_context *context,
                                         const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                         const std::uint8_t *rel) {
  auto *annotation = rel;
  const auto annotation_offset = read_u32(annotation);
  const auto &frame = active_frame(*context);
  const auto &function = *frame.function_view;
  assert(annotation_offset <= function.interpreter_annotation_byte_count);
  assert(function.interpreter_annotation_pool != nullptr ||
         function.interpreter_annotation_byte_count == 0);
  assert(function.interpreter_annotation_pool != nullptr);
  [[clang::musttail]] return h_runtime_api<void, true, &runtime_call<Indirect, true, true>>(
      context, instruction_ip, sp, function.interpreter_annotation_pool + annotation_offset);
}

inline constexpr std::array<fireball_native_cps_handler, 2> kJitCallHandlers{&h_jit_call<false>,
                                                                             &h_jit_call<true>};

template <typename Debugger, bool WithJit> constexpr auto make_fc_opcode_handlers() {
  std::array<native_opcode_handler, 12> handlers{};
  handlers.fill(&h_unsupported_opcode<Debugger>);
  handlers[0x00] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_s>>;
  handlers[0x01] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f32_u>>;
  handlers[0x02] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_s>>;
  handlers[0x03] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i32_trunc_sat_f64_u>>;
  handlers[0x04] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_s>>;
  handlers[0x05] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f32_u>>;
  handlers[0x06] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_s>>;
  handlers[0x07] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_fc_saturating_conversion<conversion_i64_trunc_sat_f64_u>>;
  handlers[0x0A] = runtime_api_handler<Debugger, WithJit, &runtime_fc_memory_copy>;
  handlers[0x0B] = runtime_api_handler<Debugger, WithJit, &runtime_fc_memory_fill>;
  return handlers;
}

template <typename Debugger, bool WithJit>
inline constexpr auto kFcOpcodeHandlers = make_fc_opcode_handlers<Debugger, WithJit>();

template <typename Debugger, bool WithJit>
inline FIREBALL_CPS_CALL void h_fc_dispatch(execution_context *context,
                                            const std::uint8_t *instruction_ip [[maybe_unused]],
                                            std::uint32_t *sp, const std::uint8_t *rel) {
  const auto subopcode = peek_u8(rel + sizeof(instruction_width_t));
  // The selected Runtime API consumes the width record, subopcode, and operands.
  // The loader accepts only the subopcodes that have handlers (or trap entries) in this table.
  [[maybe_unused]] constexpr auto kHandlerCount = kFcOpcodeHandlers<Debugger, WithJit>.size();
  assert(subopcode < kHandlerCount);
  [[clang::musttail]] return kFcOpcodeHandlers<Debugger, WithJit>[subopcode](
      context, instruction_ip, sp, rel);
}

static_assert(std::is_same_v<decltype(&h_fc_dispatch<void, false>), native_opcode_handler>);

// RPN expression thread (REQ-097 D). Each element is one handler; it chains to the next element
// with a musttail call through kRpnElementHandlers, indexed by the element byte. The temporaries
// live above the VM stack pointer, so the VM stack pointer is unchanged inside the expression.
template <bool WithJit>
inline FIREBALL_CPS_CALL void rpn_next(execution_context *context, const std::uint8_t *ip,
                                       std::uint32_t *sp, const std::uint8_t *rel);

template <bool WithJit>
inline FIREBALL_CPS_CALL void h_rpn_push_local(execution_context *context,
                                               const std::uint8_t *instruction_ip,
                                               std::uint32_t *sp, const std::uint8_t *rel) {
  const std::uint8_t *cursor = rel + 1;
  const auto offset = static_cast<frame_word_offset_t>(read_u16(cursor));
  sp[0] = context->local_base[offset];
  rpn_next<WithJit>(context, instruction_ip, sp + 1, cursor);
}

template <bool WithJit>
inline FIREBALL_CPS_CALL void h_rpn_push_imm(execution_context *context,
                                             const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                             const std::uint8_t *rel) {
  const std::uint8_t *cursor = rel + 1;
  sp[0] = static_cast<std::uint32_t>(read_s32(cursor));
  rpn_next<WithJit>(context, instruction_ip, sp + 1, cursor);
}

// The i32 operators of the expression ISA. Each K uses the functor of the matching wasm handler
// (native_interpreter.cxx, handler table), so both paths share one definition of the operation.
template <std::uint32_t K>
inline std::uint32_t rpn_i32_binary(std::uint32_t lhs, std::uint32_t rhs) {
  if constexpr (K == 0) {
    return std::plus<>{}(lhs, rhs);
  } else if constexpr (K == 1) {
    return std::minus<>{}(lhs, rhs);
  } else if constexpr (K == 2) {
    return std::multiplies<>{}(lhs, rhs);
  } else if constexpr (K == 7) {
    return std::bit_and<>{}(lhs, rhs);
  } else if constexpr (K == 8) {
    return std::bit_or<>{}(lhs, rhs);
  } else if constexpr (K == 9) {
    return std::bit_xor<>{}(lhs, rhs);
  } else if constexpr (K == 10) {
    return opcode_shift_left<std::uint32_t>(lhs, rhs);
  } else if constexpr (K == 11) {
    return opcode_shift_right_signed<std::uint32_t>(lhs, rhs);
  } else if constexpr (K == 12) {
    return opcode_shift_right_unsigned<std::uint32_t>(lhs, rhs);
  } else if constexpr (K == 13) {
    return opcode_rotate_left<std::uint32_t>(lhs, rhs);
  } else if constexpr (K == 14) {
    return opcode_rotate_right<std::uint32_t>(lhs, rhs);
  } else if constexpr (K == 15) {
    return static_cast<std::uint32_t>(std::equal_to<>{}(lhs, rhs));
  } else if constexpr (K == 16) {
    return static_cast<std::uint32_t>(std::not_equal_to<>{}(lhs, rhs));
  } else if constexpr (K == 17) {
    return static_cast<std::uint32_t>(opcode_signed_lt<std::uint32_t>(lhs, rhs));
  } else if constexpr (K == 18) {
    return static_cast<std::uint32_t>(std::less<>{}(lhs, rhs));
  } else if constexpr (K == 19) {
    return static_cast<std::uint32_t>(opcode_signed_gt<std::uint32_t>(lhs, rhs));
  } else if constexpr (K == 20) {
    return static_cast<std::uint32_t>(std::greater<>{}(lhs, rhs));
  } else if constexpr (K == 21) {
    return static_cast<std::uint32_t>(opcode_signed_le<std::uint32_t>(lhs, rhs));
  } else if constexpr (K == 22) {
    return static_cast<std::uint32_t>(std::less_equal<>{}(lhs, rhs));
  } else if constexpr (K == 23) {
    return static_cast<std::uint32_t>(opcode_signed_ge<std::uint32_t>(lhs, rhs));
  } else {
    static_assert(K == 24, "kRpnBinopKindCount");
    return static_cast<std::uint32_t>(std::greater_equal<>{}(lhs, rhs));
  }
}

// The trapping i32 operators (div_s, div_u, rem_s, rem_u). Returns false with trap_code on a trap.
template <std::uint32_t K>
inline bool rpn_i32_checked(std::uint32_t lhs, std::uint32_t rhs, std::uint32_t &result,
                            std::uint32_t &trap_code) {
  if constexpr (K == 3) {
    return opcode_div_signed<std::uint32_t>(lhs, rhs, result, trap_code);
  } else if constexpr (K == 4) {
    return opcode_div_unsigned<std::uint32_t>(lhs, rhs, result, trap_code);
  } else if constexpr (K == 5) {
    return opcode_rem_signed<std::uint32_t>(lhs, rhs, result, trap_code);
  } else {
    static_assert(K == 6, "checked i32 operator index");
    return opcode_rem_unsigned<std::uint32_t>(lhs, rhs, result, trap_code);
  }
}

template <std::uint32_t K> inline std::uint32_t rpn_i32_unary(std::uint32_t value) {
  if constexpr (K == 0) {
    return static_cast<std::uint32_t>(opcode_eqz<std::uint32_t>(value));
  } else if constexpr (K == 1) {
    return opcode_clz<std::uint32_t>(value);
  } else if constexpr (K == 2) {
    return opcode_ctz<std::uint32_t>(value);
  } else {
    static_assert(K == 3, "kRpnUnaryKindCount");
    return opcode_popcount<std::uint32_t>(value);
  }
}

// Element K (kRpnElemBinopBase + K). The trapping operators carry the instruction distance from
// the expression head in the byte after the element, so the trap reports the instruction.
template <bool WithJit, std::uint32_t K>
inline FIREBALL_CPS_CALL void h_rpn_binop(execution_context *context,
                                          const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                          const std::uint8_t *rel) {
  if constexpr (K >= 3 && K <= 6) {
    std::uint32_t result = 0;
    std::uint32_t trap_code = 0;
    if (!rpn_i32_checked<K>(sp[-2], sp[-1], result, trap_code)) {
      trap(*context, trap_code, instruction_offset(*context, instruction_ip + rel[1]));
      return;
    }
    sp[-2] = result;
    rpn_next<WithJit>(context, instruction_ip, sp - 1, rel + 2);
  } else {
    sp[-2] = rpn_i32_binary<K>(sp[-2], sp[-1]);
    rpn_next<WithJit>(context, instruction_ip, sp - 1, rel + 1);
  }
}

template <bool WithJit, std::uint32_t K>
inline FIREBALL_CPS_CALL void h_rpn_unary(execution_context *context,
                                          const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                          const std::uint8_t *rel) {
  sp[-1] = rpn_i32_unary<K>(sp[-1]);
  rpn_next<WithJit>(context, instruction_ip, sp, rel + 1);
}

// The terminal element stores the expression value into the local and continues the VM after the
// terminal local.set annotation. The VM stack pointer is the base of the temporaries.
template <bool WithJit>
inline FIREBALL_CPS_CALL void h_rpn_end(execution_context *context,
                                        const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                        const std::uint8_t *rel) {
  const std::uint8_t *cursor = rel + 1;
  const auto target = static_cast<frame_word_offset_t>(read_u16(cursor));
  const auto continuation = static_cast<std::ptrdiff_t>(read_s32(cursor));
  const auto code_length = read_u8(cursor);
  context->local_base[target] = sp[-1];
  const std::uint8_t *after_set = rel + continuation;
  [[clang::musttail]] return dispatch_next<void, WithJit>(context, instruction_ip + code_length,
                                                          sp - 1, after_set);
}

// The terminal element without a local write. The temporaries are the VM operand stack top, and
// the VM resumes at the instruction that ends the expression.
template <bool WithJit>
inline FIREBALL_CPS_CALL void h_rpn_end_stack(execution_context *context,
                                              const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                              const std::uint8_t *rel) {
  const std::uint8_t *cursor = rel + 1;
  const auto continuation = static_cast<std::ptrdiff_t>(read_s32(cursor));
  const auto code_length = read_u8(cursor);
  const std::uint8_t *after_stack = rel + continuation;
  [[clang::musttail]] return dispatch_next<void, WithJit>(context, instruction_ip + code_length, sp,
                                                          after_stack);
}

// A specialised operator element (RPN_SPECIALISED_FORMS). The left and right operands are read from
// the element bytes when they are locals or immediates, and from the temporaries otherwise. The
// destination is a temporary (the element continues) or a local (the element ends the expression,
// and the program tail follows its target).
template <bool WithJit, std::uint32_t K, std::uint32_t LK, std::uint32_t RK, std::uint32_t Dest>
inline FIREBALL_CPS_CALL void h_rpn_spec(execution_context *context,
                                         const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                         const std::uint8_t *rel) {
  constexpr std::uint32_t kTemps =
      (LK == kRpnOperandTemp ? 1u : 0u) + (RK == kRpnOperandTemp ? 1u : 0u);
  const std::uint8_t *cursor = rel + 1;
  std::uint32_t lhs = 0;
  if constexpr (LK == kRpnOperandLocal) {
    lhs = context->local_base[read_u16(cursor)];
  } else if constexpr (LK == kRpnOperandImm) {
    lhs = static_cast<std::uint32_t>(read_s32(cursor));
  } else {
    lhs = sp[-static_cast<std::ptrdiff_t>(kTemps)];
  }
  std::uint32_t rhs = 0;
  if constexpr (RK == kRpnOperandLocal) {
    rhs = context->local_base[read_u16(cursor)];
  } else if constexpr (RK == kRpnOperandImm) {
    rhs = static_cast<std::uint32_t>(read_s32(cursor));
  } else {
    rhs = sp[-1];
  }
  const std::uint32_t result = rpn_i32_binary<K>(lhs, rhs);
  if constexpr (Dest == kRpnDestVm) {
    // The result stays on the VM operand stack, and the VM resumes after the expression.
    sp[-static_cast<std::ptrdiff_t>(kTemps)] = result;
    const std::uint8_t *tail = cursor;
    const auto continuation = static_cast<std::ptrdiff_t>(read_s32(cursor));
    const auto code_length = read_u8(cursor);
    const std::uint8_t *after_stack = tail + continuation;
    [[clang::musttail]] return dispatch_next<void, WithJit>(
        context, instruction_ip + code_length, sp - static_cast<std::ptrdiff_t>(kTemps) + 1,
        after_stack);
  } else if constexpr (Dest == kRpnDestLocal) {
    const auto target = static_cast<frame_word_offset_t>(read_u16(cursor));
    context->local_base[target] = result;
    const std::uint8_t *tail = cursor;
    const auto continuation = static_cast<std::ptrdiff_t>(read_s32(cursor));
    const auto code_length = read_u8(cursor);
    const std::uint8_t *after_set = tail + continuation;
    [[clang::musttail]] return dispatch_next<void, WithJit>(context, instruction_ip + code_length,
                                                            sp - kTemps, after_set);
  } else if constexpr (kTemps == 2) {
    sp[-2] = result;
    rpn_next<WithJit>(context, instruction_ip, sp - 1, cursor);
  } else if constexpr (kTemps == 1) {
    sp[-1] = result;
    rpn_next<WithJit>(context, instruction_ip, sp, cursor);
  } else {
    sp[0] = result;
    rpn_next<WithJit>(context, instruction_ip, sp + 1, cursor);
  }
}

template <bool WithJit, std::size_t... Ks>
constexpr void fill_rpn_binop_handlers(std::array<native_opcode_handler, 256> &handlers,
                                       std::index_sequence<Ks...>) {
  ((handlers[kRpnElemBinopBase + Ks] = &h_rpn_binop<WithJit, static_cast<std::uint32_t>(Ks)>), ...);
}

template <bool WithJit, std::size_t... Ks>
constexpr void fill_rpn_unary_handlers(std::array<native_opcode_handler, 256> &handlers,
                                       std::index_sequence<Ks...>) {
  ((handlers[kRpnElemUnaryBase + Ks] = &h_rpn_unary<WithJit, static_cast<std::uint32_t>(Ks)>), ...);
}

template <bool WithJit> constexpr auto make_rpn_element_handlers() {
  std::array<native_opcode_handler, 256> handlers{};
  handlers[kRpnElemPushLocal] = &h_rpn_push_local<WithJit>;
  handlers[kRpnElemPushImm] = &h_rpn_push_imm<WithJit>;
  handlers[kRpnElemEnd] = &h_rpn_end<WithJit>;
  handlers[kRpnElemEndStack] = &h_rpn_end_stack<WithJit>;
  fill_rpn_binop_handlers<WithJit>(handlers, std::make_index_sequence<kRpnBinopKindCount>{});
  fill_rpn_unary_handlers<WithJit>(handlers, std::make_index_sequence<kRpnUnaryKindCount>{});
  // Same order as RPN_SPECIALISED_FORMS: (binary operator, left, right, destination).
  handlers[kRpnElemSpecBase + 0] =
      &h_rpn_spec<WithJit, 2, kRpnOperandLocal, kRpnOperandLocal, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 1] =
      &h_rpn_spec<WithJit, 11, kRpnOperandTemp, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 2] =
      &h_rpn_spec<WithJit, 12, kRpnOperandLocal, kRpnOperandImm, kRpnDestLocal>;
  handlers[kRpnElemSpecBase + 3] =
      &h_rpn_spec<WithJit, 1, kRpnOperandLocal, kRpnOperandLocal, kRpnDestLocal>;
  handlers[kRpnElemSpecBase + 4] =
      &h_rpn_spec<WithJit, 0, kRpnOperandLocal, kRpnOperandLocal, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 5] =
      &h_rpn_spec<WithJit, 1, kRpnOperandTemp, kRpnOperandLocal, kRpnDestLocal>;
  handlers[kRpnElemSpecBase + 6] =
      &h_rpn_spec<WithJit, 19, kRpnOperandLocal, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 7] =
      &h_rpn_spec<WithJit, 17, kRpnOperandLocal, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 8] =
      &h_rpn_spec<WithJit, 20, kRpnOperandLocal, kRpnOperandLocal, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 9] =
      &h_rpn_spec<WithJit, 11, kRpnOperandTemp, kRpnOperandImm, kRpnDestVm>;
  handlers[kRpnElemSpecBase + 10] =
      &h_rpn_spec<WithJit, 17, kRpnOperandLocal, kRpnOperandImm, kRpnDestVm>;
  handlers[kRpnElemSpecBase + 11] =
      &h_rpn_spec<WithJit, 19, kRpnOperandLocal, kRpnOperandImm, kRpnDestVm>;
  handlers[kRpnElemSpecBase + 12] =
      &h_rpn_spec<WithJit, 17, kRpnOperandLocal, kRpnOperandLocal, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 13] =
      &h_rpn_spec<WithJit, 12, kRpnOperandLocal, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 14] =
      &h_rpn_spec<WithJit, 10, kRpnOperandLocal, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 15] =
      &h_rpn_spec<WithJit, 11, kRpnOperandLocal, kRpnOperandImm, kRpnDestTemp>;
  handlers[kRpnElemSpecBase + 16] =
      &h_rpn_spec<WithJit, 0, kRpnOperandLocal, kRpnOperandImm, kRpnDestLocal>;
  handlers[kRpnElemSpecBase + 17] =
      &h_rpn_spec<WithJit, 0, kRpnOperandTemp, kRpnOperandLocal, kRpnDestLocal>;
  return handlers;
}

template <bool WithJit>
inline constexpr auto kRpnElementHandlers = make_rpn_element_handlers<WithJit>();

template <bool WithJit>
inline FIREBALL_CPS_CALL void rpn_next(execution_context *context, const std::uint8_t *ip,
                                       std::uint32_t *sp, const std::uint8_t *rel) {
  [[clang::musttail]] return kRpnElementHandlers<WithJit>[*rel](context, ip, sp, rel);
}

// The expression head (the local.get opcode rewritten in the native code copy) reads its program
// position from its ext and starts the thread at the first element.
// RPN expression entries (counting build only).
#ifdef FB_RPN_COUNT
std::uint64_t g_rpn_expression_entries = 0;
__attribute__((visibility("default"))) extern "C" std::uint64_t fireball_rpn_expression_entries() {
  return g_rpn_expression_entries;
}
#endif

template <bool WithJit>
inline FIREBALL_CPS_CALL void h_rpn_expr(execution_context *context,
                                         const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                         const std::uint8_t *rel) {
#ifdef FB_RPN_COUNT
  ++g_rpn_expression_entries;
#endif
  assert(context->stack_limit - sp >= static_cast<std::ptrdiff_t>(kRpnMaxDepth));
  const std::uint8_t *cursor = rel + 4; // width, offset (u16), slot width precede the ext
  const auto distance = read_u16(cursor);
  [[clang::musttail]] return rpn_next<WithJit>(context, instruction_ip, sp, rel + distance);
}

// Non-debug local.get checks the annotation's RPN ext field without rewriting ROM bytecode.
template <bool WithJit>
inline FIREBALL_CPS_CALL void h_local_get(execution_context *context,
                                          const std::uint8_t *instruction_ip, std::uint32_t *sp,
                                          const std::uint8_t *rel) {
  const std::uint8_t *cursor = rel + 4; // width, offset (u16), slot width precede the ext
  if (read_u16(cursor) != 0) {
    [[clang::musttail]] return h_rpn_expr<WithJit>(context, instruction_ip, sp, rel);
  }
  [[clang::musttail]] return runtime_api_handler<void, WithJit, &runtime_local_get>(
      context, instruction_ip, sp, rel);
}

template <typename Debugger, bool WithJit> constexpr auto make_opcode_handlers() {
  // Interpreter-only dispatch (no JIT, no debugger) continues through control transfers.
  constexpr bool kDirect = !WithJit && std::is_void_v<Debugger>;
  std::array<native_opcode_handler, 256> handlers{};
  handlers.fill(&h_unsupported_opcode<Debugger>);
  handlers[0x00] = &h_unreachable<Debugger>;
  handlers[0x01] = runtime_api_handler<Debugger, WithJit, &runtime_nop>;
  handlers[0x02] = runtime_api_handler<Debugger, WithJit, &runtime_block>; // block
  handlers[0x03] = runtime_api_handler<Debugger, WithJit, &runtime_block>; // loop
  handlers[0x04] = runtime_api_handler<Debugger, WithJit, &runtime_if<kDirect>>;
  handlers[0x05] = runtime_api_handler<Debugger, WithJit, &runtime_else>;
  handlers[0x0B] = runtime_api_handler<Debugger, WithJit, &runtime_end<kDirect>>;
  handlers[0x0C] = runtime_api_handler<Debugger, WithJit, &runtime_br<kDirect>>;
  handlers[0x0D] = runtime_api_handler<Debugger, WithJit, &runtime_br_if<kDirect>>;
  handlers[0x0E] = runtime_api_handler<Debugger, WithJit, &runtime_br_table<kDirect>>;
  handlers[0x0F] = runtime_api_handler<Debugger, WithJit, &runtime_return<kDirect>>;
  handlers[0x10] = runtime_api_handler<Debugger, WithJit, &runtime_call<false, kDirect>>; // call
  handlers[0x11] =
      runtime_api_handler<Debugger, WithJit, &runtime_call<true, kDirect>>; // call_indirect
  handlers[0x1A] = runtime_api_handler<Debugger, WithJit, &runtime_drop>;
  handlers[0x1B] = runtime_api_handler<Debugger, WithJit, &runtime_select>;
  handlers[0x20] = std::is_void_v<Debugger>
                       ? &h_local_get<WithJit>
                       : runtime_api_handler<Debugger, WithJit, &runtime_local_get>;
  handlers[0x21] = runtime_api_handler<Debugger, WithJit, &runtime_local_set>;
  handlers[0x22] = runtime_api_handler<Debugger, WithJit, &runtime_local_tee>;
  handlers[0x23] = runtime_api_handler<Debugger, WithJit, &runtime_global_get>;
  handlers[0x24] = runtime_api_handler<Debugger, WithJit, &runtime_global_set>;
  handlers[0x28] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<4, 1, false>>; // i32.load
  handlers[0x29] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<8, 2, false>>; // i64.load
  handlers[0x2A] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<4, 1, false>>; // f32.load
  handlers[0x2B] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<8, 2, false>>; // f64.load
  handlers[0x2C] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<1, 1, true>>; // i32.load8_s
  handlers[0x2D] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<1, 1, false>>; // i32.load8_u
  handlers[0x2E] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<2, 1, true>>; // i32.load16_s
  handlers[0x2F] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<2, 1, false>>; // i32.load16_u
  handlers[0x30] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<1, 2, true>>; // i64.load8_s
  handlers[0x31] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<1, 2, false>>; // i64.load8_u
  handlers[0x32] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<2, 2, true>>; // i64.load16_s
  handlers[0x33] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<2, 2, false>>; // i64.load16_u
  handlers[0x34] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<4, 2, true>>; // i64.load32_s
  handlers[0x35] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_load<4, 2, false>>; // i64.load32_u
  handlers[0x36] = runtime_api_handler<Debugger, WithJit, &runtime_memory_store<4, 1>>; // i32.store
  handlers[0x37] = runtime_api_handler<Debugger, WithJit, &runtime_memory_store<8, 2>>; // i64.store
  handlers[0x38] = runtime_api_handler<Debugger, WithJit, &runtime_memory_store<4, 1>>; // f32.store
  handlers[0x39] = runtime_api_handler<Debugger, WithJit, &runtime_memory_store<8, 2>>; // f64.store
  handlers[0x3A] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_store<1, 1>>; // i32.store8
  handlers[0x3B] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_store<2, 1>>; // i32.store16
  handlers[0x3C] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_store<1, 2>>; // i64.store8
  handlers[0x3D] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_store<2, 2>>; // i64.store16
  handlers[0x3E] =
      runtime_api_handler<Debugger, WithJit, &runtime_memory_store<4, 2>>; // i64.store32
  handlers[0x3F] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_memory_manager_api_boundary>; // memory.size
  handlers[0x40] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_memory_manager_api_boundary>; // memory.grow
  handlers[0x41] = runtime_api_handler<Debugger, WithJit, &runtime_i32_const>;
  handlers[0x42] = runtime_api_handler<Debugger, WithJit, &runtime_i64_const>;
  handlers[0x43] = runtime_api_handler<Debugger, WithJit, &runtime_f32_const>;
  handlers[0x44] = runtime_api_handler<Debugger, WithJit, &runtime_f64_const>;
  handlers[0x45] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i32_unary<&opcode_eqz<std::uint32_t>>>; // i32.eqz
  handlers[0x46] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::equal_to<>{}>>; // i32.eq
  handlers[0x47] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::not_equal_to<>{}>>; // i32.ne
  handlers[0x48] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_signed_lt<std::uint32_t>>>; // i32.lt_s
  handlers[0x49] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::less<>{}>>; // i32.lt_u
  handlers[0x4A] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_signed_gt<std::uint32_t>>>; // i32.gt_s
  handlers[0x4B] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::greater<>{}>>; // i32.gt_u
  handlers[0x4C] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_signed_le<std::uint32_t>>>; // i32.le_s
  handlers[0x4D] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::less_equal<>{}>>; // i32.le_u
  handlers[0x4E] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_signed_ge<std::uint32_t>>>; // i32.ge_s
  handlers[0x4F] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i32_binary<std::greater_equal<>{}>>; // i32.ge_u
  handlers[0x50] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_unary<&opcode_eqz<std::uint64_t>, true>>; // i64.eqz
  handlers[0x51] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::equal_to<>{}, true>>; // i64.eq
  handlers[0x52] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::not_equal_to<>{}, true>>; // i64.ne
  handlers[0x53] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_signed_lt<std::uint64_t>, true>>; // i64.lt_s
  handlers[0x54] =
      runtime_api_handler<Debugger, WithJit, &runtime_i64_binary<std::less<>{}, true>>; // i64.lt_u
  handlers[0x55] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_signed_gt<std::uint64_t>, true>>; // i64.gt_s
  handlers[0x56] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::greater<>{}, true>>; // i64.gt_u
  handlers[0x57] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_signed_le<std::uint64_t>, true>>; // i64.le_s
  handlers[0x58] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::less_equal<>{}, true>>; // i64.le_u
  handlers[0x59] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_signed_ge<std::uint64_t>, true>>; // i64.ge_s
  handlers[0x5A] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<std::greater_equal<>{}, true>>; // i64.ge_u
  handlers[0x5B] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<std::equal_to<>{}, true>>; // f32.eq
  handlers[0x5C] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<std::not_equal_to<>{}, true>>; // f32.ne
  handlers[0x5D] =
      runtime_api_handler<Debugger, WithJit, &runtime_f32_binary<std::less<>{}, true>>; // f32.lt
  handlers[0x5E] =
      runtime_api_handler<Debugger, WithJit, &runtime_f32_binary<std::greater<>{}, true>>; // f32.gt
  handlers[0x5F] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<std::less_equal<>{}, true>>; // f32.le
  handlers[0x60] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<std::greater_equal<>{}, true>>; // f32.ge
  handlers[0x61] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<std::equal_to<>{}, true>>; // f64.eq
  handlers[0x62] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<std::not_equal_to<>{}, true>>; // f64.ne
  handlers[0x63] =
      runtime_api_handler<Debugger, WithJit, &runtime_f64_binary<std::less<>{}, true>>; // f64.lt
  handlers[0x64] =
      runtime_api_handler<Debugger, WithJit, &runtime_f64_binary<std::greater<>{}, true>>; // f64.gt
  handlers[0x65] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<std::less_equal<>{}, true>>; // f64.le
  handlers[0x66] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<std::greater_equal<>{}, true>>; // f64.ge
  handlers[0x67] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i32_unary<&opcode_clz<std::uint32_t>>>; // i32.clz
  handlers[0x68] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i32_unary<&opcode_ctz<std::uint32_t>>>; // i32.ctz
  handlers[0x69] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_unary<&opcode_popcount<std::uint32_t>>>; // i32.popcnt
  handlers[0x6A] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::plus<>{}>>; // i32.add
  handlers[0x6B] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::minus<>{}>>; // i32.sub
  handlers[0x6C] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::multiplies<>{}>>; // i32.mul
  handlers[0x6D] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_checked_binary<&opcode_div_signed<std::uint32_t>>>; // i32.div_s
  handlers[0x6E] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_checked_binary<&opcode_div_unsigned<std::uint32_t>>>; // i32.div_u
  handlers[0x6F] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_checked_binary<&opcode_rem_signed<std::uint32_t>>>; // i32.rem_s
  handlers[0x70] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_checked_binary<&opcode_rem_unsigned<std::uint32_t>>>; // i32.rem_u
  handlers[0x71] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::bit_and<>{}>>; // i32.and
  handlers[0x72] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::bit_or<>{}>>; // i32.or
  handlers[0x73] =
      runtime_api_handler<Debugger, WithJit, &runtime_i32_binary<std::bit_xor<>{}>>; // i32.xor
  handlers[0x74] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_shift_left<std::uint32_t>>>; // i32.shl
  handlers[0x75] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_binary<&opcode_shift_right_signed<std::uint32_t>>>; // i32.shr_s
  handlers[0x76] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_binary<&opcode_shift_right_unsigned<std::uint32_t>>>; // i32.shr_u
  handlers[0x77] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_rotate_left<std::uint32_t>>>; // i32.rotl
  handlers[0x78] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i32_binary<&opcode_rotate_right<std::uint32_t>>>; // i32.rotr
  handlers[0x79] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_unary<&opcode_clz<std::uint64_t>, false>>; // i64.clz
  handlers[0x7A] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_unary<&opcode_ctz<std::uint64_t>, false>>; // i64.ctz
  handlers[0x7B] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_unary<&opcode_popcount<std::uint64_t>, false>>; // i64.popcnt
  handlers[0x7C] =
      runtime_api_handler<Debugger, WithJit, &runtime_i64_binary<std::plus<>{}, false>>; // i64.add
  handlers[0x7D] =
      runtime_api_handler<Debugger, WithJit, &runtime_i64_binary<std::minus<>{}, false>>; // i64.sub
  handlers[0x7E] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::multiplies<>{}, false>>; // i64.mul
  handlers[0x7F] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_checked_binary<&opcode_div_signed<std::uint64_t>,
                                                      false>>; // i64.div_s
  handlers[0x80] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_checked_binary<&opcode_div_unsigned<std::uint64_t>,
                                                      false>>; // i64.div_u
  handlers[0x81] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_checked_binary<&opcode_rem_signed<std::uint64_t>,
                                                      false>>; // i64.rem_s
  handlers[0x82] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_checked_binary<&opcode_rem_unsigned<std::uint64_t>,
                                                      false>>; // i64.rem_u
  handlers[0x83] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::bit_and<>{}, false>>; // i64.and
  handlers[0x84] =
      runtime_api_handler<Debugger, WithJit, &runtime_i64_binary<std::bit_or<>{}, false>>; // i64.or
  handlers[0x85] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<std::bit_xor<>{}, false>>; // i64.xor
  handlers[0x86] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_shift_left<std::uint64_t>, false>>; // i64.shl
  handlers[0x87] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_shift_right_signed<std::uint64_t>,
                                              false>>; // i64.shr_s
  handlers[0x88] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_binary<&opcode_shift_right_unsigned<std::uint64_t>,
                                              false>>; // i64.shr_u
  handlers[0x89] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<&opcode_rotate_left<std::uint64_t>,
                                                           false>>; // i64.rotl
  handlers[0x8A] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_binary<&opcode_rotate_right<std::uint64_t>,
                                                           false>>; // i64.rotr
  handlers[0x8B] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_abs<float>>>; // f32.abs
  handlers[0x8C] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_neg<float>>>; // f32.neg
  handlers[0x8D] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_ceil<float>>>; // f32.ceil
  handlers[0x8E] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_floor<float>>>; // f32.floor
  handlers[0x8F] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_trunc<float>>>; // f32.trunc
  handlers[0x90] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f32_unary<&opcode_float_nearest<float>>>; // f32.nearest
  handlers[0x91] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_unary<&opcode_float_sqrt<float>>>; // f32.sqrt
  handlers[0x92] =
      runtime_api_handler<Debugger, WithJit, &runtime_f32_binary<std::plus<>{}, false>>; // f32.add
  handlers[0x93] =
      runtime_api_handler<Debugger, WithJit, &runtime_f32_binary<std::minus<>{}, false>>; // f32.sub
  handlers[0x94] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<std::multiplies<>{}, false>>; // f32.mul
  handlers[0x95] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f32_binary<&opcode_float_div<float>, false>>; // f32.div
  handlers[0x96] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f32_binary<&opcode_float_min<float>, false>>; // f32.min
  handlers[0x97] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f32_binary<&opcode_float_max<float>, false>>; // f32.max
  handlers[0x98] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f32_binary<&opcode_float_copysign<float>,
                                                           false>>; // f32.copysign
  handlers[0x99] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_unary<&opcode_float_abs<double>>>; // f64.abs
  handlers[0x9A] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_unary<&opcode_float_neg<double>>>; // f64.neg
  handlers[0x9B] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_unary<&opcode_float_ceil<double>>>; // f64.ceil
  handlers[0x9C] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_unary<&opcode_float_floor<double>>>; // f64.floor
  handlers[0x9D] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_unary<&opcode_float_trunc<double>>>; // f64.trunc
  handlers[0x9E] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_unary<&opcode_float_nearest<double>>>; // f64.nearest
  handlers[0x9F] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_unary<&opcode_float_sqrt<double>>>; // f64.sqrt
  handlers[0xA0] =
      runtime_api_handler<Debugger, WithJit, &runtime_f64_binary<std::plus<>{}, false>>; // f64.add
  handlers[0xA1] =
      runtime_api_handler<Debugger, WithJit, &runtime_f64_binary<std::minus<>{}, false>>; // f64.sub
  handlers[0xA2] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<std::multiplies<>{}, false>>; // f64.mul
  handlers[0xA3] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_binary<&opcode_float_div<double>, false>>; // f64.div
  handlers[0xA4] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_binary<&opcode_float_min<double>, false>>; // f64.min
  handlers[0xA5] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_f64_binary<&opcode_float_max<double>, false>>; // f64.max
  handlers[0xA6] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_f64_binary<&opcode_float_copysign<double>,
                                                           false>>; // f64.copysign
  handlers[0xA7] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i32_wrap_i64>>; // i32.wrap_i64
  handlers[0xA8] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i32_trunc_f32_s>>; // i32.trunc_f32_s
  handlers[0xA9] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i32_trunc_f32_u>>; // i32.trunc_f32_u
  handlers[0xAA] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i32_trunc_f64_s>>; // i32.trunc_f64_s
  handlers[0xAB] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i32_trunc_f64_u>>; // i32.trunc_f64_u
  handlers[0xAC] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_extend_i32_s>>; // i64.extend_i32_s
  handlers[0xAD] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_extend_i32_u>>; // i64.extend_i32_u
  handlers[0xAE] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_trunc_f32_s>>; // i64.trunc_f32_s
  handlers[0xAF] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_trunc_f32_u>>; // i64.trunc_f32_u
  handlers[0xB0] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_trunc_f64_s>>; // i64.trunc_f64_s
  handlers[0xB1] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_i64_trunc_f64_u>>; // i64.trunc_f64_u
  handlers[0xB2] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f32_convert_i32_s>>; // f32.convert_i32_s
  handlers[0xB3] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f32_convert_i32_u>>; // f32.convert_i32_u
  handlers[0xB4] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f32_convert_i64_s>>; // f32.convert_i64_s
  handlers[0xB5] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f32_convert_i64_u>>; // f32.convert_i64_u
  handlers[0xB6] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f32_demote_f64>>; // f32.demote_f64
  handlers[0xB7] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f64_convert_i32_s>>; // f64.convert_i32_s
  handlers[0xB8] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f64_convert_i32_u>>; // f64.convert_i32_u
  handlers[0xB9] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f64_convert_i64_s>>; // f64.convert_i64_s
  handlers[0xBA] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f64_convert_i64_u>>; // f64.convert_i64_u
  handlers[0xBB] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_f64_promote_f32>>; // f64.promote_f32
  handlers[0xBC] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_identity>>; // i32.reinterpret_f32
  handlers[0xBD] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_identity>>; // i64.reinterpret_f64
  handlers[0xBE] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_identity>>; // f32.reinterpret_i32
  handlers[0xBF] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_conversion<conversion_identity>>; // f64.reinterpret_i64
  handlers[0xC0] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_unary<&opcode_extend8_signed<std::uint32_t>>>; // i32.extend8_s
  handlers[0xC1] = runtime_api_handler<
      Debugger, WithJit,
      &runtime_i32_unary<&opcode_extend16_signed<std::uint32_t>>>; // i32.extend16_s
  handlers[0xC2] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_unary<&opcode_extend8_signed<std::uint64_t>,
                                                          false>>; // i64.extend8_s
  handlers[0xC3] = runtime_api_handler<Debugger, WithJit,
                                       &runtime_i64_unary<&opcode_extend16_signed<std::uint64_t>,
                                                          false>>; // i64.extend16_s
  handlers[0xC4] =
      runtime_api_handler<Debugger, WithJit,
                          &runtime_i64_unary<&opcode_extend32_signed, false>>; // i64.extend32_s
  handlers[kOpcodeFcPrefix] = &h_fc_dispatch<Debugger, WithJit>;
  return handlers;
}

template <typename Debugger, bool WithJit>
inline constexpr auto kOpcodeHandlers = make_opcode_handlers<Debugger, WithJit>();

template <typename Debugger, bool WithJit>
[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_next(execution_context *context, const std::uint8_t *ip, std::uint32_t *sp,
              const std::uint8_t *rel) {
  auto &current = *context;
  assert(current.code != nullptr && ip >= current.code && ip <= current.code + current.code_size);
  const auto ip_offset = instruction_offset(current, ip);
  assert(ip_offset < current.code_size);
  if constexpr (std::is_same_v<Debugger, block_step_aspect>) {
    if ((current.runtime_flags & kStopAtBlockBoundaryFlag) != 0 &&
        is_requested_block_boundary(current, ip_offset)) {
      current.stack_pointer = sp;
      block_boundary(current, ip_offset, current.current_block_index, rel);
      return;
    }
  }

  if constexpr (std::is_same_v<Debugger, debugger_aspect>) {
    if (Debugger::before_instruction(current, ip)) {
      current.ip = ip_offset;
      current.rel = rel;
      current.stack_pointer = sp;
      debug_stop(current);
      return;
    }
  }

  const auto opcode = *ip;
  [[clang::musttail]] return kOpcodeHandlers<Debugger, WithJit>[opcode](context, ip, sp, rel);
}

} // namespace

// Native dispatch orchestration and Runtime API entry adapters.
// Depends on utilities and the opcode handler tables.
namespace fireball::interpreter {

constexpr block_index_t kNoBlockIndex = FIREBALL_INVALID_BLOCK_INDEX;

struct native_dispatch_stats {
  std::uint32_t trace_count = 0;
  std::uint32_t body_count = 0;
  std::uint32_t dispatcher_trace_transitions = 0;
  std::uint32_t control_handler_count = 0;
  std::uint32_t interpreted_block_count = 0;
  std::uint32_t block_search_cache_hits = 0;
  std::uint32_t block_search_cache_misses = 0;
  bool control_handler_pending_trace = false;
};

struct native_dispatch_observations {
  std::uint32_t eligible_block_visits = 0;
};

struct empty_dispatch_metrics {};

// Clang 18 miscompiles the no-stats extension variant when these empty members
// use
// [[no_unique_address]], so keep their distinct storage.
template <bool CollectStats, bool WithExtension> struct native_dispatch_metrics {
  std::conditional_t<CollectStats, native_dispatch_stats, empty_dispatch_metrics> stats;
  std::conditional_t<WithExtension, native_dispatch_observations, empty_dispatch_metrics>
      observations;
};

template <bool WithExtension>
inline const fb_native_dispatch_call &
base_dispatch_input(const dispatch_input_t<WithExtension> &input) {
  if constexpr (WithExtension) {
    return input.call;
  } else {
    return input;
  }
}

template <bool WithExtension>
inline const fb_native_execution_extension *
execution_extension(const dispatch_input_t<WithExtension> &input) {
  if constexpr (WithExtension) {
    return input.extension;
  } else {
    return nullptr;
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension,
          typename ResultType = fb_native_result>
struct native_dispatch_state {
  static_assert(!CollectStats || !std::is_same_v<ResultType, fb_native_result>);
  const fb_native_dispatch_call &input;
  const fb_native_execution_extension *extension;
  const fb_native_jit_provider *jit_provider;
  execution_context &context;
  std::uint32_t status = kNativeErrorInternal;
  [[no_unique_address]] native_dispatch_metrics<
      CollectStats, WithExtension && !std::is_same_v<ResultType, fb_native_result>> metrics;
};

template <bool CollectStats, bool WithJit, bool WithExtension, typename ResultType>
inline void prepare_native_dispatch(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state) {
  [[maybe_unused]] const auto &input = state.input;
  auto &context = state.context;
  assert(input.stack != nullptr && input.locals != nullptr);
  assert(context.call_stack != nullptr && context.call_stack->size != 0 &&
         context.call_stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
  assert(context.stack_base == input.stack);
  assert(context.stack_pointer >= context.stack_base &&
         context.stack_pointer <= context.stack_limit);
  assert(context.loop_jump_threshold != 0 && context.code != nullptr);
  assert(context.local_stack_base == input.locals);
  assert(context.local_stack_pointer >= context.local_stack_base &&
         context.local_stack_pointer <= context.local_stack_limit);
  const auto &frame = active_frame(context);
  const auto &function = *frame.function_view;
  assert(frame.local_base >= context.local_stack_base);
  assert(frame.local_base + function.local_slot_count <= context.local_stack_limit);
  assert(context.ip <= context.code_size);
  if ((context.runtime_flags & kPendingBlockHeadFlag) != 0) {
    assert(context.ip < context.code_size);
    assert(function.module_view != nullptr && function.module_view->blocks != nullptr);
    assert(context.current_block_index < function.module_view->block_count);
    context.current_block = &function.module_view->blocks[context.current_block_index];
  } else {
    context.current_block =
        (function.module_view != nullptr && function.module_view->blocks != nullptr &&
         context.current_block_index < function.module_view->block_count)
            ? &function.module_view->blocks[context.current_block_index]
            : nullptr;
  }
  context.code = function.code;
  context.code_size = function.code_size;
  context.local_base = frame.local_base;
}

template <bool CollectStats, bool WithExtension, typename ResultType>
inline std::uint32_t
execute_jit_trace(native_dispatch_state<CollectStats, true, WithExtension, ResultType> &state,
                  fireball_call_frame_native &frame, block_index_t block_index, wasm_pc_t pc,
                  std::uint8_t reference, const std::uint8_t *&dispatch_rel) {
  auto &context = state.context;
  // The block record holds a resident slot (jit_abi.md). The header lies at the slot's offset from
  // the code region, so the Interpreter reads no cache structure.
  assert(reference < FB_NATIVE_JIT_NO_TRACE_UNOBSERVED);
  const auto &provider = *state.jit_provider;
  assert(provider.code_base != 0 && provider.trace_offsets != nullptr);
  if constexpr (WithExtension) {
    state.extension->trace_judged(&state.input, block_index, pc);
  }
  const auto *header = reinterpret_cast<const fb_native_jit_trace_header *>(
      provider.code_base + provider.trace_offsets[reference]);
  assert(header->head_pc == pc && header->block_index == block_index);
  assert(header->const_rel_offset >= sizeof(fb_native_jit_trace_exit) &&
         header->const_rel_offset <= header->blob_bytes);
  assert(header->chain_body_count != 0);
  const auto entry = state.jit_provider->trace_entry_address;
  const auto *rel = reinterpret_cast<const std::uint8_t *>(header) + header->const_rel_offset;
  const auto body_count = header->chain_body_count;
  const auto exit_kind = header->exit_kind;
  const auto trace_cookie = reinterpret_cast<std::uintptr_t>(header);
  const auto *trace_exit =
      reinterpret_cast<const fb_native_jit_trace_exit *>(rel - sizeof(fb_native_jit_trace_exit));
  const auto *module = frame.function_view->module_view;
  assert(module != nullptr && block_index < module->block_count);
  [[maybe_unused]] const auto &source_block = module->blocks[block_index];
  // The trace is compiled for this block, so its frame depth equals the block's frame depth.
  assert(header->frame_depth == source_block.frame_depth);
  assert(trace_exit->block_index == kNoBlockIndex || trace_exit->block_index < module->block_count);
  // The function entry reserved its loader-proven peak, including this trace.
  assert(header->chain_words <=
         static_cast<std::uint32_t>(context.stack_limit - context.stack_pointer));
  // Every frame change (entry, call, return) sets these three fields, so they already hold the
  // current frame's values here (see prepare_native_dispatch and the frame-changing operations).
  assert(context.local_base == frame.local_base);
  assert(context.code == frame.function_view->code);
  assert(context.code_size == frame.function_view->code_size);
  context.runtime_flags &= ~fb_native_cps_exit_mask;
  // Control Runtime APIs consume the loader's static edge for this block.
  frame.boundary_next_pc = source_block.next_pc;
  frame.boundary_loops_to = source_block.loops_to;
  // complete() clears kRelCursorReadyFlag, so the rel after a function completion is not reused.
  context.rel = rel;
  if (exit_kind == FB_NATIVE_JIT_TRACE_CALL_CPS) {
    reinterpret_cast<fireball_native_cps_handler>(entry)(&context, context.code + context.ip,
                                                         context.stack_pointer, rel);
    if constexpr (WithExtension) {
      state.extension->trace_executed(&state.input, trace_cookie);
    }
    assert(context.trap_code != 0 || cps_exit_pending(context));
    return body_count;
  }
  const auto completed = reinterpret_cast<fireball_native_jit_trace_entry>(entry)(
      &context, context.code + context.ip, context.stack_pointer, rel);
  if constexpr (WithExtension) {
    state.extension->trace_executed(&state.input, trace_cookie);
  }
  if (!completed) {
    if (context.trap_code != 0) {
      return body_count;
    }
    assert(cps_exit_pending(context));
    const auto exit_kind = cps_exit_kind(context);
    if (exit_kind == kRuntimeApiBoundary) {
      if (context.ip == trace_exit->body_end_ip) {
        context.rel =
            interpreter_rel_after_jit_trace(frame, block_index, trace_exit->interpreter_rel_bytes);
        context.current_block_index = trace_exit->block_index;
        context.current_block =
            trace_exit->next_block != nullptr
                ? static_cast<const fireball_wasm_block_execution_view_native *>(
                      trace_exit->next_block)
                : (trace_exit->block_index < module->block_count
                       ? &module->blocks[trace_exit->block_index]
                       : nullptr);
      }
    } else if (exit_kind == kBlockBoundary) {
      assert((context.runtime_flags & kRelCursorReadyFlag) != 0);
    }
    return body_count;
  }
  assert(context.trap_code == 0 && !cps_exit_pending(context));
  auto &current_frame = active_frame(context);
  const auto *completed_trace_exit =
      reinterpret_cast<const fb_native_jit_trace_exit *>(context.rel);
  assert(completed_trace_exit != nullptr);
  assert(completed_trace_exit->body_end_ip <= current_frame.function_view->code_size);
  assert(context.ip == completed_trace_exit->body_end_ip);
  const auto completed_block_index = completed_trace_exit->source_block_index;
  assert(completed_block_index < module->block_count);
  [[maybe_unused]] const auto &completed_block = module->blocks[completed_block_index];
  assert(completed_block.function_index == current_frame.function_view->function_index);
  assert(completed_trace_exit->block_index == kNoBlockIndex ||
         completed_trace_exit->block_index < module->block_count);
  // The Interpreter CPS handler still needs the source block for an unexecuted
  // control or call terminator after the trace has returned. The compiler decided this.
  if (completed_trace_exit->interpreter_terminator_pending == 0) {
    context.current_block_index = completed_trace_exit->block_index;
    const auto *next_block =
        completed_trace_exit->next_block != nullptr
            ? static_cast<const fireball_wasm_block_execution_view_native *>(
                  completed_trace_exit->next_block)
            : (completed_trace_exit->block_index < module->block_count
                   ? &module->blocks[completed_trace_exit->block_index]
                   : nullptr);
    context.current_block = next_block;
    current_frame.boundary_next_pc = next_block != nullptr ? next_block->next_pc : kSentinel;
    current_frame.boundary_loops_to = next_block != nullptr ? next_block->loops_to : kSentinel;
  } else {
    assert(completed_trace_exit->source_block_index < module->block_count);
    context.current_block_index = completed_trace_exit->source_block_index;
    context.current_block = &module->blocks[completed_trace_exit->source_block_index];
    current_frame.boundary_next_pc = completed_block.next_pc;
    current_frame.boundary_loops_to = completed_block.loops_to;
  }
  const auto *pool = current_frame.function_view->interpreter_annotation_pool;
  dispatch_rel =
      pool == nullptr
          ? nullptr
          : (completed_trace_exit->interpreter_terminator_pending == 0 &&
                     completed_trace_exit->block_index < module->block_count
                 ? pool + module->blocks[completed_trace_exit->block_index]
                              .interpreter_annotation_byte_offset
                 : pool + completed_block.interpreter_annotation_byte_offset +
                       static_cast<std::int32_t>(completed_trace_exit->interpreter_rel_bytes));
  context.rel = dispatch_rel;
  if (backedge_reaches_threshold(context.loop_jump_count, context.loop_jump_threshold)) {
    context.runtime_flags |= kPendingBlockHeadFlag | kRelCursorReadyFlag;
    record_cps_exit(context, kBlockBoundary);
  }
  return body_count;
}

template <bool CollectStats, bool WithJit, bool WithExtension,
          typename ResultType = fb_native_result>
inline void record_dispatch_segment_stats(
    native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
    std::uint32_t executed_bodies) {
  if constexpr (CollectStats) {
    if (executed_bodies == 0) {
      ++state.metrics.stats.interpreted_block_count;
    } else {
      ++state.metrics.stats.trace_count;
      state.metrics.stats.body_count += executed_bodies;
      if (state.metrics.stats.control_handler_pending_trace) {
        ++state.metrics.stats.dispatcher_trace_transitions;
        state.metrics.stats.control_handler_pending_trace = false;
      }
    }
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
inline bool
handle_runtime_exit(native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> &state,
                    std::uint32_t exit_kind) {
  // The exit helper has already written the pending flag, the instruction pointer, and the
  // trap code. Exit kinds and statuses share their values, so the kind is the status.
  auto &context = state.context;
  state.status = exit_kind;
  switch (exit_kind) {
  case kBlockBoundary:
    if constexpr (CollectStats) {
      ++state.metrics.stats.control_handler_count;
      state.metrics.stats.control_handler_pending_trace = true;
    }
    if (backedge_reaches_threshold(context.loop_jump_count, context.loop_jump_threshold)) {
#if defined(FB_BENCH_WASI_STUB)
      context.loop_jump_count = 0;
      return true;
#else
      state.status = kDispatchYield;
      return false;
#endif
    }
    return true;
  case kComplete:
    if constexpr (CollectStats) {
      ++state.metrics.stats.control_handler_count;
    }
    return false;
  case kDebugStop:
    if constexpr (!std::is_void_v<Debugger>) {
      return false;
    } else {
      assert(false && "debug stop requires a debugger handler table");
      __builtin_unreachable();
    }
  case kTrap:
  case kRuntimeApiBoundary:
    return false;
  default:
    assert(false && "unknown CPS exit kind");
    __builtin_unreachable();
  }
}

template <bool CollectStats, bool WithJit, bool WithExtension, typename Debugger,
          typename ResultType>
int run_native_dispatch_abi(const dispatch_input_t<WithExtension> *input, ResultType *result) {
  assert(result != nullptr && input != nullptr);
  const auto &call = base_dispatch_input<WithExtension>(*input);
  const auto *extension = execution_extension<WithExtension>(*input);
  assert(call.context != nullptr);
  *result = {};

  if constexpr (WithExtension) {
    assert(extension != nullptr);
    assert(extension->observe != nullptr);
    assert(extension->trace_executed != nullptr);
  } else {
    assert(extension == nullptr);
  }
  const auto *jit_provider = call.jit_provider;
  if constexpr (WithJit) {
    assert(jit_provider != nullptr && jit_provider->owner != 0);
    assert(jit_provider->observe_block != nullptr && jit_provider->finish_boundary != nullptr &&
           jit_provider->trace_entry_address != 0 && jit_provider->code_base != 0 &&
           jit_provider->trace_offsets != nullptr);
  } else {
    assert(jit_provider == nullptr);
  }

  if constexpr (!std::is_void_v<Debugger>) {
    [[maybe_unused]] auto *debug = static_cast<debug_context *>(call.context);
    assert(debug != nullptr && debug->control != nullptr);
    assert(debug->control->breakpoint_count == 0 || debug->control->breakpoints != nullptr);
  }
  auto &context = *static_cast<execution_context *>(call.context);
  native_dispatch_state<CollectStats, WithJit, WithExtension, ResultType> state{
      call, extension, jit_provider, context, kNativeErrorInternal, {}};
  prepare_native_dispatch(state);
  // Boundary overrides are valid only within one Runtime dispatch.
  for (frame_depth_t index = 0; index < context.call_stack->size; ++index) {
    auto &frame = context.call_stack->frames[index];
    frame.boundary_next_pc = kSentinel;
    frame.boundary_loops_to = kSentinel;
  }

  const auto previous_runtime_flags = context.runtime_flags;
  context.runtime_flags &= ~kJitDispatchFlag;
  if constexpr (WithJit) {
    context.runtime_flags |= kJitDispatchFlag;
  }
  context.runtime_flags &= ~kStopAtBlockBoundaryFlag;
  assert((context.runtime_flags & kRelCursorReadyFlag) != 0);
  while (true) {
    auto &frame = active_frame(context);
    std::uint32_t executed_bodies = 0;
    const std::uint8_t *dispatch_rel = nullptr;
    auto block_index = (context.runtime_flags & kPendingBlockHeadFlag) != 0
                           ? context.current_block_index
                           : kNoBlockIndex;
    const auto ip = context.ip;
    const auto block_head =
        (context.runtime_flags & kPendingBlockHeadFlag) != 0 && ip < context.code_size;
    // The block record of the head is read once; the observation below reuses it.
    std::uint8_t block_reference = FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
    if constexpr (std::is_void_v<Debugger>) {
      if constexpr (WithJit) {
        if (block_head) {
          // A trace reference in the block record exists only in a COMPILED card (the JIT writes
          // it at install), so the record alone decides whether a trace is entered. A control-first
          // block is never profiled, so its record never holds a reference (see
          // observed_interpreter_body).
          const auto pc = frame.function_view->code_pc_offset + ip;
          assert(context.current_block == &frame.function_view->module_view->blocks[block_index]);
          block_reference = context.current_block->jit_cache_reference;
          if (block_reference != FB_NATIVE_JIT_NO_TRACE_OBSERVED &&
              block_reference != FB_NATIVE_JIT_NO_TRACE_UNOBSERVED) {
            executed_bodies = execute_jit_trace<CollectStats, WithExtension, ResultType>(
                state, frame, block_index, pc, block_reference, dispatch_rel);
          }
        }
      }
    }
    record_dispatch_segment_stats(state, executed_bodies);
    if (executed_bodies != 0 && cps_exit_pending(context)) {
      // A JIT terminal Runtime API already performed the operation and set the
      // interpreter continuation. Resume at the next dispatch iteration.
    } else if (executed_bodies != 0 && context.trap_code != 0) {
      record_cps_exit(context, kTrap);
    } else {
      assert(context.ip < context.code_size);
      clear_cps_exit(context);
      const auto interpreter_ip = context.ip;
      // No trace ran here, so block_index and ip still hold the values of the block head judgment.
      assert(executed_bodies != 0 || !block_head ||
             (frame.function_view->module_view != nullptr &&
              block_index < frame.function_view->module_view->block_count));
      [[maybe_unused]] bool observed_interpreter_body = false;
      [[maybe_unused]] bool observed_jit_head = false;
      if constexpr (WithExtension) {
        observed_interpreter_body = block_head && executed_bodies == 0 &&
                                    fireball::opcode_is_block_body(context.code[interpreter_ip]);
      }
      if constexpr (WithJit) {
        observed_jit_head = block_head && executed_bodies == 0;
      }
      const std::uint8_t *rel = dispatch_rel;
      if (executed_bodies == 0) {
        rel = context.rel;
      }
      // Every terminal handler writes a fresh CPS exit kind.
      dispatch_next<Debugger, WithJit>(&context, context.code + context.ip, context.stack_pointer,
                                       rel);
      const auto pc = frame.function_view->code_pc_offset + interpreter_ip;
      if constexpr (WithJit) {
        // Only an OBSERVED record (a trackable head without a trace) is observed; UNOBSERVED
        // heads are not trackable, so their observation would record nothing.
        if (observed_jit_head && block_reference == FB_NATIVE_JIT_NO_TRACE_OBSERVED) {
          [[maybe_unused]] const auto observed =
              state.jit_provider->observe_block(state.jit_provider->owner, block_index, pc);
          assert(observed == 0 || observed == 1);
        }
      }
      if constexpr (WithExtension) {
        if (observed_interpreter_body && state.extension->observe(&state.input, pc)) {
          if constexpr (!std::is_same_v<ResultType, fb_native_result>) {
            ++state.metrics.observations.eligible_block_visits;
          }
        }
      }
    }
    const auto exit_kind = cps_exit_kind(context);
    // Keep JIT targets for the Runtime API operation that resumes this segment.
    if constexpr (WithJit) {
      if (executed_bodies != 0 && exit_kind != kRuntimeApiBoundary) {
        frame.boundary_next_pc = kSentinel;
        frame.boundary_loops_to = kSentinel;
      }
    }
    // Every stopped iteration has a WASM execution status in the shared state.
    if (!handle_runtime_exit<CollectStats, WithJit, WithExtension, Debugger, ResultType>(
            state, exit_kind)) {
      break;
    }
  }

  constexpr auto kDispatchStateFlags =
      kPendingBlockHeadFlag | kRelCursorReadyFlag | kJitDispatchFlag;
  context.runtime_flags = (previous_runtime_flags & ~kDispatchStateFlags) |
                          (context.runtime_flags & (kPendingBlockHeadFlag | kRelCursorReadyFlag));
  result->status = state.status;
  // Internal block boundaries stay in this loop; publish the stack only at the
  // Runtime handoff.
  if constexpr (CollectStats) {
    result->trace_count = state.metrics.stats.trace_count;
    result->body_count = state.metrics.stats.body_count;
    result->dispatcher_trace_transitions = state.metrics.stats.dispatcher_trace_transitions;
    result->control_handler_count = state.metrics.stats.control_handler_count;
    result->interpreted_block_count = state.metrics.stats.interpreted_block_count;
    result->block_search_cache_hits = state.metrics.stats.block_search_cache_hits;
    result->block_search_cache_misses = state.metrics.stats.block_search_cache_misses;
  }
  if constexpr (WithExtension && !std::is_same_v<ResultType, fb_native_result>) {
    result->eligible_block_visits = state.metrics.observations.eligible_block_visits;
  }
  if constexpr (WithJit) {
    [[maybe_unused]] const auto finished =
        jit_provider->finish_boundary(jit_provider->owner, result->status);
    assert(finished == 1);
  }
  return 1;
}

int run_native_step_abi(const fb_native_step_call *call, fb_native_result *output) {
  assert(call != nullptr && output != nullptr);
  *output = {};
  assert(call->code != nullptr && call->context != nullptr);
  assert(call->stack != nullptr && call->locals != nullptr);
  assert(call->code_bytes <= std::numeric_limits<std::uint32_t>::max());
  assert(call->stack_capacity <= FIREBALL_NATIVE_VALUE_STACK_CAPACITY &&
         call->stack_size <= call->stack_capacity);
  assert(call->context_bytes >= sizeof(fireball_execution_context_native));
  assert(call->stack_bytes >= FIREBALL_NATIVE_VALUE_STACK_CAPACITY * sizeof(std::uint32_t));
  assert(call->locals_bytes >=
         static_cast<std::uint64_t>(call->local_slots) * sizeof(std::uint32_t));
  assert(call->ip < call->code_bytes);

  const auto *raw_code = call->code;
  auto *execution_context = static_cast<fireball_execution_context_native *>(call->context);
  auto *stack = call->stack;
  auto *locals = call->locals;
  execution_context->stack_base = stack;
  execution_context->stack_pointer = stack + call->stack_size;
  execution_context->stack_limit = stack + call->stack_capacity;
  execution_context->local_stack_base = locals;
  execution_context->local_stack_limit = locals + call->locals_bytes / sizeof(std::uint32_t);
  assert(execution_context->call_stack != nullptr);
  assert(execution_context->call_stack->size != 0);
  assert(execution_context->call_stack->size <= FIREBALL_NATIVE_CALL_STACK_CAPACITY);
  assert(execution_context->call_frame_base != nullptr);
  assert(execution_context->call_frame_base >= execution_context->call_stack->frames &&
         execution_context->call_frame_base <
             execution_context->call_stack->frames + execution_context->call_stack->size);

  execution_context->ip = call->ip;
  execution_context->code = raw_code;
  execution_context->code_size = static_cast<std::uint32_t>(call->code_bytes);

  execution_context->trap_code = 0;
  const auto &active =
      execution_context->call_stack->frames[execution_context->call_stack->size - 1];
  assert(active.function_view != nullptr);
  const auto *module_view = active.function_view->module_view;
  execution_context->current_block =
      (module_view != nullptr && module_view->blocks != nullptr &&
       execution_context->current_block_index < module_view->block_count)
          ? &module_view->blocks[execution_context->current_block_index]
          : nullptr;
  auto *local_base = active.local_base;
  auto *local_stack_pointer = active.local_base + active.function_view->local_slot_count;
  assert(local_stack_pointer <= execution_context->local_stack_limit);
  execution_context->local_stack_pointer = local_stack_pointer;
  execution_context->local_base = local_base;
  auto *sp = execution_context->stack_pointer;
  clear_cps_exit(*execution_context);
  execution_context->runtime_flags &= ~kPendingBlockHeadFlag;
  (void)dispatch_next<block_step_aspect, false>(execution_context, raw_code + call->ip, sp,
                                                call->rel);
  const auto exit_kind = cps_exit_kind(*execution_context);
  assert(exit_kind == kBlockBoundary || exit_kind == kComplete || exit_kind == kTrap ||
         exit_kind == kRuntimeApiBoundary);
  output->status = exit_kind;
  clear_cps_exit(*execution_context);
  return 1;
}

} // namespace fireball::interpreter

#ifdef FB_INTERPRETER_MEASURED_RESULT
namespace fireball::interpreter {
// QA owns the result type. Only the QA build emits these dispatcher variants.
template int run_native_dispatch_abi<false, false, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<false, false, true, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_extension_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, false, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, false, true, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_extension_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, true, false, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<true, true, true, void, FB_INTERPRETER_MEASURED_RESULT>(
    const fb_native_dispatch_extension_call *, FB_INTERPRETER_MEASURED_RESULT *);
template int run_native_dispatch_abi<false, true, true, void, fb_native_result>(
    const fb_native_dispatch_extension_call *, fb_native_result *);
} // namespace fireball::interpreter
#endif

using namespace fireball::interpreter;

extern "C" FB_PYSIM_INTERPRETER_EXPORT int fb_native_run_step(const fb_native_step_call *call,
                                                              fb_native_result *result) {
  return run_native_step_abi(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_dispatch(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, false, false>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_dispatch_jit(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, true, false>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT int
fb_native_run_debug_dispatch(const fb_native_dispatch_call *call, fb_native_result *result) {
  return run_native_dispatch_abi<false, false, false, debugger_aspect>(call, result);
}

extern "C" FB_PYSIM_INTERPRETER_EXPORT const void *fb_native_jit_call_handlers() {
  return static_cast<const void *>(kJitCallHandlers.data());
}
