import Fireball.Foundation.Access
import Fireball.Tier1.Core.StaticConfig

namespace Fireball.Tier2

/-! The linear-memory ABI uses the shared block's little-endian KV layout.
Only the trusted binding table resolves RESOURCE handles to loan paths. -/
namespace GuestIpc

abbrev Byte := Fin 256
abbrev U32 := Fin (2^32)

structure Pair where
  key : U32
  value : U32

def word (a b c d : Byte) : U32 :=
  ⟨a.val + 256 * (b.val + 256 * (c.val + 256 * d.val)), by omega⟩

def octet (n : Nat) : Byte := ⟨n % 256, Nat.mod_lt _ (by decide)⟩

def encode : List Pair → List Byte
  | [] => []
  | p :: ps =>
    let v := p.value.val
    let k := p.key.val
    octet v :: octet (v / 256) :: octet (v / 65536) :: octet (v / 16777216) ::
    octet k :: octet (k / 256) :: octet (k / 65536) :: octet (k / 16777216) :: encode ps

def decode : List Byte → Option (List Pair)
  | [] => some []
  | a :: b :: c :: d :: e :: f :: g :: h :: rest =>
    (decode rest).map (⟨word e f g h, word a b c d⟩ :: ·)
  | _ => none

theorem word_round_trip (v : U32) :
    word (octet v.val) (octet (v.val / 256)) (octet (v.val / 65536))
      (octet (v.val / 16777216)) = v := by
  apply Fin.ext
  simp only [word, octet]
  omega

theorem encoded_size (xs : List Pair) : (encode xs).length = xs.length * 8 := by
  induction xs <;> simp [encode, *, Nat.add_mul]

theorem decode_encode (xs : List Pair) : decode (encode xs) = some xs := by
  induction xs with
  | nil => rfl
  | cons p ps ih => simp [encode, decode, word_round_trip, ih]

theorem frame_round_trip (xs : List Pair) (fits : xs.length ≤ 8) :
    (encode xs).length ≤ 64 ∧ decode (encode xs) = some xs :=
  ⟨by rw [encoded_size]; omega, decode_encode xs⟩

def resource (p : Pair) : Bool := p.key.val / 2^29 == 2

def wellTyped (p : Pair) : Bool :=
  let scope := p.key.val / 2^24
  if resource p then scope == 65 else scope < 64 && scope % 32 ≤ 3

/-- A handle indexes the issuer's record. Neither the policy nor the path
is read from the guest. The policy describes permission to transfer. -/
abbrev Bindings := U32 → Option (Access.Policy × Access.Path)

def authorized (table : Bindings) (actor : Option Nat) (p : Pair) : Bool :=
  if resource p then
    match table p.value with
    | none => false
    | some (policy, path) => Access.allows policy actor path
  else true

def accepts (table : Bindings) (actor : Option Nat) (xs : List Pair) : Bool :=
  xs.length ≤ 8 && decide (xs.map Pair.key).Nodup &&
    decide ((xs.filter resource).map Pair.value).Nodup &&
    xs.all fun p => wellTyped p && authorized table actor p

theorem resource_requires_loan {table actor xs p}
    (ok : accepts table actor xs = true) (mem : p ∈ xs) (res : resource p = true) :
    ∃ policy path, table p.value = some (policy, path) ∧
      actor = some (Access.holder policy path) ∧ Access.valid policy path = true := by
  have auth := (Bool.and_eq_true_iff.mp (List.all_eq_true.mp
    (Bool.and_eq_true_iff.mp ok).2 p mem)).2
  simp only [authorized, res, ↓reduceIte] at auth
  cases he : table p.value with
  | none => simp [he] at auth
  | some pair =>
    obtain ⟨policy, path⟩ := pair
    simp only [he] at auth
    exact ⟨policy, path, rfl, Access.authenticated auth, (Bool.and_eq_true_iff.mp auth).2⟩

theorem scalar_not_loan (table : Bindings) (actor : Option Nat) (p : Pair)
    (scalar : resource p = false) : authorized table actor p = true := by
  simp [authorized, scalar]

