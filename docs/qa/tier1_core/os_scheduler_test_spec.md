# COOSスケジューラ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md)
TS 参照実装は [coos.ts](experiments/tssim/src/tier1_core/coos.ts) である。

純粋協調型ラウンドロビンスケジューラの、タスクライフサイクル・READYキュー・イベント駆動起床に関する振る舞いを定義する。CSPランデブーと値の所有権移譲は対象外とする。実装上の注意点はコンポーネント仕様書を参照し、本書では対応する検証条件を扱う。

## 2. テストケース一覧
<!-- traceability: {GLOBAL_IdleDetection} {GOTCHA-SCHED-03} {TaskSliceDurationLog} {TaskPollInterruptEvent} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SCHED-01 | FIFO 順での実行 | A、B の順に登録 | 各タスクが 2 回 yield して 3 回目に終了する | 先頭を取り出し末尾へ戻すため A1、B1、A2、B2 の時点で両方 READY。続く A3、B3 で終了する | §4.1、ADR-SCHED-03、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-02 | spawn直後はREADYキュー末尾 | タスクA実行中に新規タスクCをspawn | Cのspawn後、現在のRUNNING(A)がyield | 次に実行されるのはREADYキューの先頭（Cがその時点で末尾にいた場合は他のREADYタスクが先） | `os_scheduler.md` 実行可能列。[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) の `Registration during dispatch` で B が READY の間に A が C を登録し、yield 後に B → C → A の順で実行することを確認 |
| TEST-SCHED-03 | yield はREADYキュー末尾へ移動 | 単一タスクが2回yield | yieldごとに状態を観測 | yield直後はREADY、次サイクルで再度RUNNINGに戻る | `os_scheduler.md` 状態遷移図。[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) の `Single runnable task` で状態 API と idle 非介入を照合 |
| TEST-SCHED-04 | イベント待機と起床 | タスクがマスク 4 のイベントを待つ | マスク 2 を通知した後、別タスクを登録してマスク 4 を通知する | 不一致では待機を継続する。一致時に READY 末尾へ戻り、先行タスクの後で 4 を受け取って一度だけ再開する | §4.2、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-05 | 正常終了後の再実行防止 | TEST-SCHED-01 の 2 タスクが各 2 回 yield 済み | 両方を正常終了させ、次の実行を試みる | 最後の 2 回で両方が終了し、実行可能なタスクが残らない | §5.1.1 の terminate、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-06 | 全タスク待機時のアイドル検出 | アイドルハンドラを登録し、唯一のタスクがイベント待機中 | 待機条件を満たさない通知後に 1 サイクル実行する | タスク本体は実行されず、アイドルハンドラが 1 回呼ばれる | §4.1、`GLOBAL_IdleDetection`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-07 | 割り込み通知によるREADY復帰 | vSoCランタイムタスクが`vector_id`待ちでBLOCKED | 固定5ワードの`interrupt-event`を`notify_interrupt`へ渡す | 呼び出し直後はFIFOに投入されるのみで対象タスクの状態は変化せず、イベントループがイベントを処理した時点で5ワードを対象タスクへ引き渡し、対象タスクのみREADYキュー末尾に追加する（他のBLOCKEDタスクは無関係） | `{GLOBAL_InterruptWakeup}` |
| TEST-SCHED-08 | READYキューpush/popのO(1) | 多数のREADYタスクと侵入型ringがある | enqueue/dequeueを実行し、操作対象を確認する | 隣接リンクとhead/sizeだけを操作する。割り込み待機者検索の計算量は別途評価する | `ADR-SCHED-01` |
| TEST-SCHED-09 | 最大タスク数の上限 | 構成上限まで生存タスクを登録 | もう 1 件登録し、既存タスクを実行する | 容量超過で拒否し、既存の実行順を保つ | §5.1.1 の spawn、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-10 | 生存タスク ID の一意性 | 空きスロットがあり、指定 ID は使用中 | TS の内部登録経路で同じ ID を指定し、その後に別タスクを自動割当てで登録する | 重複を拒否し、既存タスクと残りの空き枠を保つ | §5.1.1 の spawn の不変条件、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-11 | 割り込み未通知タスクのアイドル時観測 | 割り込み通知を待つタスクがあり、通知元も保留イベントもない | `run_until_idle`を実行する | この条件では呼出しが戻り、タスクはBLOCKEDのまま、READYキューと割り込みイベントFIFOは空で、idle hookが呼ばれている | `os_scheduler.md`「アイドル検出」 |
| TEST-SCHED-12 | 原因レコードの順序と未登録ドロップ | FIFOに複数イベント、ゲスト受取先がなく待機先が一部未登録 | `notify_interrupt`とドレインを実行 | 登録済みの待機先だけが受付順に起床し、未登録イベントはドロップされる | `{GLOBAL_InterruptWakeup}` |
| TEST-SCHED-13 | READY循環リストの両端操作と定員境界 | 容量4のREADYキューを用意する | 先頭取り出し、末尾追加、先頭追加、任意タスクの除去を行う | FIFO順と循環する前後リンクを保つ。満杯時は追加を拒否し、既存タスクの順序を変えない。各リンク操作はキュー長に依存しない | `os_scheduler.md` 実行可能列 |
| TEST-SCHED-14 | 割り込み再スケジュール世代の一巡 | READY の A、B に対して一巡前に 2 件を受け付ける | A、B の観測と直後の実行を追う | 世代は 1 回だけ進む。各対象は本体を実行せず 1 回ずつ観測する。追加通知がなければ B の観測後に保留を解除し、次に A の本体を実行する | §4.1、ADR-SCHED-02、`{GLOBAL_InterruptWakeup}`、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-SCHED-15 | 一巡中に生成されたタスクの対象外化 | 世代要求が保留中にタスクCをspawnする | 現在世代の対象マスクを確定してCをディスパッチする | Cは現在世代の`round_target_mask`に含まれず、C自身の通常の協調実行を開始する。既存対象の観測完了を待つ | `{GLOBAL_InterruptWakeup}`, `os_scheduler.md` |
| TEST-SCHED-16 | 終了タスクのTCBスロット返却とID再利用 | TCBが満杯で一部が終了済み、または全タスクが生存している。終了タスクには待機登録と所有資源がある | 生成・終了を固定幅ID空間を超える回数反復する | 終了済みの最古スロットを返却し、生存タスクを保持する。終了タスクの待機登録と資源を解放してからIDを再利用する。生存IDは重複せず、待機マスクは構成範囲内である。全タスク生存時は容量超過で停止する | `{CooperativeMultitasking}` |
| TEST-SCHED-17 | 割り込みFIFOのロックフリー性と容量境界 | ISR producerとCOOS consumerが同一の固定長SPSC FIFOを使用 | producerが満杯まで投入し、consumerが順に取り出し、空きスロットへ再投入する | mutex／スピンロックなしでFIFO順序を保ち、満杯時は既存イベントを上書きせず`false`を返し、consumer後に再利用できる | `{GLOBAL_InterruptWakeup}` |
| TEST-SCHED-18 | 時刻待機中の他タスク実行・アイドルフック・期限起床 | 時刻待機タスクとREADYタスクが各1つ存在し、単調時計を制御できる | 待機タスクが未来期限を登録して`BLOCKED_TIMER`へ移る | READYタスクが時刻を進める前に実行される。READYキューが空になった時点でアイドルフックを呼び、その後に次回期限まで待つ。待機タスクは期限到達後にREADYキュー末尾へ戻って完了する | `{GLOBAL_IdleDetection}`、§5.1.1 の wait_until、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-SCHED-19 | タイマー待ちタスク終了時の期限解除 | 異なる未来期限を持つ`BLOCKED_TIMER`タスクが2つある | 早い期限のタスクを`task_killed`し、残るタスクを実行する | 終了タスクは期限到達で再開せず、残るタスクは自身の期限で一度だけ再開する。取り消した期限で余分な起床・待機周期を発生させない | `GOTCHA-SCHED-03` |
| TEST-SCHED-20 | 閾値以下の実行区間では診断ログを出さない | 単調時計の開始値とyield時刻を与え、実行区間が`FB_CONF_TASK_SLICE_LOG_THRESHOLD_NS`以下である | タスクを一度実行してyieldさせる | printkイベントは出力されず、タスクは従来どおりREADYキュー末尾へ戻る | `{TaskSliceDurationLog}`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) の `Long slice diagnostics` |
| TEST-SCHED-21 | 閾値を超える実行区間を一件記録する | 単調時計の開始値とyield時刻を与え、実行区間が`FB_CONF_TASK_SLICE_LOG_THRESHOLD_NS`を超える | タスクを一度実行してyieldさせる | printkへ診断イベントを一度だけ出力し、タスクIDを名前の識別子として経過時間とともに含む。タスクは従来どおりREADYキュー末尾へ戻る | `{TaskSliceDurationLog}`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) の `Long slice diagnostics` |
| TEST-SCHED-22 | 診断ログ出力失敗後も通常のスケジューリング結果を保つ | 閾値を超える区間を実行し、printk出力先が失敗を返す | 対象タスクをyieldさせ、後続のREADYタスクも実行する | printkの失敗結果にかかわらずREADY順、タスク状態、および実行結果が通常時と一致する | `{TaskSliceDurationLog}`, `printk.md`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) の `Long slice diagnostics` |

