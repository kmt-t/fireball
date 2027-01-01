# vSoC コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/vsoc.ts
     wit: docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit
     test: docs/qa/tier2_runtime/runtime_vsoc_test_spec.md
     benchmark: docs/components/tier2_runtime/benchmarks/linear_memory_bench_spec.md
-->

## 1. コンセプト
<!-- traceability: {MemoryIsolation} {META_FaultIsolation} {EnvironmentPointer} {OneRuntimeOneGuest} {Runtime_BumpAllocator} {WasmFCSubset} {vDMA} -->
vSoC (Virtual System-on-Chip) は WASM 実行環境の統合マネージャである。Loader、Interpreter、vMMIO、Debugger を統括して実行制御を行う。JITはInterpreter へ任意接続する実行拡張であり、vSoCの独立した実行器ではない。
各サブコンポーネントを統合する環境としての役割を担う。`execution_context` 内のリニアメモリ情報やグローバル変数テーブル（`vsoc_runtime` 領域）を介して実行環境を提供する。
本システムは **1ランタイム1ゲストの直交分離原則** を採用する。各 vSoC インスタンスは、複数のモジュールを含み得る 1 つのゲストを担当する。
各ランタイムは**自身専用の固定長データバンプアロケータ**を所有する。ロードした全モジュールのシステムコンテナストレージ（RAM/XN）の確保を一元管理する。モジュールはランタイムと同じ期間保持し、個別アンロードは行わない。ランタイム破棄時にアリーナ全体を $O(1)$ で一括リセットし、メモリ断片化を根絶する。
JIT機械語キャッシュ（3-Bank）は、Tier 3のJIT拡張が専用のコード領域に構築する。Tier 2 vSoCは [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) のInterpreter拡張契約に従い、Interpreter構成時に拡張を結線する。Interpreter の JIT ハンドラは記録の枠番号から接続時の表でtraceのheaderを得て、entryを呼び出して実行する。RuntimeはInterpreterをscheduler境界まで進める。JIT拡張はキャッシュ、昇格状態を所有する。ARMv8-Mの物理保護方式、領域配置、同期処理はすべてTBDとする。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {GLOBAL_ComponentHarness} {META_StaticDI} {ConceptHarnessDI} {OneRuntimeOneGuest} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。WASM 仮想実行環境として Loader、Interpreter、vMMIO、Debugger などのサブコンポーネント群を統合する。JITはInterpreterの任意拡張（`ExecutionPlugin` コンセプト）として結線し、vSoCの独立したハーネスメンバーにはしない。統合には上位層が要求する C++ コンセプトで依存を反転・結線する静的ハーネスパターン（`vsoc_harness`、`{ConceptHarnessDI}`）を用いる。
Tier 2 の vSoC は、Loader・Interpreter・Debugger・JIT などの具象型や内部ヘッダに直接依存しない。`vsoc_harness` は各スロットを C++ コンセプトで制約し、コンポジションルート（`RuntimeComposer`）で具象型をコンパイル時に検証して結線する。非所有参照を保持する場合も、実行時の型探索や仮想呼出しは行わず、依存解決による実行時オーバーヘッドは発生しない。
C ABIのコールバック表を境界で使う場合は、静的ハーネス注入とは区別する。間接呼出しの契約とコストは対応するABI仕様へ記述する。
依存性解決の共通方針は [`dependency_resolution.md`](docs/architecture/dependency_resolution.md) に従う。
同一モジュールの複数インスタンス実行は、単一ランタイム内のマルチスレッドでは行わない。独立した別ランタイムを並行起動し、COOS IPC 通信で直交化する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {META_StaticDI} {ConceptHarnessDI} {Runtime_BumpAllocator} {GLOBAL_InterruptWakeup} -->
- **`vsoc_harness`**: 上位層 vSoC が要求する C++ コンセプト（`ModuleLoader`、`ExecutionStrategy`、`LinearMemoryCopyPort`、`Debugger` 制御／フック、`VmmioAccessPort`）を満たす参照・アダプタを集約する静的ハーネス型。JIT は Interpreter 構成へ `ExecutionPlugin` コンセプトとして結線する。
- **`vsoc_context`**: 現在の実行状態、仮想割り込み、専用データバンプアロケータなどの可変なランタイム状態。JIT コードキャッシュおよびその内部状態は Tier 3 `jit_runtime` が所有し、`vsoc_context` は保持しない。
- **`vsoc_config`**: メモリ割り当てやJIT有効化フラグなどの不変な構成情報。

### 3.2 内部ブロック図
<!-- traceability: {META_StaticDI} {ConceptHarnessDI} {Runtime_BumpAllocator} -->
```mermaid
graph TD
    subgraph vSoC_Layer
        Harness["vsoc_harness (Concept-constrained)"]
        Context["vsoc_context"]
        Alloc["bump_allocator (データRAMアリーナ: RW+XN)"]
    end

    subgraph Concept_Bound_Implementations
        Loader["ModuleLoader Concept (wasm_loader)"]
        Interp["ExecutionStrategy Concept (interpreter)"]
        Plugin["ExecutionPlugin Concept (Tier 3 jit_runtime / Debug / void)"]
        BulkCopy["LinearMemoryCopyPort Concept"]
        vDMA["vDMA synchronous transfer"]
        vMMIO["VmmioAccessPort Concept (vmmio_controller)"]
        Debug["Debugger / ExecutionControl Port"]
    end

    Harness -- requires Concept --> Loader
    Harness -- requires Concept --> Interp
    Harness -- requires Concept --> vMMIO
    Harness -- requires Concept --> Debug
    Harness -- operates on --> Context
    Harness -- injects Concept port --> BulkCopy
    Interp -- requires optional Concept --> Plugin
    Interp -- linear memory copy port --> BulkCopy
    BulkCopy -- vMMIO endpoint --> vDMA
    BulkCopy -- both endpoints in linear memory: CPU memmove --> Context
    Context -- owns --> Alloc
    Loader -- allocates containers from --> Alloc
```

### 3.3 主要なクラス・構造体・配列・定数
<!-- traceability: {META_StaticDI} {ConceptHarnessDI} {Runtime_BumpAllocator} -->

#### vSoCハーネス（vsoc_harness）
上位層が要求する C++ コンセプトで各依存スロットを制約する静的ハーネスである（`{ConceptHarnessDI}`）。コンポジションルートが具象型をコンパイル時に結線し、状態を持つ実装への参照を保持する場合は非所有とする。POD として扱い、メンバに末尾アンダースコアは付与しない。

| 項目名 | 機能と役割 | 要求コンセプト／制約 |
| :--- | :--- | :--- |
| WASMローダ | WASM モジュールのロードと解析を担うポート参照。 | `ModuleLoader` コンセプト（既定実装: `WasmLoader`） |
| インタープリタ | WASM バイトコードを逐次実行する実行戦略ポート参照。 | `ExecutionStrategy` コンセプト（既定実装: `NativeInterpreter`） |
| リニアメモリコピーサービス | `memory.copy` の範囲検査と、端点に応じた CPU コピーまたは同期 vDMA 転送を担うポート参照。 | `LinearMemoryCopyPort` コンセプト（既定実装: `LinearMemoryCopyService`） |
| デバッガ | 停止・再開・RSP デバッグ連携を担う任意ポート参照（無効時は `void`）。 | `DebuggerPlugin` / `ExecutionControl` コンセプト（既定実装: `Debugger`） |
| vMMIO | 仮想的なメモリマップド I/O とゲストアドレス検証を担うポート参照。 | `VmmioAccessPort` コンセプト（既定実装: `VmmioController`） |

#### vSoCコンテキスト（vsoc_context）
vSoC全体の可変な実行時状態を保持する構造体。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| 実行状態 | 現在のvSoCの実行状態（[runtime_vsoc_contract.wit](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) の `vsoc-state` および §4.2 の内部状態）。 | `vsoc-state` 列挙型 |
| 割り込みイベント状態 | COOSから受け取った固定5ワードの`interrupt-event`とvIRQ配送状態。 | `interrupt_event` + 固定長状態 |
| WASMモジュール参照 | 現在ロードされているWASMモジュールのインスタンスへのポインタ。 | `WasmModule*` |
| 専用データバンプアロケータ | ランタイム内の全モジュールのシステムコンテナストレージ（RAM/XN）を切り出す専用アロケータ。ランタイム破棄時に一括リセットされる。 | `bump_allocator` インスタンス |

