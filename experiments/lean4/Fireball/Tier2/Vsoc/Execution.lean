import Fireball.Tier2.Interpreter.Frame
import Fireball.Tier2.Vsoc.Lifecycle

namespace Fireball.Tier2

/-! A published execution fault belongs to the vSoC, independently of COOS.
    Guest captures the published context, memory and registry. Fault captures
    the first diagnostic. A failed first load publishes neither. -/
namespace Vsoc

inductive State (Guest Fault : Type) where
  | empty
  | ready (guest : Guest)
  | trapped (guest : Guest) (cause : Fault)
  | destroyed

/-- Ordinary operations exclude the supervisor's recovery and destruction.
    All execution paths, including stepping and interrupt handlers, can
    transform a ready guest and may themselves produce a fault. -/
inductive Request (Guest Fault : Type) where
  | load (candidate : Option Guest)
  | run (execute : Guest → Guest × Option Fault)
  | inspect

variable {G F : Type}

def step (state : State G F) (req : Request G F) : State G F :=
  match req with
  | .inspect => state
  | .load candidate =>
    match state with
    | .empty => (commitGuest none candidate).elim .empty State.ready
    | .ready g => .ready ((commitGuest (some g) candidate).getD g)
    | _ => state
  | .run execute =>
    match state with
    | .ready g =>
      let (next, fault) := execute g
      fault.elim (.ready next) (.trapped next)
    | _ => state

theorem trap_preserved (guest : G) (cause : F) (requests : List (Request G F)) :
    requests.foldl step (.trapped guest cause) = .trapped guest cause := by
  induction requests with
  | nil => rfl
  | cons req rest ih => cases req <;> exact ih

theorem propagated_fault_preserved (guest : G) (chain : GuestCall.Chain)
    (code : Nat) (reason : String) (requests : List (Request G GuestCall.Fault)) :
    requests.foldl step (.trapped guest (GuestCall.unwind code reason chain).1) =
      .trapped guest (GuestCall.capture (GuestCall.flatten chain).1 code reason) := by
  rw [trap_preserved, GuestCall.one_trap]

theorem retry_initial_load (g : G) (start : G → Option G) (failed : start g = none)
    (next : G) :
    step (step (.empty : State G F) (.load (prepareGuest (some g) start))) (.load (some next)) =
      .ready next := by
  rw [show prepareGuest (some g) start = none from failed]
  rfl

def recover (clear : G → G) : State G F → State G F
  | .trapped g _ => .ready (clear g)
  | other => other

theorem recover_then_run (g : G) (cause : F) (clear : G → G) (execute : G → G × Option F)
    (next : G) (ok : execute (clear g) = (next, none)) :
    step (recover clear (.trapped g cause)) (.run execute) = .ready next := by
  simp [recover, step, ok]

/-- TEST-VSOC-82. A published guest includes its cursor and observation history.
    Only a suspended entry retains its invocation identity. -/
inductive EntryResult (G F : Type) where
  | suspended (guest : G)
  | completed (guest : G)
  | trapped (guest : G) (cause : F)

/-- A resume or single step may run arbitrary guest effects under the active
    identity. The cursor alone does not authorize either request. -/
def continueEntry (state : State (Option Nat × G) F) (execute : Nat → G → EntryResult G F) :
    State (Option Nat × G) F :=
  step state (.run fun
    | (none, g) => ((none, g), none)
    | (some entry, g) =>
      match execute entry g with
      | .suspended next => ((some entry, next), none)
      | .completed next => ((none, next), none)
      | .trapped next cause => ((none, next), some cause))

theorem recovery_revokes_resume (entry : Nat) (g failed : G) (cause : F)
    (execute : Nat → G → EntryResult G F) (fault : execute entry g = .trapped failed cause)
    (clear : G → G) (requests : List (Nat → G → EntryResult G F)) :
    let trapped := continueEntry (.ready (some entry, g)) execute
    let recovered := recover (Prod.map id clear) trapped
    requests.foldl continueEntry recovered = .ready (none, clear failed) := by
  have lost : continueEntry (.ready (some entry, g)) execute = .trapped (none, failed) cause := by
    simp [continueEntry, step, fault]
  simp only [lost, recover]
  induction requests with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem suspended_entry_resumes (entry : Nat) (g paused done : G)
    (first next : Nat → G → EntryResult G F)
    (stop : first entry g = .suspended paused) (finish : next entry paused = .completed done) :
    continueEntry (continueEntry (.ready (some entry, g)) first) next = .ready (none, done) := by
  simp [continueEntry, step, stop, finish]

/-- A whole event path ends in a normal result, refusal before entry, or
    a fault with the guest state *after* the handler's writes. -/
inductive Delivery (G F : Type) where
  | refused
  | returned (guest : G)
  | trapped (guest : G) (cause : F)

variable {E : Type}

def dispatch (handle : G → E → Delivery G F) :
    State G F → List E → State G F × List E
  | .ready g, event :: rest =>
    match handle g event with
    | .refused => dispatch handle (.ready g) rest
    | .returned next => dispatch handle (.ready next) rest
    | .trapped next cause => (.trapped next cause, rest)
  | state, pending => (state, pending)

theorem handler_trap_stops (handle : G → E → Delivery G F) (g next : G)
    (event : E) (rest : List E) (cause : F)
    (fault : handle g event = .trapped next cause) :
    dispatch handle (.ready g) (event :: rest) = (.trapped next cause, rest) := by
  simp [dispatch, fault]

theorem handler_trap_preserved (handle : G → E → Delivery G F) (g next : G)
    (event : E) (rest : List E) (cause : F) (requests : List (Request G F))
    (fault : handle g event = .trapped next cause) :
    let result := dispatch handle (.ready g) (event :: rest)
    dispatch handle (requests.foldl step result.1) result.2 = (.trapped next cause, rest) := by
  rw [handler_trap_stops handle g next event rest cause fault]
  simp [trap_preserved, dispatch]

theorem refused_before_entry (handle : G → E → Delivery G F) (g : G)
    (event : E) (rest : List E) (refusal : handle g event = .refused) :
    dispatch handle (.ready g) (event :: rest) = dispatch handle (.ready g) rest := by
  simp [dispatch, refusal]

end Vsoc

end Fireball.Tier2
