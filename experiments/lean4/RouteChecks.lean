import Fireball.Foundation.Gluing
import Fireball.Wasm.Equivalence
import Fireball.Tier2.Memory.Devices
import Fireball.Tier2.Syscall.GuestIpc

/-! Review witnesses, outside the library. Use a common reference result on
    both paths. In particular, do not assume that an execution step is invertible. -/
namespace Fireball.RouteChecks
open Gluing

theorem coverChoice {K I : Type} {T : K → Type} {U : I → K → Prop}
    (a b : Cover U) (p : Parts U T) (h : Compatible p) :
    glue a p h = glue b p h :=
  unique_wiring a _ _ ((split_glue a p h).trans (split_glue b p h).symm)

open Wasm
theorem enginePaths (s t : TaggedExecState)
    (xs ys : List (ExecEngine × WellFormedRpnBlock))
    (initial : s.2 = t.2) (program : xs.map Prod.snd = ys.map Prod.snd) :
    Prod.map id Prod.snd (run
      (fun q a => engineBlockStep a.1 (moveExecEngine a.1 q) a.2) s xs) =
    Prod.map id Prod.snd (run
      (fun q a => engineBlockStep a.1 (moveExecEngine a.1 q) a.2) t ys) := by
  rw [rpn_jit_switching_preserves, rpn_jit_switching_preserves, initial, program]

open Tier2.AddressSpace.Stage3 in
theorem cachePaths (t : Table) (m : Memory) (c d : Cache)
    (mask other task dst src len : Nat) (ram : Bytes)
    (h : Coherent t m c mask) (k : Coherent t m d other) :
    transfer t m c mask task dst src len ram = transfer t m d other task dst src len ram := by
  rw [cached_transfer t m c mask task dst src len h ram,
    cached_transfer t m d other task dst src len k ram]
  rfl

open Tier2.GuestIpc in
theorem canonicalWire (xs : List Pair) :
    (decode (encode xs)).map encode = some (encode xs) := by
  rw [decode_encode]
  rfl

#print axioms coverChoice
#print axioms enginePaths
#print axioms cachePaths
#print axioms canonicalWire
end Fireball.RouteChecks
