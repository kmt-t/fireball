# 接地点未特定の定理の仕分け

[観測の抽出](observations.md) で個別の接地点を特定できなかった定理を対象にした。[判定表](grounding-review.tsv) のキーは完全修飾名。生成時に対象集合との一致、重複、[要求一覧](../../docs/requires/requirement_list.md) の ID を検査する。定理別の画面で分類を選択できる。行番号付きの出力は `outputs/lean-review/grounding-review.csv`。

## 判定の範囲

次に何を確認すれば接地に近づくかで主判定を一つ選んだ。複数の作業が必要な場合は下表の上から優先した。要求候補は探索先なので、元の接地判定と逆引きの集計には加えていない。

| 主判定 | 判定基準と次の確認 |
| --- | --- |
| 接続定理候補 | 前後で別々に与えている入力や履歴を特定できた経路。両側の既存定理を利用する条件を下記で検討する |
| 独立オラクル | モデル内の整合性に加え、独立な解釈器、計測、レイアウト、対話列等との一致を調べる。既存試験を再利用できる場合を含む |
| 上位要求 | 領域固有の保証。要求に至る利用箇所や仕様節、必要な前提を確認する。追加定理が不要と確定したわけではない |
| 基礎補題 | 算術・表現・汎用の合成則やその例。適用先で仮定を満たすことを調べる。個々に製品要求を新設しない |

各経路の件数は初回判定時の対象数。取込みに伴い `outside_unchanged`、`reissue_after_last`、`refresh_scalar` と集計の `elapsed_exact`、`measure_exact`、`valid_exit`、`totals_exact`、中断の `yield_at_leaf`、`backedge_increment` は合成定理の利用先経由で照合先に届くため、接地点未特定の判定表から外した。相手側には対象外の定理も含む。検討範囲は現在の Fireball の宣言と式、記載した仕様・TS の経路。別の抽象化で同じ帰結を導ける可能性は残る。[検算例](GroundingChecks.lean) は既存モデルの引数を独立に変えた例と有限の照合例で、実装の不具合や到達可能性を示すものではない。再検算はこのディレクトリで `lake env lean GroundingChecks.lean` を実行する。

## 合成定理で確認した範囲

5経路の正式な定理は `lake build Fireball` で検証し、定理一覧に含める。[GroundingBridges.lean](GroundingBridges.lean) には中断の旧定理文と複数の中断理由を含む発行列の回帰例を置いた。再検算は `lake env lean GroundingBridges.lean` で行う。

| 定理 | Lean で示したこと | 実装への適用に残る条件 |
| --- | --- | --- |
| `reissuedInterval` | 最後の参照解放後の再発行が成功し、左側の総幅から求めた区間がプール内に収まる。その区間を新規貸与として初期化すると旧内容に依存せず、区間外は不変 | 割当てから初回公開まで同一の物理区間を使い、移譲と区別すること |
| `replyAdmission` | 受信者側で受理できた列を返信すると、復号結果はハンドル更新後の列に一致する。送信者側で再受理できる必要十分条件は更新後の資源ハンドルが重複せず、全資源が送信者に認可されること | 同じ取引の返還処理から重複排除と認可を導き、予約値の除外・書戻し成功と結ぶこと |
| `resetPublication` | RESET 受理時だけ再起動手続きを通す合成では、新実体の公開と、初回受理の全条件・回収・ロード・登録時の停止判定・起動成功の連言が同値 | 予約を同じ実体が一度だけ消費すること、拒否時と無関係な取引の状態保存、HALT との分岐 |
| `backedgeReturn` と `trace_eq` | 後方辺の到達判定と内部継続の設定から外部への返却を決定し、任意の判定列について発行列と yield 返却列が一致する | 実行が生成する中断候補と最深の再開位置の対応。観測の無効化や格納後の欠落は別扱い |
| `profileTotals` | 任意の有限な呼出木の列から生成した入退出記録の走査と、木から直接得た区間の集計が関数 ID ごとに回数・包括時間・自己時間で一致する。再帰や同一 ID の繰返しも含む | 実際の記録を同じ木に対応させること。記録欠落と不一致退出は別扱い |

