import Fireball.Foundation.IdBitmap

/-! TEST-CFG-16. Device registration and timer subscriptions use separate
    namespaces. URI comparison is exact even within a hash bucket. -/
namespace Fireball.HalIds
open Fireball.IdBitmap

variable {capacity : Nat}

abbrev Registry (n : Nat) := String → Option (Id n)

def bind (r : Registry capacity) (used : Bitmap capacity) (uri : String) (i : Id capacity) : Option (Registry capacity) :=
  match r uri with
  | some existing => if existing = i then some r else none
  | none => if used i then none
            else some (fun name => if name = uri then some i else r name)

def Unique (r : Registry capacity) : Prop :=
  ∀ u v i, r u = some i → r v = some i → u = v

theorem bind_unique {r next : Registry capacity} {uri : String} {i : Id capacity}
    {used : Bitmap capacity} (marked : ∀ name id, r name = some id → used id = true)
    (unique : Unique r) (ok : bind r used uri i = some next) :
    Unique next ∧ next uri = some i ∧ ∀ name j, r name = some j → next name = some j := by
  unfold bind at ok
  split at ok
  · rename_i old found
    split at ok
    · cases ok
      subst old
      exact ⟨unique, found, fun _ _ => id⟩
    · cases ok
  · rename_i vacant
    split at ok
    · cases ok
    · rename_i unused
      cases ok
      refine ⟨?_, by simp, ?_⟩
      · intro u v j a b
        dsimp only at a b
        split at a <;> split at b
        · simp_all
        · cases a
          exact (unused (marked v _ b)).elim
        · cases b
          exact (unused (marked u _ a)).elim
        · exact unique u v j a b
      · intro name j old
        dsimp only
        split
        · subst name; simp [vacant] at old
        · exact old

def pack (i : Id capacity) (gen : Nat) := gen * 65536 + code i

theorem poll_roundtrip (i : Id capacity) (gen : Nat)
    (width : capacity ≤ 65535) (valid : 1 ≤ gen ∧ gen ≤ 65535) :
    pack i gen < 4294967296 ∧ pack i gen / 65536 = gen ∧ pack i gen % 65536 = code i := by
  have := in_range i
  unfold pack
  omega

def successor (gen : Nat) := if gen = 65535 then 1 else gen + 1

theorem drop_invalidates (i : Id capacity) (gen : Nat) (valid : 1 ≤ gen ∧ gen ≤ 65535) :
    1 ≤ successor gen ∧ successor gen ≤ 65535 ∧ pack i (successor gen) ≠ pack i gen := by
  unfold pack successor
  split <;> omega

/-- The pending IPC records the subscription instance. The public handle
    can wrap while the HAL task waits. -/
structure Subscription where
  handle : Nat
  instanceId : Nat
  deadline : Nat

def completes (pending live : Subscription) (now : Nat) : Prop :=
  pending.instanceId = live.instanceId ∧ live.deadline ≤ now

theorem wait_after_reuse (old : Subscription) (replacement deadline now : Nat)
    (fresh : replacement ≠ old.instanceId) :
    ¬ completes old ⟨old.handle, replacement, deadline⟩ now := by
  exact fun h => fresh h.1.symm

end Fireball.HalIds
