import Lean
import Fireball

/-! Review only. Keep the direction and guards of each conclusion. A path is
    a dependency of a *term* on a bound variable, not an executable function. -/
open Lean Meta Elab Command

namespace ObservationReview

private def pretty (e : Expr) : MetaM String := do
  return (← ppExpr e).pretty 120

private def visibleArgs (env : Environment) (fn : Name) (args : Array Expr) : Array (Nat × Expr) := Id.run do
  let mut ty : Option Expr := (env.find? fn).map (·.type)
  let mut out := #[]
  for i in [:args.size] do
    if let some (.forallE _ _ b info) := ty then
      if info.isExplicit then out := out.push (i, args[i]!)
      ty := some b
    else
      ty := none
      out := out.push (i, args[i]!)
  return out

-- Opaque branches, lambdas and matchers stay in the displayed endpoint.
-- Never splice their alternatives into an unconditional path.
private partial def paths (env : Environment) (inputs : Array Expr) (e : Expr)
    (trail : List (String × Nat) := []) : MetaM (Array Json) := do
  let e := e.consumeMData
  if let some i := inputs.findIdx? (· == e) then
    return #[Json.mkObj [("input", toJson i), ("steps", toJson trail)]]
  if let .letE _ _ v b _ := e then return ← paths env inputs (b.instantiate1 v) trail
  unless e.isApp do return #[]
  let fn := e.getAppFn
  let mut out := #[]
  if let some n := fn.constName? then
    if let some (.thmInfo _) := env.find? n then return #[]
    if n == ``ite || n == ``dite || n.toString.contains ".match_" then return #[]
    for (i, a) in visibleArgs env n e.getAppArgs do
      out := out ++ (← paths env inputs a (((privateToUserName n).toString, i) :: trail))
  else if fn.isFVar then
    let label := "@" ++ (← pretty fn)
    for a in e.getAppArgs, i in [:e.getAppNumArgs] do
      out := out ++ (← paths env inputs a ((label, i) :: trail))
  return out

private def endpoint (inputs : Array Expr) (e : Expr) : MetaM Json := do
  let env ← getEnv
  let mut bare := e.consumeMData
  let wrapped := bare.isAppOfArity ``Option.some 2
  if wrapped then bare := bare.appArg!.consumeMData
  let identity := inputs.findIdx? (· == bare)
  let routes ← paths env inputs e
  let operations := e.getUsedConstants.filter fun n =>
    (`Fireball).isPrefixOf n && (env.find? n).any (fun info => info matches .defnInfo _)
  return Json.mkObj [("text", toJson (← pretty e)), ("paths", toJson routes),
    ("identity", toJson identity), ("wrapped", toJson wrapped),
    ("operations", toJson ((operations.map Name.toString).qsort (· < ·)))]

private partial def claims (e : Expr) (inputs : Array Expr := #[]) (guards : Array String := #[]) :
    MetaM (Array Json) := do
  let e := e.consumeMData
  if let .letE _ _ v b _ := e then return ← claims (b.instantiate1 v) inputs guards
  if let .forallE name dom b bi := e then
    return ← withLocalDecl name bi dom fun x => do
      if ← isProp dom then
        claims (b.instantiate1 x) inputs (guards.push (← pretty dom))
      else
        claims (b.instantiate1 x) (inputs.push x) guards
  if e.isAppOfArity ``And 2 then
    return (← claims e.appFn!.appArg! inputs guards) ++ (← claims e.appArg! inputs guards)
  let rel := e.getAppFn.constName?.map privateToUserName
  let op := (rel.map Name.toString).getD "other"
  let binary := ["Eq", "Iff", "LT.lt", "LE.le", "GE.ge", "GT.gt", "Ne", "Membership.mem"].contains op
  let lhs := if binary then e.appFn!.appArg! else e
  let rhs ← if binary then endpoint inputs e.appArg! else pure Json.null
  let context ← inputs.mapM fun x => do
    return (← pretty x, ← pretty (← inferType x))
  return #[Json.mkObj [("inputs", toJson context), ("guards", toJson guards), ("op", toJson op),
    ("left", ← endpoint inputs lhs), ("right", rhs)]]

run_cmd do
  let env ← getEnv
  for mod in env.header.moduleNames, data in env.header.moduleData do
    unless (`Fireball).isPrefixOf mod do continue
    for c in data.constants do
      let .thmInfo t := c | continue
      if env.isProjectionFn c.name || (← findDeclarationRanges? c.name).isNone then continue
      let ty ← liftTermElabM (pretty t.type)
      let parts ← liftTermElabM (claims t.type)
      let projections := t.type.getUsedConstants.filter fun n =>
        (`Fireball).isPrefixOf n && env.isProjectionFn n
      IO.println (Json.mkObj [("id", toJson c.name.toString), ("type", toJson ty), ("claims", toJson parts),
        ("fields", toJson ((projections.map Name.toString).qsort (· < ·)))]).compress
end ObservationReview
