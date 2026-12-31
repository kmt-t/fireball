import Fireball.Foundation.LoanReuse
import Fireball.Tier1.Core.StaticConfig

namespace Fireball.Tier1

/-! ### 5. SystemService fault isolation (no replay of failed request & peer isolation) -/

inductive ServicePhase where
  | loaded
  | waiting (deadline : Nat)
  | starting
  | running
  | faulted
  deriving DecidableEq, Repr

structure ServiceState where
  pendingReqId : Option Nat
  phase : Option ServicePhase
  deriving DecidableEq, Repr

/-! A fault observer gets the binding for one service lifetime. The supervisor
supplies the policy, current observer and slot. The observer supplies no target. -/
namespace FaultNotice
open Fireball.Access Fireball.Access.Reuse

def report (p : Policy) (observer : Option Nat) (slot : UInt32) (v : View)
    (r : ServiceState) : ServiceState × View :=
  if useView p observer slot v && r.phase == some .running then
    ({ r with phase := some .faulted }, none)
  else (r, v)

theorem stale_preserves (old fresh : Binding) (same : old.slot = fresh.slot)
    (later : List Binding) (p : Policy) (observer : Option Nat) (slot : UInt32)
    (r : ServiceState) :
    let saved := later.foldl (fun v b => detach b.slot v) (detach fresh.slot (some old))
    report p observer slot saved r = (r, saved) := by
  simp only [report, old_view_closed old fresh same later p observer slot,
    Bool.false_and, Bool.false_eq_true, ite_false]

theorem fresh_consumed_once (b : Binding) (views : List View) (p : Policy)
    (observer : Option Nat) (h : allows p observer b.path = true)
    (r : ServiceState) (running : r.phase = some .running) (next : ServiceState) :
    let issued := ((issue b views).head?).join
    let first := report p observer b.slot issued r
    first.1.phase = some .faulted ∧ first.1.pendingReqId = r.pendingReqId ∧
    report p observer b.slot first.2 next = (next, none) := by
  have ok := new_view_authorized b views p observer
  rw [h] at ok
  have accepted : report p observer b.slot ((issue b views).head?).join r =
      ({ r with phase := some .faulted }, none) := by
    simp [report, ok, running]
  simp only [accepted]
  simp [report, useView]

end FaultNotice

abbrev ServiceTable := Nat → ServiceState

def enqueueReq (tbl : ServiceTable) (sid reqId : Nat) : ServiceTable :=
  fun s =>
    if s = sid && (tbl s).phase == some .running && (tbl s).pendingReqId.isNone then
      { pendingReqId := some reqId, phase := some .running }
    else tbl s

def dispatchAt (tbl : ServiceTable) (sid : Nat) : Option Nat :=
  match (tbl sid).phase with
  | some .running => (tbl sid).pendingReqId
  | _ => none

/-- One management decision after cleanup. The manager supplies the remaining
    delays for this failure epoch. No delay remains after the restart limit. -/
def restartAt (tbl : ServiceTable) (sid now : Nat) (delays : List Nat) : ServiceTable :=
  fun s => if s = sid then
    { pendingReqId := none
      phase := match delays with
        | [] => none
        | delay :: _ => some (.waiting (now + delay)) }
    else tbl s

def wakeService (phase : Option ServicePhase) (now : Nat) : Option ServicePhase :=
  match phase with
  | some (.waiting deadline) => if deadline ≤ now then some .starting else phase
  | _ => phase

/-- Completion of the ordinary startup path. Inputs come from the manager. -/
def finishStart (dependencies taskReady initialized : Bool) : ServicePhase :=
  if dependencies && taskReady && initialized then .running else .faulted

theorem running_requires_ready (d t i : Bool) :
    finishStart d t i = .running ↔ d = true ∧ t = true ∧ i = true := by
  cases d <;> cases t <;> cases i <;> decide

/-- A supervisor call owns its continuation. Observation counts cooperative
    resumptions, not elapsed time. No external completion message is consumed. -/
inductive ServiceCall (α : Type) where
  | returned (result : α)
  | suspended (next : ServiceCall α)

def ServiceCall.observe {α : Type} : ServiceCall α → Nat → Option α
  | .returned x, _ => some x
  | .suspended _, 0 => none
  | .suspended next, n + 1 => next.observe n

