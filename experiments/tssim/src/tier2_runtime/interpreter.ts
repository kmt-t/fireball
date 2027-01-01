import { isRpnSaturation } from "./wasm/rpn_annotations.ts";
import { isMac } from "./wasm/mac.ts";
import assert from "node:assert/strict";
import { LOG_LEVEL_ERROR, type LoggerPort } from "./logging.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import { type RecoveryStrategy } from "../tier1_core/types.ts";
import {
  activeLeaf,
  ExecutionContext,
  FLAG_BACKEDGE_PENDING,
  FLAG_EXIT,
  FLAG_HOST_RETURN_PENDING,
  FLAG_PAUSE,
  FLAG_RETURNED,
  FLAG_TRAP,
  FLAG_YIELD,
  frameFunctionIndex,
  frameReturnBlockIndex,
  packCallFrame,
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
  VIRQ_RET_REJECT,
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
  NOOP_EVENT_SINK,
  type RuntimeEventSink,
} from "./observability.ts";
import {
  BLOCK_INDEX_NONE,
  NOOP_EXECUTION_PLUGIN,
  type DebugAction,
  type ExecutionPlugin,
  type PluginAction,
} from "./plugin.ts";
import type { HostCallBridge } from "./syscall.ts";
import type { MemoryTrap } from "./vmmio.ts";
import {
  localCodeWidth,
  readSlotIndex,
  slotLayout,
  type SlotLayout,
  globalCodeWidth,
  isShortI32,
  readAnnI32,
  readAnnI64,
  readAnnU16,
  readAnnU32,
  readRomF32Bits,
  readRomF64Bits,
} from "./wasm/annotation_codec.ts";
import { decodeRomName, findExportedFunc, getFuncType, valTypeWords, type ModuleBlock, type FuncType } from "./wasm/module.ts";
import { FC_SUBOP, NUMERIC_STACK_EFFECT, OP, OP_ATTR_TRAP, OPCODE_ATTR_TABLE, VALTYPE_I64, type ValType } from "./wasm/opcodes.ts";
import { evalRpnExpression, type RpnEvalHooks } from "./wasm/rpn_annotations.ts";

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

/**
 * TS reference: 256-slot opcode handler table ({ThreadedInterpreter}, interpreter.md,
 * interpreter_annotations.md, rpn_expression.md Plan B):
 * - Dispatches opcode directly from ROM (`mod.bytes[codeSectionOffset + ip]`).
 * - Reads derived metadata from ONE flat 8-bit `annotationPool` via the live
 *   byte cursor `ctx.rel` (zero `AnnotatedOp[]`, zero `rpnOffset`, zero separate `rpnPool`).
 * - Numeric ops use the word stack. The TS FAST reference uses BigInt temporaries for exact rounding.
 */
// TEST-INTP-01: ctx holds the live ip, operand_stack_pointer and rel.
// null continues with the updated state. An outcome ends this handler chain.
// The native four-argument ABI and tail calls are verified separately.
type HandlerResult = ExecOutcome | null;
type OpcodeHandler = (interp: WasmInterpreter, ctx: ExecutionContext, opcode: number) => HandlerResult;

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

// GuestCall.compactResult: preserve low-to-high word order even when an
// i64 result moves down by just one slot. The caller has validated the edge.
function compactResult(ctx: ExecutionContext, base: number, words: number): void {
  const top = ctx.operand_stack_pointer;
  const source = top - words;
  if (words > 0 && source !== base) ctx.operandStackWords.copyWithin(base, source, top);
  ctx.operand_stack_pointer = base + words;
}

function restoreBlockCursor(ctx: ExecutionContext, index: number, block: ModuleBlock): void {
  ctx.ip = block.headPc;
  ctx.rel = block.entryRel;
  ctx.current_block_index = index;
}

function restoreSuccessor(ctx: ExecutionContext): ModuleBlock {
  const index = ctx.current_block!.nextBlockIndex;
  const block = ctx.current_module_blocks[index]!;
  restoreBlockCursor(ctx, index, block);
  return block;
}

