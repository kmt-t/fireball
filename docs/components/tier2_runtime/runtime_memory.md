# メモリマネージャ 実装（system_allocator / shm_allocator） コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     test: docs/qa/tier2_runtime/runtime_memory_test_spec.md
     concept: concepts/runtime_memory_concept.py
-->

本コンポーネントは、Tier 1 Interface の抽象契約 [`system_memory.md`](docs/components/tier1_interface/system_memory.md)（`co_mem` インターフェース、パーティション貸与ポリシー、独立ヒープ不変条件）の物理実装である。契約と実装の記述に食い違いがあれば `system_memory.md` を正とする（`{META_ContractImplSplit}` 契約/実装分割パターン）。

## 1. コンセプト
<!-- traceability: {System_Allocator} {Shm_Allocator} {ConsolidatedHeap} {Runtime_BumpAllocator} {MemoryIsolation} -->
[`system_memory.md`](docs/components/tier1_interface/system_memory.md) が定義する5プール契約のうち、ホスト用ヒープ、タスクヒープ、共有メモリ用ヒープの3プールを直接実装する。システム用アロケータ（`system_allocator`）は、システムコンテナの動的確保・個別解放を担当する。タスク起動時には固定長パーティションを貸与する。SHM用アロケータ（`shm_allocator`）は、共有メモリ用の固定長プールから可変長バッファを切り出す。両アロケータは事前確保された固定長アリーナ上で個別解放・合体可能な方式により運用する。残る2プール（ランタイム用バンプアロケータ、JITキャッシュアロケータ）は、[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) および `jit_runtime` が実現する。本書が定義するのはソフトウェア上の割当・所有権契約であり、ARMv8-Mの物理メモリ配置と保護方式はTBDとする。

タスク専用ヒープは [system_config.md](docs/components/tier1_core/system_config.md) §3.3.1 の配置表を VM スロットで直接参照する。管理側は COOS の実行実体と VM スロットを結び付け、貸与成功後に限りゲスト実行を開始する。貸与できない場合は起動用の TCB を回収して失敗を返す。返却は貸与時の実行実体とスロットの組に対して行う。サイズが異なるため、共通幅による乗除算で基点や返却先を求めない。VM スロットと同じ番号を使う専用アリーナも、ヒープとは独立の区間として扱う。共有ブロックの位置は §4.1 の空き区間から決める。

タスク領域や共有ブロックを再利用するときは、貸与先へのビュー返却やマッピング公開のうち最初の観測可能点までに、[`system_memory.md`](docs/components/tier1_interface/system_memory.md) の時間的隔離を成立させる。旧ハンドルの失効だけでは、新しい有効なビューからの残存データの読取りを防げない。分割・合体した領域にも同じ条件を適用する。

タスクヒープの固定パーティションと SHM は、新規貸与の可否と区間を確定した後、メモリマネージャが実サイズ全域を 0 で初期化してから貸与を公開する。タスクヒープでは構成上の使用可能サイズ、SHM では要求バイト数を使う。整列余白、仮想ページのパディング、隣接する割当ては対象外とする。通常返却と障害回収のどちらを経ても同じ規則を適用し、同一タスク ID の再利用も例外としない。

拒否、返却、回収待ちへの移行では初期化しない。IPC の Grant、claim、取消しによる返還は同一割当ての継続なので、直前の内容を保持する。再利用可能性の判定は初期化に先立つ。旧参照の寿命管理は別に必要である。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。
Tier 1 Interface の `system_memory.md` 契約を、固定長アリーナベースのアロケータ群として物理実装する。

## 3. 静的モデル

### 3.1 データ構造
- **`system_allocator`**: 固定長システムヒープアリーナを管理するアロケータである（`{System_Allocator}`）。 <!-- definition: {System_Allocator} --> システムコンテナストレージの動的割り当てと個別解放を担当する。
- **`shm_allocator`**: 共有メモリ用固定長アリーナを管理するアロケータである（`{Shm_Allocator}`）。 <!-- definition: {Shm_Allocator} --> 可変長共有ブロック（`shared_block`）の切り出しと、RAII 解放時の返却・再利用を担当する。