#### vSoCランタイム環境
<!-- traceability: {ContextPointerRegister} {EnvironmentPointer} {MemoryBoundaryCheck} {FastAddressCheck} {ExecutionContext_Layout} -->
vSoCは実行コンテキストとモジュール実行情報を組み合わせてゲスト環境を提供する。`vsoc_runtime` は論理項目の概念名であり、独立した物理構造体や固定オフセットは定義しない。 <!-- definition: {VsocRuntime_Layout} --> {VsocRuntime_Layout} 全体サイズとフィールド配置は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)（`{ExecutionContext_Layout}`）を、物理配置は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)（`{PositionIndependentCode}`）を正本とする。境界では`ctx`、`ip*`、`sp*`、`rel*`を渡し、TOS値を重複して渡さない（`{VsocRuntime_Layout}`）。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| リニアメモリ基点 | リニアメモリ実体の借用ホスト基点（ゲスト論理アドレスとは区別） | 非所有ポインタ | `execution_context` 内（TBD: ARMv8-M） |
| リニアメモリ有効サイズ | 境界検査対象の有効バイト数（[runtime_vsoc_contract.wit](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) の `vsoc-runtime.mem-size`） | `u32`（32bit符号なし） | `execution_context` 内（TBD: ARMv8-M） |
| グローバル値と幅 | WASM `global` の値配列と型幅 | モジュール実行情報への非所有ビュー | `execution_context` へ重複配置しない |

> [!NOTE]
> **制御構造体との分離**: `vsoc_context` はタスク全体のライフサイクル、保留中の`interrupt-event`とvIRQ配送状態、WASM モジュール構造体へのポインタを管理する上位マネージャ層の制御構造体であり、実行ループ外でのタスク切り替えやデバッガ連携時に参照する。

#### vSoC構成（vsoc_config）
<!-- traceability: {META_ConfigurableSystem} -->
vSoCの動作パラメータを定義する。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| コードキャッシュサイズ | 構成値 `FB_CONF_JIT_CACHE_SIZE` で選択し、共通コード領域とActive/Warm/Oldestバンクに分ける。ARMv8-Mの物理容量はTBD。 | `FB_CONF_JIT_CACHE_SIZE` |
| RAM開始アドレス | ゲストから見たRAMの仮想アドレス空間上の開始位置。 | `0x0000_0000` (Bit 31 == 0) |
| Stage 1アドレス窓サイズ | vMMIOのゲストアドレス境界判定に使うサイズ。WASMリニアメモリのページ数とは別の設定である。ARMv8-Mの物理配置と容量はTBDとする。 | `FB_CONF_GUEST_RAM_SIZE` |
| vMMIO基点アドレス | 仮想デバイスレジスタおよび共有メモリ空間の開始位置（2段階ダイレクトデコード）。 | `0x8000_0000` (Bit 31 == 1) |
| パススルー仮想基点アドレス | ゲスト仮想 PASSTHROUGH 領域（FC=15, `0xF000_0000`〜`0xFFFF_FFFF`）の開始アドレス。物理デバイスへの対応付けは対象プラットフォームで定める。ARMv8-Mの物理アドレスと対応付けはTBD。 | `FB_CONF_VSOC_PASSTHROUGH_BASE` |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {ContextPointerRegister} {GLOBAL_InterruptWakeup} {JIT_BackedgeYield} {OneRuntimeOneGuest} {ThreadedInterpreter} {Runtime_BumpAllocator} -->

vSoC コアエンジンの実行委譲、協調イールド、および外部介入制御の基本アルゴリズムを以下に定義する。

| アルゴリズム / 機構 | 契機・条件 | 動作内容 | 目的・安全性不変条件 |
| :--- | :--- | :--- | :--- |
| **Interpreter のブロック進入** | 初回進入とブロック先頭への遷移時 | [interpreter.md](docs/components/tier2_runtime/interpreter.md) の実行ステップに従い、確定済みのブロック参照から次のハンドラへ継続する | JIT 拡張は候補・キャッシュ・枠表を所有する。JIT ハンドラ経由の進入を chain に数えない（`{CPS_3Args}`） |
| **LOOP 後方分岐 yield** | Interpreter または JIT が LOOP 後方辺を取った時 | 実行した側が共通の回数を更新する。しきい値到達時は遷移先を保存して `run_step` から yield を返す | Runtime は結果を System へ伝える。両経路の協調境界は同じ条件で決まる {JIT_BackedgeYield} |
| **trace chain** | 互換な直線後続traceがキャッシュ常駐時 | trace末尾が共通コード領域のchain dispatcherへ進み、dispatcherがheaderのtarget bodyへtail-jumpする | 遷移前にWASM意味論上の共有状態を確定し、LOOP後方辺のyieldしきい値を守る |
| **デバッガとInterpreter拡張の接続排他** | Interpreter構成時 | デバッガ付きInterpreterへのネイティブ実行拡張の接続を`assert`で拒否する | 同一InterpreterでDebuggerとJITを同時に実行しない |
| **1ランタイム1ゲスト・専用アリーナ** | ランタイム生成時および破棄時 | データ用アリーナを `vsoc_context` の `bump_allocator` で管理し、ランタイム破棄時に所有領域を一括返却する（JIT コードキャッシュ領域の取得・解放は JIT 拡張側の責務） | 領域の寿命と所有権をランタイム単位で分離する。ARMv8-Mの物理配置と保護方式はTBD |
| **選択`0xFC`メモリ命令** | `memory.copy` / `memory.fill`実行時 | 全アクセス範囲を先に検査する。copyの両端点がリニアメモリならCPU memmoveで処理する。FC=13/14/15の端点を含む場合はvMMIOの権限・所有権・範囲を検査して内部vDMAへ委譲する。fillはCPUで処理する | 範囲外の部分更新を許さない。vDMAの成功復帰は転送完了とCPU可視性を意味する。リニアメモリ間転送にDMA選択のしきい値を設けない |

