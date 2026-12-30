# JITランタイム (キャッシュ・ホットスポット検出) テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)

関連正本: [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)（`{JIT_LazyChaining}`、`{JIT_AssemblyStencilCodegen}` は `jit_runtime` と共同責務）

本仕様は、実行コンテキストのBasicBlock indexとPC照合、BasicBlock記録の印によるJIT検索抑止、BasicBlock内JIT参照を検証する。さらにホットスポット昇格と3面コードキャッシュも対象とする。chain dispatcherと実行可能メモリのパッチ区間契約も検証する。製品RuntimeはLoaderのBasicBlock参照を使う。`FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY`件以下のソート済みPC索引は、キャッシュ更新とchain metadataの更新に用いる。ARMv8-Mの物理配置、ABI、保護方式は別途定義する（TBD）。

## 2. テストケース一覧

### 2-bitカードマーキング (jit_runtime.md (Card Marking))
<!-- traceability: {WasmCodeSectionPC} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-01 | カードは命令単位ではなくカード単位 | 同一カード（`1 << FB_CONF_JIT_CARD_SHIFT`バイト、既定4バイト）内の2つの異なる命令オフセット | 一方をtouch | 他方も同じ状態を共有する（カード粒度） | jit_runtime.md |
| TEST-JITR-02 | 状態遷移: UNEXECUTED→EXECUTED→HOT | 新規カード | 1回touch、2回目touch | 1回目でEXECUTED、2回目でHOT | jit_runtime.md (Card Marking) |
| TEST-JITR-03 | COMPILED後のtouchは状態を変えない | カードがCOMPILED | touch | 状態はCOMPILEDのまま | `jit_runtime.md`「Card Marking」 |
| TEST-JITR-04 | 評価(Eviction)でUNEXECUTEDへ戻る（EXECUTEDではない） | カードがCOMPILED、対応トレースがキャッシュから追い出される | `mark_evicted` | 状態がUNEXECUTEDに戻る。 | `jit_runtime.md`「Card Marking」 |
| TEST-JITR-05 | 履歴リング上書きとyield時の一度限りの分析 | 履歴容量Nの JITランタイムに N+K 個（K=2）の判定点（追跡可能なblock head）がある | N+K 件を判定点で記録してyieldを2回実行する | 上書き件数はKとなり分析は近似扱いとなる。古いK件のカードは`UNEXECUTED`へ戻り、残りN件は`EXECUTED`となる。2回目のyieldで状態を再度消費しない | `{HistoryBuffer}`, `jit_runtime.md`「Card Marking」 |
| TEST-JITR-06 | スコア閾値未満のブロックは共有カードを更新しない | 同一コード領域カード内に合計スコアが`S_threshold = 9`未満の短いベーシックブロックがある | 対象PCを繰り返し実行 | 候補外PCは共有カード状態を更新せず、コンパイル待ち列にも追加されない。カード領域の共有有無にかかわらずカード状態は `UNEXECUTED` のままである。 | `jit_runtime.md`「基本ブロック適格性評価」 |
| TEST-JITR-07 | `COMPILED`カードの重複要求をC++ Runtimeが破棄する | トレースがキャッシュに常駐し、同PCのカードが`COMPILED`で、同PCが待ち列にも積まれている | idle_hookを実行 | C++ Runtimeはコンパイルせず要求を破棄し、カード状態と常駐トレースを保つ。 | `jit_runtime.md`「コンパイル待ち列」 |
| TEST-JITR-08 | JITエントリテーブル（バンクのトレース一覧）は常にhead_pcでソートされ、削除は削除フラグ（トンビストーン）で行う | 複数のトレースをPC順不同で挿入し、1件削除後に同じPCを再挿入 | 挿入・削除・再挿入後にトレース一覧と該当PCの取得結果を確認 | 一覧は常にhead_pc昇順。削除直後は取得結果がNone。再挿入は既存tombstone枠を再利用し、取得結果は新しいトレースそのものになる。 | `jit_runtime.md`「JITエントリ表と全バンク索引」 |
| TEST-JITR-09 | Oldestのその場実行と既存chain維持 | Warmのtarget Bへsource Aがchain済み | BをOldestへ移しlookupする。新source CからBへの接続を試み、次のrotateを実行する | BのアドレスとAの既存chainはlookupで変わらない。CはBへ新規chainしない。Bの退役前にAのtargetを0へ戻す | `{JIT_OldestExecuteOnly}`, `jit_runtime.md`「3面世代交代ローテーション」 |
| TEST-JITR-09b | 通常実行ではJIT拡張内部で常駐traceを検索する | 未コンパイルブロックが多く、実行中にtraceをコンパイルする関数 | 関数を実行し、QA計測でJIT実行件数、常駐状態とカードを確認する | 関数結果が正しく、JITを実行する。QA snapshotの各PCは`COMPILED`カードと常駐traceに対応する | `jit_runtime.md`「トレース実行時の分岐解決とインタープリタ復帰」 |
| TEST-JITR-71 | カード表と候補抑止表はコード領域単位 | 4バイトカード境界をまたぐ2関数が同じCode-sectionカードに属する | 一方をtouchし、候補カードをmark/unmarkする | 両関数のPCが同じホットスポット状態と候補抑止bitを共有する。各表はコード領域全体を覆う単一の密ストレージを持つ | `jit_runtime.md`「Card Marking」「Trackable Mask」 |

### ホットスポット判定 (yield時) と バッチコンパイル
<!-- traceability: {AgingExecutedCardsOnly} {JIT_CardAgingSweep} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-10 | 既定の即時コンパイル、および遅延構成・満杯時のdrain | カードがHOTになる | 既定（即時）構成と任意の遅延（idle）構成・キュー満杯時を実行 | 既定はHOT到達時に即時コンパイルし、履歴記録のオーバーヘッドを避ける。明示的に遅延構成を選んだ場合のみyield/idleまで遅延し、キュー満杯時はその場でLIFO drainしてキューを空ける。キュー容量を超えて保持しない | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)「コンパイル時期と待ち列処理」、`{JIT_ReverseCompilationOrder}` |
| TEST-JITR-12 | LIFO順でのバッチコンパイル | 直線後続がA→B→Cとなる適格なブロックをA、B、Cの順にキューへ投入済み | `idle_hook`を実行する | C、B、Aの順にコンパイルされる。Aのinstall時にはBが常駐済みで、共通chain dispatcherを経由する後続chainが成立する | {JIT_ReverseCompilationOrder} |
| TEST-JITR-13 | 常駐トレース再確認とカード状態の整合 | コンパイル要求PCがキューに重複登録済み、またはキャッシュ常駐済み | idle_hookを実行 | 常駐済みなら再コンパイルせず`COMPILED`へ同期する。全キャッシュmissはコンパイル要求として扱い、eviction後のPCを`COMPILED`のまま放置しない | `GOTCHA-JITR-01`, `jit_runtime.md`「オンデマンドコンパイルキュー」 |
| TEST-JITR-14 | コンパイル失敗時の恒久的候補除外 | C++コンパイラが失敗を返す | idle_hookを実行 | Trackable Maskの対象ビットだけを解除し、カードを`COMPILED`へ設定しない。同一モジュール内で再履歴・再キュー・再コンパイルを行わない | `{TrackableBlockMask}` |
| TEST-JITR-15 | eviction／明示的flush後の再計測 | 常駐トレースがevictまたはJIT cache flushされる | そのPCを再実行 | キャッシュ参照はInterpreterへ戻り、カードは`UNEXECUTED`からhotnessを再計測する。候補性は維持される | `TEST-JITR-04`, `{TrackableBlockMask}` |
| TEST-JITR-16 | エイジングスイープは`EXECUTED`カードだけを`UNEXECUTED`へ戻す | コード領域内に`EXECUTED`が複数枚、`HOT`が1枚、`COMPILED`が1枚のカードがある | dirtyカードを含む表を一周以上スイープする | `EXECUTED`カードだけが`UNEXECUTED`になる。`HOT`と`COMPILED`は変化しない。減衰後に1回touchしたカードは`EXECUTED`であり`HOT`にならない。 | `{AgingExecutedCardsOnly}`, `JIT_CardAgingSweep` |
| TEST-JITR-17 | カード更新表の包含不変条件 | コード領域内のカードを複数関数からtouchし、touchとスイープを交互に行う | 各操作の後に観測済みカード状態とdirty bitを照合する | dirty bitが0のカードは`EXECUTED`状態ではない。`UNEXECUTED`から`EXECUTED`への遷移時だけ、そのカードのbitが立つ。スイープはbitを立てない | `JIT_CardAgingSweep` |
| TEST-JITR-18 | エイジングは3面キャッシュのローテーション1回につき1ステップ進む | カード更新表にdirty bitがあり、待ち列が空・処理済み・コンパイル無効のいずれかである | 各状態でidle_hookを実行し、続けて`flush_all`と`rotate`を行う。さらにバンクが満杯になるまでトレースを挿入する。各段階でカーソルを確認する | idle_hookと`flush_all`ではカーソルは進まない。`rotate`の実行で1ステップ進む。バンク満杯による自動ローテーションでも1ステップ進む | `JIT_CardAgingSweep` |
| TEST-JITR-19 | カードdirty表の巡回、走査上限、有限減衰 | コード領域カード数が9以上で複数バイトにわたりdirty bitが立つ | スイープを1ステップずつ実行する | 1ステップで処理する非ゼロバイト数は設定値（`FB_CONF_JIT_AGING_STEP_UNITS`）以下。0バイトは処理数に数えず読み飛ばす。走査バイト数が上限（`FB_CONF_JIT_AGING_STEP_SCAN_BYTES`）に達した場合も終了する。カーソルは表末尾から先頭へ戻る。1バイトに複数カードbitが立つ場合はその全カードを同じステップで処理する。全dirtyカードは有限回のローテーション内に減衰する | `JIT_CardAgingSweep` |

### JIT拡張ホットスポット履歴

<!-- traceability: {HistoryBuffer} {HotspotHistory} -->

