import type { FloatMode } from "../../tier1_core/types.ts";
import { F32_FMA, isMac, matchMac } from "./mac.ts";
import assert from "node:assert/strict";
import { BLOCK_INDEX_NONE } from "../plugin.ts";
import { ByteCursor, WasmDecodeError, WasmRepresentationError } from "./leb128.ts";
import { NUMERIC_STACK_EFFECT, OP, VALTYPE_F64, VALTYPE_I64, type ValType } from "./opcodes.ts";
import {
  encodeStandaloneRpnOp,
  findLastRpnTermPos,
  isNumericOrSatOp,
  matchBestRpnExpr,
  peekRpnExprInfo,
  RPN_CONT_FLAG,
  RPN_FC_SAT_OP,
  RPN_SPEC_FORMS,
  isRpnStoreEnd,
  type RpnBuildStats,
  type RpnExprMatch,
  type RpnOpDescriptor,
} from "./rpn_annotations.ts";

/**
 * Single flat 8-bit little-endian annotation stream codec (Plan B):
 * - Plain i32.const uses 1 or 5 bytes. The br_table vector has a u8 count, u8 result words and count + 1 u16 targets.
 * - RPN-eligible heads (`local.get`, `i32/i64/f32/f64.const`, `0x45..0xC4`) carry NO `has_rpn`
 *   flag and NO `ANN_*` tag: `ctx.rel` points straight at the inline RPN stream
 *   (standalone ops emit a 1-element `[PUSH_* / OP, END_STACK, width]`).
 * - RPN saturation starts at rel with 0x37. Bulk memory retains [width, sub].
 * - Enforces `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE * bodyBytes` at load time.
 */
export interface RawBranchEdge {
  targetBlockIndex: number;
  readonly resultWords: number;
  readonly isFuncReturn: boolean;
}

export interface RawBuildOp extends RpnOpDescriptor {
  readonly imm1: number;
  readonly branchEdge: RawBranchEdge | null;
  readonly tableEdges: readonly RawBranchEdge[] | null;
}

export interface EncodedBlockRef {
  readonly nextBlockIndex: number;
  readonly headPc: number;
  entryRel: number;
  readonly jit?: { readonly loopIndex: number };
}

// Code order is physical. The next function can start after a locals header.
// A logical successor may jump over the entire false arm.
export function blockEndPc(blocks: readonly { readonly headPc: number }[], index: number, functionEnd: number): number {
  return Math.min(blocks[index + 1]?.headPc ?? functionEnd, functionEnd);
}

export interface EncodedFunctionAnnotations {
  readonly pool: Uint8Array;
  readonly rpnStats: RpnBuildStats;
}

export function readAnnU16(p: Uint8Array, off: number): number {
  return (p[off]! | (p[off + 1]! << 8)) >>> 0;
}

export function readAnnU32(p: Uint8Array, off: number): number {
  return (p[off]! | (p[off + 1]! << 8) | (p[off + 2]! << 16) | (p[off + 3]! << 24)) >>> 0;
}

export function readAnnI32(p: Uint8Array, off: number): number {
  return readAnnU32(p, off) | 0;
}

export function readAnnI64(p: Uint8Array, off: number): bigint {
  const lo = BigInt(readAnnU32(p, off));
  const hi = BigInt(readAnnU32(p, off + 4));
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

const HEADERLESS_RPN_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (const op of [OP.LOCAL_GET, OP.I32_CONST, OP.I64_CONST, OP.F32_CONST, OP.F64_CONST]) t[op] = 1;
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) t[op] = 1;
  for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
    if (NUMERIC_STACK_EFFECT[op] !== 0xff) t[op] = 1;
  }
  return t;
})();

/** Shared by cursor recovery, JIT planning and code generation. */
export function isRpnHead(enableRpn: boolean, opcode: number, pool: Uint8Array, rel: number): boolean {
  if (enableRpn) return HEADERLESS_RPN_MASK[opcode] === 1 ||
    (opcode === OP.PREFIX_FC && pool[rel] === RPN_FC_SAT_OP);
  return opcode === OP.LOCAL_GET && isMac(pool[rel]!);
}

