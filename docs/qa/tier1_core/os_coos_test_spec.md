# COOS (CSPチャネル) テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`os_coos.md`](docs/components/tier1_core/os_coos.md)
TS 参照実装は [coos.ts](experiments/tssim/src/tier1_core/coos.ts) である。

ホーアCSPに基づく**バッファなし同期ランデブーチャネル**と、直接コンテキストスイッチ（CSP Handoff）、割り込みイベント駆動起床、アイドル検知の振る舞いを定義する。

## 2. テストケース一覧

### 2.1 CSP通信と状態遷移 直交表マトリクス
<!-- traceability: {CSP_Handoff} {GLOBAL_InterruptWakeup} -->

チャネル通信時のタスク状態とスケジューラの挙動を検証する組み合わせ直交表。チャネルは値を保持しないため、待機状態は「待機者なし / 送信待機 / 受信待機」の3種類とする。バッファ満杯の状態は存在しない。

| ケース | 自タスク要求 | チャネル待機者 | 相手状態 | 期待される動作 (自) | 期待される動作 (他) | テストケースID |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | SEND | なし | - | `SUSPENDED_CSP` へ遷移。値は自フレームに保持 | (なし) | TEST-COOS-01 |
| 2 | SEND | 受信待機 (RECV) | `SUSPENDED_CSP` | **READY へ遷移** | **READY へ遷移し、値の所有権を取得** | TEST-COOS-04 |
| 3 | RECV | なし | - | `SUSPENDED_CSP` へ遷移 | (なし) | TEST-COOS-03 |
| 4 | RECV | 送信待機 (SEND) | `SUSPENDED_CSP` | **READY へ遷移し、値の所有権を取得** | **READY へ遷移。自フレームの値は無効化** | TEST-COOS-02 |
| 5 | SEND | 送信待機 (SEND) | `SUSPENDED_CSP` | **設計上到達不能**（1チャネル1待機者違反をアサーション検出） | - | TEST-COOS-05 |
| 6 | RECV | 受信待機 (RECV) | `SUSPENDED_CSP` | **設計上到達不能**（同上） | - | TEST-COOS-05 |
| 7 | ハンドオフ上限到達 | 受信/送信待機 | `SUSPENDED_CSP` | **直接切替せずスケジューラへyield** | **READYへ遷移** | TEST-COOS-07 |
| 8 | ISR通知 | - | `SUSPENDED_CSP`/`READY` | (継続) | **INT イベント投入 → yield点でドレイン → READY 遷移** | TEST-COOS-08 |

