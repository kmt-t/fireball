namespace Fireball.Tier3

/-! ### 1. Per-block JIT reference field (jit_abi.md) -/
namespace BlockRef

def fits (slots threshold d : Nat) : Prop :=
  0 < threshold ∧ slots + threshold ≤ d

inductive State (slots threshold : Nat) where
  | resident (slot : Fin slots)
  | counting (remainingMinusOne : Fin threshold)
  | disabled

variable {s t d : Nat}

def encode (d : Nat) : State s t → Nat
  | .resident slot => slot.val
  | .counting n => s + n.val
  | .disabled => d

theorem fits_field (h : fits s t d) (x : State s t) : encode d x < d + 2 := by
  unfold fits at h
  cases x <;> simp [encode] <;> omega

theorem distinct (h : fits s t d) (x y : State s t) (eq : encode d x = encode d y) : x = y := by
  unfold fits at h
  cases x <;> cases y <;> simp [encode, Fin.ext_iff] at eq ⊢ <;> omega

def initial (slots threshold : Nat) := slots + threshold - 1

theorem representable (positive : 0 < t) :
    initial s t < d ↔ fits s t d := by unfold initial fits; omega

/-- The compiler returns a resident slot or fails synchronously. -/
def publish (d : Nat) (result : Option (Fin s)) : Nat :=
  match result with
  | some slot => slot.val
  | none => d

def visit (d : Nat) (result : Option (Fin s)) (ref : Nat) : Nat :=
  if ref < s ∨ d ≤ ref then ref else if ref = s then publish d result else ref - 1

def visits (d : Nat) (result : Option (Fin s)) (start : Nat) : Nat → Nat
  | 0 => start
  | n + 1 => visit d result (visits d result start n)

variable (result : Option (Fin s))

theorem before_threshold (h : fits s t d) (n : Nat) (lt : n < t) :
    visits d result (initial s t) n = s + t - 1 - n := by
  unfold fits at h
  induction n with
  | zero => simp [visits, initial]
  | succ n ih =>
    rw [visits, ih (by omega)]
    unfold visit
    split <;> first | omega | split <;> omega

theorem at_threshold (h : fits s t d) : visits d result (initial s t) t = publish d result := by
  have pos := h.1
  have cap := h.2
  obtain ⟨n, rfl⟩ := Nat.exists_eq_succ_of_ne_zero (Nat.ne_of_gt pos)
  rw [visits, before_threshold result h n (by omega)]
  unfold visit
  split <;> first | omega | split <;> omega

theorem failure_stays_disabled : visit d result d = d := by simp [visit]
theorem resident_stable (slot : Fin s) : visit d result slot.val = slot.val := by
  simp [visit, slot.isLt]

theorem no_retry (next : Option (Fin s)) :
    visit d next (publish d result) = publish d result := by
  cases result with
  | some slot => exact resident_stable next slot
  | none => exact failure_stays_disabled next

/-- Capacity is checked once at the threshold. Even a later visit with a
    different slot available cannot promote a rejected block. -/
theorem placement_rejected (h : fits s t d) (slot : Fin s) (bound cap : Nat)
    (reject : cap < bound) (next : Option (Fin s)) :
    let decision := if bound ≤ cap then some slot else none
    let ref := visits d decision (initial s t) t
    ref = d ∧ visit d next ref = d := by
  simp [Nat.not_le.mpr reject, at_threshold _ h, publish, failure_stays_disabled]

/-- Only the selected BasicBlock is written, including on eviction. -/
def write (refs : Nat → Nat) (block value i : Nat) :=
  if i = block then value else refs i

theorem independent (refs : Nat → Nat) (block other value : Nat) (ne : other ≠ block) :
    write refs block value other = refs other := by simp [write, ne]

end BlockRef

end Fireball.Tier3
