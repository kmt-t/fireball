# printk 診断出力契約 {VERIFY_LLM}

<!-- evidence:
     contract-only: true
     implementation: experiments/tssim/src/tier1_core/printk.ts
     test: docs/qa/tier2_runtime/runtime_logging_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {META_3TierSeparation} {BufferedLogging} -->

`printk`は、起動初期や障害時にも診断情報を同期出力するTier 1契約である。
COOS、IPC、Runtimeロガー、アイドルフック、動的メモリへ依存せず、物理出力先への同期書込みを提供する。
COOSとIPCの診断イベントは、利用側のログリングを通さず`write_event`から直接出力する。
利用側がログをバッファリングする場合も、物理出力には同じ契約を使う。

## 2. アーキテクチャ分類
<!-- traceability: {META_ContractImplSplit} -->

| 項目 | 内容 |
| :--- | :--- |
| Tier | Tier 1 Core |
| 役割 | 起動・障害診断に使う同期出力契約 |
| 依存先 | 構成時に注入する同期バイト出力と不変辞書。出力先と辞書は所有側が呼出し期間中保持する |
| 被依存側 | 診断出力または辞書レコード出力を必要とする利用側 |
| 正本 | 本書の同期出力・復号契約。実装と直接検証はevidenceのファイルへ結び付ける |

物理出力先の接続は、Tier 3 Platformのドライバが実装する。
利用側のスケジューリング、ログリング、計測状態の解釈を本契約へ持ち込まない。

## 3. 静的モデル

### 3.1 データ構造

printkイベントとTier 2ロガーからprintkへ渡す入力には、同じ辞書ID依存の可変長レコードを使う。物理出力は復号済みテキストとする。

| オフセット | フィールド | 符号化 |
| :--- | :--- | :--- |
| `0` | `level` | `u8`（`0=DEBUG`, `1=INFO`, `2=WARN`, `3=ERROR`, `4=FATAL`） |
| `1..3` | `event_id` | `u24` little-endian |
| `4 + 4i .. 7 + 4i` | `arg[i]`（`0 ≤ i < FB_CONF_LOG_MAX_ARGUMENTS`） | `u32` little-endian |

レコード長は `4 + 4n` バイトとし、書式の数値指定子数 $n$（`0`〜`FB_CONF_LOG_MAX_ARGUMENTS`）をビルド時に確定する。最大長は `FB_CONF_LOG_MAX_RECORD_SIZE` とする。表の引数フィールドは先頭 $n$ 個だけを転送する。引数数とレコード長のフィールドは送信しない。送受信側は同じIDと引数数の対応を共有する。Tier 1の送信側はTier 1辞書から生成した不変の引数数表を参照し、実行時に書式を走査しない。復号と拒否の契約は本書の動的モデルで定義する。

辞書の書式は、最大 `FB_CONF_LOG_MAX_ARGUMENTS` 個の`u32`引数を参照する `printf` の数値部分集合に限る。
変換指定子は`d`、`i`、`o`、`u`、`x`、`X`とする。
フラグ`-+0 #`、数値で指定した幅、数字を伴う小数点精度を許可する。
`%%`は引数を消費しない。
`%s`、`%p`、`%c`、動的幅・精度、長さ修飾子、末尾の単独`%`、数字のない小数点精度、および `FB_CONF_LOG_MAX_ARGUMENTS` 個を超える指定子は構成時に拒否する。

レコード内に文字列ポインタを含めない。printkは書込み時に静的辞書で復号し、`[LEVEL] message`に改行を付けたUTF-8テキストを物理出力先へ同期出力する。辞書は構成時に共有し、Tier 1からTier 2の実装へ依存しない。

### 3.2 内部ブロック図

```mermaid
graph TD
    Caller[診断出力の呼出し側] --> Encoder[辞書レコードの符号化]
    Caller --> Base64[Base64の符号化]
    Encoder --> Buffer[FB_CONF_LOG_MAX_RECORD_SIZE の固定作業領域]
    Base64 --> Buffer
    Buffer -->|辞書レコード| Decoder[注入した復号処理]
    Buffer -->|Base64バイト列| Physical[同期物理バイト出力]
    Dictionary[共有する不変辞書] --> Encoder
    Dictionary --> Decoder
    Decoder --> Physical
```

符号化と復号は同一ビルドの辞書IDと引数数を共有する。辞書と作業領域を複製しない。

### 3.3 主要な構成要素と診断イベント

COOSとIPCは下表の異常系イベントのみを出力する。イベントIDと書式は下表で定義し、Tier 3 Sinkと共有する。

