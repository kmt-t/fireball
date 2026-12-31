import Fireball.Tier2.Interpreter.Frame

namespace Fireball.Tier2

/-! ### Runtime event clock policy (runtime_observability.md §3.2, §4.3) -/

namespace RuntimeObservability

-- TEST-OBS-12. Propagating a yield through an import does not create a
-- second boundary. The decision to return control belongs to the runtime.
inductive YieldReason where
  | backedge | explicitCall | ipcWait | stepLimit

def yieldEvents (returned : Bool) (why : YieldReason) :
    GuestCall.Chain → List (Nat × Nat × YieldReason)
  | .active leaf _ => if returned then [(leaf.moduleId, leaf.pc, why)] else []
  | .imported child _ _ => yieldEvents returned why child

theorem yield_at_leaf (c : GuestCall.Chain) (why : YieldReason) :
    let leaf := (GuestCall.flatten c).1
    yieldEvents true why c = [(leaf.moduleId, leaf.pc, why)] ∧
    yieldEvents false why c = [] := by
  induction c with
  | active => exact ⟨rfl, rfl⟩
  | imported _ _ _ ih => exact ih

-- Only the dispatcher owns a clock. The ring encodes a delivered event.
def stamp (clock : Nat → Nat) (reads : Nat) : Option Nat → Nat × Nat
  | some tick => (tick, reads)
  | none => (clock reads, reads + 1)

structure Time where
  tick : Nat
  valid : Bool
  estimated : Bool
  jit : Bool

def header (hz domain : Nat) : Nat × Nat :=
  (hz, if hz = 0 then 0 else domain)

def encode (hz : Nat) (source : Option Nat) (estimated jit : Bool) : Time :=
  match hz, source with
  | _ + 1, some tick => ⟨tick % (2^64), true, estimated, jit⟩
  | _, _ => ⟨0, false, false, jit⟩

theorem zero_frequency (domain : Nat) (source : Option Nat) (est jit : Bool) :
    header 0 domain = (0, 0) ∧ encode 0 source est jit = ⟨0, false, false, jit⟩ := by
  cases source <;> exact ⟨rfl, rfl⟩

theorem missing_time (hz : Nat) (est jit : Bool) :
    encode hz none est jit = ⟨0, false, false, jit⟩ := by cases hz <;> rfl

theorem supplied_time (hz t : Nat) (est jit : Bool) :
    encode (hz + 1) (some t) est jit = ⟨t % (2^64), true, est, jit⟩ := by rfl

-- Only the three defined bits reach an FBEO record. In particular JIT
-- survives a missing timestamp but the estimated bit cannot stand alone.
def Time.flags (t : Time) : Nat :=
  t.valid.toNat + 2 * t.estimated.toNat + 4 * t.jit.toNat

theorem encoded_flags (hz : Nat) (source : Option Nat) (est jit : Bool) :
    let t := encode hz source est jit
    t.flags < 8 ∧ t.flags / 4 = jit.toNat ∧
    (t.valid = false → t.flags % 4 = 0) := by
  cases hz <;> cases source <;> cases est <;> cases jit <;> simp [encode, Time.flags]

-- Model the logical FIFO between successful exports, independently of
-- the physical slot indices and of the saturating loss counter.
def retain {α : Type} (capacity : Nat) (pending : List α) (event : α) : List α :=
  (if pending.length = capacity then pending.tail else pending) ++ [event]

theorem retain_latest {α : Type} (capacity : Nat) (positive : 0 < capacity)
    (history writes : List α) :
    writes.foldl (retain capacity) (history.drop (history.length - capacity)) =
      (history ++ writes).drop ((history ++ writes).length - capacity) := by
  induction writes generalizing history with
  | nil => simp
  | cons event rest ih =>
    have step : retain capacity (history.drop (history.length - capacity)) event =
        (history ++ [event]).drop ((history ++ [event]).length - capacity) := by
      simp only [retain, List.length_drop, List.length_append, List.length_singleton]
      rw [List.drop_append_of_le_length (by omega)]
      split
      · rw [List.tail_drop, show history.length - capacity + 1 =
          history.length + 1 - capacity by omega]
      · rw [show history.length + 1 - capacity = history.length - capacity by omega]
    rw [List.foldl_cons, step, ih]
    simp

-- Occupancy and lifetime losses. A successful export drains all pending
-- records, while a rejected export leaves the entire state unchanged.
inductive RingOp where
  | write
  | drain
  | reject

