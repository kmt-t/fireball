import { encodeU32Leb128 } from "../../tier2_runtime/wasm/leb128.ts";
import { ByteCursor } from "../../tier2_runtime/wasm/leb128.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64, skipImmediate, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import { CodeBuilder } from "./wasm32_emitter.ts";

/**
 * 1-pass RPN lazy evaluation emitter targeting wasm32 (mirrors x64_rpn_emitter.hxx).
 * - Defers constants & local reads in a bounded 24-slot abstract stack.
 * - Performs constant folding, algebraic identity simplification, self-copy elimination,
 *   dead drop elimination, and targeted local-read spilling on local.set/tee.
 * - Emits optional dynamic wasm32 instruction-count instrumentation (separate binary).
 */
export const RPN_STACK_CAP = 24;

type RpnSlot =
  | { readonly kind: "i32_imm"; readonly value: number }
  | { readonly kind: "i64_imm"; readonly value: bigint }
  | { readonly kind: "f32_imm"; readonly value: number }
  | { readonly kind: "f64_imm"; readonly value: number }
  | { readonly kind: "local"; readonly localIdx: number; readonly valType: ValType }
  | { readonly kind: "materialized"; readonly valType: ValType };

export interface RpnStats {
  foldedConstants: number;
  simplifiedIdentities: number;
  eliminatedDrops: number;
  eliminatedCopies: number;
  spilledLocals: number;
  emittedStaticInsns: number;
}

export interface RpnEmitResult {
  readonly body: number[];
  readonly extraLocalTypes: readonly ValType[];
  readonly usesMemory: boolean;
  readonly stats: RpnStats;
}

function foldI32Binop(opcode: number, a: number, b: number): number | null {
  switch (opcode) {
    case OP.I32_ADD: return (a + b) | 0;
    case OP.I32_SUB: return (a - b) | 0;
    case OP.I32_MUL: return Math.imul(a, b);
    case OP.I32_AND: return a & b;
    case OP.I32_OR: return a | b;
    case OP.I32_XOR: return a ^ b;
    case OP.I32_SHL: return a << (b & 31);
    case OP.I32_SHR_S: return a >> (b & 31);
    case OP.I32_SHR_U: return (a >>> (b & 31)) | 0;
    case OP.I32_ROTL: { const s = b & 31; return (((a >>> 0) << s) | ((a >>> 0) >>> ((32 - s) & 31))) | 0; }
    case OP.I32_ROTR: { const s = b & 31; return (((a >>> 0) >>> s) | ((a >>> 0) << ((32 - s) & 31))) | 0; }
    case OP.I32_EQ: return a === b ? 1 : 0;
    case OP.I32_NE: return a !== b ? 1 : 0;
    case OP.I32_LT_S: return a < b ? 1 : 0;
    case OP.I32_LT_U: return (a >>> 0) < (b >>> 0) ? 1 : 0;
    case OP.I32_GT_S: return a > b ? 1 : 0;
    case OP.I32_GT_U: return (a >>> 0) > (b >>> 0) ? 1 : 0;
    case OP.I32_LE_S: return a <= b ? 1 : 0;
    case OP.I32_LE_U: return (a >>> 0) <= (b >>> 0) ? 1 : 0;
    case OP.I32_GE_S: return a >= b ? 1 : 0;
    case OP.I32_GE_U: return (a >>> 0) >= (b >>> 0) ? 1 : 0;
    default: return null;
  }
}

function isI32BinopOrCmp(opcode: number): boolean {
  return (
    (opcode >= OP.I32_EQ && opcode <= OP.I32_GE_U) ||
    (opcode >= OP.I32_ADD && opcode <= OP.I32_ROTR && opcode !== OP.I32_DIV_S && opcode !== OP.I32_DIV_U && opcode !== OP.I32_REM_S && opcode !== OP.I32_REM_U)
  );
}

