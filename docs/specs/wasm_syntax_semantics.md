# WASM 構文論・意味論および導出主張仕様書 (WASM Syntax, Semantics & Formal Claims)
<!-- evidence:
     test: docs/qa/specs/wasm_instruction_set_test_spec.md
-->

## 0. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} {META_SpecificationFirst} {Wasm32Only} {WasmFCSubset} -->

本書は、複数コンポーネントが横断参照する横串物理仕様（`docs/specs/`）に分類される。位置づけの正本は [`document_structure.md`](docs/architecture/document_structure.md) である。

本書は、WebAssembly 公式仕様と Fireball 固有制約の交差から導出される形式検証上の主張と、本番 C23/C++23 コード実装前に Lean 4 で証明すべき定理を定義する。厳密な抽象構文、型付け規則、および小ステップ簡約規則の本体は、外部正本である [`wasm-1.0`](third_party/wasm-spec/specification/wasm-1.0/) および [`wasm-2.0`](third_party/wasm-spec/specification/wasm-2.0/) の SpecTec 定義を参照し、本書へ規則表を重複展開しない。対応命令一覧と非サポート機能は [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md) を正本とする。

---

## 1. 形式化方針と検証手段の役割分担
<!-- traceability: {META_SpecificationFirst} {ThreadedInterpreter} {RPN_ExpressionEvaluation} -->

Fireball の開発プロセスでは、本番 C23/C++23 コードの実装に先立ち、構造・意味論・算術・メモリ安全性に関する仕様と証明を Lean 4 で確立する。Lean 4 定義は Mathlib 非依存・標準公理のみを用い、`sorry` を禁止する。

