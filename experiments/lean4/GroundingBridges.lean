import Fireball.Tier3.Integration.JitDispatch

/-! Regression checks for the original review statement and TEST-OBS-12. -/
namespace Fireball.GroundingBridges
open Tier2 Tier2.RuntimeObservability Tier3

example (s : BackedgeState) (h : s.valid) (c : GuestCall.Chain) :
    let leaf := (GuestCall.flatten c).1
    yieldEvents (stepBackedge s true).yielded .backedge c =
      if s.count + 1 = s.threshold then [(leaf.moduleId, leaf.pc, YieldReason.backedge)] else [] := Backedge.backedgeEvents s h c

-- Internal backedges and explicit yields are consumed. A debugger pause has
-- no yield candidate. Repeated pending IPC returns must not be deduplicated.
example (c : GuestCall.Chain) :
    let leaf := (GuestCall.flatten c).1
    let event := fun why : YieldReason => (leaf.moduleId, leaf.pc, why)
    let inputs : List YieldBoundary :=
      [⟨c, some .backedge, true⟩, ⟨c, some .explicitCall, true⟩, ⟨c, none, false⟩,
       ⟨c, some .ipcWait, true⟩, ⟨c, some .ipcWait, true⟩, ⟨c, some .stepLimit, true⟩,
       ⟨c, some .backedge, false⟩, ⟨c, some .explicitCall, false⟩]
    inputs.flatMap YieldBoundary.events =
      [event .ipcWait, event .ipcWait, event .stepLimit, event .backedge, event .explicitCall] := by
  dsimp only
  rw [YieldBoundary.trace_eq]
  rfl

#print axioms Backedge.backedgeEvents
#print axioms Backedge.landingEvents
#print axioms YieldBoundary.trace_eq

end Fireball.GroundingBridges
