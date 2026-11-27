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

FB_STENCIL_BEGIN fb_stencil_i32_const
  .byte 0xb8
  FB_PATCH_SLOT_4 fb_stencil_i32_const
  mov dword ptr [FB_SP_REG], eax
  lea FB_SP_REG, [FB_SP_REG + 4]
FB_STENCIL_END fb_stencil_i32_const

FB_STENCIL_BEGIN fb_stencil_f32_const
  .byte 0xb8
  FB_PATCH_SLOT_4 fb_stencil_f32_const
  mov dword ptr [FB_SP_REG], eax
  lea FB_SP_REG, [FB_SP_REG + 4]
FB_STENCIL_END fb_stencil_f32_const

FB_STENCIL_BEGIN fb_stencil_drop
  lea FB_SP_REG, [FB_SP_REG - 4]
FB_STENCIL_END fb_stencil_drop

FB_STENCIL_BEGIN fb_stencil_drop_wide
  lea FB_SP_REG, [FB_SP_REG - 8]
FB_STENCIL_END fb_stencil_drop_wide

FB_STENCIL_BEGIN fb_stencil_select_i32
  mov r10d, dword ptr [FB_SP_REG - 4]
  mov eax, dword ptr [FB_SP_REG - 8]
  mov r11d, dword ptr [FB_SP_REG - 12]
  test r10d, r10d
  cmovne eax, r11d
  mov dword ptr [FB_SP_REG - 12], eax
  lea FB_SP_REG, [FB_SP_REG - 8]
FB_STENCIL_END fb_stencil_select_i32

FB_STENCIL_BEGIN fb_stencil_select_i64
  mov r10d, dword ptr [FB_SP_REG - 4]
  mov rax, qword ptr [FB_SP_REG - 12]
  mov r11, qword ptr [FB_SP_REG - 20]
  test r10d, r10d
  cmovne rax, r11
  mov qword ptr [FB_SP_REG - 20], rax
  lea FB_SP_REG, [FB_SP_REG - 12]
FB_STENCIL_END fb_stencil_select_i64

FB_STENCIL_BEGIN fb_stencil_i32_eqz
  cmp dword ptr [FB_SP_REG - 4], 0
  sete al
  movzx eax, al
  mov dword ptr [FB_SP_REG - 4], eax
FB_STENCIL_END fb_stencil_i32_eqz

.macro FB_I32_BINARY name, operation
  FB_STENCIL_BEGIN \name
    mov eax, dword ptr [FB_SP_REG - 4]
    \operation dword ptr [FB_SP_REG - 8], eax
    lea FB_SP_REG, [FB_SP_REG - 4]
  FB_STENCIL_END \name
.endm

FB_I32_BINARY fb_stencil_i32_add, add
FB_I32_BINARY fb_stencil_i32_sub, sub
FB_I32_BINARY fb_stencil_i32_and, and
FB_I32_BINARY fb_stencil_i32_or, or
FB_I32_BINARY fb_stencil_i32_xor, xor

FB_STENCIL_BEGIN fb_stencil_i32_mul
  mov eax, dword ptr [FB_SP_REG - 4]
  imul eax, dword ptr [FB_SP_REG - 8]
  mov dword ptr [FB_SP_REG - 8], eax
  lea FB_SP_REG, [FB_SP_REG - 4]
FB_STENCIL_END fb_stencil_i32_mul

.macro FB_I32_SHIFT name, operation
  FB_STENCIL_BEGIN \name
    /* The count must be in cl. On the SysV ABI cl is the REL role, which the stencil restores from
       r10 anyway. On the Windows ABI cl is the CTX role, so it is saved in r11 and restored. */
    mov r10, FB_REL_REG
#if defined(_WIN32)
    mov r11, rcx
#endif
    mov ecx, dword ptr [FB_SP_REG - 4]
    and ecx, 31
    \operation dword ptr [FB_SP_REG - 8], cl
    lea FB_SP_REG, [FB_SP_REG - 4]
#if defined(_WIN32)
    mov rcx, r11
#endif
    mov FB_REL_REG, r10
  FB_STENCIL_END \name
.endm

FB_I32_SHIFT fb_stencil_i32_shl, shl
FB_I32_SHIFT fb_stencil_i32_shr_s, sar
FB_I32_SHIFT fb_stencil_i32_shr_u, shr

.macro FB_I32_COMPARE name, condition
  FB_STENCIL_BEGIN \name
    mov eax, dword ptr [FB_SP_REG - 8]
    cmp eax, dword ptr [FB_SP_REG - 4]
    \condition al
    movzx eax, al
    mov dword ptr [FB_SP_REG - 8], eax
    lea FB_SP_REG, [FB_SP_REG - 4]
  FB_STENCIL_END \name
