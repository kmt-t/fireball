/** @file @brief 検証済み WASM ブロックから固定容量の x64 トレースを合成する。 */
#include <algorithm>
#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <limits>

#include "../../../tier2_runtime/abi/opcode_attributes.hxx"
#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "jit_internal.hxx"
#include "stencil_patcher.hxx"
#include "trace_terminator.hxx"
#include "wasm_leb_decoder.hxx"
#include "x64_abi_policy.hxx"
#include "x64_rpn_emitter.hxx"

namespace fireball {
namespace {

using pysim::jit::active_rpn_codegen;
using pysim::jit::append_trace_terminator_runtime_api;
using pysim::jit::emit_runtime_api;
using pysim::jit::finish_trace;
using pysim::jit::global_value_width;
using pysim::jit::local_layout_entry;
using pysim::jit::local_memory_operation;
using pysim::jit::local_stencil_for;
using pysim::jit::read_signed_leb;
using pysim::jit::read_unsigned_leb;
using pysim::jit::stack_model;
using pysim::jit::take_annotation_field;
using pysim::jit::trace_builder;
using pysim::jit::trace_terminator_context;
using pysim::jit::trace_terminator_output;
using pysim::jit::x64_encoding;

constexpr std::uint16_t kLocalExtFlag = 0x4000u;
constexpr std::uint8_t kI32ConstWidthFlagMask = 0xC0u;
constexpr std::uint8_t kI32ConstFlagI8 = 0x00u;
constexpr std::uint8_t kI32ConstFlagI16 = 0x40u;
constexpr std::uint8_t kMemOffsetFlagMask = 0xC0u;
constexpr std::uint8_t kMemOffsetFlagNone = 0x00u;
constexpr std::uint8_t kMemOffsetFlag16 = 0x40u;

template <typename RpnCodegen> struct trace_compile_state {
  const jit_wasm_block &block;
  trace_builder &builder;
  RpnCodegen &rpn;
  stack_model &stack;
  const std::uint8_t *code = nullptr;
  code_ip_t end = 0;
  code_ip_t cursor = 0;
  const std::uint8_t *annotation_block_start = nullptr;
  const std::uint8_t *annotation_cursor = nullptr;
  const std::uint8_t *annotation_limit = nullptr;
  annotation_offset_t interpreter_rel_bytes = 0;

  void sync_rel() {
    interpreter_rel_bytes =
        static_cast<annotation_offset_t>(annotation_cursor - annotation_block_start);
  }

  bool compute_rel_after(annotation_offset_t &out) const {
    const auto sum = static_cast<std::uint64_t>(block.interpreter_annotation_byte_offset) +
                     interpreter_rel_bytes;
    if (sum > std::numeric_limits<annotation_offset_t>::max()) {
      return false;
    }
    out = static_cast<annotation_offset_t>(sum);
    return true;
  }

  int emit_drop_or_select(std::uint8_t opcode, code_ip_t instruction_ip) {
    std::uint8_t width_field = 0;
    if (!take_annotation_field(annotation_cursor, annotation_limit, width_field)) {
      return -1;
    }
    sync_rel();
    if constexpr (RpnCodegen::kEnabled) {
      if (opcode == kDrop) {
        stack.pop(width_field);
        if (!rpn.try_drop(width_field)) {
          rpn.flush();
          rpn.emit_add_sp(width_field == 1 ? -4 : -8);
        }
        return 1;
      }
    }
    rpn.flush();
    rpn.invalidate_local_base();
    annotation_offset_t rel_after = 0;
    if (!compute_rel_after(rel_after)) {
      return -1;
    }
    const std::uint64_t imm_width_val = width_field;
    const std::uint8_t imm_width_bytes = 1;
    return emit_runtime_api(builder, stack, opcode, instruction_ip, &imm_width_val,
                            &imm_width_bytes, 1, rel_after, width_field)
               ? 1
               : 0;
  }

  bool consume_fc_memory_immediates(std::uint32_t subopcode) {
    if (subopcode == kFcMemoryCopy) {
      std::uint32_t dst = 0;
      std::uint32_t src = 0;
      if (!read_unsigned_leb(code, cursor, end, dst) ||
          !read_unsigned_leb(code, cursor, end, src)) {
        return false;
      }
      assert(dst == 0 && src == 0);
    } else if (subopcode == kFcMemoryFill) {
      std::uint32_t mem = 0;
      if (!read_unsigned_leb(code, cursor, end, mem)) {
        return false;
      }
      assert(mem == 0);
    }
    return true;
  }

  int emit_fc_op(code_ip_t instruction_ip) {
    std::uint32_t subopcode = 0;
    std::uint8_t fc_width_field = 0;
    std::uint8_t fc_subopcode_field = 0;
    if (!read_unsigned_leb(code, cursor, end, subopcode) ||
        !take_annotation_field(annotation_cursor, annotation_limit, fc_width_field) ||
        !take_annotation_field(annotation_cursor, annotation_limit, fc_subopcode_field)) {
      return -1;
    }
    assert(subopcode <= 7 || subopcode == kFcMemoryCopy || subopcode == kFcMemoryFill);
    sync_rel();
    if (!consume_fc_memory_immediates(subopcode)) {
      return -1;
    }
    annotation_offset_t rel_after = 0;
    if (!compute_rel_after(rel_after)) {
      return -1;
    }
    const int op = 0xFC00 | static_cast<int>(subopcode);
    const std::uint64_t immediates[2] = {static_cast<std::uint8_t>(cursor - instruction_ip), 0u};
    const std::uint8_t immediate_widths[2] = {1, 4};
    const auto immediate_count = subopcode >= kFcMemoryCopy ? 1u : 0u;
    rpn.flush();
    rpn.invalidate_local_base();
    return emit_runtime_api(builder, stack, op, instruction_ip,
                            immediate_count == 0 ? nullptr : immediates,
                            immediate_count == 0 ? nullptr : immediate_widths,
                            static_cast<std::uint8_t>(immediate_count), rel_after, 0)
               ? 1
               : 0;
  }

  bool emit_rpn_local_op(int op, std::uint8_t type, code_offset_t offset,
                         operand_words_t width) {
    if constexpr (!RpnCodegen::kEnabled) {
      (void)op;
      (void)type;
      (void)offset;
      (void)width;
      return false;
    } else {
      if (type != x64_encoding::kWasmF64 && type != x64_encoding::kWasmI32) {
        return false;
      }
      const bool is_f64 = type == x64_encoding::kWasmF64;
      if (op == kLocalGet) {
        is_f64 ? rpn.push_f64_local(offset) : rpn.push_i32_local(offset);
        stack.push(width);
      } else {
        op == kLocalSet ? stack.pop(width) : stack.top_is(width);
        is_f64 ? rpn.emit_f64_local_store(offset, op == kLocalTee)
               : rpn.emit_i32_local_store(offset, op == kLocalTee);
      }
      return true;
    }
  }

  int emit_local_op(std::uint8_t opcode, const frame_word_offset_t *local_offsets,
                    const std::uint8_t *local_types) {
    std::uint32_t local_idx = 0;
    std::uint8_t local_width_record = 0;
    std::uint16_t packed_local_slot = 0;
    std::uint16_t local_ext = 0;
    if (!read_unsigned_leb(code, cursor, end, local_idx) ||
        !take_annotation_field(annotation_cursor, annotation_limit, local_width_record) ||
        !take_annotation_field(annotation_cursor, annotation_limit, packed_local_slot) ||
        (opcode == kLocalGet && (packed_local_slot & kLocalExtFlag) != 0 &&
         !take_annotation_field(annotation_cursor, annotation_limit, local_ext))) {
      return -1;
    }
    sync_rel();
    code_offset_t offset = 0;
    operand_words_t width = 0;
    std::uint8_t type = 0;
    local_layout_entry(local_offsets, local_types, block.locals.count, block.locals.total_words,
                       static_cast<int>(local_idx), offset, width, type);
    const auto op = static_cast<int>(opcode);
    if (emit_rpn_local_op(op, type, offset, width)) {
      return 1;
    }
    const auto stencil =
        local_stencil_for(op, type, offset > pysim::jit::kMaxDisp8LocalBytes);
    rpn.flush();
    rpn.invalidate_local_base();
    if (op == kLocalGet) {
      builder.append_local(stencil, offset,
                           width == 1 ? local_memory_operation::load_narrow
                                      : local_memory_operation::load_wide);
      stack.push(width);
    } else {
      op == kLocalSet ? stack.pop(width) : stack.top_is(width);
      builder.append_local(stencil, offset,
                           width == 1 ? local_memory_operation::store_narrow
                                      : local_memory_operation::store_wide);
    }
    return 1;
  }

  bool read_i32_const_annotation(std::uint8_t flag) {
    if (flag == kI32ConstFlagI8) {
      std::int8_t v = 0;
      return take_annotation_field(annotation_cursor, annotation_limit, v);
    }
    if (flag == kI32ConstFlagI16) {
      std::int16_t v = 0;
      return take_annotation_field(annotation_cursor, annotation_limit, v);
    }
    std::int32_t v = 0;
    return take_annotation_field(annotation_cursor, annotation_limit, v);
  }

  int emit_int_const_op(std::uint8_t opcode, code_ip_t instruction_ip) {
    std::uint64_t operand = 0;
    std::uint8_t const_width_field = 0;
    if (!read_signed_leb(code, cursor, end, operand, opcode == kI32Const ? 32u : 64u) ||
        !take_annotation_field(annotation_cursor, annotation_limit, const_width_field)) {
      return -1;
    }
    const auto flag = static_cast<std::uint8_t>(const_width_field & kI32ConstWidthFlagMask);
    if (opcode == kI32Const) {
      if (!read_i32_const_annotation(flag)) {
        return -1;
      }
    } else {
      std::int64_t v = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, v)) {
        return -1;
      }
    }
    sync_rel();
    if constexpr (RpnCodegen::kEnabled) {
      if (opcode == kI32Const) {
        rpn.push_i32_const(static_cast<std::uint32_t>(operand));
        stack.push(1);
      } else {
        rpn.push_i64_const(operand);
        stack.push(2);
      }
      return 1;
    } else {
      annotation_offset_t rel_after = 0;
      if (!compute_rel_after(rel_after)) {
        return -1;
      }
      if (opcode == kI32Const) {
        const std::uint8_t val_w = flag == kI32ConstFlagI8 ? 1u : (flag == kI32ConstFlagI16 ? 2u : 4u);
        const std::uint64_t imms[2] = {const_width_field, operand};
        const std::uint8_t widths[2] = {1u, val_w};
        return emit_runtime_api(builder, stack, opcode, instruction_ip, imms, widths, 2, rel_after,
                                0)
                   ? 1
                   : 0;
      }
      const std::uint64_t imms[2] = {static_cast<std::uint8_t>(cursor - instruction_ip), operand};
      const std::uint8_t widths[2] = {1u, 8u};
      return emit_runtime_api(builder, stack, opcode, instruction_ip, imms, widths, 2, rel_after, 0)
                 ? 1
                 : 0;
    }
  }

