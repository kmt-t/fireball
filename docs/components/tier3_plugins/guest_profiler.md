# ゲストプロファイラプラグイン設計書
<!-- evidence:
     implementation: experiments/tssim/src/tier3_plugins/profiler.ts
     test: docs/qa/tier3_plugins/guest_profiler_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} {META_StaticDI} {GLOBAL_Policy_Memory} {RuntimeEventSink} -->
本コンポーネントは、Tier 2 の [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md) が定める `{RuntimeEventSink}` 契約の具象実装として関数入退出イベントを直接受け取り、固定辞書ログ（`0x0501` / `0x0502`）へ変換する Tier 3 プラグインである。32 バイトの `EventRingSink` を前段に挟む二重バッファ構成を必須としない。デバイス上で時間統計やコールグラフを集計しない。集計器はホスト専用ツールである。

プロファイラは Runtime の実行状態を変更しない。停止、再開、ステップ、メモリ書込みは Debugger プラグインの責務である。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->
本コンポーネントは **Tier 3 (プラグイン・リーフコンポーネント: Plugin Leaf Component)** に属する。Runtimeイベントをログへ写す変換器と、ホスト専用集計器を含む。イベント生成とtick周波数はTier 2の [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md) を正本とする。ログ符号化は [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md) を正本とする。

## 3. 静的モデル

### 3.1 データ構造
- **`GuestProfiler`**: `LoggerPort` を借用し、関数入退出イベントをプロファイル辞書レコードへ変換する。
- **`ProfileLogRecord`**: ホスト集計用に復号したイベントID、関数ID、呼出ID、32ビットtickを保持する値である。
- **`ProfileReport`**: ホストで集計した関数別回数・包括時間・自己時間、呼出辺、対応しない退出数を返す。集計時間はログ欠落を含む可能性がある。

### 3.2 内部ブロック図
```mermaid
flowchart LR
    Runtime --> Events[FUNCTION_ENTER / FUNCTION_EXIT]
    Events --> Plugin[GuestProfiler]
    Plugin --> Logger[Tier 2 Logger]
    Logger --> Bus[Best-effort debug output]
    Bus --> Decode[Host decode]
    Decode --> Aggregate[Host aggregate]
    Aggregate --> Report[Function and edge summaries]
```

プロファイラは実行時に関数スタック、辺表、時間統計表、欠落状態を持たない。ホスト集計器はRuntime実行経路からimportしない。

## 4. 動的モデル

### 4.1 ログ変換と時間意味論
<!-- traceability: {Debug_Integrated} {MultiModule_Support} {RuntimeEventSink} TEST-PROF-10 TEST-PROF-11 -->

[runtime_observability.md](docs/components/tier2_runtime/runtime_observability.md) の `module_id` は定義元の初回登録枠番号、`function_id` はそのモジュール内の関数番号である。別名や再 export を経由しても同じ実行本体は同じ組を持つ。リングにはこの組をそのまま記録する。

プロファイラは [system_config.md](docs/components/tier1_core/system_config.md) の `FB_CONF_MAX_FUNCTIONS` を F とし、入退出時に `module_id × F + function_id` を計算してログの第 1 引数に渡す。対応表は持たない。未公開の候補、識別子の欠落、構成範囲外の組からはログを生成しない。構成上限の積が 16 ビットの ID 空間に収まる条件はプロファイラを有効にする場合だけ課す。

ホストは同じランタイムの生存期間ごとにログを集計し、収録時の F で第 1 引数を割った商と余りから登録枠と関数番号を復元する。呼出辺のキーは上位 16 ビットを親、下位 16 ビットを子のプロファイル用 ID とする。ホスト集計器は 16 ビットを超える ID を拒否する。辞書 ID、引数数、時刻形式は従来どおりである。過去にモジュール内番号だけを記録したログから定義元を復元することはできない。

`FUNCTION_ENTER` は `0x0501`、`FUNCTION_EXIT` は `0x0502` として `log_event(DEBUG, id, function_id, call_id, tick & 0xFFFF_FFFF)` へ渡す。`TRAP` と `DEBUG_STOP` を含むその他のイベントは無視する。トラップ時の各フレーム退出はRuntimeが発行する `FUNCTION_EXIT` から記録する。

ホスト集計器は記録順に入退出スタックを処理する。進入時はフレームを積む。退出時に先頭の関数 ID と呼出 ID がともに一致し、直下の子の包括時間の合計が自身の包括時間以下のとき、そのフレームを取り出し、呼出回数と時間を確定する。親が残っていれば、親からこの子への呼出辺もここで 1 回加算する。

