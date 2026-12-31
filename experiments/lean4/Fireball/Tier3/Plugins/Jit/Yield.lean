namespace Fireball.Tier3

/-! ### 4. Cooperative backedge yield contract (`{JIT_BackedgeYield}`) -/

structure BackedgeState where
  count     : Nat
  threshold : Nat
  yielded   : Bool

def stepBackedge (s : BackedgeState) (taken : Bool) : BackedgeState :=
  if !taken then s
  else if s.count + 1 ≥ s.threshold then { s with count := 0, yielded := true }
  else { s with count := s.count + 1, yielded := false }

/-- TEST-CFG-18. The interpreter and JIT share this counter. -/
def BackedgeState.valid (s : BackedgeState) : Prop :=
  s.count < s.threshold ∧ s.threshold ≤ 0xffffffff

theorem backedge_initial (t : Nat) (configured : 0 < t ∧ t ≤ 0xffffffff) :
    BackedgeState.valid ⟨0, t, false⟩ := configured

theorem backedge_step_valid (s : BackedgeState) (taken : Bool) (h : s.valid) :
    (stepBackedge s taken).valid ∧ (stepBackedge s taken).threshold = s.threshold := by
  rcases h with ⟨lt, bound⟩
  cases taken
  · exact ⟨⟨lt, bound⟩, rfl⟩
  · by_cases hit : s.count + 1 ≥ s.threshold
    · simp [stepBackedge, hit, BackedgeState.valid, bound, Nat.zero_lt_of_lt lt]
    · simp [stepBackedge, hit, BackedgeState.valid, bound, Nat.lt_of_not_ge hit]

/-- Even the intermediate sum before the yield/reset fits, including T = UINT32_MAX. -/
theorem backedge_increment (s : BackedgeState) (h : s.valid) :
    s.count + 1 ≤ 0xffffffff ∧
    ((stepBackedge s true).yielded = true ↔ s.count + 1 = s.threshold) := by
  rcases h with ⟨lt, bound⟩
  constructor
  · omega
  · by_cases hit : s.count + 1 ≥ s.threshold
    · simp [stepBackedge, show s.count + 1 = s.threshold by omega]
    · simp [stepBackedge, hit, show s.count + 1 ≠ s.threshold by omega]

theorem untaken_branch_does_not_count_as_backedge (s : BackedgeState) :
    stepBackedge s false = s := by
  simp [stepBackedge]

theorem loop_threshold_reaches_yield (s : BackedgeState)
    (h : s.count + 1 ≥ s.threshold) :
    (stepBackedge s true).yielded = true ∧ (stepBackedge s true).count = 0 := by
  simp [stepBackedge, h]

/- A finite history records each branch decision, including untaken branches.
   A yield closes a nonempty slice. Resume clears the pending yield flag.
   The history is an input here: the guest must independently produce it. -/
def prependDecision (taken : Bool) : List (List Bool) → List (List Bool)
  | [] => [[taken]]
  | block :: rest => (taken :: block) :: rest

def yieldSlices (s : BackedgeState) : List Bool → List (List Bool)
  | [] => []
  | taken :: rest =>
    let next := stepBackedge s taken
    if next.yielded then
      [taken] :: yieldSlices { next with yielded := false } rest
    else prependDecision taken (yieldSlices next rest)

theorem yieldSlices_restore (s : BackedgeState) (history : List Bool) :
    (yieldSlices s history).flatten = history := by
  induction history generalizing s with
  | nil => rfl
  | cons taken rest ih =>
    have prepend (blocks : List (List Bool)) :
        (prependDecision taken blocks).flatten = taken :: blocks.flatten := by
      cases blocks <;> rfl
    simp only [yieldSlices]
    split <;> simp [prepend, ih]

theorem yield_threshold_preserves_history (a b : Nat) (history : List Bool) :
    (yieldSlices ⟨0, a, false⟩ history).flatten =
    (yieldSlices ⟨0, b, false⟩ history).flatten := by
  rw [yieldSlices_restore, yieldSlices_restore]

example : yieldSlices ⟨0, 2, false⟩ [true, false, true, true] =
    [[true, false, true], [true]] := rfl

end Fireball.Tier3
