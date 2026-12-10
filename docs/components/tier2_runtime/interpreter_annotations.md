# Interpreter 注釈プール仕様

<!-- evidence:
     contract-only: true
     test: docs/qa/tier2_runtime/interpreter_test_spec.md
-->

<!-- traceability: {DirectBytecodeExecution} {GOTCHA-INTP-05} -->

## 1. コンセプト

本書は、Tier 2 Loader がロード時に構築し、Tier 2 Interpreter および Tier 3 JIT コンパイラが共通で参照する **Interpreter 注釈プール（`interpreter_annotation_pool`）** および **RPN 式注釈** のレイアウトと符号化規則の正本である。

ネイティブ経路では、Loader がロード時に WASM コードから実行時導出値を抽出し、関数単位の非アライン・リトルエンディアン 8bit バイト列として注釈プールへ格納する。WASM バイトコード自体は Flash/ROM 上の元コードをそのまま直接参照し（`{DirectBytecodeExecution}`）、最適化のために RAM 上へバイトコードの書き換えコピーを生成しない。

## 2. アーキテクチャ分類

本書は Tier 2 Runtime が所有する契約である。Tier 2 Loader（[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)）が構築し、Tier 2 Interpreter（[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)）および Tier 3 JIT コンパイラがこれを読み取る。

## 3. 共通構造とカーソル規約

- **BasicBlock 単位の開始位置**: 各 BasicBlock は自身の注釈先頭ポインタ（`interpreter_rel`）を保持する。
- **可変幅命令の先頭幅**: LEB128 即値等を含む可変幅命令のみ、注釈レコード先頭に `u8 instruction_width` を格納する（256 バイト以上は `ERR_WASM_UNSUPPORTED_FEATURE` で拒否）。固定幅命令の幅は opcode 固有の定数とし、注釈には持たない。
- **`f32.const` / `f64.const`**: 固定幅 IEEE754 ペイロードは注釈プールへ複製せず、元コードから直接読む。
- **制御遷移と `rel` 確定**: 分岐・呼出し・関数復帰・別ブロックへの `end` は遷移先の BasicBlock metadata から `interpreter_rel` を取得して `execution_context.rel` へ設定する。命令ごとの PC/注釈 offset 変換表は持たない。

## 4. 命令別注釈レコード形式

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
| `loop` | `instruction_width` | `u16 body_block_index` | loop 本体の開始 BasicBlock index |
| `if` | `instruction_width` | `u16 then_block_index`, `u16 else_block_index` | `else` 無しは `end` 直後のブロック |
| `else` | なし | `u16 continuation_block_index` | 対応する `end` 直後のブロック |
| `end` | なし | `u16 continuation_block_index` | 関数末尾は `0xFFFF` |

## 5. RPN 式注釈（`{RPN_ExpressionEvaluation}`）

ローダは、基本ブロック内の WASM 命令列から式（RPN 式）を確定し、注釈プール末尾の式プログラム領域へ符号化する（`{RPN_ExpressionEvaluation}`）。 <!-- definition: {RPN_ExpressionEvaluation} -->
式は、一語幅の `local.get` で始まる。この起動判定は `local.get` の注釈フィールド `has_rpn_ext`（`bit 14`）および後続の `rpn_ext` で行い、ROM 上の元バイトコードは書き換えない。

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
ローダは、局所と即値をまだ読まれていない保留として扱う。保留の被演算子は、演算子より下にある一時値の下に置かない。
保留の被演算子を読まない演算子（特化形がない組）は、保留を押し込み要素で一時値にしてから、一時値の二項要素で演算する。

式の終端は、次のどちらかである。

- END: 一語幅の `local.set` が式の一時値を 1 つだけ残すとき、その値を局所へ書いて式を終える。直前の演算子が書き先 L の特化形を持つときは、その演算子が局所へ直接書く。
- END_STACK: 式が覆わない最初の命令の前で式を終える。保留の被演算子は押し込まれ、一時値が VM 値スタックの頂になる。
- 式の最後の演算子が VM 書き先の特化形を持つときは、END_STACK を置き換える。その特化形が結果を VM 値スタックへ書き、VM を式の後の命令へ継続する（STACK_TAIL）。

式は基本ブロックの先頭を跨がない。式は少なくとも 2 命令を覆う。
ローダは、式のディスパッチ数が覆う命令数より少ない式だけを作る。
ディスパッチ数は、頭の 1、要素の件数、および終端の記録の和である。
終端の記録は END または END_STACK の要素である。終端が TAIL または STACK_TAIL の式は、終端の記録を数えない。
覆う命令数は、式が覆う WASM 命令の件数である。END の式では、終端の `local.set` を覆う命令に含める。
ディスパッチ数が覆う命令数以上の式は作らない。その命令は通常の命令として実行する。
式の一時値は、VM 値スタックのポインタより上に置く。

特化形は、次の 18 形である（演算、左の供給元、右の供給元、書き先）。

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

要素の符号化は次のとおりである（6bit の `0x00..0x3F` に収める）。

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

二項演算子と単項演算子は、WASM ハンドラと同じ演算定義を使う。
除算と剰余の trap は、WASM 命令の位置を式の先頭からの距離で報告する。
END_STACK は、VM の値スタックのポインタを変えない。一時値は、そのまま VM の値スタックの頂になる。
`i32.const` を式の先頭にする形は未対応である。注釈領域の拡張が、JIT の注釈読取りに及ぶため別途判断する。

## 6. 形式検証・テスト仕様との対応

### 6.1 検証対象の主張と定理
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} {GOTCHA-INTP-05} -->

- **命令幅と表現上限**: 可変幅命令の `instruction_width` は `u8` 上限（255 バイト）を超えず、固定幅命令は opcode 固有幅で進行すること。
- **静的制御遷移の整合性**: ローダ解決済み分岐レコードの `target_block_index`、`stack_base_words`、および `result_words` は公式 WASM のラベル巻き戻し結果と一致すること。
- **RPN 式評価の意味保存とトラップ位置一致**: 保留被演算子の遅延評価、18 種の特化形、および各終端規則の実行効果は、元の WASM 命令列の公式小ステップ簡約結果と同値であること。式中の除算・剰余トラップ発生時は式先頭からの命令距離により元の WASM PC を一意に特定でき、後続命令や終端 `local.set` を実行しないこと。

### 6.2 形式仕様と検証モデル
RPN 変換の双模倣正当性および除算・剰余トラップオフセット一致定理は、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) の契約に従い本番 C23/C++23 コードの実装に先立って Lean 4 で証明する。現行の `pyModelChecking` では [`interpreter_stack_model.py`](docs/components/tier2_runtime/formal/interpreter_stack_model.py) の命令幅モデルと [`interpreter_control_flow_model.py`](docs/components/tier2_runtime/formal/interpreter_control_flow_model.py) が境界不変条件を抽象検証する。

### 6.3 テスト仕様書との連携
対応するテスト仕様は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および [`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) である。エンコーディング境界、255 バイト長制限、および各種 RPN 式の実行結果は同仕様を正本とする。

### 6.4 既知の制限・対象外
`i32.const` 先頭式や JIT 側での RPN 直接展開は本仕様の対象外とする。x64 以外のターゲットにおける注釈参照の命令最適化も未検証として扱う。
