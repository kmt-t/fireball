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

std::size_t widened_branch_size(const std::uint8_t *stencil_code,
                                const stencil_branch_fixup_view &branch) {
  if (branch.instruction_size == 2) {
    const auto opcode = stencil_code[branch.instruction_offset];
    if (opcode >= x64_encoding::kOpJccShortMin && opcode <= x64_encoding::kOpJccShortMax) {
      return 6;
    }
    return opcode == x64_encoding::kOpJmpShort ? 5 : 0;
  }
  if (branch.instruction_size == 5 &&
      stencil_code[branch.instruction_offset] == x64_encoding::kOpJmpNear) {
    return 5;
  }
  if (branch.instruction_size == 6 &&
      stencil_code[branch.instruction_offset] == x64_encoding::kOpTwoByteEscape &&
      stencil_code[branch.instruction_offset + 1] >= x64_encoding::kOpJccNearMin &&
      stencil_code[branch.instruction_offset + 1] <= x64_encoding::kOpJccNearMax) {
    return 6;
  }
  return 0;
}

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

void write_u32_le(std::uint8_t *dest, std::uint32_t value) {
  for (std::size_t byte = 0; byte < sizeof(value); ++byte) {
    dest[byte] = static_cast<std::uint8_t>(value >> (byte * 8));
  }
}

void write_rel32(std::uint8_t *code, [[maybe_unused]] std::size_t code_size,
                 std::size_t displacement_offset, std::size_t next_offset) {
  assert(displacement_offset <= code_size &&
         sizeof(std::int32_t) <= code_size - displacement_offset);
  assert(rel32_fits(displacement_offset, next_offset));
  const auto displacement =
      static_cast<std::int64_t>(next_offset) - static_cast<std::int64_t>(displacement_offset + 4);
  write_u32_le(code + displacement_offset,
               static_cast<std::uint32_t>(static_cast<std::int32_t>(displacement)));
}

