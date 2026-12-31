# メモリマネージャ 抽象契約 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_memory.md`](docs/components/tier1_interface/system_memory.md)
参照実装は [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)。本書は `co_mem` の公開契約を扱う。

パーティション貸与ポリシー、型付きスロット貸与、共有ブロックのRAII所有権契約、および公開APIの最小面を検証する。物理メモリ保護方式とARMv8-Mでの実装はTBDとし、Tier 2の実装仕様が確定した後に受け入れ条件を定める。

## 2. テストケース一覧
<!-- traceability: {OwnershipTransfer} {MemoryIsolation} {IPC_Resource_Isolation} {ResourceLifecycle} -->

### パーティション管理 (system_memory.md (Partition Manager))
<!-- traceability: {GLOBAL_Policy_Memory} {GLOBAL_IndependentHeap} {MemoryIsolation} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-01 | `acquire-task-heap`はタスク固有の固定長パーティションを貸与する（汎用ヒープAPIではない） | スケジューラが選択した実行中タスク | `acquire-task-heap()` | `owner`/`size`引数を取らない。固定長`partition-slice`を返す。`allocate(size, category)`のような任意サイズ確保APIは存在しない | acquire-task-heap, `{CooperativeMultitasking}` |
| TEST-MEM-01b | `acquire-slot<T>`は型付きスロットを貸与する（C++専用API、WIT対応なし） | - | `acquire_slot<T>()` | `pool_ref<T>`（型付きハンドル）を返す | acquire-slot |
| TEST-MEM-02 | 割り当て失敗時のエラー | パーティション/スロット枯渇 | `acquire-task-heap`/`acquire-slot`失敗 | `memory-error`（`out-of-memory`）を返す（生のエラーコードのみを返して終わりにしない） | - |
| TEST-MEM-03 | 総割当量の上限 | - | 複数回`acquire-task-heap`/`acquire-slot`/`allocate-shared` | `total_allocated_bytes <= FB_CONF_MEMORY_POOL_SIZE`を常に満たす | `{GLOBAL_StrictMemoryLimit}` |
| TEST-MEM-04 | 所有者task-idの自動設定 | - | `acquire-task-heap`/`acquire-slot`/`allocate-shared` | 呼び出し元task-idが自動設定される（`block.owner != 0`） | - |
| TEST-MEM-05 | `release-task-heap`/`release-slot`は所有者のみ実行可能 | 他タスクが確保したブロック | 別task-idから`release-task-heap`/`release-slot` | 拒否される（`memory-error`: `invalid-owner`） | 「所有者タスクのみ実行可能」 |
| TEST-MEM-35 | 新規貸与の時間的隔離 | 旧内容だけを変えた2実行で同じ物理領域の再利用を確認する | 通常返却と障害回収、別 ID と ID 再利用を組み合わせる。新しい借り手が初回読取り後に一部を書き、未書込み部分を含めて再読する | 値と成否の列が両実行で一致し、書込み済み部分には新しい値が反映される。対照として同一ブロックの明示的な IPC 移譲では送信内容を保持する | `{MemoryIsolation}`, `{OwnershipTransfer}` |
| TEST-MEM-08 | `claim`は有効なハンドルを要求する | 無効・解放済みハンドル | `claim(handle)` | 拒否される（`memory-error`: `invalid-owner`または`out-of-bounds`） | claim 事前条件 |
| TEST-MEM-09 | HAL固定バッファと共有メモリの分離 | HAL固定スロットをRuntimeへマップ | I/O開始時に`map-buffer`で固定スロットを取得し、完了時に`unmap-buffer`する | HAL固定バッファは共有メモリと別プールであり、`allocate-shared`を呼び出さない。DYNAMICマッピングはRuntime寿命を越えて残らない | runtime_vmmio.md |

