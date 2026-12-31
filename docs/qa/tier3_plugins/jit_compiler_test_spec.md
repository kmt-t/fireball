# JITコンパイラ (コード生成コア) テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)

本書の論理コード生成受け入れ条件は、[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の契約と参照実装テストで確認する。Arm Cortex-M33（STM32C562 / ARMv8-M）の物理 ABI、命令列、ヘッダサイズ・オフセット、メモリ保護、物理配置はすべて TBD であり、本書で物理受け入れ条件を定めない。

三つのアセンブリsourceから生成するPIC stencilとtrace単位のネイティブコード生成、Runtime APIのJIT内呼出し、Interpreter/JITのentry signature、共有オペランドスタックの不変条件、JITトレースヘッダ、`code_offset`のバイト単位表現、位置独立性（`{PositionIndependentCode}`）を検証する。

## 2. テストケース一覧
<!-- traceability: {StencilLinkRelocation} -->

### build-time stencil compiler ({JIT_AssemblyStencilCodegen})
<!-- traceability: {JIT_AssemblyStencilCodegen} {StencilLinkRelocation} {PositionIndependentCode} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-01 | build-time raw stencilによるfall-through trace composition | 単純な直線コード（`i32.const`→`i32.add`等） | ビルド時ステンシル生成器で操作・入口・共通コードのステンシルを生成し、trace compilerでtraceを組み立てる。生成headerと共有library依存を調べる | trace bodyはassembly entryとoperation本体を一つの直列blobへ配置し、成功接続slotを後続stencilで置換する。通常経路はfall-throughし、命令間call/jumpや操作ごとのエピローグがない。WASM数値即値とlocal offsetはコードへ直接埋め込む。定数poolはtraceごとのheader相対参照1個とcompact Runtime API recordを置き、Interpreter注釈bytesやノードごとのheader参照を複製しない。実行時codegen、次WASM opcode fetch、operation dispatch、未解決relocationはない | `{JIT_AssemblyStencilCodegen}`, `{PositionIndependentCode}` |
| TEST-JITC-02 | 直接stencilを持たないopcodeのAPI実行 | Loaderが受理したWASM opcodeのうち直接演算stencilを持たない命令と、その後続に直接stencilを持つ命令がある | 連続traceを生成・実行し、Runtime API呼出しと後続演算を観測する | 対象opcodeをJIT Runtime API stencilで処理し、APIが`true`を返すと同じJIT traceの後続operationを実行する | `{JIT_RuntimeAPI}` |
| TEST-JITC-03 | 生成trace本体の演算意味論 | 算術・ビット演算・ローカル操作を含むtrace | build-time生成したassembly stencilをtraceへ連結し、参照handler経由なしで実行する | 生成コードの演算結果、値の配置、境界での状態同期がWASM意味論と一致する | `jit_compiler.md` |
| TEST-JITC-63 | trace codeへの数値即値埋め込みとcompact constant pool | 4-byte/8-byte即値を持つtraceとRuntime APIを呼ぶtrace | 対象traceをC++ native compiler経由で生成し、完成native codeの即値、poolのrecord境界、trace単位header参照、終端annotation offsetを確認する | `i32/f32/i64/f64.const`と即値演算の固定値はtrace compile時に命令へ埋め込む。Runtime API recordはu8 API slot、u8 immediate count、u8 payload byte span、u32 `code_ip_t` source IP、型付きimmediate payloadを持つ。pool先頭にはtraceごとに一つの4-byte相対参照を置き、終端recordにInterpreter annotation byte offsetを一度だけ置く。Interpreter注釈の複製、ノードごとのheader参照、pool末尾参照を置かない。operation間継続deltaはなく、success pathはfall-throughし、template内分岐は配置後位置へ再配置する | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITC-64 | Clang-WASM `local.get, local.get, i32.*` の結果 | 空スタックから始まる2つのi32 local readと整数二項演算を含むtrace | 加算・減算・乗算・ビット演算・比較を含むtraceを生成して実行する。index 7より大きいlocal offsetも含める。 | 各演算結果がWASMの32ビット意味と一致し、trace compilerは論理indexではなく型とcompact offsetに基づいて、各命令を1つのステンシルへlowerする（命令列の融合はしない）。比較演算はWASMの符号付き・符号なし規則に一致する | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITC-65 | 短距離オフセットのローカルを命令エンコーダでtrace化 | コンパクトオフセット範囲の局所を含み、i32/i64/f32/f64ローカルを読み書きするtrace | Loaderが前計算した型とオフセット表を入力し、index 0〜15の生成body、全raw wordの状態、JIT Runtime API tableのopcode slotを確認する | `local.get` / `local.set` / `local.tee` はoperation・WASM型に対応するstencilへlowerし、命令エンコーダがlocal indexをcompact word offsetへ解決してnative instructionへ直接書き込む。offset別stencil variant、実行時`rel`読出し、local Runtime APIを使わない。JIT Runtime API tableのopcode `0x20`〜`0x22`は未登録である。共有スタックとローカル領域のword順序・副作用がInterpreter意味論と一致する | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITC-66 | 局所数 17・32・33・256 のtraceと長距離オフセットのencode | 関数の局所数が17・32・33・256で、短距離オフセット範囲を超える局所を読み書きするtrace | 各局所数で、最後の局所を読み書きするtraceをcompileする。差分試験で、多数の局所を含むループを基準実装と比較する | ターゲット命令エンコーダが短距離・長距離のオフセットを直接encodeし、全局所操作をtraceへコンパイルする。局所の数の上限は256（`FB_CONF_MAX_LOCALS`）とし、局所のために`rel`を進めず、Runtime APIも呼ばない（ARMv8-Mの即値幅とエンコード規則はTBD） | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITC-68 | 共通出口の生成 | 直線後続、条件分岐、途中復帰、未実行終端 | 計画と生成済み出口を Loader のブロックおよび元命令位置と比較する | 先頭は `head` がブロック番号だけを持つ。条件分岐は両方とも先頭。途中と未実行終端は `opcode` が包含ブロック・PC・注釈位置を持つ。TEST-INTP-106、TEST-INTP-107 も参照 | [jit_abi.md](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITC-69 | 連結した式の浮動小数点定数 | f32・f64 のシグナリング NaN、負のゼロ、差分 2 の加算 | ループを 10 周してトレース実行を確認する。ループ後に整数へ再解釈し元のバイト列および Node と比較する | RPN 有無で全ビットが一致する。カウンタ更新後の式で 1.25 を 10 回足して 12.5 を得る | [rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-JITC-70 | ロード・ストアのオフセット 3 形式 | 同一ループで 0・255・256 の非終端ストアとロード、10 周目だけ範囲外になるストア | JIT トレース実行を確認し、正常時は Node と比較、異常時は PC と書込み済みの 2 箇所を検査する | 正常時の結果は 30。失敗時は元命令 PC でトラップし、先行書込みと前周の値を保持する | [rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-JITC-71 | 複数ブロックの直接分岐 | 深さ 0 を 5 B に延長した前方 `br` と後方 `br_if` | 10 周するループを RPN 有無の両方でコンパイルして実行する | 前方分岐で上書きを飛び越え、後方辺で反復する。トレース実行を確認し、結果は Node と同じ 20 | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-JITC-72 | 呼出し直前の引き渡し | 関数番号または型番号を 5 B で符号化した直接・間接呼出し | 関数数と型数の上限に 256・257 を独立に指定し、RPN 有無で基本ブロックの出口と反復実行を調べる | 未実行の呼出しの PC、後続注釈から該当上限に応じて 1 B または 2 B 戻った位置、呼出し元ブロック番号を保持する。トレースが実行され、結果は 42 | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-73 | 複数ブロックの `if` 走査 | 空のブロック型を 5 B に延長した `if`・`else` を含むループ | RPN 有無で 10 周し、奇数回は 1、偶数回は 3 を加える | コンパイルとトレース実行が各 1 回で、結果は Node と同じ 20 | FORMAL-INTP-33、[branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-JITC-74 | 非融合ローカル命令の語数解析と実行 | 語位置 4 と 260 に i32 を置き、5 B に延長した番号で読む | 両方の出口位置とスタック効果を調べ、各 6 回実行する | 出口の注釈位置は 43、増減 1 語、最大増加 2 語。位置 4 はトレースを実行し、位置 260 は i64 ローカル 130 個がプール上限を超えるため Interpreter で実行する。どちらも 42 を返す | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-75 | スロット注釈の独立選択 | TEST-INTP-110 と同じモジュール、引数上限 64、宣言上限 960・961、グローバル上限 4096・4097 | 各構成で RPN 有無、Interpreter と JIT を比較する | ローカル・グローバルの長さは独立に 2 B・3 B を選ぶ。全構成で Node と一致し、JIT は Runtime API を実行する | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-76 | 飽和変換から始まる融合式 | `global.get` 後に副命令番号を 5 B に延長した変換、加算、ローカル書込みを含むループ | 先頭要素、コンパイルした式数、トレース実行、結果を確認する | `0x31` から始まり、カウンタを含む 2 式をコンパイルして Node と一致する | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-77 | 連結列途中の飽和変換 | TEST-RPN-16 のループを除数 1 と 0 で実行 | 両実行でトレースの使用と語数解析・コード生成の結果を確認する | 4 式をコンパイルし、正常時は Node と一致。ゼロ除算時は元の除算 PC、SP 0、ローカル値 42 と 7 を確認する | [rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-JITC-78 | スタック効果の合成 | 7 種の消費・生成から 3 操作を選ぶ全 343 列、ローカル加算の融合有無 | 各分割で逐次 pop・push の最低・最高・最終位置と照合する。型表を参照できない状態で基本ブロックを解析する | 全分割で一致。融合前後で必要語数と増減は 0、最大増加は 2 語から 0 語になる | [Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-79 | WASM バックエンドの退避 | i32・i64・f32・f64 を未実行の call へ渡す | 計画の語数と、トレース実行後の 6 語、後続ブロックの入口値消費を確認する | 共通計画は型列を持たず、NaN のビットを含む全語と復帰位置が一致する。入口値を消費する後続は委譲する | [JitStack.lean](experiments/lean4/Fireball/Tier3/Integration/JitStack.lean)・[JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-80 | 連結と融合の操作数 | 64・65 操作、70 個の nop と積和・ローカル取得 | RPN 有無で必要操作数ちょうどと 1 操作不足を比較する | 上限 64 では 65 操作を拒否。積和と取得は上限 7 で受理し 6 では拒否する | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-81 | 生成前の容量判定 | API 16・17 件、単独定数、popcnt と 0・3 ローカル | プール、合計バイト上限、計測版の可否を照合する | 17 件は本体容量に余裕があっても拒否。単独定数は 2 B で通常版のみ成立。popcnt 例の合計上界は 45・57 B | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-82 | 再配置記録の導出 | 64 操作、固定 2 件、単独 1 操作 1 件と融合 3 操作 5 件 | 混在比を変え、即時解決・ゼロ操作・寸法超過も検査 | 最大 108 件に収まり TS は 0 件。ゼロ操作で記録が必要な形式と表現不能な予約量を拒否 | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-83 | 共用出力の分割 | 本体 2 B、プール 4 B | 境界まで書き込み、さらに 1 B を試行 | プールを保存し、合計容量を超える分割を拒否 | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-84 | Loader 区間からの走査上界 | 70 個の nop と定数、RPN 有無、計測有無 | 生成上限を変更し、出力不足で拒否する場合も確認 | 元コードと注釈の各区間に通常 3 回、計測時 4 回の上界を適用。操作上限を縮めても走査区間は変わらない | [jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-04 | Runtime API操作後もJIT traceを継続 | `i32.clz`など直接演算stencilを持たないopcodeと後続の通常演算 | traceを生成し、JIT実行回数と最終値を確認する | Runtime API tableの対応APIをJIT trace内で呼び出し、正常継続時は後続operationも同じtraceで実行する。API呼出しをInterpreterへのフォールバックとして扱わない | `{JIT_RuntimeAPI}` |
| TEST-JITC-06 | インタープリタ⇔JIT境界での共有スタック状態 | JITトレースから脱出 | 脱出時のスタックとコンテキストを確認 | 命令の後も生存するWASM値は共有オペランド領域に保持し、trace終端の`ip`と`stack_pointer`が実行位置・スタック位置に一致する。 | `{CPS_3Args}`, `TraceBoundaryInvariant` |
| TEST-JITC-07 | Runtime APIによる整数除算・剰余とWASM trap | 後続の通常演算を持つi32除算・剰余trace | 対象構成向けにコンパイルして実行し、除算結果、ゼロ除算・符号付きoverflow時のtrapと後続命令実行有無を確認する | 除算・剰余は共通Runtime API tableから対応APIを呼ぶ。通常結果では後続JIT operationへ進み、trap条件では`trap_code`を記録してtraceを終了する。trace entryは`trap_code`の非0と CPS 終了状態を読んで`false`を返す | `{JIT_RuntimeAPI}`, [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITC-08 | assembly chain dispatcherとRuntime API tableの共通配置 | 直線後続traceとRuntime API stencil | 共通コード領域、chain経路、API tableの配置と実行を確認する | 共通コード領域の固定slotにchain dispatcherが配置され、Tier 3 JITが所有する読み取り専用JIT Runtime API tableへの借用ポインタがその後ろにある。表本体をキャッシュへ複製しない。table entryはJIT Runtime API wrapperへ対応づける。Interpreter opcode handler表からAPI tableを構築しない。dispatcherは未接続時に現在traceへ戻る | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), [`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md), `{JIT_MultiBuffer_Cache}` |
| TEST-JITC-09 | trace形成上限と定数pool容量 | `FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS` 操作を含む操作列とそのRuntime API引数recordを含むtrace、および最大stack使用量を含む命令列 | C++ trace compiler で各ステンシルと合成後の操作数・本体長・再配置件数・プール長の実消費を上界と照合する。各上限ちょうどと 1 超過を検査する。stack上限内・超過の両方を実行してtrap結果を確認する | 対応命令列が`FB_CONF_JIT_MAX_TRACE_INSTRUCTIONS` operation・`FB_CONF_JIT_MAX_BODY_BYTES` byteのtrace出力領域に収まり、操作配列を確保せず、再配置記録は各生成形式と固定分から導出した Rmax 以下となる。stack overflowはJITもInterpreterと同じtrapにする。入口stack shapeを理由にコンパイルを拒否しない | `{JIT_AssemblyStencilCodegen}`, `TraceBoundaryInvariant`, [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |

### ABI規約と共有オペランドスタック
<!-- traceability: {CPS_3Args} {SharedOperandStack} {TraceBoundaryInvariant} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-10 | Interpreter/JIT entry signatureとcompact rel cursor | Runtime API recordを必要とするtraceと数値即値だけのtrace | 両エンジンの関数ポインタ型、引数、pool参照を確認する | Interpreter handlerとJIT trace entryはともに`ctx, ip*, sp*, rel*`の順で4引数を持つ。JITでは数値即値とlocal offsetを機械語へ埋め込み、recordごとにu8 slot/count/span、u32 source IP、型付きpayloadを読む。trace入口とchain先ではpool anchorの4-byte参照を保持してrecord先頭へ進み、trace exitは同じanchorからheaderを得る。終端recordが持つannotation offsetからInterpreter注釈を再参照する | `{CPS_3Args}`, [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITC-12 | 共有スタックとトレース間状態 | 直線traceとそのchain先 | trace実行前後のoperand stack、`ip`、`stack_pointer`、`rel`を確認する | WASM値は共有operand stackを正本とし、trace entry間でTOSキャッシュ同期を行わない。chain先はtarget固有pool anchorからrecord先頭を復元し、遷移先に必要なstackとframe状態を引き継ぐ | 「トレース境界とチェイニングの安全性」 |
| TEST-JITC-13 | ローカル変数アクセスの静的オフセット畳み込み | 同一関数フレーム内のローカル変数アクセス | コンパイル | ローカル領域の基底を起点とする固定オフセットとして直接アクセスされる | 「ローカル変数アクセスの静的オフセット畳み込み」`{ContextPointerRegister}` |

### JITトレースヘッダ
<!-- traceability: {CPS_3Args} {JIT_RegisterMapping} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-20 | 制御構造の入れ子とトレースヘッダ | 深さ 32・33 の関数とトラップを起こすトレース | 上限 32 で JIT 有無のロード結果と常駐ヘッダを確認 | Loader は深さ 32 を受理し 33 を拒否。ヘッダはスタック語数と連結語数を持ち、制御構造の深さを持たない | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts)、[jit_wasm32.test.ts](experiments/tssim/tests/jit_wasm32.test.ts) |
| TEST-JITC-21 | Oldest実行で物理ヘッダを保持する | 常駐traceがOldestにある | lookup前後の物理ヘッダとコードアドレスを比較する | ヘッダとアドレスは変わらない。昇格状態用のflags欄を持たない | `jit_runtime_test_spec.md` TEST-JITR-23 |
| TEST-JITC-22 | header直後から始まるtrace entry | 生成したtrace | ヘッダ直後のbody開始位置と4論理引数ABI entryを確認して実行する | header直後からassembly trace entryと操作stencilが始まり、追加のentry adapterを挟まず4論理引数ABIで実行できる。結果が一致する（ARMv8-Mの物理配置はTBD） | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITC-23 | 物理ヘッダの実行に必要な情報だけを保持 | 生成したトレース | ヘッダとcache indexを解析 | 固定headerに実行時target、配置長、スタック要件、関数相対frame depthを持ち、patch位置一覧・再配置位置表・汎用flags・variant欄を別管理で複製しない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), `{PositionIndependentCode}` |

### コードオフセット表現
<!-- traceability: {PositionIndependentCode} {JIT_MultiBuffer_Cache} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-30 | `code_offset_t` はバイト単位の `uint32_t` で保持 | エントリテーブル・トレースメタデータ | `code_offset_t` の型と表現を確認 | シフト圧縮せずバイト単位の `uint32_t` で保持する（64KB 超の拡張と ARMv8-M の配置方式は TBD） | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、[`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)「バイト単位オフセット管理」 |

### 安全性制約
<!-- traceability: {PositionIndependentCode} {MemoryBoundaryCheck} {FastAddressCheck} {JIT_RuntimeAPI} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-40 | 生成コードの位置独立性 (PIC) | 同一トレースバイナリを別のバッファ/オフセットにコピー | 実行 | 再コンパイルや外部シンボルrelocationなしで完全に同一の結果を出力する。生成objectの外部relocationはcompose時に除去する接続slotだけを指す | `{PositionIndependentCode}` |
| TEST-JITC-41 | ゲストメモリ境界チェックと副作用抑止 | メモリアクセス命令を含むトレース | 境界内外のアクセスを実行 | 範囲外アクセスはメモリ副作用前に検出され、WASM trapとなる。ARMv8-Mの命令列とアドレス検査方式はTBD | MemoryBoundaryCheck, FastAddressCheck |
| TEST-JITC-42 | キャッシュ溢れの3面ローテーション処理 | キャッシュ容量超過 | コンパイル試行 | Oldestバンクを破棄して再利用し、被チェイン元の解除を行う。逆引き処理の上限は TEST-JITR-37 に従う | 「Cache Capacity Check」 |
| TEST-JITC-43 | ホスト呼出しへの終端処理 | 0〜6 引数の import／host call で終わるトレース | 終端メタデータと呼出し回数を確認し、Interpreter 単独時の結果と比較する | 未実行の呼出し位置と引数を保持して JIT ハンドラに戻り、対応する Tier 2 CPS ハンドラで一度だけ呼び出す。関数の絶対アドレスを埋め込まない | [interpreter.md](docs/components/tier2_runtime/interpreter.md), `TEST-INTP-05` |
| TEST-JITC-44 | 境界委譲後のコンテキスト保持 | 複雑命令またはimport／host call | 境界復帰後に実行を継続 | 共有実行コンテキスト、共有オペランド領域、ローカル値領域を正本として状態が保持され、JIT専用戻り値バッファや専用オペランド領域が生成されない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) |
| TEST-JITC-45 | 複数型Runtime APIのワード配置 | `i64/f32/f64` 定数と算術命令 | JITトレースを実行 | `i64/f64` は2ワード、`f32` は1ワードで演算結果が共有オペランド領域へ保存される | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |

### トレース境界不変条件とハンドラ委譲
<!-- traceability: {TraceBoundaryInvariant} {JIT_LazyChaining} {JIT_RuntimeAPI} {ContextPointerRegister} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-JITC-50 | BasicBlock入口から持ち越すoperand stack値（任意拡張） | 有効なWASM control-flow mergeで既存stack値を消費する命令から始まるBasicBlock | 直前命令が積んだ値を残してBasicBlockへ入り、任意拡張有効時はtraceを生成・実行する（非対応時はInterpreterへ委譲） | 相対stack depthが負になるブロックはInterpreterへ安全に委譲して結果を一致させる。任意拡張を実装する場合は入口`sp`を基準に既存値を読み、正しい`sp`と結果を維持してJIT実行を続ける | `TraceBoundaryInvariant` |
| TEST-JITC-51 | 制御命令と実行境界の状態整合 | `call`, `call_indirect`, `br_table`, import／host call, `return`を含む関数 | Interpreter単独実行と、対応するJIT経路の結果・共有状態・境界理由を比較する | 条件値、結果値、stack、frame、PC、境界理由がInterpreter単独実行と一致する。呼出し意味論はInterpreter仕様に従う。JIT処理済み命令をInterpreterで再実行しない | [`interpreter.md`](docs/components/tier2_runtime/interpreter.md)「関数呼出し境界」、TraceBoundaryInvariant |
| TEST-JITC-52 | トレース境界での共有スタック位置 | JIT トレース実行終了時 | スタック内容とコンテキストを確認 | 命令の後も生存するWASM値は共有オペランド領域に保持し、trace脱出時の`ip`と`stack_pointer`が最終状態に一致する | 「共有スタック範囲不変条件」 |
| TEST-JITC-53 | 制御分岐のtrace内処理と対象外CPS境界 | 関数内`if`・`br_if`（`result_words == 0`）・`br`、および対象外（関数脱出・`result_words != 0`・`br_table`）で終わるtraceと常駐target | 条件値、stack、遷移先、2出口chainとInterpreter CPS handler呼出しを観測する | 関数内`if`・`br_if`（`result_words == 0`）と`br`はtrace内で判定・スタック調整して対象先へchainできる。対象外分岐のみInterpreter CPS handlerが一度だけ実行し、制御状態はInterpreter単独実行と一致する | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md), `TraceBoundaryInvariant` |
| TEST-JITC-54 | 共通コード領域chain dispatcher経由のtrace遷移 | 直線後続ブロックのtraceが常駐 | trace終端の相対分岐とchain targetを確認して実行 | trace末尾の相対分岐が共通コード領域のchain dispatcherを指す。dispatcherはtarget bodyへtail-jumpし、未接続なら現在traceへ戻る。JIT ハンドラ経由の進入はchainに含めない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) |
| TEST-JITC-55 | JIT対応命令と制御終端のhandler経由 | JITが対応する算術・ローカル命令、および`BR`/`BR_IF`/`BR_TABLE`等の制御終端 | 各traceの生成・実行とC++ handler呼出しを確認する | 対応命令はtrace bodyで実行され、制御終端はInterpreter handlerが一度処理する。構文終端を無条件に消去せず、条件値を一度消費し、静的branch metadataからstackと遷移先を復元する | `jit_abi.md` |
| TEST-JITC-58 | Interpreter CPS分岐時のstack巻き戻しと結果値保持 | ラベル脱出に伴うstack巻き戻しを持つ`br` / `br_if` | Interpreter単独実行と、分岐直前trace後にCPS handlerを実行する経路を比較する | 分岐opcodeはtrace外で一度だけ実行する。条件値の消費、結果値保持、stack復元、遷移先PCが一致する | 「制御フロー・コール境界の状態整合不変条件」 |
| TEST-JITC-59 | 事前計算したオフセットに従うローカルアドレス | ローカルを読み書きするブロック。i32だけのフレームと、i64ローカルを含むフレームの2通り | Loader相当のローカル表からJIT traceをコンパイルし、配列を指定して実行する | 書き込み先は各ローカルの表引き済みワードオフセットになる。混在幅のフレームではi64後のローカル位置が詰められ、未更新wordのsentinelも保持される | `{ContextPointerRegister}` |
| TEST-JITC-60 | 深い式の値順序と共有スタック範囲 | 乱数で生成した逆ポーランド式（最大深さ3〜11） | 各式をコンパイルして実行し、参照実装と比較する。実書込領域も検査する | 結果が参照実装と一致する。実書込領域は`[sp, sp + stack_words)`に収まり、`stack_words`は結果を含む生成コードの実使用量以上である。注釈 `rpnPool` からの直接コンパイル（特化形・`local.set` 融合含む）で意味論上の最大深さより小さくなることがある | TraceBoundaryInvariant, `{RPN_ExpressionEvaluation}` |
| TEST-JITC-62 | 注釈インライン RPN からの全演算直接コンパイルと trap PC 一致 | インライン RPN 式（18 種特化形、`i32.const` 先頭、`i64`/`f32`/`f64`・`0xFC 0..7`、`END`/`END_TEE`/`END_STACK`/`STACK_TAIL`、`div`/`rem` trap）を含むブロック | JIT コンパイルを実行し、`rpnSkippedBytes`・演算結果・trap 時 `sourceIp` と格納先ローカル値を確認する | 単一フラット注釈プール内のヘッダレス・インライン RPN 要素列（`PUSH_I64_S8` を含む、`has_rpn` なし）から直接コード生成し、`u8 code_bytes` 分の元バイトコードをスキップする。結果と `u8 ip_delta` による `div`/`rem` trap PC が参照経路と一致し、trap 時に終端 `local.set` の更新が起きない | `{RPN_ExpressionEvaluation}`, [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) |
| TEST-JITC-61 | 動的値を使う深い式の共有スタック順序 | 11個のローカル読出しからなる右ネスト`i32.sub`とローカル読出しのシフト連鎖 | コンパイルして実行し、結果、`stack_words`、実書込領域を確認する | 被演算子は共有スタックから正しい順序で読み込まれ、結果が参照実装と一致する。融合できない深さ11の式では`stack_words`が11語となり、全実書込が宣言範囲内に収まる | TraceBoundaryInvariant |
| TEST-JITC-57 | 共通コード区画とchain targetの有効性 | JIT cacheでtraceをlinkし、対象バンクをrotate | chain targetと共通dispatcherを確認 | 共通コードはcache rotationで保持され、無効化されたtraceを指すtargetは0に戻る。ARMv8-Mの分岐範囲とrelay方式はTBD | `jit_abi.md`, `jit_runtime.md` |

### 実装上の注意点に対応する検証
<!-- traceability: {MemoryBoundaryCheck} {FastAddressCheck} {CPS_3Args} {TraceBoundaryInvariant} {TraceExitBoolContract} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `{CPS_3Args}` | ABI probeと各生成経路のレジスタ規約 | トレース生成 | ABI probe由来の関数型と構造体offsetを確認し、assembly sourceの引数レジスタを対象ABIに照合する | assembly sourceは対象ABIの引数レジスタを明示し、Runtime API stencilは対象ABIの保存規則に従う。ABI probeは関数型と構造体offsetの一致を検証する（ARMv8-MのABIはTBD） | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)、`{JIT_RegisterMapping}` |
| {TraceBoundaryInvariant} | trace境界の共有stackと実行状態同期 | JIT trace終端 | Interpreter handlerへ復帰した状態を確認する | WASM値は既に共有スタック上にあり、`ip`と`stack_pointer`を同期する。ARMv8-Mの物理配置とポインタ更新はTBD | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)、`{CPS_3Args}` |
| {MemoryBoundaryCheck} | 境界チェック先行性と副作用ゼロ（Wrapping禁止） | メモリアクセス命令 | `addr + width - 1 >= mem_size` でトレース実行 | メモリアクセス（LDR/STR）前に範囲検査で評価され、境界外時はメモリ書き込みや値更新の副作用が一切発生せず即座にトラップテールへ分岐する。 | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)、MemoryBoundaryCheck, FastAddressCheck |
| {TraceExitBoolContract} | trace結果値とホスト関数戻り値の分離 | 残余値を持つtrace | 共通stackとInterpreter handler復帰後の値を確認する | WASM値は共有operand stackに残し、JIT traceの戻り値として返さない。論理契約は`jit_abi.md`に従い、ARMv8-Mの物理配置はTBD | [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md)、`{CPS_3Args}` |

## 3. テスト検証実績と網羅状況

生成物と実行時の観測を分ける。

- `TEST-JITC-23`、`TEST-JITC-30` はヘッダとオフセット表現、`TEST-JITC-63..TEST-JITC-66`、`TEST-JITC-68`、`TEST-JITC-69`、`TEST-JITC-70` は即値・ローカル参照・出口の生成結果を調べる。
- `TEST-JITC-12..TEST-JITC-13`、`TEST-JITC-50`、`TEST-JITC-59..TEST-JITC-61` は入口と出口で共有スタックの値順とローカル位置を照合する。
- `TEST-JITC-41`、`TEST-JITC-43..TEST-JITC-45` は境界検査と委譲前後の副作用、`TEST-JITC-54`、`TEST-JITC-57` は共通コードからの遷移先を追う。

- **TEST-JITC-01..TEST-JITC-09**: assembly stencil composition を対象とする。build-time assembly raw stencil からの trace composition と compact constant pool を検証する。即値と local offset の trace code 埋め込み、および連続 trace blob も検証対象とする。実行時codegenと次opcode fetch、operation dispatchが不在であることも確認する。さらにRuntime API stencilの継続、除算・剰余、共通chain dispatcher、trace上限を検証する。ARMv8-Mの実装と物理検証はTBDである。
- **TEST-JITC-10 (entry signatureと定数cursor)**: Interpreterの`(ctx, ip*, sp*)`とJITの`(ctx, ip*, sp*, rel*)`の関数型を照合する。WASM数値即値とlocal offsetはnative codeへ埋め込み、`rel`はRuntime API argument recordを読むときだけ進める。pool先頭のtrace単位4-byte referenceを`ctx.rel` anchorに保持し、chain先ではanchorからrecord cursorを再初期化する。終端recordのannotation offsetで関数のInterpreter注釈を再参照する。
- **TEST-JITC-20..TEST-JITC-22 (物理ヘッダ)**: `jit_trace_header`は実行に必要なtrace targetとmetadataを保持する。header直後からassembly trace entryとoperation stencilを配置し、alignment後の末尾に定数領域を置く。追加のentry adapterは置かない（物理サイズ・オフセットはARMv8-MでTBD）。
- **TEST-JITC-40 (PIC 位置独立性)**: トレースバイナリを別のメモリ領域・オフセットへコピーして再コンパイルなしで直接実行し、完全同一の演算結果を返すことを実証済み。
- **TEST-JITC-42 (3面キャッシュ代謝 & 有界アンリンク)**: 3面マルチバッファキャッシュのローテーション、破棄バンク全体の消去、および接続元・接続先の退役時の解除を TEST-JITR-142〜TEST-JITR-144 で検証する。

## 4. 未検証・スコープ外

関数脱出や`result_words != 0`の`br_if`、`br_table`、関数境界、および他の対象外境界命令はそれぞれのInterpreter CPS復帰契約に従う。TEST-JITC-51, TEST-JITC-53, TEST-JITC-55, TEST-JITC-58はtrace内分岐チェインおよび対象外命令のInterpreter CPS処理を検証する。

- TEST-JITC-22は本番C++ ABI probeと通常C ABIでコンパイルしたステンシルの関数型、header、body位置を確認する。`local_base`は`execution_context`から読み出す。異なるホストABIの検証は対応する環境で行う。ARMv8-Mの物理配置はTBDとする。

- ARMv8-Mの物理JIT仕様と実機検証はTBDであり、本書は受け入れ条件を定めない。
- 実行可能領域の保護属性の OS/MPU 実検証は対象構成確定後に追加する。APIの状態検査だけで実権限の検証済みとは扱わない。
- 別スレッドが実行中にパッチする競合履歴は本試験の対象外である。対象ランタイムは同一JIT領域の実行とパッチを直列化する。
