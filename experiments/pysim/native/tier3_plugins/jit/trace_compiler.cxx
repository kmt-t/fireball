/** @file @brief 検証済みWASMブロックから固定容量のx64 traceを合成する。 */
#include <algorithm>
#include <array>
#include <bit>
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <utility>

#include "../../../tier2_runtime/abi/opcode_attributes.hxx"
#include "../../tier2_runtime/interpreter/annotation_read.hxx"
#include "common_code_abi.hxx"
#include "jit_internal.hxx"
#include "jit_runtime_apis.hxx"
#include "stencils_x64.hxx"
#include "trace_compiler_abi.hxx"

using namespace fireball::pysim::jit;
using namespace fireball;
using fireball::kMaxBodyBytes;
using fireball::kMaxRelocationConstants;
using fireball::kMaxRuntimeApiImmediates;
using fireball::kMaxStackDepth;
using fireball::kMaxTraceInstructions;
using fireball::kMaxTraceOperations;

#ifndef FB_CONF_JIT_X64_TRACE_HEADER_BYTES
#error "x64 JIT trace header size must come from tier1_core/config.py"
#endif
namespace {

constexpr std::size_t kTraceHeaderBytes = FB_CONF_JIT_X64_TRACE_HEADER_BYTES;
// A local access uses an 8-bit displacement up to this byte offset; beyond it a 32-bit one.
constexpr std::uint32_t kMaxDisp8LocalBytes = 127;
// The normal success slot is removed while composing the next operation body,
// so successful operations fall through without an epilogue or transfer.
// Abort slots target the single trace-level return stub.
[[maybe_unused]] constexpr std::size_t kX64Rel32SlotBytes = 5;
constexpr std::size_t kMaxCompilePoolBytes = 64;
constexpr auto kNoLinkSlot = generated::no_link_slot;
constexpr std::uint8_t kX86Ret = 0xC3;

// x86-64 instruction bytes used by the stencil patcher. These are machine code, not WebAssembly
// opcodes.
constexpr std::uint8_t kX86JccShortMin = 0x70;
constexpr std::uint8_t kX86JccShortMax = 0x7F;
constexpr std::uint8_t kX86JccShortToNearBias = 0x10;
constexpr std::uint8_t kX86JccNearMin = 0x80;
constexpr std::uint8_t kX86JccNearMax = 0x8F;
constexpr std::uint8_t kX86TwoByteEscape = 0x0F;
constexpr std::uint8_t kX86JmpShort = 0xEB;
constexpr std::uint8_t kX86JmpNear = 0xE9;
constexpr std::uint8_t kX86RexB = 0x41;
constexpr std::uint8_t kX86RexWB = 0x49;
constexpr std::uint8_t kX86MovLoad = 0x8B;
constexpr std::uint8_t kX86MovStore = 0x89;
constexpr std::uint8_t kX86ModRmDisp8 = 0x43;
constexpr std::uint8_t kX86ModRmDisp32 = 0x83;
constexpr std::uint8_t kWasmI32 = 0x7F; // value type i32
constexpr std::uint8_t kWasmI64 = 0x7E; // value type i64
constexpr std::uint8_t kWasmF32 = 0x7D; // value type f32
constexpr std::uint8_t kWasmF64 = 0x7C; // value type f64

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
  bool negative = false;
  while (cursor < end) {
    const auto byte = code[cursor++];
    const auto payload = static_cast<std::uint32_t>(byte & 0x7Fu);
    const auto contributed = std::min(7u, bits - shift);
    if (shift < 64u) {
      decoded |= static_cast<std::uint64_t>(payload) << shift;
    }
    negative = (byte & 0x40u) != 0;
    if ((byte & 0x80u) == 0) {
      shift += contributed;
      if (negative && shift < 64u) {
        decoded |= (~std::uint64_t{0}) << shift;
      }
      if (bits == 32u) {
        decoded = static_cast<std::uint32_t>(decoded);
      }
      value = decoded;
      return true;
    }
    if (shift >= bits - 7u) {
      return false;
    }
    shift += 7u;
  }
  return false;
}

enum class relocation_kind : std::uint8_t { value, trace_header };

struct relocation_entry {
  std::uint64_t value = 0;
  std::uint8_t width = 0;
  relocation_kind kind = relocation_kind::value;
};

std::size_t widened_branch_size(const std::uint8_t *stencil_code,
                                const stencil_branch_fixup_view &branch) {
  if (branch.instruction_size == 2) {
    const auto opcode = stencil_code[branch.instruction_offset];
    if (opcode >= kX86JccShortMin && opcode <= kX86JccShortMax) {
      return 6;
    }
    if (opcode == kX86JmpShort) {
      return 5;
    }
    return 0;
  }
  if (branch.instruction_size == 5 && stencil_code[branch.instruction_offset] == kX86JmpNear) {
    return 5;
  }
  if (branch.instruction_size == 6 &&
      stencil_code[branch.instruction_offset] == kX86TwoByteEscape &&
      stencil_code[branch.instruction_offset + 1] >= kX86JccNearMin &&
      stencil_code[branch.instruction_offset + 1] <= kX86JccNearMax) {
    return 6;
  }
  return 0;
}

using branch_prefix_table = std::array<std::uint16_t, 8>;

void build_branch_prefix(const stencil_view &stencil, const std::uint8_t *stencil_code,
                         branch_prefix_table &prefix) {
  assert(stencil.branch_range_valid() && stencil.branch_count + 1 <= prefix.size());
  prefix[0] = 0;
  [[maybe_unused]] std::size_t previous_end = 0;
  for (std::size_t index = 0; index < stencil.branch_count; ++index) {
    const auto branch = stencil.branch_fixup(index);
    assert(branch.instruction_offset >= previous_end && branch.instruction_offset <= stencil.size &&
           branch.instruction_size <= stencil.size - branch.instruction_offset);
    const auto expanded_size = widened_branch_size(stencil_code, branch);
    assert(expanded_size != 0 && expanded_size >= branch.instruction_size);
    previous_end = branch.instruction_offset + branch.instruction_size;
    prefix[index + 1] =
        static_cast<std::uint16_t>(prefix[index] + expanded_size - branch.instruction_size);
  }
}

std::size_t map_stencil_offset(std::size_t stencil_offset, const stencil_view &stencil,
                               const branch_prefix_table &prefix) {
  assert(stencil_offset <= stencil.size && stencil.branch_range_valid() &&
         stencil.branch_count + 1 <= prefix.size());
  std::size_t first = 0;
  std::size_t last = stencil.branch_count;
  while (first < last) {
    const auto middle = first + (last - first) / 2;
    const auto branch = stencil.branch_fixup(middle);
    if (branch.instruction_offset + branch.instruction_size <= stencil_offset) {
      first = middle + 1;
    } else {
      last = middle;
    }
  }
  assert(stencil_offset <= std::numeric_limits<std::size_t>::max() - prefix[first]);
  return stencil_offset + prefix[first];
}

// Every displacement lies inside the body, whose size is at most kMaxBodyBytes, so it fits rel32.
static_assert(kMaxBodyBytes <= std::numeric_limits<std::int32_t>::max() / 2);

// Returns whether the rel32 field at displacement_offset can reach next_offset. The field is
// the 4 bytes that end at displacement_offset + 4, and the displacement is relative to that end.
[[maybe_unused]] bool rel32_fits(std::size_t displacement_offset, std::size_t next_offset) {
  constexpr auto max_offset = static_cast<std::size_t>(std::numeric_limits<std::int64_t>::max());
  if (next_offset > max_offset || displacement_offset > max_offset - 4) {
    return false;
  }
  const auto displacement =
      static_cast<std::int64_t>(next_offset) - static_cast<std::int64_t>(displacement_offset + 4);
  return displacement >= std::numeric_limits<std::int32_t>::min() &&
         displacement <= std::numeric_limits<std::int32_t>::max();
}

// Writes the rel32 displacement of the field at displacement_offset. The caller has
// checked rel32_fits() and that the field lies inside code_size.
void write_rel32(std::uint8_t *code, [[maybe_unused]] std::size_t code_size,
                 std::size_t displacement_offset, std::size_t next_offset) {
  assert(displacement_offset <= code_size &&
         sizeof(std::int32_t) <= code_size - displacement_offset);
  assert(rel32_fits(displacement_offset, next_offset));
  const auto displacement =
      static_cast<std::int64_t>(next_offset) - static_cast<std::int64_t>(displacement_offset + 4);
  const auto encoded = static_cast<std::uint32_t>(static_cast<std::int32_t>(displacement));
  for (std::size_t byte = 0; byte < sizeof(encoded); ++byte) {
    code[displacement_offset + byte] = static_cast<std::uint8_t>(encoded >> (byte * 8));
  }
}

bool expand_stencil_branches(const stencil_view &stencil, const std::uint8_t *stencil_code,
                             std::uint8_t *expanded_code, std::size_t expanded_capacity,
                             std::size_t &expanded_size) {
  assert(stencil.branch_range_valid());
  std::size_t source_cursor = 0;
  std::size_t output_cursor = 0;
  for (std::size_t index = 0; index < stencil.branch_count; ++index) {
    const auto branch = stencil.branch_fixup(index);
    assert(branch.instruction_offset >= source_cursor &&
           branch.instruction_offset <= stencil.size &&
           branch.instruction_size <= stencil.size - branch.instruction_offset &&
           branch.target_offset < stencil.size);
    const auto gap = branch.instruction_offset - source_cursor;
    if (gap > expanded_capacity - output_cursor) {
      return false;
    }
    std::copy_n(stencil_code + source_cursor, gap, expanded_code + output_cursor);
    output_cursor += gap;
    const auto widened_size = widened_branch_size(stencil_code, branch);
    assert(widened_size != 0);
    if (widened_size > expanded_capacity - output_cursor) {
      return false;
    }
    const auto opcode = stencil_code[branch.instruction_offset];
    if (branch.instruction_size == 2 && opcode >= kX86JccShortMin && opcode <= kX86JccShortMax) {
      expanded_code[output_cursor] = kX86TwoByteEscape;
      expanded_code[output_cursor + 1] = static_cast<std::uint8_t>(opcode + kX86JccShortToNearBias);
      std::fill(expanded_code + output_cursor + 2, expanded_code + output_cursor + widened_size, 0);
    } else if (branch.instruction_size == 2 && opcode == kX86JmpShort) {
      expanded_code[output_cursor] = kX86JmpNear;
      std::fill(expanded_code + output_cursor + 1, expanded_code + output_cursor + widened_size, 0);
    } else {
      std::copy_n(stencil_code + branch.instruction_offset, widened_size,
                  expanded_code + output_cursor);
    }
    source_cursor = branch.instruction_offset + branch.instruction_size;
    output_cursor += widened_size;
  }
  assert(source_cursor <= stencil.size);
  if (stencil.size - source_cursor > expanded_capacity - output_cursor) {
    return false;
  }
  std::copy_n(stencil_code + source_cursor, stencil.size - source_cursor,
              expanded_code + output_cursor);
  expanded_size = output_cursor + stencil.size - source_cursor;
  return true;
}

enum class local_memory_operation : std::uint8_t {
  load_narrow,
  load_wide,
  store_narrow,
  store_wide,
};

/** @brief 1命令ずつ出力先へ直接コピー＆パッチするストリーミング・ビルダー（作業領域 <= 1KB）。 */
struct trace_builder {
  enum class branch_exit_kind : std::uint8_t { none, if_branch, br_if_branch, context_chain };

  std::uint8_t *body;
  std::size_t body_capacity;
  std::size_t body_size = 0;
  std::array<std::uint8_t, kMaxCompilePoolBytes> pool_buf;
  std::size_t pool_bytes = 0;
  std::uint32_t branch_target_stack_bytes = 0;
  branch_exit_kind branch_exit = branch_exit_kind::none;
  bool branch_cond_in_eax = false;
  bool overflowed = false;

  trace_builder(std::uint8_t *out_body, std::size_t out_capacity)
      : body(out_body), body_capacity(out_capacity) {}

  void emit_stencil(stencil_view stencil, std::uint64_t patch_value,
                    const std::uint8_t *local_bytes) {
    if (overflowed) {
      return;
    }
    assert(stencil.symbol != nullptr && stencil.size != 0 &&
           stencil.next_slot_offset != kNoLinkSlot &&
           stencil.next_slot_offset + kX64Rel32SlotBytes == stencil.size &&
           stencil.image_start != nullptr);
    const auto *stencil_code = stencil.image_start + stencil.code_offset;
    assert(stencil_code[stencil.next_slot_offset] == kX86JmpNear);

    if (stencil.branch_count == 0) {
      const auto prefix_size = stencil.next_slot_offset;
      if (prefix_size > body_capacity - body_size) {
        overflowed = true;
        return;
      }
      auto *dest = body + body_size;
      std::copy_n(stencil_code, prefix_size, dest);
      if (stencil.patch_slot_width != 0) {
        assert(stencil.patch_slot_offset + stencil.patch_slot_width <= prefix_size);
        for (std::uint8_t byte = 0; byte < stencil.patch_slot_width; ++byte) {
          dest[stencil.patch_slot_offset + byte] =
              static_cast<std::uint8_t>(patch_value >> (byte * 8));
        }
      }
      if (stencil.instruction_slot_width != 0) {
        assert(local_bytes != nullptr &&
               stencil.instruction_slot_offset + stencil.instruction_slot_width <= prefix_size);
        std::copy_n(local_bytes, stencil.instruction_slot_width,
                    dest + stencil.instruction_slot_offset);
      }
      if (stencil.abort_slot_offset != kNoLinkSlot) {
        assert(stencil.abort_slot_offset < prefix_size &&
               dest[stencil.abort_slot_offset] == kX86JmpNear);
        dest[stencil.abort_slot_offset] = kX86Ret;
      }
      body_size += prefix_size;
      return;
    }

    branch_prefix_table branch_prefix;
    build_branch_prefix(stencil, stencil_code, branch_prefix);
    auto *dest = body + body_size;
    std::size_t operation_size = 0;
    if (!expand_stencil_branches(stencil, stencil_code, dest, body_capacity - body_size,
                                 operation_size)) {
      overflowed = true;
      return;
    }
    const auto next_slot = map_stencil_offset(stencil.next_slot_offset, stencil, branch_prefix);
    assert(next_slot + kX64Rel32SlotBytes == operation_size);
    if (stencil.patch_slot_width != 0) {
      const auto patch_offset =
          map_stencil_offset(stencil.patch_slot_offset, stencil, branch_prefix);
      assert(patch_offset + stencil.patch_slot_width <= next_slot);
      for (std::uint8_t byte = 0; byte < stencil.patch_slot_width; ++byte) {
        dest[patch_offset + byte] = static_cast<std::uint8_t>(patch_value >> (byte * 8));
      }
    }
    if (stencil.instruction_slot_width != 0) {
      const auto instruction_offset =
          map_stencil_offset(stencil.instruction_slot_offset, stencil, branch_prefix);
      assert(local_bytes != nullptr &&
             instruction_offset + stencil.instruction_slot_width <= next_slot);
      std::copy_n(local_bytes, stencil.instruction_slot_width, dest + instruction_offset);
    }
    if (stencil.abort_slot_offset != kNoLinkSlot) {
      const auto abort_slot = map_stencil_offset(stencil.abort_slot_offset, stencil, branch_prefix);
      assert(abort_slot < next_slot && dest[abort_slot] == kX86JmpNear);
      dest[abort_slot] = kX86Ret;
    }
    for (std::size_t branch_index = 0; branch_index < stencil.branch_count; ++branch_index) {
      const auto branch = stencil.branch_fixup(branch_index);
      const auto source = map_stencil_offset(branch.instruction_offset, stencil, branch_prefix);
      const auto target = map_stencil_offset(branch.target_offset, stencil, branch_prefix);
      [[maybe_unused]] const auto instruction_size = widened_branch_size(stencil_code, branch);
      const auto opcode = stencil_code[branch.instruction_offset];
      const auto displacement_offset = branch.instruction_size == 2
                                           ? (opcode == kX86JmpShort ? 1u : 2u)
                                           : (opcode == kX86JmpNear ? 1u : 2u);
      assert(source <= next_slot && instruction_size <= next_slot - source &&
             displacement_offset + sizeof(std::int32_t) <= instruction_size);
      write_rel32(dest, next_slot, source + displacement_offset, target);
    }
    body_size += next_slot;
  }

