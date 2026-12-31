import Std

/-! Derived tables for a fixed configuration. Sizes include any required
    padding. Service indices distinguish instances even within one role.
    Logical indices are dense. The physical table excludes platform reservations. -/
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

/-- A placed prefix is closed under dependencies. Coverage is checked separately. -/
structure OrderedPrefix (deps : Nat → List Nat) (order : List Nat) : Prop where
  unique : order.Nodup
  closed : ∀ u ∈ order, ∀ d ∈ deps u, d ∈ order ∧ d ≠ u
  earlier : order.Pairwise (fun u later => later ∉ deps u)

/-- Append one unplaced row whose dependencies are already placed. -/
private theorem OrderedPrefix.extend {deps : Nat → List Nat} {xs : List Nat} {u : Nat}
    (ok : OrderedPrefix deps xs) (fresh : u ∉ xs) (ready : ∀ d ∈ deps u, d ∈ xs) :
    OrderedPrefix deps (xs ++ [u]) := by
  constructor
  · simp [List.nodup_append, ok.unique]
    exact fun _ mem eq => fresh (eq ▸ mem)
  · intro a ha d hd
    simp only [List.mem_append, List.mem_singleton] at ha ⊢
    rcases ha with old | rfl
    · exact ⟨.inl (ok.closed a old d hd).1, (ok.closed a old d hd).2⟩
    · exact ⟨.inl (ready d hd), fun h => fresh (h ▸ ready d hd)⟩
  · refine List.pairwise_append.mpr ⟨ok.earlier, by simp, ?_⟩
    intro a ha b hb edge
    simp only [List.mem_singleton] at hb
    exact fresh (hb ▸ (ok.closed a ha b edge).1)

/-- The registry is independent of the proposed output. Permutation preserves
    multiplicities, so a duplicate input cannot yield a unique output. -/
structure StartOrder (deps : Nat → List Nat) (registry order : List Nat)
    : Prop extends OrderedPrefix deps order where
  complete : registry.Perm order

private def place (deps : Nat → List Nat) : Nat → List Nat → List Nat → Option (List Nat)
  | _, [], placed => some placed
  | 0, _ :: _, _ => none
  | fuel + 1, u :: us, placed =>
    let pending := u :: us
    match pending.find? (fun a => (deps a).all placed.contains) with
    | none => none
    | some a =>
      if a ∈ placed then none else place deps fuel (pending.erase a) (placed ++ [a])

def generate (deps : Nat → List Nat) (registry : List Nat) :=
  place deps registry.length registry []

private theorem place_sound (deps : Nat → List Nat) (fuel : Nat) (pending placed result : List Nat)
    (ok : OrderedPrefix deps placed) (h : place deps fuel pending placed = some result) :
    StartOrder deps (placed ++ pending) result := by
  induction fuel generalizing pending placed with
  | zero =>
    cases pending with
    | nil => simp [place] at h; subst result; exact ⟨ok, by simp⟩
    | cons => simp [place] at h
  | succ fuel ih =>
    cases pending with
    | nil => simp [place] at h; subst result; exact ⟨ok, by simp⟩
    | cons u us =>
      simp only [place] at h
      split at h
      · contradiction
      next a found =>
        split at h
        · contradiction
        next fresh =>
          have picked := List.find?_some found
          have ready := List.all_eq_true.mp picked
          have step := ih _ _ (ok.extend fresh (by simpa using ready)) h
          refine ⟨step.toOrderedPrefix, ?_⟩
          have moved := (List.perm_cons_erase (List.mem_of_find?_eq_some found)).append_left placed
          apply moved.trans
          simpa only [List.append_assoc, List.singleton_append] using step.complete

theorem generate_sound {deps : Nat → List Nat} {registry order : List Nat}
    (h : generate deps registry = some order) : StartOrder deps registry order :=
  place_sound deps registry.length registry [] order ⟨by simp, by simp, by simp⟩ h

