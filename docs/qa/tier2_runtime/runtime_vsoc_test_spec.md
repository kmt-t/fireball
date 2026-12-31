# vSoC (統合実行エンジン) テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md)
本書はvSoCの統合責務、割り込みとデバッガの協調、およびマルチモジュールリンクを対象とする。

## 2. テストケース一覧

### ハーネス統合 (runtime_vsoc.md (Harness))
<!-- traceability: {CPS_3Args} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-01 | vSoCはTier3実装の内部ヘッダに依存しない | - | 依存関係と`vsoc_harness`のメンバ型を確認 | 具象依存型はハーネスのメンバ型としてコンパイル時に固定する。依存注入に仮想呼出しや実行時型探索を使わない。C ABIコールバック境界は対応するABI契約に従う | `{META_StaticDI}` |
| TEST-VSOC-02 | Interpreter/JIT entry signature | インタープリタ実行/JIT実行の双方 | 実行入口と関数ポインタ型を確認する | Interpreter handlerとJIT trace entryはいずれも4引数`(ctx, ip*, sp*, rel*)`を使い、先頭3引数が実行状態を表す。`rel`は定数領域ポインタであり、各trace入口でそのtraceの定数領域先頭を指す。ローカル基点はctx内、値は共有スタックにある。物理配置は対象ABI定義で確定し、ARMv8-MはTBD | 「実行エンジン委譲」 |
| TEST-VSOC-03 | 静的デバイスの結合 | vSoC を生成しモジュールをロード | IPCR と vIRQ を読み、動的な再登録 API の有無を確認する | 固定ページから有効値を生成し、保留中の登録値を公開しない。再登録 API はなく、TLB 統計は変化しない | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |

### LOOP後方分岐yieldとJITキャッシュ協調
<!-- traceability: {JIT_BackedgeYield} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-10 | LOOP後方分岐は有限回数で協調境界へ戻る | Interpreterの有限な`FB_CONF_INTERPRETER_YIELD_THRESHOLD` | しきい値前後の分岐回数とyield境界を確認する | 各取得済み後方分岐で実行状態を更新する。しきい値到達までは命令実行を続け、`run_step` が yield statusを返す。RuntimeEngineはstatusをSystemへ伝える。Interpreter単独実行とHybrid JITで同じ条件を使う | ``ADR-VSOC-01``, `runtime_vsoc.md` |
| TEST-VSOC-11 | 保留interrupt-eventの構成 | - | 保留イベント構造を確認 | `vector_id`、`source_id`、`cause_code`、`payload0`、`payload1`の固定5ワードで保持される | `{GLOBAL_InterruptWakeup}` |
| TEST-VSOC-13 | IRQ/JITレース不在 | JIT実行中に割り込みイベントが待機 | 形式検証プロパティを確認 | JITコード実行中は割り込みハンドラを開始せず、COOS協調境界から配送する(`AG(Not(handling_irq & jit_mode))`) | `irq_jit_race_freedom_proof` |
| TEST-VSOC-14 | 抽象モデル上のflush完了性 | dirty状態になったキャッシュ | 境界遷移とflush完了契約を確認 | dirty状態からflush完了状態へ到達する（実時間の期限は対象外） | `runtime_vsoc.md` `dirty_cache_eventually_flushes` |
| TEST-VSOC-15 | 世代の逆行不在 | 3面ローテーション | 各バンクのgeneration cookieを確認 | 全バンク一括更新され、逆行・不一致が生じない | `runtime_vsoc.md` `generation_monotonicity_across_banks` |
| TEST-VSOC-16 | Purgeと回収の不可分性 | ローテーション時 | Oldestバンクのpurge処理を確認 | Purgeとエントリ表スロット回収が同一トランザクションで行われ、未回収スロットが蓄積しない | `runtime_vsoc.md` `bounded_cache_rotation_memory` |
| TEST-VSOC-17 | 不変条件違反の反証確認 | JIT/割り込み分離・境界復帰 | 境界検査と異常系テストを確認 | JIT実行中の割り込み不変条件と後方分岐yield境界復帰が成立する | `runtime_vsoc.md` |

### vDMAとBulk Memoryの転送契約
<!-- traceability: {WasmFCSubset} {vDMA} {MemoryBoundaryCheck} {OwnershipTransfer} {GLOBAL_InterruptWakeup} -->

