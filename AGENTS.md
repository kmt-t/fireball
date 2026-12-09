# Fireball プロジェクトガイド

## 正本

- `docs/requires/requirement_list.md`: 要求仕様の正本
- `docs/architecture/document_structure.md`: 文書階層、メタキーワード、traceability の正本
- キーワード定義宣言と参照コメント: 各仕様・設計文書内に置くトレーサビリティ情報
- `docs/plans/backlog_list.md`: 現在の作業単位
- `docs/plans/roadmap_phase.md`: 全体フェーズ
- `docs/components/**`: コンポーネント設計書（Tier 1〜3、自然言語の境界・ADR・主張・必要定理）
- `docs/components/<tier>/wit/**`: 境界契約・共有型の正本（WIT）
- `docs/components/<tier>/formal/**`・`docs/specs/formal/**`: 形式仕様・証明（Lean 4、および並行・活性 4 領域の `pyModelChecking`）
- `.agents/rules/**`: 開発・設計ルール
- 同じ事実は一箇所だけに書く（単一の正本）。詳細は `.agents/rules/development-policy.md` と `.agents/rules/documentation-standards.md` の §1.2。
- `tools/README.md`: 検証入口（spec-integrator パイプライン）

## 作業前に読むもの

- タスク開始前に、その作業の方針・開発プロセス・手順・ゲート条件がスキル（`.agents/skills/**`）やルール（`.agents/rules/**`）に書かれていないか必ず確認し、それに沿って作業する。
- 変更前に関連する既存ルール（`.agents/rules/**`）を読む。
- 仕様の追加・改定・レビューでは、`docs/requires/requirement_list.md` と既存機構・既存経路に照らして必要性を確認し、既存機構で解決できる問題に不要な仕様や経路を足さない。
- 迷ったら `docs/plans/backlog_list.md` と `docs/plans/roadmap_phase.md` を確認する。
- 仕様を決める前に、関係する仕様書（`docs/requires/requirement_list.md` と `docs/components/**`）を読む。決めた内容には、根拠とした要求と仕様の箇所を書く。
- 判断を仰ぐ前に、自分で調べる。調べた事実、選択肢、推奨を説明してから判断を仰ぐ。
- 作業を開始する前に、まず案（方針・選択肢・トレードオフ）を提示してユーザーの合意を得てから実装やファイル編集に着手する。
- 仕様変更時は `docs/components/`、`docs/requires/`、WIT・形式仕様（Lean 4 / 対象領域のモデル検査）を同じ変更単位で整合させる。
- 仕様、計画、検証に触れる変更では、`docs/architecture/document_structure.md` に従って、文書間の紐付け（definition と traceability）を保つ。
- ルールの再掲は `GLOBAL` / `LOCAL` のスコープ差がある場合のみ意図的とみなす。

## 主要ルール

- コンパイラは Clang 17+ 必須（`[[clang::musttail]]` による直接末尾呼び出し最適化前提、GCC/MSVC非サポート）。言語標準は C23/C++23 とする（C++20 コルーチン機能を含む）。
- C++ は 2 スペース、100 桁、snake_case を基本にする。本番 `inc/`・`src/` は関数単位の複雑度上限（CCN <= 15・NLOC <= 100、allowlist 原則禁止）と 20 KSLOC 制約を守る。
- 公開 API は `fireball` 名前空間に置く。
- ヘッダは `.hxx`、C++ は `.cxx`、C は `.c` を使う。
- 組み込みコードでは `malloc` / `free` / `realloc` / `calloc` および通常の `new` / `delete` を禁止し、placement/in-place `new` とプロジェクトで提供する独自ヒープ API・独自コンテナを許可する。標準の動的 STL コンテナは、システム提供アロケータを使用していても禁止する。
- Python（凍結済み参照シミュレータ・概念コード・モデル検査・テスト）は `typing.Any` を完全禁止し、具体型・代数的データ型を用いる。
- `experiments/pysim/` は凍結された差分検証オラクルとして扱い、不変条件・境界・契約違反は `assert` で即時検出する。テストは代理指標だけでなく状態・副作用を直接 `assert` し、テスト自身の `AssertionError` を捕捉して成功扱いにしない。
- pysim の製品コードはTier依存方向を厳守し、ランタイム固有処理をCOOS・IPC等の汎用層へimportしない。Tierと対象ファイルの対応は `spec-integrator.yaml` の `pysim_imports` を正本とし、`powershell tools/check-src.ps1 -group pysim` の `spec-integrator` 検査でローカルimportの解決先と依存方向を検査する。
- ドキュメント本文は日本語（自然言語・一文一義・常体徹底）、コード名・API 名・キーワード・URI は英語。ルートの `README.md` は読者向け案内文書として英語で記述する。コンポーネント設計書には目的・境界・ADR・制約と、導出・検証すべき「主張」および「必要な定理」を自然言語で示し、厳密な構文・意味論モデル・型定義は形式仕様（WIT / Lean 4 / モデル検査）を正本として重複を排除する。
- 複雑な動的アルゴリズムの図は、責務重視＝シーケンス図（`sequenceDiagram`）、手順重視＝アクティビティ図（`flowchart TD`）とする。
- 形式検証は役割を分離する：構造・意味論（WASM/RPN 小ステップ操作的意味論と導出公理的契約 `{Pre} op {Post}`）・算術・メモリ安全性は Lean 4（Mathlib 非依存・`sorry` 禁止・標準公理のみ）、スケジューラ・IPC・割り込み境界・サービス障害隔離の並行・活性検証は `pyModelChecking`（Kripke 構造・CTL/LTL、`guards=False` 変異検査必須）を用いる。

