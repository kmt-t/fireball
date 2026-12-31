import Fireball.Wasm.Types

namespace Fireball.Tier2

open Fireball.Wasm

namespace RuntimeStack

/-- One fixed array, measured in words or descriptors. Each nested activation
    borrows just the suffix after the deepest suspended activation. -/
def enter (limit used : Nat) : List Nat → Option Nat
  | [] => some used
  | n :: ns => if used + n ≤ limit then enter limit (used + n) ns else none

theorem nested_fits (limit used : Nat) (needs : List Nat) (valid : used ≤ limit) :
    enter limit used needs = some (used + needs.sum) ↔ used + needs.sum ≤ limit := by
  induction needs generalizing used with
  | nil => simp [enter, valid]
  | cons n ns ih =>
    simp only [enter, List.sum_cons, ← Nat.add_assoc]
    split
    · next h => exact ih _ h
    · simp; omega

/-- Writes confined to borrowed indices cannot change a suspended prefix,
    including after a trap. No copy of that prefix is required. -/
theorem suspended_prefix {α : Type} (before : Nat → α) (used limit : Nat)
    (writes : List (Nat × α))
    (inside : ∀ w ∈ writes, used ≤ w.1 ∧ w.1 < limit)
    (i : Nat) (live : i < used) :
    (writes.foldl (fun a w j => if j = w.1 then w.2 else a j) before) i = before i := by
  induction writes generalizing before with
  | nil => rfl
  | cons w ws ih =>
    have ne := Nat.ne_of_lt (Nat.lt_of_lt_of_le live (inside w (by simp)).1)
    rw [List.foldl_cons, ih _ (fun v h => inside v (List.mem_cons_of_mem _ h))]
    simp [ne]

end RuntimeStack

/-- Single entry-point capacity check guarantees every push within `maxWords` stays in range. -/
theorem entry_capacity_check_sound (opBase maxWords opLimit h : Nat)
    (hEntry : opBase + maxWords ≤ opLimit)
    (hHeight : h < maxWords) :
    opBase + h < opLimit := by
  omega

namespace StackScan

/-- T1. Control at the boundary after an instruction. The structured decoder
    supplies the false edge at else and the incoming exits at end. A loop
    back-edge targets its head and is not an incoming exit. -/
inductive Flow where
  | next
  | stop
  | alternate (fromIf : Bool)
  | join (incoming : Bool)

def Flow.advance (live : Bool) : Flow → Bool
  | .next => live
  | .stop => false
  | .alternate fromIf => fromIf
  | .join incoming => live || incoming

abbrev Boundary := Flow × List ValType

def words (ts : List ValType) : Nat := (ts.map valTypeWords).sum

/-- One pass over decoded boundaries, with separate uses for value count and word height. -/
def peak (size : List ValType → Nat) (live : Bool) (seen : Nat) : List Boundary → Nat
  | [] => seen
  | (flow, ts) :: rest =>
    let active := flow.advance live
    peak size active (if active then max seen (size ts) else seen) rest

/-- Only boundaries with a control-flow predecessor impose a capacity obligation. -/
def fits (size : List ValType → Nat) (limit : Nat) (live : Bool) : List Boundary → Prop
  | [] => True
  | (flow, ts) :: rest =>
    (flow.advance live = true → size ts ≤ limit) ∧ fits size limit (flow.advance live) rest

theorem peak_le_iff (size : List ValType → Nat) (limit seen : Nat) (live : Bool)
    (trace : List Boundary) :
    peak size live seen trace ≤ limit ↔ seen ≤ limit ∧ fits size limit live trace := by
  induction trace generalizing live seen with
  | nil => simp [peak, fits]
  | cons b rest ih =>
    obtain ⟨flow, ts⟩ := b
    cases h : flow.advance live <;> simp [peak, fits, h, ih, Nat.max_le, and_assoc]

/-- An arbitrary run of ordinary instructions after a terminator cannot change
    the maximum or prevent a subsequent reachable join. -/
theorem dead_run (size : List ValType → Nat) (seen : Nat) (dead : List (List ValType))
    (rest : List Boundary) :
    peak size false seen (dead.map (fun ts => (Flow.next, ts)) ++ rest) =
      peak size false seen rest := by
  induction dead with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem entry_fits_iff (base limit : Nat) (valid : base ≤ limit) (trace : List Boundary) :
    base + peak words true 0 trace ≤ limit ↔ fits words (limit - base) true trace := by
  have bound := peak_le_iff words (limit - base) 0 true trace
  rw [and_iff_right (Nat.zero_le _)] at bound
  rw [← bound]
  omega

example : peak words true 0 [(.next, [.i32]), (.stop, []), (.next, [.i32, .i64]),
    (.join false, [.i64, .i64]), (.join true, [.i64])] = 2 := by decide

end StackScan

namespace StackOp

open StackScan

/-- TEST-INTP-109. Types are ordered from the frame base to the top. -/
theorem drop_height (live : List ValType) (t : ValType) :
    let sp := words (live ++ [t])
    valTypeWords t ≤ sp ∧ sp - valTypeWords t = words live := by
  simp [words]

theorem select_height (live : List ValType) (t : ValType) :
    let sp := words (live ++ [t, t, .i32])
    let w := valTypeWords t
    2 * w + 1 ≤ sp ∧ sp - 1 - w = words (live ++ [t]) ∧
      sp - 1 - w - w = words live := by
  simp only [words, List.map_append, List.map_cons, List.map_nil, List.sum_append,
    List.sum_cons, List.sum_nil]
  have one : valTypeWords .i32 = 1 := rfl
  omega