void write_widened_branch_instruction(const std::uint8_t *src, std::size_t instruction_size,
                                      std::size_t widened_size, std::uint8_t *dst) {
  const auto opcode = src[0];
  if (instruction_size == 2 && opcode >= x64_encoding::kOpJccShortMin &&
      opcode <= x64_encoding::kOpJccShortMax) {
    dst[0] = x64_encoding::kOpTwoByteEscape;
    dst[1] = static_cast<std::uint8_t>(opcode + x64_encoding::kOpJccShortToNearBias);
    std::fill(dst + 2, dst + widened_size, 0);
  } else if (instruction_size == 2 && opcode == x64_encoding::kOpJmpShort) {
    dst[0] = x64_encoding::kOpJmpNear;
    std::fill(dst + 1, dst + widened_size, 0);
  } else {
    std::copy_n(src, widened_size, dst);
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
    const auto widened_size = widened_branch_size(stencil_code, branch);
    assert(widened_size != 0);
    if (gap > expanded_capacity - output_cursor ||
        widened_size > expanded_capacity - output_cursor - gap) {
      return false;
    }
    std::copy_n(stencil_code + source_cursor, gap, expanded_code + output_cursor);
    output_cursor += gap;
    write_widened_branch_instruction(stencil_code + branch.instruction_offset,
                                     branch.instruction_size, widened_size,
                                     expanded_code + output_cursor);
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

void patch_value_bytes(std::uint8_t *dest, std::size_t offset, std::uint8_t width,
                       std::uint64_t value) {
  for (std::uint8_t byte = 0; byte < width; ++byte) {
    dest[offset + byte] = static_cast<std::uint8_t>(value >> (byte * 8));
  }
}

void patch_abort_slot(std::uint8_t *dest, std::size_t abort_slot,
                      [[maybe_unused]] std::size_t limit) {
  if (abort_slot != kNoLinkSlot) {
    assert(abort_slot < limit && dest[abort_slot] == x64_encoding::kOpJmpNear);
    dest[abort_slot] = x64_encoding::kOpRet;
  }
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

} // namespace

void trace_builder::emit_flat_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                                      const std::uint8_t *local_bytes) {
  const auto *stencil_code = stencil.image_start + stencil.code_offset;
  const auto prefix_size = stencil.next_slot_offset;
  if (prefix_size > body_capacity - body_size) {
    overflowed = true;
    return;
  }
  auto *dest = body + body_size;
  std::copy_n(stencil_code, prefix_size, dest);
  if (stencil.patch_slot_width != 0) {
    assert(stencil.patch_slot_offset + stencil.patch_slot_width <= prefix_size);
    patch_value_bytes(dest, stencil.patch_slot_offset, stencil.patch_slot_width, patch_value);
  }
  if (stencil.instruction_slot_width != 0) {
    assert(local_bytes != nullptr &&
           stencil.instruction_slot_offset + stencil.instruction_slot_width <= prefix_size);
    std::copy_n(local_bytes, stencil.instruction_slot_width,
                dest + stencil.instruction_slot_offset);
  }
  patch_abort_slot(dest, stencil.abort_slot_offset, prefix_size);
  body_size += prefix_size;
}

void trace_builder::emit_branched_stencil(const stencil_view &stencil, std::uint64_t patch_value,
                                          const std::uint8_t *local_bytes) {
  const auto *stencil_code = stencil.image_start + stencil.code_offset;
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
    patch_value_bytes(dest, patch_offset, stencil.patch_slot_width, patch_value);
  }
  if (stencil.instruction_slot_width != 0) {
    const auto insn_offset =
        map_stencil_offset(stencil.instruction_slot_offset, stencil, branch_prefix);
    assert(local_bytes != nullptr && insn_offset + stencil.instruction_slot_width <= next_slot);
    std::copy_n(local_bytes, stencil.instruction_slot_width, dest + insn_offset);
  }
  if (stencil.abort_slot_offset != kNoLinkSlot) {
    patch_abort_slot(dest, map_stencil_offset(stencil.abort_slot_offset, stencil, branch_prefix),
                     next_slot);
  }
  for (std::size_t branch_index = 0; branch_index < stencil.branch_count; ++branch_index) {
    const auto branch = stencil.branch_fixup(branch_index);
    const auto source = map_stencil_offset(branch.instruction_offset, stencil, branch_prefix);
    const auto target = map_stencil_offset(branch.target_offset, stencil, branch_prefix);
    [[maybe_unused]] const auto insn_size = widened_branch_size(stencil_code, branch);
    const auto opcode = stencil_code[branch.instruction_offset];
    const auto disp_offset = (opcode == x64_encoding::kOpJmpShort ||
                              opcode == x64_encoding::kOpJmpNear)
                                 ? 1u
                                 : 2u;
    assert(source <= next_slot && insn_size <= next_slot - source &&
           disp_offset + sizeof(std::int32_t) <= insn_size);
    write_rel32(dest, next_slot, source + disp_offset, target);
  }
  body_size += next_slot;
}

void trace_builder::emit_stencil(stencil_view stencil, std::uint64_t patch_value,
                                 const std::uint8_t *local_bytes) {
  if (overflowed) {
    return;
  }
  assert(stencil.symbol != nullptr && stencil.size != 0 &&
         stencil.next_slot_offset != kNoLinkSlot &&
         stencil.next_slot_offset + kX64Rel32SlotBytes == stencil.size &&
         stencil.image_start != nullptr);
  assert(stencil.image_start[stencil.code_offset + stencil.next_slot_offset] ==
         x64_encoding::kOpJmpNear);
  if (stencil.branch_count == 0) {
    emit_flat_stencil(stencil, patch_value, local_bytes);
  } else {
    emit_branched_stencil(stencil, patch_value, local_bytes);
  }
}

void trace_builder::append_node(stencil_view stencil) {
  assert(stencil.patch_slot_width == 0 && stencil.instruction_slot_width == 0);
  emit_stencil(stencil, 0, nullptr);
}

