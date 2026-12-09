/** @file @brief JIT コード領域カード索引計算の実装。 */
#include "profiling.hxx"

namespace fireball {

std::int64_t jit_card_count(std::uint64_t bytes, std::uint32_t shift) {
  if (shift >= kMaxCardShift || bytes > kMaxCodeRegionBytes) {
    return -1;
  }
  return static_cast<std::int64_t>((bytes + (std::uint64_t{1} << shift) - 1u) >> shift);
}

std::int64_t jit_card_index(std::uint64_t bytes, std::uint32_t shift, wasm_pc_t pc) {
  if (shift >= kMaxCardShift || pc >= bytes) {
    return -1;
  }
  return pc >> shift;
}

} // namespace fireball
