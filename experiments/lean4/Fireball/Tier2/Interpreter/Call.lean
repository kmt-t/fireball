import Fireball.Tier2.Interpreter.Annotations
import Fireball.Tier2.Interpreter.Frame
import Fireball.Tier2.Interpreter.InterruptEntry
import Fireball.Tier2.Interpreter.Stack
import Fireball.Tier2.Loader.Layout
import Fireball.Wasm.Types

namespace Fireball.Tier2

open Fireball.Wasm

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

end Fireball.Tier2
