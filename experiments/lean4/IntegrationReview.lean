import Fireball.Tier1.Interface.IpcMessage
import Fireball.Tier2.Integration.GuestIpc
import Fireball.Tier2.Integration.GuestRestart
import Fireball.Tier3.Integration.JitDispatch
import Fireball.Tier3.Plugins.Jit.Cache

/-! Integration review probes. These compare projections, not reachable TS states.
    Run with lake env lean IntegrationReview.lean outside the Fireball library. -/
namespace Fireball.IntegrationReview
open Tier1 Tier2

section
open IpcChannel GuestIpc

-- The same waiting ledger is observed by both sides. Delivery alone keeps the call pending.
theorem assignedDelivery {c : StaticConfig.Config} {s role ch : Nat}
    (lookup : StaticConfig.lookup c s role = some ch) (owner : Nat → Option Nat)
    (t : Receiver) (i code out : Nat) (st : List Nat) (f : Bool) :
    (receiveBound c owner t ch (start [] i st out).1 = (.done, [(i, .delivered)]) ∧
      advance (start [] i st out) .receive code f = ([(i, .delivered)], ⟨true, st, out⟩)) ↔
    t.assigned = some s ∧ owner s = some t.task := by
  rw [and_iff_left (receive_still_waits i code out st f)]
  exact receive_waiting_iff lookup owner t i

-- Without the guard the ledger projection cannot distinguish an unassigned receiver.
example (c : StaticConfig.Config) (owner : Nat → Option Nat) (ch : Nat) :
    receiveBound c owner ⟨2, none⟩ ch (start [] 42 [] 9).1 = (.reject, [(42, .waiting)]) ∧
    advance (start [] 42 [] 9) .receive 0 false = ([(42, .delivered)], ⟨true, [], 9⟩) :=
  ⟨rfl, receive_still_waits ..⟩

-- A request number and a message allocation are different identifiers.
example : IpcMessage.step ⟨7, 1, 2, .handling, none⟩ (.reply 2 7 0xffffffff) = none ∧
    advance (advance (start [] 42 [] 9) .receive 0xffffffff false) (.reply 42) 0xffffffff false =
      ([], ⟨false, [0], 0xffffffff⟩) :=
  ⟨rfl, reply_after_receive ..⟩

-- The same code is observed on both sides after validation. The two identifiers
-- remain separate. This alone cannot prove which allocation belongs to a request.
theorem replyCode (i key sender receiver code out : Nat) (st : List Nat)
    (valid : code < 0xffffffff) :
    IpcMessage.step ⟨key, sender, receiver, .handling, none⟩ (.reply receiver key code) =
      some ⟨key, sender, receiver, .replyFlight, some code⟩ ∧
    advance (advance (start [] i st out) .receive code false) (.reply i) code false =
      ([], ⟨false, 0 :: st, code⟩) := by
  exact ⟨by simp [IpcMessage.step, valid], reply_after_receive ..⟩

-- Same cancellation and same output, two distinct results if recovery is unconstrained.
example (p : Phase) :
    let s : Ledger × Call := ([(42, p)], ⟨true, [], 9⟩)
    advance s (.cancel 42) 0 false = ([], ⟨false, [11], 9⟩) ∧
    advance s (.cancel 42) 0 true = ([], ⟨false, [56], 9⟩) :=
  ⟨cancel_preserves_output 42 0 9 p [] false, cancel_preserves_output 42 0 9 p [] true⟩

-- A settled call is stable for any observed result, independently of the channel.
theorem settled (c : Call) (h : c.pending = false) (r : Option (Except Failure Nat)) :
    finish c r = c := by
  cases r with
  | none => rfl
  | some r => cases r <;> simp [finish, publish, h]

example (xs : Ledger) (c : Call) (h : c.pending = false)
    (a : Action) (code : Nat) (f : Bool) :
    (advance (xs, c) a code f).2 = c := by
  unfold advance
  cases step xs a with
  | mk result ys => cases result <;> cases a <;> simp only [settled c h]

end

section
open GuestRestart

-- WASI's authenticated first exit uses the same live transaction list as SYS_HALT.
theorem firstExit (boot stopping : Bool) (id : Nat) (live : List Transaction) (code : UInt32) :
    (requestExit .halt boot true stopping none id live).1 = .accepted ↔
    procExit id live code = .exited code := by
  rw [exit_accepted_iff, proc_exit_iff]
  simp

example : (requestExit .halt true true false (some .halt) 1 []).1 = .busy ∧
    procExit 1 [] 0 = .exited 0 := by
  exact ⟨rfl, (proc_exit_iff ..).mpr ⟨(halt_iff ..).mpr (by simp), rfl⟩⟩

end

section
open Tier3 TraceExit

-- A surviving slot is insufficient if the separate block reference is disabled.
example :
    let cache := unlinkAndRotate [⟨0, .active, some 1⟩, ⟨1, .warm, none⟩]
    let blocks : Nat → Branch.Block := fun _ => ⟨0, 1, 0, 0, 0⟩
    cache = [⟨0, .warm, some 1⟩, ⟨1, .oldest, none⟩] ∧
    (linked blocks (fun _ => 7) 1 [] 0).action = .trace 1 ∧
    (unlinked blocks (fun _ => 255) ⟨2, 255⟩ [] 0 (.head 7)).action = .interpret := by
  exact ⟨rfl, rfl, rfl⟩

end

#print axioms assignedDelivery
#print axioms replyCode
#print axioms settled
#print axioms firstExit
end Fireball.IntegrationReview
