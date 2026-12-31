import Fireball.Budget.Ram.Base
import Fireball.Budget.Ram.Jit
import Fireball.Budget.Ram.Minimal
import Fireball.Budget.Ram.Workspace
import Fireball.Budget.Rom
import Fireball.Tier3.Plugins.Jit.BlockRef
import Fireball.Tier3.Plugins.Jit.Cache
import Fireball.Tier3.Plugins.Jit.Resources

/-! Configuration-time capacities. The field layout follows from the counts.
Physical fit additionally requires the target ABI and memory limits. -/
namespace Fireball.RamBudget.Profiles

open Jit

inductive Profile where
  | minimal | standard | pcMax

structure Limits where
  staticCap : Option Nat
  ram : Option Nat
  rom : Option Nat
  stackFloor : Nat

def limits : Profile → Limits
  | .minimal => ⟨some 21504, some 32768, some Fireball.RomBudget.capacity, stackBytes⟩
  | .standard => ⟨none, some 65536, some 131072, stackBytes⟩
  | .pcMax => ⟨none, none, none, 0⟩

inductive Verdict where
  | over | incomplete | within
  deriving DecidableEq

def assess (cap : Option Nat) (used : Nat) (complete : Bool) : Verdict :=
  match cap with
  | none => .incomplete
  | some n => if used > n then .over else if complete then .within else .incomplete

def ram (p : Profile) (core extra extension : Nat) (complete : Bool) : Verdict :=
  let l := limits p
  if assess l.staticCap core true = .over then .over
  else assess l.ram (core + l.stackFloor + extra + extension) complete

/-- Static and physical limits apply independently. Extra excludes the
    reserved stack floor. Unspecified host limits cannot establish fit. -/
theorem within_iff (p : Profile) (core extra extension : Nat) (complete : Bool) :
    ram p core extra extension complete = .within ↔
      complete = true ∧ (∀ n, (limits p).staticCap = some n → core ≤ n) ∧
      ∃ n, (limits p).ram = some n ∧ core + (limits p).stackFloor + extra + extension ≤ n := by
  cases p <;> cases complete <;> simp [ram, assess, limits, stackBytes]
  all_goals split <;> simp_all
  all_goals first | omega | split <;> simp_all <;> omega

theorem rom_limits :
    (limits .minimal).rom = some 98304 ∧ (limits .standard).rom = some 131072 := by decide

/-- The non-JIT design target is checked independently of the board limit.
    The runtime map may be complete before all other sections are known. -/
theorem minimal_rom_targets (runtime outside : Nat) (runtimeDone outsideDone : Bool) :
    (assess (some (RomBudget.runtimeLimit - 1)) runtime runtimeDone = .within ∧
     assess (limits .minimal).rom (runtime + outside) (runtimeDone && outsideDone) = .within) ↔
    runtimeDone = true ∧ outsideDone = true ∧ RomBudget.Fits runtime outside := by
  have rated (n used : Nat) (done : Bool) :
      assess (some n) used done = .within ↔ used ≤ n ∧ done = true := by
    unfold assess
    by_cases h : used > n
    · simp [h, Nat.not_le.mpr h]
    · simp [h, Nat.le_of_not_gt h]
  cases runtimeDone <;> cases outsideDone <;>
    simp [limits, rated, RomBudget.Fits, RomBudget.runtimeLimit] <;> omega

theorem known_over (cap used more : Nat) (complete : Bool) (h : cap < used) :
    assess (some cap) (used + more) complete = .over := by
  simp [assess, show cap < used + more by omega]

structure Plan where
  layout : Jit.Layout
  arena : Nat
  cacheBytes : Nat
  page : Nat
  threshold : Nat
  operations : Nat
  output : Nat
  values : Nat
  stack : Nat
  depth : Nat

def plan : Profile → Plan
  | .minimal => ⟨Minimal.layout, Minimal.arena, 4096, 4096, 2, Minimal.operations, Minimal.output, 64, 128, 32⟩
  | .standard => ⟨reference, 8192, 8192, 4096, 2, 64, 1536, 64, 128, 32⟩
  | .pcMax => ⟨⟨16384, 3, 1360 * 1024, 4096, 32⟩, 16 * 1024 * 1024,
      4 * 1024 * 1024, 4096, 2, 1024, 65536, 2048, 4096, 256⟩

