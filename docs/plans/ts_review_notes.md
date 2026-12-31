# TS 参照実装の保留事項

バックログ（[backlog_list.md](docs/plans/backlog_list.md)） の Phase 1 で使う作業メモ。初回は `e81f7005` の親から `47cccdc7` とその作業ツリーまでの Lean 変更を手掛かりに、要求（[requirement_list.md](docs/requires/requirement_list.md)） の UnifiedAccessModel、OwnershipTransfer、IPCRouter と各層の実装を照合した。会話だけで保留した項目の網羅性は未確認。定理名はモデルで成立する性質を指す。TS の確認範囲は各項に記す。

## 2026-12-29 Tier 1 からの検証資料の整理

[document_structure.md](docs/architecture/document_structure.md) §5.1 に従い、Tier 1 Core、Tier 1 Interface、Tier 2、Tier 3 の順に進める。インタープリタと JIT は後回しにする。

- **完了**　[os_scheduler_test_spec.md](docs/qa/tier1_core/os_scheduler_test_spec.md) に実行順、待機・起床、割り込み世代、登録拒否の試験を対応付け、スケジューラの Python 概念コードを撤去した。共有の並行・活性モデルは維持した。
- **COOS 完了**　[os_coos_test_spec.md](docs/qa/tier1_core/os_coos_test_spec.md) §3 に移行先とベンチマークの再現手順を記録した。Python の概念コードと測定入口は撤去した。
- **コンテナ完了**　[system_containers_test_spec.md](docs/qa/tier1_core/system_containers_test_spec.md) §3 に TS 試験と検索ベンチの再現手順を記録した。IPC とログの Python は標準の二分探索で既存の整列済み表を引く。共有していたコンテナと旧ベンチの Python は撤去した。
- **IPC 完了**　[ipc_router_test_spec.md](docs/qa/tier1_interface/ipc_router_test_spec.md) §3 に移行先と受信選択の検査範囲を記録した。IPC の Python 概念コードを撤去し、[check.mjs](tools/select/check.mjs) で CTL モデルと TS を直接照合する。システムコールは IPC に依存した 5 試験を移行し、WASI、割り込み中の待機拒否などは Tier 2 で扱う。
- **サービス管理完了**　[system_service_test_spec.md](docs/qa/tier1_interface/system_service_test_spec.md) §3 に管理操作、起動・停止時の競合、モデル検査と試験の対応を記録した。設定試験の参照も移し、Tier 1 Interface の Python 概念コードを撤去した。
- **Tier 2 システムコール完了**　[runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) §3 に検証先と再現手順を記録した。ホスト VFS とドライバの WASI 試験も TS に移し、割り込みの Python は維持した。インタープリタは依存解消だけを行った。
- **Tier 2 vMMIO 完了**　[runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) §3 に移行先を記録した。初期所有者と移譲を Tier 1 に合わせ、旧ハンドル変換を撤去した。[vmmio_bench_spec.md](docs/components/tier2_runtime/benchmarks/vmmio_bench_spec.md) §3 に 6 項目の測定手順を記載した。
- **Tier 2 Runtime Memory 完了**　[runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md) §3 と [system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md) §3 に回収待ちの証明と同期経路の検査を分けて記録した。両コンポーネントの Python 各 26 試験を照合して撤去した。Loader は維持した。
- **Tier 2 ログ完了**　[runtime_logging_test_spec.md](docs/qa/tier2_runtime/runtime_logging_test_spec.md) §3 に Python 9 試験の移行先と共有 printk の出力検査を記録し、概念コードを撤去した。診断 ID の正本は [runtime_logging.md](docs/components/tier2_runtime/runtime_logging.md) §4.2.1 の表とした。インタープリタ本体は維持し、直接呼出しと別関数経由のトラップで照合した。
- **Tier 2 観測と共有先のゲストプロファイラ完了**　[runtime_observability_test_spec.md](docs/qa/tier2_runtime/runtime_observability_test_spec.md) §3 と [guest_profiler_test_spec.md](docs/qa/tier3_plugins/guest_profiler_test_spec.md) §3 に 観測 3 試験とプロファイラ 8 試験の移行先を記録し、両方の概念コードを撤去した。リングの予約ビットを 0 にし、Interpreter・JIT は結合試験までとした。
- **Tier 2 Loader 完了**　[runtime_loader_test_spec.md](docs/qa/tier2_runtime/runtime_loader_test_spec.md) §3 に Python の 5 試験と共有先 TEST-CFG-11 の移行先を記録し、概念コードを撤去した。逆引きと名前の一致、差し替え後の再解決、失敗時の確保位置を検査する。Tier 2 に残る Python はインタープリタ関連の 3 ファイルである。
- **Tier 3 プラットフォームドライバ完了**　[platform_driver_test_spec.md](docs/qa/tier3_platform/platform_driver_test_spec.md) §3 に 6 試験の移行先を記録した。静的な結線の検査と vIRQ の原因源照合を TS と Lean に反映し、割り込み境界のモデル検査は維持した。
- **Tier 3 デバッガ完了**　[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md) §3 に Python の 3 試験の移行先を記録した。不正フレームに続く正常フレームが追加受信まで保留される問題を修正し、受信済みのフレームを 1 件ずつ処理する。割り込み境界を含む並行・活性モデルは維持した。

