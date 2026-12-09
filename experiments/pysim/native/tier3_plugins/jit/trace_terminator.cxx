/** @file @brief トレース終端命令（分岐・呼出し・復帰）の解釈と終端コード生成の実装。 */
#include "trace_terminator.hxx"

#include <cassert>
#include <cstddef>
#include <cstdint>
#include <limits>

#include "../../../tier2_runtime/abi/opcode_attributes.hxx"
#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "common_code_abi.hxx"
#include "jit_internal.hxx"
#include "jit_runtime_apis.hxx"
#include "wasm_leb_decoder.hxx"

namespace fireball::pysim::jit {
namespace {

constexpr std::uint32_t kBrIfAnnotationBytes = 5;
constexpr std::uint32_t kBranchWordBytes = 4;

stencil_view branch_stack_move_stencil(std::uint8_t result_words) {
  switch (result_words) {
  case 0:
    return generated_stencil(asm_generated::br_stack_move_0);
  case 1:
    return generated_stencil(asm_generated::br_stack_move_1);
  case 2:
    return generated_stencil(asm_generated::br_stack_move_2);
  default:
    assert(false);
    return {};
  }
}

int consume_branch_br(trace_builder &builder, stack_model &stack, bool backward,
                      code_ip_t resume_ip, const trace_terminator_context &ctx,
                      trace_terminator_output &out) {
  out.consumed = false;
  if (ctx.interpreter_annotations == nullptr) {
    return -1;
  }
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  if (annotation_offset_64 > ctx.interpreter_annotation_byte_count) {
    return -1;
  }
  const std::uint8_t *cursor =
      ctx.interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
  const std::uint8_t *limit =
      ctx.interpreter_annotations + ctx.interpreter_annotation_byte_count;
  std::uint16_t target_block = 0;
  std::uint8_t target_base = 0;
  std::uint8_t result_words = 0;
  if (!take_annotation_field(cursor, limit, target_block) ||
      !take_annotation_field(cursor, limit, target_base) ||
      !take_annotation_field(cursor, limit, result_words)) {
    return -1;
  }
  if (target_block == FIREBALL_INVALID_BLOCK_INDEX) {
    return 1;
  }
  if (backward) {
    std::uint8_t api_slot = 0;
    if (!runtime_api_slot(kBr, api_slot) ||
        !builder.append_runtime_api(api_slot, ctx.source_ip, nullptr, nullptr, 0,
                                    static_cast<annotation_offset_t>(annotation_offset_64))) {
      return -1;
    }
  }
  assert(result_words <= 2);
  assert(target_base + result_words <= stack.word_count);
  const auto drop = static_cast<std::uint32_t>(stack.word_count - target_base - result_words);
  if (drop != 0) {
    builder.append_patched(branch_stack_move_stencil(result_words),
                           static_cast<std::uint64_t>(drop) * kBranchWordBytes, 4);
  }
  assert(backward ? ctx.next_annotation_offset <= ctx.interpreter_annotation_byte_offset
                  : ctx.next_annotation_offset > ctx.interpreter_annotation_byte_offset);
  out.interpreter_rel_bytes = static_cast<annotation_offset_t>(
      ctx.next_annotation_offset - ctx.interpreter_annotation_byte_offset);
  out.terminal_end_ip = resume_ip;
  out.consumed = true;
  return 1;
}

void consume_terminator_br_if(trace_builder &builder, stack_model &stack,
                              const trace_terminator_context &ctx, trace_terminator_output &out) {
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  if (ctx.interpreter_annotations == nullptr ||
      annotation_offset_64 + kBrIfAnnotationBytes > ctx.interpreter_annotation_byte_count ||
      ctx.next_block_index == FIREBALL_INVALID_BLOCK_INDEX) {
    return;
  }
  const auto *br_cursor =
      ctx.interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
  const auto *br_limit = ctx.interpreter_annotations + ctx.interpreter_annotation_byte_count;
  std::uint8_t width = 0;
  std::uint16_t target_block = FIREBALL_INVALID_BLOCK_INDEX;
  std::uint8_t target_stack_base_words = 0;
  std::uint8_t result_words = 0;
  if (take_annotation_field(br_cursor, br_limit, width) &&
      take_annotation_field(br_cursor, br_limit, target_block) &&
      take_annotation_field(br_cursor, br_limit, target_stack_base_words) &&
      take_annotation_field(br_cursor, br_limit, result_words) &&
      target_block != FIREBALL_INVALID_BLOCK_INDEX && result_words == 0) {
    stack.pop(1);
    builder.branch_exit = trace_builder::branch_exit_kind::br_if_branch;
    builder.branch_target_stack_bytes =
        static_cast<std::uint32_t>(target_stack_base_words) * kBranchWordBytes;
    out.taken_block_index = target_block;
    out.fallthrough_block_index = ctx.next_block_index;
  }
}

bool decode_call_operands(std::uint8_t opcode, const std::uint8_t *code, code_offset_t code_bytes,
                          code_ip_t &cursor) {
  std::uint32_t operand = 0;
  if (!read_unsigned_leb(code, cursor, code_bytes, operand)) {
    return false;
  }
  if (opcode == kCallIndirect) {
    std::uint32_t table_index = 0;
    if (!read_unsigned_leb(code, cursor, code_bytes, table_index)) {
      return false;
    }
  }
  return true;
}

int consume_terminator_call(trace_builder &builder, std::uint8_t opcode, code_ip_t cursor,
                            const trace_terminator_context &ctx, trace_terminator_output &out) {
  if (!decode_call_operands(opcode, ctx.code, ctx.code_bytes, cursor)) {
    return -1;
  }
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max() ||
      ctx.interpreter_annotations == nullptr ||
      annotation_offset_64 > ctx.interpreter_annotation_byte_count ||
      ctx.source_ip < ctx.trace_start_ip) {
    return -1;
  }
  const std::uint8_t *call_cursor =
      ctx.interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
  const std::uint8_t *call_limit =
      ctx.interpreter_annotations + ctx.interpreter_annotation_byte_count;
  std::uint8_t call_width_record = 0;
  std::uint16_t call_function_field = 0;
  if (!take_annotation_field(call_cursor, call_limit, call_width_record) ||
      !take_annotation_field(call_cursor, call_limit, call_function_field)) {
    return -1;
  }
  const auto annotation_after_64 =
      static_cast<std::uint64_t>(call_cursor - ctx.interpreter_annotations);
  out.terminal_end_ip = cursor;
  out.interpreter_rel_bytes = static_cast<annotation_offset_t>(
      annotation_after_64 - ctx.interpreter_annotation_byte_offset);
  if (opcode == kCall) {
    std::uint8_t call_slot = 0;
    if (!runtime_api_slot(kCall, call_slot)) {
      return 0;
    }
    const std::uint64_t immediates[3] = {call_function_field, cursor, ctx.next_block_index};
    const std::uint8_t widths[3] = {sizeof(std::uint16_t), sizeof(code_ip_t),
                                    sizeof(block_index_t)};
    builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
    return builder.append_runtime_api(call_slot, ctx.source_ip, immediates, widths, 3,
                                      static_cast<annotation_offset_t>(annotation_after_64))
               ? 1
               : 0;
  }
  std::uint8_t handler_slot = 0;
  if (!fb_jit_cps_call_handler_slot(opcode, &handler_slot)) {
    return 0;
  }
  return builder.append_cps_call(handler_slot, ctx.source_ip - ctx.trace_start_ip,
                                 static_cast<annotation_offset_t>(annotation_offset_64))
             ? 1
             : 0;
}

int measure_br_table_annotation(code_ip_t &cursor, const trace_terminator_context &ctx,
                                const trace_terminator_output &out,
                                std::uint32_t &annotation_bytes) {
  std::uint32_t case_count = 0;
  if (!read_unsigned_leb(ctx.code, cursor, ctx.code_bytes, case_count)) {
    return -1;
  }
  if (case_count > UINT16_MAX ||
      case_count > (kMaxBodyBytes - sizeof(std::uint16_t)) / kBranchWordBytes - 1u) {
    return 0;
  }
  for (std::uint32_t index = 0; index <= case_count; ++index) {
    std::uint32_t depth = 0;
    if (!read_unsigned_leb(ctx.code, cursor, ctx.code_bytes, depth)) {
      return -1;
    }
  }
  if (ctx.interpreter_annotations == nullptr) {
    return -1;
  }
  const std::uint8_t *target_start =
      ctx.interpreter_annotations + static_cast<std::size_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  const std::uint8_t *target_cursor = target_start;
  const std::uint8_t *target_limit =
      ctx.interpreter_annotations + ctx.interpreter_annotation_byte_count;
  std::uint16_t annotated_count = 0;
  if (!take_annotation_field(target_cursor, target_limit, annotated_count) ||
      annotated_count != case_count) {
    return -1;
  }
  for (std::uint32_t index = 0; index <= case_count; ++index) {
    std::uint16_t target_index = 0;
    std::uint8_t target_stack_base = 0;
    std::uint8_t target_result_words = 0;
    if (!take_annotation_field(target_cursor, target_limit, target_index) ||
        !take_annotation_field(target_cursor, target_limit, target_stack_base) ||
        !take_annotation_field(target_cursor, target_limit, target_result_words)) {
      return -1;
    }
  }
  annotation_bytes = static_cast<std::uint32_t>(target_cursor - target_start);
  return 1;
}

void emit_else_terminator(const trace_terminator_context &ctx, trace_terminator_output &out) {
  const auto resume = static_cast<std::int64_t>(ctx.trace_start_ip) +
                      static_cast<std::int64_t>(ctx.next_pc) -
                      static_cast<std::int64_t>(ctx.head_pc);
  assert(resume >= 0 && resume <= static_cast<std::int64_t>(ctx.code_bytes));
  out.interpreter_rel_bytes = static_cast<annotation_offset_t>(
      ctx.next_annotation_offset - ctx.interpreter_annotation_byte_offset);
  out.consumed = true;
  out.terminal_end_ip = static_cast<code_ip_t>(resume);
}

int emit_function_end_terminator(trace_builder &builder, code_ip_t cursor,
                                 const trace_terminator_context &ctx, trace_terminator_output &out) {
  std::uint8_t return_slot = 0;
  if (!runtime_api_slot(kReturn, return_slot)) {
    return 0;
  }
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max()) {
    return -1;
  }
  builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
  out.terminal_end_ip = cursor;
  const auto rel_off = static_cast<annotation_offset_t>(annotation_offset_64);
  return builder.append_terminal_runtime_api(return_slot, ctx.source_ip, rel_off, false, rel_off)
             ? 1
             : 0;
}