def logical (q : Plan) : Prop :=
  q.layout.banks = 3 ∧ 0 < q.layout.entries ∧ 0 < q.layout.bankBytes ∧
  0 < q.layout.common ∧ 0 < q.page ∧ q.cacheBytes = cache q.layout ∧
  q.cacheBytes % 4096 = 0 ∧ q.cacheBytes % q.page = 0 ∧
  0 < q.threshold ∧ 0 < q.operations ∧ 0 < q.output ∧ 64 ≤ q.arena

open Fireball.Tier3

def states (q : Plan) := slots q.layout + q.threshold + 2
def disabledRef (q : Plan) := Inbound.capacity (states q) - 2
def keyHalf (q : Plan) := Inbound.capacity (2 * slots q.layout) / 2
def tableSize (q : Plan) := slots q.layout + 1

def fields (q : Plan) := [states q, 2 * slots q.layout,
  q.layout.inbound + 1, q.operations + 1, 2 * q.values + 1, q.stack + 1, q.depth + 1]

theorem layouts (p : Profile) : logical (plan p) := by
  cases p <;> unfold logical <;> decide

theorem field_widths (p : Profile) :
    (fields (plan p)).map Inbound.width =
      (match p with
       | .pcMax => [2,2,1,2,2,2,2]
       | _ => [1,1,1,1,1,1,1]) ∧
    (fields (plan p)).all (· ≤ 65536) = true := by
  cases p <;> decide

/-- For any admitted override, the two independent field capacities suffice
    for dispatch and for both reverse keys of every resident slot. -/
theorem selection (q : Plan) (pos : 0 < q.threshold)
    (refs : states q ≤ 65536) (keys : 2 * slots q.layout ≤ 65536) :
    BlockRef.fits (slots q.layout) q.threshold (disabledRef q) ∧
    slots q.layout ≤ keyHalf q := by
  have refRoom := (Inbound.minimal _ refs).1
  have keyRoom := (Inbound.minimal _ keys).1
  unfold BlockRef.fits disabledRef keyHalf
  have lower : slots q.layout + q.threshold + 2 ≤ Inbound.capacity (states q) := refRoom
  omega

theorem dispatcher (p : Profile) :
    let q := plan p
    BlockRef.fits (slots q.layout) q.threshold (disabledRef q) ∧
    slots q.layout ≤ keyHalf q ∧
    tableSize q = (match p with | .minimal => 13 | .standard => 73 | .pcMax => 12289) := by
  obtain ⟨ref, keys⟩ := selection (plan p) (by cases p <;> decide)
    (by cases p <;> decide) (by cases p <;> decide)
  exact ⟨ref, keys, by cases p <;> decide⟩

theorem key_roundtrip (p : Profile) (slot : Fin (slots (plan p).layout)) (alt : Bool) :
    let key : Inbound.Key (keyHalf (plan p)) :=
      ⟨⟨slot.val, Nat.lt_of_lt_of_le slot.isLt (dispatcher p).2.1⟩, alt⟩
    Inbound.unpack (Inbound.pack key) = key := Inbound.roundtrip _

theorem pc_reservation :
    let q := plan .pcMax
    known q.layout = q.cacheBytes + 195 ∧
    TraceResources.signedWidth (256 * (slots q.layout - 1) + 15) = 4 := by decide

theorem pc_requirements :
    let q := plan .pcMax
    slots q.layout = 12288 ∧ slots q.layout + q.threshold + 2 = 12292 ∧
    2 * slots q.layout = 24576 ∧ q.operations > 255 := by decide

theorem host_unrated (core extra extension rom : Nat) (complete : Bool) :
    ram .pcMax core extra extension complete = .incomplete ∧
    assess (limits .pcMax).rom rom complete = .incomplete := by
  exact ⟨rfl, rfl⟩

theorem minimal_example :
    ram .minimal Minimal.core 0
      (resident Minimal.layout (Minimal.targets 33) + (Minimal.targets 33).workspace) true = .within := by
  decide

