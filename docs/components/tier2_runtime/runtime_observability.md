# Runtime 観測イベント・ABI契約 コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/observability.ts
     implementation: experiments/tssim/src/composition/create_system.ts
     contract-only: true
     reference: docs/requires/requirement_list.md
     test: docs/qa/tier2_runtime/runtime_observability_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->

本契約は Runtime の意味上のイベントを発行する単一の型付きポート `{RuntimeEventSink}` と、停止点でホスト側へ渡すバッチ ABI を定める。C++ とホスト側で同じイベント型やメモリ配置を共有せず、境界で明示的に変換する。Runtime Event Sink（`{RuntimeEventSink}`）は <!-- definition: {RuntimeEventSink} --> 関数・ホスト呼出・実行方式などの意味上の境界イベントだけを同期配送する。具象シンクには、停止点バッチ用の固定長リング（`EventRingSink`）、関数入退出を固定辞書ログへ直接変換するプロファイラシンク（Tier 3）、および両者を静的合成するファンアウトシンクを選択できる。プロファイル単体構成では 32 バイトリングを保持しない。

この分割により、Interpreter や拡張実行系のホットパスは C++ 内で完結させる。通常のイベント経路は
関数・ホスト呼出・実行方式の境界など意味上の境界だけを扱い、WASM 命令ごとのイベントを発行しない。
基本ブロックごとの昇格状態やキャッシュ更新状態などの実行拡張固有の状態は、Runtime Event Sink に含めない。

イベント機能は Runtime の型構成で選び、イベント有効・無効の Runtime を同じ実行ファイル内に別々の
インスタンスとして生成できるようにする。無効構成にはイベントシンク、計数状態、時計読出し、および
イベント発行経路を持たせない。マクロやプロセス全体のビルド設定で有効・無効を切り替えない。

観測データの利用側は受け取ったデータを読み取るだけであり、実行状態を変更しない。停止・再開・ステップ制御は独立した実行制御契約に置く。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->

本契約は Tier 2 Runtime が所有する観測契約である。C++ 内のイベント生成境界とホスト側へ公開する転送
ABI を定める。集計ポリシーおよび表示は上位の観測プラグインやホスト上の計測・診断ツールが担い、本契約はイベント記録と転送境界だけを提供する。

| 項目 | 内容 |
| :--- | :--- |
| Tier | Tier 2 Runtime |
| 役割 | C++ Runtime Event Sink とホスト側への転送 ABI の契約 |
| 依存先 | Tier 2 Runtime の実行境界（時計方針は静的構成で注入） |
| 被依存側 | 観測プラグインおよびホスト上の観測・診断ツール |
| 正本 | 本書 |

## 3. 静的モデル

### 3.1 責務とデータの流れ
<!-- traceability: {META_StaticDI} {GLOBAL_ComponentHarness} {ConceptHarnessDI} -->

| 層 | 責務 | データ形式 | 実行時の制約 |
| :--- | :--- | :--- | :--- |
| C++ Runtime Event Sink | 境界イベントを選択した観測先に渡す | EventRingSink の固定長リング、Profiler が書く固定辞書ログ、または両方 | C++ 内で処理し、ホスト側を呼ばない |
| C++/ホスト転送 ABI | Runtime イベント履歴を出力する | Versioned little-endian batch | 停止点で呼び出し、バッファを保持しない |
| ホストイベント API | バッチを消費側向けホスト値へ変換する | 列挙型、値オブジェクト、インタフェース | C++ レコード配置を直接公開しない |

```mermaid
graph TD
    Runtime["Runtime と C++ 実行器"] -->|"意味上の境界 (RuntimeEventSink)"| SinkChoice{"構成時の静的選択"}
    SinkChoice -->|"EventRingSink"| CppState["固定容量 32B イベントリング"]
    CppState -->|"safe point で一括出力"| Bridge["Versioned Batch ABI (FBEO)"]
    Bridge --> Adapter["ホスト Adapter"]
    Adapter --> Consumer["診断ツール / ホスト解析"]
    SinkChoice -->|"GuestProfiler (Tier 3)"| Logger["Tier 2 Logger (0x0501 / 0x0502)"]
    SinkChoice -->|"無効 (void)"| Omitted["発行経路・状態・時計を除去"]
```

### 3.2 C++ Runtime イベントレコード案