void trace_builder::append_patched(stencil_view stencil, std::uint64_t value,
                                    [[maybe_unused]] std::uint8_t width) {
  assert(stencil.instruction_slot_width == 0 && stencil.patch_slot_width == width);
  emit_stencil(stencil, value, nullptr);
}

namespace {
void encode_local_instruction(std::uint8_t *insn, std::size_t slot_width, std::uint32_t byte_offset,
                              local_memory_operation operation) {
  const bool wide = operation == local_memory_operation::load_wide ||
                    operation == local_memory_operation::store_wide;
  const bool store = operation == local_memory_operation::store_narrow ||
                     operation == local_memory_operation::store_wide;
  insn[0] = static_cast<std::uint8_t>(x64_encoding::kRexBase | x64_encoding::kRexB |
                                      (wide ? x64_encoding::kRexW : 0u));
  insn[1] = store ? x64_encoding::kOpMovStore : x64_encoding::kOpMovLoad;
  if (slot_width == 4) {
    insn[2] = kModRmR11Disp8;
    insn[3] = static_cast<std::uint8_t>(byte_offset);
  } else {
    insn[2] = kModRmR11Disp32;
    write_u32_le(insn + 3, byte_offset);
  }
}
} // namespace

void trace_builder::append_local(stencil_view stencil, std::uint32_t byte_offset,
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
  assert(stencil_code[prefix_size] == x64_encoding::kOpJmpNear);
  auto *dest = body + body_size;
  std::copy_n(stencil_code, prefix_size, dest);
  assert((byte_offset & 3u) == 0);
  assert(stencil.instruction_slot_width == 4 || stencil.instruction_slot_width == 7);
  assert(stencil.instruction_slot_width == 7 || byte_offset <= kMaxDisp8LocalBytes);
  assert(stencil.instruction_slot_offset + stencil.instruction_slot_width <= prefix_size);
  encode_local_instruction(dest + stencil.instruction_slot_offset, stencil.instruction_slot_width,
                           byte_offset, operation);
  patch_abort_slot(dest, stencil.abort_slot_offset, prefix_size);
  body_size += prefix_size;
}

bool trace_builder::add_value(std::uint64_t value, std::uint8_t width) {
  assert(width == 1 || width == 2 || width == 4 || width == 8);
  if (width > pool_buf.size() - pool_bytes) {
    return false;
  }
  patch_value_bytes(pool_buf.data(), pool_bytes, width, value);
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
                                         const std::uint64_t *immediates,
                                         const std::uint8_t *immediate_widths,
                                         std::uint8_t immediate_count,
                                         annotation_offset_t interpreter_rel_after) {
  assert(immediate_count <= kMaxRuntimeApiImmediates &&
         (immediate_count == 0 || (immediates != nullptr && immediate_widths != nullptr)));
  const auto stencil = generated_stencil(select_runtime_api_range(slot));
  std::uint8_t immediate_bytes = sizeof(annotation_offset_t);
  for (std::uint8_t index = 0; index < immediate_count; ++index) {
    const auto width = immediate_widths[index];
    assert((width == 1 || width == 2 || width == 4 || width == 8) &&
           immediate_bytes <= UINT8_MAX - width);
    immediate_bytes = static_cast<std::uint8_t>(immediate_bytes + width);
  }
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
  return add_value(interpreter_rel_after, sizeof(interpreter_rel_after));
}

bool trace_builder::append_terminal_runtime_api(std::uint8_t slot, code_ip_t source_ip,
                                                  annotation_offset_t annotation_offset,
                                                  bool has_annotation,
                                                  annotation_offset_t interpreter_rel_after) {
  const std::uint8_t count = has_annotation ? 1 : 0;
  const std::uint8_t payload_bytes = has_annotation ? sizeof(annotation_offset_t) : 0;
  const std::uint64_t annotation_value = annotation_offset;
  return append_runtime_api(slot, source_ip, has_annotation ? &annotation_value : nullptr,
                            has_annotation ? &payload_bytes : nullptr, count,
                            interpreter_rel_after);
}

