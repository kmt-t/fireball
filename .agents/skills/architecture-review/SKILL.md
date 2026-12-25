---
name: architecture-review
description: architecture_overview.md の Tier 分類、責務境界、依存方向、契約配置、不要な責務・経路の追加、コンポーネント一覧とリンク整合性を監査するときに使う。
---

# Architecture Review

本スキルは [`architecture_overview.md`](../../../docs/architecture/architecture_overview.md) を構造の正本として監査する。個別アルゴリズム、ABI、形式モデル、実装品質は対象外とする。

## 目的

レビューの目的は、Tier 分類、責務、依存方向、契約配置、一覧・図・リンクの一致を確認することである。責務と経路の必要性も評価する。概要書に下位仕様の詳細が重複していれば指摘する。

## 対象

対象は `architecture_overview.md`、`document_structure.md`、各 Tier のコンポーネント一覧と概要書から参照されるリンク先である。下位の形式検証、概念コード、テスト仕様は、リンクと境界の確認に必要な範囲だけ読む。

## 手順

### 1. 範囲と証拠の確認

`document_structure.md` で Tier と契約配置の規則を確認し、以下の収集結果を実ファイルと突合する。

```bash
node .agents/skills/architecture-review/scripts/collect_arch_context.ts --json
```

収集結果には Tier 別一覧、図のノード、概要書のリンク、解決できないリンクが含まれる。

### 2. 責務と経路の必要性

概要書の責務・経路・契約を `docs/requires/requirement_list.md` と下位の正本へ対応付ける。未結線の既存機構と、新しい責務・経路が必要な問題を分け、既存機構で解決できる不要な責務・経路の追加を指摘する。下位仕様はこの判定に必要な範囲を確認し、個別アルゴリズムやABIの適否は component-review で扱う。

複数の実行主体が同じ出力先を借りる箇所では、発行元を区別できる最後の境界を図と配線から特定する。誰が公開を確定し、誰が候補の作用を各利用者に振り分けるかを追う。依存方向が正しくても、帰属を判定する前に区別が失われる経路は指摘する。

### 3. 構造と正本分担の照合

[architecture review rubric](references/architecture_review_rubric.md) の全評価軸を適用し、自然言語仕様と形式仕様（WIT・Lean 4・4 領域モデル検査）間の正本分担と重複排除を確認する。

## チェックリスト

ルーブリックの全評価軸を確認する。

- Tier、契約と実装の配置を文書階層の正本と照合する。
- 責務、依存方向、図の辺を各コンポーネント文書の根拠と照合する。
- Tier 表、図、一覧、WIT、Markdown リンクが同じ構成を示すか確認する。
- 下位仕様を概要書に重複させていないか確認する。
- 自然言語仕様（目的・境界・ADR・主張と必要定理）と形式仕様（WIT・Lean 4・対象領域のモデル検査）の正本分担が保たれているか確認する。

重複を見つけた場合は正本を特定し、重複側に置く参照先を示す。

## 結果

各指摘を CRITICAL / MAJOR / MINOR（ルーブリック §2 定義）に分類し、根拠ファイル・行・責務と経路の必要性判定・総合判定（PASS / CONDITIONAL / FAIL）・未確認範囲と追加調査事項を報告した時点でレビュー完了とする。修正案には必要性の再確認を適用する。
