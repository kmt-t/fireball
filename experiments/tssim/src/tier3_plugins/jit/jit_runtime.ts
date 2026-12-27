import { EVENT_FLAG_JIT, EVENT_KIND_JIT_ENTER, EVENT_KIND_JIT_EXIT, type RuntimeEventSink } from "../../tier2_runtime/observability.ts";
import type { SystemConfig } from "../../tier1_core/config.ts";
import { BitSet, RingBuffer } from "../../tier1_core/containers.ts";
import {
  TRAP_DIV_ZERO,
  TRAP_INT_OVERFLOW,
  TRAP_OOB_ACCESS,
  TRAP_OPERAND_STACK_CAPACITY,
  TRAP_OWNER_MISMATCH,
  TRAP_UNREACHABLE,
  TRAP_UNSUPPORTED,
  type ExecutionContext,
  type TrapCode,
} from "../../tier2_runtime/execution_context.ts";
import { execNumericOnWordStack } from "../../tier2_runtime/numeric_ops.ts";
import type { Result, TaskId } from "../../tier1_core/types.ts";
import type { MemoryTrap, VmmioSpace } from "../../tier2_runtime/vmmio.ts";
import {
  BLOCK_INDEX_NONE,
  JIT_REF_OBSERVED,
  JIT_REF_UNOBSERVED,
  type ExecutionPlugin,
  type PluginAction,
} from "../../tier2_runtime/plugin.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import type { BasicBlock, FunctionBody, WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { FC_SUBOP, isBlockTerminatorOpcode, OP, skipImmediate, VALTYPE_F64, VALTYPE_I64 } from "../../tier2_runtime/wasm/opcodes.ts";
import {
  API_SLOT_BACKEDGE,
  API_SLOT_BULK_MEMORY,
  API_SLOT_DIV_S,
  API_SLOT_DIV_U,
  API_SLOT_GLOBAL_GET,
  API_SLOT_GLOBAL_SET,
  API_SLOT_MEM_LOAD,
  API_SLOT_MEM_STORE,
  API_SLOT_MEMORY_GROW,
  API_SLOT_NUMERIC_TRAP,
  API_SLOT_POPCNT,
  API_SLOT_REM_S,
  API_SLOT_REM_U,
  API_SLOT_UNREACHABLE,
  CommonCodeRegion,
  EXIT_SLOT,
  JIT_CARD_SHIFT,
  MAX_RESIDENT_SLOTS,
  ThreeBankCodeCache,
  type CachedTraceEntry,
} from "./jit_cache.ts";
import {
  compileBasicBlockTrace,
  compileLoopTrace,
  instantiateCommonBoundTrace,
  planBasicBlockTrace,
  type CompiledTrace,
} from "./jit_compiler.ts";

/**
 * Tier 3 JIT runtime manager aligned with jit_runtime.md & jit_abi.md §4-5:
 * - Static benefit scoring + module-wide candidate bitmap (`{JIT_StaticBenefitScoring}`).
 * - `attachModule` initializes CommonCodeRegion and wires the single shared Runtime API
 *   dispatcher returning `1` (continue) or `0` (abort straight to `EXIT_SLOT`).
 * - Handles `TRAP_UNREACHABLE`, `TRAP_DIV_ZERO`, `TRAP_INT_OVERFLOW`, `global.get/set` (i32/i64/f32/f64),
 *   `i32.popcnt`, `memory.grow`, and `{JIT_BackedgeYield}` (no fake call/return abort stubs).
 * - ZERO Map/Set, ZERO `if (measureInstructions)` on hot execution.
 */
export const JIT_SCORE_THRESHOLD = 9;

function popcnt32(x: number): number {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

const OPCODE_BENEFIT_TABLE: Int8Array = (() => {
  const t = new Int8Array(256);
  for (let op = OP.I32_EQZ; op <= OP.I32_GE_U; op += 1) t[op] = 6;
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) t[op] = 3;
  for (let op = OP.I64_EQZ; op <= OP.F64_PROMOTE_F32; op += 1) t[op] = 3;
  const assign = (ops: readonly number[], score: number): void => {
    for (const op of ops) t[op] = score;
  };
  assign([
    OP.I32_LOAD, OP.I32_LOAD8_S, OP.I32_LOAD8_U, OP.I32_LOAD16_S, OP.I32_LOAD16_U,
    OP.I32_STORE, OP.I32_STORE8, OP.I32_STORE16,
  ], 5);
  assign([OP.I32_ADD, OP.I32_SUB, OP.I32_AND, OP.I32_OR, OP.I32_XOR, OP.I32_SHL, OP.I32_SHR_S, OP.I32_SHR_U], 7);
  assign([OP.I32_MUL, OP.I32_CLZ, OP.I32_CTZ, OP.I32_CONST, OP.I64_CONST, OP.F32_CONST, OP.F64_CONST, OP.LOCAL_GET, OP.LOCAL_SET, OP.LOCAL_TEE], 6);
  assign([OP.I32_ROTL, OP.I32_ROTR, OP.I32_REM_S, OP.I32_REM_U], 5);
  assign([OP.I32_DIV_S, OP.I32_DIV_U, OP.GLOBAL_GET, OP.GLOBAL_SET, OP.MEMORY_SIZE, OP.SELECT, OP.DROP, OP.NOP], 4);
  assign([OP.BLOCK, OP.LOOP, OP.ELSE, OP.END], 0);
  assign([OP.CALL, OP.CALL_INDIRECT], -1);
  assign([OP.MEMORY_GROW, OP.PREFIX_FC], -2);
  t[OP.UNREACHABLE] = -8;
  return t;
})();

