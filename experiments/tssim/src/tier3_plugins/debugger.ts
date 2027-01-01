import type { FixedTaskSlot } from "../tier1_core/config.ts";
import type { SystemConfig } from "../tier1_core/config.ts";
import { MutableFlatSetStorage, type ReadOnlyFlatSetView } from "../tier1_core/containers.ts";
import type { CoosKernel } from "../tier1_core/coos.ts";
import { err, ok, type Result, type SchedulerError, type TaskId } from "../tier1_core/types.ts";
import { activeLeaf, type ExecOutcome, type ExecutionContext } from "../tier2_runtime/execution_context.ts";
import { EVENT_KIND_DEBUG_STOP, type RuntimeEventSink } from "../tier2_runtime/observability.ts";
import type { DebugAction, ExecutionPlugin } from "../tier2_runtime/plugin.ts";
import type { VmmioSpace } from "../tier2_runtime/vmmio.ts";

/**
 * Tier 3 Debugger plugin implementing docs/specs/gdb_rsp_protocol.md
 * and docs/components/tier3_plugins/debugger.md:
 * - {DebuggerInterpreterComposition}: Interpreter-only composition (no JIT cache ownership).
 * - {RSPChecksumVerify}: Strict 2-hex modulo-256 checksum check before ACK/dispatch.
 * - {RspFragmentAssembly}: Fragmented frame assembly across multiple recv calls.
 * - State machine: disabled -> stopped -> running -> stopped / terminated.
 * - 20 virtual 32-bit LE registers (0: pc, 1: sp, 2: fp=0, 3: tos, 4..19: local0..15).
 */
export type DebuggerState = "disabled" | "stopped" | "running" | "terminated";
type TaskAction = "step" | "continue" | "stopped";

export interface ExecutionControl {
  readonly atSafePoint: boolean;
  readonly activeExportId: symbol | undefined;
  readonly lastOutcome: ExecOutcome | null;
  readonly executionTrap: Extract<ExecOutcome, { kind: "trap" }> | null;
  readonly currentExecContext: ExecutionContext | null;
  readonly currentMemory: VmmioSpace | null;
  stepInstruction(): ExecOutcome | null;
  resume(maxSteps?: number, continueOnYield?: boolean, yieldOnStepLimit?: boolean): ExecOutcome;
}

export interface DebuggerSink {
  readChunk(): string | null;
  write(data: string): void | number;
  /** A blocked transport takes ownership of the unsent suffix at shutdown. */
  close?(pending: string): void | Promise<void>;
}

interface ShutdownFailures {
  write: boolean;
  close: boolean;
}

// TEST-DBG-28: a late failure must update only this session's diagnostics.
// The transport takes the suffix synchronously, even if completion is deferred.
async function closeTransport(sink: DebuggerSink, pending: string, failures: ShutdownFailures): Promise<void> {
  try {
    if (sink.close) await sink.close(pending);
    else if (pending.length) failures.write = true;
  } catch {
    failures.close = true;
  }
}

export function computeRspChecksum(payload: string): string {
  let sum = 0;
  for (let i = 0; i < payload.length; i += 1) {
    sum = (sum + payload.charCodeAt(i)) & 0xff;
  }
  return sum.toString(16).padStart(2, "0");
}

export function formatRspPacket(payload: string): string {
  return `$${payload}#${computeRspChecksum(payload)}`;
}

function exitReply(outcome: ExecOutcome | null): string {
  const status = outcome?.kind === "exit" ? outcome.code : 0;
  return `W${(status & 255).toString(16).padStart(2, "0")}`;
}

function u32ToLeHex(val: number): string {
  const u = val >>> 0;
  const b0 = (u & 0xff).toString(16).padStart(2, "0");
  const b1 = ((u >>> 8) & 0xff).toString(16).padStart(2, "0");
  const b2 = ((u >>> 16) & 0xff).toString(16).padStart(2, "0");
  const b3 = ((u >>> 24) & 0xff).toString(16).padStart(2, "0");
  return b0 + b1 + b2 + b3;
}

function leHexToU32(hex: string): number | null {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
  const b0 = Number.parseInt(hex.slice(0, 2), 16);
  const b1 = Number.parseInt(hex.slice(2, 4), 16);
  const b2 = Number.parseInt(hex.slice(4, 6), 16);
  const b3 = Number.parseInt(hex.slice(6, 8), 16);
  return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0);
}

