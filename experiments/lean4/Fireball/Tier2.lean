/-
  Fireball.Tier2: Mathlib-independent Lean 4 formal invariants for Tier 2
  ExecutionContext separated regions, single entry-point capacity check,
  monotonic localOffsets packing, vMMIO Stage 1 non-wrapping boundary check,
  and call_indirect soundness.
-/
import Fireball.Wasm
import Fireball.Tier1.Execution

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

inductive Page where
  | ipcr | virq
  deriving DecidableEq

def staticPage (a : Nat) : Option Page :=
  if a / 4096 = 0xC0001 then some .ipcr
  else if a / 4096 = 0xC0003 then some .virq
  else none

theorem static_exact (a : Nat) :
    (staticPage a = some .ipcr ↔ 0xC0001000 ≤ a ∧ a < 0xC0002000) ∧
    (staticPage a = some .virq ↔ 0xC0003000 ≤ a ∧ a < 0xC0004000) := by
  unfold staticPage
  split <;> simp <;> omega

def readStatic (pages : Page → Nat → Nat) (a width : Nat) (write : Bool) : Option Nat := do
  let page ← staticPage a
  let off := a % 4096
  if write || !(width == 1 || (width == 4 && off % 4 == 0)) then none
  else
    let word := pages page (off / 4)
    some (if width = 1 then word / 256^(off % 4) % 256 else word)


/-- FC=13 has a fixed physical stride and a 4 KiB virtual stride.
Only the loan changes. The task comes from the running context. -/
structure HalPool where
  count : Nat
  size : Nat
  bounded : count ≤ 255 ∧ 0 < size ∧ size ≤ 4096
  loan : Option (Nat × Nat)

namespace HalPool

def slot (a : Nat) := a / 4096 - 0xD0000

def lend (p : HalPool) (i task : Nat) : Option HalPool :=
  if i < p.count ∧ task ≠ 0 ∧ p.loan = none then
    some { p with loan := some (i, task) }
  else none

def release (p : HalPool) : HalPool := { p with loan := none }

def access (p : HalPool) (task a width : Nat) : Option Nat :=
  let i := slot a
  let off := a % 4096
  if i < p.count ∧ task ≠ 0 ∧ p.loan = some (i, task) ∧ off + width ≤ p.size then
    some (i * p.size + off)
  else none

theorem fixed_slot (p : HalPool) (i off : Nat) (valid : i < p.count) (inside : off < p.size) :
    ∀ a : Nat, a = 0xD0000000 + i * 4096 + off →
    a / 0x10000000 = 13 ∧ slot a = i ∧ a % 4096 = off := by
  intro a base
  have := p.bounded
  unfold slot
  omega

theorem busy (p : HalPool) (i task other owner : Nat) (held : p.loan = some (other, owner)) :
    p.lend i task = none := by simp [lend, held]

theorem access_exact (p : HalPool) (task a width dest : Nat) :
    p.access task a width = some dest ↔
      slot a < p.count ∧ task ≠ 0 ∧ p.loan = some (slot a, task) ∧
      a % 4096 + width ≤ p.size ∧ dest = slot a * p.size + a % 4096 := by
  simp [access, and_assoc, eq_comm]

theorem other_denied (p : HalPool) (task other i a width : Nat)
    (held : p.loan = some (i, task)) (different : i ≠ slot a ∨ task ≠ other) :
    p.access other a width = none := by
  have ne : (i, task) ≠ (slot a, other) := by
    intro eq
    exact different.elim (fun h => h (congrArg Prod.fst eq)) (fun h => h (congrArg Prod.snd eq))
  simp only [access, held, Option.some.injEq, ne, false_and, and_false, ↓reduceIte]

theorem after_release (p : HalPool) (task a width : Nat) :
    p.release.access task a width = none := by simp [access, release]

theorem loan_access (p q : HalPool) (task a width : Nat)
    (lent : p.lend (slot a) task = some q) (fits : a % 4096 + width ≤ p.size) :
    q.access task a width = some (slot a * p.size + a % 4096) := by
  unfold lend at lent
  split at lent
  · rename_i ready
    cases lent
    simp [access, ready.1, ready.2.1, fits]
  · contradiction

