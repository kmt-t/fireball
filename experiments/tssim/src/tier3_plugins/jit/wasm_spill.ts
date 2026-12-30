// The generated Wasm epilogue needs a typed local for each live result.
// Follow the emitter's cursor only for exits that actually spill values.
import { slotIndex, type SlotLayout } from "../../tier2_runtime/wasm/annotation_codec.ts";
import { isMac } from "../../tier2_runtime/wasm/mac.ts";
import type { FunctionBody } from "../../tier2_runtime/wasm/module.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { loadWords } from "../../tier2_runtime/wasm/stack_effect.ts";
import {
  isRpnRawMemCode, numericArity, readRpnU16, rpnElementCode, RPN_BINOP_BASE,
  RPN_END_STACK, RPN_END_TEE, RPN_FC_SAT_OP, RPN_NUMERIC_OP, RPN_PUSH_F32, RPN_PUSH_F64,
  RPN_PUSH_I32, RPN_PUSH_I64, RPN_PUSH_I64_S8, RPN_PUSH_I8, RPN_PUSH_L16, RPN_PUSH_L8,
  RPN_PUSH_W2_L16, RPN_PUSH_W2_L8, RPN_SPEC_BASE, RPN_SPEC_FORMS, RPN_UNOP_BASE,
} from "../../tier2_runtime/wasm/rpn_annotations.ts";

function numericResult(op: number): ValType {
  if (op <= OP.I32_ROTR) return VALTYPE_I32;
  if (op <= OP.I64_ROTR) return VALTYPE_I64;
  if (op <= OP.F32_COPYSIGN) return VALTYPE_F32;
  if (op <= OP.F64_COPYSIGN) return VALTYPE_F64;
  if (op <= OP.I32_TRUNC_F64_U) return VALTYPE_I32;
  if (op <= OP.I64_TRUNC_F64_U) return VALTYPE_I64;
  if (op <= OP.F32_DEMOTE_F64) return VALTYPE_F32;
  if (op <= OP.F64_PROMOTE_F32) return VALTYPE_F64;
  if (op <= OP.F64_REINTERPRET_I64) return VALTYPE_I32 - (op - OP.I32_REINTERPRET_F32) as ValType;
  return op <= OP.I32_EXTEND16_S ? VALTYPE_I32 : VALTYPE_I64;
}

export class WasmSpill {
  private readonly stack: ValType[];
  private readonly slots: SlotLayout;
  private readonly body: FunctionBody;
  private readonly locals: Int16Array;
  private readonly globals: readonly ValType[];

  constructor(stack: ValType[], slots: SlotLayout, body: FunctionBody, locals: Int16Array, globals: readonly ValType[]) {
    this.stack = stack;
    this.slots = slots;
    this.body = body;
    this.locals = locals;
    this.globals = globals;
  }

  private local(offset: number): void {
    this.stack.push(this.body.localTypes[this.locals[offset]!]!);
  }

  private apply(op: number, sub = 0): void {
    const s = this.stack;
    if (op === OP.PREFIX_FC) {
      if (sub >= 8) s.length -= 3;
      else s[s.length - 1] = sub < 4 ? VALTYPE_I32 : VALTYPE_I64;
    } else if (op >= OP.I32_EQZ) {
      s.length -= numericArity(op);
      s.push(numericResult(op));
    } else if (op >= OP.I32_LOAD && op <= OP.I64_STORE32) {
      if (op >= OP.I32_STORE) s.length -= 2;
      else s[s.length - 1] = op === OP.F32_LOAD ? VALTYPE_F32 : op === OP.F64_LOAD ? VALTYPE_F64 :
        loadWords(op) === 2 ? VALTYPE_I64 : VALTYPE_I32;
    } else this.transfer(op);
  }

  private transfer(op: number): void {
    switch (op) {
      case OP.SELECT: this.stack.length -= 2; break;
      case OP.DROP: case OP.LOCAL_SET: case OP.GLOBAL_SET: this.stack.pop(); break;
      case OP.MEMORY_SIZE: case OP.I32_CONST: this.stack.push(VALTYPE_I32); break;
      case OP.I64_CONST: this.stack.push(VALTYPE_I64); break;
      case OP.F32_CONST: this.stack.push(VALTYPE_F32); break;
      case OP.F64_CONST: this.stack.push(VALTYPE_F64); break;
      // nop, local.tee and memory.grow preserve the type sequence.
    }
  }

  plain(op: number, rel: number): void {
    const pool = this.body.annotationPool;
    if (op === OP.LOCAL_GET) this.local(slotIndex(pool, rel, this.slots.local));
    else if (op === OP.GLOBAL_GET) this.stack.push(this.globals[slotIndex(pool, rel, this.slots.global)]!);
    else this.apply(op, op === OP.PREFIX_FC ? pool[rel + 1]! : 0);
  }

  rpn(raw: number, cur: number): void {
    if (isMac(raw)) return;
    const p = this.body.annotationPool;
    const code = rpnElementCode(raw);
    if (isRpnRawMemCode(raw) || code === RPN_NUMERIC_OP) this.apply(p[cur]!);
    else if (code === RPN_FC_SAT_OP) this.apply(OP.PREFIX_FC, p[cur]!);
    else if (code >= RPN_SPEC_BASE && code < RPN_PUSH_L8) {
      const form = RPN_SPEC_FORMS[code - RPN_SPEC_BASE]!;
      this.stack.length -= Number(form.lhs === "T") + Number(form.rhs === "T");
      if (form.dst !== "L") this.stack.push(VALTYPE_I32);
    } else if (code >= RPN_BINOP_BASE && code < RPN_SPEC_BASE) {
      if (code < RPN_UNOP_BASE) this.stack.pop();
    } else this.rpnTransfer(code, p, cur);
  }

  private rpnTransfer(code: number, p: Uint8Array, cur: number): void {
    switch (code) {
      case RPN_END_STACK: case RPN_END_TEE: break;
      case RPN_PUSH_L8: case RPN_PUSH_W2_L8: this.local(p[cur]!); break;
      case RPN_PUSH_L16: case RPN_PUSH_W2_L16: this.local(readRpnU16(p, cur)); break;
      case RPN_PUSH_I8: case RPN_PUSH_I32: this.stack.push(VALTYPE_I32); break;
      case RPN_PUSH_I64: case RPN_PUSH_I64_S8: this.stack.push(VALTYPE_I64); break;
      case RPN_PUSH_F32: this.stack.push(VALTYPE_F32); break;
      case RPN_PUSH_F64: this.stack.push(VALTYPE_F64); break;
      default: this.stack.pop(); // END_L* consumes its destination value
    }
  }
}