本節は転送の振る舞いを検査し、専用importのABIはTEST-SYS-20..TEST-SYS-22へ対応付ける。
転送範囲の正本は[`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)である。
内部の同期・非同期は転送対象と操作に応じる。
成功復帰には、いずれの方式でも転送完了とCPU可視性を要する。
保留とengine占有の検査は、それぞれを伴う転送対象と操作に適用する。
外部依存は、その契約を表す制御可能な境界doubleへ置換してよい。
製品ドライバや実機の確認予定を、モックによるソフトウェア検査の省略・延期の根拠にしない。

#### 入口別の契約と観測

| 入口 | 根拠 | 成功の観測 | 失敗の観測 | 入口固有の条件 |
| :--- | :--- | :--- | :--- | :--- |
| WASM `memory.copy` | `runtime_vsoc.md`の内部ゲストメモリコピーサービス、`wasm_instruction_set.md` | trapなく完了し、直後のguest loadが転送結果を読む | 開始前の不正端点はWASM memory trapとなり、全バック領域を保存する | memmove意味論を保つ。ゼロ長でも端点を検査する。リニアメモリ間はCPUで処理する |
| 専用 `vdma.start` import | `runtime_vmmio.md`の仮想DMAとの境界、`runtime_syscall.md`の専用ホストコール | WASI errno互換の0を返し、直後のguest loadが転送結果を読む | 定義された拒否は非0を返す。guestのエラー処理分岐で結果を記録する | 3つのu32引数を専用ハンドラへ渡す。汎用trapやvDMA制御レジスタを経由しない |

専用importのゼロ長と重複転送には、Bulk Memoryの追加保証を流用しない。
これらの期待結果は、専用APIまたは転送対象の契約で定義された範囲に限る。
開始後の失敗には、開始前の拒否と同じロールバック保証を課さない。
失敗を成功と誤認せず、停止の確認前にバッファを再利用しないことを観測する。

#### 因子、水準、組合せ

| 因子 | 水準 | 適用条件 |
| :--- | :--- | :--- |
| 入口 | 内部 `memory.copy`、専用import | 同じ転送データを別々の実guestで実行する |
| 転送元と転送先 | リニアメモリ、DYNAMIC、SHM、PASSTHROUGH | 全16方向を両入口で計画する。各端点に読出し・書込み可能な実マッピングを用意する |
| 長さ | 1、複数byte、端点の残容量、残容量+1 | 大小による実行経路の切替を期待しない。ゼロ長はBulk Memoryの独立ケースとする |
| 境界 | 内部、末尾に一致、実容量越え、ページ越え、u32加算の桁あふれ | vMMIO は各端点を 1 ページ内に収める。HAL・SHM の最終ページの余白はゼロ読出し・書捨て、Passthrough の実範囲外は拒否する。隣接ページが有効でも自動分割を期待しない |
| アラインメント | 整列、非整列 | RAM型バック領域を使う。実デバイスはそのアクセス契約に従う |
| 拒否箇所 | 転送元、転送先、両端 | 単独違反では他方を有効にする。両端違反ではエラーの優先順位を仮定しない |
| アクセス許可 | 許可、転送元の読出し拒否、転送先の書込み拒否、非所有者 | 方向ごとの共通アクセスゲートを検査する |
| TLB | 未充填、許可アクセス後 | SHMとPASSTHROUGHへ適用する。リニアメモリとDYNAMICをTLB因子へ入れない |
| 物理領域の関係 | 別領域、同一範囲、前方重複、後方重複 | 重複の期待値は `memory.copy` のmemmove契約から導く。仕様が許すマッピングだけを組み合わせる |
| 完了方式 | 同期、非同期 | 実際の転送対象と操作で決まる。FCから方式を生成しない |

正常転送の入口・転送元・転送先の3因子は、32構成すべてを検査対象とする。
次表はバルク転送に対応する資源間の `memory.copy` の経路を示す。Passthrough のレジスタがバルク未対応なら、転送元と転送先のどちらに指定しても、長さ 0 と正の長さで転送を拒否し、デバイスの操作関数と vDMA 実行部を呼ばない。
専用importは各構成で専用ハンドラへ接続する。

| 転送元＼転送先 | リニアメモリ | DYNAMIC | SHM | PASSTHROUGH |
| :--- | :--- | :--- | :--- | :--- |
| リニアメモリ | CPU memmove | 内部vDMA | 内部vDMA | 内部vDMA |
| DYNAMIC | 内部vDMA | 内部vDMA | 内部vDMA | 内部vDMA |
| SHM | 内部vDMA | 内部vDMA | 内部vDMA | 内部vDMA |
| PASSTHROUGH | 内部vDMA | 内部vDMA | 内部vDMA | 内部vDMA |

正常系は、次項の7因子で制約付きpairwise行を構成する。
範囲・権限の拒否、ゼロ長、alias、履歴、完了方式は独立したケースで検査する。
32構成の正常転送、両端の独立した拒否、次の高リスク条件は固定例にも置く。

- DYNAMIC の 256byte 実容量に対する offset 255・長さ 2 を試す。転送元の後半はゼロ、転送先の後半は破棄されることを確認する。
- SHMの `mapping_size` 末尾を1byte越える要求を、転送元と転送先で試す。
- 有効な隣接PTEを用意し、単一要求のページ越えを拒否する。
- 所有者がTLBを充填した後、非所有者の読出しと書込みを拒否する。
- 有効な転送元と不正な転送先を用意し、転送開始と部分更新がないことを確認する。
- 異なる仮想端点が同じ物理領域を指す重複copyを、前後両方向で試す。
- 拒否の直後に同じ有効マッピングで転送し、正常系が維持されることを確認する。

正常系の因子行は次項へ記載する。
因子行の網羅性確認と、転送試験の実行結果を分けて記録する。
既存の横断pairwise suiteは保持し、本節の転送方向や境界の証拠へ読み替えない。

#### 正常転送の構成行

次表はTEST-VSOC-67の実行入力である。
`copy`は内部 `memory.copy`、`import`は専用 `vdma.start` を表す。
領域名のLはリニアメモリ、DはDYNAMIC、SはSHM、PはPASSTHROUGHである。
offsetは各マッピングの先頭からのbyte数である。

各領域には、少なくとも128byteの読書き可能なRAM型バック領域を用意する。
転送元と転送先が同じ領域種別なら、一つのマッピング内の非重複範囲を使う。
DYNAMIC同士にも一つのHALスロットを使い、二重mapを要求しない。
異なる種別には別の物理領域を用意し、aliasの試験はTEST-VSOC-69へ分ける。
guestの結果記録とmarkerは、この表の転送範囲外へ配置する。

`cold`は対象PTEのTLB未充填、`warm`は正当なアクセスで充填後の状態である。
warmではS/Pの対象エントリを保持できるVPNを選び、実際のキャッシュ状態を確認する。
`n/a`は両端がL/Dの場合である。
全行で転送元の読出しと転送先の書込みを許可し、有効所有者から実行する。

7因子の候補を全列挙すると、有効構成は672通りとなる。
その構成から得る有効水準対165組と、入口・元・先の32構成を、次の32行で含む。
この網羅性は有限因子の列挙と集合比較で確認する。
実行コードと本表の行ID・入力の一致も独立したテストで検査する。
拒否、実容量末尾、ゼロ長、alias、非同期状態の網羅はこの集計に含めない。

| 構成行 | 入口 | 元 | 先 | 長さ | 元offset | 先offset | TLB |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| N01 | copy | D | D | 1 | 4 | 68 | n/a |
| N02 | copy | D | L | 1 | 4 | 68 | n/a |
| N03 | copy | D | P | 1 | 4 | 68 | warm |
| N04 | copy | D | S | 4 | 5 | 69 | cold |
| N05 | copy | L | D | 1 | 5 | 69 | n/a |
| N06 | copy | L | L | 1 | 4 | 68 | n/a |
| N07 | copy | L | P | 4 | 4 | 68 | cold |
| N08 | copy | L | S | 16 | 5 | 68 | warm |
| N09 | copy | P | D | 16 | 4 | 68 | cold |
| N10 | copy | P | L | 4 | 4 | 68 | warm |
| N11 | copy | P | P | 4 | 4 | 69 | warm |
| N12 | copy | P | S | 1 | 4 | 68 | cold |
| N13 | copy | S | D | 1 | 4 | 68 | cold |
| N14 | copy | S | L | 1 | 5 | 69 | cold |
| N15 | copy | S | P | 16 | 4 | 68 | cold |
| N16 | copy | S | S | 4 | 4 | 68 | cold |
| N17 | import | D | D | 4 | 4 | 68 | n/a |
| N18 | import | D | L | 16 | 4 | 68 | n/a |
| N19 | import | D | P | 1 | 4 | 68 | cold |
| N20 | import | D | S | 1 | 4 | 68 | cold |
| N21 | import | L | D | 1 | 4 | 68 | n/a |
| N22 | import | L | L | 1 | 4 | 68 | n/a |
| N23 | import | L | P | 1 | 4 | 68 | cold |
| N24 | import | L | S | 1 | 4 | 68 | cold |
| N25 | import | P | D | 1 | 4 | 68 | cold |
| N26 | import | P | L | 1 | 4 | 68 | cold |
| N27 | import | P | P | 1 | 5 | 68 | cold |
| N28 | import | P | S | 1 | 4 | 68 | cold |
| N29 | import | S | D | 16 | 4 | 69 | warm |
| N30 | import | S | L | 1 | 4 | 68 | cold |
| N31 | import | S | P | 1 | 4 | 68 | cold |
| N32 | import | S | S | 1 | 4 | 68 | cold |

#### テストケース

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-60 | リニアメモリ間のCPU copy | 両範囲が有効で非重複 | 大小・アラインメントの異なるcopyを実guestで実行する | CPU memmoveで全バイトが一致し、vDMA callbackを呼ばない | `{WasmFCSubset}`。TEST-WASM-70 の全領域比較と呼出し計数 [core_spec_diff.test.ts](experiments/tssim/tests/core_spec_diff.test.ts#L557) を共用。非重複は8 Bの例で、全サイズ・整列の網羅は未確認 |
| TEST-VSOC-61 | 重複・同一・ゼロ長copy | 有効なリニアメモリ端点 | 両方向の重複、同一範囲、ゼロ長を実行する | 独立した入力snapshotから導いた全メモリと一致し、vDMAを起動しない | `{WasmFCSubset}` |
| TEST-VSOC-62 | DMA完了前のguest再開禁止 | 非同期転送を伴う対象と操作を選び、境界double等で完了を保留できる。別のREADYタスクを用意する | 両入口で転送後にguest進捗markerとloadを置き、保留・完了後のguestとTCBの状態を観測する | pending中は次WASM命令へ進まず、既存COOS待機へ戻る。別READYタスクが実行される。転送完了とCPU可視性の確認後に成功復帰する。pending中の転送先不変や外部応答の無条件な有限完了は要求しない | `{vDMA}`, TEST-SYS-22 |
| TEST-VSOC-63 | 開始後失敗の成功誤認防止 | 転送対象が開始後失敗とその結果を定義する | 実対象または外部境界doubleから失敗を返し、両入口の結果と成功markerを確認する | 定義された失敗を返し、成功markerを実行しない。専用importはエラー分岐へ進める。部分転送のロールバックやタイムアウトによる停止・再利用を仮定しない | `{vDMA}` |
| TEST-VSOC-64 | 両端の全範囲検査と拒否時の保存 | sourceかdestinationの一方を範囲外にし、他方を有効にする | 両入口で、末尾一致・1byte越え・実容量越え・ページ越え・u32桁あふれを試す | 有効範囲だけ転送する。不正範囲は開始前に入口別の失敗を返す。全バック領域、所有者、マッピングを保存し、同じ有効領域を再利用できる | `{MemoryBoundaryCheck}`, `runtime_vmmio.md`、[dma_boundaries.test.ts](experiments/tssim/tests/dma_boundaries.test.ts) の `DMA range model`、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の `vDMA checks both endpoints`、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `TEST-VMMIO-11/28` |
| TEST-VSOC-65 | DMA書込みのCPU可視性 | CPU側とDMA側の可視性を分離できる対象または境界double。対象が許す非重複範囲を使う | destinationの旧値をCPU側へ残し、sourceと隣接byteへCPU書込みする。デバイス完了とCPU可視化を別々に制御する。復帰後にguestからdestinationと隣接範囲を読む | DMA前のsource clean/write-backとDMA後のdestination invalidateまたは同等処理がmemory barrierで順序化される。guestは可視化前に成功復帰せず、復帰後に転送結果を読み、隣接byteを保存する。実cache命令の効果は別途確認する | `{vDMA}` |
| TEST-VSOC-66 | engine占有による開始拒否の副作用なし | 対象driverの契約がengine占有時の開始拒否を定め、別の転送が同じengineを保持する | 両入口で新規要求を発行し、先行転送の状態も照合する | 定義された開始拒否を返す。拒否した要求の転送先を変更せず、先行転送の状態を破壊しない。解放後の有効要求は転送できる | `{vDMA}` |
| TEST-VSOC-67 | 全端点方向での同期完了 | 読出し可能なsourceと書込み可能なdestinationを別のRAM型領域に用意する | 32構成で異なるbyte列を転送し、成功直後にguest loadと成功markerを実行する | 入口別の成功結果、guest読出し、実バック領域が独立snapshotと一致する。転送元と転送先の隣接byte、所有者、マッピングを保存する | `{vDMA}`, `{WasmFCSubset}`, TEST-SYS-20。[dma_boundaries.test.ts](experiments/tssim/tests/dma_boundaries.test.ts) の `DMA synchronous visibility` は表の N01〜N32 を読み、同期転送直後の全転送バイトと marker、全領域と写像を検査。非同期完了と実機キャッシュは含まない |
| TEST-VSOC-68 | 転送方向ごとの権限・所有権検査 | 許可されたマッピングで、読出し権限・書込み権限・所有者の一つだけを不適合にする | 両入口、source側とdestination側、TLB未充填と許可アクセス後で試す | 転送元は読出し、転送先は書込みの許可を要する。非所有者を拒否する。拒否時に全byteと所有権を保存し、許可された要求は成功する | `{OwnershipTransfer}`, `runtime_vmmio.md`, TEST-SYS-21、[transfer_observations.test.ts](experiments/tssim/tests/transfer_observations.test.ts) の `DMA endpoint permissions`、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の `vDMA checks both endpoints`、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `TEST-VMMIO-11/28` |
| TEST-VSOC-69 | 仮想端点が異なる物理aliasのmemmove | 仕様が許すRAM型マッピングが同じ物理領域を指す | `memory.copy`で同一範囲・前方重複・後方重複を実行する | 仮想アドレスの大小や異なるFCに依存せず、転送前snapshotから導いた物理領域全体と一致する | `{WasmFCSubset}` |
| TEST-VSOC-70 | ゼロ長copyの端点検査 | 有効端点、リニアメモリ末尾と末尾+1、未マップ端点を用意する | `memory.copy`の長さ0を各端点へ指定する | リニアメモリ末尾は有効である。不正な端点はゼロ長でもtrapとなる。全byteを保存し、有効時だけ後続markerを実行する | `{WasmFCSubset}`, `{MemoryBoundaryCheck}` |
| TEST-VSOC-71 | 不適格なvMMIO端点の開始前拒否 | `memory.copy`にFC=12・予約FC・未マップのFC=13/14/15を指定する | source側とdestination側を独立に不適格にし、長さ1で実guestを実行する | WASM memory trapとなる。転送、制御レジスタ書込み、後続markerは発生せず、全バック領域を保存する | `{WasmFCSubset}`, `runtime_vsoc.md`、[transfer_observations.test.ts](experiments/tssim/tests/transfer_observations.test.ts) の `Guest copy preflight` |
| TEST-VSOC-72 | マッピング・所有権変更後のアクセス契約 | 既存APIでDYNAMICをmap/unmapするか、SHMをrevoke・移譲できる | 許可転送、変更、旧所有者の拒否、新しい有効所有者の転送を実行する | 各操作後の実byteと所有権が独立モデルに一致する。失効した許可をTLBから再利用せず、有効なマッピングで転送を継続できる | `{OwnershipTransfer}`, `runtime_vmmio.md`、[dma_history.test.ts](experiments/tssim/tests/dma_history.test.ts) の `DMA ownership history`、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `TEST-MEM-41`、[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) の `StdioHalResolver validates fixed buffers` |
| TEST-VSOC-73 | 非同期完了通知の協調境界 | 非同期対象の待機先が既存COOS経路に登録済みである | 完了を固定FIFOへ投函し、協調境界の前後でguestとタスク状態を比較する | ISR投函だけではタスク状態を変更しない。既存の境界配送で対象を再開し、完了とCPU可視性の確認後に成功復帰する | `{vDMA}`, `{GLOBAL_InterruptWakeup}`, TEST-SYS-22 |

#### 独立oracleと探索方法

固定例と生成例は、実NativeInterpreter・System・COOS・vMMIO・HALバッファを使う。
振る舞いを単位とする古典学派を採用し、実際の状態と副作用を検査する。
通常のRuntimeEngine境界で観測し、Interpreterの命令単位実行経路を追加しない。
外部の完了時刻や失敗を制御するdoubleは、実対象の既存境界へ接続する。
doubleによる結果を実機DMAやCPU cacheの証拠に数えない。
期待するtrapまたはerrnoを具体型で照合する。
任意の例外やテスト自身の `AssertionError` を捕捉して成功扱いにしない。

期待値は転送前に保存したbyte列とfixtureの既知の物理配置から導く。
製品のアドレス解決やコピー関数をoracleから呼ばない。
aliasでは物理領域ごとにsnapshotを一つ保存し、元byte列から期待転送先を作る。
領域全体を照合し、同じ物理byteへ複数の仮想端点が対応することも反映する。
非alias時だけ、転送元全体の不変を独立に要求する。
guest用の結果記録領域とmarkerは転送領域から分離する。
全メモリの期待値には、この記録処理の書込みも明示する。

| 技法 | 対象と生成範囲 | 各例で照合する結果 |
| :--- | :--- | :--- |
| 固定例・パラメータ化 | TEST-VSOC-60、TEST-VSOC-61、TEST-VSOC-64、TEST-VSOC-67..TEST-VSOC-71。32構成と高リスク例を明示する | 入口別の結果、guest直後load、全バック領域、隣接byte、所有者、マッピング |
| 制約付きpairwise | 正常転送の構成行N01〜N32。両入口、両端種別、長さ1/4/16、元offset 4/5、先offset 68/69、TLB状態を組み合わせる | 全行でTEST-VSOC-67の独立oracleを使う。入力設計の165有効ペアと32方向が、実行した行で覆われたかを記録する |
| Hypothesisのbyte転送 | TEST-VSOC-67、TEST-VSOC-69。RAM型領域の任意byte列、source/destination offset、残容量内の長さを生成する | 独立snapshotから導いた全領域との一致、隣接byte保存、完了直後のguest可視性 |
| Hypothesisの拒否入力 | TEST-VSOC-64、TEST-VSOC-68。一方を有効に保ち、もう一方の範囲か権限だけを違反させる | 開始前の拒否、全byte・所有者・マッピング保存、拒否後の有効転送成功 |
| Hypothesisの状態履歴 | TEST-VSOC-72。既存APIの許すmap、転送、unmap、revoke、所有権移譲を生成する | 各操作後の単純な独立モデルと実状態の一致。所有権喪失後に古いviewを使用しない |
| 形式契約 | `experiments/lean4/` および [`wasm_syntax_semantics.md`](docs/specs/wasm_syntax_semantics.md) に基づく範囲外更新禁止、CPU経路、保留中再開禁止、可視化前再開禁止 | Lean 4 定理と実行境界テストの照合。抽象性質の成立を実driverの証拠へ読み替えない |

生成する長さとoffsetはfixtureの実容量に制約する。
専用importの生成長は1以上とし、重複転送の生成は `memory.copy` に限定する。
リニアメモリの実末尾、DYNAMIC実容量、SHM実サイズ、ページ境界は固定例で補う。
生成件数、実行時間、Hypothesisの再現情報は実装時の検証実績へ記録する。
縮小された反例が固有の違反を示した場合は、読める固定回帰例へ保存する。

#### 検出する違反と実装順序

| 想定する違反 | 対応ケースと検出結果 |
| :--- | :--- |
| source/destinationの入替え、長さ・offsetの誤り、隣接byte破壊 | TEST-VSOC-67。異なる入力byte列と全領域oracleが不一致となる |
| 開始アドレスだけ検査する、4KB PTEを実容量と誤認する、加算をラップする | TEST-VSOC-64。開始前拒否または全領域保存が失敗する |
| sourceに書込み権限、destinationに読出し権限を使う、TLBで所有者検査を省く | TEST-VSOC-68、TEST-VSOC-72。方向別の許可結果または拒否後の状態が不一致となる |
| 仮想アドレスだけで重複を判定する、前向きコピーで元byteを破壊する | TEST-VSOC-69。独立した物理snapshotと一致しない |
| 長さ0で検査を省く、FC=12や予約FCへ転送する | TEST-VSOC-70、TEST-VSOC-71。必要なtrapがなく、後続markerが実行される |
| 開始受理を成功と扱う、可視性確認を省く、開始後失敗を成功へ変換する | TEST-VSOC-62、TEST-VSOC-63、TEST-VSOC-65。guest進捗または直後loadが契約に違反する |
| 拒否要求が先行転送を破壊する、ISRでタスクを直接READY化する | 適用対象のTEST-VSOC-66、TEST-VSOC-73。先行状態または協調境界前の状態が変化する |

最初に、同期対象で64、67〜72と生成試験を実装する。
TEST-VSOC-60、TEST-VSOC-61には、現在の生成範囲外にある実メモリ末尾の固定例を補う。
32構成の正常転送と両端の拒否を、実guestの両入口から検査する。
62、63、66、73は、外部転送サービスのモックへ接続して検査する。
65は、CPU側とDMA側の可視性を分離したモックで成功復帰の契約を検査する。
製品ドライバの操作順序は、その下位境界をモック化して検査する。
実機の適合確認は、これらのモック試験と独立して実施する。

設計した全ケースを実行済みとは扱わない。
受入れの証拠は、ケースと因子行の対応、独立oracle、直接観測、違反への検出感度である。
line/branch coverageは、抜けた経路を探す診断情報として記録する。

### vSoC Engineライフサイクル
<!-- traceability: {VSOC_Lifecycle} {OneRuntimeOneGuest} {ResourceLifecycle} {MultiModule_Support} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-20 | 初回ロード失敗と再試行 | 不正なWASMまたは開始関数のトラップ | タスク登録と復旧を試み、正常なWASMをロード | `Loading→Error`。実体は未公開で登録・復旧は拒否し、再ロードは成功 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-74 | 公開後のトラップ保持 | 入口で `unreachable` を実行 | 再呼出し・再開・ステップ・追加ロード・別名登録・割り込み配送を試みた後に明示復旧 | 元の障害、PC、スタック位置、メモリ、登録数を保持。タスク登録を拒否し、配送を保留。復旧後は書込み関数が成功 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-78 | 未完了の入口の保護 | 関数 f を準備後、yield、IPC 待ち、デバッガ停止、単一ステップで中断 | 同じ関数、別関数 g、未定義名、タスク起動を試し、元の呼出しを再開する。完了後に g を呼ぶ | 拒否で状態と直前の結果を保存し、IPC を再発行しない。yield 前後で拒否を挟まない場合とリングの全バイトとプロファイル列が一致する。f は 42、g は 7 を返し、独立した各 1 回で呼出辺はない | [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts)・[execution_context.test.ts](experiments/tssim/tests/execution_context.test.ts) |
| TEST-VSOC-79 | 同一ゲストの入口切替 | ブレークポイントで中断した入口とメモリ検査設定 | start が失敗する追加ロード後、同名・同じ PC の別モジュールを追加 | 失敗時は継続と設定を維持。成功時は旧設定を適用せず 7 を返す。登録数は 2、接続は同じ | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-80 | 管理側の再起動とセッションの寿命 | デバッグ実行、VM 1 枠 | タスク登録中と完了後に reset を要求し、次のロード開始時に旧実体を検査 | 拒否時は接続を維持。受理時は旧登録が空になり、旧セッションの W00 は 1 件。新しい接続を使い COOS は稼働を継続 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-81 | 検証済みの起動入力への切替 | 管理側の起動手順が選択するモジュールを変更 | 同じ VM 枠を再利用し、正常な起動と start のトラップを比較 | 旧セッションは両方で切断済み。成功時は新入口だけを登録し、失敗時は候補も破棄して停止 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-82 | 復旧後の継続失効 | 別モジュールの呼出し先、または yield 中に配送した vIRQ のハンドラでトラップ | Interpreter・JIT・デバッガ構成でロード直後、復旧前後、正常終了後に再開と単一ステップを要求する | トラップ中は元の障害を返す。停止中は PC、スタック位置、直前の結果、観測件数を保つ。復旧後の新しい入口でグローバル値を読み、それぞれ 0、1 を返す | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-83 | 全体終了と手動起動 | 未起動のゲストをロードし、サービスの処理中に全体終了または破棄を要求 | 同じ処理から直ちに、さらに終了処理完了後にも手動起動を試す。個別停止と比較する | 全体終了では登録・ヒープ貸与・入口準備が各 0 回。処理中は `guest_busy`、破棄完了後は `task_not_found`。個別停止では起動してゲストの書込みを確認できる | [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) §5.1、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)、`{OneRuntimeOneGuest}` |
| TEST-VSOC-21 | LOOP後方分岐しきい値到達でscheduler境界へ復帰 | C++ InterpreterまたはHybrid JIT実行中 | Interpreter設定の回数しきい値まで取得後方辺を実行する | しきい値到達後にC++ dispatchがyield statusを返す。中断中に昇格処理は行わず、RuntimeEngineは結果をSystemへ渡す | `{JIT_BackedgeYield}` |
| TEST-VSOC-22 | LOOPしきい値到達時にCOOSへ戻る | 同一LOOPの後方分岐を実行するJITトレース | Interpreterの`FB_CONF_INTERPRETER_YIELD_THRESHOLD`へ`loop_jump_count`が達するまで実行する | 後方辺を取った側が共通の回数を一度だけ更新する。しきい値に達した時点で遷移先を保存し、`run_step` が yield を返す。RuntimeEngineは`yield_requested`をSystemへ渡し、`System.run_guest()`は`on_yield()`後にCOOSへ制御を返す。イベント配送はCOOS境界の別処理として行う | TEST-VSOC-10, ``ADR-VSOC-01`` |
| TEST-VSOC-23 | デバッガとInterpreter拡張の同時接続拒否 | JITネイティブ実行拡張を接続したNativeInterpreter | native dispatch前にDebuggerをattachする | 接続時 `assert` で拒否され、DebuggerとJIT拡張は同じInterpreterに存在しない | `{DebuggerInterpreterComposition}` |
| TEST-VSOC-24 | アタッチ中のインタープリタ専用実行 | `Interpreter + Debugger` 構成 | デバッガをアタッチして `step()` または `continue` を実行する | PCを保持したままインタープリタだけが実行され、JITの動的切替とキャッシュ操作は発生しない | `{DebuggerInterpreterComposition}` |

### vIRQ登録と原因付き階層配送
<!-- traceability: {Asynchronous_Notification} {GLOBAL_InterruptWakeup} {TaskPollInterruptEvent} {MultiModule_Support} -->

TEST-VSOC-75 のスタック境界試験では、入口内の定義、直接 import、再 export 経由の 3 通りで同じ本体を使う。中断中の関数がローカル 1 語を保持し、ハンドラが 5 語を必要とするとき、全 5 語なら Global は変化せず破棄数は 1、全 6 語なら Global は 1 で破棄数は 0 とする。いずれも通常実行を再開して 42 を返す。残り 1 呼出し枠・オペランド 4 語でも本体が収まれば配送する。本体が Global に 9 を書いた後の内部呼出しで容量が不足した場合、同一モジュールでも別モジュールでも 9 を保持してトラップする。[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) では入れ子の呼出しを中断し、呼出し枠・ローカル・オペランドの容量を個別に 1 不足させる。入口での破棄数と本体の書込みを照合し、通常実行の再開結果が 42 となることを確認する。

TEST-VSOC-75 では [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で入口のハンドラと import したハンドラに `IPC_SEND`、`IPC_RECV`、`SYS_YIELD`、`sched_yield` をそれぞれ実行させる。最初のイベントでホストトラップとなり、IPC ルータ呼出しは 0 回、Global には操作直前の値だけが残り、破棄数は増えず次のイベントが FIFO に残ることを確認する。再開を要求しても同じトラップが残る。[syscall.test.ts](experiments/tssim/tests/syscall.test.ts) で同じ割り込み実行中にも IPC の名前解決が可能で、終了・再起動要求が拒否されることを確認する。

TEST-VSOC-50 の [virq_slot.test.ts](experiments/tssim/tests/virq_slot.test.ts) は [virq.c](experiments/tssim/tests/sdk/virq.c) を Clang wasm32 でビルドし、非公開表と export 表の双方で関数番号とポインタ値を区別する。export 表では同じバイナリを Node の WebAssembly で実行し、登録時のスロットが指定した関数そのものを指すことを照合する。TS では登録・解除前後の有効値、配送回数、5 引数を使ったゲストの書込みを番号指定と比較する。実行時に選択した非公開の static 関数への置換と復帰も境界前後で確認する。共有表では再 export を経た import を許可し、保留中のスロット置換で配送先が変わらないことを確認する。権限違反は `ACCES`、null、空要素、範囲外、型不一致、未 import の別定義は `INVAL` とし、保留値と有効値を保存する。

TEST-VSOC-50 は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で検証する。入口 A と B は同一 RAM を共有し、A は B のハンドラを import する。A の番号で登録後、B からの登録・解除が `ACCES` となり保留値を保存すること、協調境界後に A の番号で B の Global に 42 を書き込むことを確認する。B が直接解除を試みた場合と、公開前の start が旧入口 A の解除関数を呼んだ場合も有効値と保留値を保存し、A からの解除だけを次の境界で反映する。


| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-50 | 静的vIRQノードの登録 | root・4分類・デバイスの固定ノード | `virq.register` と `virq.register-slot` を実行 | 静的ノードだけが受け付けられ、親子関係と原因源表は変更されない。入口制約は下記のモジュール間試験で確認する | `runtime_vsoc.md` `register-virq-dispatcher` |
| TEST-VSOC-51 | WASM関数シグネチャ拒否 | 登録対象に不一致シグネチャの関数 | `fireball:host/virq.register` 経由で登録 | `(u32,u32,u32,u32,u32) -> u32` 以外は拒否され、有効登録を上書きしない | `runtime_vsoc.md` `register-virq-dispatcher` |
| TEST-VSOC-52 | COOS協調境界前の登録変更不可視性 | 有効登録A、保留登録B | C++のyield statusを受け取る前後に同じイベントを配送 | yield前はA、次のCOOS協調境界で変更反映後はBだけが観測され、途中状態は観測されない | `{GLOBAL_InterruptWakeup}` |
| TEST-VSOC-53 | 原因レコードの階層伝播 | root/category/deviceに登録済み関数 | ベクタ 256 に対し発生源 1、0 の順に投函する | 未登録の組は root も呼ばず vSoC の破棄だけが 1 増える。有効な組は `PASS_THROUGH` に従い root、分類、デバイスの順に 1 回ずつ呼ばれる | `runtime_vsoc.md` `dispatch-interrupt-event` |
| TEST-VSOC-54 | HANDLEDとREJECTの終端 | root・分類・deviceの3階層それぞれが終端結果を返す | 各階層で`HANDLED`と`REJECT`の計6組を実行する | 呼出し列とlast_pathが終端階層で止まる。HANDLEDは診断なしで終わり、REJECTはその階層の診断原因で終了する。FAULTへ再帰配送しない | `runtime_vsoc.md` `dispatch-interrupt-event` |
| TEST-VSOC-75 | vIRQ ハンドラ障害の隔離 | 原因 1・2・3 を投入し、先頭で Global 更新後に `unreachable` | 再配送・通常実行を試み、復旧後は原因を十進で追記して `REJECT` を返す | 障害時は 1 件で停止し Global は 1。復旧後は残り 2 件だけを順に処理し 123。入口の容量不足では中断中の実行を再開でき、内部呼出しの容量不足ではトラップを保持 | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)・[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| TEST-VSOC-76 | COOS 単一 FIFO と破棄の計数 | 容量 1 と 3、公開済みゲスト | 世代をまたいで再投入し、トラップ中の保留分の後ろにタスク宛て通知を投入 | 容量 1 では 2 件目を拒否し 1 件目を保存。容量 3 では後続タスクが起床し、保留分だけでは再スケジュールせず、受付試行 5 件をタスク 1 件・COOS 破棄 1 件・ゲスト引渡し 3 件に分解できる | [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts) |
| TEST-VSOC-77 | 同一ベクタの連続通知と入口切替 | 待機登録 1 件に原因 1・2 を投入 | 次のスケジュール前に入口切替成功・準備失敗・破棄を比較し、成功時は同じ関数番号を再登録 | 成功・破棄時は原因 1 だけを TCB に格納し、原因 2 は破棄を 1 件計数する。新入口は切替後の原因 3 だけを受け取る。失敗時は待機登録と 2 件の順序を保ち、タスクが原因 1、旧入口が原因 2 を取得する | [runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) |
| TEST-VSOC-55 | WASIポーリングとの分離 | vIRQイベントとHALポーリングハンドルが同時に存在 | 両経路を独立して処理 | vIRQ配送が`poll-check`/`poll-wait`を起動せず、ポーリングがvIRQ登録を変更しない | [`interface_wit.md`](docs/components/tier3_platform/interface_wit.md) のポーリング契約 |
| TEST-VSOC-56 | 再スケジュール世代境界でのCOOS再開可能実行 | C++ dispatch中にCOOSの再スケジュール世代が更新され、LOOP後方分岐yieldしきい値にも達する | `System.run_guest`をCOOSタスクとして実行し、別タスクの実行後にゲストを再開する | 再スケジュール世代はhandlerごとに読まず、後方分岐しきい値でC++ dispatchが戻った後にCOOS境界で観測する。同じ実行コンテキストから再開して結果を保持し、別タスクはゲスト完了前に実行される | ``ADR-VSOC-01`` |
| TEST-VSOC-25 | ブレークポイントヒットでDebugging状態へ | 任意の実行状態 | ブレークポイント到達 | `(any)→Debugging` | - |
| TEST-VSOC-26 | resume(interp)でインタープリタ実行を継続 | Debugging状態 | `resume(interp)`を呼ぶ | PCを保持したままInterpreterRunへ遷移し、JITキャッシュ操作を行わない | `{VSOC_Lifecycle}` |

### マルチモジュール動的リンク
<!-- traceability: {MultiModule_Support} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-30 | インポートセクションからのシンボル解決 | 複数モジュールロード済み | `resolve_symbol(module_name, func_name)` | Module Registryを介して正しく解決される | `MultiModule_Support` |
| TEST-VSOC-31 | インタープリタテーブルへのパッチ | シンボル解決成功 | `patch_interp_table(func_addr)` | 呼び出し先アドレスが正しくパッチされる | `interpreter.md` |

### `fireball_call`シグネチャの整合性

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VSOC-40 | `fireball_call` host-call の引数個数とパッキング | 汎用システムコール発行 | `fireball:host/trap` import の受け渡しを検証 | `fireball_call(id, arg0..arg5)`（計7引数）として統一され、6つの汎用引数がvMMIOレジスタを経由せずホストハンドラへ直接渡る。vIRQ/vDMA専用host callはこのABIに含めない | `{Syscall_Mapping}` |

### 実装上の注意点に対応する検証
<!-- traceability: {CPS_3Args} {JIT_BackedgeYield} {VsocRuntime_Layout} {Interpreter_LazyJITSwitch} {ExecutionContext_Layout} {EnvironmentPointer} {GOTCHA-VSOC-01} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-VSOC-01 | 準備失敗時の実行対象 | 初回と、中断中の旧入口がある場合を用意 | 不正バイナリ、start の trap を与え、登録通知と実行対象を調べ、正常な準備を再試行する | 失敗した候補の登録完了は 0 件。初回は呼出し・再開不可。追加時は旧入口だけが再開でき、既に出力したデータを再送しない。再試行の成功通知は 1 件。旧入口で登録した vIRQ と保留イベントは失敗後に解決・取得でき、入口切替成功後は両方残らない | 準備（[`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md)） |
| {CPS_3Args} | 命令handler後のディスパッチ | handlerが分岐後のPCを確定した状態 | ディスパッチの制御遷移を確認する | 確定したブロックから JIT ハンドラまたは命令ハンドラへ末尾継続し、命令ごとにはRuntimeEngineへ戻らない | `{JIT_BackedgeYield}`, [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md) |
| {JIT_BackedgeYield} | Interpreter設定によるLOOP後方分岐yield条件 | Interpreter単独またはHybrid JIT経路 | 分岐回数と実行状態を確認する | 実行contextのLOOP後方分岐数がInterpreter設定のしきい値に達した時だけInterpreterがyield statusをRuntimeEngineへ返す。両経路はInterpreter設定の同じ条件で復帰する | [`runtime_vsoc.md`](docs/components/tier2_runtime/runtime_vsoc.md)、``ADR-VSOC-01`` |
| {VsocRuntime_Layout} | `execution_context` レイアウトと委譲シグネチャ | WASMスタック初期化 | コンテキスト構成と関数ポインタ型を確認する | `execution_context`はリニアメモリのホスト基点、64bit有効サイズ、ローカル基点、Interpreter注釈プール位置（`rel`）を保持し、値スタックとローカル値領域の基点・現在位置・上限はポインタで保持する（物理サイズ・オフセットはARMv8-MでTBD）。Interpreter handlerと`exec_trace`は4引数`(ctx, ip*, sp*, rel*)`で呼び出し、TOS値を重複して渡さない | [`jit_abi.md`](docs/components/tier2_runtime/jit_abi.md)、`{ExecutionContext_Layout}`, `{EnvironmentPointer}`, `{VsocRuntime_Layout}` |

