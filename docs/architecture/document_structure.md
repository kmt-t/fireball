# Fireball ドキュメント体系定義書 (Document Structure & Metadata)

<!-- traceability: {META_AI_Native_Dev} {VERIFY_LLM} -->

この文書は `docs/**` における階層構造（Tier）、メタキーワード、トレーサビリティの正本である。下位文書で表記が揺れた場合はこの文書を優先する。

本ドキュメントは、Fireball プロジェクトにおける設計書の配置ルール、**設計複雑度（Complexity）に基づくシステム分解階層（Decomposition Tiers）**の定義、およびドキュメント間の一貫性検証のための依存性ルールを定義する。 `{META_AI_Native_Dev}`

---

層ベースプログラミングの設計理論（[`sheaf_design.md`](docs/architecture/sheaf_design.md)） は Meta に置き、複数の責務を接続できる条件と推論の限界を扱う。領域の分割は既存の Tier を横断できる。個々の契約は所有コンポーネント、複数の契約を同時に観測する条件は結合試験仕様（[`integration_test_scenarios.md`](docs/qa/integration_test_scenarios.md)）を正本とする。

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
  · Runtime and Interpreter (runtime_vsoc, runtime_loader, runtime_vmmio, interpreter, interpreter_annotations, rpn_expression)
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
  · Architecture (architecture_overview, document_structure, dependency_resolution, resource_budget_estimation, sheaf_design)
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
| **Tier 2** | `docs/components/tier2_runtime/` | Runtimeのライフサイクル・Interpreter実行契約（`interpreter.md`、`interpreter_annotations.md`、`rpn_expression.md`）・プラグイン構成・Runtimeイベント契約（`runtime_observability.md`）、WASMローダー、vMMIO、メモリマネージャ実装（`runtime_memory.md`）、HAL抽象化層（`hal_dispatch.md`）、ホストコール契約（`runtime_syscall.md`）等のサブコンポーネント仕様書 | **分解されたサブコンポーネント (How - Subsystem)**<br>Tier 1で扱うには状態空間やアルゴリズムが複雑化するため、独立した責務としてブレークダウンされた要素。契約/実装分割パターン（`{META_ContractImplSplit}`）では実装側を担う場合がある。 |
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
- **型付きリンクの試行**　[`sheaf_design.md`](docs/architecture/sheaf_design.md) §3.4（リンクから検証義務を作る）に従い、IPC の受信選択では参照節の `traceability` の直後に一行の `obligation` コメントを置く。`source` は定義キーワード、`relation` は保存関係、`target` は WIT 操作、`scope` は照合する条件、`property` はモデルの命題、`tests` は受入条件を指す。型や状態表の複製、手書きの合格宣言は置かない。現在機械判定する関係はこの事例の `preserves` に限り、仕様照合の監査台帳で使う関係区分（`spec-code-audit` の [`SKILL.md`](.agents/skills/spec-code-audit/SKILL.md)）とは別用途である。
- **キーワードによるトレーサビリティ**: 各文書は、検索で意味が伝わるよう定義・説明の本文に対象語を自然な文章で記述する。定義元は本文または表に定義を置いて同じセクション内に `definition` コメントを付け、他の文書や要求仕様への参照はセクション見出し直下の `traceability` コメントに記録する。キーワード一覧を別ファイルで手作業管理せず、検索用DBは文書本文から構築する。

---

## 4. 特殊キーワードの分類と検証仕様

### 4.1 分類基準と検証時の挙動

| 分類 | 命名規則・識別子 | 定義対象 | 検証時（spec-integrator）の挙動 |
| :--- | :--- | :--- | :--- |
| **メタキーワード (META)** | `{META_[Name]}` | システム横断的な非機能要求、アーキテクチャ設計方針、共通パターン。 | - 階層検証 (`Hierarchy Gate`) の逆流判定から除外される。<br>- LLM as a Judge の意味的監査基準として読み込まれる。 |
| **グローバルキーワード (GLOBAL)** | `{GLOBAL_[Name]}` | システム全体（多数の仕様書）に適用される広域ポリシー、プラットフォーム要件。 | - 各仕様書の単体要求適合性 (`Traceability Gate`) で検証される。 |
| **全体アーキテクチャ (ARCHITECTURE)** | `ADR-<NAME>-<NN>` / `{Challenge_*}` / 原則名 | アーキテクチャ判定記録（ADR）、技術課題・制約（Challenge）、およびクリーンアーキテクチャ等の全体設計原則。 | - `requirement_list.md` または設計書で宣言され、下位層での遵守状況が検証される。 |
| **コンポーネント要求 (COMPONENT & GOTCHA)** | 個別要求名 / `{GOTCHA-<COMPONENT>-<連番>}` | Tier 1〜3 の個別コンポーネント（スケジューラ、インタープリタ等）の機能要求、および設計・実装の勘所（GOTCHA）。 | - Traceability Gate による定義元・参照先追跡、およびテスト仕様書との紐付け検証対象となる。 |
| **リンクアンカー (LINK)** | 意味のある連携契約は `{[Name]_Layout}` / `{CPS_*}` / 機構名。意味を持たない純粋リンクだけは `LINK-<連番>`。 | 物理メモリレイアウト整合、低層ディスパッチ規約、内部バイパス・状態連携のための専用リンクアンカー。 | - 定義は各仕様書の本文に置き、定義元セクションに `definition` コメント（対象キーワード名）を付ける。DocGraph で複数コンポーネント間の構造整合性を機械検証する。 |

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

