#pragma once
/** @file @brief WASM の LEB128 即値を境界検証付きで復号するヘルパ宣言。 */
#include <cstdint>
#include <span>

#include "../../../tier2_runtime/abi/native_abi.hxx"

namespace fireball::pysim::jit {

/** @brief 符号なし 32bit LEB128 を 1 つ読み取り cursor を進める。範囲外・過剰長は false。 */
bool read_unsigned_leb(std::span<const std::uint8_t> code, code_ip_t &cursor, code_ip_t end,
                       std::uint32_t &value);

/** @brief 符号付き LEB128（bits <= 64）を読み取り、符号拡張して value に返す。 */
bool read_signed_leb(std::span<const std::uint8_t> code, code_ip_t &cursor, code_ip_t end,
                     std::uint64_t &value, std::uint32_t bits);

/** @brief 符号付き/なし LEB128 の下位 32bit を最大 10 バイト・範囲検査付きで読み進める。 */
bool read_leb128_low32(std::span<const std::uint8_t> code, code_offset_t end, code_offset_t &offset,
                       std::uint32_t &value);

} // namespace fireball::pysim::jit
