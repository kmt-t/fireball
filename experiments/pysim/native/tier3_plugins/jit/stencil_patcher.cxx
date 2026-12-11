/** @file @brief ステンシル展開・パッチ、スタックモデル、Runtime API スタック効果 LUT の実装。 */
#include "stencil_patcher.hxx"

#include <algorithm>
#include <utility>

#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "common_code_abi.hxx"
#include "jit_runtime_apis.hxx"

namespace fireball::pysim::jit {
namespace {

constexpr std::size_t kTraceHeaderBytes = FB_CONF_JIT_X64_TRACE_HEADER_BYTES;
constexpr auto kNoLinkSlot = generated::no_link_slot;
constexpr std::uint8_t kModRmR11Disp8 = 0x43;
constexpr std::uint8_t kModRmR11Disp32 = 0x83;
using branch_prefix_table = std::array<std::uint16_t, 8>;

static_assert(kMaxBodyBytes <= std::numeric_limits<std::int32_t>::max() / 2);

std::size_t widened_branch_size(std::span<const std::uint8_t> stencil_code,
                                const stencil_branch_fixup_view &branch) {
  if (branch.instruction_offset > stencil_code.size() ||
      branch.instruction_size > stencil_code.size() - branch.instruction_offset) {
    return 0;
  }
  const auto opcode = stencil_code[branch.instruction_offset];
  if (branch.instruction_size == 2) {
    if (opcode >= x64_encoding::kOpJccShortMin && opcode <= x64_encoding::kOpJccShortMax) {
      return 6;
    }
    return opcode == x64_encoding::kOpJmpShort ? 5 : 0;
  }
  if (branch.instruction_size == 5 && opcode == x64_encoding::kOpJmpNear) {
    return 5;
  }
  if (branch.instruction_size == 6 && opcode == x64_encoding::kOpTwoByteEscape &&
      stencil_code[branch.instruction_offset + 1] >= x64_encoding::kOpJccNearMin &&
      stencil_code[branch.instruction_offset + 1] <= x64_encoding::kOpJccNearMax) {
    return 6;
  }
  return 0;
}

bool build_branch_prefix(const stencil_view &stencil, std::span<const std::uint8_t> stencil_code,
                         branch_prefix_table &prefix) {
  if (!stencil.branch_range_valid() || stencil.branch_count + 1 > prefix.size() ||
      stencil_code.size() < stencil.size) {
    return false;
  }
  prefix[0] = 0;
  std::size_t previous_end = 0;
  for (std::size_t index = 0; index < stencil.branch_count; ++index) {
    const auto branch = stencil.branch_fixup(index);
    if (branch.instruction_offset < previous_end || branch.instruction_offset > stencil.size ||
        branch.instruction_size > stencil.size - branch.instruction_offset) {
      return false;
    }
    const auto expanded_size = widened_branch_size(stencil_code, branch);
    if (expanded_size == 0 || expanded_size < branch.instruction_size) {
      return false;
    }
    previous_end = branch.instruction_offset + branch.instruction_size;
    prefix[index + 1] =
        static_cast<std::uint16_t>(prefix[index] + expanded_size - branch.instruction_size);
  }
  return true;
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

bool rel32_fits(std::size_t displacement_offset, std::size_t next_offset) {
  constexpr auto max_offset = static_cast<std::size_t>(std::numeric_limits<std::int64_t>::max());
  if (next_offset > max_offset || displacement_offset > max_offset - 4) {
    return false;
  }
  const auto displacement =
      static_cast<std::int64_t>(next_offset) - static_cast<std::int64_t>(displacement_offset + 4);
  return displacement >= std::numeric_limits<std::int32_t>::min() &&
         displacement <= std::numeric_limits<std::int32_t>::max();
}

void write_u32_le(std::span<std::uint8_t> dest, std::uint32_t value) {
  assert(dest.size() >= sizeof(value));
  for (std::size_t byte = 0; byte < sizeof(value); ++byte) {
    dest[byte] = static_cast<std::uint8_t>(value >> (byte * 8));
  }
}

bool write_rel32(std::span<std::uint8_t> code, std::size_t displacement_offset,
                 std::size_t next_offset) {
  if (displacement_offset > code.size() || sizeof(std::int32_t) > code.size() - displacement_offset ||
      !rel32_fits(displacement_offset, next_offset)) {
    return false;
  }
  const auto displacement =
      static_cast<std::int64_t>(next_offset) - static_cast<std::int64_t>(displacement_offset + 4);
  write_u32_le(code.subspan(displacement_offset, sizeof(std::uint32_t)),
               static_cast<std::uint32_t>(static_cast<std::int32_t>(displacement)));
  return true;
}

void write_widened_branch_instruction(std::span<const std::uint8_t> src, std::size_t widened_size,
                                      std::span<std::uint8_t> dst) {
  assert(!src.empty() && dst.size() >= widened_size);
  const auto opcode = src[0];
  if (src.size() == 2 && opcode >= x64_encoding::kOpJccShortMin &&
      opcode <= x64_encoding::kOpJccShortMax) {
    dst[0] = x64_encoding::kOpTwoByteEscape;
    dst[1] = static_cast<std::uint8_t>(opcode + x64_encoding::kOpJccShortToNearBias);
    std::ranges::fill(dst.subspan(2, widened_size - 2), 0);
  } else if (src.size() == 2 && opcode == x64_encoding::kOpJmpShort) {
    dst[0] = x64_encoding::kOpJmpNear;
    std::ranges::fill(dst.subspan(1, widened_size - 1), 0);
  } else {
    std::ranges::copy(src.first(widened_size), dst.begin());
  }
}

bool expand_stencil_branches(const stencil_view &stencil,
                             std::span<const std::uint8_t> stencil_code,
                             std::span<std::uint8_t> expanded_code, std::size_t &expanded_size) {
  if (!stencil.branch_range_valid() || stencil_code.size() < stencil.size) {
    return false;
  }
  std::size_t source_cursor = 0;
  std::size_t output_cursor = 0;
  for (std::size_t index = 0; index < stencil.branch_count; ++index) {
    const auto branch = stencil.branch_fixup(index);
    if (branch.instruction_offset < source_cursor || branch.instruction_offset > stencil.size ||
        branch.instruction_size > stencil.size - branch.instruction_offset ||
        branch.target_offset >= stencil.size) {
      return false;
    }
    const auto gap = branch.instruction_offset - source_cursor;
    const auto widened_size = widened_branch_size(stencil_code, branch);
    if (widened_size == 0 || gap > expanded_code.size() - output_cursor ||
        widened_size > expanded_code.size() - output_cursor - gap) {
      return false;
    }
    std::ranges::copy(stencil_code.subspan(source_cursor, gap),
                      expanded_code.subspan(output_cursor, gap).begin());
    output_cursor += gap;
    write_widened_branch_instruction(
        stencil_code.subspan(branch.instruction_offset, branch.instruction_size), widened_size,
        expanded_code.subspan(output_cursor, widened_size));
    source_cursor = branch.instruction_offset + branch.instruction_size;
    output_cursor += widened_size;
  }
  const auto tail = stencil.size - source_cursor;
  if (tail > expanded_code.size() - output_cursor) {
    return false;
  }
  std::ranges::copy(stencil_code.subspan(source_cursor, tail),
                    expanded_code.subspan(output_cursor, tail).begin());
  expanded_size = output_cursor + tail;
  return true;
}

bool patch_value_bytes(std::span<std::uint8_t> dest, std::size_t offset, std::uint8_t width,
                       std::uint64_t value) {
  if (offset > dest.size() || width > dest.size() - offset) {
    return false;
  }
  for (std::uint8_t byte = 0; byte < width; ++byte) {
    dest[offset + byte] = static_cast<std::uint8_t>(value >> (byte * 8));
  }
  return true;
}

bool patch_abort_slot(std::span<std::uint8_t> dest, std::size_t abort_slot) {
  if (abort_slot == kNoLinkSlot) {
    return true;
  }
  if (abort_slot >= dest.size() || dest[abort_slot] != x64_encoding::kOpJmpNear) {
    return false;
  }
  dest[abort_slot] = x64_encoding::kOpRet;
  return true;
}

const asm_generated::stencil_range &select_runtime_api_range(std::uint8_t slot) {
  std::uint8_t br_slot = 0xFF;
  std::uint8_t ret_slot = 0xFF;
  std::uint8_t call_slot = 0xFF;
  fb_jit_runtime_api_slot(kBr, 0u, &br_slot);
  fb_jit_runtime_api_slot(kReturn, 0u, &ret_slot);
  fb_jit_runtime_api_slot(kCall, 0u, &call_slot);
  if (slot == br_slot) {
    return asm_generated::runtime_backedge;
  }
  if (slot == ret_slot) {
    return asm_generated::runtime_return;
  }
  if (slot == call_slot) {
    return asm_generated::runtime_call;
  }
  return asm_generated::runtime_api;
}

enum class stack_effect_mode : std::uint8_t {
  invalid = 0,
  fixed,
  push_global,
  pop_global,
  select_w,
};

struct stack_effect_spec {
  stack_effect_mode mode = stack_effect_mode::invalid;
  std::uint8_t pop_count = 0;
  std::uint8_t pop_first = 0;
  std::uint8_t pop_rest = 0;
  std::uint8_t push_w = 0;
};

constexpr stack_effect_spec kEffectNone{stack_effect_mode::fixed, 0, 0, 0, 0};
constexpr stack_effect_spec kEffectPush1{stack_effect_mode::fixed, 0, 0, 0, 1};
constexpr stack_effect_spec kEffectPush2{stack_effect_mode::fixed, 0, 0, 0, 2};
constexpr stack_effect_spec kEffectUnary11{stack_effect_mode::fixed, 1, 1, 1, 1};
constexpr stack_effect_spec kEffectUnary21{stack_effect_mode::fixed, 1, 2, 2, 1};
constexpr stack_effect_spec kEffectUnary12{stack_effect_mode::fixed, 1, 1, 1, 2};
constexpr stack_effect_spec kEffectUnary22{stack_effect_mode::fixed, 1, 2, 2, 2};
constexpr stack_effect_spec kEffectBinary11{stack_effect_mode::fixed, 2, 1, 1, 1};
constexpr stack_effect_spec kEffectBinary21{stack_effect_mode::fixed, 2, 2, 2, 1};
constexpr stack_effect_spec kEffectBinary22{stack_effect_mode::fixed, 2, 2, 2, 2};
constexpr stack_effect_spec kEffectStore1{stack_effect_mode::fixed, 2, 1, 1, 0};
constexpr stack_effect_spec kEffectStore2{stack_effect_mode::fixed, 2, 2, 1, 0};

constexpr void set_effect_range(std::array<stack_effect_spec, 256> &table, std::uint8_t first,
                                std::uint8_t last, stack_effect_spec effect) {
  for (std::uint32_t op = first; op <= last; ++op) {
    table[op] = effect;
  }
}

constexpr auto make_stack_effect_table() {
  std::array<stack_effect_spec, 256> t{};
  t[kUnreachable] = kEffectNone;
  t[kNop] = kEffectNone;
  t[kDrop] = {stack_effect_mode::pop_global, 0, 0, 0, 0};
  t[kSelect] = {stack_effect_mode::select_w, 0, 0, 0, 0};
  t[kGlobalGet] = {stack_effect_mode::push_global, 0, 0, 0, 0};
  t[kGlobalSet] = {stack_effect_mode::pop_global, 0, 0, 0, 0};

  set_effect_range(t, kI32Load, kI64Load32U, kEffectUnary11);
  t[kI64Load] = kEffectUnary12;
  t[kF64Load] = kEffectUnary12;
  set_effect_range(t, kI64Load8S, kI64Load32U, kEffectUnary12);

  set_effect_range(t, kI32Store, kI64Store32, kEffectStore1);
  t[kI64Store] = kEffectStore2;
  t[kF64Store] = kEffectStore2;
  set_effect_range(t, kI64Store8, kI64Store32, kEffectStore2);

  t[kMemorySize] = kEffectPush1;
  t[kMemoryGrow] = kEffectUnary11;
  t[kI32Const] = kEffectPush1;
  t[kI64Const] = kEffectPush2;
  t[kF32Const] = kEffectPush1;
  t[kF64Const] = kEffectPush2;

  t[kI32Eqz] = kEffectUnary11;
  set_effect_range(t, kI32Eq, kI32GeU, kEffectBinary11);
  t[kI64Eqz] = kEffectUnary21;
  set_effect_range(t, kI64Eq, kI64GeU, kEffectBinary21);
  set_effect_range(t, kF32Eq, kF32Ge, kEffectBinary11);
  set_effect_range(t, kF64Eq, kF64Ge, kEffectBinary21);

  set_effect_range(t, kI32Clz, kI32Popcnt, kEffectUnary11);
  set_effect_range(t, kI32Add, kI32Rotr, kEffectBinary11);
  set_effect_range(t, kI64Clz, kI64Popcnt, kEffectUnary22);
  set_effect_range(t, kI64Add, kI64Rotr, kEffectBinary22);
  set_effect_range(t, kF32Abs, kF32Sqrt, kEffectUnary11);
  set_effect_range(t, kF32Add, kF32Copysign, kEffectBinary11);
  set_effect_range(t, kF64Abs, kF64Sqrt, kEffectUnary22);
  set_effect_range(t, kF64Add, kF64Copysign, kEffectBinary22);

  constexpr std::array<stack_effect_spec, 30> kConvEffects = {
      kEffectUnary21, kEffectUnary11, kEffectUnary11, kEffectUnary21, kEffectUnary21,
      kEffectUnary12, kEffectUnary12, kEffectUnary12, kEffectUnary12, kEffectUnary22,
      kEffectUnary22, kEffectUnary11, kEffectUnary11, kEffectUnary21, kEffectUnary21,
      kEffectUnary21, kEffectUnary12, kEffectUnary12, kEffectUnary22, kEffectUnary22,
      kEffectUnary12, kEffectUnary11, kEffectUnary22, kEffectUnary11, kEffectUnary22,
      kEffectUnary11, kEffectUnary11, kEffectUnary22, kEffectUnary22, kEffectUnary22,
  };
  for (std::size_t idx = 0; idx < kConvEffects.size(); ++idx) {
    t[kI32WrapI64 + idx] = kConvEffects[idx];
  }
  return t;
}

inline constexpr auto kOpcodeStackEffects = make_stack_effect_table();

void apply_fc_stack_effect(int subopcode, stack_model &stack) {
  if (subopcode <= 7) {
    const auto in_w = static_cast<std::uint8_t>((subopcode & 2) == 0 ? 1u : 2u);
    const auto out_w = static_cast<std::uint8_t>(subopcode < 4 ? 1u : 2u);
    stack.unary(in_w, out_w);
    return;
  }
  assert(subopcode == kFcMemoryCopy || subopcode == kFcMemoryFill);
  stack.pop(1);
  stack.pop(1);
  stack.pop(1);
}

constexpr std::array<std::array<std::array<asm_generated::stencil_range, 4>, 3>, 2>
    kLocalStencils = {{
        {{
            {asm_generated::local_get_i32, asm_generated::local_get_i64,
             asm_generated::local_get_f32, asm_generated::local_get_f64},
            {asm_generated::local_set_i32, asm_generated::local_set_i64,
             asm_generated::local_set_f32, asm_generated::local_set_f64},
            {asm_generated::local_tee_i32, asm_generated::local_tee_i64,
             asm_generated::local_tee_f32, asm_generated::local_tee_f64},
        }},
        {{
            {asm_generated::local_get_i32_d32, asm_generated::local_get_i64_d32,
             asm_generated::local_get_f32_d32, asm_generated::local_get_f64_d32},
            {asm_generated::local_set_i32_d32, asm_generated::local_set_i64_d32,
             asm_generated::local_set_f32_d32, asm_generated::local_set_f64_d32},
            {asm_generated::local_tee_i32_d32, asm_generated::local_tee_i64_d32,
             asm_generated::local_tee_f32_d32, asm_generated::local_tee_f64_d32},
        }},
    }};

bool patch_branched_instruction_slot(std::span<std::uint8_t> emitted, const stencil_view &stencil,
                                   const branch_prefix_table &branch_prefix,
                                   std::span<const std::uint8_t> local_bytes) {
  if (stencil.instruction_slot_width == 0) {
    return true;
  }
  const auto insn_offset =
      map_stencil_offset(stencil.instruction_slot_offset, stencil, branch_prefix);
  if (local_bytes.size() < stencil.instruction_slot_width || insn_offset > emitted.size() ||
      stencil.instruction_slot_width > emitted.size() - insn_offset) {
    return false;
  }
  std::ranges::copy(local_bytes.first(stencil.instruction_slot_width),
                    emitted.subspan(insn_offset).begin());
  return true;
}

bool patch_branched_fixups(std::span<std::uint8_t> emitted, const stencil_view &stencil,
                           std::span<const std::uint8_t> stencil_code,
                           const branch_prefix_table &branch_prefix) {
  for (std::size_t branch_index = 0; branch_index < stencil.branch_count; ++branch_index) {
    const auto branch = stencil.branch_fixup(branch_index);
    const auto source = map_stencil_offset(branch.instruction_offset, stencil, branch_prefix);
    const auto target = map_stencil_offset(branch.target_offset, stencil, branch_prefix);
    const auto opcode = stencil_code[branch.instruction_offset];
    const auto disp_offset =
        (opcode == x64_encoding::kOpJmpShort || opcode == x64_encoding::kOpJmpNear) ? 1u : 2u;
    if (!write_rel32(emitted, source + disp_offset, target)) {
      return false;
    }
  }
  return true;
}

bool valid_local_stencil_prefix(const stencil_view &stencil,
                                std::span<const std::uint8_t> stencil_code,
                                std::size_t remaining_body) {
  const auto prefix_size = stencil.next_slot_offset;
  return stencil.symbol != nullptr && stencil.size != 0 && prefix_size != kNoLinkSlot &&
         prefix_size + kX64Rel32SlotBytes == stencil.size && stencil_code.size() == stencil.size &&
         stencil.branch_count == 0 && stencil.patch_slot_width == 0 &&
         stencil_code[prefix_size] == x64_encoding::kOpJmpNear && prefix_size <= remaining_body;
}

bool valid_local_stencil(const stencil_view &stencil, std::span<const std::uint8_t> stencil_code,
                         std::size_t remaining_body, std::uint32_t byte_offset) {
  if (!valid_local_stencil_prefix(stencil, stencil_code, remaining_body)) {
    return false;
  }
  const auto prefix_size = stencil.next_slot_offset;
  return (byte_offset & 3u) == 0 &&
         (stencil.instruction_slot_width == 4 || stencil.instruction_slot_width == 7) &&
         (stencil.instruction_slot_width != 4 || byte_offset <= kMaxDisp8LocalBytes) &&
         stencil.instruction_slot_offset <= prefix_size &&
         stencil.instruction_slot_width <= prefix_size - stencil.instruction_slot_offset;
}

bool compute_runtime_api_immediate_bytes(std::span<const std::uint8_t> immediate_widths,
                                         std::uint8_t &immediate_bytes) {
  immediate_bytes = sizeof(annotation_offset_t);
  for (const auto width : immediate_widths) {
    if (!(width == 1 || width == 2 || width == 4 || width == 8) ||
        immediate_bytes > UINT8_MAX - width) {
      return false;
    }
    immediate_bytes = static_cast<std::uint8_t>(immediate_bytes + width);
  }
  return true;
}

} // namespace

void trace_builder::emit_flat_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                                      std::span<const std::uint8_t> local_bytes) {
  const auto stencil_code = stencil.code();
  const auto prefix_size = stencil.next_slot_offset;
  if (stencil_code.size() < prefix_size || prefix_size > body.size() - body_size) {
    overflowed = true;
    return;
  }
  auto dest = body.subspan(body_size, prefix_size);
  std::ranges::copy(stencil_code.first(prefix_size), dest.begin());
  if (stencil.patch_slot_width != 0 &&
      !patch_value_bytes(dest, stencil.patch_slot_offset, stencil.patch_slot_width, patch_value)) {
    overflowed = true;
    return;
  }
  if (stencil.instruction_slot_width != 0) {
    if (local_bytes.size() < stencil.instruction_slot_width ||
        stencil.instruction_slot_offset > prefix_size ||
        stencil.instruction_slot_width > prefix_size - stencil.instruction_slot_offset) {
      overflowed = true;
      return;
    }
    std::ranges::copy(local_bytes.first(stencil.instruction_slot_width),
                      dest.subspan(stencil.instruction_slot_offset).begin());
  }
  if (!patch_abort_slot(dest, stencil.abort_slot_offset)) {
    overflowed = true;
    return;
  }
  body_size += prefix_size;
}

void trace_builder::emit_branched_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                                          std::span<const std::uint8_t> local_bytes) {
  const auto stencil_code = stencil.code();
  branch_prefix_table branch_prefix;
  if (!build_branch_prefix(stencil, stencil_code, branch_prefix)) {
    overflowed = true;
    return;
  }
  auto dest = body.subspan(body_size);
  std::size_t operation_size = 0;
  if (!expand_stencil_branches(stencil, stencil_code, dest, operation_size)) {
    overflowed = true;
    return;
  }
  const auto next_slot = map_stencil_offset(stencil.next_slot_offset, stencil, branch_prefix);
  if (next_slot + kX64Rel32SlotBytes != operation_size) {
    overflowed = true;
    return;
  }
  auto emitted = dest.first(next_slot);
  if (stencil.patch_slot_width != 0 &&
      !patch_value_bytes(emitted, map_stencil_offset(stencil.patch_slot_offset, stencil,
                                                     branch_prefix),
                         stencil.patch_slot_width, patch_value)) {
    overflowed = true;
    return;
  }
  if (!patch_branched_instruction_slot(emitted, stencil, branch_prefix, local_bytes) ||
      (stencil.abort_slot_offset != kNoLinkSlot &&
       !patch_abort_slot(emitted, map_stencil_offset(stencil.abort_slot_offset, stencil,
                                                     branch_prefix))) ||
      !patch_branched_fixups(emitted, stencil, stencil_code, branch_prefix)) {
    overflowed = true;
    return;
  }
  body_size += next_slot;
}

