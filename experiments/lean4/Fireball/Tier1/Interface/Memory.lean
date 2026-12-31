import Fireball.Foundation.LoanReuse
import Fireball.Tier1.Core.Containers

namespace Fireball.Tier1

namespace Metadata
open Fireball.Access Fireball.Access.Reuse

/-- Each demand includes the alignment padding at that step. The cursor
    belongs to the whole runtime, not to an individual module. -/
def reserve (a : BumpArena) : List Nat → Option BumpArena
  | [] => some a
  | size :: rest => (a.alloc size).bind (fun r => reserve r.2 rest)

theorem reserve_usage (sizes : List Nat) (a b : BumpArena)
    (ok : reserve a sizes = some b) :
    b.cap = a.cap ∧ b.used = a.used + sizes.sum := by
  induction sizes generalizing a with
  | nil => simp [reserve] at ok; subst b; simp
  | cons size rest ih =>
    simp only [reserve, BumpArena.alloc] at ok
    split at ok
    · simp only [Option.bind_some] at ok
      simpa [Nat.add_assoc] using ih _ ok
    · contradiction

theorem reserve_iff (a : BumpArena) (sizes : List Nat) :
    (∃ b, reserve a sizes = some b) ↔ a.used + sizes.sum ≤ a.cap := by
  induction sizes generalizing a with
  | nil => simp [reserve, a.inv]
  | cons n ns ih =>
    simp only [reserve, BumpArena.alloc, List.sum_cons]
    split
    · simp only [Option.bind_some, ih, Nat.add_assoc]
    · simp; omega

/-- Metadata includes its own padding. Instance padding is charged once
    for each nonempty owned region. Borrowed slots stay with the provider. -/
def instanceNeeds (metadata : List Nat) (globals slots padding : Nat)
    (borrowed : Bool) : List Nat :=
  metadata ++ [padding, 8 * globals, if borrowed then 0 else 8 * slots]

theorem instance_fits (a : BumpArena) (metadata : List Nat)
    (globals slots padding : Nat) (borrowed : Bool) :
    (∃ b, reserve a (instanceNeeds metadata globals slots padding borrowed) = some b) ↔
      a.used + metadata.sum + padding + 8 * globals +
        (if borrowed then 0 else 8 * slots) ≤ a.cap := by
  simp [reserve_iff, instanceNeeds, Nat.add_assoc]

example : (reserve (BumpArena.empty 4096) (instanceNeeds [100] 0 32769 0 false)) = none := by
  decide

def load (a : BumpArena) (sizes : List Nat) (publish : Bool) : BumpArena :=
  match reserve a sizes with
  | none => a
  | some b => if publish then b else a

theorem failed_restores (a : BumpArena) (sizes : List Nat) (publish : Bool)
    (failure : reserve a sizes = none ∨ publish = false) :
    load a sizes publish = a := by
  rcases failure with h | h
  · simp [load, h]
  · cases ok : reserve a sizes <;> simp [load, ok, h]

theorem retained_prefix (a b : BumpArena) (sizes : List Nat)
    (ok : reserve a sizes = some b) :
    (load a sizes true).used = a.used + sizes.sum ∧ a.used + sizes.sum ≤ a.cap := by
  obtain ⟨cap, used⟩ := reserve_usage sizes a b ok
  constructor
  · simp [load, ok, used]
  · rw [← used, ← cap]
    exact b.inv

/-- Allocation, reset and release (none) all check the original loan. -/
def applyLoan (p : Policy) (owner : Option Nat) (slot : UInt32) (v : View)
    (op : BumpArena → Option BumpArena) (a : BumpArena) : Option BumpArena :=
  if useView p owner slot v then op a else some a

theorem stale_preserves (old fresh : Binding) (same : old.slot = fresh.slot)
    (later : List Binding) (p : Policy) (owner : Option Nat) (slot : UInt32)
    (op : BumpArena → Option BumpArena) (a : BumpArena) :
    let saved := later.foldl (fun v b => detach b.slot v) (detach fresh.slot (some old))
    applyLoan p owner slot saved op a = some a := by
  simp [applyLoan, old_view_closed old fresh same later p owner slot]

end Metadata

/-! ### 4. Single-owner SHM transfer (IPC) -/

structure ShmRegion where
  owner : Nat
  inFlight : Bool

def transferShm (r : ShmRegion) (caller dst : Nat) (allowed : Bool) :
    Except Unit ShmRegion :=
  if allowed && !r.inFlight && r.owner == caller then
    .ok { owner := dst, inFlight := false }
  else
    .error ()

/-- Successful transfer changes owner atomically to `dst` with no dual ownership. -/
theorem transferShm_exclusive (r r' : ShmRegion) (caller dst : Nat) (allowed : Bool)
    (h : transferShm r caller dst allowed = .ok r') :
    r.owner = caller ∧ r'.owner = dst ∧ r'.inFlight = false := by
  unfold transferShm at h
  split at h
  · case isTrue hCond =>
    cases h
    simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hCond
    exact ⟨hCond.2, rfl, rfl⟩
  · case isFalse => cases h

/-- Denied preflight leaves ownership untouched. -/
theorem transferShm_denied_preserves (r : ShmRegion) (caller dst : Nat) :
    transferShm r caller dst false = .error () := by
  simp [transferShm]

/-- One outstanding IPC loan. Keys identify allocation and task lifetimes,
    not reusable slot numbers. COOS supplies the sender's liveness. -/
structure ShmLoan where
  allocation : Nat
  sender : Nat

def cancelLoan (loan : ShmLoan) (senderAlive : Bool)
    (ledger : Nat → Option ShmRegion) (key : Nat) : Option ShmRegion :=
  if key = loan.allocation then
    if senderAlive then some ⟨loan.sender, false⟩ else none
  else ledger key

theorem cancelLoan_effect (loan : ShmLoan) (ledger : Nat → Option ShmRegion) :
    cancelLoan loan true ledger loan.allocation = some ⟨loan.sender, false⟩ ∧
    cancelLoan loan false ledger loan.allocation = none ∧
    ∀ alive key, key ≠ loan.allocation → cancelLoan loan alive ledger key = ledger key := by
  refine ⟨by simp [cancelLoan], by simp [cancelLoan], ?_⟩
  intro alive key h
  simp [cancelLoan, h]

/-- GOTCHA-IPC-01. After key uniqueness and size checks, construct the whole
    ownership update before publishing it. No prefix escapes on failure. -/
def planTransfers (caller dst : Nat) : List ShmRegion → Option (List ShmRegion)
  | [] => some []
  | r :: rs =>
    match transferShm r caller dst true with
    | .error _ => none
    | .ok moved => (planTransfers caller dst rs).map (moved :: ·)

theorem invalid_suffix_rejects_batch (caller dst : Nat) (front suffix : List ShmRegion)
    (bad : ShmRegion) (wrong : bad.owner ≠ caller) :
    planTransfers caller dst (front ++ bad :: suffix) = none := by
  induction front with
  | nil =>
    have unequal : (bad.owner == caller) = false := by
      cases eq : bad.owner == caller with
      | false => rfl
      | true => exact False.elim (wrong (Nat.eq_of_beq_eq_true eq))
    rw [List.nil_append, planTransfers, transferShm, unequal, Bool.and_false]
    rfl
  | cons r rs ih =>
    rw [List.cons_append, planTransfers, ih]
    cases transferShm r caller dst true <;> rfl

example : planTransfers 2 1 [⟨2, false⟩, ⟨2, false⟩] =
    some [⟨1, false⟩, ⟨1, false⟩] := rfl

end Fireball.Tier1
