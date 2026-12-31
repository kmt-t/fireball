import Fireball.PerformanceBudget
import Fireball.Tier3

/-! Work from a BasicBlock decision to the next return to Tier 2.
The prices are nonnegative upper bounds in one common unit. They include
backend-specific work, not measured processor timings. -/
namespace Fireball.PerformanceBudget.Jit

open Fireball.Tier3

/-- Remaining Loader spans. Each outer step consumes code, and each
    annotation run advances the inner cursor. A rejection can stop early. -/
inductive Scan : Nat → Nat → Nat → Nat → Prop
  | stop {n a} : Scan n a 0 0
  | step {n a i j width bytes touched} (positive : 0 < width) (fits : touched ≤ bytes)
      (rest : Scan n a i j) : Scan (width + n) (bytes + a) (i + 1) (touched + j)

theorem scan_bound {n a i j} (walk : Scan n a i j) : i ≤ n ∧ j ≤ a := by
  induction walk with
  | stop => omega
  | step _ _ _ ih => omega

def scans (variants block loop : Nat) :=
  (2 + variants) * block + (1 + variants) * loop

/-- Preflight and each emission walk the candidate at most once. Only
    the straight candidate needs a separate planning pass. -/
theorem scan_composition {b l plan pre loopPre emit loopEmit v : Nat}
    (p : plan ≤ b) (q : pre ≤ b) (r : loopPre ≤ l)
    (e : emit ≤ v * b) (f : loopEmit ≤ v * l) :
    plan + pre + emit + loopPre + loopEmit ≤ scans v b l := by
  simp only [scans, Nat.add_mul, Nat.one_mul, Nat.two_mul]
  omega

