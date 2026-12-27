# Fireball システム要求仕様書

## 1. 概要
Fireballは、wasm32ゲストを仮想化する組み込みハイパーバイザである。制約事項に定める極小RAM/ROMプロファイル上で動作する。WAMR（WebAssembly Micro Runtime）をベンチマーク対象とし、インタープリタ比較での実行速度およびフットプリントでWAMRを上回ることを目標とする。

## 2. ユースケース

### 2.1 ユースケース図

```mermaid
graph LR
    Developer((Developer))
    Operator((Operator))
    GuestApp((Guest App))

    Developer --> UC1(Develop & Build WASM)
    Developer --> UC2(Debug Guest App)
    Operator --> UC3(OTA Update)
    GuestApp --> UC4(Access Hardware via vMMIO)
    GuestApp --> UC5(Communicate via IPC)
```

### 2.2 主要シナリオ

| ステップ | アクション | 期待される応答 |
| :--- | :--- | :--- |
| 1 | 開発者がWASMバイナリをロードする | システムがバイナリを検証し、実行準備を完了する |
| 2 | システムがゲストアプリを開始する | 協調型マルチタスク下でゲストアプリが実行される |
| 3 | ゲストアプリがシステムコールを発行する | IPCルータを経由して適切なサービスにルーティングされる |
| 4 | 外部からOTA更新が要求される | ゲストアプリが安全に停止し、新しいバイナリに更新される |

## 3. 命題リスト

### 3.1 機能要求