### 2026-12-29 デバッガ移行後の再開メモ

残る Python 概念コードはインタープリタ関連の 3 ファイル。次は§3.4 の注釈プールと RPN 式注釈から再開し、その後に JIT を扱う。

Loader は固定 import の事前検査結果を保存せず、通常ロード時に最新の提供元を再解決する。TEST-LOAD-12 は `3d5e03a6` の索引変更に合わせ、宣言順に依存しない名前と関数番号の対応を検査する。関連 TS 試験 260 件、型・複雑度検査、[Link.lean](experiments/lean4/Fireball/Tier2/Loader/Link.lean) の 7 命題と公理依存、Lean の集約ファイルを確認した。C++ 実装の検証と LLM 監査は未実施。

## 2026-12-30 インタープリタ §3.3 の読み合わせ

**2026-12-31 の経過**　インタープリタの命令別注釈と RPN を一巡し、JIT は課題 42〜44 を統合して基本ブロックごとの累積計数に移行した。課題 45 で同期コンパイルに一本化した。課題 46 で全枠共通の配置上界と再試行禁止を確定した。課題 47 で出口を共通化した。課題 48-A で RAM 予算式を合成した。課題 48-B で操作配列を廃止し、再配置記録の上界を導出した。課題 48-C で進入判定から復帰までの処理量を合成した。課題 48-D で Minimal の 32 KiB 配分例を確認した。課題 48-E で 3 プロファイルと予算判定を整理した。課題 48-F で表現幅を静的に導出し、PC Max の JIT を確認した。課題 48-G で面別配列に一本化し、逆引き比較の上界を確認した。課題 48-H で計測の完全性を実行の成否から分離し、3 構成を評価した。初期の CPS 継続（`2cda7ef6`）、入口容量と結果語の移動（`c007dda9`）、CallFrame の関数番号と復帰ブロック番号（`b547eb45`）も対応済み。

**ラウンド2の方針**　要求から層ごとに Lean の定理を分類・整理する。各定理の前提をどの層が保証し、結論をどの上位の主張で使うかを照合し、対応する仕様を見直す。

