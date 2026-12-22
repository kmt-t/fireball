# アクティブバックログ

この一覧は、現在の段階と次に着手する作業だけを管理する。完了した作業の履歴はここに残さない。

## 現在の作業（Phase 1）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| 差分整理・移行 | 既存未コミット差分を仕分けし、旧 `experiments/pysim` を廃止して TypeScript 参照実装 `experiments/tssim` へ移行する | Phase 1（`tssim` 基盤移行済） |
| 仕様整理 | 非 JIT コア先行、ローダ軽量検証（型検証済み WASM 前提）、自然言語（主張と定理）＋形式仕様分担を設計書へ反映する | Phase 1 |
| 検証基盤 | `elan` / Lean 4（Mathlib 非依存）、`tests/`（Clang + CTest）、`spec-integrator` の Lean 4 ゲート対応を整備する | Phase 1 |

## 次に着手する作業（Phase 2〜3）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| WASM・RPN 意味論 | WASM 構文、小ステップ操作的意味論、RPN 意味保存、公理的契約を Lean 4 で定義・証明する | Phase 1 完了後 |
| 非 JIT コア形式検証 | Tier 1〜2 非 JIT コアの Lean 4 証明、および 4 領域（スケジューラ・IPC・割り込み境界・障害隔離）のモデル検査を整備する | Phase 2 |
| 最小 C23/C++23 コア | `inc/`・`src/`・`tests/` へ非 JIT コアを実装し、`experiments/tssim`・Core Spec ワークロードと照合する | Phase 2 完了後 |

検証コマンドと品質ゲートの入口は [`README.md`](tools/README.md) を参照する。
