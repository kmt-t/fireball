# Fireball ドキュメント体系定義書 (Document Structure & Metadata)

<!-- traceability: {META_AI_Native_Dev} {VERIFY_LLM} -->

本書は `docs/**` における階層構造（Tier）、依存規則、メタキーワード、検証エビデンスの正本である。下位文書と表記が食い違う場合は本書を優先する。 `{META_AI_Native_Dev}`

全体の構成は次の 2 要素で整理する。
- **ルール**: Tier 分解基準と依存方向（§2）、静的チェック（§3）、キーワード記法・ID 区別（§4.4〜§4.5）、概念コード整理条件（§5.1）。
- **構成要素リスト**: Tier 別配置一覧（§1.1）、WIT 契約一覧（§2.3）、キーワード定義表（§4.1〜§4.3）、検証タグ・正本分担・形式モデル一覧（§5.1〜§5.2）。

層ベース設計の境界理論は [`sheaf_design.md`](docs/architecture/sheaf_design.md)、複数契約を同時に観測する結合条件は [`integration_test_scenarios.md`](docs/qa/integration_test_scenarios.md) を正本とする。

---

## 1. 設計複雑度に基づく Tier（分解階層）の定義

Tier は実行レイヤではなく、状態空間の爆発と仕様変更の波及を抑えるための **分解の深さ（Decomposition Depth）** を表す。

```text
Tier 0: システム要求仕様 (Why)
   ▼ 主要責務への分解
Tier 1: 主要システムコンポーネント (What / 抽象契約)
   ▼ 機能分割・契約/実装の分離
Tier 2: サブコンポーネント (How - Subsystem)
   ▼ 拡張プラグイン・物理実装の分離
Tier 3: リーフ / プラットフォーム (How - Leaf / Physical)

横断層 (全 Tier 共通): Meta (設計方針・計画) / Specs (物理規格カタログ) / QA (検証証跡)
```

### 1.1 各 Tier の定義と配置ディレクトリ

<!-- traceability: {META_ContractImplSplit} -->

| レイヤー | 配置ディレクトリ | 構成要素（設計書・資料） | 責務と粒度 |
| :--- | :--- | :--- | :--- |
| **Tier 0** | `docs/requires/` | `requirement_list.md` | 最上位要求（Why）と受入基準を定める。 |
| **Tier 1 Core** | `docs/components/tier1_core/` | `os_coos`, `os_scheduler`, `printk`, `system_config`, `system_containers` | 要求を直接受ける中核仕様。単一文書で状態遷移を完結できる。 |
| **Tier 1 Interface** | `docs/components/tier1_interface/` | `ipc_router`, `system_service`, `system_memory` | ホスト内部契約と抽象ポリシー（例: `co_mem` 貸与契約）。`{META_ContractImplSplit}` の契約側を担う。 |
| **Tier 2 Runtime** | `docs/components/tier2_runtime/` | `runtime_vsoc`, `runtime_loader`, `runtime_vmmio`, `interpreter`, `interpreter_annotations`, `rpn_expression`, `runtime_plugin_architecture`, `runtime_observability`, `jit_abi`, `runtime_memory`, `hal_dispatch`, `runtime_logging`, `runtime_syscall` | 状態空間が大きい機能や、`system_memory` 等の契約を実装するサブシステム（How - Subsystem）。 |
| **Tier 3 Plugins** | `docs/components/tier3_plugins/` | `jit_compiler`, `jit_runtime`, `debugger`, `guest_profiler` | Tier 2 の実行・観測契約に任意接続する交換可能な拡張プラグイン。 |
| **Tier 3 Platform** | `docs/components/tier3_platform/` | `interface_wit`, `platform_driver`, `libfireball` | ゲスト公開 WIT、物理ドライバ実装（UART 等）、ゲスト側 ABI アダプタ。 |
| **Specs** | `docs/specs/` | `wasm_instruction_set`, `wasm_syntax_semantics`, `wasi_preview1_abi`, `gdb_rsp_protocol`, `jit_stencil_catalog` | 複数 Tier で共有する具象規格・命令カタログ。冒頭で対象 Tier ラベルを自己申告する。 |
| **QA** | `docs/qa/` | `product_verification_matrix`, `integration_test_scenarios`, `tier*/*_test_spec`, `specs/*_test_spec`, 検証記録 | 横断的なテスト仕様・品質証跡。設計正本や実行テスト自体は置き換えない。 |
| **Meta** | `docs/architecture/`<br>`docs/plans/` | `architecture_overview`, `document_structure`, `dependency_resolution`, `resource_budget_estimation`, `sheaf_design`, `roadmap_phase`, `backlog_list` | 全体アーキテクチャ、共通ルール、予算見積もり、開発計画。 |

