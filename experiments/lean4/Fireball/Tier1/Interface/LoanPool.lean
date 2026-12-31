import Fireball.Foundation.LoanReuse
import Fireball.Foundation.MemoryIsolation
import Fireball.Tier1.Core.Execution

/-! A physical layout, in address order. Lengths are encoded as predecessor
    naturals so empty segments cannot be represented. Reference counts model
    outstanding trusted uses, not copies of a guest integer. Events are internal:
    release and unpin require the matching owner and use respectively. -/
namespace Fireball.LoanPool
open Fireball.Access Fireball.Access.Reuse

inductive Segment where
  | free (pred : Nat)
  | live (pred : Nat) (binding : Binding) (pins : Nat)
  | retiring (pred : Nat) (slot : UInt32) (extra : Nat) -- one or more pins

open Segment
abbrev Layout := List Segment

def width : Segment → Nat
  | free n | live n .. | retiring n .. => n + 1

def pins : Segment → Nat
  | free _ => 0
  | live _ _ k => k
  | retiring _ _ k => k + 1

def keys : Segment → List UInt32
  | free _ => []
  | live _ b _ => [b.slot]
  | retiring _ slot _ => [slot]

def slots (xs : Layout) := xs.flatMap keys

def bytes (xs : Layout) := (xs.map width).sum

def Valid (cap : Nat) (xs : Layout) := bytes xs = cap ∧ (slots xs).Nodup

def gap : Nat → Layout
  | 0 => []
  | n + 1 => [free n]

@[simp] theorem bytes_gap (n : Nat) : bytes (gap n) = n := by
  cases n <;> simp [gap, bytes, width]

@[simp] theorem slots_gap (n : Nat) : slots (gap n) = [] := by
  cases n <;> simp [gap, slots, keys]

theorem initial (cap : Nat) : Valid cap (gap cap) := by simp [Valid]

@[simp] theorem bytes_append (l r : Layout) : bytes (l ++ r) = bytes l + bytes r := by
  simp [bytes]

@[simp] theorem bytes_cons (x : Segment) (xs : Layout) :
    bytes (x :: xs) = width x + bytes xs := by simp [bytes]

@[simp] theorem slots_append (l r : Layout) : slots (l ++ r) = slots l ++ slots r := by
  simp [slots]

@[simp] theorem slots_cons (x : Segment) (xs : Layout) :
    slots (x :: xs) = keys x ++ slots xs := by simp [slots]

def F (xs : Layout) := (xs.map fun x => match x with
  | free n => n + 1
  | _ => 0).sum

def L (xs : Layout) := (xs.map fun x => match x with
  | live n .. => n + 1
  | _ => 0).sum

def R (xs : Layout) := (xs.map fun x => match x with
  | retiring n .. => n + 1
  | _ => 0).sum

theorem partition (xs : Layout) : F xs + L xs + R xs = bytes xs := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    cases x <;> simp [F, L, R, width] at ih ⊢ <;> omega

theorem budget {cap xs} (h : Valid cap xs) :
    F xs + L xs + R xs = cap ∧ L xs + R xs ≤ cap := by
  have eq := (partition xs).trans h.1
  exact ⟨eq, by omega⟩

/-- Every byte has a segment. Its start is the length of the preceding layout. -/
theorem covers {xs : Layout} {i : Nat} (h : i < bytes xs) :
    ∃ l x r, xs = l ++ x :: r ∧ bytes l ≤ i ∧ i < bytes l + width x := by
  induction xs generalizing i with
  | nil => simp [bytes] at h
  | cons x xs ih =>
    by_cases lt : i < width x
    · exact ⟨[], x, xs, rfl, Nat.zero_le _, by simpa [bytes] using lt⟩
    rw [bytes_cons] at h
    obtain ⟨l, y, r, eq, lo, hi⟩ := ih (i := i - width x) (by omega)
    exact ⟨x :: l, y, r, by simp [eq], by rw [bytes_cons]; omega, by rw [bytes_cons]; omega⟩