function isI32RightIdentity(opcode: number, imm: number): boolean {
  return (
    ((opcode === OP.I32_ADD || opcode === OP.I32_SUB || opcode === OP.I32_OR || opcode === OP.I32_XOR) && imm === 0) ||
    (opcode === OP.I32_MUL && imm === 1) ||
    (opcode === OP.I32_AND && imm === -1) ||
    ((opcode === OP.I32_SHL || opcode === OP.I32_SHR_S || opcode === OP.I32_SHR_U || opcode === OP.I32_ROTL || opcode === OP.I32_ROTR) && (imm & 31) === 0)
  );
}

function isI32LeftIdentity(opcode: number, imm: number): boolean {
  return (
    ((opcode === OP.I32_ADD || opcode === OP.I32_OR || opcode === OP.I32_XOR) && imm === 0) ||
    (opcode === OP.I32_MUL && imm === 1) ||
    (opcode === OP.I32_AND && imm === -1)
  );
}

function isPureSlot(slot: RpnSlot): boolean {
  return slot.kind !== "materialized";
}

function slotValType(slot: RpnSlot): ValType {
  switch (slot.kind) {
    case "i32_imm": return VALTYPE_I32;
    case "i64_imm": return VALTYPE_I64;
    case "f32_imm": return VALTYPE_F32;
    case "f64_imm": return VALTYPE_F64;
    case "local": return slot.valType;
    case "materialized": return slot.valType;
  }
}