void trace_builder::emit_stencil(stencil_view stencil, std::uint64_t patch_value,
                                 std::span<const std::uint8_t> local_bytes) {
  if (overflowed) {
    return;
  }
  const auto stencil_code = stencil.code();
  if (stencil.symbol == nullptr || stencil.size == 0 || stencil.next_slot_offset == kNoLinkSlot ||
      stencil.next_slot_offset + kX64Rel32SlotBytes != stencil.size ||
      stencil_code.size() != stencil.size ||
      stencil_code[stencil.next_slot_offset] != x64_encoding::kOpJmpNear) {
    overflowed = true;
    return;
  }
  if (stencil.branch_count == 0) {
    emit_flat_stencil(stencil, patch_value, local_bytes);
  } else {
    emit_branched_stencil(stencil, patch_value, local_bytes);
  }
}

void trace_builder::append_node(stencil_view stencil) {
  assert(stencil.patch_slot_width == 0 && stencil.instruction_slot_width == 0);
  emit_stencil(stencil, 0, {});
}

void trace_builder::append_patched(stencil_view stencil, std::uint64_t value,
                                    [[maybe_unused]] std::uint8_t width) {
  assert(stencil.instruction_slot_width == 0 && stencil.patch_slot_width == width);
  emit_stencil(stencil, value, {});
}

