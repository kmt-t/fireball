# WIT インターフェース仕様書 (WASI 準拠版) {VERIFY_WIT} {VERIFY_LLM}
<!-- evidence:
     contract-only: true
     wit: docs/components/tier3_platform/wit/fireball_hostcall_contract.wit
     wit: docs/components/tier3_platform/wit/fireball_hal_contract.wit
     test: docs/qa/tier3_platform/interface_wit_test_spec.md
-->

## 1. コンセプト

### 1.1 目的

<!-- traceability: {WIT_Common_Types} {URIAbstraction} -->
本ドキュメントは、Fireballプロジェクトにおいてゲスト（WASM）環境に公開されるシステムコールおよびハードウェア抽象化層（HAL）のインターフェース仕様を定義する（`{WIT_Interface_Purpose}`）。 <!-- definition: {WIT_Interface_Purpose} -->ゲスト側のWASI互換アダプタはTier 3に属し、本書はその依存先となる公開WIT契約を定義する。WITは、低レベルホストコールを [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit)、HALの型とURI Resolverを [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) に分割して定義する。

**HAL は WASI 0.3 Preview（WASI 0.3p / Component Model）と親和性のある抽象 IF である。** 個別の GPIO、タイマー、バス通信、ストリーム、コンソール出力用に専用の WIT リソース型を定義しない。

ゲストは2つの汎用機構を使う。1つは階層型 URI から対象を動的に解決する **URI Resolver** である。もう1つはゼロコピー転送用の **HAL バッファプール** である。これらを介して、WASI 0.3p 相当の読み書き、バス転送、非同期通知を行う。

デバイスや HAL ごとの振る舞いは IPC コマンド ID で決定する。URI 命名規則とコマンド仕様の正本は [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) である。レガシーな WASI 0.1p（`wasi_snapshot_preview1`）ABI は、これらの公開 IF を呼び出す Tier 3 ゲストアダプタとして提供する。

## 2. アーキテクチャ分類

### 2.1 アーキテクチャ原則

<!-- traceability: {META_SpecificationFirst} {META_Risk_Tiering} {URIAbstraction} -->
- **URI Resolver メソッド**: `resolver.get-interface(uri: string)` により、URI 文字列からインターフェースハンドルを取得可能とする。個別デバイスの WIT リソース型は存在しない——ハンドルに対する操作はすべて IPC コマンドID経由で行う。
- **HALバッファプール（vMMIO/DYNAMIC）ゼロコピー I/O**: デバイス通信のデータ送受信は、ゲストがI/O開始時に`map-buffer(slot-index, direction)`で送受信方向とともに選択し、完了時に`unmap-buffer`で解除する固定スロット（vMMIO/DYNAMIC 領域の `hal-buffer-slice`）を通じてゼロコピー／極低レイテンシで実行される。 `{META_RestrictedPhysicalAccess}`
- **IPC 宛先 URI と階層命名規則**: URI は、`fireball://hal/<type>/<instance>`（例: `fireball://hal/uart/0`, `fireball://hal/gpio/0`, `fireball://hal/timer/0`, `fireball://hal/i2c/0`, `fireball://hal/stdout/0`）の**階層型 URI 命名規則**に従い、**IPC ルータ（`ipc_router`）でHALサブシステムと通信するための宛先 URI** として機能する。
- **WASI 0.1p 互換ラッパー (Adapter Pattern)**: WASI Preview 1 の標準出力は上記の URI Resolver + HALバッファプール機構へ、標準エラーはTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` へ変換する。時計は HAL の時刻・分解能操作へ委譲し、`proc_exit` は Fireball host call でランタイムへ通知する。
- **Stateless Interface**: リソースハンドルを通じた操作を行い、ホスト側で状態を管理する。

## 3. 静的モデル

### 3.1 共通データ構造

#### 3.1.1 基礎インターフェース & IPC URI Resolver
<!-- traceability: {CooperativeMultitasking} {Asynchronous_Notification} {URIAbstraction} {META_RestrictedPhysicalAccess} {WIT_Interface_Spec} {HAL_Interface} {IPC_ZeroCopy} -->
以下の基礎コンポーネントのみを提供する。個別デバイス/HAL向けの WIT リソース型は定義しない。

- `resolver`: 階層型 IPC 宛先 URI（`fireball://hal/<type>/<instance>`）から通信ハンドルを取得し、HALが常時保持する固定バッファスロットのビューを提供するリゾルバ。