def superviseCleanup (tbl : ServiceTable) (sid : Nat) (delays : List Nat)
    (cleanup : ServiceCall Nat) (n : Nat) : ServiceTable :=
  match cleanup.observe n with
  | none => tbl
  | some returnedAt => restartAt tbl sid returnedAt delays

def superviseStart (startCall : ServiceCall (Bool × Bool × Bool)) (n : Nat) : ServicePhase :=
  match startCall.observe n with
  | none => .starting
  | some (deps, task, init) => finishStart deps task init

theorem cleanup_pending (tbl : ServiceTable) (sid : Nat) (delays : List Nat)
    (cleanup : ServiceCall Nat) (n t : Nat) (fault : (tbl sid).phase = some .faulted)
    (pending : cleanup.observe n = none) :
    superviseCleanup tbl sid delays cleanup n = tbl ∧
    wakeService (superviseCleanup tbl sid delays cleanup n sid).phase t = some .faulted := by
  simp [superviseCleanup, pending, fault, wakeService]

theorem start_publication (startCall : ServiceCall (Bool × Bool × Bool)) (n : Nat) :
    superviseStart startCall n = .running ↔
      startCall.observe n = some (true, true, true) := by
  cases h : startCall.observe n with
  | none => simp [superviseStart, h]
  | some result =>
    obtain ⟨d, t, i⟩ := result
    simp [superviseStart, h, running_requires_ready]

inductive ServiceLoadResult where
  | success | retry | restart | panic
  deriving DecidableEq, Repr

/-- Preparation never grants IPC access, even with a stale pending slot. -/
def loadPhase (result : ServiceLoadResult) : Option ServicePhase :=
  if result = .success then some .loaded else none

theorem load_unpublished (tbl : ServiceTable) (sid req : Nat) (result : ServiceLoadResult)
    (loaded : (tbl sid).phase = loadPhase result) :
    dispatchAt tbl sid = none ∧ enqueueReq tbl sid req = tbl := by
  constructor
  · cases result <;> simp [dispatchAt, loaded, loadPhase]
  · funext s
    by_cases same : s = sid
    · subst s
      cases result <;> simp [enqueueReq, loaded, loadPhase]
    · simp [enqueueReq, same]

/-- A provider can still be serving an existing user while closed to new users. -/
def canStartService (tbl : ServiceTable) (stopping : Nat → Bool) (sid : Nat)
    (deps : List Nat) : Bool :=
  !stopping sid && deps.all fun d => (tbl d).phase == some .running && !stopping d

theorem stopping_provider_blocks_start (tbl : ServiceTable) (stopping : Nat → Bool)
    (sid d : Nat) (deps : List Nat) (edge : d ∈ deps) (stop : stopping d = true) :
    canStartService tbl stopping sid deps = false := by
  cases h : canStartService tbl stopping sid deps with
  | false => rfl
  | true =>
    simp only [canStartService, Bool.and_eq_true, List.all_eq_true] at h
    have dep := h.2 d edge
    simp [stop] at dep

/-- Eligibility is checked both before invoking startup and upon return.
    A suspended call retains the candidate until it returns. -/
def startPrepared (result : ServiceLoadResult) (before after : Bool)
    (startup : ServiceCall (Bool × Bool × Bool)) (n : Nat) : Option ServicePhase :=
  if loadPhase result = some .loaded ∧ before then
    match startup.observe n with
    | none => some .starting
    | some (deps, task, init) => if after then some (finishStart deps task init) else none
  else none

theorem prepared_running_iff (result : ServiceLoadResult) (before after : Bool)
    (startup : ServiceCall (Bool × Bool × Bool)) (n : Nat) :
    startPrepared result before after startup n = some .running ↔
      result = .success ∧ before = true ∧ after = true ∧
        startup.observe n = some (true, true, true) := by
  cases h : startup.observe n with
  | none => simp [startPrepared, h]
  | some triple =>
    obtain ⟨d, t, i⟩ := triple
    simp [startPrepared, h, loadPhase, running_requires_ready, and_assoc]

theorem provider_stop_prevents_publication (tbl : ServiceTable) (stopping : Nat → Bool)
    (sid d : Nat) (deps : List Nat) (edge : d ∈ deps) (stop : stopping d = true)
    (startup : ServiceCall (Bool × Bool × Bool)) (n : Nat) :
    startPrepared .success true (canStartService tbl stopping sid deps) startup n ≠
      some .running := by
  simp [prepared_running_iff, stopping_provider_blocks_start tbl stopping sid d deps edge stop]

