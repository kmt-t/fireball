# WASI Preview 1 ABI 物理仕様書 (Supported WASI Preview 1 ABI) {VERIFY_FORMAL}
<!-- evidence:
     formal: formal/wasi_lifecycle_model.py
-->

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
| `PERM` | 63 | 権限拒否 |
| `NOTCAPABLE` | 76 | capability権限不足 |

---

## 3. WASI Preview 1 サポート API マトリクス

### 3.1 文字入出力 & ストリーム API (I/O & Streams)
<!-- traceability: {TypeSafeMessaging} {MemoryBoundaryCheck} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`fd_write`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nwritten: ptr) -> errno_t` | `libfireball` が `get-interface`、HALバッファ、`stream-write`へ変換する。 | `SUCCESS` (0)<br>`EBADF` (不正なFD)<br>`EFAULT` (メモリ境界外) |
| **`fd_read`** | `(fd: fd_t, iovs: ptr, iovs_len: size_t, nread: ptr) -> errno_t` | `libfireball` が `get-interface`、HALバッファ、`stream-read`へ変換する。 | `SUCCESS` (0)<br>`EAGAIN` (データ未着)<br>`EBADF` |
| **`fd_close`** | `(fd: fd_t) -> errno_t` | `fd>=3` の IPC 接続チャネルをクローズ。`fd=0..2` のクローズは無視して成功。 | `SUCCESS` (0)<br>`EBADF` |
| **`fd_seek`** | `(fd: fd_t, offset: int64, whence: uint8, newoffset: ptr) -> errno_t` | ストリーム型デバイスのため非サポート。 | `ESPIPE` (パイプ/ストリームのためシーク不可) |
| **`fd_fdstat_get`**| `(fd: fd_t, stat: ptr) -> errno_t` | `fd=0..2` に対し `FILETYPE_CHARACTER_DEVICE` と `RIGHTS_FD_READ/WRITE` を返却。 | `SUCCESS` (0)<br>`EBADF` |
| **`fd_fdstat_set_flags`**| `(fd: fd_t, flags: uint16) -> errno_t` | ノンブロッキングフラグ（`FDFLAG_NONBLOCK`）の設定。 | `SUCCESS` (0) |

---

### 3.2 システム時刻 & クロック API (Clocks & Timers)
<!-- traceability: {GLOBAL_PeriodicTask} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`clock_time_get`** | `(id: clockid_t, precision: timestamp_t, time: ptr) -> errno_t` | `CLOCKID_MONOTONIC`: SysTick / Hardware Timer HAL から起動後ナノ秒を取得。<br>`CLOCKID_REALTIME`: RTC HAL（またはエポック時刻）を取得。 | `SUCCESS` (0)<br>`EINVAL` (未定義クロックID) |
| **`clock_res_get`** | `(id: clockid_t, resolution: ptr) -> errno_t` | ハードウェアタイマーの分解能（例: 1000ns = 1µs）を返却。 | `SUCCESS` (0) |

---

### 3.3 プロセス制御 & 乱数 & スケジューラ API (Process, Random & Scheduler)
<!-- traceability: {CSP_Handoff} -->

| API 名 | シグネチャ | 物理実装・ルーティング | 戻り値 / エラー |
| :--- | :--- | :--- | :--- |
| **`proc_exit`** | `(rval: exitcode_t) -> void` | カレントタスクを `TERMINATED` 状態へ遷移させ、COOS スケジューラへ通知。タスクスタックを回収。 | 復帰しない（`noreturn`） |
| **`random_get`** | `(buf: ptr, buf_len: size_t) -> errno_t` | マイコン内蔵の TRNG (True Random Number Generator) HAL から物理乱数バイト列を充填。 | `SUCCESS` (0)<br>`EFAULT` |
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
- **`proc_exit` の非復帰性**: `proc_exit` を呼び出したタスクは `TERMINATED` 状態へ遷移し、決してゲスト命令実行へ復帰しないこと（`proc_exit_never_returns_to_guest`）。
- **境界検査とエラー変換**: `iovec` と出力ポインタの事前境界検査は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) と連携して担保する。WASI 型表現とエラー符号化の契約は本番 C23/C++23 コードの実装に先立ち Lean 4 で検証する。

### 5.2 検証モデルと反証可能性
形式検証モデルは [`wasi_lifecycle_model.py`](docs/specs/formal/wasi_lifecycle_model.py) である。通常モデルで上記 2 性質を CTL 検査し、`guards=False` 変異では無検証 FD での I/O 許可および `proc_exit` 後のゲスト復帰許可を加えて両性質が反証されることを確認する。

### 5.3 テスト仕様書との連携
対応するテスト仕様は [`libfireball_test_spec.md`](docs/qa/tier3_platform/libfireball_test_spec.md) および [`runtime_syscall_test_spec.md`](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) である。具体的な `errno` 値、FD ごとの境界条件、および実行可能テストは両仕様を正本とする。

### 5.4 既知の制限・対象外
本仕様の形式モデルは FD 有効性と `proc_exit` 終了遷移を抽象化する。`iovec` の具体的な物理オフセット検証、実機 HAL デバイス I/O、および非サポートファイルシステム・ソケット API の応答は実行テストで検証する。
