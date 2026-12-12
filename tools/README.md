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
| **準備・更新** | フォーマッタはファイルを変更する。build は DocGraph と用語索引、整合性の基準データを更新する。どちらも合否を示す検査ではない。 | format-doc、format-src、build |
| **決定的な品質ゲート** | ドキュメント構造・要求追跡・Tier・形式モデル・WIT・証跡・検証義務・整合性・識別子を機械判定する。コード規約や結線済みテストも対象にする。 | check-doc、check-src |
| **証拠の実行** | 単体・結合テスト、形式モデル、シナリオ、ベンチマークを実行して動作や性質を確かめる。必要な証拠と登録先は製品仕様マトリクスまたは PySim QA マトリクスで確認する。 | 各検証成果物の実行入口。pysim は [experiments/pysim/README.md](../experiments/pysim/README.md) を参照。 |
| **参考警告** | GiNZA の日本語可読性警告など、機械判定だけで合否を決められない箇所をレビュー候補として示す。 | check-doc の文章可読性警告 |
| **意味・リスク監査** | LLM による用語揺れ、リスク、意味整合性を調べる。API 利用を伴う監査はユーザーの明示指示がある場合だけ実行する。 | risk、llm-word、llm-single-review、llm-keyword-review、llm-judge |

check-doc と check-src は、製品仕様マトリクスと PySim QA マトリクスをそれぞれの所有範囲で確認する。両マトリクスだけを調べるときは check-verification-matrix を使う。ゲートの識別子と判定内容は CLI リファレンスに集約する。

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
| Markdown の仕様・設計・検証資料 | 対象ファイルを指定した check-doc。文章可読性は警告として確認する。 |
| C++、Python、コンセプト、形式モデル、pysim | 対象の check-src を使う。変更ファイルに合う -group を指定し、直接関係するテストも実行する。 |
| pysim 製品層の継承変更・重複関数整理 | check-src（all / pysim / python）または [check_dead_paths.py](check_dead_paths.py) で死に経路と同型関数を確認する。 |
| 検証成果物、因子、水準、シナリオ、登録設定 | check-verification-matrix を使う。check-doc と check-src にも同じ検査が含まれる。 |
| 設計書と要求キーワードの編集 | check-doc で連動修正漏れを確認する。問題を解消してから build で基準データを更新する。先に build すると編集差分を検査できない。 |
| LLM 判定義務 {VERIFY_LLM} の履行 | ユーザーの明示指示を受けて llm-judge を実行する。他のレビュー結果では義務を履行できない。 |

LLM リスク評価・意味監査の未実施・未固定・陳腐化・対象漏れは `check-doc` の警告とする。記録済みの `FAIL` と高リスクキーワードへの検証タグ欠落はエラーとして扱う。

### 検査範囲と報告

回帰テストは変更ファイルと直接関係する範囲に絞る。
検査結果を不具合として報告するときは、要求仕様と対象設計を確認する。違反箇所、技術的理由、要求への影響、修正方向を示す。
処理速度・計算量・RAM・ROM の条件を正本で確認できない場合は推測しない。未確認として報告する。

## 標準コマンド

Windows は PowerShell、Linux / WSL は Bash の入口を使う。[files...] は対象ファイルの省略可能な指定を表す。
<code>-group</code> には <code>cpp</code>、<code>python</code>、<code>concepts</code>、<code>formal</code>、<code>pysim</code>、<code>all</code> を指定する。

| 目的 | Windows | Linux / WSL |
| :--- | :--- | :--- |
| ドキュメント整形 | <code>powershell tools/format-doc.ps1 [files...]</code> | <code>./tools/format-doc.sh [files...]</code> |
| ドキュメント検証 | <code>powershell tools/check-doc.ps1 [files...]</code> | <code>./tools/check-doc.sh [files...]</code> |
| ソース検証 | <code>powershell tools/check-src.ps1 -group &lt;group&gt; [files...]</code> | <code>./tools/check-src.sh -g &lt;group&gt; [files...]</code> |
| 検証マトリクスのみ | <code>powershell tools/check-verification-matrix.ps1</code> | <code>./tools/check-verification-matrix.sh</code> |
| pysim 死に経路・同型関数検査 | <code>uv run --group shared python tools/check_dead_paths.py</code> | <code>.venv/bin/python tools/check_dead_paths.py</code> |
| ソース整形 | <code>powershell tools/format-src.ps1 -group &lt;group&gt; [files...]</code> | <code>./tools/format-src.sh -g &lt;group&gt; [files...]</code> |
| DocGraph・索引の更新 | <code>powershell tools/build.ps1</code> | <code>./tools/build.sh</code> |
| 識別子の次番号確認 | <code>powershell tools/next-id.ps1 &lt;prefix&gt;</code> | <code>./tools/next-id.sh &lt;prefix&gt;</code> |

