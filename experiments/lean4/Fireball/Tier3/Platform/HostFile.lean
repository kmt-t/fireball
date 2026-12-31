namespace Fireball.Tier3

/-! Host evaluation only. The host grants a fixed extent and permissions at boot.
    Guest operations can advance or revoke a descriptor, never create a grant. -/
namespace HostFile

structure Grant where
  size : Nat
  read : Bool
  write : Bool

structure Entry where
  grant : Grant
  pos : Nat

abbrev Table := Nat → Option Entry

def boot (files : List Grant) : Table := fun fd =>
  if fd < 3 then none else files[fd-3]?.map (fun g => ⟨g, 0⟩)

theorem minimum (fd : Nat) : boot [] fd = none := by simp [boot]

theorem boot_slot (files : List Grant) (i : Nat) :
    boot files (3 + i) = files[i]?.map (fun g => ⟨g, 0⟩) := by
  simp [boot, show ¬ 3 + i < 3 by omega]

def close (t : Table) (fd : Nat) : Table :=
  fun i => if i = fd then none else t i

theorem close_only (t : Table) (fd i : Nat) :
    close t fd fd = none ∧ (i ≠ fd → close t fd i = t i) := by
  exact ⟨by simp [close], fun h => by simp [close, h]⟩

/-- Checked signed offset. An invalid origin or position leaves the entry unchanged. -/
def seek (e : Entry) (origin : Nat) (offset : Int) : Nat × Entry :=
  let base := if origin = 0 then 0 else if origin = 1 then e.pos else e.grant.size
  let p := (base : Int) + offset
  if origin ≤ 2 ∧ 0 ≤ p ∧ p ≤ (e.grant.size : Int) then
    (0, {e with pos := p.toNat})
  else (28, e)

theorem seek_safe (e : Entry) (origin : Nat) (offset : Int) :
    let result := seek e origin offset
    result.2.grant = e.grant ∧
    (result.1 = 0 → result.2.pos ≤ e.grant.size) ∧
    (result.1 ≠ 0 → result.2 = e) := by
  simp only [seek]
  repeat' first | split | (simp_all <;> omega)

structure Result where
  errno : Nat
  count : Nat
  next : Entry

def allowed (e : Entry) (write : Bool) :=
  if write then e.grant.write else e.grant.read

/-- Transfer after full iovec validation. At capacity a nonempty write fails. -/
def transfer (e : Entry) (write : Bool) (requested : Nat) : Result :=
  if allowed e write then
    let n := min requested (e.grant.size - e.pos)
    if write = true ∧ requested > 0 ∧ n = 0 then ⟨51, 0, e⟩
    else ⟨0, n, {e with pos := e.pos + n}⟩
  else ⟨76, 0, e⟩

theorem denied (e : Entry) (w : Bool) (n : Nat) (h : allowed e w = false) :
    transfer e w n = ⟨76, 0, e⟩ := by simp [transfer, h]

theorem bounded (e : Entry) (w : Bool) (n : Nat) (h : e.pos ≤ e.grant.size) :
    let r := transfer e w n
    r.next.grant = e.grant ∧ r.count ≤ n ∧ r.next.pos = e.pos + r.count ∧
    r.next.pos ≤ e.grant.size ∧ (r.errno ≠ 0 → r.next = e) := by
  simp only [transfer]
  split
  · split <;> simp <;> omega
  · simp [h]

/-- The caller supplies only data, never a grant or a replacement cursor. -/
def writeBytes (e : Entry) (n : Nat) (old input : Nat → UInt8) (i : Nat) : UInt8 :=
  if e.pos ≤ i ∧ i < (transfer e true n).next.pos then input (i - e.pos) else old i

theorem write_frame (e : Entry) (n : Nat) (old input : Nat → UInt8) (i : Nat)
    (h : e.pos ≤ e.grant.size)
    (outside : e.grant.write = false ∨ i < e.pos ∨ e.grant.size ≤ i) :
    writeBytes e n old input i = old i := by
  have bound := (bounded e true n h).2.2.2.1
  unfold writeBytes
  split
  · next inside =>
    have no : allowed e true = false := by
      simp only [allowed, ↓reduceIte]
      rcases outside with hw | hl | hr
      · exact hw
      · omega
      · omega
    rw [denied e true n no] at inside
    simp at inside
    omega
  · rfl