#### 3.1.1 WASM実行 (vSoC)

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{Wasm32Only}` | wasm32の単一リニアメモリを対象とし、WASM Core 1.0 MVPを基礎に明示選択した `0xFC` 命令のみを追加する。Wasm64やマルチスレッド等の拡張は対象外とする。 | 高 | テスト <!-- definition: {Wasm32Only} --> |
| `{WasmFCSubset}` | `0xFC` 命令のうち、飽和型浮動小数点→整数変換8命令と単一メモリ向け `memory.copy` / `memory.fill` のみをサポートする。変換はNaN・無限大・範囲外値をWASM規則で飽和させ、メモリ操作は全範囲を事前検証した上でWASMのmemmove意味論を保つ。 | 高 | テスト <!-- definition: {WasmFCSubset} --> |
| `{ROMParsing}` | WASMモジュールをRAMに展開せず、ROM上のデータを直接解析・実行する（Zero Copy Loading）。 | 高 | テスト <!-- definition: {ROMParsing} --> |
| `{MultiModule_Support}` | 複数WASMモジュールのロードと、同一ランタイム内のモジュール間の動的リンクをサポートする。関数参照と関数テーブルの共有は同一ランタイム内に限定する。モジュール間呼び出しは同一ゲストの同一 COOS タスク上で行い、通常の関数呼び出しと同じ中断・再開・復帰規則に従う。vIRQ の登録と解除は入口モジュールだけに許可する。他モジュールのハンドラは入口モジュールに import して登録できる。 | 中 | テスト <!-- definition: {MultiModule_Support} --> |
| `{OneRuntimeOneGuest}` | 1つのWASMランタイムは1つのゲストインスタンスのみを担当し、マルチインスタンス実行は独立したランタイムの並行実行とIPCによってメモリ・障害を隔離する。 | 高 | レビュー <!-- definition: {OneRuntimeOneGuest} --> |
| `{NativeAPI_Export}` | ゲストからホストサービスを呼び出すための安全な境界を提供する。 | 高 | テスト <!-- definition: {NativeAPI_Export} --> |
| `{vMMIO_TrapAndEmulate}` | ゲストからの仮想デバイス空間へのアクセスを捕捉し、ホスト側の処理を呼び出す。IPCR と vIRQ は固定の読出し専用ページとし、実行時のページ登録とページ大の実記憶を不要とする。HAL、SHM、Passthrough の読書きはアクセス検査後に資源の管理側へ委譲する。 | 高 | テスト <!-- definition: {vMMIO_TrapAndEmulate} --> |
| `{vMMIO_Isolation}` | 各ランタイムはゲスト仮想アドレスの構成と vMMIO を 1 組だけ持つ。リニアメモリはモジュールごとに束縛し、複数の実体とインポートによる同一実体の参照を許す。vMMIO は同じランタイムの全モジュールに共通とし、アクセスごとに権限を検査する。 | 高 | テスト <!-- definition: {vMMIO_Isolation} --> |
| `{MemoryBoundaryCheck}` | ゲストによるメモリアクセス時の境界チェックを強制し、黙ったラップアラウンドを防いで即座にトラップする。 | 高 | テスト <!-- definition: {MemoryBoundaryCheck} --> |
| `{WasmPageAlignment}` | ゲストのメモリ割り当てをWASM標準ページサイズ単位で管理する。 | 中 | レビュー <!-- definition: {WasmPageAlignment} --> |
| `{DynamicMmap}` | 共有メモリ等の外部バッファを認可されたゲスト空間へ一時的に写像する。設定・解除・復元の各結果で領域の予約、写像、実効アクセス権の対応を保ち、他の有効な割当てを侵さない。HAL と共有メモリの最終ページ内の余白は権限検査後にゼロとして読み、書き込みを破棄する。 | 高 | テスト <!-- definition: {DynamicMmap} --> |
| `{vDMA}` | ゲストリニアメモリと共有メモリ・仮想デバイス領域間の転送では、開始前に転送元・転送先のバルク転送対応、全範囲、権限、所有権を検査する。検査拒否時は転送先を変更せず、転送の完了を確認できるようにする。 | 中 | テスト <!-- definition: {vDMA} --> |
| `{UnifiedAccessModel}` | 物理・共有メモリへのアクセス権限はリソースの生成者を起点とする。利用主体は信頼できる実行文脈から確定し、自己申告で権限を得ることはできない。借り手には有効な貸与の範囲内でのみアクセスを許し、再貸与は明示的に許された範囲に限る。貸与が失効すれば、それに依存する権限も失効する。借り手の消滅時にはタスク ID の再利用前に貸与を回収する。ゲスト専用リニアメモリに対しては低遅延で境界を検査する。 | 高 | レビュー <!-- definition: {UnifiedAccessModel} --> |

#### 3.1.2 タスク管理・通信 (COOS)

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{CooperativeMultitasking}` | 協調型マルチタスクにより複数タスクを並行実行する。 | 高 | テスト <!-- definition: {CooperativeMultitasking} --> |
| `{COOS_Deterministic}` | タスクの切り替えを明示的な協調境界に限定し、確定的な実行順序を確保する。 | 高 | テスト <!-- definition: {COOS_Deterministic} --> |
| `{IPC_ZeroCopy}` | 同期 IPC では要求と正常応答で同一のメッセージ実体を往復させ、所有権を排他的に移譲する。移譲時に本体を複製しない。利用者が権限の範囲で KV や HAL バッファの値を複製することは許す。 | 高 | テスト <!-- definition: {IPC_ZeroCopy} --> |
| `{GLOBAL_InterruptWakeup}` | 割り込み発生時、協調境界で関連タスクを安全に起床させ、仮想割り込みをゲストへ配送する。受付からゲストへの引渡しまでに配送できず破棄したイベントを検出し、記録する。 | 高 | テスト |
| `{GLOBAL_PeriodicTask}` | システムティックまたはアイドルループを利用した定期実行タスクをサポートする。 | 中 | テスト |
| `{GLOBAL_IdleDetection}` | システムのアイドル状態を検知し、バックグラウンド処理を実行する。 | 中 | テスト |
| `{TaskSliceDurationLog}` | OSはタスクの実行区間を計測し、閾値を超過した区間をタスク識別子と経過時間つきで診断ログに出力する。この機能は診断専用であり、スケジューリング順序や実時間性を保証しない。 | 中 | テスト <!-- definition: {TaskSliceDurationLog} --> |

