# JIT 実行コンテキスト ABI 契約

<!-- evidence:
     contract-only: true
     test: docs/qa/tier3_plugins/jit_runtime_test_spec.md
-->

<!-- traceability: {ContextPointerRegister} {PositionIndependentCode} -->

## 1. コンセプト

本書は、Tier 2 ランタイムと Tier 3 JIT 拡張が共有するネイティブ ABI 契約の正本である。

- **4引数ディスパッチ契約**: Interpreter ハンドラおよび JIT trace entry は、実行状態を表す 3 論理引数（`ctx`, `ip`, `sp`: `{CPS_3Args}`）に、定数・注釈領域ポインタ `rel` を加えた 4 引数を共有する。 <!-- definition: {CPS_3Args} -->
- **構造体レイアウトの正本**: `execution_context` と CallStack の配置は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) を正本とし、本書は呼び出し規約・トレースヘッダ・Runtime API 記録・拡張接続契約を定義する。
- **対象アーキテクチャ**: 本書はターゲット非依存の論理 ABI 契約を定義する。Arm Cortex-M33（STM32C562 / ARMv8-M）の物理配置・ポインタ幅・レジスタ割当・保護方式はすべて TBD とする。

## 2. アーキテクチャ分類

本書は Tier 2 Runtime が所有する契約である。Tier 2 Interpreter と Tier 3 JIT 拡張がこの ABI を利用する。

## 3. 静的モデル

実行状態の構造体正本は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) の `{ExecutionContext_Layout}`（物理サイズ・オフセットは対象構成で確定、ARMv8-M は TBD）であり、本書ではレイアウトを重複定義しない（`{ContextPointerRegister}`）。 <!-- definition: {ContextPointerRegister} --> インタープリタ単独実行と JIT 遷移で `ctx` の型を変えず、呼び出し側が参照先の寿命を保証する。 `{META_ZeroCostAbstraction}`

### 整数型と座標系

ネイティブ ABI は C 互換 `typedef` を用い、用途ごとに整数型を区別する（16bit 無効値は `0xFFFF`、8bit 無効値は `0xFF`）。

| 型 | 基底型 | 用途と上限根拠 |
| :--- | :--- | :--- |
| `block_index_t` | `uint16_t` | BasicBlock 番号。`0xFFFF` を予約し、最大有効番号 65,534 とする |
| `frame_word_offset_t` | `uint16_t` | ローカルフレーム内ワードオフセット。`2 × (FB_CONF_MAX_LOCALS + FB_CONF_MAX_FUNCTION_ARGUMENTS)` ワードを収容する |
| `annotation_offset_t` | `uint32_t` | 注釈プール内バイトオフセット／長 |
| `wasm_pc_t` | `uint32_t` | WASM module Code section 相対 PC |
| `code_ip_t` | `uint32_t` | 関数コード内の実行 IP・復帰 IP |
| `code_offset_t` | `uint32_t` | コード領域の長さ・オフセット・命令長 |
| `function_index_t` | `uint16_t` | import と定義関数の合計番号を収容する |
| `type_index_t` | `uint16_t` | 型数上限 `FB_CONF_MAX_TYPES` |
| `global_index_t` | `uint16_t` | global 数上限 `FB_CONF_MAX_GLOBALS` |
| `local_count_t` | `uint16_t` | ローカル数およびフレームワード総数 |
| `operand_words_t` | 構成幅 | オペランドスタック上限 `2 × FB_CONF_MAX_VALUE_STACK` ワード |
| `frame_depth_t` | 構成幅 | 制御構造の入れ子上限 `FB_CONF_MAX_NESTING_DEPTH` |
| `instruction_width_t` | `uint8_t` | 命令符号化幅（255 バイト超はロード時拒否） |
| `jit_stack_words_t` | 構成幅 | トレース使用スタックワード数。上限は `FB_CONF_INTERP_OPSTACK_SIZE` |
| `jit_body_count_t` | 構成幅 | JIT trace 生成操作数の上限 `FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS`。容量判定後の件数を格納する |
| `jit_cache_reference_t` | 構成幅 | §4 の常駐参照。状態数 S + T + 2 |

構成幅は [system_config.md](docs/components/tier1_core/system_config.md) §3.1 の `w(n)` に従い、各型に独立に `uint8_t` または `uint16_t` を割り当てる。件数には上限 + 1 を使う。生成操作数は 1 trace 内の件数である。連結先の trace 数は保持しない。

Native `ModuleExecutionView` は PC から BasicBlock 番号を引く専用索引を持たない。

### コンテキストと PIC 契約

