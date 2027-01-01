# システムコール仕様 コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     implementation: experiments/tssim/src/tier2_runtime/syscall.ts
     test: docs/qa/tier2_runtime/runtime_syscall_test_spec.md
-->

## 1. コンセプト

### 1.1 目的
<!-- traceability: {NativeAPI_Export} -->
本ドキュメントは、WebAssemblyゲスト環境からホストの提供する機能を呼び出すための汎用システムコール `fireball_call` のホスト側インターフェース仕様を定義する。WASI呼び出しをこのABIへ接続するゲスト側アダプタは、Tier 3 の `libfireball` が担う。

### 1.2 背景
<!-- traceability: {UnifiedAccessModel} -->
`fireball_call` は、WASM の import からホストディスパッチへ直結する**ホストコール境界**である。ホストは `id` と6個の引数を直接受け取り、登録済みハンドラを同期実行する。組込みホスト関数の名前・シグネチャと実装の対応は構成時に固定し、起動時にランタイム固有の文脈を結合する。ホストコールの転送に vMMIO の SYSCTL レジスタや vDMA レジスタは使用しない。ゲスト専用RAM（Stage 1, Bit 31 == 0）は `FastAddressCheck` により保護し、MMIO操作を要求するIDだけが対象アドレスの vMMIO ゲートを明示的に利用する。

```
アクセスパスA: guest load/store(vMMIO_addr) → PTEマッピング解決 (未登録時 TRAP) → 直接物理アクセス
アクセスパスB: guest import fireball_call(id, args) → host-call dispatch → handler
```

インタープリタと JIT は、`fireball:host/trap` の import を host call として捕捉し、`fireball_call` のハンドラを直接呼び出す。戻り値は errno 専用であり、データ値を返す操作はゲストメモリの出力ポインタへ書き込む。データ値と errno の数値が一致しても結果を区別できる。SYSCTL の syscall doorbell、`REG_SYSCALL_*`、および vMMIO syscall vector table は定義しない。

vMMIOアドレス空間（Stage 2/3）に対しては、どちらのパスも最終的に統一された vMMIO ページマッピング機構（PTE / TLB）を通る。アクセス権限のない領域（他タスク所有の共有メモリや未割当領域）は仮想アドレス空間から物理的に **unmap（マッピング解除）** されており、PTE 不在として未登録ページトラップ（`TRAP_UNREGISTERED_PAGE`）により即座に遮断される。セキュリティ境界は vMMIO のマッピング存在性により 1 箇所に統一される（ゲストRAMのFastAddressCheckとは独立した別ゲート）。

## 2. アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->
本コンポーネントは **Tier 2 (分解されたサブコンポーネント: Decomposed Subcomponent)** に属する。`fireball_call` はゲスト（WASM）からのみ呼び出される。これはゲストをホストする vSoC ランタイムの機能である。Tier 1 のコアコンポーネント（COOS、IPC ルータ等）が依存する汎用プリミティブではない。

## 3. 静的モデル

ホストコールは固定の`fireball_call(id, arg0, ..., arg5)`フレームで構成する。呼出しIDと6個の32bit引数の配置は本書のインターフェース定義（WIT定義・呼出し規約）を正本とする。

## 4. 動的モデル

### 4.1 WASIホスト側実装

#### 4.1.1 役割
<!-- traceability: {WASI_Async_Bridge} -->
`fireball_call` を host call として捕捉し、`id` に基づいて適切なハンドラにディスパッチする。WASI関連の呼び出しに対しては、対応するサービスや下位レイヤーのハードウェアHAL（Zephyr/SoC SDKなど）の操作を実行する。

| 機構名 | 課題と背景 | 解決方針・設計構造 | 関連キーワード |
| :--- | :--- | :--- | :--- |
| **Scatter/Gather 分割処理** | 記述子の検証と HAL バッファの貸与範囲を一致させる | 全 iovec の検証後に転送する。標準入出力の参照実装では §5.3.6 の 1 回の貸与の中でバッファの実長に合わせて分割する | |
| **同期IPC** | ゲストの同期呼び出し中に他タスクを実行する | Runtimeのゲストタスクが既存のホスト呼び出し境界でIPC操作を直接 `co_await` する（`{DirectHostCallBinding}`） |

### 4.2 ホストからゲストへの非同期通知メカニズム
<!-- traceability: {Asynchronous_Notification} -->

ホスト側で非同期に発生したイベント（例: ハードウェア割り込みの完了、タイマーイベント、非同期I/Oの完了など）をゲストに通知するために、同期ホストコールとは独立したメカニズムを定義する。vIRQの登録・解除は `fireball:host/virq` の専用host callで行い、イベント本体の通知・配送はこの非同期経路で行う。

#### 4.2.1 仮想割り込み
<!-- traceability: {Asynchronous_Notification} -->
ホストは、COOSの固定長 `interrupt-event` を経由して**仮想割り込み**を通知する。COOSへ制御が戻る境界でvSoCがイベントを受け取り、登録済みのvIRQ階層へ配送する。これは `fireball:host/virq` の同期的な戻り値やWASI `pollable` では表現しない。

vIRQ ハンドラの実行中は、待機し得る `IPC_SEND`・`IPC_RECV`、進行中の取引へ介入し得る `IPC_REPLY`、および明示的な譲渡を行う `SYS_YIELD`・WASI Preview 1 の `sched_yield` を禁止する。引数検査、IPC ルータの呼出し、貸与、出力書込み、スケジューラへの譲渡より先に実行文脈と操作種別を検査し、違反時はホストコールのトラップとする。即時完了できる場合も同じ規則を適用する。errno やハンドラの `REJECT` に変換しない。通常実行での待機・譲渡・返信、および `IPC_LOOKUP` の既存の条件は維持する。配送の中断は [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) に従う。

##### 4.2.1.1 vIRQ原因源識別子
<!-- traceability: {Asynchronous_Notification} -->
vIRQの `vector_id` はホスト設定の原因源表で固定する。WASIのpollable IDやゲストが自由に割り当てる通知IDとしては扱わない。具体的なノード階層と原因源表は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) が定義する。

