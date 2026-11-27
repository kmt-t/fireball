/* Shared x86-64 JIT chain dispatcher. */

#if defined(_WIN32)
#define FB_REL_REG r9
#define FB_ENTRY_CTX_REG rcx
#define FB_BODY_CTX_REG rcx
#define FB_BODY_IP_REG rdx
#define FB_BODY_SP_REG r8
#define FB_BODY_REL_REG r9
#else
#define FB_REL_REG rcx
#define FB_ENTRY_CTX_REG rdi
#define FB_BODY_CTX_REG rdi
#define FB_BODY_IP_REG rsi
#define FB_BODY_SP_REG rdx
#define FB_BODY_REL_REG rcx
#endif
#define FB_CTX_REG r12

#ifndef FB_TRACE_CONST_REL_OFFSET
#error "FB_TRACE_CONST_REL_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_HEADER_BYTES
#error "FB_TRACE_HEADER_BYTES must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_COMMON_ENTRY_OFFSET
#error "FB_TRACE_COMMON_ENTRY_OFFSET must come from tier1_core/config.py"
#endif
#ifndef FB_CONTEXT_TRAP_CODE_OFFSET
#error "FB_CONTEXT_TRAP_CODE_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_RUNTIME_FLAGS_OFFSET
#error "FB_CONTEXT_RUNTIME_FLAGS_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CPS_EXIT_MASK
#error "FB_CPS_EXIT_MASK must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_BOUNDARY_METADATA_BYTES
#error "FB_TRACE_BOUNDARY_METADATA_BYTES must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_IP_OFFSET
#error "FB_CONTEXT_IP_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_REL_OFFSET
#error "FB_CONTEXT_REL_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_CONTEXT_CURRENT_BLOCK_INDEX_OFFSET
#error "FB_CONTEXT_CURRENT_BLOCK_INDEX_OFFSET must come from the production C++ ABI probe"
#endif
#ifndef FB_TRACE_BLOCK_INDEX_OFFSET
#error "FB_TRACE_BLOCK_INDEX_OFFSET must come from the production C++ ABI probe"
#endif

.intel_syntax noprefix
.text

.globl fb_common_chain_dispatcher
#if !defined(_WIN32)
.type fb_common_chain_dispatcher,@function
#endif
.Lchain_dispatcher:
fb_common_chain_dispatcher:
  cmp r11d, -1
  je .Lchain_context_block
  lea rax, [r14 - FB_TRACE_BOUNDARY_METADATA_BYTES]
  sub rax, r11
  test r11d, r11d
  jnz .Lchain_backedge_check
.Lchain_check_target:
  mov r8, qword ptr [rax + FB_TRACE_EXIT_NEXT_BLOCK_OFFSET]
  test r8, r8
  jz .Lchain_return_exit
  movzx r10d, byte ptr [r8 + FB_BLOCK_JIT_REF_OFFSET]
  cmp r10d, FB_TRACE_CACHE_CAPACITY
  jae .Lchain_return_exit

  mov r11, qword ptr [r13 + FB_TRACE_OFFSETS_PTR_OFFSET]
  movzx r10d, word ptr [r11 + r10 * 2]
  lea r11, [r13 + r10 + FB_TRACE_HEADER_BYTES]
  cmp byte ptr [r11 - (FB_TRACE_HEADER_BYTES - FB_TRACE_EXIT_KIND_OFFSET)], 1
  je .Lchain_return_exit

  mov qword ptr [FB_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_OFFSET], r8
  mov r10d, dword ptr [r11 - (FB_TRACE_HEADER_BYTES - FB_TRACE_CONST_REL_OFFSET)]
  lea r14, [r11 + r10 - FB_TRACE_HEADER_BYTES]
  lea FB_REL_REG, [r14 + 4]
  mov rdi, FB_CTX_REG
  mov rdx, FB_BODY_SP_REG
  mov rax, r11
  jmp fb_common_trace_call

#if !defined(_WIN32)
.size fb_common_chain_dispatcher,.-fb_common_chain_dispatcher
#endif

/* Shared trace entry. The caller passes the trace pool anchor in the rel register. The
 * body starts at header + FB_TRACE_HEADER_BYTES, and the pool anchor holds the
 * header-relative offset in its first four bytes. The dispatcher enters at fb_common_trace_call
 * with rax set to the body and rel set to the anchor after its first four bytes. */
