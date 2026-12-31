# WASM命令セット テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md)
関連: [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)（インタープリタ側実装）, [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)（JIT側実装）
分岐と値選択の検証は [branch.test.ts](experiments/tssim/tests/branch.test.ts) に置く。

飽和変換は [Saturation.lean](experiments/lean4/Fireball/Wasm/Saturation.lean)、線形メモリの一括操作は [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) を参照する。

インタープリタ・JIT双方が対応すべきWASM Core 1.0 MVPと、`{WasmFCSubset}`が列挙する`0xFC`部分集合の意味論を命令カテゴリごとに検証する。本書は個々のオプコードのスタック遷移・トラップ条件を横断的に一覧化する（実行エンジンごとの内部実装詳細は`interpreter_test_spec.md`/`jit_compiler_test_spec.md`を参照）。ARMv8-Mの物理命令列と実機受入れはTBDである。

## 2. テストケース一覧

### 非サポート機能の拒否 (Wasm32Only)
<!-- traceability: {Wasm32Only} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-01 | Wasm64/Memory64/Table64の拒否 | 定義・import の Memory64 と Table64 | ロード | `ERR_WASM_UNSUPPORTED_FEATURE`で即時拒否 | `Wasm32Only` |
| TEST-WASM-02 | SIMD(`0xFD`)の拒否 | 完全な SIMD 命令（到達不能区間を含む） | ロード | 同上 | Wasm32Only |
| TEST-WASM-03 | Threads/Atomics(`0xFE`)の拒否 | 共有メモリ宣言、非共有 memory32 での Atomic 命令 | ロード | 同上 | Wasm32Only |
| TEST-WASM-04 | 参照型(`externref`/`funcref`をGC対象として)の拒否 | 該当構文 | ロード | 同上 | Wasm32Only |
| TEST-WASM-05 | 例外処理(EH)命令の拒否 | 該当命令 | ロード | 同上 | Wasm32Only |
| TEST-WASM-06 | Tail Call(`return_call`/`return_call_indirect`)の拒否 | 該当命令 | ロード | 同上 | Wasm32Only |

