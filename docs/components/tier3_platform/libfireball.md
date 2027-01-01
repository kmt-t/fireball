# libfireball ゲストアダプタ コンポーネント設計書 {VERIFY_LLM}
<!-- evidence:
     contract-only: true
     implementation: experiments/tssim/src/tier3_platform/libfireball.ts
     test: docs/qa/tier3_platform/libfireball_test_spec.md
-->

本書はゲスト側 `libfireball` の設計目標を定義する。汎用host-callの引数配置、専用vIRQ/vDMA port転送、およびWASI Preview1の標準出力・標準エラー変換を扱う。

## 1. コンセプト

### 1.1 責務と依存方向

1. `fireball-call0`〜`fireball-call6` を呼び出すゲスト側バインディングを提供する。
2. WASI Preview1 の標準出力と標準エラーを Fireball の公開 ABI へ変換する。
3. WASI Preview1 操作は §5.1.2 に従って構成済みの委譲先へ変換する。
4. `fireball:host/virq` の `register` / `register-slot` / `unregister` を発行するvIRQ登録・解除ラッパーを提供する。ただし、原因源表・親子関係・シグネチャ検証・COOS協調境界での反映はTier 2に委譲する。
5. `fireball:host/vdma` の `start` を発行するvDMA転送ラッパーを提供する。ただし、転送先権限・所有権・完了通知はTier 2に委譲する。
6. 物理レジスタ、IPC ロール、COOS タスク、HAL ドライバの内部構造を知らない。

依存方向は `libfireball` → `runtime_syscall` / `hal_dispatch` → COOS・IPC Router・`platform_driver` とする。Tier 2 の仕様書は、`libfireball` の内部実装や Preview1 の呼び出し順序を定義しない。

## 2. アーキテクチャ分類

### 2.1 アーキテクチャ分類
<!-- traceability: {META_3TierSeparation} -->

本コンポーネントは **Tier 3（プラットフォーム／リーフコンポーネント）** に属する。WASM バイナリへ組み込まれる ABI アダプタであり、WASM 上で常駐するサービスでも、COOS 上で常駐するサブシステムでもない。ホスト側の契約は [`runtime_syscall.md`](docs/components/tier2_runtime/runtime_syscall.md) と [`hal_dispatch.md`](docs/components/tier2_runtime/hal_dispatch.md) が定義する。

## 3. 静的モデル

```mermaid
graph LR
    Guest[WASM Guest] --> Lib[libfireball<br/>guest adapter]
    Lib -->|fireball-call host import| HostCall[Fireball host-call ABI]
    Lib -->|resolver / buffer / command| HalIF[Tier 2 HAL interface]
    HostCall --> Syscall[Tier 2 runtime_syscall]
    HalIF --> HAL[Tier 2 hal_dispatch]
    HAL --> Driver[Tier 3 platform_driver]
```

`libfireball` はゲストアドレス空間に配置されるライブラリであり、サービスレジストリや COOS のタスクスロットには登録しない。

## 4. 動的モデル

本コンポーネントはゲスト側のABI変換契約を定義し、独立した常駐状態や非同期状態機械を持たない。処理手順の正本は [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) とWASI ABI仕様である。

## 5. インターフェース定義

### 5.1 インターフェース

#### 5.1.1 Fireball host-call バインディング

| ゲスト側関数 | 呼び出し先 | 役割 |
| :--- | :--- | :--- |
| `fireball_call0`〜`fireball_call6` | `fireball:host/trap` | システムコール ID と最大 6 個の `u32` 引数を host call で渡す |
| `fireball_virq_register` | `fireball:host/virq.register-slot(node_id, slot)` | C 関数ポインタで登録する |
| `fireball_virq_register_index` | `fireball:host/virq.register(node_id, function_index)` | vIRQ登録要求をvSoCへ渡す |
| `fireball_virq_unregister` | `fireball:host/virq.unregister(node_id)` | vIRQ登録解除要求をvSoCへ渡す |
| `fireball_vdma_start` | `fireball:host/vdma.start(source, destination, byte_count)` | vDMA転送要求をvSoCへ渡す |

引数の型、ゲストメモリの相対オフセット、エラーコードは `runtime_syscall.md` の契約に従う。`fireball_call0`〜`fireball_call6`の戻り値はWASI errno専用である。MMIO値、IPCハンドル、IPC受信長などのデータは、契約で指定するゲストメモリ出力領域から読む。

