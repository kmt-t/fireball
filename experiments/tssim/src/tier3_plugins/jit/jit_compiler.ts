import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import { getFuncType, type BasicBlock, type WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I32, VALTYPE_I64, skipImmediate, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { TRACE_TABLE_SIZE, type CommonCodeRegion, type MappedLocalGlobal } from "./common_code.ts";
import { emitRpnTrace, type RpnStats } from "./rpn_wasm32_emitter.ts";
import { CodeBuilder } from "./wasm32_emitter.ts";

/**
 * Compiles a hot pure WASM loop trace [loopPc..endPc] into a branchless-tail wasm32 module
 * matching the uniform `(src_slot: i32) -> ()` common-code signature:
 * - Tail performs `i32.const <slot>; global.get $next_slot; return_call_indirect (type 0)`
 *   (ZERO `if`, ZERO `loop` trampoline, ZERO per-hop counter in plain builds).
 * - Unlinked `next_slot` points directly to `EXIT_SLOT (72)` (`exit_stub`).
 * - Instrumentation globals (`g_dyn_insn`, `g_chain_hops`) exist ONLY in instrumented builds.
 */
export interface CompiledTrace {
  readonly blockIndex: number;
  readonly loopPc: number;
  readonly endPc: number;
  readonly exitRel: number;
  readonly exitBlockIndex: number;
  readonly funcIndex: number;
  readonly localTypes: readonly ValType[];
  readonly mappedLocals: readonly MappedLocalGlobal[];
  readonly usesMemory: boolean;
  readonly staticInstructions: number;
  readonly codeBytes: number;
  readonly instrumentedBytes: number | null;
  readonly rpnStats: RpnStats;
  readonly module: WebAssembly.Module;
  readonly instrumentedModule: WebAssembly.Module | null;
}

export type CompileError =
  | "missing_loop_target"
  | "unsupported_opcode"
  | "escaping_branch"
  | "trace_too_large"
  | "local_pool_exhausted"
  | "wasm_compile_failed";

function isTraceSafeOpcode(opcode: number): boolean {
  if (
    opcode === OP.NOP ||
    opcode === OP.BLOCK ||
    opcode === OP.LOOP ||
    opcode === OP.IF ||
    opcode === OP.ELSE ||
    opcode === OP.END ||
    opcode === OP.BR ||
    opcode === OP.BR_IF ||
    opcode === OP.DROP ||
    opcode === OP.SELECT ||
    opcode === OP.LOCAL_GET ||
    opcode === OP.LOCAL_SET ||
    opcode === OP.LOCAL_TEE ||
    opcode === OP.MEMORY_SIZE ||
    opcode === OP.MEMORY_GROW ||
    opcode === OP.PREFIX_FC
  ) {
    return true;
  }
  return opcode >= OP.I32_LOAD && opcode <= OP.F64_PROMOTE_F32;
}

interface RawScanResult {
  readonly body: number[];
  readonly usesMemory: boolean;
  readonly staticInstructions: number;
}

function scanRawTrace(
  codeBytes: Uint8Array,
  loopPc: number,
  endPc: number,
  maxInstructions: number,
  counterGlobalIndex: number,
  instrument: boolean,
): Result<RawScanResult, CompileError> {
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc + 1);
    return { value: c.readI64(), next: c.offset };
  };

  let scannedOps = 0;
  let staticCount = 0;
  let usesMemory = false;
  let depth = 0;
  let pending = 0;
  const builder = new CodeBuilder();
  const flushCounter = (): void => {
    if (instrument && pending > 0) {
      builder.globalGet(counterGlobalIndex).i64Const(BigInt(pending)).op(OP.I64_ADD).globalSet(counterGlobalIndex);
      pending = 0;
    }
  };

  let pc = loopPc;
  while (pc <= endPc) {
    const opcode = codeBytes[pc]!;
    if (!isTraceSafeOpcode(opcode)) return err("unsupported_opcode");
    const immStart = pc + 1;
    const nextPc = skipImmediate(codeBytes, immStart, opcode, readU32At, readI32At, readI64At);
    scannedOps += 1;
    if (scannedOps > maxInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) {
      usesMemory = true;
    }
    if (opcode === OP.NOP) {
      pc = nextPc;
      continue;
    }
    if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
      if (opcode === OP.IF) {
        staticCount += 1;
        pending += 1;
      }
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth += 1;
    } else if (opcode === OP.ELSE) {
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
    } else if (opcode === OP.END) {
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth -= 1;
    } else if (opcode === OP.BR || opcode === OP.BR_IF) {
      if (readU32At(immStart).value >= depth) return err("escaping_branch");
      staticCount += 1;
      pending += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
    } else {
      staticCount += 1;
      pending += 1;
      builder.raw(codeBytes.subarray(pc, nextPc));
    }
    pc = nextPc;
  }
  flushCounter();
  return ok({ body: builder.bytes, usesMemory, staticInstructions: staticCount });
}

