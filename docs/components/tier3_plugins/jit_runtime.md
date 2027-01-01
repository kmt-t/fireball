# JIT ランタイム管理 コンポーネント設計書 {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     implementation: experiments/tssim/src/tier3_plugins/jit/jit_runtime.ts
     benchmark_spec: benchmarks/jit_runtime_bench_spec.md
     benchmark: ../../../experiments/tssim/benchmarks/wasm_insn_bench.ts
     test: docs/qa/tier3_plugins/jit_runtime_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {JIT_MultiBuffer_Cache} {META_AccessDictionary} {META_BinarySearch} {LowOverhead} {Runtime_BumpAllocator} -->

JIT ランタイム管理は、Tier 2 Interpreter へ任意接続する Tier 3 プラグインの実行拡張である。

- **責務の集約**: 昇格状態、常駐トレースの管理、および 3 面コードキャッシュを Tier 3 拡張が単独で所有する（Runtime Event Sink とは別経路）。
- **BasicBlock 参照による $O(1)$ 選択**: Interpreter は `execution_context.current_block` が指す BasicBlock から、構成幅の `jit_cache_reference`（値契約は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) 正本）を読む。常駐参照がないブロックでは JIT 検索を呼ばずに Interpreter を実行し、通常 dispatch で PC→trace 検索（`find_cached_trace_by_pc` や Radix 表）は使わない。
- **キャッシュと実行可能領域**: コードキャッシュはデータ用バンプアロケータと分離して管理する。パッチ区間外の書込みは API 契約で拒否し、ARMv8-M の物理メモリ保護方式は TBD とする。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->

本コンポーネントは **Tier 3 Plugin** に属し、BasicBlock 単位の常駐 trace 参照、3 面コードキャッシュ管理、局所アンリンク、ホットスポット検出を担当する。コード生成コアは [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) が担当する。

### 2.1 JIT サブシステムのデコンポジション
<!-- traceability: {JIT_AssemblyStencilCodegen} -->

- **[jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md)**: 命令テンプレートを用いたネイティブコード生成および静的命令エンコードを担当する。
- **[jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md)**: 昇格判定・同期コンパイル、BasicBlock index からの trace 参照、キャッシュローテーションを担当する（`{JIT_MultiBuffer_Cache}`）。

### 2.2 実装責務と依存方向
<!-- traceability: {META_ContractImplSplit} {META_StaticDI} {META_3TierSeparation} -->

| コンポーネント | 所有する責務 | 依存先 |
| :--- | :--- | :--- |
| **Tier 3 Native JitRuntime** | 候補選択、基本ブロックの昇格、常駐記述子、3 面ローテーション、被チェイン管理、実行可能領域の所有 | Tier 2 実行状態契約、Tier 3 コンパイラと共通コード |
| **Tier 3 Native Trace Compiler** | Loader 所有の WASM コードを走査し、1 回の呼出しで 1 trace を生成 | Loader の借用 WASM コード、Tier 3 共通コード |
| **Tier 2 Runtime / Interpreter** | `current_block` と注釈済み辺を管理し、接続時は Tier 3 拡張へ境界を委譲 | Tier 1、Tier 2 実行契約 |

- **借用領域契約**: 上位 Runtime 構成から受け取る保存領域の先頭アラインメント違反は、失敗を返さず `assert` で停止する。
- **不変表と非公開境界**: 命令スコア表と Runtime API 関数表は不変データとし、キャッシュ内部構造や QA 計測 API は製品 ABI へ露出しない。
- TS 参照実装は FAST 積和を Runtime API 表のスロット 14 に割り当てる。既存の引数・結果領域に 3 入力をビット列で渡し、読出し後に結果領域を更新する。Interpreter と同じ単一丸め演算を使う。
- **JIT 無効構成**: JIT 無効時はコンパイラ、実行可能領域を合成しない。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {WasmCodeSectionPC} -->

