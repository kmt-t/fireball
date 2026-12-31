import Fireball.Wasm.Semantics
import Fireball.Wasm.Saturation

namespace Fireball.Wasm

/-! ### 2. `{RPN_ExpressionEvaluation}` formal model & bisimulation (Claims N1, R1, R2, R3) -/

/-- Pending operand source kinds (`L`: local, `I`: i32 immediate, `T`: VM stack temp). -/
inductive OpndKind where
  | L | I | T
deriving DecidableEq, Repr

/-- Specialized form destination kinds (`T`: temp, `L`: local + END, `VM`: stack + END_STACK). -/
inductive DestKind where
  | T | L | VM
deriving DecidableEq, Repr

/-- Operand descriptor matching a specialized form's encoded payload. -/
inductive SpecOperand where
  | loc (wordOff : Nat)
  | imm (val : Word32)
  | temp
deriving DecidableEq, Repr

/-- Return the operand source kind. -/
def SpecOperand.kind : SpecOperand → OpndKind
  | .loc _ => .L
  | .imm _ => .I
  | .temp  => .T

/-- All 18 specialized forms (`0x18..0x29`) from `rpn_expression.md` §3.3. -/
inductive SpecFormId where
  | s0  | s1  | s2  | s3  | s4  | s5
  | s6  | s7  | s8  | s9  | s10 | s11
  | s12 | s13 | s14 | s15 | s16 | s17
deriving DecidableEq, Repr

structure SpecDesc where
  code : Nat
  op   : RpnBinOp
  lhs  : OpndKind
  rhs  : OpndKind
  dst  : DestKind
deriving DecidableEq, Repr

/-- Exact specification table for `0x18..0x29` (`rpn_expression.md` §3.3). -/
def specDesc : SpecFormId → SpecDesc
  | .s0  => ⟨0x18, .mul,  .L, .L, .T⟩
  | .s1  => ⟨0x19, .shrS, .T, .I, .T⟩
  | .s2  => ⟨0x1A, .add,  .L, .I, .T⟩
  | .s3  => ⟨0x1B, .add,  .L, .I, .VM⟩
  | .s4  => ⟨0x1C, .add,  .L, .L, .T⟩
  | .s5  => ⟨0x1D, .add,  .T, .I, .T⟩
  | .s6  => ⟨0x1E, .add,  .T, .I, .VM⟩
  | .s7  => ⟨0x1F, .mul,  .L, .I, .T⟩
  | .s8  => ⟨0x20, .shrU, .T, .I, .T⟩
  | .s9  => ⟨0x21, .shrS, .T, .I, .VM⟩
  | .s10 => ⟨0x22, .shrU, .T, .I, .VM⟩
  | .s11 => ⟨0x23, .ne,   .T, .I, .T⟩
  | .s12 => ⟨0x24, .ltS,  .L, .L, .T⟩
  | .s13 => ⟨0x25, .shrU, .L, .I, .T⟩
  | .s14 => ⟨0x26, .shl,  .L, .I, .T⟩
  | .s15 => ⟨0x27, .ne,   .T, .I, .VM⟩
  | .s16 => ⟨0x28, .add,  .L, .I, .L⟩
  | .s17 => ⟨0x29, .add,  .T, .L, .L⟩

/-- None of the 18 specialized forms can trap (all use non-div/rem ops). -/
theorem specDesc_never_divRem (id : SpecFormId) : (specDesc id).op.isDivRem = false := by
  cases id <;> decide

/-- All 18 specialized forms have `rhs ≠ T`, so stack-top operands always sit on `lhs`. -/
theorem specDesc_rhs_not_temp (id : SpecFormId) : (specDesc id).rhs ≠ .T := by
  cases id <;> decide

/-- RPN annotation element stream (headerless inline RPN, 256 slots, abstracting L8/L16 and I8/I32 widths). -/
inductive RpnElem where
  | pushL (wordOff : Nat)
  | pushI (val : Word32)
  | binop (op : RpnBinOp) (dist : Nat)
  | unop (op : RpnUnOp)
  | spec (id : SpecFormId) (lhs rhs : SpecOperand) (dstLocal : Option Nat)
  | numericOp (op : RpnBinOp) (dist : Nat)
  | fcSatOp (subop : Nat) (val : Word32)
  | loadOp (memOff dist : Nat)
  | storeOp (memOff dist : Nat)
  | storeEnd (memOff dist : Nat)
  | endL (wordOff : Nat)
  | endTee (wordOff : Nat)
  | endStack
