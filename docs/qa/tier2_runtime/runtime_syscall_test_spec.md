# システムコール (`fireball_call`) テスト仕様書 (Test Specification)

## 1. 目的と対象範囲

正本: [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md)
関連正本: [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md)（vMMIOアドレス空間と対象アドレスの保護）、[`system_config.md`](docs/components/tier1_core/system_config.md)（アドレス定数）
参照実装: [`syscall.ts`](experiments/tssim/src/tier2_runtime/syscall.ts)

`fireball_call(id, arg0..arg5) -> u32` の host-call ID 空間（System/vMMIO Generic/IPC/WASI）と、ゲストに復帰する場合の戻り値は WASI `errno_t`、データは出力ポインタまたはデータ領域で渡すABI規約を検証する。vIRQ/vDMAは専用host callとして別契約で検証する。host call の搬送に SYSCTL／vDMA の vMMIO レジスタを使用しないことも検証する。

## 2. テストケース一覧
<!-- traceability: {Syscall_Return_Value} {NativeAPI_Export} {Trap_Interface} {WASI_Async_Bridge} -->

### System (`0x00`-`0x0F`)
<!-- traceability: {Trap_Interface} {Syscall_Mapping} {Syscall_Return_Value} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-01 | `SYS_YIELD`(0x01) | ゲスト関数が後続処理を持ち、別タスクがREADYである | ゲストから `fireball_call(0x01, ...)` を呼ぶ | `0`を返し、現在のRuntime境界でゲストをREADYへ戻して別タスクを実行し、再開後に後続処理を完了する | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md)（`{Syscall_Mapping}`、`SYS_YIELD`） |
| TEST-SYS-02 | `SYS_HALT` (0x02) | 別サービスが他のタスクからの要求を処理中 | ゲストから `fireball_call(0x02, ...)` を呼び、直後に書込み命令を置く。ゲスト自身が未返信の要求を持つ場合も試す | 受理時は書込みを実行せずゲストだけを回収し、再起動しない。COOS は稼働を続け、別サービスは元の要求に返信できる。ゲスト自身が未返信なら `BUSY` を返し、返信を可能とする | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md)（`{Syscall_Mapping}`） |
| TEST-SYS-03 | `SYS_RESET` (0x03) | A のメモリを C がインポートし、B は独立したメモリを持つ | メモリを拡張・変更後、C で `fireball_call(0x03, ...)` を実行し、直後に書込み命令を置く | 受理時は旧ゲストを終了し、呼出し直後の書込みは実行しない。再起動で全モジュールが再生成されたことを初期ページ数・初期値と新しい写像で確認する。拒否時のみ errno を返し、旧ゲストが後続命令を実行する | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md)（`{Syscall_Mapping}`） |

### vMMIO Generic (`0x10`-`0x1F`)
<!-- traceability: {UndefinedSyscallNoSys} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-10 | `MMIO_READ32`成功とerrno値との衝突回避 | 許可アドレスに値`WasiErrno.FAULT`が存在し、有効な`value_out_ptr`がある | `fireball_call(0x10, addr, value_out_ptr, ...)` | raw returnは`SUCCESS`で、`value_out_ptr`から値`21`を読める | runtime_syscall.md (MMIO) |
| TEST-SYS-11 | `MMIO_READ32`境界外または出力範囲外 | MMIOアドレスまたは4バイトの`value_out_ptr`が範囲外 | 同上 | `FAULT`相当を返し、出力範囲外には書き込まない | `{META_RestrictedPhysicalAccess}` |
| TEST-SYS-12 | `MMIO_WRITE32`成功/権限拒否 | 書き込み許可/不許可の2ケース | `fireball_call(0x11, addr, value,...)` | 許可時`0`、不許可時`ERR_ACCESS_DENIED`相当 | runtime_syscall.md (MMIO) |
| TEST-SYS-13 | `MMIO_READ8`/`MMIO_WRITE8` | 同上をバイト単位で | 同様の手順 | 同様の結果（幅8bit） | runtime_syscall.md (MMIO) |
| TEST-SYS-14 | `MMIO_BULK_READ`/`WRITE`のサイズ不正 | `byte_count`が不正（範囲外・0等） | 呼び出す | `ERR_INVALID_SIZE`相当を返す | runtime_syscall.md (MMIO) |
| TEST-SYS-15 | `MMIO_BULK_READ`のゲスト書き込み先境界チェック | `dest_offset`がゲストメモリ範囲外 | 呼び出す | `ERR_OUT_OF_BOUNDS`相当を返し、ゲストメモリ外への書き込みが発生しない | fb_offset_t |
| TEST-SYS-16 | 廃止済み旧ID `0x16`の未定義NOSYS復帰 | - | `fireball_call(0x16, pin, value, ...)` | 旧`TRIGGER_SET_PIN`（`0x16`）は廃止済みであり、GPIOはvMMIO直接ストアとIPC（`fireball://hal/gpio/0`）の両対応とする。未定義IDとして`{UndefinedSyscallNoSys}`の規定通り`WasiErrno.NOSYS`(52)を返す（クラッシュ・パニックしない） | runtime_syscall.md (MMIO), {UndefinedSyscallNoSys} |