namespace {
void encode_local_instruction(std::span<std::uint8_t> insn, std::uint32_t byte_offset,
                              local_memory_operation operation) {
  const bool wide = operation == local_memory_operation::load_wide ||
                    operation == local_memory_operation::store_wide;
  const bool store = operation == local_memory_operation::store_narrow ||
                     operation == local_memory_operation::store_wide;
  insn[0] = static_cast<std::uint8_t>(x64_encoding::kRexBase | x64_encoding::kRexB |
                                      (wide ? x64_encoding::kRexW : 0u));
  insn[1] = store ? x64_encoding::kOpMovStore : x64_encoding::kOpMovLoad;
  if (insn.size() == 4) {
    insn[2] = kModRmR11Disp8;
    insn[3] = static_cast<std::uint8_t>(byte_offset);
  } else {
    insn[2] = kModRmR11Disp32;
    write_u32_le(insn.subspan(3, sizeof(std::uint32_t)), byte_offset);
  }
}
} // namespace

void trace_builder::append_local(stencil_view stencil, std::uint32_t byte_offset,
                                 local_memory_operation operation) {
  if (overflowed) {
    return;
  }
  const auto stencil_code = stencil.code();
  const auto prefix_size = stencil.next_slot_offset;
  if (!valid_local_stencil(stencil, stencil_code, body.size() - body_size, byte_offset)) {
    overflowed = true;
    return;
  }
  auto dest = body.subspan(body_size, prefix_size);
  std::ranges::copy(stencil_code.first(prefix_size), dest.begin());
  encode_local_instruction(
      dest.subspan(stencil.instruction_slot_offset, stencil.instruction_slot_width), byte_offset,
      operation);
  if (!patch_abort_slot(dest, stencil.abort_slot_offset)) {
    overflowed = true;
    return;
  }
  body_size += prefix_size;
}

