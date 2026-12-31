# システムロギング テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)
参照実装は [logging.ts](experiments/tssim/src/tier2_runtime/logging.ts) と [printk_console.ts](experiments/tssim/src/tier3_platform/printk_console.ts) にある。

**適用範囲外の明記**: `runtime_logging.md` はビルド時に辞書登録された固定フォーマットの内部ログを対象とする。ゲストの `wasi:cli/stdout` は別経路（`interface_wit.md` の `console-output`、`fireball://hal/stdout/0`）で扱う。TEST-LOG-14は、独立したTier 1 printkイベントが同じ可変長レコード形式を共有する境界検査である。

## 2. テストケース一覧
<!-- traceability: {BufferedLogging} {WasmCodeSectionPC} {DictionaryIndexedLogging} {GOTCHA-LOG-04} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOG-01 | 最大`FB_CONF_LOG_MAX_ARGUMENTS`引数レコードの符号化 | 辞書オフセットと`FB_CONF_LOG_MAX_ARGUMENTS`個のu32引数を指定 | `log_event`→`flush`後のバイト列を検査 | level:u8、辞書ID:u24 LE、`FB_CONF_LOG_MAX_ARGUMENTS`個の引数:u32 LEの順に`FB_CONF_LOG_MAX_RECORD_SIZE`バイトが出力され、ログ呼び出し中に文字列展開しない | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（辞書構造） |
| TEST-LOG-02 | ホスト側辞書展開と未登録ID | 既知のoffsetを含む可変長レコードと未知IDのヘッダを用意 | ホストデコーダーで展開 | 既知IDは辞書書式で展開し、未知IDは停止せず`0x0401`（`LOG: invalid log (id=0x%06x, level=%d)`）を出力して境界を推測せず継続を打ち切る | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（辞書構造）、[`printk.md`](docs/components/tier1_core/printk.md) |
| TEST-LOG-03 | 辞書書式の静的検証 | 辞書ビルダーへ数値指定子と不正な書式を渡す | 辞書生成を実行 | 最大`FB_CONF_LOG_MAX_ARGUMENTS`個の数値指定子だけ受理し、`%s`/`%08s`/`%*d`/位置指定子/`%f`を生成時に拒否する | {DictionaryIndexedLogging} |
| TEST-LOG-04 | 固定長リングバッファ・オーバーライト | バッファ容量4に連番0〜3を投入 | 4、5を追加してflushし、その後6を投入する | 0、1が除外され、2、3、4、5が順序どおり出力される。追加2件は`OVERWRITTEN`、上書き累計は2となる。flush後の6は`SUCCESS`となり、累計は増えない | `{BufferedLogging}` |
| TEST-LOG-05 | ログレベルフィルタリング | `min_level=WARN`に設定 | DEBUG/INFOレベルでlog_event | `LogResult.FILTERED`を返し、リングバッファに積まれない | Logger.log_event |
| TEST-LOG-06 | idle_hookでのフラッシュ | ログを複数件queueした状態 | `coos.runUntilIdle()`で実idle hookを発火する | 全レコードがSinkへ順序どおり出力され、バッファが空になる。単体の直接flushとscheduler結線の検査を分ける | `{GLOBAL_IdleDetection}` |
| TEST-LOG-07 | flush中の割り込み | 連番0〜3を投入し、2件単位のバッチ境界で割り込みを通知する | flush後に出力と残存先頭を検査し、再度flushする | 通知は先頭2件の送信後に1回行われる。最初の出力は0、1となり、2、3が残る。再開後の出力は2、3となり、バッファが空になる | `{InterruptibleFlush}` |
| TEST-LOG-08 | ログ投入時の事前割当て | ロガー生成後のエントリ配列を保持 | 複数回log_eventとflushを実行 | 既存の固定長レコードを再利用し、レコードオブジェクト・引数タプル・整形済み文字列をログ投入ごとに生成しない | `{META_ZeroOverhead}` |
| TEST-LOG-09 | ダングリングポインタ（実行時文字列）の禁止 | 実行時に構築した任意長文字列をdict_offset経由で渡そうとする | ログAPIの引数型を確認 | 内部ログAPIは固定オフセットと`FB_CONF_LOG_MAX_ARGUMENTS`個以下のu32引数のみを受け付け、任意長文字列やポインタ相当の値を渡せない | [runtime_logging.test.ts](experiments/tssim/tests/runtime_logging.test.ts) |
| TEST-LOG-10 | Runtimeイベントから内部ログへの通知 | ロガーとRuntime Event Loggerが注入済み | 関数イベントを通知し、ログをflushして固定レコードを復号する | 内部Observerが辞書オフセットと関数IDをキューイングし、イベント名がホスト側で復号される | `runtime_logging.md` |
| TEST-LOG-11 | ログ辞書ストレージ所有権分離 | 外部で固定辞書ストレージを定義 | ログ辞書初期化 | ログ辞書および非所有ビューは外部ストレージを参照し、実行中の辞書追加を提供しない | [runtime_logging.test.ts](experiments/tssim/tests/runtime_logging.test.ts) |
| TEST-LOG-12 | インタープリタ実行時トラップの診断ログ出力 | 参照実装とNativeの双方で関数index=1の`local.get 0; local.get 1; i32.div_s; end`にロガーを結線する | 直接呼出しと別callerからの呼出しで第2引数を0とし、trap後にflushする | Code section payloadは関数数、unused関数のbody、対象bodyのsizeとlocals宣言を含むため、`i32.div_s`のPCはpayload先頭相対`0x0000000A`となる。ERROR、イベントID=`0x030F`、PC=`0x0000000A`、PC引数1個の8バイトが出力される。ホスト展開も同じPCを示す | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（インタープリタ診断ログイベント仕様）、`GOTCHA-LOG-04`、`{WasmCodeSectionPC}` |
| TEST-LOG-13 | トラップ診断表と固定辞書の同期 | 設計書 §4.2.1 と TS の標準辞書を用意する | 0x0301〜0x0312 の全行を読み、重複と欠落を調べる | 17 件の診断 ID と書式が表に一致し、予約枠 0x030A に辞書項目がない | [runtime_logging.md](docs/components/tier2_runtime/runtime_logging.md) §4.2.1、`GOTCHA-LOG-04` |
| TEST-LOG-14 | Tier 1 printkイベントとのレコード互換性 | COOS/IPCの異常条件と共有printk Sinkを用意する | 各操作の拒否結果とSinkへ同期出力された全レコードを照合する | COOS/IPCはTier 2 Loggerを呼ばず、同じ可変長レコードをprintkの書込み時に復号して同期出力する。全10イベントの改行付きテキストと未使用引数の省略を照合する | [`printk.md`](docs/components/tier1_core/printk.md) |
| TEST-LOG-15 | 辞書IDによる転送長と境界の復元 | 引数0〜`FB_CONF_LOG_MAX_ARGUMENTS`個の辞書を送受信側で同一内容から生成する | 異なる長さを連続送信し、独立した期待バイト列と全展開結果を照合する | 各長さは`4 + 4n`バイトとなり、最大長は`FB_CONF_LOG_MAX_RECORD_SIZE`となる。未使用スロットの非0値は送信されず、使用引数の0値は省略されない。`%%`は引数数に含めない。送信経路で書式を走査しない | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（辞書構造） |
| TEST-LOG-16 | 不正ログ入力の診断出力と継続 | 未登録ID、不正レベル、欠損レコードを用意する | 送信側の状態と受信側の動作を検査する | 送信側は未登録ID・不正レベルをリングへ投入せず、停止せずに`0x0401`（`LOG: invalid log (id=0x%06x, level=%d)`）を同期出力して継続する。受信側も未知ID・不正レベル・ヘッダ欠損・引数欠損で停止せず`0x0401`を出力し、欠損・未知IDでは境界推測による後続復号を行わない | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（辞書構造）、[`printk.md`](docs/components/tier1_core/printk.md) |
| TEST-LOG-17 | printk書込み時の復号 | 同一辞書をロガーとprintkへ注入する | ログ投入後にflushし、物理Sinkの出力とリング状態を照合する。不正レコードと出力拒否も検査する | 投入時は展開せず、書込み時に改行付きUTF-8テキストを出力する。完全出力時の戻り値は入力レコード長となる。0〜`FB_CONF_LOG_MAX_ARGUMENTS`引数、全レベル、`%%`、日本語を照合する。不正入力は停止せず`0x0401`を出力して当該レコードを破棄し、出力拒否と部分書込みでは停止せず、エントリを取り出して累積欠落数を増やす | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md)（辞書構造）、[`printk.md`](docs/components/tier1_core/printk.md) |
| TEST-LOG-18 | printkのBase64バイナリ送信 | 共有printk Sinkと任意のバイナリを用意する | `write_base64`の物理書込みバイト数、全出力バイト、復元結果、作業領域を照合する。出力拒否と部分書込みも検査する | 標準Base64の文字集合と末尾パディングを使い、末尾LFを1個付ける。空データはLFだけとなる。入力0〜2バイトの端数、15バイトのチャンク境界、全256バイト値を復元できる。途中パディングや改行はなく、固定領域を再利用する。実際の書込みバイト数を返し、出力済みの接頭部を残して再送しない | [`printk.md`](docs/components/tier1_core/printk.md)（バイナリのBase64出力） |

