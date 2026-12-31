import Fireball.Budget.Performance.Base

/-!
Projection of experiments/tssim/benchmarks/wasm_insn_bench.ts, rpn_expr_loop_500
(500, 3, 7), result 134750. Evidence for the rows is a trace, not a proof of
the TS/C programs. WAMR f5f57c0, benchmarks/wamr_wasm/build.sh switch builds.
Compare a loaded call through return. Project only the repeating body. Charge
all other Fireball work (including the tail and seven yields) to extra.
The WAMR lower bound can omit nonnegative work outside the projection.

One read/write is one logical i32 operand access to locals, operand stack or
frame, including fast constant slots. Immediate bytes, IP/SP, branch metadata
and instruction fetch are excluded. A binary operation reads twice and writes
once, except when one operand is immediate. Count dispatch separately.
Per-event prices must give additive lower bounds under the selected mapping.
Logical accesses need not become machine loads/stores. Zero prices are allowed.
-/
namespace Fireball.PerformanceBudget.RpnLoop

structure Counts where
  outer : Nat
  inner : Nat
  reads : Nat
  writes : Nat
  deriving DecidableEq

def count (rows : List Counts) : Counts :=
  rows.foldl (fun x y => ⟨x.outer + y.outer, x.inner + y.inner,
    x.reads + y.reads, x.writes + y.writes⟩) ⟨0, 0, 0, 0⟩

def outer (reads writes : Nat) : Counts := ⟨1, 0, reads, writes⟩
def inner (reads writes : Nat) : Counts := ⟨0, 1, reads, writes⟩

/-- interpreter.ts stepFast and wasm/rpn_annotations.ts RPN_HANDLERS.
    The outer loop marker runs again on a taken backedge. Hex codes include
    the continuation bit. The RPN entry itself does no operand access. -/
def fireball : Counts := count [
  outer 0 0, outer 0 0,                 -- loop, inline RPN entry
  inner 2 1, inner 2 1,                 -- 21 mul LL→T, 72 add TL→L
  inner 2 1, inner 1 1, inner 2 1, inner 1 1, -- 25 add LL→T, 33 push L, 05 sub, 75 set
  inner 1 1,                            -- 71 add LI→L
  inner 1 1, inner 0 1, inner 2 1, inner 1 1, -- 33 push L, 34 push I, 05 sub, 3f tee
  outer 1 0]                            -- br_if

/-- wasm_interp_classic.c EXT_OP_*_LOCAL_FAST and DEF_OP_NUMERIC.
    PUSH_I32 of a constant writes the stack. tee reads without popping. -/
def classic : Counts :=
  let localCopy := outer 1 1
  let binary := outer 2 1
  let literal := outer 0 1
  count [
    localCopy, localCopy, binary, localCopy, binary, localCopy,
    localCopy, localCopy, binary, localCopy, binary, localCopy,
    localCopy, literal, binary, localCopy,
    localCopy, literal, binary, localCopy, outer 1 0]

/-- wasm_loader.c folds gets, sets and constants into frame offsets.
    wasm_interp_fast.c DEF_OP_NUMERIC, EXT_OP_TEE_LOCAL_FAST, BR_IF. -/
def fast : Counts :=
  let binary := outer 2 1
  count [binary, binary, binary, binary, binary, binary, outer 1 1, outer 1 0]

theorem per_round :
    fireball = ⟨3,11,16,11⟩ ∧ classic = ⟨21,0,25,20⟩ ∧ fast = ⟨8,0,14,7⟩ := by
  decide

/-- Same integral unit throughout. Common arithmetic (one multiply, three
    adds, two subtracts) and branch work is optional and counted once. -/
structure Prices where
  dispatch : Nat
  rpn : Nat
  read : Nat
  write : Nat
  common : Nat

def floor500 (p : Prices) (c : Counts) : Nat :=
  500 * (c.outer*p.dispatch + c.inner*p.rpn + c.reads*p.read +
    c.writes*p.write + p.common)

/-- Exact strict test for a proposed whole-call overhead cap. -/
def fits (p : Prices) (reference : Counts) (cap : Nat) : Prop :=
  cap < limit (floor500 p fireball) (floor500 p reference)

theorem classic_iff (p : Prices) (cap : Nat) :
    fits p classic cap ↔
      cap + 5500*p.rpn < 9000*p.dispatch + 4500*p.read + 4500*p.write := by
  unfold fits limit
  rw [Nat.lt_sub_iff_add_lt, per_round.1, per_round.2.1]
  simp only [floor500]
  constructor <;> intro h <;> omega

theorem fast_iff (p : Prices) (cap : Nat) :
    fits p fast cap ↔
      cap + 5500*p.rpn + 1000*p.read + 2000*p.write < 2500*p.dispatch := by
  unfold fits limit
  rw [Nat.lt_sub_iff_add_lt, per_round.1, per_round.2.2]
  simp only [floor500]
  constructor <;> intro h <;> omega

/-- Inclusive target for a single inner dispatch, after reserving all other
    work. A zero quotient is usable only if the feasibility check passes. -/
theorem rpn_target_iff (p : Prices) (cap : Nat) :
    let reserved := cap + 1000*p.read + 2000*p.write
    let available := 2500*p.dispatch
    fits p fast cap ↔ reserved < available ∧
      p.rpn ≤ (available - reserved - 1) / 5500 := by
  dsimp only
  rw [fast_iff, Nat.le_div_iff_mul_le (by decide : 0 < 5500),
    Nat.mul_comm p.rpn, ← remaining_iff]
  constructor <;> intro h <;> omega

theorem fast_implies_classic {p : Prices} {cap : Nat} (h : fits p fast cap) :
    fits p classic cap := by
  rw [fast_iff] at h
  rw [classic_iff]
  omega

/-- Even zero extra cannot certify a win over fast at equal dispatch prices. -/
theorem no_equal_price_budget (p : Prices) (h : p.dispatch ≤ p.rpn) :
    ¬ fits p fast 0 := by
  rw [fast_iff]
  omega

/-- Substitute the cap obtained from compose at the root. A single fast
    budget suffices for both comparisons if both projections are valid. -/
theorem faster_both {p : Prices} {root : Cost} {cap classicTime fastTime : Nat}
    (accounting : root.floor = floor500 p fireball)
    (target : Meets root cap) (budget : fits p fast cap)
    (hc : floor500 p classic ≤ classicTime) (hf : floor500 p fast ≤ fastTime) :
    root.total < classicTime ∧ root.total < fastTime := by
  constructor
  · exact faster target (by rw [accounting]; exact fast_implies_classic budget) hc
  · exact faster target (by rw [accounting]; exact budget) hf

end Fireball.PerformanceBudget.RpnLoop