  int emit_float_const_op(std::uint8_t opcode, code_ip_t instruction_ip) {
    const auto width = opcode == kF32Const ? 4u : 8u;
    if (end - cursor < width) {
      return -1;
    }
    std::uint64_t operand = 0;
    for (std::uint32_t byte = 0; byte < width; ++byte) {
      operand |= static_cast<std::uint64_t>(code[cursor + byte]) << (byte * 8u);
    }
    cursor += width;
    if constexpr (RpnCodegen::kEnabled) {
      if (opcode == kF64Const) {
        rpn.push_f64_const(operand);
        stack.push(2);
      } else {
        rpn.push_f32_const(static_cast<std::uint32_t>(operand));
        stack.push(1);
      }
      return 1;
    } else {
      annotation_offset_t rel_after = 0;
      if (!compute_rel_after(rel_after)) {
        return -1;
      }
      return emit_runtime_api(builder, stack, opcode, instruction_ip, nullptr, nullptr, 0,
                              rel_after, 0)
                 ? 1
                 : 0;
    }
  }

  bool try_emit_rpn_i32(std::uint8_t opcode) {
    if (opcode == kI32Eqz) {
      stack.top_is(1);
      rpn.emit_i32_eqz();
    } else if (opcode == kI32Add || opcode == kI32Sub || opcode == kI32Mul || opcode == kI32And ||
               opcode == kI32Or || opcode == kI32Xor) {
      stack.binary_to(1, 1);
      rpn.emit_i32_binop(opcode);
    } else if (opcode == kI32Shl || opcode == kI32ShrS || opcode == kI32ShrU) {
      stack.binary_to(1, 1);
      rpn.emit_i32_shift(opcode);
    } else if (opcode >= kI32Eq && opcode <= kI32GeU) {
      stack.binary_to(1, 1);
      rpn.emit_i32_cmp(opcode);
    } else {
      return false;
    }
    return true;
  }