C++ 内の標準レイアウトレコードは 32 バイト、8 バイト境界とする。Runtime インスタンスごとにシンクを
所有するため、レコードには Runtime 識別子を重複して持たせない。イベント種別ごとの補助値は `value` に
格納し、意味はイベント種別表で固定する。

| オフセット | サイズ | フィールド | 意味 |
| ---: | ---: | :--- | :--- |
| 0 | 2 | `kind` | イベント種別。固定値は下表のとおり |
| 2 | 2 | `flags` | 時刻の有効性・推定値・JIT 実行を示すビット |
| 4 | 4 | `module_id` | Runtime 内で安定したモジュール識別子 |
| 8 | 4 | `function_id` | モジュール内関数識別子 |
| 12 | 4 | `guest_pc` | WASM コード内の PC |
| 16 | 4 | `correlation_id` | 関数呼出・ホスト呼出の対応付け |
| 20 | 4 | `value` | 終了理由、ホスト関数番号等の種別固有値 |
| 24 | 8 | `timestamp_ticks` | 選択された単調時計の tick 値 |

識別子または PC が適用されない場合は `0xFFFFFFFF` を格納する。時刻を収集しない構成では
`timestamp_ticks` を 0 とし、`flags` の `TICK_VALID` を落とす。C++ 定義は固定幅整数型を使い、
`sizeof`、`alignof`、各 `offsetof` を静的検査する。

| `kind` | 名称 | 発行境界 | `value` |
| ---: | :--- | :--- | :--- |
| 1 | `module_loaded` | モジュール登録完了 | 登録された関数数 |
| 2 | `function_enter` | Interpreter または JIT が関数へ入る直前 | 0 |
| 3 | `function_exit` | 正常復帰または中断による関数離脱 | 終了理由 |
| 4 | `jit_enter` | JIT コードへの移行直前 | 0 |
| 5 | `jit_exit` | JIT コードから共通実行境界へ戻るとき | 終了理由 |
| 6 | `host_call_enter` | ホスト関数へ移る直前 | ホスト関数番号 |
| 7 | `host_call_exit` | ホスト関数から戻った直後 | 結果コード |
| 8 | `yield` | Runtime の協調実行境界で制御を返すとき | yield 理由 |
| 9 | `trap` | ゲストトラップが確定したとき | トラップ理由 |
| 10 | `debug_stop` | Debugger が停止を確定したとき | 停止理由 |

`kind` の 0 は無効値、11 以降は将来用に予約する。`flags` は bit 0 を `TICK_VALID`、bit 1 を
`ESTIMATED`、bit 2 を `JIT` とし、bit 3〜15 を予約する。未定義 bit は 0 を書く。終了理由と
ホスト関数番号の名前空間は本契約の承認時に確定する。

### 3.3 具象シンク（`EventRingSink`）の内部構造

Runtime Event Sink は C++ Runtime 構成の単一型スロットとして選ぶ。実行境界の発行箇所は、選択された具象シンクの `record(event)` を静的に呼び出す。Sink は関数ポインタ表、仮想関数、イベント種別別ハンドラ表を持たない。停止点バッチ用の具象実装である `EventRingSink` は、受け取ったレコードを次の固定長リングへコピーする。

（関数入退出のログ変換だけを行う構成では `EventRingSink` を合成せず、Tier 3 の `GuestProfiler` を同スロットへ直接結線する。両方を併用する場合はコンパイル時の静的ファンアウトで双方の `record(event)` を順に呼ぶ。）

時刻を収集する構成では、配送側だけが時計を持つ。単独配送とファンアウトのどちらでも、入力に時刻があれば 0 を含めてそのまま使い、推定フラグを引き継ぐ。未設定の場合だけ配送前に時計を 1 回読み、推定時計なら `ESTIMATED` を付ける。両シンクは時計を持たず、時刻を補わない。候補の起動診断、JIT、デバッガからリングだけに送るイベントにも同じ配送規則を適用する。

リングの周波数と時計 ID は符号なし 32 ビットで表せる値に限定する。周波数 0 は時刻なし構成とし、時計 ID は 0 とする。時刻付き配送との結線は構成時に拒否する。時刻なし構成、または時刻付き構成で入力時刻が欠けたレコードでは、時刻を 0 にして `TICK_VALID` と `ESTIMATED` を落とす。有効な時刻 0 は `TICK_VALID` を立てて区別する。いずれも `JIT` は保つ。