deriving DecidableEq, Repr

/-- Exact WASM instruction sequence denoted by one RPN annotation element. -/
def operandToInstr (pc : Nat) : SpecOperand → List (Nat × Instr)
  | .loc off => [(pc, .localGet off)]
  | .imm v   => [(pc, .const v)]
  | .temp    => []

def destToInstr (pc : Nat) : DestKind → Option Nat → List (Nat × Instr)
  | .L, some dst => [(pc, .localSet dst)]
  | _, _         => []

def expandElemToWasm (headPc : Nat) : RpnElem → List (Nat × Instr)
  | .pushL off         => [(headPc, .localGet off)]
  | .pushI v           => [(headPc, .const v)]
  | .binop op dist     => [(headPc + dist, .binop op)]
  | .unop op           => [(headPc, .unop op)]
  | .numericOp op dist => [(headPc + dist, .binop op)]
  | .fcSatOp sub v     => [(headPc, .const (fcSatEval sub v))]
  | .loadOp off dist   => [(headPc + dist, .memLoad off)]
  | .storeOp off dist  => [(headPc + dist, .memStore off)]
  | .storeEnd off dist => [(headPc + dist, .memStore off)]
  | .spec id l r dst   =>
      operandToInstr headPc l ++ operandToInstr headPc r ++
      [(headPc, .binop (specDesc id).op)] ++
      destToInstr headPc (specDesc id).dst dst
  | .endL off          => [(headPc, .localSet off)]
  | .endTee off        => [(headPc, .localTee off)]
  | .endStack          => []

def expandProgram (headPc : Nat) : List RpnElem → List (Nat × Instr)
  | [] => []
  | e :: es => expandElemToWasm headPc e ++ expandProgram headPc es

/-- Well-formedness of a specialized element against `specDesc`. -/
def specWellFormed (id : SpecFormId) (l r : SpecOperand) (dst : Option Nat) : Bool :=
  let d := specDesc id
  l.kind == d.lhs && r.kind == d.rhs &&
  match d.dst with
  | .L => dst.isSome
  | _  => dst.isNone

def readSpecOperand (st : MachineState) (opnd : SpecOperand) : Option (Word32 × MachineState) :=
  match opnd with
  | .loc off => some (st.locals off, st)
  | .imm v   => some (v, st)
  | .temp    =>
      match st.stack with
      | v :: rest => some (v, { st with stack := rest })
      | [] => none

/-- Direct annotation-pool step semantics (matching `evalRpnExpression` in `rpn_annotations.ts`). -/
def stepRpnElem (headPc : Nat) (st : MachineState) : RpnElem → Option MachineState
  | .pushL off     => some { st with stack := st.locals off :: st.stack }
  | .pushI v       => some { st with stack := v :: st.stack }
  | .unop op       =>
      match st.stack with
      | a :: rest => some { st with stack := evalRpnUnOp op a :: rest }
      | [] => none
  | .binop op dist =>
      match st.stack with
      | b :: a :: rest =>
          match evalRpnBinOp op a b with
          | .ok v    => some { st with stack := v :: rest }
          | .error t => some { st with trap := some (headPc + dist, t) }
      | _ => none
  | .numericOp op dist =>
      match st.stack with
      | b :: a :: rest =>
          match evalRpnBinOp op a b with
          | .ok v    => some { st with stack := v :: rest }
          | .error t => some { st with trap := some (headPc + dist, t) }
      | _ => none
  | .fcSatOp sub v => some { st with stack := fcSatEval sub v :: st.stack }
  | .spec id l r dst =>
      if specWellFormed id l r dst then
        match readSpecOperand st l with
        | none => none
        | some (lv, st1) =>
            match readSpecOperand st1 r with
            | none => none
            | some (rv, st2) =>
                match evalRpnBinOp (specDesc id).op lv rv with
                | .error t => some { st2 with trap := some (headPc, t) }
                | .ok v =>
                    match (specDesc id).dst, dst with
                    | .L, some off => some { st2 with locals := setLocal st2.locals off v }
                    | .L, none     => none
                    | _, _         => some { st2 with stack := v :: st2.stack }
      else none
  | .endL off =>
      match st.stack with
      | v :: rest => some { st with locals := setLocal st.locals off v, stack := rest }
      | [] => none
  | .endTee off =>
      match st.stack with
      | v :: rest => some { st with locals := setLocal st.locals off v, stack := v :: rest }
      | [] => none
  | .loadOp off dist =>
      match st.stack with
      | base :: rest =>
          match memLoadByte st (base.toNat + off) with
          | .ok v    => some { st with stack := v :: rest }
          | .error t => some { st with trap := some (headPc + dist, t) }
      | [] => none
  | .storeOp off dist =>
      match st.stack with
      | val :: base :: rest =>
          match memStoreByte { st with stack := rest } (base.toNat + off) val with
          | .ok st'  => some st'
          | .error t => some { st with trap := some (headPc + dist, t) }
      | _ => none
  | .storeEnd off dist =>
      match st.stack with
      | val :: base :: rest =>
          match memStoreByte { st with stack := rest } (base.toNat + off) val with
          | .ok st'  => some st'
          | .error t => some { st with trap := some (headPc + dist, t) }
      | _ => none
  | .endStack => some st

