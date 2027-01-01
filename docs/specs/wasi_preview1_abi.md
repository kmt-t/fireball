# WASI Preview 1 ABI 物理仕様書 (Supported WASI Preview 1 ABI)

## 0. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本仕様書は **Tier 3（横串物理仕様・具象カタログ: Cross-cutting Physical Specs & Catalogs）** に分類される。分類の正本は [`document_structure.md`](docs/architecture/document_structure.md) である。WASI 0.1p ABI はゲスト側アダプタ `libfireball` が使う物理仕様として `docs/specs/` に置く。

ネイティブ実行基盤の WASI 0.3p / Component Model は、汎用機構で実現する。専用の WIT リソース型は使わず、URI Resolver、HAL バッファプール、IPC コマンド ID を組み合わせる。公開契約は Tier 3 の [`interface_wit.md`](docs/components/tier3_platform/interface_wit.md) を正本とする。HAL 操作は Tier 2 の [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md)、ゲスト側変換は Tier 3 の `libfireball` 仕様を正本とする。

## 1. 概要と基本思想
<!-- traceability: {TypeSafeMessaging} {META_ZeroCostAbstraction} -->
本仕様書は、Fireball Hypervisor が WASM ゲストアプリケーションに対して提供するインターフェースの正本である。
対象は **WASI Preview 1 (`wasi_snapshot_preview1`, WASI 0.1p)** である。
物理 ABI マッピング、サポート API セット、およびエラーコード規約を定義する。

Fireball ではネイティブなシステム基盤として **WASI 0.3 Preview (WASI 0.3p / HAL)** を採用しており、本 WASI Preview 1 ABI は、Tier 3 の `libfireball` が公開HAL IFへ変換するゲスト側アダプタの入力仕様である。これにより、既存の WASI 0.1p 向けコンパイル済みバイナリとの互換性を提供する。

---

## 2. WASI 型定義と物理レイアウト (WASI Type Vocabulary)
<!-- traceability: {Wasm32Only} -->

WASI 32-bit (wasm32) における物理データ型およびメモリレイアウト：

| WASI 型名 | C/C++ 物理型 | バイト幅 | 説明 |
| :--- | :--- | :--- | :--- |
| `__wasi_size_t` | `uint32_t` | 4 bytes | メモリサイズ・バイト長 |
| `__wasi_errno_t` | `uint16_t` | 2 bytes | 戻り値エラーコード (0 = `SUCCESS`) |
| `__wasi_fd_t` | `int32_t` | 4 bytes | ファイル記述子 (0=stdin, 1=stdout, 2=stderr) |
| `__wasi_clockid_t` | `uint32_t` | 4 bytes | クロック種別 (0=REALTIME, 1=MONOTONIC) |
| `__wasi_timestamp_t` | `uint64_t` | 8 bytes | ナノ秒単位のタイムスタンプ |
| `__wasi_ciovec_t` | `struct { uint32_t buf; uint32_t buf_len; }` | 8 bytes | 出力用バッファ記述子（Scatter/Gather I/O） |
| `__wasi_iovec_t` | `struct { uint32_t buf; uint32_t buf_len; }` | 8 bytes | 入力用バッファ記述子 |
| `__wasi_exitcode_t` | `uint32_t` | 4 bytes | プロセス終了コード |

### 2.1. 本プロジェクトで使用する errno 値

システムコールのエラー値は WASI Preview 1 の `__wasi_errno_t` に従う。現在の実装で使用する値は次のとおりである。

| 名前 | 値 | 用途 |
| :--- | ---: | :--- |
| `SUCCESS` | 0 | 成功 |
| `ACCES` | 2 | vMMIO / 権限・所有者違反（システムコール） |
| `AGAIN` | 6 | データ未着（再試行可） |
| `BADF` | 8 | 無効・クローズ済みのハンドル / FD |
| `BUSY` | 10 | リソース競合・実行中操作と衝突 |
| `CANCELED` | 11 | IPC 操作の取消し |
| `FAULT` | 21 | ゲストメモリ範囲外 |
| `INVAL` | 28 | 不正な引数・設定値・クロック ID |
| `IO` | 29 | I/O 失敗（WASI 標準予備） |
| `MSGSIZE` | 35 | メッセージ上限超過 |
| `NOENT` | 44 | 対象未登録 |
| `NOMEM` | 48 | メモリ確保失敗（WASI 標準予備） |
| `NOSPC` | 51 | 固定長の仮想ファイルに書込み余地がない |
| `NOSYS` | 52 | 未実装システムコール |
| `NOTRECOVERABLE` | 56 | IPC ローン回復失敗等の回復不能状態 |
| `NOTSUP` | 58 | 非サポート操作 / RTC 非搭載時の REALTIME |
| `PERM` | 63 | RBAC / 実行ロール権限拒否 |
| `SPIPE` | 70 | シーク不可（パイプ/ストリーム） |
| `NOTCAPABLE` | 76 | capability 権限不足 |

