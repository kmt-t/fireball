import Fireball.Tier1.Execution
import Fireball.Tier2

/-
  Fireball.Tier3: Mathlib-independent Lean 4 formal invariants for Tier 3
  JIT 3-bank code cache, per-block promotion, Oldest execute-only chaining,
  abstract W^X exclusion, and cooperative backedge yield contract.

  Corresponds to:
    docs/components/tier2_runtime/jit_abi.md
    docs/components/tier3_plugins/jit_compiler.md
    docs/components/tier3_plugins/jit_runtime.md
    docs/components/tier3_plugins/guest_profiler.md
    docs/components/tier3_plugins/debugger.md
-/
namespace Fireball.Tier3

namespace TraceAnalysis
open Fireball.Tier2.StackEffect

theorem join_paths (xs ys : List (Nat × Nat)) :
    summarize (xs ++ ys) = seq (summarize xs) (summarize ys) := by
  induction xs with
  | nil => exact (effect_identity _ (summary_valid ys)).1.symm
  | cons pq xs ih =>
    obtain ⟨p,q⟩ := pq
    simp only [List.cons_append, summarize, ih, effect_assoc]

/-- A local fusion obligation suffices under any prefix and suffix.
    This concerns stack bounds only; value and trap semantics are separate. -/
theorem lower_in_context (prior src fused suffix : Effect)
    (r : fused.required = src.required) (d : fused.delta = src.delta)
    (h : fused.peak ≤ src.peak) :
    let a := seq prior (seq src suffix)
    let b := seq prior (seq fused suffix)
    a.required = b.required ∧ a.delta = b.delta ∧ b.peak ≤ a.peak := by
  simp only [Fireball.Tier2.StackEffect.seq, r, d]
  refine ⟨True.intro, True.intro, ?_⟩
  omega

/-- The basic-block policy leaves the entry prefix untouched. At a pending
    exit the live suffix has exactly delta words within the reserved frame. -/
theorem pending_words (ops : List (Nat × Nat)) (entry limit : Int)
    (valid : safe ops entry limit) (preserved : (summarize ops).required = 0) :
    0 ≤ (summarize ops).delta ∧ entry + (summarize ops).delta ≤ limit := by
  have bounds := (trace_stack_bound ops entry limit).mp valid
  have wf := summary_valid ops
  unfold Valid at wf
  omega

end TraceAnalysis

namespace TraceResources

/-- Peak stack height is governed separately by TraceAnalysis. These four
    resources are additive over the selected lowering, including both arms. -/
structure Cost where
  ops : Nat
  bytes : Nat
  reloc : Nat
  pool : Nat
  deriving DecidableEq

def zero : Cost := ⟨0, 0, 0, 0⟩

def add (x y : Cost) : Cost :=
  ⟨x.ops + y.ops, x.bytes + y.bytes, x.reloc + y.reloc, x.pool + y.pool⟩

def within (x y : Cost) : Prop :=
  x.ops ≤ y.ops ∧ x.bytes ≤ y.bytes ∧ x.reloc ≤ y.reloc ∧ x.pool ≤ y.pool

def total (cost : α → Cost) : List α → Cost
  | [] => zero
  | op :: rest => add (cost op) (total cost rest)

theorem regroup (cost : α → Cost) (xs ys : List α) :
    total cost (xs ++ ys) = add (total cost xs) (total cost ys) := by
  induction xs with
  | nil => simp [total, add, zero]
  | cons x xs ih => simp [total, ih, add, Nat.add_assoc]

theorem add_mono {a b c d : Cost} (ab : within a b) (cd : within c d) :
    within (add a c) (add b d) := by
  unfold within at *
  simp only [add]
  omega

/-- A backend must establish its own per-variant bound, including implicit
    operations, patch lengths and auxiliary records. -/
