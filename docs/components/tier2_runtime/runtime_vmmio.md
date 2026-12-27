# vMMIO コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     concept: concepts/vmmio_concept.py
     test: docs/qa/tier2_runtime/runtime_vmmio_test_spec.md
-->

## 1. コンセプト
<!-- traceability: {OneRuntimeOneGuest} {MultiModule_Support} {vMMIO_Isolation} {META_RestrictedPhysicalAccess} {vMMIO_TrapAndEmulate} {PhysicalPassthrough} {DynamicMmap} {UnifiedAccessModel} {Fast_Path_GPIO} {META_FlatMapIndexed} {META_NoStdVector} {GLOBAL_Policy_Memory} {ResourceLifecycle} {StateConsistency} {VDMA} -->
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

[Access.lean](experiments/lean4/Fireball/Access.lean) の `authenticated`、`non_amplification`、`revoked` は、一つの資源の生存期間と操作範囲を固定して、主体の一致、生成者から各貸与を経た許可、途中の失効による拒否を示す。発行記録の真正性、実行主体の取得、失効とキャッシュ無効化の同期は実装で確認する。貸与列の実行時保持は要求しない。PASSTHROUGH の実行経路は [`runtime_vmmio_test_spec.md`](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) の TEST-VMMIO-33 で照合する。

ホストとゲストの境界を越え、vMMIO アドレス空間（Bit 31 == 1、Stage 2 / 3）を経由するアクセスは、この層が仲介する。ゲスト専用 RAM（Stage 1: Bit 31 == 0）は vMMIO の管理対象外である。ゲスト専用 RAM には、境界検査だけで完結する高速バイパス経路を設ける。詳細は後述する。

WASM ゲストのリニアメモリは標準仕様に従い、`FB_CONF_WASM_PAGE_SIZE` 単位で管理する論理空間である。vMMIO Stage 1の`guest_ram_size`はシミュレータのゲストアドレス窓に対する境界判定値であり、WASMリニアメモリのページ数を表さない。リニアメモリの物理バック方式とARMv8-Mの容量対応はTBDとする。境界超過アクセスは即座にトラップする。ホスト/デバイス側のvMMIO領域は `FB_PAGE_SIZE` 単位で管理する。

FC=14,15 では、PTE（Page Table Entry）の保存にシステム設計規約に準拠した `FB_CONF_VMMIO_MAX_PTES` 件の静的ソート済み配列と、それを引く `fireball::flat_map_view` を採用する。仮想ページ番号（VPN）から PTE へのマッピングをフラットに保持・管理する。PTE登録が `FB_CONF_VMMIO_MAX_PTES` 件を超える場合は、契約違反として `assert` で停止する。

標準の `std::flat_map` を素のまま用いない理由: C++23 の `std::flat_map` はコンテナアダプタであり、既定の下位コンテナが `std::vector` である。そのままでは動的再確保に伴うレイテンシ揺らぎとメモリ断片化の排除原則に抵触する。本プロジェクトでは表の実体を静的配列から確保し、`fireball::flat_map_view` で引く設計とする。

FlatMap 単体での探索は $O(\log N)$ である。本アーキテクチャでは手前に **ダイレクトマップ方式のソフトウェアTLB（`FB_CONF_VMMIO_TLB_ENTRIES` エントリ、$O(1)$ キャッシュ）**（`{vMMIO_TLB}`）を配置する。 <!-- definition: {vMMIO_TLB} --> JIT 実行やホットな共有メモリ操作のクリティカルパスでは、大半のアクセス（目標 90% 以上）が TLB キャッシュヒット（$O(1)$）で高速解決される。FlatMap 化に伴うテーブル探索の遅延は十分に吸収される。

1. **リニアアドレス空間フィルタ（高速バイパス & 境界チェック）**:
   32ビットゲストアドレスの最上位ビット（Bit 31）が `0` の場合、そのアドレスは vMMIO 管理対象外として、Stage 1（ゲストRAM）への直接アクセスとして高速バイパス（O(1) 処理）を実行する。
   - **統一境界チェック**: 比較命令ベースの境界チェックであり、マスクは用いない。1バイト以上のアクセスでは `addr >= guest_ram_size` または `access_size > guest_ram_size - addr` を境界外とする。全アクセス範囲がゲストRAM内に収まる必要がある。`guest_ram_size` に2の冪の制約はない。トラップは必須であり、境界外アドレスのラップアラウンド継続は許容しない。JIT トレース側も同一の比較・トラップ方式を採り、トラップ時はインタープリタへフォールバックする。
2. **FlatMap PTE 管理**:
   最上位ビット（Bit 31）が `1` のアドレス空間を vMMIO 領域（`0x8000_0000` – `0xFFFF_FFFF`）とする。
   - 仮想ページ番号（VPN = `raw >> 12`）をキーとして、FlatMap（`vmmio_ptes`）に PTE を格納する。
   - 動的 SHM ページや物理パススルーページをフラットに登録・管理できる。