int emit_end_or_else_terminator(trace_builder &builder, std::uint8_t opcode, code_ip_t cursor,
                                const trace_terminator_context &ctx, trace_terminator_output &out,
                                bool &handled) {
  handled = true;
  if (opcode == kEnd && ctx.has_next_pc && ctx.next_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
      ctx.next_pc == (ctx.head_pc - ctx.trace_start_ip) + cursor) {
    out.consumed = true;
    out.terminal_end_ip = cursor;
    return 1;
  }
  if (opcode == kElse && ctx.has_next_pc && ctx.next_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
      ctx.next_pc > ctx.head_pc &&
      ctx.next_annotation_offset > ctx.interpreter_annotation_byte_offset) {
    emit_else_terminator(ctx, out);
    return 1;
  }
  if (opcode == kEnd && ctx.next_block_index == FIREBALL_INVALID_BLOCK_INDEX &&
      cursor == ctx.code_bytes) {
    return emit_function_end_terminator(builder, cursor, ctx, out);
  }
  handled = false;
  return 1;
}

int emit_default_terminal_runtime_api(trace_builder &builder, std::uint8_t opcode, code_ip_t cursor,
                                      const trace_terminator_context &ctx,
                                      const trace_terminator_output &out) {
  std::uint8_t slot = 0;
  if (!runtime_api_slot(opcode, slot)) {
    return 0;
  }
  std::uint32_t annotation_bytes = 0;
  if (opcode == kBrTable) {
    const int br_table_status = measure_br_table_annotation(cursor, ctx, out, annotation_bytes);
    if (br_table_status <= 0) {
      return br_table_status;
    }
  }
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(ctx.interpreter_annotation_byte_offset) +
      out.interpreter_rel_bytes;
  const auto interpreter_rel_after_64 = annotation_offset_64 + annotation_bytes;
  if (annotation_offset_64 > UINT32_MAX ||
      interpreter_rel_after_64 > std::numeric_limits<annotation_offset_t>::max()) {
    return -1;
  }
  const auto annotation_offset = static_cast<annotation_offset_t>(annotation_offset_64);
  if (annotation_bytes != 0 &&
      !(ctx.interpreter_annotations == nullptr && ctx.interpreter_annotation_byte_count == 0) &&
      (ctx.interpreter_annotations == nullptr ||
       annotation_offset > ctx.interpreter_annotation_byte_count ||
       annotation_bytes > ctx.interpreter_annotation_byte_count - annotation_offset)) {
    return -1;
  }
  if (opcode == kReturn) {
    builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
  }
  return builder.append_terminal_runtime_api(
             slot, ctx.source_ip, annotation_offset, annotation_bytes != 0,
             static_cast<annotation_offset_t>(interpreter_rel_after_64))
             ? 1
             : 0;
}

} // namespace