end HalPool

/-- A backing identity is not a physical address. Imports repeat the identity.
    The runtime checks high addresses with the same task and operation. -/
structure Runtime where
  binding : Nat → Nat
  size : Nat → Nat
  window : Nat
  hal : HalPool
  pages : Page → Nat → Nat
  device : Nat → Nat → Bool → Nat → Option Nat

inductive Target where
  | linear (backing offset : Nat)
  | buffer (offset : Nat)
  | register (value : Nat)
  | mapped (destination : Nat)

def resolve (r : Runtime) (m task : Nat) (write : Bool) (a width : Nat) : Option Target :=
  if a < vmmioBase then
    let b := r.binding m
    if a + width ≤ min vmmioBase (min r.window (r.size b)) then some (.linear b a) else none
  else if a / 0x10000000 = 12 then (readStatic r.pages a width write).map Target.register
  else if a / 0x10000000 = 13 then (r.hal.access task a width).map Target.buffer
  else (r.device task a write width).map Target.mapped

theorem hal_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 13) :
    resolve r m task write a width = (r.hal.access task a width).map Target.buffer := by
  have high : ¬ a < vmmioBase := by unfold vmmioBase; omega
  simp [resolve, high, fc]

theorem static_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 12) :
    resolve r m task write a width = (readStatic r.pages a width write).map Target.register := by
  have high : ¬ a < vmmioBase := by unfold vmmioBase; omega
  simp [resolve, high, fc]

theorem static_read_only (r : Runtime) (m task a width : Nat)
    (fc : a / 0x10000000 = 12) : resolve r m task true a width = none := by
  rw [static_dispatch r m task a width true fc]
  cases h : staticPage a <;> simp [readStatic, h]

theorem static_unassigned (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 12) (missing : staticPage a = none) :
    resolve r m task write a width = none := by
  rw [static_dispatch r m task a width write fc]
  simp [readStatic, missing]

theorem other_runtime_unchanged (rs : Nat → Runtime) (changed other : Nat) (next : Runtime)
    (different : other ≠ changed) (m task a width : Nat) :
    resolve ((fun i => if i = changed then next else rs i) other) m task false a width =
      resolve (rs other) m task false a width := by simp [different]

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

/-! A published execution fault belongs to the vSoC, independently of COOS.
    Guest captures the published context, memory and registry. Fault captures
    the first diagnostic. A failed first load publishes neither. -/
namespace Vsoc

inductive State (Guest Fault : Type) where
  | empty
  | ready (guest : Guest)
  | trapped (guest : Guest) (cause : Fault)
  | destroyed

/-- Ordinary operations exclude the supervisor's recovery and destruction.
    All execution paths, including stepping and interrupt handlers, can
    transform a ready guest and may themselves produce a fault. -/
inductive Request (Guest Fault : Type) where
  | load (candidate : Option Guest)
  | run (execute : Guest → Guest × Option Fault)
  | inspect

variable {G F : Type}

def step (state : State G F) (req : Request G F) : State G F :=
  match req with
  | .inspect => state
  | .load candidate =>
    match state with
    | .empty => (commitGuest none candidate).elim .empty State.ready
    | .ready g => .ready ((commitGuest (some g) candidate).getD g)
    | _ => state
  | .run execute =>
    match state with
    | .ready g =>
      let (next, fault) := execute g
      fault.elim (.ready next) (.trapped next)
    | _ => state

theorem trap_preserved (guest : G) (cause : F) (requests : List (Request G F)) :
    requests.foldl step (.trapped guest cause) = .trapped guest cause := by
  induction requests with
  | nil => rfl
  | cons req rest ih => cases req <;> exact ih

theorem retry_initial_load (g : G) (start : G → Option G) (failed : start g = none)
    (next : G) :
    step (step (.empty : State G F) (.load (prepareGuest (some g) start))) (.load (some next)) =
      .ready next := by
  rw [show prepareGuest (some g) start = none from failed]
  rfl

def recover (clear : G → G) : State G F → State G F
  | .trapped g _ => .ready (clear g)
  | other => other

