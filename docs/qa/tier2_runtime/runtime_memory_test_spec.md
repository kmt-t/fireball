# メモリマネージャ 物理実装 テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md)（契約は [`system_memory.md`](docs/components/tier1_interface/system_memory.md) を正本とする）
参照実装は [memory.ts](experiments/tssim/src/tier2_runtime/memory.ts)。

`system_allocator`/`shm_allocator` のソフトウェア契約、共有ブロック所有権、および vMMIO PTE/TLB 通知を検証する。ARMv8-MのMPU/W^X物理実装はTBDであり、この仕様書の受け入れ対象に含めない。契約レベルの公開API振る舞い（TEST-MEM-01..TEST-MEM-13）は [`system_memory_test_spec.md`](docs/qa/tier1_interface/system_memory_test_spec.md) の責務とする。

## 2. テストケース一覧
<!-- traceability: {MemoryIsolation} {System_Allocator} {Shm_Allocator} {PageGranularPermissionIsolation} -->

### 新規貸与時の初期化

[system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md) の TEST-MEM-35 を [MemoryIsolation.lean](experiments/lean4/Fireball/Foundation/MemoryIsolation.lean) と [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) で照合する。旧値は 0x11 と 0x55 を使う。タスクヒープと SHM の初回読取りが全域 0 で、一部を書き換えた後も他のバイトは 0 を保つことを確認する。TS では分割・合体後を含めて SHM の写像通知時点で確認し、隣接領域と IPC 移譲・取消し時の内容も照合する。

