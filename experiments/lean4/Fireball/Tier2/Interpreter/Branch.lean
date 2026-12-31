import Fireball.Tier2.Interpreter.Annotations
import Fireball.Tier2.Interpreter.Call
import Fireball.Tier2.Interpreter.Frame
import Fireball.Tier2.Interpreter.InterruptEntry

namespace Fireball.Tier2

open Fireball.Wasm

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

end Fireball.Tier2
