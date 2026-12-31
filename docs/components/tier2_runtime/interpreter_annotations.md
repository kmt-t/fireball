# Interpreter 注釈プール仕様 {VERIFY_LLM}

<!-- evidence:
     contract-only: true
     test: docs/qa/tier2_runtime/interpreter_test_spec.md
     test: docs/qa/tier2_runtime/runtime_loader_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {DirectBytecodeExecution} {StaticControlAnnotation} {ROMParsing} -->

本書は、Tier 2 Loader がロード時に構築し、Tier 2 Interpreter および任意の実行系プラグインが共通で参照する **Interpreter 注釈プール（`interpreter_annotation_pool`）** のコンテナおよび命令別注釈レコードレイアウトの正本である。注釈位置の進行と復元は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.4 に従う。インライン配置する RPN 式プログラム（`{RPN_ExpressionEvaluation}`）の要素符号・評価規則は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) を正本とする。

ネイティブ経路では、Loader がロード時に WASM コードから実行時導出値を抽出し、関数単位の非アライン・リトルエンディアン 8bit バイト列として注釈プールへ格納する。WASM バイトコード自体は Flash/ROM 上の元コードをそのまま直接参照し（`{DirectBytecodeExecution}`）、最適化のために RAM 上へバイトコードの書き換えコピーを生成しない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->