theorem restartAt_discards_failed_request (tbl : ServiceTable) (sid now : Nat)
    (delays : List Nat) :
    (restartAt tbl sid now delays sid).pendingReqId = none ∧
    dispatchAt (restartAt tbl sid now delays) sid = none := by
  cases delays <;> simp [dispatchAt, restartAt]

theorem restartAt_isolates_other_services (tbl : ServiceTable) (sid other now : Nat)
    (delays : List Nat) (hNe : other ≠ sid) :
    restartAt tbl sid now delays other = tbl other := by
  simp [restartAt, hNe]

theorem absent_has_no_restart (tbl : ServiceTable) (sid now later : Nat) :
    wakeService (restartAt tbl sid now [] sid).phase later = none := by
  simp [restartAt, wakeService]

theorem restart_at_deadline (tbl : ServiceTable) (sid now delay t : Nat) (rest : List Nat) :
    wakeService (restartAt tbl sid now (delay :: rest) sid).phase t = some .starting ↔
      now + delay ≤ t := by
  simp [restartAt, wakeService]

theorem cleanup_restart_deadline (tbl : ServiceTable) (sid delay n t : Nat)
    (rest : List Nat) (cleanup : ServiceCall Nat) (fault : (tbl sid).phase = some .faulted) :
    wakeService (superviseCleanup tbl sid (delay :: rest) cleanup n sid).phase t =
      some .starting ↔
    ∃ returnedAt, cleanup.observe n = some returnedAt ∧ returnedAt + delay ≤ t := by
  cases h : cleanup.observe n with
  | none => simp [superviseCleanup, h, fault, wakeService]
  | some now => simp [superviseCleanup, h, restart_at_deadline]

/-- Compose both calls with the timer. The observations are local to each
    invocation. A startup result alone cannot authorize publication. -/
def recoveryPhase (tbl : ServiceTable) (sid delay n t m : Nat) (rest : List Nat)
    (cleanup : ServiceCall Nat) (startup : ServiceCall (Bool × Bool × Bool)) :
    Option ServicePhase :=
  let phase := wakeService (superviseCleanup tbl sid (delay :: rest) cleanup n sid).phase t
  if phase = some .starting then some (superviseStart startup m) else phase

theorem recovery_running_iff (tbl : ServiceTable) (sid delay n t m : Nat)
    (rest : List Nat) (cleanup : ServiceCall Nat) (startup : ServiceCall (Bool × Bool × Bool))
    (fault : (tbl sid).phase = some .faulted) :
    recoveryPhase tbl sid delay n t m rest cleanup startup = some .running ↔
    (∃ returnedAt, cleanup.observe n = some returnedAt ∧ returnedAt + delay ≤ t) ∧
      startup.observe m = some (true, true, true) := by
  unfold recoveryPhase
  dsimp only
  rw [← cleanup_restart_deadline tbl sid delay n t rest cleanup fault]
  split
  · rename_i due
    simp [due, start_publication]
  · rename_i early
    simp only [early, false_and, iff_false]
    cases h : cleanup.observe n with
    | none => simp [superviseCleanup, h, fault, wakeService]
    | some now =>
      simp [superviseCleanup, h, restartAt, wakeService]
      split <;> simp

/-- Complete only a due attempt. Preserve the pending slot so that a missed
    cleanup would be visible when dispatch resumes. -/
def completeAttempt (r : ServiceState) (t : Nat) (deps task init : Bool) : ServiceState :=
  if wakeService r.phase t = some .starting then
    { r with phase := some (finishStart deps task init) }
  else r

theorem restart_accepts_next_request (tbl : ServiceTable) (sid now delay t next : Nat)
    (rest : List Nat) (due : now + delay ≤ t) :
    let plan := restartAt tbl sid now (delay :: rest)
    let after : ServiceTable := fun s =>
      if s = sid then completeAttempt (plan s) t true true true else plan s
    dispatchAt after sid = none ∧ dispatchAt (enqueueReq after sid next) sid = some next := by
  simp [dispatchAt, enqueueReq, completeAttempt, finishStart, restartAt, wakeService, due]

/-- No recovery attempt can redispatch the old operation, even after its
    external effect has been recorded. A later submission is a separate event. -/
