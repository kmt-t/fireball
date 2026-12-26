# 協調型OS COOS コンポーネント設計書 {VERIFY_FORMAL} {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     formal: experiments/model_checking/models/coos_channel_model.py
     benchmark: docs/components/tier1_core/benchmarks/direct_context_switch_bench.py
     concept: docs/components/tier1_core/concepts/coos_concept.py
     wit: docs/components/tier1_core/wit/coos_system_contract.wit
     test: docs/qa/tier1_core/os_coos_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {CooperativeMultitasking} {GLOBAL_UseCpp23Library} {GLOBAL_UseCpp20Coroutine} {CSPCommunication} {EliminateDataRace} {GLOBAL_PeriodicTask} {GLOBAL_IdleDetection} {GLOBAL_InterruptWakeup} {NotRTOS} -->
COOSは、シングルスレッド環境向けのホーアCSPベースのグリーンスレッドOSである。C++20コルーチン（および静的配列と `fireball::flat_map_view` 等、C++23の静的確保に適合させたコンテナ語彙）を活用し、スタックレスで低オーバーヘッドなタスク切り替えを実現する。CSPメッセージで所有権を移譲する共有リソースは一時点で単一タスクだけが所有する。所有者から派生したビューやポインタを移譲後も使わないことは、呼出し側が別途守る。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {GLOBAL_ComponentHarness} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属し、システム要求定義（`requires/`）を受けて協調型タスク実行基盤およびCSPチャネル通信を提供する。

