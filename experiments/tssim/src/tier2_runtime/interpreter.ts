import type { SystemConfig } from "../tier1_core/config.ts";
import {
  ExecutionContext,
  FLAG_EXIT,
  FLAG_PAUSE,
  FLAG_RETURNED,
  FLAG_TRAP,
  FLAG_YIELD,
  TRAP_CALL_STACK,
  TRAP_DIV_ZERO,
  TRAP_HOST,
  TRAP_INDIRECT_ELEMENT,
  TRAP_INDIRECT_TYPE,
  TRAP_INT_OVERFLOW,
  TRAP_LOCAL_STACK_CAPACITY,
  TRAP_NONE,
  TRAP_OOB_ACCESS,
  TRAP_OPERAND_STACK_CAPACITY,
  TRAP_OWNER_MISMATCH,
  TRAP_UNREACHABLE,
  TRAP_UNSUPPORTED,
  type CallFrame,
  type ExecOutcome,
  type TrapCode,
  type WasmValue,
} from "./execution_context.ts";
import { execFcTruncSat, execNumericOpcode } from "./numeric_ops.ts";
import type { RuntimeEventSink } from "./observability.ts";
import {
  BLOCK_INDEX_NONE,
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  NOOP_EXECUTION_PLUGIN,
  type ExecutionPlugin,
  type PluginAction,
} from "./plugin.ts";
import type { HostCallBridge } from "./syscall.ts";
import type { MemoryTrap, VdmaHandler } from "./vmmio.ts";
import {
  decodeRomName,
  findExportedFunc,
  getFuncType,
  valTypeWords,
  type AnnotatedOp,
  type BasicBlock,
  type BranchEdge,
  type FuncType,
} from "./wasm/module.ts";
import { FC_SUBOP, OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I64 } from "./wasm/opcodes.ts";

export { ExecutionContext, type CallFrame, type ExecOutcome };

/**
 * Threaded 256-slot opcode handler table ({ThreadedInterpreter}, interpreter.md).
 * - Operates directly on contiguous untagged 32-bit word ExecutionContext.
 * - Zero `switch (opcode)` dispatch loop.
 * - Zero runtime `controlStack` (static word-based `BranchEdge` precomputed at load time, {GOTCHA-INTP-05}).
 * - Zero hot-path LEB128 decoding (reads pre-decoded `AnnotatedOp` from `rel` cursor).
 * - Single function-entry capacity check before any side effects (interpreter.md §2).
 */
type OpcodeHandler = (interp: WasmInterpreter, ctx: ExecutionContext, op: AnnotatedOp) => ExecOutcome | null;

function mapMemoryTrap(trap: MemoryTrap): TrapCode {
  return trap === "owner_mismatch" ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS;
}

function mapNumericTrap(reason: string): TrapCode {
  if (reason === "integer divide by zero") return TRAP_DIV_ZERO;
  if (reason === "integer overflow") return TRAP_INT_OVERFLOW;
  return TRAP_UNSUPPORTED;
}

function typesEqual(a: FuncType, b: FuncType): boolean {
  return (
    a.params.length === b.params.length &&
    a.results.length === b.results.length &&
    a.params.every((p, i) => p === b.params[i]) &&
    a.results.every((r, i) => r === b.results[i])
  );
}

function ensureOperandWords(ctx: ExecutionContext, words: number, pc: number): void {
  if (ctx.operand_stack_pointer - words < ctx.current_operand_stack_base) {
    throw new Error(`Stack underflow at pc ${pc}`);
  }
}

const advance = (ctx: ExecutionContext): null => {
  ctx.rel += 1;
  ctx.syncIpFromRel();
  return null;
};

const handleUnsupported: OpcodeHandler = (interp, ctx, op) =>
  interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported opcode: 0x${op.opcode.toString(16)} at pc ${op.pc}`);

const bindNumeric = (
  opcode: number,
  popFn: (ctx: ExecutionContext) => WasmValue,
  pushFn: (ctx: ExecutionContext, v: WasmValue) => void,
): void => {
  HANDLER_TABLE[opcode] = (interp, ctx, op) => {
    const res = execNumericOpcode(op.opcode, () => popFn(ctx));
    if (res === null) {
      return interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported numeric opcode: 0x${op.opcode.toString(16)}`);
    }
    if (!res.ok) return interp.trap(ctx, mapNumericTrap(res.error), res.error);
    pushFn(ctx, res.value);
    return advance(ctx);
  };
};

const popI32Checked = (ctx: ExecutionContext): number => {
  ensureOperandWords(ctx, 1, ctx.ip);
  return ctx.popI32();
};
const popI64Checked = (ctx: ExecutionContext): bigint => {
  ensureOperandWords(ctx, 2, ctx.ip);
  return ctx.popI64();
};
const popF32Checked = (ctx: ExecutionContext): number => {
  ensureOperandWords(ctx, 1, ctx.ip);
  return ctx.popF32();
};
const popF64Checked = (ctx: ExecutionContext): number => {
  ensureOperandWords(ctx, 2, ctx.ip);
  return ctx.popF64();
};
const pushI32Val = (ctx: ExecutionContext, v: WasmValue): void => {
  ctx.pushI32(typeof v === "bigint" ? Number(v) | 0 : v | 0);
};
const pushI64Val = (ctx: ExecutionContext, v: WasmValue): void => {
  ctx.pushI64(typeof v === "bigint" ? v : BigInt(v | 0));
};
const pushF32Val = (ctx: ExecutionContext, v: WasmValue): void => {
  ctx.pushF32(typeof v === "bigint" ? Number(v) : v);
};
const pushF64Val = (ctx: ExecutionContext, v: WasmValue): void => {
  ctx.pushF64(typeof v === "bigint" ? Number(v) : v);
};

const HANDLER_TABLE: OpcodeHandler[] = new Array<OpcodeHandler>(256).fill(handleUnsupported);

