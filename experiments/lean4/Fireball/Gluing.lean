/- Constructive boundary laws for docs/architecture/sheaf_design.md.
   No product ABI or scheduling policy is assumed. -/
namespace Fireball.Gluing

section Wiring
variable {K I : Type} {T : K → Type} {U : I → K → Prop}

/-- A cover supplies an actual source for each key, even when several are possible. -/
structure Cover (U : I → K → Prop) where
  source : K → I
  covers : ∀ k, U (source k) k

abbrev Parts (U : I → K → Prop) (T : K → Type) :=
  (i : I) → (k : K) → U i k → T k

def split (U : I → K → Prop) (w : ∀ k, T k) : Parts U T := fun _ k _ => w k

def Compatible (p : Parts U T) : Prop :=
  ∀ i j k (hi : U i k) (hj : U j k), p i k hi = p j k hj

def glue (c : Cover U) (p : Parts U T) (_ : Compatible p) : ∀ k, T k :=
  fun k => p (c.source k) k (c.covers k)

theorem split_compatible (U : I → K → Prop) (w : ∀ k, T k) :
    Compatible (split U w) := fun _ _ _ _ _ => rfl

theorem split_glue (c : Cover U) (p : Parts U T) (h : Compatible p) :
    split U (glue c p h) = p := by
  funext i k hk
  exact h (c.source k) i k (c.covers k) hk

theorem glue_split (c : Cover U) (w : ∀ k, T k) :
    glue c (split U w) (split_compatible U w) = w := rfl

theorem unique_wiring (c : Cover U) (v w : ∀ k, T k) (h : split U v = split U w) :
    v = w := by
  funext k
  exact congrArg (fun p : Parts U T => p (c.source k) k (c.covers k)) h

/-- A constraint may read all its keys together. The checking fragment need
    not be the one chosen by the constructor for any particular key. -/
theorem constraint_preserved (c : Cover U) (p : Parts U T) (h : Compatible p)
    (D : K → Prop) (check : ((k : K) → D k → T k) → Prop)
    (i : I) (contains : ∀ k, D k → U i k)
    (valid : check (fun k hk => p i k (contains k hk))) :
    check (fun k _ => glue c p h k) := by
  have eq : (fun k (_ : D k) => glue c p h k) =
      (fun k hk => p i k (contains k hk)) := by
    funext k hk
    exact h (c.source k) i k (c.covers k) (contains k hk)
  exact eq.symm ▸ valid
end Wiring

section Observation
variable {A B C D : Type}

/-- Each local observation factors through the same oracle on the overlap. -/
theorem oracle_overlap (o : A) (a : B) (b : C)
    (left : A → B) (right : A → C) (l : B → D) (r : C → D)
    (agree : ∀ s, l (left s) = r (right s))
    (ha : a = left o) (hb : b = right o) : l a = r b := by
  rw [ha, hb, agree]

/-- Normalizing a whole trace before cutting it is sound only with this law. -/
theorem normalize_cut (raw : A) (o : C) (cut : A → B) (project : C → D)
    (whole : A → C) (part : B → D)
    (commutes : ∀ s, part (cut s) = project (whole s))
    (matchesOracle : whole raw = o) : part (cut raw) = project o := by
  rw [commutes, matchesOracle]

/-- A distinguishing continuation refutes the proposed boundary. -/
theorem distinguish (boundary : A → B) (future : A → C → D)
    (x y : A) (same : boundary x = boundary y) (w : C)
    (diff : future x w ≠ future y w) :
    ¬ (∀ a b, boundary a = boundary b → ∀ input, future a input = future b input) :=
  fun sufficient => diff (sufficient x y same w)

/-- Sufficiency can be proved constructively by implementing continuation
    from a boundary value. No representative of each history class is selected. -/
theorem continuation_sufficient (boundary : A → B) (future : A → C → D)
    (resume : B → C → D) (correct : ∀ h w, resume (boundary h) w = future h w)
    (x y : A) (same : boundary x = boundary y) (w : C) :
    future x w = future y w := by
  rw [← correct, ← correct y, same]

/-- A hidden interval preserves any deterministic report computed solely
    from this observer's projected trace, including cross-boundary edges. -/
theorem hidden_interval (project : A → Option B) (report : List B → C)
    (left hidden right : List A) (invisible : ∀ e ∈ hidden, project e = none) :
    report ((left ++ hidden ++ right).filterMap project) =
      report ((left ++ right).filterMap project) := by
  have erased : hidden.filterMap project = [] := by
    induction hidden with
    | nil => rfl
    | cons e tail ih =>
      have head := invisible e (by simp)
      have rest := ih (fun x hx => invisible x (by simp [hx]))
      simp [List.filterMap, head, rest]
  simp [List.filterMap_append, erased]
end Observation

section Execution
variable {S R E I O : Type}

/-- Each action is one observable step. A concrete state may carry an engine tag. -/
def run {X A : Type} (step : X → A → O × X) (s : X) : List A → List O × X
  | [] => ([], s)
  | a :: rest =>
    let (y, next) := step s a
    let (ys, final) := run step next rest
    (y :: ys, final)

/-- Every cut, including an empty prefix or suffix, preserves the complete
    observation sequence and the final state when the boundary is retained. -/
