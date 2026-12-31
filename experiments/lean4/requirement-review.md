# 要求からの逆引き

[要求一覧](../../docs/requires/requirement_list.md) の検証方法を起点に、各要求で観測すべき量と、既存の証跡で判断できる範囲を整理する。初回の対象は `7bd5487c`。要求の充足判定と仕様改定はこの表の対象外。

## QA への紐付け状況

代表 149 ID のうち、99 件は TS の通過名と一致し、別の 23 件は QA 表の紐付け欄から証跡を特定できる。残り 27 件を `requirement-gaps.csv` に出力する。初回の対照表から対象外の 1 件を除いた 39 件のうち、紐付け済みは 23 件、未解決は 16 件。INT-81 は 2 要求から参照される同一の試験として数える。

[判定表](requirement-evidence.tsv) で「紐付け済」とした行は、QA のリンクと試験名の先頭、TS の実行位置と通過記録を照合する。MEM-06 は Lean の具体例を参照し、下記の Lean コマンドで検証する。紐付けは観測範囲を示し、要求の充足や実機合格を意味しない。画面と要求表の一次通過数は初回の選定規則を維持し、追加の証跡は各試験の詳細に示す。

## 文書整理後に残る検証

[HAL の貸与](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L71)、[協調中断と共有メモリ](../../docs/qa/integration_test_scenarios.md#L220)、[SDK と libc](../../docs/qa/integration_test_scenarios.md#L469)、[拡張命令の拒否](../../docs/qa/specs/wasm_instruction_set_test_spec.md#L111) に、下記の HAL-05 を加えた計 7 ID は「文書整理済」で検索できる。対照表の scope は、現行試験で確認できる範囲を説明する QA の行を指す。旧試験の内容は記載した Git 版に対して `git grep -n 関数名 4a6b42f4` で確認できる。実行結果の再現とは区別する。

7 件とも QA の全条件との一致は未確認。WASM-02・03 は完全な拡張命令を未対応機能、不正な符号化を不正バイナリとして扱う方向で別途検討する。Python からの移行で WASM-61・70・72・73 を追加で紐付けた。観測と独立モデルを追加した結果、現行の対照表でテストの再判定対象は 16 件、オラクル不足は 0 件。

## オラクル不足の仕分け

[判定方法の表](requirement-oracles.tsv) はテスト ID 単位で管理する。未解決の項目があるときだけ逆引き画面に「判定方法」の絞り込みが現れる。試験単位の件数と対応は `requirement-oracles.csv` で確認できる。定理の関連付けは判定方法の候補であり、通過件数には加えない。

既存の形式仕様だけで全条件を判定できるものは当初の 15 件中 0 件だった。WASM-70・73 と形式仕様に観測を加えた 5 件に続き、HAL-05・LOAD-10・SCHED-22 で判定方法を確認した。INT-50・VSOC-64・72 には独立モデルを追加した。SYS-91 は操作別の仕様と既存の証明から判定できるため、残る作業をテストに分類した。NativeAPI_Export に関連する既存の定理を 2 件から 22 件に広げた。要求全体の参照先は重複を除き 106 定理となった。

[HAL_Interface](../../docs/requires/requirement_list.md#L75) の代表試験は [HAL-28](../tssim/tests/hal_direction.test.ts#L64) で方向付きの単一貸与、確定と公開、返却後の失効を追う。[IPC_ZeroCopy](../../docs/requires/requirement_list.md) が複製を禁じる対象は移譲するメッセージ本体であり、HAL バッファの値の複製は許される。物理 DMA による CPU 非介在を要求の判定から除外した。初回の 15 件のうち、判定方法を確認したのは 14 件、対象外は 1 件である。

### 独立モデルを追加した 3 件

| 試験 | 期待値の決め方 | 確認の範囲 |
|---|---|---|
| [INT-50](../tssim/tests/yield_history.test.ts#L73) | 反復数から進捗、部分和、ポインタ、全 RAM を求め、命令列から中断 PC を決める | 2 個の vSoC を交互に動かし、通常実行と RPN で各 24 回の中断、スタック、READY 順と完了結果を照合した |
| [VSOC-64](../tssim/tests/dma_boundaries.test.ts#L91) | 実容量、ページ境界、余白、32 bit 上限から両端の許否と転送後の全領域を求める | ゲスト両入口で拒否時の転送抑止、所有者と PTE の保存、再利用を確認した。ゼロ長は memory.copy のみ |
| [VSOC-72](../tssim/tests/dma_history.test.ts#L102) | 貸与ごとの実体、所有者、写像と内容を操作列から更新する | Stage 3 で 4 系列を照合した。移譲中の SHM は両者の拒否を調べ、内容は次の付与直後に照合した |

### 観測を追加した 3 件

| 試験 | 観測結果 | 確認の範囲 |
|---|---|---|
| [SCHED-22](../tssim/tests/tier1_core.test.ts#L479) | 同一の時計と入力で、書込みの返却値を 16 byte と 0 byte に変えても、全ステップの READY 順・状態・実行結果が一致した | SCHED-20・21 の閾値前後と、経過時間の上位ワードも確認した |
| [LOAD-10](../tssim/tests/rom_indexing.test.ts#L49) | 13 種類の節の位置、原本参照、保持ビュー、アリーナの要求列、バイト列の生成とコピーを照合した | TS のパースと節取得を対象とする。起動時の Data 適用や JS エンジン内部は含めない |
| [HAL-05](../tssim/tests/hal_observations.test.ts#L9) | 直接ストアと汎用 MMIO 呼出しをホスト・IPC・デバイス更新の回数で区別した | [GPIO 実機の確認](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L84) はテスト不足として残した |

### 形式仕様と実行時の観測を組み合わせた 5 件

[Lean の具体例](OracleChecks.lean) と TS の試験は独立に実行する。双方で同じ条件の許否や上限・下限を確認し、TS ではさらに次の点を調べる。実行経路の一致を Lean の証明だけからは導かない。

| 試験 | 形式仕様の範囲 | TS の判定と参照先 |
|---|---|---|
| HAL-01 | `StaticConfig.lookup_exact` はサービスとロールによる許可集合を定める | [送信ごとの判定と受信順](../tssim/tests/hal_direction.test.ts#L231)。明示した行列で既定ポリシーなら通る debugger を拒否する |
| VMMIO-32 | `Stage3.other_denied` は非所有者のアクセスを拒否する | [SHM の読書き回数](../tssim/tests/transfer_observations.test.ts#L15)。拒否後に値を戻してもアクセスを検出する |
| VSOC-68 | `Stage3.cached_transfer` の仮定は整合したキャッシュ。片端の `translate` を検査する | [ゲスト両入口と TLB の実測](../tssim/tests/transfer_observations.test.ts#L151)。全領域の比較と拒否後の再利用を含む |
| VSOC-71 | `Stage3.translate` は FC と登録の条件を検査する | [不適格な端点での開始前拒否](../tssim/tests/transfer_observations.test.ts#L161)。後続命令と転送・ストアの呼出しを観測する |
| WASM-64 | `evalFcSat` は丸めと切捨てを終えた値を受け取る | [単一変換の JIT 実行](../tssim/tests/core_spec_diff.test.ts#L632)。生の入力はホスト Wasm と比較し、隣接値の WASM-62・63 も紐付けた |

### 再利用の境界

- [OracleChecks.lean](OracleChecks.lean) は既存の定義に具体値を与えて確認する。例えば [bulkStep](Fireball/Tier2/Memory/AddressSpace.lean#L263) で線形メモリの全バイトを求められる。[TS の差分試験](../tssim/tests/core_spec_diff.test.ts#L557) は操作前の RAM から全バイトの期待値を作り、DMA 呼出しを別に数える。飽和変換は Node.js の WebAssembly と比較する。実装自身の復号結果や変換結果を入力の正解として流用しない。
- [Stage3](Fireball/Tier2/Memory/Devices.lean#L403) の整合したキャッシュと単一ページの仮定を守る。VSOC-64 と VSOC-72 の [転送モデル](../tssim/tests/dma_reference.ts) は初期値を試験側で決め、毎回の期待状態を実装から読み戻さずに更新する。INT-50 は [中断点の定理](Fireball/Tier3/Integration/JitDispatch.lean#L184) にシナリオ固有のループ状態を組み合わせる。
- SYS-91 は [ABI の値一覧](../../docs/specs/wasi_preview1_abi.md#L35) だけを許可集合にすると、[IPC の操作別規定](../../docs/components/tier2_runtime/runtime_syscall.md#L219) にある BUSY、CANCELED、NOTRECOVERABLE を落とす。返却値を決める根拠は入口ごとに持つ。IPC の場合は [GuestIpc.errno](Fireball/Tier2/Syscall/GuestIpc.lean#L235) で計算できる。

## 初回の結果の読み方

- 45 要求すべてに設計文書の直接参照がある。コンポーネント直下の設計書と資源見積書の計 27 文書で確認した。主参照はファイル内で最初に一致した要求タグを示す。WIT の各操作との一致は別途確認が必要。
- 既存の [定理側の経路](observations.md) で参照があるのは 23 要求。さらに 15 要求で関連する Lean 定理を選んだ。38 要求に対する候補は重複を除き 81 定理と 4 有限モデル。定理の前提・結論と実装の観測がどこまで一致するかは要求ごとに確認する。
- 形式対応を選ばなかった 7 件のうち、TaskSliceDurationLog は閾値と出力失敗時の保存条件、RSP_Transport_Selectable は物理経路の生バイト列が焦点。Fast_Path_GPIO、LowOverheadSwitch、Size_20KSLOC は計測、COOS_Transparent はデモ、NotRTOS は設計方針のレビューを優先する。
- [要求別の選定表](requirement-review.tsv) の basis と observation は期待値の決め方と観測対象を示す。外部処理系との差分、同じ割当ての保持、操作履歴、算術境界などを区別した。独立したオラクルの存在は一律に仮定しない。実行記録と QA の期待値を試験表で対照し、未確認の条件を remaining で追う。
- 43 要求に代表試験を選定。Size_20KSLOC と NotRTOS は試験 ID の選定外。149 ID 中 98 ID が通過した TS 試験名と一致した。別名を含む関連通過記録は 197 件。検証方法がテストの 27 要求中 26 件に関連通過記録がある。1 件でも関連があれば数えるため、全条件の合格率には使えない。

## テスト不足とした 16 ID の再判定

[要求別の検証方法と定理](requirement-review.tsv) から、仕様が区別する入力や結果を抽出し、[通過試験の観測と残る確認](requirement-evidence.tsv) に照らした。件数は QA の ID 単位。元のシナリオで未観測の条件は「テスト」のまま残し、追加の要否は「残る確認」の先頭で区別する。別々の試験で観測した事実を一続きの実行としては扱わない。

### TS補強 6 件

| ID | 要求・仕様と証明の範囲 | 既存試験で区別できない条件 |
|---|---|---|
| SCHED-02 | COOS_Deterministic。[実行可能列](../../docs/components/tier1_core/os_scheduler.md#L76) の末尾登録は `handoff_order` の直接移譲とは別操作 | tick 間の登録では、実行中の登録と yield による再登録の前後が逆でも通る。通知なし、B 待機中に A が C を登録し、B → C → A を確認する |
| SCHED-03 | CooperativeMultitasking・COOS_Deterministic。協調境界の履歴や通信モデルから単独タスクのキュー状態は決まらない | 2 タスクの FIFO では実行中に他の READY タスクがいない場合を確認できない。単独で yield 後の READY と次の RUNNING を追う |
| HAL-06 | HAL_Interface。[固定スロット](../../docs/components/tier3_platform/platform_driver.md#L182) の設定長に対し、`Stage3.busy` と `hal_phase_access` は競合とアクセス権を扱う | 999 B の拒否では境界の 1 B のずれを検出できない。TS の失敗値から製品の即時停止を推定しない |
| SYS-91 | NativeAPI_Export。[操作別の仕様・証明・通過試験](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L160) で拒否後の状態と返却値を分けた | [未確認の 7 項目](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L176) に限定する。例えば入力未着と貸与競合は同じ AGAIN でも失敗する段階が異なる |
| VMMIO-25 | PhysicalPassthrough。[物理アクセス](../../docs/components/tier2_runtime/runtime_vmmio.md) の `Stage3.cached_dispatch` はキャッシュ整合が前提。`sample_before_clear` は読出し値を扱う | 変位 0 では加算漏れを検出できない。非ゼロ変位の RAM とレジスタで同じ操作の miss と hit を比較し、許可時 1 回、拒否時 0 回を数える。実機の速度は別計測 |
| WASM-74 | WasmFCSubset。[命令セット](../../docs/specs/wasm_instruction_set.md) は memory.copy の両即値に 0 を要求。タグの受理と `bulk_oob_preserves_state` は即値検査を含まない | (0,0) の実行と (0,1) の拒否では第 1 即値の見落としが残る。オペランドを正しく与えた (1,0) を補う |

### 拒否理由を保留 3 件

Wasm32Only が対象外とする機能をロード時に拒否できるかは確認が必要。`Loader.Opcode.accept_iff` と `body_iff` の入力は復号済みのタグで、失敗理由を含まない。[命令セット §2](../../docs/specs/wasm_instruction_set.md#L20) と [ローダー §4.3](../../docs/components/tier2_runtime/runtime_loader.md#L266) で対象外の主命令の扱いが異なる。現行 TS の理由を期待値として固定しない。

- WASM-01 は [limits のフラグ](../tssim/src/tier2_runtime/wasm/module.ts#L241) で拒否される。正常な 32 bit 版から Memory64 と Table64 を一方ずつ変え、命令の分類と分けて扱う。
- WASM-02 は完全な SIMD 命令、WASM-03 は共有メモリ宣言と完全な Atomic 命令が対象。宣言で拒否された場合は命令の検査を未確認とする。LOAD-59 の単独の 0xFD と 0xFE は不完全な符号化の証跡として残す。

### 環境依存 3 件

- HAL-05 の Fast_Path_GPIO は計測指定。[GPIO の通常経路](../../docs/components/tier2_runtime/hal_dispatch.md#L156) と高速パスの遅延を同一実機で比べる。模擬レジスタの更新 1 回、host 呼出しと IPC 各 0 回は経路の証跡に限る。
- INT-124 と INT-126 は WASI_Implementation の [ゲスト側変換](../../docs/components/tier3_platform/libfireball.md) を [SDK 両構成](../../docs/qa/integration_test_scenarios.md#L417) で確認する。INT-124 の `Stage3.stdio_busy` と同一タスクの fd_write では、別所有者の保護、libc の EAGAIN、解放後の再試行を一連で確認できない。INT-126 の `HostFile.after_close` と標準入力のエコーでは、短い read の末尾保存と無効 fd の libc 変換を確認できない。旧試験の注入エラーを一律には復元しない。

### 単独追加不要 4 件

| ID | 判断の根拠 | 判定に含めない条件 |
|---|---|---|
| INT-02 | WasmPageAlignment はページ単位の管理をレビューする。[拡張後の可視性](Fireball/Tier2/Memory/AddressSpace.lean#L178) と WASM-31 の 1 → 3 ページ、LOAD-16 の 3 ページ目の共有読書きを使う | 同じゲストが grow(2) 直後に往復する順序 |
| INT-51 | LowOverheadSwitch は切替コストの計測。INT-50 は交互実行と全 RAM を扱い、`handoff_order` は順序を扱う | 同一 ExecEnv で逐次実行して合計 50500 を得ても退避・復帰の負荷は分からない |
| INT-82 | BufferedLogging。[ログの排出](../../docs/components/tier2_runtime/runtime_logging.md) の `batch_resume`・`stop_after_short` と辞書、選別、idle、出力の各試験を使う | [出力先](../../docs/components/tier3_platform/platform_driver.md#L188) は構成依存。UART 固定の手動 flush を要求せず、実ポートへの配送は構成ごとに確認する |
| INT-100 | Fast_Path_GPIO は HAL-05 で評価する。[SUBSCRIBE_EDGE](../../docs/components/tier2_runtime/hal_dispatch.md#L159) は pollable ハンドルを返す | 自身の出力反転で IRQ コールバックが発火する保証はない。実際の入力エッジと購読の検証は別条件 |

## 次の確認順

1. **実行環境を切り分ける。** テスト指定で関連通過を確認できなかった RSP_Transport_Selectable は [HAL-07/08](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L26) が対象。[TS の UART と RTT](../tssim/src/tier3_platform/debugger_stream.ts#L5) はスタブ。RSP パーサへの入力だけでは物理経路の選択を確認できない。[vDMA の旧 Python 実績](../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md#L318) も現行 TS とは分ける。
2. **返却値の観測を補う。** SYS-91 は [経路別の照合結果](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L160) に挙げた条件を既存の個別試験で確認する。専用 vIRQ・vDMA は別契約として扱う。
3. **証跡の過大評価と重複を避ける。** 22 ID を複数要求で共有している。共有だけで削除候補にせず、要求別に期待値を比較する。[結合試験の対応表](../../docs/qa/integration_test_scenarios.md#L88) では INT-50/51 から直接切替のスタック保存、INT-82 の手動 flush から idle 排出、時計の試験から GPIO の動作を推論できない。idle は [LOG-06](../tssim/tests/runtime_logging.test.ts#L96) を先に確認する。

[未照合の仕分け](requirement-gaps.tsv) は同名の通過記録がない 50 ID を次の調査先で一意に分類した。別名の関連試験 13、モデル検査 1、実機 2、外部環境 3、世代差 5、要調査 26。関連箇所が `-` の場合は QA の原行を表示する。例えば [IPCR-11](../../docs/qa/tier1_interface/ipc_router_test_spec.md#L41) は所有権の有限モデルを参照する。TS の同名試験を一律に追加すると、検証方法の異なる証跡が混ざる。

## 再生成

ルートから Bash と Node.js 24 で実行する。実行記録は毎回作り直す。試験ファイルと試験名は静的な ID と [個別選定した題名](requirement-links.mjs) で絞る。動的生成された名前や別の試験ランナーは取りこぼし得る。

```bash
set -eo pipefail
cd experiments/lean4
lake build Fireball
lake env lean OracleChecks.lean
lake env lean Inventory.lean | node inventory.mjs
lake env lean Observations.lean | node observations.mjs
lake env lean Fireball/Tier2/Memory/AddressSpace.lean
node requirement-tests.mjs
node requirement-review.mjs
node --test --test-isolation=none inventory.test.mjs observations.test.mjs requirement-review.test.mjs
cd ../..
.venv/bin/python experiments/model_checking/runner.py
.venv/bin/python -m experiments.model_checking.check_coos_spec
node tools/select/check.mjs .venv/bin/python
```

生成先は Git 管理外の `outputs/lean-review/`。ブラウザで `requirements.html` を開く。要求単位の `requirements.csv`、要求と試験の組ごとの `requirement-cases.csv`、未照合 ID 単位の `requirement-gaps.csv`、全体の `requirements.json` を出力する。未照合集合が変化したら仕分けを再確認する。モデル検査と select の照合結果は別途コマンド出力で確認する。今回の select 照合では C++ IPC の製品トレースは未確認。

## 初回の期待値と実際の観測の照合

[判定表](requirement-evidence.tsv) は初回の「要調査」と「別名の関連試験」を合わせた 40 ID のうち現行の 39 ID が対象。以下の分類表は初回 40 ID の内訳を示す。逆引き画面の確認点で絞り込める。生成した `requirement-evidence.csv` には QA 原文、期待値、関連要求、根拠の位置、観測結果、残る確認を 1 ID 1 行で収録した。主分類は次に行う作業で決めた。複数の不足は文書、オラクル、テストの順で併記している。

| 分類 | 主分類 | 併記を含む | 基準 |
|---|---:|---:|---|
| 文書 | 7 | 7 | 実行版やエラー表現を区別しないと既存記録を解釈できない |
| オラクル | 14 | 15 | 出力値だけで成立を決められず、独立の期待履歴や内部操作の観測が必要 |
| テスト | 14 | 33 | 入力、実行経路、判定項目に未確認の条件が残る |
| 紐付け | 5 | 5 | 選定した境界で既存の証跡を再利用できる |

- CFG-01、INT-81、VMMIO-17、WASM-46 は対応する TS 試験を参照する。MEM-06 は [Lean に既に ID と具体例がある](Fireball/Tier2/Memory/AddressSpace.lean#L84)。一次照合で TS の題名だけを見たことによる集計漏れ。
- [結合試験の履歴](../../docs/qa/integration_test_scenarios.md#L220) と [SDK の実行条件](../../docs/qa/integration_test_scenarios.md#L417) は、現行 TS の近い試験とは区別する。HAL-06 は競合の表現と入力が異なる。WASM-02/03 は [LOAD-59](../../docs/qa/tier2_runtime/runtime_loader_test_spec.md#L106) の単独バイト拒否と、完全な未対応命令の拒否理由を別々に確認する。これらの相違だけで仕様や実装の誤りとは判定しない。
- LOAD-10 では原本への参照と併存する複製も調べるため、節の参照先に加えて保持するビューと割当てを確認した。

一次照合 205 件と対照表の 61 件には重なりがあり、TS 通過記録は合計 237 件。試験位置は test 宣言の行番号で照合し、生成時に指定した全位置の通過記録を要求する。アサーションの意味は人手で分類しているため、内容変更時には判定も見直す。証跡未特定は今回調べた範囲を示し、製品試験の不存在を断定しない。
