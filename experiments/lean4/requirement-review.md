# 要求からの逆引き

[要求一覧](../../docs/requires/requirement_list.md) の検証方法を起点に、各要求で観測すべき量と、既存の証跡で判断できる範囲を整理する。初回の対象は `7bd5487c`。要求の充足判定と仕様改定はこの表の対象外。

## 保証単位の仕分け

[保証別の判定表](requirement-guarantees.tsv) は 45 要求と代表 149 ID の組 177 件を 171 行に整理した。一つの試験で異なる判定が必要なら行を分け、同じ保証の入力違いはまとめた。試験 ID がない Size_20KSLOC と NotRTOS、題名で選んだ数値差分、プール全体の効率は ID 欄を `-` とした。件数は要求ごとの判定行であり、固有の試験数や充足率には換算しない。

| 分類 | 行数 | 判断の基準 |
|---|---:|---|
| 適合維持 | 116 | 要求・契約から決まる条件を、実装の観測、形式モデルまたは設計レビューで確認する。各行の範囲までを残す |
| 接地維持 | 34 | 仕様が予測する結果を外部の観測や独立に求めた期待値と照合できる。実装適合も同時に見る場合はこちらに数える |
| 共用 | 10 | 同じ証跡または未確認の条件を一箇所から参照する。共用元と参照側を二重に通過扱いしない |
| 計測 | 5 | 負荷・規模・効率は機能試験と分けて評価する。測定環境や製品の構成を確認する |
| 環境確認 | 3 | 実クライアントや物理ポートを使い、接続先までの結果を確認する |
| 追加候補 | 3 | 対象が条件を満たすときに実行する。現行の同期転送では観測できない |

### 期待値の独立性

- **外部 9 行**はネイティブ Wasm の数値結果・モジュール受理可否・関数ポインタの参照先とホスト時計による時刻範囲。**独立 25 行**は操作前の像、別算法、入力列、同じ初期条件での対照実行などから予測する。例えば CFG-15 の語単位の探索はバイト単位の循環探索と照合する。探索順を決めた方針そのものの妥当性までは示さない。
- 「要求」「仕様」は規範に直接照合する。定理を例示しただけの MEM-06、仕様の表を転記した許可行列、更新回数を測る HAL-05 は独立オラクルに数えない。
- Lean の関連定理と実行結果は要求別に参照する。独立オラクルとの一致は当該入力と観測に限る。全定理と TS の同値性や、仕様全体の接地を結論しない。

### 判定を見直した 13 行

仕様への適合を確認する 5 行では、判定対象の操作と観測位置を合わせた。