/-- Execute an RPN annotation element list, stopping immediately on trap. -/
def evalRpnProgram (headPc : Nat) (st : MachineState) : List RpnElem → Option MachineState
  | [] => some st
  | e :: es =>
      match st.trap with
      | some _ => some st
      | none =>
          match stepRpnElem headPc st e with
          | some st' =>
              match st'.trap with
              | some _ => some st'
              | none => evalRpnProgram headPc st' es
          | none => none

/-- Helper: stepping a single operand instruction matches `readSpecOperand` when untrapped
    and the operand stack is non-empty for `.temp`. -/
theorem exec_operandToInstr_eq (headPc : Nat) (st : MachineState) (opnd : SpecOperand)
    (hnt : st.trap = none) (hne : opnd = .temp → st.stack ≠ []) :
    execAtProg st (operandToInstr headPc opnd) =
      (readSpecOperand st opnd).map (fun p => { p.2 with stack := p.1 :: p.2.stack }) := by
  cases opnd with
  | loc off => simp [operandToInstr, execAtProg, stepAt, readSpecOperand, hnt]
  | imm v   => simp [operandToInstr, execAtProg, stepAt, readSpecOperand, hnt]
  | temp    =>
      cases st with
      | mk locals stack trap mem hasMem ownerOk vmmioRead vmmioWrite =>
          simp only at hnt hne
          subst hnt
          cases stack with
          | nil => exact absurd rfl (by exact hne True.intro)
          | cons v rest => simp [operandToInstr, execAtProg, readSpecOperand]

/-- Well-formedness predicate for a single RPN annotation element. -/
def elemWellFormed : RpnElem → Prop
  | .spec id l r dst => specWellFormed id l r dst = true
  | _ => True