/-- Deleting one slot leaves one fewer element available to move. -/
def moves (slots : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => moves slots n + (slots - (n + 1))

theorem moves_closed (s n : Nat) (ok : n ≤ s) :
    moves s n = n * (2 * s - n - 1) / 2 := by
  have twice : 2 * moves s n + n * (n + 1) = n * (2 * s) := by
    induction n with
    | zero => simp [moves]
    | succ n ih =>
      specialize ih (by omega)
      simp only [moves, Nat.add_mul, Nat.mul_add, Nat.one_mul, Nat.mul_one] at *
      omega
  rw [Nat.mul_sub, Nat.mul_sub, Nat.mul_one]
  rw [Nat.mul_add, Nat.mul_one] at twice
  omega

/-- The j-th deletion can move any suffix of the remaining sorted index. -/
theorem suffix_moves (s n : Nat) (shift : Nat → Nat)
    (fits : ∀ j < n, shift j ≤ s - (j + 1)) :
    ((List.range n).map shift).sum ≤ moves s n := by
  induction n with
  | zero => simp [moves]
  | succ n ih =>
    rw [List.range_succ, List.map_append, List.sum_append, moves]
    exact Nat.add_le_add (ih (fun j h => fits j (by omega))) (fits n (by omega))

/-- Each victim removes at most two external edges. The inbound list
    of the retiring bank has already been drained separately. -/
theorem outbound_probes (victims exits probes n h : Nat)
    (v : victims ≤ n) (e : exits ≤ 2 * victims) (p : probes ≤ exits * h) :
    probes ≤ 2 * n * h :=
  Nat.le_trans p (Nat.mul_le_mul_right _ (by omega))

/-- Rank counts the current and higher-PC resident heads. A chain
    strictly lowers it. A repeated internal segment consumes a backedge
    that did not yield. A yielding edge terminates in the current segment. -/
inductive Run : Nat → BackedgeState → Nat → Nat → Prop
  | stop {r s} : Run (r + 1) s 1 1
  | chain {r r' s entries segments} (forward : r' < r)
      (rest : Run r' s entries segments) : Run r s (entries + 1) (segments + 1)
  | repeatBody {r s entries segments} (resume : (stepBackedge s true).yielded = false)
      (rest : Run r (stepBackedge s true) entries segments) :
      Run r s entries (segments + 1)

theorem run_bound {r s entries segments} (path : Run r s entries segments)
    (ok : s.valid) :
    entries ≤ r ∧ segments ≤ r + (s.threshold - s.count - 1) := by
  induction path with
  | stop => omega
  | chain forward _ ih => specialize ih ok; omega
  | @repeatBody r s entries segments resume _ ih =>
    specialize ih (backedge_step_valid s true ok).1
    have lt : s.count + 1 < s.threshold := by
      by_cases h : s.count + 1 ≥ s.threshold
      · simp [stepBackedge, h] at resume
      · omega
    simp [stepBackedge, Nat.not_le_of_gt lt] at ih
    omega

theorem execution_work {r s entries segments} (path : Run r s entries segments)
    (ok : s.valid) (slots k records ops calls : Nat) (capacity : r ≤ slots)
    (opLimit : ops ≤ segments * k) (apiLimit : calls ≤ segments * records) :
    entries ≤ slots ∧ ops ≤ (slots + (s.threshold - s.count - 1)) * k ∧
    calls ≤ (slots + (s.threshold - s.count - 1)) * records := by
  obtain ⟨heads, visits⟩ := run_bound path ok
  exact ⟨by omega, Nat.le_trans opLimit (Nat.mul_le_mul_right _ (by omega)),
    Nat.le_trans apiLimit (Nat.mul_le_mul_right _ (by omega))⟩

/-- Work vectors may be priced independently, including output, fixups,
    API calls and host compilation. Each pair is a count and its unit cap. -/
def charge (counts prices : α → Nat) (keys : List α) : Nat :=
  (keys.map fun k => counts k * prices k).sum

theorem charge_mono {actual bound : α → Nat} (prices : α → Nat)
    (covered : ∀ k, actual k ≤ bound k) (keys : List α) :
    charge actual prices keys ≤ charge bound prices keys := by
  induction keys with
  | nil => exact Nat.le_refl _
  | cons x xs ih =>
    exact Nat.add_le_add (Nat.mul_le_mul_right (prices x) (covered x)) ih

inductive Path where
  | observe | failed | resident | promoted

def cost (d c m e : Nat) : Path → Nat
  | .observe => d
  | .failed => d + c
  | .resident => d + e
  | .promoted => d + c + m + e

theorem decision_bound (path : Path) {d c m e D C M E : Nat}
    (dispatch : d ≤ D) (compile : c ≤ C) (cache : m ≤ M) (run : e ≤ E) :
    cost d c m e path ≤ cost D C M E path ∧
    cost D C M E path ≤ cost D C M E .promoted := by
  cases path <;> simp only [cost] <;> omega

theorem compile_target (d c m e budget : Nat) :
    cost d c m e .promoted < budget ↔
    d + m + e < budget ∧ c ≤ budget - (d + m + e) - 1 := by
  rw [← remaining_iff]
  simp only [cost]
  omega

/-- A local target for compilation suffices for every decision path.
    The three key lists enumerate disjoint components of the observation. -/
theorem priced_decision (path : Path) (actual bound prices : α → Nat)
    (compiler cache run : List α) (covered : ∀ k, actual k ≤ bound k)
    (d D budget : Nat) (dispatch : d ≤ D)
    (room : D + charge bound prices cache + charge bound prices run < budget)
    (target : charge bound prices compiler ≤
      budget - (D + charge bound prices cache + charge bound prices run) - 1) :
    cost d (charge actual prices compiler) (charge actual prices cache)
      (charge actual prices run) path < budget := by
  obtain ⟨localBound, worst⟩ := decision_bound path dispatch
    (charge_mono prices covered compiler) (charge_mono prices covered cache)
    (charge_mono prices covered run)
  exact Nat.lt_of_le_of_lt (Nat.le_trans localBound worst)
    ((compile_target _ _ _ _ _).mpr ⟨room, target⟩)

example : moves 72 24 = 1428 ∧ 2 * 24 * 32 = 1536 ∧ 72 + (64 - 0 - 1) = 135 := by decide

end Fireball.PerformanceBudget.Jit