// Register typed numeric handlers directly in the 256-slot table (respecting 1w vs 2w operands).
// Float handlers operate on raw IEEE-754 bit patterns to preserve NaN payloads & signed zeros.
for (let op = OP.I32_EQZ; op <= OP.I32_GE_U; op += 1) bindNumeric(op, popI32Checked, pushI32Val);
for (let op = OP.I32_CLZ; op <= OP.I32_ROTR; op += 1) bindNumeric(op, popI32Checked, pushI32Val);
for (let op = OP.I64_EQZ; op <= OP.I64_GE_U; op += 1) bindNumeric(op, popI64Checked, pushI32Val);
for (let op = OP.F32_EQ; op <= OP.F32_GE; op += 1) bindNumeric(op, popI32Checked, pushI32Val);
for (let op = OP.F64_EQ; op <= OP.F64_GE; op += 1) bindNumeric(op, popI64Checked, pushI32Val);
for (let op = OP.I64_CLZ; op <= OP.I64_ROTR; op += 1) bindNumeric(op, popI64Checked, pushI64Val);
for (let op = OP.F32_ABS; op <= OP.F32_COPYSIGN; op += 1) bindNumeric(op, popI32Checked, pushI32Val);
for (let op = OP.F64_ABS; op <= OP.F64_COPYSIGN; op += 1) bindNumeric(op, popI64Checked, pushI64Val);
bindNumeric(OP.I32_WRAP_I64, popI64Checked, pushI32Val);
bindNumeric(OP.I32_TRUNC_F32_S, popI32Checked, pushI32Val);
bindNumeric(OP.I32_TRUNC_F32_U, popI32Checked, pushI32Val);
bindNumeric(OP.I32_TRUNC_F64_S, popI64Checked, pushI32Val);
bindNumeric(OP.I32_TRUNC_F64_U, popI64Checked, pushI32Val);
bindNumeric(OP.I64_EXTEND_I32_S, popI32Checked, pushI64Val);
bindNumeric(OP.I64_EXTEND_I32_U, popI32Checked, pushI64Val);
bindNumeric(OP.I64_TRUNC_F32_S, popI32Checked, pushI64Val);
bindNumeric(OP.I64_TRUNC_F32_U, popI32Checked, pushI64Val);
bindNumeric(OP.I64_TRUNC_F64_S, popI64Checked, pushI64Val);
bindNumeric(OP.I64_TRUNC_F64_U, popI64Checked, pushI64Val);
bindNumeric(OP.F32_CONVERT_I32_S, popI32Checked, pushI32Val);
bindNumeric(OP.F32_CONVERT_I32_U, popI32Checked, pushI32Val);
bindNumeric(OP.F32_CONVERT_I64_S, popI64Checked, pushI32Val);
bindNumeric(OP.F32_CONVERT_I64_U, popI64Checked, pushI32Val);
bindNumeric(OP.F32_DEMOTE_F64, popI64Checked, pushI32Val);
bindNumeric(OP.F64_CONVERT_I32_S, popI32Checked, pushI64Val);
bindNumeric(OP.F64_CONVERT_I32_U, popI32Checked, pushI64Val);
bindNumeric(OP.F64_CONVERT_I64_S, popI64Checked, pushI64Val);
bindNumeric(OP.F64_CONVERT_I64_U, popI64Checked, pushI64Val);
bindNumeric(OP.F64_PROMOTE_F32, popI32Checked, pushI64Val);
bindNumeric(OP.I32_EXTEND8_S, popI32Checked, pushI32Val);
bindNumeric(OP.I32_EXTEND16_S, popI32Checked, pushI32Val);
bindNumeric(OP.I64_EXTEND8_S, popI64Checked, pushI64Val);
bindNumeric(OP.I64_EXTEND16_S, popI64Checked, pushI64Val);
bindNumeric(OP.I64_EXTEND32_S, popI64Checked, pushI64Val);
// Reinterpret ops are zero-cost no-ops on the untagged raw 32-bit word stack.
HANDLER_TABLE[OP.I32_REINTERPRET_F32] = (_interp, ctx) => advance(ctx);
HANDLER_TABLE[OP.I64_REINTERPRET_F64] = (_interp, ctx) => advance(ctx);
HANDLER_TABLE[OP.F32_REINTERPRET_I32] = (_interp, ctx) => advance(ctx);
HANDLER_TABLE[OP.F64_REINTERPRET_I64] = (_interp, ctx) => advance(ctx);

// Control flow (zero controlStack!)
HANDLER_TABLE[OP.UNREACHABLE] = (interp, ctx) => interp.trap(ctx, TRAP_UNREACHABLE, "unreachable");
HANDLER_TABLE[OP.NOP] = (_interp, ctx) => advance(ctx);
HANDLER_TABLE[OP.BLOCK] = (_interp, ctx) => advance(ctx);
HANDLER_TABLE[OP.LOOP] = (interp, ctx, op) => {
  if (op.targetBlockIndex !== BLOCK_INDEX_NONE) {
    ctx.current_block = ctx.current_module_blocks[op.targetBlockIndex] ?? ctx.current_block;
  }
  interp.events.emit({ kind: "block_enter", pc: op.pc, funcIndex: ctx.func_index });
  return advance(ctx);
};
HANDLER_TABLE[OP.IF] = (interp, ctx, op) => {
  if (popI32Checked(ctx) !== 0) {
    ctx.rel += 1;
    ctx.syncIpFromRel();
    if (op.targetBlockIndex !== BLOCK_INDEX_NONE) {
      const nextBlock = ctx.current_module_blocks[op.targetBlockIndex];
      if (nextBlock) {
        ctx.current_block = nextBlock;
        return interp.dispatchBlockRef(ctx, nextBlock);
      }
    }
    return null;
  }
  const edge = op.branchEdge!;
  ctx.rel = edge.targetRel;
  ctx.ip = edge.targetPc;
  if (edge.targetBlockIndex !== BLOCK_INDEX_NONE) {
    const nextBlock = ctx.current_module_blocks[edge.targetBlockIndex];
    if (nextBlock) {
      ctx.current_block = nextBlock;
      return interp.dispatchBlockRef(ctx, nextBlock);
    }
  }
  return null;
};
HANDLER_TABLE[OP.ELSE] = (interp, ctx, op) => {
  const edge = op.elseEdge!;
  ctx.rel = edge.targetRel;
  ctx.ip = edge.targetPc;
  if (edge.targetBlockIndex !== BLOCK_INDEX_NONE) {
    const nextBlock = ctx.current_module_blocks[edge.targetBlockIndex];
    if (nextBlock) {
      ctx.current_block = nextBlock;
      return interp.dispatchBlockRef(ctx, nextBlock);
    }
  }
  return null;
};
HANDLER_TABLE[OP.END] = (interp, ctx, op) => {
  if (ctx.rel >= ctx.currentFuncBody.ops.length - 1) {
    return interp.leaveFunction(ctx);
  }
  advance(ctx);
  if (op.targetBlockIndex !== BLOCK_INDEX_NONE) {
    const nextBlock = ctx.current_module_blocks[op.targetBlockIndex];
    if (nextBlock) {
      ctx.current_block = nextBlock;
      return interp.dispatchBlockRef(ctx, nextBlock);
    }
  }
  return null;
};
HANDLER_TABLE[OP.BR] = (interp, ctx, op) => interp.applyBranch(ctx, op.branchEdge!, op.pc);
HANDLER_TABLE[OP.BR_IF] = (interp, ctx, op) =>
  popI32Checked(ctx) !== 0 ? interp.applyBranch(ctx, op.branchEdge!, op.pc) : advance(ctx);
