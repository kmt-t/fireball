import Fireball.Tier2.Interpreter.Stack
import Fireball.Wasm.Types

namespace Fireball.Tier2

open Fireball.Wasm

/- TEST-MEM-01b. A single typed pool slot belongs to the task that acquired it.
   The payload type stays local to the implementation, outside WIT. -/
namespace TypedSlot

structure Ref (α : Type) where
  owner : Nat
  value : α

def acquire (owner : Nat) (value : α) : Option (Ref α) → Option (Ref α)
  | none => some ⟨owner, value⟩
  | some _ => none

def release (caller : Nat) (slot : Ref α) : Option (Ref α) :=
  if caller = slot.owner then none else some slot

theorem exclusive (owner other : Nat) (diff : other ≠ owner) (value next : α) :
    let slot : Ref α := ⟨owner, value⟩
    acquire owner value none = some slot ∧
    acquire other next (some slot) = none ∧
    release other slot = some slot ∧ release owner slot = none := by
  simp [acquire, release, diff]

end TypedSlot

namespace SlotRecord

/-- The capacity is exclusive, including at powers of two. The local marker
    takes one of the four bits available after the width and wide flag. -/
def radix (isLocal : Bool) : Nat := 2 ^ (8 - 3 - 1 - isLocal.toNat)

def compact (isLocal : Bool) (capacity : Nat) : Bool :=
  decide (capacity ≤ radix isLocal * 256)

def length (isLocal : Bool) (capacity : Nat) : Nat :=
  if compact isLocal capacity then 2 else 3

theorem minimal (isLocal : Bool) (capacity : Nat) (valid : capacity ≤ 65536) :
    let n := length isLocal capacity
    capacity ≤ (if n = 2 then radix isLocal * 256 else 65536) ∧
      (n = 3 → ∃ idx < capacity, radix isLocal * 256 ≤ idx) := by
  by_cases h : capacity ≤ radix isLocal * 256
  · simp [length, compact, h]
  · refine ⟨?_, fun _ => ⟨radix isLocal * 256, by omega, Nat.le_refl _⟩⟩
    simpa [length, compact, h] using valid

def encode (isLocal : Bool) (capacity idx width : Nat) (wide : Bool) : List UInt8 :=
  let base := (if isLocal then 128 else 0) + radix isLocal * ((if wide then 8 else 0) + width)
  if compact isLocal capacity then [UInt8.ofNat (base + idx / 256), UInt8.ofNat idx]
  else [UInt8.ofNat base, UInt8.ofNat idx, UInt8.ofNat (idx / 256)]

def correct (isLocal : Bool) (capacity idx width : Nat) (wide : Bool) : Prop :=
  let bytes := encode isLocal capacity idx width wide
  let tag := bytes[0]!.toNat
  let high := if compact isLocal capacity then tag % radix isLocal else bytes[2]!.toNat
  bytes.length = length isLocal capacity ∧ (isLocal = true → 0x57 < tag) ∧
    ((tag / radix isLocal) / 8 % 2 = 1 ↔ wide = true) ∧
    tag / radix isLocal % 8 = width ∧ high * 256 + bytes[1]!.toNat = idx

theorem roundtrip (isLocal : Bool) (capacity idx width : Nat) (wide : Bool)
    (valid : capacity ≤ 65536) (inside : idx < capacity)
    (short : 2 ≤ width) (long : width ≤ 6) :
    correct isLocal capacity idx width wide := by
  by_cases h : capacity ≤ radix isLocal * 256 <;>
    simp [correct, encode, length, compact, h] <;>
    cases isLocal <;> cases wide <;> simp [radix] at * <;> omega

end SlotRecord

namespace GlobalSlot

/-- The Loader concatenates imports and definitions in index order.
    The header carries a count, not the largest index. -/
theorem count_fits (imports defs limit : Nat) (cfg : limit ≤ 65535)
    (accepted : imports + defs ≤ limit) :
    (BitVec.ofNat 16 (imports + defs)).toNat = imports + defs := by
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt]
  omega

structure Slot where
  ty : ValType
  writable : Bool

/-- Resolve the full immediate before narrowing it to the annotation. -/
def resolve (slots : List Slot) (idx : Nat) (write : Bool) : Option Slot := do
  let slot ← slots[idx]?
  if !write || slot.writable then some slot else none

/-- TEST-LOAD-67. The interpreter's annotation and the JIT's original
    immediate select the same slot. The instance has one value per slot. -/
