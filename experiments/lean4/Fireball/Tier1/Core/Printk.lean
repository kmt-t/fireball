/-! Structural contracts for runtime_logging.md §4 and printk.md §4.
    The dictionary is shared and immutable. Device writes return a count
    bounded by the attempted length. Byte encodings are checked separately. -/
namespace Fireball.Logging

abbrev Dictionary := Nat → Option Nat

def recordBytes (arity : Nat) := 4 + 4 * arity

theorem header_roundtrip (id level : Nat) (key : id < 2^24) (valid : level < 5) :
    let word := id * 256 + level
    word < 2^32 ∧ word % 256 = level ∧ word / 256 = id := by
  simp only
  omega

/-- No boundary is guessed for an unknown ID or a truncated record. -/
def boundary (dict : Dictionary) (id available : Nat) : Option Nat :=
  (dict id).bind fun n =>
    if recordBytes n ≤ available then some (recordBytes n) else none

theorem dictionary_sized_record_boundary (dict : Dictionary) (id available size : Nat) :
    boundary dict id available = some size ↔
      ∃ n, dict id = some n ∧ size = recordBytes n ∧ size ≤ available := by
  cases h : dict id with
  | none => simp [boundary, h]
  | some n =>
    by_cases fits : recordBytes n ≤ available <;> simp [boundary, h, fits] <;> grind

theorem slot_contains_record (arity limit slot : Nat) (fits : arity ≤ limit) :
    slot * recordBytes limit + recordBytes arity ≤ (slot + 1) * recordBytes limit := by
  rw [Nat.add_mul, Nat.one_mul]
  unfold recordBytes
  omega

/-- A sink reports consumed *input* bytes only for complete text output. -/
def consumed (input text written : Nat) := if written = text then input else 0

/-- The device sees decoded bytes or a diagnostic. A rejected record is
    never split to search its payload for another header. -/
def output (dict : Dictionary) (id level : Nat) (record : List UInt8)
    (decode : List UInt8 → List UInt8) (invalid : List UInt8) : List UInt8 :=
  if level < 5 ∧ boundary dict id record.length = some record.length
    then decode record else invalid

theorem printk_decodes_before_physical_output (dict : Dictionary) (id level : Nat)
    (record : List UInt8) (decode : List UInt8 → List UInt8) (invalid : List UInt8) :
    output dict id level record decode invalid =
      if level < 5 ∧ ∃ n, dict id = some n ∧ record.length = recordBytes n
      then decode record else invalid := by
  classical
  simp [output, dictionary_sized_record_boundary]

end Fireball.Logging
