# 要求からの逆引き

[要求一覧](../../docs/requires/requirement_list.md) の検証方法を起点に、各要求で観測すべき量と、既存の証跡で判断できる範囲を整理する。初回の対象は `7bd5487c`。要求の充足判定と仕様改定はこの表の対象外。

## QA への紐付け状況

代表 149 ID のうち、98 件は TS の通過名と一致し、別の 9 件は QA 表の紐付け欄から証跡を特定できる。残り 42 件を `requirement-gaps.csv` に出力する。初回の 40 件の対照表は紐付け済み 9 件を含めて保持し、未解決は 31 件。INT-81 は 2 要求から参照される同一の試験として数える。

[判定表](requirement-evidence.tsv) で「紐付け済」とした行は、QA のリンクと試験名の先頭、TS の実行位置と通過記録を照合する。MEM-06 は Lean の具体例を参照し、下記の Lean コマンドで検証する。紐付けは観測範囲を示し、要求の充足や実機合格を意味しない。画面と要求表の一次通過数は初回の選定規則を維持し、追加の証跡は各試験の詳細に示す。

## 文書整理後に残る検証

[HAL の貸与](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L71)、[協調中断と共有メモリ](../../docs/qa/integration_test_scenarios.md#L220)、[SDK と libc](../../docs/qa/integration_test_scenarios.md#L469)、[拡張命令の拒否](../../docs/qa/specs/wasm_instruction_set_test_spec.md#L111) の計 7 ID は「文書整理済」で検索できる。対照表の scope は、現行試験で確認できる範囲を説明する QA の行を指す。旧試験の内容は記載した Git 版に対して `git grep -n 関数名 4a6b42f4` で確認できる。実行結果の再現とは区別する。

7 件ともテストの不足が残る。INT-50 はさらに境界ごとの判定に使うオラクルが必要。WASM-02・03 は完全な拡張命令を未対応機能、不正な符号化を不正バイナリとして扱う方向で別途検討する。Python からの移行で WASM-61・70・72・73 を追加で紐付けた。初回 40 件のうちオラクル不足は 13 件、テスト不足は 29 件、両方に該当するものは 11 件。

## オラクル不足の仕分け

[判定方法の表](requirement-oracles.tsv) はテスト ID 単位で管理する。逆引き画面の「判定方法」フィルタは要求数を表示する。試験単位の件数と対応は `requirement-oracles.csv` で確認できる。定理の関連付けは判定方法の候補であり、通過件数には加えない。

既存の形式仕様だけで全条件を判定できるものは当初の 15 件中 0 件だった。WASM-70・73 の観測を追加した後の 13 件について、次の主分類は、各試験で不足している判定のうち、何を用意すればよいかで決めた。

| 主分類 | 件数 | 判定の組み立て方 |
|---|---:|---|
| 形式仕様と観測 | 5 | Lean で許否や結果を求め、実行経路、呼出し回数、副作用を別に観測する |
| 観測 | 4 | 経路や割当てを追跡するか、成功時と失敗時の履歴を対にする。全体の動作モデルは不要 |
| 独立モデル | 3 | 入力と初期状態から期待する境界履歴や全領域の状態を作る。個別の定理は部分的に使える |
| 独立対応表 | 1 | 失敗条件からゲストに復帰するかを決め、復帰する場合の数値を引く |

### 再利用の境界

- [OracleChecks.lean](OracleChecks.lean) は既存の定義に具体値を与えて確認する。例えば [bulkStep](Fireball/Tier2/Memory/AddressSpace.lean#L263) で線形メモリの全バイトを求められる。[TS の差分試験](../tssim/tests/core_spec_diff.test.ts#L557) は操作前の RAM から全バイトの期待値を作り、DMA 呼出しを別に数える。飽和変換は Node.js の WebAssembly と比較する。実装自身の復号結果や変換結果を入力の正解として流用しない。
- [Stage3](Fireball/Tier2/Memory/Devices.lean#L403) の整合したキャッシュと単一ページの仮定を守る。VSOC-64 と VSOC-72 は、削除前の Git 版 `4a6b42f4` の `test_vdma.py` にある `expected_copy` と `test_dynamic_mapping_histories_preserve_bytes_and_access` を参考にできる。旧版は操作前のスナップショットや初期写像を実装から取得するため、現行の連続操作に使うときは初期値を試験側で決め、期待状態も実装から読み戻さずに更新する。INT-50 は [中断点の定理](Fireball/Tier3/Integration/JitDispatch.lean#L184) にシナリオ固有のループ状態を組み合わせる。
- SYS-91 は [ABI の値一覧](../../docs/specs/wasi_preview1_abi.md#L35) だけを許可集合にすると、[IPC の操作別規定](../../docs/components/tier2_runtime/runtime_syscall.md#L219) にある BUSY、CANCELED、NOTRECOVERABLE を落とす。返却値を決める根拠は入口ごとに持つ。IPC の場合は [GuestIpc.errno](Fireball/Tier2/Syscall/GuestIpc.lean#L235) で計算できる。

## 初回の結果の読み方

- 45 要求すべてに設計文書の直接参照がある。コンポーネント直下の設計書と資源見積書の計 27 文書で確認した。主参照はファイル内で最初に一致した要求タグを示す。WIT の各操作との一致は別途確認が必要。
- 既存の [定理側の経路](observations.md) で参照があるのは 23 要求。さらに 15 要求で関連する Lean 定理を選んだ。38 要求に対する候補は重複を除き 81 定理と 4 有限モデル。定理の前提・結論と実装の観測がどこまで一致するかは要求ごとに確認する。
- 形式対応を選ばなかった 7 件のうち、TaskSliceDurationLog は閾値と出力失敗時の保存条件、RSP_Transport_Selectable は物理経路の生バイト列が焦点。Fast_Path_GPIO、LowOverheadSwitch、Size_20KSLOC は計測、COOS_Transparent はデモ、NotRTOS は設計方針のレビューを優先する。
- [要求別の選定表](requirement-review.tsv) の basis と observation は期待値の決め方と観測対象を示す。外部処理系との差分、同じ割当ての保持、操作履歴、算術境界などを区別した。独立したオラクルの存在は一律に仮定しない。実行記録と QA の期待値を試験表で対照し、未確認の条件を remaining で追う。
- 43 要求に代表試験を選定。Size_20KSLOC と NotRTOS は試験 ID の選定外。149 ID 中 98 ID が通過した TS 試験名と一致した。別名を含む関連通過記録は 197 件。検証方法がテストの 27 要求中 26 件に関連通過記録がある。1 件でも関連があれば数えるため、全条件の合格率には使えない。

## 次の確認順

1. **実行環境を切り分ける。** テスト指定で関連通過を確認できなかった RSP_Transport_Selectable は [HAL-07/08](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L26) が対象。[TS の UART と RTT](../tssim/src/tier3_platform/debugger_stream.ts#L5) はスタブ。RSP パーサへの入力だけでは物理経路の選択を確認できない。[vDMA の旧 Python 実績](../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md#L318) も現行 TS とは分ける。
2. **既存試験の観測を照合する。** [SCHED-20〜22](../../docs/qa/tier1_core/os_scheduler_test_spec.md#L34) は [長時間区間の例](../tssim/tests/tier1_core.test.ts#L305) と閾値一致・超過時の件数・ログ失敗後の順序を対照する。[飽和変換の差分](../tssim/tests/core_spec_diff.test.ts#L113) ではホスト WebAssembly、wasmtime、Interpreter と JIT の組を別々に記録する。
3. **証跡の過大評価と重複を避ける。** 22 ID を複数要求で共有している。共有だけで削除候補にせず、要求別に期待値を比較する。[結合試験の対応表](../../docs/qa/integration_test_scenarios.md#L88) では INT-50/51 から直接切替のスタック保存、INT-82 の手動 flush から idle 排出、時計の試験から GPIO の動作を推論できない。idle は [LOG-06](../tssim/tests/runtime_logging.test.ts#L96) を先に確認する。

[未照合の仕分け](requirement-gaps.tsv) は同名の通過記録がない 51 ID を次の調査先で一意に分類した。別名の関連試験 13、モデル検査 1、実機 2、外部環境 3、世代差 5、要調査 27。関連箇所が `-` の場合は QA の原行を表示する。例えば [IPCR-11](../../docs/qa/tier1_interface/ipc_router_test_spec.md#L41) は所有権の有限モデルを参照する。TS の同名試験を一律に追加すると、検証方法の異なる証跡が混ざる。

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

[判定表](requirement-evidence.tsv) は初回の「要調査」と「別名の関連試験」を合わせた 40 ID が対象。逆引き画面の確認点で絞り込める。生成した `requirement-evidence.csv` には QA 原文、期待値、関連要求、根拠の位置、観測結果、残る確認を 1 ID 1 行で収録した。主分類は次に行う作業で決めた。複数の不足は文書、オラクル、テストの順で併記している。

| 分類 | 主分類 | 併記を含む | 基準 |
|---|---:|---:|---|
| 文書 | 7 | 7 | 実行版やエラー表現を区別しないと既存記録を解釈できない |
| オラクル | 14 | 15 | 出力値だけで成立を決められず、独立の期待履歴や内部操作の観測が必要 |
| テスト | 14 | 33 | 入力、実行経路、判定項目に未確認の条件が残る |
| 紐付け | 5 | 5 | 選定した境界で既存の証跡を再利用できる |

- CFG-01、INT-81、VMMIO-17、WASM-46 は対応する TS 試験を参照する。MEM-06 は [Lean に既に ID と具体例がある](Fireball/Tier2/Memory/AddressSpace.lean#L84)。一次照合で TS の題名だけを見たことによる集計漏れ。
- [結合試験の履歴](../../docs/qa/integration_test_scenarios.md#L220) と [SDK の実行条件](../../docs/qa/integration_test_scenarios.md#L417) は、現行 TS の近い試験とは区別する。HAL-06 は競合の表現と入力が異なる。WASM-02/03 は [LOAD-59](../../docs/qa/tier2_runtime/runtime_loader_test_spec.md#L106) の単独バイト拒否と、完全な未対応命令の拒否理由を別々に確認する。これらの相違だけで仕様や実装の誤りとは判定しない。
- LOAD-10 と VMMIO-32 は観測の強さが課題。元のバッファを参照していても別途複製を持てる。拒否後に値が保存されても物理読出しが無かったとは言えない。試験数を増やす前に割当てとアクセスの回数を観測する。

一次照合 198 件と対照表の 32 件には重なりがあり、TS 通過記録は合計 214 件。試験位置は test 宣言の行番号で照合し、生成時に指定した全位置の通過記録を要求する。アサーションの意味は人手で分類しているため、内容変更時には判定も見直す。証跡未特定は今回調べた範囲を示し、製品試験の不存在を断定しない。
