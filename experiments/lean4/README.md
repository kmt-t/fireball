# Fireball Lean 4 Formal Specifications & Proofs

Mathlib 非依存・`sorry` 禁止・標準公理のみで管理する Lean 4 ワークスペース。

## 構成

- `Fireball/Wasm/`: WASM 構文、小ステップ操作的意味論、RPN 意味保存、公理的契約（正本: `docs/specs/wasm_syntax_semantics.md`）
- `Fireball/Tier1/`: Tier 1（COOS・スケジューラ・コンテナ・メモリ・サービス）の不変条件と定理
- `Fireball/Tier2/`: Tier 2（ローダ・インタープリタ・システムコール・vMMIO・vSoC・ロギング）の不変条件と定理
- `Fireball/Tier3/`: Tier 3（プラットフォーム境界・JIT 拡張）の不変条件と定理

## ビルド

```bash
cd experiments/lean4 && lake build
```
