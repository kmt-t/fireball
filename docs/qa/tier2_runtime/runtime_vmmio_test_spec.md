# vMMIO テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)
参照実装は [vmmio.ts](experiments/tssim/src/tier2_runtime/vmmio.ts)。

Bit31によるRAM/vMMIO高速分岐、`FB_CONF_VMMIO_MAX_PTES`件のFlatMap PTE + `FB_CONF_VMMIO_TLB_ENTRIES`エントリDirect-Mapped TLB、Stage1/2/3の3段階セキュリティゲート、SHM所有権チェック、TLB無効化を検証する。システムコールとvDMAのhost-call transportは本書の対象外とし、`runtime_syscall_test_spec.md`で検証する。

## 2. テストケース一覧
<!-- traceability: {DynamicMmap} {vMMIO_Isolation} {VmmioShmDelegation} {vMMIO_TLB} {UnifiedAccessModel} -->

### 2.1 直交表マトリクス（Pairwise / Combinatorial Matrix）

メモリアクセスディスパッチにおける主要因子（アドレス領域 × アクセス種別 × TLB状態 × 権限状態）の組み合わせ網羅性を定義する。

| ケース番号 | アドレス領域 (FC) | アクセス種別 | TLB状態 | 権限状態 | 期待される結果・判定パス | 網羅ID |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **C-01** | Guest RAM (Bit 31==0) | Read | N/A (Bypass) | 境界内 (`addr < size`) | テーブル非参照で直接アクセス成功 (`OK_GUEST_RAM`) | TEST-VMMIO-01 |
| **C-02** | Guest RAM (Bit 31==0) | Write | N/A (Bypass) | 境界外 (`addr >= size`) | 即時トラップ (`TRAP_MEMORY_OUT_OF_BOUNDS`) | TEST-VMMIO-02 |
| **C-03** | Static Device (FC=12) | Read / Write | N/A | 読出し専用 | VPN・幅・整列を直接検査し読出しまたはトラップ | TEST-VMMIO-10 |
| **C-04** | SHM (FC=14) | Read | Hit | 有効マッピング | 権限検査後に読出し関数を呼ぶ | TEST-VMMIO-11 |
| **C-05** | Undefined FC (FC=11) | Any | N/A | 未定義領域 | 即時トラップ (`TRAP_UNDEFINED_FC`) | TEST-VMMIO-12 |
| **C-06** | SHM (FC=14) | Read | Cold Miss | 有効マッピング | FlatMap二分探索 → TLBリフィル → 物理アクセス (`OK_PHYSICAL`) | TEST-VMMIO-20 |
| **C-07** | SHM (FC=14) | Write | Hit | 書き込み禁止 (`write=False`) | TLBヒット時も権限チェック執行 → トラップ (`TRAP_ACCESS_VIOLATION`) | TEST-VMMIO-17 |
| **C-08** | SHM (FC=14) | Read / Write | Evicted (衝突追い出し) | 有効マッピング | 衝突によるTLB追い出し確認 → 再ミス → FlatMap再探索成功 | TEST-VMMIO-18 |
| **C-09** | SHM (FC=14) | Any | Flushed (Revoke後) | アンマップ済み | TLBフラッシュ → FlatMap不在 → トラップ (`TRAP_UNREGISTERED_PAGE`) | TEST-VMMIO-22, TEST-VMMIO-23 |
| **C-10** | Passthrough (FC=15) | Read / Write | Cold Miss / Hit | 有効マッピング | 許可幅で 1 回だけ操作 | TEST-VMMIO-25 |

---

### 2.2 テストケース詳細一覧

### アドレス分解・高速バイパス
<!-- traceability: {FastAddressCheck} {MemoryBoundaryCheck} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-01 | Bit31==0はRAMバイパス | RAM 窓とアクセス幅を設定 | Bit31 が 0 でアクセス全体が窓内 | vMMIOテーブルに一切触れず`OK_GUEST_RAM`（TLB miss/hitカウンタが変化しない） | FastAddressCheck, `vmmio.test.ts` |
| TEST-VMMIO-02 | ゲストRAM境界チェック（比較、マスクなし） | `guest_ram_size`設定済み | 幅 1 で末尾と直後を検査し、幅 2 で末尾からの越境も拒否する | 幅 1 の size-1 は OK。size 以降または幅全体が収まらない場合は `OUT_OF_BOUNDS`（2の冪制約なし） | FastAddressCheck, `vmmio.test.ts` |
| TEST-VMMIO-03 | 境界外アドレスの黙示的ラップアラウンド禁止 | 境界外アドレス | アクセス | 必ずトラップし、折り畳んで継続しない | MemoryBoundaryCheck, `vmmio.test.ts` |

