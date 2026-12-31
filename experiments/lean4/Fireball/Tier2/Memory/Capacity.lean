namespace Fireball.Tier2.AddressSpace.Stage3

/- One reservation per positive-size block, including a candidate allocation.
   Alignment overhead can only reduce the set of physically feasible lists. -/
namespace Capacity

def pages (bytes : Nat) := (bytes + 4095) / 4096
def shm (bytes slots : Nat) :=
  let k := min bytes slots
  if k = 0 then 0 else k + (bytes - k) / 4096
def ptes (bytes slots passthrough : Nat) := 1 + shm bytes slots + passthrough
def virtualPages (bytes slots : Nat) :=
  shm bytes slots + (min bytes slots - 1) * (pages bytes - 1)

private theorem rounding (xs : List Nat) (positive : ∀ x ∈ xs, 0 < x) :
    xs.length ≤ xs.sum ∧ (xs.map pages).sum * 4096 ≤ xs.sum + xs.length * 4095 := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    have hx := positive x (by simp)
    have tail := ih (by intro y hy; exact positive y (by simp [hy]))
    have head : pages x * 4096 ≤ x + 4095 := by unfold pages; omega
    simp only [List.length_cons, List.sum_cons, List.map_cons]
    omega

theorem shm_bound (xs : List Nat) (bytes slots : Nat) (pos : ∀ x ∈ xs, 0 < x)
    (pool : xs.sum ≤ bytes) (handles : xs.length ≤ slots) :
    (xs.map pages).sum ≤ shm bytes slots := by
  have h := rounding xs pos
  simp only [shm]
  split
  · have zero : xs.length = 0 := by omega
    simp [List.eq_nil_of_length_eq_zero zero]
  · omega

theorem table_fits (xs : List Nat) (bytes slots hal pt configured : Nat)
    (pos : ∀ x ∈ xs, 0 < x) (pool : xs.sum ≤ bytes) (handles : xs.length ≤ slots)
    (single : hal ≤ 1) (static : pt ≤ configured) :
    hal + (xs.map pages).sum + pt ≤ ptes bytes slots configured := by
  have h := shm_bound xs bytes slots pos pool handles
  unfold ptes
  omega

private theorem small_gaps (gaps : List Nat) (n : Nat) (small : ∀ g ∈ gaps, g < n) :
    gaps.sum ≤ gaps.length * (n - 1) := by
  induction gaps with
  | nil => simp
  | cons g gs ih =>
    have hg := small g (by simp)
    have tail := ih (by intro x hx; exact small x (by simp [hx]))
    simp only [List.sum_cons, List.length_cons, Nat.succ_mul]
    omega

/-- Each occupied block is a contiguous run. Include empty edge gaps if desired.
    A request can be placed without relocating any live block. -/
theorem contiguous (xs gaps : List Nat) (bytes slots request : Nat)
    (pos : ∀ x ∈ request :: xs, 0 < x)
    (pool : request + xs.sum ≤ bytes) (handles : xs.length + 1 ≤ slots)
    (runs : gaps.length ≤ xs.length + 1)
    (room : virtualPages bytes slots ≤ (xs.map pages).sum + gaps.sum) :
    ∃ g ∈ gaps, pages request ≤ g := by
  have h := shm_bound (request :: xs) bytes slots pos (by simpa using pool) handles
  have count := (rounding (request :: xs) pos).1
  simp only [List.length_cons, List.sum_cons, List.map_cons] at count h
  have req := pos request (by simp)
  have step : pages request ≤ pages bytes := by unfold pages; omega
  have extra := Nat.mul_le_mul (show xs.length ≤ min bytes slots - 1 by omega)
    (show pages request - 1 ≤ pages bytes - 1 by omega)
  apply Classical.byContradiction
  intro missing
  have small := small_gaps gaps (pages request) (by
    intro g hg
    exact Nat.lt_of_not_ge (fun ge => missing ⟨g, hg, ge⟩))
  have lim := Nat.mul_le_mul_right (pages request - 1) runs
  rw [Nat.succ_mul] at lim
  unfold virtualPages at room
  have nonempty : 0 < pages request := by unfold pages; omega
  omega

end Capacity

end Fireball.Tier2.AddressSpace.Stage3
