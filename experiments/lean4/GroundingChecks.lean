import Fireball.Foundation.MemoryIsolation
import Fireball.Tier2.Integration.GuestRestart
import Fireball.Tier2.Syscall.GuestIpc
import Fireball.Tier2.Observability.Events
import Fireball.Tier3.Plugins.Jit.Yield
import Fireball.Tier3.Plugins.GuestProfiler

/-! Review examples. Independent parameters are varied deliberately.
These are not claims about reachable implementation states. -/
namespace Fireball.GroundingChecks

open MemoryIsolation in
theorem differentInterval :
    prepare .newLoan (fun _ => 37) 0 1 1 ≠ prepare .newLoan (fun _ => 92) 0 1 1 ∧
    prepare .newLoan (fun _ => 37) 1 1 1 = prepare .newLoan (fun _ => 92) 1 1 1 := by
  decide

open Tier2.GuestIpc in
theorem unboundReply :
    let p : Pair := ⟨1090519040, 1⟩
    let grant : U32 → U32 := fun _ => 2
    wellTyped p = true ∧ decode (replyWire grant [p] 0).1 = some [refresh grant p] ∧
    authorized (fun _ => none) (some 0) (refresh grant p) = false := by
  exact ⟨rfl, decode_encode _, rfl⟩

open Tier2.GuestRestart in
theorem separateRegistration :
    (requestExit .reset true true false none 0 []).1 = .accepted ∧
    afterExit (fun _ => some ()) some
      (fun g => (registerGuest true g (fun x => (x, some x))).2) = none := by
  exact ⟨rfl, rfl⟩

open Tier2 Tier2.RuntimeObservability Tier3 in
theorem returnedFlag (c : GuestCall.Chain) :
    (stepBackedge ⟨0, 1, false⟩ true).yielded = true ∧
    yieldEvents false .backedge c = [] ∧
    (yieldEvents true .backedge c).length = 1 := by
  refine ⟨rfl, (yield_at_leaf c _).2, ?_⟩
  rw [(yield_at_leaf c .backedge).1]
  rfl

open Tier3.GuestProfiler in
theorem nestedUpdates (a b : Call) :
    scan elapsed [] [.enter a 0, .enter b 1, .leave b 3, .leave a 5] =
      [.skip, .skip, .completed b.1 (some a.1) 2 2, .completed a.1 none 5 3] ∧
    ([⟨0,5,[2]⟩, ⟨1,2,[]⟩] : List Span).foldl addSpan (0,0) = (7,5) := by
  constructor
  · simp [scan, step, credit, elapsed, period]
  · rfl

end Fireball.GroundingChecks
