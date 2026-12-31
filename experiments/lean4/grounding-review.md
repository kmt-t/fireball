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

以下の件数は接続の検討に使う対象内の既存定理数。相手側には対象外の定理も含む。検討範囲は現在の Fireball の宣言と式、記載した仕様・TS の経路。別の抽象化で同じ帰結を導ける可能性は残る。[検算例](GroundingChecks.lean) は既存モデルの引数を独立に変えた例と有限の照合例で、実装の不具合や到達可能性を示すものではない。再検算はこのディレクトリで `lake env lean GroundingChecks.lean` を実行する。

## 合成定理で確認した範囲

[GroundingBridges.lean](GroundingBridges.lean) をこのディレクトリで `lake env lean GroundingBridges.lean` により検査する。五つの定理はレビュー用で、既存の定理一覧の母集団には含めていない。以下は各経路の検討のうち、定理として示せた部分と実装への適用時に残る条件。後続の節は元の判定根拠と試験の照合先を示す。

| 定理 | Lean で示したこと | 実装への適用に残る条件 |
| --- | --- | --- |
| `reissuedInterval` | 最後の参照解放後の再発行が成功し、左側の総幅から求めた区間がプール内に収まる。その区間を新規貸与として初期化すると旧内容に依存せず、区間外は不変 | 割当てから初回公開まで同一の物理区間を使い、移譲と区別すること |
| `replyAdmission` | 受信者側で受理できた列を返信すると、復号結果はハンドル更新後の列に一致する。送信者側で再受理できる必要十分条件は更新後の資源ハンドルが重複せず、全資源が送信者に認可されること | 同じ取引の返還処理から重複排除と認可を導き、予約値の除外・書戻し成功と結ぶこと |
| `resetPublication` | RESET 受理時だけ再起動手続きを通す合成では、新実体の公開と、初回受理の全条件・回収・ロード・登録時の停止判定・起動成功の連言が同値 | 予約を同じ実体が一度だけ消費すること、拒否時と無関係な取引の状態保存、HALT との分岐 |
| `backedgeEvents` | 有効なカウンタで後方辺を取った結果の yielded を返却フラグにすると、閾値到達時だけ葉の位置に1件発行する | 実際の制御返却と停止時の葉を同じ実行結果から得ること。他の中断理由やデバッガ停止は対象外 |
| `profileTotals` | 任意の有限な呼出木の列から生成した入退出記録の走査と、木から直接得た区間の集計が関数 ID ごとに回数・包括時間・自己時間で一致する。再帰や同一 ID の繰返しも含む | 実際の記録を同じ木に対応させること。記録欠落と不一致退出は別扱い |

集計の `sound` は各呼出しの長さが時計一周未満で、直下の子の長さの合計が親の長さ以下であることを再帰的に要求する。子の時刻の物理的な包含や非重複は仮定せず、証明もしていない。空のスタックから開始し、各区間の退出時刻に開始時刻と長さの和を使う。補題 `scanSuffix` は任意の後続記録と呼出し元スタックを残したまま、完了した子の時間だけが親に加算されることを利用する。

## 再貸与

