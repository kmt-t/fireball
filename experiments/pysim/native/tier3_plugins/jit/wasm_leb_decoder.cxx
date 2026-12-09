/** @file @brief WASM LEB128 デコーダの実装。 */
#include "wasm_leb_decoder.hxx"

#include <algorithm>
#include <cassert>

namespace fireball::pysim::jit {

bool read_unsigned_leb(const std::uint8_t *code, code_ip_t &cursor, code_ip_t end,
                       std::uint32_t &value) {
  value = 0;
  std::uint32_t shift = 0;
  while (cursor < end) {
    const auto byte = code[cursor++];
    const auto payload = static_cast<std::uint32_t>(byte & 0x7Fu);
    const auto contributed = std::min(7u, 32u - shift);
    if (shift < 32u) {
      value |= payload << shift;
    }
    if ((byte & 0x80u) == 0) {
      if (contributed < 7u && (payload >> contributed) != 0) {
        return false;
      }
      return true;
    }
    if (shift >= 28u) {
      return false;
    }
    shift += 7u;
  }
  return false;
}

bool read_signed_leb(const std::uint8_t *code, code_ip_t &cursor, code_ip_t end,
                     std::uint64_t &value, std::uint32_t bits) {
  std::uint64_t decoded = 0;
  std::uint32_t shift = 0;
  while (cursor < end) {
    const auto byte = code[cursor++];
    const auto payload = static_cast<std::uint32_t>(byte & 0x7Fu);
    const auto contributed = std::min(7u, bits - shift);
    if (shift < 64u) {
      decoded |= static_cast<std::uint64_t>(payload) << shift;
    }
    if ((byte & 0x80u) == 0) {
      shift += contributed;
      if ((byte & 0x40u) != 0 && shift < 64u) {
        decoded |= (~std::uint64_t{0}) << shift;
      }
      value = (bits == 32u) ? static_cast<std::uint32_t>(decoded) : decoded;
      return true;
    }
    if (shift >= bits - 7u) {
      return false;
    }
    shift += 7u;
  }
  return false;
}

std::uint32_t read_checked_leb32(const std::uint8_t *code, [[maybe_unused]] code_offset_t end,
                                 code_offset_t &offset) {
  std::uint32_t operand = 0;
  for (std::uint32_t byte_index = 0;; ++byte_index) {
    assert(byte_index < 10 && offset < end);
    const auto byte = code[offset++];
    if (byte_index < 5) {
      operand |= static_cast<std::uint32_t>(byte & 0x7Fu) << (byte_index * 7);
    }
    if ((byte & 0x80u) == 0) {
      return operand;
    }
  }
}

} // namespace fireball::pysim::jit