| イベントID | 呼出し元 | レベル | 書式 | 引数 `arg0..arg3` |
| :--- | :--- | :--- | :--- | :--- |
| `0x0101` | COOS | `WARN` | `COOS: handoff limit reached (task=%d, count=%d)` | `task_id`, `handoff_count`, `0`, `0` |
| `0x0102` | COOS | `ERROR` | `COOS: task capacity exceeded (max=%d, attempted=%d)` | `max_tasks`, `attempted_count`, `0`, `0` |
| `0x0103` | COOS | `ERROR` | `COOS: duplicate task id rejected (task=%d)` | `task_id`, `0`, `0`, `0` |
| `0x0104` | COOS | `WARN` | `COOS: irq queue overflow dropped (vector=%d, dropped_total=%d)` | `vector_id`, `dropped_total`, `0`, `0` |
| `0x0105` | COOS | `WARN` | `COOS: long task slice (task=%u, duration_ns=0x%08x%08x)` | `task_id`, `duration_ns` 上位32bit、`duration_ns` 下位32bit、`0` |
| `0x0106` | COOS | `ERROR` | `COOS: unhandled task exception (task=%u)` | `task_id`, `0`, `0`, `0` |
| `0x0201` | IPC | `WARN` | `IPC: rbac denied (sender_role=%d, target_role=%d)` | `sender_role`, `target_role`, `0`, `0` |
| `0x0202` | IPC | `WARN` | `IPC: unknown uri routing failed (uri_handle=%d)` | `uri_handle`, `0`, `0`, `0` |
| `0x0203` | IPC | `ERROR` | `IPC: message too large (kv_count=%d, max=%d)` | `kv_count`, `max_kv_pairs`, `0`, `0` |
| `0x0204` | IPC | `ERROR` | `IPC: invalid ownership state (current_state=%d, op=%d)` | `ownership_state`, `operation`, `0`, `0` |
| `0x0401` | Logging / printk | `ERROR` | `LOG: invalid log (id=0x%06x, level=%d)` | `dict_id`, `level`, `0`, `0` |

## 4. 動的モデル

### 4.1 レコード復号と拒否

完全な1レコードを受け取り、辞書IDに対応する引数数から入力長を確認する。
レベル名と展開済みメッセージへ改行を付け、UTF-8テキストを同期出力する。
成功時は消費した入力レコードのバイト数を返す。出力先が受理しない場合は0を返す。
部分書込みは未完了として0を返す。呼出元は戻り値から欠落を判定する。出力バスは到達と正しさを保証しない。停止と再送は行わない。

辞書IDは`0..0xFFFFFF`、各引数は`u32`の範囲に限る。
未知IDまたは不正レベルを検出した場合はシステムを停止させず、`0x0401`（`LOG: invalid log (id=0x%06x, level=%d)`）を診断出力して処理を継続する。
ヘッダ欠損・引数部欠損はレコード境界を決定できないため、その位置以降の復号を継続せず`0x0401`を出力して当該レコードを破棄する（未知IDから次の境界を推測して復号を継続しない）。
異なる引数数の辞書は対象外である。

### 4.2 バイナリのBase64出力

バイナリ送信は`write_base64(data)`で明示する。辞書レコードとして解釈せず、標準Base64の`A..Z`、`a..z`、`0..9`、`+`、`/`を使って符号化する。末尾の不足バイトには`=`を付ける。符号化文字列の末尾にLFを1個付け、途中で改行しない。空データの出力はLFだけとする。

入力長を$n$バイトとすると、物理出力長は$4 \lceil n / 3 \rceil + 1$バイトとなる。入力は1次元の符号なしバイト列の借用ビューとする。入力は同期書込み中だけ借用し、辞書やリングバッファへ保存しない。作業領域は入力長によらず固定容量とし、`FB_CONF_LOG_MAX_RECORD_SIZE` の領域を再利用する。3入力バイトから4出力文字を生成し、領域が満杯になるか入力が終わった時点で同期書込みする。パディングは最終グループだけに付ける。

戻り値は本文と末尾LFに実際に書き込めた物理バイト数である。出力拒否や部分書込みの場合も、書込み済み接頭部の長さを返す。停止、ロールバック、再送は行わない。空入力はLFが書けた場合に1を返す。

```mermaid
flowchart TD
    Start(["入力を借用する"]) --> More{"入力が残るか"}
    More -->|はい| Encode["最大3バイトを4文字へ符号化する"]
    Encode --> Flush{"作業領域が満杯または入力終端か"}
    Flush -->|はい| Write["チャンクを同期出力し書込バイト数を加算する"]
    Write --> Full{"完全書込みか"}
    Full -->|はい| More
    Full -->|いいえ| Partial(["書込み済み接頭部のバイト数を返す"])
    Flush -->|いいえ| More
    More -->|いいえ| LF["LFを同期出力し書込バイト数を加算する"]
    LF --> Done(["書込み済み物理バイト数を返す"])
```

### 4.3 状態と内部シーケンス

本契約はログ待ち状態やスケジューラ状態を持たないため、独立した状態機械は対象外である。
各呼出しは借用入力を同期処理し、完了するまでに入力参照を解放する。

```mermaid
sequenceDiagram
    autonumber
    participant Caller as 呼出し側
    participant Output as 同期出力契約
    participant Decoder as 注入した復号処理
    participant Device as 物理出力先
    Caller->>Output: 完全な辞書レコードを渡す
    Output->>Decoder: 辞書と入力境界を検査する
    Decoder-->>Output: 改行付きUTF-8テキスト
    Output->>Device: 同期書込み
    Device-->>Output: 書込バイト数
    Output-->>Caller: 入力レコード長または出力拒否
```