- **後方辺 yield（`{JIT_BackedgeYield}`）**: <!-- definition: {JIT_BackedgeYield} --> `loop_jump_count` は実際に取得した LOOP 後方辺を一度だけ数え、閾値は `FB_CONF_INTERPRETER_YIELD_THRESHOLD` を正本とする。`if` と関数内 `br_if`（`result_words == 0`）は trace 内で分岐判定して 2 出口チェインへ接続でき、関数脱出や `result_words != 0` の `br_if` は Interpreter CPS ハンドラが処理する。`br` は trace 内でスタック移しとチェインを行う（後方 `br` は閾値到達時に `loop_jump_count = 0` として遷移先（ループ先頭）で yield 停止し、同じ辺をハンドラ側で再計数しない）。
- **リニアメモリビュー**: 借用ホスト基点と有効サイズは `execution_context` に配置する（物理オフセットは対象 ABI で確定、ARMv8-M は TBD）。
- **位置独立コード（`{PositionIndependentCode}`）**: <!-- definition: {PositionIndependentCode} --> 共通 chain dispatcher はターゲット別アセンブリから生成し、trace ヘッダの `common_code_relative` で相対参照する。共通コード領域には Runtime API 関数ポインタ表への借用ポインタだけを置き、trace にはテーブル添字のみを埋め込む（GOT/PLT や絶対アドレスを埋め込まない）。

### 継続引数と assembly ABI
<!-- traceability: {CPS_3Args} -->

Interpreter ハンドラと JIT trace entry は `ctx`, `ip`, `sp`, `rel` の 4 論理引数を受け取る（`{JIT_RegisterMapping}`）。 <!-- definition: {JIT_RegisterMapping} -->

- **物理レジスタ割当**: 対象 ABI（ARMv8-M 等）で確定する（TBD）。
- **WASM 仮想レジスタ**: 導入しない。ABI probe が本番 C++ 型と構造体オフセットを照合する。

### トレースヘッダと境界レイアウト

常駐トレースヘッダの論理フィールドを以下に示す。物理サイズ・各フィールドのバイトオフセット・trace 本体の開始位置は対象構成（ARMv8-M）で確定する（TBD）。

| フィールド | 論理型 | 用途 |
| :--- | :--- | :--- |
| `common_code_relative` | 符号付き相対オフセット | ヘッダ位置から PIC 共通コード基点への相対オフセット |
| `head_pc` | `uint32_t` | キャッシュ常駐 entry の WASM 開始 PC |
| `blob_bytes` | `uint32_t` | ヘッダから定数領域末尾までの配置サイズ |
| `stack_words` | `jit_stack_words_t` | 当該トレースが書き込む最大スタックワード数 |
| `chain_words` | `jit_stack_words_t` | chain 全体が必要とする最大スタックワード数 |
| `frame_depth` | `frame_depth_t` | ブロック開始位置の制御フレーム深さ。関数の外枠を除く |
| `block_index` | `block_index_t` | Loader の `block_index_t`（`0xFFFF` は無効） |
| `const_rel_offset` | 符号なし相対オフセット | ヘッダ先頭から trace 定数領域先頭までの相対オフセット |

#### 境界メタデータと Runtime API 記録

- **共通出口**　trace 末尾と定数プールの間に単一出口、または条件分岐の 2 出口を置く。`head(block_index)` は次の基本ブロック番号だけを持つ。`opcode(block_index, ip, rel)` は命令を含むブロック番号、次に実行する命令の PC と Interpreter 注釈位置を持つ。両形式のブロック番号は `block_index_t` とする。2 出口は通常側と分岐成立側の `head` に限る。ヘッダに出口種別を重複保持しない。物理配置は対象 ABI で確定する（TBD）。
- **Runtime API 記録形式**: `u8 slot`, `u8 即値個数`, `u8 即値幅和`, `u32 code_ip_t`, `即値列`, `u32 再開位置`（注釈プールオフセット）の順に並ぶ。終端 API 記録では先頭即値に命令の注釈開始位置、末尾に実行後の再開位置を置く。
- **チェイン時の制御受け渡し**　接続済みの `head` では target の `const_rel_offset` から定数領域を求め、そこに `rel` を合わせて tail-jump する。通常復帰時は終端 dispatcher だけが選択した出口のポインタを `execution_context.rel` に一時設定して `true` を返す。JIT ハンドラはスタックを復元し、`head` では BasicBlock の先頭 PC と入口注釈位置、`opcode` では出口の PC と注釈位置を使う。

## 4. 動的モデル

### JIT ランタイム呼出し契約