  void append_node(stencil_view stencil) {
    assert(stencil.patch_slot_width == 0 && stencil.instruction_slot_width == 0);
    emit_stencil(stencil, 0, nullptr);
  }

  void append_patched(stencil_view stencil, std::uint64_t value,
                      [[maybe_unused]] std::uint8_t width) {
    assert(stencil.instruction_slot_width == 0 && stencil.patch_slot_width == width);
    emit_stencil(stencil, value, nullptr);
  }

  void append_local(stencil_view stencil, std::uint32_t byte_offset,
                    local_memory_operation operation) {
    if (overflowed) {
      return;
    }
    assert(stencil.symbol != nullptr && stencil.size != 0 &&
           stencil.next_slot_offset != kNoLinkSlot &&
           stencil.next_slot_offset + kX64Rel32SlotBytes == stencil.size &&
           stencil.image_start != nullptr && stencil.branch_count == 0 &&
           stencil.patch_slot_width == 0);
    const auto prefix_size = stencil.next_slot_offset;
    if (prefix_size > body_capacity - body_size) {
      overflowed = true;
      return;
    }
    const auto *stencil_code = stencil.image_start + stencil.code_offset;
    assert(stencil_code[prefix_size] == kX86JmpNear);
    auto *dest = body + body_size;
    std::copy_n(stencil_code, prefix_size, dest);
    assert((byte_offset & 3u) == 0);
    assert(stencil.instruction_slot_width == 4 || stencil.instruction_slot_width == 7);
    assert(stencil.instruction_slot_width == 7 || byte_offset <= kMaxDisp8LocalBytes);
    assert(stencil.instruction_slot_offset + stencil.instruction_slot_width <= prefix_size);
    auto *insn = dest + stencil.instruction_slot_offset;
    const bool wide = operation == local_memory_operation::load_wide ||
                      operation == local_memory_operation::store_wide;
    const bool store = operation == local_memory_operation::store_narrow ||
                       operation == local_memory_operation::store_wide;
    insn[0] = wide ? kX86RexWB : kX86RexB;
    insn[1] = store ? kX86MovStore : kX86MovLoad;
    if (stencil.instruction_slot_width == 4) {
      insn[2] = kX86ModRmDisp8;
      insn[3] = static_cast<std::uint8_t>(byte_offset);
    } else {
      insn[2] = kX86ModRmDisp32;
      for (std::size_t index = 0; index < 4; ++index) {
        insn[3 + index] = static_cast<std::uint8_t>(byte_offset >> (8 * index));
      }
    }
    if (stencil.abort_slot_offset != kNoLinkSlot) {
      assert(stencil.abort_slot_offset < prefix_size && dest[stencil.abort_slot_offset] == kX86JmpNear);
      dest[stencil.abort_slot_offset] = kX86Ret;
    }
    body_size += prefix_size;
  }

  bool add_value(std::uint64_t value, std::uint8_t width) {
    assert(width == 1 || width == 2 || width == 4 || width == 8);
    if (width > pool_buf.size() - pool_bytes) {
      return false;
    }
    for (std::uint8_t byte = 0; byte < width; ++byte) {
      pool_buf[pool_bytes++] = static_cast<std::uint8_t>(value >> (byte * 8));
    }
    return true;
  }

  bool begin_trace() {
    if (4 > pool_buf.size() - pool_bytes) {
      return false;
    }
    pool_bytes += 4;
    return true;
  }

  bool append_runtime_api(
      std::uint8_t slot, code_ip_t source_ip, const std::uint64_t *immediates = nullptr,
      const std::uint8_t *immediate_widths = nullptr, std::uint8_t immediate_count = 0,
      annotation_offset_t interpreter_rel_after = std::numeric_limits<annotation_offset_t>::max()) {
    // Every caller passes a constant immediate count of at most two, with constant widths.
    assert(immediate_count <= kMaxRuntimeApiImmediates &&
           (immediate_count == 0 || (immediates != nullptr && immediate_widths != nullptr)));
    std::uint8_t br_slot = 0xFF;
    std::uint8_t ret_slot = 0xFF;
    std::uint8_t call_slot = 0xFF;
    fb_jit_runtime_api_slot(kBr, 0u, &br_slot);
    fb_jit_runtime_api_slot(kReturn, 0u, &ret_slot);
    fb_jit_runtime_api_slot(kCall, 0u, &call_slot);
    const auto &range = slot == br_slot     ? asm_generated::runtime_backedge
                        : slot == ret_slot  ? asm_generated::runtime_return
                        : slot == call_slot ? asm_generated::runtime_call
                                            : asm_generated::runtime_api;
    const auto stencil = generated_stencil(range);
    std::uint8_t immediate_bytes = 0;
    for (std::uint8_t index = 0; index < immediate_count; ++index) {
      const auto width = immediate_widths[index];
      assert((width == 1 || width == 2 || width == 4 || width == 8) &&
             immediate_bytes <= UINT8_MAX - width);
      immediate_bytes = static_cast<std::uint8_t>(immediate_bytes + width);
    }
    assert(immediate_bytes <= UINT8_MAX - sizeof(annotation_offset_t));
    immediate_bytes = static_cast<std::uint8_t>(immediate_bytes + sizeof(annotation_offset_t));
    append_node(stencil);
    if (!add_value(slot, 1) || !add_value(immediate_count, 1) || !add_value(immediate_bytes, 1) ||
        !add_value(source_ip, sizeof(code_ip_t))) {
      return false;
    }
    for (std::uint8_t index = 0; index < immediate_count; ++index) {
      if (!add_value(immediates[index], immediate_widths[index])) {
        return false;
      }
    }
    if (!add_value(interpreter_rel_after, sizeof(interpreter_rel_after))) {
      return false;
    }
    return true;
  }

  bool append_terminal_runtime_api(std::uint8_t slot, code_ip_t source_ip,
                                   annotation_offset_t annotation_offset, bool has_annotation,
                                   annotation_offset_t interpreter_rel_after) {
    const std::uint8_t count = has_annotation ? 1 : 0;
    const std::uint8_t payload_bytes = has_annotation ? sizeof(annotation_offset_t) : 0;
    const std::uint64_t annotation_value = annotation_offset;
    if (!append_runtime_api(slot, source_ip, has_annotation ? &annotation_value : nullptr,
                            has_annotation ? &payload_bytes : nullptr, count,
                            interpreter_rel_after)) {
      return false;
    }
    return true;
  }

  bool append_cps_call(std::uint8_t slot, code_ip_t source_delta,
                       annotation_offset_t annotation_offset) {
    const auto stencil = generated_stencil(asm_generated::cps_call);
    append_node(stencil);
    return add_value(slot, 1) && add_value(0, 1) && add_value(4, 1) &&
           add_value(source_delta, sizeof(source_delta)) &&
           add_value(annotation_offset, sizeof(annotation_offset));
  }

  void append_linked(stencil_view stencil) {
    assert(stencil.patch_slot_width == 0 && stencil.instruction_slot_width == 0);
    append_node(stencil);
  }

  void emit_bytes(const std::uint8_t *data, std::size_t len) {
    if (overflowed) {
      return;
    }
    if (len > body_capacity - body_size) {
      overflowed = true;
      return;
    }
    std::copy_n(data, len, body + body_size);
    body_size += static_cast<code_offset_t>(len);
  }

  bool finish(fireball::jit_compile_result &result) {
    assert(body != nullptr);
    if (overflowed) {
      return false;
    }
    if (branch_exit != branch_exit_kind::context_chain) {
      const auto success_stencil = generated_stencil(
          branch_exit == branch_exit_kind::if_branch
              ? (branch_cond_in_eax ? generated::trace_return_if_rax : generated::trace_return_if)
              : (branch_exit == branch_exit_kind::br_if_branch
                     ? (branch_cond_in_eax ? generated::trace_return_br_if_rax
                                           : generated::trace_return_br_if)
                     : generated::trace_return_success));
      if (success_stencil.size == 0 || success_stencil.size > body_capacity - body_size) {
        return false;
      }
      auto *ret_dest = body + body_size;
      std::copy_n(generated::fb_jit_stencils_start.data() + success_stencil.code_offset,
                  success_stencil.size, ret_dest);
      if (branch_exit == branch_exit_kind::br_if_branch) {
        assert(success_stencil.patch_slot_width == 4 &&
               success_stencil.patch_slot_offset + 4 <= success_stencil.size);
        for (std::uint8_t byte = 0; byte < 4; ++byte) {
          ret_dest[success_stencil.patch_slot_offset + byte] =
              static_cast<std::uint8_t>(branch_target_stack_bytes >> (byte * 8));
        }
      }
      body_size += success_stencil.size;
    }

    constexpr auto pool_alignment = alignof(std::uintptr_t);
    const std::size_t metadata_bytes =
        ((branch_exit == branch_exit_kind::if_branch ||
          branch_exit == branch_exit_kind::br_if_branch)
             ? 2u
             : 1u) *
        fireball::kTraceBoundaryMetadataBytes;
    const auto metadata_and_pool_overhead = metadata_bytes + pool_alignment - 1;
    if (body_capacity < pool_bytes + metadata_and_pool_overhead ||
        body_size > body_capacity - pool_bytes - metadata_and_pool_overhead) {
      return false;
    }

    const auto metadata_offset =
        (kTraceHeaderBytes + body_size + pool_alignment - 1) & ~(pool_alignment - 1);
    const auto metadata_body_offset = metadata_offset - kTraceHeaderBytes;
    const auto pool_offset = metadata_offset + metadata_bytes;
    const auto pool_body_offset = metadata_body_offset + metadata_bytes;
    if (metadata_offset < kTraceHeaderBytes || pool_body_offset > body_capacity ||
        pool_bytes > body_capacity - pool_body_offset ||
        pool_offset + pool_bytes > std::numeric_limits<std::uint16_t>::max() ||
        pool_offset > static_cast<std::uint64_t>(std::numeric_limits<std::int32_t>::max())) {
      return false;
    }
    std::fill(body + body_size, body + metadata_body_offset, 0);

    const auto back_offset = static_cast<std::uint32_t>(-static_cast<std::int32_t>(pool_offset));
    for (std::size_t byte = 0; byte < 4; ++byte) {
      pool_buf[byte] = static_cast<std::uint8_t>(back_offset >> (byte * 8));
    }
    std::copy_n(pool_buf.data(), pool_bytes, body + pool_body_offset);
    result.body_bytes = static_cast<std::uint32_t>(metadata_body_offset);
    result.max_stack_words = 0;
    result.relocation_bytes = static_cast<std::uint32_t>(pool_bytes);
    return true;
  }
};

// The loader admits FB_CONF_MAX_VALUE_STACK operand values of at most two words each, so the
// trace stack model's depth covers every block the loader accepts.
static_assert(2 * FB_CONF_MAX_VALUE_STACK == kMaxStackDepth);

/**
 * @brief 命令の並びのスタックを、語数と型付きの値の列で表す。
 *
 * 入口のスタックは型のない語として持つ。WASM の検証規則が型を定めるため、消費する命令が
 * 自分の幅で語を消費する（entry_words を減らす）。型付きの値は widths に積む。
 */
struct stack_model {
#ifndef NDEBUG
  std::array<std::uint8_t, kMaxStackDepth> widths{};
#endif
  std::size_t value_count = 0;
  jit_stack_words_t word_count = 0;
  jit_stack_words_t max_words = 0;
  jit_stack_words_t entry_words = 0;

  /** @brief 入口の語数で初期化する。型付きの値は積まれていない状態から始まる。 */
  void seed_entry(jit_stack_words_t words) {
    entry_words = words;
    word_count = words;
    max_words = words;
  }

  // The stack model takes only the blocks the loader validated, and the compiler receives only
  // executed blocks (TEST-JITR-106). The loader does not check the types of unreachable code,
  // so the operand types and the entry words are preconditions here.
  void push(std::uint8_t width) {
    // The loader bounds the operand values by FB_CONF_MAX_VALUE_STACK, so these hold for every
    // block that reaches the trace compiler (static_assert below binds the depth).
    assert((width == 1 || width == 2) && value_count < widths.size() &&
           width <= kMaxStackDepth - word_count);
#ifndef NDEBUG
    widths[value_count] = width;
#endif
    ++value_count;
    word_count += width;
    max_words = std::max(max_words, word_count);
  }

  /** @brief 先頭の値の幅が width であることを確かめる。空の模型では入口語が足りることを確かめる。
   */
  void top_is([[maybe_unused]] std::uint8_t width) const {
    if (value_count == 0) {
      // WASM validation bounds every pop by the block's entry stack, so the loader's entry words
      // cover the operand. A shortfall means the entry words are wrong.
      assert(entry_words >= width);
      return;
    }
    assert(widths[value_count - 1] == width);
  }

  void pop(std::uint8_t width) {
    if (value_count == 0) {
      // Same contract as top_is: the loader's entry words cover every pop of a valid block.
      assert(entry_words >= width);
      entry_words = static_cast<jit_stack_words_t>(entry_words - width);
      word_count = static_cast<jit_stack_words_t>(word_count - width);
      return;
    }
    top_is(width);
    --value_count;
    word_count -= width;
  }

  void binary(std::uint8_t width) {
    pop(width);
    pop(width);
    push(width);
  }

  void unary(std::uint8_t input_width, std::uint8_t output_width) {
    pop(input_width);
    push(output_width);
  }

  void binary_to(std::uint8_t input_width, std::uint8_t output_width) {
    pop(input_width);
    pop(input_width);
    push(output_width);
  }

  /** @brief 幅 width の select（条件は i32）。幅は命令の注釈が決める。 */
  void select(std::uint8_t width) {
    pop(1);
    pop(width);
    pop(width);
    push(width);
  }
};

enum class rpn_loc : std::uint8_t {
  xmm,
  f64_local,
  f64_imm,
  i64_imm,
  f32_imm,
  i32_imm,
  i32_local,
  gp_rax,
};

struct rpn_slot {
  rpn_loc loc = rpn_loc::xmm;
  std::uint8_t reg = 0;
  std::uint32_t offset = 0;
  std::uint64_t imm = 0;
};

/** @brief 1-pass RPN register-caching x86-64 codegen without stencils. */
struct rpn_codegen {
  static constexpr std::uint8_t kXmmCount = 5;   // xmm0..xmm4 live; xmm5 scratch
  static constexpr std::uint8_t kScratchXmm = 5; // never allocated
  static constexpr std::uint8_t kStackCap = 24;

  trace_builder &builder;
  std::array<rpn_slot, kStackCap> stack{};
  std::uint8_t top = 0;
  std::uint8_t xmm_used_mask = 0;
  bool gp_rax_live = false;
  bool r11_has_local_base = false;

  void invalidate_local_base() { r11_has_local_base = false; }