Interpreter境界で記録する履歴と、Tier 3 JIT拡張による実行区間終了時の一括分析を検証する。契約の正本は [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) を参照する。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 |
| :--- | :--- | :--- | :--- | :--- |
| TEST-HOTSPOT-01 | 履歴レコードとInterpreter記録順 | JIT拡張有効で、複数の適格ブロックを通る関数がある | Interpreter区間を実行し、JIT拡張の履歴を読む | 各レコードがInterpreterの解決した`block_index`とCode section payload相対`unified_pc`を保持し、観測されたPC列が実行順と一致する。非適格ブロックは含まれない |
| TEST-HOTSPOT-02 | 基本ブロック実行経路の処理制約 | Runtime Event Sink、時計、ホスト APIを利用できる構成である | 適格ブロックを反復実行し、呼出し・時刻読出し・割当てを記録する | Interpreterの観測通知からJIT拡張の単一リングへ固定幅レコードを書くだけで、Event Sink、時計、ホスト API、動的確保を経由しない |
| TEST-HOTSPOT-03 | Interpreter区間終了時の一括分析 | 同じPCを複数回含む未分析履歴がある | yield、Runtime API境界、trap、関数完了の各終了理由でInterpreter区間を抜ける | Tier 3 JIT拡張が各終了境界で一度だけ履歴順にカードを更新し、必要なcompile requestを登録する |
| TEST-HOTSPOT-04 | JITのみを実行した区間 | 常駐traceとchainが実行可能で履歴が空である | Interpreterを通らないJIT trace/chain区間を実行する | 履歴を追加せず、ホットスポット分析を行わず、既存カードを変更しない |
| TEST-HOTSPOT-05 | 履歴容量超過と近似状態 | 容量Nの履歴へN+K件を記録する | 次の分析境界で履歴と分析結果を確認する | 直近N件を保持し、上書き数Kと履歴欠落状態を示す。容量超過を理由にyieldせず、分析済み範囲を消費する |
| TEST-HOTSPOT-06 | Runtime Event Sinkとの状態分離 | Event Sinkを有効または無効にしたJIT拡張構成がある | 基本ブロック列を実行し、両履歴の内容と容量超過を比較する | JIT履歴はRuntimeイベントリングへ入らず、Event Sinkの状態はJIT拡張の履歴記録・分析に影響しない |
| TEST-HOTSPOT-07 | JIT拡張無効構成の状態除去 | JIT拡張を接続しないRuntimeを用意する | 構成とメモリ量を比較する | Interpreterだけの構成にはJIT履歴領域、履歴書込み、分析処理が含まれず、実行結果・trap・yield・ゲスト状態はJIT有効構成と一致する |
| TEST-HOTSPOT-08 | Runtime寿命とモジュール状態 | Runtimeにモジュールを登録し、履歴とカード状態を作る | Runtimeを破棄し、新しいRuntimeを生成する | 旧Runtimeの履歴・カード状態はRuntime破棄で解放され、モジュール単位のunload APIや状態再利用を要求しない |

判定では履歴レコード列、カード遷移列、compile request、実行結果、上書き数、具象型構成、およびROM/RAM量を直接比較する。Runtime Event Sinkの有効・無効がHotspot履歴へ影響した場合、またはJIT-only区間で記録・分析が発生した場合は不合格とする。