/-- Claim R1 (per-element equivalence for ALL elements including all 18 specialized forms). -/
theorem stepRpnElem_equiv_wasm (headPc : Nat) (st : MachineState) (e : RpnElem)
    (hnt : st.trap = none) (hwf : elemWellFormed e) :
    stepRpnElem headPc st e = execAtProg st (expandElemToWasm headPc e) := by
  cases e with
  | pushL off => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt]
  | pushI v   => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt]
  | unop op   =>
      cases hs : st.stack <;> simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hs]
  | binop op dist =>
      cases hst : st.stack with
      | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
      | cons b rest =>
          cases rest with
          | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
          | cons a tail =>
              cases hv : evalRpnBinOp op a b <;>
                simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, hv]
  | numericOp op dist =>
      cases hst : st.stack with
      | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
      | cons b rest =>
          cases rest with
          | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
          | cons a tail =>
              cases hv : evalRpnBinOp op a b <;>
                simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, hv]
  | fcSatOp sub v => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt]
  | loadOp off dist =>
      cases hst : st.stack with
      | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
      | cons base rest =>
          cases hv : memLoadByte st (base.toNat + off) <;>
            simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, hv]
  | storeOp off dist =>
      cases hst : st.stack with
      | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
      | cons val rest =>
          cases rest with
          | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
          | cons base tail =>
              have htrap_eq : { st with stack := tail, trap := none } = { st with stack := tail } := by
                cases st; simp at hnt; simp [hnt]
              cases hv : memStoreByte { st with stack := tail } (base.toNat + off) val with
              | error t => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, htrap_eq, hv]
              | ok st' =>
                  have hst'_nt : st'.trap = none :=
                    (memStoreByte_preserves_trap_and_stack _ _ _ _ hv).1.trans hnt
                  simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, htrap_eq, hv, hst'_nt]
  | storeEnd off dist =>
      cases hst : st.stack with
      | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
      | cons val rest =>
          cases rest with
          | nil => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst]
          | cons base tail =>
              have htrap_eq : { st with stack := tail, trap := none } = { st with stack := tail } := by
                cases st; simp at hnt; simp [hnt]
              cases hv : memStoreByte { st with stack := tail } (base.toNat + off) val with
              | error t => simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, htrap_eq, hv]
              | ok st' =>
                  have hst'_nt : st'.trap = none :=
                    (memStoreByte_preserves_trap_and_stack _ _ _ _ hv).1.trans hnt
                  simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hst, htrap_eq, hv, hst'_nt]
  | endL off =>
      cases hs : st.stack <;> simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hs]
  | endTee off =>
      cases hs : st.stack <;> simp [stepRpnElem, expandElemToWasm, execAtProg, stepAt, hnt, hs]
  | endStack => simp [stepRpnElem, expandElemToWasm, execAtProg]
  | spec id l r dst =>
      have hnd := specDesc_never_divRem id
      have hrhs := specDesc_rhs_not_temp id
      simp only [elemWellFormed, specWellFormed, Bool.and_eq_true, beq_iff_eq] at hwf
      rcases hwf with ⟨⟨hlk, hrk⟩, hdst⟩
      have hnl : ∀ lv st1, readSpecOperand st l = some (lv, st1) → st1.trap = none := by
        intro lv st1 h
        cases l <;> simp [readSpecOperand] at h
        · rcases h with ⟨_, rfl⟩; exact hnt
        · rcases h with ⟨_, rfl⟩; exact hnt
        · cases hs : st.stack <;> simp [hs] at h; rcases h with ⟨_, rfl⟩; exact hnt
      have hspec_finish :
          ∀ (rIns : Instr) (rv : Word32) (st1 : MachineState),
            st1.trap = none →
            (∀ lv, stepAt headPc { st1 with stack := lv :: st1.stack } rIns =
              some { st1 with stack := rv :: lv :: st1.stack }) →
            readSpecOperand st1 r = some (rv, st1) →
            operandToInstr headPc r = [(headPc, rIns)] →
            ∀ lv, readSpecOperand st l = some (lv, st1) →
              stepRpnElem headPc st (.spec id l r dst) =
                execAtProg st (expandElemToWasm headPc (.spec id l r dst)) := by
        intro rIns rv st1 hst1_nt hstepR hrRead hrInstr lv hl
        have hne : l = .temp → st.stack ≠ [] := by
          intro hlt hs
          subst hlt
          simp [readSpecOperand, hs] at hl
        have hstep_l : execAtProg st (operandToInstr headPc l) = some { st1 with stack := lv :: st1.stack } := by
          have := exec_operandToInstr_eq headPc st l hnt hne
          rw [hl] at this
          exact this
        rcases evalRpnBinOp_non_div_never_traps (specDesc id).op lv rv hnd with ⟨res, hres⟩
        have h1 : execAtProg st (operandToInstr headPc l ++ [(headPc, rIns), (headPc, .binop (specDesc id).op)]) =
            some { st1 with stack := res :: st1.stack } := by
          rw [execAtProg_append_ok st { st1 with stack := lv :: st1.stack } _ _ hstep_l hst1_nt]
          simp only [execAtProg, hst1_nt]
          have hR := hstepR lv
          rw [hst1_nt] at hR
          rw [hR]
          simp only [stepAt, hres]
        simp only [stepRpnElem, specWellFormed, hlk, hrk, hdst, hl, hrRead, hres, expandElemToWasm, hrInstr]
        cases hdk : (specDesc id).dst with
        | L =>
            simp only [hdk] at hdst
            cases dst with
            | none => simp at hdst
            | some doff =>
                have hpre : operandToInstr headPc l ++ [(headPc, rIns)] ++ [(headPc, .binop (specDesc id).op)] ++ destToInstr headPc .L (some doff) =
                    (operandToInstr headPc l ++ [(headPc, rIns), (headPc, .binop (specDesc id).op)]) ++ [(headPc, .localSet doff)] := by
                  simp [destToInstr, List.append_assoc]
                rw [hpre, execAtProg_append_ok _ _ _ _ h1 hst1_nt]
                simp [execAtProg, stepAt, hst1_nt]
        | T =>
            have hpre : operandToInstr headPc l ++ [(headPc, rIns)] ++ [(headPc, .binop (specDesc id).op)] ++ destToInstr headPc .T dst =
                operandToInstr headPc l ++ [(headPc, rIns), (headPc, .binop (specDesc id).op)] := by
              simp [destToInstr, List.append_assoc]
            rw [hpre, h1]
            cases dst <;> simp
        | VM =>
            have hpre : operandToInstr headPc l ++ [(headPc, rIns)] ++ [(headPc, .binop (specDesc id).op)] ++ destToInstr headPc .VM dst =
                operandToInstr headPc l ++ [(headPc, rIns), (headPc, .binop (specDesc id).op)] := by
              simp [destToInstr, List.append_assoc]
            rw [hpre, h1]
            cases dst <;> simp
      cases hr : r with
      | temp =>
          have : r.kind = .T := by simp [hr, SpecOperand.kind]
          exact absurd (hrk.symm.trans this) hrhs
      | loc roff =>
          cases hl : readSpecOperand st l with
          | none =>
              cases l <;> simp [readSpecOperand] at hl
              cases hs : st.stack with
              | nil => simp [stepRpnElem, specWellFormed, hlk, hdst, expandElemToWasm, operandToInstr, execAtProg, stepAt, hnt, hs, readSpecOperand]
              | cons _ _ => simp [hs] at hl
          | some p =>
              rw [← hr]
              exact hspec_finish (.localGet roff) (p.2.locals roff) p.2 (hnl p.1 p.2 hl)
                (fun lv => rfl) (by simp [hr, readSpecOperand]) (by simp [hr, operandToInstr]) p.1 hl
      | imm rv =>
          cases hl : readSpecOperand st l with
          | none =>
              cases l <;> simp [readSpecOperand] at hl
              cases hs : st.stack with
              | nil => simp [stepRpnElem, specWellFormed, hlk, hdst, expandElemToWasm, operandToInstr, execAtProg, stepAt, hnt, hs, readSpecOperand]
              | cons _ _ => simp [hs] at hl
          | some p =>
              rw [← hr]
              exact hspec_finish (.const rv) rv p.2 (hnl p.1 p.2 hl)
                (fun lv => rfl) (by simp [hr, readSpecOperand]) (by simp [hr, operandToInstr]) p.1 hl

