namespace Fireball.Tier2.AddressSpace

/- Stage 3 shares one packed word and one cache across all three FCs. -/
namespace Stage3

def pack (id page flags owner : Nat) :=
  id * 1048576 + page * 4096 + flags * 256 + owner

theorem roundtrip (id page flags owner : Nat) (a : id < 4096) (b : page < 256)
    (c : flags < 16) (d : owner < 256) :
    let w := pack id page flags owner
    w < 2^32 ∧ w / 1048576 = id ∧ w / 4096 % 256 = page ∧
    w / 256 % 16 = flags ∧ w % 256 = owner := by
  simp only [pack]
  omega

structure Span where
  base : Nat
  bytes : Nat

def readByte (s : Span) (ram : Nat → Nat) (i : Nat) :=
  if i < s.bytes then ram (s.base + i) else 0

def store (s : Span) (ram data : Nat → Nat) :=
  fun a => if s.base ≤ a ∧ a < s.base + s.bytes then data (a - s.base) else ram a

abbrev Bytes := Nat → Nat

structure BulkOps where
  read : Span → Bytes → Bytes
  write : Span → Bytes → Bytes → Bytes

/-- A scalar read returns the sampled word and the resulting device state. -/
structure MemoryOps where
  fixedWidth : Option Nat
  read : Span → Nat → Bytes → Nat × Bytes
  write : Span → Nat → Bytes → Nat → Bytes
  bulk : Option BulkOps

def littleEndian (data : Bytes) : Nat → Nat
  | 0 => 0
  | n + 1 => littleEndian data n + data n % 256 * 256^n

def bufferOps : MemoryOps where
  fixedWidth := none
  read s w ram := (littleEndian (readByte s ram) w, ram)
  write s _ ram value := store s ram (fun i => value / 256^i % 256)
  bulk := some ⟨readByte, store⟩

def scalarAllowed (ops : MemoryOps) (offset width : Nat) : Bool :=
  [1, 2, 4, 8].contains width && match ops.fixedWidth with
  | none => true
  | some n => width == n && offset % n == 0

structure Backing where
  base : Nat
  size : Nat
  padded : Bool
  firstVpn : Nat
  ops : MemoryOps

structure Entry where
  vpn : Nat
  word : Nat
  ctx : Backing

def Entry.offset (e : Entry) := e.word / 4096 % 256 * 4096
def Entry.base (e : Entry) := e.ctx.base + e.offset
def Entry.count (e : Entry) := min 4096 (e.ctx.size - e.offset)
def Entry.padded (e : Entry) := e.ctx.padded

abbrev Table := Nat → Option Nat
abbrev Memory := Nat → Option Backing
abbrev Cache := Nat → Option Entry

def decode (mem : Memory) (vpn word : Nat) : Option Entry := do
  let b ← mem (word / 1048576)
  let page := word / 4096 % 256
  let off := page * 4096
  guard (b.firstVpn + page = vpn ∧ off < b.size)
  return ⟨vpn, word, b⟩

theorem second_page (mem : Memory) (b : Backing) (h : mem 1 = some b)
    (size : b.size = 6000) :
    (decode mem (b.firstVpn + 1) (pack 1 1 14 7)).map (fun e => (e.base, e.count)) =
      some (b.base + 4096, 1904) := by
  simp [decode, pack, h, size, guard, Entry.base, Entry.offset, Entry.count]

def index (vpn mask : Nat) :=
  let t := vpn ^^^ (vpn >>> 10)
  (t ^^^ (t >>> 5)) &&& mask

theorem fc_indices : [index 0xD0000 31, index 0xE0000 31, index 0xF0000 31] =
    [26, 28, 30] := by decide

def walk (t : Table) (m : Memory) (v : Nat) := (t v).bind (decode m v)
def lookup (t : Table) (m : Memory) (c : Cache) (mask v : Nat) : Option Entry :=
  match c (index v mask) with
  | some e => if e.vpn = v then some e else walk t m v
  | none => walk t m v

def Coherent (t : Table) (m : Memory) (c : Cache) (mask : Nat) :=
  ∀ v e, c (index v mask) = some e → e.vpn = v → walk t m v = some e

