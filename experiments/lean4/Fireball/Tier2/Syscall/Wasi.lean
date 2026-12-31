import Fireball.Wasm.Memory

namespace Fireball.Tier2

open Fireball.Wasm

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

end Fireball.Tier2
