import { NUMERIC_STACK_EFFECT, OP } from "./opcodes.ts";

/** Relative word counts along one path, before its exit operation. */
export interface StackEffect {
  readonly required: number;
  readonly delta: number;
  readonly peak: number;
}

// A single accumulator per scan. Consume the old delta before updating it.
export class WordSummary implements StackEffect {
  required = 0;
  delta = 0;
  peak = 0;

  append(required: number, delta: number, peak: number): void {
    this.required = Math.max(this.required, required - this.delta);
    this.peak = Math.max(this.peak, this.delta + peak);
    this.delta += delta;
  }

  op(pop: number, push: number): void {
    this.append(pop, push - pop, Math.max(0, push - pop));
  }
}

export function loadWords(op: number): 1 | 2 {
  return op === OP.I64_LOAD || op === OP.F64_LOAD ||
    (op >= OP.I64_LOAD8_S && op <= OP.I64_LOAD32_U) ? 2 : 1;
}

export function storeValWords(op: number): 1 | 2 {
  return op === OP.I64_STORE || op === OP.F64_STORE ||
    (op >= OP.I64_STORE8 && op <= OP.I64_STORE32) ? 2 : 1;
}

export function saturationWords(sub: number): number {
  return ((sub & 2 ? 2 : 1) << 4) | (sub >= 4 ? 2 : 1);
}

// The operand is a subopcode for FC, a word width for slots, drop and select.
export function appendWordOp(s: WordSummary, op: number, operand = 0): boolean {
  if (op >= OP.I32_LOAD && op <= OP.I64_STORE32) {
    if (op < OP.I32_STORE) s.op(1, loadWords(op));
    else s.op(1 + storeValWords(op), 0);
  } else if (op === OP.PREFIX_FC && operand >= 8) {
    s.op(3, 0);
  } else {
    const packed = op === OP.PREFIX_FC ? saturationWords(operand) : NUMERIC_STACK_EFFECT[op]!;
    if (packed === 0xff) return appendSimpleOp(s, op, operand);
    s.op(packed >>> 4, packed & 15);
  }
  return true;
}

function appendSimpleOp(s: WordSummary, op: number, width: number): boolean {
  switch (op) {
    case OP.NOP: break;
    case OP.I32_CONST: case OP.F32_CONST: case OP.MEMORY_SIZE: s.op(0, 1); break;
    case OP.I64_CONST: case OP.F64_CONST: s.op(0, 2); break;
    case OP.MEMORY_GROW: s.op(1, 1); break;
    case OP.LOCAL_GET: case OP.GLOBAL_GET: s.op(0, width); break;
    case OP.DROP: case OP.LOCAL_SET: case OP.GLOBAL_SET: s.op(width, 0); break;
    case OP.LOCAL_TEE: s.op(width, width); break;
    case OP.SELECT: s.op(2 * width + 1, width); break;
    default: return false;
  }
  return true;
}