本書は Tier 2 Runtime が所有するデータレイアウト契約である。共有注釈フォーマットの規則だけを定義し、構築アルゴリズムは [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行ディスパッチは [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) が担う。

| 項目 | 内容 |
| :--- | :--- |
| Tier | Tier 2 Runtime |
| 役割 | 契約（共有注釈プールのコンテナおよび命令別レコードレイアウト正本） |
| 依存先 | [`system_config.md`](docs/components/tier1_core/system_config.md)（容量倍率 `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE`、静的容量上限） |
| 被依存側 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)（構築）、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)（実行）、上位実行系プラグイン（参照） |
| 正本 | 本書、[`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md)、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md)、[`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md)、[`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) |

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} -->

- **注釈プール (`interpreter_annotation_pool`)**: 関数単位でランタイム所有のデータアリーナに配置する、単一の非アライン・リトルエンディアン 8bit バイト列。命令ごとの別配列やオフセット表は持たない。容量上限は関数本体バイト長 $B$ に対し `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` バイト（ロード時に強制検証）。
- **BasicBlock 注釈開始カーソル (`interpreter_rel`)**: 各基本ブロック metadata が保持する注釈プール先頭バイト位置。命令ごとの PC→注釈 offset 変換表は保持しない。
- **インライン RPN 式プログラム**　式の先頭命令に対応する注釈位置から要素列を読む。飽和変換が先頭の場合も `rel` から直接読む。覆われた命令の個別レコードは省略する。[rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) の `code_bytes` は元の WASM 命令列の長さを表す。

### 3.2 内部ブロック図

```mermaid
graph TD
    ROM["Flash/ROM 上の元 WASM コード (直接参照)"]
    BB["BasicBlock metadata (interpreter_rel)"]
    Pool["interpreter_annotation_pool (8bit-packed バイト列)"]
    RPN["インライン RPN 要素列（途中の個別注釈を省略）"]

    BB -->|先頭カーソル| Pool
    Pool -->|"RPN 先頭は rel"| RPN
    RPN -->|code_bytes でまとめてスキップ| ROM
    Pool -.->|浮動小数点定数| ROM
```

### 3.3 主要な構成要素
<!-- traceability: {DirectBytecodeExecution} {StaticControlAnnotation} -->

| 項目 | 機能と役割 | 制約・型・配置 |
| :--- | :--- | :--- |
| BasicBlock 先頭位置 | 制御遷移時に `execution_context.rel` へ設定する開始位置 | `interpreter_rel`、命令別変換表なし |
| 可変幅命令の先頭幅 | LEB128 即値等を含む命令のバイト幅 | `u8 instruction_width`（256 バイト以上は `ERR_WASM_UNSUPPORTED_FEATURE` で拒否）。プレーンの短形式 `i32.const` はタグから 2 B、非融合のローカル命令とグローバル命令は `packed_slot` 内の 3 ビット、固定幅命令は opcode 定数、`if`・`br`・`br_if`・`br_table`・`call`・`call_indirect` のブロック内走査は所属ブロックの終端を使用 |
| 浮動小数点定数参照 | `f32.const` / `f64.const` のペイロード参照 | どちらも ROM を直接参照する。RPN の差分の基準は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 に従う |
| 命令別注釈レコード | 分岐先・フレームオフセット・即値等の実行時導出値 | 関数ごとに連続配置（データアリーナ上） |
| RPN 式プログラム | 基本ブロック内式列の圧縮実行表現 | 式先頭にインライン配置し、`has_rpn` を持たない。対象命令は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) に従う |

#### 命令別注釈レコード形式

| 命令 | 先頭バイト (`u8`) | 導出値フィールド（リトルエンディアン） | 備考 |
| :--- | :--- | :--- | :--- |
| `local.get` | なし（RPN 有効時）／`packed_slot` 先頭（プレーン時） | RPN 有効時: インライン RPN 要素列（単独は `[PUSH_L*, loc, END_STACK, width]` の 4 B または 5 B）／プレーン時: 語位置の後続 1 B または 2 B | 形式分岐なし |
| `local.get`（局所積和の先頭） | なし | [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §4.1 の 8 B。FAST 浮動小数点積和はプレーン時も同じ | 先頭が `0x46..0x57` で非融合の `packed_slot` と区別できる |
| `local.set` | `packed_slot` 先頭 | 語位置の後続 1 B または 2 B | 非融合時は構成ごとに固定 |
| `local.tee` | `packed_slot` 先頭 | 語位置の後続 1 B または 2 B | 非融合時は構成ごとに固定 |
| `drop` / `select` | なし | `u8 operand_width` | 固定 1B（値幅 `1` または `2` ワード） |
| `global.get` / `global.set` | `packed_slot` 先頭 | グローバル番号の後続 1 B または 2 B | 構成ごとに固定 |
| `i32.const` | プレーンは短形式のタグ付き即値または元命令幅 | 短形式は後続なし、長形式はリトルエンディアンの i32。RPN はインライン要素列（単独は `[PUSH_I8, s8, END_STACK, width]` 4 B または `[PUSH_I32, i32, END_STACK, width]` 7 B） | プレーンは 1 B または 5 B |
| `i64.const` | なし（RPN 有効時）／`instruction_width`（プレーン時） | RPN 有効時: インライン RPN 要素列（単独は `[PUSH_I64_S8, s8, END_STACK, width]` 4 B または `[PUSH_I64, i64, END_STACK, width]` 11 B。形式は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 に従う）／プレーン時: `u64 value`（固定 8B） | — |
| `f32.const` / `f64.const` | なし（RPN 有効時・プレーン時とも） | RPN 有効時: インライン RPN 要素列（単独は `[PUSH_F32/F64, 0, END_STACK, 5/9]` の 4 B）／プレーン時: なし（ROM 直読） | — |
| メモリロード/ストア（`memarg`） | なし（RPN 有効時）／`instruction_width`（プレーン時） | RPN 有効時: インライン RPN 要素列（単独ロードは `[ロード符号 (+offset) + ip_delta, END_STACK, width]`、単独ストアは `[終端ストア符号 (+offset) + ip_delta, width]` で `END_STACK` なし。詳細は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md)）／プレーン時: `u32 effective_offset`（固定 4B） | プレーン時は固定 5B。alignment は検証後に破棄 |
| `br` / `br_if` | なし | `u16 target_block_index`, `u8 result_words` | 固定 3B（関数ラベルは `0xFFFF`） |
| `br_table` | `label_count` | `u8 result_words`, `u16 target_block_index[label_count + 1]` | 件数は通常枝のみ。第 i 番号は `rel + 2 + 2 × i`（0 起算）、末尾は default。関数ラベルは `0xFFFF` |
| `call` | なし | `function_index` | 関数数上限から決めた 1 B または 2 B。復帰先は呼出し元ブロックの `next_block_index` |
| `call_indirect` | なし | `type_index` | 型数上限から決めた 1 B または 2 B。復帰先は呼出し元ブロックの `next_block_index` |
| `0xFC` 飽和変換（RPN 有効、式先頭） | `0x31 + subopcode`（0〜7） | 後続の式要素 | 先頭 1 B は RPN 要素そのもの。終端の `code_bytes` で元の PC を進める |
| `0xFC` 通常命令 | `instruction_width` | `u8 subopcode` | RPN 無効時の飽和変換と、両モードの `memory.copy`/`memory.fill`（10/11）は固定 2 B |
| 数値命令 `0x45..0xC4` | なし | RPN 有効時: インライン RPN 要素列（単独は `[0x80 + (op − 0x45), (trap 時のみ ip_delta), END_STACK, 1]` の 3 B または 4 B）／プレーン時: なし（0B） | — |
| `block` / `loop` | `instruction_width` | なし | 固定 1B |
| `if` | なし | `u16 else_block_index` | 固定 2B。真側は `next_block_index`、偽側は `else` 直後（省略時は `end` 直後）のブロック |
| `else` / `end` / `nop` / `unreachable` / `return` / `memory.size` / `memory.grow` | なし | なし | 固定幅命令のため注釈 0 バイト |

<!-- traceability: {WasmFCSubset} -->
`{WasmFCSubset}` の範囲では、`0xFC` の後に続く副命令番号の u32 LEB は 1〜5 B。単一メモリの予約バイトを加えると `memory.copy` の元命令幅は 4〜8 B、`memory.fill` は 3〜7 B となる。したがって RPN 有効時は `0x31 ≤ pool[rel] ≤ 0x38` だけで飽和変換の式先頭を識別できる。単独の飽和変換は `[0x31 + sub, 0x0A, width]` の 3 B。融合時も式の前に幅や副命令番号を重ねて記録しない。連結時は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) の継続形に従い、各式の `code_bytes` を合計し、最後の式の直後を次の注釈位置とする。

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {RPN_ExpressionEvaluation} {DirectBytecodeExecution} -->

#### プレーンの `i32.const`

Loader は opcode を含む元命令幅が 2 B のときだけ、即値の下位 7 ビットに `0x80` を立てた 1 B を格納する。Interpreter は先頭バイトの bit 7 が立っていれば bit 6 を符号ビットとして 32 ビットへ符号拡張し、`ip` を 2、`rel` を 1 進める。元命令幅が 3〜6 B の場合は幅と復号済みの 4 B を格納し、`ip` を元命令幅、`rel` を 5 進める。例えば 42 の即値が `2a` なら注釈は `aa`、`aa 00` なら `03 2a 00 00 00` となる。PC 指定時の位置復元と JIT の共通走査も同じ増分を使う。

#### 構成上限からの `packed_slot` の導出

[system_config.md](docs/components/tier1_core/system_config.md) §3.3.9 の構成上限から、ローカルとグローバルのレコード長を独立に決める。対象は非融合の `local.get`・`local.set`・`local.tee` と `global.get`・`global.set`。個々の関数の実使用数や命令の番号には依存しない。RPN 要素と積和命令は従来の形式に従う。

先頭バイトに値幅フラグ（2 語なら 1）と元命令幅（opcode と u32 LEB128 を合わせた 2〜6 B）を格納する。ローカルでは積和タグとの重複を避けるため最上位ビットを 1 に固定する。残りを番号の上位 b ビットに使える。番号の下位 8 ビットを第 2 バイトに置くため、2 B で表せる件数は `2^(8+b)` となる。

| 対象 | 必要件数 N | 先頭バイトの配置 | 2 B を選ぶ条件 |
| :--- | :--- | :--- | :--- |
| フレーム内語位置 | `2 × (FB_CONF_MAX_LOCALS + FB_CONF_MAX_FUNCTION_ARGUMENTS)` | bit 7 固定、bit 6 値幅、bit 5..3 元命令幅、bit 2..0 上位部 | b = 3、N ≤ 2048 |
| グローバル番号 | `FB_CONF_MAX_GLOBALS`（import 込み） | bit 7 値幅、bit 6..4 元命令幅、bit 3..0 上位部 | b = 4、N ≤ 4096 |

条件を超えると 3 B を選び、先頭の上位部用ビットを 0 にして第 2・第 3 バイトに番号を u16 リトルエンディアンで置く。構成上限はいずれもこの範囲に収まる。N = 0 では 2 B を選ぶが有効な参照はない。形式を示すタグは追加しない。Loader、Interpreter、デバッガの PC 復元、JIT は同じ構成のレコード長と上位部の位置・マスクを使い、命令ごとの形式判定を省く。Interpreter は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §2 の表に形式を束縛する。任意の PC への復元と JIT の注釈走査にはモジュールの形式情報を残す。

#### 呼出し注釈の長さ

`call` には import 込みの `FB_CONF_MAX_FUNCTIONS`、`call_indirect` には `FB_CONF_MAX_TYPES` をそれぞれ上限 N として使う。事前検証済みの番号 i は `0 ≤ i < 実件数 ≤ N` を満たす。呼出し注釈に予約値はなく、N ≤ 256 なら番号 255 までを u8、N > 256 なら u16 リトルエンディアンで表す。構成上限は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.9 に従う。実件数や即値の符号長によらず、各呼出し形式の長さと読み書き方法は構成から一度だけ決める。関数番号を保持する CallFrame の幅と予約値は変えない。

#### 逐次走査

逐次実行で消費する注釈量は §3.3 の各レコードの実長から求める。`if`・`br`・`br_if`・`br_table`・`call`・`call_indirect` の共通カーソル走査では、次の PC は所属基本ブロックの終端（最終命令の直後）とする。次の注釈位置は `call`・`call_indirect` で `rel` に各呼出しの注釈長を加えた位置、`if` で `rel + 2`、`br`・`br_if` で `rel + 3`、`br_table` で `rel + 2 + 2 × (label_count + 1)` となる。遷移先番号や件数から元命令幅を推定しない。実行時は選んだ遷移先の入口を使う。RPN 式の終端と連結は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) に従う。

### 4.2 状態遷移図

対象外（本書は不変の注釈レイアウトと符号化契約のみを定め、独自の実行状態を持たない。構築状態は [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行状態は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) を正本とする。不変条件として、構築後の注釈プール内容は実行中に変更しない）。

### 4.3 内部シーケンス

対象外（構築時の注釈書き込みは [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、読み取りおよび RPN 式ディスパッチは [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) が担う）。

## 5. インターフェース定義

### 5.1 公開API

対象外（本仕様はデータ契約であり、直接の公開関数 API を持たない）。

### 5.2 URI・IPC・WITインターフェース

対象外（Tier 2 Runtime 内部のバイナリ注釈契約であり、URI・IPC・WIT 境界は公開しない）。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} -->
- ロード時に LEB128 即値、ローカルオフセット、および分岐先情報を事前展開することで、実行時のデコードと検索コストを削減する。
- RPN 式融合により基本ブロック内の短命なスタック操作を単一ディスパッチへ圧縮する。

### 6.2 メモリ制約と方策
<!-- traceability: {DirectBytecodeExecution} {ROMParsing} -->
- WASM バイトコード本体を RAM へ複製せず Flash/ROM 上のコードを参照し、注釈プール自体も非アライン 8bit 列として密度を高める。
- 関数ごとの注釈容量は `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` を上限とし、親ランタイムのアリーナ内に収める。

### 6.3 安全性・決定性制約と方策
<!-- traceability: {StaticControlAnnotation} -->
- `instruction_width` は opcode から即値末尾までの元命令幅を表す。プレーンと RPN のいずれでも、255 バイトを超えると [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の表現上限による拒否を適用する。`br_table` では件数の LEB128 と default を含む全ラベルの符号長を数える。この幅検査を通った後に件数を 1 バイトに格納し、元命令幅は保存しない。件数に独立した受理制限は設けない。注釈レコード自体の長さには §6.2 のプール予算を適用する。
- RPN 式内の trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`、およびメモリ `load`/`store`）発生時は、先頭からのバイト差分 `ip_delta`（`u8`）から元 PC を復元し、終端 `local.set` / `local.tee` や後続命令の副作用を抑止する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の主張と定理
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} {StaticControlAnnotation} -->

