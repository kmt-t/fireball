/**
 * Fireball Tier 2 interpreter C ABI structures used by pysim.
 *
 * This header is the C++ layout mirror for the reference simulator's
 * ``interpreter_abi.py``. The records contain no ownership, constructors,
 * virtual functions, or C++ library types. The ABI is intentionally x86-64
 * only, matching the current JIT ABI.
 */
#pragma once

#include "integer_types.hxx"
#include <assert.h>
#include <stdint.h>

// The ABI layouts depend on the pointer width. The 64-bit values mirror the x86-64 host and the
// 32-bit values mirror the ARMv8-M (AAPCS) target. Both are checked by the static asserts below.
#if UINTPTR_MAX == UINT64_MAX
#define FB_NATIVE_POINTER_BYTES 8
#elif UINTPTR_MAX == UINT32_MAX
#define FB_NATIVE_POINTER_BYTES 4
#else
#error "unsupported pointer width for the Fireball native ABI"
#endif

#ifdef __cplusplus
extern "C" {
#endif

struct fireball_call_stack_native;
struct fireball_call_frame_native;
struct fb_native_jit_trace_exit;

typedef struct fireball_execution_context_native {
  /* CL 0 (0x00..0x3F on 64-bit): hottest interpreter dispatch and memory fields. */
  uint32_t *current_local_base;
  const struct fireball_wasm_block_execution_view_native *current_block;
  uint32_t *current_operand_stack_base;
  const struct fireball_wasm_function_execution_view_native *current_module_functions;
  uint8_t *linear_memory_host_base;
  uint32_t runtime_flags;
  uint32_t loop_jump_count;
  uint32_t loop_jump_threshold;
  code_offset_t current_code_size;
  const struct fireball_wasm_block_execution_view_native *current_module_blocks;
  /* CL 1 (0x40..0x7F on 64-bit): warm call/stack bounds fields. */
  struct fireball_call_stack_native *call_stack;
  const uint8_t *current_code;
  uint32_t *operand_stack_limit;
  uint32_t *local_stack_pointer;
  uint32_t *local_stack_limit;
  struct fireball_call_frame_native *call_frame_base;
  uint32_t *operand_stack_base;
  uint32_t *operand_stack_pointer;
  /* CL 2 (0x80..0x9F on 64-bit): cold boundary/trap fields. */
  uint32_t *local_stack_base;
  const uint8_t *rel;
  code_ip_t ip;
  uint32_t trap_code;
  uint64_t linear_memory_size;
} fireball_execution_context_native;

struct fireball_wasm_module_execution_view_native;

typedef struct fireball_wasm_function_execution_view_native {
  const uint8_t *code;
  code_offset_t code_size;
  wasm_pc_t code_pc_offset;
  const frame_word_offset_t *local_offsets;
  const uint8_t *local_types;
  const struct fireball_wasm_module_execution_view_native *module_view;
  const uint8_t *interpreter_annotation_pool;
  annotation_offset_t interpreter_annotation_byte_count;
  local_count_t local_count;
  local_count_t local_slot_count;
  function_index_t function_index;
  type_index_t type_index;
  block_index_t entry_block_index;
  operand_words_t param_count;
  operand_words_t param_packed_slot_count;
  operand_words_t result_arity;
  operand_words_t max_operand_stack_words;
  uint8_t is_import;
  uint8_t reserved0[5];
  const struct fireball_wasm_block_execution_view_native *entry_block;
} fireball_wasm_function_execution_view_native;

typedef struct fireball_wasm_function_type_execution_view_native {
  uint32_t param_offset;
  operand_words_t param_count;
  uint8_t reserved0[3];
  uint32_t result_offset;
  operand_words_t result_count;
  uint8_t reserved1[3];
} fireball_wasm_function_type_execution_view_native;

typedef struct fireball_wasm_table_execution_view_native {
  /* Loader table storage uses 32-bit slots, including the 0xFFFF sentinel. */
  const uint32_t *function_indices;
  local_count_t size;
  uint16_t reserved0;
} fireball_wasm_table_execution_view_native;

typedef struct fireball_wasm_block_execution_view_native {
  const uint8_t *head_code;
  const uint8_t *interpreter_rel;
  wasm_pc_t head_pc;
  function_index_t function_index;
  uint16_t byte_span;
  block_index_t next_block_index;
  block_index_t loops_to_block_index;
  uint16_t entry_stack_words;
  frame_depth_t frame_depth;
  uint8_t jit_cache_reference;
} fireball_wasm_block_execution_view_native;

// jit_cache_reference of a block without a resident trace. Every other value is a trace reference.
// The JIT extension writes these values and the Interpreter reads them at each block transfer.
enum {
  // A trace-free block whose card is trackable: a transfer into it leaves the Interpreter flow
  // so the block head is observed.
  FB_NATIVE_JIT_NO_TRACE_OBSERVED = 0xFF,
  // A trace-free block whose card is not trackable: a transfer into it stays in the Interpreter
  // flow.
  // The Loader sets this value before any JIT extension binds the module.
  FB_NATIVE_JIT_NO_TRACE_UNOBSERVED = 0xFE,
};

typedef struct fireball_wasm_module_execution_view_native {
  const fireball_wasm_function_execution_view_native *functions;
  function_index_t function_count;
  function_index_t imported_function_count;
  const fireball_wasm_function_type_execution_view_native *types;
  type_index_t type_count;
  uint16_t reserved0;
  const uint8_t *signature_bytes;
  const fireball_wasm_table_execution_view_native *tables;
  uint8_t table_count;
  uint8_t reserved1[7];
  uint64_t *globals;
  const uint8_t *global_widths;
  uint8_t global_count;
  uint8_t reserved2[7];
  fireball_wasm_block_execution_view_native *blocks;
  block_index_t block_count;
  uint16_t reserved3;
} fireball_wasm_module_execution_view_native;

typedef struct fireball_call_frame_native {
  const fireball_wasm_function_execution_view_native *function_view;
  uint32_t *local_base;
  uint32_t *operand_stack_base;
  code_ip_t return_ip;
  wasm_pc_t boundary_next_pc;
  wasm_pc_t boundary_loops_to;
  uint32_t reserved0;
  const struct fireball_wasm_block_execution_view_native *return_block;
} fireball_call_frame_native;

enum {
  FIREBALL_NATIVE_CALL_STACK_CAPACITY = 32,
};

typedef struct fireball_call_stack_native {
  fireball_call_frame_native frames[FIREBALL_NATIVE_CALL_STACK_CAPACITY];
  frame_depth_t size;
  uint8_t reserved0[7];
} fireball_call_stack_native;

enum {
  FIREBALL_NATIVE_VALUE_STACK_CAPACITY = 128,
  FIREBALL_NATIVE_STACK_ALIGNMENT_BYTES = sizeof(uint64_t),
};

typedef struct fireball_value_stack_native {
#ifdef __cplusplus
  alignas(
      FIREBALL_NATIVE_STACK_ALIGNMENT_BYTES) uint32_t values[FIREBALL_NATIVE_VALUE_STACK_CAPACITY];
#else
  _Alignas(
      FIREBALL_NATIVE_STACK_ALIGNMENT_BYTES) uint32_t values[FIREBALL_NATIVE_VALUE_STACK_CAPACITY];
#endif
  operand_words_t size;
  uint8_t reserved0[7];
} fireball_value_stack_native;

#ifdef __cplusplus
} // extern "C"