| 保持状態 | 内容 | 更新箇所 |
| :--- | :--- | :--- |
| `records[N]` | 32 バイト `RuntimeEventV1` の配列。領域は `32 * N` バイト | C++ イベント発行箇所 |
| `read_index` | 次に出力するレコード位置 | 停止点での export と満杯時の上書き |
| `write_index` | 次に書き込むレコード位置 | C++ イベント発行箇所 |
| `count` | 未出力レコード数。0 から `N` まで | 発行と export |
| `dropped_count` | §4.4 に従う累積欠落件数 | C++ イベント発行箇所 |

`N` は Runtime 構成で与える 2 の冪の固定容量とする。`read_index` と `write_index` は
`[0, N)` のリング内位置であり、`count` によりN件すべてを保持できる。`count == N`のとき最古イベントを新しいイベントで上書きし、§4.4 に従って `dropped_count` を更新する。読出位置を1件進め、保持件数はNを維持する。通常書込みはレコード1件のコピー、`write_index`の巡回、および容量未満の場合の`count`加算だけを行う。

イベントは Runtime 実行コンテキストから直列に書き込む。ホスト側の読出しは Runtime 停止点でのみ許可し、
実行中の同時読書き、atomic、mutex は要求しない。時刻取得は Runtime Event Sink
の時計方針で選び、時刻不要構成では時計型と読出しを具象型から除く。

観測無効型は空の型であり、対応する発行箇所を具象 Runtime から除去する。Profiler 有効型を別の
Runtime インスタンスと同じバイナリへ配置できる。したがってイベントなしの通常実行経路には、無効性を
調べる分岐、レコード構築、リング領域、時計取得を残さない。

### 3.4 ホットスポット契約との分離

Runtime Event Sink は実行境界の粗粒度イベントだけを運ぶ。基本ブロックごとの 昇格までの計数はこのポートへ流さない。これらは実行系拡張プラグインの内部処理であり、本書のイベント契約には含めない。

### 3.5 C++ とホスト（TypeScript）の型境界

| 項目 | C++ 側 | ホスト側 |
| :--- | :--- | :--- |
| Runtime イベント | 固定幅レコードと Concept 制約を満たす型付きシンク | `RuntimeEvent` 値オブジェクトと `EventKind` |
| Runtime イベント状態 | 固定長 C++ リング | 変換後にホスト側で所有する値 |
| メモリ所有権 | C++ Runtime または呼出側バッファ | ホスト Adapter が生成した値オブジェクト |
| 型互換性 | C++ ABI の固定レイアウト | ホスト ABI は C++ のサイズ・オフセットと独立 |

C++ Runtime イベントシンクは `record(event)` を受けて構成された観測先を更新する。仮想関数表、関数ポインタ表、
opcode 別のイベント関数テーブルを設けない。シンクは Runtime の実行状態を変更せず、渡されたレコードの
アドレスを呼出し後に保持しない。

## 4. 動的モデル

### 4.1 構成の選択
<!-- traceability: {GLOBAL_ComponentHarness} {ConceptHarnessDI} -->

Runtime Event Sink の有効・無効と時計方針は Runtime の型構成から選択する。各構成は個別の具象 Runtime
型として同一プログラム内に存在できる。無効構成を含め、実行中のフラグ分岐やグローバルなビルド切替は
用いない。ホットスポットプロファイラの構成と寿命は別契約で定義する。

観測無効の構成ではイベントシンク、イベント用状態、時計取得、発行呼出しを具象型から除去する。
Runtime Event Sink の通常イベントには基本ブロックごとの通知を含めない。

### 4.2 発行契約
<!-- traceability: {Debug_Integrated} {MultiModule_Support} -->

| イベント | 必須フィールド | 発行契約 |
| :--- | :--- | :--- |
| `module_loaded` | `module_id`、関数数 | モジュール登録が成功した後に一度発行する |
| `function_enter` / `function_exit` | 関数識別子、相関 ID、PC | 正常・異常を問わず対を維持し、`value` に終了理由を設定する |
| `jit_enter` / `jit_exit` | 関数識別子、PC、実行方式フラグ | JIT への移行・復帰の対を記録する |
| `host_call_enter` / `host_call_exit` | ホスト関数番号、呼出相関 | ゲストとホストの境界を記録する |
| `yield` | 発生元モジュール、再開 PC、yield 理由 | Runtime が yield で制御を返すごとに 1 件発行する |
| `trap` / `debug_stop` | PC、理由 | 終了・停止が確定した地点で発行する |

