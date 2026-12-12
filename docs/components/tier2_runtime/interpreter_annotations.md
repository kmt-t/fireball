# Interpreter 注釈プール仕様 {VERIFY_LLM}

<!-- evidence:
     contract-only: true
     test: docs/qa/tier2_runtime/interpreter_test_spec.md
     test: docs/qa/tier2_runtime/runtime_loader_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {DirectBytecodeExecution} {GOTCHA-INTP-05} {ROMParsing} -->

本書は、Tier 2 Loader がロード時に構築し、Tier 2 Interpreter および任意の実行系プラグインが共通で参照する **Interpreter 注釈プール（`interpreter_annotation_pool`）** および **RPN 式注釈** のレイアウトと符号化規則の正本である。

ネイティブ経路では、Loader がロード時に WASM コードから実行時導出値を抽出し、関数単位の非アライン・リトルエンディアン 8bit バイト列として注釈プールへ格納する。WASM バイトコード自体は Flash/ROM 上の元コードをそのまま直接参照し（`{DirectBytecodeExecution}`）、最適化のために RAM 上へバイトコードの書き換えコピーを生成しない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->

本書は Tier 2 Runtime が所有するデータレイアウト契約である。共有注釈フォーマットの規則だけを定義し、構築アルゴリズムは [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行ディスパッチは [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) が担う。

| 項目 | 内容 |
| :--- | :--- |
| Tier | Tier 2 Runtime |
| 役割 | 契約（共有注釈プールおよび RPN 式の符号化レイアウト正本） |
| 依存先 | [`system_config.md`](docs/components/tier1_core/system_config.md)（容量倍率 `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE`、静的容量上限） |
| 被依存側 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)（構築）、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)（実行）、上位実行系プラグイン（参照） |
| 正本 | 本書、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md)、[`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md)、[`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) |

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} -->

- **注釈プール (`interpreter_annotation_pool`)**: 関数単位でランタイム所有のデータアリーナに配置する、非アライン・リトルエンディアン 8bit バイト列。容量上限は関数本体バイト長 $B$ に対し `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` バイトである。
- **BasicBlock 注釈開始カーソル (`interpreter_rel`)**: 各基本ブロック metadata が保持する注釈プール先頭位置。命令ごとの PC→注釈 offset 変換表は保持しない。
- **RPN 式プログラム領域**: 各関数の注釈プール末尾に配置する、連続した 6bit 要素列（`0x00..0x3F`）と即値・継続位置フィールド。

### 3.2 内部ブロック図

```mermaid
graph TD
    ROM["Flash/ROM 上の元 WASM コード (直接参照)"]
    BB["BasicBlock metadata (interpreter_rel)"]
    Pool["interpreter_annotation_pool (8bit-packed バイト列)"]
    RPN["末尾 RPN 式プログラム領域"]

    BB -->|先頭カーソル| Pool
    Pool -->|has_rpn_ext / rpn_ext 相対距離| RPN
    Pool -.->|固定幅 IEEE754 定数のみ元参照| ROM
```

### 3.3 主要な構成要素
<!-- traceability: {DirectBytecodeExecution} {GOTCHA-INTP-05} -->

| 項目 | 機能と役割 | 制約・型・配置 |
| :--- | :--- | :--- |
| BasicBlock 先頭位置 | 制御遷移時に `execution_context.rel` へ設定する開始位置 | `interpreter_rel`、命令別変換表なし |
| 可変幅命令の先頭幅 | LEB128 即値等を含む命令のバイト幅 | `u8 instruction_width`（256 バイト以上は `ERR_WASM_UNSUPPORTED_FEATURE` で拒否）。固定幅命令は opcode 定数で代替 |
| 浮動小数点定数参照 | `f32.const` / `f64.const` のペイロード参照 | 注釈へ複製せず元 ROM コードから直接読む |
| 命令別注釈レコード | 分岐先・フレームオフセット・即値等の実行時導出値 | 関数ごとに連続配置（データアリーナ上） |
| RPN 式プログラム | 基本ブロック内式列の圧縮実行表現 | 注釈プール末尾に配置（最大 64 要素符号） |

