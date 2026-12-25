# メモリマネージャ 抽象契約 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`system_memory.md`](docs/components/tier1_interface/system_memory.md)
参考実装: [`runtime_memory_concept.py`](docs/components/tier2_runtime/concepts/runtime_memory_concept.py)（実装は Tier 2 側にあるが、本書は契約（`co_mem`）レベルの振る舞いのみを検証する）

パーティション貸与ポリシー、型付きスロット貸与、共有ブロックのRAII所有権契約、および公開APIの最小面を検証する。物理メモリ保護方式とARMv8-Mでの実装はTBDとし、Tier 2の実装仕様が確定した後に受け入れ条件を定める。

## 2. テストケース一覧
<!-- traceability: {OwnershipTransfer} {MemoryIsolation} {IPC_Resource_Isolation} -->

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
| TEST-MEM-08 | `claim`は有効なハンドルを要求する | 無効・解放済みハンドル | `claim(handle)` | 拒否される（`memory-error`: `invalid-owner`または`out-of-bounds`） | claim 事前条件 |
| TEST-MEM-09 | HAL固定バッファと共有メモリの分離 | HAL固定スロットをRuntimeへマップ | I/O開始時に`map-buffer`で固定スロットを取得し、完了時に`unmap-buffer`する | HAL固定バッファは共有メモリと別プールであり、`allocate-shared`を呼び出さない。DYNAMICマッピングはRuntime寿命を越えて残らない | runtime_vmmio.md |

