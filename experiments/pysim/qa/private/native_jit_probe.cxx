// QA owns inspection and explicit cache manipulation.
#include "../../native/tier3_plugins/jit/jit_runtime.hxx"
#include "../../native/tier3_plugins/jit/jit_runtime_apis.hxx"
#include "jit_measurements.hxx"
#include "jit_native_probe.hxx"
#include <algorithm>
#include <span>

struct fb_native_dispatch_extension_call {
  fb_native_dispatch_call call;
  const fb_native_execution_extension *extension;
};

namespace fireball {
using configured_jit_provider_adapter = jit_provider_adapter<jit_measurements>;
}
using provider_adapter = fireball::configured_jit_provider_adapter;

using qa_jit_runtime = provider_adapter::runtime_type;
static bool qa_runtime_observe([[maybe_unused]] const fb_native_dispatch_call *input,
                               [[maybe_unused]] std::uint32_t pc) {
  return false;
}

static void qa_runtime_judged(const fb_native_dispatch_call *input, block_index_t block_index,
                              wasm_pc_t pc) {
  if (input == nullptr || input->jit_provider == nullptr || input->jit_provider->owner == 0) {
    return;
  }
  auto &runtime = *reinterpret_cast<qa_jit_runtime *>(input->jit_provider->owner);
  runtime.record_judged_trace(block_index, pc);
}