- **WASM プログラムカウンタ (`UnifiedPC` / `wasm_pc_t`)**: モジュール内 Code section payload 相対オフセット（命令先頭バイト）。モジュール横断キーは `(module_id, pc)` とする。
- **基本ブロックの昇格状態**　[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の `jit_cache_reference` だけを使う。常駐枠数 S、昇格閾値 T に対し、計数初期値は S + T − 1。昇格用の追加 RAM は 0 B。常駐記述子は別途計上する。
- **面別の JIT エントリ表**: 各バンクが `head_pc` 昇順のエントリ配列（各最大 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件）を持つ。PC 検索は Active、Warm、Oldest の順に各面で二分探索し、完全一致を確認する。常駐実行は引き続きスロット番号で直接解決する。Oldest バンクの常駐 trace は所在を変えずその場で実行する（`{JIT_OldestExecuteOnly}`）。 <!-- definition: {JIT_OldestExecuteOnly} -->
- **接続候補の列挙**　逆引き表に空きが少ないときの接続順を維持するため、各面の先頭から未処理の最小 PC を選び、その面のカーソルだけを進める。同値なら Active、Warm、Oldest の順とする。面内では同じ PC の先頭に挿入する。全体の整列結果は保存しない。列挙中に常駐集合は変更しない。
- **コード領域（`{JIT_MultiBuffer_Cache}`）**: <!-- definition: {JIT_MultiBuffer_Cache} --> 総サイズ `FB_CONF_JIT_CACHE_SIZE`（ページ単位 `FB_CONF_JIT_CACHE_PAGE_SIZE`）を非エビクションの共通コード領域（`FB_CONF_JIT_COMMON_CODE_SIZE`、先頭に chain dispatcher と Runtime API 表ポインタ）と `FB_CONF_JIT_NUM_BUFFERS` 面バンク（各 `FB_CONF_JIT_BANK_SIZE`）へ分割する。ARMv8-M の物理配置と先頭領域サイズは TBD とする。
- **容量の合成**　各面がバイト容量と記述枠数を守れば、全体の上限はそれぞれ面数と各上限の積になる。共通コードは別途 1 回だけ計上する。記述子、被チェイン表、作業領域を含む物理 RAM の合成は [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5 に従う。全体件数の再判定は不要。TS は常駐枠数 S に対し、共通ディスパッチャと生成モジュールのテーブルを S + 1 枠に固定する。番号 S は終了スタブ専用とし、各出口の初期値と切断先に使う。
- **生成時のスロット番号**　TS は再利用枠、未使用枠の順に次の番号を参照する。全枠使用中なら各面も満杯なので、Oldest の退役で最後に解放する番号を予告できる（`BankCapacity.saturated`）。生成から登録まで他の登録・退役を挟まない。生成失敗時はバンクと枠を変更しない。成功時は予告した番号を確保し、必要な退役が完了してから新しい trace を公開する。
- **同期コンパイル**　閾値に達した入口でその基本ブロックだけをコンパイルする。先行または後続の trace が既に常駐していれば、接続条件を満たす出口を新規登録時に接続する。 公開したトレースにはその場でハンドラから初回進入し、その間に他のゲスト実行を挟まない。枠を再利用した場合も同じ順序を守る。このため TS では公開直後の初回進入時に計測版の有無を確認すればよい。計測の可否は昇格・連結・中断・復帰の判定に使わない。集計規則は [jit_runtime_bench_spec.md](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md) §3.1 に従う。
- **被チェイン逆引きテーブル**　接続先の各面に件数と固定長配列を置く。[system_config.md](docs/components/tier1_core/system_config.md) §3.1 に従い、件数は `w(H + 1)` B、キーは `w(2S)` B。キーの最上位ビットが出口（0 は通常、1 は分岐）、残りが接続元スロット。各面の上限 `H = FB_CONF_JIT_MAX_INBOUND_CHAINS_PER_BANK` は両出口で共有する。同じ接続元から同じ接続先への 2 出口も各 1 件を使う。
- **登録と変更**　各出口は未接続か、接続先の面にちょうど 1 件登録される。同一接続は何も変更しない。Oldest への新規連結は禁止する。同じ面内の接続先変更は登録を維持する。別の面への変更では先に空きを調べ、満杯なら元の接続を保つ。未接続のままなら既存の Interpreter 復帰経路を使う。空きがあれば旧登録を解除して新しい面の末尾に追加する。新規追加は定数時間、個別解除は最大 K 件を探索し、末尾要素で穴を埋めて件数を減らす。
- **chain メタデータ（`{JIT_LazyChaining}`）**　<!-- definition: {JIT_LazyChaining} --> [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の共通出口のうち `head` だけを接続候補とする。接続先は同じ関数の指定ブロックに対応する常駐 trace とする。共有スタックへの書き戻しが残る出口は未接続とし、復元後に継続する。

### 3.2 内部ブロック図
```mermaid
flowchart TD
    Search[Block entry] --> Block[Use current_block]
    Block --> Ref[Read BasicBlock jit_cache_reference O1]
    Ref -->|Resident trace reference| Exec[exec_trace native code]
    Ref -->|Counting| Observe[Observe this block]
    Ref -->|Disabled| Interp[Interpreter dispatch]
```

### 3.3 主要なデータ構造一覧

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| BasicBlock の JIT キャッシュ参照 | 常駐エントリの枠番号を保持し、PC 再検索を省く | Loader の JIT 専用領域内 `jit_cache_reference_t` | 常駐枠番号、計数値、観測不要（[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) 正本） |
| スロットからの直接参照 | 常駐番号から記述子を取得する | スロット順 | 最大 `FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY` 件 |
| バンク別エントリ配列 | 各バンクの `head_pc` 昇順エントリを保持する | 固定長ソート配列 | 各バンク最大 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件 |
| 被チェイン逆引きテーブル | 接続先の面から接続元と出口を引く | 面ごとに件数と固定長配列 | [resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §5 の式で計上 |

## 4. 動的モデル

### 4.1 アルゴリズム

#### 基本ブロック適格性評価（`{JIT_StaticBenefitScoring}`）
- **`opcode_benefit_table` (`BitView<4>`)**: ROM 上の 128 バイト表に命令ごとの機械語短縮スコア（`int4_t`: `-8`〜`+7`、1 スコア≒2 命令短縮）を定義する（`{JIT_StaticBenefitScoring}`）。 <!-- definition: {JIT_StaticBenefitScoring} -->
- **候補判定**　モジュール接続時に Loader が確定した各基本ブロックの範囲内で命令別スコアを合計する。元命令列が 2 B 以上、合計が 9 以上で、ループ入口または直線 trace を計画できるブロックだけ計数を開始する。隣のブロックの点数や到達回数を加えない。

##### 命令別短縮利得スコア定義台帳 (`opcode_benefit_table` / `int4_t`)
<!-- traceability: {JIT_StaticBenefitScoring} {WasmFCSubset} -->

| スコア (`int4_t`) | 換算短縮命令数 | 分類と特性 | 該当 WASM 命令 |
| :---: | :---: | :--- | :--- |
| **`+7` (MAX)** | 約 +14 命令短縮 | 32bit 整数加減算・基本ビット論理・シフト | `i32.add`, `i32.sub`, `i32.and`, `i32.or`, `i32.xor`, `i32.shl`, `i32.shr_s`, `i32.shr_u` |
| **`+6`** | 約 +12〜13 命令短縮 | 整数乗算・比較・即値・ローカル操作（`tssim` では `i32.clz`/`ctz` は直接ステンシル対応；`i32.popcnt` のみ API 経路） | `i32.mul`, `i32.eqz..ge_u`, `i32.clz/ctz`, `*.const`, `local.get/set/tee` |
| **`+5`** | 約 +10〜11 命令短縮 | 境界検査付きメモリアクセス・剰余・循環シフト | `i32.load*`, `i32.store*`, `i32.rotl/rotr`, `i32.rem_s/u` |
| **`+4`** | 約 +8 命令短縮 | 整数除算・global・メモリサイズ・スタック操作 | `i32.div_s/u`, `global.get/set`, `memory.size`, `select`, `drop`, `nop` |
| **`+3`** | 約 +6〜7 命令相当 | 64bit/浮動小数点演算・変換・その他 Runtime API 経路 | `i64.add/sub/mul`, `f32/f64.*`, `i32.popcnt`, `i64` 比較/演算, 型変換 (`0xA7..0xC4`のうちstencil対応済み命令。未対応命令は `0` 以下), その他 memory access |
| **`0`** | 0 命令短縮 | 構文デリミタ・制御境界・未対応命令 | `block`, `loop`, `if`, `else`, `end`, `br`, `br_if`, `br_table`, `return` |
| **`-1`** | 約 -2 命令ペナルティ | 関数間 call 境界 | `call`, `call_indirect` |
| **`-2`** | 約 -4 命令ペナルティ | 一括メモリ操作・拡張等の重量 API | `memory.grow`, `0xFC` 飽和変換・`memory.copy/fill` |
| **`-8` (MIN)** | 最大ペナルティ | 必ず trap する命令 | `unreachable` |

※ 本スコア表はヒューリスティック値であり、各命令の stencil 実装範囲および対象ターゲットの実測短縮命令数に基づいて校正する（stencil 未対応の命令へ正スコアを与えて誤昇格させない）。

#### キャッシュ参照・ホットスポット昇格・3 面ローテーション

1. **参照と検索抑止 ($O(1)$)**: Interpreter は `current_block` から `jit_cache_reference` を読み、常駐参照がある場合だけ trace を実行する。参照がなければ JIT 検索を呼ばない。
2. **観測と昇格**　計数中の参照値が S より大きければ 1 減らして解釈実行する。S なら今回が T 回目なので、その場でコンパイルする。成功時は常駐登録を完了して同じ進入で trace を実行する。失敗時は同じ入口から解釈実行する。
3. **二重コンパイル抑止（`{GOTCHA-JITR-01}`）**　<!-- definition: {GOTCHA-JITR-01} --> 成功時は常駐番号、失敗時は観測不要をそのブロックに書く。退役時は退役した常駐ブロックだけを初期値に戻す。時間経過や他の面の退役では計数を減衰させない。JIT 切断時は全参照を Loader の既定値に戻す。
4. **3 面ローテーションと局所アンリンク（`{GOTCHA-JITR-03}`, `{GOTCHA-JITR-05}`）**: <!-- definition: {GOTCHA-JITR-03} --> <!-- definition: {GOTCHA-JITR-05} --> [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) の全枠共通の配置上界が 1 面の容量を超える候補は退役処理の前に除外する。1 面のバイト容量を `C`、記述枠数を `N > 0`、選択した枠での実配置量を `L` とする。`L ≤ C − usedBytes` かつ `entryCount < N` なら Active に追加する。片方でも満たさなければ Oldest を退役させ、空になった面を Active にして 1 件を置く。退役前に逆引き表で被チェイン元のリンクを解除し、退役するブロックの `jit_cache_reference` を初期値に更新して誤参照を防ぐ。
5. **Oldest のその場実行（`{JIT_OldestExecuteOnly}`）**: Oldest の常駐 trace はコピーや再配置をせずそのまま実行する。Warm からの既存 chain は維持し、Oldest への新規 chain 登録は禁止する。

#### BasicBlock index による直接解決フロー
<!-- traceability: {GOTCHA-JITR-05} {Loader_BasicBlockIndex} -->

モジュール接続時は各関数の入口番号から次関数の入口番号（最終関数では表末）まで順に走査する。昇格時は実行中の関数とブロック番号を使う。いずれも [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の走査区間から終端 PC を得て、関数番号・ブロック番号とともにコンパイラに渡す。これらの値を共通表に複製しない。 ループ入口では補助表の `loop_index` から出口表を直接引く。番号が `0xffff` なら通常ブロックとして扱う。連結時は同一関数内で、未処理のスピルがなく、出口が指すブロック先頭と常駐先が一致することを確認する。連結の有無で継続先が一致する条件は [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean) の `TraceExit.linked_unlinked` に従う。

```mermaid
flowchart TD
    Start(["Interpreter reaches block start PC"]) --> Context["Read current_block from execution_context"]
    Context --> Metadata["Read metadata through the resolved block reference"]
    Metadata --> Validate{"head_pc == execution PC?"}
    Validate -->|"No"| Assert["Internal contract assertion"]
    Validate -->|"Yes"| ReadRef["Read BasicBlock jit_cache_reference (O(1))"]
    ReadRef -->|"Resident trace reference"| ReturnTrace(["Use resident exec_trace entry (O(1))"])
    ReadRef -->|"Counting"| Count["Observe once and compile at threshold"]
    Count -->|"Compiled"| ReturnTrace
    Count -->|"Below threshold or failed"| ExitInterp
    ReadRef -->|"Disabled"| ExitInterp(["Continue Interpreter"])
```

#### 3面世代交代ローテーションと被チェイン局所アンリンク（責務シーケンス図）
<!-- traceability: {JIT_OldestExecuteOnly} {GOTCHA-JITR-03} {JIT_MultiBuffer_Cache} {JIT_LazyChaining} -->

Oldest の有効な k 件を順に読み、対応する出口を未接続に戻して件数を 0 にする。自己参照と面内循環もここで解除される。次に退役する n 件の trace のうち、他面に向く残りの出口をその面の配列から個別解除してから元の枠を再利用する。退役面は一括で空にし、残る 2 面のエントリを移動しない。各退役元の両出口の確認と、接続済み出口の解除を分けて §6.1 で計上する。

```mermaid
sequenceDiagram
    autonumber
    participant Active as Active Cache Bank (Full)
    participant Mgr as JitRuntime (Tier 3, C++)
    participant Inbound as Bank Inbound Chain Table
    participant Source as Preceding JIT Traces
    participant Bank as Cache Banks

    Active->>Mgr: Trace fits one bank but exceeds remaining bytes or entries
    Mgr->>Inbound: Read registered sources of old Oldest
    loop Registered source still targets purge bank
        Mgr->>Source: Clear chain_next_pc and patch target to zero
    end
    Mgr->>Inbound: Reset count and remove retiring exits from surviving banks
    Mgr->>Bank: Retire traces and clear old Oldest
    Mgr->>Mgr: Shift roles with block references rebuilt
    Note over Mgr: Oldest becomes Active, Active becomes Warm, Warm becomes Oldest
    Note over Source: Existing chains into new Oldest remain connected
    Note over Mgr: New links may target only Active/Warm
```

### 4.2 状態遷移図
<!-- traceability: {GOTCHA-JITR-01} -->
```mermaid
stateDiagram-v2
    [*] --> Disabled
    Disabled --> Counting: Eligible at attach
    Counting --> Counting: More than one visit left
    Counting --> Resident: Threshold reached and compilation succeeds
    Counting --> Disabled: Threshold reached and compilation fails
    Resident --> Counting: Eviction
```

### 4.3 トレース実行時の境界整合と復帰
<!-- traceability: {JIT_RuntimeAPI} {DirectBytecodeExecution} {JIT_OldestExecuteOnly} -->

- **分岐と後方辺の扱い（`{TraceTwoExitBranchChain}`）**: <!-- definition: {TraceTwoExitBranchChain} --> 関数内 `if` と `br_if`（`result_words == 0`）は trace 末尾で分岐判定し 2 出口の `head` を選択し、接続済みなら直接チェインする（関数脱出や `result_words != 0` の `br_if` は未実行終端として Interpreter CPS ハンドラへ渡す）。`br` は trace 内で実行・チェインし、後方 `br` は `loop_jump_count` 閾値（`FB_CONF_INTERPRETER_YIELD_THRESHOLD`）到達時に `loop_jump_count = 0` として遷移先（ループ先頭）で yield 停止する（同じ辺をハンドラ側で再計数しない）。復帰後に実行済み命令を再実行しない。
- **後方辺の計数と制御移譲（`{GOTCHA-JITR-08}`）** <!-- definition: {GOTCHA-JITR-08} --> 取得した後方辺は、遷移先の命令を実行する前に一度だけ計数し、閾値に達したら遷移先で停止する。JIT 昇格や常駐 trace への移譲が先に起きると、復帰せずに処理した辺が計数から抜け、次の反復の書込みが yield より先に見える。計数を別の経路へ引き渡す場合も、同じ辺を双方で数えない。
- **短小ブロック判定（`{GOTCHA-JITR-07}`）**: <!-- definition: {GOTCHA-JITR-07} --> ブロックの足切り判定は後続アドレスとの差分ではなく、自身の命令バイト数（`byte_span`）で行う（後方分岐ブロックの負差分による誤除外を防ぐ）。
- **関数復帰（`{JitReturnViaRuntimeApi}`）**: <!-- definition: {JitReturnViaRuntimeApi} --> JIT trace は native の `return` を生成せず、Interpreter と同じ Runtime API で関数復帰を実行する。
- `global.get`・`global.set` の Runtime API は、Loader が解決した命令の元の番号をトレースの API レコードから取り出し、実行中のモジュールの値配列を直接参照する。番号の範囲と書込み可否を毎回検査しない。インタープリタの 16 ビット注釈との一致を TEST-INTP-110 で照合する。
- **スタック入口契約**: 関数入口で Loader が記録した最大オペランド高を検査し、関数途中の trace 入口では再検査しない（[Stack.lean](experiments/lean4/Fireball/Tier2/Interpreter/Stack.lean) / [JitStack.lean](experiments/lean4/Fireball/Tier3/Integration/JitStack.lean) および `TEST-JITC-52`, `TEST-JITC-78`, `TEST-JITC-79` で検証）。

```mermaid
flowchart TD
    Start(["確定したブロックの先頭に進入"]) --> Lookup{"ブロックの JIT 参照"}
    Lookup -- "観測不要" --> Handler["命令ハンドラへ末尾継続"]
    Lookup -- "要観測" --> Observe["観測を通知"]
    Observe --> Handler
    Lookup -- "常駐枠" --> Entry["JIT ハンドラが trace 共通入口を呼び出す"]
    Entry --> Execute["trace bodyとRuntime APIを実行する"]
    Execute --> Exit{"traceを通常完了したか？"}
    Exit -- "はい" --> Chain["共通コード領域のchain dispatcher"]
    Exit -- "CPS exit / trap" --> ApiAbort["false を返す"]
    ApiAbort --> Boundary["JIT ハンドラが記録済みの理由で run_step へ戻る"]
    Chain --> Target{"chain_target_addrが非0か？"}
    Target -- "はい" --> Rel["target headerから定数領域先頭を求める"]
    Rel --> Body["target trace bodyへtail-jumpする"]
    Body --> Execute
    Target -- "いいえ" --> Return["終端 dispatcher が選択した出口を context.rel に渡して true を返す"]
    Return --> Setup["JIT ハンドラがスタックと注釈位置を復元"]
    Setup --> Terminator{"終端メタデータが示す継続先"}
    Terminator -- "opcode" --> Handler
    Terminator -- "head" --> Start
```

## 5. インターフェース定義

### 5.1 公開API

| 項目 | 内容 |
| :--- | :--- |
| **Interpreter 拡張境界** | Interpreter は判定点で `jit_cache_reference` を読み、常駐参照があれば `trace_entry_address` 経由で実行する（契約の正本は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)）。 |
| **内部閉鎖性** | 候補選択、キャッシュ更新、同期コンパイルは Tier 3 拡張内部に閉じ、Tier 2 に専用操作 API を追加しない。 |
| **拡張なし構成** | JIT 拡張未接続時は通常の Interpreter CPS ディスパッチのみを実行する。 |

## 6. 制約達成の方策

- **性能制約**: `current_block` と `jit_cache_reference` の直接参照により、未コンパイルブロックでの探索コストをゼロにする。
- **メモリ制約（`{JIT_MultiBuffer_Cache}`, `{JIT_OldestExecuteOnly}`）**: 各 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件の `FB_CONF_JIT_NUM_BUFFERS` 面循環バッファを用い、固定予算内で運用する。

### 6.1 進入判定から Tier 2 復帰までの処理量

<!-- traceability: {LowOverhead} {JIT_BackedgeYield} {JIT_MultiBuffer_Cache} {Loader_BasicBlockIndex} -->
[jit_work.ts](experiments/tssim/src/tier3_plugins/jit/jit_work.ts) はロード済みの入口、構成、計測版の有無、現在の後方辺計数から算出する。見積もり用のカウンタを実行経路には置かない。対象はモジュール接続済みの状態で 1 回の進入判定から Tier 2 へ制御を返すまでとする。接続時の適格性走査、切断時の初期化、復帰後の解釈実行はこの区間の外にある。

- D は参照・昇格計数などの判定費、C は [jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md) §6.1 の同期コンパイル費、M は常駐登録費、E は常駐実行費とする。各費用は重複しない処理単位の上界件数と非負の単価上界の積を足し合わせる。
- 計数のみなら D、生成不成立なら D + C、常駐済みなら D + E、昇格成功なら D + C + M + E が上界になる。複数回の判定は各区間を加算する。整数予算 P を厳密に下回る十分条件を昇格成功の上界に課すと、`D + M + E < P` かつ `C ≤ P − (D + M + E) − 1` と同値になる。単価や外部処理の上界が未確定のときは記号のまま残す。

#### 登録費 M

1 面の枠数 N、総枠数 S、1 面の被チェイン上限 H、`m = min(N, H)` とする。配置上界の検査を通過した候補は最大 1 回の面交代と 1 回の挿入で配置できる。生成物の実体化、公開とキャッシュ同期は対象寸法に対する登録単価に含める。

| 処理 | 上界 | 既定値 |
| --- | --- | ---: |
| 退役する記述子、被チェイン解除 | N、H | 24、32 |
| 退役元から他面への解除件数、逆引きキー比較 | 2m、m(2H − m + 1) | 48、984 |
| 退役時の残存エントリ移動 | 0 | 0 |
| Active への挿入時の移動要素数 | N − 1 | 23 |
| 挿入位置の二分探索回数 | 1 | 1 |
| 接続候補のマージ時の PC 比較 | 2S | 144 |
| 隣接候補の走査、接続試行 | S、2S | 72、144 |

退役する各記述子の単価には両出口の確認を含める。残る各面で他面向け出口を 1 件解除するたび、次の比較回数の上限は 1 減る。片面で x 件解除するとき、各回に H − m 回を配分すれば、超過分の合計は最大 m + (m − 1) + … + 1 回となる。両面の解除件数の合計は退役元の出口数 2N と残存面の総容量 2H の両方で抑えられる。従って比較回数は `2m(H − m) + m(m + 1) = m(2H − m + 1)` 以下。片面に偏った場合にも成立し、H = 0 なら 0 回となる。

挿入位置の探索単価は最大 N 件の面内二分探索を含む。マージは 1 件あたり高々 2 回の PC 比較で次の候補を選ぶ。1 ブロックに常駐枠は 1 個で、退役前に接続を解除する。新規登録の接続先は未接続の出口か既存の同一接続に限る。新規側に最大 2 出口、既存の S − 1 件にも各 2 出口がある。任意の接続変更を行う単独のキャッシュ API はこの経路に含めない。

#### 常駐実行費 E

公開前にチェイン可能な両出口が同じ関数内で入口 PC より前方にあることを確認する。実行中に常駐集合は変わらず、前方チェインで到達する入口は先頭込みで高々 S 件。トレース内部で取得した後方辺だけが同一トレース内の前方実行区間を追加する。閾値 Y、進入時の共有計数 u（0 ≤ u < Y）に対し、閾値到達時は次の区間を開始せず yield する。従って全区間数は `Z = S + (Y − u − 1)` 以下。既定値で u = 0 なら 135 区間となる。

各区間では生成操作を高々 K 件、TS の Runtime API を高々 `MAX_API_RECORDS_PER_TRACE` 件実行する。入口・出口の固定費、前方区間の固定費、ローカル同期 2L 件と退避上限語数を別に計上する。異常出口でのローカル同期は通常の書戻しと重ねない。メモリ転送長やドライバに依存する API の処理時間は呼出し件数だけでは定まらない。実測時間、実機での期限、ゲスト全体の終了を保証する式ではない。

[Jit.lean](experiments/lean4/Fireball/Budget/Performance/Jit.lean) の `scan_bound`、`scan_composition`、`drain_bound`、`outbound_probes`、`run_bound`、`execution_work` が各上界を扱う。`charge_mono` と `decision_bound` は各単価と件数の被覆を前提に経路別の費用を合成し、`compile_target` がコンパイル予算を導く。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| 昇格状態の表現と遷移・重複コンパイル抑止 | [BlockRef.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/BlockRef.lean): `representable`, `fits_field`, `distinct`, `before_threshold`, `at_threshold`, `no_retry`, `failure_stays_disabled`, `resident_stable`, `placement_rejected`, `independent` / [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean): `BlockRef.dispatch`, `threshold_dispatch` | `jit_runtime_test_spec.md` の各昇格・退役・フラッシュ再ロードケース |
| 被チェイン逆引き表と退役後の整合性 | [Cache.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Cache.lean): `Inbound.roundtrip`, `minimal`, `register_valid`, `full_rejects`, `swap_delete`, `retire_exact`, `retire_consistent`, `no_dangling_chain_after_rotate` | `TEST-JITR-157`, 3 面ローテーション・被チェイン解除テスト |
| 継続先の一致と `head` / `opcode` 出口 | [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean): `TraceExit.linked_unlinked`（スタック書戻し済み条件での直接連結と再判定一致）, `opcode_once` | `TEST-JITR-150`, `TEST-INTP-110` |
| 3 面キャッシュ代謝・容量境界・Oldest 非標的連結 | [Cache.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Cache.lean): `new_chains_never_target_oldest`, `BankCapacity.place_valid`, `BankCapacity.totals`, `BankCapacity.visit_order`, `BankCapacity.saturated`, `descriptor_insert_slot_in_bounds`, `descriptor_insert_full_rejects` | Oldest ヒット時のキャッシュ非書込み・空キャッシュ復帰・SHM 剥奪無効化は `jit_runtime_test_spec.md` で確認 |
| W^X 保護 | [Permissions.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Permissions.lean): `wxInvariant_preserved_by_op`, `canPatch_excludes_canExecute`, `beginWrite_disables_execute`, `sealExecute_disables_write`（抽象状態遷移） | パッチ境界検査テスト・実機 MPU 検証（ARMv8-M） |
| 前方チェイン・後方辺計数・yield 分割 | [Jit.lean](experiments/lean4/Fireball/Budget/Performance/Jit.lean): `scan_bound`, `scan_composition`, `drain_bound`, `outbound_probes`, `run_bound`, `execution_work`, `charge_mono`, `decision_bound`, `compile_target` / [Yield.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/Yield.lean): `loop_threshold_reaches_yield`, `untaken_branch_does_not_count_as_backedge`, `yieldSlices_restore`, `yield_threshold_preserves_history` / [JitDispatch.lean](experiments/lean4/Fireball/Tier3/Integration/JitDispatch.lean): `Backedge.no_replay`, `resume_once`, `resume_after_pc_writes`, `backedgeReturn`, `landingEvents`, `backedgeEvents` / [TraceHits.lean](experiments/lean4/Fireball/Tier3/Plugins/Jit/TraceHits.lean): `accountedEdges_exact` | 実行経路の判定列生成・所定位置停止・後方辺 yield は `TEST-JITR-35`, `63`, `67`, `69`, `73`, `76`, `77` 等で確認 |

### 7.2 検証基盤との連携
キャッシュ代謝・Oldest 実行専用挙動・SHM 剥奪無効化・物理 W^X 保護の具体動作はテスト仕様側で確認し、データ構造の索引境界と抽象遷移は上記の Lean 4 定理と対応づける。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md) である。QA 専用計測契約は [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md) を正本とする。

## 8. 設計判断と参考実装

### 8.1 コンパイル時期

協調実行中のゲストはアイドル状態を経ずに計算を続けられる。そこで昇格を基本ブロックへの進入だけで決める。T 回目の進入には当該ブロックのコンパイル時間を計上する。COOS の idle hook や yield 時の処理に昇格を委ねない。

### 8.2 コンパイル採否とキャッシュ代謝

- **採否の寿命**　同じモジュールと構成を接続している間、候補外とコンパイル不成立の入口は観測不要のままとし、再試行しない。全枠共通の配置判定は枠の空きや実行順に依存しない。退役で計数を再開するのは実際に常駐していた入口だけとする。
- **明示的な破棄**　JIT の切断（TS の `flush`）では常駐情報を破棄し、全入口の観測を停止する。再ロードによる新規接続では候補判定から開始する。
