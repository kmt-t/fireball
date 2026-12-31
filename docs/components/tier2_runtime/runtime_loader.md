# WASMローダ コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/wasm/module.ts
     implementation: experiments/tssim/src/tier2_runtime/vsoc.ts
     test: docs/qa/tier2_runtime/runtime_loader_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {ROMParsing} {META_AccessDictionary} {META_BumpAllocator} {META_BinarySearch} -->
WASM ローダは、ROM 上の WASM32 バイナリを解析し、実行環境向けの索引構造（ModuleView）を生成する。ROM 上のデータを直接参照し、RAM への全展開を避けてメモリ消費を抑える。Element / Data の個別初期化定義は配列化しない。セクション位置から callback で逐次処理する。

**ファイル位置の逆引き**には `RadixBinaryTreeView` を使う。開始位置を基数で区切り、対象区間の件数を $n$ として $O(1) + O(\log(n+1))$ で直前の開始位置を求める。包含判定は §5.1 に従う。

**インポート名とエクスポート名の検索**では、FNV-1a 32-bit の値で候補を絞り、ROM 上の元の名前で一致を判定する。同じハッシュを持つ候補を $k$ 件、対象バケットを $n$ 件、検索名を $L$ バイトとする。ハッシュ計算、二分探索、全候補の照合を含む最悪計算量は $O(1 + L + \log(n+1) + k(1+L))$ である。これはモジュール内の索引 1 回の上限であり、提供モジュールの選択や関数型の比較は別に行う。

