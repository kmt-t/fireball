#pragma once
/** @file @brief トレース終端命令（分岐・呼出し・復帰）の解釈と終端コード生成の宣言。 */
#include <cstdint>

#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "stencil_patcher.hxx"

namespace fireball::pysim::jit {

/** @brief トレース終端処理への読み取り専用コンテキスト。 */
struct trace_terminator_context {
  const std::uint8_t *code = nullptr;
  code_offset_t code_bytes = 0;
  code_ip_t source_ip = 0;
  code_ip_t trace_start_ip = 0;
  const std::uint8_t *interpreter_annotations = nullptr;
  annotation_offset_t interpreter_annotation_byte_count = 0;
  annotation_offset_t interpreter_annotation_byte_offset = 0;
  wasm_pc_t head_pc = 0;
  bool has_next_pc = false;
  wasm_pc_t next_pc = 0;
  annotation_offset_t next_annotation_offset = 0;
  block_index_t next_block_index = FIREBALL_INVALID_BLOCK_INDEX;
  block_index_t loops_to_block_index = FIREBALL_INVALID_BLOCK_INDEX;
};

/** @brief トレース終端処理の出力状態（メタデータ境界・消費有無・終端 IP）。 */
struct trace_terminator_output {
  annotation_offset_t interpreter_rel_bytes = 0;
  block_index_t taken_block_index = FIREBALL_INVALID_BLOCK_INDEX;
  block_index_t fallthrough_block_index = FIREBALL_INVALID_BLOCK_INDEX;
  bool consumed = false;
  code_ip_t terminal_end_ip = 0;
};

/** @brief トレース末尾の終端命令を解析し、分岐・呼出し・Runtime API を生成する。 */
int append_trace_terminator_runtime_api(trace_builder &builder, stack_model &stack,
                                        const trace_terminator_context &ctx,
                                        trace_terminator_output &out);

} // namespace fireball::pysim::jit
