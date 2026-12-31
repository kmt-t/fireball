namespace Fireball.Wasm

/-! ### 1. Non-wrapping linear memory bounds checking (Claim L1) -/

/-- Overflow-free bounds check: `offset ≤ memSize ∧ len ≤ memSize - offset`.
For active data segments, `memSize` is the resolved memory's current byte
length, including growth before import (GOTCHA-LOAD-02). -/
def safeInBounds (offset len memSize : Nat) : Bool :=
  decide (offset ≤ memSize ∧ len ≤ memSize - offset)

/-- Mathematical specification equivalent over unbounded naturals. -/
theorem safeInBounds_iff_add_le (offset len memSize : Nat) :
    safeInBounds offset len memSize = true ↔ offset + len ≤ memSize := by
  simp only [safeInBounds, decide_eq_true_eq]
  omega

/-- Non-vacuity witness for safe bounds check. -/
example : safeInBounds 65532 4 65536 = true := by decide
example : safeInBounds 65533 4 65536 = false := by decide

/-- Abstract linear memory store result preserving memory unchanged on OOB trap. -/
def checkedStore (mem : List UInt8) (offset : Nat) (val : List UInt8) :
    Except Unit (List UInt8) :=
  if safeInBounds offset val.length mem.length then
    let prefixBytes := mem.take offset
    let suffixBytes := mem.drop (offset + val.length)
    .ok (prefixBytes ++ val ++ suffixBytes)
  else
    .error ()

/-- OOB trap never mutates memory (Claim L1: No Partial Mutation). -/
theorem checkedStore_oob_no_mutation (mem val : List UInt8) (offset : Nat)
    (h : offset + val.length > mem.length) :
    checkedStore mem offset val = .error () := by
  unfold checkedStore
  have hFalse : safeInBounds offset val.length mem.length = false := by
    cases hb : safeInBounds offset val.length mem.length
    · rfl
    · have := (safeInBounds_iff_add_le offset val.length mem.length).mp hb
      omega
  simp [hFalse]

/-- In-bounds store preserves exact memory length. -/
theorem checkedStore_preserves_length (mem val mem' : List UInt8) (offset : Nat)
    (h : checkedStore mem offset val = .ok mem') :
    mem'.length = mem.length := by
  unfold checkedStore at h
  split at h
  · case isTrue hb =>
    cases h
    have hBound : offset + val.length ≤ mem.length :=
      (safeInBounds_iff_add_le offset val.length mem.length).mp hb
    simp [List.length_append, List.length_take, List.length_drop]
    omega
  · case isFalse => cases h

/-- Non-vacuity witness for checkedStore. -/
example : checkedStore [0, 1, 2, 3] 1 [9, 8] = .ok [0, 9, 8, 3] := by
  simp [checkedStore, safeInBounds]

def vmmioBaseAddr : Nat := 0x80000000

end Fireball.Wasm