theorem resolved (slots : List Slot) (idx : Nat) (write : Bool) (slot : Slot)
    (limit : Nat) (cfg : limit ≤ 65535) (count : slots.length ≤ limit)
    (ok : resolve slots idx write = some slot) :
    idx < slots.length ∧ slots[idx]? = some slot ∧ (write = true → slot.writable = true) ∧
      ∀ leb : Nat, 1 ≤ leb → leb ≤ 5 →
        SlotRecord.correct false limit idx (1 + leb) (decide (valTypeWords slot.ty = 2)) := by
  unfold resolve at ok
  cases found : slots[idx]? with
  | none => simp [found] at ok
  | some defn =>
    have inside := (List.getElem?_eq_some_iff.mp found).choose
    have legal : defn = slot ∧ (write = true → slot.writable = true) := by
      cases write <;> cases hw : defn.writable <;> simp [found, hw] at ok ⊢ <;>
        subst slot <;> simp_all
    refine ⟨inside, congrArg some legal.1, legal.2, ?_⟩
    intro leb lo hi
    apply SlotRecord.roundtrip <;> omega

/-- A module instance starts with one value for every resolved slot. -/
theorem initial_value {α : Type} (slots : List Slot) (init : Slot → α)
    (idx : Nat) (slot : Slot) (found : slots[idx]? = some slot) :
    (slots.map init)[idx]? = some (init slot) := by
  simp [List.getElem?_map, found]

/-- TEST-INTP-110. A typed set consumes exactly the resolved value. -/
theorem set_height (live : List ValType) (slot : Slot) :
    let sp := StackScan.words (live ++ [slot.ty])
    valTypeWords slot.ty ≤ sp ∧ sp - valTypeWords slot.ty = StackScan.words live :=
  StackOp.drop_height live slot.ty

end GlobalSlot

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

/-- Every local occupies a nonempty interval inside the packed frame. -/
theorem packOffsetsAux_extent (cursor : Nat) (ts : List ValType) :
    (packOffsetsAux cursor ts).2 ≤ cursor + 2 * ts.length ∧
    ∀ r ∈ (packOffsetsAux cursor ts).1,
      1 ≤ r.2 ∧ r.1 + r.2 ≤ (packOffsetsAux cursor ts).2 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    obtain ⟨bound, slots⟩ := ih (cursor + valTypeWords t)
    obtain ⟨pos, width⟩ := valTypeWords_pos t
    simp only [packOffsetsAux, List.length_cons]
    refine ⟨by omega, ?_⟩
    intro r hr
    rcases List.mem_cons.mp hr with h | h
    · subst r
      exact ⟨pos, packOffsetsAux_end_le_final cursor t rest⟩
    · exact slots r h

/-- TEST-CFG-18, TEST-LOAD-65. The configuration bounds the whole frame,
    including the second word of the last wide local, before narrowing. -/
theorem packed_local_fits (args locals : List ValType) (maxArgs maxLocals : Nat)
    (params : args.length ≤ maxArgs) (decls : locals.length ≤ maxLocals) :
    let layout := packOffsetsAux 0 (args ++ locals)
    let capacity := 2 * (maxLocals + maxArgs)
    layout.2 ≤ capacity ∧ ∀ r ∈ layout.1, r.1 < capacity ∧ r.1 + r.2 ≤ capacity := by
  obtain ⟨bound, slots⟩ := packOffsetsAux_extent 0 (args ++ locals)
  rw [List.length_append] at bound
  refine ⟨by omega, ?_⟩
  intro r hr
  obtain ⟨pos, last⟩ := slots r hr
  omega

theorem frame_local_record (args locals : List ValType) (maxArgs maxLocals : Nat)
    (cfg : 2 * (maxLocals + maxArgs) ≤ 2 ^ 14)
    (params : args.length ≤ maxArgs) (decls : locals.length ≤ maxLocals)
    (r : Nat × Nat) (slot : r ∈ (packOffsetsAux 0 (args ++ locals)).1)
    (leb : Nat) (size : 1 ≤ leb ∧ leb ≤ 5) :
    SlotRecord.correct true (2 * (maxLocals + maxArgs)) r.1 (1 + leb) (decide (r.2 = 2)) := by
  have fits := (packed_local_fits args locals maxArgs maxLocals params decls).2 r slot
  exact SlotRecord.roundtrip _ _ _ _ _ (by omega) fits.1 (by omega) (by omega)

/-- Non-vacuity witness: `[i32, i64, f32, f64]` packs tightly into 6 words (`[0, 1, 3, 4]`). -/
example : packOffsetsAux 0 [.i32, .i64, .f32, .f64] =
    ([(0, 1), (1, 2), (3, 1), (4, 2)], 6) := by decide

end Fireball.Tier2