#if defined(_WIN32)
#define FIREBALL_NATIVE_CPS_CALL __fastcall
#else
#define FIREBALL_NATIVE_CPS_CALL
#endif

using fireball_native_cps_handler = void(FIREBALL_NATIVE_CPS_CALL *)(
    fireball_execution_context_native *, const uint8_t *, uint32_t *, const uint8_t *);

// JIT trace entries receive the Interpreter execution state and a trace-local
// constant-pool pointer named rel as their fourth argument.
using fireball_native_jit_trace_entry = bool(FIREBALL_NATIVE_CPS_CALL *)(
    fireball_execution_context_native *, const uint8_t *, uint32_t *, const uint8_t *) noexcept;

#include <stddef.h>

namespace fireball::runtime {

using execution_context_native = ::fireball_execution_context_native;
using wasm_function_execution_view_native = ::fireball_wasm_function_execution_view_native;
using wasm_function_type_execution_view_native =
    ::fireball_wasm_function_type_execution_view_native;
using wasm_table_execution_view_native = ::fireball_wasm_table_execution_view_native;
using wasm_block_execution_view_native = ::fireball_wasm_block_execution_view_native;
using wasm_module_execution_view_native = ::fireball_wasm_module_execution_view_native;
using call_frame_native = ::fireball_call_frame_native;
using call_stack_native = ::fireball_call_stack_native;
using value_stack_native = ::fireball_value_stack_native;

static_assert(sizeof(void *) == FB_NATIVE_POINTER_BYTES);

static_assert(__is_standard_layout(execution_context_native));
static_assert(__is_trivially_copyable(execution_context_native));
static_assert(__is_standard_layout(wasm_function_execution_view_native));
static_assert(__is_trivially_copyable(wasm_function_execution_view_native));
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(offsetof(wasm_function_execution_view_native, code_pc_offset) == 12);
#else
static_assert(offsetof(wasm_function_execution_view_native, code_pc_offset) == 8);
#endif
static_assert(__is_standard_layout(wasm_function_type_execution_view_native));
static_assert(__is_trivially_copyable(wasm_function_type_execution_view_native));
static_assert(__is_standard_layout(wasm_table_execution_view_native));
static_assert(__is_trivially_copyable(wasm_table_execution_view_native));
static_assert(__is_standard_layout(wasm_module_execution_view_native));
static_assert(__is_trivially_copyable(wasm_module_execution_view_native));
static_assert(__is_standard_layout(value_stack_native));
static_assert(__is_trivially_copyable(value_stack_native));
static_assert(alignof(value_stack_native) == FIREBALL_NATIVE_STACK_ALIGNMENT_BYTES);
static_assert(__is_standard_layout(call_frame_native));
static_assert(__is_trivially_copyable(call_frame_native));
static_assert(__is_standard_layout(call_stack_native));
static_assert(__is_trivially_copyable(call_stack_native));

static_assert(sizeof(block_index_t) == 2);
static_assert(sizeof(frame_word_offset_t) == 2);
static_assert(sizeof(annotation_offset_t) == 4);
static_assert(sizeof(wasm_pc_t) == 4);
static_assert(sizeof(code_ip_t) == 4);
static_assert(sizeof(code_offset_t) == 4);
static_assert(sizeof(function_index_t) == 2);
static_assert(sizeof(type_index_t) == 2);
static_assert(sizeof(global_index_t) == 2);
static_assert(sizeof(local_count_t) == 2);
static_assert(sizeof(operand_words_t) == 1);
static_assert(sizeof(frame_depth_t) == 1);
static_assert(sizeof(instruction_width_t) == 1);
static_assert(sizeof(jit_stack_words_t) == 1);
static_assert(sizeof(jit_body_count_t) == 1);
static_assert(sizeof(card_index_t) == 4);

#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(execution_context_native) == 160);
static_assert(offsetof(execution_context_native, current_local_base) == 0x00);
static_assert(offsetof(execution_context_native, current_block) == 0x08);
static_assert(offsetof(execution_context_native, current_operand_stack_base) == 0x10);
static_assert(offsetof(execution_context_native, current_module_functions) == 0x18);
static_assert(offsetof(execution_context_native, linear_memory_host_base) == 0x20);
static_assert(offsetof(execution_context_native, runtime_flags) == 0x28);
static_assert(offsetof(execution_context_native, loop_jump_count) == 0x2C);
static_assert(offsetof(execution_context_native, loop_jump_threshold) == 0x30);
static_assert(offsetof(execution_context_native, current_code_size) == 0x34);
static_assert(offsetof(execution_context_native, current_module_blocks) == 0x38);
static_assert(offsetof(execution_context_native, call_stack) == 0x40);
static_assert(offsetof(execution_context_native, current_code) == 0x48);
static_assert(offsetof(execution_context_native, operand_stack_limit) == 0x50);
static_assert(offsetof(execution_context_native, local_stack_pointer) == 0x58);
static_assert(offsetof(execution_context_native, local_stack_limit) == 0x60);
static_assert(offsetof(execution_context_native, call_frame_base) == 0x68);
static_assert(offsetof(execution_context_native, operand_stack_base) == 0x70);
static_assert(offsetof(execution_context_native, operand_stack_pointer) == 0x78);
static_assert(offsetof(execution_context_native, local_stack_base) == 0x80);
static_assert(offsetof(execution_context_native, rel) == 0x88);
static_assert(offsetof(execution_context_native, ip) == 0x90);
static_assert(offsetof(execution_context_native, trap_code) == 0x94);
static_assert(offsetof(execution_context_native, linear_memory_size) == 0x98);
static_assert(sizeof(execution_context_native) == 0xA0);
#else
static_assert(sizeof(execution_context_native) == 96);
static_assert(offsetof(execution_context_native, current_local_base) == 0x00);
static_assert(offsetof(execution_context_native, current_block) == 0x04);
static_assert(offsetof(execution_context_native, current_operand_stack_base) == 0x08);
static_assert(offsetof(execution_context_native, current_module_functions) == 0x0C);
static_assert(offsetof(execution_context_native, linear_memory_host_base) == 0x10);
static_assert(offsetof(execution_context_native, runtime_flags) == 0x14);
static_assert(offsetof(execution_context_native, loop_jump_count) == 0x18);
static_assert(offsetof(execution_context_native, loop_jump_threshold) == 0x1C);
static_assert(offsetof(execution_context_native, current_code_size) == 0x20);
static_assert(offsetof(execution_context_native, current_module_blocks) == 0x24);
static_assert(offsetof(execution_context_native, call_stack) == 0x28);
static_assert(offsetof(execution_context_native, current_code) == 0x2C);
static_assert(offsetof(execution_context_native, operand_stack_limit) == 0x30);
static_assert(offsetof(execution_context_native, local_stack_pointer) == 0x34);
static_assert(offsetof(execution_context_native, local_stack_limit) == 0x38);
static_assert(offsetof(execution_context_native, call_frame_base) == 0x3C);
static_assert(offsetof(execution_context_native, operand_stack_base) == 0x40);
static_assert(offsetof(execution_context_native, operand_stack_pointer) == 0x44);
static_assert(offsetof(execution_context_native, local_stack_base) == 0x48);
static_assert(offsetof(execution_context_native, rel) == 0x4C);
static_assert(offsetof(execution_context_native, ip) == 0x50);
static_assert(offsetof(execution_context_native, trap_code) == 0x54);
static_assert(offsetof(execution_context_native, linear_memory_size) == 0x58);
static_assert(sizeof(execution_context_native) == 0x60);
#endif
static_assert(sizeof(wasm_function_type_execution_view_native) == 16);
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(wasm_function_execution_view_native) == 80);
static_assert(offsetof(wasm_function_execution_view_native, local_offsets) == 16);
static_assert(offsetof(wasm_function_execution_view_native, local_types) == 24);
static_assert(offsetof(wasm_function_execution_view_native, module_view) == 32);
static_assert(offsetof(wasm_function_execution_view_native, interpreter_annotation_pool) == 40);
static_assert(offsetof(wasm_function_execution_view_native, interpreter_annotation_byte_count) ==
              48);
