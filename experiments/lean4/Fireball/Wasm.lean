/-
  Fireball.Wasm: Mathlib-independent Lean 4 formal specification and proofs
  for WASM core subset semantics, RPN optimization soundness, saturating
  truncation bounds, and non-wrapping linear memory bounds checking.

  Corresponds to: docs/specs/wasm_syntax_semantics.md
  Policy: standard Lean 4 logic only (no escape holes or custom postulates).
-/
namespace Fireball.Wasm

/-- Minimal value domain for WASM core i32/i64 semantics. -/
abbrev Word32 := BitVec 32

/-- Value types supported by Fireball (`{Wasm32Only}`). -/
inductive ValType where
  | i32 | i64 | f32 | f64
deriving DecidableEq, Repr

/-- Word width in 32-bit slots (`{GOTCHA-INTP-22}`). -/
def valTypeWords : ValType → Nat
  | .i32 | .f32 => 1
  | .i64 | .f64 => 2

theorem valTypeWords_pos (t : ValType) : 1 ≤ valTypeWords t ∧ valTypeWords t ≤ 2 := by
  cases t <;> decide

/-! ### 1. Non-wrapping linear memory bounds checking (Claim L1) -/

/-- Overflow-free bounds check: `offset ≤ memSize ∧ len ≤ memSize - offset`. -/
def safeInBounds (offset len memSize : Nat) : Bool :=
  decide (offset ≤ memSize ∧ len ≤ memSize - offset)

/-- Mathematical specification equivalent over unbounded naturals. -/
theorem safeInBounds_iff_add_le (offset len memSize : Nat) :
    safeInBounds offset len memSize = true ↔ offset + len ≤ memSize := by
  simp only [safeInBounds, decide_eq_true_eq]
  omega

/-- Non-vacuity witness for safe bounds check. -/
example : safeInBounds 65532 4 65536 = true := by decide
example : safeInBounds 65533 4 65536 = false := by decide

/-- Abstract linear memory store result preserving memory unchanged on OOB trap. -/
def checkedStore (mem : List UInt8) (offset : Nat) (val : List UInt8) :
    Except Unit (List UInt8) :=
  if safeInBounds offset val.length mem.length then
    let prefixBytes := mem.take offset
    let suffixBytes := mem.drop (offset + val.length)
    .ok (prefixBytes ++ val ++ suffixBytes)
  else
    .error ()

/-- OOB trap never mutates memory (Claim L1: No Partial Mutation). -/
theorem checkedStore_oob_no_mutation (mem val : List UInt8) (offset : Nat)
    (h : offset + val.length > mem.length) :
    checkedStore mem offset val = .error () := by
  unfold checkedStore
  have hFalse : safeInBounds offset val.length mem.length = false := by
    cases hb : safeInBounds offset val.length mem.length
    · rfl
    · have := (safeInBounds_iff_add_le offset val.length mem.length).mp hb
      omega
  simp [hFalse]