- **Lean 4 が証明を担う対象**: 部分集合の構文復号、型健全性、小ステップ操作的意味論と Fireball 実行表現の同値性、RPN 式変換の意味保存、導出された公理的契約（Pre / Post 条件）、およびメモリ境界安全性とする。
- **`pyModelChecking` が補完する範囲**: 制御フロー深さ、バルクメモリ状態、間接呼出し手順、ローダ状態機械等の既存モデルは、各所有文書の対応節で現状の境界主張を検査する。並行性・活性の最終的なモデル検査は、スケジューラ、IPC、割り込み境界、サービス障害隔離の 4 領域に集中する。
- **テストと参照オラクル**: 個別命令の具体境界や `wasmtime` との差分照合は [`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md) および TS 参照実装（`experiments/tssim/`）の実行テストで確認する。

---

## 2. 構文論・バイナリ復号と部分集合制約から導出される主張
<!-- traceability: {Wasm32Only} {WasmFCSubset} {ROMParsing} {GLOBAL_StrictMemoryLimit} -->

WebAssembly バイナリ文法と抽象構文の正本は、wasm-1.0 の [`1-syntax.spectec`](third_party/wasm-spec/specification/wasm-1.0/1-syntax.spectec) と [`A-binary.spectec`](third_party/wasm-spec/specification/wasm-1.0/A-binary.spectec)、および wasm-2.0 の [`A-binary.spectec`](third_party/wasm-spec/specification/wasm-2.0/A-binary.spectec) である。Fireball は `{Wasm32Only}`、`{WasmFCSubset}`、および静的容量上限の制約を組み合わせ、次の主張を導出する。

### 2.1 検証対象の主張（構文・復号）

1. **主張 S1（バイナリ復号の無曖昧性と単一メモリ固定）**: 任意の有効バイト列に対する抽象構文への復号は一意である。モジュールごとにメモリ索引とテーブル索引は `0` のみを受理し、`memory.copy` および `memory.fill` の非ゼロメモリ索引はロード時に拒否する。
2. **主張 S2（可変長表現および命令幅の上界保証）**: 32-bit LEB128 は最大 5 バイト、64-bit LEB128 は最大 10 バイトを超えるエンコードを即時拒否する。注釈プールの `instruction_width` 表現に合わせて、1 命令長は 255 バイトを上限とし、超過入力は `ERR_WASM_UNSUPPORTED_FEATURE` で拒否する。
3. **主張 S3（非サポート拡張の静的排除）**: Wasm64、SIMD（`0xFD`）、Threads（`0xFE`）、参照型・GC、例外処理、末尾呼出し、および `0xFC` 非対象サブオペコードを含むバイナリは、実行へ到達する前にロード段階で確実に拒否する。
4. **主張 S4（ゼロコピー索引と静的容量境界の無破綻）**: モジュール内の型・関数・グローバル・テーブル・メモリ・要素・データ・制御ネスト・オペランド数・ブロック総数は [`system_config.md`](docs/components/tier1_core/system_config.md) の上限内で管理する。ROM 上の元バイトコードは書き換えず、参照ビューによって復号する。

### 2.2 導出に必要な定理（Lean 4 対象）

- **部分集合復号の決定性と単射性**: Fireball 受理文法上の正当なバイト列から部分集合抽象構文への復号関数が全単射かつ全決定可能であること。
- **非対象構文の排他性**: `{Wasm32Only}` と `{WasmFCSubset}` の補集合に属するバイト列または非ゼロ索引に対して、復号器が例外なく拒否結果を返し、実行可能モジュール状態を生成しないこと。
- **固定容量表現の無オーバーフロー性**: ローダ規定の最大件数および最大ネスト深さのもとで、ブロック索引（`u16`）、命令幅（`u8`）、フレームオフセット（14-bit）の符号化が一切の切り詰めや桁溢れを起こさないこと。

---

## 3. 静的型付け（バリデーション）と型健全性から導出される主張
<!-- traceability: {LightweightVerifier} {LoaderRollbackOnFailure} {Loader_BasicBlockIndex} -->

型付け規則と健全性不変条件の正本は、wasm-1.0 の [`6-typing.spectec`](third_party/wasm-spec/specification/wasm-1.0/6-typing.spectec)、[`9-module.spectec`](third_party/wasm-spec/specification/wasm-1.0/9-module.spectec)、[`B-soundness.spectec`](third_party/wasm-spec/specification/wasm-1.0/B-soundness.spectec)、および wasm-2.0 の [`6-typing.spectec`](third_party/wasm-spec/specification/wasm-2.0/6-typing.spectec) である。

ターゲット MCU 上の軽量ローダは事前型検証済み WASM 入力（オフラインまたはホスト側検証済み）を前提とし、オンデバイスでの完全な多相型推論は行わない。一方で、形式意味論としては型健全性述語 `Func_ok` / `Module_ok` の成立を前件に置き、ターゲット実行系の安全性と整合させる。

### 3.1 検証対象の主張（型付け・健全性）

1. **主張 T1（スタック幅・深さ確定と型整合前提）**: 型規則 `Instr_ok` / `Instrs_ok` を満たす入力において、すべての命令境界および分岐先のオペランドスタック高さと各値語幅（1 語または 2 語）は一意に確定する。オンデバイスローダは語幅・深さ追跡により `entry_stack_words`、`result_words`、および容量上限（`FB_CONF_MAX_VALUE_STACK` / `FB_CONF_MAX_NESTING_DEPTH`）を確定・検査する。
2. **主張 T2（モジュール索引閉包と定数式制約）**: 型索引、関数索引、ローカル・グローバル索引、要素・データ定義の参照先はすべて定義域内にある。グローバルやデータオフセットの初期化式は `Expr_ok_const`（`const` と `global.get` のみ）に従う。事前型検証（`Module_ok` / `Func_ok`）で索引の範囲と書込み可否を保証する。さらに [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の注釈生成時にローカル・グローバルの参照先を解決し、範囲外の番号と不変グローバルへの `global.set` を拒否する。実行時にこの解決を繰り返さない。
3. **主張 T3（型健全性: Progress と Preservation）**: 健全性述語 `Config_ok` を満たす実行構成は、最終値列または `TRAP` に到達しているか、必ず次の実行状態へ 1 ステップ簡約できる（Progress）。簡約後の状態も結果型を保ち、ストアは単調拡張関係 `Extend_store` を満たす（Preservation）。
4. **主張 T4（未検証実行の禁止と拒否時ロールバック）**: ローダ軽量検証（構造・部分集合・容量・注釈構築）を通過していないモジュールはいかなる実行状態にも入らない。検証失敗時は、バンプアロケータとランタイム状態をロード開始前の基準位置へ完全に巻き戻し、部分確保を残さない。

### 3.2 導出に必要な定理（Lean 4 対象）

- **事前型整合入力に対する幅・深さ抽出の健全性**: `Func_ok` / `Expr_ok` を満たす部分集合入力に対し、ローダの軽量 1 パス走査が正確な `entry_stack_words`、`drop`/`select` 幅、分岐復元語数、および注釈レコードを算出すること。
- **部分集合命令群の Progress および Preservation**: Fireball 対象 AST 上で、型付けられた実行構成が型不一致やスタック欠損による未定義停止を起こさず、値型およびストア整合性を保存すること。
- **検証失敗時ロールバック完全性**: 任意の失敗点におけるアリーナ巻き戻し後、有効モジュール集合および利用可能メモリ残量がロード直前と完全に一致すること。

---

## 4. 小ステップ操作的意味論と Fireball 実行モデルの等価性主張

小ステップ簡約と数値演算の正本は、wasm-1.0 の [`8-reduction.spectec`](third_party/wasm-spec/specification/wasm-1.0/8-reduction.spectec) と [`3-numerics.spectec`](third_party/wasm-spec/specification/wasm-1.0/3-numerics.spectec)、および wasm-2.0 の [`8-reduction.spectec`](third_party/wasm-spec/specification/wasm-2.0/8-reduction.spectec) である。

### 4.1 制御フローと事前解決注釈の意味保存
<!-- traceability: {ThreadedInterpreter} {DirectBytecodeExecution} {Loader_BasicBlockIndex} {StaticIfFalseEdge} -->

1. **主張 E1（ラベル巻き戻しと継続遷移の等価性）**: `block`・`loop`・`if`・`else`・`end` と分岐命令（`br`・`br_if`・`br_table`・`return`）の遷移結果は、[`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) が定める基本ブロック遷移および 遷移先の入口高さと保持語数によるスタック復元と一致する。
2. **主張 E2（静的ターゲット解決と実行時フレーム省略）**: 実行系は実行時に動的制御ラベルフレームを生成せず、ロード時に確定した継続先ブロック索引、ループ本体先頭索引、および `if` の `else` / 継続ブロック索引のみへ遷移する。
3. **主張 E3（ラベルスタック境界保証）**: 検証済みモジュール実行中、`end` による制御フレームのアンダーフローおよび宣言深度外のラベル参照は決して発生しない。

