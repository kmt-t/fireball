#ifndef FIREBALL_PYSIM_JIT_PROFILING_HXX
#define FIREBALL_PYSIM_JIT_PROFILING_HXX
/** @file @brief JIT 実行履歴レコードとコード領域カード索引計算の宣言。 */

#include <cstdint>
#include <span>

#include "jit_types.hxx"

namespace fireball {

inline constexpr std::uint32_t kMaxCardShift = 32u;
inline constexpr std::uint64_t kMaxCodeRegionBytes = std::uint64_t{1} << kMaxCardShift;

struct jit_history_record {
  block_index_t block_index;
  wasm_pc_t head_pc;
};

struct jit_history {
  std::span<jit_history_record> records{};
  std::uint32_t head = 0, count = 0;
};

std::int64_t jit_card_index(std::uint64_t bytes, std::uint32_t shift, wasm_pc_t pc);
std::int64_t jit_card_count(std::uint64_t bytes, std::uint32_t shift);

} // namespace fireball
#endif
