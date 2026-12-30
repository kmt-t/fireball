# JIT ランタイム管理 コンポーネント設計書 {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     implementation: experiments/tssim/src/tier3_plugins/jit/jit_runtime.ts
     benchmark_spec: benchmarks/jit_runtime_bench_spec.md
     benchmark: ../../../experiments/tssim/benchmarks/wasm_insn_bench.ts
     test: docs/qa/tier3_plugins/jit_runtime_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {JIT_MultiBuffer_Cache} {META_AccessDictionary} {META_BinarySearch} {LowOverhead} {HotspotHistory} {GLOBAL_PeriodicTask} {Runtime_BumpAllocator} -->

JIT ランタイム管理は、Tier 2 Interpreter へ任意接続する Tier 3 プラグインの実行拡張である。

- **責務の集約**: ホットスポット履歴、カード状態、コンパイル待ち列、常駐トレース索引、および 3 面コードキャッシュを Tier 3 拡張が単独で所有する（Runtime Event Sink とは別経路）。
- **BasicBlock 参照による $O(1)$ 選択**: Interpreter は `execution_context.current_block` が指す BasicBlock から、8bit の `jit_cache_reference`（値契約は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) 正本）を読む。常駐参照がないブロックでは JIT 検索を呼ばずに Interpreter を実行し、通常 dispatch で PC→trace 検索（`find_cached_trace_by_pc` や Radix 表）は使わない。
- **キャッシュと実行可能領域**: コードキャッシュはデータ用バンプアロケータと分離して管理する。パッチ区間外の書込みは API 契約で拒否し、ARMv8-M の物理メモリ保護方式は TBD とする。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->

本コンポーネントは **Tier 3 Plugin** に属し、BasicBlock 単位の常駐 trace 参照、3 面コードキャッシュ管理、局所アンリンク、ホットスポット検出を担当する。コード生成コアは [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) が担当する。

### 2.1 JIT サブシステムのデコンポジション
<!-- traceability: {JIT_AssemblyStencilCodegen} -->

- **[jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md)**: 命令テンプレートを用いたネイティブコード生成および静的命令エンコードを担当する。
- **[jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md)**: ホットスポット履歴、カード更新・コンパイル要求、BasicBlock index からの trace 参照、キャッシュローテーションを担当する（`{JIT_MultiBuffer_Cache}`）。

### 2.2 実装責務と依存方向
<!-- traceability: {META_ContractImplSplit} {META_StaticDI} {META_3TierSeparation} -->

| コンポーネント | 所有する責務 | 依存先 |
| :--- | :--- | :--- |
| **Tier 3 Native JitRuntime** | 候補選択、履歴リング・分析、コンパイル待ち列、カード状態遷移・エイジング、常駐索引、3 面ローテーション、被チェイン管理、実行可能領域の所有 | Tier 2 実行状態契約、Tier 3 コンパイラと共通コード |
| **Tier 3 Native Trace Compiler** | Loader 所有の WASM コードを走査し、1 回の呼出しで 1 trace を生成 | Loader の借用 WASM コード、Tier 3 共通コード |
| **Tier 2 Runtime / Interpreter** | `current_block` と注釈済み辺を管理し、接続時は Tier 3 拡張へ境界を委譲 | Tier 1、Tier 2 実行契約 |

- **借用領域契約**: 上位 Runtime 構成から受け取る保存領域の先頭アラインメント違反は、失敗を返さず `assert` で停止する。
- **不変表と非公開境界**: 命令スコア表と Runtime API 関数表は不変データとし、履歴・待ち列・キャッシュ内部構造や QA 計測 API は製品 ABI へ露出しない。
- TS 参照実装は FAST 積和を Runtime API 表のスロット 14 に割り当てる。既存の引数・結果領域に 3 入力をビット列で渡し、読出し後に結果領域を更新する。Interpreter と同じ単一丸め演算を使う。
- **JIT 無効構成**: JIT 無効時は履歴、コンパイラ、実行可能領域を合成しない。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {WasmCodeSectionPC} -->

