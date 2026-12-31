# システムコンフィグ コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     test: docs/qa/tier1_core/system_config_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_ConfigurableSystem} {META_Static_Resolution} {GLOBAL_IndependentHeap} {GLOBAL_StrictMemoryLimit} {ConsolidatedHeap} {GLOBAL_StaticScalability} {RoleBasedAccessControl} {vMMIO_Isolation} {META_RestrictedPhysicalAccess} -->
Fireballハイパーバイザは、リソース制約の厳しい組み込み環境で動作するため、メモリサイズや最大リソース数をコンパイル時に固定する設計を採用する。設定はヘッダファイル形式のコンフィグファイル（`inc/fireball_config.hxx`）内のマクロ定義および `constexpr` 定数によって行われ、構成値の計算をビルド時に完了する。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_Static_Resolution} -->
本コンポーネントは **Tier 1 (主要システムコンポーネント: Primary Component)** に属する。
システム全体の静的構成方針、メモリパーティション配分、および各サブシステムの設定定数を統括・提供する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {Resource_Estimation_Model} -->
コンフィグ項目は、実行時のオーバーヘッドを排除するため、主にプリプロセッサマクロおよび C++ `constexpr` 定数として定義される。設計段階でリソース使用量を概算し、制約適合性を検証するためのモデルを提供する。

#### 固定構成の導出と受入条件
<!-- traceability: {META_Static_Resolution} {GLOBAL_StaticScalability} {GLOBAL_IndependentHeap} {RoleBasedAccessControl} {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} -->

構成入力は対象の搭載一覧と容量上限である。各コンポーネントの正本が定める制約を適用し、次の対応と必要数を同じ構成から生成する。生成表は読み取り専用とし、実行状態の配列だけを変更可能にする。

| 構成入力 | 導出する対応と検査 | 実行時に確定するもの |
| --- | --- | --- |
| 基盤タスク、デバッガの有無、サービス行、動的タスクの必要数 | TCB の予約先と動的割当範囲を導出する。合計が `FB_CONF_MAX_TASKS` を超える構成は初期化前に拒否する | 予約先の実行実体、動的枠の使用状況 |
| VM スロットと領域サイズ列 | 専用ヒープ、ランタイムアリーナの区間と総量。別プールごとに整列・範囲・非重複を検査 | 実行実体との結合、貸与、使用位置 |
| サービス・サブシステムの URI、宛先ロール、依存先、サービスの生成方法と障害回復ポリシー | [system_service.md](docs/components/tier1_interface/system_service.md) §3.1 の生成条件を検査。URI 索引、依存順、送信許可関係と宛先別チャネル。重複 URI、依存先欠落・循環、経路衝突を拒否 | 初期化、稼働公開、待機、再起動 |
| プラットフォームが選んだデバイスと割込み源 | デバイスと担当サービスの対応、バッファ実体の区間、割込み源の配送候補。未結線と予約番号の競合を拒否 | I/O 占有、写像、ハンドラの有効化 |
| 組込みホスト関数と固定モジュール | 名前・型の索引。固定した組合せでは import の解決先も検査 | ロード対象の同一性、差し替え時の再解決 |

TCB は上限を $C$、デバッガを含む基盤タスク数を $B$、サービス数を $S$ とする。0 始まりの基盤索引 $i$ に ID $C-i$、起動順のサービス索引 $j$ に ID $C-B-j$ を割り当てる。動的タスクの同時必要数 $R$ は $B+S+R \le C$ を満たすこと。実行時には残る ID 1 から $C-B-S$ までを割り当て、空きがなければ生成を拒否する。再起動待ちと稼働実体が同じ予約を交代で使用するため、サービス別の待機枠は加算しない。RAM には未使用分を含む $C$ 個の TCB を計上する。

組込み IPC 有効時は公開する実装済み HAL ドライバ数を $D$、デバッガの有無を $G$（0 または 1）として $B=D+1+G$。ドライバ順に先頭 $D$ 枠を割り当て、続く 1 枠を vSoC 制御に使う。無効時は $B=G$。TS の標準入出力構成では有効時に $D=4$ となり、16 枠なら $G+S+R≤11$ を要する。

各プールの必要量は整列余白を含む区間長の総和とする。アドレス加算・件数・配列サイズの表現範囲を検査してから対象の整数型へ変換する。外部予約や他用途の領域を含めて上限超過なら構成を拒否する。内数の SHM はカーネル予算に一度だけ計上する。定数表は ROM、待機や貸与などの可変状態は RAM に計上し、物理バック領域を持たない仮想予約を RAM に加算しない。

#### 評価プロファイルの選択

