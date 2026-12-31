import Fireball.Foundation.Access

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

/-- TEST-MEM-34. The issuer supplies a fresh reference at allocation or
    successful claim. ι models object identity, independent of all wire bits.
    A grant already permits access but has not issued an owning wrapper. -/
inductive Ownership (ι : Type) where
  | free
  | flight
  | granted (b : Binding)
  | owned (b : Binding) (ref : ι)

variable {ι : Type}

def claim (p : Policy) (current : Option Nat) (selector : UInt32) (fresh : ι) :
    Ownership ι → Option (Ownership ι)
  | .granted b =>
    if useView p current selector (some b) then some (.owned b fresh) else none
  | _ => none

theorem claim_requires_grant {s next : Ownership ι} {p current selector fresh}
    (ok : claim p current selector fresh s = some next) :
    ∃ b, s = .granted b ∧ useView p current selector (some b) = true ∧
      next = .owned b fresh := by
  cases s <;> simp [claim] at ok
  exact ⟨_, rfl, ok.1, ok.2.symm⟩

theorem claim_authenticated {s next : Ownership ι} {p current selector fresh}
    (ok : claim p current selector fresh s = some next) :
    ∃ b, s = .granted b ∧ current = some (holder p b.path) := by
  obtain ⟨b, eq, h, _⟩ := claim_requires_grant ok
  exact ⟨b, eq, authenticated (Bool.and_eq_true_iff.mp h).2⟩

theorem claim_without_task (s : Ownership ι) (p : Policy) (selector : UInt32) (fresh : ι) :
    claim p none selector fresh s = none := by
  cases h : claim p none selector fresh s with
  | none => rfl
  | some next =>
    obtain ⟨_, _, impossible⟩ := claim_authenticated h
    contradiction

theorem claim_once {s next : Ownership ι} {p current selector fresh}
    (ok : claim p current selector fresh s = some next)
    (q : Policy) (actor : Option Nat) (id : UInt32) (other : ι) :
    claim q actor id other next = none := by
  obtain ⟨b, _, _, rfl⟩ := claim_requires_grant ok
  rfl

variable [DecidableEq ι]

/-- A retained wrapper projects to a detached view as soon as its issuance
    differs. Neither the selector nor the path can reattach it. -/
def projectView (ref : ι) : Ownership ι → View
  | .owned b live => if ref = live then some b else none
  | _ => none

theorem stale_view_denied (b : Binding) {old live : ι} (different : old ≠ live)
    (p : Policy) (current : Option Nat) (selector : UInt32) :
    useView p current selector (projectView old (.owned b live)) = false := by
  simp [projectView, different, useView]

inductive Operation where
  | release | transfer

def consume (op : Operation) (s : Ownership ι) (ref : ι)
    (p : Policy) (current : Option Nat) (selector : UInt32) : Bool × Ownership ι :=
  if useView p current selector (projectView ref s) then
    (true, match op with | .release => .free | .transfer => .flight)
  else (false, s)

theorem consume_authenticated {op s} {ref : ι} {p current selector}
    (ok : (consume op s ref p current selector).1 = true) :
    ∃ b, s = .owned b ref ∧ current = some (holder p b.path) := by
  cases s with
  | owned b live =>
    by_cases eq : ref = live
    · subst live
      simp [consume, projectView, useView] at ok
      split at ok
      · rename_i allowed
        exact ⟨b, rfl, authenticated allowed.2⟩
      · contradiction
    · simp [consume, projectView, eq, useView] at ok
  | _ => simp [consume, projectView, useView] at ok

theorem consume_without_task (op : Operation) (s : Ownership ι) (ref : ι)
    (p : Policy) (selector : UInt32) :
    consume op s ref p none selector = (false, s) := by
  unfold consume
  cases projectView ref s <;> simp [useView, allows]

/-- TEST-MEM-11. Dropping the authorized wrapper consumes the issuance once.
    The native destructor must invoke this transition at scope exit. -/
theorem drop_once (b : Binding) (live : ι) (p : Policy) (current : Option Nat)
    (allowed : allows p current b.path = true) :
    let first := consume .release (.owned b live) live p current b.slot
    first = (true, .free) ∧
    consume .release first.2 live p current b.slot = (false, .free) := by
  simp [consume, projectView, useView, allowed]

theorem stale_release_preserves (b : Binding) {old live : ι} (different : old ≠ live)
    (p : Policy) (current : Option Nat) (selector : UInt32) :
    consume .release (.owned b live) old p current selector = (false, .owned b live) := by
  simp [consume, stale_view_denied b different]

theorem stale_transfer_preserves (b : Binding) {old live : ι} (different : old ≠ live)
    (p : Policy) (current : Option Nat) (selector : UInt32) :
    consume .transfer (.owned b live) old p current selector = (false, .owned b live) := by
  simp [consume, stale_view_denied b different]

/-- Each authorized IPC grant replaces the in-flight state. Even if A gets
    exactly the original binding back, only its new wrapper can act. -/
def grant (b : Binding) : Ownership ι → Option (Ownership ι)
  | .flight => some (.granted b)
  | _ => none

theorem round_trip_invalidates_origin (a b : Binding) (old peer fresh : ι)
    (different : old ≠ fresh) (p q : Policy) (x y : Option Nat)
    (first : allows p x a.path = true) (second : allows q y b.path = true) :
    let trip := do
      let toB ← grant b (consume .transfer (.owned a old) old p x a.slot).2
      let atB ← claim q y b.slot peer toB
      let toA ← grant a (consume .transfer atB peer q y b.slot).2
      claim p x a.slot fresh toA
    trip = some (.owned a fresh) ∧
    projectView old (.owned a fresh) = none ∧
    consume .release (.owned a fresh) fresh p x a.slot = (true, .free) := by
  simp [consume, projectView, grant, claim, useView, first, second, different]

-- A successful new access with all visible bits unchanged.
private def root : Policy := ⟨1, true, fun _ => false, fun _ _ => false, fun _ => false⟩
private def binding : Binding := ⟨7, []⟩

example : (issue binding [some binding]).map (useView root (some 1) 7) =
    [true, false] := by decide

end Fireball.Access.Reuse