export function opcodeBenefitScore(opcode: number): number {
  return OPCODE_BENEFIT_TABLE[opcode] ?? 0;
}

type JitMemLoaderFn = (m: VmmioSpace, common: CommonCodeRegion, addr: number, tid: TaskId | undefined) => MemoryTrap | null;
type JitMemStorerFn = (m: VmmioSpace, common: CommonCodeRegion, addr: number, tid: TaskId | undefined) => MemoryTrap | null;

const JIT_TRAP_WORDS = new Uint32Array(4);
const JIT_TRAP_SP = { sp: 0 };

function isI64DivRemOp(op: number): boolean {
  return op >= OP.I64_DIV_S && op <= OP.I64_REM_U;
}

function isF64TruncOp(op: number): boolean {
  return op === OP.I32_TRUNC_F64_S || op === OP.I32_TRUNC_F64_U || op === OP.I64_TRUNC_F64_S || op === OP.I64_TRUNC_F64_U;
}

function isI64ResultTrapOp(op: number): boolean {
  return isI64DivRemOp(op) || (op >= OP.I64_TRUNC_F32_S && op <= OP.I64_TRUNC_F64_U);
}

const JIT_MEM_LOADERS: (JitMemLoaderFn | undefined)[] = (() => {
  const t = new Array<JitMemLoaderFn | undefined>(256);
  const put32 = (op: number, read: (m: VmmioSpace, a: number, tid: TaskId | undefined) => Result<number, MemoryTrap>, conv: (v: number) => number): void => {
    t[op] = (m, c, a, tid) => { const r = read(m, a, tid); if (!r.ok) return r.error; c.apiResI32.value = conv(r.value); return null; };
  };
  const put64 = <T extends number | bigint>(op: number, read: (m: VmmioSpace, a: number, tid: TaskId | undefined) => Result<T, MemoryTrap>, conv: (v: T) => bigint): void => {
    t[op] = (m, c, a, tid) => { const r = read(m, a, tid); if (!r.ok) return r.error; c.apiResI64.value = conv(r.value); return null; };
  };
  put32(OP.I32_LOAD, (m, a, tid) => m.loadU32(a, tid), (v) => v | 0);
  put32(OP.F32_LOAD, (m, a, tid) => m.loadU32(a, tid), (v) => v | 0);
  put32(OP.I32_LOAD8_S, (m, a, tid) => m.loadU8(a, tid), (v) => (v << 24) >> 24);
  put32(OP.I32_LOAD8_U, (m, a, tid) => m.loadU8(a, tid), (v) => v);
  put32(OP.I32_LOAD16_S, (m, a, tid) => m.loadU16(a, tid), (v) => (v << 16) >> 16);
  put32(OP.I32_LOAD16_U, (m, a, tid) => m.loadU16(a, tid), (v) => v);
  put64(OP.I64_LOAD, (m, a, tid) => m.loadU64(a, tid), (v) => BigInt.asIntN(64, v));
  put64(OP.F64_LOAD, (m, a, tid) => m.loadU64(a, tid), (v) => BigInt.asIntN(64, v));
  put64(OP.I64_LOAD8_S, (m, a, tid) => m.loadU8(a, tid), (v) => BigInt((v << 24) >> 24));
  put64(OP.I64_LOAD8_U, (m, a, tid) => m.loadU8(a, tid), (v) => BigInt(v));
  put64(OP.I64_LOAD16_S, (m, a, tid) => m.loadU16(a, tid), (v) => BigInt((v << 16) >> 16));
  put64(OP.I64_LOAD16_U, (m, a, tid) => m.loadU16(a, tid), (v) => BigInt(v));
  put64(OP.I64_LOAD32_S, (m, a, tid) => m.loadU32(a, tid), (v) => BigInt(v | 0));
  put64(OP.I64_LOAD32_U, (m, a, tid) => m.loadU32(a, tid), (v) => BigInt(v >>> 0));
  return t;
})();