ドキュメント検証では、Format、Traceability、Hierarchy、Formal、WIT、Evidence、Obligation、Consistency、Identifier の各ゲートを確認する。
ソース検証では、選んだグループの規約とサボり検査を行う。結線済みの検証も実行する。
詳しい検査項目は [spec-integrator のゲート仕様](spec-integrator/README.md) を参照する。

### 文章可読性の補助警告

check-doc は GiNZA で日本語文を解析する。長文や複雑な節接続をレビュー候補として警告する。
警告は品質ゲートのエラーに数えない。終了コードにも影響しない。

しきい値は <code>spec-integrator.yaml</code> の <code>prose_readability</code> で調整する。初期値は文長100文字超、または90文字以上かつ節接続候補4箇所以上である。
見出しで区切ったセクションごとに解析する。コードブロック・見出し・HTMLコメントは解析せず、表の文章セルは解析する。
GiNZA の構文解析は、冗長性や意味の正しさを判定しない。警告箇所は人が内容を確認する。

文章チェックを含む環境を初回に用意する場合は、<code>uv sync --project tools/spec-integrator --extra dev --extra prose</code> を実行する。

## JIT ステンシル生成

[`jit_stencil_gen`](jit_stencil_gen/README.md) は native JIT フォルダの x64 assembly LIR を Clang integrated assembler で PIC object にし、pyelftools で ELF を読んで `.text` を raw binary に抽出し、分岐記録 section を読んで C++ byte array と metadata を生成する。Linux/WSL と Windows の JIT build script が同じ `generate_assembly.py` を `trace.S`、`operations.S`、`common.S` に対して実行する。

生成器は本番 C++ ABI probe の関数型と構造体 offset を検査し、GOT・PLT・未解決 relocation のない raw code を出力する。native build は生成された C++ header を取り込み、JIT trace builder が操作 stencil の接続 marker を展開して命令列を一つの flat trace body に合成する。Runtime API を必要とする操作は共通コード領域の API table を呼び、API が通常継続を返すと後続の JIT stencil へ進む。実行時コード生成や LLVM IR 経路はない。

各 role の単独生成コマンドと ABI 契約は [`jit_stencil_gen/README.md`](jit_stencil_gen/README.md) を参照する。現在の native LIR は x86_64 向けである。

## WASMバイナリワークロード試験

WASMワークロードは単体・結合テストから独立した [`workloads/run_all.py`](../experiments/pysim/qa/workloads/run_all.py) で実行する。現在はWASI-SDK/wasi-libcでコンパイルした層横断ゲスト、HAL用ゲスト、固定revisionの公式WebAssembly Core Spec Testsを実行する。
SDKを用意してからゲスト試験を実行する。Linux x86_64向け準備入口は公式WASI-SDK 27.0の配布物をSHA-256固定で取得し、Git管理外の`build/wasi-sdk/`へ展開する。
Core Spec Suiteは公式`WebAssembly/spec`の選択したWASTファイルをコミットIDへ固定し、Git管理外の`build/wasm-core-spec/`へ取得する。WASTを実行するため`wast2json` (WABT 1.0.36)をPATH上に用意する。

```bash
.venv/bin/python tools/guest_bindings/build_wasi_guest.py --prepare-sdk
.venv/bin/python tools/guest_bindings/fetch_wasm_core_suite.py
.venv/bin/python experiments/pysim/qa/workloads/run_all.py
```

他環境や既存SDKは`FIREBALL_WASI_SDK`でSDKルートを指定する。
テスト自身はSDKやテストスイートをダウンロードせず、未配置なら明示的に失敗する。
ビルド入口は[`build_wasi_guest.py`](guest_bindings/build_wasi_guest.py)である。
標準Preview1と、QAのFireball syscallリンク用fixtureの2構成を実行する。
検査する経路と製品guest adapterの未実装範囲は、[結合テスト仕様](../docs/qa/integration_test_scenarios.md)を参照する。
Core Spec SuiteはMVP互換の固定選択セットであり、WebAssembly Core仕様全体の適合を主張しない。各WASTファイルの実行assert、embedding依存skip件数、skip理由をpytest出力に記録する。

## 任意の補助監査

| 目的 | Windows | Linux / WSL | 区分 |
| :--- | :--- | :--- | :--- |
| 用語候補の静的確認 | <code>powershell tools/llm-word.ps1 -quick</code> | <code>./tools/llm-word.sh --quick</code> | LLM 判定なし（未作成の埋め込みを Ollama のローカルモデルで生成） |
| 用語揺れの意味判定 | <code>powershell tools/llm-word.ps1</code> | <code>./tools/llm-word.sh</code> | ホスト Ollama の `local` を既定で使用 |
| キーワードのリスク評価 | <code>powershell tools/risk.ps1</code> | <code>./tools/risk.sh</code> | ホスト Ollama の `local` を既定で使用 |
| 文書単体のレビュー | <code>powershell tools/llm-single-review.ps1 -file &lt;path&gt;</code> | <code>./tools/llm-single-review.sh --file &lt;path&gt;</code> | 設定済みの既定バックエンドを使用 |
| キーワード定義・参照ペアのレビュー | <code>powershell tools/llm-keyword-review.ps1 -keyword &lt;name&gt;</code> | <code>./tools/llm-keyword-review.sh --keyword &lt;name&gt;</code> | 定義セクションと参照セクションを1組ずつ評価 |
| {VERIFY_LLM} 義務の履行 | <code>powershell tools/llm-judge.ps1</code> | <code>./tools/llm-judge.sh</code> | 設定済みの既定バックエンドを使用し、判定を記録 |
| 保存済み判定のスコア検索 | <code>powershell tools/llm-findings.ps1 -minConfidence 0.70</code> | <code>./tools/llm-findings.sh --min-confidence 0.70</code> | DBを検索。既定バックエンドに絞る。API利用なし |