static_assert(offsetof(wasm_function_execution_view_native, function_index) == 56);
static_assert(offsetof(wasm_function_execution_view_native, entry_block_index) == 60);
static_assert(offsetof(wasm_function_execution_view_native, max_operand_stack_words) == 65);
static_assert(offsetof(wasm_function_execution_view_native, entry_block) == 72);
#else
static_assert(sizeof(wasm_function_execution_view_native) == 56);
static_assert(offsetof(wasm_function_execution_view_native, local_offsets) == 12);
static_assert(offsetof(wasm_function_execution_view_native, local_types) == 16);
static_assert(offsetof(wasm_function_execution_view_native, module_view) == 20);
static_assert(offsetof(wasm_function_execution_view_native, interpreter_annotation_pool) == 24);
static_assert(offsetof(wasm_function_execution_view_native, interpreter_annotation_byte_count) ==
              28);
static_assert(offsetof(wasm_function_execution_view_native, function_index) == 36);
static_assert(offsetof(wasm_function_execution_view_native, entry_block_index) == 40);
static_assert(offsetof(wasm_function_execution_view_native, max_operand_stack_words) == 45);
#endif
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(wasm_table_execution_view_native) == 16);
#else
static_assert(sizeof(wasm_table_execution_view_native) == 8);
#endif
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(wasm_block_execution_view_native) == 32);
static_assert(offsetof(wasm_block_execution_view_native, head_code) == 0);
static_assert(offsetof(wasm_block_execution_view_native, interpreter_rel) == 8);
static_assert(offsetof(wasm_block_execution_view_native, head_pc) == 16);
static_assert(offsetof(wasm_block_execution_view_native, function_index) == 20);
static_assert(offsetof(wasm_block_execution_view_native, byte_span) == 22);
static_assert(offsetof(wasm_block_execution_view_native, next_block_index) == 24);
static_assert(offsetof(wasm_block_execution_view_native, loops_to_block_index) == 26);
static_assert(offsetof(wasm_block_execution_view_native, entry_stack_words) == 28);
static_assert(offsetof(wasm_block_execution_view_native, frame_depth) == 30);
static_assert(offsetof(wasm_block_execution_view_native, jit_cache_reference) == 31);
#else
static_assert(sizeof(wasm_block_execution_view_native) == 24);
static_assert(offsetof(wasm_block_execution_view_native, head_code) == 0);
static_assert(offsetof(wasm_block_execution_view_native, interpreter_rel) == 4);
static_assert(offsetof(wasm_block_execution_view_native, head_pc) == 8);
static_assert(offsetof(wasm_block_execution_view_native, function_index) == 12);
static_assert(offsetof(wasm_block_execution_view_native, byte_span) == 14);
static_assert(offsetof(wasm_block_execution_view_native, next_block_index) == 16);
static_assert(offsetof(wasm_block_execution_view_native, loops_to_block_index) == 18);
static_assert(offsetof(wasm_block_execution_view_native, entry_stack_words) == 20);
static_assert(offsetof(wasm_block_execution_view_native, frame_depth) == 22);
static_assert(offsetof(wasm_block_execution_view_native, jit_cache_reference) == 23);
#endif
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(wasm_module_execution_view_native) == 96);
static_assert(offsetof(wasm_module_execution_view_native, globals) == 56);
static_assert(offsetof(wasm_module_execution_view_native, global_widths) == 64);
static_assert(offsetof(wasm_module_execution_view_native, global_count) == 72);
#else
static_assert(sizeof(wasm_module_execution_view_native) == 56);
static_assert(offsetof(wasm_module_execution_view_native, globals) == 32);
static_assert(offsetof(wasm_module_execution_view_native, global_widths) == 36);
static_assert(offsetof(wasm_module_execution_view_native, global_count) == 40);
#endif
static_assert(sizeof(value_stack_native) == 520);
static_assert(offsetof(value_stack_native, values) == 0);
static_assert(offsetof(value_stack_native, size) == 512);
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(call_frame_native) == 48);
static_assert(offsetof(call_frame_native, function_view) == 0);
static_assert(offsetof(call_frame_native, local_base) == 8);
static_assert(offsetof(call_frame_native, operand_stack_base) == 16);
static_assert(offsetof(call_frame_native, return_ip) == 24);
static_assert(offsetof(call_frame_native, boundary_next_pc) == 28);
static_assert(offsetof(call_frame_native, boundary_loops_to) == 32);
static_assert(offsetof(call_frame_native, return_block) == 40);
#else
static_assert(sizeof(call_frame_native) == 32);
static_assert(offsetof(call_frame_native, function_view) == 0);
static_assert(offsetof(call_frame_native, local_base) == 4);
static_assert(offsetof(call_frame_native, operand_stack_base) == 8);
static_assert(offsetof(call_frame_native, return_ip) == 12);
static_assert(offsetof(call_frame_native, boundary_next_pc) == 16);
static_assert(offsetof(call_frame_native, boundary_loops_to) == 20);
static_assert(offsetof(call_frame_native, return_block) == 28);
#endif
#if FB_NATIVE_POINTER_BYTES == 8
static_assert(sizeof(call_stack_native) == 1544);
static_assert(offsetof(call_stack_native, frames) == 0);
static_assert(offsetof(call_stack_native, size) == 1536);
#else
static_assert(sizeof(call_stack_native) == 1032);
static_assert(offsetof(call_stack_native, frames) == 0);
static_assert(offsetof(call_stack_native, size) == 1024);
#endif

} // namespace fireball::runtime
#endif
