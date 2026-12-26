import Fireball.Gluing

/-!
MemoryIsolation for a new loan, not transfer of an existing allocation.
Compare two old byte images under the same public initialization policy.
The model covers in-range byte operations. A hidden byte can yield a public
initial value or a denied read. The visibility mask is a proof witness, not
a required storage layout.
-/
namespace Fireball.MemoryIsolation

variable {n : Nat}

structure Region (n : Nat) where
  bytes : Fin n → UInt8
  visible : Fin n → Bool

inductive Op (n : Nat) where
  | read (i : Fin n)
  | write (i : Fin n) (value : UInt8)

def fresh (old : Fin n → UInt8) : Region n := ⟨old, fun _ => false⟩

def view (init : Fin n → Option UInt8) (r : Region n) (i : Fin n) : Option UInt8 :=
  if r.visible i then some (r.bytes i) else init i

def step (init : Fin n → Option UInt8) (r : Region n) : Op n → Option UInt8 × Region n
  | .read i => (view init r i, r)
  | .write i v => (none, ⟨fun j => if j = i then v else r.bytes j,
                          fun j => if j = i then true else r.visible j⟩)

theorem write_visible (init : Fin n → Option UInt8) (r : Region n) (i : Fin n) (v : UInt8) :
    view init (step init r (.write i v)).2 i = some v := by
  simp [view, step]

theorem same_trace (init : Fin n → Option UInt8) (a b : Region n)
    (same : ∀ i, view init a i = view init b i) (ops : List (Op n)) :
    (Gluing.run (step init) a ops).1 = (Gluing.run (step init) b ops).1 := by
  induction ops generalizing a b with
  | nil => rfl
  | cons op rest ih =>
    cases op with
    | read i => simp only [Gluing.run, step, same i, ih a b same]
    | write i v =>
      simp only [Gluing.run, List.cons.injEq]
      refine ⟨rfl, ?_⟩
      apply ih
      intro j
      by_cases h : j = i
      · subst j
        rw [write_visible, write_visible]
      · simpa [view, step, h] using same j

theorem fresh_isolated (init : Fin n → Option UInt8) (x y : Fin n → UInt8)
    (ops : List (Op n)) :
    (Gluing.run (step init) (fresh x) ops).1 = (Gluing.run (step init) (fresh y) ops).1 :=
  same_trace init (fresh x) (fresh y) (fun _ => rfl) ops

-- Marking residual bytes readable distinguishes histories on the first read.
example : view (n := 1) (fun _ => none) ⟨fun _ => 37, fun _ => true⟩ 0 ≠
    view (n := 1) (fun _ => none) ⟨fun _ => 92, fun _ => true⟩ 0 := by decide

end Fireball.MemoryIsolation
