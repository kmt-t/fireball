/** @file @brief 共通dispatcherの配置、読み取り専用API表の借用とtrace再配置。 */
#include <algorithm>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <span>

#include "../../../tier2_runtime/abi/interpreter_abi.hxx"
#include "../../../tier2_runtime/abi/native_abi.hxx"

#include "jit_runtime_apis.hxx"

#include "common_code.hxx"
#include "common_code_abi.hxx"
#include "jit_internal.hxx"

namespace fireball {
namespace {
constexpr std::uint32_t region_bytes = FB_CONF_JIT_CACHE_REGION_BYTES;
constexpr std::uint32_t common_bytes = FB_CONF_JIT_CACHE_COMMON_CODE_BYTES;
constexpr std::uint32_t chain_offset = FB_CONF_JIT_TRACE_COMMON_CHAIN_DISPATCH_OFFSET;
constexpr std::uint32_t chain_bytes = FB_CONF_JIT_TRACE_COMMON_CHAIN_DISPATCH_BYTES;
constexpr std::uint32_t header_bytes = FB_CONF_JIT_X64_TRACE_HEADER_BYTES;
constexpr std::uint32_t body_offset = header_bytes;
[[maybe_unused]] constexpr std::uint32_t trace_blob_overhead_bytes =
    kTraceBoundaryMetadataBytes + alignof(std::uintptr_t) - 1;
static_assert(sizeof(jit_trace_header) == header_bytes);
static_assert(offsetof(jit_trace_header, const_rel_offset) == 20);
static_assert(offsetof(fireball_wasm_function_execution_view_native, local_slot_count) == 54);
static_assert(offsetof(fireball_wasm_function_execution_view_native, entry_block_index) == 60);
static_assert(offsetof(fireball_wasm_function_execution_view_native, param_packed_slot_count) == 63);
static_assert(offsetof(fireball_wasm_function_execution_view_native, max_operand_stack_words) == 65);
static_assert(offsetof(fireball_wasm_function_execution_view_native, is_import) == 66);
constexpr std::uint32_t chain_size = fireball::pysim::jit::generated::common_chain_dispatcher_size;
constexpr std::uint32_t api_table_pointer_offset = chain_offset + chain_bytes;
constexpr std::uint32_t trace_offsets_pointer_offset = api_table_pointer_offset + sizeof(void *);

static_assert(fireball::pysim::jit::generated::common_chain_dispatcher_offset == chain_offset);
static_assert(fireball::pysim::jit::generated::common_code_bytes <= common_bytes);
static_assert(body_offset <= 127 && common_bytes < region_bytes);
static_assert(chain_offset + chain_bytes <= common_bytes);
static_assert(chain_size <= chain_bytes);
static_assert(common_bytes < region_bytes);
static_assert(sizeof(jit_api::jit_runtime_api_pointer) == sizeof(std::uintptr_t));

template <typename T> void little_endian(std::span<std::uint8_t> dest, T value) {
  if (dest.size() < sizeof(T)) {
    return;
  }
  for (std::size_t i = 0; i < sizeof(T); ++i) {
    dest[i] = static_cast<std::uint8_t>(value >> (i * 8));
  }
}

void write_metadata_entry(std::span<std::uint8_t> dest,
                          const fireball::jit_trace_boundary_metadata &entry) {
  if (dest.size() < sizeof(entry)) {
    return;
  }
  std::memcpy(dest.data(), &entry, sizeof(entry));
}

void write_exit_metadata(std::span<std::uint8_t> dest, const fireball::jit_compile_result &r,
                         code_ip_t trace_body_end_ip, block_index_t block_index,
                         frame_depth_t frame_depth, block_index_t next_block_index) {
  if (r.exit_kind == FB_NATIVE_JIT_TRACE_BRANCH) {
    write_metadata_entry(dest,
                         {nullptr, trace_body_end_ip, r.interpreter_rel_bytes, r.taken_block_index,
                          block_index, frame_depth, 0, {}});
    write_metadata_entry(dest.subspan(fireball::kTraceBoundaryMetadataBytes),
                         {nullptr, trace_body_end_ip, r.interpreter_rel_bytes,
                          r.fallthrough_block_index, block_index, frame_depth, 0, {}});
    return;
  }
  write_metadata_entry(
      dest,
      {nullptr,
       trace_body_end_ip,
       r.interpreter_rel_bytes,
       next_block_index,
       block_index,
       frame_depth,
       static_cast<std::uint8_t>(r.exit_kind == FB_NATIVE_JIT_TRACE_TERMINATOR_PENDING),
       {}});
}

bool trace_exit_bounds_valid(const fireball::jit_compile_result &r, code_ip_t body_end_ip) {
  const auto trace_body_end_ip = trace_body_end(r, body_end_ip);
  // A consumed forward br exits at its resume pc, which fb_jit_compile_block checks.
  return r.consumed_terminator || trace_body_end_ip <= body_end_ip ||
         r.exit_kind == FB_NATIVE_JIT_TRACE_CALL_CPS ||
         r.exit_kind == FB_NATIVE_JIT_TRACE_NORMAL;
}

bool consumed_terminator_valid(const jit_wasm_block &block, const jit_compile_result &result,
                               code_ip_t block_end) {
  if (!result.consumed_terminator) {
    return true;
  }
  if (trace_body_end(result, block_end) != block.offset + (block.next_pc - block.head_pc)) {
    return false;
  }
  return block.next_pc <= block.head_pc
             ? block.next_interpreter_annotation_byte_offset <=
                   block.interpreter_annotation_byte_offset
             : block.next_interpreter_annotation_byte_offset >
                   block.interpreter_annotation_byte_offset;
}

bool install_blob_valid(const fireball::executable_memory *memory, code_offset_t offset,
                        const std::uint8_t *blob, code_offset_t blob_bytes,
                        const std::uintptr_t *entry) {
  return memory != nullptr && fb_jit_memory_valid_protection(memory) &&
         memory->bytes == region_bytes && blob != nullptr && entry != nullptr &&
         offset >= common_bytes && offset < memory->bytes && blob_bytes >= header_bytes &&
         blob_bytes <= memory->bytes - offset;
}

bool compute_install_common_relative(std::span<const std::uint8_t> region,
                                     std::span<const std::uint8_t> src, code_offset_t offset,
                                     std::int32_t &common_relative) {
  const auto source = reinterpret_cast<std::uintptr_t>(src.data());
  const auto base = reinterpret_cast<std::uintptr_t>(region.data());
  const auto source_in_region = source >= base && source - base < region.size();
  fireball::jit_trace_header source_header{};
  std::memcpy(&source_header, src.data(), sizeof(source_header));
  const auto common_base =
      source_in_region ? static_cast<std::int64_t>(source) + source_header.common_code_relative
                       : static_cast<std::int64_t>(base) + chain_offset;
  const auto relative = common_base - (static_cast<std::int64_t>(base) + offset);
  if (relative < std::numeric_limits<std::int32_t>::min() ||
      relative > std::numeric_limits<std::int32_t>::max()) {
    return false;
  }
  common_relative = static_cast<std::int32_t>(relative);
  return true;
}

} // namespace
} // namespace fireball

