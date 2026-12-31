namespace Fireball.Tier3

namespace GuestProfiler

-- One mixed-radix encoding for a function and for the two ends of a call edge.
def pack (stride high low : Nat) : Nat := high * stride + low

def unpack (stride key : Nat) : Nat × Nat := (key / stride, key % stride)

theorem round_trip (stride high low : Nat) (valid : low < stride) :
    unpack stride (pack stride high low) = (high, low) := by
  have pos : 0 < stride := by omega
  unfold unpack pack
  rw [Nat.add_comm (high * stride), Nat.mul_comm high, Nat.add_mul_div_left _ _ pos,
      Nat.add_mul_mod_self_left, Nat.div_eq_of_lt valid, Nat.mod_eq_of_lt valid, Nat.zero_add]

theorem unique (stride m i n j : Nat) (hi : i < stride) (hj : j < stride)
    (same : pack stride m i = pack stride n j) : m = n ∧ i = j := by
  have h := congrArg (unpack stride) same
  rw [round_trip _ _ _ hi, round_trip _ _ _ hj] at h
  exact Prod.mk.inj h

theorem bounded (count stride high low : Nat) (h : high < count) (l : low < stride) :
    pack stride high low < count * stride := by
  have bound := Nat.mul_le_mul_right stride (Nat.succ_le_of_lt h)
  rw [Nat.succ_mul] at bound
  unfold pack
  omega

theorem function_u16 (modules functions m i : Nat) (config : modules * functions ≤ 65536)
    (slot : m < modules) (index : i < functions) :
    pack functions m i < 65536 :=
  Nat.lt_of_lt_of_le (bounded modules functions m i slot index) config

theorem edge_u32 (parent child : Nat) (hp : parent < 65536) (hc : child < 65536) :
    pack 65536 parent child < 4294967296 ∧
    unpack 65536 (pack 65536 parent child) = (parent, child) :=
  ⟨bounded 65536 65536 parent child hp hc, round_trip _ _ _ hc⟩

-- A successful exit commits one function and at most one incoming edge.
-- A mismatch counts one unmatched exit regardless of discarded stack depth.
abbrev Call := Fin 65536 × Nat

-- The log records only the low 32 bits of the clock. Times in the host
-- summary are unbounded naturals, including across repeated clock wraps.
def period : Nat := 4294967296

def elapsed (start finish : Nat) : Nat :=
  (finish % period + period - start % period) % period

structure Frame where
  call : Call
  start : Nat
  children : Nat

inductive Record where
  | enter (call : Call) (tick : Nat)
  | leave (call : Call) (tick : Nat)

inductive Update where
  | completed (id : Fin 65536) (parent : Option (Fin 65536)) (ticks own : Nat)
  | unmatched
  | skip

def functionKey : Update → Option (Fin 65536)
  | .completed id _ _ _ => some id
  | _ => none

def edgeKey : Update → Option Nat
  | .completed child (some parent) _ _ => some (pack 65536 parent.val child.val)
  | _ => none

def credit : List Frame → Nat → List Frame
  | [], _ => []
  | p :: ps, ticks => { p with children := p.children + ticks } :: ps

def step (diff : Nat → Nat → Nat) (stack : List Frame) : Record → List Frame × Update
  | .enter call tick => (⟨call, tick, 0⟩ :: stack, .skip)
  | .leave call tick =>
    match stack with
    | [] => ([], .unmatched)
    | f :: rest =>
      let ticks := diff f.start tick
      if f.call = call ∧ f.children ≤ ticks then
        (credit rest ticks, .completed call.1 (rest.head?.map fun p => p.call.1)
          ticks (ticks - f.children))
      else ([], .unmatched)

-- The trace represents committed effects, not an extra runtime buffer.
def scan (diff : Nat → Nat → Nat) (stack : List Frame) : List Record → List Update
  | [] => []
  | r :: rs =>
    let (next, update) := step diff stack r
    update :: scan diff next rs

section
variable (diff : Nat → Nat → Nat)

theorem one_update_per_record (stack : List Frame) (rs : List Record) :
    (scan diff stack rs).length = rs.length := by
  induction rs generalizing stack with
  | nil => rfl
  | cons r rs ih => simp [scan, ih]

theorem accepted_time (f : Frame) (rest : List Frame) (call : Call) (tick : Nat)
    (id : Fin 65536) (parent : Option (Fin 65536)) (ticks own : Nat)
    (ok : (step diff (f :: rest) (.leave call tick)).2 = .completed id parent ticks own) :
    own + f.children = ticks ∧ own ≤ ticks := by
  simp only [step] at ok
  split at ok
  · simp at ok
    omega
  · contradiction

theorem mismatch_resets (stack : List Frame) (call : Call) (tick : Nat) (rs : List Record)
    (bad : stack.head?.map Frame.call ≠ some call) :
    scan diff stack (.leave call tick :: rs) = .unmatched :: scan diff [] rs := by
  cases stack <;> simp_all [scan, step]

