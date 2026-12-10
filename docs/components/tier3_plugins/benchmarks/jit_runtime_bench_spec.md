# JIT コンパイラ & ランタイム ベンチマーク仕様書 (JIT Runtime Benchmark Specification)
<!-- evidence:
     formal: ../formal/jit_trace_execution_model.py
-->

## 1. 目的と対象範囲
<!-- traceability: {JIT_AssemblyStencilCodegen} {META_AccessDictionary} {META_BinarySearch} {ThreadedInterpreter} -->

正本: [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md), [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)
参考実装: [`bench_jit.py`](experiments/pysim/benchmarks/jit/bench_jit.py)

trace構成と実行性能、ホットスポット状態判定、BasicBlock参照、Runtime API呼出し、およびInterpreterとJITの結果一致を測定する。

## 2. ベンチマーク測定項目一覧
<!-- traceability: {META_BinarySearch} {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

| ベンチマーク ID | 測定対象 | 計測単位 | 合格基準 | 紐付け |
| :--- | :--- | :--- | :--- | :--- |
| **BENCHMARK-JIT-01** | assembly stencilからのnative trace構成 | traces/sec, µs/trace, bytes | 適格traceのサイズとコンパイル遅延を記録する | {JIT_AssemblyStencilCodegen} |
| **BENCHMARK-JIT-02** | trace長別コンパイル時間 | ns/WASM opcode, µs/trace | trace長とコンパイル時間の関係を記録する。固定patch時間は仮定しない | |
| **BENCHMARK-JIT-03** | ホットスポット状態判定とtrace検索 | ns/check, M ops/sec, ns/lookup | カード判定とtrace検索の遅延を記録する | `jit_runtime.md` |
| **BENCHMARK-JIT-04** | 製品経路のBasicBlock参照とtrace検索 | ns/lookup, M ops/sec | Loader metadataに基づくBasicBlock参照を測定する | `jit_runtime.md` |
| **BENCHMARK-JIT-05** | 同一WASM入力のInterpreter/JIT実行性能 | ms/call, host cycles/WASM instruction | 3実行経路の結果が一致し、実行時間を個別に記録する | `{ThreadedInterpreter}`, `jit_compiler.md`, `jit_runtime.md` |
| **BENCHMARK-JIT-06** | 共通コード領域のRuntime API table呼出し | ns/API call, M calls/sec, side effect count | opcode対応API tableから呼び出し、正常継続時に後続JIT operationへ進む | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), {JIT_RuntimeAPI}, {PositionIndependentCode} |

## 3. 形式検証・計測契約との対応

### 3.1 検証対象の主張とモデル
計測用トレース計数の正当性は [`jit_trace_execution_model.py`](docs/components/tier3_plugins/formal/jit_trace_execution_model.py) で検証する。

- **連結先実行の漏れ防止（`missed_chain`）**: 連結された直線トレース実行時に後続トレース側の実行計数が欠落しないこと。
- **非実行操作の計数禁止（`non_execution_counted`）**: 参照・昇格・スナップショット・フォールバック操作で実行回数を増やさないこと。
- **飽和計数と退役記録の保存（`wrapped`, `lost_record`）**: 実行回数カウンタが桁溢れで折り返さず、トレース退役時に累積実行回数を失わず記録すること。

通常モデルで全 4 性質の CTL 成立を確認し、`guards=False` 変異（後続未計上、桁溢れ折り返し、参照時の誤計上、退役時の 0 報告）で全性質が反証されることを検証する。
