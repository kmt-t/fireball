import Fireball.Wasm.Types
import Fireball.Wasm.Memory
import Fireball.Wasm.Saturation
import Fireball.Wasm.Semantics
import Fireball.Wasm.Rpn
import Fireball.Wasm.Stencil
import Fireball.Wasm.Extensions
import Fireball.Wasm.Equivalence

/-
  Fireball.Wasm: Mathlib-independent Lean 4 formal specification and proofs
  for WASM core subset semantics, `{RPN_ExpressionEvaluation}` annotation pool
  bisimulation (25 i32 binops, 4 i32 unops, 18 specialized forms, END /
  END_STACK / STACK_TAIL, div/rem trap PC recovery), Tier 3 JIT direct RPN
  lowering equivalence, saturating truncation bounds, and non-wrapping linear
  memory bounds checking.

  Corresponds to:
  - docs/specs/wasm_syntax_semantics.md (Claims L1, N1, N2, R1, R2, R3)
  - docs/components/tier2_runtime/rpn_expression.md (§3.3, §4.1, §7.4)
  - docs/components/tier3_plugins/jit_compiler.md (§1, §3.3, §7.1)
  Policy: standard Lean 4 logic only (no escape holes or custom postulates).
-/
