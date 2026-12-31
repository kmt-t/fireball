import Fireball.Tier1.Core.InterruptFIFO

/-! Cooperative execution between scheduler decisions. S is the projection
    owned by task code. It excludes the FIFO, notification generation, pending
    bit and ISR diagnostics. Tasks which observe these must end the interval
    or supply a separate refinement. Hardware entry/return are projected to
    publications, in order. -/
namespace Fireball.Tier1.Coos.Execution

inductive Boundary where
  | yieldTask | block | handoff | exit

structure Notifications (E : Type) where
  fifo : InterruptFIFO.State E := {}
  pending : Bool := false
  generation : Nat := 0

structure Frame (S E : Type) where
  actor : Nat
  managed : S
  irq : Notifications E

inductive Event (S E : Type) where
  | instruction (effect : Nat → S → S)
  | interrupt (record : E)
  | transfer (reason : Boundary) (next : Nat)
  | callback (effect : S → S)

variable {S E : Type}

def notify (cap : Nat) (q : Notifications E) (e : E) : Notifications E :=
  let fifo := InterruptFIFO.step cap q.fifo (.offer e)
  if q.fifo.size < cap && !q.pending then ⟨fifo, true, q.generation + 1⟩
  else { q with fifo }

def step (cap : Nat) (f : Frame S E) : Event S E → Frame S E
  | .instruction op => { f with managed := op f.actor f.managed }
  | .interrupt e => { f with irq := notify cap f.irq e }
  | .transfer _ next => { f with actor := next }
  | .callback op => { f with managed := op f.managed }

def run (cap : Nat) (f : Frame S E) (trace : List (Event S E)) :=
  trace.foldl (step cap) f

def switches : Event S E → Bool
  | .transfer .. => true
  | _ => false

def reenters : Event S E → Bool
  | .callback .. => true
  | _ => false

/-- Synchronous callbacks can change managed state even with the same actor. -/
theorem same_actor (cap : Nat) (f : Frame S E) (trace : List (Event S E))
    (h : ∀ e ∈ trace, switches e = false) : (run cap f trace).actor = f.actor := by
  induction trace generalizing f with
  | nil => rfl
  | cons e rest ih =>
    simp only [List.forall_mem_cons] at h
    change (run cap (step cap f e) rest).actor = _
    rw [ih _ h.2]
    cases e <;> simp_all [switches, step]

/-- The sequential interpretation executes just the caller's instructions. -/
def sequential (actor : Nat) (initial : S) (trace : List (Event S E)) : S :=
  trace.foldl (fun s e => match e with
    | .instruction op => op actor s
    | _ => s) initial

def publications (cap : Nat) (q : Notifications E) (trace : List (Event S E)) :=
  trace.foldl (fun current e => match e with
    | .interrupt record => notify cap current record
    | _ => current) q

/-- No task transfer and no synchronous reentry are independent obligations.
    The scheduler alone does not establish the second premise. -/
theorem project_interval (cap : Nat) (f : Frame S E) (trace : List (Event S E))
    (cooperative : ∀ e ∈ trace, switches e = false)
    (noCallback : ∀ e ∈ trace, reenters e = false) :
    run cap f trace =
      ⟨f.actor, sequential f.actor f.managed trace, publications cap f.irq trace⟩ := by
  induction trace generalizing f with
  | nil => rfl
  | cons e rest ih =>
    simp only [List.forall_mem_cons] at cooperative noCallback
    change run cap (step cap f e) rest = _
    rw [ih _ cooperative.2 noCallback.2]
    cases e with
    | instruction | interrupt => rfl
    | transfer => cases cooperative.1
    | callback => cases noCallback.1

/-- Rewrite the input of any task-local operation (including IpcChannel.submit
    and retire) across an arbitrary sequence of interrupt publications. -/
theorem irq_gap (cap : Nat) (f : Frame S E) (events : List E) :
    let after := run cap f (events.map Event.interrupt)
    after.actor = f.actor ∧ after.managed = f.managed := by
  rw [project_interval cap f _ (by simp [switches]) (by simp [reenters])]
  simp only [true_and]
  induction events with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem notify_fifo (cap : Nat) (q : Notifications E) (e : E) :
    (notify cap q e).fifo = InterruptFIFO.step cap q.fifo (.offer e) := by
  unfold notify
  split <;> rfl

theorem irq_valid (cap : Nat) (f : Frame S E) (events : List E)
    (h : InterruptFIFO.Valid cap f.irq.fifo) :
    InterruptFIFO.Valid cap (run cap f (events.map Event.interrupt)).irq.fifo := by
  induction events generalizing f with
  | nil => exact h
  | cons e es ih =>
    refine ih (step cap f (.interrupt e)) ?_
    change InterruptFIFO.Valid cap (notify cap f.irq e).fifo
    rw [notify_fifo]
    exact InterruptFIFO.valid_step cap _ _ h

-- Scope checks. An interrupt can change the pending bit. A callback can
-- invalidate a check, and a direct handoff can change who does the write.
example : (run 1 (⟨1, 0, {}⟩ : Frame Nat Nat) [.interrupt 7]).irq.pending = true := by decide

/-- A single synchronous callback preserves the actor and applies its state update. -/
theorem callback_effect (cap : Nat) (f : Frame S E) (op : S → S) :
    let after := run cap f [.callback op]
    after.actor = f.actor ∧ after.managed = op f.managed := ⟨rfl, rfl⟩

/-- A callback can set a stop request without switching tasks. Dropping
    callbacks from the trace would leave the caller with the old decision. -/
theorem reentrant_stop (cap : Nat) (f : Frame Bool E) (notStopping : f.managed = false) :
    let trace : List (Event Bool E) := [.callback (fun _ => true)]
    (∀ e ∈ trace, switches e = false) ∧
      (run cap f trace).actor = f.actor ∧
      (run cap f trace).managed ≠ sequential f.actor f.managed trace := by
  refine ⟨by simp [switches], (callback_effect cap f (fun _ => true)).1, ?_⟩
  change true ≠ f.managed
  simp [notStopping]

example : (run 1 (⟨1, 0, {}⟩ : Frame Nat Nat)
    [.transfer .handoff 2, .instruction fun actor _ => actor]).managed = 2 := by decide

end Fireball.Tier1.Coos.Execution