// TEST-INTP-10: consume the shared suffix only after the final target accepts
// entry. Re-exports share this base up to the first caller with a body.
function commitModuleArguments(ctx: ExecutionContext): void {
  let caller = ctx.moduleCaller;
  while (caller) {
    caller.operand_stack_pointer = ctx.operand_stack_base;
    if (caller.func_index >= caller.mod.importedFuncCount) {
      restoreSuccessor(caller);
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

const runInlineRpn = (
  interp: WasmInterpreter,
  ctx: ExecutionContext,
  pool: Uint8Array,
  startRel: number,
): ExecOutcome | null => {
  const headIp = ctx.ip;
  const res = evalRpnExpression(
    pool,
    startRel,
    ctx.localStackWords,
    ctx.current_local_base,
    ctx.operandStackWords,
    ctx.operand_stack_pointer,
    interp.rpnHooks,
    ctx,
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

const handleUnsupported: OpcodeHandler = (_interp, ctx, opcode) =>
  assert.fail(`No handler for validated opcode 0x${opcode.toString(16)} at pc ${ctx.ip}`);

const HANDLER_TABLE: OpcodeHandler[] = new Array<OpcodeHandler>(256).fill(handleUnsupported);

for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
  if (NUMERIC_STACK_EFFECT[op] !== 0xff) {
    HANDLER_TABLE[op] = execNumericPlain;
  }
}

// Sequential handlers consume annotation bytes. Transfers restore the target cursor.
HANDLER_TABLE[OP.UNREACHABLE] = (interp, ctx) => interp.trap(ctx, TRAP_UNREACHABLE, "unreachable", 0x0309);
HANDLER_TABLE[OP.NOP] = (_interp, ctx) => { ctx.ip += 1; return null; };
const consumeHeader: OpcodeHandler = (_interp, ctx) => {
  const width = ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  ctx.ip += width;
  return null;
};
HANDLER_TABLE[OP.BLOCK] = consumeHeader;
HANDLER_TABLE[OP.LOOP] = (interp, ctx, opcode) => {
  // A branch, function entry or stop may already have dispatched this head.
  const pc = ctx.ip;
  const outcome = interp.commitSequentialEntry(ctx);
  if (outcome || ctx.ip !== pc) return outcome; // A resident trace ran.
  return consumeHeader(interp, ctx, opcode);
};
HANDLER_TABLE[OP.IF] = (interp, ctx) => {
  if (popI32Checked(ctx) === 0) {
    return interp.jumpToBlockIndex(ctx, readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel));
  }
  return interp.dispatchBlockRef(ctx, restoreSuccessor(ctx));
};
HANDLER_TABLE[OP.ELSE] = (interp, ctx) => {
  return interp.dispatchBlockRef(ctx, restoreSuccessor(ctx));
};
HANDLER_TABLE[OP.END] = (interp, ctx) => {
  if (ctx.ip === ctx.currentFuncBody.endPc - 1) return interp.leaveFunction(ctx);
  ctx.ip += 1;
  return interp.commitSequentialEntry(ctx);
};
HANDLER_TABLE[OP.BR] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  return interp.applyBranch(ctx, readAnnU16(p, ctx.rel), p[ctx.rel + 2]!);
};
HANDLER_TABLE[OP.BR_IF] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  if (popI32Checked(ctx) !== 0) return interp.applyBranch(ctx, readAnnU16(p, ctx.rel), p[ctx.rel + 2]!);
  return interp.dispatchBlockRef(ctx, restoreSuccessor(ctx));
};
HANDLER_TABLE[OP.BR_TABLE] = (interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const labelCount = p[ctx.rel]!;
  const rawIdx = popI32Checked(ctx) >>> 0;
  const clamped = rawIdx < labelCount ? rawIdx : labelCount;
  return interp.applyBranch(ctx, readAnnU16(p, ctx.rel + 2 + clamped * 2), p[ctx.rel + 1]!);
};
HANDLER_TABLE[OP.RETURN] = (interp, ctx) => interp.leaveFunction(ctx);
function bindCalls(table: OpcodeHandler[], slots: SlotLayout): void {
  table[OP.CALL] = slots.call.bytes === 1
    ? (interp, ctx) => interp.invokeFunction(ctx, ctx.currentFuncBody.annotationPool[ctx.rel]!)
    : (interp, ctx) => interp.invokeFunction(ctx, readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel));
  table[OP.CALL_INDIRECT] = slots.indirect.bytes === 1
    ? (interp, ctx) => invokeIndirect(interp, ctx, ctx.currentFuncBody.annotationPool[ctx.rel]!)
    : (interp, ctx) => invokeIndirect(interp, ctx, readAnnU16(ctx.currentFuncBody.annotationPool, ctx.rel));
}

