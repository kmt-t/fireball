import Fireball.Tier1.Core.Containers
import Fireball.Wasm.Saturation

/-! File offsets, symbol lookup and guest function linking.
    The ROM is immutable for the lifetime of a loaded module. -/

namespace Fireball.Loader

open Fireball.Tier1

/-- Search the records themselves. The first true predicate is the same
    boundary as a declaration-order scan when true entries form a suffix. -/
def cut {α : Type} (xs : List α) (p : α → Bool) (fuel : Nat) :=
  FlatSearch.boundary (fun i => if h : i < xs.length then !p xs[i] else false) 0 xs.length fuel

theorem cut_exact {α : Type} (xs : List α) (p : α → Bool) (fuel : Nat)
    (ordered : xs.Pairwise fun a b => p a = true → p b = true)
    (budget : xs.length < 2 ^ fuel) :
    cut xs p fuel = some (xs.findIdx p) := by
  apply FlatSearch.boundary_exact _ _ _ _ _ (Nat.zero_le _) List.findIdx_le_length _ (by simpa)
  intro i _ hi
  simp only [dite_eq_left hi, Bool.not_eq_true']
  rw [List.lt_findIdx_iff]
  constructor
  · intro no
    refine ⟨hi, fun j hj => ?_⟩
    rcases Nat.eq_or_lt_of_le hj with rfl | lt
    · exact no
    apply Bool.eq_false_iff.mpr
    intro yes
    have := List.pairwise_iff_getElem.mp ordered j i (by omega) hi lt yes
    simp_all
  · rintro ⟨_, h⟩
    exact h i (Nat.le_refl _)

/-- Each section header precedes its nested records, whose starts are read
    at successive cursor positions. The local step suffices for global order. -/
theorem file_order (starts : List Nat)
    (step : ∀ i, ∀ h : i + 1 < starts.length, starts[i] < starts[i+1]) :
    starts.Pairwise (· < ·) := by
  rw [List.pairwise_iff_getElem]
  intro i j hi hj lt
  induction j with
  | zero => omega
  | succ j ih =>
    rcases Nat.eq_or_lt_of_le (Nat.le_of_lt_succ lt) with rfl | before
    · exact step _ hj
    · exact Nat.lt_trans (ih (by omega) before) (step _ hj)

theorem interval_cut (starts : List Nat) (query fuel : Nat)
    (step : ∀ i, ∀ h : i + 1 < starts.length, starts[i] < starts[i+1])
    (budget : starts.length < 2 ^ fuel) :
    cut starts (fun k => decide (query < k)) fuel =
      some (starts.findIdx fun k => decide (query < k)) := by
  apply cut_exact _ _ _ _ budget
  exact (file_order starts step).imp (by intro a b lt; simp; omega)

abbrev Name := List UInt8

/-- Names denote the bytes of a borrowed ROM slice, not decoded text. -/
def before (a b : Name) : Bool :=
  decide (a.length < b.length ∨ (a.length = b.length ∧ a ≤ b))

theorem name_trans (a b c : Name) (ab : before a b) (bc : before b c) : before a c := by
  simp only [before, decide_eq_true_eq] at *
  rcases ab with h | ⟨h, x⟩ <;> rcases bc with k | ⟨k, y⟩
  all_goals first | left; omega | exact Or.inr ⟨h.trans k, List.le_trans x y⟩

theorem name_total (a b : Name) : (before a b || before b a) = true := by
  simp only [before, Bool.or_eq_true, decide_eq_true_eq]
  rcases Nat.lt_trichotomy a.length b.length with h | h | h
  · exact .inl (.inl h)
  · exact (List.le_total a b).imp (fun x => .inr ⟨h,x⟩) (fun x => .inr ⟨h.symm,x⟩)
  · exact .inr (.inl h)

theorem name_eq {a b : Name} (ab : before a b) (ba : before b a) : a = b := by
  simp only [before, decide_eq_true_eq] at *
  exact List.le_antisymm ((ab.resolve_left (by omega)).2) ((ba.resolve_left (by omega)).2)

structure Export where
  name : Name
  kind : Nat
  index : Nat

def sortedExports (xs : List Export) := xs.mergeSort fun a b => before a.name b.name

theorem export_order (xs : List Export) :
    (sortedExports xs).Pairwise (fun a b => before a.name b.name = true) :=
  List.pairwise_mergeSort (le := fun a b : Export => before a.name b.name)
    (fun a b c => name_trans a.name b.name c.name) (fun a b => name_total a.name b.name) xs

/-- Sorting permutes whole records. For unique Wasm export names the lower
    bound points to the original kind and module index, independent of position. -/
theorem export_lookup (xs : List Export) (e : Export) (fuel : Nat)
    (adjacent : ∀ j, ∀ h : j + 1 < (sortedExports xs).length,
      (sortedExports xs)[j].name ≠ (sortedExports xs)[j+1].name)
    (budget : xs.length < 2 ^ fuel) :
    let ys := sortedExports xs
    let p := fun a : Export => before e.name a.name
    cut ys p fuel = some (ys.findIdx p) ∧
      (ys[ys.findIdx p]? = some e ↔ e ∈ xs) := by
  intro ys p
  have perm : ys.Perm xs := List.mergeSort_perm _ _
  have ordered := export_order xs
  refine ⟨cut_exact ys p fuel (ordered.imp (fun {a b} h yes => name_trans e.name a.name b.name yes h)) (by rw [perm.length_eq]; exact budget), ?_⟩
  rw [← perm.mem_iff, List.getElem?_eq_some_iff]
  constructor
  · rintro ⟨h, eq⟩
    rw [← eq]
    exact List.getElem_mem h
  intro mem
  obtain ⟨i, hi, he⟩ := List.getElem_of_mem mem
  have hit : p ys[i] = true := by simp [p, he, before]
  have h : ys.findIdx p < ys.length := List.findIdx_lt_length_of_exists ⟨_, List.getElem_mem hi, hit⟩
  refine ⟨h, ?_⟩
  have ge : p ys[ys.findIdx p] = true := List.findIdx_getElem
  rcases Nat.lt_trichotomy (ys.findIdx p) i with lt | eq | gt
  · let j := ys.findIdx p
    have hj : j + 1 < ys.length := Nat.lt_of_le_of_lt lt hi
    have next : before ys[j+1].name e.name := by
      rcases Nat.eq_or_lt_of_le (show j + 1 ≤ i from lt) with same | less
      · simp [same, he, before]
      · have le := List.pairwise_iff_getElem.mp ordered _ _ hj hi less
        rwa [he] at le
    exact False.elim (adjacent j hj (name_eq
      (List.pairwise_iff_getElem.mp ordered j (j+1) h hj (by omega))
      (name_trans _ _ _ next ge)))
  · simp [eq, he]
  · obtain ⟨_, no⟩ := (List.lt_findIdx_iff ys p i).mp gt
    have := no i (Nat.le_refl _)
    simp_all

/-- An import is identified by two independent byte strings. Duplicates
    resolve to the first declaration without permuting the import array. -/
theorem import_first (xs : List (Name × Name)) (m f : Name) (i : Nat) (hi : i < xs.length) :
    (xs.findIdx fun x => decide (x.1 = m ∧ x.2 = f)) = i ↔
      xs[i] = (m,f) ∧ ∀ j, ∀ hj : j < i, xs[j] ≠ (m,f) := by
  rw [List.findIdx_eq hi]
  simp [Prod.ext_iff]

/-- A successful nonzero cut identifies the last eligible start. -/
theorem predecessor (starts : List Nat) (query fuel k : Nat)
    (step : ∀ i, ∀ h : i + 1 < starts.length, starts[i] < starts[i+1])
    (budget : starts.length < 2 ^ fuel)
    (result : cut starts (fun x => decide (query < x)) fuel = some k) (positive : 0 < k) :
    ∀ i, ∀ hi : i < starts.length, starts[i] ≤ query ↔ i ≤ k - 1 := by
  rw [interval_cut starts query fuel step budget, Option.some.injEq] at result
  subst k
  intro i hi
  rw [show i ≤ _ - 1 ↔ i < starts.findIdx (fun x => decide (query < x)) from
    Nat.le_sub_one_iff_lt positive, List.lt_findIdx_iff]
  simp only [decide_eq_false_iff_not, Nat.not_lt]
  constructor
  · intro le
    refine ⟨hi, fun j hj => ?_⟩
    rcases Nat.eq_or_lt_of_le hj with rfl | lt
    · exact le
    exact Nat.le_trans (Nat.le_of_lt (List.pairwise_iff_getElem.mp (file_order starts step) j i (by omega) hi lt)) le
  · exact fun h => h.2 i (Nat.le_refl _)

abbrev Signature := List UInt8 × List UInt8

structure Provider where
  name : Name
  slot : Nat
  lookup : Name → Option (Nat × Signature)

structure Request where
  provider : Name
  field : Name
  signature : Signature

def check (p : Provider) (r : Request) : Option (Nat × Nat) := do
  let (index, signature) ← p.lookup r.field
  if signature = r.signature then return (p.slot, index) else none

/-- Newest registration first, as in the reverse scan of the runtime registry. -/
def resolve (registry : List Provider) (r : Request) : Option (Nat × Nat) := do
  let p ← registry.find? (fun p => p.name == r.provider)
  check p r

theorem replacement (older : List Provider) (p : Provider) (r : Request)
    (same : p.name = r.provider) :
    resolve (p :: older) r = check p r := by
  simp [resolve, List.find?, same]

theorem accepted_binding (p : Provider) (r : Request) (target : Nat × Nat) :
    check p r = some target ↔
      target.1 = p.slot ∧ p.lookup r.field = some (target.2, r.signature) := by
  rcases target with ⟨slot, index⟩
  cases h : p.lookup r.field with
  | none => simp [check, h]
  | some result =>
    rcases result with ⟨i, sig⟩
    by_cases eq : sig = r.signature <;> simp [check, h, eq, eq_comm]

def link (registry : List Provider) : List Request → Option (List (Nat × Nat))
  | [] => some []
  | r :: rs => do
    let target ← resolve registry r
    return target :: (← link registry rs)

theorem link_complete (registry : List Provider) (requests : List Request) :
    (link registry requests).isSome = true ↔
      ∀ r ∈ requests, (resolve registry r).isSome = true := by
  induction requests with
  | nil => simp [link]
  | cons r rs ih =>
    cases h : resolve registry r with
    | none => simp [link, h]
    | some target =>
      rw [List.forall_mem_cons, ← ih]
      cases tail : link registry rs <;> simp [link, h, tail]

/- TEST-LOAD-59 / TEST-WASM-60. The input is an instruction tag after
   decoding the full unsigned LEB, before storing the annotation byte.
   Include every instruction, even after a terminating control transfer. -/
namespace Opcode

inductive Tag where
  | main (op : Nat)
  | fc (sub : Nat)

def accept : Tag → Bool
  | .main n => decide (n ≤ 5 ∨ 11 ≤ n ∧ n ≤ 17 ∨ 26 ≤ n ∧ n ≤ 27 ∨
      32 ≤ n ∧ n ≤ 36 ∨ 40 ≤ n ∧ n ≤ 196)
  | .fc n => decide (n ≤ 3 ∨ 4 ≤ n ∧ n ≤ 7 ∨ n = 10 ∨ n = 11)

/-- Execution families in the instruction matrix. A bare prefix is not a handler. -/
def executable : Tag → Prop
  | .main n => n = 0 ∨ n = 1 ∨ (2 ≤ n ∧ n ≤ 5) ∨ (0x0b ≤ n ∧ n ≤ 0x11) ∨
      n = 0x1a ∨ n = 0x1b ∨ (0x20 ≤ n ∧ n ≤ 0x24) ∨
      (0x28 ≤ n ∧ n ≤ 0x40) ∨ (0x41 ≤ n ∧ n ≤ 0x44) ∨
      (0x45 ≤ n ∧ n ≤ 0xbf) ∨ (0xc0 ≤ n ∧ n ≤ 0xc4)
  | .fc n => n < 8 ∨ n = 10 ∨ n = 11

theorem accept_iff (op : Tag) : accept op = true ↔ executable op := by
  cases op <;> simp only [accept, executable, decide_eq_true_eq] <;> omega

theorem body_iff (ops : List Tag) :
    ops.all accept = true ↔ ∀ op ∈ ops, executable op := by
  simp only [List.all_eq_true, accept_iff]

theorem fc_annotation (n : Nat) (ok : accept (.fc n) = true) :
    n % 256 = n ∧ ((∀ x, ∃ r, Wasm.evalFcSat n x = some r) ∨ n = 10 ∨ n = 11) := by
  have allowed := (accept_iff _).mp ok
  change n < 8 ∨ n = 10 ∨ n = 11 at allowed
  refine ⟨Nat.mod_eq_of_lt (by omega), ?_⟩
  exact allowed.imp_left fun h x => Wasm.evalFcSat_total n x h

/-- Wasm32Only at the decoder boundary. A failed field read (including LEB
    overflow) is none. This layer does not infer typing from a complete encoding. -/
inductive Rejection where
  | invalidBinary
  | unsupportedFeature
  deriving DecidableEq

def limitsReason (table shared wide : Bool) (lo hi : Option Nat) (hasMax : Bool) :
    Option Rejection := do
  let some lower := lo | return .invalidBinary
  let some upper := (if hasMax then hi else lo) | return .invalidBinary
  if shared && (table || !hasMax) then return .invalidBinary
  if upper < lower then return .invalidBinary
  if !table && upper > (if wide then 2^48 else 2^16) then return .invalidBinary
  if wide || shared then return .unsupportedFeature
  none

/-- The immediate decoder supplies some only for a known subopcode with all
    required operands in range. Ordinary tags retain the original whitelist. -/
def tagReason (op : Tag) (operands : Option Unit) : Option Rejection :=
  if accept op then none else
    match op, operands with
    | .main 0xfd, some _ | .main 0xfe, some _ => some .unsupportedFeature
    | _, _ => some .invalidBinary

theorem tagReason_accepted (op : Tag) (args : Option Unit) :
    tagReason op args = none ↔ executable op := by
  rw [← accept_iff]
  unfold tagReason
  split
  · simp_all
  · split <;> simp_all

theorem extension_in_body (before after : List Tag) (p : Nat) (hp : p = 0xfd ∨ p = 0xfe)
    (args : Option Unit) :
    (before ++ .main p :: after).all accept = false ∧
    tagReason (.main p) args =
      some (if args.isSome then .unsupportedFeature else .invalidBinary) := by
  rcases hp with rfl | rfl <;> cases args <;> simp [tagReason, accept]

theorem extended_limits (table shared wide hasMax : Bool) (lo hi : Nat)
    (ext : wide || shared) :
    limitsReason table shared wide (some lo) (some hi) hasMax = some .unsupportedFeature ↔
      (shared = true → table = false ∧ hasMax = true) ∧
      (hasMax = true → lo ≤ hi) ∧
      (table = false → (if hasMax then hi else lo) ≤ (if wide then 2^48 else 2^16)) := by
  cases table <;> cases shared <;> cases wide <;> cases hasMax <;>
    simp_all [limitsReason] <;> (repeat' split) <;> simp_all <;> omega

theorem missing_limit (table shared wide hasMax : Bool) (hi : Option Nat) (lo : Nat) :
    limitsReason table shared wide none hi hasMax = some .invalidBinary ∧
    limitsReason table shared wide (some lo) none true = some .invalidBinary := by
  simp [limitsReason]

end Opcode

end Fireball.Loader
