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

- **インライン RPN 要素列**: オペランドスタックをフラッシュしない命令（`local.get` / `i32.const` / `i64.const` / `f32.const` / `f64.const` / メモリ `load`・`store`（`0x28..0x3E`） / `0x45..0xC4`、および `0xFC 0..7`）の注釈位置（現在の `rel` バイト位置）に直接配置する、連続した要素符号列（基本符号と拡張符号）と即値・`code_bytes`（`u8`）・`ip_delta`（`u8`）フィールド。
- **ヘッダレス・オフセットレス接続と途中注釈の省略**: `has_rpn` フラグ、先頭形式タグ（`ANN_*`）、末尾別領域、`rpn_ext` オフセット、終端 `contDelta` を一切持たない。先頭命令ハンドラは上記の開始位置から RPN 要素列を実行する。単独の `local.get`・`*.const`・`0x45..0xC4`・`0xFC 0..7`・メモリ `load` は `[PUSH_* / OP (+後続フィールド), END_STACK, width]`、単独のメモリ `store` は `END_STACK` を省いた `[終端ストア符号 (+offset) + ip_delta, width]` として符号化し、18 種の特化形（`0x18..0x29`）は先頭要素 0 でそのまま利用できる。覆われた途中・終端命令の個別注釈レコードは省略し、同じブロック内で逐次継続するときは終端要素を読み終えた `rel` が次の命令の注釈先頭になり、元 WASM バイトコード側（`ip`）は終端の `u8 code_bytes` を 1 回加算してまとめてスキップする。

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

#### RPN 式要素符号（256 枠）

1 要素の先頭は 1 B の独立したオペコードとする。下表の順序は各範囲の昇順で、多バイト値はリトルエンディアンとする。終端とその継続形は同じオペランドを持ち、最後の 1 B に元の式の長さ `code_bytes` を置く。変位 `ip_delta` は式先頭からの u8 とする。

| 符号 | 操作 | 終端の長さを除く後続フィールド |
|---|---|---|
| `0x00..0x03` | 1 語の L8・L16、2 語の L8・L16 を積む | 局所の語位置 u8 または u16 |
| `0x04..0x07` | i32 短・長、i64 短・長を積む | s8・i32・s8・i64。−128〜127 は短形式で対象幅へ符号拡張 |
| `0x08..0x09` | ROM の f32・f64 を積む | `ip_delta` |
| `0x0A..0x10` | STACK、上記 4 順の局所書込み、1 語・2 語の TEE | STACK はなし、局所書込みは u8 または u16、TEE は u16。TEE は頂上を保持 |
| `0x11..0x17` | 上記 7 終端の継続形 | 対応する終端と同じ |
| `0x18..0x29` | 下表の特化形 0〜17 | 左、右の順に局所は u16、即値は i32、一時値は省略。局所出力は宛先 u16 を追加。局所・VM 出力は終端 |
| `0x2A..0x30` | 特化形 3・6・9・10・15・16・17 の継続形 | 対応する終端と同じ |
| `0x31..0x38` | `0xFC` 飽和変換の副命令番号 0〜7 | なし |
| `0x39..0x44` | 汎用メモリ。オフセットなし・u8・u32 の順に各 4 枠をロード、非終端ストア、終端ストア、その継続形へ割当て | Wasm opcode、オフセット、`ip_delta` |
| `0x45` | 予約。Loader は出力せず、内部エラーとして拒否 | なし |
| `0x46..0x57` | i32 積和（1 組: `0x46..0x47`）、分離丸め f32/f64（`0x48..0x4F`: 積が左・c が左の各 2 組）、単一丸め f32/f64（`0x50..0x57`: 同）を各組終端・継続形の順に割当て | a・b・c の語位置を各 `u16`（終端の `u8 code_bytes` と合わせた 7 B が要素符号に続く） |
| `0x58..0x67` | 専用ロード。Wasm `0x28..0x2F` の各操作にオフセットなし・u8 の順で 2 枠 | オフセット、`ip_delta` |
| `0x68..0x7F` | 専用ストア。Wasm `0x36, 0x37, 0x3A, 0x3B` の各操作にオフセットなし・u8 の順で各 3 枠。非終端、終端、継続形の順 | オフセット、`ip_delta` |
| `0x80..0xFF` | 数値命令 `0x80 + (Wasm opcode − 0x45)` | 整数 div・rem と非飽和 trunc の 16 種だけ `ip_delta` |