## 5. インターフェース定義

### 5.1 公開API

| 操作 | 契約 |
| :--- | :--- |
| `write(data)` | 完全な1レコードを復号して物理出力へ書き込む。完全出力時は消費した**入力レコード長**、部分書込み・出力拒否時は `0` を返す（参照実装 `printk.ts` の注入先 `PrintkByteSink::writeBytes` は物理出力バイト数を返し、`write` 側が完全一致で入力長へ変換する）。辞書レコードの利用側はこの操作を使う。 |
| `write_base64(data)` | 任意のバイナリをBase64と末尾LFに変換して同期出力する。戻り値は実際に出力した**物理バイト数**（Tier 3 Platform 実装の `PrintkSink.write_base64` に相当）。 |
| `write_raw(data)` | ゲスト標準エラーの生バイトを同じ物理出力先へ書き込む。辞書復号や改行追加を行わず、出力した物理バイト数を返す。 |
| `write_event(level, event, arg0..arg3)` | Tier 1診断イベントを辞書IDに対応する長さで同期出力する。リングバッファやSchedulerを介さない。 |

`write_event` は診断出力の失敗を処理継続条件にしない。出力先が利用できない場合も、元の状態遷移・拒否結果・契約アサーションを維持する。

イベントのレコード作成とBase64符号化を行い、同期バイト出力する。任意の計測構成は同じバイト出力へ`label=value`形式の64ビット数値を出力できる。計測状態の整形は計測を所有する側で行い、printkは利用側固有の状態を解釈しない。

### 5.2 URI・IPC・WITインターフェース

URI、IPC、ゲスト公開WITは対象外である。同期バイト出力を構成時に注入する。

## 6. 制約達成の方策

### 6.1 性能制約と方策

スケジューラ、HAL、IPCを呼ばず、固定容量の同期処理で出力する。
実時間は物理出力先の書込み時間に依存する。サイクル数や応答期限は保証しない。

### 6.2 メモリ制約と方策

作業領域は `FB_CONF_LOG_MAX_RECORD_SIZE` バイトの固定容量とし、診断イベントとBase64で共用する。
入力と辞書は呼出し期間だけ借用し、動的割当と入力長に比例する作業領域を持たない。

### 6.3 安全性・決定性制約と方策

復号前に辞書IDと入力境界を検査し、出力失敗後に自動再送しない。
診断出力の失敗で元の拒否結果や契約アサーションを変更しない。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件

| 検証対象 | Lean 4 範囲（定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **ヘッダ符号化・辞書境界・出力分離** | [Printk.lean](experiments/lean4/Fireball/Tier1/Core/Printk.lean) の `header_roundtrip`、`dictionary_sized_record_boundary`、`slot_contains_record`、`printk_decodes_before_physical_output`、`consumed`。`id < 2^24 ∧ level < 5` の往復、未知 ID や不足長での境界推測禁止、スロット上限内収容、完全出力時のみ入力長返却（それ以外は `0`）を証明 | UTF-8 整形出力、`0x0401` 診断出力、`PrintkByteSink::writeBytes` の部分書込み拒否を `TEST-LOG-14`、`TEST-LOG-17`、`TEST-LOG-18` で確認 |
| **Base64 符号化と固定作業領域** | 定数領域の静的境界と非依存性（Base64 チャンク変換・`=` パディング・末尾 LF 自体は抽象モデル対象外） | 既知入力の Base64 出力、`FB_CONF_LOG_MAX_RECORD_SIZE` 再利用、部分書込み接頭長返却を `TEST-LOG-17`、`TEST-LOG-18` で確認 |

### 7.2 検証モデルと反証可能性

[Printk.lean](experiments/lean4/Fireball/Tier1/Core/Printk.lean) が構造境界と完全書込み返却規則を証明し、実際のバイト符号化、`printf` 数値部分集合のフォーマット、物理出力先の境界状態は [runtime_logging_test_spec.md](docs/qa/tier2_runtime/runtime_logging_test_spec.md) および参照実装 [printk.ts](experiments/tssim/src/tier1_core/printk.ts) に対するテストで確認する。

### 7.3 テスト仕様書との連携

[`runtime_logging_test_spec.md`](docs/qa/tier2_runtime/runtime_logging_test_spec.md) の `TEST-LOG-14`, `TEST-LOG-17`, `TEST-LOG-18` へ結び付ける。
出力とイベント辞書の検証は[`runtime_logging_test_spec.md`](docs/qa/tier2_runtime/runtime_logging_test_spec.md)に従う。
この共有テスト仕様へのリンクは検証証拠であり、Tier 2ロガーへ動作契約を委譲するものではない。

### 7.4 既知の制限・対象外

ARMv8-Mの物理出力デバイス、実機レイテンシ、マルチコア同時呼出しは未検証である。
利用側のログ保持・アイドルフラッシュ・欠落方針は本契約の対象外である。

## 8. 設計判断と参考実装

同期出力をスケジューラから独立させ、起動初期と障害時にも同じ契約を使う。
参照実装はTSのシンク実装とC++同期バイト出力契約を用い、辞書と復号処理を構成時に共有して出力経路ごとに複製しない。