- **導出に必要な定理（Lean 4 対象）**: `LABEL_` 構造を持つ公式小ステップ簡約系と、基本ブロック＋継続注釈プール＋`execution_context.rel` で表された Fireball 遷移系との間の**前方シミュレーションおよび双模倣定理**。

### 4.2 分離記憶モデル（オペランド・ローカル・呼出し記述子）
<!-- traceability: {InterpreterContextStackless} {WasmCodeSectionPC} -->

1. **主張 M1（非別名性と境界独立性）**: 共有オペランドスタック、ローカル値領域、関数呼出しフレーム記述子領域は論理的に分離され、ある領域の伸縮や書換えが他領域の値を破壊しない。
2. **主張 M2（関数呼出しと復帰の値幅保存）**: `call`・`return`・関数末尾 `end` の前後で、`FRAME_` 規則が定める引数コピーと返却値 `val^n` が、1 語値および 2 語値を崩さずに呼び出し元のオペランド頂上へ復元される。

- **導出に必要な定理（Lean 4 対象）**: 抽象 `FRAME_`＋スタック簡約と、分離アドレス空間・フレームオフセット表現間の**状態抽象化関係およびフレーム復帰不変条件定理**。

### 4.3 間接呼出し `call_indirect` の動的型検査
<!-- traceability: {ThreadedInterpreter} {InterpreterContextStackless} -->

