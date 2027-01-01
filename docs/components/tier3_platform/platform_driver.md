# プラットフォーム物理ドライバ コンポーネント設計書 {VERIFY_FORMAL} {VERIFY_LLM}
<!-- evidence:
     formal: experiments/model_checking/models/interrupt_boundary_model.py
     implementation: experiments/tssim/src/tier3_platform/host_vfs.ts
     implementation: experiments/tssim/src/tier3_platform/wasi_preview1.ts
     implementation: experiments/tssim/src/tier3_platform/hal_stdio.ts
     test: docs/qa/tier3_platform/platform_driver_test_spec.md
-->

本コンポーネントは、Tier 2 の抽象契約 [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md)（URI Resolver、コマンドプロトコル、ゼロコピー転送インターフェース）の物理ドライバ実装である。RSP Parserは含めず、UARTやSEGGER RTTなどの物理トランスポートだけを提供する。契約と実装の記述に食い違いがあれば `hal_dispatch.md` を正とする（`{META_ContractImplSplit}` 契約/実装分割パターン）。

本TierにはTier 1 [`printk.md`](docs/components/tier1_core/printk.md) 契約の物理出力実装（`PrintkEventSink` / `PrintkByteSink` / `PrintkRawByteSink`; TS では [printk_console.ts](experiments/tssim/src/tier3_platform/printk_console.ts) の `BufferedPrintkSink` 等、以降総称して `PrintkSink`）も置く。`PrintkSink` はOS診断イベントを同期出力し、Tier 2 Loggerのレコードも書込み時に共有辞書で復号し、改行付きUTF-8テキストを同じ物理出力先へ渡す。復号処理は構成時に注入し、辞書を複製しない。COOSやIPCを経由しない低層経路を保つ。

バイナリ送信は`PrintkSink.write_base64`でBase64文字列と末尾LFへ変換する。診断レコードの固定作業領域を再利用し、全チャンクの完全書込みを要求する。形式と失敗時の契約は`printk.md`を正本とする。

ゲスト標準エラーは辞書レコードではないため、`write_raw`で生バイトを同じ物理出力先へ渡す。レコード種別をバイト列から推測しない。