function invokeIndirect(interp: WasmInterpreter, ctx: ExecutionContext, typeIdx: number): HandlerResult {
  ensureOperandWords(ctx, 1, ctx.ip);
  const elemIdx = ctx.operandStackWords[ctx.operand_stack_pointer - 1]!;
  if (elemIdx >= ctx.table.length) return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "undefined element", 0x0306, elemIdx);
  const entry = ctx.tableEntry(elemIdx);
  if (entry === null) return interp.trap(ctx, TRAP_INDIRECT_ELEMENT, "uninitialized element", 0x0307, elemIdx);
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
}

// Stack / locals / globals / consts / memory size+grow
HANDLER_TABLE[OP.DROP] = (_interp, ctx) => {
  ctx.operand_stack_pointer -= ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  ctx.ip += 1;
  return null;
};
HANDLER_TABLE[OP.SELECT] = (_interp, ctx) => {
  const w = ctx.currentFuncBody.annotationPool[ctx.rel++]!;
  const stack = ctx.operandStackWords;
  const condition = ctx.operand_stack_pointer - 1;
  const second = condition - w;
  if (stack[condition] === 0) {
    const first = second - w;
    stack[first] = stack[second]!;
    if (w === 2) stack[first + 1] = stack[second + 1]!;
  }
  ctx.operand_stack_pointer = second;
  ctx.ip += 1;
  return null;
};

const pushLocalWords = (ctx: ExecutionContext, wordOff: number, isW2: boolean): void => {
  const base = ctx.current_local_base + wordOff;
  ctx.operandStackWords[ctx.operand_stack_pointer++] = ctx.localStackWords[base] ?? 0;
  if (isW2) ctx.operandStackWords[ctx.operand_stack_pointer++] = ctx.localStackWords[base + 1] ?? 0;
};

function getLocal(ctx: ExecutionContext, bytes: number, highAt: number, highMask: number): HandlerResult {
  const p = ctx.currentFuncBody.annotationPool;
  const header = p[ctx.rel]!;
  const offset = readSlotIndex(p, ctx.rel, highAt, highMask);
  pushLocalWords(ctx, offset, (header & 0x40) !== 0);
  ctx.rel += bytes;
  ctx.ip += localCodeWidth(header);
  return null;
}

function bindLocals(table: OpcodeHandler[], slots: SlotLayout, fast: boolean, enableRpn: boolean): void {
  const { bytes, highAt, highMask } = slots.local;
  if (enableRpn) table[OP.LOCAL_GET] = runInlineRpnAtCursor;
  else table[OP.LOCAL_GET] = fast
    ? (interp, ctx, op) => isMac(ctx.currentFuncBody.annotationPool[ctx.rel]!)
      ? runInlineRpnAtCursor(interp, ctx, op) : getLocal(ctx, bytes, highAt, highMask)
    : (_interp, ctx) => getLocal(ctx, bytes, highAt, highMask);

  table[OP.LOCAL_SET] = (_interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const header = p[ctx.rel]!;
    const offset = readSlotIndex(p, ctx.rel, highAt, highMask);
    const isW2 = (header & 0x40) !== 0;
    const words = isW2 ? 2 : 1;
    ensureOperandWords(ctx, words, ctx.ip);
    ctx.operand_stack_pointer -= words;
    const base = ctx.current_local_base + offset;
    ctx.localStackWords[base] = ctx.operandStackWords[ctx.operand_stack_pointer] ?? 0;
    if (isW2) ctx.localStackWords[base + 1] = ctx.operandStackWords[ctx.operand_stack_pointer + 1] ?? 0;
    ctx.rel += bytes;
    ctx.ip += localCodeWidth(header);
    return null;
  };
  table[OP.LOCAL_TEE] = (_interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const header = p[ctx.rel]!;
    const offset = readSlotIndex(p, ctx.rel, highAt, highMask);
    const isW2 = (header & 0x40) !== 0;
    const words = isW2 ? 2 : 1;
    ensureOperandWords(ctx, words, ctx.ip);
    const src = ctx.operand_stack_pointer - words;
    const base = ctx.current_local_base + offset;
    ctx.localStackWords[base] = ctx.operandStackWords[src] ?? 0;
    if (isW2) ctx.localStackWords[base + 1] = ctx.operandStackWords[src + 1] ?? 0;
    ctx.rel += bytes;
    ctx.ip += localCodeWidth(header);
    return null;
  };
}

