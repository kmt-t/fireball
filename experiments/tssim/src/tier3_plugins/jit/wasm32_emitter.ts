import { encodeI32Leb128, encodeI64Leb128, encodeU32Leb128 } from "../../tier2_runtime/wasm/leb128.ts";
import { FC_SUBOP, OP, type ValType } from "../../tier2_runtime/wasm/opcodes.ts";

/**
 * Compact WebAssembly 1.0 (+0xFC subset) binary emitter used by both the
 * wasm32 JIT compiler and deterministic unit/scenario tests.
 */
export function encodeString(s: string): number[] {
  const utf8 = new TextEncoder().encode(s);
  return [...encodeU32Leb128(utf8.length), ...utf8];
}

export function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeU32Leb128(payload.length), ...payload];
}

export function encodeVec(items: number[][]): number[] {
  const out = encodeU32Leb128(items.length);
  for (const item of items) out.push(...item);
  return out;
}

export class CodeBuilder {
  readonly bytes: number[] = [];

  op(opcode: number): this {
    this.bytes.push(opcode);
    return this;
  }
  raw(bytes: ArrayLike<number>): this {
    for (let i = 0; i < bytes.length; i += 1) {
      this.bytes.push(bytes[i]!);
    }
    return this;
  }
  u32(v: number): this {
    this.bytes.push(...encodeU32Leb128(v));
    return this;
  }
  i32Const(v: number): this {
    this.bytes.push(OP.I32_CONST, ...encodeI32Leb128(v));
    return this;
  }
  i64Const(v: bigint): this {
    this.bytes.push(OP.I64_CONST, ...encodeI64Leb128(v));
    return this;
  }
  f32Const(v: number): this {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v, true);
    this.bytes.push(OP.F32_CONST, ...new Uint8Array(buf));
    return this;
  }
  f64Const(v: number): this {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, true);
    this.bytes.push(OP.F64_CONST, ...new Uint8Array(buf));
    return this;
  }
  block(blockType = 0x40): this {
    this.bytes.push(OP.BLOCK, blockType);
    return this;
  }
  loop(blockType = 0x40): this {
    this.bytes.push(OP.LOOP, blockType);
    return this;
  }
  if_(blockType = 0x40): this {
    this.bytes.push(OP.IF, blockType);
    return this;
  }
  else_(): this {
    this.bytes.push(OP.ELSE);
    return this;
  }
  end(): this {
    this.bytes.push(OP.END);
    return this;
  }
  br(depth: number): this {
    this.bytes.push(OP.BR, ...encodeU32Leb128(depth));
    return this;
  }
  brIf(depth: number): this {
    this.bytes.push(OP.BR_IF, ...encodeU32Leb128(depth));
    return this;
  }
  call(funcIndex: number): this {
    this.bytes.push(OP.CALL, ...encodeU32Leb128(funcIndex));
    return this;
  }
  callIndirect(typeIndex: number): this {
    this.bytes.push(OP.CALL_INDIRECT, ...encodeU32Leb128(typeIndex), 0x00);
    return this;
  }
  localGet(idx: number): this {
    this.bytes.push(OP.LOCAL_GET, ...encodeU32Leb128(idx));
    return this;
  }
  localSet(idx: number): this {
    this.bytes.push(OP.LOCAL_SET, ...encodeU32Leb128(idx));
    return this;
  }
  localTee(idx: number): this {
    this.bytes.push(OP.LOCAL_TEE, ...encodeU32Leb128(idx));
    return this;
  }
  globalGet(idx: number): this {
    this.bytes.push(OP.GLOBAL_GET, ...encodeU32Leb128(idx));
    return this;
  }
  globalSet(idx: number): this {
    this.bytes.push(OP.GLOBAL_SET, ...encodeU32Leb128(idx));
    return this;
  }
  i32Load(offset = 0, align = 2): this {
    this.bytes.push(OP.I32_LOAD, ...encodeU32Leb128(align), ...encodeU32Leb128(offset));
    return this;
  }
  i32Store(offset = 0, align = 2): this {
    this.bytes.push(OP.I32_STORE, ...encodeU32Leb128(align), ...encodeU32Leb128(offset));
    return this;
  }
  memoryCopy(): this {
    this.bytes.push(OP.PREFIX_FC, ...encodeU32Leb128(FC_SUBOP.MEMORY_COPY), 0x00, 0x00);
    return this;
  }
  memoryFill(): this {
    this.bytes.push(OP.PREFIX_FC, ...encodeU32Leb128(FC_SUBOP.MEMORY_FILL), 0x00);
    return this;
  }
  truncSatF32S(): this {
    this.bytes.push(OP.PREFIX_FC, ...encodeU32Leb128(FC_SUBOP.I32_TRUNC_SAT_F32_S));
    return this;
  }
}

export interface ModuleFuncType {
  readonly params: readonly ValType[];
  readonly results: readonly ValType[];
}

export interface ModuleImport {
  readonly module: string;
  readonly name: string;
  readonly kind: "func" | "memory";
  readonly typeIndex?: number;
  readonly initialPages?: number;
  readonly maxPages?: number;
}

export interface ModuleGlobal {
  readonly valType: ValType;
  readonly mutable: boolean;
  readonly initValue: number | bigint;
  readonly exportName?: string;
}

export interface ModuleFunc {
  readonly typeIndex: number;
  readonly locals: readonly ValType[];
  readonly body: readonly number[];
  readonly exportName?: string;
}

export interface ModuleData {
  readonly offset: number;
  readonly bytes: readonly number[];
}

