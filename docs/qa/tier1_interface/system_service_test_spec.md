# サービス テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_service.md`](docs/components/tier1_interface/system_service.md)
参考実装: [`service_concept.py`](docs/components/tier1_interface/concepts/service_concept.py)

サービス分離・障害隔離・自己再起動、およびサービス境界の振る舞いを検証する。WASI Preview1 からHAL IFへの変換はTier 3ゲストアダプタのテスト仕様の責務とする。

## 2. テストケース一覧
<!-- traceability: {IPCRouter} {SelfReboot_via_Event} {FaultTolerant} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SVC-01 | サービスロード成功 | 有効なURI | `load_service(uri)` | `SUCCESS`を返し、サービスを`Loaded`にする。ゲスト実行はまだ開始しない | `service_concept.py` |
| TEST-SVC-02 | サービスロード失敗時のリカバリー戦略 | 固定構成URIと下位初期化結果`RETRY`/`RESTART`/`PANIC` | `load_service(uri)`へ各結果を与えて初期化完了前に返す | 同じ回復戦略を返し、サービスを`Running`へ遷移させない。`IGNORE`は非適用。再試行回数やエスカレーションは`RecoveryManager`の責務 | `service_concept.py` `test_load_failures_return_recovery_strategy_without_starting_service` |
| TEST-SVC-03 | サービスから公開IFへのアクセス境界 | サービスが稼働中 | サービスが公開インターフェースを呼び出す | サービスはゲスト側アダプタや物理ドライバの内部構造を保持しない | `{META_FaultIsolation}` |
| TEST-SVC-04 | サービス障害の局所化 | サービスが異常終了 | 他サービスの状態を確認する | 失敗したサービス以外の状態は変更されない | `{META_FaultIsolation}`, `service_concept.py` `test_fault_isolation_and_targeted_restart` |
| TEST-SVC-05 | サービス再起動後の隔離 | サービスが再起動する | 対象サービスを再ロードする | 対象のTCB・ヒープだけが初期化される | `SelfReboot_via_Event`, `service_concept.py` `test_fault_isolation_and_targeted_restart` |
| TEST-SVC-06 | サービスから物理実装への非依存 | HALやドライバが差し替えられる | 同じ公開IFを利用する | サービス仕様の変更なしに実装を差し替えられる | `CleanArchitecture` |
| TEST-SVC-07 | サービス境界の待機 | サービスがIPC応答を待つ | IPC境界で待機する | サービスの状態遷移だけが変化し、HAL内部の待機方式は漏れない | `IPCRouter` |
| TEST-SVC-08 | サービスの公開URI利用 | 有効なサービスURI | `load_service(uri)`相当を呼ぶ | 固定構成のURIだけがロード対象になる | `{META_ConfigurableSystem}` |
| TEST-SVC-09 | ロード後の明示起動 | `Loaded`のサービス | `start_guest(uri)` | `Running`へ遷移する | `system_service.md` 状態遷移図, `service_concept.py` |
| TEST-SVC-10 | サービスメッセージ境界 | - | メッセージを公開境界へ渡す | サービス仕様はHALの内部コマンドIDを定義しない | `IPCRouter` |
| TEST-SVC-11 | サービス障害の自己再起動 | サービスが異常終了 | 障害イベント通知 | TCBスロットがリセットされ、当該サービスのみ再初期化される（他サービス波及なし） | 「自己再起動」`SelfReboot_via_Event`, `service_concept.py` `test_fault_isolation_and_targeted_restart` |
| TEST-SVC-12 | 再起動による失敗要求の自動再実行禁止 | 外部副作用を伴う要求の処理中に障害を確認する | 対象を再初期化し、操作回数と応答を観測する | 初期化成功でも元要求の成功を返さず、元操作の回数を増やさない。他サービスの状態は変わらない | `{SelfReboot_via_Event}`、[`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py)（抽象モデル） |

### 形式検証の確認項目
<!-- traceability: {FaultTolerant} {ServiceSelfReboot} {SelfReboot_via_Event} -->

以下は [`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py) および [`Tier1.lean`](experiments/lean4/Fireball/Tier1.lean) に対する検証項目である。

| 形式検証ID | 検証項目 | 性質 / 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-SVC-01 | 再起動時の失敗要求リプレイ不在 | `AG(Not(request_replayed))`（`restart_never_replays_failed_request`）、`Tier1.restartAt_discards_failed_request` | モデル検査・Lean 4 双方で成立し、変異モデルで反証される |
| FORMAL-SVC-02 | 他サービスへのクラッシュ非伝播 | `AG(Not(corrupted_peer))`（`crash_does_not_propagate`）、`Tier1.restartAt_isolates_other_services` | モデル検査・Lean 4 双方で成立し、変異モデルで反証される |
| FORMAL-SVC-03 | 異常サービスの復帰 | `AG(down -> AF(up))`（`crashed_service_always_recovers`） | 通常モデルで成立し、変異モデルで反証される |

## 3. テスト検証実績と網羅状況

`TEST-SVC-03`、`TEST-SVC-06` は依存先の検査、`TEST-SVC-07..TEST-SVC-08`、`TEST-SVC-10` は待機・名前解決・メッセージ境界の検査に分ける。公開 IF だけに依存することを確認しても、待機中の挙動は未確認のまま残る。

概念モデル（[`service_concept.py`](docs/components/tier1_interface/concepts/service_concept.py)）および形式モデル（[`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py)）で、ロード失敗時リカバリー戦略、障害隔離、対象サービス再起動の基本遷移を検査している。実ランタイムへの統合検証は本番実装で実施する。

## 4. 未検証・スコープ外

- TEST-SVC-01, TEST-SVC-02, TEST-SVC-04, TEST-SVC-05, TEST-SVC-09, TEST-SVC-11の実ランタイムサービス実装への統合は未検証である。概念モデルの状態を、実ランタイムのTCBとヒープの状態に対応付ける証拠が必要である。
- TEST-SVC-12の実サービス要求・IPC後始末との統合は未実装である。reset callbackの操作回数から実TCB・Runtime・heapの再初期化を主張しない。
- `service_load_result_t`のC++列挙型そのもの。
- 物理メモリパーティション分離の実効性（`system_memory.md`/`runtime_memory.md`側）。