| 原因源 | `vector_id` | 説明 | 主な用途 |
| :--- | :--- | :--- | :--- |
| デバイス `n` | `0x0100 + n` | デバイス原因を集約する | デバイスディスパッチャ |
| SYSTEM | `0x1000` | COOS・システム制御由来 | SYSTEM分類 |
| RUNTIME | `0x2000` | vSoC・実行制御由来 | RUNTIME分類 |
| FAULT | `0x3000` | vMMIO違反などのフォールト | FAULT分類 |

##### 4.2.1.2 仮想割り込みペイロード
<!-- traceability: {Asynchronous_Notification} -->
仮想割り込みの詳細情報は、COOSが保持する固定5ワードの `interrupt-event` としてvSoCへ引き渡す。`vector_id`、`source_id`、`cause_code`、`payload0`、`payload1`の順序を維持し、COOSへ制御が戻る協調境界でvSoCがこのレコードをvIRQ階層へ渡す。イベント本体をvMMIOレジスタ、共有メモリ、WASI `pollable`へ別経路で複製せず、ISRやCOOSからゲスト関数を直接呼び出さない。

### 4.3 トラップ状態プロトコル

`fireball_call` は、WASM import をベースにした同期 host-call インターフェース（`{Trap_Interface}`）である。 <!-- definition: {Trap_Interface} --> ゲストWASM実行環境で import 呼び出し（`call`）が行われると、実行エンジン（Interpreter/JIT）がホスト側の対応する C++ ハンドラへ制御を同期的に移譲する。基盤CPUの `ecall` や `svc` は実装詳細であり、vMMIO レジスタ経路を意味しない。

###### トラップ実行の制御フロー
トラップ命令ベースの同期通信インターフェース（`{Trap_Interface}`）における、具体的な実行制御フローは以下の通りである。

1. **ゲスト実行**: ゲストが `fireball_call(id, a0, ...)` を呼び出す。
2. **ホストコール検知**: 実行エンジンが `fireball_call` import を解決する。
3. **引数受け渡し**: 引数 `id` および `a0`〜`a5` を固定 host-call シグネチャでホストへ渡す。
4. **ホストディスパッチ**　即時に完了する操作は直接処理する。待機し得る `IPC_SEND` と `IPC_RECV` は、SystemがCOOSに登録したRuntimeのゲストタスクから直接 `co_await` する。
5. **完了と復帰**　ゲストへ復帰する場合は出力処理を終え、確定したerrnoを一度だけ積む。保存済みの次命令から実行を続ける。

<!-- traceability: {DirectHostCallBinding} {IPCRouter} {CSPCommunication} -->
InterpreterとJITは通常関数のまま、引数を取り出した後のSP、次PC、対応する注釈カーソルと呼出しフレームを保存し、既存のRuntime境界に戻る。待機に必要なメッセージ参照と出力先はコルーチンフレームに保持する。通常のC++関数の途中に復帰する必要はない。

`IPC_SEND` がBUSYなら貸与前に即時完了する。受理後は受信側が取得しただけでは完了しない。返信か取消しでCOOSが送信側を再開し、`await_resume` の結果を `{IPC_HandleBased}` の `IPC_SEND` 戻り値規則に従ってゲストに返す。`IPC_RECV` は受信データと長さの出力後に成功を返す。待機中は結果スロットを積まず、再開時にimportを再発行しない。`SYS_YIELD` は呼び出し結果が確定してから制御を譲る。

Syscall の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean)・Integration の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Integration/GuestIpc.lean) の `GuestIpc` は `finish` によるゲストへの結果公開を Tier 1 の `IpcChannel.step` と組み合わせる。`busy_preserves`、`receive_still_waits`、`reply_after_receive`、`cancel_preserves_output` は各操作後の取引状態と呼出し状態を同時に示し、`published_once` は確定後の呼出し状態の不変性を示す。TS参照実装では実行コンテキストの単一の継続がコルーチンフレームに対応する。


## 5. インターフェース定義