theorem lookup_eq (t : Table) (m : Memory) (c : Cache) (mask v : Nat)
    (h : Coherent t m c mask) : lookup t m c mask v = walk t m v := by
  unfold lookup
  split
  · split
    · exact (h _ _ (by assumption) (by assumption)).symm
    · rfl
  · rfl

def refill (c : Cache) (mask v : Nat) (e : Option Entry) : Cache :=
  fun i => if i = index v mask then e else c i

theorem refill_coherent (t : Table) (m : Memory) (c : Cache) (mask v : Nat)
    (h : Coherent t m c mask) : Coherent t m (refill c mask v (walk t m v)) mask := by
  intro u e hit tag
  simp only [refill] at hit
  split at hit
  · have original := hit
    unfold walk at hit
    cases ht : t v with
    | none => simp [ht] at hit
    | some w =>
      cases hm : m (w / 1048576) with
      | none => simp [ht, decode, hm] at hit
      | some b =>
        simp [ht, decode, hm, guard] at hit
        split at hit
        · simp at hit
          subst e
          simp only at tag
          rw [← tag]
          exact original
        · contradiction
  · exact h u e hit tag

-- A conflicting refill evicts the old translation even when both pages are live.
theorem collision_walk (t : Table) (m : Memory) (c : Cache) (mask a b : Nat) (e : Entry)
    (aliasIndex : index a mask = index b mask) (distinct : a ≠ b) (tag : e.vpn = b) :
    lookup t m (refill c mask b (some e)) mask a = walk t m a := by
  simp [lookup, refill, aliasIndex, tag, Ne.symm distinct]

theorem lookup_after_refills (t : Table) (m : Memory) (mask v : Nat) (pages : List Nat)
    (c : Cache) (h : Coherent t m c mask) :
    lookup t m (pages.foldl (fun acc u => refill acc mask u (walk t m u)) c) mask v =
      walk t m v := by
  induction pages generalizing c with
  | nil => exact lookup_eq t m c mask v h
  | cons u rest ih => exact ih _ (refill_coherent t m c mask u h)

def revoke (t : Table) (v : Nat) : Table := fun u => if u = v then none else t u

theorem after_revoke (t : Table) (m : Memory) (c : Cache) (mask v : Nat) :
    lookup (revoke t v) m (refill c mask v none) mask v = none := by
  simp [lookup, refill, walk, revoke]

theorem revoke_coherent (t : Table) (m : Memory) (c : Cache) (mask v : Nat)
    (h : Coherent t m c mask) : Coherent (revoke t v) m (refill c mask v none) mask := by
  intro u e hit tag
  by_cases eq : index u mask = index v mask
  · simp [refill, eq] at hit
  have diff : u ≠ v := fun huv => eq (by rw [huv])
  simpa [walk, revoke, diff] using h u e (by simpa [refill, eq] using hit) tag

/-- ID zero is the one live HAL buffer per runtime. Hardware addresses
come from the driver. PTE capacity and the VPN must be available first. -/
structure Domain where
  table : Table
  memory : Memory
  cache : Cache
  mask : Nat

/-- Static device description. The reference profile exposes one page per device.
    Domain.memory models live translations, not the platform's immutable description. -/
structure Device where
  id : Nat
  backing : Backing
  mayRead : Bool
  mayWrite : Bool

structure Rights where
  read : Bool
  write : Bool

def Rights.flags (p : Rights) := 8 + (if p.read then 4 else 0) + (if p.write then 2 else 0)

theorem flags_range (p : Rights) : p.flags < 16 := by
  unfold Rights.flags
  split <;> split <;> decide

def Device.valid (d : Device) :=
  let b := d.backing
  (if d.id = 0 then b.firstVpn / 65536 == 13 && b.padded
   else b.firstVpn / 65536 == 15 && !b.padded) &&
  decide (d.id < 4096 ∧ 0 < b.size ∧ b.size ≤ 4096 ∧ b.base + b.size ≤ 2^32)

