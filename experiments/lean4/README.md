# Fireball Lean 4 Formal Specifications & Proofs

Mathlib 非依存・`sorry` 禁止・標準公理のみで管理する Lean 4 ワークスペース。

[正本の分担](../../docs/architecture/document_structure.md#51-検証タグとエビデンスの対応表) に従い、設計書 §7 から該当する定義と定理を参照する。例えば `GuestCall.restore_caller_bases` は復帰先の入口語数が正しいと仮定する。Loader の算出値と実行時の値の一致は [TEST-INTP-103](../../docs/qa/tier2_runtime/interpreter_test_spec.md) で照合する。

## 構成

共通理論と汎用補題は [Foundation](Fireball/Foundation/) に置く。ファイルを個別に読み込む場合は `import Fireball.Foundation.Gluing` のようにパスに合わせる。宣言の名前空間は移動前と同じ。公開入口 `import Fireball` からも利用できる。

- [Fireball/Tier1/Core/StaticConfig.lean](Fireball/Tier1/Core/StaticConfig.lean) は固定区間の配置と、ロールの送信許可、宛先インスタンスごとの論理チャネルの一意性と逆引きを検証する。
- [Fireball/Foundation/Access.lean](Fireball/Foundation/Access.lean) は資源の貸与における実行主体の一致、権限の非増幅、失効の伝播を扱う。
- [Fireball/Tier1/Interface/LoanPool.lean](Fireball/Tier1/Interface/LoanPool.lean) は [LoanReuse.lean](Fireball/Foundation/LoanReuse.lean) の貸与と物理区間の分割を結び付け、残存参照による再貸与の抑止、容量保存、非重複を証明する。
- [Fireball/Foundation/Commit.lean](Fireball/Foundation/Commit.lean) は[設計原則 §2.8](../../.agents/rules/code-design-principles.md) に沿って、拒否時の状態保存と受理後の更新の合成を示す。仮想ページと PTE の容量を同時に検査する例を含む。
- [Fireball/Tier2/Loader/Link.lean](Fireball/Tier2/Loader/Link.lean) はファイル位置の逆引き、同一ハッシュ候補の照合、提供側差し替えと関数リンク失敗時の状態保存を扱う。
- [Printk.lean](Fireball/Tier1/Core/Printk.lean) は共有辞書のレコード境界と出力判定を、[Logging.lean](Fireball/Tier2/Observability/Logging.lean) はリング上書き、バッチ再開、短書込みと Base64 分割を扱う。
- [Fireball/Foundation/MemoryIsolation.lean](Fireball/Foundation/MemoryIsolation.lean) は新規貸与後の読書きで旧データの違いを観測できない条件を示す。
- [Budget.lean](Fireball/Budget.lean) は性能・ROM・RAM の予算モデルを集約する。個別に読み込む場合は `import Fireball.Budget.Ram.Base` のように指定する。定理の名前空間は従来どおり維持する。
- [Fireball/Budget/Performance/Base.lean](Fireball/Budget/Performance/Base.lean) は[非 AOT の性能要求](../../docs/requires/requirement_list.md)について、操作単価の大小関係から追加コストの予算を導き、RPN を含む局所目標を合成する。比較対象の下界と局所目標の達成は別途確認する。
  - [RpnLoop.lean](Fireball/Budget/Performance/RpnLoop.lean) は[既存ベンチ](../tssim/benchmarks/wasm_insn_bench.ts)の `rpn_expr_loop_500` から、Classic と Fast の両方を下回るための RPN 内部ディスパッチ単価の上限を導く。論理的なオペランドの読書きを数える。実機の命令数やサイクルへの対応は未検証。
- [Fireball/Budget/Rom.lean](Fireball/Budget/Rom.lean) は[ROM 見積もり](../../docs/architecture/resource_budget_estimation.md)に沿って非 JIT 構成の残余予算を導き、RPN 融合候補の ROM と実行コストの条件を合成する。[計測手順](../tssim/README.md#rom-probe)で候補の断片サイズを照合する。
- [Fireball/Budget/Ram/Base.lean](Fireball/Budget/Ram/Base.lean) は非 JIT・ゲスト 1 個の仮配分を[最小構成の RAM 予算](../../docs/architecture/resource_budget_estimation.md)と照合する。
  - [Kernel.lean](Fireball/Budget/Ram/Kernel.lean) は COOS の配置例から、コルーチンフレームと追加の管理領域に使える容量を導出する。
- [Fireball/Foundation/Gluing.lean](Fireball/Foundation/Gluing.lean) は[層ベースプログラミングの設計理論](../../docs/architecture/sheaf_design.md)の汎用定理と反例を定義する。名前空間は `Fireball.Gluing`。個別モデルが汎用定理の前提を満たすことは別の証明義務である。
- [Fireball/Wasm.lean](Fireball/Wasm.lean) は [WASM 形式仕様](../../docs/specs/wasm_syntax_semantics.md) の集約入口。`import Fireball.Wasm` と宣言名 `Fireball.Wasm.*` を維持する。個別の証明では必要なモジュールを直接読み込む。
  - [Types](Fireball/Wasm/Types.lean) は値型と語幅、[Memory](Fireball/Wasm/Memory.lean) は非ラップ境界とストアの保存、[Semantics](Fireball/Wasm/Semantics.lean) は命令実行とトラップ、[Saturation](Fireball/Wasm/Saturation.lean) は飽和変換を扱う。
  - [Rpn](Fireball/Wasm/Rpn.lean) は元命令との双模倣、[Stencil](Fireball/Wasm/Stencil.lean) は JIT への変換、[Extensions](Fireball/Wasm/Extensions.lean) は積和・符号化・即値の拡張、[Equivalence](Fireball/Wasm/Equivalence.lean) は実行器の切替時の意味保存を扱う。
- [Tier1.lean](Fireball/Tier1.lean) は Core と Interface の import を集約する。宣言名は維持し、個別に読み込む場合は `import Fireball.Tier1.Interface.Service` のように指定する。
  - [Memory](Fireball/Tier1/Interface/Memory.lean) はメタデータの確保と共有メモリの移譲、[IpcChannel](Fireball/Tier1/Interface/IpcChannel.lean) は取引の受理・配送・取消し、[IpcMessage](Fireball/Tier1/Interface/IpcMessage.lean) はメッセージの同一性と所有権、[Service](Fireball/Tier1/Interface/Service.lean) はサービスの起動・回復・停止、[LoanIds](Fireball/Tier1/Interface/LoanIds.lean) は貸与番号の容量と再発行を扱う。
  - [Containers](Fireball/Tier1/Core/Containers.lean) は固定容量コンテナと境界探索、[Coos](Fireball/Tier1/Core/Coos.lean) はタスク除去と引渡し、[InterruptFIFO](Fireball/Tier1/Core/InterruptFIFO.lean) は割り込みの計数と回収、[Execution](Fireball/Tier1/Core/Execution.lean) は協調実行と同期再入、[HalIds](Fireball/Tier1/Core/HalIds.lean) は登録と購読の番号を扱う。
- [Tier2.lean](Fireball/Tier2.lean) は Runtime と Integration の import を集約する。
  - [Integration](Fireball/Tier2/Integration/) は Tier 1 との張り合わせを扱う。ゲスト再起動、IPC、割り込み、HAL、ロード失敗時の領域復元を個別に読み込める。
  - [Interpreter](Fireball/Tier2/Interpreter/) はスタック・呼出し・分岐・継続、[Loader](Fireball/Tier2/Loader/) は配置とリンク、[Memory](Fireball/Tier2/Memory/) はアドレス空間・vMMIO と容量を扱う。
  - [Syscall](Fireball/Tier2/Syscall/) は WASI とゲスト IPC、[Vsoc](Fireball/Tier2/Vsoc/) は実行・割り込み・再起動、[Observability](Fireball/Tier2/Observability/) はイベントとログを扱う。
- [Tier3.lean](Fireball/Tier3.lean) は Plugins、Platform、Integration の import を集約する。
  - [Jit](Fireball/Tier3/Plugins/Jit/) はブロック参照、キャッシュ、書込み・実行権限、資源上限、後方辺とトレース計数を扱う。[Debugger](Fireball/Tier3/Plugins/Debugger/) は実行制御と通信、[GuestProfiler](Fireball/Tier3/Plugins/GuestProfiler.lean) は計測と集計を扱う。
  - [Platform](Fireball/Tier3/Platform/) は HAL の経路と時計、ホストファイルの操作を扱う。[Integration](Fireball/Tier3/Integration/) は下位層と組み合わせた JIT 実行、レジスタ操作、終了処理、時刻配信、割り込み経路とファイル転送を扱う。

## ビルド

```bash
cd experiments/lean4 && lake build
```

## ラウンド2の定理一覧

[張り合わせレビュー](integration-review.md) に Tier 間の定理の判定基準と接続条件の検算をまとめた。[integration-review.tsv](integration-review.tsv) の判定と理由を一覧に反映し、越境定理との過不足・重複を生成時に検査する。

[観測と導出経路](observations.md) に、要求・比較試験からの逆引き、共有する観測、閉路と並行経路の抽出方法をまとめた。

[要求からの逆引き](requirement-review.md) に、要求別の設計・形式仕様・判定根拠・試験の照合方法と未照合の仕分けをまとめた。

[Inventory.lean](Inventory.lean) が公開入口を読み、[inventory.mjs](inventory.mjs) が [roles.tsv](roles.tsv) と照合する。Lean のツールチェーンと Node.js 24 を使い、リポジトリのルートから Bash で実行する。

```bash
cd experiments/lean4
set -o pipefail
lake build Fireball && lake env lean Inventory.lean | node inventory.mjs
```

生成先はリポジトリ直下の `outputs/lean-review/`。成功した回の `index.html` をブラウザで開くと、型・要求 ID・名前で検索し、依存先と利用元を往復できる。`inventory.csv` は表計算用、`inventory.json` は照合用で、型と証明項の参照定数、匿名例の位置、除外した射影も含む。生成物は追跡しない。

### 分類の更新

名前空間は先頭の `Fireball.` を省く。TSV の第 2 列が主分類、第 3 列が範囲、第 4 列が空白区切りの定理名。追加・改名時に型と証明を読み、同じ名前空間・主分類・範囲の行に記入する。複数の用途がある場合は、上位の主張を支えるときに使う結論を優先する。型や前提だけが変わった場合も分類を再確認する。

| 主分類 | 判断基準 |
| --- | --- |
| 要求 | 要求文の具体的な一節と結論が対応する候補。`要求/OneRuntimeOneGuest` のように要求 ID を添える。対応した一節を越えて要求全体の充足を主張しない |
| 合成 | 個別の保証をつなぎ、層間の対応や一連の操作の結果を導く |
| 契約 | 操作の受理条件、戻り値、失敗時の振る舞いなどを規定する |
| 不変条件 | 状態の整合、排他性、一意性、更新前後の保存を示す |
| 資源境界 | 必要量、上限・下限、表現幅、予算を満たす条件を導く |
| 補助 | 上記の導出を支える算術、分解、書換え等の補題 |
| 具体例 | 特定の入力や候補配置を評価する名前付き定理。匿名の `example` は別集計 |

### 主張の範囲と Tier 間の依存

範囲は主分類と独立した一次仕分け。局所は単一コンポーネント内の計算や状態、共通は特定の利用元を前提としない補題、境界は提供側の受理条件や観測結果、層内合成は同一 Tier 内の複数の責務、層間合成は異なる Tier の接続、全体はシステムの構成・予算を扱う。共通補題を証明で借りるだけの `Loader.cut_exact` は共通に置く。Wasm 内で RPN と JIT を接続する定理は名前空間によらず層間合成に含める。各分類は移動や削除の決定を意味しない。

[設計上の依存方向](../../docs/architecture/architecture_overview.md) に沿い、定理文が直接参照する定数を `Tier1`（Execution を含む）、`Tier2`（Loader を含む）、`Tier3` の名前空間で照合する。共通・構成・予算モデル経由の間接参照と証明項だけの参照は方向の集計外。HTML の「全方向」で方向を選び、「全依存種別」で絞り込める。「確認対象」で「定理文が Tier 間をまたぐ」を選ぶと全方向の越境を一覧できる。

[crossings.tsv](crossings.tsv) は名前空間、定理名群、依存種別、照合根拠の順。定理文を変更したら下位の定義と設計書・WIT を読み直す。方向の有無と記録の過不足を生成時に検査する。以下は Lean モデルの結合度であり、実装上の直接アクセスや規約違反を示すものではない。

| 依存種別 | 判定基準 |
| --- | --- |
| 境界契約 | WIT または設計書で共有する入出力・観測値・意味規則で主張できる。WIT に限らない |
| 不透明 | 下位型を引数や保存対象として扱い、中身を区別しない。呼出先の全分岐での非依存までは保証しない |
| 操作モデル | 下位の状態遷移や判定関数を必要とするが、定理文では内部フィールドを直接検査しない |
| 内部構造 | 台帳の要素、保存フレーム、キューの具体的な欄などを定理文で読む、構築する、または更新する |

### 読み方と限界

- 型は Lean の整形表示。正確な束縛や省略された項は示されたソース行で確認する。定理の仮定を、実機が満たす条件として数えない。
- 公開入口から読み込んだモジュールをソースと照合し、名前付き定理の宣言位置、分類の欠落・重複、存在しない要求 ID、標準外の公理依存を検出する。ソース側の走査は現在の行頭宣言に対応する。構文変更時には照合規則を見直す。匿名例の数はソース上の宣言数で、公理検査の対象は名前付き定理。
- 依存先は型または証明項が参照するプロジェクト内の名前付き定理。位置のない自動生成補助定理を展開し、次の名前付き定理で止める。定義の本体や仮定を供給する実装は追わない。利用元はこの関係の逆向き。
- 文書候補は要求、アーキテクチャ、コンポーネント、仕様、試験仕様の Markdown 中で、インラインコードの全文が一意な完全名またはドット区切りの末尾名と一致した箇所。一般語との偶然の一致や、同名の略記による見落としがある。「両方なし」は読み合わせの入口。削除や証明不足を判断する前に文書の文脈、匿名例、実装試験を照合する。

## モジュール配置と依存関係

[アーキテクチャ概要](../../docs/architecture/architecture_overview.md) の責務別に配置し、Lean の名前空間と公開定理名は維持する。[module-plan.tsv](module-plan.tsv) が配置の正本。先頭の `Fireball.` を省いた現モジュール、移動先、現モジュールからの相対名の順で記す。ドット単位の最長一致を採用し、`*` は残りの宣言を受け持つ。派生した Repr・DecidableEq は元の型と一緒に扱う。宣言の所属と定理の主分類・範囲は独立に判定する。

定理一覧を同じビルドで再生成し、`experiments/lean4` から、同じ Lean 版でビルドした外部の [result-graph](https://github.com/PierreSenellart/result-graph) を使う。

```bash
lake env result-graph --root Fireball --private --json ../../outputs/lean-review/deps.json --stats
node module-plan.mjs
```

`outputs/lean-review/modules.html` で定理名やファイル名を検索する。矢印は利用元から依存先へ向く。`moves.csv` は名前付き定理の現位置と移動先、`declarations.csv` は定義や自動生成宣言を含む配置、`modules.csv` は直接依存先・利用元と移行段階、`references.csv` は根拠となる宣言対を含む。段階は前提モジュールを先に置く順で、独立なモジュールは同じ段階に並ぶ。集約入口は集計外。

### 配置の要点

- `Fireball.lean` は全体の入口、`Wasm.lean`、`Tier1.lean`、`Tier2.lean`、`Tier3.lean`、`Budget.lean` は各領域の import を集約する。個別ファイルから集約入口を読み戻さない。`Tier1.Core.Execution` は `Tier1.Core.InterruptFIFO` から必要な保証を得る。
- `Tier2.Interpreter.Frame` を割り込みと呼出しの共通の前提にし、分岐情報を使う `GuestCall.return_via_successor` と `AnnotationCursor` を `Branch` に置く。JIT の `prependDecision` は `Yield` に置く。`WasiClock.wired` と非公開の `HalRoute.clocks` は同じファイルに保つ。
- 直接の Tier 間参照を定理文に持つものは上位の `Integration` にまとめる。`GuestRestart` の登録や再起動は vSoC 側、取引列を使う停止判断と同期再入は接続側に置く。`GuestIpc.finish` は Syscall 側、台帳を扱う `start` と `advance` は接続側に置く。静的設定・共通モデルや証明だけの参照も依存表には含める。全体予算は個別の保証を消費する。
- 参照グラフはソースを分割した後のビルドを代替しない。各段階で匿名例を対象の宣言と一緒に移し、スコープ、記法、インスタンス、非公開宣言を確認する。特に `Vsoc.replacement_isolates_interrupts` は現在 `Vsoc.dispatch` に由来する自動生成の `splitter` を使う。補助宣言を手で移さず再生成を確認する。移動した範囲の設計書リンクと棚卸し用のパスを更新し、旧版との定理文・公理依存を照合する。