## 1. コンセプト
<!-- traceability: {TaskPollInterruptEvent} {RSPMinimalSet} {Fast_Path_GPIO} -->
[`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) が定義する `hal_task` コマンドディスパッチ契約を実現するため、UART・SEGGER RTT・GPIO・I2C・SPI・Timer の物理レジスタ操作ドライバ群を実装する。物理割り込み発生時、ISRは原因情報を固定5ワードの`interrupt-event`へ変換し、COOSの`notify_interrupt(event)`で固定長ロックフリーFIFOへ投函する。GDB Remote Serial Protocol (RSP) のパケット解析とデバッグコマンド生成は Tier 3 debugger が担当する。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 3 (プラットフォーム / リーフコンポーネント: Leaf Component)** に属し、ハードウェアとハイパーバイザの物理境界を抽象化する物理ドライバ実装を担当する。抽象化層（URI Resolver、コマンドプロトコル）は Tier 2 の [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) が担う。

### 2.1 WASIドライバ結線設定
<!-- traceability: {WASI_Implementation} {MemoryBoundaryCheck} -->

WASIアダプタとHALドライバのURI結線はTier 3の静的構成で選択する。Tier 2はURIをハードコードせず、Tier 1のWASI/HAL結線契約を通じて注入された値だけを利用する。操作ごとの委譲先は [libfireball.md](docs/components/tier3_platform/libfireball.md) §5.1.2 に従う。

ドライバ構成は標準出力、printk、WASIバックエンドを一つの静的構成として保持する。搭載デバイスの URI と担当ドライバを構成入力に渡し、各宛先の IPC チャネルから担当ドライバを引けることを検査する。各 HAL ドライバはバッファを個別に確保し、物理基点と実サイズを管理する。貸与中は共通の Stage 3 PTE から参照する。I/O ごとの占有やゲストへの一時写像は実行時に管理する。

| 結線 | 既定URI |
| :--- | :--- |
| `stdout_uri` | `fireball://hal/stdout/0` |

WASI 固有の結線設定は標準出力と printk（標準エラー生バイト出力）だけを対象とする。時計と UART の URI を設定項目に追加しない。WASI Preview 1 の標準 fd 以外のファイル操作は §2.2 の任意ドライバへ委譲する。標準入力の `fd_read` は構成で選択したバックエンドへ委譲する。

ゲスト生成時に構成側が指定した起動引数と環境変数を [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.3 の形式で確定する。文字列中の NUL、環境変数名中の `=`、表または文字列領域のバイト数が u32 に収まらない構成は生成時に拒否する。同一ゲストの全モジュールで共有し、メモリ拡張やモジュール再ロードで作り直さない。ゲスト終了時に参照を破棄し、新しいゲストではその生成時の構成を使う。

製品の静的構成は ROM 上の不変な文字列と件数・総バイト数を参照できる。空構成に文字列用 RAM は不要である。TS ホストは生成時に UTF-8 列を保存し、呼出し時は照会に O(1)、取得に O(N + B) 時間を使う。ゲスト RAM へ直接出力するため両操作の追加 RAM は O(1) となる。[Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean) の `WasiStrings.exact_capacity` は照会した容量で各行を順に配置すると両領域の末尾にちょうど達することを、`separate` は有効な二領域の分離を、`pointer_fits` は各先頭アドレスが u32 に収まることを示す。

`random_get` の乱数源は構成時に選択する。マイコンでは内蔵 TRNG 等、TS ホストでは Node.js の `randomFillSync` を使う。信頼するドライバは [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 の同期貸与契約に従い、受け取ったビューに直接書き込む。ゲストアドレスの解決や要求長分の作業領域は不要である。乱数の品質は供給側の責務とする。

時計は構成時に既存の HAL 登録から `fireball://hal/clock/monotonic/0`（必須）と `fireball://hal/clock/realtime/0`（任意）を一度だけ解決する。呼出し時の URI 検索や追加の対応表は不要である。TS ホストの単調時計は `process.hrtime.bigint()` の 1 ns 単位、実時間時計は `Date.now()` の 1 ms 単位をナノ秒で報告する。物理時計の精度を保証する値ではない。

[HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean) の `WasiClock.wired` はホスト構成の両 ID と HAL 経路の一致を示す。`invalid` と `no_rtc` は未定義 ID と RTC 未搭載を区別する。`output` と `same_sample` は一回の取得結果を固定すれば、格納先によらず同じ値がストアに渡ることを示す。別々の呼出しで時刻が一致することは仮定しない。

### 2.2 ホスト評価用インメモリファイルドライバ
<!-- traceability: {WASI_Implementation} {OneRuntimeOneGuest} -->

ホスト評価用ドライバ（{WASI_InMemVFS}）は [libfireball.md](docs/components/tier3_platform/libfireball.md) §5.1.2 のバックエンド契約を実装する。 <!-- definition: {WASI_InMemVFS} --> 製品側はこのドライバを省略できる。標準 fd のみの構成ではファイルごとの領域を確保しない。

ゲスト生成時にホストが渡す貸与列の要素 i に fd = 3 + i を割り当てる。各要素はゲスト RAM から独立したホスト所有の固定長バイト列と読み取り専用、書き込み専用、読み書きのいずれかの権限を持つ。各 fd の位置は 0 から始まり、同じバイト列を指す別 fd とも独立する。全モジュールは同一ゲストの fd を共有する。close とゲスト破棄で貸与を失効させ、ホストのバイト列は保持する。再起動時はホスト設定から新たに貸与する。

TS のホスト評価では `createSystem` の `wasiFiles` に貸与列を指定する。各要素の `bytes` はホスト所有の `Uint8Array`、`access` は `read`、`write`、`read-write` のいずれかとする。ホストは貸与中のバイト列の長さを固定し、ゲスト RAM と共有しない。未指定なら仮想ファイル表を作らない。 `host_vfs.ts` が有効な貸与、権限、容量、現在位置を管理する。通常転送の位置は成功時に更新し、位置指定転送には呼出し中だけの位置を使う。戻り値と境界条件は [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.1 に従う。

[HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean) の `HostFile.minimum`、`after_close`、`seek_safe`、`denied`、`bounded`、`write_frame` は貸与なしの構成、失効後の拒否、位置と書き込み範囲、権限による制約を示す。`preserves_grant` はシーク・転送で権限と容量が変わらないことを、`split_count` は許可済みの要求を 2 分割しても、末尾を含め実転送量の合計が一括要求と等しいことを示す。`tell_seek_cur` は現在位置の照会と CUR の 0 シークの整合、`positioned_range` は実転送量の上限、`cursor_free_dispatch` は照会・位置指定操作で貸与表全体が保存されることを示す。 Integration の [HostFile.lean](experiments/lean4/Fireball/Tier3/Integration/HostFile.lean) にある `HostFile.refines_transfer` は両転送が [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 の契約を満たすことを示す。

Tier 1のOS診断は[`printk.md`](docs/components/tier1_core/printk.md)のイベント契約から`PrintkSink`へ同期出力する。Tier 2 Loggerも同じprintk出力先へ固定レコードを書き込むが、Logger自体はリングバッファとCOOS idle hookを使う。標準出力Sinkはprintkとして再利用しない。デバッガのRSP物理通信は、[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md) が定める `DebuggerSink` コンセプト契約を満たす専用Sinkをプラットフォーム構成から注入する。既定の転送方式はここでは定めない。RSPのフレーミング解析とコマンド解釈はDebuggerプラグインが担当し、Sinkはバイト転送だけを担当する。

#### 対象ターゲット前提（STM32C562 / NUCLEO-C562RE・Renode）

先行ターゲットは `NUCLEO-C562RE`（STM32C562RE）および Renode（`nucleo_c562re`）である。標準の物理シリアル出力には `USART2`（STLINK-V3EC VCP、`PA2`/`PA3`）を用いる。単調時刻取得は SysTick / 32-bit 汎用タイマー（144 MHz 基準）を用いる。メモリ保護は Arm MPU（最大 8 領域、TrustZone 非依存）を想定する。物理ペリフェラルの実レジスタ結線は STM32C562 / Renode 実装時に確定する。

## 3. 静的モデル

### 3.1 データ構造
- **デバイスレジストリ（物理実体）**: 管理対象のデバイス情報を保持する静的配列。登録中の URI とハンドルは [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) §3.1 の対応を保つ。TS の標準入出力構成では同じ登録情報から URI 索引と受信時の宛先を決める。組み込み HAL の受信タスクにも [system_service.md](docs/components/tier1_interface/system_service.md) の多重起動防止を適用する。各 URI には送信元によらず一つの宛先チャネルを割り当てる。結線の検査は [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) に従い、受信開始前に完了する。
- **HALバッファプール（物理実体）**: 各ドライバが独立に保持する固定長バッファを論理スロット番号で選択する。**vMMIOの DYNAMIC 領域へI/O操作中だけ対象スロットをマップし、安全かつ有界に管理する。バッファは共有メモリの所有権を持たず、マッピング中のゲストとHALドライバがアクセスする。**
- **RSPパケットバッファ**: RSPパケットの送受信に使用する固定長バッファ。

### 3.2 内部ブロック図
<!-- traceability: {RSP_Transport_Selectable} -->
```mermaid
flowchart TD
    IPCR["Tier1: ipc_router (URI resolved to dedicated Role/Channel)"]
    IPCR -->|CSP Rendezvous| T1["hal_task: Role.HAL_UART"] --> UART[UART Driver: fireball://hal/uart/0]
    IPCR -->|CSP Rendezvous| T2["hal_task: dedicated Role"] --> RTT[RTT Driver: fireball://hal/rtt/0]
    IPCR -->|CSP Rendezvous| T3["hal_task: Role.HAL_GPIO"] --> GPIO[GPIO Driver: fireball://hal/gpio/0]
    IPCR -->|CSP Rendezvous| T4["hal_task: Role.HAL_I2C"] --> I2C[I2C Driver: fireball://hal/i2c/0]
    IPCR -->|CSP Rendezvous| T5["hal_task: Role.HAL_SPI"] --> SPI[SPI Driver: fireball://hal/spi/0]
    IPCR -->|CSP Rendezvous| T6["hal_task: Role.HAL_TIMER"] --> Timer[Timer Driver: fireball://hal/timer/0]
    UART --> Raw[Raw RSP Transport]
    RTT --> Raw
    Raw --> Debugger[Debugger Plugin / RSP Parser]
```

各 `hal_task` インスタンスは Tier 2 [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) が定義する契約に従い、1 インスタンスにつき 1 物理ドライバのみを専有する（1 タスクが複数デバイスの URI を見て振り分けることはない）。ドライバは起動前に受け付けるコマンドIDとコールバックを登録し、自身の `hal_task` を起動する。HAL共通層によるデバイス列挙・代理起動は行わない。RTT はUARTと同じRaw RSPトランスポート契約へ接続し、RSPの解析はDebugger Pluginへ渡す（`RSP_Transport_Selectable`）。

TS の [hal_stdio.ts](experiments/tssim/src/tier3_platform/hal_stdio.ts) は標準出力・標準入力・単調時計・実時間時計に各 1 タスクを割り当てる。構成時に一つの URI を TCB に結び付け、受信処理は対応するハンドルを保持する。各タスクは返信待ちの要求を最大 1 件だけ保持する。期限待ちと購読の同一性の再確認はその要求を受けたタスクが行う。他のドライバの受信や返信を停止せず、異なる宛先間の処理順は規定しない。

### 3.3 主要なクラス・構造体・配列・定数

#### デバイス情報（device）
個別のデバイスの属性と状態を管理する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| デバイス識別子 | システム全体で重複しない、デバイスごとの管理番号 | ID値 | `device_id` |
| デバイス名 | 人間が識別可能なデバイスの名称 | 固定長配列 | 16bytes |
| 階層URI | IPC ルータに登録される正規化 URI | 文字列 | `fireball://hal/<type>/<instance>` |
| デバイス種別 | 入出力の特性（ブロック/ストリーム等）を識別する | 列挙型 | - |
| 転送単位 | デバイスが扱う最小のデータブロックサイズ | バイト数 | - |
| 予約ページ数 | vMMIO DYNAMIC領域に確保するページ数 (`reserved_pages`) | ページ数 | 既定 0（TS は `maxHalBuffers * buffer_size` を DYNAMIC 1 ページ 4096 B 内に配置） |

#### HAL構成（hal_config、物理値）
<!-- traceability: {META_ConfigurableSystem} -->
`hal_dispatch.md` の契約上限を物理的な既定値として確定する。TS 参照実装 [hal_stdio.ts](experiments/tssim/src/tier3_platform/hal_stdio.ts) は `stdout/0`, `stdin/0`, `clock/monotonic/0`, `clock/realtime/0` の 4 デバイスを実装し、B-04〜B-11 の物理ペリフェラル（`uart/0`, `gpio/0`, `i2c/0`, `spi/0`, `rtt/0`, `adc/0`, `pwm/0`, `timer/0`）はスタブとして保持する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 最大登録デバイス数 | システムが同時に管理可能なデバイスの総数。ビルド時定数 `FB_CONF_HAL_MAX_DEVICES` で設定する | エントリ数 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.3 に従う |
| 最大バッファ数 | 通信に使用する内部バッファの予約数。ビルド時定数 `FB_CONF_HAL_MAX_BUFFERS` で設定する | エントリ数 | 1-255 (許容範囲、既定 `4`) |
| `buffer_size` | 単一バッファに割り当てられる固定バイト数。ビルド時定数 `FB_CONF_HAL_BUFFER_SIZE` で設定する | バイト数 | 既定 `256` バイト（`default.json`） |

---

## 4. 動的モデル

### 4.1 割り込み処理の物理実装
<!-- traceability: {RSP_Transport_Selectable} {TaskPollInterruptEvent} {GLOBAL_InterruptWakeup} -->
- **発生源の構成**　[system_config.md](docs/components/tier1_core/system_config.md) §3.1 に従い、公開前に選択した各 URI が担当ドライバのハンドルに解決できることと、デバイス源の範囲・一意性を検査する。TS の標準入出力構成ではハンドル `h` にデバイス番号 `h - 1`（`irqId = 256 + (h - 1)`）を割り当てる。[runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) の静的原因源表から対応が決まるため、割り込み用の逆引き表を RAM に持たない。ゲスト関数の登録はこの検査に含めない。
- **割り込み通知（event）**: 物理割り込み発生時、ISRは原因情報を固定5ワードの`interrupt-event`へ変換し、COOSの`notify_interrupt(event)`で固定長ロックフリーFIFOへ投函する。**ISRはイベント投函以外のタスク状態変更を行わない。**実際のREADY遷移は、スケジューラが協調境界でFIFOをドレインする際に行われる。この非同期境界の分離は、[`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py) に定義されたCTL検証項目 `isr_does_not_update_task_state_directly` および `interrupt_event_reaches_scheduler_boundary` として証明されている性質である。
- **全体終了時の割り込み停止**: [os_coos.md](docs/components/tier1_core/os_coos.md) の終了手順で、HAL は保留中のハードウェア要求を含め、全発生源からの新たな ISR 進入をマスクする。対象 ISR と同一コアでタスクだけが管理操作を行う構成では、マスクが有効になった時点で停止が完了する。管理操作と ISR が重なり得る構成では、開始済み ISR の投函と復帰が済むまで通知先と FIFO を保持する。マスク後の新着信号は受付試行に数えない。停止操作はゲストに公開しない。
- **割り込み配送**: COOSから渡された`interrupt-event`は、COOS協調境界でvSoCが受け取り、ゲスト配送またはドロップを行う。vIRQの分類・デバイスノード・ゲスト関数登録はvSoCとvMMIOの契約に従い、物理ドライバはゲスト関数を直接呼び出さない。

#### HalBufferPool 固定スロット・境界検査手順（手順アクティビティ図）
<!-- traceability: {HalFixedBufferBounds} {HAL_Interface} {IPC_ZeroCopy} -->
デバイス通信用固定スロットの境界検証、Runtimeバインド、および不正アクセス防御手順を示す。

```mermaid
flowchart TD
    Start(["Guest: map-buffer(slot-index, direction)"])
    Start --> MapSlot["Validate slot index and direction"]
    MapSlot --> Busy{"Another I/O is mapped?"}
    Busy -- "Yes" --> Reject(["Return: BUSY / retry"])
    Busy -- "No" --> Select["Map driver buffer with a Stage 3 PTE"]
    Select --> Bounds{"Valid handle, borrower and range?"}
    Bounds -- "No" --> Trap(["{HalFixedBufferBounds} Trap: HalBufferTrap"])
    Bounds -- "Yes" --> Access["Apply direction and phase permissions to the fixed slot"]
    Access --> Unmap(["Guest: unmap-buffer(handle)"])
```

### 4.2 状態遷移図（物理デバイス状態）
<!-- traceability: {RSP_Transport_Selectable} {TaskPollInterruptEvent} {GLOBAL_InterruptWakeup} -->
```mermaid
stateDiagram-v2
    [*] --> Uninitialized
    Uninitialized --> Ready: init
    Ready --> Busy: read / write / control
    Busy --> Ready: complete
    Ready --> Error: fault
    Error --> Ready: reset
```

### 4.3 物理デバッグトランスポート
<!-- traceability: {RSP_Transport_Selectable} -->
本コンポーネントは、UARTまたはSEGGER RTTから受信したRSPバイト列をDebugger Pluginへ渡し、Pluginが生成したRSP応答バイト列を物理媒体へ送信する。チェックサム検証、ACK/NACK、コマンド解析、およびデバッグコマンドキューの管理は本コンポーネントの責務ではない。

```mermaid
sequenceDiagram
    participant Host as GDB / VSCode
    participant UART as UART/RTT Driver
    participant Dbg as Debugger Plugin (Tier 3)

    Host->>UART: Send RSP bytes
    UART->>Dbg: Raw packet bytes
    Dbg->>Dbg: Parse and execute RSP command
    Dbg->>UART: Send "$<reg-values>#<cksum>"
```

## 5. インターフェース定義

### 5.1 物理実装の勘所・不変条件
<!-- traceability: {HAL_Interface} {IPC_ZeroCopy} {BufferedLogging} -->
[`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) で定義された契約API（`stream-read`, `stream-write`, `map-buffer`, `unmap-buffer`）を、以下の物理不変条件に従って実装する。

`{BufferedLogging}` の物理出力は Tier 1 `printk` 契約を実装する`PrintkSink`経由で行い、HALの`stream-write`経路を使わない。ロガーのリングバッファとHALドライバーの固定長I/Oバッファプールは別の所有領域である。

**静的固定長バッファプールの境界厳格検査 ({HalFixedBufferBounds})**: <!-- definition: {HalFixedBufferBounds} -->
`HalBufferPool` は、`FB_CONF_HAL_MAX_BUFFERS` 個の固定サイズスロットを保持する。スロット容量は `FB_CONF_HAL_BUFFER_SIZE` である。各ドライバが自身のバッファを起動時に確保し、I/O ごとの確保・解放を行わない。ゲストの`map-buffer(slot-index, direction)`が選択した1スロットだけをvMMIO DYNAMICへマップし、I/O完了時の`unmap-buffer(handle)`で解除する。マッピング競合は`BUSY`を返し、ストリームの実サイズ超過や不正なハンドルを`HalBufferTrap`で即時停止させる。
**設計理由と不変条件**: 固定スロットは共有メモリの所有権を持たず、HALの`acquire`/`release`も存在しない。HALドライバは専用Sinkとしてマッピング中のスロットだけを参照する。スロット境界の検査を省くと、隣接する別スロットの領域まで書込みが及ぶおそれがある。

`stream-read` / `stream-write` を処理するHALドライバは、コマンドに含まれる `hal-buffer-id` を使って現在のI/Oでマップされたバッファスロットへ専用Sink経由でアクセスする。ゲスト側のマッピングは操作完了時に解除し、ドライバ側は貸与と送信者を照合し、同じ固定スロットの境界内で読み書きする。WASI Preview 1 の同期入出力は 1 枠構成でも利用できるようにスロット 0 を使う。したがって、標準入出力のストリーミングにドライバ専用の複製バッファや生ポインタは存在しない。

**ロガー出力の分離**:
Tier 3の`PrintkSink`は出力バイトを構成から注入された`FileLogSink`などの物理Sinkへ書き込む。Tier 2ロガーの`flush()`もこのprintk Sinkを使う。`FileLogSink`はHALドライバでも標準出力用ドライバのバッファでもない。
ログ行は、ゲストの標準出力へ混入しない。
ホスト実行では、出力先の実体をホストファイルとする。出力先は `System` の生成時に呼び出し側が渡す。
**設計理由**: 標準出力とログが同じ固定長バッファを共有すると、システムの警告ログがゲスト出力の途中に割り込む。この混入は、ゲスト出力の完全性検証を困難にする。

**UART トランスポートの双方向独立性 ({UartDuplexRingIsolation})**: <!-- definition: {UartDuplexRingIsolation} -->
UART デバイスドライバにおける送信リングバッファと受信リングバッファは、メモリ領域・ポインタ共に完全に独立したデータ構造として管理される。送受信でバッファや状態変数を不用意に共有・使い回すことを禁止し、全二重シリアル通信時における送受信ポインタ競合やデータ化けを防止する。

**単調増加タイマーの差分計算安全性 ({GOTCHA-HAL-03})**: <!-- definition: {GOTCHA-HAL-03} -->
32ビットハードウェアカウンタ（SysTick / タイマー）の経過時間は、32ビット符号なし差分減算（`elapsed = (t2 - t1) & 0xFFFFFFFF`）で求める。絶対時刻（`t2 > t1`）を比較してはならない。

測定区間がカウンタの全周期より短ければ、32ビットカウンタが `0xFFFFFFFF` から `0x00000000` へ折り返しても、モジュロ差分は正しい経過tick数を示す。複数周期をまたいだ経過時間は単一の32ビット値から復元できないため、この計算だけで判定してはならない。

### 5.2 RSP 物理トランスポート仕様
<!-- traceability: {RSP_Transport_Selectable} -->
UART および SEGGER RTT は同一のRaw RSPバイトトランスポート契約を提供する。RSPパケットのエンコード、デコード、解析、およびデバッガ状態の管理は Tier 3 debugger の正本とする。

## 6. 制約達成の方策

### 6.1 メモリ制約と方策
<!-- traceability: {META_ConfigurableSystem} -->
- **目標**: 通信バッファによるメモリ圧迫を防止する。
- **方策**: バッファ数とサイズをコンパイル時に固定し、**vMMIOの動的領域 (`DYNAMIC`)** に配置する。

### 6.2 安全性制約と方策

- **目標**: 割り込みによる実行コンテキストの破壊を防止する。
- **方策**: 割り込みハンドラ内ではフラグセットのみを行い、実際のデータ処理はタスクのコンテキストで実行する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

| 主張 / 検証対象 | Lean 4 / モデル検査範囲 | テストで確認 |
| :--- | :--- | :--- |
| URI 結線・デバイス源重複禁止・専用ドライバ枠 | Integration [HalRoute.lean](experiments/lean4/Fireball/Tier3/Integration/HalRoute.lean): `HalRoute.bound_source` / Platform [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean): `unique_source`, `dedicated`, `direct_binding`, `driver_for_lookup`, `outside_block`（実機とドライバ対応は構成入力として仮定） | `TEST-CFG-11`, [platform_driver_test_spec.md](docs/qa/tier3_platform/platform_driver_test_spec.md) |
| 正常終了の不可逆性と同一コア終了 | [InterruptShutdown.lean](experiments/lean4/Fireball/Tier3/Integration/InterruptShutdown.lean): `mask_requires_services`, `shutdown_requires_quiescence`, `last_isr_accounted`, `shutdown_irreversible`, `same_core_publication`, `same_core_masked`（物理マスク時間や実 ISR 復帰待ち機構は対象外） | `TEST-HAL-27`, [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)（実機割り込みマスクはターゲット統合で確認） |
| 非同期割り込み境界分離 (ISR → FIFO → 協調境界) | [`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py): `isr_does_not_update_task_state_directly`, `interrupt_event_reaches_scheduler_boundary` | `TEST-HAL-03` |
| 固定長スロット境界保護・stdio 権利・ログ分離 | —（バッファ境界と出力経路分離） | `TEST-HAL-06`, `TEST-HAL-26`, `TEST-HAL-28`（製品の即時停止動作はターゲット実装で確認） |
| ホスト仮想ファイル・位置操作・貸与保持 | [HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean): `minimum`, `after_close`, `seek_safe`, `denied`, `bounded`, `write_frame`, `preserves_grant`, `split_count`, `tell_seek_cur`, `positioned_range`, `cursor_free_dispatch` / Integration [HostFile.lean](experiments/lean4/Fireball/Tier3/Integration/HostFile.lean): `refines_transfer` | `TEST-INT-103`, `handoffs.test.ts` |
| 32bit タイマー折り返しと RSP 物理経路分離 | [GuestProfiler.lean](experiments/lean4/Fireball/Tier3/Plugins/GuestProfiler.lean): `elapsed_exact`（1 周期未満のモジュロ差分） | `GOTCHA-HAL-03`, `TEST-HAL-07`, `TEST-HAL-08`, 実タイマー折り返し・UART/RTT 実機確認 |

### 7.2 テスト仕様書との連携
本コンポーネントの物理実装テストケース（TEST-HAL-03, TEST-HAL-05..TEST-HAL-08, TEST-HAL-26）の検証手順・期待結果は、[`platform_driver_test_spec.md`](docs/qa/tier3_platform/platform_driver_test_spec.md) を正本とする。本書で定義する実装上の注意点に対応する検証も同書を参照する。HAL契約レベルのテストケース（TEST-HAL-01, TEST-HAL-02, TEST-HAL-04, TEST-HAL-10..TEST-HAL-13, TEST-HAL-28）は [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) を参照する。TEST-HAL-26 は物理HALドライバの起動ではなく、ホスト側ファイルSinkの直接注入と標準出力分離を確認する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
