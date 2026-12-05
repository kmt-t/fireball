"""Import-path setup for the standalone PySIM benchmark entry points."""

from __future__ import annotations

import mmap
import os
import sys
from pathlib import Path


class PerfStatControl:
    """Enable perf stat hardware counters only around the selected call batch."""

    __slots__ = ("_ack_fifo", "_control_fifo")

    def __init__(self, control_fifo: str | None, ack_fifo: str | None) -> None:
        assert (control_fifo is None) == (ack_fifo is None)
        self._control_fifo = control_fifo
        self._ack_fifo = ack_fifo

    def set_enabled(self, enabled: bool) -> None:
        if self._control_fifo is None or self._ack_fifo is None:
            return

        ack_fd = os.open(self._ack_fifo, os.O_RDONLY)
        control_fd = os.open(self._control_fifo, os.O_WRONLY)
        try:
            command = b"enable\n" if enabled else b"disable\n"
            assert os.write(control_fd, command) == len(command)
            response = bytearray()
            while len(response) < 5:
                chunk = os.read(ack_fd, 5 - len(response))
                assert chunk
                response.extend(chunk)
            assert response == b"ack\n\x00"
        finally:
            os.close(control_fd)
            os.close(ack_fd)


def reserve_native_region(size: int, alignment: int) -> memoryview:
    """Provide host storage without exposing the plugin's private layout."""
    assert size > 0 and alignment > 0
    assert mmap.ALLOCATIONGRANULARITY % alignment == 0
    return memoryview(mmap.mmap(-1, size))


def configure_import_paths(pysim_dir: Path, benchmark_dir: Path) -> None:
    """Expose simulator tiers and benchmark modules in a collision-safe order."""
    import_paths = (
        pysim_dir,
        pysim_dir / "tier1_core",
        pysim_dir / "tier1_interface",
        pysim_dir / "tier2_runtime",
        pysim_dir / "tier3_plugins",
        pysim_dir / "tier3_plugins" / "jit",
        pysim_dir / "tier3_platform",
        pysim_dir / "tier3_platform" / "drivers",
        pysim_dir / "tier3_platform" / "drivers" / "debugger",
        pysim_dir / "tier3_platform" / "drivers" / "hal",
        pysim_dir / "tier3_platform" / "drivers" / "logging",
        pysim_dir / "tier3_platform" / "drivers" / "wasi",
        pysim_dir / "tier3_plugins" / "debugger",
        pysim_dir / "tier3_plugins" / "logger",
        pysim_dir / "tier3_plugins" / "profiler",
        benchmark_dir / "aobench",
        benchmark_dir / "linear_memory",
        benchmark_dir / "vmmio",
        benchmark_dir / "jit",
    )
    for import_path in reversed(import_paths):
        import_path_text = str(import_path)
        if import_path_text not in sys.path:
            sys.path.insert(0, import_path_text)