theorem recover_then_run (g : G) (cause : F) (clear : G → G) (execute : G → G × Option F)
    (next : G) (ok : execute (clear g) = (next, none)) :
    step (recover clear (.trapped g cause)) (.run execute) = .ready next := by
  simp [recover, step, ok]

/-- A whole event path ends in a normal result, refusal before entry, or
    a fault with the guest state *after* the handler's writes. -/
inductive Delivery (G F : Type) where
  | refused
  | returned (guest : G)
  | trapped (guest : G) (cause : F)

variable {E : Type}

def dispatch (handle : G → E → Delivery G F) :
    State G F → List E → State G F × List E
  | .ready g, event :: rest =>
    match handle g event with
    | .refused => dispatch handle (.ready g) rest
    | .returned next => dispatch handle (.ready next) rest
    | .trapped next cause => (.trapped next cause, rest)
  | state, pending => (state, pending)

theorem handler_trap_stops (handle : G → E → Delivery G F) (g next : G)
    (event : E) (rest : List E) (cause : F)
    (fault : handle g event = .trapped next cause) :
    dispatch handle (.ready g) (event :: rest) = (.trapped next cause, rest) := by
  simp [dispatch, fault]

theorem handler_trap_preserved (handle : G → E → Delivery G F) (g next : G)
    (event : E) (rest : List E) (cause : F) (requests : List (Request G F))
    (fault : handle g event = .trapped next cause) :
    let result := dispatch handle (.ready g) (event :: rest)
    dispatch handle (requests.foldl step result.1) result.2 = (.trapped next cause, rest) := by
  rw [handler_trap_stops handle g next event rest cause fault]
  simp [trap_preserved, dispatch]

theorem refused_before_entry (handle : G → E → Delivery G F) (g : G)
    (event : E) (rest : List E) (refusal : handle g event = .refused) :
    dispatch handle (.ready g) (event :: rest) = dispatch handle (.ready g) rest := by
  simp [dispatch, refusal]

open Fireball.Tier1.InterruptFIFO in
theorem handler_trap_fifo (cap : Nat) (q : Fireball.Tier1.InterruptFIFO.State E)
    (handle : G → E → Delivery G F) (g next : G) (event : E) (rest : List E)
    (cause : F) (fault : handle g event = .trapped next cause) :
    let before := { q with held := event :: rest }
    let after := Fireball.Tier1.InterruptFIFO.step cap before (.take true)
    dispatch handle (.ready g) before.held = (.trapped next cause, after.held) ∧
      after.guest = q.guest + 1 ∧
      Fireball.Tier1.InterruptFIFO.step cap after (.take false) = after := by
  exact ⟨handler_trap_stops handle g next event rest cause fault, rfl, fault_defers cap _⟩

/- Only successful replacement of an already published guest advances
    the interrupt boundary. Candidate preparation cannot wake a waiter. -/
open Fireball.Tier1.InterruptFIFO in
def replaceGuest (cap : Nat) (owner : E → Option Nat) (old : G)
    (candidate : Option G) (q : Fireball.Tier1.InterruptFIFO.State E) :=
  (commitGuest (some old) candidate,
    if candidate.isSome then retireReceiver cap owner q.fresh.length q else q)

open Fireball.Tier1.InterruptFIFO in
theorem replacement_isolates_interrupts (cap : Nat) (owner : E → Option Nat)
    (old newGuest : G) (q : Fireball.Tier1.InterruptFIFO.State E) (valid : Valid cap q)
    (handle : G → E → Delivery G F) :
    let result := replaceGuest cap owner old (some newGuest) q
    result.1 = some newGuest ∧ Valid cap result.2 ∧ result.2.guest = q.guest ∧
      dispatch handle (.ready newGuest) (result.2.held ++ result.2.fresh) =
        (.ready newGuest, []) := by
  obtain ⟨ok, held, fresh, guest⟩ := retire_snapshot cap owner q valid
  refine ⟨rfl, ok, guest, ?_⟩
  simp [replaceGuest, held, fresh, dispatch]

