# 検証・開発ツールの使い分け

この文書は、変更内容に応じた検証方法と実行入口を示す。コマンドの詳細なオプションと各ゲートの検査項目は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

## 正本の分担

| 情報 | 正本 | 役割 |
| :--- | :--- | :--- |
| 開発・実装上の必須条件 | [開発ルール](../.agents/rules/development-policy.md)、各コーディングルール | 守るべき条件を定める。 |
| 検証の反パターン | [verification-antipatterns](../.agents/rules/verification-antipatterns.md) | 証拠のない検証、恒真アサーション、未結線テストなどを防ぐ。 |
| コード設計の原則 | [code-design-principles](../.agents/rules/code-design-principles.md) | 確定情報の再判定、分岐結果の読み直し、状態の重複、事前に確定できる分岐を防ぐ。 |
| 製品仕様の証拠連鎖 | [製品仕様・証拠マトリクス](../docs/qa/product_verification_matrix.md) | コンポーネント設計、コンセプト、形式モデル、テスト仕様の対応を定める。 |
| PySim実行QAの在庫と被覆 | [PySim QA実行マトリクス](../experiments/pysim/qa/verification_matrix.md) | 参照シミュレータのテスト登録、シナリオ、因子水準の実行網羅を管理する。製品適合の証拠にはしない。 |
| テスト仕様・結果の配置 | [品質保証資料の案内](../docs/qa/README.md) | テスト仕様と記録済み証跡を分類する。 |
| 検証の選び方と実行入口 | この文書 | 変更範囲に合うコマンドを選ぶ。 |
| ドキュメント検証の運用手順 | この文書 | 対象を絞り、正本と検査結果を照合する。 |
| CLI の検査項目・オプション | [spec-integrator のリファレンス](spec-integrator/README.md) | ツールの実装に対応する詳細を示す。 |

## 検証の分類

検証は目的で選ぶ。作業段階を示すレベル番号は使わない。

| 分類 | 対象・役割 | 主な入口 |
| :--- | :--- | :--- |
| **準備・更新** | フォーマッタはファイルを変更する。build は DocGraph と整合性の基準データを更新する。どちらも合否を示す検査ではない。 | format-doc、format-src、build |
| **決定的な品質ゲート** | ドキュメント構造・Mermaid 構文・要求追跡・Tier・WIT・証跡・検証義務・整合性・識別子を `check-doc` で機械判定する。形式モデル・複雑度（`lizard`）・`ruff` は `check-src` で実行する。 | check-doc、check-src |
| **証拠の実行** | 単体・結合テスト、形式モデル、シナリオ、ベンチマークを実行して動作や性質を確かめる。必要な証拠と登録先は製品仕様マトリクスまたは PySim QA マトリクスで確認する。 | 各検証成果物の実行入口。pysim は [experiments/pysim/README.md](../experiments/pysim/README.md) を参照。 |
| **意味・リスク監査** | LLM によるリスク評価・意味整合性を調べる。API 利用を伴う監査はユーザーの明示指示がある場合だけ実行する。 | risk、llm-single-review、llm-keyword-review、llm-judge |

check-doc と check-src はそれぞれドキュメント検証とソース検証を実行する。ゲートの識別子と判定内容は CLI リファレンスに集約する。

## 専門レビューの使い分け

専門レビューは、決定的な品質ゲートや実行証跡を代替しない。変更対象に合うスキルを選ぶ。指摘は要求・設計・実装の正本と照合する。

| 対象 | スキル | 主な確認内容 |
| :--- | :--- | :--- |
| 最上位アーキテクチャと下位Tier | [architecture-review](../.agents/skills/architecture-review/SKILL.md) | 概要設計、下位仕様、自然言語/形式仕様分担、WIT、実装の垂直整合性。 |
| 個別コンポーネント | [component-review](../.agents/skills/component-review/SKILL.md) | 自然言語仕様（主張・定理）、形式仕様（WIT・Lean 4・4領域モデル検査）、オラクル、テストの証跡連鎖。 |
| 本番 C23/C++23 実装・テスト | [cpp-production-review](../.agents/skills/cpp-production-review/SKILL.md) | 仕様・形式契約整合、組込み規約、RAM/ROM 予算、CCN/NLOC・allowlist 禁止、Tier 境界。 |
| pysim の移植性・規約 | [pysim-review](../.agents/skills/pysim-review/SKILL.md) | 凍結参照オラクルの C++23 移植性、型・コンテナ・決定性・計算量・RAM/ROM 配置。 |
| pysim の性能最適化 | [pysim-optimization](../.agents/skills/pysim-optimization/SKILL.md) | VTune/uProf の実測ボトルネック、RAM/ROM 予算、事前計算と遅延計算の比較。 |