---

## 2. 階層間デコンポジションと依存性ルール

自動検証ツール `spec-integrator` は、本節の規則に基づき階層一貫性（Hierarchy Gate）と追跡性（Traceability Gate）を検査する。

### 2.1 デコンポジション基準（いつ下位 Tier へ分解するか）

<!-- traceability: {META_ContractImplSplit} -->

**分解ルール**
1. **複雑度制御**: 複数の独立した状態機械やアルゴリズムを抱える場合、サブコンポーネントへ分割して Tier を 1 段下げる。基準は「単一文書で自己完結して書けるか」である。
2. **検証可能性の維持**: 形式検証（`pyModelChecking` 等）で状態空間が爆発しない粒度にモデルを区切る。
3. **親のカプセル化**: 上位 Tier は下位 Tier の内部パラメータに直接依存せず、抽象インターフェース経由で統合する。
4. **契約と実装の意図的分割（`{META_ContractImplSplit}`）**: 項目 1 に収まる規模でも、「上位の抽象契約（What）」と「下位の物理実装（How）」が混在する場合は別ファイル・別 Tier へ分離する。 `{META_ContractImplSplit}`

**代表例リスト**
- **サブシステム分解**: `runtime_vsoc` 配下の Loader/vMMIO/Interpreter を Tier 2 に、コード生成（`jit_compiler`）・キャッシュ管理（`jit_runtime`）・デバッガ・プロファイラを Tier 3 プラグインに分ける。
- **契約/実装分割（メモリ）**: 貸与ポリシー（`system_memory.md`）を Tier 1、`dlmalloc` アリーナ実装（`runtime_memory.md`）を Tier 2 に分ける。
- **契約/実装分割（HAL）**: URI 解決とトランスポート抽象（`hal_dispatch.md`）を Tier 2、物理ドライバ（`platform_driver.md`）を Tier 3 に分ける。
- **ゲスト側アダプタ分離**: `runtime_syscall.md` と `hal_dispatch.md` を利用するゲスト組み込みアダプタ（`libfireball.md`）を Tier 3 Platform に置く。

### 2.2 依存方向のルール

<!-- traceability: {META_ContractImplSplit} -->

1. **下り方向の具体化**: 下位 Tier（N+1）は上位 Tier（N）のインターフェース・方針を参照（Refine）して実装する。
2. **上り方向の依存禁止**: 上位 Tier（N）は下位 Tier（N+1, N+2）の具象構造・内部パラメータに直接依存してはならない。統合には抽象インターフェースまたはハーネス型を用いる。
3. **契約/実装ペアの宣言**: `{META_ContractImplSplit}` を適用した実装側文書は、冒頭の `evidence` または `traceability` で対象契約を明示参照する。契約側文書に実装側の具象構造を書かない。

### 2.3 Tier 契約の WIT 化と配置規則

**配置ルール**
- 外部公開契約の型・操作・エラー語彙は WIT を正本とし（`{WIT_Common_Types}`）、各 Tier の `wit/` 配下に置く（`{WIT_Interface_Spec}`）。 <!-- definition: {WIT_Interface_Spec} --> <!-- definition: {WIT_Common_Types} -->
- Markdown 設計書には、WIT が表せない設計意図・事前/事後条件・依存関係・検証方法だけを書く。
- ファイル名には契約対象と公開方向を含める（`fireball`、`memory` 等の曖昧な汎用名は禁止）。複数契約を持つ設計書は `evidence` ブロックに対象ファイル群を列挙する。

**WIT 構成リスト**

| Tier | 対象範囲 | 配置例 |
| :--- | :--- | :--- |
| **Tier 1 Core** | COOS、スケジューラ、ログ等の基盤契約 | [`coos_system_contract.wit`](docs/components/tier1_core/wit/coos_system_contract.wit) |
| **Tier 1 Interface** | IPC ルータ、システムメモリ等のホスト内部契約 | [`ipc_router_contract.wit`](docs/components/tier1_interface/wit/ipc_router_contract.wit), [`system_memory_contract.wit`](docs/components/tier1_interface/wit/system_memory_contract.wit) |
| **Tier 2 Runtime** | 他 Tier と共有する Runtime 契約（内部専用 API は対象外） | [`runtime_vsoc_contract.wit`](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) |
| **Tier 3 Plugins** | Interpreter 拡張プラグイン（JIT 等） | Tier 2 契約を正本として使い、Tier 3 固有の外部契約だけを自 Tier の `wit/` に置く |
| **Tier 3 Platform** | ゲスト公開 WIT、ゲストアダプタ、物理ドライバ境界 | [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit), [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) |

