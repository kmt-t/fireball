/-
  Fireball.Tier2: Mathlib-independent Lean 4 formal invariants for Tier 2
  ExecutionContext separated regions, single entry-point capacity check,
  monotonic localOffsets packing, vMMIO Stage 1 non-wrapping boundary check,
  and call_indirect soundness.
-/
import Fireball.Wasm
import Fireball.Tier1

namespace Fireball.Tier2

open Fireball.Wasm

/-! ### 1. Separated memory regions (Operand / Local / CallFrame non-aliasing) -/

structure Region where
  base  : Nat
  limit : Nat
  inv   : base ≤ limit

def disjoint (a b : Region) : Prop :=
  a.limit ≤ b.base ∨ b.limit ≤ a.base

theorem disjoint_symm {a b : Region} (h : disjoint a b) : disjoint b a :=
  h.symm

theorem disjoint_no_shared_addr {a b : Region} (h : disjoint a b) (addr : Nat)
    (ha : a.base ≤ addr ∧ addr < a.limit) :
    ¬(b.base ≤ addr ∧ addr < b.limit) := by
  rcases h with h1 | h2 <;> omega

namespace RuntimeStack

/-- One fixed array, measured in words or descriptors. Each nested activation
    borrows just the suffix after the deepest suspended activation. -/
def enter (limit used : Nat) : List Nat → Option Nat
  | [] => some used
  | n :: ns => if used + n ≤ limit then enter limit (used + n) ns else none

theorem nested_fits (limit used : Nat) (needs : List Nat) (valid : used ≤ limit) :
    enter limit used needs = some (used + needs.sum) ↔ used + needs.sum ≤ limit := by
  induction needs generalizing used with
  | nil => simp [enter, valid]
  | cons n ns ih =>
    simp only [enter, List.sum_cons, ← Nat.add_assoc]
    split
    · next h => exact ih _ h
    · simp; omega

/-- Writes confined to borrowed indices cannot change a suspended prefix,
    including after a trap. No copy of that prefix is required. -/
theorem suspended_prefix {α : Type} (before : Nat → α) (used limit : Nat)
    (writes : List (Nat × α))
    (inside : ∀ w ∈ writes, used ≤ w.1 ∧ w.1 < limit)
    (i : Nat) (live : i < used) :
    (writes.foldl (fun a w j => if j = w.1 then w.2 else a j) before) i = before i := by
  induction writes generalizing before with
  | nil => rfl
  | cons w ws ih =>
    have ne := Nat.ne_of_lt (Nat.lt_of_lt_of_le live (inside w (by simp)).1)
    rw [List.foldl_cons, ih _ (fun v h => inside v (List.mem_cons_of_mem _ h))]
    simp [ne]

end RuntimeStack

namespace VmHeap

open Fireball.StaticConfig

def width (bytes : Nat) := (bytes + 7) / 8 * 8

theorem padding (bytes : Nat) : bytes ≤ width bytes ∧ width bytes < bytes + 8 := by
  unfold width
  omega

/-- The manager records at most one live TCB per VM row. The row index
    selects the bytes. A task number is never used as a byte offset. -/
def leased {p : Tasks.Layout} {sizes : List Nat}
    (ledger : Fin sizes.length → Option Nat) (task : Tasks.Owner p) (vm : Fin sizes.length) :=
  ledger vm = some (Tasks.slot task)

def region (sizes : List Nat) (vm : Fin sizes.length) : Region :=
  let start := base (sizes.map width) vm.val
  ⟨start, start + sizes[vm], Nat.le_add_right _ _⟩

theorem end_bound (sizes : List Nat) (vm : Fin sizes.length) :
    (region sizes vm).limit ≤ base (sizes.map width) (vm.val + 1) := by
  have h : vm.val < (sizes.map width).length := by simp
  rw [← end_offset h, List.getElem_map]
  exact Nat.add_le_add_left (padding sizes[vm]).1 _

theorem pool_bound (sizes : List Nat) (vm : Fin sizes.length) (shm pool : Nat)
    (fits : (sizes.map width).sum + shm ≤ pool) :
    (region sizes vm).limit + shm ≤ pool := by
  have h := Nat.le_trans (end_bound sizes vm) (within (sizes.map width) (vm.val + 1))
  omega

