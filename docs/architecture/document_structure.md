# Fireball ドキュメント体系定義書 (Document Structure & Metadata)

<!-- traceability: {META_AI_Native_Dev} {VERIFY_LLM} -->

この文書は `docs/**` における階層構造（Tier）、メタキーワード、トレーサビリティの正本である。下位文書で表記が揺れた場合はこの文書を優先する。

本ドキュメントは、Fireball プロジェクトにおける設計書の配置ルール、**設計複雑度（Complexity）に基づくシステム分解階層（Decomposition Tiers）**の定義、およびドキュメント間の一貫性検証のための依存性ルールを定義する。 `{META_AI_Native_Dev}`

---

## 1. 設計複雑度に基づく Tier（分解階層）の定義

Fireball では、システム全体の認知負荷、形式検証（モデル検査）の状態空間爆発、および仕様変更の影響を局所化・制御するため、**「設計複雑度に応じた階層的デコンポジション（分解）」**を採用する。

Tier は単なる「OSやハードウェアの実行レイヤ」ではなく、**「複雑すぎるコンポーネントを扱いやすい粒度のサブコンポーネントへブレークダウンした深さ（Decomposition Depth）」**を表す。

```
[ Tier 0: システム要求仕様 (Requirements) ] ─ (最上位要求: Why)
           │
           │  システム主要責務への分解
           ▼
[ Tier 1: 主要システムコンポーネント (Primary Components) ] ─ (What)
  · COOS (os_coos, os_scheduler)
  · Low-level diagnostic output (printk) — OS初期化・障害診断用の同期出力契約
  · Interface (ipc_router, system_service)
  · System Core (system_config, system_containers)
  · Memory Contract (system_memory) — パーティション貸与ポリシー・独立ヒープ不変条件の抽象契約（`co_mem`）
           │
           │  複雑な状態空間・機能のサブシステム分解 / 契約と実装の意図的分割
           ▼
[ Tier 2: 分解されたサブコンポーネント (Decomposed Subcomponents) ] ─ (How - Subsystem)
  · Runtime and Interpreter (runtime_vsoc, runtime_loader, runtime_vmmio, interpreter)
  · Runtime Contracts (runtime_plugin_architecture, runtime_observability, jit_abi)
  · Memory Implementation (runtime_memory) — `system_memory` 契約を実装する `system_allocator`/`shm_allocator`（dlmalloc アリーナ）
  · HAL Abstraction (hal_dispatch) — URI Resolver・トランスポート抽象、`{IPCRouter}` 経由のデバイス仲介
  · Logging Subsystem (runtime_logging) — COOS上に常駐するリングバッファロギングタスク、COOSのタスクスケジューリングに依存
  · Syscall Runtime (runtime_syscall) — `fireball_call`、ゲストからのみ呼ばれる vSoC ランタイムの機能
           │
           │  深層コンポーネント・プラットフォーム具象化への分解
           ▼
[ Tier 3: リーフ / プラットフォームコンポーネント (Leaf & Platform Components) ] ─ (How - Leaf / Physical)
  · JIT Extension (jit_compiler, jit_runtime) — Tier 2 Interpreterへ任意接続するネイティブ実行拡張
  · Runtime Plugins (debugger, guest_profiler) — Tier 2 の実行・観測契約を実装する交換可能プラグイン
  · Platform (platform_driver) — Tier 1 printk契約とHAL契約の物理出力実装（UART/SEGGER RTT等）
  · Guest Adapter (libfireball) — WASMゲストへ組み込むWASI／Fireball ABIアダプタ。物理ドライバやCOOSタスクは実装しない

[ Meta: 横断的メタ設計・開発計画 (Cross-cutting / Meta) ] ─ (全Tier横断)
  · Architecture (architecture_overview, document_structure, dependency_resolution, resource_budget_estimation)
  · Plans (roadmap_phase, backlog_list)

[ Specs: 横串物理仕様・規格マトリクス (Cross-cutting Physical Specs & Catalogs) ] ─ (全Tier横断・具象規格、個々のファイルにTierラベルを明示)
  · Specs (wasm_instruction_set, wasm_syntax_semantics, wasi_preview1_abi [Tier3], gdb_rsp_protocol, jit_stencil_catalog)

[ QA: 横断的品質保証・検証記録 (Cross-cutting Quality Evidence) ] ─ (全Tier横断・実行結果と品質証跡)
  · QA (`docs/qa/`: 統合テストシナリオ、検証因子・成果物マトリクス、テスト仕様書、検証データ、テスト実行結果、品質ゲート・ベンチマーク記録)
```

### 1.1 各 Tier の定義と配置ディレクトリ

<!-- traceability: {META_ContractImplSplit} -->

