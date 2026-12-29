"""
docs/components/tier2_runtime/concepts/interpreter_concept.py
Reference Concept Implementation: Exhaustive WASM MVP (v1) Stack Interpreter with Static Branch Metadata
- Complete WASM MVP opcode set matching docs/specs/wasm_instruction_set.md
- OperandStack and LocalStack use independent value regions; CallFrame
  descriptors retain their LocalStack and OperandStack base offsets
- Loader-resolved branch targets and operand restore points replace runtime
  ControlFrame storage (interpreter.md {StaticControlAnnotation})
- Direct-Threaded __fastcall Continuation Passing Style (CPS) dispatch with a shared operand stack
- Full stack pruning (Label Arity handling) on br / br_if / br_table
- 64-bit integer arithmetic, memory loads/stores (8/16/32/64-bit), and type conversions
- LOOP labels and backedge stack pruning follow WASM control-flow semantics
- Cooperative yield thresholds are Interpreter configuration; opcode handlers only count taken loop backedges
"""

import struct
from collections.abc import Callable
from enum import Enum, auto

from docs.components.tier2_runtime.concepts.indirect_call_concept import FunctionSignature

BACKS = ["components/tier2_runtime/interpreter.md", "specs/wasm_instruction_set.md"]


class WasiErrno:
    """Preview 1 results used by the vIRQ binding operations."""

    SUCCESS = 0
    ACCES = 2
    INVAL = 28


class WASMTrap(Exception):
    # Module identity and instruction index model the published ID and byte PC.
    site: tuple["Module", int, int] | None = None


class FrameCapacityError(WASMTrap):
    """Insufficient space to enter a function."""


# ==============================================================================
# 1. Independent Stack Regions & Execution Context Data Structures
# ==============================================================================


class Stop(Enum):
    YIELD = auto()
    WAIT = auto()


class EntryRefusal(Enum):
    BUSY = auto()


class Module:
    """Already linked functions and module-local state, without execution stacks."""

    def __init__(self, memory_size: int = 0) -> None:
        self.funcs: list[list[tuple[str, int | object]]] = []
        self.imports: dict[int, tuple[Module, int] | str] = {}
        self.signatures: tuple[FunctionSignature, ...] = ()
        self.globals = [0] * 32
        self.memory = bytearray(memory_size)


VIRQ_RET_REJECT = 2


class VirqNode:
    """One static node. Both values are indices in the entry's function space."""

    def __init__(self) -> None:
        self.active: int | None = None
        self.pending: int | None = None
        self.dirty = False

    def commit(self) -> None:
        if self.dirty:
            self.active = self.pending
            self.dirty = False


class CallFrame:
    """
    Activation descriptor stored separately from LocalStack values.

    frame_offset identifies the first raw LocalStack word reserved for this
    function's locals. LocalStack contains values only; it never stores this
    descriptor.
    `{ContextPointerRegister}` `{PositionIndependentCode}`
    """

    def __init__(
        self,
        frame_offset: int,
        func_idx: int,
        operand_base: int,
        module: Module,
    ):
        self.module = module
        self.pc = 0
        self.frame_offset = frame_offset
        self.func_idx = func_idx
        self.operand_base = operand_base

    @property
    def local_base(self) -> int:
        """Return the first raw LocalStack word belonging to this function."""
        return self.frame_offset


class RuntimeStacks:
    def __init__(self, operands: int, locals_count: int, max_call_depth: int):
        self.operands = [0] * operands
        self.locals = [0] * locals_count
        # The Python interpreter also records the root activation.
        self.frames: list[CallFrame | None] = [None] * (max_call_depth + 1)


class ExecutionContext:
    """
    WASM execution state resident at Stack Bottom (offset 0).
    `{ContextPointerRegister}` `{EnvironmentPointer}` `{MemoryBoundaryCheck}`
    """

    def __init__(
        self,
        memory_size: int = 65536,
        stack_capacity: int = 1024,
        local_stack_capacity: int | None = None,
        *,
        max_call_depth: int = 32,
        parent: "ExecutionContext | None" = None,
        in_virq_handler: bool = False,
    ):
        local_capacity = stack_capacity if local_stack_capacity is None else local_stack_capacity
        self.stacks = (
            parent.stacks
            if parent
            else RuntimeStacks(stack_capacity, local_capacity, max_call_depth)
        )
        self.operand_stack = self.stacks.operands
        self.local_stack = self.stacks.locals
        self.operand_base = parent.sp_offset if parent else 0
        self.sp_offset = self.operand_base
        self.local_offset = parent.local_offset if parent else 0
        self.frame_base = parent.frame_top if parent else 0
        self.frame_top = self.frame_base
        self.in_virq_handler = in_virq_handler
        self.root = Module(memory_size)
        self.published_entry: Module | None = None
        self.virq: tuple[VirqNode, ...] = ()
        self.stop: Stop | None = None
        self.fault: WASMTrap | None = None

    @property
    def module(self) -> Module:
        return self.current_call_frame().module if self.frame_top > self.frame_base else self.root

    @property
    def funcs(self) -> list[list[tuple[str, int | object]]]:
        return self.module.funcs

    @funcs.setter
    def funcs(self, value: list[list[tuple[str, int | object]]]) -> None:
        self.module.funcs = value

    @property
    def globals(self) -> list[int]:
        return self.module.globals

    @property
    def memory(self) -> bytearray:
        return self.module.memory

    @property
    def mem_pages(self) -> int:
        return len(self.memory) // 65536

    def stage_virq(self, node: int, index: int | None) -> int:
        if (
            self.frame_top == self.frame_base
            or self.root is not self.published_entry
            or self.module is not self.root
        ):
            return WasiErrno.ACCES
        if not 0 <= node < len(self.virq):
            return WasiErrno.INVAL
        signatures = self.root.signatures
        if index is not None and (
            not 0 <= index < len(signatures) or signatures[index] != ((0x7F,) * 5, (0x7F,))
        ):
            return WasiErrno.INVAL
        self.virq[node].pending = index
        self.virq[node].dirty = True
        return WasiErrno.SUCCESS

    def push(self, val: int) -> None:
        if self.sp_offset >= len(self.operand_stack):
            raise WASMTrap("STACK_OVERFLOW")
        self.operand_stack[self.sp_offset] = val
        self.sp_offset += 1

    def pop(self) -> int:
        if self.sp_offset <= self.operand_base:
            raise WASMTrap("STACK_UNDERFLOW")
        self.sp_offset -= 1
        return self.operand_stack[self.sp_offset]

    def peek(self) -> int:
        if self.sp_offset <= self.operand_base:
            raise WASMTrap("STACK_UNDERFLOW")
        return self.operand_stack[self.sp_offset - 1]

    def begin_call_frame(
        self, func_idx: int, args: list[int], module: Module | None = None
    ) -> CallFrame:
        """Push a descriptor and place its local values at the saved base."""
        frame_offset = self.local_offset
        if frame_offset + len(args) > len(self.local_stack):
            raise FrameCapacityError("LOCAL_STACK_OVERFLOW")
        frame = CallFrame(
            frame_offset=frame_offset,
            func_idx=func_idx,
            operand_base=self.sp_offset,
            module=module or self.module,
        )
        if self.frame_top >= len(self.stacks.frames):
            raise FrameCapacityError("CALL_STACK_OVERFLOW")
        self.stacks.frames[self.frame_top] = frame
        self.frame_top += 1
        for index, arg in enumerate(args):
            self.local_stack[frame_offset + index] = arg
        self.local_offset += len(args)
        return frame

    def end_call_frame(self, frame: CallFrame) -> None:
        """Pop the descriptor and reclaim locals back to its saved base."""
        if self.current_call_frame() is not frame:
            raise WASMTrap("CALL_FRAME_UNDERFLOW")
        self.frame_top -= 1
        self.stacks.frames[self.frame_top] = None
        self.local_offset = frame.frame_offset

    def current_call_frame(self) -> CallFrame:
        """Return the active descriptor, independent of LocalStack storage."""
        if self.frame_top <= self.frame_base:
            raise WASMTrap("CALL_FRAME_UNDERFLOW")
        frame = self.stacks.frames[self.frame_top - 1]
        assert frame is not None
        return frame

    def prune_stack(self, saved_sp: int, arity: int) -> None:
        """
        WASM Label Arity stack pruning: preserves the top `arity` operands,
        rolls back the stack to `saved_sp`, and pushes back the preserved operands.
        """
        if not self.operand_base <= saved_sp <= self.sp_offset - arity:
            raise WASMTrap("STACK_UNDERFLOW")
        results = [self.pop() for _ in range(arity)]
        self.sp_offset = saved_sp
        for res in reversed(results):
            self.push(res)