### `shared-block`ライフサイクル（契約レベル）
<!-- traceability: {OwnershipTransfer} {ResourceLifecycle} {GOTCHA-IPC-02} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-10 | IPC による同一割当ての移譲 | タスクAが`allocate-shared`済み | A から B へ送信し、Grant 前後に `claim` を試す | Revoke で A の権限が失効する。Grant 前は取得できず、Grant 後は B だけが同じ割当ての所有ビューを一度取得できる | `{OwnershipTransfer}` |
| TEST-MEM-10c | 終了時の返還と回収 | 送信者が応答待ち、配送先確定済み | 受信前後でそれぞれ受信者または送信者を終了する | 受信者終了なら送信者の再実行前に所有権が戻る。送信者終了なら領域を回収し、同じ ID の新タスクに引き継がせない。写像は TEST-MEM-33 で確認する | {GOTCHA-IPC-02} |
| TEST-MEM-10d | 所有権変更通知フック | `PageMappingCallbacks`を登録済み | 移譲開始、受信、取消しに伴う返還の各段階で通知列を観測 | 所有権変更ごとに`on_owner_changed`が旧・新所有者を通知し、再利用可能な所有ビューの作成時だけ`on_map_page`が発火する。コールバックはtask-idを引数で自己申告させない | [`system_memory.md`](docs/components/tier1_interface/system_memory.md)「共有ページマッピング・所有権変更通知フック」 |
| TEST-MEM-11 | `shared-block`のRAII自動解放 | Bがdropする | drop実行 | 貸与が終了し、残存参照がなくなると再利用できる（明示的`release`呼び出し不要） | `{OwnershipTransfer}` |
| TEST-MEM-12 | `shm-id`のkv_pairエンコーディング | IPC送信 | メッセージ構築 | 型スコープ上位3bit=`0b010`（リソース/`ScopeKind.RESOURCE`）、下位5bit=`0b00001`（u32）、結合値`0x41`のkv_pairとして格納される。`ipc_router.md`の型語彙表にない独自の`dtype=handle`やサイドバンド印は使わない | ipc_router.md |
| TEST-MEM-13 | `query()`/`check_ownership()`が削除されている | - | APIサーフェスを確認 | これらのAPIは存在しない（`shared_block.get_size()`/`get_owner()`で代替） | ADR-MEM-03 |

### ランタイム用バンプアロケータ・JITキャッシュアロケータ（契約レベル）
<!-- traceability: {JIT_MultiBuffer_Cache} {OneRuntimeOneGuest} {Runtime_BumpAllocator} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-26 | `acquire-runtime-arena`は1ランタイム1アリーナを貸与する | 任意のランタイムID | 同一`runtime-id`で2回`acquire-runtime-arena` | 1回目は`runtime-arena`ハンドルを返す。2回目は`OneRuntimeOneGuest`により拒否されるか同一ハンドルを返す（実装は`runtime_loader.md`を正本とする） | `OneRuntimeOneGuest` |
| TEST-MEM-27 | `bump-alloc`は単調増加・非重複のアドレスを返す | アリーナ取得済み | 複数回`bump-alloc`を発行 | アドレスは単調増加し重複しない。アリーナ枯渇時は`memory-error`（`out-of-memory`）を返す | `{Runtime_BumpAllocator}` |
| TEST-MEM-28 | `reset-runtime-arena`はO(1)でバンプポインタを先頭へ巻き戻す | N個確保済み | `reset-runtime-arena`後に再度`bump-alloc` | リセット後最初の`bump-alloc`はアリーナ基点アドレスを返す | `{Runtime_BumpAllocator}` |
| TEST-MEM-29 | 旧貸与からの操作の拒否 | 返却直後および同一スロットの再貸与後 | 旧ハンドルで確保、リセット、返却を試みる | 確保は `invalid-owner`、現在の貸与と確保位置は不変 | `{Runtime_BumpAllocator}` |
| TEST-MEM-30 | `acquire-jit-cache`は起動時1回のみ許可される | - | 2回目の`acquire-jit-cache` | 2回目は拒否される（単一リージョン保証、`{GLOBAL_StrictMemoryLimit}`） | `{JIT_MultiBuffer_Cache}`, `{GLOBAL_StrictMemoryLimit}` |
| TEST-MEM-31 | WIT handleとC++ RAII所有権の境界 | WIT `shm-handle`をC++バインディングへ渡す | handle recordを複製しつつ所有権操作を実行 | recordの複製は所有権を複製しない。C++ `shared_block`はmove-onlyで、返却または Revoke 後の元のラッパーは無効。受信側は Grant 後の claim でのみ所有ラッパーを取得できる | [`system_memory.md`](docs/components/tier1_interface/system_memory.md)（共有メモリ用ヒープ、`shared-memory-heap`） |
| TEST-MEM-32 | 参照JIT領域の連続性と固定区画 | `acquire-jit-cache`成功 | 参照領域の容量と区画境界を検査 | 論理参照構成は8,192バイトを共通コード2KB + Active/Warm/Oldest各2KBに分ける。共通領域をバンク管理へ渡さない。この容量・ページ単位をARMv8-Mの物理要件とはしない | `system_config.md`, `runtime_memory.md` |

### 固定パーティションの返却後再利用

