/-! TEST-CFG-15/16. Each issuing authority has an independent bitmap.
    Logical bits exclude padding. ID zero has no bit. -/
namespace Fireball.IdBitmap

def words (capacity : Nat) := (capacity + 31) / 32
def bitmapBytes (capacity : Nat) := words capacity * 4

variable {capacity : Nat}

theorem word_bound (n : Nat) : n ≤ words n * 32 ∧ words n * 32 < n + 32 := by
  unfold words
  omega

abbrev Id (n : Nat) := Fin n
def code (i : Id capacity) := i.val + 1
def coord (i : Id capacity) := (i.val / 32, i.val % 32)

theorem in_range (i : Id capacity) :
    0 < code i ∧ code i ≤ capacity ∧ (coord i).1 < words capacity ∧ (coord i).2 < 32 := by
  simp only [coord, code, words]
  omega

theorem distinct_bits (i j : Id capacity) (h : coord i = coord j) : i = j := by
  simp only [coord, Prod.mk.injEq] at h
  apply Fin.ext
  omega

abbrev Bitmap (n : Nat) := Id n → Bool

def set (m : Bitmap capacity) (i : Id capacity) (b : Bool) : Bitmap capacity :=
  fun j => if j = i then b else m j

/-- The cursor is the zero-based position following the previous issue. -/
def scan (capacity cursor : Nat) : List (Id capacity) :=
  let all := List.finRange capacity
  all.drop cursor ++ all.take cursor

theorem covers (cursor : Nat) (i : Id capacity) : i ∈ scan capacity cursor := by
  have h : i ∈ (List.finRange capacity).take cursor ++
      (List.finRange capacity).drop cursor := by
    rw [List.take_append_drop]
    exact List.mem_finRange i
  exact List.mem_append.mpr (List.mem_append.mp h).symm

def select (m : Bitmap capacity) (cursor : Nat) :=
  (scan capacity cursor).find? (fun i => !m i)

def acquire (m : Bitmap capacity) (cursor : Nat) : Option (Id capacity) × Bitmap capacity :=
  match select m cursor with
  | none => (none, m)
  | some i => (some i, set m i true)

theorem issued {m : Bitmap capacity} {cursor : Nat} {i : Id capacity} {after : Bitmap capacity}
    (h : acquire m cursor = (some i, after)) :
    m i = false ∧ after i = true ∧ ∀ j, j ≠ i → after j = m j := by
  unfold acquire at h
  split at h
  · cases h
  · rename_i k chosen
    cases h
    have free := List.find?_some chosen
    exact ⟨by simpa using free, by simp [set], fun j ne => by simp [set, ne]⟩

theorem exhausted (m : Bitmap capacity) (cursor : Nat) :
    acquire m cursor = (none, m) ↔ ∀ i, m i = true := by
  have full : select m cursor = none ↔ ∀ i, m i = true := by
    simp [select, List.find?_eq_none, covers]
  unfold acquire
  split <;> simp_all

theorem live_not_reissued {m : Bitmap capacity} {cursor : Nat} {i : Id capacity} {after : Bitmap capacity}
    (h : acquire m cursor = (some i, after)) (next : Nat) :
    (acquire after next).1 ≠ some i := by
  intro eq
  have again : acquire after next = (some i, (acquire after next).2) :=
    Prod.ext eq rfl
  have busy := (issued h).2.1
  have free := (issued again).1
  exact Bool.noConfusion (busy.symm.trans free)

theorem release_preserves (m : Bitmap capacity) (i : Id capacity) :
    set m i false i = false ∧ ∀ j, j ≠ i → set m i false j = m j := by
  exact ⟨by simp [set], fun j ne => by simp [set, ne]⟩


def reserve (m : Bitmap capacity) (i : Id capacity) : Bool × Bitmap capacity :=
  if m i then (false, m) else (true, set m i true)

theorem reserve_conflict (m : Bitmap capacity) (i : Id capacity) :
    reserve m i = (false, m) ↔ m i = true := by
  simp [reserve]

theorem reserve_excludes {m after : Bitmap capacity} {i : Id capacity}
    (h : reserve m i = (true, after)) (cursor : Nat) :
    m i = false ∧ after i = true ∧ (acquire after cursor).1 ≠ some i ∧
    ∀ j, j ≠ i → after j = m j := by
  unfold reserve at h
  split at h
  · cases h
  · rename_i free
    cases h
    refine ⟨by simpa using free, by simp [set], ?_, fun j ne => by simp [set, ne]⟩
    intro same
    have again := issued (Prod.ext same rfl :
      acquire (set m i true) cursor = (some i, (acquire (set m i true) cursor).2))
    simp [set] at again

/-- The fixed task suffix is reserved even between two occupants. -/
theorem dynamic_task {m after : Bitmap capacity} {i : Id capacity} {dynamic : Nat}
    (width : capacity ≤ 254) (fixed : ∀ j, dynamic < code j → m j = true)
    (h : acquire m 0 = (some i, after)) :
    0 < code i ∧ code i ≤ dynamic ∧ code i < 255 ∧
    ∀ j, dynamic < code j → after j = true := by
  obtain ⟨free, _, others⟩ := issued h
  have range := in_range i
  have dyn : code i ≤ dynamic := by
    apply Nat.le_of_not_gt
    intro bad
    have := fixed i bad
    simp [free] at this
  refine ⟨range.1, dyn, by omega, ?_⟩
  intro j hj
  rw [others j (by intro eq; subst j; omega)]
  exact fixed j hj

end Fireball.IdBitmap
