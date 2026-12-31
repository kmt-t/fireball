# 検証・開発ツールの使い分け

この文書は、変更内容に応じた検証方法と実行入口を示す。コマンドの詳細なオプションと各ゲートの検査項目は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

## 正本の分担

| 情報 | 正本 | 役割 |
| :--- | :--- | :--- |
| 開発・実装上の必須条件 | [開発ルール](../.agents/rules/development-policy.md)、各コーディングルール | 守るべき条件を定める。 |
| 検証の反パターン | [verification-antipatterns](../.agents/rules/verification-antipatterns.md) | 証拠のない検証、恒真アサーション、未結線テストなどを防ぐ。 |
| 合成に使う推論と仮定 | [層ベースプログラミングの設計理論](../docs/architecture/sheaf_design.md) | 境界で保存する情報、結線と実行の関係、オラクルを適用できる範囲を選ぶ。 |
| コード設計の原則 | [code-design-principles](../.agents/rules/code-design-principles.md) | 確定情報の再判定、分岐結果の読み直し、状態の重複、事前に確定できる分岐を防ぐ。 |
| 製品仕様の証拠連鎖 | [製品仕様・証拠マトリクス](../docs/qa/product_verification_matrix.md) | コンポーネント設計、コンセプト、形式モデル、テスト仕様の対応を定める。 |
| テスト仕様・結果の配置 | [品質保証資料の案内](../docs/qa/README.md) | テスト仕様と記録済み証跡を分類する。 |
| 検証の選び方と実行入口 | この文書 | 変更範囲に合うコマンドを選ぶ。 |
| ドキュメント検証の運用手順 | この文書 | 対象を絞り、正本と検査結果を照合する。 |
| CLI の検査項目・オプション | [spec-integrator のリファレンス](spec-integrator/README.md) | 汎用文書ゲート（TS CLI）の詳細を示す。 |
| Fireball 固有の拡張・検査 | [Fireball 固有チェック一覧](fireball/README.md) | 汎用 `spec-integrator` から切り出した本リポジトリ専用の整合・トレース検査を示す。 |

## 検証の分類

検証は目的で選ぶ。作業段階を示すレベル番号は使わない。

| 分類 | 対象・役割 | 主な入口 |
| :--- | :--- | :--- |
| **準備・更新** | フォーマッタはファイルを変更する。build は DocGraph と索引を更新する。どちらも合否を示す検査ではない。 | format-doc、format-src、build |
| **決定的な品質ゲート** | 【汎用】ドキュメント構造・Mermaid・要求追跡・Tier・WIT・証跡・検証義務・整合性・識別子を `spec-integrator` が機械判定する。<br>【Fireball 固有】アーキテクチャ依存同期・証拠マトリクス・IPC 受信選択契約を [tools/fireball/doc_contracts](fireball/README.md) が検査し、形式モデル・IPC トレース照合・複雑度・`ruff` は `check-src` で実行する。 | check-doc、check-src |
| **証拠の実行** | 単体・結合テスト、形式モデル、シナリオ、ベンチマークを実行して動作や性質を確かめる。必要な証拠と登録先は製品仕様マトリクスで確認する。 | 各検証成果物の実行入口。`experiments/tssim` は `npm --prefix experiments/tssim test`。 |
| **意味・リスク監査** | LLM によるリスク評価・意味整合性を調べる。API 利用を伴う監査はユーザーの明示指示がある場合だけ実行する。 | risk、llm-single-review、llm-keyword-review、llm-judge |

check-doc と check-src はそれぞれドキュメント検証とソース検証を実行する。ゲートの識別子と判定内容は CLI リファレンスに集約する。

## 専門レビューの使い分け

専門レビューは、決定的な品質ゲートや実行証跡を代替しない。変更対象に合うスキルを選ぶ。指摘は要求・設計・実装の正本と照合する。

