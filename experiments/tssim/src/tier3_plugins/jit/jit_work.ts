// Offline bounds for a validated module. No counters on the dispatch path.
import assert from "node:assert/strict";
import { requireJitConfig, type JitSystemConfig, type SystemConfig } from "../../tier1_core/config.ts";
import { jitSlotCount } from "../../tier1_core/types.ts";
import type { WasmModuleView } from "../../tier2_runtime/wasm/module.ts";
import type { TraceSource } from "./jit_compiler.ts";
import { MAX_SPILL_WORDS } from "./jit_cache.ts";
import { MAX_API_RECORDS_PER_TRACE } from "./trace_resources.ts";
import { wasmWorkspace } from "./jit_compiler.ts";

function interval(pc: number, end: number, rel: number, stop: number) {
  assert.ok(pc < end && rel <= stop);
  return { code: BigInt(end - pc), annotations: BigInt(stop - rel) };
}

export function loaderIntervals(mod: WasmModuleView, block: TraceSource) {
  const body = mod.functions[block.funcIndex - mod.importedFuncCount]!;
  assert.equal(mod.blocks[block.blockIndex]?.jit, block.jit);
  // ELSE can skip its false arm. Use the physical boundary, not nextBlockIndex.
  const next = mod.blocks[block.blockIndex + 1];
  const stop = next && next.headPc < body.endPc ? next.entryRel : body.annotationPool.byteLength;
  const prefix = interval(block.headPc, block.endPc, block.entryRel, stop);
  const loop = block.loop === undefined ? undefined :
    interval(block.headPc, block.loop.loopEndPc + 1, block.entryRel, block.loop.loopExitRel);
  return { prefix, loop, locals: BigInt(body.localTypes.length), globals: BigInt(mod.globals.length) };
}

function compileWork(cfg: JitSystemConfig, input: ReturnType<typeof loaderIntervals>, measured: boolean) {
  const { prefix, loop, locals, globals } = input;
  const candidates = loop ? 2n : 1n;
  const variants = measured ? 2n : 1n;
  const passes = 1n + variants; // preflight and emission
  const emissions = candidates * variants;
  const { relocationCapacity } = wasmWorkspace(cfg, 0, 0);
  return {
    candidates,
    // One additional planning pass over the block, including the prefix fallback.
    code: (passes + 1n) * prefix.code + passes * (loop?.code ?? 0n),
    annotations: (passes + 1n) * prefix.annotations + passes * (loop?.annotations ?? 0n),
    locals: (candidates + emissions) * locals,
    globals: candidates * globals,
    spill: emissions * BigInt(MAX_SPILL_WORDS),
    operations: emissions * BigInt(cfg.maxTraceInstructions),
    output: emissions * BigInt(cfg.jitMaxBodyBytes),
    relocations: emissions * BigInt(relocationCapacity),
    modules: emissions,
  };
}

function cacheWork(cfg: JitSystemConfig, slots: bigint) {
  const n = BigInt(cfg.jitBankEntryCapacity);
  const h = BigInt(cfg.jitMaxInboundChainsPerBank);
  const m = n < h ? n : h;
  // TEST-JITR-157: at most two exits per victim across two surviving
  // tables. Each successful swap deletion shortens its own search prefix.
  return {
    registrations: 1n, victims: n, incoming: h, outgoing: 2n * m,
    removalProbes: m * (2n * h - m + 1n),
    searches: 1n, insertionMoves: n - 1n,
    mergeComparisons: 2n * slots, neighbors: slots, linkAttempts: 2n * slots,
  };
}

function runWork(cfg: JitSystemConfig, slots: bigint, count: number, locals: bigint) {
  const threshold = cfg.loopBackedgeYieldThreshold;
  assert.ok(Number.isSafeInteger(count) && count >= 0 && count < threshold);
  // A chain advances in PC order. Only an internal taken backedge can
  // repeat a segment. The threshold edge yields before the next segment.
  const segments = slots + BigInt(threshold - count - 1);
  return {
    entries: slots, segments,
    operations: segments * BigInt(cfg.maxTraceInstructions),
    apiCalls: segments * BigInt(MAX_API_RECORDS_PER_TRACE),
    syncLocals: 2n * locals, spill: BigInt(MAX_SPILL_WORDS),
  };
}

export function jitWork(cfg: SystemConfig, mod: WasmModuleView, block: TraceSource,
  measured = false, count = 0) {
  const active = requireJitConfig(cfg);
  const slots = BigInt(jitSlotCount(active.jitNumBuffers, active.jitBankEntryCapacity));
  const input = loaderIntervals(mod, block);
  return {
    compile: compileWork(active, input, measured),
    cache: cacheWork(active, slots),
    run: runWork(active, slots, count, input.locals),
  };
}

type Work = ReturnType<typeof jitWork>;
type Prices = Work & { dispatch: bigint };

function charge(counts: Record<string, bigint>, prices: Record<string, bigint>): bigint {
  let total = 0n;
  for (const [key, count] of Object.entries(counts)) {
    const price = prices[key]!;
    assert.ok(price >= 0n);
    total += count * price;
  }
  return total;
}

/** One decision through the next return to Tier 2. Unit prices must cover
 * the configured backend, including external engine and Runtime API calls. */
export function priceJitWork(work: Work, prices: Prices) {
  const observe = prices.dispatch;
  assert.ok(observe >= 0n);
  const failed = observe + charge(work.compile, prices.compile);
  const run = charge(work.run, prices.run);
  return { observe, failed, resident: observe + run, promoted: failed + charge(work.cache, prices.cache) + run };
}
