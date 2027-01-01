# JIT コンパイラ & ランタイム ベンチマーク仕様書 (JIT Runtime Benchmark Specification)

## 1. 目的と対象範囲
<!-- traceability: {JIT_AssemblyStencilCodegen} {META_AccessDictionary} {META_BinarySearch} {ThreadedInterpreter} -->

正本: [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md), [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)
参考実装: [`wasm_insn_bench.ts`](experiments/tssim/benchmarks/wasm_insn_bench.ts)（決定論的な静的・動的 wasm32 命令数と `body_b` / `mod_b`・`api_ops` / `api_calls` を計測。下表の `ns`・`cycles` 計測は Cortex-M33 本番実装後に実施する）

trace構成と実行性能、ホットスポット状態判定、BasicBlock参照、Runtime API呼出し、およびInterpreterとJITの結果一致を測定する。

## 2. ベンチマーク測定項目一覧
<!-- traceability: {META_BinarySearch} {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

BENCHMARK-JIT-01..BENCHMARK-JIT-02 の生成時間と BENCHMARK-JIT-03..BENCHMARK-JIT-04 の判定・検索時間を分ける。BENCHMARK-JIT-05 の実行時間を比較するときは BENCHMARK-JIT-06 の共通コード領域での API 呼出し時間を別記する。

| ベンチマーク ID | 測定対象 | 計測単位 | 合格基準 | 紐付け |
| :--- | :--- | :--- | :--- | :--- |
| **BENCHMARK-JIT-01** | assembly stencilからのnative trace構成 | traces/sec, µs/trace, bytes | 適格traceのサイズとコンパイル遅延を記録する | {JIT_AssemblyStencilCodegen} |
| **BENCHMARK-JIT-02** | trace長別コンパイル時間 | ns/WASM opcode, µs/trace | trace長とコンパイル時間の関係を記録する。固定patch時間は仮定しない | |
| **BENCHMARK-JIT-03** | ホットスポット状態判定とtrace検索 | ns/check, M ops/sec, ns/lookup | 基本ブロックの参照値判定とtrace検索の遅延を記録する | `jit_runtime.md` |
| **BENCHMARK-JIT-04** | 製品経路のBasicBlock参照とtrace検索 | ns/lookup, M ops/sec | Loader metadataに基づくBasicBlock参照を測定する | `jit_runtime.md` |
| **BENCHMARK-JIT-05** | 同一WASM入力のInterpreter/JIT実行性能 | ms/call, host cycles/WASM instruction | 3実行経路の結果が一致し、実行時間を個別に記録する | `{ThreadedInterpreter}`, `jit_compiler.md`, `jit_runtime.md` |
| **BENCHMARK-JIT-06** | 共通コード領域のRuntime API table呼出し | ns/API call, M calls/sec, side effect count | opcode対応API tableから呼び出し、正常継続時に後続JIT operationへ進む | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), {JIT_RuntimeAPI}, {PositionIndependentCode} |

## 3. 計測契約との対応

### 3.1 検証対象の主張と不変条件
計測用トレース計数の正当性は [`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md) および QA ハーネスの直接テストで検証する。

TS 参照実装の集計単位は JIT プラグインの生存期間とする。通常版・計測版ともに、ハンドラからトレースに入るたびに `handlerEntries` を 1 増やす。直接連結先への進入とトレース内のループ反復は含めない。再開後にハンドラを経由して再進入した場合は新たに数える。

命令計数を有効にすると `stats.measurement` は全項目 0 で始まる。昇格不成立などで JIT を実行しなければ 0 を保つ。全実行を計測できた場合に限り、直接連結の回数 `chainHits`、全進入回数 `traceHits = handlerEntries + chainHits`、動的命令数 `dynamicInstructionsTotal` をまとめて報告する。`yield` やトラップで抜ける経路も進入時点から集計する。

計数無効時、および通常版だけが収まったトレースに一度でも進入した場合は `measurement = null` とする。退役・再ロード後も部分和は公開しない。ベンチマークは該当する `jit_dyn`、`trace_hits`、`chain_hits` を `N/A` と表示する。実行結果、コンパイル成否、静的指標、API 呼出し回数、ハンドラ進入回数、別途通常版で測る実行時間は引き続き報告する。

`TraceHits.coverage` は [jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md) の同期進入を前提に、ハンドラ進入の計測可否から直接連結先を含む完全性を導く。`TraceHits.report_exact` は各経路の命令数を入力として集計値と完全性の同値を、`TraceHits.missing_stays_missing` は欠測の持続を示す。

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| 直接連結とハンドラ進入の関係（`missed_chain` 防止） | [TraceHits.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/TraceHits.lean): `run_exact`, `entries_exact`, `unlinked_successor` | `TEST-JITR-138`, `TEST-INTP-101`, `jit_wasm32.test.ts`（直接連結後続の計数漏れ防止） |
| 計測版の完全性と欠測時の非公開 | [TraceHits.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/TraceHits.lean): `coverage`, `aggregate`, `report_exact`, `missing_stays_missing` | `TEST-JITR-158`（通常版混在・退役後再進入時の `measurement = null`）、非実行操作（参照・昇格・検索）による非加算確認 |
| トレース生存期間の集計（非折り返し・退役保持） | —（プラグイン生存期間単位の単調集計とし、トレース個別飽和カウンタは設けない） | 退役を跨いだ通算維持は `TEST-JITR-158` 等で確認、ARMv8-M 実機サイクル計測はターゲット実装後に実施 |
