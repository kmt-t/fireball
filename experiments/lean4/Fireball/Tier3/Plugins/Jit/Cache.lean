namespace Fireball.Tier3

/-! ### 2. 3-bank cache roles, Oldest execute-only, and dangling-chain elimination -/

namespace Inbound

abbrev Key (half : Nat) := Fin half × Bool

variable {half : Nat}

def pack (k : Key half) : Fin (2 * half) :=
  ⟨k.1.val + (if k.2 then half else 0), by split <;> omega⟩

def unpack (b : Fin (2 * half)) : Key half :=
  (⟨if b.val < half then b.val else b.val - half, by split <;> omega⟩, decide (half ≤ b.val))

theorem roundtrip (k : Key half) : unpack (pack k) = k := by
  rcases k with ⟨s, a⟩
  cases a <;> apply Prod.ext <;> simp [pack, unpack, Fin.ext_iff, s.isLt] <;> omega

/-- Number of bytes to encode a cardinality, subject to the u16 ceiling. -/
def width (states : Nat) := if states ≤ 256 then 1 else 2
def capacity (states : Nat) := if width states = 1 then 256 else 65536

theorem minimal (n : Nat) (h : n ≤ 65536) :
    n ≤ capacity n ∧ (width n = 2 ↔ 256 < n) := by
  unfold capacity width
  split <;> simp <;> omega

def bytes (banks slots limit : Nat) :=
  banks * (width (limit + 1) + limit * width (2 * slots))

/-- The occupied prefix models one destination bank, shared by both exits. -/
def register (limit : Nat) (xs : List (Key half)) (k : Key half) : Option (List (Key half)) :=
  if k ∈ xs then some xs
  else if xs.length < limit then some (xs ++ [k]) else none

theorem register_valid {limit : Nat} {xs ys : List (Key half)} {k : Key half}
    (small : limit < 65536) (bounded : xs.length ≤ limit) (unique : xs.Nodup)
    (ok : register limit xs k = some ys) :
    ys.Nodup ∧ ys.length ≤ limit ∧ ys.length < capacity (limit + 1) ∧ k ∈ ys := by
  have room := (minimal (limit + 1) (by omega)).1
  unfold register at ok
  split at ok
  · cases ok
    exact ⟨unique, bounded, by omega, by assumption⟩
  · rename_i fresh
    split at ok
    · cases ok
      simp [List.nodup_append, unique, fresh] <;> grind
    · contradiction

theorem full_rejects {limit : Nat} {xs : List (Key half)} {k : Key half}
    (full : xs.length = limit) (fresh : k ∉ xs) :
    register limit xs k = none := by simp [register, fresh, full]

/-- Removing a non-final key fills its hole with the last key. The remaining
    keys are a permutation of the prefix with just the removed key deleted. -/
theorem swap_delete (left mid : List (Key half)) (last : Key half) :
    (left ++ last :: mid).Perm (left ++ mid ++ [last]) := by
  rw [List.append_assoc]
  exact List.Perm.append_left left (List.perm_append_comm (l₁ := [last]) (l₂ := mid))

/-- At retirement the destination bank is cleared wholesale. In other banks
    only exits whose source was retired are removed. Order is immaterial. -/
def retire (dead dst : Nat) (owner : Fin half → Nat) (xs : List (Key half)) : List (Key half) :=
  if dst = dead then [] else xs.filter (fun k => owner k.1 != dead)

theorem retire_exact (dead dst : Nat) (owner : Fin half → Nat) (xs : List (Key half)) (k : Key half) :
    k ∈ retire dead dst owner xs ↔ k ∈ xs ∧ owner k.1 ≠ dead ∧ dst ≠ dead := by
  by_cases h : dst = dead <;> simp [retire, h]

/-- Forward links and the reverse table agree even when both endpoints retire. -/
def surviving (dead : Nat) (owner : Fin half → Nat) (target : Key half → Option Nat)
    (k : Key half) : Option Nat :=
  if owner k.1 = dead ∨ target k = some dead then none else target k