  void emit_u32(std::uint32_t v) {
    const std::uint8_t b[4] = {
        static_cast<std::uint8_t>(v),
        static_cast<std::uint8_t>(v >> 8),
        static_cast<std::uint8_t>(v >> 16),
        static_cast<std::uint8_t>(v >> 24),
    };
    builder.emit_bytes(b, 4);
  }

  void emit_u64(std::uint64_t v) {
    emit_u32(static_cast<std::uint32_t>(v));
    emit_u32(static_cast<std::uint32_t>(v >> 32));
  }

  void ensure_local_base() {
    if (r11_has_local_base) {
      return;
    }
    constexpr auto off =
        static_cast<std::uint8_t>(offsetof(fireball_execution_context_native, local_base));
    static_assert(offsetof(fireball_execution_context_native, local_base) <= 127);
#if defined(_WIN32)
    const std::uint8_t code[4] = {0x4C, 0x8B, 0x59, off};
#else
    const std::uint8_t code[4] = {0x4C, 0x8B, 0x5F, off};
#endif
    builder.emit_bytes(code, 4);
    r11_has_local_base = true;
  }

  void emit_add_sp(std::int32_t delta) {
    if (delta == 0) {
      return;
    }
    if (delta >= -128 && delta <= 127) {
#if defined(_WIN32)
      const std::uint8_t code[4] = {0x49, 0x83, 0xC0,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(delta))};
#else
      const std::uint8_t code[4] = {0x48, 0x83, 0xC2,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(delta))};
#endif
      builder.emit_bytes(code, 4);
      return;
    }
#if defined(_WIN32)
    const std::uint8_t hdr[3] = {0x49, 0x81, 0xC0};
#else
    const std::uint8_t hdr[3] = {0x48, 0x81, 0xC2};