**メモリオフセット**　Loader は `memarg.offset` を u32 として復号し、値 0 ならフィールドを省略、1〜255 なら 1 B、256〜4294967295 なら 4 B（LE）で格納する。元の LEB128 の符号長や実行時の基底アドレスには依存しない。`ip_delta` と `code_bytes` は元のバイトコードで数える。単独命令と融合式で同じ規則を用いる。

専用形式があれば必ず使う。専用ロード・非終端ストアは 2 / 3 B、専用終端ストアは 3 / 4 B。汎用ロード・非終端ストアは 3 / 4 / 7 B、汎用終端ストアは 4 / 5 / 8 B。単独ロードの後には 2 B の `END_STACK` が続く。

**浮動小数点定数の ROM 参照**　`PUSH_F32` と `PUSH_F64` は、現在の式の先頭から元の定数命令の opcode までのバイト差分だけを持つ。単独なら差分は 0。Loader は関数本体の範囲内にペイロード全体が収まることを確認し、遅延して要素を出力するときも元の定数命令の位置を使う。ペイロード長を w とすると `ip_delta + 1 + w ≤ code_bytes ≤ 255` なので、差分は f32 で最大 250、f64 で最大 246 となる。

連結時の式先頭は、連結列先頭の PC に完了した各式の `code_bytes` を足した位置とする。コードセクションのペイロード先頭に式先頭 PC と `ip_delta + 1` を加え、非アラインのままリトルエンディアンで読み出す。f64 は下位語、上位語の順に積む。浮動小数点演算を介さず、NaN のペイロードとゼロの符号を保つ。

`PUSH_I64_S8` は下位語、上位語の順に積む。単独・融合とも復号済みの値で形式を選び、元の符号付き LEB128 の長さを `code_bytes` に反映する。

#### 特化形 18 形（演算・左・右・書き先）

| 特化形 | 符号 | 演算 | 左 | 右 | 書き先 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 0 | `0x18` | `i32.mul` | 局所 | 局所 | 一時値 |
| 1 | `0x19` | `i32.shr_s` | 一時値 | 即値 | 一時値 |
| 2 | `0x1A` | `i32.add` | 局所 | 即値 | 一時値 |
| 3 | `0x1B` | `i32.add` | 局所 | 即値 | VM 値スタック |
| 4 | `0x1C` | `i32.add` | 局所 | 局所 | 一時値 |
| 5 | `0x1D` | `i32.add` | 一時値 | 即値 | 一時値 |
| 6 | `0x1E` | `i32.add` | 一時値 | 即値 | VM 値スタック |
| 7 | `0x1F` | `i32.mul` | 局所 | 即値 | 一時値 |
| 8 | `0x20` | `i32.shr_u` | 一時値 | 即値 | 一時値 |
| 9 | `0x21` | `i32.shr_s` | 一時値 | 即値 | VM 値スタック |
| 10 | `0x22` | `i32.shr_u` | 一時値 | 即値 | VM 値スタック |
| 11 | `0x23` | `i32.ne` | 一時値 | 即値 | 一時値 |
| 12 | `0x24` | `i32.lt_s` | 局所 | 局所 | 一時値 |
| 13 | `0x25` | `i32.shr_u` | 局所 | 即値 | 一時値 |
| 14 | `0x26` | `i32.shl` | 局所 | 即値 | 一時値 |
| 15 | `0x27` | `i32.ne` | 一時値 | 即値 | VM 値スタック |
| 16 | `0x28` | `i32.add` | 局所 | 即値 | 局所 |
| 17 | `0x29` | `i32.add` | 一時値 | 局所 | 局所 |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {DirectBytecodeExecution} -->

