import Fireball.Tier1.Core.StaticConfig
import Fireball.Tier2.Memory.Devices
import Fireball.Tier2.Memory.Region
import Fireball.Wasm.Memory
import Fireball.Wasm.Semantics
import Fireball.Wasm.Types

namespace Fireball.Tier2

open Fireball.Wasm

namespace VmHeap

open Fireball.StaticConfig

def width (bytes : Nat) := (bytes + 7) / 8 * 8

theorem padding (bytes : Nat) : bytes ≤ width bytes ∧ width bytes < bytes + 8 := by
  unfold width
  omega

/-- The manager records at most one live TCB per VM row. The row index
    selects the bytes. A task number is never used as a byte offset. -/
def leased {p : Tasks.Layout} {sizes : List Nat}
    (ledger : Fin sizes.length → Option Nat) (task : Tasks.Owner p) (vm : Fin sizes.length) :=
  ledger vm = some (Tasks.slot task)

def region (sizes : List Nat) (vm : Fin sizes.length) : Region :=
  let start := base (sizes.map width) vm.val
  ⟨start, start + sizes[vm], Nat.le_add_right _ _⟩

theorem end_bound (sizes : List Nat) (vm : Fin sizes.length) :
    (region sizes vm).limit ≤ base (sizes.map width) (vm.val + 1) := by
  have h : vm.val < (sizes.map width).length := by simp
  rw [← end_offset h, List.getElem_map]
  exact Nat.add_le_add_left (padding sizes[vm]).1 _

theorem pool_bound (sizes : List Nat) (vm : Fin sizes.length) (shm pool : Nat)
    (fits : (sizes.map width).sum + shm ≤ pool) :
    (region sizes vm).limit + shm ≤ pool := by
  have h := Nat.le_trans (end_bound sizes vm) (within (sizes.map width) (vm.val + 1))
  omega

theorem ordered (sizes : List Nat) (i j : Fin sizes.length) (lt : i.val < j.val) :
    (region sizes i).limit ≤ (region sizes j).base := by
  have h : i.val < (sizes.map width).length := by simp
  have sep := separate h lt
  rw [List.getElem_map] at sep
  exact Nat.le_trans (Nat.add_le_add_left (padding sizes[i]).1 _) sep

theorem live_tasks_disjoint {p : Tasks.Layout} (sizes : List Nat)
    (ledger : Fin sizes.length → Option Nat) (a b : Tasks.Owner p)
    (i j : Fin sizes.length) (ne : a ≠ b)
    (ha : leased (sizes := sizes) ledger a i) (hb : leased (sizes := sizes) ledger b j) :
    disjoint (region sizes i) (region sizes j) := by
  have diff : i.val ≠ j.val := by
    intro eq
    have same := Fin.ext eq
    subst j
    exact ne (Tasks.unique a b (Option.some.inj (ha.symm.trans hb)))
  rcases Nat.lt_or_gt_of_ne diff with lt | gt
  · exact Or.inl (ordered sizes i j lt)
  · exact Or.inr (ordered sizes j i gt)

example : (region [1536, 512] ⟨1, by decide⟩).base = 1536 ∧
    ([17, 33].map width).sum = 64 := by decide

end VmHeap

/-! ### 3. vMMIO Stage 1 address space separation (Bit 31) -/

def vmmioBase : Nat := 0x80000000

def isGuestRamAddr (addr ramSize : Nat) : Bool :=
  decide (addr < vmmioBase ∧ addr < ramSize)

theorem guestRam_never_aliases_vmmio (addr ramSize : Nat)
    (h : isGuestRamAddr addr ramSize = true) :
    addr < vmmioBase ∧ addr < ramSize := by
  simpa [isGuestRamAddr] using h

namespace AddressSpace

-- TEST-MEM-06 checks the placement condition, independently of the host allocator.
def guestPageBase (addr : Nat) : Option Nat :=
  if addr % 65536 = 0 then some (addr / 65536) else none

theorem guest_page_exact (addr page : Nat) :
    guestPageBase addr = some page ↔ addr = page * 65536 := by
  unfold guestPageBase
  split <;> simp <;> omega

example : guestPageBase 0x10000 = some 1 ∧ guestPageBase 0x11000 = none := by decide

inductive Page where
  | ipcr | virq
  deriving DecidableEq

def staticPage (a : Nat) : Option Page :=
  if a / 4096 = 0xC0001 then some .ipcr
  else if a / 4096 = 0xC0003 then some .virq
  else none

