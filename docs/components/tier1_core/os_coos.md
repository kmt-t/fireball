# 協調型OS COOS コンポーネント設計書 {VERIFY_FORMAL} {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     formal: experiments/model_checking/models/coos_channel_model.py
     benchmark: experiments/tssim/benchmarks/direct_context_switch_bench.ts
     implementation: experiments/tssim/src/tier1_core/coos.ts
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

管理側はタスク生成時に受信先を割り当てる。COOS は担当先との結合を TCB の寿命に限定し、同じ宛先への二重割当てを登録前に検出する。受信先のないタスクも生成できる。終了時に待機と取引を処理してから結合を破棄し、同じタスク ID の後継には引き継がない。受信時の検査は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) のメッセージ受信に従う。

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

<!-- traceability: {CSPCommunication} {CSP_Handoff} {MainLoopReturnGuarantee} -->
連続直接ハンドオフの回数と復帰手順は [os_scheduler.md](docs/components/tier1_core/os_scheduler.md) §4.1 に従う。下図は通常の CSP の両到着順を示す。同期 IPC の要求元は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の応答または取消しまで待機する。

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

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {CSP_Handoff} {DirectContextSwitch} {GLOBAL_IdleDetection} {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} {GLOBAL_InterruptWakeup} -->

COOS はタスクを強制的に切り替えない。yield、ブロック、直接ハンドオフ、終了を挟まない間は、同じタスクが実行を続ける。同期呼出し先から管理操作に再入することは、この性質だけでは排除できない。

この間に同期再入もない範囲を逐次実行区間とする。区間内では ISR がタスク側の管理状態を変更しないため、自分で変更しない限り、その状態に基づく判定を反映まで使える。この性質を使う側は、判定から反映までの呼出経路について、コールバックを含めて再入がないことを示す。インターフェースの設計方針だけではこの前提を満たさない。再入を排除できない呼出しをまたぐ場合は、復帰時の状態で判断する。

割り込み FIFO、破棄件数、保留ビット、要求世代、ISR の診断出力や時刻はこの保証の対象外である。

| アルゴリズム / 機構 | 契機・条件 | 動作内容 | 目的・安全性不変条件 | 関連キーワード |
| :--- | :--- | :--- | :--- | :--- |
| **CSP Handoff** | 通常のランデブーで直接遷移が許される | 待機相手を READY 列に挿入せず次の実行先にする | ディスパッチオーバーヘッドの極小化 | {CSP_Handoff} |
| **直接コンテキストスイッチ (Direct Context Switch)** | コルーチンの対称遷移 | コールスタックを消費せず相手タスクのコルーチンハンドルへ直接ジャンプ | 2KB のスタックで遷移の反復によるスタック消費の累積を防ぐ | {DirectContextSwitch} |
| **割り込みウェイクアップ (Interrupt Wakeup)** | 外部イベント発生 | ISRは固定長ロックフリーFIFOへ汎用`interrupt-event`を投函し、保留中でなければ再スケジュール要求世代を進める。スケジューラが協調境界でドレインして待機タスクをREADY化し、対象タスクが世代を観測するまで要求を保持する | ISRクリティカルセクション極小化・mutex／スピンロック不使用（`{ISR_Safety}`） | {ISR_Safety} |
| **Idle Detection** | 全タスクがBLOCKEDかつイベントキュー空 | 登録済み `idle_hook` コールバック群を専用Idleタスクとして呼び出す（呼び出し先の内部状態・トリガー条件には関与しない） | CPU省電力化および低優先度保守タスクの安全実行 | |
| **Memory Management** | タスク生成時 | コンパイル時固定プールから独立したメモリパーティションを切り出して貸与 | タスク間ヒープ干渉の物理排除 | |