#endif
    builder.emit_bytes(hdr, 3);
    emit_u32(static_cast<std::uint32_t>(delta));
  }

  void emit_movsd_local(std::uint8_t xmm, std::uint32_t local_off, bool store) {
    ensure_local_base();
    const std::uint8_t op = store ? 0x11 : 0x10;
    if (local_off <= 127) {
      const std::uint8_t code[6] = {0xF2, 0x41, 0x0F, op,
                                    static_cast<std::uint8_t>(0x43 | (xmm << 3)),
                                    static_cast<std::uint8_t>(local_off)};
      builder.emit_bytes(code, 6);
    } else {
      const std::uint8_t hdr[5] = {0xF2, 0x41, 0x0F, op,
                                   static_cast<std::uint8_t>(0x83 | (xmm << 3))};
      builder.emit_bytes(hdr, 5);
      emit_u32(local_off);
    }
  }

  void emit_movsd_sp(std::uint8_t xmm, std::int32_t disp, bool store) {
    const std::uint8_t op = store ? 0x11 : 0x10;
#if defined(_WIN32)
    if (disp == 0) {
      const std::uint8_t code[5] = {0xF2, 0x41, 0x0F, op,
                                    static_cast<std::uint8_t>(0x00 | (xmm << 3))};
      builder.emit_bytes(code, 5);
    } else if (disp >= -128 && disp <= 127) {
      const std::uint8_t code[6] = {0xF2, 0x41, 0x0F, op,
                                    static_cast<std::uint8_t>(0x40 | (xmm << 3)),
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 6);
    } else {
      const std::uint8_t hdr[5] = {0xF2, 0x41, 0x0F, op,
                                   static_cast<std::uint8_t>(0x80 | (xmm << 3))};
      builder.emit_bytes(hdr, 5);
      emit_u32(static_cast<std::uint32_t>(disp));
    }
#else
    if (disp == 0) {
      const std::uint8_t code[4] = {0xF2, 0x0F, op, static_cast<std::uint8_t>(0x02 | (xmm << 3))};
      builder.emit_bytes(code, 4);
    } else if (disp >= -128 && disp <= 127) {
      const std::uint8_t code[5] = {0xF2, 0x0F, op, static_cast<std::uint8_t>(0x42 | (xmm << 3)),
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 5);
    } else {
      const std::uint8_t hdr[4] = {0xF2, 0x0F, op, static_cast<std::uint8_t>(0x82 | (xmm << 3))};
      builder.emit_bytes(hdr, 4);
      emit_u32(static_cast<std::uint32_t>(disp));
    }
#endif
  }

  void emit_sse2_sd_rr(std::uint8_t sse_op, std::uint8_t dst, std::uint8_t src) {
    const std::uint8_t code[4] = {0xF2, 0x0F, sse_op,
                                  static_cast<std::uint8_t>(0xC0 | (dst << 3) | src)};
    builder.emit_bytes(code, 4);
  }

  void emit_sse2_sd_local(std::uint8_t sse_op, std::uint8_t dst, std::uint32_t local_off) {
    ensure_local_base();
    if (local_off <= 127) {
      const std::uint8_t code[6] = {0xF2, 0x41, 0x0F, sse_op,
                                    static_cast<std::uint8_t>(0x43 | (dst << 3)),
                                    static_cast<std::uint8_t>(local_off)};
      builder.emit_bytes(code, 6);
    } else {
      const std::uint8_t hdr[5] = {0xF2, 0x41, 0x0F, sse_op,
                                   static_cast<std::uint8_t>(0x83 | (dst << 3))};
      builder.emit_bytes(hdr, 5);
      emit_u32(local_off);
    }
  }

  void emit_sse2_sd_sp(std::uint8_t sse_op, std::uint8_t dst, std::int32_t disp) {
#if defined(_WIN32)
    const std::uint8_t code[6] = {0xF2, 0x41, 0x0F, sse_op,
                                  static_cast<std::uint8_t>(0x40 | (dst << 3)),
                                  static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
    builder.emit_bytes(code, 6);
#else
    const std::uint8_t code[5] = {0xF2, 0x0F, sse_op,
                                  static_cast<std::uint8_t>(0x42 | (dst << 3)),
                                  static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
    builder.emit_bytes(code, 5);
#endif
  }

  std::uint8_t alloc_xmm() {
    for (std::uint8_t r = 0; r < kXmmCount; ++r) {
      if ((xmm_used_mask & (1u << r)) == 0) {
        xmm_used_mask |= static_cast<std::uint8_t>(1u << r);
        return r;
      }
    }
    flush();
    xmm_used_mask = 1u;
    return 0;
  }

  void free_xmm(std::uint8_t r) { xmm_used_mask &= static_cast<std::uint8_t>(~(1u << r)); }

  void spill_local_reads(std::uint32_t local_off, std::uint32_t write_bytes) {
    for (std::uint8_t i = 0; i < top; ++i) {
      if (stack[i].loc == rpn_loc::f64_local &&
          stack[i].offset < local_off + write_bytes &&
          local_off < stack[i].offset + 8) {
        if (xmm_used_mask == ((1u << kXmmCount) - 1u)) {
          flush();
          return;
        }
        const auto reg = alloc_xmm();
        emit_movsd_local(reg, stack[i].offset, false);
        stack[i] = {rpn_loc::xmm, reg, 0};
      } else if (stack[i].loc == rpn_loc::i32_local &&
                 stack[i].offset < local_off + write_bytes &&
                 local_off < stack[i].offset + 4) {
        flush();
        return;
      }
    }
  }

  void emit_mov_eax_local(std::uint32_t local_off) {
    ensure_local_base();
    if (local_off <= 127) {
      const std::uint8_t code[4] = {0x41, 0x8B, 0x43, static_cast<std::uint8_t>(local_off)};
      builder.emit_bytes(code, 4);
    } else {
      const std::uint8_t hdr[3] = {0x41, 0x8B, 0x83};
      builder.emit_bytes(hdr, 3);
      emit_u32(local_off);
    }
  }

  void emit_mov_r10d_local(std::uint32_t local_off) {
    ensure_local_base();
    if (local_off <= 127) {
      const std::uint8_t code[4] = {0x45, 0x8B, 0x53, static_cast<std::uint8_t>(local_off)};
      builder.emit_bytes(code, 4);
    } else {
      const std::uint8_t hdr[3] = {0x45, 0x8B, 0x93};
      builder.emit_bytes(hdr, 3);
      emit_u32(local_off);
    }
  }

  void emit_mov_sp_r10d(std::int32_t disp) {
#if defined(_WIN32)
    if (disp == 0) {
      const std::uint8_t code[3] = {0x45, 0x89, 0x10};
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t code[4] = {0x45, 0x89, 0x50,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 4);
    }
#else
    if (disp == 0) {
      const std::uint8_t code[3] = {0x44, 0x89, 0x12};
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t code[4] = {0x44, 0x89, 0x52,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 4);
    }
#endif
  }

  void emit_mov_sp_eax(std::int32_t disp) {
#if defined(_WIN32)
    if (disp == 0) {
      const std::uint8_t code[3] = {0x41, 0x89, 0x00};
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t code[4] = {0x41, 0x89, 0x40,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 4);
    }
#else
    if (disp == 0) {
      const std::uint8_t code[2] = {0x89, 0x02};
      builder.emit_bytes(code, 2);
    } else {
      const std::uint8_t code[3] = {0x89, 0x42,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 3);
    }
#endif
  }

  void emit_mov_sp_imm32(std::int32_t disp, std::uint32_t imm) {
#if defined(_WIN32)
    if (disp == 0) {
      const std::uint8_t hdr[3] = {0x41, 0xC7, 0x00};
      builder.emit_bytes(hdr, 3);
    } else {
      const std::uint8_t hdr[4] = {0x41, 0xC7, 0x40,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(hdr, 4);
    }
#else
    if (disp == 0) {
      const std::uint8_t hdr[2] = {0xC7, 0x02};
      builder.emit_bytes(hdr, 2);
    } else {
      const std::uint8_t hdr[3] = {0xC7, 0x42,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(hdr, 3);
    }
#endif
    emit_u32(imm);
  }

  void emit_mov_sp_r10(std::int32_t disp) {
#if defined(_WIN32)
    if (disp == 0) {
      const std::uint8_t code[3] = {0x4D, 0x89, 0x10};
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t code[4] = {0x4D, 0x89, 0x50,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 4);
    }
#else
    if (disp == 0) {
      const std::uint8_t code[3] = {0x4C, 0x89, 0x12};
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t code[4] = {0x4C, 0x89, 0x52,
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
      builder.emit_bytes(code, 4);
    }
#endif
  }

  void emit_mov_r10_imm64(std::uint64_t imm) {
    if (imm == 0) {
      const std::uint8_t code[3] = {0x45, 0x31, 0xD2}; // xor r10d, r10d
      builder.emit_bytes(code, 3);
    } else {
      const std::uint8_t hdr[2] = {0x49, 0xBA}; // mov r10, imm64
      builder.emit_bytes(hdr, 2);
      emit_u64(imm);
    }
  }

  void emit_load_f64_imm_to_xmm(std::uint8_t xmm, std::uint64_t bits) {
    if (bits == 0) {
      const std::uint8_t code[4] = {0x66, 0x0F, 0x57,
                                    static_cast<std::uint8_t>(0xC0 | (xmm << 3) | xmm)};
      builder.emit_bytes(code, 4);
    } else {
      emit_mov_r10_imm64(bits);
      const std::uint8_t movq[5] = {0x66, 0x49, 0x0F, 0x6E,
                                    static_cast<std::uint8_t>(0xC2 | (xmm << 3))};
      builder.emit_bytes(movq, 5);
    }
  }

  void emit_mov_eax_imm32(std::uint32_t imm) {
    if (imm == 0) {
      const std::uint8_t code[2] = {0x31, 0xC0};
      builder.emit_bytes(code, 2);
    } else {
      const std::uint8_t hdr[1] = {0xB8};
      builder.emit_bytes(hdr, 1);
      emit_u32(imm);
    }
  }

  void emit_mov_eax_local(std::uint32_t local_off, bool store) {
    ensure_local_base();
    const std::uint8_t op = store ? 0x89 : 0x8B;
    if (local_off <= 127) {
      const std::uint8_t code[4] = {0x41, op, 0x43, static_cast<std::uint8_t>(local_off)};
      builder.emit_bytes(code, 4);
    } else {
      const std::uint8_t hdr[3] = {0x41, op, 0x83};
      builder.emit_bytes(hdr, 3);
      emit_u32(local_off);
    }
  }

  void emit_mov_eax_sp(std::int32_t disp) {
#if defined(_WIN32)
    const std::uint8_t code[4] = {0x41, 0x8B, 0x40,
                                  static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
    builder.emit_bytes(code, 4);
#else
    const std::uint8_t code[3] = {0x8B, 0x42,
                                  static_cast<std::uint8_t>(static_cast<std::int8_t>(disp))};
    builder.emit_bytes(code, 3);
#endif
  }

  void flush() {
    if (top == 0) {
      return;
    }
    std::int32_t disp = 0;
    for (std::uint8_t i = 0; i < top; ++i) {
      const auto &s = stack[i];
      if (s.loc == rpn_loc::xmm) {
        emit_movsd_sp(s.reg, disp, true);
        disp += 8;
      } else if (s.loc == rpn_loc::f64_local) {
        emit_movsd_local(kScratchXmm, s.offset, false);
        emit_movsd_sp(kScratchXmm, disp, true);
        disp += 8;
      } else if (s.loc == rpn_loc::f64_imm || s.loc == rpn_loc::i64_imm) {
        emit_mov_r10_imm64(s.imm);
        emit_mov_sp_r10(disp);
        disp += 8;
      } else if (s.loc == rpn_loc::i32_local) {
        emit_mov_r10d_local(s.offset);
        emit_mov_sp_r10d(disp);
        disp += 4;
      } else if (s.loc == rpn_loc::gp_rax) {
        emit_mov_sp_eax(disp);
        disp += 4;
      } else {
        emit_mov_sp_imm32(disp, static_cast<std::uint32_t>(s.imm));
        disp += 4;
      }
    }
    emit_add_sp(disp);
    top = 0;
    xmm_used_mask = 0;
    gp_rax_live = false;
  }

  bool flush_for_branch() {
    if (top == 0) {
      return false;
    }
    const auto cond = stack[top - 1];
    if (cond.loc != rpn_loc::gp_rax && cond.loc != rpn_loc::i32_imm &&
        cond.loc != rpn_loc::i32_local) {
      flush();
      return false;
    }
    --top;
    if (cond.loc == rpn_loc::gp_rax) {
      gp_rax_live = false;
    }
    flush();
    if (cond.loc == rpn_loc::i32_imm) {
      const std::uint8_t b = 0xB8;
      builder.emit_bytes(&b, 1);
      emit_u32(static_cast<std::uint32_t>(cond.imm));
    } else if (cond.loc == rpn_loc::i32_local) {
      emit_mov_eax_local(cond.offset);
    }
    return true;
  }

  void push_f64_local(std::uint32_t offset) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::f64_local, 0, offset, 0};
  }

  void push_i32_local(std::uint32_t offset) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::i32_local, 0, offset, 0};
  }

  void push_i32_const(std::uint32_t imm) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::i32_imm, 0, 0, imm};
  }

  void push_f32_const(std::uint32_t bits) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::f32_imm, 0, 0, bits};
  }

  void push_i64_const(std::uint64_t imm) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::i64_imm, 0, 0, imm};
  }

  void push_f64_const(std::uint64_t bits) {
    if (top == kStackCap) {
      flush();
    }
    stack[top++] = {rpn_loc::f64_imm, 0, 0, bits};
  }

  void emit_f64_local_store(std::uint32_t offset, bool is_tee) {
    spill_local_reads(offset, 8);
    if (top > 0) {
      const auto &src = stack[top - 1];
      if (src.loc == rpn_loc::xmm) {
        emit_movsd_local(src.reg, offset, true);
        if (!is_tee) {
          free_xmm(src.reg);
          --top;
        }
        return;
      }
      if (src.loc == rpn_loc::f64_imm) {
        if (xmm_used_mask != ((1u << kXmmCount) - 1u) && is_tee) {
          const auto reg = alloc_xmm();
          emit_load_f64_imm_to_xmm(reg, src.imm);
          emit_movsd_local(reg, offset, true);
          stack[top - 1] = {rpn_loc::xmm, reg, 0, 0};
          return;
        }
        emit_load_f64_imm_to_xmm(kScratchXmm, src.imm);
        emit_movsd_local(kScratchXmm, offset, true);
        if (!is_tee) {
          --top;
        }
        return;
      }
      if (xmm_used_mask != ((1u << kXmmCount) - 1u)) {
        const auto reg = alloc_xmm();
        emit_movsd_local(reg, src.offset, false);
        emit_movsd_local(reg, offset, true);
        if (is_tee) {
          stack[top - 1] = {rpn_loc::xmm, reg, 0, 0};
        } else {
          free_xmm(reg);
          --top;
        }
        return;
      }
      emit_movsd_local(kScratchXmm, src.offset, false);
      emit_movsd_local(kScratchXmm, offset, true);
      if (!is_tee) {
        --top;
      }
      return;
    }
    emit_movsd_sp(kScratchXmm, -8, false);
    emit_movsd_local(kScratchXmm, offset, true);
    if (!is_tee) {
      emit_add_sp(-8);
    }
  }

  void emit_f64_binop(std::uint8_t sse_op) {
    if (xmm_used_mask == ((1u << kXmmCount) - 1u) &&
        (top < 2 || stack[top - 2].loc != rpn_loc::xmm)) {
      flush();
    }
    bool rhs_in_mem = false;
    rpn_slot rhs{};
    if (top > 0) {
      rhs = stack[--top];
    } else {
      rhs_in_mem = true;
    }
    auto apply_rhs = [&](std::uint8_t dst) {
      if (rhs.loc == rpn_loc::xmm) {
        emit_sse2_sd_rr(sse_op, dst, rhs.reg);
        free_xmm(rhs.reg);
      } else if (rhs.loc == rpn_loc::f64_imm) {
        emit_load_f64_imm_to_xmm(kScratchXmm, rhs.imm);
        emit_sse2_sd_rr(sse_op, dst, kScratchXmm);
      } else {
        emit_sse2_sd_local(sse_op, dst, rhs.offset);
      }
    };
    std::uint8_t dst = 0;
    if (top > 0) {
      const auto lhs = stack[--top];
      if (lhs.loc == rpn_loc::xmm) {
        dst = lhs.reg;
      } else if (lhs.loc == rpn_loc::f64_imm) {
        dst = alloc_xmm();
        emit_load_f64_imm_to_xmm(dst, lhs.imm);
      } else {
        dst = alloc_xmm();
        emit_movsd_local(dst, lhs.offset, false);
      }
      apply_rhs(dst);
    } else if (!rhs_in_mem) {
      dst = alloc_xmm();
      emit_movsd_sp(dst, -8, false);
      emit_add_sp(-8);
      apply_rhs(dst);
    } else {
      dst = alloc_xmm();
      emit_movsd_sp(dst, -16, false);
      emit_sse2_sd_sp(sse_op, dst, -8);
      emit_add_sp(-16);
    }
    stack[top++] = {rpn_loc::xmm, dst, 0, 0};
  }

  void emit_f64_sqrt() {
    if (top == 0) {
      const auto dst = alloc_xmm();
      emit_movsd_sp(dst, -8, false);
      emit_add_sp(-8);
      emit_sse2_sd_rr(0x51, dst, dst);
      stack[top++] = {rpn_loc::xmm, dst, 0, 0};
      return;
    }
    auto &slot = stack[top - 1];
    if (slot.loc == rpn_loc::xmm) {
      emit_sse2_sd_rr(0x51, slot.reg, slot.reg);
      return;
    }
    if (xmm_used_mask == ((1u << kXmmCount) - 1u)) {
      flush();
      const auto dst = alloc_xmm();
      emit_movsd_sp(dst, -8, false);
      emit_add_sp(-8);
      emit_sse2_sd_rr(0x51, dst, dst);
      stack[top++] = {rpn_loc::xmm, dst, 0, 0};
      return;
    }
    const auto dst = alloc_xmm();
    if (slot.loc == rpn_loc::f64_imm) {
      emit_load_f64_imm_to_xmm(dst, slot.imm);
    } else {
      emit_movsd_local(dst, slot.offset, false);
    }
    emit_sse2_sd_rr(0x51, dst, dst);
    slot = {rpn_loc::xmm, dst, 0, 0};
  }

  bool try_drop(std::uint8_t width) {
    if (top == 0) {
      return false;
    }
    const auto &slot = stack[top - 1];
    const std::uint8_t slot_width =
        (slot.loc == rpn_loc::xmm || slot.loc == rpn_loc::f64_local ||
         slot.loc == rpn_loc::f64_imm || slot.loc == rpn_loc::i64_imm)
            ? 2
            : 1;
    if (slot_width != width) {
      return false;
    }
    if (slot.loc == rpn_loc::xmm) {
      free_xmm(slot.reg);
    } else if (slot.loc == rpn_loc::gp_rax) {
      gp_rax_live = false;
    }
    --top;
    return true;
  }

  static std::uint64_t i32_to_f64_bits(std::uint32_t imm, bool is_signed) {
    std::uint64_t sign = 0;
    std::uint32_t mag = imm;
    if (is_signed && (imm & 0x8000'0000u) != 0) {
      sign = 0x8000'0000'0000'0000ull;
      mag = 0u - imm;
    }
    if (mag == 0) {
      return 0;
    }
    const unsigned msb = 31u - static_cast<unsigned>(std::countl_zero(mag));
    const std::uint64_t exp = static_cast<std::uint64_t>(1023u + msb) << 52;
    const std::uint64_t frac =
        (static_cast<std::uint64_t>(mag) << (52u - msb)) & 0x000F'FFFF'FFFF'FFFFull;
    return sign | exp | frac;
  }

  void emit_f64_convert_i32(bool is_signed) {
    if (top > 0 && stack[top - 1].loc == rpn_loc::i32_imm) {
      const auto imm = static_cast<std::uint32_t>(stack[--top].imm);
      push_f64_const(i32_to_f64_bits(imm, is_signed));
      return;
    }
    if (xmm_used_mask == ((1u << kXmmCount) - 1u)) {
      flush();
    }
    if (top > 0) {
      const auto src = stack[--top];
      if (src.loc == rpn_loc::gp_rax) {
        gp_rax_live = false;
        if (is_signed) {
          const std::uint8_t cdqe[2] = {0x48, 0x98};
          builder.emit_bytes(cdqe, 2);
        } else {
          const std::uint8_t zext[2] = {0x89, 0xC0}; // mov eax, eax
          builder.emit_bytes(zext, 2);
        }
      } else {
        if (gp_rax_live) {
          stack[top++] = src;
          flush();
          return emit_f64_convert_i32(is_signed);
        }
        ensure_local_base();
        if (src.offset <= 127) {
          const std::uint8_t code[4] = {
              static_cast<std::uint8_t>(is_signed ? 0x49 : 0x41),
              static_cast<std::uint8_t>(is_signed ? 0x63 : 0x8B), 0x43,
              static_cast<std::uint8_t>(src.offset)};
          builder.emit_bytes(code, 4);
        } else {
          const std::uint8_t hdr[3] = {
              static_cast<std::uint8_t>(is_signed ? 0x49 : 0x41),
              static_cast<std::uint8_t>(is_signed ? 0x63 : 0x8B), 0x83};
          builder.emit_bytes(hdr, 3);
          emit_u32(src.offset);
        }
      }
    } else {
      if (gp_rax_live) {
        flush();
      }
#if defined(_WIN32)
      const std::uint8_t code[4] = {static_cast<std::uint8_t>(is_signed ? 0x49 : 0x41),
                                    static_cast<std::uint8_t>(is_signed ? 0x63 : 0x8B), 0x40, 0xFC};
      builder.emit_bytes(code, 4);
#else
      if (is_signed) {
        const std::uint8_t code[4] = {0x48, 0x63, 0x42, 0xFC};
        builder.emit_bytes(code, 4);
      } else {
        const std::uint8_t code[3] = {0x8B, 0x42, 0xFC};
        builder.emit_bytes(code, 3);
      }
#endif
      emit_add_sp(-4);
    }
    const auto dst = alloc_xmm();
    const std::uint8_t cvt[5] = {0xF2, 0x48, 0x0F, 0x2A,
                                 static_cast<std::uint8_t>(0xC0 | (dst << 3))};
    builder.emit_bytes(cvt, 5);
    stack[top++] = {rpn_loc::xmm, dst, 0, 0};
  }

  void emit_ucomisd_rr(std::uint8_t a, std::uint8_t b) {
    const std::uint8_t code[4] = {0x66, 0x0F, 0x2E, static_cast<std::uint8_t>(0xC0 | (a << 3) | b)};
    builder.emit_bytes(code, 4);
  }

  void emit_ucomisd_local(std::uint8_t a, std::uint32_t off) {
    ensure_local_base();
    if (off <= 127) {
      const std::uint8_t code[6] = {0x66, 0x41, 0x0F, 0x2E,
                                    static_cast<std::uint8_t>(0x43 | (a << 3)),
                                    static_cast<std::uint8_t>(off)};
      builder.emit_bytes(code, 6);
    } else {
      const std::uint8_t hdr[5] = {0x66, 0x41, 0x0F, 0x2E,
                                   static_cast<std::uint8_t>(0x83 | (a << 3))};
      builder.emit_bytes(hdr, 5);
      emit_u32(off);
    }
  }

  void emit_f64_cmp(std::uint8_t opcode) {
    if (gp_rax_live || top < 2) {
      flush();
    }
    const bool swapped = (opcode == kF64Lt || opcode == kF64Le);
    if (top >= 2) {
      const auto rhs = stack[--top];
      const auto lhs = stack[--top];
      auto load_to = [&](const rpn_slot &s, std::uint8_t scratch) -> std::uint8_t {
        if (s.loc == rpn_loc::xmm) {
          return s.reg;
        }
        if (s.loc == rpn_loc::f64_imm) {
          emit_load_f64_imm_to_xmm(scratch, s.imm);
          return scratch;
        }
        emit_movsd_local(scratch, s.offset, false);
        return scratch;
      };
      const auto &first = swapped ? rhs : lhs;
      const auto &second = swapped ? lhs : rhs;
      const auto freg = load_to(first, kScratchXmm);
      if (second.loc == rpn_loc::xmm) {
        emit_ucomisd_rr(freg, second.reg);
      } else if (second.loc == rpn_loc::f64_imm) {
        const std::uint8_t sscratch = (freg == kScratchXmm) ? alloc_xmm() : kScratchXmm;
        emit_load_f64_imm_to_xmm(sscratch, second.imm);
        emit_ucomisd_rr(freg, sscratch);
        if (sscratch != kScratchXmm) {
          free_xmm(sscratch);
        }
      } else {
        emit_ucomisd_local(freg, second.offset);
      }
      if (lhs.loc == rpn_loc::xmm) {
        free_xmm(lhs.reg);
      }
      if (rhs.loc == rpn_loc::xmm) {
        free_xmm(rhs.reg);
      }
    } else {
      emit_movsd_sp(kScratchXmm, swapped ? -8 : -16, false);
      const std::int32_t other_disp = swapped ? -16 : -8;
#if defined(_WIN32)
      const std::uint8_t ucom[6] = {0x66, 0x41, 0x0F, 0x2E, 0x40 | (kScratchXmm << 3),
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(other_disp))};
      builder.emit_bytes(ucom, 6);
#else
      const std::uint8_t ucom[5] = {0x66, 0x0F, 0x2E, 0x42 | (kScratchXmm << 3),
                                    static_cast<std::uint8_t>(static_cast<std::int8_t>(other_disp))};
      builder.emit_bytes(ucom, 5);
#endif
      emit_add_sp(-16);
    }
    if (opcode == kF64Eq) {
      const std::uint8_t c[13] = {0x0F, 0x94, 0xC0, 0x41, 0x0F, 0x9B, 0xC2,
                                  0x44, 0x20, 0xD0, 0x0F, 0xB6, 0xC0};
      builder.emit_bytes(c, 13);
    } else if (opcode == kF64Ne) {
      const std::uint8_t c[13] = {0x0F, 0x95, 0xC0, 0x41, 0x0F, 0x9A, 0xC2,
                                  0x44, 0x08, 0xD0, 0x0F, 0xB6, 0xC0};
      builder.emit_bytes(c, 13);
    } else {
      const std::uint8_t cc = (opcode == kF64Lt || opcode == kF64Gt) ? 0x97 : 0x93;
      const std::uint8_t c[6] = {0x0F, cc, 0xC0, 0x0F, 0xB6, 0xC0};
      builder.emit_bytes(c, 6);
    }
    gp_rax_live = true;
    stack[top++] = {rpn_loc::gp_rax, 0, 0, 0};
  }

  void emit_i32_local_store(std::uint32_t offset, bool is_tee) {
    spill_local_reads(offset, 4);
    if (top > 0) {
      const auto &src = stack[top - 1];
      if (src.loc == rpn_loc::gp_rax) {
        emit_mov_eax_local(offset, true);
        if (!is_tee) {
          gp_rax_live = false;
          --top;
        }
        return;
      }
      if (src.loc == rpn_loc::i32_imm) {
        ensure_local_base();
        if (offset <= 127) {
          const std::uint8_t hdr[4] = {0x41, 0xC7, 0x43, static_cast<std::uint8_t>(offset)};
          builder.emit_bytes(hdr, 4);
        } else {
          const std::uint8_t hdr[3] = {0x41, 0xC7, 0x83};
          builder.emit_bytes(hdr, 3);
          emit_u32(offset);
        }
        emit_u32(static_cast<std::uint32_t>(src.imm));
        if (!is_tee) {
          --top;
        }
        return;
      }
      // src.loc == rpn_loc::i32_local
      emit_mov_r10d_local(src.offset);
      ensure_local_base();
      if (offset <= 127) {
        const std::uint8_t code[4] = {0x45, 0x89, 0x53, static_cast<std::uint8_t>(offset)};
        builder.emit_bytes(code, 4);
      } else {
        const std::uint8_t hdr[3] = {0x45, 0x89, 0x93};
        builder.emit_bytes(hdr, 3);
        emit_u32(offset);
      }
      if (!is_tee) {
        --top;
      }
      return;
    }
    if (gp_rax_live) {
      flush();
    }
    emit_mov_eax_sp(-4);
    emit_mov_eax_local(offset, true);
    if (!is_tee) {
      emit_add_sp(-4);
    }
  }

  void emit_i32_binop(std::uint8_t opcode) {
    if (top >= 2 && stack[top - 1].loc == rpn_loc::i32_imm &&
        stack[top - 2].loc == rpn_loc::i32_imm) {
      const auto b = static_cast<std::uint32_t>(stack[--top].imm);
      const auto a = static_cast<std::uint32_t>(stack[--top].imm);
      const std::uint32_t r = opcode == kI32Add   ? a + b
                              : opcode == kI32Sub ? a - b
                              : opcode == kI32Mul ? a * b
                              : opcode == kI32And ? a & b
                              : opcode == kI32Or  ? a | b
                                                  : a ^ b;
      push_i32_const(r);
      return;
    }
    if (gp_rax_live &&
        !((top >= 1 && stack[top - 1].loc == rpn_loc::gp_rax) ||
          (top >= 2 && stack[top - 2].loc == rpn_loc::gp_rax))) {
      flush();
    }
    bool rhs_in_mem = false;
    rpn_slot rhs{};
    if (top > 0) {
      rhs = stack[--top];
    } else {
      rhs_in_mem = true;
    }
    if (!rhs_in_mem && rhs.loc == rpn_loc::gp_rax) {
      const std::uint8_t save[3] = {0x41, 0x89, 0xC2}; // mov r10d, eax
      builder.emit_bytes(save, 3);
      gp_rax_live = false;
    }
    if (top > 0) {
      const auto lhs = stack[--top];
      if (lhs.loc == rpn_loc::gp_rax) {
        gp_rax_live = false;
      } else if (lhs.loc == rpn_loc::i32_imm) {
        emit_mov_eax_imm32(static_cast<std::uint32_t>(lhs.imm));
      } else {
        emit_mov_eax_local(lhs.offset, false);
      }
    } else if (!rhs_in_mem) {
      emit_mov_eax_sp(-4);
      emit_add_sp(-4);
    } else {
      emit_mov_eax_sp(-8);
      emit_add_sp(-8);
    }
    auto emit_alu_imm = [&](std::uint8_t ext, std::uint8_t alu_op, std::uint32_t imm) {
      const auto simm = static_cast<std::int32_t>(imm);
      if (opcode == kI32Mul) {
        if (simm >= -128 && simm <= 127) {
          const std::uint8_t code[3] = {0x6B, 0xC0, static_cast<std::uint8_t>(static_cast<std::int8_t>(simm))};
          builder.emit_bytes(code, 3);
        } else {
          const std::uint8_t hdr[2] = {0x69, 0xC0};
          builder.emit_bytes(hdr, 2);
          emit_u32(imm);
        }
        return;
      }
      if (simm >= -128 && simm <= 127) {
        const std::uint8_t code[3] = {0x83, static_cast<std::uint8_t>(0xC0 | (ext << 3)),
                                      static_cast<std::uint8_t>(static_cast<std::int8_t>(simm))};
        builder.emit_bytes(code, 3);
      } else {
        const std::uint8_t hdr[1] = {static_cast<std::uint8_t>(alu_op + 4)}; // op eax, imm32
        builder.emit_bytes(hdr, 1);
        emit_u32(imm);
      }
    };
    const std::uint8_t ext = opcode == kI32Add   ? 0
                             : opcode == kI32Or  ? 1
                             : opcode == kI32And ? 4
                             : opcode == kI32Sub ? 5
                                                 : 6; // xor
    const std::uint8_t alu_op = opcode == kI32Add   ? 0x01
                                : opcode == kI32Or  ? 0x09
                                : opcode == kI32And ? 0x21
                                : opcode == kI32Sub ? 0x29
                                                    : 0x31;
    if (rhs_in_mem) {
      // rhs was at [sp + 4] before emit_add_sp(-8), so it is now at [sp + 4]
      if (opcode == kI32Mul) {
#if defined(_WIN32)
        const std::uint8_t code[5] = {0x41, 0x0F, 0xAF, 0x40, 0x04};
        builder.emit_bytes(code, 5);
#else
        const std::uint8_t code[4] = {0x0F, 0xAF, 0x42, 0x04};
        builder.emit_bytes(code, 4);
#endif
      } else {
#if defined(_WIN32)
        const std::uint8_t code[4] = {0x41, static_cast<std::uint8_t>(alu_op + 2), 0x40, 0x04};
        builder.emit_bytes(code, 4);
#else
        const std::uint8_t code[3] = {static_cast<std::uint8_t>(alu_op + 2), 0x42, 0x04};
        builder.emit_bytes(code, 3);
#endif
      }
    } else if (rhs.loc == rpn_loc::gp_rax) {
      if (opcode == kI32Mul) {
        const std::uint8_t code[4] = {0x41, 0x0F, 0xAF, 0xC2};
        builder.emit_bytes(code, 4);
      } else {
        const std::uint8_t code[3] = {0x44, alu_op, 0xD0}; // op eax, r10d
        builder.emit_bytes(code, 3);
      }
    } else if (rhs.loc == rpn_loc::i32_imm) {
      emit_alu_imm(ext, alu_op, static_cast<std::uint32_t>(rhs.imm));
    } else {
      ensure_local_base();
      if (opcode == kI32Mul) {
        if (rhs.offset <= 127) {
          const std::uint8_t code[5] = {0x41, 0x0F, 0xAF, 0x43, static_cast<std::uint8_t>(rhs.offset)};
          builder.emit_bytes(code, 5);
        } else {
          const std::uint8_t hdr[4] = {0x41, 0x0F, 0xAF, 0x83};
          builder.emit_bytes(hdr, 4);
          emit_u32(rhs.offset);
        }
      } else {
        if (rhs.offset <= 127) {
          const std::uint8_t code[4] = {0x41, static_cast<std::uint8_t>(alu_op + 2), 0x43,
                                        static_cast<std::uint8_t>(rhs.offset)};
          builder.emit_bytes(code, 4);
        } else {
          const std::uint8_t hdr[3] = {0x41, static_cast<std::uint8_t>(alu_op + 2), 0x83};
          builder.emit_bytes(hdr, 3);
          emit_u32(rhs.offset);
        }
      }
    }
    gp_rax_live = true;
    stack[top++] = {rpn_loc::gp_rax, 0, 0, 0};
  }

  void emit_i32_eqz() {
    if (top > 0 && stack[top - 1].loc == rpn_loc::i32_imm) {
      stack[top - 1].imm = (static_cast<std::uint32_t>(stack[top - 1].imm) == 0) ? 1u : 0u;
      return;
    }
    if (gp_rax_live && (top == 0 || stack[top - 1].loc != rpn_loc::gp_rax)) {
      flush();
    }
    if (top > 0) {
      const auto src = stack[--top];
      if (src.loc == rpn_loc::gp_rax) {
        gp_rax_live = false;
      } else {
        emit_mov_eax_local(src.offset, false);
      }
    } else {
      emit_mov_eax_sp(-4);
      emit_add_sp(-4);
    }
    const std::uint8_t code[8] = {0x85, 0xC0, 0x0F, 0x94, 0xC0, 0x0F, 0xB6, 0xC0};
    builder.emit_bytes(code, 8);
    gp_rax_live = true;
    stack[top++] = {rpn_loc::gp_rax, 0, 0, 0};
  }

  void emit_i32_cmp(std::uint8_t opcode) {
    if (top >= 2 && stack[top - 1].loc == rpn_loc::i32_imm &&
        stack[top - 2].loc == rpn_loc::i32_imm) {
      const auto b = static_cast<std::uint32_t>(stack[--top].imm);
      const auto a = static_cast<std::uint32_t>(stack[--top].imm);
      const auto sa = static_cast<std::int32_t>(a);
      const auto sb = static_cast<std::int32_t>(b);
      bool r = false;
      switch (opcode) {
      case kI32Eq: r = (a == b); break;
      case kI32Ne: r = (a != b); break;
      case kI32LtS: r = (sa < sb); break;
      case kI32LtU: r = (a < b); break;
      case kI32GtS: r = (sa > sb); break;
      case kI32GtU: r = (a > b); break;
      case kI32LeS: r = (sa <= sb); break;
      case kI32LeU: r = (a <= b); break;
      case kI32GeS: r = (sa >= sb); break;
      case kI32GeU: r = (a >= b); break;
      }
      push_i32_const(r ? 1u : 0u);
      return;
    }
    if (gp_rax_live &&
        !((top >= 1 && stack[top - 1].loc == rpn_loc::gp_rax) ||
          (top >= 2 && stack[top - 2].loc == rpn_loc::gp_rax))) {
      flush();
    }
    bool rhs_in_mem = false;
    rpn_slot rhs{};
    if (top > 0) {
      rhs = stack[--top];
    } else {
      rhs_in_mem = true;
    }
    if (!rhs_in_mem && rhs.loc == rpn_loc::gp_rax) {
      const std::uint8_t save[3] = {0x41, 0x89, 0xC2}; // mov r10d, eax
      builder.emit_bytes(save, 3);
      gp_rax_live = false;
    }
    if (top > 0) {
      const auto lhs = stack[--top];
      if (lhs.loc == rpn_loc::gp_rax) {
        gp_rax_live = false;
      } else if (lhs.loc == rpn_loc::i32_imm) {
        emit_mov_eax_imm32(static_cast<std::uint32_t>(lhs.imm));
      } else {
        emit_mov_eax_local(lhs.offset, false);
      }
    } else if (!rhs_in_mem) {
      emit_mov_eax_sp(-4);
      emit_add_sp(-4);
    } else {
      emit_mov_eax_sp(-8);
      emit_add_sp(-8);
    }
    if (rhs_in_mem) {
#if defined(_WIN32)
      const std::uint8_t code[4] = {0x41, 0x3B, 0x40, 0x04};
      builder.emit_bytes(code, 4);
#else
      const std::uint8_t code[3] = {0x3B, 0x42, 0x04};
      builder.emit_bytes(code, 3);
#endif
    } else if (rhs.loc == rpn_loc::gp_rax) {
      const std::uint8_t code[3] = {0x44, 0x39, 0xD0}; // cmp eax, r10d
      builder.emit_bytes(code, 3);
    } else if (rhs.loc == rpn_loc::i32_imm) {
      const auto simm = static_cast<std::int32_t>(static_cast<std::uint32_t>(rhs.imm));
      if (simm >= -128 && simm <= 127) {
        const std::uint8_t code[3] = {0x83, 0xF8, static_cast<std::uint8_t>(static_cast<std::int8_t>(simm))};
        builder.emit_bytes(code, 3);
      } else {
        const std::uint8_t hdr[1] = {0x3D};
        builder.emit_bytes(hdr, 1);
        emit_u32(static_cast<std::uint32_t>(rhs.imm));
      }
    } else {
      ensure_local_base();
      if (rhs.offset <= 127) {
        const std::uint8_t code[4] = {0x41, 0x3B, 0x43, static_cast<std::uint8_t>(rhs.offset)};
        builder.emit_bytes(code, 4);
      } else {
        const std::uint8_t hdr[3] = {0x41, 0x3B, 0x83};
        builder.emit_bytes(hdr, 3);
        emit_u32(rhs.offset);
      }
    }
    const std::uint8_t cc = opcode == kI32Eq    ? 0x94
                            : opcode == kI32Ne  ? 0x95
                            : opcode == kI32LtS ? 0x9C
                            : opcode == kI32LtU ? 0x92
                            : opcode == kI32GtS ? 0x9F
                            : opcode == kI32GtU ? 0x97
                            : opcode == kI32LeS ? 0x9E
                            : opcode == kI32LeU ? 0x96
                            : opcode == kI32GeS ? 0x9D
                                                : 0x93;
    const std::uint8_t setcc[6] = {0x0F, cc, 0xC0, 0x0F, 0xB6, 0xC0};
    builder.emit_bytes(setcc, 6);
    gp_rax_live = true;
    stack[top++] = {rpn_loc::gp_rax, 0, 0, 0};
  }

  void emit_i32_shift(std::uint8_t opcode) {
    if (top >= 2 && stack[top - 1].loc == rpn_loc::i32_imm &&
        stack[top - 2].loc == rpn_loc::i32_imm) {
      const auto b = static_cast<std::uint32_t>(stack[--top].imm) & 31u;
      const auto a = static_cast<std::uint32_t>(stack[--top].imm);
      const std::uint32_t r = opcode == kI32Shl    ? (a << b)
                              : opcode == kI32ShrS ? static_cast<std::uint32_t>(
                                                         static_cast<std::int32_t>(a) >> b)
                                                   : (a >> b);
      push_i32_const(r);
      return;
    }
    if (gp_rax_live &&
        !((top >= 1 && stack[top - 1].loc == rpn_loc::gp_rax) ||
          (top >= 2 && stack[top - 2].loc == rpn_loc::gp_rax))) {
      flush();
    }
    bool rhs_in_mem = false;
    rpn_slot rhs{};
    if (top > 0) {
      rhs = stack[--top];
    } else {
      rhs_in_mem = true;
    }
    if (!rhs_in_mem && rhs.loc == rpn_loc::gp_rax) {
      const std::uint8_t save[3] = {0x41, 0x89, 0xC2}; // mov r10d, eax
      builder.emit_bytes(save, 3);
      gp_rax_live = false;
    }
    if (top > 0) {
      const auto lhs = stack[--top];
      if (lhs.loc == rpn_loc::gp_rax) {
        gp_rax_live = false;
      } else if (lhs.loc == rpn_loc::i32_imm) {
        emit_mov_eax_imm32(static_cast<std::uint32_t>(lhs.imm));
      } else {
        emit_mov_eax_local(lhs.offset, false);
      }
    } else if (!rhs_in_mem) {
      emit_mov_eax_sp(-4);
      emit_add_sp(-4);
    } else {
      emit_mov_eax_sp(-8);
      emit_add_sp(-8);
    }
    const std::uint8_t ext = opcode == kI32Shl ? 4 : opcode == kI32ShrU ? 5 : 7;
    if (!rhs_in_mem && rhs.loc == rpn_loc::i32_imm) {
      const auto amt = static_cast<std::uint8_t>(rhs.imm & 31u);
      if (amt != 0) {
        const std::uint8_t code[3] = {0xC1, static_cast<std::uint8_t>(0xC0 | (ext << 3)), amt};
        builder.emit_bytes(code, 3);
      }
    } else if (!rhs_in_mem && rhs.loc == rpn_loc::gp_rax) {
      const std::uint8_t code[8] = {
          0x49, 0x87, 0xCA,                                       // xchg rcx, r10
          0xD3, static_cast<std::uint8_t>(0xC0 | (ext << 3)),     // shl/shr/sar eax, cl
          0x4C, 0x89, 0xD1,                                       // mov rcx, r10
      };
      builder.emit_bytes(code, 8);
    } else {
      const std::uint8_t save_rcx[3] = {0x49, 0x89, 0xCA}; // mov r10, rcx
      builder.emit_bytes(save_rcx, 3);
      if (rhs_in_mem) {
#if defined(_WIN32)
        const std::uint8_t ld[4] = {0x41, 0x8B, 0x48, 0x04};
        builder.emit_bytes(ld, 4);
#else
        const std::uint8_t ld[3] = {0x8B, 0x4A, 0x04};
        builder.emit_bytes(ld, 3);
#endif
      } else {
        ensure_local_base();
        if (rhs.offset <= 127) {
          const std::uint8_t ld[4] = {0x41, 0x8B, 0x4B, static_cast<std::uint8_t>(rhs.offset)};
          builder.emit_bytes(ld, 4);
        } else {
          const std::uint8_t hdr[3] = {0x41, 0x8B, 0x8B};
          builder.emit_bytes(hdr, 3);
          emit_u32(rhs.offset);
        }
      }
      const std::uint8_t tail[5] = {
          0xD3, static_cast<std::uint8_t>(0xC0 | (ext << 3)), // shl/shr/sar eax, cl
          0x4C, 0x89, 0xD1,                                   // mov rcx, r10
      };
      builder.emit_bytes(tail, 5);
    }
    gp_rax_live = true;
    stack[top++] = {rpn_loc::gp_rax, 0, 0, 0};
  }

  void emit_f64_sign_op(bool is_neg) {
    if (top > 0 && stack[top - 1].loc == rpn_loc::f64_imm) {
      if (is_neg) {
        stack[top - 1].imm ^= (1ULL << 63);
      } else {
        stack[top - 1].imm &= ~(1ULL << 63);
      }
      return;
    }
    flush();
#if defined(_WIN32)
    const std::uint8_t code[5] = {0x41, 0x80, static_cast<std::uint8_t>(is_neg ? 0x70 : 0x60),
                                  0xFF, static_cast<std::uint8_t>(is_neg ? 0x80 : 0x7F)};
    builder.emit_bytes(code, 5);
#else
    const std::uint8_t code[4] = {0x80, static_cast<std::uint8_t>(is_neg ? 0x72 : 0x62), 0xFF,
                                  static_cast<std::uint8_t>(is_neg ? 0x80 : 0x7F)};
    builder.emit_bytes(code, 4);
#endif
  }
};

