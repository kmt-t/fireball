namespace Fireball.Tier3

namespace DebugControl

-- TEST-DBG-27. A task owns only the invocation it suspended. A direct
-- invocation may coexist with a task registered for an earlier invocation.
inductive Actor where
  | guest
  | debugger
  deriving DecidableEq

def owner (entry : Nat) (task : Option Nat) : Actor :=
  if task = some entry then .guest else .debugger

inductive Mode where
  | stopped
  | single
  | running

-- One dispatch opportunity at an instruction boundary. The instruction
-- semantics (including the next PC) are independent of the scheduler.
variable {σ : Type} (instruction : σ → σ) (entry : Nat) (task : Option Nat)

-- A grant carries the mode to retain after executing one instruction.
def grant (mode : Mode) (actor : Actor) : Option Mode :=
  if actor = owner entry task then
    match mode with
    | .stopped => none
    | .single => some .stopped
    | .running => some .running
  else none

def dispatch (s : Mode × σ) (actor : Actor) : Mode × σ :=
  match grant entry task s.1 actor with
  | none => s
  | some next => (next, instruction s.2)

-- This also covers instructions that leave the observable state unchanged.
theorem exclusive (mode : Mode) (a b : Actor)
    (ha : grant entry task mode a ≠ none)
    (hb : grant entry task mode b ≠ none) : a = b := by
  have owns (x : Actor) (h : grant entry task mode x ≠ none) :
      x = owner entry task := by
    by_cases same : x = owner entry task
    · exact same
    · exact False.elim (h (by simp [grant, same]))
  exact (owns a ha).trans (owns b hb).symm

theorem stopped_preserved (x : σ) (turns : List Actor) :
    turns.foldl (dispatch instruction entry task) (.stopped, x) = (.stopped, x) := by
  induction turns with
  | nil => rfl
  | cons a _ ih =>
    have idle : dispatch instruction entry task (.stopped, x) a = (.stopped, x) := by
      simp [dispatch, grant]
    rw [List.foldl_cons, idle, ih]

-- No fairness premise. Before the first owner turn no instruction runs.
-- Afterwards even an arbitrary number of owner turns cannot run a second one.
theorem single_step (x : σ) (turns : List Actor) :
    turns.foldl (dispatch instruction entry task) (.single, x) =
      if owner entry task ∈ turns then (.stopped, instruction x) else (.single, x) := by
  induction turns with
  | nil => simp
  | cons a rest ih =>
    rw [List.foldl_cons]
    by_cases h : a = owner entry task
    · subst a
      rw [show dispatch instruction entry task (.single, x) (owner entry task) =
            (.stopped, instruction x) by simp [dispatch, grant], stopped_preserved]
      simp
    · rw [show dispatch instruction entry task (.single, x) a = (.single, x) by simp [dispatch, grant, h], ih]
      simp [Ne.symm h]

theorem task_continue (x : σ) :
    [Actor.debugger, .guest, .debugger].foldl
      (dispatch instruction entry (some entry)) (.running, x) = (.running, instruction x) := by
  simp [dispatch, grant, owner]

-- TEST-DBG-33. The rest of a packet may write registers or grant execution.
-- Neither effect nor PC resolution runs on rejection.
def pcRequest (yielded : Bool) (pc : σ → Nat) (relocate : σ → Nat → σ)
    (commit : σ → σ) (s : σ) (address : Option Nat) : Bool × σ :=
  match address with
  | none => (true, commit s)
  | some target =>
    if target = pc s then (true, commit s)
    else if yielded then (false, s)
    else (true, commit (relocate s target))

theorem yielded_pc_atomic (pc : σ → Nat) (relocate : σ → Nat → σ)
    (commit : σ → σ) (s : σ) (target : Nat) (different : target ≠ pc s) :
    pcRequest true pc relocate commit s (some target) = (false, s) ∧
    pcRequest true pc relocate commit s (some (pc s)) = (true, commit s) ∧
    pcRequest true pc relocate commit s none = (true, commit s) ∧
    pcRequest false pc relocate commit s (some target) = (true, commit (relocate s target)) := by
  simp [pcRequest, different]

-- TEST-DBG-29. A resumed host call can return without visiting an instruction.
-- At the next instruction boundary, decide whether to stop and consume the skip.
def checkBreakpoint (active : Nat) (skip : Option Nat) (hit : Bool) : Bool × Option Nat :=
  if skip = some active then (false, none) else (hit, none)

-- TEST-DBG-31. Only the root context runs the breakpoint hook. If a child
-- resumes first, the next root instruction is the caller's return site.
def resumeSkip (entry : Nat) (hasChild : Bool) : Option Nat :=
  if hasChild then none else some entry

theorem resume_at_root (hasChild hit : Bool) :
    checkBreakpoint entry (resumeSkip entry hasChild) hit = (hasChild && hit, none) := by
  cases hasChild <;> simp [resumeSkip, checkBreakpoint]

theorem stale_skip (previous : Nat) (different : previous ≠ entry) (hit : Bool) :
    checkBreakpoint entry (some previous) hit = (hit, none) := by
  simp [checkBreakpoint, different]

theorem skip_once (firstHit nextHit : Bool) :
    let first := checkBreakpoint entry (some entry) firstHit
    first.1 = false ∧ checkBreakpoint entry first.2 nextHit = (nextHit, none) := by
  simp [checkBreakpoint]

end DebugControl

end Fireball.Tier3