function isSafeTraceOp(opcode: number): boolean {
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

class RpnCodegen {
  readonly builder = new CodeBuilder();
  readonly extraLocalTypes: ValType[] = [];
  readonly stats: RpnStats = {
    foldedConstants: 0,
    simplifiedIdentities: 0,
    eliminatedDrops: 0,
    eliminatedCopies: 0,
    spilledLocals: 0,
    emittedStaticInsns: 0,
  };
  private readonly stack: RpnSlot[] = [];
  private readonly localTypes: readonly ValType[];
  private readonly counterGlobalIndex: number;
  private readonly instrument: boolean;
  private pendingInsns = 0;

  constructor(localTypes: readonly ValType[], counterGlobalIndex: number, instrument: boolean) {
    this.localTypes = localTypes;
    this.counterGlobalIndex = counterGlobalIndex;
    this.instrument = instrument;
  }

  private emitInsn(): void {
    this.stats.emittedStaticInsns += 1;
    this.pendingInsns += 1;
  }

  flushCounter(): void {
    if (this.instrument && this.pendingInsns > 0) {
      this.builder
        .globalGet(this.counterGlobalIndex)
        .i64Const(BigInt(this.pendingInsns))
        .op(OP.I64_ADD)
        .globalSet(this.counterGlobalIndex);
      this.pendingInsns = 0;
    }
  }

  private allocTempLocal(valType: ValType): number {
    const idx = this.localTypes.length + this.extraLocalTypes.length;
    this.extraLocalTypes.push(valType);
    return idx;
  }

  private materializeSlot(slot: RpnSlot): void {
    switch (slot.kind) {
      case "i32_imm":
        this.builder.i32Const(slot.value);
        this.emitInsn();
        break;
      case "i64_imm":
        this.builder.i64Const(slot.value);
        this.emitInsn();
        break;
      case "f32_imm":
        this.builder.f32Const(slot.value);
        this.emitInsn();
        break;
      case "f64_imm":
        this.builder.f64Const(slot.value);
        this.emitInsn();
        break;
      case "local":
        this.builder.localGet(slot.localIdx);
        this.emitInsn();
        break;
      case "materialized":
        break;
    }
  }

  private materializeFrom(startIdx: number): void {
    for (let i = startIdx; i < this.stack.length; i += 1) {
      const s = this.stack[i]!;
      if (s.kind !== "materialized") {
        this.materializeSlot(s);
        this.stack[i] = { kind: "materialized", valType: slotValType(s) };
      }
    }
  }

  flush(): void {
    this.materializeFrom(0);
  }

  pushSlot(slot: RpnSlot): void {
    if (this.stack.length >= RPN_STACK_CAP) {
      this.flush();
    }
    this.stack.push(slot);
  }

  tryDrop(): boolean {
    const top = this.stack.pop();
    if (!top) return false;
    if (isPureSlot(top)) {
      this.stats.eliminatedDrops += 1;
      return true;
    }
    this.builder.op(OP.DROP);
    this.emitInsn();
    return true;
  }

  /**
   * Before overwriting localIdx, materialize only deferred stack entries referencing it
   * (preserves exact evaluation order via a spill temp local when deeper slots are already live).
   */
  spillLocalReads(localIdx: number): void {
    const hasDeferredRead = this.stack.some((s) => s.kind === "local" && s.localIdx === localIdx);
    if (!hasDeferredRead) return;
    // If any live slot is already materialized on the WASM operand stack, save into a temp local;
    // otherwise materialize in place safely.
    const anyMaterialized = this.stack.some((s) => s.kind === "materialized");
    if (anyMaterialized) {
      const vt = this.localTypes[localIdx] ?? VALTYPE_I32;
      const tmp = this.allocTempLocal(vt);
      this.builder.localGet(localIdx).localSet(tmp);
      this.emitInsn();
      this.emitInsn();
      for (let i = 0; i < this.stack.length; i += 1) {
        const s = this.stack[i]!;
        if (s.kind === "local" && s.localIdx === localIdx) {
          this.stack[i] = { kind: "local", localIdx: tmp, valType: s.valType };
          this.stats.spilledLocals += 1;
        }
      }
    } else {
      for (let i = 0; i < this.stack.length; i += 1) {
        const s = this.stack[i]!;
        if (s.kind === "local" && s.localIdx === localIdx) {
          this.stats.spilledLocals += 1;
        }
      }
      this.flush();
    }
  }

  emitLocalSet(localIdx: number, isTee: boolean): void {
    const top = this.stack.pop();
    if (!top) {
      this.builder.op(isTee ? OP.LOCAL_TEE : OP.LOCAL_SET).raw(encodeU32Leb128(localIdx));
      this.emitInsn();
      return;
    }
    if (!isTee && top.kind === "local" && top.localIdx === localIdx) {
      // Self-copy (local.get k; local.set k) is dead.
      this.stats.eliminatedCopies += 1;
      return;
    }
    this.spillLocalReads(localIdx);
    if (top.kind !== "materialized") {
      // Ensure any deferred values BELOW top are flushed before emitting top -> local.set.
      this.flush();
      this.materializeSlot(top);
    }
    this.builder.op(isTee ? OP.LOCAL_TEE : OP.LOCAL_SET).raw(encodeU32Leb128(localIdx));
    this.emitInsn();
    if (isTee) {
      this.stack.push({ kind: "materialized", valType: slotValType(top) });
    }
  }

  emitI32Eqz(): void {
    const top = this.stack[this.stack.length - 1];
    if (top && top.kind === "i32_imm") {
      this.stack.pop();
      this.stack.push({ kind: "i32_imm", value: top.value === 0 ? 1 : 0 });
      this.stats.foldedConstants += 1;
      return;
    }
    this.flush();
    this.builder.op(OP.I32_EQZ);
    this.emitInsn();
    if (this.stack.length > 0) this.stack[this.stack.length - 1] = { kind: "materialized", valType: VALTYPE_I32 };
  }

  emitI32BinopOrCmp(opcode: number): void {
    if (this.stack.length >= 2) {
      const rhs = this.stack[this.stack.length - 1]!;
      const lhs = this.stack[this.stack.length - 2]!;
      if (lhs.kind === "i32_imm" && rhs.kind === "i32_imm") {
        const folded = foldI32Binop(opcode, lhs.value, rhs.value);
        if (folded !== null) {
          this.stack.pop();
          this.stack.pop();
          this.stack.push({ kind: "i32_imm", value: folded });
          this.stats.foldedConstants += 1;
          return;
        }
      }
      if (rhs.kind === "i32_imm" && isI32RightIdentity(opcode, rhs.value)) {
        this.stack.pop();
        this.stats.simplifiedIdentities += 1;
        return;
      }
      if (lhs.kind === "i32_imm" && isI32LeftIdentity(opcode, lhs.value)) {
        this.stack.splice(this.stack.length - 2, 1);
        this.stats.simplifiedIdentities += 1;
        return;
      }
      // Pure zero absorb: (pure * 0) or (pure & 0) -> 0
      if (rhs.kind === "i32_imm" && rhs.value === 0 && isPureSlot(lhs) && (opcode === OP.I32_MUL || opcode === OP.I32_AND)) {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: 0 });
        this.stats.foldedConstants += 1;
        return;
      }
      if (lhs.kind === "i32_imm" && lhs.value === 0 && isPureSlot(rhs) && (opcode === OP.I32_MUL || opcode === OP.I32_AND)) {
        this.stack.pop();
        this.stack.pop();
        this.stack.push({ kind: "i32_imm", value: 0 });
        this.stats.foldedConstants += 1;
        return;
      }
    }
    this.flush();
    this.builder.op(opcode);
    this.emitInsn();
    if (this.stack.length >= 2) {
      this.stack.pop();
      this.stack[this.stack.length - 1] = { kind: "materialized", valType: VALTYPE_I32 };
    }
  }

  emitRawWithStack(rawBytes: Uint8Array, popCount: number, pushType: ValType | null): void {
    this.flush();
    this.builder.raw(rawBytes);
    this.emitInsn();
    for (let i = 0; i < popCount && this.stack.length > 0; i += 1) this.stack.pop();
    if (pushType !== null) this.stack.push({ kind: "materialized", valType: pushType });
  }

  emitBarrierRaw(rawBytes: Uint8Array, countAsInsn: boolean): void {
    this.flush();
    if (countAsInsn) this.emitInsn();
    this.flushCounter();
    this.builder.raw(rawBytes);
  }
}