### JIT 昇格と scheduler の独立性
<!-- traceability: {GLOBAL_IdleDetection} {JIT_BackedgeYield} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-IDLE-01 | idle と昇格の独立性 | T 回目の直前まで計数する | scheduler の idle hook を実行してから同じ入口に再進入する | idle では参照値が変わらず、再進入で同期コンパイルして実行する | `runtime_vsoc.md`・`jit_runtime.md` |
| TEST-TIER-02 | Interpreter warm-up後のJIT trace実行 | 反復するfactorial loopを含むWASM関数 | 関数を実行し、結果、Interpreter/JIT実行数、ループ入口の参照とtrace常駐を確認する | 結果は120、Interpreter stepは3以上、JIT invocationは2となり、ループ入口の参照は常駐番号でtraceが常駐する | `runtime_vsoc.md`・`jit_runtime.md` |
| TEST-TIER-03 | 前方brの連結と分岐trace間のInterpreter CPS遷移 | 入れ子blockと複数のbranchを持つ関数、事前に常駐させたtrace | Interpreterから関数を実行し、chain有無、結果、JIT invocation、Interpreter stepを確認する | 前方brを持つsource traceは常駐のsuccessorへchainされ、結果は160、JIT invocationは2以上、Interpreter stepは0となる | `runtime_vsoc.md`・`jit_runtime.md` |