function parseStrictHexU32(text: string): number | null {
  if (!/^[0-9a-fA-F]+$/.test(text)) return null;
  const value = Number.parseInt(text, 16);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) return null;
  return value;
}

export class RspFrameAssembler {
  private buffer = "";
  private readonly maxBytes: number;

  constructor(maxBytes = 256) {
    this.maxBytes = maxBytes;
  }

  /** Without new bytes, consume a complete frame already held in the buffer. */
  feed(chunk = ""): { readonly kind: "valid"; readonly payload: string } | { readonly kind: "bad_checksum" } | null {
    this.buffer += chunk;
    if (this.buffer.length > this.maxBytes * 2) {
      const hasStart = this.buffer.includes("$");
      this.buffer = "";
      return hasStart ? { kind: "bad_checksum" } : null;
    }
    const start = this.buffer.indexOf("$");
    if (start === -1) {
      this.buffer = "";
      return null;
    }
    if (start > 0) {
      this.buffer = this.buffer.slice(start);
    }
    const hash = this.buffer.indexOf("#", 1);
    if (hash === -1 || this.buffer.length < hash + 3) {
      return null;
    }
    const payload = this.buffer.slice(1, hash);
    const recvSum = this.buffer.slice(hash + 1, hash + 3).toLowerCase();
    this.buffer = this.buffer.slice(hash + 3);
    if (!/^[0-9a-f]{2}$/.test(recvSum) || recvSum !== computeRspChecksum(payload)) {
      return { kind: "bad_checksum" };
    }
    return { kind: "valid", payload };
  }
}

export interface MemoryAssertion {
  readonly addr: number;
  readonly expected: number;
  readonly label: string;
}

export interface AssertionViolation {
  readonly addr: number;
  readonly expected: number;
  readonly actual: number;
  readonly label: string;
}