class FlatWriter {
  readonly slots: SlotLayout;
  constructor(slots: SlotLayout) { this.slots = slots; }
  private readonly buf: number[] = [];
  get length(): number { return this.buf.length; }
  u8(v: number): void { this.buf.push(v & 0xff); }
  u16(v: number): void { this.buf.push(v & 0xff, (v >>> 8) & 0xff); }
  u32(v: number): void {
    const u = v >>> 0;
    this.buf.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
  }
  u64(v: bigint): void {
    const u = BigInt.asUintN(64, v);
    this.u32(Number(u & 0xffff_ffffn));
    this.u32(Number(u >> 32n));
  }
  bytes(arr: readonly number[]): void {
    for (let i = 0; i < arr.length; i += 1) this.buf.push(arr[i]! & 0xff);
  }
  byteAt(pos: number): number {
    return this.buf[pos]!;
  }
  orByteAt(pos: number, mask: number): void {
    this.buf[pos] = (this.buf[pos]! | mask) & 0xff;
  }
  finish(): Uint8Array { return new Uint8Array(this.buf); }
}

function writeResultWords(w: FlatWriter, words: number): void {
  if (words > 255) throw new WasmDecodeError("Branch record result words exceed u8 limit");
  w.u8(words);
}

function writeTarget(w: FlatWriter, edge: RawBranchEdge): void {
  w.u16(edge.isFuncReturn ? BLOCK_INDEX_NONE : edge.targetBlockIndex);
}

// Select once per configuration, independently of the actual module contents.
// The first byte always holds the code width and wide flag. Short records use
// its spare bits for the high index; long records put the high byte after low.
interface SlotFormat {
  readonly bytes: 2 | 3;
  readonly highAt: 0 | 2;
  readonly highMask: number;
  readonly write: (w: FlatWriter, header: number, index: number) => void;
}

interface CallFormat {
  readonly bytes: 1 | 2;
  readonly write: (w: FlatWriter, index: number) => void;
}

export interface SlotLayout {
  readonly call: CallFormat;
  readonly indirect: CallFormat;
  readonly local: SlotFormat;
  readonly global: SlotFormat;
}

const longSlot: SlotFormat = {
  bytes: 3, highAt: 2, highMask: 0xff,
  write(w, header, index) { w.u8(header); w.u16(index); },
};

function shortSlot(bits: number): SlotFormat {
  return {
    bytes: 2, highAt: 0, highMask: (1 << bits) - 1,
    write(w, header, index) { w.u8(header | (index >>> 8)); w.u8(index); },
  };
}

// Three width bits, one wide flag, and a marker only for locals (MAC).
const shortGlobal = shortSlot(8 - 3 - 1);
const shortLocal = shortSlot(8 - 3 - 1 - 1);
// No sentinel in either call record: index 255 is a valid byte.
const byteIndex: CallFormat = { bytes: 1, write: (w, i) => w.u8(i) };
const wordIndex: CallFormat = { bytes: 2, write: (w, i) => w.u16(i) };

function callFormat(limit: number): CallFormat {
  return limit <= 2 ** 8 ? byteIndex : wordIndex;
}

export function slotLayout(maxLocals: number, maxArgs: number, maxGlobals: number,
  maxFunctions: number, maxTypes: number): SlotLayout {
  return {
    local: 2 * (maxLocals + maxArgs) <= (shortLocal.highMask + 1) * 256 ? shortLocal : longSlot,
    global: maxGlobals <= (shortGlobal.highMask + 1) * 256 ? shortGlobal : longSlot,
    call: callFormat(maxFunctions),
    indirect: callFormat(maxTypes),
  };
}

export function isLocalAccess(op: number): boolean {
  return op === OP.LOCAL_GET || op === OP.LOCAL_SET || op === OP.LOCAL_TEE;
}

export function slotIndex(pool: Uint8Array, rel: number, format: SlotFormat): number {
  return readSlotIndex(pool, rel, format.highAt, format.highMask);
}

