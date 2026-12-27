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
| `AGAIN` | 6 | データ未着 |
| `BADF` | 8 | 無効なハンドル |
| `FAULT` | 21 | ゲストメモリ範囲外 |
| `INVAL` | 28 | 不正な引数 |
| `IO` | 29 | I/O失敗 |
| `MSGSIZE` | 35 | メッセージ上限超過 |
| `NOENT` | 44 | 対象未登録 |
| `NOMEM` | 48 | メモリ確保失敗 |
| `NOSYS` | 52 | 未実装システムコール |
| `NOTSUP` | 58 | 非サポート操作 |
| `PERM` | 63 | 権限拒否 |
| `SPIPE` | 70 | シーク不可（パイプ/ストリーム） |
| `NOTCAPABLE` | 76 | capability権限不足 |

---

## 3. WASI Preview 1 サポート API マトリクス

### 3.1 文字入出力 & ストリーム API (I/O & Streams)
<!-- traceability: {TypeSafeMessaging} {MemoryBoundaryCheck} {WASI_Implementation} {OneRuntimeOneGuest} -->

標準 fd (0..2) はゲスト生成時にすべて有効とする。以下の `fd_*` 操作では、閉じた標準 fd に対してゲスト RAM の検査、権限判定、HAL 貸与、デバイス操作に先立ち `BADF` (8) を返す。ゲスト内で番号は再割り当てしない。

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`fd_write`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nwritten: ptr) -> errno_t` | `fd=1`: `libfireball` が `get-interface`、HALバッファ、`stream-write`へ変換する。<br>`fd=2`: Tier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` で生バイト同期出力する（辞書ロガー・HAL stdout 非経由）。<br>`fd>=3`: プラットフォーム実装（ホスト評価構成では `uvwasi`）へ委譲。 | `SUCCESS` (0)<br>`AGAIN` (6: HALバッファ占有)<br>`BADF` (8: 不正なFD)<br>`FAULT` (21: メモリ境界外) |
| **`fd_read`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nread: ptr) -> errno_t` | `fd=0`: プラットフォーム実装（HAL `stream-read` 等、ホスト評価構成では `uvwasi`）へ委譲する。HAL 貸与と全件検査の成功後、要求長の総和が 0 なら入力を消費せず `SUCCESS` (0)・`nread=0`。正の要求に対しては、1 バイト以上読めたら短い転送でも成功し、実転送量を返す。0 バイトで EOF なら `SUCCESS`・`nread=0`、EOF に達しておらず未着なら `AGAIN` (6) を返す。`AGAIN` では `nread` を含むゲスト RAM を変更しない。<br>`fd>=3`: プラットフォーム実装（ホスト評価構成では `uvwasi`）へ委譲。 | `SUCCESS` (0: 正常読込またはEOF)<br>`AGAIN` (6: データ未着・HALバッファ占有)<br>`BADF` (8)<br>`FAULT` (21、Fireball の fd=0 では非空の入力先と記述子表の重複を含む) |
| **`fd_close`** | `(fd: fd_t) -> errno_t` | `fd>=3` のチャネル／ハンドルをクローズ（ホスト評価構成では `uvwasi`）。有効な標準 fd はゲスト側の対象だけを無効化して成功する。再 close は `BADF`。HAL と printk は閉じない。 | `SUCCESS` (0)<br>`BADF` (8) |
| **`fd_seek`** | `(fd: fd_t, offset: int64, whence: uint8, newoffset: ptr) -> errno_t` | ストリーム型デバイスのため非サポート（POSIX準拠で `SPIPE`）。 | `SPIPE` (70: パイプ/ストリームのためシーク不可)<br>`BADF` (8、閉じた標準 fd) |
| **`fd_fdstat_get`**| `(fd: fd_t, stat: ptr) -> errno_t` | `fd=0..2` は `FILETYPE_CHARACTER_DEVICE`。Fireball は標準入力の `fs_flags` を `FDFLAG_NONBLOCK` (4)、`fs_rights_base` を `FD_READ` (2) に固定する。標準出力・標準エラーは `fs_flags=0`、`fs_rights_base=FD_WRITE` (64) に固定する。いずれも `fs_rights_inheriting=0`。 | `SUCCESS` (0)<br>`BADF` (8)<br>`FAULT` (21) |
| **`fd_fdstat_set_flags`**| `(fd: fd_t, flags: uint16) -> errno_t` | `fd=0..2` には `FD_FDSTAT_SET_FLAGS` 権限を付与しない。解除・同値の再設定を含むすべての指定を `NOTCAPABLE` で拒否し、フラグ、権限、ゲスト RAM を変更しない。 | `NOTCAPABLE` (76、有効な標準 fd)<br>`BADF` (8、無効な fd) |

---

### 3.2 システム時刻 & クロック API (Clocks & Timers)
<!-- traceability: {GLOBAL_PeriodicTask} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`clock_time_get`** | `(id: clockid_t, precision: timestamp_t, time: ptr) -> errno_t` | `CLOCKID_MONOTONIC` (1): SysTick / Hardware Timer HAL から単調増加ナノ秒を取得。<br>`CLOCKID_REALTIME` (0): POSIXに準拠し、Unixエポック（`1970-01-01T00:00:00Z`）基準のナノ秒（RTC HAL、ホスト評価構成ではホストエポック時刻）。 | `SUCCESS` (0)<br>`FAULT` (21)<br>`INVAL` (28: 未定義クロックID)<br>`NOTSUP` (58: RTC非搭載環境での `REALTIME`) |
| **`clock_res_get`** | `(id: clockid_t, resolution: ptr) -> errno_t` | ハードウェアタイマーの分解能（例: 1000ns = 1µs）を返却。 | `SUCCESS` (0)<br>`INVAL` (28: 未定義クロックID) |

---

### 3.3 プロセス制御 & 乱数 & スケジューラ API (Process, Random & Scheduler)
<!-- traceability: {CSP_Handoff} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`proc_exit`** | `(rval: exitcode_t) -> void` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) の `WASI_PROC_EXIT` に従い、ゲストを終了する。正常終了条件を満たさない場合はトラップする。 | 復帰しない（`noreturn`） |
| **`random_get`** | `(buf: ptr, buf_len: size_t) -> errno_t` | プラットフォーム実装（マイコン内蔵 TRNG、ホスト評価構成では Node.js / `uvwasi` の乱数）から乱数バイト列を書込み権限・境界検査つきで充填。 | `SUCCESS` (0)<br>`FAULT` (21) |
| **`sched_yield`** | `() -> errno_t` | カレントタスクを一時中断し、READY キュー内の同優先度タスクへ制御を譲渡（COOS `yield` 呼出）。 | `SUCCESS` (0) |
| **`environ_get`** / **`environ_sizes_get`** | `(environ: ptr, environ_buf: ptr) -> errno_t` | 静的コンフィグ（`system_config_details`）で定義された環境変数テーブルを返却。 | `SUCCESS` (0) |
| **`args_get`** / **`args_sizes_get`** | `(argv: ptr, argv_buf: ptr) -> errno_t` | タスク起動時に渡された引数文字列テーブルを返却。 | `SUCCESS` (0) |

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

- **無効 FD に対する I/O 拒否**: 未登録またはクローズ済みのファイル記述子に対する I/O 要求は成功せず、エラー（`EBADF` 等）を返すこと（`io_never_succeeds_on_invalid_fd`）。
- **`proc_exit` の非復帰性**: 認証済みの実行中ゲストが初めて終了を要求する場合、[Tier2.lean](experiments/lean4/Fireball/Tier2.lean) の `GuestRestart.proc_exit_never_returns_to_guest` は指定コードによる終了と未完了 IPC によるトラップの二通りを示す。`proc_exit_local` は正常終了時の他の実行主体の状態保存を示す。実際の後続命令の不実行は TEST-SYS-84 で検査する。
- **境界検査とエラー変換**: `iovec` と出力ポインタの事前境界検査は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) と連携して担保する。WASI 型表現とエラー符号化の契約は本番 C23/C++23 コードの実装に先立ち Lean 4 で検証する。

### 5.2 検証基盤との連携
無効 FD 拒否、`proc_exit` の非復帰性、および型・エラー符号化契約は `experiments/lean4/` および次節のテスト仕様で検証する。

### 5.3 テスト仕様書との連携
対応するテスト仕様は [`libfireball_test_spec.md`](docs/qa/tier3_platform/libfireball_test_spec.md) および [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) である。具体的な `errno` 値、FD ごとの境界条件、および実行可能テストは両仕様を正本とする。

### 5.4 既知の制限・対象外
`iovec` の具体的な物理オフセット検証、実機 HAL デバイス I/O、および非サポートファイルシステム・ソケット API の応答は実行テストで検証する。
