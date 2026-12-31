# サービス コンポーネント設計書 {VERIFY_LLM} {VERIFY_FORMAL}
<!-- evidence:
     formal: experiments/model_checking/models/service_fault_isolation_model.py
     implementation: experiments/tssim/src/tier1_interface/service.ts
     test: docs/qa/tier1_interface/system_service_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_FaultIsolation} {MemoryIsolation} {IPCRouter} {META_ServiceIsWasmResident} -->
**サービス（Service）とは、WASM 上で実行される常駐タスクを指す。** ロギングや HAL 等、ネイティブコードとして COOS 上に常駐する基盤機能は**サブシステム（Subsystem）**と呼び、サービスとは明確に区別する。レイヤー構成は [`architecture_overview.md`](docs/architecture/architecture_overview.md) のレイヤー構成表を正本とする。サービスは、IPCルータを経由してサブシステム（WASI、ロギング、HALデバイス等）へのアクセスを仲介し、WASMゲストに対してシステム機能を提供するコンポーネントである。IPCルータを経由したゼロコピー通信によってタスク分離を行い、障害隔離とメモリ安全性を確保する。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {IPCRouter} {URIAbstraction} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属する。ゲストWASMに対する抽象化されたサービスレイヤを提供し、IoC (Inversion of Control) と URIベースのDIを用いて、機能拡張性と隔離性を統括する。
サービスのシステムコールはIPCルータでURIを解決し、ロール認可を受けてから配送する。本コンポーネントはサービスのライフサイクルを担い、通信経路の詳細はIPCルータの契約に委譲する。

## 3. 静的モデル

### 3.1 データ構造
- **サービスレジストリ**: ビルド時に URI、エントリポイント、必須依存先、障害回復ポリシーを固定する。URI の重複、必須依存先の欠落、自己依存を含む循環は構成時に拒否する。
- **起動順の生成**: 全登録を未配置として開始し、必須依存先がすべて配置済みの行を登録順に一つ選び、未配置から起動順の末尾へ移す。未配置が残っているのに選べない場合は構成エラーとする。全登録をちょうど一度ずつ配置した後に起動を許可する。必須依存先の稼働は各起動時に確認する。
- **同一実体の多重起動防止**: 同じ URI の起動候補や実行実体が残っている間の二重起動は内部契約違反として assert で検出する。正規の再起動は旧実体の回収後に行う。同一ロールの異なる URI は独立に起動できる。
- **実行実体の生成**: 初回起動専用の実体か、起動ごとに新しい実体を生成する手続きのどちらか一つを必須とする。再起動待ち時間列が空でなければ、待ち時間が 0 でも生成手続きを必須とする。全行を構成時に検査し、不正な行があれば最初のサービスを起動する前に構成を拒否する。生成手続きは各実体の要求保持領域を独立させる。実体を生成できない場合や使用済みの実体が返された場合は起動失敗とし、稼働を公開しない。
- **管理主体**: サービスの外で生存する管理側が、実行実体と通知権限の結合、公開状態、障害回数と期限を管理する。

### 3.2 内部ブロック図
```mermaid
flowchart TD
    subgraph WasmLayer["WASM 実行層（サービス）"]
        Guest[WASM Guest] --> IPCService[Isolated IPC Service]
        Guest --> Lib[libfireball guest adapter]
    end
    subgraph NativeLayer["ネイティブ常駐層（サブシステム）"]
        Logging[Logging Subsystem]
        HAL[HAL Subsystem]
    end
    IPCService --> Logging
    Lib --> HAL
```

### 3.3 主要なクラス・構造体・配列・定数

#### サービス定義（service）
システムが管理する個別のサービスの属性。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| サービス名称 | サービスを識別するための共通のシステム名 | 文字列ビュー | - |
| 識別URI | ルータを介して公開される、サービスを指し示す唯一の正規名称 | 文字列ビュー | - |

