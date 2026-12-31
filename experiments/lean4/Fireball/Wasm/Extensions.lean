import Fireball.Wasm.Stencil

namespace Fireball.Wasm

namespace Mac

/-- FORMAL-INTP-28. Only a matched local accumulator is considered here. -/
inductive Mode where | strict | fast | disabled
  deriving DecidableEq
inductive Kind where | i32 | f32 | f64
  deriving DecidableEq
inductive Plan where | reject | plain | emit (code : Nat)
  deriving DecidableEq

def selectPlan (m : Mode) (k : Kind) (rpn first : Bool) : Plan :=
  match k, m with
  | .i32, _ => if rpn then .emit 0x46 else .plain
  | _, .disabled => .reject
  | _, _ =>
    if rpn = false ∧ m = .strict then .plain
    else .emit ((match k with | .f64 => 0x4c | _ => 0x48) +
      (if first then 2 else 0) + (match m with | .fast => 8 | _ => 0))

theorem float_policy (k : Kind) (h : k ≠ .i32) (rpn first : Bool) :
    selectPlan .disabled k rpn first = .reject ∧
    selectPlan .strict k false first = .plain ∧
    selectPlan .fast k rpn first = selectPlan .fast k true first := by
  cases k <;> cases first <;> cases rpn <;> first | contradiction | decide

/-- The continuation bit changes neither precision, operand order nor rounding. -/
theorem dispatch (m : Mode) (k : Kind) (rpn first chain : Bool) :
    match selectPlan m k rpn first with
    | .emit code =>
      let raw := code + chain.toNat
      0x46 ≤ raw ∧ raw ≤ 0x57 ∧ raw < 128 ∧ raw % 2 = chain.toNat ∧
      (raw < 0x48 ↔ k = .i32) ∧ (raw ≥ 0x50 ↔ m = .fast ∧ k ≠ .i32) ∧
      (k ≠ .i32 → (raw / 2 % 2 = first.toNat ∧ (raw / 4 % 2 = 1 ↔ k = .f64)))
    | _ => True := by
  cases m <;> cases k <;> cases rpn <;> cases first <;> cases chain <;> simp [selectPlan] <;> decide

theorem code_bytes (a b c d : Nat) (ha : a ≤ 6) (hb : b ≤ 6) (hc : c ≤ 6) (hd : d ≤ 6) :
    a + b + c + d + 2 ≤ 26 ∧ a + b + c + d + 2 < 256 := by omega

variable {α : Type}

def binary (op : α → α → α) : List α → List α
  | y :: x :: s => op x y :: s
  | s => s

def store (l : Nat → α) (c : Nat) : List α → (Nat → α) × List α
  | v :: s => (fun i => if i = c then v else l i, s)
  | [] => (l, [])

def original (mul add : α → α → α) (first : Bool) (l : Nat → α) (a b c : Nat) (s : List α) :=
  store l c (binary add (if first then binary mul (l b :: l a :: l c :: s)
    else l c :: binary mul (l b :: l a :: s)))

def run (op : α → α → α → α) (l : Nat → α) (a b c : Nat) (s : List α) :=
  (fun i => if i = c then op (l a) (l b) (l c) else l i, s)

/-- mul and add each include their own rounding. No commutativity or distinct locals required. -/
theorem strict_equiv (mul add : α → α → α) (first : Bool) (l : Nat → α) (a b c : Nat) (s : List α) :
    original mul add first l a b c s =
      run (fun x y z => if first then add z (mul x y) else add (mul x y) z) l a b c s := by
  cases first <;> rfl

theorem i32_equiv (first : Bool) (l : Nat → Word32) (a b c : Nat) (s : List Word32) :
    original (· * ·) (· + ·) first l a b c s = run (fun x y z => x * y + z) l a b c s := by
  rw [strict_equiv]
  cases first
  · rfl
  · simp only [ite_true, BitVec.add_comm]

/-- A single-rounding primitive has the same frame footprint, not necessarily the same value. -/
theorem footprint (fma : α → α → α → α) (l : Nat → α) (a b c : Nat) (s : List α) :
    let out := run fma l a b c s
    out.2 = s ∧ out.1 c = fma (l a) (l b) (l c) ∧ ∀ i, i ≠ c → out.1 i = l i := by
  simp [run]
  intro i h
  simp [h]