### 3.2 内部ブロック図
```mermaid
flowchart TD
    Contract["tier1_interface/system_memory.md (Tier1 契約: co_mem)"] -.->|realizes| Impl[runtime_memory: MemoryManagerImpl]
    Impl --> SysAlloc[system_allocator: 固定長アリーナ]
    Impl --> ShmAlloc[shm_allocator: 固定長アリーナ]
    SysAlloc --> KernelPool["Kernel Pool / Heap"]
    ShmAlloc --> SharedRegion["Shared Memory Pool"]
    Impl -.->|確保ロジックは委譲| RuntimeArena["runtime_loader.md: bump allocator"]
    Impl -.->|確保ロジックは委譲| JitCache["jit_runtime.md: 3-Bank JIT cache"]
```

## 4. 動的モデル

### 4.1 仮想予約と物理バック領域のマッピング、および共有メモリライフサイクル
<!-- traceability: {GLOBAL_Policy_Memory} {META_FaultIsolation} {OwnershipTransfer} {PageGranularPermissionIsolation} {VmmioShmDelegation} -->

[`system_memory.md`](docs/components/tier1_interface/system_memory.md) の 契約（所有権追跡・イベント通知インターフェース・ライフサイクルフェーズ）を、以下のとおり物理実装する。

#### 4.1.1 所有権追跡の物理実装
実行器、実行コンテキスト、Runtimeは、生成時に選んだアリーナを実行中に差し替えない。実行器とRuntimeは同じ所有アリーナを借用する。ロード済みモジュールの配置移動はメタデータの配置操作として初期化段階で完了する。

各メモリブロックは `memory-info.owner` で割り当て元 task-id を追跡する。`acquire-task-heap`/`acquire_slot`/`release-task-heap`/`release_slot` や `RAII`/`drop` による解放は、用途別に事前確保された独立パーティション（固定長アリーナ）から `shm_allocator`/`system_allocator` を用いて有界に切り出し、使用後にアリーナへ返却・合体する。

#### 4.1.2 共有メモリマッピングと仮想化リスナーへのコールバック委譲（物理実装）
<!-- traceability: {VmmioShmDelegation} {OwnerMismatchTrap} -->
物理メモリマネージャは、クリーンアーキテクチャ（依存性逆転の原則: DIP）に従い、特定の上位仮想化ハードウェア（vMMIO 等）の内部シンボルや特定の仮想アドレス体系（`0xE000_0000`）に直接依存しない。Tier 1 Interface の [`system_memory.md`](docs/components/tier1_interface/system_memory.md) が定義する `PageMappingCallbacks` の供給元を生成時に受け取る。所有する物理バック領域を供給元へ渡し、仮想化層（vMMIO コントローラ等）の通知先を生成時に確定する。

物理メモリマネージャはブロックごとに、先頭の仮想予約番号、物理バック領域の基点、所有者、実サイズを通知する。4KBはアドレス予約とアクセス判定の単位であり、4KB分の物理RAMを確保する意味ではない。所有者が変わる場合は `on_owner_changed` を発火し、仮想化層側は旧PTEをアンマップしてTLBエントリをフラッシュする。IPC Grant または取消しに伴う返還が `on_map_page` を発火した後に、仮想化層側が予約VPNを物理基点へ対応付ける。PTEは要求サイズを保持し、その範囲を超えるアクセスを拒否する。

#### 4.1.3 ページ単位権限分離仕様（Page-Granular Permission Isolation）
<!-- traceability: {META_FaultIsolation} -->
物理RAMの割当方法はプラットフォーム依存でTBDとする。FC=14仮想アドレス予約は物理バック領域の割当から独立する。`FB_PAGE_SIZE`はFC=14の仮想予約スロット幅であり、物理割当の粒度・最小量ではない。共有メモリの物理使用量は`FB_CONF_SHM_SIZE`の予算内で、要求されたサイズだけを確保する。 {PageGranularPermissionIsolation} <!-- definition: {PageGranularPermissionIsolation} --> {PageGranularPermissionIsolation}

