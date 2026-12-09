/** @file @brief RPN式スレッドインタープリタ（REQ-097 D、CPS末尾呼出しディスパッチ表方式）の実装。 */
#include "native_rpn_interpreter.hxx"
#include "native_cps_handlers.hxx"
#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <functional>

namespace fireball::interpreter_detail {
using namespace fireball::wasm_runtime;

inline constexpr std::size_t kRpnHandlerTableSize = 64;
inline constexpr std::size_t kRpnCodePushLocal = 0x00;
inline constexpr std::size_t kRpnCodePushImm = 0x01;
inline constexpr std::size_t kRpnCodeEnd = 0x02;
inline constexpr std::size_t kRpnCodeEndStack = 0x03;
inline constexpr std::size_t kRpnCodeBinopBase = 0x04;
inline constexpr std::size_t kRpnCodeUnaryBase = 0x1D;
inline constexpr std::size_t kRpnCodeSpecBase = 0x21;
inline constexpr std::size_t kRpnCodePushLocalU8 = 0x33;
inline constexpr std::size_t kRpnCodePushImmS8 = 0x34;
inline constexpr std::size_t kRpnCodeEndU8 = 0x35;

enum class rpn_operand_kind {
  local,
  imm,
  top,
};

enum class rpn_dest_kind {
  top,
  local,
  value_exit,
};

struct rpn_dispatch_table_holder {
  static const std::array<fireball_native_cps_handler, kRpnHandlerTableSize> kHandlers;
};

[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
dispatch_rpn(execution_context *context, const std::uint8_t *instruction_ip, std::uint32_t *rpn_sp,
             const std::uint8_t *pc) {
  assert(*pc < rpn_dispatch_table_holder::kHandlers.size());
  [[clang::musttail]] return rpn_dispatch_table_holder::kHandlers[*pc](context, instruction_ip,
                                                                       rpn_sp, pc);
}

[[gnu::always_inline]] inline FIREBALL_CPS_CALL void
exit_rpn_dispatch(execution_context *context, const std::uint8_t *next_ip, std::uint32_t *next_sp,
                  const std::uint8_t *next_rel) {
  if ((context->runtime_flags & kJitDispatchFlag) != 0) [[unlikely]] {
    [[clang::musttail]] return dispatch_next<void, true>(context, next_ip, next_sp, next_rel);
  }
  [[clang::musttail]] return dispatch_next<void, false>(context, next_ip, next_sp, next_rel);
}

template <rpn_operand_kind Kind>
[[gnu::always_inline]] inline std::uint32_t read_rpn_operand(const std::uint32_t *local_base,
                                                             const std::uint32_t *rpn_sp,
                                                             const std::uint8_t *&cursor) {
  if constexpr (Kind == rpn_operand_kind::local) {
    return local_base[read_u16(cursor)];
  } else if constexpr (Kind == rpn_operand_kind::imm) {
    return static_cast<std::uint32_t>(read_s32(cursor));
  } else {
    return rpn_sp[-1];
  }
}

template <typename WidthTag>
inline frame_word_offset_t read_local_offset(const std::uint8_t *&cursor) {
  if constexpr (sizeof(WidthTag) == 1) {
    return static_cast<frame_word_offset_t>(read_u8(cursor));
  } else {
    return static_cast<frame_word_offset_t>(read_u16(cursor));
  }
}

template <typename WidthTag>
FIREBALL_CPS_CALL void rpn_push_local(execution_context *context, const std::uint8_t *instruction_ip,
                                      std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint8_t *cursor = pc + 1;
  const auto offset = read_local_offset<WidthTag>(cursor);
  *rpn_sp++ = context->current_local_base[offset];
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp, cursor);
}

template <typename WidthTag>
FIREBALL_CPS_CALL void rpn_push_imm(execution_context *context, const std::uint8_t *instruction_ip,
                                    std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint8_t *cursor = pc + 1;
  std::uint32_t value = 0;
  if constexpr (sizeof(WidthTag) == 1) {
    value = static_cast<std::uint32_t>(static_cast<std::int32_t>(
        static_cast<std::int8_t>(read_u8(cursor))));
  } else {
    value = static_cast<std::uint32_t>(read_s32(cursor));
  }
  *rpn_sp++ = value;
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp, cursor);
}

template <typename WidthTag>
FIREBALL_CPS_CALL void rpn_end(execution_context *context, const std::uint8_t *instruction_ip,
                               std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint8_t *cursor = pc + 1;
  const auto target = read_local_offset<WidthTag>(cursor);
  const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
  const auto code_length = read_u8(cursor);
  context->current_local_base[target] = rpn_sp[-1];
  [[clang::musttail]] return exit_rpn_dispatch(context, instruction_ip + code_length, rpn_sp - 1,
                                               pc + continuation);
}

FIREBALL_CPS_CALL void rpn_end_stack(execution_context *context, const std::uint8_t *instruction_ip,
                                     std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint8_t *cursor = pc + 1;
  const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
  const auto code_length = read_u8(cursor);
  [[clang::musttail]] return exit_rpn_dispatch(context, instruction_ip + code_length, rpn_sp,
                                               pc + continuation);
}

