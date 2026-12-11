/** @file @brief WASM LEB128 デコーダの実装。 */
#include "wasm_leb_decoder.hxx"

#include <algorithm>

namespace fireball::pysim::jit {

bool read_unsigned_leb(std::span<const std::uint8_t> code, code_ip_t &cursor, code_ip_t end,
                       std::uint32_t &value) {
  if (end > code.size()) {
    return false;
  }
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

bool read_signed_leb(std::span<const std::uint8_t> code, code_ip_t &cursor, code_ip_t end,
                     std::uint64_t &value, std::uint32_t bits) {
  if (end > code.size() || bits == 0u || bits > 64u) {
    return false;
  }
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

bool read_leb128_low32(std::span<const std::uint8_t> code, code_offset_t end, code_offset_t &offset,
                       std::uint32_t &value) {
  value = 0;
  if (end > code.size()) {
    return false;
  }
  for (std::uint32_t byte_index = 0; byte_index < 10u && offset < end; ++byte_index) {
    const auto byte = code[offset++];
    if (byte_index < 5u) {
      value |= static_cast<std::uint32_t>(byte & 0x7Fu) << (byte_index * 7u);
    }
    if ((byte & 0x80u) == 0) {
      return true;
    }
  }
  return false;
}

} // namespace fireball::pysim::jit
