# 組み込み資源予算と実装規模の見積もり仕様書
<!-- traceability: {Resource_Estimation_Model} -->

## 1. 目的と評価範囲

<!-- traceability: {Resource_Estimation_Model} {Size_20KSLOC} {GLOBAL_StrictMemoryLimit} {ConsolidatedHeap} {ROMParsing} {META_ZeroCostAbstraction} -->
本書は、組み込み実装のROM / RAM予算とソース規模を見積もる方法を定める。容量条件の正本は [`requirement_list.md`](docs/requires/requirement_list.md) とする。

最小構成はCortex-M33 / RAM 32KB / ROM 96KB、想定構成はCortex-M33 / RAM 64KB / ROM 128KBとする。最小構成の静的合計21KBと物理RAM 32KBの適合を確認する。容量計算では21KBを21,504バイト、32KBを32,768バイト、96KBを98,304バイト、128KBを131,072バイトとして扱う。リファレンスボードは STM32C562（`NUCLEO-C562RE`、144 MHz、SRAM 128KB / Flash 512KB、TrustZoneなし・MPU 8領域）とする。Renode（`nucleo_c562re`）および実機のリンカマップで上記予算への適合性を評価する。

見積もりは対象ABI、ボード構成、同時実行数、メモリ配置、リンカmapを固定して行う。参照実装やホスト計測の値から、組み込み対象の適合を推定しない。初期評価は非 JIT コア（COOS・IPC・メモリ・vSoC・軽量ローダ・vMMIO・Interpreter/RPN）の単独構成を優先し、JIT 領域は Tier 3 JIT 拡張有効時の増分評価として分離する。現在の非 JIT 仮配分モデルは [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) と [Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean) に置く。これらはいずれも試算であり、実機適合は未判定とする。

## 2. 計測方法と計上範囲

<!-- traceability: {Runtime_BumpAllocator} {META_BumpAllocator} {Resource_Estimation_Model} -->
資源は生存期間と所有者ごとに分けて計上する。アリーナ、実行領域、静的領域、呼出しworkspace、stack、共有領域を区別し、同じ記憶域を複数の区分へ重複計上しない。各領域では要求容量に加えて、アラインメントによる空きと配置単位への丸めを含める。

ランタイムが所有する領域は、ロード、インスタンス生成、呼出し、コンパイル、実行、退役の各段階で必要な容量を整理する。呼出しごとに再利用するworkspaceは同時生存数に基づく最大値を計上する。固定容量のキャッシュや履歴領域は設定容量を一度だけ計上し、内部の配列やrecordを重ねて加算しない。

| 領域 | 計上の基準 |
| :--- | :--- |
| WASM解析metadata | 入力内の型、関数、import/export、global、table、block、注釈プール等の要素数と対象ABI上のrecordサイズ |
| インスタンス状態 | 実体のglobal、table、linear memory、および初期化時に必要な領域。標準 fd の有効マスクはゲストごとに 1 組（3 ビット、独立した u8 では 1 バイト。配置のパディングは別途計上） |
| 実行metadata | module、function、block、index、execution context、call frameの個数と対象ABI上のサイズ |
| JIT領域（拡張時のみ） | 管理状態、profile情報、trace cache、共通コード、コンパイル一時領域、実行領域をそれぞれ一度計上 |
| OS・driver領域 | TCB、IPC、共有heap、driver、logger、debugger、native stack、interrupt stackの構成別容量 |

タスク、デバイス、購読、貸与の識別子の管理領域は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の値をシステムごとに 1 回計上する。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の単一ゲスト例ではタスクの予約表をカーネルの追加領域、デバイスと購読の管理領域を HAL 枠、貸与 ID を静的メタデータ枠に含める。

物理 SHM のオフセット管理領域は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 に従って実データと別に計上する。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の単一ゲスト例では貸与 ID とともに静的メタデータ枠に含める。