Loader は、基本ブロック内のすべての演算式（RPN 式）を確定し、式先頭の注釈位置（現在の `rel` カーソル）へ直接インライン符号化する（`{RPN_ExpressionEvaluation}`）。 <!-- definition: {RPN_ExpressionEvaluation} -->

**局所積和**　[wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) §4.5 の 2 形を i32・f32・f64 について通常式の最長一致より先に確定し、直前の式はその手前で打ち切る。内部に別の入口がある場合や書込み先が加数と異なる場合は対象外とする。RPN 無効時は FAST の浮動小数点だけを対象とする。i32 は下位 32 ビットを保持し、加算順を共有する。全入力を読んでから c だけを更新するため、a・b・c は同じローカルでもよい。VM 値スタックは変更しない。

1 要素で終端する 8 B の式とし、元の長さは最大 4 × 6 + 2 = 26 B。偶数符号で終了し、奇数符号は RPN 有効時だけ同じブロックの後続式へ継続する。走査と実行は `ip` に `code_bytes`、`rel` に 8 を加える。

式は、1 語/2 語幅の `local.get`、`i32.const` / `i64.const` / `f32.const` / `f64.const`、メモリ `load`・`store`（`0x28..0x3E`）、または直前の演算が式外の VM スタック頂に結果を残している場合の数値命令（`0x45..0xC4` / `0xFC 0..7`）で始まる。`has_rpn` フラグや `rpn_ext` オフセットは持たず、飽和変換の識別には [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 を使う。すべての式を現在位置 `rel` から読み、インライン RPN 要素列を実行する。覆われた途中・終端命令の注釈レコードは省略し、ROM 上の元バイトコードは書き換えない。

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
- `{Wasm32Only}` + `{WasmFCSubset}` の数値・比較・変換・再解釈・符号拡張命令 **全 128 種**（`0x45..0xC4`、要素符号 `0x80..0xFF`）。
- メモリロード/ストア命令（`0x28..0x3E`、符号は §3.3 の 3 形式）。
- `0xFC 0..7` の飽和型浮動小数点→整数変換 **全 8 種**（符号 `0x31..0x38`）。
- 1 語/2 語幅の `local.set` / `local.tee`（式の終端となる場合に限る）。

純粋な転送（演算命令を 1 つも含まない `local.get` / `*.const` / `local.set` 単独）は統計上の RPN 式件数には含めない。ただし RPN 有効時は `has_rpn` 分岐を無くすため、単独の `local.get`・`*.const`・数値命令・`0xFC 0..7`・メモリ `load` は `[PUSH_* / OP (+後続フィールド), END_STACK, width]`、単独のメモリ `store` は `[終端ストア符号 (+offset) + ip_delta, width]` として格納し、`local.set` / `local.tee` は [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の構成ごとに長さを固定した注釈として実行する。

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
- **END_TEE**: 1 語/2 語幅の `local.tee` が式の一時値を 1 つだけ残すとき、その値を局所へ書きつつ VM 値スタック頂へ保持したまま式を終える（`0x0F`・`0x10`）。
- **END_STACK**: 命令順序を書き換えず、非式命令または基本ブロック終端の手前（もしくは要素数上限 64 の手前）で保留の被演算子を押し込んで式を終える。一時値が VM 値スタックの頂になる。
- **STACK_TAIL**: 式の最後の演算子が VM 書き先の特化形を持つときは `END_STACK` を置き換え、結果を VM 値スタックへ書いて式の後の命令へ継続する。
- **継続形**　同じ基本ブロック内で隣接し、間にブロック入口やループ出口がない式を連結する。Loader は先行式の終端を対応する継続形に置き換える。飽和変換から始まる式も対象とする。評価時は外側ディスパッチへ戻らず、その場で `code_bytes` を累積した上で次の式要素へ直接遷移する。各式の `code_bytes` と `ip_delta` は維持されるため、評価順序および trap 時の PC・SP 保存規則は変わらない（形式検証・テスト対応は §7.1〜§7.3 を参照）。

#### 成立条件と安全契約

各要素は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.5 の語数で合成する。特化形は `T` から読む被演算子だけを取り出し、ローカルに直接書く結果は積まない。ローカル間で完結する積和の共有スタック効果は空列と同じである。連結しても式境界で累積効果をリセットしない。融合前の列に対し必要入口語数と増減が一致し、最大増加が元の上界以下となることを各変換の条件とする。ステンシル内部の作業用レジスタや TS が生成する WASM の一時ローカルは共有スタックに含めない。


- 命令の評価順序は一切書き換えない（書き込み競合解析や再配置を行わず、プログラム順のまま `local.set` / `local.tee` / 非式命令 / 基本ブロック終端で確定する）。
- 式は基本ブロックの先頭を跨がず、少なくとも 1 つの数値・比較・変換・飽和変換命令を含むすべての演算命令を `interpreter_annotation_pool` のインライン RPN 式へ変換する（ディスパッチ削減数や先頭命令種別による除外を行わない）。
- 1 式の要素数は最大 64、覆う命令長は最大 254 命令、かつ元バイトコード長 `code_bytes` は最大 255 バイトとし、超過時は `END_STACK` で分割して後続演算を次式へ継続する。
- 式の一時値は VM 値スタックポインタより上に置き、`END_STACK` は式外の既存スタック要素を破壊しない。トラップ時（`div`/`rem`、非飽和 `trunc`、メモリ `load`/`store`）は、失敗した命令の被演算子および同じ式内で既に積まれた先行値を含め、失敗命令実行前の VM スタックポインタとスタック内容をそのまま保持する（`Wasm.Rpn.stepRpnElem` / `Wasm.Semantics.stepAt` と一致）。
- 演算定義は WASM ハンドラと同じ数値意味論（raw IEEE 754 ビット列含む）を使い、trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`、およびメモリ `load`/`store`）の trap は式の先頭からのバイト差分 `ip_delta`（`u8`）で `head_ip + ip_delta` として元 PC を報告する。
- メモリ `load`/`store` は既存 `VmmioSpace` をそのまま呼び（RAM バイパス・Bit 31 の vMMIO・`caller_task_id` による全幅 SHM 所有権検査・未宣言メモリ `0x030e` を完全共有）、trap 時は失敗命令の被演算子とスタック位置を保持したまま即停止し、後続命令・終端 `local.set`/`local.tee`・失敗命令のメモリ書込みを抑止する（同一式内で既に完了した先行 `store` はプログラム順どおり保持する）。

### 4.2 状態遷移図

対象外（本書は不変の RPN 式レイアウトと評価規則のみを定め、独自の実行状態を持たない。構築状態は [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、実行状態は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) を正本とする。構築後の `interpreter_annotation_pool` は実行中に変更しない）。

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
- 基本ブロック内の短命なスタック操作を RPN 式へ融合し、256 枠の固定長ハンドラ表で連続評価することでディスパッチコストとスタック往来を削減する。
- `local.tee` を `END_TEE`（`0x0F`・`0x10`）で単一式終端にし、不要な式分割を抑える。

### 6.2 メモリ制約と方策
<!-- traceability: {DirectBytecodeExecution} {ROMParsing} -->
- RPN 要素は §3 の開始位置にヘッダレスで直接インライン配置し、`has_rpn` フラグ・先頭形式タグ・覆われた命令の個別注釈・`rpn_ext`・`contDelta` を排除することで、親ランタイムの容量倍率上限 `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` 内に高密度に収める。
- 実行時の評価状態は固定作業領域を再利用し、式評価ごとの動的メモリ確保を行わない。

### 6.3 安全性・決定性制約と方策
<!-- traceability: {StaticControlAnnotation} -->
- trap 対象命令（`i32`/`i64` の `div`/`rem`、非飽和 `trunc`）発生時は、式の先頭からのバイト差分 `ip_delta`（`u8`）で元 PC を復元し、終端 `local.set` / `local.tee` や後続命令の副作用を抑止する。
- 1 式の要素数上限（64）・覆う命令長上限（254）・元バイトコード長上限（255 バイト）および `maxValueStack` 上限で分割し、スタック超過や既存要素破壊を防ぐ。

## 7. 形式検証・テスト仕様との対応
<!-- traceability: {DirectBytecodeExecution} {RPN_ExpressionEvaluation} {StaticControlAnnotation} -->

### 7.1 検証対象の主張と定理

| 主張 / 検証対象 | Lean 4 範囲（定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **RPN 式評価の意味保存と trap PC・先頭非干渉** | [Rpn.lean](experiments/lean4/Fireball/Wasm/Rpn.lean) の `stepRpnElem_equiv_wasm`、`rpn_program_bisim`、`rpn_div_rem_trap_preserves_state_and_pc`、`divS_overflow_reports_exact_pc`、`divS_zero_reports_exact_pc`、`rpn_store_trap_no_mutation_and_exact_pc`、`rpn_prior_store_kept_on_later_trap`、`rpn_elem_preserves_prefix`。`List RpnElem`（`i32` / 1 B メモリ / 抽象 `fcSatEval`）について WASM 小ステップとの双模倣、trap 時即停止（スタック非巻き戻し・先行値および被演算子保持）・先行 store 保持・後続 `endL` 抑止・式下位スタック不変を証明 | `TEST-RPN-01..17`（[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts)）でプレーン/RPN 間のトラップ時 SP 一致（`TEST-RPN-16` 含む）・`i64`/`f32`/`f64`・Bit-31 vMMIO 境界を確認（TS WASM JIT は内部ローカル実行のためトラップ時は入口 SP を保持） |
| **JIT 直接ステンシル変換等価性** | [Stencil.lean](experiments/lean4/Fireball/Wasm/Stencil.lean) の `compileRpnToStencils_lower`、`jit_compile_rpn_equiv_eval`、`compile_endStack_emits_zero`。`programWellFormed` のもと、インライン RPN 要素列からの直接ステンシル列が `evalRpnProgram` と意味・trap PC とも一致することを証明 | `TEST-JITC-62`・`TEST-JITC-69`・`TEST-JITC-70`・`TEST-JITC-77` で確認 |
| **256 枠分割・連結・飽和ヘッド・入口 SP 引継ぎ** | [Extensions.lean](experiments/lean4/Fireball/Wasm/Extensions.lean) の `RpnOpcode.partition`、`numeric_roundtrip`、`continuation` と [Annotations.lean](experiments/lean4/Fireball/Tier2/Interpreter/Annotations.lean) の `Tier2.FcHead.linked_cursors`、`saturation_trap`。全 256 枠無重複分割、34 組継続形、完了式列から後続式入口 SP（`fc.sp`）とトラップ PC `ip + delta` の引継ぎを証明 | `TEST-RPN-15`・`TEST-RPN-16`・`TEST-RPN-17`・`TEST-JITC-77` で確認 |
| **局所積和融合 (`0x46..0x57`)** | [Extensions.lean](experiments/lean4/Fireball/Wasm/Extensions.lean) の `Wasm.Mac.float_policy`、`dispatch`、`code_bytes`、`strict_equiv`、`i32_equiv`、`footprint`。モード選択・符号帯域・元長 `≤ 26` B、`i32` / STRICT 意味保存、FAST 書込み範囲を証明 | `FORMAL-INTP-28`、`TEST-RPN-12`、`TEST-DBG-37`（FAST 単一丸め精度・デバッグ時挙動）で確認 |
| **定数の ROM 参照** | 同ファイルの `Wasm.RpnFloat.fits`、`chained_read`。式長 `≤ 255` B のもと差分が `u8` に収まり、連結境界でリセット後も ROM 非アライン読出しバイト列が一致することを証明 | `FORMAL-INTP-29`、`TEST-RPN-13`、`TEST-JITC-69` で確認 |
| **メモリオフセット短縮・`i64` 短縮** | 同ファイルの `Wasm.RpnMemOffset.*`（3 形式 4 役割の往復・trap 後続抑止・先行ストア保持）と `Wasm.RpnI64.roundtrip`、`push_words`、`jit_words`、`standalone_bound`（単独 `i64` 注釈 `≤ 5` 倍幅）を証明 | `FORMAL-INTP-30`、`TEST-RPN-11`、`TEST-RPN-14`、`TEST-JITC-70` で確認 |

### 7.2 形式仕様と検証モデル
上表の各 Lean 4 モデルは `i32`・1 バイト単位メモリ・抽出済み `RpnElem` リストを対象として、本番 C23/C++23 コードに先立ち意味保存とトラップ境界の整合を検証する。実バイトコード符号化、`i64` / `f32` / `f64` 演算、Bit-31 vMMIO、およびプレーン Interpreter と RPN 間のトラップ時 SP 一致はテスト仕様に沿って実行テストで照合する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) の `TEST-RPN-01..17` である。エンコーディング、特化形、全 136 演算、`END_TEE`、メモリ `load`/`store`（OOB / vMMIO / SHM 所有権 / 先行 `store` 保持）、および trap PC 一致の検証条件は同仕様を正本とする。

### 7.4 既知の制限・対象外
`{Wasm32Only}` および `{WasmFCSubset}` の全 136 演算命令（`0x45..0xC4`・`0xFC 0..7`）、メモリ `load`/`store`（`0x28..0x3E`）、および全定数・ローカル先頭式を本仕様のインライン RPN 符号化対象とする。上位実行系プラグインも演算・メモリ部分は元バイトコードを再復号せず、本仕様のインライン要素列（§3.3）を直接コンパイル対象とする（コンパイル規則は各実行系プラグイン設計書を正本とする）。状態・バルクメモリ境界命令（`global.get/set`、`memory.copy/fill/size/grow`）は RPN 要素ではなく固定長の通常命令注釈として扱う。

## 8. 設計判断と参考実装

- **プログラム順の遅延評価と基本ブロック内完結**: 命令の並べ替えや書き込み競合（エイリアス）解析を行わず、プログラム順のまま `local.set` / `local.tee` / 非式命令 / 基本ブロック終端で確定することで、ロード時複雑度を抑えつつ意味保存と trap PC 復元を単純化する。
- **インライン配置と `code_bytes` 一括スキップ**: 末尾別領域への `rpn_ext` ジャンプと終端 `contDelta` を持たず、覆われた途中・終端命令の個別注釈を省略する。終端要素を読み終えた位置がそのまま次の非 RPN 命令の注釈先頭になり、元バイトコードは `ip += code_bytes` の 1 回でスキップする。
- **直接ディスパッチ**　[rpn_annotations.ts](experiments/tssim/src/tier2_runtime/wasm/rpn_annotations.ts) は `RPN_LAYOUT` からハンドラを束縛し、評価時は生の 1 B で直接選ぶ。Loader と JIT は同じ定義から長さ、操作、継続先を得る。ネイティブ実装では静的に生成し、別の実行時記述表を予算に含めない。デバッグ構成では原則 RPN を無効化する（ただし `floatMode = FAST` の 6 命令積和だけはデバッグ構成でも融合単位とし、`TEST-DBG-37` で確認する）。