#### 命令別注釈レコード形式

| 命令 | 先頭幅 (`u8`) | 導出値フィールド（リトルエンディアン） | 備考 |
| :--- | :--- | :--- | :--- |
| `local.get` | `instruction_width` | `u16 packed_slot`（`bit 0..13`: `frame_word_offset`、`bit 14`: `has_rpn_ext`、`bit 15`: `width_is_2`）、条件付き `u16 rpn_ext` | `has_rpn_ext=1` のときだけ `rpn_ext`（RPN 式先頭への相対距離）を続ける |
| `local.set` | `instruction_width` | `u16 packed_slot`（`bit 0..13`: `frame_word_offset`、`bit 15`: `width_is_2`） | — |
| `local.tee` | `instruction_width` | `u16 packed_slot`（`bit 0..13`: `frame_word_offset`、`bit 15`: `width_is_2`） | — |
| `drop` / `select` | なし | `u8 operand_width` | 値幅（`1` または `2` ワード） |
| `global.get` / `global.set` | `instruction_width` | `u16 global_index` | — |
| `i32.const` | `width_and_flag` (`bit 6..7`) | `s8` / `s16` / `i32 value`（1 / 2 / 4 バイト） | 上位 2 bit が `0x00` なら `s8`、`0x40` なら `s16`、`0x80` なら `i32` |
| `i64.const` | `instruction_width` | `u64 value` | 符号拡張済み 64bit 値 |
| メモリロード/ストア（`memarg`） | `width_and_flag` (`bit 6..7`) | なし / `u16` / `u32 effective_offset`（0 / 2 / 4 バイト） | alignment は検証後に破棄する。上位 2 bit が `0x00` なら offset 0（省略）、`0x40` なら `u16`、`0x80` なら `u32` |
| `br` / `br_if` | `instruction_width` | `u16 target_block_index`, `u8 stack_base_words`, `u8 result_words` | 4 バイト branch record（関数ラベルは `0xFFFF`） |
| `br_table` | `instruction_width` | `u16 label_count`, `(label_count + 1) × 4バイト branch record` | default を末尾に含む |
| `call` | `instruction_width` | `u16 function_index`, `u16 return_block_index` | — |
| `call_indirect` | `instruction_width` | `u16 type_index`, `u16 return_block_index` | — |
| `0xFC` 接頭辞命令 | `instruction_width` | `u8 subopcode` | `memory.copy` / `memory.fill` の予約定数は検証のみ |
| `loop` | `instruction_width` | `u16 body_block_index` | `loop` 本体の開始 BasicBlock index |
| `if` | `instruction_width` | `u16 then_block_index`, `u16 else_block_index` | `else` 無しは `end` 直後のブロック |
| `else` | なし | `u16 continuation_block_index` | 対応する `end` 直後のブロック |
| `end` | なし | `u16 continuation_block_index` | 関数末尾は `0xFFFF` |

#### RPN 式要素符号（6bit `0x00..0x3F`）

| 要素 | 符号 | 内容 |
| :--- | :--- | :--- |
| 局所の押し込み | `0x00` | 局所のフレーム語オフセット（u16） |
| 即値の押し込み | `0x01` | i32 の値（4 バイト） |
| END | `0x02` | 局所の語オフセット（u16）、継続位置（i16）、コード長（u8） |
| END_STACK | `0x03` | 継続位置（i16）、コード長（u8） |
| 二項演算子 k | `0x04 + k`（k は 0 から 24） | 除算と剰余（k は 3 から 6）だけ、式の先頭からの命令距離（u8）を続ける |
| 単項演算子 k | `0x1D + k`（k は 0 から 3） | なし |
| 特化形 i | `0x21 + i`（i は 0 から 17） | 左の供給元の値（局所は u16、即値は i32、一時値は続かない）、右も同じ。書き先が局所の形は、続けて局所の語オフセット（u16）を持つ。書き先が局所と VM 値スタックの形は、式の終端で、続けて継続位置（i16）とコード長（u8）を持つ |
| 局所の押し込み（8bit） | `0x33` | 局所のフレーム語オフセット（u8、`0..255`） |
| 即値の押し込み（8bit） | `0x34` | 符号付き 8bit 即値（s8、`-128..127`） |
| END（8bit） | `0x35` | 局所の語オフセット（u8、`0..255`）、継続位置（i16）、コード長（u8） |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {RPN_ExpressionEvaluation} {DirectBytecodeExecution} -->