vMMIO の PTE、TLB、フック表、共有ページの予約管理領域はランタイムごとに 1 組を計上する。PTE と TLB の件数は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 の導出値を使う。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `pte_budget` と `with_vmmio` は単一ゲストの仮配分 2048 バイトの内数として PTE と TLB を扱う。32bit 参照を仮定した `ops_budget` の例では PTE 48、TLB 8 枠 × 12（VPN、PTE 語、管理情報への参照）、vIRQ 13 ノードの有効値・保留値と変更ビット 106、サービス数 4、予約ビットマップ 4 で計 258 バイト。IPCR と vIRQ のページ複製は持たず、共有操作関数表は ROM とする。管理情報、関数表への参照、制御状態、整列余白等が残り 1790 バイトに収まることは実装での確認が必要である。Stage 1 の物理領域は同時に生存するリニアメモリ実体ごとに集計し、同一実体への import や再 export では重複計上しない。モジュールごとの束縛情報は別に計上する。

全体RAMは、同時に生存する各所有領域の合計と共有領域から求める。WASMの論理linear memoryと、その内容を置く物理領域の容量を分ける。ROM上の入力を直接参照する場合は解析metadataだけをRAMに計上し、書込み可能領域や初期化後の実体は設計された配置先へ計上する。

### 2.1 所有者と寿命から確保方式を決める

<!-- traceability: {GLOBAL_Policy_Memory} {OneRuntimeOneGuest} {Runtime_BumpAllocator} -->
各コンポーネントは、実体の所有者、解放時点、容量が決まる時点を示し、次の順で確保方式を決める。

1. 提供元が所有する実体を借りる場合、実体を提供元に一度だけ計上する。借り手には参照や束縛情報の領域だけを計上する。貸与期間内に参照を限定する。
2. 構成時に上限が決まり、実行ごとに再利用する作業領域は、所有者ごとの固定長配列にする。実行スタックはランタイムごとに 1 組とし、中断中の使用分を含めて同時に必要な容量を検査する。
3. ロード時に必要量が決まり、ランタイム破棄時にまとめて寿命を終えるランタイム所有のデータは、専用の固定容量バンプアリーナから確保する。上限件数を持つ配列にもこの規則を適用する。ロード失敗時は未公開分の確保位置を戻す。成功分は個別に解放しない。
4. 個別に返却する資源は [system_memory.md](docs/components/tier1_interface/system_memory.md) の貸与単位に従う。ゲストのリニアメモリの物理配置と JIT 実行領域はそれぞれの配置契約に従う。

レビューでは、全モジュールの実体、置換候補、整列余白が予約容量に収まるかを検査する。アリーナ内の使用量は受入れ判定に使い、静的合計には予約容量を一度だけ加える。

## 3. ランタイムメモリの計上

<!-- traceability: {Resource_Estimation_Model} {Runtime_BumpAllocator} {JIT_MultiBuffer_Cache} {GLOBAL_StrictMemoryLimit} -->
各入力について、Interpreter単独（非 JIT コア先行構成）、JIT有効（拡張構成）、最大同時実行数の各構成を個別に評価する。正常系と失敗系の両方で、割当て、rollback、再利用、退役後の解放を確認する。評価結果は入力、対象ABI、構成値、最大使用量、反復条件とともに記録する。

アリーナの使用量には、確保したrecordとalignment paddingを含める。解放後に予約量が縮まらない領域は、同じ実行期間で到達する最大offsetを使用量とする。JITが要求する実行領域はアリーナと分け、要求サイズとアラインメントを一度だけ加える。構造体内部の領域を構造体全体に重ねて足さない。

## 4. 対象実装の配置で確定する領域

<!-- traceability: {Resource_Estimation_Model} {ConsolidatedHeap} {GLOBAL_StrictMemoryLimit} {ROMParsing} -->
全体RAMは、各ランタイムの予約量、linear memory、JIT拡張領域（有効時のみ）、OS・driver専有領域、および共有領域の合計とする。STM32C562（ARMv8-M / TrustZone なし）および Renode 構成では次の項目を確定する。

- Cortex-M33（FPv5-SP-D16）の管理構造体、ポインタ幅、アラインメント、静的容量を計上する。
- MPU 8 領域の境界アラインメントとパディングによる空きを計上する（JIT 有効時は実行領域の保護境界を追加計上する）。
- 非 JIT コア構成では JIT コードキャッシュ・コンパイル時スタックを除外し、JIT 拡張構成ではコンパイル時 stack を同時に生存する実行時領域へ加える。
- TCB、IPC、共有heap、driver、logger、debuggerを構成ごとに計上する。
- Native機械stack、OS stack、割込みstackの各上限を計上する。
- WASMバイナリをROM（Flash）から参照する場合、そのバイト列をROM側へ計上する。

