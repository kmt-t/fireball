from __future__ import annotations

from pathlib import Path

_PYSIM_DIR = Path(__file__).resolve().parent
while not (_PYSIM_DIR / "tier1_core").is_dir():
    _PYSIM_DIR = _PYSIM_DIR.parent


"""Integration Scenario 8: Python Interpreter storage examples and TCP RSP plumbing.

Checks the selected globals, locals, linear-memory loads/stores and growth in
this script. It does not establish exhaustive opcode coverage or JIT differential
execution. The TCP session uses statically composed native hooks and live execution state.
"""

# Calculation uses the Python Interpreter, not a JIT differential execution.

import socket
import time

import wasmtime
from qa.private.debugger_support import make_debug_execution
from qa.private.runtime_test_driver import RuntimeEngineDebugDriver
from qa.shared.reference_interpreter import ReferenceInterpreter as Interpreter
from qa.shared.runtime_support import instruction_blocks
from system import System
from tier2_runtime.interpreter.interpreter import InterpreterBindings
from tier2_runtime.wasm.reader import parse_standalone
from tier3_platform.drivers.wasi.context import WasiHostContext
from tier3_plugins.debugger.debugger import DebuggerManager
from tier3_plugins.debugger.gdb_server import GDBServer

SCENARIO8_WAT = """
(module
  (memory (export "memory") 1)
  ;; Mutable Globals
  (global $g_counter (mut i32) (i32.const 100))
  (global $g_multiplier (mut i32) (i32.const 3))
  (global $g_flag (mut i32) (i32.const 1))
  ;; 1. Memory Store & Load Full-Width Test
  (func (export "test_memory_widths") (result i32)
    (local $val8_u i32)
    (local $val8_s i32)
    (local $val16_u i32)
    (local $val16_s i32)
    (local $val32 i32)
    ;; Store 8-bit (0xFE = 254 unsigned, -2 signed) at offset 100
    (i32.store8 (i32.const 100) (i32.const 254))
    (local.set $val8_u (i32.load8_u (i32.const 100)))
    (local.set $val8_s (i32.load8_s (i32.const 100)))
    ;; Store 16-bit (0xFFF0 = 65520 unsigned, -16 signed) at offset 104
    (i32.store16 (i32.const 104) (i32.const 65520))
    (local.set $val16_u (i32.load16_u (i32.const 104)))
    (local.set $val16_s (i32.load16_s (i32.const 104)))
    ;; Store 32-bit (0x12345678) at offset 108
    (i32.store (i32.const 108) (i32.const 305419896))
    (local.set $val32 (i32.load (i32.const 108)))
    ;; Sum checks: val8_u (254) + val8_s (-2) + val16_u (65520) + val16_s (-16) + (val32 == 305419896 ? 1 : 0)
    ;; = 252 + 65504 + 1 = 65757
    (i32.add
      (i32.add (local.get $val8_u) (local.get $val8_s))
      (i32.add
        (i32.add (local.get $val16_u) (local.get $val16_s))
        (i32.eq (local.get $val32) (i32.const 305419896))
      )
    )
  )
  ;; 2. Globals & local.tee Comprehensive Pipeline
  (func (export "pipeline_process") (param $count i32) (param $base_ptr i32) (result i32)
    (local $i i32)
    (local $acc i32)
    (local $ptr i32)
    (local $cur_val i32)
    (local.set $i (i32.const 0))
    (local.set $acc (global.get $g_counter))
    (local.set $ptr (local.get $base_ptr))
    (block $b_exit
      (loop $l_loop
        (br_if $b_exit (i32.ge_s (local.get $i) (local.get $count)))
        ;; Read item from memory, multiply by $g_multiplier, accumulate
        (local.set $cur_val (i32.load (local.get $ptr)))
        (local.set $acc
          (i32.add
            (local.get $acc)
            (i32.mul (local.get $cur_val) (global.get $g_multiplier))
          )
        )
        ;; Advance pointer and increment counter
        (local.set $ptr (i32.add (local.get $ptr) (i32.const 4)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l_loop)
      )
    )
    ;; Update global counter with new accumulated value
    (global.set $g_counter (local.get $acc))
    (local.get $acc)
  )
)
"""


