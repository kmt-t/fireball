import Fireball.Tier1.Core.Printk

namespace Fireball.Logging

structure Queue where
  records : List Nat
  dropped : Nat

def enqueue (q : Queue) (capacity id : Nat) : Queue :=
  if q.records.length < capacity then { q with records := q.records ++ [id] }
  else ⟨q.records.tail ++ [id], q.dropped + 1⟩

theorem overwrite_oldest (head id capacity : Nat) (tail : List Nat) (losses : Nat)
    (full : (head :: tail).length = capacity) :
    enqueue ⟨head :: tail, losses⟩ capacity id = ⟨tail ++ [id], losses + 1⟩ ∧
    (tail ++ [id]).length = capacity := by
  simp [enqueue, ← full]

/-- One attempted record leaves the queue regardless of the output result. -/
def attempt (q : Queue) (input accepted : Nat) : Queue :=
  ⟨q.records.tail, q.dropped + if accepted = input then 0 else 1⟩

theorem short_writes_discard_and_count_loss (head arity text written losses : Nat)
    (rest : List Nat) (short : written < text) :
    let input := recordBytes arity
    attempt ⟨head :: rest, losses⟩ input (consumed input text written) =
      ⟨rest, losses + 1⟩ := by
  have nonzero : 0 ≠ recordBytes arity := by unfold recordBytes; omega
  simp [attempt, consumed, Nat.ne_of_lt short, nonzero]

/-- When an interrupt is observed at a batch boundary, all remaining
    records retain their order and the attempted prefix is not replayed. -/
theorem batch_resume (records : List Nat) (batch : Nat) (positive : 0 < batch)
    (nonempty : records ≠ []) :
    records.take batch ++ records.drop batch = records ∧
    (records.drop batch).length < records.length := by
  have : 0 < records.length := by cases records <;> simp_all
  simp only [List.take_append_drop, List.length_drop, true_and]
  omega

def groups (bytes : Nat) := (bytes + 2) / 3

/-- One buffer contains 4 * words characters. Only the final chunk can
    contain a partial triple. Every non-final chunk makes strict progress
    and leaves exactly the remaining encoded length, excluding the LF. -/
theorem base64_bounded_chunks_without_intermediate_padding
    (bytes words : Nat) (positive : 0 < words) :
    let chunk := min bytes (3 * words)
    4 * groups chunk ≤ 4 * words ∧
    (chunk < bytes → chunk % 3 = 0 ∧ bytes - chunk < bytes) ∧
    4 * groups bytes + 1 = 4 * groups chunk + (4 * groups (bytes - chunk) + 1) := by
  simp only [groups]
  omega

/-- Physical output stops at the first short write, including a refused LF. -/
def prefixBytes : List (Nat × Nat) → Nat
  | [] => 0
  | (requested, written) :: more =>
    if written = requested then written + prefixBytes more else written

theorem stop_after_short (requested written : Nat) (more : List (Nat × Nat))
    (short : written < requested) :
    prefixBytes ((requested, written) :: more) = written := by
  simp [prefixBytes, Nat.ne_of_lt short]

end Fireball.Logging
