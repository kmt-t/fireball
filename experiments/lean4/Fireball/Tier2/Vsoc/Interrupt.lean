import Fireball.Tier2.Interpreter.Frame

namespace Fireball.Tier2

/-! vIRQ nodes store only a function index in the published entry's namespace.
    A linked import already identifies its provider. No module selector is
    supplied by the guest or stored in the node. -/
namespace VirqBinding

structure Target where
  owner : Nat
  index : Nat
  callback : Bool

structure Entry where
  moduleId : Nat
  functions : Nat → Option Target

structure Node where
  active : Option Nat
  pending : Option (Option Nat)

-- A candidate start may call back into the previous entry before publication.
def origin : GuestCall.Chain → Nat
  | .active f _ => f.moduleId
  | .imported _ caller _ => caller.moduleId

def allowed (entry : Entry) (caller : Option GuestCall.Chain) : Bool :=
  match caller with
  | none => false
  | some c => origin c == entry.moduleId && (GuestCall.flatten c).1.moduleId == entry.moduleId

def stage (entry : Entry) (caller : Option GuestCall.Chain) (node : Node)
    (request : Option Nat) : Nat × Node :=
  if allowed entry caller then
    match request with
    | none => (0, { node with pending := some none })
    | some i =>
      match entry.functions i with
      | some target => if target.callback then (0, { node with pending := some (some i) })
                       else (28, node)
      | none => (28, node)
  else (2, node)

def commit (node : Node) : Node :=
  ⟨node.pending.getD node.active, none⟩

def resolve (entry : Entry) (node : Node) := node.active.bind entry.functions

theorem foreign_unchanged (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (request : Option Nat) (foreign : (GuestCall.flatten c).1.moduleId ≠ entry.moduleId) :
    stage entry (some c) node request = (2, node) := by
  simp [stage, allowed, foreign]

theorem foreign_origin_unchanged (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (request : Option Nat) (other : origin c ≠ entry.moduleId) :
    stage entry (some c) node request = (2, node) := by
  simp [stage, allowed, other]

theorem missing_unchanged (entry : Entry) (node : Node) (request : Option Nat) :
    stage entry none node request = (2, node) := by rfl

theorem linked_delivery (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (published : origin c = entry.moduleId) (i : Nat) (target : Target)
    (own : (GuestCall.flatten c).1.moduleId = entry.moduleId)
    (linked : entry.functions i = some target) (valid : target.callback = true) :
    let staged := stage entry (some c) node (some i)
    staged.1 = 0 ∧ staged.2.active = node.active ∧
      (commit staged.2).active = some i ∧ resolve entry (commit staged.2) = some target := by
  simp [stage, allowed, published, own, linked, valid, commit, resolve]

theorem unregister (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (published : origin c = entry.moduleId) (own : (GuestCall.flatten c).1.moduleId = entry.moduleId) :
    let staged := stage entry (some c) node none
    staged.2.active = node.active ∧ resolve entry (commit staged.2) = none := by
  simp [stage, allowed, published, own, commit, resolve]

end VirqBinding

namespace VirqSource

-- FC=12 rows 0..2 are SYSTEM, RUNTIME, FAULT. Device n occupies row 3+n.
def key (row : Nat) : Nat × Nat :=
  if row < 3 then ((row + 1) * 4096, 0) else (256 + (row - 3), row - 3)

def chain (row : Nat) : List Nat :=
  if row < 3 then [0, 2 + row] else [0, 1, 5 + (row - 3)]

def lookup (devices vector source : Nat) : Option Nat :=
  if source < devices ∧ vector = 256 + source then some (3 + source)
  else if source = 0 ∧ vector = 4096 then some 0
  else if source = 0 ∧ vector = 8192 then some 1
  else if source = 0 ∧ vector = 12288 then some 2
  else none

theorem lookup_iff (d v s r : Nat) :
    lookup d v s = some r ↔ r < 3 + d ∧ key r = (v, s) := by
  unfold lookup key
  repeat' split
  all_goals simp <;> omega

theorem unique_row (d a b : Nat) (ha : a < 3 + d) (hb : b < 3 + d)
    (same : key a = key b) : a = b := by
  have x := (lookup_iff d (key b).1 (key b).2 a).mpr ⟨ha, same⟩
  have y := (lookup_iff d (key b).1 (key b).2 b).mpr ⟨hb, rfl⟩
  exact Option.some.inj (x.symm.trans y)

def dispatch (d v s : Nat) : List Nat :=
  ((lookup d v s).map chain).getD []

theorem unregistered (d v s : Nat) (absent : ∀ r, r < 3 + d → key r ≠ (v, s)) :
    dispatch d v s = [] := by
  unfold dispatch
  cases h : lookup d v s with
  | none => rfl
  | some r =>
    obtain ⟨bound, eq⟩ := (lookup_iff d v s r).mp h
    exact (absent r bound eq).elim

theorem device_chain (d n : Nat) (bound : n < d) :
    dispatch d (256 + n) n = [0, 1, 5 + n] := by
  simp [dispatch, lookup, bound, chain]

end VirqSource

namespace VirqDispatch

inductive Operation where
  | ipcSend | ipcRecv | sysYield | schedYield | immediate

def maySuspend : Operation → Bool
  | .ipcSend | .ipcRecv | .sysYield | .schedYield => true
  | .immediate => false

-- The callback and its imports borrow the same stack tail. Only an ordinary
-- guest invocation can give the scheduler a continuation.
inductive Mode where
  | guest | handler

inductive Result where
  | completed (value : Nat) | suspended (stop : GuestCall.Stop) | trap

variable {σ : Type}

-- σ includes the router, loans, guest memory and scheduler. The operation
-- itself is supplied by the host and need not be side-effect free.
def dispatch (host : GuestCall.Frame → Operation → σ → Result × σ)
    (mode : Mode) (op : Operation) (s : σ) : GuestCall.Chain → Result × σ
  | .imported child _ _ => dispatch host mode op s child
  | .active leaf _ =>
    match mode with
    | .handler => if maySuspend op then (.trap, s) else host leaf op s
    | .guest => host leaf op s

theorem trap_before_host (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (blocked : maySuspend op = true) :
    dispatch host .handler op s chain = (.trap, s) := by
  induction chain with
  | active => simp [dispatch, blocked]
  | imported _ _ _ ih => exact ih

theorem ordinary_dispatch (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (mode : Mode)
    (allowed : mode = .guest ∨ maySuspend op = false) :
    dispatch host mode op s chain = host (GuestCall.flatten chain).1 op s := by
  induction chain with
  | active =>
    rcases allowed with rfl | h
    · rfl
    · cases mode <;> simp [dispatch, GuestCall.flatten, h]
  | imported _ _ _ ih => exact ih

end VirqDispatch

end Fireball.Tier2