HANDLER_TABLE[OP.BR_TABLE] = (interp, ctx, op) => {
  const edges = op.tableEdges!;
  const idx = popI32Checked(ctx) >>> 0;
  const edge = idx < edges.length - 1 ? edges[idx]! : edges[edges.length - 1]!;
  return interp.applyBranch(ctx, edge, op.pc);
};
HANDLER_TABLE[OP.RETURN] = (interp, ctx) => interp.leaveFunction(ctx);
HANDLER_TABLE[OP.CALL] = (interp, ctx, op) => {
  ctx.rel += 1;
  ctx.syncIpFromRel();
  if (op.targetBlockIndex !== BLOCK_INDEX_NONE) {
    ctx.current_block = ctx.current_module_blocks[op.targetBlockIndex] ?? ctx.current_block;
  }
  return interp.invokeFunction(ctx, op.imm0);
};
HANDLER_TABLE[OP.CALL_INDIRECT] = (interp, ctx, op) => {
  ctx.rel += 1;
  ctx.syncIpFromRel();
  if (op.targetBlockIndex !== BLOCK_INDEX_NONE) {
    ctx.current_block = ctx.current_module_blocks[op.targetBlockIndex] ?? ctx.current_block;
  }
  const elemIdx = popI32Checked(ctx) >>> 0;
  if (elemIdx >= ctx.table.length) return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "undefined element");
  const calleeIdx = ctx.table[elemIdx];
  if (calleeIdx === null || calleeIdx === undefined) {
    return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "uninitialized element");
  }
  const expected = ctx.mod.types[op.imm0];
  const actual = getFuncType(ctx.mod, calleeIdx);
  if (!expected || !actual || !typesEqual(expected, actual)) {
    return interp.trap(ctx, TRAP_INDIRECT_TYPE, "indirect call type mismatch");
  }
  return interp.invokeFunction(ctx, calleeIdx);
};