LLM監査はローカルとクラウドのどちらのバックエンドでも、ユーザーから明示指示があった場合だけ実行する。OpenRouter 経由の `cloud` は課金対象である。
<code>{VERIFY_LLM}</code> の義務は <code>llm-judge</code> で記録付きで履行する。詳細なオプションは [spec-integrator のリファレンス](spec-integrator/README.md) を参照する。
OpenRouter 経由の `cloud` (`perplexity/pplx-decider-v1.3:free`) は `--backend cloud` で選択する。`cloud` を使う場合は `OPENROUTER_API_KEY` を設定する。モデルと埋め込みAPIの設定・利用方法は [spec-integrator の仕様書](spec-integrator/docs/specification.md) と[リファレンス](spec-integrator/README.md)を参照する。

```bash
# ローカル埋め込み生成モデルを準備する場合
ollama pull qwen3-embedding
```

文書レビュー、リスク評価、用語判定は既定値 `local`（Ollama 上の `system_one`）、`cloud`（OpenRouter 上の `system_one`）、またはローカル Strata サーバー想定の `strata`（`Strata/Qwen4-35B-A3B`、`protocol: "openai_chat"`）で実行できる。`local` の値はバックエンドスコアとして扱い、判定の正答確率とはみなさない。`cloud` と `strata` の確信度は各バックエンドが返す値である。

出力結果の `reason`（根拠説明文）はプロトコルごとに扱いが異なる。`system_one` バックエンド（`cloud` / `local`）は説明文や引用箇所を生成しないため `reason` を空文字 `""` とし、チャットプロトコル（`openai_chat`、`strata`）は各判定・スコアに対する根拠説明文を `reason` に格納する。確信度検索（`llm-findings`）は既定で設定中のバックエンドだけを対象とし、別のバックエンドは `--backend` で指定する。System One のリクエスト本文は64 KiBまでである。

リスク評価では定義・参照を各最大4セクション標本化する（`local` 以外のバックエンドでは全件を予算内で渡す）。`local` では各セクションを `500文字 × (context_window_tokens / 8,192)` または `section_char_budget` の小さい方に制限し、本文上限に近づく場合はさらに短縮して省略範囲を要約に記録する。埋め込み生成には Ollama を使う。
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

## 最適化モードと変更規模の確認

`./tools/check-src.sh -g pysim --optimized`（Windows: `powershell tools/check-src.ps1 -group pysim -optimized`）は、通常の検査に加えて有効な操作と QA の準備処理を通常・`-O`・`-OO` の別プロセスで比較する。単独の入口は `uv run --group shared --group qa-shared --group qa-private python experiments/pysim/qa/run_all.py --optimized` である。契約違反を assert で拒否する負例は通常モードの単体テストで確認する。負例を含む全テストの最適化実行を合格条件にはしない。

assert の状態変更検査は QA とベンチマークを含む pysim 全体を対象とする。型注釈と実行時の呼び出しは AST 上で区別する。check-doc は警告ごとのゲート名、ファイル、行、規則識別子を標準出力に表示する。

`uv run --group shared python tools/check_source_size.py --json /tmp/source-size.json` は `inc/` と `src/` のファイル一覧、ハッシュ、SLOC を記録する。上限超過または空の対象一覧は終了コード 1 とする。計数方式と対象の正本は [資源予算評価](../docs/architecture/resource_budget_estimation.md) とする。pysim の参照実装の規模をこの上限へ加算しない。最終ターゲットの適合判定にはビルド構成の固定も必要である。`check-src` の `all` と `cpp` はこの在庫検査を実行する。

ステージ後に `uv run --group shared python tools/check_commit_scope.py` を実行する。既定では 50 ファイル超または変更行数 2,000 超を警告する。しきい値は `--max-files` と `--max-lines` で調整できる。警告は終了コードを変更しない。結果ファイルとコードの混在も警告する。

既存の追跡済みベンチマーク証跡は、仕様からの参照、再現条件、測定ハッシュを保持するために維持する。今後は最新の公開レポートと仕様が必要とする最小限の証跡を追跡し、追加理由を専用コミットに記録する。単発の診断ログや未参照の計測結果は Git 管理外に置く。