theorem static_exact (a : Nat) :
    (staticPage a = some .ipcr ↔ 0xC0001000 ≤ a ∧ a < 0xC0002000) ∧
    (staticPage a = some .virq ↔ 0xC0003000 ≤ a ∧ a < 0xC0004000) := by
  unfold staticPage
  split <;> simp <;> omega

structure Registers where
  services : Nat
  instanceId : Nat
  descriptor : Nat → Nat
  active : Nat → Nat
  pending : Nat → Nat

def Registers.word (r : Registers) (page : Page) (i : Nat) :=
  match page with
  | .ipcr => match i with
    | 0 => 0x49504352
    | 1 => 1
    | 2 => r.services
    | 3 => 8
    | 4 => r.instanceId
    | _ => 0
  | .virq =>
    if i < 64 then r.descriptor i
    else if i ≤ 68 then r.active (i - 64)
    else if 72 ≤ i ∧ i < 80 then r.active (i - 72 + 5)
    else 0

theorem pending_hidden (r : Registers) (p : Nat → Nat) :
    ({ r with pending := p } : Registers).word = r.word := by
  funext page i
  cases page <;> rfl

def readStatic (pages : Page → Nat → Nat) (a width : Nat) (write : Bool) : Option Nat := do
  let page ← staticPage a
  let off := a % 4096
  if write || !(width == 1 || (width == 4 && off % 4 == 0)) then none
  else
    let word := pages page (off / 4)
    some (if width = 1 then word / 256^(off % 4) % 256 else word)


theorem register_reads (r : Registers) :
    readStatic r.word 0xC000100C 4 false = some 8 ∧
    readStatic r.word 0xC000313C 4 false = some (r.active 12) ∧
    readStatic r.word 0xC0003114 4 false = some 0 := by exact ⟨rfl, rfl, rfl⟩

/-- A backing identity is not a physical address. Imports repeat the identity.
    The runtime checks high addresses with the same task and operation. -/
structure Runtime where
  binding : Nat → Nat
  size : Nat → Nat
  window : Nat
  table : Stage3.Table
  memory : Stage3.Memory
  cache : Stage3.Cache
  mask : Nat
  registers : Registers

inductive Target where
  | linear (backing offset : Nat)
  | register (value : Nat)
  | mapped (destination : Stage3.Endpoint)

-- TEST-INTP-100. The frame keeps a binding, including across callbacks.
-- Lengths are in bytes after conversion from WASM pages.
def linearSize (r : Runtime) (m : Nat) : Nat := r.size (r.binding m)

def growLinear (r : Runtime) (m delta limit : Nat) : Runtime :=
  let next := linearSize r m + delta
  if next ≤ limit then
    { r with size := fun b => if b = r.binding m then next else r.size b }
  else r

theorem growth_visibility (r : Runtime) (m observer delta limit : Nat) :
    linearSize (growLinear r m delta limit) observer =
      if r.binding observer = r.binding m ∧ linearSize r m + delta ≤ limit then
        linearSize r observer + delta
      else linearSize r observer := by
  by_cases fits : r.size (r.binding m) + delta ≤ limit <;>
    by_cases same : r.binding observer = r.binding m <;> simp [growLinear, linearSize, fits, same]

theorem growth_refused (r : Runtime) (m delta limit : Nat)
    (over : limit < linearSize r m + delta) : growLinear r m delta limit = r := by
  simp [growLinear, Nat.not_le.mpr over]

def resolve (r : Runtime) (m task : Nat) (write : Bool) (a width : Nat) : Option Target :=
  if a < vmmioBase then
    let b := r.binding m
    if a + width ≤ min vmmioBase (min r.window (linearSize r m)) then some (.linear b a) else none
  else if a / 0x10000000 = 12 then (readStatic r.registers.word a width write).map Target.register
  else (Stage3.translate r.table r.memory r.cache r.mask task a width write).map Target.mapped

theorem growth_opens_range (r : Runtime) (m observer delta limit task a width : Nat) (write : Bool)
    (same : r.binding observer = r.binding m) (fits : linearSize r m + delta ≤ limit)
    (low : a < vmmioBase) (window : a + width ≤ min vmmioBase r.window)
    (outside : linearSize r m < a + width) (inside : a + width ≤ linearSize r m + delta) :
    resolve r observer task write a width = none ∧
    resolve (growLinear r m delta limit) observer task write a width = some (.linear (r.binding m) a) := by
  have size : linearSize r observer = linearSize r m := by simp [linearSize, same]
  simp only [resolve, low, ↓reduceIte, growth_visibility, same, fits, size]
  simp [growLinear, fits, same]
  omega

