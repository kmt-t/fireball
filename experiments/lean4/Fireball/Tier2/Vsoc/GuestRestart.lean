import Fireball.Tier2.Vsoc.Lifecycle

namespace Fireball.Tier2.GuestRestart

/-- WASI ends the whole task at any call depth and has no errno continuation. -/
inductive ProcExitResult where
  | exited (status : UInt32)
  | trap

inductive ExitAction where
  | halt | reset
  deriving DecidableEq

inductive ExitDecision where
  | accepted | nosys | acces | busy
  deriving DecidableEq

/-- An accepted exit has no continuation. Reclamation is the only transition
    handing a boot input to the supervisor. It can observe a late shutdown. -/
def afterExit {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest) : Option Guest :=
  (reclaim ()).bind fun boot => prepareGuest (load boot) start

theorem restarted_iff {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest) (ready : Guest) :
    afterExit reclaim load start = some ready ↔
      ∃ boot candidate, reclaim () = some boot ∧ load boot = some candidate ∧
        start candidate = some ready := by
  cases h : reclaim () <;> simp [afterExit, h, published_iff_ready]

/-- The continuation includes TCB reservation, heap acquisition and entry setup.
    Check the supervisor at registration, including after a boot callback. -/
def registerGuest {S A : Type} (stopping : Bool) (s : S)
    (start : S → S × Option A) : S × Option A :=
  if stopping then (s, none) else start s

theorem registration_iff {S A : Type} (stopping : Bool) (s : S)
    (start : S → S × Option A) (next : S) (id : A) :
    registerGuest stopping s start = (next, some id) ↔
      stopping = false ∧ start s = (next, some id) := by
  cases stopping <;> simp [registerGuest]

theorem restart_registration_iff {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (stopping : Guest → Bool)
    (start : Guest → Guest × Option Guest) (ready : Guest) :
    afterExit reclaim load (fun g => (registerGuest (stopping g) g start).2) = some ready ↔
      ∃ b g, reclaim () = some b ∧ load b = some g ∧
        stopping g = false ∧ (start g).2 = some ready := by
  rw [restarted_iff]
  have gate (g : Guest) : (registerGuest (stopping g) g start).2 = some ready ↔
      stopping g = false ∧ (start g).2 = some ready := by
    cases stopping g <;> simp [registerGuest]
  simp only [gate]

theorem failed_boot_absent {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest)
    (failed : ∀ b g, load b = some g → start g = none) :
    afterExit reclaim load start = none := by
  unfold afterExit
  cases reclaim () with
  | none => rfl
  | some b =>
    simp only [Option.bind_some, prepareGuest]
    cases h : load b with
    | none => rfl
    | some g => exact failed b g h

/-- Rejection preserves the entire old runtime. After admission, normal shutdown
    (including debugger detach) and permission to reuse the slot gate the new boot. -/
def replaceGuest {Boot Guest : Type} (old : Guest) (admitted : Option Boot)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest) :
    Option Guest :=
  match admitted with
  | none => some old
  | some boot => afterExit (fun _ => if shutdown () then some boot else none) load start

theorem rejected_keeps_guest {Boot Guest : Type} (old : Guest)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest) :
    replaceGuest old none shutdown load start = some old := rfl

theorem replacement_started_iff {Boot Guest : Type} (old : Guest) (boot : Boot)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest)
    (ready : Guest) :
    replaceGuest old (some boot) shutdown load start = some ready ↔
      shutdown () = true ∧ ∃ g, load boot = some g ∧ start g = some ready := by
  cases h : shutdown () <;> simp [replaceGuest, afterExit, h, published_iff_ready]

end Fireball.Tier2.GuestRestart