- **定義元（Source of Truth）**: 定義内容を記述する仕様本文または表の中に `{Keyword}` をインラインで記述する。同じセクション内に `definition` コメント（対象キーワード名）を置き、機械的に識別する。このコメントは定義元の位置情報であり、意味上の定義は本文に置く。各キーワードの宣言は全文書を通じて必ず1箇所とし、0箇所または複数箇所はエラーとする。
- **参照側（Reference / Traceability）**: 上位要求や他コンポーネントを参照・追跡する場合は、セクション見出し直下の HTML コメント `<!-- traceability: {Keyword1} {Keyword2} -->` 内に記述する。参照は複数の文書・セクションにあってよい。本文中に参照目的のキーワード列（例: `関連キーワード: {...}`）をインライン記述してはならない。未定義のキーワードを参照することはエラーとなる。

### 4.5 キーワードとテストケースIDの区別

識別子の記法・採番・範囲参照の規則は[documentation-standards.md](.agents/rules/documentation-standards.md)に従う。

- `{Keyword}` は意味的なトレーサビリティアンカーであり、連番だけの名前を付けない。
- `TEST-<コンポーネント>-<テスト番号>`（例: `TEST-INT-01`、`TEST-MEM-14`、`TEST-JITR-26`）はテスト仕様書のテストケースIDであり、キーワードとは別欄で管理する。テスト仕様書では「テストケースID」と明記して区別する。
- `GOTCHA-<COMPONENT>-<連番>` は、実装上の注意点・不変条件を表す説明付きの固有IDとしてのみ許可する。設計理由、注意点、不変条件、および `definition` 宣言は、責務を持つコンポーネント仕様書に置く。テスト仕様書は見出し直下の `traceability` コメントで定義元を参照し、対応する検証条件・期待結果・テストケースを記述する。
- ベンチマークIDは `BENCHMARK-<コンポーネント>-<ID>` とし、テストケースIDとは区別する。
- 要求・ADR・Challenge・コンポーネント仕様の意味キーワードは置き換えず、意味を持たない純粋な文書間リンクに限り `LINK-<連番>` を使う。

---

## 5. 検証タグとエビデンス（Evidence）の対応体系

各設計書は、タイトル行で検証種別（`{VERIFY_*}`）を明示し、直下に `<!-- evidence: ... -->` コメントブロックを配置して機械検証可能なエビデンスファイルを宣言する。

### 5.1 検証タグとエビデンスの対応表

| 検証タグ | 検証義務の分類 | 必要なエビデンス宣言 (`<!-- evidence: ... -->`) | 検証を実行・判定する Verifier |
| :--- | :--- | :--- | :--- |
| `VERIFY_FORMAL` | 形式検証義務 | §5.2 の対象は `formal:` にモデルを宣言し、モデルの `BACKS` から設計書へ戻れるようにする。Lean の証明は設計書 §7 からファイルと定理名で参照する | **Evidence Gate** で宣言を検査。証明とモデル検査は [check-src.sh](tools/scripts/check-src.sh)（`-g formal`） |
| `VERIFY_WIT` | インターフェース契約義務 | `wit: wit/*.wit`<br>（型安全・物理バイトオフセット・リカバリー戦略） | **WIT Gate** |
| `VERIFY_BENCHMARK` | 定量性能・予算実測義務 | `benchmark` に Python または TS の計測入口を指定<br>（計算量 $O(1)/O(\log N)$、レイテンシ実測） | **Evidence Gate** |
| `VERIFY_LLM` | 意味的整合性・ADR監査義務 | LLM as a Judge 判定ログ（`spec-integrator.yaml` で設定した `cloud_decision` / `cloud_chat` / `local` / `strata` 等。運用は [`README.md`](tools/README.md) 正本） | **Obligation Gate** |
| *(実装コンポーネント)* | 期待結果の独立性と実行経路の確認 | テスト仕様から期待結果の根拠と実行テストを追跡する。既存の Python 概念コードを使う間は `concept:` に宣言する | 対応する実行テスト |
| *(暗黙・全件)* | テスト仕様（振る舞い網羅） | `docs/qa/tier*/` に所有Tier別で配置するテスト仕様書。WASM命令セットの横断仕様は `docs/qa/specs/` に置く | 各コンポーネント設計書の `<!-- evidence: ... -->` にリポジトリルート相対パスで宣言する。テストケースは設計正本から期待結果を導出する。参照シミュレータの実行QAは専用マトリクスで管理し、その合格を製品適合の証拠として扱わない。実装の現在値から期待結果を逆算しない。 |