| 対象 | スキル | 主な確認内容 |
| :--- | :--- | :--- |
| 最上位アーキテクチャと下位Tier | [architecture-review](../.agents/skills/architecture-review/SKILL.md) | 概要設計、下位仕様、自然言語/形式仕様分担、WIT、実装の垂直整合性。 |
| 層ベース設計の内部整合性 | `$sheaf-cohomology-review` | 被覆と相対差の根拠を確認し、二値の選択に対して三重交差と閉路の矛盾を検査する。入力例と実行方法は `.agents/skills/sheaf-cohomology-review/SKILL.md` を参照。 |
| 仕様とコードの照合（明示依頼時のみ） | [spec-code-audit](../.agents/skills/spec-code-audit/SKILL.md) | 部品一つの仕様を主張ごとに台帳化し、参照実装・本番実装と照合する。 |
| 個別コンポーネント | [component-review](../.agents/skills/component-review/SKILL.md) | 自然言語仕様（主張・定理）、形式仕様（WIT・Lean 4・4領域モデル検査）、オラクル、テストの証跡連鎖。 |
| 性能の見積もり・設計案の比較 | [performance-estimate](../.agents/skills/performance-estimate/SKILL.md) | 実装ごとの操作数と単価の大小関係から性能予算を導出し、局所目標を上位要求へ合成する。 |
| TypeScript 参照実装・検証 CLI | [ts-review](../.agents/skills/ts-review/SKILL.md) | 仕様整合、Node 24+ / strict 型安全、`tssim` の `Map`/`Set` 禁止・メモリ予算・ホットパス無分岐・計測分離、複雑度（`lizard`）。 |
| 本番 C23/C++23 実装・テスト | [cpp-production-review](../.agents/skills/cpp-production-review/SKILL.md) | 仕様・形式契約整合、組込み規約、RAM/ROM 予算、CCN/NLOC・allowlist 禁止、Tier 境界。 |

## 変更範囲から選ぶ

| 変更 | 実行する検証 |
| :--- | :--- |
| Markdown の仕様・設計・検証資料 | 対象ファイルを指定した check-doc（Mermaid 構文検査を含む）。 |
| C++、Python、TypeScript、形式モデル | 対象の check-src / lint を使う。変更ファイルに合う -g を指定し、直接関係するテストも実行する。 |
| 設計書と要求キーワードの編集 | check-doc は現在の文書を再読込して整合性を検査する。build は索引を再構築する。版間の変更は Git の差分で確認する。 |
| LLM 判定義務 {VERIFY_LLM} の履行 | ユーザーの明示指示を受けて llm-judge を実行する。他のレビュー結果では義務を履行できない。 |

LLM リスク評価・意味監査の未実施・未固定・陳腐化・対象漏れは `check-doc` の警告とする。記録済みの `FAIL` と高リスクキーワードへの検証タグ欠落はエラーとして扱う。

### 検査範囲と報告

回帰テストは変更ファイルと直接関係する範囲に絞る。
検査結果を不具合として報告するときは [issue-report](../.agents/skills/issue-report/SKILL.md) に従う。

### 合成実行の検証手順

[設計原則 2.6](../.agents/rules/code-design-principles.md) を適用する変更では、単独の経路と、経路を切り替えて最後まで実行する場合の両方を検証する。以下は検証の設計と判定の手順であり、自動化の完了範囲は個々の試験で確認する。