  bool try_emit_rpn_f64(std::uint8_t opcode) {
    if (opcode == kF64Add || opcode == kF64Sub || opcode == kF64Mul || opcode == kF64Div) {
      const std::uint8_t sse_op = opcode == kF64Add   ? x64_encoding::kSseAddsd
                                  : opcode == kF64Sub ? x64_encoding::kSseSubsd
                                  : opcode == kF64Mul ? x64_encoding::kSseMulsd
                                                      : x64_encoding::kSseDivsd;
      stack.binary_to(2, 2);
      rpn.emit_f64_binop(sse_op);
    } else if (opcode == kF64Sqrt) {
      stack.unary(2, 2);
      rpn.emit_f64_sqrt();
    } else if (opcode == kF64ConvertI32S || opcode == kF64ConvertI32U) {
      stack.unary(1, 2);
      rpn.emit_f64_convert_i32(opcode == kF64ConvertI32S);
    } else if (opcode >= kF64Eq && opcode <= kF64Ge) {
      stack.binary_to(2, 1);
      rpn.emit_f64_cmp(opcode);
    } else if (opcode == kF64Abs || opcode == kF64Neg) {
      stack.unary(2, 2);
      rpn.emit_f64_sign_op(opcode == kF64Neg);
    } else {
      return false;
    }
    return true;
  }