/-- The false path copies the second raw value over the first. The
    nonzero path only changes SP. The suffix past SP is unobservable. -/
def selectWords (live a b : List Word32) (cond : Word32) (w : Nat) : List Word32 :=
  (live ++ (if cond = 0 then b.take (if w = 2 then 2 else 1) else a) ++ b ++ [cond]).take (live.length + w)

theorem select_result (live a b : List Word32) (cond : Word32) (t : ValType)
    (ha : a.length = valTypeWords t) (hb : b.length = valTypeWords t) :
    selectWords live a b cond (valTypeWords t) =
      live ++ (if cond = 0 then b else a) := by
  have width : (if valTypeWords t = 2 then 2 else 1) = valTypeWords t := by
    cases t <;> decide
  have short : b.take (valTypeWords t) = b := List.take_of_length_le (Nat.le_of_eq hb)
  unfold selectWords
  rw [width, short, List.append_assoc (live ++ _) b]
  have keep (v : List Word32) (h : v.length = valTypeWords t) :
      (live ++ v ++ (b ++ [cond])).take (live.length + valTypeWords t) = live ++ v := by
    rw [← h, ← List.length_append, List.take_left]
  split
  · exact keep b hb
  · exact keep a ha

end StackOp

namespace StackEffect

/-- Word counts along a single normal path, relative to its entry SP. -/
structure Effect where
  required : Int
  delta : Int
  peak : Int
  deriving DecidableEq

def empty : Effect := ⟨0, 0, 0⟩
def op (p q : Nat) : Effect := ⟨p, (q : Int) - p, max 0 ((q : Int) - p)⟩
def seq (a b : Effect) : Effect :=
  ⟨max a.required (b.required - a.delta), a.delta + b.delta,
   max a.peak (a.delta + b.peak)⟩

def Valid (a : Effect) : Prop :=
  0 ≤ a.required ∧ 0 ≤ a.peak ∧ 0 ≤ a.required + a.delta ∧ a.delta ≤ a.peak

theorem op_valid (p q : Nat) : Valid (op p q) := by
  unfold Valid op
  simp only
  omega

theorem seq_valid {a b : Effect} (ha : Valid a) (hb : Valid b) : Valid (seq a b) := by
  unfold Valid at *
  simp only [seq]
  omega

theorem effect_identity (a : Effect) (h : Valid a) :
    seq empty a = a ∧ seq a empty = a := by
  cases a
  simp [Valid, seq, empty] at *
  omega

theorem effect_assoc (a b c : Effect) :
    seq (seq a b) c = seq a (seq b c) := by
  simp [seq]
  omega

theorem effect_required (a b : Effect) (s : Int) :
    (seq a b).required ≤ s ↔ a.required ≤ s ∧ b.required ≤ s + a.delta := by
  simp [seq]; omega

theorem effect_delta (a b : Effect) (s : Int) :
    s + (seq a b).delta = s + a.delta + b.delta := by
  simp [seq, Int.add_assoc]

theorem effect_peak (a b : Effect) (s m : Int) :
    s + (seq a b).peak ≤ m ↔ s + a.peak ≤ m ∧ s + a.delta + b.peak ≤ m := by
  simp [seq]; omega

def summarize : List (Nat × Nat) → Effect
  | [] => empty
  | (p,q) :: rest => seq (op p q) (summarize rest)

theorem summary_valid (ops : List (Nat × Nat)) : Valid (summarize ops) := by
  induction ops with
  | nil => simp [Valid, summarize, empty]
  | cons pq rest ih => exact seq_valid (op_valid pq.1 pq.2) ih

/-- Independent sequential semantics: pop before push, including the empty path. -/
def safe : List (Nat × Nat) → Int → Int → Prop
  | [], s, m => 0 ≤ s ∧ s ≤ m
  | (p,q) :: rest, s, m => p ≤ s ∧ s ≤ m ∧ safe rest (s - p + q) m

theorem trace_stack_bound (ops : List (Nat × Nat)) (s m : Int) :
    safe ops s m ↔ (summarize ops).required ≤ s ∧ s + (summarize ops).peak ≤ m := by
  induction ops generalizing s with
  | nil => simp [safe, summarize, empty]
  | cons pq rest ih =>
    obtain ⟨p,q⟩ := pq
    rw [safe, summarize, effect_required, effect_peak, ih]
    have hp := (summary_valid rest).2.1
    simp only [op]
    omega

/-- A fused local/local i32 add with a local destination needs no shared
    temporaries. Its entry and exit agree and its peak can only decrease. -/
theorem rpn_effect_preserved :
    let src := summarize [(0,1), (0,1), (2,1), (1,0)]
    src.required = empty.required ∧ src.delta = empty.delta ∧
      src.peak = 2 ∧ empty.peak ≤ src.peak := by decide

/-- A pending terminator acts on exactly the SP left by the trace body. -/
theorem trace_exit_preserved (body term : Effect) (s m : Int) (k : Int → α) :
    ((seq body term).required ≤ s ∧ s + (seq body term).peak ≤ m ↔
      (body.required ≤ s ∧ s + body.peak ≤ m) ∧
      (term.required ≤ s + body.delta ∧ s + body.delta + term.peak ≤ m)) ∧
    k (s + (seq body term).delta) = k (s + body.delta + term.delta) := by
  rw [effect_required, effect_peak, effect_delta]
  exact ⟨by omega, rfl⟩

end StackEffect

end Fireball.Tier2