- **割り込みウェイクアップ (Interrupt Wakeup)**: 外部イベントの発生時に、ISR は `notify_interrupt(interrupt-event)` を呼び出す。この関数は固定長ロックフリー FIFO へ原因レコードを投函する。
    **実装の勘所と設計理由 (`{ISR_Safety}`)**: ISR コンテキストでは、タスク状態や優先度キューを直接変更しない。ISR で mutex やスピンロックを取得すると、割り込み無効化区間が延びる。これにより、最高優先度割り込みの応答レイテンシが劣化する。
    ISR は COOS 所有の固定長 FIFO に 5 ワードの原因レコードを投函する。満杯なら新着を拒否し、既存レコードと世代を変えずに破棄数を増やし、Tier 1 [printk.md](docs/components/tier1_core/printk.md) に記録する。投函成功はゲスト処理の完了を意味しない。
    COOS は [os_scheduler.md](docs/components/tier1_core/os_scheduler.md) の協調境界で新着分を振り分ける。待機タスクの有無は受付条件に含めない。投函後にタスクにもゲストにも配送先がなければ、受付成功を維持したまま通常の破棄として計数する。COOS は vIRQ 階層を評価しない。

    タスクの起床時は既存の TCB スロットに 1 件を保留する。タスクが取得してスロットを空にした時点で処理責任が移る。未取得のままタスクが終了した場合は、終了理由を問わず COOS がその 1 件を計数して破棄する。再配送せず、同じ ID の次のタスクにも渡さない。取得後の終了では計数しない。ゲストに引き渡した後の配送結果はゲスト受領側の責任とする。

    各境界で次の保存則が成立する。

    - TCB 格納累計 = TCB 保留数 + タスク取得数 + 取得前破棄数
    - 受付試行数 = FIFO 内件数 + TCB 保留数 + タスク取得数 + ゲスト引渡し数 + COOS 破棄数

    COOS 破棄数は満杯時の拒否、FIFO 内での破棄、TCB 格納後の取得前破棄の合計である。FIFO 内件数はゲスト向け保留分と未分類分の和で、両者を合わせて `FB_CONF_INTERRUPT_QUEUE_SIZE` 以下とする。[InterruptFIFO.lean](experiments/lean4/Fireball/Tier1/Core/InterruptFIFO.lean) の `InterruptFIFO.conservation` と `InterruptFIFO.through_acquisition` は空の初期状態から任意の操作列について格納累計の内訳、容量上限、取得までの保存則を示す。`InterruptFIFO.terminate_once` と `InterruptFIFO.acquired_then_terminate` は終了処理の重複と取得後の終了で破棄数が増えないことを示す。証明用の累積件数を全て実装に保持する必要はない。

- **Idle Detection**: 全ての実行中タスクがブロック状態にあり、かつイベントキューが空（割り込みや外部イベントによる起床待ちのみ）の場合にアイドル状態と判定する。この条件が成立した時のみ、登録済みの `idle_hook` コールバック群をREADYリング外の専用Idleタスクとして呼び出す。個々のコールバック（ログフラッシュ等）が実際にいつ・何を処理するかはコールバック側の内部実装事項であり、COOS はそれを規定・関知しない（登録・起動機構のみを提供する）。ログフラッシュの具体的なトリガー条件は `runtime_logging` を正本とする。
- **Memory Management**: タスク生成時に独立したメモリパーティションを割り当てる。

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

    Operational --> Shutdown: unrecoverable kernel panic
    Operational --> Shutdown: shutdown() [services retired and ISRs quiescent] / cleanup
    Shutdown --> [*]: system halt
