import Fireball.Foundation.Gluing
import Fireball.Wasm.Stencil

namespace Fireball.Wasm

/-! ### 2a. Engine-switching preservation via `Fireball.Gluing.switching_preserves` -/

/-- Execution engine tag for well-formed RPN expression blocks. -/
inductive ExecEngine where
  | wasm | rpn | jit
deriving DecidableEq, Repr

/-- A well-formed inline RPN expression block executed as one observable step. -/
structure WellFormedRpnBlock where
  headPc : Nat
  elems  : List RpnElem
  wf     : programWellFormed elems

/-- Concrete execution state carrying the active engine tag and semantic machine state. -/
abbrev TaggedExecState := ExecEngine × Option MachineState

/-- Engine transfer preserves the common semantic `Option MachineState`. -/
def moveExecEngine (e : ExecEngine) (s : TaggedExecState) : TaggedExecState :=
  (e, s.2)

/-- Reference block step: plain WASM small-step execution of the expanded RPN program. -/
def execWasmBlock (st : Option MachineState) (blk : WellFormedRpnBlock) : Option MachineState :=
  st.bind (fun m => execAtProg m (expandProgram blk.headPc blk.elems))

/-- Inline RPN annotation-pool block step. -/
def execRpnBlock (st : Option MachineState) (blk : WellFormedRpnBlock) : Option MachineState :=
  st.bind (fun m => evalRpnProgram blk.headPc m blk.elems)

/-- Tier 3 JIT flat-stencil block step. -/
def execJitBlock (st : Option MachineState) (blk : WellFormedRpnBlock) : Option MachineState :=
  st.bind (fun m => execStencils m (compileRpnToStencils blk.headPc blk.elems))

/-- Dispatch a well-formed RPN block to the selected execution engine. -/
def execBlockByEngine : ExecEngine → Option MachineState → WellFormedRpnBlock → Option MachineState
  | .wasm, st, blk => execWasmBlock st blk
  | .rpn,  st, blk => execRpnBlock st blk
  | .jit,  st, blk => execJitBlock st blk

/-- Reference step outputting and advancing the common `Option MachineState`. -/
def refBlockStep (st : Option MachineState) (blk : WellFormedRpnBlock) :
    Option MachineState × Option MachineState :=
  let next := execWasmBlock st blk
  (next, next)

/-- Concrete engine step outputting the common state and updating the tagged state. -/
def engineBlockStep (e : ExecEngine) (s : TaggedExecState) (blk : WellFormedRpnBlock) :
    Option MachineState × TaggedExecState :=
  let next := execBlockByEngine e s.2 blk
  (next, (e, next))

/-- Each execution engine simulates the plain WASM reference semantics on one block. -/
theorem execBlockByEngine_equiv_wasm (e : ExecEngine) (st : Option MachineState)
    (blk : WellFormedRpnBlock) :
    execBlockByEngine e st blk = execWasmBlock st blk := by
  cases st with
  | none => cases e <;> rfl
  | some m =>
      cases e with
      | wasm => rfl
      | rpn =>
          exact rpn_program_bisim blk.headPc m blk.elems blk.wf
      | jit =>
          dsimp only [execBlockByEngine, execJitBlock, execWasmBlock, Option.bind]
          rw [jit_compile_rpn_equiv_eval blk.headPc m blk.elems blk.wf]
          exact rpn_program_bisim blk.headPc m blk.elems blk.wf

/-- Instantiation of `Fireball.Gluing.switching_preserves` connecting plain WASM,
    inline RPN evaluation (`rpn_program_bisim`), and Tier 3 JIT lowering
    (`jit_compile_rpn_equiv_eval`). Any finite block-level switching schedule preserves
    the full sequence of post-block states (locals, stack, memory, exact trap PC)
    and the final state. -/
theorem rpn_jit_switching_preserves (s : TaggedExecState)
    (schedule : List (ExecEngine × WellFormedRpnBlock)) :
    Prod.map id Prod.snd
      (Fireball.Gluing.run
        (fun q a => engineBlockStep a.1 (moveExecEngine a.1 q) a.2) s schedule) =
    Fireball.Gluing.run refBlockStep s.2 (schedule.map Prod.snd) :=
  Fireball.Gluing.switching_preserves
    moveExecEngine engineBlockStep refBlockStep Prod.snd
    (fun _ _ => rfl)
    (fun e q blk => by
      simp only [engineBlockStep, refBlockStep, Prod.map, id]
      rw [execBlockByEngine_equiv_wasm e q.2 blk])
    s schedule

/-- Non-vacuity witness: switching `.rpn` -> `.jit` -> `.wasm` across three blocks
    produces the exact same final locals, stack, and trap state as plain WASM. -/
example :
    let init : MachineState := { locals := fun _ => 0, stack := [] }
    let blk1 : WellFormedRpnBlock :=
      ⟨0, [.pushI 3, .pushI 4, .binop .add 2, .endL 0], by simp [programWellFormed, elemWellFormed]⟩
    let blk2 : WellFormedRpnBlock :=
      ⟨10, [.pushL 0, .pushI 5, .binop .mul 2, .endStack], by simp [programWellFormed, elemWellFormed]⟩
    let blk3 : WellFormedRpnBlock :=
      ⟨20, [.pushI 1, .binop .add 1, .endL 1], by simp [programWellFormed, elemWellFormed]⟩
    let sched : List (ExecEngine × WellFormedRpnBlock) :=
      [(.rpn, blk1), (.jit, blk2), (.wasm, blk3)]
    let switched := (Fireball.Gluing.run
      (fun q a => engineBlockStep a.1 (moveExecEngine a.1 q) a.2) (.wasm, some init) sched).2.2
    let ref := (Fireball.Gluing.run refBlockStep (some init) (sched.map Prod.snd)).2
    switched.map (fun m => (m.locals 0, m.locals 1, m.stack, m.trap)) = some (7, 36, [], none) ∧
    ref.map (fun m => (m.locals 0, m.locals 1, m.stack, m.trap)) = some (7, 36, [], none) :=
  ⟨rfl, rfl⟩

end Fireball.Wasm