/-- Two distinct positions, even if they carry identical metadata. -/
theorem disjoint (l m : Layout) (x y : Segment) (i : Nat)
    (inside : i < bytes l + width x) :
    ¬ (bytes (l ++ x :: m) ≤ i ∧ i < bytes (l ++ x :: m) + width y) := by
  simp only [bytes_append, bytes_cons]
  omega

def access (p : Policy) (current : Option Nat) (id : UInt32) : Segment → Bool
  | live _ b _ => useView p current id (some b)
  | _ => false

theorem checked {p current id x} (h : access p current id x = true) :
    ∃ n b k, x = live n b k ∧ id = b.slot ∧ allows p current b.path = true := by
  cases x with
  | live n b k =>
    simp only [access, useView, Bool.and_eq_true, beq_iff_eq] at h
    exact ⟨n, b, k, rfl, h⟩
  | _ => contradiction

def giveBack (n : Nat) (b : Binding) : Nat → Segment
  | 0 => free n
  | k + 1 => retiring n b.slot k

theorem returned (n k : Nat) (b : Binding) (p : Policy) (current : Option Nat) (id : UInt32) :
    pins (giveBack n b k) = k ∧ access p current id (giveBack n b k) = false := by
  cases k <;> exact ⟨rfl, rfl⟩

/-- Local changes preserve the rest of the layout. No transition can acquire
    a new pin on a retired block. Pin release consumes exactly one use. -/
inductive Edit (used : List UInt32) : Layout → Layout → Prop where
  | lend (m n : Nat) (b : Binding) (room : n ≤ m) (fresh : b.slot ∉ used) :
      Edit used [free m] (live n b 0 :: gap (m - n))
  | pin (n b k) : Edit used [live n b k] [live n b (k + 1)]
  | unpin (n b k) : Edit used [live n b (k + 1)] [live n b k]
  -- Authorized IPC handoff on the same physical allocation.
  | transfer (n : Nat) (b : Binding) (k : Nat) (path : Path) :
      Edit used [live n b k] [live n { b with path } k]
  | release (n b k) : Edit used [live n b k] [giveBack n b k]
  | drain (n s k) : Edit used [retiring n s (k + 1)] [retiring n s k]
  | last (n s) : Edit used [retiring n s 0] [free n]
  | merge (m n) : Edit used [free m, free n] [free (m + n + 1)]

theorem Edit.width_eq {u a b} (e : Edit u a b) : bytes a = bytes b := by
  cases e with
  | release n b k => cases k <;> rfl
  | _ => simp [width, show bytes [] = 0 from rfl] <;> omega

theorem stable_suffix {u a b} (e : Edit u a b) (l : Layout) :
    bytes (l ++ a) = bytes (l ++ b) := by simp [e.width_eq]

private theorem remove_key {l r : List UInt32} {s : UInt32}
    (h : (l ++ s :: r).Nodup) : (l ++ r).Nodup :=
  h.sublist (List.Sublist.append (List.Sublist.refl l) ((List.Sublist.refl r).cons s))

private theorem add_key {l r : List UInt32} {s : UInt32}
    (h : (l ++ r).Nodup) (fresh : s ∉ l ++ r) : (l ++ s :: r).Nodup := by
  simp only [List.nodup_append, List.nodup_cons, List.mem_cons, List.mem_append] at *
  grind

theorem preserve {cap : Nat} {l a b r : Layout}
    (v : Valid cap (l ++ a ++ r)) (e : Edit (slots (l ++ a ++ r)) a b) :
    Valid cap (l ++ b ++ r) := by
  refine ⟨by rw [bytes_append, ← stable_suffix e, ← bytes_append]; exact v.1, ?_⟩
  have h := v.2
  cases e with
  | lend m n binding room fresh =>
    simp [keys] at h fresh ⊢
    exact add_key h (by simpa using fresh)
  | release n binding k =>
    cases k <;> simp [keys, giveBack] at h ⊢
    · exact remove_key h
    · exact h
  | last => simp [keys] at h ⊢; exact remove_key h
  | _ => simpa [keys] using h