theorem run_append (step : S → I → O × S) (s : S) (xs ys : List I) :
    run step s (xs ++ ys) =
      let a := run step s xs
      let b := run step a.2 ys
      (a.1 ++ b.1, b.2) := by
  induction xs generalizing s with
  | nil => rfl
  | cons x xs ih =>
    simp only [List.cons_append, run, ih]

/-- Transfer is total on the modeled states. A partial transfer needs a
    restricted schedule or an explicit failure transition. -/
theorem switching_preserves (move : E → S → S) (step : E → S → I → O × S)
    (refStep : R → I → O × R) (view : S → R)
    (transfer : ∀ e s, view (move e s) = view s)
    (localStep : ∀ e s x, Prod.map id view (step e s x) = refStep (view s) x)
    (s : S) (schedule : List (E × I)) :
    Prod.map id view (run (fun q a => step a.1 (move a.1 q) a.2) s schedule) =
      run refStep (view s) (schedule.map Prod.snd) := by
  induction schedule generalizing s with
  | nil => rfl
  | cons a rest ih =>
    have first := localStep a.1 (move a.1 s) a.2
    rw [transfer] at first
    simp only [List.map_cons, run, ← first, Prod.map, id, ← ih]

/-- Lockstep spatial composition commutes with a common temporal cut.
    Only the first cut is constrained. Preserving both suffixes also requires equal lengths. -/
theorem zip_cut (a b : List S) (x y : List R) (aligned : a.length = x.length) :
    (a ++ b).zip (x ++ y) = a.zip x ++ b.zip y := by
  induction a generalizing x with
  | nil =>
    cases x with
    | nil => rfl
    | cons _ _ => cases aligned
  | cons s rest ih =>
    cases x with
    | nil => cases aligned
    | cons r rs =>
      have h : rest.length = rs.length := Nat.succ.inj aligned
      exact congrArg (List.cons (s, r)) (ih rs h)

/-- Equal final lengths do not repair a displaced cut. -/
example : ([1] ++ [2]).zip ([] ++ [3, 4]) ≠
    [1].zip ([] : List Nat) ++ [2].zip [3, 4] := by decide

/-- Local solutions of the three edges do not provide a matching family. -/
example : ¬ ∃ a b c : Bool, a ≠ b ∧ b ≠ c ∧ c ≠ a := by decide

/-- Same sum, different remaining budgets. An input reveals the lost count. -/
example : ¬ (∀ a b : Nat × Nat, a.1 = b.1 → ∀ x : Nat,
    (a.1 + x, decide (a.2 + 1 = 4)) = (b.1 + x, decide (b.2 + 1 = 4))) :=
  distinguish Prod.fst (fun s x => (s.1 + x, decide (s.2 + 1 = 4)))
    (6, 3) (6, 1) rfl 4 (by decide)
end Execution

/- Two subscribers must refer to the same generation. Their own settings
   are private to each fragment. The witness uses two different providers. -/
namespace HarnessExample
inductive Key where
  | generation | ringCapacity | logger
open Key

def scope (profiler : Bool) : Key → Prop
  | generation => True
  | ringCapacity => profiler = false
  | logger => profiler = true

def sources : Cover scope where
  source k := match k with
    | generation | ringCapacity => false
    | logger => true
  covers k := by cases k <;> first | exact True.intro | rfl

def fragments (ringGen profGen : Nat) : Parts scope (fun _ => Nat) :=
  fun profiler k _ => match k with
    | generation => if profiler then profGen else ringGen
    | ringCapacity => 16
    | logger => 7

theorem shared_generation (a b : Nat) : Compatible (fragments a b) ↔ a = b := by
  constructor
  · intro h
    exact h false true generation True.intro True.intro
  · intro eq i j k _ _
    cases eq
    cases k <;> cases i <;> cases j <;> rfl

example : ¬ Compatible (fragments 3 4) :=
  fun h => (by decide : (3 : Nat) ≠ 4) ((shared_generation 3 4).mp h)

example : glue sources (fragments 3 3) ((shared_generation 3 3).mpr rfl) logger = 7 := rfl
end HarnessExample

/-- Concrete observations must meet the next layer's assumptions as well as
    its guarantees. A link name alone supplies neither proof. -/
structure Contract (X : Type) where
  assumes : X → Prop
  allowed : X → Prop

namespace Contract
variable {X Y Z : Type} {a : Contract X} {b : Contract Y} {c : Contract Z}

structure Refines (a : Contract X) (b : Contract Y) (project : Y → X) : Prop where
  applicable : ∀ y, a.assumes (project y) → b.assumes y
  preserves : ∀ y, a.assumes (project y) → b.allowed y → a.allowed (project y)

theorem Refines.compose {p : Y → X} {q : Z → Y}
    (ab : Refines a b p) (bc : Refines b c q) :
    Refines a c (p ∘ q) where
  applicable z h := bc.applicable z (ab.applicable (q z) h)
  preserves z ha hz := ab.preserves (q z) ha (bc.preserves z (ab.applicable (q z) ha) hz)

theorem Refines.transfer {p : Y → X} (ab : Refines a b p)
    (safe : X → Prop) (proof : ∀ x, a.assumes x → a.allowed x → safe x)
    (y : Y) (ha : a.assumes (p y)) (hy : b.allowed y) : safe (p y) :=
  proof (p y) ha (ab.preserves y ha hy)

end Contract
end Fireball.Gluing
