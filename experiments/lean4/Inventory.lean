import Lean
import Fireball

/-! Review tooling only. Read the elaborated public entry point and emit JSON lines.
    Match source positions separately so that generated declarations cannot inflate counts. -/
open Lean Elab Command

private def names (ns : Array Name) : Array String :=
  (ns.map Name.toString).qsort (· < ·)

run_cmd do
  let env ← getEnv
  let mut localNames : NameSet := {}
  for mod in env.header.moduleNames, data in env.header.moduleData do
    if (`Fireball).isPrefixOf mod then
      for c in data.constants do
        localNames := localNames.insert c.name
  for mod in env.header.moduleNames, data in env.header.moduleData do
    if (`Fireball).isPrefixOf mod then
      IO.println (Json.mkObj [("module", toJson mod.toString)]).compress
      for c in data.constants do
        let .thmInfo thm := c | continue
        let refs := fun (e : Expr) => names (e.getUsedConstants.filter localNames.contains)
        let some loc ← findDeclarationRanges? c.name | do
          let used := refs thm.type ++ refs thm.value
          if !used.isEmpty then
            IO.println (Json.mkObj [("aux", toJson c.name.toString), ("proof", toJson used)]).compress
          continue
        let ty ← liftTermElabM do
          return (← Meta.ppExpr thm.type).pretty 120
        IO.println (Json.mkObj [
          ("projection", toJson (env.isProjectionFn c.name)),
          ("module", toJson mod.toString), ("line", toJson loc.selectionRange.pos.line),
          ("name", toJson (privateToUserName c.name).toString), ("id", toJson c.name.toString),
          ("type", toJson ty), ("signature", toJson (refs thm.type)),
          ("proof", toJson (refs thm.value)), ("axioms", toJson (names (← collectAxioms c.name)))
        ]).compress
