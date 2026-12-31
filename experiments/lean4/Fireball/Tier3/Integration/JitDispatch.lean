import Fireball.Tier2.Observability.Events
import Fireball.Tier2.Interpreter.Branch
import Fireball.Tier2.Interpreter.Continuation
import Fireball.Tier3.Plugins.Debugger.Control
import Fireball.Tier3.Plugins.Jit.BlockRef
import Fireball.Tier3.Plugins.Jit.Yield

namespace Fireball.Tier3

namespace BlockRef

variable {s t d : Nat}

open Fireball.Tier2.Continuation in
theorem dispatch (h : fits s t d) (x : State s t) :
    select ⟨s, d⟩ (.head (encode d x)) =
      match x with
      | .resident slot => Action.trace slot.val
      | .counting _ => Action.observe
      | .disabled => Action.interpret := by
  simp only [select]
  unfold fits at h
  cases x with
  | resident slot =>
    have active : ¬ slot.val ≥ d := by omega
    simp [encode, active, slot.isLt]
  | counting n =>
    have active : ¬ s + n.val ≥ d := by omega
    have noSlot : ¬ s + n.val < s := by omega
    simp [encode, active, noSlot]
  | disabled => simp [encode]

variable (result : Option (Fin s))

open Fireball.Tier2.Continuation in
theorem threshold_dispatch (h : fits s t d) :
    select ⟨s, d⟩ (.head (visits d result (initial s t) t)) =
      match result with
      | some slot => Action.trace slot.val
      | none => Action.interpret := by
  rw [at_threshold result h]
  cases result with
  | some slot => exact dispatch h (.resident slot)
  | none => exact dispatch h .disabled

end BlockRef

/- TEST-INTP-99. One taken edge owns the restored cursor until dispatch.
   Only the backedge suspension is modeled here. A poll without execution
   budget cannot consume it. Cache references can change while suspended. -/
namespace Backedge

open Fireball.Tier2.Branch

structure Landing where
  edge : BackedgeState
  target : Cursor

def arrive (s : BackedgeState) (target : Cursor) (ref : Nat) :
    Landing × List (Cursor × Nat) :=
  let next := stepBackedge s true
  (⟨next, target⟩, if next.yielded then [] else [(target, ref)])

def resume (s : Landing) : List (Option Nat) → Landing × List (Cursor × Nat)
  | [] => (s, [])
  | none :: rest => resume s rest
  | some ref :: rest =>
    if s.edge.yielded then
      let (last, events) := resume { s with edge.yielded := false } rest
      (last, (s.target, ref) :: events)
    else resume s rest

theorem no_replay (s : Landing) (ready : s.edge.yielded = false)
    (polls : List (Option Nat)) : resume s polls = (s, []) := by
  induction polls with
  | nil => rfl
  | cons poll _ ih => cases poll <;> simp [resume, ready, ih]

theorem resume_once (s : BackedgeState) (target : Cursor) (old current waits : Nat)
    (later : List (Option Nat)) (hit : s.count + 1 ≥ s.threshold) :
    let (stopped, events) := arrive s target old
    let pending := List.replicate waits (none : Option Nat)
    events = [] ∧ stopped = ⟨⟨0, s.threshold, true⟩, target⟩ ∧
    resume stopped pending = (stopped, []) ∧
    resume stopped (pending ++ some current :: later) =
      (⟨⟨0, s.threshold, false⟩, target⟩, [(target, current)]) := by
  induction waits with
  | zero =>
    simp [arrive, stepBackedge, hit, resume,
      no_replay ⟨⟨0, s.threshold, false⟩, target⟩ rfl later]
  | succ _ ih => simpa only [List.replicate_succ, List.cons_append, resume] using ih

-- Any number of debugger PC writes between arrival and dispatch leaves the
-- original block, PC, annotation offset and operands for the first real turn.
theorem resume_after_pc_writes (s : BackedgeState) (target : Cursor) (old current waits : Nat)
    (later : List (Option Nat)) (hit : s.count + 1 ≥ s.threshold)
    (relocate : Landing → Nat → Landing) (writes : List Nat) :
    let stopped := (arrive s target old).1
    let after := writes.foldl (fun l addr =>
      (DebugControl.pcRequest l.edge.yielded (fun x => x.target.pc) relocate id l (some addr)).2) stopped
    resume after (List.replicate waits none ++ some current :: later) =
      (⟨⟨0, s.threshold, false⟩, target⟩, [(target, current)]) := by
  have pending : (arrive s target old).1.edge.yielded = true := by
    simp [arrive, stepBackedge, hit]
  induction writes with
  | nil => exact (resume_once s target old current waits later hit).2.2.2
  | cons addr rest ih =>
    simp only [List.foldl_cons, pending, DebugControl.pcRequest, id_eq]
    split <;> exact ih

example : resume (arrive ⟨0, 1, false⟩ ⟨0, 5, 0, [42]⟩ 255).1 [none, some 0, some 1] =
    (⟨⟨0, 1, false⟩, ⟨0, 5, 0, [42]⟩⟩, [(⟨0, 5, 0, [42]⟩, 0)]) :=
  (resume_once ⟨0, 1, false⟩ ⟨0, 5, 0, [42]⟩ 255 0 1 [some 1] (by decide)).2.2.2

end Backedge

namespace TraceExit