/-- Only the issuer can publish this mapping. The scheduler supplies current. -/
def lendDevice (r : Domain) (room : Bool) (d : Device) (current : Option Nat) (p : Rights) :
    Option Domain :=
  let task := current.getD 0
  let vpn := d.backing.firstVpn
  if room ∧ d.valid ∧ (r.memory d.id).isNone ∧ (r.table vpn).isNone ∧
      0 < task ∧ task < 255 ∧ (p.read ∨ p.write ∨ d.id = 0) ∧
      (p.read → d.mayRead) ∧ (p.write → d.mayWrite) then
    some { r with
      table := fun v => if v = vpn then some (pack d.id 0 p.flags task) else r.table v
      memory := fun i => if i = d.id then some d.backing else r.memory i
      cache := refill r.cache r.mask vpn none }
  else none

/-- TEST-HAL-28. Directions are fixed at map time. Only a successful,
    nonempty RX completion publishes data to the borrower. -/
inductive HalDirection where
  | tx | rx

inductive HalPhase where
  | preparing | empty | readable | busy (direction : HalDirection)

def HalDirection.initial : HalDirection → HalPhase
  | .tx => .preparing
  | .rx => .empty

def halDevice (vpn base size : Nat) (d : HalDirection) : Device :=
  ⟨0, ⟨base, size, true, vpn, bufferOps⟩, true, d.initial matches .preparing⟩

def HalPhase.rights : HalPhase → Rights
  | .preparing => ⟨true, true⟩
  | .readable => ⟨true, false⟩
  | .empty | .busy _ => ⟨false, false⟩

def HalPhase.begin : HalPhase → HalDirection → Option HalPhase
  | .preparing, .tx => some (.busy .tx)
  | .empty, .rx | .readable, .rx => some (.busy .rx)
  | _, _ => none

def HalPhase.finish (ok : Bool) (count : Nat) : HalPhase → Option HalPhase
  | .busy .tx => some .preparing
  | .busy .rx => some (if ok ∧ 0 < count then .readable else .empty)
  | _ => none

theorem hal_direction_fixed (d : HalDirection) (ok : Bool) (count : Nat) :
    d.initial.begin d = some (.busy d) ∧
    d.initial.begin (match d with | .tx => .rx | .rx => .tx) = none ∧
    (HalPhase.busy d).begin d = none ∧
    (HalPhase.busy d).finish ok count = some (if d matches .rx then
      if ok ∧ 0 < count then .readable else .empty else .preparing) := by
  cases d <;> exact ⟨rfl, rfl, rfl, rfl⟩

theorem hal_begin_closed (p : HalPhase) (d : HalDirection) :
    (p.begin d = some (.busy d) ↔
      (p = .preparing ∧ d = .tx) ∨ ((p = .empty ∨ p = .readable) ∧ d = .rx)) ∧
    (HalPhase.busy d).rights = ⟨false, false⟩ ∧
    (HalPhase.busy d).begin .tx = none ∧ (HalPhase.busy d).begin .rx = none := by
  cases p <;> cases d <;> simp [HalPhase.begin, HalPhase.rights]

theorem hal_rx_publication (ok : Bool) (count : Nat) :
    (HalPhase.busy .rx).finish ok count = some .readable ↔ ok ∧ 0 < count := by
  simp [HalPhase.finish, Nat.pos_iff_ne_zero]

def lendHal (r : Domain) (room : Bool) (current : Option Nat) (vpn base size : Nat)
    (direction : HalDirection) :=
  lendDevice r room (halDevice vpn base size direction) current direction.initial.rights

theorem busy (r : Domain) (d : Device) (b : Backing) (held : r.memory d.id = some b)
    (room : Bool) (current : Option Nat) (p : Rights) :
    lendDevice r room d current p = none := by simp [lendDevice, held]

theorem no_room (r : Domain) (d : Device) (current : Option Nat) (p : Rights) :
    lendDevice r false d current p = none := by simp [lendDevice]

theorem missing_actor (r : Domain) (room : Bool) (d : Device) (p : Rights) :
    lendDevice r room d none p = none := by simp [lendDevice]

private theorem published_lookup (r : Domain) (b : Backing) (i w : Nat)
    (id : w / 1048576 = i) (page : w / 4096 % 256 = 0) (size : 0 < b.size) :
    lookup (fun v => if v = b.firstVpn then some w else r.table v)
      (fun k => if k = i then some b else r.memory k)
      (refill r.cache r.mask b.firstVpn none) r.mask b.firstVpn =
      some ⟨b.firstVpn, w, b⟩ := by
  simp [lookup, refill, walk, decode, id, page, size, guard]