最終的な予約容量は、対象入力、同時実行数、設定容量、対象ABIに基づいて決める。最小構成の評価基準（RAM 32KB / ROM 96KB）を超える非 JIT コア基本構成を採用しない。NUCLEO-C562RE / Renode 向けリンカ配置と実ビルド map の計測が完了するまで、実機適合は未判定とする。

### 診断機能の静的予約

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Debug_Integrated} {BufferedLogging} -->
最小構成の基準はデバッガ、イベントリング、プロファイラをすべて無効とする。TS の既定・Minimal・Standard の小計もこの条件で示す。[system_config.md](docs/components/tier1_core/system_config.md) §3.3.5 の選択に応じて、次の既知分を静的小計 A に一度ずつ加える。各例は VM 1 枠、呼出し深さ 32、リング 64 件の場合である。

| 予約条件 | TS の計上式 | 例 |
|---|---|---:|
| デバッガ有効 | パケット容量 + 4 B × ブレークポイント上限 | 288 B |
| リングまたはプロファイラ有効 | VM 枠数 × (呼出し深さ + 1) × 4 B。ルートを含む相関 ID 配列を共用 | 132 B |
| リング有効 | 32 B × レコード数 | 2,048 B |

プロファイラ単独では相関 ID だけを加え、リング併用では合計 2,180 B となる。ホスト側の集計表は対象外。デバッガのタスクは予約済み TCB の内数とし、ログリング 512 B は診断無効時も残す。TS の小計は実機の構造体サイズを保証しない。対象 ABI の管理状態、整列余白、同時に存在する追加インスタンス等の未計上分は、実配置で静的・物理の両上限を確認する。[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) の `diagnostic_budget` と `diagnostics_off` が構成別の加算と全無効時の増分 0 を示す。

## 5. JITコンパイル時のRAM（拡張構成のみ）

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {JIT_AssemblyStencilCodegen} {JIT_RuntimeAPI} -->
非 JIT コアの静的予約を A、そこに含まれない物理 RAM を X とする。X は §4 のスタック、整列余白、その他の専有領域などの未計上分を含む。最小構成では A ≤ 21,504 B を独立に確認する。単一ランタイムの物理 RAM 上界 P は選択した構成から導く。

- 非 JIT では `P = A + X`。JIT の寸法は不要。
- JIT 有効時は `P = A + X + C + B × (w(K + 1) + K × w(2S)) + S × D + M + W`。
- [system_config.md](docs/components/tier1_core/system_config.md) の面数 B、面あたりの記述枠数 E、被チェイン上限 K から `S = B × E` を得る。C は共通コードと B 面の合計。配置済みのヘッダ・本体・定数は C に含む。被チェイン表の件数と出口キーの幅は同書 §3.1 の状態数から独立に導出する。
- D は [jit_runtime.md](docs/components/tier3_plugins/jit_runtime.md) の記述子 1 枠のバイト数。面内配列とスロットからの直接参照に必要な枠あたりの領域も含む。M はその他の常駐管理領域と未計上の整列余白。既存の基本ブロック内の昇格状態を重ねて加えない。3 面をマージするカーソルの一時領域はスタック予算に含める。
- W は同時に必要なコンパイル作業領域と追加スタックの上界。独立に予約する領域は合計し、同じ記憶域を再利用できるときだけ各段階の同時生存量の最大を採る。

[config.ts](experiments/tssim/src/tier1_core/config.ts) の `estimateRam` は既知分が上限を超えれば超過、上限内で寸法が未確定なら未判定とする。TS 既定の A は変換表以外の 18,044 B に PTE と TLB の 144 B を加えた 18,188 B。実行コンテキストの 160 B は変換表以外の小計に含む。JIT を結線すると C は 8,192 B、被チェイン表は 99 B、S は 72。作業領域を除く小計は 26,479 B であり、32 KiB に収まる条件は `X + 72 × D + M + W ≤ 6,289 B` となる。

[jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md) §3.3 の W を代入する。TS の参照構成では再配置記録は 0 件で、共用出力 1,536 B を一度加えると既知分は 28,015 B。補助領域 U と追加スタック T を含む残額条件は `X + 72 × D + M + U + T ≤ 4,753 B` となる。[Workspace.lean](experiments/lean4/Fireball/Budget/Ram/Workspace.lean) の `reference_budget` がこの条件を示す。Native の記録数と寸法は対象カタログ確定後に評価する。