<!-- traceability: {META_ConfigurableSystem} {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {GLOBAL_StaticScalability} -->
[requirement_list.md](docs/requires/requirement_list.md) §4 の最小構成と想定構成に、それぞれ Minimal と Standard を対応付ける。PC Max はホスト上の大規模構成を検討するための設計値である。評価対象の選択によって最小構成の合格条件は変わらない。

| 項目 | Minimal | Standard | PC Max |
| --- | ---: | ---: | ---: |
| TS 構成ファイル | [minimal.json](experiments/tssim/config/minimal.json) | [standard.json](experiments/tssim/config/standard.json) | [pc_max.json](experiments/tssim/config/pc_max.json) |
| 構成名 | `embedded-minimal` | `embedded-standard` | `pc-max` |
| コア静的上限 | 21 KiB | 独立上限なし | 独立上限なし |
| 物理 RAM / ROM 上限 | 32 / 96 KiB | 64 / 128 KiB | ホスト依存 |
| Native・割込みスタックの仮予約 | 8 KiB | 8 KiB | 未確定 |
| Runtime アリーナ | 4 KiB | 8 KiB | 16 MiB |
| JIT 共通コード + 3 面 | 1 + 3 × 1 KiB | 2 + 3 × 2 KiB | 16 + 3 × 1,360 KiB |
| JIT キャッシュ総量 | 4 KiB | 8 KiB | 4 MiB |
| 面あたりの記述枠 / 被チェイン上限 | 4 / 8 | 24 / 32 | 4,096 / 32 |
| 最大値数 / オペランド領域の語数 / 最大入れ子深さ | 64 / 128 / 32 | 64 / 128 / 32 | 2,048 / 4,096 / 256 |
| 生成操作数 / 共用出力上限 | 32 / 512 B | 64 / 1,536 B | 1,024 / 64 KiB |

1. プロファイルは初期値と適用予算を選ぶ。3 構成とも単一ゲスト、JIT 有効、昇格閾値 2、後方辺閾値 64 を初期値とする。PC Max はホスト用の大きな入力上限を持ち、最大値の全資源を同時に消費できることまでは保証しない。
2. モードと上書き値を反映した構成に共通の容量検査を適用する。JIT 有効時は共通コード、各面容量、面あたりの記述枠、生成操作数、出力容量を正とする。総量は共通コードと 3 面の合計に一致し、4 KiB と設定ページサイズの両方で割り切れること。内部区画にはこの倍数制約を課さない。常駐枠数 S と閾値 T から参照状態数 S + T + 2、出口別の逆引きキー数 2S を求める。計算途中の桁あふれを許さない。
3. 実行時に必要な表現幅とディスパッチャ容量をバックエンドで照合する。TS の [config.ts](experiments/tssim/src/tier1_core/config.ts) では `loadProfileConfig` が共通検査、`loadSystemConfig` と `createSystem` が実行可否まで検査する。3 構成とも TS の JIT で実行できる。Interpreter 単独での起動には JIT 寸法を要求しない。
4. JIT の可変幅フィールドは必要な状態数 n に対し、構成時に最小の幅 `w(n)` を選ぶ。1〜256 は 1 B、257〜65,536 は 2 B、それ以外は構成拒否とする。最大値 m を含む件数は 0 も表現するので n = m + 1 とする。各フィールドの幅は独立に選ぶ。実行中の幅判定は不要。

最小構成の非 JIT ランタイム単体は [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §6.1 の設計目標で評価する。上表の物理 ROM 上限はゲストを含むシステム全体に適用する。

既定の [default.json](experiments/tssim/config/default.json) は従来の非 JIT 起動と静的 21 KiB・物理 32 KiB の検査を維持し、スタックを別途入力する。[core_spec.json](experiments/tssim/config/core_spec.json) は引き続き Core Spec 試験専用である。これらのファイルを新しいプロファイルに読み替えない。

### 3.2 内部ブロック図
<!-- traceability: {Resource_Estimation_Model} -->
```mermaid
graph TD
    Config[fireball_config.hxx] --> Memory[Memory Management]
    Config --> IPCR[IPC Router]
    Config --> HAL[HAL]
    Config --> vSoC[vSoC / vMMIO]
    Config --> Log[Logging / Debugger]
    Config --> Task[Task ID / Reserved Values]
    Config --> Recovery[Recovery Strategy]
```

### 3.3 コンフィグマクロ一覧・定義

#### 3.3.1 メモリ管理
<!-- traceability: {GLOBAL_IndependentHeap} {GLOBAL_StrictMemoryLimit} {ConsolidatedHeap} {GLOBAL_StaticScalability} {IPC_ZeroCopy} -->
本表は製品のネイティブ構成項目を定義する。要求で定まる制約は [`requirement_list.md`](docs/requires/requirement_list.md) を正本とし、対象構成で値が確定していない項目はTBDとする。シミュレータの初期値やメモリ集計を製品の既定値として扱わない。

| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_TASK_HEAP_SIZES` | ゲストVMスロットごとに個別設定する固定パーティションサイズの定数配列（要素数 `FB_CONF_MAX_GUEST_VMS`）。WASMリニアメモリのページ数とは別の設定である | 対象構成で定義 | |
| `FB_CONF_RUNTIME_HEAP_SIZE` | ホスト（WASMランタイム）実行専用の独立静的プールサイズ | 対象構成で定義 | |
| `FB_CONF_KERNEL_HEAP_SIZE` | COOSカーネル（スケジューラ、CSP、TCB、共有メモリ）用静的プールサイズ | 対象構成で定義 | |
| `FB_CONF_SUBSYS_HEAP_SIZE` | IPCルータ・HAL・ログバッファ用静的プールサイズ | 対象構成で定義 | |
| `FB_CONF_INTERP_OPSTACK_SIZE` | オペランドスタックの総容量。最低 `2 × FB_CONF_MAX_VALUE_STACK` 語を確保する | `8 × FB_CONF_MAX_VALUE_STACK` bytes (`512`) | |
| `FB_CONF_INTERP_LOCALSTACK_SIZE` | ローカル値領域の総容量 | `512` bytes (`128` word × `4` bytes) | |
| `FB_CONF_RUNTIME_BUMP_ARENA_BYTES` | 参照検証環境のランタイム所有バンプアリーナ容量。ターゲットRAM予算には算入しない | `131072` (ターゲット対象外) | |
| `FB_CONF_MAX_GUEST_VMS` | 同時にロード可能なゲストVMの最大数 | `1` | |
| `FB_CONF_SHM_SIZE` | ゼロコピーIPCで使用する静的共有メモリの総バイト数（カーネル用プールの内数） | 対象構成で定義 | |
| `FB_CONF_MAX_SHM_BLOCKS` | 同時に確保できる SHM ブロック数。移譲中・回収待ちも含む | 参照構成 4 | |
| `FB_CONF_MAX_SHM_PAGES` | FC=14 の仮想予約ページ数。連続予約の十分条件を §3.3.4 で検査する | 参照構成 32 | |
| `FB_CONF_MEMORY_POOL_SIZE` | 管理対象の静的メモリプール総量 | 要求と対象構成で定義 | |

`FB_CONF_TASK_HEAP_SIZES` の要素数は `FB_CONF_MAX_GUEST_VMS` と一致させる。各スロットの基点は、プール先頭に先行スロットの配置幅の累積和を加えた値とする。配置幅は使用可能サイズに必要な整列余白を加えた値であり、余白を貸し出さない。対象構成はプール基点・整列条件と物理上限を与える。

両スタック容量は正の 4 バイト単位で、個別に符号なし 32 ビットのバイト数に収める。TS の `operandStackWords` と `localStackWords` は各 1〜`0x3fff_ffff` 語とし、バイト換算前に検査する。`FB_CONF_MAX_VALUE_STACK` は正の整数とし、オペランド容量の半分の語数以下とする。全値が 2 語でも収まる。物理 RAM 予算は別途検査する。[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の `stack_bytes_iff` と `operand_capacity` が換算と必要容量を示す。

製品では幅を狭める前に構成定数を検査する。TS は JSON 読込時と直接指定の反映後に同じ [config.ts](experiments/tssim/src/tier1_core/config.ts) の構成検証を通し、両スタックと §3.3.4 の後方辺しきい値が範囲外なら資源確保前に拒否する（TEST-CFG-18）。

##### Minimal 構成

<!-- traceability: {GLOBAL_StrictMemoryLimit} {Resource_Estimation_Model} {META_ConfigurableSystem} -->
単一ゲスト用の [minimal.json](experiments/tssim/config/minimal.json) は `embedded-minimal` として明示的に選択する。既定構成と Core Spec 試験構成は維持する。TS では `createSystem({ configPath: MINIMAL_CONFIG_PATH })` で JIT を有効にした状態で起動する。`mode` に `interpreter` を指定すると JIT の予約を除外する。両モードでコアの静的予約上限 21 KiB、物理 RAM 上限 32 KiB を検査し、Native・割込みスタックの 8 KiB を物理 RAM の既知分に含める。未確定の ABI 寸法が残る場合は適合未判定とする。

VM 専用ヒープと SHM は各 1 KiB を予約する。Runtime・Loader の共用アリーナは 4 KiB。既存の占有量と整列を含む追加要求量の和が容量以内の場合だけロードできる。ターゲットの物理配分と TS の見積もりは [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5.1 に従う。

##### 対象ターゲット物理構成（STM32C562 / NUCLEO-C562RE・Renode）

本項目は [`requirement_list.md`](docs/requires/requirement_list.md) が定める最小構成予算（RAM 32KB / ROM 96KB）の達成を前提としつつ、先行実装・検証ターゲットである **STM32C562 (`NUCLEO-C562RE`)** および **Renode** 仮想ボード向けの物理前提を定める。

| 項目 | 仕様・前提 | 備考 |
| :--- | :--- | :--- |
| CPU / 動作周波数 | Arm Cortex-M33（DSP 拡張・単精度 FPU `FPv5-SP-D16`）、最大 144 MHz | SYSCLK 144 MHz 前提、8 KB ICACHE 有効 |
| 物理メモリ容量 | Flash 512 KB（Dual-Bank ECC）、内蔵 SRAM 128 KB | 最小評価予算（RAM 32KB / ROM 96KB）の枠内で設計する |
| メモリ保護・隔離 | Arm MPU（最大 8 領域）＋特権/非特権モード分離 | **TrustZone（GTZC）非搭載**のため、MPU 境界で領域隔離を行う |
| シミュレーション / 診断出力 | Renode（`nucleo_c562re`）および `USART2`（STLINK-V3EC VCP） | 物理リンカ配置とアドレス定数はビルド構成で確定する |
| 拡張実行（JIT）配置 | 非 JIT コア確立後の拡張対象 | 3 面コードキャッシュや ARMv8-M 向け配置は未確定（JIT 拡張時に確定） |

#### 3.3.2 IPCルータ
<!-- traceability: {META_ConfigurableSystem} {IPC_ZeroCopy} {RoleBasedAccessControl} {WIT_Common_Types} -->
| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_IPC_MAX_SERVICES` | 静的な IPC 宛先数の上限 | `16` | |
| `FB_CONF_MAX_CONSECUTIVE_HANDOFFS` | スケジューラ復帰なしでの最大連続CSPハンドオフ回数 | `4` | [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) の連続ハンドオフ上限 |

ロールの型と列挙値は [`ipc_router_contract.wit`](docs/components/tier1_interface/wit/ipc_router_contract.wit) の `types.role` を正本とする。ロール間の通信許可は [`ipc_router.md`](docs/components/tier1_interface/ipc_router.md)（名前解決パイプラインとアクセス制御フロー）の許可マトリクスを正本とする。

本コンポーネントは許可マトリクスをビルド時構成 `FB_CONF_ROUTER_ROLE_MATRIX` へ反映する。ロールの意味と許可セルを本書で再定義しない。

IPC で公開する各宛先インスタンスに一つの論理チャネルを割り当てる。必要数は公開する宛先の数に等しい。同じ種別でも異なる宛先には別番号を割り当てる。送信許可表から宛先ごとに送信可能なロールを求め、空なら構成を拒否する。許可関係の件数はチャネル数に加算しない。論理番号を予約と他用途を除いた物理番号へ単射で対応付け、利用可能数の不足、重複、配列範囲外を拒否する。

組込み、ゲスト受信、ホスト指定の宛先（試験用を含む）を合わせて `FB_CONF_IPC_MAX_SERVICES` 以下とする。指定番号を先に確保し、残りから自動配置する。URI の重複と管理対象の宛先ロールの不一致を起動前に拒否する。構成を確定した後の公開・停止・再起動は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §3 の対応表を変更しない。

TS の [config.ts](experiments/tssim/src/tier1_core/config.ts) は `reservedChannels`（既定は空）とゲスト受信側の指定番号を除いて組込み宛先を配置する。[create_system.ts](experiments/tssim/src/composition/create_system.ts) は従来どおり 32 チャネル以上で組込み IPC を有効にする。制御は 15、標準出力・標準入力・単調時計・実時間時計は順に 16〜19 を優先する。競合した宛先だけを 20 から循環して空き番号へ移す。[hal_stdio.ts](experiments/tssim/src/tier3_platform/hal_stdio.ts) は同じドライバ順で経路と受信タスクを結線する。

#### 3.3.3 HAL
<!-- traceability: {META_ConfigurableSystem} -->
| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_HAL_MAX_DEVICES` | デバイスハンドルの最大登録件数。TS の `maxHalInterfaces` | `8` | 1〜255、構成に含まれる全デバイスを収容する |
| `FB_CONF_HAL_MAX_POLLABLES` | 同時購読数。TS の `maxHalPollables` | `8` | 1〜65535、静的予算内 |
| `FB_CONF_HAL_BUFFER_SIZE` | 固定スロットのサイズ（1〜4096 バイト） | `256` | |
| `FB_CONF_HAL_MAX_BUFFERS` | デバイス通信用バッファの最大数 | `4` | |

#### 3.3.4 vSoC / vMMIO（および任意の JIT 拡張定数）
<!-- traceability: {GLOBAL_StrictMemoryLimit} {vMMIO_Isolation} {META_ConfigurableSystem} {META_RestrictedPhysicalAccess} {META_FlatMapIndexed} {GLOBAL_StaticScalability} -->
非 JIT コア構成では vSoC / vMMIO および `FB_CONF_INTERPRETER_YIELD_THRESHOLD` のみを使用し、`FB_CONF_JIT_*` は Tier 3 JIT プラグインを結線する拡張構成でのみ参照する。参照実装は実行モードを反映してから構成を検査する。非 JIT では JIT 固有値の省略を許し、検査と予約を行わない。JIT 有効時は全項目を要求する。予算を設定した構成では [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5 に従い、コア静的予約または物理 RAM の既知分が上限を超えれば構成を拒否する。構成の受理だけでは実機への適合は確定しない。

| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_WASM_PAGE_SIZE` | WASM標準論理ページサイズ | `65536` | |
| `FB_CONF_MAX_WASM_PAGES` | 初期WASMリニアメモリに許可する最大ページ数 | 対象構成で定義 | |
| `FB_CONF_JIT_CACHE_PAGE_SIZE` | JITコード領域のページ単位（JIT拡張時のみ。物理ページ境界は対象構成で確定） | `4096` | |
| `FB_CONF_JIT_COMMON_CODE_SIZE` | 相対ジャンプ等の非エビクション共通コード領域（JIT拡張時のみ） | `2048` | |
| `FB_CONF_JIT_BANK_SIZE` | 各エビクション対象バンクのサイズ（JIT拡張時のみ） | `2048` | |
| `FB_CONF_JIT_CACHE_SIZE` | 連続JIT領域（JIT拡張時のみ） | `8192` | |
| `FB_CONF_JIT_NUM_BUFFERS` | JITキャッシュバッファ面数（JIT拡張時のみ） | `3` | `jit_runtime.md` |
| `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` | JITキャッシュ1面の常駐trace記述枠数（JIT拡張時のみ） | `24` | |
| `FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY` | 全JITキャッシュ面の常駐trace記述枠数（JIT拡張時のみ） | `FB_CONF_JIT_NUM_BUFFERS × FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` (`72`) | |
| `FB_CONF_JIT_MAX_INBOUND_CHAINS_PER_BANK` | 1 面の被チェイン上限（通常・分岐出口の合計、0〜65,535、0 は連結無効、JIT拡張時のみ） | `32` | `jit_runtime.md` |
| `FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS` | 1 trace の生成操作数の上限（JIT 拡張時のみ）。生成形式ごとの操作件数上界の総和に適用する | `64` | |
| `FB_CONF_JIT_MAX_BODY_BYTES` | trace bodyと末尾定数poolを合わせた最大出力バイト数（JIT拡張時のみ） | `1536` | |
| `FB_CONF_JIT_TRACE_HEADER_BYTES` | trace blobの固定headerサイズ（JIT拡張時のみ。ARMv8-Mの物理サイズはTBD） | TBD（対象構成で定義） | |
| `FB_CONF_JIT_RUNTIME_API_MAX_IMMEDIATES` | 1 Runtime API recordが保持する最大即値数（JIT拡張時のみ） | `3` | |
| `FB_CONF_JIT_HOT_THRESHOLD` | 適格な基本ブロックの昇格に必要な累積進入回数 T（正整数）。§3.1 の参照状態数に含める。TS の `jitHotThreshold` に対応 | `2` | `jit_abi.md` |
| `FB_CONF_INTERPRETER_YIELD_THRESHOLD` | 協調 yield までに取る LOOP 後方辺の回数。整数 1〜`0xffff_ffff` に限る。C++ Interpreter単独とHybrid JITに適用する。144 MHz STM32C562（Cortex-M33）で約300 µs（約43,200サイクル / 約675サイクル/後方分岐）を狙う初期値であり、Renode・実機ワークロードで校正する | `64` | |

| `FB_CONF_GUEST_RAM_BASE` | ゲストRAMの開始アドレス（64KB境界配置） | `0x00000000` | |
| `FB_CONF_GUEST_RAM_SIZE` | vMMIO Stage 1アドレス窓の境界判定サイズ。WASMリニアメモリのページ数とは別の設定である | 対象構成で定義 | |
| `FB_CONF_VMMIO_BASE` | vMMIO領域の開始アドレス (Bit 31 == 1) | `0x80000000` | |
| `FB_CONF_VSOC_PASSTHROUGH_BASE` | ゲスト仮想PASSTHROUGH領域（FC=15）の開始アドレス。実デバイスへの物理対応付けは対象プラットフォームで設定する | 対象構成で定義 | |
| `FB_CONF_VMMIO_MAX_PTES` | 1 ランタイムの FC=13,14,15 共通 FlatMap 容量 | 導出値 | 下記のページ数の和 |
| `FB_CONF_VMMIO_TLB_ENTRIES` | 1 ランタイムのダイレクトマップ型 TLB 容量 | 導出値 | `bit_ceil(FB_CONF_VMMIO_MAX_PTES)` |
| `FB_CONF_VMMIO_ALLOWED_ADDRS` | ゲストからのアクセスを許可する物理アドレス範囲 | `constexpr`構造体配列 | |
| `FB_CONF_VIRQ_CATEGORY_COUNT` | vIRQの固定分類ノード数（DEVICE/SYSTEM/RUNTIME/FAULT） | `4` | |
| `FB_CONF_VIRQ_MAX_NODES` | vIRQ静的ノード数（root + `FB_CONF_VIRQ_CATEGORY_COUNT` 分類 + デバイスノード） | `1 + FB_CONF_VIRQ_CATEGORY_COUNT + FB_CONF_HAL_MAX_DEVICES` | |
| `FB_CONF_VIRQ_MAX_SOURCES` | vIRQ静的原因源数（SYSTEM/RUNTIME/FAULT + デバイス源） | `3 + FB_CONF_HAL_MAX_DEVICES` | |

実行経路の検査用カウンタと測定区間のリセットはQAの診断ハーネスが所有する。製品Runtimeは検査用API、累積カウンタ、集計分岐を保持しない。JITホットスポット観測はコンパイル候補を決定する製品機構として扱い、診断ハーネスとは独立して構成する。

JITの有効・無効も個別のビルド定義では切り替えない。Interpreter専用構成とJIT構成はRuntimeComposerがそれぞれの型で合成する。

vMMIO Stage 1アドレス窓へのアクセスは、有効サイズとの比較で保護する（`FastAddressCheck`）。境界外アドレスはトラップし、マスクで折り返して実行を継続しない。この判定は窓サイズが2の冪であることを要求しない。WASMリニアメモリは独立したページ数契約に従う。

##### JIT 拡張の配置条件

<!-- traceability: {META_ConfigurableSystem} {GLOBAL_StrictMemoryLimit} {Resource_Estimation_Model} -->
キャッシュの区画と容量は §3.1 の構成から決める。全枠共通の配置上界にはヘッダ等も含め、従来どおり 1 面の容量と照合する。

##### 物理 SHM のオフセット管理領域
<!-- traceability: {GLOBAL_StrictMemoryLimit} {DynamicMmap} -->

SHM の実データ容量 B とブロック上限 K から同時個数の上限 k = min(K, B) を求める。隣接する空き区間を結合すると、予約済み k 個に対して空きは最大 k + 1 個であり、管理ノードは 2k + 1 個で足りる。回収待ちと移譲中は予約済みに含める。管理領域は B と別にシステムごとに 1 回計上し、k = 0 なら用意しない。

TS 参照構成では下記の仮想ページ上限から k ≤ 32 となる。ノード番号は 8 ビットで表し、255 を未使用値にする。上位ビットマップと空きノード数に計 8 B、下位ビットマップに 32 B、区分ごとの先頭番号に 256 B を使う。各ノードにはオフセットと長さを各 4 B、区分内と物理配置上の前後番号、使用状態、空き番号スタックの要素を各 1 B 計上する。さらに同時確保分のノード番号を各 1 B 計上し、合計を 4 B 境界に切り上げる。既定の k = 4 では 9 ノード、計 428 B となる。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `offset_budget` でこの配分と番号幅を確認する。

##### Stage 3 の容量導出
<!-- traceability: {GLOBAL_StrictMemoryLimit} {DynamicMmap} {HAL_Interface} {PhysicalPassthrough} -->

物理 SHM 予算を B バイト、最大ブロック数を K、仮想ページ幅を S = 4096 バイトとする。各ブロックは正のサイズを持つので同時個数は `k = min(K, B)` 以下である。構成時に次の上界を求める。

- HAL は同時貸与が 1 件で実サイズが S 以下のため 1 ページ。
- SHM は k が 0 なら U = 0、それ以外は `U = k + floor((B − k) / S)` ページ。n 個のサイズを bᵢ とすると `S × Σ ceil(bᵢ / S) ≤ Σ bᵢ + (S − 1) × n ≤ B + (S − 1) × k`。整列余白があってもこの上界は成立する。
- Passthrough は静的に登録する互いに重ならない領域のページ数の総和を P とする。専用領域の未貸与時も貸与可能な全ページを容量に含める。TS の構成では `vsocPassthroughBase` が 0 なら 0 ページ、指定時は整列した 1 ページを使う。

`FB_CONF_VMMIO_MAX_PTES = 1 + U + P` とする。構成ファイルからの直接指定は認めない。VPN キーと PTE の組は 8 バイトで、上限件数分を各ランタイムに計上する。

PTE 上限を N とする。HAL の 1 枠があるため N ≥ 1 となる。TLB 件数 T は N 以上で最小の 2 の冪とし、構成時に確定する。N = 1 なら T = 1、それ以外では T = 2^(⌊log₂(N − 1)⌋ + 1) となる。TS では設定フィールド `vmmioTlbEntries` の直接指定を値にかかわらず拒否する。実際に写像した件数や仮想ページの隙間によって容量は変化しない。

参照構成の B = 1024、K = 4、P = 1 では N = 6、T = 8。[resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §2 の 32 ビット配置で PTE 48 B、TLB 96 B、合計 144 B となる。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `tlb_minimal`、`tlb_capacity`、`translation_bound` が最小性、N ≤ T < 2N と 20N ≤ 8N + 12T < 32N を示す。

仮想予約の断片化は別に扱う。k が正なら `FB_CONF_MAX_SHM_PAGES ≥ U + (k − 1) × (ceil(B / S) − 1)` を十分条件とする。新規要求が q ページなら既存の連続ブロックは最大 k − 1 個で空き区間は最大 k 個。どこにも入らないとすれば各空き区間は q − 1 ページ以下だが、上式なら既存割当てを除いても `k × (q − 1) + 1` ページ以上が空く。未写像の空きには PTE を割り当てない。k = 0 なら SHM の連続予約は不要である。参照実装のビットマップは 1〜32 ページを扱う。必要な連続予約容量、メモリ参照 ID、ブロック内ページ番号が表現できない構成は起動前に拒否する。

[Capacity.lean](experiments/lean4/Fireball/Tier2/Memory/Capacity.lean) の `AddressSpace.Stage3.Capacity.shm_bound`、`table_fits`、`contiguous` がページ数と連続空きの存在を示す。空き区間は予約済みブロックと合わせて仮想領域を分割することを前提とする。[MappingCapacity.lean](experiments/lean4/Fireball/Tier2/Memory/MappingCapacity.lean) の `preserved` と `table_after_step` は、同じ構成の下で SHM の写像・解除とデバイスの貸与・返却が容量上限を保つことを示す。`map_ready` は物理容量と枠数に収まる正の新規要求について、連続空きの存在と [Commit.lean](experiments/lean4/Fireball/Foundation/Commit.lean) の `Pages.ready` を導く。既存アドレスへの復元は対象位置の空きも必要であり、任意位置への新規予約の証明とは区別する。

#### 3.3.5 ロギング・デバッガ
<!-- traceability: {BufferedLogging} {Debug_Integrated} {Resource_Estimation_Model} -->
TS は構成時に `enableDebugger`（実行制御）、`enableObservability`（イベントリング）、`enableProfiler`（関数入退出の診断ログ）を個別に選ぶ。既定と Minimal ではすべて無効とする。デバッガと JIT の同時選択は引き続き拒否する。リング無効でもプロファイラを単独で使用できる。両方を無効にした場合は呼出し相関 ID 配列を確保せず、イベント用の時計を読まない。通常ログとタスク実行区間の診断は独立に維持する。構成別の加算は [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §4・§6 に従う。

| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_LOG_BUFFER_SIZE` | ログメッセージ保持用のバッファサイズ (Bytes) | `512` | |
| `FB_CONF_LOG_DICT_MAX_ENTRIES` | ROM上に保持する固定ログ辞書エントリの最大数 | `128` | `{DictionaryBasedIPC}` |
| `FB_CONF_LOG_MAX_ARGUMENTS` | ログ1レコードが保持する最大の`u32`引数数 | `4` | |
| `FB_CONF_LOG_MAX_RECORD_SIZE` | ログ送信作業領域および1レコードの最大バイト数。headerと最大引数列から導出する | `4 + 4 × FB_CONF_LOG_MAX_ARGUMENTS` (`20`) | |
| `FB_CONF_DEBUG_MAX_BREAKPOINTS` | 最大ブレークポイント数 | `8` | `{META_ConfigurableSystem}` |
| `FB_CONF_DEBUG_MAX_ASSERTIONS` | デバッガが保持するassertion記録の最大数 | `64` | |
| `FB_CONF_DEBUG_PACKET_SIZE` | RSPパケットバッファサイズ | `256` | |

#### 3.3.6 タスクID型・予約値と識別子の管理
<!-- traceability: {GLOBAL_StaticScalability} -->
| マクロ名 | 説明 | 値 | 備考 |
| :--- | :--- | :--- | :--- |
| `FB_TASK_ID_T` | タスクIDの基底型 | `uint8_t` | 有効値域 `1`〜`FB_CONF_MAX_TASKS` |
| `FB_TASK_ID_INVALID` | 未割り当て・無効を示す予約値 | `0` | 初期値。「誰も所有していない」を表す |
| `FB_TASK_ID_FLIGHT` | 所有権移譲中を示す予約値 (FLIGHT_SENTINEL) | `0xFF` | IPCルータ移譲中にセット |
| `FB_CONF_MAX_TASKS` | 同時実行可能な最大タスク数 | `16` | `≤ 254`（`FB_TASK_ID_FLIGHT` との衝突防止） |

##### 識別子の管理範囲
<!-- traceability: {ResourceLifecycle} {UnifiedAccessModel} {GLOBAL_StaticScalability} {GLOBAL_StrictMemoryLimit} {META_ConfigurableSystem} -->

タスク ID、デバイスハンドル、購読枠、貸与 ID の使用状況は、それぞれ独立に管理する。同じ数値を異なる種類に使える。製品では各型別名の表現範囲と予約値を `static_assert` で構成上限と照合する。TS では構成検証時に整数性と範囲を検査する。WIT の表現幅から管理件数を導出しない。

[id_bitmap.ts](experiments/tssim/src/tier1_core/id_bitmap.ts) は上限 N ごとに `4 × ceil(N / 32)` B を使う。番号 i をビット位置 i − 1 に対応付け、0 と末尾の余剰ビットを発行対象から除外する。指定番号の予約と空きの自動割当ては同じ使用状況を参照する。競合時と枯渇時には既存の予約を変えない。範囲外の指定や未使用番号の返却は内部契約違反とする。

- タスクは `FB_CONF_MAX_TASKS` の上位側に固定枠を予約する。動的タスクはこの範囲を取得できない。動的 ID はタスクの終了処理で資源を回収してから返却する。
- デバイスは `DeviceHandle`（`uint16_t`）で識別し、§3.3.3 の最大登録件数までを使う。TS の標準入出力構成では入出力と時計の 4 件が必要になる。未実装の表示用項目は 0 とし、予約に含めない。
- 購読枠は `PollableId`（`uint16_t`）で識別する。TS の `PollableHandle`（`uint32_t`）は上位 16 bit に 0 以外の世代、下位 16 bit に購読枠番号を置く。購読数を P とすると、ビットマップに加え、期限の配列に `8 × P` B、世代の配列に 4 B 境界で整列した `2 × P` B を計上する。

##### 貸与 ID の共通プール
<!-- traceability: {ResourceLifecycle} {GLOBAL_StaticScalability} {GLOBAL_StrictMemoryLimit} {META_ConfigurableSystem} -->

システムごとに一つの発行器を配置し、SHM と HAL バッファで共有する。同時に有効な貸与に異なる ID を割り当てる。ID は再利用できる。実行主体・所有ビュー・未完了の取引は各管理側が照合する。

| 型・設定 | 意味 | 既定値 |
| :--- | :--- | :--- |
| `LoanId` | 貸与 ID の型別名。0 は無効 | `uint16_t` |
| `FB_CONF_MAX_LOAN_IDS` | 同時に予約できる貸与 ID の個数 N。TS の設定名は `maxLoanIds` | 64 |

有効な ID は 1〜N とする。§3.3.4 の SHM 同時ブロック数の上限 k に HAL の同時貸与 1 件を加え、`k + 1 ≤ N ≤ 65535` を満たす整数を設定する。IPC で移譲中のブロックは同じ予約に含める。製品では型の表現範囲と必要数を `static_assert` で検査し、TS では構成検証時に不正な値を拒否する。静的メモリ予算の制約も適用する。

[loan_ids.ts](experiments/tssim/src/tier1_core/loan_ids.ts) は直前の発行位置の次から循環順に空きを選ぶ。

発行、返却、付替えはそれぞれ COOS の逐次実行区間で行う。ISR から操作しない。管理側が旧貸与の失効と回収条件の成立を確認してからビットを落とす。受理済み移譲の付替えでは返却と再発行の間に再入や yield を挟まない。空きがなくても直前の ID が候補になる。

貸与 ID の静的予算はビットマップに探索位置 2 B を加えて 4 B 境界に整列し、システム当たり一度だけ計上する。既定構成ではビットマップ 8 B、管理領域全体で 12 B となる。

#### 3.3.7 割り込みイベントFIFO
<!-- traceability: {GLOBAL_InterruptWakeup} -->
| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_INTERRUPT_QUEUE_SIZE` | COOSが所有する原因付き割り込みイベントFIFOの固定エントリ数。ISR producerとCOOS consumerのSPSCロックフリーリングで実装する | `16` | [`requirement_list.md`](docs/requires/requirement_list.md) |

```python
# コンパイル時検証
assert FB_CONF_MAX_TASKS <= 254, "FB_CONF_MAX_TASKS must be <= 254"
```

#### 3.3.8 リカバリー戦略
<!-- traceability: {META_RecoveryStrategy} -->
| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_RETRY_BACKOFF_MS` | `retry` 戦略の再試行間ウェイト（ミリ秒） | `10` | |
| `FB_CONF_RETRY_MAX_ATTEMPTS` | `retry` 戦略で再実行する最大回数 | `3` | |

`retry` を実装するすべてのコンポーネントはこの2値を共有する。個別のコンポーネント文書で異なる待機時間・回数を独自に定義しないこと。

#### 3.3.9 WASMローダー・Interpreter
<!-- traceability: {META_ConfigurableSystem} {Wasm32Only} -->
WASMモジュールの件数上限とInterpreterの固定容量上限を定める。表の値はLoader概念コードの基準値であり、対応する仕様の上限として扱う。`FB_CONF_RUNTIME_BUMP_ARENA_BYTES`は参照検証環境固有の容量であり、ターゲットRAM予算やネイティブ構成値を定めない。

| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_FLOAT_MODE` | 構成全体で固定する。`FB_FLOAT_STRICT`、`FB_FLOAT_FAST`、`FB_FLOAT_DISABLED` は順に JSON の `floatMode` の `strict`、`fast`、`disabled` に対応する。省略時は既定値、未知の値は構成エラー | `FB_FLOAT_STRICT` | [wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) §4.5 |
| `FB_CONF_MAX_MODULES` | Runtime のモジュール登録枠数。プロファイラ有効時は両上限を正整数とし、構成時に `FB_CONF_MAX_MODULES × FB_CONF_MAX_FUNCTIONS ≤ 65536` を検査する | `4` | [default.json](experiments/tssim/config/default.json) の `maxModules` |
| `FB_CONF_MAX_FUNCTIONS` | 1 モジュールの関数番号空間の上限。import 関数数と定義関数数の合計に適用する。設定範囲は 1〜65,535 件とする | `256` | |
| `FB_CONF_MAX_TYPES` | 1 モジュールに定義できる最大型数 | `256` | モジュールヘッダに件数を 16 ビットで記録するため、構成時に 1〜65535 の整数に限定する |
| `FB_CONF_MAX_IMPORTS` | 1モジュールに定義できる最大インポート数 | `32` | |
| `FB_CONF_MAX_GLOBALS` | 1 モジュールの import と定義を合わせた最大グローバル数 | `32` | モジュールヘッダに件数を 16 ビットで記録するため、構成時に 0〜65535 の整数に限定する |
| `FB_CONF_MAX_TABLES` | 1モジュールに定義・インポートできる最大テーブル数 | `16` | |
| `FB_CONF_MAX_MEMORIES` | 1モジュールに定義・インポートできる最大メモリ数 | `4` | |
| `FB_CONF_MAX_ELEMENTS` | 1モジュールに保持できる最大要素セグメント数 | `64` | |
| `FB_CONF_MAX_DATA_SEGMENTS` | 1モジュールに保持できる最大データセグメント数 | `64` | |
| `FB_CONF_MAX_LOCALS` | 1関数に定義できる最大ローカル数（引数を除く） | `256` | |
| `FB_CONF_MAX_FUNCTION_ARGUMENTS` | 1関数で受理する最大引数数 | `64` | |
| `FB_CONF_MAX_VALUE_STACK` | オペランドスタックに同時に積めるWASM値の最大数。i32、f32、i64、f64をそれぞれ1値として数える | `64` | |
| `FB_CONF_MAX_NESTING_DEPTH` | WASM制御構造およびInterpreter呼出しの最大入れ子深さ | `32` | |
| `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE` | 関数本体長に対するInterpreter注釈プールの最大バイト倍率 | `5` | |

引数数と宣言ローカル数の上限はそれぞれ非負整数とし、資源確保前に次の条件を検査する（TEST-CFG-18）。

`2 × (FB_CONF_MAX_LOCALS + FB_CONF_MAX_FUNCTION_ARGUMENTS) ≤ 2^14`

1 値は最大 2 ワードを占める。既定構成では 2 × (256 + 64) = 640 ワードとなる。この条件により、フレーム内の各ワード位置を 14 ビットで表せる。引数と宣言ローカルの上限の和は 8192 個までとする。実際のローカルスタック残容量は関数入口で別に検査する。

#### 3.3.10 スケジューラ
<!-- traceability: {META_ConfigurableSystem} {TaskSliceDurationLog} -->
| マクロ名 | 説明 | デフォルト値 | 導出元 |
| :--- | :--- | :--- | :--- |
| `FB_CONF_TIMER_IDLE_POLL_SLICE_NS` | アイドル待機中に外部イベントを再確認する最大間隔（ns） | `1000000` (1 ms) | |
| `FB_CONF_TASK_SLICE_LOG_THRESHOLD_NS` | タスク実行区間の診断ログを出力する閾値（ns） | `300000` (300 µs) | |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {META_Static_Resolution} -->
本コンポーネントは静的な定義のみを提供し、すべての値はコンパイル時に確定する。

## 5. インターフェース定義

実行時の公開APIは提供しない。構成値はコンパイル時定数として定義し、各コンポーネントの利用契約は本書の静的モデルと対応するコンポーネント仕様に従う。

## 6. 制約達成の方策

### 6.1 性能・メモリ制約と方策
<!-- traceability: {META_Static_Resolution} {META_ConfigurableSystem} {GLOBAL_StaticScalability} -->
- **方策**: すべてのパラメータをコンパイル時定数（`constexpr` / マクロ）とし、実行時の探索・計算コストおよび動的ヒープ（malloc/new）消費を完全排除する。

### 6.2 安全性制約と方策
<!-- traceability: {META_ConfigurableSystem} -->
- **方策**: システム構成定数はすべて `constexpr` / `const` として ROM / Flash（`.rodata`）に静的配置され、実行時の不正な書き換えから保護される。

## 7. 形式検証・テスト仕様との対応

本コンポーネントは静的設定の正本であり、実行時アルゴリズムを持たない。
独立コンセプト層は、検証因子・成果物マトリクスの責務判定に従って対象外とする。
[IdBitmap.lean](experiments/lean4/Fireball/Foundation/IdBitmap.lean) は構成容量を引数に、番号の範囲とビット位置、必要語数、探索の網羅性、他の予約の保存、指定番号の重複拒否、タスクの固定枠と動的枠の分離を示す。[HalIds.lean](experiments/lean4/Fireball/Tier1/Core/HalIds.lean) はデバイス登録時の一意性の保存と購読ハンドルの復元、破棄時の世代変更、再発行後に別の購読で待機を完了させない条件を扱う。各管理側との接続を TEST-CFG-16 で確認する。

[LoanIds.lean](experiments/lean4/Fireball/Tier1/Interface/LoanIds.lean) は枯渇時も貸与 ID の付替えが成立することを扱う。構成が有効で予約数が k + 1 未満なら空きがあることを示す。TS の SHM ハンドルについては、符号なし 32 bit の範囲に収まり貸与 ID とブロック枠を復元できることも示す。論理ビット列と実際のワード探索の対応は TEST-CFG-15 で確認する。

[system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-09 と TEST-CFG-10 で生成結果を照合し、TEST-CFG-11 で異常構成を個別に拒否できることを確認する。

### 7.1 形式検証との対応

[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の `Tasks` は ID の範囲、単射性、全 ID の被覆と動的枠の容量条件を検証する。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `placement_fits` は ID から TCB のバイト区間を求め、区間の非重複と非 JIT・ゲスト 1 個の RAM 予算を結ぶ。[Kernel.lean](experiments/lean4/Fireball/Budget/Ram/Kernel.lean) の候補配置では、割込み FIFO 16 件、チャネル 32 本で COOS の固定部分は `448 + 80 × C` バイトとなる。16 枠以下かつ追加領域 320 バイト以下で静的 21 KiB、総量 32 KiB に収まる。`stdio_capacity` と `stdio_fits_iff` は標準入出力構成の枠数と RAM 条件を示す。固定部 1,728 B は 16 枠のまま変わらない。4 ドライバのコルーチン保存領域の合計と、残る全枠の保存領域・整列・管理情報を合わせて 320 B 以下とする。全 16 枠を均一に 16 B ずつ予約する場合、残りは 64 B。実機の構造体長、整列、スタック使用量と追加領域の適合は別途確認する。

この仮配分に含まれない VM 専用ヒープを別途確保する場合は、各配置幅の総和を一度だけ加える。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `additional_heaps_fit_iff` は他の配分を固定し、TCB 数と追加ヒープ量が同時に満たすべき上限を導出する。

[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) は配置幅から導く区間の分離と、送信許可関係の件数、宛先別の論理チャネル数・一意性・逆引きを検証する。`physical_round_trip` は、宛先数と同じ長さで重複がなく、全要素が範囲内かつ未予約の割当表について、許可された論理番号から物理番号を引き、元の宛先に戻れることを示す。`Registry.generated` は整列と入力行の保存、`roundtrip` は URI と番号の一意性の下で同一行への逆引き、`authorized` は整列後の宛先ロールに対する認可、`published_exact` と `restart` は許可関係と公開状態に基づく解決と再公開時の番号保存を示す。実際の表の生成、URI の一意性、整列幅と実機の整数幅は対象構成で照合する。

実行時変更禁止および定義済みリソース予算への適合性は、静的設定契約として [`system_config_test_spec.md`](docs/qa/tier1_core/system_config_test_spec.md) および Lean 4 の固定容量モデルで検証する（対象構成が TBD の数値予算は確定後に静的検査で確認する）。

## 8. 設計判断と参考実装

<!-- traceability: {META_ConfigurableSystem} {META_Static_Resolution} {GLOBAL_StrictMemoryLimit} -->

特記すべき独立したADRはない。構成値をコンパイル時に固定する方針は本書のコンセプトと静的モデルで定義し、検証ケースは [`system_config_test_spec.md`](docs/qa/tier1_core/system_config_test_spec.md) に示す。
