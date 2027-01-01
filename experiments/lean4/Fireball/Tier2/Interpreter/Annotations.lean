import Std.Tactic.BVDecide
import Fireball.Tier2.Loader.Layout

namespace Fireball.Tier2

open Fireball.Wasm

namespace AnnotationIndex

/-- The if target and long call records use a little-endian index. -/
def encode (index : Nat) : List UInt8 :=
  [UInt8.ofNat index, UInt8.ofNat (index / 256)]

def decode : List UInt8 → Option Nat
  | [lo, hi] => some (lo.toNat + 256 * hi.toNat)
  | _ => none

theorem roundtrip (index : Nat) (fits : index < 65536) :
    (encode index).length = 2 ∧ decode (encode index) = some index := by
  refine ⟨rfl, ?_⟩
  simp [decode, encode, UInt8.toNat_ofNat']
  omega

/-- Direct calls use the combined function limit; indirect calls use the type limit.
    Neither record needs a sentinel. The module header stores counts, not indices. -/
def callSize (limit : Nat) : Nat := if limit ≤ 2 ^ 8 then 1 else 2

def callBytes (limit index : Nat) : List UInt8 :=
  if limit ≤ 2 ^ 8 then [UInt8.ofNat index] else encode index

def readCall (limit : Nat) (bytes : List UInt8) : Option Nat :=
  if limit ≤ 2 ^ 8 then
    match bytes with
    | [lo] => some lo.toNat
    | _ => none
  else decode bytes

theorem count_fits (count limit : Nat) (cfg : limit < 2 ^ 16) (accepted : count ≤ limit) :
    (BitVec.ofNat 16 count).toNat = count := by
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt]
  omega

theorem call_minimal (limit : Nat) (cfg : limit < 2 ^ 16) :
    limit ≤ 2 ^ (8 * callSize limit) ∧
    (callSize limit = 2 → ∃ i < limit, (UInt8.ofNat i).toNat ≠ i) := by
  by_cases h : limit ≤ 2 ^ 8
  · simp [callSize, h]
  · refine ⟨?_, fun _ => ⟨256, by omega, by decide⟩⟩
    simp [callSize, h]
    omega