/-- Standard simulator projection using the common 72-slot layout. -/
theorem standard_residual (x d m u t : Nat) :
    let l := plan .standard
    let costs : Costs := ⟨d, m, Workspace.bytes l.output 0 0 u t⟩
    ram .standard (simulatorCore + 4096) x
      (resident l.layout costs + costs.workspace) true = .within ↔
      x + 72 * d + m + u + t ≤ 25233 := by
  simp [simulator_core, within_iff, limits, stackBytes, plan, resident, reference_sizes.1,
    reference_sizes.2.2, Workspace.bytes]
  omega

/-- The common event path is present once even when both sinks are bound.
    Debugger control is independent of event delivery. -/
structure Diagnostics where
  debugger : Bool
  ring : Bool
  profiler : Bool

def selected (d : Diagnostics) (shared debug ring profile : Nat) : Nat :=
  (if d.ring || d.profiler then shared else 0) +
  (if d.debugger then debug else 0) + (if d.ring then ring else 0) +
  (if d.profiler then profile else 0)

def diagnosticRam (d : Diagnostics) (guests depth packet breaks capacity : Nat) :=
  selected d (guests * (depth + 1) * 4) (packet + breaks * 4) (capacity * 32) 0

theorem diagnostic_budget (d : Diagnostics) (guests depth packet breaks capacity : Nat) :
    diagnosticRam d guests depth packet breaks capacity =
      (if d.debugger then packet + 4 * breaks else 0) +
      (if d.ring then 32 * capacity + 4 * (depth + 1) * guests
       else if d.profiler then 4 * (depth + 1) * guests else 0) := by
  rcases d with ⟨b,r,p⟩
  cases b <;> cases r <;> cases p <;> simp [diagnosticRam, selected] <;> ac_rfl

/-- A missing dimension leaves the known subtotal intact but cannot certify fit. -/
def diagnosticRom (p : Profile) (d : Diagnostics) (base : Nat) (complete : Bool)
    (shared debug ring profile : Option Nat) : Verdict :=
  let bytes := selected d (shared.getD 0) (debug.getD 0) (ring.getD 0) (profile.getD 0)
  let known := (!(d.ring || d.profiler) || shared.isSome) &&
    (!d.debugger || debug.isSome) && (!d.ring || ring.isSome) && (!d.profiler || profile.isSome)
  assess (limits p).rom (base + bytes) (complete && known)

theorem diagnostic_rom_complete (p : Profile) (d : Diagnostics) (base : Nat) (complete : Bool)
    (shared debug ring profile : Option Nat)
    (fits : diagnosticRom p d base complete shared debug ring profile = .within) :
    complete = true ∧ ((d.ring || d.profiler) = true → shared.isSome = true) ∧
      (d.debugger = true → debug.isSome = true) ∧ (d.ring = true → ring.isSome = true) ∧
      (d.profiler = true → profile.isSome = true) := by
  have done (limit : Option Nat) (n : Nat) (ok : Bool) :
      assess limit n ok = .within → ok = true := by
    cases limit <;> cases ok <;> simp [assess]
    split <;> simp
  unfold diagnosticRom at fits
  have h := done _ _ _ fits
  simp only [Bool.and_eq_true, Bool.or_eq_true, Bool.not_eq_true'] at h
  rcases h with ⟨hc, ⟨⟨⟨hs, hd⟩, hr⟩, hp⟩⟩
  exact ⟨hc, fun e => hs.resolve_left (by simp [e]), fun e => hd.resolve_left (by simp [e]),
    fun e => hr.resolve_left (by simp [e]), fun e => hp.resolve_left (by simp [e])⟩

theorem diagnostics_off (p : Profile) (base : Nat) (complete : Bool)
    (shared debug ring profile : Option Nat) (guests depth packet breaks capacity : Nat) :
    diagnosticRam ⟨false,false,false⟩ guests depth packet breaks capacity = 0 ∧
    diagnosticRom p ⟨false,false,false⟩ base complete shared debug ring profile =
      assess (limits p).rom base complete := by
  simp [diagnosticRam, diagnosticRom, selected]

end Fireball.RamBudget.Profiles
