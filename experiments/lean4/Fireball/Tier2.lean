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

/-! ### WASI scatter/gather with a live guest descriptor table -/
namespace Iovec

abbrev Ram := Nat → UInt8

structure Table where
  base : Nat
  count : Nat

def Table.stop (t : Table) := t.base + 8 * t.count

structure Vec where
  ptr : Nat
  len : Nat

def word (m : Ram) (p : Nat) :=
  (m p).toNat + 256 * (m (p+1)).toNat + 65536 * (m (p+2)).toNat +
    16777216 * (m (p+3)).toNat

def fetch (m : Ram) (t : Table) (i : Nat) : Vec :=
  ⟨word m (t.base + 8*i), word m (t.base + 8*i + 4)⟩

def Same (t : Table) (m n : Ram) :=
  ∀ a, t.base ≤ a → a < t.stop → m a = n a

theorem same_fetch {t : Table} {m n : Ram} {i : Nat}
    (h : Same t m n) (hi : i < t.count) : fetch m t i = fetch n t i := by
  have hw : ∀ p, t.base ≤ p → p+4 ≤ t.stop → word m p = word n p := by
    intro p lo up
    unfold word
    rw [h p lo (by omega), h (p+1) (by omega) (by omega),
        h (p+2) (by omega) (by omega), h (p+3) (by omega) (by omega)]
  unfold fetch
  unfold Table.stop at hw
  rw [hw (t.base + 8*i) (by omega) (by omega),
      hw (t.base + 8*i + 4) (by omega) (by omega)]

def requested (m : Ram) (t : Table) : Nat → Nat
  | 0 => 0
  | i+1 => requested m t i + (fetch m t i).len

def Valid (read : Bool) (t : Table) (m : Ram) (limit out : Nat) :=
  t.stop ≤ limit ∧ out + 4 ≤ limit ∧ requested m t t.count < 2^32 ∧
    ∀ i, i < t.count →
      let v := fetch m t i
      v.ptr + v.len ≤ limit ∧
        (read = true → v.len = 0 ∨ v.ptr + v.len ≤ t.base ∨ t.stop ≤ v.ptr)

/-- TEST-SYS-92. Check the descriptor table before fetching any vector.
    The transfer count may alias the table because it is stored last. -/
def preflight (read : Bool) (t : Table) (m : Ram) (limit out : Nat) : Bool :=
  decide (t.base ≤ limit ∧ t.count ≤ (limit - t.base) / 8) &&
    safeInBounds out 4 limit &&
    (List.range t.count).all (fun i =>
      let v := fetch m t i
      safeInBounds v.ptr v.len limit &&
        decide (read = true → v.len = 0 ∨ v.ptr + v.len ≤ t.base ∨ t.stop ≤ v.ptr)) &&
    decide (requested m t t.count < 2^32)

theorem preflight_iff (read : Bool) (t : Table) (m : Ram) (limit out : Nat) :
    preflight read t m limit out = true ↔ Valid read t m limit out := by
  have table : t.base ≤ limit ∧ t.count ≤ (limit - t.base) / 8 ↔ t.stop ≤ limit := by
    unfold Table.stop
    omega
  simp only [preflight, Valid, Bool.and_eq_true, decide_eq_true_eq, table,
    safeInBounds_iff_add_le, List.all_eq_true, List.mem_range]
  exact ⟨fun ⟨⟨⟨a, b⟩, d⟩, c⟩ => ⟨a, b, c, d⟩, fun ⟨a, b, c, d⟩ => ⟨⟨⟨a, b⟩, d⟩, c⟩⟩

/-- After obtaining the loan, only the transfer may consume stream data,
    change the file cursor, or write RAM. The caller returns the loan. -/
def checkedIo {σ : Type} (read : Bool) (t : Table) (m : Ram) (limit out : Nat)
    (io : Ram → σ → Nat × Ram × σ) (s : σ) : Nat × Ram × σ :=
  if preflight read t m limit out then io m s else (21, m, s)

theorem invalid_preserves {σ : Type} (read : Bool) (t : Table) (m : Ram) (limit out : Nat)
    (io : Ram → σ → Nat × Ram × σ) (s : σ) (bad : ¬ Valid read t m limit out) :
    checkedIo read t m limit out io s = (21, m, s) := by
  simp [checkedIo, preflight_iff, bad]

theorem overlap_rejected {t : Table} {m : Ram} {limit out i : Nat}
    (hi : i < t.count) (hne : (fetch m t i).len ≠ 0)
    (left : (fetch m t i).ptr < t.stop)
    (right : t.base < (fetch m t i).ptr + (fetch m t i).len) :
    ¬ Valid true t m limit out := by
  intro valid
  have sep := (valid.2.2.2 i hi).2 rfl
  omega

/-- Only the transferred prefix can change guest RAM. Zero taken models
    skipped entries after a short read. The final count store follows this pass. -/
def transfer (read : Bool) (m : Ram) (v : Vec) (data : Ram) (taken : Nat) : Ram :=
  fun a => if read = true ∧ v.ptr ≤ a ∧ a < v.ptr + v.len ∧ a - v.ptr < taken
    then data (a - v.ptr) else m a

def pass (read : Bool) (t : Table) (m : Ram) (data : Nat → Ram) (taken : Nat → Nat) :
    Nat → Ram
  | 0 => m
  | i+1 =>
    let now := pass read t m data taken i
    transfer read now (fetch now t i) (data i) (taken i)

theorem table_stable {read : Bool} {t : Table} {m : Ram} {limit out k : Nat}
    (valid : Valid read t m limit out) (data : Nat → Ram) (taken : Nat → Nat)
    (hk : k ≤ t.count) : Same t (pass read t m data taken k) m := by
  induction k with
  | zero => intro a _ _; rfl
  | succ i ih =>
    have hi : i < t.count := hk
    have prev := ih (by omega)
    simp only [pass, same_fetch prev hi]
    intro a lo up
    unfold transfer
    split
    · next h =>
        have sep := (valid.2.2.2 i hi).2 h.1
        omega
    · exact prev a lo up

theorem second_pass_fetch {read : Bool} {t : Table} {m : Ram} {limit out i : Nat}
    (valid : Valid read t m limit out) (data : Nat → Ram) (taken : Nat → Nat)
    (hi : i < t.count) :
    fetch (pass read t m data taken i) t i = fetch m t i :=
  same_fetch (table_stable valid data taken (Nat.le_of_lt hi)) hi

/-- Actual bytes per entry, including zeros for skipped entries. -/
def transferred (taken : Nat → Nat) : Nat → Nat
  | 0 => 0
  | i+1 => transferred taken i + taken i

theorem empty_pass (t : Table) (m : Ram) (data : Nat → Ram) (taken : Nat → Nat)
    (k : Nat) (h : transferred taken k = 0) : pass true t m data taken k = m := by
  induction k with
  | zero => rfl
  | succ i ih =>
    rw [transferred] at h
    have hz : taken i = 0 := by omega
    funext a
    simp [pass, ih (by omega), transfer, hz]

def storeCount (m : Ram) (out n : Nat) : Ram :=
  fun a => if out ≤ a ∧ a < out + 4 then UInt8.ofNat (n / 256^(a-out)) else m a

/-- Preview 1 fdstat fields for the three standard streams. Only the creator grants rights. -/
structure FdStat where
  flags : Nat
  baseRights : Nat
  inheritingRights : Nat

def stdioStat (fd : Fin 3) : FdStat :=
  if fd.val = 0 then ⟨4, 2^1, 0⟩ else ⟨0, 2^6, 0⟩

def setFlags (s : FdStat) (flags : Nat) : Nat × FdStat :=
  if s.baseRights.testBit 3 then (0, {s with flags := flags}) else (76, s)

/-- FD_FDSTAT_SET_FLAGS (bit 3) is absent even for an unchanged flag value. -/
theorem stdio_fixed (fd : Fin 3) (flags : Nat) :
    (stdioStat fd).baseRights.testBit 3 = false ∧
    setFlags (stdioStat fd) flags = (76, stdioStat fd) ∧
    (stdioStat fd).flags = (if fd.val = 0 then 4 else 0) ∧
    (stdioStat fd).baseRights = (if fd.val = 0 then 2 else 64) ∧
    (stdioStat fd).inheritingRights = 0 := by
  unfold stdioStat
  split <;>
    exact ⟨rfl, rfl, rfl, rfl, rfl⟩

/-- The guest owns three validity bits. Device state is shared across boots. -/
structure StdioGuest (Device : Type) where
  mask : BitVec 3
  device : Device

namespace StdioGuest
variable {Device : Type}

def boot (device : Device) : StdioGuest Device := ⟨7, device⟩

def active (g : StdioGuest Device) (fd : Fin 3) : Bool :=
  g.mask.getLsbD fd.val

def close (g : StdioGuest Device) (fd : Fin 3) : Nat × StdioGuest Device :=
  if g.active fd then (0, {g with mask := g.mask &&& ~~~((1 : BitVec 3) <<< fd.val)})
  else (8, g)

theorem boot_active (device : Device) (fd : Fin 3) : (boot device).active fd = true := by
  exact (by decide : ∀ i : Fin 3, (7 : BitVec 3).getLsbD i.val = true) fd

theorem close_result (g : StdioGuest Device) (fd : Fin 3) :
    (g.close fd).1 = (if g.active fd then 0 else 8) ∧ (g.close fd).2.device = g.device := by
  unfold close
  split <;> exact ⟨rfl, rfl⟩

theorem close_active (g : StdioGuest Device) (fd other : Fin 3) :
    (g.close fd).2.active other = (g.active other && decide (other ≠ fd)) := by
  have bit : ∀ (m : BitVec 3) (i j : Fin 3),
      (m &&& ~~~((1 : BitVec 3) <<< i.val)).getLsbD j.val =
        (m.getLsbD j.val && decide (j ≠ i)) := by decide
  unfold close
  split
  · exact bit g.mask fd other
  · next h =>
    by_cases he : other = fd
    · subst other; simp_all
    · simp [he]

theorem close_again (g : StdioGuest Device) (fd : Fin 3) :
    (g.close fd).2.close fd = (8, (g.close fd).2) := by
  rw [close]
  simp [close_active]

def stat (g : StdioGuest Device) (fd : Fin 3) : Option FdStat :=
  if g.active fd then some (stdioStat fd) else none

theorem close_stat (g : StdioGuest Device) (fd other : Fin 3) :
    (g.close fd).2.stat other = (if other = fd then none else g.stat other) := by
  by_cases h : other = fd <;> simp [stat, close_active, h]

end StdioGuest

/-- After successful loan and prevalidation. The pass is never rolled back. -/
def fdRead (t : Table) (m : Ram) (out : Nat) (data : Nat → Ram) (taken : Nat → Nat)
    (eof : Bool) : Nat × Ram :=
  if requested m t t.count = 0 then (0, storeCount m out 0)
  else
    let now := pass true t m data taken t.count
    let n := transferred taken t.count
    if n = 0 ∧ eof = false then (6, now)
    else (0, storeCount now out n)

section
variable {t : Table} {m : Ram} {out : Nat} {data : Nat → Ram} {taken : Nat → Nat}
    {eof : Bool}

theorem zero_request (h : requested m t t.count = 0) :
    fdRead t m out data taken eof = (0, storeCount m out 0) := by
  simp [fdRead, h]

theorem eof_success (h : transferred taken t.count = 0) :
    fdRead t m out data taken true = (0, storeCount m out 0) := by
  simp [fdRead, h, empty_pass t m data taken t.count h]

theorem again_iff :
    (fdRead t m out data taken eof).1 = 6 ↔
      requested m t t.count ≠ 0 ∧ transferred taken t.count = 0 ∧ eof = false := by
  unfold fdRead
  split
  · next h => simp [h]
  · next h =>
      simp only [h, ne_eq, not_false_eq_true, true_and]
      split <;> simp_all

theorem again_ram (h : (fdRead t m out data taken eof).1 = 6) :
    (fdRead t m out data taken eof).2 = m := by
  obtain ⟨req, zero, live⟩ := again_iff.mp h
  simp [fdRead, req, zero, live, empty_pass t m data taken t.count zero]

theorem retry_valid {limit : Nat} (valid : Valid true t m limit out)
    (h : (fdRead t m out data taken eof).1 = 6) :
    Valid true t (fdRead t m out data taken eof).2 limit out := by
  rw [again_ram h]
  exact valid

end

end Iovec

/-! WASI random_get. The driver supplies one byte per offset in a nonempty loan.
    Its samples are arbitrary. No distributional assumption is required. -/
namespace WasiRandom

open Iovec

def run (limit ptr len : Nat) (ram : Ram) (source : Nat → Ram) : Nat × Ram :=
  if ptr ≤ limit ∧ len ≤ limit - ptr then
    if len = 0 then (0, ram)
    else (0, transfer true ram ⟨ptr, len⟩ (source len) len)
  else (21, ram)

variable (limit ptr len : Nat) (ram : Ram) (source : Nat → Ram)

theorem rejected (bad : limit < ptr + len) :
    run limit ptr len ram source = (21, ram) := by
  have h : ¬ (ptr ≤ limit ∧ len ≤ limit - ptr) := by omega
  simp [run, h]

theorem empty (ok : ptr ≤ limit) :
    run limit ptr 0 ram source = (0, ram) := by simp [run, ok]

theorem filled (ok : ptr + len ≤ limit) :
    (run limit ptr len ram source).1 = 0 ∧
    ∀ i, i < len → (run limit ptr len ram source).2 (ptr + i) = source len i := by
  have h : ptr ≤ limit ∧ len ≤ limit - ptr := by omega
  by_cases z : len = 0
  · simp [run, h, z]
  · simp only [run, ite_eq_left h, ite_eq_right z, transfer]
    refine ⟨trivial, ?_⟩
    intro i hi
    simp [hi]

theorem frame (addr : Nat) (outside : addr < ptr ∨ ptr + len ≤ addr) :
    (run limit ptr len ram source).2 addr = ram addr := by
  by_cases valid : ptr + len ≤ limit
  · have h : ptr ≤ limit ∧ len ≤ limit - ptr := by omega
    by_cases z : len = 0
    · simp [run, h, z]
    · simp only [run, ite_eq_left h, ite_eq_right z, transfer]
      exact ite_eq_right (by omega)
  · rw [rejected limit ptr len ram source (by omega)]

end WasiRandom

/-! Preview 1 args/environ. Each immutable row holds the encoded bytes before NUL.
    Pointers are four bytes. The byte count includes one terminator per row. -/
namespace WasiStrings

abbrev Rows := List (List UInt8)

def byteCount : Rows → Nat
  | [] => 0
  | x :: xs => x.length + 1 + byteCount xs

def sizes (xs : Rows) := (xs.length, byteCount xs)

-- The two cursors advance independently, checking each pointer and terminated row.
def emit (tableEnd dataEnd : Nat) : Rows → Nat → Nat → Option (Nat × Nat)
  | [], table, data => some (table, data)
  | x :: xs, table, data =>
      if table + 4 ≤ tableEnd ∧ data + x.length + 1 ≤ dataEnd then
        emit tableEnd dataEnd xs (table + 4) (data + x.length + 1)
      else none

theorem exact_capacity (xs : Rows) (table data : Nat) :
    emit (table + 4 * (sizes xs).1) (data + (sizes xs).2) xs table data =
      some (table + 4 * (sizes xs).1, data + (sizes xs).2) := by
  induction xs generalizing table data with
  | nil => simp [sizes, byteCount, emit]
  | cons x xs ih =>
    simp only [sizes, List.length_cons, byteCount, emit]
    have room : table + 4 ≤ table + 4 * (xs.length + 1) ∧ data + x.length + 1 ≤ data + (x.length + 1 + byteCount xs) := by omega
    simp only [room]
    have step := ih (table + 4) (data + x.length + 1)
    simp only [sizes] at step
    rw [show table + 4 * (xs.length + 1) = table + 4 + 4 * xs.length by omega,
        show data + (x.length + 1 + byteCount xs) = data + x.length + 1 + byteCount xs by omega]
    exact step

def valid (limit p n q m : Nat) : Prop :=
  p + n ≤ limit ∧ q + m ≤ limit ∧ (p + n ≤ q ∨ q + m ≤ p)

theorem separate {limit p n q m : Nat} (h : valid limit p n q m)
    (i j : Nat) (hi : i < n) (hj : j < m) :
    p + i < limit ∧ q + j < limit ∧ p + i ≠ q + j := by
  unfold valid at h
  omega

theorem pointer_fits (xs : Rows) (data limit : Nat)
    (fits : data + (sizes xs).2 ≤ limit) (wasm32 : limit ≤ 2^32)
    (pre tail : Rows) (x : List UInt8) (split : xs = pre ++ (x :: tail)) :
    data + byteCount pre < 2^32 := by
  have append (a b : Rows) : byteCount (a ++ b) = byteCount a + byteCount b := by
    induction a with
    | nil => simp [byteCount]
    | cons x xs ih => simp [byteCount, ih, Nat.add_assoc]
  simp only [sizes, split, append, byteCount] at fits
  omega

end WasiStrings

/-- Contract at the validated scatter/gather boundary. The backend owns the
    cursor and storage. A failure reports no transfer and preserves the cursor. -/
def TransferContract (before requested : Nat) (offset : Option Nat)
    (errno count after : Nat) : Prop :=
  count ≤ requested ∧ (errno ≠ 0 → count = 0) ∧
    after = if offset.isSome then before else before + count

theorem transfer_error_preserves_position {p n c next err : Nat} {off : Option Nat}
    (valid : TransferContract p n off err c next) (failed : err ≠ 0) : next = p := by
  rw [valid.2.2, valid.2.1 failed]
  simp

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
/-! Each module activation borrows the same runtime stacks. A saved caller
    denotes the instruction after call, including its module and live operands. -/
namespace GuestCall

structure Frame where
  moduleId : Nat
  functionId : Nat
  pc : Nat
  operands : List Nat
  locals : List Nat

inductive Stop where
  | yielded (value : Nat)
  | waiting

-- The active module may contain several ordinary function frames.
inductive Chain where
  | active (leaf : Frame) (localCallers : List Frame)
  | imported (callee : Chain) (caller : Frame) (localCallers : List Frame)

structure Saved where
  leaf : Frame
  callers : List Frame
  reason : Stop

def flatten : Chain → Frame × List Frame
  | .active f fs => (f, fs)
  | .imported c f fs => ((flatten c).1, (flatten c).2 ++ f :: fs)

