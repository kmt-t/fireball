# WASMインタープリタ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`interpreter.md`](docs/components/tier2_runtime/interpreter.md), [`wasm_instruction_set.md`](docs/specs/wasm_instruction_set.md)
`{ThreadedInterpreter}` は、`ctx`, `ip*`, `sp*`の3論理引数による継続渡しハンドラ方式を示す。本書では、独立した3本の値領域と関数呼出し記述子領域も検証する。共有オペランドスタックをWASM値の格納先とする。ラベルアリティに基づくスタックプルーニング、i32/i64演算、境界チェック付きメモリアクセス、およびLOOP後方分岐回数による協調yield境界も対象とする。

## 2. テストケース一覧
<!-- traceability: {InterpreterContextStackless} -->

### 継続渡しディスパッチ方式そのもの ({ThreadedInterpreter})
<!-- traceability: {ThreadedInterpreter} {CPS_3Args} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-01 | 継続時の状態引渡しと最初の停止 | 共有するグローバル値を 42、0、99 に初期化する | 42 を第 2 スロットへ転記し、`unreachable`、99 の転記、次の `unreachable` を置く。RPN 有無で単一ステップと連続実行を比較する | 最初の障害 PC と `UNREACHABLE` が結果とコンテキストで一致し、第 2 スロットには 42 が残る。各命令の位置は §3 で照合する | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、FORMAL-INTP-15 |
| TEST-INTP-02 | ネイティブの継続渡し | 製品 C++ ビルド | 対象 7 命令の生成コードに形式の再選択や読出し関数への間接呼出しがないことを確認する。固定長表の全ハンドラ型、生成コードと短い列・長い列のスタック最大使用量を照合する。Runtime API の両戻り値で後続呼出しを追う | `true` なら更新済みの 4 引数を末尾呼出しで渡し、命令数に応じてネイティブスタックが増えない。`false` なら後続を呼ばず、記録済みの理由を実行境界が読む | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.3、§4.1 |
| TEST-INTP-03 | Interpreter handlerとJIT traceの関数型 | JITトレース生成 | handlerとtrace entryの型・引数、および境界の状態参照を比較 | Interpreter handlerは`ctx, ip*, sp*, rel*`の順で4引数と`void`戻り値を使う。JIT trace entryは同じ4引数で`bool`を返す。`true`なら未接続chain targetに到達した終端dispatcherが選択した出口を一時的に`execution_context.rel`へ渡す。JIT ハンドラはstackを復元し、`head` なら BasicBlock、`opcode` なら出口から PC と Interpreter `rel` を得る。`false`ならmetadataを読まずtrap、またはCPS終端を処理する。物理ABI配置は対象ABI定義で確定し、ARMv8-MはTBD | `{ContextPointerRegister}` `{CPS_3Args}` `{PositionIndependentCode}` |
| TEST-INTP-04 | トレースからの CPS 継続 | 未連結トレースの出口をブロック先頭、ブロック途中、未実行の終端命令に設定する | 復帰後のハンドラと CPS 終了回数を検査する。TS では [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) で未実行の `call` の PC と注釈位置を RPN 有効の逐次実行と比較する | 先頭なら共通の進入処理を一度実行する。途中と未実行命令なら入口を再判定せず該当命令へ進む。進入や正常復帰だけでは CPS を終了せず、トレースの呼出しフレームを次の継続へ持ち越さない | `{JIT_LazyChaining}` `{JIT_RuntimeAPI}` |
| TEST-INTP-05 | Runtime APIとCPSハンドラの責務分離 | 主opcodeと`0xFC`副opcodeの実装がある | 各C++ハンドラと対応するRuntime APIを確認し、通常継続・trap・Runtime API境界を実行する | 命令意味論と状態更新はRuntime APIにある。通常時は更新済み4引数で次handlerへ継続する。trapはその場でCPS列を中断し、Runtime API所有の処理は明示的なRuntime API境界でRuntimeへ渡す。汎用fallback経路は持たない | `{ThreadedInterpreter}`, `interpreter.md`「継続渡しハンドラの実行境界」 |

### 命令実行とロード済みモジュール
<!-- traceability: {DirectBytecodeExecution} {StaticControlAnnotation} -->
<!-- traceability: {DirectBytecodeExecution} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-06 | 命令別ハンドラの継続と停止 | ロード済みの直線命令列 | yield または Runtime 引渡しでの保存状態を確認する。別の列では対応する全 `0xFC` 命令の後に `unreachable` を実行する | 通常境界では PC とスタック位置を保存する。`unreachable` はその命令の PC で `UNREACHABLE` を報告する。内部数値ハンドラに直接渡した未対応番号は assert で停止する。入力の拒否は TEST-LOAD-59 で扱う | `{ThreadedInterpreter}`、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-INTP-09 | BasicBlock単位の導出値注釈プール走査 | 複数ブロックに可変長LEB128即値と固定幅float定数を含むWASMモジュールをロード済み | 各BasicBlockの開始byte offsetと注釈bytesを確認し、NativeInterpreterで各ブロックへの制御移動を実行する | Loaderが復号値を保持せず、local frame offset・分岐先block index・呼出し先index・定数などの実行用導出値を格納する。プレーンの可変幅命令は注釈形式に応じて幅を復元し、固定幅命令はopcodeから進める。固定幅 float は両構成で ROM から読み、RPN では式内差分を使う。制御移動を終える命令が遷移先の`ip`、ブロック参照、`rel`を確定し、次の継続に渡す。PC/即値offset表を使わない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、`TEST-LOAD-58` |
| TEST-INTP-27 | ジャンプ・分岐・関数入口境界 | `br`、`br_if`、`br_table`、`call`、`call_indirect`を含むWASM | 境界命令を実行し、RPNの有無を切り替えて定義関数の呼出しと復帰時のBasicBlock・PC・注釈位置を確認する | 既定構成では番号の LEB128 を 5 バイトに延長しても呼出し注釈は関数番号または型番号の 1 バイトだけである。共通走査で得た PC と注釈位置は復帰先の入口に一致する。呼出し元の `next_block_index` は注釈位置が 1 バイト先のブロックを指し、CallFrame の復帰先番号と一致する。呼出し先の注釈プールは位置 0 から始まる。CallFrameは`rel`を保持せず、復帰時の`current_block`は保存した`return_block_index`で引いたブロックと同一で、PCと注釈位置は呼出し命令とその注釈の直後に一致する。ゲスト分岐・関数呼出しからRuntimeEngineへ復帰しない | FORMAL-INTP-18、InterpreterContextStackless、[interpreter.md](docs/components/tier2_runtime/interpreter.md)、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-28 | AO-Bench全命令差分 | wasmtimeとTier 2/Tier 3を利用可能 | AO-Benchカーネルを実行 | Float32 sanity、全AO出力、Tier 2/Tier 3の528バイト出力が完全一致する | `{META_RecoveryStrategy}` |

