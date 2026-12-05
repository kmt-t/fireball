"""
experiments/pysim/benchmarks/jit/bench_jit.py
JIT Compiler & Runtime Performance Benchmark.
Conforms to docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md (BENCHMARK-JIT-01..BENCHMARK-JIT-05).
"""

from __future__ import annotations

import sys
import time
from pathlib import Path
from statistics import median

_PYSIM_DIR = Path(__file__).resolve().parent
while not (_PYSIM_DIR / "tier1_core").is_dir():
    _PYSIM_DIR = _PYSIM_DIR.parent

_BENCH_DIR = Path(__file__).resolve().parents[1]
if str(_BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(_BENCH_DIR))
from _bootstrap import configure_import_paths, reserve_native_region

configure_import_paths(_PYSIM_DIR, _BENCH_DIR)

import tier2_runtime.wasm.opcodes as op
from qa.private import jit_native_abi as native_abi
from qa.shared.helpers import wat_to_wasm
from qa.shared.jit_cache import HotspotBitmap
from qa.shared.reference_interpreter import ReferenceInterpreter as Interpreter
from qa.shared.runtime_stats import RuntimeStatsEngine
from qa.shared.x64_jit import TraceCompiler
from runtime_driver import run_runtime_call
from system_containers import ReadOnlyFlatMapView, StaticVector, fold_mix32
from tier2_runtime.abi.native_abi import BufferLease
from tier2_runtime.interpreter.interpreter import (
    InterpreterBindings,
    NativeInterpreter,
    WasmNumber,
)
from tier2_runtime.runtime.engine import RuntimeEngine
from tier2_runtime.wasm.reader import parse_standalone
from tier3_plugins.jit.jit_manager import JITRuntimeManager


def _make_compile_wasm_block():
    module = parse_standalone(
        memoryview(
            wat_to_wasm("(module (func (param i32) local.get 0 i32.const 1 i32.add local.set 0))")
        )
    )
    block = next(b for b in module.blocks if b.byte_span > 0)
    func = module.functions[block.func_index - len(module.imports)]
    assert func.local_layout_cache is not None and module.block_storage is not None
    block_index = module.block_storage.view().find(fold_mix32(block.head_pc))
    assert block_index is not None
    code = module.code_for(block.func_index)
    code_lease = BufferLease(memoryview(code))
    module.build_native_global_widths()
    layout = func.local_layout_cache
    annotations = func.interpreter_annotation_pool
    wasm_block = native_abi.WasmBlock(
        head_pc=block.head_pc,
        code=native_abi.NativeByteView(code_lease.address, len(code)),
        offset=block.head_pc - module.function_pc_offset(block.func_index),
        byte_length=block.byte_span,
        next_pc=module.block_next_pc(block),
        loops_to=module.block_loops_to(block),
        frame_depth=block.frame_depth,
        locals=native_abi.NativeLocalLayout(
            offsets=native_abi.NativeByteView(layout.offsets_address, layout.count * 2),
            types=native_abi.NativeByteView(layout.types_address, layout.count),
            local_count=layout.count,
            total_words=layout.total_words,
        ),
        block_index=block_index,
        next_block_index=block.next_block_index,
        loops_to_block_index=block.loops_to_block_index,
        interpreter_annotations=native_abi.NativeByteView(
            0 if annotations is None else annotations.native_address,
            0 if annotations is None else len(annotations),
        ),
        interpreter_annotation_byte_offset=module.block_annotation_byte_offset(block),
        next_interpreter_annotation_byte_offset=(
            0
            if block.next_block_index is None
            else module.block_annotation_byte_offset(module.blocks[block.next_block_index])
        ),
        entry_stack_words=block.entry_stack_words,
        global_widths=native_abi.NativeByteView(module.global_widths_address, len(module.globals)),
    )
    return module, code_lease, wasm_block


