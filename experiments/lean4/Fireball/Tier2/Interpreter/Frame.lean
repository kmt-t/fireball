namespace Fireball.Tier2

/-! Each module activation borrows the same runtime stacks. A saved caller
    denotes the instruction after call, including its module and live operands. -/
namespace GuestCall

structure Frame where
  moduleId : Nat
  functionId : Nat
  pc : Nat
  operands : List Nat
  locals : List Nat

inductive Stop where
  | yielded (value : Nat)
  | waiting

-- The active module may contain several ordinary function frames.
inductive Chain where
  | active (leaf : Frame) (localCallers : List Frame)
  | imported (callee : Chain) (caller : Frame) (localCallers : List Frame)

structure Saved where
  leaf : Frame
  callers : List Frame
  reason : Stop

def flatten : Chain → Frame × List Frame
  | .active f fs => (f, fs)
  | .imported c f fs => ((flatten c).1, (flatten c).2 ++ f :: fs)

def suspend (why : Stop) : Chain → Saved
  | .active f fs => ⟨f, fs, why⟩
  | .imported c f fs =>
      let inner := suspend why c
      { inner with callers := inner.callers ++ f :: fs }

theorem same_stack (c : Chain) (why : Stop) :
    suspend why c = ⟨(flatten c).1, (flatten c).2, why⟩ := by
  induction c with
  | active => rfl
  | imported _ _ _ ih => simp [suspend, flatten, ih]

def resume (s : Saved) (reply : Option Nat) : Option (Frame × List Frame) := do
  let value ← match s.reason with
    | .yielded result => some result
    | .waiting => reply
  return ({ s.leaf with operands := value :: s.leaf.operands }, s.callers)

-- TEST-VSOC-78. The host can request any new entry, including one that
-- would trap during lookup. Only an idle guest can run its effects.
def requestExport {α : Type} (state : Option Saved × α)
    (start : α → Option Saved × α) : Option Saved × α :=
  match state.1 with
  | none => start state.2
  | some _ => state

theorem busy_preserves_resume {α : Type} (c : Chain) (why : Stop) (history : α)
    (requests : List (α → Option Saved × α)) (reply : Option Nat) :
    let after := requests.foldl requestExport (some (suspend why c), history)
    after.1.bind (fun s => resume s reply) = resume (suspend why c) reply ∧
    after.2 = history := by
  induction requests with
  | nil => exact ⟨rfl, rfl⟩
  | cons _ _ ih => exact ih

theorem resumes_leaf (c : Chain) (v : Nat) :
    let top := (flatten c).1
    let rest := (flatten c).2
    resume (suspend (.yielded v) c) none =
        some ({ top with operands := v :: top.operands }, rest) ∧
    resume (suspend .waiting c) none = none ∧
    resume (suspend .waiting c) (some v) =
        resume (suspend (.yielded v) c) none := by
  simp only [same_stack]
  exact ⟨rfl, rfl, rfl⟩

def returnTo (results : List Nat) : List Frame → Option (Frame × List Frame)
  | [] => none
  | f :: fs => some ({ f with operands := results ++ f.operands }, fs)

theorem imported_return (callee caller : Frame) (rest : List Frame) (results : List Nat) :
    returnTo results (flatten (.imported (.active callee []) caller rest)).2 =
      returnTo results (flatten (.active callee (caller :: rest))).2 := by rfl

structure Fault where
  moduleId : Nat
  functionId : Nat
  pc : Nat
  code : Nat
  reason : String

inductive Diagnostic where
  | trap (fault : Fault)
  | exit (frame : Frame)

def capture (f : Frame) (code : Nat) (reason : String) : Fault :=
  ⟨f.moduleId, f.functionId, f.pc, code, reason⟩

-- Only the leaf emits a trap. An importing caller closes its own spans.
def unwind (code : Nat) (reason : String) : Chain → Fault × List Diagnostic
  | .active f fs =>
    let fault := capture f code reason
    (fault, .trap fault :: (f :: fs).map Diagnostic.exit)
  | .imported child f fs =>
    let result := unwind code reason child
    (result.1, result.2 ++ (f :: fs).map Diagnostic.exit)

theorem one_trap (c : Chain) (code : Nat) (reason : String) :
    let frames := flatten c
    let fault := capture frames.1 code reason
    unwind code reason c =
      (fault, .trap fault :: (frames.1 :: frames.2).map Diagnostic.exit) := by
  induction c with
  | active => rfl
  | imported _ _ _ ih => simp [unwind, flatten, ih, List.map_append]

end GuestCall

end Fireball.Tier2