const JIT_MEM_STORERS: (JitMemStorerFn | undefined)[] = (() => {
  const t = new Array<JitMemStorerFn | undefined>(256);
  const put = (op: number, write: (m: VmmioSpace, c: CommonCodeRegion, a: number, tid: TaskId | undefined) => Result<void, MemoryTrap>): void => {
    t[op] = (m, c, a, tid) => { const r = write(m, c, a, tid); return r.ok ? null : r.error; };
  };
  put(OP.I32_STORE, (m, c, a, tid) => m.storeU32(a, Number(c.apiArg1I32.value) >>> 0, tid));
  put(OP.F32_STORE, (m, c, a, tid) => m.storeU32(a, Number(c.apiArg1I32.value) >>> 0, tid));
  put(OP.I32_STORE8, (m, c, a, tid) => m.storeU8(a, Number(c.apiArg1I32.value) | 0, tid));
  put(OP.I32_STORE16, (m, c, a, tid) => m.storeU16(a, Number(c.apiArg1I32.value) | 0, tid));
  put(OP.I64_STORE, (m, c, a, tid) => m.storeU64(a, BigInt.asUintN(64, BigInt(c.apiArg0I64.value)), tid));
  put(OP.F64_STORE, (m, c, a, tid) => m.storeU64(a, BigInt.asUintN(64, BigInt(c.apiArg0I64.value)), tid));
  put(OP.I64_STORE8, (m, c, a, tid) => m.storeU8(a, Number(BigInt.asUintN(8, BigInt(c.apiArg0I64.value))), tid));
  put(OP.I64_STORE16, (m, c, a, tid) => m.storeU16(a, Number(BigInt.asUintN(16, BigInt(c.apiArg0I64.value))), tid));
  put(OP.I64_STORE32, (m, c, a, tid) => m.storeU32(a, Number(BigInt.asUintN(32, BigInt(c.apiArg0I64.value))), tid));
  return t;
})();

function isBlockTerminator(opcode: number): boolean {
  return isBlockTerminatorOpcode(opcode);
}

function markFunctionCandidates(mod: WasmModuleView, body: FunctionBody, bitmap: BitSet): void {
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI64(), next: c.offset };
  };

  let pc = body.startPc;
  let blockHead = pc;
  let blockScore = 0;
  const flush = (endPc: number): void => {
    const card = blockHead >>> JIT_CARD_SHIFT;
    if (endPc - blockHead >= 2 && blockScore >= JIT_SCORE_THRESHOLD && card < bitmap.size) {
      bitmap.set(card, true);
    }
    blockHead = endPc;
    blockScore = 0;
  };
  while (pc < body.endPc) {
    const opcode = codeBytes[pc]!;
    const nextPc = skipImmediate(codeBytes, pc + 1, opcode, readU32At, readI32At, readI64At);
    if (opcode === OP.LOOP && pc > blockHead) flush(pc);
    blockScore += opcodeBenefitScore(opcode);
    pc = nextPc;
    if (isBlockTerminator(opcode)) flush(pc);
  }
  if (pc > blockHead) flush(pc);
}

export function buildModuleCandidateBitmap(mod: WasmModuleView): BitSet {
  const cardCount = Math.max(1, Math.ceil(Math.max(1, mod.codeSectionSize) / (1 << JIT_CARD_SHIFT)));
  const bitmap = new BitSet(cardCount);
  for (const fn of mod.functions) markFunctionCandidates(mod, fn, bitmap);
  return bitmap;
}

export interface JitStats {
  compilations: number;
  compileFailures: number;
  traceHits: number;
  chainHits: number;
  apiCalls: number;
  skippedLowScoreBlocks: number;
  staticInstructionsTotal: number;
  dynamicInstructionsTotal: bigint;
  bodyBytesTotal: number;
  codeBytesTotal: number;
  staticApiOpsTotal: number;
  rpnExprsCompiled: number;
  rpnElemsCompiled: number;
  rpnSkippedBytes: number;
}

export interface JitPluginOptions {
  readonly events?: RuntimeEventSink;
  readonly measureInstructions?: boolean;
  readonly enableRpn?: boolean;
  readonly compileMode?: "eager" | "idle";
}

export interface HistoryAnalysis {
  readonly topBlockIndex: number;
  readonly topPc: number;
  readonly count: number;
}

interface HistoryEntry {
  readonly blockIndex: number;
  readonly pc: number;
}

type PendingAbort =
  | null
  | { readonly kind: "trap"; readonly trapCode: TrapCode; readonly reason: string; readonly pc: number }
  | { readonly kind: "yield"; readonly nextPc: number; readonly nextRel: number; readonly nextBlockIndex: number };

type TraceRunner = (ctx: ExecutionContext, slot: number) => PluginAction;