class GDBClientHelper:
    """Helper client to simulate a real GDB debugger communicating over RSP."""

    def __init__(self, host: str, port: int):
        self.sock = socket.create_connection((host, port), timeout=3.0)
        self.sock.settimeout(3.0)

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def send_raw_packet(self, payload: str) -> str:
        cksum = sum(ord(c) for c in payload) % 256
        wire_data = f"${payload}#{cksum:02x}".encode("latin1")
        self.sock.sendall(wire_data)
        buf = ""
        while True:
            dollar = buf.find("$")
            hash_end = buf.find("#", dollar) if dollar >= 0 else -1
            if hash_end >= 0 and len(buf) >= hash_end + 3:
                break
            chunk = self.sock.recv(1024).decode("latin1")
            if not chunk:
                break
            buf += chunk

        buf = buf.removeprefix("+")

        if "$" in buf and "#" in buf:
            dollar_idx = buf.index("$")
            hash_idx = buf.find("#", dollar_idx)
            response_payload = buf[dollar_idx + 1 : hash_idx]
            assert len(buf) >= hash_idx + 3, "incomplete RSP checksum"
            assert (
                int(buf[hash_idx + 1 : hash_idx + 3], 16)
                == sum(response_payload.encode("latin1")) % 256
            ), "incorrect RSP checksum"
            self.sock.sendall(b"+")
            return response_payload
        return ""