### FlatMap PTE + TLB ({META_FlatMapIndexed})
<!-- traceability: {META_FlatMapIndexed} {vMMIO_TLB} {vMMIO_Isolation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-10 | FC=12 の直接選択 | 別々のランタイムを用意 | IPCR と vIRQ の読出し、書込み、未割当て VPN、境界と幅を検査 | 各ランタイムの有効値を読み、未使用語はゼロ。禁止操作を拒否。PTE と TLB は不変 | `config_observability_virq.test.ts`、`vmmio.test.ts` |
| TEST-VMMIO-11 | TLBヒット（2回目以降のアクセス） | 同一 SHM ページへ2回アクセス | 2回目のアクセス | `tlb_hits`が増加し、`tlb_misses`は増えない。許可時だけ毎回操作関数を呼ぶ | {META_RestrictedPhysicalAccess}, `containers_vmmio_loader.test.ts` |
| TEST-VMMIO-12 | 未定義FCのトラップ分類 | FC=11（予約済み） | アクセス | `TRAP_UNDEFINED_FC`を返す | `vmmio.test.ts` |
| TEST-VMMIO-13 | 未登録ページのトラップ分類 | FC=13 の未貸与スロット | アクセス | `TRAP_UNREGISTERED_PAGE`を返す | `vmmio.test.ts` |
| TEST-VMMIO-14 | シフト量の静的選択 | SHM 0〜32 ページ、HAL 1〜255 枠、Passthrough の有無と基点を変えた 9 構成 | 展開した XOR 式と評価項目の辞書順で全 171 組を比較する | 各構成の選択が一致し、参照構成では (3, 14) とマスク 7 を得る | [vmmio.test.ts](experiments/tssim/tests/vmmio.test.ts) |
| TEST-VMMIO-15 | 混在アクセスパターンでの高いTLBヒット率 | 静的デバイス宛先とSHM宛先を交互にアクセス | 10回繰り返す | 静的ページは TLB を使わず、SHM は初回ミス、続く 9 回はヒット | `vmmio.test.ts` |
| TEST-VMMIO-16 | FlatMap登録件数と検索 | 32件のSHMページを登録 | 全件アクセス | 全件が正しく解決される。ホットな作業集合(8件)への繰り返しアクセスは100%ヒット | `vmmio.test.ts` |
| TEST-VMMIO-17 | TLBヒット時も権限チェックは必ず実施 | TLBにキャッシュ済みのPTE | 読み出し専用ページへ書き込みアクセス | TLBヒットであってもインライン権限チェックで`TRAP_ACCESS_VIOLATION`となる | {META_RestrictedPhysicalAccess}。[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `VmmioSpace 2-stage folding XOR TLB` でヒット数の増加、ミス数の不変、変換層の `access_violation` を確認する。上位層のトラップ符号はこの試験の観測外 |
| TEST-VMMIO-18 | Direct-Mapped TLB スロット衝突と置換（Eviction） | PTE 上限 2、TLB 2 枠で SHM ページ 0 と同じ枠を選ぶ別ページ | Aアクセス（充填）→ Bアクセス（置換）→ 再度Aアクセス | 3 回ともミスし、正しい値に置換される。B 解除後も A はヒットし、A 解除後は空タグになる | `vmmio.test.ts` |
| TEST-VMMIO-19 | SYSCTL syscall doorbell の非提供 | SYSCTLページへアクセスする | SYSCTLアドレスをWASM `load/store`またはvMMIO `access`で参照する | SYSCTLページは未登録として `TRAP_UNREGISTERED_PAGE` になり、syscallは実行されない。host call経路は `runtime_syscall_test_spec.md`で検証する | `runtime_vmmio.md`, `runtime_syscall.md` |

### 3段階セキュリティゲート・SHMマッピング保護 ({OwnershipTransfer})
<!-- traceability: {OwnershipTransfer} {OwnerMismatchTrap} {UnregisteredPageTrap} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-20 | マッピング存在時のみアクセス許可 | `mapShared` 済み | 該当アドレスへアクセス | `OK_PHYSICAL` | {OwnershipTransfer}, `vmmio.test.ts` |
| TEST-VMMIO-21 | アンマップ後は即座に拒否 | 同上 | `unmapShared`後にアクセス | `TRAP_UNREGISTERED_PAGE`（ホットパスでのowner比較なしにPTE不在で遮断） | {OwnershipTransfer}, `vmmio.test.ts` |
| TEST-VMMIO-22 | Revoke時のTLB即時無効化 | SHMページがTLBに常駐 | 対象の割当てを解除 | 該当TLBエントリが無効化され、次回アクセスは強制的にFlatMap再walkになる | {OwnershipTransfer}, `vmmio.test.ts` |
| TEST-VMMIO-23 | Revoke後（in-flight中）は誰もアクセス不可 | Revoke直後 | 送信元・他タスク双方でアクセス | 両方とも`TRAP_UNREGISTERED_PAGE`（未マッピング状態） | {OwnershipTransfer}, `vmmio.test.ts` |
| TEST-VMMIO-24 | FC=14 の初期所有者と IPC 移譲 | 両隣に別の割当てがある 2 ページの SHM | 確保直後、送信中、Grant 後、返却後に両タスクで読書きを試す | 確保者が書き込める。移譲中は両者を拒否し、Grant 後は受信側だけが同じ内容にアクセスできる。返却で中央の写像だけが消える | {OwnershipTransfer}、`containers_vmmio_loader.test.ts` |
| TEST-VMMIO-25 | PASSTHROUGH(FC=15)の変換と操作 | 物理 RAM と 32bit 専用レジスタを別々に登録 | TLB ミスとヒットで読書き、幅違い、未整列、バルクを試す | RAM は物理基点と変位の和を使う。レジスタは 7 に 2 を書いて 5、読出しは 5 を返して 0。許可操作は各 1 回。拒否時は 0 回 | {PhysicalPassthrough}, `containers_vmmio_loader.test.ts`。[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `Passthrough displacement` で非ゼロ変位、TLB の miss・hit、実体の前後と操作列を照合 |
| TEST-VMMIO-33 | PASSTHROUGH の貸与と失効 | 専用領域を A に読取り限定で貸与 | 直接アクセスと MMIO host call で A の読取り後、書込み、B による A の ID 申告、主体不明、貸与失効後、同じ ID の再利用後を試す | A の読取りだけ成功。権限拡張・重複貸与・他者返却を拒否。タスク消滅後は同じ ID でも再貸与まで拒否。拒否時はデバイスに触れず、返却時も実体を消去しない | {UnifiedAccessModel}、`tier2_runtime.test.ts`、`containers_vmmio_loader.test.ts` |
| TEST-VMMIO-26 | 連続仮想ページの探索 | 1〜32 ページの各容量 | 断片化した空きから連続予約する。満杯で 1 ページを要求し、各位置を 1 ページずつ解放して再予約する | 最初の連続空きを選ぶ。満杯では候補なしを返し、予約を変更しない。解放した位置を再利用できる | `containers_vmmio_loader.test.ts` |
| TEST-VMMIO-27 | マルチページ連続マッピングとアクセス | 非整列の物理基点から 8292 バイトを 1 回で確保 | 3 ページの PTE、実範囲、末尾余白、解除後の再予約を調べる | 参照 ID は 1 個、ページ番号は 0、1、2。最終ページの実範囲は 100 バイト。解除後は全ページが未登録となり同じ範囲を再予約できる | `vmmio.test.ts` |
| TEST-VMMIO-28 | 実データと余白の境界 | 非整列基点の 6000B SHM と 100B HAL | 物理末尾にまたがる読み書き、余白内、ページ越え、vDMA を試す | 実データだけ更新し、余白をゼロとして読む。隣接領域は不変。重複転送は転送前の値を使い、正の長さで各関数を 1 回、検査失敗時は 0 回呼ぶ。ページ越えは操作全体を拒否 | `containers_vmmio_loader.test.ts` |
| TEST-VMMIO-29 | FC=13 DYNAMICマッピングのゲスト所有者照合 | COOS タスク A と B を登録 | タスク外の貸与で assert を確認後、A で固定スロットを TX 方向に借りる。タスク外・A・B から同じアドレスを検査し、A が 4 バイトを複製後に貸与を終了し、同じ枠を再貸与する | A の実行中だけ `OK_PHYSICAL`。タスク外および B は A の ID を渡しても `OWNER_MISMATCH`。解除後は A の直接読取りも拒否され、手元の複製値は変化しない。初回は TLB ミス、続く同一ページはヒットし、解除時に PTE と TLB が失効する。旧ハンドルでの解除は拒否する | `runtime_vmmio.md` |
| TEST-VMMIO-32 | マップ済みSHMに対する非所有者アクセス | task A所有のFC=14 PTEが登録済みで、Revoke前 | task Bから同じページを読み書きする | `OWNER_MISMATCH`で遮断し、物理メモリを読み書きしない | `{OwnerMismatchTrap}`、[transfer_observations.test.ts](experiments/tssim/tests/transfer_observations.test.ts) の `SHM physical accesses`、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) の `Regression #2` |

### vIRQ原因付き階層ディスパッチ
<!-- traceability: {Asynchronous_Notification} {vMMIO_TrapAndEmulate} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-40 | vIRQページと静的原因源表 | `0xC000_3000`の専用ページを持つランタイムを構築 | 原因源表を読み出す | 固定表が`vector_id`、分類、`source_id`、属性を持ち、動的に追加・削除できない | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)（原因付き vIRQ ディスパッチ） |

### vDMA ({vDMA})

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-30 | vDMA制御ページの非提供 | vDMAレジスタアドレスへアクセスする | `0xC000_2000`をvMMIO `access`する | vDMA制御ページは未登録として `TRAP_UNREGISTERED_PAGE` になる | {vDMA}, runtime_syscall_test_spec.md |
| TEST-VMMIO-31 | vDMA転送の検証範囲 | vDMA専用host callを発行する | `fireball:host/vdma.start`の転送結果と転送先権限を確認する | 専用host callによる転送と共通vMMIO権限ゲートを検証する | {vDMA}, runtime_syscall_test_spec.md |

### 形式検証の確認項目
<!-- traceability: {FastAddressCheck} {vMMIO_Isolation} {MemoryBoundaryCheck} -->

以下は [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean)・[Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) および [Memory.lean](experiments/lean4/Fireball/Wasm/Memory.lean) で証明済みの境界不変条件である。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-VMMIO-01 | Stage 1 ゲスト RAM と vMMIO の非エイリアス | `Tier2.guestRam_never_aliases_vmmio` | `sorry` なしで証明成立 |
| FORMAL-VMMIO-02 | 非ラップ境界不等式と範囲外ストア不変性 | `Wasm.safeInBounds_iff_add_le`, `Wasm.checkedStore_oob_no_mutation`, `Wasm.checkedStore_preserves_length` | `sorry` なしで証明成立 |

[AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `AddressSpace.shared_vmmio`、`imported_alias`、`distinct_backings` はランタイム共通の上位アドレス解決、同一実体の参照、独立した実体の分離を扱う。Stage 3 は同ファイルの `Stage3.roundtrip`、`lookup_eq`、`refill_coherent`、`collision_walk`、`lookup_after_refills`、`revoke_coherent`、`span_bound`、`padding` で検証する。FlatMap の検索実装と物理配置は抽象化している。

A と B が別々の RAM を定義し、C が A のメモリをインポートする構成を [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で検査する。B から A を呼ぶ場合の転送先、拡張後の境界、モジュールをまたぐ TLB ヒット時の権限、SHM と HAL の解除結果を照合する。

### 実装上の注意点に対応する検証
<!-- traceability: {GOTCHA-VMMIO-01} {GOTCHA-VMMIO-02} {GOTCHA-VMMIO-03} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-VMMIO-01 | Bit 31 RAM 高速バイパスのテーブル完全非参照 | `addr < 0x8000_0000` の任意のアドレス | `access(addr)` を実行 | ページテーブル走査（FlatMap walk）および TLB 検索・更新を一切行わず即座に `OK_GUEST_RAM` を返す（`tlb_hits` / `tlb_misses` が不変）。 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) GOTCHA-VMMIO-01 |
| GOTCHA-VMMIO-02 | 構成から選んだ Folding XOR | 参照構成で SHM 4 件、HAL 0、Passthrough を同時に写像 | 充填後に各ページを再読する。HAL 各貸与先の添字も比較する | 6 件ともヒットする。HAL 1 に替えた場合だけ Passthrough と添字が一致する | [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) §4.8、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) |
| GOTCHA-VMMIO-03 | SHM Revoke 後の未マッピング遮断と TLB 即時破棄 | SHM ページ（FC=14）が TLB にキャッシュされた状態 | 対象の割当てを解除 | 対象 TLB スロットを無効化し、FlatMap から削除する。以降のアクセスは `TRAP_UNREGISTERED_PAGE` で拒絶する。 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) GOTCHA-VMMIO-03 |

