"""
experiments/pysim/tier3_plugins/debugger/gdb_server.py
GDB Remote Serial Protocol (RSP) server for Fireball Hypervisor.
Provides replaceable physical transport handling, packet frame encoding/decoding,
ACK/NACK negotiation, and execution dispatch to GDBRspProtocol.
"""

from __future__ import annotations

import threading
from collections.abc import Callable, Generator, Mapping

from scheduler import ChannelAction
from tier2_runtime.interpreter.execution_context import DebugExecutionView
from tier2_runtime.wasm.module import BasicBlock
from tier3_platform.drivers.debugger.transport import (
    DebuggerConnection,
    DebuggerSink,
    SocketDebuggerSink,
)
from tier3_plugins.debugger.debugger import DebuggerManager, GDBRspProtocol


class GDBServer:
    """RSP server using an injected Tier 3 physical debugger transport."""

    __slots__ = ("_client_sock", "_running", "_thread", "actual_port", "dbg", "rsp", "transport")

    def __init__(
        self,
        dbg: DebuggerManager,
        transport: DebuggerSink,
    ):
        self.dbg = dbg
        self.rsp = GDBRspProtocol(dbg)
        self.transport = transport
        self._client_sock: DebuggerConnection | None = None
        self._thread: threading.Thread | None = None
        self._running = False
        self.actual_port: int = 0

    @classmethod
    def with_socket_transport(
        cls, dbg: DebuggerManager, host: str = "127.0.0.1", port: int = 0
    ) -> GDBServer:
        """Create a server using the standard host TCP socket transport."""
        return cls(dbg, SocketDebuggerSink(host, port))

    def bind_socket(self) -> int:
        """Binds the injected debugger transport and returns its endpoint ID."""
        self.actual_port = self.transport.bind()
        self._running = True
        return self.actual_port

    def start(
        self, current_pc: int, ctx: DebugExecutionView, blocks: Mapping[int, BasicBlock] | None
    ) -> int:
        """Starts a blocking transport loop in a background thread."""
        port = self.bind_socket()
        self._thread = threading.Thread(
            target=self._server_loop,
            args=(current_pc, ctx, blocks),
            daemon=True,
            name="GDBServerThread",
        )
        self._thread.start()
        return port

    def _flush_tx_nonblocking(self, tx_buffer: bytearray) -> None:
        if tx_buffer and self._client_sock:
            try:
                sent = self._client_sock.send(memoryview(tx_buffer))
                del tx_buffer[:sent]
            except (BlockingIOError, TimeoutError):
                pass

    def _recv_nonblocking_chunk(self) -> tuple[bool, str]:
        assert self._client_sock is not None
        try:
            data = self._client_sock.recv(4096)
        except (BlockingIOError, TimeoutError):
            return False, ""
        except OSError:
            return True, ""
        if not data:
            return True, ""
        return False, data.decode("latin1")

    def _recv_blocking_chunk(self) -> tuple[bool, str]:
        assert self._client_sock is not None
        try:
            data = self._client_sock.recv(4096)
        except TimeoutError:
            return False, ""
        except OSError:
            return True, ""
        if not data:
            return True, ""
        return False, data.decode("latin1")

    def _dispatch_rx_buffer(
        self,
        buffer: str,
        current_pc: int,
        ctx: DebugExecutionView,
        blocks: Mapping[int, BasicBlock] | None,
        send_fn: Callable[[bytes], None],
    ) -> tuple[str, int]:
        while buffer.find("$") >= 0 and buffer.find("#") >= 0:
            dollar_idx = buffer.index("$")
            hash_idx = buffer.find("#", dollar_idx)
            if hash_idx == -1 or len(buffer) < hash_idx + 3:
                break
            packet_str = buffer[dollar_idx : hash_idx + 3]
            buffer = buffer[hash_idx + 3 :]
            if not self.rsp.is_valid_packet(packet_str):
                send_fn(b"-")
                continue
            send_fn(b"+")
            response, current_pc = self.rsp.handle_packet(packet_str, current_pc, ctx, blocks)
            if response:
                send_fn(response.encode("latin1"))
        return buffer, current_pc

    def run_task(
        self, start_pc: int, ctx: DebugExecutionView, blocks: Mapping[int, BasicBlock] | None
    ) -> Generator[tuple[ChannelAction, None], None, None]:
        """
        COOS cooperative task coroutine for GDBServer.
        Listens and processes RSP packets asynchronously using a non-blocking sink
        and yields execution back to COOS scheduler when waiting for I/O.
        """
        self.bind_socket()
        self.transport.set_nonblocking(True)
        current_pc = start_pc
        buffer = ""
        tx_buffer = bytearray()
        try:
            while self._running and self._client_sock is None:
                client = self.transport.accept()
                if client is not None:
                    client.setblocking(False)
                    self._client_sock = client
                    self.dbg.attach()
                    break
                yield (ChannelAction.YIELD, None)

            while self._running and self._client_sock is not None:
                self._flush_tx_nonblocking(tx_buffer)
                closed, chunk = self._recv_nonblocking_chunk()
                if closed:
                    break
                if chunk:
                    buffer, current_pc = self._dispatch_rx_buffer(
                        buffer + chunk, current_pc, ctx, blocks, tx_buffer.extend
                    )
                self._flush_tx_nonblocking(tx_buffer)
                yield (ChannelAction.YIELD, None)
        finally:
            self.stop()

    def stop(self) -> None:
        """Stops the server and closes the injected connection and transport."""
        self._running = False
        if self._client_sock:
            self._client_sock.close()
            self._client_sock = None
        self.transport.close()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=1.0)

    def _accept_blocking(self) -> bool:
        self.transport.set_nonblocking(False)
        while self._running:
            client = self.transport.accept()
            if client is not None:
                client.setblocking(True)
                self._client_sock = client
                return True
        return False

    def _server_loop(
        self, start_pc: int, ctx: DebugExecutionView, blocks: Mapping[int, BasicBlock] | None
    ) -> None:
        """Accepts a client connection and processes RSP packets until disconnected."""
        try:
            if not self._accept_blocking():
                return
            current_pc = start_pc
            self.dbg.attach()
            buffer = ""
            while self._running:
                closed, chunk = self._recv_blocking_chunk()
                if closed:
                    break
                if chunk:
                    buffer, current_pc = self._dispatch_rx_buffer(
                        buffer + chunk, current_pc, ctx, blocks, self._send_all
                    )
        except OSError:
            pass
        finally:
            if self._client_sock is not None:
                self._client_sock.close()
                self._client_sock = None
            self.transport.close()
            self.dbg.detach()

    def _send_all(self, data: bytes) -> None:
        """Send a complete response through an injected connection sink."""
        assert self._client_sock is not None
        remaining = memoryview(data)
        while remaining:
            sent = self._client_sock.send(memoryview(remaining))
            assert sent > 0, "Debugger transport returned a zero-byte send"
            remaining = remaining[sent:]
