import Fireball.Budget.Ram.Base
import Fireball.Tier3.Plugins.Jit.Cache

/-! Incremental RAM envelope for one JIT region. All quantities are bytes
except counts. No ABI dimensions or workspace reuse are assumed.
See docs/architecture/resource_budget_estimation.md §5. -/
namespace Fireball.RamBudget.Jit

open Fireball.Tier3.BankCapacity

structure Layout where
  common : Nat
  banks : Nat
  bankBytes : Nat
  entries : Nat
  inbound : Nat

structure Costs where
  descriptor : Nat
  management : Nat
  workspace : Nat

def slots (l : Layout) := l.banks * l.entries
def cache (l : Layout) := l.common + l.banks * l.bankBytes
def known (l : Layout) := cache l + Fireball.Tier3.Inbound.bytes l.banks (slots l) l.inbound
def resident (l : Layout) (d : Costs) :=
  known l + slots l * d.descriptor + d.management

def peak (core : Nat) (extension : Option (Layout × Costs)) :=
  match extension with
  | none => core
  | some (l, d) => core + resident l d + d.workspace

theorem disabled (core : Nat) : peak core none = core := rfl

/-- Actual trace bytes and occupied entries are covered by the reservation,
    not charged a second time. The reverse tables are fixed capacity. -/
theorem resident_bound (l : Layout) (d : Costs) (bs : List Usage)
    (count : bs.length = l.banks) (ok : ∀ b ∈ bs, valid b l.bankBytes l.entries) :
    l.common + (bs.map Usage.bytes).sum + Fireball.Tier3.Inbound.bytes l.banks (slots l) l.inbound +
      (bs.map Usage.count).sum * d.descriptor + d.management ≤ resident l d := by
  obtain ⟨bytes, entries⟩ := totals bs l.bankBytes l.entries ok
  rw [count] at bytes entries
  have tables := Nat.mul_le_mul_right d.descriptor entries
  unfold resident known cache slots
  omega

/-- Keep the known-cost test: subtraction on Nat saturates at zero. -/
theorem residual (core limit : Nat) (l : Layout) (d : Costs) :
    peak core (some (l, d)) ≤ limit ↔
      core + known l ≤ limit ∧
      slots l * d.descriptor + d.management + d.workspace ≤
        limit - (core + known l) := by
  simp only [peak, resident]
  omega

/-- A shared workspace must cover every concurrent live set. Separate
    reservations must already be included together in the corresponding sum. -/
theorem phase_bound (core limit : Nat) (l : Layout) (d : Costs)
    (live : List Nat) (fits : live.sum ≤ d.workspace)
    (budget : peak core (some (l, d)) ≤ limit) :
    core + resident l d + live.sum ≤ limit :=
  Nat.le_trans (Nat.add_le_add_left fits _) budget

def reference : Layout := ⟨2048, 3, 2048, 24, 32⟩

theorem reference_sizes : slots reference = 72 ∧ cache reference = 8192 ∧
    known reference = 8291 := by decide

/-- The simulator's core subtotal is distinct from the native example. -/
def simulatorCore := 18044 + translationBytes 1024 4 1

theorem simulator_core : simulatorCore = 18188 := by decide

theorem simulator_budget (extra : Nat) (d : Costs) :
    peak (simulatorCore + extra) (some (reference, d)) ≤ 32768 ↔
      extra + 72 * d.descriptor + d.management + d.workspace ≤ 6289 := by
  simp only [simulator_core, peak, resident, reference_sizes.1, reference_sizes.2.2]
  omega

theorem native_example_shortfall (d : Costs) :
    32768 + 3687 ≤ peak totalBytes (some (reference, d)) := by
  simp only [peak, resident, reference_sizes.2.2, ram_fits.1]
  omega

end Fireball.RamBudget.Jit
