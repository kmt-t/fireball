namespace Fireball.Tier3

/-! ### 3. Bit-flag W^X permission state machine (physical MPU/PTE: TBD) -/

structure PagePerm where
  writable   : Bool
  executable : Bool
deriving DecidableEq, Repr

def wxInvariant (p : PagePerm) : Prop :=
  ¬(p.writable = true ∧ p.executable = true)

inductive PermOp where
  | beginWrite
  | sealExecute
  | lockPage
deriving DecidableEq, Repr

def applyPermOp : PermOp → PagePerm → PagePerm
  | .beginWrite, _  => { writable := true, executable := false }
  | .sealExecute, _ => { writable := false, executable := true }
  | .lockPage, _    => { writable := false, executable := false }

def canPatch (p : PagePerm) : Bool := p.writable && !p.executable
def canExecute (p : PagePerm) : Bool := p.executable && !p.writable

/-- Every permission transition restores and preserves `¬(W ∧ X)`, even from `(W=true, X=true)`. -/
theorem wxInvariant_preserved_by_op (op : PermOp) (p : PagePerm) :
    wxInvariant (applyPermOp op p) := by
  cases op <;> simp [applyPermOp, wxInvariant]

/-- Patching and execution guards are mutually exclusive for every possible bit-flag state. -/
theorem canPatch_excludes_canExecute (p : PagePerm) :
    ¬(canPatch p = true ∧ canExecute p = true) := by
  cases p with
  | mk w x => cases w <;> cases x <;> decide

theorem beginWrite_disables_execute (p : PagePerm) :
    canExecute (applyPermOp .beginWrite p) = false := rfl

theorem sealExecute_disables_write (p : PagePerm) :
    canPatch (applyPermOp .sealExecute p) = false := rfl

end Fireball.Tier3