公開操作と引数・戻り値型は [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) の `resolver` を正本とする。操作の適用条件とIPCへの対応は [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) を参照する。

非同期通知（GPIOエッジ、タイマー満了等の待機）は、専用の `pollable` リソース型を設けず、IPCコマンドID（`POLL_CHECK` / `POLL_WAIT` / `POLL_DROP`、`hal_dispatch.md` を正本とする）による汎用ポーリングとして表現する（後述の非同期通知メカニズムを参照）。

```mermaid
flowchart TD
    Guest[Guest WASM Application] -->|WASI call| Lib[libfireball guest adapter]
    Lib -->|resolver.get-interface| Res[URI Resolver / IPC Router]
    Lib -->|map-buffer / unmap-buffer| HBP[HAL Fixed Buffer Pool]
    Lib -->|stream / clock / poll operation| W3Core[HAL public IF]
    W3Core --> UART[fireball://hal/uart/0]
    W3Core --> GPIO[fireball://hal/gpio/0]
    W3Core --> Timer[fireball://hal/timer/0]
    W3Core --> I2C[fireball://hal/i2c/0]
    W3Core --> Console[fireball://hal/stdout/0]
```

#### 3.1.2 リカバリー戦略とエラーハンドリング
<!-- traceability: {META_RecoveryStrategy} {Errorcode_To_Strategy} {WIT_Common_Types} -->

本プロジェクトでは、エラーコードではなくリカバリー戦略を返すことで、呼び出し側が具体的なアクション（リトライ/諦める）を取れるようにする。低レイヤー（Syscall）の `errno` は、ゲスト側の `libfireball` でこの戦略に変換される。
※なお、ホスト内部で各デバイスドライバと通信する低レイヤーの IPC コマンドプロトコルおよび RSP デバッグ仕様は、Tier 2/3 の HAL コンポーネント設計書（[`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) / [`platform_driver.md`](docs/components/tier3_platform/platform_driver.md)）を正本とする。

リカバリー戦略カテゴリ（`recovery-strategy-category`）および `operation-result` の型定義は Tier 1 Core の [`coos_system_contract.wit`](docs/components/tier1_core/wit/coos_system_contract.wit) `types` を正本とし、[`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) はこれをインポートして使用する。戦略の選択条件と回復後の保証は以下に定める。

##### リカバリー戦略の事前・事後条件と不変条件
<!-- traceability: {META_RecoveryStrategy} {Errorcode_To_Strategy} -->

| 戦略カテゴリ | 選択基準（事前条件） | 事後条件 / システム状態 | 不変条件 |
| :--- | :--- | :--- | :--- |
| `ignore` | 一時的なバッファ空/満杯通知など、データ喪失を伴わず無視可能な事象 | 状態変化なし。呼び出し元は継続実行 | システム整合性は完全に維持される |
| `retry` | 一時的なリソース競合やタイムアウト。再試行により回復可能な場合 | 引数状態は維持。`FB_CONF_RETRY_BACKOFF_MS` のバックオフ後に再実行 | `FB_CONF_RETRY_MAX_ATTEMPTS` 回を超えないこと |
| `restart` | サービスコンテキストやメモリ破損の疑い。モジュール単体の自己修復が必要な場合 | 該当タスク/サービスのTCB・ヒープを初期化し再起動 | 他サービスおよびカーネルのメモリ空間は隔離され保護される |
| `panic` | MPU違反、二重解放、デッドロック検知など、安全な継続が不可能な致命的障害 | 全タスク停止、クラッシュダンプを出力しフェイルセーフ停止 | ハードウェアおよび不揮発性領域への不正書き込みを即時遮断 |

