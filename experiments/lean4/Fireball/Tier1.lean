/-
  Fireball.Tier1: Mathlib-independent Lean 4 formal invariants for Tier 1
  fixed-capacity containers, COOS handoff bound, IPC single-owner SHM transfer,
  and system service fault isolation (no replay of failed requests).
-/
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

/-! ### 5. SystemService fault isolation (no replay of failed request) -/

structure ServiceState where
  pendingReqId : Option Nat
  faulted      : Bool

def restartService (_s : ServiceState) : ServiceState :=
  { pendingReqId := none, faulted := false }

theorem restart_discards_failed_request (s : ServiceState) :
    (restartService s).pendingReqId = none ∧ (restartService s).faulted = false :=
  ⟨rfl, rfl⟩

end Fireball.Tier1
