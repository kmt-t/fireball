# vMMIO テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)
参考実装: [`vmmio_concept.py`](docs/components/tier2_runtime/concepts/vmmio_concept.py)

Bit31によるRAM/vMMIO高速分岐、`FB_CONF_VMMIO_MAX_PTES`件のFlatMap PTE + `FB_CONF_VMMIO_TLB_ENTRIES`エントリDirect-Mapped TLB、Stage1/2/3の3段階セキュリティゲート、SHM所有権チェック、TLB無効化を検証する。システムコールとVDMAのhost-call transportは本書の対象外とし、`runtime_syscall_test_spec.md`で検証する。

## 2. テストケース一覧
<!-- traceability: {DynamicMmap} {vMMIO_Isolation} {VmmioShmDelegation} {vMMIO_TLB} {UnifiedAccessModel} -->

### 2.1 直交表マトリクス（Pairwise / Combinatorial Matrix）

メモリアクセスディスパッチにおける主要因子（アドレス領域 × アクセス種別 × TLB状態 × 権限状態）の組み合わせ網羅性を定義する。

| ケース番号 | アドレス領域 (FC) | アクセス種別 | TLB状態 | 権限状態 | 期待される結果・判定パス | 網羅ID |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **C-01** | Guest RAM (Bit 31==0) | Read | N/A (Bypass) | 境界内 (`addr < size`) | テーブル非参照で直接アクセス成功 (`OK_GUEST_RAM`) | TEST-VMMIO-01 |
| **C-02** | Guest RAM (Bit 31==0) | Write | N/A (Bypass) | 境界外 (`addr >= size`) | 即時トラップ (`TRAP_MEMORY_OUT_OF_BOUNDS`) | TEST-VMMIO-02 |
| **C-03** | Static Device (FC=12) | Read / Write | Cold Miss | 有効・登録済み | FlatMap探索 → TLBリフィル → ハンドラ実行 (`OK_STATIC_DEVICE`) | TEST-VMMIO-10 |
| **C-04** | Static Device (FC=12) | Read / Write | Hit | 有効・登録済み | TLB完全 $O(1)$ ヒット → ハンドラ実行 (`OK_STATIC_DEVICE`) | TEST-VMMIO-11 |
| **C-05** | Undefined FC (FC=11) | Any | N/A | 未定義領域 | 即時トラップ (`TRAP_UNDEFINED_FC`) | TEST-VMMIO-12 |
| **C-06** | SHM (FC=14) | Read | Cold Miss | 有効マッピング | FlatMap二分探索 → TLBリフィル → 物理アクセス (`OK_PHYSICAL`) | TEST-VMMIO-20 |
| **C-07** | SHM (FC=14) | Write | Hit | 書き込み禁止 (`write=False`) | TLBヒット時も権限チェック執行 → トラップ (`TRAP_ACCESS_VIOLATION`) | TEST-VMMIO-17 |
| **C-08** | SHM (FC=14) | Read / Write | Evicted (衝突追い出し) | 有効マッピング | 衝突によるTLB追い出し確認 → 再ミス → FlatMap再探索成功 | TEST-VMMIO-18 |
| **C-09** | SHM (FC=14) | Any | Flushed (Revoke後) | アンマップ済み | TLBフラッシュ → FlatMap不在 → トラップ (`TRAP_UNREGISTERED_PAGE`) | TEST-VMMIO-22, TEST-VMMIO-23 |
| **C-10** | Passthrough (FC=15) | Read / Write | Cold Miss / Hit | 有効マッピング | 物理アドレス直結変換 (`OK_PHYSICAL`) | TEST-VMMIO-25 |

---

### 2.2 テストケース詳細一覧

