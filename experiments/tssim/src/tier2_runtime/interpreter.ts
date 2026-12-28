import assert from "node:assert/strict";
import { VIRQ_RET_REJECT } from "./virq.ts";
import { LOG_LEVEL_ERROR, type LoggerPort } from "./logging.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import type { RecoveryStrategy } from "../tier1_core/types.ts";
import {
  ExecutionContext,
  FLAG_BACKEDGE_PENDING,
  FLAG_EXIT,
  FLAG_HOST_RETURN_PENDING,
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
  TRAP_OOB_ACCESS,
  TRAP_OPERAND_STACK_CAPACITY,
  TRAP_OWNER_MISMATCH,
  TRAP_UNREACHABLE,
  TRAP_UNSUPPORTED,
  YIELD_REASON,
  type CallFrame,
  type ExecOutcome,
  type TrapCode,
  type WasmValue,
  type YieldReason,
} from "./execution_context.ts";
import { execFcTruncSatOnWordStack, execNumericOnWordStack } from "./numeric_ops.ts";
import {
  EVENT_KIND_FUNCTION_ENTER,
  EVENT_KIND_FUNCTION_EXIT,
  EVENT_EXIT_REPLACED,
  EVENT_KIND_HOST_CALL_ENTER,
  EVENT_KIND_HOST_CALL_EXIT,
  EVENT_KIND_TRAP,
  type RuntimeEventSink,
} from "./observability.ts";
import {
  BLOCK_INDEX_NONE,
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  NOOP_EXECUTION_PLUGIN,
  type ExecutionPlugin,
  type PluginAction,
} from "./plugin.ts";
import type { HostCallBridge } from "./syscall.ts";
import type { MemoryTrap } from "./vmmio.ts";
import {
  readAnnI32,
  readAnnI64,
  readAnnU16,
  readAnnU32,
  readRomF32Bits,
  readRomF64Bits,
} from "./wasm/annotation_codec.ts";
import { decodeRomName, findExportedFunc, getFuncType, valTypeWords, type BasicBlock, type FuncType } from "./wasm/module.ts";
import { FC_SUBOP, NUMERIC_STACK_EFFECT, OP, OP_ATTR_TRAP, OPCODE_ATTR_TABLE, VALTYPE_I64, type ValType } from "./wasm/opcodes.ts";
import { evalRpnExpression, type RpnEvalHooks, type RpnMemoryContext } from "./wasm/rpn_annotations.ts";

export { ExecutionContext, type CallFrame, type ExecOutcome };

// Capture the leaf before forwarding through any number of importing modules.
function yieldAt(ctx: ExecutionContext, reason: YieldReason): ExecOutcome {
  return { kind: "yield", moduleId: ctx.mod.moduleId, pc: ctx.ip, reason };
}

// TEST-INTP-99: both engines have committed the edge. Defer only the
// target dispatch, since its cache reference may change during suspension.
function yieldBackedge(ctx: ExecutionContext): ExecOutcome {
  ctx.runtime_flags |= FLAG_YIELD | FLAG_BACKEDGE_PENDING;
  return yieldAt(ctx, YIELD_REASON.backedge);
}

function activeLeaf(ctx: ExecutionContext): ExecutionContext {
  while (ctx.suspendedChild) ctx = ctx.suspendedChild;
  return ctx;
}

/**
 * Threaded 256-slot opcode handler table ({ThreadedInterpreter}, interpreter.md,
 * interpreter_annotations.md, rpn_expression.md Plan B):
 * - Dispatches opcode directly from ROM (`mod.bytes[codeSectionOffset + ip]`).
 * - Reads derived metadata from ONE flat 8-bit `annotationPool` via strictly monotonic
 *   byte cursor `ctx.rel` (zero `AnnotatedOp[]`, zero `rpnOffset`, zero separate `rpnPool`).
 * - Zero heap allocation on numeric ops / inline RPN (`execNumericOnWordStack`).
 */
type OpcodeHandler = (interp: WasmInterpreter, ctx: ExecutionContext, opcode: number) => ExecOutcome | null;

const WORD_SP_REF = { sp: 0 };

function memoryLogId(error: MemoryTrap): number | undefined {
  if (error === "unregistered_page") return 0x030b;
  if (error === "access_violation" || error === "owner_mismatch") return 0x030c;
  if (error === "oob_access") return 0x030d;
  return undefined;
}

// Simulator trap codes are shared with the JIT and differ from the dictionary IDs.
function trapLogId(code: TrapCode): number | undefined {
  switch (code) {
    case TRAP_LOCAL_STACK_CAPACITY: return 0x0301;
    case TRAP_CALL_STACK: return 0x0303;
    case TRAP_OPERAND_STACK_CAPACITY: return 0x0304;
    case TRAP_INDIRECT_TYPE: return 0x0308;
    case TRAP_DIV_ZERO: return 0x030f;
    case TRAP_INT_OVERFLOW: return 0x0310;
    default: return undefined;
  }
}

function mapMemoryTrap(trap: MemoryTrap): TrapCode {
  return trap === "owner_mismatch" ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS;
}

function mapNumericTrapCode(rc: number): TrapCode {
  if (rc === 1) return TRAP_DIV_ZERO;
  return rc === 2 ? TRAP_INT_OVERFLOW : TRAP_UNSUPPORTED;
}

function mapNumericTrapReason(rc: number): string {
  if (rc === 1) return "integer divide by zero";
  return rc === 2 ? "integer overflow" : "invalid conversion to integer";
}

function typesEqual(a: FuncType, b: FuncType): boolean {
  return (
    a.params.length === b.params.length &&
    a.results.length === b.results.length &&
    a.params.every((p, i) => p === b.params[i]) &&
    a.results.every((r, i) => r === b.results[i])
  );
}

function wordCount(types: readonly ValType[]): number {
  return types.reduce((n, t) => n + valTypeWords(t), 0);
}

// TEST-INTP-27/96: call, call_indirect and br_if all end a block with a
// five-byte annotation, even after RPN remapping.
function sequentialBlock(ctx: ExecutionContext, blockIndex: number, width: number): BasicBlock {
  const block = ctx.current_module_blocks[blockIndex];
  assert.ok(block && block.funcIndex === ctx.func_index, "Invalid sequential block");
  assert.equal(block.headPc, ctx.ip + width);
  assert.equal(block.entryRel, ctx.rel + 5);
  return block;
}

function callReturnBlock(ctx: ExecutionContext): BasicBlock {
  const p = ctx.currentFuncBody.annotationPool;
  return sequentialBlock(ctx, readAnnU16(p, ctx.rel + 3), p[ctx.rel]!);
}

function restoreBlockCursor(ctx: ExecutionContext, block: BasicBlock): void {
  ctx.ip = block.headPc;
  ctx.rel = block.entryRel;
  ctx.current_block = block;
}

// TEST-INTP-10: consume the shared suffix only after the final target accepts
// entry. Re-exports share this base up to the first caller with a body.
function commitModuleArguments(ctx: ExecutionContext): void {
  let caller = ctx.moduleCaller;
  while (caller) {
    caller.operand_stack_pointer = ctx.operand_stack_base;
    if (caller.func_index >= caller.mod.importedFuncCount) {
      restoreBlockCursor(caller, callReturnBlock(caller));
      break;
    }
    caller = caller.moduleCaller;
  }
}

function ensureOperandWords(ctx: ExecutionContext, words: number, pc: number): void {
  if (ctx.operand_stack_pointer - words < ctx.current_operand_stack_base) {
    throw new Error(`Stack underflow at pc ${pc}`);
  }
}

