import assert from "node:assert/strict";
import { F32_FMA, I32_MAC, isMac, macType } from "../../tier2_runtime/wasm/mac.ts";
import { OP, VALTYPE_F32, VALTYPE_F64, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";
import {
  isRpnRawMemCode, rpnElementCode, RPN_BINOP_BASE, RPN_BINOP_OPCODES,
  RPN_END_STACK, RPN_FC_SAT_OP, RPN_NUMERIC_OP, RPN_PUSH_F32, RPN_PUSH_F64,
  RPN_PUSH_I32, RPN_PUSH_I64, RPN_PUSH_I64_S8, RPN_PUSH_I8, RPN_PUSH_L8,
  RPN_SPEC_BASE, RPN_SPEC_FORMS, RPN_UNOP_BASE, RPN_UNOP_OPCODES,
} from "../../tier2_runtime/wasm/rpn_annotations.ts";
import { API_SLOT_NUMERIC_TRAP, POOL_F32_CAP, POOL_F64_CAP, POOL_I32_CAP, POOL_I64_CAP } from "./jit_cache.ts";

export const API_RECORD_BYTES = 4;
export const MAX_COMPILE_POOL_BYTES = 64;
export const MAX_API_RECORDS_PER_TRACE = Math.floor(MAX_COMPILE_POOL_BYTES / API_RECORD_BYTES);

export interface ResourceBound {
  readonly operations: number;
  readonly bodyBytes: number;
  readonly relocations: number;
  readonly poolBytes: number;
}

type RelocationCost = Pick<ResourceBound, "operations" | "relocations">;

function quantity(n: number): bigint {
  assert.ok(Number.isSafeInteger(n) && n >= 0, "Invalid workspace dimension");
  return BigInt(n);
}

/** Configuration-time calculation. Scale before dividing so that a fused
 * lowering pays for all of its operations. Fixed exits occur once per trace. */
export function compilerWorkspace(
  cfg: { maxTraceInstructions: number; jitMaxBodyBytes: number },
  forms: Iterable<RelocationCost>, fixed: number, stride: number, aux: number, stack: number,
) {
  const k = quantity(cfg.maxTraceInstructions);
  let variable = 0n;
  for (const form of forms) {
    const ops = quantity(form.operations);
    const records = quantity(form.relocations);
    assert.ok(ops > 0n || records === 0n, "Zero-cost form requires deferred relocation");
    const bound = ops === 0n ? 0n : k * records / ops;
    if (bound > variable) variable = bound;
  }
  const capacity = quantity(fixed) + variable;
  assert.ok(capacity === 0n || stride > 0, "Missing relocation record size");
  const bytes = quantity(cfg.jitMaxBodyBytes) + capacity * quantity(stride) + quantity(aux) + quantity(stack);
  assert.ok(bytes <= BigInt(Number.MAX_SAFE_INTEGER), "Workspace overflow");
  return { relocationCapacity: Number(capacity), workspaceBytes: Number(bytes) };
}

// Wasm patches immediates in place as it streams: no deferred relocation records.
function cost(bodyBytes: number, operations = 1, api = false): ResourceBound {
  return { operations, bodyBytes, relocations: 0, poolBytes: api ? API_RECORD_BYTES : 0 };
}

// Generated local/global indices include at most five scratch locals or nine
// control/API globals. Original LEBs copied verbatim are charged separately.
const indexed = 1 + (POOL_I32_CAP + POOL_I64_CAP + POOL_F32_CAP + POOL_F64_CAP + 9 <= 128 ? 1 : 5);
const i32 = 1 + 5;
const i64 = 1 + 10;
const counter = 2 * indexed + i64 + 1;
const none = cost(0, 0);
const slot = cost(indexed);
const literal = cost(i32);
const wideLiteral = cost(i64);
const f32 = cost(5), f64 = cost(9), saturation = cost(2);
const canonicalSum = (wide: boolean) => 3 * indexed + (wide ? 9 : 5) + 2;

// Independent of the guest. Reserve both paths of guards, including abort.
// Each API record additionally incurs a function-specific local sync.
export function wasmCosts(stencils: readonly ({ bytes: Uint8Array } | null)[], apiStencilBytes: number,
  apiSlot: (op: number) => number | null) {
  const abort = 2 * i32 + indexed + 4;
  const api = 3 * indexed + i32 + apiStencilBytes + 3 + abort;
  // Longest numeric trap path packs i64 div/rem via six indexed accesses,
  // three conversions/shifts and i64.const 32. Other API paths need at most a cast.
  const packNumeric = 6 * indexed + 3 + 2;
  // Reserve both fast and slow memory paths. Include a maximal raw memarg
  // for plain and RPN accesses; bulk operations add their actual raw width.
  const guardedMemory = 9 * indexed + 11 + (1 + 8 + 2 + 1 + 1) + 6 + 1;
  const bulk = 6 * indexed + 2 * (2 * indexed + 10) + 1 + 4;
  const table = stencils.map((stencil, op) => {
    if (op === OP.NOP) return none;
    if (op >= OP.I32_LOAD && op <= OP.I64_STORE32) return cost(guardedMemory + api, 1, true);
    const slot = apiSlot(op);
    if (slot !== null) return cost(api + (slot === API_SLOT_NUMERIC_TRAP ? packNumeric : 1), 1, true);
    if (op === OP.F32_ADD || op === OP.F64_ADD) return cost(1 + canonicalSum(op === OP.F64_ADD));
    return cost(stencil?.bytes.length ?? 1);
  });
  const spec = RPN_SPEC_FORMS.map(form => {
    const locals = Number(form.lhs === "L") + Number(form.rhs === "L") + Number(form.dst === "L");
    const constants = Number(form.lhs === "I") + Number(form.rhs === "I");
    return cost(locals * indexed + constants * i32 + 1, locals + constants + 1);
  });
  const fma = cost(api + 9 * indexed + 10, 6, true);
  const mac = cost(4 * indexed + 2, 6);
  const floatMac = cost(mac.bodyBytes + canonicalSum(false), 6);
  const doubleMac = cost(mac.bodyBytes + canonicalSum(true), 6);
  const variants = { fma, mac, floatMac, doubleMac,
    bulk: cost(api + bulk, 1, true), backedge: cost(api + 6 + 3, 1, true) };
  const workspace = (cfg: { maxTraceInstructions: number; jitMaxBodyBytes: number }, aux: number, stack: number) =>
    compilerWorkspace(cfg, [...table, ...spec, ...Object.values(variants),
      none, slot, literal, wideLiteral, f32, f64, saturation], 0, 0, aux, stack);
  return { table, spec, ...variants, workspace };
}

type Catalog = ReturnType<typeof wasmCosts>;

function rpnCost(c: Catalog, raw: number, arg: number): ResourceBound {
  if (isMac(raw)) {
    if (raw >= F32_FMA) return c.fma;
    if ((raw & ~1) === I32_MAC) return c.mac;
    return macType(raw) === VALTYPE_F64 ? c.doubleMac : c.floatMac;
  }
  const code = rpnElementCode(raw);
  if (isRpnRawMemCode(raw) || code === RPN_NUMERIC_OP) return c.table[arg]!;
  if (code >= RPN_SPEC_BASE && code < RPN_PUSH_L8) return c.spec[code - RPN_SPEC_BASE]!;
  if (code >= RPN_UNOP_BASE && code < RPN_SPEC_BASE) return c.table[RPN_UNOP_OPCODES[code - RPN_UNOP_BASE]!]!;
  if (code >= RPN_BINOP_BASE && code < RPN_UNOP_BASE) return c.table[RPN_BINOP_OPCODES[code - RPN_BINOP_BASE]!]!;
  return transferCost(code);
}

function transferCost(code: number): ResourceBound {
  switch (code) {
    case RPN_END_STACK: return none;
    case RPN_FC_SAT_OP: return saturation;
    case RPN_PUSH_I8: case RPN_PUSH_I32: return literal;
    case RPN_PUSH_I64_S8: case RPN_PUSH_I64: return wideLiteral;
    case RPN_PUSH_F32: return f32;
    case RPN_PUSH_F64: return f64;
    default: return slot; // local get/set/tee
  }
}

export class TraceBudget implements ResourceBound {
  operations = 0;
  bodyBytes = 0;
  relocations = 0;
  poolBytes = 0;
  private readonly sync: number;
  private readonly catalog: Catalog;

  constructor(catalog: Catalog, locals: readonly ValType[]) {
    this.catalog = catalog;
    this.sync = locals.reduce((n, vt) => n + 2 * indexed + Number(vt === VALTYPE_F32 || vt === VALTYPE_F64), 0);
  }

  private add(c: ResourceBound, bytes = c.bodyBytes): void {
    this.operations += c.operations;
    this.bodyBytes += bytes + (c.poolBytes ? this.sync : 0);
    this.relocations += c.relocations;
    this.poolBytes += c.poolBytes;
  }

  plain(op: number, width: number, sub: number): void {
    if (op === OP.NOP) return;
    if (op === OP.PREFIX_FC && sub >= 8) {
      this.add(this.catalog.bulk, this.catalog.bulk.bodyBytes + width);
      return;
    }
    const c = this.catalog.table[op]!;
    // A plain memarg has at most two u32 LEBs plus its opcode (11 B).
    this.add(c, Math.max(c.bodyBytes, width));
  }

  branch(backedge: boolean, width: number): void {
    if (backedge) this.add(this.catalog.backedge);
    else this.add(this.catalog.table[OP.BR]!, width);
  }

  readonly element = (raw: number, arg: number): void => {
    this.add(rpnCost(this.catalog, raw, arg));
  };

  // Each nonempty counter flush consumes at least one pending operation.
  bytes(instrument: boolean): number {
    return this.bodyBytes + (instrument ? counter * this.operations : 0);
  }
}
