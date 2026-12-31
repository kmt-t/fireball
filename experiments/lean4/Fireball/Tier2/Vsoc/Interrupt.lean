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
  deriving DecidableEq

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

/-- A table snapshot names final definitions in this runtime. The candidate
    sequence is a singleton for a local index, or the entry imports in order
    for a shared foreign definition. No candidate list is stored in a node. -/
def slotIndex (entry : Entry) (table : Nat → Option Target) (slot : Nat)
    (candidates : List Nat) : Option Nat := do
  if slot = 0 then none else
    let target ← table slot
    candidates.find? (fun i => decide (entry.functions i = some target))

theorem slot_available_iff (entry : Entry) (table : Nat → Option Target) (slot : Nat)
    (xs : List Nat) :
    (slotIndex entry table slot xs).isSome ↔
      slot ≠ 0 ∧ ∃ t, table slot = some t ∧ ∃ i ∈ xs, entry.functions i = some t := by
  by_cases zero : slot = 0
  · simp [slotIndex, zero]
  · cases h : table slot <;> simp [slotIndex, zero, h]

def stageSlot (entry : Entry) (caller : Option GuestCall.Chain) (node : Node)
    (table : Nat → Option Target) (slot : Nat) (candidates : List Nat) : Nat × Node :=
  if allowed entry caller then
    match slotIndex entry table slot candidates with
    | none => (28, node)
    | some i => stage entry caller node (some i)
  else (2, node)

theorem slot_rejected (entry : Entry) (caller : Option GuestCall.Chain) (node : Node)
    (table : Nat → Option Target) (slot : Nat) (xs : List Nat)
    (bad : (stageSlot entry caller node table slot xs).1 ≠ 0) :
    (stageSlot entry caller node table slot xs).2 = node := by
  unfold stageSlot stage at *
  split at * <;> try simp_all
  split at * <;> try simp_all
  split at * <;> try simp_all
  split at * <;> try simp_all

/-- The successful lookup selects the same instance and function, even
    when another module has an identically typed function at the same index. -/
theorem slot_identity (entry : Entry) (table : Nat → Option Target) (slot i : Nat)
    (xs : List Nat) (found : slotIndex entry table slot xs = some i) :
    slot ≠ 0 ∧ ∃ t, table slot = some t ∧ entry.functions i = some t := by
  unfold slotIndex at found
  split at found
  · contradiction
  · rename_i nz
    cases h : table slot with
    | none => simp [h] at found
    | some t =>
      simp [h] at found
      have eq := List.find?_some found
      exact ⟨nz, t, rfl, of_decide_eq_true eq⟩

theorem slot_delivery (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (table : Nat → Option Target) (slot i : Nat) (xs : List Nat)
    (published : origin c = entry.moduleId)
    (own : (GuestCall.flatten c).1.moduleId = entry.moduleId)
    (found : slotIndex entry table slot xs = some i)
    (valid : ∀ t, table slot = some t → t.callback = true) :
    let result := stageSlot entry (some c) node table slot xs
    result = stage entry (some c) node (some i) ∧ result.1 = 0 ∧
      result.2.active = node.active ∧ (commit result.2).active = some i ∧
      resolve entry (commit result.2) = table slot := by
  obtain ⟨_, t, atSlot, linked⟩ := slot_identity entry table slot i xs found
  have direct := linked_delivery entry c node published i t own linked (valid t atSlot)
  have ok : allowed entry (some c) = true := by simp [allowed, published, own]
  simp only [stageSlot, ok, ite_true, found, atSlot, true_and]
  exact direct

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
  | ipcSend | ipcRecv | ipcReply | sysYield | schedYield | immediate

-- Waits, explicit yields, and IPC replies are forbidden inside vIRQ handlers
-- so a handler cannot block or reply to an ordinary task's pending IPC_RECV.
def forbidden : Operation → Bool
  | .ipcSend | .ipcRecv | .ipcReply | .sysYield | .schedYield => true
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
    | .handler => if forbidden op then (.trap, s) else host leaf op s
    | .guest => host leaf op s

theorem trap_before_host (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (blocked : forbidden op = true) :
    dispatch host .handler op s chain = (.trap, s) := by
  induction chain with
  | active => simp [dispatch, blocked]
  | imported _ _ _ ih => exact ih

theorem ordinary_dispatch (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (mode : Mode)
    (allowed : mode = .guest ∨ forbidden op = false) :
    dispatch host mode op s chain = host (GuestCall.flatten chain).1 op s := by
  induction chain with
  | active =>
    rcases allowed with rfl | h
    · rfl
    · cases mode <;> simp [dispatch, GuestCall.flatten, h]
  | imported _ _ _ ih => exact ih

end VirqDispatch

end Fireball.Tier2
