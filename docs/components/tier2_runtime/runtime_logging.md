# ロギング コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/logging.ts
     test: docs/qa/tier2_runtime/runtime_logging_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {BufferedLogging} {GLOBAL_IdleDetection} -->
ロギングコンポーネントは、Tier 2 RuntimeとTier 3プラグインの状態を固定辞書オフセットとスカラー引数で記録し、固定長リングバッファへ格納する。COOSの **Idle Hook** は低負荷時にバッファをTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の出力契約へ転送する。Tier 1のCOOSとIPCは本ロガーを利用せず、OS診断を同じprintk契約へ直接出力する。ゲスト標準出力は本コンポーネントの対象外である。記録と復号の参照実装は [logging.ts](experiments/tssim/src/tier2_runtime/logging.ts)、同期出力は [printk_console.ts](experiments/tssim/src/tier3_platform/printk_console.ts) にある。

**適用範囲外**: 本コンポーネントが扱うのはビルド時に辞書登録された固定フォーマットの内部状態ログのみである。ゲストの `wasi:cli/stdout`（`print`）はHALコンソール経路（`fireball://hal/stdout/0`）、`wasi:cli/stderr`（`eprint` / `fd=2`）はTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` による生バイト同期出力経路で扱い、いずれも本辞書ロガーを経由しない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。ロギングはネイティブ常駐タスクとして COOS 上で動作するサブシステムである。COOS のタスクスケジューリング（Tier 1）に依存するため、COOS 自身と同じ Tier には置かない。

## 3. 静的モデル

### 3.1 データ構造
- **`Logger`**: ログの収集、バッファリング、および物理出力への転送を一括して管理する主要クラス。
- **`logging_config`**: バッファサイズやデフォルトログレベルなどの不変な構成情報。
- **`log_entry`**: リングバッファに格納される単一のログデータ構造（辞書オフセット + 引数）。

### 3.2 内部ブロック図
```mermaid
flowchart TD
    subgraph Logging_Layer
        Engine[Logger Engine]
        RB[Internal Ring Buffer]
    end

    subgraph Dependency
        Printk[printk output contract]
    end

    Engine -- writes records --> Printk
    Engine -- manages --> RB
