import Fireball.Tier1.Core.StaticConfig

namespace Fireball.Tier3

/-! The HAL occupies a contiguous block of physical channel numbers. One URI
    table supplies both the registration order and the driver bindings. -/
namespace HalRoute

structure Wiring where
  uris : List String
  base : Nat
  roles : Nat
  allow : Nat → Nat → Bool
  driver : String → Option Nat

def config (w : Wiring) : StaticConfig.Config := ⟨w.uris.length, w.roles, w.allow⟩

def resolve (w : Wiring) (uri : String) (sender : Nat) : Option Nat :=
  (StaticConfig.lookup (config w) (w.uris.idxOf uri) sender).map (w.base + ·)

def dispatch (w : Wiring) (channel : Nat) : Option Nat := do
  if channel < w.base then none else
    let service ← StaticConfig.destination (config w) (channel - w.base)
    let uri ← w.uris[service]?
    w.driver uri

-- In the stdio profile a one-based HAL handle h selects device h-1.
-- Check each selected URI against the independent driver index at composition.
def irqBindings (w : Wiring) (devices : Nat) (rows : List (String × Nat)) : Prop :=
  (rows.map Prod.snd).Nodup ∧
  ∀ uri h, (uri, h) ∈ rows →
    uri ∈ w.uris ∧ w.driver uri = some h ∧ 0 < h ∧ h ≤ devices

theorem unique_source {w : Wiring} {d : Nat} {rows : List (String × Nat)}
    (valid : irqBindings w d rows) {i j : Nat} (hi : i < rows.length) (hj : j < rows.length)
    (same : rows[i].2 - 1 = rows[j].2 - 1) : i = j := by
  have pos (k : Nat) (hk : k < rows.length) : 0 < rows[k].2 :=
    (valid.2 _ _ (List.getElem_mem hk)).2.2.1
  have pi := pos i hi
  have pj := pos j hj
  apply valid.1.eq_of_getElem_eq (by simpa using hi) (by simpa using hj)
  simp only [List.getElem_map]
  omega

/-- Authorization controls admission, never the selected channel. -/
theorem resolve_iff (w : Wiring) (uri : String) (sender ch : Nat) :
    resolve w uri sender = some ch ↔
      uri ∈ w.uris ∧ sender < w.roles ∧ w.allow (w.uris.idxOf uri) sender = true ∧
      w.base + w.uris.idxOf uri = ch := by
  simp [resolve, StaticConfig.lookup, config, List.idxOf_lt_length_iff, and_assoc]

theorem driver_for_lookup {w : Wiring} {uri : String} {sender ch : Nat}
    (h : resolve w uri sender = some ch) : dispatch w ch = w.driver uri := by
  obtain ⟨mem, role, allowed, rfl⟩ := (resolve_iff w uri sender ch).mp h
  have bound := List.idxOf_lt_length_of_mem mem
  have logical : StaticConfig.lookup (config w) (w.uris.idxOf uri) sender =
      some (w.uris.idxOf uri) := by simp [StaticConfig.lookup, config, bound, role, allowed]
  have link := (StaticConfig.round_trip logical).2
  simp [dispatch, link, List.getElem?_eq_getElem bound, List.getElem_idxOf bound]
  intro impossible
  omega

theorem outside_block (w : Wiring) (ch : Nat)
    (outside : ch < w.base ∨ w.base + w.uris.length ≤ ch) : dispatch w ch = none := by
  by_cases early : ch < w.base
  · simp [dispatch, early]
  · have beyond : (StaticConfig.channels (config w)).length ≤ ch - w.base := by
      rw [StaticConfig.channel_count]
      change w.uris.length ≤ _
      omega
    simp [dispatch, early, StaticConfig.destination, List.getElem?_eq_none beyond]

private def clocks : Wiring :=
  ⟨["monotonic", "realtime"], 18, 3, fun _ _ => true,
    fun uri => if uri = "monotonic" then some 3 else if uri = "realtime" then some 4 else none⟩

example : (List.range 3).map (fun role =>
    (resolve clocks "realtime" role).bind (dispatch clocks)) =
      [some 4, some 4, some 4] := by decide

open StaticConfig.Tasks

/-- The first D builtin slots follow driver order, independent of physical
    channel placement. Control follows the drivers, then optional debug. -/
def receiver (p : Layout) (d : Nat) (fits : d < p.builtin) (i : Fin d) : Nat :=
  slot (p := p) (.builtin ⟨i.val, Nat.lt_trans i.isLt fits⟩)

