import Fireball.Tier2.Interpreter.Branch

namespace Fireball.Tier2

open Fireball.Wasm

/- TEST-INTP-101, OperandSpSyncBoundary. A handler passes a live cursor.
   Only a resolved head consults the block reference. Pending terminators
   and interior exits resume the opcode at the supplied cursor. -/
namespace Continuation

open Branch

-- The reason is carried by the context at the end of a dispatch chain.
inductive Exit where
  | trap (code : Nat)
  | completed
  | yielded
  | host
  | paused

structure Selection where
  slots : Nat
  disabled : Nat

inductive Destination where
  | opcode
  | head (ref : Nat)
  | boundary (reason : Exit)

inductive Action where
  | interpret
  | observe
  | trace (slot : Nat)
  | publish (reason : Exit)

def select (cfg : Selection) : Destination → Action
  | .opcode => .interpret
  | .head ref =>
    if ref ≥ cfg.disabled then .interpret
    else if ref < cfg.slots then .trace ref
    else .observe
  | .boundary reason => .publish reason

-- The shared stack holds the words. Its depth models sp relative to the base.
structure Saved where
  ip : Nat
  sp : Nat
  rel : Nat

def save (c : Cursor) : Saved := ⟨c.pc, c.operands.length, c.rel⟩

-- Control transfers compute the next cursor from live arguments only.
abbrev Transfer := Cursor → Cursor × Destination
abbrev Event := Action × Nat × Saved

def synchronize (eager : Bool) (old : Saved) (next : Cursor) : Action → Saved
  | .interpret => if eager then save next else old
  | _ => save next

def step (cfg : Selection) (eager : Bool) (saved : Saved) (next : Cursor) (dest : Destination) :
    Saved × List Event :=
  let action := select cfg dest
  let snapshot := synchronize eager saved next action
  let events := match action with
    | .interpret => []
    | _ => [(action, next.blockIndex, snapshot)]
  (snapshot, events)

def run (cfg : Selection) (eager : Bool) (live : Cursor) (saved : Saved) :
    List Transfer → Cursor × Saved × List Event
  | [] => (live, save live, [])
  | move :: rest =>
    let (next, dest) := move live
    let (sync, events) := step cfg eager saved next dest
    match dest with
    | .boundary _ => (next, sync, events)
    | _ =>
      let (last, finalState, later) := run cfg eager next sync rest
      (last, finalState, events ++ later)

/-- For any finite path, observers and the final boundary see the same
    state as with a write after every transfer, even with stale saved fields. -/
theorem deferred_sync (cfg : Selection) (moves : List Transfer) (live : Cursor) (old fresh : Saved) :
    run cfg false live old moves = run cfg true live fresh moves := by
  induction moves generalizing live old fresh with
  | nil => rfl
  | cons move rest ih =>
    simp only [run]
    cases move live with
    | mk next dest =>
      cases dest with
      | boundary reason => simp [step, synchronize, select]
      | opcode => exact ih next old (save next)
      | head ref =>
        rw [ih next _ (step cfg true fresh next (.head ref)).1]
        cases hs : select cfg (.head ref) <;> simp [step, synchronize, hs]

/-- TEST-INTP-01. A continuing handler passes the entire live cursor to
    its successor even when the saved ip/sp/rel are stale. -/
theorem pass_live (cfg : Selection) (move : Transfer) (live next : Cursor) (old : Saved)
    (rest : List Transfer) (go : move live = (next, .opcode)) :
    run cfg false live old (move :: rest) = run cfg false next old rest := by
  simp [run, go, step, select, synchronize]

/-- A stop publishes exactly the supplied position and reason, once. -/
theorem stop_once (cfg : Selection) (eager : Bool) (move : Transfer) (live next : Cursor)
    (old : Saved) (reason : Exit) (rest : List Transfer)
    (stop : move live = (next, .boundary reason)) :
    run cfg eager live old (move :: rest) =
      (next, save next, [(.publish reason, next.blockIndex, save next)]) := by
  simp [run, stop, step, select, synchronize]

/-- Prefix effects remain visible. No suffix of the same chain can
    overwrite the first exit, even if an earlier handler already stopped. -/
theorem stop_suffix (cfg : Selection) (eager : Bool) (live : Cursor) (old : Saved)
    (before suffix : List Transfer) (stop : Transfer)
    (ends : ∀ c, ∃ reason, (stop c).2 = .boundary reason) :
    run cfg eager live old (before ++ stop :: suffix) =
      run cfg eager live old (before ++ [stop]) := by
  induction before generalizing live old with
  | nil =>
    obtain ⟨reason, h⟩ := ends live
    have hit : stop live = ((stop live).1, .boundary reason) := by rw [← h]
    exact (stop_once cfg eager stop live _ old reason suffix hit).trans
      (stop_once cfg eager stop live _ old reason [] hit).symm
  | cons move before ih =>
    simp only [List.cons_append, run]
    cases move live with
    | mk next dest => cases dest <;> simp only [ih]

/-- No second block selection or snapshot for a pending opcode or an
    unobserved head. An observed head publishes the destination exactly once. -/
theorem local_continuation (cfg : Selection) (ref : Nat)
    (counting : cfg.slots ≤ ref) (active : ref < cfg.disabled) (old : Saved) (next : Cursor) :
    step cfg false old next .opcode = (old, []) ∧
    step cfg false old next (.head cfg.disabled) = (old, []) ∧
    step cfg false old next (.head (cfg.disabled + 1)) = (old, []) ∧
    step cfg false old next (.head ref) =
      (save next, [(.observe, next.blockIndex, save next)]) := by
  refine ⟨rfl, ?_, ?_, ?_⟩ <;>
  simp [step, select, synchronize, Nat.not_le.mpr active, Nat.not_lt.mpr counting]

-- The compiler classifies the resolved exit. A pending instruction
-- always takes priority, even if it is at the head of its block.
def traceExit (pending : Bool) (block : Block) (next : Cursor) (ref : Nat) : Destination :=
  if pending || next.pc != block.headPc then .opcode else .head ref

theorem interior_exit (cfg : Selection) (old : Saved) (block : Block) (next : Cursor) (ref : Nat)
    (pending : Bool) (inside : pending = true ∨ next.pc ≠ block.headPc) :
    step cfg false old next (traceExit pending block next ref) = (old, []) := by
  rcases inside with h | h <;> simp [traceExit, h, step, synchronize, select]

/-- A resident successor is entered once, even without a chain link. -/
theorem resident_entry (cfg : Selection) (old : Saved) (block : Block) (next : Cursor) (slot : Nat)
    (atHead : next.pc = block.headPc) (cap : cfg.slots ≤ cfg.disabled) (resident : slot < cfg.slots) :
    step cfg false old next (traceExit false block next slot) =
      (save next, [(.trace slot, next.blockIndex, save next)]) := by
  have active : slot < cfg.disabled := Nat.lt_of_lt_of_le resident cap
  simp [traceExit, atHead, step, synchronize, select, Nat.not_le.mpr active, resident]

end Continuation

end Fireball.Tier2
