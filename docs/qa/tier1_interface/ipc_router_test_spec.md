# IPCルータ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)
参照実装: [ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts)

URIベースのサービス検索（3段パイプライン）、デバイス種別だけを表すロールとURIインスタンスの分離、ロールベースアクセス制御、ゼロコピー要求・応答（Request Revoke→Rendezvous→Grant→Response、バッファなし同期CSPハンドオフ）、Schedulerによる送信元TCB IDの認証、および受信側のガード付き外部選択（select、一つの宛先チャネルで複数の許可送信元を待つ）を検証する。本APIはCOOSのCSPチャネルそのものであり、有界キューやDrop Handlerは存在しない。

## 2. テストケース一覧
<!-- traceability: {IPCRouter} {IPCDI} {IPCRegistry} {RoleBasedAccessControl} {IPC_Resource_Isolation} {EliminateDataRace} -->

### 2.1 検証因子と独立した期待値
<!-- traceability: {TypeSafeMessaging} {OwnershipTransfer} {RoleBasedAccessControl} -->

| 検証対象 | 因子と水準 | 組み合わせと判定根拠 |
| :--- | :--- | :--- |
| URI検索とRBAC | 送信元9ロール、登録済み8 URI | 72組を全数検査する。許可・拒否の期待値は設計正本の通信許可表から導く。製品のマトリックスは期待値に使用しない。 |
| 送信前拒否 | 他ロール用の登録チャネル、9要素のメッセージ | `send`を実行する。所有者、ページ世代、内容、タスク状態、チャネル待機状態の保全を確認する。拒否後はrollbackなしで同じメッセージを送信する。 |
| 要求・応答移譲 | 要求の送信側先行／受信側先行、応答の送信側先行／受信側先行、エコー／追加KV付き応答 | 8組を全数検査する。各ランデブーの成立前に送信側がサスペンドし、成立後だけ復帰することを確認する。各段階でメッセージの同一性、全KV、埋込みリソースの内容、共有ページの所有者を確認する。 |
| 単一要求制約 | 要求受信前、要求受信後の応答待ち | 2状態で二重送信を拒否する。最初の要求が保全され、応答完了後に同じチャネルを再利用できることを確認する。 |
| キーのビット配置 | 3スコープ、4型コード、24bit識別子の最小／最大 | 24組を全数検査する。期待ビット列は正本の3/5/24bit配置から導く。packとunpackの往復だけで判定しない。 |

送信先 RUNTIME と DEBUGGER は許可送信元がないため登録対象外である。72 組では制御 1 宛先と HAL 6 種の 7 宛先（UART は 2 宛先）を使う。ロール同士の表は登録可否から独立に全 81 セルを検査する。

