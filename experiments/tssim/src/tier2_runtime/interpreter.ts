import type { SystemConfig } from "../tier1_core/config.ts";
import type { TaskId } from "../tier1_core/types.ts";
import type { RuntimeEventSink } from "./observability.ts";
import {
  NOOP_EXECUTION_PLUGIN,
  type ExecutionPlugin,
  type ExecutionPluginState,
  type WasmValue,
} from "./plugin.ts";
import type { HostCallBridge } from "./syscall.ts";
import type { VmmioSpace } from "./vmmio.ts";
import { ByteCursor } from "./wasm/leb128.ts";
import {
  findExportedFunc,
  getFuncType,
  type FuncType,
  type FunctionBody,
  type WasmModuleView,
} from "./wasm/module.ts";
import { FC_SUBOP, OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I64 } from "./wasm/opcodes.ts";

export interface ControlFrame {
  readonly kind: "block" | "loop" | "if" | "func";
  readonly startPc: number;
  readonly endPc: number;
  readonly stackHeight: number;
  readonly hasResult: boolean;
}

export interface CallFrame {
  readonly returnPc: number;
  readonly returnFuncIndex: number;
  readonly locals: WasmValue[];
  readonly controlDepth: number;
  readonly stackBase: number;
  readonly hasResult: boolean;
}

export type ExecOutcome =
  | { readonly kind: "returned"; readonly values: readonly WasmValue[] }
  | { readonly kind: "yield"; readonly pc: number }
  | { readonly kind: "pause"; readonly pc: number; readonly reason: string }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "trap"; readonly pc: number; readonly reason: string };

export class ExecutionState implements ExecutionPluginState {
  readonly mod: WasmModuleView;
  readonly codeBytes: Uint8Array;
  readonly memory: VmmioSpace;
  readonly globals: WasmValue[];
  readonly table: (number | null)[];
  pc = 0;
  funcIndex = 0;
  locals: WasmValue[] = [];
  stack: WasmValue[] = [];
  readonly callStack: CallFrame[] = [];
  readonly controlStack: ControlFrame[] = [];
  backedgesRemaining: number;
  callerTaskId: TaskId | undefined;
  halted = false;
  exitCode: number | null = null;
  lastTrap: string | null = null;

  constructor(mod: WasmModuleView, memory: VmmioSpace, config: SystemConfig, callerTaskId?: TaskId) {
    this.mod = mod;
    this.codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
    this.memory = memory;
    this.globals = mod.globals.map((g) => g.initValue);
    this.table = new Array<number | null>(mod.tableSize).fill(null);
    for (const elem of mod.elements) {
      for (let i = 0; i < elem.funcIndices.length; i += 1) {
        if (elem.offset + i < this.table.length) {
          this.table[elem.offset + i] = elem.funcIndices[i]!;
        }
      }
    }
    this.backedgesRemaining = config.loopBackedgeYieldThreshold;
    this.callerTaskId = callerTaskId;
  }

  get currentFuncBody(): FunctionBody {
    const idx = this.funcIndex - this.mod.importedFuncCount;
    const body = this.mod.functions[idx];
    if (!body) throw new Error(`Invalid active function index: ${this.funcIndex}`);
    return body;
  }
}

function asI32(v: WasmValue): number {
  return typeof v === "bigint" ? Number(BigInt.asIntN(32, v)) | 0 : v | 0;
}
function asU32(v: WasmValue): number {
  return asI32(v) >>> 0;
}
function asI64(v: WasmValue): bigint {
  return typeof v === "bigint" ? BigInt.asIntN(64, v) : BigInt.asIntN(64, BigInt(v | 0));
}
function asF32(v: WasmValue): number {
  return Math.fround(typeof v === "bigint" ? Number(v) : v);
}
function asF64(v: WasmValue): number {
  return typeof v === "bigint" ? Number(v) : v;
}

function defaultZeroForValType(vt: number): WasmValue {
  return vt === VALTYPE_I64 ? 0n : 0;
}

function popcnt32(x: number): number {
  let v = x >>> 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) | 0;
}

function ctz32(x: number): number {
  const v = x | 0;
  if (v === 0) return 32;
  return 31 - Math.clz32(v & -v);
}

function typesEqual(a: FuncType, b: FuncType): boolean {
  return (
    a.params.length === b.params.length &&
    a.results.length === b.results.length &&
    a.params.every((p, i) => p === b.params[i]) &&
    a.results.every((r, i) => r === b.results[i])
  );
}