theorem time_resets (f : Frame) (rest : List Frame) (tick : Nat) (rs : List Record)
    (bad : diff f.start tick < f.children) :
    scan diff (f :: rest) (.leave f.call tick :: rs) = .unmatched :: scan diff [] rs := by
  simp [scan, step, Nat.not_le.mpr bad]

theorem no_cross_edge (stack : List Frame) (badExit next : Call) (t a b : Nat) (rs : List Record)
    (bad : (step diff stack (.leave badExit t)) = ([], .unmatched)) :
    scan diff stack (.leave badExit t :: .enter next a :: .leave next b :: rs) =
      .unmatched :: .skip :: .completed next.1 none (diff a b) (diff a b) :: scan diff [] rs := by
  rw [scan, bad]
  simp [scan, step, credit]

theorem keep_completed_child (parent child : Frame) (badExit : Call) (outer : List Frame)
    (t u : Nat) (rs : List Record) (ok : child.children ≤ diff child.start t)
    (bad : parent.call ≠ badExit ∨ diff parent.start u < parent.children + diff child.start t) :
    scan diff (child :: parent :: outer) (.leave child.call t :: .leave badExit u :: rs) =
      .completed child.call.1 (some parent.call.1) (diff child.start t)
        (diff child.start t - child.children) :: .unmatched :: scan diff [] rs := by
  rcases bad with h | h
  · simp [scan, step, ok, credit, h]
  · simp [scan, step, ok, credit, Nat.not_le.mpr h]

end

-- The key list projects a FlatMap: one slot per distinct key from the
-- processed prefix. This also covers repeated calls and incomplete logs.
theorem slots_used {α : Type} (key : Update → Option α) (processed : List Update)
    (keys : List α) (distinct : keys.Nodup) (seen : keys ⊆ processed.filterMap key) :
    keys.length ≤ processed.length :=
  Nat.le_trans (distinct.length_le_of_subset seen) (List.length_filterMap_le key processed)

theorem function_slots (processed : List Update) (keys : List (Fin 65536))
    (distinct : keys.Nodup) (seen : keys ⊆ processed.filterMap functionKey) :
    keys.length ≤ min processed.length 65536 := by
  have ids : keys ⊆ List.finRange 65536 := fun _ _ => List.mem_finRange _
  exact Nat.le_min.mpr ⟨slots_used functionKey processed keys distinct seen,
    by simpa only [List.length_finRange] using distinct.length_le_of_subset ids⟩

-- Before each new insertion there is strictly positive room. Existing keys
-- can still be updated when every ID is already represented.
theorem function_insert_fits (processed rest : List Update) (ticks own : Nat) (id : Fin 65536) (parent : Option (Fin 65536))
    (keys : List (Fin 65536)) (distinct : keys.Nodup)
    (seen : keys ⊆ processed.filterMap functionKey) (fresh : id ∉ keys) :
    keys.length < min (processed ++ .completed id parent ticks own :: rest).length 65536 := by
  have ids : id :: keys ⊆ List.finRange 65536 := fun _ _ => List.mem_finRange _
  have cap := (List.nodup_cons.mpr ⟨fresh, distinct⟩).length_le_of_subset ids
  have count := slots_used functionKey processed keys distinct seen
  simp only [List.length_append, List.length_cons, List.length_finRange] at *
  omega

theorem edge_insert_fits (processed rest : List Update) (ticks own : Nat) (parent child : Fin 65536)
    (keys : List Nat) (distinct : keys.Nodup) (seen : keys ⊆ processed.filterMap edgeKey) :
    keys.length < (processed ++ .completed child (some parent) ticks own :: rest).length := by
  have count := slots_used edgeKey processed keys distinct seen
  simp only [List.length_append, List.length_cons]
  omega

theorem elapsed_exact (start duration : Nat) (short : duration < period) :
    elapsed start (start + duration) = duration := by
  unfold elapsed period
  unfold period at short
  omega

theorem one_turn_ambiguous (start : Nat) :
    elapsed start (start + period) = elapsed start start := by
  unfold elapsed period
  omega

structure Span where
  start : Nat
  duration : Nat
  children : List Nat

def Span.valid (s : Span) : Prop :=
  s.duration < period ∧ s.children.sum ≤ s.duration

-- Only the elapsed clock difference wraps. Valid spans pass the exit check.
def measure (s : Span) : Nat × Nat :=
  let ticks := elapsed s.start (s.start + s.duration)
  (ticks, ticks - s.children.sum)

theorem measure_exact (s : Span) (h : s.valid) :
    measure s = (s.duration, s.duration - s.children.sum) := by
  simp [measure, elapsed_exact _ _ h.1]

theorem valid_exit (s : Span) (h : s.valid) (call : Call) (rest : List Frame) :
    step elapsed (⟨call, s.start, s.children.sum⟩ :: rest) (.leave call (s.start + s.duration)) =
      (credit rest s.duration, .completed call.1 (rest.head?.map fun p => p.call.1)
        (measure s).1 (measure s).2) := by
  simp [step, measure_exact s h, elapsed_exact _ _ h.1, h.2]

