import Std

/-! Derived tables for a fixed configuration. Sizes include any required
    padding. Service indices distinguish instances even within one role.
    Channel numbers below are dense logical indices before platform reservations. -/
namespace Fireball.StaticConfig

def base (sizes : List Nat) (i : Nat) := (sizes.take i).sum

theorem within (sizes : List Nat) (i : Nat) : base sizes i ≤ sizes.sum := by
  have e := congrArg List.sum (List.take_append_drop i sizes)
  rw [List.sum_append] at e
  unfold base
  omega

theorem end_offset {sizes : List Nat} {i : Nat} (h : i < sizes.length) :
    base sizes i + sizes[i] = base sizes (i+1) := by
  unfold base
  rw [List.take_add_one, List.getElem?_eq_getElem h, List.sum_append]
  simp

theorem separate {sizes : List Nat} {i j : Nat} (hi : i < sizes.length) (lt : i < j) :
    base sizes i + sizes[i] ≤ base sizes j := by
  rw [end_offset hi]
  have bound := within (sizes.take j) (i + 1)
  simpa [base, List.take_take, Nat.min_eq_left lt] using bound

abbrev Edge := Nat × Nat -- service index, authenticated sender role

structure Config where
  services : Nat
  roles : Nat
  allow : Nat → Nat → Bool

def senders (c : Config) (s : Nat) := (List.range c.roles).filter (c.allow s)

def row (c : Config) (s : Nat) : List Edge := (senders c s).map (s, ·)

def routes (c : Config) := (List.range c.services).flatMap (row c)

theorem count (c : Config) :
    (routes c).length = ((List.range c.services).map (fun s => (senders c s).length)).sum := by
  simp [routes, List.length_flatMap, row]

theorem exact_edges (c : Config) (s r : Nat) :
    (s, r) ∈ routes c ↔ s < c.services ∧ r < c.roles ∧ c.allow s r = true := by
  simp [routes, row, senders, List.mem_flatMap, List.mem_map]

theorem unique_edges (c : Config) : (routes c).Nodup := by
  apply List.pairwise_flatMap.mpr
  constructor
  · intro s _
    apply List.pairwise_map.mpr
    have h : (senders c s).Nodup := List.Pairwise.filter _ List.nodup_range
    exact h.imp (fun ne eq => ne (congrArg Prod.snd eq))
  · apply List.nodup_range.imp
    intro s t ne e he f hf eq
    obtain ⟨r, _, rfl⟩ := List.mem_map.mp he
    obtain ⟨q, _, rfl⟩ := List.mem_map.mp hf
    exact ne (congrArg Prod.fst eq)

/-- One logical channel per destination. Routes only describe permissions. -/
def channels (c : Config) := List.range c.services

def destination (c : Config) (ch : Nat) := (channels c)[ch]?

def lookup (c : Config) (s r : Nat) : Option Nat :=
  if s < c.services ∧ r < c.roles ∧ c.allow s r = true then some s else none

theorem channel_count (c : Config) : (channels c).length = c.services := by
  simp [channels]

theorem lookup_exact (c : Config) (s r ch : Nat) :
    lookup c s r = some ch ↔ (s, r) ∈ routes c ∧ s = ch := by
  simp [lookup, exact_edges]

theorem round_trip {c : Config} {s r ch : Nat} (h : lookup c s r = some ch) :
    ch < (channels c).length ∧ destination c ch = some s := by
  obtain ⟨edge, rfl⟩ := (lookup_exact c s r ch).mp h
  have hs := ((exact_edges c s r).mp edge).1
  have bound : s < (channels c).length := by simpa [channels] using hs
  exact ⟨bound, by rw [destination, List.getElem?_eq_getElem bound]; simp [channels]⟩

theorem denied {c : Config} {s r : Nat} (no : c.allow s r = false) :
    lookup c s r = none := by
  simp [lookup, no]

/-- Equal destinations share a channel across roles. Distinct destinations
remain isolated even if their target roles coincide. -/
theorem same_channel_iff {c : Config} {s t a b i j : Nat}
    (ha : lookup c s a = some i) (hb : lookup c t b = some j) :
    i = j ↔ s = t := by
  rw [← ((lookup_exact c s a i).mp ha).2, ← ((lookup_exact c t b j).mp hb).2]

-- Local fixture: stdout, stdin, monotonic, realtime, control.
-- Roles in this projection: runtime, core service, debugger.
private def fixture : Config := ⟨5, 3, fun s r => !(s == 4 && r == 1)⟩

example : (routes fixture).length = 14 ∧ (channels fixture).length = 5 := by decide
example : (List.range 3).map (fun r => lookup fixture 3 r) =
    [some 3, some 3, some 3] := by decide
example : base [1536, 512] 1 = 1536 ∧ base [1536, 512] 2 = 2048 := by decide

end Fireball.StaticConfig