function truncSatI32S(x: number): number {
  if (Number.isNaN(x)) return 0;
  if (x >= 2147483647) return 2147483647;
  if (x <= -2147483648) return -2147483648;
  return Math.trunc(x) | 0;
}
function truncSatI32U(x: number): number {
  if (Number.isNaN(x) || x <= 0) return 0;
  if (x >= 4294967295) return 0xffffffff;
  return Math.trunc(x) >>> 0;
}
function truncSatI64S(x: number): bigint {
  if (Number.isNaN(x)) return 0n;
  if (x >= 9223372036854775807) return 9223372036854775807n;
  if (x <= -9223372036854775808) return -9223372036854775808n;
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}
function truncSatI64U(x: number): bigint {
  if (Number.isNaN(x) || x <= 0) return 0n;
  if (x >= 18446744073709551615) return BigInt.asIntN(64, 18446744073709551615n);
  return BigInt.asIntN(64, BigInt(Math.trunc(x)));
}

/**
 * Tier 2 MVP + {WasmFCSubset} Interpreter decoupled from JIT/Debugger via ExecutionPlugin.
 */
export class WasmInterpreter {
  private readonly config: SystemConfig;
  private readonly hostCalls: HostCallBridge;
  private readonly events: RuntimeEventSink;
  private readonly plugin: ExecutionPlugin;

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
  }

  prepareCall(state: ExecutionState, funcIndex: number, args: readonly WasmValue[]): ExecOutcome | null {
    const type = getFuncType(state.mod, funcIndex);
    if (!type) return this.trap(state, `Unknown function index: ${funcIndex}`);
    if (args.length !== type.params.length) {
      return this.trap(state, `Argument count mismatch for func ${funcIndex}`);
    }
    state.stack.length = 0;
    state.callStack.length = 0;
    state.controlStack.length = 0;
    state.halted = false;
    state.exitCode = null;
    state.lastTrap = null;
    state.backedgesRemaining = this.config.loopBackedgeYieldThreshold;

    const entered = this.enterFunction(state, funcIndex, args, true);
    if (entered) return entered;
    return null;
  }

  prepareExportCall(state: ExecutionState, exportName: string, args: readonly WasmValue[]): ExecOutcome | null {
    const fnIdx = findExportedFunc(state.mod, exportName);
    if (fnIdx === null) {
      return this.trap(state, `Exported function not found: ${exportName}`);
    }
    return this.prepareCall(state, fnIdx, args);
  }

  run(state: ExecutionState, maxSteps = 1_000_000): ExecOutcome {
    if (state.halted) {
      if (state.lastTrap !== null) return { kind: "trap", pc: state.pc, reason: state.lastTrap };
      if (state.exitCode !== null) return { kind: "exit", code: state.exitCode };
      return { kind: "returned", values: [...state.stack] };
    }
    state.backedgesRemaining = this.config.loopBackedgeYieldThreshold;
    for (let i = 0; i < maxSteps; i += 1) {
      const stepRes = this.stepOne(state);
      if (stepRes !== null) return stepRes;
    }
    return { kind: "yield", pc: state.pc };
  }

  stepOne(state: ExecutionState): ExecOutcome | null {
    if (state.halted) {
      if (state.lastTrap !== null) return { kind: "trap", pc: state.pc, reason: state.lastTrap };
      if (state.exitCode !== null) return { kind: "exit", code: state.exitCode };
      return { kind: "returned", values: [...state.stack] };
    }

    const pluginAction = this.plugin.beforeInstruction(state);
    if (pluginAction.kind === "pause") {
      return { kind: "pause", pc: state.pc, reason: pluginAction.reason };
    }
    if (pluginAction.kind === "handled") {
      state.pc = pluginAction.nextPc;
      return null;
    }

    const cursor = new ByteCursor(state.codeBytes, state.pc, state.currentFuncBody.endPc);
    let opcode: number;
    try {
      opcode = cursor.readU8();
    } catch {
      return this.trap(state, `Instruction fetch OOB at pc ${state.pc}`);
    }

    const opPc = state.pc;
    state.pc = cursor.offset;

    const pop = (): WasmValue => {
      const v = state.stack.pop();
      if (v === undefined) throw new Error(`Stack underflow at pc ${opPc}`);
      return v;
    };

    try {
      switch (opcode) {
        case OP.UNREACHABLE:
          return this.trap(state, "unreachable");
        case OP.NOP:
          return null;

        case OP.BLOCK:
        case OP.LOOP:
        case OP.IF: {
          cursor.readU8(); // blocktype already decoded into blockMap
          state.pc = cursor.offset;
          const target = state.currentFuncBody.blockMap.get(opPc);
          if (!target) return this.trap(state, `Missing block map entry at pc ${opPc}`);
          if (state.controlStack.length >= this.config.maxNestingDepth) {
            return this.trap(state, "control stack overflow");
          }
          if (opcode === OP.IF) {
            const cond = asI32(pop());
            if (cond === 0) {
              if (target.elsePc !== null) {
                state.controlStack.push({
                  kind: "if",
                  startPc: opPc,
                  endPc: target.endPc,
                  stackHeight: state.stack.length,
                  hasResult: target.hasResult,
                });
                state.pc = target.elsePc + 1;
              } else {
                state.pc = target.endPc + 1;
              }
              return null;
            }
          }
          state.controlStack.push({
            kind: target.kind,
            startPc: opPc,
            endPc: target.endPc,
            stackHeight: state.stack.length,
            hasResult: target.hasResult,
          });
          if (opcode === OP.LOOP) {
            this.events.emit({ kind: "block_enter", pc: opPc, funcIndex: state.funcIndex });
          }
          return null;
        }

        case OP.ELSE: {
          const frame = state.controlStack.pop();
          if (!frame || frame.kind !== "if") return this.trap(state, "mismatched else");
          state.pc = frame.endPc + 1;
          return null;
        }

        case OP.END: {
          const frame = state.controlStack.pop();
          if (!frame) return this.trap(state, "control stack underflow");
          if (frame.kind === "func") {
            return this.leaveFunction(state);
          }
          return null;
        }

        case OP.BR: {
          const depth = cursor.readU32();
          state.pc = cursor.offset;
          return this.branch(state, depth);
        }

        case OP.BR_IF: {
          const depth = cursor.readU32();
          state.pc = cursor.offset;
          if (asI32(pop()) !== 0) {
            return this.branch(state, depth);
          }
          return null;
        }

        case OP.BR_TABLE: {
          const count = cursor.readU32();
          const targets: number[] = [];
          for (let i = 0; i < count; i += 1) targets.push(cursor.readU32());
          const defaultTarget = cursor.readU32();
          state.pc = cursor.offset;
          const idx = asU32(pop());
          const depth = idx < targets.length ? targets[idx]! : defaultTarget;
          return this.branch(state, depth);
        }

        case OP.RETURN:
          return this.leaveFunction(state);

        case OP.CALL: {
          const calleeIdx = cursor.readU32();
          state.pc = cursor.offset;
          return this.invokeFunction(state, calleeIdx);
        }

        case OP.CALL_INDIRECT: {
          const typeIdx = cursor.readU32();
          cursor.readU32(); // table idx 0
          state.pc = cursor.offset;
          const elemIdx = asU32(pop());
          if (elemIdx >= state.table.length) return this.trap(state, "undefined element");
          const calleeIdx = state.table[elemIdx];
          if (calleeIdx === null || calleeIdx === undefined) return this.trap(state, "uninitialized element");
          const expected = state.mod.types[typeIdx];
          const actual = getFuncType(state.mod, calleeIdx);
          if (!expected || !actual || !typesEqual(expected, actual)) {
            return this.trap(state, "indirect call type mismatch");
          }
          return this.invokeFunction(state, calleeIdx);
        }

        case OP.DROP:
          pop();
          return null;

        case OP.SELECT: {
          const c = asI32(pop());
          const v2 = pop();
          const v1 = pop();
          state.stack.push(c !== 0 ? v1 : v2);
          return null;
        }

        case OP.LOCAL_GET: {
          const idx = cursor.readU32();
          state.pc = cursor.offset;
          const val = state.locals[idx];
          if (val === undefined) return this.trap(state, `local.get OOB: ${idx}`);
          state.stack.push(val);
          return null;
        }

        case OP.LOCAL_SET: {
          const idx = cursor.readU32();
          state.pc = cursor.offset;
          if (idx >= state.locals.length) return this.trap(state, `local.set OOB: ${idx}`);
          state.locals[idx] = pop();
          return null;
        }

        case OP.LOCAL_TEE: {
          const idx = cursor.readU32();
          state.pc = cursor.offset;
          if (idx >= state.locals.length) return this.trap(state, `local.tee OOB: ${idx}`);
          const v = state.stack[state.stack.length - 1];
          if (v === undefined) return this.trap(state, "stack underflow on local.tee");
          state.locals[idx] = v;
          return null;
        }

        case OP.GLOBAL_GET: {
          const idx = cursor.readU32();
          state.pc = cursor.offset;
          const v = state.globals[idx];
          if (v === undefined) return this.trap(state, `global.get OOB: ${idx}`);
          state.stack.push(v);
          return null;
        }

        case OP.GLOBAL_SET: {
          const idx = cursor.readU32();
          state.pc = cursor.offset;
          if (idx >= state.globals.length) return this.trap(state, `global.set OOB: ${idx}`);
          state.globals[idx] = pop();
          return null;
        }

        case OP.MEMORY_SIZE:
          cursor.readU32();
          state.pc = cursor.offset;
          state.stack.push(state.memory.pageCount);
          return null;

        case OP.MEMORY_GROW: {
          cursor.readU32();
          state.pc = cursor.offset;
          const delta = asU32(pop());
          state.stack.push(state.memory.grow(delta));
          return null;
        }

        case OP.I32_CONST:
          state.stack.push(cursor.readI32());
          state.pc = cursor.offset;
          return null;
        case OP.I64_CONST:
          state.stack.push(cursor.readI64());
          state.pc = cursor.offset;
          return null;
        case OP.F32_CONST:
          state.stack.push(cursor.readF32());
          state.pc = cursor.offset;
          return null;
        case OP.F64_CONST:
          state.stack.push(cursor.readF64());
          state.pc = cursor.offset;
          return null;

        case OP.I32_EQZ:
          state.stack.push(asI32(pop()) === 0 ? 1 : 0);
          return null;
        case OP.I32_EQ: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a === b ? 1 : 0);
          return null;
        }
        case OP.I32_NE: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a !== b ? 1 : 0);
          return null;
        }
        case OP.I32_LT_S: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a < b ? 1 : 0);
          return null;
        }
        case OP.I32_LT_U: {
          const b = asU32(pop()), a = asU32(pop());
          state.stack.push(a < b ? 1 : 0);
          return null;
        }
        case OP.I32_GT_S: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a > b ? 1 : 0);
          return null;
        }
        case OP.I32_GT_U: {
          const b = asU32(pop()), a = asU32(pop());
          state.stack.push(a > b ? 1 : 0);
          return null;
        }
        case OP.I32_LE_S: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a <= b ? 1 : 0);
          return null;
        }
        case OP.I32_LE_U: {
          const b = asU32(pop()), a = asU32(pop());
          state.stack.push(a <= b ? 1 : 0);
          return null;
        }
        case OP.I32_GE_S: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a >= b ? 1 : 0);
          return null;
        }
        case OP.I32_GE_U: {
          const b = asU32(pop()), a = asU32(pop());
          state.stack.push(a >= b ? 1 : 0);
          return null;
        }
        case OP.I32_CLZ:
          state.stack.push(Math.clz32(asU32(pop())));
          return null;
        case OP.I32_CTZ:
          state.stack.push(ctz32(asI32(pop())));
          return null;
        case OP.I32_POPCNT:
          state.stack.push(popcnt32(asI32(pop())));
          return null;
        case OP.I32_ADD: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push((a + b) | 0);
          return null;
        }
        case OP.I32_SUB: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push((a - b) | 0);
          return null;
        }
        case OP.I32_MUL: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(Math.imul(a, b));
          return null;
        }
        case OP.I32_DIV_S: {
          const b = asI32(pop()), a = asI32(pop());
          if (b === 0) return this.trap(state, "integer divide by zero");
          if (a === -2147483648 && b === -1) return this.trap(state, "integer overflow");
          state.stack.push(Math.trunc(a / b) | 0);
          return null;
        }
        case OP.I32_DIV_U: {
          const b = asU32(pop()), a = asU32(pop());
          if (b === 0) return this.trap(state, "integer divide by zero");
          state.stack.push((a / b) >>> 0 | 0);
          return null;
        }
        case OP.I32_REM_S: {
          const b = asI32(pop()), a = asI32(pop());
          if (b === 0) return this.trap(state, "integer divide by zero");
          state.stack.push((a % b) | 0);
          return null;
        }
        case OP.I32_REM_U: {
          const b = asU32(pop()), a = asU32(pop());
          if (b === 0) return this.trap(state, "integer divide by zero");
          state.stack.push((a % b) | 0);
          return null;
        }
        case OP.I32_AND: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a & b);
          return null;
        }
        case OP.I32_OR: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a | b);
          return null;
        }
        case OP.I32_XOR: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a ^ b);
          return null;
        }
        case OP.I32_SHL: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a << (b & 31));
          return null;
        }
        case OP.I32_SHR_S: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push(a >> (b & 31));
          return null;
        }
        case OP.I32_SHR_U: {
          const b = asI32(pop()), a = asI32(pop());
          state.stack.push((a >>> (b & 31)) | 0);
          return null;
        }
        case OP.I32_ROTL: {
          const b = asI32(pop()) & 31, a = asU32(pop());
          state.stack.push(((a << b) | (a >>> ((32 - b) & 31))) | 0);
          return null;
        }
        case OP.I32_ROTR: {
          const b = asI32(pop()) & 31, a = asU32(pop());
          state.stack.push(((a >>> b) | (a << ((32 - b) & 31))) | 0);
          return null;
        }

        case OP.I64_EQZ:
          state.stack.push(asI64(pop()) === 0n ? 1 : 0);
          return null;
        case OP.I64_EQ: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a === b ? 1 : 0);
          return null;
        }
        case OP.I64_NE: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a !== b ? 1 : 0);
          return null;
        }
        case OP.I64_LT_S: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a < b ? 1 : 0);
          return null;
        }
        case OP.I64_LT_U: {
          const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop()));
          state.stack.push(a < b ? 1 : 0);
          return null;
        }
        case OP.I64_GT_S: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a > b ? 1 : 0);
          return null;
        }
        case OP.I64_GT_U: {
          const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop()));
          state.stack.push(a > b ? 1 : 0);
          return null;
        }
        case OP.I64_LE_S: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a <= b ? 1 : 0);
          return null;
        }
        case OP.I64_LE_U: {
          const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop()));
          state.stack.push(a <= b ? 1 : 0);
          return null;
        }
        case OP.I64_GE_S: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(a >= b ? 1 : 0);
          return null;
        }
        case OP.I64_GE_U: {
          const b = BigInt.asUintN(64, asI64(pop())), a = BigInt.asUintN(64, asI64(pop()));
          state.stack.push(a >= b ? 1 : 0);
          return null;
        }
        case OP.I64_ADD: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a + b));
          return null;
        }
        case OP.I64_SUB: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a - b));
          return null;
        }
        case OP.I64_MUL: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a * b));
          return null;
        }
        case OP.I64_AND: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a & b));
          return null;
        }
        case OP.I64_OR: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a | b));
          return null;
        }
        case OP.I64_XOR: {
          const b = asI64(pop()), a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a ^ b));
          return null;
        }
        case OP.I64_SHL: {
          const b = asI64(pop()) & 63n, a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a << b));
          return null;
        }
        case OP.I64_SHR_S: {
          const b = asI64(pop()) & 63n, a = asI64(pop());
          state.stack.push(BigInt.asIntN(64, a >> b));
          return null;
        }
        case OP.I64_SHR_U: {
          const b = asI64(pop()) & 63n, a = BigInt.asUintN(64, asI64(pop()));
          state.stack.push(BigInt.asIntN(64, a >> b));
          return null;
        }

        case OP.F32_ADD: {
          const b = asF32(pop()), a = asF32(pop());
          state.stack.push(Math.fround(a + b));
          return null;
        }
        case OP.F32_SUB: {
          const b = asF32(pop()), a = asF32(pop());
          state.stack.push(Math.fround(a - b));
          return null;
        }
        case OP.F32_MUL: {
          const b = asF32(pop()), a = asF32(pop());
          state.stack.push(Math.fround(a * b));
          return null;
        }
        case OP.F32_DIV: {
          const b = asF32(pop()), a = asF32(pop());
          state.stack.push(Math.fround(a / b));
          return null;
        }
        case OP.F64_ADD: {
          const b = asF64(pop()), a = asF64(pop());
          state.stack.push(a + b);
          return null;
        }
        case OP.F64_SUB: {
          const b = asF64(pop()), a = asF64(pop());
          state.stack.push(a - b);
          return null;
        }
        case OP.F64_MUL: {
          const b = asF64(pop()), a = asF64(pop());
          state.stack.push(a * b);
          return null;
        }
        case OP.F64_DIV: {
          const b = asF64(pop()), a = asF64(pop());
          state.stack.push(a / b);
          return null;
        }

        case OP.I32_WRAP_I64:
          state.stack.push(Number(BigInt.asIntN(32, asI64(pop()))) | 0);
          return null;
        case OP.I64_EXTEND_I32_S:
          state.stack.push(BigInt(asI32(pop())));
          return null;
        case OP.I64_EXTEND_I32_U:
          state.stack.push(BigInt(asU32(pop())));
          return null;
        case OP.F32_CONVERT_I32_S:
          state.stack.push(Math.fround(asI32(pop())));
          return null;
        case OP.F32_CONVERT_I32_U:
          state.stack.push(Math.fround(asU32(pop())));
          return null;
        case OP.F64_CONVERT_I32_S:
          state.stack.push(asI32(pop()));
          return null;
        case OP.F64_CONVERT_I32_U:
          state.stack.push(asU32(pop()));
          return null;
        case OP.F32_DEMOTE_F64:
          state.stack.push(Math.fround(asF64(pop())));
          return null;
        case OP.F64_PROMOTE_F32:
          state.stack.push(asF32(pop()));
          return null;

        case OP.PREFIX_FC: {
          const sub = cursor.readU32();
          state.pc = cursor.offset;
          switch (sub) {
            case FC_SUBOP.I32_TRUNC_SAT_F32_S:
              state.stack.push(truncSatI32S(asF32(pop())));
              return null;
            case FC_SUBOP.I32_TRUNC_SAT_F32_U:
              state.stack.push(truncSatI32U(asF32(pop())) | 0);
              return null;
            case FC_SUBOP.I32_TRUNC_SAT_F64_S:
              state.stack.push(truncSatI32S(asF64(pop())));
              return null;
            case FC_SUBOP.I32_TRUNC_SAT_F64_U:
              state.stack.push(truncSatI32U(asF64(pop())) | 0);
              return null;
            case FC_SUBOP.I64_TRUNC_SAT_F32_S:
              state.stack.push(truncSatI64S(asF32(pop())));
              return null;
            case FC_SUBOP.I64_TRUNC_SAT_F32_U:
              state.stack.push(truncSatI64U(asF32(pop())));
              return null;
            case FC_SUBOP.I64_TRUNC_SAT_F64_S:
              state.stack.push(truncSatI64S(asF64(pop())));
              return null;
            case FC_SUBOP.I64_TRUNC_SAT_F64_U:
              state.stack.push(truncSatI64U(asF64(pop())));
              return null;
            case FC_SUBOP.MEMORY_COPY: {
              cursor.readU8(); // dst mem idx 0
              cursor.readU8(); // src mem idx 0
              state.pc = cursor.offset;
              const len = asU32(pop());
              const src = asU32(pop());
              const dst = asU32(pop());
              const r = state.memory.copyWithinRam(dst, src, len);
              return r.ok ? null : this.trap(state, r.error);
            }
            case FC_SUBOP.MEMORY_FILL: {
              cursor.readU8(); // mem idx 0
              state.pc = cursor.offset;
              const len = asU32(pop());
              const val = asI32(pop());
              const dst = asU32(pop());
              const r = state.memory.fillRam(dst, val, len);
              return r.ok ? null : this.trap(state, r.error);
            }
            default:
              return this.trap(state, `Unsupported 0xFC sub-opcode: ${sub}`);
          }
        }

        default: {
          if (opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32) {
            cursor.readU32(); // align hint
            const offset = cursor.readU32();
            state.pc = cursor.offset;
            return this.execMemoryOp(state, opcode, offset, pop);
          }
          return this.trap(state, `Unsupported opcode: 0x${opcode.toString(16)} at pc ${opPc}`);
        }
      }
    } catch (e) {
      return this.trap(state, e instanceof Error ? e.message : String(e));
    }
  }

  private execMemoryOp(
    state: ExecutionState,
    opcode: number,
    offset: number,
    pop: () => WasmValue,
  ): ExecOutcome | null {
    const isStore = opcode >= OP.I32_STORE;
    if (isStore) {
      const val = pop();
      const addr = asU32(pop()) + offset;
      switch (opcode) {
        case OP.I32_STORE: {
          const r = state.memory.storeU32(addr, asU32(val), state.callerTaskId);
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.I64_STORE: {
          const r = state.memory.storeU64(addr, BigInt.asUintN(64, asI64(val)));
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.F32_STORE: {
          const r = state.memory.storeF32(addr, asF32(val));
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.F64_STORE: {
          const r = state.memory.storeF64(addr, asF64(val));
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.I32_STORE8:
        case OP.I64_STORE8: {
          const r = state.memory.storeU8(addr, asI32(val));
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.I32_STORE16:
        case OP.I64_STORE16: {
          const r = state.memory.storeU16(addr, asI32(val));
          return r.ok ? null : this.trap(state, r.error);
        }
        case OP.I64_STORE32: {
          const r = state.memory.storeU32(addr, Number(BigInt.asUintN(32, asI64(val))), state.callerTaskId);
          return r.ok ? null : this.trap(state, r.error);
        }
        default:
          return this.trap(state, `Unsupported store opcode: 0x${opcode.toString(16)}`);
      }
    }

    const addr = asU32(pop()) + offset;
    switch (opcode) {
      case OP.I32_LOAD: {
        const r = state.memory.loadU32(addr, state.callerTaskId);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(r.value | 0);
        return null;
      }
      case OP.I64_LOAD: {
        const r = state.memory.loadU64(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(BigInt.asIntN(64, r.value));
        return null;
      }
      case OP.F32_LOAD: {
        const r = state.memory.loadF32(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(r.value);
        return null;
      }
      case OP.F64_LOAD: {
        const r = state.memory.loadF64(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(r.value);
        return null;
      }
      case OP.I32_LOAD8_S: {
        const r = state.memory.loadU8(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push((r.value << 24) >> 24);
        return null;
      }
      case OP.I32_LOAD8_U: {
        const r = state.memory.loadU8(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(r.value);
        return null;
      }
      case OP.I32_LOAD16_S: {
        const r = state.memory.loadU16(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push((r.value << 16) >> 16);
        return null;
      }
      case OP.I32_LOAD16_U: {
        const r = state.memory.loadU16(addr);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(r.value);
        return null;
      }
      case OP.I64_LOAD32_U: {
        const r = state.memory.loadU32(addr, state.callerTaskId);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(BigInt(r.value >>> 0));
        return null;
      }
      case OP.I64_LOAD32_S: {
        const r = state.memory.loadU32(addr, state.callerTaskId);
        if (!r.ok) return this.trap(state, r.error);
        state.stack.push(BigInt(r.value | 0));
        return null;
      }
      default:
        return this.trap(state, `Unsupported load opcode: 0x${opcode.toString(16)}`);
    }
  }

  private branch(state: ExecutionState, depth: number): ExecOutcome | null {
    const idx = state.controlStack.length - 1 - depth;
    const frame = state.controlStack[idx];
    if (!frame) return this.trap(state, `branch depth OOB: ${depth}`);
    const carry = frame.hasResult && frame.kind !== "loop" ? state.stack.pop() : undefined;
    state.controlStack.length = frame.kind === "loop" ? idx + 1 : idx;
    state.stack.length = frame.stackHeight;
    if (carry !== undefined) state.stack.push(carry);

    if (frame.kind === "loop") {
      state.pc = frame.startPc + 2; // jump right past LOOP + blocktype
      this.events.emit({ kind: "loop_backedge", pc: frame.startPc });
      const act = this.plugin.onLoopBackedge(state, frame.startPc);
      if (act.kind === "pause") {
        return { kind: "pause", pc: state.pc, reason: act.reason };
      }
      if (act.kind === "handled") {
        // The plugin executed the entire loop through its END; exit its control frame.
        state.controlStack.pop();
        state.pc = act.nextPc;
        return null;
      }
      // {ADR_LoopBackedgeYield}: cooperate with COOS at bounded backedge intervals.
      state.backedgesRemaining -= 1;
      if (state.backedgesRemaining <= 0) {
        state.backedgesRemaining = this.config.loopBackedgeYieldThreshold;
        this.events.emit({ kind: "yield", pc: state.pc });
        return { kind: "yield", pc: state.pc };
      }
      return null;
    }

    if (frame.kind === "func") {
      return this.leaveFunction(state);
    }
    state.pc = frame.endPc + 1;
    return null;
  }

  private invokeFunction(state: ExecutionState, funcIndex: number): ExecOutcome | null {
    const type = getFuncType(state.mod, funcIndex);
    if (!type) return this.trap(state, `Unknown function index: ${funcIndex}`);
    const args: WasmValue[] = new Array<WasmValue>(type.params.length);
    for (let i = type.params.length - 1; i >= 0; i -= 1) {
      const v = state.stack.pop();
      if (v === undefined) return this.trap(state, `Stack underflow calling func ${funcIndex}`);
      args[i] = v;
    }

    if (funcIndex < state.mod.importedFuncCount) {
      let seen = 0;
      for (const imp of state.mod.imports) {
        if (imp.kind !== "func") continue;
        if (seen === funcIndex) {
          const res = this.hostCalls.invoke(imp.module, imp.name, args, state.memory);
          if (!res.ok) return this.trap(state, res.error);
          if (res.value.kind === "trap") return this.trap(state, res.value.message);
          if (res.value.kind === "exit") {
            state.halted = true;
            state.exitCode = res.value.code;
            this.events.emit({ kind: "exit", code: res.value.code });
            return { kind: "exit", code: res.value.code };
          }
          if (type.results.length > 0) {
            state.stack.push(
              type.results[0] === VALTYPE_I64 ? BigInt(res.value.value) : res.value.value | 0,
            );
          }
          return null;
        }
        seen += 1;
      }
      return this.trap(state, `Import metadata missing for func ${funcIndex}`);
    }

    return this.enterFunction(state, funcIndex, args, false);
  }

  private enterFunction(
    state: ExecutionState,
    funcIndex: number,
    args: readonly WasmValue[],
    isRoot: boolean,
  ): ExecOutcome | null {
    if (state.callStack.length >= this.config.maxCallDepth) {
      return this.trap(state, "call stack exhausted");
    }
    const localIdx = funcIndex - state.mod.importedFuncCount;
    const body = state.mod.functions[localIdx];
    const type = getFuncType(state.mod, funcIndex);
    if (!body || !type) return this.trap(state, `Missing function body for ${funcIndex}`);

    if (!isRoot) {
      state.callStack.push({
        returnPc: state.pc,
        returnFuncIndex: state.funcIndex,
        locals: state.locals,
        controlDepth: state.controlStack.length,
        stackBase: state.stack.length,
        hasResult: type.results.length > 0,
      });
    }
    const nextLocals: WasmValue[] = [...args];
    for (const vt of body.locals) nextLocals.push(defaultZeroForValType(vt));
    state.funcIndex = funcIndex;
    state.locals = nextLocals;
    state.pc = body.startPc;
    state.controlStack.push({
      kind: "func",
      startPc: body.startPc,
      endPc: body.endPc,
      stackHeight: state.stack.length,
      hasResult: type.results.length > 0,
    });
    this.events.emit({ kind: "func_call", funcIndex });
    return null;
  }

  private leaveFunction(state: ExecutionState): ExecOutcome | null {
    const type = getFuncType(state.mod, state.funcIndex);
    const hasResult = (type?.results.length ?? 0) > 0;
    const retVal = hasResult ? state.stack.pop() : undefined;

    if (state.callStack.length === 0) {
      state.halted = true;
      state.controlStack.length = 0;
      const values = retVal !== undefined ? [retVal] : [];
      return { kind: "returned", values };
    }
    const caller = state.callStack.pop()!;
    state.controlStack.length = caller.controlDepth;
    state.stack.length = caller.stackBase;
    if (retVal !== undefined) state.stack.push(retVal);
    state.pc = caller.returnPc;
    state.funcIndex = caller.returnFuncIndex;
    state.locals = caller.locals;
    return null;
  }

  private trap(state: ExecutionState, reason: string): ExecOutcome {
    state.halted = true;
    state.lastTrap = reason;
    this.events.emit({ kind: "trap", pc: state.pc, reason });
    this.plugin.onTrap(state, reason);
    return { kind: "trap", pc: state.pc, reason };
  }
}

export { VALTYPE_F32, VALTYPE_F64, VALTYPE_I64 };