3. **ダイレクトマップ方式ソフトウェアTLB（完全O(1)キャッシュ）**:
   ホットパス高速化のため、一発でインデックスが決まるダイレクトマッピング（ハッシュ方式、`FB_CONF_VMMIO_TLB_ENTRIES` エントリ固定サイズ）を採用する。
   - 仮想ページ番号（`vpn = raw >> 12`）からハッシュ関数で `tlb_idx`（`0 .. FB_CONF_VMMIO_TLB_ENTRIES - 1`）を算出してTLBに直接アクセスする。エントリ数は2の冪とする。ヒット時は権限チェックを通過した後に即時実行する。

Stage 2 は固定アドレスと操作種別・幅を検査する。Stage 3 は固定スロットの貸与または PTE の権限をアクセスごとに検査する。ゲストRAM（Stage 1）はPTEを経由せず、`FastAddressCheck`（`{FastAddressCheck}`）による境界チェックのみをゲートとする別経路である。 <!-- definition: {FastAddressCheck} --> アクセス特性に応じてセキュリティゲートを以下の3段階に階層化する。

1. **Stage 1 (ゲストRAMバイパス)**: ゲスト専用RAM領域（Bit 31 == 0、FC=0..7）。`addr >= guest_ram_size` による比較ベースの単一の高速境界チェック（FastAddressCheck）を行い、境界外は即座にトラップする。
2. **Stage 2 (静的vMMIO, FC=12)**: コンパイル時にアドレスが確定するコアデバイス（IPCR、vIRQ）。システムコールと VDMA の host call はこのアドレス空間を経由しない。
3. **Stage 3 (動的vMMIO, FC=13-15)**: HAL DYNAMIC（FC=13, `0xD000_0000`）、SHM（FC=14, `0xE000_0000`）、PASSTHROUGH（FC=15, `0xF000_0000`）領域のアクセス。FC=13 は §4.5 の貸与を直接照合し、FC=14,15 は TLB または FlatMap を経由して PTE を解決し、エントリの権限フィールドで可否を判定する。

Stage 3 の単一のロード、ストア、バルク転送、VDMA転送が触れる範囲は、解決した1つの仮想ページと貸与スロットまたは PTE の実範囲内に収める。FC=14 SHMでは `mapping_size` も上限とし、開始アドレスだけが有効でも範囲末尾が上限を越える場合は `OUT_OF_BOUNDS` とする。本層はページ境界をまたぐ要求を自動分割しない。呼び出し側はページごとに別要求を行い、それぞれ独立した権限検査を受ける。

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
    Decoder -- "FC 13" --> HAL["Fixed slot, borrower and bounds"]
    Decoder -- "FC 14..15" --> TLB
    TLB -- TLB Hit (O(1)) --> PermGate
    TLB -- TLB Miss --> Walk[FlatMap Lookup]
    Walk -- lookup VPN --> FlatMap
    FlatMap -- returns --> WalkResult[Resolved PTE]
    WalkResult -- refills --> TLB
    WalkResult --> PermGate
    PermGate -- "Passed" --> Handler["PTE Handler<br/>(Device or Phys)"]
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
| VPN (Virtual Page Number) | 仮想ページ番号。Stage 2 は全 20 bit で固定ページを選択する。FC=14,15 は FlatMap のキーおよび TLB のマッチタグ。 | ビット[31:12]（20 bits: `raw >> 12`） |
| Offset | `FB_PAGE_SIZE` ページ内でのバイトオフセット。PTE 解決後に相対アドレスとして使用。 | ビット[11:0]（12 bits）、`FB_PAGE_SIZE` |

アドレスデコード、TLB 探索、境界検査、および PTE 解決の実行可能なリファレンス実装は [`vmmio_concept.py`](docs/components/tier2_runtime/concepts/vmmio_concept.py) を正本とする。

**アドレス分解の対応関係**

| アドレス範囲 | MSB | FC | 割り当て用途 |
| :--- | :--- | :--- | :--- |
| `0x0000_0000` – `0x7FFF_FFFF` | 0 | - | ゲスト RAM（WASM線形メモリ）— Stage 1 |
| `0xC000_0000` – `0xCFFF_FFFF` | 1 | 12 (`0xC`) | Static Devices（IPCR, vIRQ）— Stage 2。SYSCTL／VDMAのhost call transportは含まない |
| `0xD000_0000` – `0xDFFF_FFFF` | 1 | 13 (`0xD`) | DYNAMIC — §4.5 の固定スロット貸与 |
| `0xE000_0000` – `0xEFFF_FFFF` | 1 | 14 (`0xE`) | SHM（共有メモリ）— Stage 3。この256MBはアドレスデコード上のFC=14全域であり、ビットマップアロケータがPTEを割り当てる範囲は先頭 `FB_CONF_MAX_SHM_PAGES` 個の `FB_PAGE_SIZE` スロットである。残りはPTE未登録のまま予約され、アクセスは`TRAP_UNREGISTERED_PAGE`となる |
| `0xF000_0000` – `0xFFFF_FFFF` | 1 | 15 (`0xF`) | PASSTHROUGH（物理アドレス直結）— Stage 3 |

