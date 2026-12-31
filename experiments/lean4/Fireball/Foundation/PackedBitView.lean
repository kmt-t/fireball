/-! PackedBitView. Positions are bit offsets, bounds are exclusive. -/
namespace Fireball.PackedBitView

def Valid (bytes bits origin count : Nat) : Prop :=
  (bits = 1 ∨ bits = 2 ∨ bits = 4) ∧ origin % bits = 0 ∧
    origin + count * bits ≤ 8 * bytes

variable {bytes bits origin count : Nat}

theorem slice_valid (h : Valid bytes bits origin count)
    {first last : Nat} (ordered : first ≤ last) (bounded : last ≤ count) :
    Valid bytes bits (origin + first * bits) (last - first) := by
  obtain ⟨width, aligned, fits⟩ := h
  exact ⟨width, by rcases width with rfl | rfl | rfl <;> omega,
    by rcases width with rfl | rfl | rfl <;> omega⟩

theorem element_fits (h : Valid bytes bits origin count) {i : Nat} (hi : i < count) :
    (origin + i * bits) / 8 < bytes ∧ (origin + i * bits) % 8 + bits ≤ 8 := by
  obtain ⟨width, aligned, fits⟩ := h
  rcases width with rfl | rfl | rfl <;> omega

theorem disjoint {i j : Nat} (lt : i < j) :
    origin + i * bits + bits ≤ origin + j * bits := by
  rw [Nat.add_assoc, ← Nat.succ_mul]
  exact Nat.add_le_add_left (Nat.mul_le_mul_right bits lt) origin

example : Valid 2 2 6 5 := by unfold Valid; omega
end Fireball.PackedBitView
