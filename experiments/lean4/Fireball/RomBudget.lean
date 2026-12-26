import Fireball.PerformanceBudget.RpnLoop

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

/-- One primary table, direct 0xFC slots 0..11, one RPN table, four-byte pointers.
    One byte each per primary opcode for attributes, immediate kind and numeric
    stack effect. Count shared fields only once across Interpreter and Loader. -/
def tables : Nat := (256 + 12 + 128) * 4 + 3 * 256

/-- One resident rpn_expr_loop_500 module. Allocator partial link only,
    rooted at create_mspace_with_base, mspace_malloc and mspace_free. -/
def sampleBase : Nat := tables + 91 + 3386

/-- Clang 23.1.0 -Oz .text from experiments/tssim/benchmarks/rom_budget.ts.
    The two Loader fragments are shared across opcode families. -/
def loader : Nat := 56 + 54
def branchAndMemory : Nat := 38 + 50 + 50  -- br_if, load32, store32
def binary32 : Nat :=
  [18,18,18,48,32,46,36,18,18,18,24,24,24,22,20].sum

/-- Remaining per-family allocations for the TS coverage including sign extension.
    Each field is an aggregate, so different operations may have different sizes.
    Charge shared handlers and the FC prefix decoder just once in common. -/
structure Rest where
  control : Nat     -- 12 remaining control and call operations
  stackLocal : Nat  -- 7 stack, local and global operations
  memory : Nat      -- 23 remaining loads, stores, size and grow
  constants : Nat   -- 4
  numeric : Nat     -- 128 minus the 15 sampled binary operations
  fc : Nat          -- 10 supported secondary operations
  common : Nat      -- remaining interpreter, RPN, loader and fusion recognition
  system : Nat      -- kernel, HAL, IPC, services, libraries, data images, padding

def Rest.total (r : Rest) : Nat :=
  r.control + r.stackLocal + r.memory + r.constants + r.numeric + r.fc +
  r.common + r.system

def used (fusionBytes : Nat) (r : Rest) : Nat :=
  sampleBase + loader + branchAndMemory + binary32 + fusionBytes + r.total

theorem budget (f : Nat) (r : Rest) :
    used f r ≤ capacity ↔ f + r.total ≤ 91843 := by
  have fixed : sampleBase + loader + branchAndMemory + binary32 = 6461 := by decide
  unfold used capacity
  rw [fixed]
  constructor <;> intro h <;> omega

/-- Exact residual family target even when other components exhaust the budget. -/
theorem numeric_target (f : Nat) (r : Rest) :
    let others := f + r.control + r.stackLocal + r.memory + r.constants +
      r.fc + r.common + r.system
    used f r ≤ capacity ↔ others ≤ 91843 ∧ r.numeric ≤ 91843 - others := by
  rw [budget]
  dsimp only [Rest.total]
  constructor
  · intro h
    constructor
    · omega
    · apply (Nat.le_sub_iff_add_le (by omega)).mpr
      omega
  · rintro ⟨h, n⟩
    have := (Nat.le_sub_iff_add_le h).mp n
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
def feasible (r : Rest) (bytes : Nat) (ops : Counts) (p : Prices) (extra : Nat) : Prop :=
  used bytes r ≤ capacity ∧ extra < limit (floor500 p ops) (floor500 p fast)

theorem two_targets (r : Rest) (d l s c e : Nat) :
    feasible r twoBytes two ⟨d,d,l,s,c⟩ e ↔
      r.total ≤ 91755 ∧ e < 500*(4*l+s) := by
  unfold feasible limit
  rw [budget, Nat.lt_sub_iff_add_lt, per_round.2.2, show two = ⟨3,5,10,6⟩ by decide]
  simp only [floor500, twoBytes]
  constructor <;> intro h <;> constructor <;> omega

theorem three_targets (r : Rest) (d l s c e : Nat) :
    feasible r threeBytes three ⟨d,d,l,s,c⟩ e ↔
      r.total ≤ 91703 ∧ e < 500*(d+5*l+2*s) := by
  unfold feasible limit
  rw [budget, Nat.lt_sub_iff_add_lt, per_round.2.2, show three = ⟨3,4,9,5⟩ by decide]
  simp only [floor500, threeBytes, twoBytes]
  constructor <;> intro h <;> constructor <;> omega

end Fireball.RomBudget
