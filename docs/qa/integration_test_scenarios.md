# コンポーネント間 結合テスト仕様書 (Integration Test Specification)

## 1. 目的と対象範囲

本書は、Fireball ハイパーバイザの全 Tier におけるコンポーネント間の結合動作を定義する。対象 Tier は Tier 1 Core、Tier 2 Runtime、Tier 3 Plugins、Tier 3 Platform である。

本書はシステム結合テストシナリオの正本である。単体・結合テストの分類と実行入口は[README.md](README.md)に示す。
シナリオ番号は受入条件の識別に使う。TS の [`scenarios.test.ts`](experiments/tssim/tests/scenarios.test.ts) は Wasm を直接生成し、RSP の通信には注入したストリームを使う。実 TCP、LLDB、DWARF を要する条件は別に判定する。
SDKゲストの層横断試験は、実WASI-SDKとwasi-libcを使ってCから生成する。
以下の WAT や実機の構成は個別の試験条件を示す。旧 Python 環境の観測は履歴として扱う。
要求として定義した受入条件と、各入口が実際に検査する範囲を区別する。

### 1.1 本番実装と参照実装の位置づけ

本書に定める結合テストシナリオ群は、Fireball ハイパーバイザのアーキテクチャ受入基準（Acceptance Criteria）であり、特定の実装言語や実行環境に従属するものではない。

- **本番実装（Production Implementation / C++ Hypervisor）**:
  - 本書で定義されるシナリオ仕様（WAT ゲストバイナリ、入出力シーケンス、アーキテクチャ不変条件）は、Fireball 本番ハイパーバイザ（C++23 実装）が満たすべき受入テストスイート（Acceptance Test Suite）の正本仕様となる。
  - 各コンポーネントの C++ 実装に対し、ホスト結合ハーネス等を介して本シナリオ群を検証する。
- **参照実装（Reference Implementation）**:
  - アーキテクチャの早期妥当性確認、状態遷移の探索、および Gotchas（実装上の勘所・不変条件）の抽出を目的とした参照実装で各シナリオを先行検証する。
  - 各シナリオの成功は、実行したassertの期待結果が成立したことを示す。仕様全体の実証状況は1.3のRTMに記録する。

- **対象 Tier**: Tier 1 Core/Interface、Tier 2 Runtime、Tier 3 Plugins/Platform。各コンポーネントは次節に列挙する。

### 1.2 コンポーネントと現行シナリオの観測範囲

この対応表はコンポーネントの全要求を網羅した割合を表さない。対象範囲の22コンポーネントについて、実行入口と検査対象を記録する。

| 分類 / Tier | コンポーネント設計書 | 現行スクリプトの観測 | シナリオ | 残る受入条件 |
| :--- | :--- | :--- | :--- | :--- |
| Tier 1 Core | [`os_coos.md`](docs/components/tier1_core/os_coos.md) | 実native guestの協調進捗、結果とCSP所有権 | 6, 9 | 継続呼出しのスタック非退避 |
| Tier 1 Core | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) | 実LOOPしきい値のCOOS中断順序とタスク完了結果 | 6, 9 | 割り込み配送時の再スケジュール境界 |
| Tier 1 Core | [`system_config.md`](docs/components/tier1_core/system_config.md) | 設定値を利用したメモリ初期化 | 1, 10 | 静的容量の上限と超過時の拒否 |
| Tier 1 Core | [`system_containers.md`](docs/components/tier1_core/system_containers.md) | ローダ、ルータ、JIT、ロガーでの利用 | 1, 4, 5, 9 | 各コンテナ契約の独立検査 |
| Tier 1 Interface | [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) | URI、RBAC、CSP所有権の成功と拒否 | 9 | 障害時の回収と状態不変性の全条件 |
| Tier 1 Interface | [`system_service.md`](docs/components/tier1_interface/system_service.md) | サービス状態遷移のassertなし | 未検証 | load_service、start_guest、障害隔離、イベント起因の自己再起動 |
| Tier 1 Interface | [`system_memory.md`](docs/components/tier1_interface/system_memory.md) | IPC用領域とHAL固定バッファの利用 | 9, 11, 12 | パーティション隔離と資源回収の独立検査 |
| Tier 2 Runtime | [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md) | System資源の接続とRuntimeEngine呼出し | 1, 4, 5, 6, 8 | vSoC協調境界、割り込み配送、ゲストの開始と終了 |
| Tier 2 Runtime | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) | WASM読込、data配置、elem経由のcall_indirect | 1, 3, 8 | リンク失敗と境界拒否の独立検査 |
| Tier 2 Runtime | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) | RAM、デバイス、SHM、TLBと拒否ステータス | 10 | ハッシュ衝突と拒否時の物理副作用不在 |
| Tier 2 Runtime | [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) | memory.grow後のページ読み書き | 1 | MPU領域保護と拒否時の状態保持 |
| Tier 2 Runtime | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md) | 書式拒否、レベルフィルタ、明示flush | 9 | 容量超過時の上書きとCOOS idle_hook結線 |
| Tier 2 Runtime | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) | ホストPreview1互換入口の出力と終了状態 | 2 | Fireball公開host callを通るゲストABIの検査 |
| Tier 2 Runtime | [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) | ホスト互換層とHALコマンドの接続 | 2, 12 | 未対応操作、バッファ境界、poll待機の全条件 |
| Tier 2 Runtime | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) | 指定WASM例の戻り値、メモリ、グローバル | 1〜6, 8, 10 | ABI、不変条件、未使用命令と境界の独立検査 |
| Tier 3 Plugins | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) | トレース生成と戻り値の差分 | 4, 5 | JIT実行到達、共有状態同期、フォールバック |
| Tier 3 Plugins | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) | Activeトレース存在と複数関数のPC上位値 | 4, 5 | 製品lookup、昇格遷移、3面ローテーションと昇格 |
| Tier 3 Plugins | [`debugger.md`](docs/components/tier3_plugins/debugger.md) | 注入ストリームでの RSP と単歩実行 | 7, 8 | 実機Sinkと全opcodeのデバッグ網羅 |
| Tier 3 Plugins | [`guest_profiler.md`](docs/components/tier3_plugins/guest_profiler.md) | 集計結果のassertなし | 未検証 | コールグラフと時間集計 |
| Tier 3 Platform | [`interface_wit.md`](docs/components/tier3_platform/interface_wit.md) | ホストURI別名解決とPreview1 import接続 | 2, 12 | Core WASMゲストと公開WITのadapter結線 |
| Tier 3 Platform | [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md) | StreamTransport、stdio、Timer、互換バックエンド | 2, 7, 9, 11, 12 | GPIO、I2C、SPIとエッジIRQ |
| Tier 3 Platform | [`libfireball.md`](docs/components/tier3_platform/libfireball.md) | ゲスト側アダプタを実行しない | 未検証 | Preview1から公開Fireball IFへのゲスト側変換は未実装 |

#### 境界をまたぐ状態と副作用の照合
<!-- traceability: {ResourceLifecycle} {StateConsistency} {GLOBAL_IndependentHeap} {GLOBAL_Policy_Memory} {GLOBAL_InterruptWakeup} {IPCRouter} {OwnershipTransfer} {IPC_Resource_Isolation} {DynamicMmap} {vDMA} {FaultTolerant} -->

上表の 22 件に加え、アーキテクチャから参照される printk（[`printk.md`](docs/components/tier1_core/printk.md)）、Interpreter 注釈（[`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)）、RPN（[`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md)）、JIT ABI（[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)）、プラグイン接続（[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md)）、観測（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） を含めて経路を追う。下表の TS は参照実装での確認範囲を示す。試験側が部品をつなぐ箇所は「手動接続」と記す。製品の自動配送や実機での成立は別途確認する。

同一の入力列と外部応答に対して、引渡し直前、受取直後、失敗後の再試行で、所有者・再開点・副作用の列を比較する。失敗が確定前なら旧状態の保存を、確定後なら完了済みの作用を再実行しないことを確認する。外部に確定した作用の扱いは各契約に従う。