4件。MemoryIsolation と [新規貸与時の時間的隔離](../../docs/components/tier1_interface/system_memory.md#L54) が対象。

- [reissue_after_last](Fireball/Tier1/Interface/LoanPool.lean#L284) は最後の参照が外れた区間の再発行を示す。[zero_refines_fresh と cleared_isolated](Fireball/Foundation/MemoryIsolation.lean#L84) は指定区間をゼロにした後の任意の有限な読書き列を既に扱う。
- **必要な接続**は、同じ発行操作から物理プールの基点、左側の区間列の合計幅、対象幅を得ること。基点に `bytes l` を足した位置から `n + 1` バイトを、初回の公開前に準備する。新規貸与なら旧内容だけが異なる二履歴で観測が一致し、区間外は不変。所有権の移譲と取消しは元の値を保つ経路へ分ける。抽象的な再発行の成否だけでは公開の順序やアドレスは決まらない。
- `differentInterval` は1バイトずれた初期化で旧値が区別できる例。[TS の初期化](../tssim/src/tier2_runtime/memory.ts#L340) と [TEST-MEM-35](../tssim/tests/scheduler_memory.test.ts#L700) を再利用する。分割・併合後に割当て側と初回マップ側の区間を別々に記録し、隣接領域と移譲も照合する。

## 返信

2件。IPCRouter と [追加資源を含む返信](../../docs/components/tier1_interface/ipc_router.md#L132) が対象。

- [scalar_not_loan と refresh_scalar](Fireball/Tier2/Syscall/GuestIpc.lean#L181) はスカラーを保つ。`reply_layout` は符号化を、`reply_resource_reusable` は変換後の表への登録・所有者・有効性を仮定して再利用を示す。[advance](Fireball/Tier2/Integration/GuestIpc.lean#L16) の正常完了はハンドル表を引数に持たない。
- **必要な接続**は、同じ受理済み取引の返信処理から更新後の表と変換を取り出し、要求分と追加分の全資源について上記三前提を導くこと。スカラー不変、合計8組以内、予約値以外、書戻し成功を合わせ、その返信を公開した送信者が読み出す列と比較する。[前回の返信結果の検討](integration-review.md) に対して、今回は貸与表の由来を扱う。
- `unboundReply` は復号成功と空の表による認可失敗の両立を示す。[TS の返信確定](../tssim/src/tier1_interface/ipc.ts#L540) と [TEST-SYS-57/58](../tssim/tests/tier2_runtime.test.ts#L1397) を起点に、送信者の実体、取引番号、資源別の新旧ハンドルと次回の認可結果を照合する。

## 終了

2件。StateConsistency と [終了要求の受理と拒否](../../docs/components/tier2_runtime/runtime_syscall.md#L181) が対象。

- [exit_rejected_preserves と exit_once](Fireball/Tier2/Integration/GuestRestart.lean#L142) が保持するのは終了予約。[restart_registration_iff](Fireball/Tier2/Vsoc/GuestRestart.lean#L37) が扱う回収・登録手続きは別入力。前回比較した初回 HALT と WASI の受理条件より後の段階を扱う。
- **必要な接続**は、現行実体とその未完了取引を同じ状態から投影し、拒否時に予約・資源・IPC を保ち、受理時に同じ実体の予約を一度だけ消費して回収すること。HALT は再登録せず、RESET は回収成功、ロード成功、登録時の停止判定と起動成功が揃った場合だけ新実体を公開する。旧実体へ復帰せず、無関係な取引を保つことも比較する。
- `separateRegistration` では受理後に登録時の停止判定が真なら新実体は得られない。[TS の予約処理](../tssim/src/composition/create_system.ts#L482) と [TEST-SYS-02/03](../tssim/tests/tier2_runtime.test.ts#L1139) で、拒否、予約後の停止、失敗後の旧実体不在を別々に追う。

## 中断

2件。Debug_Integrated と [yield の記録条件](../../docs/components/tier2_runtime/runtime_observability.md#L166) が対象。

- [backedge_increment](Fireball/Tier3/Plugins/Jit/Yield.lean#L32) は閾値到達を示す。[yield_at_leaf](Fireball/Tier2/Observability/Events.lean#L19) は外から与えた returned が真なら最深の再開位置で1件、偽なら0件を示す。[arrive と resume](Fireball/Tier3/Integration/JitDispatch.lean#L58) の再開時の観測と、制御を返すときのイベントは時点が違う。
- **必要な接続**は、同じ実行結果から制御返却の有無、理由、停止時に確定した最深の再開位置を得ること。その結果をモジュール境界越しに伝播しても、外側で返した回数とイベント数が一致し、内部継続とデバッガ停止だけでは発行しないことを示す。閾値判定だけを全理由に流用できない。
- `returnedFlag` は同じ閾値到達でも自由なフラグで0件と1件が選べる例。[TS の yieldAt](../tssim/src/tier2_runtime/interpreter.ts#L80) と [TEST-OBS-12](../tssim/tests/config_observability_virq.test.ts#L1352) で、外部への返却列とイベント列をモジュール・PC・理由ごとに突き合わせる。

## 集計

4件。Debug_Integrated と [関数別時間の合計](../../docs/components/tier3_plugins/guest_profiler.md#L55) が対象。

- [scan](Fireball/Tier3/Plugins/GuestProfiler.lean#L91) は各記録に更新を一つ返す。skip と unmatched も数える。[valid_exit と totals_exact](Fireball/Tier3/Plugins/GuestProfiler.lean#L202) は妥当な単一区間の退出と、別途与えた区間列の合計を示す。
- **必要な接続**は、入退出が整合し、各呼出しが時計一周未満で直下の子区間が親の内部で重ならない履歴について、走査中のスタックと未完了区間を対応させること。完了更新だけを関数 ID 別に集めた回数・包括時間・自己時間が同じ履歴から得た区間の集計と一致することを帰納的に示す。欠落時は不一致退出のリセットと既に完了した子の保持を別に確認する。
- `nestedUpdates` は親5、子2の例で、完了順と包括合計7・自己合計5を照合する。[TS の加算](../tssim/src/tier3_plugins/profiler.ts#L100) と [TEST-PROF-15](../tssim/tests/config_observability_virq.test.ts#L1206) を起点に、参照用の呼出木から記録列と期待集計を別々に生成する。合計が一周を超える場合と単一呼出しが一周を超える場合を区別する。
