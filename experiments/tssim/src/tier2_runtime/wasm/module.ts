import { loadWords, saturationWords } from "./stack_effect.ts";
import { isUtf8 } from "node:buffer";
import {
  BumpArena,
  fnv1a32Bytes,
  type ReadOnlyRadixBinaryTreeView,
  ReadOnlyRadixBinaryTreeStorage,
} from "../../tier1_core/containers.ts";
import { err, FUNCTION_INDEX_NONE, GLOBAL_COUNT_MAX, TYPE_COUNT_MAX, typeLimitFits, globalLimitFits, isFloatMode, localLimitsFit, type FloatMode, ok, type RecoveryStrategy, type Result } from "../../tier1_core/types.ts";
import { BLOCK_INDEX_NONE } from "../plugin.ts";
import { encodeFunctionAnnotations, slotLayout, type SlotLayout, type RawBuildOp, type RawBranchEdge } from "./annotation_codec.ts";
import { type RpnBuildStats } from "./rpn_annotations.ts";
import { ByteCursor, WasmDecodeError, WasmRepresentationError } from "./leb128.ts";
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
 * - Computes word-based `localOffsets` (`{LocalLayoutTable}`: i32/f32=1w, i64/f64=2w).
 * - Computes `maxOperandWords` per function for single entry-point capacity checking (interpreter.md §2).
 * - Emits ONE flat 8-bit `annotationPool: Uint8Array` per function with monotonic byte cursor `rel`
 *   (zero `AnnotatedOp[]`, zero separate `rpnPool`, zero `rpn_ext` offsets; enforces `5 * bodyBytes`).
 * - Precomputes static `RawBranchEdge` records in **32-bit word units** encoded inline as 4B records.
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
  readonly initValue: number | bigint; // Floating-point initializers retain their IEEE-754 bits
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

// Arena layout in declaration order. The array position is the block identifier.
export interface BasicBlock {
  readonly headPc: number;
  entryRel: number;
  readonly entryStackWords: number;
  nextBlockIndex: number; // logical successor, which can skip an ELSE arm
}

export interface LoopExit {
  readonly loopEndPc: number;
  loopExitRel: number;
  loopExitBlockIndex: number;
}

export interface ModuleBlock extends BasicBlock {
  readonly jit?: {
    loopIndex: number;
    cacheReference: number;
  };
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
  readonly annotationPool: Uint8Array; // single flat 8-bit stream (<= 5 * bodyBytes)
  readonly enableRpn: boolean;
  readonly rpnStats: RpnBuildStats;
}

export interface MemoryLimits {
  readonly initialPages: number;
  readonly maxPages: number | null;
}

export interface ModuleArenaLayout {
  readonly totalBytes: number;
  readonly headerOffset: number;
  readonly typesOffset: number;
  readonly importsOffset: number;
  readonly funcTypeIndicesOffset: number;
  readonly globalsOffset: number;
  readonly globalValuesOffset: number | null;
  readonly tableSlotsOffset: number | null;
  readonly exportsOffset: number;
  readonly functionsOffset: number;
  readonly blocksOffset: number;
  readonly jitBlocksOffset: number | null;
  readonly loopExitsOffset: number | null;
  readonly entitiesOffset: number;
  readonly annotationsOffset: number;
  readonly radixOffset: number;
}

export interface WasmModuleView {
  readonly slots: SlotLayout;
  // First publication slot in this runtime. Aliases retain the original ID.
  moduleId: number;
  readonly bytes: Uint8Array;
  readonly codeSectionOffset: number;
  readonly codeSectionSize: number;
  readonly types: readonly FuncType[];
  readonly imports: readonly ImportEntry[];
  readonly funcImports: readonly ImportEntry[];
  readonly importedFuncCount: number;
  readonly funcTypeIndices: readonly number[];
  readonly functions: readonly FunctionBody[];
  readonly blocks: readonly ModuleBlock[];
  readonly loopExits: readonly LoopExit[];
  readonly tableSize: number;
  readonly tableMax: number | null;
  readonly hasMemory: boolean;
  readonly exportsMemory: boolean;
  readonly memoryLimits: MemoryLimits | null;
  readonly globals: readonly GlobalDef[];
  readonly exports: readonly ExportEntry[];
  readonly exportIndex: ReadOnlyRadixBinaryTreeView<ExportEntry>;
  readonly importIndex: ReadOnlyRadixBinaryTreeView<ImportEntry>;
  readonly entityOffsetIndex: ReadOnlyRadixBinaryTreeView<DecodedEntity>;
  readonly arenaLayout: ModuleArenaLayout | null;
  readonly elementSectionOffset: number;
  readonly elementSectionSize: number;
  readonly dataSectionOffset: number;
  readonly dataSectionSize: number;
  readonly startFuncIndex: number | null;
}

export type WasmLoadError = {
  readonly code: "invalid_wasm_binary" | "unsupported_feature";
  readonly message: string;
  readonly offset?: number;
  readonly recovery?: RecoveryStrategy;
};