// Stack / raw word locals ({GOTCHA-INTP-15}, {GOTCHA-INTP-22}) / globals / consts / memory size+grow
HANDLER_TABLE[OP.DROP] = (_interp, ctx, op) => {
  const words = op.imm0;
  ensureOperandWords(ctx, words, op.pc);
  ctx.operand_stack_pointer -= words;
  return advance(ctx);
};
HANDLER_TABLE[OP.SELECT] = (_interp, ctx, op) => {
  const c = popI32Checked(ctx);
  const w = op.imm0;
  ensureOperandWords(ctx, w * 2, op.pc);
  const sp2 = ctx.operand_stack_pointer - w;
  const sp1 = sp2 - w;
  if (c === 0) {
    for (let i = 0; i < w; i += 1) {
      ctx.operandStackWords[sp1 + i] = ctx.operandStackWords[sp2 + i] ?? 0;
    }
  }
  ctx.operand_stack_pointer = sp2;
  return advance(ctx);
};
HANDLER_TABLE[OP.LOCAL_GET] = (interp, ctx, op) => {
  const body = ctx.currentFuncBody;
  const off = body.localOffsets[op.imm0];
  const vt = body.localTypes[op.imm0];
  if (off === undefined || vt === undefined) {
    return interp.trap(ctx, TRAP_UNREACHABLE, `local.get OOB: ${op.imm0}`);
  }
  const base = ctx.current_local_base + off;
  const words = valTypeWords(vt);
  for (let i = 0; i < words; i += 1) {
    ctx.operandStackWords[ctx.operand_stack_pointer + i] = ctx.localStackWords[base + i] ?? 0;
  }
  ctx.operand_stack_pointer += words;
  return advance(ctx);
};
HANDLER_TABLE[OP.LOCAL_SET] = (interp, ctx, op) => {
  const body = ctx.currentFuncBody;
  const off = body.localOffsets[op.imm0];
  const vt = body.localTypes[op.imm0];
  if (off === undefined || vt === undefined) {
    return interp.trap(ctx, TRAP_UNREACHABLE, `local.set OOB: ${op.imm0}`);
  }
  const words = valTypeWords(vt);
  ensureOperandWords(ctx, words, op.pc);
  ctx.operand_stack_pointer -= words;
  const base = ctx.current_local_base + off;
  for (let i = 0; i < words; i += 1) {
    ctx.localStackWords[base + i] = ctx.operandStackWords[ctx.operand_stack_pointer + i] ?? 0;
  }
  return advance(ctx);
};
HANDLER_TABLE[OP.LOCAL_TEE] = (interp, ctx, op) => {
  const body = ctx.currentFuncBody;
  const off = body.localOffsets[op.imm0];
  const vt = body.localTypes[op.imm0];
  if (off === undefined || vt === undefined) {
    return interp.trap(ctx, TRAP_UNREACHABLE, `local.tee OOB: ${op.imm0}`);
  }
  const words = valTypeWords(vt);
  ensureOperandWords(ctx, words, op.pc);
  const src = ctx.operand_stack_pointer - words;
  const base = ctx.current_local_base + off;
  for (let i = 0; i < words; i += 1) {
    ctx.localStackWords[base + i] = ctx.operandStackWords[src + i] ?? 0;
  }
  return advance(ctx);
};
HANDLER_TABLE[OP.GLOBAL_GET] = (interp, ctx, op) => {
  const def = ctx.mod.globals[op.imm0];
  const v = ctx.globals[op.imm0];
  if (!def || v === undefined) return interp.trap(ctx, TRAP_UNREACHABLE, `global.get OOB: ${op.imm0}`);
  ctx.pushTypedValue(def.valType, v);
  return advance(ctx);
};
HANDLER_TABLE[OP.GLOBAL_SET] = (interp, ctx, op) => {
  const def = ctx.mod.globals[op.imm0];
  if (!def || op.imm0 >= ctx.globals.length) {
    return interp.trap(ctx, TRAP_UNREACHABLE, `global.set OOB: ${op.imm0}`);
  }
  ensureOperandWords(ctx, valTypeWords(def.valType), op.pc);
  ctx.globals[op.imm0] = ctx.readTypedResult(def.valType);
  return advance(ctx);
};
HANDLER_TABLE[OP.MEMORY_SIZE] = (_interp, ctx) => {
  ctx.pushI32(ctx.memory.pageCount);
  return advance(ctx);
};
HANDLER_TABLE[OP.MEMORY_GROW] = (_interp, ctx) => {
  ctx.pushI32(ctx.memory.grow(popI32Checked(ctx) >>> 0));
  ctx.syncMemorySize();
  return advance(ctx);
};
HANDLER_TABLE[OP.I32_CONST] = (_interp, ctx, op) => { ctx.pushI32(op.imm0); return advance(ctx); };
HANDLER_TABLE[OP.I64_CONST] = (_interp, ctx, op) => { ctx.pushI64(op.immBig); return advance(ctx); };
HANDLER_TABLE[OP.F32_CONST] = (_interp, ctx, op) => { ctx.pushWord(op.imm0); return advance(ctx); };
HANDLER_TABLE[OP.F64_CONST] = (_interp, ctx, op) => { ctx.pushI64(op.immBig); return advance(ctx); };

// Memory loads & stores (direct table entries; float ops use raw bits to preserve NaN payloads)
const bindLoad = (
  opcode: number,
  fn: (ctx: ExecutionContext, addr: number) =>
    | ReturnType<ExecutionContext["memory"]["loadU32"]>
    | ReturnType<ExecutionContext["memory"]["loadU64"]>,
  pushFn: (ctx: ExecutionContext, v: number | bigint) => void,
): void => {
  HANDLER_TABLE[opcode] = (interp, ctx, op) => {
    const addr = (popI32Checked(ctx) >>> 0) + op.imm1;
    const r = fn(ctx, addr);
    if (!r.ok) return interp.trap(ctx, mapMemoryTrap(r.error), r.error);
    pushFn(ctx, r.value);
    return advance(ctx);
  };
};
bindLoad(OP.I32_LOAD, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI32(Number(v) | 0));
bindLoad(OP.I64_LOAD, (c, a) => c.memory.loadU64(a), (c, v) => c.pushI64(BigInt.asIntN(64, BigInt(v))));
bindLoad(OP.F32_LOAD, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushWord(Number(v)));
bindLoad(OP.F64_LOAD, (c, a) => c.memory.loadU64(a), (c, v) => c.pushI64(BigInt.asIntN(64, BigInt(v))));
bindLoad(OP.I32_LOAD8_S, (c, a) => c.memory.loadU8(a), (c, v) => c.pushI32((Number(v) << 24) >> 24));
bindLoad(OP.I32_LOAD8_U, (c, a) => c.memory.loadU8(a), (c, v) => c.pushI32(Number(v)));
bindLoad(OP.I32_LOAD16_S, (c, a) => c.memory.loadU16(a), (c, v) => c.pushI32((Number(v) << 16) >> 16));
bindLoad(OP.I32_LOAD16_U, (c, a) => c.memory.loadU16(a), (c, v) => c.pushI32(Number(v)));
bindLoad(OP.I64_LOAD8_S, (c, a) => c.memory.loadU8(a), (c, v) => c.pushI64(BigInt((Number(v) << 24) >> 24)));
bindLoad(OP.I64_LOAD8_U, (c, a) => c.memory.loadU8(a), (c, v) => c.pushI64(BigInt(Number(v))));
bindLoad(OP.I64_LOAD16_S, (c, a) => c.memory.loadU16(a), (c, v) => c.pushI64(BigInt((Number(v) << 16) >> 16)));
bindLoad(OP.I64_LOAD16_U, (c, a) => c.memory.loadU16(a), (c, v) => c.pushI64(BigInt(Number(v))));
bindLoad(OP.I64_LOAD32_U, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v) >>> 0)));
bindLoad(OP.I64_LOAD32_S, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v) | 0)));

