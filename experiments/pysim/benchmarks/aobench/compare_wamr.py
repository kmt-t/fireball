"""Compare release Fireball engines with a pinned WAMR Fast Interpreter build."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import statistics
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import TypedDict, cast

_ROOT = Path(__file__).resolve().parents[4]
_BENCH = Path(__file__).resolve().parent
_ENGINES = ("interpreter", "jit", "wamr")


class PerfCounterMeasurement(TypedDict):
    cycles_per_frame: float
    instructions_per_frame: float
    branches_per_frame: float
    branch_misses_per_frame: float
    ipc: float
    branch_miss_rate: float


class ProcessMeasurement(TypedDict):
    engine: str
    width: int
    height: int
    warmup: int
    repeats: int
    samples_ms: list[float]
    median_ms: float
    frame_bytes: int
    frame_sha256: str
    wasm_sha256: str
    trial: int
    perf: PerfCounterMeasurement


class SlopeFit(TypedDict):
    slope_ns_per_pixel: float
    intercept_ms: float
    r_squared: float
    points: int


class CounterSlopeFit(TypedDict):
    slope_per_pixel: float
    intercept_per_frame: float
    r_squared: float
    points: int


class EngineStats(TypedDict):
    raw_count: int
    filtered_count: int
    outliers_removed: int
    median_ms: float
    iqr_ms: float
    min_ms: float
    max_ms: float


class ResolutionMeasurement(TypedDict):
    width: int
    height: int
    pixels: int
    processes: list[ProcessMeasurement]
    stats: dict[str, EngineStats]
    perf_median: dict[str, PerfCounterMeasurement]
    frame_sha256: str


class ComparisonReport(TypedDict):
    started_at: str
    cpu: str
    cpu_affinity: int
    python: str
    platform: str
    engines: list[str]
    trials: int
    warmup: int
    repeats: int
    yield_threshold: int
    compiler: str
    native_flags: list[str]
    wamr_commit: str
    wamr_build_options: dict[str, str]
    wamr_compile_definitions: str
    wamr_compile_flags: str
    wamr_link_command: str
    source_sha256: dict[str, str]
    library_sha256: dict[str, str]
    timing: str
    host_io: str
    resolutions: list[ResolutionMeasurement]
    slope_fits: dict[str, SlopeFit]
    slope_ratios: dict[str, float]
    cycles_slope_fits: dict[str, CounterSlopeFit]
    instructions_slope_fits: dict[str, CounterSlopeFit]
    cycles_slope_ratios: dict[str, float]
    instructions_slope_ratios: dict[str, float]


def _file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _summarize_samples(samples: list[float]) -> EngineStats:
    """Remove Tukey 1.5*IQR outliers across all pooled samples and summarize."""
    assert len(samples) >= 4
    ordered = sorted(samples)
    q1, _, q3 = statistics.quantiles(ordered, n=4)
    iqr = q3 - q1
    lower = q1 - 1.5 * iqr
    upper = q3 + 1.5 * iqr
    filtered = [x for x in ordered if lower <= x <= upper]
    if not filtered:
        filtered = ordered
    if len(filtered) >= 4:
        fq1, _, fq3 = statistics.quantiles(filtered, n=4)
        filtered_iqr = fq3 - fq1
    else:
        filtered_iqr = filtered[-1] - filtered[0]
    return EngineStats(
        raw_count=len(ordered),
        filtered_count=len(filtered),
        outliers_removed=len(ordered) - len(filtered),
        median_ms=statistics.median(filtered),
        iqr_ms=filtered_iqr,
        min_ms=filtered[0],
        max_ms=filtered[-1],
    )


def _fit_slope(points: list[tuple[int, float]]) -> SlopeFit:
    """Fit median_ms = slope_ms_per_pixel * pixels + intercept_ms via OLS."""
    assert len(points) >= 2
    xs = [float(p[0]) for p in points]
    ys = [p[1] for p in points]
    mean_x = statistics.fmean(xs)
    mean_y = statistics.fmean(ys)
    ss_xx = sum((x - mean_x) ** 2 for x in xs)
    assert ss_xx > 0.0
    ss_xy = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True))
    slope_ms_per_pixel = ss_xy / ss_xx
    intercept_ms = mean_y - slope_ms_per_pixel * mean_x
    ss_tot = sum((y - mean_y) ** 2 for y in ys)
    ss_res = sum(
        (y - (slope_ms_per_pixel * x + intercept_ms)) ** 2 for x, y in zip(xs, ys, strict=True)
    )
    r_squared = 1.0 - (ss_res / ss_tot) if ss_tot > 0.0 else 1.0
    return SlopeFit(
        slope_ns_per_pixel=slope_ms_per_pixel * 1_000_000.0,
        intercept_ms=intercept_ms,
        r_squared=r_squared,
        points=len(points),
    )


def _fit_counter_slope(points: list[tuple[int, float]]) -> CounterSlopeFit:
    """Fit counter_per_frame = slope_per_pixel * pixels + intercept_per_frame via OLS."""
    assert len(points) >= 2
    xs = [float(p[0]) for p in points]
    ys = [p[1] for p in points]
    mean_x = statistics.fmean(xs)
    mean_y = statistics.fmean(ys)
    ss_xx = sum((x - mean_x) ** 2 for x in xs)
    assert ss_xx > 0.0
    ss_xy = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True))
    slope = ss_xy / ss_xx
    intercept = mean_y - slope * mean_x
    ss_tot = sum((y - mean_y) ** 2 for y in ys)
    ss_res = sum((y - (slope * x + intercept)) ** 2 for x, y in zip(xs, ys, strict=True))
    r_squared = 1.0 - (ss_res / ss_tot) if ss_tot > 0.0 else 1.0
    return CounterSlopeFit(
        slope_per_pixel=slope,
        intercept_per_frame=intercept,
        r_squared=r_squared,
        points=len(points),
    )


def _run_worker_with_perf(
    command: list[str], repeats: int
) -> tuple[ProcessMeasurement, PerfCounterMeasurement]:
    """Run one worker under perf stat gated by control/ack FIFOs."""
    with tempfile.TemporaryDirectory(prefix="pysim-perf-") as tmpdir:
        control_path = Path(tmpdir) / "control"
        ack_path = Path(tmpdir) / "ack"
        os.mkfifo(control_path)
        os.mkfifo(ack_path)
        control_fd = os.open(control_path, os.O_RDWR)
        ack_fd = os.open(ack_path, os.O_RDWR)
        try:
            perf_cmd = [
                "perf",
                "stat",
                "-D",
                "-1",
                "-e",
                "cycles:u,instructions:u,branches:u,branch-misses:u",
                "-x",
                ",",
                f"--control=fd:{control_fd},{ack_fd}",
                "--",
                *command,
                "--perf-control-fifo",
                str(control_path),
                "--perf-ack-fifo",
                str(ack_path),
            ]
            completed = subprocess.run(
                perf_cmd,
                capture_output=True,
                text=True,
                pass_fds=(control_fd, ack_fd),
                check=True,
            )
        finally:
            os.close(control_fd)
            os.close(ack_fd)
    counts: dict[str, int] = {}
    for line in completed.stderr.splitlines():
        fields = line.split(",")
        if len(fields) >= 3 and fields[0].strip().isdigit():
            counts[fields[2].strip()] = int(fields[0].strip())
    cycles = counts["cycles:u"] / repeats
    instructions = counts["instructions:u"] / repeats
    branches = counts["branches:u"] / repeats
    branch_misses = counts["branch-misses:u"] / repeats
    perf_row = PerfCounterMeasurement(
        cycles_per_frame=cycles,
        instructions_per_frame=instructions,
        branches_per_frame=branches,
        branch_misses_per_frame=branch_misses,
        ipc=instructions / cycles if cycles > 0.0 else 0.0,
        branch_miss_rate=branch_misses / branches if branches > 0.0 else 0.0,
    )
    row = cast(ProcessMeasurement, json.loads(completed.stdout))
    return row, perf_row


def compare(
    build_dir: Path,
    output: Path,
    cpu: int,
    trials: int,
    engines: tuple[str, ...] = _ENGINES,
    widths: tuple[int, ...] = (64, 128, 192, 256, 320),
    warmup: int = 3,
    repeats: int = 7,
    yield_threshold: int = 0xFFFF_FFFF,
) -> None:
    """Rotate engine order, verify every frame, and retain every process sample."""
    assert trials > 0 and cpu >= 0 and warmup > 0 and repeats > 0
    assert len(engines) >= 1 and all(e in _ENGINES for e in engines)
    assert len(widths) >= 2 and all(w > 0 for w in widths)
    build_dir = build_dir.resolve()
    library = build_dir / "libiwasm.so"
    cache_lines = (build_dir / "CMakeCache.txt").read_text().splitlines()
    build_options = {
        line.split(":", 1)[0]: line.split("=", 1)[1]
        for line in cache_lines
        if line and not line.startswith(("#", "//")) and ":" in line and "=" in line
    }
    for name, value in {
        "WAMR_BUILD_INTERP": "1",
        "WAMR_BUILD_FAST_INTERP": "1",
        "WAMR_BUILD_AOT": "0",
        "WAMR_BUILD_JIT": "0",
        "WAMR_BUILD_FAST_JIT": "0",
        "WAMR_BUILD_LIBC_WASI": "1",
        "CMAKE_BUILD_TYPE": "Release",
        "CMAKE_C_FLAGS_RELEASE": "-O3 -DNDEBUG -flto=thin",
    }.items():
        assert build_options[name] == value, (name, build_options[name])
    source_paths = sorted(
        path
        for tree in ("native", "tier2_runtime", "tier3_plugins", "tier1_core")
        for path in (_ROOT / "experiments/pysim" / tree).rglob("*")
        if path.suffix in (".py", ".cxx", ".hxx", ".S", ".sh")
    )
    source_paths.extend(
        (_BENCH / name)
        for name in ("bench_native_build.py", "bench_wamr.py", "compare_wamr.py", "aobench.wasm")
    )
    source_paths.extend(
        _ROOT / name
        for name in (
            "tools/jit_stencil_gen/generate_assembly.py",
            "tools/jit_stencil_gen/abi_probe.cxx",
        )
    )
    source_hashes = {str(p.relative_to(_ROOT)): _file_hash(p) for p in source_paths}
    library_paths = (
        _ROOT / "experiments/pysim/tier2_runtime/interpreter/libnative_interpreter.so",
        _ROOT / "experiments/pysim/tier3_plugins/jit/libtrace_compiler.so",
        library,
    )
    library_hashes = {str(p): _file_hash(p) for p in library_paths}
    cpu_model = next(
        line.split(":", 1)[1].strip()
        for line in Path("/proc/cpuinfo").read_text().splitlines()
        if line.startswith("model name")
    )
    compile_flags = (build_dir / "CMakeFiles/vmlib.dir/flags.make").read_text().splitlines()
    report: ComparisonReport = {
        "started_at": datetime.now().astimezone().isoformat(),
        "cpu": cpu_model,
        "cpu_affinity": cpu,
        "python": platform.python_version(),
        "platform": platform.platform(),
        "engines": list(engines),
        "trials": trials,
        "warmup": warmup,
        "repeats": repeats,
        "yield_threshold": yield_threshold,
        "compiler": subprocess.check_output(["clang", "--version"], text=True).splitlines()[0],
        "native_flags": ["-O3", "-DNDEBUG", "-flto=thin", "-fuse-ld=lld"],
        "wamr_commit": subprocess.check_output(
            ["git", "-C", str(_ROOT / "third_party/wasm-micro-runtime"), "rev-parse", "HEAD"],
            text=True,
        ).strip(),
        "wamr_build_options": {
            key: value
            for key, value in build_options.items()
            if key.startswith("WAMR_")
            or key
            in (
                "CMAKE_BUILD_TYPE",
                "CMAKE_C_FLAGS",
                "CMAKE_C_FLAGS_RELEASE",
                "CMAKE_C_COMPILER",
                "CMAKE_SHARED_LINKER_FLAGS",
                "BUILD_SHARED_LIBS",
            )
        },
        "source_sha256": source_hashes,
        "library_sha256": library_hashes,
        "wamr_compile_definitions": next(
            line for line in compile_flags if line.startswith("C_DEFINES =")
        ),
        "wamr_compile_flags": next(line for line in compile_flags if line.startswith("C_FLAGS =")),
        "wamr_link_command": (build_dir / "CMakeFiles/vmlib.dir/link.txt").read_text().strip(),
        "timing": "NativeInterpreter.call() or wasm_runtime_call_wasm(); no load/setup/hash",
        "host_io": "Fireball Python WASI/HAL/StreamTransport; WAMR C WASI/memfd",
        "resolutions": [],
        "slope_fits": {},
        "slope_ratios": {},
        "cycles_slope_fits": {},
        "instructions_slope_fits": {},
        "cycles_slope_ratios": {},
        "instructions_slope_ratios": {},
    }
    for width in widths:
        rows: list[ProcessMeasurement] = []
        for trial in range(trials):
            offset = trial % len(engines)
            order = engines[offset:] + engines[:offset]
            for engine in order:
                worker = _BENCH / ("bench_wamr.py" if engine == "wamr" else "bench_native_build.py")
                options = (
                    ["--library", str(library)]
                    if engine == "wamr"
                    else ["--engine", engine, "--yield-threshold", str(yield_threshold)]
                )
                command = [
                    "taskset",
                    "-c",
                    str(cpu),
                    sys.executable,
                    str(worker),
                    *options,
                    "--width",
                    str(width),
                    "--warmup",
                    str(warmup),
                    "--repeats",
                    str(repeats),
                ]
                row, perf_row = _run_worker_with_perf(command, repeats)
                row["perf"] = perf_row
                assert row["engine"] == engine and row["width"] == width
                assert len(row["samples_ms"]) == repeats and row["frame_bytes"] == (width + 1) * (
                    width * 9 // 16
                )
                row["trial"] = trial + 1
                rows.append(row)
                print(
                    f"{width}x{row['height']} trial={trial + 1} {engine}: {row['median_ms']:.3f} ms"
                    f" | {perf_row['cycles_per_frame'] / 1e6:.2f}M cyc"
                    f" / {perf_row['instructions_per_frame'] / 1e6:.2f}M insn"
                    f" (IPC={perf_row['ipc']:.2f})",
                    flush=True,
                )
        assert len({row["frame_sha256"] for row in rows}) == 1
        assert len({row["wasm_sha256"] for row in rows}) == 1
        pooled_stats = {
            engine: _summarize_samples(
                [sample for row in rows if row["engine"] == engine for sample in row["samples_ms"]]
            )
            for engine in engines
        }
        perf_median: dict[str, PerfCounterMeasurement] = {}
        for engine in engines:
            perf_rows = [row["perf"] for row in rows if row["engine"] == engine]
            cyc = statistics.median([p["cycles_per_frame"] for p in perf_rows])
            insn = statistics.median([p["instructions_per_frame"] for p in perf_rows])
            br = statistics.median([p["branches_per_frame"] for p in perf_rows])
            brm = statistics.median([p["branch_misses_per_frame"] for p in perf_rows])
            perf_median[engine] = PerfCounterMeasurement(
                cycles_per_frame=cyc,
                instructions_per_frame=insn,
                branches_per_frame=br,
                branch_misses_per_frame=brm,
                ipc=insn / cyc if cyc > 0.0 else 0.0,
                branch_miss_rate=brm / br if br > 0.0 else 0.0,
            )
        height = width * 9 // 16
        report["resolutions"].append(
            ResolutionMeasurement(
                width=width,
                height=height,
                pixels=width * height,
                processes=rows,
                stats=pooled_stats,
                perf_median=perf_median,
                frame_sha256=rows[0]["frame_sha256"],
            )
        )
    for engine in engines:
        points = [
            (res["pixels"], res["stats"][engine]["median_ms"]) for res in report["resolutions"]
        ]
        report["slope_fits"][engine] = _fit_slope(points)
        cyc_pts = [
            (res["pixels"], res["perf_median"][engine]["cycles_per_frame"])
            for res in report["resolutions"]
        ]
        insn_pts = [
            (res["pixels"], res["perf_median"][engine]["instructions_per_frame"])
            for res in report["resolutions"]
        ]
        report["cycles_slope_fits"][engine] = _fit_counter_slope(cyc_pts)
        report["instructions_slope_fits"][engine] = _fit_counter_slope(insn_pts)
    if "interpreter" in report["slope_fits"] and "wamr" in report["slope_fits"]:
        report["slope_ratios"]["interpreter_wamr"] = (
            report["slope_fits"]["interpreter"]["slope_ns_per_pixel"]
            / report["slope_fits"]["wamr"]["slope_ns_per_pixel"]
        )
        report["cycles_slope_ratios"]["interpreter_wamr"] = (
            report["cycles_slope_fits"]["interpreter"]["slope_per_pixel"]
            / report["cycles_slope_fits"]["wamr"]["slope_per_pixel"]
        )
        report["instructions_slope_ratios"]["interpreter_wamr"] = (
            report["instructions_slope_fits"]["interpreter"]["slope_per_pixel"]
            / report["instructions_slope_fits"]["wamr"]["slope_per_pixel"]
        )
    if "jit" in report["slope_fits"] and "interpreter" in report["slope_fits"]:
        report["slope_ratios"]["jit_interpreter"] = (
            report["slope_fits"]["jit"]["slope_ns_per_pixel"]
            / report["slope_fits"]["interpreter"]["slope_ns_per_pixel"]
        )
        report["cycles_slope_ratios"]["jit_interpreter"] = (
            report["cycles_slope_fits"]["jit"]["slope_per_pixel"]
            / report["cycles_slope_fits"]["interpreter"]["slope_per_pixel"]
        )
        report["instructions_slope_ratios"]["jit_interpreter"] = (
            report["instructions_slope_fits"]["jit"]["slope_per_pixel"]
            / report["instructions_slope_fits"]["interpreter"]["slope_per_pixel"]
        )
    if "jit" in report["slope_fits"] and "wamr" in report["slope_fits"]:
        report["slope_ratios"]["jit_wamr"] = (
            report["slope_fits"]["jit"]["slope_ns_per_pixel"]
            / report["slope_fits"]["wamr"]["slope_ns_per_pixel"]
        )
        report["cycles_slope_ratios"]["jit_wamr"] = (
            report["cycles_slope_fits"]["jit"]["slope_per_pixel"]
            / report["cycles_slope_fits"]["wamr"]["slope_per_pixel"]
        )
        report["instructions_slope_ratios"]["jit_wamr"] = (
            report["instructions_slope_fits"]["jit"]["slope_per_pixel"]
            / report["instructions_slope_fits"]["wamr"]["slope_per_pixel"]
        )
    assert source_hashes == {str(p.relative_to(_ROOT)): _file_hash(p) for p in source_paths}
    assert library_hashes == {str(p): _file_hash(p) for p in library_paths}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print("\n--- Resolution Summary (IQR-filtered pooled samples) ---")
    for res in report["resolutions"]:
        parts = [
            f"{eng}: {res['stats'][eng]['median_ms']:.3f}ms "
            f"(IQR={res['stats'][eng]['iqr_ms']:.3f}ms, "
            f"kept={res['stats'][eng]['filtered_count']}/{res['stats'][eng]['raw_count']})"
            for eng in engines
        ]
        ratio_str = (
            f" | fb/wamr={res['stats']['interpreter']['median_ms'] / res['stats']['wamr']['median_ms']:.3f}x"
            if "interpreter" in res["stats"] and "wamr" in res["stats"]
            else ""
        )
        print(f"  {res['width']}x{res['height']}: " + ", ".join(parts) + ratio_str)
    print("\n--- Slope Summary (time vs pixels) ---")
    for engine in engines:
        fit = report["slope_fits"][engine]
        print(
            f"  {engine:12s}: {fit['slope_ns_per_pixel']:8.2f} ns/px  "
            f"(intercept={fit['intercept_ms']:.3f} ms, R^2={fit['r_squared']:.6f})"
        )
    for name, ratio in report["slope_ratios"].items():
        print(f"  slope ratio ({name}): {ratio:.4f}x")
    print("\n--- Hardware Counter Slope Summary (per pixel) ---")
    for engine in engines:
        cfit = report["cycles_slope_fits"][engine]
        ifit = report["instructions_slope_fits"][engine]
        print(
            f"  {engine:12s}: {cfit['slope_per_pixel']:9.1f} cycles/px (R^2={cfit['r_squared']:.6f}) | "
            f"{ifit['slope_per_pixel']:9.1f} insns/px (R^2={ifit['r_squared']:.6f})"
        )
    for name, ratio in report["cycles_slope_ratios"].items():
        print(f"  cycles slope ratio ({name}): {ratio:.4f}x")
    for name, ratio in report["instructions_slope_ratios"].items():
        print(f"  instructions slope ratio ({name}): {ratio:.4f}x")
    print(f"Saved: {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wamr-build", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cpu", type=int, default=2)
    parser.add_argument("--trials", type=int, default=3)
    parser.add_argument("--engines", nargs="+", choices=_ENGINES, default=list(_ENGINES))
    parser.add_argument("--widths", nargs="+", type=int, default=[64, 128, 192, 256, 320])
    parser.add_argument("--warmup", type=int, default=3)
    parser.add_argument("--repeats", type=int, default=7)
    parser.add_argument("--yield-threshold", type=int, default=0xFFFF_FFFF)
    args = parser.parse_args()
    compare(
        args.wamr_build,
        args.output,
        args.cpu,
        args.trials,
        engines=tuple(args.engines),
        widths=tuple(args.widths),
        warmup=args.warmup,
        repeats=args.repeats,
        yield_threshold=args.yield_threshold,
    )