/-- Inductive closure permits any finite interleaving of admitted local edits. -/
inductive Reachable (cap : Nat) : Layout → Prop where
  | start : Reachable cap (gap cap)
  | step {l a b r} : Reachable cap (l ++ a ++ r) →
      Edit (slots (l ++ a ++ r)) a b → Reachable cap (l ++ b ++ r)

theorem invariant {cap xs} (h : Reachable cap xs) :
    Valid cap xs ∧ F xs + L xs + R xs = cap ∧ L xs + R xs ≤ cap := by
  have v : Valid cap xs := by
    induction h with
    | start => exact initial cap
    | step _ e ih => exact preserve ih e
  exact ⟨v, budget v⟩

/-- The allocator chooses a candidate by splitting its existing layout.
    No first-fit policy or guarantee of a sufficiently large hole is assumed. -/
def attempt (l : Layout) (x : Segment) (r : Layout) (size : Nat) (b : Binding) :
    Bool × Layout :=
  let before := l ++ [x] ++ r
  match x, size with
  | free m, n + 1 =>
    if n ≤ m ∧ b.slot ∉ slots before then
      (true, l ++ (live n b 0 :: gap (m - n)) ++ r)
    else (false, before)
  | _, _ => (false, before)

/-- TEST-MEM-42. Once a free segment and an unused slot have been selected,
    neither the start address nor the requested byte count needs alignment. -/
theorem gap_admits_iff (l r : Layout) (m size : Nat) (b : Binding)
    (fresh : b.slot ∉ slots (l ++ [free m] ++ r)) :
    (attempt l (free m) r size b).1 = true ↔ 0 < size ∧ size ≤ m + 1 := by
  cases size with
  | zero => simp [attempt]
  | succ n =>
    simp only [attempt, fresh]
    split <;> simp_all

theorem refusal (l x r size b) (h : (attempt l x r size b).1 = false) :
    (attempt l x r size b).2 = l ++ [x] ++ r := by
  cases x <;> cases size <;> try rfl
  simp only [attempt] at h ⊢
  split <;> simp_all

theorem admission (l x r size b) (h : (attempt l x r size b).1 = true) :
    ∃ m n, x = free m ∧ size = n + 1 ∧ n ≤ m ∧ b.slot ∉ slots (l ++ [x] ++ r) ∧
      (attempt l x r size b).2 = l ++ (live n b 0 :: gap (m - n)) ++ r := by
  cases x <;> cases size <;> simp [attempt] at h ⊢
  split at h <;> simp_all

/-- The task entry point issues a root binding. Its initial owner comes
    exclusively from the scheduler. No candidate is consumed without a task. -/
def allocateShared (current : Option Nat) (l : Layout) (x : Segment) (r : Layout)
    (size : Nat) (slot : UInt32) : Option Nat × Layout :=
  match current with
  | none => (none, l ++ [x] ++ r)
  | some task =>
    let result := attempt l x r size ⟨slot, []⟩
    (if result.1 then some task else none, result.2)

theorem allocate_authenticated (current l x r size slot owner) :
    (allocateShared current l x r size slot).1 = some owner ↔
      current = some owner ∧ (attempt l x r size ⟨slot, []⟩).1 = true := by
  cases current with
  | none => simp [allocateShared]
  | some task =>
    cases h : (attempt l x r size ⟨slot, []⟩).1 <;> simp [allocateShared, h]

theorem allocate_refusal {current l x r size slot}
    (denied : (allocateShared current l x r size slot).1 = none) :
    (allocateShared current l x r size slot).2 = l ++ [x] ++ r := by
  cases current with
  | none => rfl
  | some task =>
    apply refusal
    simpa [allocateShared] using denied