stencil_view get_stencil(asm_generated::stencil_range range) { return generated_stencil(range); }

void local_layout_entry(const frame_word_offset_t *offsets, const std::uint8_t *types,
                        [[maybe_unused]] local_count_t count,
                        [[maybe_unused]] local_count_t total_words, int index,
                        code_offset_t &offset_bytes, operand_words_t &width, std::uint8_t &type) {
  // The loader fixes the local indexes, the value types and the frame layout before compilation.
  assert(index >= 0 && static_cast<std::uint32_t>(index) < count);
  assert(offsets != nullptr && types != nullptr);
  const auto offset = offsets[index];
  const auto local_type = types[index];
  [[maybe_unused]] const bool narrow = local_type == kWasmI32 || local_type == kWasmF32;
  const bool wide = local_type == kWasmI64 || local_type == kWasmF64;
  const auto size = wide ? 2u : 1u;
  assert(narrow || wide);
  assert(offset + size <= total_words);
  offset_bytes = static_cast<std::uint32_t>(offset) * 4;
  width = size;
  type = local_type;
}

/** @brief 局所の disp8 の範囲（127 byte）を越える位置の、disp32 の stencil を返す。 */
stencil_view local_stencil_disp32(int operation, std::uint8_t type) {
  switch (operation) {
  case kLocalGet:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_get_i32_d32);
    case kWasmI64:
      return get_stencil(asm_generated::local_get_i64_d32);
    case kWasmF32:
      return get_stencil(asm_generated::local_get_f32_d32);
    case kWasmF64:
      return get_stencil(asm_generated::local_get_f64_d32);
    default:
      std::unreachable();
    }
  case kLocalSet:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_set_i32_d32);
    case kWasmI64:
      return get_stencil(asm_generated::local_set_i64_d32);
    case kWasmF32:
      return get_stencil(asm_generated::local_set_f32_d32);
    case kWasmF64:
      return get_stencil(asm_generated::local_set_f64_d32);
    default:
      std::unreachable();
    }
  case kLocalTee:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_tee_i32_d32);
    case kWasmI64:
      return get_stencil(asm_generated::local_tee_i64_d32);
    case kWasmF32:
      return get_stencil(asm_generated::local_tee_f32_d32);
    case kWasmF64:
      return get_stencil(asm_generated::local_tee_f64_d32);
    default:
      std::unreachable();
    }
  default:
    std::unreachable();
  }
}

