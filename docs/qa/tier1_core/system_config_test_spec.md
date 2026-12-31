# システムコンフィグ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_config.md`](docs/components/tier1_core/system_config.md)
TS の設定読込みと配置計算は [config.ts](experiments/tssim/src/tier1_core/config.ts) を参照する。

初期シミュレーション構成の定数（`FB_CONF_*`）と、その内部整合性を検証する。これらの値からARMv8-Mの物理容量や実機適合性を判断しない。

## 2. テストケース一覧
<!-- traceability: {META_ConfigurableSystem} {GLOBAL_StaticScalability} {GLOBAL_StrictMemoryLimit} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-CFG-01 | メモリプールの分割 | 8 B 整列の端数を含むタスク領域と SHM | planTaskHeaps の残量を確認 | 整列済みタスク領域の総量 + SHM + 残量 = memoryPoolSize。1 B 不足で拒否。JIT はプール外 | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) の `TEST-CFG-09`（端数整列・1 B 不足）と [architecture.test.ts](experiments/tssim/tests/architecture.test.ts) の `TEST-CFG-22`（Minimal 構成でのプール残量・JIT 別計上） |
| TEST-CFG-03 | Stage 1アドレス窓サイズの一致・配列長 | 既定値 | 比較 | `FB_CONF_GUEST_RAM_SIZE == FB_CONF_TASK_HEAP_SIZES[0]`（共に4096）、`FB_CONF_TASK_HEAP_SIZES.size() == FB_CONF_MAX_GUEST_VMS`。この窓サイズはWASMページ数設定から独立する | static_assert |
| TEST-CFG-04 | ロール間通信許可マトリクスの形状 | - | `FB_CONF_ROUTER_ROLE_MATRIX`を確認 | 9x9の`bool`表で、[ipc_router.md](docs/components/tier1_interface/ipc_router.md) §4.1.1 の許可表と一致する（RUNTIME→CORE_SERVICE/HAL_*(6ロール)=true、RUNTIME→DEBUGGER=false等） | - |
| TEST-CFG-05 | タスクID予約値の非衝突 | - | `FB_CONF_MAX_TASKS`(16) ≤ 254であることを確認 | `FB_TASK_ID_FLIGHT`(0xFF=255)と衝突しない | - |
| TEST-CFG-06 | 参照シミュレーションのJIT領域区画 | cache=8192, page=4096, common=2048, bank=2048, buffers=3 | 総量と各区画の境界を照合 | シミュレーション領域は `8192 = 2*4096 = 2048 + 3*2048`。共通コード・Active・Warm・Oldestは重複せず連続し、共通コードはエビクション対象外。ARMv8-Mの物理領域には適用しない | `system_config.md`, `runtime_vsoc.md` |
| TEST-CFG-07 | リトライ回数・待機時間の単一情報源 | 複数コンポーネントがリトライを実装 | `FB_CONF_RETRY_BACKOFF_MS`(10ms)と`FB_CONF_RETRY_MAX_ATTEMPTS`(3回)の参照元を確認 | すべてのコンポーネントが`system_config.md`で定義された2値を参照し、独自の待機時間・回数を定義していない | [`system_config.md`](docs/components/tier1_core/system_config.md)（`{META_RecoveryStrategy}`） |
| TEST-CFG-08 | シミュレーション上のゲスト仮想アドレス領域 | - | RAM base (0x0)、vMMIO base (0x8000_0000)、PASSTHROUGH base (0xF000_0000)を確認 | RAMとvMMIOのBit31区分、およびFC=15の仮想PASSTHROUGH窓が一致する。物理デバイスへの対応付けとARMv8-MのアドレスはTBD | - |
| TEST-CFG-09 | VM 区間の導出 | 配置幅 1536 B、512 B、先頭 0、余白なし | 配置順を固定して起動順と再起動順を変える | 区間は `[0,1536)` と `[1536,2048)`。幅の総和は 2048 B。容量 2047 B なら構成を拒否する | `within`、`end_offset`、`separate` |
| TEST-CFG-10 | IPC の必要数と宛先 | HAL 4 宛先に各 3 ロール、制御 1 宛先に 2 ロールを許可 | 宛先を URI 降順で与え、送信許可と宛先別チャネルを独立に数え、予約番号を変えて正引き・逆引きを検査 | 14 通りの許可関係で 5 本。利用可能 4 本、予約衝突、許可送信元の欠落を拒否。同一宛先なら同一番号、異なる宛先なら別番号 | `count`、`exact_edges`、`unique_edges`、`channel_count`、`same_channel_iff`、`physical_round_trip`、`round_trip`、`denied` |
| TEST-CFG-11 | 固定構成の検査 | 正常な構成から一箇所ずつ変更 | URI 重複、物理番号の範囲外、宛先数超過、管理対象のロール不一致、依存循環、ドライバ欠落、割込み源競合、固定 import の型不一致、整列後の表現幅超過を導入する | 該当する構成だけが公開前に拒否される。動的なハンドラ再登録は実行時の検証を通す | [system_config.md](docs/components/tier1_core/system_config.md) §3.1 |
| TEST-CFG-12 | TCB の配置と予算 | 7 枠、HAL 4、vSoC 制御 1、サービス 2。サービスの一方が制御要求を送る | 他方の障害前、待機中、復旧後に状態を問い合わせる。容量超過、予約枠の横取りも試す | 3 回とも返信し、待機と復旧に同じ ID を使う。過大構成は生成手続きの実行前に拒否し、予約枠を動的割当に渡さない | [service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts)、[id_bitmap.test.ts](experiments/tssim/tests/id_bitmap.test.ts)、[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `placement_fits` |
| TEST-CFG-13 | Stage 3 の構成容量 | SHM 1024B・4 枠、HAL 同時 1 件、Passthrough 1 ページ | 100B の SHM 4 件と HAL を同時に貸与し、全ページを読む。PTE 容量 1〜34 と `vmmioTlbEntries` の直接指定も試す | 参照構成は PTE 6 件 48 B、TLB 8 件 96 B。各容量で必要数以上の最小の 2 の冪を確保する。全写像が利用可能で、上限の直接指定は拒否 | `config_observability_virq.test.ts`、`vmmio.test.ts` |
| TEST-CFG-14 | 連続予約と断片化 | SHM 4100B・4 枠 | 仮想予約 7 と 8 を比較し、1、3、5 番を占有した状態で 2 ページの空きを探す | 7 は構成拒否。8 なら 6 番から連続確保でき、SHM 用 PTE は 5 件で足りる | [vmmio.test.ts](experiments/tssim/tests/vmmio.test.ts)、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| TEST-CFG-15 | システム単位の貸与 ID | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の構成 | 構成の下限、整数性、型の上限、予算を検査する。語境界とその前後の容量で満杯と単一の空きを試し、複数の空きは逐次探索と比較する。SHM と HAL の同時使用、移譲、取消し、終了、枯渇時の付替え、最大 ID の IPC 格納を試す | 不正な構成を拒否する。容量に応じた語数を計上し、有効範囲内で重複なく発行する。満杯時は既存予約を保ち、失効後に番号を再利用できる。SHM ハンドルは符号なしで往復する | [LoanIds.lean](experiments/lean4/Fireball/Tier1/Interface/LoanIds.lean)、[loan_ids.test.ts](experiments/tssim/tests/loan_ids.test.ts) |
| TEST-CFG-16 | タスク・デバイス・購読の番号予約 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の各上限 | タスクの指定予約と自動割当て、終了中の再入、固定枠の再起動、URI と番号の重複、購読枠の枯渇と世代周回を試す | 予約済みの番号を重複発行しない。登録拒否で対応が変わらない。256 件を超える購読を区別し、世代周回後も以前の待機を新しい購読で完了させない | [id_bitmap.test.ts](experiments/tssim/tests/id_bitmap.test.ts)、[HalIds.lean](experiments/lean4/Fireball/Tier1/Core/HalIds.lean)、[IdBitmap.lean](experiments/lean4/Fireball/Foundation/IdBitmap.lean) |
| TEST-CFG-17 | Stage 3 の容量保証の保存 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 の TS 構成 | Passthrough の無効時と専用時に、構成後の登録変更と外部の SHM 写像を試す。HAL と SHM 全枠を同時に使い、専用領域を再貸与する。単体では PTE と仮想ページを別々に 1 件不足させる | 可変長や範囲外の資源を構成時に拒否する。構成済みの領域だけを使用でき、不足時には旧写像、予約、所有者を保つ | [MappingCapacity.lean](experiments/lean4/Fireball/Tier2/Memory/MappingCapacity.lean)、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| TEST-CFG-18 | インタープリタ構成の値域 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.1、§3.3.4、§3.3.9 | 型数上限の 1、256、257、65535 を受理し、0、負数、小数、65536 を拒否する。グローバル数上限の 0、65535、65536、負数、小数を検査する。引数数と宣言ローカル数の上限の和が 0、8192、8193 の場合と各上限の負数・小数を確認する。ホスト構成の JSON と直接指定で最小値、最大値、負数、ゼロ、小数、上限超過、オペランド容量の 1 語不足を検査する。最大しきい値 T で C を T−2 に設定し、後方辺を 2 回取る | 範囲内の容量は割当て前の検証を通り、不正値は拒否される。2 回目で一度だけ yield して C は 0 に戻り、再開して完了する | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts)、[branch.test.ts](experiments/tssim/tests/branch.test.ts)、[interpreter.md](docs/components/tier2_runtime/interpreter.md) §7.1.3 |
| TEST-CFG-19 | 浮動小数点モード | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.9 | 既定値と未知のモードを読み込む | 既定は strict、未知の値は構成エラー | [mac.test.ts](experiments/tssim/tests/mac.test.ts) |
| TEST-CFG-20 | JIT 設定の選択 | JIT 項目の省略、不正な枠数、16 KiB のキャッシュ | 非 JIT と JIT で同じ設定を検査 | 非 JIT は受理。JIT は欠落、不正値または既知分超過で拒否 | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| TEST-CFG-21 | 静的予約と物理 RAM の合成 | 既定値と仮の ABI 寸法 | [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5 の既知分と残額を照合 | 寸法不足は未判定、全項目指定で上限ちょうどは適合、1 B 超過は不適合。非 JIT は JIT 寸法に依存しない | [architecture.test.ts](experiments/tssim/tests/architecture.test.ts) |
| TEST-CFG-22 | Minimal の物理 RAM と構成拒否 | [minimal.json](experiments/tssim/config/minimal.json) と [Minimal.lean](experiments/lean4/Fireball/Budget/Ram/Minimal.lean) の設計目標 | TS と Native の静的小計を区別し、全体のページ境界、静的上限、物理残額、再配置件数を検査 | TS 既知分は 28,967 B。Native 例は 32,295 B。追加 473 B は適合、474 B は超過。追加なしで 92 件は適合、93 件は超過。寸法不足は未判定 | [architecture.test.ts](experiments/tssim/tests/architecture.test.ts) |
| TEST-CFG-23 | 3 プロファイルの共通容量 | 各構成の初期値と不正な区画 | 枠数、参照状態、出口キー、ページ条件を照合 | JIT 有効時は総量不一致、4 KiB 端数、枠数の範囲外を拒否。無効時は検査と計上を省く | [profile_budget.test.ts](experiments/tssim/tests/profile_budget.test.ts) |
| TEST-CFG-24 | RAM・ROM 予算境界 | Minimal と Standard、診断機能の全 8 組合せ | 既知分、完全集計、上限ちょうど、1 B 超過を比較 | Standard の静的小計は受理。64 KiB の RAM と 128 KiB の ROM を独立判定し、既知分超過は構成拒否。無効時の相関領域と発行は 0、併用時は相関領域と時計を共用。ROM の選択部分が未確定なら適合にしない | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts)、[profile_budget.test.ts](experiments/tssim/tests/profile_budget.test.ts) |
| TEST-CFG-25 | PC Max と既存構成 | PC Max、既定、Core Spec | 共通検査と TS 起動を比較 | PC Max の予算は未判定。逆引き 195 B を計上し、JIT と Interpreter の両構成を受理する。既存構成の選択を維持 | [profile_budget.test.ts](experiments/tssim/tests/profile_budget.test.ts) |
| TEST-CFG-26 | 構成幅の独立性 | 件数 255・256・65,535、面あたり 42・43・84・85 枠 | 参照、キー、件数の幅を比較 | 各境界で該当フィールドだけ拡幅。u16 超過を拒否 | [profile_budget.test.ts](experiments/tssim/tests/profile_budget.test.ts) |