- SYS-42 と INT-80 は [同じ取引試験](../tssim/tests/ipc_select.test.ts#L547) を使う。登録した URI を一度解決し、2 回の送信中に経路検索がないことを確認する。受信側は同じロールの別 URI を拒否し、本来の受信者に同じ要求が到達する。受信者の権限検査で行う名前検索は送信の計数に含めない。
- HAL_Interface は時計の SYS-83 から [SYS-80・81](../tssim/tests/syscall.test.ts#L122) へ参照を移した。2 タスクで入出力方向と貸与解除時の所有者を照合する。[時計の測定](../tssim/tests/scenarios.test.ts#L168) は WASI に残す。
- [SCHED-03](../tssim/tests/tier1_core.test.ts#L491) は単独タスクの実行中、yield 直後、再入時を状態 API から観測する。外部デモの表示は未確認。
- HAL-08 は [ホストのストリーム](../tssim/src/tier3_platform/debugger_stream.ts#L5) が不正な検査和もそのまま渡すことと、[プラグイン](../tssim/src/tier3_plugins/debugger.ts#L108) の拒否を分ける。実機の責務分離は未確認。

独立した期待値と照合する 3 行では、対象の実装から正解を取得しない。

- [WASM-74](../tssim/tests/containers_vmmio_loader.test.ts#L1162) はスタック引数を揃え、copy の両即値と fill の即値を独立に変える。5 入力の受理可否をホスト Wasm と比較する。エラー文は TS だけの確認。
- [VSOC-67](../tssim/tests/dma_boundaries.test.ts#L153) は [N01〜N32](../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md#L123) を直接読み込む。成功直後にゲストから転送した全バイトを読み戻し、転送前のコピーと比較する。全領域と所有者、PTE、転送経路も照合する。非同期完了や物理キャッシュ、全水準対の網羅は主張しない。
- [INT-60](../tssim/tests/scenarios.test.ts#L644) はループバック TCP で固定した RSP フレームを送受信する。検査和を含む期待値に実装のパケット生成器を使わない。待受が必要なので通常の集計とは別に実行する。同じ行から分けた INT-129 は LLDB の関数名と停止 PC の一致を確認するまで「環境確認」に残す。

WASM-01〜03 の拒否理由は下記の拡張拒否試験で照合した。残る 4 行と HAL-05 の計測条件を示す。

| 要求 | 比較方法と判定の限界 |
|---|---|
| ConsolidatedHeap | [MEM-42](../tssim/tests/offset_allocator.test.ts#L127) は空き領域の正しさを検査する。効率の評価には同じ確保・解放履歴でのピーク、最大連続空き、拒否率の比較が必要。製品比較は未実施 |
| LowOverhead | [命令処理](../tssim/benchmarks/wasm_insn_bench.ts) の同一入力でウォームアップ後の中央値と WAMR の比較を使う。INTP-28 の AO 出力一致は意味論の検査に限る |
| LowOverheadSwitch | [タスク間引渡し](../tssim/benchmarks/direct_context_switch_bench.ts) の件数を固定し、直接引渡しと FIFO 復帰の内訳ごとに時間を測る。INT-50 の中断履歴と区別する。いずれのベンチマークも TS 上の比較に限る |
| Fast_Path_GPIO | [HAL-05 の計測条件](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L84) に従い同一実機で比較する。模擬ストアの呼出し回数だけでは遅延差は判定できない |
| Size_20KSLOC | [規模の計数規則](../../docs/architecture/resource_budget_estimation.md#L169) を使う。firmware の対象ファイルと構成が未確定のため合否は保留。TS や同梱アロケータを加算しない |

### 現行 TS の追加観測

| 試験 | 期待値の根拠と観測範囲 |
|---|---|
| [SCHED-02](../tssim/tests/tier1_core.test.ts#L511) | 他の実行可能タスク B、新規登録 C、yield した A の末尾追加順を照合。登録直後の実行主体が A のままであることも確認する |
| [SYS-91](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L176) | 操作別の仕様が定める数値を使い、拒否後の状態と再試行を照合する。終了手続き中の RESET はゲストの返却値と後続命令の書込みを別々に読む |
| [HAL-06](../tssim/tests/hal_direction.test.ts#L307) | 設定長と 1 B 超過を送受信で比較し、拒否後も同じ貸与を使えることを確認する。製品の即時停止は TS の失敗値から導けない |
| [VMMIO-25](../tssim/tests/containers_vmmio_loader.test.ts#L1184) | 物理実体の先頭から 4 B のビューに 8 B の変位を加えた位置を試験側で指定する。全バイトと操作回数を照合し、同じ操作の miss と hit を計数する。実機のバス測定は含まない |

残る追加候補は [vDMA の 3 行](../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md#L322)。[vdma_buffer](Fireball/Tier2/Memory/Devices.lean#L535) と [TS の同期コピー](../tssim/src/tier2_runtime/vmmio.ts#L1032) は完了通知の時刻や開始後の失敗を扱わない。VSOC-62・73 は保留と通知がある転送先、VSOC-63 は開始後失敗を返せる転送先で確認する。一般の FIFO 試験や事前拒否を流用しない。

実機での HAL-05 の計測、[HAL-07 の UART・RTT](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L26)、[INT-82 の物理ポート配送](../../docs/qa/integration_test_scenarios.md#L91) は未実施。SYS-91 の 7 項目は既存の操作別の表で管理する。

### 共用先と残した条件

[保証別の判定表](requirement-guarantees.tsv) の共用先は「種別 / 要求 / 試験 ID」で指定する。逆引き画面の「保証・共用」と CSV の shared、relatedSources から参照できる。

- **TS 8 行**。複数 ID を `+` で結んだ場合は共通の通過位置だけを使う。例えば IPCR-05・15 と INT-81 に共通するのは既知チャネルへの無権限送信。許可表と過大メッセージの拒否は別に残す。INT-02 と INT-82 は複数試験の観測を再利用し、一連の操作が通過したとは扱わない。VSOC-60 で共用できる非重複コピーは 8 B の例に限る。
- **形式 1 行**。IPCR-11 は [所有権の有限モデル](../model_checking/models/csp_handoff_model.py#L195) の同じ排他条件を参照する。実装の全資源に対する排他性は導けない。
- **未確認 1 行**。VSOC-73 は vDMA で追加要否を管理する。共用先は QA の条件だけを示し、近い試験の通過記録を流用しない。

[結合試験](../../docs/qa/integration_test_scenarios.md) から根拠のない判定を 3 件外した。INT-51 は CooperativeMultitasking の共有データ確認に、INT-100 は HAL_Interface の出力制御と入力エッジ購読に対応させた。INT-82 は構成で選んだ出力先への配送を残し、UART 固定の行を除いた。適合維持は試験条件を残す判断で、未実施の機器や同一 ExecEnv の履歴を合格に含めない。

逆引き画面の「全確認点」で「保証・」から始まる項目を選ぶと該当の判定だけを表示する。選択欄の件数は要求数。生成する `requirement-guarantees.csv` の relatedSources は共用先または ID・題名に対応する参照候補で、同じ試験の全アサーションが各行を証明するわけではない。生成時に要求と ID の組の過不足を検査する。以下の初回分類と ID 別の未確認条件は調査経緯として残す。追加の要否は保証別の判定表を優先する。

## QA への紐付け状況

代表 149 ID のうち、104 件は TS の通過名と一致し、別の 30 件は QA 表の紐付け欄または観測範囲の注記から証跡を特定できる。残り 15 件を `requirement-gaps.csv` に出力する。対照表の 40 件のうち、紐付け済みは 35 件、未解決は 5 件。INT-81 は 2 要求から参照される同一の試験として数える。

[判定表](requirement-evidence.tsv) で「紐付け済」とした行は、QA のリンクと試験名の先頭、TS の実行位置と通過記録を照合する。MEM-06 は Lean の具体例を参照し、下記の Lean コマンドで検証する。紐付けは観測範囲を示し、要求の充足や実機合格を意味しない。画面と要求表の一次通過数は初回の選定規則を維持し、追加の証跡は各試験の詳細に示す。

## 文書整理後に残る検証

[HAL の貸与](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L71)、[協調中断と共有メモリ](../../docs/qa/integration_test_scenarios.md#L220)、[SDK と libc](../../docs/qa/integration_test_scenarios.md#L469)、[拡張命令の拒否](../../docs/qa/specs/wasm_instruction_set_test_spec.md#L111) に、下記の HAL-05 を加えた計 8 ID は「文書整理済」で検索できる。対照表の scope は、現行試験で確認できる範囲を説明する QA の行を指す。旧試験の内容は記載した Git 版に対して `git grep -n 関数名 4a6b42f4` で確認できる。実行結果の再現とは区別する。

HAL-06 は TS の観測範囲を紐付けた。WASM-01〜03 は完全な拡張と不正な符号化を区別して照合した。Python からの移行で WASM-61・70・72・73 を追加で紐付けた。観測と独立モデルを追加した結果、現行の対照表でテストの再判定対象は 5 件、オラクル不足は 0 件。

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

### 当初の TS 補強 6 件（TS の対象条件は照合済み）

| ID | 要求・仕様と証明の範囲 | 追加前の試験で区別できなかった条件 |
|---|---|---|
| SCHED-02 | COOS_Deterministic。[実行可能列](../../docs/components/tier1_core/os_scheduler.md#L76) の末尾登録は `handoff_order` の直接移譲とは別操作 | tick 間の登録では、実行中の登録と yield による再登録の前後が逆でも通る。通知なし、B 待機中に A が C を登録し、B → C → A を確認する |
| SCHED-03 | CooperativeMultitasking・COOS_Deterministic。協調境界の履歴や通信モデルから単独タスクのキュー状態は決まらない | 2 タスクの FIFO では実行中に他の READY タスクがいない場合を確認できない。単独で yield 後の READY と次の RUNNING を追う |
| HAL-06 | HAL_Interface。[固定スロット](../../docs/components/tier3_platform/platform_driver.md#L182) の設定長に対し、`Stage3.busy` と `hal_phase_access` は競合とアクセス権を扱う | 999 B の拒否では境界の 1 B のずれを検出できない。TS の失敗値から製品の即時停止を推定しない |
| SYS-91 | NativeAPI_Export。[操作別の仕様・証明・通過試験](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L160) で拒否後の状態と返却値を分けた | [操作別の 7 項目](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L176) に限定する。例えば入力未着と貸与競合は同じ AGAIN でも失敗する段階が異なる |
| VMMIO-25 | PhysicalPassthrough。[物理アクセス](../../docs/components/tier2_runtime/runtime_vmmio.md) の `Stage3.cached_dispatch` はキャッシュ整合が前提。`sample_before_clear` は読出し値を扱う | 変位 0 では加算漏れを検出できない。非ゼロ変位の RAM とレジスタで同じ操作の miss と hit を比較し、許可時 1 回、拒否時 0 回を数える。実機の速度は別計測 |
| WASM-74 | WasmFCSubset。[命令セット](../../docs/specs/wasm_instruction_set.md) は memory.copy の両即値に 0 を要求。タグの受理と `bulk_oob_preserves_state` は即値検査を含まない | (0,0) の実行と (0,1) の拒否では第 1 即値の見落としが残る。オペランドを正しく与えた (1,0) を補う |

### Wasm 拡張の拒否 3 件（TS で照合済み）

[WASM-01〜03](../../docs/qa/specs/wasm_instruction_set_test_spec.md#L111) では、ホスト Wasm が受理する拡張と不正な対照を別々に用意する。[命令セット §2](../../docs/specs/wasm_instruction_set.md#L20) が理由を、[ローダー §4.3](../../docs/components/tier2_runtime/runtime_loader.md#L266) が失敗時の状態を定める。ホストによる受理は入力の妥当性だけを裏付ける。

- [WASM-01](../tssim/tests/rpn_annotations.test.ts#L1211) と [WASM-03](../tssim/tests/rpn_annotations.test.ts#L1238) の宣言は、[extended_limits と missing_limit](Fireball/Tier2/Loader/Link.lean#L291) で復号した上下限と欠落の扱いを区別する。
- [WASM-02](../tssim/tests/rpn_annotations.test.ts#L1226) と WASM-03 の命令は、[tagReason_accepted と extension_in_body](Fireball/Tier2/Loader/Link.lean#L276) で従来の受理集合を保ち、命令列中の位置によらず拒否する。副命令と即値の復号結果を前提とし、TS のバイト列処理との同値性までは証明していない。
- [LOAD-59](../tssim/tests/rpn_annotations.test.ts#L371) の単独 FD・FE と選択外 FC の拒否を維持する。完全な拡張と不正な対照の両方で、[置換失敗時の検査](../tssim/tests/rpn_annotations.test.ts#L429) を共用する。

### 当初の環境依存 3 件（libc 2 件を照合、HAL-05 は実機計測待ち）

[QA 用 C ゲスト](../tssim/tests/sdk/wasi_io.c) を Preview1 と Fireball リンク用 fixture の両方で実行する。[WASI の ABI](../../docs/specs/wasi_preview1_abi.md) と [結合試験の期待値](../../docs/qa/integration_test_scenarios.md#L412) への適合を確認する。両経路はホスト処理を共有するため、独立したオラクルによる相互検証には数えない。

- [INT-124](../tssim/tests/wasi_libc.test.ts#L61) は `Stage3.stdio_busy` と同一タスクの fd_write に加えて、別所有者の保護、libc の EAGAIN、解放後の再試行を同じ取引で確認する。
- [INT-126](../tssim/tests/wasi_libc.test.ts#L91) は `HostFile.after_close` や標準入力のエコーで扱わない短い read の末尾保存と無効 fd の libc 変換を確認する。旧試験の注入エラーは対象外。

### 単独追加不要 4 件

| ID | 判断の根拠 | 判定に含めない条件 |
|---|---|---|
| INT-02 | WasmPageAlignment はページ単位の管理をレビューする。[拡張後の可視性](Fireball/Tier2/Memory/AddressSpace.lean#L178) と WASM-31 の 1 → 3 ページ、LOAD-16 の 3 ページ目の共有読書きを使う | 同じゲストが grow(2) 直後に往復する順序 |
| INT-51 | LowOverheadSwitch は切替コストの計測。INT-50 は交互実行と全 RAM を扱い、`handoff_order` は順序を扱う | 同一 ExecEnv で逐次実行して合計 50500 を得ても退避・復帰の負荷は分からない |
| INT-82 | BufferedLogging。[ログの排出](../../docs/components/tier2_runtime/runtime_logging.md) の `batch_resume`・`stop_after_short` と辞書、選別、idle、出力の各試験を使う | [出力先](../../docs/components/tier3_platform/platform_driver.md#L188) は構成依存。UART 固定の手動 flush を要求せず、実ポートへの配送は構成ごとに確認する |
| INT-100 | Fast_Path_GPIO は HAL-05 で評価する。[SUBSCRIBE_EDGE](../../docs/components/tier2_runtime/hal_dispatch.md#L159) は pollable ハンドルを返す | 自身の出力反転で IRQ コールバックが発火する保証はない。実際の入力エッジと購読の検証は別条件 |

## 次の確認順

1. **実行環境を切り分ける。** テスト指定で関連通過を確認できなかった RSP_Transport_Selectable は [HAL-07/08](../../docs/qa/tier3_platform/platform_driver_test_spec.md#L26) が対象。[TS の UART と RTT](../tssim/src/tier3_platform/debugger_stream.ts#L5) はスタブ。RSP パーサへの入力だけでは物理経路の選択を確認できない。[vDMA の旧 Python 実績](../../docs/qa/tier2_runtime/runtime_vsoc_test_spec.md#L318) も現行 TS とは分ける。
2. **返却値の範囲を区別する。** SYS-91 は [経路別の照合結果](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L160) に挙げた条件を個別に確認した。専用 vIRQ・vDMA は別契約として扱う。
3. **証跡の過大評価と重複を避ける。** 23 ID を複数要求で共有している。共有だけで削除候補にせず、要求別に期待値を比較する。[結合試験の対応表](../../docs/qa/integration_test_scenarios.md#L88) では INT-50/51 から直接切替のスタック保存、INT-82 の手動 flush から idle 排出、時計の試験から GPIO の動作を推論できない。idle は [LOG-06](../tssim/tests/runtime_logging.test.ts#L96) を先に確認する。

[未照合の仕分け](requirement-gaps.tsv) は同名の通過記録がない 50 ID を次の調査先で一意に分類した。別名の関連試験 13、モデル検査 1、実機 2、外部環境 3、世代差 5、要調査 26。関連箇所が `-` の場合は QA の原行を表示する。例えば [IPCR-11](../../docs/qa/tier1_interface/ipc_router_test_spec.md#L41) は所有権の有限モデルを参照する。TS の同名試験を一律に追加すると、検証方法の異なる証跡が混ざる。

## 再生成

ルートから Bash と Node.js 24 で実行する。[要求試験の集計](requirement-tests.mjs) は INT-124・126 の通過記録を必須とする。WASI_SDK_PATH または WASI_SYSROOT を設定していない場合、CMake 3.26 以降、Ninja、wasm32 対応の Clang と LLVM ツールで同梱の wasi-libc の静的ライブラリをローカルビルドする。コンパイラは WASI_CC でも指定できる。通常の TS 試験では未設定時にこの 2 件をスキップする。

実行記録は毎回作り直す。試験ファイルと試験名は静的な ID と [個別選定した題名](requirement-links.mjs) で絞る。動的生成された名前や別の試験ランナーは取りこぼし得る。

```bash
set -eo pipefail
cd experiments/lean4
lake build Fireball
lake env lean OracleChecks.lean
lake env lean Inventory.lean | node inventory.mjs
lake env lean Observations.lean | node observations.mjs
lake env lean Fireball/Tier2/Memory/AddressSpace.lean
node requirement-tests.mjs
# INT-60 はループバック TCP が使える場合に別途実行
node --test --test-isolation=none --test-name-pattern="and TCP RSP" ../tssim/tests/scenarios.test.ts
node requirement-review.mjs
node --test --test-isolation=none inventory.test.mjs observations.test.mjs requirement-review.test.mjs
cd ../..
.venv/bin/python experiments/model_checking/runner.py
.venv/bin/python -m experiments.model_checking.check_coos_spec
node tools/select/check.mjs .venv/bin/python
```

生成先は Git 管理外の `outputs/lean-review/`。ブラウザで `requirements.html` を開く。要求単位の `requirements.csv`、要求と試験の組ごとの `requirement-cases.csv`、未照合 ID 単位の `requirement-gaps.csv`、全体の `requirements.json` を出力する。未照合集合が変化したら仕分けを再確認する。モデル検査と select の照合結果は別途コマンド出力で確認する。今回の select 照合では C++ IPC の製品トレースは未確認。

## 初回の期待値と実際の観測の照合

[判定表](requirement-evidence.tsv) は初回の「要調査」と「別名の関連試験」を合わせた 40 ID のうち現行の 39 ID と、世代差から移した VSOC-67 が対象。以下の分類表は初回 40 ID の内訳を示す。逆引き画面の確認点で絞り込める。生成した `requirement-evidence.csv` には QA 原文、期待値、関連要求、根拠の位置、観測結果、残る確認を 1 ID 1 行で収録した。主分類は次に行う作業で決めた。複数の不足は文書、オラクル、テストの順で併記している。

| 分類 | 主分類 | 併記を含む | 基準 |
|---|---:|---:|---|
| 文書 | 7 | 7 | 実行版やエラー表現を区別しないと既存記録を解釈できない |
| オラクル | 14 | 15 | 出力値だけで成立を決められず、独立の期待履歴や内部操作の観測が必要 |
| テスト | 14 | 33 | 入力、実行経路、判定項目に未確認の条件が残る |
| 紐付け | 5 | 5 | 選定した境界で既存の証跡を再利用できる |

- CFG-01、INT-81、VMMIO-17、WASM-46 は対応する TS 試験を参照する。MEM-06 は [Lean に既に ID と具体例がある](Fireball/Tier2/Memory/AddressSpace.lean#L84)。一次照合で TS の題名だけを見たことによる集計漏れ。
- [結合試験の履歴](../../docs/qa/integration_test_scenarios.md#L220) と [SDK の実行条件](../../docs/qa/integration_test_scenarios.md#L417) は、現行 TS の近い試験とは区別する。HAL-06 は競合の表現と入力が異なる。WASM-02/03 は [LOAD-59](../../docs/qa/tier2_runtime/runtime_loader_test_spec.md#L106) の単独バイト拒否と、完全な未対応命令の拒否理由を別々に確認する。これらの相違だけで仕様や実装の誤りとは判定しない。
- LOAD-10 では原本への参照と併存する複製も調べるため、節の参照先に加えて保持するビューと割当てを確認した。

一次照合 217 件と対照表の 75 件には重なりがあり、TS 通過記録は合計 258 件。判定表の証跡欄で ` + ` の後に置いた補助試験にも通過記録を要求する。前半は QA のリンクと題名を照合し、同じファイル内の複数試験を共通の題名先頭で参照できる。試験位置は test 宣言の行番号で照合し、生成時に指定した全位置の通過記録を要求する。アサーションの意味は人手で分類しているため、内容変更時には判定も見直す。証跡未特定は今回調べた範囲を示し、製品試験の不存在を断定しない。