function encodeU32(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function encodeStr(s: string): number[] {
  const utf8 = new TextEncoder().encode(s);
  return [...encodeU32(utf8.length), ...utf8];
}

function encodeSec(id: number, payload: number[]): number[] {
  return [id, ...encodeU32(payload.length), ...payload];
}

function emitTraceBinary(
  slotId: number,
  mappedLocals: readonly MappedLocalGlobal[],
  extraLocalTypes: readonly ValType[],
  traceBody: readonly number[],
  usesMemory: boolean,
  maxMemoryPages: number,
  includeInstrumentation: boolean,
): Uint8Array {
  // Type 0: () -> () matches common_code.ts (`trace_entry` tail-target & `exit_stub`).
  const typeSec = encodeSec(1, [1, 0x60, 0, 0]);
  const importEntries: number[][] = [];
  importEntries.push([
    ...encodeStr("env"), ...encodeStr("tbl"), 0x01, 0x70, 0x01,
    ...encodeU32(TRACE_TABLE_SIZE), ...encodeU32(TRACE_TABLE_SIZE),
  ]);
  if (usesMemory) {
    importEntries.push([
      ...encodeStr("env"), ...encodeStr("mem"), 0x02, 0x01,
      ...encodeU32(1), ...encodeU32(maxMemoryPages),
    ]);
  }
  for (const ml of mappedLocals) {
    importEntries.push([...encodeStr("env"), ...encodeStr(ml.importName), 0x03, ml.valType, 0x01]);
  }
  const nextSlotGlobalIdx = mappedLocals.length + (includeInstrumentation ? 2 : 0);
  const lastSlotGlobalIdx = nextSlotGlobalIdx + 1;
  if (includeInstrumentation) {
    importEntries.push([...encodeStr("env"), ...encodeStr("g_dyn_insn"), 0x03, VALTYPE_I64, 0x01]);
    importEntries.push([...encodeStr("env"), ...encodeStr("g_chain_hops"), 0x03, VALTYPE_I32, 0x01]);
  }
  importEntries.push([...encodeStr("env"), ...encodeStr("next_slot"), 0x03, VALTYPE_I32, 0x01]);
  importEntries.push([...encodeStr("env"), ...encodeStr("last_slot"), 0x03, VALTYPE_I32, 0x01]);

  const importSec = encodeSec(2, [...encodeU32(importEntries.length), ...importEntries.flat()]);
  const funcSec = encodeSec(3, [1, 0]);
  const exportSec = encodeSec(7, [1, ...encodeStr("run"), 0x00, 0]);

  const code = new CodeBuilder();
  for (let i = 0; i < mappedLocals.length; i += 1) {
    code.globalGet(i).localSet(i);
  }
  code.raw(traceBody);
  for (let i = 0; i < mappedLocals.length; i += 1) {
    code.localGet(i).globalSet(i);
  }
  if (includeInstrumentation) {
    const hopsIdx = mappedLocals.length + 1;
    code.globalGet(hopsIdx).i32Const(1).op(OP.I32_ADD).globalSet(hopsIdx);
  }
  // Branchless tail-jump straight to next resident slot (0..71) OR exit_stub (72)!
  code.i32Const(slotId).globalSet(lastSlotGlobalIdx);
  code.globalGet(nextSlotGlobalIdx);
  code.op(0x13).raw([0x00, 0x00]); // return_call_indirect type=0 table=0
  code.op(OP.END);

  const allLocals = [...mappedLocals.map((m) => m.valType), ...extraLocalTypes];
  const localDecls = allLocals.map((vt) => [...encodeU32(1), vt]);
  const fnPayload = [...encodeU32(localDecls.length), ...localDecls.flat(), ...code.bytes];
  const codeSec = encodeSec(10, [1, ...encodeU32(fnPayload.length), ...fnPayload]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...exportSec,
    ...codeSec,
  ]);
}

function compileModule(bytes: Uint8Array): WebAssembly.Module | null {
  try {
    const owned = new Uint8Array(bytes.byteLength);
    owned.set(bytes);
    return new WebAssembly.Module(owned);
  } catch {
    return null;
  }
}

export interface CompileTraceOptions {
  readonly withInstrumentation?: boolean;
  readonly optimizeRpn?: boolean;
}

