# vMMIO コンポーネント設計書 {VERIFY_LLM} {VERIFY_BENCHMARK}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/vmmio.ts
     benchmark: experiments/tssim/benchmarks/vmmio/translation.ts
     test: docs/qa/tier2_runtime/runtime_vmmio_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {OneRuntimeOneGuest} {MultiModule_Support} {vMMIO_Isolation} {META_RestrictedPhysicalAccess} {vMMIO_TrapAndEmulate} {PhysicalPassthrough} {DynamicMmap} {UnifiedAccessModel} {Fast_Path_GPIO} {META_FlatMapIndexed} {META_NoStdVector} {GLOBAL_Policy_Memory} {ResourceLifecycle} {StateConsistency} {vDMA} -->
vMMIO（Virtual Memory-Mapped I/O）は、ホストが仲介するリソースへのアクセスを統一的に扱う層である。対象には物理レジスタ（GPIO 等）、共有メモリ、システムコール用バッファがある。

各ランタイムは 32 ビットのゲスト仮想アドレスを次の 2 経路で解決する。モジュール間の呼出しで切り替えるのは Stage 1 の参照先だけである。

| Bit 31 | 参照先 | 切替時の規則 |
| :--- | :--- | :--- |
| 0 | 実行中の関数の定義元に束縛されたリニアメモリ | アドレス窓と実体の現在長の両方で全アクセス範囲を検査する。同じ実体を参照するモジュールは書込みと拡張を共有する。 |
| 1 | ランタイム共通の vMMIO | Stage 3 の PTE と TLB、静的デバイスの状態、SHM 予約状態、許可範囲を各 1 組保持する。モジュールの切替では再生成しない。 |

同じアドレスでも、下位側の変換先はリニアメモリの実体によって異なる。上位側の変換結果は写像、実行主体、操作、幅が同じならモジュールによらない。TLB ヒットでも権限検査を省略しない。解除は同じランタイムの全モジュールに効く。別ランタイムが同一のリニアメモリ実体をホストから提供された場合も vMMIO は独立する。vDMA の RAM 端点には転送命令を実行した関数の束縛を使い、アクセス主体には実行中のタスクを使う。

貸与を伴う写像では、資源の生成者が認めた対象範囲・操作・借り手を、登録側が信頼できる情報から確定する。物理アドレス許可表だけでは借り手を特定できない。vMMIO はアクセス時の実行主体と有効な貸与を照合し、失効後は派生した写像や TLB ヒットからも旧権限を行使させない。タスク ID やアドレスの再利用で旧貸与が復活してはならない。

写像の設定・復元では予約範囲、空きエントリ、貸与の有効性を事前に照合する。IPC 取消しで旧写像を復元した範囲は次の割当てから除外する。競合時は既存の予約・写像・権限を維持し、復元失敗を返す。解除後は旧写像経由のアクセスを許さない。同じ仮想アドレスを再割当てした場合、ゲストが保存した数値による新規アクセスは現在の写像の主体・実サイズ・操作権限で判定する。旧写像に基づいて開始した操作は新しい写像に引き継がない。

vDMA では両端の最終バイトまでの範囲と操作権限・所有権を確認してから転送を開始する。後続部分を拒否する場合も先頭部分の書込みを行わない。

[Access.lean](experiments/lean4/Fireball/Foundation/Access.lean) の `authenticated`、`non_amplification`、`revoked` は、一つの資源の生存期間と操作範囲を固定して、主体の一致、生成者から各貸与を経た許可、途中の失効による拒否を示す。発行記録の真正性、実行主体の取得、失効とキャッシュ無効化の同期は実装で確認する。貸与列の実行時保持は要求しない。PASSTHROUGH の実行経路は [`runtime_vmmio_test_spec.md`](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) の TEST-VMMIO-33 で照合する。

vMMIO アドレス空間（Bit 31 == 1、Stage 2 / 3）を経由するアクセスは本層が仲介し、ゲスト専用 RAM（Stage 1、Bit 31 == 0、FC=0..7）は PTE や TLB を介さない高速バイパス経路（`{FastAddressCheck}`）とする。 <!-- definition: {FastAddressCheck} --> WASM ゲストのリニアメモリは `FB_CONF_WASM_PAGE_SIZE` 単位の論理空間であり、Stage 1 の `guest_ram_size` はシミュレータのゲストアドレス窓に対する比較境界（2 の冪制約なし）を表す。リニアメモリの物理バック方式と ARMv8-M の容量対応は TBD とし、ホスト/デバイス側の vMMIO 領域は `FB_PAGE_SIZE` 単位で管理する。

1. **Stage 1（ゲスト RAM 高速バイパス、Bit 31 == 0、FC=0..7）**: 1 バイト以上のアクセスでは `addr >= guest_ram_size` または `access_size > guest_ram_size - addr`（マスク折り返し禁止）を境界外として即座にトラップする。JIT トレース側も同一の比較・トラップ方式を採り、トラップ時はインタープリタへフォールバックする。
2. **Stage 2（静的 vMMIO、FC=12）**: コンパイル時にアドレスが確定するコアデバイス（IPCR、vIRQ）であり、固定アドレスと操作種別・幅を検査する。システムコールと vDMA の host call はこのアドレス空間を経由しない。
3. **Stage 3（動的 vMMIO、FC=13..15）**: HAL DYNAMIC、SHM、PASSTHROUGH は 20bit VPN（`raw >> 12`）をキーに共通の配列と TLB を使い、登録元のみが異なる（変換とアクセス検査に FC 別の経路を持たない）。
   - **FlatMap PTE 管理**: `FB_CONF_VMMIO_MAX_PTES` 件の静的ソート済み配列と `fireball::flat_map_view` を用いる（[system_config.md](docs/components/tier1_core/system_config.md) 参照、上限超過の内部挿入は `assert` で停止）。既定の下位コンテナに `std::vector` を取る標準 `std::flat_map` は動的再確保と断片化を招くため使わない。
   - **ダイレクトマップ型ソフトウェア TLB（`{vMMIO_TLB}`）**: <!-- definition: {vMMIO_TLB} --> `FB_CONF_VMMIO_TLB_ENTRIES`（2 の冪）固定長配列をハッシュ索引で引き、ヒット時も権限検査を通して実行する（目標ヒット率 90% 以上）。

Stage 3 のロード、ストア、バルク転送、vDMA は各端点を 1 仮想ページ内に収める。ページを越える単一要求は自動分割せず、全体を物理アクセス前に `OUT_OF_BOUNDS` で拒否する。複数ページのブロックにはページごとにアクセスできる。最終ページ内の物理末尾を越える部分は下記のパディング規則に従う。

IPC経由のデータ交換は行わない — GPIOのようなsub-µs応答が必要な周辺機器はIPCレイテンシに耐えられないため、このダイレクトアクセスモデルが採用されている。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。
vSoC (`runtime_vsoc.md`) から分解された仮想MMIO・デバイスレジスタアクセスおよびメモリ空間マッピングを担当する。

## 3. 静的モデル

### 3.1 データ構造
<!-- traceability: {META_Static_Resolution} {META_FlatMapIndexed} -->

リソース制約上、構造体は **ROM（不変）** と **RAM（可変）** に明確に分離する。PTE は FlatMap（ソート済みキー・バリュー配列）で管理し、手前の TLB キャッシュにより高速アクセスを担保する。

| 配置 | 構造体 | 概要 |
| :--- | :--- | :--- |
| ROM | `vmmio_address` | アドレスビットフィールド定義（C++23 ヘルパー構造体、実体なし） |
| ROM/RAM | `vmmio_ptes[FB_CONF_VMMIO_MAX_PTES]` | 仮想ページ番号 (VPN) → 32bit PTE の FlatMap（`fireball::flat_map_view<uint32_t, uint32_t>`）。登録上限は `FB_CONF_VMMIO_MAX_PTES` 件 |
| RAM | ソフトウェアTLB配列 | `vmmio_tlb_cache[FB_CONF_VMMIO_TLB_ENTRIES]` のダイレクトマップ型高速TLBキャッシュ配列 |

