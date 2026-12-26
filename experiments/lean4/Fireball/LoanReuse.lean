import Fireball.Access

/-! One slot, one requested operation. The trusted binding is held by the
    execution context, never supplied as a guest argument. Each binding is
    scoped to an issuance. The list models outstanding views, not storage. -/
namespace Fireball.Access.Reuse

/-- Even a check consulting the entire current ledger cannot distinguish
    two copies of the same input in the same execution context. -/
theorem indistinguishable {State : Type} (check : State → UInt32 → Bool)
    (s : State) (saved fresh : UInt32) (same : saved = fresh)
    (ok : check s fresh = true) : check s saved = true := by
  exact same.symm ▸ ok

structure Binding where
  slot : UInt32
  path : Path

abbrev View := Option Binding

def useView (p : Policy) (current : Option Nat) (selector : UInt32) : View → Bool
  | none => false
  | some b => selector == b.slot && allows p current b.path

/-- A closed view retains no path that a later policy could authorize. -/
def detach (slot : UInt32) : View → View
  | none => none
  | some b => if b.slot = slot then none else some b

/-- Detach all dependents before publishing the new binding. Existing
    contexts only undergo detach, never a lookup by their saved selector. -/
def issue (b : Binding) (views : List View) : List View :=
  some b :: views.map (detach b.slot)

theorem close_all (slot : UInt32) (views : List View) (b : Binding) :
    some b ∈ views.map (detach slot) ↔ some b ∈ views ∧ b.slot ≠ slot := by
  induction views with
  | nil => simp
  | cons v vs ih =>
    cases v with
    | none => simp [detach, ih]
    | some a =>
      by_cases eq : a.slot = slot
      · simp [detach, eq, ih]
        grind
      · simp [detach, eq, ih]
        grind

/-- Reusing the exact same numeric slot any number of times cannot reopen
    the original view, even with the same principal and identical policy. -/
theorem old_view_closed (old fresh : Binding) (same : old.slot = fresh.slot)
    (later : List Binding) (p : Policy) (current : Option Nat) (selector : UInt32) :
    useView p current selector
      (later.foldl (fun v b => detach b.slot v) (detach fresh.slot (some old))) = false := by
  simp only [detach, same, ite_true]
  induction later with
  | nil => rfl
  | cons b bs ih => exact ih

theorem new_view_authorized (b : Binding) (views : List View)
    (p : Policy) (current : Option Nat) :
    useView p current b.slot ((issue b views).head?).join = allows p current b.path := by
  simp [issue, useView]

-- A successful new access with all visible bits unchanged.
private def root : Policy := ⟨1, true, fun _ => false, fun _ _ => false, fun _ => false⟩
private def binding : Binding := ⟨7, []⟩

example : (issue binding [some binding]).map (useView root (some 1) 7) =
    [true, false] := by decide

end Fireball.Access.Reuse
