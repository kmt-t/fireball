import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor, WasmDecodeError } from "./leb128.ts";
import { BLOCKTYPE_EMPTY, isValType, OP, skipImmediate, type ValType } from "./opcodes.ts";

/**
 * Immutable zero-copy WASM module view built once at load time ({ROMParsing}, {WasmCodeSectionPC}).
 * Static control-flow targets (block/loop/if/else/end) are precomputed here so the
 * interpreter never re-scans bytecode during execution.
 */
export interface FuncType {
  readonly params: readonly ValType[];
  readonly results: readonly ValType[];
}

export interface ImportEntry {
  readonly module: string;
  readonly name: string;
  readonly kind: "func" | "table" | "memory" | "global";
  readonly typeIndex?: number;
}

export interface GlobalDef {
  readonly valType: ValType;
  readonly mutable: boolean;
  readonly initValue: number | bigint;
}

export interface ExportEntry {
  readonly name: string;
  readonly kind: "func" | "table" | "memory" | "global";
  readonly index: number;
}

export interface DataSegment {
  readonly offset: number;
  readonly bytes: Uint8Array;
}

export interface ElementSegment {
  readonly offset: number;
  readonly funcIndices: readonly number[];
}

export interface BlockTarget {
  readonly kind: "block" | "loop" | "if";
  readonly hasResult: boolean;
  readonly elsePc: number | null;
  readonly endPc: number;
}

export interface FunctionBody {
  readonly funcIndex: number;
  readonly typeIndex: number;
  readonly locals: readonly ValType[];
  readonly startPc: number;
  readonly endPc: number;
  readonly blockMap: ReadonlyMap<number, BlockTarget>;
}

export interface MemoryLimits {
  readonly initialPages: number;
  readonly maxPages: number | null;
}

export interface WasmModuleView {
  readonly bytes: Uint8Array;
  readonly codeSectionOffset: number;
  readonly codeSectionSize: number;
  readonly types: readonly FuncType[];
  readonly imports: readonly ImportEntry[];
  readonly importedFuncCount: number;
  readonly funcTypeIndices: readonly number[];
  readonly functions: readonly FunctionBody[];
  readonly tableSize: number;
  readonly memoryLimits: MemoryLimits | null;
  readonly globals: readonly GlobalDef[];
  readonly exports: readonly ExportEntry[];
  readonly elements: readonly ElementSegment[];
  readonly dataSegments: readonly DataSegment[];
  readonly startFuncIndex: number | null;
}

export type WasmLoadError = {
  readonly code: "invalid_wasm_binary" | "unsupported_feature";
  readonly message: string;
};

function readValType(cursor: ByteCursor): ValType {
  const b = cursor.readU8();
  if (!isValType(b)) {
    throw new WasmDecodeError(`Invalid value type: 0x${b.toString(16)}`);
  }
  return b;
}

function readConstExpr(cursor: ByteCursor): number | bigint {
  const op = cursor.readU8();
  let val: number | bigint;
  switch (op) {
    case OP.I32_CONST:
      val = cursor.readI32();
      break;
    case OP.I64_CONST:
      val = cursor.readI64();
      break;
    case OP.F32_CONST:
      val = cursor.readF32();
      break;
    case OP.F64_CONST:
      val = cursor.readF64();
      break;
    default:
      throw new WasmDecodeError(`Unsupported const expr opcode: 0x${op.toString(16)}`);
  }
  const end = cursor.readU8();
  if (end !== OP.END) {
    throw new WasmDecodeError(`Expected END (0x0b) in const expr, got 0x${end.toString(16)}`);
  }
  return val;
}

function readLimits(cursor: ByteCursor): MemoryLimits {
  const flag = cursor.readU8();
  if (flag === 0x00) {
    return { initialPages: cursor.readU32(), maxPages: null };
  }
  if (flag === 0x01) {
    return { initialPages: cursor.readU32(), maxPages: cursor.readU32() };
  }
  throw new WasmDecodeError(`Invalid limits flag: 0x${flag.toString(16)}`);
}