export function readSlotIndex(pool: Uint8Array, rel: number, highAt: number, highMask: number): number {
  return ((pool[rel + highAt]! & highMask) << 8) | pool[rel + 1]!;
}

export function localCodeWidth(header: number): number {
  return (header >>> 3) & 7;
}

export function globalCodeWidth(header: number): number {
  return (header >>> 4) & 7;
}

const ZERO_ANN_MASK: Uint8Array = (() => {
  const t = new Uint8Array(256);
  for (const op of [OP.NOP, OP.UNREACHABLE, OP.RETURN, OP.ELSE, OP.END, OP.MEMORY_SIZE, OP.MEMORY_GROW, OP.F32_CONST, OP.F64_CONST]) {
    t[op] = 1;
  }
  return t;
})();

const IF_BYTES = 2; // u16 false block
export const DIRECT_BRANCH_BYTES = 3; // u16 target + u8 retained words

function writePlainBranchOrCall(w: FlatWriter, op: RawBuildOp): boolean {
  if (op.opcode === OP.BR || op.opcode === OP.BR_IF) {
    const edge = op.branchEdge!;
    writeTarget(w, edge);
    writeResultWords(w, edge.resultWords);
    return true;
  }
  if (op.opcode === OP.BR_TABLE) {
    const edges = op.tableEdges!;
    // The source width is already checked. At most 251 non-default arms fit.
    const count = edges.length - 1;
    const words = edges[count]!.resultWords; // default is present even for count zero
    w.u8(count);
    writeResultWords(w, words);
    for (const edge of edges) {
      if (edge.resultWords !== words) throw new WasmDecodeError("br_table result width mismatch");
      writeTarget(w, edge);
    }
    return true;
  }
  if (op.opcode === OP.CALL || op.opcode === OP.CALL_INDIRECT) {
    const format = op.opcode === OP.CALL ? w.slots.call : w.slots.indirect;
    format.write(w, op.imm0); return true;
  }
  return false;
}

function writePlainControlOp(w: FlatWriter, op: RawBuildOp): boolean {
  if (ZERO_ANN_MASK[op.opcode] === 1) return true;
  if (op.opcode === OP.BLOCK || op.opcode === OP.LOOP) { w.u8(op.width); return true; }
  if (op.opcode === OP.IF) { w.u16(op.branchEdge!.targetBlockIndex); return true; }
  return writePlainBranchOrCall(w, op);
}

// Only a one-byte signed LEB lets the tag imply both the value and source width.
const SHORT_I32 = 0x80;

export function isShortI32(tag: number): boolean {
  return (tag & SHORT_I32) !== 0;
}

function writePlainValueOp(w: FlatWriter, op: RawBuildOp, localTypes: readonly ValType[], localOffsets: Uint16Array): boolean {
  if (op.opcode === OP.DROP || op.opcode === OP.SELECT) { w.u8(op.imm0); return true; }
  if (isLocalAccess(op.opcode)) {
    const vt = localTypes[op.imm0]!;
    const wide = vt === VALTYPE_I64 || vt === VALTYPE_F64;
    w.slots.local.write(w, 0x80 | (wide ? 0x40 : 0) | (op.width << 3), localOffsets[op.imm0]!);
    return true;
  }
  if (op.opcode === OP.GLOBAL_GET || op.opcode === OP.GLOBAL_SET) {
    w.slots.global.write(w, (op.imm1 === 2 ? 0x80 : 0) | (op.width << 4), op.imm0);
    return true;
  }
  if (op.opcode === OP.I32_CONST) {
    if (op.width === 2) w.u8(SHORT_I32 | (op.imm0 & 0x7f));
    else { w.u8(op.width); w.u32(op.imm0 | 0); }
    return true;
  }
  if (op.opcode === OP.I64_CONST) { w.u8(op.width); w.u64(op.immBig); return true; }
  return false;
}

