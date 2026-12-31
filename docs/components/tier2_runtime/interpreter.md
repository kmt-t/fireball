# Interpreter 実行系設計書 {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/interpreter.ts
     benchmark: ../../../experiments/tssim/benchmarks/wasm_insn_bench.ts
     test: docs/qa/tier2_runtime/interpreter_test_spec.md
     test: docs/qa/specs/wasm_instruction_set_test_spec.md
-->

## 1. コンセプト
<!-- traceability: TEST-INTP-89 TEST-INTP-90 TEST-INTP-91 -->
<!-- traceability: {InterpreterContextStackless} {RuntimeEventSink} -->
Interpreter は、WASM命令をスレッドインタープリタ方式で実行する。低レイテンシと小フットプリントを設計目標とする。上位層（`runtime_vsoc` / `runtime_plugin_architecture`）が要求する `ExecutionStrategy` コンセプトを満たす実装として設計し、JITと実行状態を共有する。実行環境は `execution_context` の論理フィールド（`{EnvironmentPointer}`）として参照し、 <!-- definition: {EnvironmentPointer} --> 上位の具象 `vsoc` 型や独立した `vsoc_runtime* env` 引数へ依存しない。

組み込み環境の極小メモリ制約（`{GLOBAL_Policy_Memory}`）を遵守する。WASM opcodeはFlashやROM上の関数コードビューから直接フェッチする。中間命令オブジェクト（`Instr`）は生成しない。opcodeから命令オブジェクトを引く表も設けない。これを {DirectBytecodeExecution} と定義する。 <!-- definition: {DirectBytecodeExecution} -->

- **ネイティブ注釈プールと静的制御遷移（`{StaticControlAnnotation}`）**: <!-- definition: {StaticControlAnnotation} -->
  - Loader がロード時に各 BasicBlock の導出値（ローカルオフセット、分岐先、命令幅等）を [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) の Interpreter 注釈プールへ格納し、実行時は `rel` ポインタから読み取る。
  - 制御構造の対応終端・分岐先・スタック復元値はロード時に解決し（ネスト上限はロード時検査）、実行時の制御フレーム配列や PC→BasicBlock 検索を持たない。
  - 制御を移す Runtime API は遷移先の `ip`、`current_block`、`rel` とスタック位置を確定する。通常実行では基本ブロックをまたいでも次の命令へ末尾継続する。CPS の終了条件と協調 yield の関係は §5.1「実行ステップ」に従う。

## 2. アーキテクチャ分類

<!-- traceability: {GLOBAL_StrictMemoryLimit} {MultiModule_Support} TEST-INTP-80 -->
定義済み関数の入口で、[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) が求めた到達可能な命令境界の最大オペランド高を、共有スタックの残容量と一度だけ比較する。単位は 32 ビット語で、`i64` と `f64` は各 2 語を占める。呼出し元の生存値の直後を呼出し先の基点とする。引数と `call_indirect` の選択索引は基点の計算から除き、入口検査に成功してから消費する。

最大高が残容量と等しければ実行できる。超える場合は本体の副作用や本体内の trap に先立って `OPERAND_STACK_CAPACITY` を検出する。入口拒否時の状態保存と vIRQ の扱いは §3.3 に従う。容量が足りる場合は WASM の trap の種類と順序を保つ。

検証済みのスタック遷移を前提とし、通常の push、基本ブロックへの進入、関数途中の JIT トレースへの進入では容量を再検査しない。呼出し先の関数に入るたびに、その関数の最大高を使う。実行時の制御フレーム容量検査は設けない。

`drop` と `select` は [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) の 1 バイト注釈から値幅 w（1 または 2 語）を読み、通常構成ではスタック不足を再検査しない。`drop` は SP を w 語下げる。`select` は最上位の条件語がゼロなら第 2 候補の先頭語を第 1 候補の位置へコピーし、w が 2 のときだけ次の語もコピーする。非ゼロならコピーしない。どちらも SP を w + 1 語下げる。

デバッグ構成では PC や SP の変更後も実行できるため、各命令の実行直前に現在のフレーム基点からの残存語数を確認する。`drop` は w 語、`select` は 2w + 1 語に満たなければ PC・注釈位置・SP・オペランドを変更せずトラップする。`global.set` も注釈の値幅フラグから得た語数に満たなければ、同じ状態とグローバル値を保持してトラップする。この検査はデバッグフックを呼ばない子モジュールにも適用する。

<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 Runtime** に属する。WASM バイトコードの逐次実行を担当し、上位層が要求する `ExecutionStrategy` コンセプト（`{ConceptHarnessDI}`）を満たすとともに、外部依存をすべて C++20 コンセプト（`ExecutionPlugin`, `RuntimeEventSink`, メモリ/vMMIO アクセスポート、HostCall ポート、同期線形メモリ一括コピーポート、不変 `ModuleView`）で反転・抽象化する。具象の vSoC・JIT 実装・デバッガ・ドライバに依存せず、Tier 3 拡張は選択可能なプラグインとして固定長トレース記述子と共有実行コンテキスト上で協調する。

Native実装では、命令意味論と固定スタック操作を担うRuntime APIの翻訳単位、CPSハンドラとディスパッチを担う翻訳単位、実行入口を担う翻訳単位を分離する。Tier 3のJIT Runtime API変換はTier 2の命令処理手続きを呼ぶ。ヘッダには宣言と型を置き、実装ファイルをincludeしない。両ライブラリはThinLTOで翻訳単位間の直接呼び出しを最適化する。 <!-- traceability: {META_3TierSeparation} {InterpreterContextStackless} -->

静的なopcodeハンドラ表と命令属性表は読み取り専用とする。Nativeの表は`constexpr`で構築する。参照実装も同じ固定長256スロットのハンドラ表を用い、可変の構築用領域を保持しない。ポインタ表のホスト上の再配置と、対象機での物理ROM配置は別に確認する。 <!-- traceability: {GLOBAL_Policy_Memory} {DirectBytecodeExecution} -->