### 2.4 矛盾が見つかった場合の解決規則（Clean Architecture の依存ルールに基づく）

1. **上位 Tier 優先**: 上位 Tier（方針）と下位 Tier（詳細）が矛盾する場合は常に上位を正とし、下位の誤記または追随漏れとして修正する。下位の都合で上位を書き換えない。
2. **同一 Tier 間の整合**: 上下関係のない同一 Tier 間で食い違いを見つけた場合、同じ下位機構を指しているか照合して整合させる。即断できない場合は両文書に矛盾を明記して正本化を提案する。
3. **上位の改定提案**: 上位 Tier の仕様変更が必要と判断した場合は、黙って下位側から上書きせず、独立した変更提案として明示する。

---

## 3. ドキュメントの静的チェックルール

すべての設計書は次の静的規約に適合しなければならない。

1. **親 `FORMAT.md` への準拠**: 最も近い親ディレクトリの `FORMAT.md`（コンポーネント設計書は [`FORMAT.md`](docs/components/FORMAT.md)、テスト仕様書は [`FORMAT.md`](docs/qa/FORMAT.md)、要求仕様書は [`FORMAT.md`](docs/requires/FORMAT.md)）が定める見出し順・必須要素・禁止事項に従う。`architecture_overview.md` はアーキテクチャレビューの一覧・依存整合規則に従う。設計意図と `FORMAT.md` が食い違う場合は、先に `FORMAT.md` を改定してから対象文書を合わせる。
2. **型付きリンクの記述**: [`sheaf_design.md`](docs/architecture/sheaf_design.md) §3.4 に従い、IPC の受信選択では参照節の `traceability` 直後に 1 行の `obligation` コメント（`source`, `relation`, `target`, `scope`, `property`, `tests`）を置く。型や状態表の複製、手書きの合格宣言は置かない。現在機械判定する関係は `preserves` に限り、`spec-code-audit` の [`SKILL.md`](.agents/skills/spec-code-audit/SKILL.md) が定義する監査台帳の区分とは別用途とする。
3. **本文ベースの意味追跡**: キーワードの定義文は本文または表に自然な日本語で書き、一覧の別管理ファイルを作らない。

---

## 4. 特殊キーワードの分類と検証仕様

### 4.1 分類基準と検証時の挙動

| 分類 | 記法パターン | 定義対象 | `spec-integrator` 検証時の挙動 |
| :--- | :--- | :--- | :--- |
| **メタキーワード** | `{META_[Name]}` | 横断的な非機能要求・アーキテクチャ方針 | Hierarchy Gate の逆流判定から除外し、LLM 監査の基準として参照する。 |
| **グローバルキーワード** | `{GLOBAL_[Name]}` | システム全体へ適用される広域ポリシー | 各仕様書の Traceability Gate で追跡を検査する。 |
| **全体アーキテクチャ** | `ADR-<NAME>-<NN>` / `{Challenge_*}` / 原則名 | ADR、技術課題、全体設計原則 | 定義元からの宣言と下位層での遵守を検査する。 |
| **コンポーネント要求** | 個別要求名 / `{GOTCHA-<COMPONENT>-<連番>}` | コンポーネント固有の機能要求・設計上の勘所 | Traceability Gate による定義・参照追跡とテスト仕様紐付けを検査する。 |
| **リンクアンカー** | `{[Name]_Layout}` / `{CPS_*}` / 機構名（純粋リンクのみ `LINK-<連番>`） | メモリ配置、ディスパッチ規約、状態連携契約 | DocGraph 上でコンポーネント間の構造整合性を機械検査する。 |

### 4.2 メタキーワード（共通非機能要件・設計方針）の定義

