# ランタイムプラグイン構成契約 コンポーネント設計書
<!-- evidence:
     contract-only: true
     test: docs/qa/tier2_runtime/runtime_plugin_architecture_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} {META_StaticDI} {GLOBAL_ComponentHarness} -->
本コンポーネントは、WASM ランタイムを構成する実行エンジンと補助エンジンの交換契約を定義する。System は不変な構成情報を保持する。Runtime は構成情報から実装を静的に合成する。Tier 3 のプラグインは個別の実行方式、観測方式、物理接続を実装する。

本契約は、Interpreter、Debugger、Guest Profiler、WASIバックエンドをRuntimeへ必要に応じて結線する。JIT拡張はInterpreterの任意プラグインであり、Runtimeの独立スロットにしない。無効な機能はNullオブジェクトとして実行時に保持せず、Interpreter構成時に除外する。

Interpreterは常に実行エンジンとして存在する。JIT有効構成では、Interpreterが汎用のネイティブ実行拡張を保持し、同じ実行状態でnative dispatchを行う。RuntimeはInterpreterを次のscheduler境界まで進め、境界結果をSystemへ返す。RuntimeはJIT選択、キャッシュ検索、本体実行を行わない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。Tier 2 は安定したライフサイクル、実行境界、C++ コンセプトによる依存契約（実行戦略・プラグイン・観測・ホストポート）、依存方向を定義する。JIT、デバッガ、プロファイラ、WASI の具体的なデータ構造とアルゴリズムは Tier 3 が担う。

System と Runtime の責務は次のように分離する。

| 要素 | 責務 | 保持してよい情報 | 保持してはならない情報 |
| :--- | :--- | :--- | :--- |
| `SystemConfig` | 構成値と資源予算の定義 | メモリ領域、機能選択、容量上限 | 実行中の PC、JIT キャッシュ状態、プロファイル結果 |
| `System` | 起動、停止、ゲスト登録の薄いファサード | `SystemConfig` への不変参照、構成済み Runtime | 命令デコード、JIT 判定、イベント集計 |
| `RuntimeComposer` | 静的 DI による実装合成と初期化順序の確定 | 選択済みの具体型、合成済みハーネス、初期化結果 | 実行ループ、ゲスト状態の更新 |
| `Runtime` | 一ゲストの実行ライフサイクルと共有状態の管理 | 実行コンテキスト、合成済み契約、観測境界 | Tier 3 のキャッシュ・ログ・物理ドライバの内部状態 |
| Tier 3 plugin | 交換可能な具体機能の実装 | 自身の固定長状態と専用領域 | 他プラグインの内部データ、System の再構成 |

## 3. 静的モデル