.org FB_TRACE_COMMON_ENTRY_OFFSET
.globl fb_common_trace_entry
#if !defined(_WIN32)
.type fb_common_trace_entry,@function
#endif
fb_common_trace_entry:
  push rbx
  push r12
  push r13
  push r14
  lea r13, [rip + .Lchain_dispatcher]
  mov r12, FB_ENTRY_CTX_REG
  mov r14, FB_REL_REG
  movsxd rax, dword ptr [FB_REL_REG]
  lea rax, [FB_REL_REG + rax + FB_TRACE_HEADER_BYTES]
  add FB_REL_REG, 4
fb_common_trace_call:
  call rax
  /* A trap or a CPS exit stores its reason in execution_context before the body returns. */
  cmp dword ptr [FB_CTX_REG + FB_CONTEXT_TRAP_CODE_OFFSET], 0
  jne .Ltrace_abort
  test dword ptr [FB_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET], FB_CPS_EXIT_MASK
  jne .Ltrace_abort
  mov r11d, eax
  /* Local alias: a global jump would leave a PLT relocation in the PIC stencil object. */
  jmp .Lchain_dispatcher
.Ltrace_abort:
  xor eax, eax
  pop r14
  pop r13
  pop r12
  pop rbx
  ret
.org FB_TRACE_OFFSETS_PTR_OFFSET + 8
.Lchain_context_block:
  mov r10, qword ptr [FB_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_OFFSET]
  test r10, r10
  jz .Lchain_context_abort
  movzx r10d, byte ptr [r10 + FB_BLOCK_JIT_REF_OFFSET]
  cmp r10d, FB_TRACE_CACHE_CAPACITY
  jae .Lchain_context_abort
  mov r11, qword ptr [r13 + FB_TRACE_OFFSETS_PTR_OFFSET]
  movzx r10d, word ptr [r11 + r10 * 2]
  lea r11, [r13 + r10 + FB_TRACE_HEADER_BYTES]
  mov r10d, dword ptr [r11 - (FB_TRACE_HEADER_BYTES - FB_TRACE_CONST_REL_OFFSET)]
  lea r14, [r11 + r10 - FB_TRACE_HEADER_BYTES]
  lea FB_REL_REG, [r14 + 4]
  mov rdi, FB_CTX_REG
  mov rdx, FB_BODY_SP_REG
  mov rax, r11
  jmp fb_common_trace_call
