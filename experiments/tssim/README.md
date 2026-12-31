# `experiments/tssim` — TypeScript 参照実装・wasm32 JIT 実験基盤

Fireball ハイパーバイザ（最小目標: Arm Cortex-M33 / RAM 32KB・静的合計 21KB 以内 / ROM 96KB、[requirement_list.md](../../docs/requires/requirement_list.md)）向けの **設計・アルゴリズム検証機**。

## 作成する目的

本番 C23/C++23 実装の前に次を軽量・型安全に検証する。

1. **本番へ移植可能なアルゴリズム・データ構造・責務境界を先に動かして検証する**
   - `Map`/`Set`・`any`・仕様違反の全件線形検索を排除し、`BitView<1|2|4>`・`FlatMap`/`FlatSet`（`narrow`/`slice`）・`RadixBinaryTreeView`・2 段折りたたみ XOR vMMIO TLB・連続 untagged 32bit ワード `ExecutionContext`・`FB_CONF_*` 21KB/32KB 予算の下で成立させる。
2. **RV32 や x64 のエミュレータを作らず、wasm32 を仮想機械語にして JIT コード品質を定量評価する**
   - Tier 2 の `{RPN_ExpressionEvaluation}`（注釈プールでのディスパッチ削減・スタック往復排除）と、Tier 3 の純粋ステンシル JIT（**静的・動的 wasm32 命令数** および **純粋なトレース本体バイト数 `body_b`**）を分離して評価する。
3. **「大きく作って小さくする」前段実験として、不要な複雑さと仕様矛盾を早期に検出する**
   - TypeScript 単体で完結させ、C++ との二重検証を行わない。

## 検証する内容

| 層 / 領域 | 検証内容 | 主なファイル |
| :--- | :--- | :--- |
| **Tier 1 Core** | `BumpArena`（`save`/`restore` ロールバック）・`RingBuffer`・`BitView<1\|2\|4>`・`ReadOnly/Mutable FlatMap/FlatSet`（`narrow`/`slice` 単調縮小・二分検索）・`ReadOnlyRadixBinaryTreeView`（`find`/`findMatching`/`findInterval`）・`fnv1a32Bytes`、COOS 協調スケジューラ、割込み FIFO、`FB_CONF_*` 21KB/32KB 予算 | `src/tier1_core/` |
| **Tier 1 Interface** | IPC ルータ（FNV-1a `MutableFlatMapStorage`、RBAC・preflight・所有権移譲）、サービス障害隔離・自己再起動 | `src/tier1_interface/` |
| **Tier 2 Runtime** | ゼロコピー Loader（ROM 名の直接比較・ファイル位置と Export の二分探索・Import の宣言順検索・Element/Data 2 パス逐次適用・2 パス `BumpArena` 容量確保/ロールバック・`localOffsets`・マルチバリュー `s33` ブロック型・厳格 LEB128/セクション検証）、**8bit 注釈プール & RPN 式プログラム（8bit 符号 `0x00..0xFF`（予約 `0x45`、終端と継続形 34 組）・保留被演算子 `L`/`I`/`T`・符号 `0x46..0x57` の局所積和（`floatMode` は `strict` が既定、`fast` で単一丸め、`disabled` で浮動小数点を拒否）・18 種特化形・`END`/`END_STACK`/`STACK_TAIL`/`END_TEE`・`div`/`rem` 命令距離復元）**、256 スロットスレッドインタープリタ（MVP 全数値/変換/sign-ext 命令・生ビット IEEE-754 NaN 保存・任意幅 `resultWords`）、vMMIO（2 段折りたたみ XOR 32 枠 TLB・64 枠 PTE FlatMap・FC=14 ビット並列連続ビットマップアロケータ・TLB ヒット時無条件権限検査・vDMA 連携）、`observability`、`virq`、`0xFC` 飽和変換・`memory.copy`/`fill`、協調 yield（閾値 64） | `src/tier2_runtime/` |
| **Tier 3 Plugins** | 純粋ステンシルカタログ + 固定容量 `TraceBuilder`（混合型引数スピル・`br_table` 終端 CPS・`entryStackWords > 0` プレフィックス保持。RPN は注釈プールから直接ステンシルへ変換する）、共通コード領域（`return_call_indirect` 分岐なし tail-call / `EXIT_SLOT`・`i32` スピルグローバル）、15 スロット Runtime API（FAST 積和を含む）、3 面バンクキャッシュ、ホスト集計分離型 `guest_profiler`、デバッガ RSP | `src/tier3_plugins/` |
| **Tier 3 Platform** | WASI Preview 1、HAL stdio（`MutableFlatMapStorage`）、libfireball 接続シナリオ | `src/tier3_platform/` |
| **アーキテクチャ制約** | Tier 依存方向、`any` ゼロ、`Map`/`Set` ゼロ、21KB/32KB メモリ予算 | `tests/architecture.test.ts` |
| **Core Spec 機械検査** | Node.js native 3 実行系差分テスト（`tests/core_spec_diff.test.ts`）および `wabt` `wast2json` 駆動の公式 `.wast` ランナー（`scripts/wast_runner.ts`） | `tests/core_spec_diff.test.ts`, `scripts/wast_runner.ts` |
| **性能ベンチマーク** | `interp`、`interp-rpn`、`jit` と WAMR wasm32 の classic / fast を比較する。注釈の容量は `ann_b`、JIT の静的・動的指標は `jit_static`、`jit_dyn`、API 呼出し回数は `api_calls`。ハンドラ進入数は `handler_entries`。計測が欠けた場合は `jit_dyn`、`trace_hits`、`chain_hits` を N/A と表示する | `benchmarks/wasm_insn_bench.ts` |

