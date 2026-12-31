# 組み込み資源予算と実装規模の見積もり仕様書

<!-- traceability: {Resource_Estimation_Model} -->

本書は、組み込み実装における **ROM / RAM 予算と製品ソース規模（SLOC）の算出ルール・計算式・構成要素** を定める。容量・規模要件の正本は [`requirement_list.md`](docs/requires/requirement_list.md) とする。

- **ルール**: 前提条件と未判定条件（§1）、重複禁止と寿命別確保方式（§2・§2.1）、コンパイル時と同時生存の扱い（§3・§5）、20 KSLOC 除外条件（§7）、適合確定条件（§8）。
- **計算方法**: RAM 上界式と残額条件（§5）、Minimal/Standard の構成式（§5.1〜§5.2）、ROM 上界式と再配分条件（§6〜§6.1）。
- **構成要素リスト**: 基準ボード・構成目標（§1）、メモリ計上対象の全構成要素（§2）、診断予約（§4）、Minimal/Standard RAM 配分表・ROM 内訳表（§5.1〜§5.2・§6.1）。

---

## 1. 目的と評価範囲

<!-- traceability: {Resource_Estimation_Model} {Size_20KSLOC} {GLOBAL_StrictMemoryLimit} {ConsolidatedHeap} {ROMParsing} {META_ZeroCostAbstraction} -->

**評価ルール**
- 対象 ABI、ボード構成、同時実行数、メモリ配置、リンカ map を固定して評価する。ホスト実行や参照実装（`experiments/tssim/`）の計測値から実機適合を推定しない。
- 初期評価は **非 JIT コア単独構成**（COOS・IPC・メモリ・vSoC・軽量ローダ・vMMIO・Interpreter/RPN）を優先し、JIT 領域は Tier 3 拡張有効時の増分として分離評価する。
- [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) および [Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean) の配分は試算モデルであり、実機用リンカ map 計測が完了するまで適合は **未判定** とする。

**基準構成・ターゲット一覧**

| 区分 | RAM 上限 | ROM 上限 | 静的予約上限（最小時） | 備考 |
| :--- | ---: | ---: | ---: | :--- |
| **最小構成（Minimal）** | 32,768 B (32 KiB) | 98,304 B (96 KiB) | 21,504 B (21 KiB) | 非 JIT コア基準 |
| **想定構成（Standard）** | 65,536 B (64 KiB) | 131,072 B (128 KiB) | — | 拡張構成基準 |
| **リファレンス実機 / 模擬環境** | 物理 128 KB | 物理 512 KB | MPU 8 領域・TrustZone なし | STM32C562 (`NUCLEO-C562RE`, 144 MHz) / Renode (`nucleo_c562re`) |

---

## 2. 計測方法と計上範囲

<!-- traceability: {Runtime_BumpAllocator} {META_BumpAllocator} {Resource_Estimation_Model} {Loader_BasicBlockIndex} -->

**計上ルール**
- 資源は **生存期間と所有者** で分け、同一記憶域を複数区分へ重複計上しない（構造体内部の配列を親と二重加算しない）。
- 各領域の消費量には要求容量に加え、アラインメント余白と配置単位への丸めを含める。
- 呼出しごとに再利用する workspace は同時生存数の最大値を採り、固定容量のキャッシュや履歴領域は設定上限を一度だけ計上する。
- WASM の論理 linear memory と物理バッキング領域を分ける。ROM 上の入力を直接参照する場合、解析メタデータだけを RAM に計上する。

**主要区分リスト（ランタイム所有・システム共有）**

| 区分 | 計上対象の構成要素 |
| :--- | :--- |
| **WASM 解析メタデータ** | 型、関数、import/export、global、table、block、注釈プール等の要素数 × 対象 ABI レコードサイズ |
| **インスタンス状態** | 実体の global・table・linear memory、初期化領域、標準 fd 有効マスク（ゲストごとに 1 組・3 bit / 独立 `u8` は 1 B + パディング） |
| **実行メタデータ** | モジュール、関数、block、index、execution context、call frame の個数 × 対象 ABI サイズ |
| **JIT 領域（拡張時のみ）** | 管理状態、profile 情報、trace キャッシュ、共通コード、コンパイル一時領域、実行領域を各 1 回 |
| **OS・ドライバ領域** | TCB、IPC、共有 heap、driver、logger、debugger、native stack、interrupt stack |