### 制御フロー
<!-- traceability: {ThreadedInterpreter} {StaticControlAnnotation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-10 | `unreachable` | - | 実行 | トラップハンドラへジャンプ | wasm_instruction_set.md (Control Flow) |
| TEST-WASM-11 | `nop` | - | 実行(JIT) | 0バイト生成（命令生成スキップ） | wasm_instruction_set.md (Control Flow) |
| TEST-WASM-12 | `block`/`loop`/`if`/`else`/`end`のラベル解決 | ネストしたブロック | 実行 | 分岐先ラベルが正しく記録・解決される | wasm_instruction_set.md (Control Flow) |
| TEST-WASM-13 | `br`/`br_if`/`br_table` | 各種分岐条件 | 実行 | スタック遷移`[i32]->[]`等を満たし、正しい深さへジャンプ | wasm_instruction_set.md (Control Flow) |
| TEST-WASM-14 | `return` | 関数呼び出し中 | 実行 | コールフレームをpopして復帰 | wasm_instruction_set.md (Control Flow) |
| TEST-WASM-15 | `call`/`call_indirect` | 直接/間接呼出しと異なる型のテーブル要素 | 実行・リンク | 選択した関数の型が適合すれば呼び出す。未選択の別型要素は許可する。選択先の型不一致、範囲外、未初期化は実行時にtrapとなり、本体・host callbackを実行しない。リンク済みテーブルは不変とする | wasm_instruction_set.md (Control Flow)、[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) の TEST-INTP-78・95 |

### パラメトリック
<!-- traceability: {ThreadedInterpreter} {UntypedWordStack} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-20 | `drop` | スタックに1値 | 実行 | `[t]->[]` | wasm_instruction_set.md (Parametric) |
| TEST-WASM-21 | `select` | 条件+2値 | 実行 | `[t,t,i32]->[t]`、条件で選択 | wasm_instruction_set.md (Parametric) |
| TEST-WASM-22 | 広幅値を含む混在operand stack上の`drop` | 周囲にi32値を残し、f32/i64/f64値を順に積む | 各値を`drop`してからi32演算・returnをInterpreterとJITで実行する | i64/f64はそれぞれ2 raw word分が除去され、下のi32値を壊さない。型混在やBasicBlock入口stackを理由にJIT全体を辞退しない | wasm_instruction_set.md (Parametric) |

### 変数アクセス
<!-- traceability: {RawWordLocalCopy} {LocalLayoutTable} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-30 | `local.get`/`set`/`tee` | ローカル変数宣言済み | 実行 | `local_base`起点の静的オフセットで正しく読み書き | wasm_instruction_set.md (Variable Access) |
| TEST-WASM-31 | `global.get`/`set` | グローバル変数宣言済み | 実行 | `env`(グローバル配列)経由で正しく読み書き | wasm_instruction_set.md (Variable Access) |

### メモリアクセス ({MemoryBoundaryCheck})
<!-- traceability: {MemoryBoundaryCheck} {FastAddressCheck} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-40 | `i32.load`/`i64.load`/`f32.load`/`f64.load` | メモリ確保済み、境界内アドレス | 実行 | 各幅で正しくロードされる。事前に境界チェック(比較+トラップ)を実施 | {MemoryBoundaryCheck} |
| TEST-WASM-41 | `i32.load8_s/u`, `load16_s/u` | 同上 | 実行 | 符号/ゼロ拡張が正しい | {MemoryBoundaryCheck} |
| TEST-WASM-42 | `i32.store`/`i64.store`/`f32.store`/`f64.store` | 同上 | 実行 | 各幅で正しくストア | {MemoryBoundaryCheck} |
| TEST-WASM-43 | `i32.store8`/`store16` | 同上 | 実行 | 指定幅のみ書き込む | {MemoryBoundaryCheck} |
| TEST-WASM-44 | 境界外アクセスのトラップ | `addr`がメモリ範囲外 | load/store実行 | 比較+トラップで即座に検出（黙って折り畳まない） | {MemoryBoundaryCheck} |
| TEST-WASM-45 | `memory.size` | - | 実行 | 現在のページ数(u32)を返す | {MemoryBoundaryCheck} |
| TEST-WASM-46 | `memory.grow` | 拡張要求ページ数 | 実行 | メモリ拡張後、旧ページ数を返す（ランタイムAPI呼出） | {MemoryBoundaryCheck}。[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) の `TEST-INTP-100`（vIRQ growth）で共有・非共有の両構成について、拡張前のページ数と上限到達後の `-1` を確認する |

### 整数算術・論理・比較
<!-- traceability: {RPN_ExpressionEvaluation} {Wasm32Only} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-50 | `i32.const`/`i64.const` | - | 実行 | 即値を正しくpush | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-51 | `i32.eqz`/`eq`/`ne`/`lt_s`/`lt_u`(以降gt/le/ge含む全10種) | 2値または1値 | 実行 | 比較結果(0/1)を返す。符号付き/符号なしを区別する | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-52 | `i32.clz`/`ctz`/`popcnt` | 既知のビットパターン | 実行 | 正しいビットカウント | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-53 | `i32.add`/`sub`/`mul` | - | 実行 | 32bitラップアラウンド | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-54 | 整数除算・剰余のゼロ除算トラップ | i32/i64の`div_s`、`div_u`、`rem_s`、`rem_u`、除数0 | Fireballとwasmtimeで同じ命令列を実行する | Fireballは`INTEGER_DIVIDE_BY_ZERO`、wasmtimeは`INTEGER_DIVISION_BY_ZERO`を返す。Fireballは成功結果を公開しない | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-55 | `i32.and`/`or`/`xor`/`shl`/`shr_s`/`shr_u` | - | 実行 | ビット演算・シフトが正しい。i32のシフト量は下位5 bitだけを使う | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-56 | `i32.rotl`/`rotr` | - | 実行 | 左右循環シフトのWASM意味論に従う | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-57 | 符号付き整数除算のoverflow | i32/i64の最小値を-1で除算する | Fireballとwasmtimeで同じ命令列を実行する | 両エンジンが`INTEGER_OVERFLOW`を返す。ゼロ除算と区別し、Fireballは成功結果を公開しない | wasm_instruction_set.md (Integer Arithmetic) |
| TEST-WASM-58 | NaNから整数への非飽和変換 | `i32.trunc_f64_s`の入力がNaNである | Fireballとwasmtimeで同じ命令列を実行する | Fireballは`INVALID_CONVERSION`、wasmtimeは`BAD_CONVERSION_TO_INTEGER`を返す。Fireballは成功結果を公開しない | wasm_instruction_set.md (Integer Arithmetic) |

### 選択された`0xFC`命令 ({WasmFCSubset})
<!-- traceability: {WasmFCSubset} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-WASM-60 | `0xFC` 副命令の復号 | RPN 有効・無効 | 0〜12、127、255、下位バイトが対応番号になる 256・266・267、u32 最大値、不正 LEB128 をロードする | 0〜7、10、11 のみを受理する。到達不能な区間でも未対応番号と不正な符号化をロード時に拒否する | `{WasmFCSubset}`、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-WASM-61 | 飽和変換のNaN・無限大 | f32/f64のNaN、`+∞`、`-∞` | 8変換命令を実行 | NaNは0、正の無限大は整数上限、負の無限大はsigned下限またはunsigned 0。変換trapなし | `{WasmFCSubset}` [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Saturating conversions` |
| TEST-WASM-62 | 飽和変換のsigned境界 | i32/i64 signed変換先の下限・上限および隣接値 | f32/f64から実行 | 0方向への切り捨て後にsigned範囲へ収まり、範囲外値は下限/上限へ飽和 | `{WasmFCSubset}`、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Saturation trace` |
| TEST-WASM-63 | 飽和変換のunsigned境界 | i32/i64 unsigned変換先、負の小数を含む | f32/f64から実行 | 負の値は0方向切捨て後に0、上限超過はunsigned最大値へ飽和 | `{WasmFCSubset}`、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Saturation trace` |
| TEST-WASM-64 | Interpreter/JIT間の飽和変換一致 | 同一の変換命令列 | InterpreterとJIT有効構成で実行 | 8命令の結果ビット幅、NaN、境界値が一致する。未実装JIT命令はInterpreterへ委譲する | `{WasmFCSubset}` `{JIT_RuntimeAPI}`、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Saturation trace` |
| TEST-WASM-70 | `memory.copy`の重複領域 | 同一memory内で前方・後方重複、完全一致 | copy実行後に全byteを比較 | memmove意味論でコピー元の元データと一致し、vDMAを起動しない | `{WasmFCSubset}` `{vDMA}` [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Linear RAM copy and fill` |
| TEST-WASM-71 | `memory.copy`の非重複領域とゼロ長 | 有効な範囲、境界ちょうどのゼロ長範囲 | copy実行 | byte列が一致する。`len == 0`は範囲内offsetで無変更・DMAなし | `{WasmFCSubset}` |
| TEST-WASM-72 | `memory.copy`の両範囲境界 | sourceまたはdestinationが終端を超える。ゼロ長でoffsetが終端より大きい場合も含む | copy実行 | WASM memory trapとなり、宛先を含むメモリに部分更新がない | `{WasmFCSubset}` `{MemoryBoundaryCheck}` [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Linear RAM copy and fill` |
| TEST-WASM-73 | `memory.fill`の値と範囲 | byteパターン`0x00`、`0xFF`、`-1`、複数上位bitを持つvalue | fill実行 | i32のbit pattern下位8 bitだけが指定範囲へ書かれ、範囲外はtrap、vDMAは使わない | `{WasmFCSubset}` [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) の `Linear RAM copy and fill` |
| TEST-WASM-74 | `memory.copy`/`fill`のmemory index | index 0および非ゼロ即値 | モジュールをロード | index 0だけ受理し、非ゼロindexは単一メモリ仕様によりロード時拒否 | `{WasmFCSubset}`。[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `Bulk immediate isolation` は有効な3引数を与えた copy (0,0)・(1,0)・(0,1) と fill 0・1 をホスト Wasm と比較。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `WasmInterpreter executes 0xFC saturating trunc, memory.copy, and memory.fill accurately` は正常系を実行 |

## 3. テスト検証実績と網羅状況

命令の検証範囲を、結果を観測する時点で分ける。

- 受理前に `TEST-WASM-01..TEST-WASM-06` の非対応機能を拒否できるか確認する。
- `TEST-WASM-11`、`TEST-WASM-14..TEST-WASM-15` では次の実行位置、`TEST-WASM-20..TEST-WASM-22`、`TEST-WASM-31` では値の並びとグローバルの更新を追う。
- `TEST-WASM-41`、`TEST-WASM-43`、`TEST-WASM-45..TEST-WASM-46` はアクセス幅とページ数、`TEST-WASM-50..TEST-WASM-51`、`TEST-WASM-55` は演算後のビット列で照合する。
- `TEST-WASM-60..TEST-WASM-64` はデコードと飽和変換の境界、`TEST-WASM-70..TEST-WASM-74` は一括操作前後のメモリ全体を照合する。

- 仕様書に定義された各テストケース（不変条件・境界条件・エラー処理）の検証手順と期待結果を定義。

### 未対応機能と不正な符号化の観測

[wasm_instruction_set.md](docs/specs/wasm_instruction_set.md) §2 の期待値と [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) §4.3 の復旧指定を照合する。ホストの WebAssembly.Module は入力の妥当性だけを判定する。RPN 有無の両方で、完全な拡張と不正な対照の理由を区別し、アリーナ復元、候補非公開、同じ PC からの旧ゲスト再開を確認する。

- **TEST-WASM-01**　[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) の `TEST-WASM-01` は 32 bit 版と比較し、最小値欠落、上下限逆転、64 bit LEB128 の桁あふれも検査する。
- **TEST-WASM-02**　[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) の `TEST-WASM-02` は定数、ロード、レーン命令を短い即値・予約値などと区別する。
- **TEST-WASM-03**　[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) の `TEST-WASM-03` は共有宣言の最大値、fence の予約値、atomic load の整列を検査する。共有宣言での拒否は命令検査に数えない。

### 差分試験の契約と観測

| 仕様契約 | 具体的な範囲とオラクル |
| :--- | :--- |
| TEST-WASM-52..TEST-WASM-54, TEST-WASM-56 | 既存11入力を維持する。正常値とゼロ除算の具体理由をwasmtimeと比較する |
| `TEST-WASM-54` | 2整数幅×4除算・剰余形式の8組を全数実行する |
| `TEST-WASM-57` | i32/i64の2境界を実行する |
| TEST-WASM-10, TEST-WASM-58 | unreachableとNaN変換の2原因を区別する |
| TEST-WASM-40, TEST-WASM-42, TEST-WASM-44 | 1ページmemoryのload/store×4アドレスを全数実行する。65532は最終有効word、65533はword途中の越境、65536は先頭が境界外、0x7FFFFFFFは通常領域の上端である。全メモリbyteをwasmtimeと比較し、不正storeの部分更新を検出する |
| 浮動小数点意味論 | f32の13入力、f64の8入力を維持する。符号付きゼロはbit pattern、NaNは分類で比較する |
| TEST-WASM-12, TEST-WASM-13, TEST-WASM-30 | Collatzの入力6、1、27の3例を維持し、最終値をwasmtimeと比較する |

この差分試験は列挙した契約の部分検証である。表に紐付けたケース全体の網羅を主張しない。行・分岐カバレッジ率は受入れ条件に使わない。

2026-10-01に旧ホスト実行環境で差分試験を実行し、24件PASS、FAIL 0件、SKIP 0件を確認した。

試験プロセス内だけでゼロ除算の結果を変更する2変異を実行した。無関係な`AssertionError`への置換は、例外を成功扱いせずFAIL 1件となった。trap理由を`INTEGER_OVERFLOW`へ変更する変異は、期待した`INTEGER_DIVIDE_BY_ZERO`との不一致でFAIL 1件となった。製品ソースは変更していない。

### TS の差分試験と副作用の観測

[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) は TEST-WASM-54・57 の整数除算と剰余、61〜64 の飽和変換の代表入力を Node.js の WebAssembly と比較する。全 8 変換で NaN と正負の無限大を含める。

TEST-WASM-62〜64 は [Saturation.lean](experiments/lean4/Fireball/Wasm/Saturation.lean) の `evalFcSat` に対応する上下限と、入力精度ごとの隣接値を含める。生の f32・f64 の期待値は Node.js の WebAssembly で求める。変換を 1 命令だけ含むループをコンパイルした後、結果ローカルを期待値のビット反転で初期化し、各入力を 1 周だけ実行する。JIT が対象 PC を越えて戻った時点の 32・64 bit と、Interpreter と JIT の返却値を照合する。全 8 命令が JIT 実行対象で、未実装命令の委譲はこの試験では発生しない。

TEST-WASM-70・72・73 はゲスト命令を実行し、操作前のコピーから作った期待値と RAM 全体を比較する。コピー元と先の両方で、長さ 0 でも終端を超える場合はトラップと全域の保存を確認する。線形メモリ内の操作では転送 0 回、同じ計数器で SHM 宛てのコピーは 1 回となる。

## 4. 未検証・スコープ外

- ARMv8-M向け物理命令列、ABI、メモリ保護、実機の受け入れ条件はTBDである。ホスト上の意味論・実装結果から推定しない。
- f32/f64の全演算子の個別テスト網羅は本書では定義しない。WASM意味論の詳細は [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md) を参照する。
- この差分試験は全WASM opcode、全値、全制御履歴、JIT生成コードを網羅しない。
- `0x80000000`以上のFireball固有VMMIO領域はwasmtimeと意味論が異なるため、この差分試験の対象外である。
- NaN payloadの一致、浮動小数点から整数への全境界変換、間接callの全trap理由は、この差分試験では未検証である。
