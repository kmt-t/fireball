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

/-! ### 5. SystemService fault isolation (no replay of failed request & peer isolation) -/

structure ServiceState where
  pendingReqId : Option Nat
  faulted      : Bool
deriving DecidableEq, Repr

abbrev ServiceTable := Nat → ServiceState

def enqueueReq (tbl : ServiceTable) (sid reqId : Nat) : ServiceTable :=
  fun s =>
    if s = sid && !(tbl s).faulted && (tbl s).pendingReqId.isNone then
      { pendingReqId := some reqId, faulted := false }
    else
      tbl s

def markFault (tbl : ServiceTable) (sid : Nat) : ServiceTable :=
  fun s => if s = sid then { tbl s with faulted := true } else tbl s

def restartAt (tbl : ServiceTable) (sid : Nat) : ServiceTable :=
  fun s => if s = sid then { pendingReqId := none, faulted := false } else tbl s

def dispatchAt (tbl : ServiceTable) (sid : Nat) : Option Nat :=
  if (tbl sid).faulted then none else (tbl sid).pendingReqId

/-- After a fault and restart, the failed request cannot be dispatched/replayed. -/
theorem restartAt_discards_failed_request (tbl : ServiceTable) (sid : Nat) :
    dispatchAt (restartAt (markFault tbl sid) sid) sid = none ∧
    (restartAt (markFault tbl sid) sid sid).faulted = false := by
  simp [dispatchAt, restartAt]

/-- Faulting and restarting one service never mutates any other service slot. -/
theorem restartAt_isolates_other_services (tbl : ServiceTable) (sid other : Nat)
    (hNe : other ≠ sid) :
    restartAt (markFault tbl sid) sid other = tbl other := by
  simp [restartAt, markFault, hNe]

/-- A healthy service cannot be overwritten while busy with an active request. -/
theorem enqueueReq_preserves_busy_slot (tbl : ServiceTable) (sid reqId existing : Nat)
    (hBusy : (tbl sid).pendingReqId = some existing) :
    (enqueueReq tbl sid reqId sid).pendingReqId = some existing := by
  simp [enqueueReq, hBusy]

end Fireball.Tier1