## 検証・フォーマット

- 具体的な検証コマンドは `tools/README.md` を正本とする。
- **回帰テストは関係あるファイルのみに絞る**：変更したファイルおよび直接関連する単体テスト・概念コード・証明のみを実行する。
- **自動フォーマット（コミット前実行）**：
  - ドキュメント: `powershell tools/format-doc.ps1` (Linux/WSL: `./tools/format-doc.sh`)
  - ソースコード: `powershell tools/format-src.ps1 -group <cpp|python|concepts|formal|pysim|all>` (Linux/WSL: `./tools/format-src.sh -g <group>`)
- **静的チェック・品質ゲート・サボり検証（コスト0）**：
  - ドキュメント (8大ゲート): `powershell tools/check-doc.ps1` (Linux/WSL: `./tools/check-doc.sh`)
  - ソースコード (規約・サボり・テスト): `powershell tools/check-src.ps1 -group <cpp|python|concepts|formal|pysim|all>` (Linux/WSL: `./tools/check-src.sh -g <group>`)
- **ドキュメントDB構築・キーワード抽出**：
  - Windows: `powershell tools/build.ps1`
  - Linux/WSL: `./tools/build.sh`
- **クラウド LLM 監査（API 課金、ユーザー明示指示時のみ）**：
  - 単語揺れ検査: `powershell tools/llm-word.ps1`（高速静的版: `-quick`）
  - キーワードリスク評価: `powershell tools/risk.ps1`
  - 単体ドキュメントレビュー: `powershell tools/llm-single-review.ps1 -file <path>`
  - 高リスク島レビュー: `powershell tools/llm-keyword-review.ps1`
  - LLM 判定義務（VERIFY_LLM）の履行（Obligation Gate、判定をハッシュ固定してDB永続化）: `powershell tools/llm-judge.ps1`

## エージェント入口

- エージェント共通のルール正本は `AGENTS.md` および `.agents/rules/**`。
- ドキュメント品質の検証入口と品質ゲートは `tools/README.md` を参照。
- 最上位アーキテクチャレビュースキル（責務・経路の必要性、Tier分類、依存方向、契約配置、自然言語/形式仕様分担、一覧とリンクの整合性）は `.agents/skills/architecture-review/` を参照。
- コンポーネントレビュースキル（仕様の必要性と既存機構への適合、自然言語＋形式仕様→証明・参照オラクル・テスト/最小C++23の垂直整合）は `.agents/skills/component-review/` を参照。
- 本番 C23/C++23 コードレビュースキル（仕様・形式契約整合、組込みメモリ/言語規約、RAM/ROM 予算、CCN/NLOC・Tier 境界）は `.agents/skills/cpp-production-review/` を参照。
- pysim ソースコードレビュースキル（凍結参照オラクルの組込み C++ 移植性・型・メモリ・計算量・Tier 境界）は `.agents/skills/pysim-review/` を参照。
- pysim 計測・最適化スキル（Intel VTune / AMD uProf・ターゲット資源予算）は `.agents/skills/pysim-optimization/` を参照。
- 実験剪定スキル（要求を保全したまま、不要になった実装の都合・旧記録・後方互換・廃止仕様の削除）は `.agents/skills/experiment-pruning/` を参照。