1. **主張 C1（選択要素限定の型列照合）**: `call_indirect` は実行時にインデックスで選んだテーブル要素の期待型列と実態型列のみを比較し、同一テーブル内の異型要素の存在自体は許容する。異なる型定義索引であっても引数型列と結果型列が一致すれば適合とみなす。
2. **主張 C2（拒否時の本体未実行と即座のトラップ）**: テーブル範囲外、未初期化スロット、または型不一致の場合は、対象関数本体やホストコールバックを一切実行せず `TRAP` へ遷移する。

- **導出に必要な定理（Lean 4 対象）**: `Step_read/call_indirect-call` と `call_indirect-trap` の条件排他性、ならびに拒否経路におけるストア・ローカル・スタックの無副作用性定理。

### 4.4 RPN 式評価の意味保存とトラップ位置一致
<!-- traceability: {RPN_ExpressionEvaluation} {DirectBytecodeExecution} {StaticControlAnnotation} -->

1. **主張 R1（RPN 式評価および JIT 直接コンパイルの段階的等価性）**: [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) が定義する RPN 式（全 136 演算命令 `0x45..0xC4` / `0xFC 0..7`、全定数・1 語/2 語ローカル先頭、プログラム順保留被演算子、18 種の特化形、汎用数値/飽和変換要素、および `END` / `END_TEE` / `END_STACK` / `STACK_TAIL` 終端）の Tier 2 直接評価効果、および Tier 3 JIT がインライン RPN 注釈列（`interpreter_annotation_pool`）から直接コンパイルした命令列の実行効果は、対象 WASM 命令列を公式小ステップ規則で順次実行した結果と完全に一致する。
2. **主張 R2（算術トラップ発生点と状態の保存）**: RPN 式内部の trap 対象命令（`i32`/`i64` の `div_s` / `div_u` / `rem_s` / `rem_u`、および非飽和 `trunc`）でトラップ条件が成立した場合、直ちに `TRAP` を発生させて式の残余演算や終端 `local.set` / `local.tee` を実行しない。さらに注釈に記録された先頭からのバイト差分 `ip_delta`（`u8`）から、元 WASM 命令の PC を一意に特定できる。
3. **主張 R3（非干渉・基本ブロック完結条件）**: RPN 式は基本ブロック境界を跨がず、式の一時値と保留被演算子は VM 値スタック下位の既存値を上書きしない。

- **導出に必要な定理（Lean 4 対象）**: ブロック内 WASM 部分列から RPN 式プログラムへの変換と実行器意味論に対する**コンパイラ正当性（RPN 双模倣）定理**、汎用数値/飽和変換・2 語値の保存、および `div`/`rem`/`trunc` トラップ発生命令オフセット一致定理。

### 4.5 数値演算および飽和浮動小数点→整数変換
<!-- traceability: {WasmFCSubset} {JIT_RuntimeAPI} -->