**細目要素ごとの計上基準リスト**

| 構成要素 | 計上方法と固定ルール | 正本・試算対応 |
| :--- | :--- | :--- |
| **識別子管理領域**（タスク・デバイス・購読・貸与） | システムごとに 1 回計上する。単一ゲスト例ではタスク予約表をカーネル追加枠、デバイス/購読を HAL 枠、貸与 ID を静的メタデータ枠へ分類する。 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 / [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) |
| **物理 SHM 管理領域** | 実データとは別にオフセット管理領域を計上する（単一ゲスト例では静的メタデータ枠に算入）。 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 |
| **vMMIO / vIRQ 管理**（PTE・TLB・フック・共有頁） | ランタイムごとに 1 組を計上する。Stage 1 物理領域は同時生存実体ごとに集計し、import/再 export で重複計上しない（モジュール束縛情報は別計上）。`ops_budget` 例（32 bit）では PTE 48 + TLB 8枠×12(96) + vIRQ 13ノード(106) + サービス数 4 + 予約ビットマップ 4 = **258 B**（`pte_budget`・`with_vmmio` 仮配分 2,048 B の残り 1,790 B に制御状態・整列余白を収める）。IPCR/vIRQ のページ複製は持たず、共有操作関数表は ROM に置く。 | [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 / [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) |
| **BasicBlock index metadata** | Loader メタデータと Interpreter 検索領域の両方に影響するため、保存先・entry 数・参照関係を特定し、両側での二重保持を禁止する。 | [interpreter.md](docs/components/tier2_runtime/interpreter.md) / [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) |
| **注釈プールと座標型** | 入力の命令数・block 数・関数数と、各フィールド幅・alignment・検索用 index を分けて記録する。削減前後の比較は同一入力・同一 ABI で行う。 | [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) / [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) |
| **`br_table` metadata** | 可変長の label 数、default entry、target record 幅から算出し、算出式と実書込量の一致を入力件数ごとに検査する。 | [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) / [interpreter.md](docs/components/tier2_runtime/interpreter.md) |
| **Interpreter 実行メタデータ / frame** | 関数数と最大同時呼出し深さから execution context・call frame・call stack を算出し、共有分と frame 増分を分ける。Loader アリーナ外の領域をアリーナ使用量に混ぜない。 | [interpreter.md](docs/components/tier2_runtime/interpreter.md) / [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) |
| **JIT 定数プール** | 生成累積バイト数ではなく、キャッシュ容量・occupancy・eviction・コンパイル一時領域の同時常駐量を個別評価する。 | [jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md) / [jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md) |

### 2.1 所有者と寿命から確保方式を決める

<!-- traceability: {GLOBAL_Policy_Memory} {OneRuntimeOneGuest} {Runtime_BumpAllocator} -->

各コンポーネントは所有者・解放時点・容量確定時点を明示し、次の順で確保方式を決定する。

1. **借用実体**: 提供元だけに実体容量を一度だけ計上し、借り手には参照・束縛情報だけを計上する（参照は貸与期間内に限る）。
2. **再利用作業領域**: 構成時に上限が定まり呼出しごとに再利用する領域は、所有者ごとの固定長配列にする。実行スタックはランタイムごとに 1 組とし、中断中の使用分を含めた同時容量を検査する。
3. **ロード時一括確保**: ロード時に必要量が決まりランタイム破棄時に一括解放するデータは、専用バンプアリーナから確保する（上限付き配列を含む）。失敗時は未公開分を巻き戻し、成功分の個別解放は行わない。静的合計には予約上限を一度だけ加える。
4. **個別返却資源**: 動的に返却する資源は [system_memory.md](docs/components/tier1_interface/system_memory.md) の貸与単位に従い、リニアメモリ物理領域と JIT 実行領域は各専用契約に従う。

---

## 3. ランタイムメモリの計上

<!-- traceability: {Resource_Estimation_Model} {Runtime_BumpAllocator} {JIT_MultiBuffer_Cache} {GLOBAL_StrictMemoryLimit} -->

- 非 JIT コア、JIT 拡張、最大同時実行数の各構成を個別に評価し、入力・対象 ABI・構成値・最大使用量・反復条件を記録する。
- 正常系と失敗系の両方で、割当て・ロールバック・再利用・退役解放を確認する。
- バンプアリーナの使用量にはレコード本体とアラインメント余白を含め、解放で縮まらない領域は同一実行期間中の最大オフセットを採る。JIT 実行領域はアリーナと分け、サイズとアラインメントを一度だけ加算する。

---

## 4. 対象実装の配置で確定する領域

<!-- traceability: {Resource_Estimation_Model} {ConsolidatedHeap} {GLOBAL_StrictMemoryLimit} {ROMParsing} -->

全体 RAM は **各ランタイム予約 + linear memory + JIT 拡張領域（有効時） + OS/ドライバ専有 + 共有領域** の和とする。

**ターゲット配置で確定すべき構成要素リスト（STM32C562 / Renode）**
- Cortex-M33（FPv5-SP-D16）の管理構造体・ポインタ幅・アラインメント・静的容量
- MPU 8 領域の境界アラインメントとパディング余白（JIT 有効時は実行保護境界を追加）
- 非 JIT では除外し、JIT 有効時だけ同時生存へ加算するコードキャッシュおよびコンパイル時スタック
- 構成別の TCB、IPC、共有 heap、ドライバ、ロガー、デバッガ
- Native 機械スタック、OS スタック、割込みスタックの上限
- ROM（Flash）から直接参照する WASM バイナリのバイト長（ROM 側へ計上）

### 診断機能の静的予約

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Debug_Integrated} {BufferedLogging} -->