const bindStore = (
  opcode: number,
  popVal: (ctx: ExecutionContext) => WasmValue,
  fn: (ctx: ExecutionContext, addr: number, val: WasmValue) => ReturnType<ExecutionContext["memory"]["storeU32"]>,
): void => {
  HANDLER_TABLE[opcode] = (interp, ctx, op) => {
    const val = popVal(ctx);
    const addr = (popI32Checked(ctx) >>> 0) + op.imm1;
    const r = fn(ctx, addr, val);
    if (!r.ok) return interp.trap(ctx, mapMemoryTrap(r.error), r.error);
    return advance(ctx);
  };
};
bindStore(OP.I32_STORE, popI32Checked, (c, a, v) => c.memory.storeU32(a, Number(v) >>> 0, c.caller_task_id));
bindStore(OP.I64_STORE, popI64Checked, (c, a, v) => c.memory.storeU64(a, BigInt.asUintN(64, BigInt(v))));
bindStore(OP.F32_STORE, popI32Checked, (c, a, v) => c.memory.storeU32(a, Number(v) >>> 0, c.caller_task_id));
bindStore(OP.F64_STORE, popI64Checked, (c, a, v) => c.memory.storeU64(a, BigInt.asUintN(64, BigInt(v))));
bindStore(OP.I32_STORE8, popI32Checked, (c, a, v) => c.memory.storeU8(a, Number(v) | 0));
bindStore(OP.I64_STORE8, popI64Checked, (c, a, v) => c.memory.storeU8(a, Number(BigInt.asUintN(8, BigInt(v)))));
bindStore(OP.I32_STORE16, popI32Checked, (c, a, v) => c.memory.storeU16(a, Number(v) | 0));
bindStore(OP.I64_STORE16, popI64Checked, (c, a, v) => c.memory.storeU16(a, Number(BigInt.asUintN(16, BigInt(v)))));
bindStore(OP.I64_STORE32, popI64Checked, (c, a, v) => c.memory.storeU32(a, Number(BigInt.asUintN(32, BigInt(v))), c.caller_task_id));

// Fixed 0xFC sub-opcode table ({WasmFCSubset})
const FC_HANDLER_TABLE: OpcodeHandler[] = new Array<OpcodeHandler>(12).fill((interp, ctx, op) =>
  interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported 0xFC sub-opcode: ${op.imm0}`),
);
const bindFcTrunc = (
  sub: number,
  popFn: (ctx: ExecutionContext) => WasmValue,
  pushFn: (ctx: ExecutionContext, v: WasmValue) => void,
): void => {
  FC_HANDLER_TABLE[sub] = (interp, ctx, op) => {
    const val = execFcTruncSat(op.imm0, () => popFn(ctx));
    if (val === null) return interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported 0xFC sub-opcode: ${op.imm0}`);
    pushFn(ctx, val);
    return advance(ctx);
  };
};
bindFcTrunc(FC_SUBOP.I32_TRUNC_SAT_F32_S, popI32Checked, pushI32Val);
bindFcTrunc(FC_SUBOP.I32_TRUNC_SAT_F32_U, popI32Checked, pushI32Val);
bindFcTrunc(FC_SUBOP.I32_TRUNC_SAT_F64_S, popI64Checked, pushI32Val);
bindFcTrunc(FC_SUBOP.I32_TRUNC_SAT_F64_U, popI64Checked, pushI32Val);
bindFcTrunc(FC_SUBOP.I64_TRUNC_SAT_F32_S, popI32Checked, pushI64Val);
bindFcTrunc(FC_SUBOP.I64_TRUNC_SAT_F32_U, popI32Checked, pushI64Val);
bindFcTrunc(FC_SUBOP.I64_TRUNC_SAT_F64_S, popI64Checked, pushI64Val);
bindFcTrunc(FC_SUBOP.I64_TRUNC_SAT_F64_U, popI64Checked, pushI64Val);