[集計の参照モデル](Fireball/Tier3/Plugins/GuestProfiler.lean#L227) の `Reference.sound` は各呼出しの長さが時計一周未満で、直下の子の長さの合計が親の長さ以下であることを再帰的に要求する。子の時刻の物理的な包含や非重複は仮定せず、証明もしていない。空のスタックから開始し、各区間の退出時刻に開始時刻と長さの和を使う。補題 `scanSuffix` は任意の後続記録と呼出し元スタックを残したまま、完了した子の時間だけが親に加算されることを利用する。

## 形式仕様への取込み判定

判定単位は経路ごとの合成定理。配置先は `Fireball/` からの相対パス。取込み済みの定理は下位の保証を維持し、既存の要求と仕様で意味が決まる範囲に限定した。

| 判定 | 定理 | 配置先・候補 | 採用できる範囲 |
| --- | --- | --- | --- |
| 取込み済み | [replyAdmission](Fireball/Tier2/Syscall/GuestIpc.lean#L300) | [Tier2/Syscall/GuestIpc](Fireball/Tier2/Syscall/GuestIpc.lean) | 受信者が受理可能な合成済みの KV 列について、更新・復号後に送信者が再受理できる条件を規定する。任意の grant と表に対して成立する |
| 取込み済み | [resetPublication](Fireball/Tier2/Integration/GuestRestart.lean#L186) | [Tier2/Integration/GuestRestart](Fireball/Tier2/Integration/GuestRestart.lean) | 受理時だけ再起動手続きを呼ぶ式の成功条件。受理時と登録時の停止判定を分けたままにする。拒否と起動失敗を none だけで識別する用途には使わない |
| 取込み済み | [reissuedInterval](Fireball/Tier1/Interface/LoanPool.lean#L607) | [Tier1/Interface/LoanPool](Fireball/Tier1/Interface/LoanPool.lean) | Foundation の MemoryIsolation を追加 import し、同一区間を新規貸与として初期化する場合に限定。対象は最後の参照解放後の同じ幅の再発行。任意の分割・併合や実際の公開順は含まない |
| 取込み済み | [profileTotals](Fireball/Tier3/Plugins/GuestProfiler.lean#L302) | [Tier3/Plugins/GuestProfiler](Fireball/Tier3/Plugins/GuestProfiler.lean) | 呼出木から記録と期待値を別々に作る参照モデルを同梱する。Calls、durations、sound、records、spans、samples は専用名前空間に置き、scanSuffix と validSpans は非公開に保つ。公開契約は整合した木に対する関数別集計に限定 |
| 取込み済み | [backedgeReturn](Fireball/Tier3/Integration/JitDispatch.lean#L184) と [trace_eq](Fireball/Tier2/Observability/Events.lean#L186) | Tier3/Integration/JitDispatch と Tier2/Observability/Events | `backedgeEvents` の元の定理文は、内部継続しない場合の系として維持した |

取込み前の定理文が正式な定理から導けることと、独自公理を使わないことを確認した。

### 接地までに残る作業

[要求一覧](../../docs/requires/requirement_list.md) には5経路の観測の根拠がある。今回の範囲で新しい製品要求や外部オラクルを先に追加する必要は見つからなかった。以下の「照合基準」は出力を独立に判断するための比較対象で、TS 自身の出力を期待値にしない。既存試験で十分に観測できる場合はその試験を使う。

| 経路・要求 | 仕様と形式化の残り | 照合基準と既存試験 |
| --- | --- | --- |
| 再貸与・MemoryIsolation | [TS の reserve と fill](../tssim/src/tier2_runtime/memory.ts#L337) の offset をプール基点からの相対位置として対応付ける。初回公開より前の初期化と、移譲時の非初期化を区別する | [TEST-MEM-35](../../docs/qa/tier1_interface/system_memory_test_spec.md#L24) の旧内容だけ異なる二履歴と隣接領域を使う。強い主張には再利用区間を独立に記録し、物理基点と相対位置を混同しないことが必要 |
| 返信・IPCRouter、ResourceLifecycle | [返信契約](../../docs/components/tier1_interface/ipc_router.md#L132) の変更前の検査と、返還後の有効性を分離。同じ取引で grant が対象資源上で単射となり、更新後の表が送信者へ権限を与えることを示す。要求と追加分の結合・整列も入力との対応が必要 | [TEST-SYS-57/58](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L79) の次回取得を使う。変換後の衝突と権限欠落を別々に拒否する例は、任意の grant を与えられる Lean 側で検査できる |
| 終了・StateConsistency | [終了手順](../../docs/components/tier2_runtime/runtime_vsoc.md#L529) に沿い、予約消費と回収を同じ実体に結び、通常終了と再起動を分ける。拒否時に旧実体が残ることと、受理後の起動失敗で旧実体が消えることを別の観測にする | [TEST-SYS-02/03](../../docs/qa/tier2_runtime/runtime_syscall_test_spec.md#L20) の後続命令、旧実体の有無、新実体の初期値、無関係な取引を使う。登録直前の停止は [既存の停止試験](../tssim/tests/tier2_runtime.test.ts#L1328) と照合 |
| 中断・Debug_Integrated | [drive](../tssim/src/tier2_runtime/interpreter.ts#L795) が扱う未完了の IPC は ipcWait、命令数上限で yield を選んだ経路は stepLimit として表す。実行からの候補生成と着地後の最深フレームを照合する | [TEST-OBS-12](../../docs/qa/tier2_runtime/runtime_observability_test_spec.md#L25) で Interpreter と JIT の外部返却列とイベント列を比較する |
| 集計・Debug_Integrated | [時間契約](../../docs/components/tier3_plugins/guest_profiler.md#L55) の一周未満の前提を維持する。実際の記録については関数 ID の対応と下位32ビットへの射影を接続する。欠落・不整合時の回復と呼出辺の集計は別の保証 | [TEST-PROF-15〜18](../../docs/qa/tier3_plugins/guest_profiler_test_spec.md#L29) と [再帰例](../tssim/tests/config_observability_virq.test.ts#L1729) を使う。任意の木の差分試験を行う場合は終了時刻の差分を再計算せず、元の木の区間長と直下の子の長さから期待値を算出する |

## 再貸与

4件。MemoryIsolation と [新規貸与時の時間的隔離](../../docs/components/tier1_interface/system_memory.md#L54) が対象。

- [reissue_after_last](Fireball/Tier1/Interface/LoanPool.lean#L285) は最後の参照が外れた区間の再発行を示す。[zero_refines_fresh と cleared_isolated](Fireball/Foundation/MemoryIsolation.lean#L84) は指定区間をゼロにした後の任意の有限な読書き列を既に扱う。
- **必要な接続**は、同じ発行操作から物理プールの基点、左側の区間列の合計幅、対象幅を得ること。基点に `bytes l` を足した位置から `n + 1` バイトを、初回の公開前に準備する。新規貸与なら旧内容だけが異なる二履歴で観測が一致し、区間外は不変。所有権の移譲と取消しは元の値を保つ経路へ分ける。抽象的な再発行の成否だけでは公開の順序やアドレスは決まらない。
- `differentInterval` は1バイトずれた初期化で旧値が区別できる例。[TS の初期化](../tssim/src/tier2_runtime/memory.ts#L340) と [TEST-MEM-35](../tssim/tests/scheduler_memory.test.ts#L700) を再利用する。分割・併合後に割当て側と初回マップ側の区間を別々に記録し、隣接領域と移譲も照合する。

## 返信

2件。IPCRouter と [追加資源を含む返信](../../docs/components/tier1_interface/ipc_router.md#L132) が対象。

- [scalar_not_loan と refresh_scalar](Fireball/Tier2/Syscall/GuestIpc.lean#L181) はスカラーを保つ。`reply_layout` は符号化を、`reply_resource_reusable` は変換後の表への登録・所有者・有効性を仮定して再利用を示す。[advance](Fireball/Tier2/Integration/GuestIpc.lean#L16) の正常完了はハンドル表を引数に持たない。
- **必要な接続**は、同じ受理済み取引の返信処理から更新後の表と変換を取り出し、要求分と追加分の全資源について上記三前提を導くこと。スカラー不変、合計8組以内、予約値以外、書戻し成功を合わせ、その返信を公開した送信者が読み出す列と比較する。[前回の返信結果の検討](integration-review.md) に対して、今回は貸与表の由来を扱う。
- `unboundReply` は復号成功と空の表による認可失敗の両立を示す。[TS の返信確定](../tssim/src/tier1_interface/ipc.ts#L540) と [TEST-SYS-57/58](../tssim/tests/tier2_runtime.test.ts#L1401) を起点に、送信者の実体、取引番号、資源別の新旧ハンドルと次回の認可結果を照合する。

## 終了

2件。StateConsistency と [終了要求の受理と拒否](../../docs/components/tier2_runtime/runtime_syscall.md#L181) が対象。

- [exit_rejected_preserves と exit_once](Fireball/Tier2/Integration/GuestRestart.lean#L142) が保持するのは終了予約。[restart_registration_iff](Fireball/Tier2/Vsoc/GuestRestart.lean#L37) が扱う回収・登録手続きは別入力。前回比較した初回 HALT と WASI の受理条件より後の段階を扱う。
- **必要な接続**は、現行実体とその未完了取引を同じ状態から投影し、拒否時に予約・資源・IPC を保ち、受理時に同じ実体の予約を一度だけ消費して回収すること。HALT は再登録せず、RESET は回収成功、ロード成功、登録時の停止判定と起動成功が揃った場合だけ新実体を公開する。旧実体へ復帰せず、無関係な取引を保つことも比較する。
- `separateRegistration` では受理後に登録時の停止判定が真なら新実体は得られない。[TS の予約処理](../tssim/src/composition/create_system.ts#L482) と [TEST-SYS-02/03](../tssim/tests/tier2_runtime.test.ts#L1142) で、拒否、予約後の停止、失敗後の旧実体不在を別々に追う。

## 中断

2件。Debug_Integrated と [yield の記録条件](../../docs/components/tier2_runtime/runtime_observability.md#L166) が対象。

- [backedge_increment](Fireball/Tier3/Plugins/Jit/Yield.lean#L32) は閾値到達を示す。[yield_at_leaf](Fireball/Tier2/Observability/Events.lean#L19) は外から与えた returned が真なら最深の再開位置で1件、偽なら0件を示す。[arrive と resume](Fireball/Tier3/Integration/JitDispatch.lean#L59) の再開時の観測と、制御を返すときのイベントは時点が違う。
- [YieldBoundary](Fireball/Tier2/Observability/Events.lean#L154) で判定ごとの返却を決める。[landingEvents](Fireball/Tier3/Integration/JitDispatch.lean#L198) は後方辺の着地先 PC と最深フレームの PC が一致するとき、制御返却時の発行位置を導く。未完了の IPC が同じ位置から繰り返し返っても発行列の順序と重複回数が保たれる。
- `returnedFlag` は同じ閾値到達でも自由なフラグで0件と1件が選べる例。[TS の yieldAt](../tssim/src/tier2_runtime/interpreter.ts#L80) と [TEST-OBS-12](../tssim/tests/config_observability_virq.test.ts#L1352) で、外部への返却列とイベント列をモジュール・PC・理由ごとに突き合わせる。

## 集計

4件。Debug_Integrated と [関数別時間の合計](../../docs/components/tier3_plugins/guest_profiler.md#L55) が対象。

- [scan](Fireball/Tier3/Plugins/GuestProfiler.lean#L91) は各記録に更新を一つ返す。skip と unmatched も数える。[valid_exit と totals_exact](Fireball/Tier3/Plugins/GuestProfiler.lean#L202) は妥当な単一区間の退出と、別途与えた区間列の合計を示す。
- [profileTotals](Fireball/Tier3/Plugins/GuestProfiler.lean#L302) が走査結果と区間集計を接続する。非公開補題 `scanSuffix` は後続の記録と親スタックを任意に固定して完了更新列の一致を示し、`validSpans` は関数別に取り出した全区間が `totals_exact` の前提を満たすことを示す。実際のログと呼出木の対応、欠落時の回復、辺の集計は別に確認する。
- `nestedUpdates` は親5、子2の例で、完了順と包括合計7・自己合計5を照合する。[TS の加算](../tssim/src/tier3_plugins/profiler.ts#L100) と [TEST-PROF-15](../tssim/tests/config_observability_virq.test.ts#L1206) を起点に、参照用の呼出木から記録列と期待集計を別々に生成する。合計が一周を超える場合と単一呼出しが一周を超える場合を区別する。
