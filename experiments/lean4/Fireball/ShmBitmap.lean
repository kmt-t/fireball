/-! TEST-VMMIO-26. A set bit denotes a free SHM page. Bits above the
    configured capacity stay clear. Page zero is a valid result. -/
namespace Fireball.ShmBitmap

/-- For a request of k + 1 pages the loop performs k intersections. -/
def candidates (free : BitVec 32) : Nat → BitVec 32
  | 0 => free
  | k + 1 => candidates free k &&& (free >>> (k + 1))

def Run (free : BitVec 32) (start count : Nat) : Prop :=
  ∀ d < count, free.getLsbD (start + d) = true

theorem candidate_iff (free : BitVec 32) (k i : Nat) :
    (candidates free k).getLsbD i = true ↔ Run free i (k + 1) := by
  induction k with
  | zero => simp [candidates, Run]
  | succ k ih =>
    rw [candidates, BitVec.getLsbD_and, Bool.and_eq_true, ih,
        BitVec.getLsbD_ushiftRight, Nat.add_comm (k + 1) i]
    constructor
    · rintro ⟨prev, last⟩ d hd
      by_cases h : d = k + 1
      · exact h ▸ last
      · exact prev d (by omega)
    · intro run
      exact ⟨fun d hd => run d (by omega), run _ (by omega)⟩

/-- Check the final candidate word even when no shifts were needed. -/
def find (free : BitVec 32) : Nat → Option Nat
  | 0 => none
  | k + 1 =>
    let word := candidates free k
    if word = 0 then none else some word.ctz.toNat

theorem no_run (free : BitVec 32) (k : Nat) :
    find free (k + 1) = none ↔ ¬ ∃ i, Run free i (k + 1) := by
  simp only [find]
  split
  · rename_i empty
    refine iff_of_true rfl ?_
    rintro ⟨i, run⟩
    have bit := (candidate_iff free k i).mpr run
    simp [empty] at bit
  · rename_i nonempty
    have run := (candidate_iff free k _).mp (BitVec.getLsbD_true_ctz_of_ne_zero nonempty)
    exact iff_of_false (by simp) (fun h => h ⟨_, run⟩)

theorem first_run {free : BitVec 32} {k i : Nat} (h : find free (k + 1) = some i) :
    Run free i (k + 1) ∧ i + (k + 1) ≤ 32 ∧ ∀ j < i, ¬ Run free j (k + 1) := by
  simp only [find] at h
  split at h
  · cases h
  · rename_i nonempty
    cases h
    have run := (candidate_iff free k _).mp (BitVec.getLsbD_true_ctz_of_ne_zero nonempty)
    have last := BitVec.lt_of_getLsbD (run k (by omega))
    refine ⟨run, by omega, ?_⟩
    intro j hj earlier
    have bit := (candidate_iff free k j).mpr earlier
    rw [BitVec.getLsbD_false_of_lt_ctz hj] at bit
    contradiction

def takeOne (free : BitVec 32) : Option Nat × BitVec 32 :=
  match find free 1 with
  | none => (none, free)
  | some i => (some i, free &&& ~~~(1#32 <<< i))

theorem full_one (free : BitVec 32) :
    (find free 1 = none ∧ takeOne free = (none, free)) ↔ free = 0 := by
  by_cases h : free = 0#32 <;> simp [takeOne, find, candidates, h]

theorem reserve_one {free after : BitVec 32} {i : Nat}
    (h : takeOne free = (some i, after)) :
    i < 32 ∧ free.getLsbD i = true ∧ after.getLsbD i = false ∧
      ∀ j < 32, j ≠ i → after.getLsbD j = free.getLsbD j := by
  unfold takeOne at h
  split at h
  · cases h
  · rename_i _ found
    cases h
    obtain ⟨run, bound, _⟩ := first_run (k := 0) found
    refine ⟨by omega, run 0 (by decide), ?_, ?_⟩
    · simp [show i < 32 by omega]
    · intro j hj ne
      rcases Nat.lt_or_gt_of_ne ne with lt | gt
      · simp [hj, lt]
      · simp [hj, show j - i ≠ 0 by omega]

end Fireball.ShmBitmap