#### 3.1.3 システム連携 (IPC/HAL/WIT)

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{IPCRouter}` | システムサービスおよびデバイスへのアクセスをIPCルータ経由で仲介する。同じ宛先インスタンスへの通信は許可された送信元間で共有する。受信は管理側がその宛先を割り当てた稼働中のタスク実体に限る。送信者は正常返信の KV を取得でき、正常返信・取消しで返還された資源を現行の貸与に基づいて再利用できる。要求と追加応答を合わせた上限は全構成で KV 8 組とし、要求が空でもメッセージ本体の共有メモリに 8 組分（64 バイト）を確保する。ゲストとホストの受信者は要求を保持したまま同じ本体の空き枠に応答 KV を追加できる。ゲストとホストは同じ型付き KV を使い、宛先固有の固定スキーマを IPC 層に要求しない。受理前に構造とリソースの貸与権限を検査し、受理後に返信不能となった場合は受信者の障害として取引を取り消す。送信元ロールを問わず宛先が未完了の取引で使用中なら、新規要求の所有権を移さずに使用中であることを送信者へ返す。受理済み要求の終了時には、送信者が正常返信、取消し、取消しに伴う復元失敗を区別できるようにする。 | 高 | テスト <!-- definition: {IPCRouter} --> |
| `{IPC_HandleBased}` | 名前解決後の通信はハンドルを用いて直接行い、毎回の名前解決を不要とする。 | 高 | テスト <!-- definition: {IPC_HandleBased} --> |
| `{URIAbstraction}` | コンポーネント間の依存関係をURI文字列で疎結合に識別する（命名規約は「スキーマ://ドメイン/サービス/ID」を推奨し、解決は完全一致比較とする）。 | 高 | レビュー <!-- definition: {URIAbstraction} --> |
| `{RoleBasedAccessControl}` | URIとロールに基づく静的なアクセス制御を実施する。 | 高 | テスト <!-- definition: {RoleBasedAccessControl} --> |
| `{OwnershipTransfer}` | メッセージパッシング時にデータの所有権を論理的に移動し、二重所有と不要なコピーを防ぐ。移譲拒否時は元の所有権を保ち、移譲先が処理中に消滅した場合は元の所有者へ返還し、返還先も消滅していれば回収する。 | 高 | テスト <!-- definition: {OwnershipTransfer} --> |
| `{HAL_Interface}` | 物理デバイス操作を抽象化し、IPC経由で利用できる標準インターフェースを提供する。各 HAL ドライバが自身のバッファを管理し、I/O 期間中だけ選択したバッファを認可済みの借り手へ貸与する。WASI 経由を含め、借り手は COOS の実行中タスクから確定する。 | 高 | レビュー <!-- definition: {HAL_Interface} --> |
| `{Fast_Path_GPIO}` | 遅延に敏感なI/O操作（GPIO等）のために、通常経路のオーバーヘッドを省いた高速パスを提供する。 | 高 | 計測 <!-- definition: {Fast_Path_GPIO} --> |
| `{PhysicalPassthrough}` | メモリコピーを介さず、認可された物理リソースへ直接アクセスする高速パスを提供する。レジスタには資源側が認める幅と整列で 1 操作につき 1 回だけアクセスする。 | 高 | 計測 <!-- definition: {PhysicalPassthrough} --> |
| `{Asynchronous_Notification}` | ホストからの非同期イベントおよびI/O完了をゲストへ通知する。 | 中 | テスト <!-- definition: {Asynchronous_Notification} --> |
| `{WASI_Implementation}` | WASI標準APIをFireball上で利用可能とする。起動引数と環境変数はゲスト生成時に確定し、そのゲストの寿命中はサイズ照会と取得が同じ内容を参照する。照会した容量で全件を取得でき、転送用の追加 RAM は件数と文字列長に依存しない。乱数取得は検査済みのリニア RAM の要求範囲だけを充填し、搬送用の追加 RAM は要求長に依存しない。時計の時刻と分解能は出力先にかかわらず同じ時計 ID に対応する HAL から取得し、呼出し元の書込み権限に従って格納する。製品の最小構成は標準 fd のみを提供し、VFS の実装を要求しない。ホスト評価構成では Tier 3 ドライバがゲスト生成時に貸与した仮想ファイルを付与権限の範囲で使用できる。現在位置の照会と位置指定の読み書きでは、その fd の現在位置を保持する。散在 I/O の記述子処理に必要な追加 RAM は要素数に依存しない。Fireball は標準ストリームの属性を固定し、標準入力には読み取り権限だけを、標準出力・標準エラーには書き込み権限だけを付与する。標準 fd の close はそのゲストの対象 fd だけを無効化し、他の fd とデバイスの寿命を保つ。標準入力は非ブロッキングとし、記述子表と重なる非空の入力先を転送前に拒否する。標準入力が `AGAIN` を返した場合、ゲスト RAM を保持し、同じ引数で再試行できるようにする。 | 高 | テスト <!-- definition: {WASI_Implementation} --> |

#### 3.1.4 デバッグ・運用

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{COOS_Transparent}` | スケジューラは各タスクの実行状態・待ち状態を外部から観測可能とする。 | 中 | デモ <!-- definition: {COOS_Transparent} --> |
| `{Debug_Integrated}` | プロファイラおよび診断機能をシステムに内蔵する。 | 中 | デモ <!-- definition: {Debug_Integrated} --> |
| `{Debug_Standard_Env}` | VSCode、GDB互換クライアント（RSP）、UART、J-Linkを標準のデバッグ環境としてサポートする。 | 高 | デモ <!-- definition: {Debug_Standard_Env} --> |
| `{RSP_Transport_Selectable}` | デバッグプロトコルのトランスポート層（UART/RTT等）を選択可能とする。 | 高 | テスト <!-- definition: {RSP_Transport_Selectable} --> |
| `{BufferedLogging}` | ログ出力を一時バッファリングし、実行時負荷を抑えて物理ポートへ転送する。 | 中 | テスト <!-- definition: {BufferedLogging} --> |