## 変更範囲から選ぶ

| 変更 | 実行する検証 |
| :--- | :--- |
| Markdown の仕様・設計・検証資料 | 対象ファイルを指定した check-doc（Mermaid 構文検査を含む）。 |
| C++、Python、コンセプト、形式モデル、pysim | 対象の check-src を使う。変更ファイルに合う -group を指定し、直接関係するテストも実行する。 |
| 設計書と要求キーワードの編集 | check-doc で連動修正漏れを確認する。問題を解消してから build で基準データを更新する。先に build すると編集差分を検査できない。 |
| LLM 判定義務 {VERIFY_LLM} の履行 | ユーザーの明示指示を受けて llm-judge を実行する。他のレビュー結果では義務を履行できない。 |

LLM リスク評価・意味監査の未実施・未固定・陳腐化・対象漏れは `check-doc` の警告とする。記録済みの `FAIL` と高リスクキーワードへの検証タグ欠落はエラーとして扱う。

### 検査範囲と報告

回帰テストは変更ファイルと直接関係する範囲に絞る。
検査結果を不具合として報告するときは、要求仕様と対象設計を確認する。違反箇所、技術的理由、要求への影響、修正方向を示す。
処理速度・計算量・RAM・ROM の条件を正本で確認できない場合は推測しない。未確認として報告する。

## 標準コマンド

Bash（Linux / WSL）の入口を使う（PowerShell 版は廃止）。`[files...]` は対象ファイルの省略可能な指定を表す。
`-g` / `--group` には `cpp`、`python`、`concepts`、`formal`、`pysim`、`all` を指定する。

| 目的 | コマンド |
| :--- | :--- |
| ドキュメント整形 | `./tools/format-doc.sh [files...]` |
| ドキュメント検証 | `./tools/check-doc.sh [files...]` |
| ソース検証 | `./tools/check-src.sh -g <group> [files...]` |
| Lint・複雑度（`lizard`）のみ | `./tools/lint.sh -g <group> [files...]` |
| ソース整形 | `./tools/format-src.sh -g <group> [files...]` |
| DocGraph・索引の更新 | `./tools/build.sh` |
| 識別子の次番号確認 | `./tools/next-id.sh <prefix>` |

ドキュメント検証（`tools/spec-integrator` TypeScript CLI / Node.js 24+）では、Format（Mermaid 構文検査を含む）、Traceability、Hierarchy、WIT、Evidence、Obligation、Consistency、Identifier の 8 ゲートを確認する。
ソース検証（`tools/check-src.sh`）では、`tools/lint.sh`（`bash -n`・`tsc --noEmit`・`lizard`・`ruff`）と `experiments/model_checking/runner.py`（および `--optimized`）を実行する。
詳しい検査項目は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

初回に `tools/spec-integrator` の依存を入れる場合は `npm ci --prefix tools/spec-integrator` を実行する。

## 任意の補助監査

| 目的 | コマンド | 区分 |
| :--- | :--- | :--- |
| キーワードのリスク評価 | `./tools/risk.sh` | 設定済みの既定バックエンドを使用 |
| 文書単体のレビュー | `./tools/llm-single-review.sh --file <path>` | 設定済みの既定バックエンドを使用 |
| キーワード定義・参照ペアのレビュー | `./tools/llm-keyword-review.sh --keyword <name>` | 定義セクションと参照セクションを1組ずつ評価 |
| {VERIFY_LLM} 義務の履行 | `./tools/llm-judge.sh` | 設定済みの既定バックエンドを使用し、判定を記録 |
| 保存済み判定のスコア検索 | `./tools/llm-findings.sh --min-confidence 0.70` | DBを検索。既定バックエンドに絞る。API利用なし |