| キーワード | 定義 |
| :--- | :--- |
| `{META_3TierSeparation}` | 設計複雑度に応じた 3 階層のデコンポジション（分解）とカプセル化された依存関係管理。 <!-- definition: {META_3TierSeparation} --> |
| `{META_ContractImplSplit}` | 抽象契約（インターフェース仕様・ポリシー・不変条件）を上位 Tier、物理実装（アルゴリズム・データ構造・アロケータ実装）を下位 Tier へ意図的に分割するデコンポジションパターン。 <!-- definition: {META_ContractImplSplit} --> |
| `{META_ConfigurableSystem}` | ヘッダマクロ定義および `constexpr` 定数により、システムパラメータをコンパイル時に静的確定する。 <!-- definition: {META_ConfigurableSystem} --> |
| `{META_FaultIsolation}` | メモリパーティションにより、コンポーネント間の障害伝播を防止する。 <!-- definition: {META_FaultIsolation} --> |
| `{META_RecoveryStrategy}` | エラーコードの代わりに推奨されるリカバリー動作（Retry/Panic 等）を返し、自己修復を促進する。 <!-- definition: {META_RecoveryStrategy} --> |
| `{META_RestrictedPhysicalAccess}` | 物理リソースへのアクセスを許可テーブルで厳格に制限する。 <!-- definition: {META_RestrictedPhysicalAccess} --> |
| `{META_StaticDI}` | 依存先の具象型をハーネス型のメンバ型または型引数として結線し、Concepts 等で契約をコンパイル時に検査する静的依存性注入。依存解決に伴う実行時探索・選択・動的ディスパッチを持ち込まない。 <!-- definition: {META_StaticDI} --> |
| `{META_AI_Native_Dev}` | 定型的な実装は LLM を活用し、設計と検証の品質を重視する。 <!-- definition: {META_AI_Native_Dev} --> |
| `{META_ServiceIsWasmResident}` | 「サービス」は WASM 上で実行される常駐タスクを指し、HAL・ロギング等のネイティブ常駐基盤機能（サブシステム）とは区別する。 <!-- definition: {META_ServiceIsWasmResident} --> |
| `{META_Risk_Tiering}` | リスクベースの設計階層化。重要度や不確実性に応じて検証レベルを調整する。 <!-- definition: {META_Risk_Tiering} --> |
| `{META_SpecificationFirst}` | 実装に先立ち、形式仕様や契約を定義する開発スタンス。 <!-- definition: {META_SpecificationFirst} --> |
| `{META_ZeroOverhead}` | ゼロコスト抽象化。高性能組み込み向け C++ デザイン。 <!-- definition: {META_ZeroOverhead} --> |
| `{META_ZeroCostAbstraction}` | 抽象化のコストを実行時に支払わない。C++ 非仮想インターフェース等による最適化。 <!-- definition: {META_ZeroCostAbstraction} --> |
| `{META_Static_Resolution}` | 実行時に決定可能な事項はコンパイル時に決定し、オーバーヘッドを最小化する。 <!-- definition: {META_Static_Resolution} --> |
| `{META_CompileTimeValidation}` | 静的な型チェックや `constexpr` により、コンパイル時に不正を検知する。 <!-- definition: {META_CompileTimeValidation} --> |
| `{META_NoStdVector}` | 動的な `std::vector` の使用を禁止し、固定長またはカスタムコンテナを使用する。 <!-- definition: {META_NoStdVector} --> |
| `{META_BumpAllocator}` | メモリの断片化を防ぎ、コンパイル時または実行時に高速なメモリ割り当てを行うアロケータ。 <!-- definition: {META_BumpAllocator} --> |
| `{META_FlatMapIndexed}` | ソート済み配列や `fireball::flat_map_view`、二段テーブル等を用いて、順序維持と高速検索を省メモリで実現する。 <!-- definition: {META_FlatMapIndexed} --> |
| `{META_BinarySearch}` | ソート済み配列に対する $O(\log N)$ の高速検索。 <!-- definition: {META_BinarySearch} --> |
| `{META_AccessDictionary}` | データの索引化と、それを用いたランタイムアクセスの最適化。 <!-- definition: {META_AccessDictionary} --> |

### 4.3 グローバルキーワード（広域仕様・横断ポリシー）の定義