JIT 有効時、Tier 2 Interpreter は、ブロック遷移の判定点において対象ブロックと同じ添字の JIT 専用領域から `jit_cache_reference`（`jit_cache_reference_t`）のみを読み取り、JIT 拡張の呼出し要否を決める。非 JIT 構成ではこの領域も参照の読み出しも省く。

| `jit_cache_reference` 値 | 意味 | Interpreter の動作 |
| :--- | :--- | :--- |
| `0 ≤ ref < S` | 常駐スロット番号 | `code_base + trace_offsets[ref]` の trace を実行する |
| `S ≤ ref < S + T` | 昇格まで残り `ref − S + 1` 回 | 観測入口を呼ぶ。判定点 1 回につき 1 回だけ計数する |
| `FB_NATIVE_JIT_NO_TRACE_UNOBSERVED`（D） | trace なし（観測不要・既定値） | JIT 拡張を呼ばず Interpreter を継続する |

S は常駐枠数、T は `FB_CONF_JIT_HOT_THRESHOLD`。参照型の最大値を未使用、その直前を観測不要 D とする。D は 1 B で `0xFE`、2 B で `0xFFFE` となる。`S + T ≤ D` を構成時に保証し、範囲 [S + T, D) の値は生成しない。Loader は D で初期化し、Tier 3 が適格なブロックだけを `S + T − 1` に設定する。失敗と切断では D に戻す。JIT 無効時の TS は 1 B の既定値を用いる。

- **Provider 接続契約**: `trace_entry_address`、`code_base`、`trace_offsets` は接続時に一度だけ設定し、実行中に変更しない。観測コールバックの戻り値（`0` または `1`）および境界処理コールバックの戻り値（`1`）に違反した場合は、呼出し直後で即座に `assert` 停止する。
- **状態とレイアウトの非重複**: `execution_context`・CallFrame・CallStack・値スタックの配置は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) を正本とする。境界を跨ぐデータ参照には標準レイアウト構造体のみを用い、`std::vector` や仮想関数・例外を含めない（`{META_NoStdVector}`）。
- **ローカル操作の解決**: JIT の `local.get/set/tee` はコンパイル時に Loader のオフセット表からワードオフセットを解決し、命令へ直接書き込む。

## 5. インターフェース定義

### 委譲シグネチャ

- **JIT trace entry**: `bool (execution_context*, const uint8_t*, uint32_t*, const uint8_t*) noexcept`
  - `true`: 通常完了（終端 dispatcher が選択した出口を引き渡した状態）。
  - `false`: trap または CPS exit（終了理由は `execution_context` へ記録済み）。
- **Runtime API**: `bool` を返し、`true` なら後続 JIT operation へ継続し、`false` なら abort slot へ分岐する（`{JIT_RuntimeAPI}`）。 <!-- definition: {JIT_RuntimeAPI} --> Interpreter と JIT の opcode/API テーブルは独立させる。

## 6. 制約達成の方策

ABI は標準レイアウト、固定サイズ、固定オフセットを維持する。対象アーキテクチャ（ARMv8-M 等）のポインタ幅と物理レイアウトは未確定であり、確定前に互換性を主張しない。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {CPS_3Args} {JIT_RuntimeAPI} -->

- **退役サイクルへの残留リンク禁止（`retired_cycle_target_has_no_resident_inbound_link`）**: ローテーション等で退役するトレースを標的とする常駐チェインリンクを残さないこと。
- **4 引数と終端戻り値契約**: JIT trace entry は `ctx`, `ip`, `sp`, `rel` の 4 論理引数を共有し、通常完了（`true`）時は選択した共通出口を、trap または協調譲歩（`false`）時は終了理由を `execution_context` へ設定すること。Runtime API の `false` 復帰時は後続 JIT 命令へ進まず中断スロットへ分岐すること。
- **ABI レイアウトと事前証明**: 構造体配置、固定サイズ・オフセット契約、および WASM 境界値保存は [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) と連携し、本番 C23/C++23 コードの実装に先立ち Lean 4 で検証する。

### 7.2 検証と反証可能性
構造体サイズ・オフセット・4 引数および退役チェイン契約は `experiments/lean4/` の事前証明および実行テストで検証する。対象 ABI の物理サイズ、オフセット、および呼出し規約はテスト仕様に従って確認する（ARMv8-M は TBD）。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [jit_runtime_test_spec.md](docs/qa/tier3_plugins/jit_runtime_test_spec.md) である。テストケース ID と実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動、未実装アーキテクチャ、およびテスト仕様が明示する対象外条件は未検証として扱う。

## 8. 設計判断と参考実装

特記すべき独立した ADR はない。採用方針は本書の各契約節に記載する。
