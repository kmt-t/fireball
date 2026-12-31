# COOS スケジューラ コンポーネント設計書 {VERIFY_FORMAL} {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     formal: experiments/model_checking/models/coos_channel_model.py
     benchmark: experiments/tssim/benchmarks/direct_context_switch_bench.ts
     wit: docs/components/tier1_core/wit/coos_system_contract.wit
     implementation: experiments/tssim/src/tier1_core/coos.ts
     test: docs/qa/tier1_core/os_scheduler_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {CooperativeMultitasking} {GLOBAL_UseCpp23Library} {GLOBAL_UseCpp20Coroutine} {COOS_Deterministic} {CSPCommunication} {LowOverheadSwitch} -->
COOSスケジューラは、協調型OS COOS（[`os_coos.md`](docs/components/tier1_core/os_coos.md)）におけるタスクディスパッチとREADYキューの制御を司る実行制御モジュールである。タスクの実行、一時停止(yield)、および割り込みによる再開を管理し、極小リソース環境での決定論的な実行を提供する（`{COOS_Scheduling_Refine}`）。 <!-- definition: {COOS_Scheduling_Refine} --> タスク間のCSPチャネル通信に伴うサスペンド・再開制御と連動し、コンテキストスイッチには C++20 コルーチンの**対称遷移（Symmetric Transfer）**（`{DirectContextSwitch}`）を採用する。 <!-- definition: {DirectContextSwitch} --> 全汎用レジスタのメモリスタック退避・復帰を排除してフレームポインタとPCのみの交換に最小化することで、タスク遷移のオーバーヘッドを抑える。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属する。コルーチンハンドルの管理とタスク実行順序の制御に特化した単一責務のモジュールとして設計する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {COOS_Transparent} -->
- **`Scheduler`**: タスクのREADYキュー管理、実行順序制御、およびコルーチン実行をカプセル化した主要クラス。各タスクの実行状態を外部から可視化・検査するための監査用インターフェースを提供する。
- **`task_context`**: 各タスクの実行状態（READY/BLOCKED/RUNNING等の待機状態）、スタック境界、コルーチンハンドル、および最後に観測した再スケジュール要求世代を集約したデータ構造。VM を担当する場合は管理側が選んだ VM スロット、受信者の場合は担当サービス実体を実行文脈から特定できるようにする。終了したタスクの結合は ID 再利用前に解除する。固定枠の予約はタスク終了後も保つ。動的 ID は番号指定と自動選択の両方で [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の同じ予約表を参照し、終了時の回収処理中も再発行を防ぐ。
- **`scheduler_config`**: 最大タスク数、タイマー待機の確認間隔、および各タスクの割り当てリソース制限からなる不変の静的設定。
- **`waiting_deadline_ns`**: 単調時計の期限を待つタスクがTCB内に保持する絶対時刻。期限到達後にタスクをREADYキュー末尾へ戻す。
- **`next_timer_deadline_ns`**: 待機中タスクのうち最も早い期限。アイドル時の確認間隔ではタスク表を走査せず、期限到達後だけ期限待ちタスクを再評価する。
- **`reschedule_generation`**: 割り込み通知を契機に更新する単調増加の要求世代。要求が保留中の間に到着した追加イベントは同じ世代へ集約し、イベント本体は固定長ロックフリーFIFOで個別に保持する。
- **`reschedule_pending`**: 未完了の協調再スケジュール要求を示す原子的な状態。要求世代の一巡完了とFIFO の未分類分が空であることを確認するまで解除しない。
- **`round_target_mask`**: 協調再スケジュール開始時点で実行対象となるRUNNINGおよびREADYタスク集合を示す対象ビット集合。新規生成タスクは現在の一巡の対象に含めない。

### 3.2 内部ブロック図
<!-- traceability: {COOS_Transparent} -->
```mermaid
flowchart TD
    subgraph Scheduler_Layer
        Engine[Scheduler Engine]
        TCB[task_context]
        Req[reschedule generation and pending state]
        Vis[State Visualizer Interface]
    end

    subgraph Dependency_Injection
        I_IF[interrupt_controller]
    end

    Engine -- static injection --> Dependency_Injection
    Engine -- manages --> TCB
    Engine -- manages --> Req
    Req -- records per-task observation --> TCB
    Vis -- reads state --> TCB
```

### 3.3 主要なデータ定義
<!-- traceability: {COOS_Transparent} -->

#### スケジューラクラス（Scheduler）
依存関係（割り込み制御等）とタスクキューをカプセル化する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 割り込み制御機 | 物理ハードウェア（NVIC）の制御用 | 構造体への参照 | `interrupt_controller` |
| 実行可能列 | 次に実行すべきタスクのFIFO実行可能列（侵入型循環双方向リスト） | リスト構造 | `task_context` のリスト |
| 待機リスト | イベントや時間待ちを行っているタスクのリスト（侵入型） | リスト構造 | `task_context` のリスト |
| 次回期限 | タイマー待機中タスクの最小期限 | `u64` | `next_timer_deadline_ns` |
| タイマー待機確認間隔 | 外部イベントも確認するアイドル待機の上限間隔 | `u32` | `FB_CONF_TIMER_IDLE_POLL_SLICE_NS` |
| 現在のタスク | 現在CPUコアを占有しているタスク | 構造体への参照 | `task_context` (NULL許容) |
| 再スケジュール要求 | 割り込み通知の保留状態、要求世代、および一巡対象集合 | 原子状態と対象ビット集合 | `reschedule_pending`, `reschedule_generation`, `round_target_mask` |
| 実行区間ログ閾値 | yield協調境界で記録対象を判定する設定値 | `u64` | `FB_CONF_TASK_SLICE_LOG_THRESHOLD_NS`。計測値は保持しない |
| 状態可視化API | 外部から全タスクの待機・実行状態を取得するための読み取り専用メソッド。実行中タスクの進行に影響を与えず $O(1)$ で状態スナップショットを返す。 | 関数オブジェクト | `Scheduler::get_task_states` (読み取り専用) |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {GLOBAL_IdleDetection} {GLOBAL_PeriodicTask} {GLOBAL_InterruptWakeup} -->
- **スケジューリング**: ラウンドロビン方式。
    - スケジューラ・コンテキスト内の「実行可能タスク列」を固定容量の侵入型循環双方向リストで管理する。末尾・先頭への追加、先頭からの取り出し、既知タスクの除去を定数時間 $O(1)$ で行う。
- **連続直接ハンドオフ上限とメインループ復帰 (`{MainLoopReturnGuarantee}`)**:
    - CSP通信のランデブー成立時、呼び出し元と呼び出し先は C++20 コルーチンの対称遷移（Symmetric Transfer）によりスケジューラをバイパスして直接遷移を行う（`{CSP_Handoff}`）。 <!-- definition: {CSP_Handoff} -->
    - **背景**: 直接ハンドオフを無制限に許可すると、タスク間のピンポン通信がスケジューラへの復帰を遅らせ続ける可能性がある。
    - **動作**: スケジューラは連続直接遷移カウンタ（`consecutive_handoffs`）を保持する。上限 `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` 回まで直接遷移を許す。次のランデブーでは相手タスクを READY キュー末尾へ投入し、`YIELD` を返す。通常のスケジューラ選択に戻ると連続回数は 0 になる。
    - **保証範囲**: この上限は連続直接ハンドオフ回数と、上限到達後にスケジューラへ制御が戻ることを制限する。協調型スケジューラは実行中タスクを強制プリエンプトしないため、全タスクの公平性や有界な実時間応答は保証しない。
    - **検証範囲**: 形式検証モデル [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) は、モデル内のスケジューラ復帰と他の READY タスクのディスパッチを検証する。 `{MainLoopReturnGuarantee}`
- **時刻待機**: `wait_until(deadline_ns)`を呼んだタスクを`BLOCKED_TIMER`へ移す。READYタスクを先に実行し、READYキューが空の場合はアイドルフックを実行してから単調時計の次回期限または外部イベント確認時点まで待つ。待機中も `FB_CONF_TIMER_IDLE_POLL_SLICE_NS` 以下の間隔で割り込みFIFOを確認する。期限到達後は期限待ちタスクをREADYキュー末尾へ戻す。
- **時刻待ちタスク終了後の期限キャッシュ (`GOTCHA-SCHED-03`)**: `task_killed`は`BLOCKED_TIMER`も終了対象として受け付け、期限登録を解除して生存する時刻待ちタスクから最小期限を再計算する。最早期限の取消し後に古い最小値を残すと、取消し済み期限で不要なアイドル待機サイクルが発生する。終了済みタスクは期限到達で再起床しない。 {GOTCHA-SCHED-03} <!-- definition: {GOTCHA-SCHED-03} -->
- **タスク実行区間の診断ログ**: タスクが実行権を得てからyield協調境界へ戻るまでを、プラットフォームが提供する単調計数値で計測する。yield時に経過時間を確定し、`FB_CONF_TASK_SLICE_LOG_THRESHOLD_NS` を超えた区間だけを既存の`printk`診断イベント一件として出力する。ログにはタスクIDをタスク名の識別子として含め、経過時間をナノ秒で記録する。計測値は記録後にスケジューラへ保持しない。時計の具体的な実装はプラットフォーム仕様に属する。ログ出力の成否はタスク状態、READY順、実行権移譲を変えない。この記録は診断のみであり、タスクを停止・優先・切替せず、実時間の上限も保証しない。 <!-- traceability: {TaskSliceDurationLog} -->
- **アイドル状態の検知**: 全ての管理タスクが「待機状態（BLOCKED/BLOCKED_TIMER/SUSPENDED_CSP）」となった場合にアイドル・ハンドラ（Periodic Task、ログフラッシュ、JITバッチコンパイル等）を実行する。
- **割り込み処理**: HALからの原因付き`interrupt-event`通知（`notify_interrupt(event)`）を受信し、固定長FIFOから回収する。`vector_id`に対応するvSoCランタイム待機タスクへイベント本体を引き渡したうえで、そのタスクをREADYキュー末尾に追加する。COOSはvIRQ階層の評価やゲスト関数呼出しを行わない。
- **割り込み時の協調再スケジュール (`ADR-SCHED-02`)**:
    - ISRは`interrupt-event`を固定長ロックフリーFIFOへ投入し、要求が保留されていない場合だけ`reschedule_generation`を一世代進める（`{TaskPollInterruptEvent}`）。 <!-- definition: {TaskPollInterruptEvent} --> ISRはタスク状態、READYキュー、および`round_target_mask`を変更しない。FIFO操作はmutexやスピンロックを取得しない。
  - **FIFO の一括振り分けと保留管理**
    - FIFO は COOS が 1 本だけ持ち、先頭のゲスト向け保留件数（`guestPrefix`）を境に後半を未分類分とする。
    - 協調境界ではその時点の未分類分を受付順に走査し、`vector_id` の待機タスクがあれば空の TCB スロットに 1 件を格納してタスクを READY キュー末尾へ移す。待機タスクがなく公開済みゲスト受取先があれば FIFO に残し、どちらもなければ破棄して計数する。
    - 既分類の保留分は後から登録されたタスク待機に渡さない。満杯時は宛先を問わず新着を拒否し、消費側のみが占有区間を詰め直して ISR 書込み位置を変更しない。
  - **受取先への配送と切替・終了境界**
    - ゲスト受取先へは安全点でのみ先頭から 1 件ずつ渡し、受領不能時は保留したままその件数だけで新世代を開始しない。
    - 入口モジュール切替確定時とゲスト破棄時は旧受取先のまま未分類分を振り分け（1 待機登録につき最大 1 件）、旧受取先向けの保留残件を破棄・計数した後に受取先を切り替える。受理前の失敗時は待機登録・イベント・順序を保持する。
    - OS 終了時は [os_coos.md](docs/components/tier1_core/os_coos.md) の全体終了手順に従い、開始済み ISR の最終投函まで含めて残件を回収する。
    - タスクがディスパッチまたは許可された直接ハンドオフで実行を開始したとき、`task_context.last_seen_generation`が現在世代と異なる場合は現在世代へ更新し、直ちに協調的な`YIELD`へ遷移する。タスクごとの更新は一世代につき一回だけ行う。
    - `round_target_mask`に含まれる全タスクが現在世代を観測した時点で一巡を完了する。完了時に新しい割り込み要求が保留されている場合は、要求を消去せず次の世代の一巡へ移行する。要求を解除する場合は、対象世代と現在世代が一致し、かつFIFOの未分類分が空であることを原子的に確認する。
    - BLOCKEDまたは終了したタスクは現在の対象から除外し、新規生成タスクは次の世代から対象とする。タスクが協調境界へ到達しない場合、この機構だけでは強制プリエンプションを行わない。

#### 連続直接ハンドオフ上限判定とメインループ復帰手順（手順アクティビティ図）
<!-- traceability: {MainLoopReturnGuarantee} -->
連続直接ハンドオフの上限到達後にスケジューラへ制御が戻る手順を示す。この上限は全タスクの公平性や実時間の応答上限を保証しない。

```mermaid
flowchart TD
    Start(["CSP Rendezvous Established"]) --> Req["Request Symmetric Transfer to Peer Task"]
    Req --> CheckCount{"consecutive_handoffs < FB_CONF_MAX_CONSECUTIVE_HANDOFFS?"}

    CheckCount -- "Yes (Within Limit)" --> Inc["consecutive_handoffs++"]
    Inc --> SymTransfer["Return CoroutineHandle of Peer Task (Symmetric Transfer)"]
    SymTransfer --> ExecPeer(["Peer Task Resumes Execution (Zero Dispatch Overhead)"])

    CheckCount -- "No (Limit Reached)" --> Reset["Reset consecutive_handoffs = 0"]
    Reset --> Enqueue["Enqueue Peer Task to READY Ring Queue (Tail)"]
    Enqueue --> ForceYield["Yield to COOS Scheduler Main Loop (Forced Yield)"]
    ForceYield --> DispatchRR["Scheduler dispatches next candidate from READY Ring"]
    DispatchRR --> NextReady(["Dispatch next task in READY queue order"])
```

#### 割り込み要求世代の一巡手順（手順アクティビティ図）
<!-- traceability: {GLOBAL_InterruptWakeup} {TaskPollInterruptEvent} {RescheduleGenerationBoundary} -->
割り込み要求を検知した後、要求世代を対象タスクが一度ずつ観測するまで協調的に再スケジュールする手順を示す。

```mermaid
flowchart TD
    Interrupt(["ISR records interrupt-event"]) --> Generation["Advance reschedule_generation once per pending burst"]
    Generation --> Boundary["Reach cooperative boundary"]
    Boundary --> Drain["Drain interrupt FIFO and wake registered tasks"]
    Drain --> Snapshot["Snapshot RUNNING and READY tasks into round_target_mask"]
    Snapshot --> Dispatch["Dispatch or complete required handoff"]
    Dispatch --> Observe["Task compares last_seen_generation"]
    Observe --> Seen{"Current generation already observed?"}
    Seen -- "No" --> Mark["Store current generation and yield"]
    Seen -- "Yes" --> Continue["Continue until next cooperative boundary"]
    Mark --> Remaining{"All target tasks observed?"}
    Continue --> Remaining
    Remaining -- "No" --> Dispatch
    Remaining -- "Yes" --> Pending{"New pending generation exists?"}
    Pending -- "Yes" --> Boundary
    Pending -- "No" --> Normal(["Return to normal cooperative round-robin"])
```

### 4.2 状態遷移図 (SysML SMD: Scheduler 視点)
<!-- traceability: {GLOBAL_IdleDetection} {GLOBAL_PeriodicTask} {GLOBAL_InterruptWakeup} -->

スケジューラが管理するタスク状態とイベント駆動の遷移ロジックを以下に示す。

```mermaid
stateDiagram-v2
    [*] --> Ready: "spawn(task) / allocate TCB, insert at tail"

    Ready --> Running: [schedule] ready queue not empty / resume at head
    Running --> Ready: yield() / push to ready queue tail

    Running --> CSPWait: "send() to empty / push sender to wait"
    Running --> CSPWait: "recv() no data / push receiver to wait"
    Running --> TimerWait: "wait_until(deadline_ns) / store deadline in TCB"
    Running --> EventWait: "wait_event(id) / push to event queue"
    Running --> InterruptWait: "wait_interrupt(vector) / register IRQ waiter"

    CSPWait --> Running: **CSP Handoff** [opposite ready]
    CSPWait --> Ready: "[handoff_limit_reached / peer_matched]"
    TimerWait --> Ready: "deadline reached / enqueue at tail"
    TimerWait --> [*]: "task_killed / clear deadline and recache"
    EventWait --> Ready: event dispatch / dequeue from wait
    InterruptWait --> Ready: ISR INT event / event loop process

    Running --> [*]: exit() / cleanup TCB
    Running --> [*]: error / panic cleanup
```

**状態遷移の詳細:**

| 遷移 | トリガー | 条件 | アクション | 次状態 |
| :--- | :--- | :--- | :--- | :--- |
| init → READY | spawn(task) | 静的TCBスロットの空きあり | 静的プールからTCBを割り当て、タスクコンテキスト初期化 | READY |
| READY → RUNNING | schedule() | READYキュー非空 | `head_task.resume()` 直接呼び出し | RUNNING |
| RUNNING → READY | yield() | (常に可) | 実行可能列末尾へ push、実行権をスケジューラに戻す | READY |
| RUNNING → CSPWait | send(ch) | 受信側未待機 | 送信側としてチャネルスロットに登録しサスペンド、実行権をスケジューラに戻す | CSPWait |
| RUNNING → CSPWait | recv(ch) | 送信側未待機 | 受信側としてチャネルスロットに登録しサスペンド、実行権をスケジューラに戻す | CSPWait |
| CSPWait → RUNNING | **CSP Handoff** | 相手タスク待機中 (Rendezvous成立) | **対称遷移スイッチ: `await_suspend` から `opposite_task.coroutine_handle` 返却（スケジューラ迂回 $O(1)$ スイッチ）** `{CSP_Handoff}` | RUNNING |
| CSPWait → READY | `[handoff_limit_reached / peer_matched]` | チャネル待機中に相手が到着し、ハンドオフ上限等で対称遷移しない場合 | 待機解除されたタスクを READY キューへ投入（直接起床せずスケジューラ経由で復帰） | READY |
| RUNNING → EventWait | wait_event(id) | (常に可) | イベントID登録、スケジューラに制御戻す | EventWait |
| EventWait → READY | event dispatch | イベント受信 | イベントループがタスクをREADYへ遷移 | READY |
| RUNNING → TimerWait | wait_until(deadline_ns) | 期限が単調時計の現在値より未来 | TCBに期限を記録し、現在の協調世代対象から外してスケジューラへ戻す | TimerWait |
| TimerWait → READY | 期限確認 | 単調時計がTCBの期限以上 | 期限待ちタスクをREADYキュー末尾へ挿入する | READY |
| TimerWait → [*] | task_killed | 非実行中の時刻待機タスクを終了 | 期限登録を解除し、残存タスクの最小期限を再計算して TCB を解放する（`GOTCHA-SCHED-03`） | [*] |
| RUNNING → InterruptWait | `wait_interrupt(vector)` | 指定ベクタに他タスク未待機（未到着時） | タスクを割込み待機登録してスケジューラへ制御を戻す | InterruptWait |
| InterruptWait → READY | ISR 投函後の協調境界振り分け | FIFO 上の `vector` と待機タスクが一致 | INT イベントを TCB へ格納してタスクを READY キュー末尾へ遷移（ISR 自体は状態変更しない） | READY |
| RUNNING → [*] | exit() / error | (常に可) | TCBスロットの返却（再利用化）、静的メモリパーティション回収 | [*] |

**注記:**
- 割り込みハンドラ（ISR）は直接タスク状態を変更しない。代わりに INT イベントをイベントキューに投入する。
- **CSP Handoff の特徴**: スケジューラを介さず、C++20 コルーチンの対称遷移（Symmetric Transfer）によりコールスタックを消費せずに相手タスクへ直接ジャンプする。超低レイテンシかつスタック深度 $O(1)$ を保証。

## 5. インターフェース定義

### 5.1 インターフェース設計

境界公開操作（`yield-task`, `notify-interrupt`, `trigger-idle`）と `scheduler-error` の型正本は [coos_system_contract.wit](docs/components/tier1_core/wit/coos_system_contract.wit) であり、以下はその C++ 実装向け内部・システム API（`init_scheduler` による静的 Concepts 注入を含む）を補足する。

##### 初期化 (`init-scheduler`)

<!-- traceability: {ConceptHarnessDI} -->

| 項目 | 内容 | 型分類 |
| :--- | :--- | :--- |
| 機能概要 | C++20/23 Conceptsを用いたコンパイル時テンプレート解決により、スケジューラに必要な依存コンポーネント（メモリプール等）を静的に注入する。 | 操作定義 |
| シグネチャ | `template<coos::memory_manager M> void init_scheduler() noexcept` | 関数プロトタイプ |
| 戻り値 | なし (コンパイル時に依存型と解決が検証され、失敗時はビルドエラーとなる) | 結果型 |
| 事前条件 | 静的メモリ管理ユニット（M）が初期化済みであること。 | 条件 |
| 事後条件 | スケジューラがアイドル状態で起動する。 | 状態変化 |
| 不変条件 | シングルトンであり、実行時の再初期化は不可。 | 制約 |

##### タスク生成 (`spawn`)

<!-- traceability: {COOS_Scheduling_Refine} -->

| 項目 | 内容 | 型分類 |
| :--- | :--- | :--- |
| 機能概要 | 新しいWASMタスクを生成し、実行可能キューの末尾に追加する。 | 操作定義 |
| シグネチャ | `auto spawn(const char* name, wasm_entry_t entry) -> result<task-id, scheduler-error>` | 関数プロトタイプ |
| 引数 | - `name`: タスク名称。生存期間がプログラム起動から終了まで静的に保証されたヌル終端文字列（`const char*`）。動的ヒープ確保を避けるため、内部でのコピーは行わず、ポインタ参照のみを保持する。<br>- `entry`: WASMエントリポイントとなる関数ポインタ型 `wasm_entry_t`（C++での型エイリアス定義は `using wasm_entry_t = void(*)(void*);`。コルーチン生成時に初期コルーチンフレームの起動先として紐付けられる）。 | 引数定義 |
| 戻り値 | 成功時は静的に割り当てられた `task-id`（C++ `os_task_id_t`）を返し、失敗時は `coos_system_contract.wit` の `scheduler-error`（`task-capacity-exceeded` = TCB プール満杯・タスク上限到達、`duplicate-task` = ID 重複、`task-not-found` = 未存在）を返す。動的ヒープ確保は一切行われず、静的メモリ内の固定長配列（`std::array<TCB, FB_CONF_MAX_TASKS>`）から空きスロットが割り当てられる。 | 結果型 |
| 事前条件 | スケジューラが初期化済みであること。管理タスク数上限（scheduler_config）に達していないこと。 | 条件 |
| 事後条件 | 空きスロットがあれば新しいタスクが実行可能キューの末尾に追加される。終了済みタスクのスロットは終了時に解放済みであり、TCB プールが満杯のときは `task-capacity-exceeded` を返す（`TEST-SCHED-09`/`10`）。 | 状態変化 |
| 不変条件 | タスクIDは生存タスク間で一意とする。IDは当該タスクの生存期間内だけ有効とし、終了タスクの登録・待機・所有資源の解放後に再利用を許可する。終了済みIDの使用は契約違反とする。 | 制約 |

##### タスク生成（spawn_task - ネイティブタスク用）
<!-- traceability: {CooperativeMultitasking} {GLOBAL_UseCpp20Coroutine} -->
既存のコルーチンオブジェクトを移動セマンティクスによって登録し、協調型マルチタスクとして動作させる。本APIは公開APIであり、`fireball` 名前空間の下に配置される。

| 項目 | 内容 | 型分類 |
| :--- | :--- | :--- |
| 機能概要 | 既存のコルーチンオブジェクトからネイティブタスクを生成し、READY キューに追加する。 | 操作定義 |
| シグネチャ | `auto fireball::spawn_task(task&& t) -> result<task-id, scheduler-error>` | 関数プロトタイプ |
| 引数 | `t`: 移動セマンティクスによるムーブ専用のコルーチンタスクオブジェクト。<br>※ コルーチンフレームの有界性を担保するため、`t` の `promise_type` は `operator new`/`operator delete` をオーバーライドし、[`system_memory.md`](docs/components/tier1_interface/system_memory.md)（タスクヒープ、`task-heap`）の型付きスロット貸与API（`acquire_slot<T>()`/`pool_ref<T>`、カーネルプール `FB_CONF_KERNEL_HEAP_SIZE` 内から確保）を介してコルーチンフレームを確保する（`malloc`/`new` を用いない）。`t` はこの静的スロット割り当てに適合するコンパイル時コンセプト `is_heap_less<task>` を満たす型でなければならない。 | 引数定義 |
| 戻り値 | 成功時は割り当てられた `task-id`（C++ `os_task_id_t`）を返し、失敗時は `scheduler-error`（`task-capacity-exceeded`, `duplicate-task` 等）を返す。 | 結果型 |
| 事前条件 | `t` が有効なコルーチンハンドルを保持していること。 | 条件 |
| 事後条件 | タスクが READY キューに追加される。 | 状態変化 |

##### 実行譲渡（yield）
<!-- traceability: {LowOverheadSwitch} -->
現在実行中のタスクを中断し、次のタスクへコンテキストを切り替える。C++20 コルーチンの対称遷移（Symmetric Transfer）により、全汎用レジスタ退避の負担を抑える。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 現在のタスクを実行可能キュー末尾に移動し、READY 先頭のタスクへ極低オーバーヘッドでコンテキストを切り替える（WIT `yield-task` に対応）。 |
| シグネチャ | `yield-task() -> ()`（C++ 実装では `yield()`） |
| 事前条件 | タスク実行コンテキスト内から呼び出されること（ISRからの呼び出し不可）。 |
| 事後条件 | 現在のタスクが READY キューの末尾に移動し、次タスクに切り替わる。 |

##### 実行（run）
<!-- traceability: {LowOverheadSwitch} -->
メインスケジューリングループを開始し、READY キューのタスクを順次ディスパッチする。
| 事前条件 | `init-scheduler` が完了していること。 |
| 事後条件 | スケジューリングループを開始し、READYキューのタスクを順次ディスパッチする。各タスクの終了条件はそのタスク/APIの契約に従う。 |

##### アイドルハンドラ設定・起動（`set_idle_handler` / `trigger-idle`）
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `set_idle_handler` は READY キューが空になった際に実行するアイドル時フックを登録し、WIT の `trigger-idle()` は登録済みフックを起動する。 |
| シグネチャ | `set_idle_handler(handler: idle_handler) -> void` / WIT `trigger-idle: func()` |
| 引数 | `handler`: 関数ポインタ (`void(*)()`) |

##### 時刻待機（wait_until、内部契約）
<!-- traceability: {GLOBAL_IdleDetection} {GLOBAL_PeriodicTask} -->

| 項目 | 内容 |
| :--- | :--- |
| シグネチャ | `wait_until(deadline_ns: u64) -> bool` |
| 事前条件 | 実行中タスクが存在し、`deadline_ns`が単調時計の現在値より未来であること。 |
| 動作 | `deadline_ns` が現在時刻以下なら状態を変えず `false` を返す。未来なら呼出元だけを `BLOCKED_TIMER` へ移して `true` を返し、READY タスクの実行を継続する。READY キューが空の場合だけ次の期限または外部イベント確認間隔までアイドル待機する。 |
| 事後条件 | 期限到達後に呼出元がREADYキュー末尾へ一度だけ追加される。 |
| 制約 | 協調型待機であり、実時間の応答上限は保証しない。アイドル待機の割り込み確認間隔は`FB_CONF_TIMER_IDLE_POLL_SLICE_NS`以下である。 |

##### `notify-interrupt` (内部 API)
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ISRから呼び出され、固定長ロックフリーFIFOへ汎用`interrupt-event`を投入する。 |
| シグネチャ | `notify_interrupt(event: interrupt_event) -> bool` |
| 引数 | `event`: `vector_id`、`source_id`、`cause_code`、`payload0`、`payload1`からなる固定5ワードの原因レコード |
| 事前条件 | 発生源の無効化前に開始した ISR から、復帰するまでの間にのみ呼び出す。 |
| 事後条件 | 投函成功なら `true` を返し、未保留時だけ世代を更新して再スケジュールを要求する。満杯なら `false` を返し、既存の内容と世代を保って破棄を計数する。 |
| 設計注記 | 割り込み通知は原因情報を保持したままイベント化され、SPSCロックフリーFIFOへ公開される。ISRはmutex・スピンロックを取得せず、イベント投入、要求世代の更新、およびドロップカウンタの更新だけを行う。スケジューラは協調境界でFIFOの未分類分を振り分け、タスク状態とREADYキューを変更する。 |

##### 再スケジュール世代の観測（内部契約）
<!-- traceability: {TaskPollInterruptEvent} -->

| 項目 | 内容 |
| :--- | :--- |
| 観測契機 | タスクのディスパッチ開始時、許可されたCSP直接ハンドオフの遷移先開始時、およびvSoCのトレース境界から復帰した時点 |
| 観測動作 | `task_context.last_seen_generation`と`reschedule_generation`を比較し、異なる場合は現在世代を記録して協調的な`YIELD`を返す |
| 一巡完了 | `round_target_mask`の全タスクが現在世代を記録した時点 |
| 解除条件 | 一巡完了、FIFOの未分類分が空、および解除対象世代と現在世代の一致を同一の原子的手順で確認した時点 |
| 禁止事項 | ISRからのタスク状態変更、タスク自身による要求世代の巻き戻し、協調境界を持たない強制プリエンプション |

##### タスク終了（terminate）
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定したタスクを終了し、リソースを解放する。 |
| シグネチャ | `terminate(id: task-id) -> result<void, scheduler-error>` |
| 引数 | `id`: 終了対象のタスクID |
| 事前条件 | 現在実行中（`RUNNING`）でないこと。 |
| 事後条件 | 未登録・終了済み ID には `task-not-found` を返す。有効な待機・READY タスクでは、タスクに関連する資源（TCB、期限キャッシュ等）を解放して全キューから除外し、空きスロットへ返却する。 |

##### タスク状態可視化（get_task_states）
| 項目 | 内容 | 型分類 |
| :--- | :--- | :--- |
| 機能概要 | 外部から全タスクの待機・実行状態を取得するための読み取り専用メソッド。実行中タスクの進行に影響を与えず $O(1)$ で状態スナップショットを返す。 | 操作定義 |
| シグネチャ | `auto get_task_states() const noexcept -> task_state_snapshot_t` | 関数プロトタイプ |
| 戻り値 | 全タスクの状態スナップショット配列（`std::array<os_task_state_t, FB_CONF_MAX_TASKS>`） | 結果型 |
| 事前条件 | スケジューラが初期化済みであること。 | 条件 |
| 事後条件 | 実行中タスクの進行に影響を与えない。 | 状態変化 |

## 6. 制約達成の方策

タスク数は固定上限内で管理し、優先度制御や強制プリエンプションは行わない。READYタスクがある間は時刻待機タスクよりREADYタスクを先に実行する。アイドル中の外部イベント確認間隔は`FB_CONF_TIMER_IDLE_POLL_SLICE_NS`以下とし、全タスクの公平性や実時間応答上限は保証しない。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {NotRTOS} {GLOBAL_InterruptWakeup} {MainLoopReturnGuarantee} -->

- **ハンドオフ上限でのスケジューラ復帰（`handoff_limit_forces_scheduler_return`）**: 連続直接ハンドオフが上限に達したとき、連鎖を打ち切り必ずメインループへ復帰すること。
- **カウンタリセットと末尾再配置（`handoff_limit_resets_counter_and_queues_target_at_tail`）**: 上限到達時はハンドオフカウンタを初期化し、対象タスクを READY キュー末尾へ積むこと。
- **既存 READY タスクの優先実行（`handoff_limit_dispatches_preexisting_ready_peer`）**: 上限到達時に既に READY キューにいたピアが存在すれば、再配置されたタスクより先に実行すること。
- **再スケジュール世代の観測完了（`interrupt_generation_completes_after_target_observation`）**: 割り込み発生世代の完了は、対象タスクが協調境界でその世代を観測した後に限ること。
- **タイマ期限起床と READY 先行（`timer_resume_requires_expiry`, `timed_wait_eventually_resumes`, `ready_peer_runs_while_another_task_waits_for_time`）**: 時刻待機タスクは期限経過後にのみ実行再開し、待機中でも READY タスクを停止させないこと。

### 7.2 検証モデルと反証可能性

- [Execution.lean](experiments/lean4/Fireball/Tier1/Core/Execution.lean) の `Coos.Execution.same_actor` は、実行権の移譲を含まない区間で実行主体が変わらないことを示す。`irq_gap` は割り込み通知だけの区間でタスクの管理状態も保存されることを示す。通知の FIFO への反映と、協調境界での世代観測を区別する。
- [InterruptFIFO.lean](experiments/lean4/Fireball/Tier1/Core/InterruptFIFO.lean) の `InterruptFIFO.retire_snapshot` は、**受取先退役境界（`retireReceiver` / `publishInterruptReceiver`）において**有効な FIFO の未分類分を旧受取先のまま処理すると、保留分と未分類分が空になり、件数保存則とゲスト引渡し数が保たれることを示す（通常の協調境界での任意リセットは示さない）。`InterruptFIFO.same_waiter_once` は同じ待機先を持つ 2 件だけの例で、TCB 格納 1 件と破棄 1 件に分かれることを示す。

スケジューラと通信の並行・活性領域では、[coos_channel_model.py](experiments/model_checking/models/coos_channel_model.py) を恒常的なモデル検査の正本とする。通常モデルで §7.1 の CTL 安全性・活性を確認し、`guards=False` 変異（無制限ハンドオフ、未観測での完了、期限前の起床、起床の欠落、別の READY タスクの飢餓等）で各性質の違反状態への到達を確認する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[os_scheduler_test_spec.md](docs/qa/tier1_core/os_scheduler_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト・ターゲット実機に依存する物理 TCB 配置や割込み待ち時間、および形式モデルの前提外（ID 再利用や所有資源解放）は [os_scheduler_test_spec.md](docs/qa/tier1_core/os_scheduler_test_spec.md) およびターゲット試験で確認する。

タスクIDはタスクの生存期間内だけ有効とし、終了登録、待機登録、および所有資源を解放した後に再利用できる。終了済みIDの使用は契約違反である。形式モデルが扱う固定タスクの遷移から、ID再利用や終了時の所有資源解放を推定しない。

## 8. 設計判断と参考実装

### 8.1 設計判断 (ADR)
<!-- traceability: {NotRTOS} {GLOBAL_Policy_Memory} -->

このコンポーネントの ADR は、全体アーキテクチャから `ADR-<NAME>-<NN>` 識別子で参照される。詳細な背景・選択肢の比較検討は以下に記録する。

- **決定事項: タスクIDの有効期間**:
  - **ステータス**: 採用。IDの生存期間と再利用条件は本節の契約に従う。
  - **背景**: 固定幅IDとタスク上限に対して、システム稼働期間全体で非再利用を保証するとID空間を使い切る。待機マスクも構成で定めるタスク範囲に収める必要がある。
  - **選択肢**: 過去IDを再利用しない方式と、生存期間だけ有効とする方式を比較する。
  - **結論**: 生存期間だけ有効とする。終了タスクのチャネル・割り込み・期限待機・再スケジュール登録と所有資源を解放してからIDを再利用する。生存タスクのIDは重複させない。
  - **理由と影響**: 固定容量で反復生成を可能にする。呼出元は終了済みIDを保持して使用してはならない。世代付きハンドルによる古いIDの利用保証は追加しない。

- **決定事項: TCBの連結方式**:
  - **背景**: TCBの連結方式を決定する必要がある。`{GLOBAL_Policy_Memory}` の有界メモリ管理方針に基づき、スケジューラ内部での不要なメモリ確保やフラグメンテーションは極小化すべきである。
  - **選択肢と評価**:
    - 案1: `std::list` 等のノードベースコンテナで連結する。標準的で扱いやすいが、リスト操作ごとにノード確保のオーバーヘッドとフラグメンテーションのリスクが発生する。
    - 案2: TCB自体に `next` ポインタを持たせる侵入型リストで連結する。追加のノード確保が不要で、事前確保された TCB プール（`std::array<TCB, FB_CONF_MAX_TASKS>`）の要素をそのまま連結できる。
  - **結論**: 案2を採用する。
  - **理由**: 不要なノード確保や断片化を排除し、構成で定めるメモリ上限内で決定論的に動作させるため。
#### ADR-SCHED-03: 侵入型循環リストによる純粋協調ラウンドロビン

  - **背景**: `{COOS_Scheduling_Refine}` はスケジューリングアルゴリズムの継続的な改善と最適化を要求している。RTOS的な優先度制御を導入するか、単純なラウンドロビンに留めるかを現時点のコアアルゴリズムとして決定する必要がある。
  - **選択肢と評価**:
    - 案1: 優先度付きマルチレベルキュー方式。タスクごとに絶対優先度を持たせ、最高優先度の READY タスクから実行する。柔軟な応答性制御は可能だが、優先度逆転対策（優先度継承等）が別途必要になり、`NotRTOS`（リアルタイム性よりメモリ効率・移植性を優先する方針）と衝突するオーバーヘッドと検証コストを持ち込む。
    - 案2: タイマ割り込みによるタイムスライス（時分割）ラウンドロビン。本プロジェクトは `{LowOverheadSwitch}` に基づく協調型（yield起点）切り替えを前提としており、強制プリエンプションはコンテキスト保存コストと非決定性を増やし、方針と相反する。
    - 案3: 侵入型循環リストによる純粋な協調型ラウンドロビン。優先度を持たず、ステートレスなインターフェース経由でアルゴリズム部分を分離し、低オーバーヘッドかつ $O(1)$ なディスパッチ性能を保証する。
  - **結論**: 案3を採用する。
  - **採用理由**: 本プロジェクトはRTOSではないため、優先度制御を設けない。これにより制御オーバーヘッドと優先度逆転を避ける。
  - **実行順序**: タスクが協調的にyieldしたとき、READYキュー順で次のタスクを実行する。yieldしないタスクを含む全タスクの公平性や応答時間は保証しない。
  - **変更容易性**: ステートレスなインターフェースを介して実装を分離する。将来スケジューリング方式を変更してもタスク側のコードに影響しない。
  - **適用範囲**: この決定は `{COOS_Scheduling_Refine}` が要求する継続的改善を妨げない。ここでは現時点のベースラインを定める。

#### ADR-SCHED-01: イベントドリブンな起床キュー

 - **背景**: `BLOCKED` タスクリストの管理コストとリアルタイム性のトレードオフが課題として提起されていた。起床待ちタスクの探索方式を決定する必要がある。
  - **選択肢と評価**:
    - 案1: 線形スキャン。毎スケジューリングサイクルで BLOCKED リスト全体を走査し、起床条件を満たすタスクを探す。実装は単純だが、タスク数の増加に対して走査コストが $O(n)$ となり、最悪応答時間の予測が困難になる。
    - 案2: タイムアウトホイール（階層化タイマ）。時間経過による起床（sleep等）には強いが、`notify_interrupt` のような非同期イベントによる起床には別経路が必要になり、二系統の起床経路を維持する複雑さを持ち込む。
    - 案3: イベントドリブンな起床キュー。`notify_interrupt` 等のイベント発生時にのみ対象タスクをキューへ投入し、通常サイクルでは走査を行わない。
  - **結論**: 案3を採用する。
  - **採用理由**: 待ちタスクを定期的にポーリングすると、組み込み環境のCPUサイクルを浪費する。ポーリング間隔によっては起床レイテンシも予測しにくくなる。
  - **動作特性**: `notify_interrupt` 等の通知を契機に対象タスクを起床キューへ追加する。通常のスケジューリングサイクルでは BLOCKED タスクを走査しない。
 - **性能特性**: READYリングキューのpush/popは、タスク数に依存しない $O(1)$ とする。割り込みイベントの待機者検索は配送経路に属し、計算量と応答時間を別途評価する。

#### ADR-SCHED-02: 割り込み再スケジュール世代

  - **背景**: 割り込み通知後に実行中タスクのCPU占有が続くと、READYタスクおよび割り込み起床タスクの実行開始が遅延する。強制プリエンプションを導入せず、協調型スケジューラの決定論を維持したまま再スケジュール要求を伝播する必要がある。
  - **選択肢と評価**:
    - 案1: 共有Booleanフラグを設定し、任意のタスクがフラグを解除する。実装は小さいが、複数割り込みの統合、要求の消失防止、および一巡完了の判定を表現できない。
    - 案2: 割り込みごとに全タスクへ要求状態を複製する。要求の観測は明確だが、固定TCBに不要な状態と更新処理を追加する。
    - 案3: COOS全体の要求世代と、TCBごとの最終観測世代を保持する。要求対象のスナップショットを固定長ビットマップで管理し、タスクごとの観測を一世代一回に制限する。
 - **結論**: 案3を採用する。
  - **採用理由**: ISR側の処理をイベント投函と世代更新に限定し、タスク側の観測を既存の協調境界へ統合できる。世代比較により、同一要求に対する重複yieldと要求の消失を防止する。
  - **制約**: 本方式は協調的再スケジュールであり、協調境界へ到達しないタスクを強制停止しない。IPCの直接ハンドオフは、ランデブー成立に必要な遷移だけを要求中に許可し、遷移先の世代観測後に追加連鎖を停止する。 {RescheduleGenerationBoundary} <!-- definition: {RescheduleGenerationBoundary} -->
