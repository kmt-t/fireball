import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import { getFuncType, type WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I64, skipImmediate, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { emitRpnTrace, type RpnStats } from "./rpn_wasm32_emitter.ts";
import { CodeBuilder, emitWasmModule, type ModuleGlobal, type ModuleImport } from "./wasm32_emitter.ts";

/**
 * Compiles a hot pure WASM loop trace [loopPc..endPc] into a valid native wasm32 module.
 * - optimizeRpn = true (default): 1-pass RPN lazy evaluation, constant folding, identity
 *   simplification, dead drop/copy elimination, and targeted local-read spilling.
 * - optimizeRpn = false: raw passthrough baseline for A/B wasm32 instruction comparison.
 * Instrumentation emits a separate binary so plain execution carries zero overhead.
 */
export interface CompiledTrace {
  readonly loopPc: number;
  readonly endPc: number;
  readonly funcIndex: number;
  readonly localTypes: readonly ValType[];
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
    staticCount += 1;
    if (staticCount > maxInstructions) return err("trace_too_large");
    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) {
      usesMemory = true;
    }
    if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
      if (opcode === OP.IF) pending += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth += 1;
      if (opcode !== OP.IF) pending += 1;
    } else if (opcode === OP.ELSE) {
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      pending += 1;
    } else if (opcode === OP.END) {
      pending += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth -= 1;
    } else if (opcode === OP.BR || opcode === OP.BR_IF) {
      if (readU32At(immStart).value >= depth) return err("escaping_branch");
      pending += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
    } else {
      pending += 1;
      builder.raw(codeBytes.subarray(pc, nextPc));
    }
    pc = nextPc;
  }
  flushCounter();
  return ok({ body: builder.bytes, usesMemory, staticInstructions: staticCount });
}

function buildTraceBinary(
  localTypes: readonly ValType[],
  extraLocalTypes: readonly ValType[],
  traceBody: readonly number[],
  usesMemory: boolean,
  maxMemoryPages: number,
  includeCounterGlobal: boolean,
): Uint8Array {
  const imports: ModuleImport[] = usesMemory
    ? [{ module: "env", name: "mem", kind: "memory", initialPages: 1, maxPages: maxMemoryPages }]
    : [];
  const globals: ModuleGlobal[] = localTypes.map((vt, idx) => ({
    valType: vt,
    mutable: true,
    initValue: vt === VALTYPE_I64 ? 0n : 0,
    exportName: `l${idx}`,
  }));
  if (includeCounterGlobal) {
    globals.push({ valType: VALTYPE_I64, mutable: true, initValue: 0n, exportName: "insn_count" });
  }
  const epilogue = new CodeBuilder();
  epilogue.raw(traceBody);
  for (let i = 0; i < localTypes.length; i += 1) {
    epilogue.localGet(i).globalSet(i);
  }
  return emitWasmModule({
    types: [{ params: localTypes, results: [] }],
    imports,
    globals,
    functions: [{ typeIndex: 0, locals: extraLocalTypes, body: epilogue.bytes, exportName: "run" }],
  });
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
  funcIndex: number,
  loopPc: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  options: CompileTraceOptions = {},
): Result<CompiledTrace, CompileError> {
  const withInstrumentation = options.withInstrumentation ?? false;
  const optimizeRpn = options.optimizeRpn ?? true;

  const body = mod.functions[funcIndex - mod.importedFuncCount];
  const fnType = getFuncType(mod, funcIndex);
  if (!body || !fnType) return err("missing_loop_target");
  const target = body.blockMap.get(loopPc);
  if (!target || target.kind !== "loop") return err("missing_loop_target");

  const localTypes: ValType[] = [...body.localTypes];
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
    const emitted = emitRpnTrace(codeBytes, loopPc, target.endPc, localTypes, maxTraceInstructions, localTypes.length, false);
    if (!emitted) return err("unsupported_opcode");
    plainBytes = buildTraceBinary(localTypes, emitted.extraLocalTypes, emitted.body, emitted.usesMemory, maxMemoryPages, false);
    usesMemory = emitted.usesMemory;
    staticInstructions = emitted.stats.emittedStaticInsns;
    rpnStats = emitted.stats;
  } else {
    const raw = scanRawTrace(codeBytes, loopPc, target.endPc, maxTraceInstructions, localTypes.length, false);
    if (!raw.ok) return raw;
    plainBytes = buildTraceBinary(localTypes, [], raw.value.body, raw.value.usesMemory, maxMemoryPages, false);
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
      const inst = emitRpnTrace(codeBytes, loopPc, target.endPc, localTypes, maxTraceInstructions, localTypes.length, true);
      if (inst) {
        instBin = buildTraceBinary(localTypes, inst.extraLocalTypes, inst.body, inst.usesMemory, maxMemoryPages, true);
      }
    } else {
      const rawInst = scanRawTrace(codeBytes, loopPc, target.endPc, maxTraceInstructions, localTypes.length, true);
      if (rawInst.ok) {
        instBin = buildTraceBinary(localTypes, [], rawInst.value.body, rawInst.value.usesMemory, maxMemoryPages, true);
      }
    }
    if (instBin) {
      instrumentedModule = compileModule(instBin);
      if (instrumentedModule) instrumentedBytes = instBin.byteLength;
    }
  }

  return ok({
    loopPc,
    endPc: target.endPc,
    funcIndex,
    localTypes,
    usesMemory,
    staticInstructions,
    codeBytes: plainBytes.byteLength,
    instrumentedBytes,
    rpnStats,
    module,
    instrumentedModule,
  });
}
