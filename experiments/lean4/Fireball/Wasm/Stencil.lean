import Fireball.Wasm.Rpn

namespace Fireball.Wasm

/-- Flat stencil IR emitted by Tier 3 JIT directly from inline RPN elements
    (no runtime `rpnPool` cursor; `endStack` emits 0 stencils). Physical ARMv8-M encoding is TBD. -/
inductive StencilOp where
  | emitLocalGet (pc off : Nat)
  | emitConst (pc : Nat) (v : Word32)
  | emitBinOp (pc : Nat) (op : RpnBinOp)
  | emitUnOp (pc : Nat) (op : RpnUnOp)
  | emitMemLoad (pc memOff : Nat)
  | emitMemStore (pc memOff : Nat)
  | emitLocalSet (pc off : Nat)
  | emitLocalTee (pc off : Nat)
deriving DecidableEq, Repr

def compileOperandStencil (pc : Nat) : SpecOperand → List StencilOp
  | .loc off => [.emitLocalGet pc off]
  | .imm v   => [.emitConst pc v]
  | .temp    => []

def compileDestStencil (pc : Nat) : DestKind → Option Nat → List StencilOp
  | .L, some dst => [.emitLocalSet pc dst]
  | _, _         => []

def compileRpnElemToStencils (headPc : Nat) : RpnElem → List StencilOp
  | .pushL off         => [.emitLocalGet headPc off]
  | .pushI v           => [.emitConst headPc v]
  | .binop op dist     => [.emitBinOp (headPc + dist) op]
  | .unop op           => [.emitUnOp headPc op]
  | .numericOp op dist => [.emitBinOp (headPc + dist) op]
  | .fcSatOp sub v     => [.emitConst headPc (fcSatEval sub v)]
  | .loadOp off dist   => [.emitMemLoad (headPc + dist) off]
  | .storeOp off dist  => [.emitMemStore (headPc + dist) off]
  | .storeEnd off dist => [.emitMemStore (headPc + dist) off]
  | .spec id l r dst   =>
      compileOperandStencil headPc l ++ compileOperandStencil headPc r ++
      [.emitBinOp headPc (specDesc id).op] ++
      compileDestStencil headPc (specDesc id).dst dst
  | .endL off          => [.emitLocalSet headPc off]
  | .endTee off        => [.emitLocalTee headPc off]
  | .endStack          => []

def compileRpnToStencils (headPc : Nat) : List RpnElem → List StencilOp
  | [] => []
  | e :: es => compileRpnElemToStencils headPc e ++ compileRpnToStencils headPc es

def stepStencil (st : MachineState) : StencilOp → Option MachineState
  | .emitLocalGet pc off => stepAt pc st (.localGet off)
  | .emitConst pc v      => stepAt pc st (.const v)
  | .emitBinOp pc op     => stepAt pc st (.binop op)
  | .emitUnOp pc op      => stepAt pc st (.unop op)
  | .emitMemLoad pc off  => stepAt pc st (.memLoad off)
  | .emitMemStore pc off => stepAt pc st (.memStore off)
  | .emitLocalSet pc off => stepAt pc st (.localSet off)
  | .emitLocalTee pc off => stepAt pc st (.localTee off)

def execStencils (st : MachineState) : List StencilOp → Option MachineState
  | [] => some st
  | s :: rest =>
      match st.trap with
      | some _ => some st
      | none =>
          match stepStencil st s with
          | none => none
          | some st' => execStencils st' rest

def stencilToInstr : StencilOp → Nat × Instr
  | .emitLocalGet pc off => (pc, .localGet off)
  | .emitConst pc v      => (pc, .const v)
  | .emitBinOp pc op     => (pc, .binop op)
  | .emitUnOp pc op      => (pc, .unop op)
  | .emitMemLoad pc off  => (pc, .memLoad off)
  | .emitMemStore pc off => (pc, .memStore off)
  | .emitLocalSet pc off => (pc, .localSet off)
  | .emitLocalTee pc off => (pc, .localTee off)

theorem execStencils_trap_id (st : MachineState) (ops : List StencilOp)
    (h : st.trap.isSome = true) : execStencils st ops = some st := by
  cases ops with
  | nil => rfl
  | cons s rest =>
      cases ht : st.trap with
      | none => simp [ht] at h
      | some _ => simp [execStencils, ht]

theorem stencilToInstr_equiv (st : MachineState) (ops : List StencilOp) :
    execStencils st ops = execAtProg st (ops.map stencilToInstr) := by
  induction ops generalizing st with
  | nil => simp [execStencils, execAtProg]
  | cons s rest ih =>
      simp only [execStencils, execAtProg, List.map]
      cases htr : st.trap with
      | some _ => rfl
      | none =>
          have hStep : stepStencil st s = stepAt (stencilToInstr s).1 st (stencilToInstr s).2 := by
            cases s <;> rfl
          rw [hStep]
          cases hs : stepAt (stencilToInstr s).1 st (stencilToInstr s).2 with
          | none => rfl
          | some st' =>
              simp only []
              cases ht' : st'.trap with
              | some _ =>
                  exact execStencils_trap_id st' rest (by simp [ht'])
              | none =>
                  exact ih st'

theorem compileRpnElemToStencils_lower (headPc : Nat) (e : RpnElem) :
    (compileRpnElemToStencils headPc e).map stencilToInstr = expandElemToWasm headPc e := by
  cases e with
  | pushL _ | pushI _ | binop _ _ | unop _ | numericOp _ _ | fcSatOp _ _
  | loadOp _ _ | storeOp _ _ | storeEnd _ _
  | endL _ | endTee _ | endStack =>
      simp [compileRpnElemToStencils, stencilToInstr, expandElemToWasm]
  | spec id l r dst =>
      cases l <;> cases r <;> cases h : (specDesc id).dst <;> cases dst <;>
        simp [compileRpnElemToStencils, compileOperandStencil, compileDestStencil,
              stencilToInstr, expandElemToWasm, operandToInstr, destToInstr, h]

theorem compileRpnToStencils_lower (headPc : Nat) (elems : List RpnElem) :
    (compileRpnToStencils headPc elems).map stencilToInstr = expandProgram headPc elems := by
  induction elems with
  | nil => simp [compileRpnToStencils, expandProgram]
  | cons e es ih =>
      simp [compileRpnToStencils, expandProgram, List.map_append,
            compileRpnElemToStencils_lower, ih]

/-- Claim R1 (JIT): lowering inline RPN elements directly into flat `StencilOp` sequences
    (with no runtime annotation cursor) preserves exact evaluation semantics and trap PC. -/
theorem jit_compile_rpn_equiv_eval (headPc : Nat) (st : MachineState) (elems : List RpnElem)
    (hwf : programWellFormed elems) :
    execStencils st (compileRpnToStencils headPc elems) = evalRpnProgram headPc st elems := by
  rw [stencilToInstr_equiv, compileRpnToStencils_lower]
  exact (rpn_program_bisim headPc st elems hwf).symm

/-- `endStack` produces zero stencils in the flat JIT stream. -/
theorem compile_endStack_emits_zero (headPc : Nat) :
    compileRpnElemToStencils headPc .endStack = [] := rfl

end Fireball.Wasm