## 3. テスト検証実績と網羅状況

TEST-VMMIO-32 は [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.other_denied` を有効な SHM に適用する。TS の Stage 3 で対象バッファの DataView 読書きを 8・16・32・64 bit ごとに数える。非所有者は `owner_mismatch` で全操作 0 回、所有者は対象操作だけ 1 回となる。ゲストのトラップも既存の 8・16・64 bit 試験で照合する。

ゲストの読書き結果、トラップ、操作関数の呼出し、PTE と TLB を照合する。実行入口は [vmmio.test.ts](experiments/tssim/tests/vmmio.test.ts)、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts)、[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts)、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)、[hal_direction.test.ts](experiments/tssim/tests/hal_direction.test.ts)、[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) の TEST-VMMIO-29 である。

```sh
cd experiments/tssim
node --test tests/vmmio.test.ts tests/containers_vmmio_loader.test.ts tests/config_observability_virq.test.ts tests/tier2_runtime.test.ts tests/hal_direction.test.ts
```

| ケースID | 直接観測する結果 |
| :--- | :--- |
| `TEST-VMMIO-01` | RAMの成功、全TLBエントリとカウンタの不変 |
| TEST-VMMIO-02, TEST-VMMIO-03 | 非2の冪容量の末尾・超過境界、折り畳まれ得るアドレスの拒否 |
| TEST-VMMIO-10, TEST-VMMIO-11 | 固定ページの値と TLB 不変、SHM の再読出しでのヒット |
| TEST-VMMIO-12, TEST-VMMIO-13 | 未定義FCと未登録PTEの別トラップ |
| TEST-VMMIO-14, TEST-VMMIO-15 | 全候補の順位と参照構成の配置、交互アクセスの正しい解決、9hit・1miss |
| `TEST-VMMIO-16` | 32ページの識別用データ、8ページ作業集合のhit |
| `TEST-VMMIO-17` | warmな読み出し専用PTEへの書込み拒否 |
| `TEST-VMMIO-18` | A→B→A の各タグ、読出し値と 3 回のミス |
| TEST-VMMIO-19, TEST-VMMIO-30 | 廃止doorbellの未登録トラップ |
| TEST-VMMIO-20..TEST-VMMIO-23 | マップ時の読書き、削除後のPTE/TLB不在、旧所有者と他タスク双方の拒否 |
| `TEST-VMMIO-25` | 参照 ID から解決した物理基点とページ内オフセットの加算 |
| `TEST-VMMIO-26` | 満杯時の失敗、先頭・末尾を含む全位置の再予約、全域の再確保 |
| `TEST-VMMIO-28` | 末尾余白のゼロ読出し、書込みの破棄と隣接バイトの保持 |
| TEST-VMMIO-29, TEST-VMMIO-32 | DYNAMIC の貸与照合と SHM の TLB ヒット時の所有者照合 |

TEST-VMMIO-24 は [LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) の `allocate_authenticated`、[LoanReuse.lean](experiments/lean4/Fireball/Foundation/LoanReuse.lean) の `claim_requires_grant`、[LoanIds.lean](experiments/lean4/Fireball/Tier1/Interface/LoanIds.lean) の `shm_roundtrip` と照合する。確保時の権限、IPC による移譲、TS での番号の分解を区別する。TEST-VMMIO-27 は 8292 B の全ページの登録・解除・再予約を検査する。構成上限は [MappingCapacity.lean](experiments/lean4/Fireball/Tier2/Memory/MappingCapacity.lean) と [system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-14 で確認する。

## 4. 未検証・スコープ外

- ARMv8-M実機でのTLB/FlatMapサイクル数と性能目標の適用はTBD。

- TEST-VMMIO-31のvDMA host callは [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) の担当である。
- TEST-VMMIO-40 は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) で標準構成の全 11 行の 4 語を仕様値と照合し、各ベクタに対して発生源 0〜8 の配送候補を検査する。ページ経由の読出しと書込み拒否は TEST-VMMIO-10 で検査する。
- vIRQの原因と階層配送は [`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)（`TEST-VSOC-50`〜`TEST-VSOC-55`）が担当する。
- vIRQ host callとFIFO順序は [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md)（`TEST-SYS-30`〜`TEST-SYS-32`）および [`os_scheduler_test_spec.md`](docs/qa/tier1_core/os_scheduler_test_spec.md)（`TEST-SCHED-12`）が担当する。
- TEST-VMMIO-01のTLB/PTE状態不変は観測済みである。状態変更を伴わない隠れたテーブル読み出しの完全非参照、および各検索の計算量は、この機能検査だけでは証明しない。