function buildBlockMap(
  codeBytes: Uint8Array,
  startPc: number,
  endPc: number,
): ReadonlyMap<number, BlockTarget> {
  const map = new Map<number, BlockTarget>();
  interface OpenFrame {
    readonly pc: number;
    readonly kind: "block" | "loop" | "if";
    readonly hasResult: boolean;
    elsePc: number | null;
  }
  const stack: OpenFrame[] = [];
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, endPc);
    return { value: c.readI64(), next: c.offset };
  };

  let pc = startPc;
  while (pc < endPc) {
    const opPc = pc;
    const opcode = codeBytes[pc]!;
    pc += 1;
    if (opcode === OP.BLOCK || opcode === OP.LOOP || opcode === OP.IF) {
      const bt = codeBytes[pc] ?? BLOCKTYPE_EMPTY;
      stack.push({
        pc: opPc,
        kind: opcode === OP.BLOCK ? "block" : opcode === OP.LOOP ? "loop" : "if",
        hasResult: bt !== BLOCKTYPE_EMPTY,
        elsePc: null,
      });
      pc += 1;
      continue;
    }
    if (opcode === OP.ELSE) {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== "if") {
        throw new WasmDecodeError(`Unexpected ELSE at code pc ${opPc}`);
      }
      top.elsePc = opPc;
      continue;
    }
    if (opcode === OP.END) {
      const top = stack.pop();
      if (top) {
        map.set(top.pc, {
          kind: top.kind,
          hasResult: top.hasResult,
          elsePc: top.elsePc,
          endPc: opPc,
        });
      }
      continue;
    }
    pc = skipImmediate(codeBytes, pc, opcode, readU32At, readI32At, readI64At);
  }
  if (stack.length !== 0) {
    throw new WasmDecodeError("Unclosed block/loop/if in function body");
  }
  return map;
}