- **WASM プログラムカウンタ (`UnifiedPC` / `wasm_pc_t`)**: モジュール内 Code section payload 相対オフセット（命令先頭バイト）。モジュール横断キーは `(module_id, pc)` とする。
- **カード位置と容量**　Code セクション先頭からの相対 PC を使う。長さを L バイト、`FB_CONF_JIT_CARD_SHIFT` を S、幅を W = 2^S バイトとする。全関数で共通のカード番号は `pc >> S`（符号なし）、枚数は N = ⌈L / W⌉。末尾に端数があるときだけ最後の 1 枚を加える。Native は S を構成時に固定し、L が正なら `1 + ((L - 1) >> S)` で加算の桁あふれを避ける。L = 0 では N = 0 とし、エイジングも行わない。
- **カードマーキング表**　候補選択、観測、昇格、コンパイル、失敗抑止、退役で同じ番号と枚数を使う。各カードの状態は 2 bit で保持する。
  - `0: UNEXECUTED`（未実行）
  - `1: EXECUTED`（実行済み）
  - `2: HOT`（コンパイル要求中）
  - `3: COMPILED`（コンパイル済み・常駐 trace 対応あり）
- **コンパイル対象可否マスク（`{TrackableBlockMask}`）**: <!-- definition: {TrackableBlockMask} --> コード領域全体に対するカード単位の 1 bit マスク。通常命令を含み後続ブロックを持ち、命令別利得スコア閾値（`S_threshold = 9`、`{JIT_CandidateBitmap}`）を満たすブロックを候補とし、コンパイル失敗時は該当カードを解除する。trackable 変化・trace 設置/破棄時は、ブロックの `jit_cache_reference` を [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) の契約値に同期する。
- **カード管理領域**　各配列の端数を個別にバイトへ切り上げる。TS では取付時に候補判定を各 BasicBlock に反映してから、候補マスクをゼロクリアし、失敗したカードを 1 とするマスクに再利用する。カウンタ、状態表、更新表、マスクの合計は `N + ⌈N/4⌉ + 2 × ⌈N/8⌉` B。モジュール長で決まる配列本体の費用であり、固定長のカーソルやコードキャッシュは別途計上する。
- **カード更新表とエイジングカーソル**: `UNEXECUTED` から `EXECUTED` への遷移時に該当カードの dirty bit を立てる 1 bit 表（`fireball::bit_view<1>`）と、巡回位置を保持するカーソル。
- **JIT エントリ表と全バンク索引**: 各バンクが `head_pc` 昇順のエントリ配列（各最大 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件）を持ち、全バンク共通の参照配列（最大 `FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY` 件）で索引する。Oldest バンクの常駐 trace は所在を変えずその場で実行する（`{JIT_OldestExecuteOnly}`）。 <!-- definition: {JIT_OldestExecuteOnly} -->
- **コード領域（`{JIT_MultiBuffer_Cache}`）**: <!-- definition: {JIT_MultiBuffer_Cache} --> 総サイズ `FB_CONF_JIT_CACHE_SIZE`（ページ単位 `FB_CONF_JIT_CACHE_PAGE_SIZE`）を非エビクションの共通コード領域（`FB_CONF_JIT_COMMON_CODE_SIZE`、先頭に chain dispatcher と Runtime API 表ポインタ）と `FB_CONF_JIT_NUM_BUFFERS` 面バンク（各 `FB_CONF_JIT_BANK_SIZE`）へ分割する。ARMv8-M の物理配置と先頭領域サイズは TBD とする。
- **容量の合成**　各面がバイト容量と記述枠数を守れば、全体の上限はそれぞれ面数と各上限の積になる。共通コードは別途 1 回だけ計上する。全体件数の再判定は不要。TS の 3 面構成では全体の記述枠数が共通ディスパッチャの 72 枠を超える構成を初期化時に拒否する。
- **生成時のスロット番号**　TS は再利用枠、未使用枠の順に次の番号を参照する。全枠使用中なら各面も満杯なので、Oldest の退役で最後に解放する番号を予告できる（`BankCapacity.saturated`）。生成から登録まで他の登録・退役を挟まない。生成失敗時はバンクと枠を変更しない。成功時は予告した番号を確保し、必要な退役が完了してから新しい trace を公開する。
- **オンデマンドコンパイルキュー（`{JIT_ReverseCompilationOrder}`）**: <!-- definition: {JIT_ReverseCompilationOrder} --> `HOT` 到達ブロックを保持する固定容量 LIFO キュー。既定構成では HOT 到達時に即時コンパイルしてキューを空にし、遅延コンパイル（`idle`）構成を選択した場合のみ idle hook および満杯時に処理する。後続ブロックから先に常駐させて直線 chain を張る。 `{GLOBAL_Policy_Memory}`
- **被チェイン逆引きテーブル**　接続先の各面に `u8` の件数と固定長配列を置く。1 件は bit 7 が出口（0 は通常、1 は分岐）、bit 6..0 が接続元スロット。全常駐枠数は 128 以下とし、各面の上限 `K = FB_CONF_JIT_MAX_INBOUND_CHAINS_PER_BANK` は両出口で共有する。同じ接続元から同じ接続先への 2 出口も各 1 件を使う。
- **登録と変更**　各出口は未接続か、接続先の面にちょうど 1 件登録される。同一接続は何も変更しない。Oldest への新規連結は禁止する。同じ面内の接続先変更は登録を維持する。別の面への変更では先に空きを調べ、満杯なら元の接続を保つ。未接続のままなら既存の Interpreter 復帰経路を使う。空きがあれば旧登録を解除して新しい面の末尾に追加する。新規追加は定数時間、個別解除は最大 K 件を探索し、末尾要素で穴を埋めて件数を減らす。
- **chain メタデータ（`{JIT_LazyChaining}`）**: <!-- definition: {JIT_LazyChaining} --> 直線後続・前方/後方 `br`・関数内 `if`/`br_if`（2 出口）の `next_block` ポインタと `trace_offsets` 経由の解決を管理する。
- **実行履歴バッファ（`{HotspotHistory}`, `{HistoryBuffer}`）**: <!-- definition: {HotspotHistory} --> <!-- definition: {HistoryBuffer} --> `(block_index, unified_pc)` の 8 バイトレコードを保持する固定容量リング（容量 `JIT_HISTORY_CAPACITY`）。既定の即時コンパイル構成では記録オーバーヘッドを避けるため使用せず、遅延コンパイル（`idle`）構成を選んだ場合のみ Interpreter 実行境界で記録・分析する（JIT trace/chain 実行中は記録しない。Tier 2 `{RuntimeEventSink}` や Tier 3 `GuestProfiler` とは別機構）。

