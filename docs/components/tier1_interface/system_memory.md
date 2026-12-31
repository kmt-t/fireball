# メモリマネージャ 抽象契約 コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     contract-only: true
     test: docs/qa/tier1_interface/system_memory_test_spec.md
     wit: wit/system_memory_contract.wit
-->

## 1. コンセプト
<!-- traceability: {ConsolidatedHeap} {GLOBAL_IndependentHeap} {GLOBAL_Policy_Memory} {GLOBAL_StrictMemoryLimit} {META_3TierSeparation} {OneRuntimeOneGuest} -->
メモリマネージャ（`memory-manager`）は、システム全体の統合物理メモリプール（`ConsolidatedHeap`）を基礎とする。5つの独立した静的アロケーションプールを貸与する抽象契約（`co_mem`）を定義する。各プールは用途、ライフサイクル、アロケータ方式が異なる。プール間は物理的にも領域的にも独立している。特定プールのメモリ不足が他のプールへ波及することを防ぐ。

本コンポーネントが定義する5つのプールは以下の通りである。各プールの貸与条件と操作は、インターフェース定義で個別に示す。

1. **ホスト用ヒープ**（`host-heap`）: システムコンテナ（IPCレジストリ、カーネルプール等）用の動的確保・個別解放ヒープ。
2. **タスクヒープ**（`task-heap`）: COOS がタスクを起動する際に貸与する、タスク固有の固定長パーティション。
3. **共有メモリ用ヒープ**（`shared-memory-heap`）: IPC 転送専用の RAII 所有権付き可変長バッファプール。
4. **ランタイム用バンプアロケータ**（`runtime-bump-allocator`）: ランタイム単位（`OneRuntimeOneGuest`）に専有される、モジュールロード用の一括確保・一括解放アリーナ。
5. **JITキャッシュアロケータ**（`jit-cache-allocator`）: JIT コード生成専用に予約された固定長リージョンの貸与。

本コンポーネントは「何を提供するか（契約）」のみを定義する。5プールそれぞれの具体的なアロケータ実装（`system_allocator`、`shm_allocator`、`bump_allocator` 等）は、Tier 2 の `runtime_memory` を正本とする（`{META_ContractImplSplit}`「契約/実装分割パターン」）。**本契約は上位仮想化層（vMMIO 等）の内部シンボル・アドレス体系・PTE/TLB 機構を一切参照しない**——それらは Tier 2 の物理実装が専有する関心事であり、本コンポーネントは 5 プールの貸与・返却・所有権移譲という抽象操作のみを規定する。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 1 Interface (独立インターフェース契約: Independent Interface Contract)** に属する。
システム全体の5プール貸与ポリシーおよび独立ヒープ不変条件を定義する抽象契約を担当する。
実装（`system_allocator`/`shm_allocator`/`bump_allocator`等）は Tier 2 の `runtime_memory` が担う。

## 3. 静的モデル

### 3.1 データ構造
- **`MemoryManager`**: 5プールそれぞれの管理ロジックの契約をカプセル化する抽象インターフェース。具体的なアロケータ実装は `runtime_memory` を参照。
- **`partition-slice`**: タスクヒープ貸与単位の境界と使用状況の可視化（非所有ビュー）。
- **`runtime-arena`**: ランタイム用バンプアロケータの貸与単位（1ランタイムにつき1アリーナ）。
- **`jit-cache-region`**: JITキャッシュアロケータの貸与単位（固定長、単一リージョン）。

### 3.2 依存関係 (Zero-cost DI)
- 実行時初期化 API は持たず、管理対象の物理メモリプールの基点アドレスとサイズは [system_config.md](docs/components/tier1_core/system_config.md) の `FB_CONF_*` 定数で起動時に静的確定する（[system_memory_contract.wit](docs/components/tier1_interface/wit/system_memory_contract.wit)）。具体的なアロケータ実装は本契約を実装する下位層が担う。

## 4. 動的モデル

### 4.1 所有権追跡と共有メモリライフサイクル
<!-- traceability: {GLOBAL_Policy_Memory} {META_FaultIsolation} {OwnershipTransfer} {UnifiedAccessModel} {MemoryIsolation} {GLOBAL_IndependentHeap} {ResourceLifecycle} {StateConsistency} -->

専用領域は割当てごとの実サイズで終端を求め、同一空間の既存の論理範囲と、割り当てる実メモリの双方で重複を防ぐ。確保を拒否した場合は空き領域と管理枠の両方を再利用可能に保つ。終了時は管理責任の引継ぎが成立した資源を除いて回収する。