### 3.1 構成要素
<!-- traceability: {META_StaticDI} {ConceptHarnessDI} {GLOBAL_ComponentHarness} {RuntimeEventSink} -->
- **`system_config`**: 起動前に確定する不変構成である。実行時のプラグイン交換を提供しない。
- **`runtime_composer`**: `system_config` とコンパイル時のプラグイン型から、C++ コンセプト制約を満たす具象型で Runtime のハーネスを構築する Tier 2 の合成ルートである。構成選択と依存の結線はコンパイル時に確定する。
- **`runtime_harness`**: 上位 Runtime が要求する実行・ローダ・vMMIO・一括転送・デバッグ・観測・WASI の各コンセプトを満たす静的ハーネスである。
- **静的 weave**: `runtime_composer` が有効なアスペクトだけを `runtime_harness` へ合成する。無効なアスペクトの状態、フック、WIT 境界、翻訳単位は合成結果に含めない。
- **`runtime_context`**: 一ゲストに専有される可変状態である。実行コンテキスト、メモリ境界、トラップ、停止理由、観測統計の所有権を保持する。
- **`execution_strategy` (`ExecutionStrategy` コンセプト)**: 上位層（vSoC / Runtime）が WASM 実行に対して要求するコンセプト契約であり、Tier 2 Interpreter がこれを満たす。Interpreter 自身も外部具象（vSoC、JIT、デバッガ、ドライバ等）へ直接依存せず、必要な任意拡張（`ExecutionPlugin`）・観測（`RuntimeEventSink`）・メモリ／vMMIO・HostCall・同期線形メモリ一括コピー・`ModuleView` を C++ コンセプトおよび読み取り専用契約として要求する。
- **`interpreter_execution_plugin` (`ExecutionPlugin` コンセプト)**: Interpreter 構成時に任意接続する汎用ネイティブ実行／デバッグ拡張のコンセプト契約である。Tier 3 JIT はこのコンセプトを満たし、昇格状態、コードキャッシュ（`acquire-jit-cache` を通じた 3-Bank 管理）、トレース検索、コンパイラを所有する。トレース entry の呼出しと実行状態の更新は Interpreter の JIT ハンドラが行う。
- **`runtime_event_sink` (`RuntimeEventSink` コンセプト)**: 意味上の Runtime 境界イベントを配送する単一の型付きポートである（正本: [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)）。具象シンクとして停止点バッチ用 `EventRingSink`、関数入退出ログ変換用の `GuestProfiler`（Tier 3）、または両者の静的ファンアウトを選べる。昇格状態は受けない。
- **`execution_control` / `debugger_plugin`**: 停止、再開、ブレークポイント、レジスタ・メモリ観測を担当するコンセプト契約束である。Debugger は `ExecutionControl` ポートを通じて実行状態へアクセスする唯一の補助プラグインとし、実行状態を変更できる権限もこの契約へ限定する。
- **`debugger_sink` (`DebuggerSink` コンセプト)**: デバッグ構成において物理バイト列（TCP / UART / RTT / メモリ）の送受信を担う狭小ストリームポートである。Tier 3 プラットフォームがこれを実装し、`RuntimeComposer` が Debugger プラグインへ注入することで、Tier 3 のデバッガと物理ドライバ間の直接結合を排除する。
- **`profiler_plugin`**: `runtime_event_sink` の具象実装として関数入退出を固定辞書ログへ変換する Tier 3 プラグインである。デバイス上でコールグラフや時間統計を集計せず、実行状態を変更しない（集計器はホスト専用）。
- **`wasi_plugin`**: ゲストの WASI 呼出をホスト契約へ変換する契約である。WASI ABI の具体的な実装方式は Tier 3 が選択する。

### 3.2 内部ブロック図
```mermaid
graph TD
    Config[SystemConfig<br/>不変構成] --> Composer[RuntimeComposer<br/>静的 DI と合成]
    Composer --> System[System<br/>薄いファサード]
    System --> Runtime[Runtime<br/>一ゲストの実行管理]
    Runtime --> Harness[RuntimeHarness<br/>Tier 2 契約束]
    Harness --> Exec[ExecutionStrategy<br/>Tier 2 Interpreter]
    Harness --> EventSink["EventSink Slot<br/>(void / EventRingSink / GuestProfiler / MultiSink)"]
    Harness --> Wasi[WASI Plugin]
    Runtime --> Context[RuntimeContext<br/>共有実行状態]
    Runtime --> EventSink
    Exec -->|任意Interpreter拡張: 共有実行状態| JitRuntime[JIT Extension Plugin<br/>Tier 3]
```