theorem no_dispatch_during_recovery (tbl : ServiceTable) (sid now : Nat)
    (delays : List Nat) (t : Nat) (deps task init : Bool) :
    let plan := restartAt tbl sid now delays
    let after : ServiceTable := fun s =>
      if s = sid then completeAttempt (plan s) t deps task init else plan s
    dispatchAt after sid = none := by
  cases delays with
  | nil => simp [restartAt, completeAttempt, wakeService, dispatchAt]
  | cons delay rest =>
    by_cases due : now + delay ≤ t
    · simp [restartAt, completeAttempt, wakeService, dispatchAt, due, finishStart]
      split <;> rfl
    · simp [restartAt, completeAttempt, wakeService, dispatchAt, due]

/-- A healthy service cannot be overwritten while busy with an active request. -/
theorem enqueueReq_preserves_busy_slot (tbl : ServiceTable) (sid reqId existing : Nat)
    (hBusy : (tbl sid).pendingReqId = some existing) :
    (enqueueReq tbl sid reqId sid).pendingReqId = some existing := by
  simp [enqueueReq, hBusy]

/-! Normal shutdown. Each entry denotes one live IPC transaction, including
requests still waiting for delivery. IDs here denote execution instances. -/
structure Transaction where
  sender : Nat
  receiver : Nat
  deriving DecidableEq

def Transaction.involves (t : Transaction) (sid : Nat) : Bool :=
  t.sender == sid || t.receiver == sid

/-- Local checks after the supervisor has selected an eligible service. -/
def retire (r : ServiceState) (sid : Nat) (live : List Transaction) : ServiceState :=
  if r.phase == some .running && r.pendingReqId.isNone && !(live.any (·.involves sid))
    then { r with phase := none }
  else r

theorem normal_stop_drained (r : ServiceState) (sid : Nat) (live : List Transaction)
    (hs : r.phase = some .running) :
    (retire r sid live).phase = none ↔
      r.pendingReqId = none ∧ ∀ t ∈ live, t.sender ≠ sid ∧ t.receiver ≠ sid := by
  simp [retire, hs, List.any_eq_false, Transaction.involves]
  split <;> simp_all

/-- Apply the local retirement decision to the selected execution slot. -/
def retireAt (tbl : ServiceTable) (sid : Nat) (live : List Transaction) : ServiceTable :=
  fun i => if i = sid then retire (tbl sid) sid live else tbl i

theorem retire_local (tbl : ServiceTable) (sid : Nat) (live : List Transaction)
    (running : (tbl sid).phase = some .running)
    (retired : (retire (tbl sid) sid live).phase = none) :
    (retireAt tbl sid live sid).phase = none ∧
      (∀ i, i ≠ sid → retireAt tbl sid live i = tbl i) ∧
      ∀ t ∈ live, retireAt tbl sid live t.sender = tbl t.sender ∧
        retireAt tbl sid live t.receiver = tbl t.receiver := by
  have other : ∀ i, i ≠ sid → retireAt tbl sid live i = tbl i := by
    intro i hi
    simp [retireAt, hi]
  refine ⟨by simpa [retireAt] using retired, other, ?_⟩
  have drained := ((normal_stop_drained _ _ _ running).mp retired).2
  intro t ht
  obtain ⟨hs, hr⟩ := drained t ht
  exact ⟨other _ hs, other _ hr⟩

/-- Individual stop scans forward declarations without building a user list. -/
def hasUser (tbl : ServiceTable) (deps : Nat → List Nat) (order : List Nat) (sid : Nat) :=
  order.any fun u => (tbl u).phase.isSome && (deps u).contains sid

theorem hasUser_iff (tbl : ServiceTable) (deps : Nat → List Nat) (order : List Nat) (sid : Nat) :
    hasUser tbl deps order sid = true ↔
      ∃ u ∈ order, (tbl u).phase ≠ none ∧ sid ∈ deps u := by
  simp [hasUser, List.any_eq_true, Option.isSome_iff_ne_none]

def stopOne (tbl : ServiceTable) (deps : Nat → List Nat) (order : List Nat)
    (sid : Nat) (live : List Transaction) :=
  if hasUser tbl deps order sid then tbl sid else retire (tbl sid) sid live

theorem dependency_survives (tbl : ServiceTable) (sid user : Nat) (live : List Transaction)
    (deps : Nat → List Nat) (order : List Nat) (row : user ∈ order)
    (edge : sid ∈ deps user) (present : (tbl user).phase ≠ none) :
    stopOne tbl deps order sid live = tbl sid := by
  have held : hasUser tbl deps order sid = true :=
    (hasUser_iff ..).mpr ⟨user, row, present, edge⟩
  simp [stopOne, held]

