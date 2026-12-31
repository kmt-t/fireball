import Fireball.Tier1.Core.StaticConfig
import Fireball.Tier1.Interface.Memory

namespace Fireball.Tier1

/-! One destination channel shared by every eligible sender across roles.
The list counts live transactions, not buffered messages. A receiver-only
select registration has no request. Each action is one cooperative step,
with no yield between admission and committing the accepted send.
Identifiers denote transaction instances, not reusable task numbers. -/
namespace IpcChannel

inductive Phase where | waiting | delivered deriving DecidableEq
abbrev Entry := Nat × Phase
abbrev Ledger := List Entry
inductive Action where | send (i : Nat) | receive | reply (i : Nat) | cancel (i : Nat)
inductive Result where | accept | busy | done | reject | fault deriving DecidableEq

def step (xs : Ledger) (a : Action) : Result × Ledger :=
  match a, xs with
  | .send i, [] => (.accept, [(i, .waiting)])
  | .send _, _ :: _ => (.busy, xs)
  | .receive, [(i, .waiting)] => (.done, [(i, .delivered)])
  | .receive, [(_, .delivered)] => (.fault, xs)
  | .reply i, [(j, .delivered)] => if i = j then (.done, []) else (.reject, xs)
  | .cancel i, [(j, _)] => if i = j then (.done, []) else (.reject, xs)
  | _, _ => (.reject, xs)

/-- A projection of the management bindings onto one endpoint. Task denotes
a TCB lifetime, even when COOS reuses a numeric slot. The caller and its
assignment come from COOS, never from the receive arguments. -/
structure Receiver where
  task : Nat
  assigned : Option Nat

/-- The owner projection is taken over live TCBs. No role-based fallback.
A denial precedes both waiter registration and the channel transition. -/
def receiveBound (c : StaticConfig.Config) (owner : Nat → Option Nat)
    (t : Receiver) (ch : Nat) (xs : Ledger) : Result × Ledger :=
  match t.assigned with
  | none => (.reject, xs)
  | some s =>
    if owner s = some t.task ∧ StaticConfig.destination c ch = some s then
      step xs .receive
    else (.reject, xs)

theorem receive_requires_binding {c : StaticConfig.Config} {owner : Nat → Option Nat}
    {t : Receiver} {ch : Nat} {xs : Ledger}
    (h : (receiveBound c owner t ch xs).1 = .done) :
    ∃ s, t.assigned = some s ∧ owner s = some t.task ∧
      StaticConfig.destination c ch = some s := by
  unfold receiveBound at h
  split at h
  · contradiction
  · split at h
    · exact ⟨_, by assumption, by assumption⟩
    · contradiction

/-- Connect the sender's static lookup to the receiving instance. -/
theorem receive_for_lookup {c : StaticConfig.Config} {s role ch : Nat}
    (lookup : StaticConfig.lookup c s role = some ch) (owner : Nat → Option Nat)
    (t : Receiver) (xs : Ledger) :
    receiveBound c owner t ch xs =
      if t.assigned = some s ∧ owner s = some t.task then step xs .receive
      else (.reject, xs) := by
  cases h : t.assigned with
  | none => simp [receiveBound, h]
  | some other =>
    by_cases same : other = s
    · subst other
      simp [receiveBound, h, (StaticConfig.round_trip lookup).2]
    · simp [receiveBound, h, (StaticConfig.round_trip lookup).2, same, Ne.symm same]

/-- A queued sender is sufficient for delivery exactly to its live receiver.
The two projections use the logical service number, including for HAL. -/
theorem receive_waiting_iff {c : StaticConfig.Config} {s role ch : Nat}
    (lookup : StaticConfig.lookup c s role = some ch) (owner : Nat → Option Nat)
    (t : Receiver) (i : Nat) :
    receiveBound c owner t ch [(i, .waiting)] = (.done, [(i, .delivered)]) ↔
      t.assigned = some s ∧ owner s = some t.task := by
  rw [receive_for_lookup lookup]
  split <;> simp_all [step]

theorem stale_receiver_preserves (c : StaticConfig.Config) (owner : Nat → Option Nat)
    (t : Receiver) (s ch : Nat) (xs : Ledger) (assigned : t.assigned = some s)
    (retired : owner s ≠ some t.task) :
    receiveBound c owner t ch xs = (.reject, xs) := by
  simp [receiveBound, assigned, retired]

theorem unassigned_preserves (c : StaticConfig.Config) (owner : Nat → Option Nat)
    (task ch : Nat) (xs : Ledger) :
    receiveBound c owner ⟨task, none⟩ ch xs = (.reject, xs) := rfl

/-- A transfer is identified by its request instance and allocation. Task
    numbers here denote TCB lifetimes. The scheduler selects the recipient. -/
structure Transfer where
  request : Nat
  loan : ShmLoan

