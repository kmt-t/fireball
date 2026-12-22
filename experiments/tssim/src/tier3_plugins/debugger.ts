import type { SystemConfig } from "../tier1_core/config.ts";
import type { ExecutionContext } from "../tier2_runtime/execution_context.ts";
import type { ExecutionPlugin, PluginAction } from "../tier2_runtime/plugin.ts";
import type { VsocRuntime } from "../tier2_runtime/vsoc.ts";

/**
 * Tier 3 Debugger plugin implementing docs/specs/gdb_rsp_protocol.md
 * and docs/components/tier3_plugins/debugger.md:
 * - GOTCHA-DBG-02: Interpreter-only composition (no JIT cache ownership).
 * - GOTCHA-DBG-03: Strict 2-hex modulo-256 checksum check before ACK/dispatch.
 * - GOTCHA-DBG-04: Fragmented frame assembly across multiple recv calls.
 * - 20 virtual 32-bit LE registers (0: pc, 1: sp, 2: fp=0, 3: tos, 4..19: local0..15).
 */
export interface DebuggerSink {
  readChunk(): string | null;
  write(data: string): void;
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

export class RspFrameAssembler {
  private buffer = "";

  feed(chunk: string): { readonly kind: "valid"; readonly payload: string } | { readonly kind: "bad_checksum" } | null {
    this.buffer += chunk;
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

export class Debugger implements ExecutionPlugin {
  private readonly config: SystemConfig;
  private readonly sink: DebuggerSink;
  private readonly assembler = new RspFrameAssembler();
  private readonly breakpoints: Uint32Array;
  private breakpointCount = 0;
  private runtime: VsocRuntime | null = null;
  private skipBreakpointOnce = false;
  lastStopSignal = 5; // SIGTRAP

  constructor(config: SystemConfig, sink: DebuggerSink) {
    this.config = config;
    this.sink = sink;
    this.breakpoints = new Uint32Array(config.maxBreakpoints);
  }

  private findBreakpoint(pc: number): number {
    const u = pc >>> 0;
    for (let i = 0; i < this.breakpointCount; i += 1) {
      if (this.breakpoints[i] === u) return i;
    }
    return -1;
  }

  attachRuntime(runtime: VsocRuntime): void {
    this.runtime = runtime;
  }

  addBreakpoint(pc: number): boolean {
    if (this.findBreakpoint(pc) !== -1) return true;
    if (this.breakpointCount >= this.breakpoints.length) {
      return false;
    }
    this.breakpoints[this.breakpointCount] = pc >>> 0;
    this.breakpointCount += 1;
    return true;
  }

  removeBreakpoint(pc: number): boolean {
    const idx = this.findBreakpoint(pc);
    if (idx === -1) return false;
    this.breakpointCount -= 1;
    this.breakpoints[idx] = this.breakpoints[this.breakpointCount]!;
    return true;
  }

  beforeInstruction(ctx: ExecutionContext): PluginAction {
    if (this.skipBreakpointOnce) {
      this.skipBreakpointOnce = false;
      return { kind: "continue" };
    }
    if (this.findBreakpoint(ctx.ip) !== -1) {
      this.lastStopSignal = 5;
      return { kind: "pause", reason: "breakpoint" };
    }
    return { kind: "continue" };
  }

  onLoopBackedge(): PluginAction {
    return { kind: "continue" };
  }

  onTrap(): void {
    this.lastStopSignal = 5;
  }

  /**
   * Poll the injected DebuggerSink and process at most one framed RSP packet.
   */
  poll(): boolean {
    const chunk = this.sink.readChunk();
    if (chunk === null) return false;
    const frame = this.assembler.feed(chunk);
    if (frame === null) return false;
    if (frame.kind === "bad_checksum") {
      this.sink.write("-");
      return true;
    }
    this.sink.write("+");
    const response = this.dispatch(frame.payload);
    if (response !== null) {
      this.sink.write(formatRspPacket(response));
    }
    return true;
  }

  private readReg(regIdx: number): number | null {
    const ctx = this.runtime?.currentExecContext;
    if (!ctx || regIdx < 0 || regIdx >= 20) return null;
    if (regIdx === 0) return ctx.ip >>> 0;
    if (regIdx === 1) return (ctx.operand_stack_pointer - ctx.current_operand_stack_base) >>> 0;
    if (regIdx === 2) return 0; // fp is fixed to 0
    if (regIdx === 3) {
      if (ctx.operand_stack_pointer <= ctx.current_operand_stack_base) return 0;
      return (ctx.operandStackWords[ctx.operand_stack_pointer - 1] ?? 0) >>> 0;
    }
    return ctx.readLocalWord(regIdx - 4) >>> 0;
  }

  private writeReg(regIdx: number, val: number): boolean {
    const ctx = this.runtime?.currentExecContext;
    if (!ctx || regIdx < 0 || regIdx >= 20) return false;
    if (regIdx === 0) {
      ctx.syncRelFromIp(val >>> 0);
      return true;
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
    const localIdx = regIdx - 4;
    if (localIdx >= ctx.currentFuncBody.localTypes.length) return false;
    ctx.writeLocalValue(localIdx, val | 0);
    return true;
  }

  private dispatch(payload: string): string {
    if (payload === "?") {
      return `T${this.lastStopSignal.toString(16).padStart(2, "0")}thread:01;`;
    }
    if (payload.startsWith("qSupported")) {
      return `PacketSize=${this.config.debugPacketSize}`;
    }
    if (payload === "g") {
      let hex = "";
      for (let i = 0; i < 20; i += 1) {
        hex += u32ToLeHex(this.readReg(i) ?? 0);
      }
      return hex;
    }
    if (payload.startsWith("G")) {
      const data = payload.slice(1);
      if (data.length !== 20 * 8) return "E01";
      for (let i = 0; i < 20; i += 1) {
        const val = leHexToU32(data.slice(i * 8, i * 8 + 8));
        if (val === null || !this.writeReg(i, val)) return "E01";
      }
      return "OK";
    }
    if (payload.startsWith("p")) {
      const regIdx = Number.parseInt(payload.slice(1), 16);
      const val = this.readReg(regIdx);
      return val === null ? "E01" : u32ToLeHex(val);
    }
    if (payload.startsWith("P")) {
      const eq = payload.indexOf("=");
      if (eq === -1) return "E01";
      const regIdx = Number.parseInt(payload.slice(1, eq), 16);
      const val = leHexToU32(payload.slice(eq + 1));
      if (val === null || !this.writeReg(regIdx, val)) return "E01";
      return "OK";
    }
    if (payload.startsWith("m")) {
      const mem = this.runtime?.currentMemory;
      const parts = payload.slice(1).split(",");
      if (!mem || parts.length !== 2) return "E01";
      const addr = Number.parseInt(parts[0]!, 16);
      const len = Number.parseInt(parts[1]!, 16);
      const slice = mem.readSlice(addr, len);
      if (!slice.ok) return "E01";
      return [...slice.value].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    if (payload.startsWith("M")) {
      const mem = this.runtime?.currentMemory;
      const colon = payload.indexOf(":");
      if (!mem || colon === -1) return "E01";
      const parts = payload.slice(1, colon).split(",");
      if (parts.length !== 2) return "E01";
      const addr = Number.parseInt(parts[0]!, 16);
      const len = Number.parseInt(parts[1]!, 16);
      const hex = payload.slice(colon + 1);
      if (hex.length !== len * 2 || !/^[0-9a-fA-F]*$/.test(hex)) return "E01";
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      const wrote = mem.writeSlice(addr, out);
      return wrote.ok ? "OK" : "E01";
    }
    if (payload.startsWith("Z0,")) {
      const parts = payload.slice(3).split(",");
      const addr = Number.parseInt(parts[0] ?? "", 16);
      if (Number.isNaN(addr)) return "E01";
      return this.addBreakpoint(addr) ? "OK" : "E01";
    }
    if (payload.startsWith("z0,")) {
      const parts = payload.slice(3).split(",");
      const addr = Number.parseInt(parts[0] ?? "", 16);
      if (Number.isNaN(addr)) return "E01";
      this.removeBreakpoint(addr);
      return "OK";
    }
    if (payload === "s") {
      if (!this.runtime) return "E01";
      this.skipBreakpointOnce = true;
      this.runtime.stepInstruction();
      this.lastStopSignal = 5;
      return "T05thread:01;";
    }
    if (payload === "c") {
      if (!this.runtime) return "E01";
      this.skipBreakpointOnce = true;
      this.runtime.resume();
      this.lastStopSignal = 5;
      return "T05thread:01;";
    }
    return "";
  }
}