### 3.3 プラグインスロット
<!-- traceability: {META_ContractImplSplit} {META_StaticDI} {ConceptHarnessDI} -->
| スロット | 上位層／Tier 2 が要求するコンセプト契約 | 具象実装の責務（DIP 適合先） | 無効構成の意味 |
| :--- | :--- | :--- | :--- |
| Execution (`ExecutionStrategy`) | 共通 `call` / `step` / `resume` と完了状態遷移のコンセプト | Tier 2 Interpreter（`NativeInterpreter`）が満たす | 許可しない。必ず実行戦略コンセプトを満たす型を結線する |
| Interpreter native / debug extension (`ExecutionPlugin`) | Interpreter のブロック進入判定・命令前フック・トレース入口・トラップ通知のコンセプト | JIT 有効時は Tier 3 JIT（昇格状態・コードキャッシュ・検索・コンパイラを所有）、デバッグ時は Tier 3 Debugger フックが満たす | Interpreter 構成時に `void` 相当として拡張コードを含めない |
| Debugger / Control (`ExecutionControl` + `DebuggerSink`) | 停止、再開、観測、書込みの制御ポート契約と物理バイトストリームポート | Runtime / Interpreter が `ExecutionControl` ポートを提供し、Tier 3 Platform が `DebuggerSink` を実装、Tier 3 Debugger がプロトコルと停止制御を担う | デバッグ要求を無効化する |
| EventSink (`RuntimeEventSink`) | 意味上の Runtime 境界イベント配送コンセプト（`{RuntimeEventSink}`） | 停止点バッチ用 `EventRingSink`、ログ変換用 `GuestProfiler`（集計はホスト専用）、または静的ファンアウト `MultiSink` | フック、イベント生成、リング、時計、呼出しを合成しない |
| WASI / HostCall (`HostCallPort`) | ゲスト呼出とホスト結果の変換コンセプト | Preview 1、Component Model、Syscall / HAL ポート実装 | WASI import を未対応として返す |

構成は翻訳単位共通のマクロで切り替えない。上位層は `runtime_configuration<Interpreter, Debugger, EventSink>` の各スロットを C++ コンセプトで制約し、`RuntimeComposer` がコンパイル時に具象型を検証して結線する（`{ConceptHarnessDI}`）。
`EventSink`は単一の型スロットで選択する（`void`、`EventRingSink`、`GuestProfiler`、または `MultiSink<EventRingSink, GuestProfiler>`）。これにより「Profiler 有効・EventSink 無効」の矛盾構成および不要な二重バッファを構造的に排除する。JIT 拡張の選択は Interpreter の構成に属する。
無効なスロットの型には`void`を指定する。
`runtime_harness<Configuration>`は選択済みコンポーネントへの参照だけを保持する。
`runtime_composer<Configuration>`はそのハーネスを値として保持する。
構成にはJIT拡張なしのInterpreter、JIT拡張付きInterpreter、Debugger/Profiler付きInterpreter、イベント有効・無効などがある。
各構成の実行経路に構成選択分岐を置かない。

## 4. 動的モデル

### 4.1 初期化と終了
`runtime_composer`は、RuntimeContext、Runtime Event Sink、Interpreter、Debugger、Profiler、WASIのうち選択された具象実装をハーネスへ結線する。JITが有効な場合はInterpreterの生成時にネイティブ実行拡張を結線する。各要素は所有者の初期化・終了順に従う。失敗時は初期化済み要素を逆順で終了する。C++構成では不変構成をテンプレート引数または同等の生成済み型として固定する。無効な機能をRuntimeの実行経路へ残さない。

```mermaid
sequenceDiagram
    participant C as RuntimeComposer
    participant R as Runtime
    participant O as Runtime Event Sink
    participant A as Host Adapter
    participant E as ExecutionStrategy
    participant P as Optional Plugins
    participant J as JIT 拡張
    C->>R: RuntimeContext を構築
    alt 観測有効
        R->>O: Runtime Event Sinkを初期化
    else 観測無効
        Note over R: 観測 weave を生成しない
    end
    R->>E: Tier 2 Interpreterを初期化
    opt Interpreterのネイティブ実行拡張が有効
        C->>E: Interpreterへ拡張を結線
    end
    R->>P: 有効な Debugger / Profiler / WASI を初期化
    R-->>C: 構成済み Runtime
    C->>R: guest をロード
    opt 観測有効
        R->>O: module_loadedを記録
    end
    R->>E: 次のscheduler境界まで進める
    opt JIT 拡張有効かつ計数中の基本ブロック
        E->>J: 進入を計数し、閾値到達時に同期コンパイル
    end
    E-->>R: yield、trap、完了
    opt 観測有効
        R->>O: Runtimeイベントを記録
        opt EventRingSink 有効
            R->>A: 停止点でイベントバッチを出力
        end
        opt Profiler 有効
            O->>P: 境界イベントを直接集計
        end
    end
```