theorem device_translation (r next : Domain) (room : Bool) (task : Nat) (d : Device) (p : Rights)
    (lent : lendDevice r room d (some task) p = some next) :
    lookup next.table next.memory next.cache next.mask d.backing.firstVpn =
      some ⟨d.backing.firstVpn, pack d.id 0 p.flags task, d.backing⟩ ∧
    next.memory d.id = some d.backing ∧ 0 < task ∧ task < 255 ∧
    (p.read → d.mayRead) ∧ (p.write → d.mayWrite) ∧
    next.table d.backing.firstVpn = some (pack d.id 0 p.flags task) ∧ d.id < 4096 := by
  simp only [lendDevice, Option.getD_some] at lent
  split at lent
  · rename_i pre
    rcases pre with ⟨_, valid, _, _, pos, bound, _, rd, wr⟩
    simp only [Device.valid, Bool.and_eq_true, decide_eq_true_eq] at valid
    have packed := roundtrip d.id 0 p.flags task valid.2.1 (by decide) (flags_range p)
      (Nat.lt_trans bound (by decide : 255 < 256))
    cases lent
    exact ⟨published_lookup r d.backing d.id (pack d.id 0 p.flags task)
      packed.2.1 packed.2.2.1 valid.2.2.1, ite_eq_left rfl, pos, bound, rd, wr, ite_eq_left rfl, valid.2.1⟩
  · contradiction

theorem hal_translation (r next : Domain) (room : Bool) (task vpn base size : Nat)
    (d : HalDirection) (lent : lendHal r room (some task) vpn base size d = some next) :
    lookup next.table next.memory next.cache next.mask vpn =
      some ⟨vpn, pack 0 0 d.initial.rights.flags task, ⟨base, size, true, vpn, bufferOps⟩⟩ ∧
    next.memory 0 = some ⟨base, size, true, vpn, bufferOps⟩ := by
  have h := device_translation r next room task (halDevice vpn base size d) d.initial.rights lent
  exact ⟨h.1, h.2.1⟩

/-- A phase change replaces only the access bits and drops the old cached
    translation. The caller has checked the active borrower and handle. -/
def setHalPhase (r : Domain) (vpn task : Nat) (phase : HalPhase) : Domain :=
  { r with
    table := fun v => if v = vpn then some (pack 0 0 phase.rights.flags task) else r.table v
    cache := refill r.cache r.mask vpn none }

theorem hal_phase_lookup (r : Domain) (b : Backing) (task : Nat) (p : HalPhase)
    (bound : task < 255) (present : r.memory 0 = some b) (size : 0 < b.size) :
    let next := setHalPhase r b.firstVpn task p
    lookup next.table next.memory next.cache next.mask b.firstVpn =
      some ⟨b.firstVpn, pack 0 0 p.rights.flags task, b⟩ := by
  have packed := roundtrip 0 0 p.rights.flags task (by decide) (by decide)
    (flags_range p.rights) (Nat.lt_trans bound (by decide : 255 < 256))
  simp [setHalPhase, lookup, refill, walk, decode, packed.2.1, packed.2.2.1, present, size, guard]

/-- Return or synchronous exit before the scheduler reuses the task slot. -/
def endDeviceLoan (r : Domain) (d : Device) (task : Nat) : Domain :=
  let vpn := d.backing.firstVpn
  match r.table vpn with
  | some w =>
    if task ≠ 0 ∧ w % 256 = task ∧ w / 1048576 = d.id then
      { r with table := revoke r.table vpn
               memory := fun i => if i = d.id then none else r.memory i
               cache := refill r.cache r.mask vpn none }
    else r
  | none => r

theorem exit_invalidates (r : Domain) (d : Device) (task w : Nat)
    (present : r.table d.backing.firstVpn = some w)
    (active : task ≠ 0 ∧ w % 256 = task ∧ w / 1048576 = d.id) :
    let next := endDeviceLoan r d task
    next.memory d.id = none ∧
    lookup next.table next.memory next.cache next.mask d.backing.firstVpn = none := by
  simp [endDeviceLoan, present, active.1, active.2.1, active.2.2, after_revoke]