最小構成基準ではデバッガ・イベントリング・プロファイラをすべて無効とする。[system_config.md](docs/components/tier1_core/system_config.md) §3.3.5 の有効化に応じて、静的小計 `A` へ次を一度ずつ加える（例は VM 1 枠・深さ 32・リング 64 件時）。

| 予約条件 | TS の計上式 | 試算例 | 補足 |
| :--- | :--- | ---: | :--- |
| **デバッガ有効** | パケット容量 + 4 B × ブレークポイント上限 | 288 B | タスクは予約済み TCB の内数 |
| **リング または プロファイラ有効** | VM 枠数 × (呼出し深さ + 1) × 4 B | 132 B | ルート含む相関 ID 配列を共用 |
| **リング有効** | 32 B × レコード数 | 2,048 B | 相関 ID と併用時は合計 2,180 B |

通常ログリング（512 B）は診断全無効時も常時保持するため、上記 §3.3.5 加算表には含めず、ベース静的小計 `A`（TS `coreStaticBytes` 等）の内数として最初から計上する。[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) の `diagnostic_budget` と `diagnostics_off` も、§3.3.5 の 3 機能のみの増分（全無効時は増分 `0`）を検証する。ホスト側集計表は含めない。TS の小計は実機サイズを保証しないため、未計上の管理構造体・余白・複数インスタンスは実配置で確認する。

---

## 5. RAM 予算の計算方法とプロファイル別リスト

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {JIT_AssemblyStencilCodegen} {JIT_RuntimeAPI} -->

**計算式**
- **非 JIT 構成**: `P = A + X`（最小構成では `A ≤ 21,504 B` を独立確認）
- **JIT 拡張構成**: `P = A + X + C + B × (w(K + 1) + K × w(2S)) + S × D + M + W`（ここで `S = B × E`）

**計算式に用いる記号一覧**

