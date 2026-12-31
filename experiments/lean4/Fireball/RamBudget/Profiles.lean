import Fireball.RamBudget.Minimal
import Fireball.RomBudget

/-! Configuration-time capacities. Logical layout and physical fit are
independent of whether the current TS dispatcher implements the layout. -/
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

def plan : Profile → Plan
  | .minimal => ⟨Minimal.layout, Minimal.arena, 4096, 4096, 2, Minimal.operations, Minimal.output⟩
  | .standard => ⟨reference, 8192, 8192, 4096, 2, 64, 1536⟩
  | .pcMax => ⟨⟨16384, 3, 1360 * 1024, 4096, 32⟩, 16 * 1024 * 1024,
      4 * 1024 * 1024, 4096, 2, 1024, 65536⟩

def logical (q : Plan) : Prop :=
  q.layout.banks = 3 ∧ 0 < q.layout.entries ∧ 0 < q.layout.bankBytes ∧
  0 < q.layout.common ∧ 0 < q.page ∧ q.cacheBytes = cache q.layout ∧
  q.cacheBytes % 4096 = 0 ∧ q.cacheBytes % q.page = 0 ∧
  0 < q.threshold ∧ 0 < q.operations ∧ 0 < q.output ∧ 64 ≤ q.arena

def compact (q : Plan) : Prop :=
  slots q.layout ≤ 72 ∧ Fireball.Tier3.BlockRef.fits (slots q.layout) q.threshold ∧
  2 * slots q.layout ≤ 256 ∧ q.layout.inbound ≤ 255

theorem layouts (p : Profile) : logical (plan p) := by
  cases p <;> unfold logical <;> decide

theorem dispatcher (p : Profile) : compact (plan p) ↔ p ≠ .pcMax := by
  cases p <;> simp [compact, plan, slots, Minimal.layout, reference, Fireball.Tier3.BlockRef.fits]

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
theorem standard_residual (x d i m u t : Nat) :
    let l := plan .standard
    let costs : Costs := ⟨d, i, m, Workspace.bytes l.output 0 0 u t⟩
    ram .standard 22608 x
      (resident l.layout costs + costs.workspace) true = .within ↔
      x + 72 * (d + i) + m + u + t ≤ 24909 := by
  simp [within_iff, limits, stackBytes, plan, resident, reference_sizes.1,
    reference_sizes.2.2, Workspace.bytes]
  omega

end Fireball.RamBudget.Profiles