### BasicBlock先行検索・3面キャッシュ 直交表マトリクス
<!-- traceability: {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

JITトレース検索時の内部状態と期待される挙動を検証する組み合わせ直交表マトリクス。3面バンク（Active / Warm / Oldest）を独立した列として扱う。

| ケース | カードマーキング状態 | Active | Warm | Oldest | 期待される動作 | 対応テストケースID（キーワードではない） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | UNEXECUTED (0) | - | - | - | 記録に常駐traceの参照がなく、インタープリタ実行継続 | TEST-JITR-20 |
| 2 | EXECUTED (1) | - | - | - | 記録に常駐traceの参照がなく、インタープリタ実行継続 | TEST-JITR-20 |
| 3 | HOT (2) | - | - | - | インタープリタ継続（コンパイル待ち列に投入済み） | TEST-JITR-20 |
| 4 | COMPILED (3) | **hit** | - | - | **JITコード実行**（昇格なし） | TEST-JITR-21 |
| 5 | COMPILED (3) | miss | **hit** | - | **昇格せず** Warm 上のコードをそのまま実行（無償観測期間） | TEST-JITR-22 |
| 6 | COMPILED (3) | miss | miss | **hit** | **所在を変えず** Oldestのコードを実行 | TEST-JITR-23 |
| 7 | COMPILED (3) | miss | miss | miss | キャッシュ不在を検出してInterpreterへ戻し、eviction／flushでカードを`UNEXECUTED`へ戻した上で再hotness計測する | TEST-JITR-24 |
| 8 | (書き込み時) | **満杯** | - | - | 3面リングローテーション: Oldest を Purge して新 Active に、Active→Warm、Warm→Oldest。同時に前方チェインとLOOPリンクのダングリング掃引を行う | TEST-JITR-25 |

#### 3段検索テストケース一覧

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-20 | UNEXECUTED/EXECUTED/HOTは即座にインタープリタ継続 | カード状態がCOMPILED未満で、ブロック記録に常駐traceの参照がない | 関数を1回呼ぶ | trace は実行されず、Interpreter の区間は1つである | 直交表 ケース1-3 |
| TEST-JITR-21 | Activeヒット | トレースがActiveに存在 | lookup | 昇格なしでネイティブコード実行 | 直交表 ケース4 |
| TEST-JITR-22 | Warmヒット（無償観測、昇格なし） | トレースがWarmに存在 | lookup | Warmのままコピーせず実行される。コードアドレスと常駐バイト数は変化しない | 直交表 ケース5 |
| TEST-JITR-23 | Oldestヒットのその場実行 | トレースがOldestに存在 | lookup前後のアドレス、所属バンク、常駐バイト数、世代を確認する | 同じOldest領域から実行する。コピーとキャッシュ書換えを行わない | 直交表 ケース6, `{JIT_OldestExecuteOnly}` |
| TEST-JITR-24 | 全ミス後のInterpreter復帰と再計測 | Active/Warm/Oldestいずれにも存在しない | lookup | Interpreterへ戻り、eviction／flushでカードを`UNEXECUTED`へ戻してからhotnessを再計測する。キャッシュmissだけでカードを`COMPILED`に固定しない | 直交表 ケース7 |
| TEST-JITR-25 | キャッシュ満杯時の3面ローテーション | Activeのコード領域または記述枠が満杯 | 新規insert | Oldestをpurgeして新Activeにし、Active→Warm、Warm→Oldestへスライド。同時にchain targetのダングリング参照を無効化 | 直交表 ケース8 |
| TEST-JITR-27 | 既存記述枠の再利用と満杯時のローテーション | 短いトレースでコード領域より先に記述枠を満杯にする | 既存PCを置換した後、新規PCを挿入する | 既存PCの置換はコード位置と使用バイト数を維持する。新規PCの挿入はローテーションし、既存PCをWarmに保持する。Warm・Oldestへの重複挿入は状態を変更せず拒否する | `jit_runtime.md`「JITエントリ表と全バンク索引」 |
| TEST-JITR-28 | QA snapshot領域の容量と再利用 | QA専用ハーネスへ小さいモジュールを登録し、ホットスポット検出の有効・無効構成を用意する | QA snapshot生成、trace追加、候補除外、flushを順に行う | QA snapshotのtrace表容量は常駐枠上限と基本ブロック数の小さい方となる。候補マスクの観測は既存ストレージを借用する。更新でQA snapshot領域を追加確保しない。製品のdispatchへsnapshotを渡す要求とはしない | QA専用fixtureの検査 |
| TEST-JITR-29 | 制御命令だけの区間の検索・観測抑止 | 点数が候補のしきい値（9）以上で、span が 4 以上の block が、確かめる PC（構造だけの end、メモリ命令の後の続き）と同じカードに入る。カードの trackable は製品の bind だけが立て、QA の印は使わない。試験は、確かめる PC のカードと期待する先頭のカードが trackable であることを assert する | ネイティブの CPS 経路で実行し、QAハーネスでJIT拡張の履歴を観測する | 構造制御境界を除く命令bodyのブロックを開始PCで通知し、Runtime API lowering対象の命令もJIT拡張の単一リングへ直接記録する。制御命令だけの区間と記録通知でLoader索引を再検索しない。NativeStepからdispatchへ切り替えても、メモリ処理の再開PCを先頭として扱わない。期待する先頭は、本体の Loader の block 先頭のうち、プロファイル可能な opcode のもの（制御境界を除く）から導く。分岐・呼出しの結果を維持する | `{HistoryBuffer}`, `{HotspotHistory}` |
| TEST-JITR-26 | BasicBlock内JITキャッシュ参照の直接ヒット | 常駐traceを指す有効な`jit_cache_reference`を持つBasicBlock | `COMPILED`カードで同じブロック入口を繰り返しdispatchする | JIT索引の二分探索を行わず、8bit参照から該当traceを返す。参照先traceの`head_pc`がBasicBlockのPCと一致し、正しい本体を実行する | `jit_runtime.md`「JITエントリ表と全バンク索引」、`{JIT_MultiBuffer_Cache}` |
| TEST-JITR-84 | 3面キャッシュ変更後のBasicBlock参照整合 | 有効なBasicBlock参照を持つtraceがActive/Warm/Oldestの移動・削除対象となる | insert、rotation、flushを各実行し、関連BasicBlockの参照とlookupを確認する | 移動した常駐traceの参照は新しいbank/entry位置へ更新され、退役traceの参照は、カードのtrackableに従う印（正本は[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)）へ戻る。参照から別PCのtraceへ到達しない | `jit_runtime.md`「JITエントリ表と全バンク索引」、`{GOTCHA-JITR-05}` |
| TEST-JITR-87 | successor block indexによるchain lookup | Loader metadataを持つsourceとresident successor traceがある | sourceの`next_block_index`と後続ブロックの`head_pc`でsuccessorを受け入れ、PC照合とchain targetを確認する | chain linkと候補受入れはBasicBlock indexから参照を引き、indexとPCを両方照合する。製品経路は`find_cached_trace_by_pc`を呼ばない。| `jit_runtime.md`「BasicBlock indexによるJIT検索手順」 |
| TEST-JITR-88 | trace headerからLoader blockを直接参照する | moduleのLoader blockからtraceをコンパイルしてcacheへ挿入する | trace headerのblock indexとLoader配列の位置を比較し、JIT実行後の結果も検証する | headerのblock indexはLoader配列内の対象block indexと一致し、JIT実行結果もInterpreter実行結果と一致する | `jit_runtime.md`「trace headerとLoader block metadata」 |
| TEST-JITR-85 | 内部契約違反の発生境界での停止 | 範囲外PC、不正chain target、Warmの重複PC、確定後のメモリ書込みを個別に与える | 各操作を子プロセスで実行する | 不正な値を使う前に責務境界のassertで停止する。既定値、cache miss、書込み拒否の通常結果へ変換しない | `jit_runtime.md`「実装責務と依存方向」 |
| TEST-JITR-86 | Runtime API表の読み取り専用借用 | 独立した二つのJIT共通コード領域 | 共通領域の表参照とLinux実マッピングを確認する | 同じ読み取り専用表を借用する。表本体はどちらの可変キャッシュ領域にもない | `{GLOBAL_Policy_Memory}`, `jit_runtime.md`「データ構造」 |

| TEST-LOAD-49 | int4_t 便益スコアによる JIT 候補ビットマップ生成 | JIT プラグインへモジュール登録 | 8・9・10点の有効ブロックと、`unreachable`を含むtrap-onlyブロックを実登録する | 128B BitView<4> テーブルから命令ごとの便益スコア（int4_t）を積算し、合計9点以上のブロックのhead_pcカードビット（1bit）を1にする。Runtime API経路の`i32.popcnt`は正のスコアを持つ | `{JIT_StaticBenefitScoring}`, `{JIT_CandidateBitmap}` |
| TEST-LOAD-50 | JITCandidateBitmap 非候補ブロックの touch/履歴バイパス | 非候補ブロック（カードビット 0）の実行 | `eng.run(cold_pc, ctx)` | インタープリタ実行は行われるが、HotspotBitmap.touch() および履歴リングへの記録が完全にバイパスされ、カード状態が UNEXECUTED のまま維持される | `{JIT_CandidateBitmap}` |

### トレース・チェイニング
<!-- traceability: {JitTerminalBranchEdge} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-30 | 新規traceの未接続chain target | 新規trace | headerとtrace末尾を確認する | `chain_target_addr == 0`。trace末尾は共通コード領域のchain dispatcherへ進み、targetなしなら終端dispatcherだけが`body_end_ip`を`context.ip`に設定して`true`で呼出し元へ戻る | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) `{JIT_LazyChaining}` |
| TEST-JITR-31 | 常駐後続traceへの共通dispatcher chainと通常dispatch復帰 | 互換な直線後続traceがActiveまたはWarmに常駐し、chain終端traceに制御命令が続く。各traceは定数領域値を参照する | source traceを実行し、JIT entry callback、trace body、bool結果、終端metadata handoff、JIT ハンドラの次処理を観測する | source traceは共通コード領域のchain dispatcherからtarget entry prologue後のcall slotへtail-jumpする。chain先でフレームやcallee-saveレジスタを積み重ねない。targetの`rel`はtarget定数領域先頭から始まる。終端traceにchain targetがない場合に限り、終端dispatcherはmetadata pointerを`execution_context.rel`へ一時保存し、`body_end_ip`を`execution_context.ip`へ設定して`true`を返す。`false`ではJIT ハンドラがtrap/CPS exitを処理する。`true`ではJIT ハンドラがmetadataからstack・Interpreter `rel`を更新し、終端control opcodeを処理する。次BasicBlock indexはboundary metadataから取得し、PCとの一致を検証する。JIT lookupはchain終端を走査せず、終端descriptorを組み立てない。 | `{JIT_LazyChaining}`, [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-38 | リロケーション定数の逐次消費 | 直線traceに複数のリロケーション値を含む | traceを実行し、定数領域と`rel`の開始・終了位置を確認する | 各生成箇所は命令列へ個別アドレスやslot offsetをパッチせず、`rel`がtrace内の出現順に定数を読み進める。終端時のカーソルは消費件数分だけ進み、trace入口ごとに先頭へ戻る | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITR-32 | Oldest traceをchain targetにしない | 直線後続traceがOldestにのみ存在 | source traceを登録・実行する | chain targetは0のままで、共通chain dispatcherから呼出し元へ戻る。Oldestは次回rotateで破棄される可能性がある | `{JIT_OldestExecuteOnly}`, `{JIT_LazyChaining}` |
| TEST-JITR-33 | 制御命令の状態整合と二重実行防止 | `br`、`br_if`、`br_table`または構造命令を持つブロック | 対応するJIT経路とInterpreter単独実行の条件値、stack、frame、PCを比較する | 条件値と制御状態が一致する。JITで処理済みの制御命令をhandlerで再実行しない。未実行命令をInterpreterへ渡した場合はhandlerが一度だけ処理する | `{JIT_RuntimeAPI}`, `{JitTerminalBranchEdge}` |
| TEST-JITR-34 | targetがOldestへ移った後の既存chain維持 | Warmのtargetにsourceがchain済み | rotateとOldest lookupの前後でheaderを確認し、新sourceを挿入する | 既存target addressは維持する。新sourceはOldestへchainしない。target破棄前に既存リンクを解除する | `{JIT_OldestExecuteOnly}`, `{JIT_LazyChaining}` |
| TEST-JITR-35 | target eviction後のchain無効化 | 直線後続または分岐先のtarget traceがpurgeされる | rotate後にsource headerを確認する | `chain_target_addr`を0にし、次のchain dispatcher実行は呼出し元へ戻る。対象外分岐（関数脱出・`result_words != 0`・`br_table`）からのchainは作成しない | `{JIT_LazyChaining}`, `jit_runtime.md`「被チェイン逆引きテーブル」 |
| TEST-JITR-36 | WarmからOldestへ移動したresident target | target traceがWarmからOldestへ移動する | rotate直後のsource headerを確認する | targetがWarmからOldestへ移っても既存chainを維持する。Oldestだけに存在する後続へ新たにリンクしない。targetがpurgeされた時に既存chainを解除する | `{JIT_OldestExecuteOnly}`, `{JIT_LazyChaining}` |
| TEST-JITR-37 | bank purgeとchain unlinkの処理量 | bank内n trace、被chain元k件 | cache rotateを確認する | 被チェイン k 件を解除し、退役元の 2n 出口を調べる。他面向け r 件の解除は各面の上限 K に対し最大 rK 回の比較で済む | `jit_runtime.md`「世代交代ローテーション」 |

現行handler経路に対するTEST-JITR-33のIFと内側loopの回帰試験は、対象の制御終端直前のtraceだけを配置する。TEST-JITR-44の終了block回帰試験も同じ構成を使う。対象PCのコンパイル成功、単独常駐、Native実行件数と意味結果を確認する。他のtraceが実行されたことだけで対象の到達を代用しない。hotnessからの自動生成は別の試験で扱う。

### 実行可能領域のメモリ保護（ARMv8-M: TBD）

旧ホスト固有の `ExecutableBuffer` パッチAPI試験は廃止済み。ARMv8-M の MPU/W^X 保護およびパッチ区間境界の実機検証は、対象物理仕様の確定後に定義する。

### 関数戻り値とInterpreter境界
<!-- traceability: {TraceBoundaryInvariant} {JitTerminalBranchEdge} {JIT_OldestExecuteOnly} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-44 | JIT終了ブロックからInterpreter return処理へ委譲 | JITトレースが`return`を含む関数 | トレース後のInterpreter PCと共有スタックを確認する | JIT traceは native の`return`を生成せず、Interpreter と同じ Runtime API で関数復帰を実行し、CPS 境界で戻す（{JitReturnViaRuntimeApi} を正本とする） | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、TEST-INTP-16, TEST-INTP-17 |
| TEST-JITR-45 | terminal call traceからTier 2 CPS handlerへの接続 | 呼出し元が定義済み呼出し先を反復して呼び、呼出し元のcall traceをJIT常駐させる | QAの`RuntimeStatsEngine.call()`でJIT拡張を接続した`NativeInterpreter`を実行し、Interpreter単独結果、stack、frame、`ip`、driver復帰数を比較する | JIT ハンドラはトレースから戻った後に未実行の call ハンドラへ末尾継続する。traceに関数の絶対アドレスを埋め込まない。呼出し意味論は[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)を正本とする | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-46 | JIT有効時のWASMスカラー結果型維持 | i32/i64/f32/f64のトップレベル関数 | QAの`RuntimeStatsEngine.call()`でJIT拡張を接続した`NativeInterpreter`を各関数に対して反復実行する | JITコンパイル可能な結果はJIT経由、未対応型はInterpreterへ委譲し、全結果の値を保持する。f32/f64を整数へ変換しない | `interpreter.md` 関数復帰 |
| TEST-JITR-47 | 終端の直接呼出しから CPS ハンドラへの継続 | ゲスト関数がWASM importを呼び、戻り値をmemoryと後続命令で使う | 呼出し元の traceとsuccessor traceを常駐させ、Interpreter単独とJIT有効の結果、memory、stack、復帰`ip`、trace exit数を比較する | トレースは call の直前で戻り、JIT ハンドラが Tier 2 の呼出しハンドラへ末尾継続する。traceに関数の絶対アドレスを埋め込まない。最終状態はInterpreter単独実行と一致する | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-48 | Runtime APIのbool結果によるtrap中断と正常継続 | `i32.div_s`を含む基本ブロックと、`i32.clz`を含む基本ブロックがある | `JITRuntimeManager`を接続した`NativeInterpreter`で各基本ブロックをコンパイルして実行する | 除算Runtime APIはtrap条件を`execution_context.trap_code`へ記録して`false`を返す。stencilはabort slotへ分岐し、後続storeを実行しない。trace entryは`execution_context.trap_code`の非0を読んで`false`を返す（戻り値の内部表現は使わない）。正常な`i32.clz` APIは`true`を返し、trace後続のJIT命令へ継続する | `jit_abi.md`、`interpreter.md` 命令実行中のTrap |
| TEST-JITR-49 | JIT有効時のif/else両経路とループ脱出 | ループ内にthen/elseと`br_if`を持つ関数 | 複数入力をInterpreter単独構成とJIT拡張接続構成で実行し比較する | then/else両方を通る入力を含め、全結果が一致し、JITトレースが実行される | `{JIT_RuntimeAPI}` |
| TEST-JITR-50 | `br_table`の全分岐先と状態整合 | 既定先を含む3分岐先を持つ関数 | 各selectorでInterpreter単独構成と対応するJIT構成を実行する | case 0/1/defaultの結果、stack、frame、PCが一致する。selectorと分岐命令を二重に処理しない | `{JIT_RuntimeAPI}` |
| TEST-JITR-51 | 異種型混在時のRuntime API実行と後続JIT | 共有operand stack上にi32/f32/i64/f64値を積み、広幅値を`drop`する関数 | JIT compile結果、trace内Runtime API実行、後続JIT命令と最終結果を検証する | i64/f64のDROPが2 raw wordを除去する。必要な操作はtrace内Runtime API tableから実行し、通常継続後のi32演算もJIT trace内で完了する | `{CPS_3Args}` |
| TEST-JITR-52 | 混在型関数呼出しを含むterminal call trace | i32/f32/i64/f64を返す呼出し先を順に呼び、i32 呼出し先をJIT hotにする呼出し元 | JIT拡張を接続した`NativeInterpreter`で呼出し元を反復実行し、resident trace、結果、stackを確認する | 未実行の call を JIT ハンドラから Tier 2 の呼出しハンドラへ渡す。関数結果と呼出し状態の意味論はInterpreter仕様に従う | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、`{JIT_RuntimeAPI}` |
| TEST-JITR-53 | `block`命令後の静的分岐metadata整合 | `block`を含むコンパイル対象と後続loopを持つ関数 | 関数を繰り返し呼び、wasmtime、Tier 2、Tier 3の結果と遷移先を比較する | 3実行系の結果が一致する。Loaderの分岐metadataを使い、実行時制御フレームの二重更新やリークがない | TraceBoundaryInvariant, `{JitTerminalBranchEdge}` |
| TEST-JITR-54 | ブロック先頭でない再開位置がコンパイルキューへ入らない | 短い`br_if`ブロックの不成立経路が`end`へ落ち、その`end`が後続の長いブロックと同じ4バイトカードに入る。コード配置を4通りにずらす | 各配置で3実行系の結果を比較する | 全配置で結果が一致し、判定点でない再開位置は履歴に記録されず、ブロックが存在しないPCのコンパイル要求で停止しない | TraceBoundaryInvariant |
| TEST-JITR-55 | 再開位置で静的branch edgeを使う | ネストした`br`の脱出と、ループを抜けた直後の`br 0`（ブロック先頭でも構造命令でもない位置）を持つ関数 | 3実行系の結果を比較する | 結果が一致し、注釈済みbranch edgeが正しいPCとstackを復元する。実行時制御フレームを保持しない。判定点でない`br 0`の再開位置は履歴に記録しない | `{JitTerminalBranchEdge}` |
| TEST-JITR-56 | 混在幅ローカルを持つフレームでのJIT実行 | i32専用のホットループと、同一関数内のf64ローカルを持つ関数 | 3実行系の結果を比較する | Loaderのオフセット・サイズ表に従ってローカルが連続配置され、f64ローカルの存在でi32トレース実行が停止しない | TraceBoundaryInvariant |
| TEST-JITR-57 | `if`で終わるホットブロック | 条件式・`if`を含むホットループ | 3実行系の結果を比較する | `if`の2出口チェインまたは対象外時のInterpreter CPS処理で条件値・スタックが一度だけ消費され、結果が一致する | TraceBoundaryInvariant |
| TEST-JITR-58 | 生成した構造化制御フローの3実行系差分 | シード固定で生成した60本のblock/loop/if/br入れ子 | 3実行系の結果を比較し、JIT実行回数とC++制御ハンドラ回数を確認する | 全プログラムの結果が一致し、JITトレースとC++ Interpreterの分岐ハンドラが実際に使われる | TraceBoundaryInvariant, `{JIT_RuntimeAPI}` |
| TEST-JITR-59 | assembly stencilから生成したカーネルスイートの3実行系差分 | `suite.wasm`の16カーネル（呼び出し、`br_table`、f64、i64、サブワードメモリを含む） | 各カーネルの結果を3実行系で比較する | 全結果が一致し、JIT traceはassembly stencilと必要なRuntime APIを使って実行される | `{JIT_AssemblyStencilCodegen}`, `{ThreadedInterpreter}` |
| TEST-JITR-60 | 広幅ローカルを含む異なるレイアウトの混在実行 | i32だけの関数とi64ローカルを含む関数が、同一のホットループから交互に呼ばれる | 3実行系の結果を比較し、両関数のトレースが存在することを確認する | 結果が一致し、2つの関数のトレースが同時に実行される。各関数はロード時のオフセット・サイズ表に従う | `{ContextPointerRegister}`, TraceBoundaryInvariant |
| TEST-JITR-61 | terminal call trace実行時のオペランドスタックoverflow | JIT適格呼出し元がterminal `call`を持つ。呼出し先 `pad`は62個のi64値（124ワード）を保留した状態で18段のi32関数`work`を呼び、容量128ワードを超える | Tier 2とJIT有効のエンジンで実行し、呼出し元の traceの実行とtrap codeを比較する | 呼出し元のterminal call traceが実行される。共有stackの容量超過はInterpreterの`OPERAND_STACK_CAPACITY`として検出され、JIT 呼出し元とInterpreter単独のtrap codeは一致し、範囲外stack書込みを行わない。callとoverflowの意味論は[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)およびTEST-INTP-80に従う | TraceBoundaryInvariant、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、TEST-INTP-80 |
| TEST-JITR-62 | 参照・ローテーション後のチェイン整合 | 1面のentry上限を超える本数の連鎖トレースと、3面キャッシュ（本数は entry 上限 + 2）。乱数で、挿入・参照・ローテーションを繰り返す（40シード、各90手） | 各手の後にリンクを検査し、参照したトレースをネイティブ実行する | すべてのチェインポインタが、常駐トレースの有効な入口を指す。論理的な後続PCと機械語ヘッダのターゲットが一致する。同一トレースが複数の面に常駐しない。各リンク先は生成入力のindexとstrideから導いた直後のtraceである。Native実行の副作用と最終PCが生成入力から導いた期待値に一致する。trace entryは`bool`を返す。通常完了時は未接続chain targetに到達した終端dispatcherが`ip`を設定して復帰する。JIT ハンドラがmetadataから実行状態を確定する | `{JIT_MultiBuffer_Cache}`, `{JIT_OldestExecuteOnly}` |
| TEST-JITR-63 | LOOP後方辺回数とyield境界 | Interpreterに有限のyieldしきい値を設定し、自己後方辺へ戻る`br_if`を持つJIT候補を用意する | 分岐条件、共有カウンタ、trace実行数、yield statusを観測する | 条件不成立では取得辺数を増やさない。成立した辺はtraceまたはInterpreter CPSの実行経路で一度だけ数え、同じ辺を双方で二重計数しない。しきい値到達時は`loop_jump_count = 0`として遷移先（ループ先頭）でyield停止する | `{JIT_BackedgeYield}` |
| TEST-JITR-64 | Interpreter warm-upからJIT実行へ移行 | 未コンパイルの数値ループを実行し、idle時に対象トレースをコンパイルする | QAの`RuntimeStatsEngine`でJIT拡張接続済みInterpreterを駆動し、返値・実行統計・キャッシュ常駐を確認する | 結果は15で、Interpreter warm-up後にLOOP traceが常駐する。各反復の`br_if`はInterpreter CPS handlerで処理し、後方辺のしきい値到達時は`run_step` から RuntimeEngine へyieldを返す | `jit_runtime.md`「トレース実行時の分岐解決とインタープリタ復帰」 |
| TEST-JITR-65 | QA snapshotの常駐状態への追従 | 未コンパイル候補blockと常駐traceを持つQA専用JITハーネス | trace挿入前後のQA snapshotとnative実行を確認する | QA snapshotは常駐状態の変更を反映する。製品実行はJIT拡張の本体実行入口を使い、snapshotを供給しない。候補マスクのQA観測は既存ストレージを借用する | QA専用fixtureの検査 |
| TEST-JITR-66 | 診断カウンタを無効にしたRuntimeの意味保存 | 診断カウンタなしで後方分岐yieldを行うC++ Interpreter構成 | 関数を実行し、結果・yieldと統計値を確認する | 結果とyield境界は変わらず、製品Runtimeは検査用APIと累積カウンタを持たない。QA専用ハーネスでJIT body、handler、trace遷移を計測する | `jit_runtime.md`「トレース実行時の分岐解決とインタープリタ復帰」 |
| TEST-JITR-67 | frame深度をまたぐLOOP後方分岐の整合 | 内側`block`から外側`loop`へ戻る合法な`br_if` sourceと、常駐target traceを用意する | 分岐成立・不成立時の条件値、stack、frame、PC、取得辺数とyieldを確認する | source/targetのframe深度に関わらず、trace内処理またはInterpreter CPS処理のどちらでも取得辺を一度だけ数え、Interpreter単独実行と同じ結果になる。しきい値到達時は`loop_jump_count = 0`として遷移先でyieldする | `{JIT_BackedgeYield}` |
| TEST-JITR-68 | JIT有効時の関数呼出しとhotspot観測 | 定義済み関数の呼出しを含むJIT適格関数とhotspot収集 | 同じ入力を実行し、結果、JIT trace実行件数、実行境界復帰数を確認する | JIT固有のtrace観測はJIT Runtime契約に従う。関数呼出しとyieldの意味論はInterpreter仕様を正本とする | `{HotspotHistory}`、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-69 | 静的前方`BR`後のnesting metadata整合 | 40回繰り返すLOOP内で、内側BLOCKから値を残さず前方`BR`で抜ける関数 | 3実行系の結果、source/target headerの静的frame depth、source traceの連結先があることを確認する | 結果が一致する。前方brのtraceはtargetへnative chainし、出口のPCとblock indexは静的なtargetを持つ。後方辺の計数とyield契約を守る。実行時制御スタックは持たない | `{JIT_BackedgeYield}`、`{PositionIndependentCode}` |
| TEST-JITR-70 | 空のyield境界でのJIT制御処理省略 | コンパイル待ち作業と候補履歴がなく、後方分岐yieldを繰り返す関数 | 実行結果、yield回数、コンパイル処理と履歴引渡しの呼出しを確認する | 関数結果とyield条件を保つ。空キューのコンパイル処理と空履歴の引渡しを行わない | `{HotspotHistory}` |
| TEST-JITR-72 | LIFOキューから元WASMコードをコンパイルする | 2つ以上の適格blockが`HOT`になり、元のWASMコードがLoader領域にある | Tier 3 JIT拡張のidle hookで逆順に処理する。ホスト側 opcodeの再構築経路を禁止する | C++ compilerは元のWASMコードを直接読み、trace本体を生成する。成功したtraceだけがcacheへ入る | `jit_runtime.md`「オンデマンドコンパイルキュー」 |
| TEST-JITR-73 | 対象外終端（関数脱出/`result_words != 0`の`br_if`等）のInterpreter CPS処理 | 2出口チェイン対象外の`br_if`とresident source traceを用意する | Interpreter の入口から実行し、結果、source traceのchain target、CPS handler回数とtrace exitを確認する | 対象外の分岐opcodeをRuntime APIで実行せず、traceを完了してからInterpreter CPS handlerで一度だけ処理する。source traceを未接続のまま保持し、結果をInterpreterと一致させる | `jit_runtime.md`「トレース実行時の境界整合と復帰」 |
| TEST-JITR-74 | 終端の `call_indirect` から CPS ハンドラへの継続 | 一致する型、不一致の型、table範囲外を含むtyped table fixture | Interpreter単独とJIT有効を比較し、結果、trap、memory、副作用、stack、復帰`ip`、trace metadataを確認する | トレースは `call_indirect` の直前で戻り、JIT ハンドラが Tier 2 の間接呼出しハンドラへ末尾継続する。traceに関数の絶対アドレスを埋め込まない。関数選択とtrapの意味論はInterpreter仕様に従う | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、TEST-INTP-78 |
| TEST-JITR-75 | 無効な静的frame depthのtraceはInterpreterの契約違反として停止する | 常駐前traceのnative frame depth metadataが範囲外 | 別プロセスで、metadata providerが`0xFFFF`を返すtraceをcacheへ挿入し、関数を実行する | headerのframe depthは`0xFF`へ制限される。Interpreterはheaderのframe depthと対象blockのframe depthの不一致を契約違反として`header->frame_depth == source_block.frame_depth`で停止する（SIGABRT）。終了の状態が SIGABRT であり、標準エラーに `header->frame_depth == source_block.frame_depth` が出ることを確認する | `jit_abi.md`、`jit_runtime.md`「データ構造」 |
| TEST-JITR-90 | recursive call traceのterminal handler接続 | 再帰関数のcall traceを常駐させる | Interpreter単独とJIT有効の結果、active frame数、stack offset、復帰`ip`、chain状態を比較する | トレースから戻った JIT ハンドラが呼出しハンドラへ末尾継続する。結果と観測状態はInterpreter単独実行と一致する。呼出し意味論は[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)に従う | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-91 | terminal direct call traceとtrap結果の一致 | direct call先が`unreachable`を実行し、呼出し元の後続処理にmemory書込みがある | Interpreter単独とJIT有効を比較し、trap、memory、frame、stack、trace chain状態を確認する | トレースから戻った JIT ハンドラが呼出しハンドラへ末尾継続する。JIT有効時のtrapと観測状態はInterpreter単独実行と一致する。trap伝播はInterpreter仕様に従う | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-92 | vMMIO後のterminal callでstack prefixを保持し呼出し元の後続処理を一度実行 | 関数index 0に未使用import、index 1に呼出し先を置く。呼出し元はvMMIO load前にstore addressをstackへ積み、vMMIO load後に注釈付き算術命令を実行してからcallする。call後のsuffixは結果をstoreし、mutable global counterを増やしてからmemoryをloadする | terminal call traceを常駐させ、Interpreter単独とJIT有効の結果、全linear memory、global counter、完了時のIP・frame/local stack・operand stack depthを比較する。terminal call後にsource traceのchainがないこととJIT trace実行を確認する | 両実行の結果、memory、global counter、完了時状態が一致する。結果は43、global counterは1、memory[0]は43であり、call直前のstore addressを保持してstoreする。global counterが1なので呼出し元の後続処理は一度だけ実行された。完了時にframe、local stack、operand stackは残らずIPも一致する。JIT ハンドラが呼出しハンドラへ末尾継続し、annotation cursorはJIT ABIに従う | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITR-93 | 分岐先の JIT 判定 | `if`、`else`、`br`、`br_if`、`br_table` でブロック先頭へ移る | 遷移先の参照を常駐枠、要観測、観測不要に変えて実行する | 確定した遷移先の参照を一度判定する。常駐時は JIT ハンドラへ末尾継続し、要観測時だけ観測する。進入で CPS は終了しない | `{Interpreter_LazyJITSwitch}` |
| TEST-JITR-94 | 呼出し先の JIT 判定 | 入口に常駐トレースを持つ直線関数 | `call` を実行する | 関数入口の確定後、分岐と同じ進入処理を通って JIT ハンドラへ末尾継続する。CPS は終了しない | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §5.1 |
| TEST-JITR-95 | sorted indexの高位PCビットの畳み込み | loaderのblock索引（`fold_mix32`のキーで並べたradix storage）に2つのPCを入れる | 各PCのキーで索引を引く。存在しないPCのキーも引く | 各PCは自身の索引を返し、存在しないキーはNoneを返す。試験は合成traceを使わない | `jit_runtime.md`「JITエントリ表と全バンク索引」 |
| TEST-JITR-96 | nopは操作を追加しない | `nop`だけからなるblockと、`nop`を7個または26個含むblock。`i32.const 7`、`local.set 0`、`nop`を8個含むblock | 各blockをtraceへコンパイルし、混在blockのtraceを実行する | `nop`だけのblockは非空のtraceを返し、そのサイズは`(block nop)`のtraceと等しい。混在blockのtraceを実行するとlocal 0は7になる | `jit_compiler.md`「命令経路」の`nop`行 |
| TEST-JITR-97 | i32.rotl・i32.rotrのRuntime API経路 | 循環シフトを含むループを60回回す（`ROTATION_WAT`） | Tier 2、Tier 3、wasmtimeの結果を比較し、循環シフトを含むblockに常駐traceがあるか確認する | 3者の結果が一致する。循環シフトを含むblockのうち少なくとも1つに常駐traceがある | `jit_compiler.md`「命令経路」 |
| TEST-JITR-98 | f64メモリ操作の2 word幅 | f64のload・storeを含むループを20回回す（`F64_MEMORY_WAT`） | Tier 2、Tier 3、wasmtimeの結果を比較し、f64のload・storeを含むblockに常駐traceがあるか確認する | 3者の結果が一致する（30）。f64のload・storeを含むblockのうち少なくとも1つに常駐traceがある | `jit_compiler.md`「命令経路」 |
| TEST-JITR-99 | スイートのblockがコンパイル失敗の要因に該当しない | `benchmarks/profile/guest/suite.wasm`の全block。命令数が1以上64以下で、推定本体サイズが1000 byte以下のblock（推定は直接stencil30 byte、Runtime API操作240 byte、基底80 byteの測定値による） | 各blockをtraceへコンパイルする | 対象blockは全てtraceを返す。対象は300個を超える。命令数64超と命令数0は対象外とする | `jit_compiler.md`「コンパイル失敗の要因」 |
| TEST-JITR-100 | 処理数0（aging を行わない構成）のエイジング | 処理数0の構成でQA probeライブラリを作り、非ゼロバイトを持つdirty表がある | ローテーションを3回実行する | 各ローテーションは1ステップと数える。処理する非ゼロバイトと走査バイトは0である。カーソルは動かず、カード状態は`EXECUTED`のまま残る | `JIT_CardAgingSweep` |
| TEST-JITR-101 | 呼出し後継続blockのentry stack words（任意拡張） | 呼出し結果の前に演算数が残るloop本体があり、継続blockがその演算数を消費する | 結果を確認し、任意拡張有効時は継続blockが常駐traceになることを確認する（非対応時はInterpreterへ委譲） | 結果は`n(n+1)/2`と一致する。任意拡張でJIT化する場合は継続blockをentry stack words 2としてコンパイルする（相対深さ`< 0`をInterpreterへ委譲する構成では結果は同じまま非JITで実行する） | `{Loader_BasicBlockIndex}`の`entry_stack_words` |
| TEST-JITR-102 | 入口語数を超えるpopは契約違反 | 呼出し後継続blockの入口語数を0と読ませたloader metadataがある | 別プロセスでloadし、トレースを実行する | プロセスはassertで停止する。入口語数の不足を0として黙って失敗を返さない | `jit_compiler.md`「コンパイル失敗の要因」 |
| TEST-JITR-103 | 命令 0 件の block はコンパイラの契約違反 | 命令が 0 件で、呼出しの終端もない block だけを持つ module | 別プロセスでコンパイルする | プロセスは assert で中断する | `jit_compiler.md`「命令が 0 件の block」 |
| TEST-JITR-104 | loaderが受理するopcodeのruntime API slot | loaderが受理する単一byte opcodeと0xFCの subopcode 0–7、10、11 | 公開されたslot表で、stencilと終端の経路を除く各opcodeの slot を引く | 全opcodeにslotがある。欠けると trace compiler は assert で停止する | `jit_compiler.md`「コンパイル失敗の要因」 |
| TEST-JITR-105 | operand値の上限に達するblockのコンパイル | 64個のi64定数を積み、呼出しで消費するblockがあり、その語数は値スタック容量に等しい | blockをコンパイルする | traceが得られる。深さの検査はこの境界で拒否しない | `jit_compiler.md`「1トレースは」の共有stack深さ |
| TEST-JITR-106 | 到達不能blockは同じcardが HOT でも待ち列に入らない | `unreachable` 相当の `br` の後ろに短い到達不能blockがあり、実行されるblockと同じcardを共有する | 実行を3回行い、idle hookを呼ぶ | 実行されたblockだけがコンパイルされ、到達不能blockのtraceは存在しない | `jit_compiler.md`「コンパイラが受け取るのは実行された block だけである」 |
| TEST-JITR-107 | 受理されるopcodeの1命令blockのコンパイルと実行 | Loaderの受理集合（dispatch表）から、制御・構造・call命令を除いたopcodeを1つずつ、その命令を含む関数にする | 実行を3回行い、idle hookでコンパイルし、同じ引数で再実行する | blockがコンパイル済みで、trace の実行結果が interpreter と一致する | `jit_compiler.md`「コンパイラが受け取るのは実行された block だけである」 |
| TEST-JITR-112 | 点数が閾値以上の候補のコンパイル | 制御命令と命令を持つ block が、bind の候補として記録 OBSERVED を持つ（QA の印は使わない） | 実行を5回行い、idle hookを呼ぶ | block は閾値判定を経てコンパイルされる。点数が閾値未満の block は候補待ち列に届かない | `{JIT_StaticBenefitScoring}`, `{JIT_CandidateBitmap}` |
| TEST-JITR-116 | providerの共通trace entryと配置 | JIT runtimeを接続し、providerを読む | providerの`trace_entry_address`を、共通コード領域の入口と比べる。`fb_native_jit_provider`の大きさと各欄のoffsetを、C++側のoffsetofと照合する。ブロック記録の印の2値を、C++側の値と照合する | `trace_entry_address`が共通コード領域の入口のaddressと一致する。provider構造体の大きさと各欄のoffsetがC++側と一致し、印の2値がC++側と一致する。ずれると試験が失敗する | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)「JITランタイム呼出し契約」 |
| TEST-JITR-117 | trace終了位置の制御opcodeを境界metadataへ記録する | 終了位置が2出口チェイン対象外の`br_if`直前、後続が通常opcode、ブロックの終端の3つのblock | blockをコンパイルし、headerの`exit_kind`と境界metadataの`interpreter_terminator_pending`を読む | 対象外の`br_if`直前なら`exit_kind`は2、metadataは1。2出口チェイン時は`exit_kind`は3。通常opcodeまたは終端なら`exit_kind`は0、metadataは0となる。Interpreterは終了位置のbyteを比べず、この値を読む | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)「トレース境界metadata」 |
| TEST-JITR-118 | 観測されるのは trackable な block の先頭だけである | 6 個の block を並べた関数を 1 回呼ぶ。card を全て trackable にする場合と、全て trackable でない場合の 2 通り | 呼出し後の QA 計数（printk）を読む | 全て trackable の場合は `jit.interpreter_block_entries` が 0 より大きい。全て非 trackable の場合は 0 となる（記録が UNOBSERVED の先頭では観測を呼ばない） | `{TrackableBlockMask}`, `jit_runtime.md`「ホットスポット履歴」 |
| TEST-JITR-119 | trackableでないcardの block 移りは Interpreter の流れに残る | 6 個の block を並べた関数で、全 card を trackable でなくする | 関数を1回呼び、Interpreter の dispatch 区間数と trace 実行数を読む | trace は実行されず、区間は1つである | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)「JITランタイム呼出し契約」 |
| TEST-JITR-120 | trackableな card の block 移りは流れを抜け、先頭が観測される | 全 card を trackable にする | 関数を1回呼び、観測された先頭の計数と区間数を読む | trackableとして観測された先頭が1つ以上あり、区間数が block 移りの数に応じる | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-121 | 常駐 trace のある block への移りは trace に入る | 関数を5回呼び、idle hook で trace を設置する | 次の呼出しで trace 実行数を読む | trace 実行数が増え、記録に trace の参照（NO_TRACE 以外）がある | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-122 | card の trackable の解除で、trace のない block の印が UNOBSERVED になる | 呼出し後、先頭 PC の card を解除する | 同じ card の block の記録を読む | 同じ card の block の印は Loader の未観測の値（UNOBSERVED）になり、他の card の印は変わらない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-123 | 常駐 trace は card の解除で参照を保ち、破棄すると印が UNOBSERVED になる | 5 回呼んで trace を設置し、先頭 PC の card を解除し、全 trace を破棄する | 破棄後に、その block の記録を読む | 解除の直後は trace の参照を保ち、破棄後は UNOBSERVED になる | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-125 | JIT を使わない dispatch は、trace の参照を持つ module を流れの中で完了する | JIT 付きで5回呼んで trace を設置し、JIT なしの dispatch で同じ module を呼ぶ | 結果と trace 実行数を読む | 結果は Interpreter の値と一致し、trace は実行されない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-126 | JIT を閉じると、全 block の記録は Loader の既定値（UNOBSERVED）に戻る | JIT を付けて関数を実行し、trace を設置した後に閉じる | 閉じた後の全 block の記録を読み、名前のある定数（Loader の既定値）と比べる | 全記録が既定値に戻る。JIT を外した module は既定値の印で流れを抜けない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |

