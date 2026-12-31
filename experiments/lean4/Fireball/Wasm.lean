import Fireball.Gluing

/-
  Fireball.Wasm: Mathlib-independent Lean 4 formal specification and proofs
  for WASM core subset semantics, `{RPN_ExpressionEvaluation}` annotation pool
  bisimulation (25 i32 binops, 4 i32 unops, 18 specialized forms, END /
  END_STACK / STACK_TAIL, div/rem trap PC recovery), Tier 3 JIT direct RPN
  lowering equivalence, saturating truncation bounds, and non-wrapping linear
  memory bounds checking.

  Corresponds to:
  - docs/specs/wasm_syntax_semantics.md (Claims L1, N1, N2, R1, R2, R3)
  - docs/components/tier2_runtime/rpn_expression.md (§3.3, §4.1, §7.4)
  - docs/components/tier3_plugins/jit_compiler.md (§1, §3.3, §7.1)
  Policy: standard Lean 4 logic only (no escape holes or custom postulates).
-/
namespace Fireball.Wasm

/-- Minimal value domain for WASM core i32 semantics. -/
abbrev Word32 := BitVec 32

/-- Value types supported by Fireball (`{Wasm32Only}`). -/
inductive ValType where
  | i32 | i64 | f32 | f64
deriving DecidableEq, Repr

/-- Word width in 32-bit slots (`{LocalLayoutTable}`). -/
def valTypeWords : ValType → Nat
  | .i32 | .f32 => 1
  | .i64 | .f64 => 2

theorem valTypeWords_pos (t : ValType) : 1 ≤ valTypeWords t ∧ valTypeWords t ≤ 2 := by
  cases t <;> decide

/-! ### 1. Non-wrapping linear memory bounds checking (Claim L1) -/

/-- Overflow-free bounds check: `offset ≤ memSize ∧ len ≤ memSize - offset`.
For active data segments, `memSize` is the resolved memory's current byte
length, including growth before import (GOTCHA-LOAD-02). -/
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

/-! ### 2. `{RPN_ExpressionEvaluation}` formal model & bisimulation (Claims N1, R1, R2, R3) -/

/-- Exact arithmetic trap kinds raised inside RPN expressions (Claim N1 / R2). -/
inductive TrapKind where
  | divZero
  | intOverflow
  | invalidConversion
  | oobAccess
  | ownerMismatch
  | noMemory
deriving DecidableEq, Repr

/-- All 25 i32 binary operators in handler order (`k = 0..24`). -/
inductive RpnBinOp where
  | add | sub | mul | divS | divU | remS | remU
  | and | or | xor | shl | shrS | shrU | rotl | rotr
  | eq | ne | ltS | ltU | gtS | gtU | leS | leU | geS | geU
deriving DecidableEq, Repr

/-- All 4 i32 unary operators in handler order (`k = 0..3`). -/
inductive RpnUnOp where
  | eqz | clz | ctz | popcnt
deriving DecidableEq, Repr

/-- Internal binary handler index, independent of the encoded opcode. -/
def RpnBinOp.codeIndex : RpnBinOp → Nat
  | .add => 0  | .sub => 1  | .mul => 2  | .divS => 3 | .divU => 4
  | .remS => 5 | .remU => 6 | .and => 7  | .or => 8   | .xor => 9
  | .shl => 10 | .shrS => 11 | .shrU => 12 | .rotl => 13 | .rotr => 14
  | .eq => 15  | .ne => 16  | .ltS => 17 | .ltU => 18 | .gtS => 19
  | .gtU => 20 | .leS => 21 | .leU => 22 | .geS => 23 | .geU => 24

def RpnBinOp.isDivRem (op : RpnBinOp) : Bool :=
  match op with
  | .divS | .divU | .remS | .remU => true
  | _ => false

def boolWord (b : Bool) : Word32 :=
  if b then 1 else 0

/-- Helper counting leading zeros in a 32-bit word. -/
def clzLoop (fuel : Nat) (x : Nat) (acc : Nat) : Nat :=
  match fuel with
  | 0 => acc
  | n + 1 =>
      if x >= (1 <<< n) then acc
      else clzLoop n x (acc + 1)

/-- Helper counting trailing zeros in a 32-bit word. -/
def ctzLoop (fuel : Nat) (x : Nat) (acc : Nat) : Nat :=
  match fuel with
  | 0 => acc
  | n + 1 =>
      if x % 2 = 1 then acc
      else ctzLoop n (x / 2) (acc + 1)

/-- Helper counting set bits in a 32-bit word. -/
def popcntLoop (fuel : Nat) (x : Nat) (acc : Nat) : Nat :=
  match fuel with
  | 0 => acc
  | n + 1 => popcntLoop n (x / 2) (acc + x % 2)

