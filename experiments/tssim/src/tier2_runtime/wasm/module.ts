import {
  BumpArena,
  fnv1a32Bytes,
  ReadOnlyRadixBinaryTreeView,
} from "../../tier1_core/containers.ts";
import { err, ok, type Result } from "../../tier1_core/types.ts";
import { BLOCK_INDEX_NONE, JIT_REF_UNOBSERVED } from "../plugin.ts";
import { ByteCursor, WasmDecodeError } from "./leb128.ts";
import {
  BLOCKTYPE_EMPTY,
  FC_SUBOP,
  isValType,
  NUMERIC_STACK_EFFECT,
  OP,
  VALTYPE_F32,
  VALTYPE_F64,
  VALTYPE_I64,
  type ValType,
} from "./opcodes.ts";

/**
 * Immutable zero-copy WASM module view built once at load time ({ROMParsing}, {WasmCodeSectionPC}).
 * - Computes word-based `localOffsets` (`{GOTCHA-INTP-22}`: i32/f32=1w, i64/f64=2w).
 * - Computes `maxOperandWords` per function for single entry-point capacity checking (interpreter.md §2).
 * - Pre-decodes every instruction into `ops` (`rel` annotation pool) with zero hot-path LEB128 decoding.
 * - Precomputes static `BranchEdge` records in **32-bit word units** with direct `targetBlockIndex`.
 * - Zero `Map`/`Set` indices (jit_abi.md §3, interpreter_annotations.md §3.1, runtime_loader.md §3.1).
 */
export interface FuncType {
  readonly params: readonly ValType[];
  readonly results: readonly ValType[];
}

/**
 * Zero-copy ROM-resident import/export descriptors (runtime_loader.md §3.3).
 * Names stay in `mod.bytes` as (offset, length) spans without RAM string copies.
 */
export interface ImportEntry {
  readonly moduleOffset: number;
  readonly moduleLength: number;
  readonly nameOffset: number;
  readonly nameLength: number;
  readonly kind: "func" | "table" | "memory" | "global";
  readonly typeIndex?: number;
}

export interface GlobalDef {
  readonly valType: ValType;
  readonly mutable: boolean;
  readonly initValue: number | bigint;
}

export interface ExportEntry {
  readonly nameOffset: number;
  readonly nameLength: number;
  readonly kind: "func" | "table" | "memory" | "global";
  readonly index: number;
}

export interface DecodedEntity {
  readonly kind: "SECTION" | "FUNCTION" | "GLOBAL" | "DATA";
  readonly startOffset: number;
  readonly endOffset: number;
  readonly index: number;
}

export interface BranchEdge {
  targetRel: number;
  targetPc: number;
  targetBlockIndex: number; // BLOCK_INDEX_NONE if unchanged / func return
  readonly stackBaseWords: number;
  readonly resultWords: number;
  readonly isLoop: boolean;
  readonly isFuncReturn: boolean;
}

export interface BasicBlock {
  readonly blockIndex: number;
  readonly funcIndex: number;
  readonly headPc: number;
  endPc: number; // exclusive
  readonly entryRel: number;
  readonly entryStackWords: number;
  nextBlockIndex: number; // BLOCK_INDEX_NONE if none
  loopsToBlockIndex: number; // BLOCK_INDEX_NONE if not a loop head
  loopEndPc: number; // matching END pc for loop-head blocks (0 otherwise)
  loopExitRel: number; // annotation cursor right after loop END
  loopExitBlockIndex: number; // block opening right after loop END (if any)
  jitCacheReference: number; // u8: 0xfe unobserved, 0xff observed, 0..0xfd resident slot
}

