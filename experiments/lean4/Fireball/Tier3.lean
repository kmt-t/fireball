/-
  Fireball.Tier3: Mathlib-independent Lean 4 formal invariants for Tier 3
  JIT 3-bank code cache, aging safety, Oldest execute-only chaining,
  abstract W^X exclusion, and cooperative backedge yield contract.

  Corresponds to:
    docs/components/tier2_runtime/jit_abi.md
    docs/components/tier3_plugins/jit_compiler.md
    docs/components/tier3_plugins/jit_runtime.md
-/
namespace Fireball.Tier3

/-! ### 1. 2-bit Card aging safety -/

inductive CardState where
  | unexecuted | executed | hot | compiled
deriving DecidableEq, Repr

/-- Aging step decays only `executed` cards (`{AgingExecutedCardsOnly}`). -/
def decayCard : CardState → CardState
  | .executed => .unexecuted
  | other     => other

theorem aging_never_drops_hot : decayCard .hot = .hot := rfl
theorem aging_never_drops_compiled : decayCard .compiled = .compiled := rfl
theorem executed_card_decays_to_unexecuted : decayCard .executed = .unexecuted := rfl

/-! ### 2. 3-bank cache roles, Oldest execute-only, and dangling-chain elimination -/

inductive BankRole where
  | active | warm | oldest
deriving DecidableEq, Repr

structure TraceEntry where
  slotId     : Nat
  role       : BankRole
  targetSlot : Option Nat
deriving DecidableEq, Repr

/-- New chain link is forbidden when destination resides in `oldest` (`{JIT_OldestExecuteOnly}`). -/
def canLinkTarget (dstRole : BankRole) : Bool :=
  dstRole != .oldest

theorem new_chains_never_target_oldest (dstRole : BankRole)
    (h : canLinkTarget dstRole = true) : dstRole ≠ .oldest := by
  intro hOld
  simp [canLinkTarget, hOld] at h

/-- Eviction filter drops `oldest` entries and unlinks every inbound edge targeting a dropped slot. -/
def rotateRole : BankRole → BankRole
  | .active => .warm
  | .warm   => .oldest
  | .oldest => .active

def survivingSlots (entries : List TraceEntry) : List Nat :=
  (entries.filter (fun e => e.role != .oldest)).map (·.slotId)

def unlinkAndRotate (entries : List TraceEntry) : List TraceEntry :=
  let keptIds := survivingSlots entries
  (entries.filter (fun e => e.role != .oldest)).map fun e =>
    let tgt := match e.targetSlot with
      | some t => if t ∈ keptIds then some t else none
      | none   => none
    { e with role := rotateRole e.role, targetSlot := tgt }

/-- After rotation & eviction, no surviving trace holds a dangling chain link. -/
theorem no_dangling_chain_after_rotate (entries : List TraceEntry) :
    ∀ e ∈ unlinkAndRotate entries, ∀ t,
      e.targetSlot = some t → t ∈ (unlinkAndRotate entries).map (·.slotId) := by
  intro e he t hTgt
  unfold unlinkAndRotate at he ⊢
  simp only [List.mem_map] at he ⊢
  rcases he with ⟨orig, hOrigMem, rfl⟩
  cases hOT : orig.targetSlot with
  | none => simp [hOT] at hTgt
  | some target =>
      simp only [hOT] at hTgt
      split at hTgt
      · case isTrue hIn =>
        cases hTgt
        unfold survivingSlots at hIn
        simp only [List.mem_map] at hIn
        rcases hIn with ⟨dst, hDstMem, rfl⟩
        exact ⟨_, ⟨dst, hDstMem, rfl⟩, rfl⟩
      · case isFalse => cases hTgt

/-- Fixed-capacity descriptor pool modeling bounded trace entry registration. -/
structure DescriptorPool where
  cap     : Nat
  entries : List TraceEntry
  inv     : entries.length ≤ cap

def DescriptorPool.insert (p : DescriptorPool) (e : TraceEntry) : Option (Nat × DescriptorPool) :=
  if h : p.entries.length + 1 ≤ p.cap then
    let idx := p.entries.length
    let next : List TraceEntry := p.entries ++ [{ e with slotId := idx }]
    have hLen : next.length ≤ p.cap := by
      simp [next, List.length_append]
      exact h
    some (idx, { p with entries := next, inv := hLen })
  else
    none

