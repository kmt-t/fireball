/**
 * Official WebAssembly Core Spec (.wast) runner using wabt's `wast2json`.
 *
 * Runs each command against tssim engines (`interp`, `interp-rpn`, `jit`)
 * with strict `unknown` JSON validation (zero `any`).
 *
 * Usage:
 *   node scripts/wast_runner.ts --dir <wast-dir> [--engine interp|interp-rpn|jit|all] [--files a.wast,b.wast] [--max-failures 5]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSystem, type SystemHandle } from "../src/composition/create_system.ts";
import { LinearMemory } from "../src/tier2_runtime/vmmio.ts";
import { decodeRomName, type ImmutableGlobalImport } from "../src/tier2_runtime/wasm/module.ts";
import { VALTYPE_F32, VALTYPE_F64, VALTYPE_I32, VALTYPE_I64 } from "../src/tier2_runtime/wasm/opcodes.ts";
import type { ExecutionContext, WasmValue } from "../src/tier2_runtime/execution_context.ts";
import type { ExportOutcome } from "../src/tier2_runtime/vsoc.ts";

type EngineMode = "interp" | "interp-rpn" | "jit";

interface WastArg {
  readonly type: string;
  readonly value?: string;
}

interface WastAction {
  readonly type: string;
  readonly module?: string;
  readonly field: string;
  readonly args?: readonly WastArg[];
}

interface WastCommand {
  readonly type: string;
  readonly line: number;
  readonly filename?: string;
  readonly name?: string;
  readonly as?: string;
  readonly action?: WastAction;
  readonly expected?: readonly WastArg[];
  readonly text?: string;
  readonly module_type?: string;
}

interface FileStats {
  compilations: number;
  jitActions: number;
  jitHandlerEntries: number;
  actions: number;
  readonly file: string;
  wast2jsonError: string | null;
  pass: number;
  fail: number;
  skip: number;
  readonly failures: string[];
  readonly skipReasons: string[];
}

// Non-MVP proposal test files excluded explicitly per {Wasm32Only}.
const EXCLUDED_PROPOSAL_FILES = new Set<string>([
  "annotations.wast",
  "br_on_non_null.wast",
  "br_on_null.wast",
  "call_ref.wast",
  "elem.wast",
  "func_ptrs.wast",
  "id.wast",
  "inline-module.wast",
  "instance.wast",
  "linking.wast",
  "local_init.wast",
  "obsolete-keywords.wast",
  "ref.wast",
  "ref_as_non_null.wast",
  "ref_func.wast",
  "ref_is_null.wast",
  "ref_null.wast",
  "return_call.wast",
  "return_call_indirect.wast",
  "return_call_ref.wast",
  "skip-stack-guard-page.wast",
  "table.wast",
  "table_get.wast",
  "table_grow.wast",
  "table_set.wast",
  "table_size.wast",
  "type-canon.wast",
  "type-equivalence.wast",
  "type-rec.wast",
  "unwind.wast",
]);

const SCRATCH_BUF = new ArrayBuffer(8);
const SCRATCH_DV = new DataView(SCRATCH_BUF);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseWastArgs(raw: unknown): WastArg[] {
  if (!Array.isArray(raw)) return [];
  const out: WastArg[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["type"] !== "string") continue;
    const value = typeof item["value"] === "string" ? item["value"] : undefined;
    out.push(value === undefined ? { type: item["type"] } : { type: item["type"], value });
  }
  return out;
}

function parseWastAction(raw: unknown): WastAction | undefined {
  if (!isRecord(raw) || typeof raw["type"] !== "string" || typeof raw["field"] !== "string") return undefined;
  return {
    type: raw["type"],
    module: typeof raw["module"] === "string" ? raw["module"] : undefined,
    field: raw["field"],
    args: parseWastArgs(raw["args"]),
  };
}

function parseWastCommands(raw: unknown): WastCommand[] {
  if (!isRecord(raw) || !Array.isArray(raw["commands"])) {
    throw new Error("Invalid wast2json output: missing commands array");
  }
  const cmds: WastCommand[] = [];
  for (const item of raw["commands"]) {
    if (!isRecord(item) || typeof item["type"] !== "string" || typeof item["line"] !== "number") continue;
    cmds.push({
      type: item["type"],
      line: item["line"],
      filename: typeof item["filename"] === "string" ? item["filename"] : undefined,
      name: typeof item["name"] === "string" ? item["name"] : undefined,
      as: typeof item["as"] === "string" ? item["as"] : undefined,
      action: parseWastAction(item["action"]),
      expected: item["expected"] === undefined ? undefined : parseWastArgs(item["expected"]),
      text: typeof item["text"] === "string" ? item["text"] : undefined,
      module_type: typeof item["module_type"] === "string" ? item["module_type"] : undefined,
    });
  }
  return cmds;
}

function decodeArg(arg: WastArg): WasmValue | null {
  if (arg.value === undefined) return null;
  switch (arg.type) {
    case "i32":
      return Number(BigInt(arg.value) & 0xffff_ffffn) | 0;
    case "i64":
      return BigInt.asIntN(64, BigInt(arg.value));
    case "f32": {
      SCRATCH_DV.setUint32(0, Number(BigInt(arg.value) & 0xffff_ffffn), true);
      return SCRATCH_DV.getFloat32(0, true);
    }
    case "f64": {
      SCRATCH_DV.setBigUint64(0, BigInt.asUintN(64, BigInt(arg.value)), true);
      return SCRATCH_DV.getFloat64(0, true);
    }
    default:
      return null;
  }
}

function decodeArgRawBits(arg: WastArg): WasmValue | null {
  if (arg.value === undefined) return null;
  switch (arg.type) {
    case "i32":
      return Number(BigInt(arg.value) & 0xffff_ffffn) | 0;
    case "i64":
      return BigInt.asIntN(64, BigInt(arg.value));
    case "f32":
      return Number(BigInt(arg.value) & 0xffff_ffffn) >>> 0;
    case "f64":
      return BigInt.asUintN(64, BigInt(arg.value));
    default:
      return null;
  }
}

function matchRawBits(actualBits: WasmValue, exp: WastArg): { ok: boolean; detail: string } {
  if (exp.value === undefined) return { ok: true, detail: "" };
  switch (exp.type) {
    case "i32": {
      const a = (typeof actualBits === "bigint" ? Number(actualBits) : actualBits) >>> 0;
      const e = Number(BigInt(exp.value) & 0xffff_ffffn) >>> 0;
      return { ok: a === e, detail: `i32 actual=${a} (${a | 0}) expected=${e} (${e | 0})` };
    }
    case "i64": {
      const a = typeof actualBits === "bigint" ? BigInt.asUintN(64, actualBits) : BigInt.asUintN(64, BigInt(actualBits));
      const e = BigInt.asUintN(64, BigInt(exp.value));
      return { ok: a === e, detail: `i64 actual=${a} expected=${e}` };
    }
    case "f32": {
      const a = (typeof actualBits === "bigint" ? Number(actualBits) : actualBits) >>> 0;
      if (exp.value === "nan:canonical") {
        const ok = (a & 0x7fff_ffff) === 0x7fc0_0000;
        return { ok, detail: `f32 actual=0x${a.toString(16)} expected=nan:canonical` };
      }
      if (exp.value === "nan:arithmetic") {
        const ok = (a & 0x7f80_0000) === 0x7f80_0000 && (a & 0x0040_0000) !== 0;
        return { ok, detail: `f32 actual=0x${a.toString(16)} expected=nan:arithmetic` };
      }
      const e = Number(BigInt(exp.value) & 0xffff_ffffn) >>> 0;
      return { ok: a === e, detail: `f32 actual=0x${a.toString(16)} expected=0x${e.toString(16)}` };
    }
    case "f64": {
      const a = typeof actualBits === "bigint" ? BigInt.asUintN(64, actualBits) : BigInt.asUintN(64, BigInt(actualBits));
      if (exp.value === "nan:canonical") {
        const ok = (a & 0x7fff_ffff_ffff_ffffn) === 0x7ff8_0000_0000_0000n;
        return { ok, detail: `f64 actual=0x${a.toString(16)} expected=nan:canonical` };
      }
      if (exp.value === "nan:arithmetic") {
        const ok =
          (a & 0x7ff0_0000_0000_0000n) === 0x7ff0_0000_0000_0000n &&
          (a & 0x0008_0000_0000_0000n) !== 0n;
        return { ok, detail: `f64 actual=0x${a.toString(16)} expected=nan:arithmetic` };
      }
      const e = BigInt.asUintN(64, BigInt(exp.value));
      return { ok: a === e, detail: `f64 actual=0x${a.toString(16)} expected=0x${e.toString(16)}` };
    }
    default:
      return { ok: false, detail: `unsupported expected type ${exp.type}` };
  }
}

function readRootRawResults(ctx: ExecutionContext, expected: readonly WastArg[]): WasmValue[] {
  const out: WasmValue[] = [];
  // After root leaveFunction(), operand_stack_pointer equals operand_stack_base, while the
  // popped result words sit immediately below the saved return SP (`lastRootResultBase`).
  let word = ctx.lastRootResultBase;
  for (const exp of expected) {
    if (exp.type === "i64" || exp.type === "f64") {
      const lo = BigInt(ctx.operandStackWords[word] ?? 0);
      const hi = BigInt(ctx.operandStackWords[word + 1] ?? 0);
      out.push((hi << 32n) | lo);
      word += 2;
    } else {
      out.push(ctx.operandStackWords[word] ?? 0);
      word += 1;
    }
  }
  return out;
}

const SPECTEST_GLOBALS: readonly ImmutableGlobalImport[] = [
  { module: "spectest", name: "global_i32", valType: VALTYPE_I32, value: 666 },
  { module: "spectest", name: "global_i64", valType: VALTYPE_I64, value: 666n },
  { module: "spectest", name: "global_f32", valType: VALTYPE_F32, value: 666.6 },
  { module: "spectest", name: "global_f64", valType: VALTYPE_F64, value: 666.6 },
];

function decodeGlobalInitForImport(valType: number, raw: number | bigint): number | bigint {
  if (valType === VALTYPE_F32) {
    SCRATCH_DV.setUint32(0, Number(raw) >>> 0, true);
    return SCRATCH_DV.getFloat32(0, true);
  }
  if (valType === VALTYPE_F64) {
    SCRATCH_DV.setBigUint64(0, BigInt.asUintN(64, typeof raw === "bigint" ? raw : BigInt(raw)), true);
    return SCRATCH_DV.getFloat64(0, true);
  }
  return raw;
}
const DEFAULT_SPEC_CONFIG_PATH = path.resolve(import.meta.dirname, "../config/core_spec.json");

function makeSystem(engine: EngineMode, configPath: string): SystemHandle {
  const sys =
    engine === "jit"
      ? createSystem({ mode: "jit", configPath, enableRpn: true })
      : createSystem({ mode: "interpreter", configPath, enableRpn: engine === "interp-rpn" });
  if ((sys.jit !== null) !== (engine === "jit")) throw new Error("Engine configuration mismatch");
  const noop = (): { readonly kind: "ok"; readonly value: number } => ({ kind: "ok", value: 0 });
  for (const name of ["print", "print_i32", "print_i64", "print_f32", "print_f64", "print_i32_f32", "print_f64_f64"]) {
    sys.hostCalls.register("spectest", name, noop);
  }
  // (module (table (export "table") 10 20 funcref)) belongs to this runtime.
  const fixture = Buffer.from("0061736d0100000004050170010a14070901057461626c650100", "hex");
  const loaded = sys.vsoc.load(fixture, undefined, { moduleName: "spectest" });
  if (!loaded.ok) throw new Error(loaded.error.message);
  return sys;
}

function recordSkip(stats: FileStats, reason: string): void {
  stats.skip += 1;
  if (stats.skipReasons.length < 3 && !stats.skipReasons.includes(reason)) {
    stats.skipReasons.push(reason);
  }
}

function recordFail(stats: FileStats, msg: string, maxFailures: number): void {
  stats.fail += 1;
  if (stats.failures.length < maxFailures) stats.failures.push(msg);
}

function runSingleWast(
  wastPath: string,
  engine: EngineMode,
  tmpDir: string,
  maxFailures: number,
  skipInvalid: boolean,
  configPath: string,
): FileStats {
  const file = path.basename(wastPath);
  const stats: FileStats = {
    compilations: 0, jitActions: 0, jitHandlerEntries: 0, actions: 0,
    file, wast2jsonError: null, pass: 0, fail: 0, skip: 0, failures: [], skipReasons: [],
  };
  const jsonPath = path.join(tmpDir, `${file.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
  try {
    execFileSync("wast2json", [wastPath, "-o", jsonPath], { stdio: "pipe" });
  } catch (e) {
    const stderr = e instanceof Error && "stderr" in e ? String((e as { stderr: unknown }).stderr) : String(e);
    stats.wast2jsonError = stderr.split("\n")[0]?.trim() || String(e);
    return stats;
  }
  const cmds = parseWastCommands(JSON.parse(fs.readFileSync(jsonPath, "utf8")) as unknown);
  const baseDir = path.dirname(jsonPath);
  const globals: ImmutableGlobalImport[] = [...SPECTEST_GLOBALS];
  const memories = [{ module: "spectest", name: "memory", memory: new LinearMemory(1, 2) }];
  const imports = { globals, memories };
  // Only linked scripts require a common store for their published instances.
  const linked = cmds.some((cmd) => cmd.type === "register") ? makeSystem(engine, configPath) : null;
  type Subject = { sys: SystemHandle; ctx: ExecutionContext };
  let current: Subject | null = null;
  const named = new Map<string, Subject>();

  for (const cmd of cmds) {
    if (cmd.type === "module") {
      if (!cmd.filename) {
        recordSkip(stats, "module without filename");
        continue;
      }
      const wasm = new Uint8Array(fs.readFileSync(path.join(baseDir, cmd.filename)));
      const sys = linked ?? makeSystem(engine, configPath);
      const loaded = sys.vsoc.load(wasm, undefined, imports);
      if (!loaded.ok) {
        recordFail(stats, `L${cmd.line} module load failed: ${loaded.error.message}`, maxFailures);
        current = null;
      } else {
        current = { sys, ctx: sys.vsoc.currentExecContext! };
        if (cmd.name) named.set(cmd.name, current);
        stats.pass += 1;
      }
      continue;
    }

    if (cmd.type === "register") {
      const source = cmd.name ? named.get(cmd.name) : current;
      const ctx = source?.ctx;
      const mod = ctx?.mod;
      const memory = ctx?.memory.wasmMemory;
      if (!cmd.as || !mod || !ctx) {
        recordSkip(stats, "multi-module register");
        continue;
      }
      if (!source?.sys.vsoc.registerModule(cmd.as, mod, ctx)) {
        recordFail(stats, `L${cmd.line} local registration failed: ${cmd.as}`, maxFailures);
        continue;
      }
      for (const e of mod.exports) {
        const exportName = decodeRomName(mod, e.nameOffset, e.nameLength);
        if (e.kind === "memory" && memory) {
          memories.push({ module: cmd.as, name: exportName, memory });
        } else if (e.kind === "global") {
          const g = mod.globals[e.index];
          if (g && !g.mutable) {
            globals.push({
              module: cmd.as,
              name: exportName,
              valType: g.valType,
              value: decodeGlobalInitForImport(g.valType, g.initValue),
            });
          }
        }
      }
      stats.pass += 1;
      continue;
    }

    if (cmd.type === "assert_invalid" || cmd.type === "assert_malformed") {
      if (cmd.module_type === "text") {
        recordSkip(stats, `${cmd.type}(text)`);
        continue;
      }
      if (cmd.type === "assert_invalid" && skipInvalid) {
        recordSkip(stats, "assert_invalid(LightweightVerifier)");
        continue;
      }
      if (!cmd.filename) {
        recordSkip(stats, `${cmd.type} without filename`);
        continue;
      }
      const wasm = new Uint8Array(fs.readFileSync(path.join(baseDir, cmd.filename)));
      const sys = makeSystem(engine, configPath);
      const loaded = sys.vsoc.load(wasm, undefined, imports);
      if (!loaded.ok) {
        stats.pass += 1;
      } else {
        recordFail(stats, `L${cmd.line} ${cmd.type} (${cmd.text ?? ""}) was accepted`, maxFailures);
      }
      continue;
    }

    if (cmd.type === "assert_unlinkable" || cmd.type === "assert_uninstantiable") {
      recordSkip(stats, cmd.type);
      continue;
    }

    if (cmd.type === "action" || cmd.type === "assert_return" || cmd.type === "assert_trap" || cmd.type === "assert_exhaustion") {
      const action = cmd.action;
      if (!action) {
        recordSkip(stats, `${cmd.type} without action`);
        continue;
      }
      if (action.type !== "invoke") {
        recordSkip(stats, `action.${action.type}`);
        continue;
      }
      const subject = action.module ? named.get(action.module) : current;
      if (!subject) {
        recordSkip(stats, "no loaded module");
        continue;
      }
      const decodedArgs: WasmValue[] = [];
      const rawArgBits: WasmValue[] = [];
      let badArgType = false;
      for (const a of action.args ?? []) {
        const d = decodeArg(a);
        const r = decodeArgRawBits(a);
        if (d === null || r === null) {
          badArgType = true;
          recordSkip(stats, `unsupported arg type ${a.type}`);
          break;
        }
        decodedArgs.push(d);
        rawArgBits.push(r);
      }
      if (badArgType) continue;

      const { sys: target, ctx } = subject;
      const before = target.jit?.stats.compilations ?? 0;
      const beforeHits = target.jit?.stats.handlerEntries ?? 0;
      const active = target.vsoc.currentExecContext!;
      const interpreter = target.vsoc.interpreterInstance;
      const resume = () => ctx === active ? target.vsoc.resume(10_000_000) : interpreter.run(ctx, 10_000_000);
      let out: ExportOutcome;
      if (ctx !== active) interpreter.onModuleLoaded(ctx);
      try {
        const prepErr = ctx === active
          ? target.vsoc.prepareExport(action.field, decodedArgs, rawArgBits)
          : interpreter.prepareExportCall(ctx, action.field, decodedArgs, rawArgBits);
        out = prepErr ?? resume();
        for (let i = 0; out.kind === "yield" && i < 100; ++i) out = resume();
      } finally {
        if (ctx !== active) interpreter.onModuleLoaded(active);
      }
      // Each WAST action is an independent invocation, including consecutive traps.
      if (ctx === active && out.kind === "trap" && !target.vsoc.recover()) {
        throw new Error(`L${cmd.line}: failed to recover after ${action.field}`);
      }
      stats.compilations += (target.jit?.stats.compilations ?? 0) - before;
      const hitDelta = (target.jit?.stats.handlerEntries ?? 0) - beforeHits;
      stats.actions += 1;
      if (hitDelta > 0) {
        stats.jitActions += 1;
        stats.jitHandlerEntries += hitDelta;
      }
      if (cmd.type === "action") {
        if (out.kind === "returned") stats.pass += 1;
        else recordFail(stats, `L${cmd.line} action ${action.field} -> ${out.kind}`, maxFailures);
      } else if (cmd.type === "assert_trap" || cmd.type === "assert_exhaustion") {
        if (out.kind === "trap") stats.pass += 1;
        else recordFail(stats, `L${cmd.line} ${cmd.type}(${cmd.text ?? ""}) ${action.field} -> ${out.kind}`, maxFailures);
      } else {
        const expected = cmd.expected ?? [];
        if (out.kind !== "returned") {
          recordFail(
            stats,
            `L${cmd.line} assert_return ${action.field}(${decodedArgs.join(",")}) -> ${out.kind}${out.kind === "trap" ? `: ${out.reason}` : ""}`,
            maxFailures,
          );
          continue;
        }
        if (out.values.length !== expected.length) {
          recordFail(
            stats,
            `L${cmd.line} assert_return ${action.field} arity actual=${out.values.length} expected=${expected.length}`,
            maxFailures,
          );
          continue;
        }
        const rawResults = readRootRawResults(ctx, expected);
        let allOk = true;
        let detail = "";
        for (let i = 0; i < expected.length; i += 1) {
          const m = matchRawBits(rawResults[i]!, expected[i]!);
          if (!m.ok) {
            allOk = false;
            detail = m.detail;
            break;
          }
        }
        if (allOk) stats.pass += 1;
        else recordFail(stats, `L${cmd.line} assert_return ${action.field}: ${detail}`, maxFailures);
      }
      continue;
    }
    recordSkip(stats, `cmd.${cmd.type}`);
  }
  return stats;
}

function parseCli(argv: readonly string[]): {
  dir: string;
  engines: EngineMode[];
  files: string[] | null;
  maxFailures: number;
  showAll: boolean;
  skipInvalid: boolean;
  configPath: string;
} {
  let dir = "";
  let engineArg = "interp";
  let files: string[] | null = null;
  let maxFailures = 3;
  let showAll = false;
  let skipInvalid = false;
  let configPath = DEFAULT_SPEC_CONFIG_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === "--dir" && argv[i + 1]) {
      dir = argv[i + 1]!;
      i += 1;
    } else if (a === "--engine" && argv[i + 1]) {
      engineArg = argv[i + 1]!;
      i += 1;
    } else if (a === "--files" && argv[i + 1]) {
      files = argv[i + 1]!.split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (a === "--max-failures" && argv[i + 1]) {
      maxFailures = Number(argv[i + 1]);
      i += 1;
    } else if (a === "--config" && argv[i + 1]) {
      configPath = path.resolve(argv[i + 1]!);
      i += 1;
    } else if (a === "--all") {
      showAll = true;
    } else if (a === "--skip-invalid") {
      skipInvalid = true;
    }
  }
  if (!dir) throw new Error("Missing --dir <wast-dir>");
  const engines: EngineMode[] =
    engineArg === "all"
      ? ["interp", "interp-rpn", "jit"]
      : engineArg === "interp" || engineArg === "interp-rpn" || engineArg === "jit"
        ? [engineArg]
        : (() => {
            throw new Error(`Unknown --engine ${engineArg}`);
          })();
  return { dir, engines, files, maxFailures, showAll, skipInvalid, configPath };
}

function main(): void {
  const opts = parseCli(process.argv.slice(2));
  const allFiles = fs
    .readdirSync(opts.dir)
    .filter((f) => f.endsWith(".wast"))
    .sort();
  const targetFiles = opts.files
    ? opts.files
    : allFiles.filter((f) => opts.showAll || !EXCLUDED_PROPOSAL_FILES.has(f));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tssim-wast-"));
  try {
    let anyFail = false;
    for (const engine of opts.engines) {
      let compilations = 0;
      let totalActions = 0;
      let totalJitActions = 0;
      let totalJitHits = 0;
      let totalPass = 0;
      let totalFail = 0;
      let totalSkip = 0;
      let filesOk = 0;
      let filesFail = 0;
      let filesWastErr = 0;
      console.log(`\n=== Engine: ${engine} (${targetFiles.length} files, excluded=${allFiles.length - targetFiles.length}) ===`);
      for (const f of targetFiles) {
        const subTmp = fs.mkdtempSync(path.join(tmpRoot, "f-"));
        const st = runSingleWast(
          path.join(opts.dir, f),
          engine,
          subTmp,
          opts.maxFailures,
          opts.skipInvalid,
          opts.configPath,
        );
        if (st.wast2jsonError) {
          filesWastErr += 1;
          console.log(`  [WAST2JSON_ERR] ${st.file}: ${st.wast2jsonError}`);
          continue;
        }
        compilations += st.compilations;
        totalActions += st.actions;
        totalJitActions += st.jitActions;
        totalJitHits += st.jitHandlerEntries;
        totalPass += st.pass;
        totalFail += st.fail;
        totalSkip += st.skip;
        if (st.fail === 0) {
          filesOk += 1;
        } else {
          filesFail += 1;
          anyFail = true;
          console.log(`  [FAIL] ${st.file}: pass=${st.pass} fail=${st.fail} skip=${st.skip}`);
          for (const msg of st.failures) console.log(`         ${msg}`);
        }
        if (st.skip > 0 && st.fail === 0) {
          console.log(`  [OK* ] ${st.file}: pass=${st.pass} skip=${st.skip} (${st.skipReasons.join(", ")})`);
        }
      }
      if (engine === "jit") {
        const pct = totalActions > 0 ? ((totalJitActions / totalActions) * 100).toFixed(1) : "0.0";
        console.log(
          `JIT compilations: ${compilations}, actions: ${totalJitActions}/${totalActions} (${pct}%), handlerEntries: ${totalJitHits}`,
        );
        if (compilations === 0 || totalJitActions === 0) {
          console.error("No JIT trace execution observed during guest actions");
          anyFail = true;
        }
      }
      console.log(
        `Summary [${engine}]: files_ok=${filesOk} files_fail=${filesFail} wast2json_err=${filesWastErr} pass=${totalPass} fail=${totalFail} skip=${totalSkip}`,
      );
    }
    if (anyFail) process.exitCode = 1;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