構成確定時に [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の形式を使い、`local.get/set/tee` と `global.get/set` には注釈長・上位部の位置・マスクを定数として束縛する。`call` と `call_indirect` はそれぞれ独立に u8 版か u16 版を選ぶ。Native は専用ハンドラを `constexpr` 表に直接登録し、CPS の 4 引数を維持する。構成の組合せごとに表を並べず、命令ごとの形式参照と読出し関数への間接呼出しを省く。値幅と元命令幅は引き続き注釈から得る。

TS はランタイム生成時に選択済みの表を凍結し、起動処理・通常実行・コールバックで共有する。`local.get` は RPN 有効時にインライン RPN へ直接進む。RPN 無効かつ FAST の場合だけ積和タグを調べ、非融合時は構成で選んだ通常の読出しを使う。

## 3. 静的モデル

### 3.1 データ構造
- **`Interpreter`**: WASM命令の実行、コンテキスト管理、外部環境との連携をカプセル化した主要クラスである。
- **`execution_context`**: 仮想CPUレジスタ、コードビュー、CallStackビュー、現在のローカルフレーム基点、現在のオペランドスタック基点、現在のモジュール関数表・BasicBlock表、Interpreter注釈プールカーソル、現在のBasicBlockポインタ、スタックの基点・現在位置・上限、LOOP後方辺のyield状態、リニアメモリビューを保持する構造体である（物理サイズは対象ABIで確定、ARMv8-MはTBD）。
- **`オペランドスタック`**: WASM のオペランド値のみを保持する固定容量スタックである。コールチェーン全体を貫く1本の連続バッファとして動作する。呼び出しを跨いでもスタックは連続して配置される。
- **`ローカル値領域`（ローカル変数スタック）**: コールチェーン全体で共有する固定容量の、型情報を持たない32ビットワード領域である。型タグ、実行時オブジェクト、関数実行記述子を格納しない。各論理ローカルは必要な1または2ワードだけを占有し、同一フレーム内で幅を混在できる。Loaderは関数ごとにローカルのワードオフセットを表へ記録し、ワード幅は保持済みWASM型から導出する。サイズ表は保持しない。アクセス先は `current_local_base + local_offsets[local_index]` から得る。
- **関数呼出し記述子領域**: 同一実行コンテキスト内の呼出し元ごとに、関数番号と復帰BasicBlock番号を 1 語にまとめて積む固定容量のCallStackである。
- **Interpreter注釈プール**: LoaderがBasicBlockごとに実行時の導出値を格納する8bit列である。値の種類と幅は [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)、RPN 式注釈は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) を正本とする。`if`・`br`・`br_if`・`br_table`・`call`・`call_indirect` は元命令幅を省く。`br` と `br_if` は遷移先ブロック番号と保持語数を持つ。`br_table` は通常枝数と共通の保持語数に続けて、default を含む遷移先番号列を持つ。
- **BasicBlock注釈開始位置**　[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の共通表から入口 PC と注釈開始位置を対で取得する。TS は実行コンテキストの `current_block_index` から現在のブロックを直接参照する。関数viewは入口BasicBlock indexを持ち、CallFrameは復帰BasicBlock番号を持つ。命令を含まない復帰PCはゼロ長メタデータであり、JIT候補選定から除外する。終端命令は確定した遷移先の`interpreter_rel`を`rel`へ設定する。命令単位のoffsetは保持しない。
- **`interpreter_config`**: 2本の値スタック容量と `FB_CONF_INTERPRETER_YIELD_THRESHOLD` など、Interpreterの不変な構成情報である。LOOP後方分岐の回数しきい値はInterpreterが所有し、上位Runtimeは変更・上書きしない。

### 3.2 内部ブロック図
```mermaid
graph TD
    Ctx["execution_context<br/>各スタックの領域/境界/オフセットを保持"]

    subgraph Operand_Stack_Memory["オペランドスタック: 固定容量バッファ1"]
        Op0["呼出元のオペランド群 (Caller)"]
        Op1["呼出先のオペランド群 (Callee)<br/>呼出元の頂点に連続して開始"]
    end

    subgraph Local_Stack_Memory["ローカル値領域: 固定容量バッファ2"]
        Loc0["型情報を持たない32ビットローカル値: caller"]
        Loc1["型情報を持たない32ビットローカル値: callee"]
    end

    subgraph Call_Frame_Memory["関数呼出し記述子Stack: 固定容量メタデータ領域"]
        Frame0["外側の呼出し元の継続"]
        Frame1["直近の呼出し元の継続<br/>function_index / return_block_index"]
    end

    Engine[Interpreter Engine] -- execution_context --> Ctx
    Ctx -. "オフセットで参照" .-> Op1
    Ctx -. "オフセットで参照" .-> Loc1
    Engine -. "descriptorを管理" .-> Frame1
    Op0 -- "下から上へ成長・関数を跨いで連続" --> Op1
    Loc0 -- "下から上へ成長" --> Loc1
    Frame0 -- "下から上へ成長" --> Frame1
```
オペランド、ローカル、関数呼出し記述子の各領域は独立した固定容量バッファであり、入口でそれぞれの残容量を検査する。ゲスト関数間では同じオペランドスタックを共有し、呼出し元の生存値の直後に結果語を残す。復帰時の移動条件は §3.3 に従う。

### 3.3 主要なクラス・構造体・配列・定数
<!-- traceability: TEST-INTP-92 -->

#### インタープリタ（Interpreter）クラス
依存関係（vSoC環境等）と実行状態、命令属性情報をカプセル化する。

TypeScript参照実装（`experiments/tssim`）は `WasmInterpreter` で呼出状態生成・実行完了・トラップ確定を行う。C++ インタープリタは `NativeInterpreter.call()` で単独実行できる設計とする。JIT実行ではInterpreter構成時にネイティブ実行拡張を接続し、同じ `NativeInterpreter.call()` から同じ CPS 経路を使う。上位RuntimeにJIT選択や実行APIを持たせない。

実行に必要な `memory`、host function、vMMIO 等の外部資源は呼び出し側が明示的に注入し、インタープリタがJIT専用の初期化経路を持たない（{ExplicitResourceInjection}）。 <!-- definition: {ExplicitResourceInjection} --> テスト専用の起動・検査APIを製品側へ追加せず、テストは製品の実行境界を通じて状態を構成する（{GOTCHA-INTP-20}）。 <!-- definition: {GOTCHA-INTP-20} -->

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 統合コンテキスト | 実行コンテキストおよびリニアメモリ情報（ctx） | 構造体への参照 | `execution_context` (非所有) |
| Opcode属性表 | 処理区分を含む各命令の属性フラグを保持する。1 opcode 1 Byte、1 bit が 1 性質で、Interpreter と JIT が同じ表を読む（正本は ABI ヘッダ `opcode_attributes.hxx`） | 固定長メタデータ | ハンドラ表とは独立して関数ポインタを保持しない |
| Opcodeハンドラ表 | opcodeから同じ関数型の命令ハンドラを選ぶ | 固定長関数ポインタ表 | `ctx`, `ip`, `sp`, `rel`の順で受け取る。主opcodeは256エントリ、`0xFC`の副opcodeは対応部分集合の固定長表。未対応スロットへの到達は内部不変条件違反として `assert` で停止する |

#### 実行コンテキスト（execution_context）
<!-- traceability: {PositionIndependentCode} {ContextPointerRegister} {MemoryBoundaryCheck} {EnvironmentPointer} {WasmCodeSectionPC} -->
WASMゲストの全実行状態を管理する。JIT/Interpreter 共通の仮想CPUレジスタ群として設計する（{VirtualCpuContextRegs}）。 <!-- definition: {VirtualCpuContextRegs} -->

**独立した固定構造体としての配置**:
`execution_context` は、単体の固定サイズ構造体（物理サイズは対象ABIで確定、ARMv8-MはTBD）である。オペランド領域、ローカル値領域、関数呼出し記述子領域のいずれにもインライン配置されない。ハンドラは`ctx`、命令カーソルポインタ`ip`、オペランドスタック位置ポインタ`sp`、Interpreterでは注釈プール、JIT traceではtrace定数プールを指すカーソル`rel`を受け取る。`ctx`、`ip`、`sp`は実行状態を表す3論理引数である（{CPS_3Args}）。現在のローカルフレーム基点は`ctx.current_local_base`から取得し、スタック頂点値は共有オペランド領域から読む。物理レジスタと退避規則は対象ABIで定義する。

通常の CPS 継続ではハンドラ引数の `ip`、`sp`、`rel` が現在位置を表す。基本ブロックの切替えでは `current_block` を更新し、次のハンドラへ現在位置を渡す。ブロック末尾という理由だけで実行コンテキストへ書き戻さない（{OperandSpSyncBoundary}）。 <!-- definition: {OperandSpSyncBoundary} -->

実行コンテキストを読む観測処理、JIT、ホスト呼出しへ渡す前に、その契約が参照する状態を同期する。戻った後は相手が更新した状態を引き継ぐ。yield、デバッグ停止、trap、完了では制御を返す前に状態を確定する。再開可能な停止では次に実行する位置、trap では障害命令の位置を残す。

##### 4引数の引渡し（ディスパッチ境界）

| 項目名 | 機能と役割 | 型分類 | 物理レジスタ |
| :--- | :--- | :--- | :--- |
| 実行コンテキスト | `execution_context` 構造体自身へのポインタ | 論理引数 | 第1引数。物理レジスタは対象ABIで定義する |
| 命令カーソル (`ip`) | アクティブ関数コード内の現在命令を指すポインタ | 論理引数 | 第2引数。物理レジスタは対象ABIで定義する |
| オペランド領域の現在位置 (`sp`) | `オペランドスタック` の現在位置を指すポインタ | 論理引数 | 第3引数。物理レジスタは対象ABIで定義する |
| 相対データカーソル (`rel`) | Interpreter命令の即値・幅またはJIT traceの定数値を指すポインタ | 論理引数 | 第4引数。物理レジスタは対象ABIで定義する |

##### `execution_context` 論理レイアウト（物理サイズ・オフセットは ARMv8-M で TBD）
<!-- definition: {ExecutionContext_Layout} -->

`execution_context` の固定フィールドを示す。値スタックとローカル値領域は、それぞれ基点・現在位置・上限をポインタで保持する。ハンドラ連鎖中の現在位置は`sp`引数が保持し、`execution_context.operand_stack_pointer`は実行境界へ戻る際の保存値としてだけ使う。高頻度フィールドを先頭側に集約し、物理サイズ・各オフセットは対象ABI（ARMv8-M）で確定する（TBD）。CallStack深さは `call_stack->size` から取得し、コンテキストへ複製しない。

| 項目名 | 機能と役割 | 型分類 | 備考 |
| :--- | :--- | :--- | :--- |
| 現在のローカルフレーム基点 (`current_local_base`) | 現在の関数ローカル領域の先頭 | ポインタ | 物理オフセットは TBD |
| 現在のBasicBlock (`current_block`) | 実行中または次に開始するBasicBlockへのポインタ | 非所有ポインタ | 物理オフセットは TBD |
| 現在のオペランドスタック基点 (`current_operand_stack_base`) | 現在の関数のbranch stack base | ポインタ | 物理オフセットは TBD |
| 現在のモジュール関数表 (`current_module_functions`) | 現在のモジュールの関数実行記述子配列の先頭 | 非所有ポインタ | 物理オフセットは TBD |
| リニアメモリ基点 (`linear_memory_host_base`) | 実行中に借用する実体メモリの先頭 | ポインタ | 物理オフセットは TBD |
| 実行フラグ (`runtime_flags`) | CPSの終端理由と実行状態を表す | ビット集合（32bit） | CPS終端理由は実行境界内だけで使用し、ABI復帰前に消去する |
| LOOP後方分岐回数 (`loop_jump_count`) | 協調yieldまでに取得した後方辺数 | 32bit符号なし | 物理オフセットは TBD |
| LOOP後方分岐しきい値 (`loop_jump_threshold`) | 協調yieldまでの後方辺数 | 32bit符号なし | 物理オフセットは TBD |
| 現在のコードサイズ (`current_code_size`) | 現在の関数コードの有効バイト数 | 32bit符号なし | 物理オフセットは TBD |
| 現在のモジュールBasicBlock表 (`current_module_blocks`) | 現在のモジュールのBasicBlock記述子配列の先頭 | 非所有ポインタ | 物理オフセットは TBD |
| CallStack (`call_stack`) | CallFrame配列の非所有アドレス | ポインタ | 物理オフセットは TBD |
| 現在のコード (`current_code`) | 現在の関数コードの非所有基点 | ポインタ | 物理オフセットは TBD |
| オペランドスタック上限 (`operand_stack_limit`) | オペランドスタックの終端 | ポインタ | 物理オフセットは TBD |
| ローカル値領域位置 (`local_stack_pointer`) | 次の空きwordを指すローカル値領域位置 | ポインタ | 物理オフセットは TBD |
| ローカル値領域上限 (`local_stack_limit`) | ローカル値領域の終端 | ポインタ | 物理オフセットは TBD |
| CallFrame基点 (`call_frame_base`) | このコンテキストが使う CallFrame 区間の先頭 | ポインタ | 物理オフセットは TBD |
| オペランドスタック基点 (`operand_stack_base`) | このコンテキストが使うオペランド区間の先頭 | ポインタ | 物理オフセットは TBD |
| オペランドスタック位置 (`operand_stack_pointer`) | 次の空きwordを指すオペランドスタック位置 | ポインタ | 物理オフセットは TBD |
| ローカル値領域基点 (`local_stack_base`) | このコンテキストが使うローカル区間の先頭 | ポインタ | 物理オフセットは TBD |
| Interpreter注釈プール位置 (`rel`) | Runtime API境界からInterpreterを再開するときの注釈カーソル | ポインタ | 物理オフセットは TBD |
| 命令カーソル (`ip`) | アクティブ関数コード内の命令オフセット | 32bit符号なし | 物理オフセットは TBD |
| trap (`trap_code`) | 最後に発生したtrap | 32bit符号なし | 物理オフセットは TBD |
| リニアメモリ有効サイズ (`linear_memory_size`) | 現在のモジュールに束縛されたリニアメモリ実体の現在長（バイト） | 64bit符号なし | 物理オフセットは TBD |

中断中の呼出しも [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) §1 の束縛を保つ。vIRQ ハンドラやホスト呼出しが同じ実体を拡張した場合、再開前から新しい長さを参照する。アドレス窓の上限は変えない。

[AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `AddressSpace.growth_visibility` は実体ごとの長さの変化、`growth_refused` は上限超過時の状態保存、`growth_opens_range` は拡張でアドレス窓内の範囲が新たにアクセス可能になる条件を扱う。実行経路は [interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) の TEST-INTP-100 で確認する。

構造体全体の物理サイズとオフセットは対象ABI（ARMv8-M）で確定する（TBD）。コード、各値スタックの基点・位置・上限、CallStack配列とその基点、現在のローカルフレーム基点・オペランドスタック基点・モジュール関数表・モジュールBasicBlock表、Interpreter注釈プール位置は非所有ポインタとしてコンテキストから参照する。`ip`は関数コード内のオフセットであり、CPS handlerの`sp`と`rel`はそれぞれ共有オペランド領域と注釈領域を指す。通常命令は注釈の読出しに伴い`rel`を前進させる。制御を移すRuntime APIは確定した遷移先の`ip`、`current_block`、`rel`を設定する。CPS終端となる遷移だけ、Runtime APIは`false`を返す。次のハンドラは確定済み状態を使い、到達先の再判定や`rel`の再計算をしない。スタック頂点値は共有値スタックを正本とし、ABI引数に複製しない。`current_block`は同じ実行コンテキストを手がかりにLoaderのBasicBlock metadataを直接参照するために使う。CallStack深さはCallStack自身から読み、重複フィールドを持たない。 `{ExecutionContext_Layout}`

参照実装（`experiments/tssim`）はロード時に確定した制御命令の遷移先とスタック復元値を単一の `annotationPool` に保持する。実行時は `rel` が指す注釈から遷移先のブロック番号を読み、基本ブロック表を直接引く。ネイティブ実装は同じ導出値をInterpreter注釈プールに保持する。制御命令は実行時に制御フレームを積まず、branch時は対象stack baseへSPを戻して結果wordを復元する。

ランタイムはオペランド、ローカル、CallFrame の固定長配列を各 1 本所有する。登録モジュールにはメモリ、グローバル、テーブル、インポート束縛を保持し、実行スタックを保持しない。値領域の所要バイト数はランタイム数 × 4 ×（オペランド語数 + ローカル語数）であり、CallFrame は別に計上する。

モジュール間呼び出し、vIRQ、追加モジュールの start は、各配列の使用済み区間の直後から使う。協調 yield と IPC 待ちのいずれでも、中断中の最深の呼び先までを使用中とする。中断した実行から新しい呼び先へ移る境界は呼出し深さを 1 消費する。各入口で残容量を検査し、超過した関数の本体を実行しない。復帰またはトラップで借りた区間を破棄し、呼出し元の使用済み区間を保つ。追加の配列は確保しない。

vIRQ の配送で関数の別名を解決するだけでは呼出し深さを消費しない。解決先の引数を含むローカル語数と最大オペランド語数を用い、5 引数を受け渡すための仮の呼出し枠やオペランド領域を別途要求しない。本体に入った後は、他モジュールの関数を呼ぶときも通常の呼出し規則に従う。新しいモジュールの先頭フレームをハンドラの入口として扱わない。

<!-- traceability: {MultiModule_Support} {CooperativeMultitasking} {OneRuntimeOneGuest} TEST-INTP-93 TEST-INTP-94 TEST-INTP-95 -->
同一ランタイムの直接呼び出しと間接呼び出しは、リンク先のモジュールが変わっても一つのゲスト呼出し列を構成する。呼出し元の次の命令位置と生存値を保存し、呼出し先のコード、メモリ、グローバル、テーブルを使う。呼出し元タスク、実行ステップの予算、LOOP 後方辺の累積回数を引き継ぐ。vIRQ ハンドラの実行中かどうかをモジュール間で引き継ぎ、[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §4.2.1 の検査に使う。専用ホストコールには実際に import を実行した関数のモジュールを実行文脈から伝える。vIRQ の登録権限は [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) の `register-virq-dispatcher` に従う。モジュール境界で実行ループを新設したり yield を消費したりしない。

ゲスト関数間では、再エクスポートを経由する場合も、引数の各語をビット列のまま渡す。[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `GuestCall.argument_words` は、各引数の語数が型に一致するとき、共有スタック末尾からローカル領域へ移した引数を配置表に従って読み出すと、元の引数ごとの語列が得られることを示す。

協調 yield は実行中のゲスト全体を中断する。再割当後は最深の呼び先で中断した操作の次から続ける。ホスト呼び出しを再発行しない。IPC 待ちは同じ呼出し列を保持し、完了するまで後続命令を実行せず、完了結果を一度だけ渡す。関数の正常復帰で直近の呼出し元のモジュールと命令位置を復元し、結果語を渡す。再エクスポートだけの入口はその結果をそのまま返す。trap とゲスト終了時は呼出し元の後続命令を実行しない。

トラップを検出した実行器は発生時のモジュール ID、関数番号、モジュール内の PC、原因コードと理由を一つの障害情報に固定する。呼出し元の復帰先 PC はそのままにし、フレームを閉じながら同じ障害情報を外側へ渡す。観測順は [runtime_observability.md](docs/components/tier2_runtime/runtime_observability.md) §4.2 に従う。`GuestCall.one_trap` は任意のモジュール間呼出し列で最深フレームの障害が保存され、トラップ 1 件に続く終了列が展開したフレーム列と一致することを示す。

[Frame.lean](experiments/lean4/Fireball/Tier2/Interpreter/Frame.lean) の `GuestCall.same_stack` は任意段のモジュール境界を通常のフレーム列に展開しても、中断理由、最深の実行位置、呼出し元の順序が一致することを帰納的に示す。`resumes_leaf` は通常の yield と IPC 完了での結果の引渡しと未完了時の待機を、`imported_return` は同一モジュール内の復帰との一致を示す。

[Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean)・[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `RuntimeStack.nested_fits` は各配列で入れ子の要求量の合計が残容量以内なら全入口を通過できることとその逆を示す。`suspended_prefix` は書込み先を借用区間に限定する前提で中断中の値の保存を示す。個々の命令の書込み先はこの定理の前提である。 `GuestCall.refused_call_preserves_stack` は、引数を除いた基点で容量を検査し、深さ・ローカル・オペランドのいずれかが不足した場合に、呼出し元の引数を含む生存語列とその長さが変わらないことを示す。

**共有オペランドスタックの不変条件 (`{SharedOperandStack}`)**: <!-- definition: {SharedOperandStack} -->
オペランドスタックをWASM値の格納先とする。`sp`はスタック頂点の次を指す。Interpreter/JIT間の遷移、Runtime API呼出し、トラップ処理は共有オペランドスタックと`execution_context`を正本にする。対象アーキテクチャ間でこの状態契約を共有する。

**WASM Code section 相対PC (`{WasmCodeSectionPC}`)**:
WASM PCは、当該モジュールのCode section payload先頭を0とし、命令の最初のバイトまでのオフセットで表す。payload先頭はsection IDとpayload lengthのLEB128の後であり、payload内の関数数、各body size、locals宣言を含む。PCは関数body内オフセットでも、WASMファイル全体のオフセットでも、ネイティブアドレスでもない。LoaderはCode section payloadのファイル位置を保持し、命令のファイル位置からpayload先頭位置を減じてPCを得る。

この座標はDWARF for WebAssemblyが定めるCode section相対命令位置と一致する。命令アドレスは命令先頭バイトを指す。参照: [WebAssembly tool-conventions: DWARF Code Addresses](https://github.com/WebAssembly/tool-conventions/blob/main/Dwarf.md#code-addresses)、[Wasmtime: DWARF PC lookup](https://docs.wasmtime.dev/api/src/wasmtime/runtime/trap.rs.html)。

PCはモジュール内の座標であり、異なるモジュール間では同じ値を取り得る。PCをキーとしてモジュール横断の状態を保持する場合は`(module_id, pc)`を使う。モジュール内では各命令がCode section payload内の異なるバイト位置を持つため、関数を含めた命令位置を一意に識別できる。

#### 関数呼出し記述子
<!-- traceability: {PositionIndependentCode} {ContextPointerRegister} {MemoryBoundaryCheck} {EnvironmentPointer} {CPS_3Args} -->
同一コンテキスト内のゲスト関数呼出しでは、入口検査に成功してから呼出し元の継続を CallStack に積む。関数メタデータはモジュール内の関数表で共有し、命令実行中にコードや制御表を再検索しない（{CallFrameMetadataCache}）。 <!-- definition: {CallFrameMetadataCache} -->
呼出し先のローカル値は現在の空き位置から確保し、実行中の両基点は `execution_context` に置く。`オペランドスタック`と`ローカル値領域`は型情報を持たない32ビットワード列であり、記述子、戻りPC、型情報を格納しない。各ローカルの開始オフセットとワード数はLoaderが関数単位で前計算し、値は必要なワード数だけ連続配置する。値の有効ワードは関数シグネチャに従う。i32/f32は1ワード、i64/f64は2ワードを占有する（{UntypedWordLocalRegion}）。 <!-- definition: {UntypedWordLocalRegion} -->

`local.get`, `local.set`, `local.tee` は型を解釈しない。非融合命令ではロード時に解決した `packed_slot` からフレーム内の語位置と幅を得る。必要な 1 または 2 ワードをオペランドスタックとの間で生コピーする（{RawWordLocalCopy}）。 <!-- definition: {RawWordLocalCopy} --> 型付き演算や ABI 境界の読み書きのみが、既知の型に応じて値を解釈する。オペランドスタックはコール境界を跨いで連続する。`call`と`call_indirect`はC++命令ハンドラから呼ぶRuntime APIが呼出し先の選択、frame設定、型検査を行う。通常構成では定義済みゲスト関数の入口を確定し、そのまま CPS 列を継続する。トレース末尾の未実行の呼出しは、トレースから戻った JIT ハンドラが同じ呼出しハンドラへ末尾継続して処理する。復帰時は保存した 2 番号から関数のメタデータと復帰先の BasicBlock を取得し、共通の進入処理から呼出し元を再開する。import・host callは既存のInterpreter/Runtime境界へ戻り、ホスト呼び出しの完了（[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md#43-トラップ状態プロトコル)）後に呼出し元を再開する。関数復帰はC++命令ハンドラから呼ぶRuntime APIが処理し、最上位の完了を上位Runtimeへ返す。Fireball host import の `fireball_call` も実行エンジンからホストハンドラへ直接接続し、SYSCTL/vMMIO syscall vectorを経由しない（{DirectHostCallBinding}）。 <!-- definition: {DirectHostCallBinding} -->

`global.get` と `global.set` は Loader が解決した番号で当該モジュールの値配列を直接参照する。実行時に番号と可変性を再検査しない。通常の `global.set` は注釈の値幅フラグに従い 1 語または 2 語を取り出し、入力不足を再検査しない。

値スタックは型タグを持たない32ビットワード列とし、型は各命令の操作側で解釈する（{UntypedWordStack}）。 <!-- definition: {UntypedWordStack} -->

**ローカルレイアウト表 (`{LocalLayoutTable}`)**: <!-- definition: {LocalLayoutTable} -->
Loaderは関数の全ローカルについて、引数を先頭に含むワードオフセットとワード数を一度だけ計算する。ローカルは連続配置し、i32/f32は1ワード、i64/f64は2ワードを占有する。同一フレーム内でサイズを混在できる。
オフセット表はローカルあたり16bitで保持する。幅は保持済みlocal typeから決定する。`local_slot_count` は全ローカルのワード数の合計である。
非融合命令の幅とスロットの配置は [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md) に従う。JITコンパイラは`local.get`、`local.set`、`local.tee`を操作・型別のステンシルへlowerし、trace compile時に解決したword offsetを命令へ直接書き込む。offset別のステンシルvariantやRuntime API経路は設けない。
**設計理由**: 32bitローカルだけのフレームの使用量を保ち、wide localがある場合も他のローカルへ余分なslotを割り当てない。RAM追加分はロード時offset表の2バイト/ローカルである。

| 項目名 | 機能と役割 | 型分類 | 備考 |
| :--- | :--- | :--- | :--- |
| 呼出し元の関数番号 (`function_index`) | import 関数を含むモジュール内の番号 | `function_index_t` | 下位 16bit |
| 復帰BasicBlock番号 (`return_block_index`) | 呼出し直後の BasicBlock のモジュール内番号 | `block_index_t` | 上位 16bit |

CallFrame は 32bit の 1 語とする。両番号の型と予約値は [jit_abi.md](docs/components/tier2_runtime/jit_abi.md) に従う。呼出し先へ切り替える前に、呼出し元の実行中の関数番号と `current_block.next_block_index` を保存する。[interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) の呼出し注釈は直接呼出しでは関数番号、間接呼出しでは型番号を命令幅に続けて持つ。使用中の区間はスタックの深さで判定する。1 枠は 4 バイト、32 枠の配列は 128 バイトである。TS の静的 RAM 見積もりでは配列の管理分 8 バイトと、ルートを含む観測用の相関 ID 配列（深さ上限 + 1 個の u32）を別に計上する。 `{CallFrame_Layout}` <!-- definition: {CallFrame_Layout} -->

同一コンテキスト内での復帰では、1 語を取り出し、2 つの表を独立に引く。定義関数だけを並べた `current_module_functions` には `function_index` から import 関数数を引いた位置でアクセスする。`current_module_blocks` には `return_block_index` で直接アクセスする。

得られた関数とブロックを使い、次の順に呼出し元を復元する。計算単位は 32bit ワードである。

1. 呼出し先の `current_local_base` までローカル領域の現在位置を戻す。この位置から呼出し元の関数の `local_slot_count` を引くと、呼出し元のローカル基点になる。
2. 呼出し先のオペランド基点から結果語を残し、不要な中間値を除いた後の SP を確定する。この SP から復帰ブロックの `entry_stack_words` を引くと、呼出し元のオペランド基点になる。入口語数は [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の分割規則に従う。
3. 保存した関数番号と関数のコードサイズを設定し、復帰ブロックから `current_block`、`ip`、`rel` を復元する。トラップやゲスト置換で観測を閉じる場合も、待機中の呼出し元の関数番号は下位 16bit から、PC は復帰ブロックの先頭から得る。

コンテキストの最上位で復帰するときは、そのコンテキストの CallStack の基点で止める。モジュール間呼出しや vIRQ で中断中の親の領域から記述子を取り出さない。

[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `GuestCall.frame_roundtrip` は、有効な 2 番号を 1 語に格納して元に戻せることを示す。`GuestCall.resolve_packed_frame` は、定義関数と復帰先が各表の所定の位置にあれば、格納した語から両方を取得できることを示す。

直接呼出しと間接呼出しは [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の構成別の読出し方法で番号を取得する。`GuestCall.return_block_cursor` は、各呼出しの構成上限から求めた注釈長を使い、Loader の `GuestCall.checkSuccessor` が復帰ブロックを受理したとき、復帰後のPC・注釈位置・結果を含むオペランド列が逐次実行と一致することを示す。`GuestCall.return_via_successor` は、呼出し元の通常継続先を CallFrame に詰め、復帰時に引き直して同じ結果を得ることを示す。この前提は `TEST-INTP-27` で直接・間接呼出しの両方について照合する。`GuestCall.restore_caller_bases` は、ローカル語数と復帰先の入口語数が実際の配置と一致すれば、任意の中間値を除いた後に両基点を復元できることを示す。中断した親の領域がある場合を `TEST-INTP-103` で照合する。

正常復帰では、呼出し元の実行状態と結果語がそろってから、復帰先ブロックのJIT観測・実行を一度だけ判定する。ホスト呼出しで明示的にyieldした場合は再開時、IPC待ちでは応答確定後に判定する。再エクスポートだけの中継や最上位の完了には復帰先ブロックがない。`GuestCall.return_dispatch_once` は、任意回の未完了を経ても最初の正常完了時だけ復帰先の状態をディスパッチに渡すことを示す。各経路での通知時点と常駐traceへの移行は `TEST-INTP-98` で照合する。

#### 静的制御遷移メタデータ
<!-- traceability: {CPS_3Args} {ContextPointerRegister} {PositionIndependentCode} -->
Loader は型検証済みの命令列を走査し、分岐位置から内側のラベルを深さ 0 として外側へ数える。各ラベルの復元基点は引数を除いた入口の高さを現在の関数のオペランド基点からの語数で表す。ネスト上限をロード時に検査し、実行時の ControlFrame 配列は持たない。各深さを次の規則で [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) の分岐レコードへ解決する。

| ラベル | 遷移先 | 保持する語 |
| :--- | :--- | :--- |
| `block`、`if` | 対応する `end` の直後 | 結果 |
| `loop` | ループ先頭の基本ブロック | ループ引数（MVP では 0 語） |
| 関数 | 復元基点を 0 として通常の関数復帰へ進む | 関数結果 |

- `br` は指定された分岐レコードを適用する。`br_if` は条件を消費し、非ゼロなら同じ規則を適用する。ゼロなら条件より下の全語を保ち、現在の基本ブロックの通常継続先へ進む。
- `br_if` 不成立、`if` 真側、`call`・`call_indirect` の復帰先はすべて直後のブロックである。Loader（[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md)）が後続の入口を検査済みなので、実行時は `next_block_index` から入口 PC と注釈位置を取得する。
- `br_table` の通常枝と default は同一のラベル型を持つ。索引を 1 語消費し、符号なし 32 ビット値が通常枝数未満ならその添字の遷移先番号、それ以外は末尾の default を選ぶ。選んだ番号とヘッダの保持語数で通常の分岐と同じ復元処理を行う。各枝の深さと復元基点は異なってよい。
- 分岐成立時は遷移先の入口高さから保持語数を引き、復元基点を求める（`target.entry_stack_words - result_words`）。関数ラベルではブロック表を引かず、基点を 0 とする。基本ブロックへ進む場合は、PC・ブロック参照・注釈位置を確定してから JIT の観測・実行を判定する。JIT からブロック途中へ戻る場合も復帰 PC を含むブロックを現在の参照とし、先頭への再進入として扱わない。 同一関数内で実際に取った `br`・`br_if`・`br_table` の辺は、遷移先の `head_pc` が分岐命令の PC 以下なら後方辺とする。構造化制御では包含するループの入口だけがこの条件を満たす。前方のブロックを抜けた先が別のループ入口でも計数しない。

`block` と `loop` は注釈の消費処理を共有する。元命令幅だけ PC を、1 バイトだけ注釈位置を進め、ブロック参照とオペランド列を維持する。`block` では入口を判定しない。

`end` は注釈を読まない。関数末尾（`ip + 1 == function.endPc`）なら関数復帰処理へ進む。それ以外は PC だけを 1 進め、その場で基本ブロックの終端を判定する。現在の基本ブロックの終端に達したときだけ `next_block_index` へ移る。ブロック内の `loop` 末尾では直後の命令を実行する。

`else` は真側の末尾で実行する。現在のブロックの `next_block_index` から対応する `end` 直後のブロックを引き、オペランド列を保ったまま PC・注釈位置・ブロック参照をその入口に切り替える。逐次進入時の PC・注釈位置の加算は行わない。偽側の注釈が空なら、PC が飛んでも注釈位置は変わらない。

逐次実行で `loop` 入口に達した場合、PC と注釈位置が次のブロックを指したまま、ブロック参照の更新を `loop` の注釈消費直前まで遅らせる。単一ステップ終了、命令数上限、デバッグフックが先に来れば、その時点で状態を公開する前に確定する。PC が表の物理的に次の入口 PC と一致するときだけ、その入口の注釈位置の一致を確認して参照を更新し、JIT の観測・実行を一度行う。JIT が停止または別の PC へ移った場合は元の注釈を消費しない。関数入口や分岐で進入済みの場合は重複して処理しない。逐次進入は後方辺に数えない。

結果語はスタック頂点から復元先の基点へ、語順とビット列を保って引き継ぐ。分岐では現在の関数のオペランド基点に上記の語数を加えた位置、ゲスト関数から呼出し元への復帰では呼出し先のオペランド基点を復元先とする（{StaticBranchResultPreserve}）。 <!-- definition: {StaticBranchResultPreserve} -->
<!-- traceability: {SharedOperandStack} TEST-INTP-102 -->

- 結果がない場合、または結果列の先頭が復元先と一致する場合は、語を移動しない。
- 復元先と結果列の間に不要な中間値がある場合は、結果語だけを復元先へ詰める。移動元と移動先が重なる場合も、移動前の結果列を保持する。
- 復元先より下の生存値を保ち、`sp` を復元先に結果語数を加えた位置に設定する。関数ラベルへの分岐で復元済みなら、復帰処理で再度移動しない。

共有値領域の巻き戻しは保存位置へのSP更新で行い、要素ごとのpopを繰り返さない。`{GOTCHA-INTP-16}` <!-- definition: {GOTCHA-INTP-16} -->

`if` は条件 1 語を消費し、その下の全語を保つ。非ゼロなら現在のブロックの `next_block_index` で直後のブロックへ進む。ゼロなら注釈の `else_block_index` で `else` 直後へ、`else` がなければ対応する `end` 直後へ移る。どちらも実行時制御フレームを生成しない。`{StaticIfFalseEdge}` <!-- definition: {StaticIfFalseEdge} -->

JIT も `if` の真側、`br_if` の偽側、`else` の合流先には通常継続先を使う。`if` の偽側と成立した明示的な分岐の遷移先は各命令の注釈から取得する。`{JitTerminalBranchEdge}` <!-- definition: {JitTerminalBranchEdge} -->

#### 静的branch edgeによるスタック復元
<!-- traceability: {SharedOperandStack} {StaticBranchResultPreserve} {StaticIfFalseEdge} {JitTerminalBranchEdge} {CallFrame_Layout} -->

```mermaid
flowchart TD
    Start([分岐命令]) --> Test{命令}
    Test -- br_if --> Cond{条件を消費}
    Cond -- ゼロ --> Fallthrough[通常継続先へ進む]
    Cond -- 非ゼロ --> Edge[遷移先番号と保持語数を取得]
    Test -- br --> Edge
    Test -- br_table --> Select[索引を消費し通常枝または default を選択]
    Select --> Edge
    Edge --> Move{結果があり、復元先と結果列の先頭が異なるか}
    Move -- はい --> Copy[結果語だけを復元先へ移動]
    Move -- いいえ --> Restore[SPを復元先と結果語数から確定]
    Copy --> Restore
    Restore --> Target{targetは関数復帰か}
    Target -- はい --> Return[関数復帰]
    Target -- いいえ --> Dispatch[target BasicBlockからdispatch]
```

#### インタープリタ構成（interpreter_config）
<!-- traceability: {META_ConfigurableSystem} -->
各値は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.1、§3.3.4 で検証済みの構成から受け取る。実行中に値域を再検査しない。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| `オペランドスタック` 容量 | `オペランドスタック` バッファの総バイト数 | バイト数 | 32bit符号なし（[`system_config.md`](docs/components/tier1_core/system_config.md) の `FB_CONF_INTERP_OPSTACK_SIZE`） |
| `ローカル値領域` 容量 | `ローカル値領域` バッファの総バイト数 | バイト数 | 32bit符号なし（[`system_config.md`](docs/components/tier1_core/system_config.md) の `FB_CONF_INTERP_LOCALSTACK_SIZE`） |
| LOOP 後方分岐しきい値 | 自動 yield までに実際に取る LOOP 後方辺の数 | 回数 | 32bit符号なし（[system_config.md](docs/components/tier1_core/system_config.md) の `FB_CONF_INTERPRETER_YIELD_THRESHOLD`） |

#### オプコードハンドラ / トレース実行（opcode_handler / exec_trace）
<!-- traceability: {JIT_RuntimeAPI} {ContextPointerRegister} {EnvironmentPointer} {JIT_RegisterMapping} {CPS_3Args} -->

**ネイティブの呼出規約**　[jit_abi.md](docs/components/tier2_runtime/jit_abi.md) の `{CPS_3Args}` に従い、Interpreter ハンドラと JIT トレース入口は `ctx`、`ip`、`sp`、`rel` の順で 4 引数を受け取る。Tier 2 の opcode ハンドラ表と属性表は独立した固定長の表とし、Tier 3 の JIT Runtime API 表と分離する。

| 呼出し先 | 戻り値と継続 |
| :--- | :--- |
| Runtime API | 命令の状態更新後、通常継続なら `true` を返す。trap、完了、yield、ホスト境界、デバッグ停止は理由を `ctx.runtime_flags` に記録して `false` を返す |
| Interpreter ハンドラ | `void (execution_context*, const uint8_t* ip, uint32_t* sp, const uint8_t* rel)`。Runtime API が `true` なら更新後の位置を次のハンドラへ末尾呼出しで渡す。`false` なら後続を呼ばず `run_step` に戻る |
| JIT トレース入口 | `bool` を返す。正常復帰時は終端 dispatcher が `ctx.rel` に選択した共通出口のポインタを一時設定する。Runtime API stencil は呼出し前に障害位置を記録できる。復帰後の処理は §4.1 に従う |

**TS 参照実装**　[interpreter.ts](experiments/tssim/src/tier2_runtime/interpreter.ts) のハンドラは `interp`、`ctx`、`opcode` を受け取る。`ip`、`operand_stack_pointer`、`rel` は `ctx` に保持する。`null` は更新した状態での継続を表す。`ExecOutcome` を得たらその命令列を終了し、逐次進入処理や後続ハンドラを実行せずに結果を実行ループへ返す。再開は別の継続として扱う。

- **トラップ契約（`{NonThrowingTrapContract}`）**: <!-- definition: {NonThrowingTrapContract} --> 実行中の WASM トラップは例外を送出せず、トラップコードと終了理由を `ctx` に記録して戻る。実行器は全アクティブフレームを破棄し、同期 API は正常値と混同せず明示的にトラップを返す（検証条件: [interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md#継続状態と資源境界の検証)）。

WASM オプコードごとのスタック遷移およびハンドラ実装マトリクスは `{ThreadedInterpreter}` を参照する。

**スタック頂点値の引渡しと対称性**:
実行環境情報は `execution_context` に含め、独立した環境引数を追加しない。第3論理引数`sp`はスタック頂点の次を指すポインタであり、TOS値を別引数として渡さない。トレースは共有オペランド領域へ状態を書き戻す。ARMv8-Mのレジスタ割当とトレース境界同期はTBDである。

### 3.4 Interpreter注釈プールとRPN式注釈

浮動小数点モードは Loader が注釈に反映し、命令ごとの設定照合を不要とする。[rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §4.1 の FAST 浮動小数点積和はプレーン実行でも単一の実行単位とする。この構成だけ `local.get` のハンドラが先頭バイトで通常幅と積和を識別する。

`f32.const` と `f64.const` は実行中のモジュールの ROM から読む。プレーン実行では現在の PC を使い、RPN では [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 の式内差分を使う。

RPN メモリ命令は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 の符号で幅別ハンドラに直接分岐する。ゼロ専用は基底をそのまま使う。他の 2 形式は符号なしの基底とオフセットの和を 32 ビットに切り詰めずに渡す。メモリ境界・アクセス権の検査とトラップ位置の復元は全形式で共通とする。

Interpreter注釈プールのレイアウトは [`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)、RPN式注釈（`{RPN_ExpressionEvaluation}`）の要素符号・評価規則は [`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) を正本とする。

**注釈位置の不変条件**　Interpreter の命令入口で、`ip` と `rel` は同じ関数の同じ実行単位を指す。`ip` は元の命令列、`rel` はその関数の注釈プールを基準にする。ネイティブでは第 4 引数のポインタ、TS ではプール先頭からのバイト位置で表す。

| 実行境界 | 次の注釈位置 |
| :--- | :--- |
| 同じ基本ブロック内の逐次実行 | 正常に消費した注釈のバイト数だけ `rel` を進める。注釈が空なら同じ位置を保つ。連結した RPN 式は消費した要素列全体を数える。通常の継続ではブロック表を引かない |
| 基本ブロック先頭への移動 | 分岐先の `headPc` と `entryRel` を対で採用する。後方辺では注釈位置が小さくなり得る。逐次進入では計算済みの両位置が入口と一致する |
| 定義関数の呼出しと復帰 | 呼出し先のプールに切り替え、入口の位置 0 から始める。復帰時は呼出し元のプールに戻し、復帰ブロックの入口を使う |
| JIT への移譲と復帰 | ネイティブのトレース実行中は `rel` が定数プールを指す。§4.1 に従って Interpreter に戻るとき、ブロック先頭には入口位置、途中や未実行の終端命令にはその命令の注釈位置を使う。TS の後方辺 yield では JIT がブロック番号と PC を渡し、Interpreter が入口位置を一度だけ取得する |

### 3.5 共有オペランドスタックの効果
<!-- traceability: {ExecutionContext_Layout} -->

1 本の正常な実行経路について、開始時に必要な語数 `R`、終了時の増減 `D`、開始時からの最大増加 `H` を 32 ビット語単位で表す。`D` は符号付きで、`R` と `H` は非負である。空列は `(0, 0, 0)`。`p` 語を取り出してから `q` 語を積む操作は `(p, q − p, max(0, q − p))` となる。読み残す入力も消費と再生成に含める。例えば幅 `w` の `local.tee` は `(w, 0, 0)`、`select` は条件を含めて `2w + 1` 語を消費し `w` 語を生成する。

実行順に A、B を合成すると、B の基点は A の終了位置になる。

| 合成結果 | 算出式 |
| :--- | :--- |
| 必要入口語数 | `R = max(Ra, Rb − Da)` |
| 増減 | `D = Da + Db` |
| 最大増加 | `H = max(Ha, Da + Hb)` |

この演算は結合的である。入口高 `S` と予約高 `M` に対して、途中の取り出しを含む全範囲の条件は `R ≤ S` かつ `S + H ≤ M`、出口高は `S + D` となる。分岐は条件消費・巻き戻し・保持値の移動を各辺の規則に従って扱う。トラップ時は正常終了の増減を適用せず、該当命令の状態復元規則に従う。これらは解析用の量であり、実行コンテキストや命令注釈にフィールドを追加しない。

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {JIT_RuntimeAPI} {ContextPointerRegister} {JitTerminalBranchEdge} {RawWordLocalCopy} -->
- **Threaded Dispatch with Continuation Passing Style**（`{ThreadedInterpreter}`）: <!-- definition: {ThreadedInterpreter} -->
  - ネイティブ実装では opcode で固定長関数ポインタ表を引き、`[[clang::musttail]]` で `ctx, ip*, sp*, rel*` を次ハンドラへ渡して末尾継続する（C++ コールスタックを増やさない）。
  - 逐次実行で元命令幅を必要とする可変幅命令は[interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) に従い注釈の幅フィールドまたは短形式のタグから `ip` の増分を得て、固定幅命令はハンドラ固有の定数幅で進める（実行中に LEB128 を再走査しない）。`execution_context.ip` は trap・実行境界で同期する。
  - 関数終端（`end`, `return`, 関数外分岐）は Runtime API で確定し、通常命令のディスパッチごとに終端判定しない。
  - 実行拡張の有無は入口時点で確定し、ホットパス内で拡張有無の条件分岐を行わない。
- **JIT コードとの呼び出し規約整合（`{Interpreter_LazyJITSwitch}`）**: <!-- definition: {Interpreter_LazyJITSwitch} -->
  - 基本ブロック進入処理は [jit_abi.md](docs/components/tier2_runtime/jit_abi.md) の呼出し契約に従って観測、通常実行、常駐トレースへの進入を選ぶ。常駐時は同じ 4 引数の JIT 専用 CPS ハンドラへ末尾継続する。
  - JIT ハンドラは接続時の表と枠番号からヘッダを得て、`rel` を定数プール用に切り替え、共通入口を通常呼出しする。直接チェイン専用入口は使わない。
  - `true` で戻ったらスタックを復元して選択した共通出口を読む。`opcode` は PC が先頭と一致しても該当命令へ、`head` はブロック番号から先頭 PC と入口注釈位置を得て共通の進入処理へ末尾継続する。トレースの呼出しは次の継続へ移る前に完了する。
  - `false` で戻ったら終端メタデータを読まず、記録済みの終了理由を保って `run_step` へ戻る。
- **WASM命令とRuntime APIの連携 (`JIT_RuntimeAPI`)**:
  - 各命令のRuntime APIはスタックボトム相対でオペランドとスタック長を更新する。正常時はRuntime APIが更新状態を継続へ渡し、終端時は実行理由をコンテキストへ記録して戻る。
  - JITは演算を直接生成するか、opcodeに対応するRuntime API stencilへlowerする。Runtime API内の数値演算loweringは対象ABIに従い、ARMv8-MのFPU構成と物理ABIはTBDとする。
- **分岐Runtime APIの処理**:
  - 深さ相対の分岐命令は、Loader注釈に記録したtarget block indexと結果word数を読む。
  - Runtime APIは§3.3 の規則でoperand stackを復元し、対象BasicBlockへ遷移する。実行時に制御frameを探さない（`{JitTerminalBranchEdge}`）。
- **スタック Pruning (Label Arity対応)**:
  - `br` 命令等の実行時、§3.3 のスタック復元規則に従って分岐先の基点と結果語数から `sp` を確定する。
- **JIT実行構成**:
  - TypeScript 参照実装は実行中の位置を `ExecutionContext` に直接保持する。ハンドラの反復と未連結トレース間の反復で末尾継続を表し、ネイティブのレジスタ退避回数はモデル化しない。
  - `NativeInterpreter.call()` は JIT の有無にかかわらず同じ実行ステップを使う。上位 Runtime は実行境界まで Interpreter を進める。JIT キャッシュの管理は Tier 3 が担う。
- **関数復帰の番兵**:
  - JITの `return` の扱いは`jit_runtime`の関数終了の文を正本とする。
  - JITは専用RETURN sentinelを生成しない。
  - 同一コンテキスト内の復帰では、return ハンドラが呼ぶ Runtime API が呼出し元の記述子をポップする。
  - トップレベル復帰のみ専用の RETURN sentinel PC を生成し、上位 Runtime が実行完了を判定する。
- **基本ブロック単位の JIT 昇格**
  - 判定点で [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の構成時に幅を確定した参照を読む。計数中だけ観測入口を呼び、観測不要は解釈実行を続ける。常駐時はスロット番号で直接進入する。
  - Tier 3 が計数し、閾値到達時に同期コンパイルする。trace 内部は観測しない。
  - Interpreter や vSoC は JIT キャッシュを直接参照しない。
- **LOOP 後方辺による協調 yield（ADR-INTERP-01、02）**:
  - Interpreter と JIT は同じ実行コンテキストの後方辺回数を更新する。しきい値到達時の停止位置と再開手順は §7.1.3 に従う。
  - 明示的な yield、ホスト境界、trap、トップレベルの完了は、しきい値に達する前でも処理する。`run_step` が返した終了理由を上位 Runtime が System に伝える。
- **VM観測フック**:
  - 関数、JIT、ホスト呼出、trapなど意味上のRuntime境界で、Tier 2 [`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md) のイベントをRuntime Event Sinkへ渡す。yield は発生元モジュール、再開 PC、理由を実行結果に載せ、制御を返す境界で発行する。命令ごとのイベントは発行しない。ブレークポイントによる実行制御はDebuggerプラグインへ、コールグラフ集計と時間計算はGuest Profilerプラグインへ委譲する。

#### WASM インタープリタのコンセプトコード
分岐の実行は [interpreter.ts](experiments/tssim/src/tier2_runtime/interpreter.ts) と [branch.test.ts](experiments/tssim/tests/branch.test.ts) で検査する。呼出しと中断は [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) と [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で検査する。

#### 選択された`0xFC`命令 ({WasmFCSubset})

RPN 有効時は [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の先頭バイトで飽和変換を識別し、現在の `rel` から式を実行する。通常経路は従来の 2 B を読む。`Tier2.FcHead.bulk` はメモリ操作との非衝突を、`saturation` は式の読出し開始位置と 2 B の削減を、`standalone` は両モードの単独変換後の PC と注釈位置を示す。
<!-- traceability: {WasmFCSubset} {MemoryBoundaryCheck} {JIT_RuntimeAPI} -->
[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) §4.3 が命令集合を検査する。Interpreter は注釈から受理済みの副命令番号を読み、通常実行と RPN 評価で同じ対応範囲を使う。未対応命令への到達には `{AssertTrapSeparation}` を適用する。正規の `unreachable` は実行時にその命令の PC でゲストトラップを起こす。飽和型数値変換は本書ではなく [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md) の規則に従う。JITは同じ変換を直接生成しない場合、JIT Runtime API tableから対応APIを呼び、通常継続なら同じtrace内の後続operationを実行する。

`memory.copy`と`memory.fill`は全オペランドを確定した後に端点を検査し、不正ならメモリとオペランドstackを部分更新しない。リニアメモリ端点はサイズ範囲を検査する。`memory.copy`ではBit 31が`1`の端点にFC=13（DYNAMIC）、FC=14（SHM）、FC=15（PASSTHROUGH）を指定でき、注入された同期線形メモリ一括コピーポート（`LinearMemoryCopyPort` コンセプト）経由で vDMA 同期転送を実行する。転送完了とCPU可視性を確認した後に次命令へ進む。リニアメモリ端点同士はCPU memmoveで処理する。vMMIO端点はvMMIO共通のバルク対応検査と PTE による権限・所有権検査に従う。`memory.fill`はリニアメモリだけを対象とし、値の下位byteをCPUで反復書込みする。線形メモリの結果は [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `bulkStep` で定義し、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) で全バイトと vDMA 呼出し回数を検査する。

#### 統合 Tiered ランタイムエンジン・コンセプトコード
実行経路の統合検証は、本コンポーネントのテスト仕様書と [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md) を参照する。ARMv8-Mの物理ABIとメモリ保護はTBDである。

### 4.2 状態遷移図
<!-- traceability: {JIT_RuntimeAPI} -->
```mermaid
stateDiagram-v2
    [*] --> Ready
    Ready --> Running: step
    Running --> Ready: yield
    Running --> Debugging: breakpoint
    Debugging --> Running: resume
    Running --> Trap: trap
    Trap --> Ready: handled
```

### 4.3 内部シーケンス
<!-- traceability: {JIT_RuntimeAPI} -->
#### Interpreter 実行シーケンス
```mermaid
sequenceDiagram
    autonumber
    participant V as vSoC
    participant I as Interpreter
    participant D as Debugger
    participant H as CPS handler
    participant R as Runtime API

    V->>I: run_step(ctx)
    Note over I,D: デバッグ有効時のみ境界で検査
    opt デバッグ有効
        I->>D: pre_check(ctx)
        D-->>I: continue
    end
    I->>H: 初回の入口または保存済みの継続へ進む
    loop 実行境界まで
        alt 命令を実行
            H->>R: 命令別 Runtime API
            R-->>H: 更新した状態と継続可否
        else 常駐トレースに進入
            H->>H: JIT ハンドラが共通入口を呼び、戻り値を処理
        end
        opt 継続可能
            H->>H: ブロック先頭でのみ進入判定し、次へ末尾継続
        end
    end
    H-->>I: 状態と終了理由を確定して復帰
    opt デバッグ有効
        I->>D: post_check(ctx)
        D-->>I: continue
    end
    I-->>V: 実行結果と終了理由を返す
```

#### `memory.copy`の内部vDMA委譲
<!-- traceability: {WasmFCSubset} {vDMA} {MemoryBoundaryCheck} -->
vMMIO 端点のバルク転送は注入された同期線形メモリ一括コピーポート（`LinearMemoryCopyPort`）の同期完了契約に従う。
本図は、Interpreterが転送完了とCPU可視性の確認を待って次命令へ進む境界を示す。

```mermaid
sequenceDiagram
    autonumber
    participant I as Interpreter
    participant V as vSoC copy service
    participant D as vDMA
    participant M as Guest linear memory
    participant P as vMMIO mapped memory

    I->>V: copy(dst, src, len)
    V->>V: dst/srcのアドレス種別と範囲を検証
    alt 範囲外
        V-->>I: trap（メモリ未変更）
    else リニアメモリ端点同士
        V->>M: CPU memmove copy
        V-->>I: 完了
    else DYNAMIC・SHM・PASSTHROUGH端点を含む
        V->>V: vMMIO共通権限・所有権検査
        V->>D: guest address間copy
        D->>M: 転送（リニア端点）
        D->>P: 転送（vMMIO端点）
        D-->>V: 転送完了
        V->>V: 完了とCPU可視性を確認
        V-->>I: 完了
    end
    Note over I,V: 完了とCPU可視性の確認後にのみ次のWASM命令へ進む
```

## 5. インターフェース定義

### 5.1 公開API
外部から利用可能なオブジェクト指向APIを定義する。

#### 初期化（initialize）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 実行コンテキスト、固定容量スタック、および関数メタデータの初期状態を構築する。 |
| シグネチャ | `initialize(config: const参照) -> 結果型` |
| 引数 | `config`: インタープリタ構成 (`interpreter_config`) への読取専用参照 |
| 戻り値 | 結果型 (成功時は空、失敗時はエラー情報) |
| 事前条件 | 設定値がシステム制限（メモリサイズ等）に適合していること。 |
| 事後条件 | 初期化に成功し、WASM命令の実行を開始できる状態になる。 |
| 不変条件 | 初期化後に設定値を変更できないこと。 |
| エラー時の挙動 | メモリ確保失敗時は初期化を中断し、エラー値を返す。 |
| 補足 | デバッガは実行境界から停止・ステップを制御する。 |

#### 実行ステップ (`run_step`)

<!-- traceability: {META_RecoveryStrategy} {COOS_Deterministic} {JIT_BackedgeYield} {StaticControlAnnotation} -->
通常構成の `run_step` は初回の入口または中断時の継続を起動し、CPS が終了したときに実行結果を返す。各命令のハンドラが次の処理へ直接継続する。

通常構成では命令取得ごとの関数終端検査と命令完了ごとの基本ブロック終端検査を行わない。Loader が確定した命令列を変更せず、各ハンドラは復号済みの単位（RPN では融合列）をちょうど消費する。関数末尾の `end` は復帰するため、その次を取得しない。逐次実行の境界は §3.3 の `loop` と `end` で扱う。明示的な遷移は解決済み入口を使う。JIT からの途中復帰では指定ブロック内に PC があることを確認し、デバッガからの PC 変更では現在の関数内で命令境界と注釈位置を解決する。

関数入口、分岐、逐次到達、関数復帰、未連結トレースからの到達には共通の基本ブロック進入処理を使う。遷移元が確定したブロックの先頭で JIT 参照を一度判定する。ブロック途中からの再開や JIT 内の直接チェインではこの判定を行わない。

| 場面 | 通常構成での処理 |
| :--- | :--- |
| 基本ブロック内の `end` | 現在のブロックを保ち、次命令へ継続する。 |
| 別の基本ブロックへ進む `end`、通常の分岐、定義済み関数への呼出し | 遷移先の状態を確定する。共通の進入処理へ進む。呼出し専用の終了種別は設けない。 |
| `end`、`return`、関数ラベルへの分岐による復帰 | 結果を保持し、呼出し元の関数と復帰ブロックを復元して次命令へ進む。最上位の復帰は実行完了とする。 |
| JIT トレースへの進入 | JIT ハンドラへ末尾継続する。進入自体は CPS 終了理由に含めない。 |
| LOOP 後方辺のしきい値到達 | 遷移先を確定し、JIT 進入の判定を再開時まで保留する。CPS を終了し、協調 yield を返す。 |
| 明示的な yield、ホスト境界、trap、実行完了 | CPS を終了し、各理由に従って処理する。ホスト呼出しだけでタスクを切り替えない。 |

デバッグ構成では、ブロック境界と一命令ごとに CPS を終了して停止条件を検査する。単一ステップによる停止は協調 yield に数えない。Debugger の型引数で専用の表を選び、通常構成の全命令に `kStopAtBlockBoundaryFlag` を読む分岐を置かない。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 実行結果を呼出し元へ返すまで、複数の基本ブロックや JIT トレースにまたがって実行コンテキストを更新する。 |
| シグネチャ | `run_step(ctx: 可変参照) -> 結果型` |
| 引数 | `ctx`: 実行コンテキスト (`execution_context`) への可変参照 |
| 戻り値 | 正常完了時は SUCCESS、協調中断時は yield 状態、トラップ発生時はリカバリー戦略カテゴリ `recovery-strategy-category` を返す。 |
| 補足 | 必要に応じて内部的に JIT コードへのジャンプを行い、JIT/Interpreter を透過的に切り替える。 |

#### 割り込みイベント同期 (`sync_interrupts`)
<!-- traceability: {META_RecoveryStrategy} -->

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | COOS協調境界で受け取った汎用 `interrupt-event` を、実行コンテキストの保留イベント領域へ反映する。 |
| シグネチャ | `sync_interrupts(ctx: 可変参照, event: interrupt-event) -> void` |
| 引数 | `ctx`: 実行コンテキスト (`execution_context`) への可変参照<br>`event`: `vector_id`、`source_id`、`cause_code`、`payload0`、`payload1` の固定5ワード |
| 戻り値 | void (なし) |
| 期待する結果 | `ctx` 内の保留イベントが更新され、vSoCのCOOS協調境界で反映される。 |
| 事前条件 | `ctx` が有効な `execution_context` を指していること。 |
| 事後条件 | フラグがアトミックに書き込まれる。 |
| 不変条件 | 実行中の命令ハンドラから安全に参照可能であること。 |
| エラー時の挙動 | 未登録イベントやFIFO満杯はCOOS側でドロップされる。vSoCから渡された不正なイベントは `recovery-strategy: ignore` とし、ゲスト実行コンテキストの破壊を防ぐ。 |
| 補足 | vSoCのCOOS協調境界における配送を補助するだけで、ゲスト関数の階層ディスパッチやWASIポーリングは担当しない。 |

#### 継続渡しハンドラの実行境界
<!-- traceability: {ContextPointerRegister} -->

- **スタックレス実行（`{InterpreterContextStackless}`）**: <!-- definition: {InterpreterContextStackless} --> C++ CPS ハンドラは `ctx, ip, sp, rel` の 4 引数で末尾継続するため、WASM 命令ごとに C++ コールスタックを消費しない。
- **制御境界と `call` / `call_indirect`**:
  - 遷移先確定後の継続判定は「実行ステップ」に従う。`kCallBoundary` は使わない。
  - 同一コンテキスト内の定義済みゲスト関数の `call` / `call_indirect` は CallFrame と遷移先メタデータを設定してそのまま呼出し先の入口から継続し、復帰時は保存した 2 番号から呼出し元の次命令を再開する。
  - 対象命令: 制御・スタック（`block`, `loop`, `if`, `br`, `br_if`, `drop`, `select`, `return`）、ローカル変数（`local.get/set/tee`）、数値演算（`i32`/`i64`/`f32`/`f64`）。

`call_indirect`は実行時に選択した関数だけを期待シグネチャと照合する。
引数型列と結果型列が一致すれば、型定義の索引が異なっても適合する。
同じ型索引なら構造比較を省く。
未選択の別型要素は許可し、選択先の型不一致は本体を呼ばずtrapとする。
リンク時は関数索引の有効性を契約として確定し、テーブルを不変にする。
全命令列や各呼出しに対する全テーブル要素の型走査は行わない。
既存のLoader所有シグネチャと不変テーブルを借用し、新しい型表やRAM上の複製を加えない。
定義済み関数はC++命令意味論、importは既存のhost呼出し境界で一度だけ型を照合する。
引数とテーブル索引をWASMの順序で評価した後に、範囲・初期化・型を検査する。選択先を拒否した場合は索引を含むオペランド、ローカル、メモリ、命令位置、注釈位置を保つ。

同一モジュールの `call` と `call_indirect` で呼出し元が容量不足を検出した場合は、呼出し命令の先頭を障害 PC とする。入口を受理したときだけ引数と索引を消費して復帰先を確定する。別モジュールの入口で検出した障害は、その入口で確定した発生位置を保持する。

```mermaid
flowchart TD
    A[引数を順に評価する] --> B[テーブル索引を評価する]
    B --> C{索引が範囲内か}
    C -->|いいえ| T[trapで終了する]
    C -->|はい| D{選択要素が初期化済みか}
    D -->|いいえ| T
    D -->|はい| E{選択先の型が適合するか}
    E -->|いいえ| T
    E -->|はい| F[選択した関数を呼ぶ]
```

import/host呼出し、グローバル、リニアメモリの各命令で外部状態を扱う場合は、共有状態を同期してInterpreter/Runtime境界へ委譲する。制御移動を終える命令の遷移先はRuntime APIが確定する。基本ブロック進入処理はその状態を使用し、到達PCを比較して次のBasicBlockを選び直さない。オペランドスタックの容量検査は §2 に従う。

### 5.2 URI/IPCインターフェース
<!-- traceability: {META_RecoveryStrategy} -->
本コンポーネントは上位層の Runtime が要求する `ExecutionStrategy` コンセプトを満たす実行コアであり、直接のIPCインターフェースは持たない。

### 5.3 関連コンポーネントとの連携
<!-- traceability: {META_RecoveryStrategy} {ExplicitResourceInjection} {ConceptHarnessDI} {GOTCHA-INTP-20} {DirectHostCallBinding} -->
| 契約・依存方向 | 連携内容 | 要求コンセプト／共有契約 |
| :--- | :--- | :--- |
| **上位層からの適合** (`runtime_vsoc` / `runtime_plugin_architecture`) | `RuntimeComposer` から静的結線され、`call`・`step`・`resume` による協調境界実行を提供する | `ExecutionStrategy` コンセプト、[`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md) |
| **任意実行プラグイン** (`ExecutionPlugin` ポート) | ブロック進入・トレース開始・命令前デバッグフック・トラップ通知を要求する（JIT／Debugger 具象型へ非依存） | [`runtime_plugin_architecture.md`](docs/components/tier2_runtime/runtime_plugin_architecture.md)、[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| **意味上の観測イベント** (`RuntimeEventSink` ポート) | 関数・ホスト呼出・トラップ等の意味境界イベントを送信する | `RuntimeEventSink` コンセプト、[`runtime_observability.md`](docs/components/tier2_runtime/runtime_observability.md) |
| **不変モジュール索引・注釈** (`loader`, `annotations`, `rpn`) | ロード済み `ModuleView`（関数・基本ブロック・命令列・注釈・RPN）を読み取り専用で参照する | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md#モジュールビューmodule_view)、[`interpreter_annotations.md`](docs/components/tier2_runtime/interpreter_annotations.md)、[`rpn_expression.md`](docs/components/tier2_runtime/rpn_expression.md) |
| **メモリ・vMMIO ポート** (`VmmioAccessPort`) | `load` / `store` / `memory.grow` の境界と権限・所有権検証をポート経由で呼び出す | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) |
| **HostCall ポート** (`HostCallPort`) | WASI / システムコール import のディスパッチをポート経由で委譲する | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) |
| **同期一括コピーポート** (`LinearMemoryCopyPort`) | 選択 `0xFC` (`memory.copy`) の端点検証後コピー／同期 vDMA 転送を実行する | `LinearMemoryCopyPort` コンセプト |

## 6. 制約達成の方策

### 6.1 性能制約と方策

- **目標**: WAMRインタープリタを上回る実行速度を達成する。
- **方策**: 直接末尾呼び出しによる分岐削減と、ホットスポット検出による JIT 移行を組み合わせる。

### 6.2 メモリ制約と方策
<!-- traceability: {UntypedWordStack} -->
- **目標**: 構成で定めるメモリ上限内で動作する。ARMv8-Mの物理容量適合性はTBDとする。
- **方策**: `execution_context` と関数呼出し記述子を最小化し、スタック領域を固定サイズ化する。

### 6.3 安全性制約と方策
<!-- traceability: {META_FaultIsolation} {MemoryBoundaryCheck} {NonThrowingTrapContract} -->
- **目標**: ゲストの暴走を確実に隔離する。
- **方策**: スタックは関数入口で残容量を検査し、リニアメモリはアクセス時に有効範囲を検査する。不正な引数、未初期化状態、無効なフレーム、範囲外の内部状態、ホストAPI引数、設定、所有権、実装環境の前提の違反は、回復せず `assert` で停止する（{AssertTrapSeparation}）。`assert` で停止した契約違反は、WASM の trap として報告しない。 <!-- definition: {AssertTrapSeparation} --> COOS協調境界での `interrupt-event` 保留処理により安全な割り込み処理を行う。

## 7. 形式検証・テスト仕様との対応

### 7.1 形式検証 (Formal Verification)
<!-- traceability: {InterpreterContextStackless} {PositionIndependentCode} {RPN_ExpressionEvaluation} -->
本コンポーネントの小ステップ操作的意味論との等価性、RPN 式評価の意味保存、分離記憶不変条件、および `call_indirect` 健全性は [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) を正本とし、本番 C23/C++23 コードの実装に先立ち `experiments/lean4/` で証明する。境界値と実行状態遷移の具体値は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および概念モデルで検証する。主な検証対象は次のとおりである。

#### 7.1.1 スタック領域・命令幅・関数復帰の不変条件

`StackOp.drop_height` と `StackOp.select_height` は `StackScan.words` を使い、型付きの末尾列 `[t]` または `[t, t, i32]` から必要語数と実行後の高さを導く。`StackOp.select_result` は、両候補が型 t の語幅を持つとき、選択結果のビット列と下位の生存語列が保たれることを示す。型列を復号する処理の正しさはこの証明の前提である（FORMAL-INTP-25）。

`GlobalSlot.count_fits` は import と定義の合計件数がヘッダに収まることを示す。`resolved` は構成上限と参照解決の成功から注釈番号と元の番号の一致、範囲内の参照、書込み時の可変性を導く。`initial_value` は値配列の初期化が同じ番号を保つことを示す。`set_height` は型付き入力について `StackOp.drop_height` を再利用する（FORMAL-INTP-26）。

`Tier2.packOffsetsAux_extent` は各ローカルが 1 語以上を占め、その末尾がフレームに収まることを示す。`Tier2.packed_local_fits` は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.9 と Loader が検査した引数数・宣言ローカル数の上限から、各ローカルの開始位置が構成上の最大語数未満であることを導く。2 語値の後半も範囲内にある。`Tier2.frame_local_record` はその配置と 1〜5 B の番号の符号長から、構成で選んだ非融合の注釈が元命令幅・値幅フラグ・語位置を保存し、積和タグの範囲外にあることを示す。`Tier2.SlotRecord.minimal` は 2 B と 3 B のうち必要件数を表せる短い方を選ぶことを示し、`roundtrip` は両形式での復元を示す。TEST-CFG-18 と TEST-LOAD-65 で前提を照合する。

`Tier2.StaticDispatch.slot_prefix` と `call_prefix` は選択済みの読出しを符号化に接続する。後続の注釈列が任意でも、通常のローカル・グローバル参照で番号・元命令幅・値幅フラグと次の `rel` が復元され、呼出しでは関数番号または型番号が復元される。表への登録と実行経路は TEST-INTP-115 で照合する。

オペランド値領域とローカル値領域は互いに非別名とし、関数呼出し記述子とローカル値も分離して保持する。`u8` 命令幅上限の超過拒否と固定幅命令の前進契約を守る。具体的な 255 byte 幅、little-endian 導出値、u16 block index、`br_table` label count の境界、および `{ExecutionContext_Layout}` は Loader・Interpreter の実行テストで検査する。

[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `GuestCall.entry_peak_iff` は、呼出し深さとローカル容量が足りるとき、引数を除いた基点での入口検査と、到達可能な全命令境界で語数が残容量に収まる条件との同値性を示す。復号済みの制御フローと型列を前提とし、Loader の算出値と拒否時の副作用は `TEST-LOAD-33` と `TEST-INTP-80` で照合する。

`GuestCall.result_words` は生存値・不要な中間値・結果語の順に並ぶスタックについて、復元後の語列と移動語数を示す。`GuestCall.compact_return` は復元した語列が呼出し元の論理スタックと一致することを示す。実際の復帰経路と移動の有無は `TEST-INTP-102` で照合する。

#### 7.1.2 Loader 注釈による静的制御遷移不変条件
<!-- traceability: {StaticIfFalseEdge} -->
[Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean)・[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean) の `Branch.depth_edge` はラベル列の深さと選択したレコードを対応付ける。`restore_base` は Loader が入口高さを生存語数と保持語数の和として解決したという前提（`resolvedHeight`）から、復元基点がラベルの基点に一致することを示す。`taken` は `GuestCall.result_words` を使い、選択した基点より下の語と結果列を語順どおりに残す。`true_branch` と `false_fallthrough` は条件消費後の両経路を扱う。`table_shared_width` は全枝の保持語数が共通で 8 ビットに収まるとき、任意の索引で選んだ番号とヘッダの保持語数から元の分岐情報が復元できることを示す。`table_selection` と `table_jump` はこの復元を符号なし索引による選択からラベルの解決とスタック復元までつなぐ。`block_entry` はブロック入口の PC と注釈位置、`function_return` と `table_default_return` は呼出し元への結果引渡しを示す。

`Branch.if_cursor` は、検証済みブロック型の終端まで走査する JIT と基本ブロック終端を使う走査の位置が一致し、偽側番号を 2 B から復元できることを示す。`Branch.if_true_successor` は真側の PC と注釈位置が命令と注釈の直後に一致することを示す。`Branch.if_false_target` は解決済みの偽側で `else` の有無に応じた入口への遷移を示す。どちらも条件以外の語を保存する。TEST-INTP-24・TEST-INTP-25 で実際の符号化と照合する。

証明の入力はラベルごとの入口高さ・保持語数・遷移先と解決済みのブロック表である。WASM バイト列の解析や実装のコピー操作は直接証明していない。[interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) の TEST-INTP-20、TEST-INTP-21、TEST-INTP-22、TEST-INTP-23、TEST-INTP-26、TEST-INTP-96、TEST-INTP-105 で実際の注釈、分岐直後の状態、再開結果を照合する。

`Branch.else_successor` は、Loader が対応する `end` 直後の空でないブロックを通常継続先に設定したとき、`else` の実行とそのブロックへの直接遷移で PC・注釈位置・オペランド列が一致し、直後の境界検査で再進入しないことを示す。TEST-INTP-107 で入れ子の対応と JIT の出口を照合する。

`Branch.endStep` は逐次進入の判定 `sequentialEntry` を使う。`end_inside` は基本ブロック内で PC だけが進むこと、`end_boundary` は正しく解決された通常継続先への直接遷移と逐次実行の一致、`end_function` は関数復帰処理への引渡しを示す。TEST-INTP-106 で空の注釈プール、連続する `end` と JIT の出口を照合する。

`Branch.loop_entry_once` は、逐次実行後のPCと注釈位置が空でないループ先頭ブロックの入口に一致するとき、オペランド列を保って参照を更新し、更新済みの状態ではディスパッチが重複しないことを示す。停止時の状態とJITの観測・実行回数は `TEST-INTP-97` で、共通処理での注釈消費と後方辺での復元は `TEST-INTP-104` で照合する。

`Branch.fetch_before_end`、`fetch_after_unit`、`fetch_final_end` は、復号済みの幅列と末尾 1 バイトの `end` を前提に、任意の接頭列の消費後も取得位置が関数終端未満で、全幅の消費後には末尾の `end` を指すことを示す。`interior_no_dispatch` はブロック内部で進入処理を省けることを示す。バイナリの受理条件は TEST-LOAD-64、終端参照回数とデバッガの PC 検査は TEST-INTP-108 で照合する。

#### 7.1.3 実行境界と割り込み分離
<!-- traceability: {OperandSpSyncBoundary} {Interpreter_LazyJITSwitch} -->
[Continuation.lean](experiments/lean4/Fireball/Tier2/Interpreter/Continuation.lean) の `Continuation.run` は同じ実行コンテキスト内の有限の遷移列を扱う。`pass_live` は通常継続で更新後の PC、オペランド列、注釈位置、ブロック番号が次の遷移に渡ることを示す。`stop_once` は停止時に位置と理由を一度だけ公開すること、`stop_suffix` は必ず停止する命令の後に任意の遷移列を追加しても結果と観測列が変わらないことを示す。各命令が選ぶ遷移先と停止理由は証明への入力である。

[Continuation.lean](experiments/lean4/Fireball/Tier2/Interpreter/Continuation.lean) の `Continuation.deferred_sync` は、遷移先をハンドラ引数から決める有限の実行列で、必要な境界だけで同期しても毎回同期した場合と観測列・最終状態が一致することを示す。`local_continuation` は通常継続と観測の同期条件を示す。`interior_exit` と `resident_entry` は、未実行の終端命令とブロック途中では入口を再判定せず、未連結の常駐先の先頭では一度進入することを示す。未連結の後続への進入は `TEST-INTP-101` で照合する。

JIT 実行中の割り込み処理開始禁止および後方分岐しきい値からの COOS 協調境界復帰を保証する。OSR フォールバック、即時トラップと後続命令抑止、論理引数の境界同期は [`interpreter_test_spec.md`](docs/qa/tier2_runtime/interpreter_test_spec.md) および JIT テストで検証する。ARMv8-M の境界同期と実機検証は TBD である。

Interpreter と JIT は、取得した後方辺の回数がしきい値に達したとき、回数をゼロに戻し、遷移先の `loop` の PC・注釈位置・ブロック参照を確定して停止する。中断中にコンパイルや追い出しが起こり得るため、再開時にその時点のキャッシュ参照を読み、[jit_abi.md](docs/components/tier2_runtime/jit_abi.md) の呼出し契約に従って一度だけディスパッチする。同じ後方辺は再計数しない。

構成済みのしきい値を T、後方辺回数を C とする。初期値は 0 であり、各遷移の前後で `0 ≤ C < T` を保つ。後方辺を取ると `C + 1 ≤ T ≤ 2³² − 1` なので、リセット前の加算も 32 ビットに収まる。[Yield.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Yield.lean) の `backedge_initial`、`backedge_step_valid`、`backedge_increment` が共通の `stepBackedge` について初期条件、保存、加算の上限と yield の成立条件を示す。

[JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean) の `Backedge.resume_once` は、復元済みの遷移先を保持し、実行できない間は判定を保留し、最初に実行できる時点の参照と遷移先を一度だけ渡すことを示す。実際の停止位置、観測回数、常駐トレースの実行は `TEST-INTP-99` で照合する。

#### 7.1.4 間接呼出しと拒否時の状態保存

未選択の別型要素がある場合も適合する選択先を呼び出し、型不一致・未初期化・範囲外の選択先は本体を実行せず trap とする。本体への遷移前に引数・索引の評価と選択先の型照合を完了する。型構造と索引の照合は [Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean)、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts)、[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) で検証する。

[Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean)・[Call.lean](experiments/lean4/Fireball/Tier2/Interpreter/Call.lean)・[AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `indirect_reject_preserves_state` は選択先を拒否した際の実行状態の保存を、`GuestCall.refused_call_site` は同一モジュールの入口拒否時の障害位置を示す。`bulk_oob_preserves_state` はリニアメモリの `memory.copy` と `memory.fill` が範囲外なら障害情報だけが変化することを示す。注釈位置とデバッガからの読出しは `TEST-INTP-95` で照合する。

## 8. 設計判断と参考実装

### 8.1 設計判断 (ADR)

#### ADR-INTERP-01: LOOP後方分岐回数による協調yield


- **ステータス**: 承認 (Approved)
- **コンテキスト**:
  COOS の協調境界を決める。Interpreter 自身はコルーチンにせず、命令ハンドラと JIT が共通の後方辺回数を使う。
- **決定事項**:
  取得されたLOOP後方分岐では、実行した経路が共通contextの回数を更新する。JIT生成コードと後方分岐chainにも同じ計数とyield条件を適用する。Interpreter は設定したしきい値まで常駐JIT traceまたはC++ handlerを継続実行し、到達時にyield statusを返す。上位 Runtime はしきい値を保持せず、返されたstatusをSystemへ渡す。Systemは協調境界で`co_yield`を発行する。各handler後に上位 Runtime 境界へ戻ってcacheを再判定してはならない。

#### ADR-INTERP-02: 再スケジュール世代の観測境界

- **ステータス**: 承認 (Approved)
- **決定事項**:
  インタープリタとJIT handlerはCOOSの再スケジュール世代を命令ごとに参照しない。Systemは`run_step`がyield statusを返した後の協調境界で現在世代とタスクの最終観測世代を比較し、未観測なら記録して`co_yield`を発行する。
- **責務境界**:
  InterpreterはWASM命令、LOOP後方分岐しきい値、および CPS 継続を所有する。`run_step`はしきい値到達時に上位 Runtime へstatusを返す。上位 Runtime はしきい値を決めず、世代の管理、READYキューの一巡判定、および割り込みイベントの配送はCOOSとSystemの責務とする。
- **保証範囲**:
  この方式は取得後方辺しきい値に応じた協調yieldを保証する。LOOP後方辺へ到達しない命令列の強制プリエンプションや、割り込みからの実時間応答上限は保証しない。
- **根拠とトレードオフ**:
  1. **ディスパッチ性能の維持**: C++ handlerが呼ぶRuntime APIはopcode固有の状態更新だけを行い、上位 Runtime への復帰・イベント走査を挟まない。
  2. **レジスタ・スタック整合性の保証**: C++ handlerとJIT traceの境界で共有実行コンテキストと2本の独立値領域を同期する。
  3. **有界な協調間隔**: 取得後方分岐回数のしきい値で`run_step`が上位 Runtime へ戻る。これは時間ベースのプリエンプションや実時間応答上限を保証しない。
  4. **責務の分離**: Runtime APIは命令意味論と取得済み後方辺回数を担当し、CPS ハンドラは実行継続を、`run_step` は入口と結果の受渡しを担当する。JIT cacheはTier 3 JIT拡張、COOS schedulingはRuntimeとSystemが担う。
- **影響範囲**:
  - `interpreter.md`, `runtime_vsoc.md`, `os_coos.md`, `jit_abi.md`, `runtime_plugin_architecture.md` (`ExecutionPlugin` 適合先)

#### ADR-INTERP-03: 制御状態の実行時配列を持たない静的branch edge

- **ステータス**: 承認 (Approved)
- ネストに比例する実行時 RAM と分岐ごとのラベル探索を省くため、対応関係は Loader が一度だけ解決する。実行側は §3.3 の静的制御遷移メタデータを共有する。
- **影響範囲**:
  - `interpreter.md`, `runtime_loader.md`, `jit_abi.md`, `interpreter_annotations.md` (`ExecutionPlugin` 適合先)

#### ADR-INTERP-04: オペランドスタックを ローカル値領域 から分離

- **ステータス**: 承認 (Approved)
- **コンテキスト**:
  関数呼出し記述子とローカル変数、オペランドスタックが同居している場合、関数復帰時に呼び出し先の記述子を飛び越えて戻り値をコピーする必要があった。
- **決定事項**:
  オペランドスタックを独立した固定容量バッファ（`オペランドスタック`）へ分離する。コールチェーン全体を1本の連続スタックとして貫く。
- **根拠とトレードオフ**:
  1. **戻り値の移動を必要な場合に限る**: 通常の関数末尾では結果がすでに復元先にある。明示的な `return` などで中間値が残る場合は §3.3 の復元規則を適用する。
  2. **コールフレーム構造の縮小**: 復帰時に 2 つの配列のアドレス計算を行い、記述子を 1 語に収める。関数と復帰ブロックを独立に引けるため、片方の読出し結果を待って他方の位置を求める必要がない。
  3. **独立した境界検査**: 2本の値スタックが独立してオーバーフローを検知する。
  4. **メモリ予算のトレードオフ**: バッファが分かれるため個別の容量設計を要するが、安全性を優先する。
- **影響範囲**:
  - `interpreter.md`

### 8.2 Loader-resolved branch edge

分岐規則は §3.3、検証範囲は §7.1.2、レコード配置は [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) に従う。JIT は同じ注釈を参照し、WASM PC とブロック番号の一致を検査する。制御構造の深さは [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) のロード時検査で扱う。
