"""
experiments/pysim/benchmarks/aobench/bench_aobench.py
3D Raytracing Ambient Occlusion Benchmark (AO-Bench).
Conforms to docs/components/tier3_plugins/benchmarks/aobench_spec.md (BENCHMARK-AO-01..BENCHMARK-AO-04).
"""

from __future__ import annotations

import statistics
import sys
import time
from pathlib import Path

_PYSIM_DIR = Path(__file__).resolve().parent
while not (_PYSIM_DIR / "tier1_core").is_dir():
    _PYSIM_DIR = _PYSIM_DIR.parent

_BENCH_DIR = Path(__file__).resolve().parents[1]
if str(_BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(_BENCH_DIR))
from _bootstrap import configure_import_paths, reserve_native_region

configure_import_paths(_PYSIM_DIR, _BENCH_DIR)

from qa.shared.reference_interpreter import ReferenceInterpreter as Interpreter
from qa.shared.runtime_stats import RuntimeStatsEngine
from system import System
from tier2_runtime.interpreter.interpreter import (
    InterpreterBindings,
    NativeInterpreter,
)
from tier2_runtime.runtime.engine import RuntimeEngine
from tier2_runtime.wasm.reader import parse_standalone
from tier3_platform.drivers.hal.dummy import DummyDriver
from tier3_platform.drivers.platform_config import FB_URI_HAL_STDOUT
from tier3_platform.drivers.wasi.context import WasiHostContext
from tier3_plugins.jit.jit_manager import JITRuntimeManager