1. **主張 N1（整数演算の剰余環定義と決定的トラップ）**: `i32` / `i64` の加減乗算とビット・シフト演算（シフト量は型幅の剰余ビットを使用）は SpecTec の数値定義に従いラップアラウンドする。ゼロ除算、符号付き除算の最小値オーバーフロー（`INT_MIN / -1`）、および非飽和変換 `trunc` への NaN・範囲外入力は決定的かつ即座に `TRAP` とする。
2. **主張 N2（`0xFC 0..7` 飽和変換の全定義性）**: 浮動小数点有効時、飽和型浮動小数点→整数変換 8 命令は任意の IEEE 754 入力で全域定義され、例外や `TRAP` を発生させない。NaN は `0`、正負無限大および超過値は符号性に応じた対象範囲の両端値へ飽和し、非整数値は 0 方向切り捨て後に飽和する。
3. **主張 N3（共通意味論契約）**: Interpreter と JIT（および JIT からの Runtime API 委譲経路）は、同一構成で受理したすべての数値・比較・変換命令について同一のビット列または同一のトラップ原因を生成する。

**浮動小数点の構成**　`STRICT` は f32・f64 の乗算と加算を元の順序でそれぞれの型に丸める。`FAST` は標準 WASM と結果が異なり得る明示選択の拡張である。同じ基本ブロックで同じ型のローカルを使う次の連続 6 命令に限り、積と和を一度だけ最近接偶数丸めする。

- `local.get a, local.get b, mul, local.get c, add, local.set c`
- `local.get c, local.get a, local.get b, mul, add, local.set c`

積の段階でオーバーフローやアンダーフローを確定しない。式の再結合、非正規化数のゼロ化、他の演算の丸め変更は許さない。RPN の有無や実行エンジンによって丸めを変えない。`DISABLED` は浮動小数点型・命令を含むモジュールを受理しない。

- **導出に必要な定理（Lean 4 対象）**: SpecTec の `$binop_` / `$cvtop__` / `$lcvtop__`（`TRUNC_SAT` / `EXTEND`）関数と、C23/C++23 ハンドラ仕様（UB 回避の符号なし演算・飽和判定不等式）間の**算術意味保存定理**。

### 4.6 単一リニアメモリ・Bulk Memory・vMMIO 境界モデル
<!-- traceability: {Wasm32Only} {WasmFCSubset} {MemoryBoundaryCheck} {FastAddressCheck} {vDMA} {vMMIO_TrapAndEmulate} -->

1. **主張 L1（加算オーバーフロー回避境界検査と原子性）**: すべてのリニアメモリアクセス（`load` / `store` / `memory.copy` / `memory.fill`）は、32-bit 加算ラップアラウンドを起こさない形式で `[addr + offset, addr + offset + size)` の範囲検査を事前に完了する。境界外時は対象メモリを 1 バイトも部分変更せずに `TRAP` とする（`memory.copy` / `memory.fill` は `len == 0` でも端点を検査する）。
2. **主張 L2（`memory.copy` の `memmove` 意味論と領域分岐）**: 転送元と転送先の両端点がリニアメモリ空間（Bit 31 == 0）にある場合、領域重複時を含め元のデータを破壊しない `memmove` 意味論を CPU 上で完結させ、vDMA を使用しない。少なくとも一方が認可済み vMMIO（Bit 31 == 1 かつ `FC=13..15`）である場合は内部 vDMA 経路を用い、両端点検査、転送完了、および CPU 可視化を確認するまでゲスト実行を再開しない。
3. **主張 L3（`memory.fill` の下位バイト性とCPU実行）**: `memory.fill` は全書き込み範囲を事前検証した上で、`value` の下位 8 ビットのみを用いて CPU で充填し、vDMA へ委譲しない。

- **導出に必要な定理（Lean 4 対象）**: 非ラップ境界不等式 `offset <= M` かつ `len <= M - offset` と `offset + len <= M` の数学的同値性、全負荷・全ストアにおけるエラー時ストア不変性（No Partial Mutation）、および重複方向別の `memmove` 領域保存定理。

---

## 5. 導出される公理的契約と関連仕様への接続
<!-- traceability: {META_SpecificationFirst} {JIT_RuntimeAPI} -->

Lean 4 で証明された小ステップ簡約規則および記憶表現不変条件から、各命令ハンドラおよびランタイム補助関数の公理的契約（Pre / Post 条件）を導出する。本番 C23/C++23 コードの実装とレビューは、この導出契約を事前条件・事後条件の正本として参照する。