### 4.2 実行境界の進行
Interpreterは呼出し状態を作り、CPS ハンドラを完了、trap、またはyield境界まで進める。接続済みのネイティブ実行拡張はブロック進入処理から利用する。

RuntimeはInterpreterを一度進め、scheduler境界の結果をSystemへ返す。JITの候補判定、trace検索、同期コンパイルはInterpreter拡張の責務である。trace entryの呼出しとbody実行はInterpreter の JIT ハンドラの責務である。

### 4.3 プラグインの置換規則
- 置換単位はスロット単位とする。一つの Tier 3 実装が別スロットの内部状態を兼務してはならない。
- 実装選択と weave は構成時に行う。ゲスト実行中の型差し替えは行わない。
- C++ の `RuntimeComposer` は静的 DI で選択済みの具体型をテンプレートまたは生成済みハーネスへ結線する。実行ホットパスに構成判定を置かず、選択条件は `if constexpr` で特殊化する。
- JIT 有効時はInterpreter構成に単一のネイティブ実行拡張を結線する。キャッシュ検索方針とコンパイラ選択はTier 3拡張内部に置き、RuntimeへJIT管理スロットを追加しない。
- 無効なアスペクトに対応する `constexpr` 条件は偽でなければならない。このとき、イベントペイロード計算、フック呼出し、Null 判定、状態領域を翻訳単位へ生成してはならない。
- JIT拡張はInterpreterから見た単一プラグイン境界とする。コンパイラはその内部実装であり、別スロットやC++ Runtime操作APIを増やさない。入口での判定と同期コンパイルを経ても trace がない BasicBlock は、対応する命令ハンドラへ末尾継続する。JIT無効構成には代替Nullオブジェクトを置かない。
- `EventRingSink` は C++ Runtime 内で固定長レコードを記録し、C++ 実行中にホスト callback を呼び出さない。ホスト Adapter は停止点でバッチを変換して診断ツール等へ渡す。`GuestProfiler` 単独構成は `EventRingSink` を経由せず `LoggerPort` へ直接書く。
- Runtime Event Sinkは意味上のイベントだけを記録する。Tier 3 JIT拡張が基本ブロックの昇格を管理する。
- Profiler から Runtime の実行メソッドを呼び出してはならない。
- Debugger の停止・再開・メモリ書込みは `ExecutionControl` 契約を使う。Profiler の観測契約へ書込み操作を追加してはならない。
- WASI のホスト呼出は `HostCallBoundary` を通す。製品ターゲットのWASI実装はこの境界の下位プラットフォーム実装を選択し、uvwasiはホスト上の評価構成だけで使用する。Runtimeはuvwasiを直接参照しない。

## 5. インターフェース定義

### 5.1 ランタイム生成
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | RuntimeComposer が不変構成と静的 DI から、一ゲスト専用 Runtime を合成する。 |
| 事前条件 | 全プラグインの資源上限、実行方式、メモリ領域が構成済みである。 |
| 期待する結果 | 必須スロットが具象実装で満たされ、無効スロットを含まない Runtime が得られる。 |
| エラー時の挙動 | 必須スロット不足、資源予算超過、依存不整合を初期化失敗として返す。部分初期化は終了処理後に破棄する。 |
| 不変条件 | Runtime 生成後にプラグイン型と資源領域は変更されない。 |

### 5.2 実行呼出
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | RuntimeがInterpreterを次のscheduler境界まで進める。ネイティブ実行拡張はブロック進入処理から利用する。 |
| 引数と役割 | ゲスト関数識別子、引数領域、実行コンテキスト、実行予算を受け取る。 |
| 期待する結果 | 成功、ゲストトラップ、デバッガ停止、資源不足を区別した完了結果を返す。 |
| 事前条件 | Runtime がロード済みで、呼出フレーム容量が確保されている。 |
| 事後条件 | 呼出フレーム、観測イベント、実行コンテキストが同じ完了理由を示す。 |
| 不変条件 | 実行方式を変更しても引数検証、トラップ分類、結果検証の意味は変わらない。 |