export function loadWasmModule(bytes: Uint8Array): Result<WasmModuleView, WasmLoadError> {
  try {
    if (bytes.byteLength < 8) {
      throw new WasmDecodeError("WASM binary shorter than 8-byte header");
    }
    if (
      bytes[0] !== 0x00 ||
      bytes[1] !== 0x61 ||
      bytes[2] !== 0x73 ||
      bytes[3] !== 0x6d ||
      bytes[4] !== 0x01 ||
      bytes[5] !== 0x00 ||
      bytes[6] !== 0x00 ||
      bytes[7] !== 0x00
    ) {
      throw new WasmDecodeError("Invalid WASM magic or version");
    }

    const types: FuncType[] = [];
    const imports: ImportEntry[] = [];
    const funcTypeIndices: number[] = [];
    const functions: FunctionBody[] = [];
    const globals: GlobalDef[] = [];
    const exports: ExportEntry[] = [];
    const elements: ElementSegment[] = [];
    const dataSegments: DataSegment[] = [];
    let tableSize = 0;
    let memoryLimits: MemoryLimits | null = null;
    let startFuncIndex: number | null = null;
    let codeSectionOffset = 0;
    let codeSectionSize = 0;
    let importedFuncCount = 0;

    const root = new ByteCursor(bytes, 8, bytes.byteLength);
    while (root.remaining > 0) {
      const sectionId = root.readU8();
      const sectionLen = root.readU32();
      const sectionStart = root.offset;
      const sectionEnd = sectionStart + sectionLen;
      if (sectionEnd > bytes.byteLength) {
        throw new WasmDecodeError(`Section ${sectionId} overflows binary`);
      }
      const sec = new ByteCursor(bytes, sectionStart, sectionEnd);

      switch (sectionId) {
        case 0: // custom
          break;
        case 1: { // type
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const form = sec.readU8();
            if (form !== 0x60) throw new WasmDecodeError(`Unsupported type form: 0x${form.toString(16)}`);
            const paramCount = sec.readU32();
            const params: ValType[] = [];
            for (let p = 0; p < paramCount; p += 1) params.push(readValType(sec));
            const resCount = sec.readU32();
            const results: ValType[] = [];
            for (let r = 0; r < resCount; r += 1) results.push(readValType(sec));
            types.push({ params, results });
          }
          break;
        }
        case 2: { // import
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const moduleName = sec.readName();
            const fieldName = sec.readName();
            const kind = sec.readU8();
            if (kind === 0) {
              const typeIndex = sec.readU32();
              imports.push({ module: moduleName, name: fieldName, kind: "func", typeIndex });
              importedFuncCount += 1;
            } else if (kind === 1) {
              sec.readU8(); // elemtype
              const lim = readLimits(sec);
              tableSize = lim.initialPages;
              imports.push({ module: moduleName, name: fieldName, kind: "table" });
            } else if (kind === 2) {
              memoryLimits = readLimits(sec);
              imports.push({ module: moduleName, name: fieldName, kind: "memory" });
            } else if (kind === 3) {
              readValType(sec);
              sec.readU8();
              imports.push({ module: moduleName, name: fieldName, kind: "global" });
            } else {
              throw new WasmDecodeError(`Unsupported import kind: ${kind}`);
            }
          }
          break;
        }
        case 3: { // function
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) funcTypeIndices.push(sec.readU32());
          break;
        }
        case 4: { // table
          const count = sec.readU32();
          if (count > 0) {
            sec.readU8(); // funcref 0x70
            tableSize = readLimits(sec).initialPages;
          }
          break;
        }
        case 5: { // memory
          const count = sec.readU32();
          if (count > 1) {
            return err({ code: "unsupported_feature", message: "Only single linear memory is supported ({Wasm32Only})" });
          }
          if (count === 1) {
            memoryLimits = readLimits(sec);
          }
          break;
        }
        case 6: { // global
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const valType = readValType(sec);
            const mutable = sec.readU8() === 1;
            const initValue = readConstExpr(sec);
            globals.push({ valType, mutable, initValue });
          }
          break;
        }
        case 7: { // export
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const name = sec.readName();
            const kindByte = sec.readU8();
            const index = sec.readU32();
            const kind =
              kindByte === 0 ? "func" : kindByte === 1 ? "table" : kindByte === 2 ? "memory" : "global";
            exports.push({ name, kind, index });
          }
          break;
        }
        case 8: { // start
          startFuncIndex = sec.readU32();
          break;
        }
        case 9: { // element
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            sec.readU32(); // table idx
            const offset = Number(readConstExpr(sec));
            const numFuncs = sec.readU32();
            const funcIndices: number[] = [];
            for (let j = 0; j < numFuncs; j += 1) funcIndices.push(sec.readU32());
            elements.push({ offset, funcIndices });
          }
          break;
        }
        case 10: { // code
          codeSectionOffset = sectionStart;
          codeSectionSize = sectionLen;
          const codeSlice = bytes.subarray(sectionStart, sectionEnd);
          const count = sec.readU32();
          if (count !== funcTypeIndices.length) {
            throw new WasmDecodeError(`Code count ${count} != function count ${funcTypeIndices.length}`);
          }
          for (let i = 0; i < count; i += 1) {
            const bodyLen = sec.readU32();
            const bodyEndAbs = sec.offset + bodyLen;
            if (bodyEndAbs > sectionEnd) {
              throw new WasmDecodeError(`Function body ${i} overflows code section`);
            }
            const declCount = sec.readU32();
            const locals: ValType[] = [];
            for (let d = 0; d < declCount; d += 1) {
              const localCount = sec.readU32();
              const vt = readValType(sec);
              for (let k = 0; k < localCount; k += 1) locals.push(vt);
            }
            const startPc = sec.offset - sectionStart;
            const endPc = bodyEndAbs - sectionStart;
            const blockMap = buildBlockMap(codeSlice, startPc, endPc);
            functions.push({
              funcIndex: importedFuncCount + i,
              typeIndex: funcTypeIndices[i]!,
              locals,
              startPc,
              endPc,
              blockMap,
            });
            sec.offset = bodyEndAbs;
          }
          break;
        }
        case 11: { // data
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const mode = sec.readU32();
            if (mode !== 0) {
              throw new WasmDecodeError(`Unsupported data segment mode: ${mode}`);
            }
            const offset = Number(readConstExpr(sec));
            const dataLen = sec.readU32();
            const dataBytes = sec.readBytes(dataLen);
            dataSegments.push({ offset, bytes: dataBytes });
          }
          break;
        }
        default:
          break;
      }

      root.offset = sectionEnd;
    }

    return ok({
      bytes,
      codeSectionOffset,
      codeSectionSize,
      types,
      imports,
      importedFuncCount,
      funcTypeIndices,
      functions,
      tableSize,
      memoryLimits,
      globals,
      exports,
      elements,
      dataSegments,
      startFuncIndex,
    });
  } catch (e) {
    if (e instanceof WasmDecodeError) {
      return err({ code: "invalid_wasm_binary", message: e.message });
    }
    return err({ code: "invalid_wasm_binary", message: e instanceof Error ? e.message : String(e) });
  }
}

export function findExportedFunc(mod: WasmModuleView, name: string): number | null {
  const exp = mod.exports.find((e) => e.kind === "func" && e.name === name);
  return exp ? exp.index : null;
}

export function getFuncType(mod: WasmModuleView, funcIndex: number): FuncType | null {
  if (funcIndex < mod.importedFuncCount) {
    let seen = 0;
    for (const imp of mod.imports) {
      if (imp.kind !== "func") continue;
      if (seen === funcIndex) {
        return imp.typeIndex !== undefined ? (mod.types[imp.typeIndex] ?? null) : null;
      }
      seen += 1;
    }
    return null;
  }
  const localIdx = funcIndex - mod.importedFuncCount;
  const typeIdx = mod.funcTypeIndices[localIdx];
  return typeIdx !== undefined ? (mod.types[typeIdx] ?? null) : null;
}
