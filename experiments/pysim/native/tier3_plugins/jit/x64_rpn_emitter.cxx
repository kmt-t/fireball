/** @file @brief x86-64 ABI ポリシーに基づく RPN コード生成器の実装。 */
#include "x64_rpn_emitter.hxx"

#if FB_CONF_JIT_ENABLE_RPN

#include <bit>
#include <cassert>

#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"

namespace fireball::pysim::jit {
namespace {

constexpr std::uint32_t kI32ConstDispMax = 127;
constexpr std::uint8_t kOpAndRmReg = 0x20u;
constexpr std::uint8_t kOpOrRmReg = 0x08u;
constexpr std::uint8_t kOpCmpRmReg = 0x39u;
constexpr std::uint8_t kOpCmpRegRm = 0x3Bu;
constexpr std::uint8_t kAluExtCmp = 7u;
constexpr std::uint8_t kAluExtAnd = 4u;
constexpr std::uint8_t kAluExtXor = 6u;
constexpr std::uint8_t kImm8SignNeg = 0x80u;
constexpr std::uint8_t kImm8SignAbs = 0x7Fu;

std::uint8_t modrm_byte(std::uint8_t mod, std::uint8_t reg_hw, std::uint8_t rm_hw) {
  return static_cast<std::uint8_t>(mod | ((reg_hw & 7u) << 3) | (rm_hw & 7u));
}

bool fits_i8(std::int32_t value) { return value >= -128 && value <= 127; }

std::uint8_t gp_hw(std::uint8_t gp_idx) { return active_x64_abi_policy::kGpHwReg[gp_idx]; }

std::uint8_t i32_cmp_cc(std::uint8_t opcode) {
  constexpr std::array<std::uint8_t, 10> kCmpCc = {
      x64_encoding::kCcEqual,          // kI32Eq (0x46)
      x64_encoding::kCcNotEqual,       // kI32Ne
      x64_encoding::kCcLess,           // kI32LtS
      x64_encoding::kCcBelow,          // kI32LtU
      x64_encoding::kCcGreater,        // kI32GtS
      x64_encoding::kCcAbove,          // kI32GtU
      x64_encoding::kCcLessOrEqual,    // kI32LeS
      x64_encoding::kCcBelowOrEqual,   // kI32LeU
      x64_encoding::kCcGreaterOrEqual, // kI32GeS
      x64_encoding::kCcAboveOrEqual,   // kI32GeU (0x4F)
  };
  assert(opcode >= kI32Eq && opcode <= kI32GeU);
  return kCmpCc[opcode - kI32Eq];
}

std::uint64_t i32_to_f64_bits(std::uint32_t imm, bool is_signed) {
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

} // namespace

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_u8(std::uint8_t byte) {
  builder.emit_bytes(std::span<const std::uint8_t>(&byte, 1));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_u32(std::uint32_t value) {
  const std::array<std::uint8_t, 4> bytes = {
      static_cast<std::uint8_t>(value),
      static_cast<std::uint8_t>(value >> 8),
      static_cast<std::uint8_t>(value >> 16),
      static_cast<std::uint8_t>(value >> 24),
  };
  builder.emit_bytes(bytes);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_u64(std::uint64_t value) {
  emit_u32(static_cast<std::uint32_t>(value));
  emit_u32(static_cast<std::uint32_t>(value >> 32));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_rex(bool wide, std::uint8_t reg_hw, std::uint8_t rm_hw) {
  const auto rex = static_cast<std::uint8_t>(
      x64_encoding::kRexBase | (wide ? x64_encoding::kRexW : 0u) |
      (reg_hw >= 8u ? x64_encoding::kRexR : 0u) | (rm_hw >= 8u ? x64_encoding::kRexB : 0u));
  if (rex != x64_encoding::kRexBase) {
    emit_u8(rex);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_modrm_mem(std::uint8_t reg_hw, std::uint8_t base_hw,
                                                std::int32_t disp) {
  assert((base_hw & 7u) != 4u && (base_hw & 7u) != 5u);
  if (fits_i8(disp)) {
    emit_u8(modrm_byte(x64_encoding::kModDisp8, reg_hw, base_hw));
    emit_u8(static_cast<std::uint8_t>(static_cast<std::int8_t>(disp)));
  } else {
    emit_u8(modrm_byte(x64_encoding::kModDisp32, reg_hw, base_hw));
    emit_u32(static_cast<std::uint32_t>(disp));
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_modrm_mem_u32(std::uint8_t reg_hw, std::uint8_t base_hw,
                                                    std::uint32_t disp) {
  assert((base_hw & 7u) != 4u && (base_hw & 7u) != 5u);
  if (disp <= kI32ConstDispMax) {
    emit_u8(modrm_byte(x64_encoding::kModDisp8, reg_hw, base_hw));
    emit_u8(static_cast<std::uint8_t>(disp));
  } else {
    emit_u8(modrm_byte(x64_encoding::kModDisp32, reg_hw, base_hw));
    emit_u32(disp);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_gp_rr(bool wide, std::uint8_t opcode, std::uint8_t reg_hw,
                                            std::uint8_t rm_hw) {
  emit_rex(wide, reg_hw, rm_hw);
  emit_u8(opcode);
  emit_u8(modrm_byte(x64_encoding::kModReg, reg_hw, rm_hw));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_gp_mem(bool wide, std::uint8_t opcode, std::uint8_t reg_hw,
                                             std::uint8_t base_hw, std::int32_t disp) {
  emit_rex(wide, reg_hw, base_hw);
  emit_u8(opcode);
  emit_modrm_mem(reg_hw, base_hw, disp);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_gp_mem_u32(bool wide, std::uint8_t opcode,
                                                 std::uint8_t reg_hw, std::uint8_t base_hw,
                                                 std::uint32_t disp) {
  emit_rex(wide, reg_hw, base_hw);
  emit_u8(opcode);
  emit_modrm_mem_u32(reg_hw, base_hw, disp);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_sse_rr(std::uint8_t prefix, std::uint8_t opcode,
                                             std::uint8_t reg_xmm, std::uint8_t rm_xmm) {
  emit_u8(prefix);
  emit_rex(false, reg_xmm, rm_xmm);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(opcode);
  emit_u8(modrm_byte(x64_encoding::kModReg, reg_xmm, rm_xmm));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_sse_mem(std::uint8_t prefix, std::uint8_t opcode,
                                              std::uint8_t reg_xmm, std::uint8_t base_hw,
                                              std::int32_t disp) {
  emit_u8(prefix);
  emit_rex(false, reg_xmm, base_hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(opcode);
  emit_modrm_mem(reg_xmm, base_hw, disp);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_sse_mem_u32(std::uint8_t prefix, std::uint8_t opcode,
                                                  std::uint8_t reg_xmm, std::uint8_t base_hw,
                                                  std::uint32_t disp) {
  emit_u8(prefix);
  emit_rex(false, reg_xmm, base_hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(opcode);
  emit_modrm_mem_u32(reg_xmm, base_hw, disp);
}

template <x64_abi_policy_concept AbiPolicy> void x64_rpn_codegen<AbiPolicy>::ensure_local_base() {
  if (r11_has_local_base) {
    return;
  }
  constexpr auto off =
      static_cast<std::int32_t>(offsetof(fireball_execution_context_native, current_local_base));
  static_assert(offsetof(fireball_execution_context_native, current_local_base) <= 127);
  emit_gp_mem(true, x64_encoding::kOpMovLoad, AbiPolicy::kLocalBaseReg, AbiPolicy::kContextReg, off);
  r11_has_local_base = true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_add_sp(std::int32_t delta) {
  if (delta == 0) {
    return;
  }
  if (fits_i8(delta)) {
    emit_gp_rr(true, x64_encoding::kOpAluRmImm8, 0, AbiPolicy::kSpReg);
    emit_u8(static_cast<std::uint8_t>(static_cast<std::int8_t>(delta)));
  } else {
    emit_gp_rr(true, x64_encoding::kOpAluRmImm32, 0, AbiPolicy::kSpReg);
    emit_u32(static_cast<std::uint32_t>(delta));
  }
}

template <x64_abi_policy_concept AbiPolicy> std::uint8_t x64_rpn_codegen<AbiPolicy>::alloc_xmm() {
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

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::free_xmm(std::uint8_t reg) {
  xmm_used_mask &= static_cast<std::uint8_t>(~(1u << reg));
}

template <x64_abi_policy_concept AbiPolicy> std::uint8_t x64_rpn_codegen<AbiPolicy>::alloc_gp() {
  for (std::uint8_t r = 0; r < kGpCount; ++r) {
    if ((gp_used_mask & (1u << r)) == 0) {
      gp_used_mask |= static_cast<std::uint8_t>(1u << r);
      return r;
    }
  }
  flush();
  gp_used_mask = 1u;
  return 0;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::free_gp(std::uint8_t reg) {
  gp_used_mask &= static_cast<std::uint8_t>(~(1u << reg));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::spill_local_reads(std::uint32_t local_off,
                                                   std::uint32_t write_bytes) {
  for (std::uint8_t i = 0; i < top; ++i) {
    if (stack[i].loc == rpn_loc::f64_local && stack[i].offset < local_off + write_bytes &&
        local_off < stack[i].offset + 8u) {
      if (xmm_used_mask == ((1u << kXmmCount) - 1u)) {
        flush();
        return;
      }
      const auto reg = alloc_xmm();
      emit_movsd_local(reg, stack[i].offset, false);
      stack[i] = {rpn_loc::xmm, reg, 0, 0};
    } else if (stack[i].loc == rpn_loc::i32_local && stack[i].offset < local_off + write_bytes &&
               local_off < stack[i].offset + 4u) {
      if (gp_used_mask == kAllGpMask) {
        flush();
        return;
      }
      const auto reg = alloc_gp();
      emit_mov_gp_local(reg, stack[i].offset, false);
      stack[i] = {rpn_loc::gp, reg, 0, 0};
    }
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_movsd_local(std::uint8_t xmm, std::uint32_t local_off,
                                                  bool store) {
  ensure_local_base();
  const auto op = store ? x64_encoding::kSseMovsdStore : x64_encoding::kSseMovsdLoad;
  emit_sse_mem_u32(x64_encoding::kPrefixSd, op, xmm, AbiPolicy::kLocalBaseReg, local_off);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_movsd_sp(std::uint8_t xmm, std::int32_t disp, bool store) {
  const auto op = store ? x64_encoding::kSseMovsdStore : x64_encoding::kSseMovsdLoad;
  emit_sse_mem(x64_encoding::kPrefixSd, op, xmm, AbiPolicy::kSpReg, disp);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_r10_imm64(std::uint64_t imm) {
  if (imm == 0) {
    emit_gp_rr(false, x64_encoding::kOpXor, AbiPolicy::kScratchGpReg, AbiPolicy::kScratchGpReg);
  } else {
    emit_rex(true, 0, AbiPolicy::kScratchGpReg);
    emit_u8(static_cast<std::uint8_t>(x64_encoding::kOpMovImm32RegBase |
                                      (AbiPolicy::kScratchGpReg & 7u)));
    emit_u64(imm);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_load_f64_imm_to_xmm(std::uint8_t xmm, std::uint64_t bits) {
  if (bits == 0) {
    emit_sse_rr(x64_encoding::kPrefix66, x64_encoding::kSseXorpd, xmm, xmm);
  } else {
    emit_mov_r10_imm64(bits);
    emit_u8(x64_encoding::kPrefix66);
    emit_rex(true, xmm, AbiPolicy::kScratchGpReg);
    emit_u8(x64_encoding::kOpTwoByteEscape);
    emit_u8(x64_encoding::kSseMovq);
    emit_u8(modrm_byte(x64_encoding::kModReg, xmm, AbiPolicy::kScratchGpReg));
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_r10d_gp(std::uint8_t gp_idx) {
  emit_gp_rr(false, x64_encoding::kOpMovStore, gp_hw(gp_idx), AbiPolicy::kScratchGpReg);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_eax_gp(std::uint8_t gp_idx) {
  const auto hw = gp_hw(gp_idx);
  if (hw != x64_encoding::kRegRax) {
    emit_gp_rr(false, x64_encoding::kOpMovStore, hw, x64_encoding::kRegRax);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_gp_imm32(std::uint8_t gp_idx, std::uint32_t imm) {
  const auto hw = gp_hw(gp_idx);
  if (imm == 0) {
    emit_gp_rr(false, x64_encoding::kOpXor, hw, hw);
  } else {
    emit_rex(false, 0, hw);
    emit_u8(static_cast<std::uint8_t>(x64_encoding::kOpMovImm32RegBase | (hw & 7u)));
    emit_u32(imm);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_gp_local(std::uint8_t gp_idx, std::uint32_t local_off,
                                                   bool store) {
  ensure_local_base();
  const auto op = store ? x64_encoding::kOpMovStore : x64_encoding::kOpMovLoad;
  emit_gp_mem_u32(false, op, gp_hw(gp_idx), AbiPolicy::kLocalBaseReg, local_off);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_gp_sp(std::uint8_t gp_idx, std::int32_t disp) {
  emit_gp_mem(false, x64_encoding::kOpMovLoad, gp_hw(gp_idx), AbiPolicy::kSpReg, disp);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_mov_sp_imm32(std::int32_t disp, std::uint32_t imm) {
  emit_gp_mem(false, x64_encoding::kOpMovImm32Rm, 0, AbiPolicy::kSpReg, disp);
  emit_u32(imm);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_setcc_movzx_gp(std::uint8_t cc, std::uint8_t gp_idx) {
  const auto hw = gp_hw(gp_idx);
  emit_rex(false, 0, hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(cc);
  emit_u8(modrm_byte(x64_encoding::kModReg, 0, hw));
  emit_rex(false, hw, hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(x64_encoding::kOpMovzxB);
  emit_u8(modrm_byte(x64_encoding::kModReg, hw, hw));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_alu32_imm(std::uint8_t ext, std::uint8_t dst_idx,
                                                std::uint32_t imm) {
  const auto d_hw = gp_hw(dst_idx);
  const auto simm = static_cast<std::int32_t>(imm);
  if (fits_i8(simm)) {
    emit_gp_rr(false, x64_encoding::kOpAluRmImm8, ext, d_hw);
    emit_u8(static_cast<std::uint8_t>(static_cast<std::int8_t>(simm)));
  } else {
    emit_gp_rr(false, x64_encoding::kOpAluRmImm32, ext, d_hw);
    emit_u32(imm);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::flush_slot(const rpn_slot &slot, std::int32_t &disp) {
  if (slot.loc == rpn_loc::xmm) {
    emit_movsd_sp(slot.reg, disp, true);
    disp += 8;
  } else if (slot.loc == rpn_loc::f64_local) {
    emit_movsd_local(kScratchXmm, slot.offset, false);
    emit_movsd_sp(kScratchXmm, disp, true);
    disp += 8;
  } else if (slot.loc == rpn_loc::f64_imm || slot.loc == rpn_loc::i64_imm) {
    emit_mov_r10_imm64(slot.imm);
    emit_gp_mem(true, x64_encoding::kOpMovStore, AbiPolicy::kScratchGpReg, AbiPolicy::kSpReg, disp);
    disp += 8;
  } else if (slot.loc == rpn_loc::i32_local) {
    ensure_local_base();
    emit_gp_mem_u32(false, x64_encoding::kOpMovLoad, AbiPolicy::kScratchGpReg,
                    AbiPolicy::kLocalBaseReg, slot.offset);
    emit_gp_mem(false, x64_encoding::kOpMovStore, AbiPolicy::kScratchGpReg, AbiPolicy::kSpReg, disp);
    disp += 4;
  } else if (slot.loc == rpn_loc::gp) {
    emit_gp_mem(false, x64_encoding::kOpMovStore, gp_hw(slot.reg), AbiPolicy::kSpReg, disp);
    disp += 4;
  } else {
    emit_mov_sp_imm32(disp, static_cast<std::uint32_t>(slot.imm));
    disp += 4;
  }
}

template <x64_abi_policy_concept AbiPolicy> void x64_rpn_codegen<AbiPolicy>::flush() {
  if (top == 0) {
    return;
  }
  std::int32_t disp = 0;
  for (std::uint8_t i = 0; i < top; ++i) {
    flush_slot(stack[i], disp);
  }
  emit_add_sp(disp);
  top = 0;
  xmm_used_mask = 0;
  gp_used_mask = 0;
}

template <x64_abi_policy_concept AbiPolicy> bool x64_rpn_codegen<AbiPolicy>::flush_for_branch() {
  if (top == 0) {
    return false;
  }
  const auto cond = stack[top - 1];
  if (cond.loc != rpn_loc::gp && cond.loc != rpn_loc::i32_imm && cond.loc != rpn_loc::i32_local) {
    flush();
    return false;
  }
  --top;
  if (cond.loc == rpn_loc::gp) {
    free_gp(cond.reg);
  }
  flush();
  if (cond.loc == rpn_loc::gp) {
    emit_mov_eax_gp(cond.reg);
  } else if (cond.loc == rpn_loc::i32_imm) {
    emit_mov_gp_imm32(0, static_cast<std::uint32_t>(cond.imm));
  } else {
    emit_mov_gp_local(0, cond.offset, false);
  }
  return true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_slot(rpn_slot slot) {
  if (top == kStackCap) {
    flush();
  }
  stack[top++] = slot;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_f64_local(std::uint32_t offset) {
  push_slot({rpn_loc::f64_local, 0, offset, 0});
}
template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_i32_local(std::uint32_t offset) {
  push_slot({rpn_loc::i32_local, 0, offset, 0});
}
template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_i32_const(std::uint32_t imm) {
  push_slot({rpn_loc::i32_imm, 0, 0, imm});
}
template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_f32_const(std::uint32_t bits) {
  push_slot({rpn_loc::f32_imm, 0, 0, bits});
}
template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_i64_const(std::uint64_t imm) {
  push_slot({rpn_loc::i64_imm, 0, 0, imm});
}
template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::push_f64_const(std::uint64_t bits) {
  push_slot({rpn_loc::f64_imm, 0, 0, bits});
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_store_from_slot(std::uint32_t offset, bool is_tee,
                                                          const rpn_slot &src) {
  if (src.loc == rpn_loc::xmm) {
    emit_movsd_local(src.reg, offset, true);
    if (!is_tee) {
      free_xmm(src.reg);
      --top;
    }
    return;
  }
  const bool has_free_xmm = xmm_used_mask != ((1u << kXmmCount) - 1u);
  const bool cache_result = has_free_xmm && (is_tee || src.loc != rpn_loc::f64_imm);
  const std::uint8_t reg = cache_result ? alloc_xmm() : kScratchXmm;
  if (src.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(reg, src.imm);
  } else {
    emit_movsd_local(reg, src.offset, false);
  }
  emit_movsd_local(reg, offset, true);
  if (is_tee && cache_result) {
    stack[top - 1] = {rpn_loc::xmm, reg, 0, 0};
  } else {
    if (cache_result) {
      free_xmm(reg);
    }
    if (!is_tee) {
      --top;
    }
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_local_store(std::uint32_t offset, bool is_tee) {
  spill_local_reads(offset, 8);
  if (top > 0) {
    emit_f64_store_from_slot(offset, is_tee, stack[top - 1]);
    return;
  }
  emit_movsd_sp(kScratchXmm, -8, false);
  emit_movsd_local(kScratchXmm, offset, true);
  if (!is_tee) {
    emit_add_sp(-8);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_local_store(std::uint32_t offset, bool is_tee) {
  spill_local_reads(offset, 4);
  if (top == 0) {
    emit_mov_gp_sp(0, -4);
    emit_mov_gp_local(0, offset, true);
    if (!is_tee) {
      emit_add_sp(-4);
    }
    return;
  }
  const auto &src = stack[top - 1];
  if (src.loc == rpn_loc::gp) {
    emit_mov_gp_local(src.reg, offset, true);
    if (!is_tee) {
      free_gp(src.reg);
    }
  } else if (src.loc == rpn_loc::i32_imm) {
    ensure_local_base();
    emit_gp_mem_u32(false, x64_encoding::kOpMovImm32Rm, 0, AbiPolicy::kLocalBaseReg, offset);
    emit_u32(static_cast<std::uint32_t>(src.imm));
  } else {
    ensure_local_base();
    emit_gp_mem_u32(false, x64_encoding::kOpMovLoad, AbiPolicy::kScratchGpReg,
                    AbiPolicy::kLocalBaseReg, src.offset);
    emit_gp_mem_u32(false, x64_encoding::kOpMovStore, AbiPolicy::kScratchGpReg,
                    AbiPolicy::kLocalBaseReg, offset);
  }
  if (!is_tee) {
    --top;
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_binop_rhs(std::uint8_t sse_op, std::uint8_t dst,
                                                    const rpn_slot &rhs) {
  if (rhs.loc == rpn_loc::xmm) {
    emit_sse_rr(x64_encoding::kPrefixSd, sse_op, dst, rhs.reg);
    free_xmm(rhs.reg);
  } else if (rhs.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(kScratchXmm, rhs.imm);
    emit_sse_rr(x64_encoding::kPrefixSd, sse_op, dst, kScratchXmm);
  } else {
    ensure_local_base();
    emit_sse_mem_u32(x64_encoding::kPrefixSd, sse_op, dst, AbiPolicy::kLocalBaseReg, rhs.offset);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_binop_mem(std::uint8_t sse_op, bool rhs_in_mem,
                                                    const rpn_slot &rhs) {
  const auto dst = alloc_xmm();
  if (rhs_in_mem) {
    emit_movsd_sp(dst, -16, false);
    emit_sse_mem(x64_encoding::kPrefixSd, sse_op, dst, AbiPolicy::kSpReg, -8);
    emit_add_sp(-16);
    stack[top++] = {rpn_loc::xmm, dst, 0, 0};
    return;
  }
  emit_movsd_sp(dst, -8, false);
  emit_add_sp(-8);
  emit_f64_binop_rhs(sse_op, dst, rhs);
  stack[top++] = {rpn_loc::xmm, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_binop(std::uint8_t sse_op) {
  if (xmm_used_mask == ((1u << kXmmCount) - 1u) &&
      (top < 2 || stack[top - 2].loc != rpn_loc::xmm)) {
    flush();
  }
  const bool rhs_in_mem = top == 0;
  const rpn_slot rhs = rhs_in_mem ? rpn_slot{} : stack[--top];
  if (top == 0) {
    emit_f64_binop_mem(sse_op, rhs_in_mem, rhs);
    return;
  }
  const auto lhs = stack[--top];
  const std::uint8_t dst = lhs.loc == rpn_loc::xmm ? lhs.reg : alloc_xmm();
  if (lhs.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(dst, lhs.imm);
  } else if (lhs.loc != rpn_loc::xmm) {
    emit_movsd_local(dst, lhs.offset, false);
  }
  emit_f64_binop_rhs(sse_op, dst, rhs);
  stack[top++] = {rpn_loc::xmm, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy> void x64_rpn_codegen<AbiPolicy>::emit_f64_sqrt() {
  if (top > 0 && stack[top - 1].loc == rpn_loc::xmm) {
    emit_sse_rr(x64_encoding::kPrefixSd, x64_encoding::kSseSqrtsd, stack[top - 1].reg,
                stack[top - 1].reg);
    return;
  }
  if (top > 0 && xmm_used_mask == ((1u << kXmmCount) - 1u)) {
    flush();
  }
  const auto dst = alloc_xmm();
  if (top == 0) {
    emit_movsd_sp(dst, -8, false);
    emit_add_sp(-8);
    emit_sse_rr(x64_encoding::kPrefixSd, x64_encoding::kSseSqrtsd, dst, dst);
    stack[top++] = {rpn_loc::xmm, dst, 0, 0};
    return;
  }
  auto &slot = stack[top - 1];
  if (slot.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(dst, slot.imm);
  } else {
    emit_movsd_local(dst, slot.offset, false);
  }
  emit_sse_rr(x64_encoding::kPrefixSd, x64_encoding::kSseSqrtsd, dst, dst);
  slot = {rpn_loc::xmm, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
bool x64_rpn_codegen<AbiPolicy>::try_drop(std::uint8_t width) {
  if (top == 0) {
    return false;
  }
  const auto &slot = stack[top - 1];
  const std::uint8_t slot_width = (slot.loc == rpn_loc::xmm || slot.loc == rpn_loc::f64_local ||
                                   slot.loc == rpn_loc::f64_imm || slot.loc == rpn_loc::i64_imm)
                                      ? 2u
                                      : 1u;
  if (slot_width != width) {
    return false;
  }
  if (slot.loc == rpn_loc::xmm) {
    free_xmm(slot.reg);
  } else if (slot.loc == rpn_loc::gp) {
    free_gp(slot.reg);
  }
  --top;
  return true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::load_i32_operand_to_r10(bool is_signed) {
  const auto op = is_signed ? x64_encoding::kOpMovsxd : x64_encoding::kOpMovLoad;
  if (top == 0) {
    emit_gp_mem(is_signed, op, AbiPolicy::kScratchGpReg, AbiPolicy::kSpReg, -4);
    emit_add_sp(-4);
    return;
  }
  const auto src = stack[--top];
  if (src.loc == rpn_loc::gp) {
    const auto hw = gp_hw(src.reg);
    if (is_signed) {
      emit_gp_rr(true, x64_encoding::kOpMovsxd, AbiPolicy::kScratchGpReg, hw);
    } else {
      emit_gp_rr(false, x64_encoding::kOpMovStore, hw, AbiPolicy::kScratchGpReg);
    }
    free_gp(src.reg);
  } else {
    ensure_local_base();
    emit_gp_mem_u32(is_signed, op, AbiPolicy::kScratchGpReg, AbiPolicy::kLocalBaseReg, src.offset);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_convert_i32(bool is_signed) {
  if (top > 0 && stack[top - 1].loc == rpn_loc::i32_imm) {
    const auto imm = static_cast<std::uint32_t>(stack[--top].imm);
    push_f64_const(i32_to_f64_bits(imm, is_signed));
    return;
  }
  if (xmm_used_mask == ((1u << kXmmCount) - 1u)) {
    flush();
  }
  load_i32_operand_to_r10(is_signed);
  const auto dst = alloc_xmm();
  emit_u8(x64_encoding::kPrefixSd);
  emit_rex(true, dst, AbiPolicy::kScratchGpReg);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(x64_encoding::kSseCvtsi2sd);
  emit_u8(modrm_byte(x64_encoding::kModReg, dst, AbiPolicy::kScratchGpReg));
  stack[top++] = {rpn_loc::xmm, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_cmp_operands_stack(bool swapped) {
  const auto rhs = stack[--top];
  const auto lhs = stack[--top];
  const auto &first = swapped ? rhs : lhs;
  const auto &second = swapped ? lhs : rhs;
  std::uint8_t sscratch = kScratchXmm;
  if (first.loc != rpn_loc::xmm && second.loc == rpn_loc::f64_imm) {
    sscratch = alloc_xmm();
  }
  std::uint8_t freg = kScratchXmm;
  if (first.loc == rpn_loc::xmm) {
    freg = first.reg;
  } else if (first.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(kScratchXmm, first.imm);
  } else {
    emit_movsd_local(kScratchXmm, first.offset, false);
  }
  if (second.loc == rpn_loc::xmm) {
    emit_sse_rr(x64_encoding::kPrefix66, x64_encoding::kSseUcomisd, freg, second.reg);
  } else if (second.loc == rpn_loc::f64_imm) {
    emit_load_f64_imm_to_xmm(sscratch, second.imm);
    emit_sse_rr(x64_encoding::kPrefix66, x64_encoding::kSseUcomisd, freg, sscratch);
    if (sscratch != kScratchXmm) {
      free_xmm(sscratch);
    }
  } else {
    ensure_local_base();
    emit_sse_mem_u32(x64_encoding::kPrefix66, x64_encoding::kSseUcomisd, freg,
                     AbiPolicy::kLocalBaseReg, second.offset);
  }
  if (lhs.loc == rpn_loc::xmm) {
    free_xmm(lhs.reg);
  }
  if (rhs.loc == rpn_loc::xmm) {
    free_xmm(rhs.reg);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_cmp_operands_mem(bool swapped) {
  emit_movsd_sp(kScratchXmm, swapped ? -8 : -16, false);
  const std::int32_t other_disp = swapped ? -16 : -8;
  emit_sse_mem(x64_encoding::kPrefix66, x64_encoding::kSseUcomisd, kScratchXmm, AbiPolicy::kSpReg,
               other_disp);
  emit_add_sp(-16);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_cmp_setcc(std::uint8_t opcode, std::uint8_t dst) {
  if (opcode != kF64Eq && opcode != kF64Ne) {
    const std::uint8_t cc = (opcode == kF64Lt || opcode == kF64Gt) ? x64_encoding::kCcAbove
                                                                    : x64_encoding::kCcAboveOrEqual;
    emit_setcc_movzx_gp(cc, dst);
    return;
  }
  const auto hw = gp_hw(dst);
  const std::uint8_t cc_main = (opcode == kF64Eq) ? x64_encoding::kCcEqual : x64_encoding::kCcNotEqual;
  const std::uint8_t cc_par =
      (opcode == kF64Eq) ? x64_encoding::kCcParityOdd : x64_encoding::kCcParityEven;
  const std::uint8_t op_comb = (opcode == kF64Eq) ? kOpAndRmReg : kOpOrRmReg;
  emit_rex(false, 0, hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(cc_main);
  emit_u8(modrm_byte(x64_encoding::kModReg, 0, hw));
  emit_rex(false, 0, AbiPolicy::kScratchGpReg);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(cc_par);
  emit_u8(modrm_byte(x64_encoding::kModReg, 0, AbiPolicy::kScratchGpReg));
  emit_gp_rr(false, op_comb, AbiPolicy::kScratchGpReg, hw);
  emit_rex(false, hw, hw);
  emit_u8(x64_encoding::kOpTwoByteEscape);
  emit_u8(x64_encoding::kOpMovzxB);
  emit_u8(modrm_byte(x64_encoding::kModReg, hw, hw));
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_cmp(std::uint8_t opcode) {
  if (gp_used_mask == kAllGpMask || top < 2) {
    flush();
  }
  const bool swapped = opcode == kF64Lt || opcode == kF64Le;
  if (top >= 2) {
    emit_f64_cmp_operands_stack(swapped);
  } else {
    emit_f64_cmp_operands_mem(swapped);
  }
  const auto dst = alloc_gp();
  emit_f64_cmp_setcc(opcode, dst);
  stack[top++] = {rpn_loc::gp, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::flush_if_no_gp_operand() {
  const bool has_gp = (top >= 1 && stack[top - 1].loc == rpn_loc::gp) ||
                      (top >= 2 && stack[top - 2].loc == rpn_loc::gp);
  if (gp_used_mask == kAllGpMask && !has_gp) {
    flush();
  }
}

template <x64_abi_policy_concept AbiPolicy>
std::uint8_t x64_rpn_codegen<AbiPolicy>::prepare_i32_lhs_dst(bool rhs_in_mem, const rpn_slot &rhs,
                                                             bool &rhs_saved_r10) {
  if (top > 0) {
    const auto lhs = stack[--top];
    if (lhs.loc == rpn_loc::gp) {
      return lhs.reg;
    }
    if (!rhs_in_mem && rhs.loc == rpn_loc::gp && gp_used_mask == kAllGpMask) {
      emit_mov_r10d_gp(rhs.reg);
      free_gp(rhs.reg);
      rhs_saved_r10 = true;
    }
    const auto dst = alloc_gp();
    if (lhs.loc == rpn_loc::i32_imm) {
      emit_mov_gp_imm32(dst, static_cast<std::uint32_t>(lhs.imm));
    } else {
      emit_mov_gp_local(dst, lhs.offset, false);
    }
    return dst;
  }
  if (!rhs_in_mem && rhs.loc == rpn_loc::gp && gp_used_mask == kAllGpMask) {
    emit_mov_r10d_gp(rhs.reg);
    free_gp(rhs.reg);
    rhs_saved_r10 = true;
  }
  const auto dst = alloc_gp();
  emit_mov_gp_sp(dst, rhs_in_mem ? -8 : -4);
  emit_add_sp(rhs_in_mem ? -8 : -4);
  return dst;
}

template <x64_abi_policy_concept AbiPolicy>
bool x64_rpn_codegen<AbiPolicy>::try_fold_i32_binop(std::uint8_t opcode) {
  if (top < 2 || stack[top - 1].loc != rpn_loc::i32_imm ||
      stack[top - 2].loc != rpn_loc::i32_imm) {
    return false;
  }
  const auto b = static_cast<std::uint32_t>(stack[--top].imm);
  const auto a = static_cast<std::uint32_t>(stack[--top].imm);
  std::uint32_t r = a ^ b;
  if (opcode == kI32Add) {
    r = a + b;
  } else if (opcode == kI32Sub) {
    r = a - b;
  } else if (opcode == kI32Mul) {
    r = a * b;
  } else if (opcode == kI32And) {
    r = a & b;
  } else if (opcode == kI32Or) {
    r = a | b;
  }
  push_i32_const(r);
  return true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_mul_rhs(std::uint8_t dst, bool rhs_in_mem,
                                                  bool rhs_saved_r10, const rpn_slot &rhs) {
  const auto d_hw = gp_hw(dst);
  if (rhs_in_mem) {
    emit_rex(false, d_hw, AbiPolicy::kSpReg);
    emit_u8(x64_encoding::kOpTwoByteEscape);
    emit_u8(x64_encoding::kOpImulRr);
    emit_modrm_mem(d_hw, AbiPolicy::kSpReg, 4);
  } else if (rhs_saved_r10) {
    emit_rex(false, d_hw, AbiPolicy::kScratchGpReg);
    emit_u8(x64_encoding::kOpTwoByteEscape);
    emit_u8(x64_encoding::kOpImulRr);
    emit_u8(modrm_byte(x64_encoding::kModReg, d_hw, AbiPolicy::kScratchGpReg));
  } else if (rhs.loc == rpn_loc::gp) {
    const auto s_hw = gp_hw(rhs.reg);
    emit_rex(false, d_hw, s_hw);
    emit_u8(x64_encoding::kOpTwoByteEscape);
    emit_u8(x64_encoding::kOpImulRr);
    emit_u8(modrm_byte(x64_encoding::kModReg, d_hw, s_hw));
    free_gp(rhs.reg);
  } else if (rhs.loc == rpn_loc::i32_imm) {
    const auto imm = static_cast<std::uint32_t>(rhs.imm);
    const auto simm = static_cast<std::int32_t>(imm);
    emit_rex(false, d_hw, d_hw);
    emit_u8(fits_i8(simm) ? x64_encoding::kOpImulImm8 : x64_encoding::kOpImulImm32);
    emit_u8(modrm_byte(x64_encoding::kModReg, d_hw, d_hw));
    fits_i8(simm) ? emit_u8(static_cast<std::uint8_t>(static_cast<std::int8_t>(simm)))
                  : emit_u32(imm);
  } else {
    ensure_local_base();
    emit_rex(false, d_hw, AbiPolicy::kLocalBaseReg);
    emit_u8(x64_encoding::kOpTwoByteEscape);
    emit_u8(x64_encoding::kOpImulRr);
    emit_modrm_mem_u32(d_hw, AbiPolicy::kLocalBaseReg, rhs.offset);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_alu_rhs(std::uint8_t opcode, std::uint8_t dst,
                                                  bool rhs_in_mem, bool rhs_saved_r10,
                                                  const rpn_slot &rhs) {
  const auto d_hw = gp_hw(dst);
  const std::uint8_t ext = (opcode == kI32Add) ? 0u
                           : (opcode == kI32Or) ? 1u
                           : (opcode == kI32And) ? 4u
                           : (opcode == kI32Sub) ? 5u
                                                : 6u;
  const auto alu_op = static_cast<std::uint8_t>((ext << 3) | 1u);
  if (rhs_in_mem) {
    emit_gp_mem(false, static_cast<std::uint8_t>(alu_op + 2u), d_hw, AbiPolicy::kSpReg, 4);
  } else if (rhs_saved_r10) {
    emit_gp_rr(false, alu_op, AbiPolicy::kScratchGpReg, d_hw);
  } else if (rhs.loc == rpn_loc::gp) {
    emit_gp_rr(false, alu_op, gp_hw(rhs.reg), d_hw);
    free_gp(rhs.reg);
  } else if (rhs.loc == rpn_loc::i32_imm) {
    emit_alu32_imm(ext, dst, static_cast<std::uint32_t>(rhs.imm));
  } else {
    ensure_local_base();
    emit_gp_mem_u32(false, static_cast<std::uint8_t>(alu_op + 2u), d_hw, AbiPolicy::kLocalBaseReg,
                    rhs.offset);
  }
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_binop(std::uint8_t opcode) {
  if (try_fold_i32_binop(opcode)) {
    return;
  }
  flush_if_no_gp_operand();
  const bool rhs_in_mem = top == 0;
  const rpn_slot rhs = rhs_in_mem ? rpn_slot{} : stack[--top];
  bool rhs_saved_r10 = false;
  const auto dst = prepare_i32_lhs_dst(rhs_in_mem, rhs, rhs_saved_r10);
  if (opcode == kI32Mul) {
    emit_i32_mul_rhs(dst, rhs_in_mem, rhs_saved_r10, rhs);
  } else {
    emit_i32_alu_rhs(opcode, dst, rhs_in_mem, rhs_saved_r10, rhs);
  }
  stack[top++] = {rpn_loc::gp, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy> void x64_rpn_codegen<AbiPolicy>::emit_i32_eqz() {
  if (top > 0 && stack[top - 1].loc == rpn_loc::i32_imm) {
    stack[top - 1].imm = (static_cast<std::uint32_t>(stack[top - 1].imm) == 0) ? 1u : 0u;
    return;
  }
  if (gp_used_mask == kAllGpMask && (top == 0 || stack[top - 1].loc != rpn_loc::gp)) {
    flush();
  }
  std::uint8_t dst = 0;
  if (top > 0) {
    const auto src = stack[--top];
    if (src.loc == rpn_loc::gp) {
      dst = src.reg;
    } else {
      dst = alloc_gp();
      emit_mov_gp_local(dst, src.offset, false);
    }
  } else {
    dst = alloc_gp();
    emit_mov_gp_sp(dst, -4);
    emit_add_sp(-4);
  }
  const auto d_hw = gp_hw(dst);
  emit_gp_rr(false, x64_encoding::kOpTest, d_hw, d_hw);
  emit_setcc_movzx_gp(x64_encoding::kCcEqual, dst);
  stack[top++] = {rpn_loc::gp, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
bool x64_rpn_codegen<AbiPolicy>::try_fold_i32_cmp(std::uint8_t opcode) {
  if (top < 2 || stack[top - 1].loc != rpn_loc::i32_imm ||
      stack[top - 2].loc != rpn_loc::i32_imm) {
    return false;
  }
  const auto b = static_cast<std::uint32_t>(stack[--top].imm);
  const auto a = static_cast<std::uint32_t>(stack[--top].imm);
  const auto sa = static_cast<std::int32_t>(a);
  const auto sb = static_cast<std::int32_t>(b);
  const std::array<bool, 10> kResults = {
      a == b, a != b, sa < sb, a < b, sa > sb, a > b, sa <= sb, a <= b, sa >= sb, a >= b};
  push_i32_const(kResults[opcode - kI32Eq] ? 1u : 0u);
  return true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_cmp(std::uint8_t opcode) {
  if (try_fold_i32_cmp(opcode)) {
    return;
  }
  flush_if_no_gp_operand();
  const bool rhs_in_mem = top == 0;
  const rpn_slot rhs = rhs_in_mem ? rpn_slot{} : stack[--top];
  bool rhs_saved_r10 = false;
  const auto dst = prepare_i32_lhs_dst(rhs_in_mem, rhs, rhs_saved_r10);
  const auto d_hw = gp_hw(dst);
  if (rhs_in_mem) {
    emit_gp_mem(false, kOpCmpRegRm, d_hw, AbiPolicy::kSpReg, 4);
  } else if (rhs_saved_r10) {
    emit_gp_rr(false, kOpCmpRmReg, AbiPolicy::kScratchGpReg, d_hw);
  } else if (rhs.loc == rpn_loc::gp) {
    emit_gp_rr(false, kOpCmpRmReg, gp_hw(rhs.reg), d_hw);
    free_gp(rhs.reg);
  } else if (rhs.loc == rpn_loc::i32_imm) {
    emit_alu32_imm(kAluExtCmp, dst, static_cast<std::uint32_t>(rhs.imm));
  } else {
    ensure_local_base();
    emit_gp_mem_u32(false, kOpCmpRegRm, d_hw, AbiPolicy::kLocalBaseReg, rhs.offset);
  }
  emit_setcc_movzx_gp(i32_cmp_cc(opcode), dst);
  stack[top++] = {rpn_loc::gp, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
bool x64_rpn_codegen<AbiPolicy>::try_fold_i32_shift(std::uint8_t opcode) {
  if (top < 2 || stack[top - 1].loc != rpn_loc::i32_imm ||
      stack[top - 2].loc != rpn_loc::i32_imm) {
    return false;
  }
  const auto b = static_cast<std::uint32_t>(stack[--top].imm) & 31u;
  const auto a = static_cast<std::uint32_t>(stack[--top].imm);
  const auto r = (opcode == kI32Shl)    ? (a << b)
                 : (opcode == kI32ShrS) ? static_cast<std::uint32_t>(static_cast<std::int32_t>(a) >> b)
                                        : (a >> b);
  push_i32_const(r);
  return true;
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_shift_var(std::uint8_t d_hw, std::uint8_t modrm,
                                                    bool rhs_in_mem, bool rhs_saved_r10,
                                                    const rpn_slot &rhs) {
  if (!rhs_in_mem && (rhs_saved_r10 || rhs.loc == rpn_loc::gp)) {
    if (!rhs_saved_r10) {
      emit_mov_r10d_gp(rhs.reg);
      free_gp(rhs.reg);
    }
    emit_gp_rr(true, x64_encoding::kOpXchg, x64_encoding::kRegRcx, AbiPolicy::kScratchGpReg);
    emit_rex(false, 0, d_hw);
    emit_u8(x64_encoding::kOpShiftCl);
    emit_u8(modrm);
    emit_gp_rr(true, x64_encoding::kOpMovStore, AbiPolicy::kScratchGpReg, x64_encoding::kRegRcx);
    return;
  }
  emit_gp_rr(true, x64_encoding::kOpMovStore, x64_encoding::kRegRcx, AbiPolicy::kScratchGpReg);
  if (rhs_in_mem) {
    emit_gp_mem(false, x64_encoding::kOpMovLoad, x64_encoding::kRegRcx, AbiPolicy::kSpReg, 4);
  } else {
    ensure_local_base();
    emit_gp_mem_u32(false, x64_encoding::kOpMovLoad, x64_encoding::kRegRcx,
                    AbiPolicy::kLocalBaseReg, rhs.offset);
  }
  emit_rex(false, 0, d_hw);
  emit_u8(x64_encoding::kOpShiftCl);
  emit_u8(modrm);
  emit_gp_rr(true, x64_encoding::kOpMovStore, AbiPolicy::kScratchGpReg, x64_encoding::kRegRcx);
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_i32_shift(std::uint8_t opcode) {
  if (try_fold_i32_shift(opcode)) {
    return;
  }
  flush_if_no_gp_operand();
  const bool rhs_in_mem = top == 0;
  const rpn_slot rhs = rhs_in_mem ? rpn_slot{} : stack[--top];
  bool rhs_saved_r10 = false;
  const auto dst = prepare_i32_lhs_dst(rhs_in_mem, rhs, rhs_saved_r10);
  const auto d_hw = gp_hw(dst);
  const std::uint8_t ext = (opcode == kI32Shl) ? 4u : (opcode == kI32ShrU ? 5u : 7u);
  const auto modrm = modrm_byte(x64_encoding::kModReg, ext, d_hw);
  if (!rhs_in_mem && rhs.loc == rpn_loc::i32_imm) {
    const auto amt = static_cast<std::uint8_t>(rhs.imm & 31u);
    if (amt != 0) {
      emit_rex(false, 0, d_hw);
      emit_u8(x64_encoding::kOpShiftImm8);
      emit_u8(modrm);
      emit_u8(amt);
    }
  } else {
    emit_i32_shift_var(d_hw, modrm, rhs_in_mem, rhs_saved_r10, rhs);
  }
  stack[top++] = {rpn_loc::gp, dst, 0, 0};
}

template <x64_abi_policy_concept AbiPolicy>
void x64_rpn_codegen<AbiPolicy>::emit_f64_sign_op(bool is_neg) {
  if (top > 0 && stack[top - 1].loc == rpn_loc::f64_imm) {
    if (is_neg) {
      stack[top - 1].imm ^= (1ULL << 63);
    } else {
      stack[top - 1].imm &= ~(1ULL << 63);
    }
    return;
  }
  flush();
  emit_gp_mem(false, x64_encoding::kOpRm8Imm8, is_neg ? kAluExtXor : kAluExtAnd, AbiPolicy::kSpReg,
              -1);
  emit_u8(is_neg ? kImm8SignNeg : kImm8SignAbs);
}

template struct x64_rpn_codegen<active_x64_abi_policy>;

} // namespace fireball::pysim::jit

#endif