  bool try_emit_rpn_arithmetic(std::uint8_t opcode) {
    if constexpr (!RpnCodegen::kEnabled) {
      (void)opcode;
      return false;
    } else {
      return try_emit_rpn_i32(opcode) || try_emit_rpn_f64(opcode);
    }
  }

  bool decode_memory_fallback_operand(std::uint64_t &operand) {
    std::uint32_t alignment = 0;
    std::uint32_t offset = 0;
    std::uint8_t memory_width_field = 0;
    if (!read_unsigned_leb(code, cursor, end, alignment) ||
        !read_unsigned_leb(code, cursor, end, offset) ||
        !take_annotation_field(annotation_cursor, annotation_limit, memory_width_field)) {
      return false;
    }
    const auto mem_flag = memory_width_field & kMemOffsetFlagMask;
    bool mem_ok = true;
    if (mem_flag == kMemOffsetFlag16) {
      std::uint16_t off16 = 0;
      mem_ok = take_annotation_field(annotation_cursor, annotation_limit, off16);
    } else if (mem_flag != kMemOffsetFlagNone) {
      std::uint32_t off32 = 0;
      mem_ok = take_annotation_field(annotation_cursor, annotation_limit, off32);
    }
    if (!mem_ok) {
      return false;
    }
    sync_rel();
    operand = offset;
    return true;
  }

