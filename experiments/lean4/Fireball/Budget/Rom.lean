import Fireball.Budget.Performance.Base
import Fireball.Budget.Performance.RpnLoop

/-!
Non-JIT ROM scenario for docs/requires/requirement_list.md §4 and
docs/architecture/resource_budget_estimation.md §6. All sizes are bytes.

The samples are reservations, not bounds on generated firmware. Charge positive
deviations, dependencies and layout overhead to the remaining components.
Replace these reservations with disjoint map contributions for a real build.
-/
namespace Fireball.RomBudget

open PerformanceBudget PerformanceBudget.RpnLoop

def capacity : Nat := 96 * 1024
def runtimeLimit : Nat := 48 * 1024

/-- Disjoint load-image contributions, including runtime-owned data and helpers. -/
structure Runtime where
  tables : Nat
  allocator : Nat
  loader : Nat
  control : Nat
  stackLocal : Nat
  memory : Nat
  constants : Nat
  numeric : Nat
  fc : Nat
  dispatch : Nat
  rpn : Nat
  vsoc : Nat
  vmmio : Nat
  support : Nat

def Runtime.total (r : Runtime) : Nat :=
  r.tables + r.allocator + r.loader + r.control + r.stackLocal + r.memory +
  r.constants + r.numeric + r.fc + r.dispatch + r.rpn + r.vsoc + r.vmmio + r.support

/-- Only contributions outside the runtime. Guest includes all resident modules. -/
structure Outside where
  coos : Nat
  ipc : Nat
  hal : Nat
  services : Nat
  platform : Nat
  guest : Nat

def Outside.total (s : Outside) : Nat :=
  s.coos + s.ipc + s.hal + s.services + s.platform + s.guest

def Fits (runtime outside : Nat) : Prop :=
  runtime < runtimeLimit ∧ runtime + outside ≤ capacity

def Runtime.Within (r cap : Runtime) : Prop :=
  r.tables ≤ cap.tables ∧ r.allocator ≤ cap.allocator ∧ r.loader ≤ cap.loader ∧
  r.control ≤ cap.control ∧ r.stackLocal ≤ cap.stackLocal ∧ r.memory ≤ cap.memory ∧
  r.constants ≤ cap.constants ∧ r.numeric ≤ cap.numeric ∧ r.fc ≤ cap.fc ∧
  r.dispatch ≤ cap.dispatch ∧ r.rpn ≤ cap.rpn ∧ r.vsoc ≤ cap.vsoc ∧
  r.vmmio ≤ cap.vmmio ∧ r.support ≤ cap.support

def Outside.Within (s cap : Outside) : Prop :=
  s.coos ≤ cap.coos ∧ s.ipc ≤ cap.ipc ∧ s.hal ≤ cap.hal ∧
  s.services ≤ cap.services ∧ s.platform ≤ cap.platform ∧ s.guest ≤ cap.guest

theorem runtime_bound {r cap : Runtime} (h : r.Within cap) : r.total ≤ cap.total := by
  unfold Runtime.Within at h
  unfold Runtime.total
  omega

theorem outside_bound {s cap : Outside} (h : s.Within cap) : s.total ≤ cap.total := by
  unfold Outside.Within at h
  unfold Outside.total
  omega

/-- Reallocation is permitted whenever both parent targets still hold. -/
theorem compose {r rc : Runtime} {s sc : Outside}
    (hr : r.Within rc) (hs : s.Within sc) (plan : Fits rc.total sc.total) :
    Fits r.total s.total :=
  ⟨Nat.lt_of_le_of_lt (runtime_bound hr) plan.1,
   Nat.le_trans (Nat.add_le_add (runtime_bound hr) (outside_bound hs)) plan.2⟩

/-- One provisional allocation. Values are inclusive caps, in bytes. -/
def runtimePlan : Runtime := {
  tables := 3072, allocator := 3584, loader := 8192
  control := 3072, stackLocal := 1024, memory := 3072
  constants := 512, numeric := 8192, fc := 1536
  dispatch := 3072, rpn := 4096, vsoc := 3072, vmmio := 3072, support := 3072
}