#### サービス構成（service_config）
<!-- traceability: {META_ConfigurableSystem} -->
ヘッダファイルのマクロ定義によりシステム全体のパラメータおよび初期ロード構成をコンパイル時に固定する設定。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| ゲスト識別子 | 構成設定が適用されるWASMゲストの管理ID | ID値 | 32bit |
| ロード対象リスト | ゲスト起動時に自動的に接続・初期化されるサービスのURI一覧 | `std::span<const std::string_view>` | 固定長配列へのスパン |
| 障害回復ポリシー | 障害ごとの再起動待ち時間列と、障害回数をリセットする無障害稼働期間 | 単調時計に基づく時間 | サービス別の静的設定。空列は初回から局所停止 |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {META_FaultIsolation} {IPCRouter} {ServiceSelfReboot} {FaultTolerant} {UnifiedAccessModel} {MemoryIsolation} -->
管理側は起動・回収を自ら呼び出し、同じ呼出しから復帰した箇所でのみ結果を扱う。途中で協調待機しても、起動中は未公開のまま、障害回収中は再起動期限を未設定のまま保つ。サービス名や世代番号を指定する独立した完了通知は設けない。起動・回収の呼出し全体を [os_coos.md](docs/components/tier1_core/os_coos.md) の逐次実行区間とは仮定しない。復帰時に終了要求があれば、必要な回収を済ませ、公開と自動再起動を抑止する。

- **起動**: 管理側は必須依存先の稼働を確認してから起動する。ロード成功は起動準備の完了を示す。新しい世代に TCB・ヒープ・必要な権限を確保し、依存先の稼働と初期化完了を確認して、後続 IPC 要求を受けられる時点で初めて稼働を公開する。初期化失敗時は部分確保分も回収する。
- **障害検出（`{SelfReboot_via_Event}`）**: COOS はタスク終了時に管理側の非公開フックを同期実行する。遅延し得る障害通知は下記の貸与規則で照合する。管理側が対象の受付を閉じ、終了したサービス自身に回収を委ねない。 <!-- definition: {SelfReboot_via_Event} -->
- **回収**: [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) の取消し・返却規則で取引を解決し、待機登録を解除する。旧権限を失効させ、対象の TCB・ヒープを返却する。回収完了まで新世代へ貸与しない。他サービスの資源を維持し、正常な要求の処理を継続させる。
- **決定**: 管理側は回収から復帰した時刻に今回の障害に対応する待ち時間を加えて期限を定め、期限以降に通常の起動経路を使う。期限までは COOS の時刻待機を使い、他タスクの実行を妨げない。待機を専用タスクで行う構成では、回収済みのサービス予約枠を使う。待機タスクも終了・回収してから同じ枠で次の実体を起動する。待ち時間列を使い切った場合は当該サービスだけを停止する。再起動時の依存先不足・ロード失敗・初期化失敗も回収後に次の判断へ進める。
- **回数と停止**: 稼働公開から設定期間以上無障害で動作した後の障害は初回として扱う。起動中と待機中は無障害稼働時間に含めない。明示停止時は保留中の再起動を取り消し、必要な回収後に停止する。以後は明示的な起動要求を待つ。

#### 障害通知権限の貸与
<!-- traceability: {SelfReboot_via_Event} {ResourceLifecycle} {UnifiedAccessModel} -->

管理側は起動ごとに、その実行実体の障害だけを通知できる権限を生成し、構成で指定した監視元に貸与する。起動が成立した実体についてのみ権限を有効にする。監視元は事象を観測したときの権限を保持し、配送時にもその結合を使う。サービス名、タスク ID、世代番号による通知先の再検索は禁止する。障害理由は診断用の値として扱う。管理内部の結合はゲスト向け WIT に公開しない。

最初の有効な通知を受けた管理側は、取消しと回収に先立って通知権限を失効させる。正常終了でも受付解除時に失効させる。使用済み、失効済み、起動不成立の権限による通知は、稼働実体、未完了取引、障害回数、再起動期限を変更しない。古い参照が残っていても新しい実体へ結び直さない。