### 2.2 検証する契約
<!-- traceability: {SelectDetach} {IPCRouter} {IPC_ZeroCopy} {OwnershipTransfer} {SingleWaiterChannel} {PreflightOwnershipPreserve} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-IPCR-01 | 整列済み索引による名前解決 | 同種の複数 URI と未登録 URI を用意する | 構成順を変えて検索し、構成後に入力行と配列を変更して再検索・送信する | 元の番号を返す。後から加えた URI と番号は正引き・逆引きとも未構成のまま | [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §4.3.1、`{IPCRegistry}`、[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)、[system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) の TEST-CONT-01 |
| TEST-IPCR-02 | URI Lookup成功 | 構成済みの公開 URI（例: `fireball://hal/gpio/0`） | `lookup-service(uri)` | 成功値として物理チャネル番号を返す | Stage 1, Stage 2, `{IPCRouter}`, `{IPCRegistry}` |
| TEST-IPCR-03 | URI Lookup失敗 | 未登録URI | `router.lookup(uri)` を呼ぶ | `(ERR_NOT_FOUND, None)` を返し、メッセージ所有権は送信側のまま(`SENDER_OWNS`) | Error1, `{IPCRouter}`, `{IPCRegistry}`, [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-IPCR-04 | ロールベースアクセス制御・許可 | `RUNTIME`→`HAL_GPIO`（許可） | `lookup(uri)` でチャネル取得後 `send(channel, msg)` | `COMPLETED`を返す | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), {RoleBasedAccessControl} |
| TEST-IPCR-05 | ロールベースアクセス制御・拒否 & 偽装防止 | 権限表で `RUNTIME`→`DEBUGGER` の拒否を確認 | 公開中の `CORE_SERVICE` に同ロールから `lookup(uri)` を呼ぶ。また許可ロールが取得した宛先チャネルを非許可ロールから直接指定して `send(channel, msg)` を試行 | `ERR_PERMISSION_DENIED`を返し、TCB ロール検査により偽装送信も拒否され、所有権が送信側のまま維持される | Error2, [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), {RoleBasedAccessControl}, [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-IPCR-06 | 全DENY行・列の意味の確認 | `HAL_*`（6ロールいずれか）を送信元にする | 任意の宛先へ`lookup` | 常に拒否される（HALは通信グラフの葉） | ipc_router.md「全DENY行・列の意味」 |
| TEST-IPCR-07 | 同一メッセージの正常往復 | 認可済みの要求を送信 | 本体と KV 格納先の同一性を記録し、受信後に別実体での返信、元の実体への応答追記と返信を試す | 別実体は拒否する。元の送信者は同じ格納先で応答を読める。移譲中のアクセスと以前の借用は拒否し、値の複製は独立に残る | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)、`{IPC_ZeroCopy}` |
| TEST-IPCR-08 | 未受信の取引との競合 | 同一ロールの A・B が同じ宛先を解決 | A の送信後、B が同じチャネルに繰り返し送信 | B に `err-busy`。B の所有権、内容、未刻印状態と A の取引を保持する | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-IPCR-09 | Drop Handlerが存在しないことの確認 | 要求または応答の相手タスクが到達しない | （該当する強制回収APIは存在しない） | 送信側は要求受信または応答返却までブロックし続ける。キュー内メッセージの強制回収という概念自体が発生しない | 「キューが存在しないことの帰結」 |
| TEST-IPCR-10 | 受信済みの取引との競合 | TEST-IPCR-08 の A の要求を受信済み | B の送信を繰り返し、A への返信または受信者障害による取消し後に再試行 | B は確定前まで `err-busy`。確定後は稼働中の宛先に同じチャネルで送信できる | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-IPCR-11 | 二重所有不在（形式検証と整合） | 任意の移譲シーケンス | 各段階での所有権フィールドを確認 | `sender_ownership != OWNED または receiver_ownership != OWNED` が常に成立 | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) |
| TEST-IPCR-12 | 要求・応答待機 | メッセージがRevokeされIN_FLIGHTになり、相手タスクを到達させない、または受信側が応答しない | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py)とチャネル状態を確認 | 送信側は要求または応答のIN_FLIGHTで待機し続けてもよい。CSP単独の全タスク公平性や有界応答時間を要件にしない | `ipc_router.md`「要求・応答待機の安全性」 |
| TEST-IPCR-13 | kv_pair型スコープのビット構成 | メッセージペイロードを構築 | 型スコープ上位3bit（Functional/Dictionary/Resource）と下位5bit（型）を設定 | 正しくエンコード・デコードされる | kv_pair |
| TEST-IPCR-14 | メッセージの8要素固定長制限 | 送信側が9要素のメッセージを所有する | `send`で拒否を確認し、8要素に修正して同じメッセージを再送する | 9要素では`ERR_MSG_TOO_LARGE`を返す。Revoke、状態変更、rollbackは発生しない。8要素では要求待機へ進む。 | `route_message` |
| TEST-IPCR-15 | DENYエッジへの送信 | RBACマトリックス上でDENYの`(sender_role, target_role)`エッジ | `lookup(uri)` または非認可チャネルへの `send(channel, msg)` | 他の許可ロールが取得したチャネルを使っても TCB の権限検査で`ERR_PERMISSION_DENIED`を返す | route_message、TEST-IPCR-05 と共通の送信拒否 [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts#L98)。TEST-INT-81 のサイズ超過は別条件 |
| TEST-IPCR-16 | CSPチャネルとの同一性 | - | ドキュメント上の記述を確認 | 本APIは[`os_coos.md`](docs/components/tier1_core/os_coos.md)が定めるバッファなし同期ランデブーそのものであり、`{CSP_Handoff}`を主張することを実装が正しく反映している（キューを介した別機構ではない） | 「COOSのCSPチャネルと同一の機構」 |
| TEST-IPCR-17 | 一つのチャネルで複数送信元を待つ | CORE_SERVICE に RUNTIME と DEBUGGER を許可 | 送信先行と受信先行で両ロールの順序を入れ替える | 両者が同じ番号を取得し、最初に受理した一件だけを受信する。受信待ちなら登録を解除して一度だけ起床する | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)、`{SelectDetach}` |
| TEST-IPCR-18 | 異なる許可ロール間の競合 | TEST-IPCR-17 の先行要求が未完了 | 受信前と受信後に別ロールから同じ宛先へ送信し、返信後に再試行 | 未完了時は `err-busy`。待機を追加せず、返信後に同じチャネルで後続送信を受理する | `{SingleWaiterChannel}`、`{SelectDetach}` |
| TEST-IPCR-19 | メッセージ配列データ所有権とビュー提供 | エントリ配列構築 | メッセージ構築と所有権状態別のアクセスを実行する | IPCメッセージはキー・バリュー対のソート配列を所有し、非所有ビューでペイロードを提供する。`IN_FLIGHT`中はエントリへアクセスできない。 | 「IPCメッセージ」（直接借用と失効はテスト検証実績と網羅状況で確認） |
| TEST-IPCR-20 | デバイス種別RoleとURIインスタンスの分離 | 同じデバイス種別のURIを複数構成する | 各URIを検索し、Role・サービスハンドル・CSPチャネルを比較する | Roleは同じデバイス種別値を返し、インスタンスIDはRoleへ含まれない。サービスハンドルとチャネルはURIインスタンスごとに分離され、片方のI/Oが他方のチャネル状態を変更しない。別宛先での交差受信を拒否する | {RoleBasedAccessControl}, {IPCRegistry} |
| TEST-IPCR-21 | 送り元IDのScheduler認証 | 送信元タスクと受信側タスクを異なるTCBで起動する | 送信要求を受信し、`sender_id`を確認する | `sender_id`はSchedulerの送信元TCB `task_id`と一致し、メッセージ入力やルータ引数から変更できない | `{OwnershipTransfer}` |
| TEST-IPCR-22 | 応答コードのpending境界 | 受信直後のメッセージ | `response_code`を確認し、受信側がコードを設定して`reply`する | 受信直後は`0xffffffff`、reply後は設定値となり、pendingのままreplyできない | `{OwnershipTransfer}` |
| TEST-IPCR-23 | エコー応答 | 受信側がKVを変更しない | `reply(message, code)`を実行する | 送信側は同じメッセージオブジェクトを受け取り、要求KVと応答コードを取得する | `{IPC_ZeroCopy}` |
| TEST-IPCR-24 | 追加データ付き応答 | 受信側が`RECEIVER_OWNS` | 受信側がKVを追加して`reply`する | 送信側は追加KVを含む同じメッセージを取得する。物理コピーは発生しない | `{IPC_ZeroCopy}` |
| TEST-IPCR-25 | 応答前の送信側ブロック | 要求のRendezvousが成立し、受信側が処理中 | 受信側がreplyする前のScheduler状態を確認する | 送信元TCBは応答待ちで起床せず、reply後にだけREADYへ戻る | `{OwnershipTransfer}`, [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| TEST-IPCR-26 | 内部KVバッチの構築契約 | 一意なu32 KV、最大8要素、実体容量内 | 正常生成例と重複・容量外・u32外のバッチを書き込む | 正常例はソート済み実体から検索できる。契約違反は書込み前にassertし、全共有バイトを保存する | `ipc_router.md` |
| TEST-IPCR-27 | KVエントリのu64 wire配置 | keyとvalueに異なる32bitパターンを使う | SharedBlockのwriterとreaderを別々に実行する | u64上位32bitはkey、下位32bitはvalueである。writerの全byte列を独立した既知値と比較する。readerには規定byte列を直接入力する。隣接領域を保存する | `ipc_router.md`「IPCメッセージ」 |
| TEST-IPCR-28 | 同一ロールの異なる宛先への往復 | 同じ HAL ロールで monotonic と realtime を別 URI として構成し、各時計に異なる既知の応答値を設定 | RUNTIME、CORE_SERVICE、DEBUGGER の各許可ロールから両 URI へ送信し、宛先実体と応答値を照合する。停止・再開と送信ロール間でのチャネルの共有を確認する | どの許可ロールも指定した時計だけを呼ぶ。停止中は新規要求を拒否し、旧要求は後継へ配送しない。未結線時は受信タスクを開始しない | {IPCRegistry} {RoleBasedAccessControl} |
| TEST-IPCR-29 | 返信前の再受信 | 受信者が先行要求を所有中 | 同じ受信者が再度受信する | 受信者の契約違反を検出する。待機登録も要求の差し替えも行わず、受信者の終了時に元の取引を取り消す。送信者は取消しを観測し、後続の送信を受理できる | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)、`IpcChannel.receive_before_reply_faults` |
| TEST-IPCR-30 | 受信権限の寿命 | 同じロールで担当先のあるタスクと未割当てタスクを用意する | 空の時と送信待ちの時に未割当てで受信する。終了した実体の ID を再利用し、同じチャネルを指定して再試行する | 未割当てと旧実体は待機せず権限拒否。待機登録と先行要求を変更せず、現在の担当実体だけが元の要求を受け取り返信できる | [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) |
| TEST-IPCR-31 | SHM の移譲先と取引の一致 | SHM を含む要求を受信待ちの担当タスクへ送る | 同じ要求を別チャネルの通常の CSP 通信で渡す。元の担当タスクを受信前後の各時点で終了し、同じ ID と担当先で再登録する | 別チャネルでは Grant せず、元の取引でだけ受信・返信できる。終了時は送信者に返還し、後任は旧要求に返信できず返還された SHM も取得できない | [ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts) |