bool trace_builder::add_value(std::uint64_t value, std::uint8_t width) {
  assert(width == 1 || width == 2 || width == 4 || width == 8);
  if (width > pool_buf.size() - pool_bytes) {
    return false;
  }
  if (!patch_value_bytes(pool_buf, pool_bytes, width, value)) {
    return false;
  }
  pool_bytes += width;
  return true;
}

bool trace_builder::begin_trace() {
  if (4 > pool_buf.size() - pool_bytes) {
    return false;
  }
  pool_bytes += 4;
  return true;
}

bool trace_builder::append_runtime_api(std::uint8_t slot, code_ip_t source_ip,
                                         std::span<const std::uint64_t> immediates,
                                         std::span<const std::uint8_t> immediate_widths,
                                         annotation_offset_t interpreter_rel_after) {
  std::uint8_t immediate_bytes = 0;
  if (immediates.size() != immediate_widths.size() ||
      immediates.size() > kMaxRuntimeApiImmediates ||
      !compute_runtime_api_immediate_bytes(immediate_widths, immediate_bytes)) {
    return false;
  }
  const auto stencil = generated_stencil(select_runtime_api_range(slot));
  append_node(stencil);
  if (overflowed || !add_value(slot, 1) ||
      !add_value(static_cast<std::uint8_t>(immediates.size()), 1) ||
      !add_value(immediate_bytes, 1) || !add_value(source_ip, sizeof(code_ip_t))) {
    return false;
  }
  for (std::size_t index = 0; index < immediates.size(); ++index) {
    if (!add_value(immediates[index], immediate_widths[index])) {
      return false;
    }
  }
  return add_value(interpreter_rel_after, sizeof(interpreter_rel_after));
}