/-- The two-pass implementation partitions the same finite range into chunks. -/
theorem split_count (e : Entry) (w : Bool) (a b : Nat) (ok : allowed e w = true) :
    let first := transfer e w a
    first.count + (transfer first.next w b).count = (transfer e w (a+b)).count := by
  have count : ∀ (x : Entry) (n : Nat), allowed x w = true →
      (transfer x w n).count = min n (x.grant.size - x.pos) ∧
      (transfer x w n).next.pos = x.pos + (transfer x w n).count ∧
      (transfer x w n).next.grant = x.grant := by
    intro x n hx
    simp only [transfer, hx, ↓reduceIte]
    split <;> simp_all <;> omega
  have ⟨ca, pa, ga⟩ := count e a ok
  have nextOk : allowed (transfer e w a).next w = true := by unfold allowed; rw [ga]; exact ok
  dsimp only
  rw [(count _ b nextOk).1, (count e (a+b) ok).1, ga, pa, ca]
  omega

/-- The transfer cursor is local. Only sequential I/O advances the descriptor. -/
def positioned (e : Entry) (w : Bool) (offset n : Nat) : Result :=
  if allowed e w then
    if offset ≤ e.grant.size then
      let r := transfer {e with pos := offset} w n
      ⟨r.errno, r.count, e⟩
    else ⟨28, 0, e⟩
  else ⟨76, 0, e⟩

theorem positioned_fixed (e : Entry) (w : Bool) (offset n : Nat) :
    (positioned e w offset n).next = e := by
  unfold positioned
  split
  · split <;> rfl
  · rfl

theorem positioned_range (e : Entry) (w : Bool) (offset n : Nat)
    (h : offset ≤ e.grant.size) :
    let r := positioned e w offset n
    r.count ≤ n ∧ offset + r.count ≤ e.grant.size ∧
    (allowed e w = false → r.errno = 76 ∧ r.count = 0) := by
  have b := bounded {e with pos := offset} w n h
  have stop := b.2.2.2.1
  rw [b.2.2.1] at stop
  cases hw : allowed e w
  · simp [positioned, hw, h]
  · simp only [positioned, hw, h, ↓reduceIte]
    exact ⟨b.2.1, stop, by simp⟩

def tell (e : Entry) : Nat × Entry := (e.pos, e)

theorem tell_seek_cur (e : Entry) (h : e.pos ≤ e.grant.size) :
    seek e 1 0 = (0, (tell e).2) ∧ (tell e).1 = e.pos := by
  simp [seek, tell, h]

inductive Operation where
  | tellPos
  | atOffset (write : Bool) (offset requested : Nat)
  | move (origin : Nat) (offset : Int)
  | io (write : Bool) (requested : Nat)

def applyOp (e : Entry) : Operation → Nat × Entry
  | .tellPos => (0, (tell e).2)
  | .atOffset w offset n => let r := positioned e w offset n; (r.errno, r.next)
  | .move origin offset => seek e origin offset
  | .io write n => let r := transfer e write n; (r.errno, r.next)

theorem preserves_grant (e : Entry) (op : Operation) (h : e.pos ≤ e.grant.size) :
    (applyOp e op).2.grant = e.grant ∧ (applyOp e op).2.pos ≤ e.grant.size := by
  cases op with
  | tellPos => exact ⟨rfl, h⟩
  | atOffset w offset n => simp [applyOp, positioned_fixed, h]
  | move origin offset =>
    have ⟨g, good, bad⟩ := seek_safe e origin offset
    refine ⟨g, ?_⟩
    rw [applyOp]
    by_cases hs : (seek e origin offset).1 = 0
    · exact good hs
    · rw [bad hs]; exact h
  | io w n =>
    have b := bounded e w n h
    exact ⟨b.1, b.2.2.2.1⟩

def dispatch (t : Table) (fd : Nat) (op : Operation) : Nat × Table :=
  match t fd with
  | none => (8, t)
  | some e =>
    let r := applyOp e op
    (r.1, fun i => if i = fd then some r.2 else t i)

theorem unavailable (t : Table) (fd : Nat) (op : Operation) (h : t fd = none) :
    dispatch t fd op = (8, t) := by simp [dispatch, h]

theorem after_close (t : Table) (fd : Nat) (op : Operation) :
    dispatch (close t fd) fd op = (8, close t fd) :=
  unavailable _ _ _ (close_only t fd fd).1

/-- Includes missing and closed descriptors, and all permission or range errors. -/
theorem cursor_free_dispatch (t : Table) (fd : Nat) (w : Bool) (offset n : Nat) :
    (dispatch t fd .tellPos).2 = t ∧
    (dispatch t fd (.atOffset w offset n)).2 = t := by
  cases h : t fd with
  | none => simp [dispatch, h]
  | some e =>
    have same : (fun i => if i = fd then some e else t i) = t := by
      funext i
      by_cases hi : i = fd <;> simp [hi, h]
    simp [dispatch, h, applyOp, tell, positioned_fixed, same]

end HostFile

end Fireball.Tier3
