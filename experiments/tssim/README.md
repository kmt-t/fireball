# `experiments/tssim` — TypeScript 参照実装・wasm32 JIT 実験基盤

Fireball ハイパーバイザ（最小目標: Arm Cortex-M33 / RAM 32KB・静的合計 21KB 以内 / ROM 96KB、[requirement_list.md](../../docs/requires/requirement_list.md)）向けの **設計・アルゴリズム検証機**。

## 作成する目的

旧 `experiments/pysim` の失敗（Python 選択・C++ との二重検証・RV32/x64 固有事情の混入）を踏まえ、本番 C23/C++23 実装の前に次を軽量・型安全に検証する。

1. **本番へ移植可能なアルゴリズム・データ構造・責務境界を先に動かして検証する**
   - `Map`/`Set`・`any` を排除し、固定長配列・`TypedArray`・`BitSet`・連続 untagged 32bit ワード `ExecutionContext`・`FB_CONF_*` 21KB/32KB 予算の下で成立させる。
2. **RV32 や x64 のエミュレータを作らず、wasm32 を仮想機械語にして JIT コード品質を定量評価する**
   - `raw`（素通しステンシル）と `rpn`（1-pass RPN 遅延最適化）の **静的・動的 wasm32 命令数** および **純粋なトレース本体バイト数（`body_b`）** を比較する。
3. **「大きく作って小さくする」前段実験として、不要な複雑さと仕様矛盾を早期に検出する**
   - TypeScript 単体で完結させ、C++ との二重検証を行わない。

## 検証する内容

| 層 / 領域 | 検証内容 | 主なファイル |
| :--- | :--- | :--- |
| **Tier 1 Core** | 固定容量コンテナ（`BumpArena` / `RingBuffer` / `BitSet`）、協調スケジューラ（COOS）、割込み FIFO、`FB_CONF_*` 21KB/32KB 予算 | `src/tier1_core/` |
| **Tier 1 Interface** | IPC ルータ（RBAC・preflight・所有権移譲）、サービス障害隔離・自己再起動 | `src/tier1_interface/` |
| **Tier 2 Runtime** | ゼロコピー Loader（`localOffsets`・静的 `BranchEdge`）、256 スロットスレッドインタープリタ（制御スタックなし）、vMMIO 境界検査、`0xFC` 飽和変換・`memory.copy`/`fill`、協調 yield（閾値 64） | `src/tier2_runtime/` |
| **Tier 3 Plugins** | ステンシルカタログ + 固定容量 `TraceBuilder` + 1-pass RPN 最適化、共通コード領域（`return_call_indirect` 分岐なし tail-call / `EXIT_SLOT`）、10 スロット Runtime API（テーブル添字参照・`bool` 継続/abort 時のみローカル同期）、3 面バンクキャッシュ（Active/Warm/Oldest・Oldest execute-only・LIFO・aging・逆引きアンリンク）、デバッガ RSP | `src/tier3_plugins/` |
| **Tier 3 Platform** | WASI Preview 1、HAL stdio、libfireball 接続シナリオ | `src/tier3_platform/` |
| **アーキテクチャ制約** | Tier 依存方向、`any` ゼロ、`Map`/`Set` ゼロ、21KB/32KB メモリ予算 | `tests/architecture.test.ts` |
| **JIT 品質ベンチマーク** | 既定 `FB_CONF_INTERPRETER_YIELD_THRESHOLD = 64` での `raw` vs `rpn` 比較（`*_static` / `*_dynamic` / `*_body_b` / `*_mod_b` / `api_ops` / `api_calls`） | `benchmarks/wasm_insn_bench.ts` |

## 検証しない内容（対象外）

- **製品適合の証明**: 本参照実装のテスト合格は、本番 C23/C++23 コードや実機適合の証明ではない（[document_structure.md](../../docs/architecture/document_structure.md)）。
- **実機 MCU の物理値**: Arm Cortex-M33（STM32C562）のサイクル数・Flash/SRAM 実使用量・レジスタ割当・MPU/W^X 保護・I-Cache 同期は対象外（TBD）。
- **wasm32 モジュール外皮のコスト**: ベンチマークの `mod_b` や JS 往復トランポリンは Node.js wasm32 MVP 制約（単一メモリ・`Table.set` 制約）由来のハーネス都合であり、移植可能なトレース本体指標 `body_b` と区別して読む。
- **現時点の未実装範囲**: Core Spec `.wast` 外部ファイルパーサ（主要命令の差分適合は `tests/core_spec_diff.test.ts` で Node.js `WebAssembly.Instance` と 3 実行系比較済み）。非ループ基本ブロック（`entryStackWords === 0`）・2 出口 `if`/`br_if` ネイティブチェイン・0 スタック終端 `call`/`call_indirect`/`return` ハンドオフは実装済み（引数付き終端 `call` スピルや `entryStackWords > 0` ブロックは Interpreter へ fail-closed）。

## 実行コマンド

Node.js 24+（`fnm` 等で有効化）で実行する。

```bash
npm --prefix experiments/tssim run typecheck
npm --prefix experiments/tssim test
npm --prefix experiments/tssim run bench
```

## ディレクトリ構成

```text
experiments/tssim/
├── src/
│   ├── composition/       # 依存注入・実行モード束縛（debug/fast・plain/instrumented）
│   ├── tier1_core/        # config / containers / coos / printk / types
│   ├── tier1_interface/   # ipc / memory / service
│   ├── tier2_runtime/     # execution_context / interpreter / vmmio / vsoc / wasm/
│   ├── tier3_plugins/     # jit/ (jit_cache, jit_compiler, jit_runtime, wasm32_emitter), debugger, profiler
│   └── tier3_platform/    # wasi_preview1 / hal_stdio / libfireball / debugger_stream
├── tests/                 # 単体・シナリオ・アーキテクチャ制約テスト
└── benchmarks/            # wasm32 命令数・バイト数比較ベンチマーク
```