export class Debugger implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private sink: DebuggerSink;
  private readonly assembler: RspFrameAssembler;
  private readonly breakpoints: MutableFlatSetStorage;
  private readonly breakpointView: ReadOnlyFlatSetView;
  private readonly assertions: MemoryAssertion[] = [];
  readonly assertionViolations: AssertionViolation[] = [];
  private runtime: ExecutionControl | null = null;
  private events?: RuntimeEventSink;
  private debugState: DebuggerState = "disabled";
  private txPending = "";
  private exitReplyQueued = false;
  private readonly failures: ShutdownFailures = { write: false, close: false };
  private skipBreakpointFor: symbol | undefined;
  private taskId: TaskId | null = null;
  private inTaskSlice = false;
  private continuing: symbol | undefined;
  private readonly taskEntry: () => symbol | undefined;
  private taskControl?: { entry: symbol; action: TaskAction; reply: boolean };
  private continueQuantum = 10_000;
  lastStopSignal = 5; // SIGTRAP

  constructor(config: SystemConfig, sink: DebuggerSink, events?: RuntimeEventSink,
    taskEntry: () => symbol | undefined = () => undefined) {
    this.config = config;
    this.taskEntry = taskEntry;
    this.sink = sink;
    this.events = events;
    this.assembler = new RspFrameAssembler(config.debugPacketSize);
    this.breakpoints = new MutableFlatSetStorage(config.maxBreakpoints);
    this.breakpointView = this.breakpoints.view();
  }

  get state(): DebuggerState {
    return this.debugState;
  }

  get shutdownFailures(): Readonly<ShutdownFailures> {
    return this.failures;
  }

  attach(runtime: ExecutionControl, sink?: DebuggerSink, events?: RuntimeEventSink): Result<void, string> {
    if (this.debugState === "terminated") return err("debugger terminated");
    this.runtime = runtime;
    if (sink) this.sink = sink;
    if (events) this.events = events;
    this.debugState = "stopped";
    return ok(undefined);
  }

  attachRuntime(runtime: ExecutionControl): void {
    this.attach(runtime);
  }

  attachModule(): void {
    // TEST-VSOC-79: the session survives an entry change, its addresses do not.
    if (!this.runtime?.currentExecContext) return;
    this.breakpoints.clear();
    this.skipBreakpointFor = undefined;
    this.assertions.length = 0;
  }

  dispose(): void {
    if (!this.runtime && this.debugState === "terminated") return;
    // TEST-DBG-24: a local final step terminates execution without an RSP reply.
    if (this.runtime && !this.exitReplyQueued) {
      this.txPending += formatRspPacket(exitReply(this.runtime.lastOutcome));
    }
    this.runtime = null;
    this.continuing = undefined;
    this.taskControl = undefined;
    this.skipBreakpointFor = undefined;
    this.debugState = "terminated";
    try {
      while (this.txPending.length > 0) {
        const before = this.txPending.length;
        if (this.queueWrite("") || this.txPending.length === before) break;
      }
    } catch {
      // A throwing write did not acknowledge any more of the pending suffix.
      this.failures.write = true;
    }
    const pending = this.txPending;
    this.txPending = "";
    void closeTransport(this.sink, pending, this.failures);
  }

  private get registerContext(): ExecutionContext | null {
    const root = this.runtime?.currentExecContext;
    return root ? activeLeaf(root) : null;
  }

  private emitStop(reason: number): void {
    const ctx = this.registerContext;
    this.events?.record({
      kind: EVENT_KIND_DEBUG_STOP,
      moduleId: ctx?.fault?.moduleId ?? ctx?.mod.moduleId,
      functionId: ctx?.fault?.functionId ?? ctx?.func_index,
      guestPc: ctx?.fault?.pc ?? ctx?.ip ?? 0,
      value: reason,
    });
  }

  private queueWrite(data: string): boolean {
    // TEST-DBG-32: if write throws, shutdown still owns the entire unacknowledged reply.
    this.txPending += data;
    const written = this.sink.write(this.txPending);
    if (typeof written === "number" && written < this.txPending.length) {
      this.txPending = this.txPending.slice(Math.max(0, written));
      return false;
    }
    this.txPending = "";
    return true;
  }

  /**
   * B-20 / B-57: Bounded memory assertions verified against guest RAM (TEST-DBG-15).
   */
  addMemoryAssertion(addr: number, expected: number, label = ""): boolean {
    if (this.assertions.length >= this.config.maxAssertions) return false;
    this.assertions.push({ addr: addr >>> 0, expected: expected & 0xff, label });
    return true;
  }

  verifyMemoryAssertions(): readonly AssertionViolation[] {
    const mem = this.runtime?.currentMemory;
    if (!mem) return this.assertionViolations;
    for (let i = 0; i < this.assertions.length; i += 1) {
      const a = this.assertions[i]!;
      const got = mem.loadU8(a.addr, undefined);
      if (!got.ok || got.value !== a.expected) {
        this.assertionViolations.push({
          addr: a.addr,
          expected: a.expected,
          actual: got.ok ? got.value : -1,
          label: a.label,
        });
      }
    }
    return this.assertionViolations;
  }

  /**
   * B-16: Register Debugger polling as a cooperative COOS task (`debugger.md` §1).
   */
  registerAsTask(coos: CoosKernel, name = "debugger_task", explicitId?: TaskId | FixedTaskSlot): Result<TaskId, SchedulerError> {
    if (this.taskId !== null && coos.getTaskState(this.taskId) !== "terminated") {
      return ok(this.taskId);
    }
    const res = coos.registerTask(name, "debugger", () => {
      if (this.continuing) {
        this.stepContinueQuantum();
      } else {
        this.inTaskSlice = true;
        try {
          this.poll();
        } finally {
          this.inTaskSlice = false;
        }
      }
      // TEST-DBG-30: the debugger still owns the exit reply after the guest returns.
      return this.debugState === "terminated" && this.txPending.length === 0 ? "done" : "yield";
    }, explicitId);
    if (res.ok) {
      this.taskId = res.value;
    }
    return res;
  }

  // TEST-DBG-27: only the owner may drive this invocation. Keep its task
  // identity across host calls and leave transport I/O to the debugger task.
  taskAction(entry: symbol | undefined): TaskAction | undefined {
    const control = this.taskControl;
    return control && control.entry === entry ? control.action : undefined;
  }

  finishTaskSlice(action: Exclude<TaskAction, "stopped"> | undefined, outcome: ExecOutcome | null): void {
    if (action === "continue" && outcome?.kind === "yield") return;
    if (action === undefined && outcome?.kind !== "pause") return;
    const entry = this.taskEntry();
    const reply = this.taskControl?.reply;
    this.taskControl = entry ? { entry, action: "stopped", reply: false } : undefined;
    this.skipBreakpointFor = undefined;
    if (action === undefined) return;
    if (reply) {
      this.txPending += formatRspPacket(this.finishExecutionCommand(outcome, action === "step" ? 3 : 1));
    } else {
      this.finishLocalStep(outcome);
    }
  }

  private finishExecutionCommand(outcome: ExecOutcome | null, stopReason: 1 | 3): string {
    this.continuing = undefined;
    if (outcome?.kind === "returned" || outcome?.kind === "exit") {
      this.debugState = "terminated";
      this.exitReplyQueued = true;
      return exitReply(outcome);
    }
    this.lastStopSignal = 5;
    this.debugState = "stopped";
    if (outcome?.kind !== "pause" && outcome?.kind !== "trap") this.emitStop(stopReason);
    return "T05thread:01;";
  }

  private stepContinueQuantum(): void {
    // TEST-VSOC-78: keep the session open when the suspended call is replaced.
    if (!this.runtime || this.runtime.activeExportId !== this.continuing) {
      this.continuing = undefined;
      this.skipBreakpointFor = undefined;
      this.debugState = "stopped";
      this.queueWrite(formatRspPacket("E01"));
      return;
    }
    const outcome = this.runtime.resume(this.continueQuantum, false, true);
    if (outcome.kind === "yield") return;
    this.queueWrite(formatRspPacket(this.finishExecutionCommand(outcome, 1)));
  }

  addBreakpoint(pc: number): boolean {
    return this.breakpoints.insert(pc >>> 0);
  }

  removeBreakpoint(pc: number): boolean {
    return this.breakpoints.remove(pc >>> 0);
  }

  beforeInstruction(ctx: ExecutionContext): DebugAction {
    // TEST-DBG-29: a host return may finish the old call without visiting this hook.
    const skip = this.skipBreakpointFor;
    if (skip !== undefined) {
      this.skipBreakpointFor = undefined;
      if (skip === this.runtime?.activeExportId) return { kind: "continue" };
    }
    if (this.breakpointView.contains(ctx.ip)) {
      this.lastStopSignal = 5;
      this.debugState = "stopped";
      this.emitStop(1);
      return { kind: "pause", reason: "breakpoint" };
    }
    return { kind: "continue" };
  }

  onTrap(): void {
    this.lastStopSignal = 5;
    this.debugState = "stopped";
    this.emitStop(2);
  }

  private beginResume(entry: symbol): void {
    this.debugState = "running";
    // TEST-DBG-31: a suspended child runs first, outside the root's breakpoint hook.
    this.skipBreakpointFor = this.runtime?.currentExecContext?.suspendedChild ? undefined : entry;
  }

  /** For a task-owned entry the step runs on its next turn, without an RSP reply. */
  stepInstruction(): ExecOutcome | null {
    if (!this.runtime?.atSafePoint || this.continuing) return null;
    if (this.runtime.executionTrap) return this.runtime.executionTrap;
    const entry = this.runtime.activeExportId;
    if (!entry || this.taskPending()) return null;
    this.beginResume(entry);
    if (this.taskEntry() === entry) {
      this.taskControl = { entry, action: "step", reply: false };
      return null;
    }
    const outcome = this.runtime.stepInstruction();
    this.finishLocalStep(outcome);
    return outcome;
  }

  private finishLocalStep(outcome: ExecOutcome | null): void {
    this.debugState = outcome && (outcome.kind === "returned" || outcome.kind === "exit") ? "terminated" : "stopped";
    if (this.debugState === "stopped") this.emitStop(3);
  }

  private taskPending(): boolean {
    const control = this.taskControl;
    if (!control || control.action === "stopped") return false;
    if (control.entry === this.runtime?.activeExportId && control.entry === this.taskEntry()) return true;
    this.taskControl = undefined;
    this.skipBreakpointFor = undefined;
    this.debugState = "stopped";
    if (control.reply) this.txPending += formatRspPacket("E01");
    return false;
  }

  /**
   * Poll the injected DebuggerSink, flush any pending partial transmit suffix,
   * and process at most one framed RSP packet.
   */
  poll(): boolean {
    if (!this.runtime?.atSafePoint || this.continuing || this.taskPending()) return false;
    const pending = this.txPending.length > 0;
    if (pending && !this.queueWrite("")) return true;
    if (this.debugState === "terminated") return pending;
    // A single transport read may have completed more than one frame.
    let frame = this.assembler.feed();
    if (frame === null) {
      const chunk = this.sink.readChunk();
      if (chunk === null) return false;
      frame = this.assembler.feed(chunk);
      if (frame === null) return false;
    }
    if (frame.kind === "bad_checksum") {
      this.queueWrite("-");
      return true;
    }
    const response = this.dispatch(frame.payload);
    if (response === null) {
      this.queueWrite("+");
    } else {
      this.queueWrite("+" + formatRspPacket(response));
    }
    return true;
  }

  private readReg(regIdx: number, ctx = this.registerContext): number | null {
    if (!ctx || !Number.isInteger(regIdx) || regIdx < 0 || regIdx >= 20) return null;
    if (regIdx === 0) return (ctx.fault?.pc ?? ctx.ip) >>> 0;
    if (regIdx === 1) return (ctx.operand_stack_pointer - ctx.current_operand_stack_base) >>> 0;
    if (regIdx === 2) return 0; // fp is fixed to 0
    if (regIdx === 3) {
      if (ctx.operand_stack_pointer <= ctx.current_operand_stack_base) return 0;
      return (ctx.operandStackWords[ctx.operand_stack_pointer - 1] ?? 0) >>> 0;
    }
    return ctx.readLocalWord(regIdx - 4) >>> 0;
  }

  // TEST-DBG-33 / trap immutability: yield and trap own the saved execution position.
  private canWritePc(ctx: ExecutionContext, pc: number): boolean {
    const currentPc = (ctx.fault?.pc ?? ctx.ip) >>> 0;
    return (pc >>> 0) === currentPc || (
      !this.runtime?.executionTrap
      && this.runtime?.lastOutcome?.kind !== "trap"
      && this.runtime?.lastOutcome?.kind !== "yield"
    );
  }

  private writeReg(regIdx: number, val: number, ctx = this.registerContext): boolean {
    if (!ctx || !Number.isInteger(regIdx) || regIdx < 0 || regIdx >= 20) return false;
    if (regIdx === 0) {
      const currentPc = (ctx.fault?.pc ?? ctx.ip) >>> 0;
      if (!this.canWritePc(ctx, val)) return false;
      return (val >>> 0) === currentPc || ctx.syncRelFromIp(val);
    }
    if (regIdx === 1) {
      const nextSp = ctx.current_operand_stack_base + (val >>> 0);
      if (nextSp > ctx.operand_stack_limit) return false;
      if (nextSp > ctx.operand_stack_pointer) {
        ctx.operandStackWords.fill(0, ctx.operand_stack_pointer, nextSp);
      }
      ctx.operand_stack_pointer = nextSp;
      return true;
    }
    if (regIdx === 2) {
      return val === 0; // fp write only allows 0
    }
    if (regIdx === 3) {
      if (ctx.operand_stack_pointer <= ctx.current_operand_stack_base) return val === 0;
      ctx.operandStackWords[ctx.operand_stack_pointer - 1] = val >>> 0;
      return true;
    }
    const offset = ctx.localWordOffset(regIdx - 4);
    if (offset === undefined) return false;
    ctx.localStackWords[ctx.current_local_base + offset] = val >>> 0;
    return true;
  }

  private handleReadRegs(): string {
    const ctx = this.registerContext;
    let hex = "";
    for (let i = 0; i < 20; i += 1) hex += u32ToLeHex(this.readReg(i, ctx) ?? 0);
    return hex;
  }

  private validateWriteReg(ctx: ExecutionContext, index: number, val: number, nextSp: number): boolean {
    if (index === 0) return this.canWritePc(ctx, val);
    if (index === 1) return nextSp <= ctx.operand_stack_limit;
    if (index === 2) return val === 0;
    if (index === 3) return nextSp > ctx.current_operand_stack_base || val === 0;
    if (index >= 4) return ctx.localWordOffset(index - 4) !== undefined || val === 0;
    return true;
  }

  private handleWriteRegs(data: string): string {
    const ctx = this.registerContext;
    if (!ctx || data.length !== 20 * 8) return "E01";
    let nextSp = ctx.operand_stack_pointer;
    for (let i = 0; i < 20; i += 1) {
      const val = leHexToU32(data.slice(i * 8, i * 8 + 8));
      if (val === null) return "E01";
      if (i === 1) nextSp = ctx.current_operand_stack_base + val;
      if (!this.validateWriteReg(ctx, i, val, nextSp)) return "E01";
    }
    for (let i = 0; i < 20; i += 1) {
      const val = leHexToU32(data.slice(i * 8, i * 8 + 8))!;
      if (i >= 4 && ctx.localWordOffset(i - 4) === undefined) continue;
      if (!this.writeReg(i, val, ctx)) return "E01";
    }
    return "OK";
  }

  private handleWriteOneReg(spec: string): string {
    const eq = spec.indexOf("=");
    if (eq === -1) return "E01";
    const regIdx = parseStrictHexU32(spec.slice(0, eq));
    const val = leHexToU32(spec.slice(eq + 1));
    return regIdx !== null && val !== null && this.writeReg(regIdx, val) ? "OK" : "E01";
  }

  private handleMemRead(spec: string): string {
    const mem = this.runtime?.currentMemory;
    const parts = spec.split(",");
    if (!mem || parts.length !== 2) return "E01";
    const addr = parseStrictHexU32(parts[0]!);
    const len = parseStrictHexU32(parts[1]!);
    if (addr === null || len === null) return "E01";
    const slice = mem.readSlice(addr, len);
    if (!slice.ok) return "E01";
    return [...slice.value].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  private handleMemWrite(spec: string): string {
    const mem = this.runtime?.currentMemory;
    const colon = spec.indexOf(":");
    if (!mem || colon === -1) return "E01";
    const parts = spec.slice(0, colon).split(",");
    if (parts.length !== 2) return "E01";
    const addr = parseStrictHexU32(parts[0]!);
    const len = parseStrictHexU32(parts[1]!);
    if (addr === null || len === null) return "E01";
    const hex = spec.slice(colon + 1);
    if (hex.length !== len * 2 || !/^[0-9a-fA-F]*$/.test(hex)) return "E01";
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return mem.writeSlice(addr, out).ok ? "OK" : "E01";
  }

  private handleBreakpoint(spec: string, add: boolean): string {
    const parts = spec.split(",");
    if (parts.length !== 2) return "E01";
    const addr = parseStrictHexU32(parts[0]!);
    const kind = parseStrictHexU32(parts[1]!);
    if (addr === null || kind === null) return "E01";
    if (add) return this.addBreakpoint(addr) ? "OK" : "E01";
    this.removeBreakpoint(addr);
    return "OK";
  }

  private handleStepOrContinue(step: boolean, addrHex?: string): string | null {
    if (!this.runtime || this.runtime.executionTrap || !this.runtime.activeExportId) return "E01";
    if (addrHex !== undefined && addrHex.length > 0) {
      const target = parseStrictHexU32(addrHex);
      if (target === null || !this.writeReg(0, target)) return "E01";
    }
    const entry = this.runtime.activeExportId;
    this.beginResume(entry);
    if (this.taskEntry() === entry) {
      this.taskControl = { entry, action: step ? "step" : "continue", reply: true };
      return null;
    }
    if (!step && this.inTaskSlice) {
      this.continuing = entry;
      return null;
    }
    const outcome = step ? this.runtime.stepInstruction() : this.runtime.resume(Number.POSITIVE_INFINITY, true);
    return this.finishExecutionCommand(outcome, step ? 3 : 1);
  }

  private dispatch(payload: string): string | null {
    if (payload === "?") return `T${this.lastStopSignal.toString(16).padStart(2, "0")}thread:01;`;
    if (payload.startsWith("qSupported")) return `PacketSize=${this.config.debugPacketSize}`;
    if (payload === "g") return this.handleReadRegs();
    if (payload.startsWith("G")) return this.handleWriteRegs(payload.slice(1));
    if (payload.startsWith("p")) {
      const regIdx = parseStrictHexU32(payload.slice(1));
      const val = regIdx === null ? null : this.readReg(regIdx);
      return val === null ? "E01" : u32ToLeHex(val);
    }
    if (payload.startsWith("P")) return this.handleWriteOneReg(payload.slice(1));
    if (payload.startsWith("m")) return this.handleMemRead(payload.slice(1));
    if (payload.startsWith("M")) return this.handleMemWrite(payload.slice(1));
    if (payload.startsWith("Z0,")) return this.handleBreakpoint(payload.slice(3), true);
    if (payload.startsWith("z0,")) return this.handleBreakpoint(payload.slice(3), false);
    if (payload.startsWith("s")) return this.handleStepOrContinue(true, payload.slice(1));
    if (payload.startsWith("c")) return this.handleStepOrContinue(false, payload.slice(1));
    return "";
  }
}