stencil_view local_stencil(int operation, std::uint8_t type) {
  switch (operation) {
  case kLocalGet:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_get_i32);
    case kWasmI64:
      return get_stencil(asm_generated::local_get_i64);
    case kWasmF32:
      return get_stencil(asm_generated::local_get_f32);
    case kWasmF64:
      return get_stencil(asm_generated::local_get_f64);
    default:
      std::unreachable();
    }
  case kLocalSet:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_set_i32);
    case kWasmI64:
      return get_stencil(asm_generated::local_set_i64);
    case kWasmF32:
      return get_stencil(asm_generated::local_set_f32);
    case kWasmF64:
      return get_stencil(asm_generated::local_set_f64);
    default:
      std::unreachable();
    }
  case kLocalTee:
    switch (type) {
    case kWasmI32:
      return get_stencil(asm_generated::local_tee_i32);
    case kWasmI64:
      return get_stencil(asm_generated::local_tee_i64);
    case kWasmF32:
      return get_stencil(asm_generated::local_tee_f32);
    case kWasmF64:
      return get_stencil(asm_generated::local_tee_f64);
    default:
      std::unreachable();
    }
  default:
    std::unreachable();
  }
}


bool emit_runtime_api(trace_builder &builder, stack_model &stack, int op, code_ip_t source_ip,
                      const std::uint64_t *immediates, const std::uint8_t *immediate_widths,
                      std::uint8_t immediate_count, annotation_offset_t interpreter_rel_after,
                      std::uint8_t global_width);
std::uint8_t global_value_width(int op, std::uint64_t operand,
                                const fireball::jit_byte_view &global_widths) {
  if (op != kGlobalGet && op != kGlobalSet) {
    return 0;
  }
  assert(operand < global_widths.bytes);
  const auto width = global_widths.data[operand];
  assert(width == 1 || width == 2);
  return width;
}

int finish_trace(trace_builder &builder, stack_model &stack, fireball::jit_compile_result *result) {
  if (result == nullptr || !builder.finish(*result)) {
    return 0;
  }
  result->max_stack_words = stack.max_words;
  return 1;
}

bool runtime_api_slot(int op, std::uint8_t &slot) {
  const bool fc_prefix = (op & 0xFF00) == 0xFC00;
  const auto opcode = static_cast<std::uint32_t>(fc_prefix ? op & 0xFF : op);
  return fb_jit_runtime_api_slot(opcode, fc_prefix ? 1u : 0u, &slot) == 1;
}

void pop_values(stack_model &stack, std::uint32_t count, std::uint8_t width) {
  while (count != 0) {
    stack.pop(width);
    --count;
  }
}

void apply_runtime_api_stack_effect(int op, std::uint8_t global_width, stack_model &stack) {
  if (op == kUnreachable) {
    return;
  }
  if (op == kGlobalGet) {
    stack.push(global_width);
    return;
  }
  if (op == kGlobalSet) {
    stack.pop(global_width);
    return;
  }
  if ((op & 0xFF00) == 0xFC00) {
    const auto subopcode = op & 0xFF;
    if (subopcode <= 7) {
      const auto input_width =
          subopcode == 0 || subopcode == 1 || subopcode == 4 || subopcode == 5 ? 1u : 2u;
      const auto output_width = subopcode < 4 ? 1u : 2u;
      stack.unary(static_cast<std::uint8_t>(input_width), static_cast<std::uint8_t>(output_width));
      return;
    }
    assert(subopcode == kFcMemoryCopy || subopcode == kFcMemoryFill);
    pop_values(stack, 3, 1);
    return;
  }

  if (op >= kI32Load && op <= kI64Load32U) {
    // i64.load, f64.load and the i64 narrow loads push two words.
    const auto result_width =
        (op == kI64Load || op == kF64Load || (op >= kI64Load8S && op <= kI64Load32U)) ? 2u : 1u;
    stack.unary(1, static_cast<std::uint8_t>(result_width));
    return;
  }
  if (op >= kI32Store && op <= kI64Store32) {
    // i64.store, f64.store and the i64 narrow stores pop two words.
    const auto value_width =
        (op == kI64Store || op == kF64Store || (op >= kI64Store8 && op <= kI64Store32)) ? 2u : 1u;
    stack.pop(static_cast<std::uint8_t>(value_width));
    stack.pop(1);
    return;
  }
  if (op == kSelect) {
    stack.select(global_width);
    return;
  }
  if (op == kMemorySize) {
    stack.push(1);
    return;
  }
  if (op == kMemoryGrow) {
    stack.unary(1, 1);
    return;
  }
  if (op >= kI32Clz && op <= kI32Popcnt) {
    stack.unary(1, 1);
    return;
  }
  if ((op >= kI32DivS && op <= kI32ShrU) || op == kI32Rotl || op == kI32Rotr) {
    stack.binary(1);
    return;
  }
  if (op == kI64Eqz) {
    stack.unary(2, 1);
    return;
  }
  if (op >= kI64Eq && op <= kI64GeU) {
    stack.binary_to(2, 1);
    return;
  }
  if (op >= kF32Eq && op <= kF32Ge) {
    stack.binary_to(1, 1);
    return;
  }
  if (op >= kF64Eq && op <= kF64Ge) {
    stack.binary_to(2, 1);
    return;
  }
  if (op >= kI64Clz && op <= kI64Popcnt) {
    stack.unary(2, 2);
    return;
  }
  if (op >= kI64Add && op <= kI64Rotr) {
    stack.binary_to(2, 2);
    return;
  }
  if (op >= kF32Abs && op <= kF32Sqrt) {
    stack.unary(1, 1);
    return;
  }
  if (op >= kF32Add && op <= kF32Copysign) {
    stack.binary_to(1, 1);
    return;
  }
  if (op >= kF64Abs && op <= kF64Sqrt) {
    stack.unary(2, 2);
    return;
  }
  if (op >= kF64Add && op <= kF64Copysign) {
    stack.binary_to(2, 2);
    return;
  }
  switch (op) {
  case kI32WrapI64:
    stack.unary(2, 1);
    return;
  case kI32TruncF32S:
  case kI32TruncF32U:
    stack.unary(1, 1);
    return;
  case kI32TruncF64S:
  case kI32TruncF64U:
    stack.unary(2, 1);
    return;
  case kI64ExtendI32S:
  case kI64ExtendI32U:
    stack.unary(1, 2);
    return;
  case kI64TruncF32S:
  case kI64TruncF32U:
    stack.unary(1, 2);
    return;
  case kI64TruncF64S:
  case kI64TruncF64U:
    stack.unary(2, 2);
    return;
  case kF32ConvertI32S:
  case kF32ConvertI32U:
    stack.unary(1, 1);
    return;
  case kF32ConvertI64S:
  case kF32ConvertI64U:
  case kF32DemoteF64:
    stack.unary(2, 1);
    return;
  case kF64ConvertI32S:
  case kF64ConvertI32U:
    stack.unary(1, 2);
    return;
  case kF64ConvertI64S:
  case kF64ConvertI64U:
    stack.unary(2, 2);
    return;
  case kF64PromoteF32:
    stack.unary(1, 2);
    return;
  case kI32ReinterpretF32:
  case kF32ReinterpretI32:
    stack.unary(1, 1);
    return;
  case kI64ReinterpretF64:
  case kF64ReinterpretI64:
    stack.unary(2, 2);
    return;
  case kI32Extend8S:
  case kI32Extend16S:
    stack.unary(1, 1);
    return;
  case kI64Extend8S:
  case kI64Extend16S:
  case kI64Extend32S:
    stack.unary(2, 2);
    return;
  default:
    // The loader accepts only opcodes that this table covers (TEST-JITR-107).
    assert(false);
    return;
  }
}

bool emit_runtime_api(trace_builder &builder, stack_model &stack, int op, code_ip_t source_ip,
                      const std::uint64_t *immediates, const std::uint8_t *immediate_widths,
                      std::uint8_t immediate_count, annotation_offset_t interpreter_rel_after,
                      std::uint8_t global_width) {
  std::uint8_t slot = 0;
  // Every opcode that reaches this path has a slot (TEST-JITR-104). A missing one is a broken
  // table.
  [[maybe_unused]] const auto has_slot = runtime_api_slot(op, slot);
  assert(has_slot);
  // Every caller passes null immediates only when immediate_count is 0.
  assert(immediate_count == 0 || (immediates != nullptr && immediate_widths != nullptr));
  apply_runtime_api_stack_effect(op, global_width, stack);
  return builder.append_runtime_api(slot, source_ip, immediates, immediate_widths, immediate_count,
                                    interpreter_rel_after);
}

// Reads one field of the Interpreter annotation pool and advances the cursor past it. The readers
// are the Interpreter's own (annotation_read.hxx), so the cursor follows the handler's rel exactly.
template <typename T>
bool take_annotation_field(const std::uint8_t *&cursor, const std::uint8_t *limit, T &value) {
  if (cursor == nullptr || limit == nullptr ||
      static_cast<std::size_t>(limit - cursor) < sizeof(T)) {
    return false;
  }
  value = fireball::wasm_runtime::read_fixed<T>(cursor);
  return true;
}

/** @brief The stencil that moves the top result words of a forward br to the target base. */
stencil_view branch_stack_move_stencil(std::uint8_t result_words) {
  switch (result_words) {
  case 0:
    return get_stencil(asm_generated::br_stack_move_0);
  case 1:
    return get_stencil(asm_generated::br_stack_move_1);
  case 2:
    return get_stencil(asm_generated::br_stack_move_2);
  default:
    // WASM validation and the branch annotation allow at most two result words here.
    assert(false);
    return {};
  }
}

/** @brief The opcode of br. Its backward form runs the threshold Runtime API
 * (jit_runtime_backedge). */

/**
 * @brief Executes a br in the trace when its target block is a block of this function. The br
 * annotation holds the target block, the target stack base b, and the result words r. With d words
 * on the stack, the r result words move to b and sp drops by d - b - r words. A backward br first
 * runs the threshold Runtime API (jit_runtime_backedge): it counts the backedge, or it leaves the
 * br to the Interpreter handler at the threshold. The trace then exits at resume_ip, the loader's
 * resume pc of the br. The metadata rel is the distance from this block's annotations to the
 * successor's. A function-end target is not consumed.
 * @return 1 with consumed = true, 1 with consumed = false for the function end, -1 when malformed.
 */
int consume_branch_br(trace_builder &builder, stack_model &stack, bool backward,
                      code_ip_t source_ip, const std::uint8_t *interpreter_annotations,
                      annotation_offset_t interpreter_annotation_byte_count,
                      annotation_offset_t interpreter_annotation_byte_offset,
                      annotation_offset_t next_annotation_byte_offset,
                      annotation_offset_t &interpreter_rel_bytes, code_ip_t resume_ip,
                      bool &consumed, code_ip_t &terminal_end_ip) {
  consumed = false;
  if (interpreter_annotations == nullptr) {
    return -1;
  }
  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
  if (annotation_offset_64 > interpreter_annotation_byte_count) {
    return -1;
  }
  const std::uint8_t *cursor =
      interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
  const std::uint8_t *limit = interpreter_annotations + interpreter_annotation_byte_count;
  std::uint16_t target_block = 0;
  std::uint8_t target_base = 0;
  std::uint8_t result_words = 0;
  if (!take_annotation_field(cursor, limit, target_block) ||
      !take_annotation_field(cursor, limit, target_base) ||
      !take_annotation_field(cursor, limit, result_words)) {
    return -1;
  }
  if (target_block == 0xFFFFu) {
    return 1;
  }
  if (backward) {
    // The record holds the offset of the br's own annotation. The threshold API runs before any
    // stack move, so a refusal sees the original stack.
    std::uint8_t api_slot = 0;
    if (!runtime_api_slot(kBr, api_slot) ||
        !builder.append_runtime_api(api_slot, source_ip, nullptr, nullptr, 0,
                                    static_cast<annotation_offset_t>(annotation_offset_64))) {
      return -1;
    }
  }
  assert(result_words <= 2);
  assert(target_base + result_words <= stack.word_count);
  const auto drop = static_cast<std::uint32_t>(stack.word_count - target_base - result_words);
  if (drop != 0) {
    // A stack word is one 32-bit slot (sp is a uint32 pointer). The patch value is the byte count.
    builder.append_patched(branch_stack_move_stencil(result_words),
                           static_cast<std::uint64_t>(drop) * 4, 4);
  }
  // The successor's annotations start at next_annotation_byte_offset. The Interpreter reads the
  // successor's rel as this block's start plus the distance (unsigned, so a backward distance
  // wraps).
  assert(backward ? next_annotation_byte_offset <= interpreter_annotation_byte_offset
                  : next_annotation_byte_offset > interpreter_annotation_byte_offset);
  interpreter_rel_bytes = static_cast<annotation_offset_t>(next_annotation_byte_offset -
                                                           interpreter_annotation_byte_offset);
  terminal_end_ip = resume_ip;
  consumed = true;
  return 1;
}