不正なWASMバイナリの検証失敗は`InvalidWasm`としてtrapを送出する。バイナリ検証は実行構成にかかわらず行い、ホストAPI、内部状態、所有領域の契約違反を検証trapへ変換しない。どちらの失敗でも、途中確保したアリーナはロード開始時のwatermarkへ戻す。 <!-- traceability: {LoaderRollbackOnFailure} -->

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。
vSoC (`runtime_vsoc.md`) から分解された WASM バイナリのパース・検証と、デコード値レジストリ管理を担当する。
ファイル内データ位置およびインポート/エクスポートハッシュから、RadixBinaryTreeView 索引を構築する。
ROM 上の索引構築（ModuleView）も担当する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {MultiModule_Support} {META_AccessDictionary} -->
- **`WasmLoader`**: WASMバイナリのパース、検証、およびロード済みモジュールの管理を一括して行う主要クラス。
- **`module_view`**: ROM上のバイナリデータへの参照と、構築された索引群を保持する読み取り専用の構造体。
- **`module_registry`**: ロード済みの `module_view` を名前で管理するための内部リスト。
<!-- traceability: {META_BumpAllocator} {Runtime_BumpAllocator} -->
- **`ModuleView`**: ROM上のバイナリをゼロコピーで参照するための不変インデックス構造体（`{ZeroCopyIndexing}`）。 <!-- definition: {ZeroCopyIndexing} -->
- **`BinaryStream`**: ROMデータをバイト境界・LEB128ガード付きで読み進めるストリームリーダ。
- **`code_section_payload_file_offset`**: `ModuleView` が保持するCode section payloadの先頭ファイル位置（section IDとpayload lengthの後）。命令のファイル位置からこの値を引いた差分をCode section相対PC（`{WasmCodeSectionPC}`）とする。 <!-- definition: {WasmCodeSectionPC} -->
- **`entity_offset_storage` (`ReadOnlyRadixBinaryTreeStorage`)**: ファイル内のバイト位置（開始オフセット）をキーとしてデコード済みエンティティへ $O(1) + O(\log n)$ でマッピングする基数2進木索引。検索時だけviewを借用する。
- **`import_storage` / `export_storage` (`ReadOnlyRadixBinaryTreeStorage`)**: シンボル名（インポート名・エクスポート名）のハッシュ値をキーとして同じ値を持つ候補範囲を絞る基数2進木索引。検索時だけviewを借用する。
- **`module.blocks`（`{Loader_BasicBlockIndex}`）**: <!-- definition: {Loader_BasicBlockIndex} -->
  - **基本ブロック分割規則**: `br`・`br_if`・`br_table`・`return`・`block`/`if` の `end` で分割する。`br`・`br_if` は深さを、`br_table` は default までを復号した直後の PC を所属ブロックの終端とする。いずれも元命令幅は 255 バイト以下であることを検査し、走査にはこの終端を使う。`call`・`call_indirect` は全即値の復号直後をブロック終端とし、そこから復帰先ブロックを始める。復帰先の `entry_stack_words` は呼出し元のオペランド基点から数え、引数と間接呼出しのテーブル添字を消費した後の生存語数に、結果語数を加えた値とする。`if`・`else` の各本体も命令の次から始める。`block`・`loop`・`if` のブロック型は符号付き 33 ビットの LEB128 として読み、5 バイト目は下位 5 ビットの最上位を符号とし、上位の余剰ビットが符号拡張に一致することを検査する。`loop` の `end`、および `0xFC` プレフィックス命令では分割しない。
  - 関数本体は最外の `end` が宣言範囲の最終バイトにある場合に限り受理する。欠落と後続バイトを拒否する。単一メモリ構成の `memory.size` と `memory.grow` は即値を 1 バイトの `0x00` に限定し、実行時の固定幅 2 バイトと一致させる。複数バイトに延長したゼロも拒否する。
  - [system_config.md](docs/components/tier1_core/system_config.md) §3.3.9 を適用する。Loader を直接使う場合も同じ条件を検査する。型節では各関数型の引数個数を型列の確保前に、コード節では宣言ローカルの累計を展開前にそれぞれの上限と照合する。`local.get`、`local.set`、`local.tee` の番号が引数と宣言ローカルの合計以上なら、プレーン・RPN 共通の復号時に拒否する（TEST-LOAD-65）。配置の確定後、非融合のローカル命令には [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §3.3 の `packed_slot` を出力する。
  - **共通メタデータ**　ブロック表は 4 B 境界から始め、1 件 12 B とする。先頭から順に `head_pc`（コード節基点からのバイト位置、u32）、`interpreter_rel`（関数内の注釈開始位置、u32）、`entry_stack_words`（入口のオペランド語数、u16）、`next_block_index`（通常継続先、u16、なしは `0xffff`）を置く。ブロック番号はモジュール内の配列添字、所属関数はロード時の走査対象または実行中の関数、命令アドレスはコード節基点と `head_pc` の和から得る。入口高さの表現範囲を超えたらロードを拒否する。
  - **JIT 専用領域**　JIT 有効時のみ、共通表と同じ添字の補助表に可変の `jit_cache_reference`（整列込み 2 B）と `loop_index`（u16）を置く。参照は [jit_abi.md](docs/components/tier2_runtime/jit_abi.md) の `FB_NATIVE_JIT_NO_TRACE_UNOBSERVED`、ループ番号は「なし」を示す `0xffff` で初期化する。制御構造の入れ子は Loader が `FB_CONF_MAX_NESTING_DEPTH` と照合し、深さはロード後に保存しない。
  - **ループ出口表**　JIT 有効時は `loop` に対応する `end` の出現順にモジュール内の別配列へ追記し、その添字をループ入口の `loop_index` に設定する。各レコードは `end` の PC（u32）、その直後の注釈位置（u32）、出口命令を含むブロック番号（u16）、整列用 2 B の計 12 B とする。出口番号は次命令が別のループ入口なら分割後に確定する。注釈位置は関数ごとに RPN 融合後の位置へ変換する。非ループの番号は初期値を保つ。
  - **表の容量**　ブロック数 N、ループ数 L に対し、非 JIT は 12N B、JIT は共通表・補助表・出口表の合計で (16N + 12L) B とする。各 `loop` は異なるブロックの先頭にあるので L ≤ N ≤ 65,535 となり、有効な出口表の添字は予約値に達しない。旧配置の 28N B との差は 12(N − L) B となる（TEST-LOAD-72）。この差は表だけの容量を示す。後続領域の整列はアリーナ配置時に別途計上する。
  - **走査区間**　同一関数のブロックは元コード順に並ぶ。各ブロックの元コードと注釈は入口から物理的に次の入口までの半開区間であり、最終ブロックは関数末と注釈列末までとする。終端 PC は物理的な次の入口 PC と関数末の小さい方とし、次の入口がなければ関数末とする。次関数のヘッダやローカル宣言は含めない。ループ全体を走査する場合は対応する `end` の直後とその注釈直後を使う。注釈位置には RPN 融合後の座標を使い、注釈長 0 も許す。論理的な後続が離れている場合もこの境界は変わらない。
  - **ブロック遷移**　Loader は `call`・`call_indirect`・`if`・`br_if` でブロックを区切り、元のブロックの `next_block_index` に直後のブロック番号を設定する。後続の入口 PC は各命令の PC に元命令幅を加えた位置、入口の注釈位置は [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) の各レコードの直後とする。Loader は RPN 融合後の注釈位置を確定した時点で、後続が同一関数の隣接ブロックであること、入口 PC が元命令直後のブロック終端に一致すること、入口の注釈位置が元の位置から `br_if` で 3 B、`if` で 2 B、呼出しでは関数数上限または型数上限に応じた注釈長だけ先にあることを検査する。不一致は Loader の内部エラーとする。`else` では真側の終端ブロックを対応する `if` のロード時フレームに記録し、`if` の偽側の遷移先を `else` 直後に設定する。対応する `end` で真側の終端ブロックの `next_block_index` を `end` 直後に設定する。`else` がなければ `if` の偽側が `end` 直後を指す。`block`・`if` を閉じる `end` の直後は通常継続先とする。`loop` を閉じる `end` 自体では分割せず、次命令が別のループ入口ならその境界で分割する。関数末尾に通常継続先はない。Native 実行は通常継続先または注釈の遷移先番号から BasicBlock を解決し、PC の一致を確認して `current_block` に参照を保持する。復帰用の `return_block_index` を含む CallFrame の配置は [`interpreter.md`](docs/components/tier2_runtime/interpreter.md) に従う。PC 検索表や JIT 用 Radix 表は持たない。

命令幅・スタック効果復号の opcode 対応表は読み取り専用の固定表とする。WASM 原本コード・型・名前は借用参照とし、ローカル配置と定数はメタデータアリーナへ確保して実行時状態と分離する。 <!-- traceability: {ROMParsing} {META_BumpAllocator} -->

### 3.2 内部ブロック図
<!-- traceability: {META_BumpAllocator} {Runtime_BumpAllocator} -->
```mermaid
flowchart TD
    subgraph WasmLoader_Component
        Loader[WasmLoader]
        Registry[module_registry]
        RadixTree[RadixBinaryTreeView Offset Index]
        SymbolTree[RadixBinaryTreeView Hash Symbol Index]
    end

    subgraph Memory
        ROM[Wasm ROM Binary]
        Alloc["bump_allocator (親ランタイム所有)"]
    end

    Loader -- holds reference --> Alloc
    Loader -- manages --> Registry
    Registry -- holds --> View[module_view]
    View -- indexed by --> SymbolTree
    View -- refers to --> ROM
```

### 3.3 主要なクラス・構造体・配列・定数
<!-- traceability: {MultiModule_Support} {Runtime_BumpAllocator} -->

#### WASMローダ（WasmLoader）クラス
依存関係（親ランタイムの専用バンプアロケータ等）とモジュール構築をカプセル化する。

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 作業用アロケータ | 親ランタイムから渡される専用バンプアロケータ。索引構築時のシステムコンテナストレージ領域を切り出す。 | 構造体への参照 | `bump_allocator` (非所有) |
| モジュール索引 | ロード済みモジュールを保持・管理するための参照。 | オブジェクト参照 | `module_registry` |

#### モジュールビュー（module_view）
<!-- traceability: {ROMParsing} -->
ROM上のバイナリデータに対する「窓」として機能し、WIT上では `wasm-module-view` リソースとして定義される。
データをRAM上に展開するのではなく、必要な時に必要な情報（セクション、関数ボディ、グローバル）へアクセスするためのアクセサを提供する。
これにより、RAM消費を最小限に抑えつつ、クライアントに対しては型安全なインターフェースを提供する。

- **セクション索引**: WASM標準セクション（Type, Import, Code等）のオフセットとサイズをキャッシュする。
- **パースイベントコールバック**: Type、Import、Table、Memory、Global、Export、Function、Startの各定義は、セクションパーサが直接モジュール配列を操作せず、固定のパースイベントコールバックへ通知する。コールバック受信側が保持対象を選択できるため、保持不要な可変長定義を配列化しない。
- **メタデータの遅延参照**: `Function` 以外の可変長メタデータ本体（型列、Element の関数列、Data のバイト列等）は展開せず、ROM上の `offset/size` と、解決に必要な LEB128 数値（`kind`、`index`、`type_index`、件数等）だけを先読みする。必要時に `BinaryStream` でその範囲を読む。Import/Export は名前を保持せず、Import は外部名範囲と `kind/type_index`、Export は公開名範囲と `kind/index` を持つ。
- **Element/Data初期化のストリーム処理**: ElementセクションとDataセクションは個別エントリの配列を保持せず、ROM上のセクション位置とサイズだけを保持する。パース時は検証callbackへエントリを逐次渡す。起動時は適用callbackへエントリを逐次渡す。`global.get`を含む初期化式は起動時の実値で解決する。
- **シンボル検索**: エクスポート名ハッシュからインデックスへの高速な引き当て（`export_storage`から借用view）を提供する。

#### バイナリストリーム（BinaryStream）
<!-- traceability: {ROMParsing} -->
ROM上のデータストリームを管理し、LEB128可変長整数やプリミティブ型の読み出しを提供するユーティリティクラス。
ROM上の読み取り専用バイト列を `std::span<const std::uint8_t>` とバイトオフセットカーソルで保持し、`NDEBUG` の有無に依存しない実行時の境界チェックを行う。

| 機能 | 説明 |
| :--- | :--- |
| `read_u8/u16/u32/u64` | 固定長符号なし整数の読み出し（カーソルが進む） |
| `read_s8/s16/s32/s64` | 固定長符号あり整数の読み出し |
| `read_leb128_u32/s32` | 可変長整数 (LEB128) のデコード（最大 5 バイト制限。超過時またはストリーム終端時は即時パースエラー） |
| `read_leb128_u64/s64` | 64bit 可変長整数 (LEB128) のデコード（最大 10 バイト制限。超過時は即時パースエラー） |
| `read_bytes` | 指定バイト数の読み取り専用バイト列ビューを返す |
| `remaining` | ストリームの残量チェック |

#### 関数アクセサ（function_accessor）
<!-- traceability: {ROMParsing} -->
関数の詳細情報へアクセスするための一時的なプロキシオブジェクト。WIT上では `wasm-function-accessor` リソースとして定義される。
メソッド呼び出し時にROM上のデータをデコードして値を返す。

| 項目名（プロパティ） | 機能と役割 | 型分類 |
| :--- | :--- | :--- |
| `get_type_index` | 関数の型定義へのインデックス | デコードメソッド |
| `get_locals_stream` | 関数のローカル変数定義のイテレータ（ストリーム） | デコードメソッド |
| `get_code_stream` | 関数の実行本体（バイトコード）のストリーム | デコードメソッド |

#### グローバルアクセサ（global_accessor）
<!-- traceability: {ROMParsing} -->
グローバル変数の定義情報へアクセスするための一時的なプロキシオブジェクト。WIT上では `wasm-global-accessor` リソースとして定義される。

| 項目名（プロパティ） | 機能と役割 | 型分類 |
| :--- | :--- | :--- |
| `get_metadata` | グローバル変数の値の種類（i32/i64等）と書き込み可否 | デコードメソッド |
| `get_init_expr_stream` | 初期化定数式のバイトコードストリーム | デコードメソッド |

#### 検証結果（verification_result）

バイナリ検証（`{LightweightVerifier}`）の結果と、不備があった場合の情報を保持する。 <!-- definition: {LightweightVerifier} -->

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| 検証成功フラグ | すべての軽量構造検証・境界検査・注釈構築をパスしたか | ブール値 | - |
| 異常箇所特定 | 検証失敗時のバイナリ内オフセットと範囲 | データ範囲 | `BinaryStream` |

## 4. 動的モデル

### 4.1 アルゴリズム
<!-- traceability: {META_AccessDictionary} {META_BinarySearch} {META_BumpAllocator} {MultiModule_Support} {OneRuntimeOneGuest} {ROMParsing} -->
- **バイナリパース & トランザクション保護 (`{LoaderRollbackOnFailure}`)**:
  - ROM 上のデータを `BinaryStream` でラップする。
  - `read_leb128` などで境界を検査しながら順次読み取る。読み取りガードは最大5バイトまたは10バイトである。
  - パース開始前に `bump_allocator::save()` で位置を記録する。
  - 失敗時は `bump_allocator::restore()` で追加確保を戻す。

  **設計理由と不変条件**: WASM バイナリで検証エラーが発生する場合がある。例はセクション長の不整合、未定義型参照、リソース上限超過である。途中確保した領域が残ると、静的バンプアロケータのメモリを枯渇させる。すべての失敗時にアロケータを開始前の位置へ戻す。不正バイナリによるメモリリークと断片化を防ぐ。 {LoaderRollbackOnFailure} <!-- definition: {LoaderRollbackOnFailure} -->
- **module_view 構築 & デコード値レジストリ登録 (Zero-Copy & Radix-Indexed)**:
    - セクションスキャン時に内容をRAMにコピーせず、ROM上の開始オフセットとサイズを索引化する。
    - 各セクション、関数コードブロック、グローバル変数等について、内容を展開しない最小ディスクリプタを登録する。
    - 各エントリの開始ファイルオフセット `file_offset` をキーに、基数2進探索木ビュー（`fireball::radix_binary_tree_view`）を構築する。粗い Radix Table で探索区間を特定する。絞り込んだ区間を有界二分探索する。これにより、$O(1) + O(\log n)$ で任意のバイト位置からデコード済みエンティティを逆引きできる。対象は関数メタデータ、セクション、データ定義である。
    - エクスポートおよびインポートエントリをパースし、シンボル名の 32-bit ハッシュ値（FNV-1a）を算出。名前文字列をROM上の文字列ビューとしてRAMコピーゼロで保持し、ハッシュ値をキーとした `export_storage` / `import_storage`（`fireball::radix_binary_tree_view`を借用）を構築する。
- **Element/Data初期化の2段階ストリーム処理**:
    - `prepare`はElement/DataセクションをROM上で走査し、形式、境界、参照先を検証callbackで確認する。個別エントリをRAMへ保存しない。
    - `load`は同じセクションを再走査し、Elementの関数番号を下記の公開条件に従ってテーブルへ書き込み、Dataのバイト範囲をリニアメモリへコピーする。各エントリは適用callbackへ直接渡す。
    - `global.get`を使うオフセットは、`prepare`で参照先の制約を検証し、`load`で確定したグローバル値を用いて解決する。
- **インポートメモリの宣言下限と実サイズ（`{GOTCHA-LOAD-02}`）**: <!-- definition: {GOTCHA-LOAD-02} --> 単一メモリ制約は各モジュールに適用する。モジュール内での定義は独立した実体を生成する。メモリのインポートは同一ランタイムの登録済みエクスポートまたはホストが提供した実体に束縛する。ローカルの公開名とホスト指定が重なる場合は実体の一致を検査する。宣言の最小ページ数はリンク時に要求する下限である。例えば最小0ページでも、提供元には既に1ページ以上のデータがあり得る。宣言値で再確保すると内容と同一性を失う。名前と型の解決時に、提供元の現在ページ数が下限以上であること、宣言に上限がある場合は提供元にもそれ以下の上限があることを確認する。初期化、実行、再エクスポートには解決した同一のメモリを使い、再インポート時は拡張後のページ数で照合する。Dataの全範囲を確定したオフセットと提供元の現在のバイト長で検査し、全件が収まってから宣言順に適用する。範囲違反時に先行分の書き込みを残さない。
- **インポートテーブルの宣言下限と共有**: テーブルのインポートでも宣言最小要素数はリンク時の下限である。`resolveTable` により提供元の現在長が下限以上であること、宣言に上限がある場合は提供元にもそれ以下の上限があることを確認し、Elementセクションの境界検査は宣言値ではなく解決後の実テーブル長で行う。初期化・実行・再エクスポートでは提供元のテーブルを共有し、各要素は定義元モジュールと関数番号（およびその実行資源）を保持してモジュール横断の `call_indirect` 解決に使う。関数とテーブルは同一ランタイムで公開済みのモジュールのエクスポートから解決する。ホスト関数は既存のホスト呼出し契約に従う。別名登録と再エクスポートでも同じ制限を保つ。外部から指定されたテーブルは解決済みの実体と同一の場合だけ受け付ける。

- **借用テーブルへの公開**: 検証済みの Element 定義を不変の ROM から読み直す。start とそこから呼ばれた関数だけが、対象の借用テーブルに対する間接呼出しで候補の定義を参照する。同じ枠への書込みは最後の定義を優先し、該当しない枠は公開済みの値を使う。候補を経由する読出しは最悪で Element 定義の長さに比例する。通常実行は配列を直接参照する。
  - 失敗し得る準備がすべて終わったら、協調実行の境界で同じ定義を順に反映し、モジュールを公開する。反映中はゲスト呼出しや通知を挟まない。テーブルの複製と書戻し用ログは持たない。
  - 検証、リンク、初期化、start の失敗時に提供元の枠を変更しない。start が行う外部入出力や共有メモリへの書込みはこの保証に含めない。
- **パースイベントと保持領域の分離**: セクションパーサはROMの読み取りと形式検証を担当し、定義の登録・保持方法はパースイベントコールバックへ分離する。通常の固定長メタデータは2パスで確定した容量へ登録し、Element/Dataの初期化定義はイベントとしてストリーミングする。
- **ランタイム所有アリーナへの 2 パス割り当て（`{Runtime_BumpAllocator}`）**: <!-- definition: {Runtime_BumpAllocator} --> 第 1 パスで各セクション件数を数え、第 2 パスで親ランタイムの `bump_allocator` から必要容量の `StaticVector` を確保して登録する。確保失敗時は開始時 watermark までロールバックし、成功したモジュールはランタイム破棄まで保持する。
- **シンボル検索と衝突排除（`{GOTCHA-LOAD-01}`, `META_BinarySearch`）**: <!-- definition: {GOTCHA-LOAD-01} --> 候補範囲の先頭から同じハッシュを持つ間だけ調べる。エクスポートは種別と名前、インポートはモジュール名とフィールド名の両方を、長さとバイト列で照合する。区切り文字を含む名前同士も各成分を区別する。候補を使い切ったら未発見とする。export の宣言順を変えても名前と関数番号の対応を保つ。
- **固定モジュールの結線**　構成で対象バイナリと提供側が確定する場合は公開前に名前・種別・関数型を検査する。事前計算した結果の再利用は任意とし、ロード時には対象の同一性と結合先を確認する。新規ロードでは同名の最新の公開済み提供元を選ぶ。名前の欠落や型の不一致があれば旧提供元へ戻らず、候補の結合をすべて破棄する。
- **インポート解決とファイル位置逆引き**　関数・テーブル・メモリの公開名を同じエクスポート索引で解決する。ファイル位置は `entity_offset_storage` から逆引きする。

- **メモリセクション検証**: 論理ページ数と `FB_CONF_MAX_WASM_PAGES` を照合する（ターゲット物理配置・RAM 上限は [`system_config.md`](docs/components/tier1_core/system_config.md) の STM32C562 構成で定める）。
- **ランタイム単位のメモリ寿命（`OneRuntimeOneGuest`）**: モジュール単位のアンロードは提供せず、ランタイム破棄時にアリーナ全体を $O(1)$ で一括解放する。
JIT の候補選択と命令別利得評価は Tier 3 の `jit_runtime` が定める。Loader はコードと基本ブロックの範囲・制御対象だけを保持する。

#### 関数本体の検証と実行索引の構築
<!-- traceability: {Loader_BasicBlockIndex} TEST-LOAD-33 -->
ローダはロード時に各関数の命令ストリームを検証し、実行用メタデータ（制御対応表、基本ブロック範囲、注釈プール、`drop`/`select` 幅）を確定する。ここで $B$ はローカル宣言の直後から関数末尾の `end` までの命令バイト数である。

- **入力・構文検証**: 命令と即値を復号し、対応する命令形式と最大制御ネスト深さ（`FB_CONF_MAX_NESTING_DEPTH` 以下）を検証する。
- **オペランド幅・スタック深さ追跡**: 事前型検証済み WASM 入力（`Func_ok` / `Module_ok` 前提）に対し、命令列の 1 パス走査で各値の語幅（1 語 / 2 語）、`drop`・`select` の幅、各ブロックの入口高さ（`entry_stack_words`）と各分岐の保持語数（`result_words`）を確定する。到達可能な分岐先では、入口高さはラベルの下に残る語数と保持語数の和に一致する。保持語数は `block`・`if` の `end` 後では結果の語数、`loop` の本体入口ではループ引数の語数とする。`br_table` の注釈生成時は必ず存在する default の保持語数をヘッダに格納し、通常枝の保持語数がこれと異なる入力は不正なバイナリとして拒否する。ラベルの型一致は引き続き事前型検証が保証する。制御フロー上で到達可能な命令境界の同時値数を [system_config.md](docs/components/tier1_core/system_config.md) の `FB_CONF_MAX_VALUE_STACK` と照合し、最大語数を関数入口の容量検査に渡す。事前検証とオンデバイス検証の責務分担は §4.3 を正本とする。
  - 到達可能な `drop` には現在の制御フレーム内に 1 値、`select` には同じ語幅の候補 2 値と 1 語の条件が必要である。TS の軽量 Loader はこの個数・語幅を注釈生成前に確認し、不一致を拒否する。到達不能区間には具体的な入力を要求しない。同じ語幅の異なる型の区別や条件の i32 型は [wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) の事前型検証に委ねる。TS の呼出し側も検証済みバイナリを渡す（TEST-LOAD-66）。
  - [interpreter.md](docs/components/tier2_runtime/interpreter.md) §3.5 の入口高と予約高には、基本ブロック入口語数と関数の最大オペランド語数を渡す。Loader は元命令列から高さを確定する。後段の融合で共有スタック使用量が減っても予約高は変更しない。
  - `return`、`unreachable`、`br`、`br_table` の直後は、別の経路が合流するまで高さに算入しない。命令と即値の復号、構造の検査は続ける。`br_if` は分岐先と次命令の両方を扱う。`else` は対応する `if` の偽側から、`end` の直後は直前からの続行または到達可能な出口から制御を受ける。`loop` 先頭への分岐は出口に数えない。
  - [Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `StackScan.peak_le_iff`、`dead_run`、`entry_fits_iff` は、復号済みの分岐情報と各境界の型列を前提に、到達不能区間を除いた最大値と上限検査の同値性を示す。
- **制御対応表と基本ブロック抽出**: 制御ブロック（`block`・`loop`・`if`・`else`・`end`）および分岐命令の対応と、モジュール全体で最大 65,535 件の基本ブロック境界を確定する。`loop` 命令は基本ブロックの先頭に置く。Loader はこのブロック番号をラベルの解決に使い、後方分岐の遷移先として分岐レコードに記録する。`loop` 自体の注釈には番号を持たせない。番号は 0〜65,534 とし、`0xffff` は遷移先なしを表す予約値とする。[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `GuestCall.block_count_iff` は、関数番号が表現可能な場合に、全ブロック番号が CallFrame に格納・復元できる条件とこの件数制限が同値であることを示す。
- **表現上限による拒否**　基本ブロック数または [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md) §6.3 の元命令幅が表現上限を超える場合は `ERR_WASM_UNSUPPORTED_FEATURE` とする。TS は `unsupported_feature` と復旧方針 `ignore` を返す。候補を公開せず、既存の巻き戻し手順でアリーナを復元し、中断した旧ゲストの再開位置と実行状態を保つ。復号時に検出した不正な命令や分岐深さは従来どおり `invalid_wasm_binary` とする。
- **注釈プールの構築**: 各ブロックの導出値を注釈プール（上限 `FB_CONF_INTERP_ANNOTATION_POOL_BYTES_PER_BODY_BYTE × B` バイト）へ書き込み、ブロックごとの開始位置を設定する。検証中に使う一時作業列は構築完了後に破棄する。`end` が loop 末尾か他の制御ブロック末尾かは現在の制御深さと開いている開始命令から判定する。 {Loader_BasicBlockIndex}

#### トランザクション的パース & ロールバック手順（手順アクティビティ図）
<!-- traceability: {LoaderRollbackOnFailure} {META_BumpAllocator} -->
WASM バイナリパース中の軽量検証（V1-V6）判定と、エラー発生時のバンプアロケータ完全ロールバックによるメモリリーク防止手順を示す。

```mermaid
flowchart TD
    Start(["Load WASM Binary from ROM"]) --> Save["bump_allocator::save() (Snapshot bump pointer)"]
    Save --> V1{"V1: Magic == '\0asm'?"}

    V1 -- "No" --> Rollback["bump_allocator::restore() (Full Rollback)"]
    V1 -- "Yes" --> V2{"V2: Version == 1?"}

    V2 -- "No" --> Rollback
    V2 -- "Yes" --> V3{"V3: Section sizes valid & within bounds?"}

    V3 -- "No" --> Rollback
    V3 -- "Yes" --> V4{"V4: Section IDs ascending?"}

    V4 -- "No" --> Rollback
    V4 -- "Yes" --> V5{"V5: Import/export type indices within Type section range?"}

    V5 -- "No" --> Rollback
    V5 -- "Yes" --> V6{"V6: Initial pages <= FB_CONF_MAX_WASM_PAGES?"}

    V6 -- "No" --> Rollback
    V6 -- "Yes" --> Commit["Commit module_view to Registry"]
    Commit --> Success(["Module Loaded: Executable State (Settled)"])

    Rollback --> Reject(["Module Rejected: Zero RAM Leaked (Settled)"])
```

#### FNV-1a シンボル検索 & 生文字列完全一致照合（手順アクティビティ図）
<!-- traceability: {GOTCHA-LOAD-01} {META_AccessDictionary} {META_BinarySearch} -->
32-bit FNV-1a ハッシュ探索の高速性と、万一のハッシュ衝突によるシンボル誤認を完全に排除する照合手順を示す。

```mermaid
flowchart TD
    Start(["Symbol Lookup Request: target_name"]) --> Hash["Compute 32-bit FNV-1a Hash of target_name"]
    Hash --> BSearch["Bounded Binary Search in export_storage view (O(1) + O(log n))"]
    BSearch --> Found{"Candidate Entry found by Hash?"}

    Found -- "No" --> NotFound(["Symbol Not Found (ERR_NOT_FOUND)"])
    Found -- "Yes" --> Compare["Compare candidate kind and ROM name"]
    Compare --> Match{"Exact match?"}

    Match -- "Yes" --> Resolve(["Symbol Resolved: return function_index"])
    Match -- "No" --> Next{"Another candidate with the same hash?"}
    Next -- "Yes" --> Compare
    Next -- "No" --> NotFound
```

### 4.2 メモリ制約
<!-- traceability: {META_ConfigurableSystem} -->
`module_view` と関連構造の容量制約を示す。個別件数に上限がある配列と、親ランタイムの固定長アリーナ容量で上限が決まる配列がある。

[resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §2.1 の選択規則に従う。グローバル値の配列と自モジュールで定義した関数テーブルの初期スロットは、記述子と同じアリーナから実数分を確保する。値として取り込む不変グローバルも 1 枠を使う。借用テーブルの実体は提供元にだけ計上する。テーブル索引 0 のみを扱うため、定義とインポートの合計が 1 を超える入力を拒否する。Element セグメント件数はスロット数を制限しない。

参照モデルの受入れ条件は `使用済み量 + 今回のメタデータ量 + 実体の整列余白 + 8 × グローバル数 + 8 × 自己定義スロット数 ≤ アリーナ容量` とする。メタデータ量はその整列余白を含む。値枠は最大 64 ビット、テーブル枠は 32 ビットのモジュール番号と関数番号の対として見積もる。実体が空なら余白も不要とする。対象 ABI では実際の配置幅で再評価する。

登録表は `FB_CONF_MAX_MODULES` 要素の固定長配列とする。無名モジュールも同名での追加登録も、成功ごとに 1 枠をランタイム破棄まで使用する。名前解決は最新の登録を優先する。空き枠がなければ候補の初期化前に拒否し、失敗したロードでは枠を消費しない。

| 項目 | 定数名 | 既定値 | 根拠 |
| :--- | :--- | :--- | :--- |
| 最大モジュール数 | `FB_CONF_MAX_MODULES` | [`system_config.md`](docs/components/tier1_core/system_config.md) | 単一アプリ + (`FB_CONF_MAX_MODULES - 1`) ライブラリ |
| モジュール内の import 関数と定義関数の合計上限（Pass 1 の集計後、メタデータ確保前に検査） | `FB_CONF_MAX_FUNCTIONS` | [`system_config.md`](docs/components/tier1_core/system_config.md) | [jit_abi.md](docs/components/tier2_runtime/jit_abi.md) の `function_index_t` の予約値を関数番号に割り当てない |
| 型節の型数上限（Pass 1 の集計後、メタデータ確保前に検査） | `FB_CONF_MAX_TYPES` | [system_config.md](docs/components/tier1_core/system_config.md) | ヘッダの u16 件数を保証する。`call_indirect` の注釈長はこの構成上限から決める |
| モジュール内の import と定義のグローバル合計数（Pass 1 の集計後、ヘッダとメタデータの確保前に検査） | `FB_CONF_MAX_GLOBALS` | [`system_config.md`](docs/components/tier1_core/system_config.md) | グローバルアクセサ配列 |
| 最大インポート数/モジュール | `FB_CONF_MAX_IMPORTS` | [`system_config.md`](docs/components/tier1_core/system_config.md) | インポート解決テーブル |
| エクスポート数/モジュール | 個別上限なし | 規定しない | 第1パスで実数を数え、第2パスで同数の `StaticVector` を確保する。受理数は全モジュールが共有するランタイムアリーナ容量で決まる |

### 4.3 軽量検証スコープ
<!-- traceability: {META_AccessDictionary} {META_ConfigurableSystem} -->
本ローダは、事前型検証済み（オフラインまたはビルド時ツールで `Module_ok` / `Func_ok` 検証済み）の WASM 入力を前提とする。そのためオンデバイスでの完全な静的型推論は行わず、以下の軽量検証（V1〜V6、部分集合復号 `{Wasm32Only}` / `{WasmFCSubset}`、LEB128・命令幅上界、容量上限チェック、および幅・深さ注釈構築）をロード時に実行する。

| # | 検証項目 | 判定基準 | 失敗時 |
| :--- | :--- | :--- | :--- |
| V1 | マジックナンバー | `\0asm` (4bytes) | reject |
| V2 | バージョン | `1` (u32, WASM 1.0) | reject |
| V3 | セクション境界 | 各セクションのsizeがバイナリ末尾を超えない | reject |
| V4 | セクション順 | Customセクション以外はID昇順 | reject |
| V5 | インポート/エクスポート型整合 | 型インデックスがTypeセクション範囲内 | reject |
| V6 | 初期リニアメモリページ数 | 初期ページ数が`FB_CONF_MAX_WASM_PAGES`以下であること（ターゲット物理容量・配置は[`system_config.md`](docs/components/tier1_core/system_config.md)で定める） | reject |

**命令集合の検査**　到達不能な区間を含む全関数本体について、復号した主命令と `0xFC` 副命令を [wasm_instruction_set.md](docs/specs/wasm_instruction_set.md) と照合する。副命令は符号なし LEB128 の 32 ビット値で判定し、受理後に限り注釈の 1 バイトに格納する。対象外の命令は注釈化や実行に進めず、不正な命令として §4.1 の既存の拒否・巻き戻し手順を適用する。正規の `unreachable` は受理する。

`FB_FLOAT_DISABLED` では関数の引数・結果、ローカル、import を含むグローバル、ブロック型および初期化式も検査する。f32・f64 の型または命令（ロード・ストア、変換・再解釈、`0xFC 0..7` を含む）は未対応機能として拒否する。整数変換、`memory.copy`、`memory.fill` は引き続き受理する。

関数本体の `f32.const` と `f64.const` は命令の末尾まで関数内に収まることを確認して次へ進む。定数値は注釈に複製しない。RPN の位置情報は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 に従う。この規則はグローバル等の初期化式には適用しない。

`memarg` のオフセットは u32 の復号後に [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) §3.3 に従って RPN 形式を選ぶ。プレーン実行用の幅と u32 の固定長注釈は維持する。

**グローバルの解決**　import を定義より先に並べ、同じ順序でインスタンスの値を初期化する。関数本体の `global.get` と `global.set` は到達不能区間も含めて、元の u32 番号で参照先を解決してから、番号と定義の値幅を構成で選んだ `packed_slot` に記録する。モジュールヘッダの合計件数は引き続き 16 ビットとする。未定義の番号と不変グローバルへの書込みを拒否する。到達可能な `global.set` では現在の制御フレーム内に入力値があり、その語幅が定義に一致することも確認する（TEST-LOAD-67）。同じ語幅の型の区別は事前型検証に委ねる。

**事前検証へ委譲する項目（オンデバイスでは検査しない・保証外）**:

- 完全な静的型推論（`Module_ok` / `Func_ok`）
- 範囲外の `call` / `call_indirect` 索引

上記を満たさない未検証入力に対する動作は保証しない。オンデバイスローダおよび実行ホットパスではこれらを再検査しない。

### 4.4 状態遷移図
<!-- traceability: {META_AccessDictionary} {META_ConfigurableSystem} -->
```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Parsing: prepare
    Parsing --> Verifying: header_ok
    Verifying --> Ready: verify_ok
    Verifying --> Error: verify_fail
    Parsing --> Error: parse_fail
```

`Ready` になったモジュールはランタイムの寿命中保持され、破棄は親ランタイムが所有アリーナごと一括で行う。

- **形式検証モデルとの状態対応**: `Idle` = `s_rom_unparsed`、`Parsing` = `s_parsing`/`s_parsed_unverified`、`Verifying` = `s_verifying`、`Ready` = `s_verified_ok`/`s_executable`、`Error` = `s_verified_bad`/`s_rollback_done`。
- **違反状態**: `s_executing_unverified`、`s_stuck_verifying`、`s_leaked_bump` は `guards=False` 変異でのみ到達するため正常図には含めない。

### 4.5 内部シーケンス
<!-- traceability: {META_AccessDictionary} {META_ConfigurableSystem} -->
#### モジュールロードシーケンス
```mermaid
sequenceDiagram
    participant Client as LoaderClient
    participant Loader as WasmLoader
    participant Alloc as bump_allocator
    participant ROM as WasmBinary

    Client->>Loader: prepare(binary)
    Loader->>Alloc: allocate(module_view)
    Loader->>ROM: read_header
    Loader->>Loader: verify_magic_and_version
    Loader->>ROM: scan_sections(Stream)
    Loader->>Alloc: allocate(section_index)
    Loader->>Loader: build_dictionaries
    Loader-->>Client: result<module_view>
```

## 5. インターフェース定義

### 5.1 公開API
外部から利用可能なオブジェクト指向APIを定義する。

以下で用いる `operation-result` は [`fireball_hal_contract.wit`](docs/components/tier3_platform/wit/fireball_hal_contract.wit) の `types.operation-result` 型別名であり、成功値または `recovery-strategy-category` を返す。

#### 準備（prepare）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ROM上のWASMバイナリをパースし、内部レジストリに登録してビューを取得する。 |
| シグネチャ | `prepare(wasm: binary-view) -> result<wasm-module-view, sys-recovery-strategy>` |
| 引数 | `wasm`: WASMバイナリデータ (ROM直接参照) |
| 戻り値 | 成功時は `wasm-module-view` リソース、失敗時はリカバリ戦略 |
| 事前条件 | システムが初期化済みであること。 |
| 事後条件 | 成功時、内部レジストリにモジュールが登録される。 |

#### ロード（load）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | モジュールの線形メモリとテーブルを確保し、ROM上の初期化定義をストリーミングで適用する。 |
| シグネチャ | `load(module: wasm-module-view) -> operation-result` |
| 引数 | `module`: 展開対象のモジュールビュー |
| 事前条件 | モジュールが `prepare` によりハースネスに登録済みであること。 |
| 事後条件 | リニアメモリを配置契約に従って束縛し、専用アリーナに確保したグローバル値と自己定義テーブル、または提供元から借用したテーブルを初期化する。Element/Dataの個別エントリ配列を保持しない。 |

#### `resolve-imports`

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | モジュールのインポートセクションをスキャンし、レジストリ内の他モジュールとリンクする。 |
| シグネチャ | `resolve-imports(module: wasm-module-view) -> operation-result` |
| 事前条件 | 依存するすべてのモジュールが既にロード（リポジトリに登録）されていること。 |
| 事後条件 | 成功時、モジュールが実行可能状態になる。 |

#### 検索（lookup）

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 登録済みのモジュールを名前で検索し、そのビューを取得する。 |
| シグネチャ | `lookup(name: 文字列ビュー) -> オプショナル値` |
| 引数 | `name`: 検索するモジュール名 |
| 戻り値 | オプショナル値 (成功時は `module_view` への参照、失敗時は空) |

#### `get-section`

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定されたモジュール内の特定のWASMセクションのオフセットとサイズ（`wasm-section-view`）を取得する。 |
| シグネチャ | `get-section(stype: section-category) -> result<wasm-section-view, bool>` |
| 引数 | `stype`: 取得対象のセクション定数 |
| 戻り値 | `wasm-section-view` (オフセットとサイズ) |
| 事前条件 | モジュールが `prepare` 済みであること。 |

#### `lookup-export-func`

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | モジュールが公開している関数を名前で検索し、そのインデックスを取得する。 |
| シグネチャ | `lookup-export-func(name: string) -> result<u32, bool>` |
| 戻り値 | 成功時はWASM関数インデックス、失敗時は `false` |
| 不変条件 | §4.1 の候補照合に従う。検索名に一致する関数だけを返す。探索と照合の計算量は §1 に示す。 |

#### `get-function`

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定されたインデックスの関数アクセサ（`wasm-function-accessor`）を生成する。 |
| シグネチャ | `get-function(func-idx: u32) -> result<function-accessor, bool>` |
| 事前条件 | `func-idx` がモジュールの定義範囲内であること。 |
| 事後条件 | 有効なアクセサ、または範囲外エラーを返す。 |

#### `get-global`

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 指定されたインデックスのグローバルアクセサ（`wasm-global-accessor`）を生成する。 |
| シグネチャ | `get-global(global-idx: u32) -> result<global-accessor, bool>` |
| 事前条件 | `global-idx` がモジュールの定義範囲内であること。 |
| 事後条件 | 有効なアクセサ、または範囲外エラーを返す。 |

#### `lookup-by-file-offset`
<!-- traceability: {META_BinarySearch} {META_AccessDictionary} -->
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | WASMバイナリ内のファイルバイト位置（オフセット）から、該当するデコード済みエンティティ（セクション、関数コード、グローバル、データ等）を `RadixBinaryTree` 索引により高速検索・特定する。 |
| シグネチャ | `lookup-by-file-offset(file-offset: u32) -> result<decoded-entity-view, bool>` |
| 引数 | `file-offset`: WASMバイナリ内のバイト位置 |
| 戻り値 | 成功時はデコード済みエンティティへのビュー、該当なし時は `false` |
| 不変条件 | ファイル位置以下の最後の開始位置を基数表と有界二分探索で求め、そのエントリの終了位置未満のときだけ返す。バケットが空でも直前の開始位置を候補に含める。 |

逆引き対象はセクション、関数本体、定義グローバルの初期化式、Data セグメントの各半開区間とする。関数とグローバルの番号は import を含むモジュール内番号とする。import したグローバルには初期化式の領域を確保しない。Data の逆引きには ROM 上の範囲と番号だけを使う。

### 5.2 URI/IPCインターフェース
本コンポーネントは vSoC 内部で使用されるライブラリであり、直接のIPCインターフェースは持たない。

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {ROMParsing} {META_AccessDictionary} -->
- **目標**: モジュールロード時間を最小化する。
- **方策**: RAMへのコピーを排除し、主要な要素を索引化することで、実行時の探索コストを抑える。

### 6.2 メモリ制約と方策
<!-- traceability: {META_BumpAllocator} {META_NoStdVector} -->
- **目標**: ロード時のRAM消費を極小化する。
- **方策**: バンプアロケータを使用し、断片化を防止しつつ、固定長配列による索引管理を行う。

### 6.3 安全性制約と方策
<!-- traceability: {Wasm32Only} -->
- **目標**: 不正なWASMバイナリによるクラッシュを防止する。
- **方策**: ロード時にマジック値、バージョン、セクション境界の整合性を検証し、不正なバイナリを拒否する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {LightweightVerifier} {Wasm32Only} {WasmFCSubset} {META_BumpAllocator} -->

- **未検証実行の禁止（`execution_requires_verification`）**: ローダ検証を通過していないモジュールはいかなる実行状態へも遷移しないこと。
- **検証の有限確定性（`verification_always_settles`）**: 検証開始状態から有限ステップで必ず受理（`VERIFIED`）または拒否（`REJECTED`）へ到達すること。
- **拒否時の完全ロールバック（`rejection_guarantees_memory_rollback`）**: 検証失敗時はバンプアロケータとロード状態を検証開始前の基準位置へ完全に巻き戻し、部分確保を残さないこと。
- **部分集合復号と事前型検証入力に対する幅・深さ整合性**: `{Wasm32Only}` / `{WasmFCSubset}` 外機能の排除、LEB128・命令幅上界、および事前型検証済み入力に対する幅・深さ抽出の健全性は [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md)（静的型付けと型健全性の導出に必要な定理）を正本とし、本番 C23/C++23 コード実装前に Lean 4 で証明する。

### 7.2 検証モデルと反証可能性

[Loader.lean](experiments/lean4/Fireball/Loader.lean) の `Opcode.body_iff` と `Opcode.fc_annotation` は、復号済みの命令列の受理条件と副命令番号の保存を扱う。対象範囲は [wasm_syntax_semantics.md](docs/specs/wasm_syntax_semantics.md) の主張 S3 に従い、復号から拒否時の状態復元までは TEST-LOAD-59 と TEST-WASM-60 で照合する。

未検証実行の禁止・有限確定性・拒否時完全ロールバック、および部分集合構文・事前型検証済み入力に対する幅・深さ抽出の不変条件は、本番 C23/C++23 コード実装に先立ち [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) と連動して Lean 4 で証明する。

[Loader.lean](experiments/lean4/Fireball/Loader.lean) の `interval_cut` と `predecessor` は、開始位置が整列し基数表が正しい範囲を与えるとき、対象バケットでの二分探索が全体と同じ上限位置を返し、その直前が最後の候補になることを示す。`exact_candidate` は完全一致する候補をすべて含み順序を保つ絞り込みが、全件から最初の一致を選ぶ結果を変えないことを示す。ハッシュの一意性は仮定しない。

同ファイルの `replacement` と `accepted_binding` は、提供元を新しい順に並べたときの選択と、関数の公開名・型・登録枠・関数番号の一致を扱う。`link_complete` は全要求の解決成功と結合列を得る条件の同値性を示す。`rejected_import` は途中に 1 件でも失敗があれば部分列を公開せず、アリーナの確保位置を保存することを示す。対象は登録済みゲスト間の関数リンクである。ROM の復号、基数表の生成、実際の登録順と結合先はテスト仕様 §3 で確認する。

[Tier1.lean](experiments/lean4/Fireball/Tier1.lean) の `Metadata.instance_fits` は上記の受入れ条件と一連の確保の成功が同値であることを示す。`Metadata.retained_prefix` と `failed_restores` は整列余白を含む要求量について、成功時の既存領域との非重複と失敗時の確保位置の復元を扱う。`stale_preserves` は旧貸与からの操作で現在の状態が変わらないことを扱う。ゲストの書込みや start の副作用はこの証明の対象外とする。

[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `SharedTable` では検証済みのローカル関数番号列を前提とする。`preserves_local` は適用後の参照が同一ランタイム内に留まること、`preview_matches_publication` は候補から見た値と成功後の値の一致、`rejected_unchanged` は所有者不一致または公開失敗時の不変性を示す。ランタイムの同一性は登録表の生存期間を表し、再利用可能な VM 番号とは区別する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[runtime_loader_test_spec.md](docs/qa/tier2_runtime/runtime_loader_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
<!-- traceability: {JIT_RuntimeAPI} -->
ホスト実機依存の挙動、未実装アーキテクチャ、およびテスト仕様が明示する対象外条件は未検証として扱う。事前検証へ委譲する入力検証項目（範囲外の索引・不変グローバル書込み等）は §4.3 を参照。

JIT候補スコアとopcode loweringは `jit_runtime` と `jit_compiler` が定める。候補スコアはcompile優先度の便益評価である。Loaderが受理したopcodeは直接stencilまたはJIT Runtime API経路で処理する。スコア値は対象CPUの実測で校正する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