`fireball_call` は実行エンジンの import 解決からホストハンドラへ直接接続する。ホスト側で引数を SYSCTL レジスタへ複写したり、戻り値を vMMIO レジスタから読み出したりしない。

`fireball_vdma_start` は `fireball:host/vdma.start(source, destination, byte_count)` として発行する。vDMA の開始要求に vDMA レジスタページを使用しない。

#### 5.1.2 WASI Preview1 アダプタ設計目標
<!-- traceability: {WASI_InMemVFS} {WASI_Implementation} -->
| Preview1 関数 | 公開 Fireball IF | 変換方針 |
| :--- | :--- | :--- |
| `fd_write(fd=1)` | `get-interface` + 固定バッファスロット + `stream-write` | iovec を全要素検証後に標準出力へ送る |
| `fd_write(fd=2)` | Tier 1 `printk.write_raw` | iovec を全要素検証後に生バイト同期出力する（辞書ロガー・HAL stdout 非経由） |
| 仮想 fd の `fd_read`、`fd_write`、`fd_seek`、`fd_tell`、`fd_pread`、`fd_pwrite`、属性操作 | `WasiFileBackend` | 有効な貸与に限定する |
| `fd_read(fd=0)` | `WasiPreview1Backend.fd_read` | プラットフォーム実装に委譲する。標準入力は常時非ブロッキング。TS 参照実装は HAL の `stream-read` と EOF 通知を使い、[wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) に従ってゼロ長要求・未着・EOF を区別する |
| `fd_close` | 標準 fd は `WASI_FD_CLOSE`、その他は `WasiFileBackend.close` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 のゲスト単位の有効性を共有し、標準 fd の close はデバイスに転送しない |
| `clock_time_get` | HAL `clock-get-now` | [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.2 に従い、指定時計の現在時刻を格納する |
| `clock_res_get` | HAL `clock-get-resolution` | 同じ時計の分解能を同じストア経路で格納する |
| `sched_yield` | `SYS_YIELD` と共通の譲渡処理 | [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.3 に従い、ゲストタスクの実行権を返す |
| `proc_exit` | `fireball_call(0x84, exit_code, ...)` | 終了コードの全32ビットを渡し、呼出し元には復帰しない。 |
| `args_sizes_get`、`args_get`、`environ_sizes_get`、`environ_get` | Preview 1 直接 import | [platform_driver.md](docs/components/tier3_platform/platform_driver.md) §2.1 のゲストごとの起動データを [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) §3.3 の形式で返す |
| `random_get` | `fireball_call(0x85, buf, buf_len)` | [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 の検査と貸与を直接 import 経路と共有する |

有効な標準 fd の属性照会とフラグ変更要求は [wasi_preview1_abi.md](docs/specs/wasi_preview1_abi.md) の固定権限に従い、HAL や printk への呼び出しを伴わない。標準ストリームと仮想ファイルの通常の読み書き、および仮想ファイルの位置指定の読み書きは [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.2.1 の全件検査と再走査による散在 I/O 契約（{WASI_ScatteredIO}）に従う。 <!-- definition: {WASI_ScatteredIO} --> 標準 fd 以外はゲストごとに注入された `WasiFileBackend` に委譲する。アダプタは Preview 1 の引数・戻り値を変換し、ドライバにゲストアドレスを渡さない。

Preview1 の errno と Fireball の戻り値の対応は `runtime_syscall.md` の契約に従う。HAL のデバイス固有コマンドや物理ドライバ型は、このライブラリの公開 API に含めない。

#### 5.1.3 WASI／HAL プロトコル変換シーケンス設計目標

`libfireball` はゲスト側の標準出力をTier 2 HALのハンドル・バッファ・ストリーム操作へ変換し、標準エラーをTier 1 [`printk.md`](docs/components/tier1_core/printk.md) の `write_raw` へ直接渡す。その他の Preview 1 呼び出しは §5.1.2 に従う。HAL の内部コマンド ID、IPC ロール、物理ドライバ呼び出しはこのシーケンスの外部契約である。

```mermaid
sequenceDiagram
    participant G as WASM Guest
    participant L as libfireball
    participant R as HAL Resolver
    participant B as HAL Buffer Pool
    participant H as HAL Stream IF
    participant D as Device Driver

    G->>L: fd_write(fd, iovs)
    L->>R: get-interface("fireball://hal/stdout/0")
    R-->>L: interface handle
    L->>L: validate all iovec ranges
    L->>B: map-buffer(0, tx)
    B-->>L: hal-buffer-slice
    L->>B: copy guest bytes into slice
    L->>H: stream-write(handle, slice)
    H->>D: dispatch stream write
    D-->>H: written bytes / error
    H-->>L: operation result
    L->>B: unmap-buffer(handle)
    B-->>L: released
    L-->>G: WASI errno, nwritten
```

TS の `wasi_file.ts` は任意のファイルバックエンドとの境界を定める。アダプタは `lookup`、`close` と取得したファイルの属性・位置操作を利用する。読み書きでは `prepare` の結果を共通の iovec 処理へ接続し、全件検査後に `move` と `finish` を呼び出す。ホスト評価用ドライバの結線は [platform_driver.md](docs/components/tier3_platform/platform_driver.md) §2.2 に従う。
TS の標準入出力と COOS の結線は [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §5.3.6 に従う。
ホスト評価構成で `wasi_snapshot_preview1.proc_exit` を直接インポートした場合も、[runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) の `WASI_PROC_EXIT` と同じ終了判定を使う。

#### 5.1.4 非同期操作設計目標

ポーリング可能な操作は `get-interface` で得たハンドルに対し、Tier 2 HAL の `poll-check` / `poll-wait` を発行する。`libfireball` は待機処理をゲスト側の同期 API として包むが、COOS のスケジューリングや HAL タスクの待機状態を直接操作しない。

#### 5.1.5 vIRQ登録ラッパー
<!-- traceability: {MultiModule_Support} {GLOBAL_InterruptWakeup} {META_ConfigurableSystem} -->

`libfireball` は、入口モジュールが静的な vIRQ ノードへ関数を登録・解除するための薄いラッパーを提供する。ラッパーは [`fireball_hostcall_contract.wit`](docs/components/tier3_platform/wit/fireball_hostcall_contract.wit) の `fireball:host/virq` 専用host callを発行する。vMMIOのvIRQページは原因源表と有効登録の参照スナップショットであり、ゲストの登録制御には使用しない。WASIの `pollable` 型にも追加しない。

| ゲスト側関数 | 動作 | エラー処理 |
| :--- | :--- | :--- |
| `fireball_virq_register(node_id, handler)` | `fireball:host/virq.register-slot(node_id, slot)` に C 関数ポインタを渡す | 入口権限とスロット解決は vSoC が検査する |
| `fireball_virq_register_index(node_id, function_index)` | `fireball:host/virq.register(node_id, function_index)` を発行し、登録を保留状態にする | [runtime_vsoc.md](docs/components/tier2_runtime/runtime_vsoc.md) の `register-virq-dispatcher` に従う |
| `fireball_virq_unregister(node_id)` | `fireball:host/virq.unregister(node_id)` を発行し、次のCOOS協調境界で無効化する | 登録と同じ入口・ノード検査を適用する |

Clang wasm32 の C ゲストは [virq.h](inc/fireball/virq.h) を使う。第 2 引数は `fireball_virq_handler_t` で、コンパイラがテーブルのスロットを i32 として渡す。既存の Core Wasm import `virq_register` は引き続き関数番号専用とする。解除は両方式で共通とする。

```c
#include <fireball/virq.h>

uint32_t install_device0(fireball_virq_handler_t handler) {
    return fireball_virq_register(5, handler);
}
```

ハンドラから呼び出す関数にも [runtime_syscall.md](docs/components/tier2_runtime/runtime_syscall.md) §4.2.1 の待機・譲渡の禁止が適用される。

期待するゲスト関数シグネチャは、原因レコード5ワードを受けて `HANDLED`、`PASS_THROUGH`、`REJECT` のいずれかを返す `(u32, u32, u32, u32, u32) -> u32` である。`libfireball` は関数テーブルの妥当性や親子関係を判定せず、vSoCの検証結果を受け取るだけとする。

##### 5.1.5.1 登録から原因配送までの設計シーケンス

```mermaid
sequenceDiagram
    participant G as WASM Guest
    participant L as libfireball
    participant H as Fireball host-call handler
    participant S as vSoC
    participant I as Physical ISR
    participant C as COOS FIFO
    participant R as root/category/device dispatchers

    G->>L: fireball_virq_register(node_id, handler)
    L->>H: fireball:host/virq.register-slot(node_id, slot)
    H->>S: resolve slot and stage pending registration
    Note over S: Validate node, function index, and 5-word signature
    S->>S: COOS boundary: atomically commit registration
    Note over G,S: Registration change is invisible before the COOS boundary
    I-->>C: interrupt-event(vector_id, source_id, cause_code, payload0, payload1)
    C->>C: FIFO enqueue / drop if full or target absent
    C->>S: drain at cooperative boundary
    S->>R: call_indirect(event[5 words])
    R-->>S: HANDLED / PASS_THROUGH / REJECT
    S-->>G: delivery completed or diagnostic drop
```

このシーケンスで、ISRは`R`を直接呼び出さない。`HANDLED`はそのノードで終了し、`PASS_THROUGH`だけが静的な子ノードへ進み、`REJECT`は診断処理で終了する。REJECTからFAULTノードへ再帰的に配送することも、WASIポーリングを起動することもない。

## 6. 制約達成の方策

### 6.1 制約

- ゲスト側ライブラリはスケジューラタスク、サブシステム、物理ドライバとして振る舞わない。
- ゲストの生ポインタをホスト IF の引数として渡さず、相対オフセットまたは HAL バッファスライスを使う。
- Tier 2 の契約にない URI、コマンド ID、物理アドレスを独自に定義しない。
- vIRQページのアドレス、原因源表、親子関係、関数シグネチャ検証を独自に再実装しない。ゲストからvMMIO固定スロットへ直接storeしてはならない。
- 実機のbinding生成方式は固定しない。raw Core Wasm参照実装の生成器は明示的な5 import写像を対象とする。

## 7. 形式検証・テスト仕様との対応

### 7.1 検証と実装範囲

TS 参照実装では、[libfireball.ts](experiments/tssim/src/tier3_platform/libfireball.ts) が汎用システムコール（`fireballCall0`〜`fireballCall6`、不足引数 `0` 埋め・`registerFireballCall`・4 引数短縮登録 `registerLibFireball`）と raw Core Wasm 5-import 写像（`generateRawCoreWasmBindings`）を提供し、[wasi_preview1.ts](experiments/tssim/src/tier3_platform/wasi_preview1.ts) がホスト評価用 WASI Preview 1 → HAL / `printk` アダプタを提供する。

| 主張 / 検証対象 | Lean 4 の証明範囲 | テストで確認 |
| :--- | :--- | :--- |
| 汎用 host-call 引数配置・raw 5-import ABI 結合・動的実行 | —（ABI 写像と引数転送） | `libfireball_test_spec.md` の参照ラッパー 4 ケース、`TEST-WIT-10`, `TEST-WIT-14`, `TEST-SYS-*`（実 C ゲストの静的リンクと実行を含む） |
| WASI Preview 1 → HAL / `printk` / 仮想ファイル / 起動データ変換 | [GuestRestart.lean](experiments/lean4/Fireball/Tier2/Integration/GuestRestart.lean): `proc_exit_never_returns_to_guest` / [HostFile.lean](experiments/lean4/Fireball/Tier3/Platform/HostFile.lean), [Wasi.lean](experiments/lean4/Fireball/Tier2/Syscall/Wasi.lean), [HalRoute.lean](experiments/lean4/Fireball/Tier3/Platform/HalRoute.lean) | `wasi_preview1.ts` のホスト評価スイート（`TEST-INT-103`, `TEST-SYS-84`, `TEST-WIT-20..22`）；目標 C/C++ 実機 `libfireball` ライブラリの WASI lowering はターゲット統合で確認 |
| vIRQ / vDMA 専用ポートの登録・禁止則・転送境界 | Tier 2（[Devices.lean](experiments/lean4/Fireball/Tier2/Memory/Devices.lean), [Interrupt.lean](experiments/lean4/Fireball/Tier2/Vsoc/Interrupt.lean)）の境界契約へ委譲 | `runtime_syscall_test_spec.md`（`TEST-SYS-20..32`）および `runtime_vsoc_test_spec.md` |

目標とする実機向けC/C++ゲストライブラリは実行時portを保持しない。各WIT importの静的リンクシンボルをinline wrapperから直接呼び出す。raw import の対応は [interface_wit.md](docs/components/tier3_platform/interface_wit.md) に従う。実機プラットフォームとの統合はターゲット試験で確認する。

## 8. 設計判断と参考実装

特記すべき独立したADRはない。採用方針は本書の各契約節に記載する。

### host-call bindingの契約
<!-- traceability: {WIT_Interface_Spec} -->
汎用host-callの0〜6引数を固定7引数の呼出規約へ配置する。専用vIRQ/vDMA入口はWITで定義したbindingを使用する。WASI Preview1変換は本書のコンセプト（責務と依存方向）に、HAL bufferの処理はTier 2 HAL仕様に従う。
