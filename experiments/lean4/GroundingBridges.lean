import Fireball.Foundation.MemoryIsolation
import Fireball.Tier1.Interface.LoanPool
import Fireball.Tier2.Integration.GuestRestart
import Fireball.Tier2.Syscall.GuestIpc
import Fireball.Tier2.Observability.Events
import Fireball.Tier3.Plugins.Jit.Yield
import Fireball.Tier3.Plugins.GuestProfiler

/-! Conditional compositions for review. No change to the library contracts. -/
namespace Fireball.GroundingBridges

open LoanPool LoanPool.Segment MemoryIsolation Access.Reuse in
theorem reissuedInterval (base cap n : Nat) (l r : Layout) (b : Binding)
    (v : Valid cap (l ++ [retiring n b.slot 0] ++ r))
    (x y : Nat → UInt8) (ops : List (Op (n+1))) :
    let addr := base + bytes l
    attempt l (free n) r (n+1) b = (true, l ++ [live n b 0] ++ r) ∧
    addr + (n+1) ≤ base + cap ∧
    (Gluing.run (step (fun _ => some 0)) (published .newLoan x addr (n+1)) ops).1 =
      (Gluing.run (step (fun _ => some 0)) (published .newLoan y addr (n+1)) ops).1 ∧
    ∀ i, i < addr ∨ addr + (n+1) ≤ i → prepare .newLoan x addr (n+1) i = x i := by
  refine ⟨reissue_after_last b v, ?_, cleared_isolated .., fun i h => outside_unchanged _ _ _ i h⟩
  have size := v.1
  simp [bytes, width] at size ⊢
  omega

open Tier2.GuestIpc in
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

open Tier2.GuestRestart Tier1 in
theorem resetPublication {Boot Guest : Type} (id : Nat) (live : List Transaction)
    (boot current stopping : Bool) (pending : Option ExitAction)
    (reclaim : Unit → Option Boot) (load : Boot → Option Guest)
    (lateStop : Guest → Bool) (start : Guest → Guest × Option Guest) (ready : Guest) :
    (if (requestExit .reset boot current stopping pending id live).1 = .accepted then
      afterExit reclaim load (fun g => (registerGuest (lateStop g) g start).2)
     else none) = some ready ↔
    (current = true ∧ pending = none ∧ boot = true ∧ admitReset id live stopping) ∧
    ∃ b g, reclaim () = some b ∧ load b = some g ∧
      lateStop g = false ∧ (start g).2 = some ready := by
  split <;> rename_i decision <;> rw [exit_accepted_iff] at decision <;>
    simp only at decision <;> simp [decision, restart_registration_iff]

open Tier2 Tier2.RuntimeObservability Tier3 in
theorem backedgeEvents (s : BackedgeState) (h : s.valid) (c : GuestCall.Chain) :
    let leaf := (GuestCall.flatten c).1
    yieldEvents (stepBackedge s true).yielded .backedge c =
      if s.count + 1 = s.threshold then [(leaf.moduleId, leaf.pc, YieldReason.backedge)] else [] := by
  have hit := (backedge_increment s h).2
  cases e : (stepBackedge s true).yielded <;>
    simp [← hit, e, (yield_at_leaf c .backedge).1, (yield_at_leaf c .backedge).2]

open Tier3.GuestProfiler

-- The reference tree supplies the actual duration, not a difference of
-- truncated clock readings. Children and siblings are in execution order.
inductive Calls where
  | empty
  | node (call : Call) (start duration : Nat) (children rest : Calls)

def durations : Calls → List Nat
  | .empty => []
  | .node _ _ d _ rest => d :: durations rest

def sound : Calls → Prop
  | .empty => True
  | .node _ t d children rest =>
    Span.valid ⟨t,d,durations children⟩ ∧ sound children ∧ sound rest

def records : Calls → List Record
  | .empty => []
  | .node c t d children rest =>
    .enter c t :: (records children ++ .leave c (t+d) :: records rest)

def spans (id : Fin 65536) : Calls → List Span
  | .empty => []
  | .node c t d children rest =>
    spans id children ++
      (if c.1 = id then [⟨t,d,durations children⟩] else []) ++ spans id rest

def samples (id : Fin 65536) : List Update → List (Nat × Nat) :=
  List.filterMap fun
    | .completed k _ ticks own => if k = id then some (ticks, own) else none
    | _ => none

private theorem scanSuffix (id : Fin 65536) (cs : Calls) (ok : sound cs)
    (stack : List Frame) (tail : List Record) :
    samples id (scan elapsed stack (records cs ++ tail)) =
      (spans id cs).map measure ++
        samples id (scan elapsed (credit stack (durations cs).sum) tail) := by
  induction cs generalizing stack tail with
  | empty => cases stack <;> simp [records, spans, durations, credit]
  | node c t d children rest left right =>
    obtain ⟨valid, hc, hr⟩ := ok
    have exit := valid_exit ⟨t,d,durations children⟩ valid c stack
    simp only at exit
    simp only [records, List.cons_append, List.append_assoc]
    change samples id (scan elapsed (⟨c,t,0⟩ :: stack)
      (records children ++ (.leave c (t+d) :: (records rest ++ tail)))) = _
    rw [left hc]
    simp only [credit, Nat.zero_add]
    rw [scan, exit]
    have next := right hr (credit stack d) tail
    have combine : credit (credit stack d) (durations rest).sum =
        credit stack (d + (durations rest).sum) := by
      cases stack <;> simp [credit, Nat.add_assoc]
    rw [combine] at next
    unfold samples at *
    by_cases eq : c.1 = id <;>
      simp [spans, durations, eq, next, List.append_assoc] <;> rfl

private theorem validSpans (id : Fin 65536) (cs : Calls) (ok : sound cs) :
    ∀ s ∈ spans id cs, s.valid := by
  induction cs with
  | empty => simp [spans]
  | node c t d children rest left right =>
    obtain ⟨valid, hc, hr⟩ := ok
    specialize left hc
    specialize right hr
    by_cases h : c.1 = id <;> simp [spans, h] <;> grind

theorem profileTotals (id : Fin 65536) (cs : Calls) (ok : sound cs) :
    let seen := samples id (scan elapsed [] (records cs))
    let ref := spans id cs
    seen.length = ref.length ∧
    seen.foldl (fun acc v => (acc.1 + v.1, acc.2 + v.2)) (0,0) =
      ((ref.map Span.duration).sum, (ref.map fun s => s.duration - s.children.sum).sum) := by
  have h := scanSuffix id cs ok [] []
  simp [scan, show samples id [] = [] from rfl] at h
  dsimp only
  rw [h, List.length_map, List.foldl_map]
  refine ⟨rfl, ?_⟩
  change (spans id cs).foldl addSpan (0,0) = _
  simpa using totals_exact (spans id cs) (validSpans id cs ok) (0,0)

#print axioms reissuedInterval
#print axioms replyAdmission
#print axioms resetPublication
#print axioms backedgeEvents
#print axioms profileTotals

end Fireball.GroundingBridges
