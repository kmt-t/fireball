/** @file @brief RPN式スレッドインタープリタ（REQ-097 D、computed-goto ラベル表方式）の実装。 */
#include "native_rpn_interpreter.hxx"
#include "native_cps_handlers.hxx"
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <functional>

namespace fireball::interpreter_detail {
using namespace fireball::wasm_runtime;

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wgnu-label-as-value"
FIREBALL_CPS_CALL void eval_rpn_expr(execution_context *context, const std::uint8_t *instruction_ip,
                                     std::uint32_t *sp, const std::uint8_t *rel) {
  __extension__ static const void *const kLabels[64] = {
      /* 0x00 */ &&op_push_local,
      /* 0x01 */ &&op_push_imm,
      /* 0x02 */ &&op_end,
      /* 0x03 */ &&op_end_stack,
      /* 0x04..0x1C: binary operators 0..24 */
      &&op_binop_0,
      &&op_binop_1,
      &&op_binop_2,
      &&op_binop_3,
      &&op_binop_4,
      &&op_binop_5,
      &&op_binop_6,
      &&op_binop_7,
      &&op_binop_8,
      &&op_binop_9,
      &&op_binop_10,
      &&op_binop_11,
      &&op_binop_12,
      &&op_binop_13,
      &&op_binop_14,
      &&op_binop_15,
      &&op_binop_16,
      &&op_binop_17,
      &&op_binop_18,
      &&op_binop_19,
      &&op_binop_20,
      &&op_binop_21,
      &&op_binop_22,
      &&op_binop_23,
      &&op_binop_24,
      /* 0x1D..0x20: unary operators 0..3 */
      &&op_unary_0,
      &&op_unary_1,
      &&op_unary_2,
      &&op_unary_3,
      /* 0x21..0x32: specialised forms 0..17 */
      &&op_spec_0,
      &&op_spec_1,
      &&op_spec_2,
      &&op_spec_3,
      &&op_spec_4,
      &&op_spec_5,
      &&op_spec_6,
      &&op_spec_7,
      &&op_spec_8,
      &&op_spec_9,
      &&op_spec_10,
      &&op_spec_11,
      &&op_spec_12,
      &&op_spec_13,
      &&op_spec_14,
      &&op_spec_15,
      &&op_spec_16,
      &&op_spec_17,
      /* 0x33..0x35: compact 8-bit operand variants */
      &&op_push_local_u8,
      &&op_push_imm_s8,
      &&op_end_u8,
      /* 0x36..0x3F */
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
      &&op_invalid,
  };

  auto *const local_base = context->current_local_base;
  auto *rpn_sp = sp;
  const auto *pc = rel;
#define RPN_DISPATCH()                                                                             \
  do {                                                                                             \
    assert(*pc < 64);                                                                              \
    goto *kLabels[*pc];                                                                            \
  } while (false)

#define RPN_EXIT_DISPATCH(NEXT_IP, NEXT_SP, NEXT_REL)                                              \
  do {                                                                                             \
    const auto *const next_ip_ = (NEXT_IP);                                                        \
    auto *const next_sp_ = (NEXT_SP);                                                              \
    const auto *const next_rel_ = (NEXT_REL);                                                      \
    if ((context->runtime_flags & kJitDispatchFlag) != 0) [[unlikely]] {                           \
      [[clang::musttail]] return dispatch_next<void, true>(context, next_ip_, next_sp_,            \
                                                           next_rel_);                             \
    }                                                                                              \
    [[clang::musttail]] return dispatch_next<void, false>(context, next_ip_, next_sp_, next_rel_); \
  } while (false)

  RPN_DISPATCH();

op_push_local: {
  const std::uint8_t *cursor = pc + 1;
  const auto offset = static_cast<frame_word_offset_t>(read_u16(cursor));
  *rpn_sp++ = local_base[offset];
  pc = cursor;
  RPN_DISPATCH();
}

op_push_local_u8: {
  const std::uint8_t *cursor = pc + 1;
  const auto offset = static_cast<frame_word_offset_t>(read_u8(cursor));
  *rpn_sp++ = local_base[offset];
  pc = cursor;
  RPN_DISPATCH();
}

op_push_imm: {
  const std::uint8_t *cursor = pc + 1;
  *rpn_sp++ = static_cast<std::uint32_t>(read_s32(cursor));
  pc = cursor;
  RPN_DISPATCH();
}

op_push_imm_s8: {
  const std::uint8_t *cursor = pc + 1;
  *rpn_sp++ = static_cast<std::uint32_t>(static_cast<std::int32_t>(static_cast<std::int8_t>(read_u8(cursor))));
  pc = cursor;
  RPN_DISPATCH();
}

op_end: {
  const std::uint8_t *cursor = pc + 1;
  const auto target = static_cast<frame_word_offset_t>(read_u16(cursor));
  const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
  const auto code_length = read_u8(cursor);
  local_base[target] = rpn_sp[-1];
  RPN_EXIT_DISPATCH(instruction_ip + code_length, rpn_sp - 1, pc + continuation);
}

op_end_u8: {
  const std::uint8_t *cursor = pc + 1;
  const auto target = static_cast<frame_word_offset_t>(read_u8(cursor));
  const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
  const auto code_length = read_u8(cursor);
  local_base[target] = rpn_sp[-1];
  RPN_EXIT_DISPATCH(instruction_ip + code_length, rpn_sp - 1, pc + continuation);
}

op_end_stack: {
  const std::uint8_t *cursor = pc + 1;
  const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));
  const auto code_length = read_u8(cursor);
  RPN_EXIT_DISPATCH(instruction_ip + code_length, rpn_sp, pc + continuation);
}