def addSpan (total : Nat × Nat) (s : Span) : Nat × Nat :=
  (total.1 + (measure s).1, total.2 + (measure s).2)

theorem totals_exact (spans : List Span) (valid : ∀ s ∈ spans, s.valid)
    (initial : Nat × Nat) :
    spans.foldl addSpan initial =
      (initial.1 + (spans.map Span.duration).sum,
       initial.2 + (spans.map fun s => s.duration - s.children.sum).sum) := by
  induction spans generalizing initial with
  | nil => simp
  | cons s ss ih =>
    have head := measure_exact s (valid s (by simp))
    have tail : ∀ x ∈ ss, x.valid := fun x hx => valid x (List.mem_cons_of_mem _ hx)
    rw [List.foldl_cons, ih tail]
    simp [addSpan, head, Nat.add_assoc]

namespace Reference

-- The reference tree supplies the actual duration, not a difference of
-- truncated clock readings. Children and siblings are in execution order.
inductive Calls where
  | empty
  | node (call : Call) (start duration : Nat) (children rest : Calls)

def durations : Calls → List Nat
  | .empty => []
  | .node _ _ d _ rest => d :: durations rest

def sound : Calls → Prop
  | .empty => True
  | .node _ t d children rest =>
    Span.valid ⟨t,d,durations children⟩ ∧ sound children ∧ sound rest

def records : Calls → List Record
  | .empty => []
  | .node c t d children rest =>
    .enter c t :: (records children ++ .leave c (t+d) :: records rest)

def spans (id : Fin 65536) : Calls → List Span
  | .empty => []
  | .node c t d children rest =>
    spans id children ++
      (if c.1 = id then [⟨t,d,durations children⟩] else []) ++ spans id rest

def samples (id : Fin 65536) : List Update → List (Nat × Nat) :=
  List.filterMap fun
    | .completed k _ ticks own => if k = id then some (ticks, own) else none
    | _ => none

private theorem scanSuffix (id : Fin 65536) (cs : Calls) (ok : sound cs)
    (stack : List Frame) (tail : List Record) :
    samples id (scan elapsed stack (records cs ++ tail)) =
      (spans id cs).map measure ++
        samples id (scan elapsed (credit stack (durations cs).sum) tail) := by
  induction cs generalizing stack tail with
  | empty => cases stack <;> simp [records, spans, durations, credit]
  | node c t d children rest left right =>
    obtain ⟨valid, hc, hr⟩ := ok
    have exit := valid_exit ⟨t,d,durations children⟩ valid c stack
    simp only at exit
    simp only [records, List.cons_append, List.append_assoc]
    change samples id (scan elapsed (⟨c,t,0⟩ :: stack)
      (records children ++ (.leave c (t+d) :: (records rest ++ tail)))) = _
    rw [left hc]
    simp only [credit, Nat.zero_add]
    rw [scan, exit]
    have next := right hr (credit stack d) tail
    have combine : credit (credit stack d) (durations rest).sum =
        credit stack (d + (durations rest).sum) := by
      cases stack <;> simp [credit, Nat.add_assoc]
    rw [combine] at next
    unfold samples at *
    by_cases eq : c.1 = id <;>
      simp [spans, durations, eq, next, List.append_assoc] <;> rfl

private theorem validSpans (id : Fin 65536) (cs : Calls) (ok : sound cs) :
    ∀ s ∈ spans id cs, s.valid := by
  induction cs with
  | empty => simp [spans]
  | node c t d children rest left right =>
    obtain ⟨valid, hc, hr⟩ := ok
    specialize left hc
    specialize right hr
    by_cases h : c.1 = id <;> simp [spans, h] <;> grind

end Reference

open Reference in
/-- For a complete call forest, scanning the emitted records from an empty stack
agrees with direct per-function counts and sums. Each duration must fit within
one clock turn, but the accumulated times are unbounded. -/
theorem profileTotals (id : Fin 65536) (cs : Calls) (ok : sound cs) :
    let seen := samples id (scan elapsed [] (records cs))
    let ref := spans id cs
    seen.length = ref.length ∧
    seen.foldl (fun acc v => (acc.1 + v.1, acc.2 + v.2)) (0,0) =
      ((ref.map Span.duration).sum, (ref.map fun s => s.duration - s.children.sum).sum) := by
  have h := scanSuffix id cs ok [] []
  simp [scan, show samples id [] = [] from rfl] at h
  dsimp only
  rw [h, List.length_map, List.foldl_map]
  refine ⟨rfl, ?_⟩
  change (spans id cs).foldl addSpan (0,0) = _
  simpa using totals_exact (spans id cs) (validSpans id cs ok) (0,0)

end GuestProfiler

end Fireball.Tier3
