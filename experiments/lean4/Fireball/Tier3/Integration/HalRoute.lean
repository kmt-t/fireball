import Fireball.Tier2.Vsoc.Interrupt
import Fireball.Tier3.Platform.HalRoute

namespace Fireball.Tier3

namespace HalRoute

theorem bound_source {w : Wiring} {d h : Nat} {rows : List (String × Nat)} {uri : String}
    (valid : irqBindings w d rows) (selected : (uri, h) ∈ rows) :
    w.driver uri = some h ∧
    Tier2.VirqSource.dispatch d (256 + (h - 1)) (h - 1) = [0, 1, 5 + (h - 1)] := by
  obtain ⟨_, wired, positive, bound⟩ := valid.2 uri h selected
  exact ⟨wired, Tier2.VirqSource.device_chain _ _ (by omega)⟩

end HalRoute

end Fireball.Tier3
