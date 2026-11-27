/* Handwritten x86-64 PIC stencils. Clang's assembler resolves local labels;
 * generate_assembly.py extracts this .text into a C++ byte array. */

#if defined(_WIN32)
#define FB_CTX_REG rcx
#define FB_IP_REG rdx
#define FB_SP_REG r8
#define FB_REL_REG r9
#else
#define FB_CTX_REG rdi
#define FB_IP_REG rsi
#define FB_SP_REG rdx
#define FB_REL_REG rcx
#endif

#ifndef FB_CONTEXT_LOCAL_BASE_OFFSET
#error "FB_CONTEXT_LOCAL_BASE_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_IP_OFFSET
#error "FB_CONTEXT_IP_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_SP_OFFSET
#error "FB_CONTEXT_SP_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_REL_OFFSET
#error "FB_CONTEXT_REL_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_COMMON_RELATIVE_OFFSET
#error "FB_TRACE_COMMON_RELATIVE_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_RUNTIME_API_TABLE_POINTER_OFFSET
#error "FB_TRACE_RUNTIME_API_TABLE_POINTER_OFFSET must come from the common-area layout"
#endif

.intel_syntax noprefix
#include "branch_records.inc"
.text
.Ltext_base:

.macro FB_STENCIL_BEGIN name
  .globl \name
#if !defined(_WIN32)
  .type \name,@function
#endif
\name:
.endm

.macro FB_SLOT_MARK name, opcode
  .globl \name
\name:
  .byte \opcode
  .long 0
.endm

.macro FB_PATCH_SLOT_1 name
  .globl fb_jit_patch_slot_1__\name
fb_jit_patch_slot_1__\name:
  .byte 0
.endm

.macro FB_PATCH_SLOT_4 name
  .globl fb_jit_patch_slot_4__\name
fb_jit_patch_slot_4__\name:
  .long 0
.endm

.macro FB_INSTRUCTION_SLOT name
  .globl fb_jit_instruction_slot__\name
fb_jit_instruction_slot__\name:
  .byte 0x90, 0x90, 0x90, 0x90
.endm

/* A 7-byte slot holds the disp32 form of a local access; the generator reads its width. */
.macro FB_INSTRUCTION_SLOT_D32 name
  .globl fb_jit_instruction_slot7__\name
fb_jit_instruction_slot7__\name:
  .byte 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90
.endm

.macro FB_STENCIL_END name
  FB_SLOT_MARK fb_jit_next_slot__\name, 0xe9
#if !defined(_WIN32)
  .size \name,.-\name
#endif
.endm

.macro FB_LOCAL_GET_NARROW type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_get_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    \slot fb_stencil_local_get_\type\suffix
    mov dword ptr [FB_SP_REG], eax
    lea FB_SP_REG, [FB_SP_REG + 4]
  FB_STENCIL_END fb_stencil_local_get_\type\suffix
.endm

.macro FB_LOCAL_SET_NARROW type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_set_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    mov eax, dword ptr [FB_SP_REG - 4]
    \slot fb_stencil_local_set_\type\suffix
    lea FB_SP_REG, [FB_SP_REG - 4]
  FB_STENCIL_END fb_stencil_local_set_\type\suffix
.endm

.macro FB_LOCAL_TEE_NARROW type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_tee_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    mov eax, dword ptr [FB_SP_REG - 4]
    \slot fb_stencil_local_tee_\type\suffix
  FB_STENCIL_END fb_stencil_local_tee_\type\suffix
.endm

.macro FB_LOCAL_GET_WIDE type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_get_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    \slot fb_stencil_local_get_\type\suffix
    mov qword ptr [FB_SP_REG], rax
    lea FB_SP_REG, [FB_SP_REG + 8]
  FB_STENCIL_END fb_stencil_local_get_\type\suffix
.endm

.macro FB_LOCAL_SET_WIDE type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_set_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    mov rax, qword ptr [FB_SP_REG - 8]
    \slot fb_stencil_local_set_\type\suffix
    lea FB_SP_REG, [FB_SP_REG - 8]
  FB_STENCIL_END fb_stencil_local_set_\type\suffix
.endm

