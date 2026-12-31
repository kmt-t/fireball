import Fireball.Tier1.Core.Containers
import Fireball.Tier1.Interface.Memory
import Fireball.Tier2.Loader.Link

namespace Fireball.Loader

open Fireball.Tier1

/-- A rejected import after any number of successful lookups cannot
    publish the prefix or retain reservations in the runtime arena. -/
theorem rejected_import (registry : List Provider) (before after : List Request)
    (r : Request) (bad : resolve registry r = none) (arena : BumpArena) (sizes : List Nat) :
    let result := link registry (before ++ r :: after)
    result = none ∧ Metadata.load arena sizes result.isSome = arena := by
  have failed : link registry (before ++ r :: after) = none := by
    induction before with
    | nil => simp [link, bad]
    | cons x xs ih => cases h : resolve registry x <;> simp [link, h, ih]
  exact ⟨failed, Metadata.failed_restores _ _ _ (.inr (by simp [failed]))⟩

end Fireball.Loader
