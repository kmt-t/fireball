import Fireball.StaticConfig
import Fireball.LoanReuse

/-
  Fireball.Tier1: Mathlib-independent Lean 4 formal invariants for Tier 1
  fixed-capacity containers, COOS handoff bound, IPC single-owner SHM transfer,
  and system service fault isolation (no replay of failed requests).
-/
namespace Fireball.Tier1

/-! ### 1. Fixed-capacity BumpArena -/

structure BumpArena where
  cap  : Nat
  used : Nat
  inv  : used ≤ cap

def BumpArena.empty (cap : Nat) : BumpArena :=
  { cap, used := 0, inv := Nat.zero_le cap }

def BumpArena.alloc (a : BumpArena) (size : Nat) : Option (Nat × BumpArena) :=
  if h : a.used + size ≤ a.cap then
    some (a.used, { a with used := a.used + size, inv := h })
  else
    none

def BumpArena.reset (a : BumpArena) : BumpArena :=
  { a with used := 0, inv := Nat.zero_le a.cap }

theorem bump_alloc_non_overlapping (a a' : BumpArena) (size offset : Nat)
    (h : a.alloc size = some (offset, a')) :
    offset = a.used ∧ offset + size = a'.used ∧ a'.used ≤ a.cap := by
  unfold BumpArena.alloc at h
  split at h
  · case isTrue hFit =>
    cases h
    exact ⟨rfl, rfl, hFit⟩
  · case isFalse => cases h

theorem bump_reset_zero (a : BumpArena) : a.reset.used = 0 := rfl

example : ((BumpArena.empty 16).alloc 8).isSome = true := by decide
example : ((BumpArena.empty 16).alloc 17).isNone = true := by decide

namespace Metadata
open Fireball.Access Fireball.Access.Reuse

/-- Each demand includes the alignment padding at that step. The cursor
    belongs to the whole runtime, not to an individual module. -/
def reserve (a : BumpArena) : List Nat → Option BumpArena
  | [] => some a
  | size :: rest => (a.alloc size).bind (fun r => reserve r.2 rest)

theorem reserve_usage (sizes : List Nat) (a b : BumpArena)
    (ok : reserve a sizes = some b) :
    b.cap = a.cap ∧ b.used = a.used + sizes.sum := by
  induction sizes generalizing a with
  | nil => simp [reserve] at ok; subst b; simp
  | cons size rest ih =>
    simp only [reserve, BumpArena.alloc] at ok
    split at ok
    · simp only [Option.bind_some] at ok
      simpa [Nat.add_assoc] using ih _ ok
    · contradiction

theorem reserve_iff (a : BumpArena) (sizes : List Nat) :
    (∃ b, reserve a sizes = some b) ↔ a.used + sizes.sum ≤ a.cap := by
  induction sizes generalizing a with
  | nil => simp [reserve, a.inv]
  | cons n ns ih =>
    simp only [reserve, BumpArena.alloc, List.sum_cons]
    split
    · simp only [Option.bind_some, ih, Nat.add_assoc]
    · simp; omega

/-- Metadata includes its own padding. Instance padding is charged once
    for each nonempty owned region. Borrowed slots stay with the provider. -/
def instanceNeeds (metadata : List Nat) (globals slots padding : Nat)
    (borrowed : Bool) : List Nat :=
  metadata ++ [padding, 8 * globals, if borrowed then 0 else 8 * slots]

theorem instance_fits (a : BumpArena) (metadata : List Nat)
    (globals slots padding : Nat) (borrowed : Bool) :
    (∃ b, reserve a (instanceNeeds metadata globals slots padding borrowed) = some b) ↔
      a.used + metadata.sum + padding + 8 * globals +
        (if borrowed then 0 else 8 * slots) ≤ a.cap := by
  simp [reserve_iff, instanceNeeds, Nat.add_assoc]

example : (reserve (BumpArena.empty 4096) (instanceNeeds [100] 0 32769 0 false)) = none := by
  decide

def load (a : BumpArena) (sizes : List Nat) (publish : Bool) : BumpArena :=
  match reserve a sizes with
  | none => a
  | some b => if publish then b else a

theorem failed_restores (a : BumpArena) (sizes : List Nat) (publish : Bool)
    (failure : reserve a sizes = none ∨ publish = false) :
    load a sizes publish = a := by
  rcases failure with h | h
  · simp [load, h]
  · cases ok : reserve a sizes <;> simp [load, ok, h]

theorem retained_prefix (a b : BumpArena) (sizes : List Nat)
    (ok : reserve a sizes = some b) :
    (load a sizes true).used = a.used + sizes.sum ∧ a.used + sizes.sum ≤ a.cap := by
  obtain ⟨cap, used⟩ := reserve_usage sizes a b ok
  constructor
  · simp [load, ok, used]
  · rw [← used, ← cap]
    exact b.inv

/-- Allocation, reset and release (none) all check the original loan. -/
def applyLoan (p : Policy) (owner : Option Nat) (slot : UInt32) (v : View)
    (op : BumpArena → Option BumpArena) (a : BumpArena) : Option BumpArena :=
  if useView p owner slot v then op a else some a

theorem stale_preserves (old fresh : Binding) (same : old.slot = fresh.slot)
    (later : List Binding) (p : Policy) (owner : Option Nat) (slot : UInt32)
    (op : BumpArena → Option BumpArena) (a : BumpArena) :
    let saved := later.foldl (fun v b => detach b.slot v) (detach fresh.slot (some old))
    applyLoan p owner slot saved op a = some a := by
  simp [applyLoan, old_view_closed old fresh same later p owner slot]

end Metadata

/-! ### 2. Fixed-capacity RingBuffer -/

structure RingState where
  cap : Nat
  len : Nat
  inv : len ≤ cap

def RingState.push (r : RingState) : Option RingState :=
  if h : r.len + 1 ≤ r.cap then
    some { r with len := r.len + 1, inv := h }
  else
    none

def RingState.pop (r : RingState) : Option RingState :=
  match h : r.len with
  | 0 => none
  | n + 1 => some { r with len := n, inv := by have := r.inv; omega }

theorem ring_push_bounded (r r' : RingState) (h : r.push = some r') :
    r'.len ≤ r.cap := by
  unfold RingState.push at h
  split at h
  · cases h; assumption
  · cases h

theorem ring_full_rejects (r : RingState) (h : r.len = r.cap) : r.push = none := by
  unfold RingState.push
  have : ¬(r.len + 1 ≤ r.cap) := by omega
  simp [this]

/-! ### 3. BitSet orthogonality -/

abbrev BitVecFn := Nat → Bool

def bitSet (b : BitVecFn) (idx : Nat) (v : Bool) : BitVecFn :=
  fun i => if i = idx then v else b i

theorem bitSet_get_same (b : BitVecFn) (i : Nat) (v : Bool) :
    bitSet b i v i = v := by simp [bitSet]

theorem bitSet_get_other (b : BitVecFn) (i j : Nat) (v : Bool) (h : j ≠ i) :
    bitSet b i v j = b j := by simp [bitSet, h]

/-! ### 4. Single-owner SHM transfer (IPC) -/

structure ShmRegion where
  owner : Nat
  inFlight : Bool

def transferShm (r : ShmRegion) (caller dst : Nat) (allowed : Bool) :
    Except Unit ShmRegion :=
  if allowed && !r.inFlight && r.owner == caller then
    .ok { owner := dst, inFlight := false }
  else
    .error ()

/-- Successful transfer changes owner atomically to `dst` with no dual ownership. -/
theorem transferShm_exclusive (r r' : ShmRegion) (caller dst : Nat) (allowed : Bool)
    (h : transferShm r caller dst allowed = .ok r') :
    r.owner = caller ∧ r'.owner = dst ∧ r'.inFlight = false := by
  unfold transferShm at h
  split at h
  · case isTrue hCond =>
    cases h
    simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hCond
    exact ⟨hCond.2, rfl, rfl⟩
  · case isFalse => cases h

/-- Denied preflight leaves ownership untouched. -/
theorem transferShm_denied_preserves (r : ShmRegion) (caller dst : Nat) :
    transferShm r caller dst false = .error () := by
  simp [transferShm]

/-- One outstanding IPC loan. Keys identify allocation and task lifetimes,
    not reusable slot numbers. COOS supplies the sender's liveness. -/
structure ShmLoan where
  allocation : Nat
  sender : Nat

def cancelLoan (loan : ShmLoan) (senderAlive : Bool)
    (ledger : Nat → Option ShmRegion) (key : Nat) : Option ShmRegion :=
  if key = loan.allocation then
    if senderAlive then some ⟨loan.sender, false⟩ else none
  else ledger key

theorem cancelLoan_effect (loan : ShmLoan) (ledger : Nat → Option ShmRegion) :
    cancelLoan loan true ledger loan.allocation = some ⟨loan.sender, false⟩ ∧
    cancelLoan loan false ledger loan.allocation = none ∧
    ∀ alive key, key ≠ loan.allocation → cancelLoan loan alive ledger key = ledger key := by
  refine ⟨by simp [cancelLoan], by simp [cancelLoan], ?_⟩
  intro alive key h
  simp [cancelLoan, h]

/-- GOTCHA-IPC-01. After key uniqueness and size checks, construct the whole
    ownership update before publishing it. No prefix escapes on failure. -/
def planTransfers (caller dst : Nat) : List ShmRegion → Option (List ShmRegion)
  | [] => some []
  | r :: rs =>
    match transferShm r caller dst true with
    | .error _ => none
    | .ok moved => (planTransfers caller dst rs).map (moved :: ·)

theorem invalid_suffix_rejects_batch (caller dst : Nat) (front suffix : List ShmRegion)
    (bad : ShmRegion) (wrong : bad.owner ≠ caller) :
    planTransfers caller dst (front ++ bad :: suffix) = none := by
  induction front with
  | nil =>
    have unequal : (bad.owner == caller) = false := by
      cases eq : bad.owner == caller with
      | false => rfl
      | true => exact False.elim (wrong (Nat.eq_of_beq_eq_true eq))
    rw [List.nil_append, planTransfers, transferShm, unequal, Bool.and_false]
    rfl
  | cons r rs ih =>
    rw [List.cons_append, planTransfers, ih]
    cases transferShm r caller dst true <;> rfl

example : planTransfers 2 1 [⟨2, false⟩, ⟨2, false⟩] =
    some [⟨1, false⟩, ⟨1, false⟩] := rfl

/-! One destination channel shared by every eligible sender across roles.
The list counts live transactions, not buffered messages. A receiver-only
select registration has no request. Each action is one cooperative step,
with no yield between admission and committing the accepted send.
Identifiers denote transaction instances, not reusable task numbers. -/
namespace IpcChannel

inductive Phase where | waiting | delivered
abbrev Entry := Nat × Phase
abbrev Ledger := List Entry
inductive Action where | send (i : Nat) | receive | reply (i : Nat) | cancel (i : Nat)
inductive Result where | accept | busy | done | reject | fault

def step (xs : Ledger) (a : Action) : Result × Ledger :=
  match a, xs with
  | .send i, [] => (.accept, [(i, .waiting)])
  | .send _, _ :: _ => (.busy, xs)
  | .receive, [(i, .waiting)] => (.done, [(i, .delivered)])
  | .receive, [(_, .delivered)] => (.fault, xs)
  | .reply i, [(j, .delivered)] => if i = j then (.done, []) else (.reject, xs)
  | .cancel i, [(j, _)] => if i = j then (.done, []) else (.reject, xs)
  | _, _ => (.reject, xs)

def run (xs : Ledger) (es : List Action) := es.foldl (fun s e => (step s e).2) xs

theorem one_step (xs : Ledger) (e : Action) (h : xs.length ≤ 1) :
    (step xs e).2.length ≤ 1 := by
  unfold step
  split <;> simp_all <;> split <;> simp_all

theorem safe (es : List Action) (xs : Ledger) (h : xs.length ≤ 1) :
    (run xs es).length ≤ 1 := by
  induction es generalizing xs with
  | nil => exact h
  | cons e es ih => exact ih _ (one_step xs e h)

theorem busy (i j : Nat) (p : Phase) (rest : Ledger) :
    step ((i, p) :: rest) (.send j) = (.busy, (i, p) :: rest) := by rfl

/-- Revoke and sender stamping are only applied to accepted sends.
The caller supplies the entire observable resource state as S. -/
def submit {S : Type} (commit : S → S) (xs : Ledger) (i : Nat) (s : S) :
    Result × Ledger × S :=
  let (status, next) := step xs (.send i)
  match status with
  | .accept => (.accept, next, commit s)
  | other => (other, next, s)

theorem busy_preserves {S : Type} (commit : S → S) (xs : Ledger) (i : Nat) (s : S)
    (h : xs ≠ []) : submit commit xs i s = (.busy, xs, s) := by
  cases xs with
  | nil => contradiction
  | cons => rfl

theorem accepted_only_when_idle (xs : Ledger) (i : Nat) :
    (step xs (.send i)).1 = .accept ↔ xs = [] := by
  cases xs <;> simp [step]

/-- A second receive faults the receiver. Only teardown cancels the request. -/
theorem receive_before_reply_faults (i : Nat) :
    let s := run [] [.send i, .receive]
    step s .receive = (.fault, [(i, .delivered)]) ∧
    step (step s .receive).2 (.cancel i) = (.done, []) := by
  simp [run, step]

theorem receive_still_busy (i j : Nat) :
    step (run [] [.send i, .receive]) (.send j) = (.busy, [(i, .delivered)]) := by rfl

theorem reuse (i j : Nat) :
    step (run [] [.send i, .receive, .reply i]) (.send j) = (.accept, [(j, .waiting)]) := by
  simp [run, step]

theorem reuse_after_cancel (i j : Nat) (p : Phase) :
    step (run [(i, p)] [.cancel i]) (.send j) = (.accept, [(j, .waiting)]) := by
  simp [run, step]

-- Repeatable cycle: A gets a response, B only gets busy.
theorem cycle (a b : Nat) :
    (step (run [] [.send a]) (.send b)).1 = .busy ∧
    run [] [.send a, .send b, .receive, .reply a] = [] := by
  simp [run, step]
/-- Any number of later sends on the same destination leave the first
accepted transaction in place, including after the receiver has taken it. -/
theorem contenders_preserve_first (first : Nat) (phase : Phase) (later : List Nat) :
    run [(first, phase)] (later.map Action.send) = [(first, phase)] := by
  induction later with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem select_first (first : Nat) (later : List Nat) :
    step (run [] (.send first :: later.map Action.send)) .receive =
      (.done, [(first, .delivered)]) := by
  change step (run [(first, .waiting)] (later.map Action.send)) .receive = _
  rw [contenders_preserve_first]
  rfl

/-- The router selects a ledger by the destination channel. A contender
from any other permitted role observes the very same outstanding request. -/
theorem shared_busy {c : StaticConfig.Config} {s a b i j : Nat}
    (ha : StaticConfig.lookup c s a = some i) (hb : StaticConfig.lookup c s b = some j)
    (live : Nat → Ledger) (req other : Nat) (phase : Phase)
    (pending : live i = [(req, phase)]) :
    step (live j) (.send other) = (.busy, live i) := by
  have same := (StaticConfig.same_channel_iff ha hb).mpr rfl
  rw [← same, pending]
  rfl

end IpcChannel

/-! One accepted transaction. The allocation key denotes a live object, not
a reusable slot number. The payload remains in the store indexed by that key.
Only the response word is written by reply. -/
namespace IpcMessage

inductive Phase where
  | caller | requestFlight | handling | replyFlight | returned
  deriving DecidableEq

structure State where
  allocation : Nat
  sender : Nat
  receiver : Nat
  phase : Phase
  response : Option Nat

def owner (m : State) : Option Nat :=
  match m.phase with
  | .caller | .returned => some m.sender
  | .handling => some m.receiver
  | .requestFlight | .replyFlight => none

def readValue {α : Type} (store : Nat → α) (m : State) (task : Nat) : Option α :=
  if owner m = some task then some (store m.allocation) else none

theorem exclusive (m : State) (a b : Nat)
    (ha : owner m = some a) (hb : owner m = some b) : a = b :=
  Option.some.inj (ha.symm.trans hb)

theorem in_flight_inaccessible {α : Type} (store : Nat → α) (m : State) (task : Nat)
    (h : m.phase = .requestFlight ∨ m.phase = .replyFlight) :
    readValue store m task = none := by
  rcases h with h | h <;> simp [readValue, owner, h]

inductive Event where
  | send (task : Nat)
  | receive (task : Nat)
  | reply (task allocation code : Nat)
  | grant (task : Nat)

def step (m : State) (e : Event) : Option State :=
  match e with
  | .send t =>
    if m.phase = .caller ∧ t = m.sender then some {m with phase := .requestFlight} else none
  | .receive t =>
    if m.phase = .requestFlight ∧ t = m.receiver then some {m with phase := .handling} else none
  | .reply t key code =>
    if m.phase = .handling ∧ t = m.receiver ∧ key = m.allocation ∧ code < 0xffffffff then
      some {m with phase := .replyFlight, response := some code}
    else none
  | .grant t =>
    if m.phase = .replyFlight ∧ t = m.sender then some {m with phase := .returned} else none

theorem preserve_identity (m n : State) (e : Event) (h : step m e = some n) :
    n.allocation = m.allocation ∧ n.sender = m.sender ∧ n.receiver = m.receiver := by
  cases e <;> simp only [step] at h <;> split at h <;> cases h <;> simp

theorem reject_substitute (m : State) (t key code : Nat) (h : key ≠ m.allocation) :
    step m (.reply t key code) = none := by
  simp [step, h]

theorem round_trip (key sender receiver code : Nat) (valid : code < 0xffffffff) :
    let m : State := ⟨key, sender, receiver, .caller, none⟩
    let result := do
      let sent ← step m (.send sender)
      let received ← step sent (.receive receiver)
      let replied ← step received (.reply receiver key code)
      step replied (.grant sender)
    result = some {m with phase := .returned, response := some code} ∧
    IpcChannel.run [] [.send key, .receive, .reply key] = [] := by
  simp [step, valid, IpcChannel.run, IpcChannel.step]

/-- A value snapshot can outlive the grant. It conveys no access to the store. -/
theorem snapshot_after_reply {α : Type} (store : Nat → α) (m : State)
    (handling : m.phase = .handling) (different : m.receiver ≠ m.sender)
    (code : Nat) (valid : code < 0xffffffff) :
    let snapshot := readValue store m m.receiver
    let result := do
      let flight ← step m (.reply m.receiver m.allocation code)
      step flight (.grant m.sender)
    snapshot = some (store m.allocation) ∧
    ∃ returned, result = some returned ∧ readValue store returned m.receiver = none ∧
      readValue store returned m.sender = snapshot := by
  simp [step, valid, readValue, owner, handling, Ne.symm different]

end IpcMessage

/-! ### 5. SystemService fault isolation (no replay of failed request & peer isolation) -/

inductive ServicePhase where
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

/-- Called by the supervisor at a requested exit boundary. The live users
    are obtained from the reverse dependency index. No yield during removal. -/
def retire (r : ServiceState) (sid : Nat) (live : List Transaction)
    (users : List Nat) : ServiceState :=
  if r.phase == some .running && r.pendingReqId.isNone && users.isEmpty &&
      !(live.any (·.involves sid)) then { r with phase := none }
  else r

theorem normal_stop_drained (r : ServiceState) (sid : Nat) (live : List Transaction)
    (users : List Nat) (hs : r.phase = some .running) :
    (retire r sid live users).phase = none ↔
      r.pendingReqId = none ∧ users = [] ∧ ∀ t ∈ live, t.sender ≠ sid ∧ t.receiver ≠ sid := by
  simp [retire, hs, List.any_eq_false, Transaction.involves]
  split <;> simp_all

theorem dependency_survives (r : ServiceState) (sid user : Nat) (live : List Transaction)
    (rest : List Nat) : retire r sid live (user :: rest) = r := by
  simp [retire]

/-- The normal IPC admission rule for a published destination, also for a cached handle.
    Authorization and an available destination slot are checked separately. -/
def acceptTransaction (dst : ServiceState) (t : Transaction) (live : List Transaction) :=
  if dst.phase == some .running then t :: live else live

theorem send_before_exit (r : ServiceState) (sid peer : Nat) (live : List Transaction)
    (h : r.phase = some .running) :
    retire r sid (acceptTransaction r ⟨peer, sid⟩ live) [] = r := by
  simp [acceptTransaction, h, retire, Transaction.involves]

theorem exit_before_send (r : ServiceState) (sid : Nat) (live : List Transaction)
    (h : (retire r sid live []).phase = none) (peer : Nat) :
    acceptTransaction (retire r sid live []) ⟨peer, sid⟩ live = live := by
  simp [acceptTransaction, h]

theorem nested_call_during_exit (client core hal : Nat) :
    let r : ServiceState := ⟨none, some .running⟩
    let outer : Transaction := ⟨client, core⟩
    let inner : Transaction := ⟨core, hal⟩
    let a := retire r core [outer] []
    let b := retire r hal [outer] [core]
    let nested := acceptTransaction b inner [outer]
    let afterInner := nested.erase inner
    let afterOuter := afterInner.erase outer
    let retired := retire a core afterOuter []
    let users := if retired.phase.isSome then [core] else []
    a.phase = some .running ∧ nested = [inner, outer] ∧
    retire a core afterInner [] = a ∧ retired.phase = none ∧
    (retire b hal afterOuter users).phase = none := by
  simp [retire, Transaction.involves, acceptTransaction]

end Fireball.Tier1