### 実装上の注意点に対応する検証
<!-- traceability: {MainLoopReturnGuarantee} {RescheduleGenerationBoundary} {GOTCHA-SCHED-03} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {MainLoopReturnGuarantee} | 連続直接ハンドオフ上限後のスケジューラ復帰 | 2つのタスクが CSP Rendezvous でピンポン通信し、連続ハンドオフ数が設定上限に達している | 上限到達後にさらにランデブーを成立させる | 直接遷移せず `YIELD` でスケジューラへ制御を戻し、連続回数を0に戻す。上限は全タスクの公平性や実時間応答上限を保証しない。`TEST-COOS-07` は `YIELD`、カウンタリセット、先行READYタスクの後ろへの登録、および次の実ディスパッチで先行タスクが選ばれることを検証する | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) |
| {RescheduleGenerationBoundary} | 割り込み保留中の追加ハンドオフ連鎖停止 | CSPランデブー成立時に`reschedule_pending=true` | ランデブーを成立させ、遷移先の世代観測と追加連鎖を観測する | 所有権移譲と成立に必要な直接遷移は完了する。遷移先が世代を観測した後、追加の直接ハンドオフ連鎖を停止してスケジューラへ制御を戻す | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) |
| GOTCHA-SCHED-03 | 最早タイマー期限の取消し後に最小期限を再計算 | 異なる未来期限を持つ`BLOCKED_TIMER`タスクが2つある | 最早期限のタスクを終了させる | 期限キャッシュは残るタスクの最小期限へ更新され、終了した期限で不要なアイドル待機サイクルや起床を発生させない | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md), `TEST-SCHED-19` |