template <auto Fn>
FIREBALL_CPS_CALL void rpn_binop(execution_context *context, const std::uint8_t *instruction_ip,
                                 std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint32_t lhs = rpn_sp[-2];
  const std::uint32_t rhs = rpn_sp[-1];
  rpn_sp[-2] = static_cast<std::uint32_t>(Fn(lhs, rhs));
  --rpn_sp;
  ++pc;
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp, pc);
}

template <auto Fn>
FIREBALL_CPS_CALL void rpn_checked_binop(execution_context *context,
                                         const std::uint8_t *instruction_ip, std::uint32_t *rpn_sp,
                                         const std::uint8_t *pc) {
  std::uint32_t result = 0;
  std::uint32_t trap_code = 0;
  if (!Fn(rpn_sp[-2], rpn_sp[-1], result, trap_code)) [[unlikely]] {
    context->operand_stack_pointer = rpn_sp;
    trap(*context, trap_code, instruction_offset(*context, instruction_ip + pc[1]));
    return;
  }
  rpn_sp[-2] = result;
  --rpn_sp;
  pc += 2;
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp, pc);
}

template <auto Fn>
FIREBALL_CPS_CALL void rpn_unary(execution_context *context, const std::uint8_t *instruction_ip,
                                 std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  rpn_sp[-1] = static_cast<std::uint32_t>(Fn(rpn_sp[-1]));
  ++pc;
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp, pc);
}

template <rpn_operand_kind LhsKind, rpn_operand_kind RhsKind, std::ptrdiff_t Temps,
          rpn_dest_kind DestKind, auto Fn>
FIREBALL_CPS_CALL void rpn_spec(execution_context *context, const std::uint8_t *instruction_ip,
                                std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  const std::uint8_t *cursor = pc + 1;
  auto *const local_base = context->current_local_base;
  const std::uint32_t lhs = read_rpn_operand<LhsKind>(local_base, rpn_sp, cursor);
  const std::uint32_t rhs = read_rpn_operand<RhsKind>(local_base, rpn_sp, cursor);
  const auto result = static_cast<std::uint32_t>(Fn(lhs, rhs));
  if constexpr (DestKind == rpn_dest_kind::top) {
    rpn_sp[-Temps] = result;
    [[clang::musttail]] return dispatch_rpn(context, instruction_ip, rpn_sp + 1 - Temps, cursor);
  } else {
    if constexpr (DestKind == rpn_dest_kind::local) {
      local_base[read_u16(cursor)] = result;
    } else {
      rpn_sp[-Temps] = result;
    }
    const std::uint8_t *tail = cursor;
    const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
    const auto code_length = read_u8(cursor);
    auto *const next_sp = DestKind == rpn_dest_kind::local ? rpn_sp - Temps : rpn_sp - Temps + 1;
    [[clang::musttail]] return exit_rpn_dispatch(context, instruction_ip + code_length, next_sp,
                                                 tail + continuation);
  }
}

FIREBALL_CPS_CALL void rpn_invalid(execution_context *context, const std::uint8_t *instruction_ip,
                                   std::uint32_t *rpn_sp, const std::uint8_t *pc) {
  (void)context;
  (void)instruction_ip;
  (void)rpn_sp;
  (void)pc;
  assert(false && "invalid RPN element");
}

constexpr void
init_rpn_binop_handlers(std::array<fireball_native_cps_handler, kRpnHandlerTableSize> &handlers) {
  handlers[kRpnCodeBinopBase + 0] = &rpn_binop<std::plus<>{}>;
  handlers[kRpnCodeBinopBase + 1] = &rpn_binop<std::minus<>{}>;
  handlers[kRpnCodeBinopBase + 2] = &rpn_binop<std::multiplies<>{}>;
  handlers[kRpnCodeBinopBase + 3] = &rpn_checked_binop<&opcode_div_signed<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 4] = &rpn_checked_binop<&opcode_div_unsigned<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 5] = &rpn_checked_binop<&opcode_rem_signed<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 6] = &rpn_checked_binop<&opcode_rem_unsigned<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 7] = &rpn_binop<std::bit_and<>{}>;
  handlers[kRpnCodeBinopBase + 8] = &rpn_binop<std::bit_or<>{}>;
  handlers[kRpnCodeBinopBase + 9] = &rpn_binop<std::bit_xor<>{}>;
  handlers[kRpnCodeBinopBase + 10] = &rpn_binop<&opcode_shift_left<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 11] = &rpn_binop<&opcode_shift_right_signed<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 12] = &rpn_binop<&opcode_shift_right_unsigned<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 13] = &rpn_binop<&opcode_rotate_left<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 14] = &rpn_binop<&opcode_rotate_right<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 15] = &rpn_binop<std::equal_to<>{}>;
  handlers[kRpnCodeBinopBase + 16] = &rpn_binop<std::not_equal_to<>{}>;
  handlers[kRpnCodeBinopBase + 17] = &rpn_binop<&opcode_signed_lt<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 18] = &rpn_binop<std::less<>{}>;
  handlers[kRpnCodeBinopBase + 19] = &rpn_binop<&opcode_signed_gt<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 20] = &rpn_binop<std::greater<>{}>;
  handlers[kRpnCodeBinopBase + 21] = &rpn_binop<&opcode_signed_le<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 22] = &rpn_binop<std::less_equal<>{}>;
  handlers[kRpnCodeBinopBase + 23] = &rpn_binop<&opcode_signed_ge<std::uint32_t>>;
  handlers[kRpnCodeBinopBase + 24] = &rpn_binop<std::greater_equal<>{}>;
}