theorem failed_replacement_preserves_interrupts (cap : Nat) (owner : E → Option Nat)
    (old : G) (q : Fireball.Tier1.InterruptFIFO.State E)
    (candidate : Option G) (start : G → Option G) (failed : prepareGuest candidate start = none) :
    replaceGuest cap owner old (prepareGuest candidate start) q = (some old, q) := by
  rw [failed]
  rfl

/- After start returns, take the FIFO at publication, not at preflight. -/
open Fireball.Tier1.Coos.Execution in
theorem publish_after_interrupts (cap : Nat) (f : Frame (G × G) E)
    (events : List E) (owner : E → Option Nat) (handle : G → E → Delivery G F)
    (valid : Fireball.Tier1.InterruptFIFO.Valid cap f.irq.fifo) :
    let atCommit := run cap f (events.map Event.interrupt)
    let result := replaceGuest cap owner atCommit.managed.1 (some atCommit.managed.2)
      atCommit.irq.fifo
    result.1 = some f.managed.2 ∧ Fireball.Tier1.InterruptFIFO.Valid cap result.2 ∧
      dispatch handle (.ready f.managed.2) (result.2.held ++ result.2.fresh) =
        (.ready f.managed.2, []) := by
  dsimp only
  rw [(irq_gap cap f events).2]
  have r := replacement_isolates_interrupts cap owner f.managed.1 f.managed.2 _
    (irq_valid cap f events valid) handle
  exact ⟨r.1, r.2.1, r.2.2.2⟩

end Vsoc

/-! SYS_HALT and SYS_RESET. Admission is for an authenticated running guest.
Only restart requires a boot plan and permission to start again.
The guest is a leaf. Its live IPC includes requests awaiting delivery. -/
namespace GuestRestart

open Fireball.Tier1

def admitHalt (id : Nat) (live : List Transaction) : Prop :=
  (retire ⟨none, some .running⟩ id live).phase = none

theorem halt_iff (id : Nat) (live : List Transaction) :
    admitHalt id live ↔ ∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id := by
  unfold admitHalt
  rw [normal_stop_drained _ _ _ rfl]
  simp