end Mac

namespace RpnOpcode

/-- TEST-RPN-17. In allocation order, including the reserved slot at 0x45.
    The half-open intervals partition one byte without masking. -/
def ranges : List (Nat × Nat) :=
  [(0,10), (10,7), (17,7), (24,18), (42,7), (49,8), (57,12),
   (69,1), (70,18), (88,16), (104,24), (128,128)]

theorem partition : ranges.flatMap (fun r => List.range' r.1 r.2) = List.range 256 := by
  set_option maxRecDepth 4096 in decide

def numeric (op : Nat) := 128 + (op - 0x45)

theorem numeric_roundtrip (op : Nat) (lo : 0x45 ≤ op) (hi : op ≤ 0xc4) :
    128 ≤ numeric op ∧ numeric op < 256 ∧ numeric op - 128 + 0x45 = op := by
  unfold numeric
  omega

/-- The second column selects a distinct handler for the same operands.
    Include only terminal special forms 3, 6, 9, 10, 15, 16 and 17. -/
def pairs : List (Nat × Nat) :=
  (List.range 7).map (fun i => (10+i,17+i)) ++
  [(27,42),(30,43),(33,44),(34,45),(39,46),(40,47),(41,48)] ++
  (List.range 3).map (fun i => (59+4*i,60+4*i)) ++
  (List.range 9).map (fun i => (70+2*i,71+2*i)) ++
  (List.range 8).map (fun i => (105+3*i,106+3*i))

def select (tag : Nat) (barrier : Bool) :=
  if barrier then tag else (pairs.lookup tag).getD tag

theorem continuation :
    pairs.length = 34 ∧
    (pairs.all fun p => decide (p.1 ≠ p.2 ∧ p.2 < 128 ∧ p.1 ≠ 69 ∧ p.2 ≠ 69) &&
      (select p.1 true == p.1) && (select p.1 false == p.2) &&
      (pairs.lookup p.2).isNone && (pairs.map Prod.swap).lookup p.2 == some p.1) = true := by
  set_option maxRecDepth 4096 in decide

/-- Exactly the special forms with a destination outside the temporary stack
    have a continuation, in the same order as the encoding table. -/
theorem special_forms :
    let forms := [.s0, .s1, .s2, .s3, .s4, .s5, .s6, .s7, .s8,
                  .s9, .s10, .s11, .s12, .s13, .s14, .s15, .s16, .s17].map specDesc
    forms.map (·.code) = List.range' 24 18 ∧
    (forms.all fun d => (pairs.lookup d.code).isSome == decide (d.dst ≠ .T)) = true ∧
    forms.filterMap (fun d => pairs.lookup d.code) = List.range' 42 7 := by
  set_option maxRecDepth 4096 in decide

end RpnOpcode

namespace RpnMemOffset

/-- FORMAL-INTP-30. The offset belongs to the instruction, not the address. -/
inductive Form where | zero | short | full
  deriving DecidableEq
inductive Role where | load | store | stop | chain
  deriving DecidableEq

def form (n : Nat) : Form :=
  if n = 0 then .zero else if n < 256 then .short else .full

def tag (f : Form) (r : Role) : Nat :=
  let k := match r with | .load => 0 | .store => 1 | .stop => 2 | .chain => 3
  (match f with | .zero => 57 | .short => 61 | .full => 65) + k

def width : Form → Nat
  | .zero => 0 | .short => 1 | .full => 4

theorem layout (f : Form) (r : Role) :
    let c := tag f r
    57 ≤ c ∧ c < 69 ∧ (if c < 61 then 0 else if c < 65 then 1 else 4) = width f ∧
    ((c - 57) % 4 ≥ 2 ↔ r = .stop ∨ r = .chain) ∧
    tag f .stop + 1 = tag f .chain := by
  cases f <;> cases r <;> decide

/-- Dedicated loads have eight operation choices and two offset widths.
    Stores have four operation choices and three exit modes per width. -/
theorem direct_load (op : Fin 8) (w : Fin 2) :
    let n := 2 * op.val + w.val
    88 + n < 104 ∧ n / 2 = op.val ∧ n % 2 = w.val := by
  dsimp; omega

theorem direct_store (op : Fin 4) (w : Fin 2) (exit : Fin 3) :
    let n := 6 * op.val + 3 * w.val + exit.val
    104 + n < 128 ∧ n / 6 = op.val ∧ n / 3 % 2 = w.val ∧ n % 3 = exit.val := by
  dsimp; omega

def bytes (n : Nat) : List UInt8 :=
  match form n with
  | .zero => []
  | .short => [UInt8.ofNat n]
  | .full => [UInt8.ofNat n, UInt8.ofNat (n / 256), UInt8.ofNat (n / 65536),
      UInt8.ofNat (n / 16777216)]

def readLE : List UInt8 → Nat
  | [] => 0
  | b :: bs => b.toNat + 256 * readLE bs

theorem roundtrip (n : Nat) (h : n < 2^32) :
    (bytes n).length = width (form n) ∧ readLE (bytes n) = n := by
  by_cases hz : n = 0
  · subst n; decide
  by_cases hs : n < 256 <;> simp [bytes, form, hz, hs, width, readLE, UInt8.toNat_ofNat'] <;> omega

/-- No truncation after addition, even for an address outside the 32-bit space. -/
theorem effective (base : Word32) (n : Nat) (h : n < 2^32) :
    base.toNat + readLE (bytes n) = base.toNat + n := by rw [(roundtrip n h).2]

def elem (r : Role) (n d : Nat) : RpnElem :=
  match r with
  | .load => .loadOp n d
  | .store => .storeOp n d
  | .stop | .chain => .storeEnd n d

theorem execution (head n d : Nat) (r : Role) (st : MachineState) (h : n < 2^32) :
    stepRpnElem head st (elem r (readLE (bytes n)) d) = stepRpnElem head st (elem r n d) ∧
    compileRpnElemToStencils head (elem r (readLE (bytes n)) d) =
      [if r = .load then .emitMemLoad (head + d) n else .emitMemStore (head + d) n] := by
  rw [(roundtrip n h).2]
  cases r <;> simp [elem, compileRpnElemToStencils]

theorem store_trap (head n d dst : Nat) (h : n < 2^32)
    (st : MachineState) (v p : Word32) (s : List Word32) (tk : TrapKind)
    (ht : st.trap = none) (hs : st.stack = v :: p :: s)
    (fail : memStoreByte { st with stack := s } (p.toNat + n) v = .error tk) :
    evalRpnProgram head st [.storeOp (readLE (bytes n)) d, .endL dst] =
      some { st with trap := some (head + d, tk) } := by
  rw [(roundtrip n h).2]
  exact rpn_store_trap_no_mutation_and_exact_pc head n d dst st v p s tk ht hs fail

theorem prior_store (head a b da db : Nat) (ha : a < 2^32) (hb : b < 2^32)
    (st st1 : MachineState) (x p y q : Word32) (s t : List Word32) (tk : TrapKind)
    (ht : st.trap = none) (ht1 : st1.trap = none)
    (hs : st.stack = x :: p :: s) (hs1 : st1.stack = y :: q :: t)
    (ok : memStoreByte { st with stack := s } (p.toNat + a) x = .ok st1)
    (fail : memStoreByte { st1 with stack := t } (q.toNat + b) y = .error tk) :
    evalRpnProgram head st [.storeOp (readLE (bytes a)) da, .storeOp (readLE (bytes b)) db] =
      some { st1 with trap := some (head + db, tk) } := by
  rw [(roundtrip a ha).2, (roundtrip b hb).2]
  exact rpn_prior_store_kept_on_later_trap head a da b db st st1 x p y q s t tk ht ht1 hs hs1 ok fail

end RpnMemOffset

namespace RpnFloat

/-- FORMAL-INTP-29. PCs are relative to the code section. The displacement
    is reset at every expression boundary, including a chained terminator. -/
def delta (head pc : Nat) : UInt8 := UInt8.ofNat (pc - head)

theorem fits (head pc width len : Nat)
    (hstart : head ≤ pc) (hend : pc + 1 + width ≤ head + len) (hsize : len ≤ 255) :
    pc - head ≤ 254 - width ∧ head + (delta head pc).toNat = pc := by
  have h : pc - head < 256 := by omega
  simp only [delta, UInt8.toNat_ofNat', Nat.mod_eq_of_lt h]
  omega

/-- A byte slice models arbitrary bits, including signalling NaNs and negative zero. -/
def slice (rom : Nat → UInt8) (start n : Nat) : List UInt8 :=
  (List.range n).map (fun i => rom (start + i))

theorem chained_read (rom : Nat → UInt8) (base ip prior pc width len limit : Nat)
    (hstart : ip + prior ≤ pc)
    (hend : pc + 1 + width ≤ ip + prior + len) (hsize : len ≤ 255)
    (hrom : base + ip + prior + len ≤ limit) :
    let d := delta (ip + prior) pc
    let addr := base + ip + prior + d.toNat + 1
    addr + width ≤ limit ∧
    slice rom addr width = slice rom (base + pc + 1) width ∧
    slice (fun i => rom (base + i)) (ip + prior + d.toNat) (width + 1) =
      rom (base + pc) :: slice rom addr width := by
  have h := (fits _ _ _ _ hstart hend hsize).2
  dsimp only
  rw [h, show base + ip + prior + (delta (ip + prior) pc).toNat + 1 = base + pc + 1 by omega]
  refine ⟨by omega, rfl, ?_⟩
  simp only [slice, List.range_succ_eq_map, List.map_cons, List.map_map,
    Nat.add_zero, Nat.add_assoc]
  congr 1
  exact List.map_congr_left (fun i _ => congrArg rom (by omega))

end RpnFloat

namespace RpnI64

/-- TEST-RPN-11. The short operand is one signed byte, independent of
    the original (possibly padded) signed LEB encoding. -/
def short (x : Int) : Prop := -128 ≤ x ∧ x ≤ 127
instance (x : Int) : Decidable (short x) := by unfold short; infer_instance

def decode (b : BitVec 8) : Int :=
  if b.toNat < 128 then b.toNat else (b.toNat : Int) - 256

theorem roundtrip (x : Int) (h : short x) :
    decode (BitVec.ofInt 8 x) = x := by
  unfold short at h
  simp only [decode, BitVec.toNat_ofInt]
  split <;> omega

/-- A single signed LEB byte contains seven payload bits. For longer
    immediates the full record already fits the fivefold allowance. -/
def standaloneBytes (x : Int) : Nat := 1 + (if short x then 1 else 8) + 2

theorem standalone_bound (x : Int) (n : Nat) (positive : 1 ≤ n)
    (single : n = 1 → ∃ b : Fin 128,
      x = if b.val < 64 then (b.val : Int) else (b.val : Int) - 128) :
    standaloneBytes x ≤ 5 * (1 + n) := by
  unfold standaloneBytes
  by_cases one : n = 1
  · obtain ⟨b, hb⟩ := single one
    have fits : short x := by unfold short; split at hb <;> omega
    rw [ite_eq_left fits]
    omega
  · split <;> omega

/-- A single i64 push projected onto the existing word-level semantics.
    Low word is pushed first. The high word is the sign mask. -/
def project (byte : BitVec 8) : List RpnElem :=
  [.pushI (BitVec.ofInt 32 (decode byte)),
   .pushI (if decode byte < 0 then 0xffffffff else 0), .endStack]

theorem push_words (pc : Nat) (st : MachineState) (ok : st.trap = none)
    (x : Int) (h : short x) :
    evalRpnProgram pc st (project (BitVec.ofInt 8 x)) =
      some { st with stack := BitVec.ofInt 32 (x / 2^32) :: BitVec.ofInt 32 x :: st.stack } := by
  have high : x / 2^32 = if x < 0 then -1 else 0 := by
    unfold short at h
    split <;> omega
  simp only [project, roundtrip x h, evalRpnProgram, stepRpnElem, ok, high]
  split <;> rfl

theorem jit_words (pc : Nat) (st : MachineState) (b : BitVec 8) :
    execStencils st (compileRpnToStencils pc (project b)) = evalRpnProgram pc st (project b) := by
  apply jit_compile_rpn_equiv_eval
  simp [project, programWellFormed, elemWellFormed]

end RpnI64

end Fireball.Wasm
