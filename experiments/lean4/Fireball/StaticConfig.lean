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

namespace Tasks

/-- Builtins (including debug), service rows and the dynamic pool. -/
structure Layout where
  capacity : Nat
  builtin : Nat
  services : Nat
  fits : builtin + services ≤ capacity

def Layout.dynamic (p : Layout) := p.capacity - (p.builtin + p.services)

inductive Owner (p : Layout) where
  | builtin (index : Fin p.builtin)
  | service (index : Fin p.services)
  | runtime (index : Fin p.dynamic)

def slot {p : Layout} : Owner p → Nat
  | .builtin i => p.capacity - i.val
  | .service i => p.capacity - p.builtin - i.val
  | .runtime i => i.val + 1

theorem runtime_fits (p : Layout) (n : Nat) :
    n ≤ p.dynamic ↔ p.builtin + p.services + n ≤ p.capacity := by
  have := p.fits
  unfold Layout.dynamic
  omega

theorem valid {p : Layout} (x : Owner p) : 1 ≤ slot x ∧ slot x ≤ p.capacity := by
  have := p.fits
  have hd : p.dynamic = p.capacity - (p.builtin + p.services) := rfl
  cases x <;> simp only [slot] <;> omega

theorem unique {p : Layout} (x y : Owner p) (same : slot x = slot y) : x = y := by
  have := p.fits
  have hd : p.dynamic = p.capacity - (p.builtin + p.services) := rfl
  cases x <;> cases y <;> simp only [slot] at same <;>
    simp [Fin.ext_iff] <;> omega

/-- No holes between the three regions, including empty regions. -/
theorem covers (p : Layout) (id : Nat) (lo : 1 ≤ id) (hi : id ≤ p.capacity) :
    ∃ x : Owner p, slot x = id := by
  by_cases b : p.capacity - id < p.builtin
  · exact ⟨.builtin ⟨p.capacity - id, b⟩, by simp only [slot]; omega⟩
  by_cases s : p.capacity - id < p.builtin + p.services
  · exact ⟨.service ⟨p.capacity - p.builtin - id, by omega⟩, by simp only [slot]; omega⟩
  · exact ⟨.runtime ⟨id - 1, by unfold Layout.dynamic; omega⟩, by simp only [slot]; omega⟩

/-- Only one occupant per service. The old execution must release its
    reservation before the timer or replacement takes it. -/
inductive Occupant where
  | vacant | execution | timer

def occupied {p : Layout} (i : Fin p.services) : Occupant → Option Nat
  | .vacant => none
  | .execution | .timer => some (slot (.service i : Owner p))

theorem reuse (p : Layout) (i : Fin p.services) :
    occupied (p := p) i .execution = occupied (p := p) i .timer ∧
    occupied (p := p) i .vacant = none := ⟨rfl, rfl⟩

example : let p : Layout := ⟨5, 3, 2, by decide⟩
          slot (.builtin ⟨2, by decide⟩ : Owner p) = 3 ∧
          slot (.service ⟨0, by decide⟩ : Owner p) = 2 ∧
          slot (.service ⟨1, by decide⟩ : Owner p) = 1 ∧ p.dynamic = 0 := by decide

end Tasks

namespace Service

/-- Presence of the two bindings in a registry row, before validation. -/
inductive Entry where
  | missing | single | factory | ambiguous
  deriving DecidableEq

def accepts (entry : Entry) (delays : List Nat) : Bool :=
  match entry with
  | .factory => true
  | .single => delays.isEmpty
  | _ => false

/-- A single binding supplies attempt zero only. A factory supplies the
    construction procedure for each attempt, not a guarantee it will succeed. -/
def supplies (entry : Entry) (attempt : Nat) : Prop :=
  entry = .factory ∨ (entry = .single ∧ attempt = 0)

theorem covers_attempts (entry : Entry) (delays : List Nat) :
    accepts entry delays = true ↔ ∀ n, n ≤ delays.length → supplies entry n := by
  constructor
  · intro ok n bound
    cases entry <;> cases delays <;> simp_all [accepts, supplies]
  · intro all
    have first := all 0 (Nat.zero_le _)
    cases delays with
    | nil => cases entry <;> simp_all [accepts, supplies]
    | cons d rest =>
      have again := all 1 (by simp)
      clear all
      cases entry <;> simp_all [accepts, supplies]

theorem restart_requires_factory (entry : Entry) (delay : Nat) (rest : List Nat)
    (ok : accepts entry (delay :: rest) = true) : entry = .factory := by
  have again := (covers_attempts entry _).mp ok 1 (by simp)
  simpa [supplies] using again

theorem registry_coverage (rows : List (Entry × List Nat))
    (valid : rows.all (fun row => accepts row.1 row.2) = true)
    (row : Entry × List Nat) (member : row ∈ rows) :
    ∀ n, n ≤ row.2.length → supplies row.1 n :=
  (covers_attempts _ _).mp (List.all_eq_true.mp valid row member)

example : accepts .single [] = true ∧ accepts .single [0] = false ∧
    accepts .factory [0, 5] = true ∧ accepts .missing [] = false ∧
    accepts .ambiguous [] = false := by decide

end Service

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