int append_trace_terminator_runtime_api(
    trace_builder &builder, const std::uint8_t *code, code_offset_t code_bytes, code_ip_t source_ip,
    code_ip_t trace_start_ip, const std::uint8_t *interpreter_annotations,
    annotation_offset_t interpreter_annotation_byte_count,
    annotation_offset_t interpreter_annotation_byte_offset,
    annotation_offset_t &interpreter_rel_bytes, stack_model &stack, wasm_pc_t head_pc,
    bool has_next_pc, wasm_pc_t next_pc, annotation_offset_t next_annotation_offset,
    block_index_t next_block_index, block_index_t loops_to_block_index,
    block_index_t &taken_block_index, block_index_t &fallthrough_block_index, bool &consumed,
    code_ip_t &terminal_end_ip) {
  terminal_end_ip = source_ip;
  if (source_ip >= code_bytes) {
    return 1;
  }

  auto cursor = source_ip;
  const auto opcode = code[cursor++];
  if (opcode == kEnd && has_next_pc && next_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
      next_pc == (head_pc - trace_start_ip) + cursor) {
    consumed = true;
    terminal_end_ip = cursor;
    return 1;
  }
  if (opcode == kElse && has_next_pc && next_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
      next_pc > head_pc && next_annotation_offset > interpreter_annotation_byte_offset) {
    const auto resume = static_cast<std::int64_t>(trace_start_ip) +
                        static_cast<std::int64_t>(next_pc) - static_cast<std::int64_t>(head_pc);
    assert(resume >= 0 && resume <= static_cast<std::int64_t>(code_bytes));
    interpreter_rel_bytes = static_cast<annotation_offset_t>(next_annotation_offset -
                                                             interpreter_annotation_byte_offset);
    consumed = true;
    terminal_end_ip = static_cast<code_ip_t>(resume);
    return 1;
  }
  if (opcode == kEnd && next_block_index == FIREBALL_INVALID_BLOCK_INDEX && cursor == code_bytes) {
    std::uint8_t return_slot = 0;
    if (!runtime_api_slot(kReturn, return_slot)) {
      return 0;
    }
    const auto annotation_offset_64 =
        static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
    if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max()) {
      return -1;
    }
    builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
    terminal_end_ip = cursor;
    if (opcode == kReturn) {
    builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
  }
  return builder.append_terminal_runtime_api(
               return_slot, source_ip, static_cast<annotation_offset_t>(annotation_offset_64),
               false, static_cast<annotation_offset_t>(annotation_offset_64))
               ? 1
               : 0;
  }
  if (!fireball::opcode_has_attribute(opcode, fireball::kOpcodeTraceTerminator)) {
    return 1;
  }
  if (opcode == kBr && has_next_pc) {
    // A br runs inside the trace. Its successor is the loader's resume pc: the block head offset
    // plus the pc distance, which is negative for a backward br.
    const auto resume = static_cast<std::int64_t>(trace_start_ip) +
                        static_cast<std::int64_t>(next_pc) - static_cast<std::int64_t>(head_pc);
    assert(resume >= 0 && resume < static_cast<std::int64_t>(code_bytes));
    return consume_branch_br(builder, stack, next_pc <= head_pc, source_ip, interpreter_annotations,
                             interpreter_annotation_byte_count, interpreter_annotation_byte_offset,
                             next_annotation_offset, interpreter_rel_bytes,
                             static_cast<code_ip_t>(resume), consumed, terminal_end_ip);
  }
  if (opcode == kIf) {
    if (loops_to_block_index != FIREBALL_INVALID_BLOCK_INDEX &&
        next_block_index != FIREBALL_INVALID_BLOCK_INDEX) {
      stack.pop(1);
      builder.branch_exit = trace_builder::branch_exit_kind::if_branch;
      taken_block_index = loops_to_block_index;
      fallthrough_block_index = next_block_index;
    }
    return 1;
  }
  if (opcode == kBrIf) {
    const auto annotation_offset_64 =
        static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
    if (interpreter_annotations != nullptr &&
        annotation_offset_64 + 5 <= interpreter_annotation_byte_count &&
        next_block_index != FIREBALL_INVALID_BLOCK_INDEX) {
      const auto *br_cursor =
          interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
      const auto *br_limit = interpreter_annotations + interpreter_annotation_byte_count;
      std::uint8_t width = 0;
      std::uint16_t target_block = FIREBALL_INVALID_BLOCK_INDEX;
      std::uint8_t target_stack_base_words = 0;
      std::uint8_t result_words = 0;
      if (take_annotation_field(br_cursor, br_limit, width) &&
          take_annotation_field(br_cursor, br_limit, target_block) &&
          take_annotation_field(br_cursor, br_limit, target_stack_base_words) &&
          take_annotation_field(br_cursor, br_limit, result_words) &&
          target_block != FIREBALL_INVALID_BLOCK_INDEX && result_words == 0) {
        stack.pop(1);
        builder.branch_exit = trace_builder::branch_exit_kind::br_if_branch;
        builder.branch_target_stack_bytes =
            static_cast<std::uint32_t>(target_stack_base_words) * 4u;
        taken_block_index = target_block;
        fallthrough_block_index = next_block_index;
      }
    }
    return 1;
  }
  if (opcode == kBr) {
    // Unconsumed br remains an unexecuted trace exit handled by Interpreter CPS.
    return 1;
  }
  if (opcode == kCall || opcode == kCallIndirect) {
    std::uint32_t operand = 0;
    if (!read_unsigned_leb(code, cursor, code_bytes, operand)) {
      return -1;
    }
    if (opcode == kCallIndirect) {
      std::uint32_t table_index = 0;
      if (!read_unsigned_leb(code, cursor, code_bytes, table_index)) {
        return -1;
      }
    }
    const auto annotation_offset_64 =
        static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
    if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max() ||
        interpreter_annotations == nullptr ||
        annotation_offset_64 > interpreter_annotation_byte_count || source_ip < trace_start_ip) {
      return -1;
    }
    // The call annotation: width record and function/type index.
    const std::uint8_t *call_cursor =
        interpreter_annotations + static_cast<std::size_t>(annotation_offset_64);
    const std::uint8_t *call_limit = interpreter_annotations + interpreter_annotation_byte_count;
    std::uint8_t call_width_record = 0;
    std::uint16_t call_function_field = 0;
    if (!take_annotation_field(call_cursor, call_limit, call_width_record) ||
        !take_annotation_field(call_cursor, call_limit, call_function_field)) {
      return -1;
    }
    const auto annotation_after_64 =
        static_cast<std::uint64_t>(call_cursor - interpreter_annotations);
    terminal_end_ip = cursor;
    interpreter_rel_bytes =
        static_cast<annotation_offset_t>(annotation_after_64 - interpreter_annotation_byte_offset);
    if (opcode == kCall) {
      std::uint8_t call_slot = 0;
      if (!runtime_api_slot(kCall, call_slot)) {
        return 0;
      }
      const std::uint64_t immediates[3] = {call_function_field, cursor, next_block_index};
      const std::uint8_t widths[3] = {sizeof(std::uint16_t), sizeof(code_ip_t),
                                      sizeof(block_index_t)};
      builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
      return builder.append_runtime_api(call_slot, source_ip, immediates, widths, 3,
                                        static_cast<annotation_offset_t>(annotation_after_64))
                 ? 1
                 : 0;
    }
    std::uint8_t handler_slot = 0;
    if (!fb_jit_cps_call_handler_slot(opcode, &handler_slot)) {
      return 0;
    }
    return builder.append_cps_call(handler_slot, source_ip - trace_start_ip,
                                   static_cast<annotation_offset_t>(annotation_offset_64))
               ? 1
               : 0;
  }

  std::uint8_t slot = 0;
  if (!runtime_api_slot(opcode, slot)) {
    return 0;
  }

  std::uint32_t annotation_bytes = 0;
  switch (opcode) {
  case kBrTable: {
    std::uint32_t case_count = 0;
    if (!read_unsigned_leb(code, cursor, code_bytes, case_count)) {
      return -1;
    }
    if (case_count > UINT16_MAX || case_count > (kMaxBodyBytes - sizeof(std::uint16_t)) / 4u - 1u) {
      return 0;
    }
    for (std::uint32_t index = 0; index <= case_count; ++index) {
      std::uint32_t depth = 0;
      if (!read_unsigned_leb(code, cursor, code_bytes, depth)) {
        return -1;
      }
    }
    // One target is index u16, stack base u8, and result words u8: four bytes (control_flow.py).
    // The annotation is u16 label count, then (count + 1) target records of u16, u8, and u8.
    if (interpreter_annotations == nullptr) {
      return -1;
    }
    const std::uint8_t *target_start =
        interpreter_annotations + static_cast<std::size_t>(interpreter_annotation_byte_offset) +
        interpreter_rel_bytes;
    const std::uint8_t *target_cursor = target_start;
    const std::uint8_t *target_limit = interpreter_annotations + interpreter_annotation_byte_count;
    std::uint16_t annotated_count = 0;
    if (!take_annotation_field(target_cursor, target_limit, annotated_count) ||
        annotated_count != case_count) {
      return -1;
    }
    for (std::uint32_t index = 0; index <= case_count; ++index) {
      std::uint16_t target_index = 0;
      std::uint8_t target_stack_base = 0;
      std::uint8_t target_result_words = 0;
      if (!take_annotation_field(target_cursor, target_limit, target_index) ||
          !take_annotation_field(target_cursor, target_limit, target_stack_base) ||
          !take_annotation_field(target_cursor, target_limit, target_result_words)) {
        return -1;
      }
    }
    annotation_bytes = static_cast<std::uint32_t>(target_cursor - target_start);
    break;
  }
  default:
    break;
  }

  const auto annotation_offset_64 =
      static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
  if (annotation_offset_64 > UINT32_MAX) {
    return -1;
  }
  const auto annotation_offset = static_cast<annotation_offset_t>(annotation_offset_64);
  const auto interpreter_rel_after_64 = annotation_offset_64 + annotation_bytes;
  if (interpreter_rel_after_64 > std::numeric_limits<annotation_offset_t>::max()) {
    return -1;
  }
  if (annotation_bytes != 0 &&
      !(interpreter_annotations == nullptr && interpreter_annotation_byte_count == 0) &&
      (interpreter_annotations == nullptr ||
       annotation_offset > interpreter_annotation_byte_count ||
       annotation_bytes > interpreter_annotation_byte_count - annotation_offset)) {
    return -1;
  }

  if (opcode == kReturn) {
    builder.branch_exit = trace_builder::branch_exit_kind::context_chain;
  }
  return builder.append_terminal_runtime_api(
             slot, source_ip, annotation_offset, annotation_bytes != 0,
             static_cast<annotation_offset_t>(interpreter_rel_after_64))
             ? 1
             : 0;
}

} // namespace