.Lchain_context_abort:
  mov qword ptr [FB_CTX_REG + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
  jmp .Ltrace_abort
.Lchain_return_exit:
  mov qword ptr [FB_CTX_REG + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
  mov qword ptr [FB_CTX_REG + FB_CONTEXT_REL_OFFSET], rax
  mov edx, dword ptr [rax + FB_TRACE_EXIT_BODY_END_IP_OFFSET]
  mov dword ptr [FB_CTX_REG + FB_CONTEXT_IP_OFFSET], edx
  pop r14
  pop r13
  pop r12
  pop rbx
  mov eax, 1
  ret
/* Shared Runtime API trampoline called from trace bodies; r13 = common_base. */
.org FB_TRACE_RUNTIME_API_HELPER_OFFSET
.Lruntime_api_helper:
  mov r11, r13
  movzx eax, byte ptr [FB_BODY_REL_REG]
  mov r10d, dword ptr [FB_BODY_REL_REG + 3]
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_IP_OFFSET], r10d
  mov r11, qword ptr [r11 + FB_TRACE_RUNTIME_API_TABLE_POINTER_OFFSET]
  mov rax, qword ptr [r11 + rax * 8]
  push FB_BODY_CTX_REG
  push FB_BODY_IP_REG
  push FB_BODY_SP_REG
  push FB_BODY_REL_REG
  sub rsp, 72
  mov qword ptr [rsp + 32], FB_BODY_SP_REG
  mov r11, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET]
  mov qword ptr [rsp + 40], r11
  mov r11, qword ptr [rsp + 96]
  mov r10, qword ptr [r11 + FB_CONTEXT_SP_OFFSET]
  mov qword ptr [rsp + 56], r10
  mov qword ptr [r11 + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
#if defined(_WIN32)
  mov rcx, qword ptr [rsp + 96]
  lea rdx, [rsp + 32]
  lea r8, [rsp + 40]
  lea r9, [FB_BODY_REL_REG + 7]
#else
  mov rdi, qword ptr [rsp + 96]
  lea rsi, [rsp + 32]
  lea rdx, [rsp + 40]
  lea rcx, [FB_BODY_REL_REG + 7]
#endif
  call rax
  mov r11, qword ptr [rsp + 96]
  mov r10, qword ptr [rsp + 40]
  mov qword ptr [r11 + FB_CONTEXT_LOCAL_BASE_OFFSET], r10
  test al, al
  jz .Lruntime_api_helper_abort_sync
  mov r10, qword ptr [rsp + 56]
  mov qword ptr [r11 + FB_CONTEXT_SP_OFFSET], r10
  xor r8d, r8d
  jmp .Lruntime_api_helper_exit
.Lruntime_api_helper_abort_sync:
  mov r10, qword ptr [rsp + 32]
  mov qword ptr [r11 + FB_CONTEXT_SP_OFFSET], r10
  mov r8d, 1
.Lruntime_api_helper_exit:
  mov r10, qword ptr [rsp + 32]
  mov r11, qword ptr [rsp + 72]
  movzx eax, byte ptr [r11 + 2]
  lea r11, [r11 + rax + 7]
  mov eax, r8d
  add rsp, 72
  pop FB_BODY_REL_REG
  pop FB_BODY_SP_REG
  pop FB_BODY_IP_REG
  pop FB_BODY_CTX_REG
  mov FB_BODY_SP_REG, r10
  mov FB_BODY_REL_REG, r11
  ret
/* Shared CPS call trampoline called from trace bodies. */
.org FB_TRACE_CPS_CALL_HELPER_OFFSET
.L_cps_call_helper:
  mov r11, r13
  movzx eax, byte ptr [FB_BODY_REL_REG]
  mov r11, qword ptr [r11 + FB_TRACE_RUNTIME_API_TABLE_POINTER_OFFSET]
  mov rax, qword ptr [r11 + rax * 8]
  mov r10d, dword ptr [FB_BODY_REL_REG + 3]
  lea FB_BODY_IP_REG, [FB_BODY_IP_REG + r10]
  lea FB_BODY_REL_REG, [FB_BODY_REL_REG + 7]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
  add rsp, 8
  pop r14
  pop r13
  pop r12
  pop rbx
  jmp rax
/* Shared linear memory load/store helpers with rax = offset (uint32 zero-extended). */
.org FB_TRACE_I32_LOAD_HELPER_OFFSET
.L_i32_load_helper:
  mov r10d, dword ptr [FB_BODY_SP_REG - 4]
  add rax, r10
  lea r10, [rax + 4]
  cmp r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_SIZE_OFFSET]
  ja .L_mem_trap
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_BASE_OFFSET]
  mov r10d, dword ptr [r10 + rax]
  mov dword ptr [FB_BODY_SP_REG - 4], r10d
  xor eax, eax
  ret
.org FB_TRACE_F64_LOAD_HELPER_OFFSET
.L_f64_load_helper:
  mov r10d, dword ptr [FB_BODY_SP_REG - 4]
  add rax, r10
  lea r10, [rax + 8]
  cmp r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_SIZE_OFFSET]
  ja .L_mem_trap
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_BASE_OFFSET]
  mov r10, qword ptr [r10 + rax]
  mov qword ptr [FB_BODY_SP_REG - 4], r10
  add FB_BODY_SP_REG, 4
  xor eax, eax
  ret
.org FB_TRACE_I32_STORE_HELPER_OFFSET
.L_i32_store_helper:
  mov r10d, dword ptr [FB_BODY_SP_REG - 8]
  add rax, r10
  lea r10, [rax + 4]
  cmp r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_SIZE_OFFSET]
  ja .L_mem_trap
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_BASE_OFFSET]
  mov r11d, dword ptr [FB_BODY_SP_REG - 4]
  mov dword ptr [r10 + rax], r11d
  sub FB_BODY_SP_REG, 8
  xor eax, eax
  ret
.org FB_TRACE_F64_STORE_HELPER_OFFSET
.L_f64_store_helper:
  mov r10d, dword ptr [FB_BODY_SP_REG - 12]
  add rax, r10
  lea r10, [rax + 8]
  cmp r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_SIZE_OFFSET]
  ja .L_mem_trap
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LINEAR_MEMORY_BASE_OFFSET]
  mov r11, qword ptr [FB_BODY_SP_REG - 8]
  mov qword ptr [r10 + rax], r11
  sub FB_BODY_SP_REG, 12
  xor eax, eax
  ret
.L_mem_trap:
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_TRAP_CODE_OFFSET], 13
  mov eax, 1
  ret