extern "C" void fb_jit_common_layout(fireball::jit_common_layout *output) {
  using namespace fireball;
  if (output == nullptr) {
    return;
  }
  *output = {region_bytes, common_bytes, chain_offset, chain_size, header_bytes};
}
int fireball::initialize_common_code(fireball::executable_memory *memory,
                                     const void *function_table,
                                     const std::uint16_t *trace_offsets) {
  using namespace fireball;
  if (memory == nullptr || !fb_jit_memory_valid_protection(memory) || memory->patching == 0 ||
      memory->bytes != region_bytes || function_table == nullptr) {
    return 0;
  }
  const std::span<std::uint8_t> output{reinterpret_cast<std::uint8_t *>(memory->base),
                                       memory->bytes};
  constexpr auto code_bytes = fireball::pysim::jit::generated::common_code_bytes;
  if (output.size() < code_bytes) {
    return 0;
  }
  std::memcpy(output.data(), fireball::pysim::jit::generated::fb_jit_common_code_start.data(),
              code_bytes);
  // The catalog remains in read-only storage for the plugin's lifetime.
  // Only its borrowed address belongs to this runtime's writable code area.
  static_assert(sizeof(function_table) + sizeof(trace_offsets) <=
                common_bytes - api_table_pointer_offset);
  std::memcpy(output.subspan(api_table_pointer_offset, sizeof(function_table)).data(),
              &function_table, sizeof(function_table));
  std::memcpy(output.subspan(trace_offsets_pointer_offset, sizeof(trace_offsets)).data(),
              &trace_offsets, sizeof(trace_offsets));
  return 1;
}
extern "C" int fb_jit_common_install(fireball::executable_memory *memory, code_offset_t offset,
                                     const std::uint8_t *blob, code_offset_t blob_bytes,
                                     block_index_t block_index, std::uintptr_t *entry) {
  using namespace fireball;
  if (!install_blob_valid(memory, offset, blob, blob_bytes, entry)) {
    return 0;
  }
  const std::span<std::uint8_t> region{reinterpret_cast<std::uint8_t *>(memory->base),
                                       memory->bytes};
  const std::span<const std::uint8_t> src{blob, blob_bytes};
  std::int32_t common_relative = 0;
  if (!compute_install_common_relative(region, src, offset, common_relative)) {
    return 0;
  }
  static_assert(region_bytes <
                static_cast<std::uint32_t>(std::numeric_limits<std::int32_t>::max()));
  // An enclosing patch transaction owns the commit.
  const auto began = !memory->patching;
  if (began && fb_jit_memory_begin(memory) == 0) {
    return 0;
  }
  const auto dest = region.subspan(offset, blob_bytes);
  std::memmove(dest.data(), src.data(), src.size());
  little_endian(dest.subspan(offsetof(fireball::jit_trace_header, common_code_relative),
                             sizeof(std::int32_t)),
                static_cast<std::uint32_t>(common_relative));
  little_endian(dest.subspan(offsetof(fireball::jit_trace_header, block_index), sizeof(block_index)),
                block_index);
  if (began && fb_jit_memory_commit(memory) == 0) {
    return 0;
  }
  *entry = reinterpret_cast<std::uintptr_t>(dest.subspan(header_bytes).data());
  return 1;
}