theorem retire_consistent (dead dst : Nat) (owner : Fin half → Nat)
    (target : Key half → Option Nat) (xs : List (Key half))
    (consistent : ∀ k, k ∈ xs ↔ target k = some dst) (k : Key half) :
    k ∈ retire dead dst owner xs ↔ surviving dead owner target k = some dst := by
  rw [retire_exact, consistent]
  unfold surviving
  split <;> grind

end Inbound

inductive BankRole where
  | active | warm | oldest
deriving DecidableEq, Repr

structure TraceEntry where
  slotId     : Nat
  role       : BankRole
  targetSlot : Option Nat
deriving DecidableEq, Repr

/-- New chain link is forbidden when destination resides in `oldest` (`{JIT_OldestExecuteOnly}`). -/
def canLinkTarget (dstRole : BankRole) : Bool :=
  dstRole != .oldest

theorem new_chains_never_target_oldest (dstRole : BankRole)
    (h : canLinkTarget dstRole = true) : dstRole ≠ .oldest := by
  intro hOld
  simp [canLinkTarget, hOld] at h

/-- Eviction filter drops `oldest` entries and unlinks every inbound edge targeting a dropped slot. -/
def rotateRole : BankRole → BankRole
  | .active => .warm
  | .warm   => .oldest
  | .oldest => .active

def survivingSlots (entries : List TraceEntry) : List Nat :=
  (entries.filter (fun e => e.role != .oldest)).map (·.slotId)

def unlinkAndRotate (entries : List TraceEntry) : List TraceEntry :=
  let keptIds := survivingSlots entries
  (entries.filter (fun e => e.role != .oldest)).map fun e =>
    let tgt := match e.targetSlot with
      | some t => if t ∈ keptIds then some t else none
      | none   => none
    { e with role := rotateRole e.role, targetSlot := tgt }

/-- After rotation & eviction, no surviving trace holds a dangling chain link. -/
theorem no_dangling_chain_after_rotate (entries : List TraceEntry) :
    ∀ e ∈ unlinkAndRotate entries, ∀ t,
      e.targetSlot = some t → t ∈ (unlinkAndRotate entries).map (·.slotId) := by
  intro e he t hTgt
  unfold unlinkAndRotate at he ⊢
  simp only [List.mem_map] at he ⊢
  rcases he with ⟨orig, hOrigMem, rfl⟩
  cases hOT : orig.targetSlot with
  | none => simp [hOT] at hTgt
  | some target =>
      simp only [hOT] at hTgt
      split at hTgt
      · case isTrue hIn =>
        cases hTgt
        unfold survivingSlots at hIn
        simp only [List.mem_map] at hIn
        rcases hIn with ⟨dst, hDstMem, rfl⟩
        exact ⟨_, ⟨dst, hDstMem, rfl⟩, rfl⟩
      · case isFalse => cases hTgt

namespace BankCapacity

/-- Logical output of the three cursors. Pairs retain the slot identity even
    for equal PCs. No materialized output list is required at runtime. -/
abbrev Item := Nat × Nat
def byPc (x y : Item) := decide (x.1 ≤ y.1)
def visitOrder (a w o : List Item) := List.merge (List.merge a w byPc) o byPc

theorem visit_order (a w o : List Item) (ha : a.Pairwise (fun x y => byPc x y = true))
    (hw : w.Pairwise (fun x y => byPc x y = true)) (ho : o.Pairwise (fun x y => byPc x y = true)) :
    (visitOrder a w o).Pairwise (fun x y => byPc x y = true) ∧
    (visitOrder a w o).Perm (a ++ w ++ o) ∧
    (visitOrder a w o).length = a.length + w.length + o.length := by
  have trans : ∀ x y z, byPc x y → byPc y z → byPc x z := by
    simp only [byPc, decide_eq_true_eq]
    exact fun _ _ _ => Nat.le_trans
  have total : ∀ x y, (byPc x y || byPc y x) = true := by
    simp [byPc, Nat.le_total]
  unfold visitOrder
  refine ⟨List.pairwise_merge trans total _ _ (List.pairwise_merge trans total _ _ ha hw) ho,
    (List.merge_perm_append byPc).trans (List.Perm.append_right o (List.merge_perm_append byPc)), ?_⟩
  simp