theorem reject_duplicate (deps : Nat → List Nat) (registry : List Nat) (dup : ¬registry.Nodup) :
    generate deps registry = none := by
  cases h : generate deps registry with
  | none => rfl
  | some order =>
    have ok := generate_sound h
    exact (dup (ok.complete.symm.nodup ok.unique)).elim

theorem reject_missing (deps : Nat → List Nat) (registry : List Nat) (u d : Nat)
    (row : u ∈ registry) (edge : d ∈ deps u) (missing : d ∉ registry) :
    generate deps registry = none := by
  cases h : generate deps registry with
  | none => rfl
  | some order =>
    have ok := generate_sound h
    have mem := (ok.closed u (ok.complete.mem_iff.mp row) d edge).1
    exact (missing (ok.complete.mem_iff.mpr mem)).elim

/-- Every member of a cycle needs another member first. This also covers a self-loop. -/
theorem reject_cycle (deps : Nat → List Nat) (registry cycle : List Nat)
    (nonempty : ∃ u ∈ registry, u ∈ cycle)
    (loop : ∀ u ∈ cycle, ∃ d ∈ deps u, d ∈ cycle) :
    generate deps registry = none := by
  cases h : generate deps registry with
  | none => rfl
  | some order =>
    have ok := generate_sound h
    obtain ⟨u, row, member⟩ := nonempty
    cases first : order.find? cycle.contains with
    | none =>
      have absent := List.find?_eq_none.mp first u (ok.complete.mem_iff.mp row)
      simp [member] at absent
    | some a =>
      have inside := List.find?_some first
      obtain ⟨d, edge, back⟩ := loop a (by simpa using inside)
      obtain ⟨mem, ne⟩ := ok.closed a (List.mem_of_find?_eq_some first) d edge
      obtain ⟨_, before, after, splitAt, absent⟩ := List.find?_eq_some_iff_append.mp first
      have sorted := ok.earlier
      rw [splitAt] at mem sorted
      rcases List.mem_append.mp mem with prior | later
      · have bad := absent d prior
        simp [back] at bad
      · have late := (List.mem_cons.mp later).resolve_left ne
        exact ((List.pairwise_cons.mp (List.pairwise_append.mp sorted).2.1).1 d late edge).elim

-- Core (1) must survive generation even when UART (0) is declared last.
example : generate (fun u => if u = 1 then [0] else []) [1, 0] = some [0, 1] := by decide

/-- At any position in the reverse traversal, every user of the current
    provider belongs to the prefix already traversed. -/
theorem StartOrder.users_before_provider {deps : Nat → List Nat} {order : List Nat}
    {registry : List Nat} (ok : StartOrder deps registry order)
    {done rest : List Nat} {sid u : Nat}
    (atRow : order.reverse = done ++ sid :: rest)
    (row : u ∈ order) (edge : sid ∈ deps u) : u ∈ done := by
  have rev : order.reverse.Pairwise (fun a b => a ∉ deps b) :=
    List.pairwise_reverse.mpr ok.earlier
  have mem := List.mem_reverse.mpr row
  rw [atRow] at rev mem
  rcases List.mem_append.mp mem with prior | later
  · exact prior
  rcases List.mem_cons.mp later with same | afterRow
  · exact False.elim ((ok.closed u row sid edge).2 same.symm)
  exact False.elim ((List.pairwise_cons.mp (List.pairwise_append.mp rev).2.1).1 u afterRow edge)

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

/-- TEST-CFG-10: physical IDs need not be contiguous. Validate the emitted
    table independently of the allocator's choice of preferred numbers. -/
def validChannels (c : Config) (capacity : Nat) (reserved slots : List Nat) : Prop :=
  slots.length = c.services ∧ slots.Nodup ∧
    ∀ p ∈ slots, p < capacity ∧ p ∉ reserved

