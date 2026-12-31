# WASM 命令セット物理仕様書 (Supported WASM Instruction Set)
<!-- evidence:
     test: docs/qa/specs/wasm_instruction_set_test_spec.md
-->

## 1. 概要と適用方針
<!-- traceability: {ThreadedInterpreter} {JIT_AssemblyStencilCodegen} {Wasm32Only} {WasmFCSubset} {META_ZeroCostAbstraction} {RPN_ExpressionEvaluation} -->
本仕様書は、wasm32単一リニアメモリのWASM Core 1.0 MVPを基礎とする。
符号拡張命令5種（`0xC0`〜`0xC4`）は、WASM 1.0 MVPの外の選択拡張として追加する。
`0xFC`のうち、飽和型浮動小数点→整数変換8命令と`memory.copy`/`memory.fill`だけを追加する。
本仕様書は、これらの追加を含む命令意味論とインタープリタ動作を定義する。その他の`0xFC`サブオペコードは非対応とする。ARMv8-M向けJITの物理命令列・レジスタ・ABI・メモリ保護方式はTBDとし、本書で確定しない。

Interpreter/JIT間の3論理引数契約とABIの正本は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を参照する。共有オペランドスタックを値の正本とし、TOS値を別途キャッシュしない。ARMv8-Mの論理引数の物理配置、callee-save規則、トレース境界同期はTBDとする。
構文論・型健全性・小ステップ操作的意味論の等価性から導出される形式主張と Lean 4 の証明義務は、[`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) を正本とする。

---

## 2. 非サポート機能 (Explicit Non-Goals)
<!-- traceability: {Wasm32Only} {WasmFCSubset} {GLOBAL_StrictMemoryLimit} -->
本プロジェクトのWASM Core 1.0 MVPと選択拡張の範囲を明確にする。以下の非サポート機能（Non-Goal）はロード段階で拒否する。対象プラットフォームのメモリ容量とは切り離して定める。

Wasm64 の limits、共有メモリ、SIMD（`0xFD`）、Atomics（`0xFE`）では、最初に検出した宣言または命令の符号化を検査し、必須フィールドが揃って値が構文の許容範囲内なら `ERR_WASM_UNSUPPORTED_FEATURE` として拒否する。予約値、フィールド欠落、桁あふれ、矛盾する上下限、未定義命令および非対象の `0xFC` サブオペコード等は不正バイナリ（`invalid_wasm_binary`）として拒否する。後続の構文やモジュール全体の型検証はこの判定に含めない。

- **Wasm64 / Memory64 / Table64**: 64-bit アドレス空間・テーブル（完全除外 ）。
- **SIMD / Vector (`0xFD` プレフィックス)**: 128-bit ベクトル命令（本実装の対象外）。
- **Threads / Atomics (`0xFE` プレフィックス)**: 共有メモリ・アトミック命令（CSP ランデブー通信で代替）。
- **Garbage Collection (GC) / Reference Types (`externref`, `funcref`)**: 動的GCヒープを排除。
- **Exception Handling (EH)**: テーブル駆動例外ハンドリング。
- **Tail Call Optimization (`return_call`, `return_call_indirect`)**: MVP 範囲外。
- **その他の`0xFC`命令**: `memory.init`、`data.drop`、table操作、および本書で列挙しない全サブオペコード。

---

## 3. WASMオプコード物理マトリクス

### 3.1 制御フロー命令 (Control Flow)
<!-- traceability: {ThreadedInterpreter} {JIT_RuntimeAPI} {ContextPointerRegister} -->

| Opcode | 命令名 | スタック遷移 | インタープリタ実装（継続渡し3論理引数） | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x00` | `unreachable` | `[t1*] -> [t2*]` | トラップハンドラへジャンプ | TBD | TBD |
| `0x01` | `nop` | `[] -> []` | `ip + 1` へ継続渡し | TBD | TBD |
| `0x02` | `block` | `[t1*] -> [t2*]` | 制御ブロックの復帰情報を記録 | TBD | TBD |
| `0x03` | `loop` | `[t1*] -> [t2*]` | ループ先頭 PC を記録してプッシュ | TBD | TBD |
| `0x04` | `if` | `[t1* i32] -> [t2*]` | 条件判定 $\to$ 偽なら else/end へ分岐 | TBD | TBD |
| `0x05` | `else` | — | 対応する end の直後へ無条件ジャンプ | TBD | TBD |
| `0x0B` | `end` | — | 制御ブロックの復帰情報を取り除く | TBD | TBD |
| `0x0C` | `br` | `[t1* t*] -> [t2*]` | 指定深度のラベルへ無条件ジャンプ | TBD | TBD |
| `0x0D` | `br_if` | `[t* i32] -> [t*]` | TOS $\ne 0$ ならラベルへジャンプ | TBD | TBD |
| `0x0E` | `br_table` | `[t1* t* i32] -> [t2*]` | テーブルインデックス分岐 | TBD | TBD |
| `0x0F` | `return` | `[t1* t*] -> [t2*]` | 結果値を呼出し元へ渡して関数から復帰する | TBD | TBD |
| `0x10` | `call` | `[t1*] -> [t2*]`| 関数呼出し記述子を積んで関数を呼び出す | TBD | TBD |
| `0x11` | `call_indirect`| `[t1* i32] -> [t2*]`| 関数テーブル照合 $\to$ 間接呼出 | TBD | TBD |

`call_indirect`は実行時に選択したテーブル要素だけを型照合する。
同じテーブルに異なるシグネチャの関数を格納してよい。
期待する型と選択先の引数型列・結果型列が異なる場合は、関数本体を実行せずtrapとする。
型の定義索引が異なっても、両型列が同じなら適合する。
テーブル範囲外と未初期化要素も実行時のtrapとする。
`call_indirect`が参照するリンク済みテーブルの要素は不変である。
根拠は[WebAssembly Core 1.0](https://webassembly.github.io/spec/versions/core/WebAssembly-1.0.pdf)の4.4.5である。

---

### 3.2 パラメトリック命令 (Parametric)
<!-- traceability: {ContextPointerRegister} -->

| Opcode | 命令名 | スタック遷移 | インタープリタ実装 | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x1A` | `drop` | `[t] -> []` | 注釈の値幅 w（1 または 2 語）に従い SP オフセットを w 減算 | TBD | TBD |
| `0x1B` | `select` | `[t, t, i32] -> [t]` | 条件に応じて 2 値から 1 つを選択 | TBD | TBD |

---

### 3.3 変数アクセス命令 (Variable Access)
<!-- traceability: {ContextPointerRegister} -->

| Opcode | 命令名 | スタック遷移 | インタープリタ実装 | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x20` | `local.get` | `[] -> [t]` | ローカル配列 `[local_base + idx]` をロード | TBD | TBD |
| `0x21` | `local.set` | `[t] -> []` | ローカル配列 `[local_base + idx]` へストア | TBD | TBD |
| `0x22` | `local.tee` | `[t] -> [t]` | ローカルへ保存しつつスタックに残す | TBD | TBD |
| `0x23` | `global.get` | `[] -> [t]` | モジュール実行情報のグローバル値配列から`idx`番目をロード | TBD | TBD |
| `0x24` | `global.set` | `[t] -> []` | グローバル配列へストア | TBD | TBD |

---

### 3.4 メモリアクセス命令 (Memory Access - 32-bit Linear Memory)
<!-- traceability: {MemoryBoundaryCheck} {FastAddressCheck} {PositionIndependentCode} -->

すべてのメモリアクセスはゲスト論理アドレスに対する境界検査を伴う。通常のリニアメモリおよび一般の `load`/`store` は実行時アライメント検査を行わず、静的レジスタ窓や固定幅パススルーデバイスへのアクセスのみ対象デバイスのアライメント規則も検査する（`memarg` のアライメントヒント自体はロード検証後に破棄する）。アクセス時は借用されたホスト基点へ検査済み論理アドレスを加える。ゲスト論理アドレスとホスト基点は異なる値である。

| Opcode | 命令名 | スタック遷移 | インタープリタ実装 | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x28` | `i32.load` | `[i32] -> [i32]` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 32-bit ロード | TBD | TBD |
| `0x29` | `i64.load` | `[i32] -> [i64]` | 開始・終端 (`addr+7`) の境界チェック（比較+トラップ） $\to$ 64-bit ロード | TBD | TBD |
| `0x2A` | `f32.load` | `[i32] -> [f32]` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 単精度ロード | TBD | TBD |
| `0x2B` | `f64.load` | `[i32] -> [f64]` | 開始・終端 (`addr+7`) の境界チェック（比較+トラップ） $\to$ 倍精度ロード | TBD | TBD |
| `0x2C` | `i32.load8_s`| `[i32] -> [i32]` | 境界チェック（比較+トラップ） $\to$ 符号拡張 8-bit ロード | TBD | TBD |
| `0x2D` | `i32.load8_u`| `[i32] -> [i32]` | 境界チェック（比較+トラップ） $\to$ ゼロ拡張 8-bit ロード | TBD | TBD |
| `0x2E` | `i32.load16_s`| `[i32] -> [i32]`| 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ 符号拡張 16-bit ロード | TBD | TBD |
| `0x2F` | `i32.load16_u`| `[i32] -> [i32]`| 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ ゼロ拡張 16-bit ロード | TBD | TBD |
| `0x30` | `i64.load8_s` | `[i32] -> [i64]` | 境界チェック（比較+トラップ） $\to$ 符号拡張 8-bit ロード | TBD | TBD |
| `0x31` | `i64.load8_u` | `[i32] -> [i64]` | 境界チェック（比較+トラップ） $\to$ ゼロ拡張 8-bit ロード | TBD | TBD |
| `0x32` | `i64.load16_s` | `[i32] -> [i64]` | 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ 符号拡張 16-bit ロード | TBD | TBD |
| `0x33` | `i64.load16_u` | `[i32] -> [i64]` | 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ ゼロ拡張 16-bit ロード | TBD | TBD |
| `0x34` | `i64.load32_s` | `[i32] -> [i64]` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 符号拡張 32-bit ロード | TBD | TBD |
| `0x35` | `i64.load32_u` | `[i32] -> [i64]` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ ゼロ拡張 32-bit ロード | TBD | TBD |
| `0x36` | `i32.store` | `[i32, i32] -> []` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 32-bit メモリストア | TBD | TBD |
| `0x37` | `i64.store` | `[i32, i64] -> []` | 開始・終端 (`addr+7`) の境界チェック（比較+トラップ） $\to$ 64-bit メモリストア | TBD | TBD |
| `0x38` | `f32.store` | `[i32, f32] -> []` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 単精度メモリストア | TBD | TBD |
| `0x39` | `f64.store` | `[i32, f64] -> []` | 開始・終端 (`addr+7`) の境界チェック（比較+トラップ） $\to$ 倍精度メモリストア | TBD | TBD |
| `0x3A` | `i32.store8` | `[i32, i32] -> []` | 境界チェック（比較+トラップ） $\to$ 8-bit メモリストア | TBD | TBD |
| `0x3B` | `i32.store16`| `[i32, i32] -> []` | 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ 16-bit メモリストア | TBD | TBD |
| `0x3C` | `i64.store8` | `[i32, i64] -> []` | 境界チェック（比較+トラップ） $\to$ 8-bit メモリストア | TBD | TBD |
| `0x3D` | `i64.store16` | `[i32, i64] -> []` | 開始・終端 (`addr+1`) の境界チェック（比較+トラップ） $\to$ 16-bit メモリストア | TBD | TBD |
| `0x3E` | `i64.store32` | `[i32, i64] -> []` | 開始・終端 (`addr+3`) の境界チェック（比較+トラップ） $\to$ 32-bit メモリストア | TBD | TBD |
| `0x3F` | `memory.size`| `[] -> [i32]` | 現在のリニアメモリページ数を返す | TBD | TBD |
| `0x40` | `memory.grow`| `[i32] -> [i32]` | リニアメモリ拡張 (ランタイムAPI呼出) | TBD | TBD |

### 3.4.1 選択された`0xFC`メモリ操作 ({WasmFCSubset})
<!-- traceability: {WasmFCSubset} {vDMA} {MemoryBoundaryCheck} -->

命令列では`0xFC`の後にサブオペコードを符号なしLEB128で置く。`memory.copy`は宛先・元のmemory index、`memory.fill`はmemory indexを即値として持ち、いずれも単一メモリのindex `0`だけを受理する。即値の省略、非ゼロindex、または不正LEB128はロード時エラーとする。

| Encoding | 命令名 | スタック遷移 | 意味論と実行経路 |
| :--- | :--- | :--- | :--- |
| `0xFC 0x0A` | `memory.copy` | `[i32 dst, i32 src, i32 len] -> []` | リニアアドレス同士はCPUでコピーする。片方以上がDYNAMIC・SHM・PASSTHROUGHなら内部vDMAへ委譲する。完了とCPU可視性の確認後に次命令へ進む。コピー結果はmemmove意味論を保つ。 |
| `0xFC 0x0B` | `memory.fill` | `[i32 dst, i32 value, i32 len] -> []` | 全範囲を先に検査し、`value`の下位8 bitでCPU書込みする。vDMAオフロードは行わない。 |

`dst`、`src`、`len`は符号なし32-bit値として扱う。Fireballアドレス空間でBit 31が`0`のコピー端点はリニアメモリのbyte offsetとし、`offset <= memory_size`かつ`len <= memory_size - offset`を加算オーバーフローなしで検査する。Bit 31が`1`の端点はFC=13（DYNAMIC）、FC=14（SHM）、FC=15（PASSTHROUGH）だけを受理し、他のFCはvMMIOアクセス違反とする。vMMIO端点のバルク対応、PTE、権限、所有権および範囲はvMMIO共通アクセスゲートで検査する。いずれかの端点が不正ならコピーを開始せず、対象メモリを部分変更しない。`len == 0`でも各端点を検査する。

リニアメモリ同士のコピーは重複時を含めてCPU memmoveで実行する。どちらか一方でもvMMIO端点を含む場合は内部vDMAサービスへ委譲する。サービスは両端点を検証してから転送し、コピー元の元データを保つ。転送完了とCPU可視性を確認してから次命令へ進む。

内部vDMA委譲はguest importの`fireball:host/vdma.start`やvMMIOレジスタを介さず、注入された線形メモリ一括コピーサービスを使う。転送は同期完了とし、転送先別の検査と完了条件は [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md) および [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) に従う。

---

### 3.5 整数算術・論理・比較命令 (Integer Arithmetic, Logic & Comparison)
<!-- traceability: {JIT_AssemblyStencilCodegen} {META_ZeroCostAbstraction} -->

| Opcode | 命令名 | スタック遷移 | インタープリタ実装 | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x41` | `i32.const` | `[] -> [i32]` | 即値を TOS へプッシュ | TBD | TBD |
| `0x42` | `i64.const` | `[] -> [i64]` | 64-bit 即値をプッシュ | TBD | TBD |
| `0x43` | `f32.const` | `[] -> [f32]` | 単精度即値をプッシュ | TBD | TBD |
| `0x44` | `f64.const` | `[] -> [f64]` | 倍精度即値をプッシュ | TBD | TBD |
| `0x45` | `i32.eqz` | `[i32] -> [i32]` | $x == 0$ 判定 | TBD | TBD |
| `0x46` | `i32.eq` | `[i32, i32] -> [i32]` | $a == b$ 判定 | TBD | TBD |
| `0x47` | `i32.ne` | `[i32, i32] -> [i32]` | $a \ne b$ 判定 | TBD | TBD |
| `0x48` | `i32.lt_s` | `[i32, i32] -> [i32]` | 符号付き $a < b$ | TBD | TBD |
| `0x49` | `i32.lt_u` | `[i32, i32] -> [i32]` | 符号なし $a < b$ | TBD | TBD |
| `0x4A` | `i32.gt_s` | `[i32, i32] -> [i32]` | 符号付き $a > b$ | TBD | TBD |
| `0x4B` | `i32.gt_u` | `[i32, i32] -> [i32]` | 符号なし $a > b$ | TBD | TBD |
| `0x4C` | `i32.le_s` | `[i32, i32] -> [i32]` | 符号付き $a \le b$ | TBD | TBD |
| `0x4D` | `i32.le_u` | `[i32, i32] -> [i32]` | 符号なし $a \le b$ | TBD | TBD |
| `0x4E` | `i32.ge_s` | `[i32, i32] -> [i32]` | 符号付き $a \ge b$ | TBD | TBD |
| `0x4F` | `i32.ge_u` | `[i32, i32] -> [i32]` | 符号なし $a \ge b$ | TBD | TBD |
| `0x67` | `i32.clz` | `[i32] -> [i32]` | 先頭連続ゼロビット数 | TBD | TBD |
| `0x68` | `i32.ctz` | `[i32] -> [i32]` | 末尾連続ゼロビット数 | TBD | TBD |
| `0x69` | `i32.popcnt`| `[i32] -> [i32]` | 立っているビット数 | TBD | TBD |
| `0x6A` | `i32.add` | `[i32, i32] -> [i32]` | 加算 | TBD | TBD |
| `0x6B` | `i32.sub` | `[i32, i32] -> [i32]` | 減算 | TBD | TBD |
| `0x6C` | `i32.mul` | `[i32, i32] -> [i32]` | 乗算 | TBD | TBD |
| `0x6D` | `i32.div_s` | `[i32, i32] -> [i32]` | 符号付き除算 (0除算トラップ)| TBD | TBD |
| `0x6E` | `i32.div_u` | `[i32, i32] -> [i32]` | 符号なし除算 (0除算トラップ)| TBD | TBD |
| `0x6F` | `i32.rem_s` | `[i32, i32] -> [i32]` | 符号付き剰余 (0除算トラップ)| TBD | TBD |
| `0x70` | `i32.rem_u` | `[i32, i32] -> [i32]` | 符号なし剰余 (0除算トラップ)| TBD | TBD |
| `0x71` | `i32.and` | `[i32, i32] -> [i32]` | ビット論理積 | TBD | TBD |
| `0x72` | `i32.or` | `[i32, i32] -> [i32]` | ビット論理和 | TBD | TBD |
| `0x73` | `i32.xor` | `[i32, i32] -> [i32]` | ビット排他論理和 | TBD | TBD |
| `0x74` | `i32.shl` | `[i32, i32] -> [i32]` | 左シフト | TBD | TBD |
| `0x75` | `i32.shr_s` | `[i32, i32] -> [i32]` | 算術右シフト | TBD | TBD |
| `0x76` | `i32.shr_u` | `[i32, i32] -> [i32]` | 論理右シフト | TBD | TBD |
| `0x77` | `i32.rotl` | `[i32, i32] -> [i32]` | 左循環シフト | TBD | TBD |
| `0x78` | `i32.rotr` | `[i32, i32] -> [i32]` | 右循環シフト | TBD | TBD |

---

### 3.6 64ビット整数・浮動小数点命令のRuntime API

浮動小数点の受理範囲と積和の丸めは [wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) §4.5 に従う。積和は既存命令列から生成し、ゲスト用 opcode は増やさない。
<!-- traceability: {JIT_RuntimeAPI} {ThreadedInterpreter} -->

インタープリタとJITは命令ごとのRuntime APIを使ってWASM演算意味論を実行する。API内部の命令選択やcompiler runtimeへの依存は対象ABIの実装詳細とする。JIT traceからAPI tableに登録されていない関数アドレスへ直接遷移する契約は設けない。ARMv8-Mでの64-bit整数・浮動小数点命令のlowering、FPU構成、compiler runtime依存はTBDである。

| Opcode 群 | カテゴリ / 代表命令名 | スタック遷移 | インタープリタ実装 | ARMv8-M JIT mapping (TBD) | ARMv8-M physical behavior (TBD) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x79`〜`0x7B` | **i64 単項・ビット演算** (`i64.clz`, `i64.ctz`, `i64.popcnt`) | `[i64] -> [i64]` | C++ `int64_t` / `libgcc` 呼び出し | TBD | TBD |
| `0x7C`〜`0x8A` | **i64 二項演算** (`i64.add`, `i64.sub`, `i64.mul`, `i64.div_s/u`, `i64.rem_s/u`, `i64.and/or/xor`, `i64.shl`, `i64.shr_s/u`, `i64.rotl/r`) | `[i64, i64] -> [i64]` | C++ `int64_t` / `libgcc` 呼び出し | TBD | TBD |
| `0x50` | **i64.eqz**（単項の比較） | `[i64] -> [i32]` | 64-bit 比較ハンドラ | TBD | TBD |
| `0x51`〜`0x5A` | **i64 比較命令** (`i64.eq`, `i64.ne`, `i64.lt_s/u`, `i64.gt_s/u`, `i64.le_s/u`, `i64.ge_s/u`) | `[i64, i64] -> [i32]` | 64-bit 比較ハンドラ | TBD | TBD |
| `0x5B`〜`0x60` | **f32 比較命令** (`f32.eq`, `f32.ne`, `f32.lt`, `f32.gt`, `f32.le`, `f32.ge`) | `[f32, f32] -> [i32]` | IEEE 754 準拠比較 | TBD | TBD |
| `0x61`〜`0x66` | **f64 比較命令** (`f64.eq`, `f64.ne`, `f64.lt`, `f64.gt`, `f64.le`, `f64.ge`) | `[f64, f64] -> [i32]` | IEEE 754 準拠比較 | TBD | TBD |
| `0x8B`〜`0x91` | **f32 単項** (`f32.abs`, `f32.neg`, `f32.ceil`, `f32.floor`, `f32.trunc`, `f32.nearest`, `f32.sqrt`) | `[f32] -> [f32]` | C++ `float` / ハードウェア FPU / soft-float | TBD | TBD |
| `0x92`〜`0x98` | **f32 二項演算** (`f32.add`, `f32.sub`, `f32.mul`, `f32.div`, `f32.min`, `f32.max`, `f32.copysign`) | `[f32, f32] -> [f32]` | C++ `float` / ハードウェア FPU / soft-float | TBD | TBD |
| `0x99`〜`0x9F` | **f64 単項** (`f64.abs`, `f64.neg`, `f64.ceil`, `f64.floor`, `f64.trunc`, `f64.nearest`, `f64.sqrt`) | `[f64] -> [f64]` | C++ `double` / `libgcc` soft-float | TBD | TBD |
| `0xA0`〜`0xA6` | **f64 二項演算** (`f64.add`, `f64.sub`, `f64.mul`, `f64.div`, `f64.min`, `f64.max`, `f64.copysign`) | `[f64, f64] -> [f64]` | C++ `double` / `libgcc` soft-float | TBD | TBD |
| `0xA7` | **i32.wrap_i64** | `[i64] -> [i32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xA8`〜`0xA9` | **i32.trunc_f32_s/u** | `[f32] -> [i32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xAA`〜`0xAB` | **i32.trunc_f64_s/u** | `[f64] -> [i32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xAC`〜`0xAD` | **i64.extend_i32_s/u** | `[i32] -> [i64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xAE`〜`0xAF` | **i64.trunc_f32_s/u** | `[f32] -> [i64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB0`〜`0xB1` | **i64.trunc_f64_s/u** | `[f64] -> [i64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB2`〜`0xB3` | **f32.convert_i32_s/u** | `[i32] -> [f32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB4`〜`0xB5` | **f32.convert_i64_s/u** | `[i64] -> [f32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB6` | **f32.demote_f64** | `[f64] -> [f32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB7`〜`0xB8` | **f64.convert_i32_s/u** | `[i32] -> [f64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xB9`〜`0xBA` | **f64.convert_i64_s/u** | `[i64] -> [f64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xBB` | **f64.promote_f32** | `[f32] -> [f64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xBC` | **i32.reinterpret_f32** | `[f32] -> [i32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xBD` | **i64.reinterpret_f64** | `[f64] -> [i64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xBE` | **f32.reinterpret_i32** | `[i32] -> [f32]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xBF` | **f64.reinterpret_i64** | `[i64] -> [f64]` | 型変換・ビット再解釈ハンドラ | TBD | TBD |
| `0xC0`〜`0xC1` | **i32 符号拡張** (`i32.extend8_s`, `i32.extend16_s`) | `[i32] -> [i32]` | 下位ビットを符号拡張する Runtime API | TBD | TBD |
| `0xC2`〜`0xC4` | **i64 符号拡張** (`i64.extend8_s`, `i64.extend16_s`, `i64.extend32_s`) | `[i64] -> [i64]` | 下位ビットを符号拡張する Runtime API | TBD | TBD |

### 3.7 飽和型浮動小数点→整数変換 ({WasmFCSubset})
<!-- traceability: {WasmFCSubset} {ThreadedInterpreter} {JIT_RuntimeAPI} -->

飽和変換は`0xFC` prefixのサブオペコード`0`〜`7`で符号化される。サブオペコードは符号なしLEB128としてデコードする。スタック上の浮動小数点値を整数へ変換して1値を置き換える。全命令で変換自体はtrapを発生させない。

| Subopcode | 命令名 | スタック遷移 | NaN | 有限値・無限大 |
| :---: | :--- | :--- | :--- | :--- |
| `0` | `i32.trunc_sat_f32_s` | `[f32] -> [i32]` | `0` | 0方向に切り捨て、signed 32-bit範囲へ飽和 |
| `1` | `i32.trunc_sat_f32_u` | `[f32] -> [i32]` | `0` | 0方向に切り捨て、unsigned 32-bit範囲へ飽和 |
| `2` | `i32.trunc_sat_f64_s` | `[f64] -> [i32]` | `0` | 0方向に切り捨て、signed 32-bit範囲へ飽和 |
| `3` | `i32.trunc_sat_f64_u` | `[f64] -> [i32]` | `0` | 0方向に切り捨て、unsigned 32-bit範囲へ飽和 |
| `4` | `i64.trunc_sat_f32_s` | `[f32] -> [i64]` | `0` | 0方向に切り捨て、signed 64-bit範囲へ飽和 |
| `5` | `i64.trunc_sat_f32_u` | `[f32] -> [i64]` | `0` | 0方向に切り捨て、unsigned 64-bit範囲へ飽和 |
| `6` | `i64.trunc_sat_f64_s` | `[f64] -> [i64]` | `0` | 0方向に切り捨て、signed 64-bit範囲へ飽和 |
| `7` | `i64.trunc_sat_f64_u` | `[f64] -> [i64]` | `0` | 0方向に切り捨て、unsigned 64-bit範囲へ飽和 |

signed変換の結果範囲は`[-2^(N-1), 2^(N-1)-1]`、unsigned変換の結果範囲は`[0, 2^N-1]`である。負の非整数値は0方向へ切り捨ててから範囲に収める（例: `-0.5`からunsignedへの変換結果は`0`）。`+∞`と上限超過値は整数上限、`-∞`と下限超過値は整数下限（unsignedでは`0`）となる。符号付き/符号なしは命令指定に従い、NaNのpayloadや浮動小数点例外状態は結果へ伝播しない。

本節のWASM規則はインタープリタとJITの共通契約である。JITが専用の正確な実装を持たない場合はインタープリタハンドラへ委譲する。

---

## 4. 形式検証・テスト仕様との対応

### 4.1 検証対象の主張と対応根拠
<!-- traceability: {Wasm32Only} {WasmFCSubset} {MemoryBoundaryCheck} {vDMA} -->

各主張の厳密な検証範囲は [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) §5 を正本とし、Lean 4 モデルと実行テストを組み合わせて確認する。

- **制御フロー境界**: `end` 命令の境界遷移および分岐命令のラベル復元・スタック維持は [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean)（`restore_base`, `taken`, `table_jump`, `end_inside`, `end_boundary`）で検証し、`end` アンダーフローや未宣言ラベル不在を含むブロック全体遷移は実行テスト（TEST-WASM-12〜TEST-WASM-14）で確認する。
- **Bulk Memory の非破壊性と vDMA 可視性**: 非ラップ境界判定と範囲外書込みの非破壊性は [Memory.lean](experiments/lean4/Fireball/Wasm/Memory.lean)（`safeInBounds_iff_add_le`, `checkedStore_oob_no_mutation`）および [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)（`bulk_oob_preserves_state`）で検証し、`memory.copy` の `memmove` 重複・`memory.fill`・vDMA 転送と CPU 可視化後再開は実行テスト（TEST-WASM-70〜TEST-WASM-74 および [`runtime_vmmio_test_spec.md`](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md)）で確認する。
- **`0xFC 0..7` 飽和変換の全定義性**: 抽象入力分類 `FloatClass`（0 方向切捨て済み整数を入力前提）上の全域定義性・NaN=0・値域飽和は [Saturation.lean](experiments/lean4/Fireball/Wasm/Saturation.lean)（`evalFcSat_total`, `evalFcSat_nan_zero`, `truncSatS32_in_range`, `truncSatU32_in_range`, `truncSatS32_exact_in_range`, `truncSatU32_exact_in_range`, `clampSigned64_in_range`, `clampUnsigned64_in_range`）で検証し、実 IEEE 754 ビット値からの変換・飽和は実行テスト（TEST-WASM-60〜TEST-WASM-64）で確認する。
- **間接呼出し `call_indirect`**: 選択要素のみの型列一致・拒否時の状態保存は [Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean)（`callIndirect_calls_only_matching_sig`, `indirect_reject_preserves_state`）で検証し、実テーブル走査・ホスト非呼出しは実行テスト（TEST-WASM-15）で確認する。
- **形式仕様・契約との接続**: 構文復号・型前提・小ステップ簡約との等価性・公理的契約は [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) を正本とする。

### 4.2 検証基盤との連携
制御フロー境界、Bulk Memory・vDMA、飽和変換、および `call_indirect` は、上節の `experiments/lean4/` のモデルと次節のテスト仕様で分担して確認する。

### 4.3 テスト仕様書との連携
対応するテスト仕様は [`wasm_instruction_set_test_spec.md`](docs/qa/specs/wasm_instruction_set_test_spec.md) である。全命令の具体値、`wasmtime` との差分オラクル比較、およびテストケース ID は同仕様を正本とする。

### 4.4 既知の制限・対象外
非サポート拡張、ARMv8-M 向け JIT lowering・物理レジスタ規約、および実機命令タイミングは本仕様の対象外または TBD とする。個別の IEEE 754 浮動小数点丸め、64-bit 演算、非飽和 `trunc`、および物理機械語エンコードは Lean 4 の数値モデル対象外（Lean 4 は `i32` 整数演算と抽象 `FloatClass` を扱う）とし、`wasmtime` との差分比較を含む実行テスト（TEST-WASM-50〜TEST-WASM-64 等）で確認する。
