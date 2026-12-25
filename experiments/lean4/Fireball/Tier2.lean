/-
  Fireball.Tier2: Mathlib-independent Lean 4 formal invariants for Tier 2
  ExecutionContext separated regions, single entry-point capacity check,
  monotonic localOffsets packing, vMMIO Stage 1 non-wrapping boundary check,
  and call_indirect soundness.
-/
import Fireball.Wasm

namespace Fireball.Tier2

open Fireball.Wasm

/-! ### 1. Separated memory regions (Operand / Local / CallFrame non-aliasing) -/

structure Region where
  base  : Nat
  limit : Nat
  inv   : base ≤ limit

def disjoint (a b : Region) : Prop :=
  a.limit ≤ b.base ∨ b.limit ≤ a.base

theorem disjoint_symm {a b : Region} (h : disjoint a b) : disjoint b a :=
  h.symm

theorem disjoint_no_shared_addr {a b : Region} (h : disjoint a b) (addr : Nat)
    (ha : a.base ≤ addr ∧ addr < a.limit) :
    ¬(b.base ≤ addr ∧ addr < b.limit) := by
  rcases h with h1 | h2 <;> omega

/-- Single entry-point capacity check guarantees every push within `maxWords` stays in range. -/
theorem entry_capacity_check_sound (opBase maxWords opLimit h : Nat)
    (hEntry : opBase + maxWords ≤ opLimit)
    (hHeight : h < maxWords) :
    opBase + h < opLimit := by
  omega

/-! ### 2. Monotonic non-overlapping `localOffsets` packing (`{LocalLayoutTable}`) -/

def packOffsetsAux (cursor : Nat) : List ValType → List (Nat × Nat) × Nat
  | [] => ([], cursor)
  | t :: rest =>
      let w := valTypeWords t
      let (tail, finalCursor) := packOffsetsAux (cursor + w) rest
      ((cursor, w) :: tail, finalCursor)

theorem packOffsetsAux_lower_bound (cursor : Nat) (ts : List ValType) :
    cursor ≤ (packOffsetsAux cursor ts).2 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
      simp only [packOffsetsAux]
      have hStep := ih (cursor + valTypeWords t)
      omega

theorem packOffsetsAux_end_le_final (cursor : Nat) (t : ValType) (rest : List ValType) :
    cursor + valTypeWords t ≤ (packOffsetsAux (cursor + valTypeWords t) rest).2 :=
  packOffsetsAux_lower_bound (cursor + valTypeWords t) rest

theorem packOffsetsAux_start_bound (cursor : Nat) (ts : List ValType) :
    ∀ r ∈ (packOffsetsAux cursor ts).1, cursor ≤ r.1 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    intro r hr
    simp only [packOffsetsAux, List.mem_cons] at hr
    rcases hr with he | ht
    · subst r
      exact Nat.le_refl _
    · exact Nat.le_trans (Nat.le_add_right _ _) (ih _ r ht)

theorem packOffsetsAux_head_disjoint_from_tail (cursor : Nat) (t : ValType) (rest : List ValType) :
    ∀ r ∈ (packOffsetsAux (cursor + valTypeWords t) rest).1, cursor + valTypeWords t ≤ r.1 :=
  packOffsetsAux_start_bound _ _

theorem packOffsetsAux_pairwise (cursor : Nat) (ts : List ValType) :
    (packOffsetsAux cursor ts).1.Pairwise (fun a b => a.1 + a.2 ≤ b.1) := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    simp only [packOffsetsAux, List.pairwise_cons]
    exact ⟨packOffsetsAux_head_disjoint_from_tail cursor t rest, ih _⟩

/-- Non-vacuity witness: `[i32, i64, f32, f64]` packs tightly into 6 words (`[0, 1, 3, 4]`). -/
example : packOffsetsAux 0 [.i32, .i64, .f32, .f64] =
    ([(0, 1), (1, 2), (3, 1), (4, 2)], 6) := by decide

/-! ### 3. vMMIO Stage 1 address space separation (Bit 31) -/

def vmmioBase : Nat := 0x80000000

def isGuestRamAddr (addr ramSize : Nat) : Bool :=
  decide (addr < vmmioBase ∧ addr < ramSize)

theorem guestRam_never_aliases_vmmio (addr ramSize : Nat)
    (h : isGuestRamAddr addr ramSize = true) :
    addr < vmmioBase ∧ addr < ramSize := by
  simpa [isGuestRamAddr] using h

/-! ### 4. `call_indirect` dynamic type-check soundness -/

structure FuncSig where
  params  : List ValType
  results : List ValType
deriving DecidableEq, Repr

inductive CallIndirectResult where
  | call (funcIdx : Nat)
  | trapElement
  | trapType
deriving DecidableEq, Repr

def resolveCallIndirect (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (elemIdx : Nat) (expected : FuncSig) : CallIndirectResult :=
  match table[elemIdx]? with
  | none => .trapElement
  | some none => .trapElement
  | some (some fnIdx) =>
      match sigs fnIdx with
      | some actual => if actual = expected then .call fnIdx else .trapType
      | none => .trapType

theorem callIndirect_calls_only_matching_sig (table : List (Option Nat))
    (sigs : Nat → Option FuncSig) (elemIdx fnIdx : Nat) (expected : FuncSig)
    (h : resolveCallIndirect table sigs elemIdx expected = .call fnIdx) :
    table[elemIdx]? = some (some fnIdx) ∧ sigs fnIdx = some expected := by
  unfold resolveCallIndirect at h
  cases ht : table[elemIdx]? with
  | none => simp [ht] at h
  | some slot =>
      cases slot with
      | none => simp [ht] at h
      | some idx =>
          cases hs : sigs idx with
          | none => simp [ht, hs] at h
          | some actual =>
              simp only [ht, hs] at h
              split at h
              · case isTrue hEq =>
                cases h
                exact ⟨rfl, hEq ▸ hs⟩
              · case isFalse => cases h

example :
    resolveCallIndirect [some 0, none] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i32], [.i32]⟩ = .call 0 := by
  decide

example :
    resolveCallIndirect [some 0] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i64], [.i32]⟩ = .trapType := by
  decide

/-- GOTCHA-VSOC-01. Only the new candidate
    can become visible, after initialization including the optional start. -/
def prepareGuest {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) : Option Guest :=
  decoded.bind startGuest

theorem published_iff_ready {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) (ready : Guest) :
    prepareGuest decoded startGuest = some ready ↔
      ∃ candidate, decoded = some candidate ∧ startGuest candidate = some ready := by
  cases decoded <;> simp [prepareGuest]

def commitGuest {Guest : Type} (previous candidate : Option Guest) : Option Guest :=
  candidate.orElse (fun _ => previous)

theorem failed_start_keeps_guest {Guest : Type} (previous : Option Guest)
    (g : Guest) (startGuest : Guest → Option Guest) (failed : startGuest g = none) :
    commitGuest previous (prepareGuest (some g) startGuest) = previous := by
  simp [prepareGuest, failed, commitGuest]

end Fireball.Tier2