#### 4.1.1 所有権追跡仕様
各共有メモリブロックは `memory-info.owner` で割り当て元の task-id を追跡する。本コンポーネントは `acquire-task-heap` / `acquire-slot` / `release-task-heap` / `release-slot` を提供する。`RAII` / `drop` による解放は、システム全体の無秩序なヒープ確保を意味しない。用途別に事前確保した独立プールから有界に切り出し、使用後に返却・合体する契約である。具体的なアロケータ（`shm_allocator`、`system_allocator` 等）は `runtime_memory.md` を正本とする。

- **自動設定**: `acquire-task-heap` / `acquire-slot` / `allocate-shared` 時に、スケジューラが認証した実行中タスクIDを所有者として自動設定する。呼び出し側が task-id を申告する引数は持たない。
- **貸与の根拠**: 共有ブロックを生成したメモリマネージャが初期所有者を台帳に記録する。ハンドルの所有者欄は発行時の情報であり、複製や書換えで権限は生じない。実行主体を確定できないタスク操作は拒否する。IPC 移譲では、許可された受信者への所有者更新で送信者の権限を置き換える。送信者の利用権に依存する再貸与とは区別する。
- **所有者限定操作**: `release-task-heap`/`release-slot` は所有者タスクのみが実行可能。
- **RAII自動返却**: `shared-block` リソースの RAII / drop によるプールへの自動返却（`release()` の暗黙呼び出し）。

**新規貸与時の時間的隔離**。旧データだけが異なる二つの履歴で、貸与条件と以後の入力が同じなら、新しい借り手が観測する値と操作の成否は一致する。タスク ID が同じでも、終了後に起動したタスクは別の主体として扱う。IPC による同一ブロックの明示的な所有権移譲と、その取消しによる復元は新規貸与に含めない。

[`MemoryIsolation.lean`](experiments/lean4/Fireball/Foundation/MemoryIsolation.lean) の `fresh_isolated` は、未書込みバイトの読取り結果が旧データに依存せず、書込みが対象バイトだけを更新するモデルで、任意の有限な読書き列の観測一致を示す。`write_visible` は新たな書込みの反映を示す。実際の貸与経路は [`system_memory_test_spec.md`](docs/qa/tier1_interface/system_memory_test_spec.md) の TEST-MEM-35 で照合する。

#### 4.1.2 共有メモリライフサイクルと所有権遷移（契約レベル）
<!-- traceability: {OwnershipTransfer} {META_FaultIsolation} {ResourceLifecycle} {UnifiedAccessModel} -->

**貸与 ID**。SHM の確保から回収まで、[system_config.md](docs/components/tier1_core/system_config.md) §3.3.6 の共通プールで 1 件を予約する。枯渇時は空き容量不足として扱う。IPC の Revoke で旧ビューを失効させ、配送待ちも予約を保持する。Grant または取消しによる返還の際に ID を付け替える。割当ての同一性は保つ。

**番号の再利用**。同じ主体に同じ番号を再発行しても、旧貸与に由来する操作を新しい割当てに引き継がせない。番号は現在の実行文脈に許可された対象を選ぶ。保存された数値と再発行した数値が等しい場合、値の由来は判定できない。新しい貸与が同じ操作を許す場合に限り、その数値を現在の権限で使える。

**返却と再利用**。返却時に旧貸与による新たなアクセスと参照の取得を禁止する。進行中の操作や遅延処理がなお物理領域に作用し得る場合は、その領域とスロットを回収待ちにする。最後の参照が外れた時点で空きに戻す。残存参照がなければ返却と同時に再利用できる。単に保存された数値や、既に作用できない旧ビューは残存参照に数えない。

回収待ちが続く間も領域を予算に計上する。確保の成否は利用可能な枠と割当て方式が選択できる空き区間による。空きの合計や最大区間長だけでは成功を保証しない。候補がなければ `out-of-memory` を返し、既存の割当て、写像、空き容量、管理枠を保つ。世代番号の省略や周回を許し、全参照の強制失効や一定時間内の回収は前提としない。IPC の所有権移譲は同じ割当ての引継ぎとして扱う。

`allocate-shared(size-bytes)` が確保した実サイズの全域を 1 個の `shared-block` とする。共有・移譲・返却は常にこの単位で行い、部分貸与・部分返却は扱わない。一部への読書きや転送で所有者・範囲・寿命を変更しない。一部に作用し得る参照が残る場合もブロック全体と番号を回収待ちにする。分割・合体は空き領域だけに行う。`release()` は貸与を終了する。IPC は同じ割当てを保ったまま Revoke で送信側の権限を失効させ、Grant で受信側に所有権を付与する。`claim()` は付与済みの所有ビューを取得する。アクセス可否の物理的な執行手段は Tier 2 の実装詳細（`runtime_memory.md`）を正本とし、本契約はそれを規定しない。