## 3. テスト検証実績と網羅状況

TEST-CFG-13 は TS の自動写像と静的予算検査、TEST-CFG-14 は TS の断片化例と構成拒否で確認する。[Capacity.lean](experiments/lean4/Fireball/Tier2/Memory/Capacity.lean) の `Capacity.table_fits` と `Capacity.contiguous` が両試験の一般条件を扱う。

[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) は TEST-CFG-09 の配置算術と TEST-CFG-10 の許可関係と論理チャネル、検査済み物理番号表の逆引き、構成済み URI に限った解決（`Registry.routed_uri`）と再公開時の番号保存、TEST-CFG-12 の TCB の分割を扱う。参照実装の生成表、実際の起動と再起動、物理番号への割当て、異常構成のビルド拒否はこの証明の範囲外である。

構成の生成時点と実行時点を分け、次の範囲を確認した。

- TEST-CFG-09 は [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) で両方の取得順、4 回の再起動後の隣接領域とアリーナの保持、空き枠への代替拒否、タスク ID 再利用、8 バイト整列、1 バイト不足と整列後の 32 bit 超過を確認する。
- TEST-CFG-04・TEST-CFG-10 は [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) で既定許可表の 81 セル、5 宛先 × 9 ロール、予約の異なる 2 構成での 14 通りの許可と 5 本の物理番号、容量不足・予約衝突・送信元のない宛先の拒否を検査する。実際の時計の呼出し先と返信値を既定配置と予約付き配置で比較し、[ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts) でゲスト受信番号と組込み宛先の競合を検査する。
- TEST-CFG-11 は [ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) で URI・物理番号の重複、範囲外、容量超過、起動前のロール不一致拒否、[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts) で依存先欠落と循環、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) でドライバ欠落、URI とハンドルの不一致、割込み源の競合と範囲外、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) で固定関数 import の公開前の型検査と提供側差し替え後の再解決を検査する。ゲストハンドラの再登録と配送は [runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) の TEST-VSOC-50〜TEST-VSOC-53 で扱う。
- TEST-CFG-12 は [id_bitmap.test.ts](experiments/tssim/tests/id_bitmap.test.ts) で 1〜16 枠の各容量について、IPC とデバッガの有無から生じる組込み枠数（0、1、5、6）とサービス数を組み合わせ、固定予約、残り全枠の動的取得、1 枠超過時の拒否を検査する。任意の組込み枠数に対する算術上の分割は `Tasks.unique`、`Tasks.covers`、`Tasks.runtime_fits` で扱う。

設定の検証では、領域総和とアドレス窓（`TEST-CFG-01`、`TEST-CFG-03`）、通信権限と予約 ID（`TEST-CFG-04..TEST-CFG-05`）、参照実装の構成値とその参照元（`TEST-CFG-06..TEST-CFG-08`）を区別する。

- 仕様書に定義された各テストケース（不変条件・境界条件・エラー処理）の検証手順と期待結果を定義。

## 4. 未検証・スコープ外

- C++ `constexpr`/`static_assert`によるコンパイル時検証そのもの（Python実験では原理的に別形での検証が必要）。
- ARMv8-Mの物理RAM/ROM容量、実機メモリ配置、物理アドレス、JIT領域、保護方式と実機適合性はTBD。
