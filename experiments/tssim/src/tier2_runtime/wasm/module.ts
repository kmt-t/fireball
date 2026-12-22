import { err, ok, type Result } from "../../tier1_core/types.ts";
import { ByteCursor, WasmDecodeError } from "./leb128.ts";
import {
  BLOCKTYPE_EMPTY,
  FC_SUBOP,
  isValType,
  OP,
  VALTYPE_F64,
  VALTYPE_I64,
  type ValType,
} from "./opcodes.ts";

/**
 * Immutable zero-copy WASM module view built once at load time ({ROMParsing}, {WasmCodeSectionPC}).
 * - Computes word-based `localOffsets` (`{GOTCHA-INTP-22}`: i32/f32=1w, i64/f64=2w).
 * - Computes `maxOperandWords` per function for single entry-point capacity checking (interpreter.md §2).
 * - Pre-decodes every instruction into `ops` (`rel` annotation pool) with zero hot-path LEB128 decoding.
 * - Precomputes static `BranchEdge` records in **32-bit word units** (zero runtime `controlStack`).
 * - Builds module-wide `BasicBlock[]` carrying mutable `jitCacheReference` (initialized to `0xfe`).
 */
export const MODULE_JIT_REF_UNOBSERVED = 0xfe;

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
  readonly resultWords: number;
  readonly elsePc: number | null;
  readonly endPc: number;
}

export interface BranchEdge {
  targetRel: number;
  targetPc: number;
  readonly stackBaseWords: number;
  readonly resultWords: number;
  readonly isLoop: boolean;
  readonly isFuncReturn: boolean;
}

export interface BasicBlock {
  readonly blockIndex: number;
  readonly funcIndex: number;
  readonly headPc: number;
  readonly endPc: number;
  readonly entryRel: number;
  readonly entryStackWords: number;
  jitCacheReference: number; // u8: 0xfe unobserved, 0xff observed, 0..253 resident slot
}

export interface AnnotatedOp {
  readonly pc: number;
  readonly opcode: number;
  readonly width: number;
  readonly imm0: number; // for drop/select: operand width in words (1 or 2)
  readonly imm1: number;
  readonly immBig: bigint;
  readonly branchEdge: BranchEdge | null;
  readonly elseEdge: BranchEdge | null;
  readonly tableEdges: readonly BranchEdge[] | null;
}