先頭がない場合、ID が一致しない場合、または子の合計が自身の包括時間を超える場合は、その退出を未対応とし、`unmatchedExits` を 1 増やし、未完了のフレームをすべて破棄する。途中のフレームとの対応は探さない。完了済みの子の時間と呼出辺を含む確定済みの集計は保持し、次の進入を新しい根とする。入力末尾に残ったフレームは、その呼出しも親からの辺も集計せず、未対応退出数にも加えない。進入と退出が対で欠落した場合など、残った記録だけでは不整合を検出できないことがある。

各呼出しの包括時間は `(exit_tick - enter_tick) & 0xFFFF_FFFF` で求める。正しく対応した入退出列では、直下の子の区間は互いに重ならず親の区間内に収まる。子の包括時間は任意精度整数で加算し、合計を 32 ビットに丸めずに親の包括時間と比較する。親の自己時間は包括時間からこの合計を引いた値であり、等しい場合は 0 となる。孫の時間は子の包括時間に含まれる。個々の区間は 2³² tick 未満を前提とする。ちょうど一周した場合と経過時間がゼロの場合は同じ入退出 tick になり、ログだけでは区別できない。

ホストは呼出しごとに求めた包括時間と自己時間を、関数 ID ごとにそれぞれ任意精度整数で加算する。累計には 32 ビットのマスクを適用しない。TS の `FunctionSummary.inclusiveTicks` と `selfTicks` は `bigint`、呼出回数は従来の `number` とする。デバイスの tick 記録とログの引数幅は変わらない。

デバッグ出力バスは到達と正しさを保証せず、ログレコードは欠落しうる。ホスト集計は欠けた区間を推定せず、結果が欠落を含む可能性を明記する。リング溢れや書込み失敗に対する追加の欠落計数はプロファイラに設けない。

### 4.2 単一シンク結線と併用時のファンアウト
Runtime 観測の発行契約（[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md)） により、集計対象は公開済みゲストの実行に限る。候補の start はホスト集計器に渡る前に配送対象から外れる。呼出し辺は公開済みの呼出しだけから作る。

`GuestProfiler` は `{RuntimeEventSink}` の `record(event)` を直接実装し、イベント発生順に `0x0501` / `0x0502` を `LoggerPort` へ渡す。`EventRingSink` と同時に有効な構成では、コンポジションルート（`RuntimeComposer`）が静的ファンアウトで双方の `record(event)` へ同一イベントを配送する。時刻は [runtime_observability.md](docs/components/tier2_runtime/runtime_observability.md) §3.3 で確定した値を使い、ログの tick はリングの 64 ビット時刻の下位 32 ビットと一致する。プロファイル単体構成でも配送側が時刻を付け、`EventRingSink` は生成しない。プロファイラ自身は時計を持たない。時刻が欠けたイベントを直接渡された場合は、有効な 0 と区別できないためログを生成しない。

## 5. インターフェース定義

### 5.1 Runtimeイベント変換
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 関数入退出イベントを固定辞書ログへ変換する。 |
| 入力 | `RuntimeEventV1`（`{RuntimeEventSink}` 契約の `record(event)` で直接受信） |
| 出力 | `0x0501` / `0x0502`、引数は関数ID・呼出ID・tickの順。tickは下位32ビット。 |
| 副作用 | Tier 2 `LoggerPort.log_event` への追記要求。リング溢れ時の挙動は `runtime_logging.md` に従う。 |
| 非機能 | 関数入退出以外を無視し、Runtime状態を変更しない。 |

### 5.2 ホスト集計
<!-- traceability: {Debug_Integrated} TEST-PROF-12 TEST-PROF-13 -->

ホストは入力レコード数を N として、関数表に `min(N, 65536)` 件、呼出辺表に N 件の領域を確保する。対応が取れた退出 1 件が関数表と呼出辺表に追加するキーは各表で最大 1 件である。関数 ID は 16 ビットである。既存キーの更新は枠を消費しない。空入力では両表とも容量 0 とする。

容量はホストが受け取った列から決まり、デバイスの構成定数や RAM 予算に含めない。領域確保や挿入に失敗した場合はホスト集計をエラーで終了する。デバッグバスの欠落可能性を理由に部分的なレポートを成功として返さない。

| 項目 | 内容 |
| :--- | :--- |
| 入力 | 同一辞書で復号した `ProfileLogRecord` の順序列 |
| 出力 | 関数別呼出回数・包括時間・自己時間、親子関数辺の呼出回数、対応しない退出数 |
| 時間 | §4.1 の循環差分は入退出の tick にだけ適用する。 |
| 不一致 | §4.1 に従い未対応退出を数え、空のスタックから再開する。 |
| 注意 | 結果はデバッグバス上で欠落した記録を含む可能性がある。 |

