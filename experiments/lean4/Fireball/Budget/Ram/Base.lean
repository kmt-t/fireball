import Fireball.Budget.Ram.Kernel
import Fireball.Foundation.IdBitmap
import Fireball.Tier1.Core.InterruptFIFO
import Fireball.Tier1.Core.StaticConfig
import Fireball.Tier1.Interface.LoanIds
import Fireball.Tier2.Memory.AddressSpace
import Fireball.Tier2.Memory.Capacity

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

open Fireball.Tier1.InterruptFIFO in
theorem single_interrupt_fifo {E : Type} (actions : List (Action E)) :
    let q := actions.foldl (step Kernel.eventCapacity) {}
    q.size * Kernel.eventBytes ≤ Kernel.fifoBytes ∧ Kernel.fifoBytes = 320 ∧
      q.held.length < 2 ^ 5 := by
  have bound := (conservation Kernel.eventCapacity actions).1
  exact ⟨Nat.mul_le_mul_right _ bound, by decide,
    (Kernel.prefix_fits _ (Nat.le_trans (Nat.le_add_right _ _) bound)).1⟩

def guestBytes : Nat := 1024 + 4  -- byte samples and a u32 counter

/-- The PTE array is part of the single vMMIO/vIRQ reservation.
    The PTE and TLB arrays share this reservation with vIRQ and control state. -/
def pteBytes (bytes slots pt : Nat) :=
  8 * Fireball.Tier2.AddressSpace.Stage3.Capacity.ptes bytes slots pt

/-- bit_ceil for a positive PTE capacity, including the single HAL slot. -/
def tlbExponent (n : Nat) := if n ≤ 1 then 0 else (n - 1).log2 + 1
def tlbEntries (n : Nat) := 2 ^ tlbExponent n

theorem tlb_minimal (n k : Nat) : tlbEntries n ≤ 2 ^ k ↔ n ≤ 2 ^ k := by
  unfold tlbEntries tlbExponent
  split
  · have : 0 < 2 ^ k := Nat.two_pow_pos k
    simp only [Nat.pow_zero]
    omega
  · rw [Nat.pow_le_pow_iff_right (by decide : 1 < 2), Nat.succ_le_iff,
      Nat.log2_lt (by omega)]
    omega

theorem tlb_capacity (n : Nat) (h : 0 < n) :
    n ≤ tlbEntries n ∧ tlbEntries n < 2 * n := by
  refine ⟨(tlb_minimal n (tlbExponent n)).mp (Nat.le_refl _), ?_⟩
  unfold tlbEntries tlbExponent
  split
  · simp only [Nat.pow_zero]
    omega
  · rw [Nat.pow_succ]
    have := Nat.log2_self_le (n := n - 1) (by omega)
    omega

/-- Capacity bounds apply independently of the chosen folding shifts. -/
theorem tlb_index (n folded : Nat) :
    folded &&& (tlbEntries n - 1) < tlbEntries n := by
  have pos : 0 < tlbEntries n := Nat.two_pow_pos _
  exact Nat.lt_of_le_of_lt Nat.and_le_right (by omega)

theorem tlb_empty_tag (vpn : Nat) (valid : vpn < 2^20) : vpn ≠ 0xffffffff := by
  omega

/-- VPN tag, packed PTE, and a borrowed binding pointer on the 32-bit target. -/
def tlbRecordBytes := 4 + 4 + 4
def tlbBytes (bytes slots pt : Nat) :=
  tlbRecordBytes * tlbEntries (Fireball.Tier2.AddressSpace.Stage3.Capacity.ptes bytes slots pt)
def translationBytes (bytes slots pt : Nat) :=
  pteBytes bytes slots pt + tlbBytes bytes slots pt

theorem translation_bound (bytes slots pt : Nat) :
    let n := Fireball.Tier2.AddressSpace.Stage3.Capacity.ptes bytes slots pt
    20 * n ≤ translationBytes bytes slots pt ∧ translationBytes bytes slots pt < 32 * n := by
  intro n
  have cap := tlb_capacity n (by unfold n Fireball.Tier2.AddressSpace.Stage3.Capacity.ptes; omega)
  change 20 * n ≤ 8 * n + 12 * tlbEntries n ∧ 8 * n + 12 * tlbEntries n < 32 * n
  omega

def referencePtes := pteBytes 1024 4 1
def vmmioLimit := 2048