| レイヤー | ディレクトリ | 定義される設計書 | 複雑度・責務の範囲 |
| :--- | :--- | :--- | :--- |
| **Tier 0** | `docs/requires/` | システム要求仕様書 (`requirement_list.md`) | **最上位要求 (Why)**<br>システム全体が満たすべき受入基準・機能要求。 |
| **Tier 1** | `docs/components/tier1_core/`<br>`docs/components/tier1_interface/` | スケジューラ、低層診断出力契約（`printk`）、チャネル通信、システムサービス、ホスト内部のインターフェース契約、IPCルータ、共有静的コンテナ語彙等のコア仕様書 | **粗粒度主要コンポーネント (What)**<br>要求（Tier 0）を直接受け取る。単一仕様書で状態遷移・ポリシーを自己完結して記述可能なシステム要素。契約/実装分割パターン（`{META_ContractImplSplit}`）では抽象契約側を担う。 |
| **Tier 2** | `docs/components/tier2_runtime/` | Runtimeのライフサイクル・Interpreter実行契約・プラグイン構成・Runtimeイベント契約（`runtime_observability.md`）、WASMローダー、vMMIO、メモリマネージャ実装（`runtime_memory.md`）、HAL抽象化層（`hal_dispatch.md`）、ホストコール契約（`runtime_syscall.md`）等のサブコンポーネント仕様書 | **分解されたサブコンポーネント (How - Subsystem)**<br>Tier 1で扱うには状態空間やアルゴリズムが複雑化するため、独立した責務としてブレークダウンされた要素。契約/実装分割パターン（`{META_ContractImplSplit}`）では実装側を担う場合がある。 |
| **Tier 3** | `docs/components/tier3_plugins/`<br>`docs/components/tier3_platform/` | Interpreterへ任意接続するJIT、Debugger、Guest Profiler、ゲスト公開WIT（`interface_wit.md`）、HALドライバ実装（`platform_driver.md`）、ゲストアダプタ（`libfireball.md`）| **詳細リーフ / 物理コンポーネント (How - Leaf)**<br>Tier 2 からさらに責務が切り出された具象コンポーネント、ゲストから見える公開契約、ハードウェア抽象化層の最終物理実装、またはゲストへ組み込むABIアダプタ。 |
| **Specs** | `docs/specs/` | WASM命令セット、WASI Preview 1 ABI、GDB RSP、JITステンシルカタログ等の規格マトリクス | **横串物理規格・具象カタログ (How - Physical Specs)**<br>コンポーネントを横断して統一される具象バイナリ列、ABI、パケット形式、命令セットマトリクス。各ファイル冒頭にアーキテクチャ分類（Tierラベル）を明示する。 |
| **QA** | `docs/qa/` | Tier別のテスト仕様書、検証データ、テスト実行結果、品質ゲート結果、ベンチマーク結果などの横断的品質資料 | **横断的品質保証 (Quality Assurance)**<br>コンポーネントの設計正本や実行可能テストを置き換えず、テスト仕様書と検証データは `tier1_core/` 等のTier別または `specs/` のサブディレクトリへ集約する。実行結果には範囲、環境、成否、未実行項目を記録する。 |
| **Meta** | `docs/architecture/`<br>`docs/plans/` | 全体アーキテクチャ、設計方針、開発計画 | **全Tier横断メタ設計**<br>Hypervisor の機能コンポーネント自体には属さない共通ポリシー・計画。 |

---

## 2. 階層間デコンポジションと依存性ルール

自動検証ツール `spec-integrator` は、本ルールに基づいてコンポーネント間の階層一貫性（Hierarchy Gate）およびトレーサビリティ（Traceability Gate）を検証する。

### 2.1 デコンポジション基準（いつ下位 Tier へ分解するか）

<!-- traceability: {META_ContractImplSplit} -->
1. **単一責務・複雑度制御の原則**: コンポーネントが複数の独立した状態機械・アルゴリズムを持つ場合、単一仕様書に肥大化させず、サブコンポーネントとして分解して Tier を 1 つ下げる。
   - 判定基準は「単一仕様書に自己完結して書けるか」であり、「親から分解された」という記述の有無ではない。vSoC の Loader/vMMIO と Interpreter は Tier 2 のサブコンポーネントとして残す。JIT は Interpreter へ任意接続する Tier 3 プラグインとして、コード生成コア（`jit_compiler.md`）とキャッシュ管理（`jit_runtime.md`）に責務を分ける。Debugger と Profiler も `tier3_plugins/` の交換可能なプラグインとして配置する。
2. **検証可能性（Verification Tractability）の維持**: 形式検証（pyModelChecking等）において状態空間が爆発しない単位に状態遷移モデルを区切る。
3. **親コンポーネントのカプセル化**: 分解元（上位Tier）は、分解先（下位Tier）の内部実装パラメータに依存せず、抽象インターフェースのみで統合する。
4. **契約（Interface / What）と実装（Implementation / How）の意図的分割（`{META_ContractImplSplit}`）**: 上記1〜3とは独立した、意図的な分割基準として、単一コンポーネントが「上位Tierが定義すべき抽象契約（インターフェース仕様、ポリシー、不変条件）」と「下位Tierが担うべき物理実装（具体的なアルゴリズム・データ構造・アロケータ実装）」の双方を含む場合、これらを別ファイル・別Tierへ明示的に分割する。判定基準は「単一仕様書に自己完結して書けるか」（項目1）ではなく、「契約と実装が異なる抽象度を持ち、クリーンアーキテクチャの依存方向規則と準同型にすることで実装詳細の変更が契約に波及しない構造を作れるか」である。 `{META_ContractImplSplit}`
   - 例: メモリマネージャは、パーティション貸与ポリシー・独立ヒープ不変条件という抽象契約（`co_mem`）を Tier 1 Interface（`system_memory.md`）に、`system_allocator`/`shm_allocator` の dlmalloc アリーナ実装を Tier 2（`runtime_memory.md`）に分割する。
   - 例: HAL は、URI Resolver・トランスポート抽象という抽象化層を Tier 2（`hal_dispatch.md`）に、UART/SEGGER RTT 等の物理ドライバ実装を Tier 3（`platform_driver.md`）に分割する。
   - 例: ゲスト側の WASI／Fireball ABI アダプタは、Tier 2 の `runtime_syscall.md` と `hal_dispatch.md` が定義する公開契約を利用する Tier 3（`libfireball.md`）として分離する。これは HAL の物理ドライバ実装とは別のゲスト側アダプタである。

