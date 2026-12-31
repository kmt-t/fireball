import Fireball.Tier1.Core.Execution
import Fireball.Tier1.Interface.Service
import Fireball.Tier2.Vsoc.GuestRestart

namespace Fireball.Tier2

/-! SYS_HALT and SYS_RESET. Admission is for an authenticated running guest.
Only restart requires a boot plan and permission to start again.
The guest is a leaf. Its live IPC includes requests awaiting delivery. -/
namespace GuestRestart

open Fireball.Tier1

def admitHalt (id : Nat) (live : List Transaction) : Prop :=
  (retire ⟨none, some .running⟩ id live).phase = none

theorem halt_iff (id : Nat) (live : List Transaction) :
    admitHalt id live ↔ ∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id := by
  unfold admitHalt
  rw [normal_stop_drained _ _ _ rfl]
  simp

/-- Model the guest slot separately from other live execution instances. -/
def halt (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (i : Nat) : ServiceState :=
  retireAt slots id live i

theorem halt_local (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (running : slots id = ⟨none, some .running⟩) (accepted : admitHalt id live) :
    (halt id live slots id).phase = none ∧
      (∀ i, i ≠ id → halt id live slots i = slots i) ∧
      ∀ t ∈ live, halt id live slots t.sender = slots t.sender ∧
        halt id live slots t.receiver = slots t.receiver := by
  apply retire_local slots id live
  · rw [running]
  · rw [running]
    exact accepted

/-- Only returning from the outermost export releases the COOS task.
    A successful return keeps the runtime. None denotes a protocol trap. -/
def finishCall {α : Type} (depth id : Nat) (live : List Transaction) (result : α) : Option α :=
  match depth with
  | _ + 1 => some result
  | 0 => match (retire ⟨none, some .running⟩ id live).phase with
    | none => some result
    | some _ => none

theorem internal_return {α : Type} (depth id : Nat) (live : List Transaction) (result : α) :
    finishCall (depth + 1) id live result = some result := rfl

/-- The outer call depends only on halt admission. The transaction-level
    corollaries below also identify the parties to a blocking request. -/
theorem entry_outcome {α : Type} (id : Nat) (live : List Transaction) (result : α) :
    (∀ value, finishCall 0 id live result = some value ↔ admitHalt id live ∧ result = value) ∧
    (finishCall 0 id live result = none ↔ ¬ admitHalt id live) := by
  unfold finishCall admitHalt
  cases (retire ⟨none, some .running⟩ id live).phase <;> simp

theorem entry_return_iff {α : Type} (id : Nat) (live : List Transaction) (result value : α) :
    finishCall 0 id live result = some value ↔
      (∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id) ∧ result = value := by
  rw [(entry_outcome id live result).1 value, halt_iff]

theorem entry_trap_iff {α : Type} (id : Nat) (live : List Transaction) (result : α) :
    finishCall 0 id live result = none ↔ ∃ t ∈ live, t.sender = id ∨ t.receiver = id := by
  rw [(entry_outcome id live result).2, halt_iff]
  simp
  apply exists_congr
  intro t
  by_cases h : t.sender = id <;> simp [h]

def procExit (id : Nat) (live : List Transaction) (code : UInt32) : ProcExitResult :=
  match finishCall 0 id live code with
  | some status => .exited status
  | none => .trap

theorem proc_exit_iff (id : Nat) (live : List Transaction) (code status : UInt32) :
    procExit id live code = .exited status ↔ admitHalt id live ∧ code = status := by
  rw [← (entry_outcome id live code).1 status]
  unfold procExit
  cases finishCall 0 id live code <;> simp

theorem proc_exit_denied (id : Nat) (live : List Transaction) (code : UInt32) :
    procExit id live code = .trap ↔ ¬ admitHalt id live := by
  rw [← (entry_outcome id live code).2]
  unfold procExit
  cases finishCall 0 id live code <;> simp

theorem proc_exit_trap_iff (id : Nat) (live : List Transaction) (code : UInt32) :
    procExit id live code = .trap ↔ ∃ t ∈ live, t.sender = id ∨ t.receiver = id := by
  rw [proc_exit_denied, ← (entry_outcome id live code).2, entry_trap_iff]

/-- An authenticated call either exits with the supplied code or traps
    with a witness to the outstanding transaction. Neither resumes the caller. -/
theorem proc_exit_never_returns_to_guest (id : Nat) (live : List Transaction) (code : UInt32) :
    (procExit id live code = .exited code ∧ admitHalt id live) ∨
    (procExit id live code = .trap ∧ ∃ t ∈ live, t.sender = id ∨ t.receiver = id) := by
  by_cases ok : admitHalt id live
  · exact .inl ⟨(proc_exit_iff id live code code).mpr ⟨ok, rfl⟩, ok⟩
  · have trapped := (proc_exit_denied id live code).mpr ok
    exact .inr ⟨trapped, (proc_exit_trap_iff id live code).mp trapped⟩

theorem proc_exit_local (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (running : slots id = ⟨none, some .running⟩) (code status : UInt32)
    (done : procExit id live code = .exited status) :
    status = code ∧ (halt id live slots id).phase = none ∧
      ∀ i, i ≠ id → halt id live slots i = slots i := by
  obtain ⟨accepted, same⟩ := (proc_exit_iff id live code status).mp done
  have localStop := halt_local id live slots running accepted
  exact ⟨same.symm, localStop.1, localStop.2.1⟩

def admitReset (id : Nat) (live : List Transaction) (stopping : Bool) : Prop :=
  stopping = false ∧ admitHalt id live

theorem admitted_iff (id : Nat) (live : List Transaction) (stopping : Bool) :
    admitReset id live stopping ↔ stopping = false ∧
      ∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id := by
  rw [admitReset, halt_iff]

/-- TEST-SYS-02/03. The supervisor authenticates the current execution,
    not just its task number. Only acceptance installs an exit request. -/
def requestExit (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    ExitDecision × Option ExitAction :=
  if action = .reset ∧ boot = false then (.nosys, pending)
  else if !current then (.acces, pending)
  else if pending.isSome ∨ (action = .reset ∧ stopping) then (.busy, pending)
  else if (retire ⟨none, some .running⟩ id live).phase = none then
    (.accepted, some action)
  else (.busy, pending)

theorem exit_accepted_iff (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    (requestExit action boot current stopping pending id live).1 = .accepted ↔
      current = true ∧ pending = none ∧
        match action with
        | .halt => admitHalt id live
        | .reset => boot = true ∧ admitReset id live stopping := by
  cases action <;> cases pending <;> cases current <;> cases boot <;> cases stopping <;>
    simp [requestExit, admitReset, admitHalt, apply_ite Prod.fst]

theorem exit_rejected_preserves (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction)
    (rejected : (requestExit action boot current stopping pending id live).1 ≠ .accepted) :
    (requestExit action boot current stopping pending id live).2 = pending := by
  unfold requestExit at *
  grind

theorem exit_once (first next : ExitAction) (boot stopping : Bool)
    (id : Nat) (live : List Transaction) (later : List Transaction)
    (accepted : (requestExit first boot true stopping none id live).1 = .accepted) :
    let pending := (requestExit first boot true stopping none id live).2
    requestExit next true true stopping pending id later = (.busy, some first) := by
  have recorded : (requestExit first boot true stopping none id live).2 = some first := by
    unfold requestExit at *
    grind
  dsimp only
  rw [recorded]
  simp [requestExit]

theorem exit_not_current (action : ExitAction) (stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    requestExit action true false stopping pending id live = (.acces, pending) := by
  simp [requestExit]

theorem reset_without_boot (current stopping : Bool) (pending : Option ExitAction)
    (id : Nat) (live : List Transaction) :
    requestExit .reset false current stopping pending id live = (.nosys, pending) := by
  simp [requestExit]

open Coos.Execution in
theorem callback_blocks_registration {E S A : Type} (cap : Nat) (f : Frame Bool E)
    (running : f.managed = false) (s : S) (start : S → S × Option A) :
    let after := run cap f [.callback (fun _ => true)]
    after.actor = f.actor ∧ registerGuest after.managed s start = (s, none) ∧
      registerGuest f.managed s start = start s := by
  obtain ⟨actor, stopped⟩ := callback_effect cap f (fun _ => true)
  refine ⟨actor, ?_, ?_⟩
  · rw [stopped]
    rfl
  · rw [running]
    rfl

/-- Gate restart on RESET admission. The later registration check can still
suppress publication. Reclamation and its timing are supplied by the caller. -/
theorem resetPublication {Boot Guest : Type} (id : Nat) (live : List Transaction)
    (boot current stopping : Bool) (pending : Option ExitAction)
    (reclaim : Unit → Option Boot) (load : Boot → Option Guest)
    (lateStop : Guest → Bool) (start : Guest → Guest × Option Guest) (ready : Guest) :
    (if (requestExit .reset boot current stopping pending id live).1 = .accepted then
      afterExit reclaim load (fun g => (registerGuest (lateStop g) g start).2)
     else none) = some ready ↔
    (current = true ∧ pending = none ∧ boot = true ∧ admitReset id live stopping) ∧
    ∃ b g, reclaim () = some b ∧ load b = some g ∧
      lateStop g = false ∧ (start g).2 = some ready := by
  split <;> rename_i decision <;> rw [exit_accepted_iff] at decision <;>
    simp only at decision <;> simp [decision, restart_registration_iff]

end GuestRestart

end Fireball.Tier2