- **1ランタイム1ゲストのライフサイクル管理と専用アリーナ (`OneRuntimeOneGuest`)**:
  vSoC インスタンス生成時、メモリマネージャからデータ用領域を取得し、専用の `bump_allocator` を初期化する。WASM ローダは `bump_allocator` を受け取り、モジュール内の記述子配列やシステムコンテナストレージを順次切り出す。
  一方、JIT 有効構成におけるコードキャッシュ領域（`acquire-jit-cache`、[`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md)）の取得・3-Bank 分割・機械語配置・無効化および解放は、[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md) の `ExecutionPlugin` コンセプトを満たす実行拡張が自身のライフサイクル内で直接所有する。ARMv8-Mの物理配置と保護方式（MPU / W^X 等）はTBDである。
  ゲスト実行終了後もロード済みモジュールのメタデータはランタイム内に保持する。ランタイム破棄時は `vsoc_context` がデータ用 `bump_allocator` のアリーナを $O(1)$ で一括リセットして返還し、接続された `ExecutionPlugin`（JIT 有効時）が自身の終了処理で 3-Bank キャッシュの無効化とコードキャッシュ解放を行う。
  個別の `free()` や複雑なデストラクタ走査は一切行わない。これにより動的メモリ断片化や他モジュールからのダングリング参照を原理的に根絶する。
- **CPS 継続と3論理引数契約 (`{CPS_3Args}`)**:
  実行状態 `(ctx, ip*, sp*)` と継続引数 `rel*` の物理呼出し規約、およびtrace入口・chain dispatcherのABI契約は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を正本とする（ARMv8-MはTBD）。C++ Interpreter の JIT ハンドラは記録の枠番号から常駐trace entryを得て呼び出し、常駐traceがない場合はC++ Interpreter handlerを実行する。yield・trap・完了などの境界でRuntimeへstatusを返し、Interpreterが所有するしきい値に達した後はC++側に留まる（命令ごとにRuntimeへ戻らない）。C++ 基本ブロック進入処理から JIT ハンドラへ進む遷移はchainではない。ブロック進入と JIT からの継続は [interpreter.md](docs/components/tier2_runtime/interpreter.md) に従う。Runtime へは実行境界で結果を返す。
#### ランタイム生成と破棄のライフサイクル（責務シーケンス図）
<!-- traceability: {OneRuntimeOneGuest} {Runtime_BumpAllocator} {META_FaultIsolation} -->
COOS Scheduler、vSoC Engine、Platform MemoryManager、WASM Loader、WASM Module 間の生成・ストレージ確保と、$O(1)$ 一括解放手順を示す（JIT 有効時は `jit_runtime` プラグインが独立して `acquire-jit-cache` と 3-Bank 解放を行う）。

```mermaid
sequenceDiagram
    autonumber
    participant Sched as COOS Scheduler
    participant vSoC as vSoC Engine
    participant Mem as MemoryManager
    participant DataAlloc as bump_allocator (Data RAM)
    participant Loader as WASM Loader
    participant Mod as WASM Module

    Note over Sched,Mod: ランタイム生成・モジュールロード手順 ({OneRuntimeOneGuest}, {Runtime_BumpAllocator})
    Sched->>vSoC: initialize(module_binary)
    vSoC->>Mem: allocate_partition(data_partition_id, size)
    Mem-->>vSoC: Return Dedicated Data Arena (RW+XN)
    vSoC->>DataAlloc: Initialize bump_allocator with Data Arena
    vSoC->>Loader: load_module(module_binary, DataAlloc)
    Loader->>DataAlloc: allocate(storage_bytes) for container storages
    DataAlloc-->>Loader: Memory Slices for Trees, Maps, Bitmaps
    Loader->>Mod: Construct Module(injected storages)
    Mod-->>Loader: Module Ready
    Loader-->>vSoC: Return module_view
    vSoC-->>Sched: Runtime Ready

    Note over Sched,Mod: ランタイム破棄手順 ($O(1)$ 一括解放)
    Sched->>vSoC: terminate()
    vSoC->>DataAlloc: reset() / bulk deallocate data arena (O(1))
    vSoC->>Mem: deallocate(data_partition_id)
    vSoC-->>Sched: Teardown Complete (Zero Fragmentation)
```

#### CPS 継続とLOOP後方分岐yield（責務シーケンス図）
<!-- traceability: {CPS_3Args} {JIT_BackedgeYield} {ThreadedInterpreter} -->
COOS Scheduler、System、Runtime（vSoC）、`ExecutionStrategy`（C++ Interpreter handler / JIT trace）間の継続を示す。

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant R as Runtime (vSoC)
    participant I as ExecutionStrategy (Interpreter)
    participant H as Interpreter / JIT ハンドラ

    S->>R: dispatch guest task
    R->>I: run_step(ctx)
    I->>H: 初回進入または再開
    loop 実行境界まで
        H->>H: 命令またはトレースを実行
        opt LOOP 後方辺を取った場合
            H->>H: 遷移先を確定し、共通の回数を更新
        end
        opt しきい値未満かつ継続可能
            H->>H: 次のハンドラへ末尾継続
        end
    end
    H-->>I: 実行境界の状態と理由
    I-->>R: boundary result / yield_requested
    alt yield requested
        R-->>S: return to COOS
    else continue
        R->>I: resume from saved execution state
    end
```

### 4.2 状態遷移図 (SysML SMD: vSoC Engine ライフサイクル)
<!-- traceability: {JIT_BackedgeYield} {ThreadedInterpreter} {IPCRouter} {ServiceSelfReboot} {OneRuntimeOneGuest} {Debug_Integrated} -->

この図はランタイム 1 実体の生存期間を示す。再起動とゲスト置換では管理側が §5.1 の手順で旧実体を終了し、新しい実体を Uninitialized から開始する。 {VSOC_Lifecycle} <!-- definition: {VSOC_Lifecycle} -->

```mermaid
stateDiagram-v2
    [*] --> Uninitialized

    Uninitialized --> Loading: prepare(module) / allocate context

    Loading --> Ready: load_ok() / module linked
    Loading --> Error: initial load or start failed

    Ready --> Executing: run_step()
    Ready --> Idle: stop() / cleanup

    Executing --> Executing: handler or resident trace advances next PC
    Executing --> RuntimeBoundary: taken LOOP backedge count reaches threshold
    Executing --> RuntimeBoundary: blocking IPC import
    RuntimeBoundary --> IpcWait: await suspends
    IpcWait --> RuntimeBoundary: COOS resumes the completed operation
    Executing --> RuntimeBoundary: guest call completes
    Executing --> Debugging: breakpoint_debugger / configured debug boundary
    Executing --> Error: trap / invalid opcode
    RuntimeBoundary --> CoosYield: yield_requested / System returns control to COOS
    RuntimeBoundary --> Executing: continue / resume saved state
    RuntimeBoundary --> Ready: entry returned with no outstanding IPC
    RuntimeBoundary --> Error: entry returned with outstanding IPC
    CoosYield --> Executing: COOS resumes the suspended guest task

    Debugging --> Executing: resume() / continue Interpreter path

    Error --> Loading: prepare(module) [no published guest]
    Error --> Error: run or load [published trap]
    Error --> Ready: recover() [published trap at safe point] / reset context
    Error --> [*]: fatal() / shutdown

    Idle --> [*]: destroyed
```

**vSoC Engine 状態の説明:**

| 状態 | 説明 | 主要アクション |
| :--- | :--- | :--- |
| **Uninitialized** | 初期化前 | - |
| **Loading** | WASM モジュール読み込み・リンク中 | パーサ実行、セクション検証 |
| **Ready** | 実行準備完了 | `Runtime` の開始でC++ディスパッチへ入る |
| **Executing** | C++ Interpreter handlerと常駐JIT traceの実行 | 次PCで実行拡張またはInterpreter handlerをC++内から呼ぶ。取得したLOOP後方辺だけを数え、handlerごとにはRuntime境界へ戻らない |
| **RuntimeBoundary** | IPC import、yieldまたはゲスト呼出完了時のRuntime境界 | statusと共有実行状態をSystemへ返す |
| **IpcWait** | IPC操作の完了を待つゲストタスク | 同期ホスト呼び出し（[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md#43-トラップ状態プロトコル)）の継続を保持する |
| **CoosYield** | SystemがRuntimeのYield要求を受けた状態 | COOSへ制御を返し、割り込みイベントや再スケジュール要求を処理可能にする |
| **Debugging** | デバッガによる停止中 | メモリ検査、変数書き換え。JITキャッシュは管理しない |
| **Error** | エラー発生（復帰可能） | トラップハンドラ実行、状態リセット |
| **Idle** | 停止・待機状態 | スケジューラに制御戻す |

外部公開契約 [runtime_vsoc_contract.wit](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) の 5 値列挙型 `vsoc-state` への射影は、`stopped`（`Uninitialized`・`Loading`・`Ready`・`Idle`）、`running`（`Executing`・`RuntimeBoundary`・`IpcWait`）、`paused`（`CoosYield`）、`breakpoint-hit`（`Debugging`）、`trapped`（`Error`）とする。

**遷移の詳細:**

| 遷移 | トリガー | 条件 | アクション | 次状態 |
| :--- | :--- | :--- | :--- | :--- |
| Loading → Ready | load_ok() | モジュール有効 | リンク完了、コンテキスト初期化 | Ready |
| Ready → Executing | run() | 通常実行を開始 | C++ディスパッチへ状態を渡す | Executing |
| Executing → Executing | handlerまたはtrace終了 | LOOPしきい値未到達、trap・完了なし | C++内で次PCの本体実行を拡張へ委譲する | Executing |
| Executing → RuntimeBoundary | [count >= interpreter.yield_threshold] | 取得LOOP後方辺がInterpreter設定のしきい値に達した | `run_step` が yield statusを返す | RuntimeBoundary |
| Executing → RuntimeBoundary | call_complete() | ゲストタスクの入口関数が戻った | Runtimeが呼出結果をSystemへ渡す | RuntimeBoundary |
| Executing → RuntimeBoundary | IPC import | 待機し得る呼び出し | 次命令の実行状態を保存する | RuntimeBoundary |
| RuntimeBoundary → IpcWait | await_suspend | 操作が未完了 | COOSに制御を渡す | IpcWait |
| IpcWait → RuntimeBoundary | await_resume | 操作が完了し再選択された | 結果を確定し通常の復帰経路へ戻す | RuntimeBoundary |
| RuntimeBoundary → CoosYield | [yield_requested] | Runtimeがyield statusを受け取る | SystemがCOOSへ制御を返す | CoosYield |
| RuntimeBoundary → Executing | [continue] | 継続可能な状態 | 保存した状態から同じ実行経路を再開する | Executing |
| RuntimeBoundary → Ready | [call_complete] | 当該実行主体が関わる未完了 IPC がない | 呼出結果を確定し、タスクを終了する。ランタイムを保持し、次の export 呼出しを許す | Ready |
| RuntimeBoundary → Error | [call_complete] | 当該実行主体が関わる未完了 IPC がある | 正常な戻り値を公開せず、ゲストをトラップする | Error |
| CoosYield → Executing | [task scheduled] | COOSが停止中のゲストタスクを再選択した | 保存済みの継続状態から同じ呼出しを再開する | Executing |
| Executing → Debugging | breakpoint [debugger] | 構成済みdebug境界 | デバッガコマンド待ち | Debugging |
| Debugging → Executing | resume() | 再開要求 | `Interpreter + Debugger` 構成の同じInterpreter経路で保存PCから再開 | Executing |
| (any) → Error | trap() | ページフォルト / 不正オペコード | トラップハンドラ実行 | Error |
| Error → Loading | prepare(module) | 初回ロード失敗で実行実体が未公開 | 新しい候補を検証する | Loading |
| Error → Error | 実行要求・追加ロード | 公開済みの実行実体がトラップ中 | 実行実体と最初の障害原因を保持する | Error |
| Error → Ready | recover() | 公開済みの実行実体がトラップ中かつ安全点にある | 当該ランタイムの実行コンテキストをリセットする | Ready |

**未完了の入口呼出しの保護**

入口の準備から完了まで、実行中、協調 yield、IPC 待ち、単一ステップ後、ブレークポイント停止中のいずれでも、別の入口の準備と呼出しを関数名の解決前に拒否する。同じ関数への再要求も対象とする。拒否はホストに使用中と返し、ゲストをトラップさせず、保存した呼出し列、待機操作、直前の結果を保持する。観測イベントを発行せず、相関 ID を消費しない。タスク経由の新規起動も登録前に検査する。既存の再開、vIRQ 配送、入口モジュールの切替はそれぞれの手順に従う。

入口呼出しごとに実行を識別する。タスクやデバッガが再開できるのは自身が開始または引き受けた呼出しに限る。同じモジュール、関数、PC でも完了後の再呼出しや入口切替後の実行は別の呼出しとする。

タスク登録から初回実行までの間に別の入口呼出しが始まり、まだ完了していない場合は、登録したタスクを入口の実行前に終了する。呼出し元のタスク ID を上書きせず、保留中の割り込みも取り出さない。

[Frame.lean](experiments/lean4/Fireball/Tier2/Interpreter/Frame.lean) の `GuestCall.busy_preserves_resume` は、yield と IPC 待ちについて新規要求を何度挟んでも再開結果と観測履歴を保存することを扱う。実行状態ごとの入口判定と観測先への結線は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の TEST-VSOC-78 で検査する。

公開済みゲストがトラップした場合、vSoC は [interpreter.md](docs/components/tier2_runtime/interpreter.md) が確定した障害情報を保持する。vIRQ で中断した呼出し列にも同じ情報を渡す。`Vsoc.propagated_fault_preserved` はモジュール境界を経た後の保存則を `GuestCall.one_trap` と `Vsoc.trap_preserved` から導く。復旧まで次の制約を課す。

- 入口関数の準備・呼出し、再開、単一ステップは、命令を実行せず元のトラップを返す。追加ロードは解析前に拒否し、モジュールの別名登録も拒否する。
- vIRQ は COOS 所有の FIFO に保留する。COOS からの配送処理はイベントを取り出さず、ゲストのハンドラを起動しない。
- 管理側はタスク枠やヒープを確保する前に新規ゲストタスク登録を拒否する。同じ実体の再利用には明示的な `recover()` を要する。初回と同じ起動手順を使える場合は管理側の `reset` で実体を再生成できる。COOS の稼働と他のタスクの完了は復旧判定に使わない。

トラップが確定すると、割り込みで中断していた入口を含め、その呼出しの識別子は失効する。`recover()` は実体を新しい入口の準備が可能な停止状態に戻す。未完了の入口がない間は、PC が残っていても再開・単一ステップを拒否し、実行状態、直前の結果、観測履歴を保つ。TS 参照実装はホストに `TRAP_UNSUPPORTED` を返し、ゲストの障害としては記録しない。

初回ロードや開始関数の失敗で実行実体が未公開の場合、タスク登録と `recover()` は拒否するが、ロードは再試行できる。

- **中断後の再入保護と回復境界**:
  - **トラップ状態**: 公開済みゲストがトラップした後は、入口準備・呼出し・再開・単一ステップは元のトラップを返し、`recover()` 前に追加ロードや別名登録・新規タスク登録を拒否する（`Execution.lean` `trap_preserved`、`propagated_fault_preserved`）。
  - **復旧後の未公開状態**: トラップ確定で呼出し識別子は失効し、`recover()` は実体を新しい入口の準備待ち（停止）状態へ戻す（再ロードなしで既存モジュールを保持したまま `Execution` トラップだけ解除）。未完了入口がない間の再開・単一ステップは `TRAP_UNSUPPORTED`（[Execution.lean](experiments/lean4/Fireball/Tier2/Vsoc/Execution.lean) の `recovery_revokes_resume` では silent no-op）として状態を変えない。
  - **初回ロード失敗**: 実行実体未公開のため `recover()`・タスク登録は拒否するが、ロードは再試行できる（Lean の `.empty` に対し、TS 参照実装は `state = "trapped"` かつ `executionTrap === null` として保持し、再ロード受理・`start` 失敗時はバンプ領域とテーブルを復元する一方、インポート済みメモリへの事前 Data 書込みは保持する）。
  - 各モデルの定理対応（`Execution.lean`・`Frame.lean`・`GuestRestart.lean`）と詳細範囲は §7.1 に整理する。

**重要な設計ポイント:**

#### ADR-VSOC-01: LOOP後方分岐yield
<!-- traceability: {JIT_BackedgeYield} -->

InterpreterとJITは取得後方辺を共通contextへ記録する。各実行経路はInterpreterが所有するしきい値到達まで処理する。到達時だけRuntimeへstatusを返し、SystemがCOOSへの協調yieldを行う。

### 4.2.1 LOOP後方分岐とJIT chain
<!-- traceability: {JIT_BackedgeYield} -->

制御命令の各実行経路は同じWASM意味論を保つ。JIT生成コードとJIT Runtime APIでも制御命令を処理できる。取得したLOOP後方辺は共通contextで数える。協調yield回数しきい値はInterpreter構成で指定する。

Interpreter設定のしきい値に達するまでは、CPS ハンドラまたは JIT chainが後続の実行を続ける。後方分岐chainでも取得済みLOOP後方辺を数える。しきい値へ達すると、実行経路はyield statusを返す。

制御はRuntimeとSystemを経てCOOSへ戻る。Interpreter単独経路も同じしきい値を使う。

基本ブロック進入処理から JIT ハンドラへ進む遷移はchainではない。chainはtrace末尾から共通コード領域のchain dispatcherへ進む経路を指す。

chain dispatcherはtrace headerのresident target bodyへtail-jumpする。dispatcherはopcode別handlerや分岐条件を持たない。

ARMv8-Mのchain構成、命令列、header、枠表の方式、保護方式、物理配置はすべてTBDである。

この方式は壁時計時間によるプリエンプションを保証しない。しきい値が数えるのは取得したWASM LOOP後方辺であり、割り込みイベントやデバッガ状態を命令ごとにポーリングしない。

**保留イベントの構造:**
```
┌─────────────────────────────────────────┐
│ pending interrupt-event                  │
├─────────────────────────────────────────┤
│ vector_id   | source_id                  │
│ cause_code  | payload0 | payload1        │
└─────────────────────────────────────────┘
```

#### JITキャッシュ管理への委譲

JITキャッシュの状態、検索、バンク回転、昇格、および破棄は `jit_runtime` を正本とする。対象ABIの物理配置は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を参照する。

Interpreter は接続済みネイティブ実行拡張を呼び出す。RuntimeはInterpreterをscheduler境界まで進める。vSoCは境界結果に従ってyieldを行い、キャッシュの内部状態や回転契機を扱わない。ARMv8-Mの物理容量と配置はTBDである。

#### Debugger と JIT の構成排他
<!-- traceability: {Debug_Integrated} -->

デバッグ実行とJIT実行は同一Interpreterへ同時に接続しない。Interpreterは次の条件を `assert` で検査する。

1. デバッガ接続済みInterpreterへネイティブ実行拡張を接続しようとした場合はassertで拒否する。
2. ネイティブ実行拡張を接続済みのInterpreterへDebuggerをattachしようとした場合もassertで拒否する。
3. デバッガのアタッチ・デタッチはJITキャッシュを操作せず、実行器の動的切替も行わない。

#### 形式検証 (pyModelChecking) 検証対象

本節で述べたLOOP後方分岐yieldとキャッシュ一貫性の性質は、検証対象の不変条件表に列挙したプロパティとして形式検証されている。個々のモデルファイルとプロパティ名の対応は、本書の「検証対象の不変条件」の表を正本とする。

### 4.3 内部シーケンス
<!-- traceability: {ThreadedInterpreter} {JIT_BackedgeYield} -->
#### WASM実行およびJIT遷移シーケンス

<!-- traceability: {Interpreter_LazyJITSwitch} -->
```mermaid
sequenceDiagram
    participant N as NativeInterpreter
    participant H as CPS ハンドラ
    participant J as JIT ハンドラ
    participant T as trace 共通入口

    N->>H: 保存済みの継続を起動
    H->>H: 遷移先のブロック先頭で枠番号を取得
    H->>J: 末尾継続
    J->>T: 共有状態を同期して呼出し
    alt 未連結の出口
        T-->>J: true と終端メタデータ
        J->>H: 末尾継続で未実行命令または次のブロックへ
    else yield または trap
        T-->>J: false と記録済みの終了理由
        J-->>N: 状態を保存して復帰
    end
```

#### WASM `memory.copy`の端点別実行
<!-- traceability: {WasmFCSubset} {vDMA} {MemoryBoundaryCheck} -->
ゲストはvDMAの同期転送完了を確認した後に復帰する。
FC=13/14/15はvDMAへの委譲条件であり、非同期のハードウェアDMA転送はHAL／WASI側で扱うため、vDMAはCOOS待機を伴う非同期転送を持たない。

```mermaid
sequenceDiagram
    autonumber
    participant I as Interpreter handler
    participant R as vSoC Runtime
    participant M as Guest linear memory
    participant D as vDMA

    I->>R: memory.copy(dst, src, len)
    R->>R: validate complete endpoint ranges and permissions
    alt invalid endpoint
        R-->>I: WASM memory trap before mutation
    else both endpoints are linear memory
        R->>M: CPU memmove copy
        R-->>I: completed
    else includes vMMIO FC=13/14/15
        R->>D: validate and execute synchronous transfer
        alt transfer failed
            D-->>R: transfer error
            R-->>I: WASM memory trap
        else transfer succeeded
            D-->>R: completed
            R-->>I: completed
        end
    end
    Note over I,R: Guest continues only after successful completion
```

#### マルチモジュール動的リンクシーケンス
<!-- traceability: {MultiModule_Support} -->
複数のWASMモジュール間の依存関係を解決し、関数ポインタを接続する。リンク先は [interpreter.md](docs/components/tier2_runtime/interpreter.md) の呼出し列に入る。モジュールごとに COOS タスクを登録しない。最深の呼び先が返した中断理由に応じて、ゲスト単位で `CoosYield` または `IpcWait` に遷移する。

```mermaid
sequenceDiagram
    participant V as vSoC
    participant L as Wasm Loader
    participant R as Module Registry
    participant M as Target Module

    V->>L: prepare(binary)
    L->>L: parse_import_section()
    loop for each import
        L->>R: resolve_symbol(module_name, func_name)
        R->>M: get_exported_func(func_name)
        M-->>R: func_addr
        R-->>L: func_addr
        L->>L: patch_interp_table(func_addr)
    end
    L-->>V: load_complete
```

## 5. インターフェース定義

### 5.1 公開API
他 Tier へ公開する境界契約は [runtime_vsoc_contract.wit](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit)（`environment`, `execution.dispatch-interrupt-event`, `execution.get-execution-state`, `debug`）およびゲスト側ホストコール契約 [fireball_hostcall_contract.wit](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) を正本とし、本節ではこれらに加えて Runtime 内部 API（`prepare`, `step`, `recover`, `copy_guest_memory`）の動作を定義する。共有回復型 `recovery-strategy-category` の正本は [coos_system_contract.wit](docs/components/tier1_core/wit/coos_system_contract.wit) である。

#### 操作と資源の寿命
<!-- traceability: {OneRuntimeOneGuest} {MultiModule_Support} {ResourceLifecycle} {ServiceSelfReboot} -->

| 操作 | ランタイムと登録表 | デバッグセッション |
| :--- | :--- | :--- |
| 初回ロード・モジュール追加（prepare） | 成功時に 1 件追加して入口を選ぶ。同名でも既存の登録とリンクは保持する | 維持し、入口に依存する設定を更新する |
| 障害復旧（recover） | 同じ実体の実行状態を初期化する | 維持する |
| ゲスト終了（SYS_HALT、WASI_PROC_EXIT） | 全登録を解放し、後続を起動しない | 切断する |
| 再起動（SYS_RESET、管理用 reset） | 旧実体を破棄し、同じ起動構成で新規生成する | 切断し、新実体で改めて接続する |
| ゲスト置換 | 旧実体を破棄し、検証済みの別の起動構成で新規生成する | 再起動と同じ |
| システム終了 | 後続の起動を抑止し、残る実体を破棄する | 接続中なら切断する |

#### 準備（prepare）
<!-- traceability: {GOTCHA-LOAD-02} -->
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定されたWASMバイナリデータを読み込み、実行準備を完了させる。 |
| シグネチャ | `prepare(ctx: vsoc_context, wasm: binary-view) -> result<wasm-module-view, recovery-strategy-category>`（内部 API） |
| 引数 | `ctx`: vsoc_context, `wasm`: バイナリデータとサイズ |
| 期待する結果 | 正常：モジュールがロードされ、内部状態がReadyになる。異常：検証失敗時等のエラー。 |
| 事前条件 | システムが初期化済みであること。 |
| 事後条件 | `ctx->module_view` が構築され、実行可能状態になる。メモリのインポート時はローダが解決したリニアメモリ（[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)）を実行環境に束縛する。各 vSoC は [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) の写像と権限を 1 組保持する。直接呼出しと間接呼出しのいずれも定義元のリニアメモリを使用し、復帰後は呼出し元の束縛を使う。 |
| 不変条件 | 既存の実行コンテキストが破壊されないこと。 |
| エラー時の挙動 | 候補の検証・開始に失敗した場合はエラーを返し、既存の実行実体があれば保持する。初回失敗と公開後のトラップの扱いは §4.2 に従う。 |
| 補足 | ROM上のデータを直接参照するため、RAMへのコピーは発生しない。 |

**同一ゲスト内の入口モジュールの公開（`{GOTCHA-VSOC-01}`）** <!-- definition: {GOTCHA-VSOC-01} -->

検証、メモリの束縛、必要な start の正常終了を確認してから、実行対象と登録完了通知を確定する。途中で失敗した候補は export、step、resume のいずれからも実行できない。初回の失敗では実行対象を持たず、入口切替の失敗では従来の実行状態、メモリの束縛、再開位置を保つ。候補の初期化に旧入口の作業領域やプラグインの接続を流用すると、公開前でも旧入口の実行を破壊し得る。

候補のメタデータとランタイム所有のグローバル値・テーブル実体は同じランタイムの専用アリーナの未使用部分に確保する。ロード開始時の確保位置を保存し、検証、インポート解決、メモリ束縛、start のいずれかで失敗した場合はその位置に戻す。成功した場合は旧モジュール分も保持し、同じ実体の `recover()` では解放しない。この操作で戻せるのはアリーナの確保位置に限る。

実行スタックの貸出しは [interpreter.md](docs/components/tier2_runtime/interpreter.md) の共有規則に従う。旧入口の再開状態がある間は start と vIRQ のどちらも空き部分だけを使用する。入口での容量不足は start の失敗として入口切替を拒否し、vIRQ ではハンドラの実行前に配送を拒否する。入口切替成功後の実行は各配列の先頭から開始する。

借用テーブルへの関数参照の公開は [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の公開条件に従う。入口切替失敗後、提供元の `call_indirect` からも候補を呼び出せない。

候補の start と公開済み実行の観測は Runtime 観測の発行契約（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） に従う。旧実行の呼出しを終了できるのは入口切替の成功が確定してからである。

保留中の vIRQ とハンドラの関数番号も公開済みの入口に属する。入口切替失敗時は両方を維持し、入口切替成功時に旧入口分を破棄する。同じ番号でも新入口の関数へ配送してはならない。入口切替確定時は [os_scheduler.md](docs/components/tier1_core/os_scheduler.md) の振り分け境界を経て、新入口の割り込み受取先を公開する。[Interrupt.lean](experiments/lean4/Fireball/Tier2/Integration/Interrupt.lean) の `Vsoc.replacement_isolates_interrupts` は入口切替前のイベントで新入口のハンドラが起動しないこと、`Vsoc.failed_replacement_preserves_interrupts` は準備失敗時に旧実体と割り込み状態を維持することを示す。

start と import から復帰後、[os_coos.md](docs/components/tier1_core/os_coos.md) の同じ逐次実行区間で候補を確定し、公開時点の FIFO を使う。`Vsoc.publish_after_interrupts` はこの間の割り込み投函を含めて隔離性を示す。

`published_iff_ready` と `failed_start_keeps_guest` は候補の選択を扱う。外部へ渡した書込みや import 先の作用を取り消す保証は含まない。実行状態の保存と登録通知は結合試験で確認する。

#### ゲストの正常終了・再起動・置換
<!-- traceability: {OneRuntimeOneGuest} {ServiceSelfReboot} {ResourceLifecycle} {MultiModule_Support} {Runtime_BumpAllocator} {Debug_Standard_Env} -->

管理側は全体終了要求を受理した時点で、新規ゲストタスクの登録を禁止する。終了処理からの同期再入、協調境界での回収待ち、全サービスの終了後も同じ規則を適用する。既存の実行や終了手順は維持する。サービスの個別停止はゲストの起動可否を変更しない。

TS の [create_system.ts](experiments/tssim/src/composition/create_system.ts) では `shutdownServices()` と `destroy()` が [system_service.md](docs/components/tier1_interface/system_service.md) の全体終了処理に先立って既存の `stopping` を設定する。手動の `runGuest()` と自動起動は登録時の値を参照し、拒否時には TCB 登録、タスクヒープの貸与、入口準備を行わない。既存タスクとの重複は `duplicate_task`、破棄済みの実体は `task_not_found`、それ以外の全体終了による起動拒否は `guest_busy` とする。

ゲスト置換は管理側が起動構成を変更する操作である。受理前に候補のバイナリ、旧登録に依存しないリンク先、入口の型と資源上限を検査する。候補の start やホスト呼出しは行わない。検証不能、資源不足、終了処理中、未完了 IPC がある場合は拒否する。管理用の reset と置換はゲストタスク不在の安全点で受理する。受理前の失敗では旧実体、継続、割り込み、デバッグセッションを維持する。

受理後は [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) の `SYS_HALT`、`WASI_PROC_EXIT`、`SYS_RESET` と同じ終了手順を使う。

1. 旧実行を終了する。ゲストタスクがあれば [system_service.md](docs/components/tier1_interface/system_service.md) の正常終了手順に従い、COOS のタスク終了通知で貸与資源を回収する。実行中のホスト呼出しからランタイムを破棄しない。
2. 管理側は継続を失効させ、未完了フレームの観測を閉じる。実行プラグインの終了処理でデバッグセッションを切断する。全モジュールの登録、スタック、vIRQ、vMMIO 写像、JIT の実行資源と専用アリーナを解放する。終了コードは破棄後も参照できる。ホスト所有のメモリは一律に消去せず、再提供は管理側が決める。終了だけならここで完了する。
3. タスク枠返却後も起動が許可されている場合に限り、同じ VM 枠に新しいランタイムを生成する。再起動は初回と同じ起動構成、置換は検証した構成でロード、リンク、初期化、入口タスク登録を行う。動的ロード履歴、処理中の要求、旧実体の継続は引き継がない。システム終了が優先された場合や start などが失敗した場合は候補を回収し、停止状態にする。旧実体を復活させない。

Integration の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean)・Vsoc の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Vsoc/GuestRestart.lean) の `GuestRestart.halt_iff` は認証済みの末端ゲストの正常終了条件を導く。`halt_local` はこの条件を [system_service.md](docs/components/tier1_interface/system_service.md) の `retire_local` に接続する。`proc_exit_local` はさらに正常終了時の終了コードの一致と他の実行主体の状態保存を示す。`admitted_iff` は起動手順のある場合の再起動条件を導く。`restarted_iff` と `failed_boot_absent` は回収後の起動許可、ロード、起動の成否と実体の有無を扱う。`rejected_keeps_guest` と `replacement_started_iff` は置換の受理前の保存と受理後の起動条件を区別する。`registration_iff` は登録の成功条件を示す。`callback_blocks_registration` は [os_coos.md](docs/components/tier1_core/os_coos.md) の `callback_effect` を終了要求に適用し、同じタスクでも再入後は登録を拒否することを示す。`restart_registration_iff` は回収後の再起動にも登録時の許可が必要なことを示す。実際の登録・貸与・入口準備の呼出し回数は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の TEST-VSOC-83 で照合する。セッションと入口切替の検証は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の TEST-VSOC-79、TEST-VSOC-80、TEST-VSOC-81 を参照する。回収の実行順とメモリの分離は [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) の TEST-SYS-02、TEST-SYS-03、TEST-SYS-84 で検証する。

#### ステップ実行（step）
<!-- traceability: {META_RecoveryStrategy} -->
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ゲストのプログラム実行を再開し、C++ディスパッチがyield status、トラップ、または完了を返すまで継続する。C++ dispatchは本体実行を実行拡張へ委譲し、未実行の本体をInterpreter handlerで実行する。 |
| シグネチャ | `step() -> result<vsoc-state, recovery-strategy-category>`（内部 API） |
| 引数 | `ctx`: vsoc_context, `harness`: vsoc_harness |
| 期待する結果 | 正常：一定期間の実行後に制御が戻る。異常：トラップ発生。 |
| 事前条件 | 入口の準備が完了し、再開可能な呼出しがあること（§4.2）。 |
| 事後条件 | PCやレジスタ状態が更新されていること。 |
| 不変条件 | ゲストRAMの境界外へのアクセスが発生しないこと。 |
| エラー時の挙動 | トラップ（例外）発生時は、トラップ要因を保持してエラーを返す。 |
| 補足 | C++ InterpreterとHybrid JITはInterpreter構成のLOOP後方分岐しきい値でCOOS協調境界へ戻る。ARMv8-Mの物理ABIとJIT実装はTBDである。 |

#### `dispatch-interrupt-event`
<!-- traceability: {META_RecoveryStrategy} {GLOBAL_InterruptWakeup} -->
割込み原因源から分類・デバイスノードと配送候補の VM が構成で一意に決まる部分は固定表を参照する。実行中の VM、待機登録、ロード済みモジュールの関数と登録の有効性は配送時に照合する。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | COOS協調境界で取り出した`interrupt-event`を受け、vIRQの静的階層をゲスト関数へ配送する。 |
| シグネチャ | WIT 公開契約 `dispatch-interrupt-event(event: interrupt-event)` / 内部 API `dispatch_interrupt_event(ctx: 可変参照, event: interrupt-event) -> dispatch-result` |
| 引数 | `ctx`: vsoc_context, `event`: `vector_id`、`source_id`、`cause_code`、`payload0`、`payload1`の固定5ワード |
| 期待する結果 | `root → 分類 → デバイス → ゲスト関数`の順に、登録済みノードが必要な場合だけ`call_indirect`で呼び出される。 |
| 事前条件 | COOS 協調境界でゲスト宛てのイベントを受領していること。 |
| 事後条件 | `HANDLED`なら配送を終了し、`PASS_THROUGH`だけが子ノードへ進み、`REJECT`は診断記録後に終了する。 |
| 不変条件 | ISRからゲスト関数を直接呼び出さず、REJECTを原因とする再帰的なFAULT配送を行わない。 |
| エラー時の挙動 | [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) の静的原因源表に `(vector_id, source_id)` がなければ root を含めて一切呼び出さず、vSoC が破棄を 1 件記録する。未登録ノード、無効な関数インデックス、WASMシグネチャ不一致は登録または配送を拒否し、下位ノードへ流さない。COOS から受領後に配送できず破棄したイベントは vSoC が記録する。 |
| 補足 | `fireball:host/virq` の `register` / `register-slot` / `unregister` 要求を保留表へ書き込み、次のCOOS協調境界で検証済みの関数インデックスを原子的に反映する。イベント本体はCOOS FIFOから受け取り、WASIの`poll-check`/`poll-wait`とは別経路である。 |

<!-- traceability: {GLOBAL_InterruptWakeup} {MultiModule_Support} TEST-VSOC-75 -->

vIRQ ハンドラは中断中のゲストとスタックを共有し、ハンドラ専用の待機継続を持たない。Runtime は配送開始時にハンドラ実行であることを示し、通常の関数呼出し、間接呼出し、他モジュールへの呼出しでもこの区別を保つ。登録元や実行中のモジュール名からは判定しない。[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §4.2.1 の禁止操作はハンドラ実行中のトラップとして扱う。待機が必要な処理はハンドラが記録した情報を使って通常実行で行う。LOOP 後方辺の内部判定は明示的な実行権の譲渡に含めない。

[Interrupt.lean](experiments/lean4/Fireball/Tier2/Vsoc/Interrupt.lean) の `VirqDispatch.trap_before_host` は、任意の呼出し列で禁止操作の実行直前の状態を保ちトラップすることを示す。`ordinary_dispatch` は通常実行とハンドラ内の即時操作が呼出し先のホスト処理へ進むことを示す。

ハンドラは通常のゲスト実行とメモリおよび Global を共有する。[os_scheduler.md](docs/components/tier1_core/os_scheduler.md) の単一 FIFO からゲスト向けの先頭を 1 件ずつ受領する。vSoC は別のイベント FIFO を持たない。受領後の配送では次の境界を区別する。

- 公開済みの入口を配送の起点とし、登録された関数番号から既存のリンクを再 export の先までたどる。ハンドラ本体のモジュールで [interpreter.md](docs/components/tier2_runtime/interpreter.md) の入口検査を一度行う。呼出し深さ、ローカル領域、オペランド領域のいずれかが不足した場合は本体を実行せず、当該イベントの配送を拒否する。中断していた実行は再開できる。
- ハンドラが明示的に `REJECT` を返した場合は当該イベントの配送だけを終え、次のイベントを処理できる。入口拒否、明示拒否、未登録、末端までの通過で処理先を失ったイベントは vSoC が 1 件ずつ計数する。COOS では引渡し済みなので破棄を重複計上しない。
- ハンドラ実行中の WASM トラップは、内部呼出しのスタック不足も含めて §4.2 の公開済みゲストのトラップとする。障害原因と発生 PC を保持し、書込みを巻き戻さない。当該イベントは再送せず、下位ノードへの伝播と後続イベントの配送を直ちに中断する。同じ実体を復旧した場合、次の配送はキューに残した未処理イベントから元の順で始める。

[InterruptEntry.lean](experiments/lean4/Fireball/Tier2/Interpreter/InterruptEntry.lean) の `VirqEntry.admit_iff` は三つの残容量条件と入口検査の同値性を示す。`same_target` は同じ本体への束縛と同じスタック残量を前提に、関数番号によらず配送結果が一致することを示す。`refuse_before_body` は入口拒否時の状態保存を、`trap_after_entry` は本体で生じたトラップと発生時の状態の伝播を示す。

[Execution.lean](experiments/lean4/Fireball/Tier2/Vsoc/Execution.lean)・[Interrupt.lean](experiments/lean4/Fireball/Tier2/Integration/Interrupt.lean) の `Vsoc.handler_trap_stops` は障害時の実体と未処理イベント列の保存、`Vsoc.handler_trap_preserved` は通常操作後の再配送でも両者が変わらないこと、`Vsoc.refused_before_entry` は入口拒否時に元の実体で後続配送を続けることを示す。`Vsoc.handler_trap_fifo` はトラップ発生分の 1 件だけが COOS から引渡し済みになり、後続の保留分が維持されることを示す。

#### `register-virq-dispatcher`
<!-- traceability: {META_ConfigurableSystem} {MultiModule_Support} {GLOBAL_InterruptWakeup} TEST-VSOC-50 -->

入口モジュールは現在公開されているゲストの実行入口を持つモジュールインスタンスである。両登録操作と解除では、実行中の関数がこの入口に属することを Runtime の実行文脈から確認する。呼出し元不明、別モジュールのコード、公開前の start からの変更は拒否する。タスク ID や共有リニアメモリの一致から登録権限を導かない。ゲストが指定するモジュール識別子は設けない。

`register-slot` は入口権限を先に確認し、公開済みの入口の関数テーブルを登録時だけ参照する。スロット 0 は C の null とし、要素があっても拒否する。範囲外、空要素、入口から参照できない関数も `INVAL` とする。関数番号への読み替えによる再試行はしない。

- 非共有表の要素には入口の関数番号が入っている。共有表で入口自身が定義した関数もその番号を使う。
- 共有表の別モジュールの関数は、再 export をたどった定義元インスタンスと関数番号が両方一致する入口の import を選ぶ。複数なら最小の import 番号とする。型や番号だけの一致では登録できない。
- 解決した番号は `register` と同じノード・型検査に渡す。以後、テーブルの変更は保留中・有効な配送先に影響しない。入口交代時の破棄規則は両方式で共通とする。

保留表と有効表には入口モジュール内の関数番号だけを各ノード 32 ビットで保持する。入口 A が B の関数を import した場合、A で割り振られた番号を登録する。配送時は A の既存の関数束縛を使い、[interpreter.md](docs/components/tier2_runtime/interpreter.md) の通常の呼出し規則で B の実行環境に入る。vIRQ の登録表にモジュール番号や別の対応表を追加しない。

[Interrupt.lean](experiments/lean4/Fireball/Tier2/Vsoc/Interrupt.lean) の `VirqBinding.foreign_unchanged`、`foreign_origin_unchanged`、`missing_unchanged` は、実行中のモジュールまたは呼出しの起点が入口と異なる場合や呼出し元不明の場合に、保留値と有効値を保存することを示す。`linked_delivery` は検証済みの関数束縛を前提に、協調境界後に登録した番号から同じ関数が得られることを、`unregister` は解除の反映で配送先が消えることを示す。解決済みの定義と候補番号列を与えたとき、`slot_available_iff` は非零スロットに一致する候補が存在することと解決成功の同値性、`slot_identity` は選択した定義の一致、`slot_rejected` は失敗時の両表の保存、`slot_delivery` は番号指定と同じ保留・反映・配送先を示す。


| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | [fireball_hostcall_contract.wit](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) の `fireball:host/virq` から受けたvIRQ登録要求を検証し、次のCOOS協調境界で有効化する。ゲストからvMMIO固定スロットへ直接書き込む経路は存在しない。 |
| シグネチャ | `virq.register(node-id: u32, function-index: u32) -> u32`<br>`virq.register-slot(node-id: u32, slot: u32) -> u32`<br>`virq.unregister(node-id: u32) -> u32` |
| 引数 | `register`: `node-id` はroot・`FB_CONF_VIRQ_CATEGORY_COUNT` 分類・静的デバイスのいずれか、`function-index` は入口の import 関数と定義関数を合わせた関数番号。`register-slot` だけが関数テーブルのスロット番号を受け取る。`unregister`: `node-id` のみ |
| 事前条件 | `node-id`がホスト設定の静的ノードで、関数が`(u32,u32,u32,u32,u32) -> u32`の期待シグネチャを満たすこと。 |
| 事後条件 | 保留登録として記録され、次のCOOS協調境界で有効表へ原子的に反映される。 |
| 不変条件 | 実行中のゲストからはCOOS協調境界前の登録変更が観測できない。親子関係と原因源表は変更できない。 |
| エラー時の挙動 | 登録・解除権限がなければ `ACCES` (2) を返す。権限確認後の範囲外ノード、未登録ノード、無効関数番号、シグネチャ不一致は `INVAL` (28) とする。拒否時は保留表と有効表を変更しない。 |

#### 静的デバイスの結合
<!-- traceability: {vMMIO_TrapAndEmulate} -->

vSoC の構築時に IPCR と vIRQ の読出し関数をランタイム共通の vMMIO に結び付ける。ページの選択と許可操作は [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) の静的デバイスの選択に従う。

#### 内部ゲストメモリコピーサービス (`memory.copy`)
<!-- traceability: {WasmFCSubset} {vDMA} {MemoryBoundaryCheck} -->
このサービスはInterpreterからの内部呼出しであり、guest-facing WIT import `fireball:host/vdma.start` と別の契約である。vMMIOレジスタ経路も使わない。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 同一ゲストの`memory.copy`をmemmove意味論で同期完了する。 |
| シグネチャ | `copy_guest_memory(dst: u32, src: u32, len: u32) -> result<void, wasm-trap \| runtime-error>` |
| 事前条件 | 単一メモリindex `0`。端点は符号なし32-bitゲストアドレス、`len`はbyte数とする。 |
| リニアメモリ端点 | Bit 31が`0`の端点をリニアメモリbyte offsetとして扱い、`offset <= mem_size && len <= mem_size - offset`を検査する。 |
| vMMIO端点 | FC=13（DYNAMIC）、FC=14（SHM）、FC=15（PASSTHROUGH）のうちバルク操作を提供する領域を受け付ける。PTE、権限、所有権、ページ内範囲は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) の共通アクセスゲートで検査する。FC=12および予約FCは拒否する。 |
| 実行経路 | リニアメモリ端点同士はCPUでmemmoveする。いずれかの端点がvMMIOの場合はvDMAへ委譲する。転送を開始する前に両端点を検査し、正の長さではバルク読出しとバルク書込みを各 1 回呼ぶ。成功時は完了後に戻る。 |
| 不変条件 | 不正な端点ではコピーを開始せず、メモリを部分変更しない。`len == 0`でも端点を検査する。 |

### 5.2 ホストAPIエクスポート
<!-- traceability: {NativeAPI_Export} {Syscall_Mapping} {WIT_Interface_Spec} {vDMA} {GLOBAL_InterruptWakeup} {WASI_Implementation} {HAL_Interface} -->

WASMゲストからホストサービスを呼び出すための最小限のインターフェースを提供する。

Fireballでは、標準WASIのゲスト側アダプタを `libfireball` として提供し、WASM import の host call でホストサービスへ接続する。汎用システムコール、vIRQ、vDMAの要求搬送に vMMIO レジスタは使用しない。

- **host-call import**: 汎用host callのIDと呼出規約は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) のID対応契約を参照する。ゲスト公開シグネチャは [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) の `trap` を正本とする。
  - vSoCはWASM importをホスト側ハンドラへ接続し、その結果をゲストへ返す。host callはvMMIOレジスタ経路を使用しない。接続の検証は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の `TEST-VSOC-40` を参照する。