/-- All elements in an RPN annotation program are well-formed. -/
def programWellFormed : List RpnElem → Prop
  | [] => True
  | e :: es => elemWellFormed e ∧ programWellFormed es

/-- Claim R1 (full `{RPN_ExpressionEvaluation}` bisimulation theorem). -/
theorem rpn_program_bisim (headPc : Nat) (st : MachineState) (elems : List RpnElem)
    (hwf : programWellFormed elems) :
    evalRpnProgram headPc st elems = execAtProg st (expandProgram headPc elems) := by
  induction elems generalizing st with
  | nil => simp [evalRpnProgram, expandProgram, execAtProg]
  | cons e es ih =>
      rcases hwf with ⟨he, hes⟩
      simp only [evalRpnProgram, expandProgram]
      cases htr : st.trap with
      | some _ =>
          exact (execAtProg_trap_id st _ (by simp [htr])).symm
      | none =>
          have hstep := stepRpnElem_equiv_wasm headPc st e htr he
          rw [hstep]
          cases hex : execAtProg st (expandElemToWasm headPc e) with
          | none =>
              exact (execAtProg_append_none st _ _ hex).symm
          | some s' =>
              dsimp only
              cases hs' : s'.trap with
              | some _ =>
                  exact (execAtProg_append_trap st s' _ _ hex (by simp [hs'])).symm
              | none =>
                  rw [execAtProg_append_ok st s' _ _ hex hs']
                  exact ih s' hes