int fireball::compile_wasm_trace(const jit_wasm_block &block, std::uint8_t *output,
                                 code_offset_t output_capacity,
                                 fireball::jit_compile_result *result) {
  const auto *code = block.code.data;
  [[maybe_unused]] const auto code_bytes = block.code.bytes;
  const auto code_offset = block.offset;
  const auto byte_span = block.byte_span;
  [[maybe_unused]] const auto has_next_pc = block.next_pc != std::numeric_limits<wasm_pc_t>::max();
  [[maybe_unused]] const auto next_pc = block.next_pc;
  [[maybe_unused]] const auto head_pc = block.head_pc;
  [[maybe_unused]] const auto next_annotation_byte_offset =
      block.next_interpreter_annotation_byte_offset;
  const auto *interpreter_annotations = block.interpreter_annotations.data;
  const auto interpreter_annotation_byte_count = block.interpreter_annotations.bytes;
  const auto interpreter_annotation_byte_offset = block.interpreter_annotation_byte_offset;
  [[maybe_unused]] const auto &global_widths = block.global_widths;
  const auto entry_stack_words = block.entry_stack_words;
  const auto *local_offsets =
      reinterpret_cast<const frame_word_offset_t *>(block.locals.offsets.data);
  const auto *local_types = block.locals.types.data;
  const auto local_count = block.locals.count;
  const auto local_slot_count = block.locals.total_words;
  assert(code != nullptr && byte_span != 0 && code_offset <= code_bytes &&
         byte_span <= code_bytes - code_offset && output != nullptr && result != nullptr);
  *result = {};
  result->body_end_ip = kNoTraceExitIp;
  // The caller passes the body scratch of kMaxBodyBytes.
  assert(output_capacity <= kMaxBodyBytes);

  if (local_slot_count > 2 * local_count ||
      (local_count != 0 && (local_offsets == nullptr || local_types == nullptr))) {
    return 0;
  }

  trace_builder builder{output, output_capacity};
  rpn_codegen rpn{builder};
  stack_model stack{};
  stack.seed_entry(entry_stack_words);
  if (!builder.begin_trace()) {
    return 0;
  }

  jit_body_count_t instruction_count = 0;
  annotation_offset_t interpreter_rel_bytes = 0;
  // The annotation cursor walks the Interpreter pool from the block start, reading each field the
  // Interpreter handler reads. interpreter_rel_bytes is the cursor's offset from the block start.
  const std::uint8_t *annotation_block_start = nullptr;
  const std::uint8_t *annotation_cursor = nullptr;
  const std::uint8_t *annotation_limit = nullptr;
  if (interpreter_annotations != nullptr) {
    // The loader places the block's annotation start inside its pool.
    assert(interpreter_annotation_byte_offset <= interpreter_annotation_byte_count);
    annotation_block_start = interpreter_annotations + interpreter_annotation_byte_offset;
    annotation_cursor = annotation_block_start;
    annotation_limit = interpreter_annotations + interpreter_annotation_byte_count;
  }
  const auto sync_annotation_rel = [&]() {
    interpreter_rel_bytes =
        static_cast<annotation_offset_t>(annotation_cursor - annotation_block_start);
  };
  code_ip_t cursor = code_offset;
  const code_ip_t end = code_offset + byte_span;
  auto trace_end = end;
  auto call_exit = false;

  while (cursor < end) {
    const auto instruction_ip = cursor;
    const auto opcode = code[cursor++];
    if (opcode == kCall || opcode == kCallIndirect) {
      // Keep the call itself and the remainder of this block for Interpreter CPS.
      trace_end = instruction_ip;
      call_exit = true;
      break;
    }
    if (opcode == kBlock || opcode == kLoop) {
      [[maybe_unused]] std::uint64_t block_type = 0;
      if (!read_signed_leb(code, cursor, end, block_type, 33u)) {
        return -1;
      }
      continue;
    }
    if (opcode == kElse || opcode == kEnd) {
      continue;
    }
    if (instruction_count == kMaxTraceInstructions) {
      return 0;
    }
    ++instruction_count;
    if (opcode == kNop) {
      continue;
    }

    int op = static_cast<int>(opcode);
    std::uint64_t operand = 0;

    if (opcode == kDrop || opcode == kSelect) {
      std::uint8_t operand_width_field = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, operand_width_field)) {
        return -1;
      }
      sync_annotation_rel();
      if (opcode == kDrop) {
        stack.pop(operand_width_field);
        if (!rpn.try_drop(operand_width_field)) {
          rpn.flush();
          rpn.emit_add_sp(operand_width_field == 1 ? -4 : -8);
        }
        continue;
      }
      rpn.flush();
      rpn.invalidate_local_base();
      const auto annotation_offset_64 =
          static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
      if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max()) {
        return -1;
      }
      const std::uint64_t select_width = operand_width_field;
      const std::uint8_t select_imm_width = 1;
      if (!emit_runtime_api(builder, stack, op, instruction_ip, &select_width, &select_imm_width,
                            1, static_cast<annotation_offset_t>(annotation_offset_64),
                            operand_width_field)) {
        return 0;
      }
      continue;
    }

    if (opcode == kFcPrefix) {
      std::uint32_t subopcode = 0;
      if (!read_unsigned_leb(code, cursor, end, subopcode)) {
        return -1;
      }
      assert(subopcode <= 7 || subopcode == kFcMemoryCopy || subopcode == kFcMemoryFill);
      op = 0xFC00 | static_cast<int>(subopcode);
      std::uint8_t fc_width_field = 0;
      std::uint8_t fc_subopcode_field = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, fc_width_field) ||
          !take_annotation_field(annotation_cursor, annotation_limit, fc_subopcode_field)) {
        return -1;
      }
      sync_annotation_rel();
      if (subopcode == kFcMemoryCopy) {
        std::uint32_t destination_memory = 0;
        std::uint32_t source_memory = 0;
        if (!read_unsigned_leb(code, cursor, end, destination_memory) ||
            !read_unsigned_leb(code, cursor, end, source_memory)) {
          return -1;
        }
        assert(destination_memory == 0 && source_memory == 0);
      } else if (subopcode == kFcMemoryFill) {
        std::uint32_t memory_index = 0;
        if (!read_unsigned_leb(code, cursor, end, memory_index)) {
          return -1;
        }
        assert(memory_index == 0);
      }
      const auto annotation_offset_64 =
          static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
      if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max()) {
        return -1;
      }
      const std::uint64_t immediates[2] = {static_cast<std::uint8_t>(cursor - instruction_ip), 0u};
      const std::uint8_t immediate_widths[2] = {1, 4};
      const auto immediate_count = subopcode >= kFcMemoryCopy ? 1u : 0u;
      rpn.flush();
      rpn.invalidate_local_base();
      if (!emit_runtime_api(builder, stack, op, instruction_ip,
                            immediate_count == 0 ? nullptr : immediates,
                            immediate_count == 0 ? nullptr : immediate_widths,
                            static_cast<std::uint8_t>(immediate_count),
                            static_cast<annotation_offset_t>(annotation_offset_64), 0)) {
        return 0;
      }
      continue;
    }

    if (opcode == kLocalGet || opcode == kLocalSet || opcode == kLocalTee) {
      std::uint32_t local_idx = 0;
      if (!read_unsigned_leb(code, cursor, end, local_idx)) {
        return -1;
      }
      std::uint8_t local_width_record = 0;
      std::uint16_t local_frame_offset = 0;
      std::uint8_t local_width = 0;
      std::uint16_t local_ext = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, local_width_record) ||
          !take_annotation_field(annotation_cursor, annotation_limit, local_frame_offset) ||
          !take_annotation_field(annotation_cursor, annotation_limit, local_width) ||
          (opcode != kLocalTee &&
           !take_annotation_field(annotation_cursor, annotation_limit, local_ext))) {
        return -1;
      }
      sync_annotation_rel();
      code_offset_t offset = 0;
      operand_words_t width = 0;
      std::uint8_t type = 0;
      local_layout_entry(local_offsets, local_types, local_count, local_slot_count,
                         static_cast<int>(local_idx), offset, width, type);
      const auto local_op =
          offset > kMaxDisp8LocalBytes ? local_stencil_disp32(op, type) : local_stencil(op, type);
      const auto encoding =
          width == 1 ? local_memory_operation::load_narrow : local_memory_operation::load_wide;
      const auto store_encoding =
          width == 1 ? local_memory_operation::store_narrow : local_memory_operation::store_wide;
      if (type == kWasmF64) {
        if (op == kLocalGet) {
          rpn.push_f64_local(offset);
          stack.push(width);
        } else if (op == kLocalSet) {
          stack.pop(width);
          rpn.emit_f64_local_store(offset, false);
        } else {
          stack.top_is(width);
          rpn.emit_f64_local_store(offset, true);
        }
        continue;
      }
      if (type == kWasmI32) {
        if (op == kLocalGet) {
          rpn.push_i32_local(offset);
          stack.push(width);
        } else if (op == kLocalSet) {
          stack.pop(width);
          rpn.emit_i32_local_store(offset, false);
        } else {
          stack.top_is(width);
          rpn.emit_i32_local_store(offset, true);
        }
        continue;
      }
      rpn.flush();
      rpn.invalidate_local_base();
      if (op == kLocalGet) {
        builder.append_local(local_op, offset, encoding);
        stack.push(width);
      } else if (op == kLocalSet) {
        stack.pop(width);
        builder.append_local(local_op, offset, store_encoding);
      } else {
        stack.top_is(width);
        builder.append_local(local_op, offset, store_encoding);
      }
      continue;
    }

    if (opcode == kI32Const || opcode == kI64Const) {
      if (!read_signed_leb(code, cursor, end, operand, opcode == kI32Const ? 32u : 64u)) {
        return -1;
      }
      std::uint8_t const_width_field = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, const_width_field)) {
        return -1;
      }
      if (opcode == kI32Const) {
        std::int32_t const_value_field = 0;
        if (!take_annotation_field(annotation_cursor, annotation_limit, const_value_field)) {
          return -1;
        }
      } else {
        std::int64_t const_value_field = 0;
        if (!take_annotation_field(annotation_cursor, annotation_limit, const_value_field)) {
          return -1;
        }
      }
      sync_annotation_rel();
      if (opcode == kI32Const) {
        rpn.push_i32_const(static_cast<std::uint32_t>(operand));
        stack.push(1);
      } else {
        rpn.push_i64_const(operand);
        stack.push(2);
      }
      continue;
    }

    if (opcode == kF32Const || opcode == kF64Const) {
      const auto width = opcode == kF32Const ? 4u : 8u;
      if (end - cursor < width) {
        return -1;
      }
      for (std::uint32_t byte = 0; byte < width; ++byte) {
        operand |= static_cast<std::uint64_t>(code[cursor + byte]) << (byte * 8u);
      }
      cursor += width;
      if (opcode == kF64Const) {
        rpn.push_f64_const(operand);
        stack.push(2);
      } else {
        rpn.push_f32_const(static_cast<std::uint32_t>(operand));
        stack.push(1);
      }
      continue;
    }

    if (opcode == kI32Eqz) {
      stack.top_is(1);
      rpn.emit_i32_eqz();
      continue;
    }
    if (opcode == kI32Add || opcode == kI32Sub || opcode == kI32Mul || opcode == kI32And ||
        opcode == kI32Or || opcode == kI32Xor) {
      stack.binary_to(1, 1);
      rpn.emit_i32_binop(opcode);
      continue;
    }
    if (opcode == kI32Shl || opcode == kI32ShrS || opcode == kI32ShrU) {
      stack.binary_to(1, 1);
      rpn.emit_i32_shift(opcode);
      continue;
    }
    if (opcode >= kI32Eq && opcode <= kI32GeU) {
      stack.binary_to(1, 1);
      rpn.emit_i32_cmp(opcode);
      continue;
    }

    if (opcode == kF64Add || opcode == kF64Sub || opcode == kF64Mul || opcode == kF64Div) {
      const std::uint8_t sse_op = opcode == kF64Add   ? 0x58
                                  : opcode == kF64Sub ? 0x5C
                                  : opcode == kF64Mul ? 0x59
                                                      : 0x5E;
      stack.binary_to(2, 2);
      rpn.emit_f64_binop(sse_op);
      continue;
    }
    if (opcode == kF64Sqrt) {
      stack.unary(2, 2);
      rpn.emit_f64_sqrt();
      continue;
    }
    if (opcode == kF64ConvertI32S || opcode == kF64ConvertI32U) {
      stack.unary(1, 2);
      rpn.emit_f64_convert_i32(opcode == kF64ConvertI32S);
      continue;
    }
    if (opcode >= kF64Eq && opcode <= kF64Ge) {
      stack.binary_to(2, 1);
      rpn.emit_f64_cmp(opcode);
      continue;
    }

    if (opcode == kF64Abs || opcode == kF64Neg) {
      stack.unary(2, 2);
      rpn.emit_f64_sign_op(opcode == kF64Neg);
      continue;
    }

    rpn.flush();
    rpn.invalidate_local_base();

    if (opcode == kGlobalGet || opcode == kGlobalSet || opcode == kTableGet ||
        opcode == kTableSet || opcode == kMemorySize || opcode == kMemoryGrow) {
      std::uint32_t imm = 0;
      if (!read_unsigned_leb(code, cursor, end, imm)) {
        return -1;
      }
      if (opcode == kGlobalGet || opcode == kGlobalSet) {
        std::uint8_t global_width_field = 0;
        std::uint16_t global_index_field = 0;
        if (!take_annotation_field(annotation_cursor, annotation_limit, global_width_field) ||
            !take_annotation_field(annotation_cursor, annotation_limit, global_index_field)) {
          return -1;
        }
        sync_annotation_rel();
      }
      operand = imm;
    } else if (opcode >= kI32Load && opcode <= kI64Store32) {
      std::uint32_t alignment = 0;
      std::uint32_t offset = 0;
      if (!read_unsigned_leb(code, cursor, end, alignment) ||
          !read_unsigned_leb(code, cursor, end, offset)) {
        return -1;
      }
      std::uint8_t memory_width_field = 0;
      std::uint32_t memory_offset_field = 0;
      if (!take_annotation_field(annotation_cursor, annotation_limit, memory_width_field) ||
          !take_annotation_field(annotation_cursor, annotation_limit, memory_offset_field)) {
        return -1;
      }
      sync_annotation_rel();
      operand = offset;
      if (opcode == kI32Load || opcode == kF64Load) {
        rpn.flush();
        const operand_words_t result_words = opcode == kF64Load ? 2u : 1u;
        stack.unary(1u, result_words);
        builder.append_patched(
            get_stencil(opcode == kF64Load ? asm_generated::f64_load : asm_generated::i32_load),
            static_cast<std::uint32_t>(operand), 4);
        continue;
      }
      if (opcode == kI32Store || opcode == kF64Store) {
        rpn.flush();
        stack.pop(opcode == kF64Store ? 2u : 1u);
        stack.pop(1u);
        builder.append_patched(
            get_stencil(opcode == kF64Store ? asm_generated::f64_store : asm_generated::i32_store),
            static_cast<std::uint32_t>(operand), 4);
        continue;
      }
    }

    const auto annotation_offset_64 =
        static_cast<std::uint64_t>(interpreter_annotation_byte_offset) + interpreter_rel_bytes;
    if (annotation_offset_64 > std::numeric_limits<annotation_offset_t>::max()) {
      return -1;
    }
    const auto interpreter_rel_after = static_cast<annotation_offset_t>(annotation_offset_64);
    if (opcode == kUnreachable) {
      if (!emit_runtime_api(builder, stack, op, instruction_ip, nullptr, nullptr, 0,
                            interpreter_rel_after, 0)) {
        return 0;
      }
      break;
    }
    if (opcode_has_attribute(opcode, kOpcodeMemoryAccess)) {
      const auto instruction_width = static_cast<std::uint8_t>(cursor - instruction_ip);
      const std::uint64_t immediates[2] = {instruction_width, static_cast<std::uint32_t>(operand)};
      const std::uint8_t immediate_widths[2] = {1, 4};
      if (!emit_runtime_api(builder, stack, op, instruction_ip, immediates, immediate_widths, 2,
                            interpreter_rel_after, 0)) {
        return 0;
      }
      continue;
    }
    std::array<std::uint64_t, 2> runtime_rel{};
    std::array<std::uint8_t, 2> runtime_rel_widths{};
    std::uint32_t runtime_rel_count = 0;
    const auto instruction_width = cursor - instruction_ip;
    if (op == kGlobalGet || op == kGlobalSet) {
      runtime_rel[runtime_rel_count] = instruction_width;
      runtime_rel_widths[runtime_rel_count++] = 1;
      runtime_rel[runtime_rel_count] = static_cast<std::uint32_t>(operand);
      runtime_rel_widths[runtime_rel_count++] = 2;
    } else if (op != kMemorySize && op != kMemoryGrow) {
      runtime_rel[runtime_rel_count] = instruction_width;
      runtime_rel_widths[runtime_rel_count++] = 1;
    }
    if (!emit_runtime_api(builder, stack, op, instruction_ip,
                          runtime_rel_count == 0 ? nullptr : runtime_rel.data(),
                          runtime_rel_count == 0 ? nullptr : runtime_rel_widths.data(),
                          static_cast<std::uint8_t>(runtime_rel_count), interpreter_rel_after,
                          global_value_width(op, operand, global_widths))) {
      return 0;
    }
  }
  // The scanner consumes the whole block, or the block ends in a call exit.
  const bool defer_branch_flush =
      !call_exit && trace_end < code_bytes &&
      (code[trace_end] == kIf || code[trace_end] == kBrIf);
  if (!defer_branch_flush) {
    rpn.flush();
  }
  assert(cursor == end || call_exit || builder.body_size != 0);
  if (instruction_count == 0 && !call_exit) {
    return 0;
  }
  code_ip_t terminal_end_ip = trace_end;
  block_index_t taken_block_index = FIREBALL_INVALID_BLOCK_INDEX;
  block_index_t fallthrough_block_index = FIREBALL_INVALID_BLOCK_INDEX;
  bool consumed = false;
  const auto terminator_status = append_trace_terminator_runtime_api(
      builder, code, code_bytes, trace_end, code_offset, interpreter_annotations,
      interpreter_annotation_byte_count, interpreter_annotation_byte_offset, interpreter_rel_bytes,
      stack, head_pc, has_next_pc != 0, next_pc, next_annotation_byte_offset,
      block.next_block_index, block.loops_to_block_index, taken_block_index,
      fallthrough_block_index, consumed, terminal_end_ip);
  if (terminator_status != 1) {
    return terminator_status;
  }
  if (defer_branch_flush) {
    if (builder.branch_exit == trace_builder::branch_exit_kind::if_branch ||
        builder.branch_exit == trace_builder::branch_exit_kind::br_if_branch) {
      builder.branch_cond_in_eax = rpn.flush_for_branch();
    } else {
      rpn.flush();
    }
  }
  const auto status = finish_trace(builder, stack, result);
  if (status == 1) {
    result->interpreter_rel_bytes = interpreter_rel_bytes;
    result->consumed_terminator = consumed;
    if (call_exit || terminal_end_ip != trace_end) {
      result->body_end_ip = terminal_end_ip;
    }
    if (builder.branch_exit == trace_builder::branch_exit_kind::if_branch ||
        builder.branch_exit == trace_builder::branch_exit_kind::br_if_branch) {
      result->exit_kind = FB_NATIVE_JIT_TRACE_BRANCH;
      result->taken_block_index = taken_block_index;
      result->fallthrough_block_index = fallthrough_block_index;
    } else if (consumed ||
               builder.branch_exit == trace_builder::branch_exit_kind::context_chain) {
      // Consumed branches and call/return context chains return via fb_common_trace_entry.
      result->exit_kind = FB_NATIVE_JIT_TRACE_NORMAL;
    } else if (call_exit || terminal_end_ip != trace_end) {
      result->exit_kind = FB_NATIVE_JIT_TRACE_CALL_CPS;
    } else if (trace_end < code_bytes &&
               fireball::opcode_has_attribute(code[trace_end],
                                              fireball::kOpcodeInterpreterAfterTrace)) {
      // The Interpreter executes the unexecuted opcode at the block end after the trace returns.
      result->exit_kind = FB_NATIVE_JIT_TRACE_TERMINATOR_PENDING;
    }
  }
  return status;
}