### 実装上の注意点に対応する検証
<!-- traceability: {DictionaryIndexedLogging} {DeterministicRingBuffer} {InterruptibleFlush} {GOTCHA-LOG-04} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `{DictionaryIndexedLogging}` | 実行時文字列ポインタの完全排除（ダングリングポインタ防止） | ログAPI呼び出し | 実行時文字列ポインタの受け渡しを試行 | ログAPIは固定長辞書オフセットと`FB_CONF_LOG_MAX_ARGUMENTS`個以下のu32スカラー引数のみを受け付け、任意長文字列を直接埋め込む手段が存在しない。 | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md), `{DictionaryIndexedLogging}` |
| `{DeterministicRingBuffer}` | リングバッファ満杯時の最古上書き（システム非ブロック不変条件） | リングバッファが満杯 | さらに `log_event` を実行 | エラーやブロックを起こさず、最も古いエントリを上書きして直近のログを保存する。 | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md), `{DeterministicRingBuffer}` {DeterministicRingBuffer} |
| `{InterruptibleFlush}` | バッチ完了後の協調復帰 | flush 実行中 | `batch_size`件以内の同期書込み完了後に`interrupt_pending()`がTrueを返す | 次バッチを開始せず、残りのログを保持してスケジューラへ制御を戻す。書込み途中の中断や実時間応答上限は判定しない | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md), `{InterruptibleFlush}`, {InterruptibleFlush} |
| `GOTCHA-LOG-04` | トラップ発生箇所での診断情報捕捉順序 | インタープリタがトラップを検知 | 呼出しフレーム解体前にCode section payload相対`unified_pc`と診断 ID を確定してロガーへ渡す | 診断ログにモジュール内命令位置が記録される。PC単独はモジュールを特定しない。 | [`runtime_logging.md`](docs/components/tier2_runtime/runtime_logging.md), [`interpreter.md`](docs/components/tier2_runtime/interpreter.md), `GOTCHA-LOG-04` |

