/-!
Performance targets for docs/requires/requirement_list.md §4, non-AOT execution.
Use the same workload, observation interval and integral cost unit on both sides
(docs/architecture/sheaf_design.md §3.4, Theorem 10). Charge each cost once, including
boundary work such as yield/resume. Only disjoint additive costs may be joined.

The primitive lower bounds, coverage of the execution path and attainment of
leaf targets are inputs. No WAMR variant or processor timing is assumed.
-/
namespace Fireball.PerformanceBudget

/-- Cost of one component over the whole workload. -/
structure Cost where
  floor : Nat
  extra : Nat

def Cost.total (c : Cost) : Nat := c.floor + c.extra

def Cost.join (a b : Cost) : Cost :=
  ⟨a.floor + b.floor, a.extra + b.extra⟩

theorem total_join (a b : Cost) :
    (a.join b).total = a.total + b.total := by
  simp only [Cost.total, Cost.join]
  omega

/-- Inclusive local target for implementation overhead. -/
def Meets (c : Cost) (cap : Nat) : Prop := c.extra ≤ cap

/-- Apply at each internal node. Unallocated slack may stay at the parent. -/
theorem compose {a b : Cost} {left right parent : Nat}
    (ha : Meets a left) (hb : Meets b right) (split : left + right ≤ parent) :
    Meets (a.join b) parent :=
  Nat.le_trans (Nat.add_le_add ha hb) split

/-- Exclusive root limit. Zero means even zero overhead cannot beat this floor. -/
def limit (fireballFloor wamrFloor : Nat) : Nat := wamrFloor - fireballFloor

theorem fits_iff (f : Cost) (w : Nat) :
    f.extra < limit f.floor w ↔ f.total < w := by
  unfold limit Cost.total
  rw [Nat.lt_sub_iff_add_lt, Nat.add_comm f.extra]

/-- Tight for a comparison based solely on the WAMR lower bound. -/
theorem guaranteed_iff (f : Cost) (w : Nat) :
    (∀ actual : Nat, w ≤ actual → f.total < actual) ↔ f.extra < limit f.floor w := by
  rw [fits_iff]
  exact ⟨fun h => h w (Nat.le_refl _), fun h _ hw => Nat.lt_of_lt_of_le h hw⟩

theorem faster {f : Cost} {cap w actual : Nat}
    (localTarget : Meets f cap) (budget : cap < limit f.floor w)
    (lower : w ≤ actual) : f.total < actual :=
  (guaranteed_iff f w).mpr (Nat.lt_of_le_of_lt localTarget budget) actual lower

/-- Reserve the cost of siblings and one unit for strictness. The feasibility
    check prevents truncated subtraction from granting an infeasible zero cap. -/
theorem remaining_iff (available siblings child : Nat) :
    siblings + child < available ↔
      siblings < available ∧ child ≤ available - siblings - 1 := by
  rw [Nat.add_comm siblings child, ← Nat.lt_sub_iff_add_lt]
  constructor
  · intro h
    have pos := Nat.lt_sub_iff_add_lt.mp (Nat.lt_of_le_of_lt (Nat.zero_le child) h)
    rw [Nat.zero_add] at pos
    exact ⟨pos, Nat.le_sub_one_of_lt h⟩
  · rintro ⟨h, cap⟩
    exact Nat.lt_of_le_pred (Nat.sub_pos_of_lt h) cap

/-- Three ordered primitive prices. Rewrite a cost in terms of cumulative
    counts, so each coefficient multiplies a nonnegative price increment. -/
def weighted (a b c i j k : Nat) : Nat := i*a + j*b + k*c

theorem cumulative {a b c : Nat} (ab : a ≤ b) (bc : b ≤ c) (i j k : Nat) :
    weighted a b c i j k = (i+j+k)*a + (j+k)*(b-a) + k*(c-b) := by
  have l := Nat.mul_le_mul_left (j+k) ab
  have r := Nat.mul_le_mul_left k bc
  simp only [weighted, Nat.mul_sub, Nat.add_mul] at l r ⊢
  omega

/-- If WAMR's floor has at least n additional operations overall and no
    smaller expensive suffix counts, n*a is a conservative overhead limit. -/
theorem ordered_limit {a b c i j k p q r n : Nat}
    (ab : a ≤ b) (bc : b ≤ c)
    (all : i+j+k+n ≤ p+q+r) (mid : j+k ≤ q+r) (high : k ≤ r) :
    n*a ≤ limit (weighted a b c i j k) (weighted a b c p q r) := by
  unfold limit
  rw [cumulative ab bc, cumulative ab bc]
  have t := Nat.mul_le_mul_right a all
  rw [Nat.add_mul (i+j+k)] at t
  have m := Nat.mul_le_mul_right (b-a) mid
  have h := Nat.mul_le_mul_right (c-b) high
  omega

namespace Interpreter

/-- Illustrative allocation only. RPN operand access excludes stack work
    already charged to the outer interpreter. -/
def rpn (decode operands writeback : Cost) : Cost :=
  (decode.join operands).join writeback

def run (dispatch stack expression control : Cost) : Cost :=
  ((dispatch.join stack).join expression).join control

theorem rpn_target {decode operands writeback : Cost} {u : Nat}
    (hd : Meets decode u) (ho : Meets operands (2*u)) (hw : Meets writeback u) :
    Meets (rpn decode operands writeback) (4*u) :=
  compose (compose hd ho (parent := 3*u) (by omega)) hw (by omega)

/-- Six leaf checks suffice for a strict win given at least 12u of room.
    The four parent allocations consume at most 11u. -/
theorem faster_of_leaf_targets {dispatch stack decode operands writeback control : Cost}
    {u w actual : Nat} (positive : 0 < u)
    (hd : Meets dispatch (3*u)) (hs : Meets stack (2*u))
    (hdec : Meets decode u) (hop : Meets operands (2*u)) (hwb : Meets writeback u)
    (hc : Meets control (2*u))
    (room : 12*u ≤ limit (run dispatch stack (rpn decode operands writeback) control).floor w)
    (lower : w ≤ actual) :
    (run dispatch stack (rpn decode operands writeback) control).total < actual := by
  have outer := compose hd hs (parent := 5*u) (by omega)
  have body := compose outer (rpn_target hdec hop hwb) (parent := 9*u) (by omega)
  have margin : 11*u < 12*u := Nat.mul_lt_mul_of_pos_right (by decide) positive
  exact faster (compose body hc (parent := 11*u) (by omega)) (Nat.lt_of_lt_of_le margin room) lower

end Interpreter
end Fireball.PerformanceBudget