### 3.2 非機能要求

#### 3.2.1 パフォーマンス・効率

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{Resource_Estimation_Model}` | 設計段階でROM/RAMフットプリントを見積もり、制約適合性を検証可能とする。 | 高 | 概算レポート <!-- definition: {Resource_Estimation_Model} --> |
| `{ConsolidatedHeap}` | 物理メモリ全体から各パーティションを切り出す際、単一の物理プールとして一括管理し、メモリ効率を最大化する。 | 高 | 計測 <!-- definition: {ConsolidatedHeap} --> |
| `{GLOBAL_StrictMemoryLimit}` | 厳格なメモリ割り当て制限を適用する（最小構成において静的合計 21KB / 物理RAM 32KB以内）。 | 高 | テスト |
| `{GLOBAL_IndependentHeap}` | 各タスクおよびセキュリティドメインの専用メモリ領域を独立させ、障害波及を防ぐ。同一アドレス空間内の論理範囲を重複させず、異なる専用領域に同じ物理領域を同時に割り当てない。 | 高 | テスト |
| `{GLOBAL_Policy_Memory}` | 所有者、解放時点、容量が決まる時点から確保方式を決定する（[resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §2.1）。ドメインごとにメモリ使用量を有界に保ち、動的ヒープ枯渇や断片化によるシステム停止を防ぐ。割当てを拒否した要求が利用可能容量を消費してはならない。 | 高 | プロセス監査 |
| `{MemoryIsolation}` | ハードウェアまたは論理的な境界により、メモリ空間を隔離する。返却・障害回収後の領域を別の主体に新規貸与するとき、明示的に移譲を許可したデータを除き、新しい借り手が以前の借り手のデータを観測できないようにする。 | 高 | テスト <!-- definition: {MemoryIsolation} --> |
| `{LowOverhead}` | 最小限のリソース消費と低遅延なシステム実行を実現する。 | 高 | 計測 <!-- definition: {LowOverhead} --> |
| `{LowOverheadSwitch}` | タスク切り替え時のコンテキスト退避・復帰オーバーヘッドを最小化する。 | 高 | 計測 <!-- definition: {LowOverheadSwitch} --> |
| `{ResourceLifecycle}` | 資源の生成・貸与・移譲・返却・失効の各時点で管理責任を一意に定める。責任主体の終了・障害時には資源を回収するか責任を明示的に引き継ぎ、識別子や領域の再利用で旧権限を復活させない。 | 高 | テスト <!-- definition: {ResourceLifecycle} --> |
| `{StateConsistency}` | 操作の受理前に拒否した場合は対象の公開状態、所有権、利用可能容量を保つ。受理後は不整合な中間状態を他の主体に利用させず、完了時には取消しを含む各結果の事後条件と不変条件を満たす。 | 高 | テスト <!-- definition: {StateConsistency} --> |
| `{FaultTolerant}` | タスク障害を局所化し、健全なタスクとサービスの動作を維持する。整合性を保証できない範囲は停止または再初期化し、システム全体の安全を保証できない場合は全体を安全に停止または再起動する。 | 高 | レビュー <!-- definition: {FaultTolerant} --> |
| `{ServiceSelfReboot}` | 管理側はサービスの実行実体ごとに障害通知権限を貸与し、旧実体の通知や重複通知を無効にする。異常終了を検出し、旧実行主体の資源を回収した後、サービス別の障害回復ポリシーに従って自律的に再起動または当該サービスだけを停止する。受理後に障害で取り消した要求を基盤が自動再実行することを禁止する。新しい実行主体が後続要求を処理できる時点で復旧とする。正常終了では利用側を依存先より先に終了させる。処理中の要求と当該実行主体が関わる未完了の IPC 取引がなくなった境界で受付を解除し、資源を回収する。正常終了後は自動再起動しない。他の正常なサービスの稼働を維持する。 | 高 | テスト <!-- definition: {ServiceSelfReboot} --> |
| `{IPC_Resource_Isolation}` | IPC資源をタスク間で分離する。要求の終了、資源の返却、利用主体の終了により根拠を失った派生権限を失効させ、正当に移譲済みの独立した権限を保つ。 | 高 | テスト <!-- definition: {IPC_Resource_Isolation} --> |

#### 3.2.2 開発方針・品質
<!-- traceability: {VERIFY_LLM} -->

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{Size_20KSLOC}` | システム全域の製品ソースコードを20 KSLOC以内に収める。コメントとテストコードは計測対象外とする。 | 中 | 計測 <!-- definition: {Size_20KSLOC} --> |
| `{EliminateDataRace}` | メッセージパッシングと単一所有権によりデータ競合を原理的に排除する。 | 高 | レビュー <!-- definition: {EliminateDataRace} --> |