theorem dedicated {p : Layout} {d : Nat} (fits : d < p.builtin) (i j : Fin d) :
    receiver p d fits i = receiver p d fits j ↔ i = j := by
  constructor
  · intro eq
    have same := unique (p := p) (.builtin ⟨i.val, Nat.lt_trans i.isLt fits⟩)
      (.builtin ⟨j.val, Nat.lt_trans j.isLt fits⟩) eq
    simpa [Fin.ext_iff] using same
  · rintro rfl
    rfl

/-- A successful URI lookup identifies exactly the prebound driver row.
    The URI order of the router need not match the driver's slot order. -/
theorem direct_binding {p : Layout} {drivers routes : List StaticConfig.Registry.Entry}
    (fits : drivers.length < p.builtin) (i : Fin drivers.length)
    (names : (routes.map StaticConfig.Registry.Entry.uri).Nodup)
    (wired : drivers[i] ∈ routes) {c : StaticConfig.Config} {r ch : Nat}
    {live : String → Option Nat}
    (hit : StaticConfig.Registry.resolve c routes drivers[i].uri r live = some ch) :
    ch = drivers[i].channel ∧
      ∀ j : Fin drivers.length, receiver p _ fits i = receiver p _ fits j → drivers[i] = drivers[j] := by
  have found := (StaticConfig.Registry.find_exact _ _ names drivers[i].uri drivers[i]).mpr ⟨wired, rfl⟩
  have physical := ((StaticConfig.Registry.published_exact _ _ _ _ _ _).mp hit).2.2
  unfold StaticConfig.Registry.find at found
  rw [List.getElem?_map, found] at physical
  refine ⟨(Option.some.inj physical).symm, ?_⟩
  intro j eq
  rw [(dedicated fits i j).mp eq]

theorem receiver_capacity (p : Layout) (drivers debug runtime : Nat)
    (built : p.builtin = drivers + 1 + debug) :
    runtime ≤ p.dynamic ↔ drivers + 1 + debug + p.services + runtime ≤ p.capacity := by
  rw [runtime_fits, built]

end HalRoute

namespace WasiClock

inductive Query where
  | time
  | resolution

structure Binding where
  realtime : Option Nat
  monotonic : Nat

def handle (clocks : Binding) : Nat → Option Nat
  | 0 => clocks.realtime
  | 1 => some clocks.monotonic
  | _ => none

theorem wired (id : Nat) (role : Nat) (valid : id < 2) (allowed : role < 3) :
    handle ⟨some 4, 3⟩ id = (HalRoute.resolve HalRoute.clocks
      (if id = 0 then "realtime" else "monotonic") role).bind
        (HalRoute.dispatch HalRoute.clocks) := by
  have ids : id = 0 ∨ id = 1 := by omega
  have roles : role = 0 ∨ role = 1 ∨ role = 2 := by omega
  rcases ids with rfl | rfl <;> rcases roles with rfl | rfl | rfl <;> decide

-- The HAL observation is fixed for a single call. Independent calls can differ.
abbrev Read := Nat → Query → Option UInt64
abbrev Store (M : Type) := UInt64 → Option M

variable (clocks : Binding)

def run {M : Type} (binding : Binding) (read : Read) (id : Nat) (q : Query) (store : Store M) :
    Except Nat M := do
  if id ≥ 2 then throw 28
  let some h := handle binding id | throw 58
  let some value := read h q | throw 21
  let some next := store value | throw 21
  return next

theorem invalid {M : Type} (read : Read) (id : Nat) (q : Query) (store : Store M)
    (bad : 2 ≤ id) : run clocks read id q store = .error 28 := by
  simp [run, bad]
  rfl

theorem no_rtc {M : Type} (read : Read) (mono : Nat) (q : Query) (store : Store M) :
    run ⟨none, mono⟩ read 0 q store = .error 58 := by rfl

theorem output {M : Type} (read : Read) (id h : Nat) (q : Query) (store : Store M)
    (valid : handle clocks id = some h) :
    run clocks read id q store = match (read h q).bind store with
      | none => .error 21
      | some next => .ok next := by
  have bound : ¬ id ≥ 2 := by
    intro bad
    obtain ⟨n, rfl⟩ : ∃ n, id = n + 2 := ⟨id - 2, by omega⟩
    simp [handle] at valid
  unfold run
  simp only [bound, ↓reduceIte, valid]
  cases read h q with
  | none => simp; rfl
  | some v => cases saved : store v <;> simp [saved] <;> rfl

theorem same_sample {M : Type} (read : Read) (id h : Nat) (q : Query)
    (ram shm : Store M) (v : UInt64) (a b : M)
    (valid : handle clocks id = some h) (sample : read h q = some v)
    (ra : ram v = some a) (sh : shm v = some b) :
    run clocks read id q ram = .ok a ∧ run clocks read id q shm = .ok b := by
  simp [output clocks read id h q _ valid, sample, ra, sh]

end WasiClock

end Fireball.Tier3
