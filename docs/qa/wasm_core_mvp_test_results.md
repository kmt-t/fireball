# WebAssembly MVP適合テスト結果

<!-- traceability: {ROMParsing} {LightweightVerifier} {ThreadedInterpreter} -->

## RPN 特化形入替・式連結・テーブル共有・全 136 数値命令 JIT 検証（2026-12-26）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} {RPN_ExpressionEvaluation} {MultiModule_Support} {GOTCHA-LOAD-02} -->

- **Core Spec `970c4116`（67 ファイル実行・非 MVP 30 ファイル除外）**: `interp` / `interp-rpn` / `jit` の 3 実行系すべて `files_ok=50 files_fail=5 wast2json_err=12 pass=17,306 fail=30 skip=1,223` で回帰なし。`jit` は `JIT compilations: 105, actions: 245/15911 (1.5%), traceHits: 111858`（短い単一ブロック関数は候補外のため、全 136 数値命令は [`core_spec_diff.test.ts`](experiments/tssim/tests/core_spec_diff.test.ts) のループテストで JIT 通過とネイティブ Wasm 一致を別途確認）。
- **`wg-1.0` `imports.wast` / `linking.wast`**: ランナーの `register` 拡張（`func`/`global`/`table`、`spectest.global_{i64,f32,f64}`、`spectest.table`）および `resolveTable` / 共有 `WasmTable` / `importedFuncs` 引き継ぎを実装し、3 実行系すべてで `imports.wast` は `pass=69 fail=0 skip=80`、`linking.wast` は `pass=90 fail=3 skip=25`（残 3 件は対象外の可変グローバル import `L50` と、ランナー未対応の `assert_trap(module)` 2 件 `L387, L388`）。`core_spec.json` の `maxModules` は 16 に引き上げ、`default.json` は仕様値 4 のまま維持。

## TypeScript 参照実装（`tssim`）の Core Spec 再検証（2026-12-25）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} {MemoryBoundaryCheck} {UnifiedAccessModel} -->

旧ランナーでは `core_spec.json` の設定が実行モードを上書きし、`jit` 指定でも JIT が起動しなかった。修正後は起動したエンジンを照合し、`jit` 指定でゲスト呼び出し中のコンパイルが全体で 0 回なら検査を失敗とする。

Node.js 24.22.1 と wabt 1.0.36 で、下記の旧記録と同じ Core Spec 入力と設定を使い、`experiments/tssim` から `node scripts/wast_runner.ts --dir <test/core> --engine all --skip-invalid --max-failures 50` を実行した。

| 実行系 | 成功 | 失敗 | スキップ | 変換エラー（ファイル数） | JIT コンパイル回数 |
|---|---:|---:|---:|---:|---:|
| `interp` | 17,306 | 30 | 1,223 | 12 | 対象外 |
| `interp-rpn` | 17,306 | 30 | 1,223 | 12 | 対象外 |
| `jit` | 17,306 | 30 | 1,223 | 12 | 103 |

各実行系で 67 ファイル中 50 ファイルが成功した。失敗はすべてロード時に発生し、`binary-leb128` 6 件、`binary` 2 件、`call_indirect` 1 件、`data` 6 件、`token` 15 件である。内訳は未対応の Data 形式 19 件、Element 形式 6 件、拡張定数式 4 件、複数テーブル 1 件である。変換できなかった `align.wast` を含む 12 ファイルとスキップした入力は未検証である。JIT の回数はスイート全体の集計で、個別の命令の実行経路を保証しない。