| 境界と対応シナリオ | 受け渡すものと判定点 | TS の証拠と残る条件 |
| --- | --- | --- |
| COOS → vIRQ（6, 10） | FIFO と後段を別々に満杯にし、保留分を排出後、配送数と破棄記録数の和を入力数と照合する | TS の後段満杯時の破棄記録は要確認 |
| IPC → Syscall（9, 10） | 正常返信・受信者終了・旧写像競合で戻り値を区別し、正常返信時だけ応答欄が変わることを確認する。返信拒否後に同じ要求へ再返信する | モデルは通知まで。ゲストの戻り値と再返信は別途照合する |
| IPC → 資源管理（9, 10） | 同一宛先への送信拒否を繰り返し、残りの確保可能数を比較する。解放後の旧 KV 参照を再利用前後で拒否し、復元した写像を次の割当てが上書きしないことを確認する | モデル外の容量・参照・予約を TS で照合する |
| System Memory → vMMIO（1, 3） | 1536 B と 512 B の専用領域を隣接配置し、論理・物理範囲を照合する。vDMA の片端だけ最終バイトを範囲外にし、両方向で転送先全体の不変を確認する | [Commit.lean](experiments/lean4/Fireball/Foundation/Commit.lean) の `Pages.request_consistent` は予約数と写像数の整合性、拒否時の状態保存を示す。実アドレスの配置と転送は対象外 |
| 設定・コンテナ → ローダ → Runtime メモリ・vSoC（1, 3） | 容量超過や不正入力で候補を公開しない。ホストメモリの実サイズは TEST-LOAD-16、置換と再開は GOTCHA-VSOC-01 に従う | ネイティブ WASM で検証拒否と start trap を区別し、TS の初回・再ロードで実行対象を検査。全容量の組合せは未検証 |
| SystemService → vSoC（1, 9） | 障害要求と後続要求を区別する。再起動で失敗要求を一度だけ破棄し、別ゲストの実行を保つ | 手動接続で要求 ID 列と別ゲストの返値を照合。イベント起因の自動再起動は未検証 |
| COOS・Scheduler → vSoC → vIRQ（6, 10） | 通知時には割り込まず、協調境界で 5 語を順序通り一度だけ渡す。個別ベクタとカテゴリの選択を区別する | TS で置換成否ごとの保留イベントと登録先を検査。手動接続で yield 前後のキュー、解決先、再開後の出力を照合。COOS の待機タスクの自動起床と 5 語の引渡しは TS で確認。vSoC への自動接続・ゲストハンドラ実行は未検証 |
| IPC → COOS → System Memory → vMMIO（9, 10） | 要求元、配送中、受信者、返信後の所有者と旧アドレスの有効性を追う。返信拒否は GOTCHA-IPC-01 に従う | TS の `ipc_transaction.test.ts` で両到着順、別チャネル、終了、ID 再利用、旧写像の復元・衝突を照合。初期マッピングは試験側。モデルは所有者と取消し時の通知までを扱い、PTE と実スケジュールは含まない |
| Interpreter・注釈・RPN → JIT コンパイラ・JIT Runtime → Interpreter（4〜6） | ABI の再開位置、確定した書込み、後方辺数を照合する。GOTCHA-JITR-08 参照 | TS で閾値を変えて実際の trace 進入と終了結果を確認。任意の退役・再リンク列は未検証 |
| ゲスト → syscall → HAL → ドライバ（2, 11, 12） | 結果格納先または後続 iovec が不正なら転送前に拒否し、バッファを返す。正常時は中断をまたいで出力を一度ずつ確定する | TS Preview1 の読書きで再試行時の入力位置・出力・件数を照合。転送開始後の障害の巻戻しは対象外。libfireball → 公開 WIT → 実機の経路は未検証 |
| プラグイン → デバッガ・プロファイラ・観測（7, 8） | 失敗した候補の trap と登録完了を区別し、実行フレーム・停止位置を追う | TS で登録イベント列と debug 構成の復旧を確認。`runtime_boundaries.test.ts` で JIT trap、host call の終了順と実行中の転送拒否を検査。実機停止中の集計は未検証 |
| COOS・IPC → printk／Runtime ログ（9） | 警告やログの容量超過が元の配送結果を変えないこと、idle 時に確定済みレコードを重複送信しないことを照合する | TS で idle による出力順序、割込み後の残件と再開を確認。容量超過の前後で IPC 配送結果を比較する条件は別途検証 |

### 1.3 仕様キーワード・不変条件カバレッジ追跡表 (Requirements Traceability Matrix: RTM)
<!-- traceability: {OwnerMismatchTrap} {UnregisteredPageTrap} {TraceBoundaryInvariant} {ServiceSelfReboot} {SelfReboot_via_Event} {WASI_ScatteredIO} {WASI_InMemVFS} -->

本表は2026-10-01のソース監査に基づくassertの対応表である。「観測あり」は記載した期待結果を検査するassertが存在することを示す。実行成功の記録は3.1に分ける。「一部」は要求の一部だけを検査する。「未検証」は要求に対応するassertがないことを示す。テストケースIDを列挙しただけで要求を合格にしない。

