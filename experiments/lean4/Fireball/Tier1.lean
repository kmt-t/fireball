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

namespace FlatSearch

/-- Half-open binary search. The predicate marks the prefix to skip.
    Running out of comparisons before convergence is observable. -/
def boundary (skip : Nat → Bool) (first last : Nat) : Nat → Option Nat
  | 0 => if first = last then some first else none
  | fuel + 1 =>
    if first = last then some first else
    let mid := first + (last - first) / 2
    if skip mid then boundary skip (mid + 1) last fuel
    else boundary skip first mid fuel

/-- For lower and upper bounds on a sorted view, skip is respectively
    key[i] < query and key[i] ≤ query. No assumption outside the view. -/
theorem boundary_exact (skip : Nat → Bool) (first last cut fuel : Nat)
    (lo : first ≤ cut) (hi : cut ≤ last)
    (partitioned : ∀ i, first ≤ i → i < last → (skip i = true ↔ i < cut))
    (budget : last - first < 2 ^ fuel) :
    boundary skip first last fuel = some cut := by
  induction fuel generalizing first last with
  | zero =>
    rw [Nat.pow_zero] at budget
    simp [boundary, show first = last by omega, show last = cut by omega]
  | succ fuel ih =>
    rw [Nat.pow_succ] at budget
    rw [boundary]
    split
    · congr; omega
    · let mid := first + (last - first) / 2
      have h := partitioned mid (by unfold mid; omega) (by unfold mid; omega)
      unfold mid at h
      simp only [h]
      split
      · apply ih
        · omega
        · exact hi
        · exact fun i a b => partitioned i (by omega) b
        · omega
      · apply ih
        · exact lo
        · omega
        · exact fun i a b => partitioned i a (by omega)
        · omega

example : boundary (fun i => decide (i < 5)) 2 8 3 = some 5 := by decide
example : boundary (fun _ => false) 2 8 2 = none := by decide

/-- Entry b counts the projected prefixes strictly below b, including
    the terminal boundary at the number of buckets. -/
def bucketStart (prefixes : List Nat) (b : Nat) : Nat :=
  prefixes.countP (fun p => decide (p < b))

/-- Inserting prefix p advances precisely the boundaries after p.
    Reading the equality backwards gives the deletion rule. -/
theorem bucket_insert (left right : List Nat) (p b : Nat) :
    bucketStart (left ++ p :: right) b =
      bucketStart (left ++ right) b + (if p < b then 1 else 0) := by
  by_cases h : p < b <;> simp [bucketStart, List.countP_append, h] <;> omega

end FlatSearch

/-! COOS task removal, after IPC cancellation has woken affected senders
    and before the supervisor may register a replacement. -/
namespace Coos

inductive State where
  | operational (live : BitVecFn) (ready : List Nat)
  | shutdown

def removeTask (state : State) (id : Nat) : State :=
  match state with
  | .operational live ready =>
      .operational (bitSet live id false) (ready.filter (· != id))
  | .shutdown => .shutdown

def runnable (state : State) (id : Nat) : Prop :=
  match state with
  | .operational live ready => live id = true ∧ id ∈ ready
  | .shutdown => False

theorem fault_removes_task (state : State) (id : Nat) :
    ¬ runnable (removeTask state id) id := by
  cases state <;> simp [removeTask, runnable, bitSet_get_same]

/-- Removing any sequence of other failed instances preserves eligibility
    to dispatch the healthy peer. This is not a scheduling deadline. -/
theorem peer_survives_faults (state : State) (peer : Nat) (faults : List Nat)
    (healthy : peer ∉ faults) (ready : runnable state peer) :
    runnable (faults.foldl removeTask state) peer := by
  induction faults generalizing state with
  | nil => exact ready
  | cons id rest ih =>
    simp only [List.mem_cons, not_or] at healthy
    obtain ⟨hne, absent⟩ := healthy
    apply ih _ absent
    cases state with
    | shutdown => exact ready
    | operational live queue =>
      simpa [removeTask, runnable, bitSet_get_other live id peer false hne, hne] using ready

/-- Ordinary CSP rendezvous with no interrupt pending. The waiting peer is
    outside the ready queue. A direct target occupies the next dispatch. -/
structure Handoff where
  count : Nat
  direct : Option Nat
  ready : List Nat

def handoff (limit count target : Nat) (ready : List Nat) : Handoff :=
  if count < limit then ⟨count + 1, some target, ready⟩
  else ⟨0, none, ready ++ [target]⟩

/-- Number of consecutive direct transfers after n matches, starting at zero,
    without intervening scheduler returns other than the forced ones. -/