const popI32Checked = (ctx: ExecutionContext): number => {
  ensureOperandWords(ctx, 1, ctx.ip);
  return ctx.popI32();
};
const popI64Checked = (ctx: ExecutionContext): bigint => {
  ensureOperandWords(ctx, 2, ctx.ip);
  return ctx.popI64();
};

const RPN_MEM_CTX: RpnMemoryContext = { memory: null, hasMemory: false, callerTaskId: undefined };

const runInlineRpn = (
  interp: WasmInterpreter,
  ctx: ExecutionContext,
  pool: Uint8Array,
  startRel: number,
  rollbackSp: number,
): ExecOutcome | null => {
  const headIp = ctx.ip;
  RPN_MEM_CTX.memory = ctx.memory;
  RPN_MEM_CTX.hasMemory = ctx.mod.hasMemory;
  RPN_MEM_CTX.callerTaskId = ctx.caller_task_id;
  const res = evalRpnExpression(
    pool,
    startRel,
    ctx.localStackWords,
    ctx.current_local_base,
    ctx.operandStackWords,
    ctx.operand_stack_pointer,
    rollbackSp,
    interp.rpnHooks,
    RPN_MEM_CTX,
  );
  ctx.operand_stack_pointer = res.sp;
  if (res.trap !== 0) {
    ctx.ip = headIp + res.ipDelta;
    if (res.trap === 6) {
      return interp.trap(ctx, TRAP_OOB_ACCESS, "memory access without declared memory", 0x030e, res.trapAddr);
    }
    if (res.trap === 4 || res.trap === 5) {
      const memErr = res.trapMemErr ?? (res.trap === 5 ? "owner_mismatch" : "oob_access");
      return interp.trap(ctx, mapMemoryTrap(memErr), memErr, memoryLogId(memErr), res.trapAddr);
    }
    return interp.trap(ctx, mapNumericTrapCode(res.trap), mapNumericTrapReason(res.trap), res.trap === 3 ? 0x0311 : undefined);
  }
  ctx.rel = res.nextRel;
  ctx.ip = headIp + res.codeBytes;
  return null;
};

const execNumericPlain = (interp: WasmInterpreter, ctx: ExecutionContext, opcode: number): ExecOutcome | null => {
  WORD_SP_REF.sp = ctx.operand_stack_pointer;
  const rc = execNumericOnWordStack(opcode, ctx.operandStackWords, WORD_SP_REF);
  ctx.operand_stack_pointer = WORD_SP_REF.sp;
  if (rc !== 0) return interp.trap(ctx, mapNumericTrapCode(rc), mapNumericTrapReason(rc), rc === 3 ? 0x0311 : undefined);
  ctx.ip += 1;
  return null;
};