theorem physical_round_trip {c : Config} {capacity s r ch : Nat} {reserved slots : List Nat}
    (valid : validChannels c capacity reserved slots) (allowed : lookup c s r = some ch) :
    ∃ p, slots[ch]? = some p ∧ p < capacity ∧ p ∉ reserved ∧ slots.idxOf p = s := by
  obtain ⟨length, distinct, usable⟩ := valid
  obtain ⟨edge, rfl⟩ := (lookup_exact c s r ch).mp allowed
  have bound : s < slots.length := by
    rw [length]
    exact ((exact_edges c s r).mp edge).1
  have hp := usable slots[s] (List.getElem_mem bound)
  exact ⟨slots[s], List.getElem?_eq_getElem bound, hp.1, hp.2, distinct.idxOf_getElem s bound⟩

/- D1. Only the host configuration contributes rows. Publication is a separate
   observation of the manager's current receiver, never input to compilation. -/
namespace Registry

structure Entry where
  uri : String
  role : Nat
  channel : Nat

def compile (input : List Entry) :=
  input.mergeSort fun a b => decide (a.uri ≤ b.uri)

theorem generated (input : List Entry) :
    (compile input).Perm input ∧
    (compile input).Pairwise (fun a b => a.uri ≤ b.uri) := by
  refine ⟨List.mergeSort_perm _ _, ?_⟩
  simpa [compile] using List.pairwise_mergeSort (le := fun a b : Entry => decide (a.uri ≤ b.uri))
    (by simp only [decide_eq_true_eq]; exact fun _ _ _ => Std.le_trans)
    (by simp only [Bool.or_eq_true, decide_eq_true_eq]; exact fun _ _ => Std.le_total) input

/-- Logical service number is the row position. This models the result of
    exact lookup independently of the implementation's search algorithm. -/
def find {α : Type} [BEq α] (rows : List Entry) (key : Entry → α) (x : α) :=
  rows[(rows.map key).idxOf x]?

theorem find_exact {α : Type} [BEq α] [LawfulBEq α] (input : List Entry)
    (key : Entry → α) (unique : (input.map key).Nodup) (x : α) (e : Entry) :
    find (compile input) key x = some e ↔ e ∈ input ∧ key e = x := by
  have perm := (generated input).1
  have nodup := (perm.map key).nodup_iff.mpr unique
  rw [← perm.mem_iff, find, List.getElem?_eq_some_iff]
  constructor
  · rintro ⟨h, rfl⟩
    refine ⟨List.getElem_mem h, ?_⟩
    have bound : (List.map key (compile input)).idxOf x < (List.map key (compile input)).length :=
      by simpa using h
    simpa only [List.getElem_map] using List.getElem_idxOf bound
  · rintro ⟨mem, rfl⟩
    obtain ⟨i, hi, rfl⟩ := List.getElem_of_mem mem
    have pos := nodup.idxOf_getElem i (by simpa using hi)
    simp only [List.getElem_map] at pos
    simp [pos, hi]

theorem roundtrip (input : List Entry) (names : (input.map Entry.uri).Nodup)
    (ids : (input.map Entry.channel).Nodup) (uri : String) (e : Entry)
    (hit : find (compile input) Entry.uri uri = some e) :
    find (compile input) Entry.channel e.channel = some e ∧ e.uri = uri := by
  obtain ⟨mem, eq⟩ := (find_exact _ _ names _ _).mp hit
  exact ⟨(find_exact _ _ ids _ _).mpr ⟨mem, rfl⟩, eq⟩

def resolve (c : Config) (input : List Entry) (uri : String) (r : Nat)
    (receiver : String → Option Nat) : Option Nat :=
  if (receiver uri).isSome then
    let rows := compile input
    (lookup c ((rows.map Entry.uri).idxOf uri) r).bind (fun i => (rows.map Entry.channel)[i]?)
  else none

theorem published_exact (c : Config) (input : List Entry) (uri : String) (r p : Nat)
    (receiver : String → Option Nat) :
    let rows := compile input
    let s := (rows.map Entry.uri).idxOf uri
    resolve c input uri r receiver = some p ↔
      (receiver uri).isSome ∧ (s,r) ∈ routes c ∧ (rows.map Entry.channel)[s]? = some p := by
  intro rows s
  simp only [resolve, lookup, exact_edges, s, rows]
  split <;> simp [*] <;> split <;> simp_all