/* Fast-path backedge counter; falls back to .Lruntime_api_helper at threshold. */
.org FB_TRACE_BACKEDGE_HELPER_OFFSET
.L_backedge_helper:
  mov eax, dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOOP_JUMP_COUNT_OFFSET]
  add eax, 1
  cmp eax, dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOOP_JUMP_THRESHOLD_OFFSET]
  jae .Lruntime_api_helper
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOOP_JUMP_COUNT_OFFSET], eax
  movzx eax, byte ptr [FB_BODY_REL_REG + 2]
  lea FB_BODY_REL_REG, [FB_BODY_REL_REG + rax + 7]
  xor eax, eax
  ret
/* Fast-path function return when caller return block is resident in JIT cache. */
.org FB_TRACE_RETURN_HELPER_OFFSET
.L_jit_return_helper:
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CALL_STACK_OFFSET]
  movzx eax, byte ptr [r10 + 1280]
  cmp eax, 1
  jbe .L_return_slow
  sub eax, 1
  lea rax, [rax + rax * 4]
  lea r11, [r10 + rax * 8]
  cmp r11, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CALL_FRAME_BASE_OFFSET]
  jbe .L_return_slow
  mov rax, qword ptr [r11 - 40]
  mov rax, qword ptr [rax + 32]
  mov r10, qword ptr [rax + 80]
  movzx r8d, word ptr [rax + 88]
  movzx eax, word ptr [r11 + 36]
  cmp eax, r8d
  jae .L_return_midblock
  shl eax, 5
  add r10, rax
  jmp .L_return_has_block
.L_return_midblock:
  xor r10d, r10d
.L_return_has_block:
  /* Commit frame pop and caller context regardless of JIT residency. */
  mov rax, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CALL_STACK_OFFSET]
  dec byte ptr [rax + 1280]
  mov rax, qword ptr [r11 + 8]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_STACK_POINTER_OFFSET], rax
  mov rax, qword ptr [r11 - 32]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET], rax
  movzx eax, word ptr [r11 + 36]
  mov word ptr [FB_BODY_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_INDEX_OFFSET], ax
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_OFFSET], r10
  mov eax, dword ptr [r11 + 24]
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_IP_OFFSET], eax
  mov r11, qword ptr [r11 - 40]
  mov rax, qword ptr [r11]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CODE_OFFSET], rax
  mov eax, dword ptr [r11 + 8]
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CODE_SIZE_OFFSET], eax
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
  test r10, r10
  jz .L_return_boundary
  mov r8d, dword ptr [r10]
  sub r8d, dword ptr [r11 + 12]
  cmp r8d, dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_IP_OFFSET]
  jne .L_return_boundary
  cmp byte ptr [r10 + FB_BLOCK_JIT_REF_OFFSET], FB_TRACE_CACHE_CAPACITY
  jae .L_return_boundary
  or dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET], 0x30
  mov eax, -1
  ret
.L_return_boundary:
  test r10, r10
  jz .L_return_keep_rel
  mov r11, qword ptr [r11 + 40]
  test r11, r11
  jz .L_return_null_rel
  mov eax, dword ptr [r10 + 24]
  add r11, rax
.L_return_null_rel:
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_REL_OFFSET], r11
.L_return_keep_rel:
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_TRAP_CODE_OFFSET], 0
  mov eax, dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET]
  and eax, ~FB_CPS_EXIT_MASK
  or eax, 0x430
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET], eax
  mov eax, 1
  ret
.L_return_slow:
  call .Lruntime_api_helper
  mov eax, -1
  ret
/* Fast-path function call for both JIT-resident and non-JIT callees (tail-called). */
.org FB_TRACE_CALL_HELPER_OFFSET
.L_jit_call_helper:
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CALL_STACK_OFFSET]
  movzx eax, byte ptr [r10 + 1280]
  cmp eax, 32
  jae .L_call_slow
  sub eax, 1
  lea rax, [rax + rax * 4]
  mov rbx, qword ptr [r10 + rax * 8]
  mov r11, qword ptr [rbx + 32]
  movzx eax, word ptr [FB_BODY_REL_REG + 7]
  mov rbx, qword ptr [r11]
  lea rax, [rax + rax * 8]
  lea rbx, [rbx + rax * 8]
  cmp byte ptr [rbx + 66], 0
  jne .L_call_slow
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_STACK_POINTER_OFFSET]
  movzx eax, word ptr [rbx + 54]
  lea r11, [r10 + rax * 4]
  cmp r11, qword ptr [FB_BODY_CTX_REG + 48]
  ja .L_call_slow
  movzx r8d, byte ptr [rbx + 63]
  mov eax, r8d
  shl eax, 2
  mov r10, FB_BODY_SP_REG
  sub r10, rax
  movzx eax, byte ptr [rbx + 65]
  shl eax, 2
  add rax, r10
  cmp rax, qword ptr [FB_BODY_CTX_REG + 24]
  ja .L_call_slow
  /* Commit call! rbx=&target, r10=argument_base, r11=local_end, r8d=param_packed_slot_count */
  mov FB_BODY_SP_REG, r10
  mov rax, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_STACK_POINTER_OFFSET]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_STACK_POINTER_OFFSET], r11
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_LOCAL_BASE_OFFSET], rax
  mov r11, rax
  /* Copy param words [0..param_packed_slot_count) */
  mov eax, r8d
  test eax, eax
  jz .L_call_zero_locals