### 2本の独立値領域と関数呼出し記述子 ({ContextPointerRegister})
<!-- traceability: {ContextPointerRegister} {CallFrame_Layout} {SharedOperandStack} {UntypedWordLocalRegion} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-10 | オペランド領域オーバーフロートラップ | `stack_capacity`を超えるpush | 同一モジュール、別モジュール、再エクスポート経由の各呼出しで、オペランド・ローカル・呼出し深さの容量ちょうどと各1不足を比べる。nativeの4型constを空き0/1/2 word境界で実行する | オペランド容量不足はスタックオーバーフロー相当、ネイティブ実装は`OPERAND_STACK_CAPACITY`を返す。関数入口の拒否時は本体を実行せず、引数を含むstackサイズと既存wordを保持する。同一モジュールでは呼出し命令、別モジュールでは拒否を検出した入口のPCが障害情報に残る。十分な容量のconstは宣言されたword幅だけを書き込み、隣接wordを保持する | `GuestCall.refused_call_preserves_stack`、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-11 | オペランド領域アンダーフロートラップ | 空のオペランド領域でpop | pop操作 | `WASMTrap("STACK_UNDERFLOW")`相当 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) の TEST-DBG-35 |
| TEST-INTP-12 | 再帰呼び出し（call）とローカル値領域 | `fact(n)`のような再帰関数 | `callExport`で呼び出す | 各呼び出しごとに新しいローカル値領域の区画が割り当てられ、ローカル変数が互いに独立する | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts)、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-13 | 戻り値の受け渡し | 関数が1個の結果を返す | `return`実行後の呼び出し元スタック | 呼び出し元のスタックに正しく結果が積まれる | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts)、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-14 | オペランド領域とローカル値領域の容量独立性 | オペランド領域の残容量が1、ローカル値領域に空きがある | 既存のオペランド値を保持したまま引数付き関数を呼び出す | ローカル値領域へ引数を積め、関数結果と呼び出し元オペランド領域の値が正しく保持される | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts)、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-15 | 3本の値領域・関数呼出し記述子分離・関数復帰結果の検証 | 独立スタック構成 | 実行境界でスタック分離と関数復帰後の値保持を検査する | 値領域独立性、関数呼出し記述子とローカル値の分離、関数結果保持が成立する | `interpreter.md`、`experiments/lean4/` |
| TEST-INTP-19 | 静的制御遷移 | `block`・`loop`・`if` を含む関数 | ループへの後方辺、外側のブロックへの脱出、条件分岐の到達先を照合する | 各入口で PC・注釈位置・生存語列が一致する | TEST-INTP-23、TEST-INTP-24、TEST-INTP-25、TEST-INTP-26 |
| TEST-INTP-16 | ネストした呼出し先の戻り値と関数呼出し記述子の復帰 | 呼出し元が呼出し先を呼び、呼出し先がi32/i64/f32/f64を返す | 呼出し先の`return`処理を実行 | 戻り値は共有オペランド領域へ残り、呼出し先の関数呼出し記述子が取り除かれ、call helperが復帰sentinelを消費して呼出し元へ戻る。ホストABIの戻り値規約とWASM共有領域の戻り値規約を混同しない（ARMv8-M物理ABIはTBD） | `interpreter.md` 関数復帰の番兵 |
| TEST-INTP-17 | トップレベル復帰のRETURN sentinel | 最外周WASM関数がreturnする | return handlerとRuntimeEngineを実行 | sentinelはInterpreterのreturn handlerだけが生成し、RuntimeEngineが実行完了を判定する。JITはsentinelを生成しない | `interpreter.md` 関数復帰の番兵 |
| TEST-INTP-18 | 関数呼出し記述子とローカル値領域の分離 | 引数付きの関数を呼び出す | 呼出し先の入口と復帰後の両方でコンテキストとスタックを調べる | ローカル値領域には値だけが入り、`current_local_base` が実行中のフレーム先頭を指す。復帰時に呼出し元の記述子を取り除き、呼出し先のローカル基点まで `local_stack_pointer` を戻す | `execution_context.test.ts` |
| TEST-INTP-82 | 静的分岐edgeによるstack復元 | 入れ子の`block`/`loop`と条件分岐を含むWASM | 複数の`end`を越える静的後続PCへ分岐する | Loaderが記録したtarget block index、stack base、結果word数から分岐先とstackを直接復元し、実行時制御フレームを使わない | `interpreter.md` 分岐処理 |
| TEST-INTP-78 | 間接呼出しの選択先型と副作用 | 型の混在、重複型定義、未初期化、範囲外を含む不変テーブル | 参照実装とネイティブ実装で間接呼出しを実行する。引数・結果の型、個数、ワード幅を変える | 適合する選択先だけを呼び、未選択の別型は許可する。選択先の型不一致は間接呼出し型不一致のトラップとなり、本体の Global 更新と host callback を実行しない。未初期化・範囲外の要素やローカル領域不足と区別する | `interpreter.md` 関数呼出し境界、[Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean)、[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts)、[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-INTP-84 | 左から右の評価順 | 固定revisionの公式`left-to-right.wast` | 全95アサーションを参照実装とネイティブ実装で実行する | メモリに残る副作用と結果値が全ケースで期待値と一致し、skipは0件となる | `Wasm32Only` |
| TEST-INTP-85 | 通常の制御移動で CPS を継続する | JIT とデバッグを無効にし、LOOP 後方辺のしきい値を 1 にする | 前方への `br`、`br_if`、`br_table`、`if`、`else`、定義済み関数への `call` と `return` を実行する。続けて初めて LOOP 後方辺を取る | 後方辺を取るまでは CPS 終了と yield がともに 0 回。最初の後方辺で CPS を終了し、遷移先を保存して 1 回 yield する | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §5.1「実行ステップ」 |
| TEST-INTP-86 | デバッグ構成の一命令ごとのCPS | デバッグ構成のInterpreterで、ブロック内の連続する命令を含む関数 | `step_instruction`を繰り返す | デバッグ構成のCPSハンドラ表は、ブロック境界と一命令ごとにCPSを出す。各停止で命令が一つだけ進む | `interpreter.md`「実行ステップ」、`debugger.md`「命令ステップ実行」 |
| TEST-INTP-87 | 単一 step で呼出し先の先頭ブロックに止まる | JITを使わない構成。関数の先頭ブロックの最初の命令が `call` で、呼出し先は `i32.const 7` を積んで返す。試験の準備で、呼出し命令の pc に保留中のブロック先頭フラグと境界を設定する（QA の試験ドライバ。公開の経路ではない） | 単一 step（`RUN_STEP`）を 1 回実行する。その後、完了まで step を繰り返す | 1 回目の step は、呼出し先の先頭命令の位置で止まり、保留中のブロック先頭フラグが立つ。CPS の終了種別は kBlockBoundary。呼出し前のオペランドスタックは変わらない。完了まで繰り返すと、結果は 12（手計算: 7 + 5）と一致する | `interpreter.md`「実行ステップ」（文言 (1)）、`debugger.md`「命令ステップ実行」（TEST-DBG-10 と同じ期待: callee 先頭で止まる） |
| TEST-INTP-88 | trap コードは trap のときだけ残る | JITを使わない構成。(a) 整数のゼロ除算で trap する関数、(b) 7 を返す関数、(c) 呼出しを含み、保留中の先頭ブロックと境界を設定した単一 step | (a) 実行する。(b) 実行する。(c) trap コードを 99 にしてから単一 step を 1 回実行する。(a)、(b) は trap コードを 99 にしてから実行する | (a) 完了せず、trap コードは INTEGER_DIVIDE_BY_ZERO（15）になる。(b) 結果は [7] で、trap コードは 0 になる。(c) 境界で止まり、trap コードは 0 になる | `interpreter.md`「実行ステップ」、`TrapCode`（WASM の trap 定義） |
| TEST-INTP-89 | 別の基本ブロックへ進む `end` | 通常構成で JIT を無効にし、ブロック末尾の `end` の直後に別の基本ブロックを置く | `end` から次の命令まで連続実行し、次ハンドラの入口で状態を調べる | `ip`、`current_block`、`rel` が遷移先の先頭を指す。CPS は継続し、後方辺回数は変わらず、yield しない | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §5.1「実行ステップ」 |
| TEST-INTP-90 | 同一基本ブロック内の `end` | 通常構成で JIT を無効にし、同じ基本ブロックの中に `end` と後続命令を置く | `end` から次の命令まで連続実行する | `current_block` を保ち、`ip` と `rel` を次命令へ進める。CPS は継続し、yield しない | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §5.1「実行ステップ」 |
| TEST-INTP-91 | 関数末尾の `end` と最上位の完了 | 通常構成で JIT を無効にする。呼出し先は 7 を返し、呼出し元は 5 を加えて終了する | 両関数の末尾を `end` とし、復帰先と CPS 終了回数を観測する | 呼出し先の `end` で結果 7 と呼出し元の継続位置を復元し、CPS を継続する。最上位の `end` で初めて CPS を終了して 12 を返す。いずれも yield しない | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §5.1「実行ステップ」 |
| TEST-INTP-92 | fall-through の後の `br` は遷移元の stack 情報を使う | JITを使わない構成。fall-through で入った BasicBlock 内の `br` | `br` を実行する | stack は遷移元 BasicBlock の情報に従って巻き戻る | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) `{StaticBranchResultPreserve}` |
| TEST-INTP-93 | モジュール間の中断・再開と復帰 | 同一ランタイムで 0、1、2 段のモジュール境界と別の READY タスクを構成する | `SYS_YIELD` と `sched_yield` を各 2 回実行する。間接呼び出しで IPC 待ちを挟む。再エクスポートとステップ上限での中断も確認する | 各譲渡で別タスクが動き、元のタスクと共有スタックを保持して最深の呼び先から再開し、最終値 42 を返す。IPC は再送せず、再エクスポートは 0 を返す。子の命令にも同じ予算を適用する | [interpreter.md](docs/components/tier2_runtime/interpreter.md) |
| TEST-INTP-94 | モジュール間の引数のビット保存 | シグナリングNaNを含む `f32` と `f64` の混在引数 | 整数から再解釈して直接・間接呼び出しで渡し、呼び先で整数に再解釈する。再エクスポートの有無とRPNの有無を切り替える | 浮動小数点演算を挟まない限り、両方の整数が元のビット列と一致する | [interpreter.md](docs/components/tier2_runtime/interpreter.md)、`GuestCall.argument_words` |
| TEST-INTP-95 | 拒否した命令の状態保存 | 間接呼出しの範囲外・未初期化・型不一致・入口容量不足、コピー元または書込み先の範囲外 | 命令直前とトラップ直後に実行状態と RSP の `p0`・`p1`・`p3` を比較する | 原因と障害 PC が正しく、命令位置・注釈位置・基本ブロック・オペランド全語・ローカル・メモリが変わらない | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)、[interpreter.md](docs/components/tier2_runtime/interpreter.md) |
| TEST-INTP-98 | 正常復帰時のJIT観測 | RPNの有無、直接・間接・別モジュール・ホスト呼出し、明示yield、IPC待ち、trap、終了 | 復帰先で戻り値を保持しながらローカル値を更新する。中断中と復帰後のブロック参照値を比較し、コンパイル後に再実行する | 計数中は正常復帰ごとに一度だけ観測する。閾値到達時と常駐後はtraceを一度実行し、戻り値とローカル値の和は42になる。中断中・trap・終了では復帰先を観測・実行しない | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts)、`GuestCall.return_dispatch_once` |
| TEST-INTP-101 | 直接連結できない常駐トレースへの進入 | 連続する 2 ループを常駐させ、連結上限を 0 にする。RPN 有無の両方で命令計数を有効にする | 初回進入から 2 本目の後方辺 8 回で yield し、再開する | 中断までの進入は 2 回。2 本目の PC・注釈位置・スタック位置を保持し、累計値は 81。再開後の値は 91、進入は計 3 回、直接連結は 0 回 | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts)・[interpreter.md](docs/components/tier2_runtime/interpreter.md) §7.1.3 |
| TEST-INTP-80 | 定義済み関数の入口での容量検査 | 呼出し深さとローカル容量を確保する。最大個数の i64 引数、混在幅の値、呼出し元の生存値を用意する | 直接・間接呼出しで最大高と残容量が等しい場合と 1 語不足する場合を比較する。先行する global 更新や trap、到達不能区間も含める。通常の push と関数途中の JIT 進入に再検査がないことを確認する | `FB_CONF_MAX_VALUE_STACK` 個の i64 引数は各 2 語を使う。引数と選択索引を除いた基点で一度検査する。残容量が足りれば元の副作用と trap の順序を保つ。不足時は引数・索引・生存値を保持し、本体の実行前に容量 trap となる | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §2、`TEST-LOAD-33`、`FORMAL-INTP-11` |
| TEST-INTP-102 | 復帰時の結果語の移動 | 呼出し元に 5 を残し、呼出し先で結果の下に不要な 99 を置く場合と置かない場合を用意する | 関数末尾の `end`、明示的な `return`、関数ラベルへの `br` で、復帰前後の有効な語列、SP、移動した語数を照合する。結果なしと 1 語・2 語の結果を含める | 通常の末尾では移動しない。結果なしの早期復帰は 5 だけを残し、移動は 0 語。`[5, 99, 7]` は 1 語移動して `[5, 7]` になる。移動範囲が重なる `[5, 99, 7, 42]` は 2 語移動して `[5, 7, 42]` になる。分岐で復元済みなら二度移動しない | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.3、`FORMAL-INTP-12` |
| TEST-INTP-103 | 非ゼロ基点への復帰 | 親モジュールがローカル 2 語とオペランド 1 語を残し、子が引数とローカルを合わせて 3 語使用する | 子の間接呼出し先で yield し、中間値 99 を捨てて i64 を返す。復帰後に再度 yield して基点を読む | import 1 件を含む関数番号 2 を保存し、定義関数表の位置 1 から復元する。復帰ブロックの入口は生存 1 語と結果 2 語。ローカル基点は 5 から 2、オペランド基点は 2 から 1 に戻り、親の最終結果は 42 | `execution_context.test.ts`、`FORMAL-INTP-13` |
| TEST-INTP-81 | 意味別整数型とBasicBlock index ABI | 16bit BasicBlock indexを持つロード済みmodule | ABI構造体の型と論理契約を検査し、tssimとネイティブの注釈済みindex遷移を確認する | `wasm_pc_t`と`code_ip_t`はu32、block/local indexはu16、8bit word/depth/widthは上限内である。遷移先のブロックと実行状態は同じBasicBlock番号・PCを示す。Native ModuleExecutionViewにPC検索配列を持たない | `integer_types.hxx`, `interpreter_abi.hxx` |

