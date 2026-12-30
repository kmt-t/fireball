# RPN 式注釈仕様 {VERIFY_LLM}

<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/wasm/rpn_annotations.ts
     contract-only: true
     test: docs/qa/tier2_runtime/interpreter_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {DirectBytecodeExecution} {StaticControlAnnotation} {ROMParsing} -->

本書は、Tier 2 Loader がロード時に基本ブロック内の演算式から構築し、Tier 2 Interpreter および上位実行系プラグインが共通で参照する **インライン RPN 式注釈** の要素符号、評価規則、終端規則、および安全契約の単一正本である。

注釈プールコンテナ全体（`interpreter_annotation_pool`）および各非 RPN 命令の固定長レコードレイアウトは [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) を正本とする。WASM バイトコード自体は Flash/ROM 上の元コードをそのまま直接参照し（`{DirectBytecodeExecution}`）、最適化のために RAM 上へバイトコードの書き換えコピーを生成しない。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_ContractImplSplit} -->

本書は Tier 2 Runtime が所有する RPN 式符号化・評価契約である。構築手順は [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行ディスパッチは [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、コンテナおよび命令別注釈レコード形式は [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) が担う。

| 項目 | 内容 |
| :--- | :--- |
| Tier | Tier 2 Runtime |
| 役割 | 契約（RPN 式注釈の要素符号・特化形・評価規則正本） |
| 依存先 | [`system_config.md`](docs/components/tier1_core/system_config.md)（注釈容量倍率・値スタック上限）、[`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)（`interpreter_annotation_pool`） |
| 被依存側 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)（構築）、[`interpreter.md`](docs/components/tier2_runtime/interpreter.md)（実行）、上位実行系プラグイン（参照・直接コンパイル） |
| 正本 | 本書、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md)、[`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) |

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} -->

- **インライン RPN 要素列**: オペランドスタックをフラッシュしない命令（`local.get` / `i32.const` / `i64.const` / `f32.const` / `f64.const` / `0x45..0xC4`、および `0xFC 0..7`）の注釈位置（現在の `rel` バイト位置）に直接配置する、連続した要素符号列（基本符号と拡張符号）と即値・`code_bytes`（`u8`）・`ip_delta`（`u8`）フィールド。
- **ヘッダレス・オフセットレス接続と途中注釈の省略**: `has_rpn` フラグ、先頭形式タグ（`ANN_*`）、末尾別領域、`rpn_ext` オフセット、終端 `contDelta` を一切持たない。先頭命令ハンドラは上記の開始位置から RPN 要素列を実行するため、単独の `local.get` / `*.const` / 数値命令は 1 要素の `[PUSH_* / OP, END_STACK, width]` として符号化され、18 種の特化形（`0x21..0x32`）は先頭要素 0 でそのまま利用できる。覆われた途中・終端命令の個別注釈レコードは省略し、同じブロック内で逐次継続するときは終端要素を読み終えた `rel` が次の命令の注釈先頭になり、元 WASM バイトコード側（`ip`）は終端の `u8 code_bytes` を 1 回加算してまとめてスキップする。

### 3.2 内部ブロック図

```mermaid
flowchart TD
    ROM["Flash/ROM 上の元 WASM コード (直接参照)"]
    Pool["interpreter_annotation_pool (現在位置 rel)"]
    RPN["インライン RPN 要素列 (基本符号と拡張符号・途中注釈省略)"]

    Pool -->|"rel 直読 (has_rpn なし)"| RPN
    RPN -->|終端 u8 code_bytes で一括スキップ| ROM
    RPN -->|trap 時 u8 ip_delta| ROM
```

### 3.3 RPN 式要素符号と特化形
<!-- traceability: {DirectBytecodeExecution} {StaticControlAnnotation} -->

#### RPN 式要素符号（基本符号 `0x00..0x3F` と拡張符号）

| 要素 | 符号 | 内容 |
| :--- | :--- | :--- |
| 局所の押し込み | `0x00` | 局所のフレーム語オフセット（u16） |
| 即値の押し込み | `0x01` | i32 の値（4 バイト） |
| END | `0x02` | 局所の語オフセット（u16）、元コードバイト長 `code_bytes`（u8） |
| END_STACK | `0x03` | 元コードバイト長 `code_bytes`（u8） |
| 二項演算子 k | `0x04 + k`（k は 0 から 24） | 除算と剰余（k は 3 から 6）だけ、式の先頭からのバイト差分 `ip_delta`（u8）を続ける |
| 単項演算子 k | `0x1D + k`（k は 0 から 3） | なし |
| 特化形 i | `0x21 + i`（i は 0 から 17） | 左の供給元の値（局所は u16、即値は i32、一時値は続かない）、右も同じ。書き先が局所の形は、続けて局所の語オフセット（u16）を持つ。書き先が局所と VM 値スタックの形は、式の終端で、続けて元コードバイト長 `code_bytes`（u8）を持つ |
| 局所の押し込み（8bit） | `0x33` | 局所のフレーム語オフセット（u8、`0..255`） |
| 即値の押し込み（8bit） | `0x34` | 符号付き 8bit 即値（s8、`-128..127`） |
| END（8bit） | `0x35` | 局所の語オフセット（u8、`0..255`）、元コードバイト長 `code_bytes`（u8） |
| 汎用数値命令 | `0x36` | WASM opcode（u8、`0x45..0xC4`）。trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`）だけ式の先頭からのバイト差分 `ip_delta`（u8）を続ける |
| `0xFC` 飽和変換 | `0x37` | サブオペコード（u8、`0..7`、trap なし） |
| 2 語局所の押し込み（16bit） | `0x38` | 2 語局所のフレーム語オフセット（u16） |
| i64 即値の押し込み | `0x39` | 符号付き 8 ビットに収まらない i64 の値（8 バイト LE） |
| `PUSH_I64_S8` | `0x79` | i64 の値が −128〜127 の場合に使用。符号付き 1 バイトを 64 ビットに符号拡張し、下位語、上位語の順で積む |
| f32 即値の押し込み | `0x3A` | `ip_delta`（u8）。ROM から 4 バイトを読む |
| f64 即値の押し込み | `0x3B` | `ip_delta`（u8）。ROM から 8 バイトを読む |
| 2 語 END（16bit） | `0x3C` | 2 語局所の語オフセット（u16）、元コードバイト長 `code_bytes`（u8） |
| 2 語局所の押し込み（8bit） | `0x3D` | 2 語局所のフレーム語オフセット（u8、`0..255`） |
| 2 語 END（8bit） | `0x3E` | 2 語局所の語オフセット（u8、`0..255`）、元コードバイト長 `code_bytes`（u8） |
| END_TEE（書込み＋頂上保持） | `0x3F` | `u8 flags`（`bit 0`: `is_w2`）、局所の語オフセット（u16）、元コードバイト長 `code_bytes`（u8） |
| メモリロード（`0x28..0x35`） | `0x58` / `0x5C` / `0x40` | WASM opcode（u8）、オフセット、`ip_delta`（u8） |
| メモリストア非終端（`0x36..0x3E`） | `0x59` / `0x5D` / `0x41` | ロードと同じ配置。式に残る値を保持する |
| メモリストア終端 | `0x5A` / `0x5E` / `0x44` | 非終端ストアの後に `code_bytes`（u8）を付ける |
| メモリストア終端・継続 | `0x5B` / `0x5F` / `0x45` | 終端ストアと同じ配置。同一基本ブロックの次式に継続する |
| i32 積和 | `0x46..0x47` | a・b・c のフレーム語オフセット（各 u16 LE）、元の 6 命令の合計長 `code_bytes`（u8） |
| 分離丸め積和 | f32 `0x48..0x4B`、f64 `0x4C..0x4F` | i32 積和と同じ。bit 1 が 1 なら加算の左辺が c |
| 単一丸め積和 | f32 `0x50..0x53`、f64 `0x54..0x57` | 分離丸め積和と同じ |

**メモリオフセット**　表の各行の符号は左からゼロ専用、u8、u32 の順。Loader は `memarg.offset` を u32 として復号し、値 0 ならフィールドを省略、1〜255 なら 1 B、256〜4294967295 なら 4 B（LE）で格納する。元の LEB128 の符号長や実行時の基底アドレスには依存しない。`ip_delta` と `code_bytes` は元のバイトコードで数える。単独命令と融合式で同じ規則を用いる。

符号を含む要素長はロードと非終端ストアで 3 / 4 / 7 B、終端ストアで 4 / 5 / 8 B。単独ロードに続く `END_STACK` と元命令長は別に 2 B を占める。短縮形は非終端演算の未使用枠を使い、`0x42` と `0x43` は従来の継続付き終端用に残す。走査時は通常の継続ビットを除く前にメモリ符号を識別する。

**浮動小数点定数の ROM 参照**　`PUSH_F32` と `PUSH_F64` は、現在の式の先頭から元の定数命令の opcode までのバイト差分だけを持つ。単独なら差分は 0。Loader は関数本体の範囲内にペイロード全体が収まることを確認し、遅延して要素を出力するときも元の定数命令の位置を使う。ペイロード長を w とすると `ip_delta + 1 + w ≤ code_bytes ≤ 255` なので、差分は f32 で最大 250、f64 で最大 246 となる。

連結時の式先頭は、連結列先頭の PC に完了した各式の `code_bytes` を足した位置とする。コードセクションのペイロード先頭に式先頭 PC と `ip_delta + 1` を加え、非アラインのままリトルエンディアンで読み出す。f64 は下位語、上位語の順に積む。浮動小数点演算を介さず、NaN のペイロードとゼロの符号を保つ。

`PUSH_I64`（`0x39`）は終端にならないため、128 スロットのうち継続用に使われない `0x79` を短縮形式に割り当てる。評価時は符号を直接ディスパッチする。注釈走査と JIT は継続ビットを除く前に拡張符号を識別する。単独・融合とも復号済みの値で形式を選び、元の符号付き LEB128 の長さを `code_bytes` に反映する。

#### 特化形 18 形（演算・左・右・書き先）

| 特化形 | 符号 | 演算 | 左 | 右 | 書き先 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 0 | `0x21` | `i32.mul` | 局所 | 局所 | 一時値 |
| 1 | `0x22` | `i32.shr_s` | 一時値 | 即値 | 一時値 |
| 2 | `0x23` | `i32.add` | 局所 | 即値 | 一時値 |
| 3 | `0x24` | `i32.add` | 局所 | 即値 | VM 値スタック |
| 4 | `0x25` | `i32.add` | 局所 | 局所 | 一時値 |
| 5 | `0x26` | `i32.add` | 一時値 | 即値 | 一時値 |
| 6 | `0x27` | `i32.add` | 一時値 | 即値 | VM 値スタック |
| 7 | `0x28` | `i32.mul` | 局所 | 即値 | 一時値 |
| 8 | `0x29` | `i32.shr_u` | 一時値 | 即値 | 一時値 |
| 9 | `0x2A` | `i32.shr_s` | 一時値 | 即値 | VM 値スタック |
| 10 | `0x2B` | `i32.shr_u` | 一時値 | 即値 | VM 値スタック |
| 11 | `0x2C` | `i32.ne` | 一時値 | 即値 | 一時値 |
| 12 | `0x2D` | `i32.lt_s` | 局所 | 局所 | 一時値 |
| 13 | `0x2E` | `i32.shr_u` | 局所 | 即値 | 一時値 |
| 14 | `0x2F` | `i32.shl` | 局所 | 即値 | 一時値 |
| 15 | `0x30` | `i32.ne` | 一時値 | 即値 | VM 値スタック |
| 16 | `0x31` | `i32.add` | 局所 | 即値 | 局所 |
| 17 | `0x32` | `i32.add` | 一時値 | 局所 | 局所 |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {DirectBytecodeExecution} -->

Loader は、基本ブロック内のすべての演算式（RPN 式）を確定し、式先頭の注釈位置（現在の `rel` カーソル）へ直接インライン符号化する（`{RPN_ExpressionEvaluation}`）。 <!-- definition: {RPN_ExpressionEvaluation} -->

**局所積和**　[wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) §4.5 の 2 形を i32・f32・f64 について通常式の最長一致より先に確定し、直前の式はその手前で打ち切る。内部に別の入口がある場合や書込み先が加数と異なる場合は対象外とする。RPN 無効時は FAST の浮動小数点だけを対象とする。i32 は下位 32 ビットを保持し、加算順を共有する。全入力を読んでから c だけを更新するため、a・b・c は同じローカルでもよい。VM 値スタックは変更しない。

1 要素で終端する 8 B の式とし、元の長さは最大 4 × 6 + 2 = 26 B。128 スロット表の非終端二項演算の未使用枠を使い、通常の継続ビットを除く前に識別する。偶数符号で終了し、奇数符号は RPN 有効時だけ同じブロックの後続式へ継続する。走査と実行は `ip` に `code_bytes`、`rel` に 8 を加える。

式は、1 語/2 語幅の `local.get`、`i32.const` / `i64.const` / `f32.const` / `f64.const`、または直前の演算が式外の VM スタック頂に結果を残している場合の数値命令（`0x45..0xC4` / `0xFC 0..7`）で始まる。`has_rpn` フラグや `rpn_ext` オフセットは持たず、飽和変換の識別には [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 を使う。すべての式を現在位置 `rel` から読み、インライン RPN 要素列を実行する。覆われた途中・終端命令の注釈レコードは省略し、ROM 上の元バイトコードは書き換えない。

```mermaid
flowchart TD
    Start(["式先頭命令 (local.get / *.const / 0x45..0xC4 / 0xFC 0..7) 実行"]) --> Jump["has_rpn 判定なしで現在位置 rel のインライン RPN 要素列を連続実行"]
    Jump --> Term{"終端形態"}
    Term -- "END / L書き先特化形" --> Resume["局所へ書込み後、rel は直後・ip += code_bytes"]
    Term -- "END_TEE" --> TeeResume["局所へ書込みつつ VM 値スタック頂に保持し、ip += code_bytes"]
    Term -- "END_STACK / STACK_TAIL" --> StackResume["VM 値スタック頂へ結果を残し、ip += code_bytes"]
```

#### 対象命令

式は次の命令を覆う。

- 1 語/2 語幅の `local.get` および `i32.const` / `i64.const` / `f32.const` / `f64.const`。
- `{Wasm32Only}` + `{WasmFCSubset}` の数値・比較・変換・再解釈・符号拡張命令 **全 128 種**（`0x45..0xC4`；i32 25 二項・4 単項は専用符号 `0x04..0x20`、残りは汎用数値符号 `0x36`）。
- メモリロード/ストア命令（`0x28..0x3E`、符号は §3.3 の 3 形式）。既存 128 スロット表の未使用非終端枠を再利用し、表サイズは増やさない。
- `0xFC 0..7` の飽和型浮動小数点→整数変換 **全 8 種**（符号 `0x37`）。
- 1 語/2 語幅の `local.set` / `local.tee`（式の終端となる場合に限る）。

純粋な転送（演算命令を 1 つも含まない `local.get` / `*.const` / `local.set` 単独）は統計上の RPN 式件数には含めない。ただし RPN 有効時は `has_rpn` 分岐を無くすため、単独の `local.get` / `*.const` / 数値命令を `[PUSH_* / OP, END_STACK, width]` の 1 要素 RPN として格納し、`local.set` / `local.tee` は[interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の構成ごとに長さを固定した注釈として実行する。

#### 被演算子供給元と保留規則

式の被演算子は、次のいずれかの供給元を持つ。

- 局所（L）: 1 語/2 語幅の `local.get` が読む局所。
- 即値（I）: `i32.const` / `i64.const` / `f32.const` / `f64.const` の raw ビット値（NaN ペイロードと符号付きゼロを保存）。
- 一時値（T）: 式の中の演算子が残した値（または式開始前に VM 値スタック上に存在した値）。VM 値スタックの頂に置く。

局所と即値は、特化形の要素が注釈から直接読む。一時値は、特化形の要素が VM 値スタックの頂から読む。
Loader は、局所と即値をまだ読まれていない保留として扱う。保留の被演算子は、演算子より下にある一時値の下に置かない。
保留の被演算子を読まない演算子（特化形がない組、汎用数値命令、飽和変換）は、保留を押し込み要素で一時値にしてから演算する。

#### 終端規則

式の終端は次のいずれかとする。

- **END**: 1 語/2 語幅の `local.set` が式の一時値を 1 つだけ残すとき、その値を局所へ書いて式を終える。直前の演算子が書き先 L の特化形を持つときは、その演算子が局所へ直接書く。
- **END_TEE**: 1 語/2 語幅の `local.tee` が式の一時値を 1 つだけ残すとき、その値を局所へ書きつつ VM 値スタック頂へ保持したまま式を終える（`0x3F`）。
- **END_STACK**: 命令順序を書き換えず、非式命令または基本ブロック終端の手前（もしくは要素数上限 64 の手前）で保留の被演算子を押し込んで式を終える。一時値が VM 値スタックの頂になる。
- **STACK_TAIL**: 式の最後の演算子が VM 書き先の特化形を持つときは `END_STACK` を置き換え、結果を VM 値スタックへ書いて式の後の命令へ継続する。
- **継続フラグ**: 飽和変換（`0xFC 0..7`）で始まる式も前後の式と連結できる。同じ基本ブロック内で隣接する RPN 式の間にブロック入口やループ出口がないとき、通常の終端は bit 6 を立てる。終端ストアと積和はそれぞれの終端符号の bit 0 を立てる。評価時は外側ディスパッチへ戻らず、その場で `code_bytes` を累積・`rollbackSp` を確定した上で次の式要素へ直接遷移する（ハンドラ表は `0x00..0x7F` の 128 スロット）。各式の `code_bytes` と `ip_delta` は維持されるため、評価順序および trap PC の復元規則は変わらない。

`Tier2.FcHead.continuation_bit` は通常終端の下位 6 ビットが保存され、境界では継続ビットが立たないことを示す。`linked_cursors` は完了した各式の元命令長・注釈長・終了時 SP を入力とし、PC の更新を連結列の末尾まで遅らせても、式ごとにディスパッチした場合と PC・注釈位置・SP が一致することを示す。`saturation_trap` は任意の完了列に飽和変換を含む式を続けた場合、後続式のトラップ PC がその式の先頭と `ip_delta` の和になり、復元する SP が直前の式の終了時 SP になることを示す。符号列と実行結果は TEST-RPN-16、TEST-JITC-77 で照合する。

#### 成立条件と安全契約

各要素は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.5 の語数で合成する。特化形は `T` から読む被演算子だけを取り出し、ローカルに直接書く結果は積まない。ローカル間で完結する積和の共有スタック効果は空列と同じである。連結しても式境界で累積効果をリセットしない。融合前の列に対し必要入口語数と増減が一致し、最大増加が元の上界以下となることを各変換の条件とする。ステンシル内部の作業用レジスタや TS が生成する WASM の一時ローカルは共有スタックに含めない。


- 命令の評価順序は一切書き換えない（書き込み競合解析や再配置を行わず、プログラム順のまま `local.set` / `local.tee` / 非式命令 / 基本ブロック終端で確定する）。
- 式は基本ブロックの先頭を跨がず、少なくとも 1 つの数値・比較・変換・飽和変換命令を含むすべての演算命令を `rpnPool` へ変換する（ディスパッチ削減数や先頭命令種別による除外を行わない）。
- 1 式の要素数は最大 64、覆う命令長は最大 254 命令、かつ元バイトコード長 `code_bytes` は最大 255 バイトとし、超過時は `END_STACK` で分割して後続演算を次式へ継続する。
- 式の一時値は VM 値スタックポインタより上に置き、`END_STACK` は式外の既存スタック要素を破壊しない。先頭ハンドラで値を push 済みの場合も、trap 時は push 前の VM スタックポインタへ巻き戻す。
- 演算定義は WASM ハンドラと同じ数値意味論（raw IEEE 754 ビット列含む）を使い、trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`、およびメモリ `load`/`store`）の trap は式の先頭からのバイト差分 `ip_delta`（`u8`）で `head_ip + ip_delta` として元 PC を報告する。
- メモリ `load`/`store` は既存 `VmmioSpace` をそのまま呼び（RAM バイパス・Bit 31 の vMMIO・`caller_task_id` による全幅 SHM 所有権検査・未宣言メモリ `0x030e` を完全共有）、trap 時は `sp` を巻き戻して後続命令・終端 `local.set`/`local.tee`・失敗命令のメモリ書込みを抑止する（同一式内で既に完了した先行 `store` はプログラム順どおり保持する）。

### 4.2 状態遷移図

対象外（本書は不変の RPN 式レイアウトと評価規則のみを定め、独自の実行状態を持たない。構築状態は [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行状態は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) を正本とする。構築後の `rpnPool` は実行中に変更しない）。

### 4.3 内部シーケンス

対象外（構築時の RPN 式書き込みは [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、読み取りおよびディスパッチは [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) が担う）。

## 5. インターフェース定義

### 5.1 公開API

対象外（本仕様はデータ・評価契約であり、直接の公開関数 API を持たない）。

### 5.2 URI・IPC・WITインターフェース

対象外（Tier 2 Runtime 内部のバイナリ注釈契約であり、URI・IPC・WIT 境界は公開しない）。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} -->
- 基本ブロック内の短命なスタック操作を RPN 式へ融合し、要素符号＋継続フラグ用の固定長ハンドラ表（128 スロット）で連続評価することでディスパッチコストとスタック往来を削減する。
- `local.tee` を `END_TEE`（`0x3F`）で単一式終端にし、不要な式分割を抑える。

### 6.2 メモリ制約と方策
<!-- traceability: {DirectBytecodeExecution} {ROMParsing} -->
- RPN 要素は §3 の開始位置にヘッダレスで直接インライン配置し、`has_rpn` フラグ・先頭形式タグ・覆われた命令の個別注釈・`rpn_ext`・`contDelta` を排除することで、親ランタイムの容量倍率上限 `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` 内に高密度に収める。
- 実行時の評価状態は固定作業領域を再利用し、式評価ごとの動的メモリ確保を行わない。

### 6.3 安全性・決定性制約と方策
<!-- traceability: {StaticControlAnnotation} -->
- trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`）発生時は、式の先頭からのバイト差分 `ip_delta`（`u8`）で元 PC を復元し、終端 `local.set` / `local.tee` や後続命令の副作用を抑止する。
- 1 式の要素数上限（64）・覆う命令長上限（254）・元バイトコード長上限（255 バイト）および `maxValueStack` 上限で分割し、スタック超過や既存要素破壊を防ぐ。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の主張と定理

- **積和**　[Wasm.lean](experiments/lean4/Fireball/Wasm.lean) の `Wasm.Mac` はモード選択、符号の復号、長さ、i32 と STRICT の元命令列との等価性、FAST を含む書込み範囲を扱う。FAST の単一丸めは独立した演算として扱い、具体的な丸めは TEST-RPN-12 で確認する。
- **定数の ROM 参照**　`Wasm.RpnFloat.fits` と `chained_read` は、式内の命令範囲と式長の上限から差分が u8 に収まることを示し、コード領域内での読出しと JIT が転記する命令のバイト列を対応付ける。FORMAL-INTP-29、TEST-RPN-13 で検証する。
- **オフセットの短縮**　`Wasm.RpnMemOffset` は 3 形式と 4 種の役割、復号した値と実効アドレス、既存のメモリ操作と JIT ステンシルへの対応を検証する。トラップ時の先行ストア保持と PC の証明にも接続する。FORMAL-INTP-30 と TEST-RPN-14 を参照。
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} {StaticControlAnnotation} -->

- **RPN 式評価の意味保存とトラップ位置一致**: 保留被演算子のプログラム順遅延評価、18 種の特化形、汎用数値命令（`0x36`）、飽和変換（`0x37`）、2 語ローカル/定数（`0x38..0x3E`、`0x79`）、`END_TEE`（`0x3F`）、および各終端規則の実行効果は、元の WASM 命令列の公式小ステップ簡約結果と同値であること。式中の `div`/`rem`/`trunc` トラップ発生時は式先頭からのバイト差分 `ip_delta` により元の WASM PC を一意に特定でき、後続命令や終端 `local.set`/`local.tee` を実行しないこと。
- **プレフィックス非干渉**: 式より下に存在する VM 値スタック要素が式の評価前後で不変であること。

### 7.2 形式仕様と検証モデル

[Wasm.lean](experiments/lean4/Fireball/Wasm.lean) の `RpnI64.roundtrip` は短縮形式の符号拡張を、`push_words` と `jit_words` は既存の語単位のモデルに射影したときの積み順と JIT との一致を示す。`standalone_bound` は単独の `i64.const` について、注釈が元命令幅の 5 倍以内に収まることを示す。即値が 1 バイトなら値は −64〜63 であり、終端と元命令幅を含む注釈は 4 バイトになる。即値が 2 バイト以上なら元命令は 3 バイト以上あり、通常形式でも注釈は 11 バイトで収まる。関数全体の容量は引き続き Loader で検査する。

RPN 変換の双模倣正当性、除算・剰余トラップオフセット一致定理、プレフィックス非干渉、および `rpnPool` 直接コンパイル等価性は、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md)（RPN 式評価の意味保存とトラップ位置一致）の契約に従い [Wasm.lean](experiments/lean4/Fireball/Wasm.lean) で本番 C23/C++23 コードの実装に先立って証明する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) の `TEST-RPN-01..14` である。エンコーディング、特化形、全 136 演算、`END_TEE`、メモリ `load`/`store`（OOB / vMMIO / SHM 所有権 / 先行 `store` 保持）、および trap PC 一致の検証条件は同仕様を正本とする。

### 7.4 既知の制限・対象外
`{Wasm32Only}` および `{WasmFCSubset}` の全 136 演算命令（`0x45..0xC4`・`0xFC 0..7`）、メモリ `load`/`store`（`0x28..0x3E`）、および全定数・ローカル先頭式を本仕様のインライン RPN 符号化対象とする。上位実行系プラグインも演算・メモリ部分は元バイトコードを再復号せず、本仕様のインライン要素列（`0x00..0x3F`・18 種特化形・`0x79`・§3.3 のメモリ符号・`0x46..0x57`）を直接コンパイル対象とする（コンパイル規則は各実行系プラグイン設計書を正本とする）。状態・バルクメモリ境界命令（`global.get/set`、`memory.copy/fill/size/grow`）は RPN 要素ではなく固定長の通常命令注釈として扱う。

## 8. 設計判断と参考実装

- **プログラム順の遅延評価と基本ブロック内完結**: 命令の並べ替えや書き込み競合（エイリアス）解析を行わず、プログラム順のまま `local.set` / `local.tee` / 非式命令 / 基本ブロック終端で確定することで、ロード時複雑度を抑えつつ意味保存と trap PC 復元を単純化する。
- **インライン配置と `code_bytes` 一括スキップ**: 末尾別領域への `rpn_ext` ジャンプと終端 `contDelta` を持たず、覆われた途中・終端命令の個別注釈を省略する。終端要素を読み終えた位置がそのまま次の非 RPN 命令の注釈先頭になり、元バイトコードは `ip += code_bytes` の 1 回でスキップする。
- **128 スロット固定ディスパッチ表（継続ビット付き）と `END_TEE`**: 参照実装（[rpn_annotations.ts](experiments/tssim/src/tier2_runtime/wasm/rpn_annotations.ts)）では 6bit 要素符号 `0x00..0x3F` と終端継続フラグ `0x40`（`0x00..0x7F`、128 スロット固定長ハンドラ表・32bit 環境で約 +256B）および `END_TEE`（`0x3F`）を採用し、同一基本ブロック内の連続した RPN 式間で外側ディスパッチへ戻らない。デバッグ構成では RPN を無効化する（`enableRpn: false`）。