/-- A recovery attempt with a remaining delay keeps the dependency across
    suspended calls, timer wait and publication, even while IPC is closed. -/
theorem recovery_keeps_dependency (tbl current : ServiceTable) (sid user : Nat)
    (live : List Transaction) (deps : Nat → List Nat) (order : List Nat)
    (row : user ∈ order) (edge : sid ∈ deps user)
    (delay n t m : Nat) (rest : List Nat) (cleanup : ServiceCall Nat)
    (startup : ServiceCall (Bool × Bool × Bool)) (fault : (tbl user).phase = some .faulted)
    (observed : (current user).phase =
      recoveryPhase tbl user delay n t m rest cleanup startup) :
    stopOne current deps order sid live = current sid := by
  apply dependency_survives current sid user live deps order row edge
  rw [observed]
  cases h : cleanup.observe n with
  | none => simp [recoveryPhase, superviseCleanup, h, fault, wakeService]
  | some now =>
    simp [recoveryPhase, superviseCleanup, h, restartAt, wakeService]
    split <;> simp

/-- Global shutdown stops at the first unfinished row, including suspended
    startup and cleanup. It never skips a busy service to try another. -/
def nextToStop (tbl : ServiceTable) (order : List Nat) :=
  order.reverse.find? fun u => (tbl u).phase.isSome

theorem reverse_stop_no_user (tbl : ServiceTable) (deps : Nat → List Nat)
    (order : List Nat) (sid : Nat) (registry : List Nat)
    (built : StaticConfig.Service.generate deps registry = some order)
    (next : nextToStop tbl order = some sid) : hasUser tbl deps registry sid = false := by
  have ok := StaticConfig.Service.generate_sound built
  obtain ⟨_, done, rest, atRow, gone⟩ := List.find?_eq_some_iff_append.mp next
  apply List.any_eq_false.mpr
  intro u row
  by_cases edge : sid ∈ deps u
  · have absent := gone u (ok.users_before_provider atRow (ok.complete.mem_iff.mp row) edge)
    simp at absent
    simp [absent]
  · simp [edge]

theorem reverse_stop_agrees (tbl : ServiceTable) (deps : Nat → List Nat)
    (order : List Nat) (sid : Nat) (live : List Transaction)
    (registry : List Nat) (built : StaticConfig.Service.generate deps registry = some order)
    (next : nextToStop tbl order = some sid) :
    stopOne tbl deps registry sid live = retire (tbl sid) sid live := by
  simp [stopOne, reverse_stop_no_user tbl deps order sid registry built next]

/-- The normal IPC admission rule for a published destination, also for a cached handle.
    Authorization and an available destination slot are checked separately. -/
def acceptTransaction (dst : ServiceState) (t : Transaction) (live : List Transaction) :=
  if dst.phase == some .running then t :: live else live

theorem send_before_exit (r : ServiceState) (sid peer : Nat) (live : List Transaction)
    (h : r.phase = some .running) :
    retire r sid (acceptTransaction r ⟨peer, sid⟩ live) = r := by
  simp [acceptTransaction, h, retire, Transaction.involves]

theorem exit_before_send (r : ServiceState) (sid : Nat) (live : List Transaction)
    (h : (retire r sid live).phase = none) (peer : Nat) :
    acceptTransaction (retire r sid live) ⟨peer, sid⟩ live = live := by
  simp [acceptTransaction, h]

theorem nested_call_during_exit (client core hal : Nat) :
    let r : ServiceState := ⟨none, some .running⟩
    let outer : Transaction := ⟨client, core⟩
    let inner : Transaction := ⟨core, hal⟩
    let a := retire r core [outer]
    let b := if a.phase.isSome then r else retire r hal [outer]
    let nested := acceptTransaction b inner [outer]
    let afterInner := nested.erase inner
    let afterOuter := afterInner.erase outer
    let retired := retire a core afterOuter
    a.phase = some .running ∧ nested = [inner, outer] ∧
    retire a core afterInner = a ∧ retired.phase = none ∧
    (retire b hal afterOuter).phase = none := by
  simp [retire, Transaction.involves, acceptTransaction]

end Fireball.Tier1