### 分岐先の選択とスタック復元
<!-- traceability: {StaticBranchResultPreserve} {GOTCHA-INTP-16} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-20 | 結果を持つブロック | `block (result i32)` に 10、42 を積む | `br 0` の直後で停止する | 42 だけが残る。再開後の `drop` と `select` を含む結果は条件 1 で 142、0 で 242 | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-21 | 結果なしのブロック | 42 を残してブロック内に 88 を積む | `br 0` で脱出する | 入口の 42 を保存し、88 を破棄する | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-22 | 多段の `br_table` | 3 段のブロックと関数のラベル型をすべて i64 結果とし、通常枝の深さを 2、0、1、default を 3 とする | 索引 0、1、2、3、4、−1、−2³¹ で実行 | 通常枝の復元基点は順に 2、6、4 語。範囲外では呼出し元へ復帰する。どの枝でも結果 2 語の順序と呼出し元の生存値を保つ | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-23 | ループの後方辺 | 42 を残し、引数なしのループ内に 55 を積む | `br 0` を取り、しきい値 1 で中断する | ループ先頭で 42 だけを保持し、再開して 42 を返す。別のループ入口へ前方分岐する場合は Interpreter・JIT とも中断しない | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-24 | `else` なしの `if` | 生存値 40 と条件 0 または −1 を積み、真側に `nop` を置く | プレーンと RPN で注釈と分岐直後の状態を確認し、復帰結果を Node と比較する | 空の型を 1 B、同じシグネチャの型番号を 5 B で符号化しても注釈は偽側番号だけの `[2, 0]`。共通走査の PC はそれぞれ 2 B、6 B 進む。偽なら `end` 直後、真なら通常継続先の `nop` へ進む。両経路で注釈位置は 2 増える。両経路で 40 だけが残る | FORMAL-INTP-19、[branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-25 | `else` ありの `if` | TEST-INTP-24 の真側に続けて `else` を置き、偽側で引数を 3 に更新する | 同じ条件で PC・ブロック番号・注釈位置・生存語列と復帰結果を照合する | 両経路とも `if` の実行で注釈位置は 2 増える。偽なら `else` 直後へ進み 43 を返す。真なら通常継続先へ進み偽側を飛ばして 39 を返す | FORMAL-INTP-19、[branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-26 | `if` 内からの継続と脱出 | 外側から `block → loop → if`、入口に 40 を残す | 条件 1 で `br 1` を取り、条件 0 で `br 2` を取る | 深さ 1 はループ先頭で中断し、深さ 2 は外側のブロック直後へ進む。いずれも 40 だけを保ち、最終結果は 42 | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-96 | `br_if` 偽側の通常継続 | RPNの有無、複数バイトの深さ、i64結果、JIT観測対象の後続ブロック、コンパイル済みループ直後の分岐 | 分岐直後にステップ上限で停止し、再開する。真偽を交互に実行してブロック参照値を読み、コンパイル後も実行する | 偽側は条件だけを消費し、次命令のPC・基本ブロック・注釈位置が一致する。後続ブロックの観測または常駐traceへの進入は偽側だけで各1回。ループ退出時は復帰PCを含むブロックから次の分岐を解決する | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts)、`Branch.false_fallthrough` |
| TEST-INTP-97 | 逐次実行での `loop` 進入 | RPNの有無、算術式・`nop`・`br_if` 偽側の直後にループを置く | 単一ステップとステップ上限で入口に停止し、後方辺での停止と比較する。1回と2回の反復でJIT参照値を調べ、コンパイル後に1回反復する | `loop` 実行前にPC・基本ブロック・注釈位置が一致し、生存値を保持する。初回進入は後方辺に数えず、各進入を一度だけ観測する。後方辺がなくても常駐traceを一度実行する | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts)、`Branch.loop_entry_once` |

### i64整数演算
<!-- traceability: {UntypedWordStack} {Wasm32Only} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-30 | `i64.const`/`i64.add`/`i64.sub`/`i64.mul` | - | 64bit範囲の値で演算 | 64bitでラップアラウンドする（32bitではない） | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-31 | `i64.div_s`/`div_u`/`rem_s`/`rem_u`のゼロ除算 | 除数0 | 演算実行 | `WASMTrap("INTEGER_DIVIDE_BY_ZERO")` | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-32 | `i64.clz`/`ctz`/`popcnt` | 既知のビットパターン | 演算実行 | 64bit幅で正しいビットカウントを返す | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-33 | `i64.shl`/`shr_s`/`shr_u`/`rotl`/`rotr`のシフト量マスク | シフト量>63 | 演算実行 | シフト量が`& 63`でマスクされる（32ではない） | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-34 | `i32.wrap_i64` | i64値 | 変換実行 | 下位32bitのみ抽出 | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-35 | `i64.extend_i32_s`/`extend_i32_u` | i32値（符号付き/符号なし） | 変換実行 | 符号拡張/ゼロ拡張された64bit値になる | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |

### RPN式注釈（REQ-097 D）
<!-- traceability: {RPN_ExpressionEvaluation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-RPN-01 | 式の各演算子（`i32.add`、`i32.sub`、`i32.shl`、`i32.shr_u`）と定数先頭の式が RPN 化され、参照経路と一致する | `local.get`、`i32.const`、`i32.add`、`i32.sub`、`i32.shl`、`i32.shr_u`、`local.set` からなる式を含む関数（定数先頭式含む）と、入力値の組 | 式の検出と、同じ入力でネイティブ経路・参照経路を実行する | 定数先頭式を含め RPN 式が生成され、両経路の結果が WebAssembly の i32 演算定義と一致する | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-02 | 式は VM の値スタックのポインタを動かさない（END_STACK を除く） | 式より下に値が残る関数 | 式を含む関数を実行する | 式より下の値は式の前後で変わらない。END では式の結果だけが局所へ書かれる | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-03 | 式の検出は命令の並びと基本ブロックの境界に従い、スタック容量を超える融合を行わない | 基本ブロックの先頭を跨ぐ候補を含む関数。スタック容量 2 以上と 1 | 式の検出を行う | 基本ブロックの先頭を跨がない式だけが検出される。スタック容量 1 では、深さ 2 の一時値を同時に積む式が作られない | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-04 | i32 の全演算子（二項 25 種、単項 4 種、除算と剰余を含む）がすべて RPN 化され参照経路と一致する | 演算子ごとの一式（局所 2 つ、または局所 1 つ、値の組） | 式の検出と、同じ入力でネイティブ経路・参照経路を実行する | 全 25 二項・4 単項演算子で RPN 式が生成され、両経路の結果が一致する。シフト量は 32 で剰余をとり、比較は符号付きと符号なしで区別される | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-05 | 除算・剰余・非飽和変換の trap は、参照経路と同じ trap 種別および PC になる | 除数 0、符号付き最小値を -1 で割る組、NaN/範囲外 `trunc` | 演算子ごとに同じ入力で実行する | 両経路の trap 種別と PC が一致し、終端 `local.set` が抑止される | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-06 | END_STACK の式の値は VM 値スタックの頂になり、その下の値は残る | 式の後に呼出しが続き、式より下に値がある関数 | 式を含む関数を実行する | 呼出しは式の値を受け取り、下の値は変わらない。END_STACK の式が 1 件検出される | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-07 | 特化形の各形が、その被演算子と書き先で要素として出力され、参照経路と一致する | 特化形ごとの一式（局所、即値、一時値の組と書き先） | 要素の並びを読み、同じ入力で、ネイティブ経路と参照経路を実行する | 特化形の要素が出力され（書き先 VM の形を含む）、両経路の結果が一致する | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-08 | ディスパッチ数が覆う命令数以上の演算式（定数演算・単項演算・2 語 `i64`/`f64`/`f32`・変換・`0xFC 0..7` 飽和変換を含む）も漏れなく RPN 化され、参照経路と一致する | `i32.const` 先頭式、`local.get; i32.eqz`、`i64`/`f32`/`f64` 演算、`0xFC 0..7` 飽和変換、変換/再解釈命令、および演算を含まない単純転送 | 式の検出を行い、同じ入力で両経路を実行する | 全演算命令が `annotationPool` 内の RPN 要素へ変換され、単独の `local.get` も符号化されるが `exprCount` は 0。両経路の結果が一致する | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-09 | `END_TEE`（`0x0F`・`0x10`）が 1 語/2 語の `local.tee` を単一 RPN 式として終端し、trap 時は書込みを抑止する | 1 語 `i32` / 2 語 `i64` の `local.tee` を含む式と、`div_s` ゼロ除算 trap 後に `local.tee` が続く式 | 同じ入力で、RPN 経路と参照経路を実行する | `local.tee` が単一式として終端され（結果が局所へ書かれつつスタック頂に残り）、trap 時は対象局所が未変更である | REQ-097 D（RPN 式注釈）の設計 |
| TEST-RPN-10 | RPN 内 `load`/`store`（メモリオフセット 3 形式）が OOB trap PC（`ip_delta`）・Bit 31 vMMIO・SHM 所有権検査（`caller_task_id`）・先行 `store` 保持および JIT 一致を守る | `local.get; load; add; store` ループ、先行 `store` の後に OOB `store` が続く式、未宣言メモリ `load`、他タスク所有 SHM への 8/32/64bit `load`/`store` | プレーン Interpreter・RPN Interpreter・JIT で同じ入力を実行する | 正常時は結果とメモリ内容が一致し、trap 時はログ ID（`0x030c`/`0x030d`/`0x030e`）・`TRAP_*`・元 PC が一致し、失敗命令はメモリを更新せず先行 `store` は保持される | `rpn_expression.md` §3.3・§4.1 |
| TEST-RPN-11 | i64 定数の短縮形式 | 符号付き 8 ビット全値、範囲外の −129・128、10 バイトに延長した −1、定数 0 を 12 個積んで `br 0` で復帰する関数 | 両語、元命令幅、注釈位置を照合する。短縮・通常形式の混在ループを JIT で実行し Node と比較する | 単独注釈は短縮 4 B、通常 11 B。27 B の関数は注釈 51 B で受理され、連結後の PC 増分は 24、注釈位置は 48。JIT で 2 式 12 要素を計数し、10 周の結果は 1270 | FORMAL-INTP-27、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-RPN-12 | 局所積和 | i32 桁あふれ、f32・f64 の (1+d)(1−d)−1、非正規化数、無限大、26 B の命令列、同一ローカル、異なる書込み先 | 両加算順、RPN 有無、Interpreter と JIT で比較。d は順に 2⁻¹³、2⁻²⁷ | STRICT は標準 WASM と同じ 0、FAST は −d²。書込み先が異なる場合は融合しない。生存値を保持し、∞ × 0 + 1 の NaN ビット列が JIT トレースでも一致する | FORMAL-INTP-28、[mac.test.ts](experiments/tssim/tests/mac.test.ts) |
| TEST-RPN-13 | 浮動小数点定数の ROM 参照 | f32・f64 単独、255 B の式と後続式、末尾が欠けた関数 | 注釈、連結後の PC、結果を照合する | 単独は両方 4 B。f64 の差分が 245 から 0 に戻り、265 B 進む。欠損は次の関数があっても拒否する | FORMAL-INTP-29、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-RPN-14 | メモリオフセットの短縮 | 0・1・255・256・u32 最大値、5 B に延長した 0 | 4 種の符号と注釈全体、元命令長、次の注釈位置、実効アドレスと書込み結果を比較する | フィールドは順に 0・1・1・4・4 B。延長した 0 も省略する。最大値と基底 1 の和は番地 0 に折り返さず、元のストア位置でトラップする | FORMAL-INTP-30、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-RPN-15 | 飽和変換の式先頭 | 8 種の単独変換、1・5 B の副命令番号、最大幅の copy と fill | 注釈列、前後の PC から復元した注釈位置、実行結果を照合する | RPN 有効時は 3 B、無効時は 2 B。メモリ操作は幅 8・7 から始まる 2 B | FORMAL-INTP-38、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-RPN-17 | 全 256 枠の要素定義 | 数値 128 種、飽和変換 8 種、全メモリ操作と 0・255・256、各終端と予約枠 | 単独符号化と連結走査を比較する | 専用形式では操作番号を省略し、34 組の終端と継続形は同長。予約枠を拒否する | `Wasm.RpnOpcode.partition`、`numeric_roundtrip`、`RpnMemOffset.direct_load`、`direct_store`、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-RPN-16 | 飽和変換の前後の連結 | 算術式・飽和変換・除算・カウンタ更新の 4 式と、変換後にブロック終端を置く場合と省く場合 | 継続形、連結列の元命令長と注釈位置、ゼロ除算時の PC・SP とローカル値を確認する | 4 式は元命令 29 B、注釈 32 B。ブロック終端では連結しない。変換結果 42 と除算前の値 7 を保持する | FORMAL-INTP-39、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |

### メモリアクセス全幅 ({MemoryBoundaryCheck})
<!-- traceability: {MemoryBoundaryCheck} {FastAddressCheck} {ExecutionContext_Layout} {vMMIO_Isolation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-40 | `i64.load`/`i64.store` | メモリ確保済み | 8バイト境界内アクセス | 正しく読み書きされる | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-41 | `i64.load8_s/u`, `load16_s/u`, `load32_s/u` | 同上 | 各幅でアクセス | 符号/ゼロ拡張が幅ごとに正しい | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-42 | `i64.store8/16/32` | 同上 | 各幅で書き込み | 指定幅のみ書き込まれ、他バイトは変化しない | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-43 | 全幅共通の境界外トラップ | `addr + width > len(memory)` | 各load/store | `WASMTrap("OUT_OF_BOUNDS_MEMORY_ACCESS")` | [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) |
| TEST-INTP-100 | 拡張後の有効サイズ | 初期 1 ページ、上限 2 ページ。中断中の呼出し元と呼出し先で同じ実体と別実体を比較 | vIRQ で 1 ページずつ 2 回拡張し、再開前の長さ、新ページへのアクセス、再開後の `memory.size` を照合する。ホスト呼出し中と JIT ループでも検査する | 拡張結果は 1、続いて −1。同じ実体は直ちに 131072 バイトとなり新ページの 42 を読める。別実体は 65536 バイトで範囲外。失敗後も長さを保持 | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)・[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |

### LOOP後方分岐のyield threshold
<!-- traceability: {JIT_BackedgeYield} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-50 | LOOP後方分岐回数による協調yield | Interpreter構成の後方分岐しきい値が設定され、実行contextの回数が未到達 | InterpreterまたはHybrid JITでループを実行する | 後方辺を取った側が一度だけ数え、しきい値到達時にyield statusをRuntimeEngineへ返す。命令ごとにはRuntimeEngineへ戻らない | `runtime_vsoc.md`「後方分岐とyield回数」 |
| TEST-INTP-51 | LOOP後方分岐yieldしきい値未満で実行継続 | 実行contextの後方分岐回数がInterpreter設定のしきい値未満 | ループを実行 | 命令ハンドラと常駐トレースは同じ CPS 列で継続し、しきい値前にRuntimeEngineやCOOSへyieldしない | `runtime_vsoc.md`「後方分岐とyield回数」 |

### デバッグ構成とインタープリタ専用実行 ({DebuggerInterpreterComposition})
<!-- traceability: {DebuggerInterpreterComposition} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-60 | デバッグ未アタッチ時のゼロオーバーヘッド | デバッガ未接続 (`is_debug_mode=False`) | 通常構成を実行 | 通常構成はデバッガを保持せず、インタープリタの命令意味論へデバッグ分岐を追加しない | `{DebuggerInterpreterComposition}` |
| TEST-INTP-61 | デバッグ構成の実行器固定 | Debuggerを接続したNativeInterpreter | native dispatch前に実行拡張を接続しようとする | Interpreterがassertで拒否し、デバッグ実行にJIT拡張を接続しない | `{DebuggerInterpreterComposition}` |
| TEST-INTP-62 | アタッチ中のブレークポイント検知・停止 | インタープリタとデバッガが接続され、PC=0x100 にブレークポイント設定 | 実行継続 | インタープリタ実行境界でブレークポイントを検知し、実行を中断して停止状態（SIGTRAP）へ遷移する | `{DebuggerInterpreterComposition}` |
| TEST-INTP-65 | アタッチ中のインタープリタ専用実行 | デバッグ構成でデバッガアタッチ中 | `step` または `continue` を実行 | アタッチ中はInterpreter handlerだけが実行され、JITへの動的切替が発生しない | `{DebuggerInterpreterComposition}` |

### ROM/Flash バイトコード直接フェッチと即値プール (DirectBytecodeExecution)
<!-- traceability: {CallFrame_Layout} {DirectBytecodeExecution} {LocalLayoutTable} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-INTP-70 | 命令オブジェクト非生成とopcode直接フェッチ | WASM関数実行 | 実行ループのopcodeフェッチを確認 | 関数内カーソルからコードを直接読み出し、中間`Instr`オブジェクトやopcode逆引き表を使わない。Runtime・Debuggerへ渡すPCは関数開始PCと`ctx.ip`から得る | `interpreter.md` `DirectBytecodeExecution` |
| TEST-INTP-71 | BasicBlock単位の導出値注釈プール走査と遷移先`rel`確定 | 複数ブロックにLEB128即値と固定幅float定数を持ち、呼出し後に即値命令を実行する関数 | Loader生成後のブロック別開始byte offsetと注釈bytesを確認し、NativeInterpreterで命令と呼出し復帰を実行する | LEB128の復号値を保持せず、実行用の導出値を格納する。プレーンでは `if`・`br`・`br_if`・`br_table`・`call`・`call_indirect` と非融合ローカル命令・グローバル命令を除く可変長即値を持つ命令に u8 の幅を使い、固定幅命令はopcodeから進む。`br` と `br_if` は3-byte branch record（u16 target block index、u8 result_words）、`br_table` は通常枝数と保持語数を各 1 バイトで持ち、遷移先番号は各 2 バイトとする。固定幅 float は両構成で ROM から読み、RPN では式内差分を使う。制御移動を終える命令が遷移先の`ip`、ブロック参照、`rel`を確定し、次の継続に渡す。命令ごとのPC/注釈offset表を持たない | `interpreter.md`「Interpreter注釈プール」、TEST-LOAD-58 |
| TEST-INTP-83 | `br_table` の元命令幅と注釈容量 | 件数境界では深さはすべて 0。通常枝は 0、1、127、128、251、252、255、256 件。0 件と 251 件では default を `00` と `80 00` の両方で符号化する | プレーンと RPN でロードし、先頭 2 バイト、プール長、走査後の PC と注釈位置、デバッグ用の PC 指定時の復元位置を照合する。通常枝の先頭と末尾（存在時）、default を実行する | 最短符号で 251 件まで受理する。件数の LEB128 が 2 バイトでも注釈は件数・保持語数が各 1 バイトで、全長は 2 + 2 × (件数 + 1) バイト。走査後の PC は元命令の直後で、所属ブロックの終端と一致する。251 件で元命令 255 バイト、注釈 506 バイト。通常枝なしで関数に戻る例は 4 バイトで 42 を返す。通常枝と default の保持語数が異なる例は順序を問わず `invalid_wasm_binary` で拒否する。default だけを延ばした場合を含め、元命令幅 256 バイト以上を `unsupported_feature` で拒否する | TEST-LOAD-58、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts)、[Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の `Branch.table_layout`、FORMAL-INTP-22 |
| TEST-INTP-104 | 共通処理での注釈消費と後方辺の復元 | 型番号 0 を 2 バイトで符号化した `loop` に空型の `block` を入れる。別の関数では `i32.const 42` の後にループを置く。入口位置はプレーンで 1、RPN で 4 | 前者の 2 命令を単一ステップで実行する。後者では `loop`、`nop`、`local.get 0`、`i32.const 0`、`local.set 0`、`br_if 0` を 2 周する | 前者は注釈が `[3, 2]` で始まり、各命令後の PC 増分の累計は 3、5、注釈位置は 1、2。ブロック参照は変わらない。後者は入口からの注釈位置の差が `loop` 後と `nop` 後に 1、2 値の読出し後にプレーンで 4、RPN で 9、書込み後にそれぞれ 6、11。成立時は 0 に戻り、不成立時はそれぞれ 9、14 へ進む。最終結果は 42 | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、FORMAL-INTP-16 |
| TEST-INTP-105 | 255 語と 256 語の復元基点 | `core_spec.json` で生存値 128 個の上に結果なしのブロックまたは中間値 1 語と i64 結果を持つブロックを置く | プレーンと RPN で `br 0` 直後の入口高さと全語を照合し、復帰まで再開する | 両基点で生存値を保存する。結果ありでは中間値のみを除き、i64 の両語を順に残す。入口高さは基点に 0 または 2 を加えた値になる | [branch.test.ts](experiments/tssim/tests/branch.test.ts)、FORMAL-INTP-17 |
| TEST-INTP-106 | 注釈のない `end` | 空関数、`block` 内の `loop`、後続ブロックのある直線部、ループ後に 42 を書く関数 | プレーンと RPN で連続する 3 個の `end` を単一ステップ実行し、JIT の出口計画と反復実行結果を確認する | 空関数のプールは 0 バイト。入れ子ではプールが `[2, 2]` で、ループ末尾とブロック末尾で注釈位置は 2 のまま。後者だけが後続へ遷移する。関数末尾は復帰する。JIT はブロック途中から後続へ飛ばず 42 を返す | FORMAL-INTP-20、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-INTP-107 | 注釈のない `else` の合流先 | 入れ子の真側で 42 を積む。内側の偽側は `unreachable`、外側の偽側は 17 を積む | プレーンと RPN で両方の `else` を単一ステップ実行する。別の関数で JIT の真側の出口と両経路の反復実行を確認する | 内側から外側の `else` へ注釈位置を保って移り、外側から関数末尾へ 17 の注釈分だけ進む。両方で 42 を保つ。偽側に入ると外側では 17 を返し、内側ではトラップする。JIT の出口番号・PC・注釈位置は合流先と一致する | FORMAL-INTP-21、[branch.test.ts](experiments/tssim/tests/branch.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-INTP-108 | 通常実行の終端参照と外部 PC | プレーンと RPN で 0、1、1000 個の `nop` と関数末尾の `end` を用意する | 入口確定後の終端参照を計数する。別途 `P0`、`G`、`s`、`c` で関数外や即値内を指定する | 基本ブロック終端の参照は 0 回、関数終端は末尾で 1 回。不正な指定は状態を保って `E01` を返す。空の注釈列でも末尾の `end` を指定できる | FORMAL-INTP-23、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-INTP-109 | 2 語の選択と破棄 | 上下の語が異なる i64 候補と生存値 7 | プレーン・RPN で条件 0、1、−1 を実行し、別の i64 を破棄して 7 を加算する | 両語と生存値が保たれ、Node の WASM 実行結果と一致する | FORMAL-INTP-25、[branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-110 | 構成別のグローバル番号 | 257 個の可変 i32 のうち番号 256 を 10 回更新 | Interpreter と JIT で RPN を切り替え、Node と比較する | 注釈は上限 4096 で `[0x31, 0]`、4097 で `[0x30, 0, 1]`、番号 0 は不変、結果は 266。JIT 構成では Runtime API の呼出しを観測する | FORMAL-INTP-26、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-INTP-111 | `br`・`br_if` の命令幅の省略 | 関数ラベルに i64 を返す分岐。深さ 0 を 1 B と 5 B で符号化 | プレーンと RPN で注釈と共通カーソルを照合し、成立・不成立時の結果を Node と比較する | いずれも注釈は `[255, 255, 2]`。次の注釈位置は 3 進み、走査と偽側の PC は元命令幅に応じて 2 または 6 進む | FORMAL-INTP-31、[branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-INTP-112 | 非融合ローカル命令の構成別配置 | ホスト試験構成で先頭に i64 を 1023 個置き、最後の i32 または i64 を 5 B の番号で参照する | 引数上限を 0、宣言上限を 1024・1025 として `local.tee`、`local.set`、`local.get` を単一ステップ実行し、PC 指定から復元する | 位置 2046 の 2 語値は `[0xf7, 0xfe]` と `[0xf0, 0xfe, 7]`、1 語値は先頭の bit 6 が 0。PC は 6、注釈位置はそれぞれ 2・3 ずつ進み、値が保存される | FORMAL-INTP-34、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-113 | グローバル番号の境界 | 上限 4096・4097 の最終 i64 を 5 B の番号で書いて読む | プレーン実行と PC 指定からの復元を検査する | 注釈は `[0xef, 255]` と `[0xe0, 0, 16]`。値が往復し、番号 0 は不変 | FORMAL-INTP-26・FORMAL-INTP-35、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-114 | 呼出し番号 255 と 256 | 関数数上限または型数上限を 256・257 にして最後の番号を直接・間接呼出しに使用 | 注釈列、PC 指定による位置復元、復帰値を確認する | 注釈は `[255]` と `[0, 1]`。呼出しの直後で注釈位置はそれぞれ 1・2 進み、結果は Node と同じ 42 | FORMAL-INTP-36、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-115 | 構成別の専用ハンドラ | ローカル・グローバル・関数・型の注釈幅全 16 通り、RPN 有無 | ロード後の形式情報の読出しを検出し、7 命令を含む関数を実行する | 形式情報を再参照せず 42 を返す。凍結した 256 スロット表をコールバックも共有する | FORMAL-INTP-37、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-116 | プレーン整数定数の短形式 | 1 B 符号付き LEB の全 128 通り、−65、64、8192、1048576、延長した −1 と 42、i32 の両端 | 注釈列、単一ステップ後の値・PC・注釈位置と PC 指定からの復元を照合する。混在列を RPN 有無で Interpreter・JIT と Node で実行する | 元命令幅 2 B のときのみ注釈 1 B、他は 5 B。混在列は全経路で 41 を返し、JIT ではトレース実行を確認 | [Annotations.lean](experiments/lean4/Fireball/Tier2/Interpreter/Annotations.lean) の PlainI32、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-INTP-72 | 注釈による静的遷移先の解決 | `block`、`loop`、`if` を含む関数をロードする | 分岐と通常のブロック終了で遷移先の命令を実行する前に停止する | 注釈のブロック番号が期待する基本ブロックを指し、現在のブロック、PC、`rel` がその入口と一致する | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.3、[interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) |
| TEST-INTP-73 | ローカルoffsetと型からの幅導出 | i32/f32/i64/f64が混在する関数とローカルなしの関数 | ロード後の各ローカルoffset、保持WASM型、`local_slot_count_cache`を確認し、読み書きする | 幅1または2 wordを保持済みWASM型から導出する。offsetが先行ローカルの型幅の合計に一致し、個別のsize表なしで値と隣接境界を保持する | {LocalLayoutTable} |
| TEST-INTP-74 | wide localを含む再帰関数のローカル領域境界 | 16個のi32値を持つ関数と、さらにf64を1個持つ関数 | 8フレーム分の再帰を実行する | i32のみの版は128ワードに収まり成功する。f64を含む版は1フレームあたり18ワードとなり、8フレームで128ワードを超えて容量超過で停止する | {LocalLayoutTable} |
| TEST-INTP-75 | CallFrame の構成と復帰 PC | 同一コンテキスト内で定義関数を呼び出す | 呼出し先の入口で記述子を調べ、正常復帰、トラップ、ゲスト置換を試す | 32 枠の配列は 128 バイト。関数番号 0x1234、復帰ブロック番号 0xABCD は 0xABCD1234 になる。両番号とも 0 と 0xFFFE は往復でき、0xFFFF、桁あふれ、負数、小数は拒否する。正常復帰では深さが元に戻り、異常終了や置換で閉じる呼出し元の終了イベントには復帰ブロックの先頭 PC が入る | `execution_context.test.ts`、`config_observability_virq.test.ts` |
| TEST-INTP-76 | LOOP辺のBasicBlock index継続とyield | 同じloop headへ繰り返し戻るWASM関数 | Native Interpreterで実行し、yield前後のPC、loop count、結果とBasicBlock indexの再開契約を確認する | backedge終端で取得済み後方辺数を増やす。閾値未満では停止せず続行する。閾値に達したときだけ、loop headの`ip`、block index、`rel`を確定して境界停止する。遷移先block indexとPCの一致は、遷移先を確定する側でassertする。block PC検索cacheは使わず、しきい値到達時にyieldし、再開後に実行を完了する | `interpreter.md`「BasicBlock注釈開始位置」、`{Loader_BasicBlockIndex}` |
| TEST-INTP-77 | LOOP後方分岐しきい値と再開 | LOOP後方辺を持つWASM関数がある | しきい値の2倍を超える後方分岐を実行し、yield後に再開する | しきい値到達ごとに回数を0へ戻してyield状態を返す。最終的に実行が完了する | ``ADR-VSOC-01``, `runtime_vsoc.md` |
| TEST-INTP-99 | 後方辺での中断後のJIT観測と実行 | RPNの有無、しきい値1・2・3・7、7回反復する `loop` | 各停止時の位置、計数、ローカル値、JIT参照値を調べる。別の実行では2 回目の進入で同期コンパイルする設定で、ステップ上限を変えて再開する | 観測対象のままなら合計7回観測する。停止中は次の反復を実行せず、常駐後は残り6回でトレースを各1回実行する。自動継続でも上限で停止し、最終結果は28になる | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts)、`Backedge.resume_once` |

| TEST-INTP-79 | assert無効化時のcopy/fill継続 | `NDEBUG`でビルドしたNative Interpreterとリニアメモリ | `memory.copy`と`memory.fill`の直後に結果を返す命令を実行する | 注釈カーソル更新がassert無効化でも残る。関数結果42、宛先4byteの更新、コピー元と周辺メモリの保持を確認する | `{WasmFCSubset}` |

### 実装上の注意点に対応する検証
<!-- traceability: {InterpreterContextStackless} {JIT_RuntimeAPI} {SharedOperandStack} {StaticBranchResultPreserve} {StaticIfFalseEdge} {WasmCodeSectionPC} {StaticControlAnnotation} {JitTerminalBranchEdge} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| ランタイム所有のスタック | 4 モジュール登録、モジュール間呼出し、vIRQ、置換 | 固定長配列の共有と容量境界 | 呼出し深さとローカル残量を上限ちょうどと 1 不足で比較し、IPC 待ち中にも置換を失敗させる | 配列の同一性を保ち、容量不足の関数本体を実行せず、旧実行の再開結果が一致する | [execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts)、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| {SharedOperandStack} | 共有オペランドスタックを正本とするハンドラ状態 | スタック空状態から複数回の push/pop | `i32.const` および二項演算を連続実行 | 各値がpush/popごとに共有オペランドスタックへ反映され、次命令は`sp`から現行の頂点を読む | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)「実行コンテキスト」, `{CPS_3Args}` |
| {StaticBranchResultPreserve} | Label Arity スタック巻き戻し時の結果値復元 | `block (result i32)` 内で値をpush後に`br 0` | ブロック脱出を実行 | ブロック開始時の深さまでスタックが巻き戻され、宣言アリティ分の結果値が共有オペランドスタックへ復元される。破棄された値は残らない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| {StaticIfFalseEdge} | if条件偽時の静的end target | `if (cond=0)` で else 節なし | `if` 命令を実行 | Loaderが記録したend後targetへ移り、実行時制御フレームを参照しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| {WasmCodeSectionPC} | Code section 相対PCとモジュールスコープ | Code section payloadより前に複数関数bodyがあり、対象関数のbody sizeとlocals宣言を含むWASMモジュールを用意する | 先行bodyと対象命令のファイル位置、Code section payload先頭位置、Loaderが返すPCを比較し、別モジュールで同じPC値になる基本ブロックも照合する | PCは命令先頭のファイル位置からCode section payload先頭のファイル位置を引いた値である。関数数・body size・locals宣言の符号化バイトを含み、関数内オフセットを使わない。別モジュールで同じPC値を許し、モジュール横断のJITキーは`(module_id, pc)`で区別する | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| {StaticControlAnnotation} | 実行時の命令オブジェクトと逆引き表の排除 | 関数呼び出しおよび命令ステップ実行 | opcodeフェッチと注釈プール開始位置の選択を確認する | opcodeを関数コードから直接読み、中間命令オブジェクトや命令PCごとの逆引き表を使わない。即値はLoader生成済み注釈プールから読む。 | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) `{DirectBytecodeExecution}` |
| {JitTerminalBranchEdge} | JIT終端命令の分岐と静的edge復元 | 入れ子のloop/ifを持つ関数で、内側の分岐条件ブロックがコンパイル済み | JIT実行後、条件分岐を複数回通過する | 終端命令PCから命令handlerを呼び、Runtime APIが残余条件を一度だけ消費し、注釈済みbranch edgeから分岐先とstackを復元する。Interpreter単独実行と同じ結果になる | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)、`{InterpreterContextStackless}`, `{JIT_RuntimeAPI}` |

### 継続状態と資源境界の検証
<!-- traceability: {CPS_3Args} {OperandSpSyncBoundary} {NonThrowingTrapContract} {VirtualCpuContextRegs} {UntypedWordStack} {UntypedWordLocalRegion} {CallFrameMetadataCache} {RawWordLocalCopy} {GOTCHA-INTP-16} {AssertTrapSeparation} {ExplicitResourceInjection} {GOTCHA-INTP-20} {DirectHostCallBinding} {LocalLayoutTable} -->

各行はコンポーネント仕様書のGOTCHAを参照する検証項目である。確認状況は既存の記録を保持する。

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {CPS_3Args} | Opcode属性と継続ディスパッチ | 複数処理区分のopcodeがある | 属性表、独立したハンドラ表、対応handlerへの継続を検査する | 属性表は関数ポインタを持たず、ハンドラ表から選んだhandlerへ3つの実行状態引数と、Interpreterでは注釈プール、JIT traceではtrace定数プールを指すカーソル`rel`が末尾継続で渡る | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。製品 C++ での検証は未実施 |
| {CPS_3Args} | コンテキスト終了理由の判定とtrap伝播 | 複数の正常命令の後にtrapを起こす命令がある | 正常handlerの連鎖後にtrap命令を実行し、native実行境界の結果を確認する | Interpreter Runtime APIはtrapまたは境界停止を記録して`false`を返す。CPS handlerは`false`時に次のhandlerを呼ばず、実行境界は終了理由と具体的なtrapコードを`ctx`から取得する | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。製品 C++ での検証は未実施 |
| {OperandSpSyncBoundary} | 実行位置の同期 | 通常命令、分岐、JIT 進入、ホスト呼出し、中断、trap を含む列 | 次ハンドラの引数と境界で公開した位置を照合し、ネイティブでは通常のブロック遷移での保存命令も検査する | 通常遷移ではブロック参照を更新し、引数で現在位置を渡す。観測先には最新の状態を渡す。中断時は再開位置、trap 時は障害命令の位置が残る | [interpreter.md](docs/components/tier2_runtime/interpreter.md) §7.1.3。TS では物理的な書き戻しを検証しない |
| {NonThrowingTrapContract} | 異なる原因のtrap報告 | vMMIO、call_indirect、整数変換、メモリ境界の異常入力がある | 各入力を実行し、実行境界の結果を確認する | 各原因が同じ結果形式の具体的なTrapとして報告される | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・主要経路テスト済み |
| {VirtualCpuContextRegs} | Interpreter/JIT境界の共有記憶領域 | JITへ移行する関数がある | 境界前後のctx、sp、local_baseと値を確認する | 同一ctxと共有値領域を参照し、JIT専用のlocals/resultコピーが発生しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・既存JITテストで確認 |
| {UntypedWordStack} | 値スタックのraw表現 | 複数型の値がある | 型付きpush/popとraw wordを比較する | 値が復元され、スタックの要素へ型タグが追加されない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・要追加網羅テスト |
| {UntypedWordLocalRegion} | 型別ワード数の整合 | i32/f32/i64/f64の引数、戻り値、localを持つ関数がある | 引数搬送、push/pop、復帰後の値と占有ワード数を確認する | 占有ワード数が正本の型別規則と一致し、後続値が保存される | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・既存i64テスト済み |
| {CallFrameMetadataCache} | 関数メタデータの共有と復帰 | ロード済みの呼出し対象がある | 復帰時と復帰後の命令実行で参照先を確認する | 関数表とブロック表を各番号で独立に引き、コード、制御表、local情報は共有する。命令ごとの再探索が発生しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・要追加性能計測 |
| {RawWordLocalCopy} | local操作のraw値保存 | 1/2ワードのraw値がある | local.get/local.set/local.teeの前後を比較する | 有効ワードが同じビット列で搬送され、型変換による値変更がない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 仕様反映済み・要追加直接テスト |
| GOTCHA-INTP-16 | 分岐・復帰時の一括巻き戻し | 保存高さの異なる制御ブロックがある | 分岐・復帰後の高さと値、巻き戻し操作を確認する | 保存位置とarityに一致し、要素ごとのpopループが実行されない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・gotchaテスト済み |
| {AssertTrapSeparation} | 内部事前条件違反の停止 | 未初期化状態、無効frame、範囲外位置がある | 各不正状態で対象APIを呼ぶ | 当該事前条件のassertで停止し、後続命令を実行しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 実装済み・要不足箇所監査 |
| {ExplicitResourceInjection} | 注入資源による通常経路の実行 | memory、host function、vMMIOを呼び出し側から注入済み | 製品の実行APIから対象命令を実行する | 注入した資源へアクセスし、JIT専用・テスト専用の初期化を要求しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 方針反映・要実装境界監査 |
| GOTCHA-INTP-20 | テスト用起動処理の配置監査 | 製品Interpreterとテストコードがある | 製品側APIとテストの起動処理を確認する | テストはstart/stepで状態を構成し、専用起動・検査APIが製品側へ追加されていない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)。確認状況: 方針反映・要配置監査 |
| {DirectHostCallBinding} | fireball_callのhost import経路 | WASMがfireball:host/trapのfireball_callを呼ぶ | IDと6引数を渡し、呼出し先・戻り値・vMMIO副作用を観測する | ホストハンドラが指定引数を受け、戻り値がWASMへ返る。SYSCTL doorbellとsyscall vectorへのアクセスがない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| {LocalLayoutTable} | Loaderのローカルoffsetと型幅 | i32/f32/i64/f64を混在する関数がある | ロード済みoffset、WASM型、localアクセス、占有word数、戻り値を照合する | offset表は連続配置規則と一致する。幅はWASM型から導出し、各localの値と隣接境界が保たれる | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |

### 形式検証の確認項目
<!-- traceability: {LocalLayoutTable} {RPN_ExpressionEvaluation} {SharedOperandStack} {MemoryBoundaryCheck} -->

以下は [`Tier2.lean`](experiments/lean4/Fireball/Tier2.lean)、[Rpn.lean](experiments/lean4/Fireball/Wasm/Rpn.lean)、[Stencil.lean](experiments/lean4/Fireball/Wasm/Stencil.lean)、[Saturation.lean](experiments/lean4/Fireball/Wasm/Saturation.lean)、[Extensions.lean](experiments/lean4/Fireball/Wasm/Extensions.lean) で証明済みの不変条件である（RPN 対象範囲は i32 二項 25 / 単項 4 / 特化 18 形）。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-INTP-01 | 分離メモリ領域の非重複と入口容量検査 | `Tier2.disjoint_no_shared_addr`, `Tier2.entry_capacity_check_sound` | `sorry` なしで証明成立 |
| FORMAL-INTP-02 | `localOffsets` の単調増加・非重複パッキング | `Tier2.packOffsetsAux_lower_bound`, `Tier2.packOffsetsAux_pairwise` | `sorry` なしで証明成立 |
| FORMAL-INTP-03 | `call_indirect` 動的型照合の健全性と拒否時の状態保存 | `Tier2.callIndirect_calls_only_matching_sig`、`Tier2.indirect_reject_preserves_state` | `sorry` なしで証明成立 |
| FORMAL-INTP-04 | RPN 式評価の双模倣・`div`/`rem` trap PC 一致・プレフィックス保存 | `Wasm.rpn_program_bisim`, `Wasm.rpn_div_rem_trap_preserves_state_and_pc`, `Wasm.rpn_elem_preserves_prefix` | `sorry` なしで証明成立 |
| FORMAL-INTP-05 | フラット `StencilOp` 低下の意味保存と `0xFC 0..7` 飽和抽象モデル | `Wasm.jit_compile_rpn_equiv_eval`, `Wasm.evalFcSat_total`, `Wasm.evalFcSat_nan_zero`, `Wasm.truncSatS32_in_range` | `sorry` なしで証明成立（実 IEEE 754 / 物理機械語エンコードは公式 spec・実装テスト担当） |
| FORMAL-INTP-06 | 入口容量不足の障害位置とリニアメモリ範囲外の一括操作の状態保存 | `Tier2.GuestCall.refused_call_site`、`Tier2.bulk_oob_preserves_state` | `sorry` なしで証明成立 |
| FORMAL-INTP-07 | 呼出し直後のブロックから復元したPC・注釈位置と戻り値を含むオペランド列の一致 | `Tier2.GuestCall.return_block_cursor` | `sorry` なしで証明成立 |
| FORMAL-INTP-08 | `br_if` 偽側の継続先・PC・注釈位置の一致と条件より下の全語の保存 | `Tier2.Branch.false_fallthrough` | `sorry` なしで証明成立 |
| FORMAL-INTP-09 | 逐次実行でループ先頭に達したときの基本ブロック参照の更新、オペランド列の保存、重複ディスパッチの防止 | `Tier2.Branch.loop_entry_once` | `sorry` なしで証明成立 |
| FORMAL-INTP-10 | 完了までの待機、結果語を渡した後の一度限りの復帰先ディスパッチ、最上位での通知抑止 | `Tier2.GuestCall.return_dispatch_once` | `sorry` なしで証明成立 |
| FORMAL-INTP-11 | 引数を除いた基点での入口検査と到達可能な全境界での容量条件の同値性、拒否時の語列保存 | `Tier2.GuestCall.entry_peak_iff`、`Tier2.GuestCall.refused_call_preserves_stack` | `sorry` なしで証明成立 |
| FORMAL-INTP-12 | 生存値と結果語の順序、移動語数、論理的な関数復帰との一致 | `Tier2.GuestCall.result_words`、`Tier2.GuestCall.compact_return` | `sorry` なしで証明成立 |
| FORMAL-INTP-13 | ローカル配置と復帰先の入口語数が正しいとき、結果語の配置後に任意の呼出し元の両基点を復元できる | `Tier2.GuestCall.restore_caller_bases` | `sorry` なしで証明成立 |
| FORMAL-INTP-14 | 有効な関数番号と復帰ブロック番号を 1 語に格納し、import を含むモジュールでも元の関数とブロックを取得できる | `Tier2.GuestCall.frame_roundtrip`、`Tier2.GuestCall.resolve_packed_frame` | `sorry` なしで証明成立 |
| FORMAL-INTP-15 | 通常継続の状態引渡し、停止理由と位置の一度限りの公開、停止後の命令列に対する結果の不変性 | `Tier2.Continuation.pass_live`、`stop_once`、`stop_suffix`、`deferred_sync` | 遷移列のモデルで証明成立。物理 ABI とスタック消費は対象外 |
| FORMAL-INTP-16 | 同一ブロック内の注釈消費とループ入口への復元 | `Tier2.AnnotationCursor.consumed`、`sequential`、`backedge`、`header_step`、`loop_header_reentry` | 与えられた注釈列と解決済みブロック表について、共通処理での 1 バイト消費と後方辺での巻き戻しを証明 |
| FORMAL-INTP-17 | 分岐先の入口高さからの基点復元 | `Tier2.Branch.restore_base`、`taken` | `resolvedHeight` の下でラベルの基点を復元し、生存語列と結果語列を保存する |
| FORMAL-INTP-18 | 呼出し元の通常継続先を保存し、直接・間接呼出しから復帰する | `Tier2.GuestCall.return_block_cursor`、`return_via_successor` | Loader が正しく解決した後続ブロックと有効な番号を前提に、復帰後の PC・注釈位置・結果語列が逐次実行と一致する |
| FORMAL-INTP-19 | `if` の条件消費と両経路の入口 | `Tier2.Branch.if_true_successor`、`if_false_target` | 正しく解決したブロック表と偽側番号を前提に、真側の逐次進入と偽側の静的遷移で条件より下の語列を保存する |
| FORMAL-INTP-20 | 注釈を消費しない `end` の 3 経路 | `Tier2.Branch.end_inside`、`end_boundary`、`end_function` | ブロック内では PC のみ更新し、境界では正しく解決した後続への直接遷移と一致する。関数末尾ではオペランド列を復帰処理に渡す |
| FORMAL-INTP-21 | `else` から合流先への直接遷移 | `Tier2.Branch.else_successor` | 正しく解決した通常継続先を前提に、注釈位置の増減に依存せず全語を保って合流し、境界検査による再進入がない |
| FORMAL-INTP-22 | 分岐表の共通保持語数と遷移先番号列 | `Tier2.Branch.table_shared_width`、`table_layout`、`table_cursor`、`table_jump`、`table_default_return` | 共通の保持語数が 8 ビットに収まるとき、通常枝と default の選択結果を保存する。元命令幅の制限から注釈の上限と選択位置を導き、正しく分割されたブロックについて走査後の PC と注釈位置を示す |
| FORMAL-INTP-23 | 逐次取得位置とブロック内部の継続 | `Tier2.Branch.fetch_before_end`、`fetch_after_unit`、`fetch_final_end`、`interior_no_dispatch` | 末尾の `end` に先行する復号単位の幅列から取得位置の上界を導き、ブロック内部では進入処理が状態を変えないことを示す |
| FORMAL-INTP-24 | 引数を含むフレーム内位置 | `Tier2.packOffsetsAux_extent`、`Tier2.packed_local_fits` | 構成条件と Loader の個数検査から、語位置と各値の占有範囲が構成で定める最大語数に収まることを導く。TEST-CFG-18、TEST-LOAD-65 で境界を確認する |
| FORMAL-INTP-25 | 型付きスタック末尾の消費 | `Tier2.StackOp.drop_height`、`select_height`、`select_result` | 末尾の型列から必要語数と更新後の高さを導き、1 語・2 語の選択結果と生存語を保存する |
| FORMAL-INTP-26 | モジュール内グローバルの参照 | `Tier2.GlobalSlot.count_fits`、`resolved`、`initial_value`、`set_height` | 件数・番号の表現、解決した参照先と初期値の対応、書込み可否、型付き入力の消費語数を示す |
| FORMAL-INTP-27 | i64 短縮即値と単独注釈の上界 | `Wasm.RpnI64.roundtrip`、`standalone_bound`、`push_words`、`jit_words` | 符号拡張と 2 語の配置、語単位の JIT モデルとの一致、符号付き LEB128 の長さから単独注釈の 5 倍上限を示す |
| FORMAL-INTP-28 | 積和 | `Wasm.Mac.float_policy`、`dispatch`、`code_bytes`、`strict_equiv`、`i32_equiv`、`footprint` | 構成と符号、長さ、元の 6 命令との等価性（i32・STRICT）、単一丸め演算を含む更新範囲を示す |
| FORMAL-INTP-29 | 浮動小数点定数の位置と内容 | `Wasm.RpnFloat.fits`、`chained_read` | 式内差分の u8 往復、任意の連結長での読出し範囲、元のペイロードと JIT が転記する命令の対応を示す |
| FORMAL-INTP-30 | メモリオフセット | `Wasm.RpnMemOffset.layout`、`roundtrip`、`effective`、`execution`、`store_trap`、`prior_store` | 全 u32 の LE 復号と幅、符号と継続、実効アドレスの保持、抽象メモリ操作と JIT 生成、失敗位置と先行書込みの保存を示す |
| FORMAL-INTP-31 | 直接分岐の 3 B 注釈 | `Tier2.Branch.direct_roundtrip`、`direct_cursor`、`false_fallthrough` | 元命令幅に依存せず遷移先と保持語数を復元する。ブロック終端と深さの復号直後が一致する条件から走査位置の一致を導く。偽側は条件だけを消費する |
| FORMAL-INTP-32 | 呼出し注釈と後続の入口検査 | `Tier2.AnnotationIndex.call_roundtrip`、`GuestCall.checked_cursor`、`return_via_successor` | 元命令直後で区切ったブロックの後続検査が成功し、保存した番号を正しく解決すると、復帰位置は元命令の直後かつ構成で選んだ注釈の直後になる |
| FORMAL-INTP-33 | `if` の 2 B 注釈と JIT 走査 | `Tier2.Branch.skip_block_type`、`if_cursor` | 継続ビット列と終端バイトからなるブロック型の直後がブロック終端なら、後続のバイト列によらず両走査の PC と注釈位置が一致し、u16 の偽側番号を復元できる |
| FORMAL-INTP-34 | ローカル注釈の復元と積和タグの分離 | `Tier2.SlotRecord.roundtrip`、`Tier2.frame_local_record` | 構成と引数・宣言数が上限内で番号の符号長が 1〜5 B なら、先頭が 0x57 を超え、元命令幅・2 語フラグ・語位置が復元できる |
| FORMAL-INTP-35 | 構成による注釈長の選択 | `Tier2.SlotRecord.minimal`、`roundtrip`、`Tier2.GlobalSlot.resolved` | 許容上限で必要件数を表現でき、3 B を選ぶ場合は 2 B で表せない番号が構成範囲に存在する。解決したグローバルの番号・命令幅・値幅を復元できる |
| FORMAL-INTP-36 | 件数の表現と呼出し番号の最短形式 | `Tier2.AnnotationIndex.count_fits`、`call_minimal`、`call_roundtrip` | 受理した件数は u16 に収まる。2 B を選ぶ場合は構成範囲に u8 で表せない番号が存在する。事前検証済みの番号は選択した長さで往復する |
| FORMAL-INTP-37 | 選択済みハンドラの注釈読出し | `Tier2.StaticDispatch.slot_prefix`、`call_prefix` | 任意の後続列を付けても通常のスロット参照は番号・命令幅・値幅フラグ・次の注釈位置を復元し、呼出しは検証済みの番号を復元する |
| FORMAL-INTP-38 | 飽和変換とメモリ操作の識別 | `Tier2.FcHead.bulk`、`saturation`、`standalone` | メモリ操作の命令幅は 8 以下で `0x31..0x38` と交わらない。式の読出しに先頭要素をそのまま渡し、単独変換では元命令幅だけ PC が進む |
| FORMAL-INTP-39 | 式境界の継続とトラップ | `Wasm.RpnOpcode.continuation`、`Tier2.FcHead.linked_cursors`、`saturation_trap` | 34 組の継続形から元の終端を復元できる。完了列の PC・注釈位置・SP は個別実行と一致し、変換直後の式でのトラップは累積した PC と変換後の SP を使う |