## 検証しない内容（対象外）

- **製品適合の証明**: 本参照実装のテスト合格は、本番 C23/C++23 コードや実機適合の証明ではない（[document_structure.md](../../docs/architecture/document_structure.md)）。
- **実機 MCU の物理値**: Arm Cortex-M33（STM32C562）のサイクル数・Flash/SRAM 実使用量・レジスタ割当・MPU/W^X 保護・I-Cache 同期は対象外（TBD）。
- **wasm32 モジュール外皮のコスト**: ベンチマークの `jit_mod_b` や JS 往復トランポリンは Node.js wasm32 MVP 制約（単一メモリ・`Table.set` 制約）由来のハーネス都合であり、移植可能なトレース本体指標 `jit_body_b` と区別して読む。
- **現時点の未実装・除外範囲**: 型不一致検証（`assert_invalid`）は `{LightweightVerifier}` の対象外。`entryStackWords > 0` で入口以前の値を消費する（相対スタック深さ `< 0`）基本ブロックは Interpreter へ委譲する。ベンチマークは `bun build --compile`（AOT）＋ `FIREBALL_CONFIG` 指定で実行する。

## 実行コマンド

Node.js 24+（`fnm` 等で有効化）で実行する。`wast_runner.ts` は `wabt` (`wast2json`) を利用する。 ルートでサブモジュールと型検査の依存を準備する。ベンチのみ Clang、wasm-ld、Bun と `wamr_classic.wasm`、`wamr_fast.wasm` が必要。既存の2ファイルを使う場合は格納先を `WAMR_WASM_DIR` で指定できる。

```bash
git submodule update --init --recursive
npm ci --prefix tools/spec-integrator
npm --prefix experiments/tssim run typecheck
npm --prefix experiments/tssim test
bash experiments/tssim/benchmarks/wamr_wasm/build.sh
bun build --compile experiments/tssim/benchmarks/wasm_insn_bench.ts --outfile /tmp/wasm_insn_bench
for profile in minimal standard pc_max; do
  FIREBALL_CONFIG="$PWD/experiments/tssim/config/$profile.json" /tmp/wasm_insn_bench
done
node experiments/tssim/scripts/wast_runner.ts --dir <wast-dir> --engine interp --skip-invalid
```

## ディレクトリ構成