bool trace_builder::append_terminal_runtime_api(std::uint8_t slot, code_ip_t source_ip,
                                                  annotation_offset_t annotation_offset,
                                                  bool has_annotation,
                                                  annotation_offset_t interpreter_rel_after) {
  const std::array<std::uint8_t, 1> payload_bytes = {
      static_cast<std::uint8_t>(has_annotation ? sizeof(annotation_offset_t) : 0)};
  const std::array<std::uint64_t, 1> annotation_value = {annotation_offset};
  return append_runtime_api(
      slot, source_ip,
      has_annotation ? std::span<const std::uint64_t>{annotation_value}
                     : std::span<const std::uint64_t>{},
      has_annotation ? std::span<const std::uint8_t>{payload_bytes}
                     : std::span<const std::uint8_t>{},
      interpreter_rel_after);
}

bool trace_builder::append_cps_call(std::uint8_t slot, code_ip_t source_delta,
                                    annotation_offset_t annotation_offset) {
  append_node(generated_stencil(asm_generated::cps_call));
  return !overflowed && add_value(slot, 1) && add_value(0, 1) && add_value(4, 1) &&
         add_value(source_delta, sizeof(source_delta)) &&
         add_value(annotation_offset, sizeof(annotation_offset));
}

void trace_builder::emit_bytes(std::span<const std::uint8_t> data) {
  if (overflowed) {
    return;
  }
  if (data.size() > body.size() - body_size) {
    overflowed = true;
    return;
  }
  std::ranges::copy(data, body.subspan(body_size).begin());
  body_size += static_cast<code_offset_t>(data.size());
}