## 3. テスト検証実績と網羅状況

次の観測を区別して網羅状況を判定する。

- `TEST-VSOC-01..TEST-VSOC-03` はハーネスの依存先と静的デバイスの結合、`TEST-VSOC-30..TEST-VSOC-31` は名前解決と呼出し先への反映を追う。
- `TEST-VSOC-74` は Interpreter・RPN・JIT で確認する。デバッガ構成ではアドレス付きのステップ・続行でも PC が変わらないことを確認する。
- `TEST-VSOC-20..TEST-VSOC-22`、`TEST-VSOC-24..TEST-VSOC-26` はロード失敗・yield・停止後の実行状態と再開経路を確認する。
- `TEST-VSOC-11`、`TEST-VSOC-51`、`TEST-VSOC-54`、`TEST-VSOC-56` は割込みの保留、拒否、処理結果、再スケジュールの世代を照合する。
- `TEST-VSOC-13..TEST-VSOC-17` の競合・回収に関するモデル上の判定と、`TEST-IDLE-01`、`TEST-TIER-02..TEST-TIER-03` の idle・ウォームアップ・分岐時の実行経路を別に記録する。

### 現行 TS の観測と旧環境の区別

[`handoffs.test.ts`](experiments/tssim/tests/handoffs.test.ts) は yield 時のキュー順と WASI 出力、ロード失敗時の非公開を、[`runtime_logging.test.ts`](experiments/tssim/tests/runtime_logging.test.ts) は idle 境界の出力を検査する。以下の旧環境の件数・生成範囲は現行 TS や C++ の実績には含めない。