###### ライフサイクルフェーズ遷移表
| ステップ | フェーズ | 実行API / イベント | 送信元(Task A) | 受信先(Task B) |
| :---: | :--- | :--- | :--- | :--- |
| 1 | 確保 | `allocate_shared(size)` | 所有 (`TaskA`) | - |
| 2 | 使用 | `shared-block` の読み書き | 読み書き可能 | - |
| 3 | 移譲開始 | IPC Revoke | **無効化**（取引が割当てを保持） | - |
| 4 | 所有権付与とビュー取得 | IPC Grant → `claim(handle)` | - | **所有** (`TaskB`) |
| 5 | 使用 | `shared-block` の読み書き | - | 読み書き可能 |
| 6 | 自動解放 | `shared-block` の RAII drop | - | **貸与終了** |

**移譲中の所有者表現（`{GOTCHA-MEM-01}`）** <!-- definition: {GOTCHA-MEM-01} -->

移譲中を示す内部値をタスク ID として受理すると、所有者との等値判定だけで移譲中の領域を取得・解放できてしまう。所有者を設定・照合する前にタスク ID の有効性を確認する。送信者消滅時の回収は当該取引が保持する割当てに限定する。

物理層での各フェーズの具体的な執行内容は `runtime_memory` の共有メモリライフサイクルと権限遷移プロトコル（物理実装）節を正本とする。