```text
experiments/tssim/
├── src/
│   ├── composition/       # 依存注入・実行モード束縛（debug/fast・plain/instrumented）
│   ├── tier1_core/        # config / containers / coos / printk / types
│   ├── tier1_interface/   # ipc / memory / service
│   ├── tier2_runtime/     # execution_context / interpreter / numeric_ops / vmmio / vsoc / wasm/
│   ├── tier3_plugins/     # jit/ (jit_cache, jit_compiler, jit_runtime, wasm32_emitter), debugger, profiler
│   └── tier3_platform/    # wasi_preview1 / hal_stdio / libfireball / debugger_stream
├── scripts/               # wast_runner.ts（wast2json 公式 Core Spec ランナー）
├── tests/                 # 単体・コンテナ/TLB/ROM索引・Core Spec 差分・シナリオ・アーキテクチャ制約テスト
└── benchmarks/            # wasm32 命令数・バイト数比較ベンチマーク
```

<a id="rom-probe"></a>
## Cortex-M33 の ROM 見積もり

リポジトリ直下で `node experiments/tssim/benchmarks/rom_budget.ts` を実行する。Arm 対応の Clang と `llvm-size` を PATH に置く。[RomBudget.lean](../lean4/Fireball/RomBudget.lean) の標本は Clang 23.1.0、Thumb、`-Oz` で採取した。コンパイラや実装を変更したら、関数別の出力と Lean の予約値を照合する。

- [命令表](src/tier2_runtime/wasm/opcodes.ts)の符号拡張5命令を含む構成を使う。主 opcode、RPN、直接索引の副 opcode 表は各1本。属性、即値形式、数値スタック効果の各表を1回ずつ計上する。その他の固定表は残余に含める。
- [Interpreter](src/tier2_runtime/interpreter.ts) と [RPN](src/tier2_runtime/wasm/rpn_annotations.ts) の経路を参考に C23 断片を生成し、個別の `.text` を測る。分岐復元・メモリサービスの本体、trap 復元、残りの Loader 検証、融合の認識と符号化、ABI 補助関数、配置パディングは別途計上する。単一の代表命令のサイズを他命令へ一律に掛けない。
- [rpn_expr_loop_500](benchmarks/wasm_insn_bench.ts) の入力1本を常駐させる。融合案は u8 ローカル番号、末尾での累積命令幅、既存表の空き枠利用を仮定する。既存の汎用ハンドラは残す。性能式は同一の内外ディスパッチ単価を置いた場合の目標で、候補の意味保存や製品での達成は未検証。

アロケータの標本は次の部分リンクの `text + data`。未解決の参照先はシステムの残余予算に含める。最終的な ROM 適合は[ロードイメージの会計](../../docs/architecture/resource_budget_estimation.md)に従って製品のリンカマップで判定する。

```bash
work=$(mktemp -d)
clang --target=arm-none-eabi -mcpu=cortex-m33 -mthumb -std=c23 -Oz -ffunction-sections -fdata-sections \
  -DMSPACES=1 -DONLY_MSPACES=1 -DHAVE_MMAP=0 -DHAVE_MORECORE=0 -DUSE_LOCKS=0 \
  -c src/allocator/malloc.c -o "$work/malloc.o"
ld.lld -r --gc-sections -u create_mspace_with_base -u mspace_malloc -u mspace_free "$work/malloc.o" -o "$work/used.o"
llvm-size "$work/used.o"
llvm-nm -u "$work/used.o"
```

### VM ごとのタスクヒープ

`taskHeapSizes` に `maxGuestVms` 件の使用可能バイト数を並べる。旧設定の `maxTaskHeaps` と `taskHeapBytes` は不要。各区間は 8 バイト境界に整列し、`memoryPoolSize` から全配置幅と `shmPoolBytes` を引いた残りを汎用プールに使う。`createSystem` は一つの vSoC を持ち、`instanceId` が VM スロットを選ぶ。`runGuest` は COOS の実行実体に専用ヒープを貸与してから成功を返す。複数スロットの同時貸与は [scheduler_memory.test.ts](tests/scheduler_memory.test.ts) で同じメモリ管理器に対して検査する。

### ランタイムのデータアリーナ

