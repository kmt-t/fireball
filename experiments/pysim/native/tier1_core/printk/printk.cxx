#include "printk.hxx"

#if defined(_WIN32)
#define FB_PRINTK_EXPORT __declspec(dllexport)
#else
#define FB_PRINTK_EXPORT __attribute__((visibility("default")))
#endif

namespace {
fireball::strided_byte_view make_strided_view(const std::uint8_t* data, std::size_t bytes,
                                              std::ptrdiff_t stride) {
  if (bytes == 0 || data == nullptr) {
    return {};
  }
  if (stride >= 0) {
    const auto span_bytes = (bytes - 1) * static_cast<std::size_t>(stride) + 1;
    return {{data, span_bytes}, bytes, 0, stride};
  }
  const auto span_back = (bytes - 1) * static_cast<std::size_t>(-stride);
  return {{data - static_cast<std::ptrdiff_t>(span_back), span_back + 1}, bytes, span_back, stride};
}
}  // namespace

extern "C" FB_PRINTK_EXPORT std::size_t fb_printk_base64(
    const fireball::printk_writer* writer, std::uint8_t* workspace,
    const std::uint8_t* data, std::size_t bytes, std::ptrdiff_t stride) {
  if (writer == nullptr || workspace == nullptr || (bytes > 0 && data == nullptr)) {
    return 0;
  }
  return fireball::printk_base64(*writer, std::span<std::uint8_t, 20>(workspace, 20),
                                 make_strided_view(data, bytes, stride));
}

extern "C" FB_PRINTK_EXPORT std::size_t fb_printk_event(
    const fireball::printk_writer* writer, std::uint8_t* workspace, std::uint8_t level,
    std::uint32_t event, std::uint32_t count, const std::uint32_t* arguments) {
  if (writer == nullptr || workspace == nullptr || (count > 0 && arguments == nullptr)) {
    return 0;
  }
  const auto args = count == 0 ? std::span<const std::uint32_t>{}
                               : std::span<const std::uint32_t>(arguments, count);
  return fireball::printk_event(*writer, std::span<std::uint8_t, 20>(workspace, 20),
                                level, event, args);
}

extern "C" FB_PRINTK_EXPORT int fb_printk_u64(
    const fireball::printk_writer* writer, const char* label, std::size_t label_bytes,
    std::uint64_t value) {
  if (writer == nullptr || (label_bytes > 0 && label == nullptr)) {
    return 0;
  }
  const std::string_view label_view =
      label_bytes == 0 ? std::string_view{} : std::string_view(label, label_bytes);
  return fireball::printk_u64(*writer, label_view, value);
}
