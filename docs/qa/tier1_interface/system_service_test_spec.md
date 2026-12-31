# サービス テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_service.md`](docs/components/tier1_interface/system_service.md)
参照実装: [`service.ts`](experiments/tssim/src/tier1_interface/service.ts)

サービス分離・障害隔離・自己再起動、およびサービス境界の振る舞いを検証する。WASI Preview1 からHAL IFへの変換はTier 3ゲストアダプタのテスト仕様の責務とする。

## 2. テストケース一覧
<!-- traceability: {IPCRouter} {SelfReboot_via_Event} {FaultTolerant} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SVC-01 | サービスロード成功 | 有効なURI | `load_service(uri)` | `SUCCESS`を返し、サービスを`Loaded`にする。ゲスト実行はまだ開始しない | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) |
| TEST-SVC-02 | サービスロード失敗時のリカバリー戦略 | 固定構成URIと下位初期化結果`RETRY`/`RESTART`/`PANIC` | `load_service(uri)`へ各結果を与えて初期化完了前に返す | 同じ回復戦略を返し、サービスを`Running`へ遷移させない。`IGNORE`は非適用。再試行回数やエスカレーションは管理側の責務 | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) |
| TEST-SVC-03 | サービスから公開IFへのアクセス境界 | サービスが稼働中 | サービスが公開インターフェースを呼び出す | サービスはゲスト側アダプタや物理ドライバの内部構造を保持しない | `{META_FaultIsolation}` |
| TEST-SVC-04 | サービス障害の局所化 | サービスが異常終了 | 他サービスの状態を確認する | 失敗したサービス以外の状態は変更されない | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-05 | サービス再起動後の隔離 | サービスが再起動する | 対象サービスを再ロードする | 対象のTCB・ヒープだけが初期化される | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-06 | サービスから物理実装への非依存 | HALやドライバが差し替えられる | 同じ公開IFを利用する | サービス仕様の変更なしに実装を差し替えられる | `CleanArchitecture` |
| TEST-SVC-07 | サービス境界の待機 | サービスがIPC応答を待つ | IPC境界で待機する | サービスの状態遷移だけが変化し、HAL内部の待機方式は漏れない | `IPCRouter` |
| TEST-SVC-08 | サービスの公開URI利用 | 有効なサービスURI | `load_service(uri)`相当を呼ぶ | 固定構成のURIだけがロード対象になる | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) |
| TEST-SVC-09 | ロード後の明示起動 | `Loaded`のサービス | `start_guest(uri)` | 実行主体の確保と初期化が完了するまで `Starting`、完了後に `Running` へ遷移する | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) |
| TEST-SVC-10 | サービスメッセージ境界 | - | メッセージを公開境界へ渡す | サービス仕様はHALの内部コマンドIDを定義しない | `IPCRouter` |
| TEST-SVC-11 | 管理側による再起動 | 再起動を選ぶ設定で異常終了 | 障害イベント通知後に新しい要求を送る | 旧権限と待機登録を回収し、新しい TCB・ヒープで後続要求を処理する。他サービスの要求も完了する | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-12 | 再起動による失敗要求の自動再実行禁止 | 外部副作用を伴う要求の処理中に障害を確認する | 対象を再初期化し、操作回数と応答を観測する | 初期化成功でも元要求の成功を返さず、元操作の回数を増やさない。他サービスの状態は変わらない | `{SelfReboot_via_Event}`、[`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py)（抽象モデル） |
| TEST-SVC-13 | 再起動期限と上限 | 再起動待ち時間を1件設定 | 重複通知、期限直前と到達時、旧世代の通知、無障害期間内の再障害を順に与える | 期限前には起動せず、重複・旧通知は無効。再障害時は当該サービスだけを停止し、正常サービスの処理は継続する | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-14 | 無障害期間と正常停止 | 1度再起動済み | 稼働開始から設定期間ちょうどで障害を起こす。再起動待機中に明示停止し、期限を越える | 初回の待ち時間が適用され、明示停止後に再起動しない。通常稼働中からの正常停止も同様 | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) |
| TEST-SVC-15 | 起動失敗 | 依存先停止、タスク確保失敗、初期化失敗を個別に与える | 公開状態と残存資源を観測する | 稼働を公開しない。回収後にポリシーを進め、上限到達時は局所停止する | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-16 | 正常停止と同期 IPC | A が B に送信し、受信前後で双方を明示停止 | 取得済みチャネルへの再送、強制終了、正常返信、B の障害による取消しを検査 | 競合送信は BUSY、受付解除後は未登録扱い。強制終了は panic。既存要求の解決前は停止を確定せず、解決後は自動再起動しない。明示起動後の同じチャネルは利用できる | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-17 | 下位サービス呼び出しと終了要求の競合 | Runtime が上位サービスに要求を送信済み | 配送前に全体終了を要求し、上位から下位へ送信して返信を処理する。別試行で無関係なサービスの個別停止と比較する | 下位への送信が成立し、元の送信者に応答が返る。全体終了では未完了行を越えず、個別停止では依存先を保持して無関係なサービスを停止できる。古いチャネルへの送信は所有権移譲前に失敗する | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[tier1_interface.test.ts](experiments/tssim/tests/tier1_interface.test.ts) |
| TEST-SVC-18 | 障害通知権限の失効 | 同一 URI で再起動しタスク ID を再利用する | 新実体が別要求を所有中に旧通知を繰り返し、その後に新通知を2回配送する | 旧通知は実体、先行取引、障害回数を保持する。新通知だけが一度受理されて取引を取り消す。正常終了後と起動不成立の通知も無効 | [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-19 | 管理処理の復帰順序 | 時刻1で障害、12で回収復帰、待ち時間10 | 回収・起動中に再判定する。別試行で UART に依存する利用側の生成・初期化・障害通知登録・回収から同期的に終了を要求する。回収から全体破棄も要求する | 期限は22。起動復帰まで未公開。終了要求時は呼出し中に UART を維持し、利用側の回収完了後に次のタスク実行を待たずに終了する。再公開・再起動予約・通知権限の残存がない | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |
| TEST-SVC-20 | 実行実体の生成条件 | 初回専用、生成手続き、両方、指定なしと、空列、即時、遅延再起動を組み合わせる | 正常行の後に不正な行を置く。再起動時に旧実体を返す | 不正な構成では先頭の生成手続きも呼ばない。初回専用は空列だけで成立し、使用済み実体は再公開しない | [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts)、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) |

`TEST-SVC-20` では次の構成と起動操作も検証する。

- [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) で URI 重複・欠落・自己依存・循環を拒否する。依存先を後に宣言した有効な構成では全登録を一度ずつ起動する。
- [service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) と [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts)で、同一 URI の多重起動を assert で検出し、旧実体を維持する。別番号の UART は同時に起動でき、回収済み URI は再利用できる。組み込み HAL との重複も検査する。

### 形式検証の確認項目
<!-- traceability: {FaultTolerant} {ServiceSelfReboot} {SelfReboot_via_Event} -->

以下は [`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py) および [Service.lean](experiments/lean4/Fireball/Tier1/Interface/Service.lean) に対する検証項目である。