structure Usage where
  bytes : Nat
  count : Nat

def valid (b : Usage) (size slots : Nat) : Prop :=
  b.bytes ≤ size ∧ b.count ≤ slots

/-- The returned usage is for Active after optional rotation into an empty bank. -/
def place (b : Usage) (size slots n : Nat) : Option Usage :=
  if n > size then none
  else if b.count < slots ∧ n ≤ size - b.bytes then some ⟨b.bytes + n, b.count + 1⟩
  else some ⟨n, 1⟩

theorem place_valid (b : Usage) (size slots n : Nat) (ok : valid b size slots)
    (positive : 0 < slots) :
    (n > size ∧ place b size slots n = none) ∨
    ∃ next, place b size slots n = some next ∧ valid next size slots := by
  unfold place
  split
  · exact Or.inl ⟨by assumption, rfl⟩
  · right
    unfold valid at ok
    split <;> refine ⟨_, rfl, ?_⟩ <;> simp only [valid] <;> omega

theorem totals (banks : List Usage) (size slots : Nat)
    (ok : ∀ b ∈ banks, valid b size slots) :
    (banks.map Usage.bytes).sum ≤ banks.length * size ∧
    (banks.map Usage.count).sum ≤ banks.length * slots := by
  induction banks with
  | nil => simp
  | cons b bs ih =>
    have head := ok b (by simp)
    have tail := ih (fun x hx => ok x (by simp [hx]))
    unfold valid at head
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    omega

/-- A saturated table guarantees rotation and an Oldest victim for the preview. -/
theorem saturated (active warm oldest : Usage) (size slots : Nat)
    (ha : valid active size slots) (hw : valid warm size slots)
    (ho : valid oldest size slots) (positive : 0 < slots)
    (full : active.count + warm.count + oldest.count = 3 * slots) :
    active.count = slots ∧ warm.count = slots ∧ oldest.count = slots ∧ 0 < oldest.count := by
  unfold valid at ha hw ho
  omega

end BankCapacity

/-- Local descriptor array of one bank, before the rotation policy is applied. -/
structure DescriptorPool where
  cap     : Nat
  entries : List TraceEntry
  inv     : entries.length ≤ cap

def DescriptorPool.insert (p : DescriptorPool) (e : TraceEntry) : Option (Nat × DescriptorPool) :=
  if h : p.entries.length + 1 ≤ p.cap then
    let idx := p.entries.length
    let next : List TraceEntry := p.entries ++ [{ e with slotId := idx }]
    have hLen : next.length ≤ p.cap := by
      simp [next, List.length_append]
      exact h
    some (idx, { p with entries := next, inv := hLen })
  else
    none

/-- Every slot index assigned by `DescriptorPool.insert` is strictly inside the new pool and cap. -/
theorem descriptor_insert_slot_in_bounds (p p' : DescriptorPool) (e : TraceEntry) (slot : Nat)
    (h : p.insert e = some (slot, p')) :
    slot < p'.entries.length ∧ p'.entries.length ≤ p.cap := by
  unfold DescriptorPool.insert at h
  split at h
  · case isTrue hFit =>
    cases h
    simp [List.length_append]
    exact hFit
  · case isFalse => cases h

/-- A full descriptor pool rejects insertion instead of overflowing. -/
theorem descriptor_insert_full_rejects (p : DescriptorPool) (e : TraceEntry)
    (hFull : p.entries.length = p.cap) :
    p.insert e = none := by
  unfold DescriptorPool.insert
  have : ¬(p.entries.length + 1 ≤ p.cap) := by omega
  simp [this]

end Fireball.Tier3