### 形式検証の確認項目
<!-- traceability: {AgingExecutedCardsOnly} {JIT_OldestExecuteOnly} {JIT_BackedgeYield} -->

以下は [`Tier3.lean`](experiments/lean4/Fireball/Tier3.lean) で証明済みの不変条件である。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-JITR-01 | カード aging で `HOT` / `COMPILED` 不変 | `aging_never_drops_hot`, `aging_never_drops_compiled`, `executed_card_decays_to_unexecuted` | `sorry` なしで証明成立 |
| FORMAL-JITR-02 | Oldest 新規リンク禁止とローテーション後のリンク健全性 | `new_chains_never_target_oldest`, `no_dangling_chain_after_rotate` | `sorry` なしで証明成立 |
| FORMAL-JITR-03 | `DescriptorPool` 挿入の境界保証と満杯拒否 | `descriptor_insert_slot_in_bounds`, `descriptor_insert_full_rejects` | `sorry` なしで証明成立 |
| FORMAL-JITR-04 | bit フラグ W^X 状態遷移の不変条件 | `wxInvariant_preserved_by_op`, `canPatch_excludes_canExecute` | `sorry` なしで証明成立（ARMv8-M 物理 MPU/PTE は TBD） |
| FORMAL-JITR-05 | 後方分岐 yield 閾値到達と非採用辺の非計数 | `untaken_branch_does_not_count_as_backedge`, `loop_threshold_reaches_yield` | `sorry` なしで証明成立 |