| 形式検証ID | 検証項目 | 性質 / 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-SVC-01 | 再起動時の失敗要求リプレイ不在 | `AG(¬(ready ∧ failed_request))`（`restart_never_replays_failed_request`）、`Tier1.restartAt_discards_failed_request`、`Tier1.no_dispatch_during_recovery`、`Tier1.restart_accepts_next_request` | モデル検査・Lean 4 双方で成立し、変異モデルで反証される |
| FORMAL-SVC-02 | 他サービスへのクラッシュ非伝播 | `AG(peer_ok)`（`crash_does_not_propagate`）、`Tier1.restartAt_isolates_other_services` | モデル検査・Lean 4 双方で成立し、変異モデルで反証される |
| FORMAL-SVC-03 | 障害処理の完了 | `AG(crash → AF(ready ∨ absent))`（`fault_reaches_ready_or_absent`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-SVC-04 | 稼働公開条件 | `publish_after_cleanup_and_start`、`Tier1.running_requires_ready`、`Tier1.load_unpublished`、`Tier1.prepared_running_iff`、`load_requires_start_before_publication` | 回収前または起動未完了の公開を拒否する |
| FORMAL-SVC-05 | 期限の遵守 | `wait_for_deadline`、`Tier1.restart_at_deadline` | 期限前の起動を拒否する |
| FORMAL-SVC-06 | 局所停止の保持 | `no_automatic_start_after_stop`、`Tier1.absent_has_no_restart` | 明示起動のない区間では停止を維持する |
| FORMAL-SVC-07 | 正常終了前の取引解決 | `normal_stop_drains_ipc`、`Tier1.normal_stop_drained`、`Tier1.send_before_exit`、`Tier1.exit_before_send` | 未完了取引を残す回収を拒否し、受付解除後の新規送信を受理しない |
| FORMAL-SVC-08 | 依存先の保持 | `dependency_outlives_user`、`shutdown_retains_provider`、`Tier1.dependency_survives`、`StartOrder.users_before_provider`、`Tier1.hasUser_iff`、`Tier1.reverse_stop_agrees`、`Tier1.recovery_keeps_dependency`、`Tier1.nested_call_during_exit`、`Tier1.provider_stop_prevents_publication`、`individual_stop_releases_unrelated`、`stopping_provider_refuses_new_user` | 逆順走査で選んだ対象の終了判定が個別の依存検査を含む判定と一致する。未公開の起動・回収中に依存先を消滅させる変異を検出する |
| FORMAL-SVC-09 | 通知元と実行実体の結合 | `Tier1.FaultNotice.stale_preserves`、`Tier1.FaultNotice.fresh_consumed_once`、`stale_notice_preserves_request` | 旧通知を現在の実体に配送して回収する変異を検出し、数値の再利用後も旧権限が無効であることを確認する |
| FORMAL-SVC-10 | 回収・起動からの復帰 | `supervisor_waits_for_return`、`Tier1.cleanup_pending`、`Tier1.recovery_running_iff` | 回収復帰前の再起動判断と起動復帰前の公開を検出し、期限を回収復帰時刻から導出する |
| FORMAL-SVC-11 | 全試行の生成手段 | [StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の `Service.covers_attempts`、`Service.restart_requires_factory`、`Service.registry_coverage` | 任意の検査済み行で初回と全再起動に生成手段があり、非空列なら生成手続きが必須となる |
| FORMAL-SVC-12 | 起動順の生成と保存 | `Service.generate_sound`、`reject_duplicate`、`reject_missing`、`reject_cycle` | 元の登録の脱落・重複がなく、依存先が必ず先行することを導く。重複、欠落、循環があれば生成は失敗する |

## 3. テスト検証実績と網羅状況

`TEST-SVC-03`、`TEST-SVC-06` は依存先の検査、`TEST-SVC-07..TEST-SVC-08`、`TEST-SVC-10` は待機・名前解決・メッセージ境界の検査に分ける。公開 IF だけに依存することを確認しても、待機中の挙動は未確認のまま残る。

[service_lifecycle.test.ts](experiments/tssim/tests/service_lifecycle.test.ts) は管理側の `loadService`、`startService`、`stopService` と COOS・IPC の結合を検査する。固定登録の `autoStart: false` で明示ロードを待ち、`prepare` からロード結果を返す。`servicePhase` で管理段階を観測し、受付可否は取得済みチャネルへの送信でも確かめる。

- TEST-SVC-01、TEST-SVC-02、TEST-SVC-08、TEST-SVC-09、TEST-SVC-20 は未登録 URI、ロード結果 4 種、起動中の未公開、重複起動拒否、生成方法と待ち時間列の全組合せを検査する。
- TEST-SVC-04、TEST-SVC-05、TEST-SVC-11 は旧実体の失効、新実体への交換、別サービスで受理済みの要求への正常返信を確認する。TCB の予約枠再利用と旧通知の拒否は TEST-SVC-18 でも検査する。
- TEST-SVC-13、TEST-SVC-14、TEST-SVC-15、TEST-SVC-19 は回収復帰時刻からの期限、稼働期間の境界、再起動待機の取消し、依存先喪失・TCB 登録拒否・初期化失敗後の再ロード失敗、局所停止を検査する。TCB 登録拒否は登録関数の失敗を注入する。
- TEST-SVC-16、TEST-SVC-17 は利用側からの停止と無関係なサービスの停止、未公開の候補・回収・再起動待機中の依存先保持を検査する。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) は個別停止を保留したままゲストが再起動する場合を扱う。