theorem sum_bound (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (ops : List α) : within (total actual ops) (total bound ops) := by
  induction ops with
  | nil => simp [within, total, zero]
  | cons x xs ih => exact add_mono (law x) ih

structure Limits where
  ops : Nat
  combined : Nat
  reloc : Nat
  pool : Nat

def fits (c : Cost) (l : Limits) : Prop :=
  c.ops ≤ l.ops ∧ c.bytes + c.pool ≤ l.combined ∧ c.reloc ≤ l.reloc ∧ c.pool ≤ l.pool

/-- Non-negative costs let us reserve fixed overhead before the first
    operation. Every accepted prefix fits, including the final one. -/
theorem prefix_fits (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (fixed : Cost) (xs ys : List α) (l : Limits)
    (accepted : fits (add fixed (total bound (xs ++ ys))) l) :
    fits (add fixed (total actual xs)) l := by
  rw [regroup] at accepted
  have h := sum_bound actual bound law xs
  unfold within at h
  simp only [fits, add] at accepted ⊢
  omega

/-- Check remaining space before adding in a bounded accumulator. -/
theorem remaining (used inc cap : Nat) (ok : used ≤ cap) :
    inc ≤ cap - used ↔ used + inc ≤ cap := by omega

/-- Envelope, boundary metadata and padding are disjoint from the body and pool. -/
def placement (c : Cost) (header boundary padding : Nat) : Nat :=
  header + c.bytes + c.pool + boundary + padding

theorem placement_bound (actual bound : α → Cost) (law : ∀ op, within (actual op) (bound op))
    (fixed : Cost) (xs : List α) (header boundary padding cap : Nat)
    (ok : placement (add fixed (total bound xs)) header boundary padding ≤ cap) :
    placement (add fixed (total actual xs)) header boundary padding ≤ cap := by
  have h := sum_bound actual bound law xs
  unfold within at h
  simp only [placement, add] at ok ⊢
  omega

/-- Native admission uses a common bound over the configured slot domain. -/
theorem all_slots_fit {s : Nat} (actual : Fin s → α → Cost) (bound : α → Cost)
    (law : ∀ slot op, within (actual slot op) (bound op))
    (fixed : Cost) (xs : List α) (header boundary padding cap : Nat)
    (ok : placement (add fixed (total bound xs)) header boundary padding ≤ cap)
    (slot : Fin s) :
    placement (add fixed (total (actual slot) xs)) header boundary padding ≤ cap :=
  placement_bound (actual slot) bound (law slot) fixed xs header boundary padding cap ok

/-- Nonnegative signed immediates, including packed Runtime API records. -/
def signedWidth (x : Nat) :=
  if x < 64 then 1 else if x < 8192 then 2 else if x < 1048576 then 3 else
  if x < 134217728 then 4 else 5

theorem packed_slot (slot record : Nat) (hs : slot < 32768) (hr : record < 256) :
    let x := 256 * slot + record
    x / 256 = slot ∧ x % 256 = record ∧ signedWidth x ≤ 4 := by
  simp only [signedWidth]
  repeat' first | omega | split

def lengthWidth (x : Nat) :=
  if x < 128 then 1 else if x < 16384 then 2 else
  if x < 2097152 then 3 else if x < 268435456 then 4 else 5

private theorem signed_mono {x y : Nat} (h : x ≤ y) : signedWidth x ≤ signedWidth y := by
  unfold signedWidth
  repeat' first | omega | split

private theorem length_mono {x y : Nat} (h : x ≤ y) : lengthWidth x ≤ lengthWidth y := by
  unfold lengthWidth
  repeat' first | omega | split

def packedBytes (slot : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 => packedBytes slot n + signedWidth (256 * slot + n)

def slotBytes (slot records exits : Nat) :=
  (records + exits) * signedWidth slot + packedBytes slot records

def sectionBytes (fn : Nat) :=
  let payload := 1 + lengthWidth fn + fn
  1 + lengthWidth payload + payload

private theorem slot_mono {x y : Nat} (h : x ≤ y) (records exits : Nat) :
    slotBytes x records exits ≤ slotBytes y records exits := by
  apply Nat.add_le_add (Nat.mul_le_mul_left _ (signed_mono h))
  induction records with
  | zero => exact Nat.le_refl _
  | succ n ih =>
    simp only [packedBytes]
    exact Nat.add_le_add ih (signed_mono (by omega))

/-- The outer bytes include the API pool and exclude the entire code section.
    The fixed function bytes exclude only slot-dependent immediates. -/
def wasmPlacement (outer fixed records exits slot : Nat) :=
  outer + sectionBytes (fixed + slotBytes slot records exits)

theorem wasm_max_slot {s : Nat} (slot : Fin s) (outer fixed records exits : Nat) :
    wasmPlacement outer fixed records exits slot.val ≤
      wasmPlacement outer fixed records exits (s - 1) := by
  have f := Nat.add_le_add_left (slot_mono (x := slot.val) (y := s - 1)
    (by omega) records exits) fixed
  have p := Nat.add_le_add (Nat.add_le_add_left (length_mono f) 1) f
  exact Nat.add_le_add_left (Nat.add_le_add (Nat.add_le_add_left (length_mono p) 1) p) outer

theorem wasm_admission {s : Nat} (positive : 0 < s) (outer fixed records exits cap : Nat) :
    wasmPlacement outer fixed records exits (s - 1) ≤ cap ↔
      ∀ slot : Fin s, wasmPlacement outer fixed records exits slot.val ≤ cap := by
  exact ⟨fun ok slot => Nat.le_trans (wasm_max_slot slot ..) ok,
    fun all => all ⟨s - 1, by omega⟩⟩

end TraceResources


namespace DebugControl

-- TEST-DBG-27. A task owns only the invocation it suspended. A direct
-- invocation may coexist with a task registered for an earlier invocation.
inductive Actor where
  | guest
  | debugger
  deriving DecidableEq

def owner (entry : Nat) (task : Option Nat) : Actor :=
  if task = some entry then .guest else .debugger

inductive Mode where
  | stopped
  | single
  | running

-- One dispatch opportunity at an instruction boundary. The instruction
-- semantics (including the next PC) are independent of the scheduler.
variable {σ : Type} (instruction : σ → σ) (entry : Nat) (task : Option Nat)

-- A grant carries the mode to retain after executing one instruction.
def grant (mode : Mode) (actor : Actor) : Option Mode :=
  if actor = owner entry task then
    match mode with
    | .stopped => none
    | .single => some .stopped
    | .running => some .running
  else none

def dispatch (s : Mode × σ) (actor : Actor) : Mode × σ :=
  match grant entry task s.1 actor with
  | none => s
  | some next => (next, instruction s.2)

-- This also covers instructions that leave the observable state unchanged.
theorem exclusive (mode : Mode) (a b : Actor)
    (ha : grant entry task mode a ≠ none)
    (hb : grant entry task mode b ≠ none) : a = b := by
  have owns (x : Actor) (h : grant entry task mode x ≠ none) :
      x = owner entry task := by
    by_cases same : x = owner entry task
    · exact same
    · exact False.elim (h (by simp [grant, same]))
  exact (owns a ha).trans (owns b hb).symm

theorem stopped_preserved (x : σ) (turns : List Actor) :
    turns.foldl (dispatch instruction entry task) (.stopped, x) = (.stopped, x) := by
  induction turns with
  | nil => rfl
  | cons a _ ih =>
    have idle : dispatch instruction entry task (.stopped, x) a = (.stopped, x) := by
      simp [dispatch, grant]
    rw [List.foldl_cons, idle, ih]

-- No fairness premise. Before the first owner turn no instruction runs.
-- Afterwards even an arbitrary number of owner turns cannot run a second one.
theorem single_step (x : σ) (turns : List Actor) :
    turns.foldl (dispatch instruction entry task) (.single, x) =
      if owner entry task ∈ turns then (.stopped, instruction x) else (.single, x) := by
  induction turns with
  | nil => simp
  | cons a rest ih =>
    rw [List.foldl_cons]
    by_cases h : a = owner entry task
    · subst a
      rw [show dispatch instruction entry task (.single, x) (owner entry task) =
            (.stopped, instruction x) by simp [dispatch, grant], stopped_preserved]
      simp
    · rw [show dispatch instruction entry task (.single, x) a = (.single, x) by simp [dispatch, grant, h], ih]
      simp [Ne.symm h]

theorem task_continue (x : σ) :
    [Actor.debugger, .guest, .debugger].foldl
      (dispatch instruction entry (some entry)) (.running, x) = (.running, instruction x) := by
  simp [dispatch, grant, owner]

-- TEST-DBG-34. The register view and the stop event follow the same module
-- links, even when several callers share a numeric PC or a function index.
open Fireball.Tier2.GuestCall

def registerFrame : Chain → Frame
  | .active leaf _ => leaf
  | .imported child _ _ => registerFrame child

theorem registers_at_resume (chain : Chain) (why : Stop) :
    registerFrame chain = (suspend why chain).leaf := by
  induction chain with
  | active => rfl
  | imported _ _ _ ih => exact ih

-- The proposed words are the result of validating the entire packet.
def writeRegisters (pc : Nat) (operands locals : List Nat) : Chain → Chain
  | .active leaf rest => .active { leaf with pc, operands, locals } rest
  | .imported child caller rest => .imported (writeRegisters pc operands locals child) caller rest

theorem register_write_preserves_callers (chain : Chain) (why : Stop)
    (pc : Nat) (operands locals : List Nat) :
    let saved := suspend why chain
    suspend why (writeRegisters pc operands locals chain) =
      { saved with leaf := { saved.leaf with pc, operands, locals } } := by
  induction chain with
  | active => rfl
  | imported _ _ _ ih => simp [writeRegisters, suspend, ih]

-- TEST-DBG-33. The rest of a packet may write registers or grant execution.
-- Neither effect nor PC resolution runs on rejection.
def pcRequest (yielded : Bool) (pc : σ → Nat) (relocate : σ → Nat → σ)
    (commit : σ → σ) (s : σ) (address : Option Nat) : Bool × σ :=
  match address with
  | none => (true, commit s)
  | some target =>
    if target = pc s then (true, commit s)
    else if yielded then (false, s)
    else (true, commit (relocate s target))

theorem yielded_pc_atomic (pc : σ → Nat) (relocate : σ → Nat → σ)
    (commit : σ → σ) (s : σ) (target : Nat) (different : target ≠ pc s) :
    pcRequest true pc relocate commit s (some target) = (false, s) ∧
    pcRequest true pc relocate commit s (some (pc s)) = (true, commit s) ∧
    pcRequest true pc relocate commit s none = (true, commit s) ∧
    pcRequest false pc relocate commit s (some target) = (true, commit (relocate s target)) := by
  simp [pcRequest, different]

-- TEST-DBG-29. A resumed host call can return without visiting an instruction.
-- At the next instruction boundary, decide whether to stop and consume the skip.
def checkBreakpoint (active : Nat) (skip : Option Nat) (hit : Bool) : Bool × Option Nat :=
  if skip = some active then (false, none) else (hit, none)

-- TEST-DBG-31. Only the root context runs the breakpoint hook. If a child
-- resumes first, the next root instruction is the caller's return site.
def resumeSkip (entry : Nat) (hasChild : Bool) : Option Nat :=
  if hasChild then none else some entry

theorem resume_at_root (hasChild hit : Bool) :
    checkBreakpoint entry (resumeSkip entry hasChild) hit = (hasChild && hit, none) := by
  cases hasChild <;> simp [resumeSkip, checkBreakpoint]

theorem stale_skip (previous : Nat) (different : previous ≠ entry) (hit : Bool) :
    checkBreakpoint entry (some previous) hit = (hit, none) := by
  simp [checkBreakpoint, different]

theorem skip_once (firstHit nextHit : Bool) :
    let first := checkBreakpoint entry (some entry) firstHit
    first.1 = false ∧ checkBreakpoint entry first.2 nextHit = (nextHit, none) := by
  simp [checkBreakpoint]

end DebugControl

namespace DebugRequest

-- TEST-DBG-26. The assembler has separated the frames. A malformed hex
-- suffix gives none. Byte framing and hex conversion are exercised in TS.
structure Frame where
  payload : List UInt8
  received : Option Nat

def checksum (bytes : List UInt8) (acc : Nat) : Nat :=
  bytes.foldl (fun sum byte => (sum + byte.toNat) % 256) acc

theorem checksum_spec (bytes : List UInt8) (acc : Nat) (small : acc < 256) :
    checksum bytes acc = (acc + (bytes.map UInt8.toNat).sum) % 256 := by
  induction bytes generalizing acc with
  | nil => simp [checksum, Nat.mod_eq_of_lt small]
  | cons b tail ih =>
    change checksum tail ((acc + b.toNat) % 256) = _
    rw [ih _ (Nat.mod_lt _ (by decide))]
    simp [Nat.mod_add_mod, Nat.add_assoc]

variable {σ : Type} (execute : List UInt8 → σ → σ)

-- A poll consumes at most one complete frame. The Bool denotes ACK.
def poll (s : σ) : List Frame → Option Bool × σ × List Frame
  | [] => (none, s, [])
  | f :: rest =>
    if f.received = some (checksum f.payload 0) then
      (some true, execute f.payload s, rest)
    else (some false, s, rest)

theorem acceptance (s : σ) (f : Frame) (rest : List Frame) :
    poll execute s (f :: rest) =
      if f.received = some ((f.payload.map UInt8.toNat).sum % 256) then
        (some true, execute f.payload s, rest)
      else (some false, s, rest) := by
  simp [poll, checksum_spec _ 0 (by decide)]

theorem rejected_then_valid (s : σ) (bad good : Frame) (rest : List Frame)
    (reject : bad.received ≠ some ((bad.payload.map UInt8.toNat).sum % 256))
    (accept : good.received = some ((good.payload.map UInt8.toNat).sum % 256)) :
    let first := poll execute s (bad :: good :: rest)
    first = (some false, s, good :: rest) ∧
      poll execute first.2.1 first.2.2 = (some true, execute good.payload s, rest) := by
  simp [acceptance, reject, accept]

end DebugRequest

namespace DebugReply

-- TEST-DBG-30. After the guest returns, the debugger owns the remaining
-- bytes of the ACK and exit frame. A transport may accept zero bytes.
structure Tx where
  sent : List UInt8
  pending : List UInt8

def write (tx : Tx) (capacity : Nat) : Tx :=
  ⟨tx.sent ++ tx.pending.take capacity, tx.pending.drop capacity⟩

-- TEST-DBG-32. Queue the reply before calling the transport. An exception
-- (none) acknowledges no bytes, including the newly queued ones.
def queueWrite (tx : Tx) (data : List UInt8) (accepted : Option Nat) : Tx :=
  let queued := { tx with pending := tx.pending ++ data }
  match accepted with
  | none => queued
  | some n => write queued n

def taskDone (terminated : Bool) (tx : Tx) : Bool :=
  terminated && tx.pending.isEmpty

theorem preserve_reply (tx : Tx) (turns : List Nat) :
    let final := turns.foldl write tx
    final.sent ++ final.pending = tx.sent ++ tx.pending ∧
      final.pending = tx.pending.drop turns.sum := by
  induction turns generalizing tx with
  | nil => simp
  | cons n rest ih =>
    obtain ⟨bytes, suffix⟩ := ih (write tx n)
    simp only [List.foldl_cons]
    constructor
    · rw [bytes]
      simp [write, List.append_assoc]
    · rw [suffix]
      simp [write, List.drop_drop]

-- The empty list of retries also covers an immediate handoff to close.
theorem retry_after_exception (tx : Tx) (data : List UInt8) (retries : List Nat) :
    let final := retries.foldl write (queueWrite tx data none)
    final.sent ++ final.pending = tx.sent ++ (tx.pending ++ data) ∧
      final.pending = (tx.pending ++ data).drop retries.sum := by
  exact preserve_reply { tx with pending := tx.pending ++ data } retries

-- No assumption of eventual progress. Only the accepted prefix may be
-- discarded, and the task can finish exactly when the entire reply fits.
theorem done_iff_drained (tx : Tx) (turns : List Nat) (terminated : Bool) :
    taskDone terminated (turns.foldl write tx) = true ↔
      terminated = true ∧ tx.pending.length ≤ turns.sum := by
  simp only [taskDone, Bool.and_eq_true, List.isEmpty_iff, (preserve_reply tx turns).2,
    ← List.length_eq_zero_iff, List.length_drop, Nat.sub_eq_zero_iff_le]

end DebugReply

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

open Fireball.Tier2.RuntimeObservability in
def fanout (hz : Nat) (clock : Nat → Nat) (reads : Nat) (source : Option Nat)
    (est jit clockEstimated : Bool) : Time × Nat × Nat :=
  let (tick, next) := stamp clock reads source
  let estimated := est || (source.isNone && clockEstimated)
  (encode (hz + 1) (some tick) estimated jit, tick % period, next)

open Fireball.Tier2.RuntimeObservability in
theorem fanout_time (hz : Nat) (clock : Nat → Nat) (reads : Nat) (source : Option Nat)
    (est jit clockEstimated : Bool) :
    let (ring, profile, next) := fanout hz clock reads source est jit clockEstimated
    profile = ring.tick % period ∧
    ring.tick = source.getD (clock reads) % (period * period) ∧
    ring.valid = true ∧ ring.jit = jit ∧
    ring.estimated = (if source.isSome then est else est || clockEstimated) ∧
    next = reads + (if source.isSome then 0 else 1) := by
  have width : (2:Nat)^64 = period * period := by decide
  cases source <;> simp [fanout, stamp, supplied_time, width, Nat.mod_mod_of_dvd _ (Nat.dvd_mul_right period period)]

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

end GuestProfiler

/-! ### 1. Per-block JIT reference field (jit_abi.md) -/
namespace BlockRef

def fits (slots threshold d : Nat) : Prop :=
  0 < threshold ∧ slots + threshold ≤ d

inductive State (slots threshold : Nat) where
  | resident (slot : Fin slots)
  | counting (remainingMinusOne : Fin threshold)
  | disabled

variable {s t d : Nat}

def encode (d : Nat) : State s t → Nat
  | .resident slot => slot.val
  | .counting n => s + n.val
  | .disabled => d

theorem fits_field (h : fits s t d) (x : State s t) : encode d x < d + 2 := by
  unfold fits at h
  cases x <;> simp [encode] <;> omega

open Fireball.Tier2.Continuation in
theorem dispatch (h : fits s t d) (x : State s t) :
    select ⟨s, d⟩ (.head (encode d x)) =
      match x with
      | .resident slot => Action.trace slot.val
      | .counting _ => Action.observe
      | .disabled => Action.interpret := by
  simp only [select]
  unfold fits at h
  cases x with
  | resident slot =>
    have active : ¬ slot.val ≥ d := by omega
    simp [encode, active, slot.isLt]
  | counting n =>
    have active : ¬ s + n.val ≥ d := by omega
    have noSlot : ¬ s + n.val < s := by omega
    simp [encode, active, noSlot]
  | disabled => simp [encode]

theorem distinct (h : fits s t d) (x y : State s t) (eq : encode d x = encode d y) : x = y := by
  unfold fits at h
  cases x <;> cases y <;> simp [encode, Fin.ext_iff] at eq ⊢ <;> omega

def initial (slots threshold : Nat) := slots + threshold - 1

theorem representable (positive : 0 < t) :
    initial s t < d ↔ fits s t d := by unfold initial fits; omega

/-- The compiler returns a resident slot or fails synchronously. -/
def publish (d : Nat) (result : Option (Fin s)) : Nat :=
  match result with
  | some slot => slot.val
  | none => d

def visit (d : Nat) (result : Option (Fin s)) (ref : Nat) : Nat :=
  if ref < s ∨ d ≤ ref then ref else if ref = s then publish d result else ref - 1

def visits (d : Nat) (result : Option (Fin s)) (start : Nat) : Nat → Nat
  | 0 => start
  | n + 1 => visit d result (visits d result start n)

variable (result : Option (Fin s))

theorem before_threshold (h : fits s t d) (n : Nat) (lt : n < t) :
    visits d result (initial s t) n = s + t - 1 - n := by
  unfold fits at h
  induction n with
  | zero => simp [visits, initial]
  | succ n ih =>
    rw [visits, ih (by omega)]
    unfold visit
    split <;> first | omega | split <;> omega

theorem at_threshold (h : fits s t d) : visits d result (initial s t) t = publish d result := by
  have pos := h.1
  have cap := h.2
  obtain ⟨n, rfl⟩ := Nat.exists_eq_succ_of_ne_zero (Nat.ne_of_gt pos)
  rw [visits, before_threshold result h n (by omega)]
  unfold visit
  split <;> first | omega | split <;> omega

open Fireball.Tier2.Continuation in
theorem threshold_dispatch (h : fits s t d) :
    select ⟨s, d⟩ (.head (visits d result (initial s t) t)) =
      match result with
      | some slot => Action.trace slot.val
      | none => Action.interpret := by
  rw [at_threshold result h]
  cases result with
  | some slot => exact dispatch h (.resident slot)
  | none => exact dispatch h .disabled

theorem failure_stays_disabled : visit d result d = d := by simp [visit]
theorem resident_stable (slot : Fin s) : visit d result slot.val = slot.val := by
  simp [visit, slot.isLt]

theorem no_retry (next : Option (Fin s)) :
    visit d next (publish d result) = publish d result := by
  cases result with
  | some slot => exact resident_stable next slot
  | none => exact failure_stays_disabled next

/-- Capacity is checked once at the threshold. Even a later visit with a
    different slot available cannot promote a rejected block. -/
theorem placement_rejected (h : fits s t d) (slot : Fin s) (bound cap : Nat)
    (reject : cap < bound) (next : Option (Fin s)) :
    let decision := if bound ≤ cap then some slot else none
    let ref := visits d decision (initial s t) t
    ref = d ∧ visit d next ref = d := by
  simp [Nat.not_le.mpr reject, at_threshold _ h, publish, failure_stays_disabled]

/-- Only the selected BasicBlock is written, including on eviction. -/
def write (refs : Nat → Nat) (block value i : Nat) :=
  if i = block then value else refs i

theorem independent (refs : Nat → Nat) (block other value : Nat) (ne : other ≠ block) :
    write refs block value other = refs other := by simp [write, ne]

end BlockRef

/-! ### 2. 3-bank cache roles, Oldest execute-only, and dangling-chain elimination -/

namespace Inbound

abbrev Key (half : Nat) := Fin half × Bool

variable {half : Nat}

def pack (k : Key half) : Fin (2 * half) :=
  ⟨k.1.val + (if k.2 then half else 0), by split <;> omega⟩

def unpack (b : Fin (2 * half)) : Key half :=
  (⟨if b.val < half then b.val else b.val - half, by split <;> omega⟩, decide (half ≤ b.val))

theorem roundtrip (k : Key half) : unpack (pack k) = k := by
  rcases k with ⟨s, a⟩
  cases a <;> apply Prod.ext <;> simp [pack, unpack, Fin.ext_iff, s.isLt] <;> omega

/-- Number of bytes to encode a cardinality, subject to the u16 ceiling. -/
def width (states : Nat) := if states ≤ 256 then 1 else 2
def capacity (states : Nat) := if width states = 1 then 256 else 65536

theorem minimal (n : Nat) (h : n ≤ 65536) :
    n ≤ capacity n ∧ (width n = 2 ↔ 256 < n) := by
  unfold capacity width
  split <;> simp <;> omega

def bytes (banks slots limit : Nat) :=
  banks * (width (limit + 1) + limit * width (2 * slots))

/-- The occupied prefix models one destination bank, shared by both exits. -/
def register (limit : Nat) (xs : List (Key half)) (k : Key half) : Option (List (Key half)) :=
  if k ∈ xs then some xs
  else if xs.length < limit then some (xs ++ [k]) else none

theorem register_valid {limit : Nat} {xs ys : List (Key half)} {k : Key half}
    (small : limit < 65536) (bounded : xs.length ≤ limit) (unique : xs.Nodup)
    (ok : register limit xs k = some ys) :
    ys.Nodup ∧ ys.length ≤ limit ∧ ys.length < capacity (limit + 1) ∧ k ∈ ys := by
  have room := (minimal (limit + 1) (by omega)).1
  unfold register at ok
  split at ok
  · cases ok
    exact ⟨unique, bounded, by omega, by assumption⟩
  · rename_i fresh
    split at ok
    · cases ok
      simp [List.nodup_append, unique, fresh] <;> grind
    · contradiction

theorem full_rejects {limit : Nat} {xs : List (Key half)} {k : Key half}
    (full : xs.length = limit) (fresh : k ∉ xs) :
    register limit xs k = none := by simp [register, fresh, full]

/-- Removing a non-final key fills its hole with the last key. The remaining
    keys are a permutation of the prefix with just the removed key deleted. -/
theorem swap_delete (left mid : List (Key half)) (last : Key half) :
    (left ++ last :: mid).Perm (left ++ mid ++ [last]) := by
  rw [List.append_assoc]
  exact List.Perm.append_left left (List.perm_append_comm (l₁ := [last]) (l₂ := mid))

/-- At retirement the destination bank is cleared wholesale. In other banks
    only exits whose source was retired are removed. Order is immaterial. -/
def retire (dead dst : Nat) (owner : Fin half → Nat) (xs : List (Key half)) : List (Key half) :=
  if dst = dead then [] else xs.filter (fun k => owner k.1 != dead)

theorem retire_exact (dead dst : Nat) (owner : Fin half → Nat) (xs : List (Key half)) (k : Key half) :
    k ∈ retire dead dst owner xs ↔ k ∈ xs ∧ owner k.1 ≠ dead ∧ dst ≠ dead := by
  by_cases h : dst = dead <;> simp [retire, h]

/-- Forward links and the reverse table agree even when both endpoints retire. -/
def surviving (dead : Nat) (owner : Fin half → Nat) (target : Key half → Option Nat)
    (k : Key half) : Option Nat :=
  if owner k.1 = dead ∨ target k = some dead then none else target k

theorem retire_consistent (dead dst : Nat) (owner : Fin half → Nat)
    (target : Key half → Option Nat) (xs : List (Key half))
    (consistent : ∀ k, k ∈ xs ↔ target k = some dst) (k : Key half) :
    k ∈ retire dead dst owner xs ↔ surviving dead owner target k = some dst := by
  rw [retire_exact, consistent]
  unfold surviving
  split <;> grind

end Inbound

inductive BankRole where
  | active | warm | oldest
deriving DecidableEq, Repr

structure TraceEntry where
  slotId     : Nat
  role       : BankRole
  targetSlot : Option Nat
deriving DecidableEq, Repr

/-- New chain link is forbidden when destination resides in `oldest` (`{JIT_OldestExecuteOnly}`). -/
def canLinkTarget (dstRole : BankRole) : Bool :=
  dstRole != .oldest

theorem new_chains_never_target_oldest (dstRole : BankRole)
    (h : canLinkTarget dstRole = true) : dstRole ≠ .oldest := by
  intro hOld
  simp [canLinkTarget, hOld] at h

/-- Eviction filter drops `oldest` entries and unlinks every inbound edge targeting a dropped slot. -/
def rotateRole : BankRole → BankRole
  | .active => .warm
  | .warm   => .oldest
  | .oldest => .active

def survivingSlots (entries : List TraceEntry) : List Nat :=
  (entries.filter (fun e => e.role != .oldest)).map (·.slotId)

def unlinkAndRotate (entries : List TraceEntry) : List TraceEntry :=
  let keptIds := survivingSlots entries
  (entries.filter (fun e => e.role != .oldest)).map fun e =>
    let tgt := match e.targetSlot with
      | some t => if t ∈ keptIds then some t else none
      | none   => none
    { e with role := rotateRole e.role, targetSlot := tgt }

/-- After rotation & eviction, no surviving trace holds a dangling chain link. -/
theorem no_dangling_chain_after_rotate (entries : List TraceEntry) :
    ∀ e ∈ unlinkAndRotate entries, ∀ t,
      e.targetSlot = some t → t ∈ (unlinkAndRotate entries).map (·.slotId) := by
  intro e he t hTgt
  unfold unlinkAndRotate at he ⊢
  simp only [List.mem_map] at he ⊢
  rcases he with ⟨orig, hOrigMem, rfl⟩
  cases hOT : orig.targetSlot with
  | none => simp [hOT] at hTgt
  | some target =>
      simp only [hOT] at hTgt
      split at hTgt
      · case isTrue hIn =>
        cases hTgt
        unfold survivingSlots at hIn
        simp only [List.mem_map] at hIn
        rcases hIn with ⟨dst, hDstMem, rfl⟩
        exact ⟨_, ⟨dst, hDstMem, rfl⟩, rfl⟩
      · case isFalse => cases hTgt

namespace BankCapacity

/-- Logical output of the three cursors. Pairs retain the slot identity even
    for equal PCs. No materialized output list is required at runtime. -/
abbrev Item := Nat × Nat
def byPc (x y : Item) := decide (x.1 ≤ y.1)
def visitOrder (a w o : List Item) := List.merge (List.merge a w byPc) o byPc

theorem visit_order (a w o : List Item) (ha : a.Pairwise (fun x y => byPc x y = true))
    (hw : w.Pairwise (fun x y => byPc x y = true)) (ho : o.Pairwise (fun x y => byPc x y = true)) :
    (visitOrder a w o).Pairwise (fun x y => byPc x y = true) ∧
    (visitOrder a w o).Perm (a ++ w ++ o) ∧
    (visitOrder a w o).length = a.length + w.length + o.length := by
  have trans : ∀ x y z, byPc x y → byPc y z → byPc x z := by
    simp only [byPc, decide_eq_true_eq]
    exact fun _ _ _ => Nat.le_trans
  have total : ∀ x y, (byPc x y || byPc y x) = true := by
    simp [byPc, Nat.le_total]
  unfold visitOrder
  refine ⟨List.pairwise_merge trans total _ _ (List.pairwise_merge trans total _ _ ha hw) ho,
    (List.merge_perm_append byPc).trans (List.Perm.append_right o (List.merge_perm_append byPc)), ?_⟩
  simp

structure Usage where
  bytes : Nat
  count : Nat

def valid (b : Usage) (size slots : Nat) : Prop :=
  b.bytes ≤ size ∧ b.count ≤ slots

/-- The returned usage is for Active after optional rotation into an empty bank. -/
def place (b : Usage) (size slots n : Nat) : Option Usage :=
  if n > size then none
  else if b.count < slots ∧ n ≤ size - b.bytes then some ⟨b.bytes + n, b.count + 1⟩
  else some ⟨n, 1⟩

theorem place_valid (b : Usage) (size slots n : Nat) (ok : valid b size slots)
    (positive : 0 < slots) :
    (n > size ∧ place b size slots n = none) ∨
    ∃ next, place b size slots n = some next ∧ valid next size slots := by
  unfold place
  split
  · exact Or.inl ⟨by assumption, rfl⟩
  · right
    unfold valid at ok
    split <;> refine ⟨_, rfl, ?_⟩ <;> simp only [valid] <;> omega

theorem totals (banks : List Usage) (size slots : Nat)
    (ok : ∀ b ∈ banks, valid b size slots) :
    (banks.map Usage.bytes).sum ≤ banks.length * size ∧
    (banks.map Usage.count).sum ≤ banks.length * slots := by
  induction banks with
  | nil => simp
  | cons b bs ih =>
    have head := ok b (by simp)
    have tail := ih (fun x hx => ok x (by simp [hx]))
    unfold valid at head
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    omega

/-- A saturated table guarantees rotation and an Oldest victim for the preview. -/
theorem saturated (active warm oldest : Usage) (size slots : Nat)
    (ha : valid active size slots) (hw : valid warm size slots)
    (ho : valid oldest size slots) (positive : 0 < slots)
    (full : active.count + warm.count + oldest.count = 3 * slots) :
    active.count = slots ∧ warm.count = slots ∧ oldest.count = slots ∧ 0 < oldest.count := by
  unfold valid at ha hw ho
  omega

end BankCapacity

/-- Local descriptor array of one bank, before the rotation policy is applied. -/
structure DescriptorPool where
  cap     : Nat
  entries : List TraceEntry
  inv     : entries.length ≤ cap

def DescriptorPool.insert (p : DescriptorPool) (e : TraceEntry) : Option (Nat × DescriptorPool) :=
  if h : p.entries.length + 1 ≤ p.cap then
    let idx := p.entries.length
    let next : List TraceEntry := p.entries ++ [{ e with slotId := idx }]
    have hLen : next.length ≤ p.cap := by
      simp [next, List.length_append]
      exact h
    some (idx, { p with entries := next, inv := hLen })
  else
    none

/-- Every slot index assigned by `DescriptorPool.insert` is strictly inside the new pool and cap. -/
theorem descriptor_insert_slot_in_bounds (p p' : DescriptorPool) (e : TraceEntry) (slot : Nat)
    (h : p.insert e = some (slot, p')) :
    slot < p'.entries.length ∧ p'.entries.length ≤ p.cap := by
  unfold DescriptorPool.insert at h
  split at h
  · case isTrue hFit =>
    cases h
    simp [List.length_append]
    exact hFit
  · case isFalse => cases h

/-- A full descriptor pool rejects insertion instead of overflowing. -/
theorem descriptor_insert_full_rejects (p : DescriptorPool) (e : TraceEntry)
    (hFull : p.entries.length = p.cap) :
    p.insert e = none := by
  unfold DescriptorPool.insert
  have : ¬(p.entries.length + 1 ≤ p.cap) := by omega
  simp [this]

/-! ### 3. Bit-flag W^X permission state machine (physical MPU/PTE: TBD) -/

structure PagePerm where
  writable   : Bool
  executable : Bool
deriving DecidableEq, Repr

def wxInvariant (p : PagePerm) : Prop :=
  ¬(p.writable = true ∧ p.executable = true)

inductive PermOp where
  | beginWrite
  | sealExecute
  | lockPage
deriving DecidableEq, Repr

def applyPermOp : PermOp → PagePerm → PagePerm
  | .beginWrite, _  => { writable := true, executable := false }
  | .sealExecute, _ => { writable := false, executable := true }
  | .lockPage, _    => { writable := false, executable := false }

def canPatch (p : PagePerm) : Bool := p.writable && !p.executable
def canExecute (p : PagePerm) : Bool := p.executable && !p.writable

/-- Every permission transition restores and preserves `¬(W ∧ X)`, even from `(W=true, X=true)`. -/
theorem wxInvariant_preserved_by_op (op : PermOp) (p : PagePerm) :
    wxInvariant (applyPermOp op p) := by
  cases op <;> simp [applyPermOp, wxInvariant]

/-- Patching and execution guards are mutually exclusive for every possible bit-flag state. -/
theorem canPatch_excludes_canExecute (p : PagePerm) :
    ¬(canPatch p = true ∧ canExecute p = true) := by
  cases p with
  | mk w x => cases w <;> cases x <;> decide

theorem beginWrite_disables_execute (p : PagePerm) :
    canExecute (applyPermOp .beginWrite p) = false := rfl

theorem sealExecute_disables_write (p : PagePerm) :
    canPatch (applyPermOp .sealExecute p) = false := rfl

/-! ### 4. Cooperative backedge yield contract (`{JIT_BackedgeYield}`) -/

structure BackedgeState where
  count     : Nat
  threshold : Nat
  yielded   : Bool

def stepBackedge (s : BackedgeState) (taken : Bool) : BackedgeState :=
  if !taken then s
  else if s.count + 1 ≥ s.threshold then { s with count := 0, yielded := true }
  else { s with count := s.count + 1, yielded := false }

/-- TEST-CFG-18. The interpreter and JIT share this counter. -/
def BackedgeState.valid (s : BackedgeState) : Prop :=
  s.count < s.threshold ∧ s.threshold ≤ 0xffffffff

theorem backedge_initial (t : Nat) (configured : 0 < t ∧ t ≤ 0xffffffff) :
    BackedgeState.valid ⟨0, t, false⟩ := configured

theorem backedge_step_valid (s : BackedgeState) (taken : Bool) (h : s.valid) :
    (stepBackedge s taken).valid ∧ (stepBackedge s taken).threshold = s.threshold := by
  rcases h with ⟨lt, bound⟩
  cases taken
  · exact ⟨⟨lt, bound⟩, rfl⟩
  · by_cases hit : s.count + 1 ≥ s.threshold
    · simp [stepBackedge, hit, BackedgeState.valid, bound, Nat.zero_lt_of_lt lt]
    · simp [stepBackedge, hit, BackedgeState.valid, bound, Nat.lt_of_not_ge hit]

/-- Even the intermediate sum before the yield/reset fits, including T = UINT32_MAX. -/
theorem backedge_increment (s : BackedgeState) (h : s.valid) :
    s.count + 1 ≤ 0xffffffff ∧
    ((stepBackedge s true).yielded = true ↔ s.count + 1 = s.threshold) := by
  rcases h with ⟨lt, bound⟩
  constructor
  · omega
  · by_cases hit : s.count + 1 ≥ s.threshold
    · simp [stepBackedge, show s.count + 1 = s.threshold by omega]
    · simp [stepBackedge, hit, show s.count + 1 ≠ s.threshold by omega]

theorem untaken_branch_does_not_count_as_backedge (s : BackedgeState) :
    stepBackedge s false = s := by
  simp [stepBackedge]

theorem loop_threshold_reaches_yield (s : BackedgeState)
    (h : s.count + 1 ≥ s.threshold) :
    (stepBackedge s true).yielded = true ∧ (stepBackedge s true).count = 0 := by
  simp [stepBackedge, h]

/- TEST-INTP-99. One taken edge owns the restored cursor until dispatch.
   Only the backedge suspension is modeled here. A poll without execution
   budget cannot consume it. Cache references can change while suspended. -/
namespace Backedge

open Fireball.Tier2.Branch

structure Landing where
  edge : BackedgeState
  target : Cursor

def arrive (s : BackedgeState) (target : Cursor) (ref : Nat) :
    Landing × List (Cursor × Nat) :=
  let next := stepBackedge s true
  (⟨next, target⟩, if next.yielded then [] else [(target, ref)])

def resume (s : Landing) : List (Option Nat) → Landing × List (Cursor × Nat)
  | [] => (s, [])
  | none :: rest => resume s rest
  | some ref :: rest =>
    if s.edge.yielded then
      let (last, events) := resume { s with edge.yielded := false } rest
      (last, (s.target, ref) :: events)
    else resume s rest

theorem no_replay (s : Landing) (ready : s.edge.yielded = false)
    (polls : List (Option Nat)) : resume s polls = (s, []) := by
  induction polls with
  | nil => rfl
  | cons poll _ ih => cases poll <;> simp [resume, ready, ih]

theorem resume_once (s : BackedgeState) (target : Cursor) (old current waits : Nat)
    (later : List (Option Nat)) (hit : s.count + 1 ≥ s.threshold) :
    let (stopped, events) := arrive s target old
    let pending := List.replicate waits (none : Option Nat)
    events = [] ∧ stopped = ⟨⟨0, s.threshold, true⟩, target⟩ ∧
    resume stopped pending = (stopped, []) ∧
    resume stopped (pending ++ some current :: later) =
      (⟨⟨0, s.threshold, false⟩, target⟩, [(target, current)]) := by
  induction waits with
  | zero =>
    simp [arrive, stepBackedge, hit, resume,
      no_replay ⟨⟨0, s.threshold, false⟩, target⟩ rfl later]
  | succ _ ih => simpa only [List.replicate_succ, List.cons_append, resume] using ih

-- Any number of debugger PC writes between arrival and dispatch leaves the
-- original block, PC, annotation offset and operands for the first real turn.
theorem resume_after_pc_writes (s : BackedgeState) (target : Cursor) (old current waits : Nat)
    (later : List (Option Nat)) (hit : s.count + 1 ≥ s.threshold)
    (relocate : Landing → Nat → Landing) (writes : List Nat) :
    let stopped := (arrive s target old).1
    let after := writes.foldl (fun l addr =>
      (DebugControl.pcRequest l.edge.yielded (fun x => x.target.pc) relocate id l (some addr)).2) stopped
    resume after (List.replicate waits none ++ some current :: later) =
      (⟨⟨0, s.threshold, false⟩, target⟩, [(target, current)]) := by
  have pending : (arrive s target old).1.edge.yielded = true := by
    simp [arrive, stepBackedge, hit]
  induction writes with
  | nil => exact (resume_once s target old current waits later hit).2.2.2
  | cons addr rest ih =>
    simp only [List.foldl_cons, pending, DebugControl.pcRequest, id_eq]
    split <;> exact ih

example : resume (arrive ⟨0, 1, false⟩ ⟨0, 5, 0, [42]⟩ 255).1 [none, some 0, some 1] =
    (⟨⟨0, 1, false⟩, ⟨0, 5, 0, [42]⟩⟩, [(⟨0, 5, 0, [42]⟩, 0)]) :=
  (resume_once ⟨0, 1, false⟩ ⟨0, 5, 0, [42]⟩ 255 0 1 [some 1] (by decide)).2.2.2

end Backedge

namespace TraceExit

open Fireball.Tier2.Branch Fireball.Tier2.Continuation

inductive Exit where
  | head (block : Nat)
  | opcode (block pc rel : Nat)

/-- Conditional exits have two heads. An opcode cannot be a chain target. -/
inductive Routes where
  | single (exit : Exit)
  | branch (fallthrough taken : Nat)

def choose (taken : Bool) : Routes → Exit
  | .single e => e
  | .branch a b => .head (if taken then b else a)

structure Entry where
  cursor : Cursor
  action : Action
  backedges : Nat

/-- Logical interpreter coordinates, not the native constant-pool pointer. -/
def unlinked (blocks : Nat → Block) (refs : Nat → Nat) (cfg : Selection)
    (words : List Nat) (count : Nat) : Exit → Entry
  | .opcode b pc rel => ⟨⟨b, pc, rel, words⟩, select cfg .opcode, count⟩
  | .head b =>
    let target := blocks b
    let next : Cursor := ⟨b, target.headPc, target.entryRel, words⟩
    ⟨next, select cfg (traceExit false target next (refs b)), count⟩

/-- Direct dispatch uses the source block of the resident target trace. -/
def linked (blocks : Nat → Block) (owner : Nat → Nat) (slot : Nat)
    (words : List Nat) (count : Nat) : Entry :=
  let b := owner slot
  ⟨⟨b, (blocks b).headPc, (blocks b).entryRel, words⟩, .trace slot, count⟩

/-- The link is live, points to the selected head, and has no outstanding
    spill. Both paths consume the same already-accounted edge. -/
theorem linked_unlinked (blocks : Nat → Block) (refs : Nat → Nat) (owner : Nat → Nat)
    (cfg : Selection) (slot : Fin cfg.slots) (routes : Routes) (taken : Bool)
    (words : List Nat) (count : Nat) (cap : cfg.slots ≤ cfg.disabled)
    (target : choose taken routes = .head (owner slot.val))
    (live : refs (owner slot.val) = slot.val) :
    linked blocks owner slot.val words count =
      unlinked blocks refs cfg words count (choose taken routes) := by
  have active : slot.val < cfg.disabled := by omega
  rw [target]
  simp [linked, unlinked, traceExit, select, live,
    Nat.not_le.mpr active, slot.isLt]

theorem opcode_once (blocks : Nat → Block) (refs : Nat → Nat) (cfg : Selection) (b pc rel count : Nat)
    (prefixWords spill : List Nat) (taken : Bool) :
    unlinked blocks refs cfg (prefixWords ++ spill) count
        (choose taken (.single (.opcode b pc rel))) =
      ⟨⟨b, pc, rel, prefixWords ++ spill⟩, .interpret, count⟩ := rfl

end TraceExit

/- TEST-JITR-138. One path starts when the JIT handler calls a trace and
   ends when that call returns. Resumption starts a new path. -/
namespace TraceHits

inductive Exit where
  | normal | yielded | trapped

inductive Path where
  | stop (reason : Exit)
  | iterate (rest : Path)
  | chain (next : Path)

/-- The wrapper increments on entry, including tail calls. An internal
    loop branch stays inside the body and skips the wrapper. -/
def run (hits : Nat) : Path → Nat
  | .stop _ => hits
  | .iterate rest => run hits rest
  | .chain next => run (hits + 1) next

def links : Path → Nat
  | .stop _ => 0
  | .iterate rest => links rest
  | .chain next => links next + 1

theorem run_exact (p : Path) (hits : Nat) : run hits p = hits + links p := by
  induction p generalizing hits with
  | stop => rfl
  | iterate _ ih => exact ih hits
  | chain _ ih => simp only [run, links, ih]; omega

/-- Accumulate (traceHits, chainHits) for instrumented JIT handler calls. -/
def collect : List Path → Nat × Nat
  | [] => (0, 0)
  | p :: rest =>
    let hops := run 1 p
    let (traces, chains) := collect rest
    (traces + hops, chains + (hops - 1))

theorem entries_exact (paths : List Path) :
    let chains := (paths.map links).sum
    collect paths = (paths.length + chains, chains) := by
  induction paths with
  | nil => rfl
  | cons p rest ih =>
    simp only [collect, run_exact, ih, List.map_cons, List.sum_cons, List.length_cons]
    congr 1 <;> omega

example : collect [.chain (.iterate (.stop .yielded)), .stop .normal] = (3, 1) :=
  entries_exact [.chain (.iterate (.stop .yielded)), .stop .normal]

/-- TEST-INTP-101. Visiting the same successor via the block entry
    preserves total entries and removes exactly one direct link, even
    when that successor yields or traps. -/
theorem unlinked_successor (next : Path) (later : List Path) :
    let linked := collect (.chain next :: later)
    let unlinked := collect (.stop .normal :: next :: later)
    linked = (unlinked.1, unlinked.2 + 1) := by
  simp only [entries_exact, List.map_cons, List.sum_cons, List.length_cons, links]
  congr 1 <;> omega

/-- TEST-JITR-158. A batch starts with one handler entry. Every direct
    successor has previously been published and entered synchronously.
    Coverage is attached to the trace generation, not its reusable slot. -/
structure Batch where
  path : Path
  root : Bool
  targets : List Bool
  instructions : Nat

/-- Newest first. Retiring a slot does not erase measurement history.
    Rejecting a candidate or compiling without entering it adds no batch. -/
inductive History : List Batch → Prop
  | empty : History []
  | enter {b : Batch} {past : List Batch} (prev : History past)
      (length : b.targets.length = links b.path)
      (published : ∀ t ∈ b.targets, ∃ prior ∈ past, prior.root = t) :
      History (b :: past)

def covered (b : Batch) : Prop := b.root = true ∧ ∀ t ∈ b.targets, t = true

/-- It suffices to inspect the first handler entry of each new trace.
    A direct successor cannot introduce the first missing counter. -/
theorem coverage {xs : List Batch} (valid : History xs) :
    (∀ b ∈ xs, b.root = true) ↔ ∀ b ∈ xs, covered b := by
  induction valid with
  | empty => simp
  | @enter b past _ _ published ih =>
    simp only [List.forall_mem_cons]
    constructor
    · rintro ⟨root, rest⟩
      refine ⟨⟨root, ?_⟩, ih.mp rest⟩
      intro t ht
      obtain ⟨prior, mem, rfl⟩ := published t ht
      exact rest prior mem
    · exact fun h => ⟨h.1.1, ih.mpr h.2⟩

/-- Counters for a fully instrumented path. Instruction deltas are inputs
    from the emitter; the model proves aggregation, not opcode lowering. -/
def measured : List Batch → Option ((Nat × Nat) × Nat)
  | [] => some ((0, 0), 0)
  | b :: past => do
    let ((traces, chains), ops) ← measured past
    if b.root then
      let hops := run 1 b.path
      some ((traces + hops, chains + (hops - 1)), ops + b.instructions)
    else none

theorem aggregate (xs : List Batch) :
    (∀ b ∈ xs, b.root = true) ∧
      measured xs = some (collect (xs.map Batch.path), (xs.map Batch.instructions).sum) ∨
    (¬ ∀ b ∈ xs, b.root = true) ∧ measured xs = none := by
  induction xs with
  | nil => simp [measured, collect]
  | cons b past ih =>
    rcases ih with ⟨ok, eq⟩ | ⟨bad, eq⟩
    · cases h : b.root <;> simp [measured, eq, h, collect, Nat.add_comm]
      exact ok
    · simp [measured, eq, bad]

theorem report_exact {xs : List Batch} (valid : History xs) :
    let chains := ((xs.map Batch.path).map links).sum
    (measured xs = some ((xs.length + chains, chains), (xs.map Batch.instructions).sum) ↔
      ∀ b ∈ xs, covered b) ∧
    (measured xs = none ↔ ¬ ∀ b ∈ xs, covered b) := by
  rw [← coverage valid]
  rcases aggregate xs with ⟨ok, eq⟩ | ⟨bad, eq⟩
  · simp [eq, entries_exact]
    exact ok
  · simp [eq, bad]

theorem missing_stays_missing (b : Batch) (past : List Batch) (h : measured past = none) :
    measured (b :: past) = none := by simp [measured, h]

end TraceHits

/- A finite history records each branch decision, including untaken branches.
   A yield closes a nonempty slice. Resume clears the pending yield flag.
   The history is an input here: the guest must independently produce it. -/
def prependDecision (taken : Bool) : List (List Bool) → List (List Bool)
  | [] => [[taken]]
  | block :: rest => (taken :: block) :: rest

def yieldSlices (s : BackedgeState) : List Bool → List (List Bool)
  | [] => []
  | taken :: rest =>
    let next := stepBackedge s taken
    if next.yielded then
      [taken] :: yieldSlices { next with yielded := false } rest
    else prependDecision taken (yieldSlices next rest)

theorem yieldSlices_restore (s : BackedgeState) (history : List Bool) :
    (yieldSlices s history).flatten = history := by
  induction history generalizing s with
  | nil => rfl
  | cons taken rest ih =>
    have prepend (blocks : List (List Bool)) :
        (prependDecision taken blocks).flatten = taken :: blocks.flatten := by
      cases blocks <;> rfl
    simp only [yieldSlices]
    split <;> simp [prepend, ih]

theorem yield_threshold_preserves_history (a b : Nat) (history : List Bool) :
    (yieldSlices ⟨0, a, false⟩ history).flatten =
    (yieldSlices ⟨0, b, false⟩ history).flatten := by
  rw [yieldSlices_restore, yieldSlices_restore]

/-- Charge a full threshold at every yield, plus the residual count at exit. -/
def accountedEdges (s : BackedgeState) : List Bool → Nat
  | [] => s.count
  | taken :: rest =>
    let next := stepBackedge s taken
    if next.yielded then
      s.threshold + accountedEdges { next with yielded := false } rest
    else accountedEdges next rest

theorem accountedEdges_exact (s : BackedgeState) (history : List Bool)
    (ready : s.yielded = false) (valid : s.count < s.threshold) :
    accountedEdges s history = s.count + history.count true := by
  induction history generalizing s with
  | nil => simp [accountedEdges]
  | cons taken rest ih =>
    cases taken with
    | false => simp [accountedEdges, stepBackedge, ready, ih s ready valid]
    | true =>
      by_cases hit : s.count + 1 ≥ s.threshold
      · have h := ih ⟨0, s.threshold, false⟩ rfl (by change 0 < s.threshold; omega)
        simp [accountedEdges, stepBackedge, hit, h]
        omega
      · have h := ih ⟨s.count + 1, s.threshold, false⟩ rfl (by change s.count + 1 < s.threshold; omega)
        simp [accountedEdges, stepBackedge, hit, h]
        omega

example : yieldSlices ⟨0, 2, false⟩ [true, false, true, true] =
    [[true, false, true], [true]] := rfl

/-! Normal system shutdown. The FIFO only accounts for records. The physical
    source controls which actions can produce them. Counts are observations
    of service retirements and active ISRs, not new kernel storage. -/
namespace InterruptShutdown
open Fireball.Tier1.InterruptFIFO

inductive Phase where
  | serving (liveServices activeISR : Nat)
  | masked (activeISR : Nat)
  | shutdown

inductive Action (E : Type) where
  | serviceRetired
  | enterISR
  | maskSources
  | finishISR (event : E)
  | stopKernel

variable {E : Type}

/-- Disabled inputs stutter. Only an ISR that already entered may publish
    after masking. The final return precedes reclamation. -/
def advance (cap : Nat) (s : Phase × State E) (a : Action E) : Phase × State E :=
  match s.1, a with
  | .serving (n+1) k, .serviceRetired => (.serving n k, s.2)
  | .serving n k, .enterISR => (.serving n (k+1), s.2)
  | .serving 0 k, .maskSources => (.masked k, s.2)
  | .serving n (k+1), .finishISR e => (.serving n k, step cap s.2 (.offer e))
  | .masked (k+1), .finishISR e => (.masked k, step cap s.2 (.offer e))
  | .masked 0, .stopKernel => (.shutdown, step cap s.2 .discardAll)
  | _, _ => s

theorem mask_requires_services (cap n k : Nat) (q : State E) :
    (advance cap (.serving n k, q) .maskSources).1 = .masked k ↔ n = 0 := by
  cases n <;> simp [advance]

theorem masked_blocks_entry (cap k : Nat) (q : State E) :
    advance cap (.masked k, q) .enterISR = (.masked k, q) := by
  cases k <;> rfl

theorem shutdown_requires_quiescence (cap : Nat) (p : Phase) (q : State E)
    (live : p ≠ .shutdown) (a : Action E) :
    (advance cap (p, q) a).1 = .shutdown ↔ p = .masked 0 ∧ a = .stopKernel := by
  cases p with
  | shutdown => contradiction
  | serving n k => cases n <;> cases k <;> cases a <;> simp [advance]
  | masked k => cases k <;> cases a <;> simp [advance]

theorem shutdown_irreversible (cap : Nat) (q : State E) (later : List (Action E)) :
    later.foldl (advance cap) (advance cap (.masked 0, q) .stopKernel) =
      (.shutdown, step cap q .discardAll) := by
  induction later with
  | nil => rfl
  | cons a tail ih => cases a <;> exact ih

theorem last_isr_accounted (cap : Nat) (q : State E) (event : E) (valid : Valid cap q) :
    let pending := advance cap (.masked 1, q) .stopKernel
    let completed := advance cap pending (.finishISR event)
    let final := advance cap completed .stopKernel
    pending = (.masked 1, q) ∧ final.1 = .shutdown ∧ Valid cap final.2 ∧
      final.2.size = 0 ∧ final.2.slots = [] ∧ final.2.attempts = q.attempts + 1 ∧
      final.2.drops = q.drops + q.size + 1 := by
  refine ⟨rfl, rfl, valid_step cap _ .discardAll (valid_step cap q (.offer event) valid),
    rfl, rfl, ?_⟩
  change (step cap q (.offer event)).attempts = _ ∧
    (step cap q (.offer event)).drops + (step cap q (.offer event)).size = _
  by_cases room : q.held.length + q.fresh.length < cap <;>
    simp [step, State.size, room] <;> omega

/-- Task-only management cannot execute on the same core during an ISR.
    Nested interrupts remain enabled. Disabled inputs stutter as in advance. -/
def sameCore (cap : Nat) (s : Phase × State E) (a : Action E) : Phase × State E :=
  match s.1, a with
  | _, .enterISR | _, .finishISR _ => advance cap s a
  | .serving _ (_+1), _ | .masked (_+1), _ => s
  | _, _ => advance cap s a

open Fireball.Tier1.Coos.Execution in
theorem same_core_publication (cap n : Nat) (q : Notifications E) (e : E) :
    sameCore cap (sameCore cap (.serving n 0, q.fifo) .enterISR) (.finishISR e) =
      (.serving n 0, (notify cap q e).fifo) := by
  rw [notify_fifo]
  cases n <;> rfl

private def quiescentMask : Phase → Prop
  | .masked k => k = 0
  | _ => True

private theorem preserve_mask (cap : Nat) (s : Phase × State E) (a : Action E)
    (h : quiescentMask s.1) : quiescentMask (sameCore cap s a).1 := by
  obtain ⟨p, q⟩ := s
  cases p with
  | serving n k =>
    cases n <;> cases k <;> cases a <;> simp [sameCore, advance, quiescentMask]
  | masked k =>
    change k = 0 at h
    subst k
    cases a <;> simp [sameCore, advance, quiescentMask]
  | shutdown => cases a <;> simp [sameCore, advance, quiescentMask]

theorem same_core_masked (cap n k : Nat) (q : State E) (actions : List (Action E))
    (masked : (actions.foldl (sameCore cap) (.serving n 0, q)).1 = .masked k) :
    k = 0 := by
  have endState := List.foldlRecOn (motive := fun s : Phase × State E => quiescentMask s.1)
    actions (sameCore cap) (b := (.serving n 0, q)) trivial
    (fun s h a _ => preserve_mask cap s a h)
  rw [masked] at endState
  exact endState

example (cap : Nat) (q : State E) :
    advance cap (.serving 0 1, q) .maskSources = (.masked 1, q) ∧
    sameCore cap (.serving 0 1, q) .maskSources = (.serving 0 1, q) := ⟨rfl, rfl⟩

end InterruptShutdown

namespace DebugShutdown
open Fireball.Tier1.InterruptFIFO
open InterruptShutdown

-- TEST-DBG-28. A pending close transfers the unsent bytes to the transport.
-- It does not retain the guest or the right to resume a kernel task.
inductive Close where
  | complete
  | pending
  | failed

inductive Session where
  | attached
  | closing (writeFailed : Bool)
  | detached (writeFailed : Bool) (status : Close)

variable {E : Type}
abbrev System (E : Type) := Session × (Phase × State E)

inductive Event where
  | flush (result : Except Unit Unit)
  | close (status : Close)
  | reclaim
  | settled (result : Except Unit Unit)

def didFail : Except Unit Unit → Bool
  | .ok _ => false
  | .error _ => true

def stepSystem (cap : Nat) (s : System E) : Event → System E
  | .flush result =>
    match s.1 with
    | .attached => (.closing (didFail result), s.2)
    | _ => s
  | .close status =>
    match s.1 with
    | .closing failed => (.detached failed status, s.2)
    | _ => s
  | .reclaim =>
    match s.1 with
    | .detached .. => (s.1, advance cap s.2 .stopKernel)
    | _ => s
  | .settled result =>
    match s.1 with
    | .detached failed .pending =>
      (.detached failed (if didFail result then .failed else .complete), s.2)
    | _ => s

def dispose (cap : Nat) (s : System E) (write : Except Unit Unit) (close : Close) : System E :=
  [Event.flush write, .close close, .reclaim].foldl (stepSystem cap) s

-- The kernel's existing service/ISR barrier still applies. Neither a failed
-- write nor an unresolved close can short-circuit reclamation at that barrier.
theorem reclaim_after_transport (cap : Nat) (q : State E) (valid : Valid cap q)
    (write : Except Unit Unit) (close : Close) :
    let final := dispose cap (.attached, .masked 0, q) write close
    final.1 = .detached (didFail write) close ∧ final.2.1 = .shutdown ∧
      Valid cap final.2.2 ∧ final.2.2.size = 0 ∧ final.2.2.slots = [] ∧
      final.2.2.drops = q.drops + q.size := by
  exact ⟨rfl, rfl, valid_step cap q .discardAll valid, rfl, rfl, rfl⟩

theorem dispose_once (cap : Nat) (q : State E) (failed : Bool) (status : Close)
    (write : Except Unit Unit) (close : Close) :
    let done : System E := (.detached failed status, .shutdown, q)
    dispose cap done write close = done := by rfl

theorem late_failure_local (cap : Nat) (k : Phase × State E) (failed : Bool) :
    stepSystem cap (.detached failed .pending, k) (.settled (.error ())) =
      (.detached failed .failed, k) := by rfl

end DebugShutdown

/-! The HAL occupies a contiguous block of physical channel numbers. One URI
    table supplies both the registration order and the driver bindings. -/
namespace HalRoute

structure Wiring where
  uris : List String
  base : Nat
  roles : Nat
  allow : Nat → Nat → Bool
  driver : String → Option Nat

def config (w : Wiring) : StaticConfig.Config := ⟨w.uris.length, w.roles, w.allow⟩

def resolve (w : Wiring) (uri : String) (sender : Nat) : Option Nat :=
  (StaticConfig.lookup (config w) (w.uris.idxOf uri) sender).map (w.base + ·)

def dispatch (w : Wiring) (channel : Nat) : Option Nat := do
  if channel < w.base then none else
    let service ← StaticConfig.destination (config w) (channel - w.base)
    let uri ← w.uris[service]?
    w.driver uri

-- In the stdio profile a one-based HAL handle h selects device h-1.
-- Check each selected URI against the independent driver index at composition.
def irqBindings (w : Wiring) (devices : Nat) (rows : List (String × Nat)) : Prop :=
  (rows.map Prod.snd).Nodup ∧
  ∀ uri h, (uri, h) ∈ rows →
    uri ∈ w.uris ∧ w.driver uri = some h ∧ 0 < h ∧ h ≤ devices

theorem bound_source {w : Wiring} {d h : Nat} {rows : List (String × Nat)} {uri : String}
    (valid : irqBindings w d rows) (selected : (uri, h) ∈ rows) :
    w.driver uri = some h ∧
    Tier2.VirqSource.dispatch d (256 + (h - 1)) (h - 1) = [0, 1, 5 + (h - 1)] := by
  obtain ⟨_, wired, positive, bound⟩ := valid.2 uri h selected
  exact ⟨wired, Tier2.VirqSource.device_chain _ _ (by omega)⟩

theorem unique_source {w : Wiring} {d : Nat} {rows : List (String × Nat)}
    (valid : irqBindings w d rows) {i j : Nat} (hi : i < rows.length) (hj : j < rows.length)
    (same : rows[i].2 - 1 = rows[j].2 - 1) : i = j := by
  have pos (k : Nat) (hk : k < rows.length) : 0 < rows[k].2 :=
    (valid.2 _ _ (List.getElem_mem hk)).2.2.1
  have pi := pos i hi
  have pj := pos j hj
  apply valid.1.eq_of_getElem_eq (by simpa using hi) (by simpa using hj)
  simp only [List.getElem_map]
  omega

/-- Authorization controls admission, never the selected channel. -/
theorem resolve_iff (w : Wiring) (uri : String) (sender ch : Nat) :
    resolve w uri sender = some ch ↔
      uri ∈ w.uris ∧ sender < w.roles ∧ w.allow (w.uris.idxOf uri) sender = true ∧
      w.base + w.uris.idxOf uri = ch := by
  simp [resolve, StaticConfig.lookup, config, List.idxOf_lt_length_iff, and_assoc]

theorem driver_for_lookup {w : Wiring} {uri : String} {sender ch : Nat}
    (h : resolve w uri sender = some ch) : dispatch w ch = w.driver uri := by
  obtain ⟨mem, role, allowed, rfl⟩ := (resolve_iff w uri sender ch).mp h
  have bound := List.idxOf_lt_length_of_mem mem
  have logical : StaticConfig.lookup (config w) (w.uris.idxOf uri) sender =
      some (w.uris.idxOf uri) := by simp [StaticConfig.lookup, config, bound, role, allowed]
  have link := (StaticConfig.round_trip logical).2
  simp [dispatch, link, List.getElem?_eq_getElem bound, List.getElem_idxOf bound]
  intro impossible
  omega

theorem outside_block (w : Wiring) (ch : Nat)
    (outside : ch < w.base ∨ w.base + w.uris.length ≤ ch) : dispatch w ch = none := by
  by_cases early : ch < w.base
  · simp [dispatch, early]
  · have beyond : (StaticConfig.channels (config w)).length ≤ ch - w.base := by
      rw [StaticConfig.channel_count]
      change w.uris.length ≤ _
      omega
    simp [dispatch, early, StaticConfig.destination, List.getElem?_eq_none beyond]

private def clocks : Wiring :=
  ⟨["monotonic", "realtime"], 18, 3, fun _ _ => true,
    fun uri => if uri = "monotonic" then some 3 else if uri = "realtime" then some 4 else none⟩

example : (List.range 3).map (fun role =>
    (resolve clocks "realtime" role).bind (dispatch clocks)) =
      [some 4, some 4, some 4] := by decide

open StaticConfig.Tasks

/-- The first D builtin slots follow driver order, independent of physical
    channel placement. Control follows the drivers, then optional debug. -/
def receiver (p : Layout) (d : Nat) (fits : d < p.builtin) (i : Fin d) : Nat :=
  slot (p := p) (.builtin ⟨i.val, Nat.lt_trans i.isLt fits⟩)

theorem dedicated {p : Layout} {d : Nat} (fits : d < p.builtin) (i j : Fin d) :
    receiver p d fits i = receiver p d fits j ↔ i = j := by
  constructor
  · intro eq
    have same := unique (p := p) (.builtin ⟨i.val, Nat.lt_trans i.isLt fits⟩)
      (.builtin ⟨j.val, Nat.lt_trans j.isLt fits⟩) eq
    simpa [Fin.ext_iff] using same
  · rintro rfl
    rfl

/-- A successful URI lookup identifies exactly the prebound driver row.
    The URI order of the router need not match the driver's slot order. -/
theorem direct_binding {p : Layout} {drivers routes : List StaticConfig.Registry.Entry}
    (fits : drivers.length < p.builtin) (i : Fin drivers.length)
    (names : (routes.map StaticConfig.Registry.Entry.uri).Nodup)
    (wired : drivers[i] ∈ routes) {c : StaticConfig.Config} {r ch : Nat}
    {live : String → Option Nat}
    (hit : StaticConfig.Registry.resolve c routes drivers[i].uri r live = some ch) :
    ch = drivers[i].channel ∧
      ∀ j : Fin drivers.length, receiver p _ fits i = receiver p _ fits j → drivers[i] = drivers[j] := by
  have found := (StaticConfig.Registry.find_exact _ _ names drivers[i].uri drivers[i]).mpr ⟨wired, rfl⟩
  have physical := ((StaticConfig.Registry.published_exact _ _ _ _ _ _).mp hit).2.2
  unfold StaticConfig.Registry.find at found
  rw [List.getElem?_map, found] at physical
  refine ⟨(Option.some.inj physical).symm, ?_⟩
  intro j eq
  rw [(dedicated fits i j).mp eq]

theorem receiver_capacity (p : Layout) (drivers debug runtime : Nat)
    (built : p.builtin = drivers + 1 + debug) :
    runtime ≤ p.dynamic ↔ drivers + 1 + debug + p.services + runtime ≤ p.capacity := by
  rw [runtime_fits, built]

end HalRoute

namespace WasiClock

inductive Query where
  | time
  | resolution

structure Binding where
  realtime : Option Nat
  monotonic : Nat

def handle (clocks : Binding) : Nat → Option Nat
  | 0 => clocks.realtime
  | 1 => some clocks.monotonic
  | _ => none

theorem wired (id : Nat) (role : Nat) (valid : id < 2) (allowed : role < 3) :
    handle ⟨some 4, 3⟩ id = (HalRoute.resolve HalRoute.clocks
      (if id = 0 then "realtime" else "monotonic") role).bind
        (HalRoute.dispatch HalRoute.clocks) := by
  have ids : id = 0 ∨ id = 1 := by omega
  have roles : role = 0 ∨ role = 1 ∨ role = 2 := by omega
  rcases ids with rfl | rfl <;> rcases roles with rfl | rfl | rfl <;> decide

-- The HAL observation is fixed for a single call. Independent calls can differ.
abbrev Read := Nat → Query → Option UInt64
abbrev Store (M : Type) := UInt64 → Option M

variable (clocks : Binding)

def run {M : Type} (binding : Binding) (read : Read) (id : Nat) (q : Query) (store : Store M) :
    Except Nat M := do
  if id ≥ 2 then throw 28
  let some h := handle binding id | throw 58
  let some value := read h q | throw 21
  let some next := store value | throw 21
  return next

theorem invalid {M : Type} (read : Read) (id : Nat) (q : Query) (store : Store M)
    (bad : 2 ≤ id) : run clocks read id q store = .error 28 := by
  simp [run, bad]
  rfl

theorem no_rtc {M : Type} (read : Read) (mono : Nat) (q : Query) (store : Store M) :
    run ⟨none, mono⟩ read 0 q store = .error 58 := by rfl

theorem output {M : Type} (read : Read) (id h : Nat) (q : Query) (store : Store M)
    (valid : handle clocks id = some h) :
    run clocks read id q store = match (read h q).bind store with
      | none => .error 21
      | some next => .ok next := by
  have bound : ¬ id ≥ 2 := by
    intro bad
    obtain ⟨n, rfl⟩ : ∃ n, id = n + 2 := ⟨id - 2, by omega⟩
    simp [handle] at valid
  unfold run
  simp only [bound, ↓reduceIte, valid]
  cases read h q with
  | none => simp; rfl
  | some v => cases saved : store v <;> simp [saved] <;> rfl

theorem same_sample {M : Type} (read : Read) (id h : Nat) (q : Query)
    (ram shm : Store M) (v : UInt64) (a b : M)
    (valid : handle clocks id = some h) (sample : read h q = some v)
    (ra : ram v = some a) (sh : shm v = some b) :
    run clocks read id q ram = .ok a ∧ run clocks read id q shm = .ok b := by
  simp [output clocks read id h q _ valid, sample, ra, sh]

end WasiClock

/-! Host evaluation only. The host grants a fixed extent and permissions at boot.
    Guest operations can advance or revoke a descriptor, never create a grant. -/
namespace HostFile

structure Grant where
  size : Nat
  read : Bool
  write : Bool

structure Entry where
  grant : Grant
  pos : Nat

abbrev Table := Nat → Option Entry

def boot (files : List Grant) : Table := fun fd =>
  if fd < 3 then none else files[fd-3]?.map (fun g => ⟨g, 0⟩)

theorem minimum (fd : Nat) : boot [] fd = none := by simp [boot]

theorem boot_slot (files : List Grant) (i : Nat) :
    boot files (3 + i) = files[i]?.map (fun g => ⟨g, 0⟩) := by
  simp [boot, show ¬ 3 + i < 3 by omega]

def close (t : Table) (fd : Nat) : Table :=
  fun i => if i = fd then none else t i

theorem close_only (t : Table) (fd i : Nat) :
    close t fd fd = none ∧ (i ≠ fd → close t fd i = t i) := by
  exact ⟨by simp [close], fun h => by simp [close, h]⟩

/-- Checked signed offset. An invalid origin or position leaves the entry unchanged. -/
def seek (e : Entry) (origin : Nat) (offset : Int) : Nat × Entry :=
  let base := if origin = 0 then 0 else if origin = 1 then e.pos else e.grant.size
  let p := (base : Int) + offset
  if origin ≤ 2 ∧ 0 ≤ p ∧ p ≤ (e.grant.size : Int) then
    (0, {e with pos := p.toNat})
  else (28, e)

theorem seek_safe (e : Entry) (origin : Nat) (offset : Int) :
    let result := seek e origin offset
    result.2.grant = e.grant ∧
    (result.1 = 0 → result.2.pos ≤ e.grant.size) ∧
    (result.1 ≠ 0 → result.2 = e) := by
  simp only [seek]
  repeat' first | split | (simp_all <;> omega)

structure Result where
  errno : Nat
  count : Nat
  next : Entry

def allowed (e : Entry) (write : Bool) :=
  if write then e.grant.write else e.grant.read

/-- Transfer after full iovec validation. At capacity a nonempty write fails. -/
def transfer (e : Entry) (write : Bool) (requested : Nat) : Result :=
  if allowed e write then
    let n := min requested (e.grant.size - e.pos)
    if write = true ∧ requested > 0 ∧ n = 0 then ⟨51, 0, e⟩
    else ⟨0, n, {e with pos := e.pos + n}⟩
  else ⟨76, 0, e⟩

theorem denied (e : Entry) (w : Bool) (n : Nat) (h : allowed e w = false) :
    transfer e w n = ⟨76, 0, e⟩ := by simp [transfer, h]

theorem bounded (e : Entry) (w : Bool) (n : Nat) (h : e.pos ≤ e.grant.size) :
    let r := transfer e w n
    r.next.grant = e.grant ∧ r.count ≤ n ∧ r.next.pos = e.pos + r.count ∧
    r.next.pos ≤ e.grant.size ∧ (r.errno ≠ 0 → r.next = e) := by
  simp only [transfer]
  split
  · split <;> simp <;> omega
  · simp [h]

/-- The caller supplies only data, never a grant or a replacement cursor. -/
def writeBytes (e : Entry) (n : Nat) (old input : Nat → UInt8) (i : Nat) : UInt8 :=
  if e.pos ≤ i ∧ i < (transfer e true n).next.pos then input (i - e.pos) else old i

theorem write_frame (e : Entry) (n : Nat) (old input : Nat → UInt8) (i : Nat)
    (h : e.pos ≤ e.grant.size)
    (outside : e.grant.write = false ∨ i < e.pos ∨ e.grant.size ≤ i) :
    writeBytes e n old input i = old i := by
  have bound := (bounded e true n h).2.2.2.1
  unfold writeBytes
  split
  · next inside =>
    have no : allowed e true = false := by
      simp only [allowed, ↓reduceIte]
      rcases outside with hw | hl | hr
      · exact hw
      · omega
      · omega
    rw [denied e true n no] at inside
    simp at inside
    omega
  · rfl

/-- The two-pass implementation partitions the same finite range into chunks. -/
theorem split_count (e : Entry) (w : Bool) (a b : Nat) (ok : allowed e w = true) :
    let first := transfer e w a
    first.count + (transfer first.next w b).count = (transfer e w (a+b)).count := by
  have count : ∀ (x : Entry) (n : Nat), allowed x w = true →
      (transfer x w n).count = min n (x.grant.size - x.pos) ∧
      (transfer x w n).next.pos = x.pos + (transfer x w n).count ∧
      (transfer x w n).next.grant = x.grant := by
    intro x n hx
    simp only [transfer, hx, ↓reduceIte]
    split <;> simp_all <;> omega
  have ⟨ca, pa, ga⟩ := count e a ok
  have nextOk : allowed (transfer e w a).next w = true := by unfold allowed; rw [ga]; exact ok
  dsimp only
  rw [(count _ b nextOk).1, (count e (a+b) ok).1, ga, pa, ca]
  omega

/-- The transfer cursor is local. Only sequential I/O advances the descriptor. -/
def positioned (e : Entry) (w : Bool) (offset n : Nat) : Result :=
  if allowed e w then
    if offset ≤ e.grant.size then
      let r := transfer {e with pos := offset} w n
      ⟨r.errno, r.count, e⟩
    else ⟨28, 0, e⟩
  else ⟨76, 0, e⟩

theorem positioned_fixed (e : Entry) (w : Bool) (offset n : Nat) :
    (positioned e w offset n).next = e := by
  unfold positioned
  split
  · split <;> rfl
  · rfl

theorem positioned_range (e : Entry) (w : Bool) (offset n : Nat)
    (h : offset ≤ e.grant.size) :
    let r := positioned e w offset n
    r.count ≤ n ∧ offset + r.count ≤ e.grant.size ∧
    (allowed e w = false → r.errno = 76 ∧ r.count = 0) := by
  have b := bounded {e with pos := offset} w n h
  have stop := b.2.2.2.1
  rw [b.2.2.1] at stop
  cases hw : allowed e w
  · simp [positioned, hw, h]
  · simp only [positioned, hw, h, ↓reduceIte]
    exact ⟨b.2.1, stop, by simp⟩

def tell (e : Entry) : Nat × Entry := (e.pos, e)

theorem tell_seek_cur (e : Entry) (h : e.pos ≤ e.grant.size) :
    seek e 1 0 = (0, (tell e).2) ∧ (tell e).1 = e.pos := by
  simp [seek, tell, h]

inductive Operation where
  | tellPos
  | atOffset (write : Bool) (offset requested : Nat)
  | move (origin : Nat) (offset : Int)
  | io (write : Bool) (requested : Nat)

def applyOp (e : Entry) : Operation → Nat × Entry
  | .tellPos => (0, (tell e).2)
  | .atOffset w offset n => let r := positioned e w offset n; (r.errno, r.next)
  | .move origin offset => seek e origin offset
  | .io write n => let r := transfer e write n; (r.errno, r.next)

theorem preserves_grant (e : Entry) (op : Operation) (h : e.pos ≤ e.grant.size) :
    (applyOp e op).2.grant = e.grant ∧ (applyOp e op).2.pos ≤ e.grant.size := by
  cases op with
  | tellPos => exact ⟨rfl, h⟩
  | atOffset w offset n => simp [applyOp, positioned_fixed, h]
  | move origin offset =>
    have ⟨g, good, bad⟩ := seek_safe e origin offset
    refine ⟨g, ?_⟩
    rw [applyOp]
    by_cases hs : (seek e origin offset).1 = 0
    · exact good hs
    · rw [bad hs]; exact h
  | io w n =>
    have b := bounded e w n h
    exact ⟨b.1, b.2.2.2.1⟩

def dispatch (t : Table) (fd : Nat) (op : Operation) : Nat × Table :=
  match t fd with
  | none => (8, t)
  | some e =>
    let r := applyOp e op
    (r.1, fun i => if i = fd then some r.2 else t i)

theorem unavailable (t : Table) (fd : Nat) (op : Operation) (h : t fd = none) :
    dispatch t fd op = (8, t) := by simp [dispatch, h]

theorem after_close (t : Table) (fd : Nat) (op : Operation) :
    dispatch (close t fd) fd op = (8, close t fd) :=
  unavailable _ _ _ (close_only t fd fd).1

/-- Includes missing and closed descriptors, and all permission or range errors. -/
theorem cursor_free_dispatch (t : Table) (fd : Nat) (w : Bool) (offset n : Nat) :
    (dispatch t fd .tellPos).2 = t ∧
    (dispatch t fd (.atOffset w offset n)).2 = t := by
  cases h : t fd with
  | none => simp [dispatch, h]
  | some e =>
    have same : (fun i => if i = fd then some e else t i) = t := by
      funext i
      by_cases hi : i = fd <;> simp [hi, h]
    simp [dispatch, h, applyOp, tell, positioned_fixed, same]

/-- Both host transfer modes refine the same Tier 2 contract. -/
theorem refines_transfer (e : Entry) (h : e.pos ≤ e.grant.size)
    (w : Bool) (n : Nat) (off : Option Nat) :
    let r := match off with
      | none => transfer e w n
      | some p => positioned e w p n
    Fireball.Tier2.TransferContract e.pos n off r.errno r.count r.next.pos := by
  have sequential : ∀ x : Entry, x.pos ≤ x.grant.size →
      let r := transfer x w n
      Fireball.Tier2.TransferContract x.pos n none r.errno r.count r.next.pos := by
    intro x hx
    have b := bounded x w n hx
    refine ⟨b.2.1, ?_, b.2.2.1⟩
    intro err
    have moved := b.2.2.1
    rw [b.2.2.2.2 err] at moved
    omega
  cases off with
  | none => exact sequential e h
  | some p =>
    by_cases hp : p ≤ e.grant.size
    · have b := sequential {e with pos := p} hp
      cases hw : allowed e w
      · simp [positioned, hw, Fireball.Tier2.TransferContract]
      · exact ⟨(positioned_range e w p n hp).1,
          by simpa [positioned, hw, hp] using b.2.1,
          congrArg Entry.pos (positioned_fixed e w p n)⟩
    · cases hw : allowed e w <;> simp [positioned, hw, hp, Fireball.Tier2.TransferContract]

end HostFile

end Fireball.Tier3
