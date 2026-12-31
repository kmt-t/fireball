import Fireball.Foundation.Commit
import Fireball.Tier2.Memory.Capacity

/-! Stage 3 capacity for one configured vSoC (TEST-CFG-17).
    The physical allocator admits allocation sizes, including a newly claimed block.
    Each mapped allocation contributes one contiguous reservation and one PTE per
    page. Device loans do not reserve SHM addresses. -/
namespace Fireball.MappingCapacity

open Tier2.AddressSpace.Stage3.Capacity

structure Plan where
  bytes : Nat
  slots : Nat
  virtual : Nat
  platform : Bool
  enough : virtualPages bytes slots ≤ virtual

structure State where
  blocks : List Nat
  hal : Nat
  pt : Nat

structure Valid (p : Plan) (s : State) : Prop where
  positive : ∀ x ∈ s.blocks, 0 < x
  pool : s.blocks.sum ≤ p.bytes
  handles : s.blocks.length ≤ p.slots
  single : s.hal ≤ 1
  static : s.pt ≤ p.platform.toNat

theorem initial (p : Plan) : Valid p ⟨[], 0, 0⟩ := by
  constructor <;> simp

/-- Only the physical pool and handle table are checked here. -/
structure Admitted (p : Plan) (s : State) (n : Nat) : Prop where
  positive : 0 < n
  pool : n + s.blocks.sum ≤ p.bytes
  handles : s.blocks.length + 1 ≤ p.slots

/-- Map covers allocation, claim and successful restoration. Revocation removes
    any one block. A refused exact-address restoration leaves the state alone. -/
inductive Step (p : Plan) : State → State → Prop where
  | map (s n) (ok : Admitted p s n) : Step p s {s with blocks := n :: s.blocks}
  | revoke (l r : List Nat) (n h t : Nat) : Step p ⟨l ++ n :: r, h, t⟩ ⟨l ++ r, h, t⟩
  | hal (s : State) (active : Bool) : Step p s {s with hal := active.toNat}
  | publish (s : State) : Step p s {s with pt := p.platform.toNat}
  | withdraw (s : State) : Step p s {s with pt := 0}
  | unchanged (s : State) : Step p s s

variable {p : Plan} {s t : State} {n : Nat}

theorem preserved (inv : Valid p s) (step : Step p s t) : Valid p t := by
  cases step with
  | map s n ok =>
    refine ⟨?_, by simpa using ok.pool, ok.handles, inv.single, inv.static⟩
    simpa using And.intro ok.positive inv.positive
  | revoke l r n h t =>
    obtain ⟨pos, pool, handles, single, static⟩ := inv
    simp only [List.mem_append, List.mem_cons, List.sum_append, List.sum_cons,
      List.length_append, List.length_cons] at pos pool handles
    refine ⟨?_, ?_, ?_, single, static⟩
    · intro x hx
      apply pos
      simp only [List.mem_append] at hx ⊢
      exact hx.imp_right Or.inr
    · simp only [List.sum_append]; omega
    · simp only [List.length_append]; omega
  | hal s active => exact {inv with single := by cases active <;> simp}
  | publish => exact {inv with static := Nat.le_refl _}
  | withdraw => exact {inv with static := Nat.zero_le _}
  | unchanged => exact inv

theorem table_after_step (inv : Valid p s) (step : Step p s t) :
    t.hal + (t.blocks.map pages).sum + t.pt ≤ ptes p.bytes p.slots p.platform.toNat := by
  have h := preserved inv step
  exact table_fits _ _ _ _ _ _ h.positive h.pool h.handles h.single h.static

/-- For a fresh placement the bitmap's free runs and mapped blocks partition
    the window. The resulting gap need not be the sender's former address. -/
theorem map_ready (inv : Valid p s) (ok : Admitted p s n) (gaps : List Nat)
    (runs : gaps.length ≤ s.blocks.length + 1)
    (partition : (s.blocks.map pages).sum + gaps.sum = p.virtual) :
    (∃ g ∈ gaps, pages n ≤ g) ∧
    Commit.Pages.ready p.virtual (ptes p.bytes p.slots p.platform.toNat - s.hal - s.pt)
      (pages n) ⟨(s.blocks.map pages).sum, (s.blocks.map pages).sum⟩ := by
  have next := preserved inv (.map s n ok)
  have table := table_after_step inv (.map s n ok)
  have window := shm_bound _ _ _ next.positive next.pool next.handles
  have room := p.enough
  refine ⟨contiguous _ _ _ _ _ next.positive ok.pool ok.handles runs (partition ▸ room), ?_⟩
  have nonempty : 0 < pages n := by have := ok.positive; unfold pages; omega
  simp only [List.map_cons, List.sum_cons] at window table
  unfold virtualPages at room
  simp only [Commit.Pages.ready, Commit.Pages.valid, true_and]
  omega

end Fireball.MappingCapacity