bool trace_builder::emit_finish_epilogue() {
  if (branch_exit == branch_exit_kind::context_chain) {
    return true;
  }
  const auto select_epilogue = [&]() {
    if (branch_exit == branch_exit_kind::if_branch) {
      return branch_cond_in_eax ? generated::trace_return_if_rax : generated::trace_return_if;
    }
    if (branch_exit == branch_exit_kind::br_if_branch) {
      return branch_cond_in_eax ? generated::trace_return_br_if_rax : generated::trace_return_br_if;
    }
    return generated::trace_return_success;
  };
  const auto success_stencil = generated_stencil(select_epilogue());
  const auto epilogue_code = success_stencil.code();
  if (success_stencil.size == 0 || epilogue_code.size() != success_stencil.size ||
      success_stencil.size > body.size() - body_size) {
    return false;
  }
  auto ret_dest = body.subspan(body_size, success_stencil.size);
  std::ranges::copy(epilogue_code, ret_dest.begin());
  if (branch_exit == branch_exit_kind::br_if_branch) {
    if (success_stencil.patch_slot_width != 4 ||
        success_stencil.patch_slot_offset + 4 > success_stencil.size) {
      return false;
    }
    write_u32_le(ret_dest.subspan(success_stencil.patch_slot_offset, 4), branch_target_stack_bytes);
  }
  body_size += success_stencil.size;
  return true;
}