### アドレス分解・高速バイパス
<!-- traceability: {FastAddressCheck} {MemoryBoundaryCheck} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-01 | Bit31==0はRAMバイパス | RAM 窓とアクセス幅を設定 | Bit31 が 0 でアクセス全体が窓内 | vMMIOテーブルに一切触れず`OK_GUEST_RAM`（TLB miss/hitカウンタが変化しない） | FastAddressCheck, `vmmio_concept.py` `test_ram_bypass_never_touches_page_table` |
| TEST-VMMIO-02 | ゲストRAM境界チェック（比較、マスクなし） | `guest_ram_size`設定済み | 幅 1 で末尾と直後を検査し、幅 2 で末尾からの越境も拒否する | 幅 1 の size-1 は OK。size 以降または幅全体が収まらない場合は `OUT_OF_BOUNDS`（2の冪制約なし） | FastAddressCheck, `vmmio_concept.py` `test_linear_ram_bound_check_works_for_non_power_of_two_size` |
| TEST-VMMIO-03 | 境界外アドレスの黙示的ラップアラウンド禁止 | 境界外アドレス | アクセス | 必ずトラップし、折り畳んで継続しない | MemoryBoundaryCheck, `vmmio_concept.py` `test_linear_ram_is_bounds_checked_not_waved_through` |