```

**システム状態の説明:**
- **Uninitialized**: COOS 初期化前
- **Operational**: 正常稼働の複合状態。
  - **Ready**: 実行可能タスクが存在し、ディスパッチ待ちの状態。
  - **Running Task**: 高々 1 つのタスクが実行中（協調型・単一スレッド実行）。各タスクは独立メモリプール（`GLOBAL_IndependentHeap`）から論理的に切り出された固定サイズメモリ内に完全に隔離され、実行が保護される。
  - **Idle**: 全タスクが BLOCKED で、イベント待ちの状態。アイドルフック実行時は追加のメモリ消費は発生しない。
  - **タスク障害**: COOS は稼働を続ける。障害タスクの待機登録を解除し、関係する未完了 IPC を既存の終了手順で取り消してから、当該実体の終了を一度だけ通知する。健全なタスクの実行待ち列を初期化しない。タスク本体から漏れた例外は [printk.md](docs/components/tier1_core/printk.md) の診断イベントにタスク ID を記録する。
- **Shutdown**: 管理側からの全体停止要求またはカーネルがシステム全体の安全を保証できない場合に遷移する。回復不能なカーネルの `panic` では全タスク停止、クラッシュダンプ出力、フェイルセーフ停止を行う。

全体の正常終了では、管理側が [system_service.md](docs/components/tier1_interface/system_service.md) の正常終了手順を完了し、割り込み発生源が無効で実行中の ISR がない状態にする。サービスの終了要求だけでは割り込みを止めない。終了に必要な通知を受け取れるようにする。停止完了の期限は設けない。

この条件がそろった協調境界で、COOS は TCB の未取得分と FIFO の残件を各 1 回計数して回収し、再スケジュール要求を解除して `Shutdown` に遷移する。以後は終了処理を繰り返しても状態を変えない。終了後の `notify_interrupt` 呼出しはプログラムのバグである。終了判定は割り込み発生源の停止手順に置き、実機の ISR は投函ごとに COOS の状態を検査しない。

終了通知を受けた管理側が、対象の復旧または局所停止を判断する。いずれの判断も COOS 全体の状態を変更しない。ある実行主体の正常完了や復旧で、別の実行主体の障害を解除しない。

[Coos.lean](experiments/lean4/Fireball/Tier1/Core/Coos.lean) の `Coos.fault_removes_task` と `Coos.peer_survives_faults` は、IPC 取消し後のタスク除去について、障害実体の実行資格の消失と、他の実行可能タスクの実行資格の保存を示す。実際の終了通知と後続ディスパッチは [os_coos_test_spec.md](docs/qa/tier1_core/os_coos_test_spec.md) の TEST-COOS-17 で検査する。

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
- **Terminated**: タスクが実行対象から外れ、待機登録とコルーチンが破棄された状態。[system_service.md](docs/components/tier1_interface/system_service.md) §4.1 の正常停止では同期送信待ちのサービスを強制終了しない。この状態への `task_killed` は待機解除前に不変条件違反として拒否し、`panic` を適用する。その他の対象では自然終了に加え、`Blocked` または `SUSPENDED_CSP` のタスクを `task_killed` で終了できる。未完了の IPC があるときは [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 に従って取消し処理を呼ぶ。終了通知に伴う残存資源の回収が済むまで同じ ID を別タスクに割り当てない。終了時はチャネルの待機登録、割り込み待機登録を解除する。未登録 ID または終了済みタスクへの要求は `scheduler-error::task-not-found`（TS `terminateTask` は `err("task_not_found")`）を返し、現在実行中など対象条件を満たさない状態はアサーションで拒否する。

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

他コンポーネントとの境界契約および共有型（`interrupt-event`, `scheduler-error`, `recovery-strategy-category`, `operation-result`, `csp.get-channel-state`, `scheduler.yield-task`, `scheduler.notify-interrupt`, `scheduler.trigger-idle`）は [coos_system_contract.wit](docs/components/tier1_core/wit/coos_system_contract.wit) を正本とする。C++20 コルーチン（`send`/`receive`）やテンプレート（`acquire_slot`/`release_slot`）は WIT で直接表現できないため C++ 専用インターフェースとして提供する。

| コンポーネント | C++ API プロトタイプ定義 | 説明 |
| :--- | :--- | :--- |
| `scheduler` | `auto spawn(const char* name, void(*task_entry)(void*)) -> result<task_id_t, scheduler_error>;`<br>`auto spawn_task(task&& t) -> result<task_id_t, scheduler_error>;`<br>`auto terminate(task_id_t task) -> result<void, scheduler_error>;`<br>`auto yield() -> void;`<br>`auto exit() -> void;`<br>`auto set_idle_hook(void(*hook)()) -> void;`<br>`auto notify_interrupt(interrupt_event event) -> bool;` | タスクの生成（`spawn` / `spawn_task`）・終了（`terminate`）・一時譲渡（WIT `yield-task`）・アイドル時フックの登録（`trigger-idle` で発火）、および ISR コンテキストから固定長 FIFO へ汎用原因レコードを投函する `notify_interrupt`。動的確保は行わず、静的プールから TCB スロットを割り当てる（直接起床やハンドオフ制御は内部機構として実装）。 |
| `csp` | `template <typename T = shared_block>`<br>`auto send(channel_id_t chan, T&& val) -> coos::task_coroutine;`<br>`template <typename T = shared_block>`<br>`auto receive(channel_id_t chan) -> coos::task_coroutine_recv<T>;`<br>`template <typename T = shared_block>`<br>`auto select(std::span<const channel_id_t> chans) -> coos::task_coroutine_recv<T>;` | チャネル経由の同期メッセージ送受信および複数チャネル待機（TS `cspRecv` / `cspSelect` に対応）。右辺値参照（`&&`）による完全なムーブセマンティクス（ゼロコピー所有権移譲、`{IPC_ZeroCopy}` `{OwnershipTransfer}`）を行う。具象型としては `shared_block` や `ipc_message` を渡す。 |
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
| **二重所有不在** | ハンドオフの前後で同一チャネルを複数タスクが同時に所有しないこと。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`AG(Not(double_owned))` ➔ True) |
| **ハンドオフ上限到達後の制御復帰** | 上限到達後に直接ハンドオフを続けず、モデル内でスケジューラのメインループへ制御を戻すこと。実時間応答や全タスクの公平性は対象外。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 進行性検証 (`handoff_limit_forces_scheduler_return`) |
| **上限時の初期化と末尾再配置** | 上限到達時にハンドオフ回数を初期化し、相手タスクを READY キュー末尾へ積むこと。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`handoff_limit_resets_counter_and_queues_target_at_tail`) |
| **既存 READY タスクのディスパッチ** | 上限到達時点ですでに READY キューにいたタスクが、対象タスクより前にディスパッチされることをモデル内で確認する。後続の実行時間や全タスクの公平性は対象外。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 進行性検証 (`handoff_limit_dispatches_preexisting_ready_peer`) |
| **割り込み世代観測の完了条件** | 割り込み世代は対象タスクが協調境界で観測した後に完了すること。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性検証 (`interrupt_generation_completes_after_target_observation`) |
| **期限待機起床と READY 非ブロック** | 時刻待機タスクは期限後にのみ再開し、待機中でも READY タスクが先に進行できること。 | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) CTL 安全性・活性検証 (`timer_resume_requires_expiry`, `timed_wait_eventually_resumes`, `ready_peer_runs_while_another_task_waits_for_time`) |
| **状態一貫性** | タスク状態 (READY/BLOCKED/SUSPENDED) が各操作後も整合していること。 | 直交表（ケース1-8） |

COOS チャネルとスケジューラの並行・活性領域は [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) をモデル検査の正本とする。通常モデルと `guards=False` 変異の双方を実行し、各性質が保護条件の無効化で反証されることを確認する。

| 補完検証（Lean 4） | モデルの範囲（前提・証明済み結論） | テストで確認 |
| :--- | :--- | :--- |
| **区間非再入・割込み分離** | [Execution.lean](experiments/lean4/Fireball/Tier1/Core/Execution.lean) の `same_actor`、`callback_effect`、`reentrant_stop`、`project_interval`、`irq_gap`、`irq_valid`。タスク切替なし区間・再入なし仮定のもとで管理状態更新と割込み投函の独立性を証明（再入禁止は上位手順で保証） | `TEST-COOS-*`、割込み経路テストで確認 |
| **障害分離・連続ハンドオフ** | [Coos.lean](experiments/lean4/Fireball/Tier1/Core/Coos.lean) の `fault_removes_task`、`peer_survives_faults`、`streak_mod`、`handoff_order`。IPC 取消し後の障害タスク除去が健全タスクの実行資格を保ち、割込み・通常復帰のない連続ランデブーで上限超過時に相手を READY 末尾へ移すことを証明（スケジューラ全体の公平性は対象外） | [os_coos_test_spec.md](docs/qa/tier1_core/os_coos_test_spec.md) の `TEST-COOS-06`、`TEST-COOS-07`、`TEST-COOS-17` で確認 |
| **割込み FIFO 保存則** | [InterruptFIFO.lean](experiments/lean4/Fireball/Tier1/Core/InterruptFIFO.lean) の `conservation`、`through_acquisition`、`terminate_once`、`acquired_then_terminate`。満杯拒否・未配送破棄・TCB 未取得破棄の累積保存則と重複終了非増加を証明 | [coos.ts](experiments/tssim/src/tier1_core/coos.ts) および `TEST-COOS-*`、`TEST-SCHED-*` で確認 |

### 7.2 直交表: CSP通信と状態遷移
<!-- traceability: {CSP_Handoff} {GLOBAL_InterruptWakeup} -->

チャネル通信時のタスク状態とスケジューラの挙動を検証する。チャネル通信はバッファを持たない同期ランデブー方式であるため、状態は「待機者なし / 送信待機 / 受信待機」の3値のみを取り、バッファ満杯（Full）ケースは存在しない。割り込み通知はイベント駆動型として扱われる。

| ケース | 自タスク要求 | チャネル待機者 | 相手状態 | 期待される動作 (自) | 期待される動作 (他) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | SEND | なし | - | `SUSPENDED_CSP` へ遷移。値は自フレームに保持したまま | (なし) |
| 2 | SEND | 受信待機 (RECV) | `SUSPENDED_CSP` | **READY へ遷移** | **READY へ遷移し、値の所有権を取得** |
| 3 | RECV | なし | - | `SUSPENDED_CSP` へ遷移 | (なし) |
| 4 | RECV | 送信待機 (SEND) | `SUSPENDED_CSP` | **READY へ遷移し、値の所有権を取得** | **READY へ遷移。自フレームの値は無効化** |
| 5 | SEND | 送信待機 (SEND) | `SUSPENDED_CSP` | **設計上到達不能**（1チャネル1待機者。IPC は未完了取引があれば後続送信を登録前に拒否する） | - |
| 6 | RECV | 受信待機 (RECV) | `SUSPENDED_CSP` | **設計上到達不能**（同上） | - |
| 7 | ハンドオフ上限到達 | 受信/送信待機 | `SUSPENDED_CSP` | **READY へ遷移し、対称遷移せずスケジューラへ復帰** | **READY へ遷移し READY キュー末尾へ** |
| 8 | ISR通知 | - | `SUSPENDED_CSP`/`READY` | (継続) | **INT イベント投入 → EventLoop で処理 → 待機中なら READY へ遷移** |

**注1**: ケース5・6は仕様上の不可能ケースであり、実装では `assert` により検出する。到達した場合は「1チャネルに複数の同方向待機者を作った」という設計違反を意味する。

**注2**: ケース7は `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` 到達時の挙動であり、`{MainLoopReturnGuarantee}` が検証するモデル内の制御復帰に対応する。タスクの実行時間や協調yieldの有無はこの検証対象に含まれない。 <!-- definition: {MainLoopReturnGuarantee} -->

**注3**: ケース8では、割り込みハンドラ（ISR）がタスク状態を直接変更せず、代わりに INT イベントをイベントキューに投入する。スケジューラ/イベントループが INT イベントを取り出し、対象タスクを READY へ遷移させる。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