.L_call_copy_loop:
  sub eax, 1
  mov r10d, dword ptr [FB_BODY_SP_REG + rax * 4]
  mov dword ptr [r11 + rax * 4], r10d
  jnz .L_call_copy_loop
.L_call_zero_locals:
  mov eax, r8d
  movzx r10d, word ptr [rbx + 54]
  cmp eax, r10d
  jae .L_call_push_frame
.L_call_zero_loop:
  mov dword ptr [r11 + rax * 4], 0
  add eax, 1
  cmp eax, r10d
  jb .L_call_zero_loop
.L_call_push_frame:
  mov r10, qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CALL_STACK_OFFSET]
  movzx eax, byte ptr [r10 + 1280]
  inc byte ptr [r10 + 1280]
  lea rax, [rax + rax * 4]
  lea r10, [r10 + rax * 8]
  mov qword ptr [r10], rbx
  mov qword ptr [r10 + 8], r11
  mov qword ptr [r10 + 16], FB_BODY_SP_REG
  mov eax, dword ptr [FB_BODY_REL_REG + 9]
  mov dword ptr [r10 + 24], eax
  mov dword ptr [r10 + 28], -1
  mov dword ptr [r10 + 32], -1
  movzx eax, word ptr [FB_BODY_REL_REG + 13]
  mov word ptr [r10 + 36], ax
  /* Update context for callee */
  mov rax, qword ptr [rbx]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CODE_OFFSET], rax
  mov eax, dword ptr [rbx + 8]
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CODE_SIZE_OFFSET], eax
  movzx eax, word ptr [rbx + 60]
  mov word ptr [FB_BODY_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_INDEX_OFFSET], ax
  shl eax, 5
  mov r10, qword ptr [rbx + 32]
  add rax, qword ptr [r10 + 80]
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_CURRENT_BLOCK_OFFSET], rax
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_IP_OFFSET], 0
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_SP_OFFSET], FB_BODY_SP_REG
  cmp byte ptr [rax + FB_BLOCK_JIT_REF_OFFSET], FB_TRACE_CACHE_CAPACITY
  jae .L_call_boundary
  or dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET], 0x30
  mov eax, -1
  ret
.L_call_boundary:
  mov r11, qword ptr [rbx + 40]
  test r11, r11
  jz .L_call_null_rel
  mov eax, dword ptr [rax + 24]
  add r11, rax
.L_call_null_rel:
  mov qword ptr [FB_BODY_CTX_REG + FB_CONTEXT_REL_OFFSET], r11
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_TRAP_CODE_OFFSET], 0
  mov eax, dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET]
  and eax, ~FB_CPS_EXIT_MASK
  or eax, 0x430
  mov dword ptr [FB_BODY_CTX_REG + FB_CONTEXT_RUNTIME_FLAGS_OFFSET], eax
  mov eax, 1
  ret
.L_call_slow:
  call .Lruntime_api_helper
  mov eax, -1
  ret
.Lchain_backedge_check:
  movzx r10d, word ptr [rax + 16]
  cmp r10w, word ptr [rax + 18]
  ja .Lchain_check_target
  mov r10d, dword ptr [FB_CTX_REG + FB_CONTEXT_LOOP_JUMP_COUNT_OFFSET]
  add r10d, 1
  mov dword ptr [FB_CTX_REG + FB_CONTEXT_LOOP_JUMP_COUNT_OFFSET], r10d
  cmp r10d, dword ptr [FB_CTX_REG + FB_CONTEXT_LOOP_JUMP_THRESHOLD_OFFSET]
  jb .Lchain_check_target
  jmp .Lchain_return_exit
#if !defined(_WIN32)
.size fb_common_trace_entry,.-fb_common_trace_entry
#endif
