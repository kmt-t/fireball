namespace Fireball.Tier3

namespace TraceResources

/-- Peak stack height is governed separately by TraceAnalysis. These four
    resources are additive over the selected lowering, including both arms. -/
structure Cost where
  ops : Nat
  bytes : Nat
  reloc : Nat
  pool : Nat
  deriving DecidableEq

def zero : Cost := ⟨0, 0, 0, 0⟩

def add (x y : Cost) : Cost :=
  ⟨x.ops + y.ops, x.bytes + y.bytes, x.reloc + y.reloc, x.pool + y.pool⟩

def within (x y : Cost) : Prop :=
  x.ops ≤ y.ops ∧ x.bytes ≤ y.bytes ∧ x.reloc ≤ y.reloc ∧ x.pool ≤ y.pool

def total (cost : α → Cost) : List α → Cost
  | [] => zero
  | op :: rest => add (cost op) (total cost rest)

theorem regroup (cost : α → Cost) (xs ys : List α) :
    total cost (xs ++ ys) = add (total cost xs) (total cost ys) := by
  induction xs with
  | nil => simp [total, add, zero]
  | cons x xs ih => simp [total, ih, add, Nat.add_assoc]

theorem add_mono {a b c d : Cost} (ab : within a b) (cd : within c d) :
    within (add a c) (add b d) := by
  unfold within at *
  simp only [add]
  omega

/-- A backend must establish its own per-variant bound, including implicit
    operations, patch lengths and auxiliary records. -/
theorem sum_bound (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (ops : List α) : within (total actual ops) (total bound ops) := by
  induction ops with
  | nil => simp [within, total, zero]
  | cons x xs ih => exact add_mono (law x) ih

structure Limits where
  ops : Nat
  combined : Nat
  reloc : Nat
  pool : Nat

def fits (c : Cost) (l : Limits) : Prop :=
  c.ops ≤ l.ops ∧ c.bytes + c.pool ≤ l.combined ∧ c.reloc ≤ l.reloc ∧ c.pool ≤ l.pool

/-- Non-negative costs let us reserve fixed overhead before the first
    operation. Every accepted prefix fits, including the final one. -/
theorem prefix_fits (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (fixed : Cost) (xs ys : List α) (l : Limits)
    (accepted : fits (add fixed (total bound (xs ++ ys))) l) :
    fits (add fixed (total actual xs)) l := by
  rw [regroup] at accepted
  have h := sum_bound actual bound law xs
  unfold within at h
  simp only [fits, add] at accepted ⊢
  omega

/-- Check remaining space before adding in a bounded accumulator. -/
theorem remaining (used inc cap : Nat) (ok : used ≤ cap) :
    inc ≤ cap - used ↔ used + inc ≤ cap := by omega

/-- Envelope, boundary metadata and padding are disjoint from the body and pool. -/
def placement (c : Cost) (header boundary padding : Nat) : Nat :=
  header + c.bytes + c.pool + boundary + padding

theorem placement_bound (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (fixed : Cost) (xs : List α) (header boundary padding cap : Nat)
    (ok : placement (add fixed (total bound xs)) header boundary padding ≤ cap) :
    placement (add fixed (total actual xs)) header boundary padding ≤ cap := by
  have h := sum_bound actual bound law xs
  unfold within at h
  simp only [placement, add] at ok ⊢
  omega

/-- Native admission uses a common bound over the configured slot domain. -/
theorem all_slots_fit {s : Nat} (actual : Fin s → α → Cost) (bound : α → Cost)
    (law : ∀ slot op, within (actual slot op) (bound op))
    (fixed : Cost) (xs : List α) (header boundary padding cap : Nat)
    (ok : placement (add fixed (total bound xs)) header boundary padding ≤ cap)
    (slot : Fin s) :
    placement (add fixed (total (actual slot) xs)) header boundary padding ≤ cap :=
  placement_bound (actual slot) bound (law slot) fixed xs header boundary padding cap ok

/-- Nonnegative signed immediates, including packed Runtime API records. -/
def signedWidth (x : Nat) :=
  if x < 64 then 1 else if x < 8192 then 2 else if x < 1048576 then 3 else
  if x < 134217728 then 4 else 5

theorem packed_slot (slot record : Nat) (hs : slot < 32768) (hr : record < 256) :
    let x := 256 * slot + record
    x / 256 = slot ∧ x % 256 = record ∧ signedWidth x ≤ 4 := by
  simp only [signedWidth]
  repeat' first | omega | split

def lengthWidth (x : Nat) :=
  if x < 128 then 1 else if x < 16384 then 2 else
  if x < 2097152 then 3 else if x < 268435456 then 4 else 5

private theorem signed_mono {x y : Nat} (h : x ≤ y) : signedWidth x ≤ signedWidth y := by
  unfold signedWidth
  repeat' first | omega | split

private theorem length_mono {x y : Nat} (h : x ≤ y) : lengthWidth x ≤ lengthWidth y := by
  unfold lengthWidth
  repeat' first | omega | split

def packedBytes (slot : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => packedBytes slot n + signedWidth (256 * slot + n)

def slotBytes (slot records exits : Nat) :=
  (records + exits) * signedWidth slot + packedBytes slot records

def sectionBytes (fn : Nat) :=
  let payload := 1 + lengthWidth fn + fn
  1 + lengthWidth payload + payload

private theorem slot_mono {x y : Nat} (h : x ≤ y) (records exits : Nat) :
    slotBytes x records exits ≤ slotBytes y records exits := by
  apply Nat.add_le_add (Nat.mul_le_mul_left _ (signed_mono h))
  induction records with
  | zero => exact Nat.le_refl _
  | succ n ih =>
    simp only [packedBytes]
    exact Nat.add_le_add ih (signed_mono (by omega))

/-- The outer bytes include the API pool and exclude the entire code section.
    The fixed function bytes exclude only slot-dependent immediates. -/
def wasmPlacement (outer fixed records exits slot : Nat) :=
  outer + sectionBytes (fixed + slotBytes slot records exits)

theorem wasm_max_slot {s : Nat} (slot : Fin s) (outer fixed records exits : Nat) :
    wasmPlacement outer fixed records exits slot.val ≤
      wasmPlacement outer fixed records exits (s - 1) := by
  have f := Nat.add_le_add_left (slot_mono (x := slot.val) (y := s - 1)
    (by omega) records exits) fixed
  have p := Nat.add_le_add (Nat.add_le_add_left (length_mono f) 1) f
  exact Nat.add_le_add_left (Nat.add_le_add (Nat.add_le_add_left (length_mono p) 1) p) outer

theorem wasm_admission {s : Nat} (positive : 0 < s) (outer fixed records exits cap : Nat) :
    wasmPlacement outer fixed records exits (s - 1) ≤ cap ↔
      ∀ slot : Fin s, wasmPlacement outer fixed records exits slot.val ≤ cap := by
  exact ⟨fun ok slot => Nat.le_trans (wasm_max_slot slot ..) ok,
    fun all => all ⟨s - 1, by omega⟩⟩

end TraceResources

end Fireball.Tier3