function bindGlobals(table: OpcodeHandler[], slots: SlotLayout): void {
  const { bytes, highAt, highMask } = slots.global;
  table[OP.GLOBAL_GET] = (_interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const header = p[ctx.rel]!;
    const idx = readSlotIndex(p, ctx.rel, highAt, highMask);
    const v = ctx.globals[idx]!;
    if (typeof v === "bigint") ctx.pushI64(v);
    else ctx.pushWord(v);
    ctx.rel += bytes;
    ctx.ip += globalCodeWidth(header);
    return null;
  };
  table[OP.GLOBAL_SET] = (_interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const header = p[ctx.rel]!;
    const idx = readSlotIndex(p, ctx.rel, highAt, highMask);
    ctx.globals[idx] = (header & 0x80) !== 0 ? ctx.popI64() : ctx.popWord();
    ctx.rel += bytes;
    ctx.ip += globalCodeWidth(header);
    return null;
  };
}

HANDLER_TABLE[OP.MEMORY_SIZE] = (_interp, ctx) => { ctx.pushI32(ctx.memory.pageCount); ctx.ip += 2; return null; };
HANDLER_TABLE[OP.MEMORY_GROW] = (_interp, ctx) => {
  ctx.pushI32(ctx.memory.grow(popI32Checked(ctx) >>> 0));
  ctx.ip += 2;
  return null;
};

HANDLER_TABLE[OP.I32_CONST] = (_interp, ctx) => {
  const p = ctx.currentFuncBody.annotationPool;
  const tag = p[ctx.rel]!;
  if (isShortI32(tag)) {
    ctx.pushI32((tag << 25) >> 25); // sign-extend bit 6, dropping the marker
    ctx.rel++;
    ctx.ip += 2;
  } else {
    ctx.pushI32(readAnnI32(p, ctx.rel + 1));
    ctx.rel += 5;
    ctx.ip += tag;
  }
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
    const savedSp = ctx.operand_stack_pointer;
    const addr = (popI32Checked(ctx) >>> 0) + readAnnU32(p, ctx.rel + 1);
    if (addr < 0x8000_0000 && !ctx.mod.hasMemory) {
      ctx.operand_stack_pointer = savedSp;
      return interp.trap(ctx, TRAP_OOB_ACCESS, "memory access without declared memory", 0x030e, addr);
    }
    const r = fn(ctx, addr);
    if (!r.ok) {
      ctx.operand_stack_pointer = savedSp;
      return interp.trap(ctx, mapMemoryTrap(r.error), r.error, memoryLogId(r.error), addr);
    }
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
    const savedSp = ctx.operand_stack_pointer;
    const val = popVal(ctx);
    const addr = (popI32Checked(ctx) >>> 0) + readAnnU32(p, ctx.rel + 1);
    if (addr < 0x8000_0000 && !ctx.mod.hasMemory) {
      ctx.operand_stack_pointer = savedSp;
      return interp.trap(ctx, TRAP_OOB_ACCESS, "memory access without declared memory", 0x030e, addr);
    }
    const r = fn(ctx, addr, val);
    if (!r.ok) {
      ctx.operand_stack_pointer = savedSp;
      return interp.trap(ctx, mapMemoryTrap(r.error), r.error, memoryLogId(r.error), addr);
    }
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
    execFcTruncSatOnWordStack(sub, ctx.operandStackWords, WORD_SP_REF);
    ctx.operand_stack_pointer = WORD_SP_REF.sp;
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
  runInlineRpn(interp, ctx, ctx.currentFuncBody.annotationPool, ctx.rel);

// One flat table per runtime. Only the selected handlers are installed.
// The shared template is immutable after opcode registration.
Object.freeze(HANDLER_TABLE);

function bindRpn(copy: OpcodeHandler[]): void {
  copy[OP.I32_CONST] = runInlineRpnAtCursor;
  copy[OP.I64_CONST] = runInlineRpnAtCursor;
  copy[OP.F32_CONST] = runInlineRpnAtCursor;
  copy[OP.F64_CONST] = runInlineRpnAtCursor;
  copy[OP.PREFIX_FC] = (interp, ctx) => {
    const p = ctx.currentFuncBody.annotationPool;
    const first = p[ctx.rel]!;
    if (isRpnSaturation(first!)) return runInlineRpn(interp, ctx, p, ctx.rel);
    return execFcPlain(interp, ctx, p[ctx.rel + 1]!, first);
  };
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) copy[op] = runInlineRpnAtCursor;
  for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
    if (NUMERIC_STACK_EFFECT[op] !== 0xff) copy[op] = runInlineRpnAtCursor;
  }
}