function stackEffectForRaw(opcode: number): { pop: number; push: ValType | null } {
  if (opcode >= OP.I32_LOAD && opcode <= OP.I32_LOAD16_U) return { pop: 1, push: VALTYPE_I32 };
  if (opcode >= OP.I64_LOAD && opcode <= OP.I64_LOAD32_U) return { pop: 1, push: VALTYPE_I64 };
  if (opcode === OP.F32_LOAD) return { pop: 1, push: VALTYPE_F32 };
  if (opcode === OP.F64_LOAD) return { pop: 1, push: VALTYPE_F64 };
  if (opcode >= OP.I32_STORE && opcode <= OP.I64_STORE32) return { pop: 2, push: null };
  if (opcode === OP.SELECT) return { pop: 3, push: VALTYPE_I32 };
  if (opcode === OP.MEMORY_SIZE) return { pop: 0, push: VALTYPE_I32 };
  if (opcode === OP.MEMORY_GROW) return { pop: 1, push: VALTYPE_I32 };
  if (opcode >= OP.I64_EQZ && opcode <= OP.F64_GE) return { pop: opcode === OP.I64_EQZ ? 1 : 2, push: VALTYPE_I32 };
  if (opcode >= OP.I32_CLZ && opcode <= OP.I32_POPCNT) return { pop: 1, push: VALTYPE_I32 };
  if (opcode >= OP.I32_DIV_S && opcode <= OP.I32_REM_U) return { pop: 2, push: VALTYPE_I32 };
  if (opcode >= OP.I64_ADD && opcode <= OP.I64_SHR_U) return { pop: 2, push: VALTYPE_I64 };
  if (opcode >= OP.F32_ADD && opcode <= OP.F32_DIV) return { pop: 2, push: VALTYPE_F32 };
  if (opcode >= OP.F64_ADD && opcode <= OP.F64_DIV) return { pop: 2, push: VALTYPE_F64 };
  if (opcode === OP.I32_WRAP_I64) return { pop: 1, push: VALTYPE_I32 };
  if (opcode === OP.I64_EXTEND_I32_S || opcode === OP.I64_EXTEND_I32_U) return { pop: 1, push: VALTYPE_I64 };
  if (opcode === OP.F32_CONVERT_I32_S || opcode === OP.F32_CONVERT_I32_U || opcode === OP.F32_DEMOTE_F64) return { pop: 1, push: VALTYPE_F32 };
  if (opcode === OP.F64_CONVERT_I32_S || opcode === OP.F64_CONVERT_I32_U || opcode === OP.F64_PROMOTE_F32) return { pop: 1, push: VALTYPE_F64 };
  return { pop: 0, push: null };
}