### `shared-block`ライフサイクル（契約レベル）
<!-- traceability: {OwnershipTransfer} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-10 | `allocate-shared`→`release`→`claim`の所有権移動 | タスクAが`allocate-shared`済み | ライフサイクル手順を実行 | `release`後はA側で無効化され、`claim`後はB側が所有権を得る（二重所有なし） | `{OwnershipTransfer}` |
| TEST-MEM-10c | `rollback_transfer()`による所有権の復元 | `release()`済みで送信中断 | `rollback_transfer(handle)`を送信タスクの実行コンテキストから実行 | 所有権が送信元タスクへ復元される（ダングリングのまま放置されない）。物理的なページ再マッピング挙動の検証は [`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md) TEST-MEM-33(物理)を正本とする | ipc_router.md |
| TEST-MEM-10d | 所有権変更通知フック | `PageMappingCallbacks`を登録済み | `release()`、`claim()`、`rollback_transfer()`を順に実行 | 所有権変更ごとに`on_owner_changed`が旧・新所有者を通知し、再利用可能な所有ビューの作成時だけ`on_map_page`が発火する。コールバックはtask-idを引数で自己申告させない | [`system_memory.md`](docs/components/tier1_interface/system_memory.md)「共有ページマッピング・所有権変更通知フック」 |
| TEST-MEM-11 | `shared-block`のRAII自動解放 | Bがdropする | drop実行 | メモリが自動解放される（明示的`release`呼び出し不要） | `{OwnershipTransfer}` |
| TEST-MEM-12 | `shm-id`のkv_pairエンコーディング | IPC送信 | メッセージ構築 | 型スコープ上位3bit=`0b010`（リソース/`ScopeKind.RESOURCE`）、下位5bit=`0b00001`（u32）、結合値`0x41`のkv_pairとして格納される。`ipc_router.md`の型語彙表にない独自の`dtype=handle`やサイドバンド印は使わない | ipc_router.md |
| TEST-MEM-13 | `query()`/`check_ownership()`が削除されている | - | APIサーフェスを確認 | これらのAPIは存在しない（`shared_block.get_size()`/`get_owner()`で代替） | ADR-MEM-03 |

### ランタイム用バンプアロケータ・JITキャッシュアロケータ（契約レベル）
<!-- traceability: {JIT_MultiBuffer_Cache} {OneRuntimeOneGuest} {Runtime_BumpAllocator} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-26 | `acquire-runtime-arena`は1ランタイム1アリーナを貸与する | 任意のランタイムID | 同一`runtime-id`で2回`acquire-runtime-arena` | 1回目は`runtime-arena`ハンドルを返す。2回目は`OneRuntimeOneGuest`により拒否されるか同一ハンドルを返す（実装は`runtime_loader.md`を正本とする） | `OneRuntimeOneGuest` |
| TEST-MEM-27 | `bump-alloc`は単調増加・非重複のアドレスを返す | アリーナ取得済み | 複数回`bump-alloc`を発行 | アドレスは単調増加し重複しない。アリーナ枯渇時は`memory-error`（`out-of-memory`）を返す | `{Runtime_BumpAllocator}` |
| TEST-MEM-28 | `reset-runtime-arena`はO(1)でバンプポインタを先頭へ巻き戻す | N個確保済み | `reset-runtime-arena`後に再度`bump-alloc` | リセット後最初の`bump-alloc`はアリーナ基点アドレスを返す | `{Runtime_BumpAllocator}` |
| TEST-MEM-29 | `release-runtime-arena`後は`bump-alloc`が拒否される | アリーナ返却済み | 返却済みアリーナへ`bump-alloc` | `memory-error`（`invalid-owner`）を返す | `{Runtime_BumpAllocator}` |
| TEST-MEM-30 | `acquire-jit-cache`は起動時1回のみ許可される | - | 2回目の`acquire-jit-cache` | 2回目は拒否される（単一リージョン保証、`{GLOBAL_StrictMemoryLimit}`） | `{JIT_MultiBuffer_Cache}`, `{GLOBAL_StrictMemoryLimit}` |
| TEST-MEM-31 | WIT handleとC++ RAII所有権の境界 | WIT `shm-handle`をC++バインディングへ渡す | handle recordを複製しつつ所有権操作を実行 | recordの複製は所有権を複製しない。C++ `shared_block`はmove-onlyで、release成功後のsource wrapperは無効、claim成功時だけ受信側wrapperが所有者となる | [`system_memory.md`](docs/components/tier1_interface/system_memory.md)（共有メモリ用ヒープ、`shared-memory-heap`） |
| TEST-MEM-32 | 参照JIT領域の連続性と固定区画 | `acquire-jit-cache`成功 | 参照領域の容量と区画境界を検査 | 論理参照構成は8,192バイトを共通コード2KB + Active/Warm/Oldest各2KBに分ける。共通領域をバンク管理へ渡さない。この容量・ページ単位をARMv8-Mの物理要件とはしない | `system_config.md`, `runtime_memory.md` |

### 固定パーティションの返却後再利用

固定2スロット構成をテスト側で選び、先行スロットの返却と再貸与を4回繰り返す。
他タスクの領域、owner、実体identityおよび全バイトを保存する。
対象領域はゼロ初期化し、総貸与量を増やさない。
製品既定のVMスロット数は変更しない。

### 形式検証の確認項目
<!-- traceability: {OwnershipTransfer} {MemoryIsolation} {IPC_Resource_Isolation} -->

以下は [`Tier1.lean`](experiments/lean4/Fireball/Tier1.lean) で証明済みの共有メモリ所有権不変条件である。

| 形式検証ID | 検証項目 | 定理 | 期待結果 |
| :--- | :--- | :--- | :--- |
| FORMAL-MEM-01 | SHM 所有権移譲の単一所有と拒否時保全 | `transferShm_exclusive`, `transferShm_denied_preserves` | `sorry` なしで証明成立 |

### 移譲中の所有者検査
<!-- traceability: {GOTCHA-MEM-01} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| GOTCHA-MEM-01 | 内部値の流用拒否 | 送信側の権限剥奪後、移譲先の確定前 | 内部の非所有値で取得・解放・再移譲を試み、正当な受信者へ移譲する | 不正操作はすべて拒否され、受信者だけが取得できる | 所有権遷移（[`system_memory.md`](docs/components/tier1_interface/system_memory.md)） |

## 3. テスト検証実績と網羅状況

TEST-MEM の証拠を実行層ごとに区別する。

- 08、10 は 選択受信試験（[`ipc_select.test.ts`](experiments/tssim/tests/ipc_select.test.ts)） で無効・解放済みハンドル、移譲中、受信後、返信後を確認。TS では Revoke と Grant が所有者を変更し、claim は所有者を照合する。
- 10c は IPC 取引試験（[`ipc_transaction.test.ts`](experiments/tssim/tests/ipc_transaction.test.ts)） で受信者終了時の所有権回復と旧写像を照合。10d は 通知列の試験（[`scheduler_memory.test.ts`](experiments/tssim/tests/scheduler_memory.test.ts)） で台帳更新後の旧・新所有者、基点、サイズ、失敗時の無通知、回復と解放を確認した。
- 26〜30 は同じ TS 試験で再取得時のハンドル、別ランタイムとの分離、枯渇、リセット、返却、JIT 領域の二重取得拒否を確認した。リセットの計算量は実行結果からは判定しない。
- 01〜05（01b 含む）、09、11〜13 は概念モデルで扱う。これらの TS 専用試験と 31・32 の C++ 境界・領域配置は今回の対象外。

- 仕様書に定義した対象ケースは `TEST-MEM-01..TEST-MEM-13`、`TEST-MEM-26..TEST-MEM-32` である。
- 概念モデル（[`runtime_memory_concept.py`](docs/components/tier2_runtime/concepts/runtime_memory_concept.py)）により `shared-block` 所有権移動と `PageMappingCallbacks` の基本契約を確認している。本番 C23/C++23 実装での実行検証は未実施とする。
- `TEST-MEM-26..TEST-MEM-30` は契約定義のみであり、対象実装（[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md)、[`jit_runtime.md`](docs/components/tier3_plugins/jit_runtime.md)）の完了に合わせて実行検証を接続する。

## 4. 未検証・スコープ外

- `TEST-MEM-05` の `invalid-owner` 境界（`release_task_heap` における非所有者拒否）および型付き `acquire-slot` / `release-slot` は未検証範囲として追跡し、`TEST-MEM-08` や `TEST-MEM-10d` の確認をもって完了とみなさない。
- 共有メモリのソフトウェア所有権・vMMIO通知（TEST-MEM-14..TEST-MEM-16）は [`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md) を参照する。ARMv8-Mの物理メモリ保護と実機受け入れ条件はTBDである。
- vMMIO PTE / TLB の具体的な物理挙動（マッピング登録・アンマップ・再マッピング）は本書のスコープ外であり、`runtime_memory_test_spec.md` を正本とする（本契約はvMMIO等の内部シンボル・アドレス体系を一切参照しないため）。

ソフトウェア所有権とvMMIO通知の`TEST-MEM-14..TEST-MEM-16`は、[`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md)の責務とする。
