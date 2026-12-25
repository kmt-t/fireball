# Fireball Lean 4 Formal Specifications & Proofs

Mathlib 非依存・`sorry` 禁止・標準公理のみで管理する Lean 4 ワークスペース。

## 構成

- [Fireball/Gluing.lean](Fireball/Gluing.lean) は[層ベースプログラミングの設計理論](../../docs/architecture/sheaf_design.md)の汎用定理と反例を定義する。名前空間は `Fireball.Gluing`。個別モデルが汎用定理の前提を満たすことは別の証明義務である。
- `Fireball/Wasm.lean`: WASM 構文、小ステップ操作的意味論、RPN 意味保存、公理的契約（正本: `docs/specs/wasm_syntax_semantics.md`）
- `Fireball/Tier1.lean`: Tier 1（COOS・スケジューラ・コンテナ・メモリ・サービス）の不変条件と定理
- `Fireball/Tier2.lean`: Tier 2（ローダ・インタープリタ・システムコール・vMMIO・vSoC・ロギング）の不変条件と定理
- `Fireball/Tier3.lean`: Tier 3（プラットフォーム境界・JIT 拡張）の不変条件と定理

## ビルド

```bash
cd experiments/lean4 && lake build
```