const handleUnsupported: OpcodeHandler = (interp, ctx, opcode) =>
  interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported opcode: 0x${opcode.toString(16)} at pc ${ctx.ip}`);

const HANDLER_TABLE: OpcodeHandler[] = new Array<OpcodeHandler>(256).fill(handleUnsupported);

for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
  if (NUMERIC_STACK_EFFECT[op] !== 0xff) {
    HANDLER_TABLE[op] = execNumericPlain;
  }
}

// Control flow (zero controlStack; reads inline byte annotations monotonically)
HANDLER_TABLE[OP.UNREACHABLE] = (interp, ctx) => interp.trap(ctx, TRAP_UNREACHABLE, "unreachable", 0x0309);
HANDLER_TABLE[OP.NOP] = (_interp, ctx) => { ctx.ip += 1; return null; };
HANDLER_TABLE[OP.BLOCK] = (_interp, ctx) => {
  const width = ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.LOOP] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  assert.equal(ctx.current_block?.blockIndex, readAnnU16(p, ctx.rel + 1));
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.IF] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const thenIdx = readAnnU16(p, ctx.rel + 1);
  const elseIdx = readAnnU16(p, ctx.rel + 3);
  if (popI32Checked(ctx) !== 0) {
    ctx.rel += 5;
    ctx.ip += width;
    return interp.enterBlockIndex(ctx, thenIdx);
  }
  return interp.jumpToBlockIndex(ctx, elseIdx);
};
HANDLER_TABLE[OP.ELSE] = (interp, ctx) => {
  const contIdx = readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel);
  return interp.jumpToBlockIndex(ctx, contIdx);
};
HANDLER_TABLE[OP.END] = (interp, ctx) => {
  if (ctx.ip === ctx.currentFuncBody.endPc - 1) return interp.leaveFunction(ctx);
  const contIdx = readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel);
  ctx.rel += 2;
  ctx.ip += 1;
  return interp.enterBlockIndex(ctx, contIdx);
};
HANDLER_TABLE[OP.BR] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const srcPc = ctx.ip;
  return interp.applyBranchRecord(ctx, p, ctx.rel + 1, srcPc);
};
HANDLER_TABLE[OP.BR_IF] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  if (popI32Checked(ctx) !== 0) return interp.applyBranchRecord(ctx, p, ctx.rel + 1, ctx.ip);
  assert.ok(ctx.current_block);
  const next = sequentialBlock(ctx, ctx.current_block.nextBlockIndex, p[ctx.rel]!);
  restoreBlockCursor(ctx, next);
  return interp.dispatchBlockRef(ctx, next);
};
HANDLER_TABLE[OP.BR_TABLE] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const labelCount = readAnnU16(p, ctx.rel + 1);
  const rawIdx = popI32Checked(ctx) >>> 0;
  const clamped = rawIdx < labelCount ? rawIdx : labelCount;
  return interp.applyBranchRecord(ctx, p, ctx.rel + 3 + clamped * 4, ctx.ip);
};
HANDLER_TABLE[OP.RETURN] = (interp, ctx) => interp.leaveFunction(ctx);
HANDLER_TABLE[OP.CALL] = (interp, ctx) =>
  interp.invokeFunction(ctx, readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel + 1));

HANDLER_TABLE[OP.CALL_INDIRECT] = (interp, ctx) => {
  ensureOperandWords(ctx, 1, ctx.ip);
  const elemIdx = ctx.operandStackWords[ctx.operand_stack_pointer - 1]!;
  if (elemIdx >= ctx.table.length) return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "undefined element", 0x0306, elemIdx);
  const entry = ctx.tableEntry(elemIdx);
  if (entry === null) return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "uninitialized element", 0x0307, elemIdx);
  const typeIdx = readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel + 1);
  const expected = ctx.mod.types[typeIdx];
  const targetMod = typeof entry === "number" ? ctx.mod : entry.mod;
  const targetIdx = typeof entry === "number" ? entry : entry.funcIndex;
  const actual = getFuncType(targetMod, targetIdx);
  if (!expected || !actual || !typesEqual(expected, actual)) {
    return interp.trap(ctx, TRAP_INDIRECT_TYPE, "indirect call type mismatch");
  }
  if (typeof entry === "number" || (entry.mod === ctx.mod && entry.memory === ctx.memory && entry.globals === ctx.globals)) {
    return interp.invokeFunction(ctx, targetIdx, false, ctx.ip, 1);
  }
  return interp.invokeBoundFunction(ctx, entry, expected, 1);
};

// Stack / locals / globals / consts / memory size+grow
HANDLER_TABLE[OP.DROP] = (_interp, ctx) => {
  const words = ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  ensureOperandWords(ctx, words, ctx.ip);
  ctx.operand_stack_pointer -= words;
  ctx.ip += 1;
  return null;
};
HANDLER_TABLE[OP.SELECT] = (_interp, ctx) => {
  const c = popI32Checked(ctx);
  const w = ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  ensureOperandWords(ctx, w * 2, ctx.ip);
  const sp2 = ctx.operand_stack_pointer - w;
  const sp1 = sp2 - w;
  if (c === 0) {
    for (let i = 0; i < w; i += 1) ctx.operandStackWords[sp1 + i] = ctx.operandStackWords[sp2 + i] ?? 0;
  }
  ctx.operand_stack_pointer = sp2;
  ctx.ip += 1;
  return null;
};

const pushLocalWords = (ctx: ExecutionContext, wordOff: number, isW2: boolean): void => {
  const base = ctx.current_local_base + wordOff;
  ctx.operandStackWords[ctx.operand_stack_pointer++] = ctx.localStackWords[base] ?? 0;
  if (isW2) ctx.operandStackWords[ctx.operand_stack_pointer++] = ctx.localStackWords[base + 1] ?? 0;
};

const handleLocalGetPlain: OpcodeHandler = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const packed = readAnnU16(p, ctx.rel + 1);
  pushLocalWords(ctx, packed & 0x3fff, (packed & 0x8000) !== 0);
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.LOCAL_GET] = handleLocalGetPlain;

HANDLER_TABLE[OP.LOCAL_SET] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const packed = readAnnU16(p, ctx.rel + 1);
  const isW2 = (packed & 0x8000) !== 0;
  const words = isW2 ? 2 : 1;
  ensureOperandWords(ctx, words, ctx.ip);
  ctx.operand_stack_pointer -= words;
  const base = ctx.current_local_base + (packed & 0x3fff);
  ctx.localStackWords[base] = ctx.operandStackWords[ctx.operand_stack_pointer] ?? 0;
  if (isW2) ctx.localStackWords[base + 1] = ctx.operandStackWords[ctx.operand_stack_pointer + 1] ?? 0;
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.LOCAL_TEE] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const packed = readAnnU16(p, ctx.rel + 1);
  const isW2 = (packed & 0x8000) !== 0;
  const words = isW2 ? 2 : 1;
  ensureOperandWords(ctx, words, ctx.ip);
  const src = ctx.operand_stack_pointer - words;
  const base = ctx.current_local_base + (packed & 0x3fff);
  ctx.localStackWords[base] = ctx.operandStackWords[src] ?? 0;
  if (isW2) ctx.localStackWords[base + 1] = ctx.operandStackWords[src + 1] ?? 0;
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.GLOBAL_GET] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const idx = readAnnU16(p, ctx.rel + 1);
  const def = ctx.mod.globals[idx];
  const v = ctx.globals[idx];
  if (!def || v === undefined) return interp.trap(ctx, TRAP_UNREACHABLE, `global.get OOB: ${idx}`);
  if (typeof v === "bigint") ctx.pushI64(v);
  else ctx.pushWord(v);
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.GLOBAL_SET] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  const idx = readAnnU16(p, ctx.rel + 1);
  const def = ctx.mod.globals[idx];
  if (!def || idx >= ctx.globals.length) return interp.trap(ctx, TRAP_UNREACHABLE, `global.set OOB: ${idx}`);
  ensureOperandWords(ctx, valTypeWords(def.valType), ctx.ip);
  ctx.globals[idx] = valTypeWords(def.valType) === 2 ? ctx.popI64() : ctx.popWord();
  ctx.rel += 3;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.MEMORY_SIZE] = (_interp, ctx) => { ctx.pushI32(ctx.memory.pageCount); ctx.ip += 2; return null; };
HANDLER_TABLE[OP.MEMORY_GROW] = (_interp, ctx) => {
  ctx.pushI32(ctx.memory.grow(popI32Checked(ctx) >>> 0));
  ctx.syncMemorySize();
  ctx.ip += 2;
  return null;
};

HANDLER_TABLE[OP.I32_CONST] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  ctx.pushI32(readAnnI32(p, ctx.rel + 1));
  ctx.rel += 5;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.I64_CONST] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const width = p[ctx.rel]!;
  ctx.pushI64(readAnnI64(p, ctx.rel + 1));
  ctx.rel += 9;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.F32_CONST] = (_interp, ctx) => {
  ctx.pushWord(readRomF32Bits(ctx.mod.bytes, ctx.mod.codeSectionOffset, ctx.ip));
  ctx.ip += 5;
  return null;
};
HANDLER_TABLE[OP.F64_CONST] = (_interp, ctx) => {
  ctx.pushI64(readRomF64Bits(ctx.mod.bytes, ctx.mod.codeSectionOffset, ctx.ip));
  ctx.ip += 9;
  return null;
};

const bindLoad = (
  opcode: number,
  fn: (ctx: ExecutionContext, addr: number) =>
    | ReturnType<ExecutionContext["memory"]["loadU32"]>
    | ReturnType<ExecutionContext["memory"]["loadU64"]>,
  pushFn: (ctx: ExecutionContext, v: number | bigint) => void,
): void => {
  HANDLER_TABLE[opcode] = (interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const width = p[ctx.rel]!;
    const addr = (popI32Checked(ctx) >>> 0) + readAnnU32(p, ctx.rel + 1);
    if ((addr & 0x8000_0000) === 0 && !ctx.mod.hasMemory) {
      return interp.trap(ctx, TRAP_OOB_ACCESS, "memory access without declared memory", 0x030e, addr);
    }
    const r = fn(ctx, addr);
    if (!r.ok) return interp.trap(ctx, mapMemoryTrap(r.error), r.error, memoryLogId(r.error), addr);
    pushFn(ctx, r.value);
    ctx.rel += 5;
    ctx.ip += width;
    return null;
  };
};
bindLoad(OP.I32_LOAD, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI32(Number(v) | 0));
bindLoad(OP.I64_LOAD, (c, a) => c.memory.loadU64(a, c.caller_task_id), (c, v) => c.pushI64(BigInt.asIntN(64, BigInt(v))));
bindLoad(OP.F32_LOAD, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushWord(Number(v)));
bindLoad(OP.F64_LOAD, (c, a) => c.memory.loadU64(a, c.caller_task_id), (c, v) => c.pushI64(BigInt.asIntN(64, BigInt(v))));
bindLoad(OP.I32_LOAD8_S, (c, a) => c.memory.loadU8(a, c.caller_task_id), (c, v) => c.pushI32((Number(v) << 24) >> 24));
bindLoad(OP.I32_LOAD8_U, (c, a) => c.memory.loadU8(a, c.caller_task_id), (c, v) => c.pushI32(Number(v)));
bindLoad(OP.I32_LOAD16_S, (c, a) => c.memory.loadU16(a, c.caller_task_id), (c, v) => c.pushI32((Number(v) << 16) >> 16));
bindLoad(OP.I32_LOAD16_U, (c, a) => c.memory.loadU16(a, c.caller_task_id), (c, v) => c.pushI32(Number(v)));
bindLoad(OP.I64_LOAD8_S, (c, a) => c.memory.loadU8(a, c.caller_task_id), (c, v) => c.pushI64(BigInt((Number(v) << 24) >> 24)));
bindLoad(OP.I64_LOAD8_U, (c, a) => c.memory.loadU8(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v))));
bindLoad(OP.I64_LOAD16_S, (c, a) => c.memory.loadU16(a, c.caller_task_id), (c, v) => c.pushI64(BigInt((Number(v) << 16) >> 16)));
bindLoad(OP.I64_LOAD16_U, (c, a) => c.memory.loadU16(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v))));
bindLoad(OP.I64_LOAD32_U, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v) >>> 0)));
bindLoad(OP.I64_LOAD32_S, (c, a) => c.memory.loadU32(a, c.caller_task_id), (c, v) => c.pushI64(BigInt(Number(v) | 0)));

const bindStore = (
  opcode: number,
  popVal: (ctx: ExecutionContext) => WasmValue,
  fn: (ctx: ExecutionContext, addr: number, val: WasmValue) => ReturnType<ExecutionContext["memory"]["storeU32"]>,
): void => {
  HANDLER_TABLE[opcode] = (interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const width = p[ctx.rel]!;
    const val = popVal(ctx);
    const addr = (popI32Checked(ctx) >>> 0) + readAnnU32(p, ctx.rel + 1);
    if ((addr & 0x8000_0000) === 0 && !ctx.mod.hasMemory) {
      return interp.trap(ctx, TRAP_OOB_ACCESS, "memory access without declared memory", 0x030e, addr);
    }
    const r = fn(ctx, addr, val);
    if (!r.ok) return interp.trap(ctx, mapMemoryTrap(r.error), r.error, memoryLogId(r.error), addr);
    ctx.rel += 5;
    ctx.ip += width;
    return null;
  };
};
bindStore(OP.I32_STORE, popI32Checked, (c, a, v) => c.memory.storeU32(a, Number(v) >>> 0, c.caller_task_id));
bindStore(OP.I64_STORE, popI64Checked, (c, a, v) => c.memory.storeU64(a, BigInt.asUintN(64, BigInt(v)), c.caller_task_id));
bindStore(OP.F32_STORE, popI32Checked, (c, a, v) => c.memory.storeU32(a, Number(v) >>> 0, c.caller_task_id));
bindStore(OP.F64_STORE, popI64Checked, (c, a, v) => c.memory.storeU64(a, BigInt.asUintN(64, BigInt(v)), c.caller_task_id));
bindStore(OP.I32_STORE8, popI32Checked, (c, a, v) => c.memory.storeU8(a, Number(v) | 0, c.caller_task_id));
bindStore(OP.I64_STORE8, popI64Checked, (c, a, v) => c.memory.storeU8(a, Number(BigInt.asUintN(8, BigInt(v))), c.caller_task_id));
bindStore(OP.I32_STORE16, popI32Checked, (c, a, v) => c.memory.storeU16(a, Number(v) | 0, c.caller_task_id));
bindStore(OP.I64_STORE16, popI64Checked, (c, a, v) => c.memory.storeU16(a, Number(BigInt.asUintN(16, BigInt(v))), c.caller_task_id));
bindStore(OP.I64_STORE32, popI64Checked, (c, a, v) => c.memory.storeU32(a, Number(BigInt.asUintN(32, BigInt(v))), c.caller_task_id));

const execFcPlain = (interp: WasmInterpreter, ctx: ExecutionContext, sub: number, width: number): ExecOutcome | null => {
  if (sub === FC_SUBOP.MEMORY_COPY || sub === FC_SUBOP.MEMORY_FILL) {
    ensureOperandWords(ctx, 3, ctx.ip);
    const base = ctx.operand_stack_pointer - 3;
    const dst = ctx.operandStackWords[base]!;
    const arg = ctx.operandStackWords[base + 1]!;
    const len = ctx.operandStackWords[base + 2]!;
    const copy = sub === FC_SUBOP.MEMORY_COPY;
    const r = copy
      ? ctx.memory.copyMemory(dst, arg, len, ctx.memory.vdmaHandler, ctx.caller_task_id)
      : ctx.memory.fillRam(dst, arg, len);
    if (!r.ok) {
      return interp.trap(ctx, mapMemoryTrap(r.error), r.error,
        copy ? undefined : memoryLogId(r.error), copy ? 0 : dst);
    }
    ctx.operand_stack_pointer = base;
  } else {
    WORD_SP_REF.sp = ctx.operand_stack_pointer;
    const rc = execFcTruncSatOnWordStack(sub, ctx.operandStackWords, WORD_SP_REF);
    ctx.operand_stack_pointer = WORD_SP_REF.sp;
    if (rc !== 0) return interp.trap(ctx, TRAP_UNSUPPORTED, `Unsupported 0xFC sub-opcode: ${sub}`);
  }
  ctx.rel += 2;
  ctx.ip += width;
  return null;
};

HANDLER_TABLE[OP.PREFIX_FC] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  return execFcPlain(interp, ctx, p[ctx.rel + 1]!, p[ctx.rel]!);
};

// Plan B RPN handler table: zero `has_rpn`, zero `ANN_*` tags, zero annotation-format `if`s.
// RPN-eligible heads execute directly from the inline RPN stream at `ctx.rel`.
const runInlineRpnAtCursor: OpcodeHandler = (interp, ctx) =>
  runInlineRpn(interp, ctx, ctx.currentFuncBody.annotationPool, ctx.rel, ctx.operand_stack_pointer);

const HANDLER_TABLE_RPN: readonly OpcodeHandler[] = (() => {
  const copy = HANDLER_TABLE.slice();
  copy[OP.LOCAL_GET] = runInlineRpnAtCursor;
  copy[OP.I32_CONST] = runInlineRpnAtCursor;
  copy[OP.I64_CONST] = runInlineRpnAtCursor;
  copy[OP.F32_CONST] = runInlineRpnAtCursor;
  copy[OP.F64_CONST] = runInlineRpnAtCursor;
  copy[OP.PREFIX_FC] = (interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const sub = p[ctx.rel + 1]!;
    if (sub <= 7) return runInlineRpn(interp, ctx, p, ctx.rel + 2, ctx.operand_stack_pointer);
    return execFcPlain(interp, ctx, sub, p[ctx.rel]!);
  };
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) copy[op] = runInlineRpnAtCursor;
  for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
    if (NUMERIC_STACK_EFFECT[op] !== 0xff) copy[op] = runInlineRpnAtCursor;
  }
  return copy;
})();

export class WasmInterpreter {
  readonly config: SystemConfig;
  readonly hostCalls: HostCallBridge;
  readonly events: RuntimeEventSink;
  readonly plugin: ExecutionPlugin;
  readonly logger?: LoggerPort;
  readonly enableRpn: boolean;
  rpnHooks: RpnEvalHooks | undefined;
  private readonly handlers: readonly OpcodeHandler[];
  private readonly runOneStep: (ctx: ExecutionContext) => ExecOutcome | null;
  private sequence = { next: 0 };

  // Share the published stream and correlation IDs, without attaching the
  // interrupted module's JIT or debugger to the callback.
  callbackRunner(): WasmInterpreter {
    const runner = new WasmInterpreter(this.config, this.hostCalls, this.events, undefined, this.enableRpn, this.logger);
    runner.sequence = this.sequence;
    return runner;
  }

  constructor(
    config: SystemConfig,
    hostCalls: HostCallBridge,
    events: RuntimeEventSink,
    plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN,
    enableRpn = true,
    logger?: LoggerPort,
  ) {
    this.logger = logger;
    this.config = config;
    this.hostCalls = hostCalls;
    this.events = events;
    this.plugin = plugin;
    this.enableRpn = enableRpn;
    this.handlers = enableRpn ? HANDLER_TABLE_RPN : HANDLER_TABLE;
    this.runOneStep = plugin.beforeInstruction
      ? (ctx) => this.stepDebug(ctx, plugin.beforeInstruction!.bind(plugin))
      : (ctx) => this.stepFast(ctx);
  }

  onModuleLoaded(ctx: ExecutionContext): void {
    this.plugin.attachModule?.(ctx.mod, ctx.memory.wasmMemory);
  }

  private stackFailure(ctx: ExecutionContext, root: boolean, code: TrapCode, reason: string, logId?: number): ExecOutcome {
    // Only the callback root may refuse delivery. A nested module also has
    // a root frame, but the handler has already started in its caller.
    if (root && ctx.inVirqHandler && !ctx.moduleCaller) {
      return { kind: "returned", values: [VIRQ_RET_REJECT] };
    }
    return this.trap(ctx, code, reason, logId);
  }

  prepareCall(ctx: ExecutionContext, funcIndex: number, args: readonly WasmValue[], rawBits?: readonly WasmValue[]): ExecOutcome | null {
    const type = getFuncType(ctx.mod, funcIndex);
    if (!type) return this.trap(ctx, TRAP_UNSUPPORTED, `Unknown function index: ${funcIndex}`);
    if (args.length !== type.params.length || (rawBits && rawBits.length !== args.length)) {
      return this.trap(ctx, TRAP_UNSUPPORTED, `Arg count mismatch: got ${args.length}, expected ${type.params.length}`);
    }
    return this.prepareEntry(ctx, funcIndex, type, args, rawBits);
  }

  // A null argument list denotes words already present at the shared stack base.
  private prepareEntry(ctx: ExecutionContext, funcIndex: number, type: FuncType,
    args: readonly WasmValue[] | null, rawBits?: readonly WasmValue[]): ExecOutcome | null {
    ctx.resetStackPointers();
    ctx.func_index = funcIndex;
    ctx.ip = ctx.mod.functions[funcIndex - ctx.mod.importedFuncCount]?.startPc ?? 0xffff_ffff;
    ctx.eventCorrDepth = 0;
    if (ctx.call_stack_base > ctx.call_stack_limit) {
      return this.stackFailure(ctx, true, TRAP_CALL_STACK, "call stack exhausted", 0x0302);
    }
    ctx.runtime_flags = 0;
    ctx.fault = null;
    ctx.exit_code = 0;
    ctx.loop_jump_count = ctx.moduleCaller?.loop_jump_count ?? 0;
    ctx.loop_jump_threshold = ctx.moduleCaller?.loop_jump_threshold ?? this.config.loopBackedgeYieldThreshold;
    ctx.syncMemorySize();
    if (funcIndex < ctx.mod.importedFuncCount) {
      const paramWords = wordCount(type.params);
      if (ctx.operand_stack_base + Math.max(paramWords, wordCount(type.results)) > ctx.operand_stack_limit) {
        return this.stackFailure(ctx, true, TRAP_OPERAND_STACK_CAPACITY, "OPERAND_STACK_CAPACITY");
      }
      if (args === null) {
        // A re-export forwards the same interval to the next import.
        ctx.operand_stack_pointer += paramWords;
      } else if (rawBits) {
        for (let i = 0; i < type.params.length; i += 1) {
          if (valTypeWords(type.params[i]!) === 2) ctx.pushI64(BigInt(rawBits[i]!));
          else ctx.pushWord(Number(rawBits[i]!));
        }
      } else {
        for (let i = 0; i < type.params.length; i += 1) {
          ctx.pushTypedValue(type.params[i]!, args[i]!);
        }
      }
      const outcome = this.invokeFunction(ctx, funcIndex, true);
      if (ctx.suspendedChild || (outcome?.kind === "yield" && !ctx.resumeIpc)) {
        ctx.forwardedResults = type.results;
        return outcome;
      }
      if (outcome) return outcome;
      return this.finishRoot(ctx, type.results, ctx.operand_stack_pointer - ctx.operand_stack_base);
    }
    return this.enterFunction(ctx, funcIndex, args, true, rawBits);
  }

  prepareExportCall(ctx: ExecutionContext, exportName: string, args: readonly WasmValue[], rawBits?: readonly WasmValue[]): ExecOutcome | null {
    const funcIdx = findExportedFunc(ctx.mod, exportName);
    if (funcIdx === null) return this.trap(ctx, TRAP_UNSUPPORTED, `Exported function not found: ${exportName}`);
    return this.prepareCall(ctx, funcIdx, args, rawBits);
  }

  run(ctx: ExecutionContext, maxSteps = 1_000_000, continueOnYield = false, yieldOnStepLimit = false): ExecOutcome {
    return this.drive(ctx, maxSteps, continueOnYield, yieldOnStepLimit, false)!;
  }

  stepOne(ctx: ExecutionContext): ExecOutcome | null {
    return this.drive(ctx, 1, false, false, true);
  }

  private resumeBoundary(ctx: ExecutionContext, canRun: boolean): ExecOutcome | null {
    if (ctx.resumeIpc) return ctx.resumeIpc();
    if (ctx.forwardedResults) {
      const results = ctx.forwardedResults;
      ctx.forwardedResults = undefined;
      return this.finishRoot(ctx, results, ctx.operand_stack_pointer - ctx.operand_stack_base);
    }
    // TEST-INTP-98: explicit yield already supplied the result.
    if (ctx.runtime_flags & FLAG_HOST_RETURN_PENDING) {
      ctx.runtime_flags &= ~FLAG_HOST_RETURN_PENDING;
      return this.dispatchReturn(ctx);
    }
    if (canRun && (ctx.runtime_flags & FLAG_BACKEDGE_PENDING)) {
      const block = ctx.current_block;
      assert.ok(block && block.headPc === ctx.ip && block.entryRel === ctx.rel);
      // Clear before dispatch: the trace itself may yield on the next edge.
      ctx.runtime_flags &= ~FLAG_BACKEDGE_PENDING;
      return this.dispatchBackedge(ctx, block);
    }
    return null;
  }

  // One instruction budget and one scheduling boundary for the entire guest.
  private drive(root: ExecutionContext, maxSteps: number, continueOnYield: boolean,
    yieldOnStepLimit: boolean, single: boolean): ExecOutcome | null {
    if (root.isHalted) return this.haltedOutcome(root);
    let ctx = activeLeaf(root);
    root.runtime_flags &= ~(FLAG_YIELD | FLAG_PAUSE);
    ctx.runtime_flags &= ~(FLAG_YIELD | FLAG_PAUSE);
    let outcome: ExecOutcome | null = null;
    let steps = 0;
    for (;;) {
      if (!outcome) {
        outcome = this.resumeBoundary(ctx, steps < maxSteps);
        // A resumed trace can reach another yield without an interpreter step.
        if (outcome?.kind === "yield") steps++;
      }
      while (!outcome && steps < maxSteps) {
        steps++;
        // The attached plugin belongs to the root module's code and memory.
        outcome = ctx === root ? this.runOneStep(ctx) : this.stepFast(ctx);
        ctx = activeLeaf(ctx);
      }
      if (!outcome) {
        if (single) return null;
        if (yieldOnStepLimit) {
          root.runtime_flags |= FLAG_YIELD;
          return yieldAt(ctx, YIELD_REASON.stepLimit);
        }
        outcome = this.trap(ctx, TRAP_UNREACHABLE, `Step limit exceeded (${maxSteps})`);
      }
      if (outcome.kind === "yield") {
        if (continueOnYield && !ctx.resumeIpc) {
          ctx.runtime_flags &= ~FLAG_YIELD;
          outcome = null;
          continue;
        }
        root.runtime_flags |= FLAG_YIELD;
        return outcome;
      }
      if (outcome.kind === "pause" || !ctx.moduleCaller) return outcome;
      const caller: ExecutionContext = ctx.moduleCaller;
      outcome = this.finishBound(caller, ctx, outcome);
      ctx = caller;
    }
  }

  syncInterrupts(
    hasPending: () => boolean,
    ctx?: ExecutionContext,
    event?: { readonly vectorId: number; readonly sourceId: number; readonly causeCode: number; readonly payload0: number; readonly payload1: number },
    onSync?: (ctx: ExecutionContext) => void,
  ): boolean {
    const pending = hasPending();
    if (ctx) {
      ctx.interrupt_pending = pending;
      if (event) {
        ctx.last_interrupt_event = event;
      }
      if (pending) onSync?.(ctx);
    }
    return pending;
  }

  runStepWithRecovery(
    ctx: ExecutionContext,
    maxSteps = 1_000_000,
    continueOnYield = false,
    yieldOnStepLimit = false,
  ): { readonly outcome: ExecOutcome; readonly recovery: RecoveryStrategy } {
    const outcome = this.run(ctx, maxSteps, continueOnYield, yieldOnStepLimit);
    return { outcome, recovery: outcome.kind === "trap" ? "restart" : "ignore" };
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
    const outcome = this.executeInstruction(ctx);
    // TEST-INTP-97: a sequential LOOP split has no terminating branch handler.
    // Explicit transfers already point inside their destination block.
    const block = ctx.current_block;
    if (outcome || !block || ctx.ip !== block.endPc) return outcome;
    assert.notEqual(block.nextBlockIndex, BLOCK_INDEX_NONE);
    return this.enterBlockIndex(ctx, block.nextBlockIndex);
  }

  private executeInstruction(ctx: ExecutionContext): ExecOutcome | null {
    const body = ctx.currentFuncBody;
    if (ctx.ip >= body.endPc) return this.trap(ctx, TRAP_UNREACHABLE, `Instruction fetch OOB at pc ${ctx.ip}`);
    const opcode = ctx.mod.bytes[ctx.mod.codeSectionOffset + ctx.ip]!;
    if (((OPCODE_ATTR_TABLE[opcode] ?? 0) & OP_ATTR_TRAP) === 0) {
      return this.handlers[opcode]!(this, ctx, opcode);
    }
    try {
      return this.handlers[opcode]!(this, ctx, opcode);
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
      this.applyHandled(ctx, { kind: "handled", nextPc: act.nextPc, nextRel: act.nextRel, nextBlockIndex: act.nextBlockIndex });
      return yieldBackedge(ctx);
    }
    if (act.kind === "trap") {
      ctx.ip = act.pc;
      const logId = act.trapCode === TRAP_UNREACHABLE && act.reason === "unreachable" ? 0x0309 : undefined;
      return this.trap(ctx, act.trapCode, act.reason, logId);
    }
    const prevBlock = ctx.current_block;
    this.applyHandled(ctx, act);
    if (
      act.nextBlockIndex !== undefined &&
      act.nextBlockIndex !== BLOCK_INDEX_NONE &&
      (!prevBlock || act.nextBlockIndex !== prevBlock.blockIndex)
    ) {
      const nextBlock = ctx.current_module_blocks[act.nextBlockIndex];
      if (nextBlock?.headPc === act.nextPc && nextBlock.jitCacheReference === JIT_REF_OBSERVED && this.plugin.onObserveBlock) {
        const obs = this.plugin.onObserveBlock(ctx, nextBlock);
        if (obs.kind !== "continue") return this.applyPluginBoundary(ctx, obs);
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

  enterBlockIndex(ctx: ExecutionContext, blockIdx: number): ExecOutcome | null {
    if (blockIdx === BLOCK_INDEX_NONE) return null;
    const nextBlock = ctx.current_module_blocks[blockIdx];
    assert.ok(nextBlock && nextBlock.funcIndex === ctx.func_index, "Invalid block entry");
    assert.equal(nextBlock.headPc, ctx.ip);
    assert.equal(nextBlock.entryRel, ctx.rel);
    ctx.current_block = nextBlock;
    return this.dispatchBlockRef(ctx, nextBlock);
  }

  jumpToBlockIndex(ctx: ExecutionContext, blockIdx: number): ExecOutcome | null {
    if (blockIdx === BLOCK_INDEX_NONE) return this.leaveFunction(ctx);
    const blk = ctx.current_module_blocks[blockIdx];
    if (!blk) return this.trap(ctx, TRAP_UNREACHABLE, `Missing block ${blockIdx}`);
    restoreBlockCursor(ctx, blk);
    return this.dispatchBlockRef(ctx, blk);
  }

  dispatchBlockRef(ctx: ExecutionContext, block: BasicBlock): ExecOutcome | null {
    if (ctx.moduleCaller) return null;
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

  applyBranchRecord(ctx: ExecutionContext, p: Uint8Array, recOff: number, sourcePc: number): ExecOutcome | null {
    const targetBlockIndex = readAnnU16(p, recOff);
    const stackBaseWords = p[recOff + 2]!;
    const rw = p[recOff + 3]!;
    if (ctx.operand_stack_pointer - rw < ctx.current_operand_stack_base) {
      return this.trap(ctx, TRAP_UNREACHABLE, `Stack underflow at branch pc ${sourcePc}`);
    }
    const targetSp = ctx.current_operand_stack_base + stackBaseWords;
    if (rw > 0) {
      const srcStart = ctx.operand_stack_pointer - rw;
      if (targetSp !== srcStart) ctx.operandStackWords.copyWithin(targetSp, srcStart, ctx.operand_stack_pointer);
    }
    ctx.operand_stack_pointer = targetSp + rw;
    if (targetBlockIndex === BLOCK_INDEX_NONE) return this.leaveFunction(ctx);
    const targetBlock = ctx.current_module_blocks[targetBlockIndex];
    if (!targetBlock) return this.trap(ctx, TRAP_UNREACHABLE, `Unresolved branch target ${targetBlockIndex} at pc ${sourcePc}`);
    restoreBlockCursor(ctx, targetBlock);
    const isLoop = targetBlock.loopsToBlockIndex === targetBlock.blockIndex && targetBlock.headPc <= sourcePc;
    if (!isLoop) return this.dispatchBlockRef(ctx, targetBlock);
    // Commit the taken edge before the target trace can execute another iteration.
    ctx.loop_jump_count += 1;
    if (ctx.loop_jump_count >= ctx.loop_jump_threshold) {
      ctx.loop_jump_count = 0;
      return yieldBackedge(ctx);
    }
    return this.dispatchBackedge(ctx, targetBlock);
  }

  private dispatchBackedge(ctx: ExecutionContext, targetBlock: BasicBlock): ExecOutcome | null {
    if (ctx.moduleCaller) return null;
    const ref = targetBlock.jitCacheReference;
    if (ref !== JIT_REF_UNOBSERVED) {
      const act =
        ref < JIT_REF_UNOBSERVED && this.plugin.onEnterTrace
          ? this.plugin.onEnterTrace(ctx, ref)
          : this.plugin.onObserveBlock
            ? this.plugin.onObserveBlock(ctx, targetBlock)
            : this.plugin.onLoopBackedge(ctx, targetBlock.blockIndex, targetBlock.headPc);
      if (act.kind !== "continue") return this.applyPluginBoundary(ctx, act);
    }
    return null;
  }

  invokeBoundFunction(ctx: ExecutionContext, bound: import("./execution_context.ts").ImportedModuleFunc,
    type: FuncType, selectorWords: 0 | 1 = 0): ExecOutcome | null {
    // TEST-INTP-94: converting guest arguments to JS numbers can quiet signaling NaNs.
    const consumedWords = wordCount(type.params) + selectorWords;
    ensureOperandWords(ctx, consumedWords, ctx.ip);
    const child = new ExecutionContext(
      bound.mod,
      bound.memory,
      this.config,
      ctx.stacks,
      ctx.caller_task_id,
      bound.importedFuncs,
      bound.table,
      bound.globals,
    );
    child.bindStackTail(ctx, consumedWords);
    child.pendingElements = ctx.pendingElements;
    child.moduleCaller = ctx;
    child.inVirqHandler = ctx.inVirqHandler;
    ctx.suspendedChild = child;
    const outcome = this.prepareEntry(child, bound.funcIndex, type, null);
    if (!outcome || outcome.kind === "yield" || outcome.kind === "pause") return outcome;
    return this.finishBound(ctx, child, outcome);
  }

  private dispatchReturn(ctx: ExecutionContext): ExecOutcome | null {
    // A re-export forwards results without a caller block of its own.
    if (ctx.func_index < ctx.mod.importedFuncCount) return null;
    const block = ctx.current_block;
    assert.ok(block && block.funcIndex === ctx.func_index, "Missing caller block");
    return this.dispatchBlockRef(ctx, block);
  }

  private finishBound(ctx: ExecutionContext, child: ExecutionContext,
    outcome: Exclude<ExecOutcome, { kind: "yield" | "pause" }>): ExecOutcome | null {
    ctx.suspendedChild = undefined;
    child.moduleCaller = undefined;
    ctx.loop_jump_count = child.loop_jump_count;
    if (outcome.kind === "trap") return this.propagateTrap(ctx, outcome);
    if (outcome.kind === "exit") {
      ctx.runtime_flags |= FLAG_EXIT;
      ctx.exit_code = outcome.code;
      this.closeFrames(ctx, outcome.code);
      return outcome;
    }
    return this.dispatchReturn(ctx);
  }

  invokeFunction(ctx: ExecutionContext, funcIndex: number, root = false, callPc = ctx.ip,
    selectorWords: 0 | 1 = 0): ExecOutcome | null {
    const type = getFuncType(ctx.mod, funcIndex);
    if (!type) return this.trap(ctx, TRAP_UNSUPPORTED, `Unknown function index: ${funcIndex}`);
    if (funcIndex < ctx.mod.importedFuncCount) {
      const bound = ctx.importedFuncs[funcIndex];
      if (bound) return this.invokeBoundFunction(ctx, bound, type, selectorWords);
      if (root) commitModuleArguments(ctx);
      else {
        restoreBlockCursor(ctx, callReturnBlock(ctx));
        ctx.operand_stack_pointer -= selectorWords;
      }
      const args: WasmValue[] = new Array<WasmValue>(type.params.length);
      for (let i = type.params.length - 1; i >= 0; i -= 1) {
        const vt = type.params[i]!;
        ensureOperandWords(ctx, valTypeWords(vt), ctx.ip);
        args[i] = ctx.readTypedResult(vt);
      }
      const imp = ctx.mod.funcImports[funcIndex];
      if (!imp) return this.trap(ctx, TRAP_UNSUPPORTED, `Import metadata missing for func ${funcIndex}`);
      const call = { moduleId: ctx.mod.moduleId, functionId: funcIndex, guestPc: callPc, correlationId: ++this.sequence.next >>> 0 };
      this.events.record({ kind: EVENT_KIND_HOST_CALL_ENTER, ...call });
      let res;
      let reason = TRAP_HOST;
      let unresolved = false;
      try {
        res = this.hostCalls.invoke(
          decodeRomName(ctx.mod, imp.moduleOffset, imp.moduleLength),
          decodeRomName(ctx.mod, imp.nameOffset, imp.nameLength),
          args, ctx.memory, ctx.caller_task_id, ctx,
        );
        unresolved = !res.ok;
        if (res.ok && res.value.kind !== "trap") reason = res.value.kind === "exit" ? res.value.code : 0;
      } catch (error) {
        res = { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
      if (!res.ok || res.value.kind !== "ipc_wait") {
        this.events.record({ kind: EVENT_KIND_HOST_CALL_EXIT, ...call, value: reason });
      }
      if (!res.ok) return this.trap(ctx, TRAP_HOST, res.error, unresolved ? 0x0305 : undefined, funcIndex, callPc);
      if (res.value.kind === "ipc_wait") {
        const { resume } = res.value;
        ctx.resumeIpc = () => {
          const errno = resume();
          if (errno === undefined) return yieldAt(ctx, YIELD_REASON.ipcWait);
          ctx.resumeIpc = undefined;
          this.events.record({ kind: EVENT_KIND_HOST_CALL_EXIT, ...call, value: 0 });
          if (typeof errno === "object") return this.trap(ctx, TRAP_HOST, errno.message, undefined, 0, callPc);
          if (type.results.length) ctx.pushI32(errno);
          return root ? this.finishRoot(ctx, type.results, ctx.operand_stack_pointer - ctx.operand_stack_base)
            : this.dispatchReturn(ctx);
        };
        ctx.runtime_flags |= FLAG_YIELD;
        return yieldAt(ctx, YIELD_REASON.ipcWait);
      }
      if (res.value.kind === "trap") return this.trap(ctx, TRAP_HOST, res.value.message, undefined, 0, callPc);
      if (res.value.kind === "exit") {
        ctx.runtime_flags |= FLAG_EXIT;
        ctx.exit_code = res.value.code;
        this.closeFrames(ctx, res.value.code);
        return { kind: "exit", code: res.value.code };
      }
      if (type.results.length > 0) {
        const rt = type.results[0]!;
        ctx.pushTypedValue(rt, rt === VALTYPE_I64 ? BigInt(res.value.value) : res.value.value);
      }
      if (res.value.kind === "yield") {
        if (!root) ctx.runtime_flags |= FLAG_HOST_RETURN_PENDING;
        ctx.runtime_flags |= FLAG_YIELD;
        return yieldAt(ctx, YIELD_REASON.explicit);
      }
      return this.dispatchReturn(ctx);
    }
    return this.enterFunction(ctx, funcIndex, null, false, undefined, selectorWords);
  }

  private enterFunction(ctx: ExecutionContext, funcIndex: number, rootArgs: readonly WasmValue[] | null,
    isRoot: boolean, rawBits?: readonly WasmValue[], selectorWords: 0 | 1 = 0): ExecOutcome | null {
    const body = ctx.current_module_functions[funcIndex - ctx.mod.importedFuncCount];
    const type = getFuncType(ctx.mod, funcIndex);
    if (!body || !type) return this.trap(ctx, TRAP_UNSUPPORTED, `Missing function body for ${funcIndex}`);
    const paramWords = wordCount(type.params);
    const nextLocalBase = isRoot ? ctx.local_stack_base : ctx.local_stack_pointer;
    const nextLocalPtr = nextLocalBase + body.localSlotCount;
    const nextOpBase = isRoot ? ctx.operand_stack_base : ctx.operand_stack_pointer - paramWords - selectorWords;

    if (!isRoot && ctx.call_stack_pointer >= ctx.call_stack_limit) {
      return this.trap(ctx, TRAP_CALL_STACK, "call stack exhausted", 0x0302);
    }
    if (!isRoot && nextOpBase < ctx.current_operand_stack_base) return this.trap(ctx, TRAP_UNREACHABLE, `Stack underflow calling func ${funcIndex}`);
    if (nextLocalPtr > ctx.local_stack_limit) return this.stackFailure(ctx, isRoot, TRAP_LOCAL_STACK_CAPACITY, "LOCAL_STACK_CAPACITY");
    if (nextOpBase + body.maxOperandWords > ctx.operand_stack_limit) return this.stackFailure(ctx, isRoot, TRAP_OPERAND_STACK_CAPACITY, "OPERAND_STACK_CAPACITY");

    if (isRoot) {
      commitModuleArguments(ctx);
    } else {
      const returnBlock = callReturnBlock(ctx);
      ctx.call_stack[ctx.call_stack_pointer++] = {
        function_view: ctx.currentFuncBody,
        local_base: ctx.current_local_base,
        operand_stack_base: ctx.current_operand_stack_base,
        return_ip: returnBlock.headPc,
        return_block: returnBlock,
      };
    }
    ctx.localStackWords.fill(0, nextLocalBase, nextLocalPtr);
    if (isRoot && rootArgs) {
      ctx.current_local_base = nextLocalBase;
      ctx.func_index = funcIndex;
      // Entry traces can execute synchronously during dispatch, even on the first call.
      if (rawBits) {
        for (let i = 0; i < rawBits.length; i += 1) ctx.writeLocalBits(i, rawBits[i]!);
      } else {
        for (let i = 0; i < rootArgs.length; i += 1) ctx.writeLocalValue(i, rootArgs[i]!);
      }
    } else {
      for (let w = 0; w < paramWords; w += 1) ctx.localStackWords[nextLocalBase + w] = ctx.operandStackWords[nextOpBase + w]!;
    }
    ctx.local_stack_pointer = nextLocalPtr;
    ctx.current_local_base = nextLocalBase;
    ctx.operand_stack_pointer = nextOpBase;
    ctx.current_operand_stack_base = nextOpBase;
    ctx.func_index = funcIndex;
    ctx.current_code_size = body.endPc - body.startPc;
    ctx.rel = 0;
    ctx.ip = body.startPc;
    const entryBlock = ctx.current_module_blocks[body.entryBlockIndex] ?? null;
    ctx.current_block = entryBlock;
    const corr = (this.sequence.next + 1) >>> 0;
    this.sequence.next = corr;
    ctx.stacks.correlations[ctx.call_stack_base + ctx.eventCorrDepth++] = corr;
    this.events.record({
      kind: EVENT_KIND_FUNCTION_ENTER,
      moduleId: ctx.mod.moduleId,
      functionId: funcIndex,
      guestPc: body.startPc,
      correlationId: corr,
    });
    return entryBlock ? this.dispatchBlockRef(ctx, entryBlock) : null;
  }

  private finishRoot(ctx: ExecutionContext, results: readonly ValType[], resultWords: number): ExecOutcome {
    ctx.lastRootResultBase = ctx.operand_stack_pointer - resultWords;
    const caller = ctx.moduleCaller;
    // Only an outer export converts stack words to host values.
    const values: WasmValue[] = [];
    if (caller) {
      const dst = caller.operand_stack_pointer;
      if (resultWords && dst !== ctx.lastRootResultBase) {
        ctx.operandStackWords.copyWithin(dst, ctx.lastRootResultBase, ctx.operand_stack_pointer);
      }
      caller.operand_stack_pointer += resultWords;
    } else {
      for (let i = results.length - 1; i >= 0; i -= 1) values[i] = ctx.readTypedResult(results[i]!);
    }
    ctx.runtime_flags |= FLAG_RETURNED;
    ctx.operand_stack_pointer = ctx.operand_stack_base;
    ctx.local_stack_pointer = ctx.local_stack_base;
    return { kind: "returned", values };
  }

  leaveFunction(ctx: ExecutionContext): ExecOutcome | null {
    const exitingFunc = ctx.func_index;
    const exitCorr = ctx.eventCorrDepth > 0 ? ctx.stacks.correlations[ctx.call_stack_base + --ctx.eventCorrDepth]! : 0;
    this.events.record({
      kind: EVENT_KIND_FUNCTION_EXIT,
      moduleId: ctx.mod.moduleId,
      functionId: exitingFunc,
      guestPc: ctx.ip,
      correlationId: exitCorr,
      value: 0,
    });
    const type = getFuncType(ctx.mod, exitingFunc);
    const results = type?.results ?? [];
    const resultWords = wordCount(results);
    if (ctx.call_stack_pointer === ctx.call_stack_base) {
      return this.finishRoot(ctx, results, resultWords);
    }
    const srcStart = ctx.operand_stack_pointer - resultWords;
    const caller = ctx.call_stack[--ctx.call_stack_pointer]!;
    ctx.local_stack_pointer = ctx.current_local_base;
    ctx.current_local_base = caller.local_base;
    const dstStart = ctx.current_operand_stack_base;
    ctx.current_operand_stack_base = caller.operand_stack_base;
    if (resultWords > 0 && dstStart !== srcStart) ctx.operandStackWords.copyWithin(dstStart, srcStart, srcStart + resultWords);
    ctx.operand_stack_pointer = dstStart + resultWords;
    ctx.func_index = caller.function_view.funcIndex;
    ctx.current_code_size = caller.function_view.endPc - caller.function_view.startPc;
    restoreBlockCursor(ctx, caller.return_block);
    return this.dispatchReturn(ctx);
  }

  trap(ctx: ExecutionContext, trapCode: TrapCode, reason: string, logId = trapLogId(trapCode), detail = 0, pc = ctx.ip): ExecOutcome {
    if (logId !== undefined) this.logger?.logEvent(LOG_LEVEL_ERROR, logId, pc, detail, 0);
    const fault = { kind: "trap" as const, moduleId: ctx.mod.moduleId, functionId: ctx.func_index, pc, trapCode, reason };
    this.events.record({ kind: EVENT_KIND_TRAP, moduleId: fault.moduleId, functionId: fault.functionId, guestPc: fault.pc, value: trapCode });
    return this.propagateTrap(ctx, fault);
  }

  // A failed interrupt can also terminate an entire suspended guest chain.
  propagateTrap(ctx: ExecutionContext, fault: Extract<ExecOutcome, { kind: "trap" }>): ExecOutcome {
    let frame = activeLeaf(ctx);
    for (;;) {
      frame.runtime_flags |= FLAG_TRAP;
      frame.fault = fault;
      this.closeFrames(frame, fault.trapCode);
      if (frame === ctx) break;
      frame = frame.moduleCaller!;
    }
    if (!ctx.moduleCaller) this.plugin.onTrap(ctx, fault.trapCode, fault.reason);
    return fault;
  }

  retireGuest(ctx: ExecutionContext): void {
    ctx = activeLeaf(ctx);
    for (;;) {
      this.closeFrames(ctx, EVENT_EXIT_REPLACED);
      ctx.resumeIpc = undefined;
      ctx.suspendedChild = undefined;
      if (!ctx.moduleCaller) break;
      ctx = ctx.moduleCaller;
    }
  }

  dispose(): void {
    this.plugin.dispose?.();
  }

  private closeFrames(ctx: ExecutionContext, reason: number): void {
    // Preserve the frames for debugger inspection while closing profiler spans.
    const activeDepth = ctx.eventCorrDepth;
    while (ctx.eventCorrDepth > 0) {
      const depth = --ctx.eventCorrDepth;
      const frame = depth + 1 < activeDepth ? ctx.call_stack[ctx.call_stack_base + depth] : undefined;
      this.events.record({
        kind: EVENT_KIND_FUNCTION_EXIT, moduleId: ctx.mod.moduleId,
        functionId: frame?.function_view.funcIndex ?? ctx.func_index,
        guestPc: frame?.return_ip ?? ctx.ip,
        correlationId: ctx.stacks.correlations[ctx.call_stack_base + depth]!, value: reason,
      });
    }
  }

  private haltedOutcome(ctx: ExecutionContext): ExecOutcome {
    if (ctx.fault) return ctx.fault;
    if ((ctx.runtime_flags & FLAG_EXIT) !== 0) return { kind: "exit", code: ctx.exit_code };
    return { kind: "returned", values: [] };
  }
}