/-- Claim R2: `div_s` / `div_u` / `rem_s` / `rem_u` trap halts immediately with exact
    `headPc + dist` and never mutates locals (trailing `endL` is never executed). -/
theorem rpn_div_rem_trap_preserves_state_and_pc (headPc dist dst : Nat) (op : RpnBinOp)
    (st : MachineState) (a b : Word32) (tail : List Word32) (t : TrapKind)
    (hnt : st.trap = none)
    (hs : st.stack = b :: a :: tail)
    (htrap : evalRpnBinOp op a b = .error t) :
    evalRpnProgram headPc st [.binop op dist, .endL dst] =
      some { st with trap := some (headPc + dist, t) } := by
  simp [evalRpnProgram, stepRpnElem, hnt, hs, htrap]

/-- Claim R2 concrete witness: `INT_MIN / -1` reports `headPc + dist` with `intOverflow`. -/
theorem divS_overflow_reports_exact_pc (headPc dist dst : Nat) (st : MachineState)
    (tail : List Word32) (hnt : st.trap = none)
    (hs : st.stack = BitVec.allOnes 32 :: BitVec.intMin 32 :: tail) :
    evalRpnProgram headPc st [.binop .divS dist, .endL dst] =
      some { st with trap := some (headPc + dist, .intOverflow) } := by
  apply rpn_div_rem_trap_preserves_state_and_pc headPc dist dst .divS st (BitVec.intMin 32) (BitVec.allOnes 32) tail .intOverflow hnt hs
  simp [evalRpnBinOp]

/-- Claim R2 concrete witness: division by zero reports `headPc + dist` with `divZero`. -/
theorem divS_zero_reports_exact_pc (headPc dist dst : Nat) (st : MachineState)
    (a : Word32) (tail : List Word32) (hnt : st.trap = none)
    (hs : st.stack = 0 :: a :: tail) :
    evalRpnProgram headPc st [.binop .divS dist, .endL dst] =
      some { st with trap := some (headPc + dist, .divZero) } := by
  apply rpn_div_rem_trap_preserves_state_and_pc headPc dist dst .divS st a 0 tail .divZero hnt hs
  simp [evalRpnBinOp]

/-- Claim R4a: trapping `storeOp` halts immediately at `headPc + dist`, never mutates memory or locals,
    and suppresses trailing `endL`. -/
theorem rpn_store_trap_no_mutation_and_exact_pc (headPc off dist dst : Nat)
    (st : MachineState) (val base : Word32) (tail : List Word32) (t : TrapKind)
    (hnt : st.trap = none)
    (hs : st.stack = val :: base :: tail)
    (htrap : memStoreByte { st with stack := tail } (base.toNat + off) val = .error t) :
    evalRpnProgram headPc st [.storeOp off dist, .endL dst] =
      some { st with trap := some (headPc + dist, t) } := by
  cases st; simp only at hnt hs htrap ⊢; subst hnt; simp [evalRpnProgram, stepRpnElem, hs, htrap]

/-- Claim R4b: if a preceding `storeOp` commits `st1` and a later `storeOp` traps,
    the committed `st1.mem` is preserved while the failing store halts at `headPc + d2`. -/