1. **比較条件を固定する。** 要求・境界契約・試験 ID を起点に、初期状態、入力列、ホスト応答、比較する論理位置、観測項目、許容差を決める。各構成を独立に初期化し、同じ呼出し列を再生する。実行順を固定できない場合は仕様が許す事象列と照合する。
2. **観測項目ごとにオラクルを選ぶ。** 決定的な観測を同じ基準で比較できれば、各経路と合成実行を共通のオラクルに突き合わせる。複数の結果が許される場合、各結果が許容集合に入っても相互一致は導けない。経路間で保存すべき関係は別に検査する。
3. **受け渡しを検査する。** 単独実行を確認した後、切替、復帰、中断・再開、失敗のうち変更に関わる境界を実際に通す。送り手の最終状態と受け手の開始状態を共通の表現で照合し、続きの実行で作用の欠落・重複を検出する。途中状態を取得できない場合は、その境界の直接照合を未検証と記録する。
4. **切替条件を動かす。** 同じ仕事量で一つずつ設定を変え、判定の直前・到達・通過後を含める。複数の条件が同じ境界で成立する例も選ぶ。対象の処理が実際に走った証拠と、意味が保存された証拠を分けて残す。
5. **判定と再現条件を残す。** 必要な経路に到達し、対象の観測がすべて契約を満たせばそのケースを合格とする。契約違反は不合格とし、入力、設定、外部事象列、最初に差が出た観測点と期待値・実測値を残す。検査側の例外は試験エラーとして扱う。経路未到達、観測不足、試験用の実行上限による打切りは未検証とし、合格に含めない。有限の試験結果から全設定での成立を主張しない。

#### 理論を実際の境界に適用する

設計レビューでは、設計書の主張一つについて「汎用定理の変数に何を当てたか」「仮定を誰が確かめたか」「実装で何を観測したか」を順に追う。次の例はモデルと実装の間に残る確認事項を示す。

| 変更の例 | 適用する仮定 | 反例と照合先 | 合格から言えないこと |
| --- | --- | --- | --- |
| IPC 返信に KV を追加 | `constraint_preserved` の検査範囲に全ハンドルと所有者表を含める。検査から移譲まで同じ版を使う | 末尾だけが他者所有の例で `invalid_suffix_rejects_batch` と GOTCHA-IPC-01 を照合する | 移譲途中に所有者が変わる場合の原子性 |
| vSoC のゲスト置換 | `continuation_sufficient` の続きを旧ゲストの resume とする。旧メモリと既出力の位置を保持する | `failed_start_keeps_guest` の候補選択に加え、GOTCHA-VSOC-01 で再開後の出力列を照合する | ホストに確定した任意の副作用の取消し |
| JIT への移譲 | `switching_preserves` の一歩に対応する観測区間と移送可能点を同定する | `accountedEdges_exact` が仮定する分岐列を GOTCHA-JITR-08 の停止位置と書込みで検査する | 任意の JIT trace が一歩の条件を満たすという一般証明 |

汎用定理の変更時は `experiments/lean4` で `lake build Fireball.Foundation.Gluing` を実行する。公理依存は、例えば `printf 'import Fireball.Foundation.Gluing\n#print axioms Fireball.Gluing.switching_preserves\n' | lake env lean --stdin` で確認する。公開入口への組込みは同ディレクトリの `lake build` で確認する。

#### 適用例　Interpreter と JIT

対象範囲は[要求一覧](../docs/requires/requirement_list.md)の Wasm32Only、WasmFCSubset、MemoryBoundaryCheck に従う。後方辺と再開位置の根拠は [Interpreter の設定と実行状態](../docs/components/tier2_runtime/interpreter.md) および [JIT の分岐と後方辺の扱い](../docs/components/tier3_plugins/jit_runtime.md) に置く。

| 比較対象 | オラクルと観測 |
| --- | --- |
| 標準 WASM の共通部分 | ネイティブ WebAssembly 等で TS の素の Interpreter（RPN・JIT 無効）も照合する。戻り値、公開メモリ・大域変数、ゲストの trap を比較し、ホスト例外を trap に数えない。 |
| TS の RPN・JIT、C++ の各経路と合成実行 | 共通にモデル化した範囲で TS の素の Interpreter を基準にする。ホスト呼出しの順序・引数、trap 前に確定した作用、再開位置も比較する。ネイティブ API が示さない trap 理由やゲスト命令位置は、仕様から期待値を独立に定める。TS と共有する処理の誤りは TS との一致だけでは検出できない。 |
| Fireball 固有の実行制御 | [JIT 試験仕様](../docs/qa/tier3_plugins/jit_runtime_test_spec.md) の TEST-HOTSPOT-07、TEST-JITR-63、64、67 などから、設定ごとに期待する後方辺の計数と yield 位置を導く。製品固有の契約は製品経路で確認する。 |