export class Wasm32JitPlugin implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private readonly measureInstructions: boolean;
  private readonly enableRpn: boolean;
  private readonly compileMode: "eager" | "idle";
  private readonly runTrace: TraceRunner;
  private readonly slotTraces: (CompiledTrace | undefined)[] = new Array<CompiledTrace | undefined>(MAX_RESIDENT_SLOTS).fill(undefined);
  private readonly history: RingBuffer<HistoryEntry>;
  private mod: WasmModuleView | null = null;
  private guestMemory: WebAssembly.Memory | null = null;
  private activeCtx: ExecutionContext | null = null;
  private pendingAbort: PendingAbort = null;
  private common: CommonCodeRegion | null = null;
  private cache: ThreeBankCodeCache | null = null;
  private hotCounts: Uint8Array = new Uint8Array(0);
  private failedMask: BitSet = new BitSet(1);
  readonly stats: JitStats = {
    compilations: 0,
    compileFailures: 0,
    traceHits: 0,
    chainHits: 0,
    apiCalls: 0,
    skippedLowScoreBlocks: 0,
    staticInstructionsTotal: 0,
    dynamicInstructionsTotal: 0n,
    bodyBytesTotal: 0,
    codeBytesTotal: 0,
    staticApiOpsTotal: 0,
    rpnExprsCompiled: 0,
    rpnElemsCompiled: 0,
    rpnSkippedBytes: 0,
  };

  constructor(config: SystemConfig, options: JitPluginOptions = {}) {
    this.config = config;
    this.measureInstructions = options.measureInstructions ?? false;
    this.enableRpn = options.enableRpn ?? true;
    this.compileMode = options.compileMode ?? "eager";
    this.history = new RingBuffer<HistoryEntry>(config.jitHistoryCapacity);
    const runner: TraceRunner = this.measureInstructions
      ? (ctx, slot) => this.runInstrumented(ctx, slot)
      : (ctx, slot) => this.runPlain(ctx, slot);
    const events = options.events;
    this.runTrace = events ? (ctx, slot) => {
      const span = { moduleId: ctx.mod.moduleId, flags: EVENT_FLAG_JIT, functionId: ctx.func_index };
      events.record({ kind: EVENT_KIND_JIT_ENTER, ...span, guestPc: ctx.ip });
      let action: PluginAction | undefined;
      let exitReason = 0;
      try {
        action = runner(ctx, slot);
        if (action.kind === "trap") exitReason = action.trapCode;
        else if (action.kind === "yield") exitReason = 1;
        return action;
      } catch (e) {
        exitReason = 2;
        throw e;
      } finally {
        const guestPc = action?.kind === "trap" ? action.pc :
          action && "nextPc" in action ? action.nextPc : ctx.ip;
        events.record({ kind: EVENT_KIND_JIT_EXIT, ...span, guestPc, value: exitReason });
      }
    } : runner;
  }

  get codeCache(): ThreeBankCodeCache | null {
    return this.cache;
  }

  get commonCode(): CommonCodeRegion | null {
    return this.common;
  }

  private trapFromApi(trapCode: TrapCode, reason: string, pc: number): number {
    this.pendingAbort = { kind: "trap", trapCode, reason, pc };
    return 0;
  }

  private apiMemLoad(ctx: ExecutionContext, common: CommonCodeRegion, opcode: number, addr: number, pc: number): number {
    const loader = JIT_MEM_LOADERS[opcode];
    if (!loader) return this.trapFromApi(TRAP_OOB_ACCESS, "oob_access", pc);
    const errTrap = loader(ctx.memory, common, addr, ctx.caller_task_id);
    if (errTrap !== null) {
      return this.trapFromApi(errTrap === "owner_mismatch" ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS, errTrap, pc);
    }
    return 1;
  }

  private apiMemStore(ctx: ExecutionContext, common: CommonCodeRegion, opcode: number, addr: number, pc: number): number {
    const storer = JIT_MEM_STORERS[opcode];
    if (!storer) return this.trapFromApi(TRAP_OOB_ACCESS, "oob_access", pc);
    const errTrap = storer(ctx.memory, common, addr, ctx.caller_task_id);
    if (errTrap !== null) {
      return this.trapFromApi(errTrap === "owner_mismatch" ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS, errTrap, pc);
    }
    return 1;
  }

  private apiNumericTrap(common: CommonCodeRegion, opcode: number, pc: number): number {
    JIT_TRAP_SP.sp = 0;
    if (isI64DivRemOp(opcode)) {
      const a = BigInt.asUintN(64, BigInt(common.apiArg0I64.value));
      JIT_TRAP_WORDS[0] = Number(a & 0xffff_ffffn) >>> 0;
      JIT_TRAP_WORDS[1] = Number(a >> 32n) >>> 0;
      JIT_TRAP_WORDS[2] = Number(common.apiArg0I32.value) >>> 0;
      JIT_TRAP_WORDS[3] = Number(common.apiArg1I32.value) >>> 0;
      JIT_TRAP_SP.sp = 4;
    } else if (isF64TruncOp(opcode)) {
      const u = BigInt.asUintN(64, BigInt(common.apiArg0I64.value));
      JIT_TRAP_WORDS[0] = Number(u & 0xffff_ffffn) >>> 0;
      JIT_TRAP_WORDS[1] = Number(u >> 32n) >>> 0;
      JIT_TRAP_SP.sp = 2;
    } else {
      JIT_TRAP_WORDS[0] = Number(common.apiArg0I32.value) >>> 0;
      JIT_TRAP_SP.sp = 1;
    }
    const rc = execNumericOnWordStack(opcode, JIT_TRAP_WORDS, JIT_TRAP_SP);
    if (rc !== 0) {
      const code = rc === 1 ? TRAP_DIV_ZERO : rc === 2 ? TRAP_INT_OVERFLOW : TRAP_UNSUPPORTED;
      const reason = rc === 1 ? "integer divide by zero" : rc === 2 ? "integer overflow" : "invalid conversion to integer";
      return this.trapFromApi(code, reason, pc);
    }
    if (isI64ResultTrapOp(opcode)) {
      const lo = BigInt(JIT_TRAP_WORDS[0]! >>> 0);
      const hi = BigInt(JIT_TRAP_WORDS[1]! >>> 0);
      common.apiResI64.value = BigInt.asIntN(64, (hi << 32n) | lo);
    } else {
      common.apiResI32.value = JIT_TRAP_WORDS[0]! | 0;
    }
    return 1;
  }

  private apiGlobalGet(ctx: ExecutionContext, common: CommonCodeRegion, idx: number, pc: number): number {
    const def = ctx.mod.globals[idx];
    const val = ctx.globals[idx];
    if (!def || val === undefined) return this.trapFromApi(TRAP_UNREACHABLE, `global.get OOB: ${idx}`, pc);
    if (typeof val === "bigint") common.apiResI64.value = val;
    else common.apiResI32.value = val;
    return 1;
  }

  private apiGlobalSet(ctx: ExecutionContext, common: CommonCodeRegion, idx: number, pc: number): number {
    const def = ctx.mod.globals[idx];
    if (!def || idx >= ctx.globals.length) return this.trapFromApi(TRAP_UNREACHABLE, `global.set OOB: ${idx}`, pc);
    ctx.globals[idx] = def.valType === VALTYPE_I64 || def.valType === VALTYPE_F64
      ? BigInt(common.apiArg0I64.value) : Number(common.apiArg0I32.value) >>> 0;
    return 1;
  }

  private apiDivRem(common: CommonCodeRegion, apiSlot: number, pc: number): number {
    const signed = apiSlot === API_SLOT_DIV_S || apiSlot === API_SLOT_REM_S;
    const isDiv = apiSlot === API_SLOT_DIV_S || apiSlot === API_SLOT_DIV_U;
    const a = signed ? Number(common.apiArg0I32.value) | 0 : Number(common.apiArg0I32.value) >>> 0;
    const b = signed ? Number(common.apiArg1I32.value) | 0 : Number(common.apiArg1I32.value) >>> 0;
    if (b === 0) return this.trapFromApi(TRAP_DIV_ZERO, "integer divide by zero", pc);
    if (apiSlot === API_SLOT_DIV_S && a === -2147483648 && b === -1) {
      return this.trapFromApi(TRAP_INT_OVERFLOW, "integer overflow", pc);
    }
    common.apiResI32.value = isDiv ? (signed ? Math.trunc(a / b) | 0 : ((a / b) >>> 0) | 0) : (a % b) | 0;
    return 1;
  }

  private apiBackedge(ctx: ExecutionContext, trace: CompiledTrace): number {
    const nextCount = ctx.loop_jump_count + 1;
    if (nextCount < ctx.loop_jump_threshold) {
      ctx.loop_jump_count = nextCount;
      return 1;
    }
    ctx.loop_jump_count = 0;
    const loopBlock = ctx.current_module_blocks[trace.blockIndex];
    this.pendingAbort = {
      kind: "yield",
      nextPc: trace.loopPc,
      nextRel: loopBlock ? loopBlock.entryRel : 0,
      nextBlockIndex: trace.blockIndex,
    };
    return 0;
  }

  private apiBulkMemory(ctx: ExecutionContext, common: CommonCodeRegion, sub: number, pc: number): number {
    const dst = Number(common.apiArg0I32.value) >>> 0;
    const arg = Number(common.apiArg1I32.value) >>> 0;
    const len = Number(common.apiResI32.value) >>> 0;
    const result = sub === FC_SUBOP.MEMORY_COPY
      ? ctx.memory.copyMemory(dst, arg, len, ctx.memory.vdmaHandler, ctx.caller_task_id)
      : ctx.memory.fillRam(dst, arg, len);
    if (result.ok) return 1;
    const trap = result.error === "owner_mismatch" ? TRAP_OWNER_MISMATCH : TRAP_OOB_ACCESS;
    return this.trapFromApi(trap, result.error, pc);
  }

  private handleRuntimeApi(apiSlot: number, packedRec: number): number {
    const ctx = this.activeCtx!;
    const common = this.common!;
    const trace = this.slotTraces[packedRec >>> 8]!;
    const rec = trace.apiRecords[packedRec & 0xff]!;
    this.stats.apiCalls += 1;

    if (apiSlot === API_SLOT_UNREACHABLE) return this.trapFromApi(TRAP_UNREACHABLE, "unreachable", rec.sourceIp);
    if (apiSlot === API_SLOT_GLOBAL_GET) return this.apiGlobalGet(ctx, common, rec.imm, rec.sourceIp);
    if (apiSlot === API_SLOT_GLOBAL_SET) return this.apiGlobalSet(ctx, common, rec.imm, rec.sourceIp);
    if (apiSlot >= API_SLOT_DIV_S && apiSlot <= API_SLOT_REM_U) return this.apiDivRem(common, apiSlot, rec.sourceIp);
    if (apiSlot === API_SLOT_POPCNT) { common.apiResI32.value = popcnt32(Number(common.apiArg0I32.value)); return 1; }
    if (apiSlot === API_SLOT_MEMORY_GROW) {
      common.apiResI32.value = ctx.memory.grow(Number(common.apiArg0I32.value) >>> 0) | 0;
      ctx.syncMemorySize();
      return 1;
    }
    if (apiSlot === API_SLOT_BACKEDGE) return this.apiBackedge(ctx, trace);
    if (apiSlot === API_SLOT_NUMERIC_TRAP) return this.apiNumericTrap(common, rec.imm, rec.sourceIp);
    return this.dispatchMemoryApi(ctx, common, apiSlot, rec);
  }

  private dispatchMemoryApi(ctx: ExecutionContext, common: CommonCodeRegion, apiSlot: number, rec: CompiledTrace["apiRecords"][number]): number {
    if (apiSlot === API_SLOT_BULK_MEMORY) return this.apiBulkMemory(ctx, common, rec.imm, rec.sourceIp);
    if (apiSlot === API_SLOT_MEM_LOAD || apiSlot === API_SLOT_MEM_STORE) {
      const addr = (Number(common.apiArg0I32.value) >>> 0) + (rec.aux ?? 0);
      return apiSlot === API_SLOT_MEM_LOAD
        ? this.apiMemLoad(ctx, common, rec.imm, addr, rec.sourceIp)
        : this.apiMemStore(ctx, common, rec.imm, addr, rec.sourceIp);
    }
    return this.trapFromApi(TRAP_UNREACHABLE, `Invalid API slot ${apiSlot}`, rec.sourceIp);
  }

  private handleEvict(mod: WasmModuleView, victim: CachedTraceEntry): void {
    const trace = this.slotTraces[victim.slotId];
    this.slotTraces[victim.slotId] = undefined;
    this.common?.clearSlot(victim.slotId);
    if (trace) {
      const card = trace.loopPc >>> this.config.jitCardShift;
      this.hotCounts[card] = 0;
      const block = mod.blocks[trace.blockIndex];
      if (block) block.jitCacheReference = JIT_REF_OBSERVED;
    }
  }

  attachModule(mod: WasmModuleView, memory: WebAssembly.Memory): void {
    this.mod = mod;
    this.guestMemory = memory;
    this.slotTraces.fill(undefined);
    this.history.clear();
    const candidateBitmap = buildModuleCandidateBitmap(mod);
    const cardCount = Math.max(1, (mod.codeSectionSize >>> this.config.jitCardShift) + 1);
    this.hotCounts = new Uint8Array(cardCount);
    this.failedMask = new BitSet(cardCount);
    this.common = new CommonCodeRegion({
      maxCodeBytes: this.config.jitCommonCodeBytes,
      apiDispatch: (slot, packedRec) => this.handleRuntimeApi(slot, packedRec),
    });
    this.cache = new ThreeBankCodeCache(
      this.config.jitBankSize,
      mod.codeSectionSize,
      {
        onEvict: (victim) => this.handleEvict(mod, victim),
        onLink: (src, dst) => this.common?.setChainTarget(src, dst),
        onUnlink: (src) => this.common?.setChainTarget(src, EXIT_SLOT),
        onAltLink: (src, dst) => this.common?.setAltChainTarget(src, dst),
        onAltUnlink: (src) => this.common?.setAltChainTarget(src, EXIT_SLOT),
      },
      this.config.jitInboundBuckets,
      Math.min(MAX_RESIDENT_SLOTS, this.config.jitNumBuffers * this.config.jitBankEntryCapacity),
      this.config.jitAgingStepUnits,
      this.config.jitAgingStepScanBytes,
      this.config.jitNumBuffers,
      this.config.jitBankEntryCapacity,
      this.config.jitMaxInboundChainsPerBank,
    );
    for (const block of mod.blocks) {
      if (block.loopEndPc === 0 && planBasicBlockTrace(mod, block, this.enableRpn) === null) continue;
      const card = block.headPc >>> JIT_CARD_SHIFT;
      if (card < candidateBitmap.size && candidateBitmap.get(card)) {
        block.jitCacheReference = JIT_REF_OBSERVED;
      } else {
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.skippedLowScoreBlocks += 1;
      }
    }
  }

  private linkOutbound(trace: CompiledTrace, entry: CachedTraceEntry, mod: WasmModuleView): void {
    if (trace.exitKind === 2 || trace.spillWordCount > 0) return;
    const next = mod.blocks[trace.exitBlockIndex];
    if (next?.funcIndex === trace.funcIndex && this.slotTraces[next.jitCacheReference]?.loopPc === trace.exitPc) {
      this.cache!.linkChain(entry.slotId, next.jitCacheReference);
    }
    if (trace.exitKind !== 3) return;
    const taken = mod.blocks[trace.takenBlockIndex];
    if (taken?.funcIndex === trace.funcIndex && this.slotTraces[taken.jitCacheReference]?.loopPc === trace.takenPc) {
      this.cache!.linkAltChain(entry.slotId, taken.jitCacheReference);
    }
  }

  private tryLinkTraceNeighbors(mod: WasmModuleView, trace: CompiledTrace, entry: CachedTraceEntry): void {
    const cache = this.cache!;
    this.linkOutbound(trace, entry, mod);
    // Inbound links from already-resident traces
    cache.forEachResident((candidate) => {
      if (candidate.slotId === entry.slotId) return;
      const prevTrace = this.slotTraces[candidate.slotId];
      if (!prevTrace || prevTrace.funcIndex !== trace.funcIndex || prevTrace.exitKind === 2 || prevTrace.spillWordCount > 0) return;
      if (prevTrace.exitBlockIndex === trace.blockIndex && prevTrace.exitPc === trace.loopPc) {
        cache.linkChain(candidate.slotId, entry.slotId);
      }
      if (prevTrace.exitKind === 3 && prevTrace.takenBlockIndex === trace.blockIndex && prevTrace.takenPc === trace.loopPc) {
        cache.linkAltChain(candidate.slotId, entry.slotId);
      }
    });
  }

  onEnterTrace(ctx: ExecutionContext, slot: number): PluginAction {
    return this.runTrace(ctx, slot);
  }

  /**
   * B-36: Analyze execution history ring using fixed-capacity counters (zero Map/Set).
   */
  analyzeHistory(): HistoryAnalysis | null {
    const mod = this.mod;
    if (!mod || this.history.isEmpty) return null;
    const blockCount = Math.max(1, mod.blocks.length);
    const counts = new Uint16Array(blockCount);
    let topBlockIndex = -1;
    let topPc = 0;
    let topCount = 0;
    for (let n = this.history.length; n > 0; n -= 1) {
      const ev = this.history.pop()!;
      this.history.push(ev);
      if (ev.blockIndex < 0 || ev.blockIndex >= blockCount) continue;
      const next = counts[ev.blockIndex]! + 1;
      counts[ev.blockIndex] = next;
      const blk = mod.blocks[ev.blockIndex];
      if (blk && blk.jitCacheReference === JIT_REF_OBSERVED && next > topCount) {
        topCount = next;
        topBlockIndex = ev.blockIndex;
        topPc = ev.pc;
      }
    }
    return topBlockIndex >= 0 ? { topBlockIndex, topPc, count: topCount } : null;
  }

  /**
   * B-37: Compile hot candidates during COOS idle hook.
   */
  compileIdle(): number {
    if (!this.cache || !this.mod) return 0;
    const before = this.stats.compilations;
    const analysis = this.analyzeHistory();
    if (analysis && analysis.count >= this.config.jitHotThreshold) {
      this.cache.enqueueHot(analysis.topPc, analysis.topBlockIndex);
    }
    this.drainCompileQueue();
    return this.stats.compilations - before;
  }

  onObserveBlock(ctx: ExecutionContext, block: BasicBlock): PluginAction {
    const cache = this.cache!;
    cache.markExecuted(block.headPc);
    if (this.compileMode === "idle") {
      this.history.push({ blockIndex: block.blockIndex, pc: block.headPc });
    }
    const card = block.headPc >>> this.config.jitCardShift;
    if (card < this.failedMask.size && this.failedMask.get(card)) return { kind: "continue" };
    const nextCount = Math.min(255, (this.hotCounts[card] ?? 0) + 1);
    this.hotCounts[card] = nextCount;
    if (nextCount < this.config.jitHotThreshold) return { kind: "continue" };
    if (!cache.enqueueHot(block.headPc, block.blockIndex) && cache.isCompileQueueFull) {
      this.drainCompileQueue();
      cache.enqueueHot(block.headPc, block.blockIndex);
    }
    if (this.compileMode === "idle") return { kind: "continue" };
    this.drainCompileQueue();
    const compiledSlot = block.jitCacheReference;
    return compiledSlot < JIT_REF_UNOBSERVED ? this.runTrace(ctx, compiledSlot) : { kind: "continue" };
  }

  onLoopBackedge(ctx: ExecutionContext, loopBlockIndex: number, loopPc: number): PluginAction {
    const block = ctx.current_module_blocks[loopBlockIndex];
    if (!block) return { kind: "continue" };
    const ref = block.jitCacheReference;
    if (ref < JIT_REF_UNOBSERVED) return this.runTrace(ctx, ref);
    if (ref === JIT_REF_OBSERVED) return this.onObserveBlock(ctx, block);
    void loopPc;
    return { kind: "continue" };
  }

  onTrap(): void {
    // no-op
  }

  private drainCompileQueue(): void {
    const cache = this.cache!;
    const common = this.common!;
    const mod = this.mod!;
    const mem = this.guestMemory!;

    while (true) {
      const targetBlockIdx = cache.popCompileRequest();
      if (targetBlockIdx === undefined) break;
      const block = mod.blocks[targetBlockIdx];
      if (!block) continue;
      const card = block.headPc >>> this.config.jitCardShift;
      if (card < this.failedMask.size && this.failedMask.get(card)) continue;
      if (block.jitCacheReference < JIT_REF_UNOBSERVED) continue;

      const slotId = cache.peekNextSlot();
      const opts = {
        withInstrumentation: this.measureInstructions,
        maxBodyBytes: this.config.jitMaxBodyBytes,
        enableRpn: this.enableRpn,
      };
      let compiled =
        block.loopEndPc > 0
          ? compileLoopTrace(mod, block, slotId, this.config.maxTraceInstructions, this.config.maxLinearMemoryPages, common, opts)
          : compileBasicBlockTrace(mod, block, slotId, this.config.maxTraceInstructions, this.config.maxLinearMemoryPages, common, opts);
      // B-39/B-40/B-41: If whole-loop compilation fails (call/br_table/nested loop),
      // compile the loop header's straight prefix up to the boundary.
      if (!compiled.ok && block.loopEndPc > 0 && compiled.error === "unsupported_opcode") {
        compiled = compileBasicBlockTrace(mod, block, slotId, this.config.maxTraceInstructions, this.config.maxLinearMemoryPages, common, opts, true);
      }
      if (!compiled.ok) {
        if (card < this.failedMask.size) this.failedMask.set(card, true);
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.compileFailures += 1;
        continue;
      }

      const trace = compiled.value;
      const runFn = instantiateCommonBoundTrace(trace, slotId, mem, common, this.measureInstructions);
      if (!runFn) {
        if (card < this.failedMask.size) this.failedMask.set(card, true);
        block.jitCacheReference = JIT_REF_UNOBSERVED;
        this.stats.compileFailures += 1;
        continue;
      }

      const entry = cache.insert(trace.loopPc, trace.endPc + 1, trace.codeBytes, {
        stackWords: trace.spillWordCount,
        frameDepth: block.entryStackWords,
      });
      this.slotTraces[entry.slotId] = trace;
      block.jitCacheReference = entry.slotId;
      common.registerSlot(entry.slotId, runFn);
      this.tryLinkTraceNeighbors(mod, trace, entry);

      this.stats.compilations += 1;
      this.stats.staticInstructionsTotal += trace.staticInstructions;
      this.stats.bodyBytesTotal += trace.bodyBytes;
      this.stats.codeBytesTotal += trace.codeBytes;
      this.stats.staticApiOpsTotal += trace.apiRecords.length;
      this.stats.rpnExprsCompiled += trace.rpnExprCount;
      this.stats.rpnElemsCompiled += trace.rpnElemCount;
      this.stats.rpnSkippedBytes += trace.rpnSkippedBytes;
    }
  }

  private finishExecution(ctx: ExecutionContext, lastTrace: CompiledTrace): PluginAction {
    const abort = this.pendingAbort;
    this.pendingAbort = null;
    this.activeCtx = null;
    if (abort !== null) {
      if (abort.kind === "trap") {
        return { kind: "trap", trapCode: abort.trapCode, reason: abort.reason, pc: abort.pc };
      }
      return {
        kind: "yield",
        nextPc: abort.nextPc,
        nextRel: abort.nextRel,
        nextBlockIndex: abort.nextBlockIndex,
      };
    }
    if (lastTrace.spillWordCount > 0) {
      if (ctx.operand_stack_pointer + lastTrace.spillWordCount > ctx.operand_stack_limit) {
        return {
          kind: "trap",
          trapCode: TRAP_OPERAND_STACK_CAPACITY,
          reason: "operand stack overflow on JIT spill",
          pc: lastTrace.pendingPc,
        };
      }
      const common = this.common!;
      for (let w = 0; w < lastTrace.spillWordCount; w += 1) {
        ctx.pushWord(Number(common.getSpillGlobal(w).value) >>> 0);
      }
    }
    if (lastTrace.exitKind === 2) {
      return {
        kind: "handled",
        nextPc: lastTrace.pendingPc,
        nextRel: lastTrace.pendingRel,
        nextBlockIndex: lastTrace.pendingBlockIndex,
      };
    }
    if (lastTrace.exitKind === 3 && this.common?.lastBranchTaken) {
      return {
        kind: "handled",
        nextPc: lastTrace.takenPc,
        nextRel: lastTrace.takenRel,
        nextBlockIndex: lastTrace.takenBlockIndex,
      };
    }
    return {
      kind: "handled",
      nextPc: lastTrace.exitPc,
      nextRel: lastTrace.exitRel,
      nextBlockIndex: lastTrace.exitBlockIndex,
    };
  }

  private executeTrace(ctx: ExecutionContext, startSlot: number, common: CommonCodeRegion): CompiledTrace {
    const startTrace = this.slotTraces[startSlot]!;
    this.activeCtx = ctx;
    this.pendingAbort = null;
    for (let i = 0; i < startTrace.mappedLocals.length; i += 1) {
      const local = startTrace.mappedLocals[i]!;
      local.global.value = ctx.readLocalBits(i);
    }
    const lastSlot = common.enterTrace(startSlot);
    const lastTrace = this.slotTraces[lastSlot]!;
    for (let i = 0; i < lastTrace.mappedLocals.length; i += 1) {
      const local = lastTrace.mappedLocals[i]!;
      ctx.writeLocalBits(i, local.global.value);
    }
    return lastTrace;
  }

  flush(): void {
    if (this.mod) {
      for (const block of this.mod.blocks) {
        block.jitCacheReference = JIT_REF_UNOBSERVED;
      }
    }
    this.slotTraces.fill(undefined);
    this.history.clear();
    this.hotCounts = new Uint8Array(0);
    this.failedMask = new BitSet(0);
    this.cache = null;
    this.common = null;
    this.activeCtx = null;
    this.pendingAbort = null;
  }

  dispose(): void {
    this.flush();
    this.mod = null;
    this.guestMemory = null;
  }

  private runPlain(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    const lastTrace = this.executeTrace(ctx, startSlot, common);
    this.stats.traceHits += 1;
    return this.finishExecution(ctx, lastTrace);
  }

  private runInstrumented(ctx: ExecutionContext, startSlot: number): PluginAction {
    const common = this.common!;
    common.dynCounterGlobal.value = 0n;
    common.chainHopsGlobal.value = 0;
    const lastTrace = this.executeTrace(ctx, startSlot, common);
    const hops = Number(common.chainHopsGlobal.value);
    this.stats.dynamicInstructionsTotal += common.dynCounterGlobal.value as bigint;
    this.stats.traceHits += hops;
    this.stats.chainHits += hops > 1 ? hops - 1 : 0;
    return this.finishExecution(ctx, lastTrace);
  }
}