#### コントローラ群
<!-- traceability: {META_Static_Resolution} {META_FlatMapIndexed} -->
アドレスデコード・FlatMap PTE ルックアップ・TLBキャッシュ管理をカプセル化する。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| FlatMap ページテーブル | 仮想ページ番号 (VPN) → 32bit PTE のマッピング。`FB_CONF_VMMIO_MAX_PTES` 件固定で、登録超過は契約違反として `assert` で停止する。 | `vmmio_ptes[FB_CONF_VMMIO_MAX_PTES]`（`fireball::flat_map_view<uint32_t, uint32_t>`） |
| ソフトウェアTLB（グローバル） | 仮想ページ番号 (VPN) → PTE マッピングをダイレクトマップハッシュでキャッシュ。ホットパスを完全 O(1) に高速化する。 | `vmmio_tlb_cache[FB_CONF_VMMIO_TLB_ENTRIES]`（固定容量、ハッシュ結合） |

#### 静的デバイスの選択
<!-- traceability: {META_Static_Resolution} {vMMIO_TrapAndEmulate} {vMMIO_Isolation} -->

FC=12 は §4.3 の IPCR と vIRQ の完全な VPN だけを直接選択する。各ページは 4096 バイトで、同じランタイム内の全モジュールがそのランタイムの状態を読む。ページ単位の登録・解除を公開せず、PTE、TLB、動的領域枠を消費しない。vIRQ の割込み先の登録はページの配置を変更しない。

ページをまたぐ操作は `OUT_OF_BOUNDS`、未割当て VPN は `UNREGISTERED_PAGE` とする。割当て済みページでは u8 と整列した u32 の読出しだけを許す。未整列の u32 読出しは `OUT_OF_BOUNDS`、書込みと他の型は `ACCESS_VIOLATION` とする。