| キーワード | 定義 |
| :--- | :--- |
| `{GLOBAL_Policy_Memory}` | メモリ管理や割り当てに関する共通ポリシー。 <!-- definition: {GLOBAL_Policy_Memory} --> |
| `{GLOBAL_StrictMemoryLimit}` | メモリの上限が厳格に制限された動作。 <!-- definition: {GLOBAL_StrictMemoryLimit} --> |
| `{GLOBAL_IndependentHeap}` | 各コンポーネントが互いに独立したヒープメモリ領域を確保する設計。 <!-- definition: {GLOBAL_IndependentHeap} --> |
| `{GLOBAL_IdleDetection}` | アイドル状態の検出とログフラッシュ・バックグラウンド処理制御。 <!-- definition: {GLOBAL_IdleDetection} --> |
| `{GLOBAL_PeriodicTask}` | 周期的に実行されるタスクスケジュール。 <!-- definition: {GLOBAL_PeriodicTask} --> |
| `{GLOBAL_ComponentHarness}` | コンポーネントの直接依存型を固有のハーネス型へ集め、コンパイル時に結線する静的注入パターン。依存型の選択はコンポジションルートが担う。 <!-- definition: {GLOBAL_ComponentHarness} --> |
| `{GLOBAL_InterruptWakeup}` | 割り込み契機による待機解除・復帰処理。 <!-- definition: {GLOBAL_InterruptWakeup} --> |
| `{GLOBAL_UseCpp20Coroutine}` | C++20 コルーチンの使用方針。 <!-- definition: {GLOBAL_UseCpp20Coroutine} --> |
| `{GLOBAL_UseCpp23Library}` | C++23 標準ライブラリ機能の使用方針。 <!-- definition: {GLOBAL_UseCpp23Library} --> |
| `{GLOBAL_StaticScalability}` | 静的にパラメータ化されたスケーラビリティ。 <!-- definition: {GLOBAL_StaticScalability} --> |

### 4.4 キーワードの定義・参照記法規約

- **定義元（全文書で必ず 1 箇所）**: 定義内容を書く本文または表の中に `{Keyword}` を記述し、同一セクション内に `definition` コメント（対象キーワード名）を置く。0 箇所および複数箇所の宣言はエラーとする。
- **参照側（複数可）**: 参照するセクションの見出し直下に `<!-- traceability: {Keyword1} {Keyword2} -->` を置く。本文中のインライン列挙（`関連キーワード: ...` 等）と未定義キーワードの参照は禁止する。

### 4.5 キーワードとテストケースIDの区別

識別子の構文と採番規則は [`documentation-standards.md`](.agents/rules/documentation-standards.md) を正本とする。

| 識別子種別 | 規則と置き場所 |
| :--- | :--- |
| **キーワード (`{Keyword}`)** | 意味を持つトレーサビリティアンカー。連番だけの名前を新設しない。 |
| **テストケース ID (`TEST-<コンポーネント>-<番号>`)** | テスト仕様書の表で定義する実行ケース ID（例: `TEST-INT-01`, `TEST-MEM-14`, `TEST-JITR-26`）。キーワードではない。 |
| **GOTCHA (`GOTCHA-<COMPONENT>-<連番>`)** | 設計理由・注意点・不変条件と `definition` 宣言をコンポーネント仕様書に置き、テスト仕様書は `traceability` で参照して期待結果を書く。 |
| **ベンチマーク ID (`BENCHMARK-<コンポーネント>-<ID>`)** | 性能測定項目の固有 ID。テストケース ID と区別する。 |
| **リンク ID (`LINK-<連番>`)** | 意味を持たない純粋な文書間リンクにだけ使う。意味キーワードの代替にしない。 |

---

## 5. 検証タグとエビデンス（Evidence）の対応体系

各コンポーネント設計書はタイトル行に `{VERIFY_*}` タグを付け、直下に `<!-- evidence: ... -->` ブロックで証跡ファイルを宣言する。

### 5.1 検証タグとエビデンスの対応表

**検証タグルール一覧**