| 仕様キーワード / 不変条件 | 定義元設計書 | 仕様上の定義・要件 | 対応テスト ID | 現行assertの観測と限界 |
| :--- | :--- | :--- | :--- | :--- |
| `META_BinarySearch` | `system_containers.md`, `jit_runtime.md` | 疎なJIT Code-section PCエントリのソート配列二分探索（Radix表なし） | `TEST-INT-40`, `TEST-INT-41` | 未検証。Scenario 5のsorted/bisect_left照合はテスト側で作った表を検索し、製品lookupを呼ばない |
| `FlatMapView_BinarySearch` | `system_containers.md`, `ipc_router.md` | 静的ソート配列に対する二分探索と動的割当なしの検索 | `TEST-INT-01`, `TEST-INT-80` | 一部。URI検索結果を検査する。計算量と割当不在は検査しない |
| `RingBuffer_Overwrite` | `system_containers.md`, `runtime_logging.md` | 満杯時の最古エントリ自動上書き | `TEST-INT-82` | 未検証。Scenario 9は2件をflushし、容量超過を発生させない |
| `BasicBlock_JitReference` | `system_containers.md`, `jit_runtime.md` | 基本ブロックの計数・常駐への遷移 | `TEST-INT-30`, `TEST-INT-31` | 一部。Activeトレースの存在を検査する。各ブロックの状態と遷移順序を検査しない |
| `DirectSwitch` | `os_coos.md`, `os_scheduler.md` | スタック退避なしの継続関数呼び出し | `TEST-INT-50` | 未検証。汎用コルーチンの完了結果だけでは継続呼出し方式を判別できない |
| `FuelExhaustion_Yield`（旧表記） / `ADR-VSOC-01` | `interpreter.md`, `runtime_vsoc.md` | C++ dispatcherの継続実行、Interpreter設定のLOOP後方分岐しきい値到達時にInterpreter dispatcherがyield statusをRuntimeEngineへ返し、vSoCが協調yieldを発行する | `TEST-INT-50` | 旧 Python と現行 TS の観測範囲はシナリオ 6 に示す |
| `DictionaryBasedIPC` | `runtime_logging.md` | 危険書式（%s / %p）の登録時拒絶 | `TEST-INT-82` | 一部。%s拒絶を検査する。%pの独立ケースはない |
| `BufferedLogging` | `runtime_logging.md` | リングバッファから構成で選んだ出力先へ配送する | `TEST-INT-82`, `TEST-LOG-06` | 一部。手動 flush と idle 経由の printk 到達を区別する。物理出力は構成別に、既知の辞書と引数から求めた UTF-8 列を idle 後に選択ポートの受信端で順序・件数まで照合する |
| `WASI_ScatteredIO` | `libfireball.md` | ゲスト側アダプタによる多要素iovecの書込みと読込み | `TEST-INT-10`, `TEST-INT-104`, `TEST-INT-121`..`TEST-INT-126` | 一部。TS は libc の 3 要素 writev、空要素、別タスク占有と再試行を確認。HAL 分割境界と実 IPC 経路は未確認。製品ゲストadapterと多要素fd_readは未検証 |
| `Syscall_ProcExit` | `runtime_syscall.md` | ゲスト終了と終了コード伝播 | `TEST-INT-11` | 観測あり。halted=Trueとexit_code=42を検査する。複数ゲストの終了隔離は検査しない |
| `ThreeStageRouting` | `ipc_router.md` | URI検索、RBAC判定、CSP所有権移譲 | `TEST-INT-80`, `TEST-INT-81` | 観測あり。成功時のメッセージと所有権、URI/RBAC拒否を検査する |
| `PreflightRejection` | `ipc_router.md` | RBAC拒否・サイズ超過で送信側所有権を維持する | `TEST-INT-81` | 観測あり。拒否ステータスとSENDER_OWNSを検査する |
| `RAM_Bypass_Bit31` | `runtime_vmmio.md` | Bit 31が0のRAMアクセスでページテーブルを参照しない | `TEST-INT-90` | 一部。OK_GUEST_RAMを検査する。ページテーブル不参照を直接検査しない |
| `DirectMappedTLB` | `runtime_vmmio.md` | Folding XOR Hashによる`FB_CONF_VMMIO_TLB_ENTRIES`エントリTLB | `TEST-INT-92` | 一部。同一ページの再アクセスでヒット数が1増える。ハッシュ式と衝突時の置換は検査しない |
| `OwnerMismatchTrap` | `runtime_vmmio.md` | 非所有者SHMアクセスの遮断 | `TEST-INT-93` | 一部。OWNER_MISMATCHを検査する。物理副作用不在の独立assertはない |
| `UnregisteredPageTrap` | `runtime_vmmio.md` | Revoke後のSHMアクセスを遮断する | `TEST-INT-94` | 観測あり。Revoke後のUNREGISTERED_PAGEを検査する |
| `ActiveDataSegments` | `runtime_loader.md` | Active dataセグメントをリニアメモリへ配置する | `TEST-INT-01` | 観測あり。2セグメントの文字列とバイト配列を検査する |
| `CPS_3Args` | `interpreter.md` | 実行状態の`ctx`, `ip*`, `sp*`と定数プールの`rel*`を渡す4引数ディスパッチ。ローカル基点はctx内、頂点値は共有スタック内 | `TEST-INT-01`..`TEST-INT-105` | 未検証。通常の計算結果だけでは引数配置とABI境界の違反を判別できない |
| `SignZeroExtension` | `interpreter.md` | メモリ命令の符号拡張とゼロ拡張 | `TEST-INT-70` | 一部。指定した8/16/32-bit入力の合成結果65757を検査する。各演算の独立結果と全境界値は検査しない |
| `StaticBranchMetadata` | `interpreter.md` | Loaderが解決した分岐先とstack復元値 | `TEST-INT-20`, `TEST-INT-22` | 再帰呼出しの値とbr_tableの分岐先・結果を検査する。実行時制御フレーム配列は持たない |
| `RSPMinimalSet` | `debugger.md`, `gdb_rsp_protocol.md` | RSP最小コマンドとsの1命令ステップ | `TEST-INT-60`..`TEST-INT-64`, `TEST-INT-129` | TS は注入ストリーム上の単歩実行と停止状態を照合する。ループバック TCP の停止理由は個別実行する。LLDB での DWARF 停止は別途検証する |
| `DebuggerInterpreterComposition` | `debugger.md`, `runtime_vsoc.md` | Interpreter + Debugger構成とDebugger + JIT構成の拒否 | `TEST-DBG-13`, `TEST-VSOC-23` | 別スイート。単体契約テストで検査する。結合12シナリオの合格数へ含めない |
| `HAL_PeripheralDrivers` | `platform_driver.md` | GPIO、エッジIRQ、I2C、SPI、Timer | `TEST-INT-100`..`TEST-INT-102` | 未検証。Scenario 11にGPIO/I2C/SPI操作がない。Timerはtick_countと時計の非減少だけを検査する |
| `WASI_InMemVFS` | `platform_driver.md` | ホスト評価ドライバへのファイル操作の委譲 | `TEST-INT-103`, `TEST-INT-125`, `TEST-INT-126`, `TEST-INT-128` | TEST-INT-103 は実 WASM からホスト評価ドライバの位置と転送結果を検査する。SDK/libc の試験はモックへの読書きと close の委譲、失敗結果を照合する |
| `Assembly_Stencil_Trace_JIT` | `jit_compiler.md` | assembly stencilから生成したtraceの生成と実行 | `TEST-INT-30`, `TEST-INT-40` | 一部。生成トレースの存在と戻り値を検査する。JIT実行回数を直接検査しない |
| `TraceBoundaryInvariant` | `jit_compiler.md` | 境界のスタック自己完結性、状態同期、フォールバック | `TEST-INT-31`, `TEST-INT-41` | 未検証。戻り値の一致だけでは各境界の状態不変条件を実証できない |
| `ThreeBankCacheEviction` | `jit_runtime.md` | Active/Warm/Oldest代謝とOldestのその場実行 | `TEST-INT-31`, `TEST-INT-41` | 未検証。バンクの世代交代と退役の状態を検査するassertがない |

`TEST-INT-63` の実 TCP 接続は別途検証する。TS では注入ストリームを通して単歩実行後のレジスタを照合する。

サービスの受入条件は[system_service.md](docs/components/tier1_interface/system_service.md)の管理側による資源回収、ポリシーに従う再起動または局所停止と障害隔離である。再起動時は後続要求の処理、局所停止時は新規要求の拒否を観測し、どちらも正常な別サービスの要求完了を確認する。Scenario 2、11、12のI/O成功はload_service、start_guest、自己再起動、retry/restart/panicの結果を検査しない。libfireballのゲスト側WASI adapterは[libfireball.md](docs/components/tier3_platform/libfireball.md)に記載された未実装範囲である。ホスト互換層と参照バックエンドの成功を、その実装実証へ振り替えない。

---

## 2. 結合テストシナリオ一覧

以下の表は受入条件を定義する。現行スクリプトがその条件を検査できない場合も要求は残す。実装済みの観測と未検証条件はRTMおよび各シナリオの実行範囲に記録する。

### シナリオ 1: Tier 1 Core + Tier 2 Loader & Linear Memory
<!-- traceability: {ROMParsing} {Runtime_BumpAllocator} {MemoryBoundaryCheck} -->
- **対象コンポーネント**: `runtime_loader`, `interpreter`, `system_containers`
- **WAT シナリオ**:
  - アクティブデータセグメント（Active Data Segments）による ROM 文字列・バイナリ配列の初期配置
  - ゲスト関数からのリニアメモリアクセス（`i32.load` / `i32.store`）
  - 動的メモリ拡張（`memory.grow` / `memory.size`）と拡張ページ（Page 2: offset 131,072）への境界超過アクセス
  - グローバル変数（`global.get` / `global.set`）の変更と状態保持

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-01 | データセグメント初期展開 | WASMロード完了 | メモリ特定番地を参照 | `256` 番地に文字列、`1024` 番地にバイト列が正確に配置される | `ActiveDataSegments`, `ThreadedInterpreter` |
| TEST-INT-02 | 動的メモリ拡張とページ境界アクセス | 1ページ（64KB）で起動 | `test_grow(2)` を実行し Page 2 へストア | メモリが3ページ（192KB）に拡張され、新領域への書き込み・読み出しが成功する | `WasmPageAlignment`, `MemoryBoundaryCheck`。TEST-WASM-31 は拡張、TEST-LOAD-16 は共有先の読み書きを検査する。同一ゲストの連続操作は未確認 |
| TEST-INT-03 | グローバル変数ミューテーション | 初期値 100 | `inc_global(25)`, `inc_global(-50)` | `125`, `75` が返却され、モジュール内グローバル状態が保持される | `ThreadedInterpreter` |

---

