# IPCルータ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)
参考実装: [`ipc_router_concept.py`](docs/components/tier1_interface/concepts/ipc_router_concept.py)（`flat_view_concept.py`のFlatMapViewを利用）

URIベースのサービス検索（3段パイプライン）、デバイス種別だけを表すロールとURIインスタンスの分離、ロールベースアクセス制御、ゼロコピー要求・応答（Request Revoke→Rendezvous→Grant→Response、バッファなし同期CSPハンドオフ）、Schedulerによる送信元TCB IDの認証、および受信側のガード付き外部選択（select、複数の許可された送信元エッジを同時に待ち受ける）を検証する。本APIはCOOSのCSPチャネルそのものであり、有界キューやDrop Handlerは存在しない。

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

送信先RUNTIMEはURIレジストリへ登録されていない。72組の分母には含めない。同種デバイスの複数URI構成は、参考実装の専用ケースで検証する。

### 2.2 検証する契約
<!-- traceability: {SelectDetach} {IPCRouter} {IPC_ZeroCopy} {OwnershipTransfer} {SingleWaiterChannel} {PreflightOwnershipPreserve} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-IPCR-01 | レジストリは実際にFlatMapView（O(log N)二分探索） | - | `_REGISTRY`の型を確認 | `dict`ではなく`FlatMapView`のインスタンスである | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), `{IPCRegistry}`, `ipc_router_concept.py` `test_registry_is_a_real_flat_map_view_not_a_dict` |
| TEST-IPCR-02 | URI Lookup成功 | 登録済みURI（例: `fireball://hal/gpio/0`） | `router.lookup(uri)` | `(COMPLETED, channel)` オブジェクトを返す | Stage 1, Stage 2, `{IPCRouter}`, `{IPCRegistry}` |
| TEST-IPCR-03 | URI Lookup失敗 | 未登録URI | `router.lookup(uri)` を呼ぶ | `(ERR_NOT_FOUND, None)` を返し、メッセージ所有権は送信側のまま(`SENDER_OWNS`) | Error1, `{IPCRouter}`, `{IPCRegistry}`, `ipc_router_concept.py` `test_unregistered_uri_is_rejected` |
| TEST-IPCR-04 | ロールベースアクセス制御・許可 | `RUNTIME`→`HAL_GPIO`（許可） | `lookup(uri)` でチャネル取得後 `send(channel, msg)` | `COMPLETED`を返す | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), {RoleBasedAccessControl} |
| TEST-IPCR-05 | ロールベースアクセス制御・拒否 & 偽装防止 | `RUNTIME`→`DEBUGGER`（拒否） | `lookup(uri)` を呼ぶ。また他ロールのチャネルを直接指定して `send(channel, msg)` を試行 | `ERR_PERMISSION_DENIED`を返し、TCB ロール検査により偽装送信も拒否され、所有権が送信側のまま維持される | Error2, [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), {RoleBasedAccessControl}, `ipc_router_concept.py` `test_permission_denied` |
| TEST-IPCR-06 | 全DENY行・列の意味の確認 | `HAL_*`（6ロールいずれか）を送信元にする | 任意の宛先へ`lookup` | 常に拒否される（HALは通信グラフの葉） | ipc_router.md「全DENY行・列の意味」 |
| TEST-IPCR-07 | ゼロコピー要求・応答所有権移譲 | 許可されたURIへの送信 | `lookup`→`send(channel, msg)`→`receive()`→`reply(msg, response_code)` | Schedulerのsender/reply stamperが共有メモリのRevokeを行い、Schedulerが対象TCBの実行コンテキストでGrant/Claimする。要求で`SENDER_OWNS`→`IN_FLIGHT`→`RECEIVER_OWNS`、応答で`RECEIVER_OWNS`→`IN_FLIGHT`→`SENDER_OWNS`と遷移し、送信側は応答取得までブロックする | 「所有権移譲」, `{OwnershipTransfer}` |
| TEST-IPCR-08 | 単一待機者制約（キュー化されないことの確認） | 同一エッジへ1件送信済み（未受信） | 同一エッジへさらに1件`send` | `ERR_QUEUE_FULL`のような差し戻しではなく、`AssertionError`（プログラミングエラー）となる——2件目を保持する「キュー」がそもそも存在しない | 「Revoke」, `ipc_router_concept.py` `test_no_queue_full_state_exists` |
| TEST-IPCR-09 | Drop Handlerが存在しないことの確認 | 要求または応答の相手タスクが到達しない | （該当する強制回収APIは存在しない） | 送信側は要求受信または応答返却までブロックし続ける。キュー内メッセージの強制回収という概念自体が発生しない | 「キューが存在しないことの帰結」 |
| TEST-IPCR-10 | 要求・応答の直列性 | 同一チャネル（エッジ）は応答完了まで1トランザクションだけ保持する | 1件目を受信させ、応答前に2件目を送信 | 2件目は同一チャネル上の応答完了前に受理されず、応答後にだけ次の要求が送信できる | 「単一待機者制約」 |
| TEST-IPCR-11 | 二重所有不在（形式検証と整合） | 任意の移譲シーケンス | 各段階での所有権フィールドを確認 | `sender_ownership != OWNED または receiver_ownership != OWNED` が常に成立 | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) |
| TEST-IPCR-12 | 要求・応答待機 | メッセージがRevokeされIN_FLIGHTになり、相手タスクを到達させない、または受信側が応答しない | [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py)とチャネル状態を確認 | 送信側は要求または応答のIN_FLIGHTで待機し続けてもよい。CSP単独の全タスク公平性や有界応答時間を要件にしない | `ipc_router.md`「要求・応答待機の安全性」 |
| TEST-IPCR-13 | kv_pair型スコープのビット構成 | メッセージペイロードを構築 | 型スコープ上位3bit（Functional/Dictionary/Resource）と下位5bit（型）を設定 | 正しくエンコード・デコードされる | kv_pair |
| TEST-IPCR-14 | メッセージの8要素固定長制限 | 送信側が9要素のメッセージを所有する | `send`で拒否を確認し、8要素に修正して同じメッセージを再送する | 9要素では`ERR_MSG_TOO_LARGE`を返す。Revoke、状態変更、rollbackは発生しない。8要素では要求待機へ進む。 | `route_message` |
| TEST-IPCR-15 | DENYエッジへの送信 | RBACマトリックス上でDENYの`(sender_role, target_role)`エッジ | `lookup(uri)` または非認可チャネルへの `send(channel, msg)` | 対応するCSPチャネルが存在しない（`None`）またはTCBロール不一致のため`ERR_PERMISSION_DENIED`を返す | route_message |
| TEST-IPCR-16 | CSPチャネルとの同一性 | - | ドキュメント上の記述を確認 | 本APIは[`os_coos.md`](docs/components/tier1_core/os_coos.md)が定めるバッファなし同期ランデブーそのものであり、`{CSP_Handoff}`を主張することを実装が正しく反映している（キューを介した別機構ではない） | 「COOSのCSPチャネルと同一の機構」 |
| TEST-IPCR-17 | 受信側のガード付き外部選択（select）: 複数エッジからの受信 | `CORE_SERVICE`は`RUNTIME`と`DEBUGGER`の双方からALLOW（RBACマトリックス） | 受信側を先にブロックさせた後、`DEBUGGER`から送信 | `receive()` を呼ぶだけで `DEBUGGER` からのメッセージを受信できる（送信元ロールやURIの事前指定不要） | 「Rendezvous」, 「receive_message」, `ipc_router_concept.py` `test_receive_selects_whichever_allowed_sender_is_ready`, [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| TEST-IPCR-18 | select解決後の敗退エッジの解除（1チャネル1待機者の維持） | TEST-IPCR-17の状態で`DEBUGGER`エッジが成立した直後 | 成立しなかった`RUNTIME`→`CORE_SERVICE`エッジの状態を確認し、続けて新規の受信側・送信側でそのエッジを使用する | 敗退エッジの待機者登録が解除されており（`waiter_dir == NONE`）、後続の`RUNTIME`→`CORE_SERVICE`ランデブーが独立して正常に成立する（stale waiterとして残らない） | [`os_coos.md`](docs/components/tier1_core/os_coos.md) SelectGroup解除処理 |
| TEST-IPCR-19 | メッセージ配列データ所有権とビュー提供 | エントリ配列構築 | メッセージ構築と所有権状態別のアクセスを実行する | IPCメッセージはキー・バリュー対のソート配列を所有し、非所有ビューでペイロードを提供する。`IN_FLIGHT`中はエントリへアクセスできない。 | 「IPCメッセージ」（直接借用と失効はテスト検証実績と網羅状況で確認） |
| TEST-IPCR-20 | デバイス種別RoleとURIインスタンスの分離 | 同じデバイス種別のURIを複数登録する | 各URIを検索し、Role・サービスハンドル・CSPチャネルを比較する | Roleは同じデバイス種別値を返し、インスタンスIDはRoleへ含まれない。サービスハンドルとチャネルはURIインスタンスごとに分離され、片方のI/Oが他方のチャネル状態を変更しない。`ipc_router_concept.py` の `test_same_role_uri_instances_use_distinct_channels` が交差受信を検出する | {RoleBasedAccessControl}, {IPCRegistry} |
| TEST-IPCR-21 | 送り元IDのScheduler認証 | 送信元タスクと受信側タスクを異なるTCBで起動する | 送信要求を受信し、`sender_id`を確認する | `sender_id`はSchedulerの送信元TCB `task_id`と一致し、メッセージ入力やルータ引数から変更できない | `{OwnershipTransfer}` |
| TEST-IPCR-22 | 応答コードのpending境界 | 受信直後のメッセージ | `response_code`を確認し、受信側がコードを設定して`reply`する | 受信直後は`0xffffffff`、reply後は設定値となり、pendingのままreplyできない | `{OwnershipTransfer}` |
| TEST-IPCR-23 | エコー応答 | 受信側がKVを変更しない | `reply(message, code)`を実行する | 送信側は同じメッセージオブジェクトを受け取り、要求KVと応答コードを取得する | `{IPC_ZeroCopy}` |
| TEST-IPCR-24 | 追加データ付き応答 | 受信側が`RECEIVER_OWNS` | 受信側がKVを追加して`reply`する | 送信側は追加KVを含む同じメッセージを取得する。物理コピーは発生しない | `{IPC_ZeroCopy}` |
| TEST-IPCR-25 | 応答前の送信側ブロック | 要求のRendezvousが成立し、受信側が処理中 | 受信側がreplyする前のScheduler状態を確認する | 送信元TCBは応答待ちで起床せず、reply後にだけREADYへ戻る | `{OwnershipTransfer}`, [`os_coos.md`](docs/components/tier1_core/os_coos.md) |
| TEST-IPCR-26 | 内部KVバッチの構築契約 | 一意なu32 KV、最大8要素、実体容量内 | 正常生成例と重複・容量外・u32外のバッチを書き込む | 正常例はソート済み実体から検索できる。契約違反は書込み前にassertし、全共有バイトを保存する | `ipc_router.md` |
| TEST-IPCR-27 | KVエントリのu64 wire配置 | keyとvalueに異なる32bitパターンを使う | SharedBlockのwriterとreaderを別々に実行する | u64上位32bitはkey、下位32bitはvalueである。writerの全byte列を独立した既知値と比較する。readerには規定byte列を直接入力する。隣接領域を保存する | `ipc_router.md`「IPCメッセージ」 |

### 形式検証の確認項目
<!-- traceability: {OwnershipTransfer} {SingleWaiterChannel} {PreflightOwnershipPreserve} {EliminateDataRace} -->

以下は [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) に対する CTL 検証・`guards=False` 変異反証である。

| 形式検証ID | 検証項目 | 性質 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-IPCR-01 | 所有権移譲の二重所有不在 | `AG(Not(double_owned))`（`double_ownership_freedom_proof`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-02 | 単一待機者の孤児化不在 | `AG(Not(orphaned))`（`single_waiter_no_orphaning`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-03 | preflight 拒否時の所有権保全 | `AG(Not(preflight_leaked))`（`preflight_rejection_preserves_ownership`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-04 | 応答受信前の送信側再開禁止 | `AG(Not(sender_replied_before_response))`（`sender_unblocks_only_after_response`） | 通常モデルで成立し、変異モデルで反証される |
| FORMAL-IPCR-05 | 別チャネルでの受信 | `wrong_channel_keeps_mailbox` | 次状態で配送待ちを保つ。別経路への Grant で反証 |
| FORMAL-IPCR-06 | 受信者終了 | `receiver_exit_restores_sender` | 次状態で生存送信者が所有する。解放への遷移で反証 |
| FORMAL-IPCR-07 | 送信者 ID 再利用 | `reused_id_cannot_inherit_grant` | 旧要求の領域を回収する。新タスクへの Grant で反証 |
| FORMAL-IPCR-08 | 選択受信の登録解除 | `select_detaches_all_edges` | 2 本のどちらが成立しても待機中に終了しても次状態の旧登録は 0 件。敗退登録を残す変異で反証 |

### 実装上の注意点に対応する検証
<!-- traceability: {SingleWaiterChannel} {PreflightOwnershipPreserve} {GOTCHA-IPC-01} {GOTCHA-IPC-02} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-IPC-02 | 配送から返信までの同一性 | 送信先行と受信先行、同ロールの別チャネルを用意 | 配送後のスケジュール、別チャネル受信、受信実行の前後での各当事者の終了、ID 再利用後の返信を試す | 正常時は応答確定後に一度だけ再開。取消しは正常応答と区別し、生存者の所有権と旧アドレスの値を検査する。衝突時は新しい写像を保つ | 要求・応答移譲（[`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)） |
| GOTCHA-IPC-01 | 返信拒否時の全件保全 | 受信者が先頭の SHM をマップし、末尾に他者所有または重複のハンドルを追加 | 返信を試み、各所有者、先頭の読書き、応答コードを検査する。末尾を正当な別の SHM に直して再送する | 拒否時は全所有者とマッピングを保持し pending のまま。成功時だけ両方が要求元に戻り、旧マッピングは失効する | 要求・応答移譲（[`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)） |
| {SingleWaiterChannel} | 単一要求・応答トランザクションとキュー完全不在 | 同一 CSP エッジへ要求を送信し、応答待ち状態にする | 同一エッジへさらに `send` を試行 | `ERR_QUEUE_FULL` のような差し戻しエラーではなく、即座にアサーション違反（プログラミングエラー）で停止する。 | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) |
| {PreflightOwnershipPreserve} | Preflight Rejection による所有権保全 | RBAC 拒否エッジまたは未登録 URI 宛のメッセージ送信 | `send` を実行 | 権限・URI・サイズ検証がメッセージ Revoke（所有権剥奪）の前に先行して行われ、エラー時は所有権が `SENDER_OWNS` のまま1ミリも動かない。 | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md), `{OwnershipTransfer}` |