def suspend (why : Stop) : Chain → Saved
  | .active f fs => ⟨f, fs, why⟩
  | .imported c f fs =>
      let inner := suspend why c
      { inner with callers := inner.callers ++ f :: fs }

theorem same_stack (c : Chain) (why : Stop) :
    suspend why c = ⟨(flatten c).1, (flatten c).2, why⟩ := by
  induction c with
  | active => rfl
  | imported _ _ _ ih => simp [suspend, flatten, ih]

def resume (s : Saved) (reply : Option Nat) : Option (Frame × List Frame) := do
  let value ← match s.reason with
    | .yielded result => some result
    | .waiting => reply
  return ({ s.leaf with operands := value :: s.leaf.operands }, s.callers)

-- TEST-VSOC-78. The host can request any new entry, including one that
-- would trap during lookup. Only an idle guest can run its effects.
def requestExport {α : Type} (state : Option Saved × α)
    (start : α → Option Saved × α) : Option Saved × α :=
  match state.1 with
  | none => start state.2
  | some _ => state

theorem busy_preserves_resume {α : Type} (c : Chain) (why : Stop) (history : α)
    (requests : List (α → Option Saved × α)) (reply : Option Nat) :
    let after := requests.foldl requestExport (some (suspend why c), history)
    after.1.bind (fun s => resume s reply) = resume (suspend why c) reply ∧
    after.2 = history := by
  induction requests with
  | nil => exact ⟨rfl, rfl⟩
  | cons _ _ ih => exact ih

theorem resumes_leaf (c : Chain) (v : Nat) :
    let top := (flatten c).1
    let rest := (flatten c).2
    resume (suspend (.yielded v) c) none =
        some ({ top with operands := v :: top.operands }, rest) ∧
    resume (suspend .waiting c) none = none ∧
    resume (suspend .waiting c) (some v) =
        resume (suspend (.yielded v) c) none := by
  simp only [same_stack]
  exact ⟨rfl, rfl, rfl⟩

def returnTo (results : List Nat) : List Frame → Option (Frame × List Frame)
  | [] => none
  | f :: fs => some ({ f with operands := results ++ f.operands }, fs)

theorem imported_return (callee caller : Frame) (rest : List Frame) (results : List Nat) :
    returnTo results (flatten (.imported (.active callee []) caller rest)).2 =
      returnTo results (flatten (.active callee (caller :: rest))).2 := by rfl

structure Fault where
  moduleId : Nat
  functionId : Nat
  pc : Nat
  code : Nat
  reason : String

inductive Diagnostic where
  | trap (fault : Fault)
  | exit (frame : Frame)

def capture (f : Frame) (code : Nat) (reason : String) : Fault :=
  ⟨f.moduleId, f.functionId, f.pc, code, reason⟩

-- Only the leaf emits a trap. An importing caller closes its own spans.
def unwind (code : Nat) (reason : String) : Chain → Fault × List Diagnostic
  | .active f fs =>
    let fault := capture f code reason
    (fault, .trap fault :: (f :: fs).map Diagnostic.exit)
  | .imported child f fs =>
    let result := unwind code reason child
    (result.1, result.2 ++ (f :: fs).map Diagnostic.exit)

theorem one_trap (c : Chain) (code : Nat) (reason : String) :
    let frames := flatten c
    let fault := capture frames.1 code reason
    unwind code reason c =
      (fault, .trap fault :: (frames.1 :: frames.2).map Diagnostic.exit) := by
  induction c with
  | active => rfl
  | imported _ _ _ ih => simp [unwind, flatten, ih, List.map_append]

end GuestCall

/-! vIRQ nodes store only a function index in the published entry's namespace.
    A linked import already identifies its provider. No module selector is
    supplied by the guest or stored in the node. -/
namespace VirqBinding

structure Target where
  owner : Nat
  index : Nat
  callback : Bool

structure Entry where
  moduleId : Nat
  functions : Nat → Option Target

structure Node where
  active : Option Nat
  pending : Option (Option Nat)

-- A candidate start may call back into the previous entry before publication.
def origin : GuestCall.Chain → Nat
  | .active f _ => f.moduleId
  | .imported _ caller _ => caller.moduleId

def allowed (entry : Entry) (caller : Option GuestCall.Chain) : Bool :=
  match caller with
  | none => false
  | some c => origin c == entry.moduleId && (GuestCall.flatten c).1.moduleId == entry.moduleId

def stage (entry : Entry) (caller : Option GuestCall.Chain) (node : Node)
    (request : Option Nat) : Nat × Node :=
  if allowed entry caller then
    match request with
    | none => (0, { node with pending := some none })
    | some i =>
      match entry.functions i with
      | some target => if target.callback then (0, { node with pending := some (some i) })
                       else (28, node)
      | none => (28, node)
  else (2, node)

def commit (node : Node) : Node :=
  ⟨node.pending.getD node.active, none⟩

def resolve (entry : Entry) (node : Node) := node.active.bind entry.functions

