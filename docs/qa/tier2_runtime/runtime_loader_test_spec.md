# WASMローダ テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)

参照実装は [module.ts](experiments/tssim/src/tier2_runtime/wasm/module.ts) と [vsoc.ts](experiments/tssim/src/tier2_runtime/vsoc.ts) である。

ROM上WASM32バイナリのゼロコピー索引化（`ModuleView`）、V1〜V6軽量検証、バンプアロケータのトランザクショナルロールバック、ROM 名の直接比較によるインポート解決およびシンボル検索、ファイル内データ位置からのデコード値逆引きを検証する。
Element/Data初期化定義を個別配列へ展開せず、パース時検証と起動時適用をcallbackによる2段階ストリーム処理で行うことも検証対象とする。
各セクションの定義登録をパースイベントコールバック経由で行い、パーサ本体が保持用配列を直接管理しないことも検証対象とする。
TS は識別子のバイト位置と長さを保持し、名前の照合時に入力バイナリを参照する。

## 2. テストケース一覧

### 軽量検証 (runtime_loader.md (Validation))
<!-- traceability: {LightweightVerifier} {LoaderRollbackOnFailure} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOAD-01 | V1 マジックナンバー | 先頭4バイトが`\0asm`でない | `prepare(binary)` | 不正なバイナリとして拒否 | runtime_loader.md (Validation) (V1) |
| TEST-LOAD-02 | V2 バージョン | バージョンが`1`以外 | 同上 | reject | runtime_loader.md (Validation) (V2) |
| TEST-LOAD-03 | V3 セクション境界 | セクションsizeがバイナリ末尾を超える | 同上 | reject | runtime_loader.md (Validation) (V3) |
| TEST-LOAD-04 | V4 セクション順 | 非Customセクションが降順・重複 | 同上 | reject（Customセクション(ID=0)のみ順序制約の例外） | runtime_loader.md (Validation) (V4) |
| TEST-LOAD-05 | V5 インポート/エクスポート型整合 | 関数宣言のtype_idxがTypeセクション範囲外 | 同上 | reject | runtime_loader.md (Validation) (V5) |
| TEST-LOAD-06 | V6 メモリセクション境界 | 初期ページ数が `FB_CONF_MAX_WASM_PAGES` を超える | 同上 | reject | runtime_loader.md (Validation) (V6) |
| TEST-LOAD-07 | ロード失敗時の確保位置の復元 | 検証失敗、容量超過、インポート解決失敗、start トラップ | 失敗前後の確保位置と次の成功時の配置を確認 | グローバル値・自己定義テーブルの確保が 1 バイト不足する場合も失敗分は枠と領域を消費せず、旧モジュールを実行できる | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts)、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |

### ゼロコピー索引化
<!-- traceability: {META_BinarySearch} {ZeroCopyIndexing} {GOTCHA-LOAD-02} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOAD-10 | セクション内容をRAMへコピーしない | 正常なバイナリ | パース後、`section_view`の実装を確認 | 開始オフセットとサイズのみを保持し、内容の複製を持たない | 「Zero-Copy Indexing」, `ZeroCopyIndexing`、[rom_indexing.test.ts](experiments/tssim/tests/rom_indexing.test.ts) の `ROM indexing`、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) の `TEST-LOAD-40..44` |
| TEST-LOAD-11 | エクスポート名はROM参照 | エクスポート名を持つバイナリ | TEST-LOAD-54 と同じ公開名の範囲を確認 | 文字列はROM上の`string_view`相当であり、RAMコピーがない | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts#L213) |
| TEST-LOAD-12 | 公開名と関数番号の対応 | 2 関数に対し別名を含む 3 件の export を定義する | 関数番号を固定し、export の宣言順だけを変えて各名前を検索する | 各名前が常に指定した関数番号に解決される | 「シンボル検索」 |
| TEST-LOAD-13 | 公開名の二分探索 | 宣言順を変えた Export | `lookup_export(name)` | 配列の位置にかかわらず元の関数番号を返す | 「シンボル検索」, `{META_AccessDictionary}`, `META_BinarySearch` |
| TEST-LOAD-14 | 関数アクセサの遅延デコード | 任意の関数 | `get_function(idx).get_code_stream()` | localsベクタ宣言をスキップした実行本体ストリームを返す | function_accessor |
| TEST-LOAD-15 | グローバルアクセサ | 任意のグローバル変数宣言 | `get_global(idx).get_metadata()` | (valtype, mutable)を正しく返す | global_accessor |
| TEST-LOAD-16 | Element/Data初期化のストリーム処理 | ElementまたはDataセグメントを持つ正常なバイナリ | パース後に起動時初期化を実行 | 別ランタイムの登録とテーブル指定を拒否する。start から提供元を経由した呼出しは重複する最後の定義を読み、失敗後は元の関数を呼べる。成功時は再エクスポート先まで同じ実体を共有する。借用テーブルのスロットを二重確保せず、個別セグメント配列を生成せず、各定義がcallback経由でテーブルまたはメモリへ適用される。`global.get`のオフセットは起動時のグローバル値で解決される | `runtime_loader.md`「Element/Data初期化の2段階ストリーム処理」、`GOTCHA-LOAD-02` |

### 複数モジュール・インポート解決
<!-- traceability: {MultiModule_Support} {ZeroCopyIndexing} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOAD-20 | 未解決インポートは実行不可状態 | インポートを持つモジュールをprepare（依存先未登録） | 事前検査、ロード、登録結果を確認 | 未解決のまま実行対象として公開しない | - |
| TEST-LOAD-21 | インポート解決 | 依存モジュールが先に登録済み | `resolve_imports(module)` | 提供元の Export を二分探索し、公開名・種別と型の一致を確認して結合する。テーブルインポート時は宣言下限・上限互換性を確認し、実テーブル長で Element 境界を検査して提供元テーブルを共有する | resolve-imports |
| TEST-LOAD-22 | シンボル未発見での解決失敗 | 依存モジュールに該当エクスポートがない | `resolve_imports` | リンクを拒否する（`{MultiModule_Support}`）。候補を公開せず、途中の結合を残さない | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-23 | インポート/エクスポートの型シグネチャ不一致 | 型が異なる同名エクスポート | 同上 | パラメータ・結果の型と個数を照合して拒否する。候補を公開せず、途中の結合を残さない | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-24 | モジュール登録数上限 | `FB_CONF_MAX_MODULES`（既定4）到達 | 同名の提供元を再度ロード | 登録上限で拒否し、既存の登録と実行入口を保つ | runtime_loader.md (Resource Constraints) |

### 容量制約 (runtime_loader.md (Resource Constraints))
<!-- traceability: {Runtime_BumpAllocator} {GLOBAL_StrictMemoryLimit} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOAD-30 | 関数数上限 | import 関数のみ、定義関数のみ、両者の混在 | 合計を `FB_CONF_MAX_FUNCTIONS` と上限 + 1 にして prepare。プロファイラ無効時も設定の上限を確認する | 設定は 65,535 件まで。合計が設定値を超えたらメタデータ確保前に拒否し、登録枠を消費しない | runtime_loader.md (Resource Constraints) |
| TEST-LOAD-31 | エクスポート件数はアリーナ容量で決定 | 64件を超えるエクスポートを持ち、メタデータがランタイムアリーナ内に収まる | prepare | 成功し、全エクスポートを検索できる。固定件数上限はない | runtime_loader.md (Resource Constraints) |
| TEST-LOAD-32 | LEB128の5/10バイトガード | 6バイト以上のu32 LEB128、11バイト以上のu64 LEB128 | パース | 即座にパースエラー（無限ループしない） | [leb128.ts](experiments/tssim/src/tier2_runtime/wasm/leb128.ts) |
| TEST-LOAD-33 | 到達可能な経路の最大値数と最大語数 | 上限ちょうどの関数と、呼出し元の生存値を残す関数 | `return`、`unreachable`、無条件分岐の後に命令を追加し、条件分岐、外側への分岐、ループ後方辺で合流点を変える | 到達不能区間では最大高と入口判定が変わらない。到達可能な経路の上限超過と到達不能区間の不正な分岐先は拒否する。合流後の結果は元の値幅を保つ | [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md)、`StackScan.entry_fits_iff` |