- **専用host-call import**: `fireball:host/virq` と `fireball:host/vdma`
  - vIRQの `register` / `register-slot` / `unregister` とvDMAの `start` は、汎用 `fireball_call` のIDディスパッチを経由せず、専用WASM importから対応ハンドラへ直接接続する。
- **WASI互換性**: ゲスト側で `wasi-libc` と Tier 3 のゲストアダプタをリンクし、Tier 2 の `runtime_syscall` と `hal_dispatch` が定義する公開契約へ接続することで実現する。

### 5.3 マルチモジュール対応
<!-- traceability: {MultiModule_Support} -->
複数のWASMモジュール間の依存関係を解決し、動的にリンクする。

- **Module Registry**: ロード済みのモジュールを名前で管理する。
- **Dynamic Linking**: インポートセクションに基づき、他モジュールのエクスポート（関数・不変グローバル・メモリ・テーブル）を解決する。関数とテーブルは同じランタイムの登録表で解決し、インポートテーブルは提供元と共有する。モジュール横断の `call` / `call_indirect` では定義元のテーブル・`importedFuncs` 参照を引き継ぐ。可変グローバルのインポート共有は参照実装（`tssim`）の対象外とし、`loadWasmModule` で拒否する。

### 5.4 URI/IPCインターフェース
<!-- traceability: {META_RecoveryStrategy} {vMMIO_TrapAndEmulate} {NativeAPI_Export} {MultiModule_Support} -->
- **URI**: `fireball://vsoc/control/<instance_id>`
- **メッセージ形式**: 実行制御、状態取得用のKey-Valueプロトコル。詳細定義は IPCルータの仕様に準ずる。