bool trace_builder::finish(fireball::jit_compile_result &result) {
  if (body.empty() || overflowed || !emit_finish_epilogue()) {
    return false;
  }
  constexpr auto pool_alignment = alignof(std::uintptr_t);
  const std::size_t metadata_bytes =
      ((branch_exit == branch_exit_kind::if_branch || branch_exit == branch_exit_kind::br_if_branch)
           ? 2u
           : 1u) *
      fireball::kTraceBoundaryMetadataBytes;
  const auto overhead = metadata_bytes + pool_alignment - 1;
  if (body.size() < pool_bytes + overhead || body_size > body.size() - pool_bytes - overhead) {
    return false;
  }
  const auto metadata_offset =
      (kTraceHeaderBytes + body_size + pool_alignment - 1) & ~(pool_alignment - 1);
  const auto metadata_body_offset = metadata_offset - kTraceHeaderBytes;
  const auto pool_offset = metadata_offset + metadata_bytes;
  const auto pool_body_offset = metadata_body_offset + metadata_bytes;
  if (metadata_offset < kTraceHeaderBytes || pool_body_offset > body.size() ||
      pool_bytes > body.size() - pool_body_offset ||
      pool_offset + pool_bytes > std::numeric_limits<std::uint16_t>::max() ||
      pool_offset > static_cast<std::uint64_t>(std::numeric_limits<std::int32_t>::max())) {
    return false;
  }
  std::ranges::fill(body.subspan(body_size, metadata_body_offset - body_size), 0);
  const auto back_offset = static_cast<std::uint32_t>(-static_cast<std::int32_t>(pool_offset));
  write_u32_le(pool_buf, back_offset);
  std::ranges::copy(std::span<const std::uint8_t>{pool_buf}.first(pool_bytes),
                    body.subspan(pool_body_offset).begin());
  result.body_bytes = static_cast<std::uint32_t>(metadata_body_offset);
  result.max_stack_words = 0;
  result.relocation_bytes = static_cast<std::uint32_t>(pool_bytes);
  return true;
}

void stack_model::seed_entry(jit_stack_words_t words) {
  entry_words = words;
  word_count = words;
  max_words = words;
}

void stack_model::push(std::uint8_t width) {
  assert((width == 1 || width == 2) && value_count < kMaxStackDepth &&
         width <= kMaxStackDepth - word_count);
#ifndef NDEBUG
  widths[value_count] = width;
#endif
  ++value_count;
  word_count += width;
  max_words = std::max(max_words, word_count);
}

void stack_model::top_is([[maybe_unused]] std::uint8_t width) const {
  if (value_count == 0) {
    assert(entry_words >= width);
    return;
  }
  assert(widths[value_count - 1] == width);
}

void stack_model::pop(std::uint8_t width) {
  if (value_count == 0) {
    assert(entry_words >= width);
    entry_words = static_cast<jit_stack_words_t>(entry_words - width);
    word_count = static_cast<jit_stack_words_t>(word_count - width);
    return;
  }
  top_is(width);
  --value_count;
  word_count -= width;
}

void stack_model::binary_to(std::uint8_t input_width, std::uint8_t output_width) {
  pop(input_width);
  pop(input_width);
  push(output_width);
}

