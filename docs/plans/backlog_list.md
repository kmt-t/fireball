# アクティブバックログ

この一覧は、現在の段階と次に着手する作業だけを管理する。完了した作業の履歴はここに残さない。

## 現在の作業（Phase 1: `tssim` 完成・検証）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| TypeScript 参照実装（`experiments/tssim`） | `BitView<1\|2\|4>`・`FlatMap`/`FlatSet`・3 本の ROM `RadixBinaryTreeView`・2 パス `BumpArena` 容量確保/ロールバック・`CoalescingFreeListPool`（SHM/ホストヒープ合体再利用）・2 段折りたたみ XOR vMMIO TLB・連続ビットマップアロケータ・3-Bank キャッシュ・外部 JSON 構成ローダ・`observability`/`virq`/ホスト側 `guest_profiler`・**Tier 2 ヘッダレスインライン RPN 注釈プール（`has_rpn` 廃止・非 RPN 固定長レコード・`0x00..0x3F`・全 136 演算・全定数/2 語ローカル先頭・18 種特化形・`END_TEE` `0x3F`・`5x` 予算強制・`TEST-RPN-01..09`）**・**Tier 3 注釈プール直接コンパイル `wasm32` JIT**（入れ子 `LOOP` fail-closed、vMMIO/RAM 境界/ラップアラウンドの Runtime API 保護、`i64.div/rem`・非飽和 `trunc` trap PC 復元、`TEST-JITC-62`）・ローダ検証（global mutability Section 2/6、memop flags `>= 0x40`）・全幅 load/store の SHM 所有権検査 | 完了（63/63 単体・`lizard` 0 警告） |
| フルスペック機械検査 | `wabt 1.0.36` + [`wast_runner.ts`](experiments/tssim/scripts/wast_runner.ts) で Core Spec `970c4116`（17,294 pass / 40 非 MVP fail / 12 Wasm 3.0 `wast2json_err`）を `interp` / `interp-rpn` / `jit` の 3 エンジンで検証・[`wasm_core_mvp_test_results.md`](docs/qa/wasm_core_mvp_test_results.md) に記録 | 完了（3 エンジン一致・実行バグ 0 件） |
| レビュープロセス・文書整理 | TypeScript レビュー規約（`.agents/skills/ts-review/`）、`docs/qa/` 索引、`runtime_observability.md` 等の旧 `Python` 記述整理、[lint.sh](tools/lint.sh) `-g ts` への `lizard` ゲート組込み、`check-doc` 0 Error 維持 | 完了 |

## 次に着手する作業（Phase 1 残・Phase 2〜3）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| `tssim` ベンチマーク（Bun AOT） | `bun@1.5.0` AOT コンパイル実行（`FIREBALL_CONFIG` に [`default.json`](experiments/tssim/config/default.json) 指定・中央値 5×150 回、案 B ヘッダレス RPN＋固定長レコード＋JIT メモリ境界保護）で `ann/body` は `1.36x〜1.72x`（上限 `5.0x`）。例：`rpn_expr_loop_500` は `interp/rpn` `2.20x`・JIT `19.57x`・`ann/body=1.36x`、`mem_fill_sum_256` は `interp/rpn` `1.98x`・JIT `22.73x`・`ann/body=1.64x`、`bit_mix_api_500` は `interp/rpn` `1.86x`、`scalar_sum_1000` は `interp/rpn` `1.36x` | 完了 |
| `tssim` 任意拡張 | 入口 `entryStackWords > 0` のプレフィックス消費（相対深さ `< 0`）JIT 化、および `docs/qa/` の残る `wasmtime` 差分記述の整理判断 | 必要時対応（現状は Interpreter へ委譲） |
| 最小 C23/C++23 コア（`inc/`・`src/`・`tests/`） | `tssim` 完成後に非 JIT コアを実装し、`tssim` および Core Spec ワークロードと照合する（Clang 21 / CMake 4 / Ninja / WABT 1.0.36 導入済） | Phase 1 完了後（着手保留） |

Lean 4（Mathlib 非依存、`experiments/lean4/`）および 4 領域モデル検査（`experiments/model_checking/`）は `./tools/check-src.sh -g formal` でゲート済み。検証コマンドと品質ゲートの入口は [`README.md`](tools/README.md) を参照する。
