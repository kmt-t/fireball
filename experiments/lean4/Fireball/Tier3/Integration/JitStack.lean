import Fireball.Tier2.Interpreter.Stack

namespace Fireball.Tier3

namespace TraceAnalysis
open Fireball.Tier2.StackEffect

theorem join_paths (xs ys : List (Nat × Nat)) :
    summarize (xs ++ ys) = seq (summarize xs) (summarize ys) := by
  induction xs with
  | nil => exact (effect_identity _ (summary_valid ys)).1.symm
  | cons pq xs ih =>
    obtain ⟨p,q⟩ := pq
    simp only [List.cons_append, summarize, ih, effect_assoc]

/-- A local fusion obligation suffices under any prefix and suffix.
    This concerns stack bounds only; value and trap semantics are separate. -/
theorem lower_in_context (prior src fused suffix : Effect)
    (r : fused.required = src.required) (d : fused.delta = src.delta)
    (h : fused.peak ≤ src.peak) :
    let a := seq prior (seq src suffix)
    let b := seq prior (seq fused suffix)
    a.required = b.required ∧ a.delta = b.delta ∧ b.peak ≤ a.peak := by
  simp only [Fireball.Tier2.StackEffect.seq, r, d]
  refine ⟨True.intro, True.intro, ?_⟩
  omega

/-- The basic-block policy leaves the entry prefix untouched. At a pending
    exit the live suffix has exactly delta words within the reserved frame. -/
theorem pending_words (ops : List (Nat × Nat)) (entry limit : Int)
    (valid : safe ops entry limit) (preserved : (summarize ops).required = 0) :
    0 ≤ (summarize ops).delta ∧ entry + (summarize ops).delta ≤ limit := by
  have bounds := (trace_stack_bound ops entry limit).mp valid
  have wf := summary_valid ops
  unfold Valid at wf
  omega

end TraceAnalysis

end Fireball.Tier3