theorem foreign_unchanged (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (request : Option Nat) (foreign : (GuestCall.flatten c).1.moduleId ≠ entry.moduleId) :
    stage entry (some c) node request = (2, node) := by
  simp [stage, allowed, foreign]

theorem foreign_origin_unchanged (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (request : Option Nat) (other : origin c ≠ entry.moduleId) :
    stage entry (some c) node request = (2, node) := by
  simp [stage, allowed, other]

theorem missing_unchanged (entry : Entry) (node : Node) (request : Option Nat) :
    stage entry none node request = (2, node) := by rfl

theorem linked_delivery (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (published : origin c = entry.moduleId) (i : Nat) (target : Target)
    (own : (GuestCall.flatten c).1.moduleId = entry.moduleId)
    (linked : entry.functions i = some target) (valid : target.callback = true) :
    let staged := stage entry (some c) node (some i)
    staged.1 = 0 ∧ staged.2.active = node.active ∧
      (commit staged.2).active = some i ∧ resolve entry (commit staged.2) = some target := by
  simp [stage, allowed, published, own, linked, valid, commit, resolve]

theorem unregister (entry : Entry) (c : GuestCall.Chain) (node : Node)
    (published : origin c = entry.moduleId) (own : (GuestCall.flatten c).1.moduleId = entry.moduleId) :
    let staged := stage entry (some c) node none
    staged.2.active = node.active ∧ resolve entry (commit staged.2) = none := by
  simp [stage, allowed, published, own, commit, resolve]

end VirqBinding

namespace VirqEntry

open VirqBinding

-- Each check uses the free suffix after the deepest suspended frame.
structure Stack where
  limit : Nat
  used : Nat

structure Tail where
  depth : Stack
  locals : Stack
  operands : Stack

structure Body where
  localWords : Nat
  maxOperands : Nat

def fits (st : Stack) (n : Nat) : Bool :=
  (RuntimeStack.enter st.limit st.used [n]).isSome

def admit (t : Tail) (b : Body) : Bool :=
  fits t.depth 1 && fits t.locals b.localWords && fits t.operands b.maxOperands

theorem admit_iff (t : Tail) (b : Body) :
    admit t b = true ↔ t.depth.used + 1 ≤ t.depth.limit ∧
      t.locals.used + b.localWords ≤ t.locals.limit ∧
      t.operands.used + b.maxOperands ≤ t.operands.limit := by
  simp [admit, fits, RuntimeStack.enter, and_assoc]

inductive Outcome (σ : Type) where
  | rejected (s : σ)
  | returned (value : Nat) (s : σ)
  | trapped (code : Nat) (s : σ)

variable {σ : Type}

-- Entry.functions already resolves the provider. Neither the local index nor
-- the number of export aliases is a guest function activation.
def invoke (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s : σ) : Option Target → Outcome σ
  | none => .rejected s
  | some f =>
    if admit t (body f) then
      match run f s with
      | (.ok v, after) => .returned v after
      | (.error code, after) => .trapped code after
    else .rejected s

theorem same_target (a b : Entry) (i j : Nat) (f : Target)
    (ha : a.functions i = some f) (hb : b.functions j = some f)
    (t : Tail) (body : Target → Body) (run : Target → σ → Except Nat Nat × σ) (s : σ) :
    invoke t body run s (a.functions i) = invoke t body run s (b.functions j) := by
  rw [ha, hb]

theorem refuse_before_body (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s : σ) (f : Target)
    (short : t.depth.limit < t.depth.used + 1 ∨
      t.locals.limit < t.locals.used + (body f).localWords ∨
      t.operands.limit < t.operands.used + (body f).maxOperands) :
    invoke t body run s (some f) = .rejected s := by
  have h : ¬ admit t (body f) = true := by rw [admit_iff]; omega
  simp [invoke, h]

theorem trap_after_entry (t : Tail) (body : Target → Body)
    (run : Target → σ → Except Nat Nat × σ) (s after : σ) (f : Target) (code : Nat)
    (ready : admit t (body f) = true) (fault : run f s = (.error code, after)) :
    invoke t body run s (some f) = .trapped code after := by
  simp [invoke, ready, fault]

end VirqEntry

namespace VirqSource

-- FC=12 rows 0..2 are SYSTEM, RUNTIME, FAULT. Device n occupies row 3+n.
def key (row : Nat) : Nat × Nat :=
  if row < 3 then ((row + 1) * 4096, 0) else (256 + (row - 3), row - 3)

def chain (row : Nat) : List Nat :=
  if row < 3 then [0, 2 + row] else [0, 1, 5 + (row - 3)]

def lookup (devices vector source : Nat) : Option Nat :=
  if source < devices ∧ vector = 256 + source then some (3 + source)
  else if source = 0 ∧ vector = 4096 then some 0
  else if source = 0 ∧ vector = 8192 then some 1
  else if source = 0 ∧ vector = 12288 then some 2
  else none

theorem lookup_iff (d v s r : Nat) :
    lookup d v s = some r ↔ r < 3 + d ∧ key r = (v, s) := by
  unfold lookup key
  repeat' split
  all_goals simp <;> omega

theorem unique_row (d a b : Nat) (ha : a < 3 + d) (hb : b < 3 + d)
    (same : key a = key b) : a = b := by
  have x := (lookup_iff d (key b).1 (key b).2 a).mpr ⟨ha, same⟩
  have y := (lookup_iff d (key b).1 (key b).2 b).mpr ⟨hb, rfl⟩
  exact Option.some.inj (x.symm.trans y)

def dispatch (d v s : Nat) : List Nat :=
  ((lookup d v s).map chain).getD []

theorem unregistered (d v s : Nat) (absent : ∀ r, r < 3 + d → key r ≠ (v, s)) :
    dispatch d v s = [] := by
  unfold dispatch
  cases h : lookup d v s with
  | none => rfl
  | some r =>
    obtain ⟨bound, eq⟩ := (lookup_iff d v s r).mp h
    exact (absent r bound eq).elim

theorem device_chain (d n : Nat) (bound : n < d) :
    dispatch d (256 + n) n = [0, 1, 5 + n] := by
  simp [dispatch, lookup, bound, chain]

end VirqSource

namespace VirqDispatch

inductive Operation where
  | ipcSend | ipcRecv | sysYield | schedYield | immediate

def maySuspend : Operation → Bool
  | .ipcSend | .ipcRecv | .sysYield | .schedYield => true
  | .immediate => false

-- The callback and its imports borrow the same stack tail. Only an ordinary
-- guest invocation can give the scheduler a continuation.
inductive Mode where
  | guest | handler

inductive Result where
  | completed (value : Nat) | suspended (stop : GuestCall.Stop) | trap

variable {σ : Type}

-- σ includes the router, loans, guest memory and scheduler. The operation
-- itself is supplied by the host and need not be side-effect free.
def dispatch (host : GuestCall.Frame → Operation → σ → Result × σ)
    (mode : Mode) (op : Operation) (s : σ) : GuestCall.Chain → Result × σ
  | .imported child _ _ => dispatch host mode op s child
  | .active leaf _ =>
    match mode with
    | .handler => if maySuspend op then (.trap, s) else host leaf op s
    | .guest => host leaf op s

theorem trap_before_host (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (blocked : maySuspend op = true) :
    dispatch host .handler op s chain = (.trap, s) := by
  induction chain with
  | active => simp [dispatch, blocked]
  | imported _ _ _ ih => exact ih

theorem ordinary_dispatch (host : GuestCall.Frame → Operation → σ → Result × σ)
    (chain : GuestCall.Chain) (op : Operation) (s : σ) (mode : Mode)
    (allowed : mode = .guest ∨ maySuspend op = false) :
    dispatch host mode op s chain = host (GuestCall.flatten chain).1 op s := by
  induction chain with
  | active =>
    rcases allowed with rfl | h
    · rfl
    · cases mode <;> simp [dispatch, GuestCall.flatten, h]
  | imported _ _ _ ih => exact ih

end VirqDispatch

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

/- TEST-MEM-01b. A single typed pool slot belongs to the task that acquired it.
   The payload type stays local to the implementation, outside WIT. -/
namespace TypedSlot

structure Ref (α : Type) where
  owner : Nat
  value : α

def acquire (owner : Nat) (value : α) : Option (Ref α) → Option (Ref α)
  | none => some ⟨owner, value⟩
  | some _ => none

def release (caller : Nat) (slot : Ref α) : Option (Ref α) :=
  if caller = slot.owner then none else some slot

theorem exclusive (owner other : Nat) (diff : other ≠ owner) (value next : α) :
    let slot : Ref α := ⟨owner, value⟩
    acquire owner value none = some slot ∧
    acquire other next (some slot) = none ∧
    release other slot = some slot ∧ release owner slot = none := by
  simp [acquire, release, diff]

end TypedSlot

/-- Single entry-point capacity check guarantees every push within `maxWords` stays in range. -/
theorem entry_capacity_check_sound (opBase maxWords opLimit h : Nat)
    (hEntry : opBase + maxWords ≤ opLimit)
    (hHeight : h < maxWords) :
    opBase + h < opLimit := by
  omega

namespace StackScan

/-- T1. Control at the boundary after an instruction. The structured decoder
    supplies the false edge at else and the incoming exits at end. A loop
    back-edge targets its head and is not an incoming exit. -/
inductive Flow where
  | next
  | stop
  | alternate (fromIf : Bool)
  | join (incoming : Bool)

def Flow.advance (live : Bool) : Flow → Bool
  | .next => live
  | .stop => false
  | .alternate fromIf => fromIf
  | .join incoming => live || incoming

abbrev Boundary := Flow × List ValType

def words (ts : List ValType) : Nat := (ts.map valTypeWords).sum

/-- One pass over decoded boundaries, with separate uses for value count and word height. -/
def peak (size : List ValType → Nat) (live : Bool) (seen : Nat) : List Boundary → Nat
  | [] => seen
  | (flow, ts) :: rest =>
    let active := flow.advance live
    peak size active (if active then max seen (size ts) else seen) rest

/-- Only boundaries with a control-flow predecessor impose a capacity obligation. -/
def fits (size : List ValType → Nat) (limit : Nat) (live : Bool) : List Boundary → Prop
  | [] => True
  | (flow, ts) :: rest =>
    (flow.advance live = true → size ts ≤ limit) ∧ fits size limit (flow.advance live) rest

theorem peak_le_iff (size : List ValType → Nat) (limit seen : Nat) (live : Bool)
    (trace : List Boundary) :
    peak size live seen trace ≤ limit ↔ seen ≤ limit ∧ fits size limit live trace := by
  induction trace generalizing live seen with
  | nil => simp [peak, fits]
  | cons b rest ih =>
    obtain ⟨flow, ts⟩ := b
    cases h : flow.advance live <;> simp [peak, fits, h, ih, Nat.max_le, and_assoc]

/-- An arbitrary run of ordinary instructions after a terminator cannot change
    the maximum or prevent a subsequent reachable join. -/
theorem dead_run (size : List ValType → Nat) (seen : Nat) (dead : List (List ValType))
    (rest : List Boundary) :
    peak size false seen (dead.map (fun ts => (Flow.next, ts)) ++ rest) =
      peak size false seen rest := by
  induction dead with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem entry_fits_iff (base limit : Nat) (valid : base ≤ limit) (trace : List Boundary) :
    base + peak words true 0 trace ≤ limit ↔ fits words (limit - base) true trace := by
  have bound := peak_le_iff words (limit - base) 0 true trace
  rw [and_iff_right (Nat.zero_le _)] at bound
  rw [← bound]
  omega

example : peak words true 0 [(.next, [.i32]), (.stop, []), (.next, [.i32, .i64]),
    (.join false, [.i64, .i64]), (.join true, [.i64])] = 2 := by decide

end StackScan

namespace StackOp

open StackScan

/-- TEST-INTP-109. Types are ordered from the frame base to the top. -/
theorem drop_height (live : List ValType) (t : ValType) :
    let sp := words (live ++ [t])
    valTypeWords t ≤ sp ∧ sp - valTypeWords t = words live := by
  simp [words]

theorem select_height (live : List ValType) (t : ValType) :
    let sp := words (live ++ [t, t, .i32])
    let w := valTypeWords t
    2 * w + 1 ≤ sp ∧ sp - 1 - w = words (live ++ [t]) ∧
      sp - 1 - w - w = words live := by
  simp only [words, List.map_append, List.map_cons, List.map_nil, List.sum_append,
    List.sum_cons, List.sum_nil]
  have one : valTypeWords .i32 = 1 := rfl
  omega

/-- The false path copies the second raw value over the first. The
    nonzero path only changes SP. The suffix past SP is unobservable. -/
def selectWords (live a b : List Word32) (cond : Word32) (w : Nat) : List Word32 :=
  (live ++ (if cond = 0 then b.take (if w = 2 then 2 else 1) else a) ++ b ++ [cond]).take (live.length + w)

theorem select_result (live a b : List Word32) (cond : Word32) (t : ValType)
    (ha : a.length = valTypeWords t) (hb : b.length = valTypeWords t) :
    selectWords live a b cond (valTypeWords t) =
      live ++ (if cond = 0 then b else a) := by
  have width : (if valTypeWords t = 2 then 2 else 1) = valTypeWords t := by
    cases t <;> decide
  have short : b.take (valTypeWords t) = b := List.take_of_length_le (Nat.le_of_eq hb)
  unfold selectWords
  rw [width, short, List.append_assoc (live ++ _) b]
  have keep (v : List Word32) (h : v.length = valTypeWords t) :
      (live ++ v ++ (b ++ [cond])).take (live.length + valTypeWords t) = live ++ v := by
    rw [← h, ← List.length_append, List.take_left]
  split
  · exact keep b hb
  · exact keep a ha

end StackOp

namespace SlotRecord

/-- The capacity is exclusive, including at powers of two. The local marker
    takes one of the four bits available after the width and wide flag. -/
def radix (isLocal : Bool) : Nat := 2 ^ (8 - 3 - 1 - isLocal.toNat)

def compact (isLocal : Bool) (capacity : Nat) : Bool :=
  decide (capacity ≤ radix isLocal * 256)

def length (isLocal : Bool) (capacity : Nat) : Nat :=
  if compact isLocal capacity then 2 else 3

theorem minimal (isLocal : Bool) (capacity : Nat) (valid : capacity ≤ 65536) :
    let n := length isLocal capacity
    capacity ≤ (if n = 2 then radix isLocal * 256 else 65536) ∧
      (n = 3 → ∃ idx < capacity, radix isLocal * 256 ≤ idx) := by
  by_cases h : capacity ≤ radix isLocal * 256
  · simp [length, compact, h]
  · refine ⟨?_, fun _ => ⟨radix isLocal * 256, by omega, Nat.le_refl _⟩⟩
    simpa [length, compact, h] using valid

def encode (isLocal : Bool) (capacity idx width : Nat) (wide : Bool) : List UInt8 :=
  let base := (if isLocal then 128 else 0) + radix isLocal * ((if wide then 8 else 0) + width)
  if compact isLocal capacity then [UInt8.ofNat (base + idx / 256), UInt8.ofNat idx]
  else [UInt8.ofNat base, UInt8.ofNat idx, UInt8.ofNat (idx / 256)]

def correct (isLocal : Bool) (capacity idx width : Nat) (wide : Bool) : Prop :=
  let bytes := encode isLocal capacity idx width wide
  let tag := bytes[0]!.toNat
  let high := if compact isLocal capacity then tag % radix isLocal else bytes[2]!.toNat
  bytes.length = length isLocal capacity ∧ (isLocal = true → 0x57 < tag) ∧
    ((tag / radix isLocal) / 8 % 2 = 1 ↔ wide = true) ∧
    tag / radix isLocal % 8 = width ∧ high * 256 + bytes[1]!.toNat = idx

theorem roundtrip (isLocal : Bool) (capacity idx width : Nat) (wide : Bool)
    (valid : capacity ≤ 65536) (inside : idx < capacity)
    (short : 2 ≤ width) (long : width ≤ 6) :
    correct isLocal capacity idx width wide := by
  by_cases h : capacity ≤ radix isLocal * 256 <;>
    simp [correct, encode, length, compact, h] <;>
    cases isLocal <;> cases wide <;> simp [radix] at * <;> omega

end SlotRecord

namespace GlobalSlot

/-- The Loader concatenates imports and definitions in index order.
    The header carries a count, not the largest index. -/
theorem count_fits (imports defs limit : Nat) (cfg : limit ≤ 65535)
    (accepted : imports + defs ≤ limit) :
    (BitVec.ofNat 16 (imports + defs)).toNat = imports + defs := by
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt]
  omega

structure Slot where
  ty : ValType
  writable : Bool

/-- Resolve the full immediate before narrowing it to the annotation. -/
def resolve (slots : List Slot) (idx : Nat) (write : Bool) : Option Slot := do
  let slot ← slots[idx]?
  if !write || slot.writable then some slot else none

/-- TEST-LOAD-67. The interpreter's annotation and the JIT's original
    immediate select the same slot. The instance has one value per slot. -/
theorem resolved (slots : List Slot) (idx : Nat) (write : Bool) (slot : Slot)
    (limit : Nat) (cfg : limit ≤ 65535) (count : slots.length ≤ limit)
    (ok : resolve slots idx write = some slot) :
    idx < slots.length ∧ slots[idx]? = some slot ∧ (write = true → slot.writable = true) ∧
      ∀ leb : Nat, 1 ≤ leb → leb ≤ 5 →
        SlotRecord.correct false limit idx (1 + leb) (decide (valTypeWords slot.ty = 2)) := by
  unfold resolve at ok
  cases found : slots[idx]? with
  | none => simp [found] at ok
  | some defn =>
    have inside := (List.getElem?_eq_some_iff.mp found).choose
    have legal : defn = slot ∧ (write = true → slot.writable = true) := by
      cases write <;> cases hw : defn.writable <;> simp [found, hw] at ok ⊢ <;>
        subst slot <;> simp_all
    refine ⟨inside, congrArg some legal.1, legal.2, ?_⟩
    intro leb lo hi
    apply SlotRecord.roundtrip <;> omega

/-- A module instance starts with one value for every resolved slot. -/
theorem initial_value {α : Type} (slots : List Slot) (init : Slot → α)
    (idx : Nat) (slot : Slot) (found : slots[idx]? = some slot) :
    (slots.map init)[idx]? = some (init slot) := by
  simp [List.getElem?_map, found]

/-- TEST-INTP-110. A typed set consumes exactly the resolved value. -/
theorem set_height (live : List ValType) (slot : Slot) :
    let sp := StackScan.words (live ++ [slot.ty])
    valTypeWords slot.ty ≤ sp ∧ sp - valTypeWords slot.ty = StackScan.words live :=
  StackOp.drop_height live slot.ty

end GlobalSlot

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

/-- Every local occupies a nonempty interval inside the packed frame. -/
theorem packOffsetsAux_extent (cursor : Nat) (ts : List ValType) :
    (packOffsetsAux cursor ts).2 ≤ cursor + 2 * ts.length ∧
    ∀ r ∈ (packOffsetsAux cursor ts).1,
      1 ≤ r.2 ∧ r.1 + r.2 ≤ (packOffsetsAux cursor ts).2 := by
  induction ts generalizing cursor with
  | nil => simp [packOffsetsAux]
  | cons t rest ih =>
    obtain ⟨bound, slots⟩ := ih (cursor + valTypeWords t)
    obtain ⟨pos, width⟩ := valTypeWords_pos t
    simp only [packOffsetsAux, List.length_cons]
    refine ⟨by omega, ?_⟩
    intro r hr
    rcases List.mem_cons.mp hr with h | h
    · subst r
      exact ⟨pos, packOffsetsAux_end_le_final cursor t rest⟩
    · exact slots r h

/-- TEST-CFG-18, TEST-LOAD-65. The configuration bounds the whole frame,
    including the second word of the last wide local, before narrowing. -/
theorem packed_local_fits (args locals : List ValType) (maxArgs maxLocals : Nat)
    (params : args.length ≤ maxArgs) (decls : locals.length ≤ maxLocals) :
    let layout := packOffsetsAux 0 (args ++ locals)
    let capacity := 2 * (maxLocals + maxArgs)
    layout.2 ≤ capacity ∧ ∀ r ∈ layout.1, r.1 < capacity ∧ r.1 + r.2 ≤ capacity := by
  obtain ⟨bound, slots⟩ := packOffsetsAux_extent 0 (args ++ locals)
  rw [List.length_append] at bound
  refine ⟨by omega, ?_⟩
  intro r hr
  obtain ⟨pos, last⟩ := slots r hr
  omega

theorem frame_local_record (args locals : List ValType) (maxArgs maxLocals : Nat)
    (cfg : 2 * (maxLocals + maxArgs) ≤ 2 ^ 14)
    (params : args.length ≤ maxArgs) (decls : locals.length ≤ maxLocals)
    (r : Nat × Nat) (slot : r ∈ (packOffsetsAux 0 (args ++ locals)).1)
    (leb : Nat) (size : 1 ≤ leb ∧ leb ≤ 5) :
    SlotRecord.correct true (2 * (maxLocals + maxArgs)) r.1 (1 + leb) (decide (r.2 = 2)) := by
  have fits := (packed_local_fits args locals maxArgs maxLocals params decls).2 r slot
  exact SlotRecord.roundtrip _ _ _ _ _ (by omega) fits.1 (by omega) (by omega)

/-- Non-vacuity witness: `[i32, i64, f32, f64]` packs tightly into 6 words (`[0, 1, 3, 4]`). -/
example : packOffsetsAux 0 [.i32, .i64, .f32, .f64] =
    ([(0, 1), (1, 2), (3, 1), (4, 2)], 6) := by decide

namespace AnnotationIndex

/-- The if target and long call records use a little-endian index. -/
def encode (index : Nat) : List UInt8 :=
  [UInt8.ofNat index, UInt8.ofNat (index / 256)]

def decode : List UInt8 → Option Nat
  | [lo, hi] => some (lo.toNat + 256 * hi.toNat)
  | _ => none

theorem roundtrip (index : Nat) (fits : index < 65536) :
    (encode index).length = 2 ∧ decode (encode index) = some index := by
  refine ⟨rfl, ?_⟩
  simp [decode, encode, UInt8.toNat_ofNat']
  omega

/-- Direct calls use the combined function limit; indirect calls use the type limit.
    Neither record needs a sentinel. The module header stores counts, not indices. -/
def callSize (limit : Nat) : Nat := if limit ≤ 2 ^ 8 then 1 else 2

def callBytes (limit index : Nat) : List UInt8 :=
  if limit ≤ 2 ^ 8 then [UInt8.ofNat index] else encode index

def readCall (limit : Nat) (bytes : List UInt8) : Option Nat :=
  if limit ≤ 2 ^ 8 then
    match bytes with
    | [lo] => some lo.toNat
    | _ => none
  else decode bytes

theorem count_fits (count limit : Nat) (cfg : limit < 2 ^ 16) (accepted : count ≤ limit) :
    (BitVec.ofNat 16 count).toNat = count := by
  rw [BitVec.toNat_ofNat, Nat.mod_eq_of_lt]
  omega

theorem call_minimal (limit : Nat) (cfg : limit < 2 ^ 16) :
    limit ≤ 2 ^ (8 * callSize limit) ∧
    (callSize limit = 2 → ∃ i < limit, (UInt8.ofNat i).toNat ≠ i) := by
  by_cases h : limit ≤ 2 ^ 8
  · simp [callSize, h]
  · refine ⟨?_, fun _ => ⟨256, by omega, by decide⟩⟩
    simp [callSize, h]
    omega

/-- The source index is valid by prior Wasm validation, including index 255. -/
theorem call_roundtrip (count limit index : Nat) (cfg : limit < 2 ^ 16)
    (accepted : count ≤ limit) (valid : index < count) :
    (callBytes limit index).length = callSize limit ∧
      readCall limit (callBytes limit index) = some index := by
  by_cases h : limit ≤ 2 ^ 8
  · simp [callBytes, callSize, readCall, h, UInt8.toNat_ofNat']
    omega
  · simpa [callBytes, callSize, readCall, h] using roundtrip index (by omega)

end AnnotationIndex

namespace StaticDispatch

/-- The slot entry captures only constants. The final component is the
    successor annotation cursor. Value movement is handled by the opcode. -/
def slotEntry (scale highAt modulus size : Nat) (pool : List UInt8) (rel : Nat) :
    Nat × Nat × Bool × Nat :=
  let tag := pool[0]!.toNat
  (pool[highAt]!.toNat % modulus * 256 + pool[1]!.toNat, tag / scale % 8,
    decide (tag / scale / 8 % 2 = 1), rel + size)

def bindSlot (isLocal : Bool) (capacity : Nat) :
    List UInt8 → Nat → Nat × Nat × Bool × Nat :=
  let scale := SlotRecord.radix isLocal
  if SlotRecord.compact isLocal capacity then slotEntry scale 0 scale 2
  else slotEntry scale 2 256 3

/-- TEST-INTP-115. Local get/set/tee and global get/set read precisely
    the encoded prefix, independently of all subsequent annotations. -/
theorem slot_prefix (isLocal : Bool) (capacity idx width rel : Nat) (wide : Bool)
    (rest : List UInt8) (valid : capacity ≤ 65536) (inside : idx < capacity)
    (short : 2 ≤ width) (long : width ≤ 6) :
    let record := SlotRecord.encode isLocal capacity idx width wide
    bindSlot isLocal capacity (record ++ rest) rel = (idx, width, wide, rel + record.length) := by
  have h := SlotRecord.roundtrip isLocal capacity idx width wide valid inside short long
  cases small : SlotRecord.compact isLocal capacity <;>
    simp [SlotRecord.correct, SlotRecord.encode, SlotRecord.length, small, bindSlot, slotEntry] at h ⊢ <;>
    rcases h with ⟨_, flag, len, off⟩ <;> simp [len, off, flag]

def bindCall (limit : Nat) : List UInt8 → Nat :=
  if limit ≤ 2 ^ 8 then fun p => p[0]!.toNat
  else fun p => p[0]!.toNat + 256 * p[1]!.toNat

/-- Direct and indirect entries are bound independently to their own limit. -/
theorem call_prefix (count limit idx : Nat) (rest : List UInt8)
    (cfg : limit < 2 ^ 16) (accepted : count ≤ limit) (valid : idx < count) :
    bindCall limit (AnnotationIndex.callBytes limit idx ++ rest) = idx := by
  have h := (AnnotationIndex.call_roundtrip count limit idx cfg accepted valid).2
  by_cases small : limit ≤ 2 ^ 8 <;>
    simpa [bindCall, AnnotationIndex.callBytes, AnnotationIndex.readCall, small,
      AnnotationIndex.encode, AnnotationIndex.decode] using h

end StaticDispatch

namespace StackEffect

/-- Word counts along a single normal path, relative to its entry SP. -/
structure Effect where
  required : Int
  delta : Int
  peak : Int
  deriving DecidableEq

def empty : Effect := ⟨0, 0, 0⟩
def op (p q : Nat) : Effect := ⟨p, (q : Int) - p, max 0 ((q : Int) - p)⟩
def seq (a b : Effect) : Effect :=
  ⟨max a.required (b.required - a.delta), a.delta + b.delta,
   max a.peak (a.delta + b.peak)⟩

def Valid (a : Effect) : Prop :=
  0 ≤ a.required ∧ 0 ≤ a.peak ∧ 0 ≤ a.required + a.delta ∧ a.delta ≤ a.peak

theorem op_valid (p q : Nat) : Valid (op p q) := by
  unfold Valid op
  simp only
  omega

theorem seq_valid {a b : Effect} (ha : Valid a) (hb : Valid b) : Valid (seq a b) := by
  unfold Valid at *
  simp only [seq]
  omega

theorem effect_identity (a : Effect) (h : Valid a) :
    seq empty a = a ∧ seq a empty = a := by
  cases a
  simp [Valid, seq, empty] at *
  omega

theorem effect_assoc (a b c : Effect) :
    seq (seq a b) c = seq a (seq b c) := by
  simp [seq]
  omega

theorem effect_required (a b : Effect) (s : Int) :
    (seq a b).required ≤ s ↔ a.required ≤ s ∧ b.required ≤ s + a.delta := by
  simp [seq]; omega

theorem effect_delta (a b : Effect) (s : Int) :
    s + (seq a b).delta = s + a.delta + b.delta := by
  simp [seq, Int.add_assoc]

theorem effect_peak (a b : Effect) (s m : Int) :
    s + (seq a b).peak ≤ m ↔ s + a.peak ≤ m ∧ s + a.delta + b.peak ≤ m := by
  simp [seq]; omega

def summarize : List (Nat × Nat) → Effect
  | [] => empty
  | (p,q) :: rest => seq (op p q) (summarize rest)

theorem summary_valid (ops : List (Nat × Nat)) : Valid (summarize ops) := by
  induction ops with
  | nil => simp [Valid, summarize, empty]
  | cons pq rest ih => exact seq_valid (op_valid pq.1 pq.2) ih

/-- Independent sequential semantics: pop before push, including the empty path. -/
def safe : List (Nat × Nat) → Int → Int → Prop
  | [], s, m => 0 ≤ s ∧ s ≤ m
  | (p,q) :: rest, s, m => p ≤ s ∧ s ≤ m ∧ safe rest (s - p + q) m

theorem trace_stack_bound (ops : List (Nat × Nat)) (s m : Int) :
    safe ops s m ↔ (summarize ops).required ≤ s ∧ s + (summarize ops).peak ≤ m := by
  induction ops generalizing s with
  | nil => simp [safe, summarize, empty]
  | cons pq rest ih =>
    obtain ⟨p,q⟩ := pq
    rw [safe, summarize, effect_required, effect_peak, ih]
    have hp := (summary_valid rest).2.1
    simp only [op]
    omega

/-- A fused local/local i32 add with a local destination needs no shared
    temporaries. Its entry and exit agree and its peak can only decrease. -/
theorem rpn_effect_preserved :
    let src := summarize [(0,1), (0,1), (2,1), (1,0)]
    src.required = empty.required ∧ src.delta = empty.delta ∧
      src.peak = 2 ∧ empty.peak ≤ src.peak := by decide

/-- A pending terminator acts on exactly the SP left by the trace body. -/
theorem trace_exit_preserved (body term : Effect) (s m : Int) (k : Int → α) :
    ((seq body term).required ≤ s ∧ s + (seq body term).peak ≤ m ↔
      (body.required ≤ s ∧ s + body.peak ≤ m) ∧
      (term.required ≤ s + body.delta ∧ s + body.delta + term.peak ≤ m)) ∧
    k (s + (seq body term).delta) = k (s + body.delta + term.delta) := by
  rw [effect_required, effect_peak, effect_delta]
  exact ⟨by omega, rfl⟩

end StackEffect

namespace FcHead

def sat (tag : UInt8) : Bool := decide (49 ≤ tag.toNat ∧ tag.toNat < 57)

def code (sub : Fin 8) := UInt8.ofNat (49 + sub.val)

theorem sat_code (sub : Fin 8) :
    sat (code sub) = true ∧ (code sub).toNat - 49 = sub.val := by
  simp [sat, code, UInt8.toNat_ofNat', Nat.mod_eq_of_lt (show 49 + sub.val < 256 by omega)]
  omega

def step (rpn : Bool) (readExpr : List UInt8 → Nat × Nat)
    (ip rel : Nat) (pool : List UInt8) : Nat × Nat :=
  let delta := if rpn && sat pool[0]! then readExpr pool else (pool[0]!.toNat, 2)
  (ip + delta.1, rel + delta.2)

theorem bulk (rpn copy : Bool) (leb ip rel : Nat) (rest : List UInt8)
    (readExpr : List UInt8 → Nat × Nat) (lo : 1 ≤ leb) (hi : leb ≤ 5) :
    let width := 1 + leb + if copy then 2 else 1
    let sub : UInt8 := if copy then 10 else 11
    width ≤ 8 ∧ sat (UInt8.ofNat width) = false ∧
      step rpn readExpr ip rel (UInt8.ofNat width :: sub :: rest) = (ip + width, rel + 2) := by
  intro width sub
  have small : width ≤ 8 := by unfold width; split <;> omega
  have exactWidth : (UInt8.ofNat width).toNat = width := by
    simp [Nat.mod_eq_of_lt (show width < 256 by omega)]
  have ne : sat (UInt8.ofNat width) = false := by
    unfold sat
    rw [exactWidth]
    simp; omega
  exact ⟨small, ne, by simp [step, ne, exactWidth]⟩

theorem saturation (sub : Fin 8) (tail : List UInt8) (ip rel : Nat)
    (readExpr : List UInt8 → Nat × Nat) :
    let expr := code sub :: tail
    let delta := readExpr expr
    step true readExpr ip rel expr = (ip + delta.1, rel + delta.2) := by
  simp [step, (sat_code sub).1]

theorem standalone (sub : Fin 8) (width : UInt8) (ip rel : Nat) (rest : List UInt8) :
    let reader := fun p : List UInt8 => (p[2]!.toNat, 3)
    step true reader ip rel (code sub :: 10 :: width :: rest) = (ip + width.toNat, rel + 3) ∧
      step false reader ip rel (width :: UInt8.ofNat sub.val :: rest) = (ip + width.toNat, rel + 2) := by
  simp [step, (sat_code sub).1]

/-- A completed expression contributes its original code length, its
    annotation length, and the stack pointer at its terminator. -/
structure Segment where
  code : Nat
  bytes : Nat
  sp : Nat

/-- Outer dispatch commits both cursors and the stack after each expression. -/
def separate : List Segment → Nat → Nat → Nat → Nat × Nat × Nat
  | [], ip, rel, sp => (ip, rel, sp)
  | s :: ss, ip, rel, _ => separate ss (ip + s.code) (rel + s.bytes) s.sp

/-- Inline continuation advances the pool reader and rollback point immediately,
    deferring the PC update until exit or trap. -/
def linked : List Segment → Nat → Nat → Nat → Nat × Nat × Nat
  | [], total, rel, rollback => (total, rel, rollback)
  | s :: ss, total, rel, _ => linked ss (total + s.code) (rel + s.bytes) s.sp

theorem linked_cursors (ss : List Segment) (ip total rel sp : Nat) :
    let r := linked ss total rel sp
    (ip + r.1, r.2) = separate ss (ip + total) rel sp := by
  induction ss generalizing total rel sp with
  | nil => rfl
  | cons s ss ih => simp only [linked, separate, Nat.add_assoc]; exact ih _ _ _

/-- A saturation element can follow any completed prefix. A trap in the next
    expression uses its own displacement and the last completed stack pointer. -/
theorem saturation_trap (before : List Segment) (fc : Segment) (ip rel sp delta : Nat) :
    let r := linked (before ++ [fc]) 0 rel sp
    let earlier := separate before ip rel sp
    (ip + (r.1 + delta), r.2) =
      (earlier.1 + fc.code + delta, earlier.2.1 + fc.bytes, fc.sp) := by
  have append (xs : List Segment) (pc cursor top : Nat) :
      separate (xs ++ [fc]) pc cursor top =
      let prev := separate xs pc cursor top
      (prev.1 + fc.code, prev.2.1 + fc.bytes, fc.sp) := by
    induction xs generalizing pc cursor top with
    | nil => rfl
    | cons x xs ih => exact ih _ _ _
  have h := linked_cursors (before ++ [fc]) ip 0 rel sp
  simp only [Nat.add_zero, append, Prod.mk.injEq] at h
  simp only [← Nat.add_assoc, h.1, h.2]

end FcHead

namespace GuestCall

/-- TEST-INTP-10. Only a successful capacity check consumes the argument suffix.
    The live list length is the caller's SP. -/
def admitCall (tail : VirqEntry.Tail) (body : VirqEntry.Body)
    (stack : List Word32) (paramWords : Nat) : Bool × List Word32 :=
  let base := stack.length - paramWords
  let available := { tail with operands := { tail.operands with used := base } }
  if VirqEntry.admit available body then (true, stack.take base) else (false, stack)

/-- TEST-INTP-80. Given space for the frame and locals, testing the loader's
    peak once at the prospective base covers exactly the reachable boundaries.
    The argument suffix is still present when admission is decided. -/
theorem entry_peak_iff (tail : VirqEntry.Tail) (locals : Nat)
    (live args : List Word32) (trace : List StackScan.Boundary)
    (depthOK : tail.depth.used + 1 ≤ tail.depth.limit)
    (localsOK : tail.locals.used + locals ≤ tail.locals.limit)
    (valid : live.length ≤ tail.operands.limit) :
    admitCall tail ⟨locals, StackScan.peak StackScan.words true 0 trace⟩
        (live ++ args) args.length = (true, live) ↔
      StackScan.fits StackScan.words (tail.operands.limit - live.length) true trace := by
  rw [← StackScan.entry_fits_iff _ _ valid]
  simp [admitCall, VirqEntry.admit_iff, depthOK, localsOK]

theorem refused_call_preserves_stack (tail : VirqEntry.Tail) (body : VirqEntry.Body)
    (live args : List Word32)
    (short : tail.depth.limit < tail.depth.used + 1 ∨
      tail.locals.limit < tail.locals.used + body.localWords ∨
      tail.operands.limit < live.length + body.maxOperands) :
    admitCall tail body (live ++ args) args.length = (false, live ++ args) := by
  simp [admitCall, VirqEntry.admit_iff]
  omega

example : admitCall ⟨⟨2, 1⟩, ⟨4, 1⟩, ⟨6, 5⟩⟩ ⟨3, 3⟩ [11, 0, 22, 0, 39] 1 =
    (false, [11, 0, 22, 0, 39]) := by decide
example : admitCall ⟨⟨2, 1⟩, ⟨4, 1⟩, ⟨7, 5⟩⟩ ⟨3, 3⟩ [11, 0, 22, 0, 39] 1 =
    (true, [11, 0, 22, 0]) := by decide

/-- The saved continuation points past the instruction only after admission.
    A capacity failure in the caller unwinds from the calling instruction. -/
def localContinuation (caller : Frame) (rest : List Frame) (width : Nat)
    (tail : VirqEntry.Tail) (body : VirqEntry.Body) (code : Nat) (reason : String) :
    Except Fault Frame :=
  if VirqEntry.admit tail body then .ok { caller with pc := caller.pc + width }
  else .error (unwind code reason (.active caller rest)).1

theorem refused_call_site (caller : Frame) (rest : List Frame) (width : Nat)
    (tail : VirqEntry.Tail) (body : VirqEntry.Body) (code : Nat) (reason : String)
    (short : tail.depth.limit < tail.depth.used + 1 ∨
      tail.locals.limit < tail.locals.used + body.localWords ∨
      tail.operands.limit < tail.operands.used + body.maxOperands) :
    localContinuation caller rest width tail body code reason =
      .error ⟨caller.moduleId, caller.functionId, caller.pc, code, reason⟩ := by
  have failed : ¬ VirqEntry.admit tail body = true := by rw [VirqEntry.admit_iff]; omega
  simp [localContinuation, failed, one_trap, flatten, capture]

example : localContinuation ⟨0, 1, 32, [39], []⟩ [] 2
    ⟨⟨2, 1⟩, ⟨4, 1⟩, ⟨6, 4⟩⟩ ⟨3, 3⟩ 7 "capacity" =
    .error ⟨0, 1, 32, 7, "capacity"⟩ := by rfl

/-- Loader checks physical fallthrough once, after assigning annotation offsets. -/
def checkSuccessor (endPc rel bytes headPc entryRel : Nat) : Bool :=
  decide (headPc = endPc ∧ entryRel = rel + bytes)

theorem checked_cursor {endPc rel bytes headPc entryRel : Nat}
    (h : checkSuccessor endPc rel bytes headPc entryRel = true) :
    headPc = endPc ∧ entryRel = rel + bytes :=
  of_decide_eq_true h

/-- Module-local metadata shared by all calls returning to this block. -/
structure ReturnBlock where
  headPc : Nat
  entryRel : Nat
  entryStackWords : Nat

structure FunctionView where
  functionId : Nat
  localSlotCount : Nat

/-- TEST-INTP-75. Low half: caller's module function index (including imports).
    High half: return block index. Both reserve 0xffff. -/
abbrev CallFrame := Word32

def packFrame (fn block : Nat) : Option CallFrame :=
  if fn < 65535 ∧ block < 65535 then some (BitVec.ofNat 32 (fn + 65536 * block))
  else none

def frameFunction (frame : CallFrame) : Nat := frame.toNat % 65536
def frameBlock (frame : CallFrame) : Nat := frame.toNat / 65536

theorem frame_roundtrip (fn block : Nat) (f : fn < 65535) (b : block < 65535) :
    (packFrame fn block).map (fun w => (frameFunction w, frameBlock w)) =
      some (fn, block) := by
  simp [packFrame, f, b, frameFunction, frameBlock, BitVec.toNat_ofNat]
  omega

-- TEST-LOAD-62. The count is one past the last index. The reserved
-- sentinel cannot be stored as a return site in any accepted module.
theorem block_count_iff (count fn : Nat) (f : fn < 65535) :
    count ≤ 65535 ↔ ∀ i, i < count →
      (packFrame fn i).map (fun w => (frameFunction w, frameBlock w)) = some (fn, i) := by
  constructor
  · intro bound i hi
    exact frame_roundtrip fn i f (by omega)
  · intro all
    apply Nat.le_of_not_gt
    intro excess
    have bad := all 65535 (by omega)
    simp [packFrame] at bad

def resolveFrame (imports : Nat) (functions : Array FunctionView) (blocks : Array ReturnBlock)
    (frame : CallFrame) : Option (FunctionView × ReturnBlock) := do
  let fn := frameFunction frame
  guard (imports ≤ fn)
  let view ← functions[fn - imports]?
  let block ← blocks[frameBlock frame]?
  return (view, block)

/-- Each index directly addresses its own module table. Only the function
    table omits the import prefix. -/
theorem resolve_packed_frame (imports fn index : Nat) (functions : Array FunctionView)
    (blocks : Array ReturnBlock) (view : FunctionView) (block : ReturnBlock)
    (f : fn < 65535) (b : index < 65535) (defined : imports ≤ fn)
    (caller : functions[fn - imports]? = some view) (target : blocks[index]? = some block) :
    (packFrame fn index).bind (resolveFrame imports functions blocks) = some (view, block) := by
  have h := frame_roundtrip fn index f b
  cases hpack : packFrame fn index with
  | none => simp [hpack] at h
  | some frame =>
    simp [hpack] at h
    simp [resolveFrame, h.1, h.2, defined, guard, caller, target]

example : packFrame 65534 65534 = some 0xfffefffe := by decide
example : packFrame 65535 0 = none ∧ packFrame 0 65535 = none := by decide

/-- The logical continuation supplies the expected PC for comparison.
    The concrete CallFrame obtains that PC solely from its return block. -/
def returnAtBlock (block : ReturnBlock) (results : List Nat) (stack : List Frame) :
    Option (Frame × Nat × List Frame) := do
  let (caller, rest) ← returnTo results stack
  guard (block.headPc == caller.pc)
  return ({ caller with pc := block.headPc }, block.entryRel, rest)

/-- TEST-INTP-27. Given the loader's post-call block, returning without a
    saved annotation cursor agrees with stepping over the configured call record. -/
theorem return_block_cursor (caller saved : Frame) (rest : List Frame) (width rel limit : Nat)
    (tail : VirqEntry.Tail) (body : VirqEntry.Body) (code : Nat) (reason : String)
    (block : ReturnBlock) (results : List Nat)
    (accepted : localContinuation caller rest width tail body code reason = .ok saved)
    (checked :
      checkSuccessor (caller.pc + width) rel (AnnotationIndex.callSize limit) block.headPc block.entryRel = true) :
    returnAtBlock block results (saved :: rest) =
      some ({ caller with pc := caller.pc + width, operands := results ++ caller.operands },
        rel + AnnotationIndex.callSize limit, rest) := by
  obtain ⟨head, offset⟩ := checked_cursor checked
  unfold localContinuation at accepted
  split at accepted
  · cases accepted
    simp [returnAtBlock, returnTo, head, offset, guard]
  · contradiction

example : returnAtBlock ⟨34, 10, 2⟩ [3] [⟨0, 1, 34, [39], [7]⟩] =
    some (⟨0, 1, 34, [3, 39], [7]⟩, 10, []) :=
  return_block_cursor ⟨0, 1, 32, [39], [7]⟩ ⟨0, 1, 34, [39], [7]⟩ [] 2 9 256
    ⟨⟨2, 1⟩, ⟨4, 1⟩, ⟨7, 4⟩⟩ ⟨3, 3⟩ 7 "capacity" ⟨34, 10, 2⟩ [3] rfl rfl

/-- TEST-INTP-98. One call owns one continuation. A suspension supplies no
    completion; even a void return supplies `some []`. Record the restored
    state presented to block dispatch, before the JIT chooses an action. -/
def returnDispatch (block : ReturnBlock) (stack : List Frame) :
    List (Option (List Nat)) → List (Frame × Nat × List Frame)
  | [] => []
  | none :: polls => returnDispatch block stack polls
  | some results :: _ => (returnAtBlock block results stack).toList

theorem return_dispatch_once (block : ReturnBlock) (caller : Frame) (rest : List Frame)
    (results : List Nat) (waits : Nat) (later : List (Option (List Nat)))
    (head : block.headPc = caller.pc) :
    let pending := List.replicate waits (none : Option (List Nat))
    returnDispatch block (caller :: rest) pending = [] ∧
    returnDispatch block (caller :: rest) (pending ++ some results :: later) =
      [({ caller with operands := results ++ caller.operands }, block.entryRel, rest)] ∧
    returnDispatch block [] (pending ++ some results :: later) = [] := by
  induction waits with
  | zero => simp [returnDispatch, returnAtBlock, returnTo, head, guard]
  | succ _ ih => simpa only [List.replicate_succ, List.cons_append, returnDispatch] using ih

example : returnDispatch ⟨34, 12, 2⟩ [⟨0, 1, 34, [8], []⟩] [none, none, some [34], some [99]] =
    [(⟨0, 1, 34, [34, 8], []⟩, 12, [])] :=
  (return_dispatch_once ⟨34, 12, 2⟩ ⟨0, 1, 34, [8], []⟩ [] [34] 2 [some [99]] rfl).2.1

/-- TEST-INTP-102. The active words are in increasing address order.
    Return the new active interval and the number of words relocated.
    Read the suffix from the original stack even when the ranges overlap. -/
def compactResult {α : Type} (stack : List α) (base count : Nat) : List α × Nat :=
  let src := stack.length - count
  if count = 0 then (stack.take base, 0)
  else if src = base then (stack, 0)
  else (stack.take base ++ stack.drop src, count)

theorem result_words {α : Type} (live extra results : List α) :
    compactResult (live ++ extra ++ results) live.length results.length =
      (live ++ results, if extra.isEmpty then 0 else results.length) := by
  cases extra <;> cases results <;> simp [compactResult, -List.append_assoc]
  simp

/-- The physical stack after compaction agrees with the top-first guest
    continuation. The caller's live words and the result order are preserved. -/
theorem compact_return (caller : Frame) (rest : List Frame) (extra results : List Nat) :
    let stack := caller.operands.reverse ++ extra ++ results.reverse
    let active := (compactResult stack caller.operands.length results.length).1
    returnTo results (caller :: rest) = some ({ caller with operands := active.reverse }, rest) := by
  have h := result_words caller.operands.reverse extra results.reverse
  simp only [List.length_reverse] at h
  simp [h, returnTo, -List.append_assoc]

/-- The callee's first local is the caller's local end. The operand SP
    includes the results, but no discarded intermediate words. -/
def restoreBases (view : FunctionView) (block : ReturnBlock) (localEnd sp : Nat) : Option (Nat × Nat) :=
  if view.localSlotCount ≤ localEnd ∧ block.entryStackWords ≤ sp then
    some (localEnd - view.localSlotCount, sp - block.entryStackWords)
  else none

/-- TEST-INTP-103. For arbitrary stack prefixes (including a suspended
    parent module), both bases follow from the resolved metadata. -/
theorem restore_caller_bases (view : FunctionView) (block : ReturnBlock) (localBase operandBase : Nat)
    (locals live extra results : List Word32)
    (packed : view.localSlotCount = locals.length)
    (height : block.entryStackWords = live.length + results.length) :
    let active := (compactResult (live ++ extra ++ results) live.length results.length).1
    restoreBases view block (localBase + locals.length) (operandBase + active.length) =
      some (localBase, operandBase) := by
  simp [result_words, -List.append_assoc, restoreBases, packed, height]

example : restoreBases ⟨1, 3⟩ ⟨34, 12, 3⟩ 7 5 = some (4, 2) := by rfl

example : compactResult ([5, 99, 7, 42] : List Word32) 1 2 = ([5, 7, 42], 2) := by decide
example : compactResult ([5, 7] : List Word32) 1 1 = ([5, 7], 0) := by decide
example : compactResult ([5, 99] : List Word32) 1 0 = ([5], 0) := by decide

/-- M2. The live operand stack is in increasing address order. Copy its argument
    suffix to the start of the new local frame without interpreting float bits. -/
def argumentFrame (params : List ValType) (stack locals : List Word32) : List Word32 :=
  stack.drop (stack.length - (params.map valTypeWords).sum) ++ locals

def readSlots (frame : List Word32) (slots : List (Nat × Nat)) : List (List Word32) :=
  slots.map fun (offset, width) => (frame.drop offset).take width

private theorem read_packed (params : List ValType) (args : List (List Word32))
    (frame locals : List Word32) (base : Nat)
    (widths : args.map List.length = params.map valTypeWords)
    (packed : frame.drop base = args.flatten ++ locals) :
    readSlots frame (packOffsetsAux base params).1 = args := by
  induction params generalizing args base with
  | nil =>
    simp at widths
    subst args
    rfl
  | cons t ts ih =>
    cases args with
    | nil => simp at widths
    | cons a rest =>
      simp only [List.map_cons, List.cons.injEq] at widths
      rw [List.flatten_cons, List.append_assoc] at packed
      simp only [packOffsetsAux, readSlots, List.map_cons, List.cons.injEq]
      constructor
      · rw [packed, ← widths.1, List.take_left]
      · apply ih rest _ widths.2
        rw [← List.drop_drop, packed, ← widths.1, List.drop_left]

/-- Each parameter recovers its original one or two words, independently of
    the caller's live prefix and the callee's remaining local slots. -/
theorem argument_words (params : List ValType) (args : List (List Word32))
    (live locals : List Word32) (widths : args.map List.length = params.map valTypeWords) :
    readSlots (argumentFrame params (live ++ args.flatten) locals)
      (packOffsetsAux 0 params).1 = args := by
  apply read_packed params args _ locals 0 widths
  simp [argumentFrame, List.length_flatten, widths]

example : readSlots (argumentFrame [.f32, .f64] [42, 0x7f800001, 1, 0x7ff00000] [0])
    (packOffsetsAux 0 [.f32, .f64]).1 = [[0x7f800001], [1, 0x7ff00000]] := by decide

end GuestCall

/-! E1/E2, TEST-INTP-96. The taken edge and block dispatch are independent
    continuations. The operand list is top first. -/
namespace AnnotationWidth

-- TEST-INTP-83. The u8 carries source bytes, not annotation bytes.
def encode (width : Nat) : Option (BitVec 8) :=
  if width ≤ 255 then some (BitVec.ofNat 8 width) else none

theorem roundtrip (width : Nat) :
    (encode width).map BitVec.toNat = some width ↔ width ≤ 255 := by
  unfold encode
  split <;> simp [BitVec.toNat_ofNat] <;> omega

-- countBytes is the encoded vector length. depths includes the default.
-- A u32 LEB128 count ≥ 128 needs at least two bytes. Each label consumes
-- at least one. Longer encodings may reduce the admissible count.
theorem table_bound (n countBytes depths : Nat)
    (large : 128 ≤ n → 2 ≤ countBytes) (labels : n + 1 ≤ depths)
    (fits : encode (1 + countBytes + depths) ≠ none) :
    n ≤ 251 ∧ 2 + 2 * (n + 1) ≤ 506 := by
  unfold encode at fits
  split at fits <;> simp at fits <;> omega

theorem two_byte_count (n : Nat) :
    encode (1 + 2 + (n + 1)) ≠ none ↔ n ≤ 251 := by
  unfold encode
  split <;> simp <;> omega

end AnnotationWidth

/- TEST-INTP-116. A single signed LEB byte supplies seven payload bits.
   Longer encodings keep the Loader's actual width even for small values. -/
namespace PlainI32

abbrev Byte := BitVec 8

def encode (width : Byte) (v : BitVec 32) : List Byte :=
  if width = 2 then [0x80 ||| (v.setWidth 8 &&& 0x7f)]
  else [width, v.setWidth 8, (v >>> 8).setWidth 8, (v >>> 16).setWidth 8, (v >>> 24).setWidth 8]

def decode : List Byte → Option (Byte × BitVec 32 × List Byte)
  | [] => none
  | tag :: rest =>
    if tag.msb then some (2, (tag.setWidth 7).signExtend 32, rest)
    else match rest with
    | a :: b :: c :: d :: tail => some (tag, d ++ c ++ b ++ a, tail)
    | _ => none

theorem short_roundtrip (payload : BitVec 7) (tail : List Byte) :
    decode (encode 2 (payload.signExtend 32) ++ tail) =
      some (2, payload.signExtend 32, tail) := by
  simp [encode, decode]
  bv_decide

theorem long_roundtrip (width : Byte) (v : BitVec 32) (tail : List Byte)
    (lo : 3 ≤ width) (hi : width ≤ 6) :
    decode (encode width v ++ tail) = some (width, v, tail) := by
  change 3 ≤ width.toNat at lo
  change width.toNat ≤ 6 at hi
  have ne : width ≠ 2 := by intro h; subst width; contradiction
  have msb : width.msb = false := by rw [BitVec.msb_eq_decide]; simp; omega
  rw [encode, ite_eq_right ne]
  simp only [List.cons_append, List.nil_append, decode, msb, Bool.false_eq_true, ite_false,
    Option.some.injEq, Prod.mk.injEq, true_and, and_true]
  apply BitVec.eq_of_getLsbD_eq
  intro i hi
  simp only [BitVec.getLsbD_append, BitVec.getLsbD_setWidth, BitVec.getLsbD_ushiftRight]
  split
  · rename_i h; simp [h]
  split
  · rename_i h; simp [h, show 8 + (i - 8) = i by omega]
  split
  · rename_i h; simp [h, show 16 + (i - 8 - 8) = i by omega]
  · simp [show i - 8 - 8 - 8 < 8 by omega, show 24 + (i - 8 - 8 - 8) = i by omega]

theorem pool_bound (xs : List (Byte × BitVec 32)) :
    (xs.flatMap fun x => encode x.1 x.2).length + 4 * (xs.filter fun x => x.1 == 2).length =
      5 * xs.length := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    rw [List.flatMap_cons, List.length_append, encode, List.filter_cons]
    simp only [beq_iff_eq]
    split <;> simp only [List.length_cons, List.length_nil] <;> omega

end PlainI32

namespace Branch

/-- Logical interval. Only the decoded view contains the exclusive end. -/
structure Block where
  headPc : Nat
  endPc : Nat
  entryRel : Nat
  nextBlockIndex : Nat
  entryWords : Nat

structure Cursor where
  blockIndex : Nat
  pc : Nat
  rel : Nat
  operands : List Nat

-- Labels are innermost first at load time. The base excludes parameters.
-- Only the target and retained width survive in the annotation.
inductive Label where
  | block (after base results : Nat)
  | loop (head base params : Nat)
  | function (results : Nat)

structure Edge where
  target : Option Nat -- none encodes the reserved function-return marker
  words : Nat

def Label.base : Label → Nat
  | .block _ base _ | .loop _ base _ => base
  | .function _ => 0

def edge : Label → Edge
  | .block after _ results => ⟨some after, results⟩
  | .loop head _ params => ⟨some head, params⟩
  | .function results => ⟨none, results⟩

/-- TEST-LOAD-71. Field widths in the arena, independent of Lean object layout.
    The logical successor may be the sentinel or skip a complete else arm. -/
structure PackedBlock where
  headPc : Fin (2^32)
  entryRel : Fin (2^32)
  entryWords : Fin (2^16)
  nextBlockIndex : Fin (2^16)

def commonBytes (count : Nat) := count * ((32 + 32 + 16 + 16) / 8)

theorem common_size (count : Nat) : commonBytes count = count * 12 := rfl

/- TEST-LOAD-72. Each block contributes at most one loop record, in
    matching END order. The block stores its rank on closing the loop. -/
namespace LoopTable

structure Exit where
  endPc : Fin (2^32)
  exitRel : Fin (2^32)
  exitBlock : Fin 65535

def records (xs : List (Option Exit)) := xs.filterMap id

theorem count_le (xs : List (Option Exit)) : (records xs).length ≤ xs.length :=
  List.length_filterMap_le _ _

def lookup (table : List Exit) (index : Nat) : Option Exit :=
  if index = 65535 then none else table[index]?

theorem resolve_exit (before after : List (Option Exit)) (e : Exit)
    (fits : (before ++ some e :: after).length ≤ 65535) :
    let index := (records before).length
    index < 65535 ∧ lookup (records (before ++ some e :: after)) index = some e := by
  have lt : (records before).length < 65535 := by
    have := count_le before
    simp only [List.length_append, List.length_cons] at fits
    omega
  unfold records at lt
  exact ⟨lt, by simp [lookup, Nat.ne_of_lt lt, records, List.filterMap_append]⟩

theorem non_loop (table : List Exit) : lookup table 65535 = none := by simp [lookup]

def arenaBytes (xs : List (Option Exit)) :=
  commonBytes xs.length + xs.length * 4 + (records xs).length * 12

theorem arena_bound (xs : List (Option Exit)) :
    arenaBytes xs = 16 * xs.length + 12 * (records xs).length ∧
    arenaBytes xs + 12 * (xs.length - (records xs).length) = 28 * xs.length ∧
    arenaBytes xs ≤ 28 * xs.length := by
  have := count_le xs
  unfold arenaBytes
  rw [common_size]
  omega

end LoopTable

def physicalEnd (nextHead : Option Nat) (limit : Nat) :=
  min (nextHead.getD limit) limit

def PackedBlock.decode (b : PackedBlock) (nextHead : Option Nat) (limit : Nat) : Block :=
  ⟨b.headPc.val, physicalEnd nextHead limit, b.entryRel.val, b.nextBlockIndex.val, b.entryWords.val⟩

/-- An interior partition ends at the adjacent head. The final partition
    ends at the body limit, even if the next function has a locals prefix. -/
theorem common_roundtrip (b : Block) (nextHead : Option Nat) (limit : Nat)
    (h : b.headPc < 2^32) (r : b.entryRel < 2^32)
    (w : b.entryWords < 2^16) (n : b.nextBlockIndex < 2^16)
    (partition : (nextHead = some b.endPc ∧ b.endPc < limit) ∨
      (b.endPc = limit ∧ limit ≤ nextHead.getD limit)) :
    (PackedBlock.mk ⟨_, h⟩ ⟨_, r⟩ ⟨_, w⟩ ⟨_, n⟩).decode nextHead limit = b := by
  have bound : physicalEnd nextHead limit = b.endPc := by
    rcases partition with ⟨eq, lt⟩ | ⟨eq, le⟩
    · simp [physicalEnd, eq, Nat.min_eq_left (Nat.le_of_lt lt)]
    · exact (Nat.min_eq_right le).trans eq.symm
  simp [PackedBlock.decode, bound]

theorem physical_boundary (nextHead : Option Nat) (pc limit : Nat) (inside : pc < limit) :
    physicalEnd nextHead limit = pc ↔ nextHead = some pc := by
  cases nextHead <;> simp [physicalEnd] <;> omega

/-- A loop starts before or at the branch. Exiting an enclosing block
    skips the encoded branch and the remainder up to the matching end. -/
def Label.placement (pc head : Nat) : Label → Prop
  | .loop .. => ∃ distance, pc = head + distance
  | .block .. => ∃ width suffix, 0 < width ∧ head = pc + width + suffix
  | .function .. => True

theorem backward_iff_loop (label : Label) (pc head index : Nat)
    (taken : (edge label).target = some index) (placed : label.placement pc head) :
    head ≤ pc ↔ ∃ base params, label = .loop index base params := by
  cases label <;> simp [edge, Label.placement] at *
  · obtain ⟨_, _, _, _⟩ := placed
    omega
  · obtain ⟨_, _⟩ := placed
    omega

def resolve (labels : List Label) (depth : Nat) : Option Edge :=
  labels[depth]?.map edge

theorem depth_edge (inner outer : List Label) (label : Label) :
    resolve (inner ++ label :: outer) inner.length = some (edge label) := by
  simp [resolve]

inductive Transfer where
  | enter (cursor : Cursor)
  | leave (results : List Nat)

def arrive (blocks : List Block) (target : Option Nat) (words : List Nat) :
    Option Transfer := do
  let some index := target | return .leave words
  let next ← blocks[index]?
  return .enter ⟨index, next.headPc, next.entryRel, words⟩

-- A function exit has no target block. Only its results survive.
def height (blocks : List Block) (e : Edge) : Option Nat :=
  match e.target with
  | none => some e.words
  | some i => blocks[i]?.map Block.entryWords

-- The loader computes the target height from the label's live prefix
-- and the result width (loop parameters on a backedge).
def resolvedHeight (blocks : List Block) (label : Label) : Prop :=
  height blocks (edge label) = some (label.base + (edge label).words)

theorem restore_base (blocks : List Block) (label : Label)
    (resolved : resolvedHeight blocks label) :
    (height blocks (edge label)).map (fun h => h - (edge label).words) = some label.base := by
  unfold resolvedHeight at resolved
  simp [resolved]

-- Cursor operands are top first. compactResult uses increasing addresses.
def br (blocks : List Block) (record : Option Edge) (operands : List Nat) :
    Option Transfer := do
  let e ← record
  let h ← height blocks e
  guard (e.words ≤ h ∧ h ≤ operands.length)
  let active := (GuestCall.compactResult operands.reverse (h - e.words) e.words).1
  arrive blocks e.target active.reverse

theorem taken (blocks : List Block) (record : Option Edge) (label : Label)
    (live extra results : List Nat) (selected : record = some (edge label))
    (base : label.base = live.length) (width : (edge label).words = results.length)
    (resolved : resolvedHeight blocks label) :
    br blocks record (live ++ extra ++ results).reverse =
      arrive blocks (edge label).target (live ++ results).reverse := by
  unfold resolvedHeight at resolved
  subst record
  simp [br, resolved, base, width, GuestCall.result_words, -List.append_assoc, guard,
    show live.length + results.length ≤ results.length + (extra.length + live.length) by omega]

theorem block_entry (blocks : List Block) (index : Nat) (next : Block) (words : List Nat)
    (resolved : blocks[index]? = some next) :
    arrive blocks (some index) words =
      some (.enter ⟨index, next.headPc, next.entryRel, words⟩) := by
  simp [arrive, resolved]

def brIf (blocks : List Block) (record : Option Edge) (s : Cursor) : Option Transfer := do
  let condition :: live := s.operands | none
  if condition ≠ 0 then br blocks record live
  else
    let source ← blocks[s.blockIndex]?
    arrive blocks (some source.nextBlockIndex) live

theorem true_branch (blocks : List Block) (inner outer : List Label) (label : Label)
    (s : Cursor) (condition : Nat) (nonzero : condition ≠ 0) (live extra results : List Nat)
    (base : label.base = live.length) (width : (edge label).words = results.length)
    (resolved : resolvedHeight blocks label) :
    brIf blocks (resolve (inner ++ label :: outer) inner.length)
      {s with operands := condition :: (live ++ extra ++ results).reverse} =
      arrive blocks (edge label).target (live ++ results).reverse := by
  simp only [brIf, nonzero, ne_eq, not_false_eq_true, ite_true]
  exact taken blocks _ label live extra results (depth_edge inner outer label) base width resolved

/-- FORMAL-INTP-31. A direct branch stores only its little-endian target
    (65535 means function return) and retained word count. -/
def directBytes (e : Edge) : List UInt8 :=
  let target := e.target.getD 65535
  [UInt8.ofNat target, UInt8.ofNat (target / 256), UInt8.ofNat e.words]

def readDirect : List UInt8 → Option Edge
  | [lo, hi, count] =>
    let n := lo.toNat + 256 * hi.toNat
    some ⟨if n = 65535 then none else some n, count.toNat⟩
  | _ => none

theorem direct_roundtrip (e : Edge) (target : ∀ i, e.target = some i → i < 65535)
    (words : e.words < 256) :
    (directBytes e).length = 3 ∧ readDirect (directBytes e) = some e := by
  refine ⟨rfl, ?_⟩
  rcases e with ⟨_ | i, w⟩
  · simp [directBytes, readDirect, UInt8.toNat_ofNat', Nat.mod_eq_of_lt (show w < 256 from words)]
  · have hi := target i rfl
    have h : i % 256 + 256 * (i / 256 % 256) = i := by omega
    have hw : w < 256 := words
    simp [directBytes, readDirect, UInt8.toNat_ofNat', Nat.mod_eq_of_lt hw, h, Nat.ne_of_lt hi]

/-- A block scan uses the exclusive end. A multi-block JIT scan uses the
    cursor returned by the depth reader, also for padded LEBs. -/
theorem direct_cursor (source : Block) (pc rel depthBytes : Nat) (e : Edge)
    (terminal : source.endPc = pc + 1 + depthBytes) :
    (source.endPc, rel + (directBytes e).length) = (pc + 1 + depthBytes, rel + 3) := by
  rw [terminal]
  rfl

theorem false_fallthrough (blocks : List Block) (record : Option Edge)
    (index pc rel : Nat) (live : List Nat) (source next : Block)
    (current : blocks[index]? = some source)
    (successor : blocks[source.nextBlockIndex]? = some next)
    (checked : GuestCall.checkSuccessor source.endPc rel 3 next.headPc next.entryRel = true) :
    brIf blocks record ⟨index, pc, rel, 0 :: live⟩ =
      some (.enter ⟨source.nextBlockIndex, source.endPc, rel + 3, live⟩) := by
  obtain ⟨head, offset⟩ := GuestCall.checked_cursor checked
  simp [brIf, current, arrive, successor, head, offset]

/-- Multi-block JIT scan of a Loader-validated block type, starting after opcode. -/
def skipBlockType : List UInt8 → Nat
  | [] => 0
  | b :: bs => if b.toNat < 128 then 1 else 1 + skipBlockType bs

theorem skip_block_type (cont : List UInt8) (last : UInt8) (tail : List UInt8)
    (more : ∀ b ∈ cont, 128 ≤ b.toNat) (stop : last.toNat < 128) :
    skipBlockType (cont ++ last :: tail) = cont.length + 1 := by
  induction cont with
  | nil => simp [skipBlockType, stop]
  | cons b bs ih =>
    have h := more b (by simp)
    have rest := ih (fun x hx => more x (by simp [hx]))
    simp [skipBlockType, Nat.not_lt.mpr h, rest, Nat.add_comm]

/-- TEST-JITC-73. The JIT reaches the block end even with a padded signed LEB.
    The two-byte annotation preserves the false edge independently of this width. -/
theorem if_cursor (source : Block) (pc rel target : Nat) (fits : target < 65536)
    (cont : List UInt8) (last : UInt8) (tail : List UInt8)
    (more : ∀ b ∈ cont, 128 ≤ b.toNat) (stop : last.toNat < 128)
    (terminal : source.endPc = pc + 1 + (cont.length + 1)) :
    let bytes := AnnotationIndex.encode target
    (pc + 1 + skipBlockType (cont ++ last :: tail), rel + bytes.length) =
      (source.endPc, rel + 2) ∧ AnnotationIndex.decode bytes = some target := by
  obtain ⟨size, decoded⟩ := AnnotationIndex.roundtrip target fits
  simp [skip_block_type cont last tail more stop, terminal, size, decoded, and_self]

-- TEST-INTP-24/25. The loader resolves the false edge at else or end.
-- Only this index is stored.
def ifStep (blocks : List Block) (falseIndex : Nat) (s : Cursor) : Option Transfer := do
  let condition :: live := s.operands | none
  if condition = 0 then arrive blocks (some falseIndex) live
  else
    let source ← blocks[s.blockIndex]?
    arrive blocks (some source.nextBlockIndex) live

theorem if_true_successor (blocks : List Block) (falseIndex index pc rel width condition : Nat)
    (live : List Nat) (source next : Block) (nonzero : condition ≠ 0)
    (current : blocks[index]? = some source)
    (successor : blocks[source.nextBlockIndex]? = some next)
    (terminal : source.endPc = pc + width)
    (checked : GuestCall.checkSuccessor source.endPc rel 2 next.headPc next.entryRel = true) :
    ifStep blocks falseIndex ⟨index, pc, rel, condition :: live⟩ =
      some (.enter ⟨source.nextBlockIndex, pc + width, rel + 2, live⟩) := by
  obtain ⟨head, offset⟩ := GuestCall.checked_cursor checked
  rw [terminal] at head
  simp [ifStep, nonzero, current, arrive, successor, head, offset]

theorem if_false_target (blocks : List Block) (afterElse : Option Nat) (afterEnd index pc rel : Nat)
    (live : List Nat) (target : Block)
    (resolved : blocks[afterElse.getD afterEnd]? = some target) :
    ifStep blocks (afterElse.getD afterEnd) ⟨index, pc, rel, 0 :: live⟩ =
      some (.enter ⟨afterElse.getD afterEnd, target.headPc, target.entryRel, live⟩) := by
  simp [ifStep, arrive, resolved]

-- The last two-byte target is the default. Indexing is unsigned, including
-- the bit patterns for negative i32 values. Only this lookup runs at dispatch.
def slot (count : Nat) (index : BitVec 32) : Nat :=
  if index.toNat < count then index.toNat else count

/-- TEST-INTP-83. Source-width admission suffices to narrow the number
    of non-default arms. The selected two-byte target, including the
    default for out-of-range indices, fits the two-byte header layout. -/
theorem table_layout (n countBytes depths : Nat) (index : BitVec 32)
    (large : 128 ≤ n → 2 ≤ countBytes) (labels : n + 1 ≤ depths)
    (fits : AnnotationWidth.encode (1 + countBytes + depths) ≠ none) :
    let count := (BitVec.ofNat 8 n).toNat
    count = n ∧ slot count index = slot n index ∧
    2 + 2 * slot count index + 2 ≤ 2 + 2 * (n + 1) ∧
    2 + 2 * (n + 1) ≤ 506 := by
  obtain ⟨bound, size⟩ := AnnotationWidth.table_bound n countBytes depths large labels fits
  have exactCount : (BitVec.ofNat 8 n).toNat = n := by
    rw [BitVec.toNat_ofNat]
    omega
  dsimp only
  rw [exactCount]
  refine ⟨rfl, rfl, ?_, size⟩
  unfold slot
  split <;> omega

/-- A linear scan skips the complete terminal instruction, not its chosen target.
    The table stores only the count and result width before the targets. -/
def scanTable (source : Block) (rel : Nat) (count : BitVec 8) : Nat × Nat :=
  (source.endPc, rel + 2 + 2 * (count.toNat + 1))

/-- TEST-INTP-83. The loader splits at the end of the decoded instruction,
    including any non-minimal LEBs. No encoded source width is read at scan time. -/
theorem table_cursor (source : Block) (pc rel n countBytes depths : Nat)
    (large : 128 ≤ n → 2 ≤ countBytes) (labels : n + 1 ≤ depths)
    (fits : AnnotationWidth.encode (1 + countBytes + depths) ≠ none)
    (terminal : source.endPc = pc + (1 + countBytes + depths)) :
    scanTable source rel (BitVec.ofNat 8 n) =
      (pc + (1 + countBytes + depths), rel + (2 + 2 * (n + 1))) ∧
    pc < source.endPc ∧ source.endPc ≤ pc + 255 := by
  have count := (table_layout n countBytes depths 0 large labels fits).1
  unfold scanTable
  rw [count]
  unfold AnnotationWidth.encode at fits
  split at fits <;> simp at fits <;> simp only [Prod.mk.injEq] <;> omega

-- Only the target survives per arm. The outer Option distinguishes an
-- unresolved depth from a resolved function return (some none).
def tableTargets (records : List (Option Edge)) : List (Option (Option Nat)) :=
  records.map (fun e => e.map Edge.target)

def tableRead (targets : List (Option (Option Nat))) (words : BitVec 8)
    (index : BitVec 32) : Option Edge :=
  (targets[slot (targets.length - 1) index]?.join).map (fun t => ⟨t, words.toNat⟩)

/-- A common width checked against every arm (including default) lets us
    reconstruct the original edge from a target and one header byte. -/
theorem table_shared_width (records : List (Option Edge)) (words : Nat)
    (fits : words ≤ 255) (uniform : ∀ e : Edge, some e ∈ records → e.words = words)
    (index : BitVec 32) :
    tableRead (tableTargets records) (BitVec.ofNat 8 words) index =
      records[slot (records.length - 1) index]?.join := by
  have exactWidth : (BitVec.ofNat 8 words).toNat = words := by
    rw [BitVec.toNat_ofNat]
    omega
  simp only [tableRead, tableTargets, List.length_map, List.getElem?_map, exactWidth]
  cases h : records[slot (records.length - 1) index]? with
  | none => rfl
  | some opt =>
    cases opt with
    | none => rfl
    | some e =>
      have eq := uniform e (List.mem_of_getElem? h)
      rw [← eq]
      rfl

def brTable (blocks : List Block) (targets : List (Option (Option Nat))) (words : BitVec 8) :
    List Nat → Option Transfer
  | [] => none
  | raw :: operands => br blocks (tableRead targets words (BitVec.ofNat 32 raw)) operands

theorem table_selection (labels : List Label) (depths : List Nat) (fallback : Nat)
    (index : BitVec 32) :
    let records := (depths ++ [fallback]).map (resolve labels)
    records[slot (records.length - 1) index]?.join =
      resolve labels (depths[index.toNat]?.getD fallback) := by
  dsimp only
  simp only [List.length_map, List.length_append, List.length_singleton, Nat.add_sub_cancel,
    List.getElem?_map, slot]
  split
  · next h => simp [List.getElem?_append_left h, List.getElem?_eq_getElem h]
  · next h => simp [List.getElem?_eq_none (Nat.le_of_not_gt h)]

theorem table_jump (blocks : List Block) (inner outer : List Label) (label : Label)
    (depths : List Nat) (fallback : Nat) (index : BitVec 32)
    (chosen : depths[index.toNat]?.getD fallback = inner.length)
    (live extra results : List Nat)
    (base : label.base = live.length) (width : (edge label).words = results.length)
    (resolved : resolvedHeight blocks label) (fits : results.length ≤ 255)
    (uniform : ∀ e : Edge, some e ∈ (depths ++ [fallback]).map
      (resolve (inner ++ label :: outer)) → e.words = results.length) :
    brTable blocks (tableTargets ((depths ++ [fallback]).map (resolve (inner ++ label :: outer))))
      (BitVec.ofNat 8 results.length) (index.toNat :: (live ++ extra ++ results).reverse) =
        arrive blocks (edge label).target (live ++ results).reverse := by
  have round : BitVec.ofNat 32 index.toNat = index := by simp
  simp only [brTable, round]
  apply taken blocks _ label live extra results _ base width resolved
  rw [table_shared_width _ _ fits uniform, table_selection, chosen, depth_edge]

-- Connect the function label to the same saved caller as ordinary return.
def resumeCaller (stack : List GuestCall.Frame) : Transfer → Option (GuestCall.Frame × List GuestCall.Frame)
  | .leave words => GuestCall.returnTo words stack
  | .enter _ => none

theorem function_return (blocks : List Block) (inner : List Label)
    (caller : GuestCall.Frame) (rest : List GuestCall.Frame) (extra results : List Nat) :
    (br blocks (resolve (inner ++ [.function results.length]) inner.length)
      (extra ++ results).reverse).bind (resumeCaller (caller :: rest)) =
      some ({ caller with operands := results.reverse ++ caller.operands }, rest) := by
  rw [depth_edge]
  have h := taken blocks (some (edge (.function results.length))) (.function results.length)
    [] extra results rfl rfl rfl (by simp [resolvedHeight, height, edge, Label.base])
  simp only [List.nil_append] at h
  rw [h]
  rfl

-- In particular a table default can select the function itself. Neither
-- the selector nor any intermediate words survive in the saved caller.
theorem table_default_return (blocks : List Block) (inner : List Label)
    (caller : GuestCall.Frame) (rest : List GuestCall.Frame) (extra results depths : List Nat)
    (index : BitVec 32) (outside : depths.length ≤ index.toNat) (fits : results.length ≤ 255)
    (uniform : ∀ e : Edge, some e ∈ (depths ++ [inner.length]).map
      (resolve (inner ++ [.function results.length])) → e.words = results.length) :
    let labels := inner ++ [.function results.length]
    let records := (depths ++ [inner.length]).map (resolve labels)
    (brTable blocks (tableTargets records) (BitVec.ofNat 8 results.length) (index.toNat :: (extra ++ results).reverse)).bind
      (resumeCaller (caller :: rest)) =
      some ({ caller with operands := results.reverse ++ caller.operands }, rest) := by
  have h := table_jump blocks inner [] (.function results.length) depths inner.length index
    (by simp [List.getElem?_eq_none outside]) [] extra results rfl rfl (by simp [resolvedHeight, height, edge, Label.base]) fits uniform
  simp only [List.nil_append] at h
  dsimp only
  rw [h]
  rfl

/-- TEST-INTP-108. A loader-accepted decoded body consists of execution
    units followed by the one-byte function end. A fused unit counts once.
    Before fetching, the prefix consists of complete units only. -/
def fetchPc (start : Nat) (done : List Nat) := start + done.sum

def bodyLimit (start : Nat) (units : List Nat) := start + units.sum + 1

theorem fetch_before_end (start : Nat) (done suffix : List Nat) :
    fetchPc start done < bodyLimit start (done ++ suffix) := by
  simp [fetchPc, bodyLimit, List.sum_append, Nat.add_assoc]

/-- Advancing a decoded unit preserves the fetch bound including when
    the only remaining instruction is the final end. -/
theorem fetch_after_unit (start width : Nat) (done suffix : List Nat) :
    fetchPc start done + width = fetchPc start (done ++ [width]) ∧
    fetchPc start done + width < bodyLimit start (done ++ width :: suffix) := by
  simp [fetchPc, bodyLimit, List.sum_append, Nat.add_assoc]

theorem fetch_final_end (start : Nat) (units : List Nat) :
    fetchPc start units + 1 = bodyLimit start units := rfl

/-- TEST-INTP-97. At a loop, end or observation boundary, record the blocks passed
    to dispatch, before any trace executes or a step limit suspends the guest. -/
def sequentialEntry (blocks : List Block) (s : Cursor) : Option (Cursor × List Nat) := do
  let source ← blocks[s.blockIndex]?
  if s.pc ≠ source.endPc then return (s, [])
  let next ← blocks[(s.blockIndex + 1)]?
  guard (next.headPc == s.pc && next.entryRel == s.rel)
  return ({ s with blockIndex := (s.blockIndex + 1) }, [(s.blockIndex + 1)])

/-- Omitting the boundary check on an interior instruction leaves the
    same state and dispatch history. Only a loop can split a straight run. -/
theorem interior_no_dispatch (blocks : List Block) (s : Cursor) (source : Block)
    (current : blocks[s.blockIndex]? = some source) (inside : s.pc < source.endPc) :
    sequentialEntry blocks s = some (s, []) := by
  simp [sequentialEntry, current, Nat.ne_of_lt inside]

/-- Sequential arrival changes only the block reference. A cursor already
    positioned by a branch or a previous dispatch issues no second dispatch. -/
theorem loop_entry_once (blocks : List Block) (s : Cursor) (source next : Block)
    (current : blocks[s.blockIndex]? = some source)
    (successor : blocks[(s.blockIndex + 1)]? = some next)
    (boundary : s.pc = source.endPc) (head : next.headPc = s.pc)
    (offset : next.entryRel = s.rel) (nonempty : next.headPc < next.endPc) :
    let arrived := { s with blockIndex := (s.blockIndex + 1) }
    sequentialEntry blocks s = some (arrived, [(s.blockIndex + 1)]) ∧
    sequentialEntry blocks arrived = some (arrived, []) := by
  have inside : s.pc ≠ next.endPc := by rw [← head]; exact Nat.ne_of_lt nonempty
  simp [sequentialEntry, current, successor, ← boundary, head, offset, inside, guard]

example : sequentialEntry [⟨0, 1, 0, 1, 1⟩, ⟨1, 9, 0, 2, 1⟩] ⟨0, 1, 0, [42]⟩ =
    some (⟨1, 1, 0, [42]⟩, [1]) :=
  (loop_entry_once [⟨0, 1, 0, 1, 1⟩, ⟨1, 9, 0, 2, 1⟩] ⟨0, 1, 0, [42]⟩
    ⟨0, 1, 0, 1, 1⟩ ⟨1, 9, 0, 2, 1⟩ rfl rfl rfl rfl rfl (by decide)).1

/-- TEST-INTP-106. Function end hands the live stack to the return path.
    Other ends advance only the PC, then use the usual block boundary check. -/
def endStep (blocks : List Block) (funcEnd : Nat) (s : Cursor) : Option Transfer := do
  if s.pc + 1 = funcEnd then return .leave s.operands
  let (next, _) ← sequentialEntry blocks { s with pc := s.pc + 1 }
  return .enter next

theorem end_function (blocks : List Block) (s : Cursor) :
    endStep blocks (s.pc + 1) s = some (.leave s.operands) := by
  simp [endStep]

theorem end_inside (blocks : List Block) (funcEnd : Nat) (s : Cursor) (source : Block)
    (current : blocks[s.blockIndex]? = some source) (inside : s.pc + 1 < source.endPc)
    (within : source.endPc ≤ funcEnd) :
    endStep blocks funcEnd s = some (.enter { s with pc := s.pc + 1 }) := by
  simp [endStep, sequentialEntry, current, Nat.ne_of_lt inside,
    Nat.ne_of_lt (Nat.lt_of_lt_of_le inside within)]

/-- A direct JIT exit to the resolved successor agrees with the interpreter
    when the end opcode closes the current block, but not the function. -/
theorem end_boundary (blocks : List Block) (funcEnd : Nat) (s : Cursor) (source next : Block)
    (current : blocks[s.blockIndex]? = some source) (boundary : s.pc + 1 = source.endPc)
    (within : source.endPc < funcEnd)
    (successor : blocks[(s.blockIndex + 1)]? = some next)
    (head : next.headPc = s.pc + 1) (offset : next.entryRel = s.rel) :
    endStep blocks funcEnd s = arrive blocks (some (s.blockIndex + 1)) s.operands := by
  rw [block_entry blocks _ next _ successor]
  simp [endStep, sequentialEntry, current, successor, head, offset, boundary,
    Nat.ne_of_lt within, guard]

/-- TEST-INTP-107. An else terminator uses its logical successor, even
    when the false arm consumes no annotations. It never steps into that arm. -/
def elseStep (blocks : List Block) (s : Cursor) : Option Transfer := do
  let source ← blocks[s.blockIndex]?
  arrive blocks (some source.nextBlockIndex) s.operands

/-- The loader links the block ending in else to the block after end.
    The interpreter and a direct JIT exit agree on the whole live cursor.
    No relation between the source and destination pool offsets is needed. -/
theorem else_successor (blocks : List Block) (s : Cursor) (source target : Block)
    (endPc : Nat) (current : blocks[s.blockIndex]? = some source)
    (successor : blocks[source.nextBlockIndex]? = some target)
    (matched : target.headPc = endPc + 1) (later : s.pc < endPc)
    (nonempty : target.headPc < target.endPc) :
    let dest : Cursor := ⟨source.nextBlockIndex, endPc + 1, target.entryRel, s.operands⟩
    elseStep blocks s = some (.enter dest) ∧
    arrive blocks (some source.nextBlockIndex) s.operands = some (.enter dest) ∧
    s.pc + 1 < dest.pc ∧ sequentialEntry blocks dest = some (dest, []) := by
  have inside : endPc + 1 ≠ target.endPc := by omega
  simp [elseStep, current, arrive, successor, matched, sequentialEntry, inside, later]

end Branch

namespace GuestCall

/-- TEST-INTP-27. Both call forms take the continuation from the source
    block. Resolve the saved word and resume after the configured call record. -/
theorem return_via_successor (source : Branch.Block) (imports : Nat)
    (functions : Array FunctionView) (blocks : Array ReturnBlock)
    (view : FunctionView) (block : ReturnBlock)
    (caller saved : Frame) (rest : List Frame) (width rel limit : Nat)
    (tail : VirqEntry.Tail) (body : VirqEntry.Body) (code : Nat) (reason : String)
    (results : List Nat)
    (f : caller.functionId < 65535) (b : source.nextBlockIndex < 65535)
    (defined : imports ≤ caller.functionId)
    (fn : functions[caller.functionId - imports]? = some view)
    (successor : blocks[source.nextBlockIndex]? = some block)
    (accepted : localContinuation caller rest width tail body code reason = .ok saved)
    (terminal : source.endPc = caller.pc + width)
    (checked : checkSuccessor source.endPc rel (AnnotationIndex.callSize limit) block.headPc block.entryRel = true) :
    ((packFrame caller.functionId source.nextBlockIndex).bind
      (resolveFrame imports functions blocks)).bind
      (fun pair => returnAtBlock pair.2 results (saved :: rest)) =
      some ({ caller with pc := caller.pc + width, operands := results ++ caller.operands },
        rel + AnnotationIndex.callSize limit, rest) := by
  rw [resolve_packed_frame imports _ _ functions blocks view block f b defined fn successor]
  exact return_block_cursor caller saved rest width rel limit tail body code reason
    block results accepted (terminal ▸ checked)

end GuestCall

/- TEST-INTP-104. Each item contains the annotation bytes consumed by a
   sequential dispatch, including the empty list and fused RPN records.
   Addresses are offsets within one function, never WASM instruction widths. -/
namespace AnnotationCursor

open Branch

abbrev Records := List (List UInt8)

def advance (start : Nat) (records : Records) : Nat :=
  records.foldl (fun pos bytes => pos + bytes.length) start

theorem consumed (start : Nat) (records : Records) :
    advance start records = start + records.flatten.length := by
  induction records generalizing start with
  | nil => simp [advance]
  | cons bytes rest ih =>
    change advance (start + bytes.length) rest = _
    rw [ih]
    simp [Nat.add_assoc]

theorem sequential (start limit : Nat) (done more : Records)
    (fits : start + (done ++ more).flatten.length ≤ limit) :
    advance start done ≤ advance start (done ++ more) ∧
    advance start (done ++ more) ≤ limit ∧
    (advance start done = advance start (done ++ more) ↔ more.flatten.length = 0) := by
  simp only [consumed, List.flatten_append, List.length_append] at *
  omega

/-- When a taken edge returns to this block, resolving the target discards
    the entire consumed offset. A strict decrease needs nonempty annotations. -/
theorem backedge (blocks : List Block) (index : Nat) (target : Block)
    (pc : Nat) (live extra : List Nat) (done : Records)
    (resolved : blocks[index]? = some target) (entry : target.entryWords = live.length) :
    let pos := advance target.entryRel done
    brIf blocks (resolve [.loop index live.length 0] 0)
        ⟨index, pc, pos, 1 :: (live ++ extra).reverse⟩ =
      some (.enter ⟨index, target.headPc, target.entryRel, live.reverse⟩) ∧
    (target.entryRel < pos ↔ 0 < done.flatten.length) := by
  have taken := true_branch blocks [] [] (.loop index live.length 0)
    ⟨index, pc, advance target.entryRel done, []⟩ 1 (by decide) live extra [] rfl rfl
    (by simp [resolvedHeight, height, edge, Label.base, resolved, entry])
  simp only [List.nil_append, List.length_nil, List.append_nil, edge] at taken
  refine ⟨taken.trans (block_entry blocks index target live.reverse resolved), ?_⟩
  simp [consumed]

/-- TEST-INTP-104. Both block and loop consume just the instruction width.
    Entry dispatch has already selected the block before the handler runs. -/
def header (s : Cursor) (pool : List UInt8) : Option (Cursor × List UInt8) := do
  let width :: rest := pool | none
  return ({ s with pc := s.pc + width.toNat, rel := s.rel + 1 }, rest)

theorem header_step (index pc rel : Nat) (live : List Nat) (width : UInt8) (rest : List UInt8) :
    header ⟨index, pc, rel, live⟩ (width :: rest) =
      some (⟨index, pc + width.toNat, rel + 1, live⟩, rest) := by rfl

/-- A taken backedge restores the same header. The single width byte makes
    the rewind strict even when all following instructions use no bytes. -/
theorem loop_header_reentry (blocks : List Block) (index : Nat) (target : Block)
    (pc : Nat) (live extra : List Nat) (width : UInt8) (done : Records) (rest : List UInt8)
    (resolved : blocks[index]? = some target) (entry : target.entryWords = live.length) :
    let pos := advance (target.entryRel + 1) done
    let jump := brIf blocks (resolve [.loop index live.length 0] 0)
      ⟨index, pc, pos, 1 :: (live ++ extra).reverse⟩
    target.entryRel < pos ∧
      (jump.bind fun t => match t with
        | .enter s => header s (width :: rest)
        | .leave _ => none) =
        some (⟨index, target.headPc + width.toNat, target.entryRel + 1, live.reverse⟩, rest) := by
  have h := backedge blocks index target pc live extra ([width] :: done) resolved entry
  change _ ∧ (target.entryRel < advance (target.entryRel + 1) done ↔ _) at h
  refine ⟨h.2.mpr (by simp), ?_⟩
  rw [show advance (target.entryRel + 1) done = advance target.entryRel ([width] :: done) from rfl,
    h.1]
  exact header_step _ _ _ _ _ _

end AnnotationCursor

/- TEST-INTP-101, OperandSpSyncBoundary. A handler passes a live cursor.
   Only a resolved head consults the block reference. Pending terminators
   and interior exits resume the opcode at the supplied cursor. -/
namespace Continuation

open Branch

-- The reason is carried by the context at the end of a dispatch chain.
inductive Exit where
  | trap (code : Nat)
  | completed
  | yielded
  | host
  | paused

structure Selection where
  slots : Nat
  disabled : Nat

inductive Destination where
  | opcode
  | head (ref : Nat)
  | boundary (reason : Exit)

inductive Action where
  | interpret
  | observe
  | trace (slot : Nat)
  | publish (reason : Exit)

def select (cfg : Selection) : Destination → Action
  | .opcode => .interpret
  | .head ref =>
    if ref ≥ cfg.disabled then .interpret
    else if ref < cfg.slots then .trace ref
    else .observe
  | .boundary reason => .publish reason

-- The shared stack holds the words. Its depth models sp relative to the base.
structure Saved where
  ip : Nat
  sp : Nat
  rel : Nat

def save (c : Cursor) : Saved := ⟨c.pc, c.operands.length, c.rel⟩

-- Control transfers compute the next cursor from live arguments only.
abbrev Transfer := Cursor → Cursor × Destination
abbrev Event := Action × Nat × Saved

def synchronize (eager : Bool) (old : Saved) (next : Cursor) : Action → Saved
  | .interpret => if eager then save next else old
  | _ => save next

def step (cfg : Selection) (eager : Bool) (saved : Saved) (next : Cursor) (dest : Destination) :
    Saved × List Event :=
  let action := select cfg dest
  let snapshot := synchronize eager saved next action
  let events := match action with
    | .interpret => []
    | _ => [(action, next.blockIndex, snapshot)]
  (snapshot, events)

def run (cfg : Selection) (eager : Bool) (live : Cursor) (saved : Saved) :
    List Transfer → Cursor × Saved × List Event
  | [] => (live, save live, [])
  | move :: rest =>
    let (next, dest) := move live
    let (sync, events) := step cfg eager saved next dest
    match dest with
    | .boundary _ => (next, sync, events)
    | _ =>
      let (last, finalState, later) := run cfg eager next sync rest
      (last, finalState, events ++ later)

/-- For any finite path, observers and the final boundary see the same
    state as with a write after every transfer, even with stale saved fields. -/
theorem deferred_sync (cfg : Selection) (moves : List Transfer) (live : Cursor) (old fresh : Saved) :
    run cfg false live old moves = run cfg true live fresh moves := by
  induction moves generalizing live old fresh with
  | nil => rfl
  | cons move rest ih =>
    simp only [run]
    cases move live with
    | mk next dest =>
      cases dest with
      | boundary reason => simp [step, synchronize, select]
      | opcode => exact ih next old (save next)
      | head ref =>
        rw [ih next _ (step cfg true fresh next (.head ref)).1]
        cases hs : select cfg (.head ref) <;> simp [step, synchronize, hs]

/-- TEST-INTP-01. A continuing handler passes the entire live cursor to
    its successor even when the saved ip/sp/rel are stale. -/
theorem pass_live (cfg : Selection) (move : Transfer) (live next : Cursor) (old : Saved)
    (rest : List Transfer) (go : move live = (next, .opcode)) :
    run cfg false live old (move :: rest) = run cfg false next old rest := by
  simp [run, go, step, select, synchronize]

/-- A stop publishes exactly the supplied position and reason, once. -/
theorem stop_once (cfg : Selection) (eager : Bool) (move : Transfer) (live next : Cursor)
    (old : Saved) (reason : Exit) (rest : List Transfer)
    (stop : move live = (next, .boundary reason)) :
    run cfg eager live old (move :: rest) =
      (next, save next, [(.publish reason, next.blockIndex, save next)]) := by
  simp [run, stop, step, select, synchronize]

/-- Prefix effects remain visible. No suffix of the same chain can
    overwrite the first exit, even if an earlier handler already stopped. -/
theorem stop_suffix (cfg : Selection) (eager : Bool) (live : Cursor) (old : Saved)
    (before suffix : List Transfer) (stop : Transfer)
    (ends : ∀ c, ∃ reason, (stop c).2 = .boundary reason) :
    run cfg eager live old (before ++ stop :: suffix) =
      run cfg eager live old (before ++ [stop]) := by
  induction before generalizing live old with
  | nil =>
    obtain ⟨reason, h⟩ := ends live
    have hit : stop live = ((stop live).1, .boundary reason) := by rw [← h]
    exact (stop_once cfg eager stop live _ old reason suffix hit).trans
      (stop_once cfg eager stop live _ old reason [] hit).symm
  | cons move before ih =>
    simp only [List.cons_append, run]
    cases move live with
    | mk next dest => cases dest <;> simp only [ih]

/-- No second block selection or snapshot for a pending opcode or an
    unobserved head. An observed head publishes the destination exactly once. -/
theorem local_continuation (cfg : Selection) (ref : Nat)
    (counting : cfg.slots ≤ ref) (active : ref < cfg.disabled) (old : Saved) (next : Cursor) :
    step cfg false old next .opcode = (old, []) ∧
    step cfg false old next (.head cfg.disabled) = (old, []) ∧
    step cfg false old next (.head (cfg.disabled + 1)) = (old, []) ∧
    step cfg false old next (.head ref) =
      (save next, [(.observe, next.blockIndex, save next)]) := by
  refine ⟨rfl, ?_, ?_, ?_⟩ <;>
  simp [step, select, synchronize, Nat.not_le.mpr active, Nat.not_lt.mpr counting]

-- The compiler classifies the resolved exit. A pending instruction
-- always takes priority, even if it is at the head of its block.
def traceExit (pending : Bool) (block : Block) (next : Cursor) (ref : Nat) : Destination :=
  if pending || next.pc != block.headPc then .opcode else .head ref

theorem interior_exit (cfg : Selection) (old : Saved) (block : Block) (next : Cursor) (ref : Nat)
    (pending : Bool) (inside : pending = true ∨ next.pc ≠ block.headPc) :
    step cfg false old next (traceExit pending block next ref) = (old, []) := by
  rcases inside with h | h <;> simp [traceExit, h, step, synchronize, select]

/-- A resident successor is entered once, even without a chain link. -/
theorem resident_entry (cfg : Selection) (old : Saved) (block : Block) (next : Cursor) (slot : Nat)
    (atHead : next.pc = block.headPc) (cap : cfg.slots ≤ cfg.disabled) (resident : slot < cfg.slots) :
    step cfg false old next (traceExit false block next slot) =
      (save next, [(.trace slot, next.blockIndex, save next)]) := by
  have active : slot < cfg.disabled := Nat.lt_of_lt_of_le resident cap
  simp [traceExit, atHead, step, synchronize, select, Nat.not_le.mpr active, resident]

end Continuation

/-! ### 3. vMMIO Stage 1 address space separation (Bit 31) -/

def vmmioBase : Nat := 0x80000000

def isGuestRamAddr (addr ramSize : Nat) : Bool :=
  decide (addr < vmmioBase ∧ addr < ramSize)

theorem guestRam_never_aliases_vmmio (addr ramSize : Nat)
    (h : isGuestRamAddr addr ramSize = true) :
    addr < vmmioBase ∧ addr < ramSize := by
  simpa [isGuestRamAddr] using h

namespace AddressSpace

-- TEST-MEM-06 checks the placement condition, independently of the host allocator.
def guestPageBase (addr : Nat) : Option Nat :=
  if addr % 65536 = 0 then some (addr / 65536) else none

theorem guest_page_exact (addr page : Nat) :
    guestPageBase addr = some page ↔ addr = page * 65536 := by
  unfold guestPageBase
  split <;> simp <;> omega

example : guestPageBase 0x10000 = some 1 ∧ guestPageBase 0x11000 = none := by decide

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

structure Registers where
  services : Nat
  instanceId : Nat
  descriptor : Nat → Nat
  active : Nat → Nat
  pending : Nat → Nat

def Registers.word (r : Registers) (page : Page) (i : Nat) :=
  match page with
  | .ipcr => match i with
    | 0 => 0x49504352
    | 1 => 1
    | 2 => r.services
    | 3 => 8
    | 4 => r.instanceId
    | _ => 0
  | .virq =>
    if i < 64 then r.descriptor i
    else if i ≤ 68 then r.active (i - 64)
    else if 72 ≤ i ∧ i < 80 then r.active (i - 72 + 5)
    else 0

theorem pending_hidden (r : Registers) (p : Nat → Nat) :
    ({ r with pending := p } : Registers).word = r.word := by
  funext page i
  cases page <;> rfl

def readStatic (pages : Page → Nat → Nat) (a width : Nat) (write : Bool) : Option Nat := do
  let page ← staticPage a
  let off := a % 4096
  if write || !(width == 1 || (width == 4 && off % 4 == 0)) then none
  else
    let word := pages page (off / 4)
    some (if width = 1 then word / 256^(off % 4) % 256 else word)


theorem register_reads (r : Registers) :
    readStatic r.word 0xC000100C 4 false = some 8 ∧
    readStatic r.word 0xC000313C 4 false = some (r.active 12) ∧
    readStatic r.word 0xC0003114 4 false = some 0 := by exact ⟨rfl, rfl, rfl⟩

/- Stage 3 shares one packed word and one cache across all three FCs. -/
namespace Stage3

/- One reservation per positive-size block, including a candidate allocation.
   Alignment overhead can only reduce the set of physically feasible lists. -/
namespace Capacity

def pages (bytes : Nat) := (bytes + 4095) / 4096
def shm (bytes slots : Nat) :=
  let k := min bytes slots
  if k = 0 then 0 else k + (bytes - k) / 4096
def ptes (bytes slots passthrough : Nat) := 1 + shm bytes slots + passthrough
def virtualPages (bytes slots : Nat) :=
  shm bytes slots + (min bytes slots - 1) * (pages bytes - 1)

private theorem rounding (xs : List Nat) (positive : ∀ x ∈ xs, 0 < x) :
    xs.length ≤ xs.sum ∧ (xs.map pages).sum * 4096 ≤ xs.sum + xs.length * 4095 := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    have hx := positive x (by simp)
    have tail := ih (by intro y hy; exact positive y (by simp [hy]))
    have head : pages x * 4096 ≤ x + 4095 := by unfold pages; omega
    simp only [List.length_cons, List.sum_cons, List.map_cons]
    omega

theorem shm_bound (xs : List Nat) (bytes slots : Nat) (pos : ∀ x ∈ xs, 0 < x)
    (pool : xs.sum ≤ bytes) (handles : xs.length ≤ slots) :
    (xs.map pages).sum ≤ shm bytes slots := by
  have h := rounding xs pos
  simp only [shm]
  split
  · have zero : xs.length = 0 := by omega
    simp [List.eq_nil_of_length_eq_zero zero]
  · omega

theorem table_fits (xs : List Nat) (bytes slots hal pt configured : Nat)
    (pos : ∀ x ∈ xs, 0 < x) (pool : xs.sum ≤ bytes) (handles : xs.length ≤ slots)
    (single : hal ≤ 1) (static : pt ≤ configured) :
    hal + (xs.map pages).sum + pt ≤ ptes bytes slots configured := by
  have h := shm_bound xs bytes slots pos pool handles
  unfold ptes
  omega

private theorem small_gaps (gaps : List Nat) (n : Nat) (small : ∀ g ∈ gaps, g < n) :
    gaps.sum ≤ gaps.length * (n - 1) := by
  induction gaps with
  | nil => simp
  | cons g gs ih =>
    have hg := small g (by simp)
    have tail := ih (by intro x hx; exact small x (by simp [hx]))
    simp only [List.sum_cons, List.length_cons, Nat.succ_mul]
    omega

/-- Each occupied block is a contiguous run. Include empty edge gaps if desired.
    A request can be placed without relocating any live block. -/
theorem contiguous (xs gaps : List Nat) (bytes slots request : Nat)
    (pos : ∀ x ∈ request :: xs, 0 < x)
    (pool : request + xs.sum ≤ bytes) (handles : xs.length + 1 ≤ slots)
    (runs : gaps.length ≤ xs.length + 1)
    (room : virtualPages bytes slots ≤ (xs.map pages).sum + gaps.sum) :
    ∃ g ∈ gaps, pages request ≤ g := by
  have h := shm_bound (request :: xs) bytes slots pos (by simpa using pool) handles
  have count := (rounding (request :: xs) pos).1
  simp only [List.length_cons, List.sum_cons, List.map_cons] at count h
  have req := pos request (by simp)
  have step : pages request ≤ pages bytes := by unfold pages; omega
  have extra := Nat.mul_le_mul (show xs.length ≤ min bytes slots - 1 by omega)
    (show pages request - 1 ≤ pages bytes - 1 by omega)
  apply Classical.byContradiction
  intro missing
  have small := small_gaps gaps (pages request) (by
    intro g hg
    exact Nat.lt_of_not_ge (fun ge => missing ⟨g, hg, ge⟩))
  have lim := Nat.mul_le_mul_right (pages request - 1) runs
  rw [Nat.succ_mul] at lim
  unfold virtualPages at room
  have nonempty : 0 < pages request := by unfold pages; omega
  omega

end Capacity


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

theorem hal_yield_preserves {E : Type} (limit next : Nat)
    (f : Tier1.Coos.Execution.Frame (Domain × HalPhase) E) :
    (Tier1.Coos.Execution.step limit f (.transfer .yieldTask next)).managed = f.managed := rfl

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

/-- A backing identity is not a physical address. Imports repeat the identity.
    The runtime checks high addresses with the same task and operation. -/
structure Runtime where
  binding : Nat → Nat
  size : Nat → Nat
  window : Nat
  table : Stage3.Table
  memory : Stage3.Memory
  cache : Stage3.Cache
  mask : Nat
  registers : Registers

inductive Target where
  | linear (backing offset : Nat)
  | register (value : Nat)
  | mapped (destination : Stage3.Endpoint)

-- TEST-INTP-100. The frame keeps a binding, including across callbacks.
-- Lengths are in bytes after conversion from WASM pages.
def linearSize (r : Runtime) (m : Nat) : Nat := r.size (r.binding m)

def growLinear (r : Runtime) (m delta limit : Nat) : Runtime :=
  let next := linearSize r m + delta
  if next ≤ limit then
    { r with size := fun b => if b = r.binding m then next else r.size b }
  else r

theorem growth_visibility (r : Runtime) (m observer delta limit : Nat) :
    linearSize (growLinear r m delta limit) observer =
      if r.binding observer = r.binding m ∧ linearSize r m + delta ≤ limit then
        linearSize r observer + delta
      else linearSize r observer := by
  by_cases fits : r.size (r.binding m) + delta ≤ limit <;>
    by_cases same : r.binding observer = r.binding m <;> simp [growLinear, linearSize, fits, same]

theorem growth_refused (r : Runtime) (m delta limit : Nat)
    (over : limit < linearSize r m + delta) : growLinear r m delta limit = r := by
  simp [growLinear, Nat.not_le.mpr over]

def resolve (r : Runtime) (m task : Nat) (write : Bool) (a width : Nat) : Option Target :=
  if a < vmmioBase then
    let b := r.binding m
    if a + width ≤ min vmmioBase (min r.window (linearSize r m)) then some (.linear b a) else none
  else if a / 0x10000000 = 12 then (readStatic r.registers.word a width write).map Target.register
  else (Stage3.translate r.table r.memory r.cache r.mask task a width write).map Target.mapped

theorem growth_opens_range (r : Runtime) (m observer delta limit task a width : Nat) (write : Bool)
    (same : r.binding observer = r.binding m) (fits : linearSize r m + delta ≤ limit)
    (low : a < vmmioBase) (window : a + width ≤ min vmmioBase r.window)
    (outside : linearSize r m < a + width) (inside : a + width ≤ linearSize r m + delta) :
    resolve r observer task write a width = none ∧
    resolve (growLinear r m delta limit) observer task write a width = some (.linear (r.binding m) a) := by
  have size : linearSize r observer = linearSize r m := by simp [linearSize, same]
  simp only [resolve, low, ↓reduceIte, growth_visibility, same, fits, size]
  simp [growLinear, fits, same]
  omega

theorem stage3_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : 13 ≤ a / 0x10000000) :
    resolve r m task write a width =
      (Stage3.translate r.table r.memory r.cache r.mask task a width write).map Target.mapped := by
  have high : ¬ a < vmmioBase := by unfold vmmioBase; omega
  have other : a / 0x10000000 ≠ 12 := by omega
  simp [resolve, high, other]

theorem static_dispatch (r : Runtime) (m task a width : Nat) (write : Bool)
    (fc : a / 0x10000000 = 12) :
    resolve r m task write a width = (readStatic r.registers.word a width write).map Target.register := by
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
  have size : linearSize r m = linearSize r n := by simp [linearSize, same]
  simp [resolve, same, size]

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

/-- C2. Resolve the top word before consuming the selector. -/
def indirectStep (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (expected : FuncSig) (s : MachineState) : CallIndirectResult × MachineState :=
  match s.stack with
  | [] => (.trapElement, s)
  | idx :: rest =>
    match resolveCallIndirect table sigs idx.toNat expected with
    | .call f => (.call f, { s with stack := rest })
    | .trapElement => (.trapElement, s)
    | .trapType => (.trapType, s)

theorem indirect_reject_preserves_state (table : List (Option Nat)) (sigs : Nat → Option FuncSig)
    (expected : FuncSig) (s : MachineState) (idx : Word32) (rest : List Word32)
    (args : s.stack = idx :: rest)
    (reject : ∀ f, resolveCallIndirect table sigs idx.toNat expected ≠ .call f) :
    indirectStep table sigs expected s = (resolveCallIndirect table sigs idx.toNat expected, s) := by
  simp only [indirectStep, args]
  cases h : resolveCallIndirect table sigs idx.toNat expected with
  | call f => exact False.elim (reject f h)
  | trapElement | trapType => rfl

example : (indirectStep [none] (fun _ => none) ⟨[], []⟩
    { locals := fun _ => 0, stack := [0, 17] }).2.stack = [0, 17] := by decide

/-- Linear-memory copy and fill. Read all three words and validate both
    ranges before publishing a new memory image or consuming operands. -/
def bulkStep (copy : Bool) (pc : Nat) (s : MachineState) : MachineState :=
  match s.stack with
  | len :: arg :: dst :: rest =>
    if safeInBounds dst.toNat len.toNat s.mem.length &&
        (!copy || safeInBounds arg.toNat len.toNat s.mem.length) then
      let data := if copy then (s.mem.drop arg.toNat).take len.toNat
        else List.replicate len.toNat (UInt8.ofNat arg.toNat)
      let mem := s.mem.take dst.toNat ++ data ++ s.mem.drop (dst.toNat + len.toNat)
      { s with stack := rest, mem := mem }
    else { s with trap := some (pc, .oobAccess) }
  | _ => s -- Excluded by the validated three-operand instruction signature.

theorem bulk_oob_preserves_state (copy : Bool) (pc : Nat) (s : MachineState)
    (len arg dst : Word32) (rest : List Word32) (args : s.stack = len :: arg :: dst :: rest)
    (oob : s.mem.length < dst.toNat + len.toNat ∨
      copy = true ∧ s.mem.length < arg.toNat + len.toNat) :
    bulkStep copy pc s = { s with trap := some (pc, .oobAccess) } := by
  simp only [bulkStep, args]
  split
  · rename_i valid
    simp [safeInBounds_iff_add_le] at valid
    rcases oob with h | ⟨rfl, h⟩
    · exact False.elim (Nat.not_le_of_lt h valid.1)
    · simp at valid
      exact False.elim (Nat.not_le_of_lt h valid.2)
  · rfl

example : (bulkStep true 13 { locals := fun _ => 0, stack := [2, 1, 0, 42], mem := [7, 8] }).stack =
    [2, 1, 0, 42] := by decide
example : (bulkStep false 13 { locals := fun _ => 0, stack := [2, 1, 0, 42], mem := [7, 8] }).stack =
    [42] := by decide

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

/-- Publish an entry module within one runtime. Guest replacement uses GuestRestart. -/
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

theorem propagated_fault_preserved (guest : G) (chain : GuestCall.Chain)
    (code : Nat) (reason : String) (requests : List (Request G GuestCall.Fault)) :
    requests.foldl step (.trapped guest (GuestCall.unwind code reason chain).1) =
      .trapped guest (GuestCall.capture (GuestCall.flatten chain).1 code reason) := by
  rw [trap_preserved, GuestCall.one_trap]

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

/-- TEST-VSOC-82. A published guest includes its cursor and observation history.
    Only a suspended entry retains its invocation identity. -/
inductive EntryResult (G F : Type) where
  | suspended (guest : G)
  | completed (guest : G)
  | trapped (guest : G) (cause : F)

/-- A resume or single step may run arbitrary guest effects under the active
    identity. The cursor alone does not authorize either request. -/
def continueEntry (state : State (Option Nat × G) F) (execute : Nat → G → EntryResult G F) :
    State (Option Nat × G) F :=
  step state (.run fun
    | (none, g) => ((none, g), none)
    | (some entry, g) =>
      match execute entry g with
      | .suspended next => ((some entry, next), none)
      | .completed next => ((none, next), none)
      | .trapped next cause => ((none, next), some cause))

theorem recovery_revokes_resume (entry : Nat) (g failed : G) (cause : F)
    (execute : Nat → G → EntryResult G F) (fault : execute entry g = .trapped failed cause)
    (clear : G → G) (requests : List (Nat → G → EntryResult G F)) :
    let trapped := continueEntry (.ready (some entry, g)) execute
    let recovered := recover (Prod.map id clear) trapped
    requests.foldl continueEntry recovered = .ready (none, clear failed) := by
  have lost : continueEntry (.ready (some entry, g)) execute = .trapped (none, failed) cause := by
    simp [continueEntry, step, fault]
  simp only [lost, recover]
  induction requests with
  | nil => rfl
  | cons _ _ ih => exact ih

theorem suspended_entry_resumes (entry : Nat) (g paused done : G)
    (first next : Nat → G → EntryResult G F)
    (stop : first entry g = .suspended paused) (finish : next entry paused = .completed done) :
    continueEntry (continueEntry (.ready (some entry, g)) first) next = .ready (none, done) := by
  simp [continueEntry, step, stop, finish]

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

inductive ExitAction where
  | halt | reset
  deriving DecidableEq

inductive ExitDecision where
  | accepted | nosys | acces | busy
  deriving DecidableEq

/-- TEST-SYS-02/03. The supervisor authenticates the current execution,
    not just its task number. Only acceptance installs an exit request. -/
def requestExit (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    ExitDecision × Option ExitAction :=
  if action = .reset ∧ boot = false then (.nosys, pending)
  else if !current then (.acces, pending)
  else if pending.isSome ∨ (action = .reset ∧ stopping) then (.busy, pending)
  else if (retire ⟨none, some .running⟩ id live).phase = none then
    (.accepted, some action)
  else (.busy, pending)

theorem exit_accepted_iff (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    (requestExit action boot current stopping pending id live).1 = .accepted ↔
      current = true ∧ pending = none ∧
        match action with
        | .halt => admitHalt id live
        | .reset => boot = true ∧ admitReset id live stopping := by
  cases action <;> cases pending <;> cases current <;> cases boot <;> cases stopping <;>
    simp [requestExit, admitReset, admitHalt, apply_ite Prod.fst]

theorem exit_rejected_preserves (action : ExitAction) (boot current stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction)
    (rejected : (requestExit action boot current stopping pending id live).1 ≠ .accepted) :
    (requestExit action boot current stopping pending id live).2 = pending := by
  unfold requestExit at *
  grind

theorem exit_once (first next : ExitAction) (boot stopping : Bool)
    (id : Nat) (live : List Transaction) (later : List Transaction)
    (accepted : (requestExit first boot true stopping none id live).1 = .accepted) :
    let pending := (requestExit first boot true stopping none id live).2
    requestExit next true true stopping pending id later = (.busy, some first) := by
  have recorded : (requestExit first boot true stopping none id live).2 = some first := by
    unfold requestExit at *
    grind
  dsimp only
  rw [recorded]
  simp [requestExit]

theorem exit_not_current (action : ExitAction) (stopping : Bool)
    (pending : Option ExitAction) (id : Nat) (live : List Transaction) :
    requestExit action true false stopping pending id live = (.acces, pending) := by
  simp [requestExit]

theorem reset_without_boot (current stopping : Bool) (pending : Option ExitAction)
    (id : Nat) (live : List Transaction) :
    requestExit .reset false current stopping pending id live = (.nosys, pending) := by
  simp [requestExit]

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

/-- The continuation includes TCB reservation, heap acquisition and entry setup.
    Check the supervisor at registration, including after a boot callback. -/
def registerGuest {S A : Type} (stopping : Bool) (s : S)
    (start : S → S × Option A) : S × Option A :=
  if stopping then (s, none) else start s

theorem registration_iff {S A : Type} (stopping : Bool) (s : S)
    (start : S → S × Option A) (next : S) (id : A) :
    registerGuest stopping s start = (next, some id) ↔
      stopping = false ∧ start s = (next, some id) := by
  cases stopping <;> simp [registerGuest]

open Coos.Execution in
theorem callback_blocks_registration {E S A : Type} (cap : Nat) (f : Frame Bool E)
    (running : f.managed = false) (s : S) (start : S → S × Option A) :
    let after := run cap f [.callback (fun _ => true)]
    after.actor = f.actor ∧ registerGuest after.managed s start = (s, none) ∧
      registerGuest f.managed s start = start s := by
  exact ⟨(reentrant_stop cap f running).2.1, rfl, by simp [registerGuest, running]⟩

theorem restart_registration_iff {Boot Guest : Type} (reclaim : Unit → Option Boot)
    (load : Boot → Option Guest) (stopping : Guest → Bool)
    (start : Guest → Guest × Option Guest) (ready : Guest) :
    afterExit reclaim load (fun g => (registerGuest (stopping g) g start).2) = some ready ↔
      ∃ b g, reclaim () = some b ∧ load b = some g ∧
        stopping g = false ∧ (start g).2 = some ready := by
  rw [restarted_iff]
  have gate (g : Guest) : (registerGuest (stopping g) g start).2 = some ready ↔
      stopping g = false ∧ (start g).2 = some ready := by
    cases stopping g <;> simp [registerGuest]
  simp only [gate]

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

/-- Rejection preserves the entire old runtime. After admission, normal shutdown
    (including debugger detach) and permission to reuse the slot gate the new boot. -/
def replaceGuest {Boot Guest : Type} (old : Guest) (admitted : Option Boot)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest) :
    Option Guest :=
  match admitted with
  | none => some old
  | some boot => afterExit (fun _ => if shutdown () then some boot else none) load start

theorem rejected_keeps_guest {Boot Guest : Type} (old : Guest)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest) :
    replaceGuest old none shutdown load start = some old := rfl

theorem replacement_started_iff {Boot Guest : Type} (old : Guest) (boot : Boot)
    (shutdown : Unit → Bool) (load : Boot → Option Guest) (start : Guest → Option Guest)
    (ready : Guest) :
    replaceGuest old (some boot) shutdown load start = some ready ↔
      shutdown () = true ∧ ∃ g, load boot = some g ∧ start g = some ready := by
  cases h : shutdown () <;> simp [replaceGuest, afterExit, h, published_iff_ready]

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

/-! ### Runtime event clock policy (runtime_observability.md §3.2, §4.3) -/

namespace RuntimeObservability

-- TEST-OBS-12. Propagating a yield through an import does not create a
-- second boundary. The decision to return control belongs to the runtime.
inductive YieldReason where
  | backedge | explicitCall | ipcWait | stepLimit

def yieldEvents (returned : Bool) (why : YieldReason) :
    GuestCall.Chain → List (Nat × Nat × YieldReason)
  | .active leaf _ => if returned then [(leaf.moduleId, leaf.pc, why)] else []
  | .imported child _ _ => yieldEvents returned why child

theorem yield_at_leaf (c : GuestCall.Chain) (why : YieldReason) :
    let leaf := (GuestCall.flatten c).1
    yieldEvents true why c = [(leaf.moduleId, leaf.pc, why)] ∧
    yieldEvents false why c = [] := by
  induction c with
  | active => exact ⟨rfl, rfl⟩
  | imported _ _ _ ih => exact ih

-- Only the dispatcher owns a clock. The ring encodes a delivered event.
def stamp (clock : Nat → Nat) (reads : Nat) : Option Nat → Nat × Nat
  | some tick => (tick, reads)
  | none => (clock reads, reads + 1)

structure Time where
  tick : Nat
  valid : Bool
  estimated : Bool
  jit : Bool

def header (hz domain : Nat) : Nat × Nat :=
  (hz, if hz = 0 then 0 else domain)

def encode (hz : Nat) (source : Option Nat) (estimated jit : Bool) : Time :=
  match hz, source with
  | _ + 1, some tick => ⟨tick % (2^64), true, estimated, jit⟩
  | _, _ => ⟨0, false, false, jit⟩

theorem zero_frequency (domain : Nat) (source : Option Nat) (est jit : Bool) :
    header 0 domain = (0, 0) ∧ encode 0 source est jit = ⟨0, false, false, jit⟩ := by
  cases source <;> exact ⟨rfl, rfl⟩

theorem missing_time (hz : Nat) (est jit : Bool) :
    encode hz none est jit = ⟨0, false, false, jit⟩ := by cases hz <;> rfl

theorem supplied_time (hz t : Nat) (est jit : Bool) :
    encode (hz + 1) (some t) est jit = ⟨t % (2^64), true, est, jit⟩ := by rfl

-- Only the three defined bits reach an FBEO record. In particular JIT
-- survives a missing timestamp but the estimated bit cannot stand alone.
def Time.flags (t : Time) : Nat :=
  t.valid.toNat + 2 * t.estimated.toNat + 4 * t.jit.toNat

theorem encoded_flags (hz : Nat) (source : Option Nat) (est jit : Bool) :
    let t := encode hz source est jit
    t.flags < 8 ∧ t.flags / 4 = jit.toNat ∧
    (t.valid = false → t.flags % 4 = 0) := by
  cases hz <;> cases source <;> cases est <;> cases jit <;> simp [encode, Time.flags]

-- Model the logical FIFO between successful exports, independently of
-- the physical slot indices and of the saturating loss counter.
def retain {α : Type} (capacity : Nat) (pending : List α) (event : α) : List α :=
  (if pending.length = capacity then pending.tail else pending) ++ [event]

theorem retain_latest {α : Type} (capacity : Nat) (positive : 0 < capacity)
    (history writes : List α) :
    writes.foldl (retain capacity) (history.drop (history.length - capacity)) =
      (history ++ writes).drop ((history ++ writes).length - capacity) := by
  induction writes generalizing history with
  | nil => simp
  | cons event rest ih =>
    have step : retain capacity (history.drop (history.length - capacity)) event =
        (history ++ [event]).drop ((history ++ [event]).length - capacity) := by
      simp only [retain, List.length_drop, List.length_append, List.length_singleton]
      rw [List.drop_append_of_le_length (by omega)]
      split
      · rw [List.tail_drop, show history.length - capacity + 1 =
          history.length + 1 - capacity by omega]
      · rw [show history.length + 1 - capacity = history.length - capacity by omega]
    rw [List.foldl_cons, step, ih]
    simp

-- Occupancy and lifetime losses. A successful export drains all pending
-- records, while a rejected export leaves the entire state unchanged.
inductive RingOp where
  | write
  | drain
  | reject

def dropMax : Nat := 4294967295

def ringStep (capacity : Nat) (state : Nat × Nat) : RingOp → Nat × Nat
  | .write =>
    if state.1 = capacity then
      (capacity, if state.2 < dropMax then state.2 + 1 else state.2)
    else (state.1 + 1, state.2)
  | .drain => (0, state.2)
  | .reject => state

-- Count lost records independently from the counter, using the number
-- of writes beyond capacity since the last successful export.
def losses (capacity writes : Nat) : List RingOp → Nat
  | [] => writes - capacity
  | .write :: ops => losses capacity (writes + 1) ops
  | .drain :: ops => writes - capacity + losses capacity 0 ops
  | .reject :: ops => losses capacity writes ops

theorem drop_exact (capacity writes prior : Nat) (ops : List RingOp) :
    (ops.foldl (ringStep capacity)
      (min writes capacity, min (prior + (writes - capacity)) dropMax)).2 =
      min (prior + losses capacity writes ops) dropMax := by
  induction ops generalizing writes prior with
  | nil => rfl
  | cons op ops ih =>
    rw [List.foldl_cons]
    cases op with
    | reject => exact ih writes prior
    | drain =>
      simpa [ringStep, losses, Nat.add_assoc] using ih 0 (prior + (writes - capacity))
    | write =>
      have h : ringStep capacity
          (min writes capacity, min (prior + (writes - capacity)) dropMax) .write =
          (min (writes + 1) capacity, min (prior + (writes + 1 - capacity)) dropMax) := by
        simp only [ringStep]
        split <;> simp only [Prod.mk.injEq] <;> (try split) <;> omega
      rw [h]
      exact ih (writes + 1) prior

theorem drop_monotone (capacity : Nat) (state : Nat × Nat) (ops : List RingOp) :
    state.2 ≤ (ops.foldl (ringStep capacity) state).2 := by
  induction ops generalizing state with
  | nil => exact Nat.le_refl _
  | cons op ops ih =>
    rw [List.foldl_cons]
    apply Nat.le_trans _ (ih _)
    cases op <;> simp [ringStep]
    split <;> simp
    split <;> omega

theorem drop_persists (capacity : Nat) (state : Nat × Nat) (ops : List RingOp)
    (positive : 0 < state.2) : 0 < (ops.foldl (ringStep capacity) state).2 :=
  Nat.lt_of_lt_of_le positive (drop_monotone capacity state ops)

end RuntimeObservability

end Fireball.Tier2