## 3. テスト検証実績と網羅状況

以下は TEST-IPCR の番号ごとの確認範囲。TS の 選択受信試験（[`ipc_select.test.ts`](experiments/tssim/tests/ipc_select.test.ts)） は引数なしの受信を通す。明示チャネル指定の試験だけでは 17・18 を満たさない。

| 番号 | 証拠と残る条件 |
| --- | --- |
| 02〜06、15、20、21 | TS で URI 検索、全81セルの権限表、別ロールのチャネル流用拒否、同種サービスの分離、送信元 ID を確認。全 DENY 列はサービス登録前に拒否するため、登録済み DEBUGGER 宛ての検索拒否は未検証 |
| 07、08、10〜12、14、17、18、22〜25 | 選択受信試験と 取引試験（[`ipc_transaction.test.ts`](experiments/tssim/tests/ipc_transaction.test.ts)） で両到着順、敗退エッジの即時再利用、二重送信拒否、所有者、8件と9件の境界、応答と再開を照合。無期限待機は形式モデルで扱う |
| 01、09、16 | 概念モデルまたは設計とコードの照合対象。TS のハッシュ索引は ROM 上の URI 順配置の証拠にはならない |
| 13、19、26、27 | TS の KV 試験（[`ipc_wire.test.ts`](experiments/tssim/tests/ipc_wire.test.ts)） で型のビット境界、配送中の拒否、返信と ID 再利用後の失効、入力全件の事前検査、既知のリトルエンディアン列と隣接バイトを確認。送受信はメッセージ内の固定長領域を共有し、共有ブロック上の wire 試験は同じ読み書き処理を単独で実行する。C++ の実体配置と読出し回数は未検証 |