例えば、ループ内でメモリを更新するゲストを、正常終了する場合と途中で境界外アクセスする場合に分ける。yield 閾値を固定して JIT 昇格条件を変えるときは、yield 位置も一致させる。JIT 本体への進入と Interpreter 復帰は実行記録で確認する。コンパイル件数だけでは進入を確認できない。

yield 閾値を変えるときは、各設定で所定の後方辺で停止することを確認し、同じ論理位置と終了時点でゲスト状態・作用列を比較する。停止回数は設定間で異なり得る。例えば後方辺を 6 回通る処理なら、閾値 2 の 3 回目と閾値 3 の 2 回目が同じ比較点になる。

[TS 差分試験](../experiments/tssim/tests/core_spec_diff.test.ts) の後方辺の回帰試験は `node --test --test-isolation=none experiments/tssim/tests/core_spec_diff.test.ts` で実行する。[Lean の後方辺モデル](../experiments/lean4/Fireball/Tier3/Plugins/Jit/Yield.lean) が入力とする分岐判定列に対し、TS 側では停止ごとのループ変数、PC、計数、メモリ、大域変数と終了結果を照合する。JIT 進入の有無も別に確認する。この試験の対象は単一ループで、任意の制御フローや製品経路への適合は未検証である。参照実装で見つかった反例も、[開発方針 Step 2](../.agents/rules/development-policy.md) に従って上流へ戻す必要性を判断する。

[結合試験の境界別の観測範囲](../docs/qa/integration_test_scenarios.md) に対応する TS 試験は `node --test --test-isolation=none experiments/tssim/tests/handoffs.test.ts` で実行する。対応する抽象モデルは `experiments/lean4` で `lake build Fireball.Tier1 Fireball.Tier2 Fireball.Tier3`、並行性の既存 4 領域は [モデル検査の入口](../experiments/model_checking/README.md) で確認する。

## 標準コマンド

以下のコマンドはリポジトリ直下で実行する。`.sh` は Bash（Linux / WSL）、TypeScript CLI は Node.js 24 以上を使う。`[files...]` は対象ファイルの省略可能な指定を表す。
`check-src` と `lint` のグループは `cpp`、`python`、`formal`、`ts`、`sh`、`all`。TS プロジェクト内のファイル指定では所属プロジェクト全体を型検査する。`format-src` はこのうち `ts` と `sh` を除く。

**監査記録の保護**　`check-doc.sh --clean` は指定 DB のユーザーテーブルから監査記録も含めて全行を削除する。再現試験では `SPEC_INTEGRATOR_DB_PATH="$(mktemp -d)/trial.db" ./tools/scripts/check-doc.sh --clean` で隔離する。

| 目的 | コマンド |
| :--- | :--- |
| ドキュメント整形 | `./tools/scripts/format-doc.sh [files...]` |
| ドキュメント検証 | `./tools/scripts/check-doc.sh [files...]` |
| ソース検証 | `./tools/scripts/check-src.sh -g <group> [files...]` |
| Lint・複雑度（`lizard`）のみ | `./tools/scripts/lint.sh -g <group> [files...]` |
| ソース整形 | `./tools/scripts/format-src.sh -g <group> [files...]` |
| DocGraph・索引の更新 | `node tools/spec-integrator/src/cli.ts build [files...]` |
| 識別子の次番号確認 | `node tools/spec-integrator/src/cli.ts next-id <prefix>` |

### 文書と実行物の対応（Fireball 固有チェック）

`tools/spec-integrator`（汎用）とは別に、本リポジトリ独自の整合・契約・トレース照合は [tools/fireball/](fireball/README.md) に切り出している。各チェックの詳細は [Fireball 固有チェック一覧](fireball/README.md) を参照する。