/-- Exact WebAssembly i32 unary semantics matching `rpn_expression.md` §4.1. -/
def evalRpnUnOp : RpnUnOp → Word32 → Word32
  | .eqz, a => boolWord (a == 0)
  | .clz, a => BitVec.ofNat 32 (clzLoop 32 a.toNat 0)
  | .ctz, a => BitVec.ofNat 32 (ctzLoop 32 a.toNat 0)
  | .popcnt, a => BitVec.ofNat 32 (popcntLoop 32 a.toNat 0)

/-- Exact WebAssembly i32 binary semantics matching `rpn_expression.md` §4.1. -/
def evalRpnBinOp (op : RpnBinOp) (a b : Word32) : Except TrapKind Word32 :=
  let s := b.toNat % 32
  match op with
  | .add  => .ok (a + b)
  | .sub  => .ok (a - b)
  | .mul  => .ok (a * b)
  | .divS =>
      if b == 0 then .error .divZero
      else if a == BitVec.intMin 32 && b == BitVec.allOnes 32 then .error .intOverflow
      else .ok (a.sdiv b)
  | .divU =>
      if b == 0 then .error .divZero else .ok (a.udiv b)
  | .remS =>
      if b == 0 then .error .divZero else .ok (a.srem b)
  | .remU =>
      if b == 0 then .error .divZero else .ok (a.umod b)
  | .and  => .ok (a &&& b)
  | .or   => .ok (a ||| b)
  | .xor  => .ok (a ^^^ b)
  | .shl  => .ok (a <<< s)
  | .shrS => .ok (a.sshiftRight s)
  | .shrU => .ok (a.ushiftRight s)
  | .rotl => .ok ((a <<< s) ||| (a.ushiftRight ((32 - s) % 32)))
  | .rotr => .ok ((a.ushiftRight s) ||| (a <<< ((32 - s) % 32)))
  | .eq   => .ok (boolWord (a == b))
  | .ne   => .ok (boolWord (a != b))
  | .ltS  => .ok (boolWord (a.slt b))
  | .ltU  => .ok (boolWord (a.ult b))
  | .gtS  => .ok (boolWord (b.slt a))
  | .gtU  => .ok (boolWord (b.ult a))
  | .leS  => .ok (boolWord (!b.slt a))
  | .leU  => .ok (boolWord (!b.ult a))
  | .geS  => .ok (boolWord (!a.slt b))
  | .geU  => .ok (boolWord (!a.ult b))

/-- Trap condition holds exclusively for the 4 division/remainder operators. -/
theorem evalRpnBinOp_non_div_never_traps (op : RpnBinOp) (a b : Word32)
    (h : op.isDivRem = false) :
    ∃ v, evalRpnBinOp op a b = .ok v := by
  cases op <;> simp [RpnBinOp.isDivRem] at h <;> simp [evalRpnBinOp]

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

/-- Core i32 WASM instructions covered by `{RPN_ExpressionEvaluation}` (including `load`/`store`). -/
inductive Instr where
  | const (v : Word32)
  | localGet (wordOff : Nat)
  | localSet (wordOff : Nat)
  | localTee (wordOff : Nat)
  | binop (op : RpnBinOp)
  | unop (op : RpnUnOp)
  | memLoad (memOff : Nat)
  | memStore (memOff : Nat)
deriving DecidableEq, Repr

/-- Machine state recording exact trap PC `(Option (Nat × TrapKind))` and abstract memory/vMMIO/SHM view. -/
structure MachineState where
  locals     : Nat → Word32
  stack      : List Word32
  trap       : Option (Nat × TrapKind) := none
  mem        : List UInt8 := []
  hasMem     : Bool := true
  ownerOk    : Nat → Bool := fun _ => true
  vmmioRead  : Nat → Option UInt8 := fun _ => none
  vmmioWrite : Nat → UInt8 → Bool := fun _ _ => false

def vmmioBaseAddr : Nat := 0x80000000

/-- Abstract byte load routing Bit-31 addresses through vMMIO/SHM owner checks and RAM via `safeInBounds`. -/
def memLoadByte (st : MachineState) (addr : Nat) : Except TrapKind Word32 :=
  if addr ≥ vmmioBaseAddr then
    if !st.ownerOk addr then .error .ownerMismatch
    else match st.vmmioRead addr with
      | some b => .ok (BitVec.ofNat 32 b.toNat)
      | none   => .error .oobAccess
  else if !st.hasMem then .error .noMemory
  else if safeInBounds addr 1 st.mem.length then
    .ok (BitVec.ofNat 32 ((st.mem.getD addr 0).toNat))
  else .error .oobAccess