int fireball::build_trace(std::span<const std::uint8_t> body,
                          const fireball::jit_compile_result *r, wasm_pc_t head_pc,
                          frame_depth_t frame_depth, block_index_t block_index,
                          code_ip_t body_end_ip, block_index_t next_block_index,
                          std::span<std::uint8_t> output) {
  using namespace fireball;
  if (r == nullptr || output.size() < header_bytes + kTraceBoundaryMetadataBytes ||
      body.size() > output.size() - header_bytes ||
      body.data() != output.subspan(header_bytes).data()) {
    return 0;
  }
  constexpr auto relocation_alignment = alignof(std::uintptr_t);
  const auto unaligned_metadata_offset = static_cast<std::uint64_t>(header_bytes) + body.size();
  const auto metadata_offset = static_cast<std::uint32_t>(
      (unaligned_metadata_offset + relocation_alignment - 1) & ~(relocation_alignment - 1));
  const std::uint32_t metadata_bytes =
      (r->exit_kind == FB_NATIVE_JIT_TRACE_BRANCH ? 2u : 1u) * kTraceBoundaryMetadataBytes;
  const auto pool_offset = metadata_offset + metadata_bytes;
  if (metadata_offset > output.size() || pool_offset > output.size() ||
      r->relocation_bytes > output.size() - pool_offset ||
      pool_offset + r->relocation_bytes > std::numeric_limits<std::uint16_t>::max() ||
      r->max_stack_words > 0xFFu || !trace_exit_bounds_valid(*r, body_end_ip)) {
    return 0;
  }
  const auto words = static_cast<std::uint8_t>(r->max_stack_words);
  const jit_trace_header header{0,
                                head_pc,
                                static_cast<std::uint32_t>(pool_offset + r->relocation_bytes),
                                words,
                                words,
                                1,
                                frame_depth,
                                r->exit_kind,
                                block_index,
                                pool_offset};
  std::memcpy(output.data(), &header, sizeof(header));
  write_exit_metadata(output.subspan(metadata_offset, metadata_bytes), *r,
                      trace_body_end(*r, body_end_ip), block_index, frame_depth, next_block_index);
  return 1;
}

extern "C" int fb_jit_compile_block(const fireball::jit_wasm_block *block, std::uint8_t *output,
                                    std::uint32_t capacity) {
  using namespace fireball;
  if (block == nullptr || output == nullptr || capacity <= header_bytes ||
      capacity > header_bytes + kMaxBodyBytes + trace_blob_overhead_bytes) {
    return -1;
  }
  const std::span<std::uint8_t> full_output{output, capacity};
  const auto body_capacity = std::min<std::uint32_t>(kMaxBodyBytes, capacity - header_bytes);
  const auto body = full_output.subspan(header_bytes, body_capacity);
  fireball::jit_compile_result result{};
  const auto status = compile_wasm_trace(*block, body, &result);
  if (status != 1) {
    return status;
  }
  const auto block_end = block->offset + block->byte_span;
  assert(consumed_terminator_valid(*block, result, block_end));
  if (!consumed_terminator_valid(*block, result, block_end) ||
      result.body_bytes > body.size()) {
    return -1;
  }
  return build_trace(body.first(result.body_bytes), &result, block->head_pc, block->frame_depth,
                     block->block_index, block_end, block->next_block_index, full_output)
             ? 1
             : -1;
}

extern "C" int fb_jit_region_init(fireball::executable_memory *memory) {
  if (fb_jit_memory_init(memory, fireball::region_bytes) == 0) {
    return 0;
  }
  return fireball::initialize_common_code(memory, fireball::jit_api::runtime_api_table().data());
}