FC_HANDLER_TABLE[FC_SUBOP.MEMORY_COPY] = (interp, ctx) => {
  const len = popI32Checked(ctx) >>> 0;
  const src = popI32Checked(ctx) >>> 0;
  const dst = popI32Checked(ctx) >>> 0;
  const r = ctx.memory.copyMemory(dst, src, len, interp.vdmaHandler ?? undefined, ctx.caller_task_id);
  return r.ok ? advance(ctx) : interp.trap(ctx, mapMemoryTrap(r.error), r.error);
};
FC_HANDLER_TABLE[FC_SUBOP.MEMORY_FILL] = (interp, ctx) => {
  const len = popI32Checked(ctx) >>> 0;
  const val = popI32Checked(ctx);
  const dst = popI32Checked(ctx) >>> 0;
  const r = ctx.memory.fillRam(dst, val, len);
  return r.ok ? advance(ctx) : interp.trap(ctx, mapMemoryTrap(r.error), r.error);
};
HANDLER_TABLE[OP.PREFIX_FC] = (interp, ctx, op) => {
  const fn = FC_HANDLER_TABLE[op.imm0];
  return fn ? fn(interp, ctx, op) : interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported 0xFC sub-opcode: ${op.imm0}`);
};

export class WasmInterpreter {
  readonly config: SystemConfig;
  readonly hostCalls: HostCallBridge;
  readonly events: RuntimeEventSink;
  readonly plugin: ExecutionPlugin;
  vdmaHandler: VdmaHandler | null = null;
  private readonly runOneStep: (ctx: ExecutionContext) => ExecOutcome | null;

  constructor(
    config: SystemConfig,
    hostCalls: HostCallBridge,
    events: RuntimeEventSink,
    plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN,
  ) {
    this.config = config;
    this.hostCalls = hostCalls;
    this.events = events;
    this.plugin = plugin;
    // Bind step mode ONCE at construction (no per-instruction plugin/debug branch in fast path).
    this.runOneStep = plugin.beforeInstruction
      ? (ctx) => this.stepDebug(ctx, plugin.beforeInstruction!.bind(plugin))
      : (ctx) => this.stepFast(ctx);
  }

  onModuleLoaded(ctx: ExecutionContext): void {
    this.plugin.attachModule?.(ctx.mod, ctx.memory.wasmMemory);
  }

  prepareCall(ctx: ExecutionContext, funcIndex: number, args: readonly WasmValue[]): ExecOutcome | null {
    const type = getFuncType(ctx.mod, funcIndex);
    if (!type) return this.trap(ctx, TRAP_UNSUPPORTED, `Unknown function index: ${funcIndex}`);
    if (args.length !== type.params.length) {
      return this.trap(ctx, TRAP_UNSUPPORTED, `Argument count mismatch for func ${funcIndex}`);
    }
    ctx.operand_stack_pointer = ctx.operand_stack_base;
    ctx.current_operand_stack_base = ctx.operand_stack_base;
    ctx.local_stack_pointer = ctx.local_stack_base;
    ctx.current_local_base = ctx.local_stack_base;
    ctx.call_stack.length = 0;
    ctx.runtime_flags = 0;
    ctx.trap_code = TRAP_NONE;
    ctx.trap_reason = "";
    ctx.exit_code = 0;
    ctx.loop_jump_count = 0;
    ctx.loop_jump_threshold = this.config.loopBackedgeYieldThreshold;
    ctx.syncMemorySize();
    if (funcIndex < ctx.mod.importedFuncCount) {
      for (let i = 0; i < type.params.length; i += 1) {
        ctx.pushTypedValue(type.params[i]!, args[i]!);
      }
      return this.invokeFunction(ctx, funcIndex) ?? { kind: "returned", values: [] };
    }
    return this.enterFunction(ctx, funcIndex, args, true);
  }

  prepareExportCall(ctx: ExecutionContext, exportName: string, args: readonly WasmValue[]): ExecOutcome | null {
    const fnIdx = findExportedFunc(ctx.mod, exportName);
    if (fnIdx === null) return this.trap(ctx, TRAP_UNSUPPORTED, `Exported function not found: ${exportName}`);
    return this.prepareCall(ctx, fnIdx, args);
  }

  run(ctx: ExecutionContext, maxSteps = 1_000_000): ExecOutcome {
    if (ctx.isHalted) return this.haltedOutcome(ctx);
    ctx.runtime_flags &= ~(FLAG_YIELD | FLAG_PAUSE);
    ctx.loop_jump_count = 0;
    for (let i = 0; i < maxSteps; i += 1) {
      const res = this.stepOne(ctx);
      if (res !== null) return res;
    }
    ctx.runtime_flags |= FLAG_YIELD;
    return { kind: "yield", pc: ctx.ip };
  }

  stepOne(ctx: ExecutionContext): ExecOutcome | null {
    if (ctx.isHalted) return this.haltedOutcome(ctx);
    return this.runOneStep(ctx);
  }

  private stepDebug(ctx: ExecutionContext, beforeFn: (ctx: ExecutionContext) => PluginAction): ExecOutcome | null {
    const pluginAction = beforeFn(ctx);
    if (pluginAction.kind === "pause") {
      ctx.runtime_flags |= FLAG_PAUSE;
      return { kind: "pause", pc: ctx.ip, reason: pluginAction.reason };
    }
    if (pluginAction.kind === "handled") {
      this.applyHandled(ctx, pluginAction);
      return null;
    }
    return this.stepFast(ctx);
  }

  private stepFast(ctx: ExecutionContext): ExecOutcome | null {
    const op = ctx.currentFuncBody.ops[ctx.rel];
    if (!op) return this.trap(ctx, TRAP_UNREACHABLE, `Instruction fetch OOB at pc ${ctx.ip}`);
    ctx.ip = op.pc;

    try {
      return HANDLER_TABLE[op.opcode]!(this, ctx, op);
    } catch (e) {
      return this.trap(ctx, TRAP_HOST, e instanceof Error ? e.message : String(e));
    }
  }

  private applyPluginBoundary(ctx: ExecutionContext, act: PluginAction): ExecOutcome | null {
    if (act.kind === "continue") return null;
    if (act.kind === "pause") {
      ctx.runtime_flags |= FLAG_PAUSE;
      return { kind: "pause", pc: ctx.ip, reason: act.reason };
    }
    if (act.kind === "yield") {
      this.applyHandled(ctx, {
        kind: "handled",
        nextPc: act.nextPc,
        nextRel: act.nextRel,
        nextBlockIndex: act.nextBlockIndex,
      });
      ctx.runtime_flags |= FLAG_YIELD;
      this.events.emit({ kind: "yield", pc: ctx.ip });
      return { kind: "yield", pc: ctx.ip };
    }
    if (act.kind === "trap") {
      ctx.ip = act.pc;
      return this.trap(ctx, act.trapCode, act.reason);
    }
    const prevBlock = ctx.current_block;
    this.applyHandled(ctx, act);
    // When a trace exits into a DIFFERENT BasicBlock that is still uncompiled (0xFF),
    // observe it so cold-successor blocks (e.g. then/else arms of a 2-exit trace) promote and link.
    // Never re-enter when staying in the same block (exitKind = 2 pending terminator).
    if (
      act.nextBlockIndex !== undefined &&
      act.nextBlockIndex !== BLOCK_INDEX_NONE &&
      (!prevBlock || act.nextBlockIndex !== prevBlock.blockIndex)
    ) {
      const nextBlock = ctx.current_module_blocks[act.nextBlockIndex];
      if (nextBlock && nextBlock.jitCacheReference === JIT_REF_OBSERVED && this.plugin.onObserveBlock) {
        const obs = this.plugin.onObserveBlock(ctx, nextBlock);
        if (obs.kind !== "continue") {
          return this.applyPluginBoundary(ctx, obs);
        }
      }
    }
    return null;
  }

  private applyHandled(ctx: ExecutionContext, act: Extract<PluginAction, { readonly kind: "handled" }>): void {
    if (act.nextBlockIndex !== undefined && act.nextBlockIndex !== BLOCK_INDEX_NONE) {
      ctx.syncToBlock(act.nextBlockIndex, act.nextPc, act.nextRel);
    } else if (act.nextRel !== undefined) {
      ctx.ip = act.nextPc;
      ctx.rel = act.nextRel;
    } else {
      ctx.syncRelFromIp(act.nextPc);
    }
  }

  dispatchBlockRef(ctx: ExecutionContext, block: BasicBlock): ExecOutcome | null {
    const ref = block.jitCacheReference;
    if (ref === JIT_REF_UNOBSERVED) return null;
    const act =
      ref < JIT_REF_UNOBSERVED && this.plugin.onEnterTrace
        ? this.plugin.onEnterTrace(ctx, ref)
        : this.plugin.onObserveBlock
          ? this.plugin.onObserveBlock(ctx, block)
          : null;
    return act && act.kind !== "continue" ? this.applyPluginBoundary(ctx, act) : null;
  }

  applyBranch(ctx: ExecutionContext, edge: BranchEdge, sourcePc: number): ExecOutcome | null {
    const rw = edge.resultWords;
    if (ctx.operand_stack_pointer - rw < ctx.current_operand_stack_base) {
      return this.trap(ctx, TRAP_UNREACHABLE, `Stack underflow at branch pc ${sourcePc}`);
    }
    const targetSp = ctx.current_operand_stack_base + edge.stackBaseWords;
    if (rw > 0) {
      const srcStart = ctx.operand_stack_pointer - rw;
      if (targetSp !== srcStart) {
        ctx.operandStackWords.copyWithin(targetSp, srcStart, ctx.operand_stack_pointer);
      }
    }
    ctx.operand_stack_pointer = targetSp + rw;

    if (edge.isLoop) {
      ctx.rel = edge.targetRel;
      ctx.ip = edge.targetPc;
      const loopPc = edge.targetPc - 2; // LOOP opcode head
      const loopBlockIndex = edge.targetBlockIndex;
      const loopBlock =
        loopBlockIndex !== BLOCK_INDEX_NONE ? ctx.current_module_blocks[loopBlockIndex] : undefined;
      if (loopBlock) {
        ctx.current_block = loopBlock;
        this.events.emit({ kind: "loop_backedge", pc: loopPc });
        // jit_abi.md §4: read 1-byte jit_cache_reference at block transition ONLY.
        // 0xFE (UNOBSERVED) skips JIT completely; 0xFF observes; 0..0xFD enters trace directly.
        const ref = loopBlock.jitCacheReference;
        if (ref !== JIT_REF_UNOBSERVED) {
          const act =
            ref < JIT_REF_UNOBSERVED && this.plugin.onEnterTrace
              ? this.plugin.onEnterTrace(ctx, ref)
              : this.plugin.onObserveBlock
                ? this.plugin.onObserveBlock(ctx, loopBlock)
                : this.plugin.onLoopBackedge(ctx, loopBlockIndex, loopPc);
          if (act.kind !== "continue") {
            return this.applyPluginBoundary(ctx, act);
          }
        }
      } else {
        this.events.emit({ kind: "loop_backedge", pc: loopPc });
      }
      // {ADR_LoopBackedgeYield}: cooperate with COOS at bounded backedge intervals.
      ctx.loop_jump_count += 1;
      if (ctx.loop_jump_count >= ctx.loop_jump_threshold) {
        ctx.loop_jump_count = 0;
        ctx.runtime_flags |= FLAG_YIELD;
        this.events.emit({ kind: "yield", pc: ctx.ip });
        return { kind: "yield", pc: ctx.ip };
      }
      return null;
    }
    if (edge.isFuncReturn) return this.leaveFunction(ctx);
    if (edge.targetRel < 0) {
      return this.trap(ctx, TRAP_UNREACHABLE, `Unresolved branch edge at pc ${sourcePc}`);
    }
    ctx.rel = edge.targetRel;
    ctx.ip = edge.targetPc;
    if (edge.targetBlockIndex !== BLOCK_INDEX_NONE) {
      const nextBlock = ctx.current_module_blocks[edge.targetBlockIndex];
      if (nextBlock) {
        ctx.current_block = nextBlock;
        return this.dispatchBlockRef(ctx, nextBlock);
      }
    }
    return null;
  }

  invokeFunction(ctx: ExecutionContext, funcIndex: number): ExecOutcome | null {
    const type = getFuncType(ctx.mod, funcIndex);
    if (!type) return this.trap(ctx, TRAP_UNSUPPORTED, `Unknown function index: ${funcIndex}`);

    if (funcIndex < ctx.mod.importedFuncCount) {
      const args: WasmValue[] = new Array<WasmValue>(type.params.length);
      for (let i = type.params.length - 1; i >= 0; i -= 1) {
        const vt = type.params[i]!;
        ensureOperandWords(ctx, valTypeWords(vt), ctx.ip);
        args[i] = ctx.readTypedResult(vt);
      }
      const imp = ctx.mod.funcImports[funcIndex];
      if (!imp) return this.trap(ctx, TRAP_UNSUPPORTED, `Import metadata missing for func ${funcIndex}`);
      const res = this.hostCalls.invoke(
        decodeRomName(ctx.mod, imp.moduleOffset, imp.moduleLength),
        decodeRomName(ctx.mod, imp.nameOffset, imp.nameLength),
        args,
        ctx.memory,
      );
      if (!res.ok) return this.trap(ctx, TRAP_HOST, res.error);
      if (res.value.kind === "trap") return this.trap(ctx, TRAP_HOST, res.value.message);
      if (res.value.kind === "exit") {
        ctx.runtime_flags |= FLAG_EXIT;
        ctx.exit_code = res.value.code;
        this.events.emit({ kind: "exit", code: res.value.code });
        return { kind: "exit", code: res.value.code };
      }
      if (type.results.length > 0) {
        const rt = type.results[0]!;
        ctx.pushTypedValue(rt, rt === VALTYPE_I64 ? BigInt(res.value.value) : res.value.value | 0);
      }
      return null;
    }
    return this.enterFunction(ctx, funcIndex, null, false);
  }

  private enterFunction(
    ctx: ExecutionContext,
    funcIndex: number,
    rootArgs: readonly WasmValue[] | null,
    isRoot: boolean,
  ): ExecOutcome | null {
    const body = ctx.current_module_functions[funcIndex - ctx.mod.importedFuncCount];
    const type = getFuncType(ctx.mod, funcIndex);
    if (!body || !type) return this.trap(ctx, TRAP_UNSUPPORTED, `Missing function body for ${funcIndex}`);

    const paramWords = type.params.reduce((acc, vt) => acc + valTypeWords(vt), 0);
    const nextLocalBase = isRoot ? ctx.local_stack_base : ctx.local_stack_pointer;
    const nextLocalPtr = nextLocalBase + body.localSlotCount;
    const nextOpBase = isRoot ? ctx.operand_stack_base : ctx.operand_stack_pointer - paramWords;

    // Single entry-point capacity checks BEFORE mutating any state (interpreter.md §2).
    if (!isRoot && ctx.call_stack.length >= ctx.call_stack_limit) {
      return this.trap(ctx, TRAP_CALL_STACK, "call stack exhausted");
    }
    if (!isRoot && nextOpBase < ctx.current_operand_stack_base) {
      return this.trap(ctx, TRAP_UNREACHABLE, `Stack underflow calling func ${funcIndex}`);
    }
    if (nextLocalPtr > ctx.local_stack_limit) {
      return this.trap(ctx, TRAP_LOCAL_STACK_CAPACITY, "LOCAL_STACK_CAPACITY");
    }
    if (nextOpBase + body.maxOperandWords > ctx.operand_stack_limit) {
      return this.trap(ctx, TRAP_OPERAND_STACK_CAPACITY, "OPERAND_STACK_CAPACITY");
    }

    if (!isRoot) {
      ctx.call_stack.push({
        function_view: ctx.currentFuncBody,
        local_base: ctx.current_local_base,
        operand_stack_base: ctx.current_operand_stack_base,
        return_ip: ctx.ip,
        return_rel: ctx.rel,
        return_block: ctx.current_block,
      });
    }

    // Zero-init callee local frame in contiguous untagged Uint32Array
    ctx.localStackWords.fill(0, nextLocalBase, nextLocalPtr);
    if (isRoot && rootArgs) {
      ctx.current_local_base = nextLocalBase;
      ctx.func_index = funcIndex;
      for (let i = 0; i < rootArgs.length; i += 1) {
        ctx.writeLocalValue(i, rootArgs[i]!);
      }
    } else {
      // Raw word copy from contiguous caller operand stack top into callee local frame
      for (let w = 0; w < paramWords; w += 1) {
        ctx.localStackWords[nextLocalBase + w] = ctx.operandStackWords[nextOpBase + w] ?? 0;
      }
    }

    ctx.local_stack_pointer = nextLocalPtr;
    ctx.current_local_base = nextLocalBase;
    ctx.operand_stack_pointer = nextOpBase;
    ctx.current_operand_stack_base = nextOpBase;
    ctx.func_index = funcIndex;
    ctx.current_code_size = body.endPc - body.startPc;
    ctx.rel = 0;
    ctx.ip = body.ops[0]?.pc ?? body.endPc;
    const entryBlock = ctx.current_module_blocks[body.entryBlockIndex] ?? null;
    ctx.current_block = entryBlock;
    this.events.emit({ kind: "func_call", funcIndex });
    // Direct block-entry JIT check (jit_abi.md §4): 1-byte ref, no per-instruction hook!
    if (entryBlock) {
      return this.dispatchBlockRef(ctx, entryBlock);
    }
    return null;
  }

  leaveFunction(ctx: ExecutionContext): ExecOutcome | null {
    const type = getFuncType(ctx.mod, ctx.func_index);
    const results = type?.results ?? [];
    const resultWords = results.reduce((acc, vt) => acc + valTypeWords(vt), 0);

    if (ctx.call_stack.length === 0) {
      ctx.lastRootResultBase = ctx.operand_stack_pointer - resultWords;
      const values: WasmValue[] = new Array<WasmValue>(results.length);
      for (let i = results.length - 1; i >= 0; i -= 1) {
        values[i] = ctx.readTypedResult(results[i]!);
      }
      ctx.runtime_flags |= FLAG_RETURNED;
      ctx.operand_stack_pointer = ctx.operand_stack_base;
      ctx.local_stack_pointer = ctx.local_stack_base;
      return { kind: "returned", values };
    }

    const srcStart = ctx.operand_stack_pointer - resultWords;
    const caller = ctx.call_stack.pop()!;
    ctx.local_stack_pointer = ctx.current_local_base;
    ctx.current_local_base = caller.local_base;
    const dstStart = ctx.current_operand_stack_base;
    ctx.current_operand_stack_base = caller.operand_stack_base;
    if (resultWords > 0 && dstStart !== srcStart) {
      ctx.operandStackWords.copyWithin(dstStart, srcStart, srcStart + resultWords);
    }
    ctx.operand_stack_pointer = dstStart + resultWords;
    ctx.func_index = caller.function_view.funcIndex;
    ctx.current_code_size = caller.function_view.endPc - caller.function_view.startPc;
    ctx.ip = caller.return_ip;
    ctx.rel = caller.return_rel;
    ctx.current_block = caller.return_block;
    return null;
  }

  trap(ctx: ExecutionContext, trapCode: TrapCode, reason: string): ExecOutcome {
    ctx.runtime_flags |= FLAG_TRAP;
    ctx.trap_code = trapCode;
    ctx.trap_reason = reason;
    this.events.emit({ kind: "trap", pc: ctx.ip, reason });
    this.plugin.onTrap(ctx, trapCode, reason);
    return { kind: "trap", pc: ctx.ip, trapCode, reason };
  }

  private haltedOutcome(ctx: ExecutionContext): ExecOutcome {
    if ((ctx.runtime_flags & FLAG_TRAP) !== 0) {
      return { kind: "trap", pc: ctx.ip, trapCode: ctx.trap_code, reason: ctx.trap_reason };
    }
    if ((ctx.runtime_flags & FLAG_EXIT) !== 0) {
      return { kind: "exit", code: ctx.exit_code };
    }
    return { kind: "returned", values: [] };
  }
}