export interface AnnotatedOp {
  readonly pc: number;
  readonly opcode: number;
  readonly width: number;
  readonly imm0: number; // for drop/select: operand width in words (1 or 2)
  readonly imm1: number;
  readonly immBig: bigint;
  targetBlockIndex: number; // loop block for LOOP, then block for IF, return block for CALL/CALL_INDIRECT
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
  readonly ops: readonly AnnotatedOp[];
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
  readonly funcImports: readonly ImportEntry[];
  readonly importedFuncCount: number;
  readonly funcTypeIndices: readonly number[];
  readonly functions: readonly FunctionBody[];
  readonly blocks: readonly BasicBlock[];
  readonly tableSize: number;
  readonly memoryLimits: MemoryLimits | null;
  readonly globals: readonly GlobalDef[];
  readonly exports: readonly ExportEntry[];
  readonly exportIndex: ReadOnlyRadixBinaryTreeView<ExportEntry>;
  readonly importIndex: ReadOnlyRadixBinaryTreeView<ImportEntry>;
  readonly entityOffsetIndex: ReadOnlyRadixBinaryTreeView<DecodedEntity>;
  readonly elementSectionOffset: number;
  readonly elementSectionSize: number;
  readonly dataSectionOffset: number;
  readonly dataSectionSize: number;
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

function readConstExpr(cursor: ByteCursor, globals: readonly GlobalDef[]): number | bigint {
  const op = cursor.readU8();
  let val: number | bigint;
  switch (op) {
    case OP.I32_CONST: val = cursor.readI32(); break;
    case OP.I64_CONST: val = cursor.readI64(); break;
    case OP.F32_CONST: val = cursor.readF32(); break;
    case OP.F64_CONST: val = cursor.readF64(); break;
    case OP.GLOBAL_GET: {
      const idx = cursor.readU32();
      const g = globals[idx];
      if (!g || g.mutable) throw new WasmDecodeError(`Invalid const expr global.get ${idx}`);
      val = g.initValue;
      break;
    }
    default: throw new WasmDecodeError(`Unsupported const expr opcode: 0x${op.toString(16)}`);
  }
  const end = cursor.readU8();
  if (end !== OP.END) throw new WasmDecodeError(`Expected END (0x0b) in const expr, got 0x${end.toString(16)}`);
  return val;
}

function readBlockType(
  cursor: ByteCursor,
  types: readonly FuncType[],
): { imm: number; paramWords: number; resultWords: number; paramWordWidths: number[]; resultWordWidths: number[] } {
  const s = cursor.readS33();
  if (s === -64) return { imm: BLOCKTYPE_EMPTY, paramWords: 0, resultWords: 0, paramWordWidths: [], resultWordWidths: [] };
  if (s < 0) {
    const bt = s + 128;
    if (!isValType(bt)) throw new WasmDecodeError(`Invalid block type: ${s}`);
    const w = valTypeWords(bt);
    return { imm: bt, paramWords: 0, resultWords: w, paramWordWidths: [], resultWordWidths: [w] };
  }
  const ft = types[s];
  if (!ft) throw new WasmDecodeError(`Unknown block type index: ${s}`);
  const paramWordWidths = ft.params.map((vt) => valTypeWords(vt));
  const resultWordWidths = ft.results.map((vt) => valTypeWords(vt));
  const paramWords = paramWordWidths.reduce((acc, w) => acc + w, 0);
  const resultWords = resultWordWidths.reduce((acc, w) => acc + w, 0);
  return { imm: s, paramWords, resultWords, paramWordWidths, resultWordWidths };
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
  readonly loopBlockIndex: number;
  readonly paramWords: number;
  readonly resultWords: number;
  readonly paramWordWidths: readonly number[];
  readonly resultWordWidths: readonly number[];
  readonly entryWords: number;
  readonly entryWordWidths: readonly number[];
  readonly pendingExits: BranchEdge[];
  elsePc: number | null;
  ifFalseEdge: BranchEdge | null;
  elseSkipEdge: BranchEdge | null;
}

function makeBranchEdge(target: BuildFrame): BranchEdge {
  const isLoop = target.kind === "loop";
  const edge: BranchEdge = {
    targetRel: isLoop ? target.bodyRel : -1,
    targetPc: isLoop ? target.pc + 2 : -1,
    targetBlockIndex: isLoop ? target.loopBlockIndex : BLOCK_INDEX_NONE,
    stackBaseWords: target.entryWords,
    resultWords: isLoop ? target.paramWords : target.resultWords,
    isLoop,
    isFuncReturn: target.kind === "func",
  };
  if (!isLoop) {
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
): {
  readonly ops: readonly AnnotatedOp[];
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

  const ops: AnnotatedOp[] = [];
  const frames: BuildFrame[] = [
    {
      kind: "func",
      pc: startPc,
      bodyRel: 0,
      loopBlockIndex: BLOCK_INDEX_NONE,
      paramWords: 0,
      resultWords,
      paramWordWidths: [],
      resultWordWidths: [],
      entryWords: 0,
      entryWordWidths: [],
      pendingExits: [],
      elsePc: null,
      ifFalseEdge: null,
      elseSkipEdge: null,
    },
  ];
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

  const openBlock = (headPc: number, entryRel: number, entryStackWords: number): BasicBlock => {
    const idx = moduleBlocks.length;
    if (idx >= BLOCK_INDEX_NONE) {
      throw new WasmDecodeError("Module exceeded 65,534 BasicBlocks");
    }
    const blk: BasicBlock = {
      blockIndex: idx,
      funcIndex,
      headPc,
      endPc: headPc,
      entryRel,
      entryStackWords,
      nextBlockIndex: BLOCK_INDEX_NONE,
      loopsToBlockIndex: BLOCK_INDEX_NONE,
      loopEndPc: 0,
      loopExitRel: 0,
      loopExitBlockIndex: BLOCK_INDEX_NONE,
      jitCacheReference: JIT_REF_UNOBSERVED,
    };
    moduleBlocks.push(blk);
    return blk;
  };

  const pendingLoopExits: number[] = [];
  const entryBlock = openBlock(startPc, 0, 0);
  let activeBlock = entryBlock;

  const closeAndOpenBlock = (boundaryPc: number, nextRel: number, startNew: boolean, linkNext: boolean): void => {
    if (boundaryPc > activeBlock.headPc) {
      activeBlock.endPc = boundaryPc;
      if (startNew) {
        const prev = activeBlock;
        activeBlock = openBlock(boundaryPc, nextRel, stackWords);
        if (linkNext) prev.nextBlockIndex = activeBlock.blockIndex;
        for (let i = pendingLoopExits.length - 1; i >= 0; i -= 1) {
          const loopIdx = pendingLoopExits[i]!;
          const loopBlk = moduleBlocks[loopIdx]!;
          if (loopBlk.loopEndPc + 1 === boundaryPc) {
            loopBlk.loopExitBlockIndex = activeBlock.blockIndex;
            pendingLoopExits.splice(i, 1);
          }
        }
      }
    }
  };

  const cursor = new ByteCursor(codeSlice, startPc, endPc);
  while (cursor.offset < endPc) {
    const pc = cursor.offset;
    const rel = ops.length;
    const opcode = cursor.readU8();
    let imm0 = 0;
    let imm1 = 0;
    let immBig = 0n;
    let targetBlockIndex = BLOCK_INDEX_NONE;
    let branchEdge: BranchEdge | null = null;
    let elseEdge: BranchEdge | null = null;
    let tableEdges: BranchEdge[] | null = null;
    let closedIfFrame: BuildFrame | null = null;
    let closedNonLoopBlock = false;
    let closedElseFrame: BuildFrame | null = null;

    if (opcode === OP.LOOP && pc > activeBlock.headPc) {
      closeAndOpenBlock(pc, rel, true, true);
    }

    switch (opcode) {
      case OP.BLOCK:
      case OP.LOOP:
      case OP.IF: {
        const bt = readBlockType(cursor, types);
        imm0 = bt.imm;
        const bw = bt.resultWords;
        if (opcode === OP.IF) popW(1);
        const entryWords = stackWords - bt.paramWords;
        const entryWordWidths = wordWidths.slice(0, Math.max(0, wordWidths.length - bt.paramWordWidths.length));
        if (opcode === OP.IF) {
          const falseEdge: BranchEdge = {
            targetRel: -1, targetPc: -1, targetBlockIndex: BLOCK_INDEX_NONE,
            stackBaseWords: entryWords, resultWords: bt.paramWords, isLoop: false, isFuncReturn: false,
          };
          branchEdge = falseEdge;
          frames.push({
            kind: "if", pc, bodyRel: rel + 1, loopBlockIndex: BLOCK_INDEX_NONE,
            paramWords: bt.paramWords, resultWords: bw,
            paramWordWidths: bt.paramWordWidths, resultWordWidths: bt.resultWordWidths,
            entryWords, entryWordWidths, pendingExits: [],
            elsePc: null, ifFalseEdge: falseEdge, elseSkipEdge: null,
          });
        } else if (opcode === OP.LOOP) {
          activeBlock.loopsToBlockIndex = activeBlock.blockIndex;
          targetBlockIndex = activeBlock.blockIndex;
          frames.push({
            kind: "loop", pc, bodyRel: rel + 1, loopBlockIndex: activeBlock.blockIndex,
            paramWords: bt.paramWords, resultWords: bw,
            paramWordWidths: bt.paramWordWidths, resultWordWidths: bt.resultWordWidths,
            entryWords, entryWordWidths, pendingExits: [],
            elsePc: null, ifFalseEdge: null, elseSkipEdge: null,
          });
        } else {
          frames.push({
            kind: "block", pc, bodyRel: rel + 1, loopBlockIndex: BLOCK_INDEX_NONE,
            paramWords: bt.paramWords, resultWords: bw,
            paramWordWidths: bt.paramWordWidths, resultWordWidths: bt.resultWordWidths,
            entryWords, entryWordWidths, pendingExits: [],
            elsePc: null, ifFalseEdge: null, elseSkipEdge: null,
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
          targetRel: -1, targetPc: -1, targetBlockIndex: BLOCK_INDEX_NONE,
          stackBaseWords: top.entryWords, resultWords: top.resultWords, isLoop: false, isFuncReturn: false,
        };
        top.elseSkipEdge = skipEdge;
        elseEdge = skipEdge;
        closedElseFrame = top;
        stackWords = top.entryWords + top.paramWords;
        wordWidths.length = 0;
        wordWidths.push(...top.entryWordWidths, ...top.paramWordWidths);
        break;
      }
      case OP.END: {
        const top = frames.pop();
        if (!top) throw new WasmDecodeError(`Unexpected END at code pc ${pc}`);
        const afterRel = rel + 1;
        const afterPc = cursor.offset;
        for (const e of top.pendingExits) { e.targetRel = afterRel; e.targetPc = afterPc; }
        if (top.kind === "loop") {
          const loopBlk = moduleBlocks[top.loopBlockIndex]!;
          loopBlk.loopEndPc = pc;
          loopBlk.loopExitRel = afterRel;
          pendingLoopExits.push(top.loopBlockIndex);
        } else if (top.kind !== "func") {
          if (top.ifFalseEdge && top.ifFalseEdge.targetRel === -1) {
            top.ifFalseEdge.targetRel = afterRel;
            top.ifFalseEdge.targetPc = afterPc;
          }
          if (top.elseSkipEdge) {
            top.elseSkipEdge.targetRel = afterRel;
            top.elseSkipEdge.targetPc = afterPc;
          }
          closedIfFrame = top;
          closedNonLoopBlock = true;
        }
        if (top.kind !== "func") {
          stackWords = top.entryWords + top.resultWords;
          wordWidths.length = 0;
          wordWidths.push(...top.entryWordWidths, ...top.resultWordWidths);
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
        imm0 = cursor.readF32Bits();
        pushW(1);
        break;
      case OP.F64_CONST:
        immBig = cursor.readF64Bits();
        pushW(2);
        break;
      case OP.DROP:
        imm0 = popW(1);
        break;
      case OP.SELECT: {
        popW(1);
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
            const isWideLoad =
              opcode === OP.I64_LOAD ||
              opcode === OP.F64_LOAD ||
              (opcode >= OP.I64_LOAD8_S && opcode <= OP.I64_LOAD32_U);
            pushW(isWideLoad ? 2 : 1);
          }
        } else {
          const eff = NUMERIC_STACK_EFFECT[opcode]!;
          if (eff !== 0xff) {
            let popWords = eff >>> 4;
            while (popWords > 0) {
              popWords -= popW(1);
            }
            const pushWords = eff & 0xf;
            if (pushWords > 0) pushW(pushWords);
          } else if (opcode !== OP.UNREACHABLE && opcode !== OP.NOP && opcode !== OP.RETURN) {
            throw new WasmDecodeError(`Illegal opcode: 0x${opcode.toString(16)}`);
          }
        }
        break;
      }
    }

    const opRecord: AnnotatedOp = {
      pc,
      opcode,
      width: cursor.offset - pc,
      imm0,
      imm1,
      immBig,
      targetBlockIndex,
      branchEdge,
      elseEdge,
      tableEdges,
    };
    ops.push(opRecord);

    const splitsHere =
      opcode === OP.BR ||
      opcode === OP.BR_IF ||
      opcode === OP.BR_TABLE ||
      opcode === OP.RETURN ||
      opcode === OP.UNREACHABLE ||
      opcode === OP.IF ||
      opcode === OP.ELSE ||
      opcode === OP.CALL ||
      opcode === OP.CALL_INDIRECT ||
      closedNonLoopBlock;

    if (splitsHere) {
      const linkNext =
        opcode === OP.BR_IF ||
        opcode === OP.IF ||
        opcode === OP.CALL ||
        opcode === OP.CALL_INDIRECT ||
        closedNonLoopBlock;
      closeAndOpenBlock(cursor.offset, ops.length, cursor.offset < endPc, linkNext);
      const nextBlockIdx = cursor.offset < endPc ? activeBlock.blockIndex : BLOCK_INDEX_NONE;
      if (opcode === OP.IF || opcode === OP.CALL || opcode === OP.CALL_INDIRECT || closedNonLoopBlock) {
        opRecord.targetBlockIndex = nextBlockIdx;
      }
      if (closedElseFrame && closedElseFrame.ifFalseEdge) {
        closedElseFrame.ifFalseEdge.targetBlockIndex = nextBlockIdx;
      }
      if (closedIfFrame) {
        for (const e of closedIfFrame.pendingExits) e.targetBlockIndex = nextBlockIdx;
        if (closedIfFrame.ifFalseEdge && closedIfFrame.ifFalseEdge.targetBlockIndex === BLOCK_INDEX_NONE) {
          closedIfFrame.ifFalseEdge.targetBlockIndex = nextBlockIdx;
        }
        if (closedIfFrame.elseSkipEdge) {
          closedIfFrame.elseSkipEdge.targetBlockIndex = nextBlockIdx;
        }
      }
    }
  }

  if (endPc > activeBlock.headPc) {
    activeBlock.endPc = endPc;
  }
  if (frames.length !== 0) throw new WasmDecodeError("Unclosed block/loop/if in function body");
  return { ops, maxOperandWords: maxWords, entryBlockIndex: entryBlock.blockIndex };
}

function readRomNameSpan(cursor: ByteCursor): { offset: number; length: number } {
  const len = cursor.readU32();
  const start = cursor.offset;
  const raw = cursor.readBytes(len);
  UTF8_VALIDATOR.decode(raw);
  return { offset: start, length: len };
}

function romSpanEqualsBytes(bytes: Uint8Array, offset: number, length: number, target: Uint8Array): boolean {
  if (length !== target.byteLength) return false;
  for (let i = 0; i < length; i += 1) {
    if (bytes[offset + i] !== target[i]) return false;
  }
  return true;
}

function hashImportPairBytes(bytes: Uint8Array, mOff: number, mLen: number, fOff: number, fLen: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < mLen; i += 1) {
    h ^= bytes[mOff + i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  for (let i = 0; i < fLen; i += 1) {
    h ^= bytes[fOff + i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface LoaderLimits {
  readonly maxFunctions?: number;
  readonly maxTypes?: number;
  readonly maxImports?: number;
  readonly maxGlobals?: number;
  readonly maxLocals?: number;
  readonly maxFunctionArguments?: number;
  readonly maxNestingDepth?: number;
  readonly maxLinearMemoryPages?: number;
}

const UTF8_VALIDATOR = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

export function loadWasmModule(
  bytes: Uint8Array,
  arena?: BumpArena,
  limits?: LoaderLimits,
): Result<WasmModuleView, WasmLoadError> {
  const watermark = arena ? arena.save() : 0;
  try {
    if (bytes.byteLength < 8) throw new WasmDecodeError("WASM binary shorter than 8-byte header");
    if (
      bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d ||
      bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00
    ) {
      throw new WasmDecodeError("Invalid WASM magic or version");
    }
    if (arena && arena.alloc(64, 8) === null) {
      throw new WasmDecodeError("Runtime metadata arena exhausted");
    }

    const types: FuncType[] = [];
    const imports: ImportEntry[] = [];
    const funcTypeIndices: number[] = [];
    const functions: FunctionBody[] = [];
    const blocks: BasicBlock[] = [];
    const globals: GlobalDef[] = [];
    const exports: ExportEntry[] = [];
    const entities: DecodedEntity[] = [];
    let tableSize = 0;
    let memoryLimits: MemoryLimits | null = null;
    let startFuncIndex: number | null = null;
    let codeSectionOffset = 0;
    let codeSectionSize = 0;
    let elementSectionOffset = 0;
    let elementSectionSize = 0;
    let dataSectionOffset = 0;
    let dataSectionSize = 0;
    let dataSegmentCount = 0;
    let importedFuncCount = 0;

    const root = new ByteCursor(bytes, 8, bytes.byteLength);
    let lastSectionOrder = 0;
    let dataCount: number | null = null;
    while (root.remaining > 0) {
      const secHeaderStart = root.offset;
      const sectionId = root.readU8();
      if (sectionId > 12) {
        throw new WasmDecodeError(`Malformed section id: ${sectionId}`);
      }
      if (sectionId !== 0) {
        // DataCount (12) sits between Element (9) and Code (10) in WebAssembly binary order.
        const order = sectionId === 12 ? 9.5 : sectionId;
        if (order <= lastSectionOrder) {
          throw new WasmDecodeError(`Section ${sectionId} out of order or duplicated`);
        }
        lastSectionOrder = order;
      }
      const sectionLen = root.readU32();
      const sectionStart = root.offset;
      const sectionEnd = sectionStart + sectionLen;
      if (sectionEnd > bytes.byteLength) throw new WasmDecodeError(`Section ${sectionId} overflows binary`);
      entities.push({ kind: "SECTION", startOffset: secHeaderStart, endOffset: sectionEnd, index: sectionId });
      const sec = new ByteCursor(bytes, sectionStart, sectionEnd);

      switch (sectionId) {
        case 0:
          sec.readName();
          break;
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
            const modSpan = readRomNameSpan(sec);
            const fldSpan = readRomNameSpan(sec);
            const kind = sec.readU8();
            if (kind === 0) {
              imports.push({
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "func",
                typeIndex: sec.readU32(),
              });
              importedFuncCount += 1;
            } else if (kind === 1) {
              sec.readU8();
              tableSize = readLimits(sec).initialPages;
              imports.push({
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "table",
              });
            } else if (kind === 2) {
              memoryLimits = readLimits(sec);
              imports.push({
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "memory",
              });
            } else if (kind === 3) {
              readValType(sec);
              sec.readU8();
              imports.push({
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "global",
              });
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
            globals.push({ valType: readValType(sec), mutable: sec.readU8() === 1, initValue: readConstExpr(sec, globals) });
          }
          break;
        }
        case 7: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const nameSpan = readRomNameSpan(sec);
            const kb = sec.readU8();
            const index = sec.readU32();
            exports.push({
              nameOffset: nameSpan.offset,
              nameLength: nameSpan.length,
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
          // 2-pass streaming validation only (runtime_loader.md §4.1): do NOT materialize element arrays.
          elementSectionOffset = sectionStart;
          elementSectionSize = sectionLen;
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const flags = sec.readU32();
            if (flags !== 0) throw new WasmDecodeError(`Unsupported element segment mode: ${flags}`);
            readConstExpr(sec, globals);
            const n = sec.readU32();
            for (let j = 0; j < n; j += 1) sec.readU32();
          }
          break;
        }
        case 12:
          dataCount = sec.readU32();
          break;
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
            const bodyStartAbs = sec.offset;
            const bodyEndAbs = bodyStartAbs + bodyLen;
            if (bodyEndAbs > sectionEnd) throw new WasmDecodeError(`Function body ${i} overflows code section`);
            entities.push({
              kind: "FUNCTION",
              startOffset: bodyStartAbs,
              endOffset: bodyEndAbs,
              index: importedFuncCount + i,
            });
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
              ops: analyzed.ops,
            });
            sec.offset = bodyEndAbs;
          }
          break;
        }
        case 11: {
          // 2-pass streaming validation only (runtime_loader.md §4.1): do NOT materialize data segment arrays.
          dataSectionOffset = sectionStart;
          dataSectionSize = sectionLen;
          const count = sec.readU32();
          dataSegmentCount = count;
          if (dataCount !== null && dataCount !== count) {
            throw new WasmDecodeError(`Data count mismatch: header=${dataCount} actual=${count}`);
          }
          for (let i = 0; i < count; i += 1) {
            const segStart = sec.offset;
            if (sec.readU32() !== 0) throw new WasmDecodeError("Unsupported data segment mode");
            readConstExpr(sec, globals);
            const dataLen = sec.readU32();
            sec.readBytes(dataLen);
            entities.push({ kind: "DATA", startOffset: segStart, endOffset: sec.offset, index: i });
          }
          break;
        }
        default:
          throw new WasmDecodeError(`Unsupported section id: ${sectionId}`);
      }
      if (sectionId !== 0 && sec.remaining !== 0) {
        throw new WasmDecodeError(`Section ${sectionId} has ${sec.remaining} trailing byte(s)`);
      }
      root.offset = sectionEnd;
    }

    if (funcTypeIndices.length !== functions.length) {
      throw new WasmDecodeError(`Code count ${functions.length} != function count ${funcTypeIndices.length}`);
    }
    if (limits?.maxTypes !== undefined && types.length > limits.maxTypes) {
      throw new WasmDecodeError(`Type count ${types.length} exceeds FB_CONF_MAX_TYPES (${limits.maxTypes})`);
    }
    if (limits?.maxImports !== undefined && imports.length > limits.maxImports) {
      throw new WasmDecodeError(`Import count ${imports.length} exceeds FB_CONF_MAX_IMPORTS (${limits.maxImports})`);
    }
    if (limits?.maxGlobals !== undefined && globals.length > limits.maxGlobals) {
      throw new WasmDecodeError(`Global count ${globals.length} exceeds FB_CONF_MAX_GLOBALS (${limits.maxGlobals})`);
    }
    if (limits?.maxFunctions !== undefined && importedFuncCount + functions.length > limits.maxFunctions) {
      throw new WasmDecodeError(`Function count exceeds FB_CONF_MAX_FUNCTIONS (${limits.maxFunctions})`);
    }
    if (
      limits?.maxLinearMemoryPages !== undefined &&
      memoryLimits !== null &&
      memoryLimits.initialPages > limits.maxLinearMemoryPages
    ) {
      throw new WasmDecodeError(
        `Memory initial pages ${memoryLimits.initialPages} exceeds maxLinearMemoryPages (${limits.maxLinearMemoryPages})`,
      );
    }
    if (dataCount !== null && dataSegmentCount !== dataCount) {
      throw new WasmDecodeError(`Data count mismatch: header=${dataCount} actual=${dataSegmentCount}`);
    }
    if (startFuncIndex !== null) {
      const totalFuncs = importedFuncCount + functions.length;
      if (startFuncIndex >= totalFuncs) {
        throw new WasmDecodeError(`Start function index out of bounds: ${startFuncIndex}`);
      }
      const stIdx = startFuncIndex < importedFuncCount
        ? imports.filter((im) => im.kind === "func")[startFuncIndex]?.typeIndex
        : funcTypeIndices[startFuncIndex - importedFuncCount];
      const stType = stIdx !== undefined ? types[stIdx] : undefined;
      if (!stType || stType.params.length !== 0 || stType.results.length !== 0) {
        throw new WasmDecodeError(`Start function ${startFuncIndex} must have signature [] -> []`);
      }
    }

    const funcImports = imports.filter((im) => im.kind === "func");
    const exportIndex = new ReadOnlyRadixBinaryTreeView<ExportEntry>(
      exports.map((e) => ({ key: fnv1a32Bytes(bytes, e.nameOffset, e.nameOffset + e.nameLength), value: e })),
      28,
    );
    const importIndex = new ReadOnlyRadixBinaryTreeView<ImportEntry>(
      imports.map((im) => ({
        key: hashImportPairBytes(bytes, im.moduleOffset, im.moduleLength, im.nameOffset, im.nameLength),
        value: im,
      })),
      28,
    );
    const entityOffsetIndex = new ReadOnlyRadixBinaryTreeView<DecodedEntity>(
      entities.map((ent) => ({ key: ent.startOffset, value: ent })),
      4,
    );
    return ok({
      bytes,
      codeSectionOffset,
      codeSectionSize,
      types,
      imports,
      funcImports,
      importedFuncCount,
      funcTypeIndices,
      functions,
      blocks,
      tableSize,
      memoryLimits,
      globals,
      exports,
      exportIndex,
      importIndex,
      entityOffsetIndex,
      elementSectionOffset,
      elementSectionSize,
      dataSectionOffset,
      dataSectionSize,
      startFuncIndex,
    });
  } catch (e) {
    if (arena) arena.restore(watermark);
    return err({ code: "invalid_wasm_binary", message: e instanceof Error ? e.message : String(e) });
  }
}

export function decodeRomName(mod: WasmModuleView, offset: number, length: number): string {
  return UTF8_VALIDATOR.decode(mod.bytes.subarray(offset, offset + length));
}

export function findExportedFunc(mod: WasmModuleView, name: string): number | null {
  const target = UTF8_ENCODER.encode(name);
  const key = fnv1a32Bytes(target);
  const exp = mod.exportIndex.findMatching(
    key,
    (e) => e.kind === "func" && romSpanEqualsBytes(mod.bytes, e.nameOffset, e.nameLength, target),
  );
  return exp ? exp.index : null;
}

export function findImport(mod: WasmModuleView, moduleName: string, fieldName: string): ImportEntry | null {
  const modBytes = UTF8_ENCODER.encode(moduleName);
  const fldBytes = UTF8_ENCODER.encode(fieldName);
  let h = 0x811c9dc5;
  for (let i = 0; i < modBytes.byteLength; i += 1) {
    h ^= modBytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  for (let i = 0; i < fldBytes.byteLength; i += 1) {
    h ^= fldBytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const found = mod.importIndex.findMatching(
    h >>> 0,
    (im) =>
      romSpanEqualsBytes(mod.bytes, im.moduleOffset, im.moduleLength, modBytes) &&
      romSpanEqualsBytes(mod.bytes, im.nameOffset, im.nameLength, fldBytes),
  );
  return found ?? null;
}

export function lookupByFileOffset(mod: WasmModuleView, fileOffset: number): DecodedEntity | null {
  return mod.entityOffsetIndex.findInterval(
    fileOffset,
    (e) => e.startOffset,
    (e) => e.endOffset,
  ) ?? null;
}

/**
 * Pass 2 streaming application of Element section directly from ROM (runtime_loader.md §4.1).
 */
export function forEachElement(
  mod: WasmModuleView,
  onEntry: (tableOffset: number, funcIndex: number) => void,
): void {
  if (mod.elementSectionSize === 0) return;
  const sec = new ByteCursor(mod.bytes, mod.elementSectionOffset, mod.elementSectionOffset + mod.elementSectionSize);
  const count = sec.readU32();
  for (let i = 0; i < count; i += 1) {
    sec.readU32(); // mode 0 validated in pass 1
    const offset = Number(readConstExpr(sec, mod.globals));
    const n = sec.readU32();
    for (let j = 0; j < n; j += 1) {
      onEntry(offset + j, sec.readU32());
    }
  }
}

/**
 * Pass 2 streaming application of Data section directly from ROM (runtime_loader.md §4.1).
 */
export function forEachDataSegment(
  mod: WasmModuleView,
  onSegment: (memOffset: number, data: Uint8Array) => boolean,
): boolean {
  if (mod.dataSectionSize === 0) return true;
  const sec = new ByteCursor(mod.bytes, mod.dataSectionOffset, mod.dataSectionOffset + mod.dataSectionSize);
  const count = sec.readU32();
  for (let i = 0; i < count; i += 1) {
    sec.readU32(); // mode 0 validated in pass 1
    const offset = Number(readConstExpr(sec, mod.globals));
    const dataLen = sec.readU32();
    if (!onSegment(offset, sec.readBytes(dataLen))) return false;
  }
  return true;
}

export function getFuncType(mod: WasmModuleView, funcIndex: number): FuncType | null {
  if (funcIndex < mod.importedFuncCount) {
    const imp = mod.funcImports[funcIndex];
    return imp?.typeIndex !== undefined ? (mod.types[imp.typeIndex] ?? null) : null;
  }
  const typeIdx = mod.funcTypeIndices[funcIndex - mod.importedFuncCount];
  return typeIdx !== undefined ? (mod.types[typeIdx] ?? null) : null;
}