  bool decode_fallback_operand(std::uint8_t opcode, std::uint64_t &operand) {
    if (opcode == kGlobalGet || opcode == kGlobalSet || opcode == kTableGet ||
        opcode == kTableSet || opcode == kMemorySize || opcode == kMemoryGrow) {
      std::uint32_t imm = 0;
      if (!read_unsigned_leb(code, cursor, end, imm)) {
        return false;
      }
      if (opcode == kGlobalGet || opcode == kGlobalSet) {
        std::uint8_t global_width_field = 0;
        std::uint16_t global_index_field = 0;
        if (!take_annotation_field(annotation_cursor, annotation_limit, global_width_field) ||
            !take_annotation_field(annotation_cursor, annotation_limit, global_index_field)) {
          return false;
        }
        sync_rel();
      }
      operand = imm;
      return true;
    }
    if (opcode >= kI32Load && opcode <= kI64Store32) {
      return decode_memory_fallback_operand(operand);
    }
    return true;
  }

  int emit_fallback_runtime_api(std::uint8_t opcode, code_ip_t instruction_ip,
                                bool &should_break) {
    const int op = static_cast<int>(opcode);
    std::uint64_t operand = 0;
    rpn.flush();
    rpn.invalidate_local_base();
    if (!decode_fallback_operand(opcode, operand)) {
      return -1;
    }
    annotation_offset_t rel_after = 0;
    if (!compute_rel_after(rel_after)) {
      return -1;
    }
    if (opcode == kUnreachable) {
      should_break = true;
      return emit_runtime_api(builder, stack, op, instruction_ip, nullptr, nullptr, 0, rel_after,
                              0)
                 ? 1
                 : 0;
    }
    if (opcode_has_attribute(opcode, kOpcodeMemoryAccess)) {
      const std::uint64_t immediates[2] = {static_cast<std::uint8_t>(cursor - instruction_ip),
                                           static_cast<std::uint32_t>(operand)};
      const std::uint8_t immediate_widths[2] = {1, 4};
      return emit_runtime_api(builder, stack, op, instruction_ip, immediates, immediate_widths, 2,
                              rel_after, 0)
                 ? 1
                 : 0;
    }
    std::array<std::uint64_t, 2> runtime_rel{};
    std::array<std::uint8_t, 2> runtime_rel_widths{};
    std::uint32_t runtime_rel_count = 0;
    const auto instruction_width = cursor - instruction_ip;
    if (op == kGlobalGet || op == kGlobalSet) {
      runtime_rel[runtime_rel_count] = instruction_width;
      runtime_rel_widths[runtime_rel_count++] = 1;
      runtime_rel[runtime_rel_count] = static_cast<std::uint32_t>(operand);
      runtime_rel_widths[runtime_rel_count++] = 2;
    } else if (op != kMemorySize && op != kMemoryGrow) {
      runtime_rel[runtime_rel_count] = instruction_width;
      runtime_rel_widths[runtime_rel_count++] = 1;
    }
    return emit_runtime_api(builder, stack, op, instruction_ip,
                            runtime_rel_count == 0 ? nullptr : runtime_rel.data(),
                            runtime_rel_count == 0 ? nullptr : runtime_rel_widths.data(),
                            static_cast<std::uint8_t>(runtime_rel_count), rel_after,
                            global_value_width(op, operand, block.global_widths))
               ? 1
               : 0;
  }

  int emit_instruction(std::uint8_t opcode, code_ip_t instruction_ip,
                       const frame_word_offset_t *local_offsets,
                       const std::uint8_t *local_types, bool &should_break) {
    if (opcode == kDrop || opcode == kSelect) {
      return emit_drop_or_select(opcode, instruction_ip);
    }
    if (opcode == kFcPrefix) {
      return emit_fc_op(instruction_ip);
    }
    if (opcode == kLocalGet || opcode == kLocalSet || opcode == kLocalTee) {
      return emit_local_op(opcode, local_offsets, local_types);
    }
    if (opcode == kI32Const || opcode == kI64Const) {
      return emit_int_const_op(opcode, instruction_ip);
    }
    if (opcode == kF32Const || opcode == kF64Const) {
      return emit_float_const_op(opcode, instruction_ip);
    }
    if (try_emit_rpn_arithmetic(opcode)) {
      return 1;
    }
    return emit_fallback_runtime_api(opcode, instruction_ip, should_break);
  }
};