/-- Even a cache refilled during the loan cannot authorize a reused task ID. -/
theorem reclaim_after_lend (r live : Domain) (room : Bool) (task : Nat) (d : Device)
    (p : Rights) (cache : Cache) (lent : lendDevice r room d (some task) p = some live) :
    let after := endDeviceLoan { live with cache := cache } d task
    after.memory d.id = none ∧
    lookup after.table after.memory after.cache after.mask d.backing.firstVpn = none := by
  obtain ⟨_, _, pos, bound, _, _, present, limit⟩ := device_translation r live room task d p lent
  have packed := roundtrip d.id 0 p.flags task limit (by decide) (flags_range p)
    (Nat.lt_trans bound (by decide : 255 < 256))
  exact exit_invalidates { live with cache := cache } d task (pack d.id 0 p.flags task)
    present ⟨Nat.ne_of_gt pos, packed.2.2.2.2, packed.2.1⟩

/-- The two standard streams using HAL. Stderr goes directly to printk.
    None denotes a violated runtime invariant, never a WASI errno.
    The synchronous I/O body supplies its errno and may refill the cache. -/
inductive Stdio where
  | stdin | stdout

def Stdio.direction : Stdio → HalDirection
  | .stdin => .rx
  | .stdout => .tx

def stdio (r : Domain) (current : Option Nat) (base size : Nat) (stream : Stdio)
    (io : Stdio → Domain → Nat × Cache) : Option (Nat × Domain) := do
  let task ← current
  if (r.memory 0).isSome then return (6, r)
  let live ← lendHal r true (some task) 0xD0000 base size stream.direction
  let (errno, cache) := io stream live
  return (errno, endDeviceLoan { live with cache := cache } (halDevice 0xD0000 base size stream.direction) task)

theorem stdio_missing_actor (r : Domain) (base size : Nat) (stream : Stdio)
    (io : Stdio → Domain → Nat × Cache) :
    lendHal r true none 0xD0000 base size stream.direction = none ∧ stdio r none base size stream io = none :=
  ⟨missing_actor _ _ _ _, rfl⟩

theorem stdio_busy (r : Domain) (task base size : Nat) (stream : Stdio)
    (io : Stdio → Domain → Nat × Cache) (b : Backing) (held : r.memory 0 = some b) :
    stdio r (some task) base size stream io = some (6, r) := by simp [stdio, held]

theorem stdio_releases (r live : Domain) (task base size : Nat) (stream : Stdio)
    (io : Stdio → Domain → Nat × Cache) (free : r.memory 0 = none)
    (lent : lendHal r true (some task) 0xD0000 base size stream.direction = some live) :
    ∃ after, stdio r (some task) base size stream io = some ((io stream live).1, after) ∧
      after.memory 0 = none ∧ lookup after.table after.memory after.cache after.mask 0xD0000 = none := by
  let d := halDevice 0xD0000 base size stream.direction
  refine ⟨endDeviceLoan {live with cache := (io stream live).2} d task, ?_, ?_⟩
  · simp [stdio, free, lent, d]
  · exact reclaim_after_lend r live true task d stream.direction.initial.rights (io stream live).2 lent

theorem other_exit_preserves (r : Domain) (d : Device) (task w : Nat)
    (present : r.table d.backing.firstVpn = some w) (other : w % 256 ≠ task) :
    endDeviceLoan r d task = r := by simp [endDeviceLoan, present, other]

def permissionDivisor (write : Bool) := if write then 512 else 1024

def access (e : Entry) (task off width : Nat) (write : Bool) : Option Span :=
  let owner := e.word % 256
  let perm := permissionDivisor write
  if e.word / 2048 % 2 = 1 ∧ e.word / perm % 2 = 1 ∧
     (owner = 0 ∨ (owner = task ∧ owner < 255)) ∧ off + width ≤ 4096 ∧
     (e.padded ∨ off + width ≤ e.count) then
    some ⟨e.base + min off e.count, min width (e.count - off)⟩
  else none