class JITCompilerBenchmark:
    """Measures native trace composition latency, sparse lookup, and JIT speedup."""

    def __init__(self):
        self.compiler = TraceCompiler()

    def run_all(self, iterations: int = 100_000) -> dict[str, float | int]:
        results: dict[str, float | int] = {}

        # 3.1 Assembly Stencil Trace Compilation Throughput (Arithmetic Basic Block) --
        # Real WASM bytecode. The loader-owned BasicBlock is the shared
        # instruction source for both interpreter and JIT paths.
        _compile_module, _compile_code_lease, wasm_block = _make_compile_wasm_block()
        t0 = time.perf_counter()
        compile_count = 10_000
        for _ in range(compile_count):
            _trace = self.compiler.compile_wasm(wasm_block)
        t1 = time.perf_counter()
        results["jit_compile_traces_per_sec"] = compile_count / (t1 - t0)
        results["jit_compile_latency_us"] = (t1 - t0) / compile_count * 1e6
        results["jit_compile_ns_per_insn"] = (t1 - t0) / (compile_count * 4) * 1e9

        # 3.2 2-Bit Card Marking BitView O(1) Check
        bitmap = HotspotBitmap(card_shift=2, code_lengths=(256,))
        t0 = time.perf_counter()
        for i in range(iterations):
            _state = bitmap.get_state(pc=(i * 4) & 0xFC)
        t1 = time.perf_counter()
        results["card_marking_check_mops"] = iterations / (t1 - t0) / 1e6
        results["card_marking_check_ns"] = (t1 - t0) / iterations * 1e9

        # 3.3 Sparse sorted JIT entry lookup
        keys = [idx * 0x100 + 0x10 for idx in range(64)]
        values = list(range(64))
        jit_entries = ReadOnlyFlatMapView(tuple(zip(keys, values, strict=True)))
        t0 = time.perf_counter()
        for i in range(iterations):
            pc = (i % 64) * 0x100 + 0x10
            _ = jit_entries.find(pc)
        t1 = time.perf_counter()
        results["jit_entry_lookup_mops"] = iterations / (t1 - t0) / 1e6
        results["jit_entry_lookup_ns"] = (t1 - t0) / iterations * 1e9

        # 3.4 Execution Throughput: Heavy Computation (100,000 Loop Iterations)
        loop_wasm = self._create_heavy_loop_binary()
        module = parse_standalone(memoryview(loop_wasm))
        fn_idx = module.export_func_index("heavy_loop")
        LOOP_COUNT = 100_000

        # Keep the Python handler loop as the reference baseline and select the
        # C++ interpreter explicitly for the native comparison.
        python_interpreter = Interpreter.with_module_allocator(module, InterpreterBindings.empty())
        python_warmup = self._run_python_interpreter(python_interpreter, fn_idx, 1_000)
        assert python_warmup[0] == 499_500

        python_times_ms: list[float] = []
        native_times_ms: list[float] = []
        jit_times_ms: list[float] = []
        python_results: list[int] = []
        native_results: list[int] = []
        jit_results: list[int] = []
        for _ in range(3):
            interp_python = Interpreter.with_module_allocator(module, InterpreterBindings.empty())
            t0 = time.perf_counter()
            res_python = self._run_python_interpreter(interp_python, fn_idx, LOOP_COUNT)
            t1 = time.perf_counter()
            python_times_ms.append((t1 - t0) * 1000)
            python_results.append(int(res_python[0]))

            # Measure the Clang-built C++ threaded interpreter extension as a
            # separate baseline from the Python handlers above.
            native_yield_threshold = 0xFFFF_FFFF
            interp_native = NativeInterpreter.with_module_allocator(
                module, InterpreterBindings.empty(), yield_threshold=native_yield_threshold
            )
            t0 = time.perf_counter()
            res_native = interp_native.call(fn_idx, [LOOP_COUNT]).unwrap()
            t1 = time.perf_counter()
            native_times_ms.append((t1 - t0) * 1000)
            native_results.append(int(res_native[0]))

            runtime_engine = RuntimeEngine.with_allocator(module.require_allocator())
            runtime_engine.register_module_blocks(module)
            plugin = JITRuntimeManager(region_provider=reserve_native_region)
            interp_jit = NativeInterpreter(
                module,
                InterpreterBindings.empty(),
                bump_allocator=runtime_engine.bump_allocator,
                execution_plugin=plugin,
                yield_threshold=native_yield_threshold,
            )

            # Warm up and compile the hot traces before measuring native execution.
            run_runtime_call(runtime_engine, interp_jit, fn_idx, [100]).unwrap()
            runtime_engine.idle_hook()

            t0 = time.perf_counter()
            res_jit = run_runtime_call(runtime_engine, interp_jit, fn_idx, [LOOP_COUNT]).unwrap()
            t1 = time.perf_counter()
            jit_times_ms.append((t1 - t0) * 1000)
            jit_results.append(int(res_jit[0]))
            plugin.close()
        assert python_results[0] == python_results[1] == python_results[2]
        assert native_results[0] == native_results[1] == native_results[2]
        assert jit_results[0] == jit_results[1] == jit_results[2]
        assert python_results[0] == native_results[0] == jit_results[0] == 704_982_704
        # JIT managers stamp runtime-specific cache references into block
        # metadata. Keep the post-measurement diagnostic in its own Module.
        diagnostic_module = parse_standalone(memoryview(loop_wasm))
        diagnostic_function_index = diagnostic_module.export_func_index("heavy_loop")
        diagnostic_engine = RuntimeStatsEngine(
            bump_allocator=diagnostic_module.allocator,
            jit_runtime=JITRuntimeManager(
                region_provider=reserve_native_region,
            ),
            collect_runtime_stats=True,
        )
        diagnostic_engine.register_module_blocks(diagnostic_module)
        diagnostic_interpreter = NativeInterpreter(
            diagnostic_module,
            InterpreterBindings.empty(),
            bump_allocator=diagnostic_engine.bump_allocator,
        )
        diagnostic_engine.call(diagnostic_interpreter, diagnostic_function_index, [100]).unwrap()
        diagnostic_engine.idle_hook()
        diagnostic_engine.reset_stats()
        diagnostic_result = diagnostic_engine.call(
            diagnostic_interpreter, diagnostic_function_index, [LOOP_COUNT]
        ).unwrap()
        assert int(diagnostic_result[0]) == jit_results[0]
        assert diagnostic_engine.stat_jit_invocations > 0, (
            "diagnostic run did not execute a JIT trace"
        )

        python_time_ms = median(python_times_ms)
        native_time_ms = median(native_times_ms)
        jit_time_ms = median(jit_times_ms)
        results["interp_python_loop_time_ms"] = python_time_ms
        results["interp_native_loop_time_ms"] = native_time_ms
        results["jit_loop_time_ms"] = jit_time_ms
        results["jit_speedup_vs_python_ratio"] = (
            python_time_ms / jit_time_ms if jit_time_ms > 0 else 1.0
        )
        results["jit_speedup_vs_native_ratio"] = (
            native_time_ms / jit_time_ms if jit_time_ms > 0 else 1.0
        )
        results["interp_python_loop_result"] = python_results[0]
        results["interp_native_loop_result"] = native_results[0]
        results["jit_loop_result"] = jit_results[0]
        results["runtime_profile_stats_enabled"] = 1
        results["jit_loop_trace_invocations"] = diagnostic_engine.stat_jit_invocations
        results["jit_loop_interpreter_steps"] = diagnostic_engine.stat_interp_steps
        results["jit_loop_native_dispatch_trace_transitions"] = (
            diagnostic_engine.stat_native_dispatch_trace_transitions
        )
        results["interpreter_yield_threshold"] = 0xFFFF_FFFF

        return results

    @staticmethod
    def _run_python_interpreter(
        interpreter: Interpreter, func_index: int, iteration_count: int
    ) -> StaticVector[WasmNumber]:
        """Run Python opcode handlers directly, bypassing the native step extension."""
        return interpreter.call(func_index, [iteration_count]).unwrap()

    @staticmethod
    def _create_heavy_loop_binary() -> bytes:
        """Constructs a WASM binary with an intensive arithmetic loop: sum = sum + (i * 3) ^ 7."""
        code_body = bytearray()
        # 1 local group: 3 locals of type i32 (sum=1, i=2, temp=3)
        code_body.extend(b"\x01\x03\x7f")
        # sum = 0 (local 1)
        code_body.extend([op.I32_CONST, 0x00, op.LOCAL_SET, 0x01])
        # i = 0 (local 2)
        code_body.extend([op.I32_CONST, 0x00, op.LOCAL_SET, 0x02])
        # block
        code_body.extend([op.BLOCK, 0x40])
        # loop
        code_body.extend([op.LOOP, 0x40])
        # if (i >= limit) break
        code_body.extend(
            [
                op.LOCAL_GET,
                0x02,
                op.LOCAL_GET,
                0x00,
                op.I32_GE_S,
                op.BR_IF,
                0x01,
            ]
        )
        # sum += i
        code_body.extend(
            [
                op.LOCAL_GET,
                0x01,
                op.LOCAL_GET,
                0x02,
                op.I32_ADD,
                op.LOCAL_SET,
                0x01,
            ]
        )
        # i++
        code_body.extend(
            [
                op.LOCAL_GET,
                0x02,
                op.I32_CONST,
                0x01,
                op.I32_ADD,
                op.LOCAL_SET,
                0x02,
            ]
        )
        # br loop
        code_body.extend([op.BR, 0x00])
        code_body.extend([op.END, op.END])
        # return sum
        code_body.extend([op.LOCAL_GET, 0x01, op.END])

        # Full WASM binary
        buf = bytearray(b"\x00asm\x01\x00\x00\x00")
        type_sec = b"\x01\x60\x01\x7f\x01\x7f"
        buf.extend([0x01, len(type_sec)])
        buf.extend(type_sec)
        func_sec = b"\x01\x00"
        buf.extend([0x03, len(func_sec)])
        buf.extend(func_sec)
        exp_sec = b"\x01\x0aheavy_loop\x00\x00"
        buf.extend([0x07, len(exp_sec)])
        buf.extend(exp_sec)
        code_len = len(code_body)
        code_sec = bytearray([0x01, code_len])
        code_sec.extend(code_body)
        buf.extend([0x0A, len(code_sec)])
        buf.extend(code_sec)
        return bytes(buf)