### 形式検証の確認項目
<!-- traceability: {OwnershipTransfer} {SingleWaiterChannel} {PreflightOwnershipPreserve} {EliminateDataRace} {IPCRouter} {ResourceLifecycle} {StateConsistency} -->

以下は [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) の CTL 検証・`guards=False` 変異反証と [IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean)・[IpcMessage.lean](experiments/lean4/Fireball/Tier1/Interface/IpcMessage.lean) の証明を対応付ける。

| 形式検証ID | 検証項目 | 性質 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-IPCR-01 | 所有権移譲の二重所有不在 | `AG(Not(double_owned))`（`double_ownership_freedom_proof`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-02 | 単一待機者の孤児化不在 | `AG(Not(orphaned))`（`single_waiter_no_orphaning`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-03 | preflight 拒否時の所有権保全 | `AG(Not(preflight_leaked))`（`preflight_rejection_preserves_ownership`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-04 | 応答受信前の送信側再開禁止 | `AG(Not(sender_replied_before_response))`（`sender_unblocks_only_after_response`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-05 | 別チャネルでの受信 | `wrong_channel_keeps_mailbox` | 次状態で配送待ちを保つ。別経路への Grant で反証 |
| FORMAL-IPCR-06 | 受信者終了 | `receiver_exit_restores_sender` | 次状態で生存送信者が所有する。解放への遷移で反証 |
| FORMAL-IPCR-07 | 送信者 ID 再利用 | `sender_exit_reclaims_before_reuse`、`reused_id_cannot_inherit_grant` | ID 再利用前に旧要求の領域を回収する。回収を飛ばす経路と新タスクへの Grant で反証 |
| FORMAL-IPCR-08 | 受信待ち一件の解除 | `select_detaches_receiver` | どちらの送信元との成立時も待機中の終了時も旧登録は 0 件。解除を省く変異で反証 |
| FORMAL-IPCR-09 | 取消しと復元失敗の通知 | `restored_reports_cancellation`、`conflict_reports_failure` | 所有権返還後、旧写像の復元成否に対応する通知を返す。通知の入替えを検出する。 |
| FORMAL-IPCR-10 | 競合時の事前拒否 | `busy_preserves_transaction`、`IpcChannel.safe`、`shared_busy`、`contenders_preserve_first`、`select_first`、`busy_preserves`、`receive_still_busy`、`reuse`、`reuse_after_cancel`、`cycle` | 受信前後の二重受理を変異で検出し、任意の操作列で宛先あたり最大 1 件とする。再試行の公平性は対象外 |
| FORMAL-IPCR-11 | 正常返信の実体と排他性 | `IpcMessage.preserve_identity`、`exclusive`、`in_flight_inaccessible`、`reject_substitute`、`round_trip`、`snapshot_after_reply`、`reply_returns_same_message` | 元の割当てを送信者に返す。別割当てへの差し替えは、二重所有を生じない場合でも反証できる |
| FORMAL-IPCR-12 | 宛先から HAL への結線 | [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean) の `HalRoute.resolve_iff`、`driver_for_lookup`、`outside_block`、`dedicated`、`direct_binding` | ドライバごとに異なる受信枠を使い、URI から得た番号は担当行と一致する。連続配置では範囲外の番号に対応がない |
| FORMAL-IPCR-13 | 担当先と稼働実体の結合 | [IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean) の `IpcChannel.receive_requires_binding`、`receive_for_lookup`、`receive_waiting_iff`、`unassigned_preserves`、`stale_receiver_preserves` | 許可された送信者の宛先に要求が一件待つ場合、担当先と現在の受信実体がともに一致するときに限り配送する。未割当てや失効時は取引を維持する |
| FORMAL-IPCR-14 | SHM の移譲先と取引の一致 | [IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean) の `IpcChannel.grant_waiting`、`grant_bound`、`stale_grant_preserves`、`reply_to_sender`、`wrong_receiver_preserves`、`stale_finish_preserves`、`cancel_bound` | 現在の要求を担当する生存実体にだけ Grant する。別の取引や受信者の返信では所有者を変えない。正常返信は記録した送信者へ戻し、取消しは送信者の生存に従って返還または回収する |