/-- The source index is valid by prior Wasm validation, including index 255. -/
theorem call_roundtrip (count limit index : Nat) (cfg : limit < 2 ^ 16)
    (accepted : count ≤ limit) (valid : index < count) :
    (callBytes limit index).length = callSize limit ∧
      readCall limit (callBytes limit index) = some index := by
  by_cases h : limit ≤ 2 ^ 8
  · simp [callBytes, callSize, readCall, h, UInt8.toNat_ofNat']
    omega
  · simpa [callBytes, callSize, readCall, h] using roundtrip index (by omega)

end AnnotationIndex

namespace StaticDispatch

/-- The slot entry captures only constants. The final component is the
    successor annotation cursor. Value movement is handled by the opcode. -/
def slotEntry (scale highAt modulus size : Nat) (pool : List UInt8) (rel : Nat) :
    Nat × Nat × Bool × Nat :=
  let tag := pool[0]!.toNat
  (pool[highAt]!.toNat % modulus * 256 + pool[1]!.toNat, tag / scale % 8,
    decide (tag / scale / 8 % 2 = 1), rel + size)

def bindSlot (isLocal : Bool) (capacity : Nat) :
    List UInt8 → Nat → Nat × Nat × Bool × Nat :=
  let scale := SlotRecord.radix isLocal
  if SlotRecord.compact isLocal capacity then slotEntry scale 0 scale 2
  else slotEntry scale 2 256 3

/-- TEST-INTP-115. Local get/set/tee and global get/set read precisely
    the encoded prefix, independently of all subsequent annotations. -/
theorem slot_prefix (isLocal : Bool) (capacity idx width rel : Nat) (wide : Bool)
    (rest : List UInt8) (valid : capacity ≤ 65536) (inside : idx < capacity)
    (short : 2 ≤ width) (long : width ≤ 6) :
    let record := SlotRecord.encode isLocal capacity idx width wide
    bindSlot isLocal capacity (record ++ rest) rel = (idx, width, wide, rel + record.length) := by
  have h := SlotRecord.roundtrip isLocal capacity idx width wide valid inside short long
  cases small : SlotRecord.compact isLocal capacity <;>
    simp [SlotRecord.correct, SlotRecord.encode, SlotRecord.length, small, bindSlot, slotEntry] at h ⊢ <;>
    rcases h with ⟨_, flag, len, off⟩ <;> simp [len, off, flag]

def bindCall (limit : Nat) : List UInt8 → Nat :=
  if limit ≤ 2 ^ 8 then fun p => p[0]!.toNat
  else fun p => p[0]!.toNat + 256 * p[1]!.toNat

/-- Direct and indirect entries are bound independently to their own limit. -/
theorem call_prefix (count limit idx : Nat) (rest : List UInt8)
    (cfg : limit < 2 ^ 16) (accepted : count ≤ limit) (valid : idx < count) :
    bindCall limit (AnnotationIndex.callBytes limit idx ++ rest) = idx := by
  have h := (AnnotationIndex.call_roundtrip count limit idx cfg accepted valid).2
  by_cases small : limit ≤ 2 ^ 8 <;>
    simpa [bindCall, AnnotationIndex.callBytes, AnnotationIndex.readCall, small,
      AnnotationIndex.encode, AnnotationIndex.decode] using h

end StaticDispatch

namespace FcHead

def sat (tag : UInt8) : Bool := decide (49 ≤ tag.toNat ∧ tag.toNat < 57)

def code (sub : Fin 8) := UInt8.ofNat (49 + sub.val)

theorem sat_code (sub : Fin 8) :
    sat (code sub) = true ∧ (code sub).toNat - 49 = sub.val := by
  simp [sat, code, UInt8.toNat_ofNat', Nat.mod_eq_of_lt (show 49 + sub.val < 256 by omega)]
  omega

def step (rpn : Bool) (readExpr : List UInt8 → Nat × Nat)
    (ip rel : Nat) (pool : List UInt8) : Nat × Nat :=
  let delta := if rpn && sat pool[0]! then readExpr pool else (pool[0]!.toNat, 2)
  (ip + delta.1, rel + delta.2)

theorem bulk (rpn copy : Bool) (leb ip rel : Nat) (rest : List UInt8)
    (readExpr : List UInt8 → Nat × Nat) (lo : 1 ≤ leb) (hi : leb ≤ 5) :
    let width := 1 + leb + if copy then 2 else 1
    let sub : UInt8 := if copy then 10 else 11
    width ≤ 8 ∧ sat (UInt8.ofNat width) = false ∧
      step rpn readExpr ip rel (UInt8.ofNat width :: sub :: rest) = (ip + width, rel + 2) := by
  intro width sub
  have small : width ≤ 8 := by unfold width; split <;> omega
  have exactWidth : (UInt8.ofNat width).toNat = width := by
    simp [Nat.mod_eq_of_lt (show width < 256 by omega)]
  have ne : sat (UInt8.ofNat width) = false := by
    unfold sat
    rw [exactWidth]
    simp; omega
  exact ⟨small, ne, by simp [step, ne, exactWidth]⟩

theorem saturation (sub : Fin 8) (tail : List UInt8) (ip rel : Nat)
    (readExpr : List UInt8 → Nat × Nat) :
    let expr := code sub :: tail
    let delta := readExpr expr
    step true readExpr ip rel expr = (ip + delta.1, rel + delta.2) := by
  simp [step, (sat_code sub).1]

theorem standalone (sub : Fin 8) (width : UInt8) (ip rel : Nat) (rest : List UInt8) :
    let reader := fun p : List UInt8 => (p[2]!.toNat, 3)
    step true reader ip rel (code sub :: 10 :: width :: rest) = (ip + width.toNat, rel + 3) ∧
      step false reader ip rel (width :: UInt8.ofNat sub.val :: rest) = (ip + width.toNat, rel + 2) := by
  simp [step, (sat_code sub).1]

/-- A completed expression contributes its original code length, its
    annotation length, and the stack pointer at its terminator. -/
structure Segment where
  code : Nat
  bytes : Nat
  sp : Nat

/-- Outer dispatch commits both cursors and the stack after each expression. -/
def separate : List Segment → Nat → Nat → Nat → Nat × Nat × Nat
  | [], ip, rel, sp => (ip, rel, sp)
  | s :: ss, ip, rel, _ => separate ss (ip + s.code) (rel + s.bytes) s.sp

/-- Inline continuation advances the pool reader and entry stack pointer to the next
    expression boundary, deferring the outer PC commit until exit or trap. -/
def linked : List Segment → Nat → Nat → Nat → Nat × Nat × Nat
  | [], total, rel, entrySp => (total, rel, entrySp)
  | s :: ss, total, rel, _ => linked ss (total + s.code) (rel + s.bytes) s.sp

theorem linked_cursors (ss : List Segment) (ip total rel sp : Nat) :
    let r := linked ss total rel sp
    (ip + r.1, r.2) = separate ss (ip + total) rel sp := by
  induction ss generalizing total rel sp with
  | nil => rfl
  | cons s ss ih => simp only [linked, separate, Nat.add_assoc]; exact ih _ _ _

/-- A saturation element can follow any completed prefix. A trap inside the next
    expression computes its PC from the accumulated displacement and begins from `fc.sp`
    (preserving pushed operands at trap per `Wasm.stepRpnElem`). -/
theorem saturation_trap (before : List Segment) (fc : Segment) (ip rel sp delta : Nat) :
    let r := linked (before ++ [fc]) 0 rel sp
    let earlier := separate before ip rel sp
    (ip + (r.1 + delta), r.2) =
      (earlier.1 + fc.code + delta, earlier.2.1 + fc.bytes, fc.sp) := by
  have append (xs : List Segment) (pc cursor top : Nat) :
      separate (xs ++ [fc]) pc cursor top =
      let prev := separate xs pc cursor top
      (prev.1 + fc.code, prev.2.1 + fc.bytes, fc.sp) := by
    induction xs generalizing pc cursor top with
    | nil => rfl
    | cons x xs ih => exact ih _ _ _
  have h := linked_cursors (before ++ [fc]) ip 0 rel sp
  simp only [Nat.add_zero, append, Prod.mk.injEq] at h
  simp only [← Nat.add_assoc, h.1, h.2]

end FcHead

/-! E1/E2, TEST-INTP-96. The taken edge and block dispatch are independent
    continuations. The operand list is top first. -/
namespace AnnotationWidth

-- TEST-INTP-83. The u8 carries source bytes, not annotation bytes.
def encode (width : Nat) : Option (BitVec 8) :=
  if width ≤ 255 then some (BitVec.ofNat 8 width) else none

theorem roundtrip (width : Nat) :
    (encode width).map BitVec.toNat = some width ↔ width ≤ 255 := by
  unfold encode
  split <;> simp [BitVec.toNat_ofNat] <;> omega

-- countBytes is the encoded vector length. depths includes the default.
-- A u32 LEB128 count ≥ 128 needs at least two bytes. Each label consumes
-- at least one. Longer encodings may reduce the admissible count.
theorem table_bound (n countBytes depths : Nat)
    (large : 128 ≤ n → 2 ≤ countBytes) (labels : n + 1 ≤ depths)
    (fits : encode (1 + countBytes + depths) ≠ none) :
    n ≤ 251 ∧ 2 + 2 * (n + 1) ≤ 506 := by
  unfold encode at fits
  split at fits <;> simp at fits <;> omega

theorem two_byte_count (n : Nat) :
    encode (1 + 2 + (n + 1)) ≠ none ↔ n ≤ 251 := by
  unfold encode
  split <;> simp <;> omega

end AnnotationWidth

/- TEST-INTP-116. A single signed LEB byte supplies seven payload bits.
   Longer encodings keep the Loader's actual width even for small values. -/
namespace PlainI32

abbrev Byte := BitVec 8

def encode (width : Byte) (v : BitVec 32) : List Byte :=
  if width = 2 then [0x80 ||| (v.setWidth 8 &&& 0x7f)]
  else [width, v.setWidth 8, (v >>> 8).setWidth 8, (v >>> 16).setWidth 8, (v >>> 24).setWidth 8]

def decode : List Byte → Option (Byte × BitVec 32 × List Byte)
  | [] => none
  | tag :: rest =>
    if tag.msb then some (2, (tag.setWidth 7).signExtend 32, rest)
    else match rest with
    | a :: b :: c :: d :: tail => some (tag, d ++ c ++ b ++ a, tail)
    | _ => none

theorem short_roundtrip (payload : BitVec 7) (tail : List Byte) :
    decode (encode 2 (payload.signExtend 32) ++ tail) =
      some (2, payload.signExtend 32, tail) := by
  simp [encode, decode]
  bv_decide

theorem long_roundtrip (width : Byte) (v : BitVec 32) (tail : List Byte)
    (lo : 3 ≤ width) (hi : width ≤ 6) :
    decode (encode width v ++ tail) = some (width, v, tail) := by
  change 3 ≤ width.toNat at lo
  change width.toNat ≤ 6 at hi
  have ne : width ≠ 2 := by intro h; subst width; contradiction
  have msb : width.msb = false := by rw [BitVec.msb_eq_decide]; simp; omega
  rw [encode, ite_eq_right ne]
  simp only [List.cons_append, List.nil_append, decode, msb, Bool.false_eq_true, ite_false,
    Option.some.injEq, Prod.mk.injEq, true_and, and_true]
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  simp only [BitVec.getLsbD_append, BitVec.getLsbD_setWidth, BitVec.getLsbD_ushiftRight]
  split
  · rename_i h; simp [h]
  split
  · rename_i h; simp [h, show 8 + (i - 8) = i by omega]
  split
  · rename_i h; simp [h, show 16 + (i - 8 - 8) = i by omega]
  · simp [show i - 8 - 8 - 8 < 8 by omega, show 24 + (i - 8 - 8 - 8) = i by omega]

theorem pool_bound (xs : List (Byte × BitVec 32)) :
    (xs.flatMap fun x => encode x.1 x.2).length + 4 * (xs.filter fun x => x.1 == 2).length =
      5 * xs.length := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    rw [List.flatMap_cons, List.length_append, encode, List.filter_cons]
    simp only [beq_iff_eq]
    split <;> simp only [List.length_cons, List.length_nil] <;> omega

end PlainI32

end Fireball.Tier2
