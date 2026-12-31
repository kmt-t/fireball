# WITインターフェース / リカバリー戦略 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲
<!-- traceability: {WIT_Interface_Spec} -->
正本: [`interface_wit.md`](docs/components/tier3_platform/interface_wit.md)
専用host-callおよびWIT契約適合を検査し、ゲストC/C++ライブラリの静的リンクは対象外とする。

`recovery-strategy-category`（ignore/retry/restart/panic）、低レベルトラップインターフェース（`fireball-call`）、vIRQ/vDMA専用ホストコール、コンソール生バイト出力経路に関する契約を検証する。個別デバイスのIPCコマンドID実装（GPIO/タイマー/バス等）は [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) / [`platform_driver_test_spec.md`](docs/qa/tier3_platform/platform_driver_test_spec.md) の責務とする。

## 2. テストケース一覧
<!-- traceability: {WIT_Interface_Purpose} {WIT_Common_Types} -->

### リカバリー戦略
<!-- traceability: {META_RecoveryStrategy} {Errorcode_To_Strategy} {META_ConfigurableSystem} -->
| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WIT-01 | `ignore`の選択基準 | 一時的なバッファ空/満杯通知など、データ喪失を伴わない事象 | 該当操作を発生させる | `ignore`が返り、状態変化なく呼び出し元が継続する | `interface_wit.md`「リカバリー戦略選択基準表」 |
| TEST-WIT-02 | `retry`の選択基準とバックオフ | 一時的なリソース競合・タイムアウト | 失敗操作を発生させ、待機時間と呼出し順序を記録する | `FB_CONF_RETRY_BACKOFF_MS`（既定10ms）待機後に再試行する。1・2・3回目の成功後は操作を再実行せず、sleep・reset・panicも実行しない。連続失敗3回で打ち切り、失敗の間の2回だけ待機する | `system_config.md`、`interface_wit.md` |
| TEST-WIT-03 | `retry`上限到達後の挙動 | 3回連続失敗 | resetの成功と失敗を与える | `restart`へエスカレーションし、resetを1回呼び出す。成功時も元操作を再実行せず、元errorとRESTARTを返す。失敗時は`panic`を1回通知し、追加retryを開始しない | `interface_wit.md`のリトライ上限の設計判断 |
| TEST-WIT-04 | `restart`の選択基準 | サービスコンテキスト/メモリ破損の疑い | 該当操作を発生させる | 該当タスク/サービスのTCB・ヒープが初期化され再起動する。他サービス・カーネルのメモリ空間は隔離される | `interface_wit.md`「リカバリー戦略選択基準表」（reset通知と待機なしを検査する） |
| TEST-WIT-05 | `panic`の選択基準 | MPU違反・二重解放・デッドロック検知 | 該当操作を発生させる | 全タスク停止、クラッシュダンプ出力、フェイルセーフ停止 | `interface_wit.md`「リカバリー戦略選択基準表」（panic通知と追加操作なしを検査する） |

### 低レベル・トラップインターフェース
<!-- traceability: {WIT_Interface_Spec} {Syscall_Mapping} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WIT-10 | WIT由来raw Core Wasm binding | raw host-call WITとClang・llvm-ar・wasm-ldがある | WITを生成器へ渡し、bindingをarchiveへ格納してguestへリンクする | 実guestのimportが5fieldと規定のi32型になる。archiveを省くとリンク失敗する。未対応WITは生成失敗する | `WIT_Interface_Spec` |
| TEST-WIT-11 | GPIO操作のvMMIO / IPC両対応と旧`0x16`廃止 | GPIO操作および旧ID `0x16` | vMMIO直接ストア、IPC（`fireball://hal/gpio/0`）、および`fireball_call(0x16, ...)`を実行 | GPIOはvMMIO直接ストアとIPCで操作され、廃止済みの`fireball_call(0x16, ...)`は`WasiErrno.NOSYS`(52)を返す | `runtime_syscall.md`, `hal_dispatch.md` |

### vIRQ / vDMA 専用ホストコール
<!-- traceability: {WIT_Interface_Spec} {GLOBAL_InterruptWakeup} {vDMA} -->
| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WIT-12 | vIRQ専用importの分離 | `fireball:host/virq` が公開されている | `register` / `register-slot` / `unregister` を呼び出す | 汎用 `fireball_call` のIDディスパッチを経由せず、vSoCの保留表へ渡される | `runtime_syscall_test_spec.md` TEST-SYS-30..TEST-SYS-32 |
| TEST-WIT-13 | vDMA専用importの分離 | `fireball:host/vdma` が公開されている | `start` を呼び出す | 汎用 `fireball_call` のIDディスパッチやvDMA vMMIOレジスタを経由せず、転送要求へ渡される | `runtime_syscall_test_spec.md` TEST-SYS-20, TEST-SYS-21 |
| TEST-WIT-14 | Core Wasm C ABI写像 | ホスト側のimport resolverがある | `fireball` moduleの5fieldを解決し、各引数と戻り値を照合する | 各操作が対応portへ渡る。別moduleと不明fieldは解決されない | `WIT_Interface_Spec` |