### FlatMap PTE + TLB ({META_FlatMapIndexed})
<!-- traceability: {META_FlatMapIndexed} {vMMIO_TLB} {vMMIO_Isolation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-10 | 静的デバイス(FC=12)ページへのアクセスとハンドラ呼び出し | IPCR等をmap_static_device済み | 該当アドレスへアクセス | `OK_STATIC_DEVICE`を返し、登録ハンドラが`(device_metadata, offset, is_write)`で呼ばれる | `vmmio_concept.py` `test_static_device_dispatch` |
| TEST-VMMIO-11 | TLBヒット（2回目以降のアクセス） | 同一ページへ2回アクセス | 2回目のアクセス | `tlb_hits`が増加し、`tlb_misses`は増えない | {META_RestrictedPhysicalAccess}, `vmmio_concept.py` `test_tlb_hit_after_first_walk` |
| TEST-VMMIO-12 | 未定義FCのトラップ分類 | FC=11（予約済み） | アクセス | `TRAP_UNDEFINED_FC`を返す | `vmmio_concept.py` `test_undefined_fc_traps` |
| TEST-VMMIO-13 | 未登録ページのトラップ分類 | FC=13 DYNAMICの未登録VPN | アクセス | `TRAP_UNREGISTERED_PAGE`を返す | `vmmio_concept.py` |
| TEST-VMMIO-14 | Folding XOR HashによるFC間の衝突回避 | FC=12/14/15の同一下位ページ番号 | `tlb_index`を比較 | 異なるTLBスロットに分散する | `vmmio_concept.py` `test_tlb_index_separates_function_codes` |
| TEST-VMMIO-15 | 混在アクセスパターンでの高いTLBヒット率 | 静的デバイス宛先とSHM宛先を交互にアクセス | 10回繰り返す | ヒット率90%以上（スラッシングしない） | `vmmio_concept.py` `test_interleaved_device_and_shm_keep_hitting_the_tlb` |
| TEST-VMMIO-16 | FlatMap登録件数と検索 | 32件のSHMページを登録 | 全件アクセス | 全件が正しく解決される。ホットな作業集合(8件)への繰り返しアクセスは100%ヒット | `vmmio_concept.py` `test_flatmap_pte_registration_and_tlb_caching` |
| TEST-VMMIO-17 | TLBヒット時も権限チェックは必ず実施 | TLBにキャッシュ済みのPTE | 読み出し専用ページへ書き込みアクセス | TLBヒットであってもインライン権限チェックで`TRAP_ACCESS_VIOLATION`となる | {META_RestrictedPhysicalAccess}, `vmmio_concept.py` `test_permission_checks_enforced_even_on_tlb_hit` |
| TEST-VMMIO-18 | Direct-Mapped TLB スロット衝突と置換（Eviction） | 同一ハッシュスロットに衝突する2つのVPN | Aアクセス（充填）→ Bアクセス（置換）→ 再度Aアクセス | Aの再アクセス時にミスが発生し、スロットが無条件上書きされる | `vmmio_concept.py` `test_tlb_slot_conflict_eviction` |
| TEST-VMMIO-19 | SYSCTL syscall doorbell の非提供 | SYSCTLページへアクセスする | SYSCTLアドレスをWASM `load/store`またはvMMIO `access`で参照する | SYSCTLページは未登録として `TRAP_UNREGISTERED_PAGE` になり、syscallは実行されない。host call経路は `runtime_syscall_test_spec.md`で検証する | `runtime_vmmio.md`, `runtime_syscall.md` |

### 3段階セキュリティゲート・SHMマッピング保護 ({OwnershipTransfer})
<!-- traceability: {OwnershipTransfer} {OwnerMismatchTrap} {UnregisteredPageTrap} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-20 | マッピング存在時のみアクセス許可 | `map_shm_page(vpn, phys_page)`済み | 該当アドレスへアクセス | `OK_PHYSICAL` | {OwnershipTransfer}, `vmmio_concept.py` `test_shm_unmap_isolation` |
| TEST-VMMIO-21 | アンマップ後は即座に拒否 | 同上 | `unmap_shm_page(vpn)`後にアクセス | `TRAP_UNREGISTERED_PAGE`（ホットパスでのowner比較なしにPTE不在で遮断） | {OwnershipTransfer}, `vmmio_concept.py` `test_shm_unmap_isolation` |
| TEST-VMMIO-22 | Revoke時のTLB即時無効化 | SHMページがTLBに常駐 | `revoke_shm(vpn)` | 該当TLBエントリが無効化され、次回アクセスは強制的にFlatMap再walkになる | {OwnershipTransfer}, `vmmio_concept.py` `test_revoke_invalidates_tlb_and_blocks_unmapped_access` |
| TEST-VMMIO-23 | Revoke後（in-flight中）は誰もアクセス不可 | Revoke直後 | 送信元・他タスク双方でアクセス | 両方とも`TRAP_UNREGISTERED_PAGE`（未マッピング状態） | {OwnershipTransfer}, `vmmio_concept.py` `test_revoke_invalidates_tlb_and_blocks_unmapped_access` |
| TEST-VMMIO-24 | FC=14への書き込みはIPCルータのみ | 通常のゲストアクセス | FC=14へ直接書き込もうとする | 「FC=14エントリへの書き込みはIPCルータのみが行う」制約に反する経路が存在しないことを確認 | {OwnershipTransfer}, `vmmio_concept.py` `test_shm_unmap_isolation` |
| TEST-VMMIO-25 | PASSTHROUGH(FC=15)の物理アドレス変換 | `map_passthrough_page`済み | アクセス | `phys_addr = (pte.phys_page << 12) \| offset`で正しく解決 | {PhysicalPassthrough}, `vmmio_concept.py` `test_passthrough_page_access` |
| TEST-VMMIO-33 | PASSTHROUGH の貸与と失効（未検証） | 許可範囲内の同一ページを A に読取り限定で貸与 | 直接アクセスと MMIO host call で A の読取り後、書込み、B による A の ID 申告、主体不明、貸与失効後、同じ ID の再利用後を試す | 最初の読取りだけ成功。TLB のヒット・ミスとも拒否時はデバイスの読書き回数が増えない | {UnifiedAccessModel} |
| TEST-VMMIO-26 | ビット並列連続ビットマップアロケータ | 32ページの空き仮想空間 | `alloc_consecutive(k)` / `free_consecutive` | $O(1)$で連続$k$ページが確保・解放され、断片化時も正しく探索される | `vmmio_concept.py` `test_shm_virtual_address_allocator_consecutive` |
| TEST-VMMIO-27 | マルチページ連続マッピングとアクセス | 連続3ページをアロケート・マップ | 3ページすべてのアドレスへアクセス | 全ページが正しい物理アドレスに変換され、一括アンマップ後は全て未登録トラップとなる | `vmmio_concept.py` `test_vmmio_alloc_and_map_multipage` |
| TEST-VMMIO-28 | アクセス幅がRAM/PTEマッピング境界を越えない | ゲストRAM末尾または実容量を持つSHM/DYNAMIC PTE | 範囲が収まる幅と1バイト越える幅でアクセスする。DYNAMICでは実guestの1/2/4/8byte load/storeも使う | 収まる範囲だけ許可し、範囲外は物理アクセス前に`OUT_OF_BOUNDS`で拒否する。拒否時の実バッファとguest RAMを保存する | `vmmio_concept.py` `test_access_width_stays_inside_ram_and_shm_mappings` |
| TEST-VMMIO-29 | FC=13 DYNAMICマッピングのゲスト所有者照合 | ゲストA所有でFC=13 PTEが登録済み | ゲストAとBから同一アドレスを検査し、A が 4 バイトを複製後に写像を解除して HAL が元の値を更新する | Aのみ`OK_PHYSICAL`、Bは`OWNER_MISMATCH`。解除後は A の直接読取りも拒否され、手元の複製値は変化しない | `runtime_vmmio.md` |
| TEST-VMMIO-32 | マップ済みSHMに対する非所有者アクセス | task A所有のFC=14 PTEが登録済みで、Revoke前 | task Bから同じページを読み書きする | `OWNER_MISMATCH`で遮断し、物理メモリを読み書きしない | `{OwnerMismatchTrap}` |

### vIRQ原因付き階層ディスパッチ
<!-- traceability: {Asynchronous_Notification} {vMMIO_TrapAndEmulate} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-40 | vIRQページと静的原因源表 | `0xC000_3000`の専用ページを有効化 | 原因源表を読み出す | 固定表が`vector_id`、分類、`source_id`、属性を持ち、動的に追加・削除できない | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)（原因付き vIRQ ディスパッチ） |