既定設定の全件検査では [architecture_dependency_sync.test.mjs](fireball/doc_contracts/architecture_dependency_sync.test.mjs)、[evidence_matrix_sync.test.mjs](fireball/doc_contracts/evidence_matrix_sync.test.mjs)、[ipc_select_obligation.test.mjs](fireball/doc_contracts/ipc_select_obligation.test.mjs) を実行し、[製品仕様・証拠マトリクス](../docs/qa/product_verification_matrix.md) の各行・アーキテクチャ依存 JSON・受信選択契約を設計書および TS 実装の定数と照合する。複数の証拠を同じキーで列挙できる。各パスは設計書のディレクトリ、文書ルート、リポジトリルートの順に解決する。ファイルの存在だけでは、証明や実行の範囲は確定しない。

`check-src.sh -g formal` は COOS 試験仕様の命題名と CTL 式を実行モデルの出力と照合する。式の欄は `properties()` が返す命題名と式の文字列表現をそれぞれインラインコードにし、間を `<br>` で区切る。到達不能な待機と早すぎる再開を反例として検査する。

### 受信選択の検証

既定設定の全件 `check-doc.sh` は Fireball 側の [ipc_select_obligation.test.mjs](fireball/doc_contracts/ipc_select_obligation.test.mjs) で受信選択の定義・参照節、WIT 操作、モデル命題名、試験 ID と監査規則の接続を調べる。`guarantee_preservation` はリンクペア監査時に、保証の脱落や前提の追加を示す反例を探す。要約や抜粋で根拠が足りないときは判断を保留する。通常の検査では LLM を呼ばない。

`check-src.sh -g formal` はモデル検査、受信選択の照合、Lean を実行する。照合だけを行う場合はルートで `node tools/fireball/ipc_select_trace/verify_ipc_select_trace.mjs .venv/bin/python` を実行する。受信者が一つの宛先チャネルで待つ場合を TS 参照実装の起床入口で観測し、CTL モデルの到達可能な 3 分岐と照合する。誤った観測 3 件、実装の変異 3 件、証拠欠落 2 件を検出する。TS の起床入口への計測と変異はワーカー内でのみ行う。変異箇所の消失も失敗とする。

末尾に追加の JSON ファイルを指定すると同じ基準で照合できる。配列の各要素は `event`（runtime、debugger、terminate）、`before` と `after`（宛先チャネル一件の登録状態を表す長さ 1 の配列）、`wakes`（各起床直前の同形式の配列）、`state`（ready または null）、`delivered`（送信元または null）を持つ。外部記録の生成元は認証しない。C++ の IPC 実装と生成経路がない間は製品を未検証と扱う。

### 共通の検証項目

ドキュメント検証（`tools/spec-integrator` TypeScript CLI / Node.js 24+）では、Format（Mermaid 構文検査を含む）、Traceability、Hierarchy、WIT、Evidence、Obligation、Consistency、Identifier の 8 ゲートを確認する。
ソース検証（`tools/scripts/check-src.sh`）では、`tools/scripts/lint.sh`（`bash -n`・`tsc --noEmit`・`lizard`・`ruff`）と `experiments/model_checking/runner.py` を実行する。
詳しい検査項目は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

初回に `tools/spec-integrator` の依存を入れる場合は `npm ci --prefix tools/spec-integrator` を実行する。

## 任意の補助監査

| 目的 | コマンド | 区分 |
| :--- | :--- | :--- |
| キーワードのリスク評価 | `./tools/scripts/risk.sh` | 設定済みの既定バックエンドを使用 |
| 文書単体のレビュー | `node tools/spec-integrator/src/cli.ts llm-single-review --file <path>` | 設定済みの既定バックエンドを使用 |
| キーワード定義・参照ペアのレビュー | `node tools/spec-integrator/src/cli.ts llm-keyword-review --keyword <name>` | 定義セクションと参照セクションを1組ずつ評価 |
| {VERIFY_LLM} 義務の履行 | `./tools/scripts/llm-judge.sh` | 設定済みの既定バックエンドを使用し、判定を記録 |
| 保存済み判定のスコア検索 | `node tools/spec-integrator/src/cli.ts llm-findings --min-confidence 0.70` | DBを検索。既定バックエンドに絞る。API利用なし |