| 記号 | 意味・導出元 |
| :---: | :--- |
| `P` | 単一ランタイムの物理 RAM 上界 |
| `A` | 非 JIT コアの静的予約小計 |
| `X` | §4 のスタック・整列余白・その他専有領域等の未計上分 |
| `B, E, K` | [system_config.md](docs/components/tier1_core/system_config.md) §3.1 の面数・面あたり記述枠数・被チェイン上限 |
| `S` | 記述子の総枠数（`S = B × E`） |
| `C` | 共通コードと `B` 面（ヘッダ・本体・定数プール）の合計バイト数 |
| `D` | [jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md) の記述子 1 枠バイト数（面内配列・直接参照領域含む） |
| `M` | その他の常駐管理領域と未計上の整列余白 |
| `W` | 同時生存するコンパイル作業領域 + 追加スタックの上界（詳細要素の合計 `output_bytes + Rmax × L + U + T`、別段階の再利用領域は最大値を採る） |
| `Rmax, L` | 最大再配置件数（`Rmax`）と整列込み単価（`L`）。`output_bytes` は共用出力容量、`U` はコンパイル補助領域、`T` はコンパイル時追加スタック |
| `X'` | §4 の未計上分のうち、別枠のスタック仮予約（例: 8,192 B）を除いた追加分 |

**コンパイル時 RAM の算入ルール**
- コンパイル時の peak RAM には生成コード、decode staging、operation view、定数レコード、stack model、再配置情報、呼出しフレームを含め、call graph と寿命から同時生存分だけを足す（別段階の一時領域や既存ブロック内の昇格状態を重ねない）。なお [Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean) の参照モデルは操作ごとの staging 配列を不要（`0 B`）として `reference_budget` を評価している。
- 3 面マージ用カーソルの一時領域はスタック予算に含める。別アセンブラ/リンカを起動する構成はその分を別途評価する。
- 最終評価は対象 ABI の最適化ビルドから取得した最大スタック経路を使い、ホスト実測値からの換算は行わない。

**モデル別の RAM 試算構成リスト**

| 評価モデル | スタック 8 KiB / `guestBytes` 内包 | 構成・内訳 | 既知合計 | 32 KiB 残額条件 / 判定根拠 |
| :--- | :--- | :--- | ---: | :--- |
| **TS 既定（非 JIT）** | 8 KiB 外置き / `hostHeapBytes` 4,096 B 含 | 変換表以外 18,044 B（実行コンテキスト 160 B 含む）+ PTE/TLB 144 B | `A` = 18,188 B | `estimateRam`（[config.ts](experiments/tssim/src/tier1_core/config.ts)） |
| **TS 既定（JIT 結線時）** | **8 KiB 外置き（`X` 側へ残る）** | `A` 18,188 + `C` 8,192 + 被チェイン表 99（`S`=72） | 26,479 B | `X + 72×D + M + W ≤ 6,289 B`（`8 KiB` 未算入の残額） |
| **TS 参照（共用出力加算）** | **8 KiB 外置き（`X` 側へ残る）** | 上記 + 再配置 0 件（staging 0）+ 共用出力 1,536 B | 28,015 B | `X + 72×D + M + U + T ≤ 4,753 B`（[Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean) `reference_budget`） |
| **Minimal 例（[Minimal.lean](experiments/lean4/Fireball/Budget/Ram/Minimal.lean)）** | **8 KiB 込み / `guestBytes` 1,028 B 含** | 非 JIT コア 17,924 + 8 KiB + キャッシュ/被チェイン 4,123 + 共用 512 | 30,751 B | §5.1 参照（再配置 33 件時 32,295 B、余裕 473 B） |
| **別仮配分（[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean)）** | **8 KiB 込み / `guestBytes` 1,028 B 含** | スタック込み非 JIT コア 28,164 B + `C` 8,192 + 被チェイン表 99 | 最低 36,455 B | 当該配分では 32 KiB を 3,687 B 以上超過 |

注意: TS 既定の残額 `6,289 B` / `4,753 B` は 8,192 B スタックを含む前の値であるため、同スタックを加える実機相当構成では `Base.lean` 同様に 32 KiB を超過する。`legacy` プリセット（`stackFloor = 0`）もスタック仮予約を持たない。

[Jit.lean](experiments/lean4/Fireball/Budget/Ram/Jit.lean) の `resident_bound` が面容量から常駐上界を、`residual` が既知分超過判定を含む残額条件との同値を示す。TS の `estimateRam` は既知分だけで上限超過なら超過、寸法未確定が残れば未判定とする。

### 5.1 Minimal の 32 KiB 配分例

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Runtime_BumpAllocator} {JIT_MultiBuffer_Cache} -->