void stack_model::unary(std::uint8_t input_width, std::uint8_t output_width) {
  pop(input_width);
  push(output_width);
}

void stack_model::select(std::uint8_t width) {
  pop(1);
  pop(width);
  pop(width);
  push(width);
}

bool local_layout_entry(std::span<const frame_word_offset_t> offsets,
                        std::span<const std::uint8_t> types, local_count_t total_words,
                        std::uint32_t index, code_offset_t &offset_bytes, operand_words_t &width,
                        std::uint8_t &type) {
  if (index >= offsets.size() || index >= types.size()) {
    return false;
  }
  const auto offset = offsets[index];
  const auto local_type = types[index];
  const bool wide = local_type == x64_encoding::kWasmI64 || local_type == x64_encoding::kWasmF64;
  const bool narrow =
      local_type == x64_encoding::kWasmI32 || local_type == x64_encoding::kWasmF32;
  const auto size = wide ? 2u : 1u;
  if ((!narrow && !wide) || offset + size > total_words) {
    return false;
  }
  offset_bytes = static_cast<std::uint32_t>(offset) * 4u;
  width = size;
  type = local_type;
  return true;
}

stencil_view local_stencil_for(int operation, std::uint8_t type, bool disp32) {
  std::size_t op_idx = 3;
  if (operation == kLocalGet) {
    op_idx = 0;
  } else if (operation == kLocalSet) {
    op_idx = 1;
  } else if (operation == kLocalTee) {
    op_idx = 2;
  }
  std::size_t type_idx = 4;
  if (type == x64_encoding::kWasmI32) {
    type_idx = 0;
  } else if (type == x64_encoding::kWasmI64) {
    type_idx = 1;
  } else if (type == x64_encoding::kWasmF32) {
    type_idx = 2;
  } else if (type == x64_encoding::kWasmF64) {
    type_idx = 3;
  }
  if (op_idx >= 3 || type_idx >= 4) {
    std::unreachable();
  }
  return generated_stencil(kLocalStencils[disp32 ? 1u : 0u][op_idx][type_idx]);
}

bool runtime_api_slot(int op, std::uint8_t &slot) {
  const bool fc_prefix = (op & 0xFF00) == 0xFC00;
  const auto opcode = static_cast<std::uint32_t>(fc_prefix ? op & 0xFF : op);
  return fb_jit_runtime_api_slot(opcode, fc_prefix ? 1u : 0u, &slot) == 1;
}

void apply_runtime_api_stack_effect(int op, std::uint8_t global_width, stack_model &stack) {
  if ((op & 0xFF00) == 0xFC00) {
    apply_fc_stack_effect(op & 0xFF, stack);
    return;
  }
  assert(op >= 0 && op < 256);
  const auto spec = kOpcodeStackEffects[static_cast<std::size_t>(op)];
  assert(spec.mode != stack_effect_mode::invalid);
  if (spec.mode == stack_effect_mode::push_global) {
    stack.push(global_width);
  } else if (spec.mode == stack_effect_mode::pop_global) {
    stack.pop(global_width);
  } else if (spec.mode == stack_effect_mode::select_w) {
    stack.select(global_width);
  } else {
    if (spec.pop_count >= 1) {
      stack.pop(spec.pop_first);
    }
    if (spec.pop_count >= 2) {
      stack.pop(spec.pop_rest);
    }
    if (spec.push_w != 0) {
      stack.push(spec.push_w);
    }
  }
}

bool emit_runtime_api(trace_builder &builder, stack_model &stack, int op, code_ip_t source_ip,
                      std::span<const std::uint64_t> immediates,
                      std::span<const std::uint8_t> immediate_widths,
                      annotation_offset_t interpreter_rel_after, std::uint8_t global_width) {
  std::uint8_t slot = 0;
  if (!runtime_api_slot(op, slot) || immediates.size() != immediate_widths.size()) {
    return false;
  }
  apply_runtime_api_stack_effect(op, global_width, stack);
  return builder.append_runtime_api(slot, source_ip, immediates, immediate_widths,
                                    interpreter_rel_after);
}

std::uint8_t global_value_width(int op, std::uint64_t operand,
                                std::span<const std::uint8_t> global_widths) {
  if (op != kGlobalGet && op != kGlobalSet) {
    return 0;
  }
  if (operand >= global_widths.size()) {
    return 0;
  }
  const auto width = global_widths[operand];
  if (width != 1 && width != 2) {
    return 0;
  }
  return width;
}

int finish_trace(trace_builder &builder, stack_model &stack, fireball::jit_compile_result *result) {
  if (result == nullptr || !builder.finish(*result)) {
    return 0;
  }
  result->max_stack_words = stack.max_words;
  return 1;
}

} // namespace fireball::pysim::jit