[Jit.lean](experiments/lean4/Fireball/Budget/Ram/Jit.lean) の `resident_bound` は面ごとの容量から常駐上界を導き、`residual` は既知分の上限検査を含む残額条件との同値を示す。別の仮配分例 [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) ではスタック込みのコアだけで 28,164 B を使う。同じ C と被チェイン表を加えると最低 36,455 B となり、32 KiB を少なくとも 3,687 B 超える。この結果は当該配分に限る。

コンパイル時のpeak RAMには、生成code、decode staging、operation view、定数record、stack model、再配置情報、および呼出し階層のstack frameを含める。compile中に同時に生存する領域をcall graphとlifetimeから特定し、別段階の一時領域を同時使用として誤算しない。

出力容量、decode対象の上限、定数record数、論理stack深さはJIT componentの正本で定める。生成codeとcompiler staging領域は所有者と寿命を分け、同一storageを複数回計上しない。コンパイル中に別のassemblerやlinkerを起動する構成では、その実行環境の追加RAMも別途評価する。

最終評価では、対象ABIの最適化buildからstack usageを取り、全calleeと割込み条件を含む最大経路を確認する。特定host向けのstack計測値を別ABIへ換算しない。

### 5.1 Minimal の 32 KiB 配分例

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Runtime_BumpAllocator} {JIT_MultiBuffer_Cache} -->
[system_config.md](docs/components/tier1_core/system_config.md) §3.3.1、§3.3.4 の単一ゲスト構成について、[Minimal.lean](experiments/lean4/Fireball/Budget/Ram/Minimal.lean) の `partition` は [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の共通内訳を再利用する。Runtime・Loader の予約を 6,144 B から 4,096 B に変更する。従来の SHM 2,048 B 分を SHM 1,024 B と独立した VM 専用ヒープ 1,024 B に配分し、COOS の 2,048 B を維持する。ゲストがリニアメモリに書き込むサンプル列とカウンタの物理領域 1,028 B は別に含む。残る論理ページ範囲は実 RAM を消費しないという前提を引き継ぐ。

| Native の予約対象 | バイト数 | 導出 |
| --- | ---: | --- |
| 非 JIT コアの静的予約 | 17,924 | 19,972 − 6,144 + 4,096。21 KiB 以内 |
| Native・割込みスタック | 8,192 | コンパイルによる追加分を除く |
| キャッシュと被チェイン逆引き | 4,123 | 4,096 + 3 × (1 + 8) |
| 共用出力 | 512 | 本体と定数プールを合算 |
| 小計 | 30,751 | 未配分は 2,017 B |

記述子 D、常駐管理 M、再配置件数 Rmax と整列込み単価 L、補助領域 U、追加スタック T、他に含まない配置余白等 X' に対し、残額条件は `12 × D + M + Rmax × L + U + T + X' ≤ 2,017`。各領域の上限は同時に満たす必要がある。

具体例では D = 32、M = 128、L = 8、U = 256、T = 512 B を設計目標とする。`admission_iff` はアリーナの既存使用量と整列済み追加要求の和が 4,096 B 以下、かつ `8 × Rmax + X' ≤ 737` という二条件を導く。既存使用量は予約済みなので物理合計に再加算しない。X' が 0 の場合、再配置記録は最大 92 件である。

[jit_compiler.md](docs/components/tier3_plugins/jit_compiler.md) §3.3 の導出を使い、固定 1 件と、操作数・記録数の組 (0, 0)、(1, 1)、(6, 6) の仮カタログを置くと Rmax は 33 件。`example_budget` では JIT 常駐 4,635 B、作業領域 1,544 B、合計 **32,295 B** となり、X' に最大 473 B を使える。`compile_budget` は条件を満たす任意のカタログについて、受理した生成列のコンパイル中にも物理上限を守ることを示す。

TS の [config.ts](experiments/tssim/src/tier1_core/config.ts) は `estimateRam` で参照実装固有の静的小計 16,140 B から既知分 28,967 B を得る。`composeRamBudget` には評価する配置の静的小計を一つだけ渡す。TS の実行試験は出力と各面の容量、入力ごとのアリーナ受入れを確認する。Native の実ステンシル、ABI、スタック最大使用量、MPU 境界とリンカ配置は実ビルドで確認するまで未判定である。

### 5.2 プロファイル別の予算判定

<!-- traceability: {GLOBAL_StrictMemoryLimit} {META_ConfigurableSystem} {Resource_Estimation_Model} -->
[system_config.md](docs/components/tier1_core/system_config.md) §3.1 の選択から [config.ts](experiments/tssim/src/tier1_core/config.ts) の `resourceLimits` で予算を確定する。構成の受入れと `estimateRam` は同じ判定結果を使う。コア静的上限は設定した構成だけに適用し、物理 RAM の既知分にはスタック仮予約を含める。TS の `coreExtraBytes` はこの予約を含む総量なので、仮予約より小さい値を拒否する。`estimateRom` には §6 の重複のない合計と集計完了の有無を渡す。

- 既知分だけで適用上限を超えた時点で超過とする。全項目確定かつ上限内なら適合。上限未指定または未確定の項目があれば未判定とし、上限未指定時は残額も未定とする。RAM と ROM は個別に評価する。
- Standard の TS 静的小計は 22,284 B。スタック 8,192 B、キャッシュと逆引き 8,291 B、共用出力 1,536 B を加えた既知分は 40,303 B。§5.1 と同じ記号で、残額条件は `X' + 72 × D + M + U + T ≤ 25,233 B` となる。ここで X' はスタック仮予約を超えるコア追加分である。
- PC Max の逆引き表は 3 × (1 + 32 × 2) = 195 B。ホストの RAM・ROM 予算と実装寸法が確定するまで適合は未判定とする。

[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) の `layouts` は 3 構成の区画とページ条件、`field_widths` と `dispatcher` は表現幅と選択条件、`key_roundtrip` は両出口の可逆性、`pc_reservation` は PC Max の逆引き予算と最大枠の即値長を扱う。`within_iff`、`known_over`、`host_unrated` は予算判定の条件を示す。`minimal_example` は §5.1 の例を共通判定に接続し、`standard_residual` は Standard の残額条件を導く。

## 6. ROM容量とWASM入力

<!-- traceability: {Resource_Estimation_Model} {ROMParsing} {JIT_AssemblyStencilCodegen} -->
評価上のROM上限は最小構成で98,304バイト、想定構成で131,072バイトとする（STM32C562 物理 Flash は 512 KB）。ROM使用量にはfirmwareのcode、read-only data、初期値付きdataのload image、常駐WASM入力、その他の固定資産を含める。複数のWASM moduleをROMへ置く場合は、同時に配置する全入力byte lengthを加える。

[config.ts](experiments/tssim/src/tier1_core/config.ts) の `estimateRom` はリンク済みの総量をそのまま使う。構成別に見積もる場合は、共通の `baseBytes` に、採用するデバッガ、リング、プロファイラの専用部分を加える。イベント発行の共通部分はリングまたはプロファイラが有効なら一度だけ加える。無効な機能でもリンク後に残ったコード・辞書等は共通分に含め、総量から推定差分を引かない。複数の型構成を同一イメージに置く場合は全構成の和集合を計上する。既知分の超過を先に判定し、必要な内訳が未入力なら適合を確定しない。[Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) の `diagnostic_rom_complete` が適合に必要な内訳を示す。

RAMの`.bss`、実行時に生成するcode、debug情報、再配置情報などはROM load imageとの重複を避け、対象linker mapの各sectionに従って分類する。対象CPUのlinker mapがないhost用機械語サイズを、組み込みROM容量へ換算しない。残余予算の試算は [Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean)、断片サイズの計測入口は [rom_budget.ts](experiments/tssim/benchmarks/rom_budget.ts) を参照する。

### 6.1 非 JIT ランタイム単体と最小システム

<!-- traceability: {Resource_Estimation_Model} {ROMParsing} -->
[requirement_list.md](docs/requires/requirement_list.md) §4 の最小構成で、非 JIT ランタイムの常駐量を R、その他の常駐量を S とする。単体目標は R < 49,152 B、全体の制約は R + S ≤ 98,304 B。両方を満たす必要がある。単体目標は Cortex-M33 向けの WAMR Classic 部分リンク標本 55,206 B を下回るように設定した。優劣の判定には対象機能、外部依存、最適化条件を揃えた製品実装の測定を要する。

[Rom.lean](experiments/lean4/Fireball/Budget/Rom.lean) の `Runtime` と `Outside` に、同じリンク結果から重複のない区間を割り当てる。ランタイムが単体でも必要とする補助関数、定数、初期値、配置余白は R に含める。システムと共用する場合も R に一度だけ計上する。S には追加分だけを含める。任意プラグインを外した [runtime_plugin_architecture.md](docs/components/tier2_runtime/runtime_plugin_architecture.md) の Interpreter 構成を用いる。JIT を搭載する構成の全体評価では、その常駐 ROM も含めて別途集計する。

次の配分は `runtimePlan` の初期案で、各上限は等号を許す。既知分には命令表の寸法、アロケータの部分リンク、Clang 23.1.0 の Thumb・`-Oz` で測った C 断片を使った。未測定の行の既知分を 0 とする。命令数から各ハンドラのサイズを一律に外挿せず、型検証・制御構造を扱う Loader と命令種類の多い数値演算に大きな枠を置いた。各枠の妥当性は製品リンク時に照合する。

| ランタイム内の計上先 | 上限 B | 既知分 B | 追加可能 B |
|---|---:|---:|---:|
| 共有命令表・属性表 | 3,072 | 2,864 | 208 |
| アロケータ | 3,584 | 3,386 | 198 |
| [runtime_loader.md](docs/components/tier2_runtime/runtime_loader.md) の解析・検証・リンク | 8,192 | 110 | 8,082 |
| 制御・呼出し | 3,072 | 38 | 3,034 |
| スタック・ローカル・グローバル命令 | 1,024 | 0 | 1,024 |
| メモリ命令 | 3,072 | 100 | 2,972 |
| 定数命令 | 512 | 0 | 512 |
| 数値命令 | 8,192 | 384 | 7,808 |
| 0xFC 命令 | 1,536 | 0 | 1,536 |
| [interpreter.md](docs/components/tier2_runtime/interpreter.md) のディスパッチ・共通実行処理 | 3,072 | 0 | 3,072 |
| [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) の認識・符号化・実行・融合 | 4,096 | 0 | 4,096 |
| vSoC・中断復帰・ホスト呼出し境界 | 3,072 | 0 | 3,072 |
| アドレス変換・vMMIO・vIRQ | 3,072 | 0 | 3,072 |
| 残るランタイム共通処理・依存ライブラリ・配置余白 | 3,072 | 0 | 3,072 |
| 合計 | 48,640 | 6,882 | 41,758 |

命令表は通常 256 枠、0xFC 12 枠、RPN 256 枠の各 4 B と属性 3 × 256 B で計 2,864 B。RPN 表の拡大分 512 B を上限にも加えた。`rpn256_sample` は [rom_budget.ts](experiments/tssim/benchmarks/rom_budget.ts) の独立した断片を f に含める場合を扱う。専用ロード 508 B、ストア 256 + 272 + 272 B、TEE 80 B、コンパイラが切り出した共通処理 240 B で計 1,628 B。RPN 枠には認識・符号化・残る実行処理等のために 2,468 B が残る。リンク後の適合は未確認。

`outsidePlan` はシステム統合用に 32 KiB、常駐ゲスト用に 16 KiB を置く。COOS・スケジューラ 8 KiB、IPC・SHM 6 KiB、HAL・ドライバ 8 KiB、サービス・ログ 6 KiB、ボード起動・その他固定資産・残る配置余白 4 KiB の合計が統合分となる。ゲストは全モジュールの合計とし、ROM 直接参照時も S に計上する。

- `component_targets` は各枠を守れば R ≤ 48,640 B、S ≤ 49,152 B から両目標を満たすことを示す。全体の余白 512 B のうち、単体側へ移せるのは最大 511 B。局所枠を超えた場合は `compose` で再配分を検証できる。
- `child_target` は他のランタイム項目の和を A として、A < 49,152 かつ A + S ≤ 98,304 のときだけ対象項目に `min(49,151 − A, 98,304 − A − S)` B まで許す。残額 0 と既に超過した場合を区別する。
- 断片を使う試算では `sampled` が既知分 6,882 B と融合候補の追加量 f を各枠に一度ずつ加える。`sample_targets` と `remaining_total` により f ≤ 4,096 のとき局所枠の残額合計は 41,758 − f B。全体のみで再配分するときも `budget` により f を含む追加量は 42,269 B 以下、S と合わせて 91,422 B 以下を守る。91 B の常駐ゲストを置いた従来例は `sample_guest` で復元できる。完全な map を使う場合は実測値を直接集計し、断片を再加算しない。
- [Profiles.lean](experiments/lean4/Fireball/Budget/Ram/Profiles.lean) の `minimal_rom_targets` は §5.2 の判定と両目標を接続する。R が確定しても S に未確定項目が残る間は全体の適合を確定できない。既知分で上限を超えた場合は直ちに超過とする。

## 7. 実装規模

<!-- traceability: {Size_20KSLOC} {Resource_Estimation_Model} -->
SLOCは空行、コメント、docstringを除いた製品コード行数とする。C/C++は字句解析でコメントを除き、プリプロセッサ指令と文字列中のコメント記号はコードとして数える。計測器の版、ファイル一覧、各ファイルのhashを結果に保存する。

`third_party/`、同梱サードパーティ実装の [malloc.c](src/allocator/malloc.c)（Doug Lea malloc 2.8.6、MIT-0）、`experiments/`（`tssim/` を含む）、`tools/`、QA、テストコード、概念コード、形式モデル、benchmark、scenario は製品 SLOC の対象外とする。20,000 SLOC 制約の判定は、firmware へ実際に含めるファイル一覧と build 構成を固定して行う。ソース行数から ROM/RAM 容量を外挿しない。

## 8. 適合判定

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Size_20KSLOC} {ROMParsing} -->
最小構成では、要件に定める静的合計21,504バイトとRAM 32,768バイトの関係を確認する。差分は名目上の余裕であり、未計上領域を含む実行時空き容量の確定値ではない。仮配分の整合は [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) で確認する。