/-- In-bounds store preserves exact memory length. -/
theorem checkedStore_preserves_length (mem val mem' : List UInt8) (offset : Nat)
    (h : checkedStore mem offset val = .ok mem') :
    mem'.length = mem.length := by
  unfold checkedStore at h
  split at h
  · case isTrue hb =>
    cases h
    have hBound : offset + val.length ≤ mem.length :=
      (safeInBounds_iff_add_le offset val.length mem.length).mp hb
    simp [List.length_append, List.length_take, List.length_drop]
    omega
  · case isFalse => cases h

/-- Non-vacuity witness for checkedStore. -/
example : checkedStore [0, 1, 2, 3] 1 [9, 8] = .ok [0, 9, 8, 3] := by
  simp [checkedStore, safeInBounds]

/-! ### 2. Wrapping i32 arithmetic & RPN optimization soundness (Claims N1, R1, R2) -/

inductive BinOp where
  | add | sub | mul | and | or | xor
deriving DecidableEq, Repr

def evalBinOp : BinOp → Word32 → Word32 → Word32
  | .add, a, b => a + b
  | .sub, a, b => a - b
  | .mul, a, b => a * b
  | .and, a, b => a &&& b
  | .or,  a, b => a ||| b
  | .xor, a, b => a ^^^ b

theorem evalBinOp_add_zero (x : Word32) : evalBinOp .add x 0 = x := by
  simp [evalBinOp]

theorem evalBinOp_zero_add (x : Word32) : evalBinOp .add 0 x = x := by
  simp [evalBinOp]

theorem evalBinOp_sub_zero (x : Word32) : evalBinOp .sub x 0 = x := by
  simp [evalBinOp]

theorem evalBinOp_mul_one (x : Word32) : evalBinOp .mul x 1 = x := by
  simp [evalBinOp]

theorem evalBinOp_one_mul (x : Word32) : evalBinOp .mul 1 x = x := by
  simp [evalBinOp]

theorem evalBinOp_mul_zero (x : Word32) : evalBinOp .mul x 0 = 0 := by
  simp [evalBinOp]

theorem evalBinOp_or_zero (x : Word32) : evalBinOp .or x 0 = x := by
  simp [evalBinOp]

theorem evalBinOp_xor_zero (x : Word32) : evalBinOp .xor x 0 = x := by
  simp [evalBinOp]

theorem evalBinOp_and_allOnes (x : Word32) : evalBinOp .and x (BitVec.allOnes 32) = x := by
  change x &&& BitVec.allOnes 32 = x
  rw [BitVec.and_allOnes]

theorem evalBinOp_and_zero (x : Word32) : evalBinOp .and x 0 = 0 := by
  simp [evalBinOp]

theorem evalBinOp_sub_self (x : Word32) : evalBinOp .sub x x = 0 := by
  simp [evalBinOp]

theorem evalBinOp_xor_self (x : Word32) : evalBinOp .xor x x = 0 := by
  simp [evalBinOp]

theorem evalBinOp_and_self (x : Word32) : evalBinOp .and x x = x := by
  simp [evalBinOp]

theorem evalBinOp_or_self (x : Word32) : evalBinOp .or x x = x := by
  simp [evalBinOp]

/-- Pure stack instructions covered by RPN constant folding and peephole rules. -/
inductive Instr where
  | const (v : Word32)
  | localGet (idx : Nat)
  | localSet (idx : Nat)
  | drop
  | binop (op : BinOp)
  | divS
deriving DecidableEq, Repr

structure MachineState where
  locals : Nat → Word32
  stack  : List Word32
  trap   : Option Nat := none

def setLocal (f : Nat → Word32) (idx : Nat) (v : Word32) : Nat → Word32 :=
  fun i => if i = idx then v else f i

def stepInstr (pc : Nat) (st : MachineState) : Instr → Option MachineState
  | .const v => some { st with stack := v :: st.stack }
  | .localGet i => some { st with stack := st.locals i :: st.stack }
  | .localSet i =>
      match st.stack with
      | v :: rest => some { st with locals := setLocal st.locals i v, stack := rest }
      | [] => none
  | .drop =>
      match st.stack with
      | _ :: rest => some { st with stack := rest }
      | [] => none
  | .binop op =>
      match st.stack with
      | b :: a :: rest => some { st with stack := evalBinOp op a b :: rest }
      | _ => none
  | .divS =>
      match st.stack with
      | b :: a :: rest =>
          if b = 0 ∨ (a = BitVec.intMin 32 ∧ b = BitVec.allOnes 32) then
            some { st with trap := some pc }
          else
            some { st with stack := a.sdiv b :: rest }
      | _ => none

def execProg (pc : Nat) (st : MachineState) : List Instr → Option MachineState
  | [] => some st
  | i :: rest =>
      match stepInstr pc st i with
      | some st' =>
          match st'.trap with
          | some _ => some st' -- Immediate trap stop: never runs rest (Claim R2)
          | none => execProg (pc + 1) st' rest
      | none => none

/-- Constant folding preserves exact stack machine semantics. -/
theorem rpn_const_fold_sound (pc : Nat) (st : MachineState) (op : BinOp)
    (a b : Word32) (rest : List Instr) (hnt : st.trap = none) :
    execProg pc st (.const a :: .const b :: .binop op :: rest) =
      execProg (pc + 2) st (.const (evalBinOp op a b) :: rest) := by
  simp [execProg, stepInstr, hnt]

/-- Dead `const; drop` elimination preserves exact state. -/
theorem rpn_const_drop_sound (pc : Nat) (st : MachineState) (v : Word32)
    (rest : List Instr) (hnt : st.trap = none) :
    execProg pc st (.const v :: .drop :: rest) = execProg (pc + 2) st rest := by
  cases st with
  | mk locals stack trap =>
    simp only at hnt
    subst hnt
    simp [execProg, stepInstr, Nat.add_assoc]

/-- Self-copy `local.get i; local.set i` elimination preserves exact state. -/
theorem rpn_self_copy_sound (pc : Nat) (st : MachineState) (i : Nat)
    (rest : List Instr) (hnt : st.trap = none) :
    execProg pc st (.localGet i :: .localSet i :: rest) = execProg (pc + 2) st rest := by
  cases st with
  | mk locals stack trap =>
    simp only at hnt
    subst hnt
    have hfn : setLocal locals i (locals i) = locals := by
      funext j
      unfold setLocal
      split
      · case isTrue hEq => rw [hEq]
      · rfl
    simp [execProg, stepInstr, hfn, Nat.add_assoc]

/-- Same-local `x - x` folds to `0`. -/
theorem rpn_sub_self_sound (pc : Nat) (st : MachineState) (i : Nat)
    (rest : List Instr) (hnt : st.trap = none) :
    execProg pc st (.localGet i :: .localGet i :: .binop .sub :: rest) =
      execProg (pc + 2) st (.const 0 :: rest) := by
  simp [execProg, stepInstr, evalBinOp, hnt]

/-- Same-local `x ^ x` folds to `0`. -/
theorem rpn_xor_self_sound (pc : Nat) (st : MachineState) (i : Nat)
    (rest : List Instr) (hnt : st.trap = none) :
    execProg pc st (.localGet i :: .localGet i :: .binop .xor :: rest) =
      execProg (pc + 2) st (.const 0 :: rest) := by
  simp [execProg, stepInstr, evalBinOp, hnt]

/-- Division trap halts immediately at `pc` without executing trailing `local.set` (Claim R2). -/
theorem divS_zero_traps_without_trailing_set (pc : Nat) (st : MachineState)
    (a : Word32) (s : List Word32) (dst : Nat) (rest : List Instr)
    (hs : st.stack = 0 :: a :: s) :
    execProg pc st (.divS :: .localSet dst :: rest) =
      some { st with trap := some pc } := by
  simp [execProg, stepInstr, hs]

/-- Signed `INT_MIN / -1` traps deterministically without mutating locals (Claim N1). -/
theorem divS_overflow_traps_without_trailing_set (pc : Nat) (st : MachineState)
    (s : List Word32) (dst : Nat) (rest : List Instr)
    (hs : st.stack = BitVec.allOnes 32 :: BitVec.intMin 32 :: s) :
    execProg pc st (.divS :: .localSet dst :: rest) =
      some { st with trap := some pc } := by
  simp [execProg, stepInstr, hs]

/-! ### 3. Saturation clamp totality (Claim N2: `0xFC 0..7`) -/

def clampSigned32 (v : Int) : Int :=
  if v < -2147483648 then -2147483648
  else if v > 2147483647 then 2147483647
  else v

theorem clampSigned32_in_range (v : Int) :
    -2147483648 ≤ clampSigned32 v ∧ clampSigned32 v ≤ 2147483647 := by
  unfold clampSigned32
  split
  · omega
  · split <;> omega

def clampUnsigned32 (v : Int) : Int :=
  if v < 0 then 0
  else if v > 4294967295 then 4294967295
  else v

theorem clampUnsigned32_in_range (v : Int) :
    0 ≤ clampUnsigned32 v ∧ clampUnsigned32 v ≤ 4294967295 := by
  unfold clampUnsigned32
  split
  · omega
  · split <;> omega

end Fireball.Wasm
