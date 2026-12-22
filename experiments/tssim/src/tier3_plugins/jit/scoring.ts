import { BitSet } from "../../tier1_core/containers.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import { JIT_REF_OBSERVED, JIT_REF_UNOBSERVED } from "../../tier2_runtime/plugin.ts";
import type { FunctionBody, WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import { OP, skipImmediate } from "../../tier2_runtime/wasm/opcodes.ts";

/**
 * Static benefit scoring table (opcode_benefit_table / int4_t: -8..+7)
 * and module-wide BasicBlock candidate bitmap (aligned with jit_runtime.md {JIT_StaticBenefitScoring}).
 */
export const JIT_SCORE_THRESHOLD = 9;
export const JIT_CARD_SHIFT = 2; // FB_CONF_JIT_CARD_SHIFT = 2 (4-byte cards)

export interface JitBasicBlock {
  readonly blockIndex: number;
  readonly funcIndex: number;
  readonly headPc: number;
  readonly endPc: number; // exclusive
  readonly byteSpan: number;
  readonly score: number;
  readonly isLoopHead: boolean;
  readonly successorPc: number | null;
}

export interface ScoredFunctionBlocks {
  readonly blocks: readonly JitBasicBlock[];
  readonly candidateBitmap: BitSet;
  readonly cacheRefs: Uint8Array;
}

export function opcodeBenefitScore(opcode: number): number {
  switch (opcode) {
    case OP.I32_ADD:
    case OP.I32_SUB:
    case OP.I32_AND:
    case OP.I32_OR:
    case OP.I32_XOR:
    case OP.I32_SHL:
    case OP.I32_SHR_S:
    case OP.I32_SHR_U:
      return 7;
    case OP.I32_MUL:
    case OP.I32_CLZ:
    case OP.I32_CTZ:
    case OP.I32_CONST:
    case OP.I64_CONST:
    case OP.F32_CONST:
    case OP.F64_CONST:
    case OP.LOCAL_GET:
    case OP.LOCAL_SET:
    case OP.LOCAL_TEE:
      return 6;
    case OP.I32_ROTL:
    case OP.I32_ROTR:
    case OP.I32_REM_S:
    case OP.I32_REM_U:
      return 5;
    case OP.I32_DIV_S:
    case OP.I32_DIV_U:
    case OP.GLOBAL_GET:
    case OP.GLOBAL_SET:
    case OP.MEMORY_SIZE:
    case OP.SELECT:
    case OP.DROP:
    case OP.NOP:
      return 4;
    case OP.BLOCK:
    case OP.LOOP:
    case OP.ELSE:
    case OP.END:
      return 0;
    case OP.CALL:
    case OP.CALL_INDIRECT:
      return -1;
    case OP.MEMORY_GROW:
    case OP.PREFIX_FC:
      return -2;
    case OP.UNREACHABLE:
      return -8;
    default:
      if (opcode >= OP.I32_EQZ && opcode <= OP.I32_GE_U) return 6;
      if (opcode >= OP.I32_LOAD && opcode <= OP.I64_STORE32) return 5;
      if (opcode >= OP.I64_EQZ && opcode <= OP.F64_PROMOTE_F32) return 3;
      return 0;
  }
}

function isTerminator(opcode: number): boolean {
  return (
    opcode === OP.BR ||
    opcode === OP.BR_IF ||
    opcode === OP.BR_TABLE ||
    opcode === OP.IF ||
    opcode === OP.ELSE ||
    opcode === OP.END ||
    opcode === OP.RETURN ||
    opcode === OP.CALL ||
    opcode === OP.CALL_INDIRECT ||
    opcode === OP.UNREACHABLE
  );
}

export function buildScoredBlocks(mod: WasmModuleView, body: FunctionBody): ScoredFunctionBlocks {
  const codeBytes = mod.bytes.subarray(mod.codeSectionOffset, mod.codeSectionOffset + mod.codeSectionSize);
  const readU32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readU32(), next: c.offset };
  };
  const readI32At = (pos: number): { value: number; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI32(), next: c.offset };
  };
  const readI64At = (pos: number): { value: bigint; next: number } => {
    const c = new ByteCursor(codeBytes, pos, body.endPc);
    return { value: c.readI64(), next: c.offset };
  };

  const blocks: JitBasicBlock[] = [];
  let pc = body.startPc;
  let blockHead = pc;
  let blockScore = 0;
  let isLoopHead = false;

  const flushBlock = (endPc: number, successorPc: number | null): void => {
    if (endPc <= blockHead) return;
    blocks.push({
      blockIndex: blocks.length,
      funcIndex: body.funcIndex,
      headPc: blockHead,
      endPc,
      byteSpan: endPc - blockHead,
      score: blockScore,
      isLoopHead,
      successorPc,
    });
    blockHead = endPc;
    blockScore = 0;
    isLoopHead = false;
  };

  while (pc < body.endPc) {
    const opcode = codeBytes[pc]!;
    const nextPc = skipImmediate(codeBytes, pc + 1, opcode, readU32At, readI32At, readI64At);
    if (opcode === OP.LOOP && pc > blockHead) {
      flushBlock(pc, pc);
    }
    if (opcode === OP.LOOP) {
      isLoopHead = true;
    }
    blockScore += opcodeBenefitScore(opcode);
    pc = nextPc;
    if (isTerminator(opcode)) {
      flushBlock(pc, pc < body.endPc && opcode !== OP.RETURN && opcode !== OP.UNREACHABLE ? pc : null);
    }
  }
  if (pc > blockHead) {
    flushBlock(pc, null);
  }

  const cardCount = Math.max(1, Math.ceil(Math.max(1, body.endPc) / (1 << JIT_CARD_SHIFT)));
  const candidateBitmap = new BitSet(cardCount);
  const cacheRefs = new Uint8Array(blocks.length);
  for (const blk of blocks) {
    const card = blk.headPc >>> JIT_CARD_SHIFT;
    if (blk.score >= JIT_SCORE_THRESHOLD && blk.byteSpan >= 2 && card < cardCount) {
      candidateBitmap.set(card, true);
      cacheRefs[blk.blockIndex] = JIT_REF_OBSERVED;
    } else {
      cacheRefs[blk.blockIndex] = JIT_REF_UNOBSERVED;
    }
  }

  return { blocks, candidateBitmap, cacheRefs };
}

/**
 * Build a single module-wide 1-bit candidate bitmap indexed by `pc >>> JIT_CARD_SHIFT`
 * (zero Map/Set per jit_runtime.md {JIT_CandidateBitmap}).
 */
export function buildModuleCandidateBitmap(mod: WasmModuleView): BitSet {
  const cardCount = Math.max(1, Math.ceil(Math.max(1, mod.codeSectionSize) / (1 << JIT_CARD_SHIFT)));
  const bitmap = new BitSet(cardCount);
  for (const fn of mod.functions) {
    const scored = buildScoredBlocks(mod, fn);
    for (const blk of scored.blocks) {
      const card = blk.headPc >>> JIT_CARD_SHIFT;
      if (blk.score >= JIT_SCORE_THRESHOLD && blk.byteSpan >= 2 && card < cardCount) {
        bitmap.set(card, true);
      }
    }
  }
  return bitmap;
}