#### 正常終了の順序
<!-- traceability: {ServiceSelfReboot} {FaultTolerant} {GOTCHA-IPC-02} -->

1. 管理側は対象の終了要求を記録し、再起動予約を取り消す。終了を要求した依存先を使う新たな利用側は起動しない。
   - **全体終了**では全登録に要求を記録してから起動順を逆にたどる。§4.2 の終点に達した登録だけを飛ばし、最初の未完了サービスが終了するまで次へ進まない。
   - **個別停止**では各登録の必須依存先一覧をその場で調べる。対象を必須とするすべての利用側が終点に達するまで対象の終了を保留する。
2. 処理中の要求、送信中の取引、受信チャネルに受理済みの取引（未配送を含む）のいずれかがあれば、サービスは `Running` のまま通常の規則で実行する。受信した要求を完了するために下位サービスへ送信できる。管理側は処理・取引・利用側の終了通知で再判定する。起動・回収の呼出し中に終了要求を受けた場合は、復帰後に必要な回収を終えた時点で再判定する。完了期限は保証しない。
3. これらがすべて空なら、判定と同じ逐次実行区間（[os_coos.md](docs/components/tier1_core/os_coos.md)）で受付と空の受信待ちを解除する。先に送信が成立すればその要求を処理する。先に受付が解除されれば取得済みのチャネルでも新規送信は所有権移譲前に失敗する。COOS が貸与を返却し、権限を失効させて TCB とヒープを回収する。静的な登録は残り、実行実体は消滅する。

終了要求を受けた実体に障害が発生した場合は本書の「回収」（`{ServiceSelfReboot}`）を行い、自動再起動を抑止する。同期送信待ちのサービスの強制終了と未完了取引を残した回収の強行には `panic` を適用する。

### 4.2 状態遷移図
<!-- traceability: {META_FaultIsolation} {ServiceSelfReboot} -->
```mermaid
stateDiagram-v2
    [*] --> Loaded: explicit load succeeded
    Loaded --> Starting: start_guest
    Starting --> Running: ready for requests
    Running --> Running: request or IPC still active
    Running --> [*]: exit requested, idle and reclaimed
    Starting --> Faulted: startup failed
    Running --> Faulted: abnormal exit
    Faulted --> RecoveryWait: reclaimed and restart selected
    Faulted --> [*]: reclaimed without restart
    RecoveryWait --> Loaded: deadline reached and reload succeeded
    RecoveryWait --> Faulted: restart attempt failed
    RecoveryWait --> [*]: cancel restart
    Loaded --> [*]: unload
    Starting --> [*]: startup cancelled and reclaimed
```

終点は管理側が起動候補、実行実体、回収処理、再起動待ちのいずれも保持しない状態を表す。IPC の受付解除や TCB の返却だけでは終点に達しない。`Loaded` と `Starting` は起動準備と実行主体の初期化を区別する。`Faulted` と `RecoveryWait` は管理側が扱う障害回収と再起動待ちの記録である。明示的な終了要求は起動途中や障害回収中も自動再起動を抑止する。

### 4.3 内部シーケンス
<!-- traceability: {META_FaultIsolation} {IPCRouter} -->
#### WASI呼び出しシーケンス
```mermaid
sequenceDiagram
    participant G as WASM Guest
    participant L as libfireball
    participant R as IPC Router
    participant H as HAL

    G->>L: WASI Call (e.g., fd_write)
    L->>R: get-interface("fireball://hal/uart/0")
    R-->>L: interface handle
    L->>H: stream-write(handle, buffer)
    H-->>L: operation result
    L-->>G: WASI result
```