### 専用 vDMA host call
<!-- traceability: {vDMA} {OwnershipTransfer} -->

転送方向、全範囲検査、権限、物理alias、内部の完了方式は、[`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md)のvDMA設計へ対応付ける。
本節は専用importの結果契約と、各実行が通る入口を明示する。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-20 | `fireball:host/vdma.start` 成功 | `source`/`destination`が共に許可アドレス | 実guestの専用importでL/D/S/Pの全16方向へ転送する。内部memory.copyの16方向と独立に実行する | 専用importは`0`を返し、memory.copyはtrapなく完了する。guestの直後loadと実バック領域が転送値を返す。転送範囲外を保存する。既存syscall試験でvDMA制御ページの未登録も確認する | runtime_syscall.md, runtime_vmmio.md, TEST-VSOC-67 |
| TEST-SYS-21 | 非所有者によるSHMのvDMA転送拒否 | 所有者Aの実SHMをマップする。TLB未充填とAのアクセス後の2条件を使う | Bの実タスクコンテキストで、guestの専用importから元と先を別々にSHMへ指定する。その後Aから同じ範囲へ転送する。既存の直接ハンドラ試験も保持する | Bの呼出しは非0のWASI errnoを返す。SHM実体、物理バック領域、ゲストRAM、所有者とマッピング範囲は不変である。Aの転送は指定byte列を書き、隣接範囲を保存する。拒否時の個別errno値は本契約で規定しない | runtime_vmmio.md {OwnershipTransfer}, TEST-VSOC-68 |
| TEST-SYS-22 | 非同期vDMAの内部完了通知 | 専用host callの転送対象と操作が非同期完了を伴う | 転送の保留中と完了通知後の状態を確認する | 保留中はゲストへ成功復帰せず、既存COOS完了通知で再開した後に完了とCPU可視性を確認する | runtime_vsoc.md、TEST-VSOC-62 |

### 専用 vIRQ host call
<!-- traceability: {GLOBAL_InterruptWakeup} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-30 | 専用import経由のvIRQ登録保留 | 静的ノードと適合する2関数が存在する | `virq_register` と `virq_register_slot` を解決する。初回登録と既存登録の置換について境界commit前後を比較する | `SUCCESS`を返し、保留表だけを更新する。commit前は有効表が不変である。commit後は指定関数だけが有効になり、他ノードは不変である | runtime_syscall.md, runtime_vsoc.md |
| TEST-SYS-31 | 専用import経由のvIRQ解除保留 | 有効な登録が存在する | `virq_unregister`を解決して解除する。境界commit前後を比較する | `SUCCESS`を返し、保留表だけから登録を除去する。commit前は有効表が不変である。commit後は対象ノードが無効になり、他ノードは不変である | runtime_syscall.md, runtime_vsoc.md |
| TEST-SYS-32 | 不正vIRQ要求で有効・保留登録を保存 | 有効登録Aと保留登録Bがある。範囲外ノード、存在しない関数、不適合シグネチャを使う | 専用importから登録または解除を試す。その後commitする | `INVAL`を返し、有効表、保留表、静的原因源表を変更しない。commit後は正常な保留登録Bが有効になる | runtime_syscall.md, runtime_vsoc.md |

### IPC (`0x40`-`0x4F`)
<!-- traceability: {IPC_HandleBased} {PrecheckedGuestOffset} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-40 | `IPC_LOOKUP`成功 | URIが登録済み、有効な4バイト`handle_out_ptr`がある | `fireball_call(0x42, uri_offset, uri_len, handle_out_ptr,...)` | raw returnは`SUCCESS`で、出力領域から正の`handle_id`を読める | `IPC_HandleBased` |
| TEST-SYS-41 | `IPC_LOOKUP`未登録URI | URI未登録 | 同上 | `NOENT`を返し、出力値やハンドル表を変更しない | runtime_syscall.md (IPC) |
| TEST-SYS-42 | `IPC_SEND`成功 | 有効なhandle_id | 受理、受信、返信を順に実行 | 受信まで戻り値と応答出力は未確定。返信後だけ応答 KV・コード・実バイト数を書き、成功値を一度積んで次命令から再開する | runtime_syscall.md §4.3。[ipc_select.test.ts](experiments/tssim/tests/ipc_select.test.ts) は送信側の名前解決1回で同じチャネルへ2回送信する。受信側の権限確認とは区別する |
| TEST-SYS-43 | `IPC_SEND` の拒否 | 未登録の非ゼロハンドル、許可されないロール、または KV 上限 8 組で 65 バイト以上 | 各入力で送信する | 未登録は `NOENT`、権限拒否は `PERM`、容量超過は `MSGSIZE`。応答出力と所有権と待機状態を維持する | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-SYS-44 | `IPC_RECV`成功 | 呼び出し元の担当実体に許可された送信が到達し、出力範囲が重ならない | `fireball_call(0x41, handle_id, buf_offset, buf_len, recv_len_out_ptr,...)` (`handle_id`は未使用) | raw returnは`SUCCESS`で、データが`buf_offset`に、`recv_len`が出力ポインタに書かれる | runtime_syscall.md (IPC) |
| TEST-SYS-45 | `IPC_RECV`相手未到達 | 送信側がまだ到達していない | 同上 | `fireball_call`の呼び出し元タスクのコルーチンが協調スケジューラ上でブロックし、送信側が到達するまで再開しない（EAGAINのような即時errnoは返さない。ブロックがCSPランデブーの本来の意味論であり、実装依存の妥協ではない） | 「バッファが空の場合はコルーチンがサスペンドされる」、runtime_syscall.md (IPC) |
| TEST-SYS-46 | `IPC_RECV`出力範囲不正 | データ出力または4バイト受信長出力が現在のゲストメモリ範囲を超える | 相手を待機させずに`fireball_call(0x41, handle_id, buf_offset, buf_len, recv_len_out_ptr,...)` | 待受け開始前に`EFAULT`を返し、タスクをブロックせず送信メッセージも消費しない | runtime_syscall.md (IPC), {PrecheckedGuestOffset} |
| TEST-SYS-47 | `IPC_LOOKUP` RBAC拒否 | 登録URIへの送信が呼び出し元ロールで許可されない | `fireball_call(0x42, uri_offset, uri_len, handle_out_ptr,...)` | `PERM` を返し、出力値とハンドル表を維持する。URI 未登録の `NOENT` へ誤変換しない | runtime_syscall.md (IPC), ipc_router.md |
| TEST-SYS-48 | `IPC_RECV` の受信権限 | 同じロールのゲストを担当先なしと担当先ありで起動する | 有効な出力範囲とチャネル番号 3 を渡す。割当てありでは管理側が 4 を割り当てる | 未割当ては待機せず `PERM` を返し受信長を維持する。割当てありは 4 だけで待機する | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-SYS-49 | `IPC_SEND`応答コード出力範囲の事前検査 | 最大容量または `response_ptr` の 8 バイトが範囲外、または出力同士が重なる | 相手を待たせず `fireball_call(0x40,...)` | CSP送信を開始する前に範囲外なら `EFAULT`、重なりなら `EINVAL` を返し、相手側の処理・メッセージ所有権に影響しない | runtime_syscall.md (IPC), {PrecheckedGuestOffset} |
| TEST-SYS-50 | `IPC_RECV`出力領域重複 | 送信者が待機済みである。4バイト受信長領域がデータ領域の直前から重なる、先頭で重なる、内部で重なる、末尾1バイトで重なる4条件を使う | 重複領域で`fireball_call(0x41,...)`を試す。その後、非重複領域で受信と応答を行う | 拒否は待受け前に`INVAL`を返す。ゲストRAM、受信側の状態、応答待ちメッセージ、送信側の待機と所有権は不変である。再受信で元の内容を取得でき、応答後にだけ送信側が完了する | runtime_syscall.md (IPC) |
| TEST-SYS-51 | `IPC_RECV`バッファ容量不足 | データ出力容量がKV 上限 8 組で 64 バイト未満 | 相手を待たせず`fireball_call(0x41, handle_id, buf_offset, buf_len, recv_len_out_ptr,...)` | 待受け前に`MSGSIZE`を返し、受信メッセージを消費しない | runtime_syscall.md (IPC) |
| TEST-SYS-52 | `IPC_SEND`使用中・取消し | 出力に番兵を設定 | 別の取引が占有中に送信、または受信者が返信前に消滅 | 使用中なら即時にBUSY、受理後の取消しならCANCELED。どちらも応答 2 語は不変。取消しでは返還済みの RESOURCE を要求時の位置で更新し、通常値は保持する。復元失敗はNOTRECOVERABLEとして区別する | runtime_syscall.md §4.3、{IPCRouter} |
| TEST-SYS-53 | 返信前の再受信 | ゲストが要求を受信済み | 返信前に再度 `IPC_RECV` を呼ぶ | ゲストがトラップして終了し、先行要求の送信者は取消しで再開する | TEST-IPCR-29、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-SYS-54 | ゲスト入口関数の返信義務 | ゲストが要求を受信済み | 未返信で入口関数の `return` を実行する場合と、関数末尾に達する場合を試す。対照として内部関数から復帰後に返信し、入口関数から戻る | 未返信の入口復帰はトラップし、受信者の終了時に元の要求を取り消して送信側を再開する。他タスクが正常完了してもトラップ中のゲストへのタスク登録は拒否され、明示的な復旧後に再登録できる。返信済みなら正常完了し、同じランタイムで別の export を呼び出せる | [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) §4.2、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |
| TEST-SYS-55 | ゲストとホストの KV 表現 | 全構成で KV 上限 8 組 | 空から 8 組まで非連続の識別キー、異なる型、同一識別キーを含む配列を往復する | 長さは件数の 8 倍。複合キーと値が一致し、全 64 バイトを使用できる | [ipc_wire.test.ts](experiments/tssim/tests/ipc_wire.test.ts)、[ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts)、`GuestIpc.frame_round_trip` |
| TEST-SYS-56 | 配送後の破損 | 即時受信と待機再開 | 正規の送信後に未定義の型スコープを注入する | ゲストは戻り値を公開せずトラップ。受信者の終了で取引が取り消され、送信者が一度だけ再開し、チャネルとブロックを回収する | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)、`GuestIpc.cancel_preserves_output` |
| TEST-SYS-57 | ゲストの RESOURCE と通常値 | 貸与済みの SHM と同じ値の通常キーを含む配列 | 不正な末尾、他者の貸与、重複を含む送信を試し、正常な 8 組で受信・返信する | 拒否時は先頭の貸与も保持。正常時は RESOURCE だけを移譲し、受信者に現ハンドルを渡し、返信後に送信者へ返す。送信者は追加 KV と実バイト数を取得でき、返却後のハンドルで再取得できる | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)、[ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts) |
| TEST-SYS-58 | ゲストからの追加 KV 返信 | 8 枠のうち要求が 1 枠を使用 | 範囲外、端数、要求と重複するキー、権限のない貸与、8 組追加を試し、7 組で再返信する | 拒否時は要求・貸与・送信者の待機を維持。成功時は同じ本体で要求と追加分の 8 組を返し、追加資源は送信者が利用できる | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) |

### WASI (`0x80`-`0xBF`)
<!-- traceability: {WASI_Implementation} {WASI_Async_Bridge} {IovecFullPrevalidation} -->

[syscall.test.ts](experiments/tssim/tests/syscall.test.ts#L122) は異なる2タスクで送受信の貸与方向と解除時の所有者を照合する。TEST-SYS-80 と TEST-SYS-81 では Preview 1 直接 import と `fireball_call` を COOS タスクで実行する。タスク外で保存済み ID を渡しても貸与前に assert すること、同じ 1 枠で入力直後に出力できること、範囲違反後にも再試行できることを確認する。競合時は既存の貸与を保持し、標準エラー出力は借用せずに実行できる。参照試験は [handoffs.test.ts](experiments/tssim/tests/handoffs.test.ts)、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts)、[runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts)、[scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) を使う。

TEST-SYS-80 と TEST-SYS-81 では有効な標準3ストリームそれぞれの `fd_fdstat_get` の 24 バイトを検査する。種別は文字デバイス、継承権限は 0、フラグと基本権限は標準入力で (4, 2)、標準出力・標準エラーで (0, 64) とする。`fd_fdstat_set_flags` に 0、4、0xffff を指定し、全件で `NOTCAPABLE` (76)、RAM と再取得した属性の不変を確認する。無効な fd の設定要求は `BADF` (8) とする。

TEST-SYS-81 では初期状態の標準入力が未着なら `AGAIN` を返すことを確認する。空の表と全要素長 0 の表で入力を消費せず受信長を 0 に更新すること、先頭要素だけが空なら後続要素で短い読み取りが成功することを確認する。次に受信長の格納先を後続要素のポインタに重ねる。未着時の `AGAIN` と全 RAM の不変を照合し、入力到着後に表を作り直さず同じ引数で読み取れることを両経路で確認する。

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-80 | `WASI_FD_WRITE` | fd=1（stdout）、iovecが1件 | `fireball_call(0x80, fd, iovs_ptr, iovs_len, nwritten_ptr,...)` | `fireball://hal/stdout/0`宛の`CMD_STREAM_WRITE_BUFFER`相当が呼ばれ、`nwritten_ptr`に書き込みバイト数が入り、`0`(errno)を返す | interface_wit.md |
| TEST-SYS-81 | `WASI_FD_READ` | stdinの読出し位置が終端で、出力領域には非0の初期値がある | `fireball_call(0x81,...)` | errno `0`を返して受信長に0を書き、データ領域とstdinの内容・位置を保存する | runtime_syscall.md (WASI) |
| TEST-SYS-82 | `WASI_FD_CLOSE` | 全標準 fd が有効、HAL スロットは貸与中 | Preview 1 直接 import と `fireball_call(0x82, fd,...)` の一方で閉じ、他方で再 close | 初回は `0`、再 close は `BADF`。対象ビットだけをクリアし、他の fd と既存貸与を保つ | runtime_syscall.md (WASI) |
| TEST-SYS-83 | `WASI_CLOCK_TIME_GET` | 単調時計の`clock_id=1`を指定する | `fireball_call(0x83, 1, precision, time_ptr,...)` | `time_ptr`に64bitの単調非減少ナノ秒値を書き、指定範囲外を保存する。参照環境では呼出前後の単調時計値の間に入る。SHM への格納は TEST-INT-105 で検証する | [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.2 |
| TEST-SYS-84 | `WASI_PROC_EXIT` | 通常実行時と未返信 IPC 保持時 | Preview 1 の直接 import と `fireball_call(0x84, exit_code, ...)` の両方で終了を要求し、直後に書込みを置く | 正常時は終了コードの全32ビットを保持し、ゲストを回収する。旧ゲストの再実行はできない。未返信時はトラップし、元の取引を取り消す。どちらも直後の書込みは実行しない。 | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 |
| TEST-SYS-85 | `WASI_RANDOM_GET` | - | `fireball_call(0x85, buf_ptr, buf_len,...)` | `buf_ptr`に`buf_len`バイトのランダムデータが書き込まれ、`0`を返す | runtime_syscall.md (WASI) |

### 共通・エラー処理
<!-- traceability: {UndefinedSyscallNoSys} {PrecheckedGuestOffset} {Errorcode_To_Strategy} -->

| テストケースID | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TEST-SYS-90 | 未定義ID | 予約済み範囲・未割当ID | `fireball_call(未定義ID,...)` | 定義されたエラーコード（WASI `errno_t`準拠、実装は`ENOSYS`相当）を返す | [syscall.test.ts](experiments/tssim/tests/syscall.test.ts) |
| TEST-SYS-91 | ゲストに復帰する場合の戻り値は WASI `errno_t`準拠 | 任意の失敗ケース | 各失敗パスの戻り値を確認 | プロジェクト独自の非標準エラーコードを使わない | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.2.2・§5.3、[wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §2.1・§3、本書 §3 の経路別照合。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の `ABI rejection:` で個別の拒否前後を照合。終了中の RESET は §3 の TEST-SYS-03 で扱う |
| TEST-SYS-92 | `fb_offset_t`のゲスト境界チェック | offset引数がゲストメモリ範囲外 | 該当syscallを呼ぶ | 即座に境界外エラーを返す（加算オーバーフローを起こさない減算形式で判定） | [syscall.test.ts](experiments/tssim/tests/syscall.test.ts) |
| TEST-SYS-93 | raw returnにデータ値を混在させない | MMIO/IPC成功データがWASI errnoの有効値と一致する | `fireball_call`を呼び出し、戻り値と出力領域を確認する | raw returnは`SUCCESS`、データ値は指定出力領域から取得する | runtime_syscall.md |
| TEST-SYS-94 | MMIOアクセス幅がSHMのマッピング範囲を越えない | `mapping_size=4`のSHMページと、開始アドレスが範囲内の32bit操作 | 先頭の32bit操作と1バイト進めた32bit書き込みを行う | 先頭は指定バイト列を書き、後者は`FAULT`となる。マッピング外のsentinelを含む全物理バック領域を保存する | `runtime_syscall.md` |

### 実装上の注意点に対応する検証
<!-- traceability: {UndefinedSyscallNoSys} {PrecheckedGuestOffset} {IovecFullPrevalidation} -->

| GOTCHA参照 | 検証項目 | 前提条件 | 手順 | 期待結果 | 紐付け |
| :--- | :--- | :--- | :--- | :--- | :--- |
| {UndefinedSyscallNoSys} | 未定義 Syscall ID の非パニック・ENOSYS 安全復帰 | 存在しないシステムコール ID（例: `0xFF`） | `fireball_call(0xFF)` を実行 | システムが停止・パニックせず、WASI 準拠の `WasiErrno.NOSYS`（52）を返して安全に復帰する。 | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) |
| {PrecheckedGuestOffset} | `fb_offset_t`境界違反の副作用前拒否 | ゲストメモリ終端を超える範囲と32bit加算overflow相当の入力がある | `fd_write`や`mmio_bulk_read`を実行する | `WasiErrno.FAULT`（21）で拒否され、ホスト側の対象メモリアクセスと出力先の変更が発生しない | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) |
| {IovecFullPrevalidation} | WASI iovec 散在ギャザー（Scatter-Gather）の全要素事前検証 | 一部要素が境界外を指す iovec 配列 | `fd_write` を実行 | 途中の正常要素も含めて 1 バイトも出力ストリームへ書き込まず、即座に `EFAULT` を返却する。 | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) |