### 実装上の注意点に対応する検証
<!-- traceability: {JitTerminalBranchEdge} {GOTCHA-JITR-01} {JIT_OldestExecuteOnly} {GOTCHA-JITR-03} {GOTCHA-JITR-05} {TraceTwoExitBranchChain} {GOTCHA-JITR-07} {GOTCHA-JITR-08} {JitReturnViaRuntimeApi} {AgingExecutedCardsOnly} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-JITR-01 | `COMPILED`カードによる重複要求の除外 | トレースがキャッシュに常駐し、カード状態が`COMPILED`のPCが待ち列にもある | `idle_hook` のキュー処理を実行 | C++ Runtimeは再コンパイルせず要求を破棄し、カード状態と常駐トレースを保つ。 | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)「コンパイル待ち列」 |
| {JIT_OldestExecuteOnly} | Oldestのその場実行と新規chain抑止 | 試験1: BはOldest所属で、Aから既存chainされている（連結元は1つ）。試験2: BだけがOldestにあり、新しい連結元Aを挿入する（連結元は1つ） | 試験1: Bをlookupし、Bの番地を変えずに実行する。試験2: Aを挿入する | 試験1: Bの所在とAの既存chainは変わらず、Bの局所の副作用が出る。試験2: 新しい連結元Aの連結先がNoneであり、Oldestへの新規chainを作らない | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) 「Oldestの実行と既存chainの維持」 |
| GOTCHA-JITR-03 | 3面ローテーション時の局所アンリンク | Oldest内のtraceが他バンクのtraceからchainされている | Active満杯によるローテーションを実行する | Oldestを新Activeへ再利用する前に、逆引き表から候補sourceを照合して退役targetへのリンクを解除する | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) |
| GOTCHA-JITR-05 | 3面ローテーション・フラッシュ時のBasicBlock参照更新 | rotate() または flush_all() 実行時 | 有効な`jit_cache_reference`を持つtraceを移動または退役させ、直後に旧PCをlookup | 移動したtraceは新しいbank/entry位置からlookupできる。退役したtraceのBasicBlock参照は、カードのtrackableに従う印（正本は[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)）へ戻り、別PCのtraceへ誤接続しない。 | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) |
| {TraceTwoExitBranchChain} | JIT境界の制御状態と二重実行防止 | if内のloop脱出条件ブロックがコンパイル済み | JIT実行後の条件値、stack、frame、再開PCと結果を観測する | 制御命令を実行した経路が条件値とframeを一度だけ更新する。Interpreter復帰後に実行済み命令を再実行しない。結果はInterpreter単独実行と一致する | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md), `{JIT_RuntimeAPI}`, `{JitTerminalBranchEdge}` |
| GOTCHA-JITR-07 | 短小ブロック判定の符号（後方分岐ブロックの誤除外） | ループ本体の末尾が、自分自身の先頭より前へ戻る後方分岐になっている | 短小ブロックの足切り判定を経て実行を反復する | 後方分岐ブロックも足切り判定を通過し、命令数が十分ならコンパイル対象になる。 | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) |
| GOTCHA-JITR-08 | Interpreter から JIT への移譲と後方辺の計数 | 反復ごとに連続する 4 byte を書き、成功回数を大域変数に記録する。後方辺を 6 回取り、7 回目の書込みは正常またはページ末尾を 2 byte 越える | yield 閾値を 2、3、5、6、7 とし、Interpreter 単独、途中で JIT に入る構成、昇格しない構成で停止ごとに照合する。JIT 進入は実行記録で確認する | 閾値の正の倍数回目の取得辺で次の書込み前に停止し、PC はループ先頭、計数は 0。書込み済み範囲と成功回数は取得辺数に対応する。正常時は 7 を返し、越境時は store 位置で trap し、成功回数は 6 で部分書込みがない | `{JIT_BackedgeYield}`、`jit_runtime.md`「後方辺の計数と制御移譲」 |
| {JitReturnViaRuntimeApi} | return直前のJIT終了とInterpreter復帰 | `return`を含むWASM関数 | トレース実行後の結果をInterpreter単独実行と比較する | JIT traceは native の`return`を生成せず、Interpreter と同じ Runtime API で関数復帰を実行し、CPS 境界で戻す | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| {AgingExecutedCardsOnly} | エイジングスイープと常駐状態・待ち列の分離 | カードが`COMPILED`（キャッシュに常駐）、別のカードが`HOT`（コンパイル待ち列に登録済み）、別のカードが`EXECUTED` | 全ブロックを覆うまでエイジングスイープを実行し、常駐トレースをlookup | `COMPILED`のカードは`COMPILED`のままで、lookupは常駐トレースを返す。`HOT`のカードは`HOT`のままで、待ち列の要求と対応する。`EXECUTED`のカードだけが`UNEXECUTED`になる。 | [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) 「エイジングスイープ」, `TEST-JITR-16` |