[vmmio.ts](experiments/tssim/src/tier2_runtime/vmmio.ts) の transferVdma は両端点を検査して同期コピーの完了後に復帰する。書込みコールバックの未完了は内部契約違反であり、保留やデバイスの失敗応答に変換しない。[dma_boundaries.test.ts](experiments/tssim/tests/dma_boundaries.test.ts) の同期成功と事前拒否は次の条件を満たす証拠に含めない。

- TEST-VSOC-62・73 は転送を保留でき、完了通知を COOS に結線した対象で確認する。投函直後、境界配送後、CPU 可視化後を区別する。一般の割込み配送だけでは転送への対応を判定できない。
- TEST-VSOC-63 は開始後失敗を定義する対象で確認する。開始前の拒否と分け、部分更新の有無によらず成功へ進まないことを両入口で照合する。

TEST-VSOC-64 と TEST-VSOC-72 は [dma_reference.ts](experiments/tssim/tests/dma_reference.ts) で試験入力から期待状態を更新する。両端が有効な場合だけ転送前のコピーを使って更新し、実装の PTE や転送結果から期待値を作らない。

- TEST-VSOC-64 は `memory.copy` と `vdma_start` で元と先を入れ替える。線形 RAM と PASSTHROUGH は実容量、DYNAMIC と SHM は最終ページの余白のゼロ読出し・書込み破棄を考慮する。隣接ページが有効でもページをまたぐ要求は拒否する。失敗時は trap または errno、転送本体の実行回数 0、全領域と PTE の保存、再転送を検査する。ゼロ長は前者のみで検査する。
- TEST-VSOC-72 は初期所有者とオフセットを変えた 4 系列で各 4 回、DYNAMIC を別実体に再マップし、SHM を実 IPC で往復させる。各操作後に PTE、所有者、RAM、返却済みを含む貸与領域を照合する。TLB 充填後に失効を確認し、旧所有者の読書きを Stage 3 で検査する。移譲中の SHM は両者の拒否を確認し、内容は次の grant 直後に新しい写像で照合する。