### DYNAMIC実体の境界

4KBのPTEページ内という条件だけで転送を許可しない。
拒否時はguest memory、HAL buffer、PTEとownerを保存する。

## 3. テスト検証実績と網羅状況

TEST-SYS-45 は受信前に待機したゲストが配送後に長さと値を取得し、同じ要求に返信するまでを検査する。TEST-SYS-42・TEST-SYS-52 は [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で待機中のスタックとゲストが保存したerrno、応答出力を観測する。[ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts) で復元先が使用中の場合に errno 56、更新された貸与番号、通常値と応答出力の保存を確認する。復元失敗時の結果は Lean の `GuestIpc.cancel_preserves_output` で検査する。

TEST-SYS-55・TEST-SYS-57 は [ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts) で 0〜8 組の逆順入力、63 バイトでの拒否と 64 バイトでの再試行、未使用領域の保存を検査する。貸与の正常な往復と追加返信は [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で確認する。
<!-- traceability: {IovecFullPrevalidation} -->

呼出し後の照合対象を経路ごとに分ける。

- `TEST-SYS-02`、`TEST-SYS-03` は [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で未返信時の拒否、ゲスト単独の終了、再生成、起動失敗と回収中の終了要求を検査する。[syscall.test.ts](experiments/tssim/tests/syscall.test.ts) では vIRQ からの両要求が `ACCES` になり、同じハンドラ内で IPC の名前解決が成功することを確認する。二重受理の禁止は [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean) の `GuestRestart.exit_once` で検査する。
- `TEST-SYS-01` は実行状態、`TEST-SYS-15..TEST-SYS-16` はデバイスへの転送と設定、`TEST-SYS-80`、`TEST-SYS-84` は出力と終了状態を追う。
- `TEST-SYS-40`、`TEST-SYS-42..TEST-SYS-44` では名前解決から配送までを追う。`TEST-SYS-46..TEST-SYS-49`、`TEST-SYS-51` では権限、出力範囲、容量ごとに応答とキューの変化を照合する。
- `TEST-SYS-90..TEST-SYS-92` は未知の番号、エラー表現、ゲストオフセットの共通境界を検査する。

次表は個別試験の照合条件を示す。仕様表の定義数と実行済み件数を区別する。ケースIDの範囲をdocstringに記しただけでは、その範囲を検証済みとしない。

| 対象契約 | 実行ケース | 独立した期待値と観測状態 |
| :--- | :--- | :--- |
| TEST-SYS-10, TEST-SYS-13, TEST-SYS-93 | 32bit・8bitのデータ搬送 | write/readの往復比較に加え、既知のlittle-endian物理バイト列と8bit書込み周辺のsentinelを検査する。read8の出力は4byteの値だけを更新する |
| TEST-SYS-11, TEST-SYS-12, TEST-SYS-14, TEST-SYS-94 | 範囲外・権限拒否とSHM全幅境界 | errnoだけでなく、ゲストメモリと全物理バック領域の保存を比較する。SHM境界は範囲外となる5バイト目も保存対象とする |
| `TEST-SYS-21` | TLB未充填・所有者アクセス後の2件 | 非所有者は拒否される。転送前の全物理バック領域とゲストRAMを保存比較する。所有者の再転送内容は入力バイト列から導く |
| `TEST-SYS-20` | 専用import正常16方向 | 実NativeInterpreterとCOOSから実HAL・SHM・PASSTHROUGH・guest RAMを使う。戻り値0、直後guest load、転送範囲と範囲外を独立snapshotで比較する |
| `TEST-SYS-21` | 実SHM非所有者拒否4条件 | 専用importを実guestから呼ぶ。転送元と先、TLB未充填と充填後の全4条件で非0を返し、実SHMを含む全領域とPTEを保存する。所有者からの再転送は成功する |
| TEST-SYS-30, TEST-SYS-31 | 登録置換・解除の各1件 | 有効表はcommit前に変化しない。指定した関数番号と未登録値をcommit後に確認する |
| `TEST-SYS-32` | 不正登録4件・不正解除2件 | 正常な有効登録と保留登録を保存比較する。拒否後のcommitは正常な保留登録を反映する |
| TEST-SYS-40、TEST-SYS-41、TEST-SYS-43、TEST-SYS-47 | [tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) | チャネル 3 の成功値は 4。権限拒否 63 と未登録 44 を区別し、出力の番兵を保持する。TS では拒否後に同じ URI を再解決し、同一ハンドル、空きブロック数、待機なしを確認する。 |
| `TEST-SYS-50` | 出力領域の重複4件 | 拒否後のメモリとタスク状態を保存比較する。再受信内容は送信元の固定ペイロードから導く |
| TEST-SYS-81, TEST-SYS-82 | EOFとclose | EOFは非0の受信長を0へ更新し、受信長以外のメモリとstdin状態を保存する。[runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) で、閉じた標準 fd の入出力、属性取得・設定、seek が `BADF` となり RAM・入出力・貸与が不変であることを検査する。モジュール追加でも無効状態が続き、`tier2_runtime.test.ts` でゲスト再起動後に再び close できることを確認する |
| TEST-SYS-83, TEST-SYS-85 | 単調時計と乱数データの搬送 | 単調時計は呼出前後の参照値で64bit値を囲む。乱数は既知の 16 バイトを供給するドライバを注入し、直接 import と `0x85` で貸与元・要求長・全バイト・範囲外の保存を照合する。RAM 末尾の空要求、末尾超過、32 ビット加算が巡回する範囲、SHM では供給を呼ばず RAM を保存する。途中失敗はトラップを確認する |
| {IovecFullPrevalidation} | 後半iovecの境界違反 | [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md)、実stdout HALを結線する。拒否後に全メモリ、出力なし、HAL処理件数0を照合する |
| {IovecFullPrevalidation} | 標準入力と記述子表の重複 | 先頭・後続要素による表の上書き、表の両端で 1 バイト重なる場合に `FAULT` (21)、RAM と件数欄の不変、再試行で未消費入力と HAL 返却を確認する |
| {IovecFullPrevalidation} | 再走査時の許容範囲 | 表の直前・直後、表内の空範囲、表を出力元にする `fd_write` は成功する。件数欄が表内でも転送後に実転送量が入ることを確認する |

TEST-SYS-90 と TEST-SYS-92 は [syscall.test.ts](experiments/tssim/tests/syscall.test.ts) で検査する。WASM の 7 語の import から転送される 6 引数は、後半をゼロにした場合と全引数が異なる場合を記録用のハンドラで照合する。予約番号では `NOSYS` と RAM の保存を確認する。標準出力には実際の HAL 貸与を使い、RAM 末尾ちょうど、1 バイト超過、32 ビット加算が巡回する範囲を比較する。範囲違反後の貸与返却と、競合時に `AGAIN` が優先されることを確認する。

### TEST-SYS-91 の経路別照合

`NativeAPI_Export` のうち、`fireball_call` からゲストへ復帰するときの失敗値を対象とする。§1 の専用 vIRQ・vDMA は別契約とする。操作と失敗条件を §2 の各試験に戻して照合する。待機中、終了受理、トラップに errno を割り当てない。試験が実装の `ERRNO_*` を参照する場合は分岐の証跡として扱い、数値の根拠は操作別仕様と Lean に置く。以下は現行 TS で確認した範囲である。

| 入口 | 既存の証明が扱う範囲 | 実行して確認した経路 |
|---|---|---|
| 未定義 ID・終了 | [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean) の `requestExit`・`exit_accepted_iff`・`reset_without_boot` は受理条件と拒否理由を扱う。拒否理由から整数への変換は含まない。`proc_exit_iff`・`proc_exit_denied` は終了とトラップを区別する | [syscall.test.ts](experiments/tssim/tests/syscall.test.ts) の予約番号と割込み中の終了拒否、[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) の起動手順なし、未返信時の拒否、受理後の非復帰、直接・転送両方の proc_exit |
| MMIO | [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.unsupported_bulk` は非対応の端点を拒否し、`Stage3.preflight` は片端が欠けると転送結果を生成しないことを示す。各入口の errno 変換は別に確認する | tier2_runtime.test.ts の READ32 の出力範囲外・所有権拒否、WRITE32 の許可範囲外、両方向のバルク非対応。専用 vDMA の成否から MMIO の返却値を推定しない |
| IPC | [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean) の `checked_frame_iff`・`reply_rejection_preserves` は KV の受理と拒否時の保存を扱う。`lookup_missing`・`lookup_denied`・`finish_error` と [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Integration/GuestIpc.lean) の `busy_preserves`・`receive_still_waits`・`cancel_preserves_output`・`published_once` が状態と公開値を結ぶ。復元失敗の有無は定理の入力 | tier2_runtime.test.ts の未登録・権限拒否、送信前検査、競合、応答待ち、取消し、受信出力の重複、追加返信の拒否と再試行。[ipc_guest.test.ts](experiments/tssim/tests/ipc_guest.test.ts) の容量不足、旧アドレス使用中の復元失敗 |
| 標準入出力・ファイル | [Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean) の `Iovec.invalid_preserves`・`Iovec.again_iff`・`Iovec.StdioGuest.close_again`、`Stage3.stdio_busy`、[HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean) の `denied`・`after_close` を各前提で使う | syscall.test.ts の標準出力の貸与競合と範囲外、[runtime_boundaries.test.ts](experiments/tssim/tests/runtime_boundaries.test.ts) の入力未着、記述子検査、再 close、閉じた fd、ファイル権限と空き不足。直接 import と転送で共通の処理は一度だけ数える |
| 時計・乱数 | `WasiRandom.rejected` は範囲外の返却値と RAM 保存を扱う。時計は ABI §3.2 を参照 | [scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) の時計 ID 不正・出力拒否、runtime_boundaries.test.ts の RTC 非搭載、乱数の両入口での範囲外拒否とドライバ失敗時のトラップ |

#### 返却値と拒否前後の状態を照合する経路

[syscall.ts](experiments/tssim/src/tier2_runtime/syscall.ts) の `dispatchWasi` は転送先の結果をそのまま返す。転送先の直接試験は共通処理の証跡に限り、全入力を両入口で実行したとは数えない。ABI の一覧にだけ存在する値や、仕様に拒否条件のない入力は除外する。[tier2_runtime.test.ts](experiments/tssim/tests/tier2_runtime.test.ts) で次の 7 項目を照合する。

| 対象 | 条件と期待結果 | TS の観測と対照 |
|---|---|---|
| TEST-SYS-03 | 管理側の終了手続き中に起動手順のあるゲストが RESET を要求すると `BUSY` で復帰する | `TEST-SYS-03: shutdown rejects` でゲストが返却値 10 を RAM に保存し後続の 42 を書く。受理後に終了要求が届く場合はどちらも書かない。両方で起動回数は 1 |
| TEST-SYS-11〜15・92 | 8 bit 読出しの 4 byte 出力先、バルク読出しの RAM 宛先、バルク書込みの RAM 転送元の範囲外は `FAULT`。許可外の 8 bit 書込みは `ERR_ACCESS_DENIED` 相当で拒否し実体を保存する | RAM の残り 3 B で 4 B の要求を拒否し、残り 4 B で再試行。拒否時は全 RAM と SHM、所有者を保ち、READ8 と WRITE8 の実体操作は各 0 回 |
| TEST-SYS-40・92 | LOOKUP の URI 入力とハンドル出力を片方ずつ範囲外にすると `FAULT` となり、出力とハンドル表を保存する | 入力と出力をそれぞれ 1 B 不足にして名前検索 0 回、全 RAM 保存を確認。正常な URI で同じチャネルのハンドル 4 を取得 |
| TEST-SYS-46 | RECV のデータ領域と受信長出力を片方ずつ範囲外にすると待受け前に `FAULT` となり、出力と取引を保存する | データと長さ欄をそれぞれ 1 B 不足にして受信処理 0 回。RAM、チャネル、待機状態を保ち、正常な出力先で受信待ちに入る |
| TEST-SYS-57 | SEND の通常値 2 組が同じ複合キーなら移譲前に `INVAL` で拒否し、応答と貸与を保存する | 有効な RESOURCE と同じ複合キーの通常値 2 組を送信。送信処理 0 回で所有者と応答を保つ。通常値のキーだけを変えると送信できる |
| TEST-SYS-58 | REPLY の追加分だけで 64 byte を超えると `MSGSIZE` を返す。要求・貸与・待機を保ち再返信できる | 追加 72 B で入力読出し 0 回。受信者の貸与と送信者の待機を保ち、追加 8 B で再返信。応答コード、合計長、所有権の返還を確認。追加 64 B と要求の合計超過も別途検査 |
| TEST-SYS-81 | 有効な標準入力で HAL スロット占有中は `AGAIN` となり、既存貸与、入力、件数欄を保存する | 別タスクが送信用に占有し、入力済みの 2 B を要求する。貸与内容と全 RAM を保ち、所有者の返却後に同じ入力と件数 2 を取得 |

### 回帰試験

リポジトリ直下で次の回帰試験を実行する。追加の結合試験は [scenarios.test.ts](experiments/tssim/tests/scenarios.test.ts) のうち、名前に WASI、TEST-INT-11、TEST-INT-105、TEST-SYS-83 を含むものを対象とする。

```sh
node --test --test-isolation=none experiments/tssim/tests/{syscall,runtime_boundaries,tier2_runtime,ipc_guest,ipc_wire,config_observability_virq,handoffs}.test.ts
```

vDMAのguest結線と外部サービス境界は [`runtime_vsoc_test_spec.md`](docs/qa/tier2_runtime/runtime_vsoc_test_spec.md) で検証する。

## 4. 未検証・スコープ外

- WIT生成バインディングが生成する言語別ラッパーのABI詳細。
- WASI errnoの完全な数値表（`wasi_snapshot_preview1`標準）とのすべての対応関係の網羅。
- TEST-SYS-85は乱数バックエンドからゲストへのデータ搬送を検査する。乱数源の暗号学的品質は本テストで検証しない。
- TEST-SYS-22は外部サービスモックと実guest・Gateway・COOSの境界で検査した。モックが持つ待機アダプタを製品の非同期driver結線の証拠にしない。実装された下位サービスの待機・通知処理も、デバイス境界をモックで置換して検査できる。
- 専用vIRQの登録保留と有効表の公開は直接検査する。実割り込みとCOOS境界の配送結線は `runtime_vsoc_test_spec.md` 側の責務とする。
