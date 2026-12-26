/-!
Constructive updates for .agents/rules/code-design-principles.md §2.8.
The input includes the request and the state for which it was checked.
The proof arguments erase at runtime. No rollback log or atomic instruction
is implied. A target must justify stable inputs and the observation boundary
separately (see Fireball.Gluing.hidden_interval).
-/
namespace Fireball.Commit

variable {S : Type} {P Q R : S → Prop}

/-- A terminating operation, callable only with evidence for this input.
    Every result carries the next stage's precondition. -/
abbrev Update (P Q : S → Prop) := {s // P s} → {s // Q s}

def compose (first : Update P Q) (second : Update Q R) : Update P R :=
  fun ready => second (first ready)

/-- The only choice is the entry check. The flag reports admission. -/
def execute (commit : Update P Q) (s : S) [Decidable (P s)] : Bool × S :=
  if h : P s then (true, (commit ⟨s, h⟩).val) else (false, s)

theorem rejected (commit : Update P Q) (s : S) [Decidable (P s)] (h : ¬ P s) :
    execute commit s = (false, s) := by
  unfold execute
  rw [dite_eq_right h]

theorem accepted (commit : Update P Q) (s : S) [Decidable (P s)] (h : P s) :
    execute commit s = (true, (commit ⟨s, h⟩).val) ∧ Q (execute commit s).2 := by
  unfold execute
  rw [dite_eq_left h]
  exact ⟨rfl, (commit ⟨s, h⟩).property⟩

/-- The first stage need only maintain the internal predicate Q.
    The second stage restores the public invariant for the admitted input. -/
theorem composed (first : Update P Q) (second : Update Q R)
    (s : S) [Decidable (P s)] (h : P s) :
    (execute (compose first second) s).1 = true ∧
    R (execute (compose first second) s).2 := by
  obtain ⟨eq, post⟩ := accepted (compose first second) s h
  exact ⟨congrArg Prod.fst eq, post⟩

/- Example: reserve the next contiguous run of virtual pages and the matching
   PTE slots. Counts model a dense prefix with one PTE per page. This does not
   prove placement in a fragmented bitmap, TLB coherence or ISR exclusion.
   The private intermediate state is never an argument to execute's caller. -/
namespace Pages

structure State where
  reserved : Nat
  installed : Nat
  deriving DecidableEq

def valid (pages entries : Nat) (s : State) : Prop :=
  s.reserved = s.installed ∧ s.reserved ≤ pages ∧ s.installed ≤ entries

def ready (pages entries n : Nat) (s : State) : Prop :=
  valid pages entries s ∧ 0 < n ∧
  s.reserved + n ≤ pages ∧ s.installed + n ≤ entries

/-- Validity belongs to the caller. Only the request and free capacity
    require runtime decisions. -/
def prepare (pages entries n : Nat) (s : State) (inv : valid pages entries s) :
    Decidable (ready pages entries n s) :=
  if h : 0 < n ∧ s.reserved + n ≤ pages ∧ s.installed + n ≤ entries then
    isTrue ⟨inv, h⟩
  else
    isFalse (fun r => h r.2)

def pending (pages entries n : Nat) (s : State) : Prop :=
  s.reserved = s.installed + n ∧ s.reserved ≤ pages ∧ s.installed + n ≤ entries

def reserve (pages entries n : Nat) :
    Update (ready pages entries n) (pending pages entries n) :=
  fun ⟨s, h⟩ =>
    ⟨{s with reserved := s.reserved + n},
      congrArg (· + n) h.1.1, h.2.2.1, h.2.2.2⟩

def install (pages entries n : Nat) :
    Update (pending pages entries n) (valid pages entries) :=
  fun ⟨s, h⟩ =>
    ⟨{s with installed := s.installed + n}, h.1, h.2.1, h.2.2⟩

def request (pages entries n : Nat) (s : State) (inv : valid pages entries s) : Bool × State :=
  letI := prepare pages entries n s inv
  execute (compose (reserve pages entries n) (install pages entries n)) s

/-- Preserve the exact effect as well as validity. A no-op cannot pass. -/
theorem mapped (pages entries n : Nat) (s : State) (h : ready pages entries n s) :
    request pages entries n s h.1 = (true, ⟨s.reserved + n, s.installed + n⟩) ∧
    valid pages entries (request pages entries n s h.1).2 := by
  letI := prepare pages entries n s h.1
  exact accepted (compose (reserve pages entries n) (install pages entries n)) s h

/-- Both budgets remain consistent, including after a refusal for either shortage. -/
theorem request_consistent (pages entries n : Nat) (s : State) (inv : valid pages entries s) :
    valid pages entries (request pages entries n s inv).2 ∧
    ((request pages entries n s inv).1 = false → (request pages entries n s inv).2 = s) := by
  letI := prepare pages entries n s inv
  by_cases h : ready pages entries n s
  · obtain ⟨effect, ok⟩ := mapped pages entries n s h
    exact ⟨ok, by simp [effect]⟩
  · have refused : request pages entries n s inv = (false, s) :=
      rejected (compose (reserve pages entries n) (install pages entries n)) s h
    rw [refused]
    exact ⟨inv, fun _ => rfl⟩

theorem insufficient_ptes (pages entries n : Nat) (s : State)
    (inv : valid pages entries s) (short : entries < s.installed + n) :
    request pages entries n s inv = (false, s) := by
  letI := prepare pages entries n s inv
  exact rejected (compose (reserve pages entries n) (install pages entries n)) s
    (fun h => Nat.not_le_of_lt short h.2.2.2)

example : request 2 1 2 ⟨0, 0⟩ (by unfold valid; decide) = (false, ⟨0, 0⟩) := by decide
example : request 2 2 1 ⟨1, 1⟩ (by unfold valid; decide) = (true, ⟨2, 2⟩) := by decide
example : request 2 3 1 ⟨2, 2⟩ (by unfold valid; decide) = (false, ⟨2, 2⟩) := by decide

end Pages
end Fireball.Commit