theorem pte_budget :
    referencePtes = 48 ∧ 64 * 8 - referencePtes = 464 ∧
    vmmioLimit - referencePtes = 2000 ∧
    Fireball.Tier2.AddressSpace.Stage3.Capacity.virtualPages 1024 4 = 4 := by decide

/-- Candidate 32-bit layout, excluding bindings, alignment and controller metadata. -/
def registrationBytes (nodes : Nat) := 8 * nodes + (nodes + 7) / 8
def referenceSubtotal := translationBytes 1024 4 1 + registrationBytes 13 + 4 + 4

theorem ops_budget :
    tlbBytes 1024 4 1 = 96 ∧ registrationBytes 13 = 106 ∧ referenceSubtotal = 258 ∧
    ∀ rest : Nat, referenceSubtotal + rest ≤ vmmioLimit ↔ rest ≤ 1790 := by
  refine ⟨by decide, by decide, by decide, ?_⟩
  change ∀ rest : Nat, 258 + rest ≤ 2048 ↔ rest ≤ 1790
  intro rest
  omega

-- Bitmaps, deadlines and generation fields in the reference configuration.
def halIdBytes := IdBitmap.bitmapBytes 8 + IdBitmap.bitmapBytes 8 + 8 * (8 + 2)

theorem id_budget :
    halIdBytes = 88 ∧ IdBitmap.bitmapBytes Kernel.taskCapacity = 4 ∧
    Kernel.fixedBytes + IdBitmap.bitmapBytes Kernel.taskCapacity + 316 ≤ Kernel.coosLimit := by
  decide

/-- SHM payload is already in the kernel pool. Only the offset index and its
    per-binding node numbers occupy the static metadata reservation. -/
def offsetBytes (k : Nat) :=
  if k = 0 then 0 else 4 * ((8 + 32 + 256 + 14 * (2 * k + 1) + k + 3) / 4)

theorem offset_budget : offsetBytes 0 = 0 ∧ offsetBytes 4 = 428 ∧
    LoanIds.storageBytes LoanIds.defaultCapacity + offsetBytes 4 + 1608 = 2048 ∧
    ∀ k live holes : Nat, k ≤ 32 → live ≤ k → holes ≤ live + 1 →
      live + holes ≤ 2 * k + 1 ∧ 2 * k + 1 < 255 := by
  refine ⟨by decide, by decide, by decide, ?_⟩
  intro k live holes _ _ _
  omega

def nonKernelWithArena (arena : Nat) : Nat :=
  1024 +  -- IPC router and metadata
  halIdBytes + 1448 +  -- remainder of the 1536-byte HAL reservation
  1024 +  -- logging and diagnostics
  arena +  -- runtime and loader arena
   512 +  -- interpreter operand stack
   512 +  -- interpreter local stack
  vmmioLimit +  -- vMMIO and vIRQ
  guestBytes +
  LoanIds.storageBytes LoanIds.defaultCapacity +  -- one shared bitmap and search position
  offsetBytes 4 +
  1608    -- remainder of the 2048-byte static metadata reservation

def nonKernelBytes := nonKernelWithArena 6144
def staticBytes : Nat := Kernel.poolBytes + nonKernelBytes
def stackBytes : Nat := 8192  -- native and interrupt stacks
def totalBytes : Nat := staticBytes + stackBytes

theorem static_fits : staticBytes = 19972 ∧ staticBytes ≤ 21 * 1024 := by decide

theorem ram_fits : totalBytes = 28164 ∧ totalBytes + 4604 = 32 * 1024 := by decide

theorem with_vmmio (bytes slots pt other : Nat)
    (fits : translationBytes bytes slots pt + other ≤ vmmioLimit) :
    let used := staticBytes - vmmioLimit + translationBytes bytes slots pt + other
    used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024 := by
  have h := static_fits
  unfold vmmioLimit at *
  unfold stackBytes
  omega

/-- Substitute the candidate kernel layout while keeping all other reservations. -/
theorem with_kernel (extra : Nat) (h : extra ≤ 320) :
    let used := Kernel.fixedBytes + extra + Kernel.sharedBytes + nonKernelBytes
    used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024 := by
  have bound := Nat.add_le_add_right (Kernel.pool_fits extra h) nonKernelBytes
  have ram : totalBytes ≤ 32 * 1024 := Nat.le.intro ram_fits.2
  exact ⟨Nat.le_trans bound static_fits.2,
    Nat.le_trans (Nat.add_le_add_right bound stackBytes) ram⟩