#define RPN_BINOP(K, EXPR)                                                                         \
  op_binop_##K : {                                                                                 \
    const std::uint32_t lhs = rpn_sp[-2];                                                          \
    const std::uint32_t rhs = rpn_sp[-1];                                                          \
    rpn_sp[-2] = (EXPR);                                                                           \
    --rpn_sp;                                                                                      \
    ++pc;                                                                                          \
    RPN_DISPATCH();                                                                                \
  }
#define RPN_CHECKED(K, FN)                                                                         \
  op_binop_##K : {                                                                                 \
    std::uint32_t result = 0;                                                                      \
    std::uint32_t trap_code = 0;                                                                   \
    if (!FN<std::uint32_t>(rpn_sp[-2], rpn_sp[-1], result, trap_code)) [[unlikely]] {              \
      context->operand_stack_pointer = rpn_sp;                                                     \
      trap(*context, trap_code, instruction_offset(*context, instruction_ip + pc[1]));             \
      return;                                                                                      \
    }                                                                                              \
    rpn_sp[-2] = result;                                                                           \
    --rpn_sp;                                                                                      \
    pc += 2;                                                                                       \
    RPN_DISPATCH();                                                                                \
  }

  RPN_BINOP(0, std::plus<>{}(lhs, rhs))
  RPN_BINOP(1, std::minus<>{}(lhs, rhs))
  RPN_BINOP(2, std::multiplies<>{}(lhs, rhs))
  RPN_CHECKED(3, opcode_div_signed)
  RPN_CHECKED(4, opcode_div_unsigned)
  RPN_CHECKED(5, opcode_rem_signed)
  RPN_CHECKED(6, opcode_rem_unsigned)
  RPN_BINOP(7, std::bit_and<>{}(lhs, rhs))
  RPN_BINOP(8, std::bit_or<>{}(lhs, rhs))
  RPN_BINOP(9, std::bit_xor<>{}(lhs, rhs))
  RPN_BINOP(10, opcode_shift_left<std::uint32_t>(lhs, rhs))
  RPN_BINOP(11, opcode_shift_right_signed<std::uint32_t>(lhs, rhs))
  RPN_BINOP(12, opcode_shift_right_unsigned<std::uint32_t>(lhs, rhs))
  RPN_BINOP(13, opcode_rotate_left<std::uint32_t>(lhs, rhs))
  RPN_BINOP(14, opcode_rotate_right<std::uint32_t>(lhs, rhs))
  RPN_BINOP(15, static_cast<std::uint32_t>(std::equal_to<>{}(lhs, rhs)))
  RPN_BINOP(16, static_cast<std::uint32_t>(std::not_equal_to<>{}(lhs, rhs)))
  RPN_BINOP(17, static_cast<std::uint32_t>(opcode_signed_lt<std::uint32_t>(lhs, rhs)))
  RPN_BINOP(18, static_cast<std::uint32_t>(std::less<>{}(lhs, rhs)))
  RPN_BINOP(19, static_cast<std::uint32_t>(opcode_signed_gt<std::uint32_t>(lhs, rhs)))
  RPN_BINOP(20, static_cast<std::uint32_t>(std::greater<>{}(lhs, rhs)))
  RPN_BINOP(21, static_cast<std::uint32_t>(opcode_signed_le<std::uint32_t>(lhs, rhs)))
  RPN_BINOP(22, static_cast<std::uint32_t>(std::less_equal<>{}(lhs, rhs)))
  RPN_BINOP(23, static_cast<std::uint32_t>(opcode_signed_ge<std::uint32_t>(lhs, rhs)))
  RPN_BINOP(24, static_cast<std::uint32_t>(std::greater_equal<>{}(lhs, rhs)))
#undef RPN_CHECKED
#undef RPN_BINOP

#define RPN_UNARY(K, EXPR)                                                                         \
  op_unary_##K : {                                                                                 \
    const std::uint32_t v = rpn_sp[-1];                                                            \
    rpn_sp[-1] = (EXPR);                                                                           \
    ++pc;                                                                                          \
    RPN_DISPATCH();                                                                                \
  }

  RPN_UNARY(0, static_cast<std::uint32_t>(opcode_eqz<std::uint32_t>(v)))
  RPN_UNARY(1, opcode_clz<std::uint32_t>(v))
  RPN_UNARY(2, opcode_ctz<std::uint32_t>(v))
  RPN_UNARY(3, opcode_popcount<std::uint32_t>(v))
