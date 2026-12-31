import Fireball.Tier2.Observability.Events
import Fireball.Tier3.Plugins.GuestProfiler

namespace Fireball.Tier3

namespace GuestProfiler

open Fireball.Tier2.RuntimeObservability in
def fanout (hz : Nat) (clock : Nat → Nat) (reads : Nat) (source : Option Nat)
    (est jit clockEstimated : Bool) : Time × Nat × Nat :=
  let (tick, next) := stamp clock reads source
  let estimated := est || (source.isNone && clockEstimated)
  (encode (hz + 1) (some tick) estimated jit, tick % period, next)

open Fireball.Tier2.RuntimeObservability in
theorem fanout_time (hz : Nat) (clock : Nat → Nat) (reads : Nat) (source : Option Nat)
    (est jit clockEstimated : Bool) :
    let (ring, profile, next) := fanout hz clock reads source est jit clockEstimated
    profile = ring.tick % period ∧
    ring.tick = source.getD (clock reads) % (period * period) ∧
    ring.valid = true ∧ ring.jit = jit ∧
    ring.estimated = (if source.isSome then est else est || clockEstimated) ∧
    next = reads + (if source.isSome then 0 else 1) := by
  have width : (2:Nat)^64 = period * period := by decide
  cases source <;> simp [fanout, stamp, supplied_time, width, Nat.mod_mod_of_dvd _ (Nat.dvd_mul_right period period)]

end GuestProfiler

end Fireball.Tier3