#### 正本の分担

一つの主張につき、次の区分で定義の置き場所を決める。他の文書は利用条件と参照先を示し、定義や証明手順を転記しない。

| 確認すること | 正本と照合方法 |
| --- | --- |
| 何を、なぜ保証するか | 要求は [requirement_list.md](docs/requires/requirement_list.md)。設計書は責務、境界、前提、観測可能な結果、制約根拠、ADR と検証すべき主張を示す。 |
| 境界を何が通るか | WIT に公開操作・共有型・エラー型を置く。設計書はその操作の成立条件と失敗時の保証を示す。 |
| 一つの操作が何を保存するか | Lean 4（`experiments/lean4/`）に構文、計算可能な遷移、操作的意味論、算術・容量・所有権・メモリ安全性の定義と証明を置く。実装に委ねた仮定は試験の照合項目に戻す。 |
| 操作の順序により何が起こり得るか | §5.2 の並行・活性モデルに状態、遷移、環境・公平性の仮定、CTL/LTL の性質を置く。有限モデルの範囲と、ガードを外すと破れる性質を示す。 |
| 実際にどの経路を通ったか | テスト仕様の事例ごとに、独立に導いた期待結果と TS 参照実装（`experiments/tssim/`）等の観測を照合する。製品 API、実機の資源制約と性能は製品側で別に検証する。 |

同じ機構に局所の保存則と並行・活性の性質がある場合は、両者の接点となる事象と観測値を設計書 §7 で対応付ける。例えば IPC では移譲先の正当性を Lean で扱い、待機解除に至る経路をモデルで調べる。片方の成立から他方を推定しない。

#### Python 概念コードの扱い

独立した Python 概念コードの新設・維持は必須としない。既存の `concepts/*_concept.py` は、次の条件を満たしたものから外せる。§5.2 のモデルと検査ツールは対象外である。

1. コードが担う主張、境界例、反例、観測点を洗い出す。現行の主張は仕様・WIT・該当する定理やモデルへ、例はテスト仕様のケース ID へ対応付ける。不要になった前提には理由を残す。
2. 仕様から計算した値、Lean の実行可能な定義、独立した処理系などを根拠に、対応する実行試験で正常時と失敗時を区別できることを確認する。実装自身の出力を期待値に流用しない。未移行の検証があれば対応するコードを残す。
3. 共有先、import、照合ツール、変異検査の依存を移し、対象試験を再実行する。最後の利用箇所を外す変更でファイル、証拠宣言、逆参照、試験仕様、[product_verification_matrix.md](docs/qa/product_verification_matrix.md) をそろえる。

マトリクスは設計書と成果物の対応を管理する。`contract-only: true` は契約だけを所有する場合に使う。概念コードの有無でこの区分を変えない。`implementation` は実装ファイル、`benchmark` と `benchmark_record` は測定入口と結果記録を示す。

### 5.2 現行 `pyModelChecking` モデル（`experiments/model_checking/models/*_model.py`）の責任分担正本表

モデル検査は次の 4 領域を対象とする。通常モデルで性質を検査し、`guards=False` の変異モデルで対応する違反状態への到達を確認する。§5.1 の Lean の証明義務（[wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) を含む）は本番 C23/C++23 コードの実装に先立ち満たす。

| 形式検証モデルファイル | 検証・証明する対象性質 | `BACKS` 正本ドキュメント一覧 |
| :--- | :--- | :--- |
| [`coos_channel_model.py`](experiments/model_checking/models/coos_channel_model.py) *(スケジューラ・並行コア)* | - CSP ランデブー・デッドロック不在・二重所有不在<br>- ハンドオフ上限到達後の初期化・末尾再配置・READY 優先復帰<br>- 割り込み世代観測完了とタイマ期限起床 | - `components/tier1_core/os_coos.md`<br>- `components/tier1_core/os_scheduler.md` |
| [`csp_handoff_model.py`](experiments/model_checking/models/csp_handoff_model.py) *(IPC・所有権移譲)* | - 所有権移譲の二重所有・孤立待機禁止<br>- preflight 拒否時の所有権保全と応答後ブロック解除 | - `components/tier1_interface/ipc_router.md` |
| [`service_fault_isolation_model.py`](experiments/model_checking/models/service_fault_isolation_model.py) *(サービス障害隔離)* | - 再起動時の失敗要求リプレイ禁止<br>- 障害の非伝播とクラッシュサービスの有限回復 | - `components/tier1_interface/system_service.md` |
| [`interrupt_boundary_model.py`](experiments/model_checking/models/interrupt_boundary_model.py) *(割り込み境界)* | - ISR によるタスク状態直接更新の禁止<br>- 割り込みイベントのスケジューラ境界到達保証 | - `components/tier3_platform/platform_driver.md` |