LLM監査はローカルとクラウドのどちらのバックエンドでも、ユーザーから明示指示があった場合だけ実行する。OpenRouter 経由の `cloud_chat` は課金対象である。
`{VERIFY_LLM}` の義務は `llm-judge` で記録付きで履行する。詳細なオプションは [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。
OpenRouter 経由の `cloud_decision` (`perplexity/pplx-decider-v1.3:free`) は `--backend cloud_decision`、`cloud_chat` (`qwen/qwen4-35b-a3b`) は `--backend cloud_chat` で選択する。どちらも `OPENROUTER_API_KEY` を設定する。詳細は [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。

文書レビューとリスク評価は既定値 `local`（Ollama 上の `system_one`）、`cloud_decision`（OpenRouter 上の `system_one`）、`cloud_chat`（OpenRouter 上の `openai_chat`）、またはローカル Strata サーバー想定の `strata`（`Strata/Qwen4-35B-A3B`、`protocol: "openai_chat"`）で実行できる。`local` の値はバックエンドスコアとして扱い、判定の正答確率とはみなさない。`cloud_decision`・`cloud_chat`・`strata` の確信度は各バックエンドが返す値である。

出力結果の `reason`（根拠説明文）はプロトコルごとに扱いが異なる。`system_one` バックエンド（`cloud_decision` / `local`）は説明文や引用箇所を生成しないため `reason` を空文字 `""` とし、チャットプロトコル（`openai_chat`、`cloud_chat`、`strata`）は各判定・スコアに対する根拠説明文を `reason` に格納する。確信度検索（`llm-findings`）は既定で設定中のバックエンドだけを対象とし、別のバックエンドは `--backend` で指定する。System One のリクエスト本文は64 KiBまでである。

リスク評価では定義・参照を各最大4セクション標本化する（`local` 以外のバックエンドでは全件を予算内で渡す）。`local` では各セクションを `500文字 × (context_window_tokens / 8,192)` または `section_char_budget` の小さい方に制限し、本文上限に近づく場合はさらに短縮して省略範囲を要約に記録する。
OpenRouter の判定APIが HTTP エラーを返した場合、その結果を PASS/FAIL や数値スコアとして記録せず、コマンドを失敗終了する。HTTP 4xx（429 を除く）は再試行せず、現在のキャッシュ済み判定を維持する。

## CIとコミット前の検証

CIは `tools/scripts/check-src.sh`（`bash -n`・`tsc`・`lizard`・`ruff`・形式モデル）、`experiments/tssim` テスト、`tools/spec-integrator` テスト、CMakeビルドを実行する。

push・PR の文書検査では、監査結果の欠落は警告として報告する。検査が成功しても意味監査の完了を示さない。
キャッシュの参照範囲は[GitHubのbranch規則](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching#restrictions-for-accessing-a-cache)に従う。
キャッシュキーの入力は [document-lint.yml](../.github/workflows/document-lint.yml) の `hashFiles` に従う。復元した判定の有効範囲は入力に含まれるファイルに限る。
有料監査の更新は、手動workflowの`run_llm_audit`を明示指定して実行する。
その実行にはrepository secretの`OPENROUTER_API_KEY`が必要である。
ジョブでriskと記録付きjudgeを全件実行し、文書ゲート合格後に証跡を保存する。

コミット前は変更ファイルと直接関連する検証を実行する。
コマンドの終了コードに加え、対象範囲、実行モード、失敗・skip・タイムアウトを確認する。
未解決の失敗を検証済みとして扱わない。

## 証跡管理

既存の追跡済みベンチマーク証跡がある場合は、仕様からの参照、再現条件、測定ハッシュを保持するために維持する。今後は最新の公開レポートと仕様が必要とする最小限の証跡を追跡し、追加理由を専用コミットに記録する。単発の診断ログや未参照の計測結果は Git 管理外に置く。
