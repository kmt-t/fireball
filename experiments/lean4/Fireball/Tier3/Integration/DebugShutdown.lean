import Fireball.Tier1.Core.InterruptFIFO
import Fireball.Tier3.Integration.InterruptShutdown

namespace Fireball.Tier3

namespace DebugShutdown
open Fireball.Tier1.InterruptFIFO
open InterruptShutdown

-- TEST-DBG-28. A pending close transfers the unsent bytes to the transport.
-- It does not retain the guest or the right to resume a kernel task.
inductive Close where
  | complete
  | pending
  | failed

inductive Session where
  | attached
  | closing (writeFailed : Bool)
  | detached (writeFailed : Bool) (status : Close)

variable {E : Type}
abbrev System (E : Type) := Session × (Phase × State E)

inductive Event where
  | flush (result : Except Unit Unit)
  | close (status : Close)
  | reclaim
  | settled (result : Except Unit Unit)

def didFail : Except Unit Unit → Bool
  | .ok _ => false
  | .error _ => true

def stepSystem (cap : Nat) (s : System E) : Event → System E
  | .flush result =>
    match s.1 with
    | .attached => (.closing (didFail result), s.2)
    | _ => s
  | .close status =>
    match s.1 with
    | .closing failed => (.detached failed status, s.2)
    | _ => s
  | .reclaim =>
    match s.1 with
    | .detached .. => (s.1, advance cap s.2 .stopKernel)
    | _ => s
  | .settled result =>
    match s.1 with
    | .detached failed .pending =>
      (.detached failed (if didFail result then .failed else .complete), s.2)
    | _ => s

def dispose (cap : Nat) (s : System E) (write : Except Unit Unit) (close : Close) : System E :=
  [Event.flush write, .close close, .reclaim].foldl (stepSystem cap) s

-- The kernel's existing service/ISR barrier still applies. Neither a failed
-- write nor an unresolved close can short-circuit reclamation at that barrier.
theorem reclaim_after_transport (cap : Nat) (q : State E) (valid : Valid cap q)
    (write : Except Unit Unit) (close : Close) :
    let final := dispose cap (.attached, .masked 0, q) write close
    final.1 = .detached (didFail write) close ∧ final.2.1 = .shutdown ∧
      Valid cap final.2.2 ∧ final.2.2.size = 0 ∧ final.2.2.slots = [] ∧
      final.2.2.drops = q.drops + q.size := by
  exact ⟨rfl, rfl, valid_step cap q .discardAll valid, rfl, rfl, rfl⟩

theorem dispose_once (cap : Nat) (q : State E) (failed : Bool) (status : Close)
    (write : Except Unit Unit) (close : Close) :
    let done : System E := (.detached failed status, .shutdown, q)
    dispose cap done write close = done := by rfl

theorem late_failure_local (cap : Nat) (k : Phase × State E) (failed : Bool) :
    stepSystem cap (.detached failed .pending, k) (.settled (.error ())) =
      (.detached failed .failed, k) := by rfl

end DebugShutdown

end Fireball.Tier3