##### 設計判断
<!-- traceability: {META_RecoveryStrategy} {Errorcode_To_Strategy} -->
- **実装詳細の分離**: `hardware-error`や`timeout`は実装の内部状態であり、クリーンアーキテクチャの内側が知るべきではない。
- **アクション指向**: リカバリー戦略により、呼び出し側は具体的なアクション（リトライ/エラーログ出力して諦める）を決定できる。
- **リトライ上限到達時の段階的エスカレーション (Retry Exhaustion Escalation)**: `retry` 戦略の上限は `system_config.md` が定める `FB_CONF_RETRY_MAX_ATTEMPTS` とする。上限到達後は `restart`（タスクコンテキスト再初期化・再起動）へエスカレーションする。再起動後もエラーが回復不能な場合は最終的に `panic` へエスカレーションし、システム安全性を担保する。
- **IPC の待機と取消し**: 同期 CSP では相手の未到達を理由に送信を差し戻さない。終了時の取消しは [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 に従い、送信者向けの回復 API は設けない。
- **デバッグ情報の分離**: 失敗の詳細理由はログシステムで確認する。インターフェースには含めない。

## 4. 動的モデル

### 4.1 非同期通知メカニズム
<!-- traceability: {Asynchronous_Notification} {WASI_Async_Bridge} {HAL_Interface} -->
WASIでは割り込みベクタを直接扱わず、汎用ポーリングコマンドによる操作完了待機としてモデル化する。専用の `pollable` リソース型は設けず、購読操作が返す単一のpollableハンドルでready状態の確認、待機、および解放を行う。公開操作の型は [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit)、IPCコマンドへの対応は [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) を正本とする。vMMIOのvIRQ原因付き階層ディスパッチは、COOSの汎用割り込みイベント契約とCOOS協調境界での配送で処理し、WASI契約には追加しない。

- **操作完了通知**: 物理デバイスの完了状態は、GPIOエッジ購読、タイマー満了購読、バス受信購読等のIPCコマンドが返す`u32`ポーリングハンドルに対する`POLL_CHECK`/`POLL_WAIT`で確認する（`poll-wait` は準備完了で `true`、協調待機による中断では `false` を返す）。これはvIRQの原因レコード配送とは別の経路である。

## 5. インターフェース定義

### 5.1 低レベル・ホストコール・インターフェース
<!-- traceability: {Syscall_Mapping} -->
WASI標準には存在しない、Fireball固有の高速 host call である。実体は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) で定義される `fireball::fireball_call` である。WASM import がこの host call を直接ホストディスパッチへ接続し、SYSCTL／vDMAの vMMIO レジスタは経由しない。

#### 5.1.1. `fireball:host/trap` の定義
<!-- traceability: {Syscall_Mapping} {WIT_Interface_Spec} -->
WIT内では `fireball-call` という kebab-case 名で定義される。
C++バインディングおよび公開APIでは、名前空間 `fireball` 内の `fireball_call`（snake_case）としてマッピングされる。
これはhost call として公開される（`SYS_HALT` / `SYS_RESET` / `WASI_PROC_EXIT` 等の正常終了時は呼び出し元へ復帰せずランタイムを終了・再起動する）。

引数と戻り値型は [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) の `trap.fireball-call` を正本とする。IDと引数の意味は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) を参照する。

#### 5.1.2. vIRQ / vDMA 専用ホストコール
<!-- traceability: {GLOBAL_InterruptWakeup} {vDMA} -->

vIRQの登録・解除とvDMA転送は、汎用 `fireball-call` のIDディスパッチへ統合しない。WITの [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) が公開する専用importを直接呼び出す。

| WIT interface | 操作 | 役割 |
| :--- | :--- | :--- |
| `fireball:host/virq` | `register` / `register-slot` / `unregister` | 入口モジュールからの変更だけを保留し、次の COOS 協調境界で反映する。呼出し元はゲスト引数に含めない |
| `fireball:host/vdma` | `start` | 転送元・転送先・転送長を指定してvDMA転送を開始する |

専用ホストコールはWASM importから対応ハンドラへ同期接続するが、SYSCTL／vDMAのvMMIOレジスタや汎用 `fireball_call` のID空間は使用しない。vIRQのイベント本体はISR → COOS FIFO → COOS協調境界 → vSoC → vIRQ階層の非同期経路で配送する。