## 3. テスト検証実績と網羅状況

境界ごとの照合対象は次のとおり。

- `TEST-INTP-15`、`TEST-INTP-19`、`TEST-INTP-24..TEST-INTP-27` は関数入口と分岐先で値領域と復帰位置を照合し、`TEST-INTP-28` は AO-Bench の命令列全体で差分を追う。
- TEST-INTP-83 は [rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) で Node の WASM 検証器が受理した各入力を使う。幅超過時は [runtime_loader_test_spec.md](docs/qa/tier2_runtime/runtime_loader_test_spec.md) の TEST-LOAD-62 と同じ再開検査を行う。[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) で、ループ末尾より手前にある分岐表を直接コンパイルせず、基本ブロックの出口で元の PC と注釈位置を Interpreter に渡すことを確認する。対照例として関数ラベルだけがある 252 件の表で default の深さを 1 にすると、復号中に `invalid_wasm_binary` となる。
- `TEST-INTP-70..TEST-INTP-71`、`TEST-INTP-81`、`TEST-INTP-83` は命令表現・索引・注釈容量を検査する。`TEST-INTP-77` は再開位置、`TEST-INTP-79` は assert 無効構成でのコピー結果を確認する。
- `TEST-INTP-84..TEST-INTP-88` は評価順、継続の発行、単歩停止位置、trap コードをそれぞれ観測する。