constexpr void
init_rpn_spec_handlers(std::array<fireball_native_cps_handler, kRpnHandlerTableSize> &handlers) {
  using op_t = rpn_operand_kind;
  using dst_t = rpn_dest_kind;
  handlers[kRpnCodeSpecBase + 0] =
      &rpn_spec<op_t::local, op_t::local, 0, dst_t::top, std::multiplies<>{}>;
  handlers[kRpnCodeSpecBase + 1] =
      &rpn_spec<op_t::top, op_t::imm, 1, dst_t::top, &opcode_shift_right_signed<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 2] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::local,
                &opcode_shift_right_unsigned<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 3] =
      &rpn_spec<op_t::local, op_t::local, 0, dst_t::local, std::minus<>{}>;
  handlers[kRpnCodeSpecBase + 4] =
      &rpn_spec<op_t::local, op_t::local, 0, dst_t::top, std::plus<>{}>;
  handlers[kRpnCodeSpecBase + 5] =
      &rpn_spec<op_t::top, op_t::local, 1, dst_t::local, std::minus<>{}>;
  handlers[kRpnCodeSpecBase + 6] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::top, &opcode_signed_gt<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 7] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::top, &opcode_signed_lt<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 8] =
      &rpn_spec<op_t::local, op_t::local, 0, dst_t::top, std::greater<>{}>;
  handlers[kRpnCodeSpecBase + 9] =
      &rpn_spec<op_t::top, op_t::imm, 1, dst_t::value_exit,
                &opcode_shift_right_signed<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 10] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::value_exit, &opcode_signed_lt<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 11] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::value_exit, &opcode_signed_gt<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 12] =
      &rpn_spec<op_t::local, op_t::local, 0, dst_t::top, &opcode_signed_lt<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 13] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::top,
                &opcode_shift_right_unsigned<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 14] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::top, &opcode_shift_left<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 15] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::top, &opcode_shift_right_signed<std::uint32_t>>;
  handlers[kRpnCodeSpecBase + 16] =
      &rpn_spec<op_t::local, op_t::imm, 0, dst_t::local, std::plus<>{}>;
  handlers[kRpnCodeSpecBase + 17] =
      &rpn_spec<op_t::top, op_t::local, 1, dst_t::local, std::plus<>{}>;
}

constexpr auto make_rpn_handlers() {
  std::array<fireball_native_cps_handler, kRpnHandlerTableSize> handlers{};
  handlers.fill(&rpn_invalid);
  handlers[kRpnCodePushLocal] = &rpn_push_local<std::uint16_t>;
  handlers[kRpnCodePushImm] = &rpn_push_imm<std::uint32_t>;
  handlers[kRpnCodeEnd] = &rpn_end<std::uint16_t>;
  handlers[kRpnCodeEndStack] = &rpn_end_stack;
  init_rpn_binop_handlers(handlers);
  handlers[kRpnCodeUnaryBase + 0] = &rpn_unary<&opcode_eqz<std::uint32_t>>;
  handlers[kRpnCodeUnaryBase + 1] = &rpn_unary<&opcode_clz<std::uint32_t>>;
  handlers[kRpnCodeUnaryBase + 2] = &rpn_unary<&opcode_ctz<std::uint32_t>>;
  handlers[kRpnCodeUnaryBase + 3] = &rpn_unary<&opcode_popcount<std::uint32_t>>;
  init_rpn_spec_handlers(handlers);
  handlers[kRpnCodePushLocalU8] = &rpn_push_local<std::uint8_t>;
  handlers[kRpnCodePushImmS8] = &rpn_push_imm<std::uint8_t>;
  handlers[kRpnCodeEndU8] = &rpn_end<std::uint8_t>;
  return handlers;
}

constinit const std::array<fireball_native_cps_handler, kRpnHandlerTableSize>
    rpn_dispatch_table_holder::kHandlers = make_rpn_handlers();

FIREBALL_CPS_CALL void eval_rpn_expr(execution_context *context, const std::uint8_t *instruction_ip,
                                     std::uint32_t *sp, const std::uint8_t *rel) {
  [[clang::musttail]] return dispatch_rpn(context, instruction_ip, sp, rel);
}

} // namespace fireball::interpreter_detail
