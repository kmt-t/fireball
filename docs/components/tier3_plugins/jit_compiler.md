# JIT コンパイラ コンポーネント設計書 {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     implementation: experiments/tssim/src/tier3_plugins/jit/jit_compiler.ts
     benchmark: ../../../experiments/tssim/benchmarks/wasm_insn_bench.ts
     test: docs/qa/tier3_plugins/jit_compiler_test_spec.md
     test: docs/qa/specs/wasm_instruction_set_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {PositionIndependentCode} -->

JIT Compiler は、Tier 2 Interpreter の任意拡張として WASM 命令列をネイティブ機械語へ変換する Tier 3 コンポーネントである。

- **ビルド時ステンシル生成（`{JIT_AssemblyStencilCodegen}`）**: <!-- definition: {JIT_AssemblyStencilCodegen} --> ターゲット命令セットの操作・共通 trace 入口・共通 chain dispatcher を PIC アセンブリで定義し、ビルド時に機械語バイト列と symbol・分岐メタデータを配列へ抽出する。
- **実行時トレース合成（注釈 RPN 直接コンパイル）**: コンパイラはすべての演算部分（`0x45..0xC4`・`0xFC 0..7` の全 136 命令、全定数・ローカル先頭）およびメモリ `load`/`store`（`0x28..0x3E`、符号は RPN 設計書 §3.3 に従う）について元 WASM バイトコードを再復号せず、Tier 2 Loader が構築した単一フラット注釈プール（`interpreter_annotation_pool`、[`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)）の `rel` にヘッダレスでインライン配置された RPN 要素列（[`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) §3.3）を直接読み、操作ステンシルへ変換して終端の `u8 code_bytes` 分だけ元バイトコード範囲を進める（`has_rpn` フラグなし、途中・終端命令の個別注釈は省略済み）。非 RPN 命令（制御・`global.get/set`・`local.set/tee`・`memory.copy/fill/size/grow`）のみ固定長注釈から命令別ステンシルまたは Runtime API ステンシルへ lower し、成功接続スロットを連結して flat な trace body を生成する。`tssim` では `memory.copy` / `memory.fill` も両端点がリニアメモリ（Bit 31 == 0）内に収まる場合に限りインライン高速経路で処理し、境界外・vMMIO・SHM 端点のみ Runtime API へフォールバックする。
- **局所積和**　[rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §4.1 の 1 要素を元の 6 命令として数え、スタック型列を保存する。i32 は下位 32 ビット、STRICT は積と和の分離丸めを保つ。FAST は単一丸めを保証する積和命令または Runtime API に下げる。TS では融合の有無によらず f32・f64 の加算結果が NaN なら Interpreter と同じ正規 NaN に揃える。
- **浮動小数点定数**　[rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 の差分を現在の式先頭に加え、ROM からビット列を直接取得する。TS は opcode を含む 5 B または 9 B を生成コードに転記する。共通解析と命令変換はともに opcode に続く 1 B だけを消費する。
- **メモリオフセット**　型追跡とコード生成は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 の要素長と終端規則を共有する。復元した符号なし値を範囲検査・インライン命令・Runtime API に渡す。`ip_delta` はオフセットの直後にあり、ゼロ専用では WASM opcode の次にある。
- **即値・ローカル・定数プール**: 非融合のローカル命令とグローバル命令の走査には [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の `packed_slot` を使う。走査時は元命令幅だけ PC を、対象ごとに構成で決めたレコード長だけ注釈位置を進める。基本ブロックの解析では注釈の幅ビットを使い、型表を引かない。数値即値とローカル変数のフレームオフセットは命令列へ直接埋め込む。trace 末尾の定数領域には header 相対参照と Runtime API レコード（実行後 Interpreter 注釈オフセットを含む）だけを置く。
- **Tier 2 境界の維持**: WASM 値は共有オペランドスタックに保持し、直接ステンシルを持たない有効 opcode は Runtime API ステンシルへ lower する。不正命令は Loader が拒否し、Tier 2 に JIT 専用 API を追加しない。
- **対象アーキテクチャ**: 本書はターゲット非依存の論理契約を定める。Arm Cortex-M33（STM32C562 / ARMv8-M）の物理命令列・ABI・保護方式・資源予算はすべて TBD とする。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->

本コンポーネントは **Tier 3 Plugin 内の詳細リーフコンポーネント (Leaf Component)** である。ビルド時ステンシル生成とトレース単位の機械語構築を担当し、ホットスポット監視とキャッシュ管理は [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) が担当する。

### 2.1 JIT サブシステムのデコンポジション
<!-- traceability: {JIT_MultiBuffer_Cache} -->

- **[jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md)**: C++ のトレース構築と、ビルド済み機械語ステンシルの連結を担当する。
- **[jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md)**: ホットスポット判定、キャッシュ管理・ローテーションを担当する。

## 3. 静的モデル

### 3.1 構成要素
<!-- traceability: {JIT_MultiBuffer_Cache} {META_ContractImplSplit} -->

| 構成要素 | 役割と配置 | 正本・補足 |
| :--- | :--- | :--- |
| **トレースコンパイラ (`trace_compiler.cxx`)** | 適格な基本ブロックを走査し、RPN 対象命令（`local.get` / `*.const` / `0x45..0xC4` / `0xFC 0..7`）は注釈プール `rel` の要素列から直接、それ以外は固定長注釈と命令別／Runtime API ステンシルから固定長出力バッファへ合成する。 | 単体入力と状態検査は QA 専用ライブラリで扱う。 |
| **操作ステンシル** | 算術、ローカル操作、Runtime API 呼出しをターゲット別 PIC アセンブリで定義する。 | ビルド時に raw binary と再配置メタデータへ変換する（ARMv8-M 物理定義は TBD）。 |
| **共通コード領域** | 共通 trace 入口と共通 chain dispatcher、および Runtime API 関数テーブルへの借用ポインタを配置する。 | サイズとオフセットは [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) と [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) を正本とする。 |
| **JIT トレースヘッダ (`jit_trace_header`)** | 各常駐 trace 先頭に置く固定長ヘッダ。物理サイズと body 開始位置は対象構成で確定する（TBD）。 | 論理フィールドは [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を正本とする。 |
| **境界メタデータ** | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の共通出口を計画時に確定し、通常復帰とチェイン接続に共用する。 | 直線後続は `head`、未実行の終端命令は位置にかかわらず `opcode`。ループの `end` 直後は Loader が特定した包含ブロックの先頭に一致するときだけ `head` とし、途中なら `opcode` にする。 |

### 3.2 内部ブロック図
```mermaid
flowchart TD
    subgraph JIT_Compiler_Core
        Pipeline[jit_pipeline]
        Engine[Native Stencil Linker]
        NativeCompiler[Trace Compiler]
    end

    subgraph Runtime_Interface
        Runtime[jit_runtime]
        Cache[Active Code Cache]
    end

    Pipeline --> Engine
    NativeCompiler -->|decode and select operation stencils| Engine
    Engine -->|link native stencil body and constant pool| Cache
    Runtime -->|compile request / take entry| Pipeline
```

### 3.3 コンパイル対象と命令 lower 規則

#### コンパイル単位とインタープリタ協調方針
<!-- traceability: {JIT_RuntimeAPI} {PositionIndependentCode} {JIT_BackedgeYield} -->

- **基本ブロック／トレース単位**: 関数やモジュールの一括事前コンパイルは行わず、累積進入回数が閾値に達した基本ブロックのみをコンパイルする。
- **4引数実行 ABI**: Interpreter と JIT trace entry の 4 引数（`ctx`, `ip*`, `sp*`, `rel*`）およびレジスタ規約は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を正本とする。
- **命令の lower 経路**:

| 命令分類 | lower 方針 | 継続・終了動作 |
| :--- | :--- | :--- |
| **構文デリミタ**（`block`, `loop`, `else`, `end`） | 機械語を生成しない（0 バイト）。 | Loader の静的メタデータで解決する。 |
| **条件分岐**（`if`, `br_if`） | 関数内の `if` と保持語数 0 の `br_if` は [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.3 の規則で両出口を解決する。末尾で条件判定し、2 出口（`taken`/`fallthrough`）のメタデータを生成する。対象外は直前で終了する。 | 2 出口はともに `head` として接続可能とし、対象外の分岐を未実行で渡す場合は `opcode` で Interpreter CPS ハンドラへ委譲する。 |
| **無条件分岐**（`br`） | trace 内で静的スタック移しを行う。 | 前方 `br` は遷移先へ chain し、後方 `br` は `loop_jump_count` 閾値未満なら chain、到達時は `loop_jump_count = 0` として遷移先（ループ先頭）で yield 停止する（同じ辺をハンドラ側で再計数しない）。 |
| **関数呼出し**（`call`, `call_indirect`） | 呼出し命令を未実行の終端として記録する。呼出し前のオペランドを共有スタックへ戻す。 | chain せず、JIT ハンドラへの復帰後に Tier 2 の呼出しハンドラへ末尾継続する。トレースに関数の絶対アドレスを埋め込まない。 |
| **RPN 注釈式区間**（`local.get` / `*.const` / `0x28..0x3E` / `0x45..0xC4` / `0xFC 0..7`） | `has_rpn` 判定なしで `rel`のインライン RPN 要素列を直接ステンシルへ lower する。`PUSH_I64_S8` は型追跡とコード生成の両方で即値を 1 バイト消費し、符号拡張した i64 定数を生成する。`load`/`store` は既存 `emitMemoryAccessAtOffset` を通じてラップアラウンド安全な境界検査と vMMIO/SHM Runtime API 経路を共有する。 | 注釈カーソル `rel` をそのまま次項目へ進め、元バイトコード範囲は終端の `u8 code_bytes` で一括スキップする。容量判定・型追跡・生成は同じ要素定義を参照し、継続形だけ次式へ進む。数値命令・飽和変換・専用メモリ操作は符号から元命令を復元し、汎用メモリ操作だけ後続の操作番号を読む。trap 対象命令（`i32`/`i64` の `div`/`rem`・非飽和 `trunc`・メモリ `load`/`store`）は `u8 ip_delta`（先頭相対バイト差分）から元 PC を復元して Runtime API ステンシル（または対象 trap 経路）へ lower し、trap 時は終端 `local.set`/`local.tee` を実行せず abort 出口へ分岐する。 |
| **直接ステンシル対象命令**（非 RPN 固定長注釈命令） | 型・操作別の PIC ステンシルを選択・連結する。 | 成功接続スロットを後続ステンシルで置換し fall-through する。 |
| **ローカル操作**（`local.get/set/tee`） | Loader 確定のワードオフセットを命令へ直接書き込む。 | offset 別 variant や Runtime API を設けず、対象命令エンコーダがコンパクトな即値オフセットで埋め込む（`i64`/`f64` は 2 ワード、物理エンコード幅は ARMv8-M で TBD）。 |
| **`nop`** | 何も出力しない。 | スタック・ローカル・命令数を増やさず次命令へ進む。 |
| **その他の有効 opcode** | `runtime_api` ステンシルと定数プールレコードへ lower する。 | 通常継続なら次のステンシルへ進み、trap または境界 exit なら共通 abort 出口へ分岐する。 |

`0xFC` プレフィックス命令の対応サブオペコード集合は [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md) に従う（`{WasmFCSubset}`）。

スタック効果の解析とコード生成は、PC 復元と同じ [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の判定を使う。飽和変換が連結列の先頭でも途中でも、それぞれの走査で各式の継続形をたどる。コード生成では完了した式の `code_bytes` を一度ずつ式先頭 PC に加え、後続式のトラップ位置をその式の先頭から計算する。`memory.copy` と `memory.fill` は RPN 要素へ融合せず通常の単独命令として走査する（`tssim` の範囲内高速経路は §1 に従う）。

#### トレースの解析契約

候補選択は JIT Runtime が担当する。入力は事前型検証済みであり、[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) が確定した命令境界・注釈・分岐先・語幅とフレーム上限を引き継ぐ。JIT は WASM 型整合性を再検証しない。実行時のアドレス境界、数値トラップ、間接呼出し等の動的な検査は維持する。

基本ブロックの解析結果は次の情報からなる。これはコンパイラ内部の一時的な契約であり、公開 ABI や常駐するトレースヘッダを拡張しない。

| 項目 | 内容 |
| :--- | :--- |
| 本体区間 | 実行する先頭の PC と注釈位置、末尾命令の最終バイト位置。入口で読み飛ばした構造命令は含めない |
| スタック効果 | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.5 の `R, D, H`。分岐条件の消費や未実行終端を含める前の量 |
| 出口 | 直線・静的分岐、条件分岐の両辺、または Interpreter に委譲する命令の PC・注釈位置・所属ブロック |

入口の値を保存する基本ブロックでは `R = 0` と `entry_stack_words + H ≤ maxOperandWords` を用いる。入口値を必要とする場合は Interpreter に委譲できる。入口高と最大高はいずれも関数のオペランド基点から測る。直線出口では増減 0、条件だけを消費する 2 出口では条件消費前の増減 1 を確認する。未実行終端の入力は共有スタック上に残し、入口から増えた `D` 語を引き継ぐ。ループ全体は既存の構造化制御とループ型から出口を定め、反復回数に比例して語数を足さない。

**TS の WASM バックエンド**は未実行終端で値の退避が必要なときだけ、コード生成中に残存値の型列を追跡する。語位置からローカル型を、番号からグローバル型を取得し、生成する一時ローカルの宣言とビット列の転送に使用する。総語数は解析済みの `D` と照合する。退避先の容量制限はこのバックエンドで適用する。ループ結果型はブロック型から直接取得する。Native は共有スタックを介して値を渡し、共通の解析結果には型列を持たない。

#### ABI 規約と境界チェック
<!-- traceability: {JIT_LazyChaining} {JIT_RegisterMapping} {ContextPointerRegister} {EnvironmentPointer} {PositionIndependentCode} -->

- **共有スタック同期**: すべての WASM 値は共有オペランドスタックへ命令ごとに確定し、別の値キャッシュを持たない（`{ExecutionContext_Layout}`）。
- **呼出し境界（`{CPS_3Args}`）**: Interpreter ハンドラと JIT trace entry は `ctx`, `ip`, `sp`, `rel` の 4 論理引数を使う。ターゲットアセンブリは対象 ABI の引数レジスタ規約に従い、ABI probe が型と構造体オフセットを照合する（ARMv8-M 物理規約は TBD）。
- **Runtime API テーブル**: opcode から Runtime API ラッパーへの対応表と関数ポインタ表は Tier 3 JIT が所有し、trace にはテーブル添字のみを埋め込む。共通コード領域にはテーブルへの借用ポインタだけを置き、Tier 2 ハンドラ表を複製しない。
- **スロット置換と局所分岐再配置（`{StencilLinkRelocation}`）**: <!-- definition: {StencilLinkRelocation} --> trace builder は各操作の成功 link slot を後続本体で置き換え、abort slot のみを trace 共通 abort 出口へ接続する。操作内の局所分岐は `.fb_branch_records` に基づき合成後の位置へ再配置し、各ステンシルは操作単位の `ret` やエピローグを持たない。

#### トレース境界不変条件（`{TraceBoundaryInvariant}`, `{TraceBoundaryInvariant}`）
<!-- traceability: {PositionIndependentCode} {JIT_RuntimeAPI} -->

JIT トレースとインタープリタが共有オペランド領域上で相互運用するため、以下の不変条件（`{TraceBoundaryInvariant}`）を保持し、C++ Interpreter 復帰境界で共有状態を同期する（`{TraceBoundaryInvariant}`）。 <!-- definition: {TraceBoundaryInvariant} -->

1. **基本ブロック入口の共有スタック契約**: 入口 `sp` は BasicBlock 開始時の共有スタック位置を指す。相対深さ `< 0`（入口以前の値を消費するブロック）は Interpreter へ委譲でき、任意拡張として相対 stack effect を追跡して JIT 化してもよい（負の相対深さ時の入口値消費は必須要件としない）。
2. **境界での状態同期**: chain 先の trace は現在 trace が確定した共有状態を引き継ぐ。Interpreter へ戻る境界では `execution_context` と共有オペランドスタックを同期する。
3. **二重実行の防止**: 制御状態・条件値・スタック巻き戻しは処理経路側で一度だけ実行し、復帰後に制御命令を再実行しない。取得済み LOOP 後方辺は `loop_jump_count` へ一度だけ加算する。
4. **共有スタック範囲不変条件**: コンパイラはトレースが使用する最大ワード数を `stack_words` としてヘッダに記録し、予約済み関数最大高の範囲内で書き込む。

#### 容量上限とコンパイル失敗要因
<!-- traceability: {META_ZeroCostAbstraction} {Runtime_BumpAllocator} -->

**資源上界の導出**　バックエンドは構成とステンシルが確定した時点で、各 opcode と生成形式に対する非負の上界 `C = (I, B, R, P)` を求める。`I` は生成操作数、`B` は本体バイト数、`R` は未解決の再配置記録件数、`P` は定数プールのバイト数とする。命令の実行回数や外側の走査回数はこの判定に使わない。

`C_trace = C_fixed + Σ C_i` を成分ごとに計算する。入口・出口のうち固定領域を使う部分とアラインメントの余白を含める。即値長や書き戻すローカル数に依存する項は、最大符号長または確定済みの長さで評価する。両分岐を出力する場合は両方を足し、ループ本体は生成する回数だけ足す。未実行終端は本体に含めない。共有スタックの最大高は §3.3 のスタック効果から独立に計算する。

- **操作数**　既存の設定名 `FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS` を維持し、値を `K` とする。連結列の全要素を走査し、各特化形に含まれる操作をその生成形式に応じて加算する。`nop` と単なる `END_STACK` の追加費用は 0。融合形式の上界が元命令の和以下であることを使う場合、その大小関係の証明が必要である。
- **Native**　各ステンシルの本体長、パッチによる最大増分、分岐記録数、定数レコード長をビルド時のカタログから導出する。`I ≤ K`、`B + P ≤ FB_CONF_JIT_MAX_BODY_BYTES` と個別のプール容量をすべて満たすこと。有限幅の加算では残量と加算項を先に比較し、表現可能な範囲でのみ加算する。
- **再配置記録の予約**　各生成形式 j のカタログ値を操作数 `i_j`、後で解決する記録数の上界 `r_j` とする。即時に解決するパッチは 0 件とし、両経路を生成する場合は双方の未解決分を含める。反復できる形式で `i_j = 0` なら `r_j = 0` を要求し、違反するカタログは構成時に拒否する。入口・出口などトレースあたり一度だけ必要な記録の上界を F とする。
- **再配置上界の導出**　構成時に `Rmax = F + max_j ⌊K × r_j / i_j⌋` を求める。最大値は正の操作数を持つ形式だけを対象とし、該当する形式がなければ 0 とする。最大比に K を掛けてから切り捨てる。生成形式を任意に混ぜても、記録数の総和は操作数の総和と最大比の積以下であり、記録数は整数なのでこの容量に収まる。融合形式も展開に対応する操作数で重み付けする。積と加算は十分な幅で計算し、予約サイズが表現不能なら構成を拒否する。
- **TS 参照実装**　[trace_resources.ts](experiments/tssim/src/tier3_plugins/jit/trace_resources.ts) は通常命令と RPN の特化形の上界を初期化時に作る。特化形では暗黙のローカル取得・即値・演算・書込みを含め、積和には最大 6 操作を計上する。構造命令は生成するものを 1 件ずつ数える。即値を直接埋め込むため `R = 0`。Runtime API ごとに 4 B のレコードを加算し、`P ≤ 64` と本体との合計上限を併せて確認する。異常出口のローカル同期費は関数のローカル型から一度求め、各 API の本体上界に加算する。WASM モジュールの外枠はトレース本体の外に置く。
- **配置サイズ**　常駐枠数を S、1 面の容量を C とする。各枠 s の実配置量 `L(s) = H + B + P + M + A` は、ヘッダ・本体・定数プール・境界メタデータ・他に含めていない配置余白を各 1 回数える。全枠で `L(s) ≤ Lmax` となる共通上界を導き、`Lmax ≤ C` のときだけ配置を許す。Native では固定部分に全枠を覆うパッチ長を含む操作別上界の総和を足す。上界超過時は選択済みの枠に収まる場合も除外する。
- **TS の配置上界**　通常版の WASM 全長に外部 API レコードのプール長を加える。整列余白は 0。枠番号に依存するのは、各 API 呼出しの `256s + レコード番号`、その中断出口と通常出口（1 または 2 個）の枠番号である。逆引きキーの幅制約から S ≤ 32,768、レコード番号は 0〜255 なので、これらの即値は最大 4 バイトである。終了スタブ番号 S とテーブル長 S + 1 は全枠で共通とする。枠依存の即値はすべて非負の signed LEB128 なので符号長は枠番号に対し単調非減少となる。通常版の関数ペイロード長からこれらの符号長を引き、最大枠番号 S − 1 での符号長を足した値を F とする。unsigned LEB128 長を U とすると、Code セクションのペイロード長は `D = 1 + U(F) + F`、セクション全長は `1 + U(D) + D`。実配置量の Code セクションをこの長さに置き換え、再生成せず `Lmax` を求める。通常版モジュールのコンパイル前に判定し、計測用の複製は含めない。統計の `codeBytes` は通常版の実モジュール長とする。
- **計測版**　TS の計測コードは未計上の操作がある場合だけ出力する。したがってカウンタ更新回数は `I` 以下である。通常版の集計結果に更新コードの上界を加算して個別に判定する。計測版だけが超過する場合は通常版でコンパイル成功とし、計測版の欠如を `instrumentedModule = null` で実行側に伝える。
- **判定時点**　出力バッファへの書込み前に生成用の上界を検査する。超過時は既存のコンパイル不成立経路を使う。保守的な上界では実サイズが収まる候補も除外され得る。再配置容量は操作数の制約から従い、個別の受入れ判定を要しない。受理後の実消費が上界を超えた場合は内部不変条件違反である。
- **blob 配置**: `jit_trace_header` → trace body → 境界メタデータ（アラインメント調整含む）→ 定数プールの順に配置する。
- **一時作業領域**　スタック効果は走査中の 3 値に集約する。解析と命令変換の間に命令列を保存せず、元の注釈を再走査する。操作列と終端用の配列を確保しない。本体と定数プールは事前の各上界で単一出力領域を分割し、書込み範囲を分離する。TS の計測版は通常版のモジュール生成後に同じ出力領域を再利用する。実行時の API 記録はこの領域への参照を保持しない。
- **作業領域の寿命**　出力容量を Q、再配置記録 1 件の整列込みサイズを L とする。出力は生成開始から配置まで、記録は生成中からリンク完了まで必要なので両方を予約する。作業領域は `W = Q + Rmax × L + U + T`。U は解析状態、追加の整列余白、補助領域の上界、T は追加スタックの上界。共用を保証できる補助領域だけ段階ごとの最大値を採る。TS 固有の型スタック、API オブジェクト、WASM モジュール組立てやホストエンジンの実メモリ量は Native の寸法に流用しない。
- **証明**　[Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean) の `relocation_bound` と `stream_fits` がカタログから全接頭辞の容量条件を導く。`compile_fits` は常駐領域との同時生存を [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5 の物理 RAM 上界に接続する。各ステンシルの実消費がカタログ値以下であることはバックエンドで検証する。
- **コンパイル不成立の範囲**　生成対象外の命令列・制御構造と、以下の容量超過は解釈実行に戻す。TS のループ全体が未対応の場合に同じ判定内で先頭区間を選ぶ処理も生成形式の選択に含む。検証済み関数やループの欠落、生成物の検証失敗、必須の `run` 出口の欠落は内部不変条件違反として停止する。

| 要因 | 条件 | 制約対象 | 根拠 |
| :--- | :--- | :--- | :--- |
| **配置上限** | 全枠共通の `Lmax > C` | 1 面の容量 | 本節の配置上界 |
| **TS ローカル枠上限** | 関数の型別ローカル数が共通領域の型別枠数を超える | 共通コードのローカル用プール | [jit_cache.ts](experiments/tssim/src/tier3_plugins/jit/jit_cache.ts) |
| **操作数上限** | `I > K` | 生成操作数 | [system_config.md](docs/components/tier1_core/system_config.md) |
| **プール上限** | `P` が独立したプール領域を超える | 定数レコード | 本節の資源上界 |
| **本体バイト上限** | 本体と定数プールの合計上界 `B + P` が `FB_CONF_JIT_MAX_BODY_BYTES`（1536）を超える | 出力バッファ容量 | `system_config.md` |

- 到達不能ブロックは観測されずコンパイルされない（`TEST-JITR-106`）。命令が 0 件のブロックも対象から除き、コンパイラ入口は命令 1 件以上（呼出し終端を除く）を `assert` する（`TEST-JITR-103`）。

#### ARMv8-M の物理仕様（TBD）
ARMv8-M 向け命令ステンシル、ABI、Trace header、共通コード領域と chain dispatcher、メモリ保護方式はすべて TBD とし、未確定項目は [`jit_stencil_catalog.md`](docs/specs/jit_stencil_catalog.md) に集約する。

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {JIT_RuntimeAPI} {JIT_MultiBuffer_Cache} {JIT_LazyChaining} -->

1. **命令列の解釈とトレース解析**　既存の `ip`・`rel` から命令と RPN 要素を読み、語数と出口を導出する。連結列は終端ごとに `code_bytes` を累積し、次の注釈位置も同じ走査で求める。
2. **命令変換**　ターゲットの生成形式を選び、§3.3 の資源上界を合計する。容量内の本体区間を先頭の PC・注釈位置から再走査する。RPN は融合したまま、通常命令は命令別または Runtime API ステンシルに変換する。各終端で元命令長を加算し、範囲外の出力を公開しない。計測版を生成する場合も同じ解析結果を使う。
3. **リンクと再配置**　出力と定数プールを配置し、局所分岐、成功スロット、共通 abort 出口を解決する。完成したトレースだけを Runtime に渡す。論理的な責務の境界は物理パス数を規定しない。
4. **キャッシュ配置と実行可能化**: `jit_runtime` がヘッダ・body・境界メタデータ・定数プールをコードキャッシュへ配置し、命令キャッシュを同期する。物理的なメモリ保護方式（MPU / W^X 等）は対象構成で確定する（TBD）。
5. **トレース・チェイニング**　選択した出口が接続済みなら共通 dispatcher が target の定数領域を設定し、prologue を重複実行せず body に tail-jump する。未接続なら [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の共通出口を引き渡して `true` で戻る。

キャッシュ検索・ホットスポット検出・3面ローテーションの詳細は [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) を正本とする。

```mermaid
flowchart TD
    Start(["HOT trace request"]) --> Scan["Trace compiler scans WASM trace"]
    Scan --> Supported{"Do all resource bounds fit?"}
    Supported -- "No" --> Fallback["Exclude candidate and release trackable bit"]
    Supported -- "Yes" --> Emit["Emit trace header, body, and constant pool"]
    Emit --> Link["Resolve relocations and exits"]
    Link --> Register["Runtime registers body and resolves chain targets"]
    Register --> Protect["Commit code to executable buffer"]
    Protect --> Ready(["Trace ready for JIT handler"])
```

### 4.2 状態遷移図
<!-- traceability: {JIT_LazyChaining} -->
```mermaid
stateDiagram-v2
    state "Block record check and resident slot read" as Lookup
    state "Native trace body" as Trace
    state "C++ Interpreter handler" as Handler
    state "Common-code chain dispatcher" as Chain
    state "Runtime boundary" as Boundary

    [*] --> Lookup
    Lookup --> Trace: resident trace
    Lookup --> Handler: no resident trace
    Trace --> Chain: select exit
    Chain --> Trace: linked head
    Chain --> Handler: opcode
    Chain --> Lookup: unlinked, new block head
    Trace --> Boundary: Runtime API exit, trap, completion
    Handler --> Handler: next opcode
    Handler --> Lookup: enter block below yield threshold
    Handler --> Boundary: trap, completion, threshold
    Boundary --> [*]
```

### 4.3 内部シーケンス
<!-- traceability: {JIT_LazyChaining} {JIT_RuntimeAPI} -->
```mermaid
sequenceDiagram
    autonumber
    participant H as Tier 2 CPS handler
    participant I as JIT handler
    participant T as Native trace body
    participant D as Common-code chain dispatcher

    H->>I: tail-call for a resident block
    I->>T: call common entry using slot and header
    loop linked successor
        T->>D: finish trace
        D->>T: tail-jump to target body
    end
    T->>D: finish last trace
    D-->>I: true with exit metadata
    I->>H: restore state and tail-call continuation
```

## 5. インターフェース定義

### 5.1 公開API
<!-- traceability: {TraceBoundaryInvariant} {PositionIndependentCode} {ExecutionContext_Layout} {JIT_MultiBuffer_Cache} -->

本コンポーネントの公開境界は、Tier 3 JIT 拡張から C++ コンパイラ入口へ渡す WASM コード範囲と出力領域である。ABI は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) を正本とする。

| 項目 | 内容 |
| :--- | :--- |
| **機能概要** | 適格な WASM 命令列からステンシルを連結し、trace 単位のネイティブコードを生成する。 |
| **入力** | Loader 所有の WASM コード範囲と、ロード時に確定した型・フレーム情報。 |
| **出力** | 生成コードと、JIT 拡張のキャッシュ登録に必要なトレースメタデータ。 |
| **事前条件** | 入力 WASM が Loader 検証を通過済みであり、呼出し ABI と固定作業領域が有効であること。 |
| **事後条件** | 対象 ABI に従うコードと境界同期情報を返す。 |
| **エラー時の挙動** | WASM 検証違反は Loader、ABI 不整合は構成時に検出する。 |

キャッシュ管理・基本ブロックの昇格状態は JIT 拡張が所有し、C++ コンパイラへ管理 API は公開しない。

### 5.2 URI/IPCインターフェース
<!-- traceability: {META_ConfigurableSystem} -->

本コンポーネントは vSoC の内部ライブラリであり、直接の IPC インターフェースは持たない。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {JIT_RegisterMapping} {JIT_MultiBuffer_Cache} -->

- **コンパイルレイテンシ最小化**: ビルド済み raw ステンシルを連結し、成功スロットを置換して操作間の間接ディスパッチやエピローグを排除する。
- **レジスタ規約遵守**: アセンブリ操作は対象 ABI の引数レジスタと caller-save 保存規則に従う。

#### 同期コンパイル 1 回の走査量

<!-- traceability: {Loader_BasicBlockIndex} {JIT_AssemblyStencilCodegen} {LowOverhead} -->
[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) §3.1 の確定済み区間を使う。TS では基本ブロックの元コード長を `endPc − headPc`、注釈長を物理的に次の入口の `entryRel`（関数末では注釈列長）から現在の `entryRel` を引いた値とする。ループ全体は入口の `loop_index` で出口表を引き、 `loopEndPc + 1 − headPc` と `loopExitRel − entryRel` を使う。`else` の論理後続は区間末に使わない。

元コードと注釈の各々について、基本ブロックの長さを b、ループ全体の長さを l（通常の入口は 0）とする。外側の走査は各反復で元コードを 1 B 以上進める。RPN の内側の走査では要素ごとに注釈を 1 B 以上進める。拒否時の末尾の判定も候補内で開始した反復に含める。複数回の読出し、即値復号と単一要素内の処理は単価に含める。`nop` も走査の対象であり、生成操作数 K を走査上限には使わない。

TS の生成版数上限 v は通常 1、計測時 2。各候補は容量判定 1 回と生成 v 回、基本ブロックはさらに計画 1 回を要する。ループ全体が対象外となり先頭区間を選び直す場合を含め、各座標の走査量は `(2 + v) × b + (1 + v) × l` 以下。拒否で途中終了する場合や、片方の候補しか生成しない場合にもこの上界を使える。計測版が単独で容量超過する場合も含む。

候補数上限 c は通常 1、ループ入口 2 とする。生成回数上限 g は `c × v`。生成操作、出力バイト、再配置記録にはそれぞれ §3.3 の K、Q、Rmax を g 倍して適用する。ローカル型数 L（引数込み）、グローバル数 G に対し、候補準備と生成のローカル処理は `(c + g) × L`、グローバル型の取得は `c × G`、退避処理は `g × MAX_SPILL_WORDS` を単価に掛ける。同じ段階の複数の表構築は各要素の単価に含める。API の異常出口で生成する同期コードは出力側に含める。TS 固有の WASM 外枠組立てとホストコンパイルは最大 g 件で、入力寸法を覆う単価を別途要する。

### 6.2 安全性制約と方策
<!-- traceability: {PositionIndependentCode} {MemoryBoundaryCheck} {FastAddressCheck} -->

- **位置独立コード (PIC)**: プロセス絶対アドレスを命令列へ埋め込まず、任意のキャッシュバンクで再配置不要とする。
- **キャッシュ容量検査**: 生成時にキャッシュ溢れを検査し、溢れた場合は [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) のローテーションで領域を回収する。
- **メモリ境界検査 (`{MemoryBoundaryCheck}`)**: ゲストメモリアクセス命令は load/store 前にアクセス幅を含めて境界を検査し、範囲外は WASM trap へ変換する。アドレスのラップアラウンド継続は禁止し、拒否時はメモリと演算対象を変更しない。
- **コード領域保護**: パッチ区間外の書込みを API 契約で拒否する。対象ターゲット（ARMv8-M）の物理保護機構（MPU / W^X 等）は TBD とする。

## 7. 形式検証・テスト仕様との対応

独立コンセプト層は検証マトリクスの責務判定に従って対象外とする。形式モデルで扱う不変条件と各テストで確認する範囲を次に整理する。

### 7.1 検証対象の不変条件
<!-- traceability: {JIT_AssemblyStencilCodegen} {PositionIndependentCode} {MemoryBoundaryCheck} -->

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| 位置独立性 (PIC) | —（抽象コード配置では絶対番地を仮定しない） | `TEST-INT-40`, `TEST-JITC-40`（ARMv8-M 実機配置はターゲットテストで確認） |
| トレース境界とスタック効果 | [Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean): `effect_identity`, `effect_assoc`, `effect_required`, `effect_delta`, `effect_peak`, `trace_stack_bound`, `rpn_effect_preserved`, `trace_exit_preserved` / [JitStack.lean](experiments/lean4/Fireball/Tier3/Integration/JitStack.lean): `join_paths`, `lower_in_context`, `pending_words` | `TEST-INT-41`, `TEST-JITC-52`, `TEST-JITC-78`, `TEST-JITC-79` |
| W^X 保護とキャッシュ・チェイン整合性 | [Permissions.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Permissions.lean): `wxInvariant_preserved_by_op`, `canPatch_excludes_canExecute`, `beginWrite_disables_execute`, `sealExecute_disables_write` / [Cache.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Cache.lean): `new_chains_never_target_oldest`, `no_dangling_chain_after_rotate`, `Inbound.retire_consistent`, `Inbound.retire_exact` | `jit_runtime_test_spec.md` の各ケース、SHM 剥奪時の古いトレース無効化テスト、パッチ範囲外拒否と実機 MPU 保護テスト |
| 重複コンパイル抑止・前方チェイン・後方辺 yield | [BlockRef.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/BlockRef.lean): `no_retry`, `resident_stable`, `failure_stays_disabled` / [Yield.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Yield.lean): `loop_threshold_reaches_yield`, `untaken_branch_does_not_count_as_backedge` / [Jit.lean](experiments/lean4/Fireball/Budget/Performance/Jit.lean): `run_bound` | `TEST-JITR-35`, `TEST-JITR-63`, `TEST-JITR-67`, `TEST-JITR-69`, `TEST-JITR-73`, `TEST-JITR-76`, `TEST-JITR-77`, `TEST-JITR-103`, `TEST-JITR-106` |
| RPN・FMA・境界検査と命令意味論 | [Rpn.lean](experiments/lean4/Fireball/Wasm/Rpn.lean), [Stencil.lean](experiments/lean4/Fireball/Wasm/Stencil.lean), [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)（部分範囲・融合条件・メモリ境界条件） | 全命令の演算一致、`div`/`rem` トラップ PC 復元、終端 `local.set` 未実行、API/計測版の容量超過省略（`TEST-JITC-81`）、ARMv8-M 実機命令検証（`jit_compiler_test_spec.md`, `wasm_instruction_set_test_spec.md`） |
| 資源・作業領域の上界 | [Resources.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Resources.lean): `regroup`, `sum_bound`, `prefix_fits`, `remaining`, `placement_bound`, `all_slots_fit`, `wasm_max_slot`, `wasm_admission` / [Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean): `relocation_bound`, `stream_fits`, `compile_fits`, `immediate`, `reference_budget` | `TEST-JITC-09`, `TEST-JITC-80`, `TEST-JITC-81`, `TEST-JITR-148`, 各バックエンドの実サイズ照合（実機 RAM 検証はターゲット統合で確認） |

### 7.2 検証基盤との連携

上記の各定理と個別バックエンドの上界照合（TS は `TEST-JITC-80`/`81`・`TEST-JITR-148`、Native は `TEST-JITC-09`）を組み合わせて検証する。定理モデルが前提とする全命令の意味一致やステンシル別消費上界はテスト仕様側で補完する。

### 7.3 テスト仕様書との連携

単体テスト仕様は [`jit_compiler_test_spec.md`](docs/qa/tier3_plugins/jit_compiler_test_spec.md) を、キャッシュ代謝の直交表は [`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md) を正本とする。

### 7.4 既知の制限・未検証範囲

- 基本ブロックの注釈走査にはそのブロックの終端を渡す。プレーンの `i32.const` では [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) の共通走査で次の PC と注釈位置を求め、TS は次の PC までの元命令を出力する。`if` の出口判定では `rel` から偽側番号を読み、真側は `next_block_index` を使う。複数ブロックのトレース内に `if` を出力するときだけ、ROM 上で opcode 直後から検証済みのブロック型の継続ビットをたどり、最初に継続ビットが 0 になるバイトまでをコピーする。その直後を次の PC とし、注釈位置は 2 進める。`br` と `br_if` の出口判定では `rel` から遷移先番号、`rel + 2` から保持語数を読む。複数ブロックの走査では、ループ後方辺を識別するための深さの LEB128 復号を一度だけ行い、その直後を次の PC として `rel` を 3 進める。`call`・`call_indirect`・`br_table` は未実行の終端命令として元の PC と注釈位置で Interpreter に渡す。`call` と `call_indirect` の入口から後続の注釈位置までの差は、各呼出しについて構成から選んだ 1 B または 2 B である。複数ブロックを含むループトレースではこの 3 命令を直接コンパイル対象から走査前に除外し、トレース末尾を基本ブロック終端として使わない。
- 基本ブロックのトレースで `else` または `end` から通常継続先に直接接続できるのは、`ip + 1 == block.endPc` かつ後続ブロックがあり、直線部のスタック増減が 0 の場合に限る。ブロック途中の `end` では残りの命令を飛ばさず、関数末尾では復帰処理を維持する。`else` の出口は `next_block_index` が指す合流先の PC と注釈位置を使い、偽側を飛び越す。
- 直線後続と関数内の分岐をネイティブ chain の候補とする。`br` / `br_if` の直接接続には、保持語数が 0、条件消費後のスタック増減が 0、遷移元と分岐先の入口高さが同じという条件をすべて要する。ループ後方辺と条件を満たさない分岐は Interpreter CPS へ戻す。
- chain は同一関数内の前方にのみ接続する。進入回数の上界は常駐枠数から導出する。接続時に長さを集計しない。
- 関連検証: 直線 chain・計測（`TEST-JITR-35`, `TEST-JITR-76`, `TEST-JITR-77`）、制御境界・後方辺 yield（`TEST-JITR-63`, `TEST-JITR-67`, `TEST-JITR-69`, `TEST-JITR-73`）。

## 8. 設計判断と参考実装

### 8.1 境界値返却とオフセット表現
<!-- traceability: {JIT_LazyChaining} -->

- **Trace 境界の値返却 (`{TraceExitBoolContract}`)**: <!-- definition: {TraceExitBoolContract} --> WASM 値は共有オペランドスタックに残し、trace entry の `bool` 戻り値は完了種別の通知にのみ用いる。`true` 時は終端 dispatcher が選択した共通出口を引き渡し、`false` 時は `execution_context` の trap/CPS exit 状態に従って Interpreter dispatcher が処理する。
- **バイト単位オフセット管理**: 生成コードは可変長であるため、キャッシュ内位置は一定アラインメントのシフト圧縮ではなくバイト単位オフセットで保持する（64KB 超の拡張や ARMv8-M の配置方式は TBD）。
- **同期コンパイル**　呼出し時点と再計数の条件は [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md) に従う。