function bindHandlers(config: SystemConfig, enableRpn: boolean): readonly OpcodeHandler[] {
  const slots = slotLayout(config.maxLocals, config.maxFunctionArguments, config.maxGlobals,
    config.maxFunctions, config.maxTypes);
  const table = HANDLER_TABLE.slice();
  bindCalls(table, slots);
  bindLocals(table, slots, config.floatMode === "fast", enableRpn);
  bindGlobals(table, slots);
  if (enableRpn) bindRpn(table);
  return Object.freeze(table);
}

export class WasmInterpreter {
  readonly jitUnobserved: number | undefined;
  private readonly jitSlots: number;
  readonly config: SystemConfig;
  readonly hostCalls: HostCallBridge;
  private readonly events?: RuntimeEventSink;
  readonly ringEvents?: RuntimeEventSink;
  readonly plugin: ExecutionPlugin;
  readonly logger?: LoggerPort;
  readonly enableRpn: boolean;
  rpnHooks: RpnEvalHooks | undefined;
  private readonly handlers: readonly OpcodeHandler[];
  private readonly runOneStep: (ctx: ExecutionContext, root: ExecutionContext) => HandlerResult;
  private readonly sequence?: { next: number };

  private nextCorrelation(): number {
    const seq = this.sequence!;
    seq.next = (seq.next + 1) >>> 0;
    return seq.next;
  }

  // Share the published stream and correlation IDs, without attaching the
  // interrupted module's JIT or debugger to the callback.
  callbackRunner(): WasmInterpreter {
    return new WasmInterpreter(this.config, this.hostCalls, this.events ?? NOOP_EVENT_SINK, undefined, this.enableRpn, this.logger, this);
  }

  constructor(
    config: SystemConfig,
    hostCalls: HostCallBridge,
    events: RuntimeEventSink,
    plugin: ExecutionPlugin = NOOP_EXECUTION_PLUGIN,
    enableRpn = true,
    logger?: LoggerPort,
    shareFrom?: WasmInterpreter,
  ) {
    this.logger = logger;
    this.config = config;
    this.jitUnobserved = plugin.jitUnobserved;
    this.jitSlots = plugin.jitSlots ?? 0;
    this.hostCalls = hostCalls;
    if (events !== NOOP_EVENT_SINK) {
      this.events = events;
      // A candidate start borrows handlers but has a separate, unpublished stream.
      this.sequence = shareFrom?.events === events ? shareFrom.sequence : { next: 0 };
      if (config.features.enableObservability) this.ringEvents = events;
    }
    this.plugin = plugin;
    this.enableRpn = enableRpn;
    if (shareFrom) {
      assert.ok(shareFrom.config === config && shareFrom.enableRpn === enableRpn);
      this.handlers = shareFrom.handlers;
    } else {
      this.handlers = bindHandlers(config, enableRpn);
    }
    const before = plugin.beforeInstruction?.bind(plugin);
    this.runOneStep = before
      ? (ctx, root) => ctx === root ? this.stepDebug(ctx, before) : this.stepEditedStack(ctx)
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
    if (ctx.eventCalls) ctx.eventCalls.depth = 0;
    if (ctx.call_stack_base > ctx.call_stack_limit) {
      return this.stackFailure(ctx, true, TRAP_CALL_STACK, "call stack exhausted", 0x0302);
    }
    ctx.runtime_flags = 0;
    ctx.fault = null;
    ctx.exit_code = 0;
    ctx.loop_jump_count = ctx.moduleCaller?.loop_jump_count ?? 0;
    ctx.loop_jump_threshold = ctx.moduleCaller?.loop_jump_threshold ?? this.config.loopBackedgeYieldThreshold;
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
      return this.dispatchBlockRef(ctx, block);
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
        outcome = this.runOneStep(ctx, root);
        ctx = activeLeaf(ctx);
      }
      // Commit a deferred loop entry before exposing a step/limit stop.
      if (!outcome) outcome = this.commitSequentialEntry(ctx);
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