| 検証タグ | 義務の分類 | `<!-- evidence: ... -->` 宣言内容 | 判定する Verifier |
| :--- | :--- | :--- | :--- |
| `VERIFY_FORMAL` | 形式検証義務 | §5.2 対象は `formal:` にモデルを宣言（モデルの `BACKS` から逆参照可）。Lean 証明は設計書 §7 でファイルと定理名を参照。 | **Evidence Gate** / [check-src.sh](tools/scripts/check-src.sh) (`-g formal`) |
| `VERIFY_WIT` | 契約型義務 | `wit: wit/*.wit`（共有型・公開操作・物理レイアウト） | **WIT Gate** |
| `VERIFY_BENCHMARK` | 性能・予算義務 | `benchmark:` に計測入口（TS/Python）を指定。`benchmark_record:` で測定結果を紐付け。 | **Evidence Gate** |
| `VERIFY_LLM` | 意味整合監査義務 | `spec-integrator.yaml` 定義バックエンド（`cloud_decision` / `cloud_chat` / `local` / `strata` 等）による判定記録（運用は [`README.md`](tools/README.md) 正本）。 | **Obligation Gate** |
| *(実装コンポーネント)* | 実行経路・期待値 | 設計正本から独立に導出した期待結果とテスト仕様の対応。既存の Python 概念コードを残す間だけ `concept:` を宣言。 | 対応する実行テスト |
| *(暗黙・全件)* | テスト仕様網羅 | `docs/qa/tier*/`（または横断命令仕様 `docs/qa/specs/`）のテスト仕様書をルート相対パスで宣言。実装の現在値を期待値に逆算せず、TS 試験の合格を製品適合の証拠に流用しない。 | Evidence Gate・各実行テスト |

**正本の分担リスト（1 つの主張に対する置き場所）**

| 確認したい内容 | 正本と照合方法 |
| :--- | :--- |
| 何を、なぜ保証するか | 上位要求は [`requirement_list.md`](docs/requires/requirement_list.md)。責務・境界・前提・観測結果・ADR・主張はコンポーネント設計書。 |
| 境界を何が通るか | 公開操作・共有型・エラー型は WIT。成立条件と失敗時の保証は設計書。 |
| 単一操作が何を保存するか | 構文・遷移・操作的意味論・安全性証明は `experiments/lean4/`。実装委任の仮定はテスト仕様の照合項目へ戻す。 |
| 操作順序により何が起こり得るか | 状態遷移と CTL/LTL 性質は §5.2 の並行・活性モデル（`guards=False` で反例到達）。局所保存則と並行性質の両方がある場合は §7 で接点を対応付け、片方から他方を推定しない。 |
| 実際にどの経路を通ったか | 独立に導いた期待結果と `experiments/tssim/` 等の実行観測を事例ごとに照合。製品 API・実機資源・性能は製品側で別途検証する。 |

**Python 概念コードの除外ルール**

独立した `concepts/*_concept.py` の新設・維持は必須とせず、次の 3 条件を満たしたものから外せる（§5.2 のモデル検査と検査ツールは除外対象外）。
1. コードが担う主張・境界例・反例・観測点を洗い出し、主張は仕様/WIT/定理/モデルへ、例はテストケース ID へ移す。不要になった前提には理由を残す。
2. 仕様計算・Lean 定義・独立処理系を根拠に、代替実行試験で正常系と失敗系を区別できることを確認する。未移行の検証が残る間は外さない。
3. 共有 import・照合ツール・変異検査の依存先を移行して再実行し、最後の利用箇所を外す変更で証拠宣言・逆参照・[`product_verification_matrix.md`](docs/qa/product_verification_matrix.md) を同時に整合させる（`contract-only: true` 区分は概念コード有無で変えない）。

### 5.2 現行 `pyModelChecking` モデル（`experiments/model_checking/models/*_model.py`）の責任分担正本表

モデル検査は次の 4 領域を対象とし、通常モデルでの性質成立と `guards=False` 変異モデルでの違反到達をペアで確認する。§5.1 の Lean 証明義務（[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) 含む）は本番 C23/C++23 実装に先立ち満たす。

| モデルファイル | 対象領域 | 検証・証明する性質 | `BACKS` 正本ドキュメント |
| :--- | :--- | :--- | :--- |
| [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) | スケジューラ・並行コア | CSP ランデブー・デッドロック/二重所有不在・ハンドオフ上限後の再配置と READY 優先復帰・割り込み世代完了・タイマ起床 | `components/tier1_core/os_coos.md`<br>`components/tier1_core/os_scheduler.md` |
| [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) | IPC・所有権移譲 | 二重所有・孤立待機の禁止、preflight 拒否時の所有権保全と応答後ブロック解除 | `components/tier1_interface/ipc_router.md` |
| [`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py) | サービス障害隔離 | 再起動時の失敗要求リプレイ禁止、障害非伝播、有限回復 | `components/tier1_interface/system_service.md` |
| [`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py) | 割り込み境界 | ISR によるタスク状態直接更新の禁止、割り込みイベントのスケジューラ境界到達 | `components/tier3_platform/platform_driver.md` |
