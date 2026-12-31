import Fireball.Foundation.IdBitmap

/-! Loans share a single bitmap across SHM and HAL buffers. -/
namespace Fireball.LoanIds
open Fireball.IdBitmap

def Fits (capacity bytes slots : Nat) : Prop :=
  min bytes slots + 1 ≤ capacity ∧ capacity ≤ 65535

def storageBytes (capacity : Nat) := ((bitmapBytes capacity + 2 + 3) / 4) * 4
def defaultCapacity := 64

theorem storage_bound :
    Fits defaultCapacity 1024 4 ∧ bitmapBytes defaultCapacity = 8 ∧
    storageBytes defaultCapacity = 12 := by
  unfold Fits
  decide

variable {capacity : Nat}

theorem fits_u16 {bytes slots : Nat} (cfg : Fits capacity bytes slots) (i : Id capacity) :
    code i ≤ 65535 := Nat.le_trans (in_range i).2.1 cfg.2

/-- The TS SHM selector stores the ID above the unsigned slot field. -/
theorem shm_roundtrip {bytes slots : Nat} (cfg : Fits capacity bytes slots)
    (i : Id capacity) (slot : Fin 65536) :
    let handle := code i * 65536 + slot.val
    handle < 4294967296 ∧ handle / 65536 = code i ∧ handle % 65536 = slot.val := by
  have := fits_u16 cfg i
  dsimp
  omega

/-- Grant can replace an in-flight reservation even with no spare IDs. -/
theorem reissue_possible (m : Bitmap capacity) (i : Id capacity) (cursor : Nat) :
    ∃ j after, acquire (set m i false) cursor = (some j, after) := by
  have room : acquire (set m i false) cursor ≠ (none, set m i false) := by
    intro h
    have := (exhausted _ _).mp h i
    simp [IdBitmap.set] at this
  unfold acquire at *
  split <;> simp_all

/-- Each live SHM block, including one in flight, and the single HAL loan
    account for at most one reservation each. Below that bound there is room. -/
theorem admission {bytes slots : Nat} (cfg : Fits capacity bytes slots)
    (m : Bitmap capacity) (cursor : Nat)
    (demand : ((List.finRange capacity).filter m).length < min bytes slots + 1) :
    ∃ i after, acquire m cursor = (some i, after) := by
  have room : acquire m cursor ≠ (none, m) := by
    intro h
    have full := (exhausted _ _).mp h
    have all : (List.finRange capacity).filter m = List.finRange capacity :=
      List.filter_eq_self.mpr (fun i _ => full i)
    rw [all, List.length_finRange] at demand
    exact Nat.not_lt_of_ge cfg.1 demand
  unfold acquire at *
  split <;> simp_all

end Fireball.LoanIds
