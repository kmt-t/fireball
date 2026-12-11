/** @file @brief JIT オフラインプロファイラ（静的ブロック評価・CFG 重み伝播・予算選択）の実装。 */
#include "jit_profiler.hxx"

#include <algorithm>
#include <array>
#include <bit>
#include <cassert>
#include <cstring>
#include <limits>
#include <span>

#include "../../../tier2_runtime/abi/opcode_attributes.hxx"
#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "wasm_leb_decoder.hxx"

namespace fireball {
namespace {

using pysim::jit::read_leb128_low32;

constexpr auto kInvalidPc = std::numeric_limits<wasm_pc_t>::max();
constexpr block_index_t kInvalidBlockIndex = FIREBALL_INVALID_BLOCK_INDEX;

constexpr std::uint64_t kFixedUnit = 256ull;
constexpr std::uint64_t kFixedWeightShift = 8u;
constexpr std::uint64_t kOfflineMaxFreq = 1'000'000'000'000ull;
constexpr std::uint32_t kOfflineCacheBudgetBytes = 6850u;
constexpr std::uint32_t kMaxCfgPasses = 8u;
constexpr std::uint32_t kMaxCallGraphPasses = 8u;
constexpr std::uint64_t kMaxBlockWeight = 1024ull * kFixedUnit;
constexpr std::uint32_t kMaxControlBitmaskDepth = 64u;
constexpr std::uint32_t kMaxLoopDepth = 15u;
constexpr std::size_t kScratchAlignPaddingBytes = 64u;

constexpr std::uint16_t kEstHeaderBytes = 24u;
constexpr std::uint16_t kEstCondMetadataBytes = 48u;
constexpr std::uint16_t kEstNormalMetadataBytes = 24u;
constexpr std::uint16_t kEstPoolTailBytes = 16u;
constexpr std::uint8_t kEstCallBodyBytes = 32u;
constexpr std::uint8_t kEstCondBodyBytes = 28u;
constexpr std::uint8_t kEstMemOpBodyBytes = 22u;
constexpr std::uint8_t kEstDefaultOpBodyBytes = 14u;
constexpr std::uint8_t kEstLocalOpBodyBytes = 6u;
constexpr std::uint8_t kEstF64OpBodyBytes = 5u;
constexpr std::uint8_t kEstF64ConstBodyBytes = 4u;

constexpr std::uint64_t kFallbackMinBlockScore = 6ull;
constexpr std::uint32_t kFallbackMinSpanBytes = 4u;
constexpr std::uint64_t kLinkedBonusNumerator = 7ull;
constexpr std::uint64_t kLinkedBonusDenominator = 20ull;
constexpr std::uint64_t kBackedgeWeightNumerator = 4ull;
constexpr std::uint64_t kBackedgeWeightDenominator = 5ull;
constexpr std::uint64_t kPreferredEdgeNum = 9ull;
constexpr std::uint64_t kPreferredEdgeDen = 10ull;

constexpr std::uint8_t kFlagNone = 0u;
constexpr std::uint8_t kFlagHasCall = 1u << 0;
constexpr std::uint8_t kFlagEarlyExit = 1u << 1;
constexpr std::uint8_t kFlagBackwardEdge = 1u << 3;
constexpr std::uint8_t kFlagUnreachableExit = 1u << 4;
constexpr std::uint8_t kFlagTerminalStop = kFlagEarlyExit | kFlagUnreachableExit;

constexpr void set_benefit_range(std::array<std::int8_t, 256> &vals, std::uint8_t first,
                                 std::uint8_t last, std::int8_t score) {
  for (std::uint32_t op = first; op <= last; ++op) {
    vals[op] = score;
  }
}

constexpr auto make_opcode_benefit_table() {
  std::array<std::int8_t, 256> vals{};
  vals.fill(-8);
  set_benefit_range(vals, kI32Load, kI64Store32, 3);
  set_benefit_range(vals, kI64Eqz, kF64Ge, 3);
  set_benefit_range(vals, kI64Clz, kI64Popcnt, 3);
  set_benefit_range(vals, kI64DivS, kF32Sqrt, 3);
  set_benefit_range(vals, kF32Min, kF64Sqrt, 3);
  set_benefit_range(vals, kF64Min, kI64Extend32S, 3);
  vals[kI32Popcnt] = 3;
  for (std::uint8_t op :
       {kI32Add, kI32Sub, kI32And, kI32Or, kI32Xor, kI32Shl, kI32ShrS, kI32ShrU}) {
    vals[op] = 7;
  }
  for (std::uint8_t op :
       {kI32Mul,   kI32Eqz,   kI32Eq,    kI32Ne,    kI32LtS,   kI32LtU,   kI32GtS,
        kI32GtU,   kI32LeS,   kI32LeU,   kI32GeS,   kI32GeU,   kI32Clz,   kI32Ctz,
        kI32Const, kI64Const, kF32Const, kF64Const, kLocalGet, kLocalSet, kLocalTee}) {
    vals[op] = 6;
  }
  for (std::uint8_t op : {kI32RemS, kI32RemU, kI32Rotl, kI32Rotr, kI32Load, kI32Load8S, kI32Load8U,
                          kI32Load16S, kI32Load16U, kI32Store, kI32Store8, kI32Store16}) {
    vals[op] = 5;
  }
  for (std::uint8_t op :
       {kI32DivS, kI32DivU, kDrop, kSelect, kNop, kGlobalGet, kGlobalSet, kMemorySize}) {
    vals[op] = 4;
  }
  for (std::uint8_t op : {kBlock, kLoop, kElse, kEnd}) {
    vals[op] = 0;
  }
  vals[kCall] = -1;
  vals[kMemoryGrow] = -2;
  vals[kFcPrefix] = -2;
  return vals;
}

constexpr auto make_est_body_bytes_table() {
  std::array<std::uint8_t, 256> t{};
  t.fill(kEstDefaultOpBodyBytes);
  t[kBlock] = 0u;
  t[kLoop] = 0u;
  t[kElse] = 0u;
  t[kEnd] = 0u;
  t[kNop] = 0u;
  t[kCall] = kEstCallBodyBytes;
  t[kCallIndirect] = kEstCallBodyBytes;
  t[kIf] = kEstCondBodyBytes;
  t[kBrIf] = kEstCondBodyBytes;
  t[kF64Add] = kEstF64OpBodyBytes;
  t[kF64Sub] = kEstF64OpBodyBytes;
  t[kF64Mul] = kEstF64OpBodyBytes;
  t[kF64Div] = kEstF64OpBodyBytes;
  t[kF64Sqrt] = kEstF64OpBodyBytes;
  t[kF64Const] = kEstF64ConstBodyBytes;
  t[kLocalGet] = kEstLocalOpBodyBytes;
  t[kLocalSet] = kEstLocalOpBodyBytes;
  t[kLocalTee] = kEstLocalOpBodyBytes;
  t[kI32Load] = kEstMemOpBodyBytes;
  t[kF64Load] = kEstMemOpBodyBytes;
  t[kI32Store] = kEstMemOpBodyBytes;
  t[kF64Store] = kEstMemOpBodyBytes;
  return t;
}

inline constexpr auto kOpcodeBenefitTable = make_opcode_benefit_table();
inline constexpr auto kEstBodyBytesTable = make_est_body_bytes_table();

std::span<const std::uint8_t>
function_code_span(const fireball_wasm_function_execution_view_native &fn) {
  if (fn.code == nullptr || fn.code_size == 0) {
    return {};
  }
  return {fn.code, fn.code_size};
}

std::span<const fireball_wasm_block_execution_view_native>
module_blocks_span(const fireball_wasm_module_execution_view_native *module_view) {
  if (module_view == nullptr || module_view->blocks == nullptr || module_view->block_count == 0) {
    return {};
  }
  return {module_view->blocks, module_view->block_count};
}

std::span<const fireball_wasm_function_execution_view_native>
module_functions_span(const fireball_wasm_module_execution_view_native *module_view) {
  if (module_view == nullptr || module_view->functions == nullptr ||
      module_view->function_count == 0) {
    return {};
  }
  return {module_view->functions, module_view->function_count};
}

bool skip_float_const_operand(std::uint8_t opcode, code_offset_t end, code_offset_t &offset) {
  const code_offset_t width = opcode == kF32Const ? 4u : 8u;
  if (offset > end || end - offset < width) {
    return false;
  }
  offset += width;
  return true;
}

bool skip_fc_operands(std::span<const std::uint8_t> code, code_offset_t end, code_offset_t &offset,
                      bool validate_range) {
  std::uint32_t subopcode = 0;
  if (!read_leb128_low32(code, end, offset, subopcode)) {
    return false;
  }
  if (validate_range &&
      !(subopcode <= 7u || subopcode == kFcMemoryCopy || subopcode == kFcMemoryFill)) {
    return false;
  }
  std::uint32_t ignored = 0;
  if (subopcode == kFcMemoryCopy) {
    return read_leb128_low32(code, end, offset, ignored) &&
           read_leb128_low32(code, end, offset, ignored);
  }
  if (subopcode == kFcMemoryFill) {
    return read_leb128_low32(code, end, offset, ignored);
  }
  return true;
}

bool skip_scored_operands(std::uint8_t opcode, std::span<const std::uint8_t> code, code_offset_t end,
                          code_offset_t &offset) {
  std::uint32_t ignored = 0;
  if (opcode_has_attribute(opcode, kOpcodeScoreOperand)) {
    return read_leb128_low32(code, end, offset, ignored);
  }
  if (opcode_has_attribute(opcode, kOpcodeMemoryAccess)) {
    return read_leb128_low32(code, end, offset, ignored) &&
           read_leb128_low32(code, end, offset, ignored);
  }
  if (opcode == kF32Const || opcode == kF64Const) {
    return skip_float_const_operand(opcode, end, offset);
  }
  if (opcode == kFcPrefix) {
    return skip_fc_operands(code, end, offset, true);
  }
  return true;
}

bool skip_br_table_operands(std::span<const std::uint8_t> code, std::uint32_t limit,
                            std::uint32_t &off) {
  std::uint32_t cnt = 0;
  if (!read_leb128_low32(code, limit, off, cnt)) {
    return false;
  }
  std::uint32_t ignored = 0;
  for (std::uint32_t k = 0; k <= cnt; ++k) {
    if (!read_leb128_low32(code, limit, off, ignored)) {
      return false;
    }
  }
  return true;
}

bool skip_wasm_operands(std::span<const std::uint8_t> code, std::uint32_t limit,
                        std::uint32_t &off, std::uint8_t op) {
  if (limit > code.size()) {
    return false;
  }
  if (op == kBrTable) {
    return skip_br_table_operands(code, limit, off);
  }
  std::uint32_t ignored = 0;
  if (op == kCallIndirect || op == kIf) {
    return read_leb128_low32(code, limit, off, ignored) &&
           (op != kCallIndirect || read_leb128_low32(code, limit, off, ignored));
  }
  if (opcode_has_attribute(op, kOpcodeScoreOperand)) {
    return read_leb128_low32(code, limit, off, ignored);
  }
  if (opcode_has_attribute(op, kOpcodeMemoryAccess)) {
    return read_leb128_low32(code, limit, off, ignored) &&
           read_leb128_low32(code, limit, off, ignored);
  }
  if (op == kF32Const || op == kF64Const) {
    return skip_float_const_operand(op, limit, off);
  }
  if (op == kFcPrefix) {
    return skip_fc_operands(code, limit, off, false);
  }
  return true;
}

struct offline_scratch_buffers {
  std::span<std::uint64_t> func_freq{};
  std::span<std::uint64_t> next_freq{};
  std::span<std::uint64_t> priority{};
  std::span<std::uint64_t> block_weight{};
  std::span<std::uint64_t> next_weight{};
  std::span<std::uint64_t> raw_score{};
  std::span<std::uint64_t> linked_score{};
  std::span<std::uint16_t> est_bytes{};
  std::span<std::uint16_t> sorted_idx{};
  std::span<std::uint8_t> func_has_caller{};
  std::span<std::uint8_t> loop_depth{};
  std::span<std::uint8_t> block_flags{};
};

template <typename T>
bool take_scratch_slice(std::span<std::uint8_t> scratch, std::size_t &offset, std::size_t count,
                        std::span<T> &out) {
  const auto base_addr = reinterpret_cast<std::uintptr_t>(scratch.data());
  const auto aligned_addr = (base_addr + offset + alignof(T) - 1u) & ~(alignof(T) - 1u);
  const auto aligned_offset = static_cast<std::size_t>(aligned_addr - base_addr);
  if (count > std::numeric_limits<std::size_t>::max() / sizeof(T)) {
    return false;
  }
  const auto bytes = count * sizeof(T);
  if (aligned_offset > scratch.size() || bytes > scratch.size() - aligned_offset) {
    return false;
  }
  out = {reinterpret_cast<T *>(scratch.subspan(aligned_offset, bytes).data()), count};
  offset = aligned_offset + bytes;
  return true;
}

bool carve_offline_scratch(std::span<std::uint8_t> scratch, std::uint32_t fn_count,
                           std::uint32_t block_count, offline_scratch_buffers &b) {
  std::size_t offset = 0;
  const bool ok =
      take_scratch_slice(scratch, offset, fn_count, b.func_freq) &&
      take_scratch_slice(scratch, offset, fn_count, b.next_freq) &&
      take_scratch_slice(scratch, offset, block_count, b.priority) &&
      take_scratch_slice(scratch, offset, block_count, b.block_weight) &&
      take_scratch_slice(scratch, offset, block_count, b.next_weight) &&
      take_scratch_slice(scratch, offset, block_count, b.raw_score) &&
      take_scratch_slice(scratch, offset, block_count, b.linked_score) &&
      take_scratch_slice(scratch, offset, block_count, b.est_bytes) &&
      take_scratch_slice(scratch, offset, block_count, b.sorted_idx) &&
      take_scratch_slice(scratch, offset, fn_count, b.func_has_caller) &&
      take_scratch_slice(scratch, offset, block_count, b.loop_depth) &&
      take_scratch_slice(scratch, offset, block_count, b.block_flags);
  if (!ok) {
    return false;
  }
  std::ranges::fill(b.func_has_caller, std::uint8_t{0});
  std::ranges::fill(b.loop_depth, std::uint8_t{0});
  std::ranges::fill(b.block_flags, std::uint8_t{0});
  return true;
}

void update_control_loop_mask(std::uint8_t op, std::uint64_t &loop_mask, std::uint32_t &ctrl_depth,
                              std::uint32_t &overflow_loops) {
  if (op == kEnd) {
    if (overflow_loops > 0u) {
      --overflow_loops;
    } else if (ctrl_depth > 0u) {
      loop_mask &= ~(1ull << --ctrl_depth);
    }
    return;
  }
  if (ctrl_depth < kMaxControlBitmaskDepth) {
    loop_mask = (op == kLoop) ? (loop_mask | (1ull << ctrl_depth))
                              : (loop_mask & ~(1ull << ctrl_depth));
    ++ctrl_depth;
  } else if (op == kLoop) {
    ++overflow_loops;
  }
}

void record_block_loop_depth(std::span<const fireball_wasm_block_execution_view_native> blocks,
                             std::uint32_t f_idx, wasm_pc_t pc, std::uint64_t loop_mask,
                             std::uint32_t overflow_loops, std::uint32_t &scan_blk,
                             const offline_scratch_buffers &buf) {
  while (scan_blk < blocks.size() && blocks[scan_blk].function_index == f_idx &&
         blocks[scan_blk].head_pc < pc) {
    ++scan_blk;
  }
  if (scan_blk < blocks.size() && blocks[scan_blk].function_index == f_idx &&
      blocks[scan_blk].head_pc == pc) {
    const auto depth = static_cast<std::uint32_t>(std::popcount(loop_mask)) + overflow_loops;
    buf.loop_depth[scan_blk] =
        static_cast<std::uint8_t>(depth > kMaxLoopDepth ? kMaxLoopDepth : depth);
  }
}

void scan_function_loops_and_callers(
    std::span<const fireball_wasm_block_execution_view_native> blocks, std::uint32_t fn_count,
    const fireball_wasm_function_execution_view_native &fn, std::uint32_t f_idx,
    std::uint32_t &scan_blk, const offline_scratch_buffers &buf) {
  const auto code = function_code_span(fn);
  const auto code_end = static_cast<code_offset_t>(code.size());
  std::uint64_t loop_mask = 0;
  std::uint32_t ctrl_depth = 0;
  std::uint32_t overflow_loops = 0;
  std::uint32_t off = 0;
  while (off < code_end) {
    const wasm_pc_t pc = fn.code_pc_offset + off;
    record_block_loop_depth(blocks, f_idx, pc, loop_mask, overflow_loops, scan_blk, buf);
    const auto op = code[off++];
    std::uint32_t imm = 0;
    if (op == kBlock || op == kLoop || op == kIf) {
      if (!read_leb128_low32(code, code_end, off, imm)) {
        return;
      }
      update_control_loop_mask(op, loop_mask, ctrl_depth, overflow_loops);
    } else if (op == kEnd) {
      update_control_loop_mask(op, loop_mask, ctrl_depth, overflow_loops);
    } else if (op == kCall) {
      if (!read_leb128_low32(code, code_end, off, imm)) {
        return;
      }
      if (imm < fn_count) {
        buf.func_has_caller[imm] = 1;
      }
    } else if (!skip_wasm_operands(code, code_end, off, op)) {
      return;
    }
  }
}

void scan_loop_depths_and_callers(const fireball_wasm_module_execution_view_native *module_view,
                                  const offline_scratch_buffers &buf) {
  const auto blocks = module_blocks_span(module_view);
  const auto functions = module_functions_span(module_view);
  const auto fn_count = static_cast<std::uint32_t>(functions.size());
  std::uint32_t scan_blk = 0;
  for (std::uint32_t f_idx = 0; f_idx < fn_count; ++f_idx) {
    const auto &fn = functions[f_idx];
    if (fn.is_import == 0 && !function_code_span(fn).empty()) {
      scan_function_loops_and_callers(blocks, fn_count, fn, f_idx, scan_blk, buf);
    }
  }
}

std::uint8_t compute_block_exit_flags(
    std::span<const fireball_wasm_block_execution_view_native> blocks,
    const fireball_wasm_block_execution_view_native &b,
    const fireball_wasm_function_execution_view_native &fn, bool has_call, std::uint32_t op_count,
    std::uint8_t last_op) {
  const auto block_count = blocks.size();
  const auto code = function_code_span(fn);
  std::uint8_t flags = has_call ? kFlagHasCall : kFlagNone;
  const auto term_off = b.head_pc - fn.code_pc_offset + b.byte_span;
  const auto after_op = term_off < code.size() ? code[term_off] : static_cast<std::uint8_t>(0);
  if (op_count > 0 && last_op == kUnreachable) {
    flags |= kFlagUnreachableExit;
  } else if ((op_count > 0 && last_op == kReturn) ||
             (b.next_block_index >= block_count &&
              ((op_count > 0 && last_op == kEnd) || after_op == kEnd))) {
    flags |= kFlagEarlyExit;
  }
  if (b.loops_to_block_index >= block_count && b.next_block_index < block_count &&
      blocks[b.next_block_index].head_pc <= b.head_pc) {
    flags |= kFlagBackwardEdge;
  }
  return flags;
}

void scan_one_block_characteristics(
    std::span<const fireball_wasm_block_execution_view_native> blocks,
    std::span<const fireball_wasm_function_execution_view_native> functions, std::uint32_t i,
    const offline_scratch_buffers &buf) {
  const auto &b = blocks[i];
  const auto &fn = functions[b.function_index];
  const auto code = function_code_span(fn);
  std::uint32_t op_count = 0;
  std::uint32_t est_body = 0;
  bool has_call = false;
  bool has_cond = false;
  std::uint8_t last_op = 0;
  const auto start = b.head_pc - fn.code_pc_offset;
  if (start <= code.size() && b.byte_span <= code.size() - start) {
    const auto end = start + b.byte_span;
    std::uint32_t off = start;
    while (off < end) {
      const auto op = code[off++];
      last_op = op;
      ++op_count;
      has_call = has_call || op == kCall || op == kCallIndirect;
      has_cond = has_cond || op == kIf || op == kBrIf;
      est_body += kEstBodyBytesTable[op];
      if (!skip_wasm_operands(code, end, off, op)) {
        break;
      }
    }
  }
  const std::uint16_t meta_bytes =
      has_cond ? kEstCondMetadataBytes : kEstNormalMetadataBytes;
  buf.est_bytes[i] =
      static_cast<std::uint16_t>(kEstHeaderBytes + est_body + meta_bytes + kEstPoolTailBytes);
  buf.block_flags[i] = compute_block_exit_flags(blocks, b, fn, has_call, op_count, last_op);
}

void scan_block_characteristics(const fireball_wasm_module_execution_view_native *module_view,
                                const offline_scratch_buffers &buf) {
  const auto blocks = module_blocks_span(module_view);
  const auto functions = module_functions_span(module_view);
  for (std::uint32_t i = 0; i < blocks.size(); ++i) {
    scan_one_block_characteristics(blocks, functions, i, buf);
  }
}

void add_cfg_edge_weight(const offline_scratch_buffers &buf, std::uint32_t from_idx,
                         std::uint32_t to_idx, std::uint64_t weight) {
  if (to_idx > from_idx) {
    const std::uint64_t sum = buf.block_weight[to_idx] + weight;
    buf.block_weight[to_idx] = sum > kMaxBlockWeight ? kMaxBlockWeight : sum;
  } else {
    const std::uint64_t scaled = (weight * kBackedgeWeightNumerator) / kBackedgeWeightDenominator;
    const std::uint64_t sum = buf.next_weight[to_idx] + scaled;
    buf.next_weight[to_idx] = sum > kMaxBlockWeight ? kMaxBlockWeight : sum;
  }
}

void split_cfg_branch_weights(std::span<const fireball_wasm_block_execution_view_native> blocks,
                              const offline_scratch_buffers &buf, std::uint32_t next_idx,
                              std::uint32_t loop_idx, std::uint64_t w, std::uint64_t &w_next,
                              std::uint64_t &w_loop) {
  const auto block_count = blocks.size();
  const bool next_early = (buf.block_flags[next_idx] & kFlagTerminalStop) != 0u;
  const bool loop_early = (buf.block_flags[loop_idx] & kFlagTerminalStop) != 0u;
  w_next = w / 2ull;
  w_loop = w / 2ull;
  if (next_early && !loop_early) {
    w_next = w / kPreferredEdgeDen;
    w_loop = (w * kPreferredEdgeNum) / kPreferredEdgeDen;
  } else if (loop_early && !next_early) {
    w_next = (w * kPreferredEdgeNum) / kPreferredEdgeDen;
    w_loop = w / kPreferredEdgeDen;
  } else {
    const auto &nb = blocks[next_idx];
    const bool next_loops_back =
        nb.next_block_index < block_count && blocks[nb.next_block_index].head_pc <= nb.head_pc;
    if (buf.loop_depth[loop_idx] > buf.loop_depth[next_idx] || next_loops_back) {
      w_loop = (w * kBackedgeWeightNumerator) / kBackedgeWeightDenominator;
      w_next = w / kBackedgeWeightDenominator;
    }
  }
}

void propagate_block_weights(const fireball_wasm_module_execution_view_native *module_view,
                             const offline_scratch_buffers &buf) {
  const auto blocks = module_blocks_span(module_view);
  const auto functions = module_functions_span(module_view);
  const auto block_count = blocks.size();
  std::ranges::fill(buf.next_weight, std::uint64_t{0});
  for (std::uint32_t pass = 0; pass < kMaxCfgPasses; ++pass) {
    std::ranges::copy(buf.next_weight, buf.block_weight.begin());
    std::ranges::fill(buf.next_weight, std::uint64_t{0});
    for (const auto &fn : functions) {
      if (fn.is_import == 0 && fn.entry_block_index < block_count) {
        buf.block_weight[fn.entry_block_index] = kFixedUnit;
      }
    }
    for (std::uint32_t i = 0; i < block_count; ++i) {
      const std::uint64_t w = buf.block_weight[i];
      if (w == 0u || (buf.block_flags[i] & kFlagTerminalStop) != 0u) {
        continue;
      }
      const auto &b = blocks[i];
      const auto next_idx = b.next_block_index;
      const auto loop_idx = b.loops_to_block_index;
      if (next_idx < block_count && loop_idx < block_count) {
        std::uint64_t w_next = 0;
        std::uint64_t w_loop = 0;
        split_cfg_branch_weights(blocks, buf, next_idx, loop_idx, w, w_next, w_loop);
        add_cfg_edge_weight(buf, i, next_idx, w_next);
        add_cfg_edge_weight(buf, i, loop_idx, w_loop);
      } else if (next_idx < block_count) {
        add_cfg_edge_weight(buf, i, next_idx, w);
      }
    }
  }
}

void init_root_frequencies(std::span<const fireball_wasm_function_execution_view_native> functions,
                           std::span<const std::uint8_t> func_has_caller,
                           std::span<std::uint64_t> dst) {
  bool any_root = false;
  for (std::size_t f = 0; f < functions.size(); ++f) {
    const bool root = functions[f].is_import == 0 && func_has_caller[f] == 0;
    dst[f] = root ? kFixedUnit : 0u;
    any_root = any_root || root;
  }
  if (!any_root) {
    for (std::size_t f = 0; f < functions.size(); ++f) {
      if (functions[f].is_import == 0) {
        dst[f] = kFixedUnit;
        return;
      }
    }
  }
}

void accumulate_block_callees(const fireball_wasm_block_execution_view_native &b,
                              const fireball_wasm_function_execution_view_native &fn,
                              std::uint32_t fn_count, std::uint64_t caller_w,
                              std::span<std::uint64_t> next_freq) {
  const auto code = function_code_span(fn);
  const auto start = b.head_pc - fn.code_pc_offset;
  if (start > code.size() || b.byte_span > code.size() - start) {
    return;
  }
  const auto end = start + b.byte_span;
  std::uint32_t off = start;
  while (off < end) {
    const auto op = code[off++];
    if (op == kCall) {
      std::uint32_t callee = 0;
      if (!read_leb128_low32(code, end, off, callee)) {
        return;
      }
      if (callee < fn_count && callee != b.function_index) {
        const std::uint64_t added = next_freq[callee] + caller_w;
        next_freq[callee] = added > kOfflineMaxFreq ? kOfflineMaxFreq : added;
      }
    } else if (!skip_wasm_operands(code, end, off, op)) {
      return;
    }
  }
}

void propagate_call_frequencies(const fireball_wasm_module_execution_view_native *module_view,
                                const offline_scratch_buffers &buf) {
  const auto blocks = module_blocks_span(module_view);
  const auto functions = module_functions_span(module_view);
  const auto fn_count = static_cast<std::uint32_t>(functions.size());
  init_root_frequencies(functions, buf.func_has_caller, buf.func_freq);
  const std::uint32_t passes = fn_count < kMaxCallGraphPasses ? fn_count + 1u : kMaxCallGraphPasses;
  for (std::uint32_t pass = 0; pass < passes; ++pass) {
    init_root_frequencies(functions, buf.func_has_caller, buf.next_freq);
    for (std::size_t i = 0; i < blocks.size(); ++i) {
      if ((buf.block_flags[i] & kFlagHasCall) == 0u) {
        continue;
      }
      const auto &b = blocks[i];
      const std::uint64_t caller_w =
          (buf.func_freq[b.function_index] * buf.block_weight[i]) >> kFixedWeightShift;
      if (caller_w != 0u) {
        accumulate_block_callees(b, functions[b.function_index], fn_count, caller_w, buf.next_freq);
      }
    }
    std::ranges::copy(buf.next_freq, buf.func_freq.begin());
  }
}

bool is_selectable_start_opcode(std::uint8_t op) {
  return opcode_is_block_body(op) || op == kBlock || op == kLoop || op == kElse || op == kEnd ||
         op == kCall || op == kBr || op == kBrIf || op == kIf || op == kReturn;
}

std::uint32_t score_candidate_blocks(const fireball_wasm_module_execution_view_native *module_view,
                                     const offline_scratch_buffers &buf) {
  const auto blocks = module_blocks_span(module_view);
  const auto functions = module_functions_span(module_view);
  std::ranges::fill(buf.raw_score, std::uint64_t{0});
  std::uint32_t cand_count = 0;
  for (std::uint32_t i = 0; i < blocks.size(); ++i) {
    const auto &b = blocks[i];
    const auto &fn = functions[b.function_index];
    const auto code = function_code_span(fn);
    const auto start_off = b.head_pc - fn.code_pc_offset;
    if (b.byte_span == 0 || start_off >= code.size()) {
      continue;
    }
    const auto start_op = code[start_off];
    if (!is_selectable_start_opcode(start_op)) {
      continue;
    }
    jit_wasm_block storage{};
    const auto sc = score_block(*build_compiler_block_view(module_view, i, storage));
    const std::uint64_t gf =
        (buf.func_freq[b.function_index] * buf.block_weight[i]) >> kFixedWeightShift;
    if (gf == 0u) {
      continue;
    }
    const std::uint64_t eff_sc =
        (b.byte_span >= kFallbackMinSpanBytes && sc > 0) ? static_cast<std::uint64_t>(sc)
                                                         : kFallbackMinBlockScore;
    buf.raw_score[i] = gf * eff_sc;
    buf.sorted_idx[cand_count++] = static_cast<std::uint16_t>(i);
  }
  return cand_count;
}

void apply_linked_successor_bonus(const fireball_wasm_module_execution_view_native *module_view,
                                  const offline_scratch_buffers &buf, std::uint32_t cand_count) {
  const auto blocks = module_blocks_span(module_view);
  const auto block_count = blocks.size();
  std::ranges::fill(buf.linked_score, std::uint64_t{0});
  std::ranges::fill(buf.priority, std::uint64_t{0});
  for (std::size_t i = 0; i < block_count; ++i) {
    const std::uint64_t s = buf.raw_score[i];
    if (s == 0u || (buf.block_flags[i] & kFlagTerminalStop) != 0u) {
      continue;
    }
    const auto &b = blocks[i];
    const std::uint64_t bonus = (s * kLinkedBonusNumerator) / kLinkedBonusDenominator;
    if (b.next_block_index < block_count) {
      buf.linked_score[b.next_block_index] += bonus;
    }
    if (b.loops_to_block_index < block_count) {
      buf.linked_score[b.loops_to_block_index] += bonus;
    }
  }
  for (std::uint32_t k = 0; k < cand_count; ++k) {
    const auto idx = buf.sorted_idx[k];
    buf.priority[idx] = (buf.raw_score[idx] + buf.linked_score[idx]) /
                        static_cast<std::uint64_t>(buf.est_bytes[idx]);
  }
}

void select_budgeted_candidates(const offline_scratch_buffers &buf, std::uint32_t cand_count,
                                std::uint32_t max_selected, block_index_t block_count,
                                std::span<std::uint8_t> selected_blocks) {
  const auto candidates = buf.sorted_idx.first(cand_count);
  std::ranges::sort(candidates, [p = buf.priority](std::uint16_t a, std::uint16_t b) {
    return p[a] > p[b];
  });
  const std::size_t mask_bytes = (static_cast<std::size_t>(block_count) + 7u) / 8u;
  if (selected_blocks.size() < mask_bytes) {
    return;
  }
  std::ranges::fill(selected_blocks.first(mask_bytes), std::uint8_t{0});
  std::uint32_t used_bytes = 0;
  std::uint32_t selected_count = 0;
  for (std::uint32_t k = 0; k < cand_count && selected_count < max_selected; ++k) {
    const auto idx = candidates[k];
    if (used_bytes + buf.est_bytes[idx] <= kOfflineCacheBudgetBytes) {
      selected_blocks[idx / 8u] |= static_cast<std::uint8_t>(1u << (idx % 8u));
      used_bytes += buf.est_bytes[idx];
      ++selected_count;
    }
  }
}

} // namespace

const jit_wasm_block *
build_compiler_block_view(const fireball_wasm_module_execution_view_native *module_view,
                          block_index_t index, jit_wasm_block &output) {
  assert(index < module_view->block_count);
  const auto &b = module_view->blocks[index];
  assert(b.function_index < module_view->function_count);
  const auto &f = module_view->functions[b.function_index];
  const wasm_pc_t next_pc =
      b.next_block_index == kInvalidBlockIndex ? kInvalidPc
                                               : module_view->blocks[b.next_block_index].head_pc;
  const wasm_pc_t loops_to =
      b.loops_to_block_index == kInvalidBlockIndex
          ? kInvalidPc
          : module_view->blocks[b.loops_to_block_index].head_pc;
  const annotation_offset_t ann_offset =
      b.interpreter_rel == nullptr || f.interpreter_annotation_pool == nullptr
          ? annotation_offset_t{0}
          : static_cast<annotation_offset_t>(b.interpreter_rel - f.interpreter_annotation_pool);
  annotation_offset_t next_ann_offset = 0;
  if (b.next_block_index != kInvalidBlockIndex) {
    const auto &nb = module_view->blocks[b.next_block_index];
    const auto &nf = module_view->functions[nb.function_index];
    if (nb.interpreter_rel != nullptr && nf.interpreter_annotation_pool != nullptr) {
      next_ann_offset =
          static_cast<annotation_offset_t>(nb.interpreter_rel - nf.interpreter_annotation_pool);
    }
  }
  output = {b.head_pc,
            b.head_pc - f.code_pc_offset,
            b.byte_span,
            next_pc,
            loops_to,
            b.frame_depth,
            {f.code, f.code_size},
            {{reinterpret_cast<const std::uint8_t *>(f.local_offsets),
              static_cast<std::uint32_t>(f.local_count * sizeof(std::uint16_t))},
             {f.local_types, f.local_count},
             f.local_count,
             f.local_slot_count},
            index,
            b.next_block_index,
            b.loops_to_block_index,
            {f.interpreter_annotation_pool, f.interpreter_annotation_byte_count},
            ann_offset,
            next_ann_offset,
            b.entry_stack_words,
            {module_view->global_widths, module_view->global_count}};
  return &output;
}

std::int64_t score_block(const jit_wasm_block &block) {
  const auto code = as_span(block.code);
  if (block.offset > code.size() || block.byte_span > code.size() - block.offset) {
    assert(false && "invalid block code bounds in score_block");
    return 0;
  }
  std::int64_t score = 0;
  auto offset = block.offset;
  const auto end = offset + block.byte_span;
  while (offset < end) {
    const auto opcode = code[offset++];
    score += kOpcodeBenefitTable[opcode];
    if (!skip_scored_operands(opcode, code, end, offset)) {
      return 0;
    }
  }
  assert(offset == end);
  return score;
}

std::size_t offline_scratch_bytes(const fireball_wasm_module_execution_view_native *view) {
  const auto fn_count = static_cast<std::size_t>(view->function_count);
  const auto blk_count = static_cast<std::size_t>(view->block_count);
  return fn_count * (sizeof(std::uint64_t) * 2u + sizeof(std::uint8_t)) +
         blk_count * (sizeof(std::uint64_t) * 5u + sizeof(std::uint16_t) * 2u +
                      sizeof(std::uint8_t) * 2u) +
         kScratchAlignPaddingBytes;
}

void select_offline_blocks(const fireball_wasm_module_execution_view_native *module_view,
                           std::span<std::uint8_t> selected_blocks, block_index_t block_count,
                           std::uint32_t max_selected, std::span<std::uint8_t> scratch) {
  const std::size_t mask_bytes = (static_cast<std::size_t>(block_count) + 7u) / 8u;
  if (module_view == nullptr || block_count == 0u || block_count > module_view->block_count ||
      selected_blocks.size() < mask_bytes) {
    return;
  }
  const auto blocks = module_blocks_span(module_view);
  if (blocks.size() < block_count) {
    return;
  }
  assert(std::is_sorted(
      blocks.begin(), blocks.begin() + block_count,
      [](const auto &left, const auto &right) { return left.head_pc < right.head_pc; }));

  offline_scratch_buffers buf{};
  if (!carve_offline_scratch(scratch, module_view->function_count, block_count, buf)) {
    return;
  }
  scan_loop_depths_and_callers(module_view, buf);
  scan_block_characteristics(module_view, buf);
  propagate_block_weights(module_view, buf);
  propagate_call_frequencies(module_view, buf);

  const auto cand_count = score_candidate_blocks(module_view, buf);
  apply_linked_successor_bonus(module_view, buf, cand_count);
  select_budgeted_candidates(buf, cand_count, max_selected, block_count, selected_blocks);
}

} // namespace fireball