template <typename RpnCodegen>
int compile_trace_body(trace_compile_state<RpnCodegen> &st,
                       const frame_word_offset_t *local_offsets, const std::uint8_t *local_types,
                       jit_body_count_t &instruction_count, code_ip_t &trace_end, bool &call_exit) {
  while (st.cursor < st.end) {
    const auto instruction_ip = st.cursor;
    const auto opcode = st.code[st.cursor++];
    if (opcode == kCall || opcode == kCallIndirect) {
      trace_end = instruction_ip;
      call_exit = true;
      break;
    }
    if (opcode == kBlock || opcode == kLoop) {
      std::uint64_t block_type = 0;
      if (!read_signed_leb(st.code, st.cursor, st.end, block_type, 33u)) {
        return -1;
      }
      continue;
    }
    if (opcode == kElse || opcode == kEnd) {
      continue;
    }
    if (instruction_count == kMaxTraceInstructions) {
      return 0;
    }
    ++instruction_count;
    if (opcode == kNop) {
      continue;
    }
    bool should_break = false;
    const int step =
        st.emit_instruction(opcode, instruction_ip, local_offsets, local_types, should_break);
    if (step != 1) {
      return step;
    }
    if (should_break) {
      break;
    }
  }
  return 1;
}

void classify_trace_exit(const trace_builder &builder, const trace_terminator_output &term_out,
                         const std::uint8_t *code, code_offset_t code_bytes, code_ip_t trace_end,
                         bool call_exit, jit_compile_result *result) {
  result->consumed_terminator = term_out.consumed;
  if (call_exit || term_out.terminal_end_ip != trace_end) {
    result->body_end_ip = term_out.terminal_end_ip;
  }
  if (builder.branch_exit == trace_builder::branch_exit_kind::if_branch ||
      builder.branch_exit == trace_builder::branch_exit_kind::br_if_branch) {
    result->exit_kind = FB_NATIVE_JIT_TRACE_BRANCH;
    result->taken_block_index = term_out.taken_block_index;
    result->fallthrough_block_index = term_out.fallthrough_block_index;
  } else if (term_out.consumed ||
             builder.branch_exit == trace_builder::branch_exit_kind::context_chain) {
    result->exit_kind = FB_NATIVE_JIT_TRACE_NORMAL;
  } else if (call_exit || term_out.terminal_end_ip != trace_end) {
    result->exit_kind = FB_NATIVE_JIT_TRACE_CALL_CPS;
  } else if (trace_end < code_bytes &&
             opcode_has_attribute(code[trace_end], kOpcodeInterpreterAfterTrace)) {
    result->exit_kind = FB_NATIVE_JIT_TRACE_TERMINATOR_PENDING;
  }
}

