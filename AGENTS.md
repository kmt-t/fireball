# Fireball プロジェクトガイド

## 正本

- `docs/requires/requirement_list.md`: 要求仕様の正本
- `docs/architecture/document_structure.md`: 文書階層、メタキーワード、traceability の正本
- `docs/plans/backlog_list.md`: 現在の作業単位
- `docs/plans/roadmap_phase.md`: 全体フェーズ
- `docs/components/**`: コンポーネント設計書（Tier 1〜3、自然言語の境界・ADR・主張・必要定理）
- `docs/components/<tier>/wit/**`: 境界契約・共有型の正本（WIT）
- `experiments/lean4/**`・`experiments/model_checking/models/**`: 形式仕様・証明（Lean 4、および並行・活性 4 領域の `pyModelChecking`）
- `.agents/rules/**`: 開発・設計・言語・文書・検証ルールの正本
- `.agents/skills/**`: 専門レビュー・最適化・剪定スキル
- `tools/README.md`: 検証コマンド・品質ゲート・専門レビュー使い分けの正本
- キーワード定義宣言と参照コメント: 各仕様・設計文書内に置くトレーサビリティ情報

## 作業方針

- タスク開始前に、関連する `.agents/rules/**` と `.agents/skills/**` を確認し、それに沿って作業する。言語・文書・検証のルールは対象ファイルを読んだときに自動で読み込まれる。新規ファイルだけを作る場合など、読み込まれていないときは自分で読む。
- 同じ事実は一箇所だけに書く（単一の正本）。詳細は `.agents/rules/development-policy.md` と `.agents/rules/documentation-standards.md` に従う。
- 仕様の追加・改定・レビューでは、`docs/requires/requirement_list.md` と既存機構・既存経路に照らして必要性を確認し、既存機構で解決できる問題に不要な仕様や経路を足さない。
- 迷ったら `docs/plans/backlog_list.md` と `docs/plans/roadmap_phase.md` を確認する。
- 仕様を決める前に、関係する仕様書（`docs/requires/requirement_list.md` と `docs/components/**`）を読み、根拠とした要求と仕様の箇所を書く。
- 判断を仰ぐ前に自分で調べ、調べた事実、選択肢、推奨を説明してから判断を仰ぐ。
- 作業を開始する前に、まず案（方針・選択肢・トレードオフ）を提示してユーザーの合意を得てから実装やファイル編集に着手する。
- 不具合や規約違反を報告する前に、要求、仕様、実装の順で確認する。検査器の出力だけで違反と断定しない。仕様の誤りが疑われる場合は、仕様も実装も直さずユーザーに判断を仰ぐ。分類と書式は `.agents/skills/issue-report/SKILL.md` に従う。
- 仕様変更時は `docs/components/`、`docs/requires/`、WIT・形式仕様（Lean 4 / 対象領域のモデル検査）を同じ変更単位で整合させ、`docs/architecture/document_structure.md` に従って文書間の紐付け（definition と traceability）を保つ。
- 日常の検証はコスト 0 のローカル検証のみとし、回帰テストは変更ファイルと直接関係する範囲に絞る。具体的な検証コマンドは `tools/README.md` を参照し、LLM 監査はユーザー明示指示時のみ実行する。