  private stepDebug(ctx: ExecutionContext, beforeFn: (ctx: ExecutionContext) => DebugAction): HandlerResult {
    const entry = this.commitSequentialEntry(ctx);
    if (entry) return entry;
    const pluginAction = beforeFn(ctx);
    if (pluginAction.kind === "pause") {
      ctx.runtime_flags |= FLAG_PAUSE;
      return { kind: "pause", pc: ctx.ip, reason: pluginAction.reason };
    }
    if (pluginAction.kind === "handled") {
      this.applyHandled(ctx, pluginAction);
      return null;
    }
    return this.stepEditedStack(ctx);
  }

  // RSP can edit the active leaf's PC or SP, even when the root's breakpoint
  // hook does not apply. Check before consuming the annotation or condition.
  private stepEditedStack(ctx: ExecutionContext): HandlerResult {
    const op = ctx.mod.bytes[ctx.mod.codeSectionOffset + ctx.ip]!;
    let required: number;
    if (op === OP.GLOBAL_SET) {
      required = (ctx.currentFuncBody.annotationPool[ctx.rel]! & 0x80) !== 0 ? 2 : 1;
    } else if (op === OP.DROP || op === OP.SELECT) {
      const width = ctx.currentFuncBody.annotationPool[ctx.rel]!;
      required = op === OP.DROP ? width : 2 * width + 1;
    } else {
      return this.stepFast(ctx);
    }
    if (ctx.operand_stack_pointer - ctx.current_operand_stack_base < required) {
      return this.trap(ctx, TRAP_HOST, `Stack underflow at pc ${ctx.ip}`);
    }
    return this.stepFast(ctx);
  }

  // The only implicit splits are a loop head and the end of a block/if.
  // At an explicit transfer the cursor is already inside its destination.
  commitSequentialEntry(ctx: ExecutionContext): HandlerResult {
    // LOOP, non-final END and observation points stay within the current function.
    const index = ctx.current_block_index + 1;
    const next = ctx.current_module_blocks[index];
    if (!next || ctx.ip !== next.headPc) return null;
    assert.equal(next.entryRel, ctx.rel);
    ctx.current_block_index = index;
    return this.dispatchBlockRef(ctx, next);
  }

  private stepFast(ctx: ExecutionContext): HandlerResult {
    const opcode = ctx.mod.bytes[ctx.mod.codeSectionOffset + ctx.ip]!;
    if (((OPCODE_ATTR_TABLE[opcode] ?? 0) & OP_ATTR_TRAP) === 0) {
      return this.handlers[opcode]!(this, ctx, opcode);
    }
    try {
      return this.handlers[opcode]!(this, ctx, opcode);
    } catch (e) {
      if (e instanceof assert.AssertionError) throw e;
      return this.trap(ctx, TRAP_HOST, e instanceof Error ? e.message : String(e));
    }
  }

  private applyPluginBoundary(ctx: ExecutionContext, act: Exclude<PluginAction, { kind: "block" | "continue" }>): ExecOutcome | null {
    switch (act.kind) {
      case "pause":
        ctx.runtime_flags |= FLAG_PAUSE;
        return { kind: "pause", pc: ctx.ip, reason: act.reason };
      case "yield":
        this.applyHandled(ctx, act);
        return yieldBackedge(ctx);
      case "trap": {
        ctx.ip = act.pc;
        const logId = act.trapCode === TRAP_UNREACHABLE && act.reason === "unreachable" ? 0x0309 : undefined;
        return this.trap(ctx, act.trapCode, act.reason, logId);
      }
      case "handled":
        this.applyHandled(ctx, act);
        return null;
    }
  }

  private applyHandled(ctx: ExecutionContext, act: Extract<PluginAction, { kind: "handled" | "yield" }>): void {
    if (act.nextBlockIndex !== undefined && act.nextBlockIndex !== BLOCK_INDEX_NONE) {
      ctx.syncToBlock(act.nextBlockIndex, act.nextPc, act.nextRel);
    } else if (act.nextRel !== undefined) {
      const block = ctx.current_block;
      assert.ok(block && block.headPc <= act.nextPc && act.nextPc < ctx.currentBlockEnd);
      ctx.ip = act.nextPc;
      ctx.rel = act.nextRel;
    } else {
      assert.ok(ctx.syncRelFromIp(act.nextPc));
    }
  }