### シナリオ 2: Tier 2 Runtime + System Call & WASI I/O
<!-- traceability: {NativeAPI_Export} {WASI_Implementation} {Syscall_Return_Value} -->
- **対象コンポーネント**: `interpreter`, `runtime_syscall`, `hal_dispatch`, `libfireball`
- **WAT シナリオ**:
  - WASI 標準 ABI（`wasi_snapshot_preview1`）による `fd_write` および `proc_exit` のインポート解決
  - 複数 iovec 構造体（分散ギャザー I/O: Header + Payload）の stdout フラッシュ
  - `proc_exit` システムコールによるゲストタスク停止および終了コード伝播

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-10 | 分散ギャザー `fd_write` | iovec 配列2要素を構成 | `fd_write(fd=1, iovs, 2)` を実行 | 合計 23 バイトが書き込まれ、ホストトランスポートから `"HELLO-WASI [SYSTEM_OK]\n"` が得られる | `WASI_ScatteredIO` |
| TEST-INT-11 | ゲスト `proc_exit` 停止 | 実行中 | `proc_exit(42)` を実行 | ゲストを回収し、管理側で終了コード42を確認できる。COOS は稼働を続ける。 | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 |

[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) は Preview 1 の直接 import で TEST-INT-11 を検査する。TEST-SYS-84 は `fireball_call` 経由でも終了を検査する。これらの試験は `libfireball` をリンクしたゲストの変換処理までは検査しない。

---

### シナリオ 3: Tier 2 Interpreter + Recursion & Indirect Table Dispatch
<!-- traceability: {ThreadedInterpreter} {CallFrame_Layout} {CPS_3Args} -->
- **対象コンポーネント**: `interpreter`（統合値領域、関数呼出し記述子）
- **WAT シナリオ**:
  - 再帰フィボナッチ関数（`fib(12)`）による深いコールスタック構築と巻き戻し
  - WASM テーブル（`table` / `elem`）と `call_indirect` による動的関数ポインタディスパッチ（加算・減算・乗算・XOR）
  - `br_table` による多分岐ジャンプテーブル処理

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-20 | 深い再帰呼出しとCallStack復帰 | 分離スタック（CallStack / オペランドスタック / ローカル値領域）初期化 | `fib(12)` を実行 | スタックオーバーフローやCallFrame破壊を起こさず、正確に `144` を返す | `ThreadedInterpreter`, `StaticBranchMetadata` |
| TEST-INT-21 | テーブル動的ディスパッチ (`call_indirect`) | 関数テーブル登録済み | `dispatch_calc(op_id, a, b)` | 指定した演算関数（add/sub/mul/xor）が型安全にディスパッチされて正しい値を返す | `ThreadedInterpreter`, `CPS_3Args` |
| TEST-INT-22 | 多段ジャンプスイッチ (`br_table`) | ブロックネスト | `test_br_table(selector)` | セレクタ値（0/1/2/default）に応じて注釈済みの分岐先へジャンプし、結果を正しく保持する | `StaticBranchMetadata` |

---

### シナリオ 4: Tier 2 Runtime + Tier 3 Plugins Hybrid Compilation
<!-- traceability: {TraceBoundaryInvariant} -->
- **対象コンポーネント**: `interpreter`, `runtime_engine` (BlockRef, HistoryRing), `jit_compiler`, `jit_runtime`
- **WAT シナリオ**:
  - エラトステネスの篩（素数計算: 1000 未満の素数探索）
  - ホットループ実行時の 基本ブロックごとの計数 による HOT 検出
  - 閾値到達時の JIT トレース自動コンパイルと Active キャッシュバンク格納
  - Tier 2 インタープリタ単独実行と Tier 3 ハイブリッド実行の計算結果完全一致（Differential Testing）

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-30 | ホットスポット検出と JIT 自動コンパイル | ループ実行 | 昇格閾値に達するまで反復する | ループ内の BasicBlock が HOT 昇格し、JIT キャッシュバンクに登録される | `BasicBlock_JitReference`, `JIT_MultiBuffer_Cache` |
| TEST-INT-31 | JIT / インタープリタ差分検証 | 同一ワークロード | Tier 2 と Tier 3 の結果を比較 | 双方が正確に `168`（1000未満の素数の個数）を返し、値が 100% 一致する | `JIT_AssemblyStencilCodegen`, `TraceBoundaryInvariant` |

旧 Python 環境のassertは戻り値168とActiveトレースの存在を検査する。昇格の各遷移、JIT実行到達、および境界状態の同期は独立に検査しない。

---

### シナリオ 5: Code-section PC & sparse JIT lookup
<!-- traceability: {WasmCodeSectionPC} -->
- **対象コンポーネント**: `jit_runtime`, `jit_compiler`, `system_containers` (StaticVector / sorted entry array)
- **WAT シナリオ**:
  - 複数関数（3D 内積 `dot3`、マンハッタン距離 `manhattan3`、バッチ処理 `batch_metrics`）の相互呼び出し
  - 関数間のPCはCode section payload内の命令先頭オフセットで区別する。モジュール横断キーは`(module_id, pc)`とする
  - コンパイル済みJIT entryは少数の疎なキー集合として保持し、ソート配列の二分探索で検索（Radix表なし）

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-40 | 複数関数にまたがるCode-section PCのJITトレース | 複数関数がホット化 | `cache.active.traces` を検査 | 同じモジュール内の各関数のトレースが、それぞれCode section payload内の異なるPCで正常に共存・実行される | `JIT_MultiBuffer_Cache` |
| TEST-INT-41 | 少数の疎なモジュールPCエントリを二分探索 | トレース登録済み | 製品キャッシュのlookupへmodule IDとCode-section PCを渡す | 各`(module_id, pc)`に対し二分探索で正しいJITトレースを取得する。Radix表を構築しない | `META_BinarySearch`, `ThreeBankCacheEviction` |

旧 Python 環境の二分探索assertは、テスト側で構築したソート表をbisect_leftで検索する。製品キャッシュのlookupと、3面バンク移動後の検索は未検証である。

---

### シナリオ 6: COOS Cooperative Multitasking & 協調Yield境界
<!-- traceability: {CooperativeMultitasking} {COOS_Deterministic} {JIT_BackedgeYield} -->
- **対象コンポーネント**: `os_scheduler`, `os_coos`, `interpreter`
- **WAT シナリオ**:
  - プロデューサ・タスク（メモリへ 100 件のデータ書き込み）
  - コンシューマ・タスク（メモリから 100 件のデータを読み込み合計 50,500 を算出）
  - 中断と再開はランタイム（vSoC / COOS）の責務である。現行正本は[interpreter.md](docs/components/tier2_runtime/interpreter.md)と[runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md)のC++ dispatcherの継続実行、LOOP後方分岐しきい値を使用する。しきい値に達したdispatcherがRuntimeEngineへ戻り、vSoCがco_yieldを発行する。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-50 | LOOP後方分岐しきい値での決定論的中断と状態保持 | Interpreterのyieldしきい値を設定 | しきい値到達とvSoCの協調yieldを観測し、完了まで再開する | 指定回数条件で複数回中断し、各境界のローカル変数とスタック状態を保持して完走する | `CooperativeMultitasking`, `ADR-VSOC-01`、[yield_history.test.ts](experiments/tssim/tests/yield_history.test.ts) の `Cooperative history`、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `TEST-MEM-41`、[branch.test.ts](experiments/tssim/tests/branch.test.ts) の `TEST-INTP-23` |
| TEST-INT-51 | 共有メモリを介したタスク間データ受け渡し | 同一 ExecEnv 共有 | プロデューサ完走後にコンシューマ実行 | プロデューサが書き込んだデータが正しく読み取られ、合計値 `50500` が得られる | `CooperativeMultitasking`。共有データを照合する。切替方式や所要時間は判定しない |

**旧 Python の観測範囲**　2026-10-02 にテスト用 yield アダプタを `System.run_guest` に置き換えた。変更前日の §3.1 の集計から変更後の成功は判定できない。削除前の Git 版 `4a6b42f4` の `test_scenario_coos_multitask` では、初期値 0 の共有メモリと独立した 2 個の NativeInterpreter を用い、producer と consumer をこの順に COOS に登録した。

