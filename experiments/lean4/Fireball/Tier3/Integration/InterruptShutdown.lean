import Fireball.Tier1.Core.Execution
import Fireball.Tier1.Core.InterruptFIFO

namespace Fireball.Tier3

/-! Normal system shutdown. The FIFO only accounts for records. The physical
    source controls which actions can produce them. Counts are observations
    of service retirements and active ISRs, not new kernel storage. -/
namespace InterruptShutdown
open Fireball.Tier1.InterruptFIFO

inductive Phase where
  | serving (liveServices activeISR : Nat)
  | masked (activeISR : Nat)
  | shutdown

inductive Action (E : Type) where
  | serviceRetired
  | enterISR
  | maskSources
  | finishISR (event : E)
  | stopKernel

variable {E : Type}

/-- Disabled inputs stutter. Only an ISR that already entered may publish
    after masking. The final return precedes reclamation. -/
def advance (cap : Nat) (s : Phase × State E) (a : Action E) : Phase × State E :=
  match s.1, a with
  | .serving (n+1) k, .serviceRetired => (.serving n k, s.2)
  | .serving n k, .enterISR => (.serving n (k+1), s.2)
  | .serving 0 k, .maskSources => (.masked k, s.2)
  | .serving n (k+1), .finishISR e => (.serving n k, step cap s.2 (.offer e))
  | .masked (k+1), .finishISR e => (.masked k, step cap s.2 (.offer e))
  | .masked 0, .stopKernel => (.shutdown, step cap s.2 .discardAll)
  | _, _ => s

theorem mask_requires_services (cap n k : Nat) (q : State E) :
    (advance cap (.serving n k, q) .maskSources).1 = .masked k ↔ n = 0 := by
  cases n <;> simp [advance]

theorem masked_blocks_entry (cap k : Nat) (q : State E) :
    advance cap (.masked k, q) .enterISR = (.masked k, q) := by
  cases k <;> rfl

theorem shutdown_requires_quiescence (cap : Nat) (p : Phase) (q : State E)
    (live : p ≠ .shutdown) (a : Action E) :
    (advance cap (p, q) a).1 = .shutdown ↔ p = .masked 0 ∧ a = .stopKernel := by
  cases p with
  | shutdown => contradiction
  | serving n k => cases n <;> cases k <;> cases a <;> simp [advance]
  | masked k => cases k <;> cases a <;> simp [advance]

theorem shutdown_irreversible (cap : Nat) (q : State E) (later : List (Action E)) :
    later.foldl (advance cap) (advance cap (.masked 0, q) .stopKernel) =
      (.shutdown, step cap q .discardAll) := by
  induction later with
  | nil => rfl
  | cons a tail ih => cases a <;> exact ih

theorem last_isr_accounted (cap : Nat) (q : State E) (event : E) (valid : Valid cap q) :
    let pending := advance cap (.masked 1, q) .stopKernel
    let completed := advance cap pending (.finishISR event)
    let final := advance cap completed .stopKernel
    pending = (.masked 1, q) ∧ final.1 = .shutdown ∧ Valid cap final.2 ∧
      final.2.size = 0 ∧ final.2.slots = [] ∧ final.2.attempts = q.attempts + 1 ∧
      final.2.drops = q.drops + q.size + 1 := by
  refine ⟨rfl, rfl, valid_step cap _ .discardAll (valid_step cap q (.offer event) valid),
    rfl, rfl, ?_⟩
  change (step cap q (.offer event)).attempts = _ ∧
    (step cap q (.offer event)).drops + (step cap q (.offer event)).size = _
  by_cases room : q.held.length + q.fresh.length < cap <;>
    simp [step, State.size, room] <;> omega

/-- Task-only management cannot execute on the same core during an ISR.
    Nested interrupts remain enabled. Disabled inputs stutter as in advance. -/
def sameCore (cap : Nat) (s : Phase × State E) (a : Action E) : Phase × State E :=
  match s.1, a with
  | _, .enterISR | _, .finishISR _ => advance cap s a
  | .serving _ (_+1), _ | .masked (_+1), _ => s
  | _, _ => advance cap s a

open Fireball.Tier1.Coos.Execution in
theorem same_core_publication (cap n : Nat) (q : Notifications E) (e : E) :
    sameCore cap (sameCore cap (.serving n 0, q.fifo) .enterISR) (.finishISR e) =
      (.serving n 0, (notify cap q e).fifo) := by
  rw [notify_fifo]
  cases n <;> rfl

private def quiescentMask : Phase → Prop
  | .masked k => k = 0
  | _ => True

private theorem preserve_mask (cap : Nat) (s : Phase × State E) (a : Action E)
    (h : quiescentMask s.1) : quiescentMask (sameCore cap s a).1 := by
  obtain ⟨p, q⟩ := s
  cases p with
  | serving n k =>
    cases n <;> cases k <;> cases a <;> simp [sameCore, advance, quiescentMask]
  | masked k =>
    change k = 0 at h
    subst k
    cases a <;> simp [sameCore, advance, quiescentMask]
  | shutdown => cases a <;> simp [sameCore, advance, quiescentMask]

theorem same_core_masked (cap n k : Nat) (q : State E) (actions : List (Action E))
    (masked : (actions.foldl (sameCore cap) (.serving n 0, q)).1 = .masked k) :
    k = 0 := by
  have endState := List.foldlRecOn (motive := fun s : Phase × State E => quiescentMask s.1)
    actions (sameCore cap) (b := (.serving n 0, q)) trivial
    (fun s h a _ => preserve_mask cap s a h)
  rw [masked] at endState
  exact endState

example (cap : Nat) (q : State E) :
    advance cap (.serving 0 1, q) .maskSources = (.masked 1, q) ∧
    sameCore cap (.serving 0 1, q) .maskSources = (.serving 0 1, q) := ⟨rfl, rfl⟩

end InterruptShutdown

end Fireball.Tier3