/-- Abstract byte store reusing `checkedStore` so OOB / owner / no-memory traps never mutate `st.mem`. -/
def memStoreByte (st : MachineState) (addr : Nat) (val : Word32) : Except TrapKind MachineState :=
  let b := UInt8.ofNat (val.toNat % 256)
  if addr ≥ vmmioBaseAddr then
    if !st.ownerOk addr then .error .ownerMismatch
    else if st.vmmioWrite addr b then .ok st
    else .error .oobAccess
  else if !st.hasMem then .error .noMemory
  else match checkedStore st.mem addr [b] with
    | .ok mem'   => .ok { st with mem := mem' }
    | .error ()  => .error .oobAccess

/-- `memStoreByte` preserves `trap` and `stack` on success. -/
theorem memStoreByte_preserves_trap_and_stack (s0 : MachineState) (addr : Nat) (val : Word32) (s1 : MachineState)
    (h : memStoreByte s0 addr val = .ok s1) : s1.trap = s0.trap ∧ s1.stack = s0.stack := by
  unfold memStoreByte at h
  dsimp only at h
  split at h
  · split at h
    · cases h
    · split at h
      · cases h; exact ⟨rfl, rfl⟩
      · cases h
  · split at h
    · cases h
    · split at h
      · cases h; exact ⟨rfl, rfl⟩
      · cases h

def setLocal (f : Nat → Word32) (idx : Nat) (v : Word32) : Nat → Word32 :=
  fun i => if i = idx then v else f i

/-- Single small-step WASM transition at explicit instruction PC `pc`. -/
def stepAt (pc : Nat) (st : MachineState) : Instr → Option MachineState
  | .const v => some { st with stack := v :: st.stack }
  | .localGet i => some { st with stack := st.locals i :: st.stack }
  | .localSet i =>
      match st.stack with
      | v :: rest => some { st with locals := setLocal st.locals i v, stack := rest }
      | [] => none
  | .localTee i =>
      match st.stack with
      | v :: rest => some { st with locals := setLocal st.locals i v, stack := v :: rest }
      | [] => none
  | .unop op =>
      match st.stack with
      | a :: rest => some { st with stack := evalRpnUnOp op a :: rest }
      | [] => none
  | .binop op =>
      match st.stack with
      | b :: a :: rest =>
          match evalRpnBinOp op a b with
          | .ok v    => some { st with stack := v :: rest }
          | .error t => some { st with trap := some (pc, t) }
      | _ => none
  | .memLoad memOff =>
      match st.stack with
      | base :: rest =>
          match memLoadByte st (base.toNat + memOff) with
          | .ok v    => some { st with stack := v :: rest }
          | .error t => some { st with trap := some (pc, t) }
      | [] => none
  | .memStore memOff =>
      match st.stack with
      | val :: base :: rest =>
          match memStoreByte { st with stack := rest } (base.toNat + memOff) val with
          | .ok st'  => some st'
          | .error t => some { st with trap := some (pc, t) }
      | _ => none

/-- Execute a list of PC-tagged WASM instructions, halting immediately on trap. -/
def execAtProg (st : MachineState) : List (Nat × Instr) → Option MachineState
  | [] => some st
  | (pc, instr) :: rest =>
      match st.trap with
      | some _ => some st
      | none =>
          match stepAt pc st instr with
          | some st' =>
              match st'.trap with
              | some _ => some st'
              | none => execAtProg st' rest
          | none => none

/-- A trapped state stays trapped unchanged under any remaining instruction list. -/
theorem execAtProg_trap_id (st : MachineState) (p : List (Nat × Instr))
    (ht : st.trap.isSome = true) :
    execAtProg st p = some st := by
  cases p with
  | nil => rfl
  | cons hd tl =>
      rcases hd with ⟨pc, ins⟩
      cases h : st.trap with
      | none => simp [h] at ht
      | some _ => simp [execAtProg, h]