.endm

FB_I32_COMPARE fb_stencil_i32_eq, sete
FB_I32_COMPARE fb_stencil_i32_ne, setne
FB_I32_COMPARE fb_stencil_i32_lt_s, setl
FB_I32_COMPARE fb_stencil_i32_lt_u, setb
FB_I32_COMPARE fb_stencil_i32_gt_s, setg
FB_I32_COMPARE fb_stencil_i32_gt_u, seta
FB_I32_COMPARE fb_stencil_i32_le_s, setle
FB_I32_COMPARE fb_stencil_i32_le_u, setbe
FB_I32_COMPARE fb_stencil_i32_ge_s, setge
FB_I32_COMPARE fb_stencil_i32_ge_u, setae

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

/* Direct f64 math, conversion, and IEEE 754 comparison stencils. */
FB_STENCIL_BEGIN fb_stencil_f64_neg
  xor byte ptr [FB_SP_REG - 1], 0x80
FB_STENCIL_END fb_stencil_f64_neg

FB_STENCIL_BEGIN fb_stencil_f64_abs
  and byte ptr [FB_SP_REG - 1], 0x7f
FB_STENCIL_END fb_stencil_f64_abs

FB_STENCIL_BEGIN fb_stencil_f64_sqrt
  sqrtsd xmm0, qword ptr [FB_SP_REG - 8]
  movsd qword ptr [FB_SP_REG - 8], xmm0
FB_STENCIL_END fb_stencil_f64_sqrt

FB_STENCIL_BEGIN fb_stencil_f64_convert_i32_s
  movsxd rax, dword ptr [FB_SP_REG - 4]
  cvtsi2sd xmm0, rax
  movsd qword ptr [FB_SP_REG - 4], xmm0
  add FB_SP_REG, 4
FB_STENCIL_END fb_stencil_f64_convert_i32_s

FB_STENCIL_BEGIN fb_stencil_f64_convert_i32_u
  mov eax, dword ptr [FB_SP_REG - 4]
  cvtsi2sd xmm0, rax
  movsd qword ptr [FB_SP_REG - 4], xmm0
  add FB_SP_REG, 4
FB_STENCIL_END fb_stencil_f64_convert_i32_u

FB_STENCIL_BEGIN fb_stencil_f64_eq
  movsd xmm0, qword ptr [FB_SP_REG - 16]
  ucomisd xmm0, qword ptr [FB_SP_REG - 8]
  sete al
  setnp r10b
  and al, r10b
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_eq

FB_STENCIL_BEGIN fb_stencil_f64_ne
  movsd xmm0, qword ptr [FB_SP_REG - 16]
  ucomisd xmm0, qword ptr [FB_SP_REG - 8]
  setne al
  setp r10b
  or al, r10b
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_ne

FB_STENCIL_BEGIN fb_stencil_f64_lt
  movsd xmm0, qword ptr [FB_SP_REG - 8]
  ucomisd xmm0, qword ptr [FB_SP_REG - 16]
  seta al
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_lt

FB_STENCIL_BEGIN fb_stencil_f64_gt
  movsd xmm0, qword ptr [FB_SP_REG - 16]
  ucomisd xmm0, qword ptr [FB_SP_REG - 8]
  seta al
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_gt

FB_STENCIL_BEGIN fb_stencil_f64_le
  movsd xmm0, qword ptr [FB_SP_REG - 8]
  ucomisd xmm0, qword ptr [FB_SP_REG - 16]
  setae al
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_le

FB_STENCIL_BEGIN fb_stencil_f64_ge
  movsd xmm0, qword ptr [FB_SP_REG - 16]
  ucomisd xmm0, qword ptr [FB_SP_REG - 8]
  setae al
  movzx eax, al
  mov dword ptr [FB_SP_REG - 16], eax
  sub FB_SP_REG, 12
FB_STENCIL_END fb_stencil_f64_ge

/* Compact 1-register f64 arithmetic stencils (24 B vs 28 B). */
.macro FB_F64_ARITH_STENCIL name, insn
FB_STENCIL_BEGIN \name
  movsd xmm0, qword ptr [FB_SP_REG - 16]
  \insn xmm0, qword ptr [FB_SP_REG - 8]
  movsd qword ptr [FB_SP_REG - 16], xmm0
  sub FB_SP_REG, 8
FB_STENCIL_END \name
.endm

FB_F64_ARITH_STENCIL fb_stencil_f64_add, addsd
FB_F64_ARITH_STENCIL fb_stencil_f64_sub, subsd
FB_F64_ARITH_STENCIL fb_stencil_f64_mul, mulsd
FB_F64_ARITH_STENCIL fb_stencil_f64_div, divsd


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