theorem stage3_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : 13 ≤ a / 0x10000000) :
    resolve r m task write a width =
      (Stage3.translate r.table r.memory r.cache r.mask task a width write).map Target.mapped := by
  have high : ¬ a < vmmioBase := by unfold vmmioBase; omega
  have other : a / 0x10000000 ≠ 12 := by omega
  simp [resolve, high, other]

theorem static_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 12) :
    resolve r m task write a width = (readStatic r.registers.word a width write).map Target.register := by
  have high : ¬ a < vmmioBase := by unfold vmmioBase; omega
  simp [resolve, high, fc]

theorem static_read_only (r : Runtime) (m task a width : Nat)
    (fc : a / 0x10000000 = 12) : resolve r m task true a width = none := by
  rw [static_dispatch r m task a width true fc]
  cases h : staticPage a <;> simp [readStatic, h]

theorem static_unassigned (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 12) (missing : staticPage a = none) :
    resolve r m task write a width = none := by
  rw [static_dispatch r m task a width write fc]
  simp [readStatic, missing]

theorem other_runtime_unchanged (rs : Nat → Runtime) (changed other : Nat) (next : Runtime)
    (different : other ≠ changed) (m task a width : Nat) :
    resolve ((fun i => if i = changed then next else rs i) other) m task false a width =
      resolve (rs other) m task false a width := by simp [different]

theorem shared_vmmio (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (high : vmmioBase ≤ a) :
    resolve r m task write a width = resolve r n task write a width := by
  simp [resolve, Nat.not_lt.mpr high]

theorem imported_alias (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (same : r.binding m = r.binding n) :
    resolve r m task write a width = resolve r n task write a width := by
  have size : linearSize r m = linearSize r n := by simp [linearSize, same]
  simp [resolve, same, size]

theorem distinct_backings (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (low : a < vmmioBase) (ne : r.binding m ≠ r.binding n) (dest : Target)
    (ok : resolve r m task write a width = some dest) :
    resolve r n task write a width ≠ some dest := by
  simp only [resolve, low, ↓reduceIte] at ok ⊢
  split at ok
  · cases ok
    split <;> simp [Ne.symm ne]
  · contradiction

end AddressSpace

/-- Linear-memory copy and fill. Read all three words and validate both
    ranges before publishing a new memory image or consuming operands. -/
def bulkStep (copy : Bool) (pc : Nat) (s : MachineState) : MachineState :=
  match s.stack with
  | len :: arg :: dst :: rest =>
    if safeInBounds dst.toNat len.toNat s.mem.length &&
        (!copy || safeInBounds arg.toNat len.toNat s.mem.length) then
      let data := if copy then (s.mem.drop arg.toNat).take len.toNat
        else List.replicate len.toNat (UInt8.ofNat arg.toNat)
      let mem := s.mem.take dst.toNat ++ data ++ s.mem.drop (dst.toNat + len.toNat)
      { s with stack := rest, mem := mem }
    else { s with trap := some (pc, .oobAccess) }
  | _ => s -- Excluded by the validated three-operand instruction signature.

theorem bulk_oob_preserves_state (copy : Bool) (pc : Nat) (s : MachineState)
    (len arg dst : Word32) (rest : List Word32) (args : s.stack = len :: arg :: dst :: rest)
    (oob : s.mem.length < dst.toNat + len.toNat ∨
      copy = true ∧ s.mem.length < arg.toNat + len.toNat) :
    bulkStep copy pc s = { s with trap := some (pc, .oobAccess) } := by
  simp only [bulkStep, args]
  split
  · rename_i valid
    simp [safeInBounds_iff_add_le] at valid
    rcases oob with h | ⟨rfl, h⟩
    · exact False.elim (Nat.not_le_of_lt h valid.1)
    · simp at valid
      exact False.elim (Nat.not_le_of_lt h valid.2)
  · rfl

example : (bulkStep true 13 { locals := fun _ => 0, stack := [2, 1, 0, 42], mem := [7, 8] }).stack =
    [2, 1, 0, 42] := by decide
example : (bulkStep false 13 { locals := fun _ => 0, stack := [2, 1, 0, 42], mem := [7, 8] }).stack =
    [42] := by decide

end Fireball.Tier2