### 実装上の注意点に対応する検証
<!-- traceability: {SingleWaiterChannel} {PreflightOwnershipPreserve} {GOTCHA-IPC-01} {GOTCHA-IPC-02} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-IPC-02 | 配送から返信までの同一性 | 送信先行と受信先行、同ロールの別チャネルを用意 | 配送後のスケジュール、別チャネル受信、受信実行の前後での各当事者の終了、ID 再利用後の返信を試す | 正常時は応答確定後に一度だけ再開。取消しは正常応答と区別し、生存者の所有権と旧アドレスの値を検査する。衝突時は新しい写像を保つ | 要求・応答移譲（[`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)） |
| GOTCHA-IPC-01 | 返信拒否時の全件保全 | 受信者が先頭の SHM をマップし、末尾に他者所有または重複のハンドルを追加 | 返信を試み、各所有者、先頭の読書き、応答コードを検査する。末尾を正当な別の SHM に直して再送する | 拒否時は全所有者とマッピングを保持し pending のまま。成功時だけ両方が要求元に戻り、旧マッピングは失効する | 要求・応答移譲（[`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)） |
| {SingleWaiterChannel} | 受理境界 | 別の許可タスクが送信済み | 同一宛先へ送信する | IPC は `err-busy` を返し、先行取引を維持する。内部待機の二重登録は COOS 側で検証する | [ipc_router.md](docs/components/tier1_interface/ipc_router.md)、TEST-COOS-05 |
| {PreflightOwnershipPreserve} | Preflight Rejection による所有権保全 | RBAC 拒否エッジまたは未登録 URI 宛のメッセージ送信 | `send` を実行 | 権限・URI・サイズ検証がメッセージ Revoke（所有権剥奪）の前に先行して行われ、エラー時は所有権が `SENDER_OWNS` のまま1ミリも動かない。 | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), `{OwnershipTransfer}` |