theorem ordered (sizes : List Nat) (i j : Fin sizes.length) (lt : i.val < j.val) :
    (region sizes i).limit ≤ (region sizes j).base := by
  have h : i.val < (sizes.map width).length := by simp
  have sep := separate h lt
  rw [List.getElem_map] at sep
  exact Nat.le_trans (Nat.add_le_add_left (padding sizes[i]).1 _) sep

theorem live_tasks_disjoint {p : Tasks.Layout} (sizes : List Nat)
    (ledger : Fin sizes.length → Option Nat) (a b : Tasks.Owner p)
    (i j : Fin sizes.length) (ne : a ≠ b)
    (ha : leased (sizes := sizes) ledger a i) (hb : leased (sizes := sizes) ledger b j) :
    disjoint (region sizes i) (region sizes j) := by
  have diff : i.val ≠ j.val := by
    intro eq
    have same := Fin.ext eq
    subst j
    exact ne (Tasks.unique a b (Option.some.inj (ha.symm.trans hb)))
  rcases Nat.lt_or_gt_of_ne diff with lt | gt
  · exact Or.inl (ordered sizes i j lt)
  · exact Or.inr (ordered sizes j i gt)

example : (region [1536, 512] ⟨1, by decide⟩).base = 1536 ∧
    ([17, 33].map width).sum = 64 := by decide

end VmHeap

/-- Single entry-point capacity check guarantees every push within `maxWords` stays in range. -/
theorem entry_capacity_check_sound (opBase maxWords opLimit h : Nat)
    (hEntry : opBase + maxWords ≤ opLimit)
    (hHeight : h < maxWords) :
    opBase + h < opLimit := by
  omega

/-! ### 2. Monotonic non-overlapping `localOffsets` packing (`{LocalLayoutTable}`) -/

def packOffsetsAux (cursor : Nat) : List ValType → List (Nat × Nat) × Nat
  | [] => ([], cursor)
  | t :: rest =>
      let w := valTypeWords t
      let (tail, finalCursor) := packOffsetsAux (cursor + w) rest
      ((cursor, w) :: tail, finalCursor)

theorem packOffsetsAux_lower_bound (cursor : Nat) (ts : List ValType) :
    cursor ≤ (packOffsetsAux cursor ts).2 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
      simp only [packOffsetsAux]
      have hStep := ih (cursor + valTypeWords t)
      omega

theorem packOffsetsAux_end_le_final (cursor : Nat) (t : ValType) (rest : List ValType) :
    cursor + valTypeWords t ≤ (packOffsetsAux (cursor + valTypeWords t) rest).2 :=
  packOffsetsAux_lower_bound (cursor + valTypeWords t) rest

theorem packOffsetsAux_start_bound (cursor : Nat) (ts : List ValType) :
    ∀ r ∈ (packOffsetsAux cursor ts).1, cursor ≤ r.1 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    intro r hr
    simp only [packOffsetsAux, List.mem_cons] at hr
    rcases hr with he | ht
    · subst r
      exact Nat.le_refl _
    · exact Nat.le_trans (Nat.le_add_right _ _) (ih _ r ht)

theorem packOffsetsAux_head_disjoint_from_tail (cursor : Nat) (t : ValType) (rest : List ValType) :
    ∀ r ∈ (packOffsetsAux (cursor + valTypeWords t) rest).1, cursor + valTypeWords t ≤ r.1 :=
  packOffsetsAux_start_bound _ _

theorem packOffsetsAux_pairwise (cursor : Nat) (ts : List ValType) :
    (packOffsetsAux cursor ts).1.Pairwise (fun a b => a.1 + a.2 ≤ b.1) := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    simp only [packOffsetsAux, List.pairwise_cons]
    exact ⟨packOffsetsAux_head_disjoint_from_tail cursor t rest, ih _⟩

/-- Non-vacuity witness: `[i32, i64, f32, f64]` packs tightly into 6 words (`[0, 1, 3, 4]`). -/
example : packOffsetsAux 0 [.i32, .i64, .f32, .f64] =
    ([(0, 1), (1, 2), (3, 1), (4, 2)], 6) := by decide

/-! ### 3. vMMIO Stage 1 address space separation (Bit 31) -/

def vmmioBase : Nat := 0x80000000

def isGuestRamAddr (addr ramSize : Nat) : Bool :=
  decide (addr < vmmioBase ∧ addr < ramSize)

