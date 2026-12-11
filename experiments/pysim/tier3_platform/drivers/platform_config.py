"""Static platform-driver composition for pysim."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, fields

from ipc_router import Role, ServiceDescriptor
from system_containers import SequenceView
from tier1_core.printk import Printk, PrintkWriter
from tier3_platform.drivers.debugger.transport import DebuggerSink
from tier3_platform.drivers.hal.stream import StreamTransport
from tier3_platform.drivers.printk import PrintkSink
from tier3_platform.drivers.wasi.uvwasi import WasiPreview1Backend, create_uvwasi_backend


@dataclass(frozen=True, slots=True)
class PlatformDriverConfiguration:
    """Compile-time-style dependency bundle for one pysim platform build.

    ``printk`` and ``debugger_sink`` are independent physical endpoints;
    neither is implicitly redirected to the guest stdout transport.
    """

    stdout_transport: StreamTransport
    printk: Printk
    wasi_backend: WasiPreview1Backend
    debugger_sink: DebuggerSink | None = None
    stdout_uri: str = "fireball://hal/stdout/0"


# Canonical endpoint URIs for the default platform composition.
FB_URI_CORE_COOS = "fireball://core/coos/0"
FB_URI_DBG_MANAGER = "fireball://dbg/manager/0"
FB_URI_HAL_UART = "fireball://hal/uart/0"
FB_URI_HAL_STDOUT: str = next(
    str(field.default)
    for field in fields(PlatformDriverConfiguration)
    if field.name == "stdout_uri"
)
FB_URI_HAL_TIMER = "fireball://hal/timer/0"
FB_URI_HAL_GPIO = "fireball://hal/gpio/0"
FB_URI_HAL_I2C = "fireball://hal/i2c/0"
FB_URI_HAL_SPI = "fireball://hal/spi/0"

ServiceRegistry = SequenceView[tuple[str, ServiceDescriptor]]

# Sorted ROM-style endpoint registry injected into Tier 1 IPCRouter by System.
DEFAULT_PLATFORM_SERVICES: tuple[tuple[str, ServiceDescriptor], ...] = (
    (FB_URI_CORE_COOS, ServiceDescriptor(Role.CORE_SERVICE)),
    (FB_URI_DBG_MANAGER, ServiceDescriptor(Role.DEBUGGER)),
    (FB_URI_HAL_GPIO, ServiceDescriptor(Role.HAL_GPIO)),
    (FB_URI_HAL_I2C, ServiceDescriptor(Role.HAL_I2C)),
    (FB_URI_HAL_SPI, ServiceDescriptor(Role.HAL_SPI)),
    (FB_URI_HAL_STDOUT, ServiceDescriptor(Role.HAL_STDOUT)),
    (FB_URI_HAL_TIMER, ServiceDescriptor(Role.HAL_TIMER)),
    (FB_URI_HAL_UART, ServiceDescriptor(Role.HAL_UART)),
)


def create_default_platform_drivers(
    decode_record: Callable[[memoryview], str],
    printk_sink: PrintkWriter,
    debugger_sink: DebuggerSink | None = None,
) -> PlatformDriverConfiguration:
    """Create the default static driver composition with replaceable sinks."""
    stdout_transport = StreamTransport()
    return PlatformDriverConfiguration(
        stdout_transport=stdout_transport,
        printk=PrintkSink(printk_sink, decode_record),
        wasi_backend=create_uvwasi_backend(),
        debugger_sink=debugger_sink,
    )
