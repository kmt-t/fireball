import Fireball.Budget.Ram.Base

/-! Stage 3 TLB selection. Cost describes compact placements, not a hit rate. -/
namespace Fireball.TlbFold
open RamBudget

abbrev Pair := Nat × Nat

def candidates : List Pair :=
  (List.range 20).flatMap fun a =>
    ((List.range 20).filter fun b => 0 < a && a < b).map fun b => (a,b)

theorem candidate_iff (a b : Nat) :
    (a,b) ∈ candidates ↔ 0 < a ∧ a < b ∧ b < 20 := by
  simp [candidates]
  omega

theorem count : candidates.length = 171 := by decide +kernel

def index (n : Nat) (p : Pair) (v : Nat) :=
  let t := v ^^^ (v >>> p.1)
  (t ^^^ (t >>> p.2)) &&& (tlbEntries n - 1)

theorem bounded (n : Nat) (p : Pair) (v : Nat) : index n p v < tlbEntries n :=
  tlb_index _ _

structure Layout where
  shm : Nat
  hal : Nat
  pass : Option Nat

def Layout.ptes (l : Layout) := 1 + l.shm + l.pass.toList.length

def Layout.fixed (l : Layout) :=
  l.pass.toList ++ (List.range l.shm).map (0xe0000 + ·)

def Layout.loans (l : Layout) := (List.range l.hal).map (0xd0000 + ·)

def Layout.bases (l : Layout) :=
  l.pass.toList ++ (if l.shm = 0 then [] else [0xe0000]) ++
    (if l.hal = 0 then [] else [0xd0000])

def conflicts (l : Layout) (p : Pair) :=
  let slots := l.fixed.map (index l.ptes p)
  (slots.length - slots.eraseDups.length,
    l.loans.countP fun v => slots.contains (index l.ptes p v))

def tie (l : Layout) (p : Pair) : Nat :=
  let bases := l.bases.map (index l.ptes p)
  2 * (bases.eraseDups.length != bases.length).toNat +
    (p.1 != (tlbEntries l.ptes).log2).toNat

def score (l : Layout) (p : Pair) : Nat :=
  let m := conflicts l p
  4 * (m.1 * (l.hal + 1) + m.2) + tie l p

/-- The first minimum in lexicographic traversal order wins ties. -/
def best (cost : Pair → Nat) : List Pair → Pair
  | [] => (18,19)
  | x :: xs =>
    let y := best cost xs
    if cost x ≤ cost y then x else y

theorem best_bound (cost : Pair → Nat) (xs : List Pair) (p : Pair) (hp : p ∈ xs) :
    cost (best cost xs) ≤ cost p := by
  induction xs with
  | nil => simp at hp
  | cons x xs ih =>
    rw [best]
    rcases List.mem_cons.mp hp with rfl | h
    · split <;> omega
    · specialize ih h
      split <;> omega

theorem best_mem (cost : Pair → Nat) (xs : List Pair) :
    best cost xs ∈ xs ∨ best cost xs = (18,19) := by
  induction xs with
  | nil => simp [best]
  | cons x xs ih =>
    rw [best]
    split
    · exact .inl List.mem_cons_self
    · exact ih.imp_left (List.mem_cons_of_mem _)

def select (l : Layout) := best (score l) candidates

theorem optimal (l : Layout) :
    select l ∈ candidates ∧ ∀ p ∈ candidates, score l (select l) ≤ score l p := by
  refine ⟨?_, best_bound (score l) candidates⟩
  rcases best_mem (score l) candidates with h | h
  · exact h
  · unfold select
    rw [h, candidate_iff]
    decide

theorem tie_bound (l : Layout) (p : Pair) : tie l p < 4 := by
  have bound (x y : Bool) : 2 * x.toNat + y.toNat < 4 := by
    cases x <;> cases y <;> decide
  exact bound _ _

/-- No improvement in the tie breakers can compensate for a worse placement. -/
theorem placement_minimum (l : Layout) (p : Pair) (hp : p ∈ candidates) :
    (conflicts l (select l)).1 < (conflicts l p).1 ∨
    ((conflicts l (select l)).1 = (conflicts l p).1 ∧
      (conflicts l (select l)).2 ≤ (conflicts l p).2) := by
  have h := (optimal l).2 p hp
  have tieP := tie_bound l p
  have loans : (conflicts l p).2 ≤ l.hal := by
    unfold conflicts
    dsimp only
    apply Nat.le_trans List.countP_le_length
    simp [Layout.loans]
  simp only [score] at h
  rcases Nat.lt_trichotomy (conflicts l (select l)).1 (conflicts l p).1 with lt | eq | gt
  · exact .inl lt
  · rw [eq] at h
    exact .inr ⟨eq, by omega⟩
  · have bad := Nat.mul_le_mul_right (l.hal + 1) (Nat.succ_le_of_lt gt)
    rw [Nat.succ_mul] at bad
    omega

def reference : Layout := ⟨4, 4, some 0xf0000⟩

set_option maxRecDepth 4096 in
set_option maxHeartbeats 2000000 in
theorem reference_choice : select reference = (3,14) := by decide +kernel

theorem reference_conflicts :
    conflicts reference (5,10) = (1,0) ∧ conflicts reference (3,14) = (0,1) := by decide

/-- An occupied slot is valid for its full tag until mapping invalidation.
    A collision is a miss, even when the slot number is identical. -/
def resolve {α : Type} (walk : Nat → Option α) (tag : Nat) (cached : α) (vpn : Nat) :=
  if tag = vpn then some cached else walk vpn

theorem resolve_exact {α : Type} (walk : Nat → Option α) (tag vpn : Nat) (cached : α)
    (live : walk tag = some cached) : resolve walk tag cached vpn = walk vpn := by
  unfold resolve
  split
  · subst vpn; exact live.symm
  · rfl

end Fireball.TlbFold