[system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-09 と同じ 2 スロットで、先行スロットの返却と再貸与を4回繰り返す。後続スロットを先に取得する場合も、貸与基点と実サイズは同じとする。別のスロットに空きがあっても、指定済みスロットの二重貸与は拒否する。
他タスクの領域、owner、実体identityおよび全バイトを保存する。
対象領域はゼロ初期化し、総貸与量を増やさない。
製品既定のVMスロット数は変更しない。

[system_config_test_spec.md](docs/qa/tier1_core/system_config_test_spec.md) の TEST-CFG-09 で後続枠の全バイトとアリーナ使用位置を検査する。

### 形式検証の確認項目
<!-- traceability: {OwnershipTransfer} {MemoryIsolation} {IPC_Resource_Isolation} {ResourceLifecycle} {UnifiedAccessModel} -->

FORMAL-MEM-01、02 は [Memory.lean](experiments/lean4/Fireball/Tier1/Interface/Memory.lean)、03、09、10 は [LoanReuse.lean](experiments/lean4/Fireball/Foundation/LoanReuse.lean)、04〜08、10 は [LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) で検証する。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-MEM-01 | SHM 所有権移譲の単一所有と拒否時保全 | `transferShm_exclusive`, `transferShm_denied_preserves` | `sorry` なしで証明成立 |
| FORMAL-MEM-02 | 未完了要求に属する割当ての取消し | `cancelLoan_effect` | 生存送信者への返還、終了時の回収、別割当ての不変。割当ての同一性と送信者の生存判定は前提とし、実際の終了順序と写像は TEST-MEM-10c、33 で照合する |
| FORMAL-MEM-03 | 同じ番号での再貸与 | `indistinguishable`、`close_all`、`old_view_closed`、`new_view_authorized` | 同じ入力値の新旧を区別できないこと、対象スロットの旧ビューだけを外し以後の再発行でも失効を保つこと、新しいビューに現行の許可判定を適用することを確認する。全経路の網羅は実装側の責務 |
| FORMAL-MEM-04 | 物理プールの直和分割 | `covers`、`inside_pool`、`disjoint`、`stable_suffix`、`invariant` | 任意の有限操作列で空き・貸与中・回収待ちの合計が容量に一致し、区間は重複せず、編集した区間より後ろの基点と使用中スロットの一意性を保つ |
| FORMAL-MEM-05 | 返却後のアクセスと再貸与 | `checked`、`returned`、`no_reuse`、`slot_reserved`、`retiring_next` | 返却後の新規アクセスを拒否し、参照が残る間は別番号による物理領域の貸与も別領域への同じ番号の発行も拒否する |
| FORMAL-MEM-06 | 空き容量の変化 | `Offset.classified_fits`、`Offset.admitted`、`Offset.miss_unchanged`、`Offset.charge_return`、`Offset.merge_free`、`Offset.boundary_miss`、`return_pending`、`last_recovers` | サイズ区分の条件を満たす候補は要求を収容できる。成功時だけ要求分を空きから引き、拒否時は配置を保つ。隣接する空きの合体で空き総量は変わらない。47 B の空きに同じ長さの要求が入らない例も確認する。参照がなければ即時に、残れば最後の参照の終了時に同じ容量が戻る。候補選択と参照追跡の完全性は実装側で照合する |
| FORMAL-MEM-07 | SHM の割当て単位 | `allocated_pages`、`shm_access_inside`、`live_whole`、`transfer_whole`、`release_whole` | 実サイズから有効なページを導き、部分参照の実バイトが割当て内に収まることを示す。貸与中の区間が分割されず、移譲で全ページの参照 ID と位置が維持され、返却で全ページが参照対象から外れることを示す。移譲の認可は前提とし、具体的な PTE は TEST-MEM-39 で照合する |
| FORMAL-MEM-08 | 同期構成の即時回収 | `Sync.history_invariant`、`Sync.no_pending`、`Sync.immediate_return`、`Sync.yield_preserves`、`Sync.interval_budget` | 操作終了時に一時参照を残さない遷移列では回収待ち容量は常に 0 となり、返却時にその割当ての全域が空く。yield は貸与を保持する。切替と再入のない区間への適用条件は [runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md) の TEST-MEM-40、41 で照合する |
| FORMAL-MEM-09 | 所有ビューの取得と失効 | `claim_requires_grant`、`claim_once`、`stale_view_denied`、`stale_release_preserves`、`stale_transfer_preserves`、`round_trip_invalidates_origin` | Grant 後に許可された主体だけが一度取得できる。発行参照が異なると旧ビューによる参照・返却・移譲を拒否し状態を保つ。同じ主体と番号へ戻る往復で新ビューから返却できる |
| FORMAL-MEM-10 | SHM タスク操作の実行主体 | `allocate_authenticated`、`allocate_refusal`、`claim_authenticated`、`claim_without_task`、`consume_authenticated`、`consume_without_task` | 初期所有者は確保時の現在タスクに一致する。取得・返却・移譲の成功には現在タスクと権限保持者の一致が必要である。主体不明時は確保・取得・返却・移譲を拒否し、領域と所有状態を保つ |

192 B の例では先頭の A に 64 B、次の B に 128 B を貸与する。A の返却後に参照が 2 本、1 本と残る間は C への 64 B の貸与を拒否し、最後の 1 本が外れた後に先頭へ貸与する。B は全期間を通じて半開区間 `[64, 192)` を保持する。一般構成の証明と同期構成の実行試験の対応は [runtime_memory_test_spec.md](docs/qa/tier2_runtime/runtime_memory_test_spec.md) の TEST-MEM-36 に示す。

### 移譲中の所有者検査
<!-- traceability: {GOTCHA-MEM-01} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-MEM-01 | 内部値の流用拒否 | 送信側の権限剥奪後、移譲先の確定前 | 内部の非所有値で取得・解放・再移譲を試み、正当な受信者へ移譲する | 不正操作はすべて拒否され、受信者だけが取得できる | 所有権遷移（[`system_memory.md`](docs/components/tier1_interface/system_memory.md)） |

## 3. テスト検証実績と網羅状況

TEST-MEM の証拠を実行層ごとに区別する。

- 08、10 は 選択受信試験（[`ipc_select.test.ts`](experiments/tssim/tests/ipc_select.test.ts)） で無効・解放済みハンドル、移譲中、受信後、返信後を確認。TS では Revoke と Grant が所有者を変更し、claim は所有者を照合する。
- 10c は IPC 取引試験（[`ipc_transaction.test.ts`](experiments/tssim/tests/ipc_transaction.test.ts)） で受信者終了時の返還、送信者終了時の回収と ID 再利用を照合。10d は 通知列の試験（[`scheduler_memory.test.ts`](experiments/tssim/tests/scheduler_memory.test.ts)） で台帳更新後の旧・新所有者、基点、サイズ、失敗時の無通知、回復と解放を確認した。
- TEST-MEM-26..TEST-MEM-30 は [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) で再取得時のハンドル、別ランタイムとの分離、枯渇、リセット、返却、JIT 領域の二重取得拒否を確認した。リセットの計算量は実行結果からは判定しない。
- 01〜05、08、13 は [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) で VM 結合、貸与の成否、TCB 回収、総量の境界と未知・返却済みハンドルの拒否を検査する。01b は [Layout.lean](experiments/lean4/Fireball/Tier2/Loader/Layout.lean) の `TypedSlot.exclusive` で型付きスロットの重複貸与と非所有者による返却を拒否する。
- 09 は [config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) の 6 ページ同時使用試験で HAL 貸与中にも SHM 全枠を確保できることを確認する。貸与終了は [scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) の TEST-VMMIO-29 で扱う。
- 11 は [LoanReuse.lean](experiments/lean4/Fireball/Foundation/LoanReuse.lean) の `drop_once` と `stale_release_preserves` で有効な所有ビューの破棄を 1 回だけ反映する。[LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) の `immediate_recovery` と `return_pending` が返却後の再利用条件を扱う。
- 12 は [ipc_wire.test.ts](experiments/tssim/tests/ipc_wire.test.ts) のバイト列と [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) で受信したリソースの型スコープを照合する。

## 4. 未検証・スコープ外

- TEST-MEM-01b・TEST-MEM-05 の C++ テンプレート、TEST-MEM-11・TEST-MEM-31 のデストラクタの自動呼出しと move-only 制約、TEST-MEM-32 のネイティブ領域配置は未検証である。
- 共有メモリのソフトウェア所有権・vMMIO通知（TEST-MEM-14..TEST-MEM-16）は [`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md) を参照する。ARMv8-Mの物理メモリ保護と実機受け入れ条件はTBDである。
- vMMIO PTE / TLB の具体的な物理挙動（マッピング登録・アンマップ・再マッピング）は本書のスコープ外であり、`runtime_memory_test_spec.md` を正本とする（本契約はvMMIO等の内部シンボル・アドレス体系を一切参照しないため）。

ソフトウェア所有権とvMMIO通知の`TEST-MEM-14..TEST-MEM-16`は、[`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md)の責務とする。