def dropMax : Nat := 4294967295

def ringStep (capacity : Nat) (state : Nat × Nat) : RingOp → Nat × Nat
  | .write =>
    if state.1 = capacity then
      (capacity, if state.2 < dropMax then state.2 + 1 else state.2)
    else (state.1 + 1, state.2)
  | .drain => (0, state.2)
  | .reject => state

-- Count lost records independently from the counter, using the number
-- of writes beyond capacity since the last successful export.
def losses (capacity writes : Nat) : List RingOp → Nat
  | [] => writes - capacity
  | .write :: ops => losses capacity (writes + 1) ops
  | .drain :: ops => writes - capacity + losses capacity 0 ops
  | .reject :: ops => losses capacity writes ops

theorem drop_exact (capacity writes prior : Nat) (ops : List RingOp) :
    (ops.foldl (ringStep capacity)
      (min writes capacity, min (prior + (writes - capacity)) dropMax)).2 =
      min (prior + losses capacity writes ops) dropMax := by
  induction ops generalizing writes prior with
  | nil => rfl
  | cons op ops ih =>
    rw [List.foldl_cons]
    cases op with
    | reject => exact ih writes prior
    | drain =>
      simpa [ringStep, losses, Nat.add_assoc] using ih 0 (prior + (writes - capacity))
    | write =>
      have h : ringStep capacity
          (min writes capacity, min (prior + (writes - capacity)) dropMax) .write =
          (min (writes + 1) capacity, min (prior + (writes + 1 - capacity)) dropMax) := by
        simp only [ringStep]
        split <;> simp only [Prod.mk.injEq] <;> (try split) <;> omega
      rw [h]
      exact ih (writes + 1) prior

theorem drop_monotone (capacity : Nat) (state : Nat × Nat) (ops : List RingOp) :
    state.2 ≤ (ops.foldl (ringStep capacity) state).2 := by
  induction ops generalizing state with
  | nil => exact Nat.le_refl _
  | cons op ops ih =>
    rw [List.foldl_cons]
    apply Nat.le_trans _ (ih _)
    cases op <;> simp [ringStep]
    split <;> simp
    split <;> omega

theorem drop_persists (capacity : Nat) (state : Nat × Nat) (ops : List RingOp)
    (positive : 0 < state.2) : 0 < (ops.foldl (ringStep capacity) state).2 :=
  Nat.lt_of_lt_of_le positive (drop_monotone capacity state ops)

/-- One decision in drive, before observation. None covers non-yield outcomes
including a debugger pause. A step limit here has already selected yield
instead of a trap. ipcWait represents a still-pending IPC continuation. -/
structure YieldBoundary where
  chain : GuestCall.Chain
  candidate : Option YieldReason
  continueOnYield : Bool

namespace YieldBoundary

/-- The step budget exits before the internal continuation check. Pending IPC
must return even when ordinary yields are consumed inside the runtime. -/
def returned (b : YieldBoundary) : Option YieldReason :=
  match b.candidate with
  | some .stepLimit => some .stepLimit
  | some .ipcWait => some .ipcWait
  | other => if b.continueOnYield then none else other

def outcome (b : YieldBoundary) : Option (Nat × Nat × YieldReason) :=
  let leaf := (GuestCall.flatten b.chain).1
  b.returned.map fun why => (leaf.moduleId, leaf.pc, why)

def events (b : YieldBoundary) : List (Nat × Nat × YieldReason) :=
  match b.candidate with
  | none => []
  | some why => yieldEvents b.returned.isSome why b.chain

/-- The two projections agree for every call depth and every return mode. -/
theorem events_eq (b : YieldBoundary) : b.events = b.outcome.toList := by
  rcases b with ⟨c, _ | why, mode⟩
  · cases mode <;> rfl
  cases why <;> cases mode <;>
    simp [events, outcome, returned, (yield_at_leaf c _).1, (yield_at_leaf c _).2]

/-- Preserve order and multiplicity, including repeated polls of one wait. -/
theorem trace_eq (bs : List YieldBoundary) :
    bs.flatMap events = bs.filterMap outcome := by
  induction bs with
  | nil => rfl
  | cons b bs ih =>
    rw [List.flatMap_cons, events_eq, ih, List.filterMap_cons]
    cases b.outcome <;> rfl

end YieldBoundary

end RuntimeObservability

end Fireball.Tier2