`yield` の発生元と再開 PC は最深の呼出し先で確定し、モジュール間の伝播で変更しない。ホスト関数の再エクスポートに WASM 本体がない場合は PC に適用対象外の値を使う。実行を内部で続ける場合や、デバッガの停止だけでは発行しない。

`yield` の `value` は LOOP 後方辺のしきい値到達を 0、明示的な譲渡（`SYS_YIELD`、`sched_yield`）を 1、IPC 待ちを 2 とする。TS 参照実装は命令数の上限による中断に 3 を使う。明示的な譲渡は `host_call_exit` の後に記録する。IPC 未完了で再び制御を返す場合はその都度 `yield` を記録し、ホスト呼出しの終了は完了時に一度だけ記録する。

一般イベントは選択された C++ シンクに同期配送する。イベント配送は非ブロッキング、`noexcept` とし、
ログ整形、外部 I/O、ホスト呼出しを行わない。観測シンクは Runtime を停止・再開・変更できない。

公開済みの実行での `module_id` はモジュールの初回登録枠番号とし、別名での参照でも変えない。`trap` には発生元の `module_id`、`function_id`、`guest_pc` と原因コードを記録する。呼出し元での伝播や復旧前の再開要求では再発行しない。

vIRQ は中断中のゲストと観測シンクと相関 ID の採番を共有する。ハンドラがトラップした場合はハンドラ側を閉じた後、中断中のゲストの呼出し列を閉じる。入口拒否や明示的な `REJECT` の診断には vSoC の破棄件数を使い、`trap` を発行しない。

トラップでは `trap` を一度発行した後、巻き戻す関数フレームごとに `function_exit` を内側から外側の順に
発行する。JIT 内でトラップが起きた場合は、関数フレームを閉じる前に `jit_exit` を発行する。

**公開前の観測の帰属（`{GOTCHA-OBS-01}`）** <!-- definition: {GOTCHA-OBS-01} -->

公開前の start は独立の呼出し列を持つ。候補の入退出と trap は有効な診断リングにだけ送り、未登録の `module_id` は `0xFFFFFFFF` とする。候補の実行中は公開中の呼出しに対応する記録を閉じない。公開後に start を再送しない。公開済みの実行でのみ通常のシンク構成を使用する。

入口切替に失敗したときは旧実行の呼出しをそのまま再開できる。成功時には旧実行の未完了フレームに対する `function_exit` を内側から一度ずつ発行してから新しい `module_loaded` を発行する。入口切替を trap として記録しない。TS 参照実装は入口切替による終了理由を `0xFFFFFFFF` で表す。相関 ID を別々に採番しても、一つのスタックで異なる実行の入退出を処理すると偽の親子関係ができる。 ゲストの終了・再起動・置換では [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) §5.1 の終了手順で旧実行の観測を閉じる。

モジュールは Runtime の寿命中に登録されたままとする。個別の `module_unloaded` イベントは設けない。
観測データの有効期間は Runtime の破棄までとし、アンロード通知や再利用世代の管理を要求しない。

### 4.3 C++/ホスト転送バッチ

C++ からホスト側へ値を渡す操作は、Runtime の安全な停止点で呼出側が用意したバッファへ一括出力する。
C++ はバッファを保持せず、ホスト側オブジェクトの生成やコールバックを実行ホットパスで行わない。

バッチは little-endian のバイト列とし、ヘッダは 32 バイトに固定する。レコード種別 1 は Runtime
イベント履歴である。後続レコードはすべて 32 バイトとする。

| オフセット | サイズ | フィールド | 契約 |
| ---: | ---: | :--- | :--- |
| 0 | 4 | `magic` | ASCII `FBEO` |
| 4 | 2 | `abi_major` | 初版は 1 |
| 6 | 2 | `abi_minor` | 初版は 0 |
| 8 | 2 | `header_size` | 32 |
| 10 | 2 | `record_size` | 32 |
| 12 | 2 | `record_kind` | 1: Runtime イベント |
| 14 | 2 | `flags` | `TICK_VALID` は周波数が正の構成を示す。各時刻の有効性はレコードごとに判定する。 |
| 16 | 4 | `record_count` | 後続レコード数 |
| 20 | 4 | `dropped_count` | §4.4 の累積欠落件数（符号なし 32 ビット） |
| 24 | 4 | `clock_frequency_hz` | tick の周波数。時刻なしの場合は 0 |
| 28 | 4 | `clock_domain` | tick の時計源 ID。時刻なしの場合は 0 |