/-- Every slot index assigned by `DescriptorPool.insert` is strictly inside the new pool and cap. -/
theorem descriptor_insert_slot_in_bounds (p p' : DescriptorPool) (e : TraceEntry) (slot : Nat)
    (h : p.insert e = some (slot, p')) :
    slot < p'.entries.length ∧ p'.entries.length ≤ p.cap := by
  unfold DescriptorPool.insert at h
  split at h
  · case isTrue hFit =>
    cases h
    simp [List.length_append]
    exact hFit
  · case isFalse => cases h

/-- A full descriptor pool rejects insertion instead of overflowing. -/
theorem descriptor_insert_full_rejects (p : DescriptorPool) (e : TraceEntry)
    (hFull : p.entries.length = p.cap) :
    p.insert e = none := by
  unfold DescriptorPool.insert
  have : ¬(p.entries.length + 1 ≤ p.cap) := by omega
  simp [this]

/-! ### 3. Bit-flag W^X permission state machine (physical MPU/PTE: TBD) -/

structure PagePerm where
  writable   : Bool
  executable : Bool
deriving DecidableEq, Repr

def wxInvariant (p : PagePerm) : Prop :=
  ¬(p.writable = true ∧ p.executable = true)

inductive PermOp where
  | beginWrite
  | sealExecute
  | lockPage
deriving DecidableEq, Repr

def applyPermOp : PermOp → PagePerm → PagePerm
  | .beginWrite, _  => { writable := true, executable := false }
  | .sealExecute, _ => { writable := false, executable := true }
  | .lockPage, _    => { writable := false, executable := false }

def canPatch (p : PagePerm) : Bool := p.writable && !p.executable
def canExecute (p : PagePerm) : Bool := p.executable && !p.writable

/-- Every permission transition restores and preserves `¬(W ∧ X)`, even from `(W=true, X=true)`. -/
theorem wxInvariant_preserved_by_op (op : PermOp) (p : PagePerm) :
    wxInvariant (applyPermOp op p) := by
  cases op <;> simp [applyPermOp, wxInvariant]

/-- Patching and execution guards are mutually exclusive for every possible bit-flag state. -/
theorem canPatch_excludes_canExecute (p : PagePerm) :
    ¬(canPatch p = true ∧ canExecute p = true) := by
  cases p with
  | mk w x => cases w <;> cases x <;> decide

theorem beginWrite_disables_execute (p : PagePerm) :
    canExecute (applyPermOp .beginWrite p) = false := rfl

theorem sealExecute_disables_write (p : PagePerm) :
    canPatch (applyPermOp .sealExecute p) = false := rfl

/-! ### 4. Cooperative backedge yield contract (`{JIT_BackedgeYield}`) -/

structure BackedgeState where
  count     : Nat
  threshold : Nat
  yielded   : Bool

def stepBackedge (s : BackedgeState) (taken : Bool) : BackedgeState :=
  if !taken then s
  else if s.count + 1 ≥ s.threshold then { s with count := 0, yielded := true }
  else { s with count := s.count + 1, yielded := false }

theorem untaken_branch_does_not_count_as_backedge (s : BackedgeState) :
    stepBackedge s false = s := by
  simp [stepBackedge]

theorem loop_threshold_reaches_yield (s : BackedgeState)
    (h : s.count + 1 ≥ s.threshold) :
    (stepBackedge s true).yielded = true ∧ (stepBackedge s true).count = 0 := by
  simp [stepBackedge, h]

/- A finite history records each branch decision, including untaken branches.
   A yield closes a nonempty slice. Resume clears the pending yield flag.
   The history is an input here: the guest must independently produce it. -/
def prependDecision (taken : Bool) : List (List Bool) → List (List Bool)
  | [] => [[taken]]
  | block :: rest => (taken :: block) :: rest

def yieldSlices (s : BackedgeState) : List Bool → List (List Bool)
  | [] => []
  | taken :: rest =>
    let next := stepBackedge s taken
    if next.yielded then
      [taken] :: yieldSlices { next with yielded := false } rest
    else prependDecision taken (yieldSlices next rest)

theorem yieldSlices_restore (s : BackedgeState) (history : List Bool) :
    (yieldSlices s history).flatten = history := by
  induction history generalizing s with
  | nil => rfl
  | cons taken rest ih =>
    have prepend (blocks : List (List Bool)) :
        (prependDecision taken blocks).flatten = taken :: blocks.flatten := by
      cases blocks <;> rfl
    simp only [yieldSlices]
    split <;> simp [prepend, ih]

theorem yield_threshold_preserves_history (a b : Nat) (history : List Bool) :
    (yieldSlices ⟨0, a, false⟩ history).flatten =
    (yieldSlices ⟨0, b, false⟩ history).flatten := by
  rw [yieldSlices_restore, yieldSlices_restore]

/-- Charge a full threshold at every yield, plus the residual count at exit. -/
def accountedEdges (s : BackedgeState) : List Bool → Nat
  | [] => s.count
  | taken :: rest =>
    let next := stepBackedge s taken
    if next.yielded then
      s.threshold + accountedEdges { next with yielded := false } rest
    else accountedEdges next rest

theorem accountedEdges_exact (s : BackedgeState) (history : List Bool)
    (ready : s.yielded = false) (valid : s.count < s.threshold) :
    accountedEdges s history = s.count + history.count true := by
  induction history generalizing s with
  | nil => simp [accountedEdges]
  | cons taken rest ih =>
    cases taken with
    | false => simp [accountedEdges, stepBackedge, ready, ih s ready valid]
    | true =>
      by_cases hit : s.count + 1 ≥ s.threshold
      · have h := ih ⟨0, s.threshold, false⟩ rfl (by change 0 < s.threshold; omega)
        simp [accountedEdges, stepBackedge, hit, h]
        omega
      · have h := ih ⟨s.count + 1, s.threshold, false⟩ rfl (by change s.count + 1 < s.threshold; omega)
        simp [accountedEdges, stepBackedge, hit, h]
        omega

example : yieldSlices ⟨0, 2, false⟩ [true, false, true, true] =
    [[true, false, true], [true]] := rfl

end Fireball.Tier3