## 6. 制約達成の方策
<!-- traceability: {GLOBAL_Policy_Memory} {META_StaticDI} -->
- Runtime経路の `GuestProfiler` は関数入退出をログへ渡すだけである。
- 集計器はホスト専用で、Runtimeのイベント配送や実行経路からimportしない。
- 欠落は出力バスの性質として許容し、再送、推定、追加の欠落計数を導入しない。
- イベント、ログ辞書、tickの符号化の正本はTier 2仕様を参照する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
| 不変条件 | 説明 | 検証方法 |
| :--- | :--- | :--- |
| 符号化対応 | 入退出を正しい辞書IDと3引数で記録し、tickを32ビットへ丸める。 | TEST-PROF-01, TEST-PROF-02 |
| 関数の識別 | 定義元と関数番号を復元でき、異なる組が同じ関数や呼出辺に集計されない。 | TEST-PROF-10、TEST-PROF-11 |
| 時刻の共有 | 併用時に同一イベントの時刻を共有し、入力時刻が有効なら時計を読まない。 | TEST-PROF-20、TEST-PROF-21 |
| 順序保存 | 入力された関数入退出の順をログレコードでも保つ。 | TEST-PROF-03 |
| 集計容量 | 受け取った記録の全ての集計対象キーが収まる。 | TEST-PROF-12、TEST-PROF-13 |
| 累積時間 | 個々の区間が一周未満なら、複数周分の合計も正確に保持する。 | TEST-PROF-14、TEST-PROF-15 |
| ホスト集計 | 再帰・入れ子・tick循環の呼出数と時間を集計する。 | TEST-PROF-04, TEST-PROF-05, TEST-PROF-07 |
| 未対応退出 | 確定済みの集計を保ち、不一致をまたぐ呼出辺を作らない。 | TEST-PROF-06、TEST-PROF-16、TEST-PROF-17 |
| 時間の整合性 | 受理した呼出しでは自己時間と直下の子の包括時間の合計が自身の包括時間に等しい。矛盾した退出は未対応とする。 | TEST-PROF-18、TEST-PROF-19 |
| 非干渉 | プロファイルログ生成はゲスト結果・メモリ・globalを変えない。 | 統合TEST-PROF-08 |

[GuestProfiler.lean](experiments/lean4/Fireball/Tier3/Plugins/GuestProfiler.lean) の `GuestProfiler.round_trip` と `unique` は関数番号が F 未満なら逆変換と一意性が成立することを示す。`function_u16` は登録枠と構成の上限から ID の範囲を、`edge_u32` は両端の ID の範囲から辺の 32 ビット上限と逆変換を導く。

[ProfileTime.lean](experiments/lean4/Fireball/Tier3/Integration/ProfileTime.lean) の `GuestProfiler.fanout_time` は任意の時計列と読出し位置について、入力時刻の有無に応じた読出し回数と、リング時刻の下位 32 ビットとログ時刻の一致を示す。JIT フラグと入力の推定フラグを保持し、推定時計に由来するフラグはその時計を読んだ場合だけ追加する。

同じ名前空間の `slots_used` と `function_slots` は、処理済みの入力から得た相異なるキーの個数を制限する。`function_insert_fits` と `edge_insert_fits` は、任意の未処理列を残した時点で新規挿入のための空きがあることを示す。各表が処理済みのキーだけを重複なく保持することを前提とする。

同じ名前空間の `elapsed_exact` は任意の開始時刻と一周未満の経過時間について、下位 32 ビットの差分が経過時間と一致することを示す。`measure_exact` は直下の子の時間合計が親の時間以下という条件から自己時間を導く。`totals_exact` はこれらの条件を満たす任意長の呼出区間列で、累積結果が各区間の真の時間の和に一致することを示す。`one_turn_ambiguous` は一周分の情報が消える例を示す。

`valid_exit` は上記の条件を満たす区間が正しい時間で受理されることを示す。`accepted_time` は退出が受理されたことから、自己時間と子の合計の和が包括時間に等しく、自己時間が包括時間以下であることを導く。

`profileTotals` は、空のスタックから完全な入退出列を走査して得た関数 ID 別の呼出回数・包括時間・自己時間が、同じ呼出木から直接集計した値と一致することを示す。参照モデル `GuestProfiler.Reference` は、各区間が一周未満で直下の子の時間合計が親の時間以下であることを再帰的に仮定する。再帰呼出しや累計の複数周を含む。ログ欠落時の回復や呼出辺の集計はこの定理の対象外。

`mismatch_resets` と `time_resets` はそれぞれ ID の不一致と時間の矛盾の後の任意の記録列が空のスタックから処理した場合と同じ更新列を生むことを示す。`no_cross_edge` と `keep_completed_child` は、再開後の根に親が付かず、破棄前に完了した子の更新が残ることを示す。`one_update_per_record` は入力 1 件につき更新列の要素が 1 件であることを示す。

### 7.2 テスト仕様との連携
対応するテスト仕様は [`guest_profiler_test_spec.md`](docs/qa/tier3_plugins/guest_profiler_test_spec.md) である。境界条件と順序保存の検証項目は同仕様を正本とする。

## 8. 設計判断と参考実装
特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
