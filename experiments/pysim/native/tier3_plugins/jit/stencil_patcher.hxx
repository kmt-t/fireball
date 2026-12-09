#pragma once
/** @file @brief ステンシル展開・パッチ、スタックモデル、ローカル・APIコード生成の宣言。 */
#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <limits>

#include "../../../tier2_runtime/abi/native_abi.hxx"
#include "../../tier2_runtime/interpreter/annotation_read.hxx"
#include "jit_internal.hxx"
#include "stencils_x64.hxx"
#include "x64_abi_policy.hxx"

namespace fireball::pysim::jit {

inline constexpr std::uint32_t kMaxDisp8LocalBytes = 127;
inline constexpr std::size_t kX64Rel32SlotBytes = 5;
inline constexpr std::size_t kMaxCompilePoolBytes = 64;

enum class local_memory_operation : std::uint8_t {
  load_narrow,
  load_wide,
  store_narrow,
  store_wide,
};

/** @brief 1命令ずつ出力先へ直接コピー＆パッチするストリーミング・ビルダー（作業領域 <= 1KB）。 */
struct trace_builder {
  enum class branch_exit_kind : std::uint8_t { none, if_branch, br_if_branch, context_chain };

  std::uint8_t *body = nullptr;
  std::size_t body_capacity = 0;
  std::size_t body_size = 0;
  std::array<std::uint8_t, kMaxCompilePoolBytes> pool_buf{};
  std::size_t pool_bytes = 0;
  std::uint32_t branch_target_stack_bytes = 0;
  branch_exit_kind branch_exit = branch_exit_kind::none;
  bool branch_cond_in_eax = false;
  bool overflowed = false;

  void emit_stencil(stencil_view stencil, std::uint64_t patch_value,
                    const std::uint8_t *local_bytes);
  void append_node(stencil_view stencil);
  void append_patched(stencil_view stencil, std::uint64_t value,
                      [[maybe_unused]] std::uint8_t width);
  void append_local(stencil_view stencil, std::uint32_t byte_offset,
                    local_memory_operation operation);
  bool add_value(std::uint64_t value, std::uint8_t width);
  bool begin_trace();
  bool append_runtime_api(
      std::uint8_t slot, code_ip_t source_ip, const std::uint64_t *immediates = nullptr,
      const std::uint8_t *immediate_widths = nullptr, std::uint8_t immediate_count = 0,
      annotation_offset_t interpreter_rel_after = std::numeric_limits<annotation_offset_t>::max());
  bool append_terminal_runtime_api(std::uint8_t slot, code_ip_t source_ip,
                                   annotation_offset_t annotation_offset, bool has_annotation,
                                   annotation_offset_t interpreter_rel_after);
  bool append_cps_call(std::uint8_t slot, code_ip_t source_delta,
                       annotation_offset_t annotation_offset);
  void emit_bytes(const std::uint8_t *data, std::size_t len);
  bool finish(fireball::jit_compile_result &result);

private:
  void emit_flat_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                         const std::uint8_t *local_bytes);
  void emit_branched_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                             const std::uint8_t *local_bytes);
  bool emit_finish_epilogue();
};

static_assert(2 * FB_CONF_MAX_VALUE_STACK == kMaxStackDepth);

/** @brief 命令列のオペランドスタックを語数と型幅列で追跡するモデル。 */
struct stack_model {
#ifndef NDEBUG
  std::array<std::uint8_t, kMaxStackDepth> widths{};
#endif
  std::size_t value_count = 0;
  jit_stack_words_t word_count = 0;
  jit_stack_words_t max_words = 0;
  jit_stack_words_t entry_words = 0;

  void seed_entry(jit_stack_words_t words);
  void push(std::uint8_t width);
  void top_is(std::uint8_t width) const;
  void pop(std::uint8_t width);
  void binary_to(std::uint8_t input_width, std::uint8_t output_width);
  void unary(std::uint8_t input_width, std::uint8_t output_width);
  void select(std::uint8_t width);
};

/** @brief ローカル変数のフレームオフセット・語幅・WASM 型を取得する。 */
void local_layout_entry(const frame_word_offset_t *offsets, const std::uint8_t *types,
                        local_count_t count, local_count_t total_words, int index,
                        code_offset_t &offset_bytes, operand_words_t &width, std::uint8_t &type);

/** @brief local 命令種別と型・disp32 有無から対応する操作ステンシルを返す。 */
stencil_view local_stencil_for(int operation, std::uint8_t type, bool disp32);

/** @brief 指定 WASM 命令の Runtime API スロット番号を取得する。 */
bool runtime_api_slot(int op, std::uint8_t &slot);

/** @brief Runtime API 呼出しがオペランドスタックへ与える効果を適用する。 */
void apply_runtime_api_stack_effect(int op, std::uint8_t global_width, stack_model &stack);

/** @brief Runtime API 呼出しノードと定数プールエントリを発行する。 */
bool emit_runtime_api(trace_builder &builder, stack_model &stack, int op, code_ip_t source_ip,
                      const std::uint64_t *immediates, const std::uint8_t *immediate_widths,
                      std::uint8_t immediate_count, annotation_offset_t interpreter_rel_after,
                      std::uint8_t global_width);

/** @brief global.get / global.set 命令の対象幅を返す（非 global 命令は 0）。 */
std::uint8_t global_value_width(int op, std::uint64_t operand,
                                const fireball::jit_byte_view &global_widths);

/** @brief トレースの最大スタック語数を反映してコンパイル結果を確定する。 */
int finish_trace(trace_builder &builder, stack_model &stack, fireball::jit_compile_result *result);

/** @brief アノテーションプールから固定幅フィールドを境界チェック付きで読み取る。 */
template <typename T>
inline bool take_annotation_field(const std::uint8_t *&cursor, const std::uint8_t *limit,
                                  T &value) {
  if (cursor == nullptr || limit == nullptr ||
      static_cast<std::size_t>(limit - cursor) < sizeof(T)) {
    return false;
  }
  value = fireball::wasm_runtime::read_fixed<T>(cursor);
  return true;
}

} // namespace fireball::pysim::jit
