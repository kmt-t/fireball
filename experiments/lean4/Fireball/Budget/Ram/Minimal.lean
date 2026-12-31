import Fireball.Budget.Ram.Base
import Fireball.Budget.Ram.Jit
import Fireball.Budget.Ram.Kernel
import Fireball.Budget.Ram.Workspace
import Fireball.Tier1.Core.Containers
import Fireball.Tier1.Interface.Memory
import Fireball.Tier2.Memory.AddressSpace
import Fireball.Tier3.Plugins.Jit.Resources

/-! Single guest with the minimal JIT extension. Disjoint design budgets,
not measurements of Cortex-M33 structures or TS host allocations. -/
namespace Fireball.RamBudget.Minimal

open Jit Fireball.Tier3.TraceResources

def arena := 4096
def shm := 1024
def heap := Fireball.Tier2.VmHeap.width 1024
def core := Kernel.coosLimit + shm + heap + nonKernelWithArena arena
def physical := core + stackBytes
def layout : Jit.Layout := ⟨1024, 3, 1024, 4, 8⟩
def output := 512
def operations := 32

theorem partition :
    shm + heap = Kernel.sharedBytes ∧
    core = 17924 ∧ core ≤ 21 * 1024 ∧ physical = 26116 ∧
    cache layout = 4096 ∧ cache layout % 4096 = 0 ∧
    slots layout = 12 ∧ slots layout + 2 + 2 ≤ 256 ∧
    physical + known layout + output = 30751 := by decide

/-- Extra covers any padding or reservation not already inside a component. -/
theorem residual_iff (descriptor management records stride aux stack extra : Nat) :
    peak (physical + extra) (some (layout, ⟨descriptor, management,
      Workspace.bytes output records stride aux stack⟩)) ≤ 32768 ↔
    12 * descriptor + management + records * stride + aux + stack + extra ≤ 2017 := by
  have base : physical = 26116 := by decide
  have size : known layout = 4123 := by decide
  have count : slots layout = 12 := by decide
  simp only [peak, resident, base, count, size, Workspace.bytes, output]
  omega

def targets (records : Nat) : Costs :=
  ⟨32, 128, Workspace.bytes output records 8 256 512⟩

theorem fits_iff (records extra : Nat) :
    peak (physical + extra) (some (layout, targets records)) ≤ 32768 ↔
    records * 8 + extra ≤ 737 := by
  unfold targets
  rw [residual_iff]
  omega

theorem record_limit (records : Nat) :
    peak physical (some (layout, targets records)) ≤ 32768 ↔ records ≤ 92 := by
  have h := fits_iff records 0
  simp only [Nat.add_zero] at h
  exact h.trans (by omega)

open Fireball.Tier1 in
/-- Check the Loader high-water mark and physical reservations separately.
    Reserved arena capacity is already in core, so occupancy is never added again. -/
theorem admission_iff (a : BumpArena) (cap : a.cap = arena) (needs : List Nat)
    (records extra : Nat) :
    ((∃ b, Metadata.reserve a needs = some b) ∧ core ≤ 21504 ∧
      peak (physical + extra) (some (layout, targets records)) ≤ 32768) ↔
    a.used + needs.sum ≤ 4096 ∧ records * 8 + extra ≤ 737 := by
  rw [Metadata.reserve_iff, cap, fits_iff]
  have staticOk := partition.2.2.1
  simp only [arena, staticOk, true_and]

/-- Example catalog: a no-op, a single operation and a fused form, plus
    one fixed record. It illustrates dimensions only. -/
def exampleForms : List Cost := [zero, ⟨1, 4, 1, 0⟩, ⟨6, 24, 6, 0⟩]

theorem example_valid : Workspace.valid exampleForms := by
  simp [Workspace.valid, exampleForms, zero]

theorem example_budget :
    1 + Workspace.capacity operations exampleForms = 33 ∧
    resident layout (targets 33) = 4635 ∧ (targets 33).workspace = 1544 ∧
    peak physical (some (layout, targets 33)) + 473 = 32768 := by decide

/-- Apply the per-stencil bound to any accepted stream, including the
    compile phase while every resident bank is still reserved. -/
theorem compile_budget (cs xs : List Cost) (fixed body pool extra : Nat)
    (valid : Workspace.valid cs) (member : xs ⊆ cs)
    (ops : (total id xs).ops ≤ operations) (combined : body + pool ≤ output)
    (catalog : (fixed + Workspace.capacity operations cs) * 8 + extra ≤ 737) :
    let d := targets (fixed + Workspace.capacity operations cs)
    physical + extra + resident layout d +
      Workspace.bytes (body + pool) (fixed + (total id xs).reloc) 8 256 512 ≤ 32768 :=
  Workspace.compile_fits _ _ operations fixed output 8 256 512 layout
    (targets (fixed + Workspace.capacity operations cs)) cs xs valid member
    ops body pool combined rfl ((fits_iff _ _).mpr catalog)

end Fireball.RamBudget.Minimal