theorem other_denied (e : Entry) (task off width : Nat) (write : Bool)
    (owned : e.word % 256 ≠ 0) (other : e.word % 256 ≠ task) :
    access e task off width write = none := by simp [access, owned, other]

theorem device_other_denied (d : Device) (p : Rights) (owner task off width : Nat)
    (valid : 0 < owner ∧ owner < 255) (other : task ≠ owner) (write : Bool) :
    access ⟨d.backing.firstVpn, pack d.id 0 p.flags owner, d.backing⟩ task off width write = none := by
  apply other_denied <;> simp only [pack] <;> omega

theorem read_only_device (d : Device) (owner task off width : Nat) (valid : owner < 255) :
    access ⟨d.backing.firstVpn, pack d.id 0 12 owner, d.backing⟩ task off width true = none := by
  have bit : pack d.id 0 12 owner / 512 % 2 = 0 := by unfold pack; omega
  simp [access, permissionDivisor, bit]

theorem hal_phase_access (b : Backing) (task off width : Nat) (p : HalPhase) (write : Bool)
    (valid : task < 255) (padded : b.padded = true) (inside : off + width ≤ 4096) :
    (access ⟨b.firstVpn, pack 0 0 p.rights.flags task, b⟩ task off width write).isSome =
      (if write then p.rights.write else p.rights.read) := by
  cases p <;> cases write <;>
    simp [access, HalPhase.rights, Rights.flags, pack, permissionDivisor, Entry.padded, padded, inside] <;>
    omega

theorem span_bound (e : Entry) (task off width : Nat) (write : Bool) (s : Span)
    (ok : access e task off width write = some s) :
    s.base + s.bytes ≤ e.base + e.count ∧ s.bytes ≤ width ∧ off + width ≤ 4096 := by
  simp only [access] at ok
  split at ok
  · cases ok
    simp only
    omega
  · contradiction

theorem padding (e : Entry) (task off width : Nat) (write : Bool) (s : Span)
    (ok : access e task off width write = some s) (past : e.count ≤ off)
    (ram data : Nat → Nat) (i : Nat) : readByte s ram i = 0 ∧ store s ram data = ram := by
  have z : s.bytes = 0 := by
    simp only [access] at ok
    split at ok
    · cases ok
      simp [Nat.sub_eq_zero_of_le past]
    · contradiction
  simp [readByte, z]
  funext a
  simp [store, z]
  omega

structure Endpoint where
  ops : MemoryOps
  span : Span
  width : Nat

def translate (t : Table) (m : Memory) (c : Cache) (mask task a width : Nat)
    (write : Bool) (bulk := false) : Option Endpoint := do
  let e ← lookup t m c mask (a / 4096)
  if (if bulk then e.ctx.ops.bulk.isSome else scalarAllowed e.ctx.ops (e.offset + a % 4096) width) then
    guard (13 ≤ a / 0x10000000 ∧ a / 0x10000000 ≤ 15)
    let s ← access e task (a % 4096) width write
    return ⟨e.ctx.ops, s, width⟩
  else none

theorem unsupported_bulk (t : Table) (m : Memory) (c : Cache) (mask task a width : Nat)
    (write : Bool) (e : Entry) (hit : lookup t m c mask (a / 4096) = some e)
    (unsupported : e.ctx.ops.bulk = none) :
    translate t m c mask task a width write true = none := by
  simp [translate, hit, unsupported]

def dispatch (ep : Option Endpoint) (ram : Bytes) (data : Option Nat) :=
  ep.map fun e => match data with
    | none => e.ops.read e.span e.width ram
    | some value => (0, e.ops.write e.span e.width ram value)

/-- One example register samples the old word and clears it on read. -/
def clearOnRead : MemoryOps :=
  { bufferOps with fixedWidth := some 4, bulk := none
                   read := fun s w ram => ((bufferOps.read s w ram).1, store s ram (fun _ => 0)) }

theorem register_width (off width : Nat) :
    scalarAllowed clearOnRead off width = true ↔ width = 4 ∧ off % 4 = 0 := by
  simp [scalarAllowed, clearOnRead]
  intro h
  simp [h]