- **非所有タスク操作の完全遮断**: 共有メモリブロックの操作時、ブロックの所有タスク ID を厳格に照合し、非所有タスクからの操作は拒否される。具体的な検出・遮断機構は Tier 2 の実装詳細（`runtime_memory.md`）を正本とし、本契約はそれを規定しない。
- **終了時の返還・回収**: [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の GOTCHA-IPC-02 に従い、IPC が保持する取引記録を根拠に所有者台帳を更新する。送信タスクの実行や ID の申告を要しない。返還した領域は終了タスクの残存資源の回収対象から外れる。

#### 4.1.3 共有ページマッピング・所有権変更通知フック
<!-- traceability: {OwnershipTransfer} {META_FaultIsolation} -->
Tier 1 は、共有メモリ予約の外部マッピング管理者がライフサイクルを監視するための汎用コールバック口 `PageMappingCallbacks` を提供する。第 1 引数は契約記述上の予約単位（`page_idx`、TS 参照実装 `memory.ts` では 1 始まりの管理スロット番号 `slotId = handle & 0xffff`）であり、物理アドレスそのものではない。これは vMMIO、PTE、TLB を契約へ持ち込むものではなく、予約単位と物理バック領域の対応・所有権状態を通知する依存性逆転用ポートである。

| コールバック | シグネチャ | 発火条件 | 契約上の意味 |
| :--- | :--- | :--- | :--- |
| `on_map_page` | `(slot_or_page_idx, physical_base_addr, owner_id, mapped_size_bytes)` | 確保、IPC Grant、取消しに伴う返還で有効な所有ビューを作るとき | 外部管理者は先頭位置と `mapped_size_bytes` から必要ページ数を対応付け、要求サイズを超える物理アクセスを行わない |
| `on_owner_changed` | `(slot_or_page_idx, physical_addr, previous_owner_id, new_owner_id)` | 所有者が変わるとき（IPC Revoke による `IN_FLIGHT` 遷移を含む） | 旧ビューを先に無効化する。所有者変更だけでは再マップしない |
| `on_unmap_page` | `(slot_or_page_idx, physical_addr)` | 貸与を終了するとき（回収待ちを含む） | 外部管理者が対象予約のビューを破棄する |

`on_owner_changed` はメモリマネージャが所有者台帳を更新した後に一度だけ発火し、登録側は旧マッピングをアンマップする。新しい所有ビューは、所有権確立後の `on_map_page`で登録する。返還時に旧写像を復元できない場合は既存の写像を保持し、IPC に復元失敗を伝える。コールバックの呼び出し側が task-id を引数で自己申告することはない。

## 5. インターフェース定義

### 5.1 インターフェース設計

<!-- traceability: {GLOBAL_Policy_Memory} {META_StaticDI} {META_ContractImplSplit} {META_ConfigurableSystem} {WIT_Interface_Spec} -->
本コンポーネントの公開APIは `{META_StaticDI}` が定義する `co_mem` インターフェース契約そのものである。実装側（`runtime_memory.md`）は本契約をそのまま実現し、契約自体（メソッド名・引数・戻り値の意味）に食い違いがあれば本節を正とする。

WIT インターフェース名は kebab-case で定義する。C++ の公開 API バインディングは、`fireball` 名前空間の下で `snake_case` として実装・公開する（例: `fireball::co_mem::host_alloc`）。

各シグネチャは [`system_memory_contract.wit`](docs/components/tier1_interface/wit/system_memory_contract.wit) の `interface memory` を正本として引用する。プールの基点アドレスとサイズの静的構成は、[`system_config.md`](docs/components/tier1_core/system_config.md) が定める `FB_CONF_*` 定数群を正本とする。具体的な割当て方式は Tier 2 実装の `runtime_memory` 等を参照する。本契約は実行時初期化 API を持たない。製品ソースコード規模を抑える方針に基づき、起動時の静的構成だけで要件を満たすためである。

#### 5.1.1 ホスト用ヒープ（`host-heap`）
<!-- traceability: {GLOBAL_Policy_Memory} -->
システムコンテナ（IPCレジストリ、カーネルプール、サブシステムバッファ等）が必要とする、動的サイズ・個別解放可能な確保領域。**汎用アプリケーションヒープではない**: システム内部の静的コンテナ実装専用であり、ゲストやタスクの動的メモリ確保用途には使用されない。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ホスト用ヒープから任意サイズのブロックを確保する。 |
| シグネチャ | `host-alloc(size-bytes: u32) -> result<u32, memory-error>`<br>(C++マッピング: `fireball::co_mem::host_alloc`) |
| 引数 | `size-bytes`: 確保するバイト数 |
| 戻り値 | 成功時は確保されたブロックの先頭アドレス。失敗時は `memory-error` |

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | `host-alloc` で確保したブロックを個別に解放する。 |
| シグネチャ | `host-free(addr: u32) -> result<_, memory-error>`<br>(C++マッピング: `fireball::co_mem::host_free`) |
| 引数 | `addr`: 解放するブロックのアドレス |
| 戻り値 | 成功時は空。不正アドレス・二重解放時は `memory-error` |

#### 5.1.2 タスクヒープ（`task-heap`）
<!-- traceability: {GLOBAL_Policy_Memory} {GLOBAL_IndependentHeap} {OneRuntimeOneGuest} {ResourceLifecycle} -->

VM 生成時に管理側が選択した VM スロットを COOS の実行文脈に結び付ける。取得・返却はそのスロット専用の区間を使う。未結合、二重取得、他の実体への貸与中は拒否する。別の空き枠への代替、タスク ID や貸与中の件数からの位置推定は許さない。新しい実体への再貸与には「新規貸与時の時間的隔離」（`{MemoryIsolation}`）を適用する。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | COOS がタスクを起動する際に、タスク固有の静的メモリパーティションを貸与する。**汎用ヒープAPIではない**: `{CooperativeMultitasking}`が明示するとおり、サイズ引数を取る動的確保も汎用ポインタの返却も提供せず、コンパイル時に確定した固定長パーティションのみを貸し出す。各タスクへの貸与サイズはタスク種別・搭載予定モジュール規模に応じて `system_config.md` の `FB_CONF_TASK_HEAP_SIZES` ROM配列でスロットごとに個別設定される（呼び出し元がサイズを指定するのではなく、あくまでコンパイル時に確定した値を参照するのみ）。 |
| シグネチャ | `acquire-task-heap() -> result<partition-slice, memory-error>`<br>(C++マッピング: `fireball::co_mem::acquire_task_heap`) |
| 引数 | なし。所有者はスケジューラの実行中タスクから決定される |
| 戻り値 | 成功時は `partition-slice`（`system_memory_contract.wit` `types.partition-slice`。基点アドレス・サイズ・所有タスクを持つ非所有ビュー相当のレコード）。失敗時は `memory-error`（現在タスク未確定・重複貸与・不正スロットは `invalid-owner`、対象 VM スロットが別タスクへ貸与中は `out-of-memory`） |
| 事前条件 | COOS のタスク起動シーケンス内から呼び出されること |
| 事後条件 | 返却された `partition-slice` の範囲は他タスクのパーティションと重複しない |

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | タスク終了時に、`acquire-task-heap` で貸与されたパーティションを返却する。 |
| シグネチャ | `release-task-heap() -> result<_, memory-error>`<br>(C++マッピング: `fireball::co_mem::release_task_heap`) |
| 引数 | なし。返却元タスクはスケジューラの実行中タスクから決定される |
| 戻り値 | 成功時は空。所有者以外からの呼び出しは `memory-error`（`invalid-owner`） |
| 不変条件 | 所有者以外からの呼び出しは無効（返却されない） |

##### 型付きプールスロットの貸与・返却（`acquire-slot` / `release-slot`）
<!-- traceability: {CooperativeMultitasking} {GLOBAL_UseCpp20Coroutine} -->
この契約は、タスクヒープと同様に固定長・静的確保のみを行う。貸与単位は型付きスロットである。**この API は `system_memory_contract.wit` には現れない**。WIT はジェネリクスを表現できないため、`pool-ref<T>` はコンポーネント境界を越えない C++ 側の型付きラッパーとして提供する。WIT 側は `acquire-task-heap` の汎用パーティションを型なしで貸与し、型安全性は C++ テンプレートが担う。

**主要な用途の一つ**は、COOS タスクの C++20 コルーチンフレーム確保である。`promise_type::operator new` / `operator delete` は本 API を介して、カーネルプール（`FB_CONF_KERNEL_HEAP_SIZE`）内の静的スロットからフレームを確保する。ホスト用ヒープの `malloc` / `new` を使わずにコルーチンを起動する。詳細は [`os_scheduler.md`](docs/components/tier1_core/os_scheduler.md) の `spawn_task` を正本とする。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 静的プール内の型付きスロットを貸与・返却する。`partition-slice`同様、動的サイズ指定は行わない。 |
| シグネチャ | `acquire_slot<T>() -> result<pool_ref<T>, memory_error>`<br>`release_slot<T>(ref: pool_ref<T>) -> void`<br>(C++専用API、WIT対応なし) |
| 戻り値 | 成功時は `pool_ref<T>`（静的プール内スロットへの型付きハンドル） |

#### 5.1.3 共有メモリ用ヒープ（`shared-memory-heap`）
<!-- traceability: {OwnershipTransfer} -->
共有メモリブロックの確保は、上記のタスクヒープ/型付きスロットとは別のライフサイクルを持つ。実装側（`runtime_memory.md`）の `shm_allocator` を介して、指定されたバイト数（`size`）の可変長バッファを切り出す。WITの`shm-handle`はABI境界で受け渡す通常のレコードであり、それ自体は線形・move-only所有権を表現しない。C++側の`shared_block`はこのレコードを包むmove-only RAII所有ラッパーであり、レコードを複製しても所有権やアクセス権は複製されない。返却成功時または IPC Revoke 時に元のラッパーを無効化する。有効なラッパーの drop だけが `release(handle)` を呼ぶ。所有権移譲の物理的な執行手段はTier 2の実装詳細であり、本契約はそれを規定しない。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | IPC転送用の共有メモリブロックを割り当てる。4KBのFC=14仮想予約スロットは物理SHM容量とは独立し、物理バック領域は指定サイズ分だけ消費する。 |
| シグネチャ | `allocate-shared(size-bytes: u32) -> result<shm-handle, memory-error>` |
| 引数 | `size-bytes`: 割り当てサイズ |
| 戻り値 | 成功時は `shm-handle`（`system_memory_contract.wit` `types.shm-handle`。ハンドル値・物理バック領域の基点アドレス・サイズ・所有タスクを持つレコード）。FC=14のゲスト仮想アドレスはハンドルの予約ページ番号から別途求める。C++ 実装はこれを RAII 所有権付きの `shared_block` ラッパーで包み、デストラクタでの自動解放を保証する（`ADR-MEM-02`）。失敗時は `memory-error` |
| 補足 | なお、HAL デバイス通信用のバッファは本共有メモリとは直交し、各 HAL ドライバが個別に確保する。 |

##### 所有ビュー取得（claim）
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 実行中タスクへ付与済みの共有メモリの所有ビューを取得する。 |
| シグネチャ | `claim(handle: u32) -> result<shm-handle, memory-error>` |
| 引数 | `handle`: 共有メモリハンドル値（`system_memory_contract.wit` の `shm-handle.handle` と同一の不透明な選択値。慣用的に `shm-id` とも呼ぶ） |
| 戻り値 | 成功時は `shm-handle`（C++ 実装は `shared_block` ラッパーとして返す） |
| 事前条件 | IPC が同じ割当てを実行中タスクへ Grant 済みであること。数値だけから新たな Grant や二つ目の所有ラッパーを生成しない |

##### 解放（release）
| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | 共有メモリの貸与を終了する。再利用可能になる条件は「返却と再利用」（`{ResourceLifecycle}`）に従う。 |
| シグネチャ | `release(handle: u32) -> result<_, memory-error>`（TS 参照実装 `releaseShared` は `shm-handle` 全体を受け取り `loanId` 等と一括照合する） |
| 引数 | `handle`: 解放するブロックのハンドル値 |
| 戻り値 | 成功時は空。所有者以外からの呼び出しは `memory-error`（`invalid-owner`） |
| 補足 | 通常は `shared_block` のデストラクタ（RAII drop）を通じて暗黙に呼び出され、明示呼び出しを必要としない。 |

#### 5.1.4 ランタイム用バンプアロケータ（`runtime-bump-allocator`）
<!-- traceability: {OneRuntimeOneGuest} -->
`runtime-arena` の数値は領域の選択に使う。管理側で現在の貸与との対応を照合し、同じスロットを再貸与しても旧貸与からの `bump-alloc` は `invalid-owner` とし、旧貸与からのリセットと返却は無効とする。

1ランタイム1ゲストの直交分離原則に従い、各ランタイムは専用のバンプアロケータアリーナを所有する。管理側の実体と VM スロットの結合から専用アリーナを決定し、指定された `runtime-id` と現在の結合を照合する。アリーナはランタイムごとに独立する。WASM モジュールのロード時に使うシステムコンテナストレージ（`module_view`、シンボルテーブル等）は、このアリーナから一括確保する。[resource_budget_estimation.md](docs/architecture/resource_budget_estimation.md) §2.1 の選択規則に従い、モジュールのメタデータとロード時に確保するランタイム所有の実体を同じアリーナに保持する。ランタイム破棄時は個別モジュールの解放を行わず、$O(1)$ で決定論的に一括解放する。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ランタイムインスタンスに専用のバンプアロケータアリーナを貸与する。貸与中の同じランタイムからの再取得で別の領域を消費したり、確保位置を初期化したりしない。 |
| シグネチャ | `acquire-runtime-arena(runtime: runtime-id) -> result<runtime-arena, memory-error>`<br>(C++マッピング: `fireball::co_mem::acquire_runtime_arena`) |
| 引数 | `runtime`: 貸与先ランタイムID |
| 戻り値 | 成功時は `runtime-arena` ハンドル |

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | アリーナ内で固定長データを一括確保方向へ切り出す。 |
| シグネチャ | `bump-alloc(arena: runtime-arena, size-bytes: u32) -> result<u32, memory-error>`<br>(C++マッピング: `fireball::co_mem::bump_alloc`) |
| 引数 | `arena`: 対象アリーナ<br>`size-bytes`: 確保サイズ |
| 戻り値 | 成功時は確保領域の先頭アドレス |

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ランタイム破棄時にアリーナ内の全確保を個別モジュールの解放なしで一括リセットする。 |
| シグネチャ | `reset-runtime-arena(arena: runtime-arena) -> void`<br>(C++マッピング: `fireball::co_mem::reset_runtime_arena`) |
| 計算量 | $O(1)$（バンプポインタをアリーナ先頭へ巻き戻すのみ） |

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | ランタイム終了時に、アリーナ全体をプールへ返却する。 |
| シグネチャ | `release-runtime-arena(arena: runtime-arena) -> void`<br>(C++マッピング: `fireball::co_mem::release_runtime_arena`) |

#### 5.1.5 JITキャッシュアロケータ（`jit-cache-allocator`）
<!-- traceability: {GLOBAL_StrictMemoryLimit} -->
JITコード生成専用に予約された連続固定長リージョン（`FB_CONF_JIT_CACHE_SIZE`、物理ページ単位 `FB_CONF_JIT_CACHE_PAGE_SIZE`）の貸与契約である。領域内部のバンク分割や世代交代ポリシーは Tier 3 JIT 実行拡張側の責務とし、本契約では連続実行可能領域の確保単位だけを定める。

| 項目 | 内容 |
| :--- | :--- |
| 機能概要 | JIT コード生成用の固定長リージョンを貸与する。 |
| シグネチャ | `acquire-jit-cache() -> result<jit-cache-region, memory-error>`<br>(C++マッピング: `fireball::co_mem::acquire_jit_cache`) |
| 戻り値 | 成功時は `jit-cache-region`（固定長 `FB_CONF_JIT_CACHE_SIZE`、物理ページ数 `FB_CONF_JIT_CACHE_SIZE / FB_CONF_JIT_CACHE_PAGE_SIZE` の実行可能メモリ領域ハンドル） |
| 事前条件 | システム起動時に1度のみ呼び出される（動的な複数リージョン確保は想定しない） |
| 補足 | ARMv8-M の物理配置と保護属性（MPU / W^X 等）は TBD とし、利用側のキャッシュ管理には立ち入らない（TS 参照実装では試験用に `releaseJitCache()` を備える）。 |

## 6. 制約達成の方策

<!-- traceability: {GLOBAL_Policy_Memory} {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} -->

### 6.1 性能制約と不変条件
- **目標**: 決定論的 $O(1)$ または有界 $O(\log n)$ のメモリ割り当て・解放。
- **方策**: 契約では、5プールそれぞれの貸与単位だけを規定する。単位は動的ブロック、固定長パーティションまたは型付きスロット、可変長共有ブロック、バンプアリーナ、固定長 JIT リージョンである。
  計算量保証を実現する具体的な方式（dlmalloc アリーナ、バンプアロケータ等）は、`runtime_memory` を正本とする。型付きスロットは「タスクヒープ」プール内の貸与単位の一種である。これは型安全な C++ 専用ラッパーであり、独立した6番目のプールではない。

### 6.2 メモリ制約と方策
<!-- traceability: {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} -->
- **目標**: 総メモリ消費を有界化し、5プール間の相互干渉を完全に防止。
- **方策**:
  - `{GLOBAL_StrictMemoryLimit}`: システム全体の総割当量をコンパイル時定数（`FB_CONF_MEMORY_POOL_SIZE`、定義は `system_config.md` 正本）以内に厳格制限する契約とする。
  - `{GLOBAL_IndependentHeap}`: 5プールそれぞれに独立した静的領域を割り当て、プール間干渉を物理的に排除する契約とする。共有メモリ用ヒープの排他制御・境界検査の物理実装は `runtime_memory.md` を正本とする。

### 6.3 安全性制約と方策
- **目標**: 不正アクセス・二重解放の完全排除。
- **方策**: 所有者以外からの操作を無効とする契約を課す。ハードウェア（MPU等）による具体的な執行方式は `runtime_memory.md` を正本とする。

## 7. 形式検証・テスト仕様との対応

### 7.1 形式検証との対応

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **IPC 移譲・取消しの単一所有** (`FORMAL-MEM-01`, `02`) | [Memory.lean](experiments/lean4/Fireball/Tier1/Interface/Memory.lean) の `transferShm_exclusive`、`transferShm_denied_preserves`、`cancelLoan_effect`、`invalid_suffix_rejects_batch`。有効な送信者・割当て同一性を前提に、単一所有維持・拒否時保全・バッチ末尾拒否を証明 | `TEST-MEM-10c`、`TEST-MEM-33` 等で終了順序と写像復元を確認 |
| **再貸与・旧ビュー失効・実行主体一致** (`FORMAL-MEM-03`, `09`, `10`) | [LoanReuse.lean](experiments/lean4/Fireball/Foundation/LoanReuse.lean) と [Access.lean](experiments/lean4/Fireball/Foundation/Access.lean) の `indistinguishable`、`close_all`、`old_view_closed`、`new_view_authorized`、`claim_*`、`stale_*`、`consume_*`、`round_trip_invalidates_origin`、`authenticated`。スケジューラが実行主体を認証し発行毎に異なる参照を付与する前提で、旧ビュー拒否と権限一致を証明 | `TEST-MEM-43`（TS 配線・所有者照合）および `FORMAL-IPCR-14` で全経路の網羅を確認 |
| **物理プール分割・ページ境界・Offset** (`FORMAL-MEM-04`〜`08`) | [LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) の `covers`、`disjoint`、`invariant`、`checked`、`returned`、`allocated_pages`、`shm_access_inside`、`live_whole`、`transfer_whole`、`release_whole`、`Offset.*`、`Sync.*`（同期回収）。`Offset.*` はサイズ区分 `upper size ≤ lower hole` と抽象選択 `tryBin` を検証（2 段ビットマップ索引自体はモデル外、証明内の参照数は論理表現であり製品に参照カウンタを要求しない） | `OffsetAllocator` ビットマップ探索、実バイト境界・PTE・回収待ち・同期即時回収を `TEST-MEM-39`〜`42` および [system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md) で確認 |
| **新規貸与の時間的隔離** (`{MemoryIsolation}`) | [MemoryIsolation.lean](experiments/lean4/Fireball/Foundation/MemoryIsolation.lean) の `fresh_isolated`、`write_visible`。未書込みバイトの非依存性と書込み可視性を証明 | `TEST-MEM-35` 等でタスクヘープ／SHM の再貸与経路を確認 |

共有ブロックの二重所有禁止・抽象総予算超過禁止・移譲と取消しの整合は上表の Lean 4 モデルで検証し、具体的な境界検査、`OffsetAllocator` の 2 段ビットマップ操作、および物理ターゲット検査は [`system_memory_test_spec.md`](docs/qa/tier1_interface/system_memory_test_spec.md) と対象構成の静的検査で確認する。

## 8. 設計判断と参考実装

### 8.1 設計判断 (ADR)

この節では共有メモリ契約の公開面と所有権規則を定める。ページテーブルとTLBの物理操作は本契約に含めない。

#### ADR-MEM-02: shared-block RAII 所有権設計 (2026-02-17)

  - **背景**: IPC転送用の共有メモリを、単なる`shm-id`（整数）として扱うか、所有権を持つリソース型として扱うかを決定する必要があった。
  - **選択肢と評価**:
    - 案1: `shm-id`を単なる整数IDとし、明示的な`release_shm(id)`/`acquire_shm(id)`関数で操作する。実装は単純だが、解放忘れやダングリング参照を型システムで防げない。
    - 案2: `shm-id` を move-only の RAII ラッパーで管理し、IPC で所有権を移譲する。有効なラッパーは破棄時に自動返却する。
  - **結論**: 案2を採用する。
  - **理由**: 所有ビューを複製できず、移譲後に元のラッパーが破棄されても移譲先の割当てを返却しない（`{OwnershipTransfer}`）。

#### ADR-MEM-03: メモリマネージャの最小公開面 (2026-02-17)

  - **背景**: メモリマネージャのAPIに、確保済みブロックの情報を問い合わせる`query(addr) -> memory-info`と、所有権を確認する`check-ownership(addr, task-id) -> bool`を含めるかどうかを決定する必要があった。
  - **選択肢と評価**:
    - 案1: 両APIを提供し、呼び出し側が任意のアドレスについて情報・所有権を問い合わせられるようにする。汎用的だが、`shared-block`が既に保持している情報を別経路でも問い合わせ可能にする冗長な公開面を作り、`{META_FaultIsolation}`が要求する「所有権はshared-block経由でのみ確認できる」という単一の経路を弱める。
    - 案2: 両APIを削除する。サイズはkernel/task用途では呼び出し側（`allocate`時に記録済み）が、shared用途では`shared_block.get_size()`/`get_owner()`が代替する。
  - **結論**: 案2を採用する。
  - **理由**: kernel/task用途のサイズは確保時に呼出元が記録する。shared用途のサイズと所有者は`shared_block.get_size()`/`get_owner()`で取得する。IPCの所有権移譲は`shared-block`経由に限定する。ホスト用ヒープやRuntimeのバンプ領域など、移譲を行わない5プール内のアドレス貸与まで`shared-block`経由に限定しない。

#### ADR-MEM-01: 5プール統一メモリモデル (2026-09-09)
  - **背景**: システム全体のメモリ管理を、単一の汎用「パーティション貸与」契約として抽象化するか、ホスト用・タスク用・共有メモリ用・ランタイム用バンプアリーナ・JIT実行領域の5ドメインを統一契約として定義するかを決める必要があった。`{GLOBAL_Policy_Memory}` が示す5ドメインを個別に分散させると、プール間の総量検査と分離方針を一箇所で検証できない。
  - **選択肢と評価**:
    - 案1: 汎用パーティション貸与契約のまま据え置き、ランタイム用バンプアロケータ・JITキャッシュアロケータは各コンポーネントが独自契約として個別に定義し続ける。実装の自由度は高いが、`{GLOBAL_Policy_Memory}`が既に「ホスト・システム・共有メモリ・WASMゲスト・JIT」の5ドメインを要求として明示しているにもかかわらず、その正本契約が存在しない状態が続く。
    - 案2: 本コンポーネントを5プール（ホスト用ヒープ・タスクヒープ・共有メモリ用ヒープ・ランタイム用バンプアロケータ・JITキャッシュアロケータ）の統一契約として再定義し、各プールの貸与・返却インターフェースを本ドキュメントに集約する。
  - **結論**: 案2を採用する。
- **理由**: `{GLOBAL_Policy_Memory}`が要求する5ドメイン分離ポリシーの正本契約を一箇所に集約することで、`system_config.md`の物理メモリ予算（`FB_CONF_*_HEAP_SIZE`等）との対応関係が一望でき、将来のプール追加・境界見直しの影響範囲を本コンポーネント1つに限定できる。各プールの物理実装（dlmalloc mspace / bump allocator / JITコード領域）は引き続き `runtime_memory.md` が担い、契約と実装の分離（`{META_ContractImplSplit}`）は維持される。
