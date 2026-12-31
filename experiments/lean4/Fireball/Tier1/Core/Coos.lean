import Fireball.Tier1.Core.Containers

namespace Fireball.Tier1

/-! COOS task removal, after IPC cancellation has woken affected senders
    and before the supervisor may register a replacement. -/
namespace Coos

inductive State where
  | operational (live : BitVecFn) (ready : List Nat)
  | shutdown

def removeTask (state : State) (id : Nat) : State :=
  match state with
  | .operational live ready =>
      .operational (bitSet live id false) (ready.filter (· != id))
  | .shutdown => .shutdown

def runnable (state : State) (id : Nat) : Prop :=
  match state with
  | .operational live ready => live id = true ∧ id ∈ ready
  | .shutdown => False

theorem fault_removes_task (state : State) (id : Nat) :
    ¬ runnable (removeTask state id) id := by
  cases state <;> simp [removeTask, runnable, bitSet_get_same]

/-- Removing any sequence of other failed instances preserves eligibility
    to dispatch the healthy peer. This is not a scheduling deadline. -/
theorem peer_survives_faults (state : State) (peer : Nat) (faults : List Nat)
    (healthy : peer ∉ faults) (ready : runnable state peer) :
    runnable (faults.foldl removeTask state) peer := by
  induction faults generalizing state with
  | nil => exact ready
  | cons id rest ih =>
    simp only [List.mem_cons, not_or] at healthy
    obtain ⟨hne, absent⟩ := healthy
    apply ih _ absent
    cases state with
    | shutdown => exact ready
    | operational live queue =>
      simpa [removeTask, runnable, bitSet_get_other live id peer false hne, hne] using ready

/-- Ordinary CSP rendezvous with no interrupt pending. The waiting peer is
    outside the ready queue. A direct target occupies the next dispatch. -/
structure Handoff where
  count : Nat
  direct : Option Nat
  ready : List Nat

def handoff (limit count target : Nat) (ready : List Nat) : Handoff :=
  if count < limit then ⟨count + 1, some target, ready⟩
  else ⟨0, none, ready ++ [target]⟩

/-- Number of consecutive direct transfers after n matches, starting at zero,
    without intervening scheduler returns other than the forced ones. -/
def streak (limit : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => (handoff limit (streak limit n) 0 []).count

theorem streak_mod (limit n : Nat) : streak limit n = n % (limit + 1) := by
  induction n with
  | zero => simp [streak]
  | succ n ih =>
    rw [streak, ih, ← Nat.mod_add_mod n (limit + 1) 1]
    have h : n % (limit + 1) < limit + 1 := Nat.mod_lt n (by omega)
    unfold handoff
    split
    · exact (Nat.mod_eq_of_lt (show n % (limit + 1) + 1 < limit + 1 by omega)).symm
    · have eq : n % (limit + 1) = limit := by omega
      simp [eq]

theorem handoff_order (limit n target peer : Nat) (rest : List Nat) :
    handoff limit (streak limit n) target (peer :: rest) =
      if n % (limit + 1) = limit then ⟨0, none, peer :: (rest ++ [target])⟩
      else ⟨n % (limit + 1) + 1, some target, peer :: rest⟩ := by
  rw [streak_mod]
  have h : n % (limit + 1) < limit + 1 := Nat.mod_lt n (by omega)
  by_cases eq : n % (limit + 1) = limit
  · simp [handoff, eq]
  · have lt : n % (limit + 1) < limit := by omega
    simp [handoff, eq, lt]

example : (handoff 2 (streak 2 2) 1 [3]).ready = [3, 1] := by decide

end Coos

end Fireball.Tier1