### VDMA ({VDMA})

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-VMMIO-30 | VDMA制御ページの非提供 | VDMAレジスタアドレスへアクセスする | `0xC000_2000`をvMMIO `access`する | VDMA制御ページは未登録として `TRAP_UNREGISTERED_PAGE` になる | {VDMA}, runtime_syscall_test_spec.md |
| TEST-VMMIO-31 | VDMA転送の検証範囲 | vDMA専用host callを発行する | `fireball:host/vdma.start`の転送結果と転送先権限を確認する | 専用host callによる転送と共通vMMIO権限ゲートを検証する | {VDMA}, runtime_syscall_test_spec.md |

### 形式検証の確認項目
<!-- traceability: {FastAddressCheck} {vMMIO_Isolation} {MemoryBoundaryCheck} -->

以下は [`Tier2.lean`](experiments/lean4/Fireball/Tier2.lean) および [`Wasm.lean`](experiments/lean4/Fireball/Wasm.lean) で証明済みの境界不変条件である。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-VMMIO-01 | Stage 1 ゲスト RAM と vMMIO の非エイリアス | `Tier2.guestRam_never_aliases_vmmio` | `sorry` なしで証明成立 |
| FORMAL-VMMIO-02 | 非ラップ境界不等式と範囲外ストア不変性 | `Wasm.safeInBounds_iff_add_le`, `Wasm.checkedStore_oob_no_mutation`, `Wasm.checkedStore_preserves_length` | `sorry` なしで証明成立 |

[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `AddressSpace.shared_vmmio`、`imported_alias`、`distinct_backings` はランタイム共通の上位アドレス解決、同一実体の参照、独立した実体の分離を扱う。写像と権限検査の実装は抽象化している。

A と B が別々の RAM を定義し、C が A のメモリをインポートする構成を [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) と [vmmio_concept.py](docs/components/tier2_runtime/concepts/vmmio_concept.py) で検査する。B から A を呼ぶ場合の転送先、拡張後の境界、モジュールをまたぐ TLB ヒット時の権限、SHM と HAL の解除結果を照合する。

### 実装上の注意点に対応する検証
<!-- traceability: {GOTCHA-VMMIO-01} {GOTCHA-VMMIO-02} {GOTCHA-VMMIO-03} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-VMMIO-01 | Bit 31 RAM 高速バイパスのテーブル完全非参照 | `addr < 0x8000_0000` の任意のアドレス | `access(addr)` を実行 | ページテーブル走査（FlatMap walk）および TLB 検索・更新を一切行わず即座に `OK_GUEST_RAM` を返す（`tlb_hits` / `tlb_misses` が不変）。 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) GOTCHA-VMMIO-01 |
| GOTCHA-VMMIO-02 | Direct-Mapped TLB の 5-bit Folding XOR Hash | 同一下位ページ番号を持つ異なる FC（FC=12 静的デバイス, FC=14 SHM, FC=15 パススルー） | 各ページの `tlb_index` を算出 | `vpn` を 20→10→5 bit と2回の XORで折りたたみ（`temp = vpn ^ (vpn >> 10); temp = temp ^ (temp >> 5); temp & 0x1F`）ことで、異なるFCの同一下位ページを分散する。 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) GOTCHA-VMMIO-02 |
| GOTCHA-VMMIO-03 | SHM Revoke 後の未マッピング遮断と TLB 即時破棄 | SHM ページ（FC=14）が TLB にキャッシュされた状態 | `revoke_shm(vpn)` を実行 | 対象 TLB スロットを無効化し、FlatMap から削除する。以降のアクセスは `TRAP_UNREGISTERED_PAGE` で拒絶する。 | [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) GOTCHA-VMMIO-03 |

