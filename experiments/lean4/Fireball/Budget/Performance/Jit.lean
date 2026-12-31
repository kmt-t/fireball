import Fireball.Budget.Performance.Base
import Fireball.Tier3.Plugins.Jit.Yield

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

/-- A successful swap deletion examines at most the current count. Between
    deletions in the same bank there are no insertions during retirement. -/
inductive Drain : Nat → Nat → Nat → Prop
  | stop (size : Nat) : Drain size 0 0
  | erase {size deleted probes cost} (hit : cost ≤ size + 1)
      (rest : Drain size deleted probes) : Drain (size + 1) (deleted + 1) (cost + probes)

def triangle : Nat → Nat
  | 0 => 0
  | n + 1 => n + 1 + triangle n

theorem twice_triangle (m : Nat) : 2 * triangle m = m * (m + 1) := by
  induction m with
  | zero => rfl
  | succ m ih =>
    rw [triangle, Nat.mul_add, ih, Nat.succ_mul m, Nat.mul_succ m (m + 1)]
    omega

/-- Charge a flat base per deletion and a decreasing excess over that base.
    This also covers unequal numbers of deletions in the two surviving banks. -/
theorem drain_bound {size deleted probes : Nat} (path : Drain size deleted probes)
    (base m : Nat) (cap : size ≤ base + m) :
    deleted ≤ size ∧ probes ≤ deleted * base + triangle m := by
  induction path generalizing m with
  | stop => simp
  | @erase size deleted probes cost hit rest ih =>
    rw [Nat.succ_mul]
    cases m with
    | zero => specialize ih 0 (by omega); omega
    | succ m =>
      specialize ih m (by omega)
      rw [triangle]
      omega

def probeLimit (n h : Nat) :=
  let m := min n h
  m * (2 * h - m + 1)

theorem outbound_probes {a b x y p q victims n h : Nat}
    (left : Drain a x p) (right : Drain b y q)
    (ha : a ≤ h) (hb : b ≤ h) (v : victims ≤ n) (e : x + y ≤ 2 * victims) :
    x + y ≤ 2 * min n h ∧ p + q ≤ probeLimit n h := by
  let m := min n h
  obtain ⟨xa, lp⟩ := drain_bound left (h - m) m (by omega)
  obtain ⟨yb, rq⟩ := drain_bound right (h - m) m (by omega)
  have total : x + y ≤ 2 * m := by omega
  have flat := Nat.mul_le_mul_right (h - m) total
  rw [Nat.add_mul, Nat.mul_assoc, Nat.mul_left_comm] at flat
  have split : 2 * h - m + 1 = 2 * (h - m) + (m + 1) := by omega
  refine ⟨total, ?_⟩
  change p + q ≤ m * (2 * h - m + 1)
  rw [split, Nat.mul_add, ← twice_triangle]
  omega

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

example : probeLimit 4 8 = 52 ∧ probeLimit 24 32 = 984 ∧ probeLimit 4096 32 = 1056 ∧ 72 + (64 - 0 - 1) = 135 := by decide

end Fireball.PerformanceBudget.Jit