theorem attempt_safe {cap l x r} (size b) (v : Valid cap (l ++ [x] ++ r)) :
    Valid cap (attempt l x r size b).2 := by
  cases h : (attempt l x r size b).1 with
  | false => rw [refusal _ _ _ _ _ h]; exact v
  | true =>
    obtain ⟨m, n, rfl, rfl, room, fresh, effect⟩ := admission _ _ _ _ _ h
    rw [effect]
    exact preserve v (.lend m n b room fresh)

/-- Residual uses exclude physical reuse, even under a different slot.
    The slot is unavailable even when a different physical gap is selected. -/
theorem no_reuse (l x r size b) (blocked : pins x ≠ 0 ∨ b.slot ∈ slots (l ++ [x] ++ r)) :
    attempt l x r size b = (false, l ++ [x] ++ r) := by
  cases h : (attempt l x r size b).1 with
  | false => exact Prod.ext h (refusal _ _ _ _ _ h)
  | true =>
    obtain ⟨m, n, rfl, _, _, fresh, _⟩ := admission _ _ _ _ _ h
    exact False.elim (blocked.elim (fun ne => ne rfl) fresh)

theorem return_pending (l r : Layout) (n k : Nat) (b : Binding) :
    F (l ++ [giveBack n b (k+1)] ++ r) = F (l ++ [live n b (k+1)] ++ r) ∧
    R (l ++ [giveBack n b (k+1)] ++ r) = R (l ++ [live n b (k+1)] ++ r) + (n+1) := by
  simp [giveBack, F, R]
  omega

theorem immediate_recovery (l r : Layout) (n : Nat) (b : Binding) :
    F (l ++ [giveBack n b 0] ++ r) = F (l ++ [live n b 0] ++ r) + (n+1) := by
  simp [giveBack, F]
  omega

theorem last_recovers (l r : Layout) (n : Nat) (s : UInt32) :
    F (l ++ [free n] ++ r) = F (l ++ [retiring n s 0] ++ r) + (n+1) ∧
    R (l ++ [retiring n s 0] ++ r) = R (l ++ [free n] ++ r) + (n+1) := by
  simp [F, R]
  omega

theorem reissue_after_last {cap l r n} (b : Binding)
    (v : Valid cap (l ++ [retiring n b.slot 0] ++ r)) :
    attempt l (free n) r (n+1) b = (true, l ++ [live n b 0] ++ r) := by
  have u := v.2
  simp [keys, List.nodup_append] at u
  have fresh : b.slot ∉ slots l ∧ b.slot ∉ slots r := by grind
  simp [attempt, keys, fresh, gap]

theorem inside_pool {cap l x r} (h : Valid cap (l ++ x :: r)) :
    bytes l + width x ≤ cap := by
  have eq := h.1
  rw [bytes_append, bytes_cons] at eq
  omega

/-- No edit can split a live allocation or reassign part of its slot. -/
theorem live_whole {u n b k after} (e : Edit u [live n b k] after) :
    ∃ x, after = [x] ∧ width x = n + 1 ∧ (keys x = [b.slot] ∨ keys x = []) := by
  cases e with
  | release => cases k <;> simp [giveBack, width, keys]
  | _ => simp [width, keys]

def shmPage (x : Segment) (page : Nat) : Option (UInt32 × Nat) :=
  match x with
  | live n b _ => if page * 4096 < n + 1 then some (b.slot, page) else none
  | _ => none

theorem allocated_pages (l x r size b) (ok : (attempt l x r size b).1 = true) :
    ∃ tail, (attempt l x r size b).2 = l ++ (live (size - 1) b 0 :: tail) ∧
      ∀ page, shmPage (live (size - 1) b 0) page =
        if page * 4096 < size then some (b.slot, page) else none := by
  obtain ⟨m, n, rfl, rfl, _, _, effect⟩ := admission _ _ _ _ _ ok
  exact ⟨gap (m - n) ++ r, by simp [effect], fun _ => rfl⟩

/-- The real prefix of a page operation stays in the allocation. Padding
    contributes no physical bytes, even when the operation starts in it. -/
