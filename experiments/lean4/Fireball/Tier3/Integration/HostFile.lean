import Fireball.Tier2.Syscall.Wasi
import Fireball.Tier3.Platform.HostFile

namespace Fireball.Tier3

namespace HostFile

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
