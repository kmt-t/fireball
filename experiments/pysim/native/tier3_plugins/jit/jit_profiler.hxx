#pragma once
/** @file @brief JIT オフラインプロファイラ（静的ブロック評価・CFG 重み伝播・予算選択）の宣言。 */

#include <cstddef>
#include <cstdint>

#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "jit_types.hxx"

namespace fireball {

/** @brief ブロック番号からコンパイラ入力ビューを構築する。 */
const jit_wasm_block *
build_compiler_block_view(const fireball_wasm_module_execution_view_native *module_view,
                          block_index_t index, jit_wasm_block &output);

/** @brief Loader が確定したブロックのコンパイル候補スコアを求める。 */
std::int64_t score_block(const jit_wasm_block &block);

/** @brief オフライン選択が要求するスクラッチ領域バイト数を計算する。 */
std::size_t offline_scratch_bytes(const fireball_wasm_module_execution_view_native *view);

/** @brief ロード時にコールグラフ・ループ深さ・キャッシュ予算からビルド対象ブロックを選択する。 */
void select_offline_blocks(const fireball_wasm_module_execution_view_native *module_view,
                           std::uint8_t *selected_blocks, block_index_t block_count,
                           std::uint32_t max_selected, std::uint8_t *scratch,
                           std::size_t scratch_bytes);

} // namespace fireball