| 番号 | 確認した事実 | 修正案と確認点 |
| --- | --- | --- |
| 1 対応済み | 命令幅と BasicBlock 件数の表現上限 | [Annotations.lean](experiments/lean4/Fireball/Tier2/Interpreter/Annotations.lean)・[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `AnnotationWidth` と `GuestCall.block_count_iff`、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) の TEST-INTP-83 と TEST-LOAD-62 で境界を確認。TS で拒否種別、巻き戻し、旧ゲストの再開を検査する |
| 2 対応済み | 分岐先の選択と結果語の復元 | [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean)・[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `Branch` でラベルの深さから復元位置を導出し、`br_if` の両経路、`br_table` の符号なし索引と default、関数復帰を証明。Loader が与える位置は TS で検査する |
| 3 対応済み | Python の分岐 2 例を [branch.test.ts](experiments/tssim/tests/branch.test.ts) に移行 | TEST-INTP-22 は全ラベルを i64 に揃えて復元位置を変えた。TEST-INTP-26 は `block → loop → if` で `br 1` の後方辺と `br 2` の脱出を区別し、停止 PC と結果を検査する |
| 4 対応済み | 旧 PySim の ControlMap キャッシュを廃止 | TEST-INTP-72 は命令別注釈が指す基本ブロックと実行時の PC・注釈位置を照合する |
| 5 対応済み | `interpreter_config` の表現範囲 | TEST-CFG-18 でスタック容量と後方辺しきい値の構成検証、最大しきい値での yield と再開を確認する |
| 6 対応済み | 未対応命令の拒否責任 | TEST-LOAD-59 と TEST-WASM-60 で Loader の拒否を確認し、TEST-INTP-06 で正規の `unreachable` と内部不変条件違反を区別する |
| 7 対応済み | 4 引数の継続契約と検証範囲 | FORMAL-INTP-15 と TEST-INTP-01 は状態引渡しと最初の停止を扱う。TEST-INTP-02 と TEST-INTP-03 の製品 ABI と末尾呼出しは未検証 |
| 8 対応済み | 注釈位置の進行と復元 | FORMAL-INTP-16 と TEST-INTP-104 で逐次消費と後方辺を分け、関数切替えと JIT 途中復帰を TEST-INTP-27 と TEST-INTP-04 で確認する |
| 9 対応済み | `br_table` の通常枝数を 1 バイトに縮小 | `Branch.table_layout` と TEST-INTP-83 で、元命令幅から導かれる件数、選択位置と注釈長を確認する |
| 10 対応済み | 分岐レコードから復元基点を削除 | `Branch.restore_base` と TEST-INTP-105 で分岐先の入口高さからの復元を確認する |
| 11 対応済み | 呼出し注釈から復帰先番号を削除 | `GuestCall.return_via_successor` と TEST-INTP-27 で呼出し元の通常継続先を使った復帰を確認する |
| 12 対応済み | `if` の真側に通常継続先を使用 | FORMAL-INTP-19 と TEST-INTP-24・TEST-INTP-25 で両経路の遷移と条件消費を確認する |
| 13 対応済み | `loop` の注釈からブロック番号を削除し、`block` と処理を共通化 | FORMAL-INTP-16、TEST-INTP-97、TEST-INTP-104 で入口の確定、注釈消費と再進入を確認する |
| 14 対応済み | `end` 注釈を廃止し、逐次実行の境界判定を使用 | FORMAL-INTP-20 と TEST-INTP-106 でブロック内・境界・関数末尾と JIT の出口を確認する |
| 15 対応済み | `else` 注釈を廃止し、真側の通常継続先を合流先に設定 | FORMAL-INTP-21 と TEST-INTP-107 で入れ子の合流と JIT の出口を確認する |
| 16 対応済み | `br_table` の保持語数をヘッダに集約 | FORMAL-INTP-22、TEST-INTP-22、TEST-INTP-83 で選択結果と注釈容量を確認する |
| 17 対応済み | `br_table` の元命令幅を省き、走査時に所属ブロックの終端を使用 | `Branch.table_cursor` と TEST-INTP-83 で可変長符号、PC と注釈位置、JIT からの引渡しを確認する |
| 18 対応済み | 通常の命令取得と完了時の終端比較を省き、逐次進入を `loop`、`end` と状態公開時に確定 | FORMAL-INTP-23、TEST-LOAD-64、TEST-INTP-97、TEST-INTP-108 で取得範囲、停止位置と参照回数を確認する |
| 19 対応済み | 引数と宣言ローカルの上限から語位置の表現範囲を保証（課題 31 で構成から形式を導出） | FORMAL-INTP-24、TEST-CFG-18、TEST-LOAD-65 で構成条件、個数・参照検査と最終語を確認する |
| 20 対応済み | `drop`・`select` の通常時の不足検査を省き、デバッグ構成では子も検査 | FORMAL-INTP-25、TEST-INTP-109、TEST-LOAD-66、TEST-DBG-35 で型付き入力、選択結果と編集後の停止を確認する |
| 21 対応済み | グローバル合計件数を確保前に検査し、参照先と可変性を注釈生成前に解決 | FORMAL-INTP-26、TEST-CFG-18、TEST-LOAD-67、TEST-INTP-110、TEST-DBG-36 で表現範囲、実行と編集後の停止を確認する |
| 22 対応済み | RPN に `PUSH_I64_S8` を追加 | FORMAL-INTP-27 と TEST-RPN-11 で符号拡張、式連結、JIT を確認。27 B の関数の注釈は 136 B から 52 B に縮小 |
| 23 対応済み | 3 モード構成と局所積和 | FORMAL-INTP-28、TEST-RPN-12 で 8 B の積和と実行系ごとの丸めを確認 |
| 24 対応済み | 浮動小数点定数を ROM から読む | FORMAL-INTP-29、TEST-RPN-13、TEST-JITC-69。RPN 単独注釈は f32・f64 ともに 4 B |
| 25 対応済み | RPN メモリオフセットをゼロ専用・u8・u32 に分ける | FORMAL-INTP-30、TEST-RPN-14、TEST-JITC-70。オフセット 0 で 4 B、1〜255 で 3 B 削減 |
| 26 対応済み | `br` / `br_if` の命令幅と `sequentialBlock` の長さ引数を削除 | FORMAL-INTP-31、TEST-INTP-111、TEST-JITC-71。課題 22 の例は分岐が 1 B 縮まり注釈 51 B |
| 27 対応済み | `call` / `call_indirect` の命令幅を削除し、後続の入口 PC と注釈位置の検査を Loader に移す | FORMAL-INTP-32、TEST-INTP-27、TEST-JITC-72。呼出しごとに 1 B 削減 |
| 28 対応済み | `if` の命令幅を削除し、複数ブロックの JIT 走査でブロック型の終端を読む | FORMAL-INTP-33、TEST-INTP-24・TEST-INTP-25、TEST-LOAD-69、TEST-JITC-73。`if` ごとに 1 B 削減 |
| 29 現状維持 | `block` / `loop` は元命令幅 1 B を保持 | ループ再進入時のブロック型の再走査を避ける |
| 30 対応済み | 非融合ローカル命令の 2 B 形式を導入 | FORMAL-INTP-24・FORMAL-INTP-34、TEST-CFG-18、TEST-LOAD-65、TEST-INTP-112、TEST-JITC-74。各命令で 1 B 削減 |
| 31 対応済み | 構成上限からローカル・グローバルの注釈長を独立に導出 | FORMAL-INTP-35、TEST-INTP-112・TEST-INTP-113、TEST-JITC-75、TEST-DBG-36。課題 30 の上限変更を戻し、既定構成では両方 2 B |
| 32 対応済み | 関数数と型数の構成上限から呼出し注釈長を独立に導出し、型数を確保前に検査 | FORMAL-INTP-36、TEST-LOAD-70、TEST-INTP-114、TEST-JITC-72。既定構成では直接・間接とも 1 B |
| 33 現状維持 | ブロック番号はモジュール内の絶対番号 u16 を維持 | 相対番号からの基点加算を避ける |
| 34 対応済み | 構成確定時にローカル・グローバル・呼出しの専用ハンドラを選択 | FORMAL-INTP-37、TEST-INTP-115。起動・通常実行・コールバックで同じ表を共有 |
| 35 対応済み | RPN 有効時の `0xFC` 飽和変換ヘッダを廃止。JIT と PC 復元の先頭判定を共通化 | FORMAL-INTP-38、TEST-RPN-15、TEST-JITC-76。飽和変換が式先頭のとき 2 B 削減 |
| 36 対応済み | 飽和変換で始まる式も同じ基本ブロック内で前後の式と連結 | FORMAL-INTP-39、TEST-RPN-16、TEST-JITC-77。既存の継続ビットと JIT 走査を利用 |
| 37 対応済み | 基本ブロックを語数で解析し、注釈を再走査してコードを生成。型列は WASM バックエンドで退避時に導出 | TEST-JITC-78、TEST-JITC-79。Tier2.StackEffect と Tier3.TraceAnalysis で合成則と出口の範囲を検証 |
| 38 対応済み | 操作・本体・再配置・プールの上界を生成形式ごとに集計。既存の 64 枠は操作件数に適用 | Tier3.TraceResources、TEST-JITC-80、TEST-JITC-81。Native 個別上界はステンシル確定後に照合 |
| 39 対応済み | 1 面の配置バイト数と記述枠数からキャッシュ全体の容量を導出。生成失敗時は退役しない | `b42ca3d9`、`TraceResources.placement_bound`、`BankCapacity`、TEST-JITR-139〜TEST-JITR-141 |
| 40 対応済み | 被チェイン逆引きを接続先の面ごとの固定長配列に変更。両出口で上限を共有し、既定で計 99 B | `89768487`、`Inbound`、TEST-JITR-142〜TEST-JITR-144 |
| 41 対応済み | Code セクション内のカード番号と最小枚数を共通化し、候補マスクを失敗抑止に再利用 | `a75655d0`、`CardLayout`、TEST-JITR-145〜TEST-JITR-147、TEST-JITR-14。関連 TS 試験 203 件合格 |

**以前の分岐試験の観測範囲**　関連 TS 試験 222 件が合格。常設の分岐試験で索引 0、1、2、3、4、−1、−2³¹ を Node と比較した。Interpreter / JIT 設定と RPN 有無の 4 構成で各 6 周、計 168 回の結果が一致した。JIT の個々の命令への到達は未確認。[interpreter_concept.py](docs/components/tier2_runtime/concepts/interpreter_concept.py) は移行した 2 例と専用処理を除き、残る 14 例を維持した。

### 課題 42〜44 対応済み（2026-12-31）

課題 41 のカード表と減衰処理を廃止した。適格性、昇格までの残り回数、要求中、常駐、失敗時の観測抑止を既存の参照フィールドに収める。履歴分析からの重複登録も廃止した。[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、`BlockRef`、TEST-JITR-145〜TEST-JITR-147 を参照する。旧エイジング専用の 5 試験は対象機構とともに廃止した。

### ラウンド1の記録（課題 45〜48）

以下は読み合わせの記録。仕様は [jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md)、試験は [jit_runtime_test_spec.md](docs/qa/tier3_plugins/jit_runtime_test_spec.md)、定理は [Tier3.lean](experiments/lean4/Fireball/Tier3.lean) を参照する。

| 番号 | 対象 | 確認点 |
| --- | --- | --- |
| 45 | 同期コンパイル（対応済み） | 履歴リング、待ち列、JIT 用 idle hook、要求中状態を廃止。T 回目の進入で成功時は常駐して実行、失敗時は観測不要とする。既定の固定領域を 656 B 削減 |
| 46 | 失敗と再試行（対応済み） | 全枠共通の配置上界で採否を決め、実配置量で面を消費する。失敗は再試行せず、常駐後に退役した入口だけ再計数する |
| 47 | チェインと Interpreter 復帰（対応済み） | head と opcode に統合。両分岐の接続・未接続で継続先と再開状態の一致を照合した |
| 48-A | RAM 予算式（対応済み） | [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5、[Jit.lean](experiments/lean4/Fireball/Budget/Ram/Jit.lean)、TEST-CFG-20・TEST-CFG-21。非 JIT と JIT を分離し、未確定分の残額条件を導出 |
| 48-B | 作業領域（対応済み） | [Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean)、TEST-JITC-82・TEST-JITC-83。共用出力とステンシル別の再配置上界を W に合成 |
| 48-C | 処理量（対応済み） | [Jit.lean](experiments/lean4/Fireball/Budget/Performance/Jit.lean)、TEST-JITC-84・TEST-JITR-151。退役費は 48-G で更新 |
| 48-D | 具体配分（対応済み） | [Minimal.lean](experiments/lean4/Fireball/Budget/Ram/Minimal.lean)、TEST-CFG-22・TEST-JITR-152。単一ゲストの条件付き配分とロード境界を確認 |
| 48-E | 構成体系（対応済み） | [Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean)、TEST-CFG-23〜TEST-CFG-25、TEST-JITR-153。3 構成の論理容量と適用予算を分離 |
| 48-F | 表現幅（対応済み） | TEST-CFG-26、TEST-JITR-154・TEST-JITR-155。参照、逆引き、件数の幅を独立に導出。チェイン長の保持を廃止し、PC Max の最終枠まで確認 |
| 48-G | 大規模キャッシュ（対応済み） | TEST-JITR-156・TEST-JITR-157。全バンク索引を廃止し、3 面のマージで PC 順を維持。2 面の逆引き比較上界と RAM 配分を更新 |
| 48-H | 構成別評価（対応済み） | TEST-JITR-158。初回進入で欠測を検出し、直接連結時の検査を省略する。実測結果は [backlog_list.md](docs/plans/backlog_list.md) を参照 |

### 課題 49 とラウンド1の区切り（2026-12-31）

| 範囲 | 結果と参照先 |
| --- | --- |
| 49-A | mruby/c の共通入力 [README.md](experiments/tssim/benchmarks/mrubyc/README.md) を Native と Wasm で照合（`75cf297b`）。非 JIT ランタイム単体の ROM 目標とシステム全体の予算を分離（[Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean)、`3f99506c`） |
| 49-B-1a・1b | BasicBlock 共通部を 12 B に縮小し、JIT 専用情報とループ出口を分離。深さの保存を廃止（`d97f0c6e`、`40989600`） |
| 49-B-2a・2b | プレーンの短い i32 定数を 1 B に圧縮。RPN を 256 枠の直接ディスパッチに統合（`a454b53d`、`a707c604`） |
| 49-B-3・4a・4b | シフト導出案を経て、Loader の基数索引 3 本と名前のハッシュ計算を廃止。ファイル位置と Export は記述子を二分探索し、Import は宣言順に照合（[Link.lean](experiments/lean4/Fireball/Tier2/Loader/Link.lean)、`44528f4c`） |
| 49-B-5a・5b | TLB 容量を PTE 上限から、XOR のシフトをページ配置から導出。参照構成は 8 枠、シフト (3, 14)。最適性の対象は評価した配置での衝突数（[TlbFold.lean](experiments/lean4/Fireball/Budget/Ram/TlbFold.lean)、`532bdc49`、`cfde3c16`） |

**Fireball での確認**　`cfde3c16` で通常版 `plain.wasm` を TS 参照実装に直接ロードした。Minimal と Standard は定義関数 413 件が上限 256 件を超えて拒否された。PC Max は構成ごとに新しいシステムを作り、`run` の yield を再開して終了値 0、`result` と `result_size` から出力 `338350` と改行を確認した。ロード時アリーナの使用量は Plain 176,768 B、RPN 196,376 B、JIT 225,712 B。ゲストのリニアメモリや JIT キャッシュを含む物理 RAM ピークは未測定。既存の Native・Node.js 比較とは別の手動確認である。

**49-B-6 の扱い**　[requirement_list.md](docs/requires/requirement_list.md) のユースケース 4 に従い、ゲストは安全に停止して Flash 上の Wasm を独立に更新できる前提を維持する。実行中の参照元は不変とし、ファームウェアにゲスト固有の生成済みメタデータを組み込む案は採用しない。BasicBlock 粒度の再検討はここで打ち切り、OTA の実装検証は別途扱う。

### ラウンド2の定理レビュー

**再開点**　D1〜D3 を反映した `304f1bad` で名前付き定理の棚卸しと一次分類を実施した。分類基準と再生成手順は [README.md](experiments/lean4/README.md) を参照する。Interpreter の Python 概念コードは Tier 2 の読み合わせで扱う。スケジューラ、IPC、割り込み境界、障害隔離のモデル検査は維持する。

1. 一次分類から要求ごとに結論と仮定を読み、要求文のどの部分を導けるかを確認する。保証元、上位の利用先、外部仮定、実装試験を区別する。レビュー手順をスキルにまとめる。
2. 利用元と文書候補の両方がない定理から接続を確認する。重複、冗長な仮定、未接続の主張を点検する。
3. 要求、アーキテクチャ、構成・資源予算、Tier 1 Core、Tier 1 Interface、Tier 2、Tier 3 Platform、Tier 3 Plugins の順で仕様を見直す。最後に層間の合成と要求への接続、WIT・試験仕様・参照実装との対応を照合する。

ベンチマークと Core Spec の再確認は [backlog_list.md](docs/plans/backlog_list.md) の検証作業として区別する。Native のステンシル寸法、製品 ABI と実機性能は製品実装時に確認する。

#### 最初の照合例

- **層間の合成**　[Equivalence.lean](experiments/lean4/Fireball/Wasm/Equivalence.lean) の `rpn_jit_switching_preserves` は [Gluing.lean](experiments/lean4/Fireball/Foundation/Gluing.lean) の `switching_preserves` とブロック単位の等価性を用いる。入力は整形式ブロックと実行エンジンの列。実行器がその列を生成する条件は別途確認する。
- **要求への接続**　[GuestRestart.lean](experiments/lean4/Fireball/Tier2/Vsoc/GuestRestart.lean) の `GuestRestart.registration_iff` は終了フラグを引数に取る。`callback_blocks_registration` は同期再入時の変化を扱う。実際の判定位置は TEST-VSOC-83 で確認する。
- **文書からの利用**　`run_append` と `zip_cut` は [sheaf_design.md](docs/architecture/sheaf_design.md) に対応する。名前付き定理からの利用がなくても設計の根拠になる。
- **優先確認**　[Base.lean](experiments/lean4/Fireball/Budget/Performance/Base.lean) の `total_join` は総コストの加法性を示す。`compose` の結論は追加コストの目標であり、両者の範囲を区別する。[Region.lean](experiments/lean4/Fireball/Tier2/Memory/Region.lean) の `disjoint_symm` は領域の非重複の対称性を示す。両補題とも上位で使う箇所を確認する。

### Python 概念コードの移行候補

- **移行単位**　Interpreter の 3 ファイルは、分岐と中断、間接呼出し、メモリ操作・飽和変換に分ける。`bulk_memory_concept.py` には `test_*` 以外に実行例がある。共有先の [wasm_instruction_set.md](docs/specs/wasm_instruction_set.md) も確認する。

## 2026-12-29 貸与モデルの引き継ぎ

**M1〜M5 の SHM 同期構成は対応済み**。読み合わせの現在位置は上記の再開点に記す。

- **確定した単位**　`5f3c59e6` で SHM の確保・共有・移譲・返却を 1 ブロックに統一した。複数ページでも参照 ID は 1 個。部分参照が残る場合の回収判定もブロック単位で行う。HAL 独自バッファは今回の変更対象外。
- **検証範囲**　M1 は Lean の MemoryIsolation、Python のメモリ・vMMIO 試験 49 件、Node.js v24.22.1 の型検査と関連試験 248 件が合格。TS は TCP RSP を除外した。製品 C++ と実機は未検証。有料監査は実施していない。
- **読み合わせの予定**　Interpreter の後は [jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md)、[jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md) の順で進める。

## 2026-12-28 インタープリタレビューで修正した指摘

| 番号 | 最初に確認した差分と修正 | コミット | 回帰試験 |
| --- | --- | --- | --- |
| 1 | トラップ復旧後に古い復帰 PC から実行できた。再開と単一ステップで入口呼出しの識別子を確認する | `5855adf2` | TEST-VSOC-82（[runtime_vsoc_test_spec.md](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)） |
| 2 | yield 中の PC 変更でブロックと注釈位置が食い違った。異なる PC を指定する RSP パケットを更新前に拒否する | `02dbf5c4` | TEST-DBG-33（[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md)） |
| 3 | モジュール間のステップで呼出し元の PC とローカル値が見えた。レジスタ操作と停止通知で最深の呼出し先を使う | `eb618a0a` | TEST-DBG-34（[debugger_test_spec.md](docs/qa/tier3_plugins/debugger_test_spec.md)） |
| 4 | コールバックで拡張した後も中断中の実行コンテキストが旧サイズを返した。束縛先のメモリ実体から現在長を読む | `87f245fe` | TEST-INTP-100（[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md)） |

**確認範囲**　[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) のモジュール間呼出し、スタック、分岐・復帰と JIT への引渡し、および TEST-JITR-138（[jit_runtime_test_spec.md](docs/qa/tier3_plugins/jit_runtime_test_spec.md)） のトレース計数を確認した。今回の 4 件は [Tier2.lean](experiments/lean4/Fireball/Tier2.lean)・[JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean)・[TraceHits.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/TraceHits.lean) の命題と TS の実行試験を照合した。Tier 2 全体の網羅性、製品 C++、実機の検証は未完了。

## M2　SHM 同期構成で対応済み

同じタスクが yield せず返却・再確保しても、保持した生ビューから新しい割当ての値を読めた。TS では生ビューを公開せず、失効した写像が同一所有者への再発行で復活しないようにした。参照カウンタは使わない。同期構成の前提は [runtime_memory.md](docs/components/tier2_runtime/runtime_memory.md) §7.2、検証範囲は [runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md) の TEST-MEM-40、41 を参照。HAL バッファの権限設計は対象外。

## M3　所有ビューの一回取得と失効に対応済み

[system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.2 は再発行後の数値を現在の権限で使うことを許す。保存した数値で返却できたという当初の観測だけでは旧権限の復活を示せない。TS の所有ビューと IPC 移譲の照合は [runtime_memory.md](docs/components/tier2_runtime/runtime_memory.md) §7.2、証明は FORMAL-MEM-09、同一番号での回帰試験は TEST-MEM-34 を参照。現在タスクのない管理操作とタスク経由の操作の区別は M5 の①で扱った。

## M4　写像容量と物理 SHM の割当てに対応済み

1. `fa2f3dc3` で構成後の追加登録と予約表の直接変更を防ぎ、`onMapPage` の assert を維持した。[MappingCapacity.lean](experiments/lean4/Fireball/Tier2/Memory/MappingCapacity.lean) と TEST-CFG-17 で確認した。
2. `43a51ac4` で満杯時の 1 ページ探索を修正した。[ShmBitmap.lean](experiments/lean4/Fireball/Tier2/Memory/ShmBitmap.lean) と TEST-VMMIO-26 で予約の保存を確認した。
3. [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts) の物理 SHM に [offset_allocator.ts](experiments/tssim/src/tier1_core/offset_allocator.ts) の `OffsetAllocator` を導入した。サイズ区分による拒否を許し、成功時は要求分だけを消費する。[LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) の FORMAL-MEM-06 と TEST-MEM-42 で拒否時の状態保存、分割・返却・合体を確認した。

## M5　実行主体と移譲先の確定に対応済み

1. `fe57f39c` で [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts) のタスク操作から申告 ID を外し、COOS の現在タスクがなければ拒否する。FORMAL-MEM-10 と TEST-MEM-43 で照合した。
2. SHM の移譲と取消しを [ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) 内に限定した。FORMAL-IPCR-14 と TEST-IPCR-31 で取引、受信実体、返信・取消し先を照合した。

## 設計判断の記録

### D1 静的な経路表（対応済み）

- **根拠**　[requirement_list.md](docs/requires/requirement_list.md) §3.1.3 と [system_config.md](docs/components/tier1_core/system_config.md) §3.3.2。変更前（`cfde3c16`）は起動後に未構成の URI を追加できた。
- **決定**　[ipc_router_contract.wit](docs/components/tier1_interface/wit/ipc_router_contract.wit) の register-service と TS の registerService を廃止。[create_system.ts](experiments/tssim/src/composition/create_system.ts) でゲスト・組込み・試験用の経路をまとめ、[ipc.ts](experiments/tssim/src/tier1_interface/ipc.ts) で URI 順の表と逆引きを固定する。管理対象の公開状態は [service.ts](experiments/tssim/src/tier1_interface/service.ts) の既存の枠から引く。
- **検証**　[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean) の Registry は入力行の保存、完全一致、逆引き、許可と公開による解決、再公開時の番号保存を扱う。TEST-CFG-10・TEST-CFG-11・TEST-IPCR-01 で構成拒否と入力変更後の不変性、TEST-SVC-16 で同じ番号の再利用を確認した。HAL の受信タスク配置は D2 を参照。

### D2 HAL の受信タスク配置（対応済み）

[platform_driver.md](docs/components/tier3_platform/platform_driver.md) に従い、標準入出力と時計の 4 ドライバに各 1 枠を割り当てた。TEST-IPCR-28 で物理番号移動時の結線、TEST-CFG-16 で待機の独立性、TEST-CFG-12 で容量境界を検査する。固定枠と実機での RAM 適合条件は [system_config.md](docs/components/tier1_core/system_config.md) を参照。

### D3 全体終了中のホスト再入（対応済み）

[Execution.lean](experiments/lean4/Fireball/Tier1/Core/Execution.lean) の `reentrant_stop` が示す同期再入を Integration の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean)・Vsoc の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Vsoc/GuestRestart.lean) のゲスト登録条件に接続した。TEST-VSOC-83 で全体終了要求後の手動起動拒否と個別停止の独立性を確認する。自動再起動と既存ゲストの継続は TEST-SYS-03 で扱う。

## 対応済みの範囲

**M1　新規貸与の初期化（2026-12-29）**　[MemoryIsolation.lean](experiments/lean4/Fireball/Foundation/MemoryIsolation.lean) と [runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md) の TEST-MEM-35 を照合した。[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) では 192 B の SHM で 64 B の再利用時に写像通知の時点から 0 を確認した。タスクヒープ、分割・合体、障害回収、IPC 移譲・取消しも確認した。初期化後の旧参照の扱いは M2 に残る。

以下は初回の棚卸しで確認した既存の TS 試験の範囲。追加の保留事項には上の区分で番号を付け、解消したら該当する試験をここに記す。

| Lean の参照先 | TS の対応箇所と確認範囲 |
| --- | --- |
| Tier1.Metadata（[Memory.lean](experiments/lean4/Fireball/Tier1/Interface/Memory.lean)）、Tier2.VmHeap、RuntimeStack、AddressSpace、SharedTable（[AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)・[Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean)・[Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean)） | VM 枠別ヒープ（[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)）、メタデータのバンプ確保・失敗時復元と共有 vMMIO（[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts)）、中断中のスタック保持（[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)）、テーブル公開（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）。可変 Global の共有は既存の任意拡張。 |
| M6　IPC のエラー変換（[GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean) の GuestIpc） | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の TEST-SYS-40・TEST-SYS-41・TEST-SYS-43・TEST-SYS-47 で登録済み宛先の権限拒否、未登録、出力の保持と再解決を確認した。 |
| Tier1.IpcChannel、IpcMessage（[IpcChannel.lean](experiments/lean4/Fireball/Tier1/Interface/IpcChannel.lean)・[IpcMessage.lean](experiments/lean4/Fireball/Tier1/Interface/IpcMessage.lean)）、Tier2.GuestIpc（Syscall の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean)・Integration の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Integration/GuestIpc.lean)） | 宛先単位の競合・返信前再受信・時計の振分け・受信割当ての失効（TEST-IPCR-30）（[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts)）、同一要求への返信と取消し（[ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts)）、ゲストへの結果公開と未割当て時の受信拒否（TEST-SYS-48）（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）。 |
| StaticConfig.Service（[StaticConfig.lean](experiments/lean4/Fireball/Tier1/Core/StaticConfig.lean)）、Tier1.FaultNotice と依存順序（[Service.lean](experiments/lean4/Fireball/Tier1/Interface/Service.lean)） | サービス試験（[service_recovery.test.ts](experiments/tssim/tests/service_recovery.test.ts)） で古い障害通知、局所復旧、停止中の依存先維持、HAL 重複拒否、予約枠を扱う。 |
| Tier1.InterruptFIFO（[InterruptFIFO.lean](experiments/lean4/Fireball/Tier1/Core/InterruptFIFO.lean)）、Tier2.Vsoc、GuestRestart（[Execution.lean](experiments/lean4/Fireball/Tier2/Vsoc/Execution.lean)・Vsoc の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Vsoc/GuestRestart.lean)・[Interrupt.lean](experiments/lean4/Fireball/Tier2/Integration/Interrupt.lean)・Integration の [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean)）、Tier3.InterruptShutdown（[InterruptShutdown.lean](experiments/lean4/Fireball/Tier3/Integration/InterruptShutdown.lean)） | IRQ 保持とトラップ（[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)）、ゲスト単位の HALT・RESET（[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)）、サービス終了・割込み遮断・ISR 完了順序（[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)）。 |

RAM（[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean)）・ROM（[Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean)）・性能（[Base.lean](experiments/lean4/Fireball/Budget/Performance/Base.lean)） の条件式だけから TS の不具合や実測達成は判定しない。ベンチマークはバックログの既存項目で扱う。