1. **独立した仮想予約**: `allocate_shared(size)`はcurrent taskを所有者として認証し、1〜`FB_CONF_SHM_SIZE`バイトを受け付ける。確保時の基点と実サイズを Grant・claim・返還で維持する。物理配置の整列余白は共有範囲に含めない。ブロックごとに `ceil(size / FB_PAGE_SIZE)` 個の連続仮想スロットを予約するが、この予約は物理メモリ使用量へ加算しない。同じタスクのブロックも異なる仮想スロットを使う。物理領域やブロック枠の不足は割当て拒否とする。新規写像に必要な連続仮想予約と PTE の容量は [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 で事前に保証する。
2. **物理バック領域の計上**: 物理プールから消費するのは要求された`size`バイトだけであり、貸与中と回収待ちの合計を`FB_CONF_SHM_SIZE`以下に保つ。既存の空き区間から要求が収まる区間を選び、使用量の総和から割当て位置を決めない。物理基点は`FB_PAGE_SIZE`境界に揃える必要はなく、空き領域へ再利用可能に配置する。
3. **境界検査と所有権移譲**: 物理基点と実サイズはメモリ側で管理する。各ページの PTE はブロックの参照 ID とページ位置を持つ。最終ページの余白には [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) のゼロ読み出し・書き捨て規則を適用する。IPC Revoke では全ページの写像と TLB を失効させ、Grant では新所有者を確認して全ページを設定する。

##### 物理 SHM のオフセット割当て
<!-- traceability: {Shm_Allocator} {GLOBAL_StrictMemoryLimit} {DynamicMmap} -->

TS 参照実装は [offset_allocator.ts](experiments/tssim/src/tier1_core/offset_allocator.ts) の `OffsetAllocator` で物理 SHM 内のオフセットを選ぶ。実データはメモリマネージャが所有し、管理領域を [system_config.md](docs/components/tier1_core/system_config.md) §3.3.4 の予算に分ける。ブロックの管理枠がノード番号を保持する。IPC 移譲や取消しで物理領域を取り直さず、返却可能になってから一度だけ解放し、物理的に隣接する空き区間を結合する。FC=14 の仮想ページ予約は独立に行う。

空き区間の長さは下側、要求サイズは上側のサイズ区分に分類する。2 段のビットマップから要求を満たす最小の非空区分を選び、先頭ノードを使う。下位の区分に収まる区間があっても追加探索しない。候補がなければ貸与 ID の発行、物理領域の分割、写像通知の前に拒否する。例えば残り 47 B は 44 B の区分に入り、47 B の要求は 48 B の区分から探すので、この空きだけでは成功しない。区分の丸めは探索だけに適用し、成功時は要求分だけ切り出す。探索・分割・合体は定数時間であり、データのゼロ初期化時間は別途必要となる。

#### 4.1.4 共有メモリライフサイクルと権限遷移プロトコル（物理実装）
<!-- traceability: {OwnershipTransfer} {META_FaultIsolation} -->
[`system_memory.md`](docs/components/tier1_interface/system_memory.md) の ライフサイクルフェーズ遷移表に対応する、物理メモリマネージャ自身の動作を以下に示す。依存性逆転（DIP）の設計方針に従い、各フェーズでのページテーブル（PTE）更新・TLB フラッシュの実行は仮想化層（vMMIO コントローラ）の自律的な責務であり、本コンポーネントはライフサイクル通知の発火のみを行う。vMMIO 側の具体的な PTE/TLB 挙動は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) を正本とする。