def realBytes (size offset length : Nat) : Nat := min length (size - offset)

theorem shm_access_inside {n b k page id index}
    (mapped : shmPage (live n b k) page = some (id, index)) (off len i : Nat)
    (real : i < realBytes (n + 1) (index * 4096 + off) len) :
    id = b.slot ∧ index = page ∧ i < len ∧ index * 4096 + off + i < n + 1 := by
  unfold realBytes at real
  simp only [shmPage] at mapped
  split at mapped
  · obtain ⟨rfl, rfl⟩ := Option.some.inj mapped |> Prod.mk.inj
    refine ⟨rfl, rfl, Nat.lt_of_lt_of_le real (Nat.min_le_left _ _), ?_⟩
    rw [Nat.add_comm _ i, ← Nat.lt_sub_iff_add_lt]
    exact Nat.lt_of_lt_of_le real (Nat.min_le_right _ _)
  · contradiction

theorem transfer_whole (u n b k path) :
    Edit u [live n b k] [live n { b with path } k] ∧
    ∀ page, shmPage (live n { b with path } k) page = shmPage (live n b k) page :=
  ⟨.transfer n b k path, fun _ => rfl⟩

theorem release_whole (n b k page) :
    width (giveBack n b k) = n + 1 ∧ shmPage (giveBack n b k) page = none := by
  cases k <;> exact ⟨rfl, rfl⟩

/-- This is exhaustive over edits at the chosen retiring segment. No pin
    may be silently dropped by a split, a merge, or a new allocation. -/
theorem retiring_next {u n s k after} (e : Edit u [retiring n s k] after) :
    after = (match k with
      | 0 => [free n]
      | j + 1 => [retiring n s j]) := by
  cases e <;> rfl

theorem slot_reserved (l x r size) (b : Binding) (s : UInt32) (k n : Nat)
    (pending : retiring n s k ∈ l ++ [x] ++ r) (same : b.slot = s) :
    attempt l x r size b = (false, l ++ [x] ++ r) := by
  apply no_reuse
  right
  exact List.mem_flatMap.mpr ⟨retiring n s k, pending, by simp [keys, same]⟩

/-- TEST-MEM-36. Outstanding operations have distinct identities within a loan.
    Completion of one such operation refines exactly one drain or last edit.
    Replaying its notification leaves the other outstanding uses unchanged. -/
theorem finish_once (used : List UInt32) (n : Nat) (b : Binding) (uses : List Nat)
    (distinct : uses.Nodup) (id : Nat) (active : id ∈ uses) :
    Edit used [giveBack n b uses.length] [giveBack n b (uses.erase id).length] ∧
    (uses.erase id).erase id = uses.erase id := by
  refine ⟨?_, List.erase_of_not_mem distinct.not_mem_erase⟩
  rw [List.length_erase_of_mem active]
  have positive := List.length_pos_of_mem active
  match h : uses.length with
  | 0 => omega
  | 1 => exact .last n b.slot
  | k + 2 => exact .drain n b.slot k

/-- TEST-MEM-38. Even with enough room elsewhere, a transfer followed by
    return reserves the slot until its final use completes. -/
theorem transfer_pending (n m : Nat) (b : Binding) (path : Path) :
    let next := { b with path }
    let pending := giveBack n next 1
    Edit [b.slot] [live n b 1] [live n next 1] ∧
    Edit [b.slot] [live n next 1] [pending] ∧
    attempt [pending] (free m) [] 1 b = (false, [pending, free m]) ∧
    Edit [b.slot] [pending] [free n] ∧
    attempt [] (free n) [free m] (n+1) b = (true, [live n b 0, free m]) := by
  refine ⟨.transfer .., .release .., ?_, .last .., ?_⟩
  · exact slot_reserved _ _ _ _ b b.slot 0 n (by simp [giveBack]) rfl
  · simp [attempt, slots, keys, gap]

theorem free_unpinned {x} (available : keys x = []) : pins x = 0 := by
  cases x <;> simp [keys, pins] at *

