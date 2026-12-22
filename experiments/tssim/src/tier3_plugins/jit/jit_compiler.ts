import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import { getFuncType, type WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_I64, skipImmediate, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder, emitWasmModule, type ModuleGlobal, type ModuleImport } from "./wasm32_emitter.ts";

/**
 * Compiles a hot pure WASM loop trace [loopPc..endPc] into a valid native wasm32 module.
 * Supports both normal emission and dynamic wasm32 instruction-count instrumentation
 * (separate binary so normal execution has zero measurement overhead).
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

interface TraceScanResult {
  readonly staticInstructions: number;
  readonly usesMemory: boolean;
  readonly instrumentedBody: number[];
}

function scanAndInstrumentTrace(
  codeBytes: Uint8Array,
  loopPc: number,
  endPc: number,
  maxInstructions: number,
  counterGlobalIndex: number,
  instrument: boolean,
): Result<TraceScanResult, CompileError> {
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
  let pendingBlockCount = 0;
  const builder = new CodeBuilder();

  const flushCounter = (): void => {
    if (instrument && pendingBlockCount > 0) {
      builder
        .globalGet(counterGlobalIndex)
        .i64Const(BigInt(pendingBlockCount))
        .op(OP.I64_ADD)
        .globalSet(counterGlobalIndex);
      pendingBlockCount = 0;
    }
  };

  let pc = loopPc;
  while (pc <= endPc) {
    const opcode = codeBytes[pc]!;
    if (!isTraceSafeOpcode(opcode)) {
      return err("unsupported_opcode");
    }
    const immStart = pc + 1;
    const nextPc = skipImmediate(codeBytes, immStart, opcode, readU32At, readI32At, readI64At);
    staticCount += 1;
    if (staticCount > maxInstructions) {
      return err("trace_too_large");
    }
    if (
      (opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) ||
      opcode === OP.PREFIX_FC
    ) {
      usesMemory = true;
    }

    if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
      if (opcode === OP.IF) {
        pendingBlockCount += 1;
        flushCounter();
      } else {
        flushCounter();
      }
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth += 1;
      if (opcode !== OP.IF) {
        pendingBlockCount += 1;
      }
      pc = nextPc;
      continue;
    }

    if (opcode === OP.ELSE) {
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      pendingBlockCount += 1;
      pc = nextPc;
      continue;
    }

    if (opcode === OP.END) {
      pendingBlockCount += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      depth -= 1;
      pc = nextPc;
      continue;
    }

    if (opcode === OP.BR || opcode === OP.BR_IF) {
      const targetDepth = readU32At(immStart).value;
      if (targetDepth >= depth) {
        return err("escaping_branch");
      }
      pendingBlockCount += 1;
      flushCounter();
      builder.raw(codeBytes.subarray(pc, nextPc));
      pc = nextPc;
      continue;
    }

    pendingBlockCount += 1;
    builder.raw(codeBytes.subarray(pc, nextPc));
    pc = nextPc;
  }

  flushCounter();
  return ok({
    staticInstructions: staticCount,
    usesMemory,
    instrumentedBody: builder.bytes,
  });
}

function buildTraceBinary(
  localTypes: readonly ValType[],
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
    globals.push({
      valType: VALTYPE_I64,
      mutable: true,
      initValue: 0n,
      exportName: "insn_count",
    });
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
    functions: [
      {
        typeIndex: 0,
        locals: [],
        body: epilogue.bytes,
        exportName: "run",
      },
    ],
  });
}

export function compileLoopTrace(
  mod: WasmModuleView,
  funcIndex: number,
  loopPc: number,
  maxTraceInstructions: number,
  maxMemoryPages: number,
  withInstrumentation: boolean,
): Result<CompiledTrace, CompileError> {
  const bodyIdx = funcIndex - mod.importedFuncCount;
  const body = mod.functions[bodyIdx];
  const fnType = getFuncType(mod, funcIndex);
  if (!body || !fnType) return err("missing_loop_target");
  const target = body.blockMap.get(loopPc);
  if (!target || target.kind !== "loop") return err("missing_loop_target");

  const localTypes: ValType[] = [...fnType.params, ...body.locals];
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);

  const plainScan = scanAndInstrumentTrace(
    codeBytes,
    loopPc,
    target.endPc,
    maxTraceInstructions,
    localTypes.length,
    false,
  );
  if (!plainScan.ok) return plainScan;

  const plainBytes = buildTraceBinary(
    localTypes,
    plainScan.value.instrumentedBody,
    plainScan.value.usesMemory,
    maxMemoryPages,
    false,
  );

  let module: WebAssembly.Module;
  try {
    const owned = new Uint8Array(plainBytes.byteLength);
    owned.set(plainBytes);
    module = new WebAssembly.Module(owned);
  } catch {
    return err("wasm_compile_failed");
  }

  let instrumentedModule: WebAssembly.Module | null = null;
  let instrumentedBytes: number | null = null;
  if (withInstrumentation) {
    const instScan = scanAndInstrumentTrace(
      codeBytes,
      loopPc,
      target.endPc,
      maxTraceInstructions,
      localTypes.length,
      true,
    );
    if (instScan.ok) {
      const instBin = buildTraceBinary(
        localTypes,
        instScan.value.instrumentedBody,
        instScan.value.usesMemory,
        maxMemoryPages,
        true,
      );
      try {
        const ownedInst = new Uint8Array(instBin.byteLength);
        ownedInst.set(instBin);
        instrumentedModule = new WebAssembly.Module(ownedInst);
        instrumentedBytes = instBin.byteLength;
      } catch {
        instrumentedModule = null;
      }
    }
  }

  return ok({
    loopPc,
    endPc: target.endPc,
    funcIndex,
    localTypes,
    usesMemory: plainScan.value.usesMemory,
    staticInstructions: plainScan.value.staticInstructions,
    codeBytes: plainBytes.byteLength,
    instrumentedBytes,
    module,
    instrumentedModule,
  });
}
　