## 3. テスト検証実績と網羅状況

[Printk.lean](experiments/lean4/Fireball/Tier1/Core/Printk.lean) と [Logging.lean](experiments/lean4/Fireball/Tier2/Observability/Logging.lean) の構造上の条件を [runtime_logging.md](docs/components/tier2_runtime/runtime_logging.md) §7.2 に示す。[runtime_logging.test.ts](experiments/tssim/tests/runtime_logging.test.ts) で次の結果を直接観測する。

| 対象 | 検査する経路と期待値 |
| :--- | :--- |
| TEST-LOG-01..TEST-LOG-03、TEST-LOG-11 | 外部の辞書と共通の ID 索引を借用し、重複・逆順・範囲外 ID と不正書式を拒否する。独立したバイト列から符号、基数、幅、精度を照合する。 |
| TEST-LOG-04..TEST-LOG-09 | 上書き後の全出力順、閾値、割り込み照会回数、再開と空フラッシュ、レコード領域の再利用を確認する。最大 3 引数で最終スロットまで投入し、5 語の借用元を変更しても記録値が保たれることを確認する。文字列の渡し方は型検査と実行時の両方で拒否する。 |
| TEST-LOG-10、TEST-LOG-12 | プロファイラとトラップの混在順を実際の COOS アイドルで確認する。直接呼出しと別関数経由のゼロ除算で、関数番号 1、PC 10、診断 0x030F の全 8 バイトと復号結果を照合する。 |
| TEST-LOG-13、TEST-LOG-14 | 設計書の表を読み、トラップ 17 件、予約枠 0x030A、プロファイラ 2 件、COOS・IPC 10 件、不正入力の診断 1 件を辞書と照合する。Tier 1 の 10 件は同期出力の長さと全文も確認する。 |
| TEST-LOG-15..TEST-LOG-17 | 0〜4 引数、全レベル、未使用語と値 0、UTF-8、未知 ID、欠損と余剰、書込みの拒否・例外・部分受理を検査する。レコードの欠落は 1 件ずつ計上し、再送しない。 |
| TEST-LOG-18 | 作業領域 16、20、24 バイトで入力長 0〜256 の借用範囲を Node.js の Base64 出力と照合する。16 バイト入力では全ての部分受理位置で出力済みの接頭部と戻り値を調べる。 |

[tier1_core.test.ts](experiments/tssim/tests/tier1_core.test.ts)、[tier1_interface.test.ts](experiments/tssim/tests/tier1_interface.test.ts)、[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) が COOS・IPC の実際の操作を扱う。プロファイラの関数識別と時計は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts)、範囲外アドレスの判定と診断への下位 32 ビットの記録は [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で確認する。

```sh
cd experiments/tssim
npm run typecheck
node --test tests/runtime_logging.test.ts tests/tier1_core.test.ts tests/tier1_interface.test.ts tests/handoffs.test.ts tests/config_observability_virq.test.ts tests/tier2_runtime.test.ts
```

## 4. 未検証・スコープ外

- TEST-LOG-08 はリングと送信用ビューの再利用を検査する。JS エンジン内部の全割当ての不在や本番実装の資源量は未検証である。
- TEST-LOG-12 のネイティブ実装と、TEST-LOG-13 の全原因を個別に発生させる実行試験は未検証である。
- `wasi:cli/stdout` は [interface_wit_test_spec.md](docs/qa/tier3_platform/interface_wit_test_spec.md)、`wasi:cli/stderr` は [printk.md](docs/components/tier1_core/printk.md) の生バイト経路で扱う。物理デバイスの動作と実時間の応答上限は対象外とする。