Runtime イベントレコードは前節の 32 バイト配置を little-endian で符号化する。

ホスト側 Adapter が使う C ABI の関数案は次のとおりとする。

| 項目 | 型・意味 |
| :--- | :--- |
| 関数 | `fb_runtime_event_export` |
| 引数 1 | `void* runtime_handle`。Runtime が生存中だけ有効な不透明ハンドル |
| 引数 2 | `uint16_t abi_major`。初版要求値は 1 |
| 引数 3 | `uint8_t* destination`。呼出側所有の出力バッファ |
| 引数 4 | `uint32_t capacity`。出力バッファ容量 |
| 引数 5 | `uint32_t* required_size`。成功時の出力長、不足時の必要長 |
| 戻り値 | `int32_t` の状態コード |

C ABI はホスト側 Adapter との境界だけに用い、組み込み Runtime はホスト側言語またはこの ABI に依存しない。
C++ 標準ライブラリ型や C++ オブジェクトの値渡し、ホスト側オブジェクト、生ポインタの保持は境界へ出さない。
出力バッファは呼出し中だけ借用し、C++ は返却後に保持しない。

状態コードは `OK=0`、`BUFFER_TOO_SMALL=1`、`INVALID_HANDLE=2`、`UNSUPPORTED_VERSION=3`、
`NOT_AT_SAFE_POINT=4` とする。イベント履歴は十分な容量での `OK` 時だけリングから消費する。
`BUFFER_TOO_SMALL` では必要サイズだけを返してリング状態を変えない。成功時は `count` 件を出力した後、
`read_index = write_index` として `count` を 0 にする。`dropped_count` は Runtime 寿命中の累積値とする。
C 呼出規約はホストの C ABI に従う。

イベントリングは Runtime 実行コンテキストだけが更新する。エクスポートは実行が停止した安全点から
だけ許可し、同時アクセス用のロックや atomic 操作を実行ホットパスへ追加しない。
安全点は Runtime の呼出しが戻った時点、協調 yield、trap、または実行完了とする。

### 4.4 過負荷と欠落

イベント生成側は動的確保、ブロッキング、ホスト遷移を行わない。C++ の Runtime イベントリング容量は
Runtime 構成から与える。リングが満杯の場合は最古の履歴レコードを上書きする。エクスポートは保持した最新履歴を発行順に返す。

`dropped_count` はリング生成時に 0 とし、上書きのたびに上限未満なら 1 増やす。上限の `0xFFFF_FFFF` は「4,294,967,295 件以上」を表す。飽和後も上書きと読出位置の更新を続ける。エクスポートの成功・拒否、空のバッチの出力、再充填で欠落件数をリセットしない。飽和後はホストがバッチ間の差分から新たな欠落件数を確定することはできない。

Runtime の実行結果には影響させない。

## 5. インターフェース定義

### 5.1 C++ イベントシンク

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | C++ Runtime から意味上の境界イベントを受け取り、構成された観測先で処理する |
| 引数 | 32 バイト固定幅の `RuntimeEventV1` への const 参照 |
| 事前条件 | Runtime 構成にシンクが静的に含まれ、イベント値が種別契約を満たす |
| 期待する結果 | EventRingSink は履歴を記録し、Profiler は関数入退出を固定辞書ログに変換する。併用時は両方へ配送し、集計はホストで行う |
| 事後条件 | Runtime の実行状態を変えず、レコード参照を保持しない |
| エラー時の挙動 | シンクは例外を送出しない。EventRingSink のリング満杯時は最古レコードを上書きして欠落カウンタへ反映する |

### 5.2 ホストイベント API

ホスト（TypeScript）側は `EventKind`、`RuntimeEvent`、`RuntimeEventBatch` を値オブジェクトとして公開する。
`RuntimeEvent` の値は `kind`、`flags`、`module_id`、`function_id`、`guest_pc`、`correlation_id`、
`value`、任意の `timestamp_ticks` とする。ホスト API の列挙値やオブジェクト配置は C++ ABI と独立して変更できるが、
バッチ変換の意味はこの契約と一致させる。`RuntimeEventBatch` はイベント列に加えて、時計周波数、時計 ID、
累積 dropped count を保持する。