def outsidePlan : Outside := {
  coos := 8192, ipc := 6144, hal := 8192, services := 6144
  platform := 4096, guest := 16384
}

theorem allocation :
    runtimePlan.total = 47 * 1024 + 512 ∧ outsidePlan.total = 48 * 1024 ∧
    Fits runtimePlan.total outsidePlan.total := by
  unfold Fits
  decide

theorem component_targets {r : Runtime} {s : Outside}
    (hr : r.Within runtimePlan) (hs : s.Within outsidePlan) :
    Fits r.total s.total := compose hr hs allocation.2.2

/-- A runtime child must satisfy both residuals. Guard subtractions even
    for a zero-sized child. Only the runtime constraint is strict. -/
theorem child_target (siblings child outside : Nat) :
    Fits (siblings + child) outside ↔
      siblings < runtimeLimit ∧ siblings + outside ≤ capacity ∧
      child ≤ min (runtimeLimit - siblings - 1) (capacity - (siblings + outside)) := by
  rw [Fits, remaining_iff, Nat.le_min]
  omega

theorem numeric_target (r : Runtime) (s : Outside) :
    let others := { r with numeric := 0 }.total
    Fits r.total s.total ↔
      others < runtimeLimit ∧ others + s.total ≤ capacity ∧
      r.numeric ≤ min (runtimeLimit - others - 1) (capacity - (others + s.total)) := by
  dsimp only
  rw [← child_target]
  have eq : { r with numeric := 0 }.total + r.numeric = r.total := by
    simp only [Runtime.total]
    omega
  rw [eq]

/-- Even if the board has room, a map equal to the target fails. -/
theorem boundaries :
    Fits 49151 49153 ∧ ¬ Fits 49152 0 ∧ ¬ Fits 49151 49154 := by
  unfold Fits
  decide

/-- One primary table, direct 0xFC slots 0..11, one RPN table, four-byte pointers.
    One byte each per primary opcode for attributes, immediate kind and numeric
    stack effect. Count shared fields only once across Interpreter and Loader. -/
def tables : Nat := (256 + 12 + 256) * 4 + 3 * 256

/-- Allocator partial link rooted at create_mspace_with_base, mspace_malloc
    and mspace_free. The guest belongs exclusively to Outside.guest. -/
def allocator : Nat := 3386

/-- Clang 23.1.0 -Oz .text from experiments/tssim/benchmarks/rom_budget.ts.
    The two Loader fragments are shared across opcode families. -/
def loader : Nat := 56 + 54
def branch : Nat := 38  -- br_if
def access : Nat := 50 + 50  -- load32, store32
def binary32 : Nat :=
  [18,18,18,48,32,46,36,18,18,18,24,24,24,22,20].sum

/-- In the sample scenario r contains only additional bytes per component.
    A complete linker map instead supplies Runtime directly, without samples. -/
def sampled (f : Nat) (r : Runtime) : Runtime := { r with
  tables := tables + r.tables
  allocator := allocator + r.allocator
  loader := loader + r.loader
  control := branch + r.control
  memory := access + r.memory
  numeric := binary32 + r.numeric
  rpn := f + r.rpn
}

theorem sample_total (f : Nat) (r : Runtime) :
    (sampled f r).total = 6882 + f + r.total := by
  simp only [sampled, Runtime.total, tables, allocator, loader, branch, access, binary32, List.sum_cons,
    List.sum_nil]
  omega

theorem budget (f : Nat) (r : Runtime) (s : Outside) :
    Fits (sampled f r).total s.total ↔
      f + r.total ≤ 42269 ∧ f + r.total + s.total ≤ 91422 := by
  rw [Fits, sample_total, runtimeLimit, capacity]
  omega

/-- Leave all unsampled components at their caps. The explicit guard
    rules out a fusion that alone exhausts more than the RPN allocation. -/
