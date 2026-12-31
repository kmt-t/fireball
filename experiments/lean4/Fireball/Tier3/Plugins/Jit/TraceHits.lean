import Fireball.Tier3.Plugins.Jit.Yield

namespace Fireball.Tier3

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

end Fireball.Tier3