### ファイル位置と名前の検索 ({META_BinarySearch})
<!-- traceability: {GOTCHA-LOAD-01} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-LOAD-40 | デコード済みエンティティの登録 | `prepare()`でWASMモジュールをロードする | 登録済みエンティティと種別を確認する | エンティティ登録が空でなく、`SECTION`、`FUNCTION`、`GLOBAL`を含む | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-41 | 開始位置の二分探索 | 入れ子の区間と隙間 | `lookup_by_file_offset(offset)` | 直前に開始した区間の終端以降では外側に遡らず該当なし | `lookup-by-file-offset` |
| TEST-LOAD-73 | 逆引きと記述子容量 | ヘッダのみ、開始位置 8・12,288 の 2 セクション、空の公開名 | 全位置と容量境界を照合 | 空なら 64 B、2 件なら 88 B で受理する。残り 87 B では使用量を復元する。空の名前でも検索できる | [Link.lean](experiments/lean4/Fireball/Tier2/Loader/Link.lean) の interval_cut、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-42 | 関数バイトコード位置からの関数アクセサ逆引き | 関数コード内オフセット | `lookup_by_file_offset(code_offset)` | 該当する `FunctionAccessor`（関数インデックス・シグネチャ）が即座に特定・返却される | - |
| TEST-LOAD-43 | データセグメント・グローバル位置の特定 | 定義グローバルと Data のあるモジュール | 初期化式とセグメントの先頭から終端まで各位置を検索 | 終端を除く各バイトで正しい種別と番号が返る。グローバル番号には import を含む | - |
| TEST-LOAD-44 | 範囲外・未定義隙間オフセットの境界処理 | ヘッダ以前またはバイナリ終端超過オフセット | `lookup_by_file_offset(invalid_offset)` | エラー/未発見（`None` / `false`）を返しクラッシュしない | 不変条件 |
| TEST-LOAD-45 | Import 宣言順 | 同じ名前の対、区切り位置が異なる対 | `find_import(module, field)` | 両成分が一致する最初の宣言だけを返す | 「名前の比較」 |
| TEST-LOAD-46 | 公開名の一意性 | 同長の異なる名前、離れて宣言した同名の関数 | ロードして検索 | 異なる名前を区別する。重複はロードを拒否して使用量を復元する | `GOTCHA-LOAD-01` |
| TEST-LOAD-47 | 不一致 | 未登録名または異なる種別 | Export を二分探索 | 該当なし | 「名前の比較」 |
| TEST-LOAD-48 | BasicBlock番号と遷移先PCの一致 | 10,000件以上のBasicBlockを持つパース済みWASMモジュール | tssimで注釈済みの遷移先indexから`module.blocks`を参照し、Native ModuleExecutionViewに検索用行・radix表がないことをABIとNative dispatch経路で確認する | 取得したブロックの`blockIndex`は指定したindexに、`headPc`は遷移先PCに一致する。Native ModuleExecutionViewへPC→block検索表を転送せず、実行中のblock indexと注釈済み遷移先で進む。WASM PCのCode section payload相対仕様とJIT PC cache keyは維持する | `{Loader_BasicBlockIndex}` |
| TEST-LOAD-51 | 到達不能な外側フレームの型ポリモーフィズム分離 | `unreachable` の後に値を要求するネストブロック | `parse(module)` | 外側フレームのunreachable状態を内側ブロックへ漏らさず、operand stack underflowとして拒否する | `runtime_loader.md` operand stack validation |
| TEST-LOAD-52 | Custom section 名のセクション境界 | 名前長がCustom sectionの残りバイト数を超える | `parse(module)` | 次セクションのバイトを名前として読まず、section bounds違反で拒否する | `runtime_loader.md` custom section bounds |
| TEST-LOAD-53 | LEB128幅とsection件数の事前検証 | 幅超過LEB128、短いsection内の巨大な型件数 | `parse(module)` | LEB128を最大幅・現在のsection終端で停止し、設定容量を構成する前に不正件数を拒否する | `runtime_loader.md`（LEB128・section bounds検証） |
| TEST-LOAD-54 | ROM 上の名前範囲 | ゼロを含む名前、合成済み文字と結合文字列 | 各範囲と検索結果を照合 | 名前を複製せず、バイト長、同長なら符号なしバイト順に並ぶ | `GOTCHA-LOAD-01` |
| TEST-LOAD-55 | 実行時作成が使うパーサーのWASMページ上限 | 初期メモリが `FB_CONF_MAX_WASM_PAGES + 1` ページ | `wasm_reader.parse(module)` | 設定上限を超える初期メモリを拒否する | `runtime_loader.md` (Resource Constraints) |
| TEST-LOAD-56 | メモリ命令の整列指定上限 | `i32.load`の整列指定がアクセス幅を超える | `parse(module)` | 4バイト指定を許可し、8バイト指定を拒否する | [WebAssembly Core・memarg検証](https://webassembly.github.io/spec/core/valid/instructions.html#valid-memarg) |
| TEST-LOAD-57 | Runtime API命令を含むtrace範囲 | `i32.const`の後ろに`i32.popcnt`を置く関数 | パース後に関数入口のブロック番号から`BasicBlock`を参照し、関数コードと範囲を比較する | `byte_span`が`i32.const`と末尾の`i32.popcnt`を含み、終端`end`を含まない。ブロックのInterpreter定数pool開始offsetが設定される | `{Loader_BasicBlockIndex}` |
| TEST-LOAD-63 | BasicBlockの分割位置と構造命令の所属 | `block`、`loop`、`if`/`else`、`0xFC`、分岐を含む関数 | Loaderの`BasicBlock` head、span、入れ子深さ、構造命令後の分岐先を確認する | `block`・`loop end`・`0xFC`では分割せず、分岐命令・`if`・`else`・`loop`入口・`block`/`if end`の規則に従ってheadを作る。`loop end`を含むblockは入れ子深さを保つ | `{Loader_BasicBlockIndex}` |
| TEST-LOAD-64 | 関数末尾と固定幅命令 | 最外の `end` の欠落・余剰バイト、`memory.size` と `memory.grow` の即値を変えた関数 | Loader で受理結果を確認する | 末尾が一致し即値が 1 バイトのゼロなら受理し、末尾不一致、非ゼロ、延長したゼロは `invalid_wasm_binary` で拒否する | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-65 | ローカル配置の表現上限 | 引数 64・65 個と、全て i64 の引数 64 個・宣言 960 個または 8128 個の関数 | 引数上限と宣言上限を変え、プレーンと RPN で配置、構成超過、3 種のローカル命令の範囲外参照を検査する | 既定では 64 引数を受理し、65 引数は上限を 65 に上げて受理する。末尾 2 語の開始位置は 2046 と 16382。プレーン注釈はそれぞれ `[0xdf, 0xfe]` と `[0xd8, 0xfe, 0x3f]`。上限超過と範囲外参照は拒否する | FORMAL-INTP-24、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-66 | 破棄・選択の語幅抽出 | 空スタック、ブロック外の値、候補不足・幅不一致、2 語の条件、到達不能区間 | プレーンと RPN の両方でロードする | 到達可能な個数・幅の違反を拒否し、Node でも型検証を通る到達不能な選択・破棄を受理する | [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-67 | グローバル数と参照先の確定 | import と定義が各 1 件のモジュール、範囲外番号、不変値への書込み、入力不足・幅違い | 8 B と 4096 B のアリーナで合計上限を検査し、プレーン・RPN で到達不能区間も復号する | 上限 1 では確保前に件数超過、2 なら import を先頭に受理する。番号 65536 は 0 に切り詰めず拒否する。不変値への書込みは常に拒否し、入力語幅は到達可能な場合のみ要求する | FORMAL-INTP-26、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-68 | 浮動小数点無効 | f64 シグネチャ、到達不能な演算・再解釈・飽和変換・定数 | DISABLED でロード後に整数モジュールをロードする | 浮動小数点は `unsupported_feature`、整数は受理 | [mac.test.ts](experiments/tssim/tests/mac.test.ts) |
| TEST-LOAD-69 | ブロック型の s33 復号 | 5 B の空型、符号付き 33 ビットの両端、2³¹、不正な第 5 バイト | 復号値と次の opcode を照合する | 上位ビットを失わず、余剰ビットの不一致と第 5 バイトの継続を拒否する | [branch.test.ts](experiments/tssim/tests/branch.test.ts) |
| TEST-LOAD-70 | 型数の事前検査 | 型数 257 と 65536 の型節、上限 0・小数・256・257・65536 および上限省略 | Loader に直接渡し、拒否時は 8 B アリーナで理由と使用量を確認する | 257 件は上限 257 で受理。構成不正と件数超過は容量不足に先立って拒否され、使用量は 0。上限省略でも 65536 件を拒否する | FORMAL-INTP-36、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-71 | 基本ブロックの共通表 | `else` を含む関数とローカル宣言を持つ次関数、RPN・JIT の各組合せ | 物理終端と通常継続先を比較し、必要容量と 1 B 不足でロード | 真側は偽側を飛び越し、物理終端は隣接入口または関数末。共通部は 12 B/件、JIT 時のみ 4 B/件追加。不足時は使用量を復元 | [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の Branch.common_size・common_roundtrip・physical_boundary・backward_iff_loop、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-72 | ループ出口表の添字と容量 | 入れ子と次関数を含む 4 ブロック・3 ループ、RPN・JIT の各組合せ | 入口の番号、終端 PC、出口ブロック、注釈位置、必要容量と 1 B 不足でのロードを確認 | JIT 時の番号は順に 1、0、なし、2。非 JIT との差は 52 B、不足時は使用量を復元。非 JIT では出口表を確保しない | [Branch.lean](experiments/lean4/Fireball/Tier2/Interpreter/Branch.lean) の Branch.LoopTable.resolve_exit・non_loop・arena_bound、[runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) |
| TEST-LOAD-58 | BasicBlock単位の導出値注釈プール構築 | 複数ブロックにLEB128即値、`br_table`、固定幅`f32.const`/`f64.const`を含む関数 | Loaderの各ブロック別pool範囲、連結順、BasicBlockの開始byte offsetを検査する | 各BasicBlockのコード範囲を個別にパースし、実行時の導出値だけを8bit-packed関数poolへブロック順に追加する。LEB128復号値は保存しない。非融合 local と global は元命令幅・値幅・語位置または番号を詰めた構成別の `packed_slot`、定数はi32=u32/i64=u64、メモリオフセットはプレーンで u32、RPN で [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 の 3 形式とする。プレーンでは `if`・`br`・`br_if`・`br_table`・`call`・`call_indirect` と非融合ローカル命令・グローバル命令を除く可変LEB128命令に u8 の幅を持ち、固定幅命令はopcodeから長さを求める。`br_table` は元命令幅の検査後、幅を保存せず先頭から通常枝数と共通の保持語数を各 1 バイトで格納し、default を含む 2 バイトの遷移先番号列を続ける。元命令幅の超過は `ERR_WASM_UNSUPPORTED_FEATURE` で拒否する。float は両構成で ROM 参照とし、RPN の要素は式内差分を持つ。`if`・`br_if`・`call`・`call_indirect` の物理的後続の入口 PC または注釈位置を意図的にずらすと構築時に検査が失敗する（TEST-INTP-27）。table index は pool に入れず、PC/注釈offset表も生成しない | `{Loader_BasicBlockIndex}`, `interpreter.md`「Interpreter注釈プール」 |

### 実装上の注意点に対応する検証
<!-- traceability: {Loader_BasicBlockIndex} {GOTCHA-LOAD-01} {GOTCHA-LOAD-02} {LoaderRollbackOnFailure} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-LOAD-01 | 名前の完全一致 | 長さや末尾だけが異なる名前 | `lookup_export(name)` | ROM のバイト列と種別が一致した場合だけ元の番号を返す | [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) |
| GOTCHA-LOAD-02 | TEST-LOAD-16 インポートメモリの初期化 | 最小0ページの宣言に現在1ページ・最大2ページのメモリを提供する。対照としてモジュール内で0ページを定義する | 定数とインポート済み不変グローバルでオフセットを指定し、末尾の内外にDataを配置する。後続セグメントだけが範囲外の場合と、拡張後に再エクスポートして別モジュールで解決する場合も試す | 提供元とゲストの両方から同じ初期化結果を読める。再インポートでは拡張後のページ数を参照し、vMMIOのマッピングは引き継がない。末尾ちょうどの空データは成功する。範囲外では先行分を含め提供元の内容を保存する。内部定義の0ページには1バイトも配置できない | ローダ設計（[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)） |
| {LoaderRollbackOnFailure} | ロード失敗時のアロケータ完全ロールバック（メモリリーク防止） | 不正なセクションまたはアリーナ容量を超える WASM バイナリ | `prepare_module` を実行 | パースまたは確保失敗時にバンプポインタがロード開始前の位置へ巻き戻される。 | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) |
| {Loader_BasicBlockIndex} | 基本ブロックメタ情報の所有と可変JIT参照の分離 | WASMモジュールをロード済み | 同じブロック番号を参照し、境界・制御情報とJIT参照をキャッシュ変更の前後で比較する | 境界・制御情報・注釈プールoffsetは不変である。`jit_cache_reference`だけはJITキャッシュの挿入・移動・退役で更新または無効化される。索引の再構築や動的確保は発生しない | [`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md), `Loader_BasicBlockIndex` |
| TEST-LOAD-59 | assert に依存しない不正バイナリの拒否 | 不正ヘッダ、短い整数・float 即値、短い memory index、不正な主命令・選択外の 0xFC 副命令、不完全な 0xFD・0xFE（完全な拡張は TEST-WASM-01〜03）、型スタック違反 | 製品では assert 無効時も検査する。TS では RPN 有無の両方で未対応命令を含む候補を読み込む | `InvalidWasm`（TS は `invalid_wasm_binary`）として拒否し、アリーナを復元する。候補を公開せず、中断中の旧ゲストは同じ PC から再開できる | `{LoaderRollbackOnFailure}`、[rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) |
| TEST-LOAD-60 | 内部契約違反の原因維持 | Loader内部で領域を確保した後に契約assertが失敗する | `parse`の内部手続きから`AssertionError`を送出する | 同じ例外を伝播し、trapへ変換せずwatermarkを復元する | `{LoaderRollbackOnFailure}` |
| TEST-LOAD-61 | 型検証表の不変性 | opcode対応表の構築完了 | 対応表の上書きを試み、その後でWASMを解析する | 書き換えを拒否し、解析に使うhandlerを維持する | `{ROMParsing}` |
| TEST-LOAD-62 | u16 BasicBlock index上限とNative PC索引の非保持 | 2 関数の合計で 65,535 件と 65,536 件の BasicBlock を生成する WASM | 両境界の番号とエラー種別を照合する。製品では Native ModuleExecutionView の配置も調べる | 65,535件を超えるblock数を`ERR_WASM_UNSUPPORTED_FEATURE`で拒否する。通常入力ではブロック番号に予約値`0xffff`を使わない。Native ModuleExecutionViewはPC index entry・radix表を保持せず、実行中のBasicBlock indexと注釈済み遷移先を使う | `{Loader_BasicBlockIndex}` |

## 3. テスト検証実績と網羅状況

TEST-LOAD-10 は TS のパースと節取得を対象とする。原本をバッファ先頭から 17 byte ずらして配置し、ID 0〜12 の各節で原本と同じバッファ、生成時の位置、長さ、逆引き区間を照合する。保持するバイナリビューは原本・注釈・ローカル位置・RPN 統計に限る。Custom と Data の各ペイロードを 32 byte から 16 KiB に増やし、アリーナ要求列と消費量が変わらないことを確認する。Uint8Array と ArrayBuffer の生成、slice、set、from を観測し、注釈生成の作業領域と区別する。起動時の Data 初期化や JS エンジン内部の割当ては含めない。

TEST-LOAD-62 は [rpn_annotations.test.ts](experiments/tssim/tests/rpn_annotations.test.ts) で検査する。Node が受理する 2 関数のうち、第 1 関数に連続した `return` を置き、第 2 関数の入口で上限に達する。65,535 件はアリーナなしで全番号の連続性を確認する。これは最小構成での収容保証を含まない。65,536 件では [interpreter_test_spec.md](docs/qa/tier2_runtime/interpreter_test_spec.md) の TEST-INTP-83 と共通の試験で、確保済み 7 バイトへの巻き戻し、`unsupported_feature` と `ignore`、登録数と中断位置の保存、旧ゲストの再開結果 42、次のロード開始位置を照合する。

[runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) §7.2 の証明と [runtime_loader.test.ts](experiments/tssim/tests/runtime_loader.test.ts) の検査を組み合わせる。従来の Python の 5 試験を次のように引き継ぐ。

| 試験対象 | 対応するケース | TS の確認範囲 |
| :--- | :--- | :--- |
| 関数番号の上限 | TEST-LOAD-30 | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で import、定義、混在の境界を検査する。上限超過後も旧関数が実行でき、次の登録番号が連続することを確認する。設定上限は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で扱う。 |
| 検証と寿命 | TEST-LOAD-01 〜 TEST-LOAD-07、TEST-LOAD-10、TEST-LOAD-14、TEST-LOAD-20 〜 TEST-LOAD-24、TEST-CFG-11 | V1〜V6、確保済み領域と次の配置、関数型と命令列、同名の提供元の差し替え、登録上限を照合する。[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で start 失敗と破棄後の登録解除を確認する。 |
| ファイル位置 | TEST-LOAD-15、TEST-LOAD-40 〜 TEST-LOAD-44 | import の後に定義した関数とグローバルの番号、即値に終了命令と同じバイトを含む初期化式、64 バイトの Data、空のバケットをまたぐ区間、範囲外と小数を検査する。 |
| 名前の索引 | TEST-LOAD-11、TEST-LOAD-12、TEST-LOAD-13、TEST-LOAD-21、TEST-LOAD-31、TEST-LOAD-45 〜 TEST-LOAD-47、TEST-LOAD-54 | 公開名の宣言順を入れ替えた 3 通りと、74 件の export、130 件の import を照合する。同長の公開名、区切り位置が異なる import、片方だけを登録した場合を含む。 |
| 実体の領域 | TEST-LOAD-07、TEST-LOAD-16 | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で実際の必要量と 1 バイト不足、自己定義と借用の差を確認する。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で別ランタイムの拒否、start 中と失敗後の参照先、成功後の共有を照合する。 |

TEST-LOAD-42 は逆引きで得る関数番号と、関数本体の型と命令列を照合する。TEST-LOAD-43 は定義グローバルの初期化式と Data セグメントをそれぞれ独立に検査する。

固定関数 import の検査では `loadWasmModule` で得た候補を、出力配列を渡さずに `VsocRuntime.resolveImports` で検査する。登録数と旧入口は変わらない。通常の `load` は最新の登録から毎回解決する。名前が消えた場合の部分結合の破棄と、関数の並びを変えた場合の実際の呼出し結果を検査する。事前解決結果を保持する経路は設けない。

TEST-LOAD-32 は u32 と WASM の i64 即値について 5・10 バイトの終端を照合する。TEST-LOAD-52、TEST-LOAD-53 は Custom 名、UTF-8、件数とセクション終端を扱う。TEST-LOAD-60 はパース通知からのアサーションが元の例外のまま伝播し、確保位置が復元されることを確認する。

```sh
cd experiments/tssim
npm run typecheck
node --test --test-isolation=none tests/containers_vmmio_loader.test.ts tests/system_containers.test.ts tests/tier2_runtime.test.ts tests/config_observability_virq.test.ts tests/execution_context.test.ts tests/handoffs.test.ts tests/runtime_loader.test.ts
cd ../lean4
lake build Fireball.Loader Fireball.Tier2
```

### 製品実装での確認項目

以下は C++ 実装に求める観測結果である。参照実装で確認した範囲は上記に示す。

| 対象契約 | 直接観測する結果 |
| :--- | :--- |
| TEST-LOAD-01..TEST-LOAD-07 | 不正ヘッダ、section境界・順序、型・メモリ上限の拒否とアロケータwatermark復元 |
| `TEST-LOAD-10` | 型レコードの範囲、引数型・戻り型・関数コードと原本バイナリの同一所有者参照 |
| `TEST-LOAD-16` | 原本上のData/Elementセクション範囲、インポート済みimmutable globalを使う初期化、提供元とゲストのメモリ内容、テーブル状態、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の公開・失敗・再エクスポート |
| TEST-LOAD-20..TEST-LOAD-24 | 未解決状態、関数リンク、シグネチャ拒否、部分リンク防止、登録上限 |
| TEST-LOAD-30..TEST-LOAD-32 | 関数上限、64件超のexport保持、u32/u64 LEB128のバイト上限 |
| `TEST-LOAD-46` | 同長の公開名の区別と重複名の拒否 |
| TEST-LOAD-48, TEST-LOAD-57, TEST-LOAD-58, TEST-LOAD-63 | 大規模BasicBlock索引、Runtime API命令を含むtrace範囲、BasicBlock単位のLEB128プール、分割位置・構造命令所属 |
| TEST-LOAD-51..TEST-LOAD-53、TEST-LOAD-55..TEST-LOAD-56 | 到達不能時の型検証、Custom名境界、LEB128/件数、メモリページ・整列上限 |
| TEST-LOAD-59..TEST-LOAD-60 | assert無効時の検証trapと内部assertの原因維持・watermark復元 |
| `TEST-LOAD-61` | 不変のopcode対応表の上書き拒否と解析結果 |

## 4. 未検証・スコープ外

- 物理ROM配置・`std::span<const uint8_t>`のメモリレイアウト詳細。
- `experiments/lean4/` で扱う構文復号・検証規則の形式証明そのもの。
- `TEST-LOAD-49`..`TEST-LOAD-50`のJIT候補判定と非候補の観測バイパスは、[`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md) で検証する。
- 名前・ファイル位置検索の計算量、物理ROMのコピー回数、全WASM命令の完全検証は、上記の局所機能検査では証明しない。

可変LEB128命令の幅は255 byte以下に限る。256 byte以上は`ERR_WASM_UNSUPPORTED_FEATURE`で拒否し、確保領域を巻き戻す。固定幅命令はopcodeから長さを求め、`br_table`はlabel countとtarget列から長さを求める。型解析は関数ごとの最大オペランド高を記録し、i64/f64を2語として数える。 <!-- traceability: {DirectBytecodeExecution} -->