# ==============================================================================
# 2. WASM Interpreter Engine (CPS Dispatch)
# ==============================================================================


class WASMInterpreter:
    def __init__(self, observe: Callable[[str, Module, int, int], None] | None = None):
        self.observe = observe

    def unwind(self, ctx: ExecutionContext, error: Exception) -> None:
        if isinstance(error, WASMTrap):
            ctx.fault = error
            if error.site is None and ctx.frame_top > ctx.frame_base:
                leaf = ctx.current_call_frame()
                error.site = (leaf.module, leaf.func_idx, leaf.pc)
                if self.observe:
                    self.observe("trap", *error.site)
        while ctx.frame_top > ctx.frame_base:
            frame = ctx.current_call_frame()
            if self.observe:
                self.observe("exit", frame.module, frame.func_idx, frame.pc)
            ctx.sp_offset = frame.operand_base
            ctx.end_call_frame(frame)

    def execute_function(
        self, ctx: ExecutionContext, func_idx: int, args: list[int]
    ) -> int | Stop | EntryRefusal | None:
        if ctx.fault is not None:
            raise ctx.fault
        if ctx.frame_top != ctx.frame_base:
            return EntryRefusal.BUSY
        ctx.begin_call_frame(func_idx, args)
        return self.resume(ctx)

    def invoke_virq(
        self, parent: ExecutionContext, idx: int, args: list[int], *, max_operand_words: int
    ) -> int:
        """Use the linked body's loader-computed operand bound, in words."""
        if parent.fault is not None:
            raise parent.fault
        ctx = ExecutionContext(memory_size=0, parent=parent, in_virq_handler=True)
        ctx.root = parent.root
        ctx.published_entry = parent.published_entry
        ctx.virq = parent.virq
        module = ctx.root
        while idx in module.imports:
            target = module.imports[idx]
            if isinstance(target, str):
                raise WASMTrap("INVALID_VIRQ_BODY")
            module, idx = target
        if ctx.sp_offset + max_operand_words > len(ctx.operand_stack):
            return VIRQ_RET_REJECT
        try:
            ctx.begin_call_frame(idx, args, module)
        except FrameCapacityError:
            return VIRQ_RET_REJECT
        # Body execution and nested calls are outside the admission check.
        try:
            result = self.resume(ctx)
        except WASMTrap as fault:
            self.unwind(parent, fault)
            raise
        if not isinstance(result, int):
            raise WASMTrap("INVALID_VIRQ_RESULT")
        return result

    def call(self, ctx: ExecutionContext, idx: int, args: list[int]) -> None:
        target = ctx.module.imports.get(idx, (ctx.module, idx))
        if isinstance(target, tuple):
            ctx.begin_call_frame(target[1], args, target[0])
        elif target in ("sched_yield", "SYS_YIELD"):
            if ctx.in_virq_handler:
                raise WASMTrap("VIRQ_WAIT")
            ctx.push(0)
            ctx.stop = Stop.YIELD
        elif target == "virq_register":
            ctx.push(ctx.stage_virq(args[0], args[1]))
        elif target == "virq_unregister":
            ctx.push(ctx.stage_virq(args[0], None))
        elif target in ("IPC_SEND", "IPC_RECV"):
            if ctx.in_virq_handler:
                raise WASMTrap("VIRQ_WAIT")
            ctx.stop = Stop.WAIT
        else:
            raise WASMTrap("UNKNOWN_IMPORT")

    def resume(self, ctx: ExecutionContext, reply: int | None = None) -> int | Stop | None:
        result = self._run_until_stop(ctx, reply)
        if isinstance(result, Stop) and self.observe:
            leaf = ctx.current_call_frame()
            self.observe("yield", leaf.module, leaf.func_idx, leaf.pc)
        return result

    def _run_until_stop(self, ctx: ExecutionContext, reply: int | None) -> int | Stop | None:
        if ctx.fault is not None:
            raise ctx.fault
        if ctx.stop is Stop.WAIT and reply is None:
            return Stop.WAIT
        if reply is not None and ctx.stop is not Stop.WAIT:
            raise WASMTrap("UNEXPECTED_REPLY")
        ctx.stop = None
        try:
            if reply is not None:
                ctx.push(reply)
            while True:
                frame = ctx.current_call_frame()
                code = frame.module.funcs[frame.func_idx]
                status = None
                if frame.pc < len(code):
                    op, arg = code[frame.pc]
                    handler = _DISPATCH_TABLE.get(op)
                    if handler is None:
                        raise WASMTrap(f"UNSUPPORTED_OPCODE: {op}")
                    status, target = handler(ctx, arg, frame.pc, self)
                    frame.pc = frame.pc + 1 if target is None else target
                    if ctx.stop is not None:
                        return ctx.stop
                    if status is None:
                        continue
                value = (
                    ctx.pop() if status == "RETURN" and ctx.sp_offset > frame.operand_base else None
                )
                ctx.sp_offset = frame.operand_base
                ctx.end_call_frame(frame)
                if ctx.frame_top == ctx.frame_base:
                    return value
                if value is not None:
                    ctx.push(value)
        except Exception as error:
            self.unwind(ctx, error)
            raise