int append_trace_terminator_runtime_api(trace_builder &builder, stack_model &stack,
                                        const trace_terminator_context &ctx,
                                        trace_terminator_output &out) {
  out.terminal_end_ip = ctx.source_ip;
  if (ctx.source_ip >= ctx.code_bytes) {
    return 1;
  }
  auto cursor = ctx.source_ip;
  const auto opcode = ctx.code[cursor++];
  bool handled = false;
  const int end_status = emit_end_or_else_terminator(builder, opcode, cursor, ctx, out, handled);
  if (handled) {
    return end_status;
  }
  if (!fireball::opcode_has_attribute(opcode, fireball::kOpcodeTraceTerminator)) {
    return 1;
  }
  if (opcode == kBr) {
    if (!ctx.has_next_pc) {
      return 1;
    }
    const auto resume = static_cast<std::int64_t>(ctx.trace_start_ip) +
                        static_cast<std::int64_t>(ctx.next_pc) -
                        static_cast<std::int64_t>(ctx.head_pc);
    assert(resume >= 0 && resume < static_cast<std::int64_t>(ctx.code_bytes));
    return consume_branch_br(builder, stack, ctx.next_pc <= ctx.head_pc,
                             static_cast<code_ip_t>(resume), ctx, out);
  }
  if (opcode == kIf) {
    if (ctx.loops_to_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
        ctx.next_block_index != FIREBALL_INVALID_BLOCK_INDEX) {
      stack.pop(1);
      builder.branch_exit = trace_builder::branch_exit_kind::if_branch;
      out.taken_block_index = ctx.loops_to_block_index;
      out.fallthrough_block_index = ctx.next_block_index;
    }
    return 1;
  }
  if (opcode == kBrIf) {
    consume_terminator_br_if(builder, stack, ctx, out);
    return 1;
  }
  if (opcode == kCall || opcode == kCallIndirect) {
    return consume_terminator_call(builder, opcode, cursor, ctx, out);
  }
  return emit_default_terminal_runtime_api(builder, opcode, cursor, ctx, out);
}

} // namespace fireball::pysim::jit
