import Fireball.Tier1.Core.Execution
import Fireball.Tier2.Memory.Devices

namespace Fireball.Tier2

namespace AddressSpace.Stage3

theorem hal_yield_preserves {E : Type} (limit next : Nat)
    (f : Tier1.Coos.Execution.Frame (Domain × HalPhase) E) :
    (Tier1.Coos.Execution.step limit f (.transfer .yieldTask next)).managed = f.managed := rfl

end AddressSpace.Stage3

end Fireball.Tier2
