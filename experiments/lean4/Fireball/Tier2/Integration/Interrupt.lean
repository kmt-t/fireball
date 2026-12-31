import Fireball.Tier1.Core.Execution
import Fireball.Tier1.Core.InterruptFIFO
import Fireball.Tier2.Vsoc.Execution
import Fireball.Tier2.Vsoc.Lifecycle

namespace Fireball.Tier2

namespace Vsoc

variable {G F E : Type}

open Fireball.Tier1.InterruptFIFO in
theorem handler_trap_fifo (cap : Nat) (q : Fireball.Tier1.InterruptFIFO.State E)
    (handle : G → E → Delivery G F) (g next : G) (event : E) (rest : List E)
    (cause : F) (fault : handle g event = .trapped next cause) :
    let before := { q with held := event :: rest }
    let after := Fireball.Tier1.InterruptFIFO.step cap before (.take true)
    dispatch handle (.ready g) before.held = (.trapped next cause, after.held) ∧
      after.guest = q.guest + 1 ∧
      Fireball.Tier1.InterruptFIFO.step cap after (.take false) = after := by
  exact ⟨handler_trap_stops handle g next event rest cause fault, rfl, fault_defers cap _⟩

/- Only successful replacement of an already published guest advances
    the interrupt boundary. Candidate preparation cannot wake a waiter. -/
open Fireball.Tier1.InterruptFIFO in
def replaceGuest (cap : Nat) (owner : E → Option Nat) (old : G)
    (candidate : Option G) (q : Fireball.Tier1.InterruptFIFO.State E) :=
  (commitGuest (some old) candidate,
    if candidate.isSome then retireReceiver cap owner q.fresh.length q else q)

open Fireball.Tier1.InterruptFIFO in
theorem replacement_isolates_interrupts (cap : Nat) (owner : E → Option Nat)
    (old newGuest : G) (q : Fireball.Tier1.InterruptFIFO.State E) (valid : Valid cap q)
    (handle : G → E → Delivery G F) :
    let result := replaceGuest cap owner old (some newGuest) q
    result.1 = some newGuest ∧ Valid cap result.2 ∧ result.2.guest = q.guest ∧
      dispatch handle (.ready newGuest) (result.2.held ++ result.2.fresh) =
        (.ready newGuest, []) := by
  obtain ⟨ok, held, fresh, guest⟩ := retire_snapshot cap owner q valid
  refine ⟨rfl, ok, guest, ?_⟩
  simp [replaceGuest, held, fresh, dispatch]

theorem failed_replacement_preserves_interrupts (cap : Nat) (owner : E → Option Nat)
    (old : G) (q : Fireball.Tier1.InterruptFIFO.State E)
    (candidate : Option G) (start : G → Option G) (failed : prepareGuest candidate start = none) :
    replaceGuest cap owner old (prepareGuest candidate start) q = (some old, q) := by
  rw [failed]
  rfl

/- After start returns, take the FIFO at publication, not at preflight. -/
open Fireball.Tier1.Coos.Execution in
theorem publish_after_interrupts (cap : Nat) (f : Frame (G × G) E)
    (events : List E) (owner : E → Option Nat) (handle : G → E → Delivery G F)
    (valid : Fireball.Tier1.InterruptFIFO.Valid cap f.irq.fifo) :
    let atCommit := run cap f (events.map Event.interrupt)
    let result := replaceGuest cap owner atCommit.managed.1 (some atCommit.managed.2)
      atCommit.irq.fifo
    result.1 = some f.managed.2 ∧ Fireball.Tier1.InterruptFIFO.Valid cap result.2 ∧
      dispatch handle (.ready f.managed.2) (result.2.held ++ result.2.fresh) =
        (.ready f.managed.2, []) := by
  dsimp only
  rw [(irq_gap cap f events).2]
  have r := replacement_isolates_interrupts cap owner f.managed.1 f.managed.2 _
    (irq_valid cap f events valid) handle
  exact ⟨r.1, r.2.1, r.2.2.2⟩

end Vsoc

end Fireball.Tier2