適合判定には、構成別の静的領域、同時生存するworkspace、linear memory、JIT領域（拡張時）、各種stack、driver、IPC、ROM load imageを重複なく計上する。ROM/RAM両方について、STM32C562 / Renode 向け実ビルドのリンカマップを保存する。すべての要素を含む測定が完了するまで、STM32C562 適合は未判定とする。

## 9. Interpreter BasicBlock index metadata

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} -->
BasicBlock indexはLoader metadataとInterpreterの検索領域の両方へ影響する。見積もりでは、metadataの保存場所、indexのentry数、参照関係、および同じ情報を別領域へ複製していないことを確認する。

## 10. 注釈poolと座標型

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Loader_BasicBlockIndex} -->
Interpreter注釈と座標indexは、対象入力の命令数、block数、関数数、各fieldの幅から容量を見積もる。field幅、alignment、検索用indexをそれぞれ分けて記録し、削減前後の結果を比較する際は同一入力と同一ABIを使う。注釈プールのレイアウトは [interpreter_annotations.md](docs/components/tier2_runtime/interpreter_annotations.md)、RPN 式注釈は [rpn_expression.md](docs/components/tier2_runtime/rpn_expression.md) を正本とする。

## 11. JIT定数pool

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} -->
JIT定数poolの生成量と同時常駐量は別々に見積もる。生成した全traceの累積byte数をpeak RAMとして扱わない。cache容量、occupancy、eviction、compiler stagingの同時生存量を個別に確認する。

## 12. `br_table` metadata

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Loader_BasicBlockIndex} -->
可変長の分岐metadataは、label数、default entry、各target recordの幅から容量を計算する。容量見積もりの式と実書込量が一致することを検証し、入力ごとの件数を記録する。

## 13. Interpreter実行metadataとruntime frame

<!-- traceability: {Resource_Estimation_Model} {GLOBAL_StrictMemoryLimit} {Loader_BasicBlockIndex} -->
Interpreter実行metadata、execution context、call frame、call stackは、関数数と最大同時呼出し深さを基に計上する。共有される領域とframeごとに増える領域を分離し、Loader arena外のruntime metadataをarena使用量へ混ぜない。機能削減後のROM/RAM効果は、対象buildの前後mapと同じ入力で比較する。