def streak (limit : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => (handoff limit (streak limit n) 0 []).count

theorem streak_mod (limit n : Nat) : streak limit n = n % (limit + 1) := by
  induction n with
  | zero => simp [streak]
  | succ n ih =>
    rw [streak, ih, ← Nat.mod_add_mod n (limit + 1) 1]
    have h : n % (limit + 1) < limit + 1 := Nat.mod_lt n (by omega)
    unfold handoff
    split
    · exact (Nat.mod_eq_of_lt (show n % (limit + 1) + 1 < limit + 1 by omega)).symm
    · have eq : n % (limit + 1) = limit := by omega
      simp [eq]

theorem handoff_order (limit n target peer : Nat) (rest : List Nat) :
    handoff limit (streak limit n) target (peer :: rest) =
      if n % (limit + 1) = limit then ⟨0, none, peer :: (rest ++ [target])⟩
      else ⟨n % (limit + 1) + 1, some target, peer :: rest⟩ := by
  rw [streak_mod]
  have h : n % (limit + 1) < limit + 1 := Nat.mod_lt n (by omega)
  by_cases eq : n % (limit + 1) = limit
  · simp [handoff, eq]
  · have lt : n % (limit + 1) < limit := by omega
    simp [handoff, eq, lt]

example : (handoff 2 (streak 2 2) 1 [3]).ready = [3, 1] := by decide

end Coos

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

/-! Interrupt accounting. The two lists denote adjacent slices of ONE ring,
    separated by the consumer's classification cursor. Counters other than
    drops are ghost observations, not RAM allocations. -/
namespace InterruptFIFO

structure State (E : Type) where
  held : List E := []
  fresh : List E := []
  attempts : Nat := 0
  tasks : Nat := 0  -- cumulative placements in TCBs
  slots : List Nat := []  -- IDs of occupied TCB slots, not a second event queue
  reads : Nat := 0
  abandoned : Nat := 0
  guest : Nat := 0
  drops : Nat := 0

inductive Action (E : Type) where
  | offer (event : E)
  | classify (waiter : Option Nat) (registered : Bool)
  | acquire (id : Nat)
  | terminate (id : Nat)
  | take (ready : Bool)
  | discardHeld
  | discardAll

variable {E : Type}

def State.size (s : State E) := s.held.length + s.fresh.length

def Valid (cap : Nat) (s : State E) : Prop :=
  s.size ≤ cap ∧ s.attempts = s.size + s.tasks + s.guest + s.drops ∧
  s.tasks = s.slots.length + s.reads + s.abandoned ∧ s.slots.Nodup

def step (cap : Nat) (s : State E) : Action E → State E
  | .offer e =>
    if s.size < cap then
      { s with attempts := s.attempts + 1, fresh := s.fresh ++ [e] }
    else { s with attempts := s.attempts + 1, drops := s.drops + 1 }
  | .classify waiter registered =>
    match s.fresh with
    | [] => s
    | e :: rest =>
      match waiter with
      | some id =>
        if id ∈ s.slots then s
        else { s with fresh := rest, tasks := s.tasks + 1, slots := id :: s.slots }
      | none =>
        if registered then { s with held := s.held ++ [e], fresh := rest }
        else { s with fresh := rest, drops := s.drops + 1 }
  | .acquire id =>
    if id ∈ s.slots then { s with slots := s.slots.erase id, reads := s.reads + 1 } else s
  | .terminate id =>
    if id ∈ s.slots then { s with slots := s.slots.erase id, abandoned := s.abandoned + 1 } else s
  | .take ready =>
    match s.held with
    | [] => s
    | _ :: rest => if ready then { s with held := rest, guest := s.guest + 1 } else s
  | .discardHeld => { s with held := [], drops := s.drops + s.held.length }
  | .discardAll => { s with held := [], fresh := [], drops := s.drops + s.size,
                            slots := [], abandoned := s.abandoned + s.slots.length }

theorem valid_step (cap : Nat) (s : State E) (a : Action E) (h : Valid cap s) :
    Valid cap (step cap s a) := by
  obtain ⟨bound, total, placed, unique⟩ := h
  unfold State.size at bound total
  cases a with
  | offer e =>
    by_cases room : s.held.length + s.fresh.length < cap <;>
      simp [step, Valid, State.size, room, placed, unique] <;> omega
  | classify waiter registered =>
    cases waiter with
    | none =>
      cases fresh : s.fresh <;> cases registered <;>
        simp [Valid, step, fresh, State.size, placed, unique] <;>
        simp [fresh] at bound total <;> omega
    | some id =>
      cases fresh : s.fresh <;> by_cases busy : id ∈ s.slots <;>
        simp [Valid, step, fresh, State.size, busy, unique] <;>
        simp [fresh] at bound total <;> omega
  | acquire id | terminate id =>
    by_cases busy : id ∈ s.slots
    · have pos := List.length_pos_of_mem busy
      simp [Valid, step, busy, State.size, List.length_erase_of_mem busy, unique.erase id] <;> omega
    · simp [Valid, step, busy, State.size, unique] <;> omega
  | take ready =>
    cases held : s.held <;> cases ready <;>
      simp [Valid, step, held, State.size, unique] <;> simp [held] at bound total <;> omega
  | discardHeld | discardAll => simp [Valid, step, State.size, unique] <;> omega

theorem conservation (cap : Nat) (actions : List (Action E)) :
    Valid cap (actions.foldl (step cap) {}) := by
  suffices ∀ s : State E, Valid cap s → Valid cap (actions.foldl (step cap) s) from
    this {} (by simp [Valid, State.size])
  induction actions with
  | nil => exact fun _ h => h
  | cons a rest ih => exact fun s h => ih _ (valid_step cap s a h)

/-- COOS counts admission/dispatch losses and unclaimed TCB events exactly once. -/
theorem through_acquisition (cap : Nat) (actions : List (Action E)) :
    let s := actions.foldl (step cap) {}
    s.attempts = s.size + s.slots.length + s.reads + s.guest + (s.drops + s.abandoned) := by
  obtain ⟨_, total, placed, _⟩ := conservation cap actions
  dsimp
  omega

theorem waiter_bypasses_held (cap : Nat) (s : State E) (e : E) (rest : List E)
    (id : Nat) (free : id ∉ s.slots) (registered : Bool) :
    step cap { s with fresh := e :: rest } (.classify (some id) registered) =
      { s with fresh := rest, tasks := s.tasks + 1, slots := id :: s.slots } := by
  simp [step, free]

theorem terminate_once (cap : Nat) (s : State E) (id : Nat) (h : Valid cap s)
    (occupied : id ∈ s.slots) :
    let stopped := step cap s (.terminate id)
    stopped.abandoned = s.abandoned + 1 ∧ step cap stopped (.terminate id) = stopped ∧
      step cap stopped (.acquire id) = stopped := by
  simp [step, occupied, h.2.2.2.not_mem_erase]

theorem acquired_then_terminate (cap : Nat) (s : State E) (id : Nat) (h : Valid cap s)
    (occupied : id ∈ s.slots) :
    let read := step cap s (.acquire id)
    read.reads = s.reads + 1 ∧ step cap read (.terminate id) = read := by
  simp [step, occupied, h.2.2.2.not_mem_erase]

theorem fault_defers (cap : Nat) (s : State E) : step cap s (.take false) = s := by
  cases h : s.held <;> simp [step, h]

/-- A waiter can receive at most once during the boundary: no task runs
    between placements, so its occupied slot witnesses consumption. -/
def available (s : State E) (owner : E → Option Nat) (event : E) : Option Nat :=
  match owner event with
  | none => none
  | some id => if id ∈ s.slots then none else some id

/-- Route the old FIFO snapshot with the old guest still registered.
    Only the classified guest prefix is discarded at the end. -/
def retireReceiver (cap : Nat) (owner : E → Option Nat) : Nat → State E → State E
  | 0, s => step cap s .discardHeld
  | n + 1, s =>
    match s.fresh with
    | [] => step cap s .discardHeld
    | e :: _ => retireReceiver cap owner n (step cap s (.classify (available s owner e) true))

private theorem classify_head (cap : Nat) (owner : E → Option Nat) (s : State E)
    (e : E) (rest : List E) (fresh : s.fresh = e :: rest) :
    let next := step cap s (.classify (available s owner e) true)
    next.fresh = rest ∧ next.guest = s.guest := by
  cases h : owner e with
  | none => simp [available, h, step, fresh]
  | some id => by_cases busy : id ∈ s.slots <;> simp [available, h, busy, step, fresh]

theorem retire_snapshot (cap : Nat) (owner : E → Option Nat) (s : State E)
    (valid : Valid cap s) :
    let after := retireReceiver cap owner s.fresh.length s
    Valid cap after ∧ after.held = [] ∧ after.fresh = [] ∧ after.guest = s.guest := by
  generalize len : s.fresh.length = n
  induction n generalizing s with
  | zero =>
    exact ⟨valid_step cap s .discardHeld valid, rfl, List.eq_nil_of_length_eq_zero len, rfl⟩
  | succ n ih =>
    cases fresh : s.fresh with
    | nil => simp [fresh] at len
    | cons e rest =>
      simp only [fresh, List.length_cons, Nat.succ.injEq] at len
      obtain ⟨tailEq, guestEq⟩ := classify_head cap owner s e rest fresh
      have next := ih _ (valid_step cap s (.classify (available s owner e) true) valid)
        (by rw [tailEq, len])
      simp only [retireReceiver, fresh]
      exact ⟨next.1, next.2.1, next.2.2.1, next.2.2.2.trans guestEq⟩

theorem same_waiter_once (cap id : Nat) (owner : E → Option Nat) (first second : E)
    (one : owner first = some id) (two : owner second = some id) :
    let before : State E := { fresh := [first, second], attempts := 2 }
    let after := retireReceiver cap owner before.fresh.length before
    after.slots = [id] ∧ after.tasks = 1 ∧ after.drops = 1 ∧ after.guest = 0 := by
  simp [retireReceiver, available, step, one, two]

end InterruptFIFO

end Fireball.Tier1