VM スロットごとに `runtimeArenaBytes` バイトを確保し、配置幅は 8 バイト単位で切り上げる。個数は `maxGuestVms` から決まり、旧設定の `maxRuntimeArenas` は不要。メタデータ、グローバル値、自モジュールで定義した関数テーブルを同じアリーナに予約する。借用テーブルは提供元の予約を使う。追加するモジュールも同じアリーナを使う。無名・同名を含めて成功したロードごとに `maxModules` の 1 枠を消費し、ランタイム破棄まで保持する。この予算はシミュレートする領域を表し、JavaScript オブジェクトの実メモリ消費は含まない。

同じランタイム内で提供モジュールを `moduleName` 付きでロードすると、後続の関数・テーブルのインポートはその登録名とエクスポート名から解決される。`GuestImports.tables` は実体の一致確認に使う。WAST ランナーは register を含むスクリプトのモジュールを同じランタイムで実行し、spectest のテーブルもローカルの提供モジュールとして 1 枠使う。

### ゲストの寿命

`system.vsoc.load` は同一ゲストにモジュールを追加し、成功時に入口を切り替える。旧入口の継続とブレークポイントは失効し、デバッガの接続とリンク用の登録は残る。失敗時は旧入口を再開できる。`recover()` は障害後に同じ実体を復旧する。

管理側の `system.vsoc.reset()` はゲストタスク不在の安全点で旧ランタイムとデバッグセッションを終了してから `guestBoot` を実行する。別のゲストに切り替える場合も、管理側が候補を事前検証し、この終了経路を使う。`guestBoot.load` は終了後に実行するため、そこでの失敗時は停止し、旧ゲストに戻らない。任意の起動コールバックを事前検証する機能はない。

`SYS_HALT` はゲストだけを終了し、ランタイムを破棄する。手動起動でも利用できる。ゲストに未完了の IPC があれば `SYS_HALT` と起動手順のある `SYS_RESET` は `BUSY` を返す。

`system.shutdownServices()` はサービスを停止し、再起動を抑止する。ランタイムとデバッグ接続を含むシステム全体の終了には `system.destroy()` を使う。

管理側からの初回起動と `SYS_RESET` 後の起動には同じ `guestBoot` を使う。例えば `createSystem({ guestBoot: { load: runtime => runtime.load(bytes).ok, entry: "main" } })` は入口タスクまで登録する。`coos.runStep()` などで実行し、再起動後の実体は `system.vsoc` から取得し直す。手動で `load` と `runGuest` を行うだけの構成では起動手順を推測せず、`SYS_RESET` に `NOSYS` を返す。

### モジュールとアドレス変換

`VmmioMappings` は vSoC ごとに 1 組。各 `VmmioSpace` はその共通の写像と Stage 1 の `LinearMemory` を組み合わせる。メモリの定義ごとに独立した実体を生成し、登録済みモジュールの公開メモリは名前でインポートできる。他の vSoC にホスト経由で同じメモリを提供しても、デバイス接続や SHM の写像は引き継がない。

### サービス障害の再現

[サービス設計 §4.1](../../docs/components/tier1_interface/system_service.md) の検査には `tests/service_recovery.test.ts` を使う。`createSystem` のサービス定義で `createStep` は実行実体ごとに新しい関数と要求保持領域を作る。`step` と `createStep` のどちらか一方を必ず指定する。単独の `step` は初回専用で、非空の待ち時間列と組み合わせると全サービスの起動前に構成を拒否する。シミュレータは使用済み関数の再利用を弱参照で検出する。異なる関数が外部の要求保持領域を共有しないことは生成側の責務とする。`policy.restartDelaysMs` は管理側が回収後に消費する待ち時間列で、省略時または空列では局所停止する。`resetAfterMs` を指定すると無障害稼働期間の経過後に列の先頭へ戻る。サービス定義の `bindFaultReporter` が、実体ごとに発行された通知関数を受け取る。監視元は観測時の関数を保持し、配送時にその関数へ理由を渡す。受理時だけ `true` が返る。`SystemHandle.services` には状態の参照だけを公開する。
