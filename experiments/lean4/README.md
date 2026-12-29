# Fireball Lean 4 Formal Specifications & Proofs

Mathlib 非依存・`sorry` 禁止・標準公理のみで管理する Lean 4 ワークスペース。

[正本の分担](../../docs/architecture/document_structure.md#51-検証タグとエビデンスの対応表) に従い、設計書 §7 から該当する定義と定理を参照する。例えば `GuestCall.restore_caller_bases` は復帰先の入口語数が正しいと仮定する。Loader の算出値と実行時の値の一致は [TEST-INTP-103](../../docs/qa/tier2_runtime/interpreter_test_spec.md) で照合する。

## 構成

- [Fireball/StaticConfig.lean](Fireball/StaticConfig.lean) は固定区間の配置と、ロールの送信許可、宛先インスタンスごとの論理チャネルの一意性と逆引きを検証する。
- [Fireball/Access.lean](Fireball/Access.lean) は資源の貸与における実行主体の一致、権限の非増幅、失効の伝播を扱う。
- [Fireball/LoanPool.lean](Fireball/LoanPool.lean) は [LoanReuse.lean](Fireball/LoanReuse.lean) の貸与と物理区間の分割を結び付け、残存参照による再貸与の抑止、容量保存、非重複を証明する。
- [Fireball/Commit.lean](Fireball/Commit.lean) は[設計原則 §2.8](../../.agents/rules/code-design-principles.md) に沿って、拒否時の状態保存と受理後の更新の合成を示す。仮想ページと PTE の容量を同時に検査する例を含む。
- [Fireball/Loader.lean](Fireball/Loader.lean) はファイル位置の逆引き、同一ハッシュ候補の照合、提供側差し替えと関数リンク失敗時の状態保存を扱う。
- [Fireball/Logging.lean](Fireball/Logging.lean) は辞書レコードの境界、リング上書き、バッチ再開、短書込みと Base64 分割を扱う。
- [Fireball/MemoryIsolation.lean](Fireball/MemoryIsolation.lean) は新規貸与後の読書きで旧データの違いを観測できない条件を示す。
- [Fireball/PerformanceBudget.lean](Fireball/PerformanceBudget.lean) は[非 AOT の性能要求](../../docs/requires/requirement_list.md)について、操作単価の大小関係から追加コストの予算を導き、RPN を含む局所目標を合成する。比較対象の下界と局所目標の達成は別途確認する。
  - [RpnLoop.lean](Fireball/PerformanceBudget/RpnLoop.lean) は[既存ベンチ](../tssim/benchmarks/wasm_insn_bench.ts)の `rpn_expr_loop_500` から、Classic と Fast の両方を下回るための RPN 内部ディスパッチ単価の上限を導く。論理的なオペランドの読書きを数える。実機の命令数やサイクルへの対応は未検証。
- [Fireball/RomBudget.lean](Fireball/RomBudget.lean) は[ROM 見積もり](../../docs/architecture/resource_budget_estimation.md)に沿って非 JIT 構成の残余予算を導き、RPN 融合候補の ROM と実行コストの条件を合成する。[計測手順](../tssim/README.md#rom-probe)で候補の断片サイズを照合する。
- [Fireball/RamBudget.lean](Fireball/RamBudget.lean) は非 JIT・ゲスト 1 個の仮配分を[最小構成の RAM 予算](../../docs/architecture/resource_budget_estimation.md)と照合する。
  - [Kernel.lean](Fireball/RamBudget/Kernel.lean) は COOS の配置例から、コルーチンフレームと追加の管理領域に使える容量を導出する。
- [Fireball/Gluing.lean](Fireball/Gluing.lean) は[層ベースプログラミングの設計理論](../../docs/architecture/sheaf_design.md)の汎用定理と反例を定義する。名前空間は `Fireball.Gluing`。個別モデルが汎用定理の前提を満たすことは別の証明義務である。
- `Fireball/Wasm.lean`: WASM 構文、小ステップ操作的意味論、RPN 意味保存、公理的契約（正本: `docs/specs/wasm_syntax_semantics.md`）
- `Fireball/Tier1.lean`: Tier 1（COOS・スケジューラ・コンテナ・メモリ・サービス）の不変条件と定理
- `Fireball/Tier2.lean`: Tier 2（ローダ・インタープリタ・システムコール・vMMIO・vSoC）の不変条件と定理
- `Fireball/Tier3.lean`: Tier 3（プラットフォーム境界・JIT 拡張）の不変条件と定理

## ビルド

```bash
cd experiments/lean4 && lake build
```