theorem allotted {l x r size b} (ok : (attempt l x r size b).1 = true) :
    pins x = 0 ∧ F (attempt l x r size b).2 + size = F (l ++ [x] ++ r) := by
  obtain ⟨m, n, rfl, rfl, room, _, effect⟩ := admission _ _ _ _ _ ok
  rw [effect]
  have spare : F (gap (m - n)) = m - n := by
    cases m - n <;> simp [F, gap]
  unfold F at spare
  simp [pins, F, spare]
  omega

/-! The split primitive above accepts a chosen physical interval. OffsetAllocator
    first compares size classes. Class membership does not imply that the sum of
    free bytes, or even the largest hole, can satisfy every smaller request. -/
namespace Offset

/-- Three mantissa bits. Class boundaries are expressed in bytes. -/
def quantum (n : Nat) := 2 ^ (n.log2 - 3)
def lower (n : Nat) := n - n % quantum n
def upper (n : Nat) := if n % quantum n = 0 then n else lower n + quantum n

theorem classified_fits {size hole : Nat} (h : upper size ≤ lower hole) :
    size ≤ hole := by
  have rem : size % quantum size < quantum size :=
    Nat.mod_lt _ (Nat.pow_pos (by decide))
  unfold upper lower at h
  split at h <;> omega

/-- The free-bin index supplies a candidate. A lower bin is never probed for
    an exact fit. The physical split charges only the original request. -/
def tryBin (l : Layout) (m : Nat) (r : Layout) (size : Nat) (b : Binding) :
    Bool × Layout :=
  if upper size ≤ lower (m + 1) then attempt l (free m) r size b
  else (false, l ++ [free m] ++ r)

theorem admitted (l r : Layout) (m size : Nat) (b : Binding)
    (fresh : b.slot ∉ slots (l ++ [free m] ++ r)) :
    (tryBin l m r size b).1 = true ↔ 0 < size ∧ upper size ≤ lower (m + 1) := by
  unfold tryBin
  split
  · rename_i hit
    simp [gap_admits_iff l r m size b fresh, hit, classified_fits hit]
  · rename_i miss
    simp [miss]

theorem miss_unchanged {l m r size b} (miss : (tryBin l m r size b).1 = false) :
    (tryBin l m r size b).2 = l ++ [free m] ++ r := by
  unfold tryBin at *
  split at miss
  · rename_i hit
    rw [ite_eq_left hit]
    exact refusal _ _ _ _ _ miss
  · rename_i reject
    rw [ite_eq_right reject]

/-- A hit preserves the layout invariant and charges exactly size bytes.
    Immediate return restores the original budget, including any split tail. -/
theorem charge_return {cap l m r size b} (v : Valid cap (l ++ [free m] ++ r))
    (ok : (tryBin l m r size b).1 = true) :
    let after := (tryBin l m r size b).2
    Valid cap after ∧ F after + size = F (l ++ [free m] ++ r) ∧
      ∃ tail, after = l ++ [live (size - 1) b 0] ++ tail ∧
        F (l ++ [giveBack (size - 1) b 0] ++ tail) = F (l ++ [free m] ++ r) := by
  unfold tryBin at *
  split at ok
  · rename_i hit
    rw [ite_eq_left hit]
    have charge := (allotted ok).2
    refine ⟨attempt_safe size b v, charge, ?_⟩
    obtain ⟨tail, shape, _⟩ := allocated_pages _ _ _ _ _ ok
    obtain ⟨_, n, _, rfl, _⟩ := admission _ _ _ _ _ ok
    refine ⟨tail, by simpa using shape, ?_⟩
    rw [shape] at charge
    simpa using (immediate_recovery l tail n b).trans (by simpa using charge)
  · contradiction

theorem merge_free (l r : Layout) (m n : Nat) :
    F (l ++ [free (m + n + 1)] ++ r) = F (l ++ [free m, free n] ++ r) := by
  simp [F]
  omega