def run_aobench(
    debug: bool = False,
    *,
    warmup: int = 1,
    repeats: int = 5,
    yield_threshold: int = 0xFFFF_FFFF,
) -> dict[str, int | float]:
    WIDTH = 32
    HEIGHT = 16
    AO_SAMPLES = 4
    assert warmup >= 0 and repeats > 0
    assert 1 <= yield_threshold <= 0xFFFF_FFFF

    wasm_path = Path(__file__).resolve().parent / "aobench.wasm"
    with open(wasm_path, "rb") as f:
        wasm_bytes = f.read()

    module = parse_standalone(memoryview(wasm_bytes))

    main_fn = module.export_func_index("main")

    # Keep the Python reference and strict C++ interpreter timings distinct.
    sysv_python = System()
    wasi_python = WasiHostContext.create_default(sysv_python)
    sysv_python.start_hal_driver(
        DummyDriver(sysv_python.pool, transport=sysv_python.transport), FB_URI_HAL_STDOUT
    ).unwrap()
    funcs_python = wasi_python.build_interpreter_host_functions(module)
    module.init_memory_data(wasi_python.guest_memory, ())
    interp_python = Interpreter.with_module_allocator(
        module,
        InterpreterBindings.with_memory_and_functions(wasi_python.guest_memory, funcs_python),
    )
    t0_python = time.perf_counter()
    interp_python.call(main_fn, [WIDTH, HEIGHT]).unwrap()
    t1_python = time.perf_counter()
    python_output = sysv_python.transport.drain_output().decode("utf-8", errors="replace")
    python_time_ms = (t1_python - t0_python) * 1000

    sysv_native = System()
    wasi_native = WasiHostContext.create_default(sysv_native)
    sysv_native.start_hal_driver(
        DummyDriver(sysv_native.pool, transport=sysv_native.transport), FB_URI_HAL_STDOUT
    ).unwrap()
    funcs_native = wasi_native.build_interpreter_host_functions(module)
    module.init_memory_data(wasi_native.guest_memory, ())
    interp_native = NativeInterpreter.with_module_allocator(
        module,
        InterpreterBindings.with_memory_and_functions(wasi_native.guest_memory, funcs_native),
        yield_threshold=yield_threshold,
    )
    native_samples_ms: list[float] = []
    native_output = ""
    for iteration in range(warmup + repeats):
        t0_native = time.perf_counter()
        interp_native.call(main_fn, [WIDTH, HEIGHT]).unwrap()
        t1_native = time.perf_counter()
        frame = sysv_native.transport.drain_output().decode("utf-8", errors="replace")
        if iteration == 0:
            native_output = frame
        else:
            assert frame == native_output
        if iteration >= warmup:
            native_samples_ms.append((t1_native - t0_native) * 1000)
    native_time_ms = statistics.median(native_samples_ms)

    hit_pixels = sum(1 for ch in native_output if ch in (".", ":", "+", "#", "@"))
    total_rays = (WIDTH * HEIGHT) + (hit_pixels * AO_SAMPLES)

    # 2. Tier 3 JIT Hybrid Execution
    sysv_t3 = System()
    wasi_ctx_t3 = WasiHostContext.create_default(sysv_t3)
    sysv_t3.start_hal_driver(
        DummyDriver(sysv_t3.pool, transport=sysv_t3.transport), FB_URI_HAL_STDOUT
    ).unwrap()
    funcs_t3 = wasi_ctx_t3.build_interpreter_host_functions(module)
    module.init_memory_data(wasi_ctx_t3.guest_memory, ())
    runtime_engine = RuntimeEngine()
    runtime_engine.register_module_blocks(module)
    jit_runtime = JITRuntimeManager(reserve_native_region)
    interp_t3 = NativeInterpreter(
        module,
        InterpreterBindings.with_memory_and_functions(wasi_ctx_t3.guest_memory, funcs_t3),
        bump_allocator=runtime_engine.bump_allocator,
        execution_plugin=jit_runtime,
        yield_threshold=yield_threshold,
    )

    t3_samples_ms: list[float] = []
    render_output_t3 = ""
    for iteration in range(warmup + repeats):
        if iteration == warmup:
            runtime_engine.idle_hook()
        t0_t3 = time.perf_counter()
        interp_t3.call(main_fn, [WIDTH, HEIGHT]).unwrap()
        t1_t3 = time.perf_counter()
        frame = sysv_t3.transport.drain_output().decode("utf-8", errors="replace")
        if iteration == 0:
            render_output_t3 = frame
        else:
            assert frame == render_output_t3
        if iteration >= warmup:
            t3_samples_ms.append((t1_t3 - t0_t3) * 1000)
    t3_time_ms = statistics.median(t3_samples_ms)
    t3_rays_per_sec = total_rays / (t3_time_ms / 1000.0) if t3_time_ms > 0 else 0
    speedup_ratio = native_time_ms / t3_time_ms if t3_time_ms > 0 else 1.0

    # Differential Check
    assert python_output == native_output == render_output_t3, (
        "Python, C++ interpreter, and hybrid JIT outputs must match byte-for-byte: "
        f"lengths={len(python_output)}/{len(native_output)}/{len(render_output_t3)}, "
        f"prefixes={python_output[:80]!r}/{native_output[:80]!r}/{render_output_t3[:80]!r}"
    )
    output_bytes = len(native_output.encode("utf-8"))
    assert output_bytes == (WIDTH + 1) * HEIGHT

    jit_runtime.close()

    # Collect diagnostic path counters after the timed run so profiling code
    # does not contribute to the reported execution time.
    diagnostic_engine = RuntimeStatsEngine(
        jit_runtime=JITRuntimeManager(reserve_native_region),
        debug=debug,
        collect_runtime_stats=True,
    )
    # JIT cache references belong to one manager and are stored in block metadata.
    diagnostic_module = parse_standalone(memoryview(wasm_bytes))
    diagnostic_main_fn = diagnostic_module.export_func_index("main")
    diagnostic_engine.register_module_blocks(diagnostic_module)
    sysv_diagnostic = System()
    wasi_diagnostic = WasiHostContext.create_default(sysv_diagnostic)
    sysv_diagnostic.start_hal_driver(
        DummyDriver(sysv_diagnostic.pool, transport=sysv_diagnostic.transport),
        FB_URI_HAL_STDOUT,
    ).unwrap()
    funcs_diagnostic = wasi_diagnostic.build_interpreter_host_functions(diagnostic_module)
    diagnostic_module.init_memory_data(wasi_diagnostic.guest_memory, ())
    interp_diagnostic = NativeInterpreter(
        diagnostic_module,
        InterpreterBindings.with_memory_and_functions(
            wasi_diagnostic.guest_memory, funcs_diagnostic
        ),
        bump_allocator=diagnostic_engine.bump_allocator,
    )
    diagnostic_engine.call(interp_diagnostic, diagnostic_main_fn, [WIDTH, HEIGHT]).unwrap()
    diagnostic_output = sysv_diagnostic.transport.drain_output().decode("utf-8", errors="replace")
    assert diagnostic_output == render_output_t3
    assert diagnostic_engine.stat_jit_invocations > 0

    result: dict[str, int | float] = {
        "width": WIDTH,
        "height": HEIGHT,
        "total_rays": total_rays,
        "hit_pixels": hit_pixels,
        "output_bytes": output_bytes,
        "python_interpreter_time_ms": python_time_ms,
        "native_interpreter_time_ms": native_time_ms,
        "t2_time_ms": native_time_ms,
        "t3_time_ms": t3_time_ms,
        "python_interpreter_rays_per_sec": (
            total_rays / (python_time_ms / 1000.0) if python_time_ms > 0 else 0
        ),
        "native_interpreter_rays_per_sec": (
            total_rays / (native_time_ms / 1000.0) if native_time_ms > 0 else 0
        ),
        "t2_rays_per_sec": (total_rays / (native_time_ms / 1000.0) if native_time_ms > 0 else 0),
        "t3_rays_per_sec": t3_rays_per_sec,
        "speedup_ratio": speedup_ratio,
        "runtime_profile_stats_enabled": 1,
    }
    result.update(
        {
            "interp_blocks": diagnostic_engine.stat_interp_steps,
            "jit_invocations": diagnostic_engine.stat_jit_invocations,
            "native_dispatch_trace_transitions": (
                diagnostic_engine.stat_native_dispatch_trace_transitions
            ),
            "trace_exits_to_interp": diagnostic_engine.stat_trace_exits_to_interp,
        }
    )
    diagnostic_engine.jit_runtime.close()
    return result