### 5.5 関連コンポーネントとの連携
<!-- traceability: {META_RecoveryStrategy} {vMMIO_TrapAndEmulate} {NativeAPI_Export} {MultiModule_Support} -->
| コンポーネント | 連携内容 | 要求コンセプト／参照契約 |
| :--- | :--- | :--- |
| **Interpreter** | 実行戦略コンセプトを通じたインタープリタ実行の委譲 | `ExecutionStrategy` コンセプト、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| **Wasm Loader** | モジュールロードと `module_view` の構築 | `ModuleLoader` コンセプト、`module_view` |
| **vMMIO** | ゲストアドレス境界検証と仮想 MMIO 操作 | `VmmioAccessPort` コンセプト、[`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) |
| **Debugger** | 任意構成時の停止・再開・コマンド連携（JIT と排他） | `ExecutionControl` / デバッグフックコンセプト、[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md) |

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {ThreadedInterpreter} -->
- **目標**: WAMRインタープリタを上回る実行速度を実現する。
- **方策**: assembly stencilから構成したJIT traceの実行と、未コンパイル区間を処理するスレッドインタープリタを組み合わせる。

### 6.2 メモリ制約と方策
<!-- traceability: {GLOBAL_IndependentHeap} {WasmPageAlignment} -->
- **目標**: 構成で定めるメモリ上限内で動作させる。ARMv8-Mの物理容量適合性はTBDとする。
- **方策**: JIT 有効構成のコードキャッシュ領域と 3-Bank 分割は Tier 3 `jit_runtime` が [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) の `acquire-jit-cache` を通じて所有・管理する。ARMv8-Mの容量と物理配置はTBDとする。
- **高速アドレス判定**: ゲストRAMを `0x0` から配置し、単一の比較命令でRAMアクセスを判定することで、インタープリタおよびJITのオーバーヘッドを最小化する。

### 6.3 安全性制約と方策
<!-- traceability: {MemoryBoundaryCheck} {META_RestrictedPhysicalAccess} -->
- **目標**: ゲストアプリケーションの暴走を完全に隔離する。
- **方策**: JITコードへの境界チェック埋め込みと、vMMIOによる物理アクセスの制限を行う。物理アドレスアクセスの許可範囲は `FB_CONF_VMMIO_ALLOWED_ADDRS`（`{META_ConfigurableSystem}`）に `constexpr` 定義されたテーブルに基づき、vMMIOが検証する。

## 7. 形式検証・テスト仕様との対応

独立コンセプト層は、検証因子・成果物マトリクスの責務判定に従って対象外とする。
[`handoffs.test.ts`](experiments/tssim/tests/handoffs.test.ts) は TS の COOS からの再開と外部出力を照合する。製品 C++ の CPS ハンドラおよび共通 chain dispatcher の実経路は C23/C++23 本番実装テストで確認する。
この証拠からARMv8-Mの実機適合性を推定しない。

### 7.1 検証対象の不変条件

<!-- traceability: {JIT_BackedgeYield} {GLOBAL_InterruptWakeup} -->

以下の不変条件を保持し、[`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) および `experiments/lean4/` で検証する（並行・活性コアのモデル検査対象は COOS・IPC・割り込み境界・障害隔離の 4 領域に限定する）。