/-- Structural and authority checks complete before any Revoke. -/
def checkedBatch (table : Bindings) (actor : Option Nat)
    (wire : List Byte) : Option (List Pair) := do
  let xs ← decode wire
  if accepts table actor xs then some xs else none

theorem checked_frame_iff (table : Bindings) (actor : Option Nat)
    (xs : List Pair) :
    checkedBatch table actor (encode xs) = some xs ↔
      accepts table actor xs = true := by
  simp [checkedBatch, decode_encode]

theorem reject_before_transfer {S : Type} (table : Bindings) (actor : Option Nat)
    (xs : List Pair) (p : Pair) (present : p ∈ xs)
    (denied : authorized table actor p = false) (state : S) (transfer : List Pair → S → S) :
    (match checkedBatch table actor (encode xs) with
      | none => state
      | some batch => transfer batch state) = state := by
  have failed : accepts table actor xs = false := by
    cases h : accepts table actor xs with
    | false => rfl
    | true =>
      have pass := (Bool.and_eq_true_iff.mp (List.all_eq_true.mp
        (Bool.and_eq_true_iff.mp h).2 p present)).2
      simp [denied] at pass
  simp [checkedBatch, decode_encode, failed]

/-- The shared block always reserves eight words. Logical use may be smaller.
The list is the active prefix before the flat map orders it by key. -/
abbrev KvBlock := Fin 8 → Pair

def appendReply (table : Bindings) (receiver : Option Nat)
    (request extra : List Pair) : Option (List Pair) :=
  if accepts table receiver (request ++ extra)
  then some (request ++ extra) else none

theorem reply_uses_free_slots {table receiver request extra rows}
    (ok : appendReply table receiver request extra = some rows) :
    rows = request ++ extra ∧ extra.length ≤ 8 - request.length ∧
    (encode rows).length ≤ 64 ∧ (rows.map Pair.key).Nodup ∧
    (rows.filter resource |>.map Pair.value).Nodup ∧
    ∀ p ∈ rows, authorized table receiver p = true := by
  unfold appendReply at ok
  split at ok
  · rename_i pass
    cases ok
    simp only [accepts, Bool.and_eq_true, decide_eq_true_eq, List.all_eq_true] at pass
    obtain ⟨⟨⟨fits, keys⟩, loans⟩, auth⟩ := pass
    rw [List.length_append] at fits
    refine ⟨rfl, by omega, ?_, keys, loans, fun p h => (auth p h).2⟩
    rw [encoded_size, List.length_append]
    omega
  · contradiction

/-- Physical layout after ordering. The payload occupies a prefix of the
same eight slots. Unused slots are outside the published byte count. -/
def storePrefix (block : KvBlock) (ordered : List Pair) : KvBlock :=
  fun i => if h : i.val < ordered.length then ordered[i.val] else block i

theorem reply_fits_block {table receiver request extra rows}
    (ok : appendReply table receiver request extra = some rows)
    (ordered : List Pair) (order : ordered.Perm rows) (block : KvBlock) :
    (∀ i : Fin ordered.length, ∃ slot : Fin 8, slot.val = i.val ∧
      storePrefix block ordered slot = ordered[i.val]) ∧
    ∀ slot : Fin 8, ordered.length ≤ slot.val → storePrefix block ordered slot = block slot := by
  have cap := (reply_uses_free_slots ok).2.2.1
  rw [encoded_size, ← order.length_eq] at cap
  constructor
  · intro i
    refine ⟨⟨i.val, by omega⟩, rfl, ?_⟩
    simp [storePrefix, i.isLt]
  · intro slot unused
    simp [storePrefix, Nat.not_lt.mpr unused]

/-- No write or transfer occurs on a rejected extension. -/
theorem reply_rejection_preserves {S : Type} (table : Bindings) (receiver : Option Nat)
    (request extra : List Pair) (state : S) (commit : List Pair → S → S)
    (bad : accepts table receiver (request ++ extra) = false) :
    (match appendReply table receiver request extra with
      | none => state
      | some rows => commit rows state) = state := by
  simp [appendReply, bad]

