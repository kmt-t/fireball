namespace Fireball.Tier3

namespace DebugRequest

-- TEST-DBG-26. The assembler has separated the frames. A malformed hex
-- suffix gives none. Byte framing and hex conversion are exercised in TS.
structure Frame where
  payload : List UInt8
  received : Option Nat

def checksum (bytes : List UInt8) (acc : Nat) : Nat :=
  bytes.foldl (fun sum byte => (sum + byte.toNat) % 256) acc

theorem checksum_spec (bytes : List UInt8) (acc : Nat) (small : acc < 256) :
    checksum bytes acc = (acc + (bytes.map UInt8.toNat).sum) % 256 := by
  induction bytes generalizing acc with
  | nil => simp [checksum, Nat.mod_eq_of_lt small]
  | cons b tail ih =>
    change checksum tail ((acc + b.toNat) % 256) = _
    rw [ih _ (Nat.mod_lt _ (by decide))]
    simp [Nat.mod_add_mod, Nat.add_assoc]

variable {σ : Type} (execute : List UInt8 → σ → σ)

-- A poll consumes at most one complete frame. The Bool denotes ACK.
def poll (s : σ) : List Frame → Option Bool × σ × List Frame
  | [] => (none, s, [])
  | f :: rest =>
    if f.received = some (checksum f.payload 0) then
      (some true, execute f.payload s, rest)
    else (some false, s, rest)

theorem acceptance (s : σ) (f : Frame) (rest : List Frame) :
    poll execute s (f :: rest) =
      if f.received = some ((f.payload.map UInt8.toNat).sum % 256) then
        (some true, execute f.payload s, rest)
      else (some false, s, rest) := by
  simp [poll, checksum_spec _ 0 (by decide)]

theorem rejected_then_valid (s : σ) (bad good : Frame) (rest : List Frame)
    (reject : bad.received ≠ some ((bad.payload.map UInt8.toNat).sum % 256))
    (accept : good.received = some ((good.payload.map UInt8.toNat).sum % 256)) :
    let first := poll execute s (bad :: good :: rest)
    first = (some false, s, good :: rest) ∧
      poll execute first.2.1 first.2.2 = (some true, execute good.payload s, rest) := by
  simp [acceptance, reject, accept]

end DebugRequest

namespace DebugReply

-- TEST-DBG-30. After the guest returns, the debugger owns the remaining
-- bytes of the ACK and exit frame. A transport may accept zero bytes.
structure Tx where
  sent : List UInt8
  pending : List UInt8

def write (tx : Tx) (capacity : Nat) : Tx :=
  ⟨tx.sent ++ tx.pending.take capacity, tx.pending.drop capacity⟩

-- TEST-DBG-32. Queue the reply before calling the transport. An exception
-- (none) acknowledges no bytes, including the newly queued ones.
def queueWrite (tx : Tx) (data : List UInt8) (accepted : Option Nat) : Tx :=
  let queued := { tx with pending := tx.pending ++ data }
  match accepted with
  | none => queued
  | some n => write queued n

def taskDone (terminated : Bool) (tx : Tx) : Bool :=
  terminated && tx.pending.isEmpty

theorem preserve_reply (tx : Tx) (turns : List Nat) :
    let final := turns.foldl write tx
    final.sent ++ final.pending = tx.sent ++ tx.pending ∧
      final.pending = tx.pending.drop turns.sum := by
  induction turns generalizing tx with
  | nil => simp
  | cons n rest ih =>
    obtain ⟨bytes, suffix⟩ := ih (write tx n)
    simp only [List.foldl_cons]
    constructor
    · rw [bytes]
      simp [write, List.append_assoc]
    · rw [suffix]
      simp [write, List.drop_drop]

-- The empty list of retries also covers an immediate handoff to close.
theorem retry_after_exception (tx : Tx) (data : List UInt8) (retries : List Nat) :
    let final := retries.foldl write (queueWrite tx data none)
    final.sent ++ final.pending = tx.sent ++ (tx.pending ++ data) ∧
      final.pending = (tx.pending ++ data).drop retries.sum := by
  exact preserve_reply { tx with pending := tx.pending ++ data } retries

-- No assumption of eventual progress. Only the accepted prefix may be
-- discarded, and the task can finish exactly when the entire reply fits.
theorem done_iff_drained (tx : Tx) (turns : List Nat) (terminated : Bool) :
    taskDone terminated (turns.foldl write tx) = true ↔
      terminated = true ∧ tx.pending.length ≤ turns.sum := by
  simp only [taskDone, Bool.and_eq_true, List.isEmpty_iff, (preserve_reply tx turns).2,
    ← List.length_eq_zero_iff, List.length_drop, Nat.sub_eq_zero_iff_le]

end DebugReply

end Fireball.Tier3
