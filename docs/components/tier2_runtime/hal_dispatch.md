# HAL 抽象化層（URI Resolver / トランスポート抽象） コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     test: docs/qa/tier2_runtime/hal_dispatch_test_spec.md
     contract-only: true
-->

本コンポーネントは、Tier 3 の物理ドライバが実現する抽象契約を定義する。対象は UART / SEGGER RTT の物理トランスポートである。契約には URI Resolver、コマンドプロトコル、ゼロコピー転送インターフェースを含む。この配置は `{META_ContractImplSplit}` の契約/実装分割パターンに従う。RSP Parser は Tier 3 debugger の責務である。本コンポーネントは RSP を解析しない。

## 1. コンセプト
<!-- traceability: {IPCRouter} {URIAbstraction} {TypeSafeMessaging} {IPC_ZeroCopy} -->
HAL (Hardware Abstraction Layer) は、COOS 上で稼働するサービスタスク（`hal_task`）として常駐する。
物理ハードウェアおよび仮想ペリフェラルへのアクセスを抽象化して提供する。
`Role` はデバイス種別を表し、インスタンスは階層型URI（`fireball://hal/<driver-type>/<instance-id>`）で識別する。
上位層（Runtime, Debugger, Guest 等）からの直接関数呼び出しは行わない。
通信はすべて IPC ルータ（`ipc_router`）を介した CSP rendezvous メッセージパッシングによって行われる。

各 `hal_task` インスタンスは、IPC ルータ（`ipc_router`）から自身が担当する1インスタンス宛ての WASI 0.3p ドライバ通信コマンドを受信する。対象コマンドは `CMD_STREAM_*`、`CMD_CLOCK_*`、`CMD_GPIO_*`、`CMD_BUS_*` である。HAL バッファプールのバッファスライス（`hal-buffer-slice`）を介して、ゼロコピーの高速データ転送を実行する。このスライスは、本コンポーネントから見た不透明ハンドルである。物理実体は Tier 3 の vMMIO / DYNAMIC 領域にある。