| 対象領域 | 主たる関連仕様 | 形式証明 (Lean 4) / テスト仕様の対応 |
| :--- | :--- | :--- |
| モジュール復号・構成検証 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) | `experiments/lean4/`、[`runtime_loader_test_spec.md`](docs/qa/tier2_runtime/runtime_loader_test_spec.md) |
| 制御フロー・スタック・`call_indirect` | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、[`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md) | `experiments/lean4/`、[`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md)、[`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md) |
| 注釈プール・RPN 式変換 | [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)、[`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) | `experiments/lean4/`、[`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) |
| `0xFC` 飽和変換・Bulk Memory | [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md)、[`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md)、[`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) | `experiments/lean4/`、[`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)、[`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md) |

### 現行の形式証明ステータス（Lean 4 実体との対応）

| 主張ID | 現在の状態 | 正本・検証担当 |
| :--- | :--- | :--- |
| S1–S4（構文復号・部分集合排他・容量上界） | 受理命令・制限宣言の Lean 4 モデル + テストで確認 | [Link.lean](experiments/lean4/Fireball/Tier2/Loader/Link.lean) の `Opcode.accept_iff`、`body_iff`、`fc_annotation`、`limitsReason`、`extended_limits`、`extension_in_body` が復号済み命令集合と制限宣言の拒否条件を検証する（即値復号成功を前提）。実バイト列復号・セクション検査・ハンドラ表一致は [runtime_loader_test_spec.md](docs/qa/tier2_runtime/runtime_loader_test_spec.md) および [wasm_instruction_set_test_spec.md](docs/qa/specs/wasm_instruction_set_test_spec.md) のテストで確認する |
| T1–T4（型付け・Progress / Preservation） | テストで確認（局所性質は Lean 4 で検証） | `T1` の型付き `drop`/`select` 幅・結果は [Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean) `StackOp`、`T2` の 16 bit グローバル番号保存は [Layout.lean](experiments/lean4/Fireball/Tier2/Loader/Layout.lean) `GlobalSlot`、`T4` のアリーナ復元は [Memory.lean](experiments/lean4/Fireball/Tier1/Interface/Memory.lean) `Metadata.instance_fits`/`failed_restores` で検証する（事前型検証済み入力を前提）。多相検証・実実行 Progress/Preservation は実行テストで確認する |
| E1–E3（制御フロー・ラベル遷移・シミュレーション） | 遷移モデルの Lean 4 証明 + テストで確認 | 解決済み入口高さ・ブロック遷移を前提に、[Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) が `restore_base`, `taken`, `table_shared_width`, `table_jump`, `if_true_successor`, `if_false_target`, `else_successor`, `end_inside`, `end_boundary`, `end_function`, `false_fallthrough`, `loop_entry_once` を検証する。バイト列からの解決と `E3` 全体整合は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および [`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md)（TEST-WASM-12〜14）のテストで確認する |
| M1（分離記憶領域・`localOffsets` 非重複） | Lean 4 モデル + テストで確認 | `Tier2.disjoint_no_shared_addr`（非重複を前提）、`Tier2.entry_capacity_check_sound`（高さ上界を前提）、`Tier2.packOffsetsAux_pairwise`（`FORMAL-INTP-01`, `FORMAL-INTP-02`）で論理表現を検証し、実メモリ境界は実行テストで確認する |
| M2（`call` / `return` / `FRAME_` 復帰） | ワード列モデルを Lean 4 で検証 + テストで確認 | [Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean)（`GuestCall.argument_words`, `compact_return`, `restore_caller_bases`, `frame_roundtrip`, `resolve_packed_frame`）および [Frame.lean](experiments/lean4/Fireball/Tier2/Interpreter/Frame.lean)（`same_stack`, `imported_return`, `one_trap`）でワード列上の引数・復帰復元を検証する。公式 SpecTec `FRAME_` 小ステップ全体との接続と実呼出しは [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md)（TEST-INTP-103 等）のテストで確認する |
| C1–C2（`call_indirect` 動的型照合） | 抽象モデルを Lean 4 で検証 + テストで確認 | [Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean) の `callIndirect_calls_only_matching_sig`, `indirect_reject_preserves_state`（`FORMAL-INTP-03`）はセレクタ 1 語消費の局所モデル上で型一致と拒否時不変性を検証する（`SharedTable`・実引数・本体実行は未結合）。全体経路は実行テスト（TEST-WASM-15, TEST-INTP-78/95）で確認する |
| R1–R3（RPN 双模倣・`StencilOp` 低下・`div`/`rem` trap PC・非干渉） | 部分モデルの Lean 4 証明 + テストで確認 | [Rpn.lean](experiments/lean4/Fireball/Wasm/Rpn.lean)（`rpn_program_bisim`, `rpn_div_rem_trap_preserves_state_and_pc`, `rpn_elem_preserves_prefix`）・[Stencil.lean](experiments/lean4/Fireball/Wasm/Stencil.lean)（`jit_compile_rpn_equiv_eval`）・[Equivalence.lean](experiments/lean4/Fireball/Wasm/Equivalence.lean)（`rpn_jit_switching_preserves`）は復号済み `List RpnElem` と入力 `dist` を前提に、**i32 二項 25 / 単項 4 / 特化 18 形・1B メモリ・`.fcSatOp` 定数スタブ・トラップ時スタック非破壊保存** を検証する（`FORMAL-INTP-04`, `FORMAL-INTP-05`）。継続形連結・i64/f32/f64・非飽和 `trunc`・多バイトメモリ・プレーン/RPN 間のトラップ時 SP 一致・実機械語は TS 差分テスト（`TEST-RPN-01..17`）で確認する |
| N1, N3（整数・浮動小数点演算・共通意味論） | i32 モデルの Lean 4 検証 + テストで確認 | Lean 4 は `i32` 二項 25・単項 4（`div`/`rem` 含む）を扱い、実ビット列・浮動小数点丸め・64-bit 演算・`tssim` 3 エンジン一致は公式 spec 差分テスト（TEST-WASM-50〜58 等）で確認する |
| N2（`0xFC 0..7` 飽和変換の全定義性） | 抽象 `FloatClass` の Lean 4 証明 + テストで確認 | [Saturation.lean](experiments/lean4/Fireball/Wasm/Saturation.lean) の `evalFcSat_total`, `evalFcSat_nan_zero`, `truncSatS32_in_range`, `truncSatU32_in_range`, `truncSatS32_exact_in_range`, `truncSatU32_exact_in_range`, `clampSigned64_in_range`, `clampUnsigned64_in_range` は 0 方向切捨て済み `Int` 前提で範囲飽和を検証する。実 IEEE 754 丸め・境界変換は公式 spec テスト（TEST-WASM-60〜64）で確認する |
| L1（非ラップ境界検査・原子性） | 抽象境界の Lean 4 証明 + テストで確認 | [Memory.lean](experiments/lean4/Fireball/Wasm/Memory.lean)（`safeInBounds_iff_add_le`, `checkedStore_oob_no_mutation`, `checkedStore_preserves_length`）と [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)（`guestRam_never_aliases_vmmio`）は無制限 `Nat` と 1B/`List UInt8` 上で成立を示す（`FORMAL-VMMIO-01`, `FORMAL-VMMIO-02`）。実操作の幅別対応・部分更新禁止は実行テスト（TEST-WASM-40〜44, TEST-WASM-72）で確認する |
| L2–L3（`memmove` 重複・`memory.fill`） | テストで確認 | [`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md)（TEST-WASM-70〜74）および公式 spec テストで確認する |