  jumpToBlockIndex(ctx: ExecutionContext, blockIdx: number): ExecOutcome | null {
    if (blockIdx === BLOCK_INDEX_NONE) return this.leaveFunction(ctx);
    const blk = ctx.current_module_blocks[blockIdx];
    if (!blk) return this.trap(ctx, TRAP_UNREACHABLE, `Missing block ${blockIdx}`);
    restoreBlockCursor(ctx, blockIdx, blk);
    return this.dispatchBlockRef(ctx, blk);
  }

  // TS keeps the live ip/sp/rel in ctx itself. No snapshot or PC lookup
  // between handlers. Iterate across unlinked traces without JS recursion.
  dispatchBlockRef(ctx: ExecutionContext, block: ModuleBlock): ExecOutcome | null {
    if (this.jitUnobserved === undefined || ctx.moduleCaller) return null;
    for (;;) {
      const ref = block.jit!.cacheReference;
      if (ref >= this.jitUnobserved) return null;
      const act = ref < this.jitSlots
        ? this.plugin.onEnterTrace?.(ctx, ref)
        : this.plugin.onObserveBlock?.(ctx, block);
      if (!act || act.kind === "continue") return null;
      if (act.kind !== "block") return this.applyPluginBoundary(ctx, act);
      // TEST-INTP-101: only a resolved block head can request a new entry.
      const next = ctx.current_module_blocks[act.nextBlockIndex];
      assert.ok(next && ctx.currentFuncBody.startPc <= next.headPc && next.headPc < ctx.currentFuncBody.endPc);
      restoreBlockCursor(ctx, act.nextBlockIndex, next);
      block = next;
    }
  }

