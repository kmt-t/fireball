namespace Fireball.Tier2

/-! ### 1. Separated memory regions (Operand / Local / CallFrame non-aliasing) -/

structure Region where
  base  : Nat
  limit : Nat
  inv   : base ≤ limit

def disjoint (a b : Region) : Prop :=
  a.limit ≤ b.base ∨ b.limit ≤ a.base

theorem disjoint_symm {a b : Region} (h : disjoint a b) : disjoint b a :=
  h.symm

theorem disjoint_no_shared_addr {a b : Region} (h : disjoint a b) (addr : Nat)
    (ha : a.base ≤ addr ∧ addr < a.limit) :
    ¬(b.base ≤ addr ∧ addr < b.limit) := by
  rcases h with h1 | h2 <;> omega

end Fireball.Tier2