FireballのC ABIアダプタをCore Wasmへ静的リンクする場合、WIT名を次のmodule／field名へ写像する。この対応は、ゲスト側アダプタとホスト側import resolverの共通契約である。

この写像は、Component ModelのCanonical ABI名を置き換える規則ではない。`libfireball`が提供するCore Wasm向けの明示的なアダプタ規約である。

| WIT操作 | Core Wasm module | Core Wasm field |
| :--- | :--- | :--- |
| `trap.fireball-call` | `fireball` | `fireball_call` |
| `virq.register` | `fireball` | `virq_register` |
| `virq.register-slot` | `fireball` | `virq_register_slot` |
| `virq.unregister` | `fireball` | `virq_unregister` |
| `vdma.start` | `fireball` | `vdma_start` |

各操作の戻り値は`u32`であり、`0`は成功、非0はWASI errno互換の失敗を表す。

#### 5.1.3. GPIO 操作経路（vMMIO / IPC 両対応）
<!-- traceability: {Fast_Path_GPIO} {URIAbstraction} -->
GPIO 操作は、低遅延な **vMMIO 直接ストア（PASSTHROUGH 領域経由）** と、**IPC（`fireball://hal/gpio/0`、`hal_dispatch.md` 正本）** の両対応とする。専用の `fireball_call` ID は設けず、`0x16` 等の未定義 ID として `WasiErrno.NOSYS` (52) を返す。

### 5.2 `console-output` の位置づけ
<!-- traceability: {DictionaryBasedIPC} -->
ゲストの `print`/`eprint` が書き込む文字列は実行時に組み立てられる任意長データである。一方、`runtime_logging.md` の内部ロガーはビルド時登録の辞書オフセットと固定4引数のみを扱い、実行時に辞書を追加できない。そのため、コンソール出力は内部ロガーとは独立した経路として扱う。

専用の `console-output` リソース型は設けない。ゲストは `resolver.get-interface("fireball://hal/stdout/0")` で標準入出力HALを解決し、HALが用意した固定スロットの `hal-buffer-slice` に任意長の生バイト列を書き込んだ上で、`CMD_STREAM_WRITE_BUFFER` コマンドを発行する。辞書変換もリングバッファへの構造化格納も行わず、物理トランスポートへそのまま渡される。

標準入出力の物理出力はHALドライバが担当する。ドライバはHAL固定スロットを読み取り、注入された物理トランスポートへ出力する。内部ロガーとは辞書・リングバッファを経由しない別経路であり、両者は排他的に出力順序が保証されるわけではない（インターリーブし得る）。