- **継続渡しディスパッチと2本の独立値領域 (TEST-INTP-01..TEST-INTP-14)**: 実行状態の 3 引数とカーソル `rel`、共有オペランド領域のアンダー／オーバーフロー、ローカル値領域上の再帰呼出し、戻り値、値領域の容量独立性。CallFrameは固定CallStack上の呼出し記述子であり、制御ブロック用の実行時フレーム配列は持たない。
- **命令実行とロード済みモジュール (TEST-INTP-06, TEST-INTP-09)**: 命令別handlerの継続ディスパッチ、境界復帰、Loaderによる即値プール構築と実行時の順次消費。
- **LOOP後方分岐のyield境界 (TEST-INTP-76)**: 共有しきい値へ達したときにyieldし、再開後に実行を完了すること。
- **静的分岐先のstack復元 (TEST-INTP-82)**: 分岐先indexとPCを照合し、Loader注釈のstack baseへ復元して結果wordを保つこと。
- **分岐とスタック復元**　[branch.test.ts](experiments/tssim/tests/branch.test.ts) に Python のブロック脱出例と多段分岐・値選択例を移行した。旧例の異なる型を混在させた分岐表は廃止した。TEST-INTP-22 は手順から算出した 10 バイトの注釈と停止位置を照合し、1 語重なる i64 の移動を検査する。TEST-INTP-96 は真側で中間値だけを除去し、偽側で条件より下の全語を保存することも検査する。Node の WASM 実行結果と Interpreter・JIT 設定の RPN 有無を比較する。個々の命令が JIT で実行されたことまでは確認しない。
- **i64全演算 & メモリアクセス (TEST-INTP-30..TEST-INTP-43)**: 64bit算術・シフト・ビットカウント・境界外トラップ。
- **LOOP後方分岐の協調yield (TEST-INTP-50..TEST-INTP-51)**: Interpreter設定の回数しきい値に達した時だけyield statusをRuntimeEngineへ返す。
- **デバッグ構成 (TEST-INTP-60..TEST-INTP-62, TEST-INTP-65)**: インタープリタ専用構成、ブレークポイント停止、およびアタッチ中のJIT不使用。