/-- Model the guest slot separately from other live execution instances. -/
def halt (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (i : Nat) : ServiceState :=
  if i = id then retire (slots id) id live else slots i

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

/-- Only returning from the outermost export releases the COOS task.
    A successful return keeps the runtime. None denotes a protocol trap. -/
def finishCall {α : Type} (depth id : Nat) (live : List Transaction) (result : α) : Option α :=
  match depth with
  | _ + 1 => some result
  | 0 => match (retire ⟨none, some .running⟩ id live).phase with
    | none => some result
    | some _ => none

theorem internal_return {α : Type} (depth id : Nat) (live : List Transaction) (result : α) :
    finishCall (depth + 1) id live result = some result := rfl

theorem entry_return_iff {α : Type} (id : Nat) (live : List Transaction) (result value : α) :
    finishCall 0 id live result = some value ↔
      (∀ t ∈ live, t.sender ≠ id ∧ t.receiver ≠ id) ∧ result = value := by
  rw [← halt_iff]
  unfold finishCall admitHalt
  cases (retire ⟨none, some .running⟩ id live).phase <;> simp

theorem entry_trap_iff {α : Type} (id : Nat) (live : List Transaction) (result : α) :
    finishCall 0 id live result = none ↔ ∃ t ∈ live, t.sender = id ∨ t.receiver = id := by
  have rejected : finishCall 0 id live result = none ↔ ¬ admitHalt id live := by
    unfold finishCall admitHalt
    cases (retire ⟨none, some .running⟩ id live).phase <;> simp
  rw [rejected, halt_iff]
  simp
  apply exists_congr
  intro t
  by_cases h : t.sender = id <;> simp [h]

/-- WASI ends the whole task at any call depth and has no errno continuation. -/
inductive ProcExitResult where
  | exited (status : UInt32)
  | trap

def procExit (id : Nat) (live : List Transaction) (code : UInt32) : ProcExitResult :=
  match finishCall 0 id live code with
  | some status => .exited status
  | none => .trap

theorem proc_exit_iff (id : Nat) (live : List Transaction) (code status : UInt32) :
    procExit id live code = .exited status ↔ admitHalt id live ∧ code = status := by
  rw [halt_iff, ← entry_return_iff]
  unfold procExit
  cases finishCall 0 id live code <;> simp

theorem proc_exit_trap_iff (id : Nat) (live : List Transaction) (code : UInt32) :
    procExit id live code = .trap ↔ ∃ t ∈ live, t.sender = id ∨ t.receiver = id := by
  rw [← entry_trap_iff id live code]
  unfold procExit
  cases finishCall 0 id live code <;> simp

/-- An authenticated call either exits with the supplied code or traps
    with a witness to the outstanding transaction. Neither resumes the caller. -/
theorem proc_exit_never_returns_to_guest (id : Nat) (live : List Transaction) (code : UInt32) :
    (procExit id live code = .exited code ∧ admitHalt id live) ∨
    (procExit id live code = .trap ∧ ∃ t ∈ live, t.sender = id ∨ t.receiver = id) := by
  by_cases ok : admitHalt id live
  · exact .inl ⟨(proc_exit_iff id live code code).mpr ⟨ok, rfl⟩, ok⟩
  · have trapped : procExit id live code = .trap := by
      cases h : procExit id live code with
      | trap => rfl
      | exited status => exact (ok ((proc_exit_iff id live code status).mp h).1).elim
    exact .inr ⟨trapped, (proc_exit_trap_iff id live code).mp trapped⟩

theorem proc_exit_local (id : Nat) (live : List Transaction) (slots : Nat → ServiceState)
    (running : slots id = ⟨none, some .running⟩) (code status : UInt32)
    (done : procExit id live code = .exited status) :
    status = code ∧ (halt id live slots id).phase = none ∧
      ∀ i, i ≠ id → halt id live slots i = slots i := by
  obtain ⟨accepted, same⟩ := (proc_exit_iff id live code status).mp done
  obtain ⟨gone, others, _⟩ := halt_local id live slots running accepted
  exact ⟨same.symm, gone, others⟩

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
open Fireball.Tier1.IpcChannel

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

def start (xs : Ledger) (i : Nat) (stack : List Nat) (out : Nat) : Ledger × Call :=
  let (r, ys) := step xs (.send i)
  let c : Call := ⟨true, stack, out⟩
  (ys, match r with | .busy => finish c (some (.error .busy)) | _ => finish c none)

def advance (s : Ledger × Call) (a : Action) (code : Nat) (failed : Bool) : Ledger × Call :=
  let (r, ys) := step s.1 a
  let c := s.2
  (ys, match r, a with
    | .done, .reply _ => finish c (some (.ok code))
    | .done, .cancel _ => finish c (some (.error (if failed then .recoveryFailed else .cancelled)))
    | _, _ => finish c none)

theorem busy_preserves (x : Entry) (xs : Ledger) (i out : Nat) (st : List Nat) :
    start (x :: xs) i st out = (x :: xs, ⟨false, 10 :: st, out⟩) := by
  rfl

theorem receive_still_waits (i code out : Nat) (st : List Nat) (f : Bool) :
    advance (start [] i st out) .receive code f =
      ([(i, .delivered)], ⟨true, st, out⟩) := by rfl

theorem reply_after_receive (i code out : Nat) (st : List Nat) :
    advance (advance (start [] i st out) .receive code false) (.reply i) code false =
      ([], ⟨false, 0 :: st, code⟩) := by
  simp [advance, start, step, finish, publish]

theorem cancel_preserves_output (i code out : Nat) (p : Phase) (st : List Nat) (f : Bool) :
    advance ([(i, p)], ⟨true, st, out⟩) (.cancel i) code f =
      ([], ⟨false, (if f then 56 else 11) :: st, out⟩) := by
  cases p <;> cases f <;> simp [advance, step, finish, publish, errno]

theorem published_once (xs : Ledger) (c : Call) (h : c.pending = false)
    (a : Action) (code : Nat) (f : Bool) :
    (advance (xs, c) a code f).2 = c := by
  cases a <;> simp [advance, finish, publish, h] <;> split <;> simp_all

end GuestIpc

end Fireball.Tier2