bool trace_builder::append_cps_call(std::uint8_t slot, code_ip_t source_delta,
                                    annotation_offset_t annotation_offset) {
  append_node(generated_stencil(asm_generated::cps_call));
  return add_value(slot, 1) && add_value(0, 1) && add_value(4, 1) &&
         add_value(source_delta, sizeof(source_delta)) &&
         add_value(annotation_offset, sizeof(annotation_offset));
}

void trace_builder::emit_bytes(const std::uint8_t *data, std::size_t len) {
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
  if (success_stencil.size == 0 || success_stencil.size > body_capacity - body_size) {
    return false;
  }
  auto *ret_dest = body + body_size;
  std::copy_n(generated::fb_jit_stencils_start.data() + success_stencil.code_offset,
              success_stencil.size, ret_dest);
  if (branch_exit == branch_exit_kind::br_if_branch) {
    assert(success_stencil.patch_slot_width == 4 &&
           success_stencil.patch_slot_offset + 4 <= success_stencil.size);
    write_u32_le(ret_dest + success_stencil.patch_slot_offset, branch_target_stack_bytes);
  }
  body_size += success_stencil.size;
  return true;
}

bool trace_builder::finish(fireball::jit_compile_result &result) {
  assert(body != nullptr);
  if (overflowed || !emit_finish_epilogue()) {
    return false;
  }
  constexpr auto pool_alignment = alignof(std::uintptr_t);
  const std::size_t metadata_bytes =
      ((branch_exit == branch_exit_kind::if_branch || branch_exit == branch_exit_kind::br_if_branch)
           ? 2u
           : 1u) *
      fireball::kTraceBoundaryMetadataBytes;
  const auto overhead = metadata_bytes + pool_alignment - 1;
  if (body_capacity < pool_bytes + overhead || body_size > body_capacity - pool_bytes - overhead) {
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
  write_u32_le(pool_buf.data(), back_offset);
  std::copy_n(pool_buf.data(), pool_bytes, body + pool_body_offset);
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

void local_layout_entry(const frame_word_offset_t *offsets, const std::uint8_t *types,
                        [[maybe_unused]] local_count_t count,
                        [[maybe_unused]] local_count_t total_words, int index,
                        code_offset_t &offset_bytes, operand_words_t &width, std::uint8_t &type) {
  assert(index >= 0 && static_cast<std::uint32_t>(index) < count);
  assert(offsets != nullptr && types != nullptr);
  const auto offset = offsets[index];
  const auto local_type = types[index];
  const bool wide = local_type == x64_encoding::kWasmI64 || local_type == x64_encoding::kWasmF64;
  [[maybe_unused]] const bool narrow =
      local_type == x64_encoding::kWasmI32 || local_type == x64_encoding::kWasmF32;
  const auto size = wide ? 2u : 1u;
  assert(narrow || wide);
  assert(offset + size <= total_words);
  offset_bytes = static_cast<std::uint32_t>(offset) * 4u;
  width = size;
  type = local_type;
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
                      const std::uint64_t *immediates, const std::uint8_t *immediate_widths,
                      std::uint8_t immediate_count, annotation_offset_t interpreter_rel_after,
                      std::uint8_t global_width) {
  std::uint8_t slot = 0;
  [[maybe_unused]] const auto has_slot = runtime_api_slot(op, slot);
  assert(has_slot);
  assert(immediate_count == 0 || (immediates != nullptr && immediate_widths != nullptr));
  apply_runtime_api_stack_effect(op, global_width, stack);
  return builder.append_runtime_api(slot, source_ip, immediates, immediate_widths, immediate_count,
                                    interpreter_rel_after);
}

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

} // namespace fireball::pysim::jit