ゲスト WASM タスク、`libfireball`、HAL のメモリ空間は、メモリパーティションによって相互に保護される。`libfireball` がゲストメモリ上のデータを公開 IF へ渡す場合、ホストがメモリ境界を検証する。対象には `fd_write` が書き込むバッファなどがある。IPC ルータ（`IPCRouter`）が所有権移譲ベースのゼロコピー通信を仲介し、データを安全に HAL へ渡す。

### 4.4 WASI API と HAL IF の境界
<!-- traceability: {META_FaultIsolation} {IPCRouter} -->

ゲスト側の WASI API を Fireball の公開 IF へ変換する責務は、Tier 3のゲストアダプタに属する。本コンポーネントはサービスのロード、障害隔離、再起動、およびサービスが利用する境界の説明に限定し、Preview1 の関数シグネチャ、iovec 走査、HAL コマンド生成を記述しない。

`libfireball` は `get-interface`、固定バッファスロット、`stream-write` 等の Tier 2 HAL IF を呼び出す。サービスの実行状態、COOS のスケジューリング、HAL タスクの待機状態は、それぞれの正本仕様に従う。

## 5. インターフェース定義

### 5.1 エラーハンドリング戦略
<!-- traceability: {META_RecoveryStrategy} -->

本コンポーネントでは、エラーコードではなくリカバリー戦略を返すことで、呼び出し側が具体的なアクションを取れるようにする。共有の `recovery-strategy-category`（`ignore` / `retry` / `restart` / `panic`）の型正本は Tier 1 Core の [coos_system_contract.wit](docs/components/tier1_core/wit/coos_system_contract.wit) `types` に置く。

#### リカバリー戦略の種類と具体的ポリシー
<!-- traceability: {META_RecoveryStrategy} -->
- **ignore**: エラーを無視し、処理を継続する。一時的な軽微なエラーに適用され、呼び出し側は特に対処を行わずそのまま継続する。
- **retry**: 受理前の `BUSY` など、処理が開始されていない一時的な失敗に対し、呼び出し側が再試行を判断する。再試行時は `FB_CONF_RETRY_BACKOFF_MS` の間隔と `FB_CONF_RETRY_MAX_ATTEMPTS` の上限を適用する。サービス例外から操作の再試行へ遷移しない。
- **restart**: 対象の再初期化を管理側に要求する。障害回復の可否と待機期限は本書の「決定」（`{ServiceSelfReboot}`）に従う。操作単位の `retry` 回数とは独立に扱う。
- **panic**: サービス単位の回復不能な失敗は当該サービスの局所停止とする。カーネル自体が回復不能な場合の全体停止とダンプは [`os_coos.md`](docs/components/tier1_core/os_coos.md) の責務とする。

#### 設計判断
<!-- traceability: {META_RecoveryStrategy} -->
失敗の詳細理由は実装詳細であり、クリーンアーキテクチャの内側が知るべきではない。OS診断はTier 1 `printk`へ出力し、Runtime内の追加情報はTier 2ロギング契約を使う。

### 5.2 公開API
外部から利用可能なオブジェクト指向APIを定義する。

#### サービスロード（load_service）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定 URI の起動準備を行う。 |
| シグネチャ | `load_service(std::string_view uri) -> service_load_result_t` |
| 引数 | `uri`: サービスの識別子を示す `std::string_view` |
| 戻り値 | `service_load_result_t` (成功時は `SUCCESS`、失敗時は `RETRY`/`RESTART`/`PANIC` のいずれかを示す列挙型) |
| 期待する結果 | 成功時は `Loaded`。この時点では要求を受け付けない。 |
| 補足 | 戻り値となる `service_load_result_t` は、呼び出し元のリカバリー戦略（META_RecoveryStrategy）の決定に使用される。 |

