namespace Fireball.Tier1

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
