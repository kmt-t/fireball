import Fireball.Wasm.Semantics
import Fireball.Wasm.Types

namespace Fireball.Tier2

open Fireball.Wasm

/-! ### 4. `call_indirect` dynamic type-check soundness -/

structure FuncSig where
  params  : List ValType
  results : List ValType
deriving DecidableEq, Repr

namespace SharedTable

/-- The runtime identity denotes the lifetime of a particular registry,
    not a reusable VM slot. Slots in an element segment are local indices. -/
structure Ref where
  runtime : Nat
  moduleIndex : Nat
  fn : Nat

abbrev Table := Nat → Option Ref
abbrev Writes := List (Nat × Nat)

def Local (r : Nat) (t : Table) : Prop :=
  ∀ i f, t i = some f → f.runtime = r

/-- A start-time read walks the verified ROM in order. -/
def preview (r m : Nat) (t : Table) (ws : Writes) (i : Nat) : Option Ref :=
  ws.foldl (fun old w => if i = w.1 then some ⟨r, m, w.2⟩ else old) (t i)

/-- Stream the same writes to the provider only after success. -/
def applyWrites (r m : Nat) (t : Table) (ws : Writes) : Table :=
  ws.foldl (fun a w j => if j = w.1 then some ⟨r, m, w.2⟩ else a j) t

theorem preview_matches_publication (r m : Nat) (t : Table) (ws : Writes) (i : Nat) :
    applyWrites r m t ws i = preview r m t ws i := by
  induction ws generalizing t with
  | nil => rfl
  | cons w ws ih =>
    unfold applyWrites preview
    rw [List.foldl_cons, List.foldl_cons]
    exact ih _

theorem preserves_local (r m : Nat) (t : Table) (ws : Writes) (h : Local r t) :
    Local r (applyWrites r m t ws) := by
  induction ws generalizing t with
  | nil => exact h
  | cons w ws ih =>
    unfold applyWrites
    rw [List.foldl_cons]
    apply ih
    intro i f eq
    simp only at eq
    split at eq
    · cases eq; rfl
    · exact h i f eq

def finish (r owner m : Nat) (t : Table) (ws : Writes) (success : Bool) : Table :=
  if owner = r ∧ success = true then applyWrites r m t ws else t

theorem rejected_unchanged (r owner m : Nat) (t : Table) (ws : Writes) (ok : Bool)
    (reject : owner ≠ r ∨ ok = false) : finish r owner m t ws ok = t := by
  rcases reject with h | h <;> simp [finish, h]

end SharedTable

inductive CallIndirectResult where
  | call (funcIdx : Nat)
  | trapElement
  | trapType
deriving DecidableEq, Repr

def resolveCallIndirect (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (elemIdx : Nat) (expected : FuncSig) : CallIndirectResult :=
  match table[elemIdx]? with
  | none => .trapElement
  | some none => .trapElement
  | some (some fnIdx) =>
      match sigs fnIdx with
      | some actual => if actual = expected then .call fnIdx else .trapType
      | none => .trapType

theorem callIndirect_calls_only_matching_sig (table : List (Option Nat))
    (sigs : Nat → Option FuncSig) (elemIdx fnIdx : Nat) (expected : FuncSig)
    (h : resolveCallIndirect table sigs elemIdx expected = .call fnIdx) :
    table[elemIdx]? = some (some fnIdx) ∧ sigs fnIdx = some expected := by
  unfold resolveCallIndirect at h
  cases ht : table[elemIdx]? with
  | none => simp [ht] at h
  | some slot =>
      cases slot with
      | none => simp [ht] at h
      | some idx =>
          cases hs : sigs idx with
          | none => simp [ht, hs] at h
          | some actual =>
              simp only [ht, hs] at h
              split at h
              · case isTrue hEq =>
                cases h
                exact ⟨rfl, hEq ▸ hs⟩
              · case isFalse => cases h

/-- C2. Resolve the top word before consuming the selector. -/
def indirectStep (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (expected : FuncSig) (s : MachineState) : CallIndirectResult × MachineState :=
  match s.stack with
  | [] => (.trapElement, s)
  | idx :: rest =>
    match resolveCallIndirect table sigs idx.toNat expected with
    | .call f => (.call f, { s with stack := rest })
    | .trapElement => (.trapElement, s)
    | .trapType => (.trapType, s)

theorem indirect_reject_preserves_state (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (expected : FuncSig) (s : MachineState) (idx : Word32) (rest : List Word32)
    (args : s.stack = idx :: rest)
    (reject : ∀ f, resolveCallIndirect table sigs idx.toNat expected ≠ .call f) :
    indirectStep table sigs expected s = (resolveCallIndirect table sigs idx.toNat expected, s) := by
  simp only [indirectStep, args]
  cases h : resolveCallIndirect table sigs idx.toNat expected with
  | call f => exact False.elim (reject f h)
  | trapElement | trapType => rfl

example : (indirectStep [none] (fun _ => none) ⟨[], []⟩
    { locals := fun _ => 0, stack := [0, 17] }).2.stack = [0, 17] := by decide

example :
    resolveCallIndirect [some 0, none] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i32], [.i32]⟩ = .call 0 := by
  decide

example :
    resolveCallIndirect [some 0] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i64], [.i32]⟩ = .trapType := by
  decide

end Fireball.Tier2