static void qa_runtime_trace_executed(const fb_native_dispatch_call *input,
                                      std::uintptr_t trace_cookie) {
  if (input == nullptr || input->context == nullptr || input->jit_provider == nullptr ||
      input->jit_provider->owner == 0 || trace_cookie == 0) {
    return;
  }
  auto &runtime = *reinterpret_cast<qa_jit_runtime *>(input->jit_provider->owner);
  const auto *context = static_cast<const fireball_execution_context_native *>(input->context);
  auto *header = reinterpret_cast<const fireball::jit_trace_header *>(trace_cookie);
  for (std::uint32_t visited = 0;
       header != nullptr &&
       visited < fireball::jit_cache_bank_count * fireball::jit_cache_bank_entry_capacity;
       ++visited) {
    if (header->const_rel_offset <= header->blob_bytes) {
      const auto *rel = reinterpret_cast<const std::uint8_t *>(header) + header->const_rel_offset;
      if (context->rel == rel) {
        return;
      }
    }
    header = runtime.chain_target_header(*header);
  }
  // Not a CPS exit of the chain: the trace completed. The terminal body is the current block.
  const auto *module =
      context->call_stack != nullptr && context->call_stack->size != 0
          ? context->call_stack->frames[context->call_stack->size - 1].function_view->module_view
          : nullptr;
  const auto block_index =
      (context->current_block != nullptr && module != nullptr && module->blocks != nullptr)
          ? static_cast<std::uint16_t>(context->current_block - module->blocks)
          : static_cast<std::uint16_t>(0xFFFF);
  runtime.record_runtime_trace_exit(block_index);
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_dispatch(
    int (*dispatch)(const fb_native_dispatch_extension_call *, fb_native_result *),
    const fb_native_dispatch_call *input, fb_native_result *result) {
  if (dispatch == nullptr || input == nullptr || result == nullptr ||
      input->jit_provider == nullptr || input->jit_provider->owner == 0) {
    return 0;
  }
  const fb_native_execution_extension extension{input->jit_provider->owner, qa_runtime_observe,
                                                qa_runtime_trace_executed, qa_runtime_judged};
  const fb_native_dispatch_extension_call extension_call{*input, &extension};
  auto &runtime = *reinterpret_cast<qa_jit_runtime *>(input->jit_provider->owner);
  auto &measurements = runtime.measurements;
  measurements.dispatch_first_event = true;
  const auto status = dispatch(&extension_call, result);
  measurements.dispatch_first_event = false;
  // A trace end with no root entry or observation after it in this dispatch is unobserved.
  if (measurements.pending_runtime_source_block != fireball::jit_invalid_block_index) {
    ++measurements.chain_runtime_unobserved_trace_exits;
    measurements.pending_runtime_source_block = fireball::jit_invalid_block_index;
  }
  return status;
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_flush(qa_jit_runtime *runtime) {
  return provider_adapter::fb_jit_runtime_flush(runtime);
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_compile(qa_jit_runtime *runtime) {
  return provider_adapter::fb_jit_runtime_compile(runtime);
}
extern "C" FB_PYSIM_ABI_EXPORT void fb_qa_runtime_close(qa_jit_runtime *runtime) {
  provider_adapter::fb_jit_runtime_close(runtime);
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_yield([[maybe_unused]] qa_jit_runtime *runtime) {
  return 1;
}
static_assert(sizeof(fireball::jit_provider_adapter<void>::runtime_type) < sizeof(qa_jit_runtime));

extern "C" std::int64_t fb_jit_card_index(std::uint64_t bytes, std::uint32_t shift,
                                          std::uint32_t pc) {
  return fireball::jit_card_index(bytes, shift, pc);
}

extern "C" std::int64_t fb_jit_card_count(std::uint64_t bytes, std::uint32_t shift) {
  return fireball::jit_card_count(bytes, shift);
}

// Snapshot records are QA fixtures, not an interpreter/plugin contract.
struct fb_native_trace_descriptor {
  std::uint32_t head_pc;
  std::uintptr_t entry_address;
  std::uint32_t byte_span, stack_words, frame_depth;
  std::uint32_t next_pc, loops_to, chain_next_pc, chain_stack_words;
  std::uint32_t chain_body_count;
  std::uint32_t *exec_count;
};
static int build_dispatch_table(qa_jit_runtime *runtime,
                                std::span<fb_native_trace_descriptor> output) {
  if (runtime == nullptr) {
    return -1;
  }
  std::array<std::uint32_t, fireball::jit_cache_bank_count> index{};
  std::size_t count = 0;
  while (true) {
    fireball::jit_cache_entry selected{};
    std::uint32_t selected_bank = fireball::jit_cache_bank_count;
    for (std::uint32_t id = 0; id < fireball::jit_cache_bank_count; ++id) {
      const auto &b = runtime->cache.banks[id];
      while (index[id] < b.entry_count && !b.entries[index[id]].resident()) {
        ++index[id];
      }
      if (index[id] < b.entry_count &&
          (!selected.resident() || b.entries[index[id]].head_pc < selected.head_pc)) {
        selected = b.entries[index[id]];
        selected_bank = id;
      }
    }
    if (!selected.resident()) {
      break;
    }
    const auto *header = runtime->trace_header(selected);
    fireball::jit_wasm_block block_storage{};
    const auto *block =
        header == nullptr ? nullptr : runtime->block_metadata_for_trace(*header, block_storage);
    const auto entry_address = runtime->trace_body_address(selected);
    if (count == output.size() || block == nullptr || entry_address == 0 ||
        header->blob_bytes == 0) {
      return -1;
    }
    auto *executions = runtime->measurements.body_counter(header->block_index);
    const auto *next = runtime->chain_target_header(*header);
    const auto next_pc = next == nullptr ? fireball::jit_invalid_pc : next->head_pc;
    const auto words = header->chain_words;
    output[count++] = {selected.head_pc,
                       entry_address,
                       block->byte_span,
                       header->stack_words,
                       block->frame_depth,
                       block->next_pc,
                       block->loops_to,
                       next_pc,
                       words,
                       header->chain_body_count,
                       executions};
    ++index[selected_bank];
  }
  return static_cast<int>(count);
}
namespace fireball {
enum class cache_field : std::uint32_t {
  evictions = 4,
  generation = 5,
  aging_steps = 6,
  aging_units = 7,
  aging_scanned = 8,
  bank_used = 9,
  bank_entry_capacity = 11,
  history_visits = 15,
  history_overwritten = 16,
  history_approximate = 17,
  trackable_generation = 18,
  queue_count = 19,
  resident_count = 20,
  rotations = 21,
  aging_ns = 22,
  compile_attempts = 23,
  compile_ns = 24,
};
}
extern "C" FB_PYSIM_ABI_EXPORT std::uint64_t fb_jit_runtime_scalar(const qa_jit_runtime *runtime,
                                                                   std::uint32_t field) {
  switch (static_cast<fireball::cache_field>(field)) {
  case fireball::cache_field::evictions:
    return runtime->measurements.evictions;
  case fireball::cache_field::generation:
    return runtime->measurements.generation;
  case fireball::cache_field::aging_steps:
    return runtime->measurements.aging_steps;
  case fireball::cache_field::aging_units:
    return runtime->measurements.aging_units;
  case fireball::cache_field::aging_scanned:
    return runtime->measurements.aging_scanned;
  case fireball::cache_field::bank_used: {
    std::uint64_t bytes = 0;
    for (const auto &bank : runtime->cache.banks) {
      bytes += bank.resident_bytes;
    }
    return bytes;
  }
  case fireball::cache_field::bank_entry_capacity: {
    std::uint64_t capacity = 0;
    for (const auto &bank : runtime->cache.banks) {
      capacity += bank.entry_capacity;
    }
    return capacity;
  }
  case fireball::cache_field::history_visits:
    return runtime->measurements.history_visits;
  case fireball::cache_field::history_overwritten:
    return runtime->measurements.history_overwritten;
  case fireball::cache_field::history_approximate:
    return runtime->measurements.history_approximate;
  case fireball::cache_field::trackable_generation:
    return runtime->measurements.trackable_generation;
  case fireball::cache_field::queue_count:
    return 0;
  case fireball::cache_field::resident_count: {
    std::uint64_t count = 0;
    for (const auto &bank : runtime->cache.banks) {
      for (std::uint32_t i = 0; i < bank.entry_count; ++i) {
        if (bank.entries[i].resident()) {
          ++count;
        }
      }
    }
    return count;
  }
  case fireball::cache_field::rotations:
    return runtime->measurements.rotations;
  case fireball::cache_field::aging_ns:
    return runtime->measurements.aging_ns;
  case fireball::cache_field::compile_attempts:
    return runtime->measurements.compile_attempts;
  case fireball::cache_field::compile_ns:
    return runtime->measurements.compile_ns;
  default:
    return 0;
  }
}
struct qa_cache_lookup {
  std::uint8_t bank_id;
};
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_find(qa_jit_runtime *runtime, std::uint32_t pc,
                                                       qa_cache_lookup *output) {
  if (runtime == nullptr || output == nullptr) {
    return 0;
  }
  const auto location = runtime->lookup_cached_trace(pc);
  if (location.trace_entry == nullptr) {
    return 0;
  }
  *output = {static_cast<std::uint8_t>(location.bank_id)};
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT const fireball::jit_trace_header *
fb_qa_runtime_header(qa_jit_runtime *runtime, std::uint32_t pc) {
  if (runtime == nullptr) {
    return nullptr;
  }
  const auto location = runtime->lookup_cached_trace(pc);
  return location.trace_entry == nullptr ? nullptr : runtime->trace_header(*location.trace_entry);
}
extern "C" FB_PYSIM_ABI_EXPORT int
fb_jit_runtime_insert(qa_jit_runtime *runtime, const std::uint8_t *blob, std::uint32_t bytes) {
  if (runtime == nullptr || blob == nullptr || bytes < fireball::jit_trace_header_bytes) {
    return 0;
  }
  runtime->install_trace({blob, bytes});
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_lookup(qa_jit_runtime *runtime, std::uint32_t pc,
                                                         qa_cache_lookup *output) {
  if (runtime == nullptr || output == nullptr) {
    return 0;
  }
  const auto location = runtime->lookup_cached_trace(pc);
  if (location.trace_entry == nullptr) {
    return 0;
  }
  *output = {static_cast<std::uint8_t>(location.bank_id)};
  return 1;
}
// The aging sweep parameters are build-time configuration of the library; QA reads them back.
// Card state of a product runtime, read back for QA views. The runtime owns these arrays.
struct qa_card_views {
  std::uintptr_t states;
  std::uintptr_t dirty;
  std::uintptr_t trackable;
  std::uintptr_t cursor;
  std::uint32_t cards;
  std::uint32_t state_bytes;
  std::uint32_t dirty_bytes;
};
extern "C" FB_PYSIM_ABI_EXPORT void fb_qa_runtime_card_views(const qa_jit_runtime *runtime,
                                                             qa_card_views *output) {
  if (runtime == nullptr || output == nullptr) {
    return;
  }
  const auto mask_bytes = static_cast<std::uint32_t>(
      std::min<std::size_t>((static_cast<std::size_t>(runtime->selection.block_count) + 7u) / 8u,
                            runtime->selection.selected_blocks.size()));
  *output = {
      0,         0, reinterpret_cast<std::uintptr_t>(runtime->selection.selected_blocks.data()),
      0,         0, 0,
      mask_bytes};
}
extern "C" FB_PYSIM_ABI_EXPORT std::uint32_t fb_qa_aging_step_units() {
  return FB_CONF_JIT_AGING_STEP_UNITS;
}
extern "C" FB_PYSIM_ABI_EXPORT std::uint32_t fb_qa_aging_step_scan_bytes() {
  return FB_CONF_JIT_AGING_STEP_SCAN_BYTES;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_rotate(qa_jit_runtime *runtime) {
  if (runtime == nullptr) {
    return 0;
  }
  runtime->rotate_cache_banks();
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_suppress(qa_jit_runtime *runtime,
                                                           std::uint32_t pc) {
  if (runtime == nullptr) {
    return 0;
  }
  const auto idx = runtime->block_index_for_pc(pc);
  if (idx != fireball::jit_invalid_block_index) {
    runtime->exclude_selected_block(idx);
  }
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_record([[maybe_unused]] qa_jit_runtime *runtime,
                                                         [[maybe_unused]] std::uint32_t pc) {
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int
fb_jit_runtime_filtered_lookup(qa_jit_runtime *runtime, std::uint32_t pc, qa_cache_lookup *output) {
  if (runtime == nullptr || output == nullptr) {
    return 0;
  }
  const auto idx = runtime->block_index_for_pc(pc);
  if (idx == fireball::jit_invalid_block_index || !runtime->is_selected_block(idx)) {
    return 0;
  }
  const auto location = runtime->lookup_cached_trace(pc);
  if (location.trace_entry == nullptr) {
    return 0;
  }
  *output = {static_cast<std::uint8_t>(location.bank_id)};
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_snapshot(qa_jit_runtime *runtime,
                                                          fb_native_trace_descriptor *output,
                                                          std::uint32_t capacity) {
  if (output == nullptr && capacity != 0) {
    return -1;
  }
  return build_dispatch_table(runtime, {output, capacity});
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_visits(qa_jit_runtime *runtime,
                                                        [[maybe_unused]] const std::uint32_t *pcs,
                                                        [[maybe_unused]] std::uint32_t capacity,
                                                        std::uint64_t total) {
  if (runtime == nullptr) {
    return 0;
  }
  if (total == 0) {
    return 1;
  }
  runtime->measurements.history_visits += total;
  return 1;
}
extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_runtime_analyze([[maybe_unused]] qa_jit_runtime *runtime,
                                                         [[maybe_unused]] int yielded) {
  return 1;
}
struct qa_dispatch_buffers {
  const fb_native_trace_descriptor *entries;
  std::uint32_t count;
  const std::uint8_t *mask;
  std::uint32_t cards, shift, mask_bytes;
  std::uint32_t *history;
  std::uint64_t history_bytes;
  // The shared trace entry: the callable of every trace in `entries`.
  std::uintptr_t common_trace_entry;
  // The runtime's provider: its code base, offset table, and admission records are the ones the
  // block records name.
  const fb_native_jit_provider *runtime_provider;
};
struct qa_dispatch_owner {
  const qa_dispatch_buffers &buffers;
  std::uint32_t visits = 0;
};

static const fb_native_trace_descriptor *qa_find(const qa_dispatch_buffers &b, wasm_pc_t pc) {
  for (std::uint32_t i = 0; i < b.count; ++i) {
    if (b.entries[i].head_pc == pc) {
      return b.entries + i;
    }
  }
  return nullptr;
}

static int qa_observe_block(std::uintptr_t owner, block_index_t, wasm_pc_t) {
  return owner == 0 ? -1 : 1;
}

static int qa_finish_boundary(std::uintptr_t owner, std::uint32_t) { return owner == 0 ? 0 : 1; }

// The harness counts its root entries in the snapshot, not in the runtime's measurements.
static void qa_harness_judged(const fb_native_dispatch_call *, block_index_t, wasm_pc_t) {}

static qa_dispatch_owner *qa_owner(const fb_native_dispatch_call *input) {
  if (input == nullptr) {
    return nullptr;
  }
  const auto *extension_call = reinterpret_cast<const fb_native_dispatch_extension_call *>(input);
  if (extension_call->extension == nullptr || extension_call->extension->owner == 0) {
    return nullptr;
  }
  return reinterpret_cast<qa_dispatch_owner *>(extension_call->extension->owner);
}

static bool qa_observe(const fb_native_dispatch_call *input, std::uint32_t pc) {
  auto *owner = qa_owner(input);
  if (owner == nullptr) {
    return false;
  }
  auto &dispatch = *owner;
  const auto &b = dispatch.buffers;
  const auto card = pc >> b.shift;
  if (card >= b.cards || b.history_bytes == 0 || ((b.mask[card >> 3] >> (card & 7)) & 1u) == 0) {
    return false;
  }
  b.history[dispatch.visits++ % (b.history_bytes / sizeof(std::uint32_t))] = pc;
  return true;
}

static void qa_trace_executed(const fb_native_dispatch_call *input, std::uintptr_t trace_cookie) {
  auto *owner = qa_owner(input);
  if (owner == nullptr || trace_cookie == 0) {
    return;
  }
  const auto &b = owner->buffers;
  const auto *header = reinterpret_cast<const fireball::jit_trace_header *>(trace_cookie);
  auto *current = qa_find(b, header->head_pc);
  if (current == nullptr) {
    return;
  }
  std::uint32_t count = 0;
  while (current != nullptr && count++ < b.count) {
    if (current->exec_count != nullptr && *current->exec_count != fireball::jit_invalid_pc) {
      ++*current->exec_count;
    }
    current = current->chain_next_pc == fireball::jit_invalid_pc
                  ? nullptr
                  : qa_find(b, current->chain_next_pc);
  }
}

extern "C" FB_PYSIM_ABI_EXPORT int
fb_qa_dispatch(int (*dispatch)(const fb_native_dispatch_extension_call *, fb_native_result *),
               const qa_dispatch_buffers *buffers, const fb_native_dispatch_call *input,
               fb_native_result *result) {
  if (dispatch == nullptr || buffers == nullptr || input == nullptr || result == nullptr ||
      buffers->runtime_provider == nullptr || buffers->shift >= 32 ||
      buffers->mask_bytes < (buffers->cards + 7u) / 8u ||
      buffers->history_bytes < sizeof(std::uint32_t) || buffers->history == nullptr ||
      buffers->history_bytes % sizeof(std::uint32_t) != 0 ||
      (buffers->cards != 0 && buffers->mask == nullptr) ||
      (buffers->count != 0 && buffers->entries == nullptr)) {
    return 0;
  }
  auto call = *input;
  qa_dispatch_owner owner{*buffers};
  const auto owner_address = reinterpret_cast<std::uintptr_t>(&owner);
  // The block records name slots of the runtime, so the code base, the offset table, and the
  // admission records are the runtime's. The harness replaces only its callbacks.
  fb_native_jit_provider provider = *buffers->runtime_provider;
  provider.owner = owner_address;
  provider.observe_block = qa_observe_block;
  provider.finish_boundary = qa_finish_boundary;
  provider.trace_entry_address = buffers->common_trace_entry;
  call.jit_provider = &provider;
  fb_native_execution_extension extension{owner_address, qa_observe, qa_trace_executed,
                                          qa_harness_judged};
  fb_native_dispatch_extension_call extension_call{call, &extension};
  return dispatch(&extension_call, result);
}

// Offsets of fb_native_jit_provider as the compiler sees them; the QA test checks its ctypes
// mirror.
extern "C" FB_PYSIM_ABI_EXPORT void fb_qa_native_provider_layout(std::uint32_t *output) {
  if (output == nullptr) {
    return;
  }
  const std::span<std::uint32_t, 7> out{output, 7};
  out[0] = static_cast<std::uint32_t>(sizeof(fb_native_jit_provider));
  out[1] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, owner));
  out[2] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, observe_block));
  out[3] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, finish_boundary));
  out[4] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, trace_entry_address));
  out[5] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, code_base));
  out[6] = static_cast<std::uint32_t>(offsetof(fb_native_jit_provider, trace_offsets));
}

// Block-record marks as the native code defines them; the QA test checks the Python mirror.
extern "C" FB_PYSIM_ABI_EXPORT void fb_qa_no_trace_markers(std::uint8_t *output) {
  if (output == nullptr) {
    return;
  }
  const std::span<std::uint8_t, 2> out{output, 2};
  out[0] = static_cast<std::uint8_t>(FB_NATIVE_JIT_NO_TRACE_OBSERVED);
  out[1] = static_cast<std::uint8_t>(FB_NATIVE_JIT_NO_TRACE_UNOBSERVED);
}

extern "C" FB_PYSIM_ABI_EXPORT const fb_native_jit_provider *
fb_qa_runtime_provider(qa_jit_runtime *runtime) {
  return runtime == nullptr ? nullptr : &runtime->provider;
}

extern "C" FB_PYSIM_ABI_EXPORT std::uintptr_t
fb_qa_body_counter_address(qa_jit_runtime *runtime, std::uint32_t block_index) {
  if (runtime == nullptr) {
    return 0;
  }
  return reinterpret_cast<std::uintptr_t>(runtime->measurements.body_counter(block_index));
}

extern "C" FB_PYSIM_ABI_EXPORT void fb_qa_enable_body_counters(qa_jit_runtime *runtime,
                                                               std::uint32_t enabled) {
  if (runtime == nullptr) {
    return;
  }
  runtime->measurements.body_counters_enabled = enabled != 0;
}

extern "C" FB_PYSIM_ABI_EXPORT void fb_jit_runtime_reset_counts(qa_jit_runtime *runtime) {
  if (runtime == nullptr) {
    return;
  }
  runtime->measurements.reset_trace_counts();
}

extern "C" FB_PYSIM_ABI_EXPORT void
fb_jit_runtime_reset_chain_measurements(qa_jit_runtime *runtime) {
  if (runtime == nullptr) {
    return;
  }
  runtime->measurements.reset_chain_runtime();
}

extern "C" FB_PYSIM_ABI_EXPORT int
fb_qa_runtime_print_measurements(const qa_jit_runtime *runtime,
                                 const fireball::printk_writer *writer) {
  if (runtime == nullptr || writer == nullptr) {
    return 0;
  }
  return runtime->measurements.write_measurements(*writer);
}

extern "C" FB_PYSIM_ABI_EXPORT std::size_t fb_jit_runtime_size() { return sizeof(qa_jit_runtime); }

extern "C" FB_PYSIM_ABI_EXPORT std::size_t fb_jit_runtime_alignment() {
  return alignof(qa_jit_runtime);
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_region_size(const std::uint32_t *lengths,
                                                      const std::uint32_t *bases,
                                                      std::uint32_t count, std::uint64_t *bytes) {
  if (bytes == nullptr || (count != 0 && lengths == nullptr)) {
    return 0;
  }
  const std::span<const std::uint32_t> length_span{lengths, count};
  const std::span<const std::uint32_t> base_span{bases, bases == nullptr ? 0u : count};
  std::uint64_t previous = 0, end = 0, cursor = 0;
  for (std::uint32_t i = 0; i < count; ++i) {
    const auto base = base_span.empty() ? cursor : base_span[i];
    const auto next = base + length_span[i];
    if (base > UINT32_MAX || next > (std::uint64_t{1} << 32) || previous > base) {
      return 0;
    }
    if (length_span[i] != 0) {
      end = next;
    }
    previous = next;
    cursor = next + 1;
  }
  *bytes = end;
  return 1;
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_bits(std::uint8_t *data, std::uint32_t count,
                                               std::uint32_t bits, std::uint32_t index,
                                               std::uint32_t op, std::uint32_t value) {
  if ((bits != 1 && bits != 2) || (count != 0 && data == nullptr)) {
    return -1;
  }
  const auto byte_count = (static_cast<std::uint64_t>(count) * bits + 7) / 8;
  const std::span<std::uint8_t> storage{data, byte_count};
  if (op == 4) {
    std::ranges::fill(storage, 0);
    return 0;
  }
  if (op == 5) {
    return index < storage.size() ? storage[index] : -1;
  }
  if (op == 6) {
    return (storage.empty() ? value == 0 : value < storage.size()) ? static_cast<int>(value) : -1;
  }
  if (index >= count) {
    return -1;
  }
  const auto per_byte = 8 / bits, shift = (index % per_byte) * bits;
  const auto mask = (1u << bits) - 1;
  const auto state = (storage[index / per_byte] >> shift) & mask;
  if (op == 0) {
    return static_cast<int>(state);
  }
  std::uint32_t next = value;
  int result = 0;
  if (op == 1) {
    if (value > mask) {
      return -1;
    }
    result = static_cast<int>(value);
  } else if (op == 2 && bits == 2) {
    next = state < 2 ? state + 1 : state;
    result = next;
  } else if (op == 3 && bits == 2) {
    next = state == 1 ? 0 : state;
    result = state == 1 ? 1 : 0;
  } else {
    return -1;
  }
  storage[index / per_byte] =
      static_cast<std::uint8_t>((storage[index / per_byte] & ~(mask << shift)) | (next << shift));
  return result;
}

extern "C" FB_PYSIM_ABI_EXPORT std::int64_t
fb_qa_block_score(const fireball::jit_wasm_block *block) {
  return block == nullptr ? 0 : fireball::score_block(*block);
}

extern "C" FB_PYSIM_ABI_EXPORT std::uint64_t fb_qa_owned_pc(const qa_jit_runtime *runtime,
                                                            std::uint32_t slot) {
  if (runtime == nullptr || slot >= runtime->measurements.compilation_count) {
    return UINT64_MAX;
  }
  return runtime->measurements.compilation_order[slot];
}
struct qa_resident_record {
  std::uint8_t bank_id;
  std::uint8_t reserved;
  std::uint32_t pc;
  std::uint32_t count;
};
extern "C" FB_PYSIM_ABI_EXPORT std::uintptr_t
fb_qa_runtime_common_trace_entry(const qa_jit_runtime *runtime) {
  return runtime == nullptr ? 0 : runtime->common_trace_entry_address();
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_qa_resident_record(const qa_jit_runtime *runtime,
                                                         std::uint32_t index,
                                                         qa_resident_record *output) {
  if (runtime == nullptr || output == nullptr) {
    return 0;
  }
  std::uint8_t bank_id = 0;
  for (const auto &bank : runtime->cache.banks) {
    for (std::uint32_t i = 0; i < bank.entry_count; ++i) {
      const auto &resident_entry = bank.entries[i];
      if (!resident_entry.resident()) {
        continue;
      }
      if (index-- == 0) {
        const auto *trace = runtime->trace_header(resident_entry);
        if (trace == nullptr) {
          return 0;
        }
        *output = {bank_id, 0, resident_entry.head_pc,
                   runtime->measurements.body_count(trace->block_index)};
        return 1;
      }
    }
    ++bank_id;
  }
  return 0;
}

extern "C" FB_PYSIM_ABI_EXPORT int fb_jit_runtime_age([[maybe_unused]] qa_jit_runtime *runtime) {
  return 0;
}