| 不変条件 / 検証領域 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **トラップ保全・復旧・再開資格** | [Execution.lean](experiments/lean4/Fireball/Tier2/Vsoc/Execution.lean)（`trap_preserved`、`propagated_fault_preserved`、`retry_initial_load`、`recover_then_run`、`recovery_revokes_resume`、`suspended_entry_resumes`、`handler_trap_stops`、`handler_trap_preserved`、`refused_before_entry`、`published_iff_ready`、`failed_start_keeps_guest`）と [Frame.lean](experiments/lean4/Fireball/Tier2/Interpreter/Frame.lean)（`GuestCall.busy_preserves_resume`）。なお Lean `.empty` に対し TS は `state = "trapped"` / `executionTrap === null`、`recovery_revokes_resume` は TS で `TRAP_UNSUPPORTED`、外部入出力やインポート Data 書込み後の `start` 失敗保存は対象外 | `TEST-VSOC-78`、`TEST-VSOC-82`、`handoffs.test.ts` で実行状態・再開拒否・外部出力照合を確認 |
| **終了・再起動・置換・IPC 検査** | Integration の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean) と Vsoc の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Vsoc/GuestRestart.lean)（`halt_iff`、`halt_local`、`proc_exit_local`、`entry_outcome`、`proc_exit_denied`、`entry_return_iff`、`entry_trap_iff`、`internal_return`、`admitted_iff`、`restarted_iff`、`failed_boot_absent`、`rejected_keeps_guest`、`replacement_started_iff`、`registration_iff`、`callback_blocks_registration`、`restart_registration_iff`） | `TEST-VSOC-79`〜`83`、`TEST-SYS-02`、`03`、`54`、`84` で回収順序・実メモリ分離を確認 |
| **vIRQ 登録権限・置換隔離・入口検査** | Vsoc の [Interrupt.lean](experiments/lean4/Fireball/Tier2/Vsoc/Interrupt.lean)（`VirqDispatch.trap_before_host`、`ordinary_dispatch`、`VirqBinding.*`）、Integration の [Interrupt.lean](experiments/lean4/Fireball/Tier2/Integration/Interrupt.lean)（`replacement_isolates_interrupts`、`failed_replacement_preserves_interrupts`、`publish_after_interrupts`、`handler_trap_fifo`）、[InterruptEntry.lean](experiments/lean4/Fireball/Tier2/Interpreter/InterruptEntry.lean)（`VirqEntry.admit_iff`、`same_target`、`refuse_before_body`、`trap_after_entry`）。`VirqBinding.allowed` の `origin`/`flatten.1` 検査に加え、TS は `caller.inVirqHandler` フラグを保持 | `TEST-VSOC-50`、`75`、[runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) で C コールバック・登録権限・多重割込みを確認 |
| **JIT 後方分岐・キャッシュ・構成排他** | [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean)（`Backedge.backedgeReturn`、`TraceExit.linked_unlinked`）・[Yield.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Yield.lean)（`backedge_step_valid`）・[Cache.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Cache.lean)（`new_chains_never_target_oldest`、`no_dangling_chain_after_rotate`）・[Permissions.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Permissions.lean)（抽象 W^X・`Coherent` TLB 無効化）。JIT 中のハードウェア割込み禁止と Debugger+JIT 構成排他は構成 `assert` および COOS 協調設計による | [jit_runtime_test_spec.md](docs/qa/tier3_plugins/jit_runtime_test_spec.md)、[runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md)、[runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)（`RuntimeComposer` `assert` 含む）で確認 |
| **Bulk Memory と vDMA 境界** | [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)（`bulk_oob_preserves_state`）および [wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) の飽和変換証明 | [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) および `TEST-VMMIO-*` で確認 |

### 7.2 検証対象の境界分離

実行状態の制御境界（JIT 実行と COOS 協調復帰・割り込み分離）とキャッシュ世代管理（バンクローテーション・SHM 剥奪後の flush）は独立した契約として扱う。C++ branch handler はイベントを直接検出せず、LOOP 後方分岐数の記録だけを行う。デバッガ構成と JIT 構成の排他は構成時に確定する。

- **時間応答の上限**: LOOP後方分岐の回数しきい値は壁時計時間ではない。実時間の応答上限はCPU速度、分岐間の処理量、COOSの実行状況に依存する。
- **複数コアでのメモリ可視性**: シングルコア仮定。マルチコアではメモリバリア追加が必要。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