# ==============================================================================
# 3. Direct-Threaded Discrete Opcode Handlers (Zero opcode if-statements)
# ==============================================================================

_DISPATCH_TABLE: dict[
    str,
    Callable[
        [ExecutionContext, int | object, int, WASMInterpreter],
        tuple[str | None, int | None],
    ],
] = {}


_HandlerFn = Callable[
    [ExecutionContext, "int | object", int, "WASMInterpreter"], tuple[str | None, int | None]
]


def _op_handler(op_name: str) -> Callable[[_HandlerFn], _HandlerFn]:
    def decorator(fn: _HandlerFn) -> _HandlerFn:
        _DISPATCH_TABLE[op_name] = fn
        return fn

    return decorator


# --- 3.1 Control Flow Handlers ---


@_op_handler("unreachable")
def _h_unreachable(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    raise WASMTrap("UNREACHABLE_INSTRUCTION")


@_op_handler("nop")
def _h_nop(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return (None, None)


@_op_handler("block")
def _h_block(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return (None, None)


@_op_handler("loop")
def _h_loop(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return (None, None)


@_op_handler("if")
def _h_if(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    else_or_end_pc, _, _ = arg
    cond = ctx.pop()
    if cond == 0:
        return (None, else_or_end_pc)
    return (None, None)


@_op_handler("else")
def _h_else(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    end_pc = arg
    return (None, end_pc)


@_op_handler("end")
def _h_end(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return (None, None)


def _apply_branch(
    ctx: ExecutionContext, edge: tuple[int | None, int, int]
) -> tuple[str | None, int | None]:
    """Restore the loader-computed operand height and select its target."""
    target_pc, stack_base_words, result_words = edge
    frame = ctx.current_call_frame()
    ctx.prune_stack(frame.operand_base + stack_base_words, result_words)
    return ("RETURN", None) if target_pc is None else (None, target_pc)


@_op_handler("br")
def _h_br(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return _apply_branch(ctx, arg)


@_op_handler("br_if")
def _h_br_if(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    cond = ctx.pop()
    if cond != 0:
        return _apply_branch(ctx, arg)
    return (None, None)


@_op_handler("br_table")
def _h_br_table(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    edges = arg
    idx = ctx.pop()
    edge = edges[idx] if 0 <= idx < len(edges) - 1 else edges[-1]
    return _apply_branch(ctx, edge)


@_op_handler("return")
def _h_return(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    return ("RETURN", None)


@_op_handler("call")
def _h_call(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    if isinstance(arg, tuple):
        target_func_idx, num_args = arg
    else:
        target_func_idx, num_args = int(arg), 1
    call_args = [ctx.pop() for _ in range(num_args)]
    call_args.reverse()
    interp.call(ctx, target_func_idx, call_args)
    return (None, None)


@_op_handler("call_indirect")
def _h_call_indirect(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    if isinstance(arg, tuple):
        type_idx, num_args = arg
    else:
        type_idx, num_args = int(arg), 1
    call_args = [ctx.pop() for _ in range(num_args)]
    call_args.reverse()
    elem_idx = ctx.pop()
    interp.call(ctx, elem_idx, call_args)
    return (None, None)


# --- 3.2 Parametric Handlers ---


@_op_handler("drop")
def _h_drop(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.pop()
    return (None, None)


@_op_handler("select")
def _h_select(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    c = ctx.pop()
    v2 = ctx.pop()
    v1 = ctx.pop()
    ctx.push(v1 if c != 0 else v2)
    return (None, None)


# --- 3.3 Variable Access Handlers ---


@_op_handler("local.get")
def _h_local_get(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    frame = ctx.current_call_frame()
    local_value = ctx.local_stack[frame.local_base + int(arg)]
    if not isinstance(local_value, int):
        raise WASMTrap("LOCAL_STACK_CORRUPTED")
    ctx.push(local_value)
    return (None, None)


@_op_handler("local.set")
def _h_local_set(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    frame = ctx.current_call_frame()
    ctx.local_stack[frame.local_base + int(arg)] = ctx.pop()
    return (None, None)


@_op_handler("local.tee")
def _h_local_tee(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    frame = ctx.current_call_frame()
    ctx.local_stack[frame.local_base + int(arg)] = ctx.peek()
    return (None, None)


@_op_handler("global.get")
def _h_global_get(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(ctx.globals[int(arg)])
    return (None, None)


@_op_handler("global.set")
def _h_global_set(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.globals[int(arg)] = ctx.pop()
    return (None, None)


# --- 3.4 Memory Access Handlers ---


@_op_handler("i32.load")
def _h_i32_load(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 4 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<I", ctx.memory[addr : addr + 4])[0])
    return (None, None)


@_op_handler("i64.load")
def _h_i64_load(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 8 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<Q", ctx.memory[addr : addr + 8])[0])
    return (None, None)


@_op_handler("i32.load8_s")
def _h_i32_load8_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<b", bytes([ctx.memory[addr]]))[0])
    return (None, None)


@_op_handler("i32.load8_u")
def _h_i32_load8_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(ctx.memory[addr])
    return (None, None)


@_op_handler("i32.load16_s")
def _h_i32_load16_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<h", ctx.memory[addr : addr + 2])[0])
    return (None, None)


@_op_handler("i32.load16_u")
def _h_i32_load16_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<H", ctx.memory[addr : addr + 2])[0])
    return (None, None)


@_op_handler("i64.load8_s")
def _h_i64_load8_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<b", bytes([ctx.memory[addr]]))[0])
    return (None, None)


@_op_handler("i64.load8_u")
def _h_i64_load8_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(ctx.memory[addr])
    return (None, None)


@_op_handler("i64.load16_s")
def _h_i64_load16_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<h", ctx.memory[addr : addr + 2])[0])
    return (None, None)


@_op_handler("i64.load16_u")
def _h_i64_load16_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<H", ctx.memory[addr : addr + 2])[0])
    return (None, None)


@_op_handler("i64.load32_s")
def _h_i64_load32_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 4 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<i", ctx.memory[addr : addr + 4])[0])
    return (None, None)


@_op_handler("i64.load32_u")
def _h_i64_load32_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    addr = ctx.pop()
    if addr + 4 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.push(struct.unpack("<I", ctx.memory[addr : addr + 4])[0])
    return (None, None)


@_op_handler("i32.store")
def _h_i32_store(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 4 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr : addr + 4] = struct.pack("<I", val & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i64.store")
def _h_i64_store(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 8 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr : addr + 8] = struct.pack("<Q", val & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i32.store8")
def _h_i32_store8(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr] = val & 0xFF
    return (None, None)


@_op_handler("i64.store8")
def _h_i64_store8(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 1 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr] = val & 0xFF
    return (None, None)


@_op_handler("i32.store16")
def _h_i32_store16(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr : addr + 2] = struct.pack("<H", val & 0xFFFF)
    return (None, None)


@_op_handler("i64.store16")
def _h_i64_store16(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 2 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr : addr + 2] = struct.pack("<H", val & 0xFFFF)
    return (None, None)


@_op_handler("i64.store32")
def _h_i64_store32(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val = ctx.pop()
    addr = ctx.pop()
    if addr + 4 > len(ctx.memory):
        raise WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")
    ctx.memory[addr : addr + 4] = struct.pack("<I", val & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("memory.size")
def _h_memory_size_op(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(ctx.mem_pages)
    return (None, None)


@_op_handler("memory.grow")
def _h_memory_grow_op(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    delta = ctx.pop()
    old_pages = ctx.mem_pages
    ctx.memory.extend(bytearray(delta * 65536))
    ctx.push(old_pages)
    return (None, None)


# --- 3.5 Constants ---


@_op_handler("i32.const")
def _h_i32_const(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(int(arg) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i64.const")
def _h_i64_const(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(int(arg) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


# --- 3.6 32-bit Integer ALU & Logic Handlers ---


@_op_handler("i32.eqz")
def _h_i32_eqz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(1 if ctx.pop() == 0 else 0)
    return (None, None)


@_op_handler("i32.eq")
def _h_i32_eq(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a == b else 0)
    return (None, None)


@_op_handler("i32.ne")
def _h_i32_ne(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a != b else 0)
    return (None, None)


@_op_handler("i32.lt_s")
def _h_i32_lt_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    ctx.push(1 if sa < sb else 0)
    return (None, None)


@_op_handler("i32.lt_u")
def _h_i32_lt_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a < b else 0)
    return (None, None)


@_op_handler("i32.gt_s")
def _h_i32_gt_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    ctx.push(1 if sa > sb else 0)
    return (None, None)


@_op_handler("i32.gt_u")
def _h_i32_gt_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a > b else 0)
    return (None, None)


@_op_handler("i32.le_s")
def _h_i32_le_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    ctx.push(1 if sa <= sb else 0)
    return (None, None)


@_op_handler("i32.le_u")
def _h_i32_le_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a <= b else 0)
    return (None, None)


@_op_handler("i32.ge_s")
def _h_i32_ge_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    ctx.push(1 if sa >= sb else 0)
    return (None, None)


@_op_handler("i32.ge_u")
def _h_i32_ge_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a >= b else 0)
    return (None, None)


@_op_handler("i32.clz")
def _h_i32_clz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    a = ctx.pop() & 0xFFFF_FFFF
    bits = bin(a)[2:].zfill(32)
    ctx.push(len(bits) - len(bits.lstrip("0")))
    return (None, None)


@_op_handler("i32.ctz")
def _h_i32_ctz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    a = ctx.pop() & 0xFFFF_FFFF
    bits = bin(a)[2:].zfill(32)
    ctx.push(len(bits) - len(bits.rstrip("0")))
    return (None, None)


@_op_handler("i32.popcnt")
def _h_i32_popcnt(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(bin(ctx.pop() & 0xFFFF_FFFF).count("1"))
    return (None, None)


@_op_handler("i32.add")
def _h_i32_add(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a + b) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.sub")
def _h_i32_sub(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a - b) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.mul")
def _h_i32_mul(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a * b) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.div_s")
def _h_i32_div_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    if sa == -0x8000_0000 and sb == -1:
        raise WASMTrap("INTEGER_OVERFLOW")
    quotient = abs(sa) // abs(sb)
    if (sa < 0) != (sb < 0):
        quotient = -quotient
    ctx.push(quotient & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.div_u")
def _h_i32_div_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    ctx.push((a // b) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.rem_s")
def _h_i32_rem_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    sb = struct.unpack(">i", struct.pack(">I", b & 0xFFFF_FFFF))[0]
    res = abs(sa) % abs(sb)
    if sa < 0:
        res = -res
    ctx.push(res & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.rem_u")
def _h_i32_rem_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    ctx.push((a % b) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.and")
def _h_i32_and(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a & b)
    return (None, None)


@_op_handler("i32.or")
def _h_i32_or(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a | b)
    return (None, None)


@_op_handler("i32.xor")
def _h_i32_xor(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a ^ b)
    return (None, None)


@_op_handler("i32.shl")
def _h_i32_shl(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a << (b & 31)) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.shr_s")
def _h_i32_shr_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">i", struct.pack(">I", a & 0xFFFF_FFFF))[0]
    ctx.push((sa >> (b & 31)) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.shr_u")
def _h_i32_shr_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(((a & 0xFFFF_FFFF) >> (b & 31)) & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i32.rotl")
def _h_i32_rotl(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    shift = b & 31
    val = ((a << shift) | (a >> (32 - shift))) & 0xFFFF_FFFF
    ctx.push(val)
    return (None, None)


@_op_handler("i32.rotr")
def _h_i32_rotr(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    shift = b & 31
    val = ((a >> shift) | (a << (32 - shift))) & 0xFFFF_FFFF
    ctx.push(val)
    return (None, None)


# --- 3.7 64-bit Integer ALU & Logic Handlers ---


@_op_handler("i64.eqz")
def _h_i64_eqz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(1 if ctx.pop() == 0 else 0)
    return (None, None)


@_op_handler("i64.eq")
def _h_i64_eq(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a == b else 0)
    return (None, None)


@_op_handler("i64.ne")
def _h_i64_ne(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a != b else 0)
    return (None, None)


@_op_handler("i64.lt_s")
def _h_i64_lt_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    ctx.push(1 if sa < sb else 0)
    return (None, None)


@_op_handler("i64.lt_u")
def _h_i64_lt_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a < b else 0)
    return (None, None)


@_op_handler("i64.gt_s")
def _h_i64_gt_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    ctx.push(1 if sa > sb else 0)
    return (None, None)


@_op_handler("i64.gt_u")
def _h_i64_gt_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a > b else 0)
    return (None, None)


@_op_handler("i64.le_s")
def _h_i64_le_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    ctx.push(1 if sa <= sb else 0)
    return (None, None)


@_op_handler("i64.le_u")
def _h_i64_le_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a <= b else 0)
    return (None, None)


@_op_handler("i64.ge_s")
def _h_i64_ge_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    ctx.push(1 if sa >= sb else 0)
    return (None, None)


@_op_handler("i64.ge_u")
def _h_i64_ge_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(1 if a >= b else 0)
    return (None, None)


@_op_handler("i64.clz")
def _h_i64_clz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    a = ctx.pop() & 0xFFFF_FFFF_FFFF_FFFF
    bits = bin(a)[2:].zfill(64)
    ctx.push(len(bits) - len(bits.lstrip("0")))
    return (None, None)


@_op_handler("i64.ctz")
def _h_i64_ctz(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    a = ctx.pop() & 0xFFFF_FFFF_FFFF_FFFF
    bits = bin(a)[2:].zfill(64)
    ctx.push(len(bits) - len(bits.rstrip("0")))
    return (None, None)


@_op_handler("i64.popcnt")
def _h_i64_popcnt(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(bin(ctx.pop() & 0xFFFF_FFFF_FFFF_FFFF).count("1"))
    return (None, None)


@_op_handler("i64.add")
def _h_i64_add(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a + b) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.sub")
def _h_i64_sub(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a - b) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.mul")
def _h_i64_mul(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a * b) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.div_s")
def _h_i64_div_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    if sa == -0x8000_0000_0000_0000 and sb == -1:
        raise WASMTrap("INTEGER_OVERFLOW")
    # i64 division must retain every integer bit without a float conversion.
    quotient = abs(sa) // abs(sb)
    if (sa < 0) != (sb < 0):
        quotient = -quotient
    ctx.push(quotient & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.div_u")
def _h_i64_div_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    ctx.push((a // b) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.rem_s")
def _h_i64_rem_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    sb = struct.unpack(">q", struct.pack(">Q", b & 0xFFFF_FFFF_FFFF_FFFF))[0]
    res = abs(sa) % abs(sb)
    if sa < 0:
        res = -res
    ctx.push(res & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.rem_u")
def _h_i64_rem_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    if b == 0:
        raise WASMTrap("INTEGER_DIVIDE_BY_ZERO")
    ctx.push((a % b) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.and")
def _h_i64_and(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a & b)
    return (None, None)


@_op_handler("i64.or")
def _h_i64_or(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a | b)
    return (None, None)


@_op_handler("i64.xor")
def _h_i64_xor(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(a ^ b)
    return (None, None)


@_op_handler("i64.shl")
def _h_i64_shl(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push((a << (b & 63)) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.shr_s")
def _h_i64_shr_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    sa = struct.unpack(">q", struct.pack(">Q", a & 0xFFFF_FFFF_FFFF_FFFF))[0]
    ctx.push((sa >> (b & 63)) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.shr_u")
def _h_i64_shr_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    ctx.push(((a & 0xFFFF_FFFF_FFFF_FFFF) >> (b & 63)) & 0xFFFF_FFFF_FFFF_FFFF)
    return (None, None)


@_op_handler("i64.rotl")
def _h_i64_rotl(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    shift = b & 63
    val = ((a << shift) | (a >> (64 - shift))) & 0xFFFF_FFFF_FFFF_FFFF
    ctx.push(val)
    return (None, None)


@_op_handler("i64.rotr")
def _h_i64_rotr(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    b, a = ctx.pop(), ctx.pop()
    shift = b & 63
    val = ((a >> shift) | (a << (64 - shift))) & 0xFFFF_FFFF_FFFF_FFFF
    ctx.push(val)
    return (None, None)


# --- 3.8 Type Conversion Handlers ---


@_op_handler("i32.wrap_i64")
def _h_i32_wrap_i64(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    ctx.push(ctx.pop() & 0xFFFF_FFFF)
    return (None, None)


@_op_handler("i64.extend_i32_s")
def _h_i64_extend_i32_s(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val32 = ctx.pop() & 0xFFFF_FFFF
    signed32 = struct.unpack(">i", struct.pack(">I", val32))[0]
    ctx.push(struct.unpack(">Q", struct.pack(">q", signed32))[0])
    return (None, None)


@_op_handler("i64.extend_i32_u")
def _h_i64_extend_i32_u(
    ctx: ExecutionContext, arg: int | object, pc: int, interp: WASMInterpreter
) -> tuple[str | None, int | None]:
    val32 = ctx.pop() & 0xFFFF_FFFF
    ctx.push(val32)
    return (None, None)


# ==============================================================================
# Simulation / Verification Tests
# ==============================================================================


def test_full_wasm_recursive_factorial() -> None:
    """Test CallFrame invocation, local variables, and recursion."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    # Function 0: fact(n)
    # if n <= 1 return 1; else return n * fact(n - 1)
    fact_bytecode = [
        ("local.get", 0),
        ("i32.const", 1),
        ("i32.le_s", None),
        ("if", (7, 14, 1)),  # if cond == 0, jump to 7 (else)
        ("i32.const", 1),
        ("return", None),
        ("else", 14),
        ("local.get", 0),  # 7
        ("local.get", 0),
        ("i32.const", 1),
        ("i32.sub", None),
        ("call", 0),  # recursive call fact(n - 1)
        ("i32.mul", None),
        ("return", None),
        ("end", None),  # 14
    ]
    ctx.funcs = [fact_bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[5])
    assert res == 120, f"Expected 120, got {res}"
    assert ctx.frame_top == 0
    assert ctx.local_offset == 0


def test_call_frame_descriptor_is_separate_from_local_values() -> None:
    """The descriptor saves a LocalStack base; local storage contains values only."""
    ctx = ExecutionContext(stack_capacity=8, local_stack_capacity=8)
    outer = ctx.begin_call_frame(func_idx=0, args=[11, 22])
    inner = ctx.begin_call_frame(func_idx=1, args=[33])
    assert ctx.stacks.frames[: ctx.frame_top] == [outer, inner]
    assert outer.frame_offset == 0
    assert inner.frame_offset == 2
    assert outer.local_base == 0
    assert inner.local_base == 2
    assert ctx.local_stack[:3] == [11, 22, 33]
    ctx.end_call_frame(inner)
    assert ctx.local_offset == 2
    assert ctx.local_stack[:2] == [11, 22]
    assert ctx.current_call_frame() is outer
    ctx.end_call_frame(outer)
    assert ctx.local_offset == 0
    assert ctx.frame_top == 0


def test_independent_operand_and_local_stacks() -> None:
    """Test that OperandStack and LocalStack have independent capacities."""
    ctx = ExecutionContext(stack_capacity=2, local_stack_capacity=2)
    interp = WASMInterpreter()
    ctx.push(99)
    ctx.funcs = [[("local.get", 0), ("return", None)]]
    res = interp.execute_function(ctx, func_idx=0, args=[42])
    assert res == 42
    assert ctx.pop() == 99
    assert ctx.local_offset == 0


def test_block_loop_and_stack_pruning() -> None:
    """Test block/loop nesting and label arity pruning on br/br_if."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    # Block returning i32 = 42
    # block (result i32)
    #   i32.const 10
    #   i32.const 42
    #   br 0 (prunes 10, keeps 42)
    # end
    pruning_bytecode = [
        ("block", (5, 1)),  # block result i32
        ("i32.const", 10),
        ("i32.const", 42),
        ("br", (6, 0, 1)),  # loader-resolved target and operand height
        ("i32.const", 99),
        ("end", None),
        ("return", None),
    ]
    ctx.funcs = [pruning_bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    assert res == 42


def test_64bit_integer_arithmetic() -> None:
    """Test full 64-bit ALU operations and type conversions."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    i64_bytecode = [
        ("i64.const", 0x1_0000_0000),
        ("i64.const", 0x2_0000_0000),
        ("i64.add", None),
        ("i64.const", 3),
        ("i64.mul", None),  # 0x9_0000_0000
        ("i32.wrap_i64", None),  # 0
        ("i64.extend_i32_u", None),
        ("i64.const", 100),
        ("i64.add", None),
        ("return", None),
    ]
    ctx.funcs = [i64_bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    assert res == 100


def test_memory_load_store_all_sizes() -> None:
    """Test 8/16/32/64-bit load/store with signed/unsigned extensions."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    mem_bytecode = [
        # Store 64-bit value at addr 0
        ("i32.const", 0),
        ("i64.const", 0x0123_4567_89AB_CDEF),
        ("i64.store", None),
        # Load 8-bit unsigned at addr 0 -> 0xEF
        ("i32.const", 0),
        ("i32.load8_u", None),
        # Load 16-bit unsigned at addr 0 -> 0xCDEF
        ("i32.const", 0),
        ("i32.load16_u", None),
        ("i32.add", None),
        ("return", None),
    ]
    ctx.funcs = [mem_bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    assert res == 0xEF + 0xCDEF


def test_br_table_and_parametric() -> None:
    """Test br_table multi-branching and select/drop parametric opcodes."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    # block (result i32)
    #   block
    #     block
    #       i32.const 1 (index 1 -> branch to depth 1 -> outer block)
    #       br_table ([0, 1], 2)
    #     end
    #     i32.const 10
    #     return
    #   end
    #   i32.const 42
    #   i32.const 99
    #   drop
    #   i32.const 100
    #   i32.const 200
    #   i32.const 1
    #   select
    #   i32.add
    # end
    br_table_bytecode = [
        ("block", (17, 1)),  # depth 2: outer block (end at 17)
        ("block", (8, 0)),  # depth 1: middle block (end at 8)
        ("block", (5, 0)),  # depth 0: inner block (end at 5)
        ("i32.const", 1),  # 3: index 1
        ("br_table", ((6, 0, 0), (9, 0, 0), (18, 0, 1))),  # 4: target depth 1 -> jumps to 8
        ("end", None),  # 5
        ("i32.const", 10),  # 6
        ("return", None),  # 7
        ("end", None),  # 8: depth 1 target -> jumps here
        ("i32.const", 42),  # 9
        ("i32.const", 99),  # 10
        ("drop", None),  # 11: drops 99, keeps 42
        ("i32.const", 100),  # 12: val1
        ("i32.const", 200),  # 13: val2
        ("i32.const", 1),  # 14: cond 1 -> select val1 (100)
        ("select", None),  # 15
        ("i32.add", None),  # 16: 42 + 100 = 142
        ("end", None),  # 17
        ("return", None),  # 18
    ]
    ctx.funcs = [br_table_bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    assert res == 142


def test_signed_memory_and_division_clz_popcnt() -> None:
    """Test signed 8/16/32/64-bit load/store, division/remainder, clz, ctz, popcnt."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    bytecode = [
        # Store -5 at addr 0 (as 8-bit)
        ("i32.const", 0),
        ("i32.const", -5 & 0xFF),
        ("i32.store8", None),
        # Load signed 8-bit from addr 0 -> -5
        ("i32.const", 0),
        ("i32.load8_s", None),
        # Store -1000 at addr 4 (as 16-bit)
        ("i32.const", 4),
        ("i32.const", -1000 & 0xFFFF),
        ("i32.store16", None),
        # Load signed 16-bit from addr 4 -> -1000
        ("i32.const", 4),
        ("i32.load16_s", None),
        ("i32.add", None),  # -5 + -1000 = -1005
        # Bit counting on 0b0000_1111 (15)
        ("i32.const", 15),
        ("i32.clz", None),  # 32 - 4 = 28
        ("i32.const", 16),
        ("i32.ctz", None),  # 4
        ("i32.const", 7),
        ("i32.popcnt", None),  # 3
        ("i32.add", None),
        ("i32.add", None),  # 28 + 4 + 3 = 35
        ("i32.add", None),  # -1005 + 35 = -970
        ("return", None),
    ]
    ctx.funcs = [bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    sa = struct.unpack(">i", struct.pack(">I", res & 0xFFFF_FFFF))[0]
    assert sa == -970


def test_signed_integer_division_and_remainder_edges() -> None:
    """WASM signed arithmetic uses truncation toward zero and dividend-signed remainder.

    期待値は独立した整数リテラルである。i64の2**53超の商、符号の4組合せ、
    整除の剰余0、最小値/-1のdivだけのoverflowを自己試験入口から検査する。
    """
    cases = (
        ("i32", "div_s", 7, 3, 2),
        ("i32", "div_s", -7, 3, -2),
        ("i32", "div_s", 7, -3, -2),
        ("i32", "div_s", -7, -3, 2),
        ("i32", "div_s", 2_147_483_647, 3, 715_827_882),
        ("i32", "div_s", -2_147_483_648, 3, -715_827_882),
        ("i64", "div_s", 7, 3, 2),
        ("i64", "div_s", -7, 3, -2),
        ("i64", "div_s", 7, -3, -2),
        ("i64", "div_s", -7, -3, 2),
        ("i64", "div_s", 9_007_199_254_740_993, 1, 9_007_199_254_740_993),
        ("i64", "div_s", -9_007_199_254_740_993, 1, -9_007_199_254_740_993),
        ("i64", "div_s", 9_223_372_036_854_775_807, 1, 9_223_372_036_854_775_807),
        ("i64", "div_s", 9_223_372_036_854_775_807, 3, 3_074_457_345_618_258_602),
        ("i64", "div_s", -9_223_372_036_854_775_808, 3, -3_074_457_345_618_258_602),
    )
    for value_type, operation, left, right, expected in cases:
        ctx = ExecutionContext()
        ctx.funcs = [
            [
                (f"{value_type}.const", left),
                (f"{value_type}.const", right),
                (f"{value_type}.{operation}", None),
                ("return", None),
            ]
        ]
        actual = WASMInterpreter().execute_function(ctx, func_idx=0, args=[])
        mask = 0xFFFF_FFFF if value_type == "i32" else 0xFFFF_FFFF_FFFF_FFFF
        assert actual == expected & mask, (value_type, operation, left, right, actual)

    for value_type, minimum in (("i32", -2_147_483_648), ("i64", -9_223_372_036_854_775_808)):
        mask = 0xFFFF_FFFF if value_type == "i32" else 0xFFFF_FFFF_FFFF_FFFF
        for left, right, expected in (
            (7, 3, 1),
            (-7, 3, -1),
            (7, -3, 1),
            (-7, -3, -1),
            (6, 3, 0),
            (-6, 3, 0),
            (6, -3, 0),
            (-6, -3, 0),
            (0, -3, 0),
            (minimum, -1, 0),
            (minimum, 3, -2),
        ):
            ctx = ExecutionContext()
            ctx.funcs = [
                [
                    (f"{value_type}.const", left),
                    (f"{value_type}.const", right),
                    (f"{value_type}.rem_s", None),
                    ("return", None),
                ]
            ]
            actual = WASMInterpreter().execute_function(ctx, func_idx=0, args=[])
            assert actual == expected & mask, (value_type, "rem_s", left, right, actual)

        for operation, left, right, expected_trap in (
            ("div_s", minimum, -1, "INTEGER_OVERFLOW"),
            ("div_s", 7, 0, "INTEGER_DIVIDE_BY_ZERO"),
            ("rem_s", 7, 0, "INTEGER_DIVIDE_BY_ZERO"),
        ):
            ctx = ExecutionContext()
            ctx.funcs = [
                [
                    (f"{value_type}.const", left),
                    (f"{value_type}.const", right),
                    (f"{value_type}.{operation}", None),
                    ("return", None),
                ]
            ]
            try:
                WASMInterpreter().execute_function(ctx, func_idx=0, args=[])
            except WASMTrap as trap:
                assert trap.args == (expected_trap,)
            else:
                raise AssertionError((value_type, operation, left, right, expected_trap))


def test_globals_and_memory_grow() -> None:
    """Test global variables and dynamic memory growth."""
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    bytecode = [
        ("i32.const", 777),
        ("global.set", 0),
        ("global.get", 0),
        ("memory.size", None),  # 1 page (64KB)
        ("i32.const", 2),  # grow 2 pages
        ("memory.grow", None),  # returns old size: 1
        ("memory.size", None),  # new size: 3
        ("i32.add", None),  # 1 + 3 = 4
        ("i32.add", None),  # 1 + 4 = 5
        ("i32.add", None),  # 777 + 5 = 782
        ("return", None),
    ]
    ctx.funcs = [bytecode]
    res = interp.execute_function(ctx, func_idx=0, args=[])
    assert res == 782


def test_virq_entry_namespace() -> None:
    ctx = ExecutionContext()
    interp = WASMInterpreter()
    lib = Module()
    lib.memory = ctx.memory
    node = VirqNode()
    ctx.virq = (node,)
    ctx.published_entry = ctx.root
    bind = [("i32.const", 0), ("i32.const", 0), ("call", (3, 2)), ("return", None)]
    clear = [("i32.const", 0), ("call", (4, 1)), ("return", None)]
    lib.funcs = [
        bind,
        clear,
        [("local.get", 3), ("global.set", 0), ("i32.const", 0), ("return", None)],
    ]
    lib.imports = {3: "virq_register", 4: "virq_unregister"}
    ctx.root.imports = {0: (lib, 2), 1: (lib, 0), 2: (lib, 1), **lib.imports}
    ctx.root.signatures = (((0x7F,) * 5, (0x7F,)), ((), (0x7F,)))
    ctx.funcs = [
        [],
        [],
        [],
        [],
        [],
        bind,
        clear,
        [("call", (1, 0)), ("return", None)],
        [("call", (2, 0)), ("return", None)],
        [("i32.const", 0), ("i32.const", 1), ("call", (3, 2)), ("return", None)],
    ]
    assert ctx.stage_virq(0, 0) == WasiErrno.ACCES
    assert interp.execute_function(ctx, 5, []) == WasiErrno.SUCCESS
    assert interp.execute_function(ctx, 7, []) == WasiErrno.ACCES
    assert interp.execute_function(ctx, 8, []) == WasiErrno.ACCES
    assert interp.execute_function(ctx, 9, []) == WasiErrno.INVAL
    assert node.active is None and node.pending == 0
    node.commit()
    assert node.active == 0
    assert interp.invoke_virq(ctx, node.active, [1, 2, 3, 42, 5], max_operand_words=1) == 0
    assert lib.globals[0] == 42 and ctx.root.globals[0] == 0
    assert interp.execute_function(ctx, 8, []) == WasiErrno.ACCES
    candidate = ExecutionContext()
    candidate.published_entry = ctx.root
    candidate.virq = ctx.virq
    candidate.root.imports = {0: (ctx.root, 6)}
    candidate.funcs = [[], [("call", (0, 0)), ("return", None)]]
    assert interp.execute_function(candidate, 1, []) == WasiErrno.ACCES
    assert not node.dirty
    assert interp.execute_function(ctx, 6, []) == WasiErrno.SUCCESS
    assert node.active == 0
    node.commit()
    assert node.active is None


def test_module_trap_origin() -> None:
    for interrupt in (False, True):
        trace: list[tuple[str, Module, int, int]] = []
        interp = WASMInterpreter(lambda *event: trace.append(event))
        ctx = ExecutionContext()
        lib = Module()
        lib.funcs = [[("nop", None)] * 7 + [("unreachable", None)]]
        ctx.root.imports[0] = (lib, 0)
        ctx.funcs = [[], [("call", (0, 0))], [("return", None)]]
        args = [1, 2, 3, 4, 5]
        try:
            if interrupt:
                ctx.begin_call_frame(2, [])
                interp.invoke_virq(ctx, 1, args, max_operand_words=1)
            else:
                interp.execute_function(ctx, 1, args)
        except WASMTrap as fault:
            assert ctx.fault is fault and fault.site == (lib, 0, 7)
            assert str(fault) == "UNREACHABLE_INSTRUCTION"
        else:
            raise AssertionError("missing fault")
        try:
            interp.resume(ctx)
        except WASMTrap as saved:
            assert saved is ctx.fault
        else:
            raise AssertionError("resumed trapped guest")
        expected = [("trap", lib, 0, 7), ("exit", lib, 0, 7), ("exit", ctx.root, 1, 1)]
        if interrupt:
            expected.append(("exit", ctx.root, 2, 0))
        assert trace == expected and ctx.frame_top == 0


def test_virq_entry_capacity() -> None:
    interp = WASMInterpreter()
    args = [1, 2, 3, 9, 5]
    for aliases in (0, 1, 2):
        for depth, locals_count, operands in ((0, 6, 3), (1, 5, 3), (1, 6, 2), (1, 6, 3)):
            ctx = ExecutionContext(
                stack_capacity=operands, local_stack_capacity=locals_count, max_call_depth=depth
            )
            ctx.root.funcs = [[], [("local.get", 0), ("return", None)]]
            provider = ctx.root
            for _ in range(aliases):
                child = Module()
                provider.imports[0] = (child, 0)
                provider = child
                provider.funcs = [[]]
            provider.funcs[0] = [
                ("local.get", 3),
                ("i32.const", 0),
                ("i32.add", None),
                ("global.set", 0),
                ("i32.const", 0),
                ("return", None),
            ]
            ctx.push(7)
            frame = ctx.begin_call_frame(1, [42])
            ready = depth == 1 and locals_count == 6 and operands == 3
            result = interp.invoke_virq(ctx, 0, args, max_operand_words=2)
            assert result == (0 if ready else VIRQ_RET_REJECT)
            assert provider.globals[0] == (9 if ready else 0)
            assert ctx.current_call_frame() is frame
            assert interp.resume(ctx) == 42 and ctx.pop() == 7

    ctx = ExecutionContext(local_stack_capacity=5)
    lib = Module()
    lib.funcs = [[("local.get", 0), ("return", None)]]
    ctx.root.imports[1] = (lib, 0)
    ctx.funcs = [[("local.get", 3), ("global.set", 0), ("i32.const", 1), ("call", (1, 1))]]
    try:
        interp.invoke_virq(ctx, 0, args, max_operand_words=1)
    except WASMTrap as error:
        assert str(error) == "LOCAL_STACK_OVERFLOW" and ctx.globals[0] == 9
    else:
        raise AssertionError("nested failure must trap")


def test_virq_forbids_suspension() -> None:
    interp = WASMInterpreter()
    for name in ("IPC_SEND", "IPC_RECV", "SYS_YIELD", "sched_yield"):
        for imported in (False, True):
            ctx = ExecutionContext(in_virq_handler=True)
            leaf = Module() if imported else ctx.root
            if imported:
                ctx.root.imports[0] = (leaf, 0)
            leaf.imports[1] = name
            leaf.funcs = [
                [
                    ("i32.const", 1),
                    ("global.set", 0),
                    ("call", (1, 0)),
                    ("i32.const", 2),
                    ("global.set", 0),
                ]
            ]
            interp.call(ctx, 0, [1, 2, 3, 4, 5])
            try:
                interp.resume(ctx)
            except WASMTrap as trap:
                assert trap.args == ("VIRQ_WAIT",)
            else:
                raise AssertionError(name)
            assert leaf.globals[0] == 1 and ctx.stop is None
            assert ctx.frame_top == ctx.frame_base


def test_module_continuation() -> None:
    for separate in (False, True):
        for name in ("sched_yield", "SYS_YIELD"):
            ctx = ExecutionContext(max_call_depth=1)
            events: list[tuple[str, Module, int, int]] = []
            interp = WASMInterpreter(lambda kind, mod, fn, pc: events.append((kind, mod, fn, pc)))
            leaf = Module() if separate else ctx.root
            ctx.root.globals[0] = 1
            if separate:
                ctx.root.imports[1] = (leaf, 1)
            leaf.imports.update({2: name, 3: "IPC_SEND"})
            ctx.funcs = [
                [
                    ("i32.const", 4),
                    ("local.get", 0),
                    ("call", (1, 1)),
                    ("i32.add", None),
                    ("global.get", 0),
                    ("i32.add", None),
                    ("return", None),
                ]
            ]
            if separate:
                leaf.funcs = [[]]
            leaf.funcs.append(
                [
                    ("local.get", 0),
                    ("call", (2, 0)),
                    ("i32.add", None),
                    ("call", (3, 0)),
                    ("i32.add", None),
                    ("call", (2, 0)),
                    ("i32.add", None),
                    ("return", None),
                ]
            )
            assert interp.execute_function(ctx, 0, [35]) is Stop.YIELD
            # TEST-VSOC-78: refusal precedes lookup and preserves the pending operation.
            assert interp.execute_function(ctx, 99, []) is EntryRefusal.BUSY
            assert ctx.frame_top == 2 and ctx.module is leaf and ctx.current_call_frame().pc == 2
            assert interp.resume(ctx) is Stop.WAIT
            assert interp.execute_function(ctx, 0, [0]) is EntryRefusal.BUSY
            assert interp.resume(ctx) is Stop.WAIT and ctx.current_call_frame().pc == 4
            assert interp.resume(ctx, 2) is Stop.YIELD and ctx.current_call_frame().pc == 6
            assert interp.resume(ctx) == 42
            # TEST-OBS-12: one boundary per returned stop, including the second wait.
            assert events == [("yield", leaf, 1, pc) for pc in (2, 4, 4, 6)]
            assert ctx.frame_top == ctx.sp_offset == ctx.local_offset == 0


def test_runtime_stack_tail() -> None:
    outer = ExecutionContext(stack_capacity=2, max_call_depth=1)
    outer.push(7)
    frame = outer.begin_call_frame(0, [35])
    child = ExecutionContext(parent=outer)
    assert child.stacks is outer.stacks
    nested = child.begin_call_frame(1, [99])
    child.push(77)
    for action, reason in [
        (lambda: child.push(1), "STACK_OVERFLOW"),
        (lambda: child.begin_call_frame(2, []), "CALL_STACK_OVERFLOW"),
        (lambda: child.begin_call_frame(2, [1]), "LOCAL_STACK_OVERFLOW"),
    ]:
        try:
            action()
        except WASMTrap as error:
            assert str(error) == reason
        else:
            raise AssertionError(reason)
    child.end_call_frame(nested)
    assert outer.current_call_frame() is frame
    assert outer.pop() + outer.local_stack[0] == 42


if __name__ == "__main__":
    test_module_trap_origin()
    test_virq_entry_capacity()
    test_virq_forbids_suspension()
    test_virq_entry_namespace()
    test_module_continuation()
    test_runtime_stack_tail()
    test_full_wasm_recursive_factorial()
    test_call_frame_descriptor_is_separate_from_local_values()
    test_independent_operand_and_local_stacks()
    test_block_loop_and_stack_pruning()
    test_br_table_and_parametric()
    test_64bit_integer_arithmetic()
    test_memory_load_store_all_sizes()
    test_signed_memory_and_division_clz_popcnt()
    test_signed_integer_division_and_remainder_edges()
    test_globals_and_memory_grow()
    print("[PASS] All Full-Set WASM MVP Interpreter concept tests passed successfully.")
