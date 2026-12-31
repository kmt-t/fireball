# WebAssembly MVP適合テスト結果

<!-- traceability: {ROMParsing} {LightweightVerifier} {ThreadedInterpreter} -->

## RPN 特化形入替・式連結・テーブル共有・全 136 数値命令 JIT 検証（2026-12-26）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} {RPN_ExpressionEvaluation} {MultiModule_Support} {GOTCHA-LOAD-02} -->

- **Core Spec `970c4116`（67 ファイル実行・非 MVP 30 ファイル除外）**: `interp` / `interp-rpn` / `jit` の 3 実行系すべて `files_ok=50 files_fail=5 wast2json_err=12 pass=17,306 fail=30 skip=1,223` で回帰なし。`jit` は `JIT compilations: 105, actions: 245/15911 (1.5%), traceHits: 111858`（短い単一ブロック関数は候補外のため、全 136 数値命令は [`core_spec_diff.test.ts`](experiments/tssim/tests/core_spec_diff.test.ts) のループテストで JIT 通過とネイティブ Wasm 一致を別途確認）。
- **`wg-1.0` `imports.wast` / `linking.wast`**: ランナーの `register` 拡張（`func`/`global`/`table`、`spectest.global_{i64,f32,f64}`、`spectest.table`）および `resolveTable` / 共有 `WasmTable` / `importedFuncs` 引き継ぎを実装し、3 実行系すべてで `imports.wast` は `pass=69 fail=0 skip=80`、`linking.wast` は `pass=90 fail=3 skip=25`（残 3 件は対象外の可変グローバル import `L50` と、ランナー未対応の `assert_trap(module)` 2 件 `L387, L388`）。`core_spec.json` の `maxModules` は 16 に引き上げ、`default.json` は仕様値 4 のまま維持。

## TypeScript 参照実装（`tssim`）の Core Spec 検証（2026-12-25）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} {MemoryBoundaryCheck} {UnifiedAccessModel} -->

`jit` 指定で実行する場合は起動したエンジンとコンパイル回数を照合し、ゲスト呼び出し中のコンパイルが全体で 0 回なら検査を失敗とする。

Node.js 24.22.1 と wabt 1.0.36 で、同じ Core Spec 入力と設定を使い、`experiments/tssim` から `node scripts/wast_runner.ts --dir <test/core> --engine all --skip-invalid --max-failures 50` を実行した。

| 実行系 | 成功 | 失敗 | スキップ | 変換エラー（ファイル数） | JIT コンパイル回数 |
|---|---:|---:|---:|---:|---:|
| `interp` | 17,306 | 30 | 1,223 | 12 | 対象外 |
| `interp-rpn` | 17,306 | 30 | 1,223 | 12 | 対象外 |
| `jit` | 17,306 | 30 | 1,223 | 12 | 103 |

各実行系で 67 ファイル中 50 ファイルが成功した。失敗はすべてロード時に発生し、`binary-leb128` 6 件、`binary` 2 件、`call_indirect` 1 件、`data` 6 件、`token` 15 件である。内訳は未対応の Data 形式 19 件、Element 形式 6 件、拡張定数式 4 件、複数テーブル 1 件である。変換できなかった `align.wast` を含む 12 ファイルとスキップした入力は未検証である。JIT の回数はスイート全体の集計で、個別の命令の実行経路を保証しない。

`data.wast` では不変グローバルのインポートで 4 件、提供元のメモリを使う初期化でさらに 6 件（144、149、154、160、166、171 行目）が成功に転じた。TEST-LOAD-16（[`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md)） で提供元への反映と範囲違反時の内容保持も確認した。`memory_grow.wast` では、従来スキップしていたメモリの登録 2 件を実行し、拡張後の再インポート先で 3 ページを確認した。

追加で `jitHotThreshold=1` とした `float_exprs.wast` は 927 件すべて成功し、コンパイルは 31 回だった。単体・結合回帰は `node --test --test-isolation=none tests/*.test.ts` で 82 件すべて成功した。キャッシュ回転については 60 関数を 4 巡し、Node.js のネイティブ WebAssembly と戻り値を比較した。

## TypeScript 参照実装（`tssim`）WAMR 検証記録（2026-12-24）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} -->

[`wast_runner.ts`](experiments/tssim/scripts/wast_runner.ts) と [`core_spec.json`](experiments/tssim/config/core_spec.json)（`maxLinearMemoryPages=1024`、`runtimeArenaBytes=131072`）を用い、Node.js `v26.15.1` および `wabt 1.0.36`（`wast2json`）で `interp` を実行した。Core Spec の公式入力 revision は `970c4116e644e2bf7acb39aab8b733db14ccdf28` である。

| スイート | 対象ファイル数 | `interp` | `interp-rpn` | `jit` | 備考・失敗内訳 |
| :--- | ---: | :--- | :--- | :--- | :--- |
| WAMR `linear-memory-wasm` | 23 | `ok=12 fail=11 err=0` / `pass=12 fail=11 skip=0` | 未再実行 | 未再実行 | `fail=11` はすべて `mem_page_{03,04,11,13..20}.wast`（初期ページ 65,535〜65,537 宣言で V6 上限 1,024 を超過） |
| WAMR `wasm-vm/wasm-apps` | 3 | `ok=3 fail=0 err=0` / `pass=3 fail=0 skip=0` | 未再実行 | 未再実行 | 全件成功 |
| WAMR `regression/ba-issues/issues` | 10 | `ok=8 fail=0 err=2` / `pass=8 fail=0 skip=0` | 未再実行 | 未再実行 | `err=2` は GC 回帰（`issue-315101`, `issue-315102`: `array type not allowed`）。非 GC 8 件は全件成功 |

本記録は TypeScript 参照実装（`experiments/tssim`）の検証証跡であり、Wasm 3.0 全適合・未実行提案機能・本番 C23/C++23 実装や実機 MCU の適合性は主張しない。また単体回帰は `npm --prefix experiments/tssim test` で 63/63 成功（`TEST-RPN-01..09`・`TEST-JITC-62`・入れ子ループ yield / SHM 全幅所有権検査 / JIT vMMIO & OOB trap PC / `CoalescingFreeListPool` / mutability & memop flags / JIT `i64.div_s` & 非飽和 `trunc` trap PC 回帰含む）、`./tools/scripts/lint.sh -g ts`（`lizard -C 15 -L 100` 含む）は 0 警告、Lean 4（`Wasm.lean` `{RPN_ExpressionEvaluation}` `0x00..0x3F` 双模倣・`END_TEE`・`div`/`rem`/`trunc` trap PC 復元・JIT `rpnPool` コンパイル等価証明含む）と 4 領域モデル検査は `./tools/scripts/check-src.sh -g formal` で全件成功である。
