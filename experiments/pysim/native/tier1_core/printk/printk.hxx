#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>
#include <string_view>

#if !defined(__clang__) || __clang_major__ < 17
#error "Fireball requires Clang 17 or later"
#endif

namespace fireball {
// The platform owns the output endpoint; printk only borrows it for synchronous writes.
struct printk_writer {
  std::uintptr_t owner;
  std::size_t (*write)(std::uintptr_t, const std::uint8_t*, std::size_t);
};

struct strided_byte_view {
  std::span<const std::uint8_t> backing{};
  std::size_t count = 0;
  std::size_t first_offset = 0;
  std::ptrdiff_t stride = 1;

  std::uint8_t at(std::size_t index) const {
    const auto pos = static_cast<std::ptrdiff_t>(first_offset) +
                     static_cast<std::ptrdiff_t>(index) * stride;
    return backing[static_cast<std::size_t>(pos)];
  }
};

inline std::size_t printk_write(const printk_writer& writer, std::span<const std::uint8_t> data) {
  return writer.write(writer.owner, data.data(), data.size());
}

inline std::size_t printk_write(const printk_writer& writer, std::span<const std::byte> data) {
  return writer.write(writer.owner, reinterpret_cast<const std::uint8_t*>(data.data()), data.size());
}

inline std::size_t printk_event(const printk_writer& writer, std::span<std::uint8_t, 20> wire,
                                std::uint8_t level, std::uint32_t event,
                                std::span<const std::uint32_t> arguments) {
  wire[0] = level;
  for (std::size_t i = 0; i < 3; ++i) wire[i + 1] = event >> (8 * i);
  for (std::size_t i = 0; i < arguments.size(); ++i)
    for (std::size_t byte = 0; byte < 4; ++byte)
      wire[4 + 4 * i + byte] = arguments[i] >> (8 * byte);
  return printk_write(writer, wire.first(4 + 4 * arguments.size()));
}

inline std::size_t printk_base64(const printk_writer& writer, std::span<std::uint8_t, 20> wire,
                                 strided_byte_view view) {
  constexpr std::string_view alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::size_t used = 0;
  std::size_t written_total = 0;
  for (std::size_t i = 0; i < view.count;) {
    const auto remaining = view.count - i;
    const auto a = view.at(i);
    const auto b = remaining > 1 ? view.at(i + 1) : 0;
    const auto c = remaining > 2 ? view.at(i + 2) : 0;
    wire[used++] = alphabet[a >> 2];
    wire[used++] = alphabet[((a & 3) << 4) | (b >> 4)];
    wire[used++] = remaining > 1 ? alphabet[((b & 15) << 2) | (c >> 6)] : '=';
    wire[used++] = remaining > 2 ? alphabet[c & 63] : '=';
    i += remaining < 3 ? remaining : 3;
    if (used == wire.size() || i == view.count) {
      const auto written = printk_write(writer, wire.first(used));
      written_total += written;
      if (written != used) return written_total;
      used = 0;
    }
  }
  wire[0] = '\n';
  return written_total + printk_write(writer, wire.first(1));
}

// Numeric diagnostics are formatted where their state lives. Python sees only output bytes.
inline bool printk_u64(const printk_writer& writer, std::string_view label, std::uint64_t value) {
  std::array<std::uint8_t, 22> digits{};
  auto first = digits.size() - 1;
  digits[first] = '\n';
  do {
    digits[--first] = '0' + value % 10;
    value /= 10;
  } while (value != 0);
  digits[--first] = '=';
  return printk_write(writer, std::as_bytes(std::span(label))) == label.size() &&
         printk_write(writer, std::span(digits).subspan(first)) == digits.size() - first;
}
}  // namespace fireball