def main():
    debug = "--debug" in sys.argv
    print("=" * 80)
    print("      [Benchmark 4/4] 3D Ambient Occlusion Raytracing (AO-Bench)      ")
    print("=" * 80)
    res = run_aobench(debug=debug)
    print(
        f"  * Resolution:               {res['width']} x {res['height']} ({res['total_rays']:,} total rays)"
    )
    print(f"  * Python reference interpreter: {res['python_interpreter_time_ms']:.2f} ms")
    print(
        f"  * C++ threaded interpreter:    {res['native_interpreter_time_ms']:.2f} ms  "
        f"({res['native_interpreter_rays_per_sec']:,.0f} Rays / Sec)"
    )
    print(
        f"  * Tier 3 (Hybrid + JIT):    {res['t3_time_ms']:.2f} ms  ({res['t3_rays_per_sec']:,.0f} Rays / Sec)"
    )
    if res["speedup_ratio"] >= 1.0:
        print(f"  * JIT vs C++ interpreter:   {res['speedup_ratio']:.2f}x faster")
    else:
        print(f"  * JIT vs C++ interpreter:   {1.0 / res['speedup_ratio']:.2f}x slower")
    if res["runtime_profile_stats_enabled"]:
        print(f"  * JIT trace transitions: {res['native_dispatch_trace_transitions']:,}")
    else:
        print("  * JIT trace transitions: runtime stats not collected")
    print("=" * 80)
    print("[PASS] 3D Ambient Occlusion benchmark completed successfully.")


if __name__ == "__main__":
    main()