### QA専用計測構成のトレース実行回数

<!-- traceability: {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

この節はQA専用の計測型を合成した構成だけに適用する。計測契約の正本は[`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md)とする。製品構成は`void`を選び、計測状態、時計読取り、実行後のchain走査、および統計リセットAPIを持たない。

QA計数の定義（根の入口の分類と trace 終端の計数）: trace 終端は、trace の出口から、dispatch が次に判定した block への移りである。この移りの間に、解釈の block を含むことがある。判定の後に dispatch が続かないとき、その trace 出口は観測されない trace 終端である。trace 終端の分類は、直前の trace の終端 opcode（`jit.root_entry_op.trace_end_*.<opcode>`）で行う。dispatch の開始として分類される根の入口は、同じ dispatch 呼出しに trace 出口が無い判定である。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-76 | 反復実行、飽和、Oldest実行、測定区間のリセット | 実行回数が既知の常駐loop traceがある | QA計測構成で通常統計とホットスポット検出の有効・無効を組み合わせて反復実行し、Oldest実行、QA snapshot再生成、32ビット上限、QA resetを確認する | trace bodyを実行するたび、実行カウンタ領域がある構成では1回数える。カウンタ領域がない構成ではNULL pointerを維持し、QA viewも0として読む。lookupでは増えない。世代交代とsnapshot更新で値・所在を保ち、有効なカウンタは最大値で飽和しreset後は0から数える | [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md), `{JIT_OldestExecuteOnly}` |
| TEST-JITR-77 | 直接chainの後続bodyの実行回数 | 2 traceの直線chainがある | QA計測構成で通常統計の有効・無効を組み合わせ、Runtimeからchainを実行する | 先頭と後続の回数がともに1増え、ゲストの結果が一致する | [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md), `{JIT_LazyChaining}` |
| TEST-JITR-127 | 完了したtraceの後に解釈器が後続を実行する移りは、観測されない trace 終端 | 先頭blockだけをtraceとして常駐させ、後続blockは未コンパイルで、同じdispatchで解釈器が実行する | 5回呼び出す。計数は QA の extension dispatch で取る | 根の入口は5回、移りは0回、観測されない trace 終端は5回、分類されない移りは0回 | 計数の配線（`record_runtime_trace_exit`、dispatch 終了時の保留の解消）。 |
| TEST-JITR-128 | 連結された後続bodyは根の入口にならず、連鎖の終端は観測されない trace 終端になる | 2 blockの直線traceがあり、先頭が後続へ連結されている。後続の後の block は解釈器が実行する | 5回呼び出す | 先頭の根の入口は5回、後続の根の入口は0回、移りは0回、観測されない trace 終端は5回 | 連結の対象（直線の続き）。計数の配線。 |
| TEST-JITR-129 | 次の native dispatch の先頭の根の入口は、dispatch 開始として分類される | 先頭blockだけをtraceとして常駐させ、後続blockは未コンパイルで、同じdispatchで解釈器が実行する | 5回呼び出す。計数は QA の extension dispatch で取る | 根の入口は5回、すべて dispatch 開始（`jit.root_entry.dispatch_start`）に分類され、ほかの分類は0回。5回の呼出しはそれぞれ、先頭の lookup で dispatch を始める | 根の入口の分類（QA 計数）。 |
| TEST-JITR-130 | 取られた後方辺（br_if の後）による根の入口は、loop の trace 終端に分類される | loop の本体の trace が常駐し、sum(5) を1回呼ぶ（5回の反復） | 1回呼び出す。計数は QA の extension dispatch で取る | dispatch 開始の根の入口は1回。`br_if` の後の loop 先頭への根の入口は4回（取られた後方辺の数）、`jit.root_entry_op.trace_end_loop.br_if` は4。5回目の `br_if` は通り抜けるので、根の入口はない | 根の入口の分類（QA 計数）と取られた後方辺。 |
| TEST-JITR-131 | 除算・剰余の後に CPS 呼出しが続く trace は、解釈器・Wasmtime と同じ結果または同じ trap 符号を返す | `div_s`、`div_u`、`rem_s`、`rem_u` のそれぞれを、ループの中で call の引数に使う。ループが熱くなった後に、0 による除算と `INT_MIN / -1` の trap を起こす（`rem_s` は `INT_MIN % -1 = 0` で継続） | 非 trap の結果を Wasmtime・解釈器・JIT で比べる。0 除算の trap（符号 15）を解釈器と JIT で比べる。`div_s` の `INT_MIN / -1` の trap（符号 16）と、`rem_s` の `INT_MIN % -1 = 0` を比べる | 値は Wasmtime、解釈器、JIT で一致する。trap 符号は解釈器と JIT で一致し、0 除算は 15、符号あふれは 16 である。JIT の trace が実行されたことを確認する | `jit_compiler.md`「命令経路」、[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITR-132 | JIT の trace の末尾の call から、先頭 block に常駐 trace を持つ関数を呼ぶと、呼出し先の入口の判定で、その trace に入る | ループ先頭の block が `call $f` を含み、trace を持つ。`$f` の先頭 block（関数全体）にも trace を持つ | `main(50)` を 1 回呼ぶ | 結果は 1275 である。`$f` の先頭 block の trace の入口計数は 50（呼出し 50 回ごと） | JIT ハンドラから呼出しハンドラへ継続し、呼出し先の先頭で常駐枠を一度判定する。JIT の呼出しの経路でも、解釈の呼出しの経路と同じ判定を行う（`interpreter.md` の呼出し先の入口の判定） |
| TEST-JITR-133 | 解釈の block を挟んだ後に dispatch が判定した block への移りは、trace 終端として数える | 先頭 block は trace として常駐し、後続 block は解釈器だけが実行する。ループ先頭は trace として常駐し、dispatch が判定する | 1回呼び出す（`f()`、ループを 3 反復する） | 先頭の根の入口は dispatch 開始として1回。ループ先頭への根の入口は3回で、そのうち1回目は `jit.root_entry.trace_end_other`（`jit.root_entry_op.trace_end_other.end`）、後方辺の2回は `jit.root_entry.trace_end_loop`。`jit.root_entry.interpreter` は0回。移りは3回。最後の trace 出口は関数の終わりへ抜けるので、観測されない trace 終端は1回 | 持ち越しが起きる形での定義の確認（QA 計数）。製品の機械語は変えない。 |
| TEST-JITR-135 | 前方brの積み替えは、遷移先の基点へ結果語を移し、解釈器と一致する | 結果0〜2語、基点が0または被演算子より上、目的の block が後続にある5形の関数を、40回の反復で呼ぶ | 3実行系（Tier 2、解釈器、JIT）で結果を比べ、JIT の実行を確認する | 3実行系の結果が一致し、JIT の実行数が正である。前方brのtraceは遷移先のsuccessorへ連結する | `{JIT_LazyChaining}`, `jit_runtime.md`「トレース実行時の境界整合と復帰」 |
| TEST-JITR-136 | 後方brが閾値未満では、traceが両方の後方辺を数えてInterpreterのbr handlerを実行しない | 2回の後方辺を持つ`count(3)`。ループ先頭とbrを持つblockを常駐させ、しきい値を3にする。比較として、br traceを常駐させない実行を行う | Interpreterで実行し、yieldの有無、`loop_jump_count`、結果を確かめる。br traceの有無で、ハンドラ境界の回数とJIT実行の回数を比べる | yieldは起きない。`loop_jump_count`は2、結果は`[3]`となる。br traceを常駐させた実行は、常駐させない実行よりハンドラ境界が2回少なく、JIT実行が2回多い | `{JIT_BackedgeYield}`, `jit_runtime.md`「トレース実行時の境界整合と復帰」 |
| TEST-JITR-137 | 後方brが閾値ちょうどでは、1辺1計数のまま遷移先でyieldする | 同じ`count(3)`。しきい値を2にする | Interpreterで実行し、yieldの有無、停止位置、yield時のループ変数、カウンタ、結果を確かめる | 1回目・2回目の後方辺をそれぞれ1回だけ数え（ハンドラへ戻して二重計数しない）、2回目の閾値到達時は`loop_jump_count = 0`として遷移先（ループ先頭）でyield停止する。yield時のループ変数は2、結果は`[3]`となる | `{JIT_BackedgeYield}`, `{GOTCHA-JITR-08}`, `jit_runtime.md`「トレース実行時の境界整合と復帰」 |
| TEST-JITR-138 | 中断と再開をまたぐトレース実行回数 | 命令計数を有効にし、2つのループを直接連結する | 連結先で8回目の後方辺を取得して中断し、再開する。単独トレースの中断とゼロ除算も調べる | 連結実行による `traceHits` と `chainHits` の増分は停止時に (2, 1)、再開後の完了時に (3, 1)。累積値は停止時に81、完了時に91。単独の中断とトラップはそれぞれ (1, 0) | [`jit_wasm32.test.ts`](experiments/tssim/tests/jit_wasm32.test.ts)、`TraceHits.entries_exact` |
| TEST-JITR-139 | 単一 trace の配置限界 | 外部 API レコード 1 件の通常版 | モジュール長に 4 B を加えた容量とその 1 B 下で生成 | 前者のみ成功し、後者は登録前に拒否 | `{JIT_MultiBuffer_Cache}`、`TraceResources.placement_bound` |
| TEST-JITR-140 | 各面の独立した容量制約 | 2048 B、24 枠 | 空面に 2049 B を試し、64 B を 25 件、1984 B、1 B の順に挿入 | 超過は無変更。25 件目で切替、ちょうど満杯までは同一面、次の 1 B で再切替 | `{JIT_MultiBuffer_Cache}`、`BankCapacity.place_valid` |
| TEST-JITR-141 | 全枠使用時の番号予告 | 3 面、各 1・2・24 枠 | PC 降順で繰り返し登録し、満杯で予告後に超過入力を挟む | 退役は成功時のみ。予告番号と登録番号が一致し、全体件数は各面の上限の 3 倍以内。各 25 枠は構成拒否 | `{JIT_MultiBuffer_Cache}`、`BankCapacity.totals` |
| TEST-JITR-142 | 両出口の共通上限 | 1 面 1 枠の逆引き表 | 同じ接続の再登録、同一面と満杯の別面への変更、自己参照の退役 | 同一面は枠を再利用し、別面の満杯時は旧接続を維持。自己参照は一度だけ解除 | `Inbound.register_valid`、`Inbound.full_rejects` |
| TEST-JITR-143 | 接続元の先行退役 | 面内循環と他面向け両出口 | 退役後のスロット再利用と次の面の退役を実行 | 末尾交換後も生存する出口を保持し、対象の出口だけを各 1 回解除 | `Inbound.swap_delete`、`Inbound.retire_consistent` |
| TEST-JITR-144 | 出口符号化と上限 | 72 枠、1 面 32 出口 | スロット 71 までの両出口を登録、33 件目を試し、別面へ 1 件移動 | 33 件目は拒否、移動後に空きを再利用。退役で 32 出口だけを解除し、上限 256 の構成は拒否 | `Inbound.roundtrip`、`Inbound.retire_exact` |
| TEST-JITR-145 | カード枚数と管理領域 | 幅 1・2・4・8・32 B、長さ 0〜273 B | 区間ごとに両端の PC と枚数、表ごとに切り上げた容量を照合する。空領域と u32 の境界、無効シフトも試す | 空領域は 0 枚、整除時に余分なカードなし。シフト 31 は有効で、負数・小数・32 は構成拒否 | `CardLayout.minimal`、`CardLayout.bytes_minimal` |
| TEST-JITR-146 | 全表での番号共有 | シフト 0・1・2・3・31 | 同一ループを観測、減衰、コンパイル、退役、再観測する | カード先頭から各状態が読める。退役後の初回は EXECUTED となり、再昇格しない | `CardLayout.unique_index`、`CardLayout.index_valid` |
| TEST-JITR-147 | HOT の重複抑止 | 長さ 9 B、シフト 1・2・3 | PC 0・2・4・8 を順に要求 | 順に 4・3・2 件が受理され、端数の最終カードも使える | TEST-JITR-01、TEST-JITR-71 |
| TEST-JITR-78 | QAの退役記録と新traceの計数寿命 | 実行済みと未実行のtrace、および収集先がある | QAハーネスでlookup、rotate、置換、flush前後の常駐状態を比較する | lookupでは記録せず値を保持する。脱落したtraceのPCと操作前に保存した回数を一度通知する。未実行の0も通知する。同じPCの新traceは0から始まる | [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md) |
| TEST-JITR-79 | 無効な静的metadataで実行されないtraceの除外 | 常駐traceの`frame_depth` metadataが無効値である | Runtimeから関数を実行する | Interpreterで正しい結果を得て、metadata検査によりtrace実行を辞退し、traceの回数は0のままとなる | [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md), `jit_abi.md` |

計測契約の正本は [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md) を参照する。JIT ハンドラを通らない低水準の直接呼出しは計数対象外である。製品の計測状態の有無を計測ハーネスから要求しない。

### コンパイル候補の待ち列処理
<!-- traceability: {JIT_ReverseCompilationOrder} {GOTCHA-JITR-01} {TrackableBlockMask} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITR-80 | idle hookで候補待ち列の全件を処理する | 固定キューに複数のコンパイル可能な候補がある | 協調境界でidle hookを呼ぶ | 待ち列の全候補をLIFO順にコンパイルし、待ち列を空にする | `jit_runtime.md`「コンパイル時期と待ち列処理」 |
| TEST-JITR-81 | キュー満杯時に待ち列を同期処理する | 固定キューが容量に達し、その後さらに候補が1件到着する | 満杯契機の候補処理を実行し、続けて idle hook を実行する | 満杯時の待ち列の候補（容量分）は失敗・スキップを含めて同期処理され、待ち列を空にする。以後の候補は待ち列に残り、次の idle hook で処理する | `jit_runtime.md`「コンパイル時期と待ち列処理」 |

## 3. テスト検証実績と網羅状況

以下は検証範囲であり、各群の実行実績は観測できた経路に限る。たとえば [`jit_wasm32.test.ts`](experiments/tssim/tests/jit_wasm32.test.ts) は TS で容量超過時のバンク交代と Runtime API への委譲を扱う。ネイティブコードの配置や実行回数には別の証拠が必要となる。

- **候補の発生**　`TEST-JITR-01..TEST-JITR-07`、`TEST-JITR-71` はカード更新と重複排除、`TEST-HOTSPOT-01..TEST-HOTSPOT-08` は区間ごとの履歴とその寿命を追う。`TEST-JITR-10`、`TEST-JITR-12..TEST-JITR-19`、`TEST-JITR-72`、`TEST-JITR-80..TEST-JITR-81`、`TEST-JITR-112` は候補順・満杯時の処理・失敗後の状態・減衰を照合する。
- **常駐と退役**　`TEST-JITR-08..TEST-JITR-09`、`TEST-JITR-09b`、`TEST-JITR-27..TEST-JITR-29`、`TEST-JITR-62`、`TEST-JITR-84..TEST-JITR-88` は交代前後の検索先と参照の有効性を調べる。`TEST-JITR-30..TEST-JITR-38` は後続への接続と解除、`TEST-JITR-119..TEST-JITR-123`、`TEST-JITR-125..TEST-JITR-126` は追跡対象と JIT 停止時の残存状態を確認する。
- **実行の引渡し**　`TEST-JITR-45..TEST-JITR-61`、`TEST-JITR-68`、`TEST-JITR-74..TEST-JITR-75`、`TEST-JITR-90..TEST-JITR-92` は呼出し・分岐・復帰・trap 前後の値と次の実行位置を照合する。`TEST-JITR-63..TEST-JITR-67`、`TEST-JITR-70` は yield と診断構成を変えたときの差分を追う。
- **生成と選択**　`TEST-JITR-93..TEST-JITR-95`、`TEST-JITR-99..TEST-JITR-101`、`TEST-JITR-116..TEST-JITR-118` は判定点と実際の実行区間を突き合わせる。`TEST-JITR-96..TEST-JITR-98`、`TEST-JITR-102..TEST-JITR-107` では命令の受理とスタックの入出力を確認する。
- **計測**　`TEST-JITR-78..TEST-JITR-79`、`TEST-JITR-127..TEST-JITR-133`、`TEST-JITR-135..TEST-JITR-138` は退役・連結・委譲・後方分岐の前後で実行回数や再開位置を照合し、二重実行を検出する。

## 4. 未検証・スコープ外

`br_table`、関数境界、対象外分岐などの一般制御経路は各Interpreter復帰契約に従う。後方・自己chainの循環集計、しきい値yieldと退役時unlinkはTEST-JITR-63, TEST-JITR-67で検証する。TEST-JITR-44, TEST-JITR-73などのInterpreter復帰試験は、未実行命令をhandlerへ渡す経路の証拠に限定する。

- TEST-JITR-44は対象traceの実行と最終結果を確認する。独立した終了blockの試験ではNative trace実行1回とC++ return handler呼出し1回を診断値で確認する。最初のRuntime境界で論理PCの`-1`、Native contextの`0xffffffff`、共有stackの戻り値60、未完了のcall frameを直接観測する。次のRuntime境界でframe除去と関数完了を確認し、traceとhandlerの件数が増えないことを検査する。

- ARMv8-Mでは共有スタックを値の正本とする。ABI引数の物理配置と命令内スクラッチレジスタの割当はTBD。
- W^X不変条件、3面キャッシュ代謝、2-bit FSMの形式証明（`experiments/lean4/` 対象範囲）およびハードウェア保護実機確認。
- ARMv8-Mの物理メモリ保護機構、JIT配置、命令同期、実機レイテンシ（すべてTBD）。