export function compileLoopTrace(
  mod: WasmModuleView,
  block: BasicBlock,
  slotId: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  commonCode: CommonCodeRegion,
  options: CompileTraceOptions = {},
): Result<CompiledTrace, CompileError> {
  const withInstrumentation = options.withInstrumentation ?? false;
  const optimizeRpn = options.optimizeRpn ?? true;

  if (block.loopEndPc === 0) return err("missing_loop_target");
  const body = mod.functions[block.funcIndex - mod.importedFuncCount];
  const fnType = getFuncType(mod, block.funcIndex);
  if (!body || !fnType) return err("missing_loop_target");

  const localTypes: ValType[] = [...body.localTypes];
  const mappedLocals = commonCode.mapLocals(localTypes);
  if (!mappedLocals) return err("local_pool_exhausted");
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const emptyStats: RpnStats = {
    foldedConstants: 0,
    simplifiedIdentities: 0,
    eliminatedDrops: 0,
    eliminatedCopies: 0,
    spilledLocals: 0,
    emittedStaticInsns: 0,
  };

  let plainBytes: Uint8Array;
  let usesMemory: boolean;
  let staticInstructions: number;
  let rpnStats: RpnStats = emptyStats;

  if (optimizeRpn) {
    const emitted = emitRpnTrace(codeBytes, block.headPc, block.loopEndPc, localTypes, maxTraceInstructions, localTypes.length, false);
    if (!emitted) return err("unsupported_opcode");
    plainBytes = emitTraceBinary(slotId, mappedLocals, emitted.extraLocalTypes, emitted.body, emitted.usesMemory, maxMemoryPages, false);
    usesMemory = emitted.usesMemory;
    staticInstructions = emitted.stats.emittedStaticInsns;
    rpnStats = emitted.stats;
  } else {
    const raw = scanRawTrace(codeBytes, block.headPc, block.loopEndPc, maxTraceInstructions, localTypes.length, false);
    if (!raw.ok) return raw;
    plainBytes = emitTraceBinary(slotId, mappedLocals, [], raw.value.body, raw.value.usesMemory, maxMemoryPages, false);
    usesMemory = raw.value.usesMemory;
    staticInstructions = raw.value.staticInstructions;
  }

  const module = compileModule(plainBytes);
  if (!module) return err("wasm_compile_failed");

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (withInstrumentation) {
    let instBin: Uint8Array | null = null;
    if (optimizeRpn) {
      const inst = emitRpnTrace(codeBytes, block.headPc, block.loopEndPc, localTypes, maxTraceInstructions, localTypes.length, true);
      if (inst) {
        instBin = emitTraceBinary(slotId, mappedLocals, inst.extraLocalTypes, inst.body, inst.usesMemory, maxMemoryPages, true);
      }
    } else {
      const rawInst = scanRawTrace(codeBytes, block.headPc, block.loopEndPc, maxTraceInstructions, localTypes.length, true);
      if (rawInst.ok) {
        instBin = emitTraceBinary(slotId, mappedLocals, [], rawInst.value.body, rawInst.value.usesMemory, maxMemoryPages, true);
      }
    }
    if (instBin) {
      instrumentedModule = compileModule(instBin);
      if (instrumentedModule) instrumentedBytes = instBin.byteLength;
    }
  }

  return ok({
    blockIndex: block.blockIndex,
    loopPc: block.headPc,
    endPc: block.loopEndPc,
    exitRel: block.loopExitRel,
    exitBlockIndex: block.loopExitBlockIndex,
    funcIndex: block.funcIndex,
    localTypes,
    mappedLocals,
    usesMemory,
    staticInstructions,
    codeBytes: plainBytes.byteLength,
    instrumentedBytes,
    rpnStats,
    module,
    instrumentedModule,
  });
}

export function instantiateCommonBoundTrace(
  trace: CompiledTrace,
  slotId: number,
  guestMemory: WebAssembly.Memory,
  commonCode: CommonCodeRegion,
  useInstrumented: boolean,
): Function | null {
  const mod = useInstrumented && trace.instrumentedModule !== null ? trace.instrumentedModule : trace.module;
  const envImports: Record<string, WebAssembly.Memory | WebAssembly.Global | Function | WebAssembly.Table | number | bigint> = {
    tbl: commonCode.traceTable,
    next_slot: commonCode.getChainTargetGlobal(slotId),
    last_slot: commonCode.lastSlotGlobal,
  };
  if (trace.usesMemory) {
    envImports.mem = guestMemory;
  }
  for (const ml of trace.mappedLocals) {
    envImports[ml.importName] = ml.global;
  }
  if (useInstrumented && trace.instrumentedModule !== null) {
    envImports.g_dyn_insn = commonCode.dynCounterGlobal;
    envImports.g_chain_hops = commonCode.chainHopsGlobal;
  }
  const instance = new WebAssembly.Instance(mod, { env: envImports });
  const runFn = instance.exports.run;
  return typeof runFn === "function" ? runFn : null;
}