`data.wast` では不変グローバルのインポートで 4 件、提供元のメモリを使う初期化でさらに 6 件（144、149、154、160、166、171 行目）が成功に転じた。TEST-LOAD-16（[`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md)） で提供元への反映と範囲違反時の内容保持も確認した。`memory_grow.wast` では、従来スキップしていたメモリの登録 2 件を実行し、拡張後の再インポート先で 3 ページを確認した。

追加で `jitHotThreshold=1` とした `float_exprs.wast` は 927 件すべて成功し、コンパイルは 31 回だった。単体・結合回帰は `node --test --test-isolation=none tests/*.test.ts` で 82 件すべて成功した。キャッシュ回転については 60 関数を 4 巡し、Node.js のネイティブ WebAssembly と戻り値を比較した。

## TypeScript 参照実装（`tssim`）Core Spec・WAMR 旧実行記録（2026-12-24）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} -->

[`wast_runner.ts`](experiments/tssim/scripts/wast_runner.ts) と [`core_spec.json`](experiments/tssim/config/core_spec.json)（`maxLinearMemoryPages=1024`、`runtimeArenaBytes=131072`）を用い、Node.js `v26.15.1` および `wabt 1.0.36`（`wast2json`）で `interp`（RPN 無効）・`interp-rpn`（Tier 2 `{RPN_ExpressionEvaluation}` 有効）・`jit`（Tier 3 注釈 `rpnPool` 直接コンパイル JIT）の 3 モードを指定した。

- **公式 Core Spec 入力**: revision `970c4116e644e2bf7acb39aab8b733db14ccdf28`（67 ファイル実行、非 MVP 提案 30 ファイル除外）。なお `third_party/wasm-spec/UPSTREAM.md` は別 revision `9b21aa82` を記録しており、下記 12 件の `wast2json_err` は Wasm 3.0 構文に対する `wabt 1.0.36` の非対応に起因する。
- **旧実行結果（2026-12-25 訂正。Core Spec の旧 `jit` 列は `interp-rpn` 相当のため JIT 適合性の根拠から除外する）**:

| スイート | 対象ファイル数 | `interp` | `interp-rpn` | `jit` | 備考・失敗内訳 |
| :--- | ---: | :--- | :--- | :--- | :--- |
| Core Spec `970c4116`（除外 30） | 67 | `ok=50 fail=5 err=12` / `pass=17,294 fail=40 skip=1,225` | 左同 | 左同 | `fail=40` は非 MVP 機能（`binary-leb128`: passive/mode 2、`binary`: mode 5、`call_indirect`: セクション 4 multi-table 末尾バイト、`data`: passive/imported global、`token`: passive data）のみ。`err=12` は Wasm 3.0 構文非対応（`align`, `br_if`, `br_table`, `exports`, `func`, `global`, `imports`, `local_tee`, `memory`, `select`, `unreached-invalid`, `unreached-valid`）。`skip=1,225` は `{LightweightVerifier}` 対象外の `assert_invalid`/`assert_malformed` 等 |
| WAMR `linear-memory-wasm`（2026-12-24 先行記録・旧 `jit-raw`/`jit-rpn`） | 23 | `ok=12 fail=11 err=0` / `pass=12 fail=11 skip=0` | 未再実行 | 未再実行 | `fail=11` はすべて `mem_page_{03,04,11,13..20}.wast`（初期ページ 65,535〜65,537 宣言で V6 上限 1,024 を超過） |
| WAMR `wasm-vm/wasm-apps`（2026-12-24 先行記録・旧 `jit-raw`/`jit-rpn`） | 3 | `ok=3 fail=0 err=0` / `pass=3 fail=0 skip=0` | 未再実行 | 未再実行 | 全件成功 |
| WAMR `regression/ba-issues/issues`（2026-12-24 先行記録・旧 `jit-raw`/`jit-rpn`） | 10 | `ok=8 fail=0 err=2` / `pass=8 fail=0 skip=0` | 未再実行 | 未再実行 | `err=2` は GC 回帰（`issue-315101`, `issue-315102`: `array type not allowed`）。非 GC 8 件は全件成功 |

本記録は TypeScript 参照実装（`experiments/tssim`）の検証証跡であり、Wasm 3.0 全適合・未実行提案機能・本番 C23/C++23 実装や実機 MCU の適合性は主張しない。また単体回帰は `npm --prefix experiments/tssim test` で 63/63 成功（`TEST-RPN-01..09`・`TEST-JITC-62`・入れ子ループ yield / SHM 全幅所有権検査 / JIT vMMIO & OOB trap PC / `CoalescingFreeListPool` / mutability & memop flags / JIT `i64.div_s` & 非飽和 `trunc` trap PC 回帰含む）、`./tools/scripts/lint.sh -g ts`（`lizard -C 15 -L 100` 含む）は 0 警告、Lean 4（`Wasm.lean` `{RPN_ExpressionEvaluation}` `0x00..0x3F` 双模倣・`END_TEE`・`div`/`rem`/`trunc` trap PC 復元・JIT `rpnPool` コンパイル等価証明含む）と 4 領域モデル検査は `./tools/scripts/check-src.sh -g formal` で全件成功である。

## 混在テーブルの間接呼出し修正後（2026-10-12）

<!-- traceability: {Wasm32Only} {ThreadedInterpreter} -->

`left-to-right`は、リンク時に全テーブル要素へ同じシグネチャを要求していたため失敗した。
型照合を実行時の選択先へ移し、未選択の別型関数を許可した。
選択した関数の型不一致はtrapコード8とし、本体とhost callbackの副作用を抑止する。
型の索引が異なっても、引数型列と結果型列が同じなら適合する。
内部の関数索引・所有権の契約はassertで確定し、テーブルはリンク後不変とする。

固定Core Spec revisionとWABT版は下記の実行記録と同じである。
ホストは旧ホスト実行環境、CPython 3.13.15、Clang 21.1.8である。
C++はO3・ThinLTO、assert有効の通常ビルドで検証した。

| 対象 | 実測結果 |
| :--- | :--- |
| Python参照の選択Core Specセット | 37/37ファイル、15,230アサーション成功、skip 0件 |
| Python参照の`left-to-right` | 全95アサーション成功、skip 0件 |
| Nativeの`left-to-right` | 全95アサーション成功、skip 0件 |
| Interpreter・Core Spec・ログ・ABIの関連回帰 | 181 pytest cases成功、失敗0件 |
| 混在テーブル・型不一致・重複型の直接回帰と元の再現 | 18 pytest cases成功 |
| 同じ直接回帰のASan/UBSan実行 | 18 pytest cases成功、メモリ・未定義動作の診断0件 |
| 間接呼出しの形式モデル | 正常系3性質成功、`guards=False`で全3性質を反証 |
| 型・テーブルの概念コード | 適合する選択先、重複型、型不一致、未初期化、範囲外を検証 |

37ファイルの選択セット全体はPython参照で実行した。
Nativeで追加実行した公式WASTは`left-to-right`である。
公式Core Suite全体や、未選択の機能の適合性は主張しない。

## 再現可能な固定Core Spec Suite実行 (2026-10-04)

固定Core Spec試験スイートは、公式WebAssembly Core Spec Testsから固定した37個のMVP互換WASTファイルをFireballインタープリタで実行する。WAST入力はrevision `970c4116e644e2bf7acb39aab8b733db14ccdf28`へ固定し、WABT 1.0.36の`wast2json`で実行前に変換する。

| 項目 | 結果 |
| :--- | :--- |
| Core Spec選択セット | 37/37ファイル |
| 実行した期待値assert | 15,230件 |
| 成功 | 37 pytest cases |
| skip | 0件 |
| 失敗 | 0件 |
| 所要時間 | 2.11秒 |

この選択セットは公式Core Spec Suite全体ではない。未選択の機能、提案機能、埋込みimportを必要とするケース、対応外のテキスト形式ケースについて適合性を主張しない。従来の49ファイル集計は実行版・個別skip理由が記録されていない旧記録であり、上記の再現可能な実行結果とは別に保持する。

同日のWASMバイナリワークロード検証は、SDK/libcゲスト52件、HALゲスト11件、Core Specファイル37件の計3スイートを実行した。3/3スイート成功、失敗0件、所要時間5.46秒である。Core Specの15,230件は内部assert数であり、pytestの37件に加算していない。HALスタブの直接契約・IPC結合試験99件は、別の結合テストsuiteとして実行する。

## 結果概要

| 項目 | 記録 |
| :--- | :--- |
| 対象 | 選定したMVP互換WASTテスト49ファイル |
| 成功 | 16,082件 |
| skip | 358件 |
| 失敗 | 0件 |
| 完全性 | 公式WebAssembly Core Test Suite全体の完走ではない |

skipは未検証として扱う。成功件数には含めない。ファイル別の失敗件数はすべて0件である。

## 分類別集計

| 分類 | ファイル数 | 成功 | skip | 失敗 |
| :--- | ---: | ---: | ---: | ---: |
| 制御・関数 | 11 | 581 | 2 | 0 |
| 整数・スタック | 8 | 1,472 | 100 | 0 |
| 浮動小数点 | 10 | 11,937 | 80 | 0 |
| メモリ・バイト順 | 11 | 949 | 87 | 0 |
| モジュール・形式・名前 | 9 | 1,143 | 89 | 0 |
| **合計** | **49** | **16,082** | **358** | **0** |

## ファイル別結果

| 分類 | WASTファイル | 成功 | skip | 失敗 |
| :--- | :--- | ---: | ---: | ---: |
| 制御・関数 | `br_if.wast` | 117 | 0 | 0 |
| 制御・関数 | `forward.wast` | 4 | 0 | 0 |
| 制御・関数 | `labels.wast` | 28 | 0 | 0 |
| 制御・関数 | `left-to-right.wast` | 95 | 0 | 0 |
| 制御・関数 | `return.wast` | 83 | 0 | 0 |
| 制御・関数 | `stack.wast` | 5 | 0 | 0 |
| 制御・関数 | `start.wast` | 9 | 2 | 0 |
| 制御・関数 | `switch.wast` | 27 | 0 | 0 |
| 制御・関数 | `traps.wast` | 32 | 0 | 0 |
| 制御・関数 | `unreachable.wast` | 63 | 0 | 0 |
| 制御・関数 | `unreached-invalid.wast` | 118 | 0 | 0 |
| 整数・スタック | `const.wast` | 300 | 76 | 0 |
| 整数・スタック | `i32.wast` | 457 | 2 | 0 |
| 整数・スタック | `i64.wast` | 413 | 2 | 0 |
| 整数・スタック | `int_exprs.wast` | 89 | 0 | 0 |
| 整数・スタック | `int_literals.wast` | 30 | 20 | 0 |
| 整数・スタック | `local_get.wast` | 35 | 0 | 0 |
| 整数・スタック | `local_set.wast` | 52 | 0 | 0 |
| 整数・スタック | `local_tee.wast` | 96 | 0 | 0 |
| 浮動小数点 | `f32.wast` | 2,511 | 2 | 0 |
| 浮動小数点 | `f32_bitwise.wast` | 363 | 0 | 0 |
| 浮動小数点 | `f32_cmp.wast` | 2,406 | 0 | 0 |
| 浮動小数点 | `f64.wast` | 2,511 | 2 | 0 |
| 浮動小数点 | `f64_bitwise.wast` | 363 | 0 | 0 |
| 浮動小数点 | `f64_cmp.wast` | 2,406 | 0 | 0 |
| 浮動小数点 | `float_exprs.wast` | 794 | 0 | 0 |
| 浮動小数点 | `float_literals.wast` | 83 | 76 | 0 |
| 浮動小数点 | `float_memory.wast` | 60 | 0 | 0 |
| 浮動小数点 | `float_misc.wast` | 440 | 0 | 0 |
| メモリ・バイト順 | `address.wast` | 255 | 1 | 0 |
| メモリ・バイト順 | `align.wast` | 85 | 46 | 0 |
| メモリ・バイト順 | `data.wast` | 22 | 14 | 0 |
| メモリ・バイト順 | `endianness.wast` | 68 | 0 | 0 |
| メモリ・バイト順 | `load.wast` | 83 | 13 | 0 |
| メモリ・バイト順 | `memory_grow.wast` | 91 | 0 | 0 |
| メモリ・バイト順 | `memory_size.wast` | 38 | 0 | 0 |
| メモリ・バイト順 | `memory_redundancy.wast` | 4 | 0 | 0 |
| メモリ・バイト順 | `memory_trap.wast` | 180 | 0 | 0 |
| メモリ・バイト順 | `memory.wast` | 63 | 6 | 0 |
| メモリ・バイト順 | `store.wast` | 60 | 7 | 0 |
| モジュール・形式・名前 | `comments.wast` | 0 | 0 | 0 |
| モジュール・形式・名前 | `custom.wast` | 8 | 0 | 0 |
| モジュール・形式・名前 | `imports.wast` | 38 | 87 | 0 |
| モジュール・形式・名前 | `names.wast` | 482 | 0 | 0 |
| モジュール・形式・名前 | `nop.wast` | 87 | 0 | 0 |
| モジュール・形式・名前 | `token.wast` | 0 | 2 | 0 |
| モジュール・形式・名前 | `utf8-custom-section-id.wast` | 176 | 0 | 0 |
| モジュール・形式・名前 | `utf8-import-field.wast` | 176 | 0 | 0 |
| モジュール・形式・名前 | `utf8-import-module.wast` | 176 | 0 | 0 |

## この集計の制約

- 実行日、正確な実行コマンド、テストスイートのコミット、ランナーの版は元の集計に含まれていない。再現可能な実行記録ではない。
- skipのファイル別件数は記録されているが、各skipの個別理由は記録されていない。集計時の主な理由として、未対応のassertion種別、未対応の呼び出し形式、変換できないテキスト形式テストが挙げられている。
- `comments.wast` の成功・skipがともに0件であり、このファイルの振る舞いを検証した根拠はない。
- MVP互換として選定した範囲のみを集計した。公式Core Test Suite全体や、MVP以降の機能の適合性を示す結果ではない。

次回の実行では、テストスイートとランナーの版、実行日、正確なコマンド、環境、skip理由を保存し、再現可能な品質証跡にする。