### 5.3 プラグイン終了
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | Runtime を停止し、各プラグインの固定長状態と専用領域を終了する。 |
| 事前条件 | 実行中のゲストが停止またはトラップ確定している。 |
| 期待する結果 | 開いている観測フレームが終了理由付きで閉じられ、所有領域が返却可能になる。 |
| エラー時の挙動 | 終了処理の失敗は最初の失敗理由を保持し、後続プラグインの終了を継続する。 |

## 6. 制約達成の方策
<!-- traceability: {GLOBAL_Policy_Memory} {META_StaticDI} -->

### 6.1 性能制約と方策
- RuntimeComposer は静的 DI で実装を合成する。実行ホットパスのプラグイン選択を実行時に行ってはならない。
- JIT無効構成ではJIT trace参照の関数、状態、初期化、インポート、翻訳単位を生成物へ含めない。JIT有効時はInterpreterへ結線したtrace参照の実装だけを含める。
- Interpreterとネイティブ実行拡張の選択は構成時に完了する。命令ホットパスへ拡張の有無を判定する条件を置かない。
- 実行中の文字列検索、動的レジストリ検索、仮想関数による全称ディスパッチを要求しない。
- weave 箇所は `constexpr` 条件で特殊化する。条件が偽のアスペクトでは、フック本体だけでなく呼出し、引数評価、ペイロード構築、状態領域を除去する。
- RuntimeComposer は選択された実装をインスタンスへ静的に結線し、他スロットの状態や呼出しをそのインスタンスへ含めない。

### 6.2 メモリ制約と方策
- 全プラグインの状態容量、イベントリング容量、JIT コード領域、デバッガバッファを `SystemConfig` の予算へ登録する。
- Runtime はゲスト単位の固定領域だけを所有し、プラグイン間で可変長の共有所有権を作らない。
- Tier 3 の実装が追加のヒープや暗黙のスレッドを要求する場合は、構成検査で拒否する。

### 6.3 安全性制約と方策
- Plugin は自分のスロットに対応する状態だけを変更する。
- Debugger の状態変更は `ExecutionControl` へ限定し、Profiler と観測イベントを介して実行状態を変更できないようにする。
- JIT のコード領域、Runtime のデータ領域、外部ログの搬送領域を物理的に分離する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

#### 7.1.1 構成とビルド検査
| 不変条件 | 説明 | 範囲 | 検証方法 |
| :--- | :--- | :--- | :--- |
| 実行器選択 | Interpreter構成に接続する任意のネイティブ実行拡張を固定し、Debuggerと同時に接続する禁止構成を拒否する。 | 静的構成 | [runtime_plugin_architecture_test_spec.md](docs/qa/tier2_runtime/runtime_plugin_architecture_test_spec.md) および `RuntimeComposer` テスト |
| 観測スロット選択 | Runtime Event Sinkの有効・無効を他の構成から独立して組み合わせる。 | 静的構成 | [runtime_plugin_architecture_test_spec.md](docs/qa/tier2_runtime/runtime_plugin_architecture_test_spec.md) の構成テスト |
| C++ weave除去 | 無効アスペクトのフック、状態、WIT境界、翻訳単位を生成物から除去する。 | ビルド・生成物 | 型構成、生成コード、map-file検査 |
| 初期化・終了 | 選択された各Pluginの初期化と逆順終了を一度ずつ行う。 | ライフサイクル | [runtime_plugin_architecture_test_spec.md](docs/qa/tier2_runtime/runtime_plugin_architecture_test_spec.md) のライフサイクルテスト |

#### 7.1.2 対象外
各プラグインのキャッシュアルゴリズム、WASI ABI、デバッグパケット形式、イベント集計アルゴリズムは対応する Tier 3 仕様へ委譲する。

## 8. 設計判断と参考実装

### 8.1 設計上の未決事項
- 各プラグインの固定容量は `SystemConfig` の資源予算で確定する。

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
