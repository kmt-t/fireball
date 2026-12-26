/-!
UnifiedAccessModel, for one resource lifetime and one requested operation
(including its byte range). The trusted issuer supplies the current policy.
Principal IDs denote task lifetimes. Loan IDs identify distinct issuances.
The path is evidence for the model, not a required runtime representation.
-/
namespace Fireball.Access

structure Loan where
  id : Nat
  borrower : Nat
  deriving DecidableEq, BEq

-- Newest loan first. The parent path identifies the exact authority used.
abbrev Path := List Loan

structure Policy where
  creator : Nat
  rootAllows : Bool
  mayDelegate : Path → Bool
  issued : Path → Loan → Bool
  live : Loan → Bool

def holder (p : Policy) : Path → Nat
  | [] => p.creator
  | loan :: _ => loan.borrower

def valid (p : Policy) : Path → Bool
  | [] => p.rootAllows
  | loan :: parent =>
    valid p parent && p.mayDelegate parent && p.issued parent loan && p.live loan

-- The execution context supplies current. No principal comes from the request.
def allows (p : Policy) (current : Option Nat) (path : Path) : Bool :=
  current == some (holder p path) && valid p path

theorem authenticated {p current path} (h : allows p current path = true) :
    current = some (holder p path) := by
  simpa using (Bool.and_eq_true_iff.mp h).1

theorem non_amplification {p current path} (h : allows p current path = true) :
    p.rootAllows = true ∧
    ∀ loan parent, loan :: parent <:+ path →
      p.mayDelegate parent = true ∧ p.issued parent loan = true ∧ p.live loan = true := by
  have v := (Bool.and_eq_true_iff.mp h).2
  clear h
  constructor
  · induction path with
    | nil => exact v
    | cons loan parent ih =>
      simp only [valid, Bool.and_eq_true] at v
      exact ih v.1.1.1
  · intro loan parent suffix
    obtain ⟨newer, rfl⟩ := suffix
    induction newer with
    | nil =>
      simp only [List.nil_append, valid, Bool.and_eq_true] at v
      exact ⟨v.1.1.2, v.1.2, v.2⟩
    | cons next rest ih =>
      simp only [List.cons_append, valid, Bool.and_eq_true] at v
      exact ih v.1.1.1

theorem revoked (p : Policy) (current : Option Nat) (newer parent : Path)
    (loan : Loan) (dead : p.live loan = false) :
    allows p current (newer ++ loan :: parent) = false := by
  apply Bool.eq_false_iff.mpr
  intro h
  have live := ((non_amplification h).2 loan parent ⟨newer, rfl⟩).2.2
  simp [dead] at live

private def first : Loan := ⟨10, 2⟩
private def second : Loan := ⟨11, 3⟩
private def sample : Policy where
  creator := 1
  rootAllows := true
  mayDelegate := fun parent => parent == [] || parent == [first]
  issued := fun parent loan =>
    (parent == [] && loan == first) || (parent == [first] && loan == second)
  live := fun _ => true

example : allows sample (some 3) [second, first] = true := by decide
example : allows sample none [second, first] = false := by decide
example : allows sample (some 2) [second, first] = false := by decide
example : allows sample (some 3) [second] = false := by decide
example : allows { sample with mayDelegate := List.isEmpty } (some 3) [second, first] = false := by decide
example : allows { sample with live := fun l => l.id != 10 } (some 3) [second, first] = false := by decide

end Fireball.Access