##### service_load_result_t の定義
```text
enum class service_load_result_t : uint32_t {
    SUCCESS = 0,
    RETRY = 1,     // 一時的障害に対する再ロード試行
    RESTART = 2,   // モジュール/サービスの再初期化・TCBスロットリセット
    PANIC = 3      // 当該サービスは起動不可
};
```
サービスロード処理では `recovery-strategy-category` のうち `ignore` を非適用とし（ロード失敗を無視して未初期化のまま続行することは許容されない）、`service_load_result_t` として `SUCCESS` または 3 つのエラーリカバリー戦略（`RETRY`, `RESTART`, `PANIC`）のいずれかを返却する。各ステータスに応じて、呼び出し側（システムマネージャなど）は本書のリカバリー戦略ポリシーに従うアクションを決定し、実行する。 `{META_RecoveryStrategy}`

### 5.3 URI/IPCインターフェース
<!-- traceability: {META_RecoveryStrategy} {URIAbstraction} {TypeSafeMessaging} {OwnershipTransfer} {WIT_Common_Types} -->
サービスの名前解決と要求・応答は [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) のURI・IPC契約に従う。メッセージの型は [`ipc_router_contract.wit`](docs/components/tier1_interface/wit/ipc_router_contract.wit) の `types` を正本とし、リカバリー戦略の列挙型は [`coos_system_contract.wit`](docs/components/tier1_core/wit/coos_system_contract.wit) の `types.recovery-strategy-category` を参照する。本書では共通ヘッダ、Key-Value表現、およびHAL内部コマンドIDを再定義しない。

サービスは受信した要求を処理し、同じIPCメッセージへ応答を設定する。サービスの回復判断は本書のリカバリー戦略ポリシーに従う。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {IPCRouter} -->
- **目標**: システムコールのオーバーヘッドを最小化する。
- **方策**: メッセージ通信自体はIPCルータを経由するが、高頻度な呼び出し（libc等）におけるオーバーヘッドを低減するため、コンテキストスイッチのオーバーヘッドを回避するダイレクトな実行権移譲（スケジューラを介さないHandoff）を使用する。ダイレクトな実行権移譲を用いる場合であっても、呼び出しの起点となる制御フローは必ずIPCルータを通過し、アクセス制御ルーティングが行われる。

### 6.2 メモリ制約と方策
<!-- traceability: {ConsolidatedHeap} {MemoryIsolation} -->
- **目標**: サービスによるメモリ消費を隔離する。
- **方策**: システム全体の物理メモリ総領域（ConsolidatedHeap）を静的に一括確保し、そこから各サービスに対して固定サイズの独立したメモリプール（GLOBAL_IndependentHeap）をメモリパーティションとして切り出すことで、動的確保を排除しつつメモリの論理的・物理的な隔離（MemoryIsolation）を実現する。

### 6.3 安全性制約と方策
<!-- traceability: {META_FaultIsolation} -->
- **目標**: サービスの障害が他へ波及するのを防止する。
- **方策**: サービスを独立した実行コンテキスト（タスク）で実行し、メモリパーティションを用いて不正アクセスやクラッシュを領域的に隔離する。

### 障害確認後の要求処理
<!-- traceability: {META_FaultIsolation} -->
サービス例外が起きた時点で旧実体の実行を打ち切る。未配送分を含む受理済みの未完了要求を取り消し、正常返信と区別して送信者を再開する。既に確定した正常返信は保持する。管理側は本書の「回収」（`{ServiceSelfReboot}`）の完了後に再起動の可否を決める。新しい実体に旧要求やその継続を渡さない。

例えば UART への書き込み直後に障害が起きると、送信者は取消しを受け取るが、既に出力したバイトは残る。取消しから副作用の有無は判定できない。基盤による再実行は禁止し、同じ操作を再度依頼するかは呼び出し側が判断する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {META_FaultIsolation} -->