### 5.1 ゲスト公開WIT契約
<!-- traceability: {WIT_Interface_Spec} -->
ゲストへ公開するWIT interfaceとシグネチャの正本はTier 3 Platformの[`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit)である。Tier 2 Runtimeの本書は、Interpreter/JITからホスト側Runtime APIへ到達した後のディスパッチ、引数解釈、エラー意味論を定める。WIT宣言を複製しない。

###### ホストコール高速パス

`fireball_call` は、実行環境の JIT/Interpreter が提供する import 呼び出しをインターセプトし、引数をホスト側の固定シグネチャへ直接渡す高速パスを提供する。vMMIO レジスタへの引数複写や SYSCTL doorbell の操作は行わない。

### 5.2 `fireball_call` 呼び出し規約

#### 5.2.1 引数のパッキング

`fireball_call` は、後述の「型のエイリアス定義」で定義された型エイリアス（`fb_id_t`, `fb_val_t`, `fb_offset_t`）および規定の語彙セットに従って引数をパッキングする。物理的にはシステムコールID（`id`）と、6つの汎用引数（`arg0`〜`arg5`）の合計7つの `u32` 表現で構成され、インターフェースの型安全性を担保する。WASI関数がこれらの引数よりも多くのパラメータを持つ場合、ゲストメモリの物理ベースアドレスからの相対オフセット（`fb_offset_t`）を渡す。絶対アドレスではなく相対オフセットに制限することで、ゲスト境界チェックを瞬時に行う。

###### 型のエイリアス定義 (Type Vocabulary)
本インターフェースで受け渡される引数はすべて物理的には `u32` であるが、その意味論的な解釈を定義するため、以下の型語彙（エイリアス）を使用する。
* **`fb_id_t`**: システムコールIDまたはリソースIDを表す `u32`。
* **`fb_val_t`**: 即値のレジスタ値または即値パラメータを表す `u32`。
* **`fb_offset_t`**: ゲストメモリの物理ベースアドレスからの相対オフセット（バイト単位）を表す `u32`。

| 引数名 | 型   | 説明                                            |
| :----- | :--- | :---------------------------------------------- |
| `id`   | `fb_id_t` | システムコールID (`FB_SYSCALL_*` で定義)       |
| `arg0` | `fb_offset_t \| fb_val_t` | 汎用引数0、またはゲストメモリ内構造体の相対オフセット |
| `arg1` | `fb_offset_t \| fb_val_t` | 汎用引数1、またはゲストメモリ内構造体の相対オフセット |
| `arg2` | `fb_offset_t \| fb_val_t` | 汎用引数2、またはゲストメモリ内構造体の相対オフセット |
| `arg3` | `fb_offset_t \| fb_val_t` | 汎用引数3、またはゲストメモリ内構造体の相対オフセット |
| `arg4` | `fb_offset_t \| fb_val_t` | 汎用引数4、またはゲストメモリ内構造体の相対オフセット |
| `arg5` | `fb_offset_t \| fb_val_t` | 汎用引数5、またはゲストメモリ内構造体の相対オフセット |

##### 5.2.1.1 ゲストメモリ内構造体のレイアウト規則
`arg0`〜`arg5` にゲストメモリ上のポインタ（`iovs_ptr` 等）を渡す場合、データ構造は以下の制約に従って配置されなければならない。

* **アライメント**: すべての構造体およびそのメンバは **4バイトアライメント** に配置されなければならない。
* **パッキング**: 暗黙のパディングが発生しないよう、メンバはサイズ順に並べるか、パッキングを明示する。
* **WasiIov (`wasi_ciovec_t`) 構造体のレイアウト**:
  * `buf`: データの開始アドレスを示すポインタ（`uint32_t` / 4バイト）
  * `buf_len`: データのバイト長（`uint32_t` / 4バイト）

**境界検査先行と整数オーバーフロー防止 (`{PrecheckedGuestOffset}`)**: {PrecheckedGuestOffset} <!-- definition: {PrecheckedGuestOffset} -->
ゲスト空間のアドレス `fb_offset_t` は、物理アドレスへの解決前に必ず境界を検査する。`offset + size` は32ビットを超えると小さな値に折り返す。この整数オーバーフローを利用した境界検査の回避を防ぐ。

境界検査には、`offset > guest_memory_size or size > guest_memory_size - offset` の減算形式を使う。この式を先に評価する。違反時はメモリアクセス前に WASI `errno_t` の `EFAULT` で拒絶する。エラー値の正本は [`wasi_preview1_abi.md`](docs/specs/wasi_preview1_abi.md) とする。

**WASI iovec 散在ギャザーの全要素事前検証 (`{IovecFullPrevalidation}`)**: {IovecFullPrevalidation} <!-- definition: {IovecFullPrevalidation} -->
標準ストリームおよびバックエンドの `fd_read` と `fd_write`、仮想ファイルの `fd_pread` と `fd_pwrite` はゲスト RAM 上の記述子表を 2 回走査する。表の複製や件数に比例する作業領域を持たず、記述子処理の追加 RAM は O(1) とする。

1. **全件検査**　RAM 実長を `L` とする。表の先頭 `t ≤ L`、件数 `n ≤ (L - t) / 8`、実転送量の格納先 4 バイト、全要素の `p ≤ L` と `len ≤ L - p`、要求長の総和が u32 に収まることをラップなく検査する。`fd_read` と `fd_pread` では `len > 0` かつ `p < t + 8n` かつ `t < p + len` の要素が一つでもあれば拒否する。検査失敗時は `FAULT` (21) を返し、入力消費、出力、ゲスト RAM への書き込みを一切行わない。
2. **転送**　要求長の総和が 0 ならストリーム操作を省略する。それ以外は各記述子を再読し、配列順に転送する。短い転送で打ち切る場合も、実転送量は成功確定後に一度だけ格納する。従って件数欄は表と重なってよい。入力先同士の重複、表に接する範囲、表内の長さ 0 の要素、`fd_write` と `fd_pwrite` の出力元と表の重複も許す。

有効な標準3ストリームの属性は [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) の `fd_fdstat_get` に従い、fd から静的に導出する。可変の属性表は持たない。標準入力は非ブロッキングに固定し、事前検査で得た要求長の総和、実転送量、EOF から `fd_read` の戻り値を確定する。未着による `AGAIN` では転送済みバイトがなく、件数欄にも書き込まないため、表と件数欄が重なっていても元の引数で再試行できる。§5.3.6 の貸与競合は全件検査より先に判定する。

実装は検査開始から転送終了までゲストへの再入とタスク切替を行わず、RAM の対応を固定する。HAL・printk の処理、割り込み、DMA を含む他の書き手が表を変更しないことを結線時に保証する。協調実行だけからこの条件は導けない。

#### 5.2.2 戻り値

`fireball_call` がゲストへ復帰する場合は `u32` 型の WASI `errno_t`（`{Syscall_Return_Value}`）を返す。 <!-- definition: {Syscall_Return_Value} --> 成功時は `0`、失敗時は非0のエラーコードを返す（`{Errorcode_To_Strategy}`）。 <!-- definition: {Errorcode_To_Strategy} --> 読み出し値、ハンドル、受信長などのデータは各システムコールの出力ポインタまたはデータバッファへ書き込む。raw return をデータにも使うと、データが有効な errno と同じ数値の場合に成功と失敗を区別できないためである。エラーコードの定義は [`wasi_preview1_abi.md`](docs/specs/wasi_preview1_abi.md) を参照する。ゲスト側の `libfireball` は必要に応じてこの errno を WASI の戻り値へ変換する。

**未定義 Syscall ID の非パニック安全復帰 (`{UndefinedSyscallNoSys}`)**: {UndefinedSyscallNoSys} <!-- definition: {UndefinedSyscallNoSys} -->
未定義または予約済みのシステムコール ID が呼び出された場合、ホスト側はアボートやカーネルパニックを起こさない。WASI 準拠の `WasiErrno.NOSYS`（52）を返して安全に復帰する。この動作により、新機能の有無を問い合わせるゲストランタイムや WASI libc 等の標準ライブラリはフォールバックできる。

### 5.3 システムコールID
システムコールIDは、`fireball_call` が実行する特定のホスト操作を識別する。カテゴリ別に管理される。vMMIO の通常アクセスそのものは WASM の load/store 経路で扱い、host call による vMMIO レジスタ操作へ置き換えない。

#### 5.3.1 カテゴリ一覧

<!-- traceability: {IPC_HandleBased} {CSPCommunication} -->

| カテゴリ | ID範囲 | 説明 |
| :--- | :--- | :--- |
| System | `0x00`-`0x0F` | 実行制御 |
| vMMIO Generic | `0x10`-`0x1F` | vMMIOレジスタの汎用読み書き |
| IPC | `0x40`-`0x4F` | ハンドル解決およびCSPメッセージ通信 |
| WASI | `0x80`-`0xBF` | WASI互換レイヤー |

#### 5.3.2 System (`0x00`-`0x0F`)
<!-- traceability: {CooperativeMultitasking} {OneRuntimeOneGuest} {ServiceSelfReboot} {StateConsistency} -->

| ID | 名前 | 引数 | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `0x00` | `RESERVED` | — | — | 予約済み |
| `0x01` | `SYS_YIELD` | — | `0` | 次の安全な Runtime 境界で COOS へ制御を返す。Preview 1 の `sched_yield` と同じ譲渡処理を使い、再割当後は [interpreter.md](docs/components/tier2_runtime/interpreter.md) の保存済み呼出し列から実行を続ける |
| `0x02` | `SYS_HALT` | — | 拒否時のみ errno | 実行中のゲストが自身の正常終了を要求する。受理時は後続命令に戻らず、再起動しない。 |
| `0x03` | `SYS_RESET` | — | 拒否時のみ errno | 実行中のゲストが管理側に自身の再起動を要求する。受理時は旧ゲストの実行を終了し、後続命令に戻らない。 |

`SYS_HALT` と `SYS_RESET` は現在のゲストタスクの通常実行からのみ受理する。起動中の start、割り込みハンドラ、タスク番号だけを指定した呼出しは `ACCES` (2) とする。当該実体に未完了の IPC がある場合、または終了要求をすでに受理した場合は `BUSY` (10) を返す。他の実体間の IPC は終了を妨げない。拒否時は資源と IPC を保ち、呼出し元に制御を戻す。

`SYS_RESET` に限り、最初に管理側の起動手順の有無を検査し、なければ `NOSYS` (52) を返す。管理側の終了手続き中は再起動要求を `BUSY` とし、`SYS_HALT` による正常終了は許す。

受理判断と終了の間に他のタスクを実行しない。管理側は [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) のゲスト終了・再起動手順に従う。どちらも障害回数を消費せず、他のサービスと COOS は稼働を続ける。システム全体の停止は管理側の責務とする。

#### 5.3.3 vMMIO Generic (`0x10`-`0x1F`)
<!-- traceability: {RoleBasedAccessControl} {META_RestrictedPhysicalAccess} {Fast_Path_GPIO} -->
vMMIO管理下のアドレスへの汎用 host-call 操作である。IPCR/SHM/DYNAMIC/PASSTHROUGH等を対象とし、SYSCTL syscall doorbell と vDMA レジスタは対象に含めない。`FB_CONF_VMMIO_ALLOWED_ADDRS`（[`system_config.md`](docs/components/tier1_core/system_config.md)）は許可アドレス範囲を定める。ホストは実行文脈から利用主体を確定し、スカラー読出しでは出力先 4 バイトの検査を先に終える。スカラーは幅と整列、バルク操作と専用 vDMA は両端のバルク対応を検査する。範囲外・未登録ページは `FAULT` (21) を返し、所有者不一致・書込み権限違反は `MMIO_*` が `ACCES` (2)、`fireball:host/vdma.start` が `INVAL` (28) を返す。ゲストの直接 load/store のトラップ境界は [`runtime_vmmio.md`](docs/components/tier2_runtime/runtime_vmmio.md) に従う。

| ID | 名前 | 引数 | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `0x10` | `MMIO_READ32` | `addr` (`fb_val_t`: vMMIOアドレス), `value_out_ptr` (`fb_offset_t`: ゲスト内4バイト出力領域) | errno | 32bit値をlittle-endianで`value_out_ptr`へ書く |
| `0x11` | `MMIO_WRITE32` | `addr` (`fb_val_t`: vMMIOアドレス), `value` (`fb_val_t`: 32bit値) | errno (`0` / `ACCES` / `FAULT` 等) | 32bit書き込み |
| `0x12` | `MMIO_READ8` | `addr` (`fb_val_t`: vMMIOアドレス), `value_out_ptr` (`fb_offset_t`: ゲスト内4バイト出力領域) | errno | 8bit値をゼロ拡張し、little-endianの`u32`として`value_out_ptr`へ書く |
| `0x13` | `MMIO_WRITE8` | `addr` (`fb_val_t`: vMMIOアドレス), `value` (`fb_val_t`: 8bit値) | errno (`0` / `ACCES` / `FAULT` 等) | 8bit書き込み |
| `0x14` | `MMIO_BULK_READ` | `addr` (`fb_val_t`: vMMIOアドレス), `dest_offset` (`fb_offset_t`: ゲストRAM相対), `byte_count` (`fb_val_t`: 転送バイト数) | errno (`0` / `ACCES` / `FAULT` 等) | バルク読み出し（ゲストメモリへ同期コピー） |
| `0x15` | `MMIO_BULK_WRITE` | `addr` (`fb_val_t`: vMMIOアドレス), `src_offset` (`fb_offset_t`: ゲストRAM相対), `byte_count` (`fb_val_t`: 転送バイト数) | errno (`0` / `ACCES` / `FAULT` 等) | バルク書き込み（ゲストメモリから同期書込） |

#### 5.3.4 専用ホストコール（vIRQ / vDMA）
<!-- traceability: {vDMA} {GLOBAL_InterruptWakeup} {TaskPollInterruptEvent} -->
vIRQとvDMAは汎用 `fireball_call` のID空間には含めない。ゲストから見えるWITの専用importとして、機能ごとに型付きのホストコールを公開する。専用ホストコールもWASM importからC++ハンドラへ同期接続するが、`fireball_call` のIDディスパッチやvMMIOレジスタ経路は使用しない。

| WIT import | 操作 | 引数 | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `fireball:host/virq` | `register` | `node-id`, `function-index` | `u32`（WASI errno互換） | [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) の `register-virq-dispatcher` に従い、入口の関数番号を登録する。実行中のモジュールは Runtime が特定する |
| `fireball:host/virq` | `register-slot` | `node-id`, `slot` | `u32`（WASI errno互換） | [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) の `register-virq-dispatcher` に従い、登録時に入口の関数番号へ解決する |
| `fireball:host/virq` | `unregister` | `node-id` | `u32`（WASI errno互換） | 登録と同じ入口検査を行い、解除を次の COOS 協調境界で反映する |
| `fireball:host/vdma` | `start` | `source`, `destination`, `byte-count` | `u32`（WASI errno互換） | 仮想DMAの同期転送を実行し、完了後に復帰する（範囲外/未登録は `FAULT`、それ以外の検査違反・転送不可は `INVAL` (28)）。vDMAレジスタへのvMMIO書き込みには変換しない |

vIRQのイベント本体は専用host callの呼出し中には配送せず、ISR → COOS FIFO → COOS協調境界 → vSoC → vIRQ階層の非同期経路で処理する。`REG_IRQ_FLAGS` の読み書き、vIRQ固定スロットへのゲストからの直接store、およびWASIのpoll APIへの接続は採用しない。

#### 5.3.5 IPC (`0x40`-`0x4F`)
<!-- traceability: {CSPCommunication} {IPC_HandleBased} {IPCRouter} {StateConsistency} -->
CSPチャネルおよびハンドルベースのプロセス間通信。
URIによる名前解決後の接続確立（`lookup`）によって取得した `handle_id` を用いて、以降は直接メッセージパッシングを行う。ホスト側の同期 IPC は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) の同一メッセージ往復契約に従う。ゲストの入出力バッファは値の受渡しに使い、メッセージ本体の貸与をゲストに要求しない。

**IPC の完了結果**　`IPC_LOOKUP`、`IPC_SEND`、`IPC_RECV`、`IPC_REPLY` は [ipc_router_contract.wit](docs/components/tier1_interface/wit/ipc_router_contract.wit) の確定した結果を次の共通規則でゲストへ返す。IPC 層が拒否した場合、ゲストの出力領域を更新しない。引数・メモリ範囲の事前検査と MMIO のアクセス検査には各操作のエラー規則を適用する。

| IPC の結果 | WASI errno |
| :--- | :--- |
| `success` | `SUCCESS` (0) |
| `err-permission-denied` | `PERM` (63) |
| `err-not-found` | `NOENT` (44) |
| `err-busy` | `BUSY` (10) |
| `err-message-too-large` | `MSGSIZE` (35) |
| `err-invalid-ownership`、`err-invalid-response` | `INVAL` (28) |
| `err-cancelled` | `CANCELED` (11) |
| `err-recovery-failed` | `NOTRECOVERABLE` (56) |

受信相手の未到達と送信受理後の返信待ちは未完了であり、errno も出力も公開しない。送信は正常返信、取消し、復元失敗のいずれかで完了する。

[GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean) の `GuestIpc.finish_error` と `finish_reply` は待機中の呼出しに対する errno の積み方と出力語の保持・更新を示す。`failure_preserves` と `wait_preserves` は失敗時の出力語の保持と待機時の呼出し状態の保持を示す。`lookup_allowed`、`lookup_denied`、`lookup_missing` は公開済みの宛先の有無、静的な許可経路、チャネル配置から結果を導出する。

**ゲストの KV 配列**　`IPC_SEND` と `IPC_RECV` は [ipc_router.md](docs/components/tier1_interface/ipc_router.md) §3 の型付き KV と同じ配置を使う。ゲストのバッファと IPC 本体の間では値を複製し、要求の受理から返信までは同じ共有ブロックを移譲する。長さは配列全体のバイト数で、空配列は 0。送受信バッファには 8 組分の 64 バイトを確保する。

送信の `msg_offset` は入出力兼用とする。`msg_len` は要求の実バイト数であり、空の要求でも容量上限までの書込み領域を確保する。`response_ptr` は応答コードと応答 KV の実バイト数をこの順に格納する little-endian u32 2 語の領域とする。両領域を送信前に検査し、範囲外は `FAULT`、重なりは `INVAL` とする。容量超過は `MSGSIZE`、8 バイト未満の端数、未定義の種別・型、複合キーの重複は `INVAL` とする。入力順は任意で、共有ブロックへの格納時に複合キー順に整列する。ゲスト境界で扱う RESOURCE は現在は SHM の u32 ハンドルだけである。他の型や有効な貸与のないハンドル、同一貸与の重複は移譲前に拒否する。入力バッファの値は権限の根拠にならない。

正常返信時は同じ本体から送信者への Grant 後の整列済み KV を入出力領域の先頭に書き戻し、応答 2 語を公開する。応答長より後ろは変更しない。取消しと復元失敗では応答 2 語を保持し、管理側が送信者に返還した RESOURCE の値だけを要求時の位置で更新する。返還できない資源の旧値は利用できない。待機中と受理前の拒否では両領域を保持する。事前検査済みの返信・返還の書込み失敗はトラップとする。

受信前にデータと受信長の両出力範囲を検査する。範囲外は `FAULT`、重なりは `INVAL`、データ容量が上限未満なら `MSGSIZE` を返し、要求を消費しない。受信後は Grant 済みの配列と実バイト数を書き、返信では要求のコピーを読み戻さず、受信した本体に追加分だけを書き込む。即時受信と待機再開のいずれでも、配送後の構造破損や事前検査済みの書込み失敗はゲストをトラップし、COOS の受信者終了処理で取り消す。埋込み貸与の復元失敗も区別する。

`IPC_REPLY` の `kv_len` は追加分だけのバイト数とする。0 なら `kv_offset` を参照せずエコーする。追加分が 64 バイト超または要求との合計が使用件数上限を超えれば `MSGSIZE`、範囲外は `FAULT`、端数・型不正・複合キー重複・貸与不正は `INVAL` とする。追加分は送信時と同じ型付き KV とし、要求との重複を含む全検査が済むまで本体・貸与・返信待ちを変更しない。受信者は失敗した追加分を修正して再返信できる。満杯なら追加なしの返信だけが可能である。

[GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean) の `GuestIpc.reply_uses_free_slots` は要求と追加分の合計容量・一意性・貸与権限を、`reply_rejection_preserves` は拒否時に変更処理を実行しないことを示す。`GuestIpc.frame_round_trip` は配列の符号化サイズと往復一致、`checked_frame_iff` はバイト列での検査と KV 検査の対応を示す。`resource_requires_loan` は管理側から現在の貸与記録を得る前提で、受理された RESOURCE の権限を導出する。`reject_before_transfer` は一件でも権限がなければ移譲前の状態を保持することを示す。`reply_layout` は応答長・容量・復号結果を、`reply_resource_reusable` は Grant 後の記録が送信者の有効な貸与を示すとき、復号された RESOURCE が次の権限検査を通ることを示す。

| ID | 名前 | 引数 | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `0x40` | `IPC_SEND` | `handle_id`, `msg_offset`, `msg_len`, `response_ptr` | `0` / errno | `msg_len` バイトの型付き KV 配列を送る。宛先の使用中は待機せず拒否する。受理後は返信または取消しの結果が確定するまでコルーチンをサスペンドする。上限超過は `EMSGSIZE`。正常返信時に同じ本体から応答 KV と応答 2 語を書き戻す。 |
| `0x41` | `IPC_RECV` | `handle_id`（未使用）, `buf_offset`, `buf_len`, `recv_len_out_ptr` | errno | 未返信の要求を所有中の再受信はゲストをトラップし、受信者終了時に元の取引を取り消す。通常は出力範囲を先に検証して、担当実体の入力チャネルから受信する。実体の結合が無効なら待機前に権限拒否とする。成功時は整列済み KV 配列を`buf_offset`へ、受信バイト数をlittle-endian `u32`で`recv_len_out_ptr`へ書く。受信後は返信または取消しの結果が確定するまで送信側がブロックされる。範囲外なら`EFAULT`、出力領域の重なりなら`EINVAL`を返し、メッセージを消費しない。 |
| `0x42` | `IPC_LOOKUP` | `uri_offset`, `uri_len`, `handle_out_ptr` | errno | 未登録・非公開の URI は `err-not-found`、公開先への送信を許可されていない場合は `err-permission-denied` とする。成功時だけ宛先チャネル番号に 1 を加えた通信ハンドルをlittle-endian `u32`で`handle_out_ptr`へ書く。URIおよび出力範囲の検証に失敗した場合、ハンドル表を変更しない。 |
| `0x43` | `IPC_REPLY` | `handle_id`, `response_code`, `kv_offset`, `kv_len` | errno | 現在の受信タスクが直前の `IPC_RECV` で取得した同一メッセージを、応答コード付きで送信元へ返す。返信先はメッセージに結び付いた送信元TCBで確定し、`handle_id` はABI対称性のための引数で返信先選択には使わない。実行タスク不在または直前受信記録なしの場合はルータを呼ばず即座に `BADF` (8) を返す。返信時は要求元の `RESOURCE` と追加分の所有権をすべて再確認し、事前検査で拒否した場合は直前の受信記録を保って同じ要求への再返信を許す。 |

#### 5.3.6 WASI (`0x80`-`0xBF`)
<!-- traceability: {Fast_Path_GPIO} {WASI_Implementation} {ResourceLifecycle} {ServiceSelfReboot} {MemoryBoundaryCheck} -->
WASI互換レイヤー。Tier 3 の `libfireball` が `wasi-libc` 等のゲスト側呼び出しをこれらのIDに変換する。本ドキュメントはホスト側のシステムコールIDとディスパッチ仕様に限定し、高レベルのゲストバインディングは Tier 3 の `libfireball` 仕様を正本とする。
WASIの引数レイアウトとエラー変換は、`libfireball` が `runtime_syscall.md` のABI契約に従って実施する。ホスト側ディスパッチはゲストラッパーの呼び出し順序を知らない。

標準 fd の有効性はゲストごとに 3 ビットのマスクで表す。生成時は `0b111`、`fd_close` 成功時に対象 fd と同じ位置のビットだけをクリアする。Preview 1 直接 import と `fireball_call` (0x80..0x82) は全モジュールでこのマスクを共有する。モジュール追加、メモリ拡張、同一ゲストのトラップ復帰では初期化しない。ゲスト破棄時にマスクを破棄し、再起動で新しいゲストを生成する。閉じた fd の判定順序は [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) に従う。

標準 fd 以外の読み書き・close は 0x80..0x82 から選択済みのバックエンドへ委譲し、未搭載・未貸与なら `BADF` を返す。Tier 2 はファイル表、ファイル本体、権限、現在位置を保持しない。Preview 1 直接 import と同じ有効性と位置を参照し、標準 fd マスクや HAL スロットは使わない。位置指定操作と属性操作のためのシステムコール ID は追加しない。

転送準備では権限と引数を検査し、位置と内容を変更しない。§5.2.1 の全件検査に成功した場合だけ、検査済みの各範囲を同期的に渡す。ドライバは範囲を保持せず、要求長以内の実転送量を返す。短い転送で打ち切り、1 バイト以上転送した場合はその量で成功とする。失敗時は実転送量 0 で現在位置を保持し、件数欄を書き込まない。[Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean) の `TransferContract` と `transfer_error_preserves_position` がこの位置更新の契約と帰結を定める。

TS 参照実装の Preview 1 直接 import と `fireball_call` の 0x80、0x81 は同じ標準入出力処理を使う。`fd_read(0)` と `fd_write(1)` は [hal_dispatch.md](docs/components/tier2_runtime/hal_dispatch.md) の実行主体の規約に従い、呼出しごとにスロット 0 を一度だけ借りる。方向は標準入力が `rx`、標準出力が `tx` となる。競合時は既存の貸与を保って `AGAIN` を返す。借用後は件数の格納先、記述子表、全要素を検査してから最初のストリーム操作を行う。検査失敗、EOF、短い転送、I/O エラーを含め、復帰前に必ず同じタスクで返却する。返却失敗は内部の不変条件違反として assert する。`fd_write(2)` は HAL バッファを借りず、直接 `printk.write_raw` に送る。

[Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.stdio_missing_actor`、`stdio_busy`、`stdio_releases` は、実行主体がない場合の貸与不成立、競合時の状態保存、任意の処理結果とキャッシュ状態での返却後の失効を示す。I/O 本体は貸与状態を変えずに同期完了するモデルとし、入出力バイト列と呼出し経路は TS の結合試験で検査する。

`0x85` と Preview 1 の `random_get` は同一の処理を使う。引数を符号なし 32 ビットとして解釈し、現在のゲストのリニア RAM 長を L として `ptr ≤ L` かつ `len ≤ L − ptr` を検査する。範囲外は RAM を変更せず `FAULT`、有効な長さゼロは `SUCCESS` とし、いずれも乱数源を呼ばない。有効な非空範囲だけを構成時に注入された乱数源に一度貸与する。乱数源は貸与範囲だけを同期的に全長充填し、復帰後に参照を保持しない。途中失敗はゲストをトラップさせ、書込み済み部分の巻き戻しは保証しない。既存の RAM ビューを使うので、搬送の追加 RAM は O(1)、各バイトの供給が定数時間なら全体は O(len) となる。

[Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean) の `WasiRandom.filled` と `frame` は任意の供給列について全バイトの一致と範囲外の保存を、`rejected` と `empty` は拒否と空要求の戻り値と RAM 保存を示す。証明は貸与契約を守るドライバの正常完了を前提とする。

| ID | 名前 | 引数 | 戻り値 | 説明 |
| :--- | :--- | :--- | :--- | :--- |
| `0x80` | `WASI_FD_WRITE` | `fd`, `iovs_ptr`, `iovs_len`, `nwritten_ptr` | errno | ファイル書き込み |
| `0x81` | `WASI_FD_READ` | `fd`, `iovs_ptr`, `iovs_len`, `nread_ptr` | errno | ファイル読み出し |
| `0x82` | `WASI_FD_CLOSE` | `fd` | errno | 標準 fd はゲスト側だけで無効化し、それ以外はバックエンドへ委譲 |
| `0x83` | `WASI_CLOCK_TIME_GET` | `clock_id`, `precision`, `time_ptr` | errno | [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.2 の `clock_time_get` へ呼出し元タスクを保持して転送 |
| `0x84` | `WASI_PROC_EXIT` | `exit_code` | 復帰なし | 指定した終了コードで自ゲストを終了する。 |
| `0x85` | `WASI_RANDOM_GET` | `buf_ptr`, `buf_len` | errno | 乱数取得 |

`WASI_PROC_EXIT` は §5.3.2 の `SYS_HALT` と同じ条件で正常終了を受理する。管理側は指定された `u32` の終了コードを保存し、同じ手順でゲストを回収する。非ゼロの終了コードも正常な終了要求として扱う。受理できない呼出しはゲストのプログラム違反としてトラップする。特に未返信の要求がある場合、受信者の終了時に既存の IPC 取消手順で送信側を再開する。どちらの結果でも errno を積まず、後続命令に戻らない。

本カテゴリのIDは、Tier 3 の `libfireball` がWASI互換呼び出しから適切に発行する。ホスト側では本書のディスパッチ契約に従って処理する。

> [!NOTE]
> GPIOはvMMIO直接ストア（`Fast_Path_GPIO`、PASSTHROUGH領域経由、トラップ不要）とIPC（`fireball://hal/gpio/0`、`hal_dispatch.md`正本）の両対応とし、専用のGPIO用 host-call ID は割り当てない。`0x16`を含む未定義IDは`{UndefinedSyscallNoSys}`に従って`WasiErrno.NOSYS`(52)を返す。

###### システムコール ID 定義一覧表 (`fb_syscall_id`) <!-- definition: {Syscall_Mapping} -->

ゲスト命令とホスト側のシステムコール ID（`{Syscall_Mapping}`）を静的に対応付ける。

| グループ | 識別子名 | 値 (ID) | 説明 |
| :--- | :--- | :--- | :--- |
| **Reserved** | `reserved` | `0x00` | 予約済み |
| **System** | `sys_yield` | `0x01` | スケジューラへ協調的制御譲渡 |
| | `sys_halt` | `0x02` | 自ゲストの正常終了要求 |
| | `sys_reset` | `0x03` | ゲスト再起動要求 |
| **vMMIO Generic** | `mmio_read32` | `0x10` | 32-bit MMIO 読み出し |
| | `mmio_write32` | `0x11` | 32-bit MMIO 書き込み |
| | `mmio_read8` | `0x12` | 8-bit MMIO 読み出し |
| | `mmio_write8` | `0x13` | 8-bit MMIO 書き込み |
| | `mmio_bulk_read` | `0x14` | 一括 MMIO 読み出し |
| | `mmio_bulk_write`| `0x15` | 一括 MMIO 書き込み |
| **IPC** | `ipc_send` | `0x40` | IPC メッセージ送信 |
| | `ipc_recv` | `0x41` | IPC メッセージ受信 |
| | `ipc_lookup` | `0x42` | サービス/デバイス URI 検索 |
| | `ipc_reply` | `0x43` | 直前の受信メッセージへの返信 |
| **WASI** | `wasi_fd_write` | `0x80` | ファイルディスクリプタ書き込み |
| | `wasi_fd_read` | `0x81` | ファイルディスクリプタ読み込み |
| | `wasi_fd_close` | `0x82` | ファイルディスクリプタ破棄 |
| | `wasi_clock_time_get` | `0x83` | 指定時計の時刻取得 |
| | `wasi_proc_exit` | `0x84` | プロセス終了 |
| | `wasi_random_get` | `0x85` | 乱数取得 |

### 5.4 ゲスト向けバインディングの境界

#### 5.4.1 役割

ゲストのWASI互換呼び出しを `fireball_call` ABIへ変換する責務は、本コンポーネントには含めない。ゲスト側の静的ライブラリ `libfireball` が、Preview1 APIの引数整理、HALハンドル操作、戻り値変換を担当する。本節は両コンポーネントの境界を宣言する。

#### 5.4.2 高レベルバインディングの参照先

`fireball_call` の raw trap ABI、システムコールID、引数境界検証は本書で定義する。WASI Preview1 の `fd_write` 等をこのABIへ変換するコード例やゲストライブラリのビルド形態は Tier 3 の `libfireball` 仕様に置く。HALのデバイス固有処理は [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) の公開抽象IFを経由し、物理ドライバ詳細はその下位仕様へ委譲する。

## 6. 制約達成の方策

### 6.1 メモリ安全性
<!-- traceability: {OwnershipTransfer} {FastAddressCheck} {PrecheckedGuestOffset} {IovecFullPrevalidation} -->
`fireball_call` を介してゲストメモリへのポインタを渡す場合も、アクセス禁止領域は仮想アドレス空間から物理的に **unmap（マッピング解除）** する。他タスク所有の SHM 領域、転送中（`IN_FLIGHT`）のページ、未割当領域には PTE / TLB が存在しない。これらへのアクセスは、未登録ページトラップ（`TRAP_UNREGISTERED_PAGE`）としてハードウェア・仮想化境界で遮断する。

ゲスト RAM（リニアメモリ）は、単一の境界比較（`FastAddressCheck`）で保護する。そのためホスト側の二重ポインタ検証（`vsoc_validate_ptr` 等）は不要である。アクセスごとに必要な境界比較で保護し、同じ境界の重複検証を避ける。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証対象の不変条件
<!-- traceability: {PrecheckedGuestOffset} {IovecFullPrevalidation} {CooperativeMultitasking} -->

| 検証対象 | Lean 4 範囲（ファイル・定理・前提・結論） | テストで確認 |
| :--- | :--- | :--- |
| **ホスト完了前の再開禁止・`SYS_HALT` / `SYS_RESET` / `WASI_PROC_EXIT`** | [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean) の `GuestRestart.exit_accepted_iff`、`reset_without_boot`、`exit_not_current`、`exit_rejected_preserves`、`exit_once`、`proc_exit_never_returns_to_guest`。認証済み実行主体・完全台帳のもと終了受理後にゲスト継続へ戻らないことを証明 | `TEST-SYS-02`、`TEST-SYS-03`、`TEST-SYS-54`、`TEST-SYS-84` およびホストコール同期境界テストで確認 |
| **`IPC_*` 完了状態と単一取引台帳** | Syscall 側の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Syscall/GuestIpc.lean)（`finish_error`、`finish_reply`、`reply_uses_free_slots`、`frame_round_trip`、`checked_frame_iff`、`resource_requires_loan`、`reject_before_transfer`、`reply_resource_reusable`）と Integration 側の [GuestIpc.lean](experiments/lean4/Fireball/Tier2/Integration/GuestIpc.lean)（`busy_preserves`、`receive_still_waits`、`reply_after_receive`、`cancel_preserves_output`、`published_once`）。単一取引台帳 `[]`/`[(i, p)]` 上で結果公開の 1 回性と失敗時出力保持を証明 | `IPC_REPLY` の `BADF` 先行判定・原要求 `RESOURCE` 再検査・多数取引を [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) で確認 |
| **`iovec` 事前減算検証・標準 fd マスク・`random_get`** | [Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean) の `TransferContract`、`transfer_error_preserves_position`、`Iovec.preflight_iff`、`invalid_preserves`、`overlap_rejected`、`second_pass_fetch`、`stdio_fixed`、`Iovec.StdioGuest.*`、`zero_request`、`eof_success`、`again_iff`、`again_ram`、`retry_valid`、`WasiRandom.filled`、`frame`、`rejected`、`empty`。ドライバの正常完了・貸与契約遵守を前提に、非ラップ減算境界・二重読出し一致・無副作用 `FAULT` を証明 | 非ホスト依存 `random_get` 途中失敗・実メモリ境界・`SYS_YIELD` 再開を [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) で確認 |
| **HAL 標準入出力スロット貸与** | [Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean) の `Stage3.stdio_missing_actor`、`stdio_busy`、`stdio_releases`（Lean では実行主体欠如時に `none` を返し、TS `hal_stdio` は非空タスクを `assert` で前提とする） | HAL 結合試験・実転送バイト列テストで確認 |

### 7.2 検証モデルと反証可能性
§7.1 の形式証明は、取引台帳・ドライバ契約・現在実行主体の認証を仮定して Lean 4 で検証しており、実際のホストバインディングおよび `SYS_YIELD` / `iovec` 境界動作は [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) で検証する。

### 7.3 テスト仕様書との連携
対応するテスト仕様は[runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md)である。テストケースIDと実行可能テストは同仕様を正本とする。

### 7.4 既知の制限・対象外
ホスト実機依存の挙動や ARMv8-M 向けハードウェア syscall/HAL 実経路は [runtime_syscall_test_spec.md](docs/qa/tier2_runtime/runtime_syscall_test_spec.md) およびターゲット実機試験で確認する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。