| 主張 / 対象 | Lean 4 範囲（前提・証明済み結論） | テストで確認 |
| :--- | :--- | :--- |
| **プレーン `i32.const` 圧縮と総量** | [Annotations.lean](experiments/lean4/Fireball/Tier2/Interpreter/Annotations.lean) の `PlainI32.short_roundtrip`、`long_roundtrip`、`pool_bound`。短形式（幅 2）・長形式（幅 3〜6）で値・元命令幅・後続列が復元でき、総数 N・短形式 S に対し注釈長 + 4S = 5N を証明 | `TEST-INTP-116` で短/長形式符号化と復元を確認 |
| **命令幅・`br_table` 表現上限** | 同ファイルの `AnnotationWidth.roundtrip`、`table_bound`、`two_byte_count` および [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の `table_layout`、`table_cursor`。件数 128 以上で LEB ≥ 2 B・各ラベル ≥ 1 B のとき幅検査を通る通常枝 ≤ 251・注釈 ≤ 506 B、元命令直後の終端設定で共通走査 PC と注釈位置が一致することを証明 | `TEST-INTP-83`、Loader 255 B 上限テストで確認 |
| **ブロック番号・呼出し・直接分岐** | 同ファイルの `AnnotationIndex.roundtrip`、`count_fits`、`call_minimal`、`call_roundtrip`、および [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の `direct_roundtrip`、`direct_cursor`。受理件数の 16bit 表現性、構成上限に応じた最短 1 B/2 B 選択・復元、深さ復号直後区切りでの直接分岐往復とカーソル一致を証明 | `TEST-INTP-27`、`TEST-INTP-104`、`TEST-INTP-115` で確認 |
| **逐次走査・ヘッダ・0 B 終端** | [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の `AnnotationCursor.consumed`、`sequential`、`backedge`、`header_step`、`loop_header_reentry`。各ステップの消費バイト列が全体プールに収まるモデルで範囲内・非減少・後方ループ復元時の減少・ヘッダ 1 B 消費を証明（なお実 Loader は `else`/`end`/`nop`/`unreachable`/`return`/`memory.size`/`memory.grow` を 0 B で格納する） | `TEST-INTP-104`、`TEST-INTP-106`、`TEST-INTP-107`、`TEST-INTP-04` で 0 B 命令を含む照合を実施 |
| **RPN 式評価・trap PC 一致** | RPN 式変換の形式証明は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md)（形式検証・テスト仕様との対応）を正本とする | `TEST-RPN-01..17` で確認 |

### 7.2 形式仕様と検証モデル
§7.1 の形式証明は、復号済みのブロック配列・幅・消費列を入力とする抽象表現に対して [Annotations.lean](experiments/lean4/Fireball/Tier2/Interpreter/Annotations.lean) および [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) で検証している。実際の WASM バイト列のパースおよびメモリ配置・RPN 連結の詳細は Loader と実行テストで照合する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および [`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) である。エンコーディング境界、255 バイト長制限、および各種 RPN 式の実行結果は同仕様を正本とする。

### 7.4 既知の制限・対象外
状態・バルクメモリ境界命令（`global.get/set`、`memory.copy/fill/size/grow`）は通常命令注釈として扱う。RPN 式注釈の対象範囲（`load`/`store` 含む）および制限は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md)（既知の制限・対象外）を正本とする。

## 8. 設計判断と参考実装

特記すべき独立した ADR はない。ROM 直接参照と非アライン注釈プールの採用根拠は本書のコンセプトおよび制約方策に記載する。