#undef RPN_UNARY

#define RPN_ARG_L() local_base[read_u16(cursor)]
#define RPN_ARG_I() static_cast<std::uint32_t>(read_s32(cursor))
#define RPN_ARG_T() rpn_sp[-1]

#define RPN_DEST_T(TEMPS, RESULT)                                                                  \
  do {                                                                                             \
    rpn_sp[-(TEMPS)] = (RESULT);                                                                   \
    rpn_sp += 1 - (TEMPS);                                                                         \
    pc = cursor;                                                                                   \
    RPN_DISPATCH();                                                                                \
  } while (false)

#define RPN_DEST_L(TEMPS, RESULT)                                                                  \
  do {                                                                                             \
    local_base[read_u16(cursor)] = (RESULT);                                                       \
    const std::uint8_t *tail = cursor;                                                             \
    const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));                       \
    const auto code_length = read_u8(cursor);                                                      \
    RPN_EXIT_DISPATCH(instruction_ip + code_length, rpn_sp - (TEMPS), tail + continuation);        \
  } while (false)

#define RPN_DEST_V(TEMPS, RESULT)                                                                  \
  do {                                                                                             \
    rpn_sp[-(TEMPS)] = (RESULT);                                                                   \
    const std::uint8_t *tail = cursor;                                                             \
    const auto continuation = static_cast<std::ptrdiff_t>(read_s16(cursor));                       \
    const auto code_length = read_u8(cursor);                                                      \
    RPN_EXIT_DISPATCH(instruction_ip + code_length, rpn_sp - (TEMPS) + 1, tail + continuation);    \
  } while (false)

#define RPN_SPEC(IDX, EXPR, LK, RK, TEMPS, DEST)                                                   \
  op_spec_##IDX : {                                                                                \
    const std::uint8_t *cursor = pc + 1;                                                           \
    const std::uint32_t lhs = RPN_ARG_##LK();                                                      \
    const std::uint32_t rhs = RPN_ARG_##RK();                                                      \
    RPN_DEST_##DEST(TEMPS, (EXPR));                                                                \
  }

  RPN_SPEC(0, std::multiplies<>{}(lhs, rhs), L, L, 0, T)
  RPN_SPEC(1, opcode_shift_right_signed<std::uint32_t>(lhs, rhs), T, I, 1, T)
  RPN_SPEC(2, opcode_shift_right_unsigned<std::uint32_t>(lhs, rhs), L, I, 0, L)
  RPN_SPEC(3, std::minus<>{}(lhs, rhs), L, L, 0, L)
  RPN_SPEC(4, std::plus<>{}(lhs, rhs), L, L, 0, T)
  RPN_SPEC(5, std::minus<>{}(lhs, rhs), T, L, 1, L)
  RPN_SPEC(6, static_cast<std::uint32_t>(opcode_signed_gt<std::uint32_t>(lhs, rhs)), L, I, 0, T)
  RPN_SPEC(7, static_cast<std::uint32_t>(opcode_signed_lt<std::uint32_t>(lhs, rhs)), L, I, 0, T)
  RPN_SPEC(8, static_cast<std::uint32_t>(std::greater<>{}(lhs, rhs)), L, L, 0, T)
  RPN_SPEC(9, opcode_shift_right_signed<std::uint32_t>(lhs, rhs), T, I, 1, V)
  RPN_SPEC(10, static_cast<std::uint32_t>(opcode_signed_lt<std::uint32_t>(lhs, rhs)), L, I, 0, V)
  RPN_SPEC(11, static_cast<std::uint32_t>(opcode_signed_gt<std::uint32_t>(lhs, rhs)), L, I, 0, V)
  RPN_SPEC(12, static_cast<std::uint32_t>(opcode_signed_lt<std::uint32_t>(lhs, rhs)), L, L, 0, T)
  RPN_SPEC(13, opcode_shift_right_unsigned<std::uint32_t>(lhs, rhs), L, I, 0, T)
  RPN_SPEC(14, opcode_shift_left<std::uint32_t>(lhs, rhs), L, I, 0, T)
  RPN_SPEC(15, opcode_shift_right_signed<std::uint32_t>(lhs, rhs), L, I, 0, T)
  RPN_SPEC(16, std::plus<>{}(lhs, rhs), L, I, 0, L)
  RPN_SPEC(17, std::plus<>{}(lhs, rhs), T, L, 1, L)
#undef RPN_SPEC
#undef RPN_DEST_V
#undef RPN_DEST_L
#undef RPN_DEST_T
#undef RPN_ARG_T
#undef RPN_ARG_I
#undef RPN_ARG_L
#undef RPN_EXIT_DISPATCH
#undef RPN_DISPATCH

op_invalid:
  assert(false && "invalid RPN element");
  return;
}
#pragma clang diagnostic pop

} // namespace fireball::interpreter_detail
