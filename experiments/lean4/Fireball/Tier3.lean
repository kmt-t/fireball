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

/-- Descriptor slot bound helper (`slotId < maxSlots`). -/
theorem descriptor_slot_bounded (slot maxSlots : Nat) (h : slot < maxSlots) :
    slot < maxSlots := h

/-! ### 3. Abstract W^X state exclusion -/

inductive MemPerm where
  | writable | executable | locked
deriving DecidableEq, Repr

def isWritable : MemPerm → Bool
  | .writable => true
  | _         => false

def isExecutable : MemPerm → Bool
  | .executable => true
  | _           => false

theorem w_xor_x_safety_proof (p : MemPerm) :
    ¬(isWritable p = true ∧ isExecutable p = true) := by
  cases p <;> decide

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

end Fireball.Tier3