export interface FunctionBody {
  readonly funcIndex: number;
  readonly typeIndex: number;
  readonly localTypes: readonly ValType[]; // params + declared locals
  readonly declaredLocals: readonly ValType[];
  readonly localOffsets: Uint16Array; // word offset per local (params + declared)
  readonly localSlotCount: number; // total 32-bit words for locals
  readonly maxOperandWords: number; // peak operand stack height in 32-bit words
  readonly entryBlockIndex: number;
  readonly startPc: number;
  readonly endPc: number;
  readonly blockMap: ReadonlyMap<number, BlockTarget>;
  readonly ops: readonly AnnotatedOp[];
  readonly pcToRel: ReadonlyMap<number, number>;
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
  readonly blocks: readonly BasicBlock[];
  readonly pcToBlock: ReadonlyMap<number, number>;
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

export function valTypeWords(vt: number): number {
  return vt === VALTYPE_I64 || vt === VALTYPE_F64 ? 2 : 1;
}

function readValType(cursor: ByteCursor): ValType {
  const b = cursor.readU8();
  if (!isValType(b)) throw new WasmDecodeError(`Invalid value type: 0x${b.toString(16)}`);
  return b;
}

function readConstExpr(cursor: ByteCursor): number | bigint {
  const op = cursor.readU8();
  let val: number | bigint;
  switch (op) {
    case OP.I32_CONST: val = cursor.readI32(); break;
    case OP.I64_CONST: val = cursor.readI64(); break;
    case OP.F32_CONST: val = cursor.readF32(); break;
    case OP.F64_CONST: val = cursor.readF64(); break;
    default: throw new WasmDecodeError(`Unsupported const expr opcode: 0x${op.toString(16)}`);
  }
  const end = cursor.readU8();
  if (end !== OP.END) throw new WasmDecodeError(`Expected END (0x0b) in const expr, got 0x${end.toString(16)}`);
  return val;
}

function readLimits(cursor: ByteCursor): MemoryLimits {
  const flag = cursor.readU8();
  if (flag === 0x00) return { initialPages: cursor.readU32(), maxPages: null };
  if (flag === 0x01) return { initialPages: cursor.readU32(), maxPages: cursor.readU32() };
  throw new WasmDecodeError(`Invalid limits flag: 0x${flag.toString(16)}`);
}

interface BuildFrame {
  readonly kind: "func" | "block" | "loop" | "if";
  readonly pc: number;
  readonly bodyRel: number;
  readonly resultWords: number;
  readonly entryWords: number;
  readonly entryWordWidths: readonly number[];
  readonly pendingExits: BranchEdge[];
  elsePc: number | null;
  ifFalseEdge: BranchEdge | null;
  elseSkipEdge: BranchEdge | null;
}

function makeBranchEdge(target: BuildFrame): BranchEdge {
  const edge: BranchEdge = {
    targetRel: target.kind === "loop" ? target.bodyRel : -1,
    targetPc: target.kind === "loop" ? target.pc + 2 : -1,
    stackBaseWords: target.entryWords,
    resultWords: target.kind === "loop" ? 0 : target.resultWords,
    isLoop: target.kind === "loop",
    isFuncReturn: target.kind === "func",
  };
  if (target.kind !== "loop") {
    target.pendingExits.push(edge);
  }
  return edge;
}

function analyzeFunctionBody(
  codeSlice: Uint8Array,
  funcIndex: number,
  startPc: number,
  endPc: number,
  types: readonly FuncType[],
  importedFuncCount: number,
  imports: readonly ImportEntry[],
  funcTypeIndices: readonly number[],
  globals: readonly GlobalDef[],
  localTypes: readonly ValType[],
  resultWords: number,
  moduleBlocks: BasicBlock[],
  pcToBlock: Map<number, number>,
): {
  readonly blockMap: ReadonlyMap<number, BlockTarget>;
  readonly ops: readonly AnnotatedOp[];
  readonly pcToRel: ReadonlyMap<number, number>;
  readonly maxOperandWords: number;
  readonly entryBlockIndex: number;
} {
  const lookupFuncType = (idx: number): FuncType | undefined => {
    if (idx < importedFuncCount) {
      let seen = 0;
      for (const imp of imports) {
        if (imp.kind !== "func") continue;
        if (seen === idx) return imp.typeIndex !== undefined ? types[imp.typeIndex] : undefined;
        seen += 1;
      }
      return undefined;
    }
    const ti = funcTypeIndices[idx - importedFuncCount];
    return ti !== undefined ? types[ti] : undefined;
  };

  const blockMap = new Map<number, BlockTarget>();
  const ops: AnnotatedOp[] = [];
  const pcToRel = new Map<number, number>();
  const frames: BuildFrame[] = [
    {
      kind: "func",
      pc: startPc,
      bodyRel: 0,
      resultWords,
      entryWords: 0,
      entryWordWidths: [],
      pendingExits: [],
      elsePc: null,
      ifFalseEdge: null,
      elseSkipEdge: null,
    },
  ];
  // Track operand word widths abstractly so drop/select/maxOperandWords are exact.
  const wordWidths: number[] = [];
  let stackWords = 0;
  let maxWords = 0;
  const pushW = (w: number): void => {
    wordWidths.push(w);
    stackWords += w;
    if (stackWords > maxWords) maxWords = stackWords;
  };
  const popW = (expected?: number): number => {
    const w = wordWidths.pop() ?? expected ?? 1;
    stackWords = Math.max(0, stackWords - w);
    return w;
  };

  const entryBlockIndex = moduleBlocks.length;
  let openBlockStartPc = startPc;
  let openBlockRel = 0;
  let openBlockStackWords = 0;
  const closeAndOpenBlock = (boundaryPc: number, nextRel: number, startNew: boolean): void => {
    if (boundaryPc > openBlockStartPc) {
      const idx = moduleBlocks.length;
      moduleBlocks.push({
        blockIndex: idx,
        funcIndex,
        headPc: openBlockStartPc,
        endPc: boundaryPc,
        entryRel: openBlockRel,
        entryStackWords: openBlockStackWords,
        jitCacheReference: MODULE_JIT_REF_UNOBSERVED,
      });
      pcToBlock.set(openBlockStartPc, idx);
    }
    if (startNew) {
      openBlockStartPc = boundaryPc;
      openBlockRel = nextRel;
      openBlockStackWords = stackWords;
    }
  };

  const cursor = new ByteCursor(codeSlice, startPc, endPc);
  while (cursor.offset < endPc) {
    const pc = cursor.offset;
    const rel = ops.length;
    pcToRel.set(pc, rel);
    const opcode = cursor.readU8();
    let imm0 = 0;
    let imm1 = 0;
    let immBig = 0n;
    let branchEdge: BranchEdge | null = null;
    let elseEdge: BranchEdge | null = null;
    let tableEdges: BranchEdge[] | null = null;

    if (opcode === OP.LOOP && pc > openBlockStartPc) {
      closeAndOpenBlock(pc, rel, true);
    }

    switch (opcode) {
      case OP.BLOCK:
      case OP.LOOP:
      case OP.IF: {
        const bt = cursor.readU8();
        imm0 = bt;
        const bw = bt === BLOCKTYPE_EMPTY ? 0 : valTypeWords(bt);
        if (opcode === OP.IF) {
          popW(1);
          const falseEdge: BranchEdge = {
            targetRel: -1, targetPc: -1, stackBaseWords: stackWords,
            resultWords: 0, isLoop: false, isFuncReturn: false,
          };
          branchEdge = falseEdge;
          frames.push({
            kind: "if", pc, bodyRel: rel + 1, resultWords: bw, entryWords: stackWords,
            entryWordWidths: [...wordWidths], pendingExits: [], elsePc: null, ifFalseEdge: falseEdge, elseSkipEdge: null,
          });
        } else {
          frames.push({
            kind: opcode === OP.BLOCK ? "block" : "loop", pc, bodyRel: rel + 1, resultWords: bw,
            entryWords: stackWords, entryWordWidths: [...wordWidths], pendingExits: [], elsePc: null, ifFalseEdge: null, elseSkipEdge: null,
          });
        }
        break;
      }
      case OP.ELSE: {
        const top = frames[frames.length - 1];
        if (!top || top.kind !== "if") throw new WasmDecodeError(`Unexpected ELSE at code pc ${pc}`);
        top.elsePc = pc;
        if (top.ifFalseEdge) {
          top.ifFalseEdge.targetRel = rel + 1;
          top.ifFalseEdge.targetPc = cursor.offset;
        }
        const skipEdge: BranchEdge = {
          targetRel: -1, targetPc: -1, stackBaseWords: top.entryWords,
          resultWords: 0, isLoop: false, isFuncReturn: false,
        };
        top.elseSkipEdge = skipEdge;
        elseEdge = skipEdge;
        stackWords = top.entryWords;
        wordWidths.length = 0;
        wordWidths.push(...top.entryWordWidths);
        break;
      }
      case OP.END: {
        const top = frames.pop();
        if (!top) throw new WasmDecodeError(`Unexpected END at code pc ${pc}`);
        const afterRel = rel + 1;
        const afterPc = cursor.offset;
        for (const e of top.pendingExits) { e.targetRel = afterRel; e.targetPc = afterPc; }
        if (top.kind !== "func") {
          if (top.ifFalseEdge && top.ifFalseEdge.targetRel === -1) {
            top.ifFalseEdge.targetRel = afterRel;
            top.ifFalseEdge.targetPc = afterPc;
          }
          if (top.elseSkipEdge) {
            top.elseSkipEdge.targetRel = afterRel;
            top.elseSkipEdge.targetPc = afterPc;
          }
          blockMap.set(top.pc, {
            kind: top.kind, resultWords: top.resultWords, elsePc: top.elsePc, endPc: pc,
          });
          stackWords = top.entryWords + top.resultWords;
          wordWidths.length = 0;
          wordWidths.push(...top.entryWordWidths);
          if (top.resultWords > 0) wordWidths.push(top.resultWords);
        }
        break;
      }
      case OP.BR:
      case OP.BR_IF: {
        imm0 = cursor.readU32();
        if (opcode === OP.BR_IF) popW(1);
        const target = frames[frames.length - 1 - imm0];
        if (!target) throw new WasmDecodeError(`branch depth OOB (${imm0}) at code pc ${pc}`);
        branchEdge = makeBranchEdge(target);
        break;
      }
      case OP.BR_TABLE: {
        const count = cursor.readU32();
        const edges: BranchEdge[] = [];
        for (let i = 0; i <= count; i += 1) {
          const depth = cursor.readU32();
          const target = frames[frames.length - 1 - depth];
          if (!target) throw new WasmDecodeError(`br_table depth OOB (${depth}) at code pc ${pc}`);
          edges.push(makeBranchEdge(target));
        }
        popW(1);
        tableEdges = edges;
        break;
      }
      case OP.CALL: {
        imm0 = cursor.readU32();
        const ft = lookupFuncType(imm0);
        if (ft) {
          for (let i = 0; i < ft.params.length; i += 1) popW();
          for (const rt of ft.results) pushW(valTypeWords(rt));
        }
        break;
      }
      case OP.CALL_INDIRECT: {
        imm0 = cursor.readU32();
        imm1 = cursor.readU32();
        popW(1);
        const ft = types[imm0];
        if (ft) {
          for (let i = 0; i < ft.params.length; i += 1) popW();
          for (const rt of ft.results) pushW(valTypeWords(rt));
        }
        break;
      }
      case OP.LOCAL_GET:
        imm0 = cursor.readU32();
        pushW(valTypeWords(localTypes[imm0] ?? 0x7f));
        break;
      case OP.LOCAL_SET:
        imm0 = cursor.readU32();
        popW(valTypeWords(localTypes[imm0] ?? 0x7f));
        break;
      case OP.LOCAL_TEE:
        imm0 = cursor.readU32();
        break;
      case OP.GLOBAL_GET:
        imm0 = cursor.readU32();
        pushW(valTypeWords(globals[imm0]?.valType ?? 0x7f));
        break;
      case OP.GLOBAL_SET:
        imm0 = cursor.readU32();
        popW(valTypeWords(globals[imm0]?.valType ?? 0x7f));
        break;
      case OP.MEMORY_SIZE:
        imm0 = cursor.readU32();
        pushW(1);
        break;
      case OP.MEMORY_GROW:
        imm0 = cursor.readU32();
        break;
      case OP.I32_CONST:
        imm0 = cursor.readI32();
        pushW(1);
        break;
      case OP.I64_CONST:
        immBig = cursor.readI64();
        pushW(2);
        break;
      case OP.F32_CONST:
        imm0 = cursor.readF32();
        pushW(1);
        break;
      case OP.F64_CONST:
        imm0 = cursor.readF64();
        pushW(2);
        break;
      case OP.DROP:
        imm0 = popW(1);
        break;
      case OP.SELECT: {
        popW(1); // cond
        const w = popW(1);
        popW(w);
        pushW(w);
        imm0 = w;
        break;
      }
      case OP.PREFIX_FC: {
        imm0 = cursor.readU32();
        if (imm0 === FC_SUBOP.MEMORY_COPY) {
          cursor.readU8();
          cursor.readU8();
          popW(1); popW(1); popW(1);
        } else if (imm0 === FC_SUBOP.MEMORY_FILL) {
          cursor.readU8();
          popW(1); popW(1); popW(1);
        } else if (imm0 >= 0 && imm0 <= 3) {
          popW(); pushW(1);
        } else if (imm0 >= 4 && imm0 <= 7) {
          popW(); pushW(2);
        }
        break;
      }
      default: {
        if (opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32) {
          imm0 = cursor.readU32();
          imm1 = cursor.readU32();
          if (opcode >= OP.I32_STORE) {
            popW(); popW(1);
          } else {
            popW(1);
            pushW(opcode === OP.I64_LOAD || opcode === OP.F64_LOAD || opcode === OP.I64_LOAD32_S || opcode === OP.I64_LOAD32_U ? 2 : 1);
          }
        } else if (opcode >= OP.I32_EQZ && opcode <= OP.I32_GE_U) {
          if (opcode !== OP.I32_EQZ) popW(1);
          popW(1); pushW(1);
        } else if (opcode >= OP.I64_EQZ && opcode <= OP.F64_GE) {
          if (opcode !== OP.I64_EQZ) popW();
          popW(); pushW(1);
        } else if (opcode >= OP.I32_ADD && opcode <= OP.I32_ROTR) {
          popW(1); popW(1); pushW(1);
        } else if (opcode >= OP.I64_ADD && opcode <= OP.I64_SHR_U) {
          popW(); popW(); pushW(2);
        } else if (opcode >= OP.F32_ADD && opcode <= OP.F32_DIV) {
          popW(1); popW(1); pushW(1);
        } else if (opcode >= OP.F64_ADD && opcode <= OP.F64_DIV) {
          popW(2); popW(2); pushW(2);
        } else if (opcode === OP.I32_WRAP_I64 || opcode === OP.F32_DEMOTE_F64) {
          popW(2); pushW(1);
        } else if (opcode === OP.I64_EXTEND_I32_S || opcode === OP.I64_EXTEND_I32_U || opcode === OP.F64_PROMOTE_F32) {
          popW(1); pushW(2);
        } else if (opcode === OP.F32_CONVERT_I32_S || opcode === OP.F32_CONVERT_I32_U) {
          popW(1); pushW(1);
        } else if (opcode === OP.F64_CONVERT_I32_S || opcode === OP.F64_CONVERT_I32_U) {
          popW(1); pushW(2);
        }
        break;
      }
    }

    ops.push({ pc, opcode, width: cursor.offset - pc, imm0, imm1, immBig, branchEdge, elseEdge, tableEdges });
    if (opcode === OP.BR || opcode === OP.BR_IF || opcode === OP.BR_TABLE || opcode === OP.RETURN || opcode === OP.IF || opcode === OP.ELSE || opcode === OP.CALL || opcode === OP.CALL_INDIRECT) {
      closeAndOpenBlock(cursor.offset, ops.length, cursor.offset < endPc);
    }
  }

  closeAndOpenBlock(endPc, ops.length, false);
  if (frames.length !== 0) throw new WasmDecodeError("Unclosed block/loop/if in function body");
  return { blockMap, ops, pcToRel, maxOperandWords: maxWords, entryBlockIndex };
}

export function loadWasmModule(bytes: Uint8Array): Result<WasmModuleView, WasmLoadError> {
  try {
    if (bytes.byteLength < 8) throw new WasmDecodeError("WASM binary shorter than 8-byte header");
    if (
      bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d ||
      bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00
    ) {
      throw new WasmDecodeError("Invalid WASM magic or version");
    }

    const types: FuncType[] = [];
    const imports: ImportEntry[] = [];
    const funcTypeIndices: number[] = [];
    const functions: FunctionBody[] = [];
    const blocks: BasicBlock[] = [];
    const pcToBlock = new Map<number, number>();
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
      if (sectionEnd > bytes.byteLength) throw new WasmDecodeError(`Section ${sectionId} overflows binary`);
      const sec = new ByteCursor(bytes, sectionStart, sectionEnd);

      switch (sectionId) {
        case 0: break;
        case 1: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            if (sec.readU8() !== 0x60) throw new WasmDecodeError("Unsupported type form");
            const pCount = sec.readU32();
            const params: ValType[] = [];
            for (let p = 0; p < pCount; p += 1) params.push(readValType(sec));
            const rCount = sec.readU32();
            const results: ValType[] = [];
            for (let r = 0; r < rCount; r += 1) results.push(readValType(sec));
            types.push({ params, results });
          }
          break;
        }
        case 2: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const moduleName = sec.readName();
            const fieldName = sec.readName();
            const kind = sec.readU8();
            if (kind === 0) {
              imports.push({ module: moduleName, name: fieldName, kind: "func", typeIndex: sec.readU32() });
              importedFuncCount += 1;
            } else if (kind === 1) {
              sec.readU8();
              tableSize = readLimits(sec).initialPages;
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
        case 3: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) funcTypeIndices.push(sec.readU32());
          break;
        }
        case 4: {
          if (sec.readU32() > 0) {
            sec.readU8();
            tableSize = readLimits(sec).initialPages;
          }
          break;
        }
        case 5: {
          const count = sec.readU32();
          if (count > 1) {
            return err({ code: "unsupported_feature", message: "Only single linear memory is supported ({Wasm32Only})" });
          }
          if (count === 1) memoryLimits = readLimits(sec);
          break;
        }
        case 6: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            globals.push({ valType: readValType(sec), mutable: sec.readU8() === 1, initValue: readConstExpr(sec) });
          }
          break;
        }
        case 7: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const name = sec.readName();
            const kb = sec.readU8();
            const index = sec.readU32();
            exports.push({
              name,
              kind: kb === 0 ? "func" : kb === 1 ? "table" : kb === 2 ? "memory" : "global",
              index,
            });
          }
          break;
        }
        case 8:
          startFuncIndex = sec.readU32();
          break;
        case 9: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            sec.readU32();
            const offset = Number(readConstExpr(sec));
            const n = sec.readU32();
            const funcIndices: number[] = [];
            for (let j = 0; j < n; j += 1) funcIndices.push(sec.readU32());
            elements.push({ offset, funcIndices });
          }
          break;
        }
        case 10: {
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
            if (bodyEndAbs > sectionEnd) throw new WasmDecodeError(`Function body ${i} overflows code section`);
            const declCount = sec.readU32();
            const declaredLocals: ValType[] = [];
            for (let d = 0; d < declCount; d += 1) {
              const lc = sec.readU32();
              const vt = readValType(sec);
              for (let k = 0; k < lc; k += 1) declaredLocals.push(vt);
            }
            const startPc = sec.offset - sectionStart;
            const endPc = bodyEndAbs - sectionStart;
            const typeIdx = funcTypeIndices[i]!;
            const fnType = types[typeIdx];
            const localTypes: ValType[] = [...(fnType?.params ?? []), ...declaredLocals];
            // {GOTCHA-INTP-22}: word offsets (i32/f32 = 1 word, i64/f64 = 2 words)
            const localOffsets = new Uint16Array(localTypes.length);
            let slotCursor = 0;
            for (let li = 0; li < localTypes.length; li += 1) {
              localOffsets[li] = slotCursor;
              slotCursor += valTypeWords(localTypes[li]!);
            }
            const resultWords = (fnType?.results ?? []).reduce((a, vt) => a + valTypeWords(vt), 0);
            const analyzed = analyzeFunctionBody(
              codeSlice,
              importedFuncCount + i,
              startPc,
              endPc,
              types,
              importedFuncCount,
              imports,
              funcTypeIndices,
              globals,
              localTypes,
              resultWords,
              blocks,
              pcToBlock,
            );
            functions.push({
              funcIndex: importedFuncCount + i,
              typeIndex: typeIdx,
              localTypes,
              declaredLocals,
              localOffsets,
              localSlotCount: slotCursor,
              maxOperandWords: analyzed.maxOperandWords,
              entryBlockIndex: analyzed.entryBlockIndex,
              startPc,
              endPc,
              blockMap: analyzed.blockMap,
              ops: analyzed.ops,
              pcToRel: analyzed.pcToRel,
            });
            sec.offset = bodyEndAbs;
          }
          break;
        }
        case 11: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            if (sec.readU32() !== 0) throw new WasmDecodeError("Unsupported data segment mode");
            const offset = Number(readConstExpr(sec));
            const dataLen = sec.readU32();
            dataSegments.push({ offset, bytes: sec.readBytes(dataLen) });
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
      blocks,
      pcToBlock,
      tableSize,
      memoryLimits,
      globals,
      exports,
      elements,
      dataSegments,
      startFuncIndex,
    });
  } catch (e) {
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
  const typeIdx = mod.funcTypeIndices[funcIndex - mod.importedFuncCount];
  return typeIdx !== undefined ? (mod.types[typeIdx] ?? null) : null;
}