LLM監査はローカルとクラウドのどちらのバックエンドでも、ユーザーから明示指示があった場合だけ実行する。OpenRouter 経由の `cloud` は課金対象である。
`{VERIFY_LLM}` の義務は `llm-judge` で記録付きで履行する。詳細なオプションは [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。
OpenRouter 経由の `cloud` (`perplexity/pplx-decider-v1.3:free`) は `--backend cloud` で選択する。`cloud` を使う場合は `OPENROUTER_API_KEY` を設定する。詳細は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

文書レビューとリスク評価は既定値 `local`（Ollama 上の `system_one`）、`cloud`（OpenRouter 上の `system_one`）、またはローカル Strata サーバー想定の `strata`（`Strata/Qwen4-35B-A3B`、`protocol: "openai_chat"`）で実行できる。`local` の値はバックエンドスコアとして扱い、判定の正答確率とはみなさない。`cloud` と `strata` の確信度は各バックエンドが返す値である。

出力結果の `reason`（根拠説明文）はプロトコルごとに扱いが異なる。`system_one` バックエンド（`cloud` / `local`）は説明文や引用箇所を生成しないため `reason` を空文字 `""` とし、チャットプロトコル（`openai_chat`、`strata`）は各判定・スコアに対する根拠説明文を `reason` に格納する。確信度検索（`llm-findings`）は既定で設定中のバックエンドだけを対象とし、別のバックエンドは `--backend` で指定する。System One のリクエスト本文は64 KiBまでである。

リスク評価では定義・参照を各最大4セクション標本化する（`local` 以外のバックエンドでは全件を予算内で渡す）。`local` では各セクションを `500文字 × (context_window_tokens / 8,192)` または `section_char_budget` の小さい方に制限し、本文上限に近づく場合はさらに短縮して省略範囲を要約に記録する。
OpenRouter の判定APIが HTTP エラーを返した場合、その結果を PASS/FAIL や数値スコアとして記録せず、コマンドを失敗終了する。HTTP 4xx（429 を除く）は再試行せず、現在のキャッシュ済み判定を維持する。

## CIとコミット前の検証

CIは全ソースゲート、全製品型検査、通常の単体・結合・guest workload、CMakeビルドとベンチマークを実行する。
正常入力の最適化回帰は、通常・`-O`・`-OO`の独立プロセスで結果と状態を比較する。
assertによる拒否を期待する負例は通常モードで検査する。
QA runnerは親の最適化フラグを子へ伝播し、タイムアウトを失敗として報告する。
型検査の対象は`pysim_imports`のTier割当てと同じ製品ファイルとする。

文書ゲートもpush・PRで実行する。
監査DBは、文書・概念・形式モデル・設定・検証器のハッシュが完全一致するGitHub Actionsキャッシュから復元する。
キャッシュがない場合や検証義務が古い場合は失敗する。
監査を省略して合格にする経路は設けない。
キャッシュの参照範囲は[GitHubのbranch規則](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)に従う。
作業branchの証跡をmainから復元できない場合は、mainでも明示監査が必要となる。
有料監査の更新は、手動workflowの`run_llm_audit`を明示指定して実行する。
その実行にはrepository secretの`OPENROUTER_API_KEY`が必要である。
ジョブでriskと記録付きjudgeを全件実行し、文書ゲート合格後に証跡を保存する。

コミット前は変更ファイルと直接関連する検証を実行する。
コマンドの終了コードに加え、対象範囲、実行モード、失敗・skip・タイムアウトを確認する。
未解決の失敗を検証済みとして扱わない。

## 最適化モードの確認

`./tools/check-src.sh -g pysim --optimized` は、通常の検査に加えて有効な操作と QA の準備処理を通常・`-O`・`-OO` の別プロセスで比較する。単独の入口は `uv run --group shared --group qa-shared --group qa-private python experiments/pysim/qa/run_all.py --optimized` である。契約違反を assert で拒否する負例は通常モードの単体テストで確認する。負例を含む全テストの最適化実行を合格条件にはしない。

既存の追跡済みベンチマーク証跡は、仕様からの参照、再現条件、測定ハッシュを保持するために維持する。今後は最新の公開レポートと仕様が必要とする最小限の証跡を追跡し、追加理由を専用コミットに記録する。単発の診断ログや未参照の計測結果は Git 管理外に置く。
