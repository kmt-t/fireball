import Fireball.Budget.Ram.Jit
import Fireball.Tier3.Plugins.Jit.Resources

/-! Streaming JIT workspace. A catalog entry covers a complete lowering,
including both generated paths. Fixed exits are charged separately. -/
namespace Fireball.RamBudget.Jit.Workspace

open Fireball.Tier3.TraceResources

def valid (catalog : List Cost) :=
  ∀ c ∈ catalog, c.ops = 0 → c.reloc = 0

def capacity (k : Nat) : List Cost → Nat
  | [] => 0
  | c :: cs => max (k * c.reloc / c.ops) (capacity k cs)

private theorem member_bound (k : Nat) (c : Cost) (cs : List Cost) (h : c ∈ cs) :
    k * c.reloc / c.ops ≤ capacity k cs := by
  induction cs with
  | nil => simp at h
  | cons x xs ih =>
    rw [capacity]
    rcases List.mem_cons.mp h with rfl | rest
    · exact Nat.le_max_left _ _
    · exact Nat.le_trans (ih rest) (Nat.le_max_right _ _)

/-- Delay rounding until after scaling by K. A strict bound survives
    summation whenever at least one record is needed. -/
private theorem scaled (k : Nat) (cs xs : List Cost) (ok : valid cs) (sub : xs ⊆ cs) :
    (total id xs).reloc = 0 ∨
    k * (total id xs).reloc < (capacity k cs + 1) * (total id xs).ops := by
  induction xs with
  | nil => left; rfl
  | cons x xs ih =>
    have mem := sub (List.mem_cons_self ..)
    have step : x.reloc = 0 ∨ k * x.reloc < (capacity k cs + 1) * x.ops := by
      by_cases h : x.ops = 0
      · exact .inl (ok x mem h)
      · exact .inr ((Nat.div_lt_iff_lt_mul (Nat.pos_of_ne_zero h)).mp
          (Nat.lt_succ_of_le (member_bound k x cs mem)))
    specialize ih (fun _ h => sub (List.mem_cons_of_mem _ h))
    simp only [total, add, id_eq, Nat.mul_add]
    rcases step with a | a <;> rcases ih with b | b
    · left; omega
    · right; rw [a, Nat.mul_zero]; omega
    · right; rw [b, Nat.mul_zero]; omega
    · right; omega

theorem relocation_bound (k fixed : Nat) (cs xs : List Cost) (ok : valid cs)
    (sub : xs ⊆ cs) (limit : (total id xs).ops ≤ k) :
    fixed + (total id xs).reloc ≤ fixed + capacity k cs := by
  apply Nat.add_le_add_left
  rcases scaled k cs xs ok sub with h | h
  · omega
  · have lt := Nat.lt_of_lt_of_le h (Nat.mul_le_mul_left (capacity k cs + 1) limit)
    rw [Nat.mul_comm k] at lt
    exact Nat.le_of_lt_succ (Nat.lt_of_mul_lt_mul_right lt)

private theorem total_map (bound : α → Cost) (xs : List α) :
    total id (xs.map bound) = total bound xs := by
  induction xs with
  | nil => rfl
  | cons x xs ih => simp only [List.map_cons, total, id_eq, ih]

/-- The preflight only needs the operation and byte limits. The record
    limit follows from the catalog, including for every emitted prefix. -/
theorem stream_fits (actual bound : α → Cost) (law : ∀ c, within (actual c) (bound c))
    (cs : List Cost) (xs ys : List α) (fixed : Cost) (k output pool : Nat)
    (ok : valid cs) (sub : (xs ++ ys).map bound ⊆ cs)
    (ops : (add fixed (total bound (xs ++ ys))).ops ≤ k)
    (combined : (add fixed (total bound (xs ++ ys))).bytes +
      (add fixed (total bound (xs ++ ys))).pool ≤ output)
    (constants : (add fixed (total bound (xs ++ ys))).pool ≤ pool) :
    fits (add fixed (total actual xs)) ⟨k, output, fixed.reloc + capacity k cs, pool⟩ := by
  apply prefix_fits actual bound law
  refine ⟨ops, combined, ?_, constants⟩
  rw [← total_map bound]
  apply relocation_bound k fixed.reloc cs _ ok sub
  rw [total_map]
  simp only [add] at ops
  omega

def bytes (output records stride aux stack : Nat) :=
  output + records * stride + aux + stack

/-- The bank reservation stays live until the generated trace is published.
    No per-operation staging array is needed. -/
theorem compile_fits (core limit k fixed output stride aux stack : Nat)
    (l : Layout) (d : Costs) (cs xs : List Cost) (ok : valid cs) (sub : xs ⊆ cs)
    (ops : (total id xs).ops ≤ k) (body pool : Nat) (combined : body + pool ≤ output)
    (reserve : d.workspace = bytes output (fixed + capacity k cs) stride aux stack)
    (budget : peak core (some (l, d)) ≤ limit) :
    core + resident l d + bytes (body + pool) (fixed + (total id xs).reloc) stride aux stack ≤ limit := by
  have records := Nat.mul_le_mul_right stride (relocation_bound k fixed cs xs ok sub ops)
  simp only [peak, reserve, bytes] at budget
  unfold bytes
  omega

theorem immediate (k : Nat) (cs : List Cost) (noFixups : ∀ c ∈ cs, c.reloc = 0) :
    capacity k cs = 0 := by
  induction cs with
  | nil => rfl
  | cons x xs ih =>
    simp only [List.forall_mem_cons] at noFixups
    simp [capacity, noFixups.1, ih noFixups.2]

theorem reference_budget (extra descriptor management aux stack : Nat) :
    peak (simulatorCore + extra) (some (reference,
      ⟨descriptor, management, bytes 1536 0 0 aux stack⟩)) ≤ 32768 ↔
      extra + 72 * descriptor + management + aux + stack ≤ 4753 := by
  rw [simulator_budget]
  simp only [bytes, Nat.zero_mul, Nat.add_zero]
  omega

end Fireball.RamBudget.Jit.Workspace
