#pragma once
/** @file @brief RPN レジスタキャッシュ x86-64 コード生成器および無効化方策の宣言。 */
#include <array>
#include <concepts>
#include <cstdint>

#include "stencil_patcher.hxx"
#include "x64_abi_policy.hxx"

namespace fireball::pysim::jit {

enum class rpn_loc : std::uint8_t {
  xmm,
  f64_local,
  f64_imm,
  i64_imm,
  f32_imm,
  i32_imm,
  i32_local,
  gp,
};

struct rpn_slot {
  rpn_loc loc = rpn_loc::xmm;
  std::uint8_t reg = 0;
  std::uint32_t offset = 0;
  std::uint64_t imm = 0;
};

/** @brief 1パス RPN レジスタキャッシュ x86-64 コード生成器（方策テンプレートで ABI を分離）。 */
template <x64_abi_policy_concept AbiPolicy> struct x64_rpn_codegen {
  static constexpr bool kEnabled = true;
  static constexpr std::uint8_t kXmmCount = 5;
  static constexpr std::uint8_t kScratchXmm = 5;
  static constexpr std::uint8_t kGpCount = AbiPolicy::kGpCount;
  static constexpr std::uint8_t kAllGpMask = static_cast<std::uint8_t>((1u << kGpCount) - 1u);
  static constexpr std::uint8_t kStackCap = 24;

  trace_builder &builder;
  std::array<rpn_slot, kStackCap> stack{};
  std::uint8_t top = 0;
  std::uint8_t xmm_used_mask = 0;
  std::uint8_t gp_used_mask = 0;
  bool r11_has_local_base = false;

  explicit x64_rpn_codegen(trace_builder &out) : builder(out) { (void)out; }

  void invalidate_local_base() { r11_has_local_base = false; }
  void flush();
  bool flush_for_branch();
  void emit_add_sp(std::int32_t delta);

  void push_f64_local(std::uint32_t offset);
  void push_i32_local(std::uint32_t offset);
  void push_i32_const(std::uint32_t imm);
  void push_f32_const(std::uint32_t bits);
  void push_i64_const(std::uint64_t imm);
  void push_f64_const(std::uint64_t bits);

  void emit_f64_local_store(std::uint32_t offset, bool is_tee);
  void emit_i32_local_store(std::uint32_t offset, bool is_tee);
  void emit_f64_binop(std::uint8_t sse_op);
  void emit_f64_sqrt();
  void emit_f64_convert_i32(bool is_signed);
  void emit_f64_cmp(std::uint8_t opcode);
  void emit_f64_sign_op(bool is_neg);
  void emit_i32_binop(std::uint8_t opcode);
  void emit_i32_eqz();
  void emit_i32_cmp(std::uint8_t opcode);
  void emit_i32_shift(std::uint8_t opcode);
  bool try_drop(std::uint8_t width);

private:
  void emit_u8(std::uint8_t byte);
  void emit_u32(std::uint32_t value);
  void emit_u64(std::uint64_t value);
  void emit_rex(bool wide, std::uint8_t reg_hw, std::uint8_t rm_hw);
  void emit_modrm_mem(std::uint8_t reg_hw, std::uint8_t base_hw, std::int32_t disp);
  void emit_modrm_mem_u32(std::uint8_t reg_hw, std::uint8_t base_hw, std::uint32_t disp);
  void emit_gp_rr(bool wide, std::uint8_t opcode, std::uint8_t reg_hw, std::uint8_t rm_hw);
  void emit_gp_mem(bool wide, std::uint8_t opcode, std::uint8_t reg_hw, std::uint8_t base_hw,
                   std::int32_t disp);
  void emit_gp_mem_u32(bool wide, std::uint8_t opcode, std::uint8_t reg_hw, std::uint8_t base_hw,
                       std::uint32_t disp);
  void emit_sse_rr(std::uint8_t prefix, std::uint8_t opcode, std::uint8_t reg_xmm,
                   std::uint8_t rm_xmm);
  void emit_sse_mem(std::uint8_t prefix, std::uint8_t opcode, std::uint8_t reg_xmm,
                    std::uint8_t base_hw, std::int32_t disp);
  void emit_sse_mem_u32(std::uint8_t prefix, std::uint8_t opcode, std::uint8_t reg_xmm,
                        std::uint8_t base_hw, std::uint32_t disp);

  void ensure_local_base();
  std::uint8_t alloc_xmm();
  void free_xmm(std::uint8_t reg);
  std::uint8_t alloc_gp();
  void free_gp(std::uint8_t reg);
  void spill_local_reads(std::uint32_t local_off, std::uint32_t write_bytes);
  void push_slot(rpn_slot slot);

  void emit_movsd_local(std::uint8_t xmm, std::uint32_t local_off, bool store);
  void emit_movsd_sp(std::uint8_t xmm, std::int32_t disp, bool store);
  void emit_load_f64_imm_to_xmm(std::uint8_t xmm, std::uint64_t bits);
  void emit_mov_r10_imm64(std::uint64_t imm);
  void emit_mov_r10d_gp(std::uint8_t gp_idx);
  void emit_mov_eax_gp(std::uint8_t gp_idx);
  void emit_mov_gp_imm32(std::uint8_t gp_idx, std::uint32_t imm);
  void emit_mov_gp_local(std::uint8_t gp_idx, std::uint32_t local_off, bool store);
  void emit_mov_gp_sp(std::uint8_t gp_idx, std::int32_t disp);
  void emit_mov_sp_imm32(std::int32_t disp, std::uint32_t imm);
  void emit_setcc_movzx_gp(std::uint8_t cc, std::uint8_t gp_idx);
  void emit_alu32_imm(std::uint8_t ext, std::uint8_t dst_idx, std::uint32_t imm);

  void flush_slot(const rpn_slot &slot, std::int32_t &disp);
  bool try_fold_i32_binop(std::uint8_t opcode);
  bool try_fold_i32_cmp(std::uint8_t opcode);
  bool try_fold_i32_shift(std::uint8_t opcode);
  std::uint8_t prepare_i32_lhs_dst(bool rhs_in_mem, const rpn_slot &rhs, bool &rhs_saved_r10);
  void flush_if_no_gp_operand();
  void emit_i32_mul_rhs(std::uint8_t dst, bool rhs_in_mem, bool rhs_saved_r10, const rpn_slot &rhs);
  void emit_i32_alu_rhs(std::uint8_t opcode, std::uint8_t dst, bool rhs_in_mem, bool rhs_saved_r10,
                        const rpn_slot &rhs);
  void emit_i32_shift_var(std::uint8_t d_hw, std::uint8_t modrm, bool rhs_in_mem,
                          bool rhs_saved_r10, const rpn_slot &rhs);
  void emit_f64_cmp_operands_stack(bool swapped);
  void emit_f64_cmp_operands_mem(bool swapped);
  void emit_f64_cmp_setcc(std::uint8_t opcode, std::uint8_t dst);
  void load_i32_operand_to_r10(bool is_signed);
  void emit_f64_binop_rhs(std::uint8_t sse_op, std::uint8_t dst, const rpn_slot &rhs);
  void emit_f64_binop_mem(std::uint8_t sse_op, bool rhs_in_mem, const rpn_slot &rhs);
  void emit_f64_store_from_slot(std::uint32_t offset, bool is_tee, const rpn_slot &src);
};

/** @brief RPN 無効ビルド時にコード生成を完全に抑止する空方策。 */
struct null_rpn_codegen {
  static constexpr bool kEnabled = false;
  explicit null_rpn_codegen(trace_builder &out) { (void)out; }
  void invalidate_local_base() { /* no-op */ }
  void flush() { /* no-op */ }
  bool flush_for_branch() { return false; }
  void emit_add_sp(std::int32_t delta) { (void)delta; }
  bool try_drop(std::uint8_t) { return false; }
};

#if FB_CONF_JIT_ENABLE_RPN
using active_rpn_codegen = x64_rpn_codegen<active_x64_abi_policy>;
extern template struct x64_rpn_codegen<active_x64_abi_policy>;
#else
using active_rpn_codegen = null_rpn_codegen;
#endif

} // namespace fireball::pysim::jit