- **`VmmioController`**: アドレス境界デコード、FlatMap PTE ルックアップ、TLBキャッシュ管理、動的マッピング管理を担う主要クラス。
- **`vmmio_config`**: 静的な領域定義 (`vmmio_static_region`) の不変なテーブル。

### 3.2 内部ブロック図
<!-- traceability: {META_Static_Resolution} -->
```mermaid
graph TD
    subgraph vMMIO_Layer
        Filter["MSB Address Filter<br/>Bit 31 == 0 vs 1"]
        Decoder["Address Decoder<br/>FC(31:28) + VPN(31:12) + Offset(11:0)"]
        FlatMap["vmmio_ptes[FB_CONF_VMMIO_MAX_PTES] (FlatMap)<br/>Key: VPN -> Value: PTE"]
        TLB["Direct-Mapped TLB (FB_CONF_VMMIO_TLB_ENTRIES)<br/>Index = Hash(VPN) & (FB_CONF_VMMIO_TLB_ENTRIES - 1)"]
        Controller["VmmioController"]
        PermGate{"Permission Check<br/>Valid, R/W"}
    end

    Controller -- checks addr --> Filter
    Filter -- Bit 31 == 0 --> Bypass["Linear RAM Bypass<br/>Stage 1 RAM Access"]
    Filter -- Bit 31 == 1 --> Decoder
    Decoder -- "FC 12" --> Static["Fixed VPN and read checks → IPCR / vIRQ or trap"]
    Decoder -- "FC 8..11" --> Undefined["Trap: Undefined FC"]

    Decoder -- "FC 13..15" --> TLB
    TLB -- TLB Hit (O(1)) --> PermGate
    TLB -- TLB Miss --> Walk[FlatMap Lookup]
    Walk -- lookup VPN --> FlatMap
    FlatMap -- returns --> WalkResult[Resolved PTE]
    WalkResult -- refills --> TLB
    WalkResult --> PermGate
    PermGate -- "Passed" --> Handler["Invoke memory_ops"]
    PermGate -- "Failed" --> Trap["Trap: Access Violation"]
```

### 3.3 主要なクラス・構造体・配列・定数
<!-- traceability: {META_Static_Resolution} -->

#### アドレスフィールド定義
<!-- traceability: {META_Static_Resolution} -->
32ビットゲストアドレスをフィールドに分割する。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| RAM Bypass Flag | Bit 31 が 0 のときはゲストRAMアクセス（Stage 1）とし、vMMIOを高速バイパス。 | ビット[31]（1 bit） |
| Function Code | vMMIO 領域時の機能種別（FC）。`vpn >> 16` でも抽出可能。 | ビット[31:28]（4 bits）、16種別 |
| VPN (Virtual Page Number) | 仮想ページ番号。Stage 2 は全 20 bit で固定ページを選択する。FC=13,14,15 は FlatMap のキーおよび TLB のマッチタグ。 | ビット[31:12]（20 bits: `raw >> 12`） |
| Offset | `FB_PAGE_SIZE` ページ内でのバイトオフセット。PTE 解決後に相対アドレスとして使用。 | ビット[11:0]（12 bits）、`FB_PAGE_SIZE` |

アドレスデコード、TLB 探索、境界検査と PTE 解決は [vmmio.ts](experiments/tssim/src/tier2_runtime/vmmio.ts) で実行する。

**アドレス分解の対応関係**

| アドレス範囲 | MSB | FC | 割り当て用途 |
| :--- | :--- | :--- | :--- |
| `0x0000_0000` – `0x7FFF_FFFF` | 0 | - | ゲスト RAM（WASM線形メモリ）— Stage 1 |
| `0xC000_0000` – `0xCFFF_FFFF` | 1 | 12 (`0xC`) | Static Devices（IPCR, vIRQ）— Stage 2。SYSCTL／vDMAのhost call transportは含まない |
| `0xD000_0000` – `0xDFFF_FFFF` | 1 | 13 (`0xD`) | DYNAMIC — §4.5 の固定スロット貸与 |
| `0xE000_0000` – `0xEFFF_FFFF` | 1 | 14 (`0xE`) | SHM（共有メモリ）— Stage 3。この256MBはアドレスデコード上のFC=14全域であり、ビットマップアロケータがPTEを割り当てる範囲は先頭 `FB_CONF_MAX_SHM_PAGES` 個の `FB_PAGE_SIZE` スロットである。残りはPTE未登録のまま予約され、アクセスは`TRAP_UNREGISTERED_PAGE`となる |
| `0xF000_0000` – `0xFFFF_FFFF` | 1 | 15 (`0xF`) | PASSTHROUGH（認可済み物理領域への委譲）— Stage 3 |

#### コントローラ群
<!-- traceability: {META_Static_Resolution} {META_FlatMapIndexed} -->
アドレスデコード・FlatMap PTE ルックアップ・TLBキャッシュ管理をカプセル化する。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| FlatMap ページテーブル | 仮想ページ番号 (VPN) → 32bit PTE のマッピング。`FB_CONF_VMMIO_MAX_PTES` 件固定で、登録超過は契約違反として `assert` で停止する。 | `vmmio_ptes[FB_CONF_VMMIO_MAX_PTES]`（`fireball::flat_map_view<uint32_t, uint32_t>`） |
| ソフトウェアTLB（ランタイムごと） | 仮想ページ番号 (VPN) → PTE マッピングをダイレクトマップハッシュでキャッシュ。ヒット時は PTE 探索を省く。 | `vmmio_tlb_cache[FB_CONF_VMMIO_TLB_ENTRIES]`（固定容量、直接対応） |

#### 静的デバイスの選択
<!-- traceability: {META_Static_Resolution} {vMMIO_TrapAndEmulate} {vMMIO_Isolation} -->

FC=12 は §4.3 の IPCR と vIRQ の完全な VPN だけを直接選択する。各ページは仮想上 4096 バイトを占め、同じランタイム内の全モジュールがそのランタイムの状態を読む。ページ単位の登録・解除を公開せず、PTE、TLB、動的領域枠を消費しない。vIRQ の割込み先の登録はページの配置を変更しない。ページ大の RAM は確保しない。検査後に固定の読出し関数で対象の 32bit 語を生成し、u8 はリトルエンディアンで抽出する。IPCR は先頭から識別値 0x49504352、版 1、サービス数、KV 枠数 8、インスタンス ID の順とする。両ページとも未使用の語は 0 とする。

ページをまたぐ操作は `OUT_OF_BOUNDS`、未割当て VPN は `UNREGISTERED_PAGE` とする。割当て済みページでは u8 と整列した u32 の読出しだけを許す。未整列の u32 読出しは `OUT_OF_BOUNDS`、書込みと他の型は `ACCESS_VIOLATION` とする。

[AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `AddressSpace.static_exact` は両ページの範囲を、`static_dispatch`、`static_read_only`、`static_unassigned` は固定経路と拒否条件を示す。`pending_hidden` と `register_reads` は保留値の非公開と固定語の読出し例を示す。`shared_vmmio` と `other_runtime_unchanged` はモジュール間の共有とランタイムごとの独立性を扱う。

#### Stage 3 ページテーブルエントリ（FC=13,14,15）
<!-- traceability: {META_Static_Resolution} {OwnershipTransfer} -->
HAL、SHM、Passthrough に共通の 32bit 値を使う。借り手と実行中のタスクが異なれば `OWNER_MISMATCH` で遮断する（`{OwnerMismatchTrap}`）。 <!-- definition: {OwnerMismatchTrap} --> 未登録・Revoke 済みのページは `UNREGISTERED_PAGE` とする（`{UnregisteredPageTrap}`）。 <!-- definition: {UnregisteredPageTrap} -->

```
32-bit Stage 3 PTE
[31:20] MEMORY_ID (12 bits)
[19:12] PAGE_IN_BLOCK (8 bits)
[11]    VALID (1 = 有効マッピング)
[10]    READ (1 = 読み出し許可)
[9]     WRITE (1 = 書き込み許可)
[8]     EXEC (1 = 実行許可 — Passthrough で使用)
[7:0]   OWNER_TASK_ID
```

{VmmioShmDelegation} <!-- definition: {VmmioShmDelegation} --> メモリ管理側が操作関数表への参照、物理基点、実サイズ、仮想先頭ページ、部分ページの扱いを保持する。登録元は貸与先と権限を確定し、対象ブロックを指すランタイム内の参照 ID を発行する。ID とブロック内ページ番号の組は物理ポインタでもゲストに渡すハンドルでもない。HAL はドライバのバッファ、SHM はメモリマネージャの割当て、Passthrough は認可済みの物理資源を参照する。所有者 0 はプラットフォームが許可した共用領域専用、255 は転送中で登録不可とする。HAL と SHM には認証済みの借り手が必要である。

本構成では ID は 0〜4095、ページ番号は 0〜255（1 ブロック最大 1 MiB）。表現範囲、基点から末尾までのアドレス範囲、仮想予約、全ページ分の PTE 容量を登録前に検査する。低水準の登録を拒否した場合は既存の写像を変えない。検証済みの構成で、認可済みの割当てに対する新規写像が PTE 容量や連続予約不足で失敗した場合は内部不変条件違反として停止する。SHM の確保・Grant が成功してもゲストに写像できない状態を成功として返さない。ID の値域分の配列は確保しない。32bit キーと値の配列予算は上限件数 N に対して 8N バイト。TLB は別にエントリ実装サイズと設定件数の積を計上する。

TLB ミス時は `flat_map_view.find(vpn)` の PTE から ID とページ番号 j を復号し、ID でメモリ側の管理情報を引く。先頭 VPN + j が要求 VPN と一致し、`d = 4096 × j < size` の場合だけ補充する。TLB は完全な VPN タグ、PTE 語、操作関数表とコンテキストを束ねた管理情報への参照を保持する。基点やサイズを複製しない。ページの実長は `n = min(4096, size − d)` である。ヒット時も有効性、操作権限、現在の借り手、範囲を検査し、成功後に必ず関数ポインタを介してアクセスする。解除、所有権変更、操作関数・コンテキスト・基点・サイズの変更、ID 再利用の前に旧写像の全 VPN の PTE と対応する TLB を無効化する。

HAL と SHM は最終ページ内の残りをゼロパディングとする。ページ内位置 o、幅 w について物理アクセスは先頭 `min(w, max(0, n − o))` バイトだけに限定する。残りは常にゼロとして読み、書き込みを破棄する。vDMA も両端を事前検査し、入力の不足分をゼロ、出力の超過分を書き捨てとする。Passthrough はパディングを許さず実範囲外を拒否する。これらは登録時の属性で決まり、パディング用の物理ページは不要である。

#### 仮想アドレス割り当てアルゴリズム（ビット並列連続ビットマップ方式）
<!-- traceability: {META_Static_Resolution} -->
SHM は先頭 `FB_CONF_MAX_SHM_PAGES` ページのうち、1 ブロックに `ceil(size / 4096)` 個の連続した仮想ページを予約する。構成時に結び付けたメモリ管理側から割当て全体の実体を取得し、実サイズから予約ページ数を導く。予約表はランタイムの写像処理だけが更新し、外部からの独立した予約を許さない。全ページが同一の参照 ID を持ち、ブロック内ページ番号で位置を区別する。所有権移譲で参照 ID と実サイズを維持し、Revoke・返却時には対象ブロックの全ページと対応する TLB エントリを解除する。ビットマップで予約を管理し、物理 SHM 容量には要求バイト数だけを計上する。

新規予約では要求ページ数の連続空きのうち先頭番号が最小のものを選ぶ。空きがなければ探索は候補なしを返し、既存の予約を維持する。1 ページ要求では空きビットマップ自体が候補集合となるため、満杯のときはビット位置の計算に進まない。[ShmBitmap.lean](experiments/lean4/Fireball/Tier2/Memory/ShmBitmap.lean) の `no_run`、`first_run` が探索の成否と位置を、`full_one`、`reserve_one` が 1 ページ要求の予約状態を扱う。

#### FlatMap ページテーブル定義
<!-- traceability: {META_FlatMapIndexed} {vMMIO_Isolation} -->
システム全体の共通ポリシーに準拠し、PTE の保存には `fireball::flat_map_view<uint32_t, uint32_t>`（キー: VPN = `raw >> 12`、値: 32bit PTE）を採用する。
| 構造体・型定義名 | 構成要素 | 型分類 | 役割と不変条件 |
| :--- | :--- | :--- | :--- |
| `pte_entry` | `vpn` (Key: 仮想ページ番号: 20bit)<br>`pte` (Value: 32bit PTE属性) | 構造体 | ソート済みページテーブルの1レコード |
| `VmmioPteStore` | `std::array<pte_entry, FB_CONF_VMMIO_MAX_PTES>` | 固定長配列 | コンパイル時に静的確保されるPTE実体ストレージ（動的確保ゼロ）。容量超過は `assert` で停止 |
| `VmmioPteView` | `fireball::flat_map_view<uint32_t, uint32_t>` | ビュー | 二分探索索引を提供する軽量ゼロコピービュー |

#### ハンドラ定義
メモリ種別ごとに読み取り専用の `memory_ops` を ROM で共有する。スカラーの読書きと任意のバルク操作を分ける。幅の制約とバルク対応は操作関数表に置き、PTE や TLB のフィールドを増やさない。信頼する登録元が貸与期間中の結合を固定する。Stage 3 は FC 別に分岐せず、検査済みのブロック内位置 `d + o` を渡す。

| 操作 | 契約 |
| :--- | :--- |
| `read(ctx, offset, width)` | 指定幅で 1 回読み、その時点のビット列を値で返す。読出しによる状態変化を許す。 |
| `write(ctx, offset, width, value)` | 指定幅で 1 回書く。共通処理は事前の読出しも書込み後の確認読出しも行わない。 |
| `bulk.read(ctx, offset, length)` | 指定区間のうち実データに重なる先頭部分を、操作中だけ読取り専用ビューで参照する。独立した貸与や所有権は生じない。後続の不足分は論理上ゼロ。 |
| `bulk.write(ctx, offset, prefix, length)` | 実範囲に収まる部分だけを更新する。入力の不足分をゼロで埋める。 |

スカラー幅は 1、2、4、8 バイト。浮動小数点も同じ幅のビット列として扱う。固定幅の資源は登録元が実基点の自然整列を保証し、共通ゲートで指定幅との一致とブロック内位置の自然整列を毎回検査する。幅違い・未整列は `ACCESS_VIOLATION` とし、分割や再試行をしない。通常メモリでは未整列アクセスと既定の末尾処理を許す。実デバイスの読出しで状態が変わる場合も、呼出し前に出力先を含む検査を終える。

`bulk` はバイト列として扱える資源に限り登録元が明示する。HAL バッファ、SHM、TS の標準構成で模擬する Passthrough RAM が該当する。物理レジスタには既定で提供しない。`memory.copy`、MMIO バルク操作、専用 vDMA は、片端でも未対応なら長さ 0 を含めて `ACCESS_VIOLATION` で拒否する。スカラー反復への代替は行わない。

バルクのビューの寿命は当該操作の完了までとし、ゲストへの公開、TLB への保存、次回への持越しを禁じる。vDMA では両端の検査後、正の長さなら `bulk.read` と `bulk.write` を各 1 回行う。重複時も転送前の値を使い、実データを移動してから不足分を埋める。転送長に比例する作業領域は要求しない。長さ 0 では検査だけを行う。

TS の [vmmio.ts](experiments/tssim/src/tier2_runtime/vmmio.ts) は `bulk.write` の入力を、指定した出力範囲へ一度だけ転送できる関数で渡す。これにより書込み先のドライバへ SHM の生ビューを公開せずに済む。転送関数は例外終了時にも失効する（TEST-MEM-40）。

操作関数は同期的に完了し、検査済み範囲だけを扱う。待機、IPC、ゲスト呼出し、再入、写像変更を行わず、検査通過後に通常の失敗を返さない。所有者照会も現在値の参照だけに限る。この制約は各実装の呼出し先まで確認する。協調実行だけからは導けない。

## 4. 動的モデル

### 4.1 アルゴリズム

#### 多段アドレスデコード & TLB ルックアップ（手順アクティビティ図）
<!-- traceability: {GOTCHA-VMMIO-01} {GOTCHA-VMMIO-02} {META_Static_Resolution} -->
32ビットゲストアドレスの Guest RAM 高速バイパス、20-bit VPN の Folding XOR による `FB_CONF_VMMIO_TLB_ENTRIES` エントリ TLB 探索、および PTE 二分探索の手順を示す。

```mermaid
flowchart TD
    Start(["32-bit Guest Virtual Address"]) --> CheckBit31{"Address Bit 31 == 0?"}

    CheckBit31 -- "Yes (Bit 31 == 0)" --> RAMBypass["GOTCHA-VMMIO-01: Guest RAM Bypass (Stage 1)"]
    RAMBypass --> CheckRAMBounds{"addr < guest_ram_size?<br/>(FastAddressCheck CMP)"}
    CheckRAMBounds -- "No (Out of Bounds)" --> TrapOOB(["Trap: ERR_OUT_OF_BOUNDS"])
    CheckRAMBounds -- "Yes" --> CalcRAM["Physical Address = guest_ram_base + addr"]
    CalcRAM --> DirectAccess(["Direct O(1) Memory Access (Zero MMU Overhead)"])

    CheckBit31 -- "No (Bit 31 == 1)" --> ExtractVPN["Extract 20-bit VPN (raw >> 12) & Offset (raw & 0xFFF)"]
    ExtractVPN --> Static{"FC = 12?"}
    Static -- Yes --> Fixed["Check full VPN, read width and alignment"]
    Fixed --> ReadPage["Generate IPCR / vIRQ word or trap"]
    Static -- "FC 8..11" --> InvalidFC["Trap: Undefined FC"]

    Static -- "FC 13..15" --> FoldingXOR["GOTCHA-VMMIO-02: Hash = tlb_hash(VPN) & (FB_CONF_VMMIO_TLB_ENTRIES - 1)"]
    FoldingXOR --> ProbeTLB["Probe Direct-Mapped TLB at index [Hash]"]

    ProbeTLB --> TLBHit{"TLB Entry.vpn == VPN?"}
    TLBHit -- "Yes (TLB Hit)" --> CheckPermHit{"Permission Check<br/>(Valid & Read/Write Permitted?)"}
    CheckPermHit -- "Failed" --> TrapAccessHit(["Trap: Access Violation"])
    CheckPermHit -- "Passed" --> ExecHandler["Invoke memory_ops via binding"]
    ExecHandler --> Complete(["Memory Access Completed"])

    TLBHit -- "No (TLB Miss)" --> FlatMapWalk["Binary Search VPN in Sorted vmmio_ptes FlatMap (O(log N))"]
    FlatMapWalk --> WalkFound{"PTE Found?"}
    WalkFound -- "No" --> Fault(["Trap: VMMIO Page Fault / Access Denied"])
    WalkFound -- "Yes" --> RefillTLB["Resolve memory reference and cache translation"]
    RefillTLB --> CheckPermMiss{"Permission Check<br/>(Valid & Read/Write Permitted?)"}
    CheckPermMiss -- "Failed" --> TrapAccessMiss(["Trap: Access Violation"])
    CheckPermMiss -- "Passed" --> ExecHandler
```

#### 共有メモリ権限剥奪と TLB 即時無効化（責務シーケンス図）
<!-- traceability: {GOTCHA-VMMIO-03} {OwnershipRevokeBoundary} {OwnershipTransfer} -->
タスク間共有メモリ転送における、Sender Task、MemoryManager、vMMIO Controller、Receiver Task の責務分離と TLB 即時フラッシュを示す。

```mermaid
sequenceDiagram
    autonumber
    actor Sender as Sender Task
    participant Mem as MemoryManager
    participant vMMIO as vMMIO Controller (PTE & TLB)
    actor Receiver as Receiver Task

    Sender->>IPC: send(shm_id)
    IPC->>Mem: Revoke(shm_id)
    Note over Sender: Relinquishes local ownership
    Mem->>vMMIO: Unmap Page: unmap_shm_page(vpn)
    vMMIO->>vMMIO: GOTCHA-VMMIO-03: Remove PTE & Immediate TLB Flush
    Note over vMMIO: Delete PTE from FlatMap & Invalidate TLB slot
    vMMIO-->>Mem: Page unmapped
    Mem-->>IPC: Revoke committed

    opt Stale access attempt by Sender
        Sender->>vMMIO: Access old memory address
        vMMIO->>vMMIO: TLB Miss -> FlatMap Miss (PTE Absent)
        vMMIO-->>Sender: TRAP_UNREGISTERED_PAGE (Access Blocked)
    end

    IPC->>Mem: Grant(shm_id, Receiver)
    Mem->>vMMIO: Map receiver pages by memory ID and page index
    Receiver->>Mem: claim(shm_id)
    Mem-->>Receiver: Granted view
    Note over Receiver: Safe zero-copy access granted
```
#### アクセスディスパッチシーケンス

ゲストのアドレスアクセスは以下のロジックで解決される。

```mermaid
sequenceDiagram
    participant G as Guest (JIT/Interp)
    participant C as VmmioController
    participant T as Software TLB (Hash)
    participant F as FlatMap (vmmio_ptes)
    participant H as Memory ops

    G->>C: dispatch_access(addr, buf, is_write)
    C->>C: Check Bit 31 (is_linear)
    alt Bit 31 == 0 (Linear RAM)
        C->>C: FastAddressCheck (CMP addr, mem_size)
        alt addr >= guest_ram_size
            C-->>G: Trap (ERR_OUT_OF_BOUNDS)
        else addr < guest_ram_size
            C->>H: access_guest_ram(...)
            H-->>C: data
            C-->>G: ok
        end
    else FC == 12
        C->>C: Check fixed VPN, bounds, read width and alignment
        C-->>G: IPCR or vIRQ value, or trap
    else FC == 8..11
        C-->>G: Trap (Undefined FC)
    else FC == 13..15
        C->>C: Decode FC, VPN, Offset
        C->>T: hash_lookup(vpn)
        alt TLB Hit
            T-->>C: cached translation
        else TLB Miss
            C->>F: ptes.find(vpn)
            alt Not Found
                C-->>G: Trap (Unregistered Page / Undefined FC)
            end
            F-->>C: packed PTE
            C->>C: Resolve memory ID to binding and validate page
            C->>T: Refill entry at Hash(vpn) & (FB_CONF_VMMIO_TLB_ENTRIES - 1)
        end

        C->>C: perm_check(PTE, is_write)
        alt Check Failed
            C-->>G: Trap (Access Violation)
        end

        C->>H: Call read or write with context and block offset
        H-->>C: result
        C-->>G: operation-result
    end
```

### 4.2 仮想DMAとの境界
<!-- traceability: {vDMA} -->
vDMA は `fireball:host/vdma.start(source, destination, byte-count)` の専用host callとして実行する。vDMA の要求設定、開始、完了値は vMMIO レジスタへ書き込まない。

転送元と転送先は、ゲストリニアメモリまたは vMMIO 管理下のマッピングを指定できる。後者のアドレス権限と所有権は `VmmioController` の共通アクセスゲートで検査するが、vDMA の制御要求自体は vMMIO のデバイスページを通らない。

### 4.3 仮想デバイスマップ
<!-- traceability: {vDMA} -->
各領域は `FB_PAGE_SIZE` 単位で割り当てられる。`vMMIO_BASE = 0x8000_0000` 以上の領域を対象とする。

| アドレス範囲 | FC | デバイス名 | 説明 |
|:---| :--- | :--- | :--- |
| `0xC000_1000` | `12` (`0xC`) | **IPCR** | IPCルータ連携レジスタ。オフセット `0x0C` は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §3.3 の KV 上限を読み出す u32 で、常に 8 を返す。 |
| `0xC000_3000` | `12` (`0xC`) | **vIRQ** | 原因付き仮想割り込みディスパッチャ専用ページ |
| `0xD000_0000` – `0xDFFF_FFFF` | `13` (`0xD`) | **DYNAMIC** | HAL 固定スロットの貸与。プール全体で同時に一件（§4.5） |
| `0xE000_0000` – `0xEFFF_FFFF` | `14` (`0xE`) | **SHM** | 共有メモリ。デコード上の全域は256MBだが、予約対象は先頭 `FB_CONF_MAX_SHM_PAGES × FB_PAGE_SIZE` 分のみ。PTE格納表全体の上限は `FB_CONF_VMMIO_MAX_PTES` 件 |
| `0xF000_0000` – `0xFFFF_FFFF` | `15` (`0xF`) | **PASSTHROUGH** | 認可済み物理領域への委譲 |

#### HAL と Passthrough の貸与

プラットフォームは Passthrough の仮想範囲、物理資源、操作関数、読書き権限の上限、共用か専用かを構成時に確定する。同じ資源を別の領域として重複登録しない。明示した共用領域に限り、登録時から所有者 0 の PTE を使う。専用領域には未貸与時の PTE がない。TS の標準構成では模擬 RAM を共用とする。

TS では [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 のページ数に合わせ、無効時の資源指定、実サイズが 1〜4096 バイトの範囲外の資源、伸縮可能なバッファを構成時に拒否する。ホストは構成したバッファをシステムの存続中に切り離さない。モジュールの切替や貸与・返却で登録範囲を変更せず、モジュール側からの追加登録や登録解除を許さない。

HAL と専用 Passthrough は次の手順で既存のメモリ管理情報と PTE を使う。貸与専用の台帳や世代番号は追加しない。

1. 資源の生成者が実行文脈から借り手を特定する。主体不明時は貸与を成立させない。HAL の呼出し規約違反は [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) に従い assert する。権限上限を超える要求、専用 Passthrough の空の権限、同じ資源への重複貸与は既存の写像を変えずに拒否する。HAL はプール全体で一件、専用 Passthrough は資源ごとに一件までとし、別資源の同時貸与を許す。
2. 全ページの範囲と空きを事前に検査し、借り手と許可操作を共通 PTE に設定する。実行中のタスク、ランタイムが渡した主体、PTE の借り手が一致する場合に限り、許可操作を実行する。直接アクセス、MMIO host call、バルク転送のすべてに適用する。
3. 返却は借り手を照合する。COOS はタスク消滅イベントで、そのタスクへの貸与だけを ID 再利用前に回収する。返却・回収では対象の全 VPN の TLB と PTE を失効させる。Passthrough の物理資源は消去せず、次回の貸与にも同じ静的定義を使う。ランタイム破棄時は共用を含む全写像を解除する。

貸与と回収はホスト内部の操作とし、ゲストが借り手 ID や物理資源を指定して写像を作成する経路は設けない。

メモリ側の操作関数が認可済み物理領域の基点にブロック内ページ変位とページ内オフセットを加算する。

### 4.4 Host call で扱う機能
<!-- traceability: {Trap_Interface} {vDMA} -->
システム制御、システムコール、WASI、IPCは `fireball:host/trap` のimport host callで実行し、vDMAは `fireball:host/vdma` の専用importで実行する。これらの要求を vMMIO の SYSCTL／vDMA レジスタへ変換する経路は存在しない。vMMIO はゲストの load/store によるデバイス・共有メモリ・passthrough アクセスだけを扱う。

### 4.5 HAL DYNAMICバッファマッピング (FC=13)
<!-- traceability: {HAL_Interface} {IPC_ZeroCopy} -->
HAL ドライバが独自に確保したバッファを I/O 期間中だけ貸与する。スロット i のゲスト仮想基点は `0xD000_0000 + i × 4096` とする。物理基点はドライバの実体から取得し、スロット番号からは導出しない。

`map-buffer(slot-index, direction)` はCOOS の実行中タスクから借り手を確定し、ドライバのバッファを参照する共通 PTE を登録する。貸与は HAL 全体で一件とし、別スロットへの追加要求も `BUSY` とする。元のバッファ実サイズを超えるストリーム操作は拒否する。

FC=13 では [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) の方向と確定状態に従って PTE の読書き権限を更新し、対象 VPN の TLB を失効させる。未公開の RX と転送中は、予約と借り手を維持したまま読書きビットを両方落とす。余白と vDMA も同じ検査を通る。

`unmap-buffer` は貸与ハンドルと借り手を照合する。返却、借り手の消滅、ランタイム破棄の際は PTE と TLB を失効させてからドライバのバッファを消去する。複製した値にアクセス権は伴わない。

FC=13..15 の共通アクセス検査および HAL 1 ページ貸与モデルに関する形式検証の定理群は §7.1 に整理する。実行文脈の取得、HAL ハンドル、終了イベントの順序と ID 再利用は参照実装で確認する。

### 4.6 共有メモリマッピング (FC=14)
<!-- traceability: {OwnershipTransfer} -->
[system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.1 に従い、メモリマネージャが確保時の実行タスクを初期所有者として台帳に記録する。IPC ルータは移譲を仲介する。vMMIO は管理側からの通知で写像を更新し、各アクセスで現在の所有者と権限を照合する。ゲストの通常の書込みで変更できるのは書込みを許可されたデータだけである。

[system_memory_contract.wit](docs/components/tier1_interface/wit/system_memory_contract.wit) の `shm-handle.handle` は現在の貸与を選ぶ不透明な `u32` である。仮想ページ番号は写像時に別途予約する。TS 内の番号表現は [runtime_memory.md](docs/components/tier2_runtime/runtime_memory.md) §7.2 に従う。

ブロック内のバイト位置 x のアドレスは `0xE000_0000 + page_idx × 4096 + x`。page_idx は先頭予約番号で、最終ページまで共通の変換とパディング規則を適用する。

```mermaid
graph LR
    Guest["Guest App"] -- "Load/Store addr=0xExxx_xxxx" --> vMMIO["vMMIO"]
    vMMIO -- "FlatMap / TLB lookup" --> Entry["vmmio_pte_tier3<br/>VALID & memory reference"]
    Entry -- "PTE Present & Valid" --> Phys["Physical Shared Memory"]
    Entry -- "PTE Absent / Unmapped" --> Trap["TRAP_UNREGISTERED_PAGE"]
```

#### ライフサイクル（IPCルータの所有権移譲契約に従属）
<!-- traceability: {OwnershipTransfer} -->

共有メモリのRevokeから受信側への再マッピングまでのコンポーネント間の責務を示す。

```mermaid
sequenceDiagram
    participant Sender as 送信タスク
    participant Router as IPCルータ
    participant Scheduler as COOS Scheduler / CSPチャネル
    participant Memory as 物理メモリマネージャ
    participant VMMIO as vMMIO
    participant Receiver as 受信タスク

    Sender->>Router: send(channel, shared_block)
    Router->>Scheduler: channel_send(msg)
    Router->>Memory: 送信確約時に Revoke
    Memory->>VMMIO: on_owner_changed(..., IN_FLIGHT)
    VMMIO->>VMMIO: 旧PTEを解除し、該当TLBを無効化
    alt 受信タスクが待機中
        Scheduler->>Receiver: ハンドオフ
    else 受信タスクが未到達
        Scheduler-->>Sender: 受信側到達まで送信タスクを停止
        Receiver->>Scheduler: receive()で待機
        Scheduler->>Receiver: ハンドオフ
    end
    Router->>Memory: 受信者を確認して Grant(shm-id, Receiver)
    Memory->>VMMIO: on_map_page(..., receiver)
    VMMIO-->>Receiver: 受信側アドレス空間へマッピング
    Receiver->>Memory: claim(shm-id) で付与済みビューを取得
```

1. **Alloc (`allocate-shared`)**: メモリマネージャは要求サイズ分の物理領域を確保する。対応する連続仮想ページごとに同じメモリ参照 ID、ブロック内ページ番号、権限、借り手を PTE に登録する。
2. **IPC Revoke**: 送信確約時に IPC ルータがメモリマネージャを通じて送信タスクの権限を無効化する。vMMIO から PTE をアンマップ（削除）し、TLB の該当エントリを即時フラッシュする。この時点で送信タスクからの旧アドレスアクセスは即座に `TRAP_UNREGISTERED_PAGE`（未登録ページフォルト）となり安全に遮断される。
3. **Rendezvous**: IPCルータが 宛先インスタンス専用の CSP チャネル上でハンドルを含むメッセージのバッファなし同期ハンドオフを試みる。受信タスクが既に待機していれば即座に、まだ到達していなければ送信タスクが協調スケジューラ上でブロックする。キューが存在しないため、キュー満杯による差し戻しは発生しない。
4. **IPC Grant**: 所有権変更時に Tier 1 の `PageMappingCallbacks.on_owner_changed` を受け、vMMIO は旧 PTE と TLB エントリを無効化する。ランデブー成立後、Grant に伴う `on_map_page` で受信側の PTE を設定する。受信タスクは `claim(shm-id)` で付与済みの所有ビューを取得する。
5. **IPC 取消し**: [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 で生存送信者に返還する場合だけ、旧アドレスの予約・PTE・アクセス権を復元する。競合時は既存の写像を保ち、復元失敗を通知する。回収する場合は旧写像を無効のままにする。

### 4.7 原因付き vIRQ ディスパッチ
<!-- traceability: {META_ConfigurableSystem} {GLOBAL_InterruptWakeup} -->

vIRQは、物理割り込みの原因源表と有効な登録状態を保持する静的vMMIOページである。ゲストの登録・解除要求は `libfireball` が `fireball:host/virq.register` / `fireball:host/virq.register-slot` / `fireball:host/virq.unregister` へ変換する。ゲストは固定スロットへ直接書き込まず、vSoCが要求を検証して次のCOOS協調境界で原子的に反映する。`REG_IRQ_FLAGS` のポーリングはvIRQの配送経路ではない。

#### vIRQ ページ配置と固定スロット

vIRQ は §4.3 の固定ページを使う。固定の原因源記述子と有効登録値から読出し語を生成し、登録・解除の書込みは拒否する。host callによる登録要求は保留値として扱い、反映前は従来の有効値だけをゲストに返す。

| オフセット | 領域 | アクセス | 内容 |
| :--- | :--- | :--- | :--- |
| `0x000` – `0x0FF` | 静的原因源表 | R | 16バイトの原因源記述子。`vector_id`、分類ノード、`source_id`、属性を保持する |
| `0x100` | root 登録スロット | R | root ディスパッチャの有効なWASM関数インデックス |
| `0x104` | DEVICE 登録スロット | R | DEVICE 分類ディスパッチャの有効なWASM関数インデックス |
| `0x108` | SYSTEM 登録スロット | R | SYSTEM 分類ディスパッチャの有効なWASM関数インデックス |
| `0x10C` | RUNTIME 登録スロット | R | RUNTIME 分類ディスパッチャの有効なWASM関数インデックス |
| `0x110` | FAULT 登録スロット | R | FAULT 分類ディスパッチャの有効なWASM関数インデックス |
| `0x120` – `0x13F` | デバイス登録スロット | R | `device_index` ごとの有効なデバイスディスパッチャ（8 枠 / 32 B 領域内に `FB_CONF_HAL_MAX_DEVICES` 件を配置） |

読出し時の `0xFFFF_FFFF`（`VIRQ_UNREGISTERED`）は未登録を示す固定値である（`virq.register` / `virq.register-slot` へ `0xFFFF_FFFF` を渡す要求自体は不正値として拒否し、解除は `virq.unregister` を使う）。`virq.register` / `virq.register-slot` / `virq.unregister` 以外の登録操作、範囲外ノード、不正な関数インデックス、または期待シグネチャを満たさない関数はvSoCが拒否する。登録対象はroot、`FB_CONF_VIRQ_CATEGORY_COUNT` 分類、各デバイスの静的ノードに限り、親子関係と原因源表はホスト設定で固定する。

#### 静的ノードと原因源表

ノードIDは `root → 分類 → デバイス` の順に固定する。最大ノード数は `FB_CONF_VIRQ_MAX_NODES`（root 1件、分類 `FB_CONF_VIRQ_CATEGORY_COUNT` 件、デバイス `FB_CONF_HAL_MAX_DEVICES` 件）であり、原因源表の最大件数は `FB_CONF_VIRQ_MAX_SOURCES`（SYSTEM/RUNTIME/FAULTの3系統とデバイス源）である。

| ノード | ノードIDの範囲 | 役割 |
| :--- | :--- | :--- |
| root | `0` | すべての原因レコードを受け、登録済み分類へ伝播する最上位ディスパッチャ |
| DEVICE | `1` | デバイス原因を対応する静的デバイスノードへ伝播する分類ディスパッチャ |
| SYSTEM | `2` | システム原因を処理する分類ディスパッチャ |
| RUNTIME | `3` | ランタイム原因を処理する分類ディスパッチャ |
| FAULT | `4` | フォールト原因を処理する分類ディスパッチャ |
| device[n] | `5 + n` | 物理デバイスごとの原因を集約するディスパッチャ |

原因源表はホスト設定で固定する。TS の標準構成は SYSTEM、RUNTIME、FAULT の順に先頭 3 行を置き、いずれも `source_id = 0` とする。行 `3 + n` はデバイス `n` に対応する。読出しと配送判定には同じ割当を使う。

| `vector_id` | 分類 | 対象ノード | `source_id` | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| `0x0100 + n` | DEVICE | `device[n]` | `n` | デバイス`n`の複数原因を集約する |
| `0x1000` | SYSTEM | SYSTEM | 固定値 | COOS・システム制御由来の原因 |
| `0x2000` | RUNTIME | RUNTIME | 固定値 | vSoC・実行制御由来の原因 |
| `0x3000` | FAULT | FAULT | 固定値 | vMMIOアクセス違反等のフォールト原因 |

`n`の有効範囲は`0`から`FB_CONF_HAL_MAX_DEVICES - 1`までであり、表にない組合せは未登録として扱う。物理デバイスが複数の原因を持つ場合も、原因ごとにノードを増やさず、1つの `device[n]` ディスパッチャへ集約する。ディスパッチャは `source_id` と `cause_code` を検査し、同一デバイス内の原因をゲスト関数へ振り分ける。

[Interrupt.lean](experiments/lean4/Fireball/Tier2/Vsoc/Interrupt.lean) の `VirqSource.lookup_iff` と `unique_row` は、ベクタと発生源の組に一致する有効行があるときに限りその行を一意に引けることを示す。`unregistered` は未登録の組の配送候補が空になること、`device_chain` は有効なデバイスの候補順を示す。

#### 原因レコードと戻り値

原因レコードは、COOS の汎用 `interrupt-event` と同じ順序の固定5ワードである。可変長ペイロード、ポインタ、URIは含めない。

| ワード | 内容 |
| :--- | :--- |
| `vector_id` | 静的原因源表で定義された vIRQ 識別子 |
| `source_id` | 物理デバイスまたはシステム源の識別子 |
| `cause_code` | 発生原因の分類コード |
| `payload0` | 原因固有の第1引数 |
| `payload1` | 原因固有の第2引数 |

各ディスパッチャの戻り値は次の3値に固定する。

| 戻り値 | 動作 |
| :--- | :--- |
| `HANDLED` | 現在のノードで処理済みとして終了する。子ノードへ伝播しない |
| `PASS_THROUGH` | 現在のノードでは処理せず、静的な子ノードへ1段だけ伝播する |
| `REJECT` | 不正な原因・登録・引数として診断およびフォールト記録へ進む。下位ノードへ流さず、REJECTを原因とする再帰的なFAULT配送は行わない |

#### 物理割り込みからゲスト配送まで

ISR は原因情報を固定5ワードの`interrupt-event`へ変換し、COOSの`notify_interrupt(event)`で固定長ロックフリーFIFOへ投函する。COOS はFIFOへの投入、満杯時のドロップ、協調境界でのドレイン、待機タスクの起床を所有する。COOSへ制御が戻る境界でvSoCがイベントを受け取り、登録済みのvIRQノードを`root → 分類 → デバイス → ゲスト関数`の順に評価する。WASIの`poll-check` / `poll-wait`はこの経路に参加しない。

```mermaid
sequenceDiagram
    participant ISR as Physical ISR
    participant VMMIO as vMMIO source mapper
    participant COOS as COOS interrupt FIFO
    participant VSOC as vSoC at COOS boundary
    participant Root as root dispatcher
    participant Class as category dispatcher
    participant Device as device dispatcher
    participant Guest as guest function

    ISR->>COOS: notify-interrupt(interrupt-event[5 words])
    COOS->>COOS: enqueue FIFO / drop if full
    COOS->>VSOC: drain event at cooperative boundary
    VSOC->>VSOC: commit pending registrations atomically
    VSOC->>Root: call_indirect(event)
    Root-->>VSOC: PASS_THROUGH
    VSOC->>Class: call_indirect(event)
    Class-->>VSOC: PASS_THROUGH
    VSOC->>Device: call_indirect(event)
    Device-->>VSOC: HANDLED / PASS_THROUGH / REJECT
    VSOC->>Guest: call_indirect(event) when PASS_THROUGH reaches leaf
```

### 4.8 ソフトウェアTLB
<!-- traceability: {vDMA} {OwnershipTransfer} {META_ConfigurableSystem} -->
Stage 3（FC=13/14/15）はランタイムごとに 1 組の TLB を共有する。容量とマスクは [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 の導出件数 T と T − 1 で固定する。モジュール切替時も同じ配列を使う。

| 32 ビット対象のオフセット | フィールド | 内容 |
| --- | --- | --- |
| 0 | VPN タグ（u32） | 上位をゼロにした 20 ビットの VPN。空は `0xffffffff` |
| 4 | PTE 語（u32） | 登録済み PTE の値をそのまま保持する |
| 8 | 管理情報への借用参照 | 操作関数表とコンテキストを持つ管理情報への 32 ビットポインタ |

4 B 整列で 1 件 12 B とする。TS はタグ（Int32Array の空値は −1）と、PTE 語・参照の組を同じ添字で保持する。対象の RAM 見積もりは JS オブジェクトの実測サイズとは独立である。ポインタ幅や整列が異なる対象では実際のレコード幅を用いる。

タグ全体の一致時のみ変換を再利用する。実データや成否の判定結果自体はキャッシュせず、TLB エントリには全 PTE 語（期待所有者・権限フラグを含む）と参照先を保持する。したがって、所有者や権限の変更・Revoke 時には該当 TLB スロットを即時無効化し、`Coherent` 条件を保つ（`GOTCHA-VMMIO-03`）。無効化では同じスロットでもタグが異なる変換を残す。[Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `tlb_index` と `tlb_empty_tag` はマスク結果が配列内に収まり、空値が有効な VPN と一致しないことを示す。

- **Guest RAM アクセス時の TLB 完全バイパス (`GOTCHA-VMMIO-01`)**: {GOTCHA-VMMIO-01} <!-- definition: {GOTCHA-VMMIO-01} -->
  **設計理由と不変条件**: 最上位ビットが 0 のアドレス空間（`0x0000_0000`〜`0x7FFF_FFFF`）はゲスト RAM 専用領域である。全メモリアクセスの 99% 以上を占める最頻パスにおいて毎回 TLB ルックアップやハッシュ計算を行うと、実行性能が致命的に劣化する。そのため、最上位ビットが 0 のアクセスは TLB を一切参照せず、直接ゲストベースアドレス加算＋サイズ境界検査のみで即時メモリアクセスを完結させる。TLB は FC=13,14,15 にだけ適用される。
- **Folding XOR によるスロット選択 ({GOTCHA-VMMIO-02})**: <!-- definition: {GOTCHA-VMMIO-02} -->
  - VPN は `raw >> 12` の 20 ビットとする。検索・充填・無効化のすべてで `t = vpn ^ (vpn >> a)`、`index = (t ^ (t >> b)) & (T - 1)` を使う。右シフトはゼロ埋めとする。
  - 生成時に 1 ≤ a < b ≤ 19 の全 171 組から選ぶ。2 段を展開すると VPN とその a、b、a + b ビット右シフトの XOR となり、段の順序を入れ替えても同じ値を得る。a + b ≥ 20 の項は 0 となる。製品は定数だけを使う。TS は vSoC 構築時に一度だけ選び、凍結した組とマスクを全モジュールで共用する。アクセス時の候補探索、実行中の再選択、候補表の常駐は行わない。
  - 評価用の集合 F は SHM の同時ページ数上限 U を先頭 VPN `0xe0000` から詰めた列と、構成で有効な Passthrough の全 VPN から作る。HAL は基点 `0xd0000` から H 個のバッファを 1 件ずつ貸与する場合を調べる。TS の Passthrough は最大 1 ページ、H は `maxHalBuffers` である。
  - 次の順に最小化する。① F の件数から使用スロット数を引いた値 C、② F と同じスロットを選ぶ HAL 貸与先の数 L、③ 有効な各領域の先頭同士が衝突すれば 1、しなければ 0 とする値 B、④ a が添字幅 log₂ T と等しければ 0、それ以外は 1 とする値 W、⑤ a、⑥ b。TS は `4 × (C × (H + 1) + L) + 2 × B + W` を比較し、同点なら昇順で最初の組を残す。L ≤ H なので後順位の改善で上位の判定は逆転しない。
  - 参照構成では T = 8、U = H = 4、Passthrough は `0xf0000`。選択結果は (3, 14) となり、SHM は順に 7・6・5・4、Passthrough は 3、HAL は 2・3・0・1 を選ぶ。HAL 1 の貸与中は Passthrough と衝突する。断片化、任意位置への写像、アクセス頻度は評価対象外であり、ヒット率は保証しない。

- **アクセス権限剥奪（Revoke）時の TLB 即時無効化 (`GOTCHA-VMMIO-03`)**: {GOTCHA-VMMIO-03} <!-- definition: {GOTCHA-VMMIO-03} -->
  - **設計理由と不変条件**: 共有メモリの送信や権限剥奪トランザクションにおいて、所有者 ID を `FB_TASK_ID_FLIGHT` へ変更する際は、該当 VPN に対応する TLB エントリを直ちに無効化する。TLB 無効化を怠ると、古いタスクからデータが読み書き可能となり、所有権移譲プロトコルの安全性（ゼロコピー手渡しと二重所有防止）が破壊されるためである。
- **キャッシュ更新 & 押し出し (Eviction & Refill)**:
  TLB ミス時は FlatMap と参照先から解決した変換結果で該当スロットを置換する。衝突時も全 VPN タグを照合する。

- **権限チェック**:
  TLB は変換結果をキャッシュする。権限の検証（PTEの読み書きパーミッション、Owner IDなど）は、TLBヒット時も含めて毎回インラインで実施され、TLBヒットが安全性の検査をバイパスすることはない。

## 5. インターフェース定義

### 5.1 公開API
外部から利用可能なオブジェクト指向APIを定義する。

#### アクセスディスパッチ (`dispatch-access`)

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | vSoC 実行エンジンからトラップされたメモリアクセスを高速RAMバイパス判定し、Stage 2 は固定ページを直接読み、FC=13,14,15 は TLB または FlatMap で PTE を解決して権限を検査する。 |
| シグネチャ | `dispatch-access(addr: u32, buffer: list<u8>, is-write: bool) -> operation-result` |
| 引数と役割 | `addr`: アクセス先アドレス（`raw` アドレス）<br>`buffer`: データバッファ (read時out, write時in)<br>`is-write`: 書き込みフラグ |
| 事前条件 | リニアRAMまたは vMMIO領域（制限空間内）への正常な境界内アクセスであること。 |
| 事後条件 | 許可アドレス：ハンドラ実行完了 / メモリアクセス完了。非許可アドレス：アクセス違反トラップ。 |
| 不変条件 | アドレスデコードおよびルックアップの結果は決定論的である。 |
| エラー時の挙動 | 非許可アドレス、未割当てページへのアクセスはトラップを発生させる。 |
| 期待する結果 | 正常：当該段階の権限検査を通過し、結果がゲストに反映される。 |
| 補足 | Software TLB ヒット時は FlatMap の二分探索を省略する。 |

## 6. 制約達成の方策

### 6.1 性能制約と方策
<!-- traceability: {META_ConfigurableSystem} {vMMIO_TLB} -->
- **目標**: MMIOアクセスのオーバーヘッドを最小化する。
- **方策1**: vMMIOデバイス（IPCR等）をFC=12に配置し、完全な VPN の比較で直接解決できるようにする。SYSCTL／vDMAのhost callはこの経路を使用しない。
- **方策2**: アドレス空間を RAM Bypass（最上位ビット=0）と vMMIO領域（最上位ビット=1）に分割し、探索とデコードのホットパス探索コストを削減する。
- **方策3**: ダイレクトマップ型 Software TLB により、FC=13,14,15 の繰り返しアクセスを完全 O(1) で超高速キャッシュ解決する。

### 6.2 メモリ制約と方策
<!-- traceability: {META_ConfigurableSystem} {META_FlatMapIndexed} -->
- **目標**: マップ管理用のメモリを最小化する。
- **方策**: `fireball::flat_map_view<uint32_t, uint32_t>`（静的ソート済み配列）によるフラットな PTE 管理に集約し、構成上限件数分の RAM を予約する。

### 6.3 安全性制約と方策
<!-- traceability: {META_RestrictedPhysicalAccess} {OwnershipTransfer} -->
- **目標**: ゲストが許可されていない物理アドレスにアクセスできないことを保証する。
- **方策**: Stage 2 では固定の読出し条件を検査する。FC=13,14,15 は TLB ヒット時も解決した PTE の権限を検査する。TLB は変換結果を保持し、権限チェックをバイパスしない。FC=14 は §4.6 の貸与に従い、Revoke 時に該当する全ページの TLB エントリを即時無効化する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {GOTCHA-VMMIO-01} {GOTCHA-VMMIO-03} {OwnershipTransfer} -->

Bit-31 以上では先頭で FC=12 固定ページ・FC 13..15 動的 vMMIO・FC 8..11 未定義領域を判定し、FC=8..11 は全アクセスをトラップする。各領域の不変条件は次のとおり Lean 4 とテストで検証する。

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **Bit-31 RAM/vMMIO 分離・FC=12 固定ページ** | [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `guestRam_never_aliases_vmmio`、`stage3_dispatch`、`static_dispatch`、`static_read_only`、`static_unassigned`、`other_runtime_unchanged`、`shared_vmmio`、`imported_alias`、`distinct_backings`、`growth_visibility`、`growth_refused`、`growth_opens_range`。上位 4 bit から FC=12 と FC 13..15（`FC 8..11` 除外）への排他ルーティング・読取専用性・他ランタイム非干渉・伸長可視性を証明 | `TEST-VMMIO-01`〜`03`、`10`、`12`〜`15` および `virq` 登録境界（`0xFFFF_FFFF` 拒否、`0x120`〜`0x13F`）で確認 |
| **Stage 3 PTE・TLB 整合・Revoke 即時失効** | [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) と [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.roundtrip`、`lookup_eq`、`refill_coherent`、`after_revoke`、`revoke_coherent`、`other_denied`、`span_bound`、`padding`、`cached_dispatch`、`revoked_dispatch`。PTE と一致する `Coherent` な TLB においてキャッシュ実行と直接探索が一致し、Revoke で即時遮断されることを証明 | `TEST-VMMIO-16`、`18`、`20`〜`23`、`27` で TLB ヒット時所有者/権限再検査と失効を確認 |
| **HAL 1 ページ貸与・レジスタ・vMMIO 間転送** | [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `device_translation`、`hal_translation`、`hal_phase_lookup`、`hal_phase_access`、`missing_actor`、`busy`、`device_other_denied`、`read_only_device`、`exit_invalidates`、`reclaim_after_lend`、`other_exit_preserves`、`register_width`、`invalid_register_access`、`sample_before_clear`、`preflight`、`unsupported_bulk`、`no_bulk`、`vdma_buffer`、`Stage3.transfer`。なお `Device.valid` は FC=13/15 の 1 ページ単位、`Stage3.transfer` は vMMIO↔vMMIO 転送を対象とする（RAM↔vMMIO vDMA と物理ドライバ内部はモデル外） | HAL 複数ページ・RAM↔vMMIO vDMA・実行文脈・ID 再利用・実転送回数を [runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) で確認 |
| **Folding XOR・TLB 配置** | [TlbFold.lean](experiments/lean4/Fireball/Budget/Ram/TlbFold.lean) の `candidate_iff`、`count`、`bounded`、`optimal`、`placement_minimum`、`reference_choice`、`reference_conflicts` と [Base.lean](experiments/lean4/Fireball/Budget/Ram/Base.lean) の `tlb_index`、`tlb_empty_tag` | `TEST-VMMIO-14` で全 171 組総当たり照合を確認 |

### 7.2 検証モデルと反証可能性
Stage 3 の `resolve_exact` / `lookup_eq` は TLB が現在の PTE 探索と整合している条件（`Coherent`）でキャッシュと直接探索の一致を示し、書込み権限変更や Revoke 時の無効化手順は [runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) で検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。測定条件は [vmmio_bench_spec.md](docs/components/tier2_runtime/benchmarks/vmmio_bench_spec.md) に示す。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動や ARMv8-M 向け物理デバイスマッピングは [runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) およびターゲット実機試験で確認する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
