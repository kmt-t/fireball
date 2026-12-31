namespace Fireball.Tier1

/-! ### 1. Fixed-capacity BumpArena -/

structure BumpArena where
  cap  : Nat
  used : Nat
  inv  : used ≤ cap

def BumpArena.empty (cap : Nat) : BumpArena :=
  { cap, used := 0, inv := Nat.zero_le cap }

def BumpArena.alloc (a : BumpArena) (size : Nat) : Option (Nat × BumpArena) :=
  if h : a.used + size ≤ a.cap then
    some (a.used, { a with used := a.used + size, inv := h })
  else
    none

def BumpArena.reset (a : BumpArena) : BumpArena :=
  { a with used := 0, inv := Nat.zero_le a.cap }

theorem bump_alloc_non_overlapping (a a' : BumpArena) (size offset : Nat)
    (h : a.alloc size = some (offset, a')) :
    offset = a.used ∧ offset + size = a'.used ∧ a'.used ≤ a.cap := by
  unfold BumpArena.alloc at h
  split at h
  · case isTrue hFit =>
    cases h
    exact ⟨rfl, rfl, hFit⟩
  · case isFalse => cases h

theorem bump_reset_zero (a : BumpArena) : a.reset.used = 0 := rfl

example : ((BumpArena.empty 16).alloc 8).isSome = true := by decide
example : ((BumpArena.empty 16).alloc 17).isNone = true := by decide

/-! ### 2. Fixed-capacity RingBuffer -/

structure RingState where
  cap : Nat
  len : Nat
  inv : len ≤ cap

def RingState.push (r : RingState) : Option RingState :=
  if h : r.len + 1 ≤ r.cap then
    some { r with len := r.len + 1, inv := h }
  else
    none

def RingState.pop (r : RingState) : Option RingState :=
  match h : r.len with
  | 0 => none
  | n + 1 => some { r with len := n, inv := by have := r.inv; omega }

theorem ring_push_bounded (r r' : RingState) (h : r.push = some r') :
    r'.len ≤ r.cap := by
  unfold RingState.push at h
  split at h
  · cases h; assumption
  · cases h

theorem ring_full_rejects (r : RingState) (h : r.len = r.cap) : r.push = none := by
  unfold RingState.push
  have : ¬(r.len + 1 ≤ r.cap) := by omega
  simp [this]

/-! ### 3. BitSet orthogonality -/

abbrev BitVecFn := Nat → Bool

def bitSet (b : BitVecFn) (idx : Nat) (v : Bool) : BitVecFn :=
  fun i => if i = idx then v else b i

theorem bitSet_get_same (b : BitVecFn) (i : Nat) (v : Bool) :
    bitSet b i v i = v := by simp [bitSet]

theorem bitSet_get_other (b : BitVecFn) (i j : Nat) (v : Bool) (h : j ≠ i) :
    bitSet b i v j = b j := by simp [bitSet, h]

namespace FlatSearch

/-- Half-open binary search. The predicate marks the prefix to skip.
    Running out of comparisons before convergence is observable. -/
def boundary (skip : Nat → Bool) (first last : Nat) : Nat → Option Nat
  | 0 => if first = last then some first else none
  | fuel + 1 =>
    if first = last then some first else
    let mid := first + (last - first) / 2
    if skip mid then boundary skip (mid + 1) last fuel
    else boundary skip first mid fuel

/-- For lower and upper bounds on a sorted view, skip is respectively
    key[i] < query and key[i] ≤ query. No assumption outside the view. -/
theorem boundary_exact (skip : Nat → Bool) (first last cut fuel : Nat)
    (lo : first ≤ cut) (hi : cut ≤ last)
    (partitioned : ∀ i, first ≤ i → i < last → (skip i = true ↔ i < cut))
    (budget : last - first < 2 ^ fuel) :
    boundary skip first last fuel = some cut := by
  induction fuel generalizing first last with
  | zero =>
    rw [Nat.pow_zero] at budget
    simp [boundary, show first = last by omega, show last = cut by omega]
  | succ fuel ih =>
    rw [Nat.pow_succ] at budget
    rw [boundary]
    split
    · congr; omega
    · let mid := first + (last - first) / 2
      have h := partitioned mid (by unfold mid; omega) (by unfold mid; omega)
      unfold mid at h
      simp only [h]
      split
      · apply ih
        · omega
        · exact hi
        · exact fun i a b => partitioned i (by omega) b
        · omega
      · apply ih
        · exact lo
        · omega
        · exact fun i a b => partitioned i a (by omega)
        · omega

example : boundary (fun i => decide (i < 5)) 2 8 3 = some 5 := by decide
example : boundary (fun _ => false) 2 8 2 = none := by decide

/-- Entry b counts the projected prefixes strictly below b, including
    the terminal boundary at the number of buckets. -/
def bucketStart (prefixes : List Nat) (b : Nat) : Nat :=
  prefixes.countP (fun p => decide (p < b))

/-- Inserting prefix p advances precisely the boundaries after p.
    Reading the equality backwards gives the deletion rule. -/
theorem bucket_insert (left right : List Nat) (p b : Nat) :
    bucketStart (left ++ p :: right) b =
      bucketStart (left ++ right) b + (if p < b then 1 else 0) := by
  by_cases h : p < b <;> simp [bucketStart, List.countP_append, h] <;> omega

end FlatSearch

end Fireball.Tier1
