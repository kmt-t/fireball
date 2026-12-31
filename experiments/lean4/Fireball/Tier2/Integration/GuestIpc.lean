import Fireball.Tier1.Interface.IpcChannel
import Fireball.Tier2.Syscall.GuestIpc

namespace Fireball.Tier2

namespace GuestIpc

open Fireball.Tier1.IpcChannel

-- Compose the publication rules with the channel transitions, retaining
-- the exact ledger alongside the guest's observable result.
def start (xs : Ledger) (i : Nat) (stack : List Nat) (out : Nat) : Ledger × Call :=
  let (r, ys) := step xs (.send i)
  let c : Call := ⟨true, stack, out⟩
  (ys, match r with | .busy => finish c (some (.error .busy)) | _ => finish c none)

def advance (s : Ledger × Call) (a : Action) (code : Nat) (failed : Bool) : Ledger × Call :=
  let (r, ys) := step s.1 a
  let c := s.2
  (ys, match r, a with
    | .done, .reply _ => finish c (some (.ok code))
    | .done, .cancel _ => finish c (some (.error (if failed then .recoveryFailed else .cancelled)))
    | _, _ => finish c none)

theorem busy_preserves (x : Entry) (xs : Ledger) (i out : Nat) (st : List Nat) :
    start (x :: xs) i st out = (x :: xs, ⟨false, 10 :: st, out⟩) := by
  exact congrArg (Prod.mk (x :: xs)) (finish_error st out .busy)

theorem receive_still_waits (i code out : Nat) (st : List Nat) (f : Bool) :
    advance (start [] i st out) .receive code f =
      ([(i, .delivered)], ⟨true, st, out⟩) := by
  exact congrArg (Prod.mk [(i, Phase.delivered)]) (wait_preserves ⟨true, st, out⟩)

theorem reply_after_receive (i code out : Nat) (st : List Nat) :
    advance (advance (start [] i st out) .receive code false) (.reply i) code false =
      ([], ⟨false, 0 :: st, code⟩) := by
  rw [receive_still_waits]
  simp only [advance, step, ite_eq_left]
  exact congrArg (Prod.mk ([] : Ledger)) (finish_reply st out code)

theorem cancel_preserves_output (i code out : Nat) (p : Phase) (st : List Nat) (f : Bool) :
    advance ([(i, p)], ⟨true, st, out⟩) (.cancel i) code f =
      ([], ⟨false, (if f then 56 else 11) :: st, out⟩) := by
  simp only [advance, step, ite_eq_left]
  cases f
  · exact congrArg (Prod.mk ([] : Ledger)) (finish_error st out .cancelled)
  · exact congrArg (Prod.mk ([] : Ledger)) (finish_error st out .recoveryFailed)

theorem published_once (xs : Ledger) (c : Call) (h : c.pending = false)
    (a : Action) (code : Nat) (f : Bool) :
    (advance (xs, c) a code f).2 = c := by
  cases a <;> simp [advance, finish, publish, h] <;> split <;> simp_all

end GuestIpc

end Fireball.Tier2