theorem invalid_register_access (t : Table) (m : Memory) (c : Cache) (mask task a width : Nat)
    (write : Bool) (e : Entry) (hit : lookup t m c mask (a / 4096) = some e)
    (reg : e.ctx.ops = clearOnRead) (bad : width ≠ 4 ∨ a % 4 ≠ 0) :
    translate t m c mask task a width write = none := by
  have denied : scalarAllowed clearOnRead (e.offset + a % 4096) width ≠ true := by
    rw [ne_eq, register_width]
    unfold Entry.offset
    omega
  simp [translate, hit, reg, denied]

theorem sample_before_clear (s : Span) (ram : Bytes) :
    dispatch (some ⟨clearOnRead, s, 4⟩) ram none =
      some (littleEndian (readByte s ram) 4, store s ram (fun _ => 0)) := by rfl

theorem cached_dispatch (t : Table) (m : Memory) (c : Cache) (mask task a width : Nat)
    (h : Coherent t m c mask) (ram : Bytes) (data : Option Nat) :
    dispatch (translate t m c mask task a width data.isSome) ram data =
    dispatch (translate t m (fun _ => none) mask task a width data.isSome) ram data := by
  have cold : Coherent t m (fun _ => none) mask := by simp [Coherent]
  simp only [translate, lookup_eq t m c mask _ h, lookup_eq t m _ mask _ cold]

theorem revoked_dispatch (t : Table) (m : Memory) (c : Cache) (mask task a width : Nat)
    (ram : Bytes) (data : Option Nat) :
    dispatch (translate (revoke t (a / 4096)) m (refill c mask (a / 4096) none)
      mask task a width data.isSome) ram data = none := by
  simp [translate, after_revoke, dispatch]

def vdma (dst src : Option Endpoint) (ram : Bytes) : Option Bytes := do
  let d ← dst
  let s ← src
  let dest ← d.ops.bulk
  let source ← s.ops.bulk
  return dest.write d.span ram (source.read s.span ram)

theorem preflight (ep : Option Endpoint) (ram : Bytes) :
    vdma none ep ram = none ∧ vdma ep none ram = none := by cases ep <;> exact ⟨rfl, rfl⟩

theorem no_bulk (e other : Endpoint) (ram : Bytes) (h : e.ops.bulk = none) :
    vdma (some e) (some other) ram = none ∧ vdma (some other) (some e) ram = none := by
  cases hb : other.ops.bulk <;> simp [vdma, h, hb]

theorem vdma_buffer (d s : Span) (ram : Bytes) (a : Nat) :
    (vdma (some ⟨bufferOps, d, d.bytes⟩) (some ⟨bufferOps, s, s.bytes⟩) ram).map (fun r => r a) =
      some (if d.base ≤ a ∧ a < d.base + d.bytes then
        if a - d.base < s.bytes then ram (s.base + (a - d.base)) else 0
      else ram a) := by rfl

/-- Even an empty transfer validates the addressed bytes, without invoking a leaf. -/
def transfer (t : Table) (m : Memory) (c : Cache) (mask task dst src len : Nat)
    (ram : Bytes) : Option Bytes := do
  let d ← translate t m c mask task dst (max len 1) true true
  let s ← translate t m c mask task src (max len 1) false true
  if len = 0 then some ram else vdma (some d) (some s) ram

theorem empty_transfer (t : Table) (m : Memory) (c : Cache) (mask task dst src : Nat)
    (ram : Bytes) :
    transfer t m c mask task dst src 0 ram =
      if (translate t m c mask task dst 1 true true).isSome &&
         (translate t m c mask task src 1 false true).isSome then some ram else none := by
  unfold transfer
  rw [show max 0 1 = 1 by rfl]
  cases translate t m c mask task dst 1 true true <;>
    cases translate t m c mask task src 1 false true <;> rfl

theorem cached_transfer (t : Table) (m : Memory) (c : Cache) (mask task dst src len : Nat)
    (h : Coherent t m c mask) (ram : Bytes) :
    transfer t m c mask task dst src len ram =
    transfer t m (fun _ => none) mask task dst src len ram := by
  have cold : Coherent t m (fun _ => none) mask := by simp [Coherent]
  simp only [transfer, translate, lookup_eq t m c mask _ h, lookup_eq t m _ mask _ cold]

end Stage3

end Fireball.Tier2.AddressSpace