- **TEST-INT-50**　旧試験はしきい値 4 で両タスクの READY と進捗 (4,4) から (96,96) までを 24 回照合した。現行の [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `TEST-MEM-41` はしきい値 2 の 3 回の中断で SHM の値 6・4・2 を確認する。[branch.test.ts](experiments/tssim/tests/branch.test.ts) の `TEST-INTP-23` は別のループでスタックの値 42 を確認する。現行の交互実行試験では、1 個の COOS で共有リニアメモリを取り込んだ 2 個の vSoC を動かす。通常実行と RPN で、各タスクの中断ごとに反復数 n から求めた進捗、ポインタ 512 + 4n、消費側の部分和 5n(n+1)、全メモリ、ループ先頭 PC、スタック上の 42・43、返却イベントと READY 順を照合する。100 件で完了し、結果は 100 と 50500。単一の runGuest 内での切替方式や切替コストは判定しない。
- **TEST-INT-51**　旧試験は交互に進む両タスクの終了、結果 100 と 50500、全 100 要素の 10〜1000 と周辺領域の保存を照合した。表の同一 ExecEnv で生産完了後に消費する順序とは異なる。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `TEST-MEM-41` で移譲先が読むのは最後の値 1 であり、[yield_history.test.ts](experiments/tssim/tests/yield_history.test.ts) の `Cooperative history` は 2 個の vSoC の交互実行で結果 100 と 50500、全 RAM を照合する。表の同一 ExecEnv での実行順は未確認である。

通常Interpreterのstep粒度を変更せず、ランタイムへ別の1命令経路を追加しない。
実機スタックの利用状況はホスト上の実行結果からは判定できない。

---

### シナリオ 7: GDB Remote Serial Protocol (RSP) Socket Debugger
<!-- traceability: {Debug_Integrated} {RSP_Transport_Selectable} {RSPChecksumVerify} -->
- **対象コンポーネント**: `debugger`, `runtime_vsoc`, `interpreter`
- **通信シナリオ**:
  - GDB サーバー（`GDBServer`）が実 TCP ソケットでリッスン
  - GDB クライアントからの接続、パケット送受信（`?`, `g`, `G`, `m`, `M`, `Z0`, `z0`, `s`, `c`）
  - 仮想レジスタ（PC, SP, FP, TOS, Locals）の読み出し・動的書き換え
  - ブレークポイント設定とヒット時の `$T05thread:01;`（SIGTRAP）停止
  - デバッグ構成のInterpreter-only実行とDebugger + JIT同時構成の拒否（`{DebuggerInterpreterComposition}`）
  - 単歩ステップ実行（`s`）と正常終了（`$W00`）

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-60 | TCP ソケット接続と停止理由クエリ | GDBServer 稼働中 | `?` パケット送信 | クライアント接続が受理され、`$T05thread:01;#...`（SIGTRAP）が返却される | `RSPMinimalSet`。[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts#L644) のループバック TCP で固定フレームと比較。LLDB の停止位置は TEST-INT-129 で扱う |
| TEST-INT-61 | 20 仮想レジスタ読み出し・書き換え | 停止中 | `g` および `G` パケット送信 | 160文字 HEX 列で全仮想レジスタが正しく取得・変更される | `RSPMinimalSet` |
| TEST-INT-62 | メモリ検査・書き換え | 停止中 | `m` および `M` パケット送信 | 指定オフセットのバイト列が読み書きされ、JITキャッシュ操作は発生しない | `RSPMinimalSet`, `MemoryBoundaryCheck` |
| TEST-INT-63 | ブレークポイント停止とステップ実行 | 実行中 | `Z0` でブレークポイント設定後 `c` / `s` | 指定 PC で正確にトラップ停止し、単歩ステップ実行で 1 命令進む | `RSPMinimalSet` |
| TEST-INT-64 | プログラム正常完走とデタッチ | ブレークポイント解除済み | `c` パケット送信 | プログラムが最後まで完走し、`$W00#b7`（終了）が返る | `RSPMinimalSet` |
| TEST-INT-129 | LLDBのDWARF関数ブレークポイント | Clang/LLDBを利用可能、DWARF付きWASMをロードし`code`セクションをPC空間の0へ対応付け済み | LLDBから`breakpoint set -n add_one`、`process continue` | LLDBがRSPの`Z0`を登録し、Fireballが実行を関数位置で停止する。LLDB出力の停止理由、Fireballの登録状態、停止PCを照合する | `RSPMinimalSet`, `WasmCodeSectionPC` |

旧ホスト環境では RSP は静的構成の ExecutionControlを呼び、nativeフックが命令位置で停止する。s後はPCが2byte進み、stack=[100]でlocal1=0のままとなる。次の定数と乗算は未実行である。同じ状態からcを再開し、結果498とW00を得る。

LLDB結合ケースは外部LLDBを実クライアントとして起動する。LLDBのDWARF関数名解決、セクションロードアドレス設定、RSPの`Z0`送信、Fireballの停止応答までを検査する。ClangまたはLLDBがない環境ではこのケースをskipする。LLDBの対象レジスタ定義はQA一時ファイルで与える。

---

### シナリオ 8: Storage Coverage (Globals / Locals / Memory Full-Width) & GDB Debugger
<!-- traceability: {LocalLayoutTable} {UntypedWordStack} {DebuggerInterpreterComposition} -->
- **対象コンポーネント**: `interpreter`, `debugger`, `runtime_loader`
- **WAT & デバッグシナリオ**:
  - 全幅メモリアクセス: `i32.store8`/`load8_u`/`load8_s`, `i32.store16`/`load16_u`/`load16_s`, `i32.store`/`load`
  - 可変グローバル変数（`global.get`, `global.set`）と呼び出し間状態永続性
  - ローカル変数パイプライン演算（`local.get`, `local.set`, パラメータ保持）
  - リアルタイム GDB RSP ソケット経由でのブレークポイント捕捉、ローカル変数改変、およびインタープリタ実行中のリニアメモリ書き換え

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-70 | 全幅メモリ読み書きと符号/ゼロ拡張 | モジュールロード完了 | `test_memory_widths()` 実行 | 8/16/32-bit の符号/ゼロ拡張が正しく反映され期待値 `65757` を返す | `SignZeroExtension` |
| TEST-INT-71 | グローバル変数パイプライン演算 | 初期値 100 | `pipeline_process(5, 200)` | メモリ配列との乗算累積が正確に実行され、グローバル値が `550` $\to$ `1000` へ更新保持される | `ThreadedInterpreter` |
| TEST-INT-72 | デバッガからのストレージ動的改変 | ブレークポイント停止中 | `G` でローカル変数変更、`M` でメモリパッチ | 実行コンテキストとリニアメモリが即座に更新され、後続ステップに正確に反映される | `RSPMinimalSet`, `MemoryBoundaryCheck` |
| TEST-INT-73 | ストレージ改変後の単歩ステップと完走 | 改変完了後 | `s` でステップ実行後 `c` で完走 | 改変後のローカル変数とメモリに基づき正確に完走（結果 `150`）し正常終了する | `RSPMinimalSet` |

旧ホスト環境での計算部分は純粋Interpreterであり、JIT差分実行は存在しない。RSP部分は静的構成のnativeフックを使う。s後のstack=[15]とlocal1=0を照合し、乗算の先行実行を拒否する。同じ状態からcを再開し、結果150とW00を得る。

---

### シナリオ 9: Tier 1 Interface IPC Router & Structured Logging
<!-- traceability: {IPCRouter} {OwnershipTransfer} {BufferedLogging} -->
- **対象コンポーネント**: `ipc_router`, `runtime_logging`, `system_containers`, `platform_driver`
- **検証シナリオ**:
  - URI によるサービス解決、ロール権限の判定、ゼロコピーでの所有権移譲を順に確認する。
  - 相手未到着時には同期ランデブーで待機を続ける（`TEST-IPCR-09`）。[`ipc_select.test.ts`](experiments/tssim/tests/ipc_select.test.ts) では idle を3回挟んでも同じ要求を受信でき、返信まで送信者が待機することを確認する。送信拒否時の所有権保存と、相手終了時の取消しは別々に検査する。
  - `LogDictionary` によるポインタ書式（`%s`）の静的拒絶と、COOS の idle 経由で構成に応じた出力先への配送

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-80 | IPC 3段階ルーティングと所有権移譲 | 送信元 `RUNTIME` | `send` 実行後 `receive` | 所有権が `SENDER_OWNS` $\to$ `IN_FLIGHT` $\to$ `RECEIVER_OWNS` へ遷移する | `ThreeStageRouting`。[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) は共通の接頭辞を持つ別 URI の受信者を拒否し、正しい受信者に同一の要求が届くことを確認 |
| TEST-INT-81 | RBAC 権限拒絶とメッセージサイズ超過 | 未許可ロール / kv_pair数が8個を超過 | メッセージ送信 | `ERR_PERMISSION_DENIED` / `ERR_MSG_TOO_LARGE` で安全に拒絶され、所有権は送信側のまま維持される | `PreflightRejection`。権限拒否は [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) の `TEST-IPCR-05/06/15`、9 組の拒否は [tier1_interface.test.ts](experiments/tssim/tests/tier1_interface.test.ts) の `IpcRouter enforces RBAC` で、各拒否後の送信者の所有権も確認する |
| TEST-INT-82 | 構造化ロギングと安全書式検証 | LogDictionary 登録 | `log_event` 後 `flush()` | 不正書式 `%s` が拒絶され、ログレベルで選別した記録が printk を経て構成で選んだ出力先へ届く | `DictionaryBasedIPC`, `BufferedLogging` |

[`runtime_logging.test.ts`](experiments/tssim/tests/runtime_logging.test.ts) は選別・上書きと、組込みプロファイラと trap の記録が idle で順に出力されること、割込み後の残件を検査する。ログのリング満杯と IPC の送受信待機は独立である。手動 flush と idle からの排出（TEST-LOG-06）は別々に照合する。実際の出力先への到達は構成別に確認する。

---

### シナリオ 10: Tier 2 Runtime vMMIO Virtual Devices & Address Translation
<!-- traceability: {OwnerMismatchTrap} {UnregisteredPageTrap} -->
- **対象コンポーネント**: `runtime_vmmio`, `runtime_syscall`, `runtime_memory`, `system_config`
- **実行条件**　TS では生成した Wasm を vSoC にロードする。旧 Python ランナーの `wasmtime` 依存は TS の起動条件に含めない。
- **検証シナリオ**:
  - Bit 31 RAM Bypass フラグ: ゲストリニア RAM（Bit 31 == 0）の $O(1)$ 高速パス
  - 仮想デバイス（FC=0xC）、共有メモリ（FC=0xE）、物理パススルー（FC=0xF）の PTE マッピング
  - 導出容量のマスクと Folding XOR による Direct-Mapped Software TLB[FB_CONF_VMMIO_TLB_ENTRIES] ヒット/ミス遷移
  - マップ済みSHMの非所有者アクセス時の`OWNER_MISMATCH`遮断
  - Revoke後のアンマップ済みSHMアクセス時の`UNREGISTERED_PAGE`遮断

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-90 | Bit 31 RAM Bypass 高速パス | Bit 31 が 0 でアクセス幅全体が RAM 窓内 | `access()` 実行 | ページテーブルを介さず `OK_GUEST_RAM` で即時バイパスされる | `RAM_Bypass_Bit31` |
| TEST-INT-91 | 仮想デバイス書き込みとハンドラディスパッチ | デバイスページ登録済み | `access()` で書き込み | `OK_STATIC_DEVICE` が返り登録ハンドラが呼び出される | `vMMIO_TrapAndEmulate` |
| TEST-INT-92 | `FB_CONF_VMMIO_TLB_ENTRIES`エントリ Direct-Mapped TLB キャッシュ | 同一ページ反復アクセス | 連続 `access()` | 2回目以降が TLB ヒットとなり `tlb_hits` が増加する | `DirectMappedTLB` |
| TEST-INT-93 | マップ済みSHMへの非所有者アクセス | task A所有のSHM PTEが登録済みでRevoke前、task Bが実行中 | task Bから同じアドレスを`access()`する | `TRAP_OWNER_MISMATCH`で遮断され、物理アクセスは発生しない | `OwnerMismatchTrap` |
| TEST-INT-94 | Revoke後のSHMアクセス | 所有権移譲に伴いSHM PTEをRevoke済み | 非所有タスクから同じアドレスを`access()`する | TLBが無効化され、`TRAP_UNREGISTERED_PAGE`で遮断される | `UnregisteredPageTrap` |

---

### シナリオ 11: HAL Peripheral Drivers & WASI Preview 1 Full Dummy Stack
<!-- traceability: {HAL_Interface} {WASI_Implementation} {WASI_ScatteredIO} -->
- **対象コンポーネント**: `platform_driver`, `interface_wit`, `hal_dispatch`, `libfireball`, `runtime_syscall`, `interpreter`
- **検証シナリオ**:
  - **HAL 周辺機器ダミードライバ**:
    - GPIO コントローラ（16ピン）: 入出力モード設定、ピン読み出し/書き込み、入力エッジの購読と通知
    - I2C バス・温度センサ（LM75 `0x48`）: 16-bit 温度レジスタ読み出し（`25.5℃` $\to$ `0x1980`）および設定レジスタ書き換え
    - SPI バス・4KB EEPROM（25LC040）: WREN(0x06), WRITE(0x02), READ(0x03) による全二重トランザクション
    - タイマードライバ: 単調増加ナノ秒クロック（`monotonic_ns`）およびハードウェア Tick 進行
  - **WASI Preview 1 インメモリスタック**:
    - 仮想ファイルディスクリプタ（通常・位置指定の読み書き、現在位置の照会、SET/CUR/END シーク）
    - 標準入出力（`stdin` バッファ入力、stdout/stderr キャプチャ）
    - ユーティリティ（`random_get` 乱数エントロピ充填、`clock_time_get` 高精度タイムスタンプ）

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-100 | HAL GPIO 入出力とエッジ購読 | GPIO ドライバ初期化 | 出力ピンの値を反転する。別に入力ピンでエッジを購読し、対象エッジを与える | 出力値の反転を確認する。入力側は購読で返された pollable ハンドルで通知を確認する | `HAL_PeripheralDrivers`, [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md#L156) |
| TEST-INT-101 | HAL I2C 仮想温度センサ読み書き | I2C バス初期化 | 0x48 のレジスタ R/W | 温度値 `0x1980` が読み出され、設定レジスタが正常に更新される | `HAL_PeripheralDrivers` |
| TEST-INT-102 | HAL SPI 4KB EEPROM 書き込み・読み出し | SPI ドライバ初期化 | WREN $\to$ Write $\to$ Read | 指定アドレスに書き込んだバイト列が 100% 一致して読み出される | `HAL_PeripheralDrivers` |
| TEST-INT-103 | WASI In-Memory VFS シークと読み書き（ホスト評価構成限定） | ホストが config.ini の固定長バイト列を読み書き可で fd 3 に貸与 | `fd_seek` 後 `fd_read`/`fd_write` | 通常の転送は実転送量だけ位置が進む。位置指定操作と照会では現在位置を保持する。標準 fd のシーク・位置指定操作・照会は `SPIPE` (70) | `WASI_InMemVFS` |
| TEST-INT-104 | WASI 標準ストリームバッファリング | `stdin` にデータ充填 | `fd_read(fd=0)` 実行 | ストリームバッファから指定バイト数が正しく読み込まれる | `WASI_ScatteredIO` |
| TEST-INT-105 | WASI 乱数取得 & 高精度クロック | 乱数は RAM、時計は RAM と SHM を指定 | `random_get`、`clock_time_get`（`0x83` を含む）、`clock_res_get` | 乱数バッファを充填する。両時計の固定サンプルで同じハンドルと全 64 ビットを照合する。未定義 ID、RTC 未搭載、取得失敗、書込み拒否で出力を保持する | `WASI_Implementation` |
| TEST-INT-106 | WASI 起動データの寿命と出力容量 | 引数と環境変数を構成し、生成後に構成元を変更する | サイズを照会し RAM 末尾に表と文字列を隙間なく出力する。再起動後に繰り返す | 生成時の件数、全ポインタ、UTF-8 と終端 NUL が一致し、新ゲストだけが新しい構成を読む。空文字と空一覧を区別し、容量不足と重複では RAM を保存する | `WASI_Implementation` |

TEST-INT-103 は `handoffs.test.ts` で実際の WASM ゲストから Preview 1 の SET/CUR/END、複数 iovec の読み取り、上書き、末尾の短い読み取り、close を実行し、位置、受信長、ゲストとホスト双方の内容を照合する。さらに位置 2 で `fd_pread` による 4 バイトの読み取りと `fd_pwrite` による 3 バイトの短い書き込みを行い、各操作後の `fd_tell` が 2、続く通常の 1 バイト読み取り後に 3 になることを確認する。`runtime_boundaries.test.ts` では別のドライバを注入し、後続要素が不正なときに最初の転送を行わないことも確認する。同じ [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) で直接 import と 0x80..0x82 の状態共有、権限不足、範囲外、容量不足、貸与なし、64 ビットの範囲外オフセット、位置指定操作の失敗時の位置保存、再起動時の位置初期化と内容保存を確認する。

旧 Python 環境のスクリプトはstdioのDummyDriverとTimerをPythonから直接操作する。GPIO、I2C、SPI操作は存在せず、TEST-INT-100、TEST-INT-101、TEST-INT-102は未検証である。TEST-INT-103..TEST-INT-105の一部はUvwasiReferenceContextへ直接呼び出す。この旧環境では WASM ゲストとゲスト host call の結線は未検証である。fd_readのiovecは1要素だけである。乱数は16バイトが全ゼロでないことだけを検査する。クロックは1回の値が0より大きいことだけを検査する。

---

### シナリオ 12: WASI 0.3p Hierarchical URI Resolver & IPC Commands
<!-- traceability: {URIAbstraction} {IPCRouter} {WASI_Implementation} -->

- **対象コンポーネント**: `interface_wit`, `hal_dispatch`, `runtime_syscall`, `libfireball`, `platform_driver`
- **検証シナリオ**:
  - 階層型 URI と WASI 0.3p エイリアスの解決。
  - 標準入出力・Timer ドライバの能力照会と未対応コマンドの拒否。
  - HAL 固定バッファを用いたストリーム書き込みと Timer コマンドの IPC 処理。
  - WASI 0.1p の URI 解決・クロック処理への委譲。

旧 Python 環境のスクリプトはWasi03pEngineとWasiHostContextへPythonから直接呼び出す。stdoutの能力照会とHAL固定バッファの書込みは検査する。Timerコマンド、未対応コマンドの拒否、公開WITのゲスト結線、およびlibfireballは未検証である。処理件数のassertは1件以上だけを確認する。

---

### SDKゲストによる層横断試験
<!-- traceability: {WASI_Implementation} {WASI_ScatteredIO} {WASI_InMemVFS} {IPCRouter} {HAL_Interface} {IPC_ZeroCopy} {MemoryBoundaryCheck} -->

SDKゲストによる層横断試験はWASMバイナリワークロードとして独立に実行・集計する。
WASI-SDKのClang、headers、実wasi-libc archiveでreactor guestをコンパイルする。
ゲストの`writev`、`read`、`close`、`clock_gettime`はlibcの実装を使う。
Preview1 importと、既存Fireball syscall ABIを通すリンク用fixtureの2構成を使う。
後者のfixtureはQA用検証ハーネスに置き、製品libfireballのWASI/HAL guest adapterへ数えない。
実機の確認予定を理由に、このモック試験を省略・延期しない。

```mermaid
sequenceDiagram
    autonumber
    participant G as C guest / wasi-libc
    participant F as QA Fireball linkage fixture
    participant R as Tier 2 host-call Gateway
    participant W as Tier 3 WASI host adapter
    participant I as Tier 1 IPC / COOS
    participant H as HAL task / Tier 3 driver
    participant D as Hardware stream mock
    alt Fireball syscall fixture
        G->>F: writev → __wasi_fd_write
        F->>R: fireball_call(0x80, guest offsets)
        R->>W: registered WASI handler
    else Preview1 compatibility
        G->>W: wasi_snapshot_preview1.fd_write
    end
    W->>I: URI lookup / CSP send
    I->>H: command + fixed buffer handle
    H->>D: mapped fixed-slot view
    D-->>H: written bytes
    H-->>I: status + result KV
    I-->>W: reply
    alt Fireball syscall fixture
        W-->>R: WASI errno / guest result
        R-->>F: errno
        F-->>G: WASI errno / nwritten
    else Preview1 compatibility
        W-->>G: WASI errno / nwritten
    end
```

旧 Python の試験では NativeInterpreter、RuntimeEngine、Gateway、WASI変換、IPC、COOS、HALタスク、DummyDriverを実実装で接続した。
物理ストリーム境界を置換し、実HALタスク上の呼出し、固定スロットの参照、guestの結果更新前の実行を観測する。
標準出力・標準エラー以外のWASI委譲は、ホスト評価構成向けuvwasi portの制御可能なモックを使う。
製品のUVWASI実装や物理ハードウェアの適合確認とは独立した試験である。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INT-120 | SDK/libcの実リンクとimport | 実SDKとlibc archiveがある | C guestを2構成でビルドし、mapと最終importを検査する | 実libcのwritevとclock_gettimeをリンクし、必要なimportだけを残す。全importを実ホスト入口へ解決する | `{WASI_Implementation}` |
| TEST-INT-121 | stdoutの層横断転送 | 実HALタスクと物理ストリームモックを結線する | 長さ0/1/255/256/257/513/800の3要素writevを実guestから実行する | guest結果、全出力、分割境界、空要素、HAL実行主体、固定スロット、範囲外byte、操作後unmapが期待値と一致する | `{WASI_ScatteredIO}`, `{IPCRouter}`, `{HAL_Interface}` |
| TEST-INT-122 | 連続I/Oでのスロット再利用 | 1〜3回のwritev履歴を生成する | 各操作後に出力を取得し、状態を照合する | 重複・欠落なく全byteが一致する。次の操作前にunmapされ、他スロットを保存する | `{IPC_ZeroCopy}`, `{MemoryBoundaryCheck}` |
| TEST-INT-123 | stderrのログ経路分離 | ログSinkをstdoutと別に注入する | 実guestからfd=2へ1/257byteを書き込む | ログ全byteが一致する。stdout、HALコマンド、uvwasi委譲へ流れず、HALスロットを保存する | `{WASI_Implementation}`, `{HAL_Interface}` |
| TEST-INT-124 | マッピング占有時の拒否と再試行 | 別タスクがスロットを保持する | writevを拒否させ、所有者のunmap後に同じguestを再試行する | libcは-1とEAGAINを返す。拒否時はI/O、byte変更、所有者変更がない。解放後は正常に転送する | `{IPC_ZeroCopy}`, `{MemoryBoundaryCheck}` |
| TEST-INT-125 | fd>=3のバックエンド委譲 | モックが成功/BADF/IO/NOSYSを定める | 実guestのwritevから要求を発行する | 指定fdと全byteがバックエンドへ届く。stdoutとログへ流れない。失敗はlibcの-1とerrnoになる | `{WASI_InMemVFS}`, `{WASI_ScatteredIO}` |
| TEST-INT-126 | libc readのABIと返却byte | バックエンドが既知byte列または失敗を返す | 実guestから32byteのreadを発行する | 読込長とbyte列が一致し、未書込みの末尾を保存する。失敗は-1とerrnoになる | `{WASI_InMemVFS}`, `{MemoryBoundaryCheck}` |
| TEST-INT-127 | u64時刻とlibc変換 | バックエンドが既知のu64値または失敗を返す | 実guestからclock_gettimeを発行する | MONOTONICへ委譲し、timespecから再構成した全64bit値が一致する。失敗は-1とerrnoになる | `{WASI_Implementation}` |
| TEST-INT-128 | libc closeの委譲 | バックエンドが成功/BADFを返す | 実guestからcloseを発行する | 指定fdがバックエンドへ届き、成功または-1とerrnoが一致する | `{WASI_InMemVFS}` |

SDK構成は2水準を全ケースで実行する。
stdout長は固定7水準でバッファ境界を補い、生成履歴は各構成32成功例を探索する。
バックエンドの返却状態4水準も両構成で実行する。
これらの局所因子を、既存の横断pairwise因子表の網羅へ加算しない。

範囲は単一ページのreactor guestである。
`_start`、argv/environ、`stdio` の初期化、`printf`、ファイルpreopen、Component Model Canonical ABIは未検証である。
GPIO/I2C/SPIとIRQの製品ドライバはこの試験の対象外であり、個別の公開操作へ同じ方法で層横断試験を接続する。

### 実行入口の試験
<!-- traceability: {OneRuntimeOneGuest} {ThreadedInterpreter} -->

| テストケースID | 契約 | 操作 | 期待結果 | 検証観点 |
| :--- | :--- | :--- | :--- | :--- |
| TEST-ENTRY-01 | 読者向けデモの入口 | デモ入口を実行する | 実行を完了し、デモの出力を提示する。各機能の適合は個別契約テストで検査する | デモ入口契約 |
| TEST-ENTRY-02 | 登録された検証の実行 | 試験モジュールと通常ランナーを照合する | 全試験が一度ずつ登録される | テスト登録網羅 |
| TEST-ENTRY-03 | 未登録試験の検出 | 未登録の試験と補助モジュールを配置する | 試験だけを未登録として拒否する。登録後は受理する | 未登録検出ゲート |
| TEST-ENTRY-04 | 登録一覧の整合 | 重複と試験ゼロの登録を与える | 実行前に拒否する | 登録整合性ゲート |
| TEST-ENTRY-05 | 検証マトリクスの分母 | Tier階層とWASM階層に試験仕様を配置する | 両階層の試験仕様を集計する | マトリクス集計境界 |
| TEST-ENTRY-06 | 製品とQA依存の分離 | 製品Tierの依存グラフを検査する | QAパッケージ、テストframework、WASM oracleの依存がない | 製品・QA依存分離 |
| TEST-ENTRY-07 | テスト依存の配置 | プロジェクトmetadataと依存グループを読む | QA依存が製品実行時依存に含まれない | 実行時依存分離 |
| TEST-ENTRY-08 | QA import pathの分離 | テスト設定のimport経路を読む | QA rootを製品側top-level import pathに含めない | 名前空間分離 |

## 3. 実装検証環境と実証実績

受入判定では、実行入口の検査とゲスト実行中の観測を分ける。

- `TEST-ENTRY-01..TEST-ENTRY-05` でデモ・試験登録・集計対象を照合し、`TEST-ENTRY-06..TEST-ENTRY-08` で製品から QA への依存を調べる。
- `TEST-INT-02..TEST-INT-03`、`TEST-INT-21` ではページ拡張後の値、呼出し間の状態、間接呼出し先をゲストから確認する。
- `TEST-INT-61..TEST-INT-62` のデバッガによる読書きと、`TEST-INT-71..TEST-INT-73` の変更後に再開したゲストの計算結果を突き合わせる。
- `TEST-INT-91` はデバイス側の配送、`TEST-INT-120` は SDK の実リンクまで追う。`TEST-INT-122..TEST-INT-124` は連続転送・ログ分離・占有解除後の再試行、`TEST-INT-127` は時刻変換後の値で判定する。

本書に定義された結合テストシナリオは、Fireball ハイパーバイザの本番実装および参照実装に対する共通の受入基準（Acceptance Criteria）として機能する。

### 3.1 参照実装による検証実績

TS では [`scenarios.test.ts`](experiments/tssim/tests/scenarios.test.ts) と [`handoffs.test.ts`](experiments/tssim/tests/handoffs.test.ts) の各アサーションを観測単位とする。記録には日付・環境・対象版・コマンドと実際の観測範囲を残す。旧ランナーのシナリオ件数とは合算しない。

2026-10-01に旧ホスト実行環境で結合シナリオを実行した。12シナリオが成功終了し、集計は12件成功、0件失敗、0件skip、0件xfailである。約11.0秒で完了した。この成功は、RTMに明示した未検証要求の達成を表さない。

- **差分検査の実装範囲**: Scenario 4と5が純粋InterpreterとNativeInterpreter + RuntimeEngineの戻り値を比較する。全シナリオの差分実行やメモリ全バイト比較は実装されていない。JITトレースの存在は検査するが、JIT実行到達は独立に検査しない。
- **HALとWASIの実装範囲**: Scenario 2はホストPreview1互換層経由のWASM出力を検査する。Scenario 11と12はドライバ、参照バックエンド、ホスト互換層を直接呼び出す。ゲスト側libfireball adapterを含む完全な経路は未実装である。
- **結合受入の未達と未検証**: サービス障害隔離と自己再起動、GPIO/I2C/SPI、JITバンク遷移が残る。RTMの「一部」「未検証」と別スイートの既知失敗を追跡する。

SDKゲストはWASMバイナリワークロードとして実行する。
ワークロードはC/C++ソースからClangでコンパイルする。
旧ホスト実行環境、WASI-SDK 27.0、Clang 20.1.8で52件が成功した。
固定50条件と生成試験2件を含む。
生成履歴は各構成32成功例であり、単体件数へ加算しない。
この結果を既存12シナリオの集計や、製品libfireball guest adapterの完成へ加算しない。

旧 SDK 試験の入力と判定は Git 版 `4a6b42f4` の `test_sdk_busy_mapping_preserves_owner_and_recovers_after_owner_unmaps` と `test_sdk_read_observes_backend_bytes_and_preserves_unwritten_tail` で確認できる。次の両ケースを `preview1` と `fireball-fixture` のそれぞれで実行する構成だった。この版は試験内容の参照先であり、上記 52 件の実行版は未特定である。

現行 TS では [wasi_io.c](experiments/tssim/tests/sdk/wasi_io.c) を実際の wasi-libc とリンクする。両試験とも Preview1 の fd_read・fd_write だけを import する構成と、リンク時にこの 2 操作を fireball_call に接続する構成を実行し、最終 import も照合する。対象は TS のホストアダプタまでで、製品の IPC・物理 HAL 経路や旧環境の試験件数に加算しない。

- **TEST-INT-124**　[wasi_libc.test.ts](experiments/tssim/tests/wasi_libc.test.ts) の `TEST-INT-124` は別タスクが唯一の 256 B スロットを保持中に、空要素を含む 513 B の writev を発行する。-1 と EAGAIN、streamWrite 呼出し 0 回、出力なし、入力と貸与全域の保存、非所有者による解除の拒否を確認する。所有者が解放した後、同じゲストで再試行し、返却長、全出力とマップ解除を確認する。同一タスクによる raw fd_write の検査も維持する。
- **TEST-INT-126**　[wasi_libc.test.ts](experiments/tssim/tests/wasi_libc.test.ts) の `TEST-INT-126` は fd 3 の仮想ファイルから 32 B を要求する。読込長 4、NUL と 0xFF を含む内容、64 B の観測領域で未書込みの 60 B が 0xA5 のままであることを確認する。未貸与の fd 4 では -1 と EBADF、全域の保存を確認する。どちらも HAL バッファを借りない。旧試験の IO・NOSYS 注入は含めない。

コンポーネント数と成功ファイル数から要求カバレッジ率を算出しない。受入の判断は要求に対応するassert、境界状態、観測値、および独立した期待結果に基づく。

### 3.2 本番実装（C++ Hypervisor）への適用方針

本番ハイパーバイザ（C++23 実装）の開発においては、本書の各シナリオで定義された WAT ゲストモジュール、前提条件、入力、および期待結果・不変条件をそのまま受入テストケースとして適用する。ホストテストハーネス上で同一の WAT バイナリを実行し、参照実装と同等の入出力整合性および状態遷移不変条件を満たすことを検証する。

実行可能な受入試験の配置と実行コマンドは、各実装の試験ランナーで管理する。

入口の試験は各機能の受入試験を代替しない。