### 2.1 構成要素
<!-- traceability: {GLOBAL_ComponentHarness} {GLOBAL_IdleDetection} {META_3TierSeparation} -->
- **[`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md)**: スケジューラ。タスクのライフサイクル、READYキュー管理、実行順序制御（詳細は [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) を正本とする）。
- **`co_csp`**: 通信エンジン。チャネルベースの同期と所有権移譲（本設計書が正本）。
- **`co_mem`**: メモリマネージャ。タスク独立な静的メモリバッファプール（メモリパーティション）の管理。

COOSはTier 2ロガーに依存しない。タスク容量超過や割り込みFIFO溢れなど、OS自身の診断にはTier 1の[`printk.md`](docs/components/tier1_core/printk.md)を同期利用する。通常ログのバッファリングとアイドル時フラッシュはTier 2の`runtime_logging`が担い、COOSは`set_idle_hook`による呼出し契機だけを提供する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {GLOBAL_Policy_Memory} -->
- **`channel`**: **バッファを持たない**純粋同期ランデブーオブジェクト。値はチャネルに滞留せず、送信側タスクから受信側タスクへランデブー成立の瞬間に直接移譲される。
- **`shared_block`**: ムーブ専用の RAII 共有メモリブロック。静的プールから切り出され、右辺値参照（`&&`）によって単一所有権を保証する。
- **`coos_context`**: スケジューラ、CSP状態、メモリ情報、および割り込み時の再スケジュール要求世代を集約したグローバルコンテキスト。

### 3.2 内部ブロック図
<!-- traceability: {GLOBAL_Policy_Memory} -->
```mermaid
graph TD
    subgraph Harness["COOS Harness"]
        S_IF["scheduler"]
        C_IF["csp"]
        M_IF["memory"]
    end

    S_IF --> TCB["task"]
    C_IF --> CH["Rendezvous Channel<br/>(Zero Capacity)"]
    CH -.-> BLK["shared_block<br/>(Move-only RAII)"]
    M_IF --> PRE["Memory Partition"]
```

各サブコンポーネントおよび通信リソースは、専用アロケータが管理する領域に配置し、ソフトウェア上の所有権と割当境界を分離する。ハードウェアによるメモリ保護方式と物理領域配置は対象プラットフォームで定め、ARMv8-MではTBDとする。

### 3.3 主要なデータ定義
<!-- traceability: {GLOBAL_Policy_Memory} -->

#### タスクの予約と再利用
<!-- traceability: {META_Static_Resolution} {GLOBAL_StrictMemoryLimit} {ServiceSelfReboot} -->

[system_config.md](docs/components/tier1_core/system_config.md) §3.1 で導出した固定枠を動的割当の空きリストから除外する。予約先は構成時の結合で識別する。タスク ID の指定だけでは固定枠を使用できない。終了時は待機解除と所有資源の回収を済ませ、動的枠だけを空きリストに戻す。固定の受信タスクを登録できない場合は初期化を失敗させ、その宛先を公開しない。

#### CSPチャネル（channel）
<!-- traceability: {GLOBAL_Policy_Memory} {IPC_ZeroCopy} {OwnershipTransfer} -->
チャネル（{CSPCommunication}）は、タスク間の同期と通信を仲介するデータ構造である。ホーア CSP の定義どおり、**チャネル自身は値を保持しない**。送信側は相手が現れるまで、自身のフレーム上に転送リソースを保持する。対象には `shared_block` 等のムーブ専用オブジェクトを用いる。ランデブー成立時に、所有権を受信側へ移す。 <!-- definition: {CSPCommunication} -->

有界で安全なメモリ管理方針に従い、リソースには共有メモリアリーナから事前割り当てした実体（共有メモリスライス等）を用いる。所有権は右辺値ムーブ（`&&`）によってのみ移譲する。これはゼロコピー所有権移譲である。参照実装はチャネル生成時に転送モード（借用値またはムーブ専用値）を固定する。受信時にペイロードの実行時属性から転送方式を推測してはならない。

ムーブ専用ペイロードの sender/reply stamper と Grant/Claim は、Scheduler が対象 TCB を認証した実行コンテキストで実行する。通信層は共有メモリ所有権を直接変更しない。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 待機タスク参照 | このチャネルで待機している単一タスクへの参照。空・送信待機・受信待機の3状態を取る | タスク参照 | `task_id`（無効値で「待機なし」を表す） |
| 待機方向 | 待機タスクが送信側か受信側かの区別 | 列挙 | `NONE` / `SEND` / `RECV` |

**チャネルがバッファも待機列も持たない設計理由と不変条件**:
- **値スロット完全不在による二重所有排除 (`{CSPCommunication}`)**: {CSPCommunication}
  チャネル構造体はメッセージバッファ（値スロット）を保持しない。送信側は相手が現れるまで、コルーチンフレームに値を保持する。受信側が到着した時点で、値をフレーム間で直接手渡す（ゼロコピー所有権移譲）。チャネル満杯（overflow）や送信失敗時の複雑なロールバックは発生しない。チャネルは中間状態で値を保持しないため、チャネル機構内の二重所有と滞留メッセージは発生しない。タスク終了時の破棄やチャネル外のビューの寿命は別の所有権契約で管理する。
- **1チャネル1待機者制約とキューイングの排除 (`{CSPCommunication}`)**: {CSPCommunication}
  同一チャネルで複数の送信側または受信側が同時に待機することは、重大な設計違反（プログラミングエラー）である。違反時はエラー返却やキューイングではなく、`assert` で即時停止する。待機列を設けると、未制限な実行時メモリ確保（`malloc`/`new`）、優先度逆転、待機順序調停のロック競合が避けられない。

{Orthogonal_Design} では宛先サービス実体ごとにチャネルを静的に割り当てる。送信元のロールが異なっても宛先が同じなら共有する。[ipc_router.md](docs/components/tier1_interface/ipc_router.md) の送信受理条件で競合を検出し、最初の要求だけを COOS へ渡す。受信待ちの登録は送信とランデブーできる。COOS 内部での同方向の二重登録は引き続き設計違反とする。 <!-- definition: {Orthogonal_Design} -->

##### 受信選択の解除順序
<!-- traceability: {CSPCommunication} -->

受信選択（`select`、`{SelectDetach}`）では、受信者が担当する一つのチャネルで複数の許可送信元のいずれかとランデブーする。送信待ちがあればその一件を受け取る。空なら検査から受信待ち一件の登録まで制御を渡さない。受信者が先に待っているときは最初に受理した送信との成立時に登録を解除してから一度だけ起床する。待機中の終了では登録を解除し、起床させない。返信待ちを受信待ちとして再登録しない。 <!-- definition: {SelectDetach} -->

##### チャネル送受信動作の挙動定義
<!-- traceability: {CSPCommunication} -->
チャネルを通じたCSPメッセージ通信の基本的な制御ロジックを以下に示す。
直接コンテキストスイッチ（CSP Handoff）は、呼び出しスタックの再帰的な蓄積を防ぐ。C++20 コルーチンの**対称遷移（Symmetric Transfer）**を採用し、`await_suspend` から `coroutine_handle` を返す。これにより、スタック深度を定数 $O(1)$ に保つ。

連続直接ハンドオフ回数は `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` で制限する。上限到達後は直接遷移せず、スケジューラのメインループへ制御を戻す。

形式検証するのは、この制御復帰とモデル内の既存 READY タスクのディスパッチである。全タスクの公平性や有界な実時間応答は保証しない。

#### 同期ランデブー通信プロトコル（責務シーケンス図）
<!-- traceability: {CSP_Handoff} {OwnershipTransfer} -->
値スロット不在・直接手渡しの対称ハンドオフにおける、Sender、COOS Channel、Receiver、COOS Scheduler の相互作用と責務分離を示す。

```mermaid
sequenceDiagram
    autonumber
    actor Sender as Sender Task
    participant Ch as COOS Channel (No Buffer)
    actor Receiver as Receiver Task
    participant Sched as COOS Scheduler

    alt Receiver is already waiting
        Receiver->>Ch: channel_recv() (suspended in channel)
        Note over Receiver,Ch: Receiver is SUSPENDED_CSP
        Sender->>Ch: channel_send(value)
        Note over Sender,Ch: Rendezvous matched!
        Ch->>Receiver: Direct handoff value (sender frame -> receiver)
        alt consecutive_handoffs < FB_CONF_MAX_CONSECUTIVE_HANDOFFS
            Ch-->>Sender: Symmetric transfer target: Receiver
            Sender->>Receiver: Coroutine symmetric transfer (O(1) stack)
            Note over Receiver: Resumes execution immediately
        else consecutive_handoffs >= FB_CONF_MAX_CONSECUTIVE_HANDOFFS
            Ch-->>Sender: Reset counter & return scheduler_handle
            Sender->>Sched: Forced yield (state: READY)
            Note over Sched: Main loop return guarantee
        end
    else Receiver is absent (Sender waits)
        Sender->>Ch: channel_send(value)
        Note over Sender,Ch: Value stays on Sender frame (no copy)
        Ch-->>Sender: Return scheduler_handle
        Sender->>Sched: co_await suspend (state: SUSPENDED_CSP)
        Note over Sched: Dispatches next READY task
        Receiver->>Ch: channel_recv()
        Note over Receiver,Ch: Rendezvous matched!
        Ch->>Sender: Extract value from Sender frame (move ownership)
        alt consecutive_handoffs < FB_CONF_MAX_CONSECUTIVE_HANDOFFS
            Ch-->>Receiver: Symmetric transfer target: Sender
            Receiver->>Sender: Coroutine symmetric transfer (O(1) stack)
            Note over Sender: Resumes execution immediately
        else consecutive_handoffs >= FB_CONF_MAX_CONSECUTIVE_HANDOFFS
            Ch-->>Receiver: Reset counter & return scheduler_handle
            Receiver->>Sched: Forced yield (state: READY)
            Note over Sched: Main loop return guarantee
        end
    end
```

#### ISR 遅延起床アルゴリズム（手順アクティビティ図）
<!-- traceability: {GLOBAL_InterruptWakeup} -->
ハードウェア割り込み発生から、非ブロッキング ISR キューイング、およびスケジューラ yield 境界での安全な遅延起床までの決定論的手順を示す {ISR_Safety}。 <!-- definition: {ISR_Safety} -->

```mermaid
flowchart TD
    Start(["Hardware Interrupt Triggered"]) --> ISR["HAL ISR: interrupt_handler()"]
    ISR --> Post["Enqueue interrupt-event into fixed FIFO"]
    Post --> Gen["Advance reschedule generation if no request is pending"]
    Gen --> RetISR(["Return from Interrupt (Non-blocking)"])

    subgraph COOS Main Loop / Yield Point
        YieldPoint["Current Task reaches cooperative boundary"] --> Drain["COOS Scheduler: drain_interrupts()"]
        Drain --> CheckRing{"Is Ring Buffer empty?"}
        CheckRing -- "No (event pending)" --> Pop["Pop interrupt-event from FIFO"]
        Pop --> Lookup["Lookup vSoC task waiting for vector_id"]
        Lookup --> Handoff["Copy 5-word event into task pending slot"]
        Handoff --> Wake["Mark Target Task as READY in Ring Queue"]
        Wake --> CheckRing
        CheckRing -- "Yes" --> Snapshot["Snapshot RUNNING and READY tasks for current generation"]
        Snapshot --> SchedNext["Dispatch next READY Task via Round-Robin"]
        SchedNext --> Observe["Task records last_seen_generation and yields once"]
        Observe --> RoundDone{"All target tasks observed?"}
        RoundDone -- "No" --> SchedNext
        RoundDone -- "Yes" --> Normal["Resume normal cooperative scheduling"]
    end
    RetISR -.-> YieldPoint
```

#### CSP送受信とスケジューラ復帰の参照実装
<!-- traceability: {CSPCommunication} {CSP_Handoff} {MainLoopReturnGuarantee} -->
CSP送受信のコンセプトコードは [`coos_concept.py`](docs/components/tier1_core/concepts/coos_concept.py) を参照する。連続ハンドオフ上限とスケジューラへの復帰手順は [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) を正本とする。

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {CSP_Handoff} {DirectContextSwitch} {GLOBAL_IdleDetection} {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} {GLOBAL_InterruptWakeup} -->

COOS の動的スケジューリングおよび同期通信の基本アルゴリズムを以下に定義する。

| アルゴリズム / 機構 | 契機・条件 | 動作内容 | 目的・安全性不変条件 | 関連キーワード |
| :--- | :--- | :--- | :--- | :--- |
| **CSP Handoff** | `send`/`recv` 時に相手タスクが待機中 | スケジューラをバイパスして即座に相手タスクへ直接対称遷移 | ディスパッチオーバーヘッドの極小化 | |
| **直接コンテキストスイッチ (Direct Context Switch)** | コルーチンの対称遷移 | コールスタックを消費せず相手タスクのコルーチンハンドルへ直接ジャンプ | 2KB極小スタックでのスタックオーバーフロー完全防止 | |
| **割り込みウェイクアップ (Interrupt Wakeup)** | 外部イベント発生 | ISRは固定長ロックフリーFIFOへ汎用`interrupt-event`を投函し、保留中でなければ再スケジュール要求世代を進める。スケジューラが協調境界でドレインして待機タスクをREADY化し、対象タスクが世代を観測するまで要求を保持する | ISRクリティカルセクション極小化・mutex／スピンロック不使用（`{ISR_Safety}`） | {ISR_Safety} |
| **Idle Detection** | 全タスクがBLOCKEDかつイベントキュー空 | 登録済み `idle_hook` コールバック群を専用Idleタスクとして呼び出す（呼び出し先の内部状態・トリガー条件には関与しない） | CPU省電力化および低優先度保守タスクの安全実行 | |
| **Memory Management** | タスク生成時 | コンパイル時固定プールから独立したメモリパーティションを切り出して貸与 | タスク間ヒープ干渉の物理排除 | |

- **CSP Handoff (直接スイッチ)**: `send`/`recv` 時に相手タスクが既に待機状態であった場合、スケジューラを介さず即座に相手タスクへ実行権を移譲する。
- **直接コンテキストスイッチ (Direct Context Switch)**: コルーチンの対称遷移（Symmetric Transfer）により、コールスタックを消費せずに相手タスクのコルーチンハンドルへ直接ジャンプする。OSスケジューラのキュー処理オーバーヘッドを完全にバイパスし、極小スタック（2KB）環境下でもスタックオーバーフローを起こさない決定論的 $O(1)$ スイッチを実現する。実測は [`direct_context_switch_bench.py`](docs/components/tier1_core/benchmarks/direct_context_switch_bench.py) を参照。
  - **割り込みウェイクアップ (Interrupt Wakeup)**: 外部イベントの発生時に、ISR は `notify_interrupt(interrupt-event)` を呼び出す。この関数は固定長ロックフリー FIFO へ原因レコードを投函する。
    **実装の勘所と設計理由 (`{ISR_Safety}`)**: ISR コンテキストでは、タスク状態や優先度キューを直接変更しない。ISR で mutex やスピンロックを取得すると、割り込み無効化区間が延びる。これにより、最高優先度割り込みの応答レイテンシが劣化する。
    ISR はロックを取得せず、原因レコードを FIFO へ公開する。スケジューラは各協調境界（`run_step` 開始時）で `drain_interrupts` を実行する。この時点で初めて、`vector_id` に対応する vSoC ランタイム待機タスクへ 5 ワードのイベント本体を移す。対象タスクを READY 状態へ遷移させ、実行可能キューの末尾へ投入する。
    COOS は vIRQ 階層を評価せず、ゲスト関数も呼び出さない。FIFO が満杯の場合、待機先が未登録の場合、または待機先への引渡しが拒否された場合はイベントをドロップし、ドロップ数を記録する。FIFO溢れの診断はTier 1 [`printk.md`](docs/components/tier1_core/printk.md)へ直接出力する。要求が保留中に到着したイベントは同じ世代へ集約する。FIFO 上の原因レコードは個別に処理する。
- **Idle Detection**: 全ての実行中タスクがブロック状態にあり、かつイベントキューが空（割り込みや外部イベントによる起床待ちのみ）の場合にアイドル状態と判定する。この条件が成立した時のみ、登録済みの `idle_hook` コールバック群をREADYリング外の専用Idleタスクとして呼び出す。個々のコールバック（ログフラッシュ等）が実際にいつ・何を処理するかはコールバック側の内部実装事項であり、COOS はそれを規定・関知しない（登録・起動機構のみを提供する）。ログフラッシュの具体的なトリガー条件は `runtime_logging` を正本とする。
- **Memory Management**: タスク生成時に独立したメモリパーティションを割り当てる。

##### コンセプトコード参照 (Reference Concept Implementation)
<!-- traceability: {CSPCommunication} {CooperativeMultitasking} -->

実行可能なコンセプトコードとその検証範囲は [`coos_concept.py`](docs/components/tier1_core/concepts/coos_concept.py) を参照する。COOS固有の条件と不変条件は本書で定義する。

### 4.2 状態遷移図 (SMD: COOS システムレベル)
<!-- traceability: {CSP_Handoff} {DirectContextSwitch} {GLOBAL_IdleDetection} {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} {META_RecoveryStrategy} {FaultTolerant} {ResourceLifecycle} -->

COOS 全体のシステムレベル状態遷移を以下に示す。各タスクのブロック要因ごとの詳細な状態遷移については **[os_scheduler.md](docs/components/tier1_core/os_scheduler.md)** の状態遷移図（Scheduler視点）を正本とする。

```mermaid
stateDiagram-v2
    [*] --> Uninitialized

    Uninitialized --> Operational: init-scheduler() success

    state Operational {
        [*] --> Ready
        Ready --> RunningTask: spawn() / scheduler_dispatch
        RunningTask --> Ready: yield() / next task scheduled
        RunningTask --> RunningTask: CSP Handoff / Direct Context Switch (Direct Switch)
        RunningTask --> Idle: all tasks BLOCKED / idle_hook triggered
        Idle --> Ready: event / interrupt / timeout
    }

    Operational --> Recovery: task panic / error detected / hardware fault
    Recovery --> Operational: recovery complete / reset task queue
    Recovery --> Shutdown: unrecoverable error

    Operational --> Shutdown: shutdown() / cleanup
    Shutdown --> [*]: system halt
```

**システム状態の説明:**
- **Uninitialized**: COOS 初期化前
- **Operational**: 正常稼働の複合状態。
  - **Ready**: 実行可能タスクが存在し、ディスパッチ待ちの状態。
  - **Running Task**: 1つ以上のタスクが実行中。各タスクは独立メモリプール（`GLOBAL_IndependentHeap`）から論理的に切り出された固定サイズメモリ内に完全に隔離され、実行が保護される。
  - **Idle**: 全タスクが BLOCKED で、イベント待ちの状態。アイドルフック実行時は追加のメモリ消費は発生しない。
- **Recovery**: タスク障害（panic、メモリ保護例外等）が発生し、安全な状態への復旧処理中である。リカバリー戦略の分類との対応は次のとおりである。`Recovery --> Operational`（recovery complete）は監督者が当該タスクの回収と復旧または局所停止を確認したことを表す。`Recovery --> Shutdown`（unrecoverable error）はカーネルレベルの回復不能な `panic`（全タスク停止、クラッシュダンプ出力、フェイルセーフ停止）に相当し、`ignore`/`retry` では継続不能と判定された場合のみ到達する。個別サービスの再起動上限到達（サービス単位の `panic`）は `system_service.md` の障害非伝播（`crash_does_not_propagate`）に従い、当該サービスタスクの停止に留め、他正常サービスを停止させない。ゲスト以外のタスク例外後は、監督者の明示的な復旧完了（またはゲストの `recover` / `reset` / 正常完了）まで `Recovery` 状態を保持する。
- **Shutdown**: システム終了処理中であり、静的リソースを解放する。`panic` が要求するフェイルセーフ停止の完了状態である。

### 4.3 タスク状態遷移図 (SMD: Task ライフサイクル概要)

個別タスクの大域的なライフサイクル概要を以下に示す。`Blocked` はCSP・イベント・割り込み待機を集約した概念上の状態である。期限待機は期限を個別に管理する`BlockedTimer`として示す。各状態の詳細な遷移条件・トリガーは [os_scheduler.md](docs/components/tier1_core/os_scheduler.md) の状態遷移図を正本とする。

```mermaid
stateDiagram-v2
    [*] --> NotCreated

    NotCreated --> Ready : spawn_and_enqueue

    Ready --> Running : scheduler_dispatch
    Running --> Ready : yield_to_tail / forced_yield (Handoff Limit)

    Running --> Blocked : block_on_ipc / block_on_event / block_on_interrupt
    Running --> BlockedTimer : wait_until(deadline_ns)
    Blocked --> Running : csp_handoff (Direct Context Switch)
    Blocked --> Ready : event_dispatched / interrupt_notified
    Blocked --> Terminated : task_killed / remove_wait_registrations
    BlockedTimer --> Ready : deadline_reached
    BlockedTimer --> Terminated : task_killed / clear_deadline

    Running --> Terminated : task_exit

    Terminated --> [*] : destroyed
```

**タスク状態の説明:**
- **Not Created**: タスク未生成の状態。
- **Ready**: 実行可能であり、スケジューラのREADYキューに登録されている状態。
- **Running**: 現在CPUを占有して実行中のコルーチンタスク。
- **Blocked**: 以下のいずれかの要因により実行を中断し、待機中キューに登録されている状態（個別の遷移条件・トリガーは `os_scheduler.md` を正本とする）。
  - **Wait CSP**: チャネル通信（Send/Recv）の相手タスクが到着するのを待機。
  - **Wait Event**: 非同期イベント（システムコールやIPC応答）の到着を待機。
  - **Wait Interrupt**: 汎用`interrupt-event`（ISRによる`notify_interrupt`）を待機。
- **Terminated**: タスクが実行対象から外れ、待機登録とコルーチンが破棄された状態。[system_service.md](docs/components/tier1_interface/system_service.md) §4.1 の正常停止では同期送信待ちのサービスを強制終了しない。この状態への `task_killed` は待機解除前に不変条件違反として拒否し、`panic` を適用する。その他の対象では自然終了に加え、`Blocked` または `SUSPENDED_CSP` のタスクを `task_killed` で終了できる。未完了の IPC があるときは [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 に従って取消し処理を呼ぶ。終了通知に伴う残存資源の回収が済むまで同じ ID を別タスクに割り当てない。終了時はチャネルの待機登録、割り込み待機登録を解除する。未登録IDまたは終了済みタスクへの要求は `false` を返し、現在実行中など対象条件を満たさない状態はアサーションで拒否する。

## 5. インターフェース定義

### 5.1 インターフェース設計
<!-- traceability: {META_StaticDI} -->
各コンポーネントの公開仕様を定義する。

#### 5.1.1 `coos_harness` (システムハーネス)
<!-- traceability: {META_StaticDI} {GLOBAL_ComponentHarness} -->
COOSが使う依存先の具象型を集約する静的ハーネス型。Conceptsで必要な契約をコンパイル時に検査し、テスト時は代替ハーネス型を選べる。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| スケジューラ | COOSが直接利用するタスク実行順序の契約 | ハーネスの具象型引数 | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) |
| 通信エンジン | COOSが直接利用するタスク間CSP通信の契約 | ハーネスの具象型引数 | `co_csp` |
| メモリ管理 | COOSが直接利用するタスク固有静的パーティションの貸与・返却契約 | ハーネスの具象型引数 | `co_mem` |

###### ハーネスによる依存性注入パターン
<!-- traceability: {GLOBAL_ComponentHarness} -->
COOSが直接利用する3つの依存型だけを `coos_harness` に集約する。コンポジションルートが具象型を選び、そのハーネス型をCOOSの型引数に指定する。Conceptsが必要な操作をコンパイル時に検査する。実行時の依存探索、型選択、仮想呼出しを行わず、依存解決による実行時オーバーヘッドを持たない。

依存解決の共通方針は [`dependency_resolution.md`](docs/architecture/dependency_resolution.md) を正本とする。

型の結線形を `coos_harness<Scheduler, CspEngine, MemoryManager>`、COOS側の受け取り形を `Coos<Harness>` とする。これは静的注入の型関係を示す概念表記である。テストでは同じ契約を満たす別のハーネス型をコンパイル時に選ぶ。

#### 5.1.2 サブコンポーネント・インターフェース (C++23)
<!-- traceability: {META_StaticDI} -->

C++23/20 コルーチンおよび静的アロケーションを前提とした、サブコンポーネントのC++ API定義を示す。

##### 1. 所有権管理 `shared_block` (RAII ムーブセマンティクス)
<!-- traceability: {GLOBAL_Policy_Memory} {IPC_ZeroCopy} {OwnershipTransfer} -->
タスク間で受け渡す共有メモリブロックは、動的ヒープを使用せず、ムーブ専用 RAII 型 `shared_block` で所有する。コピーコンストラクタとコピー代入演算子を削除し、CSPチャネルの送受信で右辺値参照（`&&`）を要求すると、同じ所有ハンドルを複製する誤りをコンパイル時に防げる。これはC++実装が満たす目標API契約である。ムーブ元から取得済みのビューやポインタの寿命までは型だけで制約できないため、移譲後のアクセス禁止も契約に含める。

```cpp
namespace fireball {

// ムーブセマンティクスのみを許可するRAII共有メモリリソース
class shared_block {
 public:
  shared_block() noexcept = default;
  shared_block(const shared_block&) = delete;
  shared_block& operator=(const shared_block&) = delete;
  shared_block(shared_block&& other) noexcept;
  shared_block& operator=(shared_block&& other) noexcept;
  ~shared_block() noexcept;  // スコープ終了時に自動解放 (TEST-MEM-11)

  [[nodiscard]] auto shm_id() const noexcept -> uint32_t;
  [[nodiscard]] auto size() const noexcept -> uint32_t;
  [[nodiscard]] auto data() noexcept -> std::span<uint8_t>;
  // IPC の送信確約時にスケジューラが Revoke し、元のラッパーを無効化する。

 private:
  uint32_t shm_id_{0xFFFFFFFF};
  std::span<uint8_t> data_{};
};

}  // namespace fireball
```

##### 2. 公開 API インターフェース

| コンポーネント | C++ API プロトタイプ定義 | 説明 |
| :--- | :--- | :--- |
| `scheduler` | `auto spawn(void(*task_entry)(void*), void* arg) -> result<task_id_t, scheduler_error>;`<br>`auto yield() -> void;`<br>`auto exit() -> void;`<br>`auto set_idle_hook(void(*hook)()) -> void;`<br>`auto wake_up_direct(task_id_t task) -> void;`<br>`auto notify_interrupt(interrupt_event event) -> void;` | タスクの生成・一時譲渡・終了およびアイドル時コールバックの設定。`wake_up_direct` はCSP Handoffによる即時起床用、`notify_interrupt` はISRコンテキストから固定長FIFOへ汎用原因レコードを投函する用。動的確保は行わず、静的プールからTCBスロットを割り当てる。 |
| `csp` | `template <typename T = shared_block>`<br>`auto send(channel_id_t chan, T&& val) -> coos::task_coroutine;`<br>`template <typename T = shared_block>`<br>`auto receive(channel_id_t chan) -> coos::task_coroutine_recv<T>;` | チャネル経由の同期メッセージ送受信。右辺値参照（`&&`）による完全なムーブセマンティクス（ゼロコピー所有権移譲、`{IPC_ZeroCopy}` `{OwnershipTransfer}`）を行う。具象型としては `shared_block`や `ipc_message` を渡す。 |
| `memory` | `auto acquire_task_heap() -> result<partition_slice, memory_error>;`<br>`auto release_task_heap() -> result<void, memory_error>;`<br>`template <class T> auto acquire_slot() -> result<pool_ref<T>, memory_error>;`<br>`template <class T> auto release_slot(pool_ref<T> ref) noexcept -> void;` | COOS がスケジューラの実行中タスクへ貸与する、タスク固有の静的メモリパーティション（タスクヒープ）の貸与・返却。**汎用ヒープ API ではない**: 任意サイズ確保も汎用ポインタも提供せず、コンパイル時に確定した固定長パーティションと型付きプールスロットのみを扱う。`partition_slice` は基点アドレス・サイズ・所有タスクを持つ非所有ビュー相当、`pool_ref<T>` は静的プール内スロットへの型付きハンドルである。 `{GLOBAL_Policy_Memory}` `{META_NoStdVector}` |

## 6. 制約達成の方策

COOSは固定容量のタスク・チャネル資源を使い、実行時の動的確保を行わない。協調境界を持たないタスクの強制プリエンプションや実時間応答上限は保証しない。容量の正本は [system_config.md](docs/components/tier1_core/system_config.md) と要求仕様である。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

<!-- traceability: {CSP_Handoff} {GLOBAL_UseCpp20Coroutine} -->

| 不変条件 | 説明 | 検証方法 |
| :--- | :--- | :--- |
| **ランデブー局所モデルの違反状態不在** | 単一の送受信組が一致する抽象遷移に、モデルが明示する deadlock 状態が存在しないこと。多チャネルの依存グラフやクライアント・サーバ規律による循環待ち不在はこのモデルでは証明しない。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`AG(Not(deadlock))` ➔ True) |
| **相手到着後のランデブー完了** | 送受信タスクは相手が到着するまで待機し続けてよい。一致する相手が実行された後、モデル内でランデブーが完了して待機タスクが再開すること。タスク公平性・相手到着の有限性は対象外。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 条件付き進行性検証 |
| **二重所有不在** | 所有権アトミック移譲により、同一チャネルを複数タスクが同時に所有しないこと。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`AG(Not(double_owned))` ➔ True) |
| **ハンドオフ上限到達後の制御復帰** | 上限到達後に直接ハンドオフを続けず、モデル内でスケジューラのメインループへ制御を戻すこと。実時間応答や全タスクの公平性は対象外。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 進行性検証 (`handoff_limit_forces_scheduler_return`) |
| **上限時の初期化と末尾再配置** | 上限到達時にハンドオフ回数を初期化し、相手タスクを READY キュー末尾へ積むこと。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`handoff_limit_resets_counter_and_queues_target_at_tail`) |
| **既存 READY タスクのディスパッチ** | 上限到達時点ですでに READY キューにいたタスクが、対象タスクより前にディスパッチされることをモデル内で確認する。後続の実行時間や全タスクの公平性は対象外。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 進行性検証 (`handoff_limit_dispatches_preexisting_ready_peer`) |
| **割り込み世代観測の完了条件** | 割り込み世代は対象タスクが協調境界で観測した後に完了すること。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`interrupt_generation_completes_after_target_observation`) |
| **期限待機起床と READY 非ブロック** | 時刻待機タスクは期限後にのみ再開し、待機中でも READY タスクが先に進行できること。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性・活性検証 (`timer_resume_requires_expiry`, `timed_wait_eventually_resumes`, `ready_peer_runs_while_another_task_waits_for_time`) |
| **状態一貫性** | タスク状態 (READY/BLOCKED/SUSPENDED) が各操作後も整合していること。 | 直交表（ケース1-8） |

COOS チャネルとスケジューラの並行・活性領域は [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) をモデル検査の正本とする。通常モデルと `guards=False` 変異の双方を実行し、各性質が保護条件の無効化で反証されることを確認する。

### 7.2 直交表: CSP通信と状態遷移
<!-- traceability: {CSP_Handoff} {GLOBAL_InterruptWakeup} -->

チャネル通信時のタスク状態とスケジューラの挙動を検証する。チャネル通信はバッファを持たない同期ランデブー方式であるため、状態は「待機者なし / 送信待機 / 受信待機」の3値のみを取り、バッファ満杯（Full）ケースは存在しない。割り込み通知はイベント駆動型として扱われる。

| ケース | 自タスク要求 | チャネル待機者 | 相手状態 | 期待される動作 (自) | 期待される動作 (他) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | SEND | なし | - | `SUSPENDED_CSP` へ遷移。値は自フレームに保持したまま | (なし) |
| 2 | SEND | 受信待機 (RECV) | `SUSPENDED_CSP` | **READY へ遷移** | **READY へ遷移し、値の所有権を取得** |
| 3 | RECV | なし | - | `SUSPENDED_CSP` へ遷移 | (なし) |
| 4 | RECV | 送信待機 (SEND) | `SUSPENDED_CSP` | **READY へ遷移し、値の所有権を取得** | **READY へ遷移。自フレームの値は無効化** |
| 5 | SEND | 送信待機 (SEND) | `SUSPENDED_CSP` | **設計上到達不能**（1チャネル1待機者。複数送信者はチャネル分割で表現する） | - |
| 6 | RECV | 受信待機 (RECV) | `SUSPENDED_CSP` | **設計上到達不能**（同上） | - |
| 7 | ハンドオフ上限到達 | 受信/送信待機 | `SUSPENDED_CSP` | **READY へ遷移し、対称遷移せずスケジューラへ復帰** | **READY へ遷移し READY キュー末尾へ** |
| 8 | ISR通知 | - | `SUSPENDED_CSP`/`READY` | (継続) | **INT イベント投入 → EventLoop で処理 → 待機中なら READY へ遷移** |

**注1**: ケース5・6は仕様上の不可能ケースであり、実装では `assert` により検出する。到達した場合は「1チャネルに複数の同方向待機者を作った」という設計違反を意味する。

**注2**: ケース7は `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` 到達時の挙動であり、`{MainLoopReturnGuarantee}` が検証するモデル内の制御復帰に対応する。タスクの実行時間や協調yieldの有無はこの検証対象に含まれない。 <!-- definition: {MainLoopReturnGuarantee} -->

**注3**: ケース8では、割り込みハンドラ（ISR）がタスク状態を直接変更せず、代わりに INT イベントをイベントキューに投入する。スケジューラ/イベントループが INT イベントを取り出し、対象タスクを READY へ遷移させる。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