- **失敗要求の非再送（`restart_never_replays_failed_request`）**: 受理済みの旧要求が再起動時に自動再実行されないこと。
- **障害の非伝播（`crash_does_not_propagate`）**: 障害を起こしたサービスの実行停止が、他の正常サービスの状態や進行を破壊しないこと。
- **障害処理の完了（`fault_reaches_ready_or_absent`）**: 障害の検出後、後続要求を処理できる状態か、回収済みの局所停止に到達する。
- **起動と停止**: 旧権限失効前・初期化完了前の稼働公開、期限前の再起動、停止後の自動起動を禁止する。

### 7.2 検証モデルと反証可能性
[`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py) は正常な相手がいる単一の障害処理を、即時停止と再起動 1 回の構成で検査する。期限到達後のロード、起動、復帰を区別し、ロード後に起動を取り消す経路も扱う。個別停止では利用側が依存先を使い続ける間も、停止を要求された無関係な空きサービスを回収できることと、新規利用側の起動を拒むことを検査する。通知配送、回収完了、時計と管理側の進行、起動結果の確定を仮定する。これらの実行保証、相手の実スケジュールや多重障害への拡張は別途検証する。`guards=False` では各保護条件を破る遷移で反証する。

[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の `Service.covers_attempts` は、各行の生成方法と待ち時間列の適合条件が、初回から列の長さまでの全試行に生成手段があることと同値だと示す。`Service.registry_coverage` はこれを検査済みの全行に適用する。各試行の資源確保と初期化の成功、生成手続き内部での要求保持領域の分離は別途検証する。

[Service.lean](experiments/lean4/Fireball/Tier1/Interface/Service.lean) の `recovery_running_iff` は、再起動を選んだ一試行で回収からの復帰、期限到達、起動からの成功復帰がそろうことと稼働公開の同値性を示す。起動・回収のコールバックからの終了要求は §7.3 の結合試験で検査する。残りの待ち時間列について、要求の破棄、他サービスの保存、期限判定、局所停止と起動完了条件を検証する。

[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の `Service.generate_sound` は、起動順の生成成功から元の登録一覧との置換関係、重複の不在、依存先の先行配置を導く。`reject_duplicate`、`reject_missing`、`reject_cycle` は不正な構成の拒否を示す。

`load_unpublished` はロード結果 4 種のいずれでも要求の受理・配送が起きないことを示す。`prepared_running_iff` はロード成功、起動前と復帰時の許可、起動成功がそろうことと公開を結び付ける。`provider_stop_prevents_publication` は、既存の利用側を処理中の依存先でも、停止を要求されていれば新規利用側を公開できないことを示す。

`normal_stop_drained` は稼働中の実体の正常停止条件を、保留要求がなく未完了取引の当事者でもないことに結び付ける。`retire_local` は選択済みの実体にこの停止処理が成功したとき、他の実体と未完了取引の送受信者の状態が保たれることを示す。

`StartOrder.users_before_provider` は、生成した起動順を逆にたどると、依存先の位置に達する前にその全利用側を通ることを示す。`reverse_stop_no_user` と `reverse_stop_agrees` は、全体終了で選んだ対象には未完了の利用側がなく、個別停止の走査を省いても同じ判断になることを示す。`hasUser_iff` は個別停止の走査を必須依存先の宣言に結び付ける。`dependency_survives` と `recovery_keeps_dependency` は未公開の起動・回収中も依存先を保持することを示す。URI と形式モデルの識別子が一対一に対応すること、取引台帳の完全性、管理状態が実際の回収・復帰を反映することは前提である。

障害通知については [LoanReuse.lean](experiments/lean4/Fireball/Foundation/LoanReuse.lean) の貸与と失効を `Tier1.FaultNotice` に適用する。旧参照を新たな貸与へ結び直さない前提で、同一番号を任意回再利用した後の旧通知による状態不変と、認可された新規通知の一度限りの受理を示す。実装上の通知元への配線と IPC 取引の保持は結合試験で確認する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[system_service_test_spec.md](docs/qa/tier1_interface/system_service_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動、未実装アーキテクチャ、およびテスト仕様が明示する対象外条件は未検証として扱う。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