### 2.2 テストケース詳細一覧
<!-- traceability: {MainLoopReturnGuarantee} {RescheduleGenerationBoundary} {FaultTolerant} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-COOS-01 | 送信が先着した場合はSUSPENDED_CSP | チャネルに待機者なし | タスクAが`channel_send`を呼ぶ | Aは`SUSPENDED_CSP`に遷移し、値はAのフレームに保持されたまま（チャネルには値が存在しない） | 直交表 ケース1、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-02 | 受信者到着でランデブー成立（送信側視点） | Aが送信待機中(SEND) | タスクBが`channel_recv`を呼ぶ | A・B双方がREADYに遷移し、値の所有権がAからBへ移る。Aの`pending_val`は破棄される（二重所有防止） | 直交表 ケース4、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-03 | 受信が先着した場合はSUSPENDED_CSP | チャネルに待機者なし | タスクBが`channel_recv`を呼ぶ | Bは`SUSPENDED_CSP`に遷移 | 直交表 ケース3、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-04 | 送信者到着でランデブー成立（受信側視点） | Bが受信待機中(RECV) | タスクAが`channel_send`を呼ぶ | A・B双方がREADYに遷移し、値の所有権がAからBへ移る | 直交表 ケース2、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-05 | 1チャネル1待機者の強制（同方向多重待機は不可能） | (1) Aが送信待機中(SEND) または<br>(2) Bが受信待機中(RECV) | (1) 別タスクCが同チャネルへ`channel_send`<br>(2) 別タスクDが同チャネルへ`channel_recv` | 到達不能ケースとして`assert`で即座に検出される（設計違反フェイルファスト） | 直交表 ケース5/6、[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-COOS-06 | CSP Handoffは待機相手へ直接切り替える | ランデブー成立、ハンドオフ回数が上限未満 | ランデブー完了時の結果を観測 | 結果が直接切替を示し、切替先が待機相手である | `{CSP_Handoff}`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-07 | 連続ハンドオフ上限後のスケジューラ復帰 | `max_handoffs=2` とし、2タスク間で2回の直接ハンドオフを完了 | 3回目のランデブーを成立させる | 操作結果が `YIELD` となり、連続回数が0へ戻る。待機相手は先行READYタスクの後ろへ登録され、次の実dispatchは先行タスクを選ぶ。全タスクの公平性と実時間応答上限は対象外である | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md), `{MainLoopReturnGuarantee}`、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-08 | 割り込み通知を協調境界で処理して待機タスクを起床する | vSoCランタイムタスクが`vector_id`待ち | 固定5ワードの`interrupt-event`を`notify_interrupt`へ渡し、スケジューラにイベントを処理させる | 通知イベントが協調境界で処理され、5ワードを対応する待機タスクへ引き渡したうえでREADYとなって再開する | 直交表 ケース8, `{GLOBAL_InterruptWakeup}`、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-09 | 割り込みイベントFIFO満杯時のドロップ | 容量`FB_CONF_INTERRUPT_QUEUE_SIZE`のFIFOが満杯 | 原因レコードを追加で`notify_interrupt` | `false`を返し、既存のFIFO順序と再スケジュール世代を変えずにドロップカウンタだけを1増やす | `os_scheduler.md` `notify-interrupt`、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-10 | READYタスクと保留イベントを処理した後のアイドル検出 | READYタスク、または最後のタスクが通知した未処理イベントがある | スケジューラをidleまで実行し、タスク順とイベントFIFOを観測する | READYタスクを先に実行し、保留イベントを処理した後にだけidle hookを呼ぶ | [`os_coos.md`](docs/components/tier1_core/os_coos.md)（`{GLOBAL_IdleDetection}`）、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-11 | ランデブー完了時の単一所有 | 送信側Aが値を保持して待機中 | 受信側Bを到着させ、ランデブー直後の両タスクを確認 | Aの値がクリアされ、Bが値を保持する | [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py)、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts)、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-12 | ブロックタスク終了時の待機登録解除 | タスクがselect受信待ち、割り込み待ち、または現在実行中 | `task_killed`を呼び、select対象チャネルと割り込みイベントを処理する | 担当チャネルの受信登録と IRQ 登録が解除され、タスクは`TERMINATED`のまま再起床しない。コルーチン参照も破棄される。未登録IDおよび終了済みタスクへの要求は`false`を返し、現在実行中のタスクはアサーションで拒否する | [`os_coos.md`](docs/components/tier1_core/os_coos.md)（タスク状態遷移図）、[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-16 | 世代保留中のCSP追加ハンドオフ停止 | `reschedule_pending=true`でCSPランデブーが成立する | `channel_send`/`channel_recv`後の所有権、遷移先の世代観測、追加連鎖を観測する | 所有権移譲と成立に必要な直接遷移は完了する。遷移先の世代観測後に追加連鎖が止まり、スケジューラへ制御が戻る | `{RescheduleGenerationBoundary}`、[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-17 | タスク障害の局所化 | タスク A と B が実行可能 | A の実行中に例外を発生させ、次のタスクをディスパッチする | A の障害が記録され、A だけの終了通知が一度発生する。COOS は稼働を維持し、B は復旧操作を待たずに実行できる | [os_coos.md](docs/components/tier1_core/os_coos.md) §4.2、[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) |
| TEST-COOS-18 | 割り込みの受付と取得前の回収 | 待機先なし、または TCB 格納後に READY | 宛先なしの通知、取得前の強制終了・OS 終了・障害・正常終了、取得後の正常終了・障害を比較 | FIFO に空きがあれば受付成功。宛先なしと未取得終了では各 1 件を破棄し、取得後は 0 件。再終了や ID 再利用による二重計数・再配送なし | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |
| TEST-COOS-19 | 全体終了後の通知禁止 | 割り込みを受け付けた後に全体を終了 | マスク後に信号を発生させ、保存済みの通知入口を直接呼び、終了処理を繰り返す | 新規 ISR は入らず、直接通知は契約違反。FIFO は空で再スケジュール要求は解除済み。世代も破棄数も変わらない | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |

### 2.3 形式検証の確認項目

以下は実行時の単体テストケースではなく、[`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py)に対する証明・変異検査の義務である。`TEST-COOS-*` のIDとは分離する。

| 形式検証ID | 検証項目 | 性質 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-COOS-01 | 単一ランデブー抽象状態のdeadlock状態不在 | `no_deadlock_state_in_single_rendezvous_abstraction`<br>`AG not deadlock` | 正常モデルで成立し、一致後に明示的deadlock状態へ遷移する変異モデルで反証される。多チャネル依存グラフの循環性はこのモデルの対象外 |
| FORMAL-COOS-02 | ランデブー中の単一所有 | `single_ownership_during_rendezvous`<br>`AG not (sender_owns and receiver_owns)` | 正常モデルで成立し、原子的移譲を壊す変異モデルで反証される |
| FORMAL-COOS-03 | 一致した送信の完了 | `matched_send_completes_rendezvous`<br>`AG (matching_send --> AF sender_resumed)` | 相手到着前の無期限待機を許し、一致状態から完了状態へ進む。完了遷移を失う変異モデルで反証される |
| FORMAL-COOS-04 | ハンドオフ上限時のスケジューラ復帰 | `handoff_limit_forces_scheduler_return`<br>`AG (at_max_limit --> AF main_loop)` | 正常モデルで成立し、強制yieldを外す変異モデルで反証される |
| FORMAL-COOS-05 | ハンドオフ上限時のカウンタ初期化と末尾登録 | `handoff_limit_resets_counter_and_queues_target_at_tail`<br>`AG (at_max_limit --> AF (counter_reset and target_ready_tail))` | 正常モデルで成立し、強制yieldを外す変異モデルで反証される |
| FORMAL-COOS-06 | 先行READYタスクへの実行機会 | `handoff_limit_dispatches_preexisting_ready_peer`<br>`AG (at_max_limit --> AF other_ready_dispatched)` | 既存READYタスクが1つあるモデルで成立し、強制yieldを外す変異モデルで反証される。実時間の応答上限は対象外 |
| FORMAL-COOS-07 | 割り込み再スケジュール世代の完了 | `interrupt_generation_completes_after_target_observation`<br>`AG (reschedule_pending --> AF generation_complete)` | 正常モデルでは対象スナップショットとタスク観測を経て成立し、対象確定ガードを外した変異モデルで反証される。モデル: [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) |
| FORMAL-COOS-08 | 一致した受信の完了 | `matched_receive_completes_rendezvous`<br>`AG (matching_receive --> AF receiver_resumed)` | 正常モデルで成立し、完了遷移を失う変異モデルで反証される。モデル: [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) |
| FORMAL-COOS-09 | 期限待機タスクの最終的な起床 | `timed_wait_eventually_resumes`<br>`AG (timer_waiting --> AF timer_wait_resumed)` | 正常モデルで成立し、起床しない変異で反証される。モデル: [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) |
| FORMAL-COOS-10 | 期限待機中の他 READY タスク進行 | `ready_peer_runs_while_another_task_waits_for_time`<br>`(EF timer_peer_pending and AG (timer_peer_pending --> AF timer_peer_dispatched))` | 正常モデルで成立し、ガード無効化変異で反証される。モデル: [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) |
| FORMAL-COOS-11 | 一巡中の追加通知 | `late_fifo_starts_next_round`<br>`AG not (fifo_nonempty and EX not reschedule_pending)` | FIFO に残る追加イベントを無視して要求を解除する変異で反証する |
| FORMAL-COOS-12 | 世代保留中の引渡し | `pending_handoff_yields_after_observation`<br>`AG not (pending_handoff and EX not observed_yield)` | 成立後に世代観測と yield を経ずに連鎖を続ける変異で反証する |
| FORMAL-COOS-13 | 期限前の起床禁止 | `timer_resume_requires_expiry`<br>`AG not (not timer_expired and EX timer_wait_resumed)` | 期限到達を経ずに待機から再開する辺を追加すると反証される。時計の精度は対象外 |

### 実装上の注意点に対応する検証
<!-- traceability: {CSPCommunication} {ISR_Safety} {Orthogonal_Design} {COOS_Deterministic} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {CSPCommunication} | チャネル自身が送信値を保持しないこと | 送信側がブロック中 | フィールド名の有無だけで判定せず、送信・受信前後の値の保持先を観測する | チャネルに送信値が存在せず、値は送信側フレームにのみ保持される。受信側が到着すると直接移譲される。 | [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| {CSPCommunication} | 1チャネル1待機者の強制（多重待機はプログラミングエラー） | チャネルに既に送信側Aが待機中 | 別タスクBが同チャネルへ送信を試行 | 実行時アサーションで違反を検出する。 | [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| {ISR_Safety} | ISR コンテキストとスケジューラ境界の分離 | タスクが IRQ 待ちでブロック中 | ISR 模擬ルーチンから `notify_interrupt` を呼び、スケジューラにイベントを処理させる | notify直後は対象タスクの状態とREADY列が不変である。イベントドレイン後、登録済みの待機タスクだけがREADYへ戻る | [`os_coos.md`](docs/components/tier1_core/os_coos.md) |

## 3. テスト検証実績と網羅状況

対象は `TEST-COOS-01..TEST-COOS-12`、`TEST-COOS-16..TEST-COOS-19` および `FORMAL-COOS-01..FORMAL-COOS-13` である。CTL 式と変異検査の入口は [README.md](experiments/model_checking/README.md) に従う。

- **通常の CSP**　[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts) は送信待ちの値の所在、受信直後の送信元の消去、同一オブジェクトの到着、両到着順での次の実行先、終了時の取消し、障害の局所化を確認する。[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) は二重待機の拒否と選択待ちの解除を扱う。
- **同期 IPC**　[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) は TEST-COOS-11 と [system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md) の TEST-MEM-10 を両到着順で照合する。SHM は要求送信時の Revoke で送信側の読み書きが失効するため、旧例の「受信者が来るまで読める」という前提は適用しない。受信者のアドレスと内容、返信までの送信者の待機を確認する。[ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts) は返信と取消しの権限を扱う。
- **割り込み**　同じスケジューラ試験で 5 語の配送、アイドル順、保留中の追加連鎖停止、FIFO の満杯と順序、受取先の置換・破棄、取得前後の終了を検査する。全体終了では TCB 保留、ゲスト保留、未分類の各 1 件を回収し、再終了と終了後の通知で二重計数しないことを確認する。
- **タスク配置**　固定枠と動的枠の分割、1 枠超過の拒否は [system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-12 に従う。

### 直接ハンドオフの測定

リポジトリ直下で `npm --prefix experiments/tssim run bench:coos` を実行する。[direct_context_switch_bench.ts](experiments/tssim/benchmarks/direct_context_switch_bench.ts) は受信待ちのタスクと送信タスクを交互に実行し、常に READY の第 3 タスクが選ばれた位置を記録する。TEST-COOS-07 の期待順は上限 2 で「直接、直接、先行タスク」である。上限 L の一般形は [os_coos.md](docs/components/tier1_core/os_coos.md) §7.1 に従う。各回の応答、値の連番、上限診断と第 3 タスクの実行位置を計測後に照合する。

各構成で 1 万回の予備実行後、測定順を交互に入れ替えて 10 万回ずつ 6 回測る。上限 4 では直接 8 万回と FIFO 復帰 2 万回、上限 10 万では全回直接を期待する。時間には TS のディスパッチ、送受信、再待機、診断と観測列の記録を含む。時間の合否閾値は設けない。

2026-12-29 に本変更の [coos.ts](experiments/tssim/src/tier1_core/coos.ts) を Linux x86_64、Ryzen 3 7335U、Node.js 24.22.1 で上記コマンドにより測定した。観測列の照合は各構成 6 回成功、失敗・スキップとも 0 回。時間の範囲が重なるため、この測定から実機での速度差は推定しない。

| 上限 | 直接遷移数 | FIFO 復帰数 | 中央値（ns/回） | 最小〜最大（ns/回） |
| --- | --- | --- | --- | --- |
| 4 | 80,000 | 20,000 | 535.7 | 353.2〜1,926.1 |
| 100,000 | 100,000 | 0 | 453.4 | 294.7〜767.0 |

## 4. 未検証・スコープ外

- `co_mem`（メモリパーティション貸与）はこの仕様書の対象外（`system_memory.md`/`runtime_memory.md`側）。
- 割り込みFIFO順序・未登録ドロップ・世代一巡は [`os_scheduler_test_spec.md`](docs/qa/tier1_core/os_scheduler_test_spec.md)（`TEST-SCHED-12`, `TEST-SCHED-14`）の担当である。
- C++20 の対称遷移のレイテンシ、実機のスタック消費、物理 ISR と消費側の並行動作は未検証。