## 3. テスト検証実績と網羅状況

本スイートはゲートの戻り値、返却物理アドレス、ハンドラへの引数、PTE、TLBを検査する。
実際の物理メモリ読み書きはこのコントローラの責務に含まれず、拒否時には使用可能な物理アドレスが返らないことを確認する。

| ケースID | 直接観測する結果 |
| :--- | :--- |
| `TEST-VMMIO-01` | RAMの成功、全TLBエントリとカウンタの不変 |
| TEST-VMMIO-02, TEST-VMMIO-03 | 非2の冪容量の末尾・超過境界、折り畳まれ得るアドレスの拒否 |
| TEST-VMMIO-10, TEST-VMMIO-11 | cold・hit双方のハンドラ引数と結果 |
| TEST-VMMIO-12, TEST-VMMIO-13 | 未定義FCと未登録PTEの別トラップ |
| TEST-VMMIO-14, TEST-VMMIO-15 | FC間のスロット分離、交互アクセスの正しい解決、18hit・2miss |
| `TEST-VMMIO-16` | 32ページすべての物理アドレス、8ページ作業集合のhit |
| `TEST-VMMIO-17` | warmな読み出し専用PTEへの書込み拒否 |
| `TEST-VMMIO-18` | A→B→A衝突時の各物理アドレスと再walk |
| TEST-VMMIO-19, TEST-VMMIO-30 | 廃止doorbellの未登録トラップ |
| TEST-VMMIO-20..TEST-VMMIO-23 | マップ時の物理アドレス、削除後のPTE/TLB不在、旧所有者と他タスク双方の拒否 |
| `TEST-VMMIO-25` | 物理ページ番号とページ内オフセットの保存 |
| `TEST-VMMIO-28` | RAM、SHM実サイズ、ページ境界の幅検査。実NativeInterpreterのDYNAMIC load/storeでは末尾ちょうどの値と1byte超過の具体trapを検査する |
| TEST-VMMIO-29, TEST-VMMIO-32 | warmなDYNAMIC/SHMの非所有者読書き拒否、PTEと所有者の保存 |

25件成功、0件失敗、0件skipである。
収集件数にはパラメータ化した容量、FC、アドレス、Revokeの水準を含む。
隔離環境で境界外RAMアドレスを容量マスクで折り畳む変異を作り、TEST-VMMIO-03の4水準が失敗することも確認した。

## 4. 未検証・スコープ外

- ARMv8-M実機でのTLB/FlatMapサイクル数と性能目標の適用はTBD。
- `register-hook` の完全な公開API契約。

- TEST-VMMIO-24のFC=14管理経路限定、TEST-VMMIO-26..TEST-VMMIO-27の連続仮想領域アロケータは未検証であり、参考実装の該当ケースと実装側の管理経路を別途照合する。
- TEST-VMMIO-31のVDMA host callは [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) の担当である。
- TEST-VMMIO-40のvIRQ静的ソース表ページは未検証である。
- vIRQの原因と階層配送は [`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)（`TEST-VSOC-50`〜`TEST-VSOC-55`）が担当する。
- vIRQ host callとFIFO順序は [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md)（`TEST-SYS-30`〜`TEST-SYS-32`）および [`os_scheduler_test_spec.md`](docs/qa/tier1_core/os_scheduler_test_spec.md)（`TEST-SCHED-12`）が担当する。
- TEST-VMMIO-01のTLB/PTE状態不変は観測済みである。状態変更を伴わない隠れたテーブル読み出しの完全非参照、および各検索の計算量は、この機能検査だけでは証明しない。