ホストの sink/consumer はイベントまたは集計レコードを受け取る。C++ 呼出中にホスト callback を使う
経路は提供しない。ホスト callback が必要な場合は ABI 読出し完了後に Adapter が呼び出す。

## 6. 制約達成の方策
<!-- traceability: {LowOverhead} {GLOBAL_Policy_Memory} -->

### 6.1 性能制約と方策

- イベント無効の Runtime にはイベント分岐・呼出し・時計取得・状態領域を含めない。
- 通常イベントは命令ごとに発行せず、関数、JIT、ホスト呼出、yield、trap 等の意味上の境界に限る。
- 通常イベント有効時の追加コストは、イベントレコード書込みと、選択した場合だけ時計読出しである。
- Runtime Event Sink の無効構成と有効構成を同一バイナリ内に生成し、追加 cycles と ROM/RAM を比較する。
- 無効構成のコード除去と有効構成の増分コストはベンチマークで別々に測る。未計測の段階では
  ゼロコストを達成済みと扱わない。

### 6.2 メモリ制約と方策

- C++ のイベントリングは固定容量で、Runtime の構成予算から確保する。
- ホスト Adapter のオブジェクト生成はバッチ読出し後に限定し、C++ 実行時アロケータへ依存させない。
- Runtime に属する C++ の観測状態は Runtime と同じ寿命とし、個別モジュールアンロードや独立した寿命管理を設けない。

### 6.3 安全性・決定性制約と方策

- Runtime イベントレコードにはゲストメモリへのポインタを含めない。
- バッチ ABI は長さ、バージョン、レコードサイズ、レコード数を検証し、範囲外の読取りを行わない。
- Profiler やホスト Adapter 等の観測コンシューマは観測データだけを受け取り、実行制御契約を保持しない。
- Runtime イベントリングは実行停止点で出力し、同じ Runtime の実行状態を同時に変更しない。

## 7. 形式検証・テスト仕様との対応

イベントの発行とバッチ出力は [runtime_observability_test_spec.md](docs/qa/tier2_runtime/runtime_observability_test_spec.md) §3 に従って [observability.ts](experiments/tssim/src/tier2_runtime/observability.ts) と [create_system.ts](experiments/tssim/src/composition/create_system.ts) で照合する。

[Events.lean](experiments/lean4/Fireball/Tier2/Observability/Events.lean) の `RuntimeObservability.zero_frequency` は任意の入力時刻について時刻なし構成のヘッダとレコードの時刻情報がゼロになることを示す。`missing_time` と `supplied_time` は時刻の欠落と有効な 0 の違いを示す。`encoded_flags` は予約ビットが 0、JIT ビットが入力と一致し、時刻が無効なら下位 2 ビットが 0 になることを示す。リングの符号化関数は時計を引数に取らない。

[Events.lean](experiments/lean4/Fireball/Tier2/Observability/Events.lean) の `RuntimeObservability.YieldBoundary` は、中断候補、最深の呼出し先を含む呼出し列、内部継続の設定から、外部に返す yield を決める。後方辺のしきい値到達と明示的な譲渡は内部継続時に消費する。未完了の IPC 待ちと、命令数上限で yield を選んだ場合は内部継続時も返す。デバッガ停止だけなら候補はない。`yield_at_leaf` を使う `events_eq` と `trace_eq` は、観測が有効なとき、任意の有限な判定列から得た発行列が外部への yield 返却列とモジュール・再開 PC・理由・順序・重複回数まで一致することを示す。

[JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean) の `Backedge.backedgeReturn` は、有効なカウンタで取得した後方辺について、しきい値に達して内部継続しない場合だけ yield を返し、1 件発行することを示す。`landingEvents` は最深の再開 PC と着地先 PC の一致を前提とする。`backedgeEvents` は内部継続しない場合の系。実行から判定列を得る部分は TEST-OBS-12 で照合する。リング上書き後の読出し件数はこの発行保証の対象外。

`retain_latest` は正の容量 N に対し、出力成功後の履歴の末尾 N 件から書込みを続けると、満杯時に先頭を除く操作の反復で更新後の末尾 N 件が発行順に残ることを示す。履歴が N 件未満なら全件が残る。実際の添字の折返しと出力拒否時のバイト列は TEST-OBS-03 〜 TEST-OBS-06 で確認する。