TEST-VSOC-68 と TEST-VSOC-71 は [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.translate` で片端の許否を決め、もう一端を有効な RAM に固定する。TS では次の観測を加える。

- TEST-VSOC-68 は `memory.copy` と `vdma_start` で各方向に 1 byte を転送する。TLB の未充填と許可アクセス後を miss・hit の増分で区別する。SHM は方向別権限と所有者、DYNAMIC は TX の所有者、共有 PASSTHROUGH は方向別権限を変える。拒否時は入口別の trap または errno、全領域の保存、許可条件での再転送を確認する。
- TEST-VSOC-71 は未マップの FC=13〜15、予約 FC=8〜11、FC=12 の IPCR・vIRQ・未登録ページを元と先にそれぞれ指定する。全 20 件でメモリトラップと RAM・SHM の保存を確認する。転送要求、転送本体、各幅のストア、後続の Global 更新は発生しない。有効な SHM 転送と制御領域への書込み試行で計数器も確認する。

### 旧 Python 環境の記録（同期 copy）

| 実際に観測する条件 | 設計との対応と限界 |
| :--- | :--- |
| 実NativeInterpreter・既存COOS経路。offset 0〜192、長さ0〜64のHypothesisと重複・同一・非重複・ゼロ長の固定例。全65536byteと独立snapshotを比較し、vDMA呼出し0を確認する | TEST-VSOC-60、TEST-VSOC-61。実メモリ末尾、vMMIO端点、非同期対象を含まない |
| 実guestの専用importと `memory.copy`。RAM→DYNAMIC、RAM→PASSTHROUGHの4構成で、4byteを転送し、直後loadと転送先全バッファ・隣接byteを確認する | TEST-SYS-20、TEST-VSOC-67の一部。32構成中4構成の実行に対応する。逆方向、SHM、vMMIO同士、物理cacheを含まない |
| ホストハンドラの直接呼出し。DYNAMIC転送先のoffset/長さを255/2、256/1、0/257にし、ゲストRAM全体、実バッファ全体、貸与とownerを保存する | 旧実容量境界の証跡。現行のパディング動作の証跡には含めない |
| 専用importへ解決したハンドラを実タスクコンテキストから直接呼ぶ。TLB未充填・所有者アクセス後の2条件で、全ゲストRAM・物理領域・owner・mapping_sizeを保存し、その後の所有者転送を確認する | TEST-SYS-21、TEST-VSOC-68、TEST-VSOC-72の一部。転送先SHMの非所有者拒否を検査する。実guest、転送元拒否、実所有権移譲を含まない |

### 旧 Python 環境の記録・vDMA転送の検証
<!-- traceability: {vDMA} {WasmFCSubset} {MemoryBoundaryCheck} {OwnershipTransfer} -->

旧環境の通常転送は guest から `System.run_guest` を通した。
bulkの拒否は同じRuntimeEngineの既存実行境界で構造化trapを直接観測する。
内部の `AssertionError` は成功扱いにしない。
期待byte列は転送前snapshotとfixtureで定めた領域配置から導く。
製品の転送処理や端点解決処理を期待値の計算へ使わない。
全guest RAM、HALバッファ、SHM実体、物理配列、IPCRレジスタ、PTEの所有者・範囲・許可を比較する。
HALのunmap後も保存を検査する際は、試験の信頼された観測側から固定スロットのbyteをコピーする。
guestの借用ビューをunmap越しに保持しない。

| 対象契約 | 直接観測する状態と限界 |
| :--- | :--- |
| TEST-VSOC-60、TEST-VSOC-61 | 既存の生成範囲に、65536byteメモリの最後の1byte、末尾同士のゼロ長、32768byteの重複copyを固定例で加えた。全byteとvDMA呼出し0を検査する |
| `TEST-VSOC-67、TEST-SYS-20` | 両入口とL/D/S/Pの全32構成（N01〜N32）で、成功結果、直後guest load、marker、全バック領域を照合する。7因子の有効672構成に現れる165水準対を含む。実機cacheの証拠にはしない |
| TEST-VSOC-67、TEST-VSOC-72 | guestの非整列32bit store/load、実SharedBlockのbyte、SHMからguestへのDMAが同じ実体を使うことを照合する |
| `TEST-VSOC-64` | 元と先を別々に検査する（境界・両端不正）。末尾一致と有効隣接PTEから始まる要求は成功する。実容量越え、単一要求のページ越え、u32桁あふれは拒否し、全状態を保存する。拒否後に同じ端点種別を再利用する |
| `TEST-VSOC-68、TEST-SYS-21` | PASSTHROUGHの方向別read/write許可をcold/warmで検査する。実DYNAMICとSHMの非所有者を、元と先、両入口で拒否する。SHMはTLB充填後も検査する。所有者からの再転送は成功する。bulkはゼロ長でも同じゲートを検査する |
| `TEST-VSOC-69` | 手動SHMマッピングとPASSTHROUGHが同じ物理RAMを指す。仮想順と物理順の逆転、同一範囲、前後重複を、転送前byte列から導く物理配列全体と比較する。専用importの重複保証へ拡大しない |
| TEST-VSOC-70、TEST-VSOC-71 | 元と先でFC=12、予約FC、未マップD/S/Pを拒否する。全byteと制御レジスタを保存する。有効L/D/S/Pのゼロ長とリニア末尾は成功し、末尾+1はtrapとなる |
| `TEST-VSOC-72` | 必須のunmap→拒否→map→転送を含む履歴を生成する。各操作後のbyte、PTE、所有者を独立した状態と比較する。冗長なmap/unmapは発行しない |
| `TEST-VSOC-72` | 実SharedBlockのRevoke→Grant→claimを使う。TLB充填後の旧マッピングを撤去し、旧所有者を拒否する。データ保存と新所有者からの転送を照合する。所有権を失ったSharedBlockのビューは使わない |

Hypothesisは任意byte列の転送を64例、物理aliasを48例、境界拒否と再利用を48例、DYNAMIC履歴を32例まで生成する。
本実行ではそれぞれ64、48、48、32例が成功した。
aliasには3つの固定例も置く。
履歴の追加生成部分は最大12操作とし、各操作後に状態を検査する。
固定入力の境界試験と生成試験を両方実行する。
失敗時は縮小入力と再現用blobを表示する。
有限探索から、全byte列と全履歴の網羅を主張しない。

結果は240件成功、失敗0件、skip 0件である。
隔離環境で、転送元と先の取り違え、末尾1byteの転送漏れ、read/write許可ゲートの欠落を個別に注入した。
3種類とも対応する状態・拒否assertが失敗した。
製品ファイルは変異検査で変更していない。
関連9ファイルの回帰428件も成功した。

### 旧 Python 環境の記録・外部vDMAサービスのモックによる検証
<!-- traceability: {vDMA} {WasmFCSubset} {MemoryBoundaryCheck} {OwnershipTransfer} {GLOBAL_InterruptWakeup} -->

実機がないことは、外部依存の状態を制御したテストを省略する理由にならない。
既存の同期 `VdmaTransfer` callableへ差し込み、実NativeInterpreterと実RuntimeHostCallGatewayを使う。
専用importと内部copyへ同じ境界契約を別々に注入する。
COOSの待機登録、割り込みFIFO、配送、TCB、別READYタスクは実実装を使う。
モックが持つ待機アダプタは、既存COOSを使ってデバイス役タスクを進め、同じnative呼出しスタックへ復帰する。
製品のSystem転送サービス、実ドライバ、cache操作の実装をこのモックで検証したとは扱わない。

| 対象契約 | 独立した期待値と実観測 |
| :--- | :--- |
| TEST-VSOC-62、TEST-VSOC-65、TEST-VSOC-73、TEST-SYS-22 | 両入口、転送先D/S/P、coherent/noncoherentモデル、即時完了または0/7回の保留（36条件）を使う。保留中のguest全byteとTCBを照合し、デバイス役のREADYタスクが進む。部分転送を許し、成功markerとloadは可視化後だけ実行する |
| TEST-VSOC-62、TEST-VSOC-65、TEST-VSOC-73 | 長さ4〜32のbyte列、0〜24回の保留、入口、転送先、可視性モデルを生成する。各保留・進捗・通知・可視化時点で、範囲外を含む全byteを比較する。無条件の有限完了は主張しない |
| `TEST-VSOC-63` | 両入口、D/S/P、即時/遅延、開始後0/3byte更新（24条件）を使う。専用importはモックが定めるIOを返す。bulkはその結果をWASM trapへ変換する。部分byteを保存し、成功markerを実行しない。ロールバックを要求しない |
| `TEST-VSOC-66` | 先行するモック転送の部分byteとengine状態を保存する（6条件）。占有時のAGAINはこのモック対象だけの契約である。拒否時の全状態を保存し、明示的な停止確認後に同じ端点で有効転送を行う |

遅延モデルは異なる待機キーの通知を先に投函する。
その通知では対象guestを起床しない。
完了の固定5ワードをFIFOへ投函した直後も、対象TCBはBLOCKEDである。
境界配送でREADYへ移り、同じ待機側が通知を消費する。
guest向けの追加完了vIRQは登録しない。

非coherentモデルはCPU側とDMA側のbyte列を分離する。
デバイスが全転送を終えた時点でもCPU側に旧値を残し、可視化直前にguest全byteを検査する。
復帰後のguest loadと転送先全体は転送前snapshotから導く値へ一致する。
clean、barrier、invalidateの手順は外部サービスモックの入力条件である。
その呼出し記録を、製品側のcache maintenance実装の証拠へ読み替えない。
製品側の操作順序も、下位のデバイス・cache境界をモックで置換して検査できる。
特定CPUのcache命令と物理バスの効果は、別の適合確認とする。

固定例66件と生成試験1件を含む。結果は307件成功、失敗0件、skip 0件、所要時間1.72秒である。
生成試験は32例が成功した。
内部例数をpytest収集件数へ加算しない。
関連9ファイルの回帰488件も成功した。
実Gatewayでの失敗結果の成功化、実SchedulerでのISR即時配送、実guest loadでの誤った読出し値を隔離環境で注入した。
3種類すべてを検出した。

### 旧 Python 環境の記録・実行対応

| 要求・契約 | 直接観測する状態 |
| :--- | :--- |
| `TEST-VSOC-10` | 実NativeInterpreterとSystem.run_guestを使う。しきい値1/3/7の各COOS境界でguestの進捗とREADY状態を照合し、同じ呼出しの結果10を得る |
| `TEST-VSOC-52` | 実host callによる登録・解除の保留、割り込み待機、scheduler配送、System.dispatch_current_interruptでの反映を照合する |
| `TEST-VSOC-53` | root/category/deviceの順序に加え、固定5ワードの原因レコードを各段で照合する |
| `TEST-VSOC-55` | 実HAL TimerのpollableとWASI03p poll、実native dispatcherを使う。poll時の登録表・guestメモリ保存と、vIRQ時のHAL処理件数保存を照合する |
| JITの昇格 | idle 前後の計数値と、閾値到達時の常駐番号・trace 実行を照合する |
| `TEST-LOG-06` | 実idle hookによる全ログ出力とリング空を照合する |
| Interpreter/JIT・COOS・Loggingの結合 | 実WASMの全12回の値通知、初期再スケジュールとLOOPしきい値での全handoff、実JIT到達、cache登録、idle後の全6ログを照合する |

LoaderとDebuggerの補助統合ケースには、実際に観測する操作と限定したケースIDを記載する。
補助driverでの実行を、通常Interpreterの命令粒度変更や全native ABIの証拠へ読み替えない。
旧環境の線形 CPU copy 試験には pytest と旧ランナーの実行入口があった。

## 4. 未検証・スコープ外

- TEST-VSOC-60、TEST-VSOC-61の生成範囲はoffset 0〜192・長さ0〜64である。実メモリ末尾と大きい重複copyは固定例で検査する。全入力・全履歴の網羅は未証明である。
- TEST-VSOC-68 の SHM の権限切替は実割当てを明示的に再マップした条件に限る。DYNAMIC の TX 貸与で独立した全権限の組合せは扱わない。
- TEST-VSOC-69のaliasは手動SHMとPASSTHROUGHの物理RAMマッピングを対象とする。全種別間のaliasを保証しない。現行TSのTEST-VSOC-72は送信・受信・返信の順を固定しており、任意の所有権移譲履歴は未検証である。
- TEST-VSOC-62、TEST-VSOC-63、TEST-VSOC-66、TEST-VSOC-73は外部転送サービスモックと実client・COOSの境界で検査した。製品のSystem転送サービスへ実非同期driverを結線した証拠にはしない。下位サービスの開始・待機・停止を検査する場合も、デバイス境界をモックで制御できる。
- 非同期対象の安全性検証を、同期対象に非同期化を要求する根拠にしない。完了待ちの転送先は途中まで書き込まれ得るため、pending中の全byte不変を受入れ条件にしない。
- DYNAMICの `map-buffer` が返すBUSYはマッピング占有の契約である。TEST-VSOC-66は対象driverが定める転送engineの開始拒否だけを検査し、全vDMA共通のBUSY結果を新設しない。
- 通知の保持・ドロップは既存COOSの待機登録とFIFO契約に従う。未登録の通知を保持する追加経路や、ゲスト向け完了IRQを受入れ条件にしない。
- TEST-VSOC-65の成功復帰とguest loadの可視性は、CPU側とDMA側を分離した境界モックで検査した。製品driverのclean/barrier/invalidateの呼出し順序は未検証である。このソフトウェア契約の検査に実機は要しない。対象CPUのcache命令が物理的に効くことは別途確認する。

- [`runtime_vsoc_contract.wit`](docs/components/tier2_runtime/wit/runtime_vsoc_contract.wit)によるWIT型定義そのものとの整合性。
- ARMv8-M実機でのLOOP分岐回数しきい値と壁時計応答時間の対応（ハードウェア仕様・実測条件はTBD）。
- マルチコア環境でのメモリ可視性（「既知の制限」でスコープ外と明記）。
