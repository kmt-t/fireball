# アクティブバックログ

この一覧は、現在の段階と次に着手する作業だけを管理する。完了した作業の履歴はここに残さない。

## 現在の作業（Phase 1: `tssim` 完成・検証）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| TypeScript 参照実装（`experiments/tssim`） | `BitView<1\|2\|4>`・`FlatMap`/`FlatSet`・Loader の記述子配列によるファイル位置・名前検索・2 パス `BumpArena` 容量確保/ロールバック・`CoalescingFreeListPool`（SHM/ホストヒープ合体再利用）・2 段折りたたみ XOR vMMIO TLB・連続ビットマップアロケータ・3-Bank キャッシュ・外部 JSON 構成ローダ・`observability`/`virq`/ホスト側 `guest_profiler`・**Tier 2 ヘッダレスインライン RPN 注釈プール（`has_rpn` 廃止・非 RPN 要素 256 枠・全 136 演算・18 種特化形・34 組の継続形・`5x` 予算強制・`TEST-RPN-01..17`）**・**Tier 3 注釈プール直接コンパイル `wasm32` JIT**（入れ子 `LOOP` fail-closed、vMMIO/RAM 境界/ラップアラウンドの Runtime API 保護、`memory.copy`/`fill` インライン RAM 高速経路、`i64.div/rem`・非飽和 `trunc` trap PC 復元、全 136 数値命令 JIT ループ照合、`TEST-JITC-62`）・ローダ検証（global mutability Section 2/6、memop flags `>= 0x40`、インポートテーブルの `resolveTable` / 共有 `WasmTable`）・全幅 load/store の SHM 所有権検査 | 実装済み。検証件数は対象版の CI で確認する |
| TS 参照実装の設計追随 | [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts) の写像容量・物理 SHM 割当て・実行主体の判定と、[ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) の移譲・取消し先の確定を照合する。 | 未完了 |
| Core Spec 機械検査 | [`wasm_core_mvp_test_results.md`](docs/qa/wasm_core_mvp_test_results.md) の再測定を参照。旧測定は設定上書きで JIT が動作せず、3 系統一致の根拠から除外した。コンパイル回数はスイート全体の値であり、各ケースの経路は別途確認する。 | 再測定済み。失敗・スキップ・変換エラーは結果表に残す |
| レビュープロセス・文書整理 | TypeScript レビュー規約（`.agents/skills/ts-review/`）、`docs/qa/` 索引、`runtime_observability.md` 等の旧 `Python` 記述整理、[lint.sh](tools/scripts/lint.sh) `-g ts` への `lizard` ゲート組込み、`check-doc` 0 Error 維持 | 完了 |

## 次に着手する作業（Phase 1 残・Phase 2〜3）

| 対象 | 作業 | 状態 |
| :--- | :--- | :--- |
| `tssim` ベンチマーク（Bun AOT） | 2026-12-31、Bun 1.5.0。3 構成各 8 ケースで結果一致、各 9 件のコンパイル成功、失敗・ローテーションなし。Minimal の `mem_fill_sum_256` と `bulk_memory_fc_16` のみ動的計測が欠測。通常版の interp/JIT 時間比の幾何平均は Minimal 13.49 倍、Standard 12.84 倍、PC Max 12.45 倍。各 150 回 × 5 組の中央値によるホスト上の参考値 | 3 構成の再計測済み（[README.md](experiments/tssim/README.md)）。実機性能は製品実装時に確認 |
| ラウンド2 | [grounding-review.md](experiments/lean4/grounding-review.md) を基に、要求・仕様・定理・テストの対応を照合する。 | Interpreter の Python 概念コード 3 ファイルは Tier 2 で扱う |
| mruby/c 共通リファレンス | [README.md](experiments/tssim/benchmarks/mrubyc/README.md) の共通入力と計測条件に沿って Fireball の ROM 予算と関数上限を確認する。 | WAMR との比較、物理 RAM ピークの計測を別途扱う |
| `tssim` 任意拡張 | 入口 `entryStackWords > 0` のプレフィックス消費（相対深さ `< 0`）JIT 化、可変グローバルのモジュール間インポート共有、および `docs/qa/` の残る `wasmtime` 差分記述の整理判断 | 必要時対応（現状は Interpreter へ委譲／対象外） |
| C/C++ ゲスト向け SDK | [libfireball.md](docs/components/tier3_platform/libfireball.md) と [interface_wit.md](docs/components/tier3_platform/interface_wit.md) に沿って公開ヘッダ、ライブラリ、wasm32 のビルド設定、サンプルを配布単位にまとめる。配布物と指定ツールチェーンだけで標準入出力と [virq.h](inc/fireball/virq.h) を使うゲストをビルドし、登録・配送・解除を確認する。 | 未着手。Phase 2 で `tssim`、Phase 3 で同じゲストを本番コアで検証 |
| ポーティングガイド | ゲスト開発者向けに、既存 C/C++ アプリの依存 API の確認、SDK でのビルド、ロード、動作確認を示す。ボード移植者向けに [platform_driver.md](docs/components/tier3_platform/platform_driver.md) を参照し、起動、時計、割り込み、HAL、リンカ配置、RAM・ROM 使用量の確認を扱う。掲載手順で移植例を再現し、入出力と割り込み配送を確認する。 | 未着手。Phase 2 でゲスト編、Phase 3 でボード編を検証 |
| 最小 C23/C++23 コア（`inc/`・`src/`・`tests/`） | `tssim` 完成後に非 JIT コアを実装し、`tssim` および Core Spec ワークロードと照合する（Clang 21 / CMake 4 / Ninja / WABT 1.0.36 導入済） | Phase 1 完了後（着手保留） |

Lean 4（Mathlib 非依存、`experiments/lean4/`）および 4 領域モデル検査（`experiments/model_checking/`）は `./tools/scripts/check-src.sh -g formal` でゲート済み。検証コマンドと品質ゲートの入口は [`README.md`](tools/README.md) を参照する。