## 3. テスト検証実績と網羅状況

以下は TEST-IPCR の番号ごとの確認範囲。TS の 選択受信試験（[`ipc_select.test.ts`](experiments/tssim/tests/ipc_select.test.ts)） は引数なしの受信を通す。明示チャネル指定の試験だけでは 17・18 を満たさない。

| 番号 | 証拠と残る条件 |
| --- | --- |
| 02〜06、15、20、21 | 9 ロール × 8 URI の検索、全 81 セルの権限表、非許可ロールのチャネル流用拒否、同種サービスの分離、送信元 ID を確認する。全 DENY 列は登録前に拒否する |
| 08、10 | 配送前後に競合送信を繰り返し、両者の状態と空きブロック数を検査する。返信後と取消し後に同じ番号で別の要求を受理する |
| 07 | 送受信でメッセージの同一性、追記前後で共有ブロックの同一性とバイト列を確認する。別実体の返信を拒否する。実機配置は未検証 |
| 11、12、14、22〜25 | 選択受信試験と 取引試験（[`ipc_transaction.test.ts`](experiments/tssim/tests/ipc_transaction.test.ts)） で両到着順、所有者、8件と9件の境界、応答と再開を照合。無期限待機は形式モデルで扱う |
| 01、09、16 | URI の構成順と検索結果、入力変更後の経路保存、アイドル後の未配送要求、予約を除いた宛先別チャネルを確認する。ROM 上の URI 順配置は未検証 |
| 13、19、26、27 | TS の KV 試験（[`ipc_wire.test.ts`](experiments/tssim/tests/ipc_wire.test.ts)） で型のビット境界、配送中の拒否、返信と ID 再利用後の失効、入力全件の事前検査、既知のリトルエンディアン列と隣接バイトを確認。送受信はメッセージ内の固定長領域を共有し、非整列の wire 試験では同じ読み書き処理を単独で実行する。C++ の実体配置と読出し回数は未検証 |