def remaining (f : Nat) : Runtime := { runtimePlan with
  tables := runtimePlan.tables - tables
  allocator := runtimePlan.allocator - allocator
  loader := runtimePlan.loader - loader
  control := runtimePlan.control - branch
  memory := runtimePlan.memory - access
  numeric := runtimePlan.numeric - binary32
  rpn := runtimePlan.rpn - f
}

theorem sample_targets (f : Nat) (r : Runtime) :
    (sampled f r).Within runtimePlan ↔ f ≤ runtimePlan.rpn ∧ r.Within (remaining f) := by
  simp only [Runtime.Within, sampled, remaining, runtimePlan, tables, allocator, loader, branch, access,
    binary32, List.sum_cons, List.sum_nil]
  omega

theorem remaining_total (f : Nat) (h : f ≤ runtimePlan.rpn) :
    (remaining f).total + f = 41758 := by
  simp only [Runtime.total, remaining, runtimePlan, tables, allocator, loader, branch, access,
    binary32, List.sum_cons, List.sum_nil] at *
  omega

/-- The new dedicated memory and tee fragments include outlined code.
    This is an isolated sample, excluding the shared helpers and final padding. -/
theorem rpn256_sample :
    tables = 2864 ∧ runtimePlan.tables - tables = 208 ∧
    (remaining (508 + 256 + 272 + 272 + 80 + 240)).rpn = 2468 ∧
    runtimePlan.total + 511 < runtimeLimit ∧ runtimePlan.total + 512 = runtimeLimit := by
  decide

/-- Recover the original whole-image example with one 91-byte resident input. -/
theorem sample_guest (f : Nat) (r : Runtime) (s : Outside) (guest : s.guest = 91) :
    (sampled f r).total + s.total ≤ capacity ↔
      f + r.total + { s with guest := 0 }.total ≤ 91331 := by
  rw [sample_total, capacity]
  simp only [Outside.total, guest]
  omega

/-- Hypothetical replacements for this loop only. The handlers retain the
    intermediate value and use u8 indices. tee writes both a local and a stack
    word. Existing generic handlers remain in ROM for other input shapes. -/
def two : Counts := count [
  outer 0 0, outer 0 0, inner 2 1, inner 2 1, -- mul then add
  inner 3 1, inner 1 1, inner 1 2, outer 1 0] -- add/sub, increment, sub/tee, br_if
def three : Counts := count [
  outer 0 0, outer 0 0, inner 3 1,            -- fused mul/add
  inner 3 1, inner 1 1, inner 1 2, outer 1 0]

def twoBytes : Nat := 48 + 40
def threeBytes : Nat := twoBytes + 52

/-- Equal outer/inner dispatch price. Extra covers the remaining whole-call
    costs, including any extra decoding or spills introduced by fusion. -/
def feasible (r : Runtime) (s : Outside) (bytes : Nat) (ops : Counts) (p : Prices) (extra : Nat) : Prop :=
  Fits (sampled bytes r).total s.total ∧ extra < limit (floor500 p ops) (floor500 p fast)

theorem two_targets (r : Runtime) (image : Outside) (d l s c e : Nat) :
    feasible r image twoBytes two ⟨d,d,l,s,c⟩ e ↔
      r.total ≤ 42181 ∧ r.total + image.total ≤ 91334 ∧ e < 500*(4*l+s) := by
  unfold feasible limit
  rw [budget, Nat.lt_sub_iff_add_lt, per_round.2.2, show two = ⟨3,5,10,6⟩ by decide]
  simp only [floor500, twoBytes]
  omega

theorem three_targets (r : Runtime) (image : Outside) (d l s c e : Nat) :
    feasible r image threeBytes three ⟨d,d,l,s,c⟩ e ↔
      r.total ≤ 42129 ∧ r.total + image.total ≤ 91282 ∧ e < 500*(d+5*l+2*s) := by
  unfold feasible limit
  rw [budget, Nat.lt_sub_iff_add_lt, per_round.2.2, show three = ⟨3,4,9,5⟩ by decide]
  simp only [floor500, threeBytes, twoBytes]
  omega

end Fireball.RomBudget