### 2.2 依存方向のルール

<!-- traceability: {META_ContractImplSplit} -->
1. **下り方向の依存（詳細化・具体化）**:
   - 上位 Tier (N) の定義や要求は、下位 Tier (N+1) において具体化（詳細化）される。
   - 下位 Tier は上位 Tier のインターフェースや定数定義を明示的に参照（Refine）して実装する。
2. **上り方向の依存禁止（カプセル化・逆流禁止）**:
   - 上位 Tier (N) が、より下位の Tier (N+1, N+2) の内部具象構造や下位パラメータに直接依存してはならない。
   - 上位コンポーネントが下位の機能を束ねる場合（例: vSoC ハーネス）、必ず定義されたインターフェース（Stateless Interface / Harness）を介して統合すること。
3. **契約/実装分割ペアの参照関係**: `{META_ContractImplSplit}` の契約/実装分割パターンを適用したコンポーネント（例: `components/tier1_interface/system_memory.md` ↔ `components/tier2_runtime/runtime_memory.md`、HAL の抽象化層 ↔ ドライバ実装）では、実装側ファイルが契約側ファイルを冒頭の `<!-- evidence: ... -->` またはトレーサビリティコメントで明示的に参照し、「どの上位契約を実装しているか」を宣言すること。契約側ファイルは実装側の具象データ構造・アロケータ実装詳細を記述しない（項目2の逆流禁止に従う）。

### 2.3 Tier 契約の WIT 化と配置規則

各 Tier の外部公開契約は、Markdown だけで定義せず、対応する Tier の `wit/` 配下に WIT ファイルを置く（`{WIT_Interface_Spec}`）。 <!-- definition: {WIT_Interface_Spec} --> Markdown のコンポーネント設計書は、WIT の型・関数・リソースが表現できない設計意図、事前条件、事後条件、依存関係、検証方法を補足する。契約のシグネチャと型語彙の正本は WIT とする（`{WIT_Common_Types}`）。 <!-- definition: {WIT_Common_Types} -->