#### 3.2.3 移植性・互換性

| キーワード | 内容 | 優先度 | 検証方法 |
| :--- | :--- | :--- | :--- |
| `{NotRTOS}` | ハードリアルタイム性よりもメモリ効率と移植性を最優先する。 | 中 | レビュー <!-- definition: {NotRTOS} --> |

## 4. 制約事項

<!-- traceability: {Wasm32Only} {WasmFCSubset} -->

- **メモリ制約**:
  - 最小構成: Cortex-M33 / RAM 32KB / ROM 96KB
  - 想定構成: Cortex-M33 / RAM 64KB / ROM 128KB
  - ※ 評価は最小構成（32KB / 96KB）をターゲットとする。
- **対象リファレンス環境**:
  - MCU / 評価ボード: STM32C562 (`NUCLEO-C562RE`、Arm Cortex-M33 最大 144 MHz、Flash 512 KB、SRAM 128 KB、単精度 FPU `FPv5-SP-D16`、8 KB ICACHE、MPU 最大 8 領域、TrustZone 非搭載)
  - 検証実行環境: Renode（`nucleo_c562re` 仮想ボード構成）および実機。実機・エミュレータに十分な物理資源がある場合でも、上記の最小構成（32KB / 96KB）評価目標を維持する。
- **パフォーマンス制約**: AOTを使用しない条件下で、WAMRインタープリタを上回る実行速度。
- **互換性**: wasm32単一メモリを対象とするWASM Core 1.0 MVPを基礎とし、追加対応は `{WasmFCSubset}` が列挙する `0xFC` の部分集合に限る。Wasm64・マルチスレッド等の非組込み拡張は対象外とする。
- **開発環境**: clang 17+ (C23, C++23, libstdc++)。
- **依存性**: 標準C/C++ライブラリ以外の外部ライブラリは用いない。
- **コード規模**: 製品ソースコードを20 KSLOC以内とする。コメントとテストコードは計測対象外とする。

## 5. 用語定義

- **COOS**: Coroutine-based Operating System. 本プロジェクト独自の協調型OS。
- **vSoC**: Virtual System on Chip. WASMランタイムおよび仮想周辺機器を含む実行環境。
- **CSP**: Communicating Sequential Processes. プロセス間通信のモデル。
- **ゲストリニアメモリ**: WASMリニアメモリ領域。