ゲスト側アダプタが `fireball_call(WASI_FD_WRITE, ...)`（`runtime_syscall.md` 正本）を発行し、ゲストの `print` 呼び出しをこの `fireball://hal/stdout/0` 経路へ変換する。`eprint`（`fd=2`）はTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` で同じ物理出力先へ生バイト同期出力する（辞書ロガー・HAL stdout 非経由）。時刻と分解能には既存の HAL 操作 `clock-get-now` と `clock-get-resolution` を使う。各操作の結線は [libfireball.md](docs/components/tier3_platform/libfireball.md) §5.1.2 に従う。ホスト側のディスパッチとHAL操作は、それぞれ `runtime_syscall.md` と `hal_dispatch.md` の契約に従う。

### 5.3 命名規則 (Naming Conventions)

WIT識別子は WASI 標準および `wasm-tools` の制約により `kebab-case` (ハイフン区切り) が必須である。プロジェクトでは以下のセマンティクス規約を適用する。

| 対象カテゴリ | 命名規則 (Semantic) | 例 |
| :--- | :--- | :--- |
| **Object** (Record, Resource) | `性質-責務名` | `hal-buffer-slice`, `ipc-message` |
| **Enum** (Type) | `性質-カテゴリ` | `sys-log-level`, `recovery-strategy-category` |
| **Method** (Function) | `動詞` または `動詞-機能` | `get-interface`, `map-buffer`, `unmap-buffer` |
| **Field / Enum Case** | `kebab-case` | `max-latency`, `retry` |

#### 5.3.1 設計上の留意点
- **Kebab-Case Mandatory**: WIT定義内で `snake_case` (アンダースコア) は使用禁止。
- **C++ へのマッピング**: 生成される C++ コードではプロジェクト標準規約に従い、自動的に `snake_case` へ変換される。
- **名前の衝突回避**: ドメインプレフィックスを積極的に活用し、グローバルな名前空間での衝突を避ける。

### raw Core Wasmアダプタの生成と実行
<!-- traceability: {WIT_Interface_Spec} -->
Core Wasmのi32ビットパターンはホストresolverのraw入口でWITのu32へ変換する。
ホストコールWITの関数名、u32型、引数順序およびworldのimport集合から、明示的なraw 5 import写像を用いる。未対応型、余剰宣言および欠落したimportは生成失敗とする。本契約はComponent ModelのCanonical ABIではない。

## 6. 制約達成の方策

### 6.1 フィードバック：WASI 準拠における制約事項
WASI仕様と HAL の乖離および考慮点は以下の通り：

1. **GPIO/Bus の不在**: WASI (CLI/Cloud) には GPIO や I2C/SPI の標準インターフェースがない。これらは専用 WIT リソース型を設けず、URI Resolver + HALバッファプール + IPCコマンドIDの汎用機構上で「Fireball 独自プロポーザル」として実現する。
2. **リアルタイム性**: WASI 0.3p のポーリングモデルは非同期イベントの集約に利用できるが、極めて高速なリアルタイム応答が必要な場合、`fireball_call` (Trap) を併用する方が効率的である可能性がある。
3. **リソース管理のオーバーヘッド**: 専用 WIT リソース型（ハンドル管理）を廃したことで、単純な `u32` ID渡しとIPCコマンドIDを使う構成となり、ホスト側の管理状態を抑える。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {WIT_Interface_Spec} {GLOBAL_InterruptWakeup} {TaskPollInterruptEvent} -->

| 主張 / 検証対象 | Lean 4 / モデル検査範囲 | テストで確認 |
| :--- | :--- | :--- |
| URI 解決一意性・クロック経路・専用枠 | [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean): `resolve_iff`, `driver_for_lookup`, `dedicated`, `direct_binding`, `WasiClock.wired`, `output`, `same_sample` | `TEST-WIT-15`, `TEST-WIT-23`, `hal_dispatch_test_spec.md` |
| 解放・close 後のハンドル操作拒否 | [HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean): `after_close`, `unavailable`（閉じた仮想 FD 拒否の抽象モデル） | `poll-drop` / `stream-close` / `unmap-buffer` 後の拒否は `TEST-WIT-23` と `hal_dispatch_test_spec.md`（`hal_stdio.ts` 世代番号管理）で確認 |
| 割り込み境界分離・COOS 経由配送・WASI ポーリング非干渉 | [`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py): `isr_does_not_update_task_state_directly`, `interrupt_event_reaches_scheduler_boundary`, `delivery_loss_recorded`, `held_guest_allows_waiter` | `TEST-WIT-12`, `TEST-HAL-03`, `TEST-HAL-27` |
| `proc_exit` 非復帰性・リカバリー戦略・Core Wasm 写像・stdout/stderr 分離 | [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean): `proc_exit_never_returns_to_guest` | `TEST-WIT-01..05`, `TEST-WIT-10..14`, `TEST-WIT-20..22` |

### 7.2 検証方針と境界
URI 解決、pollable・バッファ世代境界、リカバリー戦略、raw 5 import ABI、および vIRQ 配送境界は、上記の形式モデル、[`interface_wit_test_spec.md`](docs/qa/tier3_platform/interface_wit_test_spec.md)、および [`hal_dispatch_test_spec.md`](docs/qa/tier2_runtime/hal_dispatch_test_spec.md) の連携で検証する。無効な配送要求のドロップは正当な拒否として扱い、非協調タスクの公平性や実時間の配送期限は前提にしない。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[interface_wit_test_spec.md](docs/qa/tier3_platform/interface_wit_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
WIT 契約自体は非同期実装詳細・実機 HAL 周辺回路を規定しないため、物理ターゲット（ARMv8-M / STM32C562）の割り込み実時間特性および周辺ドライバ統合はターゲット実装テストで確認する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