/-- Appending instruction lists composes execution cleanly when `execAtProg` finishes untrapped. -/
theorem execAtProg_append_ok (st st1 : MachineState) (p1 p2 : List (Nat × Instr))
    (h1 : execAtProg st p1 = some st1) (hnt : st1.trap = none) :
    execAtProg st (p1 ++ p2) = execAtProg st1 p2 := by
  induction p1 generalizing st with
  | nil =>
      simp only [List.nil_append, execAtProg] at h1 ⊢
      cases h1
      rfl
  | cons hd tl ih =>
      rcases hd with ⟨pc, ins⟩
      simp only [List.cons_append, execAtProg] at h1 ⊢
      cases htr : st.trap with
      | some _ =>
          rw [htr] at h1
          cases h1
          simp [hnt] at htr
      | none =>
          rw [htr] at h1
          cases hst : stepAt pc st ins with
          | none => rw [hst] at h1; cases h1
          | some s' =>
              rw [hst] at h1
              dsimp only at h1 ⊢
              cases htr' : s'.trap with
              | some _ =>
                  rw [htr'] at h1
                  cases h1
                  simp [hnt] at htr'
              | none =>
                  rw [htr'] at h1
                  exact ih s' h1

/-- Appending after a trapping prefix never executes the suffix. -/
theorem execAtProg_append_trap (st st1 : MachineState) (p1 p2 : List (Nat × Instr))
    (h1 : execAtProg st p1 = some st1) (htr : st1.trap.isSome = true) :
    execAtProg st (p1 ++ p2) = some st1 := by
  induction p1 generalizing st with
  | nil =>
      simp only [List.nil_append, execAtProg] at h1 ⊢
      cases h1
      exact execAtProg_trap_id st1 p2 htr
  | cons hd tl ih =>
      rcases hd with ⟨pc, ins⟩
      simp only [List.cons_append, execAtProg] at h1 ⊢
      cases hs : st.trap with
      | some _ =>
          rw [hs] at h1
          exact h1
      | none =>
          rw [hs] at h1
          cases hst : stepAt pc st ins with
          | none => rw [hst] at h1; cases h1
          | some s' =>
              rw [hst] at h1
              dsimp only at h1 ⊢
              cases hs' : s'.trap with
              | some _ =>
                  rw [hs'] at h1
                  exact h1
              | none =>
                  rw [hs'] at h1
                  exact ih s' h1

/-- Appending after a failing prefix keeps failure. -/
theorem execAtProg_append_none (st : MachineState) (p1 p2 : List (Nat × Instr))
    (h1 : execAtProg st p1 = none) :
    execAtProg st (p1 ++ p2) = none := by
  induction p1 generalizing st with
  | nil => simp [execAtProg] at h1
  | cons hd tl ih =>
      rcases hd with ⟨pc, ins⟩
      simp only [List.cons_append, execAtProg] at h1 ⊢
      cases hs : st.trap with
      | some _ => rw [hs] at h1; cases h1
      | none =>
          rw [hs] at h1
          cases hst : stepAt pc st ins with
          | none => rfl
          | some s' =>
              rw [hst] at h1
              dsimp only at h1 ⊢
              cases hs' : s'.trap with
              | some _ => rw [hs'] at h1; cases h1
              | none =>
                  rw [hs'] at h1
                  exact ih s' h1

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

/-- Abstract IEEE 754 input class for `0xFC 0..7` saturating float-to-int conversions (Claim N2). -/
inductive FloatClass where
  | nan
  | posInf
  | negInf
  | finite (truncTowardZero : Int)
deriving DecidableEq, Repr

/-- Legacy abstract integer pass-through retained for RPN element expansion (`fcSatOp`).
    Real IEEE 754 saturation semantics are modeled below by `evalFcSat`. -/
def fcSatEval (subop : Nat) (v : Word32) : Word32 :=
  if subop < 8 then v else 0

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

namespace Mac

/-- FORMAL-INTP-28. Only a matched local accumulator is considered here. -/
inductive Mode where | strict | fast | disabled
  deriving DecidableEq
inductive Kind where | i32 | f32 | f64
  deriving DecidableEq
inductive Plan where | reject | plain | emit (code : Nat)
  deriving DecidableEq

def selectPlan (m : Mode) (k : Kind) (rpn first : Bool) : Plan :=
  match k, m with
  | .i32, _ => if rpn then .emit 0x46 else .plain
  | _, .disabled => .reject
  | _, _ =>
    if rpn = false ∧ m = .strict then .plain
    else .emit ((match k with | .f64 => 0x4c | _ => 0x48) +
      (if first then 2 else 0) + (match m with | .fast => 8 | _ => 0))

theorem float_policy (k : Kind) (h : k ≠ .i32) (rpn first : Bool) :
    selectPlan .disabled k rpn first = .reject ∧
    selectPlan .strict k false first = .plain ∧
    selectPlan .fast k rpn first = selectPlan .fast k true first := by
  cases k <;> cases first <;> cases rpn <;> first | contradiction | decide

/-- The continuation bit changes neither precision, operand order nor rounding. -/
theorem dispatch (m : Mode) (k : Kind) (rpn first chain : Bool) :
    match selectPlan m k rpn first with
    | .emit code =>
      let raw := code + chain.toNat
      0x46 ≤ raw ∧ raw ≤ 0x57 ∧ raw < 128 ∧ raw % 2 = chain.toNat ∧
      (raw < 0x48 ↔ k = .i32) ∧ (raw ≥ 0x50 ↔ m = .fast ∧ k ≠ .i32) ∧
      (k ≠ .i32 → (raw / 2 % 2 = first.toNat ∧ (raw / 4 % 2 = 1 ↔ k = .f64)))
    | _ => True := by
  cases m <;> cases k <;> cases rpn <;> cases first <;> cases chain <;> simp [selectPlan] <;> decide

theorem code_bytes (a b c d : Nat) (ha : a ≤ 6) (hb : b ≤ 6) (hc : c ≤ 6) (hd : d ≤ 6) :
    a + b + c + d + 2 ≤ 26 ∧ a + b + c + d + 2 < 256 := by omega

variable {α : Type}

def binary (op : α → α → α) : List α → List α
  | y :: x :: s => op x y :: s
  | s => s

def store (l : Nat → α) (c : Nat) : List α → (Nat → α) × List α
  | v :: s => (fun i => if i = c then v else l i, s)
  | [] => (l, [])

def original (mul add : α → α → α) (first : Bool) (l : Nat → α) (a b c : Nat) (s : List α) :=
  store l c (binary add (if first then binary mul (l b :: l a :: l c :: s)
    else l c :: binary mul (l b :: l a :: s)))

def run (op : α → α → α → α) (l : Nat → α) (a b c : Nat) (s : List α) :=
  (fun i => if i = c then op (l a) (l b) (l c) else l i, s)

/-- mul and add each include their own rounding. No commutativity or distinct locals required. -/
theorem strict_equiv (mul add : α → α → α) (first : Bool) (l : Nat → α) (a b c : Nat) (s : List α) :
    original mul add first l a b c s =
      run (fun x y z => if first then add z (mul x y) else add (mul x y) z) l a b c s := by
  cases first <;> rfl

theorem i32_equiv (first : Bool) (l : Nat → Word32) (a b c : Nat) (s : List Word32) :
    original (· * ·) (· + ·) first l a b c s = run (fun x y z => x * y + z) l a b c s := by
  rw [strict_equiv]
  cases first
  · rfl
  · simp only [ite_true, BitVec.add_comm]

/-- A single-rounding primitive has the same frame footprint, not necessarily the same value. -/
theorem footprint (fma : α → α → α → α) (l : Nat → α) (a b c : Nat) (s : List α) :
    let out := run fma l a b c s
    out.2 = s ∧ out.1 c = fma (l a) (l b) (l c) ∧ ∀ i, i ≠ c → out.1 i = l i := by
  simp [run]
  intro i h
  simp [h]

end Mac

namespace RpnOpcode

/-- TEST-RPN-17. In allocation order, including the reserved slot at 0x45.
    The half-open intervals partition one byte without masking. -/
def ranges : List (Nat × Nat) :=
  [(0,10), (10,7), (17,7), (24,18), (42,7), (49,8), (57,12),
   (69,1), (70,18), (88,16), (104,24), (128,128)]

theorem partition : ranges.flatMap (fun r => List.range' r.1 r.2) = List.range 256 := by
  set_option maxRecDepth 4096 in decide

def numeric (op : Nat) := 128 + (op - 0x45)

theorem numeric_roundtrip (op : Nat) (lo : 0x45 ≤ op) (hi : op ≤ 0xc4) :
    128 ≤ numeric op ∧ numeric op < 256 ∧ numeric op - 128 + 0x45 = op := by
  unfold numeric
  omega

/-- The second column selects a distinct handler for the same operands.
    Include only terminal special forms 3, 6, 9, 10, 15, 16 and 17. -/
def pairs : List (Nat × Nat) :=
  (List.range 7).map (fun i => (10+i,17+i)) ++
  [(27,42),(30,43),(33,44),(34,45),(39,46),(40,47),(41,48)] ++
  (List.range 3).map (fun i => (59+4*i,60+4*i)) ++
  (List.range 9).map (fun i => (70+2*i,71+2*i)) ++
  (List.range 8).map (fun i => (105+3*i,106+3*i))

def select (tag : Nat) (barrier : Bool) :=
  if barrier then tag else (pairs.lookup tag).getD tag

theorem continuation :
    pairs.length = 34 ∧
    (pairs.all fun p => decide (p.1 ≠ p.2 ∧ p.2 < 128 ∧ p.1 ≠ 69 ∧ p.2 ≠ 69) &&
      (select p.1 true == p.1) && (select p.1 false == p.2) &&
      (pairs.lookup p.2).isNone && (pairs.map Prod.swap).lookup p.2 == some p.1) = true := by
  set_option maxRecDepth 4096 in decide

/-- Exactly the special forms with a destination outside the temporary stack
    have a continuation, in the same order as the encoding table. -/
theorem special_forms :
    let forms := [.s0, .s1, .s2, .s3, .s4, .s5, .s6, .s7, .s8,
                  .s9, .s10, .s11, .s12, .s13, .s14, .s15, .s16, .s17].map specDesc
    forms.map (·.code) = List.range' 24 18 ∧
    (forms.all fun d => (pairs.lookup d.code).isSome == decide (d.dst ≠ .T)) = true ∧
    forms.filterMap (fun d => pairs.lookup d.code) = List.range' 42 7 := by
  set_option maxRecDepth 4096 in decide

end RpnOpcode

namespace RpnMemOffset

/-- FORMAL-INTP-30. The offset belongs to the instruction, not the address. -/
inductive Form where | zero | short | full
  deriving DecidableEq
inductive Role where | load | store | stop | chain
  deriving DecidableEq

def form (n : Nat) : Form :=
  if n = 0 then .zero else if n < 256 then .short else .full

def tag (f : Form) (r : Role) : Nat :=
  let k := match r with | .load => 0 | .store => 1 | .stop => 2 | .chain => 3
  (match f with | .zero => 57 | .short => 61 | .full => 65) + k

def width : Form → Nat
  | .zero => 0 | .short => 1 | .full => 4

theorem layout (f : Form) (r : Role) :
    let c := tag f r
    57 ≤ c ∧ c < 69 ∧ (if c < 61 then 0 else if c < 65 then 1 else 4) = width f ∧
    ((c - 57) % 4 ≥ 2 ↔ r = .stop ∨ r = .chain) ∧
    tag f .stop + 1 = tag f .chain := by
  cases f <;> cases r <;> decide

/-- Dedicated loads have eight operation choices and two offset widths.
    Stores have four operation choices and three exit modes per width. -/
theorem direct_load (op : Fin 8) (w : Fin 2) :
    let n := 2 * op.val + w.val
    88 + n < 104 ∧ n / 2 = op.val ∧ n % 2 = w.val := by
  dsimp; omega

theorem direct_store (op : Fin 4) (w : Fin 2) (exit : Fin 3) :
    let n := 6 * op.val + 3 * w.val + exit.val
    104 + n < 128 ∧ n / 6 = op.val ∧ n / 3 % 2 = w.val ∧ n % 3 = exit.val := by
  dsimp; omega

def bytes (n : Nat) : List UInt8 :=
  match form n with
  | .zero => []
  | .short => [UInt8.ofNat n]
  | .full => [UInt8.ofNat n, UInt8.ofNat (n / 256), UInt8.ofNat (n / 65536),
      UInt8.ofNat (n / 16777216)]

def readLE : List UInt8 → Nat
  | [] => 0
  | b :: bs => b.toNat + 256 * readLE bs

theorem roundtrip (n : Nat) (h : n < 2^32) :
    (bytes n).length = width (form n) ∧ readLE (bytes n) = n := by
  by_cases hz : n = 0
  · subst n; decide
  by_cases hs : n < 256 <;> simp [bytes, form, hz, hs, width, readLE, UInt8.toNat_ofNat'] <;> omega

/-- No truncation after addition, even for an address outside the 32-bit space. -/
theorem effective (base : Word32) (n : Nat) (h : n < 2^32) :
    base.toNat + readLE (bytes n) = base.toNat + n := by rw [(roundtrip n h).2]

def elem (r : Role) (n d : Nat) : RpnElem :=
  match r with
  | .load => .loadOp n d
  | .store => .storeOp n d
  | .stop | .chain => .storeEnd n d

theorem execution (head n d : Nat) (r : Role) (st : MachineState) (h : n < 2^32) :
    stepRpnElem head st (elem r (readLE (bytes n)) d) = stepRpnElem head st (elem r n d) ∧
    compileRpnElemToStencils head (elem r (readLE (bytes n)) d) =
      [if r = .load then .emitMemLoad (head + d) n else .emitMemStore (head + d) n] := by
  rw [(roundtrip n h).2]
  cases r <;> simp [elem, compileRpnElemToStencils]

theorem store_trap (head n d dst : Nat) (h : n < 2^32)
    (st : MachineState) (v p : Word32) (s : List Word32) (tk : TrapKind)
    (ht : st.trap = none) (hs : st.stack = v :: p :: s)
    (fail : memStoreByte { st with stack := s } (p.toNat + n) v = .error tk) :
    evalRpnProgram head st [.storeOp (readLE (bytes n)) d, .endL dst] =
      some { st with trap := some (head + d, tk) } := by
  rw [(roundtrip n h).2]
  exact rpn_store_trap_no_mutation_and_exact_pc head n d dst st v p s tk ht hs fail

theorem prior_store (head a b da db : Nat) (ha : a < 2^32) (hb : b < 2^32)
    (st st1 : MachineState) (x p y q : Word32) (s t : List Word32) (tk : TrapKind)
    (ht : st.trap = none) (ht1 : st1.trap = none)
    (hs : st.stack = x :: p :: s) (hs1 : st1.stack = y :: q :: t)
    (ok : memStoreByte { st with stack := s } (p.toNat + a) x = .ok st1)
    (fail : memStoreByte { st1 with stack := t } (q.toNat + b) y = .error tk) :
    evalRpnProgram head st [.storeOp (readLE (bytes a)) da, .storeOp (readLE (bytes b)) db] =
      some { st1 with trap := some (head + db, tk) } := by
  rw [(roundtrip a ha).2, (roundtrip b hb).2]
  exact rpn_prior_store_kept_on_later_trap head a da b db st st1 x p y q s t tk ht ht1 hs hs1 ok fail

end RpnMemOffset

namespace RpnFloat

/-- FORMAL-INTP-29. PCs are relative to the code section. The displacement
    is reset at every expression boundary, including a chained terminator. -/
def delta (head pc : Nat) : UInt8 := UInt8.ofNat (pc - head)

theorem fits (head pc width len : Nat)
    (hstart : head ≤ pc) (hend : pc + 1 + width ≤ head + len) (hsize : len ≤ 255) :
    pc - head ≤ 254 - width ∧ head + (delta head pc).toNat = pc := by
  have h : pc - head < 256 := by omega
  simp only [delta, UInt8.toNat_ofNat', Nat.mod_eq_of_lt h]
  omega

/-- A byte slice models arbitrary bits, including signalling NaNs and negative zero. -/
def slice (rom : Nat → UInt8) (start n : Nat) : List UInt8 :=
  (List.range n).map (fun i => rom (start + i))

theorem chained_read (rom : Nat → UInt8) (base ip prior pc width len limit : Nat)
    (hstart : ip + prior ≤ pc)
    (hend : pc + 1 + width ≤ ip + prior + len) (hsize : len ≤ 255)
    (hrom : base + ip + prior + len ≤ limit) :
    let d := delta (ip + prior) pc
    let addr := base + ip + prior + d.toNat + 1
    addr + width ≤ limit ∧
    slice rom addr width = slice rom (base + pc + 1) width ∧
    slice (fun i => rom (base + i)) (ip + prior + d.toNat) (width + 1) =
      rom (base + pc) :: slice rom addr width := by
  have h := (fits _ _ _ _ hstart hend hsize).2
  dsimp only
  rw [h, show base + ip + prior + (delta (ip + prior) pc).toNat + 1 = base + pc + 1 by omega]
  refine ⟨by omega, rfl, ?_⟩
  simp only [slice, List.range_succ_eq_map, List.map_cons, List.map_map,
    Nat.add_zero, Nat.add_assoc]
  congr 1
  exact List.map_congr_left (fun i _ => congrArg rom (by omega))

end RpnFloat

namespace RpnI64

/-- TEST-RPN-11. The short operand is one signed byte, independent of
    the original (possibly padded) signed LEB encoding. -/
def short (x : Int) : Prop := -128 ≤ x ∧ x ≤ 127
instance (x : Int) : Decidable (short x) := by unfold short; infer_instance

def decode (b : BitVec 8) : Int :=
  if b.toNat < 128 then b.toNat else (b.toNat : Int) - 256

theorem roundtrip (x : Int) (h : short x) :
    decode (BitVec.ofInt 8 x) = x := by
  unfold short at h
  simp only [decode, BitVec.toNat_ofInt]
  split <;> omega

/-- A single signed LEB byte contains seven payload bits. For longer
    immediates the full record already fits the fivefold allowance. -/
def standaloneBytes (x : Int) : Nat := 1 + (if short x then 1 else 8) + 2

theorem standalone_bound (x : Int) (n : Nat) (positive : 1 ≤ n)
    (single : n = 1 → ∃ b : Fin 128,
      x = if b.val < 64 then (b.val : Int) else (b.val : Int) - 128) :
    standaloneBytes x ≤ 5 * (1 + n) := by
  unfold standaloneBytes
  by_cases one : n = 1
  · obtain ⟨b, hb⟩ := single one
    have fits : short x := by unfold short; split at hb <;> omega
    rw [ite_eq_left fits]
    omega
  · split <;> omega

/-- A single i64 push projected onto the existing word-level semantics.
    Low word is pushed first. The high word is the sign mask. -/
def project (byte : BitVec 8) : List RpnElem :=
  [.pushI (BitVec.ofInt 32 (decode byte)),
   .pushI (if decode byte < 0 then 0xffffffff else 0), .endStack]

theorem push_words (pc : Nat) (st : MachineState) (ok : st.trap = none)
    (x : Int) (h : short x) :
    evalRpnProgram pc st (project (BitVec.ofInt 8 x)) =
      some { st with stack := BitVec.ofInt 32 (x / 2^32) :: BitVec.ofInt 32 x :: st.stack } := by
  have high : x / 2^32 = if x < 0 then -1 else 0 := by
    unfold short at h
    split <;> omega
  simp only [project, roundtrip x h, evalRpnProgram, stepRpnElem, ok, high]
  split <;> rfl

theorem jit_words (pc : Nat) (st : MachineState) (b : BitVec 8) :
    execStencils st (compileRpnToStencils pc (project b)) = evalRpnProgram pc st (project b) := by
  apply jit_compile_rpn_equiv_eval
  simp [project, programWellFormed, elemWellFormed]

end RpnI64

/-- `endStack` produces zero stencils in the flat JIT stream. -/
theorem compile_endStack_emits_zero (headPc : Nat) :
    compileRpnElemToStencils headPc .endStack = [] := rfl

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

/-! ### 3. Saturation conversion totality & range bounds (Claim N2: `0xFC 0..7`) -/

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

def clampSigned64 (v : Int) : Int :=
  if v < -9223372036854775808 then -9223372036854775808
  else if v > 9223372036854775807 then 9223372036854775807
  else v

theorem clampSigned64_in_range (v : Int) :
    -9223372036854775808 ≤ clampSigned64 v ∧ clampSigned64 v ≤ 9223372036854775807 := by
  unfold clampSigned64
  split
  · omega
  · split <;> omega

def clampUnsigned64 (v : Int) : Int :=
  if v < 0 then 0
  else if v > 18446744073709551615 then 18446744073709551615
  else v

theorem clampUnsigned64_in_range (v : Int) :
    0 ≤ clampUnsigned64 v ∧ clampUnsigned64 v ≤ 18446744073709551615 := by
  unfold clampUnsigned64
  split
  · omega
  · split <;> omega

def truncSatS32 : FloatClass → Int
  | .nan       => 0
  | .negInf    => -2147483648
  | .posInf    => 2147483647
  | .finite z  => clampSigned32 z

def truncSatU32 : FloatClass → Int
  | .nan       => 0
  | .negInf    => 0
  | .posInf    => 4294967295
  | .finite z  => clampUnsigned32 z

def truncSatS64 : FloatClass → Int
  | .nan       => 0
  | .negInf    => -9223372036854775808
  | .posInf    => 9223372036854775807
  | .finite z  => clampSigned64 z

def truncSatU64 : FloatClass → Int
  | .nan       => 0
  | .negInf    => 0
  | .posInf    => 18446744073709551615
  | .finite z  => clampUnsigned64 z

def evalFcSat (subop : Nat) (x : FloatClass) : Option Int :=
  match subop with
  | 0 | 2 => some (truncSatS32 x)
  | 1 | 3 => some (truncSatU32 x)
  | 4 | 6 => some (truncSatS64 x)
  | 5 | 7 => some (truncSatU64 x)
  | _     => none

theorem evalFcSat_total (subop : Nat) (x : FloatClass) (h : subop < 8) :
    ∃ r, evalFcSat subop x = some r := by
  match subop, h with
  | 0, _ | 1, _ | 2, _ | 3, _ | 4, _ | 5, _ | 6, _ | 7, _ =>
      exact ⟨_, rfl⟩

theorem evalFcSat_nan_zero (subop : Nat) (h : subop < 8) :
    evalFcSat subop .nan = some 0 := by
  match subop, h with
  | 0, _ | 1, _ | 2, _ | 3, _ | 4, _ | 5, _ | 6, _ | 7, _ => rfl

theorem truncSatS32_in_range (x : FloatClass) :
    -2147483648 ≤ truncSatS32 x ∧ truncSatS32 x ≤ 2147483647 := by
  cases x with
  | nan | negInf | posInf => simp [truncSatS32]
  | finite z => exact clampSigned32_in_range z

theorem truncSatU32_in_range (x : FloatClass) :
    0 ≤ truncSatU32 x ∧ truncSatU32 x ≤ 4294967295 := by
  cases x with
  | nan | negInf | posInf => simp [truncSatU32]
  | finite z => exact clampUnsigned32_in_range z

theorem truncSatS32_exact_in_range (z : Int) (hLo : -2147483648 ≤ z) (hHi : z ≤ 2147483647) :
    truncSatS32 (.finite z) = z := by
  simp only [truncSatS32, clampSigned32]
  split
  · omega
  · split <;> omega

theorem truncSatU32_exact_in_range (z : Int) (hLo : 0 ≤ z) (hHi : z ≤ 4294967295) :
    truncSatU32 (.finite z) = z := by
  simp only [truncSatU32, clampUnsigned32]
  split
  · omega
  · split <;> omega

end Fireball.Wasm
