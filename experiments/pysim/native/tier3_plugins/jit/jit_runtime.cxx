/** @file
 * @brief JITのコンパイル、常駐索引、チェイニング、世代更新を実装する。
 * @details 検索とprovider callbackを同じ翻訳単位に置き、直接呼び出しの最適化を保つ。
 */
#include "jit_runtime.hxx"
#include "../../../tier2_runtime/abi/opcode_attributes.hxx"
#include "../../../tier2_runtime/abi/wasm_opcodes.hxx"
#include "../../tier2_runtime/interpreter/native_runtime_helpers.hxx"
#include "jit_runtime_apis.hxx"
#include <algorithm>
#include <bit>
#include <cassert>
#include <cstring>
#include <new>

#ifndef FB_JIT_RUNTIME_MEASUREMENT
#define FB_JIT_RUNTIME_MEASUREMENT void
#endif

namespace fireball {
namespace {
constexpr std::uint32_t kMinActiveTailBytes = jit_trace_header_bytes + 64u;
constexpr int kMaxStructuralHops = 8;
constexpr std::uint32_t kMaxNoopStructuralSpan = 2u;
} // namespace

std::uint32_t jit_cache_bank::lower_bound(wasm_pc_t pc) const {
  const auto end = entries.begin() + entry_count;
  const auto found = std::lower_bound(
      entries.begin(), end, pc,
      [](const jit_cache_entry &candidate, wasm_pc_t value) { return candidate.head_pc < value; });
  return static_cast<std::uint32_t>(found - entries.begin());
}

jit_cache_entry *jit_cache_bank::find_entry_by_pc(wasm_pc_t pc) {
  const auto index = lower_bound(pc);
  return index < entry_count && entries[index].head_pc == pc && entries[index].resident()
             ? &entries[index]
             : nullptr;
}

bool jit_cache_bank::allocate_unsorted(wasm_pc_t pc, code_offset_t size,
                                       std::uint32_t allocation_size, code_offset_t &code_offset) {
  if (size > capacity_bytes || allocation_size > capacity_bytes - write_offset_bytes ||
      entry_count == entry_capacity) {
    return false;
  }
  const auto destination = region_offset_bytes + write_offset_bytes;
  assert(destination <= std::numeric_limits<std::uint16_t>::max());
  code_offset = destination;
  write_offset_bytes += allocation_size;
  entries[entry_count++] = {pc, code_offset};
  resident_bytes += size;
  return true;
}

bool jit_cache_bank::allocate_sorted(std::uint8_t *region, wasm_pc_t pc, code_offset_t size,
                                     std::uint32_t allocation_size, code_offset_t &code_offset) {
  const auto index = lower_bound(pc);
  const auto existing = index < entry_count && entries[index].head_pc == pc;
  const auto previous = existing && entries[index].resident() ? &entries[index] : nullptr;
  const auto old_size =
      previous == nullptr
          ? 0
          : reinterpret_cast<const jit_trace_header *>(region + previous->code_offset)->blob_bytes;
  const auto reuse = previous != nullptr && size <= old_size;
  const auto added = reuse ? 0 : allocation_size;
  // Replacing a trace can leave a hole. Live-byte accounting cannot locate
  // the next safe write, so retain a monotonic bank write position.
  if (size > capacity_bytes || added > capacity_bytes - write_offset_bytes ||
      (!existing && entry_count == entry_capacity)) {
    return false;
  }
  const auto destination = reuse ? previous->code_offset : region_offset_bytes + write_offset_bytes;
  assert(destination <= std::numeric_limits<std::uint16_t>::max());
  code_offset = destination;
  write_offset_bytes += added;
  if (!existing) {
    for (auto i = entry_count; i > index; --i) {
      entries[i] = entries[i - 1];
    }
    ++entry_count;
  }
  entries[index] = {pc, code_offset};
  resident_bytes = resident_bytes + size - old_size;
  return true;
}

bool jit_cache_bank::allocate(std::uint8_t *region, wasm_pc_t pc, code_offset_t size,
                              code_offset_t &code_offset, bool sorted) {
  constexpr auto allocation_alignment = alignof(std::uintptr_t);
  const auto allocation_size =
      static_cast<std::uint32_t>((size + allocation_alignment - 1) & ~(allocation_alignment - 1));
  if (!sorted) {
    return allocate_unsorted(pc, size, allocation_size, code_offset);
  }
  return allocate_sorted(region, pc, size, allocation_size, code_offset);
}

template <jit_measurement_policy Measurement> jit_runtime<Measurement>::~jit_runtime() {
  if constexpr (!std::is_void_v<Measurement>) {
    if (measurements.owns_memory) {
      fb_jit_memory_close(&cache.code_memory);
    }
  }
}

template <jit_measurement_policy Measurement>
block_index_t jit_runtime<Measurement>::block_index_for_pc(wasm_pc_t pc) const {
  const auto *begin = module_view->blocks;
  const auto *end = begin + module_view->block_count;
  const auto *found = std::lower_bound(
      begin, end, pc, [](const auto &block, wasm_pc_t value) { return block.head_pc < value; });
  if (found == end || found->head_pc != pc) {
    return jit_invalid_block_index;
  }
  return static_cast<block_index_t>(found - begin);
}

template <jit_measurement_policy Measurement>
const jit_wasm_block *
jit_runtime<Measurement>::make_compiler_block_view(block_index_t index,
                                                   jit_wasm_block &output) const {
  return build_compiler_block_view(module_view, index, output);
}

template <jit_measurement_policy Measurement>
const jit_wasm_block *
jit_runtime<Measurement>::diagnostic_block_view(block_index_t index, jit_wasm_block &output) const {
  if constexpr (!std::is_void_v<Measurement>) {
    return make_compiler_block_view(index, output);
  }
  (void)index;
  (void)output;
  return nullptr;
}

template <jit_measurement_policy Measurement>
const jit_wasm_block *
jit_runtime<Measurement>::block_metadata_for_trace(const jit_trace_header &trace,
                                                   jit_wasm_block &output) const {
  const auto *metadata = make_compiler_block_view(trace.block_index, output);
  assert(metadata->head_pc == trace.head_pc);
  return metadata;
}

template <jit_measurement_policy Measurement>
bool jit_runtime<Measurement>::is_selected_block(block_index_t block_index) const {
  assert(block_index < selection.block_count && selection.selected_blocks != nullptr);
  return (selection.selected_blocks[block_index / 8] & (1u << (block_index % 8))) != 0;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::exclude_selected_block(block_index_t block_index) {
  assert(block_index < selection.block_count && selection.selected_blocks != nullptr);
  selection.selected_blocks[block_index / 8] &=
      static_cast<std::uint8_t>(~(1u << (block_index % 8)));
  auto &block = module_view->blocks[block_index];
  if (block.jit_cache_reference >= jit_cache_total_entry_capacity) {
    block.jit_cache_reference = FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
  }
  if constexpr (!std::is_void_v<Measurement>) {
    measurements.mask_changed();
  }
}

template <jit_measurement_policy Measurement>
jit_runtime<Measurement>::patch_transaction::patch_transaction(jit_runtime *owner)
    : runtime(owner), began(!owner->cache.code_memory.patching) {
  if (began) {
    fb_jit_memory_begin(&runtime->cache.code_memory);
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::patch_transaction::close() {
  if (began) {
    began = false;
    fb_jit_memory_commit(&runtime->cache.code_memory);
  }
}

template <jit_measurement_policy Measurement>
jit_runtime<Measurement>::patch_transaction::~patch_transaction() {
  close();
}

template <jit_measurement_policy Measurement>
bool jit_runtime<Measurement>::acquire_active_compile_buffer(const jit_wasm_block *input,
                                                             std::uint8_t *&trace_output) {
  auto *current = &cache.banks[cache.active_bank_id];
  auto remaining = current->capacity_bytes - current->write_offset_bytes;
  if (current->entry_count == current->entry_capacity || remaining < kMinActiveTailBytes) {
    rotate_cache_banks();
    current = &cache.banks[cache.active_bank_id];
    remaining = current->capacity_bytes - current->write_offset_bytes;
  }
  auto *output_base = reinterpret_cast<std::uint8_t *>(cache.code_memory.base);
  trace_output = output_base + current->region_offset_bytes + current->write_offset_bytes;
  const auto max_cap = static_cast<std::uint32_t>(jit_compile_scratch_bytes);
  auto status = fb_jit_compile_block(input, trace_output, std::min(remaining, max_cap));
  if (status != 1 && remaining < max_cap) {
    rotate_cache_banks();
    current = &cache.banks[cache.active_bank_id];
    remaining = current->capacity_bytes - current->write_offset_bytes;
    trace_output = output_base + current->region_offset_bytes + current->write_offset_bytes;
    status = fb_jit_compile_block(input, trace_output, std::min(remaining, max_cap));
  }
  if (status != 1) {
    assert(status == 0);
    return false;
  }
  return true;
}

template <jit_measurement_policy Measurement>
block_index_t
jit_runtime<Measurement>::resolve_structural_successor(block_index_t idx,
                                                       std::uint8_t max_frame_depth) const {
  for (int hops = 0; hops < kMaxStructuralHops && idx < module_view->block_count; ++hops) {
    const auto &b = module_view->blocks[idx];
    if (b.frame_depth > max_frame_depth || b.next_block_index >= module_view->block_count) {
      break;
    }
    const auto &fn = module_view->functions[b.function_index];
    if (fn.code == nullptr || b.byte_span == 0 || b.byte_span > kMaxNoopStructuralSpan) {
      break;
    }
    const auto op = fn.code[b.head_pc - fn.code_pc_offset];
    const wasm_pc_t b_next_pc =
        b.next_block_index == jit_invalid_block_index
            ? jit_invalid_pc
            : module_view->blocks[b.next_block_index].head_pc;
    const bool is_noop_structural =
        (op == kBlock || op == kLoop ||
         (op == kEnd && b.byte_span == 1 && b_next_pc == b.head_pc + 1u));
    if (!is_noop_structural) {
      break;
    }
    idx = b.next_block_index;
  }
  return idx;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::patch_branch_exits(
    jit_trace_header *header, std::uint8_t *trace_output,
    const fireball_wasm_function_execution_view_native &source_fn,
    block_index_t block_index) const {
  auto *exits = reinterpret_cast<jit_trace_boundary_metadata *>(
      trace_output + header->const_rel_offset - 2 * sizeof(jit_trace_boundary_metadata));
  for (int b = 0; b < 2; ++b) {
    assert(exits[b].block_index < module_view->block_count);
    const auto target_idx = resolve_structural_successor(exits[b].block_index, header->frame_depth);
    const auto &target_block = module_view->blocks[target_idx];
    exits[b].block_index = target_idx;
    exits[b].next_block =
        target_block.frame_depth <= header->frame_depth ? &target_block : nullptr;
    exits[b].body_end_ip = target_block.head_pc - source_fn.code_pc_offset;
    exits[b].frame_depth = target_block.frame_depth;
    exits[b].interpreter_terminator_pending = 0;
    exits[b].source_block_index = block_index;
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::patch_normal_exit(
    jit_trace_header *header, std::uint8_t *trace_output,
    const fireball_wasm_function_execution_view_native &source_fn,
    block_index_t block_index) const {
  auto *trace_exit = reinterpret_cast<jit_trace_boundary_metadata *>(
      trace_output + header->const_rel_offset - sizeof(jit_trace_boundary_metadata));
  trace_exit->source_block_index = block_index;
  if (header->exit_kind == FB_NATIVE_JIT_TRACE_NORMAL &&
      trace_exit->interpreter_terminator_pending == 0 &&
      trace_exit->block_index != jit_invalid_block_index &&
      trace_exit->block_index < module_view->block_count) {
    const auto target_idx =
        resolve_structural_successor(trace_exit->block_index, header->frame_depth);
    const auto &target_block = module_view->blocks[target_idx];
    trace_exit->block_index = target_idx;
    trace_exit->body_end_ip = target_block.head_pc - source_fn.code_pc_offset;
    trace_exit->frame_depth = target_block.frame_depth;
    trace_exit->next_block =
        target_block.frame_depth <= header->frame_depth ? &target_block : nullptr;
  } else {
    trace_exit->next_block = nullptr;
  }
}

template <jit_measurement_policy Measurement>
int jit_runtime<Measurement>::compile_one_candidate(block_index_t block_index,
                                                    [[maybe_unused]] wasm_pc_t pc) {
  assert(block_index < module_view->block_count);
  assert(module_view->blocks[block_index].head_pc == pc);
  const jit_wasm_block *input = make_compiler_block_view(block_index, compile_block_storage);
  assert(input != nullptr);

  patch_transaction transaction(this);
  std::uint8_t *trace_output = nullptr;
  if (!acquire_active_compile_buffer(input, trace_output)) {
    return 0;
  }

  auto *header = reinterpret_cast<jit_trace_header *>(trace_output);
  const auto blob_bytes = header->blob_bytes;
  assert(blob_bytes >= jit_trace_header_bytes && blob_bytes <= jit_compile_scratch_bytes);
  const auto &source_block = module_view->blocks[block_index];
  const auto &source_fn = module_view->functions[source_block.function_index];
  if (header->exit_kind == FB_NATIVE_JIT_TRACE_BRANCH) {
    patch_branch_exits(header, trace_output, source_fn, block_index);
  } else {
    patch_normal_exit(header, trace_output, source_fn, block_index);
  }

  install_trace(trace_output, blob_bytes);
  return 1;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::invalidate_block_cache_references() {
  for (std::uint32_t bank_id = 0; bank_id < jit_cache_bank_count; ++bank_id) {
    const auto &b = cache.banks[bank_id];
    for (std::uint32_t i = 0; i < b.entry_count; ++i) {
      const auto value = b.entries[i];
      if (!value.resident()) {
        continue;
      }
      set_unreferenced_marker(trace_header(value)->block_index);
    }
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::set_unreferenced_marker(block_index_t block_index) {
  assert(block_index < module_view->block_count);
  auto &block = module_view->blocks[block_index];
  block.jit_cache_reference = is_selected_block(block_index) ? FB_NATIVE_JIT_NO_TRACE_OBSERVED
                                                             : FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::release_block_markers() {
  assert(module_view != nullptr);
  // Closing the JIT returns every record to the Loader default, so the module runs without it.
  for (block_index_t index = 0; index < module_view->block_count; ++index) {
    module_view->blocks[index].jit_cache_reference = FB_NATIVE_JIT_NO_TRACE_UNOBSERVED;
  }
}

template <jit_measurement_policy Measurement>
jit_cache_entry &jit_runtime<Measurement>::cache_entry_at_reference(std::uint8_t reference) {
  return cache.banks[reference / jit_cache_bank_entry_capacity]
      .entries[reference % jit_cache_bank_entry_capacity];
}

template <jit_measurement_policy Measurement>
std::uint32_t jit_runtime<Measurement>::bank_of_reference(std::uint8_t reference) const {
  assert(reference < jit_cache_total_entry_capacity);
  return reference / jit_cache_bank_entry_capacity;
}

template <jit_measurement_policy Measurement>
std::uint8_t jit_runtime<Measurement>::cache_reference(jit_trace_location location) const {
  assert(location.trace_entry != nullptr && location.bank_id < jit_cache_bank_count);
  const auto index = static_cast<std::uint32_t>(location.trace_entry -
                                                cache.banks[location.bank_id].entries.data());
  assert(index < cache.banks[location.bank_id].entry_count);
  const auto value = location.bank_id * jit_cache_bank_entry_capacity + index;
  assert(value < std::numeric_limits<std::uint8_t>::max());
  return static_cast<std::uint8_t>(value);
}

template <jit_measurement_policy Measurement>
jit_trace_location
jit_runtime<Measurement>::trace_location_from_reference(std::uint8_t reference_value) {
  assert(reference_value != std::numeric_limits<std::uint8_t>::max());
  const auto bank_id = bank_of_reference(reference_value);
  assert(bank_id < jit_cache_bank_count);
  auto &value = cache_entry_at_reference(reference_value);
  assert(value.resident());
  return {&value, bank_id};
}

template <jit_measurement_policy Measurement>
jit_trace_header *jit_runtime<Measurement>::trace_header(jit_cache_entry value) const {
  return reinterpret_cast<jit_trace_header *>(
      reinterpret_cast<std::uint8_t *>(cache.code_memory.base) + value.code_offset);
}

template <jit_measurement_policy Measurement>
std::uintptr_t jit_runtime<Measurement>::trace_body_address(jit_cache_entry value) const {
  return reinterpret_cast<std::uintptr_t>(trace_header(value)) + jit_trace_header_bytes;
}

template <jit_measurement_policy Measurement>
std::uintptr_t jit_runtime<Measurement>::common_trace_entry_address() const {
  return cache.code_memory.base + FB_CONF_JIT_TRACE_COMMON_TRACE_ENTRY_OFFSET;
}

template <jit_measurement_policy Measurement>
wasm_pc_t jit_runtime<Measurement>::trace_successor_pc(jit_cache_entry value) const {
  jit_wasm_block storage{};
  const auto *metadata = block_metadata_for_trace(*trace_header(value), storage);
  return metadata == nullptr ? jit_invalid_pc : metadata->next_pc;
}

template <jit_measurement_policy Measurement>
block_index_t jit_runtime<Measurement>::trace_successor_block_index(jit_cache_entry value) const {
  jit_wasm_block storage{};
  const auto *metadata = block_metadata_for_trace(*trace_header(value), storage);
  return metadata == nullptr ? jit_invalid_block_index : metadata->next_block_index;
}

static bool chain_terminator_is_unsupported(const jit_trace_header *header,
                                            const jit_wasm_block &source) {
  if (header != nullptr && header->exit_kind != FB_NATIVE_JIT_TRACE_NORMAL) {
    return true;
  }
  assert(source.code.data != nullptr);
  const auto terminator = source.offset + source.byte_span;
  return terminator < source.code.bytes &&
         fireball::opcode_has_attribute(source.code.data[terminator],
                                        fireball::kOpcodeDynamicTarget);
}

[[maybe_unused]] static jit_chain_reason
chain_source_rejection_reason(const jit_trace_header &header, const jit_wasm_block &source) {
  if (chain_terminator_is_unsupported(&header, source)) {
    return jit_chain_reason::unsupported_control_flow;
  }
  const auto successor = source.next_pc;
  if (successor == source.head_pc) {
    return jit_chain_reason::self_loop;
  }
  if (successor < source.head_pc) {
    return jit_chain_reason::backedge;
  }
  if (source.loops_to != jit_invalid_pc) {
    return jit_chain_reason::loop_target;
  }
  return chain_terminator_is_unsupported(&header, source)
             ? jit_chain_reason::unsupported_control_flow
             : jit_chain_reason::linked;
}

template <jit_measurement_policy Measurement>
bool jit_runtime<Measurement>::can_chain_from(jit_cache_entry value) const {
  const auto *header = trace_header(value);
  // A trace that ends in an Interpreter CPS handler (a call, a pending terminator) never chains.
  if (header->exit_kind != FB_NATIVE_JIT_TRACE_NORMAL) {
    return false;
  }
  const auto successor = trace_successor_pc(value);
  const auto successor_index = trace_successor_block_index(value);
  if (successor == jit_invalid_pc || successor_index == jit_invalid_block_index) {
    return false;
  }
  assert(successor_index < module_view->block_count);
  assert(module_view->blocks[successor_index].head_pc == successor);
  jit_wasm_block source_storage{};
  const auto *source = block_metadata_for_trace(*header, source_storage);
  assert(source != nullptr);
  assert(source->code.data != nullptr);
  // A block ends before a terminator instruction inside its function body, which ends in `end`.
  const auto terminator = source->offset + source->byte_span;
  assert(terminator < source->code.bytes);
  // The successor of a DynamicTarget terminator (0E, 0F) is known only at run time.
  return !fireball::opcode_has_attribute(source->code.data[terminator],
                                         fireball::kOpcodeDynamicTarget);
}

template <jit_measurement_policy Measurement>
bool jit_runtime<Measurement>::can_chain_to(jit_cache_entry value, jit_cache_entry target) const {
  assert(value.resident() && target.resident());
  if (!can_chain_from(value) || trace_successor_pc(value) != target.head_pc) {
    return false;
  }
  // A call-terminated target exits through an Interpreter CPS handler. A chain only links
  // straight-line continuations, so such a target is never a chain successor.
  if (trace_header(target)->exit_kind == FB_NATIVE_JIT_TRACE_CALL_CPS) {
    return false;
  }
  const auto successor_index = trace_successor_block_index(value);
  if (successor_index != jit_invalid_block_index &&
      successor_index != trace_header(target)->block_index) {
    return false;
  }
  // A straight-line successor chains at any static frame depth: control frames are not runtime
  // state, and the dispatcher takes stack and Interpreter `rel` from the target metadata.
  return true;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::record_runtime_trace_exit(block_index_t source_block_index) {
  if constexpr (!std::is_void_v<Measurement>) {
    // The source is the block whose body ended the completed trace, chained bodies included. A
    // trace end that was not followed by a transition is counted as unobserved.
    assert(source_block_index < module_view->block_count);
    auto &m = this->measurements;
    if (m.pending_runtime_source_block != jit_invalid_block_index) {
      ++m.chain_runtime_unobserved_trace_exits;
    }
    m.pending_runtime_source_block = source_block_index;
  } else {
    (void)source_block_index;
  }
}

template <jit_measurement_policy Measurement>
jit_chain_reason jit_runtime<Measurement>::classify_runtime_transition_reason(
    const jit_wasm_block &source, const jit_trace_header *source_header,
    block_index_t target_block_index, wasm_pc_t target_pc) {
  if (target_pc == source.head_pc) {
    return jit_chain_reason::self_loop;
  }
  if (target_pc < source.head_pc) {
    return jit_chain_reason::backedge;
  }
  if (source.loops_to != jit_invalid_pc && target_pc == source.loops_to) {
    return jit_chain_reason::loop_target;
  }
  if (chain_terminator_is_unsupported(source_header, source) ||
      (target_pc != source.next_pc && target_pc != source.loops_to)) {
    return jit_chain_reason::unsupported_control_flow;
  }
  const auto expected_index =
      target_pc == source.loops_to ? source.loops_to_block_index : source.next_block_index;
  const auto target = lookup_cached_trace(target_pc);
  if (expected_index != target_block_index ||
      (target.trace_entry != nullptr &&
       trace_header(*target.trace_entry)->block_index != target_block_index)) {
    return jit_chain_reason::successor_block_index_mismatch;
  }
  if (target.trace_entry == nullptr) {
    return jit_chain_reason::successor_not_resident;
  }
  if (target.bank_id == cache.oldest_bank_id) {
    return jit_chain_reason::oldest_bank;
  }
  return jit_chain_reason::linked;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::record_runtime_transition_metrics(const jit_wasm_block &source,
                                                                 jit_chain_reason reason,
                                                                 wasm_pc_t target_pc) {
  if constexpr (!std::is_void_v<Measurement>) {
    auto &m = this->measurements;
    if (reason == jit_chain_reason::count) {
      ++m.chain_runtime_unclassified;
      return;
    }
    const auto source_terminator = static_cast<std::uint64_t>(source.offset) + source.byte_span;
    assert(source.code.data != nullptr);
    assert(source_terminator < source.code.bytes);
    const auto source_opcode = source.code.data[source_terminator];
    m.record_chain_runtime(reason, source_opcode);
    // Where the lookup lands relative to the trace end: its next block, its loop head, or another
    // block.
    const auto kind = target_pc == source.next_pc ? m.root_entry_trace_end_next
                      : (source.loops_to != jit_invalid_pc && target_pc == source.loops_to)
                          ? m.root_entry_trace_end_loop
                          : m.root_entry_trace_end_other;
    m.classify_entry(kind, m.control_index(source_opcode));
  } else {
    (void)source;
    (void)reason;
    (void)target_pc;
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::record_runtime_transition(block_index_t target_block_index,
                                                         wasm_pc_t target_pc) {
  if constexpr (!std::is_void_v<Measurement>) {
    auto &m = this->measurements;
    const auto first_event = m.dispatch_first_event;
    m.dispatch_first_event = false;
    const auto source_block_index = m.pending_runtime_source_block;
    if (source_block_index == jit_invalid_block_index) {
      m.classify_entry(first_event ? m.root_entry_dispatch_start : m.root_entry_interpreter,
                       m.root_entry_opcode_other);
      return;
    }
    m.pending_runtime_source_block = jit_invalid_block_index;
    ++m.chain_runtime_transitions;
    jit_wasm_block source_storage{};
    jit_wasm_block target_storage{};
    const auto *source = diagnostic_block_view(source_block_index, source_storage);
    const auto *target_block = diagnostic_block_view(target_block_index, target_storage);
    if (source == nullptr || target_block == nullptr || target_pc == jit_invalid_pc ||
        target_block->head_pc != target_pc) {
      ++m.chain_runtime_unclassified;
      m.classify_entry(m.root_entry_unclassified, m.root_entry_opcode_other);
      return;
    }
    const auto source_trace = lookup_cached_trace(source_block_index, source->head_pc);
    const auto *source_header =
        source_trace.trace_entry == nullptr ? nullptr : trace_header(*source_trace.trace_entry);
    const auto reason =
        classify_runtime_transition_reason(*source, source_header, target_block_index, target_pc);
    record_runtime_transition_metrics(*source, reason, target_pc);
  } else {
    (void)target_block_index;
    (void)target_pc;
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::record_chain_construction(jit_cache_entry source) {
  if constexpr (!std::is_void_v<Measurement>) {
    const auto successor_pc = trace_successor_pc(source);
    const auto successor_index = trace_successor_block_index(source);
    if (successor_pc == jit_invalid_pc || successor_index == jit_invalid_block_index) {
      return;
    }

    const auto *header = trace_header(source);
    jit_wasm_block source_storage{};
    const auto *source_block = block_metadata_for_trace(*header, source_storage);
    assert(source_block != nullptr);
    auto reason = chain_source_rejection_reason(*header, *source_block);
    if (reason == jit_chain_reason::linked) {
      const auto target = lookup_cached_trace(successor_pc);
      if (target.trace_entry == nullptr) {
        reason = jit_chain_reason::successor_not_resident;
      } else if (trace_header(*target.trace_entry)->block_index != successor_index) {
        reason = jit_chain_reason::successor_block_index_mismatch;
      } else if (!can_chain_to(source, *target.trace_entry)) {
        reason = jit_chain_reason::unsupported_control_flow;
      } else if (target.bank_id == cache.oldest_bank_id &&
                 chain_target_header(*header) == nullptr) {
        reason = jit_chain_reason::oldest_bank;
      }
    }
    measurements.record_chain_construction(reason);
  } else {
    (void)source;
  }
}

template <jit_measurement_policy Measurement>
const jit_trace_header *
jit_runtime<Measurement>::chain_target_header(const jit_trace_header &source) const {
  const auto *base = reinterpret_cast<const std::uint8_t *>(&source);
  const auto *exit_meta = reinterpret_cast<const jit_trace_boundary_metadata *>(
      base + source.const_rel_offset - sizeof(jit_trace_boundary_metadata));
  const auto *next_block =
      static_cast<const fireball_wasm_block_execution_view_native *>(exit_meta->next_block);
  if (next_block == nullptr || next_block->jit_cache_reference >= jit_cache_total_entry_capacity) {
    return nullptr;
  }
  const auto offset = cache.trace_offsets[next_block->jit_cache_reference];
  return reinterpret_cast<const jit_trace_header *>(
      reinterpret_cast<const std::uint8_t *>(cache.code_memory.base) + offset);
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::retire_cache_bank(std::uint32_t id) {
  assert(id < jit_cache_bank_count);
  auto &b = cache.banks[id];
  for (std::uint32_t i = 0; i < b.entry_count; ++i) {
    const auto value = b.entries[i];
    if (value.resident()) {
      const auto evicted_block = trace_header(value)->block_index;
      set_unreferenced_marker(evicted_block);
      if constexpr (!std::is_void_v<Measurement>) {
        measurements.trace_evicted(evicted_block);
      }
    }
    b.entries[i] = jit_cache_entry{};
  }
  b.entry_count = b.resident_bytes = b.write_offset_bytes = 0;
}

template <jit_measurement_policy Measurement> void jit_runtime<Measurement>::rotate_cache_banks() {
  retire_cache_bank(cache.oldest_bank_id);
  const auto new_active = cache.oldest_bank_id;
  cache.oldest_bank_id = cache.warm_bank_id;
  cache.warm_bank_id = cache.active_bank_id;
  cache.active_bank_id = new_active;
  if constexpr (!std::is_void_v<Measurement>) {
    measurements.cache_rotated();
    measurements.cache_changed();
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::allocate_in_active_or_rotate(wasm_pc_t pc, std::uint32_t bytes,
                                                            code_offset_t &offset) {
  auto &current = cache.banks[cache.active_bank_id];
  if constexpr (!std::is_void_v<Measurement>) {
    invalidate_block_cache_references();
  }
#ifdef NDEBUG
  constexpr bool sorted_alloc = !std::is_void_v<Measurement>;
#else
  constexpr bool sorted_alloc = true;
#endif
  auto *code_base = reinterpret_cast<std::uint8_t *>(cache.code_memory.base);
  if (!current.allocate(code_base, pc, bytes, offset, sorted_alloc)) {
    rotate_cache_banks();
    [[maybe_unused]] const auto allocated = cache.banks[cache.active_bank_id].allocate(
        code_base, pc, bytes, offset, sorted_alloc);
    assert(allocated);
  }
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::link_exit_target_block(std::uint8_t *output,
                                                      jit_trace_header *header) const {
  if (header->exit_kind != FB_NATIVE_JIT_TRACE_BRANCH &&
      header->const_rel_offset >= jit_trace_header_bytes + sizeof(jit_trace_boundary_metadata)) {
    auto *trace_exit = reinterpret_cast<jit_trace_boundary_metadata *>(
        output + header->const_rel_offset - sizeof(jit_trace_boundary_metadata));
    if (trace_exit->next_block == nullptr && module_view != nullptr &&
        trace_exit->block_index < module_view->block_count) {
      const auto &target_block = module_view->blocks[trace_exit->block_index];
      if (target_block.frame_depth <= header->frame_depth) {
        trace_exit->next_block = &target_block;
      }
    }
  }
}

#ifdef NDEBUG
template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::sync_trace_cache_references(block_index_t block_index,
                                                           code_offset_t offset) {
  const auto &active = cache.banks[cache.active_bank_id];
  const auto bank_base = cache.active_bank_id * jit_cache_bank_entry_capacity;
  assert(active.entry_count != 0);
  const auto reference = static_cast<std::uint8_t>(bank_base + active.entry_count - 1);
  cache.trace_offsets[reference] = static_cast<std::uint16_t>(offset);
  module_view->blocks[block_index].jit_cache_reference = reference;
}
#else
template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::sync_trace_cache_references(block_index_t, code_offset_t) {
  for (std::uint32_t bank_id = 0; bank_id < jit_cache_bank_count; ++bank_id) {
    const auto &bank = cache.banks[bank_id];
    const auto bank_base = bank_id * jit_cache_bank_entry_capacity;
    for (std::uint32_t i = 0; i < bank.entry_count; ++i) {
      const auto &entry = bank.entries[i];
      const auto reference = static_cast<std::uint8_t>(bank_base + i);
      cache.trace_offsets[reference] = static_cast<std::uint16_t>(entry.code_offset);
      const auto entry_block_index = trace_header(entry)->block_index;
      module_view->blocks[entry_block_index].jit_cache_reference = reference;
    }
  }
}
#endif

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::install_trace(const std::uint8_t *blob, std::uint32_t bytes) {
  assert(blob != nullptr && bytes >= jit_trace_header_bytes &&
         bytes <= FB_CONF_JIT_CACHE_BANK_CAPACITY_BYTES);
  const auto *input_header = reinterpret_cast<const jit_trace_header *>(blob);
  const auto pc = input_header->head_pc;
  assert(input_header->blob_bytes == bytes && pc != jit_invalid_pc &&
         cache.banks[cache.warm_bank_id].find_entry_by_pc(pc) == nullptr &&
         cache.banks[cache.oldest_bank_id].find_entry_by_pc(pc) == nullptr);
  const auto block_index = input_header->block_index;

  patch_transaction transaction(this);
  code_offset_t offset = jit_invalid_code_offset;
  allocate_in_active_or_rotate(pc, bytes, offset);

  auto *output = reinterpret_cast<std::uint8_t *>(cache.code_memory.base) + offset;
  if (output != blob) {
    std::memcpy(output, blob, bytes);
  }
  auto *header = reinterpret_cast<jit_trace_header *>(output);
  header->common_code_relative =
      static_cast<std::int32_t>(FB_CONF_JIT_TRACE_COMMON_CHAIN_DISPATCH_OFFSET) -
      static_cast<std::int32_t>(offset);
  link_exit_target_block(output, header);
  sync_trace_cache_references(block_index, offset);

  if constexpr (!std::is_void_v<Measurement>) {
    measurements.trace_inserted(pc);
    measurements.trace_installed(block_index, bytes);
    measurements.cache_changed();
  }
  transaction.close();
}

template <jit_measurement_policy Measurement>
jit_trace_location jit_runtime<Measurement>::lookup_cached_trace(block_index_t block_index,
                                                                 [[maybe_unused]] wasm_pc_t pc) {
  assert(pc != jit_invalid_pc);
  assert(block_index < module_view->block_count && module_view->blocks[block_index].head_pc == pc);
  const auto &basic_block = module_view->blocks[block_index];
  if (basic_block.jit_cache_reference >= jit_cache_total_entry_capacity) {
    return {};
  }
  // All generations execute in place; rotation owns retirement and unlinking.
  const auto location = trace_location_from_reference(basic_block.jit_cache_reference);
  assert(location.trace_entry->head_pc == pc &&
         trace_header(*location.trace_entry)->block_index == block_index);
  return location;
}

template <jit_measurement_policy Measurement>
jit_trace_location jit_runtime<Measurement>::lookup_cached_trace(wasm_pc_t pc) {
  if constexpr (!std::is_void_v<Measurement>) {
    const auto block_index = block_index_for_pc(pc);
    if (block_index == jit_invalid_block_index) {
      return {};
    }
    return lookup_cached_trace(block_index, pc);
  }
  (void)pc;
  return {};
}

template <jit_measurement_policy Measurement>
int jit_provider_adapter<Measurement>::fb_jit_runtime_flush(runtime_type *runtime) {
  for (std::uint32_t id = 0; id < fireball::jit_cache_bank_count; ++id) {
    runtime->retire_cache_bank(id);
  }
  if constexpr (!std::is_void_v<Measurement>) {
    runtime->measurements.cache_changed();
  }
  return 1;
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::select_offline_blocks(std::uint8_t *scratch,
                                                     std::size_t scratch_bytes) {
  const auto block_count = module_view->block_count;
  if (block_count == 0u) {
    return;
  }
  fireball::select_offline_blocks(module_view, selection.selected_blocks, selection.block_count,
                                  jit_cache_total_entry_capacity, scratch, scratch_bytes);
  for (std::uint32_t i = 0; i < block_count; ++i) {
    if (module_view->blocks[i].jit_cache_reference >= jit_cache_total_entry_capacity) {
      set_unreferenced_marker(i);
    }
  }
}

template <jit_measurement_policy Measurement>
int jit_provider_adapter<Measurement>::fb_jit_runtime_compile(
    [[maybe_unused]] runtime_type *runtime) {
  return 0;
}

template <jit_measurement_policy Measurement>
int jit_provider_adapter<Measurement>::finish_boundary([[maybe_unused]] runtime_type *runtime,
                                                       [[maybe_unused]] int yielded) {
  return 1;
}

template <jit_measurement_policy Measurement>
void jit_provider_adapter<Measurement>::fb_jit_runtime_close(runtime_type *runtime) {
  runtime->invalidate_block_cache_references();
  runtime->release_block_markers();
  runtime->~runtime_type();
}

template <jit_measurement_policy Measurement>
void jit_runtime<Measurement>::record_judged_trace(block_index_t block_index, wasm_pc_t pc) {
  if constexpr (!std::is_void_v<Measurement>) {
    record_runtime_transition(block_index, pc);
    measurements.count_root_entry();
    measurements.trace_entered(block_index);
  } else {
    (void)block_index;
    (void)pc;
  }
}

template <jit_measurement_policy Measurement>
int jit_provider_adapter<Measurement>::observe_runtime_block(std::uintptr_t owner,
                                                             block_index_t block_index,
                                                             wasm_pc_t pc) {
  assert(owner != 0);
  auto &runtime = *reinterpret_cast<runtime_type *>(owner);
  assert(runtime.is_selected_block(block_index));
  if constexpr (!std::is_void_v<Measurement>) {
    runtime.record_runtime_transition(block_index, pc);
    runtime.measurements.interpreter_block_entered();
  }
  int status = 0;
  if constexpr (std::is_void_v<Measurement>) {
    status = runtime.compile_one_candidate(block_index, pc);
  } else {
    typename Measurement::compile_scope timing(runtime.measurements);
    status = runtime.compile_one_candidate(block_index, pc);
  }
  if (status != 1) {
    runtime.exclude_selected_block(block_index);
  }
  return 1;
}

template <jit_measurement_policy Measurement>
int jit_provider_adapter<Measurement>::finish_runtime_boundary(std::uintptr_t owner,
                                                               std::uint32_t status) {
  assert(owner != 0);
  auto *runtime = reinterpret_cast<runtime_type *>(owner);
  return finish_boundary(runtime, status == fireball::wasm_runtime::kDispatchYield);
}

template <jit_measurement_policy Measurement>
std::size_t jit_provider_adapter<Measurement>::workspace_size(
    const fireball_wasm_module_execution_view_native *view) {
  const std::size_t mask_bytes = (static_cast<std::size_t>(view->block_count) + 7u) / 8u;
  return jit_api::runtime_function_table_bytes() + mask_bytes +
         fireball::offline_scratch_bytes(view);
}

template <jit_measurement_policy Measurement>
std::size_t jit_provider_adapter<Measurement>::data_region_size(
    const fireball_wasm_module_execution_view_native *view) {
  const auto alignment = fireball::executable_region_alignment();
  const auto bytes = sizeof(runtime_type) + workspace_size(view);
  return (bytes + alignment - 1) & ~(alignment - 1);
}

template <jit_measurement_policy Measurement>
std::size_t jit_provider_adapter<Measurement>::fb_jit_plugin_alignment() {
  return fireball::executable_region_alignment();
}

template <jit_measurement_policy Measurement>
std::size_t jit_provider_adapter<Measurement>::fb_jit_plugin_required_bytes(
    const fireball_wasm_module_execution_view_native *view) {
  const auto alignment = fb_jit_plugin_alignment();
  return data_region_size(view) +
         ((FB_CONF_JIT_CACHE_REGION_BYTES + alignment - 1) & ~(alignment - 1));
}

template <jit_measurement_policy Measurement>
typename jit_provider_adapter<Measurement>::runtime_type *
jit_provider_adapter<Measurement>::fb_jit_plugin_init(
    std::uint8_t *region, [[maybe_unused]] std::size_t bytes,
    const fireball_wasm_module_execution_view_native *view,
    [[maybe_unused]] std::uint32_t module_id, const fireball_native_cps_handler *call_handlers) {
  assert(view != nullptr && region != nullptr && bytes == fb_jit_plugin_required_bytes(view) &&
         reinterpret_cast<std::uintptr_t>(region) % fb_jit_plugin_alignment() == 0);
  assert(call_handlers != nullptr && call_handlers[0] != nullptr && call_handlers[1] != nullptr);
  auto *runtime = ::new (region) runtime_type{};
  if constexpr (!std::is_void_v<Measurement>) {
    runtime->measurements.owns_memory = false;
  }
  runtime->provider = {reinterpret_cast<std::uintptr_t>(runtime),
                       observe_runtime_block,
                       finish_runtime_boundary,
                       0,
                       0,
                       nullptr};
  fireball::borrow_executable_region(&runtime->cache.code_memory, region + data_region_size(view),
                                     FB_CONF_JIT_CACHE_REGION_BYTES);
  auto *workspace = region + sizeof(runtime_type);
  const auto *function_table = jit_api::initialize_runtime_function_table(workspace, call_handlers);
  fireball::initialize_common_code(&runtime->cache.code_memory, function_table,
                                   runtime->cache.trace_offsets.data());
  runtime->provider.trace_entry_address = runtime->common_trace_entry_address();
  runtime->provider.code_base = runtime->cache.code_memory.base;
  runtime->provider.trace_offsets = runtime->cache.trace_offsets.data();
  fb_jit_memory_commit(&runtime->cache.code_memory);
  constexpr code_offset_t offsets[] = {FB_CONF_JIT_CACHE_ACTIVE_OFFSET_BYTES,
                                       FB_CONF_JIT_CACHE_WARM_OFFSET_BYTES,
                                       FB_CONF_JIT_CACHE_OLDEST_OFFSET_BYTES};
  for (std::uint32_t i = 0; i < fireball::jit_cache_bank_count; ++i) {
    runtime->cache.banks[i].capacity_bytes = FB_CONF_JIT_CACHE_BANK_CAPACITY_BYTES;
    runtime->cache.banks[i].entry_capacity = fireball::jit_cache_bank_entry_capacity;
    runtime->cache.banks[i].region_offset_bytes = offsets[i];
  }
  runtime->module_view = view;
  const std::size_t mask_bytes = (static_cast<std::size_t>(view->block_count) + 7u) / 8u;
  auto *selected_mask = workspace + jit_api::runtime_function_table_bytes();
  runtime->selection = {selected_mask, view->block_count};
  auto *scratch = selected_mask + mask_bytes;
  runtime->select_offline_blocks(scratch, fireball::offline_scratch_bytes(view));
  if constexpr (!std::is_void_v<Measurement>) {
    runtime->measurements.profile_bound();
    runtime->measurements.mask_changed();
  }
  return runtime;
}

template <jit_measurement_policy Measurement>
const fb_native_jit_provider *
jit_provider_adapter<Measurement>::fb_jit_plugin_provider(runtime_type *runtime) {
  return runtime == nullptr ? nullptr : &runtime->provider;
}
using configured_jit_provider_adapter = jit_provider_adapter<FB_JIT_RUNTIME_MEASUREMENT>;
template struct jit_runtime<FB_JIT_RUNTIME_MEASUREMENT>;
template struct jit_provider_adapter<FB_JIT_RUNTIME_MEASUREMENT>;
} // namespace fireball

// Each library selects its measurement type before including this shared C
// facade.
namespace {
using provider_adapter = fireball::configured_jit_provider_adapter;

provider_adapter::runtime_type *runtime_from_provider(const fb_native_jit_provider *provider) {
  assert(provider != nullptr && provider->owner != 0);
  return reinterpret_cast<provider_adapter::runtime_type *>(provider->owner);
}
} // namespace

extern "C" int fb_jit_runtime_flush(const fb_native_jit_provider *provider) {
  auto *runtime = runtime_from_provider(provider);
  return provider_adapter::fb_jit_runtime_flush(runtime);
}

extern "C" int fb_jit_runtime_compile(const fb_native_jit_provider *provider) {
  auto *runtime = runtime_from_provider(provider);
  return provider_adapter::fb_jit_runtime_compile(runtime);
}

extern "C" void fb_jit_runtime_close(const fb_native_jit_provider *provider) {
  auto *runtime = runtime_from_provider(provider);
  provider_adapter::fb_jit_runtime_close(runtime);
}

extern "C" std::size_t fb_jit_plugin_alignment() {
  return provider_adapter::fb_jit_plugin_alignment();
}

extern "C" std::size_t
fb_jit_plugin_required_bytes(const fireball_wasm_module_execution_view_native *view) {
  return provider_adapter::fb_jit_plugin_required_bytes(view);
}

extern "C" const fb_native_jit_provider *
fb_jit_plugin_init(std::uint8_t *region, std::size_t bytes,
                   const fireball_wasm_module_execution_view_native *view, std::uint32_t module_id,
                   const fireball_native_cps_handler *call_handlers) {
  auto *runtime =
      provider_adapter::fb_jit_plugin_init(region, bytes, view, module_id, call_handlers);
  return provider_adapter::fb_jit_plugin_provider(runtime);
}