#### RPN 式注釈の評価規則（`{RPN_ExpressionEvaluation}`）

Loader は、基本ブロック内の WASM 命令列から式（RPN 式）を確定し、注釈プール末尾の式プログラム領域へ符号化する（`{RPN_ExpressionEvaluation}`）。 <!-- definition: {RPN_ExpressionEvaluation} -->
式は、一語幅の `local.get` で始まる。この起動判定は `local.get` の注釈フィールド `has_rpn_ext`（`bit 14`）および後続の `rpn_ext` で行い、ROM 上の元バイトコードは書き換えない。

```mermaid
flowchart TD
    Start(["一語幅 local.get 実行"]) --> CheckRPN{"has_rpn_ext == 1?"}
    CheckRPN -- "No" --> Normal["通常命令ディスパッチ継続"]
    CheckRPN -- "Yes" --> Jump["rpn_ext 分だけ注釈をスキップし RPN 要素列を実行"]
    Jump --> Term{"終端形態"}
    Term -- "END / L書き先特化形" --> Resume["局所へ書込み後、継続位置へ復帰"]
    Term -- "END_STACK / STACK_TAIL" --> StackResume["VM 値スタック頂へ結果を残し継続位置へ復帰"]
```

式は次の命令を覆う。

- 一語幅の `local.get` と `i32.const`。
- i32 の二項演算子 25 種（`div_s`、`div_u`、`rem_s`、`rem_u` を含む）。
- i32 の単項演算子 4 種（`i32.eqz`、`i32.clz`、`i32.ctz`、`i32.popcnt`）。
- 一語幅の `local.set`（式の終端となる場合に限る）。

式の被演算子は、次のいずれかの供給元を持つ。

- 局所（L）: 一語幅の `local.get` が読む局所。
- 即値（I）: `i32.const` の値。
- 一時値（T）: 式の中の演算子が残した値。VM 値スタックの頂に置く。

局所と即値は、特化形の要素が注釈から直接読む。一時値は、特化形の要素が VM 値スタックの頂から読む。
Loader は、局所と即値をまだ読まれていない保留として扱う。保留の被演算子は、演算子より下にある一時値の下に置かない。
保留の被演算子を読まない演算子（特化形がない組）は、保留を押し込み要素で一時値にしてから、一時値の二項要素で演算する。

式の終端は次のいずれかとする。

- **END**: 一語幅の `local.set` が式の一時値を 1 つだけ残すとき、その値を局所へ書いて式を終える。直前の演算子が書き先 L の特化形を持つときは、その演算子が局所へ直接書く。
- **END_STACK**: 式が覆わない最初の命令の前で式を終える。保留の被演算子は押し込まれ、一時値が VM 値スタックの頂になる。
- **STACK_TAIL**: 式の最後の演算子が VM 書き先の特化形を持つときは `END_STACK` を置き換え、結果を VM 値スタックへ書いて式の後の命令へ継続する。

式の成立条件と安全契約は次のとおりとする。

- 式は基本ブロックの先頭を跨がず、少なくとも 2 命令を覆う。
- ディスパッチ数（頭の 1 ＋要素件数＋終端記録 0 または 1）が覆う命令数未満の式だけを生成し、それ以外は通常命令として実行する。
- 式の一時値は VM 値スタックポインタより上に置き、`END_STACK` は値スタックポインタを変えない。
- 二項演算子と単項演算子は WASM ハンドラと同じ演算定義を使い、除算と剰余のトラップは式の先頭からの命令距離で元 PC を報告する。

