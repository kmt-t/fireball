import Lean

open Lean

private def names (xs : Array Name) : Json :=
  toJson ((xs.map Name.toString).qsort (· < ·))

private def kind : ConstantInfo → String
  | .axiomInfo _ => "axiom"
  | .defnInfo _ => "definition"
  | .thmInfo _ => "theorem"
  | .opaqueInfo _ => "opaque"
  | .quotInfo _ => "quotient"
  | .inductInfo _ => "inductive"
  | .ctorInfo _ => "constructor"
  | .recInfo _ => "recursor"

private def describe (name : Name) : CoreM Json := do
  let env ← getEnv
  let some info := env.find? name | throwError "unknown declaration: {name}"
  let some idx := env.getModuleIdxFor? name | throwError "no module for {name}"
  let some mod := env.header.moduleNames[idx.toNat]? | throwError "invalid module for {name}"
  -- Theorems require allowOpaque. Missing bodies and empty reference sets differ.
  let refs := match info.value? (allowOpaque := true) with
    | some value => names value.getUsedConstants
    | none => Json.null
  return Json.mkObj [
    ("module", toJson mod.toString), ("name", toJson name.toString),
    ("kind", toJson (kind info)), ("typeRefs", names info.type.getUsedConstants),
    ("bodyRefs", refs), ("axioms", names (← collectAxioms name))]

def main (args : List String) : IO Unit := do
  let mod :: first :: rest := args
    | throw (IO.userError "expected MODULE DECLARATION [DECLARATION ...]")
  initSearchPath (← findSysroot)
  let env ← importModules #[{ module := mod.toName }] {}
  let action := (first :: rest).mapM fun s => describe s.toName
  let (rows, _) ← action.toIO { fileName := "<review>", fileMap := default } { env }
  IO.println (toJson rows).compress