- 仕様書に定義した対象ケースは `TEST-IPCR-01..TEST-IPCR-31` である。
- [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) で受信権限の失効、実体の交代、再送の不在を検査する。TEST-IPCR-29 は再受信時の待機登録不在と元の送信者への取消し、TEST-IPCR-31 は [ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts) で別チャネルや交代後の受信者への誤った SHM 移譲の拒否を確認する。
- 要求と応答の双方に同期ランデブーを適用する契約のうち、応答側先行時の送信側サスペンド経路はランデブー成立境界の直接検証対象として追跡する。直接借用における 8要素探索の上限は KV 読出し 5回以下とし、新しい所有者による再借用と `IN_FLIGHT` 中のアクセス拒否を合格条件とする。

- TEST-IPCR-28 は [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) で 3 ロール × 2 宛先のチャネル番号、時計のハンドル、返信値を確認する。予約で番号が飛ぶ場合も同じ時計に届く。予約で番号が移動した 4 宛先に送信し、別々の TCB が単一の URI を担当することを確認する。未結線時は起動を拒否する。異なる時計の同時要求には処理順を問わず各 1 回返信する。標準出力の FLUSH・CLOSE に別ハンドルを渡しても標準出力だけを呼ぶ。停止と障害時の既存要求は [system_service_test_spec.md](docs/qa/tier1_interface/system_service_test_spec.md) の TEST-SVC-12・16・17 に従う。

### 受信選択の観測範囲
<!-- traceability: {SelectDetach} {IPC_Resource_Isolation} -->

TEST-IPCR-17・18 と TEST-COOS-12 は、一つの宛先で受信が先行する場合を [csp_handoff_model.py](experiments/model_checking/models/csp_handoff_model.py) と照合する。[select_trace.py](experiments/model_checking/select_trace.py) は CTL 式を検査し、到達可能な待機状態から出る 3 分岐のラベルだけを渡す。[verify_ipc_select_trace.mjs](tools/fireball/ipc_select_trace/verify_ipc_select_trace.mjs) が期待値を導き、[select_trace.ts](experiments/tssim/tests/select_trace.ts) の実測と突き合わせる。RUNTIME と DEBUGGER は起床入口で登録解除済み、起床 1 回、配送元が一致する。終了時は待機解除のみで起床も配送もない。

誤った観測 3 件、TS の解除漏れ・解除遅延・終了時の解除漏れ、起床記録や分岐の欠落を検出する。実行手順は [README.md](tools/README.md) に従う。製品 C++ の待機解除順序は未検証。

## 4. 未検証・スコープ外

[id_bitmap.test.ts](experiments/tssim/tests/id_bitmap.test.ts) の TEST-CFG-16 は実時間時計の購読待機中に単調時計が返信し、元の要求は未完了であることも検査する。実機の時刻精度とコルーチンの実サイズは対象外。

- `{LowLatencyLookup}` の整数索引の測定条件は [system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) §3 に従う。URI の名前解決全体は未計測。
- C++実装での`fireball::flat_map_view<std::string_view, registry_entry>`のROM配置詳細。
- 応答側先行で`reply`する同期ランデブー境界の本番C++実装検証。
- 全操作列における二重所有不在と無期限待機の安全性。有限操作列の状態検査と形式モデルの証拠を分ける。
- 実機MPU/PTE/TLBによる物理隔離検証（物理ページアクセス契約は [`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md) を正本とする）。