### native constの容量境界と原因の識別

拒否時はnative C ABIのstatusがtrap、原因が`OPERAND_STACK_CAPACITY`、停止PCがconstの位置、stackサイズが操作前と一致することを確認する。物理128 wordを個別sentinelで埋め、全wordを操作前後で比較する。wide constの片側だけの書込みと、利用可能容量の外側への書込みを検出する。

Native低位ABI入口も即値を実行時にデコードしない。即値を使う試験はLoaderと同じ形式の32bit値プールを明示的に渡す。切れた即値を含む不正WASMはロード時に拒否し、実行時のフォールバックデコーダでは扱わない。

旧ホスト実行環境（Clang 21.1.8）での初期検証では、容量不足の12組がFAIL、正常・負例など19件がPASSとなった。4 constハンドラのpush失敗を具体容量trapへ分離して再検証した結果、31件PASS、FAIL 0件、SKIP 0件を確認した。

同じ20容量境界と10負例をstandalone C ABIのハーネスから実行し、AddressSanitizerとUndefinedBehaviorSanitizerの検出なしを確認した。LeakSanitizerは実行環境のprocess検査制約により動作しないため、この確認では無効にした。

### Interpreter試験の観測とケース対応

TEST-INTP-01 は TS の意味論を検査する。TEST-INTP-02 と TEST-INTP-03 のネイティブ 4 引数 ABI、戻り値の型、末尾呼出し、スタック使用量は製品 C++ での検証待ちである。対象機のレジスタ割当と性能は実機で検証する。
関数名の旧番号が異なる要求を指していた試験は、実際に観測する内容へ名称と対応を修正した。

| 要求・対象 | 独立した期待値と観測 |
| :--- | :--- |
| TEST-INTP-01 の参照ハンドラ | `global.get 0` と `global.set 1` はそれぞれ既定構成で命令 2 バイト、注釈 2 バイト。入口からの `(ip, sp, rel)` の差分は順に `(2, 1, 2)`、`(4, 0, 4)`。SP は語数で数える。障害 PC は入口 + 4 であり、連続実行でも同じ理由と先行書込みを確認する |
| TEST-INTP-72 の静的遷移先 | 入力 WASM の命令配置からループ先頭、条件の各遷移先、対応する `end` の直後を求める。結果なし・i32・i64 の各例で遷移先と結果語数を照合する。[branch.test.ts](experiments/tssim/tests/branch.test.ts) で分岐、[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) で逐次ループ進入を確認する。[Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の `Branch.block_entry` は解決済みの番号を前提に入口の PC と注釈位置を示す。実行時の制御フレーム、命令列の再走査、バイトごとの制御表が不要なことは実装ごとにコードで確認する |
| TEST-INTP-73の混在幅フレーム | 混在型のローカルオフセット表とWASM型、引数の生ワード数、フレームのワード数と関数結果42を比較する |
| ラベルアリティによる広幅結果の保存 | i64、f32、f64のblockからの分岐結果42、1.5、2.5を比較する。関数呼出し記述子の分離を扱うTEST-INTP-18の証拠へ読み替えない |
| TEST-INTP-18, TEST-INTP-75の記述子とlocal領域 | TS では 1 語の両番号、参照先の同一性と基点を照合する。Native の物理サイズと配置は対象 ABI のビルドで確認する |
| 命令のTrap原因 | 対象呼出しだけの`AssertionError`を捕捉し、外側で`UNREACHABLE`、`MEMORY_OUT_OF_BOUNDS`、`INTEGER_DIVIDE_BY_ZERO`、`INVALID_CONVERSION`を比較する。境界外メモリアクセスでは全メモリの不変も比較する |
| TEST-INTP-74のlocal容量 | i32のみの8フレームは結果7を返し、f64を追加した8フレームは既存native入口から`LOCAL_STACK_CAPACITY`を返す。任意の内部assertを容量Trapの代替にしない |

この対応表は既存の実行入口と試験の観測対象を示す。
TEST-INTP-03の全handler/JIT戻り型比較や、TEST-INTP-04のJIT復帰は上記の補助試験で代替せず、対応するABI試験とJIT試験の範囲で確認する。

### 呼出しと整数演算の移行範囲

[core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts) は再帰と呼出し元の値、間接呼出しの選択、整数演算を Node.js の WebAssembly と比較する。TEST-INTP-14 は 4 語中 3 語を使って呼び出し、保持した 99 と戻り値 42 の和を確認する。幅別のストアは対象外のバイトも照合する。

TEST-INTP-78 の型不一致は [Indirect.lean](experiments/lean4/Fireball/Tier2/Interpreter/Indirect.lean) の `resolveCallIndirect` が返す `.trapType` に対応する。TS では [execution_context.ts](experiments/tssim/src/tier2_runtime/execution_context.ts) の `TRAP_INDIRECT_TYPE`（10）を期待する。[runtime_logging.md](docs/components/tier2_runtime/runtime_logging.md) の診断 ID `0x0308` と障害 PC はログから別に照合する。

[handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) の TEST-INTP-78 は、同じテーブル要素の import 関数に対して、結果を i32 と期待すると呼出し 0 回、復旧後に実際の i64 と一致させると 1 回で 42 が返ることを確認する。ゲスト関数では引数の型・幅・個数、結果の型・個数を変えた 5 ケースで Global が 0 のまま保たれ、復旧後に同じ本体を直接呼ぶと 1 になることを確認する。TEST-INTP-95 で拒否理由と状態保存を照合する。これらは TS 参照実装の検証範囲であり、ネイティブ実装の確認は別途必要となる。

## 4. 未検証・スコープ外

- f32/f64 の全入力は網羅しない。飽和変換の境界での JIT 実行は [wasm_instruction_set_test_spec.md](docs/qa/specs/wasm_instruction_set_test_spec.md) の TEST-WASM-64 を参照する。
- 上記const境界試験は全opcodeの容量超過、全即値、全呼出し履歴を網羅しない。JITを含む深いstackの回帰は[`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md)のTEST-JITR-61を参照する。