open Fireball.Tier2.Branch Fireball.Tier2.Continuation

inductive Exit where
  | head (block : Nat)
  | opcode (block pc rel : Nat)

/-- Conditional exits have two heads. An opcode cannot be a chain target. -/
inductive Routes where
  | single (exit : Exit)
  | branch (fallthrough taken : Nat)

def choose (taken : Bool) : Routes → Exit
  | .single e => e
  | .branch a b => .head (if taken then b else a)

structure Entry where
  cursor : Cursor
  action : Action
  backedges : Nat

/-- Logical interpreter coordinates, not the native constant-pool pointer. -/
def unlinked (blocks : Nat → Block) (refs : Nat → Nat) (cfg : Selection)
    (words : List Nat) (count : Nat) : Exit → Entry
  | .opcode b pc rel => ⟨⟨b, pc, rel, words⟩, select cfg .opcode, count⟩
  | .head b =>
    let target := blocks b
    let next : Cursor := ⟨b, target.headPc, target.entryRel, words⟩
    ⟨next, select cfg (traceExit false target next (refs b)), count⟩

/-- Direct dispatch uses the source block of the resident target trace. -/
def linked (blocks : Nat → Block) (owner : Nat → Nat) (slot : Nat)
    (words : List Nat) (count : Nat) : Entry :=
  let b := owner slot
  ⟨⟨b, (blocks b).headPc, (blocks b).entryRel, words⟩, .trace slot, count⟩

/-- The link is live, points to the selected head, and has no outstanding
    spill. Both paths consume the same already-accounted edge. -/
theorem linked_unlinked (blocks : Nat → Block) (refs : Nat → Nat) (owner : Nat → Nat)
    (cfg : Selection) (slot : Fin cfg.slots) (routes : Routes) (taken : Bool)
    (words : List Nat) (count : Nat) (cap : cfg.slots ≤ cfg.disabled)
    (target : choose taken routes = .head (owner slot.val))
    (live : refs (owner slot.val) = slot.val) :
    linked blocks owner slot.val words count =
      unlinked blocks refs cfg words count (choose taken routes) := by
  have active : slot.val < cfg.disabled := by omega
  rw [target]
  simp [linked, unlinked, traceExit, select, live,
    Nat.not_le.mpr active, slot.isLt]

theorem opcode_once (blocks : Nat → Block) (refs : Nat → Nat) (cfg : Selection) (b pc rel count : Nat)
    (prefixWords spill : List Nat) (taken : Bool) :
    unlinked blocks refs cfg (prefixWords ++ spill) count
        (choose taken (.single (.opcode b pc rel))) =
      ⟨⟨b, pc, rel, prefixWords ++ spill⟩, .interpret, count⟩ := rfl

end TraceExit

namespace Backedge
open Fireball.Tier2 Fireball.Tier2.RuntimeObservability Fireball.Tier2.Branch

/-- A taken edge produces a candidate only on the counter transition.
The runtime can consume that candidate without returning to the caller. -/
def boundary (pending : Bool) (c : GuestCall.Chain) (mode : Bool) : YieldBoundary :=
  ⟨c, if pending then some .backedge else none, mode⟩

theorem backedgeReturn (s : BackedgeState) (h : s.valid) (c : GuestCall.Chain)
    (mode : Bool) :
    let b := boundary (stepBackedge s true).yielded c mode
    let leaf := (GuestCall.flatten c).1
    let expected := if s.count + 1 = s.threshold ∧ mode = false then
        some (leaf.moduleId, leaf.pc, YieldReason.backedge) else none
    b.outcome = expected ∧ b.events = expected.toList := by
  dsimp only
  rw [YieldBoundary.events_eq]
  have hit := (backedge_increment s h).2
  cases e : (stepBackedge s true).yielded <;> cases mode <;>
    simp [← hit, e, boundary, YieldBoundary.outcome, YieldBoundary.returned]

/-- The committed target must be the resume PC of the active leaf. -/
theorem landingEvents (s : BackedgeState) (h : s.valid) (target : Cursor) (ref : Nat)
    (c : GuestCall.Chain) (pc : (GuestCall.flatten c).1.pc = target.pc) (mode : Bool) :
    let stopped := (arrive s target ref).1
    let b := boundary stopped.edge.yielded c mode
    b.events = if s.count + 1 = s.threshold ∧ mode = false then
      [((GuestCall.flatten c).1.moduleId, stopped.target.pc, YieldReason.backedge)] else [] := by
  simpa [arrive, pc, apply_ite Option.toList] using (backedgeReturn s h c mode).2

/-- Original threshold-only statement for the externally returning mode. -/
theorem backedgeEvents (s : BackedgeState) (h : s.valid) (c : GuestCall.Chain) :
    let leaf := (GuestCall.flatten c).1
    yieldEvents (stepBackedge s true).yielded .backedge c =
      if s.count + 1 = s.threshold then [(leaf.moduleId, leaf.pc, YieldReason.backedge)] else [] := by
  have exactEvents := (backedgeReturn s h c false).2
  cases e : (stepBackedge s true).yielded <;>
    simpa [boundary, YieldBoundary.events, YieldBoundary.returned, e,
      (yield_at_leaf c .backedge).2, apply_ite Option.toList] using exactEvents

end Backedge

end Fireball.Tier3