/-- Grant supplies fresh handles for the reply, including receiver additions.
On cancellation use the same operation on the original, unsorted request,
with identity for slots that could not be returned. -/
def refresh (grant : U32 → U32) (p : Pair) : Pair :=
  if resource p then { p with value := grant p.value } else p

theorem refresh_scalar (grant : U32 → U32) (p : Pair) (h : resource p = false) :
    refresh grant p = p := by simp [refresh, h]

/-- Publish exactly the encoded prefix. The two result words are code and byte count. -/
def replyWire (grant : U32 → U32) (xs : List Pair) (code : U32) :=
  let payload := encode (xs.map (refresh grant))
  (payload, code, payload.length)

theorem reply_layout (grant : U32 → U32) (xs : List Pair) (code : U32)
     (fits : xs.length ≤ 8) :
    let r := replyWire grant xs code
    r.2 = (code, xs.length * 8) ∧ r.1.length ≤ 64 ∧
    decode r.1 = some (xs.map (refresh grant)) := by
  have bound := frame_round_trip (xs.map (refresh grant)) (by simpa using fits)
  exact ⟨by simp [replyWire, encoded_size], bound⟩

/-- For each returned resource the manager binds the new handle to the
sender's live path. The decoded KV presents that handle to the next call. -/
theorem reply_resource_reusable (grant : U32 → U32) (xs : List Pair) (code : U32)
    (table : Bindings) (sender : Nat) (p : Pair) (mem : p ∈ xs) (res : resource p = true)
    (policy : Access.Policy) (path : Access.Path)
    (bound : table (grant p.value) = some (policy, path))
    (owner : Access.holder policy path = sender) (live : Access.valid policy path = true) :
    ∃ rows q, decode (replyWire grant xs code).1 = some rows ∧ q ∈ rows ∧
      q.key = p.key ∧ q.value = grant p.value ∧ authorized table (some sender) q = true := by
  refine ⟨_, refresh grant p, decode_encode (xs.map (refresh grant)),
    List.mem_map.mpr ⟨p, mem, rfl⟩, ?_, ?_, ?_⟩
  · simp [refresh, res]
  · simp [refresh, res]
  · have same : resource (refresh grant p) = true := by
      simp only [refresh, res, ↓reduceIte]
      exact res
    have value : (refresh grant p).value = grant p.value := by simp [refresh, res]
    simp [authorized, same, value, bound, Access.allows, owner, live]

/-! One synchronous import. The stack starts just after argument removal.
Only the channel's accepted terminal action may publish a result. -/

structure Call where
  pending : Bool
  stack : List Nat
  output : Nat

def publish (c : Call) (errno : Nat) (out : Nat) : Call :=
  if c.pending then ⟨false, errno :: c.stack, out⟩ else c

/-- Final router errors only. A receiver with no sender still has a pending call. -/
inductive Failure where
  | denied | missing | busy | tooLarge | invalidOwnership | invalidResponse
  | cancelled | recoveryFailed

def errno : Failure → Nat
  | .denied => 63
  | .missing => 44
  | .busy => 10
  | .tooLarge => 35
  | .invalidOwnership | .invalidResponse => 28
  | .cancelled => 11
  | .recoveryFailed => 56

/-- Project one observed output word. Only success supplies a replacement. -/
def finish (c : Call) (result : Option (Except Failure Nat)) : Call :=
  match result with
  | none => c
  | some (.error e) => publish c (errno e) c.output
  | some (.ok value) => publish c 0 value

theorem failure_preserves (c : Call) (e : Failure) :
    (finish c (some (.error e))).output = c.output ∧ errno e ≠ 0 := by
  cases c with
  | mk pending stack output => cases pending <;> cases e <;> simp [finish, publish, errno]

theorem wait_preserves (c : Call) : finish c none = c := rfl

/-- The registry supplies a published destination or none. A resolved
destination still needs the caller's RBAC edge. Wiring maps logical channels
to physical slots, including any reserved prefix or holes. -/
def lookupResult (cfg : StaticConfig.Config) (wire : Nat → Nat) (role : Nat) (target : Option Nat) :
    Except Failure Nat :=
  match target with
  | none => .error .missing
  | some s =>
    match StaticConfig.lookup cfg s role with
    | none => .error .denied
    | some ch => .ok (wire ch + 1)

