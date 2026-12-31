# Tier 間の張り合わせレビュー

対象は e07e2d42 の名前付き定理のうち、定理文が他の Tier を直接参照するもの。個別の判定と理由は [integration-review.tsv](integration-review.tsv) に置く。[定理一覧の生成手順](README.md#ラウンド2の定理一覧)で HTML、CSV、JSON へ反映する。HTML の「全判定」で分類を選び、依存種別やモジュールと組み合わせて確認できる。

## 判定の読み方

[層ベース設計](../../docs/architecture/sheaf_design.md) §2・§3.1 に従い、同じ取引、状態、操作の前後を両側に制限して照合した。ここで扱う識別子、応答語、操作列には二値の相対差だけで決まらない条件があるため、直接照合を用いた。レビューの主判定を上から優先して一件につき一つ付けた。

| 主判定 | 判断基準 |
| --- | --- |
| 接続条件不足 | 対象の経路を下位の判定から上位の結果まで通すには、現在の定理の外にある条件の対応を示す必要がある。下記に比較する経路を限定した。 |
| 重複・系 | 中心となる保証の投影、場合分け、既存補題の合成に整理できる。名前付きの利用先や個別の結論は残せる。 |
| 内部構造依存 | 下位の状態表現や定義の分岐を上位が直接たどる部分を、下位の保存則や共通の観測へまとめる候補。 |
| 張り合わせ成立 | 明示した仮定の下で、両側の共有値・状態遷移・結論の対応を確認できた。 |
| 独立保証 | 優先順位、状態の不変性、帰納の一歩など、それ自体に保持すべき主張がある。 |

[crossings.tsv](crossings.tsv) の「内部構造」は定理文に現れる表現の分類である。例えば `halt_local` は取引の両端を観測するが、証明は下位の `retire_local` を適用する。今回の主判定は「張り合わせ成立」とした。依存数や利用元の有無だけで削除の可否を決めない。未検査の全経路にまで成立を拡張しない。

## 接続条件を追加で確認する経路

[IntegrationReview.lean](IntegrationReview.lean) に検算用の命題と具体例を置いた。各例は個別のモデルに入力できる組を比較する。実装でその組に到達できるとの主張は含まない。以下の TS 行番号は参照実装の照合箇所であり、製品の正しさ・活性・全入力の網羅は未確認。

### 1. 受信権限と配送

[要求](../../docs/requires/requirement_list.md#L70) の IPCRouter、[受信契約](../../docs/components/tier1_interface/wit/ipc_router_contract.wit#L75)、[送信側の待機](../../docs/components/tier2_runtime/runtime_syscall.md#L89) を照合した。

- [receive_still_waits](Fireball/Tier2/Integration/GuestIpc.lean#L29) は受理した要求を配送しても送信側が待機を続けることを示す。入力には受信主体が無い。[receiveBound](Fireball/Tier1/Interface/IpcChannel.lean#L36) は未割当てなら同じ待機台帳を保持して拒否する。一方、台帳だけの操作では配送済みに進める。
- [assignedDelivery](IntegrationReview.lean#L16) では同じ検索結果、チャネル、要求番号、待機台帳を使用した。受信成功と送信側の待機継続の連言は、割当てと現在の所有者が一致する条件と同値になる。これは [receive_waiting_iff](Fireball/Tier1/Interface/IpcChannel.lean#L76) から導ける。
- 残る条件は、認可された受信だけを配送として渡し、拒否時には両側を進めないこと。TS は [ipc.ts](../tssim/src/tier1_interface/ipc.ts#L472) で対象を絞り、[syscall.ts](../tssim/src/tier2_runtime/syscall.ts#L354) で受信成功と待機・拒否を分ける。TEST-IPCR-30 が旧割当てを扱う。

### 2. 正常返信と結果公開

[IPC_ZeroCopy](../../docs/requires/requirement_list.md#L60) と [応答待ちの予約値](../../docs/components/tier1_interface/wit/ipc_router_contract.wit#L44)、[返信元と実体の条件](../../docs/components/tier1_interface/ipc_router.md#L135) を照合した。

- [reply_after_receive](Fireball/Tier2/Integration/GuestIpc.lean#L34) は配送済みの要求番号を照合し、任意の自然数を公開できる。[IpcMessage.step](Fireball/Tier1/Interface/IpcMessage.lean#L52) は受信主体、割当てキー、応答コードを検査する。[具体例](IntegrationReview.lean#L32) では同じ 0xffffffff を片方が拒否し、もう片方が成功値として扱う。受理前の値をそのまま渡せない。
- [replyCode](IntegrationReview.lean#L39) は有効なコードを同じ受信者・割当てで返信すると、メッセージとゲストの結果語が一致することを確認する。要求番号とメモリの割当てキーは別の識別子。両者を等置しても同一の現行取引に属する根拠にならない。
- 次は現行取引から受信者・メッセージ・送信者を一緒に取り出し、応答の事前検査と返還が成功した場合に公開を接続する。拒否時は再試行できる状態を保存する。ゲストメモリへの書戻し失敗はトラップとして分ける。[ipc.ts](../tssim/src/tier1_interface/ipc.ts#L529) と [予約値の拒否試験](../tssim/tests/ipc_select.test.ts#L191)、[syscall.ts](../tssim/src/tier2_runtime/syscall.ts#L305) を参照。

### 3. 取消しと貸与の復元

[IPCRouter](../../docs/requires/requirement_list.md#L70)、[取消し契約](../../docs/components/tier1_interface/wit/ipc_router_contract.wit#L69)、[資源回収](../../docs/components/tier1_interface/ipc_router.md#L138)、[出力領域](../../docs/components/tier2_runtime/runtime_syscall.md#L238) を照合した。

- [cancel_preserves_output](Fireball/Tier2/Integration/GuestIpc.lean#L41) は待機・配送済みの両段階で一つの出力語を保存する。[同じ台帳と呼出し](IntegrationReview.lean#L48) でも、外部入力 failed を変えるだけで errno は 11 と 56 に分かれる。[cancel_bound](Fireball/Tier1/Interface/IpcChannel.lean#L182) が示す単一領域の返還・回収だけでは、旧マッピングの復元成功は決まらない。
- 同じ取引の貸与列を要求順に固定し、一件でも復元に失敗したかを failed と結ぶ必要がある。生存時は応答二語を保ち、返還されたハンドルだけを更新する。送信者終了時は回収し、新たに同じ番号を得た主体へ結果を渡さない。書戻しトラップは errno とは分ける。
- [ipc.ts](../tssim/src/tier1_interface/ipc.ts#L461) は復元失敗を集約し、[syscall.ts](../tssim/src/tier2_runtime/syscall.ts#L294) は返還値と errno を処理する。未貸与・全成功・部分失敗・送信者終了を同じモデルで区別するのが次の課題。

### 4. WASI の終了と管理側の受理

[NativeAPI_Export](../../docs/requires/requirement_list.md#L45)、[SYS_HALT](../../docs/components/tier2_runtime/runtime_syscall.md#L181)、[WASI_PROC_EXIT](../../docs/components/tier2_runtime/runtime_syscall.md#L281)、[WASI の証明範囲](../../docs/specs/wasi_preview1_abi.md#L128) を照合した。

- [proc_exit_never_returns_to_guest](Fireball/Tier2/Integration/GuestRestart.lean#L95) の文書上の対象は認証済みの初回呼出し。Lean の procExit は live だけで停止可否を決め、[requestExit](Fireball/Tier2/Integration/GuestRestart.lean#L122) は current と pending も検査する。取引が空でも既に予約があれば管理側は BUSY になる。
- [firstExit](IntegrationReview.lean#L74) で current が真、pending が空、同じ実体と取引列という条件の下、HALT 受理と指定コードによる終了の同値を証明した。ここは追加の状態定義を要しない。管理側の認証や後続命令を実行しないことはこの同値の外にある。
- [create_system.ts](../tssim/src/composition/create_system.ts#L482) は実行主体・予約・取引を検査し、拒否をトラップにする。TEST-SYS-84 は通常と転送経由の終了を扱う。

### 5. JIT の直接連結と通常経路

[WASM 実行の要求](../../docs/requires/requirement_list.md#L36) に対し、具体的な連結条件は [jit_runtime.md](../../docs/components/tier3_plugins/jit_runtime.md#L58) と [jit_abi.md](../../docs/components/tier2_runtime/jit_abi.md#L84) にある。

- [linked_unlinked](Fireball/Tier3/Integration/JitDispatch.lean#L155) は枠の範囲、選ばれた入口と所有ブロックの一致、そのブロックの参照値が同じ枠であることを仮定する。両経路に同じ語列を渡すため、未書戻し語の有無は観測できない。[no_dangling_chain_after_rotate](Fireball/Tier3/Plugins/Jit/Cache.lean#L125) の結論は接続先の枠番号が残ることまで。
- [具体例](IntegrationReview.lean#L90) は回転後の枠 1 への連結を保ちながら、別入力のブロック参照を無効値 255 にした。直接経路は trace 1、通常経路は解釈となる。これは live 仮定が必要な理由で、定理の反例ではない。
- [jit_runtime.ts](../tssim/src/tier3_plugins/jit/jit_runtime.ts#L509) は同一関数・対象ブロック・退避なしを検査し、[jit_cache.ts](../tssim/src/tier3_plugins/jit/jit_cache.ts#L481) は常駐と面を検査する。登録時だけでなく、回転・解除・枠再利用後も、残った連結の所有者と参照表が一致することを示したい。Oldest への新規連結禁止と既存連結の維持を区別する。TEST-JITR-150 は条件分岐の両経路を比較する。

## 再検算

`experiments/lean4` で以下を実行する。検算用宣言は Fireball の import ツリー外に置き、名前付き定理の棚卸しと分けた。

```sh
lake build Fireball
lake env lean IntegrationReview.lean
```

候補5件の推移的公理は IPC の3件が `propext`、残る2件が `propext`、`Quot.sound`、`Classical.choice`。検算用の名前付き補題はファイル末尾の `#print axioms` で確認する。公開済み呼出しの不変性についても `settled` を用いた別証明を試した。既存の公開定理を消す判断は、利用元と仕様上の参照を確認してから行う。