export function emitRpnTrace(
  codeBytes: Uint8Array,
  startPc: number,
  endPc: number,
  localTypes: readonly ValType[],
  maxTraceInstructions: number,
  counterGlobalIndex: number,
  instrument: boolean,
): RpnEmitResult | null {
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

  const cg = new RpnCodegen(localTypes, counterGlobalIndex, instrument);
  let depth = 0;
  let count = 0;
  let usesMemory = false;
  let pc = startPc;

  while (pc <= endPc) {
    const opcode = codeBytes[pc]!;
    if (!isSafeTraceOp(opcode)) return null;
    const immStart = pc + 1;
    const nextPc = skipImmediate(codeBytes, immStart, opcode, readU32At, readI32At, readI64At);
    count += 1;
    if (count > maxTraceInstructions) return null;

    if ((opcode >= OP.I32_LOAD && opcode <= OP.MEMORY_GROW) || opcode === OP.PREFIX_FC) {
      usesMemory = true;
    }

    switch (opcode) {
      case OP.NOP:
        // 0-byte emission (matches jit_compiler.md)
        break;
      case OP.I32_CONST:
        cg.pushSlot({ kind: "i32_imm", value: readI32At(immStart).value });
        break;
      case OP.I64_CONST:
        cg.pushSlot({ kind: "i64_imm", value: readI64At(immStart).value });
        break;
      case OP.F32_CONST: {
        const c = new ByteCursor(codeBytes, immStart, endPc + 1);
        cg.pushSlot({ kind: "f32_imm", value: c.readF32() });
        break;
      }
      case OP.F64_CONST: {
        const c = new ByteCursor(codeBytes, immStart, endPc + 1);
        cg.pushSlot({ kind: "f64_imm", value: c.readF64() });
        break;
      }
      case OP.LOCAL_GET: {
        const idx = readU32At(immStart).value;
        cg.pushSlot({ kind: "local", localIdx: idx, valType: localTypes[idx] ?? VALTYPE_I32 });
        break;
      }
      case OP.LOCAL_SET:
        cg.emitLocalSet(readU32At(immStart).value, false);
        break;
      case OP.LOCAL_TEE:
        cg.emitLocalSet(readU32At(immStart).value, true);
        break;
      case OP.DROP:
        if (!cg.tryDrop()) {
          cg.emitRawWithStack(codeBytes.subarray(pc, nextPc), 1, null);
        }
        break;
      case OP.I32_EQZ:
        cg.emitI32Eqz();
        break;
      case OP.BLOCK:
      case OP.LOOP:
      case OP.IF:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), opcode === OP.IF);
        depth += 1;
        break;
      case OP.ELSE:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), false);
        break;
      case OP.END:
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), false);
        depth -= 1;
        break;
      case OP.BR:
      case OP.BR_IF: {
        const target = readU32At(immStart).value;
        if (target >= depth) return null; // escaping branch
        cg.emitBarrierRaw(codeBytes.subarray(pc, nextPc), true);
        break;
      }
      default:
        if (isI32BinopOrCmp(opcode)) {
          cg.emitI32BinopOrCmp(opcode);
        } else {
          const eff = stackEffectForRaw(opcode);
          cg.emitRawWithStack(codeBytes.subarray(pc, nextPc), eff.pop, eff.push);
        }
        break;
    }
    pc = nextPc;
  }

  cg.flush();
  cg.flushCounter();
  return {
    body: cg.builder.bytes,
    extraLocalTypes: cg.extraLocalTypes,
    usesMemory,
    stats: cg.stats,
  };
}