/-- Derive the permission rows from the sorted destinations. -/
def policy (input : List Entry) (roles : Nat) (allow : Nat → Nat → Bool) : Config :=
  let rows := compile input
  ⟨rows.length, roles, fun i r => rows[i]?.any (fun e => allow r e.role)⟩

theorem authorized (input : List Entry) (names : (input.map Entry.uri).Nodup)
    (roles : Nat) (allow : Nat → Nat → Bool) (e : Entry) (mem : e ∈ input)
    (r p : Nat) (live : String → Option Nat) :
    resolve (policy input roles allow) input e.uri r live = some p ↔
      (live e.uri).isSome ∧ r < roles ∧ allow r e.role = true ∧ e.channel = p := by
  have found := (find_exact _ _ names e.uri e).mpr ⟨mem, rfl⟩
  unfold find at found
  obtain ⟨bound, rowEq⟩ := List.getElem?_eq_some_iff.mp found
  refine (published_exact _ _ _ _ _ _).trans ?_
  simp [exact_edges, policy, bound, rowEq, and_assoc]

theorem routed_uri {c : Config} {input : List Entry} {uri : String} {r p : Nat}
    {receiver : String → Option Nat} (names : (input.map Entry.uri).Nodup)
    (hit : resolve c input uri r receiver = some p) :
    ∃ e ∈ input, e.uri = uri ∧ e.channel = p := by
  have slot := ((published_exact _ _ _ _ _ _).mp hit).2.2
  rw [List.getElem?_map, Option.map_eq_some_iff] at slot
  obtain ⟨e, found, val⟩ := slot
  obtain ⟨mem, eq⟩ := (find_exact input Entry.uri names uri e).mp found
  exact ⟨e, mem, eq, val⟩

/-- For an allowed service, reserve a single physical channel independently
    of sender role and receiver identity. This includes a restart after stop. -/
theorem restart (c : Config) (input : List Entry) (uri : String) (r cap : Nat)
    (reserved : List Nat)
    (valid : validChannels c cap reserved ((compile input).map Entry.channel))
    (ok : (((compile input).map Entry.uri).idxOf uri, r) ∈ routes c) :
    ∃ p, p < cap ∧ p ∉ reserved ∧
      ∀ live, resolve c input uri r live = if (live uri).isSome then some p else none := by
  obtain ⟨p, slot, bound, free, _⟩ := physical_round_trip valid
    ((lookup_exact _ _ _ _).mpr ⟨ok, rfl⟩)
  refine ⟨p, bound, free, fun live => ?_⟩
  split
  · exact (published_exact _ _ _ _ _ _).mpr ⟨by assumption, ok, slot⟩
  · simp [resolve, *]

end Registry

-- Local fixture: stdout, stdin, monotonic, realtime, control.
-- Roles in this projection: runtime, core service, debugger.
private def fixture : Config := ⟨5, 3, fun s r => !(s == 4 && r == 1)⟩

example : validChannels fixture 7 [2, 4] [0, 1, 5, 3, 6] := by
  unfold validChannels
  decide
example : ¬ validChannels fixture 7 [2, 4] [0, 1, 2, 3, 6] := by
  unfold validChannels
  decide

example : (routes fixture).length = 14 ∧ (channels fixture).length = 5 := by decide
example : (List.range 3).map (fun r => lookup fixture 3 r) =
    [some 3, some 3, some 3] := by decide
example : base [1536, 512] 1 = 1536 ∧ base [1536, 512] 2 = 2048 := by decide

/-- TEST-CFG-18. A word count is checked before converting to u32 bytes. -/
theorem stack_bytes_iff (words : Nat) :
    (0 < words ∧ words ≤ 0x3fffffff) ↔ (0 < 4 * words ∧ 4 * words ≤ 0xffffffff) := by
  omega

theorem operand_capacity (values words : Nat) (fits : words ≤ 0x3fffffff)
    (wide : 2 * values ≤ words) :
    8 * values ≤ 4 * words ∧ 4 * words ≤ 0xffffffff := by
  omega

end Fireball.StaticConfig
