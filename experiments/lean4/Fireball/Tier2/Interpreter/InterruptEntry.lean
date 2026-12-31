import Fireball.Tier2.Interpreter.Stack
import Fireball.Tier2.Vsoc.Interrupt

namespace Fireball.Tier2

namespace VirqEntry

open VirqBinding

-- Each check uses the free suffix after the deepest suspended frame.
structure Stack where
  limit : Nat
  used : Nat

structure Tail where
  depth : Stack
  locals : Stack
  operands : Stack

structure Body where
  localWords : Nat
  maxOperands : Nat

def fits (st : Stack) (n : Nat) : Bool :=
  (RuntimeStack.enter st.limit st.used [n]).isSome

def admit (t : Tail) (b : Body) : Bool :=
  fits t.depth 1 && fits t.locals b.localWords && fits t.operands b.maxOperands

theorem admit_iff (t : Tail) (b : Body) :
    admit t b = true ↔ t.depth.used + 1 ≤ t.depth.limit ∧
      t.locals.used + b.localWords ≤ t.locals.limit ∧
      t.operands.used + b.maxOperands ≤ t.operands.limit := by
  simp [admit, fits, RuntimeStack.enter, and_assoc]

inductive Outcome (σ : Type) where
  | rejected (s : σ)
  | returned (value : Nat) (s : σ)
  | trapped (code : Nat) (s : σ)

variable {σ : Type}

-- Entry.functions already resolves the provider. Neither the local index nor
-- the number of export aliases is a guest function activation.
def invoke (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s : σ) : Option Target → Outcome σ
  | none => .rejected s
  | some f =>
    if admit t (body f) then
      match run f s with
      | (.ok v, after) => .returned v after
      | (.error code, after) => .trapped code after
    else .rejected s

theorem same_target (a b : Entry) (i j : Nat) (f : Target)
    (ha : a.functions i = some f) (hb : b.functions j = some f)
    (t : Tail) (body : Target → Body) (run : Target → σ → Except Nat Nat × σ) (s : σ) :
    invoke t body run s (a.functions i) = invoke t body run s (b.functions j) := by
  rw [ha, hb]

theorem refuse_before_body (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s : σ) (f : Target)
    (short : t.depth.limit < t.depth.used + 1 ∨
      t.locals.limit < t.locals.used + (body f).localWords ∨
      t.operands.limit < t.operands.used + (body f).maxOperands) :
    invoke t body run s (some f) = .rejected s := by
  have h : ¬ admit t (body f) = true := by rw [admit_iff]; omega
  simp [invoke, h]

theorem trap_after_entry (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s after : σ) (f : Target) (code : Nat)
    (ready : admit t (body f) = true) (fault : run f s = (.error code, after)) :
    invoke t body run s (some f) = .trapped code after := by
  simp [invoke, ready, fault]

end VirqEntry

end Fireball.Tier2