| ステップ | フェーズ | 送信元(Task A) | 受信先(Task B) | 物理メモリマネージャの動作 |
| :---: | :--- | :--- | :--- | :--- |
| 1 | 確保 | 所有 (`TaskA`) | - | 4KB仮想予約を確保し、要求サイズ分の物理バック領域を割り当てて`owner=TaskA`を記録、マッピング通知を発火 |
| 2 | 書込 | 書込可能 | - | 正常アクセス（本コンポーネントの関与なし） |
| 3 | 送信開始 | **無効化** (ハンドル返却) | - | `owner` を in-flight 状態へ更新し、`on_owner_changed` を発火。登録済み仮想化層がアンマップ (Revoke) |
| 4 | メッセージ化 | - | - | スコープ: `RESOURCE` |
| 5 | ランデブー | サスペンド待機 | - | 送受信マッチング待ち (Rendezvous、IPC ルータの責務) |
| 6 | 認可・受信 | 待機解除 | 受信完了 | 受信タスクへのハンドオフ確約 |
| 7 | 所有権取得 | - | **所有** (`TaskB`) | `owner=TaskB` を記録し、`on_map_page` を発火。登録済み仮想化層がマップ (Grant) |
| 8 | 読出 | - | 読出可能 | 正常アクセス（本コンポーネントの関与なし） |
| 9 | 自動解放 | - | **解放** | 旧写像を無効化し、[system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.2 の再利用条件が成立した時点で仮想予約と物理領域を解放 |

- **非所有タスク操作の完全遮断 (`{NonOwnerAccessBlock}`)**: {NonOwnerAccessBlock} <!-- definition: {NonOwnerAccessBlock} --> `SharedBlock` APIは[system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.2 に従い、所有ビューの有効性、現行タスクとページ所有者を照合する。再移譲で所有者と番号が元に戻っても失効したビューの操作や解放を拒む。共有バック領域を直接返すAPIや、全ブロックの複製を暗黙に作るAPIは設けない。読み書きは操作ごとに所有権を検査する。ゲストのFC=14アクセスではマップ済みページの所有者不一致を`OWNER_MISMATCH`、未登録・Revoke済みページを`UNREGISTERED_PAGE`で拒絶する。具体的なvMMIO契約は `runtime_vmmio.md` を正本とする。
- **送信中ブロックの保護状態 {OwnershipRevokeBoundary}**: IPC Revoke で送信元の旧アドレスアクセスを遮断する。Grant では受信側にのみアクセス権を与え、`claim()` は付与済みの所有ビューを取得する。アクセス結果は未登録ページフォルト（`TRAP_UNREGISTERED_PAGE`）とする。

この境界により、TOCTOU競合と不正アクセスを構造的に排除する。遮断の具体的な実装（PTEアンマップ・TLB即時フラッシュ）は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) を正本とする。 <!-- definition: {OwnershipRevokeBoundary} -->
- **IPC 取消し**: [system_memory.md](docs/components/tier1_interface/system_memory.md) の終了時の返還・回収に従う。取引開始時の割当てと現在の割当ての同一性を確認し、同じ番号で再確保された別領域には作用させない。旧写像の復元は [runtime_vmmio.md](docs/components/tier2_runtime/runtime_vmmio.md) に従う。

## 5. インターフェース定義

### 5.1 インターフェース実装
[`system_memory.md`](docs/components/tier1_interface/system_memory.md) のインターフェース設計節で定義された公開APIを、以下のアロケータ群を用いて実現する。

- 起動時初期化: `system_allocator`/`shm_allocator` それぞれに対応する固定長プールを初期化する（`system_config.md` の `FB_CONF_*` 静的構成に基づく）。
- `host-alloc`/`host-free`: `system_allocator` 上で有界レイテンシの動的確保・個別解放を行う（ホスト用ヒープ）。
- `acquire-task-heap`/`release-task-heap`/`acquire_slot`/`release_slot`: `system_allocator` 上で固定長パーティション・型付きスロットを貸与・返却する（タスクヒープ）。
- `allocate-shared`/`claim`/`release`: `shm_allocator` 上で可変長 `shared_block` を切り出し、RAII による返却後、再利用可能になった領域を空きに戻す（共有メモリ用ヒープ）。
- `acquire-runtime-arena`/`bump-alloc`/`reset-runtime-arena`/`release-runtime-arena`: `{Runtime_BumpAllocator}`（[`runtime_loader.md`](docs/components/tier2_runtime/runtime_loader.md) 正本）へ委譲する（ランタイム用バンプアロケータ）。
- `acquire-jit-cache`: 対象プラットフォームのコードキャッシュ領域へ対応する固定長ハンドル（ARMv8-Mの物理割当とMPU方式はTBD）を返す。バンク分割・世代交代は `jit_runtime` が管轄する（JITキャッシュアロケータ）。

## 6. 制約達成の方策

<!-- traceability: {GLOBAL_Policy_Memory} {GLOBAL_StrictMemoryLimit} {WasmPageAlignment} {META_BumpAllocator} {META_FaultIsolation} {OneRuntimeOneGuest} {Runtime_BumpAllocator} {System_Allocator} {Shm_Allocator} -->

### 6.1 性能制約と不変条件
<!-- traceability: {META_BumpAllocator} {WasmPageAlignment} -->
- **目標**: `system_memory.md` が要求する決定論的 $O(1)$ または有界 $O(\log n)$ のメモリ割り当て・解放および高速な境界判定を実現する。
- **方策**:
  - 新規貸与の所要時間には割当て管理のほか、実サイズ B バイトのゼロクリアに要する O(B) が加わる。上限はタスクヒープの構成サイズまたは SHM 容量で決まる。全域の書込みに比例するコストを含めて定数時間とは見積もらない。初期化済みバイトを追跡する追加の管理領域は持たない。
  - `META_BumpAllocator`: 固定長パーティションおよび型付きプールスロットによる断片化なき高速貸与。
  - `{Runtime_BumpAllocator}`: 1ランタイム1ゲストのモデルにおいて、各ランタイムに固定長データパーティションを一括貸与する。コンテナストレージはこのアリーナから順次切り出す。ランタイム破棄時に個別モジュールの破棄を行わず、$O(1)$ でアリーナ全体を回収する。JIT コードキャッシュ（3-Bank）の物理分離・保護方式はARMv8-MでTBDとする。
  - `{System_Allocator}`: システム層のコンテナストレージ向けに、固定長システムヒープアリーナを dlmalloc で運用する。動的な登録・破棄に対応し、$O(\log n)$ の有界レイテンシで個別解放と自動合体を提供する。
  - `{Shm_Allocator}`: 共有メモリ用の固定長アリーナを dlmalloc で運用する。隣接する空き区間の自動合体により、長時間の通信下でも断片化を最小化する。
  - `WasmPageAlignment`: ゲスト線形メモリの境界検査はWASMページ意味論に従う。ARMv8-Mの物理配置とMPU境界との整合方法はTBDとする。

### 6.2 メモリ制約と方策
<!-- traceability: {GLOBAL_StrictMemoryLimit} {GLOBAL_IndependentHeap} {OneRuntimeOneGuest} {System_Allocator} {Shm_Allocator} -->
- **目標**: 総メモリ消費を有界化し、タスク間のヒープ干渉を完全に防止。
- **方策**:
  - `{GLOBAL_StrictMemoryLimit}`: システム全体の総割当量をコンパイル時定数 `FB_CONF_MEMORY_POOL_SIZE` 以内に厳格制限。
  - `{GLOBAL_IndependentHeap}` / `{OneRuntimeOneGuest}`: 各タスク・各ランタイムに独立した静的パーティション（アリーナ）を割り当て、ヒープ干渉を物理的に排除する。共有メモリは4KB仮想予約スロット単位で所有者を分離し、物理バック領域は要求バイト数だけ消費する。
  - `{System_Allocator}` / `{Shm_Allocator}`: Runtime、Kernel、Subsystemの各ヒープ容量を `FB_CONF_RUNTIME_HEAP_SIZE`、`FB_CONF_KERNEL_HEAP_SIZE`、`FB_CONF_SUBSYS_HEAP_SIZE` でコンパイル時静的確定し、共有メモリ容量は `FB_CONF_SHM_SIZE` で定める。無制限な動的拡張（OS からの再確保）を禁止。

### 6.3 安全性制約と方策
<!-- traceability: {META_FaultIsolation} {PageGranularPermissionIsolation} -->
- **目標**: 所有権契約および仮想マッピングの検査による不正アクセス・二重解放の検出。
- **方策**:
  - `{PageGranularPermissionIsolation}`: FC=14の4KB仮想予約スロット単位で所有権を分離し、異種タスクの同一スロット共有を禁止する。物理バック領域は要求バイト数だけを消費する。
  - `{META_FaultIsolation}`: 非所有タスクからの操作をソフトウェア契約で拒絶する。物理的なアクセス遮断機構はプラットフォーム仕様が確定するまで定めない。

### 6.4 ハードウェアメモリ保護とW^Xの物理実装（ARMv8-M: TBD）
<!-- traceability: {META_FaultIsolation} -->

ARMv8-Mで用いるメモリ保護機構、物理領域数・配置・属性、コードキャッシュ領域の物理アドレス、パッチ中と実行中の保護属性、命令キャッシュ同期、必要なメモリバリアはすべてTBDとする。

W^Xの抽象不変条件は別途定義する。ARMv8-Mで採用する保護方策と実機での達成方法は対象確定後に設計する（TBD）。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
- **新規貸与の初期値**。[MemoryIsolation.lean](experiments/lean4/Fireball/MemoryIsolation.lean) の `clear_exact` と `outside_unchanged` は指定区間だけのゼロ初期化を示す。`zero_refines_fresh` と `cleared_isolated` は任意の有限な読書き列について、公開後の観測が初期値 0 の抽象契約に一致し、旧内容に依存しないことを示す。`handoff_preserves` は同一割当ての移譲で内容を保つことを示す。対象区間の選択と公開順序は TEST-MEM-35 で照合する。
- **タスクヒープの分離**。各 VM スロットの貸与台帳が同時に保持する TCB は高々一つとする。[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `VmHeap.live_tasks_disjoint` は TCB 配置の単射性と整列後の累積和から、異なる実行中タスクに貸与された区間の非重複を示す。`VmHeap.pool_bound` は 8 バイト整列の構成で共有領域の予約を含めた容量条件を検証する。実行実体の切替と旧参照の失効は別途検査する。
- **仮想予約スロットの所有権分離**: 4KB仮想予約スロット内に異なる所有者のブロックが共存しないこと（`TEST-MEM-14`, `{PageGranularPermissionIsolation}`）。分離所有権不変条件は Lean 4 で証明する。
- **非所有者アクセストラップ**: 所有権未取得（未マッピング）スロットへのアクセスが `TRAP_UNREGISTERED_PAGE` で拒絶されること（`TEST-MEM-16`, `{NonOwnerAccessBlock}`）。
- **移譲済みハンドルの失効**: 所有権移譲後に送信側が保持する古い `SharedBlock` ハンドルでアクセスできないこと（`{NonOwnerAccessBlock}`）。
- **転送の完了性**: 共有メモリ層は相手タスクの到達を保証しない。`s_in_flight`から無期限に待機する経路が存在するため、転送完了は受信側到達・回復処理を環境条件とする上位契約で検証する。
- **抽象W^X不変条件**: 書込可能状態と実行可能状態を同時に許可しない抽象状態遷移と3面バンク回転の契約は `jit_compiler` と `jit_runtime` を参照する。ARMv8-Mの物理保護方式と実機受け入れ条件はTBDである。

### 7.2 テスト仕様書との連携
本コンポーネントのテストケースIDを示す。

- `TEST-MEM-06`, `TEST-MEM-07`, `TEST-MEM-10b`
- `TEST-MEM-14..TEST-MEM-16`
- `TEST-MEM-33..TEST-MEM-34`
- `TEST-MEM-36..TEST-MEM-43`

[runtime_memory_concept.py](docs/components/tier2_runtime/concepts/runtime_memory_concept.py) では [LoanPool.lean](experiments/lean4/Fireball/LoanPool.lean) の区間分割を、予約済み領域とその間の空き区間で表現する。先頭から要求を収容できる最初の空きを探し、仮想ページ番号は独立に選ぶ。`pin` と `finish` は旧領域に作用し得る処理の開始と終了を試験で表す。概念モデルでは参照を明示的に登録するため、製品経路での登録漏れや並行実行時の同期は別途検証する。

TS と Python の参照実装は SHM の物理領域をバイト単位で分割し、返却時も同じ要求サイズを使う。タスクヒープの整列条件は SHM に適用しない。FORMAL-MEM-06 の `Offset` はサイズ区分による受理条件、拒否時の状態保存、成功・返却・合体時の容量を扱う。Python の先頭からの探索と TS のサイズ区分探索では、選択位置や確保の成否が異なり得る。TS の区分選択、非整列の物理基点での読書き、隣接ブロックの保護は TEST-MEM-42 で照合する。

TS の同期構成は [LoanPool.lean](experiments/lean4/Fireball/LoanPool.lean) の `Sync` で扱う。SHM への個々のアクセスは [os_coos.md](docs/components/tier1_core/os_coos.md) §4.1 の逐次実行区間内で完了する。ゲストの複数命令にまたがる書込みの途中でも yield は起こり得る。yield 自体は貸与を変更しない。IPC の Revoke で旧写像を失効させ、Grant または取消しによる返還時に同じ割当てへ新しい写像を発行する。

TS の [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts) では、割当てごとに現在の所有ビューと IPC 移譲を照合する参照を各一つまで保持する。確保時と `claimShared` 成功時に新しい不変オブジェクトを発行する。所有者が確定していてビューが未発行なら Grant 後の初回取得が可能である。所有ビューの参照・返却では COOS の現在タスクと台帳の所有者の一致、発行したオブジェクトとの同一性を調べる。移譲操作は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §7.2 のルータだけに渡し、Grant 先は同じ COOS の現在タスクから得る。Revoke と返却では通知前にその参照を外す。履歴や参照カウンタは持たない。

TS の SHM ハンドルは下位 16 bit にブロック枠、上位 16 bit に貸与 ID を持ち、最上位ビットが立つ場合も符号なし 32 bit 値として扱う。旧ビューの照合に世代カウンタは使わない。IPC の数値は現在の貸与を選ぶ。ルータが全件の検査を終えてから移譲するため、所有ビューを明示取得しないゲストも応答できる。配送と取消しは受理時の移譲に結び付け、同じ割当てを再移譲しても以前の要求から操作させない。FORMAL-MEM-09 の前提と数値の周回は TEST-MEM-34 で確認する。

TS は写像の有効性を発行ごとの同一性で判定する。返却時は通知より先に旧写像を失効させ、同期的な写像解除の完了後に領域と番号を解放する。アクセス完了後に物理領域へ作用できる一時参照が残らないことが即時回収の前提となる。遅延操作を含む一般構成には [system_memory.md](docs/components/tier1_interface/system_memory.md) §4.1.2 の回収待ち条件を適用する。

検証手順と期待結果は[`runtime_memory_test_spec.md`](docs/qa/tier2_runtime/runtime_memory_test_spec.md)に記載する。同書では、本書で定義する実装上の注意点を検証する。

## 8. 設計判断と参考実装

### 8.1 設計判断 (ADR)

このコンポーネントはページ権限分離ADRに従う。公開API設計に関する `ADR-MEM-02` / `ADR-MEM-03` は契約側 [`system_memory.md`](docs/components/tier1_interface/system_memory.md) を正本とする。

#### ADR-RMEM-01: ページ単位の権限分離 (2026-09-02)

  - **背景**: FC=14の仮想予約は4KBスロットで管理する。1スロット内に複数所有者のブロックを混在させると、ソフトウェア上の所有権分離が破綻する。ハードウェアのマッピング粒度と権限制御方式はプラットフォーム依存でTBDとする。
  - **選択肢と評価**:
    - 案1: 単一ページ内に複数タスクのスロットを混在させ、ソフトウェアで領域ごとの境界と所有者を管理する。ページ索引だけで所有者を確定できず、追加の区間情報と検査が必要になる。
    - 案2: ブロックごとに必要数の連続した4KB仮想予約スロットを割り当て、物理バック領域は要求サイズ分だけ確保する。仮想スロットのPTEと実サイズ境界によりタスク間隔離を担保する。
  - **結論**: 案2を採用する。
  - **理由**: `{META_FaultIsolation}`に従い、仮想スロットの所有者と実サイズ境界を一意に判定するため。現行参照構成のソフトウェアPTEは`owner_id`を保持し、現在タスクIDを照合する。所有権変更・Revokeでは登録と対応するvMMIOキャッシュを無効化し、未登録ページとして遮断する。物理PTEやハードウェアTLBによる隔離はこの決定から保証せず、ARMv8-Mの保護方式はTBDとする。

### 8.2 参考実装リスト
なし