template <typename RpnCodegen>
int finalize_trace_compilation(const jit_wasm_block &block, trace_compile_state<RpnCodegen> &st,
                               code_ip_t trace_end, bool call_exit, jit_compile_result *result) {
  const auto code_bytes = block.code.bytes;
  const bool defer_branch_flush =
      !call_exit && trace_end < code_bytes &&
      (st.code[trace_end] == kIf || st.code[trace_end] == kBrIf);
  if (!defer_branch_flush) {
    st.rpn.flush();
  }
  const trace_terminator_context term_ctx{
      st.code,
      code_bytes,
      trace_end,
      block.offset,
      block.interpreter_annotations.data,
      block.interpreter_annotations.bytes,
      block.interpreter_annotation_byte_offset,
      block.head_pc,
      block.next_pc != std::numeric_limits<wasm_pc_t>::max(),
      block.next_pc,
      block.next_interpreter_annotation_byte_offset,
      block.next_block_index,
      block.loops_to_block_index,
  };
  trace_terminator_output term_out{st.interpreter_rel_bytes};
  const int term_status =
      append_trace_terminator_runtime_api(st.builder, st.stack, term_ctx, term_out);
  if (term_status != 1) {
    return term_status;
  }
  st.interpreter_rel_bytes = term_out.interpreter_rel_bytes;
  if (defer_branch_flush) {
    if (st.builder.branch_exit == trace_builder::branch_exit_kind::if_branch ||
        st.builder.branch_exit == trace_builder::branch_exit_kind::br_if_branch) {
      st.builder.branch_cond_in_eax = st.rpn.flush_for_branch();
    } else {
      st.rpn.flush();
    }
  }
  const int status = finish_trace(st.builder, st.stack, result);
  if (status != 1) {
    return status;
  }
  result->interpreter_rel_bytes = st.interpreter_rel_bytes;
  classify_trace_exit(st.builder, term_out, st.code, code_bytes, trace_end, call_exit, result);
  return 1;
}

bool validate_compile_block_inputs(const jit_wasm_block &block, std::uint8_t *output,
                                 code_offset_t output_capacity, jit_compile_result *result,
                                 const frame_word_offset_t *&local_offsets,
                                 const std::uint8_t *&local_types) {
  [[maybe_unused]] const auto code_bytes = block.code.bytes;
  local_offsets = reinterpret_cast<const frame_word_offset_t *>(block.locals.offsets.data);
  local_types = block.locals.types.data;
  assert(block.code.data != nullptr && block.byte_span != 0 && block.offset <= code_bytes &&
         block.byte_span <= code_bytes - block.offset && output != nullptr && result != nullptr);
  assert(output_capacity <= kMaxBodyBytes);
  (void)output;
  (void)output_capacity;
  *result = {};
  result->body_end_ip = kNoTraceExitIp;
  return block.locals.total_words <= 2 * block.locals.count &&
         (block.locals.count == 0 || (local_offsets != nullptr && local_types != nullptr));
}

} // namespace
} // namespace fireball

int fireball::compile_wasm_trace(const jit_wasm_block &block, std::uint8_t *output,
                                 code_offset_t output_capacity,
                                 fireball::jit_compile_result *result) {
  const frame_word_offset_t *local_offsets = nullptr;
  const std::uint8_t *local_types = nullptr;
  if (!validate_compile_block_inputs(block, output, output_capacity, result, local_offsets,
                                     local_types)) {
    return 0;
  }

  trace_builder builder{output, output_capacity};
  active_rpn_codegen rpn{builder};
  stack_model stack{};
  stack.seed_entry(block.entry_stack_words);
  if (!builder.begin_trace()) {
    return 0;
  }

  const code_ip_t end = block.offset + block.byte_span;
  trace_compile_state<active_rpn_codegen> st{block, builder, rpn, stack, block.code.data, end,
                                             block.offset};
  if (block.interpreter_annotations.data != nullptr) {
    assert(block.interpreter_annotation_byte_offset <= block.interpreter_annotations.bytes);
    st.annotation_block_start =
        block.interpreter_annotations.data + block.interpreter_annotation_byte_offset;
    st.annotation_cursor = st.annotation_block_start;
    st.annotation_limit = block.interpreter_annotations.data + block.interpreter_annotations.bytes;
  }

  jit_body_count_t instruction_count = 0;
  auto trace_end = end;
  auto call_exit = false;
  const int body_status =
      compile_trace_body(st, local_offsets, local_types, instruction_count, trace_end, call_exit);
  if (body_status != 1) {
    return body_status;
  }
  assert(st.cursor == end || call_exit || builder.body_size != 0);
  if (instruction_count == 0 && !call_exit) {
    return 0;
  }
  return finalize_trace_compilation(block, st, trace_end, call_exit, result);
}