export interface ModuleTable {
  readonly funcIndices: readonly number[];
}

export interface WasmModuleSpec {
  readonly types: readonly ModuleFuncType[];
  readonly imports?: readonly ModuleImport[];
  readonly memory?: { readonly initialPages: number; readonly maxPages?: number; readonly exportName?: string };
  readonly table?: ModuleTable;
  readonly globals?: readonly ModuleGlobal[];
  readonly functions: readonly ModuleFunc[];
  readonly data?: readonly ModuleData[];
}

function encodeInitExpr(valType: ValType, value: number | bigint): number[] {
  if (valType === 0x7e) {
    return [OP.I64_CONST, ...encodeI64Leb128(BigInt(value)), OP.END];
  }
  if (valType === 0x7d) {
    const b = new CodeBuilder().f32Const(Number(value)).end();
    return b.bytes;
  }
  if (valType === 0x7c) {
    const b = new CodeBuilder().f64Const(Number(value)).end();
    return b.bytes;
  }
  return [OP.I32_CONST, ...encodeI32Leb128(Number(value)), OP.END];
}

export function emitWasmModule(spec: WasmModuleSpec): Uint8Array {
  const out: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  // Type section
  if (spec.types.length > 0) {
    const items = spec.types.map((t) => [
      0x60,
      ...encodeU32Leb128(t.params.length),
      ...t.params,
      ...encodeU32Leb128(t.results.length),
      ...t.results,
    ]);
    out.push(...encodeSection(1, encodeVec(items)));
  }

  // Import section
  let importedFuncCount = 0;
  const imports = spec.imports ?? [];
  if (imports.length > 0) {
    const items = imports.map((imp) => {
      const base = [...encodeString(imp.module), ...encodeString(imp.name)];
      if (imp.kind === "func") {
        importedFuncCount += 1;
        return [...base, 0x00, ...encodeU32Leb128(imp.typeIndex ?? 0)];
      }
      const init = encodeU32Leb128(imp.initialPages ?? 1);
      if (imp.maxPages !== undefined) {
        return [...base, 0x02, 0x01, ...init, ...encodeU32Leb128(imp.maxPages)];
      }
      return [...base, 0x02, 0x00, ...init];
    });
    out.push(...encodeSection(2, encodeVec(items)));
  }

  // Function section
  if (spec.functions.length > 0) {
    out.push(
      ...encodeSection(
        3,
        encodeVec(spec.functions.map((f) => encodeU32Leb128(f.typeIndex))),
      ),
    );
  }

  // Table section
  if (spec.table) {
    const sz = spec.table.funcIndices.length;
    out.push(...encodeSection(4, encodeVec([[0x70, 0x00, ...encodeU32Leb128(sz)]])));
  }

  // Memory section
  if (spec.memory) {
    const lim =
      spec.memory.maxPages !== undefined
        ? [0x01, ...encodeU32Leb128(spec.memory.initialPages), ...encodeU32Leb128(spec.memory.maxPages)]
        : [0x00, ...encodeU32Leb128(spec.memory.initialPages)];
    out.push(...encodeSection(5, encodeVec([lim])));
  }

  // Global section
  const globals = spec.globals ?? [];
  if (globals.length > 0) {
    const items = globals.map((g) => [
      g.valType,
      g.mutable ? 0x01 : 0x00,
      ...encodeInitExpr(g.valType, g.initValue),
    ]);
    out.push(...encodeSection(6, encodeVec(items)));
  }

  // Export section
  const exportItems: number[][] = [];
  if (spec.memory?.exportName) {
    exportItems.push([...encodeString(spec.memory.exportName), 0x02, ...encodeU32Leb128(0)]);
  }
  globals.forEach((g, idx) => {
    if (g.exportName) {
      exportItems.push([...encodeString(g.exportName), 0x03, ...encodeU32Leb128(idx)]);
    }
  });
  spec.functions.forEach((f, idx) => {
    if (f.exportName) {
      exportItems.push([
        ...encodeString(f.exportName),
        0x00,
        ...encodeU32Leb128(importedFuncCount + idx),
      ]);
    }
  });
  if (exportItems.length > 0) {
    out.push(...encodeSection(7, encodeVec(exportItems)));
  }

  // Element section
  if (spec.table && spec.table.funcIndices.length > 0) {
    const elem = [
      0x00,
      OP.I32_CONST,
      ...encodeI32Leb128(0),
      OP.END,
      ...encodeU32Leb128(spec.table.funcIndices.length),
      ...spec.table.funcIndices.flatMap((idx) => encodeU32Leb128(idx)),
    ];
    out.push(...encodeSection(9, encodeVec([elem])));
  }

  // Code section
  if (spec.functions.length > 0) {
    const bodies = spec.functions.map((f) => {
      const localDecls = f.locals.map((vt) => [...encodeU32Leb128(1), vt]);
      const fullBody = [...encodeVec(localDecls), ...f.body, OP.END];
      return [...encodeU32Leb128(fullBody.length), ...fullBody];
    });
    out.push(...encodeSection(10, encodeVec(bodies)));
  }

  // Data section
  const data = spec.data ?? [];
  if (data.length > 0) {
    const items = data.map((d) => [
      0x00,
      OP.I32_CONST,
      ...encodeI32Leb128(d.offset),
      OP.END,
      ...encodeU32Leb128(d.bytes.length),
      ...d.bytes,
    ]);
    out.push(...encodeSection(11, encodeVec(items)));
  }

  return new Uint8Array(out);
}