構成時に [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §3.1 の宛先と担当ドライバの URI・ロールを照合する。結線欠落や不一致は受付開始前に拒否する。受信後は担当ハンドルを直接使い、チャネル番号や要求の引数で別デバイスを選択しない。

利用者は有効な写像とアクセス権の範囲でバッファの値を複製できる。複製した値は写像解除後も利用でき、元のスロットへの直接参照は解除時に失効する。DYNAMIC 領域は、各 I/O 操作の実行期間だけ対象スロットをマップする。競合時は `BUSY` を返す。

`hal-buffer-slice` は共有メモリの所有権トークンではなく、HALが管理する固定スロットの有効なハンドルである。ゲストはI/O開始時に`map-buffer(slot-index, direction)`で対象スロットをDYNAMIC領域へマップし、I/O完了時に`unmap-buffer`で解除する。別ゲストまたは別操作がマッピング中なら`BUSY`（WASI Preview 1では`EAGAIN`）を返す。HALドライバはマッピング中のスロットを専用Sink経由で参照する。ドライバとの転送は常にハンドル、オフセット、長さで指定し、ドライバへ生ポインタや独立したストリーム用データバッファを渡さない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {IPCRouter} {URIAbstraction} {META_StaticDI} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。
HAL の URI Resolver・コマンドプロトコル・ゼロコピー転送インターフェースという抽象化層を担当する。
物理ドライバ実装（UART/SEGGER RTT 物理層、RSPパケット処理）は Tier 3 の `platform_driver` が担う。

## 3. 静的モデル

### 3.1 データ構造
- **デバイスレジストリ（契約）**: 階層 URI からドライバインスタンスへの解決契約。物理的なデバイス情報配列の実体は Tier 3 を正本とする。
- **HALバッファプール（契約）**: HALが保持する固定スロットを識別する不透明ハンドル（`hal-buffer-id` / `hal-buffer-slice`）と、操作期間だけマッピングする契約。各ドライバが管理するバッファを [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) §4.3 の共通手順で DYNAMIC 領域へ貸与する。返却またはタスク消滅時は写像を失効させた後にバッファを消去する。

デバイス URI とドライバ内のハンドルは登録中、1 対 1 に対応する。既存の組の再登録では状態を保つ。同じ URI に別の番号を割り当てる操作と別の URI に同じ番号を割り当てる操作を拒否する。IPC の宛先チャネルはルータが独立に管理する。各上限と内部の識別子は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 に従う。

#### ドライバ登録と起動
物理ドライバはHAL共通層へ受け付けるコマンドIDとコールバックを登録し、自身の `hal_task` を起動する。HAL共通層がUART等のデバイスを列挙したり、ドライバタスクを代理起動したりしない。

| 操作 | 契約 |
| :--- | :--- |
| `register-command` | ドライバ固有のコマンドIDと型付きコールバックを1対1で登録する。重複IDは拒否する |
| `start` | ドライバが登録済みコマンド表を持つ `hal_task` をCOOSへ登録する |
| `dispatch` | 受信したコマンドIDに対応するコールバックを呼ぶ。未登録IDは処理せず拒否する |

### 3.2 内部ブロック図
```mermaid
flowchart TD
    Client[Runtime / Guest / Debugger Task] -->|resolver.get-interface URI| IPCR[IPC Router: URI Resolver]
    IPCR -->|resolve URI to device kind and instance| Select{URI instance selection<br/>Role = device kind}
    Select -->|CSP Rendezvous| HT1["hal_task #1<br/>Role.HAL_UART + URI instance"]
    Select -->|CSP Rendezvous| HT2["hal_task #2<br/>Role.HAL_GPIO"]
    Select -->|CSP Rendezvous| HT3["hal_task #N<br/>Role.HAL_*"]
    HT1 -->|command dispatch, no IPC| D1[Platform Driver Port<br/>UART Driver]
    HT2 -->|command dispatch, no IPC| D2[Platform Driver Port<br/>GPIO Driver]
    HT3 -->|command dispatch, no IPC| D3[Platform Driver Port<br/>他物理ドライバ]
```

### 3.3 主要なクラス・構造体・配列・定数

#### HAL サーバタスク（hal_task）
<!-- traceability: {META_3TierSeparation} {IPCRouter} -->
COOS 上で実行される協調タスク。上位層からの直接関数呼び出しを禁止し、IPC ルータ経由で CSP rendezvous 受信ループ（`ipc.recv`）を実行してコマンドをディスパッチする契約。ドライバから物理ハードウェアへのアクセスは通常のメソッド呼び出しであり、二段目の IPC は発生しない。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| タスクコルーチン | COOS スケジューラ上で、IPC 受信を待機・処理する実行体 | コルーチン | 担当する宛先は一つ |
| 所有ドライバ | このタスクが管理する物理ドライバインスタンス（Tier 3 の `platform_driver` を正本とする） | ドライバインスタンス | 1 タスクにつき 1 ドライバ |
| セキュリティロール | IPC ルータで検証されるデバイス種別の権限ロール | ロール | `Role.HAL_*`（インスタンスIDはURIで識別。例: `Role.HAL_UART`, `Role.HAL_GPIO`） |

#### HAL構成（hal_config、契約レベル定数）
<!-- traceability: {META_ConfigurableSystem} -->
HAL全体の制限値を定義する。物理値は Tier 3 で確定される。

| 項目名 | 機能と役割 | 型分類 |
| :--- | :--- | :--- |
| 最大登録デバイス数 | システムが同時に管理可能なデバイスの総数を規定する契約上限（`FB_CONF_HAL_MAX_DEVICES`） | エントリ数 |
| 最大バッファ数 | 通信に使用する内部バッファの予約数契約（`FB_CONF_HAL_MAX_BUFFERS`） | エントリ数 |
| `buffer_size` | 単一バッファに割り当てられる固定バイト数契約（`FB_CONF_HAL_BUFFER_SIZE`） | バイト数 |

## 4. 動的モデル

### 4.1 コマンドルーティング（契約）
<!-- traceability: {TaskPollInterruptEvent} {GLOBAL_InterruptWakeup} -->
デバイスインスタンスへの振り分けは、本コンポーネントの内部ディスパッチではなく IPC ルータの Stage 1（URI 解決）で完結する契約とする。`resolver.get-interface(uri)` はURIからデバイス種別Roleとインスタンスを解決し、対応する`hal_task`へランデブーする。`hal_task` が担うのは、受信した `read`/`write`/`control` コマンドを自身が専有する単一の物理ドライバへそのまま委譲する契約のみである。物理ドライバへの委譲実装は Tier 3 を正本とする。

割り込み通知の責務分担（ISR → 固定5ワードイベント生成 → COOSの固定長ロックフリーFIFO → COOS協調境界でのvSoC配送）の抽象契約は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) を正本とする。WASIの`poll-check`/`poll-wait`は操作完了待機の別経路であり、vIRQの原因イベントを表さない。物理割り込みハンドラの実装は Tier 3 `platform_driver` を参照。