function writePlainOp(w: FlatWriter, op: RawBuildOp, localTypes: readonly ValType[], localOffsets: Uint16Array): void {
  if (writePlainControlOp(w, op) || writePlainValueOp(w, op, localTypes, localOffsets)) return;
  if (op.opcode === OP.PREFIX_FC) { w.u8(op.width); w.u8(op.imm0); return; }
  if (op.opcode >= OP.I32_LOAD && op.opcode <= OP.I64_STORE32) { w.u8(op.width); w.u32(op.imm1); return; }
}

function recordRpnStats(stats: RpnBuildStats, match: RpnExprMatch): void {
  stats.exprCount += 1;
  stats.skippedInsns += match.covered - 1;
  if (match.kind === "end_local") stats.endLocalCount += 1;
  else if (match.kind === "end_stack") stats.endStackCount += 1;
  else stats.stackTailCount += 1;
  for (const si of match.specCounts) stats.specCounts[si] = (stats.specCounts[si] ?? 0) + 1;
}

function emitMac(w: FlatWriter, ops: readonly RawBuildOp[], i: number, code: number,
  offsets: Uint16Array, stats: RpnBuildStats) {
  const termPos = w.length;
  const first = ops[i + 2]!.opcode === OP.LOCAL_GET;
  const end = ops[i + 5]!;
  w.u8(code);
  w.u16(offsets[ops[i + (first ? 1 : 0)]!.imm0]!);
  w.u16(offsets[ops[i + (first ? 2 : 1)]!.imm0]!);
  w.u16(offsets[end.imm0]!);
  w.u8(end.pc + end.width - ops[i]!.pc);
  stats.exprCount++;
  stats.endLocalCount++;
  stats.skippedInsns += 5;
  return { consumed: 6, termPos };
}

function emitOneAnnotation(
  w: FlatWriter,
  rawOps: readonly RawBuildOp[],
  oi: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  blockHeads: readonly number[],
  maxValueStack: number,
  enableRpn: boolean,
  stats: RpnBuildStats,
  barriers: Uint8Array,
): { readonly consumed: number; readonly termPos: number } {
  const op = rawOps[oi]!;
  if (op.width > 255) throw new WasmRepresentationError(`Instruction width ${op.width} exceeds u8 limit`);
  const mac = barriers[oi]! & ~1;
  if (mac) return emitMac(w, rawOps, oi, mac, localOffsets, stats);
  if (!enableRpn) {
    writePlainOp(w, op, localTypes, localOffsets);
    return { consumed: 1, termPos: -1 };
  }
  const match = matchBestRpnExpr(rawOps, oi, localTypes, localOffsets, blockHeads, maxValueStack, barriers);
  if (match || HEADERLESS_RPN_MASK[op.opcode] === 1 ||
      (op.opcode === OP.PREFIX_FC && isNumericOrSatOp(op.opcode, op.imm0))) {
    const startPos = w.length;
    const bytes = match?.bytes ?? encodeStandaloneRpnOp(op, localTypes, localOffsets);
    w.bytes(bytes);
    if (match) recordRpnStats(stats, match);
    return { consumed: match?.covered ?? 1, termPos: startPos + findLastRpnTermPos(bytes) };
  }
  writePlainOp(w, op, localTypes, localOffsets);
  return { consumed: 1, termPos: -1 };
}

function buildChainBarrierFlags(
  rawOps: readonly RawBuildOp[],
  blockHeads: readonly number[],
): Uint8Array {
  const barriers = new Uint8Array(rawOps.length + 1);
  let hi = 0;
  for (let oi = 0; oi < rawOps.length; oi += 1) {
    // Non-loop ends already split the stream. LOOP exits are barriers even
    // without a JIT extension, including when the exit is inside a block.
    if (rawOps[oi]!.opcode === OP.END) barriers[oi + 1] = 1;
    const pc = rawOps[oi]!.pc;
    while (hi < blockHeads.length && blockHeads[hi]! < pc) hi += 1;
    if (hi < blockHeads.length && blockHeads[hi] === pc) barriers[oi] = 1;
  }
  return barriers;
}