open StaticConfig.Tasks

/-- Account for every slot, including the dynamic pool when idle.
    With the same FIFO and channels, each additional slot costs 80 B. -/
theorem layout_charge (p : Layout) :
    Kernel.fixedFor (p.builtin + p.services + p.dynamic) = 448 + 80 * p.capacity := by
  have := p.fits
  simp only [Layout.dynamic, Kernel.fixedFor, Kernel.tcbBytes, Kernel.eventBytes,
    Kernel.fifoBytes, Kernel.eventCapacity, Kernel.channelBytes, Kernel.controlBytes]
  omega

theorem layout_budget (p : Layout) (cap : p.capacity ≤ Kernel.taskCapacity)
    (extra : Nat) (overhead : extra ≤ 320) :
    let coos := Kernel.fixedFor (p.builtin + p.services + p.dynamic) + extra
    let used := coos + Kernel.sharedBytes + nonKernelBytes
    coos ≤ Kernel.coosLimit ∧ used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024 := by
  have bound := with_kernel extra overhead
  have coos := (Kernel.coos_fits_iff extra).mpr overhead
  have fixed : Kernel.fixedBytes = 448 + 80 * Kernel.taskCapacity := by decide
  rw [layout_charge]
  dsimp only at *
  omega

def tcbOffset {p : Layout} (x : Owner p) := (slot x - 1) * Kernel.tcbBytes

/-- Embed the configured slots into the reserved TCB array and lift its
    disjoint intervals to the single-guest memory budget. -/
theorem placement_fits (p : Layout) (cap : p.capacity ≤ Kernel.taskCapacity)
    (extra : Nat) (overhead : extra ≤ 320) :
    (∀ x : Owner p, tcbOffset x + Kernel.tcbBytes ≤ p.capacity * Kernel.tcbBytes) ∧
    (∀ x y : Owner p, x ≠ y →
      tcbOffset x + Kernel.tcbBytes ≤ tcbOffset y ∨
      tcbOffset y + Kernel.tcbBytes ≤ tcbOffset x) ∧
    (let used := Kernel.fixedFor (p.builtin + p.services + p.dynamic) + extra +
        Kernel.sharedBytes + nonKernelBytes
     used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024) := by
  refine ⟨?_, ?_, (layout_budget p cap extra overhead).2⟩
  · intro x
    have hx := valid x
    simp only [tcbOffset, Kernel.tcbBytes, Kernel.eventBytes]
    omega
  · intro x y ne
    have hx := valid x
    have hy := valid y
    have h : slot x ≠ slot y := fun eq => ne (unique x y eq)
    simp only [tcbOffset, Kernel.tcbBytes, Kernel.eventBytes]
    omega

/-- Sensitivity of the single-guest example to separately backed VM heaps.
    Charge only heaps not already included in the other reservations. Hold
    the remaining components fixed; this is not a multi-VM sizing theorem. -/
theorem additional_heaps_fit_iff (p : Layout) (sizes : List Nat) (extra : Nat) :
    let coos := Kernel.fixedFor (p.builtin + p.services + p.dynamic) + extra
    let heaps := (sizes.map Tier2.VmHeap.width).sum
    let used := coos + Kernel.sharedBytes + nonKernelBytes + heaps
    (coos ≤ Kernel.coosLimit ∧ used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024) ↔
      (80 * p.capacity + extra ≤ 1600 ∧ 80 * p.capacity + extra + heaps ≤ 3132) := by
  have other : Kernel.sharedBytes + nonKernelBytes = 17924 := by decide
  rw [layout_charge]
  simp only [Kernel.coosLimit, stackBytes]
  omega

example (p : Layout) :
    let coos := Kernel.fixedFor (p.builtin + p.services + p.dynamic) + 320
    let used := coos + Kernel.sharedBytes + nonKernelBytes + ([2048].map Tier2.VmHeap.width).sum
    (coos ≤ Kernel.coosLimit ∧ used ≤ 21 * 1024 ∧ used + stackBytes ≤ 32 * 1024) ↔
      p.capacity ≤ 9 := by
  refine (additional_heaps_fit_iff p [2048] 320).trans ?_
  have size : ([2048].map Tier2.VmHeap.width).sum = 2048 := by decide
  rw [size]
  omega

end Fireball.RamBudget
