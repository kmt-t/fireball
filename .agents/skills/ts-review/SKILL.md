---
name: ts-review
description: TypeScript 実装（experiments/tssim および tools/spec-integrator）を、仕様・形式契約・Node 24+ 規約・メモリ予算・複雑度・Tier 境界・ホットパス無分岐に照らしてレビューするときに使う。明示依頼による部品単位の仕様照合にも対応する。
---

# TypeScript Review

## 目的

`experiments/tssim`（本番 C23/C++23 実装前のアルゴリズム・データ構造・アーキテクチャ検証用参照実装）および `tools/spec-integrator`（文書品質ゲート CLI）が、要求仕様・コンポーネント設計書・形式契約（WIT / Lean 4 / 4 領域モデル検査）・[TypeScript コーディング標準](../../rules/coding-standards-ts.md)・[コード設計の原則](../../rules/code-design-principles.md)・[検証のアンチパターン](../../rules/verification-antipatterns.md) を満たしているかを監査する。評価条件と重大度は [ts review rubric](references/ts_review_rubric.md) を正本とする。

## 対象

ユーザーが指定した `.ts` ファイルまたはコンポーネントと、直接関係する要求・コンポーネント仕様（`docs/components/**`）・WIT・形式仕様（`experiments/lean4/**` / `experiments/model_checking/models/**`）・テスト仕様（`docs/qa/**`）を調べる。広い構造境界を扱う場合は [`document_structure.md`](../../../docs/architecture/document_structure.md) と [`architecture_overview.md`](../../../docs/architecture/architecture_overview.md) を先に確認する。

## 仕様照合（明示依頼時）

[共通手順と台帳](../../rules/spec-code-audit.md) の順序を優先し、通常レビューの実装調査やテストに先立って台帳を起こす。

tssim の結論は参照実装の範囲に限定する。JavaScript の数値表現・整数変換・シフト・丸めを対象 WASM 命令の意味と照合し、ハーネス由来の制限と仕様上の制限を分ける。

## 手順

1. **正本と契約を確定する**:
   - 対象コンポーネントの要求・自然言語仕様・WIT・Lean 4 / モデル検査の不変条件を確認する。
   - `experiments/tssim` はアルゴリズムと JIT 品質（`wasm32` 静的/動的命令数・純トレース `body_b`）の事前検証器であり、本番 C23/C++23 や実機 ARMv8-M 適合性の代替ではないことを前提とする。
2. **機械ゲートとテストを実行する**:
   - 変更範囲に応じて型検査・テスト・ベンチマーク・複雑度（`lizard`）を実行し、結果を実ファイルと照合する。
   ```bash
   ./tools/lint.sh -g ts
   npm --prefix experiments/tssim test
   npm --prefix experiments/tssim run bench
   .venv/bin/lizard -C 15 -L 100 -w experiments/tssim/src
   ```
   - `tools/spec-integrator` を変更した場合は `npm --prefix tools/spec-integrator test` と `.venv/bin/lizard -C 15 -L 100 -w tools/spec-integrator/src` も実行する。
3. **契約・データ構造・ホットパスを監査する**:
   - `any`・無検査キャスト・暗黙フォールバック・テスト用バックドアがないか確認する。
   - `experiments/tssim/src/` では、`Map` / `Set` 不使用（固定長配列・型付き配列）、`FB_CONF_*` 予算（非 JIT コア 21KB / 全体 32KB）遵守、Tier 1→2→3 依存方向、JIT ホットパス無分岐（構築時束縛）、`body_b` と `mod_b` / JS ハーネス費用の分離を確認する。
   - `tools/spec-integrator/src/` では、外部入力（JSON / YAML / 環境変数 / HTTP 応答）が `unknown` 経由で検証され、LLM 呼び出しや外部依存を最小に保っているか確認する。
4. **ルーブリックを適用する**:
   - [ts review rubric](references/ts_review_rubric.md) の全評価軸（仕様整合、型安全性・境界検証、`tssim` 固有制約、複雑度・計算量、Tier 境界、デッドコード・テスト真実性）を確認する。
5. **所見をまとめる**:
   - 重大度（CRITICAL / MAJOR / MINOR）を判定し、対象ファイル・行・関数と、根拠となる要求・仕様・規約条項を併記する。未実行のテスト・未確認仕様・既知ギャップを明記する。

## チェックリスト

- **契約・形式整合**: 仕様の主張・定理、WIT、Lean 4 / モデル検査、テスト仕様と実装が一致し、`tssim` の都合で仕様を勝手に弱めていない。
- **Node 24+ / TypeScript 規約**: `strict`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noImplicitOverride`, `noFallthroughCasesInSwitch` を満たし、`any`・無検査 `as`・不要な `!`・空 `catch` がない。
- **`tssim` 制約**: `Map` / `Set` ゼロ、`FB_CONF_*` 予算遵守、`x64` / `RV32I` / C++ 二重検証の混入ゼロ、ホットパス実行時分岐ゼロ、Runtime API 契約保持、`body_b` / `mod_b` 計測分離。
- **小規模性・複雑度・計算量**: 関数ごとに CCN <= 15・NLOC <= 100 を目指し（超過は要報告・分割検討）、ホットパスが $O(1)$ / $O(\log N)$ である。
- **Tier 境界・テスト真実性**: 下位 Tier からの逆流がなく、差分テストが独立オラクル（Node.js native `WebAssembly.Instance` / 公式 `.wast` 等）と状態・副作用・trap 理由を直接検証している。

- **実際の配線と集計**。観測先の合成を変更したら、構成ルートで単独構成と併用構成を作り、同じローカル ID を持つ別の実行を交差させる。生の出力順と実際の集計器が返す辺・件数を独立に確認する。[観測対象の混同](../../rules/verification-antipatterns.md) を参照する。

## 結果

全指摘を **CRITICAL（仕様・型安全境界・`tssim` 必須制約違反）**、**MAJOR（設計原則・複雑度・計測分離・保守性違反）**、**MINOR（可読性・コメント・軽微改善）** に分類し、総合判定（PASS / CONDITIONAL / FAIL）、根拠ファイルと行、未検証範囲を報告した時点で完了とする。