function reserveMacs(rawOps: readonly RawBuildOp[], localTypes: readonly ValType[],
  barriers: Uint8Array, mode: FloatMode, enableRpn: boolean): void {
  if (!enableRpn && mode !== "fast") return;
  // Reuse the temporary barrier byte: bit 0 marks entries; bits 1..7
  // reserve the six-op suffix before the greedy expression matcher runs.
  for (let i = 0; i + 5 < rawOps.length; i++) {
    const code = matchMac(rawOps, i, localTypes, barriers, mode);
    if (code && (enableRpn || code >= F32_FMA)) barriers[i] = barriers[i]! | code;
  }
}

function fallthroughBytes(op: number, slots: SlotLayout): number {
  if (op === OP.CALL) return slots.call.bytes;
  if (op === OP.CALL_INDIRECT) return slots.indirect.bytes;
  if (op === OP.IF) return IF_BYTES;
  if (op === OP.BR_IF) return DIRECT_BRANCH_BYTES;
  return 0;
}

type LoopOffsets = readonly { loopExitRel: number }[];

function remapBlockOffsets(blocks: readonly EncodedBlockRef[], funcBlockStart: number,
  remap: Uint32Array, loops: LoopOffsets): void {
  for (let bi = funcBlockStart; bi < blocks.length; bi += 1) {
    const blk = blocks[bi]!;
    blk.entryRel = remap[blk.entryRel]!;
    if (blk.jit && blk.jit.loopIndex !== BLOCK_INDEX_NONE) {
      const loop = loops[blk.jit.loopIndex]!;
      loop.loopExitRel = remap[loop.loopExitRel]!;
    }
  }
}

// Check physical successors while the Loader still has source widths and the RPN remap.
// ELSE links past the matching END and is deliberately not a fallthrough.
function checkSuccessors(ops: readonly RawBuildOp[], blocks: readonly EncodedBlockRef[], bi: number, remap: Uint32Array, slots: SlotLayout): void {
  for (let oi = 0; oi < ops.length; oi++) {
    const op = ops[oi]!;
    const bytes = fallthroughBytes(op.opcode, slots);
    if (!bytes) continue;
    while (bi + 1 < blocks.length && blocks[bi + 1]!.headPc <= op.pc) bi++;
    const source = blocks[bi];
    assert.ok(source && source.headPc <= op.pc, "Invalid terminal instruction");
    const next = blocks[source.nextBlockIndex];
    assert.ok(next && source.nextBlockIndex === bi + 1 && next.headPc === op.pc + op.width, "Invalid physical successor");
    assert.equal(next.entryRel, remap[oi]! + bytes, "Invalid successor annotation offset");
  }
}

/**
 * Encode one function's instructions into a single flat 8-bit annotation stream,
 * omitting every covered RPN middle/end instruction and patching block byte cursors.
 */
export function encodeFunctionAnnotations(
  rawOps: readonly RawBuildOp[],
  bodyBytes: number,
  localTypes: readonly ValType[],
  localOffsets: Uint16Array,
  blocks: readonly EncodedBlockRef[],
  funcBlockStart: number,
  maxValueStack: number,
  enableRpn: boolean,
  maxPoolBytes: number,
  slots: SlotLayout,
  mode: FloatMode = "strict",
  loops: LoopOffsets = [],
): EncodedFunctionAnnotations {
  const w = new FlatWriter(slots);
  const blockHeads: number[] = [];
  for (let bi = funcBlockStart; bi < blocks.length; bi += 1) blockHeads.push(blocks[bi]!.headPc);
  const remap = new Uint32Array(rawOps.length + 1);
  const stats: RpnBuildStats = {
    exprCount: 0, endLocalCount: 0, endStackCount: 0, stackTailCount: 0, skippedInsns: 0,
    specCounts: new Uint32Array(RPN_SPEC_FORMS.length),
  };

  const barriers = buildChainBarrierFlags(rawOps, blockHeads);
  reserveMacs(rawOps, localTypes, barriers, mode, enableRpn);
  let prevTermPos = -1;
  for (let oi = 0; oi < rawOps.length; ) {
    const bytePos = w.length;
    const emitted = emitOneAnnotation(w, rawOps, oi, localTypes, localOffsets, blockHeads, maxValueStack, enableRpn, stats, barriers);
    if (enableRpn && emitted.termPos >= 0 && prevTermPos >= 0 && !(barriers[oi]! & 1)) {
      const tag = w.byteAt(prevTermPos);
      w.orByteAt(prevTermPos, isRpnStoreEnd(tag) || isMac(tag) ? 1 : RPN_CONT_FLAG);
    }
    prevTermPos = emitted.termPos;
    for (let k = 0; k < emitted.consumed && oi + k < rawOps.length; k += 1) remap[oi + k] = bytePos;
    oi += emitted.consumed;
  }
  if (w.length > 0xffffffff) throw new WasmRepresentationError("Annotation offset exceeds u32");
  remap[rawOps.length] = w.length;

  remapBlockOffsets(blocks, funcBlockStart, remap, loops);
  checkSuccessors(rawOps, blocks, funcBlockStart, remap, slots);
  const pool = w.finish();
  if (pool.byteLength > maxPoolBytes) {
    throw new WasmDecodeError(
      `Annotation pool ${pool.byteLength}B exceeds FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE budget (${maxPoolBytes}B for ${bodyBytes}B body)`,
    );
  }
  return { pool, rpnStats: stats };
}