[system_config.md](docs/components/tier1_core/system_config.md) §3.3.1・§3.3.4 の単一ゲスト構成について、[Minimal.lean](experiments/lean4/Fireball/Budget/Ram/Minimal.lean) の `partition` は [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の内訳を基準に Runtime/Loader を 6,144 B → 4,096 B、SHM 2,048 B → SHM 1,024 B + VM 専用ヒープ 1,024 B へ再配分する（COOS 2,048 B、サンプル物理領域 1,028 B、未マップ論理頁は RAM 不消費）。

**Minimal 配分構成要素リスト**

| 予約対象 | バイト数 | 導出根拠 |
| :--- | ---: | :--- |
| 非 JIT コアの静的予約 | 17,924 B | `19,972 − 6,144 + 4,096`（21 KiB 以内） |
| Native・割込みスタック | 8,192 B | コンパイル追加分を除く基礎枠 |
| キャッシュと被チェイン逆引き | 4,123 B | `4,096 + 3 × (1 + 8)` |
| 共用出力 | 512 B | 本体と定数プール合算 |
| **既知小計** | **30,751 B** | **未配分残額: 2,017 B** |

- **一般残額条件**: 記述子 `D`、常駐管理 `M`、再配置件数 `Rmax` と整列単価 `L`、補助領域 `U`、追加スタック `T`、他余白 `X'` に対し `12 × D + M + Rmax × L + U + T + X' ≤ 2,017`。
- **目標配分例**: `D=32, M=128, L=8, U=256, T=512` と置くと、`admission_iff` は「アリーナ既存使用量 + 整列済み追加要求 ≤ 4,096 B」かつ「`8 × Rmax + X' ≤ 737`（`X'=0` で最大 92 件）」を導く（既存使用量は予約済みの内数）。
- **仮カタログ時 (`Rmax=33`)**: [jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md) §3.3 の組 `(0,0),(1,1),(6,6)` + 固定 1 件を当てると、JIT 常駐 4,635 B + 作業領域 1,544 B、合計 **32,295 B**（余白 `X'` 余裕 473 B、`example_budget` / `compile_budget`）。
- **TS 参照実装**: [config.ts](experiments/tssim/src/tier1_core/config.ts) の `estimateRam` は TS 固有静的小計 16,140 B（`hostHeapBytes` 4,096 B・`logBufferSize` 512 B を含み、`guestBytes` 1,028 B 等のターゲット配分差があるため `Minimal.lean` の 17,924 B とは基準が異なる）から、スタック 8,192 B 等を加えた既知分 28,967 B を得る（`composeRamBudget` には評価する配置の静的小計を 1 つだけ渡す）。Native 実寸法・MPU・リンカ配置は実ビルド・リンク計測で確認する。

### 5.2 プロファイル別の予算判定

<!-- traceability: {GLOBAL_StrictMemoryLimit} {META_ConfigurableSystem} {Resource_Estimation_Model} -->

**判定ルール**
- [system_config.md](docs/components/tier1_core/system_config.md) §3.1 に従い [config.ts](experiments/tssim/src/tier1_core/config.ts) の `resourceLimits` と同じ結果で構成受入れと予算評価を行う。
- 物理 RAM 既知分にはスタック仮予約を含めるため、TS の `coreExtraBytes` が仮予約より小さい入力は拒否する。
- 判定結果は 3 区分とする（RAM と ROM は個別判定）: 既知分で上限超過 → **超過** / 上限未指定または未確定要素あり → **未判定** / 全要素確定かつ上限内 → **適合**。

**プロファイル別リスト（[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) 対応）**

| プロファイル | TS 試算・予約条件 | `Profiles.lean` 検証定理 |
| :--- | :--- | :--- |
| **Minimal** | §5.1 参照（上限 32 KiB / 96 KiB） | `layouts`, `minimal_example`, `within_iff` |
| **Standard** | 静的小計 22,284 B + スタック 8,192 + キャッシュ/逆引き 8,291 + 共用出力 1,536 = 既知分 40,303 B → 残額条件 `X' + 72 × D + M + U + T ≤ 25,233 B` | `layouts`, `standard_residual`, `field_widths`, `dispatcher`, `key_roundtrip` |
| **PC Max** | 逆引き表 `3 × (1 + 32 × 2)` = 195 B（ホスト寸法未確定のため適合未判定） | `pc_reservation`, `host_unrated`, `known_over` |

---

## 6. ROM容量とWASM入力

<!-- traceability: {Resource_Estimation_Model} {ROMParsing} {JIT_AssemblyStencilCodegen} -->

**計上ルール**
- 評価上限は **最小構成 98,304 B / 想定構成 131,072 B**（STM32C562 物理 Flash は 512 KB）。
- 計上対象はファームウェアの code、read-only data、初期値付き data のロードイメージ、常駐 WASM 全モジュールの合計バイト長、その他固定資産とする。
- RAM の `.bss`・実行時生成コード・debug 情報・再配置情報との重複をリンカ map のセクション分類で防ぐ。ホスト用機械語サイズから組み込み ROM へ換算しない。
- [config.ts](experiments/tssim/src/tier1_core/config.ts) の `estimateRom` はリンク済み総量（または共通 `baseBytes` + 選択機能分；イベント発行共通部はリング/プロファイラ有効時 1 回のみ；複数型構成は和集合；無効でもリンク後に残るコードは総量から差し引かない）を受け取り、**システム全体上限（98,304 B / 131,072 B）** のみを判定する（最小構成のランタイム単体上限 `R < 49,152 B` は検査しない）。必須内訳が揃うまで適合を確定せず、要件は `diagnostic_rom_complete`（[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean)）、`R < 49,152 B` を含む非 JIT 試算は [Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean)、断片計測は [rom_budget.ts](experiments/tssim/benchmarks/rom_budget.ts) で扱う。

### 6.1 非 JIT ランタイム単体と最小システム

<!-- traceability: {Resource_Estimation_Model} {ROMParsing} -->

**計算式と目標条件**
- 非 JIT ランタイム単体常駐量 `R`（任意プラグインなしの [runtime_plugin_architecture.md](docs/components/tier2_runtime/runtime_plugin_architecture.md) 構成）とシステム残り常駐量 `S` に対し、**`R < 49,152 B`**（Cortex-M33 向け WAMR Classic 部分リンク標本 55,206 B 未満）かつ **`R + S ≤ 98,304 B`** の両立を要求する。
- [Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean) の `Runtime` と `Outside` で同一リンク結果から重複なく切り分け、共用補助関数・定数・余白は `R` に 1 回だけ計上し、`S` に追加分を置く。JIT 搭載時の全体評価は JIT 常駐 ROM も別途合算する。

**構成要素リスト 1: `runtimePlan` 初期配分表（Clang 23.1.0 Thumb `-Oz` 部分計測・未計測枠は既知分 0 B）**

| ランタイム内の計上先 | 上限 B | 既知分 B | 追加可能 B |
| :--- | ---: | ---: | ---: |
| 共有命令表・属性表（通常 256 + 0xFC 12 + RPN 256 各 4 B、属性 3×256 B 計 2,864 B + 余裕 208 B） | 3,072 | 2,864 | 208 |
| アロケータ（部分リンク実測） | 3,584 | 3,386 | 198 |
| [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の解析・検証・リンク | 8,192 | 110 | 8,082 |
| 制御・呼出し | 3,072 | 38 | 3,034 |
| スタック・ローカル・グローバル命令 | 1,024 | 0 | 1,024 |
| メモリ命令 | 3,072 | 100 | 2,972 |
| 定数命令 | 512 | 0 | 512 |
| 数値命令 | 8,192 | 384 | 7,808 |
| `0xFC` 命令 | 1,536 | 0 | 1,536 |
| [interpreter.md](docs/components/tier2_runtime/interpreter.md) のディスパッチ・共通実行処理 | 3,072 | 0 | 3,072 |
| [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) の認識・符号化・実行・融合 | 4,096 | 0 | 4,096 |
| vSoC・中断復帰・ホスト呼出し境界 | 3,072 | 0 | 3,072 |
| アドレス変換・vMMIO・vIRQ | 3,072 | 0 | 3,072 |
| 残るランタイム共通処理・依存ライブラリ・配置余白 | 3,072 | 0 | 3,072 |
| **合計 (`R` 側計画枠)** | **48,640** | **6,882** | **41,758** |

**構成要素リスト 2: 外部構成 (`outsidePlan`) と RPN 断片 (`rpn256_sample`)**

| 区分 | 内訳構成要素 | バイト数 |
| :--- | :--- | ---: |
| **`outsidePlan` システム統合 (32 KiB)** | COOS・スケジューラ 8 KiB + IPC・SHM 6 KiB + HAL・ドライバ 8 KiB + サービス・ログ 6 KiB + ボード起動・固定資産・余白 4 KiB | 32,768 B |
| **`outsidePlan` 常駐ゲスト (16 KiB)** | ROM 直接参照分を含む常駐 WASM 全モジュール合計 | 16,384 B |
| **`rpn256_sample` 断片合計** | 専用ロード 508 + ストア (256+272+272) + TEE 80 + 共通切出し 240（[rom_budget.ts](experiments/tssim/benchmarks/rom_budget.ts)；RPN 残り枠 2,468 B） | 1,628 B |

**再配分・検証定理ルール（[Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean) / [Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean)）**
- `component_targets`: 全枠を満たせば `R ≤ 48,640 B`・`S ≤ 49,152 B` より両目標を達成。全体余白 512 B のうち単体側へ移せるのは最大 511 B（局所超過時は `compose` で再配分検証）。
- `child_target`: 他のランタイム項目和を `A` として `A < 49,152` かつ `A + S ≤ 98,304` なら、対象枠の上限は `min(49,151 − A, 98,304 − A − S) B`（残額 0 と超過を区別）。
- `sampled` / `sample_targets` / `remaining_total` / `budget` / `sample_guest`: 断片追加量 `f ≤ 4,096` のとき局所残額合計は `41,758 − f B`、全体再配分時も `f` 込み追加上限 `42,269 B`（`S` 合算 `91,422 B` 以下）。91 B ゲスト従来例は `sample_guest` で復元可能。完全リンカ map 取得後は実測値を直接集計し、断片を再加算しない。
- `minimal_rom_targets`: `R` 確定後も `S` に未確定要素が残る間は適合を確定しない（既知分だけで上限超過なら即超過）。

---

## 7. 実装規模

<!-- traceability: {Size_20KSLOC} {Resource_Estimation_Model} -->

**計数ルール**
- **20 KSLOC 上限（20,000 行以内）**: ターゲット firmware へ実際に組み込む製品ファイル一覧とビルド構成を固定して判定する。
- SLOC は空行・コメント・docstring を除いた製品コード行数とする（C/C++ 字句解析でコメント除去、プリプロセッサ指令と文字列リテラル内のコメント記号は含める）。計測器版・対象ファイル一覧・各ファイル hash を保存する。
- ソース行数から ROM/RAM 容量を外挿しない。

**製品 SLOC 対象外リスト**
- `third_party/` および同梱サードパーティ実装の [`malloc.c`](src/allocator/malloc.c)（Doug Lea malloc 2.8.6, MIT-0）
- `experiments/`（`tssim/` 含む）、`tools/`、QA 資料・テストコード、概念コード、形式モデル、ベンチマーク、シナリオ

---

## 8. 適合判定

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Size_20KSLOC} {ROMParsing} -->

**判定ルール**
- 最小構成では静的合計 21,504 B と物理 RAM 32,768 B の関係を確認する（差分は名目余裕であり、未計上領域を含む実行時空き容量の確定値ではない。仮配分整合は [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) で確認）。
- 構成別静的領域、同時生存 workspace、linear memory、JIT 領域（拡張時）、各種 stack、ドライバ、IPC、ROM ロードイメージを **重複なく全項目合算** する。

**適合確定に必須の構成要素・保存物リスト**
- 対象ビルド構成ごとの ROM / RAM 実測リンカ map（STM32C562 / Renode 向け）
- 対象 ABI 最適化ビルドにおける最大スタック経路実測値
- §7 で固定した対象ファイル一覧と SLOC 計測結果・hash

上記全項目の測定が完了するまで、STM32C562 実機適合は **未判定** として扱う。