### ページ単位権限分離の物理実装
<!-- traceability: {PageGranularPermissionIsolation} {VmmioShmDelegation} {MemoryIsolation} {OwnershipRevokeBoundary} {ResourceLifecycle} {StateConsistency} {GLOBAL_Policy_Memory} {UnifiedAccessModel} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-MEM-06 | ゲスト RAM 基点の 64 KiB 整列 | 配置候補のアドレス | 0x10000 と 0x11000 をページ番号に変換する | 整列した前者だけがページ 1 として受理される | [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) の `AddressSpace.guest_page_exact` と直後の `guestPageBase` の具体例。配置条件を判定し、実機の割当ては対象外 |
| TEST-MEM-07 | 共有ブロック確保時のvMMIO PTE登録 | 初期化済みメモリマネージャと共有メモリ要求 | 512バイトの共有ブロックを確保し、割当ページの登録状態を確認する | 確保に成功し、対応するvMMIO PTEが登録済みとなる | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| TEST-MEM-14 | 4KB仮想予約スロットの所有権分離 | タスク1とタスク2が`allocate-shared`実行（6000B の複数ページ例を含む） | 割り当てられた`page_idx`を比較 | 各ブロックは重ならない連続 4KB 仮想予約スロットを必要数占有し、物理SHMバイト予算は要求サイズ分だけ増える | 「4KB仮想予約と可変長物理バック領域」 |
| TEST-MEM-15 | vMMIO FC=14マッピングとTLBフラッシュ連動 | 共有メモリ操作 | `allocate_shared` → IPC Revoke → Grant → `claim` → `drop` を実行 | vMMIO FC=14 PTEのマップ／アンマップと連動して対応VPNのTLBスロットが即座にフラッシュされる | 「共有メモリマッピングと仮想化リスナーへのコールバック委譲」 |
| TEST-MEM-16 | 他タスク所有SHMページへのvMMIOアクセス遮断 | タスク1がSHM確保しPTEがマップ済み | タスク2のコンテキストで同じページへvMMIOアクセス | `OWNER_MISMATCH`により拒絶される。Revoke後にPTEがない場合は`UNREGISTERED_PAGE`となる | runtime_vmmio.md |
| TEST-MEM-34 | 同一主体・同一番号での再貸与 | 旧所有ビューと IPC 要求を保持する | 世代なしの A→B→A、TS の同一割当てでの往復と返却後の再確保で同じ番号に戻す。Grant 前後の取得、複製レコードと旧ビューでの参照・返却、旧要求の配送・返信・取消しと、ゲストメモリに残した数値を使う IPC 往復を試す | Grant 後に一度だけ取得できる。同じ番号で新しい貸与を選べても、旧ビューと旧要求では操作できない。現ビューで内容を確認し返却できる | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts)、[ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts)、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-MEM-10b | 送信中共有ブロックのPTE/TLB遮断とGrant 再マッピング | IPC が Revoke を実行 | 送信中にアクセスし、受信タスクが`claim()` | 送信中は旧PTE/TLBが無効化され、Grant で受信側へ再マッピングされ、claim 前に写像がある | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| TEST-MEM-33 | 受信者終了時の写像復元 | 送信者の旧写像を無効化済み | 配送先確定後、受信前後の各時点で COOS から受信者を終了する。旧アドレスを別用途に使った場合も試す | 送信者の再実行前に所有権が戻る。旧アドレスで元の値を読める。競合時は別用途の値を保持し復元失敗を通知する | [ipc_transaction.test.ts](experiments/tssim/tests/ipc_transaction.test.ts) |
| TEST-MEM-36 | 残存参照と再貸与 | FORMAL-MEM-04〜06 の 192 B の例 | A の返却後に参照取得と再貸与を試す。完了通知を重複させ、最後の参照が外れた後で C を確保し B を解放する | A の写像は返却時に消える。重複通知で回収は進まない。C は A の跡地と枠番号を使い、B の解放後もアクセスできる | `finish_once`、[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| TEST-MEM-37 | 断片化・分割・合体 | 192 B に 64 B の領域を三つ確保 | 両端を返却して 96 B を要求する。先頭に 32 B を確保し中央を返却して 160 B を要求する | 最初の要求は既存領域・写像・容量を保ったまま拒否する。次の 160 B は先頭から 32 B の位置に確保できる | [offset_allocator.test.ts](experiments/tssim/tests/offset_allocator.test.ts) |
| TEST-MEM-38 | IPC 移譲後の回収待ち | 参照を保持して移譲し、受信者が返却する | 別の空き領域がある状態で同じ枠を要求し、最後の処理が完了した後に再び要求する | 物理容量が残っても回収待ちの番号は使えない。最後の参照が外れると同じ番号を利用できる | `slot_reserved`、`transfer_pending` |
| TEST-MEM-39 | 確保単位の共有 | 1 ブロックを確保 | Revoke、Grant、claim、返却で実サイズ・物理基点・各 PTE を確認する | 全ページが同一の参照 ID を持ち、移譲後も基点と実サイズを保持する。パディングは共有範囲に含めず、返却で全ページを解除する | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| TEST-MEM-40 | 同期操作の終了と旧写像の失効 | 2 ページの割当てで別の変換表にも旧写像を保持する | 返却、タスク終了、返還先のない取消し後に同一所有者・同一番号で再確保する。IPC の返還、転送先の例外、ドライバからの再入による再確保も試す | 解除通知時には旧写像が無効である。再確保後の旧写像と旧復元処理は作用しない。返還では元の権限と内容を保つ。転送関数は再使用できない。再入で貸与が変わると転送前に assert し、新しい領域とデバイスの値を保つ | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) |
| TEST-MEM-41 | yield と所有権移譲の区別 | TS のインタープリタと JIT で SHM へ反復書込みする | ループの自動 yield ごとに両タスクのアクセス可否を調べ、完了後に明示的に移譲する | 中断時も所有者だけが途中の値を読める。Revoke で写像が消え、Grant 後は受信者が最終値を読み送信者の書込みは拒否される | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-MEM-42 | SHM の要求バイト数と物理消費量 | 9、64、1024 バイトのプールに空き枠を確保 | それぞれ 1＋8、20＋44、64＋960 バイトに分け、さらに 1 バイトを要求する。TS では先行ブロックの末尾から余白にまたがる書込みを試す。両方を返却して全域を再確保する | 後続ブロックは先行ブロックの直後から始まる。追加要求は拒否され、後続ブロックの値は変わらない。再確保した領域は元の基点から始まり、旧値を読めない | [containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts)、FORMAL-MEM-06 |
| TEST-MEM-43 | SHM の実行主体 | 1 枠のプールと 2 タスクを用意する | 主体なしで確保を試し、A が全域を確保する。主体なしと B で参照・移譲・返却を試す。B への Grant 後に主体なしと A で取得を試す | 拒否後も初回確保の枠と貸与 ID、A の写像、B の取得権がそれぞれ保たれる。B は取得して返却できる | [scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) |

