import Fireball.Wasm.Types
import Fireball.Wasm.Memory

namespace Fireball.Wasm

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

end Fireball.Wasm
