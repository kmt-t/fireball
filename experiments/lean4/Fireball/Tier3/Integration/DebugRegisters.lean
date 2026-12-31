import Fireball.Tier2.Interpreter.Frame

namespace Fireball.Tier3

namespace DebugControl

-- TEST-DBG-34. The register view and the stop event follow the same module
-- links, even when several callers share a numeric PC or a function index.
open Fireball.Tier2.GuestCall

def registerFrame : Chain → Frame
  | .active leaf _ => leaf
  | .imported child _ _ => registerFrame child

theorem registers_at_resume (chain : Chain) (why : Stop) :
    registerFrame chain = (suspend why chain).leaf := by
  induction chain with
  | active => rfl
  | imported _ _ _ ih => exact ih

-- The proposed words are the result of validating the entire packet.
def writeRegisters (pc : Nat) (operands locals : List Nat) : Chain → Chain
  | .active leaf rest => .active { leaf with pc, operands, locals } rest
  | .imported child caller rest => .imported (writeRegisters pc operands locals child) caller rest

theorem register_write_preserves_callers (chain : Chain) (why : Stop)
    (pc : Nat) (operands locals : List Nat) :
    let saved := suspend why chain
    suspend why (writeRegisters pc operands locals chain) =
      { saved with leaf := { saved.leaf with pc, operands, locals } } := by
  induction chain with
  | active => rfl
  | imported _ _ _ ih => simp [writeRegisters, suspend, ih]

end DebugControl

end Fireball.Tier3