-- TEST-MEM-42: 47 free bytes are in the 44-byte bin, while 47 needs 48.
theorem boundary_miss (l r : Layout) (b : Binding) :
    lower 47 = 44 ∧ upper 47 = 48 ∧
    tryBin l 46 r 47 b = (false, l ++ [free 46] ++ r) :=
  ⟨by decide, by decide, ite_eq_right (by decide)⟩

end Offset

/-- The executable allocator, including a rejected attempt, stays in the
    same reachable state space as the split/merge and lifetime rules. -/
theorem Reachable.allocate {cap l x r} (h : Reachable cap (l ++ [x] ++ r)) (size b) :
    Reachable cap (attempt l x r size b).2 := by
  cases ok : (attempt l x r size b).1 with
  | false => rw [refusal _ _ _ _ _ ok]; exact h
  | true =>
    obtain ⟨m, n, rfl, rfl, room, fresh, effect⟩ := admission _ _ _ _ _ ok
    rw [effect]
    exact .step h (.lend m n b room fresh)

/-! ### Synchronous SHM

The general pool also models work that survives a call. Here each step is
observed *after* the operation: a temporary use has finished, so no pin edit
is published. Yield itself changes the actor only. Whether every concrete
memory operation is synchronous and non-reentrant is a separate obligation. -/
namespace Sync
open Fireball.Tier1.Coos.Execution

def closed (xs : Layout) := ∀ x ∈ xs, pins x = 0

/-- Exclude exactly the pin-increasing edit at an operation boundary. -/
def completes (a b : Layout) : Prop :=
  ∀ n v k, a = [live n v k] → b ≠ [live n v (k + 1)]

private theorem gapClosed (m : Nat) : closed (gap m) := by
  cases m <;> simp [closed, gap, pins]

private theorem editClosed {u a b} (e : Edit u a b) (sync : completes a b)
    (h : closed a) : closed b := by
  cases e with
  | pin n v k => exact (sync n v k rfl rfl).elim
  | lend m n v _ _ =>
    intro x hx
    rcases List.mem_cons.mp hx with hx | hx
    · subst x; rfl
    · exact gapClosed _ _ hx
  | release n v k =>
    have hz : k = 0 := h (live n v k) (by simp)
    subst k
    simp [closed, giveBack, pins]
  | _ => simp [closed, pins] at h ⊢ <;> simp_all

inductive History (cap : Nat) : Layout → Prop where
  | start : History cap (gap cap)
  | step {l a b r} : History cap (l ++ a ++ r) →
      Edit (slots (l ++ a ++ r)) a b → completes a b → History cap (l ++ b ++ r)

theorem history_invariant {cap xs} (h : History cap xs) :
    Reachable cap xs ∧ closed xs := by
  induction h with
  | start => exact ⟨.start, gapClosed _⟩
  | @step l a b r _ e sync ih =>
    refine ⟨.step ih.1 e, ?_⟩
    have mid := editClosed e sync (fun x hx => ih.2 x (by simp [hx]))
    intro x hx
    simp only [List.mem_append] at hx
    rcases hx with (left|body)|right
    · exact ih.2 x (by simp [left])
    · exact mid x body
    · exact ih.2 x (by simp [right])

theorem no_pending {cap xs} (history : History cap xs) : R xs = 0 := by
  have h := (history_invariant history).2
  clear history
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    have hx := h x (by simp)
    have tail := ih (fun y hy => h y (by simp [hy]))
    cases x <;> simp [pins, R] at hx tail ⊢ <;> simp_all

theorem immediate_return {cap : Nat} {l r : Layout} {n k : Nat} {b : Binding}
    (history : History cap (l ++ [live n b k] ++ r)) :
    giveBack n b k = free n ∧
    F (l ++ [giveBack n b k] ++ r) = F (l ++ [live n b k] ++ r) + (n + 1) := by
  have hz : k = 0 := (history_invariant history).2 (live n b k) (by simp)
  subst k
  exact ⟨rfl, immediate_recovery l r n b⟩

