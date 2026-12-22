# アクティブバックログ

この一覧は、現在の段階と次に着手する作業だけを管理する。完了した作業の履歴はここに残さない。

## 現在の作業（Phase 1: `tssim` 完成・検証）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| TypeScript 参照実装（`experiments/tssim`） | `BitView<1\|2\|4>`・`FlatMap`/`FlatSet`（`narrow`/`slice`）・3 本の ROM `RadixBinaryTreeView`（`export`/`import`/`entity_offset`）・`BumpArena.save/restore`・2 段折りたたみ XOR vMMIO TLB・ビット並列連続ビットマップアロケータ・2-bit カード 3-Bank キャッシュ・`wasm32` JIT（`raw`/`rpn`）と仕様書の最終突合・残ギャップ解消 | 進行中（43/43 単体・9/9 bench 通過） |
| フルスペック機械検査 | `wabt` (`wast2json 1.0.36`) と [`wast_runner.ts`](experiments/tssim/scripts/wast_runner.ts) で WebAssembly Core Spec `.wast` を `interp` / `jit-raw` / `jit-rpn` 全 3 実行系で検証し、実バグ・非対象 proposal・`{LightweightVerifier}` 対象外を分類する | 進行中 |
| レビュープロセス・文書整理 | TypeScript レビュー規約（`.agents/skills/ts-review/`）、`docs/qa/` 索引、旧 `Python参照` / `wasmtime` 前提記述の整理と `check-doc` 0 Error 維持 | 進行中 |

## 次に着手する作業（Phase 2〜3）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| `tssim` 残機能・複雑度削減 | `lizard`（CCN <= 15, NLOC <= 100）対象関数の分割、引数付き終端 `call`/`call_indirect`/`return` スピル、`entryStackWords > 0` 基本ブロック、ホスト側 `guest_profiler` 集計分離、vIRQ 階層配送と vDMA 連携 | Phase 1 内 |
| 最小 C23/C++23 コア（`inc/`・`src/`・`tests/`） | `tssim` 完成後に非 JIT コアを実装し、`tssim` および Core Spec ワークロードと照合する（Clang 21 / CMake 4 / Ninja / WABT 1.0.36 導入済） | Phase 1 完了後（着手保留） |

Lean 4（Mathlib 非依存、`experiments/lean4/`）および 4 領域モデル検査（`experiments/model_checking/`）は `./tools/check-src.sh -g formal` でゲート済み。検証コマンドと品質ゲートの入口は [`README.md`](tools/README.md) を参照する。