const PLAIN_FIXED_IP = new Uint8Array(256);
const PLAIN_FIXED_REL = new Int8Array(256).fill(-1);
(() => {
  for (const op of [OP.NOP, OP.UNREACHABLE, OP.RETURN, OP.ELSE, OP.END]) { PLAIN_FIXED_IP[op] = 1; PLAIN_FIXED_REL[op] = 0; }
  for (const op of [OP.MEMORY_SIZE, OP.MEMORY_GROW]) { PLAIN_FIXED_IP[op] = 2; PLAIN_FIXED_REL[op] = 0; }
  for (let op = OP.I32_EQZ; op <= OP.I64_EXTEND32_S; op += 1) {
    if (NUMERIC_STACK_EFFECT[op] !== 0xff) { PLAIN_FIXED_IP[op] = 1; PLAIN_FIXED_REL[op] = 0; }
  }
  for (const op of [OP.DROP, OP.SELECT]) { PLAIN_FIXED_IP[op] = 1; PLAIN_FIXED_REL[op] = 1; }
  PLAIN_FIXED_IP[OP.F32_CONST] = 5; PLAIN_FIXED_REL[OP.F32_CONST] = 0;
  PLAIN_FIXED_IP[OP.F64_CONST] = 9; PLAIN_FIXED_REL[OP.F64_CONST] = 0;
  PLAIN_FIXED_REL[OP.BLOCK] = PLAIN_FIXED_REL[OP.LOOP] = 1;
  PLAIN_FIXED_REL[OP.PREFIX_FC] = 2;
  PLAIN_FIXED_REL[OP.I64_CONST] = 9;
  for (let op = OP.I32_LOAD; op <= OP.I64_STORE32; op += 1) PLAIN_FIXED_REL[op] = 5;
})();

function terminalBytes(op: number, pool: Uint8Array, rel: number, slots: SlotLayout): number {
  if (op === OP.BR) return DIRECT_BRANCH_BYTES;
  if (op === OP.BR_TABLE) return 2 + (pool[rel]! + 1) * 2;
  return fallthroughBytes(op, slots);
}

/**
 * Scan one instruction or inline RPN expression in source order. Only a
 * scanner excluding if, branches and calls may omit the exclusive block end.
 */