### 3.2 内部ブロック図
```mermaid
flowchart TD
    Search[BasicBlock start PC] --> Block[Resolve sorted Loader BasicBlock array]
    Block --> Ref[Read BasicBlock jit_cache_reference O1]
    Ref -->|Resident trace reference| Exec[exec_trace native code]
    Ref -->|No trace reference| Interp[Interpreter dispatch]
```

### 3.3 主要なデータ構造一覧

| 項目名 | 機能と役割 | 型分類 | サイズ・制約 |
| :--- | :--- | :--- | :--- |
| BasicBlock の JIT キャッシュ参照 | 常駐エントリの枠番号を保持し、PC 再検索を省く | Loader BasicBlock 内 `u8` | 常駐枠番号または未常駐マーク（[`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md) 正本） |
| 全バンク参照索引 | `head_pc` 順の常駐エントリ位置を保持する | 固定長配列 | 最大 `FB_CONF_JIT_CACHE_TOTAL_ENTRY_CAPACITY` 件 |
| バンク別エントリ配列 | 各バンクの `head_pc` 昇順エントリを保持する | 固定長ソート配列 | 各バンク最大 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件 |
| カードマーキング表 | カードごとの 2-bit 状態表 | `fireball::bit_view<2>` | ⌈N/4⌉ B |
| 観測カウンタ | HOT 判定 | 飽和 u8 配列 | N B |
| 対象可否マスク | 候補判定と失敗抑止 | 1 bit 配列 | ⌈N/8⌉ B |
| カード更新表 | `EXECUTED` 遷移済みカードの dirty ビット表 | `fireball::bit_view<1>` | ⌈N/8⌉ B |
| 被チェイン逆引きテーブル | 接続先の面から接続元と出口を引く | 面ごとに件数 1 B と固定長配列 | `FB_CONF_JIT_NUM_BUFFERS × (1 + K)` B、既定で 99 B |
| 履歴バッファ | 観測済み基本ブロックの履歴リング | 固定容量リング | `(block_index, unified_pc)` の 8B レコード |

## 4. 動的モデル

### 4.1 アルゴリズム

#### 基本ブロック適格性評価（`{JIT_StaticBenefitScoring}`, `{JIT_CandidateBitmap}`）
- **`opcode_benefit_table` (`BitView<4>`)**: ROM 上の 128 バイト表に命令ごとの機械語短縮スコア（`int4_t`: `-8`〜`+7`、1 スコア≒2 命令短縮）を定義する（`{JIT_StaticBenefitScoring}`）。 <!-- definition: {JIT_StaticBenefitScoring} -->
- **`jit_candidate_bitmap` (`BitView<1>`)**: 各基本ブロックの合計スコア $\sum_{op \in BB} score(op)$ が閾値（`S_threshold = 9`）以上のカードのみ `1` に設定し、極小ブロックの履歴記録を $O(1)$ でスキップする（`{JIT_CandidateBitmap}`）。 <!-- definition: {JIT_CandidateBitmap} -->

##### 命令別短縮利得スコア定義台帳 (`opcode_benefit_table` / `int4_t`)
<!-- traceability: {JIT_StaticBenefitScoring} {JIT_CandidateBitmap} {WasmFCSubset} -->

| スコア (`int4_t`) | 換算短縮命令数 | 分類と特性 | 該当 WASM 命令 |
| :---: | :---: | :--- | :--- |
| **`+7` (MAX)** | 約 +14 命令短縮 | 32bit 整数加減算・基本ビット論理・シフト | `i32.add`, `i32.sub`, `i32.and`, `i32.or`, `i32.xor`, `i32.shl`, `i32.shr_s`, `i32.shr_u` |
| **`+6`** | 約 +12〜13 命令短縮 | 整数乗算・比較・即値・ローカル操作（`i32.clz`/`ctz` は API 経路） | `i32.mul`, `i32.eqz..ge_u`, `i32.clz/ctz`, `*.const`, `local.get/set/tee` |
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
2. **観測と昇格**: `FB_NATIVE_JIT_NO_TRACE_OBSERVED` のブロックだけ観測入口を呼び、通常命令を含むブロックの履歴を記録する。実行頻度が閾値に達したカードは `HOT` として待ち列へ積み、コンパイル・挿入成功で `COMPILED` へ遷移する（失敗時は Trackable Mask を解除、eviction/flush 時は `UNEXECUTED` へ戻す）。
3. **二重コンパイル抑止（`{GOTCHA-JITR-01}`）**: <!-- definition: {GOTCHA-JITR-01} --> 待ち列処理時にカードが既に `COMPILED` なら再コンパイルせずスキップする。
4. **3 面ローテーションと局所アンリンク（`{GOTCHA-JITR-03}`, `{GOTCHA-JITR-05}`）**: <!-- definition: {GOTCHA-JITR-03} --> <!-- definition: {GOTCHA-JITR-05} --> [`jit_compiler.md`](docs/components/tier3_plugins/jit_compiler.md) の配置サイズが 1 面の容量を超える候補は退役処理の前に除外する。1 面のバイト容量を `C`、記述枠数を `N > 0`、配置サイズを `L` とする。`L ≤ C − usedBytes` かつ `entryCount < N` なら Active に追加する。片方でも満たさなければ Oldest を退役させ、空になった面を Active にして 1 件を置く。退役前に逆引き表で被チェイン元のリンクを解除し、全ブロックの `jit_cache_reference` を更新・無効化して誤参照を防ぐ。
5. **Oldest のその場実行（`{JIT_OldestExecuteOnly}`）**: Oldest の常駐 trace はコピーや再配置をせずそのまま実行する。Warm からの既存 chain は維持し、Oldest への新規 chain 登録は禁止する。
6. **エイジングスイープ（`{JIT_CardAgingSweep}`）**: <!-- definition: {JIT_CardAgingSweep} --> ローテーション 1 回につき 1 ステップ実行し、Card Update Bitmap のカーソルから最大 `FB_CONF_JIT_AGING_STEP_SCAN_BYTES` バイト（非ゼロ処理上限 `FB_CONF_JIT_AGING_STEP_UNITS`）を走査して、`EXECUTED` カードだけを `UNEXECUTED` へ減衰させる（`HOT` / `COMPILED` は不変）。

#### エイジングスイープ手順（手順アクティビティ図）
<!-- traceability: {JIT_CardAgingSweep} {TrackableBlockMask} {AgingExecutedCardsOnly} -->

```mermaid
flowchart TD
    Start(["Bank rotation finished"]) --> Init["Set units_done = 0, scanned = 0"]
    Init --> More{"units_done < FB_CONF_JIT_AGING_STEP_UNITS and scanned < min(FB_CONF_JIT_AGING_STEP_SCAN_BYTES, ceil(C / 8))?"}
    More -- "No" --> Done(["Return to rotation"])
    More -- "Yes" --> Read["Read card update bitmap byte at cursor"]
    Read --> Zero{"Byte == 0?"}
    Zero -- "Yes" --> Advance["Advance cursor (wrap at end) and scanned = scanned + 1"]
    Zero -- "No" --> Bit["Take next set bit: card c"]
    Bit --> Scan["Read card c from code-region card table"]
    Scan --> Decay["Set EXECUTED to UNEXECUTED (HOT / COMPILED unchanged)"]
    Decay --> Clear["Clear dirty bit c"]
    Clear --> Rest{"Set bits remain in byte?"}
    Rest -- "Yes" --> Bit
    Rest -- "No" --> Count["units_done = units_done + 1"]
    Count --> Advance
    Advance --> More
```

#### BasicBlock index による直接解決フロー
<!-- traceability: {GOTCHA-JITR-05} {Loader_BasicBlockIndex} -->

```mermaid
flowchart TD
    Start(["Interpreter reaches block start PC"]) --> Context["Read current_block from execution_context"]
    Context --> Metadata["Read metadata through the resolved block reference"]
    Metadata --> Validate{"head_pc == execution PC?"}
    Validate -->|"No"| Assert["Internal contract assertion"]
    Validate -->|"Yes"| ReadRef["Read BasicBlock jit_cache_reference (O(1))"]
    ReadRef -->|"Resident trace reference"| ReturnTrace(["Use resident exec_trace entry (O(1))"])
    ReadRef -->|"No trace reference"| ExitInterp(["Continue Interpreter without a trace"])
```

#### 3面世代交代ローテーションと被チェイン局所アンリンク（責務シーケンス図）
<!-- traceability: {JIT_OldestExecuteOnly} {GOTCHA-JITR-03} {JIT_MultiBuffer_Cache} {JIT_LazyChaining} {JIT_CardAgingSweep} -->

Oldest の有効な k 件を順に読み、対応する出口を未接続に戻して件数を 0 にする。自己参照と面内循環もここで解除される。次に退役する n 件の trace のうち、他面に向く残りの出口をその面の配列から個別解除してから元の枠を再利用する。逆引き処理は k 件の読出しと 2n 出口の確認に加え、他面向け r 件（r ≤ 2n）について最大 rK 回のキー比較を行う。全バンク参照索引の削除とエイジングの費用は別に数える。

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
    Mgr->>Mgr: Run one C++ aging step
    Note over Mgr: Preserve HOT and COMPILED cards
```

### 4.2 状態遷移図
<!-- traceability: {AgingExecutedCardsOnly} -->
```mermaid
stateDiagram-v2
    [*] --> UNEXECUTED
    UNEXECUTED --> EXECUTED: First execution
    EXECUTED --> HOT: Threshold reached
    HOT --> COMPILED: Compilation done
    COMPILED --> UNEXECUTED: Cache evicted
    EXECUTED --> UNEXECUTED: Aging sweep
```

### 4.3 トレース実行時の境界整合と復帰
<!-- traceability: {JIT_RuntimeAPI} {DirectBytecodeExecution} {JIT_OldestExecuteOnly} -->

- **分岐と後方辺の扱い（`{TraceTwoExitBranchChain}`）**: <!-- definition: {TraceTwoExitBranchChain} --> 関数内 `if` と `br_if`（`result_words == 0`）は trace 末尾で分岐判定し 2 出口の `next_block` へ直接チェインする（関数脱出や `result_words != 0` の `br_if` は未実行終端として Interpreter CPS ハンドラへ渡す）。`br` は trace 内で実行・チェインし、後方 `br` は `loop_jump_count` 閾値（`FB_CONF_INTERPRETER_YIELD_THRESHOLD`）到達時に `loop_jump_count = 0` として遷移先（ループ先頭）で yield 停止する（同じ辺をハンドラ側で再計数しない）。復帰後に実行済み命令を再実行しない。
- **後方辺の計数と制御移譲（`{GOTCHA-JITR-08}`）** <!-- definition: {GOTCHA-JITR-08} --> 取得した後方辺は、遷移先の命令を実行する前に一度だけ計数し、閾値に達したら遷移先で停止する。JIT 昇格や常駐 trace への移譲が先に起きると、復帰せずに処理した辺が計数から抜け、次の反復の書込みが yield より先に見える。計数を別の経路へ引き渡す場合も、同じ辺を双方で数えない。
- **短小ブロック判定（`{GOTCHA-JITR-07}`）**: <!-- definition: {GOTCHA-JITR-07} --> ブロックの足切り判定は後続アドレスとの差分ではなく、自身の命令バイト数（`byte_span`）で行う（後方分岐ブロックの負差分による誤除外を防ぐ）。
- **関数復帰（`{JitReturnViaRuntimeApi}`）**: <!-- definition: {JitReturnViaRuntimeApi} --> JIT trace は native の `return` を生成せず、Interpreter と同じ Runtime API で関数復帰を実行する。
- `global.get`・`global.set` の Runtime API は、Loader が解決した命令の元の番号をトレースの API レコードから取り出し、実行中のモジュールの値配列を直接参照する。番号の範囲と書込み可否を毎回検査しない。インタープリタの 16 ビット注釈との一致を TEST-INTP-110 で照合する。
- **エイジング分離（`{AgingExecutedCardsOnly}`）**: <!-- definition: {AgingExecutedCardsOnly} --> エイジングは `EXECUTED` カードのみを対象とし、`HOT` と `COMPILED` は変更しない。
- **スタック入口契約**: 関数入口で Loader が記録した最大オペランド高を検査し、関数途中の trace 入口では再検査しない（`experiments/lean4/` および実行テストで検証）。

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
    Target -- "いいえ" --> Return["終端dispatcherだけがmetadataをcontext.relへ渡し、body_end_ipをcontext.ipへ設定してtrueを返す"]
    Return --> Setup["JIT ハンドラがスタックと注釈位置を復元"]
    Setup --> Terminator{"終端メタデータが示す継続先"}
    Terminator -- "未実行の終端命令またはブロック途中" --> Handler
    Terminator -- "新しいブロック先頭" --> Start
```

## 5. インターフェース定義

### 5.1 公開API

| 項目 | 内容 |
| :--- | :--- |
| **Interpreter 拡張境界** | Interpreter は判定点で `jit_cache_reference` を読み、常駐参照があれば `trace_entry_address` 経由で実行する（契約の正本は [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)）。 |
| **内部閉鎖性** | 候補選択、履歴分析、キャッシュ更新、コンパイル要求は Tier 3 拡張内部に閉じ、Tier 2 に専用操作 API を追加しない。 |
| **拡張なし構成** | JIT 拡張未接続時は通常の Interpreter CPS ディスパッチのみを実行する。 |

## 6. 制約達成の方策

- **性能制約**: `current_block` と `jit_cache_reference` の直接参照により、未コンパイルブロックでの探索コストをゼロにする。
- **メモリ制約（`{JIT_MultiBuffer_Cache}`, `{JIT_OldestExecuteOnly}`）**: 各 `FB_CONF_JIT_CACHE_BANK_ENTRY_CAPACITY` 件の `FB_CONF_JIT_NUM_BUFFERS` 面循環バッファを用い、固定予算内で運用する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {AgingExecutedCardsOnly} {JIT_MultiBuffer_Cache} {JIT_OldestExecuteOnly} -->

- **カードの範囲と容量**　有効 PC を含むカード番号の一意性と範囲内性、全域を覆う最小枚数、各密配列を収容する最小合計バイト数を示す（`CardLayout.unique_index`, `CardLayout.index_valid`, `CardLayout.minimal`, `CardLayout.bytes_cover`, `CardLayout.bytes_minimal`）。
- **被チェインの整合性**　出口の符号化が可逆であり、登録後も重複がなく上限以内であること。満杯で新規登録を拒否し、末尾交換で残りのキーを保持し、退役後も順方向の接続と逆引きが一致すること（`Inbound.roundtrip`, `Inbound.register_valid`, `Inbound.full_rejects`, `Inbound.swap_delete`, `Inbound.retire_consistent`）。
- **3 面キャッシュ代謝と容量境界**: Oldest ヒットでキャッシュへ書込まず、新規チェインは Oldest を標的にしないこと（`oldest_hits_do_not_write_cache`, `new_chains_never_target_oldest`）。各面のバイト数と件数の上限から全体の上限を導き（`BankCapacity.place_valid`, `BankCapacity.totals`）、索引参照時は後続 PC を厳密照合すること（`indexed_trace_lookup_checks_the_exact_successor_pc`）。
- **W^X・活性・再試行抑制とエイジング安全**: 抽象 W^X 不変性、空キャッシュ復帰、ダングリングチェイン不在、失敗ブロックの再試行除外、追い出し後の再コンパイル可能性を保つこと（`w_xor_x_safety_proof`, `cache_liveness`, `no_dangling_chain`, `compiled_requires_hot_transit`, `compile_failure_excludes_block_from_retries`, `eviction_always_recompilable`）。エイジングが `HOT`/`COMPILED` を落とさず、`EXECUTED` カードが有限回で老化または昇格すること（`aging_never_drops_compiled`, `aging_never_drops_hot`, `executed_card_eventually_ages_or_promotes`）。
- **ホットスポット履歴の分離・境界解析・寿命**: 新規先頭判定、メモリ補助継続や制御専用区間・JIT 単独実行での非記録、Event Sink からの履歴独立、境界での未解析履歴処理、上書き近似通知、無効時無割当および破棄時解放を保証すること（`new_block_head_requires_judgment_entry`, `memory_helper_continuation_does_not_lookup_or_record_again`, `control_only_intervals_do_not_lookup_or_record`, `jit_only_execution_does_not_record_or_analyze_hotspots`, `hotspot_history_is_independent_from_runtime_event_sink`, `pending_interpreter_history_is_analyzed_at_boundary`, `overwritten_history_is_reported_as_approximate`, `disabled_jit_extension_has_no_history_storage`, `runtime_destruction_releases_history_storage`）。
- **循環チェインと後方分岐計数**: 循環ウォークの有界性、しきい値での yield 到達、未成立分岐の非計数、後方分岐の二重計上禁止、退役先への残留リンク不在を保つこと（`cyclic_chain_walk_is_finite`, `cyclic_chain_body_count_is_distinct_and_bounded`, `loop_threshold_reaches_yield`, `untaken_branch_does_not_count_as_backedge`, `backward_br_backedge_is_counted_at_most_once`, `retired_cycle_target_has_no_resident_inbound_link`）。
- **中断と再開による分割**。同じ有限の分岐判定列を与えたとき、yield ごとに分割した区間を順に連結すると元の列に戻る（`yieldSlices_restore`, `yield_threshold_preserves_history`）。未停止で計数が閾値未満の状態から始めると、各 yield で消費した閾値の総和と終了時の残数の和は、初期計数と取得した後方辺数の和に等しい（`accountedEdges_exact`）。実行経路が同じ判定列を生成し、所定の位置で停止することは別途検査する。

### 7.2 検証基盤との連携
キャッシュ代謝・ホットスポット境界・循環チェイン契約は実行テストで検証し、データ構造境界とメモリ安全性は本番 C23/C++23 実装に先立ち `experiments/lean4/` の Lean 4 で検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は [`jit_runtime_test_spec.md`](docs/qa/tier3_plugins/jit_runtime_test_spec.md) である。QA 専用計測契約は [`jit_runtime_bench_spec.md`](docs/components/tier3_plugins/benchmarks/jit_runtime_bench_spec.md) を正本とする。

## 8. 設計判断と参考実装

### 8.1 コンパイル時期と待ち列処理

- 既定は HOT 到達時の**即時コンパイル**とする（履歴リング記録の常時オーバーヘッドを避けるため）。
- 明示的に遅延コンパイル（`idle`）構成を選んだ場合のみ履歴を記録し、全タスク idle 時およびキュー満杯時の協調境界で待ち列を処理して未処理候補を持ち越さない。

### 8.2 コンパイル採否とキャッシュ代謝

- **方針**: 3 面ローテーションと Oldest のその場実行を基本とし、スラッシング抑止や再試行回復の具体的ヒューリスティックは Tier 3 内部に閉じ込める。
- **不変条件**: 採否・回復用の内部状態を Tier 2 Runtime や Guest Profiler へ露出せず、失敗・却下ブロックの無限再コンパイルを防止する。