theorem guestRam_never_aliases_vmmio (addr ramSize : Nat)
    (h : isGuestRamAddr addr ramSize = true) :
    addr < vmmioBase ∧ addr < ramSize := by
  simpa [isGuestRamAddr] using h

namespace AddressSpace

/-- A backing identity is not a physical address. Imports repeat the identity.
    The runtime checks high addresses with the same task and operation. -/
structure Runtime where
  binding : Nat → Nat
  size : Nat → Nat
  window : Nat
  device : Nat → Nat → Bool → Nat → Option Nat

inductive Target where
  | linear (backing offset : Nat)
  | mapped (destination : Nat)

def resolve (r : Runtime) (m task : Nat) (write : Bool) (a width : Nat) : Option Target :=
  if a < vmmioBase then
    let b := r.binding m
    if a + width ≤ min vmmioBase (min r.window (r.size b)) then some (.linear b a) else none
  else (r.device task a write width).map Target.mapped

theorem shared_vmmio (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (high : vmmioBase ≤ a) :
    resolve r m task write a width = resolve r n task write a width := by
  simp [resolve, Nat.not_lt.mpr high]

theorem imported_alias (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (same : r.binding m = r.binding n) :
    resolve r m task write a width = resolve r n task write a width := by
  simp [resolve, same]

theorem distinct_backings (r : Runtime) (m n task : Nat) (write : Bool) (a width : Nat)
    (low : a < vmmioBase) (ne : r.binding m ≠ r.binding n) (dest : Target)
    (ok : resolve r m task write a width = some dest) :
    resolve r n task write a width ≠ some dest := by
  simp only [resolve, low, ↓reduceIte] at ok ⊢
  split at ok
  · cases ok
    split <;> simp [Ne.symm ne]
  · contradiction

end AddressSpace

/-! ### 4. `call_indirect` dynamic type-check soundness -/

structure FuncSig where
  params  : List ValType
  results : List ValType
deriving DecidableEq, Repr

namespace SharedTable

/-- The runtime identity denotes the lifetime of a particular registry,
    not a reusable VM slot. Slots in an element segment are local indices. -/
structure Ref where
  runtime : Nat
  moduleIndex : Nat
  fn : Nat

abbrev Table := Nat → Option Ref
abbrev Writes := List (Nat × Nat)

def Local (r : Nat) (t : Table) : Prop :=
  ∀ i f, t i = some f → f.runtime = r

/-- A start-time read walks the verified ROM in order. -/
def preview (r m : Nat) (t : Table) (ws : Writes) (i : Nat) : Option Ref :=
  ws.foldl (fun old w => if i = w.1 then some ⟨r, m, w.2⟩ else old) (t i)

/-- Stream the same writes to the provider only after success. -/
def applyWrites (r m : Nat) (t : Table) (ws : Writes) : Table :=
  ws.foldl (fun a w j => if j = w.1 then some ⟨r, m, w.2⟩ else a j) t

theorem preview_matches_publication (r m : Nat) (t : Table) (ws : Writes) (i : Nat) :
    applyWrites r m t ws i = preview r m t ws i := by
  induction ws generalizing t with
  | nil => rfl
  | cons w ws ih =>
    unfold applyWrites preview
    rw [List.foldl_cons, List.foldl_cons]
    exact ih _

theorem preserves_local (r m : Nat) (t : Table) (ws : Writes) (h : Local r t) :
    Local r (applyWrites r m t ws) := by
  induction ws generalizing t with
  | nil => exact h
  | cons w ws ih =>
    unfold applyWrites
    rw [List.foldl_cons]
    apply ih
    intro i f eq
    simp only at eq
    split at eq
    · cases eq; rfl
    · exact h i f eq

def finish (r owner m : Nat) (t : Table) (ws : Writes) (success : Bool) : Table :=
  if owner = r ∧ success = true then applyWrites r m t ws else t

theorem rejected_unchanged (r owner m : Nat) (t : Table) (ws : Writes) (ok : Bool)
    (reject : owner ≠ r ∨ ok = false) : finish r owner m t ws ok = t := by
  rcases reject with h | h <;> simp [finish, h]

end SharedTable

inductive CallIndirectResult where
  | call (funcIdx : Nat)
  | trapElement
  | trapType
deriving DecidableEq, Repr

def resolveCallIndirect (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (elemIdx : Nat) (expected : FuncSig) : CallIndirectResult :=
  match table[elemIdx]? with
  | none => .trapElement
  | some none => .trapElement
  | some (some fnIdx) =>
      match sigs fnIdx with
      | some actual => if actual = expected then .call fnIdx else .trapType
      | none => .trapType

theorem callIndirect_calls_only_matching_sig (table : List (Option Nat))
    (sigs : Nat → Option FuncSig) (elemIdx fnIdx : Nat) (expected : FuncSig)
    (h : resolveCallIndirect table sigs elemIdx expected = .call fnIdx) :
    table[elemIdx]? = some (some fnIdx) ∧ sigs fnIdx = some expected := by
  unfold resolveCallIndirect at h
  cases ht : table[elemIdx]? with
  | none => simp [ht] at h
  | some slot =>
      cases slot with
      | none => simp [ht] at h
      | some idx =>
          cases hs : sigs idx with
          | none => simp [ht, hs] at h
          | some actual =>
              simp only [ht, hs] at h
              split at h
              · case isTrue hEq =>
                cases h
                exact ⟨rfl, hEq ▸ hs⟩
              · case isFalse => cases h

example :
    resolveCallIndirect [some 0, none] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i32], [.i32]⟩ = .call 0 := by
  decide

example :
    resolveCallIndirect [some 0] (fun _ => some ⟨[.i32], [.i32]⟩) 0 ⟨[.i64], [.i32]⟩ = .trapType := by
  decide

/-- GOTCHA-VSOC-01. Only the new candidate
    can become visible, after initialization including the optional start. -/
def prepareGuest {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) : Option Guest :=
  decoded.bind startGuest

theorem published_iff_ready {Guest : Type} (decoded : Option Guest)
    (startGuest : Guest → Option Guest) (ready : Guest) :
    prepareGuest decoded startGuest = some ready ↔
      ∃ candidate, decoded = some candidate ∧ startGuest candidate = some ready := by
  cases decoded <;> simp [prepareGuest]

def commitGuest {Guest : Type} (previous candidate : Option Guest) : Option Guest :=
  candidate.orElse (fun _ => previous)

theorem failed_start_keeps_guest {Guest : Type} (previous : Option Guest)
    (g : Guest) (startGuest : Guest → Option Guest) (failed : startGuest g = none) :
    commitGuest previous (prepareGuest (some g) startGuest) = previous := by
  simp [prepareGuest, failed, commitGuest]

/-! SYS_HALT and SYS_RESET. Admission is for an authenticated running guest.
Only restart requires a boot plan and permission to start again.
The guest is a leaf. Its live IPC includes requests awaiting delivery. -/
namespace GuestRestart

open Fireball.Tier1

def admitHalt (id : Nat) (live : List Transaction) : Prop :=
  (retire ⟨none, some .running⟩ id live []).phase = none

theorem halt_iff (id : Nat) (live : List Transaction) :
    admitHalt id live ↔ ∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id := by
  unfold admitHalt
  rw [normal_stop_drained _ _ _ _ rfl]
  simp

/-- Model the guest slot separately from other live execution instances. -/
def halt (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (i : Nat) : ServiceState :=
  if i = id then retire (slots id) id live [] else slots i

theorem halt_local (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (running : slots id = ⟨none, some .running⟩) (accepted : admitHalt id live) :
    (halt id live slots id).phase = none ∧
      (∀ i, i ≠ id → halt id live slots i = slots i) ∧
      ∀ t ∈ live, halt id live slots t.sender = slots t.sender ∧
        halt id live slots t.receiver = slots t.receiver := by
  have other : ∀ i, i ≠ id → halt id live slots i = slots i := by
    intro i hi
    simp [halt, hi]
  refine ⟨by simpa [halt, running, admitHalt] using accepted, other, ?_⟩
  intro t ht
  obtain ⟨hs, hr⟩ := (halt_iff id live).mp accepted t ht
  exact ⟨other _ hs, other _ hr⟩

def admitReset (id : Nat) (live : List Transaction) (stopping : Bool) : Prop :=
  stopping = false ∧ admitHalt id live

theorem admitted_iff (id : Nat) (live : List Transaction) (stopping : Bool) :
    admitReset id live stopping ↔ stopping = false ∧
      ∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id := by
  rw [admitReset, halt_iff]

/-- An accepted exit has no continuation. Reclamation is the only transition
    handing a boot input to the supervisor. It can observe a late shutdown. -/
def afterExit {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest) : Option Guest :=
  (reclaim ()).bind fun boot => prepareGuest (load boot) start

theorem restarted_iff {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest) (ready : Guest) :
    afterExit reclaim load start = some ready ↔
      ∃ boot candidate, reclaim () = some boot ∧ load boot = some candidate ∧
        start candidate = some ready := by
  cases h : reclaim () <;> simp [afterExit, h, published_iff_ready]

theorem failed_boot_absent {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (start : Guest → Option Guest)
    (failed : ∀ b g, load b = some g → start g = none) :
    afterExit reclaim load start = none := by
  unfold afterExit
  cases reclaim () with
  | none => rfl
  | some b =>
    simp only [Option.bind_some, prepareGuest]
    cases h : load b with
    | none => rfl
    | some g => exact failed b g h

end GuestRestart

/-! IPC_SEND takes bytes, including bit patterns that might look like handles.
The host builds a length word and data words. The high byte of each key
is the functional u32 type (1). Only this byte determines the resource class. -/
namespace GuestIpc

def encode (length : Nat) (words : List Nat) : List (Nat × Nat) :=
  (length :: words).zipIdx.map fun (value, i) => (2^24 + i, value)

def loans (kv : List (Nat × Nat)) :=
  kv.filterMap fun (key, value) =>
    if key / 2^29 % 8 = 2 then some value else none

theorem no_resource_loans (length : Nat) (words : List Nat) (fits : words.length ≤ 7) :
    loans (encode length words) = [] := by
  apply List.eq_nil_iff_forall_not_mem.mpr
  intro v hv
  obtain ⟨kv, hkv, hv⟩ := List.mem_filterMap.mp hv
  obtain ⟨⟨w, i⟩, hi, rfl⟩ := List.mem_map.mp hkv
  have bound := List.mem_zipIdx_iff_getElem?.mp hi
  have small : i < (length :: words).length := by
    obtain ⟨lt, _⟩ := List.getElem?_eq_some_iff.mp bound
    exact lt
  simp only [List.length_cons] at small
  have zero : (2^24 + i) / 2^29 = 0 := by omega
  simp [zero] at hv

/-! One synchronous import. The stack starts just after argument removal.
Only the channel's accepted terminal action may publish a result. -/
open Fireball.Tier1.IpcChannel

structure Call where
  pending : Bool
  stack : List Nat
  output : Nat

def publish (c : Call) (errno : Nat) (out : Nat) : Call :=
  if c.pending then ⟨false, errno :: c.stack, out⟩ else c

def start (xs : Ledger) (i : Nat) (stack : List Nat) (out : Nat) : Ledger × Call :=
  let (r, ys) := step xs (.send i)
  let c : Call := ⟨true, stack, out⟩
  (ys, match r with | .busy => publish c 10 out | _ => c)

def advance (s : Ledger × Call) (a : Action) (code : Nat) (failed : Bool) : Ledger × Call :=
  let (r, ys) := step s.1 a
  let c := s.2
  (ys, match r, a with
    | .done, .reply _ => publish c 0 code
    | .done, .cancel _ => publish c (if failed then 56 else 11) c.output
    | _, _ => c)

theorem busy_preserves (x : Entry) (xs : Ledger) (i out : Nat) (st : List Nat) :
    start (x :: xs) i st out = (x :: xs, ⟨false, 10 :: st, out⟩) := by
  rfl

theorem receive_still_waits (i code out : Nat) (st : List Nat) (f : Bool) :
    advance (start [] i st out) .receive code f =
      ([(i, .delivered)], ⟨true, st, out⟩) := by rfl

theorem reply_after_receive (i code out : Nat) (st : List Nat) :
    advance (advance (start [] i st out) .receive code false) (.reply i) code false =
      ([], ⟨false, 0 :: st, code⟩) := by
  simp [advance, start, step, publish]

theorem cancel_preserves_output (i code out : Nat) (p : Phase) (st : List Nat) (f : Bool) :
    advance ([(i, p)], ⟨true, st, out⟩) (.cancel i) code f =
      ([], ⟨false, (if f then 56 else 11) :: st, out⟩) := by
  cases p <;> simp [advance, step, publish]

theorem published_once (xs : Ledger) (c : Call) (h : c.pending = false)
    (a : Action) (code : Nat) (f : Bool) :
    (advance (xs, c) a code f).2 = c := by
  cases a <;> simp [advance, publish, h] <;> split <;> simp_all

end GuestIpc

end Fireball.Tier2