[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `AddressSpace.static_exact` は両ページの範囲を、`static_dispatch`、`static_read_only`、`static_unassigned` は固定経路と拒否条件を示す。`shared_vmmio` と `other_runtime_unchanged` はモジュール間の共有とランタイムごとの独立性を扱う。

#### Stage 3 ページテーブルエントリ（FC=14,15）
<!-- traceability: {META_Static_Resolution} {OwnershipTransfer} -->
SHM (FC=14) および Passthrough (FC=15) 向け。PTEにはページ保護フラグと所有タスクIDを保持する（SHMの独立メタデータは `{VmmioShmDelegation}`）。マップ済みページの所有者とスケジューラの現在タスクIDが異なる場合は`OWNER_MISMATCH`で遮断する（`{OwnerMismatchTrap}`）。 <!-- definition: {OwnerMismatchTrap} --> 未登録・Revoke済みページは`UNREGISTERED_PAGE`とする（`{UnregisteredPageTrap}`）。 <!-- definition: {UnregisteredPageTrap} --> Revokeまたは所有権変更時はPTEをアンマップしてTLBをフラッシュする。

```
32-bit Stage 3 permission PTE (mapping metadata is held beside it):
[31:12] PPN (Physical Page Number, 20 bits: phys_page; page-backed mappings)
[11]    VALID (1 = 有効マッピング)
[10]    READ (1 = 読み出し許可)
[9]     WRITE (1 = 書き込み許可)
[8]     EXEC (1 = 実行許可 — Passthrough で使用)
[7:0]   OWNER_TASK_ID (SHM)
```

**FC=14（SHM）のマッピングは、共有メモリマネージャの予約スロットイベント購読により駆動される。`FB_PAGE_SIZE` 仮想スロット番号、物理バック基点、実サイズは独立したマッピングメタデータとして保持する。`FB_PAGE_SIZE` の仮想予約は同量の物理RAM確保を意味しない。vMMIOはイベントに応じてPTE・サイズメタデータを登録または削除し、対応TLBをフラッシュする。** {VmmioShmDelegation} <!-- definition: {VmmioShmDelegation} -->

#### 仮想アドレス割り当てアルゴリズム（ビット並列連続ビットマップ方式）
<!-- traceability: {META_Static_Resolution} -->
vMMIO SHM領域の先頭 `FB_CONF_MAX_SHM_PAGES` ページは `FB_PAGE_SIZE` 単位の仮想予約スロットとして扱う。各SHMブロックが1スロットを占有し、PTEメタデータに物理基点と要求サイズを保持する。予約番号は固定長のページ台帳で管理する。物理SHM容量（`FB_CONF_SHM_SIZE`）とは別予算であり、スロット予約だけでは物理バイトを消費しない。

#### FlatMap ページテーブル定義
<!-- traceability: {META_FlatMapIndexed} {vMMIO_Isolation} -->
システム全体の共通ポリシーに準拠し、PTE の保存には `fireball::flat_map_view<uint32_t, uint32_t>`（キー: VPN = `raw >> 12`、値: 32bit PTE）を採用する。
| 構造体・型定義名 | 構成要素 | 型分類 | 役割と不変条件 |
| :--- | :--- | :--- | :--- |
| `pte_entry` | `vpn` (Key: 仮想ページ番号: 20bit)<br>`pte` (Value: 32bit PTE属性) | 構造体 | ソート済みページテーブルの1レコード |
| `VmmioPteStore` | `std::array<pte_entry, FB_CONF_VMMIO_MAX_PTES>` | 固定長配列 | コンパイル時に静的確保されるPTE実体ストレージ（動的確保ゼロ）。容量超過は `assert` で停止 |
| `VmmioPteView` | `fireball::flat_map_view<uint32_t, uint32_t>` | ビュー | 二分探索索引を提供する軽量ゼロコピービュー |

#### ハンドラ定義
読み書きアクセス発生時に呼び出される関数の共通インターフェース。

| 項目名 | 機能と役割 | 備考（制約、型など） |
| :--- | :--- | :--- |
| アクセス形式定義 | 相対オフセットとデータ列（可変バイナリビュー）を引数に取る関数の形式 | `status(offset, span, is_write)` |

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
    Fixed --> ReadPage["Read local IPCR / vIRQ page or trap"]
    Static -- "FC 8..11" --> InvalidFC["Trap: Undefined FC"]
    Static -- "FC 13" --> Loan["Check slot, borrower and bounds → HAL buffer or trap"]
    Static -- "FC 14..15" --> FoldingXOR["GOTCHA-VMMIO-02: Hash = tlb_hash(VPN) & (FB_CONF_VMMIO_TLB_ENTRIES - 1)"]
    FoldingXOR --> ProbeTLB["Probe Direct-Mapped TLB at index [Hash]"]

    ProbeTLB --> TLBHit{"TLB Entry.vpn == VPN?"}
    TLBHit -- "Yes (TLB Hit)" --> CheckPermHit{"Permission Check<br/>(Valid & Read/Write Permitted?)"}
    CheckPermHit -- "Failed" --> TrapAccessHit(["Trap: Access Violation"])
    CheckPermHit -- "Passed" --> ExecHandler["Execute Cached PTE Handler / Offset Add (O(1))"]
    ExecHandler --> Complete(["Memory Access Completed"])

    TLBHit -- "No (TLB Miss)" --> FlatMapWalk["Binary Search VPN in Sorted vmmio_ptes FlatMap (O(log N))"]
    FlatMapWalk --> WalkFound{"PTE Found?"}
    WalkFound -- "No" --> Fault(["Trap: VMMIO Page Fault / Access Denied"])
    WalkFound -- "Yes" --> RefillTLB["Refill TLB Slot [Hash] with Resolved PTE"]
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
    Mem->>vMMIO: Map Page for Receiver: map_shm_page(vpn, phys_page)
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
    participant H as Handler / PhysMem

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
    else FC == 13
        C->>C: Check loan, task and slot bounds
        C-->>G: HAL buffer access or trap
    else FC == 14..15
        C->>C: Decode FC, VPN, Offset
        C->>T: hash_lookup(vpn)
        alt TLB Hit
            T-->>C: cached PTE
        else TLB Miss
            C->>F: ptes.find(vpn)
            alt Not Found
                C-->>G: Trap (Unregistered Page / Undefined FC)
            end
            F-->>C: resolved PTE
            C->>T: Refill entry at Hash(vpn) & (FB_CONF_VMMIO_TLB_ENTRIES - 1)
        end

        C->>C: perm_check(PTE, is_write)
        alt Check Failed
            C-->>G: Trap (Access Violation)
        end

        C->>H: Access SHM or passthrough
        H-->>C: result
        C-->>G: operation-result
    end
```

#### vMMIO フルセット・コンセプトコード

FlatMap ページテーブル、ダイレクトマップ
ソフトウェアTLB、および PTE 権限・所有権検査を含む実行可能なリファレンス実装は
[`vmmio_concept.py`](docs/components/tier2_runtime/concepts/vmmio_concept.py) を正本とする。
仕様書側に複製は置かない（二重管理を避けるため）。

### 4.2 仮想DMAとの境界
<!-- traceability: {VDMA} -->
VDMA は `fireball:host/vdma.start(source, destination, byte-count)` の専用host callとして実行する。VDMA の要求設定、開始、完了値は vMMIO レジスタへ書き込まない。

転送元と転送先は、ゲストリニアメモリまたは vMMIO 管理下のマッピングを指定できる。後者のアドレス権限と所有権は `VmmioController` の共通アクセスゲートで検査するが、VDMA の制御要求自体は vMMIO のデバイスページを通らない。

### 4.3 仮想デバイスマップ
<!-- traceability: {VDMA} -->
各領域は `FB_PAGE_SIZE` 単位で割り当てられる。`vMMIO_BASE = 0x8000_0000` 以上の領域を対象とする。

| アドレス範囲 | FC | デバイス名 | 説明 |
|:---| :--- | :--- | :--- |
| `0xC000_1000` | `12` (`0xC`) | **IPCR** | IPCルータ連携レジスタ。オフセット `0x0C` は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §3.3 の KV 上限を読み出す u32 で、常に 8 を返す。 |
| `0xC000_3000` | `12` (`0xC`) | **vIRQ** | 原因付き仮想割り込みディスパッチャ専用ページ |
| `0xD000_0000` – `0xDFFF_FFFF` | `13` (`0xD`) | **DYNAMIC** | HAL 固定スロットの貸与。プール全体で同時に一件（§4.5） |
| `0xE000_0000` – `0xEFFF_FFFF` | `14` (`0xE`) | **SHM** | 共有メモリ。デコード上の全域は256MBだが、予約対象は先頭 `FB_CONF_MAX_SHM_PAGES × FB_PAGE_SIZE` 分のみ。各PTEの物理基点と実サイズは要求に応じる。PTE格納表全体の上限は `FB_CONF_VMMIO_MAX_PTES` 件 |
| `0xF000_0000` – `0xFFFF_FFFF` | `15` (`0xF`) | **PASSTHROUGH** | 物理アドレス直結 |

PASSTHROUGH アドレス変換:
`物理アドレス = pte.phys_page << 12 | Offset`

### 4.4 Host call で扱う機能
<!-- traceability: {Trap_Interface} {VDMA} -->
システム制御、システムコール、WASI、IPCは `fireball:host/trap` のimport host callで実行し、vDMAは `fireball:host/vdma` の専用importで実行する。これらの要求を vMMIO の SYSCTL／VDMA レジスタへ変換する経路は存在しない。vMMIO はゲストの load/store によるデバイス・共有メモリ・passthrough アクセスだけを扱う。

### 4.5 HAL DYNAMICバッファマッピング (FC=13)
<!-- traceability: {HAL_Interface} {IPC_ZeroCopy} -->
HAL が保持する固定長プールの貸与期間だけ、ゲストと HAL ドライバが同じスロットにアクセスする。`DYNAMIC` は貸与状態が変化することを示す。物理配置と仮想ページの対応は全 I/O を通して固定し、PTE 登録、TLB 操作、空きリスト探索を行わない。

スロット数を N、各スロットの容量を S バイトとする。スロット i（0 ≤ i < N）の仮想基点は `0xD000_0000 + i × 4096`、物理プール内の基点は `i × S` である。ゲストアドレスから全 VPN と領域先頭 VPN の差で i を求める。ページ内オフセット o、幅 w に対し、貸与中の i と一致し、現在タスクが借り手で、`o + w ≤ S` なら `i × S + o` にアクセスできる。未貸与または別のスロットは `UNREGISTERED_PAGE`、借り手の不一致は `OWNER_MISMATCH`、ページ境界またはスロット実容量の超過は `OUT_OF_BOUNDS` とする。vDMA の端点も同じ検査を通す。

貸与はプール全体で一件とする。別スロットも含め、貸与中の追加要求は `BUSY` とする。HAL は `map-buffer` 時に借り手を実行文脈から確定し、`unmap-buffer` 時に現在の貸与ハンドルと借り手を照合する。借り手の消滅またはランタイムの破棄でも貸与を終了し、内容を消去する。スロット自体は解放しない。以前の値の複製にアクセス権は伴わない。

[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `AddressSpace.hal_dispatch` は FC=13 を直接解決する。`HalPool.fixed_slot`、`access_exact`、`loan_access` は固定配置とアクセス条件を、`busy`、`other_denied`、`after_release` は競合・他者・解除後の拒否を示す。解除の認可とハンドルの更新は Python と TS で検査する。

### 4.6 共有メモリマッピング (FC=14)
<!-- traceability: {OwnershipTransfer} -->
SHM へのアクセスは **IPCルータ経由でのみ許可される**。ゲストは IPCルータからハンドルを受け取ることによってのみ FC=14 アドレス空間にアクセスできる。SHM の所有権状態は IPCルータが一元管理し（[`ipc_router.md`](docs/components/tier1_interface/ipc_router.md) 準拠）、vMMIO はその状態を執行するのみ。

- **SHMハンドル**: `(page_idx << 8) | slot_idx` の識別値。`page_idx`は4KB仮想予約スロット番号であり、物理アドレスや物理ページ番号ではない。
- **アクセスアドレス**: `0xE000_0000 | (page_idx << 12) | offset_in_page`。PTEはその予約を物理バック基点へ対応付け、アクセスオフセットが要求サイズ以上なら`TRAP_OUT_OF_BOUNDS`とする。

```mermaid
graph LR
    Guest["Guest App"] -- "Load/Store addr=0xExxx_xxxx" --> vMMIO["vMMIO"]
    vMMIO -- "FlatMap / TLB lookup" --> Entry["vmmio_pte_tier3<br/>VALID & PPN"]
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
    Scheduler->>Memory: Revoke / ownerをIN_FLIGHTへ変更
    Memory->>VMMIO: on_owner_changed(..., IN_FLIGHT)
    VMMIO->>VMMIO: 旧PTEを解除し、該当TLBを無効化
    alt 受信タスクが待機中
        Scheduler->>Receiver: ハンドオフ
    else 受信タスクが未到達
        Scheduler-->>Sender: 受信側到達まで送信タスクを停止
        Receiver->>Scheduler: receive()で待機
        Scheduler->>Receiver: ハンドオフ
    end
    Scheduler->>Memory: Grant(shm-id, Receiver)
    Memory->>VMMIO: on_map_page(..., receiver)
    VMMIO-->>Receiver: 受信側アドレス空間へマッピング
    Receiver->>Memory: claim(shm-id) で付与済みビューを取得
```

1. **Alloc (`allocate-shared`)**: COOS / 物理メモリマネージャが4KB仮想予約スロットを1つ確保し、要求サイズ分だけSHM物理バック領域から割り当てる。vMMIOは物理基点・実サイズ・所有者をそのVPNへ登録する。
2. **IPC Revoke**: 送信確約時にスケジューラが送信タスクの権限を無効化する。vMMIO から PTE をアンマップ（削除）し、TLB の該当エントリを即時フラッシュする。この時点で送信タスクからの旧アドレスアクセスは即座に `TRAP_UNREGISTERED_PAGE`（未登録ページフォルト）となり安全に遮断される。
3. **Rendezvous**: IPCルータが 宛先インスタンス専用の CSP チャネル上でハンドルを含むメッセージのバッファなし同期ハンドオフを試みる。受信タスクが既に待機していれば即座に、まだ到達していなければ送信タスクが協調スケジューラ上でブロックする。キューが存在しないため、キュー満杯による差し戻しは発生しない。
4. **IPC Grant**: 所有権変更時に Tier 1 の `PageMappingCallbacks.on_owner_changed` を受け、vMMIO は旧 PTE と TLB エントリを無効化する。ランデブー成立後、Grant に伴う `on_map_page` で受信側の PTE を設定する。受信タスクは `claim(shm-id)` で付与済みの所有ビューを取得する。
5. **IPC 取消し**: [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 で生存送信者に返還する場合だけ、旧アドレスの予約・PTE・アクセス権を復元する。競合時は既存の写像を保ち、復元失敗を通知する。回収する場合は旧写像を無効のままにする。

### 4.7 原因付き vIRQ ディスパッチ
<!-- traceability: {META_ConfigurableSystem} {GLOBAL_InterruptWakeup} -->

vIRQは、物理割り込みの原因源表と有効な登録状態を保持する静的vMMIOページである。ゲストの登録・解除要求は `libfireball` が `fireball:host/virq.register` / `fireball:host/virq.unregister` へ変換する。ゲストは固定スロットへ直接書き込まず、vSoCが要求を検証して次のCOOS協調境界で原子的に反映する。`REG_IRQ_FLAGS` のポーリングはvIRQの配送経路ではない。

#### vIRQ ページ配置と固定スロット

vIRQ は §4.3 の固定ページを使う。原因源表と有効登録表は読み取り専用の参照スナップショットとして公開し、登録・解除の書込みは拒否する。host callによる登録要求は保留値として扱い、現在有効な関数インデックスを実行中のゲストから途中で観測できないようにする。

| オフセット | 領域 | アクセス | 内容 |
| :--- | :--- | :--- | :--- |
| `0x000` – `0x0FF` | 静的原因源表 | R | 16バイトの原因源記述子。`vector_id`、分類ノード、`source_id`、属性を保持する |
| `0x100` | root 登録スロット | R | root ディスパッチャの有効なWASM関数インデックス |
| `0x104` | DEVICE 登録スロット | R | DEVICE 分類ディスパッチャの有効なWASM関数インデックス |
| `0x108` | SYSTEM 登録スロット | R | SYSTEM 分類ディスパッチャの有効なWASM関数インデックス |
| `0x10C` | RUNTIME 登録スロット | R | RUNTIME 分類ディスパッチャの有効なWASM関数インデックス |
| `0x110` | FAULT 登録スロット | R | FAULT 分類ディスパッチャの有効なWASM関数インデックス |
| `0x120` – `0x13F` | デバイス登録スロット | R | `device_index` ごとの有効なデバイスディスパッチャ。最大 `FB_CONF_HAL_MAX_DEVICES` 件 |

登録値 `0xFFFF_FFFF` は未登録を示す固定値である。`virq.register` / `virq.unregister` 以外の登録操作、範囲外ノード、未登録値以外の不正な関数インデックス、または期待シグネチャを満たさない関数はvSoCが拒否する。登録対象はroot、`FB_CONF_VIRQ_CATEGORY_COUNT` 分類、各デバイスの静的ノードに限り、親子関係と原因源表はホスト設定で固定する。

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

原因源表はホスト設定で固定され、代表的な割当は次のとおりである。

| `vector_id` | 分類 | 対象ノード | `source_id` | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| `0x0100 + n` | DEVICE | `device[n]` | `n` | デバイス`n`の複数原因を集約する |
| `0x1000` | SYSTEM | SYSTEM | 固定値 | COOS・システム制御由来の原因 |
| `0x2000` | RUNTIME | RUNTIME | 固定値 | vSoC・実行制御由来の原因 |
| `0x3000` | FAULT | FAULT | 固定値 | vMMIOアクセス違反等のフォールト原因 |

`n`の有効範囲は`0`から`FB_CONF_HAL_MAX_DEVICES - 1`までであり、表にない組合せは未登録として扱う。物理デバイスが複数の原因を持つ場合も、原因ごとにノードを増やさず、1つの `device[n]` ディスパッチャへ集約する。ディスパッチャは `source_id` と `cause_code` を検査し、同一デバイス内の原因をゲスト関数へ振り分ける。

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
<!-- traceability: {VDMA} {OwnershipTransfer} {META_ConfigurableSystem} -->
Stage 3 アクセス（FC=14/15）では、毎回 FlatMap の二分探索を走らせる遅延を排除する。
このため、仮想ページ番号（VPN = `raw >> 12`）に基づくマッピングを `FB_CONF_VMMIO_TLB_ENTRIES` エントリのダイレクトマップキャッシュに保持する。

- **Guest RAM アクセス時の TLB 完全バイパス (`GOTCHA-VMMIO-01`)**: {GOTCHA-VMMIO-01} <!-- definition: {GOTCHA-VMMIO-01} -->
  **設計理由と不変条件**: 最上位ビットが 0 のアドレス空間（`0x0000_0000`〜`0x7FFF_FFFF`）はゲスト RAM 専用領域である。全メモリアクセスの 99% 以上を占める最頻パスにおいて毎回 TLB ルックアップやハッシュ計算を行うと、実行性能が致命的に劣化する。そのため、最上位ビットが 0 のアクセスは TLB を一切参照せず、直接ゲストベースアドレス加算＋サイズ境界検査のみで即時メモリアクセスを完結させる。TLB は FC=14,15 にだけ適用される。
- **Folding XOR ハッシュによる機能コード（FC）の均等分散 ({GOTCHA-VMMIO-02})**: <!-- definition: {GOTCHA-VMMIO-02} -->
  - キー（VPN）: `raw >> 12`（20-bit）
  - HASH / インデックス計算: `temp = vpn ^ (vpn >> 10); temp = temp ^ (temp >> 5); tlb_idx = temp & (FB_CONF_VMMIO_TLB_ENTRIES - 1)`（20→10→5 bit、2回の XOR）
  - **設計理由と不変条件**: 単純なビットマスクでは、同一オフセットを持つ異なる機能コード（FC=14 SHM と FC=15 PASSTHROUGH 等）が同一スロットに衝突する。上位の FC から下位ページまでの全 20 ビットを5-bit幅で折りたたんでXOR合成し、`FB_CONF_VMMIO_TLB_ENTRIES` スロットへ分散する。
- **アクセス権限剥奪（Revoke）時の TLB 即時無効化 (`GOTCHA-VMMIO-03`)**: {GOTCHA-VMMIO-03} <!-- definition: {GOTCHA-VMMIO-03} -->
  - **設計理由と不変条件**: 共有メモリの送信や権限剥奪トランザクションにおいて、所有者 ID を `FB_TASK_ID_FLIGHT` へ変更する際は、該当 VPN に対応する TLB エントリを直ちに無効化する。TLB 無効化を怠ると、古いタスクからデータが読み書き可能となり、所有権移譲プロトコルの安全性（ゼロコピー手渡しと二重所有防止）が破壊されるためである。
- **キャッシュ更新 & 押し出し (Eviction & Refill)**:
  TLBミス時に FlatMap から取得した PTE を `vmmio_tlb_cache[tlb_idx]` に上書き（同一ハッシュに別のアドレスが割り当てられた場合は以前のエントリを自動無効化・上書きする完全O(1)方式）。

- **権限チェック**:
  TLBは探索ルートのスキップのみをキャッシュする。権限の検証（PTEの読み書きパーミッション、Owner IDなど）は、TLBヒット時も含めて毎回インラインで実施され、TLBヒットが安全性の検査をバイパスすることはない。

## 5. インターフェース定義

### 5.1 公開API
外部から利用可能なオブジェクト指向APIを定義する。

#### アクセスディスパッチ (`dispatch-access`)

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | vSoC 実行エンジンからトラップされたメモリアクセスを高速RAMバイパス判定し、Stage 2 は固定ページを直接読み、FC=13 は貸与を直接検査し、FC=14,15 は TLB または FlatMap で PTE を解決して権限を検査する。 |
| シグネチャ | `dispatch-access(addr: mem-address, buffer: list<u8>, is-write: bool) -> operation-result` |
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
- **方策1**: vMMIOデバイス（IPCR等）をFC=12に配置し、完全な VPN の比較で直接解決できるようにする。SYSCTL／VDMAのhost callはこの経路を使用しない。
- **方策2**: アドレス空間を RAM Bypass（最上位ビット=0）と vMMIO領域（最上位ビット=1）に分割し、探索とデコードのホットパス探索コストを削減する。
- **方策3**: ダイレクトマップ型 Software TLB により、FC=14,15 の繰り返しアクセスを完全 O(1) で超高速キャッシュ解決する。

### 6.2 メモリ制約と方策
<!-- traceability: {META_ConfigurableSystem} {META_FlatMapIndexed} -->
- **目標**: マップ管理用のメモリを最小化する。
- **方策**: `fireball::flat_map_view<uint32_t, uint32_t>`（静的ソート済み配列）によるフラットな PTE 管理に集約し、登録されたページ数に応じた最小限のメモリフットプリントを実現する。

### 6.3 安全性制約と方策
<!-- traceability: {META_RestrictedPhysicalAccess} {OwnershipTransfer} -->
- **目標**: ゲストが許可されていない物理アドレスにアクセスできないことを保証する。
- **方策**: Stage 2 では固定の読出し条件を検査する。FC=13 は貸与とスロット境界を検査する。FC=14,15 は TLB ヒット時も解決した PTE の権限を検査する。TLBはページテーブル探索のスキップのみを担い、権限チェックをバイパスしない。FC=14 (SHM) の所有権は IPCルータが唯一の書き込み権限を持ち、Revoke 時に該当マッピングの TLB エントリを即時無効化する。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {GOTCHA-VMMIO-01} {GOTCHA-VMMIO-03} {OwnershipTransfer} -->

- **RAM・幅境界と権限強制（`ram_boundary_enforcement`, `permission_check_enforcement`, `access_width_mapping_boundary_enforcement`）**: リニア RAM とマッピング幅を含めた範囲外、および読み書き権限違反のアクセスは決して通過せずトラップすること。
- **権限剥奪時の TLB 即時無効化（`revoke_tlb_invalidation_safety`）**: 所有権変更や権限剥奪後は旧 TLB エントリを介した残存アクセスを許さず、未登録ページトラップで遮断すること。
- **SHM および DYNAMIC 所有者隔離（`shm_owner_isolation`, `dynamic_guest_owner_isolation`）**: SHM（FC=14）は所有者だけに、HAL 固定スロット（FC=13）は貸与中の借り手だけにアクセスを許すこと。
- **決定的な解決完了（`access_definite_resolution`）**: すべてのアクセスが成功または明確なトラップのどちらかへ有限ステップで確定し、曖昧な保留状態を残さないこと。
- **Lean 4 事前証明対象**: Folding XOR ハッシュ分散、PTE 所有者状態遷移、および線形メモリ/vMMIO 分岐契約は、本番 C23/C++23 コードの実装に先立ち Lean 4 で検証する。

### 7.2 検証モデルと反証可能性
上記 7 性質および Folding XOR ハッシュ分散・PTE 所有者遷移の安全性契約は、本番 C23/C++23 コード実装前に Lean 4 とテスト仕様 [`runtime_vmmio_test_spec.md`](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md) で検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[runtime_vmmio_test_spec.md](docs/qa/tier2_runtime/runtime_vmmio_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動、未実装アーキテクチャ、およびテスト仕様が明示する対象外条件は未検証として扱う。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