theorem yield_preserves {E : Type} (limit next : Nat) (f : Frame Layout E) :
    (step limit f (.transfer .yieldTask next)).managed = f.managed := rfl

theorem interval_budget {E : Type} (limit cap : Nat) (f : Frame Layout E) (t : List (Event Layout E))
    (cooperative : ∀ e ∈ t, switches e = false) (noCallback : ∀ e ∈ t, reenters e = false)
    (legal : History cap (sequential f.actor f.managed t)) :
    R (run limit f t).managed = 0 ∧ F (run limit f t).managed + L (run limit f t).managed = cap := by
  rw [project_interval limit f t cooperative noCallback]
  have p := (invariant (history_invariant legal).1).2.1
  rw [no_pending legal, Nat.add_zero] at p
  exact ⟨no_pending legal, p⟩

end Sync

section Example

private def a : Binding := ⟨1, []⟩
private def b : Binding := ⟨2, []⟩
private def c : Binding := ⟨3, []⟩

/-- A occupies [0,64), B occupies [64,192). Two uses outlive A's return. -/
private theorem pending : Reachable 192 [retiring 63 1 1, live 127 b 0] := by
  have emptyPool : Reachable 192 ([] ++ [free 191] ++ []) := .start
  have first : Reachable 192 [live 63 a 0, free 127] :=
    .step emptyPool (.lend 191 63 a (by decide) (by decide))
  have second : Reachable 192 [live 63 a 0, live 127 b 0] :=
    .step (l := [live 63 a 0]) (r := []) first (.lend 127 127 b (by decide) (by decide))
  have pin1 := Reachable.step (l := []) (r := [live 127 b 0]) second (.pin 63 a 0)
  have pin2 := Reachable.step (l := []) (r := [live 127 b 0]) pin1 (.pin 63 a 1)
  exact .step (l := []) (r := [live 127 b 0]) pin2 (.release 63 a 2)

example : F [retiring 63 1 1, live 127 b 0] = 0 ∧
    (attempt [] (retiring 63 1 1) [live 127 b 0] 64 c).1 = false ∧
    (attempt [] (retiring 63 1 0) [live 127 b 0] 64 c).1 = false := by decide

-- The slot stays reserved even if the remaining physical gap is big enough.
example : (attempt [retiring 63 1 0] (free 127) [] 64 a).1 = false := by decide

example : Reachable 192 [live 63 c 0, live 127 b 0] := by
  have one := Reachable.step (l := []) (r := [live 127 b 0]) pending (.drain 63 1 0)
  have released := Reachable.step (l := []) (r := [live 127 b 0]) one (.last 63 1)
  exact released.allocate 64 c

end Example
open Fireball.MemoryIsolation in
/-- After the last pin, clearing exactly the reissued interval isolates reads
and leaves surrounding bytes unchanged. Publication order is a caller obligation. -/
theorem reissuedInterval (base cap n : Nat) (l r : Layout) (b : Binding)
    (v : Valid cap (l ++ [retiring n b.slot 0] ++ r))
    (x y : Nat → UInt8) (ops : List (Op (n+1))) :
    let addr := base + bytes l
    attempt l (free n) r (n+1) b = (true, l ++ [live n b 0] ++ r) ∧
    addr + (n+1) ≤ base + cap ∧
    (Gluing.run (step (fun _ => some 0)) (published .newLoan x addr (n+1)) ops).1 =
      (Gluing.run (step (fun _ => some 0)) (published .newLoan y addr (n+1)) ops).1 ∧
    ∀ i, i < addr ∨ addr + (n+1) ≤ i → prepare .newLoan x addr (n+1) i = x i := by
  refine ⟨reissue_after_last b v, ?_, cleared_isolated .., fun i h => outside_unchanged _ _ _ i h⟩
  have size := v.1
  simp [bytes, width] at size ⊢
  omega

end Fireball.LoanPool
