import Fireball.Tier1

/-! File offsets, symbol lookup and guest function linking.
    The ROM is immutable for the lifetime of a loaded module. -/

namespace Fireball.Loader

open Fireball.Tier1

/-- A radix bucket brackets the global upper bound on start offsets.
    Even in an empty bucket the predecessor can be in a previous bucket.
    The terminal bucket has first = last = size. -/
theorem interval_cut (key : Nat → Nat) (query size first last cut fuel : Nat)
    (bounds : first ≤ last ∧ last ≤ size) (valid : cut ≤ size)
    (sorted : ∀ i, i < size → (key i ≤ query ↔ i < cut))
    (earlier : ∀ i, i < first → key i ≤ query)
    (later : ∀ i, last ≤ i → i < size → query < key i)
    (budget : last - first < 2 ^ fuel) :
    FlatSearch.boundary (fun i => decide (key i ≤ query)) first last fuel = some cut := by
  apply FlatSearch.boundary_exact
  · apply Nat.le_of_not_gt
    intro h
    have := (sorted cut (by omega)).mp (earlier cut (by omega))
    omega
  · apply Nat.le_of_not_gt
    intro h
    have := (sorted last (by omega)).mpr (by omega)
    have := later last (by omega) (by omega)
    omega
  · intro i _ hi
    simpa using sorted i (by omega)
  · exact budget

/-- Under the same partition, the candidate is the last eligible start.
    Its end is checked separately because there may be a gap. -/
theorem predecessor (key : Nat → Nat) (query size cut : Nat)
    (valid : cut ≤ size) (positive : 0 < cut)
    (sorted : ∀ i, i < size → (key i ≤ query ↔ i < cut)) :
    key (cut - 1) ≤ query ∧ ∀ i, i < size → key i ≤ query → i ≤ cut - 1 := by
  refine ⟨(sorted _ (by omega)).mpr (by omega), ?_⟩
  intro i hi le
  have := (sorted i hi).mp le
  omega

/-- The candidate list is the equal-hash range in stable order. No
    injectivity assumption on the hash, even for a pair of names. -/
theorem exact_candidate {α : Type} (entries : List α) (inRange accept : α → Bool)
    (complete : ∀ e, accept e = true → inRange e = true) :
    (entries.filter inRange).find? accept = entries.find? accept := by
  induction entries with
  | nil => rfl
  | cons e es ih =>
    cases h : accept e
    · cases r : inRange e <;> simp [List.find?, h, r, ih]
    · simp [List.find?, h, complete e h]

abbrev Name := List UInt8
abbrev Signature := List UInt8 × List UInt8

structure Provider where
  name : Name
  slot : Nat
  lookup : Name → Option (Nat × Signature)

structure Request where
  provider : Name
  field : Name
  signature : Signature

def check (p : Provider) (r : Request) : Option (Nat × Nat) := do
  let (index, signature) ← p.lookup r.field
  if signature = r.signature then return (p.slot, index) else none

/-- Newest registration first, as in the reverse scan of the runtime registry. -/
def resolve (registry : List Provider) (r : Request) : Option (Nat × Nat) := do
  let p ← registry.find? (fun p => p.name == r.provider)
  check p r

theorem replacement (older : List Provider) (p : Provider) (r : Request)
    (same : p.name = r.provider) :
    resolve (p :: older) r = check p r := by
  simp [resolve, List.find?, same]

theorem accepted_binding (p : Provider) (r : Request) (target : Nat × Nat) :
    check p r = some target ↔
      target.1 = p.slot ∧ p.lookup r.field = some (target.2, r.signature) := by
  rcases target with ⟨slot, index⟩
  cases h : p.lookup r.field with
  | none => simp [check, h]
  | some result =>
    rcases result with ⟨i, sig⟩
    by_cases eq : sig = r.signature <;> simp [check, h, eq, eq_comm]

def link (registry : List Provider) : List Request → Option (List (Nat × Nat))
  | [] => some []
  | r :: rs => do
    let target ← resolve registry r
    return target :: (← link registry rs)

theorem link_complete (registry : List Provider) (requests : List Request) :
    (link registry requests).isSome = true ↔
      ∀ r ∈ requests, (resolve registry r).isSome = true := by
  induction requests with
  | nil => simp [link]
  | cons r rs ih =>
    cases h : resolve registry r with
    | none => simp [link, h]
    | some target =>
      rw [List.forall_mem_cons, ← ih]
      cases tail : link registry rs <;> simp [link, h, tail]

/-- A rejected import after any number of successful lookups cannot
    publish the prefix or retain reservations in the runtime arena. -/
theorem rejected_import (registry : List Provider) (before after : List Request)
    (r : Request) (bad : resolve registry r = none) (arena : BumpArena) (sizes : List Nat) :
    let result := link registry (before ++ r :: after)
    result = none ∧ Metadata.load arena sizes result.isSome = arena := by
  have failed : link registry (before ++ r :: after) = none := by
    induction before with
    | nil => simp [link, bad]
    | cons x xs ih => cases h : resolve registry x <;> simp [link, h, ih]
  exact ⟨failed, Metadata.failed_restores _ _ _ (.inr (by simp [failed]))⟩

end Fireball.Loader