## 3. テスト検証実績と網羅状況

- 仕様書に定義した対象ケースは `TEST-SCHED-01..TEST-SCHED-22` である。
- TEST-SCHED-12、TEST-SCHED-14、TEST-SCHED-15 は [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) の逐次試験で FIFO 順序、未登録ドロップ、世代ごとの観測、一巡中に届いたイベントの次世代への保持、新規タスクの対象外化を確認する。物理 ISR と消費側の並行性は扱わない。
- TEST-SCHED-01、TEST-SCHED-04..TEST-SCHED-06、TEST-SCHED-09、TEST-SCHED-10、TEST-SCHED-18 は TS の通常ディスパッチで検査する。登録試験では上限を 2 とし、空きがあるときの ID 重複と満杯時の拒否を区別する。時刻待機では時計を 0 ns に固定して先行タスクとアイドルを観測し、4 ns では待機を続け、期限の 5 ns で再開することを確認する。
- TEST-SCHED-20〜22 は閾値を 100 ns とし、先頭タスクを 101 ns または 2^32 + 101 ns、後続を 100 ns と 99 ns で yield させる。最初の区間だけで警告 1 件のタスク ID と経過時間の上位・下位を確認する。同期書込みが 16 byte を返す場合と 0 byte を返す場合で、各ステップ後の READY 列、タスク状態、実行順と戻り値を idle まで比較する。
- READY 列は上記の試験でリングの格納順を直接読み、他の試験では実行順と状態から確認する。これらの試験では侵入型リストの構造、譲渡しないタスクを含む公平性、本番 C23/C++23 での動作は確認していない。
- `TEST-SCHED-08`, `TEST-SCHED-13` のリンクリスト操作数確認は、各操作で前後リンクへの読出し8回以下・書込み8回以下、満杯拒否時はリンク操作0回・既存FIFO順保存を合格条件とする。

## 4. 未検証・スコープ外

- CSP Handoffによる直接コンテキストスイッチ（[`os_coos_test_spec.md`](docs/qa/tier1_core/os_coos_test_spec.md)側の責務）。
- C++ の対称遷移のレイテンシとスタック使用量は未計測。TS で測定した範囲は [os_coos_test_spec.md](docs/qa/tier1_core/os_coos_test_spec.md) §3 に記す。

- 割り込み待機者検索は`drain_interrupts`のO(T)走査である。正本のO(1)要求はREADYキューpush/popに適用する。対象だけの起床を検索O(1)の証拠へ転用しない。待機者検索の応答時間は未計測である。
- TEST-SCHED-13の操作時間とTEST-SCHED-17の並行実行時のロックフリー性は、上記の逐次機能検査では未検証である。C++実装の構造監査と並行実行の証拠が必要である。

`TEST-MEM-10`の共有ブロック移送は結合検査として扱い、スケジューラのケース数に含めない。