.macro FB_LOCAL_TEE_WIDE type, suffix=, slot=FB_INSTRUCTION_SLOT
  FB_STENCIL_BEGIN fb_stencil_local_tee_\type\suffix
    mov r11, qword ptr [FB_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
    mov rax, qword ptr [FB_SP_REG - 8]
    \slot fb_stencil_local_tee_\type\suffix
  FB_STENCIL_END fb_stencil_local_tee_\type\suffix
.endm

FB_LOCAL_GET_NARROW i32
FB_LOCAL_SET_NARROW i32
FB_LOCAL_TEE_NARROW i32
FB_LOCAL_GET_WIDE i64
FB_LOCAL_SET_WIDE i64
FB_LOCAL_TEE_WIDE i64
FB_LOCAL_GET_NARROW f32
FB_LOCAL_SET_NARROW f32
FB_LOCAL_TEE_NARROW f32
FB_LOCAL_GET_WIDE f64
FB_LOCAL_SET_WIDE f64
FB_LOCAL_TEE_WIDE f64
FB_LOCAL_GET_NARROW i32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_SET_NARROW i32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_TEE_NARROW i32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_GET_WIDE i64, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_SET_WIDE i64, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_TEE_WIDE i64, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_GET_NARROW f32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_SET_NARROW f32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_TEE_NARROW f32, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_GET_WIDE f64, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_SET_WIDE f64, _d32, FB_INSTRUCTION_SLOT_D32
FB_LOCAL_TEE_WIDE f64, _d32, FB_INSTRUCTION_SLOT_D32

/* Call one opcode API through a common-area trampoline; false exits the trace. */
.macro FB_RUNTIME_API_STENCIL name, helper_offset
FB_STENCIL_BEGIN \name
  lea r10, [r13 + \helper_offset]
  call r10
  test eax, eax
  FB_LOCAL_BRANCH_REL8 0x74, .Lruntime_api_continue\@
  FB_SLOT_MARK fb_jit_abort_slot__\name, 0xe9
.Lruntime_api_continue\@:
  FB_STENCIL_END \name
.endm

/* Tail-call terminal call/return helper directly back into common dispatcher. */
.macro FB_RUNTIME_TAIL_STENCIL name, helper_offset
FB_STENCIL_BEGIN \name
  lea r10, [r13 + \helper_offset]
  jmp r10
FB_STENCIL_END \name
.endm

FB_RUNTIME_API_STENCIL fb_stencil_runtime_api, FB_TRACE_RUNTIME_API_HELPER_OFFSET
FB_RUNTIME_API_STENCIL fb_stencil_runtime_backedge, FB_TRACE_BACKEDGE_HELPER_OFFSET
FB_RUNTIME_TAIL_STENCIL fb_stencil_runtime_return, FB_TRACE_RETURN_HELPER_OFFSET
FB_RUNTIME_TAIL_STENCIL fb_stencil_runtime_call, FB_TRACE_CALL_HELPER_OFFSET

/* Tail-call one Interpreter CPS call handler through the common-area trampoline. */
FB_STENCIL_BEGIN fb_stencil_cps_call
  lea r10, [r13 + FB_TRACE_CPS_CALL_HELPER_OFFSET]
  jmp r10
FB_STENCIL_END fb_stencil_cps_call

/* Shared linear memory load/store stencils calling common-area helpers. */
.macro FB_MEMORY_HELPER_STENCIL name, helper_offset
FB_STENCIL_BEGIN \name
  .byte 0xb8
  FB_PATCH_SLOT_4 \name
  lea r11, [r13 + \helper_offset]
  call r11
  test eax, eax
  FB_LOCAL_BRANCH_REL8 0x74, .Lmem_continue\@
  FB_SLOT_MARK fb_jit_abort_slot__\name, 0xe9
.Lmem_continue\@:
FB_STENCIL_END \name
.endm

FB_MEMORY_HELPER_STENCIL fb_stencil_i32_load, FB_TRACE_I32_LOAD_HELPER_OFFSET
FB_MEMORY_HELPER_STENCIL fb_stencil_f64_load, FB_TRACE_F64_LOAD_HELPER_OFFSET
FB_MEMORY_HELPER_STENCIL fb_stencil_i32_store, FB_TRACE_I32_STORE_HELPER_OFFSET
FB_MEMORY_HELPER_STENCIL fb_stencil_f64_store, FB_TRACE_F64_STORE_HELPER_OFFSET


/* Forward br, stack move. A stack word is one 32-bit slot. The top result words move to the target
   stack base, and sp drops by the patched byte count d - b - r words. Each stencil has one patch
   slot, the byte count. */
#if defined(_WIN32)
#define FB_SP_SUB_IMM32 .byte 0x49, 0x81, 0xe8
#else
#define FB_SP_SUB_IMM32 .byte 0x48, 0x81, 0xea
#endif

FB_STENCIL_BEGIN fb_stencil_br_stack_move_0
  FB_SP_SUB_IMM32
  FB_PATCH_SLOT_4 fb_stencil_br_stack_move_0
FB_STENCIL_END fb_stencil_br_stack_move_0

FB_STENCIL_BEGIN fb_stencil_br_stack_move_1
  .byte 0xb8
  FB_PATCH_SLOT_4 fb_stencil_br_stack_move_1
  mov r11, FB_SP_REG
  sub r11, rax
  mov eax, dword ptr [FB_SP_REG - 4]
  mov dword ptr [r11 - 4], eax
  mov FB_SP_REG, r11
FB_STENCIL_END fb_stencil_br_stack_move_1

FB_STENCIL_BEGIN fb_stencil_br_stack_move_2
  .byte 0xb8
  FB_PATCH_SLOT_4 fb_stencil_br_stack_move_2
  mov r11, FB_SP_REG
  sub r11, rax
  mov eax, dword ptr [FB_SP_REG - 8]
  mov dword ptr [r11 - 8], eax
  mov eax, dword ptr [FB_SP_REG - 4]
  mov dword ptr [r11 - 4], eax
  mov FB_SP_REG, r11
FB_STENCIL_END fb_stencil_br_stack_move_2