TEST-SVC-12 は [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) で検査する。受信前の障害では旧要求の書き込みは0回、書き込み後・返信前の障害では1回となる。取消し、旧要求の正常応答不在、新規要求への正常応答を別々に確認する。TEST-SVC-13 は TS で再起動期限、上限、終了時のタイマー解除も確認する。

TEST-SVC-16 は [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) で受信前後と正常返信・障害取消しを組み合わせ、強制終了の拒否、競合、受付解除までを確認する。同じ IPC ルータでの明示再起動後、取得済みチャネルに新しい要求だけが届くことも確認する。TEST-SVC-17 は [tier1_interface.test.ts](experiments/tssim/tests/tier1_interface.test.ts) で依存先への送信と逆順停止を検査する。モデル検査では停止待ちの自己遷移を許し、未完了取引を保持したまま回収する変異を反証する。

障害隔離モデルは正常系とガードを外した変異系を検査する。ロードから即座に公開する変異、無関係なサービスまで停止を保留する変異、終了を要求した依存先に新規利用側を追加する変異を含む。再現手順はリポジトリ直下で次を実行する。

```sh
node --test --test-isolation=none experiments/tssim/tests/{service_lifecycle,service_recovery,tier1_interface,tier2_runtime}.test.ts
.venv/bin/python -m experiments.model_checking.models.service_fault_isolation_model
```

## 4. 未検証・スコープ外

- TS の管理試験は COOS の予約枠とホストのサービス処理を使う。製品の WASM サービスへの結線、ヒープの再初期化、実機での回収完了時刻は未検証。
- TEST-SVC-12 の TS 試験は COOS のタスクと IPC ルータを使用する。実機 UART の副作用は未検証。
- `service_load_result_t`のC++列挙型そのもの。
- 物理メモリパーティション分離の実効性（`system_memory.md`/`runtime_memory.md`側）。