特化形 18 形（演算・左・右・書き先）は次のとおりとする。

| 特化形 | 符号 | 演算 | 左 | 右 | 書き先 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 0 | `0x21` | `i32.mul` | 局所 | 局所 | 一時値 |
| 1 | `0x22` | `i32.shr_s` | 一時値 | 即値 | 一時値 |
| 2 | `0x23` | `i32.shr_u` | 局所 | 即値 | 局所 |
| 3 | `0x24` | `i32.sub` | 局所 | 局所 | 局所 |
| 4 | `0x25` | `i32.add` | 局所 | 局所 | 一時値 |
| 5 | `0x26` | `i32.sub` | 一時値 | 局所 | 局所 |
| 6 | `0x27` | `i32.gt_s` | 局所 | 即値 | 一時値 |
| 7 | `0x28` | `i32.lt_s` | 局所 | 即値 | 一時値 |
| 8 | `0x29` | `i32.gt_u` | 局所 | 局所 | 一時値 |
| 9 | `0x2A` | `i32.shr_s` | 一時値 | 即値 | VM 値スタック |
| 10 | `0x2B` | `i32.lt_s` | 局所 | 即値 | VM 値スタック |
| 11 | `0x2C` | `i32.gt_s` | 局所 | 即値 | VM 値スタック |
| 12 | `0x2D` | `i32.lt_s` | 局所 | 局所 | 一時値 |
| 13 | `0x2E` | `i32.shr_u` | 局所 | 即値 | 一時値 |
| 14 | `0x2F` | `i32.shl` | 局所 | 即値 | 一時値 |
| 15 | `0x30` | `i32.shr_s` | 局所 | 即値 | 一時値 |
| 16 | `0x31` | `i32.add` | 局所 | 即値 | 局所 |
| 17 | `0x32` | `i32.add` | 一時値 | 局所 | 局所 |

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
<!-- traceability: {GOTCHA-INTP-05} -->
- `instruction_width` は `u8` 上限（255 バイト）を超過する入力をロード時に拒否する。
- RPN 式内の除算・剰余トラップ発生時は、命令距離メタデータから元 PC を復元し、終端 `local.set` や後続命令の副作用を抑止する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の主張と定理
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} {GOTCHA-INTP-05} -->

- **命令幅と表現上限**: 可変幅命令の `instruction_width` は `u8` 上限（255 バイト）を超えず、固定幅命令は opcode 固有幅で進行すること。
- **静的制御遷移の整合性**: ローダ解決済み分岐レコードの `target_block_index`、`stack_base_words`、および `result_words` は公式 WASM のラベル巻き戻し結果と一致すること。
- **RPN 式評価の意味保存とトラップ位置一致**: 保留被演算子の遅延評価、18 種の特化形、および各終端規則の実行効果は、元の WASM 命令列の公式小ステップ簡約結果と同値であること。式中の除算・剰余トラップ発生時は式先頭からの命令距離により元の WASM PC を一意に特定でき、後続命令や終端 `local.set` を実行しないこと。

### 7.2 形式仕様と検証モデル
RPN 変換の双模倣正当性および除算・剰余トラップオフセット一致定理は、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) の契約に従い本番 C23/C++23 コードの実装に先立って Lean 4 で証明する。命令幅・分岐先・スタック復元境界の不変条件も `experiments/lean4/` および実行テストで検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および [`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) である。エンコーディング境界、255 バイト長制限、および各種 RPN 式の実行結果は同仕様を正本とする。

### 7.4 既知の制限・対象外
`i32.const` 先頭式や JIT 側での RPN 直接展開は本仕様の対象外とする。注釈領域の拡張が実行系プラグインの注釈読取りへ波及する場合は別途判断する。

## 8. 設計判断と参考実装

特記すべき独立した ADR はない。ROM 直接参照と非アライン注釈プールの採用根拠は本書のコンセプトおよび制約方策に記載する。