def main():
    print("=" * 80)
    print("      [Benchmark 3/4] JIT Compiler & Runtime Dispatch Performance      ")
    print("=" * 80)
    bench = JITCompilerBenchmark()
    res = bench.run_all(iterations=100_000)

    print(
        f"  * Native Trace Compile Speed:           {res['jit_compile_traces_per_sec']:,.0f} Traces/sec  ({res['jit_compile_latency_us']:.2f} us/trace)"
    )
    print(f"  * Compile Cost per WASM Instruction:  {res['jit_compile_ns_per_insn']:.1f} ns/opcode")
    print(
        f"  * 2-Bit Card Marking O(1) Check:      {res['card_marking_check_mops']:.2f} M ops/s  ({res['card_marking_check_ns']:.1f} ns/check)"
    )
    print(
        f"  * Sparse JIT Entry Binary Search:      {res['jit_entry_lookup_mops']:.2f} M ops/s  ({res['jit_entry_lookup_ns']:.1f} ns/lookup)"
    )
    print(
        f"  * Arithmetic Loop (100,000 iters):    Python: {res['interp_python_loop_time_ms']:.2f} ms | Native interp: {res['interp_native_loop_time_ms']:.2f} ms | JIT: {res['jit_loop_time_ms']:.2f} ms"
    )
    print(
        f"  * Native return boundary:              every {res['interpreter_yield_threshold']} taken LOOP backedges"
    )
    print(
        f"  * Differential Result Check:          Python={res['interp_python_loop_result']:,} | Native interp={res['interp_native_loop_result']:,} | JIT={res['jit_loop_result']:,} (MATCH)"
    )
    if res["jit_speedup_vs_python_ratio"] >= 1.0:
        print(
            f"  * JIT vs Python handlers:              "
            f"{res['jit_speedup_vs_python_ratio']:.2f}x faster"
        )
    else:
        print(
            f"  * JIT vs Python handlers:              "
            f"{1.0 / res['jit_speedup_vs_python_ratio']:.2f}x slower"
        )
    if res["jit_speedup_vs_native_ratio"] >= 1.0:
        print(
            f"  * JIT vs native interpreter:           "
            f"{res['jit_speedup_vs_native_ratio']:.2f}x faster"
        )
    else:
        print(
            f"  * JIT vs native interpreter:           "
            f"{1.0 / res['jit_speedup_vs_native_ratio']:.2f}x slower"
        )
    if res["runtime_profile_stats_enabled"]:
        print(
            f"  * JIT Execution Coverage:             "
            f"{res['jit_loop_trace_invocations']:,} trace invocations, "
            f"{res['jit_loop_native_dispatch_trace_transitions']:,} dispatcher trace transitions, "
            f"{res['jit_loop_interpreter_steps']:,} interpreter steps"
        )
    else:
        print("  * JIT Execution Coverage:             runtime stats not collected")
    print("=" * 80)
    print("[PASS] JIT Compiler benchmark completed successfully.")


if __name__ == "__main__":
    main()