```

### 3.3 主要なクラス・構造体・配列・定数

#### ロガー（Logger）クラス
依存関係（Tier 1 printk出力契約）とバッファ状態をカプセル化する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 出力トランスポート | `printk` の物理出力Sinkへの参照 | 構造体への参照 | `printk` (非所有) |
| 循環バッファ | ログデータを一時的に保持する領域 | リングバッファ | 固定長配列 |
| 書き込み/読み出し索引 | バッファの現在の状態を示すポインタ | アトミック値 | 32bit |
| 出力閾値 | 現在出力対象としている最小のログレベル | 8bit整数 | `log_level` |

#### ログ構成（logging_config）
<!-- traceability: {META_ConfigurableSystem} -->
ロギングシステムの動作パラメータを定義する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| バッファ総容量 | 循環バッファの大きさを定義する | バイト数 | 2のべき乗 |
#### ログ辞書（LogDictionary）
<!-- traceability: {META_FlatMapIndexed} -->
ROM上に固定配置されたフォーマット文字列配列の非所有アクセスを担う。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 辞書ストレージ参照 | ROM上のソート済み固定長エントリ配列（`flat_map_storage`）への参照（所有権分離） | 非所有参照 | `flat_map_storage` |
| ペイロードビュー | $O(\log N)$ 二分探索を行う非所有スパン | 非所有ビュー | `fireball::flat_map_view` |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {BufferedLogging} {WasmCodeSectionPC} -->
- **辞書参照ロギング (`{DictionaryIndexedLogging}`)**: {DictionaryIndexedLogging} <!-- definition: {DictionaryIndexedLogging} -->
  呼出し側はメッセージ文字列ではなく、辞書内のオフセットと引数のみを`log_event`へ渡す。
  **設計理由と不変条件**: ログ API は任意長文字列ポインタ（`%s`、`%p` 等）を直接受け付けない。実行時に構築した文字列ポインタをログエントリに格納すると、ログ出力元タスクの終了後にロガーが無効なメモリを参照するおそれがある。Use-After-Free を防ぐため、ログメッセージは静的辞書オフセットとスカラー引数（u32）に限定する。これによりメモリ安全性を保証する。
- **遅延出力と割り込み応答性 (`{InterruptibleFlush}`)**: {InterruptibleFlush}
  `log_event`はリングバッファへの格納のみを行い、実際の出力はCOOSアイドルフックからTier 1 `printk` のバイト出力へ行う。ロガーはHALやIPCの稼働を必要としない。具体的な物理出力先（UARTやITMなど）はTier 3 Platformで指定する。
  **設計理由と不変条件**: ログフラッシュは各エントリを辞書の引数数に従って符号化し、Tier 1 `printk`の同期バイト出力へ渡す。`batch_size`件までの出力後に`interrupt_pending()`を確認する。RuntimeロガーはDMA開始や完了割り込みを管理しない。
  割り込みを検出した場合は次のバッチを開始しない。残りのエントリをバッファに残し、スケジューラへ制御を戻す。割り込み確認までの件数は1バッチ以内である。実時間は物理出力先の同期書込み時間に依存し、応答時間の上限は保証しない。
- **バッファフル・ポリシー (`{DeterministicRingBuffer}`)**: **FINALIZED: Overwrite** {DeterministicRingBuffer}。 <!-- definition: {DeterministicRingBuffer} --> {DeterministicRingBuffer}
  リングバッファが満杯の場合、古いログを破棄して新しいログを書き込む。システムの稼働継続を優先する。
  **設計理由と不変条件**: ログバッファ満杯時に呼び出し元をブロックしたり、動的に再確保したりしてはならない。高負荷時や異常フォールト時に、ログ処理がシステム全体のデッドロックやメモリ枯渇を招くためである。満杯時は最も古いエントリを非ブロッキングで上書きし、ドロップカウンタを増やす。直近の診断情報を残し、システムの稼働を継続する。
- **トラップ発生箇所での診断情報捕捉 (`GOTCHA-LOG-04`)**: {GOTCHA-LOG-04} <!-- definition: {GOTCHA-LOG-04} -->
  インタープリタは、トラップによって呼出しフレームを解体する直前に `unified_pc` と発生条件に対応する診断 ID を確定し、ロガーへ引き渡す。
  **設計理由と不変条件**: フレーム解体後は現在のモジュールと命令PCを復元できない。解体前にPCを捕捉しなければ、診断ログに発生位置を記録できない。診断 ID と書式は §4.2.1 の表と照合する。

### 4.2 辞書構造
<!-- traceability: {BufferedLogging} -->
辞書はROM上に固定配置され、ホスト側ツールが `dict_offset + args` から可読テキストに展開する。

| 項目 | 値 |
| :--- | :--- |
| 配置場所 | ROM (実行時不変) |
| エントリフォーマット | `{ id: u32, format: null-terminated UTF-8 }` (AoS) |
| 最大エントリ数 | `FB_CONF_LOG_DICT_MAX_ENTRIES` (コンパイル時固定) |
| 所有権モデル | ストレージ所有権分離。ROM上のソート済みAoS固定長配列（`flat_map_storage`）に実体を配置し、`LogDictionary` および `Logger` は非所有スパン（`flat_map_view`）を介して二分探索を行う。ロガー本体が辞書配列を複製・所有することはない |
| フォーマット文字列 | Tier 1 [`printk.md`](docs/components/tier1_core/printk.md)の数値書式契約に従い、構成時に検査する。最大 `FB_CONF_LOG_MAX_ARGUMENTS` 個の `u32` 引数を参照する |
| 引数数メタデータ | 数値指定子数 $n$（$0 \le n \le FB_CONF_LOG_MAX_ARGUMENTS$）をビルド時に確定する。`%%`は引数を消費しない。ソート済み辞書の各エントリに対応する不変の1バイト表を生成し、送受信側で同じIDと引数数の対応を共有する。ID索引と文字列は複製しない |
| 引数スライス規則 | `FB_CONF_LOG_MAX_ARGUMENTS` 個の固定容量スロットの先頭 $n$ 個のみを転送・展開する。未使用スロットの値は転送しない |
| 登録時期 | ビルド時 (実行時の追加は不可) |

デバイス上のロガーはフォーマット文字列を走査・展開しない。`printk` へ送る1レコードは `4 + 4n` バイトであり、最大長は `FB_CONF_LOG_MAX_RECORD_SIZE` である。先頭に `level:u8` と `dict_offset:u24 little-endian` を格納し、辞書IDに対応する引数数 $n$ 個の `u32 little-endian` を順に続ける。引数数やレコード長のフィールドは送信しない。リングバッファの各スロットと送信作業領域は `FB_CONF_LOG_MAX_ARGUMENTS` 個の引数を収める固定容量を維持する。

ロガーとprintkは同一ビルドの辞書IDと引数数を共有する。構成上 `Logger` クラス自体は `0x0401` の 2 引数を含め `maxArgs ≥ 2` を検査し、標準辞書が使う最大 3 引数（既定上限 `4`）から 1 バイト表で表現できる 255 個までを設定できる。バッファには最大長のレコードが少なくとも 1 件収まることを構成時に検査する。通常のスカラー呼出しでは最大 4 語を渡し、より長い引数列には呼出し中だけ借用する `Uint32Array` を使う。

復号、未知ID・不正レベル・欠損入力の扱い、物理出力、戻り値はTier 1の[`printk.md`](docs/components/tier1_core/printk.md)を正本とする。
送信側で未登録IDまたは不正レベルを検出した場合はシステムを停止させず、リングバッファへ投入せずに `printk` の `0x0401`（`LOG: invalid log (id=0x%06x, level=%d)`）を同期出力して処理を継続する（`emitInvalidLog` は物理出力先の完全書込みに失敗した場合、`flush()` 外でも累積 `dropped` を加算する）。
出力先の受理量によらず、ロガーは試行したエントリを取り出す。符号化長に満たない書込みは1件の欠落として既存の累積`dropped`へ加算する。停止、再送、ロールバックは行わない。
ホスト側ツールも同じ辞書の引数数からレコード境界を決める。未知IDから境界を推測して復号を継続しない。
Tier 1診断イベントの辞書エントリと引数数も、構成時に共有する同一辞書へ含める。

バイナリを同期送信する場合は、[`printk.md`](docs/components/tier1_core/printk.md)の`write_base64`を使う。Base64送信は辞書ログのリングバッファを介さず、固定作業領域で符号化する。形式モデルは途中のグループにパディングが混入しない境界条件を検査し、符号化内容と出力失敗はTEST-LOG-18で直接検査する。

### 4.2.1 インタープリタ診断ログイベント仕様
<!-- traceability: {BufferedLogging} {WasmCodeSectionPC} -->
インタープリタ実行時トラップを診断するイベントを定義する。COOSとIPCのTier 1診断イベントは [`printk.md`](docs/components/tier1_core/printk.md) を正本とし、`Logger.log_event` を呼び出さない。Tier 2ロガーは異常系・境界到達時に限ってイベントを発行する。

| イベントID | 分類 | レベル | フォーマット文字列 | 引数構成 (args[0..3]) | 発生条件 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x0301` | インタープリタ | `ERROR` | `TRAP: local stack capacity exceeded (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | ローカル値領域の固定容量超過（詳細は `interpreter.md` 正本） |
| `0x0302` | インタープリタ | `ERROR` | `TRAP: call frame capacity exceeded (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | 呼出しフレーム記述子領域の固定容量超過 |
| `0x0303` | インタープリタ | `ERROR` | `TRAP: call stack capacity exceeded (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | 呼出しネスト深さ上限（`FB_CONF_MAX_NESTING_DEPTH`、`system_config.md` 正本）超過 |
| `0x0304` | インタープリタ | `ERROR` | `TRAP: operand stack capacity exceeded (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | オペランドスタック領域の固定容量超過 |
| `0x0305` | インタープリタ | `ERROR` | `TRAP: import has no bound host handler (pc=0x%08X, func=%d)` | `unified_pc`, `callee_func_index`, 0, 0 | インポート関数呼出し先にホストハンドラが未結合 |
| `0x0306` | インタープリタ | `ERROR` | `TRAP: table index out of bounds (pc=0x%08X, slot=%d)` | `unified_pc`, `table_slot`, 0, 0 | `call_indirect` のテーブル索引が範囲外 |
| `0x0307` | インタープリタ | `ERROR` | `TRAP: table slot uninitialized (pc=0x%08X, slot=%d)` | `unified_pc`, `table_slot`, 0, 0 | `call_indirect` が未初期化テーブルスロットを参照 |
| `0x0308` | インタープリタ | `ERROR` | `TRAP: indirect call signature mismatch (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | `call_indirect` が選択した関数と期待する型が不一致 |
| `0x0309` | インタープリタ | `ERROR` | `TRAP: unreachable instruction executed (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | `unreachable` 命令の実行 |
| `0x030A` | — | — | 予約済み | — | 未使用 |
| `0x030B` | インタープリタ | `ERROR` | `TRAP: vMMIO region not configured (pc=0x%08X, addr=0x%08X)` | `unified_pc`, `guest_addr`, 0, 0 | 未登録の vMMIO アドレス領域へのアクセス（詳細は `runtime_vmmio.md` 正本） |
| `0x030C` | インタープリタ | `ERROR` | `TRAP: vMMIO access rejected (pc=0x%08X, status=%d)` | `unified_pc`, `vmmio_status`, 0, 0 | vMMIO ハンドラによるアクセス拒否 |
| `0x030D` | インタープリタ | `ERROR` | `TRAP: linear memory access out of bounds (pc=0x%08X, addr=0x%08X)` | `unified_pc`, `guest_addr`, 0, 0 | リニアメモリ境界外アクセス（`{MemoryBoundaryCheck}`） |
| `0x030E` | インタープリタ | `ERROR` | `TRAP: memory access without a declared memory section (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | メモリセクション未宣言モジュールでのメモリ命令実行 |
| `0x030F` | インタープリタ | `ERROR` | `TRAP: integer divide by zero (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | `div` / `rem` 系命令の除数ゼロ |
| `0x0310` | インタープリタ | `ERROR` | `TRAP: integer division overflow (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | `INT_MIN / -1` 相当の符号付き除算オーバーフロー |
| `0x0311` | インタープリタ | `ERROR` | `TRAP: invalid float-to-integer conversion (pc=0x%08X)` | `unified_pc`, 0, 0, 0 | NaN・範囲外浮動小数点数の整数変換 (`trunc`) |
| `0x0312` | WASM検証 | `ERROR` | `TRAP: invalid WASM binary (pc=0x%08X)` | 入力内位置、未知なら`0xFFFFFFFF`, 0, 0, 0 | 不正バイナリの拒否コードに対応する診断辞書項目 |

`0x03xx` 帯は WASM 検証とインタープリタ実行時の診断に使う。診断 ID、書式、引数と発生条件は上表を正本とする。同じ内部トラップ分類でも発生条件によって診断を区別できる。内部の `trap_code` と診断 ID の数値対応は要求しない。予約枠は辞書へ登録しない。辞書への登録だけでログ送信を追加しない。

`unified_pc` はCode section payload先頭からトラップ命令先頭までの32ビットオフセットである。関数インデックスは符号化しないため、PC値だけではモジュールを特定しない。ログレコードはmodule IDを含まないため、複数モジュールを含む診断では、出力側が別途Runtimeまたはモジュール文脈を保持する必要がある。

Runtimeイベントのtickは符号化時に`tick & 0xFFFF_FFFF`として32ビットへ循環させる。既存の `FB_CONF_LOG_MAX_ARGUMENTS` 引数割り当ては変更しない。復号したtickの差分は`(end - start) & 0xFFFF_FFFF`で求める。差分から経過時間を求める場合、計測区間はカウンタの一周未満とし、対象時計の周波数を用いる。

### 4.2.2 プロファイルログイベント

Tier 3 Guest Profilerは関数入退出を次の固定辞書IDへ変換する。`0x0500`台はプロファイルイベント用に割り当てる。

| イベントID | 分類 | レベル | フォーマット文字列 | 引数構成 |
| :--- | :--- | :--- | :--- | :--- |
| `0x0501` | PROFILE | `DEBUG` | `PROFILE: enter function=%d call=%d tick=%d` | `function_id`（ランタイム内で一意なプロファイル用 ID）, `call_id`, `tick & 0xFFFF_FFFF` |
| `0x0502` | PROFILE | `DEBUG` | `PROFILE: exit function=%d call=%d tick=%d` | `function_id`（ランタイム内で一意なプロファイル用 ID）, `call_id`, `tick & 0xFFFF_FFFF` |

各エントリは3引数、16バイトのレコードである。tickは32ビット循環値とし、差分は`(end - start) & 0xFFFF_FFFF`で求める。経過時間へ換算する場合は対象時計の周波数を用い、計測区間をカウンタの一周未満とする。デバッグバスは到達を保証せず、集計結果には欠落区間が含まれる可能性がある。

### 4.3 COOS Idle Hook 連携 (Flush Protocol)
<!-- traceability: {GLOBAL_IdleDetection} -->
COOSスケジューラの `set_idle_hook` で `logger.flush()` を登録する。

1. COOSスケジューラがREADYタスクがないことを検出
2. `idle_hook()` を呼び出し → `logger.flush()` が実行
3. 各ログを符号化し、Tier 1 `printk`へ同期書込みする。1バッチは`batch_size`件以内とする
4. バッチ完了時に割り込みを確認する。保留中なら残りを保持して制御を返し、保留なしなら次のバッチを処理する

### 4.4 状態遷移図
<!-- traceability: {BufferedLogging} {GLOBAL_IdleDetection} -->
```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Validating: "log_received(dict_id, args)"
    Validating --> Enqueuing: "registered_id / store raw entry; overwrite oldest on full"
    Enqueuing --> Idle: enqueued
    Idle --> Flushing: "buffer_not_empty / idle_hook"
    Flushing --> DrainingBatch: "start_write_batch"
    DrainingBatch --> Flushing: "batch_written / buffer_not_empty and not interrupt_pending"
    DrainingBatch --> Idle: "batch_written and interrupt_pending / defer next batch"
    DrainingBatch --> Idle: "buffer_empty"
```

上記のリング・キュー・フラッシュ動作は Lean 4 の構造証明（§7.1）および参照実装テストで検証する。

### 4.5 内部シーケンス
<!-- traceability: {BufferedLogging} {GLOBAL_IdleDetection} -->
#### ログ出力シーケンス
```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant L as Logging Subsystem
    participant RB as Ring Buffer
    participant P as Tier 1 Printk

    C->>L: log_event(level, dict_id, args)
    L->>L: Validate registered dict_id (no string formatting)
    L->>RB: push(raw_entry) / overwrite if full
    L-->>C: reply(OK)
    Note over L,P: COOS Idle Flush
    loop Up to batch_size entries
        L->>RB: peek()
        L->>P: write(header + used arguments)
        P-->>L: bytes_written
        L->>RB: discard_oldest()
    end
    L->>L: Check interrupt_pending before next batch
```

## 5. インターフェース定義

### 5.1 内部API
ネイティブ内部コンポーネントが利用する型付きAPIを定義する。これは公開IPCサービスではない。

#### ログイベント記録 (`log_event`)

<!-- traceability: {BufferedLogging} {META_ZeroOverhead} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 発生したイベントを、レベルと辞書オフセット形式で記録する。 |
| シグネチャ | `log_event(level: log-level, offset: dictionary-offset, args: scalar-argument-view<FB_CONF_LOG_MAX_ARGUMENTS>) -> log-result` |
| 引数 | `level`: ログレベル重要度<br>`offset`: 辞書オフセット（24bit）<br>`args`: ログパラメータとなる最大 `FB_CONF_LOG_MAX_ARGUMENTS` 個のスカラー引数ビュー |
| 戻り値 | `log-result`（通常は `SUCCESS`、レベル除外時は `FILTERED`、満杯時に上書きした場合は `OVERWRITTEN`。未登録ID・不正レベル時は停止せず `0x0401` を出力して投入を見送り、`FILTERED` 扱いとする） |
| 期待する結果 | 正常：ログ情報がリングバッファにキューイングされる。 |

#### バッファリング出力 (`flush`)

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | リングバッファに蓄積されたログを物理トランスポートへ一括出力する。 |
| シグネチャ | `flush(batch_size: u32, interrupt_pending: optional<callback>) -> u32` |
| 戻り値 | 書込みを試行して取り出したログ件数。完全に書き込めた件数との差は累積欠落数の増分となる。 |
| 補足 | COOSの`set_idle_hook`で登録する。同期書込みを`batch_size`件以内でまとめ、その完了後に割り込みを確認する。保留中なら次バッチを開始せず、残余エントリを保持してスケジューラへ戻る。{InterruptibleFlush} <!-- definition: {InterruptibleFlush} --> |

### 5.2 内部呼出し境界
LoggerはTier 2 RuntimeとTier 3プラグインが利用する診断APIであり、公開IPCサービスではない。Tier 1のSchedulerとIPCルータは`LoggerPort`を参照せず、`printk` の同期診断APIを使う。インタープリタとRuntime Event LoggerなどTier 2以上のコンポーネントは型付き`log_event` APIを呼び出す。ゲストの標準出力はWASI/HALの別経路（`fireball://hal/stdout/0`）を使い、標準エラーはTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` へ直接渡す。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {BufferedLogging} -->
- **目標**: ログ出力による呼び出し側のブロッキングを最小化する。
- **方策**: 内部バッファリングにより`log_event`を短時間で返し、物理出力をアイドルフックへ遅延する。

### 6.2 メモリ制約と方策
<!-- traceability: {MemoryIsolation} {META_ConfigurableSystem} -->
- **目標**: ログ機能によるメモリ圧迫を防止する。
- **方策**: 独立したログ専用バッファプールを使用し、バッファサイズをコンパイル時に固定する。バッファフル時は古いログを安全に破棄し、メモリ肥大化を防止する。

### 6.3 安全性制約と方策
<!-- traceability: {BufferedLogging} {MemoryIsolation} {META_ConfigurableSystem} -->
- **目標**: ログ出力の失敗がシステム全体に波及しないようにする。
- **方策**: ログの蓄積はリングバッファでバッファリングを行い、メモリパーティションによってログ領域のクラッシュを他のコンポーネントから隔離する。また、バッファサイズ等の制限はコンパイル時マクロ定義で設定される。バッファフル時は古いログを破棄し、システムの継続実行を優先する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {BufferedLogging} {InterruptibleFlush} -->

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **リング上書き・バッチ再開・短書込み破棄** | [Logging.lean](experiments/lean4/Fireball/Tier2/Observability/Logging.lean) の `overwrite_oldest`、`short_writes_discard_and_count_loss`、`batch_resume`、`base64_bounded_chunks_without_intermediate_padding`、`stop_after_short`。最古置換、短書込み時の 1 件破棄と欠落計数、バッチ中断残余順、Base64 の 3 B 単位境界を証明（同期書込みの復帰やアイドル状態到達自体は前提とし、対象外） | [runtime_logging_test_spec.md](docs/qa/tier2_runtime/runtime_logging_test_spec.md) の `TEST-LOG-01`〜`18`（非ブロッキング投入・フラッシュ中の割込み中断・実出力文字・部分書込み欠落計数）で確認 |
| **ヘッダ往復・辞書境界・スロット収容** | [Printk.lean](experiments/lean4/Fireball/Tier1/Core/Printk.lean) の `header_roundtrip`、`dictionary_sized_record_boundary`、`slot_contains_record`、`printk_decodes_before_physical_output`。共有辞書と同期書込み受理量のもと、`4 + 4n` 境界・固定長収容・不正入力分離を証明 | `TEST-LOG-03`、`TEST-LOG-15`〜`18` で静的書式検査・Base64 符号化・物理書込み失敗を確認 |

### 7.2 検証モデルと反証可能性
[Printk.lean](experiments/lean4/Fireball/Tier1/Core/Printk.lean) と [Logging.lean](experiments/lean4/Fireball/Tier2/Observability/Logging.lean) は構造上の記録・切捨て・復号分離を検証し（`experiments/model_checking/` 4 領域にはロギング単体モデルを含めない）、文字単位符号化・非ブロッキング投入・アイドルフックの割込み中断は実行テストで検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[runtime_logging_test_spec.md](docs/qa/tier2_runtime/runtime_logging_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
同期書込みが戻ること、スケジューラがアイドルフックを呼ぶこと、およびホスト実機依存の出力バス特性は [runtime_logging_test_spec.md](docs/qa/tier2_runtime/runtime_logging_test_spec.md) とターゲット実機試験で確認する（実時間応答上限は保証しない）。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
