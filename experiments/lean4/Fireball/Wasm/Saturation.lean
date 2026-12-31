import Fireball.Wasm.Types

namespace Fireball.Wasm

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