TEST-MEM-42 の TS 固有の探索条件は [offset_allocator.test.ts](experiments/tssim/tests/offset_allocator.test.ts) で確認する。64 B から 17 B を確保し、47 B の要求を拒否した後、44 B と 3 B を確保する。既存の内容・写像通知・次の貸与 ID・枠番号を確認し、両側の空きと合体して全域を再利用する。断片化した配置ではバイト単位の使用表から空き区間を列挙し、選ばれた位置が最小の適合区分に属するか照合する。

### ARMv8-M物理メモリ保護（TBD）

物理メモリ保護機構、領域配置、実行可能メモリの権限遷移、命令キャッシュ同期、実機受け入れ条件はすべてTBDであり、本書ではテスト期待値を定めない。

### 実装上の注意点に対応する検証
<!-- traceability: {OwnerMismatchTrap} {PageGranularPermissionIsolation} {NonOwnerAccessBlock} {OwnershipRevokeBoundary} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {PageGranularPermissionIsolation} | 4KB仮想予約と物理SHM予算の分離 | タスクAとタスクBが共有メモリブロックを要求 | `page_idx`、物理基点、実サイズ、`shm_allocated_bytes`を検証 | 異なるブロックは異なる4KB仮想予約スロットを使い、物理バック領域は要求サイズだけを消費する。4KBの仮想予約自体は4KB物理RAMの消費として計上しない | [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) {PageGranularPermissionIsolation} |
| {NonOwnerAccessBlock} | ハンドル所有者と現在タスクの一致、および移譲後の失効 | タスクAが共有ブロックを所有し、タスクBも登録済み | タスクBからAのハンドルAPIを試し、さらにAがRESOURCE用にRevokeした古いハンドルをGrant後にも試す | 非所有タスクと失効した所有ビューによる読み書きを拒否する。受信側の内容は不正な操作で変更されない | [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) {OwnershipTransfer} |
| {OwnershipRevokeBoundary} | 送信中のアクセス遮断 | IPC が Revoke を実行 | 送信中ブロックに対する送受信双方からのアクセスを試行 | vMMIO から PTE がアンマップされ、TLB が即時破棄されるため、双方とも`UNREGISTERED_PAGE`で遮断される。終了時の写像は TEST-MEM-33 で検査する。 | [`runtime_memory.md`](docs/components/tier2_runtime/runtime_memory.md) {OwnershipTransfer} |

## 3. テスト検証実績と網羅状況

[scheduler_memory.test.ts](experiments/tssim/tests/scheduler_memory.test.ts) は VM ごとの固定長、所有者、返却と再起動、SHM の取得と新規貸与を検査する。[containers_vmmio_loader.test.ts](experiments/tssim/tests/containers_vmmio_loader.test.ts) は TEST-MEM-07・10b・14〜16・39 で初期登録、移譲中の遮断、claim 前の再登録、隣接ブロックを含めた解除範囲を照合する。[config_observability_virq.test.ts](experiments/tssim/tests/config_observability_virq.test.ts) では SHM 4 枠、HAL、物理資源を同時に使用する。

TEST-MEM-36・38 の回収待ちは [LoanPool.lean](experiments/lean4/Fireball/Tier1/Interface/LoanPool.lean) で検証する。192 B の例と `retiring_next`、`finish_once`、`transfer_pending` で残存処理のある返却、重複通知、移譲後の枠の保留を扱う。同期構成は `Sync.no_pending` と `Sync.immediate_return` に従い、TS では返却直後の再利用と隣接ブロックの保持を照合する。TEST-MEM-37 は同じサイズ区分の空きを末尾、先頭の順に返却して先頭側の分割を観測する。

```sh
cd experiments/tssim
node --test tests/scheduler_memory.test.ts tests/offset_allocator.test.ts tests/containers_vmmio_loader.test.ts tests/config_observability_virq.test.ts tests/ipc_transaction.test.ts tests/tier2_runtime.test.ts
```

## 4. 未検証・スコープ外

- TEST-MEM-06 は [AddressSpace.lean](experiments/lean4/Fireball/Tier2/Memory/AddressSpace.lean) で配置条件を検査する。TS の WebAssembly.Memory の物理基点、ARMv8-M の物理保護と実機の領域配置は未検証である。
- TS の同期構成には返却後も物理領域を操作する処理がない。非同期実装での完了通知の識別と登録漏れは別途確認する。
- 公開 API の契約は [system_memory_test_spec.md](docs/qa/tier1_interface/system_memory_test_spec.md) に従う。
