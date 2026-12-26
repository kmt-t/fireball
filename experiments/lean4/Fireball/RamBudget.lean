import Fireball.RamBudget.Kernel

/-!
Non-JIT, single-guest RAM allocation example, in bytes.
Limits: docs/requires/requirement_list.md §3.2.1 and §4.
Accounting: docs/architecture/resource_budget_estimation.md §2.

These are proposed disjoint reservations, not measured component sizes.
The guest writes only its sample ring and counter. The model assumes the
remaining bytes of the logical page read as zero without RAM backing.
It does not verify that mapping, stack usage, or the target linker layout.
-/
namespace Fireball.RamBudget

def guestBytes : Nat := 1024 + 4  -- byte samples and a u32 counter

def nonKernelBytes : Nat :=
  1024 +  -- IPC router and metadata
  1536 +  -- HAL and device buffers
  1024 +  -- logging and diagnostics
  6144 +  -- runtime and loader arena
   512 +  -- interpreter operand stack
   512 +  -- interpreter local stack
  2048 +  -- vMMIO and vIRQ
  guestBytes +
  2048    -- other static metadata

def staticBytes : Nat := Kernel.poolBytes + nonKernelBytes
def stackBytes : Nat := 8192  -- native and interrupt stacks
def totalBytes : Nat := staticBytes + stackBytes

theorem static_fits : staticBytes = 19972 ∧ staticBytes ≤ 21 * 1024 := by decide

theorem ram_fits : totalBytes = 28164 ∧ totalBytes + 4604 = 32 * 1024 := by decide

/-- Substitute the candidate kernel layout while keeping all other reservations. -/
theorem with_kernel (extra : Nat) (h : extra ≤ 320) :
    let used := Kernel.fixedBytes + extra + Kernel.sharedBytes + nonKernelBytes
    used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024 := by
  have bound := Nat.add_le_add_right (Kernel.pool_fits extra h) nonKernelBytes
  have ram : totalBytes ≤ 32 * 1024 := Nat.le.intro ram_fits.2
  exact ⟨Nat.le_trans bound static_fits.2,
    Nat.le_trans (Nat.add_le_add_right bound stackBytes) ram⟩

end Fireball.RamBudget