`poll-wait`がnot-readyを検出した場合、HALタスクは次回確認時刻をCOOSへ登録して自タスクだけを`BLOCKED_TIMER`へ移す。READYタスクは期限を待たずに実行する。READYキューが空の場合だけCOOSが最も近い期限までアイドル待機する。期限到達後にpollableを再確認し、readyになったときだけ応答する。

## 5. インターフェース定義

### 5.1 公開 API（WASI親和性のある契約）
<!-- traceability: {HAL_Interface} {IPC_ZeroCopy} {WIT_Interface_Spec} {Asynchronous_Notification} {CooperativeMultitasking} -->

HAL の公開境界は、WASI 0.3p の interface / stream / pollable に対応しやすい汎用操作で構成する（`{WASI_Async_Bridge}`）。 <!-- definition: {WASI_Async_Bridge} --> ゲスト側の Preview1 API への変換は Tier 3 のゲストアダプタが担当し、HAL はその変換後の契約だけを受け取る。

#### HAL バッファの方向と確定
<!-- traceability: {HAL_Interface} {UnifiedAccessModel} {ResourceLifecycle} {COOS_Deterministic} -->

HAL バッファのハンドルには [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の貸与 ID を使う。枯渇時はマップ前に `BUSY` を返す。貸与中は転送の前後も ID を保持し、解除と消去の後に返却する。番号が再利用されても、以前の要求の完了処理は元の貸与と取引が一致する場合だけ適用する。

方向はゲストから見た送受信を表す。固定スロットの管理者は常にドライバとする。借り手は貸与中に方向を変えられない。自動・明示 yield は状態を変えない。ハンドル、借り手、範囲、方向と操作の対応を転送前に検査する。拒否時には既存の状態と内容を保つ。

| 方向 | 貸与直後 | 要求受理から応答まで | 正常応答後 |
| --- | --- | --- | --- |
| `tx` | 借り手が書込みと読戻しを行える | `stream-write` で確定し、ドライバだけが読み出す | 借り手が次の送信を準備できる |
| `rx` | 借り手の読書き禁止 | `stream-read` で直前の公開を閉じ、ドライバだけが書く | 受信量が正なら借り手に読出しだけを許す。0 バイトなら未公開に戻る |

成功時の戻り値は実際に転送したバイト数とする。RX の読出し許可はスロットのページ単位で切り替える。呼出し側は指定したオフセットから戻り値分だけを今回の受信データとして扱う。

IPC では [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の送信受理と同じ逐次実行区間で借り手のアクセスを止める。応答または取消し時は送信者の復帰前に制限を更新する。失敗・取消し後は TX を準備可能、RX を未公開とする。処理中は借り手による返却も拒否する。終了時の回収は進行中の貸与も失効させる。同期呼出しでは同じ状態遷移を呼出し内で完了する。方向を変えるときは一度返却する。HAL バッファはすべて [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) の `map-buffer` で生成元から権限を借りて使用する。現行の同時貸与上限は HAL 全体で 1 件のため、同時に 2 枠を借りる `CMD_BUS_TRANSFER_BUFFER` は単一貸与モデルの対象外とする（未実装。生成元別または複数枠の `map-buffer` 拡張時に別途対応する）。

[Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean)・[Hal.lean](experiments/lean4/Fireball/Tier2/Integration/Hal.lean) の `Stage3.hal_direction_fixed` と `hal_begin_closed` は方向と処理中の権限、`hal_rx_publication` は受信結果の公開条件、`hal_yield_preserves` は yield による貸与状態の保存を示す。送受信と中断をまたぐ実際の経路は [hal_dispatch_test_spec.md](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) の TEST-HAL-28 で確認する。

ゲストへ公開するresource・functionのシグネチャはTier 3 Platformの[`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit)を正本とする。本書はTier 2 HALが受け取る内部操作の適用条件、URI解決、IPCコマンドへの対応を定める。WIT宣言をTier 2の内部IPC契約として扱わない。

- `map-buffer` は COOS の実行中タスクを借り手にする。実行中タスクがない呼出しはプログラムのバグとして、スロット選択と競合判定の前に assert する。モジュールのロード時や直前のゲスト実行時に記録した ID は貸与・操作・返却の根拠に使わない。タスク消滅時の回収は COOS の終了イベントが示す当該タスクを対象とする。
- バッファ操作では対象スロットを今回のI/O期間だけDYNAMICへマップする。別スロットを含む競合時は `BUSY` を返し、I/O終了時に貸与を終了する。IPC 経由の操作では要求の送信元 TCB と現在の貸与ハンドルを照合する。固定配置は [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) §4.5 に従う。
- クロック購読で予約した一回限りのpollableは、指定時間後にreadyとなる。確認と待機はその単一ハンドルを対象とし、破棄時に固定スロットを解放する。枠が満杯なら既存の購読を保って新規要求を拒否する。破棄時に世代を進め、最大値の次は 1 とする。世代が異なるハンドルは拒否する。受理済みの待機は元の購読に結び付け、番号と世代が一周しても別の購読の完了では成功させない。
- `poll-wait`はreadyになったときだけ成功応答を返す。待機中の協調実行は本書のコマンドルーティング契約に従う。

`poll-wait`を提供するドライバは、未完了pollableの次回確認時刻を単調時計の絶対時刻で返す。COOSはその時刻を期限待ちTCBへ登録する。アイドル中の割り込み確認間隔は`FB_CONF_TIMER_IDLE_POLL_SLICE_NS`以下とする。

GPIO、I2C、SPI 等の WASI 標準外機能も、`get-interface` で得たハンドルと同じバッファ／コマンド境界を使う拡張操作として定義する。個別デバイスの WIT resource 型やゲスト向け Preview1 ラッパーは定義しない。物理配置と境界検査は Tier 3 を正本とする。

### 5.2 階層型 URI 命名規則 & WASI 0.3p IPC コマンド仕様
<!-- traceability: {URIAbstraction} {IPCRouter} {TypeSafeMessaging} {IPC_ZeroCopy} {HAL_Interface} -->
HAL が管轄するすべてのハードウェアドライバおよびコンソール出力は、以下の階層型 URI で IPC レジストリへ登録される：

- `fireball://hal/uart/0`: UART シリアル入出力ドライバ（ストリーム）
- `fireball://hal/gpio/0`: GPIO ポートドライバ（ピン入出力・エッジトリガ）
- `fireball://hal/timer/0`: ハードウェアタイマードライバ（単調増加時刻・非同期イベント）
- `fireball://hal/i2c/0`: I2C バスマスタ／スレーブドライバ
- `fireball://hal/spi/0`: SPI バスマスタ／スレーブドライバ
- `fireball://hal/rtt/0`: SEGGER RTT デバッグ通信ドライバ
- `fireball://hal/stdout/0`: 標準出力HALストリーム
- `fireball://hal/stdin/0`: 標準入力HALストリーム
- `fireball://hal/clock/monotonic/0`: 単調クロックHALソース
- `fireball://hal/clock/realtime/0`: リアルタイムクロックHALソース

各ドライバは IPC ルータ経由で以下の `kv_pair` コマンドを受信し、HALバッファプール（`hal-buffer-slice`、不透明ハンドル）と連携してハードウェア処理を実行する。応答の `response_code` は状態または errno 専用で、成功時は `0` とする。操作の戻り値は応答メッセージのKVへ格納し、64bit値は `ARG_RESULT_LO`（下位32bit）と `ARG_RESULT_HI`（上位32bit）へ分割する。受信側は `ARG_RESULT_LO | (ARG_RESULT_HI << 32)` で復元する：

| 分類 | コマンド名 | コマンド ID | 引数 (`kv_pair` / Buffer) | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **共通 (Capability)** | `CMD_QUERY_CAPS` | `0x00` | `query_cmd_id` (16bit) | `is_supported` (1=対応, 0=非対応) | ドライバが指定コマンドをサポートしているか確認 |
| **Stream (UART/Stdout)** | `CMD_STREAM_WRITE_BUFFER` | `0x01` | `buffer_handle`, `offset`, `len` | `written_bytes` | HALバッファプール上のデータをデバイスへ送信 |
| | `CMD_STREAM_READ_BUFFER` | `0x02` | `buffer_handle`, `offset`, `max_len` | `read_bytes` | デバイスからHALバッファプールへデータを読み込み |
| | `CMD_STREAM_FLUSH` | `0x03` | なし | `0` (SUCCESS) | デバイス送信バッファのフラッシュ |
| | `CMD_STREAM_CLOSE` | `0x04` | なし | `0` (SUCCESS) | ストリームチャネルのクローズ |
| **Clock/Timer** | `CMD_CLOCK_GET_NOW` | `0x10` | なし | `response_code=0` + `ARG_RESULT_LO`/`ARG_RESULT_HI` (`now_ns`, 64bit) | 単調増加時刻（SysTick/Timer ナノ秒）を取得 |
| | `CMD_CLOCK_SUBSCRIBE` | `0x11` | `nanos_lo`, `nanos_hi` (各32bit) | `pollable_handle` | 指定ナノ秒後にreadyとなる一回限りのイベントを予約 |
| | `CMD_CLOCK_GET_RES` | `0x12` | なし | `resolution_ns` | クロック分解能（ナノ秒）を取得 |
| **Poll** | `CMD_POLL_CHECK` | `0x40` | `pollable_handle` | `ready` (0/1) | pollable の準備状態を確認 |
| | `CMD_POLL_WAIT` | `0x41` | `pollable_handle` | `ready=1` | pollable が準備完了になるまで待機 |
| | `CMD_POLL_DROP` | `0x42` | `pollable_handle` | `0` (SUCCESS) | pollable を破棄し固定スロットを解放 |
| **GPIO/Trigger** | `CMD_GPIO_SET_PIN` | `0x20` | `pin_no`, `val` (0/1) | `0` (SUCCESS) | GPIO ピンの出力レベルを設定 |
| | `CMD_GPIO_GET_PIN` | `0x21` | `pin_no` | `pin_val` (0/1) | GPIO ピンの入力レベルを取得 |
| | `CMD_GPIO_CONFIG_PIN`| `0x22` | `pin_no`, `mode` (In/Out/Pull) | `0` (SUCCESS) | GPIO ピンの方向・プル構成を設定 |
| | `CMD_GPIO_SUBSCRIBE_EDGE` | `0x23` | `pin_no`, `edge_type` | `pollable_handle` | エッジ検出時に発火するイベントを登録 |
| **Bus (I2C/SPI)** | `CMD_BUS_TRANSFER_BUFFER` | `0x30` | `tx_buf_handle`, `rx_buf_handle`, `len` | `transferred_bytes` | TX/RX HALバッファ間の全二重/半二重転送（各ハンドルは `map-buffer` で借用する前提だが、同時 2 枠貸与が必要なため現行の同時 1 枠モデルでは対象外・未実装） |
| | `CMD_BUS_CONFIG` | `0x31` | `clock_hz`, `slave_addr`, `mode` | `0` (SUCCESS) | 通信速度・スレーブアドレス・転送モード設定 |

### 5.3 WASI サポート体系（WASI 0.3p とゲストアダプタの境界）
<!-- traceability: {WASI_Implementation} {URIAbstraction} {TypeSafeMessaging} {META_ZeroCostAbstraction} -->

#### HAL の公開契約
Fireball の HAL は、WASI 0.3p と親和性のある汎用インターフェースとして URI 解決、固定バッファスロット参照、ストリーム、クロック、ポーリングを提供する。ゲスト側の`resolver` WIT型と関数はTier 3 Platformの`interface_wit`に従い、本書はホストHAL内のURI解決とIPC動作を定める。

#### ゲスト側アダプタ
既存の WASI Preview1 バイナリとの互換性を提供する `fd_write` 等の変換は、Tier 3 のゲストアダプタが担当する。`hal_dispatch` は Preview1 ABI、ゲスト iovec の走査、errno 変換の順序を定義せず、変換後の HAL 操作だけを処理する。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {META_ConfigurableSystem} -->
- **目標**: ハードウェアアクセスのレイテンシを最小化する。
- **方策**: デバイス構成をコンパイル時に固定し、実行時の動的な探索オーバーヘッドを排除する契約とする。物理的な実現は Tier 3 を正本とする。

### 6.2 安全性制約と方策
- **目標**: ゼロコピー転送における境界安全性を契約として保証する。
- **方策**: HALバッファハンドル（`hal-buffer-id`）経由のみでデータを受け渡し、生ポインタの直接受け渡し経路を契約上排除する。物理的な境界検査は Tier 3 を正本とする。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **HAL バッファ貸与・解放** | [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.stdio_missing_actor`、`stdio_busy`、`stdio_releases`、`hal_phase_access`、`other_exit_preserves`（実行主体不在時は Lean では `none`、TS `hal_stdio` では実行中タスクを `assert` で前提とする） | `TEST-HAL-01`, `02`, `10`〜`15`, `28`（[hal_dispatch_test_spec.md](docs/qa/tier2_runtime/hal_dispatch_test_spec.md)）で確認 |
| **URI/チャネル経路解決と時計選択** | [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean) の `dedicated`、`direct_binding`、`receiver_capacity`、`WasiClock.wired`、`invalid`、`no_rtc`、`output`、`same_sample` および Integration の [HalRoute.lean](experiments/lean4/Fireball/Tier3/Integration/HalRoute.lean) の `HalRoute.bound_source` | `TEST-HAL-04` および物理ドライバ試験 `TEST-HAL-03`, `05`〜`08`（[platform_driver_test_spec.md](docs/qa/tier3_platform/platform_driver_test_spec.md)）で確認 |

### 7.2 テスト仕様書との連携
本コンポーネントの契約テストケース（TEST-HAL-01, TEST-HAL-02, TEST-HAL-04, TEST-HAL-10..TEST-HAL-15, TEST-HAL-28）は、[`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) を正本として定義する。物理ドライバ実装のテストケース（TEST-HAL-03, TEST-HAL-05..TEST-HAL-08）は [`platform_driver_test_spec.md`](docs/qa/tier3_platform/platform_driver_test_spec.md) を参照する。実装上の注意点の定義は `platform_driver`、対応する検証は同テスト仕様書を参照する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