theorem rpn_prior_store_kept_on_later_trap (headPc off1 d1 off2 d2 : Nat)
    (st st1 : MachineState) (v1 b1 v2 b2 : Word32) (t1 t2 : List Word32) (tk : TrapKind)
    (hnt : st.trap = none)
    (hnt1 : st1.trap = none)
    (hs1 : st.stack = v1 :: b1 :: t1)
    (hs2 : st1.stack = v2 :: b2 :: t2)
    (hok : memStoreByte { st with stack := t1 } (b1.toNat + off1) v1 = .ok st1)
    (htrap : memStoreByte { st1 with stack := t2 } (b2.toNat + off2) v2 = .error tk) :
    evalRpnProgram headPc st [.storeOp off1 d1, .storeOp off2 d2] =
      some { st1 with trap := some (headPc + d2, tk) } := by
  cases st; cases st1; simp only at hnt hnt1 hs1 hs2 hok htrap ⊢; subst hnt; subst hnt1
  simp [evalRpnProgram, stepRpnElem, hs1, hs2, hok, htrap]

/-- Helper: reading one spec operand preserves any stack prefix below its consumed temp slot. -/
theorem readSpecOperand_preserves_prefix (opnd : SpecOperand) (st : MachineState)
    (work pfx : List Word32) (v : Word32) (st' : MachineState)
    (hnt : st.trap = none)
    (hs : st.stack = work ++ pfx)
    (hmin : (if opnd == .temp then 1 else 0) ≤ work.length)
    (h : readSpecOperand st opnd = some (v, st')) :
    ∃ work', st'.stack = work' ++ pfx ∧ (if opnd == .temp then work.length - 1 else work.length) = work'.length ∧
      { st' with stack := st.stack } = st ∧ st'.trap = none := by
  cases opnd with
  | loc _ => simp [readSpecOperand] at h; rcases h with ⟨_, rfl⟩; exact ⟨work, hs, rfl, rfl, hnt⟩
  | imm _ => simp [readSpecOperand] at h; rcases h with ⟨_, rfl⟩; exact ⟨work, hs, rfl, rfl, hnt⟩
  | temp  =>
      cases work with
      | nil => simp at hmin
      | cons _ ws =>
          simp [readSpecOperand, hs] at h
          rcases h with ⟨_, rfl⟩
          refine ⟨ws, rfl, rfl, ?_, hnt⟩
          cases st; simp at hs; simp [hs]

/-- Claim R3: evaluating an element whose temp pops stay within `work` preserves `pfx`
    verbatim (both on normal completion and on trap). -/
theorem rpn_elem_preserves_prefix (headPc : Nat) (e : RpnElem) (st : MachineState)
    (work pfx : List Word32) (st' : MachineState)
    (hnt : st.trap = none)
    (hs : st.stack = work ++ pfx)
    (hmin : match e with
      | .pushL _ | .pushI _ | .fcSatOp _ _ | .endStack => True
      | .unop _ | .endL _ | .endTee _ | .loadOp _ _ => 1 ≤ work.length
      | .binop _ _ | .numericOp _ _ | .storeOp _ _ | .storeEnd _ _ => 2 ≤ work.length
      | .spec _ l r _ =>
          (if l == .temp then 1 else 0) + (if r == .temp then 1 else 0) ≤ work.length)
    (hstep : stepRpnElem headPc st e = some st') :
    ∃ work', st'.stack = work' ++ pfx := by
  cases e with
  | pushL off => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨st.locals off :: work, rfl⟩
  | pushI v   => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨v :: work, rfl⟩
  | fcSatOp sub v => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨fcSatEval sub v :: work, rfl⟩
  | endStack  => simp [stepRpnElem] at hstep; cases hstep; exact ⟨work, hs⟩
  | loadOp off dist =>
      cases work with
      | nil => simp at hmin
      | cons base ws =>
          simp only [stepRpnElem, hs, List.cons_append] at hstep
          cases hv : memLoadByte st (base.toNat + off) with
          | error _ => rw [hv] at hstep; cases hstep; exact ⟨base :: ws, by simp [List.cons_append]⟩
          | ok v    => rw [hv] at hstep; cases hstep; exact ⟨v :: ws, rfl⟩
  | storeOp off dist =>
      cases work with
      | nil => simp at hmin
      | cons val rest =>
          cases rest with
          | nil => simp at hmin
          | cons base ws =>
              simp only [stepRpnElem, hs, List.cons_append] at hstep
              cases hv : memStoreByte { st with stack := ws ++ pfx } (base.toNat + off) val with
              | error _ => rw [hv] at hstep; cases hstep; exact ⟨val :: base :: ws, by simp [List.cons_append]⟩
              | ok s1   =>
                  rw [hv] at hstep; cases hstep
                  exact ⟨ws, (memStoreByte_preserves_trap_and_stack _ _ _ _ hv).2⟩
  | storeEnd off dist =>
      cases work with
      | nil => simp at hmin
      | cons val rest =>
          cases rest with
          | nil => simp at hmin
          | cons base ws =>
              simp only [stepRpnElem, hs, List.cons_append] at hstep
              cases hv : memStoreByte { st with stack := ws ++ pfx } (base.toNat + off) val with
              | error _ => rw [hv] at hstep; cases hstep; exact ⟨val :: base :: ws, by simp [List.cons_append]⟩
              | ok s1   =>
                  rw [hv] at hstep; cases hstep
                  exact ⟨ws, (memStoreByte_preserves_trap_and_stack _ _ _ _ hv).2⟩
  | unop op =>
      cases work with
      | nil => simp at hmin
      | cons a ws => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨evalRpnUnOp op a :: ws, rfl⟩
  | endL off =>
      cases work with
      | nil => simp at hmin
      | cons _ ws => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨ws, rfl⟩
  | endTee off =>
      cases work with
      | nil => simp at hmin
      | cons v ws => simp [stepRpnElem, hs] at hstep; cases hstep; exact ⟨v :: ws, rfl⟩
  | binop op dist =>
      cases work with
      | nil => simp at hmin
      | cons b ws =>
          cases ws with
          | nil => simp at hmin
          | cons a rest =>
              cases hv : evalRpnBinOp op a b with
              | error _ => simp [stepRpnElem, hs, hv] at hstep; cases hstep; exact ⟨b :: a :: rest, by simp [List.cons_append]⟩
              | ok v    => simp [stepRpnElem, hs, hv] at hstep; cases hstep; exact ⟨v :: rest, rfl⟩
  | numericOp op dist =>
      cases work with
      | nil => simp at hmin
      | cons b ws =>
          cases ws with
          | nil => simp at hmin
          | cons a rest =>
              cases hv : evalRpnBinOp op a b with
              | error _ => simp [stepRpnElem, hs, hv] at hstep; cases hstep; exact ⟨b :: a :: rest, by simp [List.cons_append]⟩
              | ok v    => simp [stepRpnElem, hs, hv] at hstep; cases hstep; exact ⟨v :: rest, rfl⟩
  | spec id l r dst =>
      dsimp only [stepRpnElem] at hstep
      split at hstep
      · case isTrue =>
          cases hl : readSpecOperand st l with
          | none => rw [hl] at hstep; cases hstep
          | some p1 =>
              rcases p1 with ⟨lv, st1⟩
              rw [hl] at hstep
              have hl_min : (if l == .temp then 1 else 0) ≤ work.length := by omega
              rcases readSpecOperand_preserves_prefix l st work pfx lv st1 hnt hs hl_min hl with ⟨w1, hw1, hlen1, _, hnt1⟩
              dsimp only at hstep
              cases hr : readSpecOperand st1 r with
              | none => rw [hr] at hstep; cases hstep
              | some p2 =>
                  rcases p2 with ⟨rv, st2⟩
                  rw [hr] at hstep
                  dsimp only at hstep
                  have hr_min : (if r == .temp then 1 else 0) ≤ w1.length := by
                    rw [← hlen1]
                    by_cases h1 : (l == .temp) = true <;> by_cases h2 : (r == .temp) = true <;> simp_all <;> omega
                  rcases readSpecOperand_preserves_prefix r st1 w1 pfx rv st2 hnt1 hw1 hr_min hr with ⟨w2, hw2, _, _, _⟩
                  cases hv : evalRpnBinOp (specDesc id).op lv rv with
                  | error _ => rw [hv] at hstep; cases hstep; exact ⟨w2, hw2⟩
                  | ok v =>
                      rw [hv] at hstep
                      dsimp only at hstep
                      split at hstep
                      · cases hstep; exact ⟨w2, hw2⟩
                      · cases hstep
                      · cases hstep; exact ⟨v :: w2, by simp [hw2]⟩
      · case isFalse => cases hstep

end Fireball.Wasm