同じ名前空間の `drop_exact` は書込み、エクスポート成功・拒否の任意の列を対象とする。成功で区切った各区間の書込み数から容量を超えた件数を合算し、その累計と上限の小さい方がカウンタに一致することを示す。`drop_monotone` と `drop_persists` は単調非減少と欠落後の非ゼロ性を示す。

### 7.1 検証対象の不変条件

| 不変条件 | 検証方法 | 状態 |
| :--- | :--- | :--- |
| 時刻の有効性 | 入力時刻とフラグを変えてヘッダ、時刻、JIT フラグを照合する | TEST-OBS-09、TEST-OBS-10 |
| 無効構成の除去 | 型構成と生成コードを比較し、無効構成にシンク状態とイベント発行経路がないことを確認する | 対応するC++ビルド検査 |
| Runtime イベントの意味的一致 | 同一入力における各実行器の関数境界・終了理由・呼出相関を比較する | Runtimeイベントテスト |
| ABI 配置一致 | C++ `sizeof`/`alignof`/`offsetof` 検査と little-endian の固定バイト列照合を行う | ABIテスト |
| バッチ境界安全性 | 不正version、record size、count、capacity、handleを入力し拒否を確認する | ABIテスト |
| 欠落の可視性 | イベントリング満杯を注入し、累積欠落数と飽和後の保持順を照合する | TEST-OBS-03、TEST-OBS-11 |
| 観測の非干渉 | Sink有効/無効でゲスト状態・戻り値・trap結果が一致することを確認する | Runtimeイベントテスト |

### 7.2 既知の制限・対象外

- Runtimeイベントリングは満杯時に最古イベントを上書きし、最新履歴を発行順に保持する。欠落を許容して累積件数を公開する。容量超過、再充填、およびexport拒否時の保持は対応するテスト仕様で検証する。

- C ABI はホスト側 Adapter との境界に限定し、組み込み Runtime はホスト側言語やホスト用 ABI に依存しない。
- 時刻source、周波数、時計IDはRuntime構成で固定し、時刻なし構成は時計状態と読出しを持たない。
- 基本ブロック単位の昇格状態とキャッシュ更新状態は実行拡張プラグイン側の責務であり、本契約の対象外とする。
- 停止要求検出機構、ログ形式、および物理通信トランスポートは本契約の対象外とする。

## 8. 設計判断と参考実装

本契約の中心判断は、観測プラグインが必要とする Runtime の粗粒度イベントだけを C++ の型付き Sink に
記録し、停止点で一括 ABI 変換することである。昇格状態やキャッシュ更新状態はイベント Sink に混ぜず、
実行拡張プラグイン側が内部状態として所有する。

Runtime Event Sink の比較は「Sink 無効」「Sink 有効」の具象 Runtime を同じ実行ファイルへ生成する。
同じ WASM 入力と反復数を用い、動的命令あたりの cycles、実行時間、イベント数、リング欠落数を記録する。
外部計測器やコンシューマの実行時間は速度比較から分離し、ROM/RAM の増分も報告する。

以下の設計判断を本契約で固定する。

1. EventRingSink は単一 producer の固定長リングを保持する。Profiler 単体ではリングを確保せず、併用時は同じイベントをそれぞれ一度処理する。
2. EventRingSink のリング満杯時は最古イベントを上書きし、最新履歴を発行順に保持する。
3. Runtime イベントは関数、実行方式移行、ホスト呼出、yield、trap、debug の意味上の境界に限定する。
4. C++ レコード 32 バイト、batch header 32 バイト、little-endian export ABI の初版レイアウト。
5. イベント履歴は成功した export で消費し、容量不足時は状態を変えない。
6. Event Sink 有効・無効の具象 Runtime を同一プログラムで生成できる。

### 8.1 満杯時の履歴保持

- **ステータス**: 採用。本書の保持順序と欠落時の扱いに従う。
- **背景**: 固定容量ではすべての履歴を保持できない。停止点に近い動作を調べるため、保持する履歴の範囲を選ぶ必要がある。
- **選択肢**: 初期の履歴を残して新規イベントを捨てる方式と、最古を上書きして最新履歴を残す方式を比較する。
- **結論**: 最古イベントを上書きする。欠落を許容し、累積件数を公開する。
- **理由と影響**: 停止点に近い履歴を保持できる。過去の開始イベントや対応する終了イベントが失われる場合がある。欠落への対応は観測コンシューマ側の責務とし、記録側の処理は維持する。