export interface ParseEvent {
  readonly kind: "SECTION" | "FUNCTION" | "GLOBAL" | "DATA";
  readonly index: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export function valTypeWords(vt: number): number {
  return vt === VALTYPE_I64 || vt === VALTYPE_F64 ? 2 : 1;
}

function checkFloatType(type: ValType, mode: FloatMode): void {
  if (mode === "disabled" && (type === VALTYPE_F32 || type === VALTYPE_F64)) {
    throw new WasmRepresentationError("Floating-point types disabled");
  }
}

function checkIntegerOpcode(op: number): void {
  if (op === OP.F32_LOAD || op === OP.F64_LOAD || op === OP.F32_STORE || op === OP.F64_STORE ||
      op === OP.F32_CONST || op === OP.F64_CONST || (op >= OP.F32_EQ && op <= OP.F64_GE) ||
      (op >= OP.F32_ABS && op <= OP.F64_COPYSIGN) ||
      (op >= OP.I32_TRUNC_F32_S && op <= OP.I32_TRUNC_F64_U) ||
      (op >= OP.I64_TRUNC_F32_S && op <= OP.F64_REINTERPRET_I64)) {
    throw new WasmRepresentationError("Floating-point instruction disabled");
  }
}

function readValType(cursor: ByteCursor, mode: FloatMode = "strict"): ValType {
  const b = cursor.readU8();
  if (!isValType(b)) throw new WasmDecodeError(`Invalid value type: 0x${b.toString(16)}`);
  checkFloatType(b, mode);
  return b;
}

function readConstExpr(cursor: ByteCursor, globals: readonly GlobalDef[], mode: FloatMode = "strict"): number | bigint {
  const op = cursor.readU8();
  if (mode === "disabled") checkIntegerOpcode(op);
  let val: number | bigint;
  switch (op) {
    case OP.I32_CONST: val = cursor.readI32() >>> 0; break;
    case OP.I64_CONST: val = cursor.readI64(); break;
    case OP.F32_CONST: val = cursor.readF32Bits(); break;
    case OP.F64_CONST: val = cursor.readF64Bits(); break;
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
  mode: FloatMode,
): { imm: number; paramWords: number; resultWords: number; paramWordWidths: number[]; resultWordWidths: number[] } {
  const s = cursor.readS33();
  if (s === -64) return { imm: BLOCKTYPE_EMPTY, paramWords: 0, resultWords: 0, paramWordWidths: [], resultWordWidths: [] };
  if (s < 0) {
    const bt = s + 128;
    if (!isValType(bt)) throw new WasmDecodeError(`Invalid block type: ${s}`);
    checkFloatType(bt, mode);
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
  if (flag === 0x01) {
    const initialPages = cursor.readU32();
    const maxPages = cursor.readU32();
    if (maxPages < initialPages) throw new WasmDecodeError("Maximum below minimum");
    return { initialPages, maxPages };
  }
  throw new WasmDecodeError(`Invalid limits flag: 0x${flag.toString(16)}`);
}

const ARENA_HEADER_BYTES = 64;
const ARENA_FUNC_TYPE_BYTES = 8;
const ARENA_IMPORT_BYTES = 16;
const ARENA_FUNC_TYPE_IDX_BYTES = 2;
const ARENA_GLOBAL_BYTES = 12; // definition, independent of the current value
const GLOBAL_VALUE_BYTES = 8; // widest scalar
const TABLE_SLOT_BYTES = 8; // module and function indices (u32 each)
const ARENA_EXPORT_BYTES = 12;
const ARENA_FUNC_BYTES = 24;
export const BASIC_BLOCK_BYTES = 4 + 4 + 2 + 2;
const JIT_BLOCK_BYTES = 2 + 2; // cache reference (including alignment), loop index
const LOOP_EXIT_BYTES = 4 + 4 + 2 + 2; // PC, rel, exit block and alignment
const ARENA_ENTITY_BYTES = 12;
const ARENA_RADIX_ENTRY_BYTES = 8;
const ARENA_RADIX_BUCKET_BYTES = 4;

interface SectionSpan {
  readonly id: number;
  readonly headerStart: number;
  readonly start: number;
  readonly end: number;
}

interface ModuleCounts {
  sections: SectionSpan[];
  typeCount: number;
  importCount: number;
  funcImportCount: number;
  funcCount: number;
  globalCount: number;
  definedGlobals: number;
  exportCount: number;
  dataSegmentCount: number;
  dataCount: number | null;
  memoryCount: number;
  importedTables: number;
  definedTables: number;
}

function arenaReserve(arena: BumpArena | undefined, sizeBytes: number, align: number): number {
  if (!arena) return 0;
  const off = arena.alloc(sizeBytes, align);
  if (off === null) {
    throw new WasmDecodeError(`Runtime arena exhausted (need ${sizeBytes}B, rem ${arena.remaining}B)`);
  }
  return off;
}

function writeHeaderRecord(arena: BumpArena | undefined, headerOffset: number, counts: ModuleCounts): void {
  if (!arena) return;
  const dv = new DataView(arena.bytes.buffer, arena.bytes.byteOffset + headerOffset, ARENA_HEADER_BYTES);
  dv.setUint32(0, 0x4d564246, true); // "FBVM"
  dv.setUint16(4, counts.typeCount, true);
  dv.setUint16(6, counts.importCount, true);
  dv.setUint16(8, counts.funcCount, true);
  dv.setUint16(10, counts.globalCount, true);
  dv.setUint16(12, counts.exportCount, true);
  dv.setUint16(14, counts.dataSegmentCount, true);
}

// Only reachable instructions have a concrete typed suffix. The offline
// validator owns type equality (e.g. i32 vs f32); here we track word widths.
function stackOperandWidth(op: number, widths: readonly number[], base: number): number {
  const n = widths.length;
  const select = op === OP.SELECT;
  if (n - base < (select ? 3 : 1)) throw new WasmDecodeError("Missing drop/select operand");
  if (select && (widths[n - 1] !== 1 || widths[n - 2] !== widths[n - 3])) {
    throw new WasmDecodeError("Invalid select operand widths");
  }
  return widths[n - (select ? 2 : 1)]!;
}

function readLocalIndex(cursor: ByteCursor, count: number): number {
  const index = cursor.readU32();
  if (index >= count) throw new WasmDecodeError("Local index out of range");
  return index;
}

// Every element of these vectors consumes at least one byte. Never size
// metadata from a count that cannot fit even in the remaining section.
function readVectorCount(sec: ByteCursor): number {
  const n = sec.readU32();
  if (n > sec.remaining) throw new WasmDecodeError("Vector count exceeds section", sec.offset);
  return n;
}

function countImportSection(sec: ByteCursor, counts: ModuleCounts): void {
  const n = readVectorCount(sec);
  counts.importCount = n;
  for (let i = 0; i < n; i += 1) {
    readRomNameSpan(sec);
    readRomNameSpan(sec);
    const kind = sec.readU8();
    if (kind === 0) { sec.readU32(); counts.funcImportCount += 1; }
    else if (kind === 1) { sec.readU8(); readLimits(sec); counts.importedTables += 1; }
    else if (kind === 2) { readLimits(sec); counts.memoryCount += 1; }
    else if (kind === 3) { readValType(sec); sec.readU8(); counts.globalCount += 1; }
    else throw new WasmDecodeError(`Unsupported import kind: ${kind}`);
  }
}

/**
 * Pass 1: validate section headers/order/bounds and collect exact fixed capacities
 * before reserving any metadata slice from BumpArena (runtime_loader.md §4.1).
 */
function scanModulePass1(bytes: Uint8Array): ModuleCounts {
  const counts: ModuleCounts = {
    sections: [],
    typeCount: 0,
    importCount: 0,
    funcImportCount: 0,
    funcCount: 0,
    globalCount: 0,
    definedGlobals: 0,
    exportCount: 0,
    dataSegmentCount: 0,
    dataCount: null,
    memoryCount: 0,
    importedTables: 0,
    definedTables: 0,
  };
  const root = new ByteCursor(bytes, 8, bytes.byteLength);
  let lastOrder = 0;
  while (root.remaining > 0) {
    const headerStart = root.offset;
    const id = root.readU8();
    if (id > 12) throw new WasmDecodeError(`Malformed section id: ${id}`, headerStart);
    if (id !== 0) {
      const order = id === 12 ? 9.5 : id;
      if (order <= lastOrder) throw new WasmDecodeError(`Section ${id} out of order or duplicated`, headerStart);
      lastOrder = order;
    }
    const len = root.readU32();
    const start = root.offset;
    const end = start + len;
    if (end > bytes.byteLength) throw new WasmDecodeError(`Section ${id} overflows binary`, headerStart);
    counts.sections.push({ id, headerStart, start, end });
    const sec = new ByteCursor(bytes, start, end);
    if (id === 1) counts.typeCount = readVectorCount(sec);
    else if (id === 2) countImportSection(sec, counts);
    else if (id === 3) counts.funcCount = readVectorCount(sec);
    else if (id === 4) counts.definedTables = readVectorCount(sec);
    else if (id === 5) counts.memoryCount += readVectorCount(sec);
    else if (id === 6) {
      counts.definedGlobals = readVectorCount(sec);
      counts.globalCount += counts.definedGlobals;
    } else if (id === 7) counts.exportCount = readVectorCount(sec);
    else if (id === 11) counts.dataSegmentCount = readVectorCount(sec);
    else if (id === 12) counts.dataCount = sec.readU32();
    root.offset = end;
  }
  return counts;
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
  readonly pendingExits: RawBranchEdge[];
  elseReachable: boolean;
  exitReachable: boolean;
  ifFalseEdge: RawBranchEdge | null;
  elseSource: ModuleBlock | null;
}

function makeBranchEdge(target: BuildFrame, reachable: boolean): RawBranchEdge {
  const isLoop = target.kind === "loop";
  const edge: RawBranchEdge = {
    targetBlockIndex: isLoop ? target.loopBlockIndex : BLOCK_INDEX_NONE,
    resultWords: isLoop ? target.paramWords : target.resultWords,
    isFuncReturn: target.kind === "func",
  };
  if (!isLoop) {
    target.exitReachable ||= reachable;
    target.pendingExits.push(edge);
  }
  return edge;
}

function analyzeFunctionBody(
  codeSlice: Uint8Array,
  startPc: number,
  endPc: number,
  types: readonly FuncType[],
  importedFuncCount: number,
  imports: readonly ImportEntry[],
  funcTypeIndices: readonly number[],
  globals: readonly GlobalDef[],
  localTypes: readonly ValType[],
  resultWords: number,
  moduleBlocks: ModuleBlock[],
  loopExits: LoopExit[],
  limits?: LoaderLimits,
): {
  readonly ops: readonly RawBuildOp[];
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

  const ops: RawBuildOp[] = [];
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
      elseReachable: false,
      exitReachable: false,
      ifFalseEdge: null,
      elseSource: null,
    },
  ];
  const wordWidths: number[] = [];
  let reachable = true;
  let stackWords = 0;
  let maxWords = 0;
  const pushW = (w: number): void => {
    if (!reachable) return;
    wordWidths.push(w);
    stackWords += w;
  };
  const popW = (expected?: number): number => {
    const w = wordWidths.pop() ?? expected ?? 1;
    stackWords = Math.max(0, stackWords - w);
    return w;
  };

  const openBlock = (headPc: number, entryRel: number, entryStackWords: number): ModuleBlock => {
    const idx = moduleBlocks.length;
    if (idx >= BLOCK_INDEX_NONE) {
      throw new WasmRepresentationError("Module exceeded 65,535 BasicBlocks");
    }
    if (entryStackWords < 0 || entryStackWords > 0xffff) {
      throw new WasmRepresentationError("Block entry height exceeds u16");
    }
    const blk: ModuleBlock = { headPc, entryRel, entryStackWords, nextBlockIndex: BLOCK_INDEX_NONE };
    if (limits?.jitUnobserved !== undefined) {
      const jit = { loopIndex: BLOCK_INDEX_NONE, cacheReference: limits.jitUnobserved };
      moduleBlocks.push({ ...blk, jit });
      return moduleBlocks[idx]!;
    }
    moduleBlocks.push(blk);
    return blk;
  };

  let pendingLoopExit: LoopExit | null = null;
  const entryBlockIndex = moduleBlocks.length;
  let activeBlock = openBlock(startPc, 0, 0);

  const closeAndOpenBlock = (boundaryPc: number, nextRel: number, startNew: boolean, linkNext: boolean): void => {
    if (!startNew || boundaryPc <= activeBlock.headPc) return;
    if (linkNext) activeBlock.nextBlockIndex = moduleBlocks.length;
    activeBlock = openBlock(boundaryPc, nextRel, stackWords);
  };

  const mode = limits?.floatMode ?? "strict";
  const cursor = new ByteCursor(codeSlice, startPc, endPc);
  while (cursor.offset < endPc) {
    const pc = cursor.offset;
    const rel = ops.length;
    const opcode = cursor.readU8();
    if (mode === "disabled") checkIntegerOpcode(opcode);
    let imm0 = 0;
    let imm1 = 0;
    let immBig = 0n;
    let branchEdge: RawBranchEdge | null = null;
    let tableEdges: RawBranchEdge[] | null = null;
    let closedIfFrame: BuildFrame | null = null;
    let closedNonLoopBlock = false;
    let closedElseFrame: BuildFrame | null = null;

    if (opcode === OP.LOOP && pc > activeBlock.headPc) {
      closeAndOpenBlock(pc, rel, true, true);
    }
    // TEST-INTP-96: loop END does not split a block. Resolve the exit at
    // the following instruction, after a possible adjacent LOOP split.
    if (pendingLoopExit) {
      pendingLoopExit.loopExitBlockIndex = moduleBlocks.length - 1;
      pendingLoopExit = null;
    }

    switch (opcode) {
      case OP.BLOCK:
      case OP.LOOP:
      case OP.IF: {
        if (frames.length > (limits?.maxNestingDepth ?? 32)) throw new WasmDecodeError("FB_CONF_MAX_NESTING_DEPTH exceeded");
        const bt = readBlockType(cursor, types, mode);
        imm0 = bt.imm;
        const bw = bt.resultWords;
        if (opcode === OP.IF) popW(1);
        const entryWords = reachable ? stackWords - bt.paramWords : 0;
        const entryWordWidths = wordWidths.slice(0, Math.max(0, wordWidths.length - bt.paramWordWidths.length));
        if (opcode === OP.IF) {
          branchEdge = {
            targetBlockIndex: BLOCK_INDEX_NONE,
            resultWords: bt.paramWords, isFuncReturn: false,
          };
        }
        frames.push({
          kind: opcode === OP.IF ? "if" : opcode === OP.LOOP ? "loop" : "block",
          pc, bodyRel: rel + 1, loopBlockIndex: opcode === OP.LOOP ? moduleBlocks.length - 1 : BLOCK_INDEX_NONE,
          paramWords: bt.paramWords, resultWords: bw,
          paramWordWidths: bt.paramWordWidths, resultWordWidths: bt.resultWordWidths,
          entryWords, entryWordWidths, pendingExits: [],
          elseReachable: opcode === OP.IF && reachable, exitReachable: false,
          ifFalseEdge: branchEdge, elseSource: null,
        });
        break;
      }
      case OP.ELSE: {
        const top = frames[frames.length - 1];
        if (!top || top.kind !== "if") throw new WasmDecodeError(`Unexpected ELSE at code pc ${pc}`);
        top.exitReachable ||= reachable;
        reachable = top.elseReachable;
        top.elseReachable = false;
        // The false arm starts at the split. Link the true arm only at its matching end.
        top.elseSource = activeBlock;
        closedElseFrame = top;
        if (reachable) {
          stackWords = top.entryWords + top.paramWords;
          wordWidths.length = 0;
          wordWidths.push(...top.entryWordWidths, ...top.paramWordWidths);
        }
        break;
      }
      case OP.END: {
        const top = frames.pop();
        if (!top) throw new WasmDecodeError(`Unexpected END at code pc ${pc}`);
        if (top.kind === "func" && cursor.offset !== endPc) {
          throw new WasmDecodeError("Trailing bytes after function end", pc);
        }
        const afterRel = rel + 1;
        if (top.kind === "loop") {
          const jit = moduleBlocks[top.loopBlockIndex]!.jit;
          if (jit) {
            // Each LOOP starts a distinct block, so the same u16 sentinel is available.
            jit.loopIndex = loopExits.length;
            pendingLoopExit = { loopEndPc: pc, loopExitRel: afterRel, loopExitBlockIndex: BLOCK_INDEX_NONE };
            loopExits.push(pendingLoopExit);
          }
        } else if (top.kind !== "func") {
          closedIfFrame = top;
          closedNonLoopBlock = true;
        }
        // A missing else supplies the false edge directly to end.
        reachable ||= top.exitReachable || top.elseReachable;
        if (reachable && top.kind !== "func") {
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
        branchEdge = makeBranchEdge(target, reachable);
        break;
      }
      case OP.BR_TABLE: {
        const count = cursor.readU32();
        const edges: RawBranchEdge[] = [];
        for (let i = 0; i <= count; i += 1) {
          const depth = cursor.readU32();
          const target = frames[frames.length - 1 - depth];
          if (!target) throw new WasmDecodeError(`br_table depth OOB (${depth}) at code pc ${pc}`);
          edges.push(makeBranchEdge(target, reachable));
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
        imm0 = readLocalIndex(cursor, localTypes.length);
        pushW(valTypeWords(localTypes[imm0]!));
        break;
      case OP.LOCAL_SET:
        imm0 = readLocalIndex(cursor, localTypes.length);
        popW(valTypeWords(localTypes[imm0]!));
        break;
      case OP.LOCAL_TEE:
        imm0 = readLocalIndex(cursor, localTypes.length);
        break;
      case OP.GLOBAL_GET:
      case OP.GLOBAL_SET: {
        // Resolve the original u32 before packing the configured annotation.
        imm0 = cursor.readU32();
        const slot = globals[imm0];
        if (!slot) throw new WasmDecodeError("Global index out of range", pc);
        const width = valTypeWords(slot.valType);
        imm1 = width;
        if (opcode === OP.GLOBAL_GET) {
          pushW(width);
        } else {
          if (!slot.mutable) throw new WasmDecodeError("Cannot set immutable global", pc);
          if (reachable && (wordWidths.length <= frames[frames.length - 1]!.entryWordWidths.length ||
              wordWidths[wordWidths.length - 1] !== width)) {
            throw new WasmDecodeError("Invalid global.set operand width", pc);
          }
          popW(width);
        }
        break;
      }
      case OP.MEMORY_SIZE:
      case OP.MEMORY_GROW:
        // The single-memory handlers advance by exactly two bytes.
        if (cursor.readU8() !== 0) throw new WasmDecodeError("Expected zero memory immediate", pc);
        if (opcode === OP.MEMORY_SIZE) pushW(1);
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
        if (cursor.remaining < 4) throw new WasmDecodeError("Truncated f32.const", pc);
        cursor.offset += 4;
        pushW(1);
        break;
      case OP.F64_CONST:
        if (cursor.remaining < 8) throw new WasmDecodeError("Truncated f64.const", pc);
        cursor.offset += 8;
        pushW(2);
        break;
      case OP.DROP:
      case OP.SELECT:
        imm0 = reachable ? stackOperandWidth(opcode, wordWidths, frames[frames.length - 1]!.entryWordWidths.length) : 1;
        if (opcode === OP.SELECT) popW(1); // condition
        popW(imm0); // select retains one candidate of the same width
        break;
      case OP.PREFIX_FC: {
        imm0 = cursor.readU32();
        if (mode === "disabled" && imm0 <= FC_SUBOP.I64_TRUNC_SAT_F64_U) {
          throw new WasmRepresentationError("Floating-point saturation disabled");
        }
        if (imm0 === FC_SUBOP.MEMORY_COPY) {
          if (cursor.readU8() !== 0 || cursor.readU8() !== 0) throw new WasmDecodeError("memory.copy requires memory 0");
          popW(1); popW(1); popW(1);
        } else if (imm0 === FC_SUBOP.MEMORY_FILL) {
          if (cursor.readU8() !== 0) throw new WasmDecodeError("memory.fill requires memory 0");
          popW(1); popW(1); popW(1);
        } else if (imm0 <= FC_SUBOP.I64_TRUNC_SAT_F64_U) {
          popW(); pushW(saturationWords(imm0) & 15);
        } else {
          // TEST-WASM-60: reject the full u32 before annotation encoding narrows it.
          throw new WasmDecodeError(`Illegal 0xFC sub-opcode: ${imm0}`);
        }
        break;
      }
      default: {
        if (opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32) {
          imm0 = cursor.readU32();
          if (imm0 >= 0x40) throw new WasmDecodeError("malformed memop flags");
          imm1 = cursor.readU32();
          if (opcode >= OP.I32_STORE) {
            popW(); popW(1);
          } else {
            popW(1);
            pushW(loadWords(opcode));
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

    // TEST-LOAD-33: decode dead instructions, but only count paths that can execute.
    const terminates = opcode === OP.BR || opcode === OP.BR_TABLE || opcode === OP.RETURN || opcode === OP.UNREACHABLE;
    if (terminates) {
      reachable = false;
      stackWords = 0;
      wordWidths.length = 0;
    }
    if (reachable) {
      if (wordWidths.length > (limits?.maxValueStack ?? 64)) throw new WasmDecodeError("FB_CONF_MAX_VALUE_STACK exceeded");
      if (stackWords > maxWords) maxWords = stackWords;
    }
    const opRecord: RawBuildOp = {
      pc,
      opcode,
      width: cursor.offset - pc,
      imm0,
      imm1,
      immBig,
      branchEdge,
      tableEdges,
    };
    ops.push(opRecord);

    const splitsHere =
      terminates ||
      opcode === OP.BR_IF ||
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
      const nextBlockIdx = cursor.offset < endPc ? moduleBlocks.length - 1 : BLOCK_INDEX_NONE;
      if (closedElseFrame && closedElseFrame.ifFalseEdge) {
        closedElseFrame.ifFalseEdge.targetBlockIndex = nextBlockIdx;
      }
      if (closedIfFrame) {
        for (const e of closedIfFrame.pendingExits) e.targetBlockIndex = nextBlockIdx;
        if (closedIfFrame.ifFalseEdge && closedIfFrame.ifFalseEdge.targetBlockIndex === BLOCK_INDEX_NONE) {
          closedIfFrame.ifFalseEdge.targetBlockIndex = nextBlockIdx;
        }
        if (closedIfFrame.elseSource) closedIfFrame.elseSource.nextBlockIndex = nextBlockIdx;
      }
    }
  }

  if (frames.length !== 0) throw new WasmDecodeError("Unclosed block/loop/if in function body");
  return { ops, maxOperandWords: maxWords, entryBlockIndex };
}

function readRomNameSpan(cursor: ByteCursor): { offset: number; length: number } {
  const len = cursor.readU32();
  const start = cursor.offset;
  const raw = cursor.readBytes(len);
  if (!isUtf8(raw)) throw new WasmDecodeError("Invalid UTF-8 name", start);
  return { offset: start, length: len };
}

function romSpanEqualsBytes(bytes: Uint8Array, offset: number, length: number, target: Uint8Array): boolean {
  if (length !== target.byteLength) return false;
  for (let i = 0; i < length; i += 1) {
    if (bytes[offset + i] !== target[i]) return false;
  }
  return true;
}

function hashImportPairBytes(
  module: Uint8Array, mOff: number, mLen: number,
  field: Uint8Array, fOff: number, fLen: number,
): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < mLen; i += 1) {
    h ^= module[mOff + i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  h ^= 0x3a;
  h = Math.imul(h, 0x01000193) >>> 0;
  for (let i = 0; i < fLen; i += 1) {
    h ^= field[fOff + i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export interface ImmutableGlobalImport {
  readonly module: string;
  readonly name: string;
  readonly valType: ValType;
  readonly value: number | bigint;
}

export interface LoaderLimits {
  readonly jitUnobserved?: number;
  readonly floatMode?: FloatMode;
  readonly importedGlobals?: readonly ImmutableGlobalImport[];
  readonly resolveMemory?: (module: string, name: string, limits: MemoryLimits) => number | null;
  readonly resolveTable?: (module: string, name: string, limits: MemoryLimits) => number | null;
  readonly maxFunctions?: number;
  readonly maxTypes?: number;
  readonly maxImports?: number;
  readonly maxGlobals?: number;
  readonly maxTables?: number;
  readonly maxMemories?: number;
  readonly maxElements?: number;
  readonly maxDataSegments?: number;
  readonly maxLocals?: number;
  readonly maxFunctionArguments?: number;
  readonly maxNestingDepth?: number;
  readonly maxLinearMemoryPages?: number;
  readonly maxValueStack?: number;
  readonly annotationPoolBytesPerBodyByte?: number;
  readonly enableRpn?: boolean;
  readonly onParseEvent?: (event: ParseEvent) => void;
}

const UTF8_VALIDATOR = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

export function loadWasmModule(
  bytes: Uint8Array,
  arena?: BumpArena,
  limits?: LoaderLimits,
): Result<WasmModuleView, WasmLoadError> {
  const watermark = arena ? arena.save() : 0;
  let activeCursor: ByteCursor | null = null;
  try {
    if (bytes.byteLength < 8) throw new WasmDecodeError("WASM binary shorter than 8-byte header");
    if (
      bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d ||
      bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00
    ) {
      throw new WasmDecodeError("Invalid WASM magic or version");
    }

    const floatMode = limits?.floatMode === undefined ? "strict" : limits.floatMode;
    if (!isFloatMode(floatMode)) throw new WasmDecodeError("Invalid floatMode");
    // Direct Loader callers can bypass SystemConfig.
    const maxLocals = limits?.maxLocals ?? 256;
    const maxArgs = limits?.maxFunctionArguments ?? 64;
    if (!localLimitsFit(maxLocals, maxArgs)) {
      throw new WasmDecodeError("Invalid FB_CONF_MAX_LOCALS / FB_CONF_MAX_FUNCTION_ARGUMENTS");
    }

    // Pass 1: validate section headers/order/bounds and collect exact fixed capacities.
    const counts = scanModulePass1(bytes);
    const maxFunctions = Math.min(limits?.maxFunctions ?? FUNCTION_INDEX_NONE, FUNCTION_INDEX_NONE);
    if (counts.funcImportCount + counts.funcCount > maxFunctions) {
      throw new WasmDecodeError(`Function count exceeds FB_CONF_MAX_FUNCTIONS (${maxFunctions})`);
    }
    const maxTypes = limits?.maxTypes ?? TYPE_COUNT_MAX;
    if (!typeLimitFits(maxTypes)) throw new WasmDecodeError("Invalid FB_CONF_MAX_TYPES");
    if (counts.typeCount > maxTypes) {
      throw new WasmDecodeError(`Type count ${counts.typeCount} exceeds FB_CONF_MAX_TYPES (${maxTypes})`);
    }
    const maxGlobals = limits?.maxGlobals ?? GLOBAL_COUNT_MAX;
    if (!globalLimitFits(maxGlobals)) throw new WasmDecodeError("Invalid FB_CONF_MAX_GLOBALS");
    if (counts.globalCount > maxGlobals) {
      throw new WasmDecodeError(`Global count ${counts.globalCount} exceeds FB_CONF_MAX_GLOBALS (${maxGlobals})`);
    }
    const tables = counts.importedTables + counts.definedTables;
    if (limits?.maxTables !== undefined && tables > limits.maxTables) {
      throw new WasmDecodeError(`Table count ${tables} exceeds maxTables (${limits.maxTables})`);
    }
    if (tables > 1) {
      return err({ code: "unsupported_feature", message: "Only one function table is supported", recovery: "ignore" });
    }
    if (counts.memoryCount > 1) {
      if (arena) arena.restore(watermark);
      return err({ code: "unsupported_feature", message: "Only single linear memory is supported ({Wasm32Only})", recovery: "ignore" });
    }
    const headerOffset = arenaReserve(arena, ARENA_HEADER_BYTES, 8);
    const typesOffset = arenaReserve(arena, counts.typeCount * ARENA_FUNC_TYPE_BYTES, 4);
    const importsOffset = arenaReserve(arena, counts.importCount * ARENA_IMPORT_BYTES, 4);
    const funcTypeIndicesOffset = arenaReserve(arena, counts.funcCount * ARENA_FUNC_TYPE_IDX_BYTES, 2);
    const slots = slotLayout(maxLocals, maxArgs, maxGlobals, maxFunctions, maxTypes);
    const globalsOffset = arenaReserve(arena, counts.globalCount * ARENA_GLOBAL_BYTES, 4);
    const exportsOffset = arenaReserve(arena, counts.exportCount * ARENA_EXPORT_BYTES, 4);
    const functionsOffset = arenaReserve(arena, counts.funcCount * ARENA_FUNC_BYTES, 4);
    const entityCap = counts.sections.length + counts.funcCount + counts.definedGlobals + counts.dataSegmentCount;
    const entitiesOffset = arenaReserve(arena, entityCap * ARENA_ENTITY_BYTES, 4);
    writeHeaderRecord(arena, headerOffset, counts);

    // Pass 2: fill pre-sized storage slots without dynamic array resizing.
    const types = new Array<FuncType>(counts.typeCount);
    let typesLen = 0;
    const imports = new Array<ImportEntry>(counts.importCount);
    let importsLen = 0;
    const funcTypeIndices = new Array<number>(counts.funcCount);
    let funcTypesLen = 0;
    const functions = new Array<FunctionBody>(counts.funcCount);
    let functionsLen = 0;
    const blocks: ModuleBlock[] = [];
    const loopExits: LoopExit[] = [];
    const globals = new Array<GlobalDef>(counts.globalCount);
    let globalsLen = 0;
    const exports = new Array<ExportEntry>(counts.exportCount);
    let exportsLen = 0;
    let exportsMemory = false;
    const entities = new Array<DecodedEntity>(entityCap);
    let entitiesLen = 0;
    let tableSize = 0;
    let tableMax: number | null = null;
    let hasMemory = false;
    let memoryLimits: MemoryLimits | null = null;
    let importedMemoryBytes: number | undefined;
    let startFuncIndex: number | null = null;
    let codeSectionOffset = 0;
    let codeSectionSize = 0;
    let elementSectionOffset = 0;
    let elementSectionSize = 0;
    let dataSectionOffset = 0;
    let dataSectionSize = 0;
    let dataSegmentCount = 0;
    let importedFuncCount = 0;
    const dataCount = counts.dataCount;
    const readTypeIndex = (cursor: ByteCursor): number => {
      const idx = cursor.readU32();
      if (idx >= typesLen) throw new WasmDecodeError(`Unknown function type ${idx}`);
      return idx;
    };

    for (const span of counts.sections) {
      const sectionId = span.id;
      const sectionStart = span.start;
      const sectionEnd = span.end;
      const sectionLen = sectionEnd - sectionStart;
      entities[entitiesLen++] = { kind: "SECTION", startOffset: span.headerStart, endOffset: sectionEnd, index: sectionId };
      const sec = new ByteCursor(bytes, sectionStart, sectionEnd);
      activeCursor = sec;

      switch (sectionId) {
        case 0:
          readRomNameSpan(sec);
          break;
        case 1: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            if (sec.readU8() !== 0x60) throw new WasmDecodeError("Unsupported type form");
            const pCount = readVectorCount(sec);
            if (pCount > maxArgs) throw new WasmDecodeError("FB_CONF_MAX_FUNCTION_ARGUMENTS exceeded");
            const params = new Array<ValType>(pCount);
            for (let p = 0; p < pCount; p += 1) params[p] = readValType(sec, floatMode);
            const rCount = readVectorCount(sec);
            const results = new Array<ValType>(rCount);
            for (let r = 0; r < rCount; r += 1) results[r] = readValType(sec, floatMode);
            types[typesLen++] = { params, results };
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
              imports[importsLen++] = {
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "func",
                typeIndex: readTypeIndex(sec),
              };
              importedFuncCount += 1;
            } else if (kind === 1) {
              sec.readU8();
              const tblLimits = readLimits(sec);
              tableSize = tblLimits.initialPages;
              tableMax = tblLimits.maxPages;
              if (limits?.resolveTable) {
                const resolvedSize = limits.resolveTable(
                  UTF8_VALIDATOR.decode(bytes.subarray(modSpan.offset, modSpan.offset + modSpan.length)),
                  UTF8_VALIDATOR.decode(bytes.subarray(fldSpan.offset, fldSpan.offset + fldSpan.length)),
                  tblLimits,
                );
                if (resolvedSize === null) {
                  if (arena) arena.restore(watermark);
                  return err({ code: "unsupported_feature", message: "Unresolved or incompatible table import" });
                }
                tableSize = resolvedSize;
              }
              imports[importsLen++] = {
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "table",
              };
            } else if (kind === 2) {
              memoryLimits = readLimits(sec);
              hasMemory = true;
              if (limits?.resolveMemory) {
                const size = limits.resolveMemory(
                  UTF8_VALIDATOR.decode(bytes.subarray(modSpan.offset, modSpan.offset + modSpan.length)),
                  UTF8_VALIDATOR.decode(bytes.subarray(fldSpan.offset, fldSpan.offset + fldSpan.length)),
                  memoryLimits,
                );
                if (size === null) {
                  if (arena) arena.restore(watermark);
                  return err({ code: "unsupported_feature", message: "Unresolved or incompatible memory import" });
                }
                importedMemoryBytes = size;
              }
              imports[importsLen++] = {
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "memory",
              };
            } else if (kind === 3) {
              const valType = readValType(sec, floatMode);
              const mutByte = sec.readU8();
              if (mutByte !== 0 && mutByte !== 1) throw new WasmDecodeError("malformed mutability");
              const binding = limits?.importedGlobals?.find((g) =>
                romSpanEqualsBytes(bytes, modSpan.offset, modSpan.length, UTF8_ENCODER.encode(g.module)) &&
                romSpanEqualsBytes(bytes, fldSpan.offset, fldSpan.length, UTF8_ENCODER.encode(g.name)));
              if (!binding || mutByte !== 0) {
                if (arena) arena.restore(watermark);
                return err({ code: "unsupported_feature", message: "Unresolved or mutable global import" });
              }
              if (binding.valType !== valType || (typeof binding.value === "bigint") !== (valType === VALTYPE_I64)) {
                throw new WasmDecodeError("Global import type mismatch");
              }
              const initValue = valType === VALTYPE_F32
                ? new Uint32Array(new Float32Array([Number(binding.value)]).buffer)[0]!
                : valType === VALTYPE_F64
                  ? new BigUint64Array(new Float64Array([Number(binding.value)]).buffer)[0]!
                  : binding.value;
              globals[globalsLen++] = { valType, mutable: false, initValue };
              imports[importsLen++] = {
                moduleOffset: modSpan.offset,
                moduleLength: modSpan.length,
                nameOffset: fldSpan.offset,
                nameLength: fldSpan.length,
                kind: "global",
              };
            } else {
              throw new WasmDecodeError(`Unsupported import kind: ${kind}`);
            }
          }
          break;
        }
        case 3: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) funcTypeIndices[funcTypesLen++] = readTypeIndex(sec);
          break;
        }
        case 4: {
          const tableCount = sec.readU32();
          if (tableCount > 0) {
            sec.readU8();
            const tblLimits = readLimits(sec);
            tableSize = tblLimits.initialPages;
            tableMax = tblLimits.maxPages;
          }
          break;
        }
        case 5: {
          const count = sec.readU32();
          if (limits?.maxMemories !== undefined && count > limits.maxMemories) {
            throw new WasmDecodeError(`Memory count ${count} exceeds maxMemories (${limits.maxMemories})`);
          }
          if (count === 1) {
            memoryLimits = readLimits(sec);
            hasMemory = true;
          }
          break;
        }
        case 6: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const valType = readValType(sec, floatMode);
            const mutByte = sec.readU8();
            if (mutByte !== 0 && mutByte !== 1) throw new WasmDecodeError("malformed mutability");
            const mutable = mutByte === 1;
            const startOffset = sec.offset;
            const initValue = readConstExpr(sec, globals.slice(0, globalsLen), floatMode);
            entities[entitiesLen++] = { kind: "GLOBAL", startOffset, endOffset: sec.offset, index: globalsLen };
            globals[globalsLen++] = { valType, mutable, initValue };
          }
          break;
        }
        case 7: {
          const count = sec.readU32();
          for (let i = 0; i < count; i += 1) {
            const nameSpan = readRomNameSpan(sec);
            const kb = sec.readU8();
            const index = sec.readU32();
            if (kb === 1 && (tables !== 1 || index !== 0)) throw new WasmDecodeError("Unknown table export");
            if (kb === 2) exportsMemory = true;
            exports[exportsLen++] = {
              nameOffset: nameSpan.offset,
              nameLength: nameSpan.length,
              kind: kb === 0 ? "func" : kb === 1 ? "table" : kb === 2 ? "memory" : "global",
              index,
            };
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
          if (limits?.maxElements !== undefined && count > limits.maxElements) {
            throw new WasmDecodeError(`Element count ${count} exceeds maxElements (${limits.maxElements})`);
          }
          for (let i = 0; i < count; i += 1) {
            const flags = sec.readU32();
            if (flags !== 0) throw new WasmDecodeError(`Unsupported element segment mode: ${flags}`);
            const offset = Number(readConstExpr(sec, globals.slice(0, globalsLen), floatMode)) >>> 0;
            const n = sec.readU32();
            if (offset + n > tableSize) throw new WasmDecodeError("Element segment exceeds table bounds");
            for (let j = 0; j < n; j += 1) {
              if (sec.readU32() >= importedFuncCount + funcTypesLen) throw new WasmDecodeError("Unknown element function");
            }
          }
          break;
        }
        case 12:
          sec.readU32();
          break;
        case 10: {
          codeSectionOffset = sectionStart;
          codeSectionSize = sectionLen;
          const codeSlice = bytes.subarray(sectionStart, sectionEnd);
          const count = sec.readU32();
          if (count !== funcTypesLen) {
            throw new WasmDecodeError(`Code count ${count} != function count ${funcTypesLen}`);
          }
          for (let i = 0; i < count; i += 1) {
            const bodyLen = sec.readU32();
            const bodyStartAbs = sec.offset;
            const bodyEndAbs = bodyStartAbs + bodyLen;
            if (bodyEndAbs > sectionEnd) throw new WasmDecodeError(`Function body ${i} overflows code section`);
            entities[entitiesLen++] = {
              kind: "FUNCTION",
              startOffset: bodyStartAbs,
              endOffset: bodyEndAbs,
              index: importedFuncCount + i,
            };
            const declCount = sec.readU32();
            const declaredLocals: ValType[] = [];
            for (let d = 0; d < declCount; d += 1) {
              const lc = sec.readU32();
              const vt = readValType(sec, floatMode);
              if (lc > maxLocals - declaredLocals.length) {
                throw new WasmDecodeError("FB_CONF_MAX_LOCALS exceeded");
              }
              for (let k = 0; k < lc; k += 1) declaredLocals.push(vt);
            }
            const startPc = sec.offset - sectionStart;
            const endPc = bodyEndAbs - sectionStart;
            const typeIdx = funcTypeIndices[i]!;
            const fnType = types[typeIdx];
            const localTypes: ValType[] = [...(fnType?.params ?? []), ...declaredLocals];
            // {LocalLayoutTable}: word offsets (i32/f32 = 1 word, i64/f64 = 2 words)
            const localOffsets = new Uint16Array(localTypes.length);
            let slotCursor = 0;
            for (let li = 0; li < localTypes.length; li += 1) {
              localOffsets[li] = slotCursor;
              slotCursor += valTypeWords(localTypes[li]!);
            }
            const resultWords = (fnType?.results ?? []).reduce((a, vt) => a + valTypeWords(vt), 0);
            const funcBlockStart = blocks.length;
            const analyzed = analyzeFunctionBody(
              codeSlice,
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
              loopExits,
              limits,
            );
            const bodyByteLen = Math.max(1, endPc - startPc);
            const poolLimit = (limits?.annotationPoolBytesPerBodyByte ?? 5) * bodyByteLen;
            const encoded = encodeFunctionAnnotations(
              analyzed.ops,
              endPc - startPc,
              localTypes,
              localOffsets,
              blocks,
              funcBlockStart,
              limits?.maxValueStack ?? 64,
              limits?.enableRpn !== false,
              poolLimit,
              slots,
              floatMode,
              loopExits,
            );
            functions[functionsLen++] = {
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
              annotationPool: encoded.pool,
              enableRpn: limits?.enableRpn !== false,
              rpnStats: encoded.rpnStats,
            };
            sec.offset = bodyEndAbs;
          }
          break;
        }
        case 11: {
          // 2-pass streaming validation only (runtime_loader.md §4.1): do NOT materialize data segment arrays.
          dataSectionOffset = sectionStart;
          dataSectionSize = sectionLen;
          const count = sec.readU32();
          if (limits?.maxDataSegments !== undefined && count > limits.maxDataSegments) {
            throw new WasmDecodeError(`Data segment count ${count} exceeds maxDataSegments (${limits.maxDataSegments})`);
          }
          dataSegmentCount = count;
          if (dataCount !== null && dataCount !== count) {
            throw new WasmDecodeError(`Data count mismatch: header=${dataCount} actual=${count}`);
          }
          for (let i = 0; i < count; i += 1) {
            const segStart = sec.offset;
            if (sec.readU32() !== 0) throw new WasmDecodeError("Unsupported data segment mode");
            const offset = Number(readConstExpr(sec, globals.slice(0, globalsLen), floatMode)) >>> 0;
            const dataLen = sec.readU32();
            // GOTCHA-LOAD-02: validate every range before any host-visible write.
            if (importedMemoryBytes !== undefined && offset + dataLen > importedMemoryBytes) {
              throw new WasmDecodeError(`Data segment OOB at ${offset}`);
            }
            sec.readBytes(dataLen);
            entities[entitiesLen++] = { kind: "DATA", startOffset: segStart, endOffset: sec.offset, index: i };
          }
          break;
        }
        default:
          throw new WasmDecodeError(`Unsupported section id: ${sectionId}`);
      }
      if (sectionId !== 0 && sec.remaining !== 0) {
        throw new WasmDecodeError(`Section ${sectionId} has ${sec.remaining} trailing byte(s)`);
      }
    }

    if (funcTypesLen !== functionsLen) {
      throw new WasmDecodeError(`Code count ${functionsLen} != function count ${funcTypesLen}`);
    }
    if (limits?.maxImports !== undefined && importsLen > limits.maxImports) {
      throw new WasmDecodeError(`Import count ${importsLen} exceeds FB_CONF_MAX_IMPORTS (${limits.maxImports})`);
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
    const funcImports = new Array<ImportEntry>(counts.funcImportCount);
    let funcImportsLen = 0;
    for (let i = 0; i < importsLen; i += 1) {
      const im = imports[i]!;
      if (im.kind === "func") funcImports[funcImportsLen++] = im;
    }
    if (startFuncIndex !== null) {
      const totalFuncs = importedFuncCount + functionsLen;
      if (startFuncIndex >= totalFuncs) {
        throw new WasmDecodeError(`Start function index out of bounds: ${startFuncIndex}`);
      }
      const stIdx = startFuncIndex < importedFuncCount
        ? funcImports[startFuncIndex]?.typeIndex
        : funcTypeIndices[startFuncIndex - importedFuncCount];
      const stType = stIdx !== undefined ? types[stIdx] : undefined;
      if (!stType || stType.params.length !== 0 || stType.results.length !== 0) {
        throw new WasmDecodeError(`Start function ${startFuncIndex} must have signature [] -> []`);
      }
    }

    const totalAnnBytes = functions.reduce((acc, fn) => acc + fn.annotationPool.byteLength, 0);
    const blocksOffset = arenaReserve(arena, blocks.length * BASIC_BLOCK_BYTES, 4);
    const jitBlocksOffset = limits?.jitUnobserved === undefined ? null : arenaReserve(arena, blocks.length * JIT_BLOCK_BYTES, 4);
    const loopExitsOffset = loopExits.length ? arenaReserve(arena, loopExits.length * LOOP_EXIT_BYTES, 4) : null;
    const annotationsOffset = arenaReserve(arena, totalAnnBytes, 1);

    const exportIndex = new ReadOnlyRadixBinaryTreeStorage<ExportEntry>(
      exports.map((e) => ({ key: fnv1a32Bytes(bytes, e.nameOffset, e.nameOffset + e.nameLength), value: e })),
      28,
    ).asView();
    const importIndex = new ReadOnlyRadixBinaryTreeStorage<ImportEntry>(
      imports.map((im) => ({
        key: hashImportPairBytes(bytes, im.moduleOffset, im.moduleLength, bytes, im.nameOffset, im.nameLength),
        value: im,
      })),
      28,
    ).asView();
    const entityOffsetIndex = new ReadOnlyRadixBinaryTreeStorage<DecodedEntity>(
      entities.slice(0, entitiesLen).map((ent) => ({ key: ent.startOffset, value: ent })),
      4,
    ).asView();
    const radixBytes =
      (exportIndex.size + importIndex.size + entityOffsetIndex.size) * ARENA_RADIX_ENTRY_BYTES +
      (exportIndex.tableLength + importIndex.tableLength + entityOffsetIndex.tableLength) * ARENA_RADIX_BUCKET_BYTES;
    const radixOffset = arenaReserve(arena, radixBytes, 4);
    // Instance storage belongs to this same load. No charge for a provider's slots.
    const globalValuesOffset = globalsLen ? arenaReserve(arena, globalsLen * GLOBAL_VALUE_BYTES, 8) : null;
    const tableSlotsOffset = counts.definedTables && tableSize
      ? arenaReserve(arena, tableSize * TABLE_SLOT_BYTES, 4) : null;
    const arenaLayout: ModuleArenaLayout | null = arena
      ? {
          totalBytes: arena.used - watermark,
          headerOffset,
          typesOffset,
          importsOffset,
          funcTypeIndicesOffset,
          globalsOffset,
          globalValuesOffset,
          tableSlotsOffset,
          exportsOffset,
          functionsOffset,
          blocksOffset,
          jitBlocksOffset,
          loopExitsOffset,
          entitiesOffset,
          annotationsOffset,
          radixOffset,
        }
      : null;
    if (arena) {
      const dv = new DataView(arena.bytes.buffer, arena.bytes.byteOffset + headerOffset, ARENA_HEADER_BYTES);
      dv.setUint16(16, blocks.length, true);
      dv.setUint32(20, arenaLayout!.totalBytes, true);
    }

    if (limits?.onParseEvent) {
      for (let i = 0; i < entitiesLen; i += 1) {
        const ent = entities[i]!;
        limits.onParseEvent(ent);
      }
    }

    return ok({
      moduleId: 0xffff_ffff,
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
      loopExits,
      tableSize,
      tableMax,
      hasMemory,
      exportsMemory,
      memoryLimits,
      globals,
      slots,
      exports,
      exportIndex,
      importIndex,
      entityOffsetIndex,
      arenaLayout,
      elementSectionOffset,
      elementSectionSize,
      dataSectionOffset,
      dataSectionSize,
      startFuncIndex,
    });
  } catch (e) {
    if (arena) arena.restore(watermark);
    if (!(e instanceof WasmDecodeError)) throw e;
    const msg = e.message;
    const offMatch = /(?:offset|at)\s+(\d+)/i.exec(msg);
    const offset = e.offset ?? (offMatch ? Number.parseInt(offMatch[1]!, 10) : (activeCursor?.offset ?? 0));
    if (e instanceof WasmRepresentationError) {
      return err({ code: "unsupported_feature", message: msg, offset, recovery: "ignore" });
    }
    return err({ code: "invalid_wasm_binary", message: msg, offset, recovery: "restart" });
  }
}

/**
 * B-27: Locate a raw WASM section slice in ROM without copying (`runtime_loader.md` §3.3).
 */
export function getSection(mod: WasmModuleView, sectionId: number): Uint8Array | null {
  const cur = new ByteCursor(mod.bytes, 8, mod.bytes.byteLength);
  while (cur.remaining > 0) {
    const id = cur.readU8();
    const len = cur.readU32();
    const start = cur.offset;
    if (id === sectionId) return mod.bytes.subarray(start, start + len);
    cur.readBytes(len);
  }
  return null;
}

/**
 * B-28: Direct function and global accessors (`runtime_loader.md` §3.3/5.1).
 */
export function getFunction(mod: WasmModuleView, funcIndex: number): FunctionBody | null {
  const defIdx = funcIndex - mod.importedFuncCount;
  if (defIdx < 0 || defIdx >= mod.functions.length) return null;
  return mod.functions[defIdx] ?? null;
}

export function getGlobal(mod: WasmModuleView, globalIndex: number): GlobalDef | null {
  if (globalIndex < 0 || globalIndex >= mod.globals.length) return null;
  return mod.globals[globalIndex] ?? null;
}

export function decodeRomName(mod: WasmModuleView, offset: number, length: number): string {
  return UTF8_VALIDATOR.decode(mod.bytes.subarray(offset, offset + length));
}

export function findExport(mod: WasmModuleView, name: string, kind: ExportEntry["kind"]): ExportEntry | null {
  const target = UTF8_ENCODER.encode(name);
  const key = fnv1a32Bytes(target);
  return mod.exportIndex.findMatching(
    key,
    (e) => e.kind === kind && romSpanEqualsBytes(mod.bytes, e.nameOffset, e.nameLength, target),
  ) ?? null;
}

export function findExportedFunc(mod: WasmModuleView, name: string): number | null {
  return findExport(mod, name, "func")?.index ?? null;
}

export function findImport(mod: WasmModuleView, moduleName: string, fieldName: string): ImportEntry | null {
  const modBytes = UTF8_ENCODER.encode(moduleName);
  const fldBytes = UTF8_ENCODER.encode(fieldName);
  const found = mod.importIndex.findMatching(
    hashImportPairBytes(modBytes, 0, modBytes.length, fldBytes, 0, fldBytes.length),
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
    const offset = Number(readConstExpr(sec, mod.globals)) >>> 0;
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