| Tier | WIT 契約の対象 | 配置例 |
| :--- | :--- | :--- |
| **Tier 1 Core** | COOS、スケジューラ、ログ等の基盤契約 | [`coos_system_contract.wit`](docs/components/tier1_core/wit/coos_system_contract.wit) |
| **Tier 1 Interface** | IPC ルータ、システムメモリ等のホスト内部契約 | [`ipc_router_contract.wit`](docs/components/tier1_interface/wit/ipc_router_contract.wit)、[`system_memory_contract.wit`](docs/components/tier1_interface/wit/system_memory_contract.wit) |
| **Tier 2 Runtime** | Tier 2と他Tierの間で共有するRuntime契約。内部コンポーネント間だけで使う実装APIは対象外 | [`runtime_vsoc_contract.wit`](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit) |
| **Tier 3 Plugins** | Tier 2 Interpreterを拡張するJIT、およびDebugger、Guest Profiler | 対応する Tier 2 契約を正本として利用し、同じ契約を重複定義しない。Tier 3 固有の外部契約だけ各 Tier の `wit/` に置く |
| **Tier 3 Platform** | ゲスト公開 WIT、ゲストアダプタ、物理ドライバ境界 | [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit)、[`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) |

WIT ファイル名は契約対象と公開方向を表す名前にする。`fireball`、`memory` のように対象が判別できない汎用名は禁止する。複数の契約ファイルを持つコンポーネント設計書は `evidence` ブロックで対象ディレクトリ内の正本ファイル群を参照する。

### 2.4 矛盾が見つかった場合の解決規則（Clean Architecture の依存ルールに基づく）

下位 Tier の文書が、参照・具体化する上位 Tier の文書と矛盾する場合は、**常に上位 Tier 側を正とする**。Clean Architecture では、方針（policy）は内側の層が定義する。詳細（detail）は外側の層が方針に従って実装する。詳細から方針を決めてはならない。

Fireball の Tier 構造では、上位 Tier が粗粒度の方針を示す。下位 Tier は具体化された詳細を記述する。この階層では、矛盾を**下位側の記述誤りまたは追随漏れ**として扱う。上位側を下位側に合わせて書き換えてはならない。

- 矛盾を見つけた場合は、上位 Tier の記述（インターフェース名・シグネチャ・状態モデル・語彙）に下位 Tier 側を合わせて修正する。
- 同一 Tier 内の文書同士が食い違う場合（例: Tier 2 の `runtime_vmmio.md` と `runtime_memory.md`）は上下関係がないため、両者が同じ下位機構（例: 同じ vMMIO アドレス空間）を指しているかを確認し、矛盾なく整合させる。判断がつかない場合は解決を断定せず、両文書に矛盾として明記した上でどちらかの正本化を提案する。
- 「上位 Tier の記述が古い／実装しづらい」という理由で下位 Tier 側の記述を正として上位を書き換えることはしない。上位を変更すべきだとコンポーネント作業者が判断した場合は、それ自体を独立した提案として明示し、黙って下位からの逆流で上書きしない（上り方向の依存禁止の原則に従う）。

---

## 3. ドキュメントの静的チェックルール

各設計書は、システムの一貫性を保つため、以下の静的チェックおよびフォーマットに適合しなければならない。

- **親フォーマット適合**: 文書が直接属するディレクトリから最も近い `FORMAT.md` を適用し、その見出し構成、必須要素、禁止事項に従うこと。コンポーネント設計書は [`FORMAT.md`](docs/components/FORMAT.md)、テスト仕様書は [`FORMAT.md`](docs/qa/FORMAT.md)、要求仕様書は [`FORMAT.md`](docs/requires/FORMAT.md) を正本とする。`architecture_overview.md` は固有のFORMATを持たず、アーキテクチャレビューのTier、責務、依存方向、および一覧・リンク整合性の規則に従う。対象文書の設計意図と親 `FORMAT.md` が一致しない場合は、文書だけを黙ってFORMATへ合わせず、設計意図を確定したうえで `FORMAT.md` を先に改定し、その後に対象文書を準拠させること。
- **キーワードによるトレーサビリティ**: 各文書は、検索で意味が伝わるよう定義・説明の本文に対象語を自然な文章で記述する。定義元は本文または表に定義を置いて同じセクション内に `definition` コメントを付け、他の文書や要求仕様への参照はセクション見出し直下の `traceability` コメントに記録する。キーワード一覧を別ファイルで手作業管理せず、検索用DBは文書本文から構築する。

---

## 4. 特殊キーワードの分類と検証仕様

### 4.1 分類基準と検証時の挙動

| 分類 | 命名規則・識別子 | 定義対象 | 検証時（spec-integrator）の挙動 |
| :--- | :--- | :--- | :--- |
| **メタキーワード (META)** | `{META_[Name]}` | システム横断的な非機能要求、アーキテクチャ設計方針、共通パターン。 | - 階層検証 (`Hierarchy Gate`) の逆流判定から除外される。<br>- LLM as a Judge の意味的監査基準として読み込まれる。 |
| **グローバルキーワード (GLOBAL)** | `{GLOBAL_[Name]}` | システム全体（多数の仕様書）に適用される広域ポリシー、プラットフォーム要件。 | - 各仕様書の単体要求適合性 (`Traceability Gate`) で検証される。 |
| **全体アーキテクチャ (ARCHITECTURE)** | `{ADR_*}` / `{Challenge_*}` / 原則名 | アーキテクチャ判定記録（ADR）、技術課題・制約（Challenge）、およびクリーンアーキテクチャ等の全体設計原則。 | - `requirement_list.md` または設計書で宣言され、下位層での遵守状況が検証される。 |
| **コンポーネント要求 (COMPONENT & GOTCHA)** | 個別要求名 / `{GOTCHA-<COMPONENT>-<連番>}` | Tier 1〜3 の個別コンポーネント（スケジューラ、インタープリタ等）の機能要求、および設計・実装の勘所（GOTCHA）。 | - Traceability Gate による定義元・参照先追跡、およびテスト仕様書との紐付け検証対象となる。 |
| **リンクアンカー (LINK)** | 意味のある連携契約は `{[Name]_Layout}` / `{CPS_*}` / 機構名。意味を持たない純粋リンクだけは `LINK-<連番>`。 | 物理メモリレイアウト整合、低層ディスパッチ規約、内部バイパス・状態連携のための専用リンクアンカー。 | - 定義は各仕様書の本文に置き、定義元セクションに `<!-- definition: &#123;Keyword&#125; -->` を付ける。DocGraph で複数コンポーネント間の構造整合性を機械検証する。 |

---

### 4.2 メタキーワード（共通非機能要件・設計方針）の定義

| キーワード | 説明 |
| :--- | :--- |
| `{META_3TierSeparation}` | 設計複雑度に応じた3階層のデコンポジション（分解）とカプセル化された依存関係管理。 <!-- definition: {META_3TierSeparation} --> |
| `{META_ContractImplSplit}` | 抽象契約（インターフェース仕様・ポリシー・不変条件）を上位Tier、物理実装（アルゴリズム・データ構造・アロケータ実装）を下位Tierへ意図的に分割するデコンポジションパターン。 <!-- definition: {META_ContractImplSplit} --> |
| `{META_ConfigurableSystem}` | ヘッダマクロ定義および `constexpr` 定数により、システムパラメータをコンパイル時に静的確定する。 <!-- definition: {META_ConfigurableSystem} --> |
| `{META_FaultIsolation}` | メモリパーティションにより、コンポーネント間の障害伝播を防止する。 <!-- definition: {META_FaultIsolation} --> |
| `{META_RecoveryStrategy}` | エラーコードの代わりに推奨されるリカバリー動作（Retry/Panic等）を返し、自己修復を促進する。 <!-- definition: {META_RecoveryStrategy} --> |
| `{META_RestrictedPhysicalAccess}` | 物理リソースへのアクセスを許可テーブルで厳格に制限する。 <!-- definition: {META_RestrictedPhysicalAccess} --> |
| `{META_StaticDI}` | 依存先の具象型をハーネス型のメンバ型または型引数として結線し、Concepts等で契約をコンパイル時に検査する静的依存性注入。依存解決に伴う実行時探索・選択・動的ディスパッチを持ち込まない。 <!-- definition: {META_StaticDI} --> |
| `{META_AI_Native_Dev}` | 定型的な実装はLLMを活用し、設計と検証の品質を重視する。 <!-- definition: {META_AI_Native_Dev} --> |
| `{META_ServiceIsWasmResident}` | 「サービス」はWASM上で実行される常駐タスクを指し、HAL・ロギング等のネイティブ常駐基盤機能（サブシステム）とは区別する。 <!-- definition: {META_ServiceIsWasmResident} --> |
| `{META_Risk_Tiering}` | リスクベースの設計階層化。重要度や不確実性に応じて検証レベルを調整する。 <!-- definition: {META_Risk_Tiering} --> |
| `{META_SpecificationFirst}` | 実装に先立ち、形式仕様や契約を定義する開発スタンス。 <!-- definition: {META_SpecificationFirst} --> |
| `{META_ZeroOverhead}` | ゼロコスト抽象化。高性能組み込み向けC++デザイン。 <!-- definition: {META_ZeroOverhead} --> |
| `{META_ZeroCostAbstraction}` | 抽象化のコストを実行時に支払わない。C++非仮想インターフェース等による最適化。 <!-- definition: {META_ZeroCostAbstraction} --> |
| `{META_Static_Resolution}` | 実行時に決定可能な事項はコンパイル時に決定し、オーバーヘッドを最小化する。 <!-- definition: {META_Static_Resolution} --> |
| `{META_CompileTimeValidation}` | 静的な型チェックやconstexprにより、コンパイル時に不正を検知する。 <!-- definition: {META_CompileTimeValidation} --> |
| `{META_NoStdVector}` | 動的な `std::vector` の使用を禁止し、固定長またはカスタムコンテナを使用する。 <!-- definition: {META_NoStdVector} --> |
| `{META_BumpAllocator}` | メモリの断片化を防ぎ、コンパイル時または実行時に高速なメモリ割り当てを行うアロケータ。 <!-- definition: {META_BumpAllocator} --> |
| `{META_FlatMapIndexed}` | ソート済み配列や `fireball::flat_map_view`、二段テーブル等を用いて、順序維持と高速検索を省メモリで実現する。 <!-- definition: {META_FlatMapIndexed} --> |
| `{META_BinarySearch}` | ソート済み配列に対する $O(\log N)$ の高速検索。 <!-- definition: {META_BinarySearch} --> |
| `{META_AccessDictionary}` | データの索引化と、それを用いたランタイムアクセスの最適化。 <!-- definition: {META_AccessDictionary} --> |

---

### 4.3 グローバルキーワード（広域仕様・横断ポリシー）の定義

| キーワード | 説明 |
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

---

### 4.4 キーワードの定義・参照記法規約

中括弧表記のキーワード（`{...}`）について、定義元正本と参照側コンポーネントとで記述箇所を厳格に区別する。キーワードIDの一覧を手作業で管理せず、文書本文から検索・抽出する。

- **定義元（Source of Truth）**: 定義内容を記述する仕様本文または表の中に `&#123;Keyword&#125;` をインラインで記述する。同じセクション内に `<!-- definition: &#123;Keyword&#125; -->` を置き、機械的に識別する。このコメントは定義元の位置情報であり、意味上の定義は本文に置く。各キーワードの宣言は全文書を通じて必ず1箇所とし、0箇所または複数箇所はエラーとする。
- **参照側（Reference / Traceability）**: 上位要求や他コンポーネントを参照・追跡する場合は、セクション見出し直下の HTML コメント `<!-- traceability: &#123;Keyword1&#125; &#123;Keyword2&#125; -->` 内に記述する。参照は複数の文書・セクションにあってよい。本文中に参照目的のキーワード列（例: `関連キーワード: &#123;...&#125;`）をインライン記述してはならない。未定義のキーワードを参照することはエラーとなる。

### 4.5 キーワードとテストケースIDの区別

識別子の記法・採番・範囲参照の規則は[documentation-standards.md](.agents/rules/documentation-standards.md)に従う。

- `&#123;Keyword&#125;` は意味的なトレーサビリティアンカーであり、連番だけの名前を付けない。
- `TEST-<コンポーネント>-<テスト番号>`（例: `TEST-INT-01`、`TEST-MEM-14`、`TEST-JITR-26`）はテスト仕様書のテストケースIDであり、キーワードではない。テスト仕様書では「テストケースID」と明記して、キーワードとの紐づけと区別する。
- `GOTCHA-<COMPONENT>-<連番>` は、実装上の注意点・不変条件を表す説明付きの固有IDとしてのみ許可する。設計理由、注意点、不変条件、および `definition` 宣言は、責務を持つコンポーネント仕様書に置く。テスト仕様書は見出し直下の `traceability` コメントで定義元を参照し、対応する検証条件・期待結果・テストケースを記述する。
- テストケースIDは `TEST-<コンポーネント>-<テスト番号>` とし、キーワードとは別欄で管理する。意味を持たない純粋な文書間リンクだけに `LINK-<連番>` を使う。
- ベンチマークIDは `BENCHMARK-<コンポーネント>-<ID>` とし、テストケースIDとは区別する。
- 要求・ADR・Challenge・コンポーネント仕様の意味キーワードを、参照の都合だけで `LINK-<連番>` に置き換えない。意味を持たない純粋リンクに限り `LINK-<連番>` を使う。

---

## 5. 検証タグとエビデンス（Evidence）の対応体系

各設計書は、タイトル行で検証種別（`{VERIFY_*}`）を明示し、直下に `<!-- evidence: ... -->` コメントブロックを配置して機械検証可能なエビデンスファイルを宣言する。

### 5.1 検証タグとエビデンスの対応表

| 検証タグ | 検証義務の分類 | 必要なエビデンス宣言 (`<!-- evidence: ... -->`) | 検証を実行・判定する Verifier |
| :--- | :--- | :--- | :--- |
| `VERIFY_FORMAL` | 形式検証義務 | 構造・意味論・算術・メモリ安全性は `formal/*.lean`、並行・活性 4 領域（スケジューラ・IPC・割り込み境界・障害隔離）は `formal/*_model.py`（`BACKS` 宣言と `guards=False` 変異検査）を正本とする。現行ゲート互換中は `formal/*_model.py` の宣言も併記する | **Formal Gate** + **Obligation Gate** |
| `VERIFY_WIT` | インターフェース契約義務 | `wit: wit/*.wit`<br>（型安全・物理バイトオフセット・リカバリー戦略） | **WIT Gate** |
| `VERIFY_BENCHMARK` | 定量性能・予算実測義務 | `benchmark: benchmarks/*_bench.py`<br>（計算量 $O(1)/O(\log N)$、レイテンシ実測） | **Evidence Gate** |
| `VERIFY_LLM` | 意味的整合性・ADR監査義務 | LLM as a Judge 判定ログ（さくらインターネット / Qwen 3.6） | **Obligation Gate** |
| *(原則・実装コンポーネント)* | 参照オラクル・実行テスト | `concept: concepts/*_concept.py` または本番テスト。責務上不要な例外と既存参照実装は下記の判定に従う | 対応する実行テスト |
| *(暗黙・全件)* | テスト仕様（振る舞い網羅） | `docs/qa/tier*/` に所有Tier別で配置するテスト仕様書。WASM命令セットの横断仕様は `docs/qa/specs/` に置く | 各コンポーネント設計書の `<!-- evidence: ... -->` にリポジトリルート相対パスで宣言する。テストケースは設計正本から期待結果を導出する。参照シミュレータの実行QAは専用マトリクスで管理し、その合格を製品適合の証拠として扱わない。実装の現在値から期待結果を逆算しない。 |

製品仕様と設計証拠の対応は、[`product_verification_matrix.md`](docs/qa/product_verification_matrix.md)を正本とする。PySimの実行可能QA資産と結果は、[`verification_matrix.md`](experiments/pysim/qa/verification_matrix.md)で別に管理する。PySimの合格は製品適合を証明しない。
Markdownのコンポーネント設計書は、目的、境界、ADR、制約根拠、検証すべき主張、および導出に必要な定理を自然言語で記述する。厳密な構文AST、小ステップ操作的意味論、導出公理的契約、詳細遷移系、形式定理文および証明はWITまたは形式仕様（Lean 4・対象領域のモデル検査）へ置き、Markdown側へ重複記載しない。
evidenceの`implementation`は指定された実装ファイルの実在パスを示す。`benchmark`と`benchmark_record`は測定入口と結果記録を示し、製品APIや対象ハードウェアの資源適合は、それぞれの製品検証で確認する。
通常の実装コンポーネントは、独立したコンセプトコードと実行テストを結び付ける。
次の例外は、同マトリクスが責務と代替証拠を明記した対象に限る。

- 契約だけの文書は、evidenceに`contract-only: true`を宣言する。製品契約のテスト仕様と、参照シミュレータの実行QAを別の証拠として扱う。
- `system_config`は静的設定の正本であり、実行時アルゴリズムを持たない。設定の直接検査と抽象構成モデルを用いる。
- `runtime_vsoc`、`jit_compiler`、`jit_runtime`は、現行x64実装を直接実行するテストと形式モデルを用いる。独立コンセプト層を`N/A`とする理由を各仕様に記述する。
- `runtime_observability`、`guest_profiler`、`libfireball`は、evidenceに指定した参照実装の検証範囲を限定する。参照実装の試験結果は、製品実装との一致や製品適合を主張しない。

実装ファイルが存在するだけでは、コンセプト層の欠落を免除しない。
マトリクスが未実装・未検証とする性質を、別層の成功から検証済みと推定しない。
新しい例外には、責務上不要な理由と代替証拠の対応が必要である。

### 5.2 現行 `pyModelChecking` モデル（`formal/*_model.py`）の責任分担正本表

形式検証では、並行性・活性の 4 領域（スケジューラ、IPC、割り込み境界、サービス障害隔離）を `pyModelChecking` の恒常対象とする。構文論・意味論・算術・メモリ安全性（[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) を含む）は、本番 C23/C++23 コードの実装に先立ち Lean 4 で証明する。現行の全 26 件のモデル検査ファイルと `BACKS` 正本対応は次のとおりである。

| 形式検証モデルファイル | 検証・証明する対象性質 | `BACKS` 正本ドキュメント一覧 |
| :--- | :--- | :--- |
| [`coos_channel_model.py`](docs/components/tier1_core/formal/coos_channel_model.py) *(並行・活性コア)* | - CSP ランデブー・デッドロック不在・二重所有不在<br>- ハンドオフ上限到達後の初期化・末尾再配置・READY 優先復帰<br>- 割り込み世代観測完了とタイマ期限起床 | - `components/tier1_core/os_coos.md`<br>- `components/tier1_core/os_scheduler.md` |
| [`system_config_model.py`](docs/components/tier1_core/formal/system_config_model.py) | - 構成値の実行時変更禁止<br>- 定義済みリソース予算内の構成 | - `components/tier1_core/system_config.md` |
| [`csp_handoff_model.py`](docs/components/tier1_interface/formal/csp_handoff_model.py) *(並行・活性コア)* | - 所有権移譲の二重所有・孤立待機禁止<br>- preflight 拒否時の所有権保全と応答後ブロック解除 | - `components/tier1_interface/ipc_router.md` |
| [`service_fault_isolation_model.py`](docs/components/tier1_interface/formal/service_fault_isolation_model.py) *(並行・活性コア)* | - 再起動時の失敗要求リプレイ禁止<br>- 障害の非伝播とクラッシュサービスの有限回復 | - `components/tier1_interface/system_service.md` |
| [`system_memory_model.py`](docs/components/tier1_interface/formal/system_memory_model.py) | - 共有ブロックの二重所有禁止<br>- 抽象総予算超過禁止・移譲またはロールバック完了 | - `components/tier1_interface/system_memory.md` |
| [`hal_dispatch_contract_model.py`](docs/components/tier2_runtime/formal/hal_dispatch_contract_model.py) | - デバイスアクセスの IPC ルーティング強制<br>- 生ポインタ転送禁止・preflight 拒否保全・操作単位マッピング | - `components/tier2_runtime/hal_dispatch.md` |
| [`interpreter_control_flow_model.py`](docs/components/tier2_runtime/formal/interpreter_control_flow_model.py) | - 注釈済み分岐先 PC 照合・オペランド高さと結果復元<br>- `if` 偽辺の静的 `else`/`end` 先分岐 | - `components/tier2_runtime/interpreter.md` |
| [`interpreter_indirect_call_model.py`](docs/components/tier2_runtime/formal/interpreter_indirect_call_model.py) | - 混在テーブルでの適合要素呼出し<br>- 不適合・範囲外・未初期化の本体未実行トラップと署名照合 | - `components/tier2_runtime/interpreter.md`<br>- `specs/wasm_instruction_set.md` |
| [`interpreter_stack_model.py`](docs/components/tier2_runtime/formal/interpreter_stack_model.py) | - オペランド/ローカル分離・呼出し記述子独立性・結果復帰・分岐復元<br>- 命令幅 `u8` 上界と固定幅命令進行 | - `components/tier2_runtime/interpreter.md`<br>- `components/tier3_plugins/jit_runtime.md` |
| [`loader_verification_model.py`](docs/components/tier2_runtime/formal/loader_verification_model.py) | - 未検証実行禁止・検証の有限確定<br>- 検証失敗時のメモリ完全ロールバック | - `components/tier2_runtime/runtime_loader.md` |
| [`logging_flush_model.py`](docs/components/tier2_runtime/formal/logging_flush_model.py) | - 短書込み破棄と欠落計数・Base64 有界分割・`printk` 復号<br>- 辞書レコード長一致・非ブロッキング記録・有限フラッシュ・割り込み優先 | - `components/tier2_runtime/runtime_logging.md` |
| [`runtime_memory_model.py`](docs/components/tier2_runtime/formal/runtime_memory_model.py) | - 非所有者トラップ・移譲元旧ハンドル拒否<br>- 異種タスクの同一ページ混在禁止 | - `components/tier2_runtime/runtime_memory.md` |
| [`syscall_trap_model.py`](docs/components/tier2_runtime/formal/syscall_trap_model.py) | - ホスト処理中のゲスト再開禁止とハンドラ完了後復帰<br>- `SYS_YIELD` の安全境界待機と再開 | - `components/tier2_runtime/runtime_syscall.md` |
| [`vmmio_mapping_model.py`](docs/components/tier2_runtime/formal/vmmio_mapping_model.py) | - RAM/幅境界・権限検査強制・権限剥奪時の TLB 即時無効化<br>- SHM/DYNAMIC 所有者隔離とアクセス解決確定 | - `components/tier2_runtime/runtime_vmmio.md` |
| [`vsoc_cache_coherency_model.py`](docs/components/tier2_runtime/formal/vsoc_cache_coherency_model.py) | - SHM 剥奪時の古いトレース無効化・世代単調増加<br>- キャッシュローテーション有界性・ダーティ状態有限フラッシュ・重複コンパイル抑止 | - `components/tier2_runtime/runtime_vsoc.md`<br>- `components/tier3_plugins/jit_compiler.md`<br>- `components/tier2_runtime/runtime_memory.md` |
| [`vsoc_state_model.py`](docs/components/tier2_runtime/formal/vsoc_state_model.py) | - JIT 実行と割り込み処理の競合不在<br>- ループ後方分岐しきい値での COOS 協調境界復帰 | - `components/tier2_runtime/runtime_vsoc.md`<br>- `components/tier2_runtime/interpreter.md` |
| [`interrupt_boundary_model.py`](docs/components/tier3_platform/formal/interrupt_boundary_model.py) *(並行・活性コア)* | - ISR によるタスク状態直接更新の禁止<br>- 割り込みイベントのスケジューラ境界到達保証 | - `components/tier3_platform/platform_driver.md` |
| [`wit_resource_lifecycle_model.py`](docs/components/tier3_platform/formal/wit_resource_lifecycle_model.py) | - 破棄済みリソース操作禁止・受理済み割り込みの COOS 境界後 vIRQ 配送<br>- 拒否割り込み非配送・仮想割り込みと WASI pollable の分離 | - `components/tier3_platform/interface_wit.md` |
| [`guest_profiler_model.py`](docs/components/tier3_plugins/formal/guest_profiler_model.py) | - 関数境界ログの辞書符号化一致<br>- enter/exit 順序の保存 | - `components/tier3_plugins/guest_profiler.md` |
| [`jit_cache_model.py`](docs/components/tier3_plugins/formal/jit_cache_model.py) | - 3 面キャッシュ・Oldest 非標的・記述子容量と後続 PC 厳密照合<br>- 抽象 W^X・キャッシュ活性・ダングリングチェイン不在・再試行抑止・エイジング安全 | - `components/tier3_plugins/jit_compiler.md`<br>- `components/tier3_plugins/jit_runtime.md`<br>- `components/tier2_runtime/runtime_memory.md` |
| [`jit_hotspot_model.py`](docs/components/tier3_plugins/formal/jit_hotspot_model.py) | - 先頭判定要求・補助継続と制御区間および JIT 単独実行での非記録<br>- Event Sink 独立・境界履歴解析・近似通知・無効時無割当と破棄解放 | - `components/tier3_plugins/jit_runtime.md` |
| [`jit_loop_chain_model.py`](docs/components/tier3_plugins/formal/jit_loop_chain_model.py) | - 循環チェインウォーク有限性・distinct body 数有界・ループ yield 到達<br>- 未成立分岐非計数・後方分岐単一計上・退役時残留リンク不在 | - `components/tier3_plugins/jit_runtime.md`<br>- `components/tier3_plugins/jit_compiler.md`<br>- `components/tier2_runtime/jit_abi.md` |
| [`jit_trace_execution_model.py`](docs/components/tier3_plugins/formal/jit_trace_execution_model.py) | - 直線連結実行計数の漏れ防止・非実行操作の非計数<br>- カウンタ飽和保持と退役時実行記録の保存 | - `components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md` |
| [`wasi_lifecycle_model.py`](docs/specs/formal/wasi_lifecycle_model.py) | - 無効 FD への I/O 拒否<br>- `proc_exit` 後のゲスト復帰禁止 | - `specs/wasi_preview1_abi.md` |
| [`wasm_bulk_memory_model.py`](docs/specs/formal/wasm_bulk_memory_model.py) | - OOB `memory.copy` の部分変更禁止・リニア空間での vDMA 不使用・vDMA 可視化前復帰禁止<br>- `0xFC 0..7` 飽和変換の端値規則と無トラップ完了 | - `specs/wasm_instruction_set.md`<br>- `components/tier2_runtime/interpreter.md`<br>- `components/tier2_runtime/runtime_vsoc.md` |
| [`wasm_control_flow_model.py`](docs/specs/formal/wasm_control_flow_model.py) | - `end` によるラベルスタックアンダーフロー禁止<br>- 未宣言ラベルへの分岐禁止 | - `specs/wasm_instruction_set.md` |