  applyBranch(ctx: ExecutionContext, targetBlockIndex: number, rw: number): ExecOutcome | null {
    const sourcePc = ctx.ip;
    const targetBlock = targetBlockIndex === BLOCK_INDEX_NONE ? null : ctx.current_module_blocks[targetBlockIndex];
    if (targetBlock === undefined) return this.trap(ctx, TRAP_UNREACHABLE, `Unresolved branch target ${targetBlockIndex} at pc ${sourcePc}`);
    // Function exits retain only their results. A block's entry includes them.
    const height = targetBlock === null ? rw : targetBlock.entryStackWords;
    const top = ctx.current_operand_stack_base + height;
    if (height < rw || top > ctx.operand_stack_pointer) {
      return this.trap(ctx, TRAP_UNREACHABLE, `Stack underflow at branch pc ${sourcePc}`);
    }
    compactResult(ctx, top - rw, rw);
    if (targetBlock === null) return this.leaveFunction(ctx);
    restoreBlockCursor(ctx, targetBlockIndex, targetBlock);
    const isLoop = targetBlock.headPc <= sourcePc;
    if (!isLoop) return this.dispatchBlockRef(ctx, targetBlock);
    // Commit the taken edge before the target trace can execute another iteration.
    ctx.loop_jump_count += 1;
    if (ctx.loop_jump_count >= ctx.loop_jump_threshold) {
      ctx.loop_jump_count = 0;
      return yieldBackedge(ctx);
    }
    return this.dispatchBlockRef(ctx, targetBlock);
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
    assert.ok(block, "Missing caller block");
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
        restoreSuccessor(ctx);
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
      // Keep the same call IDs with and without a ring in a profiled runtime.
      const correlationId = this.sequence ? this.nextCorrelation() : 0;
      const call = this.ringEvents && { moduleId: ctx.mod.moduleId, functionId: funcIndex, guestPc: callPc, correlationId };
      this.ringEvents?.record({ kind: EVENT_KIND_HOST_CALL_ENTER, ...call });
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
        this.ringEvents?.record({ kind: EVENT_KIND_HOST_CALL_EXIT, ...call, value: reason });
      }
      if (!res.ok) return this.trap(ctx, TRAP_HOST, res.error, unresolved ? 0x0305 : undefined, funcIndex, callPc);
      if (res.value.kind === "ipc_wait") {
        const { resume } = res.value;
        ctx.resumeIpc = () => {
          const errno = resume();
          if (errno === undefined) return yieldAt(ctx, YIELD_REASON.ipcWait);
          ctx.resumeIpc = undefined;
          this.ringEvents?.record({ kind: EVENT_KIND_HOST_CALL_EXIT, ...call, value: 0 });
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
      const returnIndex = ctx.current_block!.nextBlockIndex;
      const returnBlock = ctx.current_module_blocks[returnIndex]!;
      assert.equal(returnBlock.entryStackWords, nextOpBase - ctx.current_operand_stack_base + wordCount(type.results));
      const frame = packCallFrame(ctx.func_index, returnIndex);
      ctx.call_stack[ctx.call_stack_pointer++] = frame;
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
    const entryBlock = ctx.current_module_blocks[body.entryBlockIndex]!;
    restoreBlockCursor(ctx, body.entryBlockIndex, entryBlock);
    if (this.events) {
      const calls = ctx.eventCalls!;
      const corr = this.nextCorrelation();
      calls.ids[ctx.call_stack_base + calls.depth++] = corr;
      this.events.record({
        kind: EVENT_KIND_FUNCTION_ENTER,
        moduleId: ctx.mod.moduleId,
        functionId: funcIndex,
        guestPc: body.startPc,
        correlationId: corr,
      });
    }
    return this.dispatchBlockRef(ctx, entryBlock);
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
    if (this.events) {
      const calls = ctx.eventCalls!;
      const exitCorr = calls.depth > 0 ? calls.ids[ctx.call_stack_base + --calls.depth]! : 0;
      this.events.record({
        kind: EVENT_KIND_FUNCTION_EXIT,
        moduleId: ctx.mod.moduleId,
        functionId: exitingFunc,
        guestPc: ctx.ip,
        correlationId: exitCorr,
        value: 0,
      });
    }
    const type = getFuncType(ctx.mod, exitingFunc);
    const results = type?.results ?? [];
    const resultWords = wordCount(results);
    if (ctx.call_stack_pointer === ctx.call_stack_base) {
      return this.finishRoot(ctx, results, resultWords);
    }
    const frame = ctx.call_stack[--ctx.call_stack_pointer]!;
    const functionIndex = frameFunctionIndex(frame);
    const caller = ctx.current_module_functions[functionIndex - ctx.mod.importedFuncCount]!;
    const returnIndex = frameReturnBlockIndex(frame);
    const returnBlock = ctx.current_module_blocks[returnIndex]!;
    ctx.local_stack_pointer = ctx.current_local_base;
    ctx.current_local_base = ctx.local_stack_pointer - caller.localSlotCount;
    assert.ok(ctx.current_local_base >= ctx.local_stack_base);
    compactResult(ctx, ctx.current_operand_stack_base, resultWords);
    // The post-call block height includes results and excludes discarded words.
    ctx.current_operand_stack_base = ctx.operand_stack_pointer - returnBlock.entryStackWords;
    assert.ok(ctx.current_operand_stack_base >= ctx.operand_stack_base);
    ctx.func_index = functionIndex;
    ctx.current_code_size = caller.endPc - caller.startPc;
    restoreBlockCursor(ctx, returnIndex, returnBlock);
    return this.dispatchReturn(ctx);
  }

  trap(ctx: ExecutionContext, trapCode: TrapCode, reason: string, logId = trapLogId(trapCode), detail = 0, pc = ctx.ip): ExecOutcome {
    if (logId !== undefined) this.logger?.logEvent(LOG_LEVEL_ERROR, logId, pc, detail, 0);
    const fault = { kind: "trap" as const, moduleId: ctx.mod.moduleId, functionId: ctx.func_index, pc, trapCode, reason };
    this.ringEvents?.record({ kind: EVENT_KIND_TRAP, moduleId: fault.moduleId, functionId: fault.functionId, guestPc: fault.pc, value: trapCode });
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
    if (!this.events) return;
    const calls = ctx.eventCalls!;
    const activeDepth = calls.depth;
    while (calls.depth > 0) {
      const depth = --calls.depth;
      const frame = depth + 1 < activeDepth ? ctx.call_stack[ctx.call_stack_base + depth]! : undefined;
      this.events.record({
        kind: EVENT_KIND_FUNCTION_EXIT, moduleId: ctx.mod.moduleId,
        functionId: frame === undefined ? ctx.func_index : frameFunctionIndex(frame),
        guestPc: frame === undefined ? ctx.ip : ctx.current_module_blocks[frameReturnBlockIndex(frame)]!.headPc,
        correlationId: calls.ids[ctx.call_stack_base + depth]!, value: reason,
      });
    }
  }

  private haltedOutcome(ctx: ExecutionContext): ExecOutcome {
    if (ctx.fault) return ctx.fault;
    if ((ctx.runtime_flags & FLAG_EXIT) !== 0) return { kind: "exit", code: ctx.exit_code };
    return { kind: "returned", values: [] };
  }
}