def test_scenario_comprehensive_storage_and_debugger():
    """TEST-INT-70, TEST-INT-71, TEST-INT-72, TEST-INT-73: full-width memory, global pipeline, and RSP storage mutation."""
    print("[*] Running Scenario 8: Comprehensive Storage (Globals/Locals/Memory) & GDB Debugger...")
    wasm_bytes = bytes(wasmtime.wat2wasm(SCENARIO8_WAT))
    module = parse_standalone(wasm_bytes)
    # -------------------------------------------------------------------------
    # Phase 1: Pure WASM Interpreter Verification (Memory Widths & Sign/Zero Extension)
    # -------------------------------------------------------------------------
    sysv = System()
    wasi_ctx = WasiHostContext.create_default(sysv)
    host_funcs = wasi_ctx.build_interpreter_host_functions(module)
    module.init_memory_data(wasi_ctx.guest_memory, ())
    interp = Interpreter.with_module_allocator(
        module, InterpreterBindings.with_memory_and_functions(wasi_ctx.guest_memory, host_funcs)
    )
    fn_mem_test = module.export_func_index("test_memory_widths")
    res_mem = interp.call(fn_mem_test, []).unwrap()
    # 254 (u8) + (-2 s8) + 65520 (u16) + (-16 s16) + 1 (eq) = 252 + 65504 + 1 = 65757
    assert res_mem == [65757], f"Memory width calculation mismatch: {res_mem}"
    print(
        "    [Phase 1] Memory Widths (8-bit/16-bit/32-bit load/store sign/zero ext) -> 65757 [PASS]"
    )
    # -------------------------------------------------------------------------
    # Phase 2: Globals & Pipeline Process Verification
    # -------------------------------------------------------------------------
    # Populate memory at offset 200 with 5 integers: [10, 20, 30, 40, 50]
    # Total sum = 150 * 3 (multiplier) = 450 + 100 (initial global counter) = 550
    base_ptr = 200
    for idx, val in enumerate([10, 20, 30, 40, 50]):
        offset = base_ptr + idx * 4
        interp.memory[offset : offset + 4] = val.to_bytes(4, "little")

    fn_pipeline = module.export_func_index("pipeline_process")
    res_pipe1 = interp.call(fn_pipeline, [5, base_ptr]).unwrap()
    assert res_pipe1 == [550], f"Pipeline process mismatch: {res_pipe1}"
    assert interp.globals[0] == 550, f"Global counter was not updated: {interp.globals[0]}"
    print(
        "    [Phase 2] Globals & Local Storage Pipeline -> Acc=550 (Global mutated to 550) [PASS]"
    )
    # Second run with same global state: 550 + 450 = 1000
    res_pipe2 = interp.call(fn_pipeline, [5, base_ptr]).unwrap()
    assert res_pipe2 == [1000] and interp.globals[0] == 1000
    print("    [Phase 2.1] Global Mutation Persistence Across Invocations -> Acc=1000 [PASS]")
    # -------------------------------------------------------------------------
    # Phase 3: Interactive GDB RSP Socket Debugging Session on Live Storage
    # -------------------------------------------------------------------------
    # Real bytecode executes through the statically composed native interpreter.
    # Loaded block metadata supplies addresses for the breakpoint assertions.
    # block100: local.get 0, i32.const 1, i32.add, local.set 0 (next: block110)
    # block110: local.get 0, i32.const 10, i32.mul, local.set 1 (next: block120)
    # block120: local.get 1, local.set 2 (next: None / exit)
    debug_wat = """
    (module
      (func (export "f") (param i32 i32 i32 i32) (result i32)
        (block $b1
          (block $b2
            local.get 0
            i32.const 1
            i32.add
            local.set 0
          )
          local.get 0
          i32.const 10
          i32.mul
          local.set 1
        )
        local.get 1
        local.set 2
        local.get 2
        return
      )
    )
    """
    engine = RuntimeEngineDebugDriver()
    debug_mod = engine.load_wasm(bytes(wasmtime.wat2wasm(debug_wat)))
    block100, block110, block120 = instruction_blocks(debug_mod)[:3]
    blocks = {block100.head_pc: block100, block110.head_pc: block110, block120.head_pc: block120}
    # Initial context: local0 = 7, memory 256 bytes with header "STORAGE_DATA"
    live_mem = bytearray(256)
    live_mem[0:12] = b"STORAGE_DATA"
    execution = make_debug_execution(debug_mod, 0, (7, 0, 0, 0), memory=live_mem)
    dbg = DebuggerManager(engine=execution)
    server = GDBServer.with_socket_transport(dbg, host="127.0.0.1", port=0)
    ctx = execution.context
    port = server.start(current_pc=block100.head_pc, ctx=ctx, blocks=blocks)
    time.sleep(0.05)
    client = GDBClientHelper("127.0.0.1", port)
    try:
        # 1. Query halt reason
        resp = client.send_raw_packet("?")
        assert resp == "S05"
        # 2. Inspect memory (12 bytes = 0xc)
        resp = client.send_raw_packet("m0,c")
        assert bytes.fromhex(resp) == b"STORAGE_DATA"
        # 3. Read initial virtual registers
        resp = client.send_raw_packet("g")
        pc = int.from_bytes(bytes.fromhex(resp[0:8]), "little")
        l0 = int.from_bytes(bytes.fromhex(resp[32:40]), "little")
        assert pc == block100.head_pc and l0 == 7
        # 4. Set breakpoint at block110's head
        resp = client.send_raw_packet(f"Z0,{block110.head_pc:x},0")
        assert resp == "OK"
        # 5. Continue to breakpoint
        resp = client.send_raw_packet("c")
        assert resp == "S05"
        resp_g = client.send_raw_packet("g")
        pc = int.from_bytes(bytes.fromhex(resp_g[0:8]), "little")
        l0 = int.from_bytes(bytes.fromhex(resp_g[32:40]), "little")
        assert pc == block110.head_pc and l0 == 8  # 7 + 1 = 8
        # 6. Debugger mutation: Mutate local0 to 15, patch memory to "MUTATED_DATA"
        new_regs = [block110.head_pc, 0, 0, 0, 15, 0, 0] + [0] * 13
        g_payload = "G" + "".join(
            (value & 0xFFFF_FFFF).to_bytes(4, "little").hex() for value in new_regs
        )
        assert client.send_raw_packet(g_payload) == "OK"
        assert ctx.locals[0] == 15
        assert client.send_raw_packet("M0,c:4d5554415445445f44415441") == "OK"
        assert ctx.memory[0:12] == b"MUTATED_DATA"
        # 7. Debug stop after local.get 0; the multiplication remains pending
        assert client.send_raw_packet("s") == "S05"
        resp_g = client.send_raw_packet("g")
        pc = int.from_bytes(bytes.fromhex(resp_g[0:8]), "little")
        l1 = int.from_bytes(bytes.fromhex(resp_g[40:48]), "little")
        assert pc == block110.head_pc + 2 and l1 == 0
        assert tuple(ctx.stack) == (15,)
        # 8. Remove breakpoint & continue to exit
        assert client.send_raw_packet(f"z0,{block110.head_pc:x},0") == "OK"
        assert client.send_raw_packet("c") == "W00"
        assert execution.call.results == [150]
        print(
            "    [Phase 3] Live GDB Socket Debugging on Full Storage (Locals/Memory) -> OK [PASS]"
        )
        print(
            "    [PASS] Scenario 8 (Comprehensive Storage & Debugger Integration) verified completely."
        )
    finally:
        client.close()
        server.stop()


if __name__ == "__main__":
    test_scenario_comprehensive_storage_and_debugger()
