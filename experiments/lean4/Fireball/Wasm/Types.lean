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

end Fireball.Wasm