export function stepAnnotationCursor(
  codeBytes: Uint8Array,
  codeOff: number,
  pool: Uint8Array,
  ip: number,
  rel: number,
  enableRpn: boolean,
  blockEndPc: number | null,
  slots: SlotLayout,
): { readonly nextIp: number; readonly nextRel: number; readonly isRpn: boolean } {
  const op = codeBytes[codeOff + ip]!;
  if (isRpnHead(enableRpn, op, pool, rel)) {
    const info = peekRpnExprInfo(pool, rel);
    return { nextIp: ip + info.codeBytes, nextRel: info.nextRel, isRpn: true };
  }
  if (isLocalAccess(op)) {
    return { nextIp: ip + localCodeWidth(pool[rel]!), nextRel: rel + slots.local.bytes, isRpn: false };
  }
  if (op === OP.GLOBAL_GET || op === OP.GLOBAL_SET) {
    return { nextIp: ip + globalCodeWidth(pool[rel]!), nextRel: rel + slots.global.bytes, isRpn: false };
  }
  if (op === OP.I32_CONST) {
    const tag = pool[rel]!;
    return isShortI32(tag)
      ? { nextIp: ip + 2, nextRel: rel + 1, isRpn: false }
      : { nextIp: ip + tag, nextRel: rel + 5, isRpn: false };
  }
  const fixedRel = PLAIN_FIXED_REL[op]!;
  if (fixedRel >= 0) {
    const ipStep = PLAIN_FIXED_IP[op]!;
    return { nextIp: ip + (ipStep > 0 ? ipStep : pool[rel]!), nextRel: rel + fixedRel, isRpn: false };
  }
  const bytes = terminalBytes(op, pool, rel, slots);
  if (bytes) {
    assert.ok(blockEndPc !== null && blockEndPc > ip, "if, branch or call requires its block end");
    return { nextIp: blockEndPc, nextRel: rel + bytes, isRpn: false };
  }
  return { nextIp: ip + 1, nextRel: rel, isRpn: false };
}

/** Read raw IEEE-754 f32/f64 payload directly from ROM (zero RAM duplication). */
export function readRomF32Bits(codeBytes: Uint8Array, codeOff: number, ip: number): number {
  const p = codeOff + ip + 1;
  return (codeBytes[p]! | (codeBytes[p + 1]! << 8) | (codeBytes[p + 2]! << 16) | (codeBytes[p + 3]! << 24)) >>> 0;
}

export function readRomF64Bits(codeBytes: Uint8Array, codeOff: number, ip: number): bigint {
  const lo = BigInt(readRomF32Bits(codeBytes, codeOff, ip));
  const hi = BigInt(readRomF32Bits(codeBytes, codeOff, ip + 4));
  return BigInt.asIntN(64, (hi << 32n) | lo);
}

/** Debug-only helper: locate `(block, rel)` for an arbitrary `pc` without any Map/AnnotatedOp[]. */
export function resolveBlockAndRelForPc(
  codeBytes: Uint8Array,
  codeOff: number,
  pool: Uint8Array,
  blocks: readonly EncodedBlockRef[],
  targetPc: number,
  funcStartPc: number,
  funcEndPc: number,
  startBlockIdx: number,
  enableRpn: boolean,
  slots: SlotLayout,
): { readonly blockIdx: number; readonly rel: number } | null {
  if (targetPc < funcStartPc || targetPc >= funcEndPc) return null;
  let chosen = startBlockIdx;
  for (let i = startBlockIdx; i < blocks.length; i += 1) {
    const blk = blocks[i]!;
    if (blk.headPc < funcStartPc) continue;
    if (blk.headPc <= targetPc) chosen = i;
    else break;
  }
  let ip = blocks[chosen]!.headPc;
  let rel = blocks[chosen]!.entryRel;
  const end = blockEndPc(blocks, chosen, funcEndPc);
  while (ip < targetPc && rel <= pool.byteLength) {
    const next = stepAnnotationCursor(codeBytes, codeOff, pool, ip, rel, enableRpn, end, slots);
    if (next.nextIp <= ip) break;
    ip = next.nextIp;
    rel = next.nextRel;
  }
  return ip === targetPc ? { blockIdx: chosen, rel } : null;
}

export function isEligibleRpnOpcode(op: number, imm0: number): boolean {
  return isNumericOrSatOp(op, imm0);
}

/** Unused guard export to satisfy strict lint if needed. */
export function readLebU32At(bytes: Uint8Array, absOff: number, limit: number): number {
  return new ByteCursor(bytes, absOff, limit).readU32();
}