### コンソール生バイト出力経路 (`fireball://hal/stdout/0`)
<!-- traceability: {HAL_Interface} {URIAbstraction} {WASI_Implementation} -->
| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WIT-20 | 任意長生バイト列の出力（stdout） | ゲストが`print`相当（`fd=1`）を実行 | `resolver.get-interface("fireball://hal/stdout/0")`、固定バッファスロット、`stream-write`を順に利用 | データがそのまま物理トランスポートへ渡される（辞書変換もリングバッファ構造化もされない）。`eprint`（`fd=2`）はTier 1 `printk.write_raw`へ送る | `libfireball_test_spec.md` |
| TEST-WIT-21 | 内部ロガーとの排他性なし（インターリーブ許容） | 内部ロガーのflushとコンソール出力経路の書き込みが同時期に発生 | 両方を実行 | 出力順序の保証はされない（インターリーブし得る）ことを仕様として確認する（バグではない） | 末尾 |
| TEST-WIT-22 | WASI_FD_WRITE→stdout / stderr経路への自動ルーティング | ゲストの`print`（`fd=1`）および`eprint`（`fd=2`） | `libfireball` が `fireball_call(WASI_FD_WRITE,...)`を発行 | `fd=1`は`fireball://hal/stdout/0`の`stream-write`へ、`fd=2`はTier 1 `printk.write_raw`へ変換される（辞書ロガー・HAL stdout 非経由） | `libfireball_test_spec.md` |

### HAL公開契約
<!-- traceability: {WIT_Interface_Spec} {HAL_Interface} {Asynchronous_Notification} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WIT-15 | HAL worldの公開方向 | ゲストが`fireball-hal` worldを利用する | worldのimport／exportを確認する | `types`と`resolver`はホスト提供importであり、ゲスト実装を要求するexportが存在しない | `interface_wit.md` |
| TEST-WIT-23 | WASI親和性のあるHAL汎用操作 | `resolver` が公開されている | `stream-read/write`、`stream-flush/close`、`clock-get-now/resolution/subscribe`、`poll-check/wait/drop`の型を確認 | 購読は`u64`の待ち時間を受けて単一`u32`ハンドルを返す。check/waitは真偽値、dropは操作結果を返す | `hal_dispatch.md` |

## 3. テスト検証実績と網羅状況
<!-- traceability: {WIT_Interface_Spec} {HAL_Interface} {Asynchronous_Notification} {META_RecoveryStrategy} {Syscall_Mapping} {GLOBAL_InterruptWakeup} {vDMA} -->

`TEST-WIT-11` では GPIO の vMMIO / IPC 両対応と旧 `0x16` の `NOSYS` 復帰を追う。`TEST-WIT-20..TEST-WIT-22` では stdout 生バイト列と stderr（`printk.write_raw`）の経路分離、および内部ログとの共存を個別に判定する。

8ケースでTEST-WIT-01..TEST-WIT-05の戦略選択、既定10msの待機値、3回上限、reset・panic通知順序を検査する。待機はspyで記録し、実時間を待たない。最大3回の初期操作とresetを区別する。reset成功後に元要求を再実行せず、元のエラーとRESTART戦略を返す。

TEST-WIT-12, TEST-WIT-13は専用ホスト入口の転送と状態を検査する。TEST-WIT-14はホスト側のCore Wasm名解決を検査する。TEST-WIT-15はコメントを除いたworld宣言のimport/export方向を検査する。TEST-WIT-23のpollable操作はコメントを除いたHAL WITの関数宣言を検査する。WITの構文検査と機能適合を区別する。

## 4. 未検証・スコープ外

登録時の C ABI と TS 配送は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の TEST-VSOC-50 で照合する。旧 4 field の試験実績は 5 field の生成器・NativeInterpreter の通過根拠に含めない。

形式モデルのvIRQ活性は、配送適格性の検査とFIFO受理が成立するイベントだけに適用する。
未登録ノード、無効関数、シグネチャ不一致、FIFO容量超過による合法な拒否・ドロップの必達は主張しない。
COOS協調境界へ到達しない実行の公平性と実時間の配送上限は対象外である。

- TEST-WIT-10, TEST-WIT-14はWIT由来bindingの生成、静的archive経由のguestリンク、raw 5 importの実NativeInterpreter実行で検査する。Component ModelのCanonical ABI、WASI Preview1およびHAL loweringのguest統合は対象外である。

- 個別デバイス（GPIO/タイマー/バス/ストリーム）のIPCコマンドID実装は [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) / [`platform_driver_test_spec.md`](docs/qa/tier3_platform/platform_driver_test_spec.md) を参照。
- `input-stream`/`output-stream`の詳細な非同期セマンティクス（wasi:io標準への準拠度）。
- `wasi:filesystem`のPASSTHROUGH/SHM「事前オープン済み仮想ファイル記述子」エミュレーション（-4）。