def deliverShm (c : StaticConfig.Config) (owner : Nat → Option Nat)
    (t : Receiver) (ch : Nat) (xs : Ledger) (tx : Transfer) (region : ShmRegion) :
    Ledger × ShmRegion :=
  let result := receiveBound c owner t ch xs
  if xs = [(tx.request, .waiting)] ∧ result.1 = .done ∧ region.inFlight then
    (result.2, ⟨t.task, false⟩)
  else (xs, region)

theorem grant_waiting {c : StaticConfig.Config} {s role ch : Nat}
    (lookup : StaticConfig.lookup c s role = some ch) (owner : Nat → Option Nat)
    (t : Receiver) (tx : Transfer) (region : ShmRegion) (flight : region.inFlight = true)
    (assigned : t.assigned = some s) (live : owner s = some t.task) :
    deliverShm c owner t ch [(tx.request, .waiting)] tx region =
      ([(tx.request, .delivered)], ⟨t.task, false⟩) := by
  have delivered := (receive_waiting_iff lookup owner t tx.request).mpr ⟨assigned, live⟩
  simp [deliverShm, delivered, flight]

theorem grant_bound {c owner t ch xs tx region}
    (flight : region.inFlight = true)
    (ok : (deliverShm c owner t ch xs tx region).2.inFlight = false) :
    xs = [(tx.request, .waiting)] ∧
    (deliverShm c owner t ch xs tx region).2.owner = t.task ∧
    ∃ s, t.assigned = some s ∧ owner s = some t.task ∧
      StaticConfig.destination c ch = some s := by
  unfold deliverShm at ok ⊢
  dsimp only at ok ⊢
  split
  · rename_i h
    exact ⟨h.1, rfl, receive_requires_binding h.2.1⟩
  · rename_i denied
    rw [ite_eq_right denied] at ok
    exact absurd ok (by simp [flight])

theorem stale_grant_preserves (c : StaticConfig.Config) (owner : Nat → Option Nat)
    (t : Receiver) (ch : Nat) (xs : Ledger) (tx : Transfer) (region : ShmRegion)
    (stale : xs ≠ [(tx.request, .waiting)] ∨
      ∀ s, t.assigned = some s → owner s ≠ some t.task) :
    deliverShm c owner t ch xs tx region = (xs, region) := by
  unfold deliverShm
  dsimp only
  split
  · rename_i h
    obtain ⟨s, assigned, live, _⟩ := receive_requires_binding h.2.1
    exact False.elim ((stale.resolve_left (fun ne => ne h.1)) s assigned live)
  · rfl

/-- The slot supplies its current transfer, the action names the request
    being completed. COOS supplies the authenticated receiver on reply and
    the recorded recipient (none before delivery) on cancellation. -/
def matchesRecipient (receiver : Option Nat) (region : ShmRegion) : Bool :=
  if region.inFlight then receiver.isNone else receiver == some region.owner

def finishShm (xs : Ledger) (tx : Transfer) (action : Action) (alive : Bool)
    (receiver : Option Nat) (region : ShmRegion) : Option ShmRegion :=
  match action with
  | .reply i =>
    if i = tx.request ∧ (step xs action).1 = .done ∧ alive ∧
        receiver = some region.owner ∧ !region.inFlight then
      some ⟨tx.loan.sender, false⟩
    else some region
  | .cancel i =>
    if i = tx.request ∧ (step xs action).1 = .done ∧ matchesRecipient receiver region then
      cancelLoan tx.loan alive (fun _ => some region) tx.loan.allocation
    else some region
  | _ => some region

theorem reply_to_sender (tx : Transfer) (receiver : Nat) (region : ShmRegion)
    (owns : region.owner = receiver) (live : region.inFlight = false) :
    finishShm [(tx.request, .delivered)] tx (.reply tx.request) true (some receiver) region =
      some ⟨tx.loan.sender, false⟩ := by
  simp [finishShm, step, owns, live]

theorem stale_finish_preserves (xs : Ledger) (tx : Transfer) (i : Nat) (alive receiver region) (other : i ≠ tx.request) :
    finishShm xs tx (.reply i) alive receiver region = some region ∧
    finishShm xs tx (.cancel i) alive receiver region = some region := by
  simp [finishShm, other]

theorem wrong_receiver_preserves (xs : Ledger) (tx : Transfer) (alive : Bool)
    (receiver : Option Nat) (region : ShmRegion) (other : receiver ≠ some region.owner) :
    finishShm xs tx (.reply tx.request) alive receiver region = some region := by
  simp [finishShm, other]

theorem cancel_bound (tx : Transfer) (phase alive receiver region)
    (matched : matchesRecipient receiver region = true) :
    finishShm [(tx.request, phase)] tx (.cancel tx.request) alive receiver region =
      if alive then some ⟨tx.loan.sender, false⟩ else none := by
  simp [finishShm, step, cancelLoan, matched]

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

end Fireball.Tier1