- 仕様書に定義した対象ケースは `TEST-IPCR-01..TEST-IPCR-27` である。
- 概念モデル（[`ipc_router_concept.py`](docs/components/tier1_interface/concepts/ipc_router_concept.py)）および形式モデル（[`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py)）でランデブーと所有権遷移の基本契約を確認している。本番 C23/C++23 実装での実行検証は未実施とする。
- 要求と応答の双方に同期ランデブーを適用する契約のうち、応答側先行時の送信側サスペンド経路はランデブー成立境界の直接検証対象として追跡する。直接借用における 8要素探索の上限は KV 読出し 5回以下とし、新しい所有者による再借用と `IN_FLIGHT` 中のアクセス拒否を合格条件とする。

### 受信選択の観測範囲
<!-- traceability: {SelectDetach} {IPC_Resource_Isolation} -->

`TEST-IPCR-17`、`TEST-IPCR-18` と `TEST-COOS-12` のうち、受信側が二つのエッジで先に待つ場合を照合する。[`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) の到達可能な選択状態から、各送信元の成立と待機中の終了を取り出す。[`select_trace.ts`](experiments/tssim/tests/select_trace.ts) は実際の IPC と COOS を通し、登録集合、起床回数と直前の登録集合、完了時の状態、受信した送信元を記録する。成立時は起床より先に全登録が消え、終了時は起床が一度もないことを確認する。

モデルの転送中ラベルは、送信前に終了する TS 経路の所有権と対応させない。ここでの照合から送信側の進行、全ロールの網羅、製品 C++ の動作は導けない。敗退側だけ残す、解除を起床後に移す、終了時の解除を抜く変異と、起床記録の欠落、実行証拠の欠落を区別して検出する。

## 4. 未検証・スコープ外

- `{LowLatencyLookup}`の実測ベンチマーク自体（[`low_latency_lookup_bench.py`](docs/components/tier1_interface/benchmarks/low_latency_lookup_bench.py)が正本）。
- C++実装での`fireball::flat_map_view<std::string_view, registry_entry>`のROM配置詳細。
- 応答側先行で`reply`する同期ランデブー境界の本番C++実装検証。
- 全操作列における二重所有不在と無期限待機の安全性。有限操作列の状態検査と形式モデルの証拠を分ける。
- 実機MPU/PTE/TLBによる物理隔離検証（物理ページアクセス契約は [`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md) を正本とする）。