---

## 3. WASI Preview 1 サポート API マトリクス

### 3.1 文字入出力 & ストリーム API (I/O & Streams)
<!-- traceability: {TypeSafeMessaging} {MemoryBoundaryCheck} {WASI_Implementation} {OneRuntimeOneGuest} -->

標準 fd (0..2) はゲスト生成時にすべて有効とする。以下の `fd_*` 操作では、閉じた標準 fd に対してゲスト RAM の検査、権限判定、HAL 貸与、デバイス操作に先立ち `BADF` (8) を返す。ゲスト内で番号は再割り当てしない。

標準 fd 以外の操作は任意のファイルバックエンドに委譲する。未搭載時は `BADF` を返す。以下の仮想ファイルの動作は [platform_driver.md](docs/components/tier3_platform/platform_driver.md) §2.2 のホスト評価構成に適用する。

未貸与・close 済みは `BADF`、許可されていない読み書きは `NOTCAPABLE` とし、ゲスト RAM の検査より先に判定する。読み書きは [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.2.1 の全件検査後に転送する。通常の読み書きは現在位置から開始し、実転送量だけ現在位置を進める。位置指定の読み書きはファイル先頭からの符号なし 64 ビットの絶対位置を使い、全要素を通じて転送位置だけを進める。ファイル長を超える指定は iovec 検査前に `INVAL` とする。`fd_tell`、`fd_pread`、`fd_pwrite` は短い転送を含め、常に現在位置を保持する。要求長 0 と末尾での読み取りは 0 バイト成功。空きが足りない書き込みは入る分だけ成功し、正の要求で空きが 0 なら `NOSPC`。失敗時は位置、内容、出力欄を変更しない。パス指定やホスト OS の fd 番号によるファイル取得は提供しない。

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`fd_write`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nwritten: ptr) -> errno_t` | `fd=1`: `libfireball` が `get-interface`、HALバッファ、`stream-write`へ変換する。<br>`fd=2`: iovec テーブルと `nwritten` の全件検証後、要求総長が 0 なら `write_raw` を呼ばずに `nwritten=0`・`SUCCESS` を返し、正の要求だけ Tier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` で生バイト同期出力する（辞書ロガー・HAL stdout 非経由）。<br>`fd>=3` は上記の仮想ファイルへ委譲。 | `SUCCESS` (0)<br>`AGAIN` (6: `fd=1` の HAL バッファ占有)<br>`BADF` (8: 不正・閉じた FD)<br>`FAULT` (21: メモリ境界外)<br>`NOSPC` (51: `fd>=3` 満杯)<br>`NOTCAPABLE` (76: `fd>=3` 書込み権限なし) |
| **`fd_read`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nread: ptr) -> errno_t` | `fd=0`: プラットフォーム実装（HAL `stream-read` 等）へ委譲する。HAL 貸与と全件検査の成功後、要求長の総和が 0 なら入力を消費せず `SUCCESS` (0)・`nread=0`。正の要求に対しては、1 バイト以上読めたら短い転送でも成功し、実転送量を返す。0 バイトで EOF なら `SUCCESS`・`nread=0`、EOF に達しておらず未着なら `AGAIN` (6) を返す。`AGAIN` では `nread` を含むゲスト RAM を変更しない。<br>`fd>=3` は上記の仮想ファイルへ委譲。 | `SUCCESS` (0: 正常読込またはEOF)<br>`AGAIN` (6: データ未着・HALバッファ占有)<br>`BADF` (8)<br>`FAULT` (21、標準入力・仮想ファイルとも非空の入力先と記述子表の重複を含む)<br>`NOTCAPABLE` (76) |
| **`fd_close`** | `(fd: fd_t) -> errno_t` | 仮想ファイルは対象 fd の貸与のみ終了する。有効な標準 fd はゲスト側の対象だけを無効化して成功する。再 close は `BADF`。HAL と printk は閉じない。 | `SUCCESS` (0)<br>`BADF` (8) |
| **`fd_seek`** | `(fd: fd_t, offset: int64, whence: uint8, newoffset: ptr) -> errno_t` | 有効な標準 fd は `SPIPE`。仮想ファイルは SET (0)、CUR (1)、END (2) を先頭、現在位置、末尾として符号付き offset を加算し、0 以上ファイル長以下なら新位置を u64 リトルエンディアンで格納する。不正な基準・位置は `INVAL`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21)<br>`INVAL` (28)<br>`SPIPE` (70) |
| **`fd_tell`** | `(fd: fd_t, offset: ptr) -> errno_t` | `FD_TELL` により現在位置を u64 リトルエンディアンで格納する。有効な標準 fd は `SPIPE`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21)<br>`SPIPE` (70) |
| **`fd_pread`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, offset: uint64, nread: ptr) -> errno_t` | `FD_SEEK` と `FD_READ` を持つ仮想ファイルから位置指定で読み取る。有効な標準 fd は `SPIPE`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21)<br>`INVAL` (28)<br>`SPIPE` (70)<br>`NOTCAPABLE` (76) |
| **`fd_pwrite`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, offset: uint64, nwritten: ptr) -> errno_t` | `FD_SEEK` と `FD_WRITE` を持つ仮想ファイルへ位置指定で書き込む。有効な標準 fd は `SPIPE`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21)<br>`INVAL` (28)<br>`NOSPC` (51)<br>`SPIPE` (70)<br>`NOTCAPABLE` (76) |
| **`fd_fdstat_get`**| `(fd: fd_t, stat: ptr) -> errno_t` | `fd=0..2` は `FILETYPE_CHARACTER_DEVICE`。Fireball は標準入力の `fs_flags` を `FDFLAG_NONBLOCK` (4)、`fs_rights_base` を `FD_READ` (2) に固定する。標準出力・標準エラーは `fs_flags=0`、`fs_rights_base=FD_WRITE` (64) に固定する。仮想ファイルは `REGULAR_FILE` (4)、フラグ 0、基本権限は `FD_SEEK` とそれに伴う `FD_TELL` および付与された読み書き権限とする。いずれも `fs_rights_inheriting=0`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21) |
| **`fd_fdstat_set_flags`**| `(fd: fd_t, flags: uint16) -> errno_t` | 標準 fd と仮想ファイルには `FD_FDSTAT_SET_FLAGS` 権限を付与しない。解除・同値の再設定を含むすべての指定を `NOTCAPABLE` で拒否し、フラグ、権限、ゲスト RAM を変更しない。 | `NOTCAPABLE` (76、有効な fd)<br>`BADF` (8、無効な fd) |

---

### 3.2 システム時刻 & クロック API (Clocks & Timers)
<!-- traceability: {GLOBAL_PeriodicTask} {WASI_Implementation} {MemoryBoundaryCheck} -->

時計 ID だけで構成済みの HAL ハンドルを選ぶ。両 API とも未定義 ID は HAL を呼ばずに拒否し、RTC 非搭載時の REALTIME は未サポートとする。取得成功時だけ、呼出し元タスクの通常の 64 ビットストアでナノ秒単位の値をリトルエンディアンで格納する。リニア RAM と SHM で取得元を変えない。境界・権限・末尾パディングは通常のストアと同じ規則に従う。取得失敗またはストア拒否は `FAULT` とする。

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`clock_time_get`** | `(id: clockid_t, precision: timestamp_t, time: ptr) -> errno_t` | `CLOCKID_MONOTONIC` (1): SysTick / Hardware Timer HAL から単調増加ナノ秒を取得。<br>`CLOCKID_REALTIME` (0): POSIXに準拠し、Unixエポック（`1970-01-01T00:00:00Z`）基準のナノ秒（RTC HAL、ホスト評価構成ではホストエポック時刻）。 | `SUCCESS` (0)<br>`FAULT` (21)<br>`INVAL` (28: 未定義クロックID)<br>`NOTSUP` (58: RTC非搭載環境での `REALTIME`) |
| **`clock_res_get`** | `(id: clockid_t, resolution: ptr) -> errno_t` | 指定時計の分解能をナノ秒単位で返す。 | `SUCCESS` (0)<br>`FAULT` (21)<br>`INVAL` (28: 未定義クロックID)<br>`NOTSUP` (58: RTC非搭載環境での `REALTIME`) |

---

### 3.3 プロセス制御・乱数・スケジューラ・起動データ
<!-- traceability: {CSP_Handoff} {WASI_Implementation} {MemoryBoundaryCheck} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`proc_exit`** | `(rval: exitcode_t) -> void` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) の `WASI_PROC_EXIT` に従い、ゲストを終了する。正常終了条件を満たさない場合はトラップする。 | 復帰しない（`noreturn`） |
| **`random_get`** | `(buf: ptr, buf_len: size_t) -> errno_t` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 に従い、リニア RAM の指定範囲を全長充填する。長さゼロは RAM 末尾まで成功する。SHM を含む vMMIO は対象外。 | `SUCCESS` (0)<br>`FAULT` (21) |
| **`sched_yield`** | `() -> errno_t` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §4.2.1 に従い vIRQ ハンドラ内では譲渡前にトラップする。通常実行では同書 §5.3.2 の `SYS_YIELD` と同じ協調境界でゲストタスクを READY キュー末尾に戻す。次の実行タスクは COOS が選ぶ。 | `SUCCESS` (0) |
| **`args_sizes_get`** / **`environ_sizes_get`** | `(count: ptr, buf_size: ptr) -> errno_t` | 件数と全終端 NUL 込みの UTF-8 バイト数をそれぞれリトルエンディアンの u32 で返す。 | `SUCCESS` (0)、`FAULT` (21) |
| **`args_get`** / **`environ_get`** | `(table: ptr, buf: ptr) -> errno_t` | 起動引数または `KEY=VALUE` の列を構成順にコピーし、各文字列の先頭ゲストアドレスをリトルエンディアンの u32 で返す。 | `SUCCESS` (0)、`FAULT` (21) |

両操作はゲスト生成時に確定した同じ列を参照する。件数を N、文字列の合計バイト数を B とすると、取得先は 4N バイトのポインタ表と B バイトの文字列領域である。各文字列は NUL で終端し、表の末尾に余分なエントリは書かない。空文字の長さは終端込みで 1、空の列では N と B はともに 0 となる。

サイズ照会と取得のどちらも、出力する二つの範囲がリニア RAM 内に収まり互いに重ならないことを全書込み前に確認する。範囲外または重複時は RAM を保持して `FAULT` を返す。空の列の取得では RAM 末尾を含む同一の有効な位置を指定できる。

---

## 4. 非サポート API 一覧 (Explicit Non-Goals)
<!-- traceability: {GLOBAL_StrictMemoryLimit} -->

組込み Hypervisor のリソース制約により、以下のファイルシステム・ソケット関連 WASI API は**静的に除外**され、呼び出し時は即座に `__WASI_ERRNO_NOTSUP` (58) または `__WASI_ERRNO_BADF` を返す：
- **ファイルシステム操作**: `path_open`, `path_create_directory`, `path_unlink_file`, `path_readlink`, `path_rename`, `path_filestat_get`, `fd_readdir`, `fd_allocate`, `fd_datasync`, `fd_sync`
- **ソケット操作**: `sock_recv`, `sock_send`, `sock_shutdown`（※ タスク間通信はすべて Fireball IPC Router チャネルを使用する）

---

## 5. 形式検証・テスト仕様との対応

### 5.1 検証対象の主張と定理
<!-- traceability: {TypeSafeMessaging} {MemoryBoundaryCheck} {CSP_Handoff} -->

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| 無効・クローズ済み FD の I/O 拒否 | [HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean): `HostFile.minimum`, `unavailable`, `after_close`（仮想 FD 表・クローズ後拒否） | `fd < 0`・閉じた標準 FD `0..2`・仮想 FD の `BADF` 拒否は [wasi_preview1.ts](experiments/tssim/src/tier3_platform/wasi_preview1.ts), `TEST-INT-103`, `runtime_syscall_test_spec.md` で確認 |
| 権限・シーク・位置指定転送の境界と整合 | [HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean): `denied`, `bounded`, `write_frame`, `seek_safe`, `preserves_grant`, `split_count`, `tell_seek_cur`, `positioned_range`, `cursor_free_dispatch` / Integration [HostFile.lean](experiments/lean4/Fireball/Tier3/Integration/HostFile.lean): `refines_transfer` | `TEST-INT-103`, `handoffs.test.ts` |
| `proc_exit` の非復帰性と他実行主体の隔離 | [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean): `proc_exit_never_returns_to_guest`, `proc_exit_local`（終了コードまたは未完了 IPC トラップの二択） | `TEST-SYS-84`（後続命令不実行を含む） |
| 起動データ (`args`/`environ`) と時刻 (`clock_*`) | [Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean): `WasiStrings.exact_capacity`, `separate`, `pointer_fits` / [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean): `WasiClock.wired`, `invalid`, `no_rtc`, `output`, `same_sample` | `wasi_preview1.ts` の単体・統合テスト、`TEST-WIT-*` |
| `iovec` 事前境界検査・`fd=2` 0B・`sched_yield`・非サポート API | —（境界検査と errno 符号化は共有 syscall 層に委譲） | `libfireball_test_spec.md`, `runtime_syscall_test_spec.md`, `handoffs.test.ts`, C23/C++23 ターゲット ABI 統合テスト |

### 5.2 検証基盤との連携
上記の Lean 4 定理群と次節の実行テストを組み合わせて検証する。

### 5.3 テスト仕様書との連携
対応するテスト仕様は [`libfireball_test_spec.md`](docs/qa/tier3_platform/libfireball_test_spec.md) および [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) である。具体的な `errno` 値、FD ごとの境界条件、および実行可能テストは両仕様を正本とする。

### 5.4 既知の制限・対象外
`iovec` の具体的な物理オフセット検証、実機 HAL デバイス I/O、C ABI プローブ検査、および非サポートファイルシステム・ソケット API の応答は実行テストで検証する。