theorem lookup_denied (cfg : StaticConfig.Config) (wire : Nat → Nat) (s role out : Nat) (st : List Nat)
    (h : (s, role) ∉ StaticConfig.routes cfg) :
    finish ⟨true, st, out⟩ (some (lookupResult cfg wire role (some s))) =
      ⟨false, 63 :: st, out⟩ := by
  have rejected : StaticConfig.lookup cfg s role = none := by
    cases he : StaticConfig.lookup cfg s role with
    | none => rfl
    | some ch => exact False.elim (h ((StaticConfig.lookup_exact cfg s role ch).mp he).1)
  simp [lookupResult, rejected, finish, publish, errno]

theorem lookup_missing (cfg : StaticConfig.Config) (wire : Nat → Nat) (role out : Nat) (st : List Nat) :
    finish ⟨true, st, out⟩ (some (lookupResult cfg wire role none)) =
      ⟨false, 44 :: st, out⟩ := rfl

theorem lookup_allowed (cfg : StaticConfig.Config) (wire : Nat → Nat) (s role out : Nat) (st : List Nat)
    (h : (s, role) ∈ StaticConfig.routes cfg) :
    finish ⟨true, st, out⟩ (some (lookupResult cfg wire role (some s))) =
      ⟨false, 0 :: st, wire s + 1⟩ := by
  have found := (StaticConfig.lookup_exact cfg s role s).mpr ⟨h, rfl⟩
  simp [lookupResult, found, finish, publish]

/-- Guest-visible publication after the router has resolved a pending call. -/
theorem finish_error (st : List Nat) (out : Nat) (e : Failure) :
    finish ⟨true, st, out⟩ (some (.error e)) = ⟨false, errno e :: st, out⟩ := rfl

theorem finish_reply (st : List Nat) (out code : Nat) :
    finish ⟨true, st, out⟩ (some (.ok code)) = ⟨false, 0 :: st, code⟩ := rfl

/-- For the combined reply rows, admission by the sender requires precisely
distinct refreshed resource handles and authorization in the resulting table. -/
theorem replyAdmission (grant : U32 → U32) (xs : List Pair) (code : U32)
    (before after : Bindings) (receiver sender : Nat)
    (ok : accepts before (some receiver) xs = true) :
    let ys := xs.map (refresh grant)
    decode (replyWire grant xs code).1 = some ys ∧
    (accepts after (some sender) ys = true ↔
      ((ys.filter resource).map Pair.value).Nodup ∧
      ∀ p ∈ xs, resource p = true → authorized after (some sender) (refresh grant p) = true) := by
  refine ⟨decode_encode _, ?_⟩
  have key : ∀ p, (refresh grant p).key = p.key := by
    intro p
    unfold refresh
    split <;> rfl
  have typed (p : Pair) : wellTyped (refresh grant p) = wellTyped p := by
    simp [wellTyped, resource, key]
  simp only [accepts, Bool.and_eq_true, decide_eq_true_eq, List.all_eq_true] at ok ⊢
  have keys : (xs.map (refresh grant)).map Pair.key = xs.map Pair.key := by
    simp [List.map_map, Function.comp_def, key]
  rw [keys, List.length_map]
  constructor
  · exact fun h => ⟨h.1.2, fun p hp _ => (h.2 _ (List.mem_map_of_mem hp)).2⟩
  rintro ⟨unique, auth⟩
  refine ⟨⟨⟨ok.1.1.1, ok.1.1.2⟩, unique⟩, ?_⟩
  intro q hq
  obtain ⟨p,hp,rfl⟩ := List.mem_map.mp hq
  refine ⟨(typed p).trans (ok.2 p hp).1, ?_⟩
  cases h : resource p with
  | true => exact auth p hp h
  | false => simp [refresh_scalar grant p h, authorized, h]

end GuestIpc

end Fireball.Tier2
